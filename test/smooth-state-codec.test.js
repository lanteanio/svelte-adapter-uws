import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { ByteWriter } from '../src/runtime/wire.js';
import { encodeCell, decodeCell } from '../src/plugins/smooth/cell-codec.js';
import { BitWriter } from '../src/runtime/wire-bits.js';
import { createStreamSlot, writeSmoothValue } from '../src/runtime/wire-stream.js';
import { writeValue } from '../src/runtime/wire-value.js';
import {
	encodeSmooth,
	decodeSmooth,
	SmoothEncodeDict,
	SmoothDecodeDict,
	SMOOTH_CAPABILITY,
	SMOOTH_SCHEMA_VERSION,
	MAX_BINARY_STATE_BYTES,
	OP_ACK,
	OP_REMOVE,
	OP_STATE_DELTA,
	OP_STATE_DELTA_SAME,
	OP_UPDATE_BATCH,
	OP_STATE_BINARY,
	ACK_SUB_XY,
	ACK_SUB_JSON,
	ACK_SUB_VALUE,
	ACK_SUB_DELTA,
	ACK_SUB_BINARY,
	ACK_FLAG_ID_DELTA,
	ACK_FLAG_T_DELTA
} from '../src/plugins/smooth/codec.js';
import {
	createSmoothWireCodec,
	smoothWireCodec,
	features
} from '../src/plugins/smooth/server.js';
import { WS_CAPS } from '../src/runtime/utils.js';
import { mockWs } from './_helpers.js';

it.each(['update', 'update-batch'])('matches JSON for Date and custom serializers in %s', event => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	const custom = { toJSON(key) { return 'key-' + key; } };
	const inherited = Object.assign(Object.create(custom), { x: 1, y: 2 });
	const shadowed = { x: 1, toJSON: Object.assign(function (key) { return key + this.x; }, { call: null }) };
	const time = new Date(2100);
	const states = [
		{ steps: 1 }, time, custom, inherited, shadowed, { time, custom, shadowed }, [custom, time],
		{ nested: [{ when: time }, custom] }, Object(7), { steps: 2 }
	];
	for (const state of states) {
		const row = { key: 'p', data: state };
		const data = event === 'update' ? row : { updates: [row, { key: 'q', data: { t: 1 } }] };
		const bytes = encodeSmooth(event, data, enc);
		expect(bytes).toBeInstanceOf(Uint8Array);
		expect(decodeSmooth(bytes, dec)?.data).toEqual(JSON.parse(JSON.stringify(data)));
	}
});

it('sends the other rows of a group compactly after one row needed JSON', () => {
	const big = Array.from({ length: 40000 }, (_, i) => i % 90);
	const row = (key, data) => ({ key, data });
	// An unpaired surrogate sends b as JSON after its list was already written.
	const updates = [
		row('a', { item: { id: 1 }, tag: 'left' }), row('b', { list: big, text: '\ud800' }),
		row('c', { list: big, item: { id: 2 } }), row('d', { list: big.slice(0, 20000), long: 'z'.repeat(100) })
	];
	const frame = encodeSmooth('update-batch', { updates }, new SmoothEncodeDict(() => 1));
	expect(decodeSmooth(frame, new SmoothDecodeDict())?.data).toEqual({ updates });
	expect(Buffer.from(frame).toString('latin1').split('[0,1,2')).toHaveLength(2);
});

it.each(['update', 'update-batch'])('keeps the existing BigInt representation during a JSON retry in %s', event => {
	const row = { key: 'p', data: { nested: [1n], date: new Date(0) } };
	const bytes = encodeSmooth(event, event === 'update' ? row : { updates: [row] }, new SmoothEncodeDict(() => 1));
	const result = decodeSmooth(bytes, new SmoothDecodeDict())?.data;
	expect((event === 'update' ? result : result?.updates[0])?.data).toEqual({ nested: [null], date: new Date(0).toJSON() });
});

it.each(['update', 'update-batch'])('keeps bytes beside serialized and boxed fields in %s', event => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	const bytes = Uint8Array.of(1, 2);
	const when = new Date(0);
	const read = state => {
		const row = { key: 'p', data: state };
		const result = decodeSmooth(encodeSmooth(event, event === 'update' ? row : { updates: [row] }, enc), dec)?.data;
		return (event === 'update' ? result : result?.updates[0])?.data;
	};
	for (let hp = 1; hp < 4; hp++) {
		expect(read({ hp, when, bytes, buffer: Buffer.from(bytes), list: [bytes, when], lives: Object(2), tag: Object('a'), on: Object(false), big: Object(3n) })).toEqual({
			hp, when: when.toJSON(), bytes, buffer: bytes, list: [bytes, when.toJSON()], lives: 2, tag: 'a', on: false, big: null
		});
	}
	// A serializer can leave its field out.
	const none = { toJSON() {} };
	expect(read({ hp: 5, when: none, list: [none], nested: { none } })).toEqual({ hp: 5, list: [null], nested: {} });
});

it.each(['cell', 'cell-batch', 'ack'])('delivers typed arrays in %s as JSON does', event => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	for (const data of [{ a: Uint8Array.of(7, 8) }, Uint8Array.of(9), [new Float32Array([1.5]), Uint8Array.of()], { b: Buffer.from('x') }]) {
		const entry = { key: 'p', data };
		const result = event === 'ack' ? decodeSmooth(encodeSmooth('ack', { id: 1, t: 1, state: data }, enc), dec).data.state
			: event === 'cell' ? decodeCell(encodeCell('update', { ...entry, t: 1 })).data.data
				: decodeCell(encodeCell('cell-batch', { entries: [entry], t: 1 })).data.entries[0].data;
		expect(result).toEqual(JSON.parse(JSON.stringify(data)));
	}
});

it.each(['update', 'update-batch'])('uses each getter once on a JSON retry in %s', event => {
	let reads = 0;
	const nested = { get n() { return ++reads; } };
	const row = { key: 'p', data: { get n() { return ++reads; }, nested, when: new Date(0), last: 'x\ud800' } };
	const bytes = encodeSmooth(event, event === 'update' ? row : { updates: [row] }, new SmoothEncodeDict(() => 1));
	expect(Buffer.from(bytes).includes('"n":1'), 'sent as JSON').toBe(true);
	const result = decodeSmooth(bytes, new SmoothDecodeDict())?.data;
	expect((event === 'update' ? result : result?.updates[0])?.data).toEqual({
		n: 1, nested: { n: 2 }, when: new Date(0).toJSON(), last: 'x\ud800'
	});
	expect(reads).toBe(2);
});

it('keeps a short integer stop on the moving set, then drops a resting field', () => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	const payloads = [[1, 2], [2, 4], [3, 4], [4, 4], [5, 6]].map(([x, y]) => {
		const data = { key: 'p', data: { x, y, name: 'cat' } };
		const bytes = encodeSmooth('update', data, enc);
		expect(decodeSmooth(bytes, dec).data).toEqual(data);
		return bytes;
	});
	expect(payloads[2][0]).toBe(OP_STATE_DELTA_SAME);
	expect(payloads[3][0]).toBe(OP_STATE_DELTA);
});

it('reuses stream lookups only while numeric groups repeat the same entities', () => {
	class StreamMaps extends Map {
		reads = 0;
		get(key) {
			this.reads++;
			return super.get(key);
		}
	}
	const enc = new SmoothEncodeDict(() => 1, 4);
	const dec = new SmoothDecodeDict(4);
	dec.slots = new StreamMaps();
	let n = 0;
	const group = (keys, retry = false) => {
		n++;
		const updates = keys.map((key, i) => ({ key, data: { x: n + i, y: n * 2 + i, hp: 100 - n } }));
		const bytes = encodeSmooth('update-batch', { updates }, enc);
		dec.slots.reads = 0;
		if (retry) {
			expect(decodeSmooth(bytes.slice(0, -1), dec)).toBeNull();
			expect(decodeSmooth(Uint8Array.of(...bytes, 1), dec)).toBeNull();
		}
		expect(decodeSmooth(bytes, dec)?.data).toEqual({ updates });
		return dec.slots.reads;
	};
	const keys = ['a', 'b', 'c', 'd'];
	group(keys);
	group(keys);
	expect(group(keys)).toBe(0);
	expect(group(keys.toReversed())).toBeGreaterThan(0);
	group(['a', 'b', 'd', 'c'], true);
	group(keys);
	group(keys);
	expect(group(keys)).toBe(0);
	const replacement = { key: 'other', data: { x: 8, y: 1, hp: 98 } };
	expect(decodeSmooth(encodeSmooth('update', replacement, enc), dec)?.data).toEqual(replacement);
	group(['other', 'b', 'c', 'd'], true);
	group(keys, true);
});

it('reads a group once when an entity enters, leaves, returns or sends a plain position', () => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	const lookups = vi.spyOn(dec.byId, 'get');
	const known = (n) => ['a', 'b'].map(key => ({ key, data: { x: n, hp: 100 - n } }));
	const state = () => structuredClone([dec.byId, dec.slots, dec.lastNum, dec.baseline]);
	const read = (updates) => {
		const bytes = encodeSmooth('update-batch', { updates }, enc);
		const before = state();
		for (const bad of [bytes.slice(0, -1), Uint8Array.of(...bytes, 1)]) {
			expect(decodeSmooth(bad, dec)).toBeNull();
			expect(state()).toEqual(before);
		}
		lookups.mockClear();
		expect(decodeSmooth(bytes, dec)?.data).toEqual({ updates });
		return lookups.mock.calls.length;
	};
	for (const n of [1, 3, 6]) read(known(n));
	const c = { x: 5, hp: 7 };
	const counts = [];
	for (const [n, row] of [{ data: c }, { remove: true }, { data: c }, { data: { hp: 7 } }, { data: { x: 1, y: 0.5 } }, { data: [3] }, { remove: true }].entries()) {
		// One lookup for each row, and a second one to assign an id.
		counts.push(read([known(10 + n)[0], { key: 'c', ...row }, known(20 + n)[1]]));
	}
	expect(counts).toEqual([4, 3, 3, 3, 3, 3, 3]);
	expect(dec.baseline.has('c')).toBe(false);
	expect(dec.slots.has('c')).toBe(false);
});

it('reuses live streams across mixed groups and retires fields only after the last bit', () => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	for (let tick = 0; tick < 6; tick++) {
		const updates = ['first', 'last'].map(key => ({
			key,
			data: { x: tick, tag: key + tick, hp: tick % 2 ? 'paused' : tick, ...(tick % 2 ? {} : { n: tick }) }
		}));
		const bytes = encodeSmooth('update-batch', { updates }, enc);
		const stream = dec.slots.get('first')?.get('x');
		if (tick) {
			const snapshot = () => structuredClone([dec.slots, dec.lastNum, dec.baseline]);
			const before = snapshot();
			for (const bad of [bytes.slice(0, -1), Uint8Array.of(...bytes, 1)]) {
				expect(decodeSmooth(bad, dec)).toBeNull();
				expect(snapshot()).toEqual(before);
			}
		}
		expect(decodeSmooth(bytes, dec)?.data.updates).toEqual(updates);
		if (tick) expect(dec.slots.get('first').get('x')).toBe(stream);
		expect([...dec.slots.get('last').keys()]).toEqual(tick % 2 ? ['x'] : ['x', 'hp', 'n']);
	}
});

it('counts literal nodes once when a later row requires the general group decoder', () => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	for (const next of [false, true]) {
		const updates = [
			{ key: 'p', data: { x: Number(next), items: Array(next ? 33400 : 1).fill(1) } },
			next ? { key: 'q', remove: true } : { key: 'q', data: { n: 1 } }
		];
		const bytes = encodeSmooth('update-batch', { updates }, enc);
		expect(decodeSmooth(bytes, dec)?.data.updates).toEqual(updates);
	}
});

it('restores every stream when a numeric group ends early or has trailing data', () => {
	const enc = new SmoothEncodeDict(() => 1);
	const dec = new SmoothDecodeDict();
	for (let tick = 0; tick < 8; tick++) {
		const updates = Array.from({ length: 10 }, (_, n) => ({
			key: 'p' + n,
			data: { a: n + tick, b: Math.fround((tick + n) / 3), c: 1 / (tick + n + 1), d: tick < 3 ? n : n + tick }
		}));
		const bytes = encodeSmooth('update-batch', { updates }, enc);
		if (tick >= 2) {
			const snapshot = () => Array.from(dec.slots, ([name, fields]) => [
				name,
				Array.from(fields, ([field, slot]) => [field, { ...slot }])
			]);
			const slots = snapshot();
			for (const bad of [bytes.slice(0, -1), Uint8Array.of(...bytes, 1)]) {
				expect(decodeSmooth(bad, dec)).toBeNull();
				expect(snapshot()).toEqual(slots);
			}
		}
		expect(decodeSmooth(bytes, dec)?.data.updates).toEqual(updates);
	}
});

it.each(['ack', 'update', 'update-batch', 'cell', 'cell-batch'])('writes the validated XY coordinates once for %s', (event) => {
	let reads = 0;
	const state = { get x() { return ++reads === 1 ? 10 : undefined; }, y: 1 };
	const row = { key: 'p', data: state };
	const xy = { x: 10, y: 1 };
	if (event === 'cell') {
		expect(decodeCell(encodeCell('update', { ...row, t: 10 })).data.data).toEqual(xy);
	} else if (event === 'cell-batch') {
		expect(decodeCell(encodeCell(event, { entries: [row], t: 10 })).data.entries[0].data).toEqual(xy);
	} else {
		const data = event === 'ack' ? { id: 1, t: 10, state } : event === 'update' ? row : { updates: [row] };
		const bytes = encodeSmooth(event, data, new SmoothEncodeDict(() => 10));
		const result = decodeSmooth(bytes, new SmoothDecodeDict(), 1).data;
		expect(event === 'ack' ? result.state : event === 'update' ? result.data : result.updates[0].data).toEqual(xy);
	}
	expect(reads).toBe(1);
});

it('declines lossy cell identities, including removals', () => {
	const key = 'player\ud83d';
	expect(encodeCell('remove', { key })).toBeNull();
	expect(encodeCell('update', { key, data: { x: 1, y: 1 }, t: 10 })).toBeNull();
	expect(encodeCell('cell-batch', { entries: [{ key, remove: true }], t: 10 })).toBeNull();
});

it.each([
	{ name: 'player\ud83d' },
	{ votes: { '\ud83d': 1, '\ud83e': 2, '\ufffd': 3 } },
	{ '\ud83d': 1, '\ud83e': 2, '\ufffd': 3 },
	['ok', '\udc00']
])('preserves unpaired code units in cell updates, groups and acknowledgements (%j)', state => {
	const entry = { key: 'p', data: state };
	const expected = JSON.parse(JSON.stringify(state));
	expect(decodeCell(encodeCell('update', { ...entry, t: 10 })).data.data).toEqual(expected);
	const entries = [{ key: 'left', data: 2 }, entry, { key: 'right', remove: true }];
	expect(decodeCell(encodeCell('cell-batch', { entries, t: 10 })).data.entries).toEqual([
		{ event: 'update', ...entries[0] },
		{ event: 'update', key: 'p', data: expected },
		{ event: 'remove', key: 'right' }
	]);
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	for (const [i, value] of [{ score: 1 }, state, { score: 2 }].entries()) {
		const data = { id: i + 1, t: 10 + i, state: value };
		const bytes = encodeSmooth('ack', data, enc);
		expect(decodeSmooth(bytes, dec, 1).data).toEqual(data);
	}
});

/** Scripted deterministic wall clock for encoder tests. */
function scriptedTime(values) {
	let i = 0;
	return () => values[Math.min(i++, values.length - 1)];
}

/** Sample 12-byte raw binary state codec: { x: f32, y: f32, hp: u16, flags: u16 }. */
function encodeCustomBinary(state) {
	if (!state || typeof state !== 'object' || state.__kind !== 'ship') return null;
	const buf = new ArrayBuffer(12);
	const view = new DataView(buf);
	view.setFloat32(0, state.x, false);
	view.setFloat32(4, state.y, false);
	view.setUint16(8, state.hp, false);
	view.setUint16(10, state.flags, false);
	return new Uint8Array(buf);
}

function decodeCustomBinary(bytes) {
	if (bytes.byteLength !== 12) throw new RangeError('bad ship binary payload');
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return {
		__kind: 'ship',
		x: view.getFloat32(0, false),
		y: view.getFloat32(4, false),
		hp: view.getUint16(8, false),
		flags: view.getUint16(10, false)
	};
}

describe('smooth.protocol:1 constants & codec factories', () => {
	it('attaches dictionary only to smooth.protocol:1 sockets and resets ack state on detach', () => {
		const codec = createSmoothWireCodec({ timeSource: scriptedTime([1000]), encodeBinary: encodeCustomBinary });
		const wsV1 = mockWs();
		wsV1.getUserData()[WS_CAPS] = new Set();
		expect(codec.state.onAttach(wsV1)).toBeNull();

		const wsV2 = mockWs();
		wsV2.getUserData()[WS_CAPS] = new Set([SMOOTH_CAPABILITY]);
		const st = codec.state.onAttach(wsV2);
		expect(st).toBeInstanceOf(SmoothEncodeDict);
		expect(st.schemaVersion).toBe(1);

		codec.encode('ack', { id: 10, t: 5000, state: { hp: 50, x: 1.5 } }, st);
		expect(st.lastAckId).toBe(10);
		expect(st.lastAckT).toBe(5000);
		codec.state.onDetach(wsV2, st);
		expect(st.lastAckId).toBe(-1);
		expect(st.lastAckT).toBeNull();
		expect(st.ackSlots.size + st.ackValues.size).toBe(0);
	});
});

describe('smooth.protocol:1 OP_STATE_BINARY (raw binary state payloads)', () => {
	it('round-trips raw binary state with zero JSON.stringify / JSON.parse calls and owned slices', () => {
		const enc = new SmoothEncodeDict(scriptedTime([5000, 5016]), { version: 1, encodeBinary: encodeCustomBinary });
		let receivedSlice = null;
		const dec = new SmoothDecodeDict({
			version: 1,
			decodeBinary: (bytes) => {
				receivedSlice = bytes;
				return decodeCustomBinary(bytes);
			}
		});

		const stringifySpy = vi.spyOn(JSON, 'stringify');
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			const state = { __kind: 'ship', x: 12.5, y: -4.25, hp: 99, flags: 7 };
			const frame = encodeSmooth('update', { key: 'ship:1', data: state }, enc);
			expect(frame).toBeInstanceOf(Uint8Array);
			expect(frame[0]).toBe(OP_STATE_BINARY);

			const copy = new Uint8Array(frame);
			const decoded = decodeSmooth(copy, dec, 1);
			expect(decoded).toEqual({ event: 'update', data: { key: 'ship:1', data: state }, t: 5000 });
			expect(stringifySpy).not.toHaveBeenCalled();
			expect(parseSpy).not.toHaveBeenCalled();

			// Owned-slice check: mutating the input frame buffer after decode must not
			// mutate the slice passed into decodeBinary.
			const snap = Array.from(receivedSlice);
			copy.fill(0xff);
			expect(Array.from(receivedSlice)).toEqual(snap);
		} finally {
			stringifySpy.mockRestore();
			parseSpy.mockRestore();
		}
	});

	it('falls back seamlessly to OP_XY / OP_STATE_DELTA / OP_STATE when encodeBinary returns null', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000, 1016, 1032]), { version: 1, encodeBinary: encodeCustomBinary });
		const dec = new SmoothDecodeDict({ version: 1, decodeBinary: decodeCustomBinary });

		const fXY = encodeSmooth('update', { key: 'a', data: { x: 1.5, y: 2.5 } }, enc);
		const fObj = encodeSmooth('update', { key: 'b', data: { x: 1.5, y: 2.5, hp: 100 } }, enc);
		const fArr = encodeSmooth('update', { key: 'c', data: [1, 2, 3] }, enc);

		expect(fXY[0]).not.toBe(OP_STATE_BINARY);
		expect(decodeSmooth(fXY, dec, 1)).toEqual({ event: 'update', data: { key: 'a', data: { x: 1.5, y: 2.5 } }, t: 1000 });
		expect(decodeSmooth(fObj, dec, 1)).toEqual({ event: 'update', data: { key: 'b', data: { x: 1.5, y: 2.5, hp: 100 } }, t: 1016 });
		expect(decodeSmooth(fArr, dec, 1)).toEqual({ event: 'update', data: { key: 'c', data: [1, 2, 3] }, t: 1032 });
	});

	it('fails closed when decodeBinary is absent, and rejects oversized binary payloads without touching dict state', () => {
		const enc = new SmoothEncodeDict(scriptedTime([2000, 2016]), { version: 1, encodeBinary: encodeCustomBinary });
		const decNoHandler = new SmoothDecodeDict({ version: 1 });
		const frame = encodeSmooth('update', { key: 's1', data: { __kind: 'ship', x: 1, y: 2, hp: 10, flags: 0 } }, enc);
		expect(decodeSmooth(frame, decNoHandler, 1)).toBeNull();

		// Oversized binary payload declines cleanly with dict untouched
		const encOver = new SmoothEncodeDict(scriptedTime([3000, 3016]), {
			version: 1,
			encodeBinary: () => new Uint8Array(MAX_BINARY_STATE_BYTES + 1)
		});
		expect(encodeSmooth('update', { key: 'big', data: { a: 1 } }, encOver)).toBeNull();
		expect(encOver.lastT).toBe(-1);
		expect(encOver.byKey.size).toBe(0);

		// Crafted frame declaring len > MAX_BINARY_STATE_BYTES returns null
		const w = new ByteWriter(16);
		w.u8(OP_STATE_BINARY);
		w.varint(1000);
		w.varint(1); // INLINE key
		w.str('k');
		w.varint(MAX_BINARY_STATE_BYTES + 1);
		w.u8(0);
		expect(decodeSmooth(w.take(), new SmoothDecodeDict({ version: 1, decodeBinary: decodeCustomBinary }), 1)).toBeNull();
	});

	it('rolls back dict.lastT and dict.byId when OP_STATE_BINARY fails validation or decodeBinary throws', () => {
		const enc = new SmoothEncodeDict(scriptedTime([5000, 5050]), { version: 1, encodeBinary: encodeCustomBinary });
		const f1 = encodeSmooth('update', { key: 'ship:first', data: { __kind: 'ship', x: 1, y: 2, hp: 10, flags: 1 } }, enc);

		// 1. Trailing garbage byte after valid OP_STATE_BINARY carrying a new KEY-ASSIGN
		const withGarbage = new Uint8Array(f1.byteLength + 1);
		withGarbage.set(f1, 0);
		withGarbage[f1.byteLength] = 0xaa;
		const dec1 = new SmoothDecodeDict({ version: 1, decodeBinary: decodeCustomBinary });
		expect(decodeSmooth(withGarbage, dec1, 1)).toBeNull();
		expect(dec1.lastT).toBe(-1);
		expect(dec1.byId.size).toBe(0);

		// 2. decodeBinary throws after KEY-ASSIGN + deltaStamp
		const dec2 = new SmoothDecodeDict({
			version: 1,
			decodeBinary: () => { throw new Error('boom'); }
		});
		expect(decodeSmooth(f1, dec2, 1)).toBeNull();
		expect(dec2.lastT).toBe(-1);
		expect(dec2.byId.size).toBe(0);

		// 3. After rollback, the valid original f1 decodes cleanly on dec1
		expect(decodeSmooth(f1, dec1, 1)).toEqual({
			event: 'update',
			t: 5000,
			data: { key: 'ship:first', data: { __kind: 'ship', x: 1, y: 2, hp: 10, flags: 1 } }
		});
		expect(dec1.lastT).toBe(5000);
		expect(dec1.byId.size).toBe(1);
	});

	it('is dramatically smaller than JSON for structured binary payloads', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000, 1016]), { version: 1, encodeBinary: encodeCustomBinary });
		const state = {
			__kind: 'ship',
			x: 123.5,
			y: 456.25,
			hp: 1000,
			flags: 42
		};
		encodeSmooth('update', { key: 'player:long-entity-identifier-001', data: state }, enc); // intern key
		const steady = encodeSmooth('update', { key: 'player:long-entity-identifier-001', data: state }, enc);
		const jsonEnvelope = JSON.stringify({
			topic: '__smooth:arena',
			event: 'update',
			data: { key: 'player:long-entity-identifier-001', data: { ...state, meta: 'pad-to-typical-entity-json-payload-size-comparison' } },
			t: 1016
		});
		// 1 (op) + 1 (dt) + 1 (keyref) + 1 (len=12) + 12 (raw) = 16 bytes!
		expect(steady.byteLength).toBe(16);
		expect(jsonEnvelope.length / steady.byteLength).toBeGreaterThan(8);
	});
});

describe('smooth.protocol:1 OP_UPDATE_BATCH & f32 delta streams', () => {
	it('mixes XY, delta, repeat-delta, binary, full state, and remove entries in one batch', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000, 1016, 1032]), { version: 1, encodeBinary: encodeCustomBinary });
		const dec = new SmoothDecodeDict({ version: 1, decodeBinary: decodeCustomBinary });

		const b1 = encodeSmooth('update-batch', {
			updates: [
				{ key: 'xy', data: { x: 1.5, y: 2.5 } },
				{ key: 'obj', data: { x: Math.fround(10.25), y: Math.fround(20.5), hp: 100, tag: 'hero' } },
				{ key: 'bin', data: { __kind: 'ship', x: 3.5, y: -1.5, hp: 50, flags: 3 } },
				{ key: 'arr', data: [10, 20, 30] }
			]
		}, enc);
		expect(decodeSmooth(b1, dec, 1)).toEqual({
			event: 'update-batch',
			t: 1000,
			data: {
				updates: [
					{ key: 'xy', data: { x: 1.5, y: 2.5 } },
					{ key: 'obj', data: { x: Math.fround(10.25), y: Math.fround(20.5), hp: 100, tag: 'hero' } },
					{ key: 'bin', data: { __kind: 'ship', x: 3.5, y: -1.5, hp: 50, flags: 3 } },
					{ key: 'arr', data: [10, 20, 30] }
				]
			}
		});

		// Second batch: repeat-set numeric delta + binary update + in-batch remove
		const b2 = encodeSmooth('update-batch', {
			updates: [
				{ key: 'obj', data: { x: Math.fround(10.5), y: Math.fround(20.75), hp: 100, tag: 'hero' } },
				{ key: 'bin', data: { __kind: 'ship', x: 4.5, y: -0.5, hp: 45, flags: 1 } },
				{ key: 'xy', remove: true }
			]
		}, enc);
		expect(decodeSmooth(b2, dec, 1)).toEqual({
			event: 'update-batch',
			t: 1016,
			data: {
				updates: [
					{ key: 'obj', data: { x: Math.fround(10.5), y: Math.fround(20.75), hp: 100, tag: 'hero' } },
					{ key: 'bin', data: { __kind: 'ship', x: 4.5, y: -0.5, hp: 45, flags: 1 } },
					{ key: 'xy', remove: true }
				]
			}
		});
		expect(enc.baseline.has('xy')).toBe(false);
		expect(dec.baseline.has('xy')).toBe(false);
	});

	it('rolls back OP_UPDATE_BATCH atomically on truncation, trailing garbage, or non-zero padding bits', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000, 1016, 1032]), { version: 1, encodeBinary: encodeCustomBinary });
		const dec = new SmoothDecodeDict({ version: 1, decodeBinary: decodeCustomBinary });

		// Seed an existing entity 'keep' on both sides
		const seed = encodeSmooth('update', { key: 'keep', data: { hp: 100, armor: 50 } }, enc);
		expect(decodeSmooth(seed, dec, 1).data.data).toEqual({ hp: 100, armor: 50 });

		// Build a mixed batch that interns new key 'fresh', new fields ['vx', 'vy'], and removes 'keep'
		const batch = encodeSmooth('update-batch', {
			updates: [
				{ key: 'fresh', data: { vx: Math.fround(1.5), vy: Math.fround(-2.5) } },
				{ key: 'keep', remove: true }
			]
		}, enc);

		// 1. Truncated batch -> returns null, ZERO mutations to lastT / byId / fields / baseline / slots / lastNum
		expect(decodeSmooth(batch.subarray(0, batch.byteLength - 1), dec, 1)).toBeNull();
		expect(dec.lastT).toBe(1000);
		expect(dec.byId.size).toBe(1);
		expect(dec.fields.byId.size).toBe(2);
		expect(dec.baseline.get('keep')).toEqual({ hp: 100, armor: 50 });
		expect(dec.baseline.has('fresh')).toBe(false);

		// 2. Trailing garbage byte on bit-carrying batch -> returns null, ZERO mutations
		const batchExtra = new Uint8Array(batch.byteLength + 1);
		batchExtra.set(batch, 0);
		batchExtra[batch.byteLength] = 0x00;
		expect(decodeSmooth(batchExtra, dec, 1)).toBeNull();
		expect(dec.lastT).toBe(1000);
		expect(dec.byId.size).toBe(1);
		expect(dec.fields.byId.size).toBe(2);
		expect(dec.baseline.get('keep')).toEqual({ hp: 100, armor: 50 });

		// 3. Valid batch now decodes and commits cleanly
		expect(decodeSmooth(batch, dec, 1)).toEqual({
			event: 'update-batch',
			t: 1016,
			data: {
				updates: [
					{ key: 'fresh', data: { vx: Math.fround(1.5), vy: Math.fround(-2.5) } },
					{ key: 'keep', remove: true }
				]
			}
		});
		expect(dec.lastT).toBe(1016);
		expect(dec.baseline.has('keep')).toBe(false);
		expect(dec.baseline.get('fresh')).toEqual({ vx: Math.fround(1.5), vy: Math.fround(-2.5) });

		// 4. Non-bit batch (XY + remove) with trailing byte must fail closed and roll back
		const xyBatch = encodeSmooth('update-batch', {
			updates: [
				{ key: 'dot', data: { x: 1.5, y: 2.5 } },
				{ key: 'fresh', remove: true }
			]
		}, enc);
		const xyBatchExtra = new Uint8Array(xyBatch.byteLength + 1);
		xyBatchExtra.set(xyBatch, 0);
		xyBatchExtra[xyBatch.byteLength] = 0x42;
		expect(decodeSmooth(xyBatchExtra, dec, 1)).toBeNull();
		expect(dec.lastT).toBe(1016);
		expect(dec.baseline.has('fresh')).toBe(true);
		expect(decodeSmooth(xyBatch, dec, 1).data.updates).toEqual([
			{ key: 'dot', data: { x: 1.5, y: 2.5 } },
			{ key: 'fresh', remove: true }
		]);
		expect(dec.baseline.has('fresh')).toBe(false);
	});

	it('handles same-key OP_REMOVE -> OP_STATE_DELTA and OP_STATE_DELTA(rem/lit) -> OP_STATE_DELTA(num) -> SAME cleanly in batches', () => {
		// Case 1: OP_REMOVE -> OP_STATE_DELTA(0 numFields, literal only) -> OP_STATE_DELTA(numField x)
		// Pre-remove slot for 'x' must NOT leak or resurrect; fresh first-sight slot must be used.
		const enc1 = new SmoothEncodeDict(scriptedTime([1000, 1016, 1032]), { version: 1 });
		const dec1 = new SmoothDecodeDict({ version: 1 });
		const seed1 = encodeSmooth('update', { key: 'hero', data: { x: 10, label: 'init' } }, enc1);
		expect(decodeSmooth(seed1, dec1, 1).data.data).toEqual({ x: 10, label: 'init' });
		// Entity key id 0 = 'hero'; field id 0 = 'x', field id 1 = 'label'
		const w1 = new ByteWriter(64);
		w1.u8(OP_UPDATE_BATCH);
		w1.varint(16); // dt -> 1016
		w1.varint(3); // 3 entries for the SAME key 'hero' (ref = 2)
		// Entry 0: OP_REMOVE 'hero'
		w1.u8(OP_REMOVE);
		w1.varint(2);
		// Entry 1: OP_STATE_DELTA 'hero' with 0 numFields, 1 litField ('label' = 'reborn'), 0 remFields
		w1.u8(OP_STATE_DELTA);
		w1.varint(2);
		w1.varint(0); // nNum
		w1.varint(1); // nLit
		w1.varint(3); // field ref 1 + 2 = 'label'
		writeValue(w1, 'reborn');
		w1.varint(0); // nRem
		// Entry 2: OP_STATE_DELTA 'hero' with 1 numField ('x' = 42, first-sight!), 0 lit, 0 rem
		w1.u8(OP_STATE_DELTA);
		w1.varint(2);
		w1.varint(1); // nNum
		w1.varint(2); // field ref 0 + 2 = 'x'
		w1.varint(0); // nLit
		w1.varint(0); // nRem
		const bw1 = new BitWriter();
		const freshSlot1 = createStreamSlot();
		writeSmoothValue(bw1, freshSlot1, 42);
		w1.bytes(bw1.finish());

		const res1 = decodeSmooth(w1.take(), dec1, 1);
		expect(res1).toEqual({
			event: 'update-batch',
			t: 1016,
			data: {
				updates: [
					{ key: 'hero', remove: true },
					{ key: 'hero', data: { label: 'reborn' } },
					{ key: 'hero', data: { label: 'reborn', x: 42 } }
				]
			}
		});
		expect(dec1.slots.get('hero')?.get('x')?.prev).toBe(42);

		// Sub-case 1b: OP_REMOVE -> OP_STATE_DELTA(0 numFields) clears pre-remove dict.slots entry on commit
		const w1b = new ByteWriter(32);
		w1b.u8(OP_UPDATE_BATCH);
		w1b.varint(16); // dt -> 1032
		w1b.varint(2);
		w1b.u8(OP_REMOVE);
		w1b.varint(2);
		w1b.u8(OP_STATE_DELTA);
		w1b.varint(2);
		w1b.varint(0);
		w1b.varint(1);
		w1b.varint(3); // 'label'
		writeValue(w1b, 'lit-only');
		w1b.varint(0);
		const res1b = decodeSmooth(w1b.take(), dec1, 1);
		expect(res1b.data.updates).toEqual([
			{ key: 'hero', remove: true },
			{ key: 'hero', data: { label: 'lit-only' } }
		]);
		expect(dec1.slots.has('hero')).toBe(false);

		// Case 2: OP_STATE_DELTA(lit f) -> OP_STATE_DELTA(num f) -> follow-up OP_STATE_DELTA_SAME(f)
		const enc2 = new SmoothEncodeDict(scriptedTime([2000, 2016, 2032]), { version: 1 });
		const dec2 = new SmoothDecodeDict({ version: 1 });
		const seed2 = encodeSmooth('update', { key: 'u', data: { f: 100, g: 1 } }, enc2);
		expect(decodeSmooth(seed2, dec2, 1).data.data).toEqual({ f: 100, g: 1 });
		// Entity ref 2 = 'u'; field ref 2 = 'f', field ref 3 = 'g'
		const w2 = new ByteWriter(64);
		w2.u8(OP_UPDATE_BATCH);
		w2.varint(16); // dt -> 2016
		w2.varint(2);
		// Entry 0: change 'f' to literal 'text' (deletes 'f' numeric slot)
		w2.u8(OP_STATE_DELTA);
		w2.varint(2);
		w2.varint(0); // nNum
		w2.varint(1); // nLit
		w2.varint(2); // 'f'
		writeValue(w2, 'text');
		w2.varint(0); // nRem
		// Entry 1: change 'f' back to numeric 7 (first-sight fresh slot!)
		w2.u8(OP_STATE_DELTA);
		w2.varint(2);
		w2.varint(1); // nNum
		w2.varint(2); // 'f'
		w2.varint(0); // nLit
		w2.varint(0); // nRem
		const bw2 = new BitWriter();
		const freshSlot2 = createStreamSlot();
		writeSmoothValue(bw2, freshSlot2, 7);
		w2.bytes(bw2.finish());

		const res2 = decodeSmooth(w2.take(), dec2, 1);
		expect(res2.data.updates).toEqual([
			{ key: 'u', data: { f: 'text', g: 1 } },
			{ key: 'u', data: { f: 7, g: 1 } }
		]);
		// Newly added 'f' slot must survive commit (not deleted by stale deletedFields)!
		expect(dec2.slots.get('u')?.get('f')?.prev).toBe(7);

		// Follow-up OP_STATE_DELTA_SAME on 'f' must decode cleanly against the new slot (7 -> 8)
		const w3 = new ByteWriter(16);
		w3.u8(OP_STATE_DELTA_SAME);
		w3.varint(16); // dt -> 2032
		w3.varint(2); // 'u'
		const bw3 = new BitWriter();
		writeSmoothValue(bw3, freshSlot2, 8);
		w3.bytes(bw3.finish());
		expect(decodeSmooth(w3.take(), dec2, 1)).toEqual({
			event: 'update',
			t: 2032,
			data: { key: 'u', data: { f: 8, g: 1 } }
		});
	});

	it('enforces slotsDelta/maxEntries and deletedFields invariants across multi-entry same-key batches', () => {
		// 1. OP_REMOVE -> OP_STATE_DELTA(0 numFields) -> OP_REMOVE at maxEntries=1:
		// Must NOT double-decrement slotsDelta (otherwise adding 2 new numeric keys would slip past maxEntries=1!).
		const encA = new SmoothEncodeDict(scriptedTime([1000, 1016]), { version: 1, maxEntries: 1 });
		const decA = new SmoothDecodeDict({ version: 1, maxEntries: 1 });
		const seedA = encodeSmooth('update', { key: 'a', data: { x: 1, tag: 't' } }, encA);
		expect(decodeSmooth(seedA, decA, 1).data.data).toEqual({ x: 1, tag: 't' });
		// Batch with maxEntries=1: REMOVE 'a' -> DELTA(0 num, lit 'tag') 'a' -> REMOVE 'a' -> DELTA(num x) INLINE 'b' -> DELTA(num x) INLINE 'c'
		// Because 'a' only freed 1 slot (not 2!), adding BOTH 'b' and 'c' must exceed maxEntries=1 and roll back cleanly!
		const wOver = new ByteWriter(64);
		wOver.u8(OP_UPDATE_BATCH);
		wOver.varint(16);
		wOver.varint(5);
		wOver.u8(OP_REMOVE); wOver.varint(2); // 'a'
		wOver.u8(OP_STATE_DELTA); wOver.varint(2); wOver.varint(0); wOver.varint(1); wOver.varint(3); writeValue(wOver, 'z'); wOver.varint(0);
		wOver.u8(OP_REMOVE); wOver.varint(2); // 'a' again (clearedSlots already true -> must NOT double-decrement)
		wOver.u8(OP_STATE_DELTA); wOver.varint(1); wOver.str('b'); wOver.varint(1); wOver.varint(2); wOver.varint(0); wOver.varint(0);
		wOver.u8(OP_STATE_DELTA); wOver.varint(1); wOver.str('c'); wOver.varint(1); wOver.varint(2); wOver.varint(0); wOver.varint(0);
		const bwOver = new BitWriter();
		writeSmoothValue(bwOver, createStreamSlot(), 10);
		writeSmoothValue(bwOver, createStreamSlot(), 20);
		wOver.bytes(bwOver.finish());
		expect(decodeSmooth(wOver.take(), decA, 1)).toBeNull();
		// Atomic rollback: 'a' still intact at t=1000
		expect(decA.lastT).toBe(1000);
		expect(decA.baseline.get('a')).toEqual({ x: 1, tag: 't' });
		expect(decA.slots.get('a')?.get('x')?.prev).toBe(1);

		// 2. OP_REMOVE -> OP_STATE_DELTA(num x) -> OP_REMOVE -> OP_STATE_DELTA(num x) INLINE 'b' at maxEntries=1:
		// Second OP_REMOVE must decrement slotsDelta back via ent.slots !== null so 'b' succeeds within maxEntries=1!
		const wReplace = new ByteWriter(64);
		wReplace.u8(OP_UPDATE_BATCH);
		wReplace.varint(16);
		wReplace.varint(4);
		wReplace.u8(OP_REMOVE); wReplace.varint(2); // 'a'
		wReplace.u8(OP_STATE_DELTA); wReplace.varint(2); wReplace.varint(1); wReplace.varint(2); wReplace.varint(0); wReplace.varint(0);
		wReplace.u8(OP_REMOVE); wReplace.varint(2); // 'a' again (frees the newly created staged slot)
		wReplace.u8(OP_STATE_DELTA); wReplace.varint(1); wReplace.str('b'); wReplace.varint(1); wReplace.varint(2); wReplace.varint(0); wReplace.varint(0);
		const bwRep = new BitWriter();
		writeSmoothValue(bwRep, createStreamSlot(), 5);
		writeSmoothValue(bwRep, createStreamSlot(), 99);
		wReplace.bytes(bwRep.finish());
		const resRep = decodeSmooth(wReplace.take(), decA, 1);
		expect(resRep).toEqual({
			event: 'update-batch',
			t: 1016,
			data: {
				updates: [
					{ key: 'a', remove: true },
					{ key: 'a', data: { x: 5 } },
					{ key: 'a', remove: true },
					{ key: 'b', data: { x: 99 } }
				]
			}
		});
		expect(decA.slots.has('a')).toBe(false);
		expect(decA.slots.get('b')?.get('x')?.prev).toBe(99);

		// 3. Crafted OP_STATE_DELTA(num f + rem f) -> OP_STATE_DELTA_SAME(f) in the same batch:
		// Must reject cleanly without reading pre-batch dict.slots and leave dict untouched!
		const encB = new SmoothEncodeDict(scriptedTime([2000]), { version: 1 });
		const decB = new SmoothDecodeDict({ version: 1 });
		const seedB = encodeSmooth('update', { key: 'e', data: { f: 10, g: 20 } }, encB);
		expect(decodeSmooth(seedB, decB, 1).data.data).toEqual({ f: 10, g: 20 });
		const wSameAfterRem = new ByteWriter(64);
		wSameAfterRem.u8(OP_UPDATE_BATCH);
		wSameAfterRem.varint(16);
		wSameAfterRem.varint(2);
		// Entry 0: crafted delta with numField 'f' AND remField 'f' (sets lastNum=['f'] while deleting 'f' slot!)
		wSameAfterRem.u8(OP_STATE_DELTA);
		wSameAfterRem.varint(2); // 'e'
		wSameAfterRem.varint(1); wSameAfterRem.varint(2); // nNum=1, 'f'
		wSameAfterRem.varint(0); // nLit=0
		wSameAfterRem.varint(1); wSameAfterRem.varint(2); // nRem=1, 'f'
		// Entry 1: OP_STATE_DELTA_SAME on 'e' trying to read deleted 'f' from stale pre-batch dict.slots!
		wSameAfterRem.u8(OP_STATE_DELTA_SAME);
		wSameAfterRem.varint(2);
		const bwBadSame = new BitWriter();
		const sTmp = createStreamSlot();
		writeSmoothValue(bwBadSame, sTmp, 10);
		writeSmoothValue(bwBadSame, sTmp, 11);
		writeSmoothValue(bwBadSame, sTmp, 12);
		wSameAfterRem.bytes(bwBadSame.finish());
		expect(decodeSmooth(wSameAfterRem.take(), decB, 1)).toBeNull();
		expect(decB.lastT).toBe(2000);
		expect(decB.baseline.get('e')).toEqual({ f: 10, g: 20 });
		expect(decB.slots.get('e')?.get('f')?.prev).toBe(10);

		// 4. OP_STATE_DELTA(num f) -> OP_STATE_DELTA(lit/rem f) in the same batch:
		// Slot for 'f' must be deleted on commit while sibling field slot 'g' survives!
		const wNumThenLit = new ByteWriter(64);
		wNumThenLit.u8(OP_UPDATE_BATCH);
		wNumThenLit.varint(16);
		wNumThenLit.varint(2);
		// Entry 0: update numeric 'f' (10 -> 15)
		wNumThenLit.u8(OP_STATE_DELTA);
		wNumThenLit.varint(2);
		wNumThenLit.varint(1); wNumThenLit.varint(2); // nNum=1, 'f'
		wNumThenLit.varint(0);
		wNumThenLit.varint(0);
		// Entry 1: replace 'f' with literal 'off'
		wNumThenLit.u8(OP_STATE_DELTA);
		wNumThenLit.varint(2);
		wNumThenLit.varint(0);
		wNumThenLit.varint(1); wNumThenLit.varint(2); writeValue(wNumThenLit, 'off');
		wNumThenLit.varint(0);
		const bwNL = new BitWriter();
		const slotF = createStreamSlot();
		writeSmoothValue(new BitWriter(), slotF, 10);
		writeSmoothValue(bwNL, slotF, 15);
		wNumThenLit.bytes(bwNL.finish());
		const resNL = decodeSmooth(wNumThenLit.take(), decB, 1);
		expect(resNL.data.updates).toEqual([
			{ key: 'e', data: { f: 15, g: 20 } },
			{ key: 'e', data: { f: 'off', g: 20 } }
		]);
		expect(decB.slots.get('e')?.has('f')).toBe(false);
		expect(decB.slots.get('e')?.get('g')?.prev).toBe(20);
	});

	it('uses f32 Gorilla XOR for drifting f32 fields in deltas', () => {
		const enc2 = new SmoothEncodeDict(scriptedTime([1000, 1016, 1032, 1048, 1064]), { version: 1 });
		const dec2 = new SmoothDecodeDict({ version: 1 });

		for (let i = 0; i < 20; i++) {
			const state = {
				x: Math.fround(100.125 + i * 0.0625),
				y: Math.fround(-50.25 + i * 0.03125),
				vx: Math.fround(1.5),
				vy: Math.fround(-0.75),
				hp: 100
			};
			const f2 = encodeSmooth('update', { key: 'p1', data: state }, enc2);
			expect(decodeSmooth(f2, dec2, 1).data.data).toEqual(state);
		}
	});
});

describe('smooth.protocol:1 OP_ACK (delta id/t + sub-ops XY, JSON, VALUE, DELTA, BINARY)', () => {
	it('decodes independent schema 1 snapshots with absolute ids and times', () => {
		const xy = Buffer.from('0300090a3f80000040000000', 'hex');
		const json = Buffer.from('0304090a027b7d', 'hex');
		const data = { id: 9, t: 10, state: { x: 1, y: 2 } };
		expect(Buffer.from(encodeSmooth('ack', data, new SmoothEncodeDict(() => 10)))).toEqual(xy);
		expect(decodeSmooth(xy, new SmoothDecodeDict(), 1)).toEqual({ event: 'ack', data });
		expect(decodeSmooth(json, new SmoothDecodeDict(), 1)).toEqual({ event: 'ack', data: { ...data, state: {} } });
	});

	it('shrinks consecutive ack.id & ack.t to 2 bytes and handles negative clock-step deltas exactly', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000]), { version: 1 });
		const dec = new SmoothDecodeDict({ version: 1 });

		const a1 = encodeSmooth('ack', { id: 100000, t: 1700000000000, state: { x: 1.5, y: 2.5 } }, enc);
		const a2 = encodeSmooth('ack', { id: 100001, t: 1700000000016, state: { x: 2.5, y: 3.5 } }, enc);
		// Negative clock step (-10 ms) -> zigzag encoded as 19 (1 byte!)
		const a3 = encodeSmooth('ack', { id: 100002, t: 1700000000006, state: { x: 3.5, y: 4.5 } }, enc);
		// Rebind / non-monotonic id -> falls back cleanly to absolute id while t still deltas!
		const a4 = encodeSmooth('ack', { id: 1, t: 1700000000022, state: { x: 4.5, y: 5.5 } }, enc);

		// First ack: absolute flags (both delta bits 0)
		expect(a1[0]).toBe(OP_ACK);
		expect(a1[1]).toBe(ACK_SUB_XY << 2);

		// Second ack: both delta bits set -> header = [op][flags][idDelta=1][tDelta=32] + 8 bytes f32 = 12 bytes total!
		expect(a2[1]).toBe(ACK_FLAG_ID_DELTA | ACK_FLAG_T_DELTA | (ACK_SUB_XY << 2));
		expect(a2.byteLength).toBe(12);
		expect(a2.byteLength).toBeLessThan(a1.byteLength);

		// Third ack: negative t delta = -10 -> zigzag(19), still 12 bytes!
		expect(a3[1]).toBe(ACK_FLAG_ID_DELTA | ACK_FLAG_T_DELTA | (ACK_SUB_XY << 2));
		expect(a3.byteLength).toBe(12);

		// Fourth ack: id absolute, t delta
		expect(a4[1]).toBe(ACK_FLAG_T_DELTA | (ACK_SUB_XY << 2));

		expect(decodeSmooth(a1, dec, 1)).toEqual({ event: 'ack', data: { id: 100000, t: 1700000000000, state: { x: 1.5, y: 2.5 } } });
		expect(decodeSmooth(a2, dec, 1)).toEqual({ event: 'ack', data: { id: 100001, t: 1700000000016, state: { x: 2.5, y: 3.5 } } });
		expect(decodeSmooth(a3, dec, 1)).toEqual({ event: 'ack', data: { id: 100002, t: 1700000000006, state: { x: 3.5, y: 4.5 } } });
		expect(decodeSmooth(a4, dec, 1)).toEqual({ event: 'ack', data: { id: 1, t: 1700000000022, state: { x: 4.5, y: 5.5 } } });
	});

	it('encodes non-XY plain object ACKs via ACK_SUB_DELTA (full + repeat-set) with zero JSON and isolation from entity baselines', () => {
		const enc = new SmoothEncodeDict(scriptedTime([5000]), { version: 1 });
		const dec = new SmoothDecodeDict({ version: 1 });

		const stringifySpy = vi.spyOn(JSON, 'stringify');
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			// Interleave an entity update to confirm ACK baseline never collides with entity keys
			const u1 = encodeSmooth('update', { key: 'hero', data: { x: 0, y: 0, hp: 50 } }, enc);
			expect(decodeSmooth(u1, dec, 1).data.data).toEqual({ x: 0, y: 0, hp: 50 });

			const s1 = { x: Math.fround(10.5), y: Math.fround(20.25), hp: 100, name: 'alice' };
			const s2 = { x: Math.fround(11.0), y: Math.fround(20.5), hp: 100, name: 'alice' };
			const s3 = { x: Math.fround(11.5), y: Math.fround(20.75), hp: 100, name: 'alice' };
			const s4 = { x: Math.fround(11.5), y: Math.fround(20.75), hp: 90, name: 'bob', shield: 25 };
			const s5 = { x: Math.fround(11.5), y: Math.fround(20.75), hp: 90 }; // removed name & shield

			const a1 = encodeSmooth('ack', { id: 1, t: 1700000000000, state: s1 }, enc);
			const a2 = encodeSmooth('ack', { id: 2, t: 1700000000016, state: s2 }, enc);
			const a3 = encodeSmooth('ack', { id: 3, t: 1700000000032, state: s3 }, enc);
			const a4 = encodeSmooth('ack', { id: 4, t: 1700000000048, state: s4 }, enc);
			const a5 = encodeSmooth('ack', { id: 5, t: 1700000000064, state: s5 }, enc);

			// All five used ACK_SUB_DELTA
			for (const f of [a1, a2, a3, a4, a5]) {
				expect((f[1] >>> 2) & 0x07).toBe(ACK_SUB_DELTA);
			}
			// a3 repeats the exact changed numeric set [x, y] -> repeat-set deltaFlags === 1!
			expect(a3[4]).toBe(1);
			expect(a3.byteLength).toBeLessThan(a1.byteLength);

			expect(decodeSmooth(a1, dec, 1)).toEqual({ event: 'ack', data: { id: 1, t: 1700000000000, state: s1 } });
			expect(decodeSmooth(a2, dec, 1)).toEqual({ event: 'ack', data: { id: 2, t: 1700000000016, state: s2 } });
			expect(decodeSmooth(a3, dec, 1)).toEqual({ event: 'ack', data: { id: 3, t: 1700000000032, state: s3 } });
			expect(decodeSmooth(a4, dec, 1)).toEqual({ event: 'ack', data: { id: 4, t: 1700000000048, state: s4 } });
			expect(decodeSmooth(a5, dec, 1)).toEqual({ event: 'ack', data: { id: 5, t: 1700000000064, state: s5 } });

			expect(stringifySpy).not.toHaveBeenCalled();
			expect(parseSpy).not.toHaveBeenCalled();

			// Entity baseline remained untouched throughout
			const u2 = encodeSmooth('update', { key: 'hero', data: { x: 1, y: 0, hp: 50 } }, enc);
			expect(decodeSmooth(u2, dec, 1).data.data).toEqual({ x: 1, y: 0, hp: 50 });
		} finally {
			stringifySpy.mockRestore();
			parseSpy.mockRestore();
		}
	});

	it('encodes array/primitive/null ACKs via ACK_SUB_VALUE (zero JSON) and binary ACKs via ACK_SUB_BINARY (zero JSON)', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000]), { version: 1, encodeBinary: encodeCustomBinary });
		const dec = new SmoothDecodeDict({ version: 1, decodeBinary: decodeCustomBinary });

		const stringifySpy = vi.spyOn(JSON, 'stringify');
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			const ship = { __kind: 'ship', x: 5.5, y: -2.25, hp: 77, flags: 9 };
			const aBin = encodeSmooth('ack', { id: 1, t: 5000, state: ship }, enc);
			expect((aBin[1] >>> 2) & 0x07).toBe(ACK_SUB_BINARY);

			const aArr = encodeSmooth('ack', { id: 2, t: 5016, state: [1, 'ok', true, null] }, enc);
			expect((aArr[1] >>> 2) & 0x07).toBe(ACK_SUB_VALUE);

			const aNull = encodeSmooth('ack', { id: 3, t: 5032 }, enc);
			expect((aNull[1] >>> 2) & 0x07).toBe(ACK_SUB_VALUE);

			expect(decodeSmooth(aBin, dec, 1)).toEqual({ event: 'ack', data: { id: 1, t: 5000, state: ship } });
			expect(decodeSmooth(aArr, dec, 1)).toEqual({ event: 'ack', data: { id: 2, t: 5016, state: [1, 'ok', true, null] } });
			expect(decodeSmooth(aNull, dec, 1)).toEqual({ event: 'ack', data: { id: 3, t: 5032, state: null } });

			expect(stringifySpy).not.toHaveBeenCalled();
			expect(parseSpy).not.toHaveBeenCalled();
		} finally {
			stringifySpy.mockRestore();
			parseSpy.mockRestore();
		}
	});

	it('uses JSON for serialized values without changing the acknowledgement delta baseline', () => {
		const enc = new SmoothEncodeDict(() => 10);
		const dec = new SmoothDecodeDict();
		const xy = Object.assign(Object.create({ toJSON: () => 'position' }), { x: 1, y: 2 });
		const custom = { a: 1, toJSON: key => 'value-' + key };
		const states = [{ hp: 100 }, { dt: new Date(1000), custom }, [custom, new Date(2000)], xy, Object(true), custom, Object.assign(Object(1), { x: 1, y: 2 }), { hp: 99 }];
		for (const [index, state] of states.entries()) {
			const data = { id: index + 1, t: index + 10, state };
			const frame = encodeSmooth('ack', data, enc);
			expect(decodeSmooth(frame, dec, 1).data).toEqual(JSON.parse(JSON.stringify(data)));
			expect((frame[1] >>> 2) & 7).toBe(index === 0 || index === states.length - 1 ? ACK_SUB_DELTA : ACK_SUB_JSON);
		}
		expect(encodeSmooth('ack', { id: states.length + 1, t: 18, state: { nested: [2n] } }, enc)).toBeNull();
		expect(enc.lastAckId).toBe(states.length);
	});

	it('falls back to ACK_SUB_JSON when wire-value limits are exceeded', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000]), { version: 1 });
		const dec = new SmoothDecodeDict({ version: 1 });
		// Deeply nested array > MAX_VALUE_DEPTH (64) triggers wire-value limit fallback to ACK_SUB_JSON
		let deep = 1;
		for (let i = 0; i < 70; i++) deep = [deep];
		const aJson = encodeSmooth('ack', { id: 1, t: 5000, state: deep }, enc);
		expect((aJson[1] >>> 2) & 0x07).toBe(ACK_SUB_JSON);
		expect(decodeSmooth(aJson, dec, 1)).toEqual({ event: 'ack', data: { id: 1, t: 5000, state: deep } });
	});

	it('rolls back cleanly on encoder decline and decoder error, and rejects reserved flag bits', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000]), { version: 1, encodeBinary: encodeCustomBinary });
		const dec = new SmoothDecodeDict({ version: 1, decodeBinary: decodeCustomBinary });

		const a1 = encodeSmooth('ack', { id: 10, t: 5000, state: { x: 1, y: 2, hp: 100 } }, enc);
		expect(decodeSmooth(a1, dec, 1)).toEqual({ event: 'ack', data: { id: 10, t: 5000, state: { x: 1, y: 2, hp: 100 } } });

		// Encoder declines (bad t, bad id, oversized binary) must NOT advance lastAckId/lastAckT
		expect(encodeSmooth('ack', { id: 11, t: -5, state: { x: 2, y: 3, hp: 100 } }, enc)).toBeNull();
		expect(encodeSmooth('ack', { id: -1, t: 5016, state: { x: 2, y: 3, hp: 100 } }, enc)).toBeNull();
		const originalEncoder = enc.encodeBinary;
		enc.encodeBinary = () => new Uint8Array(MAX_BINARY_STATE_BYTES + 1);
		expect(encodeSmooth('ack', { id: 11, t: 5016, state: { x: 2, y: 3 } }, enc)).toBeNull();
		enc.encodeBinary = originalEncoder;
		expect(enc.lastAckId).toBe(10);
		expect(enc.lastAckT).toBe(5000);

		// Decoder rejects reserved flag bits 5..7 without mutating lastAckId/lastAckT
		const a2 = encodeSmooth('ack', { id: 11, t: 5016, state: { x: 2, y: 3, hp: 99 } }, enc);
		for (const badBit of [0x20, 0x40, 0x80]) {
			const bad = new Uint8Array(a2);
			bad[1] |= badBit;
			expect(decodeSmooth(bad, dec, 1)).toBeNull();
		}
		// Decoder rejects truncated delta ACK without corrupting ackBaseline / ackSlots / lastAckId
		expect(decodeSmooth(a2.subarray(0, a2.length - 1), dec, 1)).toBeNull();
		expect(dec.lastAckId).toBe(10);
		expect(dec.lastAckT).toBe(5000);
		expect(dec.ack.baseline.get('')).toEqual({ x: 1, y: 2, hp: 100 });

		// Valid a2 still decodes cleanly after all those rejected frames!
		expect(decodeSmooth(a2, dec, 1)).toEqual({ event: 'ack', data: { id: 11, t: 5016, state: { x: 2, y: 3, hp: 99 } } });

		// Reconnect reset
		enc.resetAck();
		dec.resetAck();
		expect(enc.lastAckId).toBe(-1);
		expect(dec.lastAckT).toBeNull();
		const a3 = encodeSmooth('ack', { id: 1, t: 6000, state: { x: 9, y: 8, hp: 50 } }, enc);
		expect(a3[1] & (ACK_FLAG_ID_DELTA | ACK_FLAG_T_DELTA)).toBe(0);
		expect(decodeSmooth(a3, dec, 1)).toEqual({ event: 'ack', data: { id: 1, t: 6000, state: { x: 9, y: 8, hp: 50 } } });
	});

	it('rejects trailing bytes and non-zero padding bits on ACK_SUB_DELTA and rolls back dict.fields on failure', () => {
		const enc = new SmoothEncodeDict(scriptedTime([1000]), { version: 1 });
		const dec = new SmoothDecodeDict({ version: 1 });

		// First ACK (deltaFlags = 0) interns brand-new field names ['alpha', 'beta']
		const a1 = encodeSmooth('ack', { id: 1, t: 5000, state: { alpha: Math.fround(1.5), beta: Math.fround(2.5) } }, enc);

		// Truncated a1 must NOT leak 'alpha'/'beta' into dec.fields.byId!
		expect(decodeSmooth(a1.subarray(0, a1.byteLength - 1), dec, 1)).toBeNull();
		expect(dec.fields.byId.size).toBe(0);
		expect(dec.lastAckId).toBe(-1);

		// Trailing extra byte on deltaFlags = 0 must be rejected and leave dec.fields untouched!
		const a1Extra = new Uint8Array(a1.byteLength + 1);
		a1Extra.set(a1, 0);
		a1Extra[a1.byteLength] = 0x00;
		expect(decodeSmooth(a1Extra, dec, 1)).toBeNull();
		expect(dec.fields.byId.size).toBe(0);

		// Now decode valid a1 cleanly
		expect(decodeSmooth(a1, dec, 1)).toEqual({
			event: 'ack',
			data: { id: 1, t: 5000, state: { alpha: Math.fround(1.5), beta: Math.fround(2.5) } }
		});
		expect(dec.fields.byId.size).toBe(2);

		// Second ACK (deltaFlags = 1, repeat-set): append trailing byte & flip padding bit
		const a2 = encodeSmooth('ack', { id: 2, t: 5016, state: { alpha: Math.fround(2.0), beta: Math.fround(3.0) } }, enc);
		expect(a2[4]).toBe(1); // repeat-set deltaFlags = 1
		const a2Extra = new Uint8Array(a2.byteLength + 1);
		a2Extra.set(a2, 0);
		a2Extra[a2.byteLength] = 0x00;
		expect(decodeSmooth(a2Extra, dec, 1)).toBeNull();
		expect(dec.lastAckId).toBe(1);

		// Explicit non-zero padding bit test on repeat-set deltaFlags = 1:
		// constant-rate int ramp uses 1 bit (dod=0) + 7 zero padding bits in 1 byte.
		const encInt = new SmoothEncodeDict(scriptedTime([1000]), { version: 1 });
		const decInt = new SmoothDecodeDict({ version: 1 });
		const i1 = encodeSmooth('ack', { id: 1, t: 5000, state: { tick: 100, tag: 'ok' } }, encInt);
		const i2 = encodeSmooth('ack', { id: 2, t: 5016, state: { tick: 101, tag: 'ok' } }, encInt);
		const i3 = encodeSmooth('ack', { id: 3, t: 5032, state: { tick: 102, tag: 'ok' } }, encInt);
		expect(decodeSmooth(i1, decInt, 1).data.state.tick).toBe(100);
		expect(decodeSmooth(i2, decInt, 1).data.state.tick).toBe(101);
		expect(i3[4]).toBe(1); // repeat-set deltaFlags = 1
		// Last byte is 0x00 (1 zero bit + 7 zero padding bits); flipping bit 0 violates padding
		const i3BadPad = new Uint8Array(i3);
		i3BadPad[i3BadPad.byteLength - 1] |= 0x01;
		expect(decodeSmooth(i3BadPad, decInt, 1)).toBeNull();
		expect(decInt.lastAckId).toBe(2);
		expect(decodeSmooth(i3, decInt, 1).data.state.tick).toBe(102);
	});


});

describe('createSmoothChannel integration (decodeBinary + OP_CELL_BATCH)', () => {
	it('advertises smooth.protocol:1 and cellsnap.protocol:1 and decodes binary frames + cell batches end-to-end', async () => {
		const { buildBinaryFrame } = await import('../src/runtime/wire.js');
		const { encodeCell, CELL_CAPABILITY, CELL_SCHEMA_VERSION } = await import('../src/plugins/smooth/cell-codec.js');

		class MockWebSocket {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			constructor(url) {
				this.url = url;
				this.readyState = MockWebSocket.CONNECTING;
				this._sent = [];
				this.binaryType = 'blob';
				MockWebSocket._last = this;
				queueMicrotask(() => {
					if (this.readyState === MockWebSocket.CONNECTING) {
						this.readyState = MockWebSocket.OPEN;
						this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
					}
				});
			}
			send(data) { this._sent.push(data); }
			close(code = 1000, reason = '') {
				this.readyState = MockWebSocket.CLOSED;
				this.onclose?.({ code, reason });
			}
			emit(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
			emitBinary(bytes) {
				const copy = new Uint8Array(bytes);
				this.onmessage?.({ data: copy.buffer });
			}
		}

		globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
		globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: 'localhost:5173' } });

		const clientMod = await import('../src/client.js');
		const { createSmoothChannel } = await import('../src/plugins/smooth/client.js');

		const conn = clientMod.connect({ url: 'ws://localhost:5173/ws' });
		await new Promise((r) => setTimeout(r, 15));
		const sock = MockWebSocket._last;
		const helloFrame = sock._sent.map((m) => (typeof m === 'string' ? JSON.parse(m) : null)).find((m) => m?.type === 'hello');
		expect(helloFrame.caps).toContain(SMOOTH_CAPABILITY);
		expect(helloFrame.caps).toContain(CELL_CAPABILITY);

		const nowT = Date.now();
		const ch = createSmoothChannel({
			apply: (s, c) => ({ ...s, x: s.x + (c.dx || 0), y: s.y + (c.dy || 0) }),
			initial: { __kind: 'ship', x: 0, y: 0, hp: 100, flags: 1 },
			mode: 'pull',
			decodeBinary: (bytes) => {
				const state = decodeCustomBinary(bytes);
				if (state.hp === 13) throw new Error('unreadable state');
				return { packed: state };
			},
			wire: { state: { pack: value => ({ packed: value }), unpack: value => value.packed ?? value } },
			resolveEntityKey: id => id === 98 ? 'cellShip' : undefined,
			transport: {
				sendCommand() {},
				sync: () => Promise.resolve({
					topic: 'v2-arena',
					cells: 1,
					t: nowT,
					you: 'me',
					ack: 0,
					states: [{ key: 'me', state: { __kind: 'ship', x: 0, y: 0, hp: 100, flags: 1 } }]
				})
			}
		});

		await new Promise((r) => setTimeout(r, 20));
		expect(ch.topic).toBe('__smooth:v2-arena');

		// Announce wire-ids for both smooth topic and a spatial cell topic
		sock.emit({ type: 'wire-id', topic: '__smooth:v2-arena', id: 2, cap: SMOOTH_CAPABILITY });
		sock.emit({ type: 'wire-id', topic: '__smoothcell:v2-arena#0,0', id: 3, cap: CELL_CAPABILITY });

		// Deliver a OP_STATE_BINARY update + ACK_SUB_BINARY on the smooth channel
		const enc = new SmoothEncodeDict(() => nowT + 16, { version: 1, encodeBinary: encodeCustomBinary });
		const dropped = encodeSmooth('update', {
			key: 'other',
			data: { __kind: 'ship', x: 0, y: 0, hp: 13, flags: 1 }
		}, enc);
		sock.emitBinary(buildBinaryFrame(SMOOTH_SCHEMA_VERSION, 2, 0, dropped));
		const binUpd = encodeSmooth('update', {
			key: 'other',
			data: { __kind: 'ship', x: 42.5, y: -12.25, hp: 88, flags: 5 }
		}, enc);
		sock.emitBinary(buildBinaryFrame(SMOOTH_SCHEMA_VERSION, 2, 1, binUpd));

		const cmdId = ch.command({ dx: 5, dy: 0 });
		const binAck = encodeSmooth('ack', {
			id: cmdId,
			t: nowT + 16,
			state: { __kind: 'ship', x: 5, y: 0, hp: 95, flags: 3 }
		}, enc);
		sock.emitBinary(buildBinaryFrame(SMOOTH_SCHEMA_VERSION, 2, 0, binAck));

		// Deliver a cellsnap.protocol:1 OP_CELL_BATCH with binary + XY + remove
		const cellBatch = encodeCell('cell-batch', {
			t: nowT + 32,
			entries: [
				{ key: 'cellShip', data: { __kind: 'ship', x: 100.5, y: 200.25, hp: 77, flags: 2 } },
				{ entityId: 99, data: { x: 7.5, y: 8.5 } }
			]
		}, { encodeBinary: encodeCustomBinary });
		sock.emitBinary(buildBinaryFrame(CELL_SCHEMA_VERSION, 3, 1, cellBatch));

		const remotes = new Map();
		ch.sample((key, x, y, state) => remotes.set(key, { x, y, state }));
		expect(ch.predicted).toEqual({ __kind: 'ship', x: 5, y: 0, hp: 95, flags: 3 });
		expect(remotes.get('other')?.state).toEqual({ __kind: 'ship', x: 42.5, y: -12.25, hp: 88, flags: 5 });
		expect(remotes.get('cellShip')?.state).toEqual({ __kind: 'ship', x: 100.5, y: 200.25, hp: 77, flags: 2 });
		expect(remotes.get('99')?.state).toEqual({ x: 7.5, y: 8.5 });

		// Send a cell-batch removal for cellShip
		const cellRem = encodeCell('cell-batch', {
			t: nowT + 48,
			entries: [{ entityId: 98, remove: true }]
		});
		sock.emitBinary(buildBinaryFrame(CELL_SCHEMA_VERSION, 3, 2, cellRem));
		remotes.clear();
		ch.sample((key, x, y, state) => remotes.set(key, { x, y, state }));
		expect(remotes.has('cellShip')).toBe(false);
		expect(remotes.has('99')).toBe(true);

		ch.destroy();
		conn.close();
	});
});

it('matches the published schema 1 acknowledgement and cell payload vectors', async () => {
	const { encodeCell, decodeCell } = await import('../src/plugins/smooth/cell-codec.js');
	const vectors = JSON.parse(readFileSync(new URL('../test-vectors/smooth-state.json', import.meta.url), 'utf8'));
	const encodeBinary = state => state.pair ? Uint8Array.from(state.pair) : null;
	const decodeBinary = bytes => ({ pair: [...bytes] });
	const enc = new SmoothEncodeDict(() => 65538, { encodeBinary });
	const dec = new SmoothDecodeDict({ decodeBinary });
	expect(vectors.smooth.map(({ event, data }) => [event, data.state])).toEqual([
		['ack', { x: 1, y: 2, hp: 3 }],
		['ack', { x: 1.5, y: 2, hp: 3 }],
		['ack', { pair: [90, 149] }]
	]);
	for (const { event, data, hex } of vectors.smooth) {
		const bytes = Buffer.from(hex, 'hex');
		expect(Buffer.from(encodeSmooth(event, data, enc))).toEqual(bytes);
		expect(decodeSmooth(bytes, dec, 1)).toEqual({ event, data });
	}
	const decoded = [];
	for (const { event, data, hex } of vectors.cellsnap) {
		const bytes = Buffer.from(hex, 'hex');
		expect(Buffer.from(encodeCell(event, data, { encodeBinary, fullTimestamp: false }))).toEqual(bytes);
		decoded.push(decodeCell(bytes, 1, { decodeBinary, refEpochMs: 65535 }));
	}
	expect(decoded).toEqual([
		{ event: 'update', t: 12, data: { key: 'a', data: { hp: 9 } } },
		{ event: 'cell-batch', t: 65538, data: { entries: [
			{ event: 'update', key: '129', entityId: 129, data: { x: 1, y: 2 } },
			{ event: 'update', key: 'b', data: { pair: [90, 149] } },
			{ event: 'remove', key: 'a' }
		] } }
	]);
});

it.each([
	['update', '050002'],
	['update-batch', '0700010502'],
	['ack', '030f010000']
])('uses the last free slot and sends the other number as a literal in %s', (event, prefix) => {
	const enc = new SmoothEncodeDict(() => 1, { maxEntries: 4 });
	const dec = new SmoothDecodeDict({ maxEntries: 4 });
	const payload = (data, id) => {
		const entry = { key: 'a', data };
		return event === 'ack' ? { id, t: 1, state: data } : event === 'update' ? entry : { updates: [entry] };
	};
	const initial = payload({ x: 2, y: -1, hp: 2 }, 1);
	const next = payload({ vx: 1, z: 1 }, 2);
	expect(decodeSmooth(encodeSmooth(event, initial, enc), dec, 1).data).toEqual(initial);
	// Three streams are live. Opening two more before removing them
	// would exceed the limit. A refusal must leave the baseline intact.
	const excess = Buffer.from(prefix + '0200030276780000017a00030001017800020179010268701fc000000fe0000000', 'hex');
	expect(decodeSmooth(excess, dec, 1)).toBeNull();
	const frame = encodeSmooth(event, next, enc);
	expect(Buffer.from(frame).toString('hex')).toBe(prefix + '010003027678010000017aa1030001017800020179010268701fc0000000');
	expect(decodeSmooth(frame, dec, 1).data).toEqual(next);
});
