import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '../src/client.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';

// Control event arrival independently of close() so late callbacks exercise the
// real client's ownership checks. The built-runtime suite covers actual I/O.
class ControlledSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	static instances = [];
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.sent = [];
		ControlledSocket.instances.push(this);
	}
	send(value) {
		if (this.readyState !== 1) throw new Error('send on a non-open socket');
		this.sent.push(value);
	}
	close() { this.readyState = 2; }
	open() { this.readyState = 1; this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' }); }
	closed(code = 1000, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
	receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
	frames() { return this.sent.map(value => typeof value === 'string' ? JSON.parse(value) : value); }
}

const original = { WebSocket: globalThis.WebSocket, window: globalThis.window,
	document: globalThis.document, fetch: globalThis.fetch };
let connection;
let handlers;
let statuses;
let failures;
const sockets = () => ControlledSocket.instances;
const latest = () => sockets().at(-1);
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function connect(options = {}) {
	connection = client.connect({ url: 'ws://localhost/ws', reconnectInterval: 1000, ...options });
	statuses = []; failures = [];
	connection.status.subscribe(value => statuses.push(value));
	connection.failure.subscribe(value => failures.push(value));
	return connection;
}
function event(name) { for (const fn of [...(handlers.get(name) || [])]) fn(); }

beforeEach(() => {
	vi.useFakeTimers();
	setRuntimeEnv({ rng: { float: () => 0.5 } });
	ControlledSocket.instances = [];
	globalThis.WebSocket = ControlledSocket;
	handlers = new Map();
	const events = {
		addEventListener(name, fn) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(fn); },
		removeEventListener(name, fn) { handlers.get(name)?.delete(fn); }
	};
	globalThis.window = { ...events, location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' } };
	globalThis.document = { ...events, hidden: false };
});
afterEach(() => {
	connection?.close(); connection = undefined;
	resetRuntimeEnv(); vi.useRealTimers(); vi.restoreAllMocks();
	Object.assign(globalThis, original);
});

describe('per-socket requests and queued messages', () => {
	it('dispatches the handler installed when the request arrived', async () => {
		connect(); latest().open();
		connection.onRequest(() => 'original');
		latest().receive({ type: 'request', event: 'query', ref: 0 });
		connection.onRequest(() => 'later');
		await flush();
		expect(latest().frames().at(-1)).toEqual({ type: 'reply', ref: 0, data: 'original' });
	});

	it('drops a reply if serialization replaces the socket', async () => {
		connect();
		const old = latest(); old.open();
		connection.onRequest(() => ({ toJSON() {
			connection.simulateOffline(); connection.resumeOnline(); latest().open();
			return 'stale';
		} }));
		old.receive({ type: 'request', event: 'query', ref: 1 });
		await flush();
		expect(latest()).not.toBe(old);
		expect([...old.frames(), ...latest().frames()].filter(frame => frame.type === 'reply')).toEqual([]);
	});

	it('drops a reply if flushing a pending unsubscribe replaces its socket', async () => {
		connect();
		const old = latest(); old.open();
		old.receive({ type: 'hello-ok', t: 1, unsubscribeBatch: true });
		const stop = connection.on('room').subscribe(() => {});
		await flush();
		const send = old.send.bind(old);
		old.send = value => {
			send(value);
			if (JSON.parse(value).type === 'unsubscribe') {
				connection.simulateOffline(); connection.resumeOnline(); latest().open();
			}
		};
		connection.onRequest(() => { queueMicrotask(stop); return 'result'; });
		old.receive({ type: 'request', event: 'query', ref: 1 });
		await flush();
		expect(latest()).not.toBe(old);
		expect([...old.frames(), ...latest().frames()].filter(frame => frame.type === 'reply')).toEqual([]);
	});

	it.each(['returns false', 'throws'])('preserves queue order when a disconnecting socket %s', async mode => {
		connect();
		const old = latest(), send = old.send.bind(old);
		old.send = value => {
			if (value !== '"retry"') return send(value);
			old.closed(1006);
			connection.sendQueued('last');
			if (mode === 'throws') throw Error('disconnected');
			return false;
		};
		connection.sendQueued('first');
		connection.sendQueued('retry');
		connection.sendQueued('tail');
		connection.status.subscribe(status => {
			if (status === 'open' && latest() === old) connection.sendQueued('on-open');
		});
		old.open();
		expect(old.frames().slice(1)).toEqual(['first']);
		await vi.advanceTimersByTimeAsync(1000);
		latest().open();
		expect(latest().frames().slice(1)).toEqual(['retry', 'tail', 'on-open', 'last']);
	});

	it('restores a refused direct write only if the socket disconnected', async () => {
		connect();
		const old = latest(); old.open();
		old.send = () => false;
		connection.sendQueued('refused while open');
		old.send = () => { throw Error('bad input'); };
		expect(() => connection.sendQueued('invalid')).toThrow('bad input');
		old.send = () => { old.closed(1006); return false; };
		connection.sendQueued('retry');
		connection.sendQueued('tail');
		await vi.advanceTimersByTimeAsync(1000);
		latest().open();
		expect(latest().frames().slice(1)).toEqual(['retry', 'tail']);
	});

	it('keeps the oldest-drop policy when a transient send failure fills the queue', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		connect(); const old = latest(); old.open();
		old.send = () => {
			old.closed(1006);
			for (let i = 0; i < 1000; i++) connection.sendQueued(i);
			return false;
		};
		connection.sendQueued('oldest');
		await vi.advanceTimersByTimeAsync(1000);
		latest().open();
		expect(warn).toHaveBeenCalledOnce();
		expect(latest().frames().slice(1)).toEqual(Array.from({ length: 1000 }, (_, i) => i));
	});
});

describe('browser wake reconnects', () => {
	it.each(['online', 'visibilitychange', 'resume', 'pageshow'])('spreads %s once without spending another retry', async cause => {
		connect({ wakeJitterMs: 400, maxReconnectAttempts: 1 });
		latest().closed(1006);
		if (cause === 'resume') event('freeze');
		if (cause === 'pageshow') event('pagehide');
		event(cause);
		await vi.advanceTimersByTimeAsync(100);
		event('online'); event('visibilitychange'); event('resume');
		await vi.advanceTimersByTimeAsync(99);
		expect(sockets()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sockets()).toHaveLength(2);
		latest().closed(1006);
		event('freeze'); event('resume'); event('online');
		await vi.advanceTimersByTimeAsync(2000);
		expect(sockets()).toHaveLength(2);
		expect(failures.at(-1)?.class).toBe('EXHAUSTED');
	});

	it('samples the runtime random source and caps the wake window at 500 ms', async () => {
		setRuntimeEnv({ rng: { float: () => 0.25 } });
		connect({ wakeJitterMs: 1000 });
		latest().closed(1006);
		event('online');
		await vi.advanceTimersByTimeAsync(124);
		expect(sockets()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sockets()).toHaveLength(2);
	});

	it('closes on freeze, restores once and detaches both listeners on close', async () => {
		connect(); const old = latest(); old.open();
		event('freeze'); event('pagehide'); event('online');
		expect(old.readyState).toBe(ControlledSocket.CLOSING);
		expect(statuses.at(-1)).toBe('disconnected');
		old.closed(1000);
		await vi.advanceTimersByTimeAsync(5000);
		expect(sockets()).toHaveLength(1);
		event('resume'); event('pageshow');
		expect(sockets()).toHaveLength(2);
		latest().open();
		connection.close();
		expect(handlers.get('freeze')?.size).toBe(0);
		expect(handlers.get('resume')?.size).toBe(0);
	});

	it('cancels the delayed wake during a hold or permanent close', async () => {
		connect({ wakeJitterMs: 500, maxReconnectAttempts: 1 });
		latest().open(); event('offline'); event('online');
		event('freeze');
		await vi.advanceTimersByTimeAsync(500);
		expect(sockets()).toHaveLength(1);
		event('resume');
		await vi.advanceTimersByTimeAsync(249);
		expect(sockets()).toHaveLength(1);
		connection.close();
		await vi.advanceTimersByTimeAsync(1000);
		expect(sockets()).toHaveLength(1);
	});

	it('never reuses a single-use URL after freezing with retries disabled', () => {
		connect({ wakeJitterMs: 100, maxReconnectAttempts: 0 });
		latest().open();
		event('freeze'); event('resume');
		expect(sockets()).toHaveLength(1);
		expect(failures.at(-1)?.class).toBe('EXHAUSTED');
	});

	it.each(['before', 'after'])('waits for the reason when the server hung up %s the first frame', when => {
		for (const [code, cls] of [[4401, 'TERMINAL'], [1006, 'EXHAUSTED']]) {
			connect({ maxReconnectAttempts: 0 });
			const socket = latest();
			if (when === 'after') socket.open();
			// The close frame is in, the close event is not.
			socket.readyState = ControlledSocket.CLOSING;
			event('online'); event('visibilitychange');
			expect(statuses.at(-1)).not.toBe('failed');

			socket.closed(code, 'why');
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: cls, code, reason: 'why' });
			connection.close();
		}
	});

	it.each([['pagehide', 'pageshow'], ['freeze', 'resume']])('charges a %s restore only when the page was suspended while disconnected', async (hide, show) => {
		connect({ maxReconnectAttempts: 1 });
		latest().open();

		// A healthy suspension spends nothing: its restore can fail and still retry once.
		event(hide); event(show);
		expect(sockets()).toHaveLength(2);
		latest().closed(1006);
		expect(statuses.at(-1)).toBe('disconnected');
		await vi.advanceTimersByTimeAsync(1000);
		expect(sockets()).toHaveLength(3);
		latest().open();

		// Suspended while the dropped socket is still closing: the restore is retry 1 of 1.
		event('offline');
		expect(latest().readyState).toBe(ControlledSocket.CLOSING);
		event(hide); event(show);
		expect(sockets()).toHaveLength(4);
		latest().closed(1006);
		expect(statuses.at(-1)).toBe('failed');
		expect(failures.at(-1)?.class).toBe('EXHAUSTED');
	});

	it.each([0, 1])('spends no retry on a wake event from a status subscriber while it reconnects (%i left)', async budget => {
		connect({ maxReconnectAttempts: budget });
		latest().open();
		connection.simulateOffline();
		let fired = false;
		const stop = connection.status.subscribe(status => {
			if (status !== 'connecting' || fired) return;
			fired = true;
			event('online'); event('visibilitychange');
		});
		connection.resumeOnline();
		stop();
		expect(fired).toBe(true);
		expect(sockets()).toHaveLength(2);
		expect(statuses.at(-1)).toBe('connecting');
		latest().closed(1006);
		await vi.advanceTimersByTimeAsync(1000);
		expect(sockets()).toHaveLength(2 + budget);
	});

	it('does not retry a refused preflight when the page wakes', async () => {
		globalThis.fetch = vi.fn(async () => ({ ok: false, status: 401 }));
		connect({ auth: true, wakeJitterMs: 400 });
		await flush();
		event('freeze'); event('resume'); event('online');
		await vi.advanceTimersByTimeAsync(5000);
		expect(globalThis.fetch).toHaveBeenCalledOnce();
		expect(statuses.at(-1)).toBe('failed');
		expect(failures.at(-1)).toMatchObject({ kind: 'auth-preflight', class: 'AUTH', status: 401 });
		expect(sockets()).toHaveLength(0);
	});
});

describe('client disconnect admission', () => {
	it.each(['offline', 'silence', 'activity-gap', 'hide-gap', 'show-gap'])('reports %s self-close before the closing handshake ends', async cause => {
		let wall = 1000000, mono = 1000000;
		setRuntimeEnv({ clock: { now: () => wall, monotonic: () => mono }, rng: { float: () => 0.5 } });
		connect(); const old = latest(); old.open();
		if (cause === 'offline') event('offline');
		else if (cause === 'silence') {
			for (let i = 0; i < 6; i++) { wall += 30000; mono += 30000; await vi.advanceTimersByTimeAsync(30000); }
		} else {
			if (cause === 'show-gap') { globalThis.document.hidden = true; event('visibilitychange'); }
			wall += 120000;
			if (cause === 'activity-gap') await vi.advanceTimersByTimeAsync(30000);
			else { globalThis.document.hidden = cause === 'hide-gap'; event('visibilitychange'); }
		}
		expect(old.readyState).toBe(ControlledSocket.CLOSING);
		expect(statuses.at(-1)).toBe('disconnected');
		expect(connection.send({ command: 'dropped' })).toBe(false);
		event('online');
		expect(sockets()).toHaveLength(2);
		expect(statuses.slice(-2)).toEqual(['disconnected', 'connecting']);
		old.closed(); latest().open();
		expect(statuses.at(-1)).toBe(globalThis.document.hidden ? 'suspended' : 'open');
	});

	it('keeps a replacement socket subscription retry after the old close arrives', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		connect(); connection.subscribe('room'); const old = latest(); old.open();
		event('offline'); event('online'); const next = latest(); next.open();
		next.receive({ type: 'subscribe-denied', topic: 'room', reason: 'RATE_LIMITED' });
		const before = next.frames().filter(frame => frame.type === 'subscribe-batch').length;
		old.closed(4401);
		await vi.advanceTimersByTimeAsync(500);
		expect(next.frames().filter(frame => frame.type === 'subscribe-batch')).toHaveLength(before + 1);
		expect(statuses.at(-1)).toBe('open');
	});

	it('honors a permanent close from a replacement-status subscriber', () => {
		connect(); latest().open();
		connection.status.subscribe(status => { if (status === 'disconnected') connection.close(); });
		event('offline'); event('online');
		expect(sockets()).toHaveLength(1);
		expect(statuses.at(-1)).toBe('failed');
	});
});
