import { afterEach, expect, it, vi } from 'vitest';
import { connect } from '../src/client.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';
import { WIRE_REVISION } from '../src/runtime/wire.js';
import { createTestServer } from '../src/testing.js';
import { hasUWS } from './helpers/real-runtime.js';

let connection;
const sockets = [];
class Socket {
	constructor() { this.readyState = 1; this.sent = []; sockets.push(this); }
	send(data) { this.sent.push(JSON.parse(data)); }
	close() { this.readyState = 3; this.onclose({ code: 1000 }); }
	deliver(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
	welcome(wireRevision) { this.deliver({ type: 'welcome', sessionId: 's1', wireRevision }); }
}

function start(options = {}) {
	vi.useFakeTimers();
	setRuntimeEnv({ rng: { float: () => 0.5 } });
	vi.stubGlobal('WebSocket', Socket);
	vi.stubGlobal('location', { reload: vi.fn() });
	const storage = new Map();
	vi.stubGlobal('sessionStorage', {
		getItem: key => storage.get(key),
		setItem: (key, value) => storage.set(key, value)
	});
	connection = connect({ url: 'ws://localhost/ws', reconnectInterval: 100, ...options });
	const statuses = [], failures = [], received = [];
	connection.status.subscribe(v => statuses.push(v));
	connection.failure.subscribe(v => failures.push(v));
	connection.on('news').subscribe(v => { if (v) received.push(v.data); });
	return { statuses, failures, received };
}

afterEach(() => {
	connection?.close();
	connection = null;
	sockets.length = 0;
	resetRuntimeEnv();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('keeps subscriptions and sends off an old replica and retries with backoff', async () => {
	const { statuses, failures, received } = start();
	const frame = { topic: 'news', event: 'add', data: 42 };
	expect(connection.send(frame)).toBe(false);
	connection.sendQueued(frame);
	await vi.advanceTimersByTimeAsync(0);
	const first = sockets[0];
	expect(first.sent).toEqual([]);
	expect(statuses.at(-1)).toBe('connecting');
	first.welcome(undefined);
	first.deliver(frame);
	expect(first.readyState).toBe(3);
	expect(statuses.at(-1)).toBe('disconnected');
	expect(failures.at(-1)).toMatchObject({
		kind: 'ws-close', class: 'RETRY',
		wireMismatch: { clientRevision: WIRE_REVISION, serverRevision: null }
	});
	await vi.advanceTimersByTimeAsync(100);
	const second = sockets[1];
	second.welcome(undefined);
	await vi.advanceTimersByTimeAsync(219);
	expect(sockets).toHaveLength(2);
	expect(location.reload).not.toHaveBeenCalled();
	expect(received).toEqual([]);
	expect(first.sent).toEqual([]);
	expect(second.sent).toEqual([]);
	await vi.advanceTimersByTimeAsync(2);
	const current = sockets[2];
	first.welcome(WIRE_REVISION);
	second.deliver(frame);
	expect(statuses.at(-1)).toBe('connecting');
	current.welcome(WIRE_REVISION);
	await vi.advanceTimersByTimeAsync(0);
	expect(statuses.at(-1)).toBe('open');
	expect(failures.at(-1)).toBeNull();
	expect(current.sent[0]).toMatchObject({ type: 'hello', wireRevision: WIRE_REVISION });
	expect(current.sent).toContainEqual(frame);
	expect(current.sent).toContainEqual(expect.objectContaining({ type: 'subscribe-batch', topics: ['news'] }));
	current.deliver(frame);
	expect(received).toEqual([42]);
});

it('retains the revision on the final state when retries are disabled', () => {
	const { statuses, failures } = start({ maxReconnectAttempts: 0 });
	sockets[0].welcome(undefined);
	expect(statuses.at(-1)).toBe('failed');
	expect(failures.at(-1)).toMatchObject({
		class: 'EXHAUSTED', wireMismatch: { clientRevision: WIRE_REVISION, serverRevision: null }
	});
});

it('sends the version before any application open callback can send', () => {
	start();
	connection.status.subscribe(status => { if (status === 'open') connection.send({ type: 'example' }); });
	sockets[0].welcome(WIRE_REVISION);
	expect(sockets[0].sent.slice(0, 2).map(f => f.type)).toEqual(['hello', 'example']);
});

it('reloads a stale tab only once across alternating newer replicas', async () => {
	const { failures } = start();
	sockets[0].welcome(WIRE_REVISION + 1);
	expect(failures.at(-1).wireMismatch.serverRevision).toBe(WIRE_REVISION + 1);
	expect(location.reload).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(100);
	sockets[1].welcome(WIRE_REVISION + 2);
	expect(location.reload).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(221);
	expect(sockets).toHaveLength(3);
});

it('retries without reloading if the tab cannot store the guard', async () => {
	start();
	sessionStorage.setItem = () => { throw new Error('unavailable'); };
	sockets[0].welcome(WIRE_REVISION + 1);
	expect(location.reload).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(100);
	expect(sockets).toHaveLength(2);
});

it('never dispatches data in place of a welcome and times out a silent open transport', async () => {
	const { statuses, received } = start();
	sockets[0].deliver({ topic: 'news', event: 'add', data: 42 });
	expect(received).toEqual([]);
	await vi.advanceTimersByTimeAsync(15100);
	expect(sockets[1].readyState).toBe(3);
	expect(statuses).not.toContain('open');
});

it.runIf(hasUWS).each([
	{ type: 'hello', caps: ['batch', 'seq.epoch:1'] },
	{ type: 'hello', caps: [], wireRevision: WIRE_REVISION + 1 }
])('refuses an incompatible hello before handling the following subscription (%j)', async hello => {
	const subscribe = vi.fn();
	const server = await createTestServer({ handler: { subscribe } });
	try {
		const socket = new WebSocket(server.wsUrl);
		const closed = new Promise(resolve => { socket.onclose = resolve; });
		socket.onopen = () => {
			socket.send(JSON.stringify(hello));
			socket.send(JSON.stringify({ type: 'subscribe', topic: 'news' }));
		};
		expect(await closed).toMatchObject({ code: 1008, reason: 'Incompatible wire revision' });
		expect(subscribe).not.toHaveBeenCalled();
	} finally {
		await server.close();
	}
});
