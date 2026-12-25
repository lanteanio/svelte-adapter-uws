// Transport-level clock sync over provisional `liveness:1`:
// - Wire helpers in src/runtime/wire.js (`0x05` 9B ping -> 17B pong)
// - Dual JSON timestamped & binary 0x05 handling across all 3 server surfaces
//   (built uWS, testing, vite dev) with strict unnegotiated passthrough and
//   malformed-frame containment
// - Demand-driven client controller (`src/client-clock-sync.js`) + smooth/client
//   wiring with zero probes on plain connect() and zero leaked timers.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import {
	WIRE_CLOCK_SYNC_TAG,
	buildClockSyncPing,
	buildClockSyncPong,
	parseClockSyncPing,
	parseClockSyncPong
} from '../src/runtime/wire.js';
import { createServerClock } from '../src/plugins/smooth/clock.js';
import { createClockSync } from '../src/client-clock-sync.js';
import { resetRuntimeEnv as resetClientEnv, setRuntimeEnv as setClientEnv } from '../src/client-runtime.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

describe('binary clock-sync wire helpers (0x05)', () => {
	it('builds and parses 9-byte pings and 17-byte pongs with big-endian float64 payloads', () => {
		expect(WIRE_CLOCK_SYNC_TAG).toBe(0x05);

		const ping = buildClockSyncPing(12345.625);
		expect(ping).toBeInstanceOf(Uint8Array);
		expect(ping.byteLength).toBe(9);
		expect(ping[0]).toBe(0x05);
		expect(parseClockSyncPing(ping)).toEqual({ c: 12345.625 });

		const pong = buildClockSyncPong(12345.625, 1733771253123.5);
		expect(pong).toBeInstanceOf(Uint8Array);
		expect(pong.byteLength).toBe(17);
		expect(pong[0]).toBe(0x05);
		expect(parseClockSyncPong(pong)).toEqual({ c: 12345.625, s: 1733771253123.5 });

		// Respects non-zero byteOffset on subarrays.
		const slab = new Uint8Array(32);
		for (let i = 0; i < pong.byteLength; i++) slab[7 + i] = pong[i];
		expect(parseClockSyncPong(slab.subarray(7, 24))).toEqual({ c: 12345.625, s: 1733771253123.5 });
		for (let i = 0; i < ping.byteLength; i++) slab[3 + i] = ping[i];
		expect(parseClockSyncPing(slab.subarray(3, 12))).toEqual({ c: 12345.625 });
	});

	it('rejects non-finite timestamps on build and malformed frames on parse', () => {
		for (const bad of [NaN, Infinity, -Infinity, /** @type {any} */ ('100'), /** @type {any} */ (null)]) {
			expect(() => buildClockSyncPing(bad)).toThrow(RangeError);
			expect(() => buildClockSyncPong(bad, 1000)).toThrow(RangeError);
			expect(() => buildClockSyncPong(1000, bad)).toThrow(RangeError);
		}

		expect(parseClockSyncPing(new Uint8Array(0))).toBeNull();
		expect(parseClockSyncPing(new Uint8Array(8).fill(0x05))).toBeNull();
		expect(parseClockSyncPing(new Uint8Array(10).fill(0x05))).toBeNull();
		expect(parseClockSyncPing(new Uint8Array([0x04, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();

		const nanPing = new Uint8Array(9);
		nanPing[0] = 0x05;
		new DataView(nanPing.buffer).setFloat64(1, NaN, false);
		expect(parseClockSyncPing(nanPing)).toBeNull();

		const infPing = new Uint8Array(9);
		infPing[0] = 0x05;
		new DataView(infPing.buffer).setFloat64(1, Infinity, false);
		expect(parseClockSyncPing(infPing)).toBeNull();

		expect(parseClockSyncPong(new Uint8Array(0))).toBeNull();
		expect(parseClockSyncPong(new Uint8Array(9).fill(0x05))).toBeNull();
		expect(parseClockSyncPong(new Uint8Array(16).fill(0x05))).toBeNull();
		expect(parseClockSyncPong(new Uint8Array(18).fill(0x05))).toBeNull();
		expect(parseClockSyncPong(new Uint8Array([0x03, ...new Uint8Array(16)]))).toBeNull();

		const nanPong = new Uint8Array(17);
		nanPong[0] = 0x05;
		const dv = new DataView(nanPong.buffer);
		dv.setFloat64(1, 100, false);
		dv.setFloat64(9, NaN, false);
		expect(parseClockSyncPong(nanPong)).toBeNull();
		dv.setFloat64(1, -Infinity, false);
		dv.setFloat64(9, 100, false);
		expect(parseClockSyncPong(nanPong)).toBeNull();
	});
});

async function connectRaw(wsUrl, wsOptions) {
	const ws = new WebSocket(wsUrl, wsOptions);
	const textFrames = [];
	const binaryFrames = [];
	ws.on('message', (raw, isBinary) => {
		if (isBinary) {
			const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(/** @type {any} */ (raw));
			binaryFrames.push(new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
		} else {
			try { textFrames.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
		}
	});
	await new Promise((resolve, reject) => {
		ws.once('open', resolve);
		ws.once('error', reject);
	});
	return {
		ws,
		textFrames,
		binaryFrames,
		sendJson: (obj) => ws.send(JSON.stringify(obj)),
		sendBinary: (bytes) => ws.send(bytes, { binary: true }),
		close: () => new Promise((resolve) => {
			if (ws.readyState === WebSocket.CLOSED) return resolve(undefined);
			ws.once('close', resolve);
			ws.terminate();
		})
	};
}

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('three-surface clock sync parity on ' + surface, () => {
		let server;
		/** @type {Array<{ isBinary: boolean, bytes: number[], text?: string }>} */
		let appMessages = [];

		const handler = {
			message(_ws, { data, isBinary }) {
				const u8 = new Uint8Array(data);
				if (isBinary) {
					appMessages.push({ isBinary: true, bytes: Array.from(u8) });
				} else {
					appMessages.push({ isBinary: false, bytes: Array.from(u8), text: Buffer.from(u8).toString('utf8') });
				}
			}
		};

		beforeAll(async () => {
			if (surface === 'built') {
				server = await startRealRuntime({ variant: 'controlboundary' });
			} else if (surface === 'vite') {
				const dev = await bootViteDev({ handler });
				server = {
					wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws',
					wsOptions: { origin: 'http://127.0.0.1:' + dev.port },
					stop: () => dev.close()
				};
			} else {
				const { createTestServer } = await import('../src/testing.js');
				const test = await createTestServer({ handler });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
			}
		}, 400000);

		afterAll(async () => {
			await server?.stop();
		});

		beforeEach(() => {
			appMessages = [];
		});

		it('answers JSON timestamped & binary 0x05 pings on negotiated liveness:1 and drops malformed 0x05 cleanly', async () => {
			const c = await connectRaw(server.wsUrl, server.wsOptions);
			try {
				await waitFor(() => c.textFrames.some((f) => f.type === 'welcome'), 'welcome');
				c.sendJson({ type: 'hello', caps: ['liveness:1'] });
				await waitFor(() => c.textFrames.filter((f) => f.type === 'liveness').length === 1, 'liveness confirm');

				// 1. Bare liveness -> bare liveness.
				c.sendJson({ type: 'liveness' });
				await waitFor(() => c.textFrames.filter((f) => f.type === 'liveness').length === 2, 'bare reply');
				expect(c.textFrames.filter((f) => f.type === 'liveness').at(-1)).toEqual({ type: 'liveness' });

				// 2. JSON timestamped liveness -> echoed c + finite server wallEpoch s.
				const beforeJson = Date.now();
				c.sendJson({ type: 'liveness', c: 4242.5 });
				await waitFor(() => c.textFrames.filter((f) => f.type === 'liveness').length === 3, 'json clock sync reply');
				const afterJson = Date.now();
				const jsonPong = c.textFrames.filter((f) => f.type === 'liveness').at(-1);
				expect(jsonPong.c).toBe(4242.5);
				expect(typeof jsonPong.s).toBe('number');
				expect(Number.isFinite(jsonPong.s)).toBe(true);
				expect(jsonPong.s).toBeGreaterThanOrEqual(beforeJson - 5000);
				expect(jsonPong.s).toBeLessThanOrEqual(afterJson + 5000);

				// 3. Invalid c or unknown additive fields -> bare liveness (forward extensibility preserved).
				c.sendJson({ type: 'liveness', c: 'bad' });
				c.sendJson({ type: 'liveness', c: 123, extra: 1 });
				c.sendJson({ type: 'liveness', t: 1720094400000, extra: 'ok' });
				await waitFor(() => c.textFrames.filter((f) => f.type === 'liveness').length === 6, 'fallback liveness replies');
				for (const reply of c.textFrames.filter((f) => f.type === 'liveness').slice(3, 6)) {
					expect(reply).toEqual({ type: 'liveness' });
				}

				// 4. Binary 0x05 9B ping -> 17B pong.
				const beforeBin = Date.now();
				c.sendBinary(buildClockSyncPing(9876.25));
				await waitFor(() => c.binaryFrames.length === 1, 'binary 0x05 pong');
				const afterBin = Date.now();
				const parsedPong = parseClockSyncPong(c.binaryFrames[0]);
				expect(parsedPong).not.toBeNull();
				expect(parsedPong.c).toBe(9876.25);
				expect(parsedPong.s).toBeGreaterThanOrEqual(beforeBin - 5000);
				expect(parsedPong.s).toBeLessThanOrEqual(afterBin + 5000);

				// 5. Malformed binary 0x05 frames on negotiated peer are silently dropped (never forwarded to app hook).
				c.sendBinary(new Uint8Array([0x05]));
				c.sendBinary(new Uint8Array(8).fill(0x05));
				c.sendBinary(new Uint8Array(10).fill(0x05));
				const nanPing = new Uint8Array(9);
				nanPing[0] = 0x05;
				new DataView(nanPing.buffer).setFloat64(1, NaN, false);
				c.sendBinary(nanPing);

				// Follow with a valid binary ping to confirm socket stayed healthy and nothing leaked before it.
				c.sendBinary(buildClockSyncPing(111.5));
				await waitFor(() => c.binaryFrames.length === 2, 'second binary 0x05 pong');
				expect(parseClockSyncPong(c.binaryFrames[1])?.c).toBe(111.5);

				// None of the negotiated liveness / 0x05 frames reached the application message hook.
				if (surface === 'built') {
					expect(c.textFrames.filter((f) => f.topic === 'probe' && f.event === 'application')).toEqual([]);
				} else {
					expect(appMessages).toEqual([]);
				}
			} finally {
				await c.close();
			}
		});

		it('passes binary 0x05 and JSON liveness untouched to the app hook when liveness:1 was NOT negotiated', async () => {
			const c = await connectRaw(server.wsUrl, server.wsOptions);
			try {
				await waitFor(() => c.textFrames.some((f) => f.type === 'welcome'), 'welcome');
				// Negotiate hello WITHOUT liveness:1.
				c.sendJson({ type: 'hello', caps: ['batch'] });
				await pause(30);

				const ping = buildClockSyncPing(555.5);
				c.sendBinary(ping);
				c.sendJson({ type: 'liveness', c: 555.5 });

				if (surface === 'built') {
					await waitFor(
						() => c.textFrames.filter((f) => f.topic === 'probe' && f.event === 'application').length === 2,
						'built app echoes'
					);
					const echoes = c.textFrames.filter((f) => f.topic === 'probe' && f.event === 'application');
					expect(echoes[0].data.parsed).toBeNull();
					expect(echoes[0].data.raw.charCodeAt(0)).toBe(0x05);
					expect(echoes[1].data.parsed).toBe('liveness');
					expect(JSON.parse(echoes[1].data.raw)).toEqual({ type: 'liveness', c: 555.5 });
				} else {
					await waitFor(() => appMessages.length === 2, 'app hook messages');
					expect(appMessages[0].isBinary).toBe(true);
					expect(appMessages[0].bytes).toEqual(Array.from(ping));
					expect(appMessages[1].isBinary).toBe(false);
					expect(JSON.parse(appMessages[1].text)).toEqual({ type: 'liveness', c: 555.5 });
				}
				// Server must not have emitted any liveness reply or 0x05 pong.
				expect(c.textFrames.filter((f) => f.type === 'liveness')).toEqual([]);
				expect(c.binaryFrames).toEqual([]);
			} finally {
				await c.close();
			}
		});
	});
}

describe('client-clock-sync demand-driven controller', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('sends zero probes without subscribers, runs 3-probe 100ms burst + 5s steady refresh with a subscriber, and tears down cleanly', () => {
		let mono = 1000;
		const sent = [];
		let liveness = false;
		const sock = { readyState: 1, send: (data) => sent.push(data) };
		const ctrl = createClockSync(() => sock, () => liveness, { now: () => mono });

		// Liveness negotiated with zero subscribers -> zero probes, zero timers.
		liveness = true;
		ctrl.onLiveness();
		expect(sent).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);

		// First subscriber joins on already-negotiated socket -> immediate probe #1.
		const clock = createServerClock({ slewRate: 1000 });
		const unsub = ctrl.subscribe(clock);
		expect(sent).toHaveLength(1);
		expect(parseClockSyncPing(sent[0])).toEqual({ c: 1000 });

		// Feed binary pong 20ms later (server wall time = mono + 50_000, 10ms each way).
		mono = 1020;
		const pong1 = buildClockSyncPong(1000, 51_010);
		expect(ctrl.onBinary(pong1.buffer.slice(pong1.byteOffset, pong1.byteOffset + pong1.byteLength))).toBe(true);
		expect(clock.uncertainty(1020)).toBe(20);
		clock.estServerNow(1020);
		expect(clock.offset()).toBe(49_990);

		// Non-0x05 binary frame is NOT consumed by onBinary.
		expect(ctrl.onBinary(new Uint8Array([0x03, 1, 2, 0]).buffer)).toBe(false);

		// Burst probes #2 (100ms) and #3 (200ms).
		mono = 1100;
		vi.advanceTimersByTime(100);
		expect(sent).toHaveLength(2);
		expect(parseClockSyncPing(sent[1])).toEqual({ c: 1100 });

		mono = 1200;
		vi.advanceTimersByTime(100);
		expect(sent).toHaveLength(3);
		expect(parseClockSyncPing(sent[2])).toEqual({ c: 1200 });

		// No more burst probes during the 5s steady interval.
		vi.advanceTimersByTime(4999);
		expect(sent).toHaveLength(3);

		// Steady probe #4 at +5000ms.
		mono = 6200;
		vi.advanceTimersByTime(1);
		expect(sent).toHaveLength(4);
		expect(parseClockSyncPing(sent[3])).toEqual({ c: 6200 });

		// JSON timestamped pong also seeds the clock (RTT = 10ms -> tighter uncertainty).
		mono = 6210;
		ctrl.onPong(6200, 56_205);
		expect(clock.uncertainty(6210)).toBe(10);

		// Guard: recvMono < c (regressed or spoofed future c) and non-finite inputs are ignored.
		ctrl.onPong(99_999, 150_000);
		ctrl.onPong(NaN, 56_205);
		ctrl.onPong(6200, Infinity);
		expect(clock.uncertainty(6210)).toBe(10);

		// Unsubscribe last subscriber -> timers cleared immediately (zero leaked timers).
		unsub();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(20_000);
		expect(sent).toHaveLength(4);
	});

	it('stamps probes with the clock that a changed wall time leaves alone', () => {
		setClientEnv({ clock: { now: () => 5, monotonic: () => 1000 } });
		try {
			const sent = [], seeds = [];
			const sock = { readyState: 1, send: (data) => sent.push(data) };
			const ctrl = createClockSync(() => sock, () => true);
			const unsub = ctrl.subscribe({ seed: (...args) => seeds.push(args) });
			expect(parseClockSyncPing(sent[0])).toEqual({ c: 1000 });
			ctrl.onPong(1000, 70_000);
			expect(seeds).toEqual([[70_000, 1000, 1000]]);
			unsub();
		} finally {
			resetClientEnv();
		}
	});

	it('stops timers on socket close and restarts burst on reconnect liveness confirmation', () => {
		let mono = 500;
		const sent = [];
		let liveness = false;
		const sock = { readyState: 1, send: (data) => sent.push(data) };
		const ctrl = createClockSync(() => sock, () => liveness, { now: () => mono });

		const clock = createServerClock();
		const unsub = ctrl.subscribe(clock);
		// Not negotiated yet -> zero probes.
		expect(sent).toHaveLength(0);

		// Liveness negotiated -> burst starts.
		liveness = true;
		ctrl.onLiveness();
		expect(sent).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(1);

		// Socket closes -> timers torn down immediately.
		liveness = false;
		ctrl.onClose();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(10_000);
		expect(sent).toHaveLength(1);

		// Reconnected socket confirms liveness again -> fresh burst begins.
		mono = 2000;
		liveness = true;
		ctrl.onLiveness();
		expect(sent).toHaveLength(2);
		expect(parseClockSyncPing(sent[1])).toEqual({ c: 2000 });

		unsub();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('refcounts both distinct clocks and same-clock double subscriptions cleanly', () => {
		let mono = 1000;
		const sent = [];
		const sock = { readyState: 1, send: (data) => sent.push(data) };
		const ctrl = createClockSync(() => sock, () => true, { now: () => mono });

		// Two distinct clocks sharing one controller.
		const clockA = createServerClock({ slewRate: 1000 });
		const clockB = createServerClock({ slewRate: 1000 });
		const unsubA = ctrl.subscribe(clockA);
		const unsubB = ctrl.subscribe(clockB);
		expect(sent).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(1);

		mono = 1010;
		const pong = buildClockSyncPong(1000, 51_005);
		expect(ctrl.onBinary(pong.buffer.slice(pong.byteOffset, pong.byteOffset + pong.byteLength))).toBe(true);
		expect(clockA.uncertainty(1010)).toBe(10);
		expect(clockB.uncertainty(1010)).toBe(10);

		// Unsubscribing clockA keeps timers running for clockB.
		unsubA();
		unsubA(); // idempotent
		expect(vi.getTimerCount()).toBe(1);
		mono = 1100;
		vi.advanceTimersByTime(100);
		expect(sent).toHaveLength(2);

		// Unsubscribing clockB clears timers.
		unsubB();
		expect(vi.getTimerCount()).toBe(0);

		// Same clock subscribed twice: first unsub keeps sync running until second unsub.
		const clockC = createServerClock({ slewRate: 1000 });
		const u1 = ctrl.subscribe(clockC);
		const u2 = ctrl.subscribe(clockC);
		expect(sent).toHaveLength(3);
		expect(vi.getTimerCount()).toBe(1);

		u1();
		u1(); // idempotent - must not remove u2's entry!
		expect(vi.getTimerCount()).toBe(1);
		mono = 1200;
		vi.advanceTimersByTime(100);
		expect(sent).toHaveLength(4);

		u2();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(10_000);
		expect(sent).toHaveLength(4);
	});

	it('contains throwing sock.send without wedging running state so probing can restart', () => {
		let mono = 1000;
		let shouldThrow = true;
		const sent = [];
		const sock = {
			readyState: 1,
			send(data) {
				if (shouldThrow) throw new Error('transport send failed');
				sent.push(data);
			}
		};
		const ctrl = createClockSync(() => sock, () => true, { now: () => mono });
		const clock = createServerClock();

		// First attempt throws inside sock.send: contained, no timer leaked, running reset to false.
		const unsub1 = ctrl.subscribe(clock);
		expect(sent).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);

		// Once transport recovers, onLiveness() restarts probing (proves running was NOT wedged true).
		shouldThrow = false;
		mono = 1500;
		ctrl.onLiveness();
		expect(sent).toHaveLength(1);
		expect(parseClockSyncPing(sent[0])).toEqual({ c: 1500 });
		expect(vi.getTimerCount()).toBe(1);

		// Also verify recovery via subscribe() after a mid-burst send throw.
		shouldThrow = true;
		mono = 1600;
		vi.advanceTimersByTime(100);
		expect(vi.getTimerCount()).toBe(0);

		shouldThrow = false;
		mono = 2000;
		const clock2 = createServerClock();
		const unsub2 = ctrl.subscribe(clock2);
		expect(sent).toHaveLength(2);
		expect(parseClockSyncPing(sent[1])).toEqual({ c: 2000 });
		expect(vi.getTimerCount()).toBe(1);

		unsub1();
		unsub2();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('contains a throwing clock.seed listener so sibling subscribers still receive samples', () => {
		let mono = 1000;
		const sock = { readyState: 1, send() {} };
		const ctrl = createClockSync(() => sock, () => true, { now: () => mono });

		const throwingClock = {
			seed() {
				throw new Error('bad clock subscriber');
			}
		};
		const healthyClock = createServerClock({ slewRate: 1000 });
		const u1 = ctrl.subscribe(throwingClock);
		const u2 = ctrl.subscribe(healthyClock);

		mono = 1012;
		const pong = buildClockSyncPong(1000, 61_006);
		expect(() => ctrl.onBinary(pong.buffer.slice(pong.byteOffset, pong.byteOffset + pong.byteLength))).not.toThrow();
		expect(healthyClock.uncertainty(1012)).toBe(12);
		healthyClock.estServerNow(1012);
		expect(healthyClock.offset()).toBe(59_994);

		u1();
		u2();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('ignores 0x05 binary frames and returns false in onBinary while liveness:1 is not negotiated', () => {
		let mono = 1000;
		let liveness = false;
		const sock = { readyState: 1, send() {} };
		const ctrl = createClockSync(() => sock, () => liveness, { now: () => mono });
		const clock = createServerClock({ slewRate: 1000 });
		const unsub = ctrl.subscribe(clock);

		mono = 1010;
		const pong = buildClockSyncPong(1000, 71_005);
		const buf = pong.buffer.slice(pong.byteOffset, pong.byteOffset + pong.byteLength);
		// Unnegotiated: must NOT consume 0x05 and must NOT seed the clock.
		expect(ctrl.onBinary(buf)).toBe(false);
		expect(clock.estServerNow(1010)).toBe(null);

		// Once liveness:1 is negotiated, onBinary consumes 0x05 and seeds the clock.
		liveness = true;
		ctrl.onLiveness();
		expect(ctrl.onBinary(buf)).toBe(true);
		expect(clock.uncertainty(1010)).toBe(10);

		unsub();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('client-connection + smooth/client demand-driven clock sync wiring', () => {
	let prevWebSocket;
	let prevWindow;
	let prevDocument;

	class MockWebSocket {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
		static instances = [];
		constructor(url) {
			this.url = url;
			this.readyState = MockWebSocket.CONNECTING;
			this.binaryType = 'blob';
			this.sent = [];
			MockWebSocket.instances.push(this);
			queueMicrotask(() => {
				if (this.readyState === MockWebSocket.CONNECTING) {
					this.readyState = MockWebSocket.OPEN;
					this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
				}
			});
		}
		send(data) { this.sent.push(data); }
		close(code = 1000, reason = '') {
			this.readyState = MockWebSocket.CLOSED;
			this.onclose?.({ code, reason });
		}
		deliver(data) { this.onmessage?.({ data }); }
	}

	beforeEach(() => {
		prevWebSocket = globalThis.WebSocket;
		prevWindow = globalThis.window;
		prevDocument = globalThis.document;
		MockWebSocket.instances = [];
		globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
		globalThis.window = /** @type {any} */ ({
			location: { protocol: 'http:', host: 'localhost:5173' },
			addEventListener() {},
			removeEventListener() {}
		});
		globalThis.document = /** @type {any} */ ({
			hidden: false,
			addEventListener() {},
			removeEventListener() {}
		});
	});

	afterEach(async () => {
		const clientModule = await import('../src/client.js');
		try { clientModule.connect().close(); } catch { /* none */ }
		if (prevWebSocket === undefined) delete globalThis.WebSocket;
		else globalThis.WebSocket = prevWebSocket;
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
		if (prevDocument === undefined) delete globalThis.document;
		else globalThis.document = prevDocument;
	});

	it('sends zero 0x05 probes on plain connect() and activates probes only when smooth channel subscribes', async () => {
		const clientModule = await import('../src/client.js');
		const { createSmoothChannel } = await import('../src/plugins/smooth/client.js');

		clientModule.connect({ url: 'ws://localhost:5173/ws' });
		await pause(10);
		const sock = MockWebSocket.instances.at(-1);

		// Confirm liveness:1 on plain connect() -> zero 0x05 probes sent.
		sock.deliver(JSON.stringify({ type: 'liveness' }));
		await pause(150);
		const binaryPingsBefore = sock.sent.filter((m) => m instanceof Uint8Array && m[0] === 0x05);
		expect(binaryPingsBefore).toHaveLength(0);

		// Subscribe a smooth channel -> demand-driven 0x05 ping fires immediately and seeds the channel clock.
		const ch = createSmoothChannel({
			apply: (s) => s,
			initial: { x: 0, y: 0 },
			transport: {
				sendCommand() {},
				// Omit server time from sync reply so the ONLY clock seed comes from the 0x05 pong.
				sync: () => Promise.resolve({ topic: 'arena', you: 'p1', ack: 0, states: [] })
			}
		});
		await pause(10);
		const binaryPingsAfter = sock.sent.filter((m) => m instanceof Uint8Array && m[0] === 0x05);
		expect(binaryPingsAfter.length).toBeGreaterThanOrEqual(1);

		const parsedPing = parseClockSyncPing(binaryPingsAfter[0]);
		expect(parsedPing).not.toBeNull();
		const serverStamp = Date.now() + 5000;
		const pong = buildClockSyncPong(parsedPing.c, serverStamp);
		sock.deliver(pong.buffer.slice(pong.byteOffset, pong.byteOffset + pong.byteLength));

		// Smooth channel's clock is now seeded from the 0x05 pong.
		expect(ch.stats().clockSynced).toBe(true);
		// Reading applies nothing, only a painted frame does.
		expect(Math.abs(ch.now() - serverStamp)).toBeLessThan(2500);
		expect(ch.clockOffset).toBeNull();

		ch.destroy();
	});
});
