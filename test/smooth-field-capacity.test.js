import { expect, it } from 'vitest';
import { decodeSmooth, encodeSmooth, OP_STATE_DELTA_SAME, SmoothDecodeDict, SmoothEncodeDict } from '../src/plugins/smooth/codec.js';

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
		for (const dict of [enc, dec]) {
			expect(Object.keys(dict.ackSlots).length).toBeLessThanOrEqual(1);
			expect(dict.slots.get('a')?.size ?? 0).toBeLessThanOrEqual(1);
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
