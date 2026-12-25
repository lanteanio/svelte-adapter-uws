import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '../src/client.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';
import { hasUWS } from './helpers/real-runtime.js';
import { createTestServer } from '../src/testing.js';

let connection;
afterEach(() => {
	connection?.close();
	connection = null;
	resetRuntimeEnv();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('subscription retry policy', () => {
	let socket;
	class Socket {
		constructor() { this.readyState = 0; this.requests = []; socket = this; }
		open() { this.readyState = 1; this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' }); }
		close(code = 1000) { this.readyState = 3; this.onclose?.({ code, reason: '' }); }
		send(text) {
			const frame = JSON.parse(text);
			if (frame.type === 'subscribe' || frame.type === 'subscribe-batch') this.requests.push(frame);
		}
		receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
		deny(topic, reason = 'INTERNAL_ERROR', ref = this.requests.at(-1).ref) {
			this.receive({ type: 'subscribe-denied', topic, reason, ref });
		}
	}

	beforeEach(() => {
		socket = null;
		vi.useFakeTimers();
		vi.stubGlobal('WebSocket', Socket);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		setRuntimeEnv({ rng: { float: () => 0.5 } });
	});

	async function start(topics, options = { retryDenied: ['INTERNAL_ERROR'] }) {
		connection = client.connect({ url: 'ws://localhost/ws', reconnectInterval: 5, maxReconnectInterval: 5, ...options });
		socket.open();
		for (const topic of topics) connection.subscribe(topic);
		await vi.advanceTimersByTimeAsync(0);
	}

	it('validates before opening or reusing the singleton', async () => {
		const invalid = [null, true, 'INTERNAL_ERROR', {}, [false], Array(1), ['internal_error'],
			['RATE_LIMITED'], ['FORBIDDEN'], ['UNAUTHENTICATED'], ['INVALID_TOPIC'], ['other'],
			['INTERNAL_ERROR', 'FORBIDDEN'], ['INTERNAL_ERROR', 'INTERNAL_ERROR']];
		for (const retryDenied of invalid) {
			expect(() => client.connect({ retryDenied })).toThrow(TypeError);
		}
		expect(socket).toBeNull();
		await start(['chat']);
		expect(() => client.connectCore({ retryDenied: ['FORBIDDEN'] })).toThrow(TypeError);
		expect(client.connect()).toBe(connection);
	});

	it.each([{}, { retryDenied: [] }])('keeps internal errors final without opt-in (%j)', async options => {
		await start(['feed', 'limited'], options);
		socket.deny('feed');
		socket.deny('limited', 'RATE_LIMITED');
		await vi.advanceTimersByTimeAsync(30000);
		expect(socket.requests.slice(1).map(r => r.topics)).toEqual([['limited']]);
	});

	it('requires an explicit opt-in on the connection options', async () => {
		const options = Object.create({ retryDenied: ['INTERNAL_ERROR'] });
		options.url = 'ws://localhost/ws';
		connection = client.connect(options);
		socket.open();
		connection.subscribe('feed');
		await vi.advanceTimersByTimeAsync(0);
		socket.deny('feed');
		await vi.advanceTimersByTimeAsync(30000);
		expect(socket.requests).toHaveLength(1);
	});

	it('snapshots the policy, backs off for three retries and surfaces every denial', async () => {
		const reasons = ['INTERNAL_ERROR'];
		let reads = 0;
		connection = client.connect({ url: 'ws://localhost/ws', get retryDenied() { reads++; return reasons; } });
		reasons[0] = 'FORBIDDEN';
		expect(reads).toBe(1);
		socket.open();
		connection.subscribe('feed');
		await vi.advanceTimersByTimeAsync(0);
		const denials = [];
		const stop = connection.denials.subscribe(value => { if (value) denials.push(value); });
		for (const delay of [375, 750, 1500]) {
			const before = socket.requests.length;
			socket.deny('feed');
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(socket.requests).toHaveLength(before);
			await vi.advanceTimersByTimeAsync(1);
			expect(socket.requests).toHaveLength(before + 1);
		}
		socket.deny('feed');
		await vi.advanceTimersByTimeAsync(60000);
		expect(socket.requests).toHaveLength(4);
		expect(denials).toEqual(socket.requests.map(({ ref }) => ({ topic: 'feed', reason: 'INTERNAL_ERROR', ref })));
		stop();
	});

	it('keeps terminal decisions final across a partial batch and unrelated retries', async () => {
		const final = ['FORBIDDEN', 'UNAUTHENTICATED', 'INVALID_TOPIC', 'BATCH_OVERFLOW', 'app-specific'];
		await start([...final, 'retry', 'later', 'outstanding']);
		const first = socket.requests[0].ref;
		for (const reason of final) socket.deny(reason, reason);
		socket.deny('retry');
		socket.deny('outstanding');
		await vi.advanceTimersByTimeAsync(375);
		expect(socket.requests[1].topics).toEqual(['retry', 'outstanding']);
		socket.deny('retry', 'FORBIDDEN');
		socket.deny('later', 'RATE_LIMITED', first);
		await vi.advanceTimersByTimeAsync(60000);
		expect(socket.requests.slice(2).map(r => r.topics)).toEqual([['later']]);
	});

	it('shares the retry budget when the reason changes and ignores old references', async () => {
		await start(['feed']);
		for (const reason of ['INTERNAL_ERROR', 'RATE_LIMITED', 'INTERNAL_ERROR', 'INTERNAL_ERROR']) {
			socket.deny('feed', reason);
			await vi.advanceTimersByTimeAsync(60000);
		}
		expect(socket.requests).toHaveLength(4);
		connection.unsubscribe('feed');
		connection.subscribe('feed');
		await vi.advanceTimersByTimeAsync(0);
		socket.deny('feed', 'INTERNAL_ERROR', socket.requests[0].ref);
		await vi.advanceTimersByTimeAsync(500);
		expect(socket.requests).toHaveLength(5);
		socket.deny('feed');
		await vi.advanceTimersByTimeAsync(375);
		expect(socket.requests).toHaveLength(6);
	});

	it.each([{}, { retryDenied: [] }])('ignores stale replies while a replacement rate-limit retry is pending (%j)', async options => {
		await start(['feed'], options);
		const first = socket.requests[0].ref;
		connection.unsubscribe('feed');
		connection.subscribe('feed');
		await vi.advanceTimersByTimeAsync(0);
		socket.deny('feed', 'RATE_LIMITED');
		socket.deny('feed', 'FORBIDDEN', first);
		socket.receive({ type: 'subscribed', topic: 'feed', ref: first });
		await vi.advanceTimersByTimeAsync(375);
		expect(socket.requests.slice(2).map(r => r.topics)).toEqual([['feed']]);
	});

	it('reports no refusal of a subscribe that the page released before its answer', async () => {
		await start(['room', 'other'], {});
		const denials = [];
		const stop = connection.denials.subscribe(value => { if (value) denials.push(value); });
		const [{ ref: first }] = socket.requests;
		for (let i = 0; i < 2; i++) {
			connection.unsubscribe('room');
			connection.subscribe('room');
			await vi.advanceTimersByTimeAsync(0);
		}
		const [, { ref: second }, { ref: third }] = socket.requests;
		// The server answers each one when its hook is done, in any order.
		socket.receive({ type: 'subscribed', topic: 'room', ref: third });
		socket.deny('room', 'FORBIDDEN', second);
		socket.deny('room', 'RATE_LIMITED', first);
		await vi.advanceTimersByTimeAsync(60000);
		expect([denials, socket.requests.length, console.warn.mock.calls]).toEqual([[], 3, []]);
		// Everything else is reported: another topic of that frame, a frame of the
		// application's own, and a later refusal of the same topic.
		socket.deny('other', 'FORBIDDEN', first);
		socket.deny('room', 'UNAUTHENTICATED', 'own');
		socket.deny('room', 'FORBIDDEN', first);
		expect(denials.map(({ topic, reason, ref }) => [topic, reason, ref])).toEqual([
			['other', 'FORBIDDEN', first], ['room', 'UNAUTHENTICATED', 'own'], ['room', 'FORBIDDEN', first]
		]);
		stop();
	});

	it('preserves rate-limit retries for legacy replies without a ref by default', async () => {
		await start(['feed'], {});
		socket.receive({ type: 'subscribe-denied', topic: 'feed', reason: 'RATE_LIMITED' });
		await vi.advanceTimersByTimeAsync(375);
		expect(socket.requests.slice(1).map(r => r.topics)).toEqual([['feed']]);
	});

	async function fillLeaseQueue(count) {
		socket.receive({ type: 'lease-ok' });
		socket.receive({ type: 'lease', count: 0, ttlMs: 60000 });
		for (let i = 0; i < count; i++) {
			connection.subscribe('blocked-' + i);
			await Promise.resolve(); // separate frames, not a coalesced batch
		}
		expect(socket.requests).toHaveLength(1);
	}

	it('retries a dropped batch after the lease queue drains without duplicating queued work', async () => {
		await start(['queued', 'dropped', 'stop']);
		await fillLeaseQueue(255);
		socket.deny('queued');
		await vi.advanceTimersByTimeAsync(375);
		socket.deny('dropped');
		socket.deny('stop');
		await vi.advanceTimersByTimeAsync(375);
		connection.unsubscribe('stop');
		socket.receive({ type: 'lease', count: 256, ttlMs: 60000 });
		expect(socket.requests).toHaveLength(257);
		expect(socket.requests.at(-1).topics).toEqual(['queued']);
		socket.receive({ type: 'lease', count: 5, ttlMs: 60000 });
		await vi.advanceTimersByTimeAsync(749);
		expect(socket.requests).toHaveLength(257);
		await vi.advanceTimersByTimeAsync(60000);
		expect(socket.requests.slice(257).map(r => r.topics)).toEqual([['dropped']]);
	});

	it('settles replay listeners once if every retry meets a full lease queue', async () => {
		await start(['feed']);
		const acks = [];
		const stop = connection._onSubscribeAck(ack => acks.push(ack));
		await fillLeaseQueue(256);
		socket.deny('feed');
		await vi.advanceTimersByTimeAsync(60000);
		expect(acks).toEqual([true, false].map(retrying => ({
			type: 'subscribe-denied', topic: 'feed', reason: 'INTERNAL_ERROR', retrying
		})));
		socket.receive({ type: 'lease', count: 257, ttlMs: 60000 });
		expect(socket.requests).toHaveLength(257);
		stop();
	});

	it('cancels retries before the timer and during flow control', async () => {
		await start(['drop', 'accept', 'stop', 'managed', 'ok']);
		socket.receive({ type: 'lease-ok' });
		socket.receive({ type: 'lease', count: 0, ttlMs: 60000 });
		const { topics, ref } = socket.requests[0];
		for (const topic of topics) socket.deny(topic);
		connection.unsubscribe('drop');
		socket.receive({ type: 'subscribed', topic: 'accept', ref });
		await vi.advanceTimersByTimeAsync(500);
		socket.deny('stop', 'FORBIDDEN', ref);
		client.setTopicManaged('managed');
		socket.receive({ type: 'lease', count: 10, ttlMs: 60000 });
		expect(socket.requests.slice(1).map(r => r.topics)).toEqual([['ok']]);
		connection.unsubscribe('managed');
	});

	it('preserves offsets on reconnect and discards retries on socket change or close', async () => {
		await start(['feed']);
		socket.receive({ type: 'subscribed', topic: 'feed', ref: socket.requests[0].ref, epoch: 7 });
		socket.receive({ topic: 'feed', event: 'row', data: 1, seq: 11, epoch: 7 });
		socket.close(1006);
		await vi.advanceTimersByTimeAsync(5);
		socket.open();
		socket.deny('feed');
		await vi.advanceTimersByTimeAsync(375);
		expect(socket.requests[1].recover.feed).toEqual({ offset: 11, epoch: 7 });
		socket.deny('feed');
		socket.close(1006);
		await vi.advanceTimersByTimeAsync(5);
		socket.open();
		await vi.advanceTimersByTimeAsync(1000);
		expect(socket.requests).toHaveLength(1);
		socket.deny('feed');
		connection.close();
		await vi.advanceTimersByTimeAsync(1000);
		expect(socket.requests).toHaveLength(1);
	});
});

it.runIf(hasUWS).each(['subscribe', 'subscribeBatch'])('recovers a temporary %s failure and receives live data', async hook => {
	const topics = hook === 'subscribe' ? ['feed'] : ['feed', 'other'];
	const calls = [];
	const server = await createTestServer({
		handler: {
			async [hook](_ws, input) {
				calls.push(input);
				if (calls.length === 1) throw new Error('temporarily unavailable');
			}
		}
	});
	try {
		connection = client.connect({ url: server.wsUrl, retryDenied: ['INTERNAL_ERROR'] });
		await client.ready();
		const denied = [];
		const received = [];
		const stop = connection.denials.subscribe(d => { if (d) denied.push(d); });
		const release = topics.map(topic => connection.on(topic).subscribe(event => { if (event) received.push(event); }));
		await expect.poll(() => denied.map(d => d.reason), { timeout: 5000 }).toEqual(topics.map(() => 'INTERNAL_ERROR'));
		await expect.poll(() => topics.every(t => server.platform.subscribers(t) === 1), { timeout: 5000 }).toBe(true);
		expect(calls).toEqual([0, 1].map(() => hook === 'subscribe' ? 'feed' : topics));
		for (const topic of topics) server.platform.publish(topic, 'put', 1);
		await expect.poll(() => received.map(e => e.topic)).toEqual(topics);
		for (const off of release) off();
		stop();
	} finally {
		connection?.close();
		await server.close();
	}
});

it.runIf(hasUWS)('is subscribed without a refusal when the page leaves and comes back twice while the hook runs', async () => {
	const gate = Promise.withResolvers();
	let calls = 0;
	const server = await createTestServer({ handler: { async subscribe() { calls++; await gate.promise; } } });
	try {
		connection = client.connect({ url: server.wsUrl });
		await client.ready();
		const denied = [], received = [];
		connection.denials.subscribe(d => { if (d) denied.push(d); });
		for (let visit = 1; visit <= 3; visit++) {
			const leave = connection.on('room').subscribe(event => { if (event) received.push(event.data); });
			await expect.poll(() => calls).toBe(visit);
			if (visit === 3) break;
			leave();
			// Coming back in the same step would keep the first subscribe.
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		gate.resolve();
		await expect.poll(() => server.platform.subscribers('room')).toBe(1);
		server.platform.publish('room', 'put', 'in');
		await expect.poll(() => received).toEqual(['in']);
		expect(denied).toEqual([]);
	} finally {
		connection?.close();
		await server.close();
	}
});
