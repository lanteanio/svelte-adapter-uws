import { expect, it } from 'vitest';
import { encodeSmooth, decodeSmooth, SmoothEncodeDict, SmoothDecodeDict } from '../src/plugins/smooth/codec.js';

function channel(timeSource = () => 10, limit = 16) {
	const enc = new SmoothEncodeDict(timeSource, limit);
	const dec = new SmoothDecodeDict(limit);
	return (event, payload) => {
		const frame = encodeSmooth(event, payload, enc);
		expect(frame).toBeInstanceOf(Uint8Array);
		const result = decodeSmooth(frame, dec, 1);
		expect(result?.event).toBe(event);
		return result.data;
	};
}

it.each(['ack', 'update', 'update-batch'])('rebases %s on a nested write to the same dictionary', event => {
	const send = channel();
	function write(id, state) {
		const row = { key: 'a', data: state };
		if (event === 'ack') {
			const reply = send(event, { id, t: id, state });
			expect([reply.id, reply.t]).toEqual([id, id]);
			return reply.state;
		}
		if (event === 'update') return send(event, row).data;
		return send(event, { updates: [row] }).updates[0].data;
	}
	expect(write(1, { hp: 10 })).toEqual({ hp: 10 });
	let nested, reads = 0;
	const outer = write(3, { get hp() {
		reads++;
		nested = write(2, { hp: 20, mana: 3 });
		return 10;
	} });
	expect(nested).toEqual({ hp: 20, mana: 3 });
	expect(outer).toEqual({ hp: 10 });
	expect(write(4, { hp: 11 })).toEqual({ hp: 11 });
	expect(reads).toBe(1);
});

it('chooses absolute acknowledgement headers if a nested send overtakes the outer id', () => {
	const send = channel();
	const ack = (id, state) => send('ack', { id, t: id * 10, state });
	ack(1, { hp: 5 });
	let nested;
	const outer = ack(2, { get hp() { nested = ack(30, { hp: 7 }); return 6; } });
	expect(nested).toEqual({ id: 30, t: 300, state: { hp: 7 } });
	expect(outer).toEqual({ id: 2, t: 20, state: { hp: 6 } });
});

it('rechecks earlier rows when a later row changes their numeric fields', () => {
	const send = channel();
	const update = data => send('update', { key: 'a', data }).data;
	update({ hp: 10 });
	let reads = 0;
	const result = send('update-batch', { updates: [
		{ key: 'a', data: { hp: 12 } },
		{ key: 'b', data: { get tag() { reads++; update({ mana: 7 }); return 'b'; } } }
	] });
	expect(result.updates).toEqual([{ key: 'a', data: { hp: 12 } }, { key: 'b', data: { tag: 'b' } }]);
	expect(update({ hp: 13 })).toEqual({ hp: 13 });
	expect(reads).toBe(1);
});

it('does not re-read a nested literal during recovery', () => {
	const send = channel();
	const update = data => send('update', { key: 'a', data }).data;
	update({ hp: 10 });
	let reads = 0;
	const outer = update({ hp: 10, info: { get value() {
		if (++reads !== 1) throw new Error('repeated literal read');
		update({ hp: 20, mana: 3 });
		return 42;
	} } });
	expect(outer).toEqual({ hp: 10, info: { value: 42 } });
	expect(reads).toBe(1);
});

it('accounts for a nested update during the stamp and an eviction in a one-key dictionary', () => {
	let recurse = false;
	const send = channel(() => {
		if (recurse) {
			recurse = false;
			send('update', { key: 'b', data: { mana: 3 } });
		}
		return 10;
	}, 1);
	const update = hp => send('update', { key: 'a', data: { hp } }).data;
	expect(update(10)).toEqual({ hp: 10 });
	recurse = true;
	expect(update(11)).toEqual({ hp: 11 });
	expect(update(12)).toEqual({ hp: 12 });
});

it('stamps an array acknowledgement after a nested acknowledgement changes its header base', () => {
	const send = channel();
	const ack = (id, state) => send('ack', { id, t: id * 10, state });
	ack(1, []);
	const state = [];
	Object.defineProperty(state, 0, { get() { ack(30, [42]); return 7; } });
	expect(ack(2, state)).toEqual({ id: 2, t: 20, state: [7] });
	expect(ack(3, [8])).toEqual({ id: 3, t: 30, state: [8] });
});
