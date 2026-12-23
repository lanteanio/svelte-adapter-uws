import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as client from '../src/client.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';
import { ATTEMPT_TIMEOUT_MS } from '../src/client-connection.js';

class ControlledSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	static instances = [];
	static throwOnConstruct = null;

	constructor(url) {
		if (ControlledSocket.throwOnConstruct) {
			const err = ControlledSocket.throwOnConstruct;
			ControlledSocket.throwOnConstruct = null;
			throw err;
		}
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
	failUpgrade() { this.readyState = 3; this.onerror?.(); this.onclose?.({ code: 1006, reason: '' }); }
	receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
	frames() { return this.sent.map((value) => (typeof value === 'string' ? JSON.parse(value) : value)); }
}

const original = {
	WebSocket: globalThis.WebSocket,
	window: globalThis.window,
	document: globalThis.document,
	fetch: globalThis.fetch
};

let connection;
let handlers;
let statuses;
let failures;
let revocations;
const sockets = () => ControlledSocket.instances;
const latest = () => sockets().at(-1);
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const fire = (name) => { for (const fn of [...(handlers.get(name) || [])]) fn(); };

function connect(options = {}) {
	connection = client.connect({ reconnectInterval: 1000, maxReconnectInterval: 60000, ...options });
	statuses = [];
	failures = [];
	revocations = [];
	connection.status.subscribe((value) => statuses.push(value));
	connection.failure.subscribe((value) => failures.push(value));
	connection.revoked.subscribe((value) => revocations.push(value));
	return connection;
}

beforeEach(() => {
	vi.useFakeTimers();
	setRuntimeEnv({ rng: { float: () => 0.5 } });
	ControlledSocket.instances = [];
	ControlledSocket.throwOnConstruct = null;
	globalThis.WebSocket = ControlledSocket;
	handlers = new Map();
	const events = {
		addEventListener(name, fn) {
			if (!handlers.has(name)) handlers.set(name, new Set());
			handlers.get(name).add(fn);
		},
		removeEventListener(name, fn) { handlers.get(name)?.delete(fn); }
	};
	globalThis.window = { ...events, location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' } };
	globalThis.document = { ...events, hidden: false };
});

afterEach(() => {
	connection?.close();
	connection = undefined;
	resetRuntimeEnv();
	vi.useRealTimers();
	vi.restoreAllMocks();
	Object.assign(globalThis, original);
});

describe('per-attempt resolveUrl connection provider', () => {
	describe('option validation', () => {
		it('rejects supplying both static url and resolveUrl with a TypeError', () => {
			expect(() => client.connect({
				url: 'wss://example.com/ws',
				resolveUrl: () => 'wss://example.com/ws?t=1'
			})).toThrow(TypeError);
		});

		it('rejects non-function resolveUrl and invalid refreshOnUnauthorized combinations', () => {
			expect(() => client.connect({ resolveUrl: /** @type {any} */ ('wss://example.com/ws') })).toThrow(TypeError);
			expect(() => client.connect({ refreshOnUnauthorized: true })).toThrow(TypeError);
			expect(() => client.connect({
				resolveUrl: () => 'wss://example.com/ws',
				refreshOnUnauthorized: /** @type {any} */ ('yes')
			})).toThrow(TypeError);
		});

		it('accepts explicit undefined url alongside resolveUrl and preserves singleton closed state after throw', async () => {
			const first = client.connect({ url: 'ws://localhost/static' });
			first.close();

			expect(() => client.connect({
				url: 'ws://localhost/static',
				resolveUrl: () => 'ws://localhost/dyn'
			})).toThrow(TypeError);

			// Singleton remains closed so a valid replacement still connects cleanly.
			const second = connect({ url: undefined, resolveUrl: () => 'ws://localhost/ws?ticket=ok1' });
			expect(second).not.toBe(first);
			await flush();
			expect(sockets()).toHaveLength(2);
			expect(latest().url).toBe('ws://localhost/ws?ticket=ok1');
		});

		it('rejects invalid options even when an implicit or explicit singleton already exists', async () => {
			// 1. Implicit singleton (created by status.subscribe in a fresh module instance).
			vi.resetModules();
			const fresh = await import('../src/client.js');
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const seen = [];
			const unsub = fresh.status.subscribe((s) => seen.push(s));
			expect(sockets()).toHaveLength(1);
			const implicitSock = sockets()[0];

			expect(() => fresh.connect(/** @type {any} */ (null))).toThrow(TypeError);
			expect(() => fresh.connect({
				url: 'ws://localhost/a',
				resolveUrl: () => 'ws://localhost/b'
			})).toThrow(TypeError);
			expect(() => fresh.connect({ resolveUrl: /** @type {any} */ ('bad') })).toThrow(TypeError);
			expect(() => fresh.connect({ refreshOnUnauthorized: true })).toThrow(TypeError);
			expect(warn).not.toHaveBeenCalled();
			expect(sockets()).toHaveLength(1);
			implicitSock.open();
			expect(seen.at(-1)).toBe('open');
			unsub();
			fresh.connect().close();

			// 2. Explicit singleton (created by connect({ url })).
			const explicit = connect({ url: 'ws://localhost/explicit' });
			expect(sockets()).toHaveLength(2);
			sockets()[1].open();

			expect(() => client.connect(/** @type {any} */ (null))).toThrow(TypeError);
			expect(() => client.connect({
				url: 'ws://localhost/a',
				resolveUrl: () => 'ws://localhost/b'
			})).toThrow(TypeError);
			expect(() => client.connect({ resolveUrl: /** @type {any} */ ('bad') })).toThrow(TypeError);
			expect(() => client.connect({ refreshOnUnauthorized: true })).toThrow(TypeError);
			expect(client.connect()).toBe(explicit);
			expect(statuses.at(-1)).toBe('open');
		});
	});

	describe('per-attempt minting and context contract', () => {
		it('mints a fresh single-use URL on every connect and reconnect attempt', async () => {
			const seenCtx = [];
			let seq = 0;
			const resolveUrl = vi.fn(async (ctx) => {
				seenCtx.push({
					attempt: ctx.attempt,
					hasSignal: ctx.signal instanceof AbortSignal,
					aborted: ctx.signal.aborted,
					lastCloseCode: ctx.lastCloseCode,
					lastCloseReason: ctx.lastCloseReason
				});
				seq++;
				return seq === 1
					? `wss://app.test/ws?ticket=single-${seq}`
					: { status: 'ok', url: `wss://app.test/ws?ticket=single-${seq}` };
			});

			connect({ resolveUrl });
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(sockets()[0].url).toBe('wss://app.test/ws?ticket=single-1');
			expect(seenCtx[0]).toEqual({
				attempt: 0,
				hasSignal: true,
				aborted: false,
				lastCloseCode: 0,
				lastCloseReason: ''
			});
			sockets()[0].open();
			expect(statuses.at(-1)).toBe('open');

			// Drop with 1012 and wait for reconnect backoff (1000ms at rng 0.5).
			sockets()[0].closed(1012, 'restarting');
			await vi.advanceTimersByTimeAsync(1000);
			await flush();
			expect(sockets()).toHaveLength(2);
			expect(sockets()[1].url).toBe('wss://app.test/ws?ticket=single-2');
			expect(seenCtx[1]).toEqual({
				attempt: 1,
				hasSignal: true,
				aborted: false,
				lastCloseCode: 1012,
				lastCloseReason: 'restarting'
			});

			// Second attempt drops before opening -> attempt increments to 2.
			sockets()[1].closed(1006, '');
			await vi.advanceTimersByTimeAsync(2200);
			await flush();
			expect(sockets()).toHaveLength(3);
			expect(sockets()[2].url).toBe('wss://app.test/ws?ticket=single-3');
			expect(seenCtx[2].attempt).toBe(2);
			expect(seenCtx[2].lastCloseCode).toBe(1006);

			// After opening, attempt and lastClose* reset so a later pause/resume starts clean.
			sockets()[2].open();
			connection.simulateOffline();
			connection.resumeOnline();
			await flush();
			expect(sockets()).toHaveLength(4);
			expect(sockets()[3].url).toBe('wss://app.test/ws?ticket=single-4');
			expect(seenCtx[3]).toEqual({
				attempt: 0,
				hasSignal: true,
				aborted: false,
				lastCloseCode: 0,
				lastCloseReason: ''
			});
		});

		it('preserves topic subscriptions, recovery offsets, and queued messages across reconnects', async () => {
			let n = 0;
			connect({ resolveUrl: async () => `wss://app.test/ws?ticket=sub-${++n}` });
			const received = [];
			const unsub = connection.on('room').subscribe((value) => received.push(value));
			await flush();
			latest().open();
			latest().receive({ type: 'subscribed', topic: 'room', ref: 1, epoch: 9 });
			latest().receive({ topic: 'room', event: 'msg', data: 'a', seq: 4, epoch: 9 });

			latest().closed(1006, 'drop');
			connection.sendQueued({ type: 'ping', id: 1 });
			await vi.advanceTimersByTimeAsync(1000);
			await flush();
			expect(latest().url).toBe('wss://app.test/ws?ticket=sub-2');
			latest().open();

			const frames = latest().frames();
			expect(frames.find((f) => f.type === 'subscribe-batch')).toMatchObject({
				topics: ['room'],
				recover: { room: { offset: 4, epoch: 9 } }
			});
			expect(frames.at(-1)).toEqual({ type: 'ping', id: 1 });
			unsub();
		});

		it('works in non-DOM environments without window and resolves ready() once open', async () => {
			delete globalThis.window;
			delete globalThis.document;
			let finishResolve;
			connect({
				resolveUrl: () => new Promise((resolve) => { finishResolve = resolve; })
			});
			let settled = false;
			const readyPromise = client.ready().then(() => { settled = true; });
			await flush();
			expect(settled).toBe(false);
			expect(sockets()).toHaveLength(0);

			finishResolve('wss://app.test/ws?ticket=native-1');
			await flush();
			expect(sockets()).toHaveLength(1);
			latest().open();
			await readyPromise;
			expect(settled).toBe(true);
		});

		it('composes with auth preflight by running preflight before resolveUrl', async () => {
			const order = [];
			globalThis.fetch = vi.fn(async () => {
				order.push('auth');
				return { ok: true, status: 204 };
			});
			const resolveUrl = vi.fn(async () => {
				order.push('resolveUrl');
				return 'wss://app.test/ws?ticket=after-auth';
			});
			connect({ auth: true, resolveUrl });
			await flush();
			expect(order).toEqual(['auth', 'resolveUrl']);
			expect(latest().url).toBe('wss://app.test/ws?ticket=after-auth');
		});
	});

	describe('typed provider outcomes and fault handling', () => {
		it('handles refetch with bounded delayMs, caps immediate refetches, and respects maxReconnectAttempts', async () => {
			const calls = [];
			const resolveUrl = vi.fn(async (ctx) => {
				calls.push(ctx.attempt);
				return { status: 'refetch', delayMs: 50 };
			});
			connect({ resolveUrl, reconnectInterval: 1000, maxReconnectAttempts: 4 });
			await flush();
			expect(calls).toEqual([0]);
			expect(statuses.at(-1)).toBe('disconnected');
			expect(failures.at(-1)).toMatchObject({
				kind: 'url-provider',
				class: 'RETRY',
				status: 'refetch',
				diagnosticReason: 'url refetch required',
				reason: 'url refetch required'
			});

			// First 3 refetches honor the explicit 50ms delay.
			for (let expected = 1; expected <= 3; expected++) {
				await vi.advanceTimersByTimeAsync(49);
				expect(calls).toHaveLength(expected);
				await vi.advanceTimersByTimeAsync(1);
				await flush();
				expect(calls).toHaveLength(expected + 1);
			}

			// 4th consecutive refetch without an open socket escalates to exponential backoff
			// instead of hot-spinning at 50ms.
			await vi.advanceTimersByTimeAsync(50);
			expect(calls).toHaveLength(4);
			await vi.advanceTimersByTimeAsync(20000);
			await flush();
			expect(calls).toHaveLength(5);
			// Attempt 4 reached maxReconnectAttempts (4) -> exhausted.
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1).class).toBe('EXHAUSTED');
			expect(sockets()).toHaveLength(0);
		});

		it('uses normal exponential backoff for refetch without delayMs and clamps oversized delayMs', async () => {
			let step = 0;
			const resolveUrl = vi.fn(async () => {
				step++;
				if (step === 1) return { status: 'refetch' };
				if (step === 2) return { status: 'refetch', delayMs: 999_999_999 };
				return 'wss://app.test/ws?ticket=recovered';
			});
			connect({ resolveUrl, reconnectInterval: 1000 });
			await flush();
			expect(resolveUrl).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(999);
			expect(resolveUrl).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			await flush();
			expect(resolveUrl).toHaveBeenCalledTimes(2);

			// Clamped to 300_000ms (5 minutes), never parked forever.
			await vi.advanceTimersByTimeAsync(299_999);
			expect(resolveUrl).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			await flush();
			expect(resolveUrl).toHaveBeenCalledTimes(3);
			expect(latest().url).toBe('wss://app.test/ws?ticket=recovered');
		});

		it('handles unavailable with normal backoff or clamped retryAfterMs floor', async () => {
			let step = 0;
			const resolveUrl = vi.fn(async () => {
				step++;
				if (step === 1) return { status: 'unavailable', retryAfterMs: 4000 };
				if (step === 2) return { status: 'unavailable', retryAfterMs: 999_999_999 };
				return { status: 'ok', url: 'wss://app.test/ws?ticket=up' };
			});
			connect({ resolveUrl, reconnectInterval: 1000 });
			await flush();
			expect(failures.at(-1)).toMatchObject({
				kind: 'url-provider',
				class: 'RETRY',
				status: 'unavailable'
			});

			// retryAfterMs (4000) exceeds initial backoff (1000) -> waits 4000ms, and an
			// eighth more at rng 0.5.
			await vi.advanceTimersByTimeAsync(3999);
			expect(resolveUrl).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(501);
			await flush();
			expect(resolveUrl).toHaveBeenCalledTimes(2);

			// Oversized retryAfterMs clamped to 300_000ms.
			await vi.advanceTimersByTimeAsync(299_999);
			expect(resolveUrl).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(37_501);
			await flush();
			expect(resolveUrl).toHaveBeenCalledTimes(3);
			expect(latest().url).toBe('wss://app.test/ws?ticket=up');
		});

		it('stops retries immediately on terminal outcome, rejects ready(), and never revives on wake', async () => {
			const resolveUrl = vi.fn(async () => ({ status: 'terminal', reason: 'session_revoked' }));
			connect({ resolveUrl });
			const readyErr = client.ready().catch((err) => err);
			await flush();

			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)).toEqual({
				kind: 'url-provider',
				class: 'TERMINAL',
				status: 'terminal',
				diagnosticReason: 'session_revoked',
				reason: 'session_revoked'
			});
			expect((await readyErr).message).toMatch(/permanently closed/);
			expect(sockets()).toHaveLength(0);

			// Neither timers nor browser wake events revive a terminal connection.
			await vi.advanceTimersByTimeAsync(600_000);
			fire('online');
			globalThis.document.hidden = false;
			fire('visibilitychange');
			connection.resumeOnline();
			await flush();
			expect(resolveUrl).toHaveBeenCalledTimes(1);
			expect(sockets()).toHaveLength(0);
		});

		it('treats sync throws, async rejections, invalid URLs, malformed results, and WebSocket constructor errors as unavailable', async () => {
			const invalidCases = [
				() => { throw new Error('sync boom'); },
				async () => { throw new Error('async boom'); },
				async () => 'https://app.test/ws?ticket=wrong-scheme',
				async () => 'javascript:alert(1)',
				async () => 'wss://app.test/ws#fragment',
				async () => '',
				async () => ({ status: 'ok', url: 'http://app.test/ws' }),
				async () => ({ status: 'unknown' }),
				async () => null,
				async () => 'wss://app.test/ws?ticket=ctor-throw',
				async () => 'wss://app.test/ws?ticket=final-ok'
			];
			let idx = 0;
			const resolveUrl = vi.fn(() => {
				const fn = invalidCases[idx++];
				if (idx === 10) ControlledSocket.throwOnConstruct = new SyntaxError('blocked');
				return fn();
			});

			connect({ resolveUrl, reconnectInterval: 100, maxReconnectInterval: 100 });
			for (let i = 0; i < invalidCases.length - 1; i++) {
				await flush();
				expect(statuses.at(-1), `case ${i}`).toBe('disconnected');
				expect(failures.at(-1), `case ${i}`).toMatchObject({
					kind: 'url-provider',
					class: 'RETRY',
					status: 'unavailable'
				});
				await vi.advanceTimersByTimeAsync(100);
			}
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=final-ok');
			latest().open();
			expect(statuses.at(-1)).toBe('open');
		});

		it('times out a hung provider after 15s even if it ignores ctx.signal and ignores its late resolution', async () => {
			let hungResolve;
			let firstSignal;
			let count = 0;
			const resolveUrl = vi.fn((ctx) => {
				count++;
				if (count === 1) {
					firstSignal = ctx.signal;
					// Deliberately ignores ctx.signal!
					return new Promise((resolve) => { hungResolve = resolve; });
				}
				return 'wss://app.test/ws?ticket=after-timeout';
			});

			connect({ resolveUrl, reconnectInterval: 500 });
			await flush();
			expect(firstSignal.aborted).toBe(false);
			expect(statuses.at(-1)).toBe('connecting');

			await vi.advanceTimersByTimeAsync(14_999);
			expect(firstSignal.aborted).toBe(false);
			expect(resolveUrl).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(1);
			await flush();
			expect(firstSignal.aborted).toBe(true);
			expect(statuses.at(-1)).toBe('disconnected');
			expect(failures.at(-1)).toMatchObject({
				kind: 'url-provider',
				class: 'RETRY',
				status: 'unavailable',
				diagnosticReason: 'url provider timed out'
			});

			// Late resolution of the timed-out attempt MUST NOT open a socket or mutate state.
			hungResolve('wss://app.test/ws?ticket=stale-late');
			await flush();
			expect(sockets()).toHaveLength(0);
			expect(statuses.at(-1)).toBe('disconnected');

			// Scheduled retry runs cleanly.
			await vi.advanceTimersByTimeAsync(500);
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=after-timeout');
		});
	});

	describe('cancellation and concurrency safety', () => {
		it.each([
			['ok string', () => 'wss://app.test/ws?ticket=late-1'],
			['ok object', () => ({ status: 'ok', url: 'wss://app.test/ws?ticket=late-2' })],
			['refetch', () => ({ status: 'refetch', delayMs: 10 })],
			['unavailable', () => ({ status: 'unavailable', retryAfterMs: 10 })],
			['terminal', () => ({ status: 'terminal', reason: 'late' })],
			['rejection', () => Promise.reject(new Error('late reject'))]
		])('aborts signal on close() and ignores late %s resolution', async (_label, makeValue) => {
			let resolvePending;
			let capturedSignal;
			connect({
				resolveUrl: (ctx) => {
					capturedSignal = ctx.signal;
					return new Promise((resolve) => { resolvePending = resolve; });
				}
			});
			expect(capturedSignal.aborted).toBe(false);

			connection.close();
			expect(capturedSignal.aborted).toBe(true);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)).toBeNull();

			resolvePending(makeValue());
			await flush();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(sockets()).toHaveLength(0);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)).toBeNull();
		});

		it('aborts signal on simulateOffline(), refunds retry budget, ignores late result, and re-resolves on resumeOnline()', async () => {
			const pending = [];
			const resolveUrl = vi.fn((ctx) => new Promise((resolve) => pending.push({ ctx, resolve })));
			connect({ resolveUrl, maxReconnectAttempts: 1, reconnectInterval: 1000 });

			// First attempt returns unavailable -> consumes retry 1 of 1.
			pending[0].resolve({ status: 'unavailable' });
			await flush();
			await vi.advanceTimersByTimeAsync(1000);
			expect(pending).toHaveLength(2);
			expect(pending[1].ctx.attempt).toBe(1);

			// Pause while attempt 2 is pending -> aborts signal and refunds retry.
			connection.simulateOffline();
			expect(pending[1].ctx.signal.aborted).toBe(true);
			expect(statuses.at(-1)).toBe('disconnected');

			// Resume starts attempt 3 with a fresh unaborted signal.
			connection.resumeOnline();
			expect(pending).toHaveLength(3);
			expect(pending[2].ctx.signal.aborted).toBe(false);

			// Late resolution of canceled attempt 2 MUST NOT open a socket or clear attempt 3's timeout.
			pending[1].resolve('wss://app.test/ws?ticket=stale-paused');
			await flush();
			// Concurrent wake events do not double-invoke resolveUrl while attempt 3 is pending.
			fire('online');
			fire('visibilitychange');
			expect(pending).toHaveLength(3);
			expect(sockets()).toHaveLength(0);
			expect(statuses.at(-1)).toBe('connecting');

			// Attempt 3 fails -> retry budget was refunded, so we still get 1 retry!
			pending[2].resolve({ status: 'unavailable' });
			await flush();
			expect(statuses.at(-1)).toBe('disconnected');
			await vi.advanceTimersByTimeAsync(1000);
			expect(pending).toHaveLength(4);
			pending[3].resolve('wss://app.test/ws?ticket=fresh-resumed');
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=fresh-resumed');
		});

		it.each([['pagehide', 'pageshow'], ['freeze', 'resume']])('aborts on %s and ignores late resolution until %s', async (hide, show) => {
			const pending = [];
			connect({
				resolveUrl: (ctx) => new Promise((resolve) => pending.push({ ctx, resolve }))
			});
			expect(pending).toHaveLength(1);

			fire(hide);
			expect(pending[0].ctx.signal.aborted).toBe(true);
			expect(statuses.at(-1)).toBe('disconnected');

			pending[0].resolve('wss://app.test/ws?ticket=bfcache-stale');
			await flush();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(sockets()).toHaveLength(0);

			fire(show);
			expect(pending).toHaveLength(2);
			expect(pending[1].ctx.attempt).toBe(0);
			expect(pending[1].ctx.signal.aborted).toBe(false);

			pending[1].resolve('wss://app.test/ws?ticket=bfcache-fresh');
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=bfcache-fresh');
		});

		it('aborts pending resolveUrl on browser offline and resolves immediately on browser online', async () => {
			const pending = [];
			connect({
				resolveUrl: (ctx) => new Promise((resolve) => pending.push({ ctx, resolve }))
			});
			expect(pending).toHaveLength(1);

			fire('offline');
			expect(pending[0].ctx.signal.aborted).toBe(true);
			expect(statuses.at(-1)).toBe('disconnected');

			pending[0].resolve('wss://app.test/ws?ticket=offline-stale');
			await flush();
			expect(sockets()).toHaveLength(0);

			fire('online');
			expect(pending).toHaveLength(2);
			expect(pending[1].ctx.signal.aborted).toBe(false);
			pending[1].resolve('wss://app.test/ws?ticket=online-fresh');
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=online-fresh');
		});

		it('handles synchronous close() called inside resolveUrl without leaking timers or sockets', async () => {
			let capturedSignal;
			const resolveUrl = vi.fn((ctx) => {
				capturedSignal = ctx.signal;
				if (connection) connection.close();
				return 'wss://app.test/ws?ticket=should-never-open';
			});
			connect({ resolveUrl });
			await flush();
			latest().open();
			// Trigger reconnect where `connection` is already bound and closes synchronously inside resolveUrl.
			latest().closed(1006);
			await vi.advanceTimersByTimeAsync(1000);
			await flush();
			expect(capturedSignal.aborted).toBe(true);
			expect(sockets()).toHaveLength(1);
			expect(statuses.at(-1)).toBe('failed');
		});
	});

	describe('failed browser upgrade and close contract compatibility', () => {
		it.each(['error without close', 'no error or close'])('retires a stuck handshake once after %s', async (mode) => {
			const seen = [];
			const resolveUrl = vi.fn(async (ctx) => {
				seen.push({ code: ctx.lastCloseCode, reason: ctx.lastCloseReason });
				return 'wss://app.test/ws?ticket=stuck-' + seen.length;
			});
			connect({ resolveUrl });
			await flush();
			const stuck = latest();
			const close = vi.spyOn(stuck, 'close').mockImplementation(() => {
				// Node 22 may re-enter onerror synchronously while still CONNECTING.
				stuck.onerror?.();
				stuck.readyState = ControlledSocket.CLOSING;
			});

			if (mode === 'error without close') stuck.onerror?.();
			else await vi.advanceTimersByTimeAsync(ATTEMPT_TIMEOUT_MS);

			expect(close).toHaveBeenCalledTimes(1);
			expect(statuses.at(-1)).toBe('disconnected');
			expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: 'RETRY', code: 1006 });
			await vi.advanceTimersByTimeAsync(1000);
			expect(sockets()).toHaveLength(2);
			latest().open();

			// A stale platform close cannot change the active status or start another retry.
			stuck.closed(4403, 'session_revoked');
			await vi.advanceTimersByTimeAsync(60_000);
			expect(statuses.at(-1)).toBe('open');
			expect(seen).toEqual([{ code: 0, reason: '' }, { code: 1006, reason: '' }]);
			expect(sockets()).toHaveLength(2);
			expect(revocations.at(-1)).toBeNull();
		});

		it('treats failed browser upgrade (1006) as retryable backoff and re-invokes resolveUrl', async () => {
			let seq = 0;
			const seen = [];
			const resolveUrl = vi.fn(async (ctx) => {
				seen.push({ attempt: ctx.attempt, code: ctx.lastCloseCode, reason: ctx.lastCloseReason });
				return `wss://app.test/ws?ticket=upg-${++seq}`;
			});
			connect({ resolveUrl, reconnectInterval: 1000 });
			await flush();
			expect(sockets()).toHaveLength(1);

			// Browser hides HTTP 401/403 upgrade rejection and emits onerror + onclose(1006).
			sockets()[0].failUpgrade();
			expect(statuses.at(-1)).toBe('disconnected');
			expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: 'RETRY', code: 1006 });

			await vi.advanceTimersByTimeAsync(1000);
			await flush();
			expect(sockets()).toHaveLength(2);
			expect(sockets()[1].url).toBe('wss://app.test/ws?ticket=upg-2');
			expect(seen).toEqual([
				{ attempt: 0, code: 0, reason: '' },
				{ attempt: 1, code: 1006, reason: '' }
			]);
		});

		it('keeps 4401, 4403 revocation, and 1008 strictly terminal by default while allowing 1013 grant expiry refresh', async () => {
			// 1. 1013 grant expiry triggers bounded refresh via resolveUrl.
			let seq = 0;
			const seen = [];
			const resolveUrl = vi.fn(async (ctx) => {
				seen.push({ attempt: ctx.attempt, code: ctx.lastCloseCode, reason: ctx.lastCloseReason });
				return `wss://app.test/ws?ticket=grant-${++seq}`;
			});
			connect({ resolveUrl, reconnectInterval: 500 });
			await flush();
			latest().open();
			latest().closed(1013, 'grant_expired');
			expect(statuses.at(-1)).toBe('disconnected');
			await vi.advanceTimersByTimeAsync(500);
			await flush();
			expect(sockets()).toHaveLength(2);
			expect(seen[1]).toEqual({ attempt: 1, code: 1013, reason: 'grant_expired' });
			latest().open();

			// 2. 4403 revocation is strictly terminal: sets revoked store and NEVER calls resolveUrl.
			latest().closed(4403, 'session_revoked');
			expect(statuses.at(-1)).toBe('failed');
			expect(revocations.at(-1)).toEqual({ code: 4403, reason: 'session_revoked' });
			expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: 'TERMINAL', code: 4403 });
			await vi.advanceTimersByTimeAsync(60_000);
			expect(resolveUrl).toHaveBeenCalledTimes(2);
			connection.close();

			// 3. Plain 4401 and 1008 remain terminal by default (PROTOCOL.md 3.7).
			for (const code of [4401, 1008]) {
				const fn = vi.fn(async () => `wss://app.test/ws?ticket=def-${code}`);
				connect({ resolveUrl: fn, reconnectInterval: 500 });
				await flush();
				latest().open();
				latest().closed(code, 'refused');
				expect(statuses.at(-1)).toBe('failed');
				expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: 'TERMINAL', code });
				await vi.advanceTimersByTimeAsync(60_000);
				expect(fn).toHaveBeenCalledTimes(1);
				connection.close();
			}
		});

		it('distinguishes 4401 grant expiry from 4403 revocation and 1008 policy violation when refreshOnUnauthorized is true', async () => {
			let seq = 0;
			const seen = [];
			const resolveUrl = vi.fn(async (ctx) => {
				seen.push({ attempt: ctx.attempt, code: ctx.lastCloseCode, reason: ctx.lastCloseReason });
				if (seq === 2) return { status: 'terminal', reason: 'session_expired' };
				return `wss://app.test/ws?ticket=auth-${++seq}`;
			});
			connect({ resolveUrl, refreshOnUnauthorized: true, reconnectInterval: 500 });
			await flush();
			latest().open();

			// 4401 grant expiry -> bounded retry -> fresh single-use URL!
			latest().closed(4401, 'grant_expired');
			expect(statuses.at(-1)).toBe('disconnected');
			expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: 'RETRY', code: 4401 });
			await vi.advanceTimersByTimeAsync(500);
			await flush();
			expect(sockets()).toHaveLength(2);
			expect(sockets()[1].url).toBe('wss://app.test/ws?ticket=auth-2');
			expect(seen[1]).toEqual({ attempt: 1, code: 4401, reason: 'grant_expired' });
			latest().open();

			// Next 4401 -> issuer sees session ended -> returns terminal -> stops cleanly.
			latest().closed(4401, 'grant_expired');
			await vi.advanceTimersByTimeAsync(500);
			await flush();
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)).toMatchObject({ kind: 'url-provider', class: 'TERMINAL', status: 'terminal', diagnosticReason: 'session_expired' });
			await vi.advanceTimersByTimeAsync(60_000);
			expect(resolveUrl).toHaveBeenCalledTimes(3);
			connection.close();

			// 4403 revocation and 1008 ALWAYS stay terminal even with refreshOnUnauthorized: true.
			for (const [code, reason] of [[4403, 'user_banned'], [1008, 'policy']]) {
				const fn = vi.fn(async () => 'wss://app.test/ws?ticket=never-retry');
				connect({ resolveUrl: fn, refreshOnUnauthorized: true, reconnectInterval: 500 });
				await flush();
				latest().open();
				latest().closed(code, reason);
				expect(statuses.at(-1)).toBe('failed');
				expect(failures.at(-1)).toMatchObject({ kind: 'ws-close', class: 'TERMINAL', code });
				if (code === 4403) expect(revocations.at(-1)).toEqual({ code: 4403, reason: 'user_banned' });
				await vi.advanceTimersByTimeAsync(60_000);
				expect(fn).toHaveBeenCalledTimes(1);
				connection.close();
			}
		});
	});

	describe('security and credential privacy', () => {
		it('never logs or exposes resolved URLs, query strings, or secrets in debug logs, errors, failure store, or _url()', async () => {
			const SECRET = 'super-secret-single-use-ticket-998877';
			const capturedLogs = [];
			for (const method of ['log', 'warn', 'error', 'info', 'debug']) {
				vi.spyOn(console, method).mockImplementation((...args) => {
					capturedLogs.push(args.map((a) => String(a)).join(' '));
				});
			}

			const steps = [
				async () => `http://bad.test/ws?ticket=${SECRET}`,
				() => { throw new Error(`sync failure for wss://app.test/ws?ticket=${SECRET}`); },
				async () => { throw new Error(`async failure for wss://app.test/ws?ticket=${SECRET}`); },
				async () => ({ status: 'refetch', delayMs: 50 }),
				async () => ({ status: 'unavailable', retryAfterMs: 50 }),
				async () => `wss://app.test/ws?ticket=${SECRET}`, // constructor throws with secret
				async () => `wss://app.test/ws?ticket=${SECRET}`, // opens cleanly
				async () => ({ status: 'terminal', reason: 'revoked' })
			];
			let idx = 0;
			const resolveUrl = vi.fn(() => {
				const fn = steps[idx++];
				if (idx === 6) ControlledSocket.throwOnConstruct = new Error(`blocked wss://app.test/ws?ticket=${SECRET}`);
				return fn();
			});

			connect({ resolveUrl, debug: true, reconnectInterval: 50, maxReconnectInterval: 50 });
			for (let i = 0; i < 6; i++) {
				await flush();
				await vi.advanceTimersByTimeAsync(100);
			}
			await flush();
			expect(latest().url).toBe(`wss://app.test/ws?ticket=${SECRET}`);
			latest().open();
			// The single-use resolver cannot supply an auxiliary WebSocket URL.
			expect(connection._url()).toBeNull();

			latest().closed(1006, 'drop');
			await vi.advanceTimersByTimeAsync(100);
			await flush();
			expect(statuses.at(-1)).toBe('failed');

			// Inspect every single console output and every failure emission.
			for (const line of capturedLogs) {
				expect(line).not.toContain(SECRET);
				expect(line).not.toContain('ticket=');
			}
			for (const f of failures) {
				if (!f) continue;
				const text = JSON.stringify(f);
				expect(text).not.toContain(SECRET);
				expect(text).not.toContain('ticket=');
			}
		});

		it('never leaks userinfo credentials from valid or invalid URLs in logs, failures, or _url()', async () => {
			const SECRET = 'userinfo-secret-token-774411';
			const capturedLogs = [];
			for (const method of ['log', 'warn', 'error', 'info', 'debug']) {
				vi.spyOn(console, method).mockImplementation((...args) => {
					capturedLogs.push(args.map((a) => String(a)).join(' '));
				});
			}

			const steps = [
				async () => `http://alice:${SECRET}@app.test/ws`,
				async () => `ws://alice:${SECRET}@app.test/ws`, // constructor throw
				async () => `ws://alice:${SECRET}@app.test/ws` // succeeds
			];
			let idx = 0;
			const resolveUrl = vi.fn(() => {
				const step = steps[idx++];
				if (idx === 2) ControlledSocket.throwOnConstruct = new Error(`failed ws://alice:${SECRET}@app.test/ws`);
				return step();
			});

			connect({ resolveUrl, debug: true, reconnectInterval: 50, maxReconnectInterval: 50 });
			await flush();
			await vi.advanceTimersByTimeAsync(100);
			await flush();
			await vi.advanceTimersByTimeAsync(100);
			await flush();

			expect(latest().url).toBe(`ws://alice:${SECRET}@app.test/ws`);
			latest().open();
			expect(connection._url()).toBeNull();
			for (const line of capturedLogs) {
				expect(line).not.toContain(SECRET);
				expect(line).not.toContain('alice:');
			}
			for (const f of failures) {
				if (!f) continue;
				const text = JSON.stringify(f);
				expect(text).not.toContain(SECRET);
				expect(text).not.toContain('alice:');
			}
		});
	});

	describe('adversarial edge cases and re-entrancy', () => {
		it('degrades throwing getters on resolveUrl return objects cleanly to unavailable without hanging or leaking', async () => {
			const SECRET = 'getter-secret-918273';
			const capturedLogs = [];
			for (const method of ['log', 'warn', 'error', 'info', 'debug']) {
				vi.spyOn(console, method).mockImplementation((...args) => {
					capturedLogs.push(args.map((a) => String(a)).join(' '));
				});
			}

			const throwingResults = [
				Object.defineProperty({}, 'status', { get() { throw new Error(`status ${SECRET}`); } }),
				{ status: 'ok', get url() { throw new Error(`url ${SECRET}`); } },
				{ status: 'refetch', get delayMs() { throw new Error(`delay ${SECRET}`); } },
				{ status: 'unavailable', get retryAfterMs() { throw new Error(`retry ${SECRET}`); } },
				{ status: 'terminal', get reason() { throw new Error(`reason ${SECRET}`); } }
			];
			let idx = 0;
			const resolveUrl = vi.fn(async () => {
				if (idx < throwingResults.length) return throwingResults[idx++];
				return 'wss://app.test/ws?ticket=after-getters';
			});

			connect({ resolveUrl, debug: true, reconnectInterval: 100, maxReconnectInterval: 100 });
			for (let i = 0; i < throwingResults.length; i++) {
				await flush();
				expect(sockets()).toHaveLength(0);
				expect(statuses.at(-1)).toBe('disconnected');
				expect(failures.at(-1)).toMatchObject({
					kind: 'url-provider',
					class: 'RETRY',
					status: 'unavailable',
					diagnosticReason: 'invalid url provider result'
				});
				await vi.advanceTimersByTimeAsync(100);
			}
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=after-getters');
			for (const line of capturedLogs) expect(line).not.toContain(SECRET);
			for (const f of failures) if (f) expect(JSON.stringify(f)).not.toContain(SECRET);
		});

		it('rejects bare trailing # and ASCII control characters before new URL() normalization', async () => {
			const badUrls = [
				'wss://app.test/ws#',
				'wss://app.test/ws\r\n?t=1',
				'wss://app.test/ws\t?t=1',
				'wss://app.test/ws\x00'
			];
			let idx = 0;
			const resolveUrl = vi.fn(async () => {
				if (idx < badUrls.length) return badUrls[idx++];
				return 'wss://app.test/ws?ticket=clean';
			});

			connect({ resolveUrl, reconnectInterval: 100, maxReconnectInterval: 100 });
			for (let i = 0; i < badUrls.length; i++) {
				await flush();
				expect(sockets()).toHaveLength(0);
				expect(statuses.at(-1)).toBe('disconnected');
				expect(failures.at(-1)).toMatchObject({
					kind: 'url-provider',
					class: 'RETRY',
					status: 'unavailable',
					diagnosticReason: 'invalid connection url'
				});
				await vi.advanceTimersByTimeAsync(100);
			}
			await flush();
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=clean');
		});

		it('handles synchronous re-entrant status.subscribe(), ready(), and connect().close() on attempt 0', async () => {
			// 1. Synchronous status.subscribe() and ready() inside attempt-0 resolveUrl.
			const seen = [];
			let unsubStatus;
			let readyPromise;
			const resolve1 = vi.fn(() => {
				unsubStatus = client.status.subscribe((s) => seen.push(s));
				readyPromise = client.ready();
				return Promise.resolve('wss://app.test/ws?ticket=reentrant-1');
			});

			connection = client.connect({ resolveUrl: resolve1 });
			expect(resolve1).toHaveBeenCalledTimes(1);
			expect(seen).toEqual(['connecting']);
			await flush();
			expect(sockets()).toHaveLength(1);
			latest().open();
			await expect(readyPromise).resolves.toBeUndefined();
			expect(seen).toEqual(['connecting', 'open']);
			unsubStatus();
			connection.close();

			// 2. Synchronous connect().close() inside attempt-0 resolveUrl.
			let abortedDuringProvider = false;
			const resolve2 = vi.fn((ctx) => {
				client.connect().close();
				abortedDuringProvider = ctx.signal.aborted;
				return 'wss://app.test/ws?ticket=must-not-open';
			});

			connection = client.connect({ resolveUrl: resolve2 });
			expect(resolve2).toHaveBeenCalledTimes(1);
			expect(abortedDuringProvider).toBe(true);
			await flush();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(sockets()).toHaveLength(1);
			// Listeners registered during createConnection were cleanly torn down by close().
			for (const set of handlers.values()) expect(set.size).toBe(0);
			let finalStatus;
			const stop = connection.status.subscribe((s) => { finalStatus = s; });
			stop();
			expect(finalStatus).toBe('failed');
		});

		it('does not corrupt status or schedule reconnect on re-entrant close() during constructor throw or abort listeners', async () => {
			// 1. close() inside failure subscriber when new WebSocket() throws.
			const resolve1 = vi.fn(async () => 'wss://app.test/ws?ticket=throw-close');
			ControlledSocket.throwOnConstruct = new Error('blocked');
			connection = client.connect({ resolveUrl: resolve1, reconnectInterval: 100 });
			const seen1 = [];
			const fails1 = [];
			connection.status.subscribe((s) => seen1.push(s));
			connection.failure.subscribe((f) => {
				fails1.push(f);
				if (f?.kind === 'url-provider') connection.close();
			});
			await flush();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(seen1.at(-1)).toBe('failed');
			expect(fails1.at(-1)).toBeNull();
			expect(resolve1).toHaveBeenCalledTimes(1);

			// 2. close() inside ctx.signal abort listener during simulateOffline(), pagehide, and browser offline.
			for (const trigger of [
				() => connection.simulateOffline(),
				() => fire('pagehide'),
				() => fire('offline')
			]) {
				const fn = vi.fn((ctx) => new Promise(() => {
					ctx.signal.addEventListener('abort', () => connection.close());
				}));
				connect({ resolveUrl: fn, reconnectInterval: 100 });
				trigger();
				await flush();
				await vi.advanceTimersByTimeAsync(60_000);
				expect(statuses.at(-1)).toBe('failed');
				expect(failures.at(-1)).toBeNull();
				expect(fn).toHaveBeenCalledTimes(1);
				expect(sockets()).toHaveLength(0);
				connection.close();
			}
		});

		it('aborts in-flight auth + resolveUrl cleanly across offline/online and close() races', async () => {
			// 1. offline fires while auth preflight is in flight; late fetch resolves after offline; online recovers cleanly.
			let fetchCalls = 0;
			let resolveFirstFetch;
			let firstSignal;
			globalThis.fetch = vi.fn((_url, init) => {
				fetchCalls++;
				if (fetchCalls === 1) {
					firstSignal = init?.signal;
					return new Promise((r) => { resolveFirstFetch = r; });
				}
				return Promise.resolve({ ok: true, status: 200, statusText: 'OK', headers: new Headers() });
			});
			let mintCalls = 0;
			let resolveFirstMint;
			let firstMintSignal;
			const resolveUrl = vi.fn((ctx) => {
				mintCalls++;
				if (mintCalls === 1) {
					firstMintSignal = ctx.signal;
					return new Promise((r) => { resolveFirstMint = r; });
				}
				return Promise.resolve(`wss://app.test/ws?ticket=after-online-${mintCalls}`);
			});

			connect({ auth: true, resolveUrl, reconnectInterval: 5000 });
			expect(fetchCalls).toBe(1);
			expect(mintCalls).toBe(0);

			// Browser goes offline mid-auth: aborts fetch, drops status to disconnected.
			fire('offline');
			expect(firstSignal.aborted).toBe(true);
			expect(statuses.at(-1)).toBe('disconnected');

			// Late auth response from canceled attempt must NOT invoke resolveUrl or open socket.
			resolveFirstFetch({ ok: true, status: 200, statusText: 'OK', headers: new Headers() });
			await flush();
			expect(mintCalls).toBe(0);
			expect(sockets()).toHaveLength(0);

			// Browser comes back online: runs fresh auth -> calls resolveUrl (attempt 1 mint).
			fire('online');
			await flush();
			expect(fetchCalls).toBe(2);
			expect(mintCalls).toBe(1);
			expect(firstMintSignal.aborted).toBe(false);

			// Browser goes offline again mid-resolveUrl: aborts ctx.signal; late mint is ignored.
			fire('offline');
			expect(firstMintSignal.aborted).toBe(true);
			expect(statuses.at(-1)).toBe('disconnected');
			resolveFirstMint('wss://app.test/ws?ticket=stale-mint');
			await flush();
			expect(sockets()).toHaveLength(0);

			// Browser comes back online again: fresh auth + fresh mint opens socket.
			fire('online');
			await flush();
			expect(fetchCalls).toBe(3);
			expect(mintCalls).toBe(2);
			expect(sockets()).toHaveLength(1);
			expect(latest().url).toBe('wss://app.test/ws?ticket=after-online-2');
			latest().open();
			expect(statuses.at(-1)).toBe('open');
			connection.close();

			// 2. close() inside fetch abort listener when offline fires during auth preflight keeps status failed.
			let authSignal2;
			globalThis.fetch = vi.fn((_url, init) => {
				authSignal2 = init?.signal;
				authSignal2.addEventListener('abort', () => connection.close());
				return new Promise(() => {});
			});
			const neverMint = vi.fn(async () => 'wss://app.test/ws?ticket=never');
			connect({ auth: true, resolveUrl: neverMint, reconnectInterval: 100 });
			fire('offline');
			expect(authSignal2.aborted).toBe(true);
			await flush();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)).toBeNull();
			expect(neverMint).not.toHaveBeenCalled();
		});
	});
});
