import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { connect } from '../src/client.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';
import { WIRE_REVISION } from '../src/runtime/utils/wire-revision.js';
import { createTestServer } from '../src/testing.js';
import { CursorDecodeDict, CursorEncodeDict, CursorStreamEncodeDict, CursorTimeEncodeDict, decodeCursor, encodeCursor } from '../src/plugins/cursor/codec.js';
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

it.each(['delayed', 'extra field', 'data event'])('checks the first frame from a real socket (%s)', async kind => {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
	const received = [], sent = [], failures = [];
	let connections = 0;
	server.on('connection', socket => {
		connections++;
		socket.on('message', data => sent.push(JSON.parse(data.toString())));
		const send = () => {
			socket.send(JSON.stringify({
				type: 'welcome', sessionId: 'old',
				...(kind === 'delayed' ? {} : { topic: 'news' }),
				...(kind === 'data event' ? { event: 'add', data: 1 } : {})
			}));
			socket.send(JSON.stringify({ topic: 'news', event: 'add', data: 2 }));
		};
		// An adapter client talks first only after the silent-peer grace period.
		if (kind === 'delayed') socket.once('message', send);
		else send();
	});
	try {
		await once(server, 'listening');
		connection = connect({
			url: 'ws://127.0.0.1:' + server.address().port,
			reconnectInterval: 25, maxReconnectAttempts: 1
		});
		connection.failure.subscribe(failure => failures.push(failure));
		connection.on('news').subscribe(event => { if (event) received.push(event.data); });
		connection.sendQueued({ type: 'queued' });
		if (kind === 'data event') {
			await expect.poll(() => received).toEqual([1, 2]);
			await expect.poll(() => sent.some(frame => frame.type === 'queued')).toBe(true);
			return;
		}
		await expect.poll(() => failures.at(-1)?.class, { timeout: 6000 }).toBe('EXHAUSTED');
		expect(failures.at(-1).wireMismatch).toEqual({ clientRevision: WIRE_REVISION, serverRevision: null });
		expect(received).toEqual([]);
		expect(connections).toBe(2);
		if (kind === 'extra field') expect(sent).toEqual([]);
	} finally {
		connection?.close();
		for (const socket of server.clients) socket.terminate();
		await new Promise(resolve => server.close(resolve));
	}
}, 10000);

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
	expect(sockets[0].sent.slice(0, 3).map(f => f.type)).toEqual(['hello', 'subscribe-batch', 'example']);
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

it('reloads again, at most once a minute, after the tab reached a matching replica', async () => {
	start();
	sockets.at(-1).welcome(WIRE_REVISION + 1);
	expect(location.reload).toHaveBeenCalledOnce();
	// The reload landed on an old replica, which answers until it is replaced.
	await vi.advanceTimersByTimeAsync(100);
	sockets.at(-1).welcome(WIRE_REVISION);
	sockets.at(-1).close();
	await vi.advanceTimersByTimeAsync(100);
	sockets.at(-1).welcome(WIRE_REVISION + 1);
	expect(location.reload).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(60000);
	sockets.at(-1).welcome(WIRE_REVISION + 1);
	expect(location.reload).toHaveBeenCalledTimes(2);
	// A page that still brings back this client never reloads by itself.
	for (let i = 0; i < 12; i++) {
		await vi.advanceTimersByTimeAsync(30000);
		if (sockets.at(-1).readyState === 1) sockets.at(-1).welcome(WIRE_REVISION + 1);
	}
	expect(location.reload).toHaveBeenCalledTimes(2);
});

it('retries without reloading if the tab cannot store the guard', async () => {
	start();
	sessionStorage.setItem = () => { throw new Error('unavailable'); };
	sockets[0].welcome(WIRE_REVISION + 1);
	expect(location.reload).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(100);
	expect(sockets).toHaveLength(2);
});

it.each(['first frame', 'silence'])('opens for a custom server without a welcome (%s)', async cue => {
	const { statuses, received } = start();
	const [socket] = sockets;
	connection.sendQueued({ type: 'queued' });
	socket.onopen();
	expect(statuses.at(-1)).toBe('connecting');
	if (cue === 'silence') await vi.advanceTimersByTimeAsync(1000);
	socket.deliver({ topic: 'news', event: 'add', data: 42 });
	await vi.advanceTimersByTimeAsync(0);
	expect(statuses.at(-1)).toBe('open');
	expect(received).toEqual([42]);
	expect(socket.sent[0].type).toBe('hello');
	expect(socket.sent).toContainEqual({ type: 'queued' });
});

it('drops a connection whose incompatible welcome arrives late, before reading its data', async () => {
	const { statuses, failures, received } = start();
	const [socket] = sockets;
	socket.onopen();
	await vi.advanceTimersByTimeAsync(1000);
	expect(statuses.at(-1)).toBe('open');
	socket.welcome(undefined);
	socket.deliver({ topic: 'news', event: 'add', data: 42 });
	expect(socket.readyState).toBe(3);
	expect(statuses.at(-1)).toBe('disconnected');
	expect(failures.at(-1).wireMismatch).toEqual({ clientRevision: WIRE_REVISION, serverRevision: null });
	expect(received).toEqual([]);
});

it('keeps backoff when consecutive incompatible welcomes arrive after grace', async () => {
	const { failures, received } = start();
	sockets[0].onopen();
	await vi.advanceTimersByTimeAsync(1000);
	sockets[0].welcome(undefined);
	await vi.advanceTimersByTimeAsync(100);
	expect(sockets).toHaveLength(2);
	sockets[1].onopen();
	await vi.advanceTimersByTimeAsync(1000);
	sockets[1].welcome(undefined);
	await vi.advanceTimersByTimeAsync(219);
	expect(sockets).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(2);
	expect(sockets).toHaveLength(3);
	expect(failures.at(-1).wireMismatch).toEqual({ clientRevision: WIRE_REVISION, serverRevision: null });
	expect(received).toEqual([]);
});

it('exhausts the retry budget when each incompatible welcome arrives after grace', async () => {
	const { statuses, failures, received } = start({ maxReconnectAttempts: 1 });
	for (let i = 0; i < 2; i++) {
		sockets[i].onopen();
		await vi.advanceTimersByTimeAsync(1000);
		expect(statuses.at(-1)).toBe('open');
		sockets[i].welcome(undefined);
		await vi.advanceTimersByTimeAsync(100);
	}
	expect(sockets).toHaveLength(2);
	expect(statuses.at(-1)).toBe('failed');
	expect(failures.at(-1)).toMatchObject({
		class: 'EXHAUSTED', wireMismatch: { clientRevision: WIRE_REVISION, serverRevision: null }
	});
	expect(received).toEqual([]);
});

/** A window whose events the test fires. */
function stubWindow() {
	const target = new EventTarget();
	vi.stubGlobal('window', target);
	return type => target.dispatchEvent(new Event(type));
}

it.each([0, 1000])('redials on online %i ms into a pending close before welcome', async delay => {
	const fire = stubWindow();
	const { statuses, received } = start();
	const [first] = sockets;
	connection.sendQueued({ type: 'queued' });
	first.close = () => { first.readyState = 2; };
	first.onopen();
	fire('offline');
	expect(statuses.at(-1)).toBe('disconnected');
	first.welcome(WIRE_REVISION + 1);
	first.deliver({ topic: 'news', event: 'add', data: 99 });
	expect(location.reload).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(delay);
	expect(statuses).not.toContain('open');
	expect(sockets).toHaveLength(1);
	fire('online');
	expect(sockets).toHaveLength(2);
	first.onclose({ code: 1000 });
	sockets[1].welcome(WIRE_REVISION);
	expect(statuses.at(-1)).toBe('open');
	expect(first.sent).toEqual([]);
	expect(received).toEqual([]);
	expect(sockets[1].sent).toContainEqual({ type: 'queued' });
});

it('keeps the handshake timeout when a socket opens while closing', async () => {
	const fire = stubWindow();
	const { failures } = start();
	const [first] = sockets;
	first.readyState = 0;
	first.close = () => { first.readyState = 2; };
	fire('offline');
	first.onopen();
	await vi.advanceTimersByTimeAsync(15000);
	expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: 'RETRY', code: 1006 });
});

it('drops the timer of a closing socket when online finds no retry left', () => {
	const fire = stubWindow();
	const { statuses } = start({ maxReconnectAttempts: 0 });
	const idle = vi.getTimerCount();
	sockets[0].close = () => { sockets[0].readyState = 2; };
	fire('offline');
	fire('online');
	expect(statuses.at(-1)).toBe('failed');
	expect(sockets).toHaveLength(1);
	// The handshake timer was the only one of this socket.
	expect(vi.getTimerCount()).toBe(idle - 1);
});

it('does not redial on online while an open socket waits for welcome', () => {
	const fire = stubWindow();
	const { statuses } = start();
	sockets[0].onopen();
	fire('online');
	expect(sockets).toHaveLength(1);
	expect(statuses.at(-1)).toBe('connecting');
	sockets[0].welcome(WIRE_REVISION);
	expect(statuses.at(-1)).toBe('open');
});

it.each([0, 1100])('redials over a real socket when online fires %i ms into a pending close', async delay => {
	const fire = stubWindow();
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
	const peers = [], sent = [], statuses = [];
	server.on('connection', socket => {
		const number = peers.push(socket);
		socket.on('message', data => sent.push([number, JSON.parse(data.toString()).type]));
		// The first peer reads nothing more, so it never answers the close.
		if (number === 1) socket.once('pong', () => { socket._socket.pause(); fire('offline'); }).ping();
		else socket.send(JSON.stringify({ type: 'welcome', sessionId: 'live', wireRevision: WIRE_REVISION }));
	});
	try {
		await once(server, 'listening');
		connection = connect({ url: 'ws://127.0.0.1:' + server.address().port, reconnectInterval: 30000 });
		connection.status.subscribe(status => statuses.push(status));
		connection.sendQueued({ type: 'queued' });
		await expect.poll(() => statuses.at(-1), { timeout: 3000 }).toBe('disconnected');
		if (delay) await new Promise(resolve => setTimeout(resolve, delay));
		expect(statuses).not.toContain('open');
		fire('online');
		await expect.poll(() => sent, { timeout: 3000 }).toEqual([[2, 'hello'], [2, 'queued']]);
		expect(statuses.at(-1)).toBe('open');
		expect(peers).toHaveLength(2);
	} finally {
		for (const socket of server.clients) socket.terminate();
		await new Promise(resolve => server.close(resolve));
	}
});

it.runIf(hasUWS).each([
	{ type: 'hello', caps: ['batch', 'seq.epoch:1'] },
	{ type: 'hello', caps: ['batch', 'lease', 'presence.protocol:1', 'presence.protocol:2'] },
	{ type: 'hello', caps: ['batch', 'lease', 'wire.ingress:1', 'smooth.protocol:1'] },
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

it.runIf(hasUWS).each([
	{ type: 'hello', caps: ['batch'] },
	{ type: 'hello', caps: ['batch', 'lease', 'game.fanout:1'] },
	{ type: 'hello', caps: ['cursor.protocol:1', 'cursor.protocol:2', 'liveness:1'] },
	{ type: 'hello', caps: ['presence.protocol:1'] },
	null
])('keeps a plain client without a revision connected (%j)', async hello => {
	const server = await createTestServer({ handler: {
		open: (ws, { platform }) => { platform.send(ws, 'hi', 'set', 1); },
		message: (ws, { msg, platform }) => { platform.send(ws, 'echo', 'set', msg); }
	} });
	const socket = new WebSocket(server.wsUrl);
	try {
		const topics = new Map();
		socket.onmessage = ({ data }) => { const frame = JSON.parse(data); topics.set(frame.type ?? frame.topic, frame); };
		await new Promise(resolve => { socket.onopen = resolve; });
		socket.send(JSON.stringify({ type: 'early' }));
		if (hello) socket.send(JSON.stringify(hello));
		socket.send(JSON.stringify({ type: 'subscribe', topic: 'news', ref: 1 }));
		await vi.waitFor(() => expect(topics.has('subscribed')).toBe(true));
		server.platform.publish('news', 'add', 42);
		await vi.waitFor(() => expect(topics.get('news')?.data).toBe(42));
		expect(topics.get('hi').data).toBe(1);
		expect(topics.get('echo').data).toEqual({ type: 'early' });
		expect(socket.readyState).toBe(1);
	} finally {
		socket.close();
		await server.close();
	}
});

// The dedicated cursor socket of 0.6.0-next.99 sends no revision and stays
// connected, so its frames keep the bytes that client reads.
it.each([
	[1, null, ['040161077b226e223a317d', '0101613fc0000040000000', '02020161400000004020000001624040000040800000', '030161']],
	[2, CursorEncodeDict, ['04010161077b226e223a317d', '010101613fc0000040000000', '020201016140000000402000000101624040000040800000', '03010161']],
	[3, CursorTimeEncodeDict, ['0400000161077b226e223a317d', '01f807023fc0000040000000', '021002024000000040200000000101624040000040800000', '0302']],
	[4, CursorStreamEncodeDict, ['0400000161077b226e223a317d', '01f807023ff80000000000004000000000000000', '0210020200010162e097fffcd02801000000000000080200000000000000', '0302']]
])('keeps cursor schema %i readable for an already open cursor worker', (schemaVersion, Dict, bytes) => {
	let t = 1000;
	const state = Dict ? new Dict(() => t += 16) : undefined;
	const reader = new CursorDecodeDict();
	const events = [
		['join', { key: 'a', user: { n: 1 } }],
		['update', { key: 'a', data: { x: 1.5, y: 2 } }],
		['bulk', [{ key: 'a', data: { x: 2, y: 2.5 } }, { key: 'b', data: { x: 3, y: 4 } }]],
		['remove', { key: 'a' }]
	];
	expect(events.map(([event, data]) => Buffer.from(encodeCursor(event, data, state)).toString('hex'))).toEqual(bytes);
	expect(bytes.map(hex => decodeCursor(new Uint8Array(Buffer.from(hex, 'hex')), reader, schemaVersion)))
		.toEqual(events.map(([event, data]) => expect.objectContaining({ event, data })));
});
