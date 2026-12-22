import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import * as client from '../src/client.js';
import { onReplay } from '../src/plugins/replay/client.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
	const until = Date.now() + 5000;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error('replay client deadline');
		await pause(5);
	}
}

describe('replay truncation through the actual client socket', () => {
	let server, connection, peer;
	let requests, unsubscribers, frames, peers;
	beforeEach(async () => {
		requests = []; frames = []; peers = [];
		unsubscribers = [];
		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise(resolve => server.once('listening', resolve));
		server.on('connection', socket => {
			peer = socket; peers.push(socket);
			socket.on('message', bytes => {
				const frame = JSON.parse(bytes.toString());
				frames.push(frame);
				if (frame.type === 'replay') requests.push(frame);
			});
		});
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
	});
	afterEach(async () => {
		for (const unsubscribe of unsubscribers) unsubscribe();
		vi.restoreAllMocks(); vi.unstubAllGlobals();
		connection?.close();
		for (const socket of server.clients) socket.terminate();
		await new Promise(resolve => server.close(resolve));
	});
	function send(event, data) {
		peer.send(JSON.stringify({ topic: '__replay:chat', event, data }));
	}

	it('reissues an unanswered replay after explicit replacement and rejects the old request id', async () => {
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		const replayAt = frames.findIndex(frame => frame.type === 'replay');
		expect(frames.slice(0, replayAt).some(frame => frame.type === 'hello')).toBe(true);
		expect(frames.slice(0, replayAt).some(frame => frame.type === 'subscribe' || frame.type === 'subscribe-batch')).toBe(true);
		const oldId = requests[0].reqId;
		send('msg', { reqId: oldId, seq: 2, event: 'put', data: 'first replay' });
		await waitFor(() => events.length === 1);
		connection.close();
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port });
		await waitFor(() => requests.length === 2);
		const nextId = requests[1].reqId;
		expect(nextId).not.toBe(oldId);
		// The first replay never ended, so nothing says whether its gap is covered.
		expect(requests[1].since).toBe(1);
		send('msg', { reqId: oldId, event: 'put', data: 'stale' });
		send('end', { reqId: oldId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'too soon' }));
		send('msg', { reqId: nextId, event: 'put', data: 'replayed' });
		send('end', { reqId: nextId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'live' }));
		await waitFor(() => events.some(event => event.data === 'live'));
		expect(events.map(event => event.data)).toEqual(['first replay', 'replayed', 'live']);
	});

	it('keeps a restarted subscription active when a truncation handler replaces it synchronously', async () => {
		const replay = onReplay('chat', { since: 1 });
		const events = [];
		let stop = replay.subscribe(value => {
			if (value?.event === 'truncated') {
				stop();
				stop = replay.subscribe(next => { if (next) events.push(next); });
			}
		});
		unsubscribers.push(() => stop());
		await waitFor(() => requests.length === 1);
		send('end', { reqId: requests[0].reqId, truncated: true });
		await waitFor(() => requests.length === 2);
		send('msg', { reqId: requests[0].reqId, event: 'put', data: 'old request' });
		send('msg', { reqId: requests[1].reqId, event: 'put', data: 'new request' });
		send('end', { reqId: requests[1].reqId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'live' }));
		await waitFor(() => events.some(event => event.data === 'live'));
		expect(events.map(event => event.data)).toEqual(['new request', 'live']);
	});

	it('does not reopen a closed connection when a replay store is constructed', async () => {
		await client.ready();
		connection.close();
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await pause(50);
		await expect(client.ready()).rejects.toThrow();
		expect(requests).toEqual([]);
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port });
		await waitFor(() => requests.length === 1);
		send('end', { reqId: requests[0].reqId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'live' }));
		await waitFor(() => events.some(event => event.data === 'live'));
	});
	it('cancels a scheduled replay when close runs before its send microtask', async () => {
		await client.ready();
		vi.stubGlobal('window', { location: { protocol: 'http:', host: '127.0.0.1:' + server.address().port } });
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(() => {}));
		connection.close();
		await pause(50);
		expect(peers).toHaveLength(1);
		expect(requests).toEqual([]);
		await expect(client.ready()).rejects.toThrow();
	});
	it('ignores a cached truncation from before its request was sent', async () => {
		const prior = [];
		unsubscribers.push(client.on('__replay:chat').subscribe(value => { if (value) prior.push(value); }));
		await client.ready();
		send('truncated', null);
		await waitFor(() => prior.length === 1);
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		send('end', { reqId: requests[0].reqId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'live' }));
		await waitFor(() => events.some(event => event.data === 'live'));
		expect(events).toEqual([{ topic: 'chat', event: 'put', data: 'live' }]);
	});

	it('ignores truncation and replay frames after the connection refuses the send', async () => {
		await client.ready();
		const refused = vi.spyOn(connection, 'send').mockReturnValue(false);
		const events = [], observed = [];
		unsubscribers.push(client.on('__replay:chat').subscribe(value => { if (value) observed.push(value); }));
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => refused.mock.calls.length === 1);
		expect(refused).toHaveBeenCalledOnce();
		send('truncated', null); send('end', null);
		await waitFor(() => observed.length === 2);
		expect(requests).toEqual([]);
		expect(events).toEqual([]);
	});
	it('reports a matching rehydrate as a terminal reload and keeps live delivery', async () => {
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1, epoch: 10 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		const { reqId } = requests[0];
		send('rehydrate', { reqId: 'other', epoch: 11 });
		send('msg', { reqId, event: 'put', data: 5 });
		send('rehydrate', { reqId, epoch: 11 });
		send('msg', { reqId, event: 'put', data: 7 });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 6 }));
		await waitFor(() => events.some(event => event.data === 6));
		expect(events.map(e => e.data)).toEqual([5, null, 6]);
		expect(events[1].event).toBe('truncated');
	});

	for (const form of ['standalone', 'inline', 'both']) {
		it('reports ' + form + ' truncation once, then delivers replay and live messages', async () => {
			const events = [];
			unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
			await waitFor(() => requests.length === 1);
			const { reqId } = requests[0];
			if (form !== 'inline') {
				send('truncated', null);
				send('truncated', null);
			}
			send('msg', { reqId, event: 'put', data: 5 });
			send('end', form === 'standalone' ? { reqId } : { reqId, truncated: true });
			send('truncated', null);
			peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 6 }));
			await waitFor(() => events.some(event => event.data === 6));
			expect(events.filter(event => event.event === 'truncated')).toEqual([{ topic: 'chat', event: 'truncated', data: null }]);
			expect(events.filter(event => event.event === 'put').map(event => event.data)).toEqual([5, 6]);
		});
	}
	it('keeps independent requests correlated while sharing standalone truncation', async () => {
		const first = [], second = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) first.push(value); }));
		unsubscribers.push(onReplay('chat', { since: 2 }).subscribe(value => { if (value) second.push(value); }));
		await waitFor(() => requests.length === 2);
		send('end', { reqId: requests[0].reqId, truncated: true });
		send('truncated', null);
		send('msg', { reqId: requests[1].reqId, event: 'put', data: 3 });
		send('end', { reqId: requests[1].reqId, truncated: true });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 4 }));
		await waitFor(() => second.some(event => event.data === 4));
		expect(first).toEqual([{ topic: 'chat', event: 'truncated', data: null }, { topic: 'chat', event: 'put', data: 4 }]);
		expect(second).toEqual([{ topic: 'chat', event: 'truncated', data: null }, { topic: 'chat', event: 'put', data: 3 }, { topic: 'chat', event: 'put', data: 4 }]);
	});

	it('surfaces denied and reissues once if subscribed lands afterward on the same connection', async () => {
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		const firstId = requests[0].reqId;
		send('denied', { code: 'FORBIDDEN', reqId: firstId });
		await waitFor(() => events.some(event => event.event === 'denied'));
		expect(events).toEqual([{ topic: 'chat', event: 'denied', data: { code: 'FORBIDDEN' } }]);
		// Still fail-closed before replay finishes: live frames stay dropped.
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'early-live' }));
		await pause(30);
		expect(events).toEqual([{ topic: 'chat', event: 'denied', data: { code: 'FORBIDDEN' } }]);
		// Once subscribed lands (e.g. after a delayed or rate-limited retry), onReplay reissues once.
		peer.send(JSON.stringify({ type: 'subscribed', topic: 'chat', ref: 1 }));
		await waitFor(() => requests.length === 2);
		const secondId = requests[1].reqId;
		expect(secondId).not.toBe(firstId);
		send('msg', { reqId: secondId, seq: 2, event: 'put', data: 'replayed' });
		send('end', { reqId: secondId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'live' }));
		await waitFor(() => events.some(event => event.data === 'live'));
		expect(events).toEqual([
			{ topic: 'chat', event: 'denied', data: { code: 'FORBIDDEN' } },
			{ topic: 'chat', event: 'put', data: 'replayed' },
			{ topic: 'chat', event: 'put', data: 'live' }
		]);
	});

	it('requests replay again only after an opted-in subscription retry succeeds', async () => {
		await client.ready();
		connection.close();
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, retryDenied: ['INTERNAL_ERROR'] });
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		const subscriptions = () => frames.filter(f => f.type === 'subscribe' || f.type === 'subscribe-batch');
		peer.send(JSON.stringify({ type: 'subscribe-denied', topic: 'chat', ref: subscriptions()[0].ref, reason: 'INTERNAL_ERROR' }));
		send('denied', { code: 'FORBIDDEN', reqId: requests[0].reqId });
		await waitFor(() => subscriptions().length === 2);
		expect(requests).toHaveLength(1);
		peer.send(JSON.stringify({ type: 'subscribed', topic: 'chat', ref: subscriptions()[1].ref }));
		await waitFor(() => requests.length === 2);
		expect(requests[1].reqId).not.toBe(requests[0].reqId);
		send('end', { reqId: requests[1].reqId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'live' }));
		await waitFor(() => events.some(event => event.data === 'live'));
		expect(events.map(e => e.event)).toEqual(['denied', 'put']);
	});

	it('stays fail-closed and does not retry when subscribe-denied is permanent', async () => {
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		peer.send(JSON.stringify({ type: 'subscribe-denied', topic: 'chat', ref: 1, reason: 'FORBIDDEN' }));
		send('denied', { code: 'FORBIDDEN', reqId: requests[0].reqId });
		await waitFor(() => events.some(event => event.event === 'denied'));
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'leaked-live' }));
		await pause(50);
		expect(requests).toHaveLength(1);
		expect(events).toEqual([{ topic: 'chat', event: 'denied', data: { code: 'FORBIDDEN' } }]);
	});

	it.each(['permanent denied', 'end'])('does not resend replay on open -> suspended -> open visibility transitions after %s', async outcome => {
		const listeners = new Map();
		const fakeDocument = {
			hidden: false,
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) {
				listeners.get(type)?.delete(fn);
			}
		};
		await client.ready();
		connection.close();
		vi.stubGlobal('document', fakeDocument);
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
		const events = [];
		const statuses = [];
		unsubscribers.push(client.status.subscribe(v => statuses.push(v)));
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		const { reqId } = requests[0];
		if (outcome === 'end') send('end', { reqId, truncated: true });
		else {
			peer.send(JSON.stringify({ type: 'subscribe-denied', topic: 'chat', ref: 1, reason: 'FORBIDDEN' }));
			send('denied', { code: 'FORBIDDEN', reqId });
		}
		await waitFor(() => events.length === 1);

		fakeDocument.hidden = true;
		for (const fn of listeners.get('visibilitychange') || []) fn();
		await waitFor(() => statuses[statuses.length - 1] === 'suspended');

		fakeDocument.hidden = false;
		for (const fn of listeners.get('visibilitychange') || []) fn();
		await waitFor(() => statuses[statuses.length - 1] === 'open');

		await pause(50);
		expect(requests).toHaveLength(1);
		expect(events).toHaveLength(1);
	});

	it('retries once when subscribed arrives while an early replay is in flight and that replay answers denied', async () => {
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		const firstId = requests[0].reqId;

		// subscribed lands while the first replay request is still in flight.
		peer.send(JSON.stringify({ type: 'subscribed', topic: 'chat', ref: 1 }));
		await pause(25);
		// The early replay then answers denied: onReplay must trigger its single retry instead of wedging.
		send('denied', { code: 'FORBIDDEN', reqId: firstId });
		await waitFor(() => requests.length === 2);
		const secondId = requests[1].reqId;
		expect(secondId).not.toBe(firstId);

		send('msg', { reqId: secondId, seq: 2, event: 'put', data: 'replayed' });
		send('end', { reqId: secondId });
		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'live' }));
		await waitFor(() => events.some(event => event.data === 'live'));
		expect(events).toEqual([
			{ topic: 'chat', event: 'denied', data: { code: 'FORBIDDEN' } },
			{ topic: 'chat', event: 'put', data: 'replayed' },
			{ topic: 'chat', event: 'put', data: 'live' }
		]);
	});

	it('caps retry at one when subscribed landed mid-flight and the retried replay also answers denied', async () => {
		const events = [];
		unsubscribers.push(onReplay('chat', { since: 1 }).subscribe(value => { if (value) events.push(value); }));
		await waitFor(() => requests.length === 1);
		const firstId = requests[0].reqId;

		peer.send(JSON.stringify({ type: 'subscribed', topic: 'chat', ref: 1 }));
		await pause(25);
		send('denied', { code: 'FORBIDDEN', reqId: firstId });
		await waitFor(() => requests.length === 2);
		const secondId = requests[1].reqId;
		send('denied', { code: 'FORBIDDEN', reqId: secondId });
		await waitFor(() => events.filter(event => event.event === 'denied').length === 2);

		peer.send(JSON.stringify({ topic: 'chat', event: 'put', data: 'blocked-live' }));
		await pause(50);
		expect(requests).toHaveLength(2);
		expect(events).toEqual([
			{ topic: 'chat', event: 'denied', data: { code: 'FORBIDDEN' } },
			{ topic: 'chat', event: 'denied', data: { code: 'FORBIDDEN' } }
		]);
	});
});
