import http from 'node:http';
import WebSocket from 'ws';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { createLock } from '../src/plugins/lock/server.js';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { createGroup } from '../src/plugins/groups/server.js';
import { deliverWebhook } from '../src/plugins/webhooks/server.js';
import {
	KNOWN_CAPABILITIES,
	MAX_HELLO_CAPS,
	MAX_UNKNOWN_CAPS_PER_SOCKET,
	MAX_GLOBAL_UNKNOWN_CAPS,
	MAX_HELLO_PER_WINDOW,
	MAX_HELLO_PER_CONNECTION,
	filterHelloCaps,
	allowHelloFrame
} from '../src/runtime/utils/hello-caps.js';
import { createCapCounts } from '../src/runtime/wire.js';
import { WS_HELLO_RATE, copyUpgradeUserData, declareConnectionSlots } from '../src/runtime/utils/ws-symbols.js';
import { createTestServer } from '../src/testing.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';

function mockWs(ip) {
	return { getUserData: () => ({ ip }), subscribe: () => true, unsubscribe: () => true };
}

describe('Phase B Wave 1 hardening', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		resetRuntimeEnv();
	});

	describe('ratelimit cleanup throttling', () => {
		it('throttles cleanup above 1,000 active buckets and avoids O(N^2) stalls', () => {
			let nowMs = 10_000;
			setRuntimeEnv({ clock: { now: () => nowMs, monotonic: () => nowMs, wallEpoch: () => nowMs } });
			const rl = createRateLimit({ points: 100, interval: 50 });

			for (let i = 0; i < 2000; i++) rl.consume(mockWs('ip-' + i));
			// Advance 200ms (> interval 50ms, < 1000ms floor): cleanup must stay throttled.
			nowMs += 200;
			const start = performance.now();
			for (let i = 0; i < 4000; i++) rl.consume(mockWs('hot-' + (i % 50)));
			const elapsed = performance.now() - start;
			expect(elapsed).toBeLessThan(250);
		});

		it('runs throttled cap-pressure sweep before evictOne in consume() and ban() above 1,000 buckets', () => {
			let nowMs = 10_000;
			setRuntimeEnv({ clock: { now: () => nowMs, monotonic: () => nowMs, wallEpoch: () => nowMs } });
			const evicted = [];
			const rl = createRateLimit({
				points: 10,
				interval: 1000,
				maxBuckets: 1005,
				onEvict: (e) => evicted.push(e)
			});
			for (let i = 0; i < 1005; i++) rl.consume(mockWs('a-' + i));
			expect(evicted).toHaveLength(0);

			// Expire all 1,005 buckets, advance past 1,000ms floor, then consume a new key.
			nowMs += 2000;
			rl.consume(mockWs('fresh-consume'));
			expect(evicted).toHaveLength(0);

			// Fill again, expire, and ban a new key: pressure sweep reclaims expired before evictOne.
			for (let i = 0; i < 1004; i++) rl.consume(mockWs('b-' + i));
			nowMs += 2000;
			rl.ban('fresh-ban', 5000);
			expect(evicted).toHaveLength(0);
		});

		it('recovers from backward clock steps and resets cooldown on clear()', () => {
			let nowMs = 50_000;
			setRuntimeEnv({ clock: { now: () => nowMs, monotonic: () => nowMs, wallEpoch: () => nowMs } });
			const evicted = [];
			const rl = createRateLimit({
				points: 5,
				interval: 1000,
				maxBuckets: 1002,
				onEvict: (e) => evicted.push(e)
			});
			for (let i = 0; i < 1002; i++) rl.consume(mockWs('k-' + i));
			// Backward jump does not wedge cooldown.
			nowMs = 40_000;
			rl.clear();
			for (let i = 0; i < 1002; i++) rl.consume(mockWs('m-' + i));
			nowMs += 2000;
			rl.consume(mockWs('after-clear'));
			expect(evicted).toHaveLength(0);
		});
	});

	describe('lock mutual exclusion after clear() and waiter reclamation', () => {
		it('preserves mutual exclusion when a pre-clear holder finishes after a post-clear holder starts', async () => {
			const lock = createLock();
			let releaseOld;
			let releaseNew;
			let active = 0;
			let maxActive = 0;

			const oldPromise = lock.withLock('room', async () => {
				await new Promise((r) => { releaseOld = r; });
				return 'old';
			});
			await Promise.resolve();

			lock.clear();

			const new1 = lock.withLock('room', async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				await new Promise((r) => { releaseNew = r; });
				active--;
				return 'new1';
			});
			await Promise.resolve();

			// Old holder finishes while new1 still holds 'room'.
			releaseOld();
			expect(await oldPromise).toBe('old');
			expect(lock.held('room')).toBe(true);

			// new2 must queue behind new1 rather than running concurrently.
			const new2 = lock.withLock('room', async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				active--;
				return 'new2';
			});
			await Promise.resolve();
			expect(maxActive).toBe(1);

			releaseNew();
			expect(await new1).toBe('new1');
			expect(await new2).toBe('new2');
			expect(maxActive).toBe(1);
			expect(lock.held('room')).toBe(false);
		});

		it('reclaims maxWaitersPerKey slots immediately on timeout and preserves FIFO order', async () => {
			const lock = createLock({ maxWaitersPerKey: 2 });
			let releaseHolder;
			const order = [];

			const holder = lock.withLock('k', async () => {
				order.push('holder');
				await new Promise((r) => { releaseHolder = r; });
			});
			await Promise.resolve();

			const w1 = lock.withLock('k', async () => { order.push('w1'); });
			const w2 = lock.withLock('k', async () => { order.push('w2'); }, { maxWaitMs: 15 });

			// Queue is full (2 waiters) while w2 is still live.
			await expect(lock.withLock('k', async () => {})).rejects.toMatchObject({ code: 'LOCK_QUEUE_FULL' });

			// Wait for w2 to time out and unlink immediately.
			await expect(w2).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });

			// Slot is now free again while holder still holds the lock.
			const w3 = lock.withLock('k', async () => { order.push('w3'); });

			releaseHolder();
			await Promise.all([holder, w1, w3]);
			expect(order).toEqual(['holder', 'w1', 'w3']);
		});
	});

	describe('throttle trailing tick throw and re-entrant cancel safety', () => {
		it('survives throwing trailing publish and does not leak a timer on re-entrant cancel', async () => {
			let calls = 0;
			let shouldCancel = false;
			const lim = throttle(15);
			const platform = {
				publish(_topic, _event, data) {
					calls++;
					if (data === 'boom') throw new Error('bad payload');
					if (shouldCancel) lim.cancel('t');
				}
			};
			lim.publish(platform, 't', 'e', 'lead');
			lim.publish(platform, 't', 'e', 'boom');
			await new Promise((r) => setTimeout(r, 80));
			expect(calls).toBe(2);

			// Subsequent publish after trailing failure still works cleanly.
			lim.publish(platform, 't', 'e', 'after');
			shouldCancel = true;
			lim.publish(platform, 't', 'e', 'cancel-me');
			await new Promise((r) => setTimeout(r, 80));
			expect(calls).toBe(4);
			lim.cancel();
		});

		it('flushAll publishes remaining topics when one throws and rethrows first error', () => {
			const sent = [];
			const lim = debounce(100);
			const platform = {
				publish(topic, _event, data) {
					if (topic === 'a') throw new Error('fail-a');
					sent.push([topic, data]);
				}
			};
			lim.publish(platform, 'a', 'e', 1);
			lim.publish(platform, 'b', 'e', 2);
			expect(() => lim.flush()).toThrow('fail-a');
			expect(sent).toEqual([['b', 2]]);
		});
	});

	describe('groups role-filtered send isolation and join re-entrancy', () => {
		it('isolates per-socket platform.send throws without swallowing serialization errors', () => {
			const group = createGroup('admins');
			const ws1 = mockWs('1');
			const ws2 = mockWs('2');
			const delivered = [];
			const platform = {
				publish() {},
				send(ws, _t, _e, data) {
					if (ws === ws1) throw new Error('socket closed');
					delivered.push({ ws, data });
				}
			};
			group.join(ws1, { publish() {}, send() {} }, 'admin');
			group.join(ws2, { publish() {}, send() {} }, 'admin');

			group.publish(platform, 'alert', { ok: true }, 'admin');
			expect(delivered).toHaveLength(1);
			expect(delivered[0].ws).toBe(ws2);

			// Serialization errors must still propagate, not be swallowed.
			expect(() => group.publish(platform, 'alert', { bad: 1n }, 'admin')).toThrow();

			// Stateful toJSON is evaluated once across all matching targets.
			let jsonCalls = 0;
			const ws3 = mockWs('3');
			group.join(ws3, { publish() {}, send() {} }, 'admin');
			const seen = [];
			group.publish({
				publish() {},
				send(ws, _t, _e, data) { seen.push({ ws, data }); }
			}, 'alert', { toJSON() { jsonCalls++; return { n: jsonCalls }; } }, 'admin');
			expect(jsonCalls).toBe(1);
			expect(seen).toHaveLength(3);
			expect(seen.every((s) => s.data.n === 1)).toBe(true);
		});

		it('rolls back membership if platform.publish throws in join()', () => {
			const group = createGroup('rollback');
			const ws = mockWs('1');
			expect(() => group.join(ws, {
				publish() { throw new Error('publish failed'); },
				send() {}
			})).toThrow('publish failed');
			expect(group.has(ws)).toBe(false);
			expect(group.count()).toBe(0);
		});
	});

	describe('webhooks bulkhead teardown and SSRF defense-in-depth', () => {
		it('destroys slow-trickle response socket before resolving deliverWebhook', async () => {
			let serverSocketClosed = false;
			const server = http.createServer((req, res) => {
				req.resume();
				req.on('end', () => {
					res.writeHead(200, { 'content-type': 'text/plain' });
					res.write('start');
					res.on('close', () => { serverSocketClosed = true; });
					// Never end the response: simulate a slow-trickle receiver.
				});
			});
			await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
			const port = /** @type {any} */ (server.address()).port;
			try {
				const outcome = await deliverWebhook({
					url: `http://127.0.0.1:${port}/hook`,
					urlMode: 'off',
					timeoutMs: 5000,
					retry: { attempts: 1 }
				}, 'test', 'ev', { ok: true });
				expect(outcome.ok).toBe(true);
				// Server socket must close promptly rather than lingering until timeoutMs.
				const deadline = Date.now() + 1000;
				while (!serverSocketClosed && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, 10));
				}
				expect(serverSocketClosed).toBe(true);
			} finally {
				server.closeAllConnections?.();
				await new Promise((resolve) => server.close(resolve));
			}
		});

		it('blocks raw empty userinfo on initial URL and forwards nat64Prefix', async () => {
			const emptyUserinfo = await deliverWebhook({
				url: 'https://@example.com/hook',
				retry: { attempts: 1 }
			}, 't', 'e', { a: 1 });
			expect(emptyUserinfo.ok).toBe(false);
			expect(emptyUserinfo.ok === false && emptyUserinfo.err.message).toContain('userinfo');

			const nat64 = await deliverWebhook({
				url: 'https://nat64.example.com/hook',
				nat64Prefix: '2001:db9:64::/96',
				resolve: async () => ['2001:db9:64::10.0.0.1'],
				retry: { attempts: 1 }
			}, 't', 'e', { a: 1 });
			expect(nat64.ok).toBe(false);
			expect(nat64.ok === false && nat64.err.message).toContain('blocked by SSRF guard');
		});
	});

	describe('hello.caps allowlist, capCounts unknownSize, and rate limit', () => {
		it('prioritizes known & registered caps and bounds unknown caps per socket and globally', () => {
			const cc = createCapCounts(KNOWN_CAPABILITIES);
			const noise = Array.from({ length: 120 }, (_, i) => 'evil.cap:' + i);
			const input = [...noise, 'batch', 'custom.registered:1', 'game:1'];
			const caps = filterHelloCaps(input, cc, (c) => c === 'custom.registered:1', null);
			expect(caps.has('batch')).toBe(true);
			expect(caps.has('game:1')).toBe(true);
			expect(caps.has('custom.registered:1')).toBe(true);
			expect(caps.size).toBe(3 + MAX_UNKNOWN_CAPS_PER_SOCKET);
			expect(caps.size).toBeLessThanOrEqual(MAX_HELLO_CAPS);

			cc.adjust(null, caps);
			cc.markKnown('custom.registered:1');
			expect(cc.unknownSize).toBe(MAX_UNKNOWN_CAPS_PER_SOCKET);

			// Global cap prevents unbounded distinct unknown capability keys across sockets.
			const sockets = [];
			for (let s = 0; s < 50; s++) {
				const raw = Array.from({ length: MAX_UNKNOWN_CAPS_PER_SOCKET }, (_, j) => `u-${s}-${j}`);
				const c = filterHelloCaps(raw, cc, null, null);
				cc.adjust(null, c);
				sockets.push(c);
			}
			expect(cc.unknownSize).toBeLessThanOrEqual(MAX_GLOBAL_UNKNOWN_CAPS);

			// Adjusting all sockets away returns unknownSize to 0.
			cc.adjust(caps, null);
			for (const c of sockets) cc.adjust(c, null);
			expect(cc.unknownSize).toBe(0);
		});

		it('rate-limits repeated hello frames per window and lifetime and strips WS_HELLO_RATE on upgrade copy', () => {
			const ud = {};
			declareConnectionSlots(ud);
			for (let i = 0; i < MAX_HELLO_PER_WINDOW; i++) {
				expect(allowHelloFrame(ud, 1000)).toBe(true);
			}
			expect(allowHelloFrame(ud, 1000)).toBe(false);
			// Next 10s window allows again up to lifetime cap.
			let t = 20_000;
			let admitted = MAX_HELLO_PER_WINDOW;
			while (admitted < MAX_HELLO_PER_CONNECTION) {
				expect(allowHelloFrame(ud, t)).toBe(true);
				admitted++;
				if (admitted % MAX_HELLO_PER_WINDOW === 0) t += 15_000;
			}
			expect(allowHelloFrame(ud, t + 100_000)).toBe(false);

			const copied = copyUpgradeUserData({ ok: 1, [WS_HELLO_RATE]: { totalCount: -999 } });
			expect(copied.ok).toBe(1);
			expect(Object.hasOwn(copied, WS_HELLO_RATE)).toBe(false);
		});

		it('createTestServer respects hello.caps bounds cleanly', async () => {
			const srv = await createTestServer({ handler: { open() {} }, authorizeWireSubscribe: false });
			try {
				const ws = new WebSocket(srv.wsUrl);
				await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
				const flood = Array.from({ length: 100 }, (_, i) => 'flood:' + i);
				ws.send(JSON.stringify({ type: 'hello', caps: [...flood, 'batch'] }));
				await new Promise((r) => setTimeout(r, 30));
				expect(srv.platform.connections).toBe(1);
				ws.close();
			} finally {
				await srv.close();
			}
		});
	});
});
