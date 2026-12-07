// Backpressure-safe close frame delivery.
//
// In uWebSockets.js, `ws.end(code, reason)` drops the close frame when
// `ws.getBufferedAmount()` is at or near `maxBackpressure`, sending only a
// TCP FIN so the client sees 1006 instead of 4429, 4403, 1013, 1008, etc.
// These tests verify:
//   1. Unit semantics of `guardCloseFrames`, `flushPendingClose`,
//      `clearPendingClose`, `isClosePending`, `isDeferredRecoveryClose`, and
//      `sendControl` while pending-close.
//   2. Config-guard validation of `closeDrainTimeoutMs` across surfaces.
//   3. End-to-end behavior on the REAL built `closebackpressure` production
//      handler driven in-process (open -> backpressured end(4429/4403/1013) ->
//      blocked sends/messages/subscribes -> drain -> exact native end, plus
//      never-draining bounded forced close and zero timer leaks).

import { describe, it, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	guardCloseFrames,
	isClosePending,
	isDeferredRecoveryClose,
	clearPendingClose,
	flushPendingClose,
	DEFAULT_CLOSE_DRAIN_TIMEOUT_MS
} from '../src/runtime/utils/close-frame.js';
import { guardSocketSubscribe, subscribeToCohort } from '../src/runtime/utils/subscription-topics.js';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { WS_COHORT_JOIN, WS_PLATFORM, WS_SUBSCRIPTIONS, setSubscriptionAccountingHook } from '../src/runtime/utils.js';
import { attemptTrackedSubscribe, trackedSubscribe } from '../src/subscriptions.js';
import { serializeWsOptions } from '../src/index.js';
import { createTestServer } from '../src/testing.js';
import { createInMemoryApp, createInMemoryUwsHelpers, createScheduler, createFaultEngine, createSeededRng } from '../src/sim.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS } from './helpers/real-runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const describeUWS = hasUWS ? describe : describe.skip;

afterEach(() => {
	vi.useRealTimers();
});

function createProtoSocket({ buffered = 0, topics = [], userData = {}, onNativeClose } = {}) {
	const events = [];
	const topicSet = new Set(topics);
	class FakeUwsSocket {
		getUserData() { return userData; }
		getBufferedAmount() { return this._buffered; }
		send(payload, isBinary, compress) {
			events.push({ op: 'send', payload, isBinary, compress });
			return 1;
		}
		subscribe(topic) {
			events.push({ op: 'subscribe', topic });
			topicSet.add(topic);
			return true;
		}
		unsubscribe(topic) {
			events.push({ op: 'unsubscribe', topic });
			return topicSet.delete(topic);
		}
		getTopics() {
			return [...topicSet];
		}
		end(...args) {
			events.push({
				op: 'end',
				args,
				recoveryActive: isDeferredRecoveryClose(this)
			});
		}
		close() {
			events.push({
				op: 'close',
				recoveryActive: isDeferredRecoveryClose(this)
			});
			onNativeClose?.(this);
		}
	}
	const ws = new FakeUwsSocket();
	ws._buffered = buffered;
	return { ws, events, topicSet, FakeUwsSocket };
}

describe('guardCloseFrames backpressure deferral', () => {
	it('sends non-backpressured closes synchronously with zero timers', () => {
		vi.useFakeTimers();
		const { ws, events } = createProtoSocket({ buffered: 0 });
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });

		ws.end(4429, 'control frame budget exhausted');
		expect(isClosePending(ws)).toBe(false);
		expect(events).toEqual([{ op: 'end', args: [4429, 'control frame budget exhausted'], recoveryActive: false }]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('sends synchronously when buffered + close frame stays strictly below maxBackpressure', () => {
		vi.useFakeTimers();
		// 4403 + 'session_revoked' = 4 + 15 = 19 bytes; 4000 + 19 = 4019 < 4096
		const { ws, events } = createProtoSocket({ buffered: 4000 });
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });

		ws.end(4403, 'session_revoked');
		expect(isClosePending(ws)).toBe(false);
		expect(events).toEqual([{ op: 'end', args: [4403, 'session_revoked'], recoveryActive: false }]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reserves TLS framing headroom when isTls is true', () => {
		vi.useFakeTimers();
		// 4040 + 19 = 4059 (< 4096 plain), but + 64 TLS headroom = 4123 >= 4096
		const { ws, events } = createProtoSocket({ buffered: 4040 });
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500, isTls: true });

		ws.end(4403, 'session_revoked');
		expect(isClosePending(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'end')).toHaveLength(0);

		ws._buffered = 2000;
		expect(flushPendingClose(ws)).toBe(true);
		expect(isClosePending(ws)).toBe(false);
		expect(events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [4403, 'session_revoked'], recoveryActive: false }
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		[4429, 'control frame budget exhausted'],
		[4403, 'session_revoked'],
		[1013, 'try again later']
	])('defers backpressured close %i until drain clears headroom and blocks sends/topics', (code, reason) => {
		vi.useFakeTimers();
		const { ws, events, topicSet } = createProtoSocket({
			buffered: 8192,
			topics: ['room:alpha', 'room:beta']
		});
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 400 });

		ws.end(code, reason);

		// Marked closing immediately: native end has NOT fired yet, topics are
		// unsubscribed from C++ TopicTree, and new sends/subscribes are refused.
		expect(isClosePending(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'end')).toHaveLength(0);
		expect(topicSet.size).toBe(0);
		expect(ws.send('blocked', false, false)).toBe(2);
		expect(ws.subscribe('room:gamma')).toBe(false);
		expect(events.filter((e) => e.op === 'send')).toHaveLength(0);
		expect(events.filter((e) => e.op === 'subscribe')).toHaveLength(0);
		// Guard properties stay non-enumerable on uWS userData object.
		expect(Object.keys(ws).filter((k) => k === 'end' || k === 'send' || k === 'subscribe' || k === 'close')).toEqual([]);

		// Partial drain still above threshold keeps the close deferred.
		ws._buffered = 4096;
		expect(flushPendingClose(ws)).toBe(true);
		expect(isClosePending(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'end')).toHaveLength(0);

		// Draining below threshold clears timer and dispatches exact native end().
		ws._buffered = 1024;
		expect(flushPendingClose(ws)).toBe(true);
		expect(isClosePending(ws)).toBe(false);
		expect(events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [code, reason], recoveryActive: false }
		]);
		expect(vi.getTimerCount()).toBe(0);

		// Subsequent drain call returns false once no close is pending.
		expect(flushPendingClose(ws)).toBe(false);
	});

	it('preserves recovery close attribution across deferred native end dispatch', () => {
		vi.useFakeTimers();
		const { ws, events } = createProtoSocket({ buffered: 8192 });
		let recovery = true;
		guardCloseFrames(ws, {
			maxBackpressure: 4096,
			closeDrainTimeoutMs: 500,
			isRecoveryClose: () => recovery
		});

		ws.end(1013);
		// Caller clears its synchronous recovery marker after ws.end() returns.
		recovery = false;
		expect(isDeferredRecoveryClose(ws)).toBe(false);

		ws._buffered = 0;
		expect(flushPendingClose(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [1013], recoveryActive: true }
		]);
		expect(isDeferredRecoveryClose(ws)).toBe(false);
	});

	it('forcefully closes an unresponsive peer after closeDrainTimeoutMs with zero leak', () => {
		vi.useFakeTimers();
		const { ws, events } = createProtoSocket({ buffered: 8192 });
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 350 });

		ws.end(4429, 'control frame budget exhausted');
		expect(isClosePending(ws)).toBe(true);

		vi.advanceTimersByTime(349);
		expect(isClosePending(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'close')).toHaveLength(0);

		vi.advanceTimersByTime(1);
		expect(isClosePending(ws)).toBe(false);
		expect(events.filter((e) => e.op === 'end')).toHaveLength(0);
		expect(events.filter((e) => e.op === 'close')).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('is idempotent on repeat end() and still validates invalid codes synchronously', () => {
		vi.useFakeTimers();
		const { ws, events } = createProtoSocket({ buffered: 8192 });
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });

		ws.end(4403, 'session_revoked');
		// Invalid code still throws TypeError synchronously.
		expect(() => ws.end(1006, 'bad')).toThrow(TypeError);
		// Second valid end() is a no-op that preserves the original code & reason.
		ws.end(1001, 'later');
		expect(vi.getTimerCount()).toBe(1);

		ws._buffered = 0;
		flushPendingClose(ws);
		expect(events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [4403, 'session_revoked'], recoveryActive: false }
		]);
	});

	it('cancels the deadline timer immediately on ws.close() or peer disconnect (clearPendingClose)', () => {
		vi.useFakeTimers();
		const first = createProtoSocket({ buffered: 8192 });
		guardCloseFrames(first.ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });
		first.ws.end(4429);
		expect(vi.getTimerCount()).toBe(1);
		first.ws.close();
		expect(isClosePending(first.ws)).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		expect(first.events.filter((e) => e.op === 'close')).toHaveLength(1);

		const second = createProtoSocket({ buffered: 8192 });
		guardCloseFrames(second.ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });
		second.ws.end(1013);
		expect(vi.getTimerCount()).toBe(1);
		clearPendingClose(second.ws);
		expect(isClosePending(second.ws)).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(1000);
		expect(second.events.filter((e) => e.op === 'close')).toHaveLength(0);
	});

	it('skips deferral when maxBackpressure is 0 (unlimited)', () => {
		vi.useFakeTimers();
		const { ws, events } = createProtoSocket({ buffered: 999999 });
		guardCloseFrames(ws, { maxBackpressure: 0, closeDrainTimeoutMs: 500 });
		ws.end(4429);
		expect(isClosePending(ws)).toBe(false);
		expect(events).toEqual([{ op: 'end', args: [4429], recoveryActive: false }]);
	});

	it('snapshots mutable Uint8Array close reasons so caller buffer reuse cannot mutate the deferred frame', () => {
		vi.useFakeTimers();
		const { ws, events } = createProtoSocket({ buffered: 8192 });
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });

		const reasonBuf = Buffer.from('session_revoked');
		ws.end(4403, reasonBuf);
		expect(isClosePending(ws)).toBe(true);

		// Mutate the caller's buffer immediately after ws.end() returns.
		reasonBuf.fill(0x58); // 'XXXXXXXXXXXXXXX'

		ws._buffered = 0;
		expect(flushPendingClose(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [4403, 'session_revoked'], recoveryActive: false }
		]);

		// Leading UTF-8 BOM in binary reasons is preserved verbatim across deferral.
		const bom = createProtoSocket({ buffered: 8192 });
		guardCloseFrames(bom.ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });
		const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('revoked')]);
		bom.ws.end(4403, bomBuf);
		bomBuf.fill(0x58);
		bom.ws._buffered = 0;
		expect(flushPendingClose(bom.ws)).toBe(true);
		expect(bom.events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [4403, '\uFEFFrevoked'], recoveryActive: false }
		]);
	});

	it('preserves recovery close attribution when closeDrainTimeoutMs escalates to native close()', () => {
		vi.useFakeTimers();
		const { ws, events } = createProtoSocket({ buffered: 8192 });
		let recovery = true;
		guardCloseFrames(ws, {
			maxBackpressure: 4096,
			closeDrainTimeoutMs: 200,
			isRecoveryClose: () => recovery
		});

		ws.end(1013, 'resync');
		recovery = false;
		expect(isDeferredRecoveryClose(ws)).toBe(false);

		vi.advanceTimersByTime(200);
		expect(isClosePending(ws)).toBe(false);
		expect(events.filter((e) => e.op === 'close')).toEqual([
			{ op: 'close', recoveryActive: true }
		]);
		expect(isDeferredRecoveryClose(ws)).toBe(false);
	});
});

describe('pending-close interaction with cohort subscriptions, async subscribes, and deliveryAuthorization', () => {
	it('blocks subscribeToCohort and guardedSubscribe while a socket is pending-close', () => {
		vi.useFakeTimers();
		const { ws, events, topicSet } = createProtoSocket({ buffered: 8192, topics: ['room:1'] });
		guardSocketSubscribe(ws);
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });

		ws.end(4429, 'budget');
		expect(isClosePending(ws)).toBe(true);
		expect(topicSet.size).toBe(0);

		expect(subscribeToCohort(ws, 'room:1\0bin')).toBe(false);
		expect(subscribeToCohort(ws, 'room:1\0json')).toBe(false);
		expect(ws.subscribe('room:2')).toBe(false);
		expect(events.filter((e) => e.op === 'subscribe')).toHaveLength(0);
		expect(topicSet.size).toBe(0);
	});

	it('refuses tracked subscribe attempts during a real guardCloseFrames pending close without accounting membership', () => {
		vi.useFakeTimers();
		const subscriptions = new Set();
		const cohortJoin = vi.fn();
		const userData = {
			[WS_SUBSCRIPTIONS]: subscriptions,
			[WS_PLATFORM]: { [WS_COHORT_JOIN]: cohortJoin }
		};
		const { ws, events, topicSet } = createProtoSocket({ buffered: 8192, userData });
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });
		let total = 0;
		setSubscriptionAccountingHook((delta) => { total += delta; });
		try {
			ws.end(4429, 'budget');
			expect(isClosePending(ws)).toBe(true);

			expect(attemptTrackedSubscribe(ws, 'room:2')).toEqual({ ok: false, reason: 'closed' });
			expect(trackedSubscribe(ws, 'room:2')).toBe(false);
			expect(subscriptions.size).toBe(0);
			expect(cohortJoin).not.toHaveBeenCalled();
			expect(total).toBe(0);
			expect(topicSet.size).toBe(0);
			expect(events.filter((e) => e.op === 'subscribe')).toHaveLength(0);

			// Wrapping ws.subscribe after deferClose still reports closed via isClosePending.
			const blocked = ws.subscribe;
			ws.subscribe = function wrapped(topic) { return blocked.call(this, topic); };
			expect(attemptTrackedSubscribe(ws, 'room:wrapped')).toEqual({ ok: false, reason: 'closed' });

			// Pending-close at the per-connection cap reports closed, not subscription-cap.
			Object.defineProperty(subscriptions, 'size', { value: 65536, configurable: true });
			expect(attemptTrackedSubscribe(ws, 'room:at-cap')).toEqual({ ok: false, reason: 'closed' });
		} finally {
			setSubscriptionAccountingHook(null);
			clearPendingClose(ws);
		}
	});

	it('prevents deliveryAuthorization with closeOnOverflow from destroying a deferred close frame', async () => {
		vi.useFakeTimers();
		let resolvePolicy = null;
		const policyPromise = new Promise((r) => { resolvePolicy = r; });
		const deniedReports = [];
		const failedReports = [];
		const gate = createDeliveryAuthorization({
			maxPendingBytes: 100,
			closeOnOverflow: true,
			timeoutMs: 80,
			onDenied: (_ws, code) => deniedReports.push(code),
			onFailed: (_ws, reason, _err, code) => failedReports.push({ reason, code })
		});
		gate.configure(() => policyPromise);

		const { ws, events } = createProtoSocket({ buffered: 0 });
		guardCloseFrames(ws, {
			maxBackpressure: 4096,
			closeDrainTimeoutMs: 500,
			isRecoveryClose: (s) => gate.isRecoveryClose(s),
			onDeferClose: (s) => gate.cancelPending(s)
		});

		// Park an async delivery decision on the socket.
		expect(gate.send(ws, '{"topic":"chat","event":"msg","data":"hi"}')).toBe(0);
		expect(gate.pendingBytes(ws)).toBeGreaterThan(0);

		// Saturate transport buffer and issue a backpressured close (4429).
		ws._buffered = 8192;
		ws.end(4429, 'control frame budget exhausted');
		expect(isClosePending(ws)).toBe(true);
		expect(gate.pendingBytes(ws)).toBe(0);

		// Subsequent sends/controls over maxPendingBytes MUST return 2 without
		// scheduling ws.close() even though closeOnOverflow is true.
		let droppedSend = false;
		let droppedControl = false;
		const sendReceipt = { held: false, status: null, onDrop() { droppedSend = true; } };
		const ctrlReceipt = { held: false, status: null, onDrop() { droppedControl = true; } };
		expect(gate.send(ws, 'x'.repeat(500), false, false, null, null, sendReceipt)).toBe(2);
		expect(gate.sendReplaceable(ws, 'y'.repeat(500))).toBe(2);
		expect(gate.control(ws, 'z'.repeat(500), false, ctrlReceipt)).toBe(2);
		expect(droppedSend).toBe(true);
		expect(sendReceipt.status).toBe(2);
		expect(droppedControl).toBe(true);
		expect(ctrlReceipt.status).toBe(2);

		// Duplicate end / endForRecovery are no-ops once close is pending.
		gate.end(ws, 1001, 'Server draining');
		gate.endForRecovery(ws, 'Resync required');

		// Flush deferred microtasks + exceed policy timeoutMs (80ms) + resolve
		// the abandoned policy with denial: NONE may emit 1013/1011 or close().
		await Promise.resolve();
		vi.advanceTimersByTime(150);
		resolvePolicy(false);
		await Promise.resolve();
		await Promise.resolve();

		expect(events.filter((e) => e.op === 'close')).toHaveLength(0);
		expect(events.filter((e) => e.op === 'end')).toHaveLength(0);
		expect(deniedReports).toEqual([]);
		expect(failedReports).toEqual([]);

		// Draining delivers the original 4429 close frame intact!
		ws._buffered = 0;
		expect(gate.drain(ws)).toBe(false);
		expect(flushPendingClose(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [4429, 'control frame budget exhausted'], recoveryActive: false }
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('suppresses deliveryAuthorization fail/timeout even without an onDeferClose hook', async () => {
		vi.useFakeTimers();
		const gate = createDeliveryAuthorization({
			maxPendingBytes: 100,
			closeOnOverflow: true,
			timeoutMs: 80
		});
		gate.configure(() => new Promise(() => {}));

		const { ws, events } = createProtoSocket({ buffered: 0 });
		// Deliberately omit onDeferClose to verify deliveryAuthorization's direct isClosePending guards.
		guardCloseFrames(ws, { maxBackpressure: 4096, closeDrainTimeoutMs: 500 });

		expect(gate.send(ws, '{"topic":"chat","event":"msg","data":"hi"}')).toBe(0);
		ws._buffered = 8192;
		ws.end(4403, 'session_revoked');
		expect(isClosePending(ws)).toBe(true);

		expect(gate.send(ws, 'x'.repeat(500))).toBe(2);
		vi.advanceTimersByTime(150);
		await Promise.resolve();

		expect(events.filter((e) => e.op === 'close')).toHaveLength(0);
		expect(events.filter((e) => e.op === 'end')).toHaveLength(0);

		ws._buffered = 0;
		expect(flushPendingClose(ws)).toBe(true);
		expect(events.filter((e) => e.op === 'end')).toEqual([
			{ op: 'end', args: [4403, 'session_revoked'], recoveryActive: false }
		]);
	});

	it('invokes receipt.onDrop at most once when deferred control() lands after socket enters pending-close', () => {
		vi.useFakeTimers();
		let dropCalls = 0;
		const ctrlReceipt = { held: false, status: null, onDrop() { dropCalls++; } };
		const gate = createDeliveryAuthorization({ maxPendingBytes: 4096, closeOnOverflow: false });
		const { ws } = createProtoSocket({ buffered: 0 });
		guardCloseFrames(ws, {
			maxBackpressure: 4096,
			closeDrainTimeoutMs: 500,
			onDeferClose: (s) => gate.cancelPending(s)
		});

		gate.configure(() => {
			// While inPolicy > 0, queue a deferred control frame AND defer-close the socket
			// before the enclosing operation finishes and drains queued deferred calls.
			expect(gate.control(ws, '{"type":"ping"}', false, ctrlReceipt)).toBe(0);
			ws._buffered = 8192;
			ws.end(4429, 'budget');
			return true;
		});

		expect(gate.send(ws, '{"topic":"chat","event":"msg","data":"hi"}')).toBe(2);
		expect(isClosePending(ws)).toBe(true);
		expect(ctrlReceipt.status).toBe(2);
		expect(dropCalls).toBe(1);
	});

	function createProtoTestApp() {
		let wsBehavior = null;
		const sockets = new Set();
		const app = {
			ws(_pattern, behavior) { wsBehavior = behavior; return app; },
			get() { return app; },
			head() { return app; },
			post() { return app; },
			any() { return app; },
			listen(_host, _port, cb) {
				if (typeof _port === 'function') _port({});
				else cb?.({});
				return app;
			},
			publish(topic, payload, isBinary, compress) {
				let delivered = false;
				for (const ws of sockets) {
					if (ws.isSubscribed(topic)) {
						ws.send(payload, isBinary, compress);
						delivered = true;
					}
				}
				return delivered;
			},
			numSubscribers(topic) {
				let n = 0;
				for (const ws of sockets) if (ws.isSubscribed(topic)) n++;
				return n;
			},
			connectProto({ simulateNativeClose = false } = {}) {
				const headers = {
					host: '127.0.0.1:3000',
					upgrade: 'websocket',
					connection: 'Upgrade',
					'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
					'sec-websocket-version': '13',
					origin: 'http://127.0.0.1:3000'
				};
				const ipBytes = Buffer.from('127.0.0.1');
				let upgradedUd = null;
				const req = {
					getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
					forEach: (fn) => { for (const [k, v] of Object.entries(headers)) fn(k, v); },
					getUrl: () => '/ws',
					getQuery: () => '',
					getMethod: () => 'get'
				};
				const res = {
					cork(fn) { fn(); return this; },
					writeStatus() { return this; },
					writeHeader() { return this; },
					end() { return this; },
					onAborted() { return this; },
					getRemoteAddressAsText() { return ipBytes.buffer.slice(ipBytes.byteOffset, ipBytes.byteOffset + ipBytes.byteLength); },
					getProxiedRemoteAddressAsText() { return new ArrayBuffer(0); },
					upgrade(ud) { upgradedUd = ud; }
				};
				wsBehavior.upgrade(res, req, {});
				const sock = createProtoSocket({
					buffered: 0,
					userData: upgradedUd,
					onNativeClose: simulateNativeClose ? () => finishClose(1006) : undefined
				});
				function finishClose(code = 1000) {
					sockets.delete(sock.ws);
					wsBehavior.close(sock.ws, code, new ArrayBuffer(0));
				}
				sock.FakeUwsSocket.prototype.isSubscribed = function isSubscribed(t) { return sock.topicSet.has(t); };
				sock.FakeUwsSocket.prototype.cork = function cork(fn) { return fn(); };
				sock.FakeUwsSocket.prototype.getRemoteAddressAsText = function getRemoteAddressAsText() {
					return ipBytes.buffer.slice(ipBytes.byteOffset, ipBytes.byteOffset + ipBytes.byteLength);
				};
				sockets.add(sock.ws);
				wsBehavior.open(sock.ws);
				return {
					...sock,
					drain() { wsBehavior.drain(sock.ws); },
					deliverMessage(obj) {
						const buf = Buffer.from(JSON.stringify(obj));
						wsBehavior.message(sock.ws, buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), false);
					},
					finishClose
				};
			}
		};
		const uws = {
			us_listen_socket_close() {},
			us_socket_local_port() { return 12345; }
		};
		return { app, uws };
	}

	it('reports explicit server close intent at the createTestServer drain deadline', async () => {
		const { app, uws } = createProtoTestApp();
		const closeCalls = [];
		const server = await createTestServer({
			__app: app,
			__uws: uws,
			maxBackpressure: 4096,
			closeDrainTimeoutMs: 200,
			handler: {
				close(_ws, ctx) {
					expect(ctx.message).toBeInstanceOf(ArrayBuffer);
					closeCalls.push({ code: ctx.code, reason: Buffer.from(ctx.message).toString('utf8') });
				}
			}
		});
		vi.useFakeTimers();
		try {
			const requests = [
				{ code: 4429, reason: 'control frame budget exhausted' },
				{ code: 4403, reason: 'session_revoked' },
				{ code: 1013, reason: 'try again later' }
			];
			const sockets = requests.map(({ code, reason }) => {
				const conn = app.connectProto({ simulateNativeClose: true });
				conn.ws._buffered = 8192;
				const reasonBytes = Buffer.from(reason);
				conn.ws.end(code, reasonBytes);
				reasonBytes.fill(0x58);
				conn.ws.end(1000, 'later request');
				return conn;
			});
			vi.advanceTimersByTime(199);
			expect(closeCalls).toEqual([]);

			vi.advanceTimersByTime(1);
			expect(closeCalls).toEqual(requests);
			for (const { ws, events } of sockets) {
				expect(events.filter((event) => event.op === 'close')).toHaveLength(1);
				expect(events.filter((event) => event.op === 'end')).toHaveLength(0);
				expect(isClosePending(ws)).toBe(false);
			}

			const peer = app.connectProto({ simulateNativeClose: true });
			peer.ws._buffered = 8192;
			peer.ws.end(4403, 'session_revoked');
			peer.finishClose(1006);
			const empty = app.connectProto({ simulateNativeClose: true });
			empty.ws._buffered = 8192;
			empty.ws.end();
			vi.advanceTimersByTime(200);
			expect(closeCalls).toEqual([
				...requests, { code: 1006, reason: '' }, { code: 1006, reason: '' }
			]);
			expect(peer.events.filter((event) => event.op === 'close')).toHaveLength(0);
		} finally {
			await server.close();
		}
	});

	it('aborts in-flight async subscribe (platform & wire) on createTestServer when socket enters pending-close', async () => {
		const { app, uws } = createProtoTestApp();
		let resolveGate = null;
		const gateEntered = new Promise((r) => { resolveGate = r; });
		let finishHook = null;
		const hookDeferred = new Promise((r) => { finishHook = r; });

		const server = await createTestServer({
			__app: app,
			__uws: uws,
			maxBackpressure: 4096,
			closeDrainTimeoutMs: 500,
			handler: {
				async subscribe() {
					resolveGate();
					await hookDeferred;
					return true;
				}
			}
		});
		try {
			const conn = app.connectProto();

			// Start an async programmatic subscribe AND an async wire subscribe that
			// both pause inside the subscribe hook.
			const subPromise = server.platform.subscribe(conn.ws, 'room:pending');
			await gateEntered;

			// Saturate outbound buffer above maxBackpressure and defer close 4429.
			conn.ws._buffered = 8192;
			conn.ws.end(4429, 'control frame budget exhausted');
			expect(isClosePending(conn.ws)).toBe(true);

			// Release the subscribe hook now that the socket is pending-close.
			finishHook();
			await subPromise;

			// Socket MUST NOT be subscribed logically or natively, and MUST NOT join cohorts.
			expect(conn.ws.getUserData()[WS_SUBSCRIPTIONS].has('room:pending')).toBe(false);
			expect(conn.topicSet.size).toBe(0);
			expect(isClosePending(conn.ws)).toBe(true);

			// Draining delivers the original 4429 close frame cleanly.
			conn.ws._buffered = 0;
			conn.drain();
			expect(isClosePending(conn.ws)).toBe(false);
			expect(conn.events.filter((e) => e.op === 'end')).toEqual([
				{ op: 'end', args: [4429, 'control frame budget exhausted'], recoveryActive: false }
			]);
			conn.finishClose(4429);

			// Also verify the wire `subscribe` async landing aborts cleanly on pending-close.
			let resolveWireGate = null;
			const wireGateEntered = new Promise((r) => { resolveWireGate = r; });
			let finishWireHook = null;
			const wireHookDeferred = new Promise((r) => { finishWireHook = r; });
			const { app: app2, uws: uws2 } = createProtoTestApp();
			const server2 = await createTestServer({
				__app: app2,
				__uws: uws2,
				maxBackpressure: 4096,
				closeDrainTimeoutMs: 500,
				handler: {
					async subscribe() {
						resolveWireGate();
						await wireHookDeferred;
						return true;
					}
				}
			});
			try {
				const conn2 = app2.connectProto();
				const sendsBeforeSubscribe = conn2.events.filter((e) => e.op === 'send').length;
				conn2.deliverMessage({ type: 'subscribe', topic: 'room:wire-pending', ref: 'sub-1' });
				await wireGateEntered;

				conn2.ws._buffered = 8192;
				conn2.ws.end(4403, 'session_revoked');
				expect(isClosePending(conn2.ws)).toBe(true);

				finishWireHook();
				await new Promise((r) => setImmediate(r));
				await new Promise((r) => setImmediate(r));

				expect(conn2.ws.getUserData()[WS_SUBSCRIPTIONS].has('room:wire-pending')).toBe(false);
				expect(conn2.topicSet.size).toBe(0);
				expect(conn2.events.filter((e) => e.op === 'send')).toHaveLength(sendsBeforeSubscribe);

				conn2.ws._buffered = 0;
				conn2.drain();
				expect(conn2.events.filter((e) => e.op === 'end')).toEqual([
					{ op: 'end', args: [4403, 'session_revoked'], recoveryActive: false }
				]);
				conn2.finishClose(4403);
			} finally {
				await server2.close();
			}
		} finally {
			await server.close();
		}
	});

	it('skips pending-close sockets during shared-topic promotion and joinCohortT without acquiring wire-ids', async () => {
		const { app, uws } = createProtoTestApp();
		const server = await createTestServer({
			__app: app,
			__uws: uws,
			maxBackpressure: 4096,
			closeDrainTimeoutMs: 500
		});
		try {
			const conn = app.connectProto();
			const peer = app.connectProto();
			conn.deliverMessage({ type: 'hello', caps: ['test.shared:1'] });
			peer.deliverMessage({ type: 'hello', caps: ['test.shared:1'] });
			await server.platform.subscribe(conn.ws, 'room:shared');
			await server.platform.subscribe(peer.ws, 'room:shared');
			expect(conn.topicSet.has('room:shared')).toBe(true);
			expect(peer.topicSet.has('room:shared')).toBe(true);

			// Saturate and enter pending-close on `conn` before `room:shared` is promoted to shared binary fan-out.
			conn.ws._buffered = 8192;
			conn.ws.end(4429, 'budget');
			expect(isClosePending(conn.ws)).toBe(true);
			expect(conn.topicSet.size).toBe(0);

			// Promote `room:shared` via a real shared stateless codec publish: the live
			// binary peer MUST join `room:shared\0bin`, proving promotion ran, while the
			// pending-close socket MUST NOT be re-enrolled into either cohort.
			const sharedWire = {
				capability: 'test.shared:1',
				schemaVersion: 1,
				shared: true,
				encode(_ev, data) { return new Uint8Array([data.v ?? 1]); }
			};
			server.platform.registerWireCodec(sharedWire);
			server.platform.publishWire('room:shared', 'tick', { v: 7 }, sharedWire);

			expect(peer.topicSet.has('room:shared\0bin')).toBe(true);
			expect(conn.topicSet.size).toBe(0);
			expect(conn.events.filter((e) => e.op === 'subscribe')).toEqual([
				{ op: 'subscribe', topic: 'room:shared' }
			]);
			expect(isClosePending(conn.ws)).toBe(true);

			conn.ws._buffered = 0;
			conn.drain();
			expect(isClosePending(conn.ws)).toBe(false);
			expect(conn.events.filter((e) => e.op === 'end')).toEqual([
				{ op: 'end', args: [4429, 'budget'], recoveryActive: false }
			]);
			conn.finishClose(4429);
			peer.finishClose(1000);
		} finally {
			await server.close();
		}
	});
});

describe('closeDrainTimeoutMs config guards', () => {
	it('defaults to 5000 ms and validates positive bounded integers across surfaces', async () => {
		expect(DEFAULT_CLOSE_DRAIN_TIMEOUT_MS).toBe(5000);
		expect(serializeWsOptions({}, false).closeDrainTimeoutMs).toBe(5000);
		expect(serializeWsOptions({ closeDrainTimeoutMs: 250 }, false).closeDrainTimeoutMs).toBe(250);

		for (const bad of [0, -1, 1.5, '5000', NaN, Infinity, 0x80000000]) {
			expect(() => serializeWsOptions({ closeDrainTimeoutMs: bad }, false), String(bad))
				.toThrow(/closeDrainTimeoutMs/);
		}

		// createTestServer uses the exact same shared guard.
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: createFaultEngine({ rng: createSeededRng(1) }) });
		const uwsHelpers = createInMemoryUwsHelpers(app);
		await expect(createTestServer({ __app: app, __uws: uwsHelpers, closeDrainTimeoutMs: 0 })).rejects.toThrow(/closeDrainTimeoutMs/);
		await expect(createTestServer({ __app: app, __uws: uwsHelpers, closeDrainTimeoutMs: /** @type {any} */ ('400') })).rejects.toThrow(/closeDrainTimeoutMs/);
	});
});

describeUWS('built production handler backpressure-safe close wiring (in-process)', () => {
	it('builds the closebackpressure variant and defers 4429/4403/1013 closes until drain', async () => {
		expect(buildFixtureOnce('closebackpressure')).toBe(true);
		const builtDir = path.join(ROOT, 'test/fixture', variantOut('closebackpressure'));
		const configMod = await import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href);
		const { sendControl, CONTROL_GONE } = await import(pathToFileURL(path.join(builtDir, 'handler/control-egress.js')).href);
		const { joinSharedCohort } = await import(pathToFileURL(path.join(builtDir, 'handler/cohort.js')).href);
		const { sharedWireIdRefs } = await import(pathToFileURL(path.join(builtDir, 'handler/shared-wire-id.js')).href);

		let capturedWsBehavior = null;
		const origWs = configMod.app.ws.bind(configMod.app);
		configMod.app.ws = (pattern, behavior) => {
			capturedWsBehavior = behavior;
			return origWs(pattern, behavior);
		};

		await import(pathToFileURL(path.join(builtDir, 'handler.js')).href);
		expect(capturedWsBehavior).not.toBeNull();

		function runUpgrade() {
			const headers = {
				host: '127.0.0.1:3000',
				upgrade: 'websocket',
				connection: 'Upgrade',
				'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
				'sec-websocket-version': '13',
				origin: 'http://127.0.0.1:3000'
			};
			const ipBytes = Buffer.from('198.51.100.20');
			let upgradedUd = null;
			const req = {
				getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
				forEach: (fn) => { for (const [k, v] of Object.entries(headers)) fn(k, v); },
				getUrl: () => '/ws',
				getQuery: () => '',
				getMethod: () => 'get'
			};
			const res = {
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				end() { return this; },
				onAborted() { return this; },
				getRemoteAddressAsText() { return ipBytes.buffer.slice(ipBytes.byteOffset, ipBytes.byteOffset + ipBytes.byteLength); },
				getProxiedRemoteAddressAsText() { return new ArrayBuffer(0); },
				upgrade(ud) { upgradedUd = ud; }
			};
			capturedWsBehavior.upgrade(res, req, {});
			expect(upgradedUd).not.toBeNull();
			return upgradedUd;
		}

		for (const [code, reason] of [
			[4429, 'control frame budget exhausted'],
			[4403, 'session_revoked'],
			[1013, 'try again later']
		]) {
			const ud = runUpgrade();
			const { ws, events, topicSet } = createProtoSocket({ buffered: 0, topics: ['bp:test'], userData: ud });
			capturedWsBehavior.open(ws);

			// Simulate saturated outbound buffer over maxBackpressure (65536).
			ws._buffered = 131072;
			ws.end(code, reason);

			// Close frame deferred, native topics unsubscribed, further sends/controls
			// dropped, cohort joins blocked, and inbound messages ignored while closing.
			expect(events.filter((e) => e.op === 'end')).toHaveLength(0);
			expect(topicSet.size).toBe(0);
			expect(ws.send('late', false, false)).toBe(2);
			expect(sendControl(ws, '{"type":"subscribed","topic":"a","ref":1}')).toBe(CONTROL_GONE);
			joinSharedCohort(ws, ws.getUserData(), 'room:prod-shared', 'cap:test');
			expect(topicSet.size).toBe(0);
			expect(sharedWireIdRefs('room:prod-shared')).toBe(0);
			capturedWsBehavior.message(ws, Buffer.from(JSON.stringify({ type: 'status', nonce: 1 })).buffer, false);
			expect(events.filter((e) => e.op === 'send')).toHaveLength(1); // only the welcome frame from open()

			// Drain clears buffer below maxBackpressure -> exact close code fires.
			ws._buffered = 0;
			capturedWsBehavior.drain(ws);
			expect(events.filter((e) => e.op === 'end')).toEqual([
				{ op: 'end', args: [code, reason], recoveryActive: false }
			]);
			capturedWsBehavior.close(ws, code, Buffer.from(reason).buffer);
		}

		// Never-draining peer escalates to forceful native close after 400ms.
		const stalledUd = runUpgrade();
		stalledUd.bpId = 'deadline-test';
		const stalled = createProtoSocket({
			buffered: 0,
			userData: stalledUd,
			onNativeClose: (ws) => capturedWsBehavior.close(ws, 1006, new ArrayBuffer(0))
		});
		capturedWsBehavior.open(stalled.ws);
		stalled.ws._buffered = 131072;
		stalled.ws.end(4429, 'stalled');
		expect(stalled.events.filter((e) => e.op === 'close')).toHaveLength(0);

		const disconnected = createProtoSocket({ buffered: 0, userData: runUpgrade() });
		capturedWsBehavior.open(disconnected.ws);
		disconnected.ws._buffered = 131072;
		disconnected.ws.end(4403, 'session_revoked');
		capturedWsBehavior.close(disconnected.ws, 1006, new ArrayBuffer(0));

		await new Promise((r) => setTimeout(r, 550));
		expect(disconnected.events.filter((e) => e.op === 'close')).toHaveLength(0);
		expect(stalled.events.filter((e) => e.op === 'end')).toHaveLength(0);
		expect(stalled.events.filter((e) => e.op === 'close')).toHaveLength(1);
		const observer = createProtoSocket({ buffered: 0, userData: runUpgrade() });
		capturedWsBehavior.open(observer.ws);
		const status = new TextEncoder().encode(JSON.stringify({ type: 'status', id: 'deadline-test' }));
		capturedWsBehavior.message(observer.ws, status.buffer, false);
		const reply = observer.events.filter((event) => event.op === 'send').map((event) => {
			return JSON.parse(Buffer.from(event.payload).toString('utf8'));
		}).find((frame) => frame.event === 'status');
		expect(reply?.data?.closed).toMatchObject({ code: 4429, reason: 'stalled' });
		capturedWsBehavior.close(observer.ws, 1000, new ArrayBuffer(0));
	}, 400000);
});
