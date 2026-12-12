// Unit tests for the short-id dictionary cursor wire (schemaVersion 2). Pure -
// no server, no sockets. Pairs an encoder dictionary with a decoder dictionary
// and drives frames through both, exactly as one connection's server-side
// encode and that connection's client-side decode would.

import { describe, it, expect } from 'vitest';
import { buildBinaryFrame, ByteWriter, ByteReader } from '../src/runtime/wire.js';
import { KeyEncodeDict, KeyDecodeDict, DEFAULT_MAX_ENTRIES } from '../src/runtime/keydict.js';
import {
	encodeCursor,
	decodeCursor,
	CursorEncodeDict,
	CursorTimeEncodeDict,
	CursorStreamEncodeDict,
	CursorDecodeDict,
	CURSOR_CAPABILITY,
	CURSOR_SCHEMA_VERSION,
	CURSOR_CAPABILITY_DICT,
	CURSOR_SCHEMA_VERSION_DICT,
	CURSOR_SCHEMA_VERSION_TIME,
	CURSOR_SCHEMA_VERSION_STREAM
} from '../src/plugins/cursor/codec.js';
import {
	encodeSmooth,
	decodeSmooth,
	SmoothEncodeDict,
	SmoothDecodeDict,
	SMOOTH_SCHEMA_VERSION
} from '../src/plugins/smooth/codec.js';

const SV = CURSOR_SCHEMA_VERSION_DICT;

/** A connection's paired encoder + decoder, plus a round-trip helper. */
function pair(maxEntries) {
	const enc = new CursorEncodeDict(maxEntries);
	const dec = new CursorDecodeDict();
	return {
		enc,
		dec,
		/** encode with the encoder dict, decode with the decoder dict. */
		rt(event, data) {
			const payload = encodeCursor(event, data, enc);
			if (payload == null) return { payload: null, out: null };
			return { payload, out: decodeCursor(payload, dec, SV) };
		}
	};
}

describe('cursor dictionary wire (schemaVersion 2)', () => {
	it('round-trips every event type through a shared per-connection dictionary', () => {
		const c = pair();
		expect(c.rt('join', { key: '5', user: { name: 'A', color: '#f0f' } }).out)
			.toEqual({ event: 'join', data: { key: '5', user: { name: 'A', color: '#f0f' } } });
		expect(c.rt('update', { key: '5', data: { x: 523.5, y: 128.0078125 } }).out)
			.toEqual({ event: 'update', data: { key: '5', data: { x: 523.5, y: 128.0078125 } } });
		expect(c.rt('bulk', [{ key: '5', data: { x: 1, y: 2 } }, { key: '7', data: { x: 3, y: 4 } }]).out)
			.toEqual({ event: 'bulk', data: [{ key: '5', data: { x: 1, y: 2 } }, { key: '7', data: { x: 3, y: 4 } }] });
		expect(c.rt('catalog', [{ key: '5', user: { n: 1 } }, { key: '9', user: null }]).out)
			.toEqual({ event: 'catalog', data: [{ key: '5', user: { n: 1 } }, { key: '9', user: null }] });
		expect(c.rt('remove', { key: '5' }).out).toEqual({ event: 'remove', data: { key: '5' } });
	});

	it('announces a key inline once, then references it by id (KEY-ASSIGN before first use)', () => {
		const c = pair();
		const first = c.rt('update', { key: 'i-abc123:4567', data: { x: 1, y: 2 } });
		const second = c.rt('update', { key: 'i-abc123:4567', data: { x: 9, y: 8 } });
		expect(first.out.data.key).toBe('i-abc123:4567');
		expect(second.out.data.key).toBe('i-abc123:4567');
		// The second frame carries no key bytes - just a 1-byte id ref - so it is
		// strictly smaller than the first (which carried the full key string).
		expect(second.payload.length).toBeLessThan(first.payload.length);
	});

	it('is dramatically smaller than the full-string wire for realistic clustered keys, once warm', () => {
		// Redis-backed keys are "<instanceId>:<counter>" - long enough that the
		// short id is a large per-frame win after the first announce. Deterministic
		// fractional positions keep the byte counts stable across runs.
		const entries = [];
		for (let i = 0; i < 221; i++) entries.push({ key: 'instance-7f3a9c:' + i, data: { x: 1280.5 + i, y: 720.25 + i } });

		const c = pair();
		c.rt('bulk', entries);               // warm the dictionary (all ASSIGN)
		const warm = encodeCursor('bulk', entries, c.enc); // all REF now

		const v1 = encodeCursor('bulk', entries);          // full-string wire
		const jsonBytes = JSON.stringify({ topic: '__cursor:board', event: 'bulk', data: entries, seq: 1 }).length;

		// The dictionary's own contribution is the warm-frame shrink over the
		// full-string wire: for 18-char clustered keys, >= 60% smaller. The
		// vs-JSON figure swings with how verbose the JSON float reprs are (real
		// demo positions are full doubles -> ~88-89% smaller; the bench reports
		// the precise number); assert a robust >= 80% floor here.
		expect(warm.length).toBeLessThan(v1.length * 0.4); // >= 60% smaller than full-string wire
		expect(warm.length).toBeLessThan(jsonBytes * 0.2);  // >= 80% smaller than JSON
		// And it still round-trips against the warmed decoder dictionary.
		const out = decodeCursor(warm, c.dec, SV);
		expect(out.data).toHaveLength(221);
		expect(out.data[42].key).toBe('instance-7f3a9c:42');
	});

	it('a declined frame leaves the encoder dictionary UNCHANGED (no phantom id)', () => {
		// This is the load-bearing invariant: a frame that falls back to JSON
		// never reaches the decoder, so any id assigned for it would desync every
		// later reference. The encoder must not mutate the dict for a null return.
		const c = pair();
		const before = c.enc.byKey.size;

		// bulk with a bad entry -> null, dict untouched
		expect(encodeCursor('bulk', [{ key: 'good', data: { x: 1, y: 2 } }, { key: 'bad', data: { z: 9 } }], c.enc)).toBeNull();
		expect(c.enc.byKey.size).toBe(before);
		expect(c.enc.byKey.has('good')).toBe(false);

		// join with a non-serializable user -> null, dict untouched
		const circular = {}; circular.self = circular;
		expect(encodeCursor('join', { key: 'jx', user: circular }, c.enc)).toBeNull();
		expect(c.enc.byKey.has('jx')).toBe(false);

		// catalog with a bad entry -> null, dict untouched
		expect(encodeCursor('catalog', [{ key: 'c1', user: { n: 1 } }, { key: 'c2', user: 1n }], c.enc)).toBeNull();
		expect(c.enc.byKey.has('c1')).toBe(false);

		// A subsequent valid frame for a brand-new key still ASSIGNs cleanly and
		// round-trips - proving the dict was not left in a half-mutated state.
		const ok = c.rt('update', { key: 'good', data: { x: 5, y: 6 } });
		expect(ok.out).toEqual({ event: 'update', data: { key: 'good', data: { x: 5, y: 6 } } });
	});

	it('evicts least-recently-used ids at the cap and still round-trips (16-bit space modeled tiny)', () => {
		const c = pair(2); // id space of 2
		// Touch a, b (fill the space), then c, d (each evicts the LRU). Every
		// frame must still decode to the right key via its KEY-ASSIGN.
		for (const k of ['a', 'b', 'c', 'd', 'a']) {
			const out = c.rt('update', { key: k, data: { x: 0, y: 0 } }).out;
			expect(out.data.key).toBe(k);
		}
		expect(c.enc.byKey.size).toBeLessThanOrEqual(2);
	});

	it('falls back to INLINE keys for the overflow within a single frame, never corrupting it', () => {
		// A single bulk referencing more distinct keys than the id space: the
		// first `maxEntries` get ids, the rest go INLINE (full string, no id), so
		// the frame still decodes exactly even though it cannot dictionary every
		// key in one pass.
		const c = pair(3);
		const entries = [];
		for (let i = 0; i < 10; i++) entries.push({ key: 'k' + i, data: { x: i, y: i } });
		const out = c.rt('bulk', entries).out;
		expect(out.data.map((e) => e.key)).toEqual(entries.map((e) => e.key));
	});

	it('a key still works after a REMOVE (no free-on-remove): the id stays bound and reusable', () => {
		const c = pair();
		c.rt('join', { key: 'p', user: { n: 1 } });          // ASSIGN p
		c.rt('remove', { key: 'p' });                         // remove (id stays bound)
		const reuse = c.rt('update', { key: 'p', data: { x: 1, y: 2 } });
		expect(reuse.out.data.key).toBe('p');
		// p was announced once and never re-announced: only the very first frame
		// carried the key string.
		expect(c.dec.byId.size).toBe(1);
	});

	it('drops a v2 frame with no decoder dictionary rather than mis-reading keyref varints', () => {
		const enc = new CursorEncodeDict();
		const good = encodeCursor('update', { key: 'x', data: { x: 1, y: 2 } }, enc);
		expect(decodeCursor(good, null, SV)).toBeNull();
		expect(decodeCursor(good, undefined, SV)).toBeNull();
	});

	it('drops an unknown schemaVersion rather than mis-decoding', () => {
		const enc = new CursorEncodeDict();
		const good = encodeCursor('update', { key: 'x', data: { x: 1, y: 2 } }, enc);
		expect(decodeCursor(good, new CursorDecodeDict(), 99)).toBeNull();
		expect(decodeCursor(good, new CursorDecodeDict(), 0)).toBeNull();
	});

	it.each([
		['bulk', [{ key: 'a', data: { x: 1, y: 1 } }, { key: 'b', data: { x: 2, y: 2 } }]],
		['catalog', [{ key: 'a', user: 'Ada' }, { key: 'b', user: 'Bob' }]],
		['join', { key: 'a', user: 'Ada' }]
	])('keeps the existing key bindings after a truncated %s', (event, data) => {
		const enc = new CursorEncodeDict(1);
		const dec = new CursorDecodeDict(1);
		const seed = encodeCursor('join', { key: 'old', user: 'Bob' }, enc);
		decodeCursor(seed, dec, SV);
		const good = encodeCursor(event, data, enc);
		expect(decodeCursor(good.subarray(0, -1), dec, SV)).toBeNull();
		expect([...dec.byId.values()]).toEqual(['old']);
		expect(decodeCursor(good, dec, SV)).toEqual({ event, data });
	});

	it('preserves the previous stamp and bindings across a truncated timed update', () => {
		const enc = new CursorTimeEncodeDict(() => 5000);
		const dec = new CursorDecodeDict();
		const data = { key: 'a', data: { x: 10, y: 20 } };
		const good = encodeCursor('update', data, enc);
		expect(decodeCursor(good.subarray(0, -1), dec, CURSOR_SCHEMA_VERSION_TIME)).toBeNull();
		expect(dec.lastT).toBe(-1);
		expect(dec.byId.size).toBe(0);
		expect(decodeCursor(good, dec, CURSOR_SCHEMA_VERSION_TIME)).toEqual({ event: 'update', data, t: 5000 });
	});

	it('keeps both stream axes when only the first value of a timed update is readable', () => {
		let stamp = 100;
		const enc = new CursorStreamEncodeDict(() => stamp);
		const dec = new CursorDecodeDict();
		const data = { key: 'a', data: { x: 10, y: 20 } };
		const seed = encodeCursor('update', data, enc);
		expect(decodeCursor(seed, dec, CURSOR_SCHEMA_VERSION_STREAM)?.data).toEqual(data);
		stamp += 16;
		const next = { key: 'a', data: { x: 11, y: 1.25 } };
		const good = encodeCursor('update', next, enc);
		expect(decodeCursor(good.subarray(0, -1), dec, CURSOR_SCHEMA_VERSION_STREAM)).toBeNull();
		expect(dec.slots.get('a').x.prev).toBe(10);
		expect(dec.slots.get('a').y.prev).toBe(20);
		expect(decodeCursor(good, dec, CURSOR_SCHEMA_VERSION_STREAM)).toEqual({ event: 'update', data: next, t: stamp });
	});

	it('commits stream positions, repeated refs and evictions only after the full bit block', () => {
		let stamp = 1000;
		const enc = new CursorStreamEncodeDict(() => stamp, 2);
		const dec = new CursorDecodeDict(2);
		const point = (key, x) => ({ key, data: { x, y: x * 2 } });
		for (const entry of [point('old', 1), point('keep', 2)]) {
			const seed = encodeCursor('update', entry, enc);
			expect(decodeCursor(seed, dec, CURSOR_SCHEMA_VERSION_STREAM)?.data).toEqual(entry);
		}
		const keys = new Map(dec.byId);
		const slots = new Map(Array.from(dec.slots, ([key, pair]) => [key, { x: { ...pair.x }, y: { ...pair.y } }]));
		expect(dec.slots).toEqual(slots);
		stamp += 16;
		const data = [point('keep', 8), point('keep', 10), point('new', 12)];
		const good = encodeCursor('bulk', data, enc);
		expect(decodeCursor(good.subarray(0, -1), dec, CURSOR_SCHEMA_VERSION_STREAM)).toBeNull();
		expect(dec.byId).toEqual(keys);
		expect(dec.slots).toEqual(slots);
		expect(dec.lastT).toBe(1000);
		expect(decodeCursor(good, dec, CURSOR_SCHEMA_VERSION_STREAM)).toEqual({ event: 'bulk', data, t: stamp });
		expect([...dec.slots.keys()].sort()).toEqual(['keep', 'new']);
		const next = point('keep', 14);
		expect(decodeCursor(encodeCursor('update', next, enc), dec, CURSOR_SCHEMA_VERSION_STREAM)?.data).toEqual(next);
	});

	it('a v2-unresolvable REF (decoder reset mid-stream) drops the frame rather than corrupting', () => {
		const enc = new CursorEncodeDict();
		encodeCursor('update', { key: 'q', data: { x: 1, y: 2 } }, enc); // ASSIGN q on the encoder
		const refFrame = encodeCursor('update', { key: 'q', data: { x: 3, y: 4 } }, enc); // REF q
		// A decoder that never saw the ASSIGN (e.g. reconnected) cannot resolve
		// the REF: drop, do not invent a key.
		expect(decodeCursor(refFrame, new CursorDecodeDict(), SV)).toBeNull();
	});

	it('keeps the full-string wire (schemaVersion 1) byte-identical and dict-independent', () => {
		const entries = [{ key: '42', data: { x: 1.5, y: 2.5 } }, { key: '7', data: { x: 3, y: 4 } }];
		// Passing a dictionary but decoding as v1 must ignore the dict entirely.
		const v1a = encodeCursor('bulk', entries);
		const v1b = encodeCursor('bulk', entries, { schemaVersion: 1 }); // non-dict state ignored
		expect([...v1a]).toEqual([...v1b]);
		expect(decodeCursor(v1a)).toEqual({ event: 'bulk', data: entries });
		expect(decodeCursor(v1a, new CursorDecodeDict(), CURSOR_SCHEMA_VERSION)).toEqual({ event: 'bulk', data: entries });
	});

	it('exposes the dictionary capability token and schema version of record', () => {
		expect(CURSOR_CAPABILITY).toBe('cursor.protocol:2');
		expect(CURSOR_SCHEMA_VERSION).toBe(1);
		expect(CURSOR_CAPABILITY_DICT).toBe('cursor.protocol:3');
		expect(CURSOR_SCHEMA_VERSION_DICT).toBe(2);
	});

	it('stamps schemaVersion 2 in the framework frame header for a dictionary payload', () => {
		const enc = new CursorEncodeDict();
		const payload = encodeCursor('update', { key: 'x', data: { x: 1, y: 2 } }, enc);
		const frame = buildBinaryFrame(CURSOR_SCHEMA_VERSION_DICT, 3, 5, payload);
		expect(frame[1]).toBe(CURSOR_SCHEMA_VERSION_DICT);
	});
});

describe('KeyEncodeDict / KeyDecodeDict capacity and eviction hooks', () => {
	function keyAssignBytes(id, key) {
		const w = new ByteWriter(16);
		w.varint(0);
		w.varint(id);
		w.str(key);
		return w.take();
	}

	it('enforces DEFAULT_MAX_ENTRIES (65,536) and custom maxEntries in KeyDecodeDict.readKey', () => {
		const decDefault = new KeyDecodeDict();
		expect(decDefault.maxEntries).toBe(DEFAULT_MAX_ENTRIES);
		expect(DEFAULT_MAX_ENTRIES).toBe(65536);

		// Highest valid id (65535) succeeds; 65536 throws RangeError without inserting.
		expect(decDefault.readKey(new ByteReader(keyAssignBytes(DEFAULT_MAX_ENTRIES - 1, 'ok')))).toBe('ok');
		expect(() => decDefault.readKey(new ByteReader(keyAssignBytes(DEFAULT_MAX_ENTRIES, 'oob')))).toThrow(RangeError);
		expect(decDefault.byId.has(DEFAULT_MAX_ENTRIES)).toBe(false);

		const decSmall = new KeyDecodeDict(2);
		expect(decSmall.readKey(new ByteReader(keyAssignBytes(0, 'a')))).toBe('a');
		expect(decSmall.readKey(new ByteReader(keyAssignBytes(1, 'b')))).toBe('b');
		expect(() => decSmall.readKey(new ByteReader(keyAssignBytes(2, 'c')))).toThrow(RangeError);
		expect(decSmall.byId.size).toBe(2);
	});

	it('invokes onEvict in lockstep on KeyEncodeDict and KeyDecodeDict when reusing an id', () => {
		const encEvicted = [];
		const decEvicted = [];
		const enc = new KeyEncodeDict(2, (key, id) => encEvicted.push([key, id]));
		const dec = new KeyDecodeDict(2, (key, id) => decEvicted.push([key, id]));

		for (const key of ['a', 'b', 'c', 'd']) {
			enc.beginFrame();
			const w = new ByteWriter(16);
			enc.writeKey(w, key);
			expect(dec.readKey(new ByteReader(w.take()))).toBe(key);
		}
		expect(encEvicted).toEqual([['a', 0], ['b', 1]]);
		expect(decEvicted).toEqual([['a', 0], ['b', 1]]);

		// Re-assigning the same key to its existing id does not fire onEvict.
		expect(dec.readKey(new ByteReader(keyAssignBytes(0, 'c')))).toBe('c');
		expect(decEvicted).toEqual([['a', 0], ['b', 1]]);
	});

	it('keeps CursorStreamEncodeDict and CursorDecodeDict slots lockstepped and bounded on LRU eviction', () => {
		let t = 1000;
		const enc = new CursorStreamEncodeDict(() => (t += 16), 2);
		const dec = new CursorDecodeDict(2);

		for (const [key, x, y] of [
			['a', 10, 20],
			['b', 30, 40],
			['a', 11, 21],
			['c', 50, 60], // evicts b
			['b', 99, 88], // re-appears fresh, evicts a
			['a', 1, 2]    // re-appears fresh, evicts c
		]) {
			const payload = encodeCursor('update', { key, data: { x, y } }, enc);
			expect(payload).not.toBeNull();
			const decoded = decodeCursor(payload, dec, CURSOR_SCHEMA_VERSION_STREAM);
			expect(decoded?.data).toEqual({ key, data: { x, y } });
			expect(enc.slots.size).toBeLessThanOrEqual(2);
			expect(dec.slots.size).toBeLessThanOrEqual(2);
			expect([...enc.slots.keys()].sort()).toEqual([...dec.slots.keys()].sort());
		}
	});
});

describe('KeyEncodeDict indexed min-heap oracle, scale, and smooth batch pinning', () => {
	/** Clean-room linear-scan reference matching the original Map-order LRU semantics. */
	class LinearRefEncodeDict {
		constructor(maxEntries, onEvict) {
			this.maxEntries = maxEntries;
			this.onEvict = onEvict;
			this.byKey = new Map();
			this.nextId = 0;
			this.clock = 0;
		}
		beginFrame() { this.clock++; }
		touch(key) {
			const e = this.byKey.get(key);
			if (e !== undefined) e.lastUsed = this.clock;
		}
		writeKey(w, key) {
			const e = this.byKey.get(key);
			if (e !== undefined) {
				e.lastUsed = this.clock;
				w.varint(e.id + 2);
				return;
			}
			const id = this._alloc();
			if (id < 0) {
				w.varint(1);
				w.str(key);
				return;
			}
			this.byKey.set(key, { id, lastUsed: this.clock });
			w.varint(0);
			w.varint(id);
			w.str(key);
		}
		_alloc() {
			if (this.nextId < this.maxEntries) return this.nextId++;
			let victimKey;
			let victimUsed = Infinity;
			let victimId = -1;
			for (const [k, e] of this.byKey) {
				if (e.lastUsed < this.clock && e.lastUsed < victimUsed) {
					victimUsed = e.lastUsed;
					victimKey = k;
					victimId = e.id;
				}
			}
			if (victimId < 0) return -1;
			this.byKey.delete(victimKey);
			if (this.onEvict) this.onEvict(victimKey, victimId);
			return victimId;
		}
	}

	function assertHeapInvariant(dict) {
		const h = dict._heap;
		if (dict.byKey.size < dict.maxEntries) {
			expect(h).toHaveLength(0);
			for (const entry of dict.byKey.values()) expect(entry.heapIdx).toBe(-1);
			return;
		}
		expect(h.length).toBe(dict.byKey.size);
		for (let i = 0; i < h.length; i++) {
			expect(h[i].heapIdx).toBe(i);
			expect(dict.byKey.get(h[i].key)).toBe(h[i]);
			const left = (i << 1) + 1;
			const right = left + 1;
			if (left < h.length) {
				expect(h[i].lastUsed < h[left].lastUsed || (h[i].lastUsed === h[left].lastUsed && h[i].insertSeq < h[left].insertSeq)).toBe(true);
			}
			if (right < h.length) {
				expect(h[i].lastUsed < h[right].lastUsed || (h[i].lastUsed === h[right].lastUsed && h[i].insertSeq < h[right].insertSeq)).toBe(true);
			}
		}
	}

	it('carries below-cap hits and pins into the first eviction', () => {
		const dict = new KeyEncodeDict(4);
		const writer = new ByteWriter(64);
		dict.beginFrame();
		for (const key of ['a', 'b', 'c']) dict.writeKey(writer, key);
		dict.beginFrame();
		dict.touch('a');
		dict.writeKey(writer, 'b');
		assertHeapInvariant(dict);
		dict.writeKey(writer, 'd');
		assertHeapInvariant(dict);
		dict.writeKey(writer, 'e');
		expect([...dict.byKey.keys()]).toEqual(['a', 'b', 'd', 'e']);
		assertHeapInvariant(dict);
	});

	it('is 100% byte-for-byte identical to a linear-scan reference across 500 randomized frames', () => {
		// Deterministic xorshift32 PRNG.
		let seed = 0x51a7f319;
		const nextU32 = () => {
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			return seed >>> 0;
		};

		for (const maxEntries of [1, 4, 16, 32]) {
			const frameHeapEvicts = [];
			const frameRefEvicts = [];
			const heapDict = new KeyEncodeDict(maxEntries, (k, id) => frameHeapEvicts.push([k, id]));
			const refDict = new LinearRefEncodeDict(maxEntries, (k, id) => frameRefEvicts.push([k, id]));
			const dec = new KeyDecodeDict(maxEntries);
			const keyPool = maxEntries * 3;

			for (let frame = 0; frame < 500; frame++) {
				frameHeapEvicts.length = 0;
				frameRefEvicts.length = 0;
				heapDict.beginFrame();
				refDict.beginFrame();
				// Mix small updates, bursts, ties, touches, and overflow frames (> maxEntries).
				const mode = nextU32() % 10;
				const count = mode === 0 ? maxEntries + 4 : 1 + (nextU32() % (maxEntries + 1));

				// Optional pre-frame pinning via touch() (mirrors smooth batch Pass 1).
				if (mode === 1 || mode === 2) {
					const pins = 1 + (nextU32() % Math.min(4, keyPool));
					for (let p = 0; p < pins; p++) {
						const k = 'k' + (nextU32() % keyPool);
						heapDict.touch(k);
						refDict.touch(k);
					}
				}

				const wHeap = new ByteWriter(64);
				const wRef = new ByteWriter(64);
				const frameKeys = [];
				for (let i = 0; i < count; i++) {
					const k = 'k' + (nextU32() % keyPool);
					frameKeys.push(k);
					heapDict.writeKey(wHeap, k);
					refDict.writeKey(wRef, k);
				}

				const bHeap = wHeap.take();
				const bRef = wRef.take();
				if (bHeap.length !== bRef.length || !bHeap.every((v, idx) => v === bRef[idx])) {
					expect(bHeap).toEqual(bRef);
				}
				if (frameHeapEvicts.length > 0 || frameRefEvicts.length > 0) {
					expect(frameHeapEvicts).toEqual(frameRefEvicts);
				}
				if (frame % 25 === 0) assertHeapInvariant(heapDict);

				// Verify every frame decodes cleanly through KeyDecodeDict.
				const r = new ByteReader(bHeap);
				for (let i = 0; i < frameKeys.length; i++) {
					if (dec.readKey(r) !== frameKeys[i]) expect(false).toBe(true);
				}
			}
			assertHeapInvariant(heapDict);
		}
	});

	it('handles 4096-entry scale with sustained evictions while preserving heap and decode lockstep', () => {
		const CAP = 4096;
		let evictions = 0;
		const enc = new KeyEncodeDict(CAP, () => { evictions++; });
		const dec = new KeyDecodeDict(CAP);

		// Fill all 4096 slots across 64 frames (64 keys/frame).
		for (let f = 0; f < 64; f++) {
			enc.beginFrame();
			const w = new ByteWriter(512);
			for (let j = 0; j < 64; j++) enc.writeKey(w, 'e:' + (f * 64 + j));
			const r = new ByteReader(w.take());
			for (let j = 0; j < 64; j++) expect(dec.readKey(r)).toBe('e:' + (f * 64 + j));
		}
		expect(enc.byKey.size).toBe(CAP);
		expect(evictions).toBe(0);

		// Churn 4096 brand-new keys across 64 frames -> every insert evicts O(log N).
		for (let f = 0; f < 64; f++) {
			enc.beginFrame();
			const w = new ByteWriter(512);
			for (let j = 0; j < 64; j++) enc.writeKey(w, 'n:' + (f * 64 + j));
			const r = new ByteReader(w.take());
			for (let j = 0; j < 64; j++) expect(dec.readKey(r)).toBe('n:' + (f * 64 + j));
		}
		expect(evictions).toBe(CAP);
		expect(enc.byKey.size).toBe(CAP);
		expect(dec.byId.size).toBe(CAP);
		assertHeapInvariant(enc);
	});

	it('keeps SmoothEncodeDict and SmoothDecodeDict lockstepped when a batch pins keys and triggers LRU eviction', () => {
		let t = 1000;
		const enc = new SmoothEncodeDict(() => (t += 16), 3);
		const dec = new SmoothDecodeDict(3);

		// Seed 3 keys: k0 (oldest), k1, k2 (newest).
		for (const [key, x] of [['k0', 1], ['k1', 2], ['k2', 3]]) {
			const payload = encodeSmooth('update', { key, data: { x, hp: 100 } }, enc);
			expect(decodeSmooth(payload, dec, SMOOTH_SCHEMA_VERSION)?.data).toEqual({ key, data: { x, hp: 100 } });
		}

		// Batch contains a brand-new key 'k3' FIRST, followed by 'k0' (which was
		// the heap root / oldest key!). Smooth Pass 1 calls dict.touch('k0'),
		// pushing 'k0' down the min-heap so 'k3' evicts 'k1' instead of 'k0',
		// keeping 'k0's planned delta valid!
		const batch = {
			updates: [
				{ key: 'k3', data: { x: 4, hp: 100 } },
				{ key: 'k0', data: { x: 1.5, hp: 100 } }
			]
		};
		const batchPayload = encodeSmooth('update-batch', batch, enc);
		expect(batchPayload).not.toBeNull();
		const decoded = decodeSmooth(batchPayload, dec, SMOOTH_SCHEMA_VERSION);
		expect(decoded?.event).toBe('update-batch');
		expect(decoded?.data.updates).toEqual(batch.updates);
		expect(enc.byKey.has('k0')).toBe(true);
		expect(enc.byKey.has('k1')).toBe(false);
		expect(enc.byKey.has('k2')).toBe(true);
		expect(enc.byKey.has('k3')).toBe(true);
		assertHeapInvariant(enc);
	});
});
