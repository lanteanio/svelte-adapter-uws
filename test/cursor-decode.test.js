// The cursor-store merge in plugins/cursor/decode.js, which the plain store and
// the canvas worker share: the catalog, join, roster, update, bulk and remove
// semantics, the user/position output join, and the maxAge sweep. The tests
// assert the exact positionMap / userMap / timestamps state and output Map
// each event leaves behind.

import { describe, it, expect, vi } from 'vitest';
import { applyEvent, mergeOutput, sweepExpired, sweepRoster } from '../src/plugins/cursor/decode.js';
import { ByteWriter } from '../src/runtime/wire.js';
import { BitWriter } from '../src/runtime/wire-bits.js';
import { createStreamSlot, writeStreamValue } from '../src/runtime/wire-stream.js';
import { DEFAULT_MAX_ENTRIES } from '../src/runtime/keydict.js';
import {
	decodeCursor,
	encodeCursor,
	CursorDecodeDict,
	CursorStreamEncodeDict,
	CURSOR_SCHEMA_VERSION,
	CURSOR_SCHEMA_VERSION_DICT,
	CURSOR_SCHEMA_VERSION_TIME,
	CURSOR_SCHEMA_VERSION_STREAM
} from '../src/plugins/cursor/codec.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';

function newState() {
	return { positionMap: new Map(), userMap: new Map(), timestamps: new Map() };
}

// Apply a fixed frame sequence at a pinned time so the timestamps (and thus the
// sweep) are deterministic. Returns the state plus the per-frame re-emit flags.
function applySequence(state, frames, now) {
	return frames.map((f) => applyEvent(state, f, now));
}

const SEQUENCE = [
	{ event: 'catalog', data: [{ key: 'a', user: { name: 'Ann' } }, { key: 'b', user: { name: 'Bo' } }] },
	{ event: 'join', data: { key: 'c', user: { name: 'Cy' } } },
	{ event: 'update', data: { key: 'a', data: { x: 1, y: 2 } } },
	{ event: 'bulk', data: [{ key: 'b', data: { x: 3, y: 4 } }, { key: 'c', data: { x: 5, y: 6 } }] },
	{ event: 'remove', data: { key: 'b' } }
];

describe('cursor decode applyEvent', () => {
	it('produces the exact positionMap / userMap for a fixed catalog/join/update/bulk/remove sequence', () => {
		const state = newState();
		applySequence(state, SEQUENCE, 1000);

		// catalog seeded a + b, join added c, remove dropped b from both Maps.
		expect([...state.userMap]).toEqual([
			['a', { name: 'Ann' }],
			['c', { name: 'Cy' }]
		]);
		// update set a, bulk set b + c, remove dropped b's position.
		expect([...state.positionMap]).toEqual([
			['a', { x: 1, y: 2 }],
			['c', { x: 5, y: 6 }]
		]);
		// remove cleared b's timestamp too; a + c stamped at the pinned time.
		expect([...state.timestamps]).toEqual([
			['a', 1000],
			['c', 1000]
		]);
	});

	it('builds the merged output skipping a position whose user is unknown', () => {
		const state = newState();
		applySequence(state, SEQUENCE, 1000);
		const merged = mergeOutput(state);
		expect([...merged]).toEqual([
			['a', { user: { name: 'Ann' }, data: { x: 1, y: 2 } }],
			['c', { user: { name: 'Cy' }, data: { x: 5, y: 6 } }]
		]);
	});

	it('hides a position until the user metadata arrives', () => {
		const state = newState();
		// A position arrives with no roster entry: tracked internally but never
		// surfaced in the output until a catalog, join or roster supplies the user.
		applyEvent(state, { event: 'update', data: { key: 'ghost', data: { x: 9, y: 9 } } }, 1000);
		expect(mergeOutput(state).size).toBe(0);
		expect(state.positionMap.has('ghost')).toBe(true);

		applyEvent(state, { event: 'join', data: { key: 'ghost', user: { name: 'G' } } }, 1000);
		expect([...mergeOutput(state)]).toEqual([['ghost', { user: { name: 'G' }, data: { x: 9, y: 9 } }]]);
	});

	it('catalog replaces the whole roster', () => {
		const state = newState();
		applyEvent(state, { event: 'catalog', data: [{ key: 'a', user: 1 }, { key: 'b', user: 2 }] }, 1000);
		applyEvent(state, { event: 'catalog', data: [{ key: 'b', user: 22 }, { key: 'd', user: 4 }] }, 1000);
		expect([...state.userMap]).toEqual([['b', 22], ['d', 4]]);
	});

	it('reports the re-emit flag per frame (true for a real change, false for a no-op)', () => {
		const state = newState();
		// A null frame and a malformed entry are no-ops; the real frames re-emit.
		expect(applyEvent(state, null, 1000)).toBe(false);
		expect(applyEvent(state, { event: 'join', data: { key: 7, user: {} } }, 1000)).toBe(false);
		expect(applyEvent(state, { event: 'update', data: { key: 42, data: {} } }, 1000)).toBe(false);
		expect(applyEvent(state, { event: 'remove', data: { key: 'absent' } }, 1000)).toBe(false);
		expect(applyEvent(state, { event: 'join', data: { key: 'a', user: {} } }, 1000)).toBe(true);
		expect(applyEvent(state, { event: 'update', data: { key: 'a', data: { x: 0, y: 0 } } }, 1000)).toBe(true);
		expect(applyEvent(state, { event: 'catalog', data: [] }, 1000)).toBe(true);
		expect(applyEvent(state, { event: 'bulk', data: [] }, 1000)).toBe(true);
	});

	it('remove returns false when it clears nothing', () => {
		const state = newState();
		expect(applyEvent(state, { event: 'remove', data: { key: 'nope' } }, 1000)).toBe(false);
	});
});

describe('cursor decode sweepExpired', () => {
	it('drops positions older than maxAge, keeps the roster, and reports a position was removed', () => {
		const state = newState();
		applyEvent(state, { event: 'catalog', data: [{ key: 'a', user: 1 }] }, 1000);
		applyEvent(state, { event: 'update', data: { key: 'a', data: { x: 1, y: 1 } } }, 1000);
		applyEvent(state, { event: 'join', data: { key: 'b', user: 2 } }, 5000);
		applyEvent(state, { event: 'update', data: { key: 'b', data: { x: 2, y: 2 } } }, 5000);

		// At now=5500 with maxAge=1000, a (ts 1000) is stale, b (ts 5000) survives.
		const changed = sweepExpired(state, 1000, 5500);
		expect(changed).toBe(true);
		expect([...state.positionMap]).toEqual([['b', { x: 2, y: 2 }]]);
		expect([...state.timestamps]).toEqual([['b', 5000]]);
		// a is still connected: maxAge never drops the roster (only catalog, join, periodic roster confirmation, remove, and 90 s lapse change it).
		expect([...state.userMap]).toEqual([['a', 1], ['b', 2]]);
		expect([...mergeOutput(state).keys()]).toEqual(['b']);
	});

	it('shows a swept cursor again as soon as its user moves', () => {
		const state = newState();
		applyEvent(state, { event: 'catalog', data: [{ key: 'b', user: { id: 'B' } }] }, 0);
		applyEvent(state, { event: 'bulk', data: [{ key: 'b', data: { x: 1, y: 1 } }] }, 0);
		expect([...mergeOutput(state).keys()]).toEqual(['b']);

		// b holds still past maxAge: the ghost goes.
		expect(sweepExpired(state, 10_000, 15_000)).toBe(true);
		expect(mergeOutput(state).size).toBe(0);

		// b moves again, through either position event, and keeps moving.
		applyEvent(state, { event: 'bulk', data: [{ key: 'b', data: { x: 50, y: 50 } }] }, 16_000);
		expect(mergeOutput(state)).toEqual(new Map([['b', { user: { id: 'B' }, data: { x: 50, y: 50 } }]]));
		for (let t = 17_000; t <= 116_000; t += 1000) {
			applyEvent(state, { event: 'update', data: { key: 'b', data: { x: t, y: 0 } } }, t);
			sweepExpired(state, 10_000, t);
			expect(mergeOutput(state).get('b')?.data, 't=' + t).toEqual({ x: t, y: 0 });
		}
	});

	it('leaves roster removal to remove and catalog', () => {
		const state = newState();
		applyEvent(state, { event: 'catalog', data: [{ key: 'a', user: 1 }, { key: 'b', user: 2 }] }, 0);
		applyEvent(state, { event: 'bulk', data: [{ key: 'a', data: {} }, { key: 'b', data: {} }] }, 0);
		sweepExpired(state, 1000, 5000);
		applyEvent(state, { event: 'remove', data: { key: 'a' } }, 5000);
		expect([...state.userMap.keys()]).toEqual(['b']);
		applyEvent(state, { event: 'catalog', data: [] }, 5000);
		expect(state.userMap.size).toBe(0);
		applyEvent(state, { event: 'update', data: { key: 'b', data: {} } }, 6000);
		expect(mergeOutput(state).size).toBe(0);
	});

	it('is a no-op for a non-positive maxAge', () => {
		const state = newState();
		applyEvent(state, { event: 'update', data: { key: 'a', data: {} } }, 1000);
		expect(sweepExpired(state, 0, 99999)).toBe(false);
		expect(sweepExpired(state, -1, 99999)).toBe(false);
		expect(state.positionMap.size).toBe(1);
	});

	it('returns false when an expired entry had no position to drop', () => {
		const state = newState();
		// A user-only entry (join with no following position) has no timestamp, so
		// the sweep never touches it: it was never in the output to begin with.
		applyEvent(state, { event: 'join', data: { key: 'a', user: 1 } }, 1000);
		expect(sweepExpired(state, 1000, 5000)).toBe(false);
		expect(state.userMap.has('a')).toBe(true);
	});
});

describe('cursor membership renewals', () => {
	it('preserves independent trackers and leaves older backends in control of their keys', () => {
		const state = { ...newState(), rosterSeen: new Map() };
		applyEvent(state, { event: 'catalog', data: [
			{ key: 'old', user: 'legacy' }, { key: 'here', user: 'local', renew: true }
		] }, 0);
		applyEvent(state, { event: 'roster', data: [{ key: 'there', user: 'remote' }] }, 0);
		applyEvent(state, { event: 'update', data: { key: 'old', data: {} } }, 1);
		applyEvent(state, { event: 'roster', data: [{ key: 'there', user: 'remote' }] }, 85_000);
		expect(sweepRoster(state, 100_000)).toBe(true);
		expect([...state.userMap.keys()]).toEqual(['old', 'there']);
		expect([...mergeOutput(state).keys()]).toEqual(['old']);
	});

	it('uses monotonic time by default so a forward Date.now jump does not expire confirmed members', () => {
		const state = { ...newState(), rosterSeen: new Map() };
		const baseWall = Date.now();
		const wallSpy = vi.spyOn(Date, 'now').mockReturnValue(baseWall);
		try {
			applyEvent(state, { event: 'catalog', data: [{ key: 'a', user: { name: 'Ann' }, renew: true }] });
			applyEvent(state, { event: 'update', data: { key: 'a', data: { x: 1, y: 2 } } });
			// Step wall clock forward past the 90 s roster lease while monotonic time does not advance.
			wallSpy.mockReturnValue(baseWall + 120_000);
			expect(sweepRoster(state)).toBe(false);
			expect(state.userMap.has('a')).toBe(true);
			expect(mergeOutput(state).has('a')).toBe(true);
		} finally {
			wallSpy.mockRestore();
		}
	});

	it('expires confirmed members when monotonic time advances past 90 seconds even if Date.now is frozen', () => {
		const state = { ...newState(), rosterSeen: new Map() };
		let mono = 10_000;
		const frozenWall = 1_700_000_000_000;
		setRuntimeEnv({ clock: { now: () => frozenWall, monotonic: () => mono } });
		try {
			applyEvent(state, { event: 'catalog', data: [{ key: 'a', user: { name: 'Ann' }, renew: true }] });
			applyEvent(state, { event: 'update', data: { key: 'a', data: { x: 1, y: 2 } } });
			mono += 89_000;
			expect(sweepRoster(state)).toBe(false);
			expect(state.userMap.has('a')).toBe(true);
			mono += 2_000;
			expect(sweepRoster(state)).toBe(true);
			expect(state.userMap.has('a')).toBe(false);
			expect(mergeOutput(state).has('a')).toBe(false);
		} finally {
			resetRuntimeEnv();
		}
	});
});

describe('decodeCursor count bounds', () => {
	it('rejects truncated frames with huge varint counts before allocating arrays', () => {
		const OriginalArray = globalThis.Array;
		const allocated = [];
		globalThis.Array = new Proxy(OriginalArray, {
			construct(target, args, newTarget) {
				if (args.length === 1 && typeof args[0] === 'number') allocated.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			},
			apply(target, thisArg, args) {
				if (args.length === 1 && typeof args[0] === 'number') allocated.push(args[0]);
				return Reflect.apply(target, thisArg, args);
			}
		});
		try {
			// 100000 encoded as LEB128 varint is [0xa0, 0x8d, 0x06]: 4 bytes total with op.
			const bulkHuge = new Uint8Array([2, 0xa0, 0x8d, 0x06]);
			const catalogHuge = new Uint8Array([5, 0xa0, 0x8d, 0x06]);
			// Stamped bulk: [op=2][t=0][count=100000] (5 bytes total, 0 entry bytes remaining).
			const stampedHuge = new Uint8Array([2, 0, 0xa0, 0x8d, 0x06]);
			// Non-safe-integer overflow varint (> 2^53).
			const overflowCount = new Uint8Array([2, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]);
			// Streamed bulk claiming 2 entries with only 2 trailing bytes (minimum is 3: 2 keyrefs + 8 bits).
			const streamShort = new Uint8Array([2, 0, 2, 2, 2]);

			expect(decodeCursor(bulkHuge, undefined, CURSOR_SCHEMA_VERSION)).toBeNull();
			expect(decodeCursor(bulkHuge, new CursorDecodeDict(), CURSOR_SCHEMA_VERSION_DICT)).toBeNull();
			expect(decodeCursor(stampedHuge, new CursorDecodeDict(), CURSOR_SCHEMA_VERSION_TIME)).toBeNull();
			expect(decodeCursor(stampedHuge, new CursorDecodeDict(), CURSOR_SCHEMA_VERSION_STREAM)).toBeNull();
			expect(decodeCursor(catalogHuge, undefined, CURSOR_SCHEMA_VERSION)).toBeNull();
			expect(decodeCursor(catalogHuge, new CursorDecodeDict(), CURSOR_SCHEMA_VERSION_DICT)).toBeNull();
			expect(decodeCursor(overflowCount, undefined, CURSOR_SCHEMA_VERSION)).toBeNull();
			expect(decodeCursor(streamShort, new CursorDecodeDict(), CURSOR_SCHEMA_VERSION_STREAM)).toBeNull();
			expect(allocated).toEqual([]);
		} finally {
			globalThis.Array = OriginalArray;
		}
	});

	it('decodes an update of a known cursor without copying the streams', () => {
		const enc = new CursorStreamEncodeDict(() => 1000);
		const dec = new CursorDecodeDict();
		const point = (x) => ({ key: 'a', data: { x, y: 2 } });
		const read = (bytes) => decodeCursor(bytes, dec, CURSOR_SCHEMA_VERSION_STREAM)?.data;
		expect(read(encodeCursor('update', point(1), enc))).toEqual(point(1));
		const frames = [2, 3, 5.5, 5.5].map((x) => encodeCursor('update', point(x), enc));
		const NativeMap = globalThis.Map;
		let maps = 0;
		globalThis.Map = new Proxy(NativeMap, {
			construct(target, args) { maps++; return Reflect.construct(target, args); }
		});
		try {
			expect(read(frames[0].subarray(0, -1))).toBeUndefined();
			expect(frames.map(read)).toEqual([2, 3, 5.5, 5.5].map(point));
			expect(maps).toBe(0);
		} finally {
			globalThis.Map = NativeMap;
		}
	});

	it('still decodes valid empty and minimum-sized bulk and catalog payloads', () => {
		expect(decodeCursor(encodeCursor('bulk', []), undefined, CURSOR_SCHEMA_VERSION)).toEqual({ event: 'bulk', data: [] });
		expect(decodeCursor(encodeCursor('catalog', []), undefined, CURSOR_SCHEMA_VERSION)).toEqual({ event: 'catalog', data: [] });
		// Minimum-sized catalog entry: empty key (1 byte) + "0" JSON string (2 bytes) = 3 bytes.
		expect(decodeCursor(encodeCursor('catalog', [{ key: '', user: 0 }]), undefined, CURSOR_SCHEMA_VERSION))
			.toEqual({ event: 'catalog', data: [{ key: '', user: 0 }] });

		// Minimum-sized streamed bulk: stationary repeated cursors take 1 byte keyref + 4 bits each.
		let t = 1000;
		const enc = new CursorStreamEncodeDict(() => (t += 16));
		const dec = new CursorDecodeDict();
		const entries = [
			{ key: 'a', data: { x: 10, y: 20 } },
			{ key: 'b', data: { x: 30, y: 40 } },
			{ key: 'c', data: { x: 50, y: 60 } }
		];
		expect(decodeCursor(encodeCursor('bulk', entries, enc), dec, CURSOR_SCHEMA_VERSION_STREAM)?.data).toEqual(entries);
		// Second identical frame encodes every position in 4 bits (dod === 0 for x and y).
		const minimalStream = encodeCursor('bulk', entries, enc);
		expect(decodeCursor(minimalStream, dec, CURSOR_SCHEMA_VERSION_STREAM)?.data).toEqual(entries);
	});
});

describe('decodeCursor stateful dictionary bounds', () => {
	function inlineStreamUpdate(key, x, y, stamp = 0) {
		const w = new ByteWriter(32);
		w.u8(1); // OP_UPDATE
		w.varint(stamp);
		w.varint(1); // INLINE keyref (v === 1)
		w.str(key);
		const bw = new BitWriter();
		writeStreamValue(bw, createStreamSlot(), Math.fround(x));
		writeStreamValue(bw, createStreamSlot(), Math.fround(y));
		w.bytes(bw.finish());
		return w.take();
	}

	function keyAssignDictUpdate(id, key, x, y) {
		const w = new ByteWriter(32);
		w.u8(1); // OP_UPDATE
		w.varint(0); // KEY-ASSIGN (v === 0)
		w.varint(id);
		w.str(key);
		w.f32(x);
		w.f32(y);
		return w.take();
	}

	it('rejects KEY-ASSIGN ids at or above the 65,536 dictionary cap', () => {
		const dec = new CursorDecodeDict();
		expect(decodeCursor(keyAssignDictUpdate(DEFAULT_MAX_ENTRIES - 1, 'edge', 1, 2), dec, CURSOR_SCHEMA_VERSION_DICT))
			.toEqual({ event: 'update', data: { key: 'edge', data: { x: 1, y: 2 } } });
		expect(decodeCursor(keyAssignDictUpdate(DEFAULT_MAX_ENTRIES, 'overflow', 1, 2), dec, CURSOR_SCHEMA_VERSION_DICT))
			.toBeNull();
		expect(dec.byId.has(DEFAULT_MAX_ENTRIES)).toBe(false);
	});

	it('bounds CursorDecodeDict.slots against adversarial INLINE (v === 1) key floods', () => {
		const dec = new CursorDecodeDict(3);
		for (let i = 0; i < 3; i++) {
			const res = decodeCursor(inlineStreamUpdate(`k${i}`, i, i + 1, i === 0 ? 1000 : 16), dec, CURSOR_SCHEMA_VERSION_STREAM);
			expect(res?.data).toEqual({ key: `k${i}`, data: { x: i, y: i + 1 } });
		}
		expect(dec.slots.size).toBe(3);

		// A 4th distinct INLINE key exceeds the cap and fails cleanly without growing slots.
		expect(decodeCursor(inlineStreamUpdate('k3', 9, 9, 16), dec, CURSOR_SCHEMA_VERSION_STREAM)).toBeNull();
		expect(dec.slots.size).toBe(3);
		expect(dec.slots.has('k3')).toBe(false);

		// Default cap enforces DEFAULT_MAX_ENTRIES (65,536) on CursorDecodeDict.slots.
		const decDefault = new CursorDecodeDict();
		for (let i = 0; i < DEFAULT_MAX_ENTRIES; i++) {
			decDefault.slots.set(`p${i}`, { x: createStreamSlot(), y: createStreamSlot() });
		}
		expect(decodeCursor(inlineStreamUpdate('overflow', 1, 2, 1000), decDefault, CURSOR_SCHEMA_VERSION_STREAM)).toBeNull();
		expect(decDefault.slots.size).toBe(DEFAULT_MAX_ENTRIES);
	});

	it('falls back cleanly without mutating encoder state when a streamed bulk exceeds maxEntries distinct keys', () => {
		let t = 1000;
		const enc = new CursorStreamEncodeDict(() => (t += 16), 2);
		const entries = [
			{ key: 'a', data: { x: 1, y: 2 } },
			{ key: 'b', data: { x: 3, y: 4 } },
			{ key: 'c', data: { x: 5, y: 6 } }
		];
		expect(encodeCursor('bulk', entries, enc)).toBeNull();
		expect(enc.byKey.size).toBe(0);
		expect(enc.slots.size).toBe(0);
		expect(enc.lastT).toBe(-1);
	});
});
