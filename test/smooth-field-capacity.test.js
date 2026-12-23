import { expect, it } from 'vitest';
import { decodeSmooth, encodeSmooth, OP_STATE, OP_STATE_DELTA, OP_STATE_DELTA_SAME, OP_UPDATE_BATCH, SmoothDecodeDict, SmoothEncodeDict } from '../src/plugins/smooth/codec.js';
import { ByteWriter } from '../src/runtime/wire.js';

it.each(['ack', 'update', 'update-batch'])('stays within a single numeric field slot across %s changes', event => {
	const enc = new SmoothEncodeDict(() => 10, 1);
	const dec = new SmoothDecodeDict(1);
	let id = 0;
	function send(state) {
		const row = { key: 'a', data: state };
		const payload = event === 'ack' ? { id: ++id, t: 10, state } : event === 'update' ? row : { updates: [row] };
		const frame = encodeSmooth(event, payload, enc);
		expect(frame).toBeInstanceOf(Uint8Array);
		expect(decodeSmooth(frame, dec, 1)?.data).toEqual(payload);
		for (const streams of [enc.ackSlots, dec.ack.slots.get(''), enc.slots.get('a'), dec.slots.get('a')]) {
			expect(streams?.size ?? 0).toBeLessThanOrEqual(1);
		}
		return frame;
	}
	send({ hp: 1 });
	send({ mp: 2 });
	send({ mp: 3, hp: 4 });
	send({ mp: 4, hp: 5 });
	send({ mp: 'idle', hp: 6 });
	send({ hp: 7 });
	const repeat = send({ hp: 8 });
	// Each id, stamp and count here fits in a single byte.
	if (event === 'ack') expect(repeat[4]).toBe(1);
	else expect(repeat[event === 'update' ? 0 : 3]).toBe(OP_STATE_DELTA_SAME);
	send({ health: 9 });
});

it('keeps earlier rows and both histories intact when a later row fails after overflow', () => {
	const enc = new SmoothEncodeDict(() => 10, 2);
	const dec = new SmoothDecodeDict(2);
	const updates = [
		{ key: 'a', data: { x: 1, y: 2, hp: 3 } },
		{ key: 'b', data: { x: 4, y: 5, hp: 6 } }
	];
	const send = () => encodeSmooth('update-batch', { updates }, enc);
	expect(decodeSmooth(send(), dec, 1)?.data).toEqual({ updates });
	updates[0].data = { x: 10, y: 20, hp: 30 };
	updates[1].data = { get hp() { throw new Error('unavailable'); } };
	expect(send()).toBeNull();
	updates[1].data = { hp: 12, mp: 13, score: 11 };
	expect(decodeSmooth(send(), dec, 1)?.data).toEqual({ updates });
});

/** A hand-written group whose numbers are all zero, with `tail` bytes for them. */
function group(tail, ...rows) {
	const w = new ByteWriter();
	for (const value of [OP_UPDATE_BATCH, 1, rows.length, ...rows.flat()]) typeof value === 'string' ? w.str(value) : w.varint(value);
	return Uint8Array.of(...w._buf.subarray(0, w.len), ...Array(tail).fill(0));
}

it.each([
	['its known id', [2]],
	['a second id', [0, 1, 'k1']]
])('takes a new field for a full entity whose id goes to another one later in the group, named by %s', (_, ref) => {
	const dec = new SmoothDecodeDict(2);
	const read = (...frame) => decodeSmooth(group(...frame), dec)?.data.updates;
	// Counts of numeric, literal and removed fields, with each new name after its id.
	expect(read(9, [OP_STATE_DELTA, 0, 0, 'k1', 2, 1, 'x', 1, 'hp', 0, 0])).toEqual([{ key: 'k1', data: { x: 0, hp: 0 } }]);
	// The name y takes the id of x, and the entity keeps its two streams.
	expect(read(0, [OP_STATE_DELTA, 2, 0, 1, 0, 0, 'y', 0, 0])).toEqual([{ key: 'k1', data: { x: 0, hp: 0, y: null } }]);
	const id = ref.length === 1 ? 0 : 1;
	expect(read(5, [OP_STATE_DELTA, ...ref, 1, 2, 0, 0], [OP_STATE, 0, id, 'k2', 'null'])).toEqual([
		{ key: 'k1', data: { y: 0 } }, { key: 'k2', data: null }
	]);
});

it('reads the key of every assigned id, also in the row that assigned one before', () => {
	const dec = new SmoothDecodeDict();
	const read = (...frame) => decodeSmooth(group(...frame), dec)?.data.updates;
	expect(read(9, [OP_STATE_DELTA, 0, 0, 'a', 1, 0, 0, 'x', 0, 0], [OP_STATE_DELTA, 0, 1, 'b', 1, 2, 0, 0])).toHaveLength(2);
	expect(read(1, [OP_STATE_DELTA_SAME, 0, 2, 'a'])).toEqual([{ key: 'a', data: { x: 0 } }]);
	expect(read(1, [OP_STATE_DELTA_SAME, 0, 3, 'b'])).toEqual([{ key: 'b', data: { x: 0 } }]);
});
