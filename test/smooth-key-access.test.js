import { describe, it, expect } from 'vitest';
import { encodeCell, decodeCell, createCellWireCodec } from '../src/plugins/smooth/cell-codec.js';
import { encodeSmooth, decodeSmooth, SmoothEncodeDict, SmoothDecodeDict } from '../src/plugins/smooth/codec.js';

function roundTrip(event, state) {
	const row = { key: 'a', data: state };
	if (event === 'cell') return decodeCell(encodeCell('update', { ...row, t: 1 })).data.data;
	if (event === 'cell-batch') return decodeCell(encodeCell(event, { entries: [row], t: 1 })).data.entries[0].data;
	const payload = event === 'ack' ? { id: 1, t: 1, state } : event === 'update' ? row : { updates: [row] };
	const frame = encodeSmooth(event, payload, new SmoothEncodeDict(() => 1));
	const { data } = decodeSmooth(frame, new SmoothDecodeDict(), 1);
	return event === 'ack' ? data.state : event === 'update' ? data.data : data.updates[0].data;
}

it.each(['ack', 'update', 'update-batch', 'cell', 'cell-batch'])('keeps the first non-position coordinates on %s', event => {
	let reads = 0;
	const state = { y: 'north', get x() { return ++reads; } };
	expect(roundTrip(event, state)).toEqual({ y: 'north', x: 1 });
	expect(reads).toBe(1);
});

it.each(['ack', 'cell', 'cell-batch'])('reads nested fields once during a %s JSON fallback', event => {
	let reads = 0;
	const obj = { get hp() { return ++reads; } };
	const date = new Date(0);
	expect(roundTrip(event, { obj, date })).toEqual({ obj: { hp: 1 }, date: date.toJSON() });
	expect(roundTrip(event, [obj, date])).toEqual([{ hp: 2 }, date.toJSON()]);
	const list = [null, date];
	Object.defineProperty(list, 0, { get() { return ++reads; } });
	expect(roundTrip(event, list)).toEqual([3, date.toJSON()]);
	const fn = Object.assign(() => {}, { toJSON: key => key });
	expect(roundTrip(event, { get hp() { return ++reads; }, fn })).toEqual({ hp: 4, fn: 'fn' });
	expect(roundTrip(event, [obj, obj, date])).toEqual([{ hp: 5 }, { hp: 6 }, date.toJSON()]);
	expect(reads).toBe(6);
});

it.each(['ack', 'update', 'update-batch', 'cell', 'cell-batch'])('keeps byte values beside a nested getter on %s', event => {
	let reads = 0;
	const bytes = Uint8Array.of(1, 2, 3);
	const state = { nested: { get hp() { return ++reads; }, bytes } };
	const result = roundTrip(event, state);
	// Cells and acknowledgements have the value that JSON subscribers get.
	expect(result.nested).toEqual({ hp: 1, bytes: event.startsWith('update') ? bytes : { 0: 1, 1: 2, 2: 3 } });
	expect(reads).toBe(1);
});

describe('CellSnap row identities', () => {
	it.each([
		['update', false], ['remove', false], ['cell-batch', false], ['update', true], ['remove', true], ['cell-batch', true]
	])('reads one identity for %s with numeric ids %s', (event, numericIds) => {
		let reads = 0;
		const row = { t: 1, data: { x: 1, y: 2 } };
		Object.defineProperty(row, numericIds ? 'entityId' : 'key', { enumerable: true, get: () => ++reads === 1 ? numericIds ? 7 : 'bob' : 9 });
		Object.defineProperty(row, numericIds ? 'key' : 'entityId', { enumerable: true, get() { throw new Error('the other name must stay unread'); } });
		const batch = event === 'cell-batch';
		const codec = createCellWireCodec({ numericIds });
		const { data } = decodeCell(codec.encode(event, batch ? { t: 1, entries: [row] } : row));
		const ident = batch ? data.entries[0] : data;
		expect([ident.key, ident.entityId]).toEqual(numericIds ? ['7', 7] : ['bob', undefined]);
		expect(reads).toBe(1);
	});

	it.each([
		[{ entityId: 7 }, '7'], [{ entityId: 0 }, '0'], [{ key: 42 }, '42'], [{ key: 'bob', entityId: -1 }, 'bob'],
		[{ key: 'bob', entityId: 7.5 }, 'bob'], [{ key: 9, entityId: 3 }, '3']
	])('resolves %j without options', (ident, key) => {
		expect(decodeCell(encodeCell('remove', ident)).data.key).toBe(key);
	});

	it('declines an option that is not a boolean', () => {
		expect(() => createCellWireCodec({ numericIds: 1 })).toThrow(/numericIds/);
	});

	it.each(['alias', 0])('captures fallback key %s once for a grouped removal', key => {
		let reads = 0;
		const row = { entityId: -1, get key() { return ++reads === 1 ? key : 'other'; } };
		const frame = encodeCell('cell-batch', { t: 1, removes: [row] });
		const expected = typeof key === 'number' ? { key: String(key), entityId: key } : { key };
		expect(decodeCell(frame).data.entries).toEqual([{ event: 'remove', ...expected }]);
		expect(reads).toBe(1);
	});
});

describe('Smooth row identities', () => {
	it.each([
		['position', { x: 1, y: 2 }],
		['delta', { health: 42, name: 'player' }],
		['JSON', [1, 2]]
	])('retains the validated key for a %s update', (_kind, data) => {
		const enc = new SmoothEncodeDict(() => 10);
		let reads = 0;
		const row = { get key() { return ++reads === 1 ? 'a' : 'b'; }, data };
		const frame = encodeSmooth('update', row, enc);
		expect(decodeSmooth(frame, new SmoothDecodeDict(), 1).data).toEqual({ key: 'a', data });
		expect(reads).toBe(1);
	});

	it('keeps the original key when an application encoder changes the row', () => {
		const row = { key: 'a', data: 7 };
		const enc = new SmoothEncodeDict(() => 10, {
			encodeBinary(value) { row.key = 'b'; return Uint8Array.of(value); }
		});
		const dec = new SmoothDecodeDict({ decodeBinary: bytes => bytes[0] });
		const frame = encodeSmooth('update', row, enc);
		expect(decodeSmooth(frame, dec, 1).data).toEqual({ key: 'a', data: 7 });
	});

	it('removes the same key from the frame and the delta history', () => {
		const enc = new SmoothEncodeDict(() => 10);
		const dec = new SmoothDecodeDict();
		const send = (event, data) => decodeSmooth(encodeSmooth(event, data, enc), dec, 1).data;
		const row = { key: 'a', data: { health: 42 } };
		expect(send('update', row)).toEqual(row);
		let reads = 0;
		expect(send('remove', { get key() { return ++reads <= 2 ? 'a' : 'b'; } })).toEqual({ key: 'a' });
		expect(reads).toBe(1);
		expect(enc.baseline.has('a')).toBe(false);
		expect(send('update', row)).toEqual(row);
	});
});

describe('Smooth acknowledgement headers', () => {
	it.each([{ x: 1, y: 2 }, { health: 42 }, ['ready']])('uses the original id and timestamp for state %j', (state) => {
		const enc = new SmoothEncodeDict(() => 10);
		const dec = new SmoothDecodeDict();
		let ids = 0;
		let stamps = 0;
		const frame = encodeSmooth('ack', {
			get id() { return ++ids; },
			get t() { return ++stamps * 10; },
			state
		}, enc);
		expect(decodeSmooth(frame, dec, 1).data).toEqual({ id: 1, t: 10, state });
		expect([ids, stamps]).toEqual([1, 1]);
		const next = { id: 2, t: 20, state };
		expect(decodeSmooth(encodeSmooth('ack', next, enc), dec, 1).data).toEqual(next);
	});

	it.each([
		[{ x: 1, y: 2 }, { x: -3, y: 5 }],
		[{ hp: 100, name: 'first' }, { hp: -3, name: 'second' }]
	])('keeps %j independent through nested and later writes', (a, b) => {
		const enc = new SmoothEncodeDict(() => 10);
		const first = { id: 1, t: 10, state: a };
		const second = { id: 2, t: 20, state: b };
		let nested;
		let stamp = null;
		Object.defineProperty(enc, 'lastAckT', {
			get() { return stamp; },
			set(value) {
				stamp = value;
				nested = encodeSmooth('ack', second, new SmoothEncodeDict(() => 20));
			}
		});
		const frame = encodeSmooth('ack', first, enc);
		encodeSmooth('ack', first, new SmoothEncodeDict(() => 10));
		for (const [bytes, expected] of [[frame, first], [nested, second]]) {
			expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
			expect(decodeSmooth(bytes, new SmoothDecodeDict(), 1).data).toEqual(expected);
		}
	});
});

it.each([false, true])('preserves nested keys and omitted fields through cell encoding with JSON fallback %s', fallback => {
	let reads = 0;
	const data = {
		get first() { return ++reads; },
		skip: undefined,
		['__proto__']: { nested: [2, { a: 3 }] },
		last: fallback ? new Date(0) : 4
	};
	const frame = encodeCell('update', { key: 'a', t: 1, data });
	const decoded = decodeCell(frame).data.data;
	expect(Object.keys(decoded)).toEqual(['first', '__proto__', 'last']);
	expect(decoded.first).toBe(1);
	expect(decoded['__proto__']).toEqual({ nested: [2, { a: 3 }] });
	expect(decoded.last).toBe(fallback ? new Date(0).toJSON() : 4);
	expect(reads).toBe(1);
});

it.each(['ack', 'update', 'update-batch'])('does not re-read numeric fields after advancing a %s dictionary', event => {
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	function send(id, state) {
		const row = { key: 'a', data: state };
		const payload = event === 'ack' ? { id, t: id, state } : event === 'update' ? row : { updates: [row] };
		const frame = encodeSmooth(event, payload, enc);
		expect(frame).toBeInstanceOf(Uint8Array);
		const { data } = decodeSmooth(frame, dec, 1);
		return event === 'ack' ? data.state : event === 'update' ? data.data : data.updates[0].data;
	}
	let reads = 0;
	expect(send(1, { get hp() {
		if (++reads > 1) throw new Error('repeated field read');
		return 5;
	} })).toEqual({ hp: 5 });
	expect(send(2, { hp: 10 })).toEqual({ hp: 10 });
	expect(reads).toBe(1);
});

it.each(['ack', 'update', 'cell-batch'])('uses the captured fields when %s needs a JSON serializer', event => {
	let reads = 0;
	let times = 0;
	const state = { get hp() { return ++reads; }, nested: new Date(0) };
	const row = { key: 'a', data: state };
	const header = { get t() { return ++times; } };
	let result;
	if (event === 'ack') {
		const frame = encodeSmooth(event, Object.assign(header, { id: 1, state }), new SmoothEncodeDict(() => 10));
		result = decodeSmooth(frame, new SmoothDecodeDict(), 1).data.state;
	} else {
		const frame = encodeCell(event, Object.assign(header, event === 'update' ? row : { entries: [row] }));
		const { data, t } = decodeCell(frame);
		expect(t).toBe(1);
		result = event === 'update' ? data.data : data.entries[0].data;
	}
	expect(result).toEqual({ hp: 1, nested: new Date(0).toJSON() });
	expect([reads, times]).toEqual([1, 1]);
});

it.each(['update', 'update-batch'])('evaluates an accessor-backed toJSON getter once on %s', event => {
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	let reads = 0;
	const field = {
		get toJSON() {
			const n = ++reads;
			return key => key + '-' + n;
		}
	};
	const row = { key: 'a', data: { field } };
	const payload = event === 'update' ? row : { updates: [row] };
	const frame = encodeSmooth(event, payload, enc);
	expect(frame).toBeInstanceOf(Uint8Array);
	const { data } = decodeSmooth(frame, dec, 1);
	const state = event === 'update' ? data.data : data.updates[0].data;
	expect(state).toEqual({ field: 'field-1' });
	expect(reads).toBe(1);
});

it('reads nested ACK getters once when comparing against an existing ACK baseline', () => {
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	// Establish baseline with info: { hp: 1 }
	const seed = encodeSmooth('ack', { id: 1, t: 1, state: { info: { hp: 1 } } }, enc);
	expect(decodeSmooth(seed, dec, 1).data.state).toEqual({ info: { hp: 1 } });

	// Nested getter returning 2 on first read must NOT be evaluated again during writeStateValue
	let reads = 0;
	const next = encodeSmooth('ack', {
		id: 2,
		t: 2,
		state: {
			info: {
				get hp() {
					return 1 + ++reads;
				}
			}
		}
	}, enc);
	expect(next).toBeInstanceOf(Uint8Array);
	expect(decodeSmooth(next, dec, 1).data.state).toEqual({ info: { hp: 2 } });
	expect(reads).toBe(1);

	// Matching nested getter followed by a sibling that forces JSON fallback must also read once
	let matchReads = 0;
	const fallback = encodeSmooth('ack', {
		id: 3,
		t: 3,
		state: {
			info: {
				get hp() {
					matchReads++;
					return 2;
				}
			},
			extra: new Date(0)
		}
	}, enc);
	expect(fallback).toBeInstanceOf(Uint8Array);
	expect(decodeSmooth(fallback, dec, 1).data.state).toEqual({ info: { hp: 2 }, extra: new Date(0).toJSON() });
	expect(matchReads).toBe(1);

	// Re-entrant ACK encode triggered by a later field must not re-read an already-matched nested getter
	let reentrantReads = 0;
	let triggered = false;
	const outer = encodeSmooth('ack', {
		id: 4,
		t: 4,
		state: {
			info: {
				get hp() {
					reentrantReads++;
					return 2;
				}
			},
			trigger: {
				get v() {
					if (!triggered) {
						triggered = true;
						const inner = encodeSmooth('ack', { id: 5, t: 5, state: { info: { hp: 2 }, other: 1 } }, enc);
						expect(inner).toBeInstanceOf(Uint8Array);
						decodeSmooth(inner, dec, 1);
					}
					return 9;
				}
			}
		}
	}, enc);
	expect(outer).toBeInstanceOf(Uint8Array);
	expect(decodeSmooth(outer, dec, 1).data.state).toEqual({ info: { hp: 2 }, trigger: { v: 9 } });
	expect(reentrantReads).toBe(1);

	// Non-enumerable property must not false-match an enumerable baseline key
	const nonEnum = Object.defineProperty({ b: undefined }, 'hp', { value: 2, enumerable: false });
	const updated = encodeSmooth('ack', { id: 6, t: 6, state: { info: nonEnum } }, enc);
	expect(updated).toBeInstanceOf(Uint8Array);
	expect(decodeSmooth(updated, dec, 1).data.state).toEqual({ info: {} });
});
