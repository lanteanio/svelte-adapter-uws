import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import * as client from '../src/client.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
	const until = Date.now() + 5000;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error('recovery window deadline');
		await pause(5);
	}
}

describe('unanswered recovery offsets on the actual client socket', () => {
	let server, connection, peers, requests, frames, events, unsubscribe, warnings;
	beforeEach(async () => {
		peers = []; requests = []; frames = []; events = [];
		warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise(resolve => server.once('listening', resolve));
		server.on('connection', socket => {
			peers.push(socket);
			socket.on('message', bytes => {
				const frame = JSON.parse(bytes.toString());
				frames.push({ socket, frame });
				if (frame.type === 'subscribe' || frame.type === 'subscribe-batch') requests.push({ socket, frame });
			});
		});
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, reconnectInterval: 5, maxReconnectInterval: 5 });
		connection.events.subscribe(value => { if (value) events.push(value); });
		unsubscribe = connection.on('room').subscribe(() => {});
		await waitFor(() => requests.length === 1);
		send(peers[0], { type: 'subscribed', topic: 'room', ref: requests[0].frame.ref, epoch: 7 });
		send(peers[0], { topic: 'room', event: 'put', data: 'initial', seq: 1, epoch: 7 });
		await waitFor(() => events.some(event => event.data === 'initial'));
	});
	afterEach(async () => {
		unsubscribe?.(); connection?.close();
		for (const socket of server.clients) socket.terminate();
		await new Promise(resolve => server.close(resolve));
		warnings.mockRestore();
	});
	function send(socket, frame) { socket.send(JSON.stringify(frame)); }
	async function reconnect() {
		const count = peers.length;
		peers.at(-1).terminate();
		await waitFor(() => peers.length === count + 1 && requests.some(value => value.socket === peers.at(-1)));
		return requests.find(value => value.socket === peers.at(-1));
	}
	async function barrier(socket, label) {
		send(socket, { topic: 'probe', event: 'barrier', data: label });
		await waitFor(() => events.some(event => event.data === label));
	}
	for (const answer of ['none', 'wrong ref', 'other topic', 'denied', 'accepted']) {
		it('keeps the requested offset until the recovery is answered: ' + answer, async () => {
			const recovering = await reconnect();
			expect(recovering.frame.recover.room).toEqual({ offset: 1, epoch: 7 });
			send(recovering.socket, { type: 'batch', events: [{ topic: 'room', event: 'put', data: 'ahead', seq: 10, epoch: 7 }] });
			if (answer !== 'none') send(recovering.socket, {
				type: answer === 'denied' ? 'subscribe-denied' : 'subscribed',
				topic: answer === 'other topic' ? 'another' : 'room',
				ref: answer === 'wrong ref' ? recovering.frame.ref - 1 : recovering.frame.ref,
				epoch: 7, reason: 'FORBIDDEN'
			});
			await barrier(recovering.socket, 'before drop');
			expect(events.some(event => event.data === 'ahead'), 'live delivery is not blocked').toBe(true);
			const next = await reconnect();
			expect(next.frame.recover.room).toEqual({ offset: answer === 'accepted' ? 10 : 1, epoch: 7 });
		});
	}
	for (const event of ['truncated', 'gap', 'rehydrate']) {
		it('does not reseed an invalidated offset before the ' + event + ' recovery is answered', async () => {
			const recovering = await reconnect();
			send(recovering.socket, { topic: 'room', event: 'put', data: 'ahead', seq: 10, epoch: 7 });
			send(recovering.socket, { topic: '__replay:room', event, data: event === 'rehydrate' ? { epoch: 9 } : null });
			send(recovering.socket, { topic: 'room', event: 'put', data: 'after marker', seq: 11, epoch: event === 'rehydrate' ? 9 : 7 });
			await barrier(recovering.socket, 'invalidated');
			const next = await reconnect();
			expect(next.frame.recover?.room).toBeUndefined();
		});
	}
	it('does not commit speculative progress invalidated immediately before its acknowledgement', async () => {
		const recovering = await reconnect();
		send(recovering.socket, { topic: 'room', event: 'put', data: 'speculative', seq: 10, epoch: 7 });
		send(recovering.socket, { topic: '__replay:room', event: 'truncated', data: null });
		send(recovering.socket, { type: 'subscribed', topic: 'room', ref: recovering.frame.ref, epoch: 7 });
		await barrier(recovering.socket, 'invalidated then acknowledged');
		expect((await reconnect()).frame.recover?.room).toBeUndefined();
	});

	const replayed = (seq, reqId) => ({ topic: '__replay:room', event: 'msg', data: { reqId, seq, event: 'put', data: seq } });
	for (const [name, frames, epoch, expected] of [
		['counts replayed messages once it is answered', [replayed(2), replayed(3)], 7, 3],
		['counts them after an answer without an epoch', [replayed(2), replayed(3)], undefined, 3],
		['counts the highest of replayed and live messages', [replayed(2), { topic: 'room', event: 'put', data: 'live', seq: 9, epoch: 7 }, replayed(3)], 7, 9],
		['does not count messages of a request with a reqId', [replayed(2), replayed(30, 'mine')], 7, 2],
		['drops them when the answer names another epoch', [replayed(2)], 8, undefined],
		['drops them after truncated, also the ones that follow it', [replayed(2), { topic: '__replay:room', event: 'truncated', data: null }, replayed(5), { topic: '__replay:room', event: 'end', data: null }], 7, undefined],
		['drops them when the end says truncated', [replayed(2), { topic: '__replay:room', event: 'end', data: { truncated: true } }], 7, undefined],
		['drops them after denied', [replayed(2), { topic: '__replay:room', event: 'denied', data: { code: 'FORBIDDEN' } }], 7, undefined]
	]) {
		it(name, async () => {
			const recovering = await reconnect();
			for (const frame of frames) send(recovering.socket, frame);
			await barrier(recovering.socket, 'replayed');
			// A connection that breaks before the answer asks from the old offset.
			const again = await reconnect();
			const lost = frames.some(frame => frame.event === 'truncated' || frame.event === 'denied' || frame.data?.truncated);
			expect(again.frame.recover?.room).toEqual(lost ? undefined : { offset: 1, epoch: 7 });
			if (lost) return;
			for (const frame of frames) send(again.socket, frame);
			send(again.socket, { type: 'subscribed', topic: 'room', ref: again.frame.ref, epoch });
			await barrier(again.socket, 'answered');
			expect((await reconnect()).frame.recover?.room).toEqual(expected && { offset: expected, epoch: 7 });
		});
	}

	it('passes a replayed message without data on, with the rest of its batch, and does not count it', async () => {
		const { socket, frame } = await reconnect();
		const empty = [{ topic: '__replay:room', event: 'msg', data: null }, { topic: '__replay:other', event: 'msg' }];
		send(socket, { type: 'batch', events: [replayed(2), ...empty, { topic: 'probe', event: 'put', data: 'same batch' }] });
		send(socket, empty[0]);
		send(socket, { type: 'subscribed', topic: 'room', ref: frame.ref, epoch: 7 });
		await barrier(socket, 'answered');
		expect(events.filter(event => event.topic.startsWith('__replay:')).map(event => event.data?.seq)).toEqual([2, undefined, undefined, undefined]);
		expect(events.some(event => event.data === 'same batch')).toBe(true);
		expect((await reconnect()).frame.recover?.room).toEqual({ offset: 2, epoch: 7 });
	});

	it('leaves no replayed number when a lossy recovery is answered', async () => {
		const recovering = await reconnect();
		for (const frame of [{ topic: '__replay:room', event: 'truncated', data: null }, replayed(5)]) send(recovering.socket, frame);
		send(recovering.socket, { type: 'subscribed', topic: 'room', ref: recovering.frame.ref, epoch: 7 });
		await barrier(recovering.socket, 'answered');
		expect((await reconnect()).frame.recover?.room).toBeUndefined();
	});

	it('clears an unanswered recovery when the next socket subscribes without an offset', async () => {
		const recovering = await reconnect();
		send(recovering.socket, { topic: '__replay:room', event: 'truncated', data: null });
		await barrier(recovering.socket, 'offset dropped');
		const fresh = await reconnect();
		expect(fresh.frame.recover?.room).toBeUndefined();
		send(fresh.socket, { topic: 'room', event: 'put', data: 'fresh sequence', seq: 20, epoch: 7 });
		await barrier(fresh.socket, 'fresh sequence delivered');
		expect((await reconnect()).frame.recover.room).toEqual({ offset: 20, epoch: 7 });
	});

	it('clears an unanswered recovery when its topic is released and subscribed again', async () => {
		const recovering = await reconnect();
		unsubscribe(); unsubscribe = null;
		await waitFor(() => frames.some(value => value.socket === recovering.socket && value.frame.type === 'unsubscribe'));
		unsubscribe = connection.on('room').subscribe(() => {});
		await waitFor(() => requests.filter(value => value.socket === recovering.socket).length === 2);
		send(recovering.socket, { topic: 'room', event: 'put', data: 'new subscription', seq: 30, epoch: 7 });
		await barrier(recovering.socket, 'new subscription delivered');
		expect((await reconnect()).frame.recover.room).toEqual({ offset: 30, epoch: 7 });
	});
	it('resumes committed progress after a matching acknowledgement and subsequent live frames', async () => {
		const recovering = await reconnect();
		send(recovering.socket, { topic: 'room', event: 'put', data: 'ahead', seq: 10, epoch: 7 });
		send(recovering.socket, { type: 'subscribed', topic: 'room', ref: recovering.frame.ref, epoch: 7 });
		send(recovering.socket, { topic: 'room', event: 'put', data: 'committed', seq: 12, epoch: 7 });
		await barrier(recovering.socket, 'settled');
		expect((await reconnect()).frame.recover.room).toEqual({ offset: 12, epoch: 7 });
	});
	it('retries a denied recovery from the saved offset rather than a speculative live frame', async () => {
		const recovering = await reconnect();
		send(recovering.socket, { topic: 'room', event: 'put', data: 'ahead', seq: 10, epoch: 7 });
		send(recovering.socket, { type: 'subscribe-denied', topic: 'room', ref: recovering.frame.ref, reason: 'RATE_LIMITED' });
		await waitFor(() => requests.filter(value => value.socket === recovering.socket).length === 2);
		const retry = requests.filter(value => value.socket === recovering.socket)[1];
		expect(retry.frame.recover.room).toEqual({ offset: 1, epoch: 7 });
		send(recovering.socket, { topic: 'room', event: 'put', data: 'retry ahead', seq: 20, epoch: 7 });
		await barrier(recovering.socket, 'retry pending');
		expect((await reconnect()).frame.recover.room).toEqual({ offset: 1, epoch: 7 });
	});
	for (const replace of [false, true]) {
		it('binds a flow-controlled retry to its actual send and owning socket: replace=' + replace, async () => {
			const recovering = await reconnect();
			send(recovering.socket, { type: 'lease-ok' });
			send(recovering.socket, { type: 'lease', count: 0, ttlMs: 60000 });
			send(recovering.socket, { type: 'subscribe-denied', topic: 'room', ref: recovering.frame.ref, reason: 'RATE_LIMITED' });
			await waitFor(() => frames.some(value => value.socket === recovering.socket && value.frame.type === 'request-n' && value.frame.queued === 1));
			expect(requests.filter(value => value.socket === recovering.socket)).toHaveLength(1);
			send(recovering.socket, { topic: 'room', event: 'put', data: 'while queued', seq: 10, epoch: 7 });
			await barrier(recovering.socket, 'queued progress');
			const active = replace ? await reconnect() : recovering;
			if (replace) {
				expect(active.frame.recover.room).toEqual({ offset: 10, epoch: 7 });
				send(active.socket, { type: 'subscribed', topic: 'room', ref: active.frame.ref, epoch: 7 });
			}
			send(active.socket, { type: 'lease', count: 1, ttlMs: 60000 });
			if (!replace) await waitFor(() => requests.filter(value => value.socket === active.socket).length === 2);
			send(active.socket, { topic: 'room', event: 'put', data: 'after lease', seq: 20, epoch: 7 });
			await barrier(active.socket, 'lease completed');
			expect(requests.filter(value => value.socket === active.socket)).toHaveLength(replace ? 1 : 2);
			if (!replace) expect(requests.filter(value => value.socket === active.socket)[1].frame.recover.room).toEqual({ offset: 1, epoch: 7 });
			expect((await reconnect()).frame.recover.room).toEqual({ offset: replace ? 20 : 1, epoch: 7 });
		});
	}

	for (const resubscribe of [false, true]) {
		it('does not revive a released flow-controlled retry: resubscribe=' + resubscribe, async () => {
			const recovering = await reconnect();
			send(recovering.socket, { type: 'lease-ok' });
			send(recovering.socket, { type: 'lease', count: 0, ttlMs: 60000 });
			send(recovering.socket, { type: 'subscribe-denied', topic: 'room', ref: recovering.frame.ref, reason: 'RATE_LIMITED' });
			await waitFor(() => frames.some(value => value.socket === recovering.socket && value.frame.type === 'request-n' && value.frame.queued === 1));
			unsubscribe(); unsubscribe = null;
			await waitFor(() => frames.some(value => value.socket === recovering.socket && value.frame.type === 'unsubscribe'));
			if (resubscribe) unsubscribe = connection.on('room').subscribe(() => {});
			await pause(0);
			send(recovering.socket, { type: 'lease', count: 8, ttlMs: 60000 });
			await barrier(recovering.socket, 'release settled');
			const sent = requests.filter(value => value.socket === recovering.socket);
			expect(sent).toHaveLength(resubscribe ? 2 : 1);
			if (resubscribe) expect(sent[1].frame.recover).toBeUndefined();
		});
	}

	it('keeps wanted topics when one member of a queued recovery batch is released', async () => {
		const stopOther = connection.on('other').subscribe(() => {});
		try {
			await waitFor(() => requests.length === 2);
			send(peers[0], { type: 'subscribed', topic: 'other', ref: requests[1].frame.ref, epoch: 7 });
			send(peers[0], { topic: 'other', event: 'put', data: 'other initial', seq: 2, epoch: 7 });
			await barrier(peers[0], 'other ready');
			const recovering = await reconnect();
			send(recovering.socket, { type: 'lease-ok' });
			send(recovering.socket, { type: 'lease', count: 0, ttlMs: 60000 });
			for (const topic of ['room', 'other']) send(recovering.socket, { type: 'subscribe-denied', topic, ref: recovering.frame.ref, reason: 'RATE_LIMITED' });
			await waitFor(() => frames.some(value => value.socket === recovering.socket && value.frame.type === 'request-n' && value.frame.queued === 1));
			unsubscribe(); unsubscribe = null;
			send(recovering.socket, { type: 'lease', count: 1, ttlMs: 60000 });
			await waitFor(() => requests.filter(value => value.socket === recovering.socket).length === 2);
			const retry = requests.filter(value => value.socket === recovering.socket)[1].frame;
			expect(retry.topics).toEqual(['other']);
			expect(retry.recover).toEqual({ other: { offset: 2, epoch: 7 } });
			send(recovering.socket, { topic: 'other', event: 'put', data: 'other ahead', seq: 20, epoch: 7 });
			await barrier(recovering.socket, 'partial retry');
			const next = await reconnect();
			expect(next.frame.topics).toEqual(['other']);
			expect(next.frame.recover).toEqual({ other: { offset: 2, epoch: 7 } });
		} finally { stopOther(); }
	});

});
