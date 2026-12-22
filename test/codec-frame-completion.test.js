import { describe, expect, it } from 'vitest';
import {
	CursorEncodeDict, CursorTimeEncodeDict, CursorStreamEncodeDict, CursorDecodeDict,
	encodeCursor, decodeCursor
} from '../src/plugins/cursor/codec.js';
import {
	SmoothEncodeDict, SmoothDecodeDict, encodeSmooth, decodeSmooth,
	encodeSmoothCommandBatch, decodeSmoothCommandBatch
} from '../src/plugins/smooth/codec.js';

function snapshot(dict) {
	const { byId, lastT, slots, baseline, lastNum, fields } = dict;
	return structuredClone({ byId, lastT, slots, baseline, lastNum, fields: fields?.byId });
}

// Retry the original frame after a failed read. A changed key, timestamp,
// baseline or numeric stream would affect that retry or a later update.
function checkFrame(dict, decode, bytes, extra = []) {
	const before = snapshot(dict);
	const extended = new Uint8Array(bytes.length + 1);
	extended.set(bytes);
	for (const bad of [extended, bytes.subarray(0, -1), ...extra]) {
		expect(decode(bad)).toBeNull();
		expect(snapshot(dict)).toEqual(before);
	}
	return decode(bytes);
}

function nonFinite(bytes) {
	const copy = bytes.slice();
	new DataView(copy.buffer, copy.byteOffset).setFloat32(copy.length - 4, Infinity);
	return copy;
}

function nonzeroPadding(bytes) {
	const copy = bytes.slice();
	copy[copy.length - 1] |= 1;
	return copy;
}

describe('cursor frame completion', () => {
	it('restores repeated streams when a group switches to new or overflow positions', () => {
		let stamp = 0;
		const encoder = new CursorStreamEncodeDict(() => ++stamp);
		const dict = new CursorDecodeDict();
		const decode = bytes => decodeCursor(bytes, dict, 4);
		const point = (key, x) => ({ key, data: { x, y: x / 2 } });
		const initial = [point('a', 1), point('b', 2)];
		expect(decode(encodeCursor('bulk', initial, encoder)).data).toEqual(initial);
		for (const group of [
			[point('a', 3), point('a', 4), point('new', 5), point('a', 6)],
			Array.from({ length: 520 }, (_, i) => point(i % 2 ? 'b' : 'a', 10 + i)),
			[point('a', 2), point('b', 3), point('new', 6)]
		]) {
			const bytes = encodeCursor('bulk', group, encoder);
			expect(checkFrame(dict, decode, bytes)).toEqual({ event: 'bulk', data: group, t: stamp });
		}
	});

	it.each([1, 2, 3, 4])('commits only complete schema %i frames', version => {
		let stamp = 40;
		const now = () => ++stamp;
		const encoder = [null, new CursorEncodeDict(), new CursorTimeEncodeDict(now), new CursorStreamEncodeDict(now)][version - 1];
		const dict = new CursorDecodeDict();
		const decode = bytes => decodeCursor(bytes, dict, version);
		const point = { key: 'id', data: { x: 1.25, y: 3 } };
		const person = { key: 'other', user: { name: 'A' } };
		for (const [event, data] of [
			['update', point], ['bulk', [point, point]], ['bulk', Array(21).fill(point)], ['bulk', []],
			['join', person], ['catalog', [person]], ['catalog', []], ['remove', point]
		]) {
			const bytes = encodeCursor(event, data, encoder);
			const extra = version < 4 && (event === 'update' || (event === 'bulk' && data.length)) ? [nonFinite(bytes)] : [];
			const result = checkFrame(dict, decode, bytes, extra);
			expect(result).toMatchObject({ event, data: event === 'remove' ? { key: point.key } : data });
			if (version >= 3 && (event === 'update' || event === 'bulk')) expect(result.t).toBe(stamp);
		}
		expect(dict.slots.size).toBe(0);
	});

	it('decodes a single streamed position without copying the streams', () => {
		const encoder = new CursorStreamEncodeDict(() => 1);
		const dict = new CursorDecodeDict();
		const decode = bytes => decodeCursor(bytes, dict, 4);
		const point = x => ({ key: 'id', data: { x, y: 1 } });
		decode(encodeCursor('update', point(1), encoder));
		const live = dict.slots.get('id');
		for (const x of [2, 4.5, 4.5]) expect(checkFrame(dict, decode, encodeCursor('update', point(x), encoder)).data).toEqual(point(x));
		expect(dict.slots.get('id')).toBe(live);
	});

	it('preserves signed zero and permits only zero padding in streamed positions', () => {
		const encoder = new CursorStreamEncodeDict(() => 1);
		const dict = new CursorDecodeDict();
		const decode = bytes => decodeCursor(bytes, dict, 4);
		for (const x of [1, -0, -0, 0.125]) {
			const point = { key: 'id', data: { x, y: 1 } };
			const bytes = encodeCursor('update', point, encoder);
			expect(checkFrame(dict, decode, bytes).data).toEqual(point);
		}
		const point = { key: 'id', data: { x: 0.125, y: 1 } };
		for (const [event, data] of [['update', point], ['bulk', [point]]]) {
			const bytes = encodeCursor(event, data, encoder);
			expect(checkFrame(dict, decode, bytes, [nonzeroPadding(bytes)]).data).toEqual(data);
		}
	});

	it.each(['update', 'bulk'])('keeps %s coordinates isolated when the clock encodes another frame', event => {
		const outer = { key: 'first', data: { x: -0, y: 1.25 } };
		const inner = { key: 'nested', data: { x: 8, y: -7.5 } };
		const first = event === 'bulk' ? [outer, outer] : outer;
		const second = event === 'bulk' ? [inner, inner] : inner;
		// Prime reusable storage so nested calls must borrow independently.
		encodeCursor(event, second);
		let nested;
		const encoder = new CursorTimeEncodeDict(() => {
			nested = encodeCursor(event, second);
			return 123;
		});
		const bytes = encodeCursor(event, first, encoder);
		expect(decodeCursor(nested)).toEqual({ event, data: second });
		expect(decodeCursor(bytes, new CursorDecodeDict(), 3)).toEqual({ event, data: first, t: 123 });
	});

	it.each(['update', 'bulk'])('writes the validated %s coordinates even when properties change', event => {
		const encoder = new CursorStreamEncodeDict(() => 1);
		const dict = new CursorDecodeDict();
		let keys = 0, coords = 0;
		const point = {
			get key() { return ++keys === 1 ? 'id' : 'different'; },
			data: { get x() { return ++coords === 1 ? 2 : Infinity; }, y: 1 }
		};
		const bytes = encodeCursor(event, event === 'bulk' ? [point] : point, encoder);
		const expected = { key: 'id', data: { x: 2, y: 1 } };
		expect([keys, coords]).toEqual([1, 1]);
		expect(decodeCursor(bytes, dict, 4).data).toEqual(event === 'bulk' ? [expected] : expected);
	});

	it.each(['join', 'catalog'])('leaves keys available when %s metadata has no JSON representation', event => {
		const encoder = new CursorStreamEncodeDict(() => 1);
		const dict = new CursorDecodeDict();
		const person = { key: 'id', user: { toJSON() {} } };
		expect(encodeCursor(event, event === 'catalog' ? [person] : person, encoder)).toBeNull();
		const point = { key: 'id', data: { x: 1, y: 2 } };
		expect(decodeCursor(encodeCursor('update', point, encoder), dict, 4).data).toEqual(point);
	});
});

describe('Smooth frame completion', () => {
	it('commits key and field assignments, streams, timestamps and removals together', () => {
		let stamp = 50;
		const encoder = new SmoothEncodeDict(() => ++stamp);
		const dict = new SmoothDecodeDict();
		const decode = bytes => decodeSmooth(bytes, dict);
		for (const [op, state] of [
			[1, 'state'], [2, { x: 1, y: 2 }], [5, { label: 'a' }],
			[5, { n: 1, m: 2 }], [6, { n: 2, m: 3 }], [6, { n: 3, m: 4 }],
			[5, { n: 4, m: 5, z: 6 }], [5, { n: 5, label: 'b' }], [5, { label: 'c' }]
		]) {
			const data = { key: 's', data: state };
			const bytes = encodeSmooth('update', data, encoder);
			expect(bytes[0]).toBe(op);
			const extra = op === 2 ? [nonFinite(bytes)] : op === 6 && state.n === 3 ? [nonzeroPadding(bytes)] : [];
			expect(checkFrame(dict, decode, bytes, extra)).toEqual({ event: 'update', data, t: stamp });
		}
		const data = { key: 's' };
		const remove = encodeSmooth('remove', data, encoder);
		expect(checkFrame(dict, decode, remove)).toEqual({ event: 'remove', data });
		expect(dict.baseline.size).toBe(0);
	});

	it('makes room for a new key at capacity only once its delta is complete', () => {
		const encoder = new SmoothEncodeDict(() => 20, 1);
		const dict = new SmoothDecodeDict(1);
		for (const key of ['first', 'second', 'first']) {
			const data = { key, data: { n: 100 } };
			const bytes = encodeSmooth('update', data, encoder);
			expect(bytes[0]).toBe(5);
			expect(checkFrame(dict, b => decodeSmooth(b, dict), bytes).data).toEqual(data);
			expect([...dict.baseline.keys()]).toEqual([key]);
		}
	});

	it('requires the complete command payload to end at the last value', () => {
		const commands = [{ id: 2, cmd: { speed: 5 } }];
		const bytes = encodeSmoothCommandBatch(commands);
		expect(decodeSmoothCommandBatch(Uint8Array.of(...bytes, 0))).toBeNull();
		expect(decodeSmoothCommandBatch(bytes)).toEqual(commands);
	});
});
