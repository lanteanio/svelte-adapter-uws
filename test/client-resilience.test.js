// What a browser does to a page and its socket, at the level of the client's
// own state machine: the application-level liveness probe and its budget, the
// back/forward cache, and timers a background page ran late or not at all.
// test/client-resilience-real.test.js drives the same paths over real sockets.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';

class MockWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;

	constructor(url) {
		this.url = url;
		this.readyState = MockWebSocket.CONNECTING;
		this.bufferedAmount = 0;
		this._sent = [];
		this._closeCalls = [];
		MockWebSocket._last = this;
		queueMicrotask(() => {
			if (this.readyState === MockWebSocket.CONNECTING) {
				this.readyState = MockWebSocket.OPEN;
				this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
			}
		});
	}

	send(data) { this._sent.push(data); }

	// Records the code exactly as the client passed it (undefined for none);
	// the close event reports 1005 for a close without one, as browsers do.
	close(code, reason = '') {
		this._closeCalls.push(code);
		// A half-open peer never completes the closing handshake.
		if (this._hangClose) { this.readyState = MockWebSocket.CLOSING; return; }
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.({ code: code ?? 1005, reason });
	}

	_receive(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
}

globalThis.WebSocket = /** @type {any} */ (MockWebSocket);

const winHandlers = { offline: new Set(), online: new Set(), pagehide: new Set(), pageshow: new Set(), beforeunload: new Set() };
globalThis.window = /** @type {any} */ ({
	location: { protocol: 'http:', host: 'localhost:5173' },
	addEventListener(evt, fn) { winHandlers[evt]?.add(fn); },
	removeEventListener(evt, fn) { winHandlers[evt]?.delete(fn); }
});
const docHandlers = { visibilitychange: new Set(), resume: new Set() };
globalThis.document = /** @type {any} */ ({
	hidden: false,
	addEventListener(evt, fn) { docHandlers[evt]?.add(fn); },
	removeEventListener(evt, fn) { docHandlers[evt]?.delete(fn); }
});
const fireWindow = (evt, arg) => { for (const fn of [...winHandlers[evt]]) fn(arg); };
const fireDocument = (evt) => { for (const fn of [...docHandlers[evt]]) fn(); };

const clientModule = await import('../src/client.js');

// The client reads time through the runtime seam. `skew` moves its clock
// without running a single timer: the shape of a page whose timers were
// throttled or frozen while time went on. `slept` moves only the wall clock,
// which is what a device sleep looks like.
let skew = 0;
let slept = 0;
// The random draw through the same seam; 0 puts every idle window at its
// 30 s floor so the cases below read on exact deadlines.
let draw = 0;
function installClock() {
	skew = 0;
	slept = 0;
	draw = 0;
	const wall = () => Date.now() + skew + slept;
	setRuntimeEnv({
		clock: { now: wall, monotonic: () => Date.now() + skew, wallEpoch: wall },
		rng: { float: () => draw }
	});
}

const PROBE = '{"type":"liveness"}';
const probes = (ws) => ws._sent.filter((f) => f === PROBE).length;

async function open({ liveness = true } = {}) {
	const conn = clientModule.connect();
	await vi.advanceTimersByTimeAsync(0);
	const ws = MockWebSocket._last;
	ws._receive({ type: 'welcome', sessionId: 's1' });
	if (liveness) ws._receive({ type: 'liveness' });
	return { conn, ws };
}

describe('client resilience', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		installClock();
		try { clientModule.connect().close(); } catch { /* no existing connection */ }
		MockWebSocket._last = null;
		globalThis.document.hidden = false;
	});

	afterEach(() => {
		try { clientModule.connect().close(); } catch { /* already closed */ }
		vi.useRealTimers();
		resetRuntimeEnv();
	});

	describe('liveness probe', () => {
		it('advertises the token in hello', async () => {
			const { ws } = await open({ liveness: false });
			const hello = ws._sent.map((f) => JSON.parse(f)).find((m) => m.type === 'hello');
			expect(hello.caps).toContain('liveness:1');
		});

		it('never probes a server that did not confirm the token, which keeps the silence check', async () => {
			const { ws } = await open({ liveness: false });
			await vi.advanceTimersByTimeAsync(170000);
			expect(probes(ws)).toBe(0);
			expect(ws._closeCalls).toEqual([]);
			// Past 150 s of silence the next activity tick recycles the socket.
			await vi.advanceTimersByTimeAsync(10000);
			expect(probes(ws)).toBe(0);
			expect(ws._closeCalls).toHaveLength(1);
		});

		it('probes a quiet socket once per idle window and keeps it while the server answers', async () => {
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(29999);
			expect(probes(ws)).toBe(0);
			for (let i = 1; i <= 8; i++) {
				await vi.advanceTimersByTimeAsync(i === 1 ? 1 : 30000);
				expect(probes(ws)).toBe(i);
				ws._receive({ type: 'liveness' });
			}
			expect(ws._closeCalls).toEqual([]);
			expect(MockWebSocket._last).toBe(ws);
		});

		it('drops the socket when a probe goes unanswered for the whole budget, then reconnects', async () => {
			let status;
			const unsub = clientModule.status.subscribe((s) => { status = s; });
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(30000);
			expect(probes(ws)).toBe(1);
			await vi.advanceTimersByTimeAsync(14990);
			expect(ws._closeCalls).toEqual([]);
			await vi.advanceTimersByTimeAsync(20);
			expect(ws._closeCalls).toHaveLength(1);
			expect(status).toBe('disconnected');
			await vi.advanceTimersByTimeAsync(10000);
			expect(MockWebSocket._last).not.toBe(ws);
			unsub();
		});

		it('takes any inbound frame after the probe as the answer', async () => {
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(30000);
			expect(probes(ws)).toBe(1);
			await vi.advanceTimersByTimeAsync(5000);
			ws._receive({ topic: 't', event: 'e', data: 1 });
			await vi.advanceTimersByTimeAsync(20000);
			expect(ws._closeCalls).toEqual([]);
		});

		it('asks again instead of condemning the socket when the budget timer itself ran late', async () => {
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(30000);
			expect(probes(ws)).toBe(1);
			// A minute passes that the page's timers never saw.
			skew += 60000;
			await vi.advanceTimersByTimeAsync(15000);
			expect(ws._closeCalls).toEqual([]);
			expect(probes(ws)).toBe(2);
			// On time this round, and still no answer: now it is dead.
			await vi.advanceTimersByTimeAsync(15000);
			expect(ws._closeCalls).toHaveLength(1);
		});

		it('keeps waiting while the probe sits behind outbound data that is draining', async () => {
			const { ws } = await open();
			ws.bufferedAmount = 50000;
			await vi.advanceTimersByTimeAsync(30000);
			expect(probes(ws)).toBe(1);
			for (const left of [40000, 30000, 20000, 10000, 5000]) {
				ws.bufferedAmount = left;
				await vi.advanceTimersByTimeAsync(15000);
				expect(ws._closeCalls, 'draining at ' + left).toEqual([]);
			}
		});

		it('gives a buffer that stopped draining only a bounded number of further budgets', async () => {
			const { ws } = await open();
			ws.bufferedAmount = 50000;
			await vi.advanceTimersByTimeAsync(30000);
			expect(probes(ws)).toBe(1);
			// The application keeps writing to a path that delivers nothing.
			for (let i = 1; i <= 3; i++) {
				ws.bufferedAmount = 50000 + i * 10000;
				await vi.advanceTimersByTimeAsync(15000);
				expect(ws._closeCalls, 'extension ' + i).toEqual([]);
			}
			ws.bufferedAmount = 90000;
			await vi.advanceTimersByTimeAsync(15000);
			expect(ws._closeCalls).toHaveLength(1);
		});

		it('spreads the idle window per connection through the random seam', async () => {
			draw = 0.5;
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(32499);
			expect(probes(ws)).toBe(0);
			await vi.advanceTimersByTimeAsync(1);
			expect(probes(ws)).toBe(1);
			ws._receive({ type: 'liveness' });
			// The same window again after the answer.
			await vi.advanceTimersByTimeAsync(32499);
			expect(probes(ws)).toBe(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(probes(ws)).toBe(2);
		});

		it('confirms per connection: a reconnect to a server without the token stops probing', async () => {
			const { ws } = await open();
			ws.close(1006);
			await vi.advanceTimersByTimeAsync(10000);
			const ws2 = MockWebSocket._last;
			expect(ws2).not.toBe(ws);
			ws2._receive({ type: 'welcome', sessionId: 's2' });
			await vi.advanceTimersByTimeAsync(120000);
			fireDocument('resume');
			expect(probes(ws2)).toBe(0);
		});
	});

	describe('back/forward cache', () => {
		it('closes the socket on pagehide and reconnects only on pageshow, recovering its offsets', async () => {
			let status;
			const unsub = clientModule.status.subscribe((s) => { status = s; });
			const store = clientModule.on('topic-x');
			const unsubStore = store.subscribe(() => {});
			const { ws } = await open();
			ws._receive({ topic: 'topic-x', event: 'created', data: {}, seq: 4, epoch: 7 });

			fireWindow('pagehide');
			// A normal close: pagehide runs on every navigation.
			expect(ws._closeCalls).toEqual([1000]);
			expect(status).toBe('disconnected');
			await vi.advanceTimersByTimeAsync(600000);
			expect(MockWebSocket._last, 'nothing dials while the page is cached').toBe(ws);

			fireWindow('pageshow');
			await vi.advanceTimersByTimeAsync(0);
			const ws2 = MockWebSocket._last;
			expect(ws2).not.toBe(ws);
			expect(status).toBe('open');
			const sent = ws2._sent.map((f) => JSON.parse(f));
			const resubscribe = sent.find((m) => m.type === 'subscribe-batch' || m.type === 'subscribe');
			const recover = resubscribe.type === 'subscribe' ? { [resubscribe.topic]: resubscribe.recover } : resubscribe.recover;
			expect(recover).toEqual({ 'topic-x': { offset: 4, epoch: 7 } });
			unsubStore();
			unsub();
		});

		it('acts only on a pageshow that restores a page it closed', async () => {
			const { ws } = await open();
			fireWindow('pageshow');
			await vi.advanceTimersByTimeAsync(0);
			expect(MockWebSocket._last).toBe(ws);
			expect(ws._closeCalls).toEqual([]);
			// A dropped socket keeps its backoff through a stray pageshow.
			ws.close(1006);
			fireWindow('pageshow');
			await vi.advanceTimersByTimeAsync(0);
			expect(MockWebSocket._last).toBe(ws);
		});

		it('restores on a visible page when the pageshow never arrives', async () => {
			const { ws } = await open();
			globalThis.document.hidden = true;
			fireDocument('visibilitychange');
			fireWindow('pagehide');
			await vi.advanceTimersByTimeAsync(60000);
			expect(MockWebSocket._last).toBe(ws);
			globalThis.document.hidden = false;
			fireDocument('visibilitychange');
			await vi.advanceTimersByTimeAsync(0);
			expect(MockWebSocket._last).not.toBe(ws);
			expect(MockWebSocket._last.readyState).toBe(MockWebSocket.OPEN);
			// A later pageshow finds nothing left to restore.
			const restored = MockWebSocket._last;
			fireWindow('pageshow');
			await vi.advanceTimersByTimeAsync(0);
			expect(MockWebSocket._last).toBe(restored);
		});

		it('does not reconnect a connection closed while the page was cached', async () => {
			const { conn, ws } = await open();
			fireWindow('pagehide');
			conn.close();
			fireWindow('pageshow');
			await vi.advanceTimersByTimeAsync(10000);
			expect(MockWebSocket._last).toBe(ws);
		});

		it('detaches the page lifecycle listeners on close()', async () => {
			const { conn } = await open();
			expect(winHandlers.pagehide.size).toBe(1);
			expect(winHandlers.beforeunload.size).toBe(1);
			expect(docHandlers.resume.size).toBe(1);
			conn.close();
			expect(winHandlers.pagehide.size).toBe(0);
			expect(winHandlers.pageshow.size).toBe(0);
			expect(winHandlers.beforeunload.size).toBe(0);
			expect(docHandlers.resume.size).toBe(0);
		});

		it('reconnects quickly (50-250ms) on beforeunload + empty-reason 1001 without advancing backoff', async () => {
			const { ws } = await open();
			let prevented = false;
			const ev = { preventDefault() { prevented = true; }, returnValue: undefined };
			draw = 0.5; // 50 + 0.5 * 200 = 150 ms
			fireWindow('beforeunload', ev);
			expect(prevented).toBe(false);
			expect(ev.returnValue).toBeUndefined();
			await vi.advanceTimersByTimeAsync(10);
			ws.close(1001, '');

			// Not yet at 140 ms; reconnects at 150 ms.
			await vi.advanceTimersByTimeAsync(140);
			expect(MockWebSocket._last).toBe(ws);
			await vi.advanceTimersByTimeAsync(15);
			const ws2 = MockWebSocket._last;
			expect(ws2).not.toBe(ws);

			// If that fast attempt fails (even with another 1001 within 1s), normal backoff engages
			// from attempt 0 (~3s base, not fast 50-250ms and not escalated to attempt 1).
			draw = 0; // -25% jitter -> 2250 ms on attempt 0 (vs 4500 ms on attempt 1)
			ws2.close(1001, '');
			await vi.advanceTimersByTimeAsync(500);
			expect(MockWebSocket._last).toBe(ws2);
			await vi.advanceTimersByTimeAsync(1800);
			expect(MockWebSocket._last).not.toBe(ws2);
		});

		it('keeps normal backoff for 1001 without recent beforeunload or with a non-empty reason', async () => {
			// Plain 1001 without beforeunload (e.g. server or proxy restart): normal backoff.
			{
				const { ws } = await open();
				draw = 0;
				ws.close(1001, '');
				await vi.advanceTimersByTimeAsync(500);
				expect(MockWebSocket._last).toBe(ws);
				await vi.advanceTimersByTimeAsync(2000);
				expect(MockWebSocket._last).not.toBe(ws);
			}
			// beforeunload + 1001 with non-empty reason: normal backoff.
			{
				const { ws } = await open();
				draw = 0;
				fireWindow('beforeunload');
				ws.close(1001, 'Server shutting down');
				await vi.advanceTimersByTimeAsync(500);
				expect(MockWebSocket._last).toBe(ws);
				await vi.advanceTimersByTimeAsync(2000);
				expect(MockWebSocket._last).not.toBe(ws);
			}
			// Stale beforeunload (> 1s before close): normal backoff.
			{
				const { ws } = await open();
				draw = 0;
				fireWindow('beforeunload');
				await vi.advanceTimersByTimeAsync(1500);
				ws.close(1001, '');
				await vi.advanceTimersByTimeAsync(500);
				expect(MockWebSocket._last).toBe(ws);
				await vi.advanceTimersByTimeAsync(2000);
				expect(MockWebSocket._last).not.toBe(ws);
			}
		});
	});

	describe('a wall clock set back by an hour', () => {
		it.each([[true, 80_000], [false, 211_000]])('does not hide a dead socket (probes: %s)', async (liveness, ms) => {
			const { ws } = await open({ liveness });
			slept = -3_600_000;
			await vi.advanceTimersByTimeAsync(ms);
			expect(ws._closeCalls).toHaveLength(1);
		});

		it('does not hold back an overdue reconnect', async () => {
			const { ws } = await open();
			ws.close(1006);
			slept = -3_600_000;
			skew += 60_000;
			fireDocument('resume');
			await vi.advanceTimersByTimeAsync(0);
			expect(MockWebSocket._last).not.toBe(ws);
		});

		it('still removes what is older than maxAge', async () => {
			await open();
			let list;
			const stop = clientModule.crud('rows', [{ id: 1 }], { maxAge: 10_000 }).subscribe((value) => { list = value; });
			slept = -3_600_000;
			await vi.advanceTimersByTimeAsync(16_000);
			expect(list).toEqual([]);
			stop();
		});
	});

	describe('waking from throttled timers', () => {
		it('runs an overdue reconnect at once when a frozen page resumes', async () => {
			const { ws } = await open();
			ws.close(1006);
			// The backoff timer is pending and the page freezes: time goes on,
			// the timer does not run.
			skew += 60000;
			fireDocument('resume');
			await vi.advanceTimersByTimeAsync(0);
			expect(MockWebSocket._last).not.toBe(ws);
		});

		it('asks once without waiting for Retry-After when the page becomes visible', async () => {
			const fetch = vi.fn(async () => ({ ok: false, status: 503, statusText: '', headers: { get: () => '30' } }));
			vi.stubGlobal('fetch', fetch);
			clientModule.connect({ auth: true });
			await vi.advanceTimersByTimeAsync(5000);
			expect(fetch).toHaveBeenCalledTimes(1);
			fireDocument('visibilitychange');
			await vi.advanceTimersByTimeAsync(0);
			expect(fetch).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(29_999);
			expect(fetch).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			expect(fetch).toHaveBeenCalledTimes(3);
			vi.unstubAllGlobals();
		});

		it('probes a socket that has been quiet for a few seconds as soon as the page wakes', async () => {
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(10000);
			fireDocument('resume');
			expect(probes(ws)).toBe(1);
			// The wake probe carries the normal budget.
			await vi.advanceTimersByTimeAsync(15010);
			expect(ws._closeCalls).toHaveLength(1);
		});

		it.each(['online', 'visible'])('reports the drop before it replaces a socket that is still closing (%s)', async (wake) => {
			const seen = [];
			const unsub = clientModule.status.subscribe((s) => { seen.push(s); });
			const { ws } = await open();
			seen.length = 0;
			ws.readyState = MockWebSocket.CLOSING;
			if (wake === 'online') fireWindow('online');
			else fireDocument('visibilitychange');
			await vi.advanceTimersByTimeAsync(0);
			expect(seen).toEqual(['disconnected', 'connecting', 'open']);
			expect(MockWebSocket._last).not.toBe(ws);
			unsub();
		});

		it('trusts a socket that delivered a frame moments before the wake', async () => {
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(10000);
			ws._receive({ topic: 't', event: 'e', data: 1 });
			await vi.advanceTimersByTimeAsync(2000);
			fireDocument('resume');
			expect(probes(ws)).toBe(0);
			// The idle window still runs from that frame.
			await vi.advanceTimersByTimeAsync(28000);
			expect(probes(ws)).toBe(1);
		});

		it('reconnects after a sleep without waiting for a closing handshake the dead peer never answers', async () => {
			const { ws } = await open();
			ws._hangClose = true;
			globalThis.document.hidden = true;
			fireDocument('visibilitychange');
			slept += 120000;
			globalThis.document.hidden = false;
			fireDocument('visibilitychange');
			expect(ws._closeCalls).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(5000);
			expect(MockWebSocket._last).not.toBe(ws);
		});

		it.each(['online', 'pageshow', 'retry timer'])('keeps the socket opened after a sleep without one (%s)', async trigger => {
			const { conn, ws } = await open({ liveness: false });
			if (trigger === 'pageshow') fireWindow('pagehide', {});
			else ws.close(1006);
			slept += 120000;
			if (trigger === 'retry timer') await vi.advanceTimersByTimeAsync(10000);
			else fireWindow(trigger, { persisted: true });
			await vi.advanceTimersByTimeAsync(0);
			const next = MockWebSocket._last;
			expect(next).not.toBe(ws);
			next._receive({ type: 'welcome', sessionId: 's2' });
			await vi.advanceTimersByTimeAsync(60000);
			expect(next._closeCalls).toEqual([]);
			expect(MockWebSocket._last).toBe(next);
			conn.close();
		});

		it('probes on visibility, and on an online event that found the socket still open', async () => {
			const { ws } = await open();
			await vi.advanceTimersByTimeAsync(10000);
			globalThis.document.hidden = true;
			fireDocument('visibilitychange');
			globalThis.document.hidden = false;
			fireDocument('visibilitychange');
			expect(probes(ws)).toBe(1);
			ws._receive({ type: 'liveness' });
			await vi.advanceTimersByTimeAsync(10000);
			fireWindow('online');
			expect(probes(ws)).toBe(2);
		});
	});
});
