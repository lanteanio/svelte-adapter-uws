import http from 'node:http';
import WebSocket from 'ws';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { createLock } from '../src/plugins/lock/server.js';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { createGroup } from '../src/plugins/groups/server.js';
import { deliverWebhook } from '../src/plugins/webhooks/server.js';
import { validateRedirectHop } from '../src/safe-url.js';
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
import { getWireCodec } from '../src/runtime/handler/codec-registry.js';
import { WS_CAPS, WS_HELLO_RATE, copyUpgradeUserData, declareConnectionSlots } from '../src/runtime/utils/ws-symbols.js';
import { createTestServer } from '../src/testing.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { countLargeMapWalks } from './helpers/large-map-walks.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';

function mockWs(ip) {
	return { getUserData: () => ({ ip }), subscribe: () => true, unsubscribe: () => true };
}

describe('runtime and plugin hardening', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		resetRuntimeEnv();
	});

	describe('ratelimit cleanup throttling', () => {
		let sweeps;
		beforeEach(() => { sweeps = countLargeMapWalks(); });
		afterEach(() => sweeps.stop());

		it('throttles cleanup above 1,000 active buckets and avoids O(N^2) stalls', () => {
			let nowMs = 10_000;
			setRuntimeEnv({ clock: { now: () => nowMs, monotonic: () => nowMs, wallEpoch: () => nowMs } });

			// Unexpired buckets: without the cooldown every consume walks all of them.
			const live = createRateLimit({ points: 100, interval: 60_000 });
			for (let i = 0; i < 2000; i++) live.consume(mockWs('ip-' + i));
			nowMs += 200;
			sweeps.count = 0;
			for (let i = 0; i < 4000; i++) live.consume(mockWs('hot-' + (i % 50)));
			expect(sweeps.count).toBe(0);
			nowMs += 60_000;
			live.consume(mockWs('hot-0'));
			expect(sweeps.count).toBe(1);

			// Advance 200ms (> interval 50ms, < 1000ms floor): cleanup must stay throttled.
			const rl = createRateLimit({ points: 100, interval: 50 });
			for (let i = 0; i < 2000; i++) rl.consume(mockWs('ip-' + i));
			nowMs += 200;
			sweeps.count = 0;
			for (let i = 0; i < 4000; i++) rl.consume(mockWs('hot-' + (i % 50)));
			expect(sweeps.count).toBe(0);
		});

		it('runs throttled cap-pressure sweep between 1,000ms and cleanupInterval before evictOne in consume() and ban()', () => {
			let nowMs = 10_000;
			setRuntimeEnv({ clock: { now: () => nowMs, monotonic: () => nowMs, wallEpoch: () => nowMs } });
			const evicted = [];
			// Stagger inserts so 1,000 buckets expire at t=20_000 while lastCleanup is set
			// at t=18_000 with all 1,005 buckets still live. At t=20_500, regular cleanup
			// (10,000ms interval) is still throttled, while cap-pressure cleanup (>= 1,000ms)
			// sweeps the 1,000 expired entries before evictOne() can fire.
			const rl = createRateLimit({
				points: 10,
				interval: 10_000,
				maxBuckets: 1005,
				onEvict: (e) => evicted.push(e)
			});
			for (let i = 0; i < 1000; i++) rl.consume(mockWs('a-' + i));
			nowMs = 18_000;
			for (let i = 1000; i < 1005; i++) rl.consume(mockWs('a-' + i));
			nowMs = 20_500;
			rl.consume(mockWs('fresh-consume'));
			expect(evicted).toHaveLength(0);

			// Repeat staggered fill for ban() cap-pressure sweep.
			rl.clear();
			nowMs = 30_000;
			for (let i = 0; i < 1000; i++) rl.consume(mockWs('b-' + i));
			nowMs = 38_000;
			for (let i = 1000; i < 1005; i++) rl.consume(mockWs('b-' + i));
			nowMs = 40_500;
			rl.ban('fresh-ban', 5000);
			expect(evicted).toHaveLength(0);
		});

		it('ignores backward wall-clock steps for sweep cooldown without clear()', () => {
			let wallMs = 10_000;
			let monoMs = 10_000;
			setRuntimeEnv({ clock: { now: () => wallMs, monotonic: () => monoMs, wallEpoch: () => wallMs } });
			const evicted = [];
			const rl = createRateLimit({
				points: 5,
				interval: 1000,
				maxBuckets: 1002,
				onEvict: (e) => evicted.push(e)
			});
			// Insert 1,000 buckets at wall=10_000 (resetAt=11_000), then 2 more at wall=10_800
			// (sets lastCleanup=10_800 on the monotonic clock while all 1,002 buckets remain live).
			for (let i = 0; i < 1000; i++) rl.consume(mockWs('k-' + i));
			wallMs = 10_800;
			monoMs = 10_800;
			rl.consume(mockWs('k-1000'));
			rl.consume(mockWs('k-1001'));
			expect(sweeps.count).toBe(1);
			// Step the wall clock backward to 10_100 while monotonic time stays inside the
			// cooldown: the cooldown must not reset and no sweep may run.
			sweeps.count = 0;
			wallMs = 10_100;
			monoMs = 10_900;
			rl.consume(mockWs('k-0'));
			expect(sweeps.count).toBe(0);
			// Advance wall clock past resetAt and monotonic clock past the 1,000ms cooldown
			// (11_800 - 10_800 = 1,000ms): the sweep reclaims k-1..k-999 without evicting.
			wallMs = 11_200;
			monoMs = 11_800;
			rl.consume(mockWs('after-backward-step'));
			expect(sweeps.count).toBe(1);
			expect(evicted).toHaveLength(0);
		});

		it('resets cleanup cooldown on clear() without a backward clock step', () => {
			let nowMs = 10_000;
			setRuntimeEnv({ clock: { now: () => nowMs, monotonic: () => nowMs, wallEpoch: () => nowMs } });
			const evicted = [];
			// interval: 100 -> buckets expire in 100ms, while cleanupInterval is floored at 1,000ms.
			const rl = createRateLimit({
				points: 5,
				interval: 100,
				maxBuckets: 1002,
				onEvict: (e) => evicted.push(e)
			});
			// Fill past 1,000 at t=10_000 so lastCleanup becomes 10_000.
			for (let i = 0; i < 1002; i++) rl.consume(mockWs('x-' + i));
			// Clear at t=10_010 (resets lastCleanup to -Infinity), refill 1,000 buckets below
			// threshold, expire them at t=10_300 (< 1,000ms since 10_000), then insert 3 keys.
			nowMs = 10_010;
			rl.clear();
			for (let i = 0; i < 1000; i++) rl.consume(mockWs('y-' + i));
			nowMs = 10_300;
			rl.consume(mockWs('z-1'));
			rl.consume(mockWs('z-2'));
			rl.consume(mockWs('z-3'));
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
			vi.useFakeTimers();
			onTestFinished(() => { vi.useRealTimers(); });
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

			// The slot stays taken until w2 times out, then frees at once.
			vi.advanceTimersByTime(14);
			await expect(lock.withLock('k', async () => {})).rejects.toMatchObject({ code: 'LOCK_QUEUE_FULL' });
			vi.advanceTimersByTime(1);
			await expect(w2).rejects.toMatchObject({ code: 'LOCK_TIMEOUT' });

			// Slot is now free again while holder still holds the lock.
			const w3 = lock.withLock('k', async () => { order.push('w3'); });

			releaseHolder();
			await Promise.all([holder, w1, w3]);
			expect(order).toEqual(['holder', 'w1', 'w3']);
		});
	});

	describe('throttle trailing tick throw and re-entrant cancel safety', () => {
		// Fake timers: a late first tick restarts the cooldown from the real send,
		// so wall-clock waits fail whenever the event loop stalls.
		it('survives throwing trailing publish and leaves no cooldown timer after re-entrant cancel', () => {
			vi.useFakeTimers();
			try {
				const calls = [];
				let shouldCancel = false;
				const lim = throttle(40);
				const platform = {
					publish(_topic, _event, data) {
						calls.push(data);
						if (data === 'boom') throw new Error('bad payload');
						if (shouldCancel) {
							shouldCancel = false;
							lim.cancel('t');
						}
					}
				};
				lim.publish(platform, 't', 'e', 'lead');
				lim.publish(platform, 't', 'e', 'boom');
				vi.advanceTimersByTime(50);
				expect(calls).toEqual(['lead', 'boom']);
				// The failed send at 40 ms started a cooldown like any other.
				lim.publish(platform, 't', 'e', 'held');
				expect(calls).toEqual(['lead', 'boom']);
				vi.advanceTimersByTime(30);
				expect(calls).toEqual(['lead', 'boom', 'held']);
				calls.length = 2;
				vi.advanceTimersByTime(110);
				expect(vi.getTimerCount()).toBe(0);

				// Subsequent publish after trailing failure still works cleanly.
				lim.publish(platform, 't', 'e', 'after');
				shouldCancel = true;
				lim.publish(platform, 't', 'e', 'cancel-me');
				// The trailing 'cancel-me' tick re-entrantly cancels 't' and must not re-arm it.
				vi.advanceTimersByTime(60);
				expect(calls).toEqual(['lead', 'boom', 'after', 'cancel-me']);
				expect(vi.getTimerCount()).toBe(0);

				lim.publish(platform, 't', 'e', 'immediate-leading');
				expect(calls).toEqual(['lead', 'boom', 'after', 'cancel-me', 'immediate-leading']);
				lim.cancel();
			} finally {
				vi.useRealTimers();
			}
		});

		it('arms no cooldown when the leading publish cancels its own topic', () => {
			vi.useFakeTimers();
			try {
				const calls = [];
				const lim = throttle(40);
				const platform = {
					publish(_topic, _event, data) {
						calls.push(data);
						lim.cancel('t');
					}
				};
				lim.publish(platform, 't', 'e', 1);
				expect(vi.getTimerCount()).toBe(0);
				lim.publish(platform, 't', 'e', 2);
				expect(calls).toEqual([1, 2]);
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				vi.useRealTimers();
			}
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
		it('isolates per-socket platform.send throws without swallowing serialization errors or re-running nested toJSON/getters', () => {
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

			// Nested toJSON and stateful property getters are evaluated once across all targets.
			let nestedJsonCalls = 0;
			let getterCalls = 0;
			const ws3 = mockWs('3');
			group.join(ws3, { publish() {}, send() {} }, 'admin');
			const seen = [];
			const statefulPayload = {
				inner: { toJSON() { nestedJsonCalls++; return { step: nestedJsonCalls }; } },
				get seq() { getterCalls++; return getterCalls; }
			};
			group.publish({
				publish() {},
				send(ws, _t, _e, data) {
					// Simulate real platform.send re-serializing data per target.
					seen.push({ ws, json: JSON.stringify(data) });
				}
			}, 'alert', statefulPayload, 'admin');
			expect(nestedJsonCalls).toBe(1);
			expect(getterCalls).toBe(1);
			expect(seen).toHaveLength(3);
			expect(seen.every((s) => s.json === '{"inner":{"step":1},"seq":1}')).toBe(true);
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
				await vi.waitFor(() => expect(serverSocketClosed).toBe(true), { timeout: 3000 });
			} finally {
				server.closeAllConnections?.();
				await new Promise((resolve) => server.close(resolve));
			}
		});

		it('blocks raw empty userinfo on initial URL, redirect hops, and isolates nat64Prefix pin cache', async () => {
			const emptyUserinfo = await deliverWebhook({
				url: 'https://@example.com/hook',
				retry: { attempts: 1 }
			}, 't', 'e', { a: 1 });
			expect(emptyUserinfo.ok).toBe(false);
			expect(emptyUserinfo.ok === false && emptyUserinfo.err.message).toContain('userinfo');

			const backslashUserinfo = await deliverWebhook({
				url: 'https://a.com\\@example.com/hook',
				retry: { attempts: 1 }
			}, 't', 'e', { a: 1 });
			expect(backslashUserinfo.ok).toBe(false);
			expect(backslashUserinfo.ok === false && backslashUserinfo.err.message).toContain('userinfo');

			// validateRedirectHop rejects raw empty and backslash userinfo before .href normalization.
			const emptyHop = await validateRedirectHop('https://hook.example.com/start', 'https://@example.com/target', { mode: 'strict' });
			expect(emptyHop).toEqual({ safe: false, reason: 'userinfo' });
			const slashHop = await validateRedirectHop('https://hook.example.com/start', 'https://a.com\\@example.com/target', { mode: 'strict' });
			expect(slashHop).toEqual({ safe: false, reason: 'userinfo' });

			// nat64Prefix blocks synthesized private IPv6 and isolates pin cache keys across prefix changes.
			let resolveCount = 0;
			const sharedCfg = {
				url: 'https://nat64.example.com/hook',
				pinCacheMs: 60_000,
				nat64Prefix: '2001:db9:99::/96',
				resolve: async () => { resolveCount++; return ['2001:db9:64::10.0.0.1']; },
				timeoutMs: 100,
				retry: { attempts: 1 }
			};
			// Under a different prefix (2001:db9:99::/96), 2001:db9:64::10.0.0.1 is treated as public
			// and cached in pinCaches (delivery fails on network connect, NOT SSRF).
			const firstAttempt = await deliverWebhook(sharedCfg, 't', 'e', { a: 1 });
			expect(firstAttempt.ok).toBe(false);
			expect(firstAttempt.ok === false && firstAttempt.err.message).not.toContain('blocked by SSRF guard');
			expect(resolveCount).toBe(1);

			// Changing nat64Prefix on the same config object must miss the old cache key and re-validate.
			sharedCfg.nat64Prefix = '2001:db9:64::/96';
			const nat64 = await deliverWebhook(sharedCfg, 't', 'e', { a: 1 });
			expect(nat64.ok).toBe(false);
			expect(nat64.ok === false && nat64.err.message).toContain('blocked by SSRF guard');
			expect(resolveCount).toBe(2);
		});
	});

	describe('hello.caps allowlist, capCounts unknownSize, rate limit, and 401 Set-Cookie', () => {
		it('prioritizes known & registered caps, deduplicates unknown candidates, and bounds global keys', () => {
			const cc = createCapCounts(KNOWN_CAPABILITIES);
			// Duplicate unknown tokens in Pass 1 must not crowd out subsequent distinct unknowns.
			const dupFlood = [
				...Array.from({ length: 20 }, () => 'dup.unknown:1'),
				'distinct.unknown:2',
				'batch',
				'custom.registered:1',
				'game:1'
			];
			const dupCaps = filterHelloCaps(dupFlood, cc, (c) => c === 'custom.registered:1', null);
			expect(dupCaps.has('dup.unknown:1')).toBe(true);
			expect(dupCaps.has('distinct.unknown:2')).toBe(true);
			expect(dupCaps.has('batch')).toBe(true);

			// getWireCodec returns null (not undefined) for unknown caps; verify integration predicate.
			const codecChecked = filterHelloCaps(
				['evil.cap:1', 'evil.cap:2', 'evil.cap:3', 'evil.cap:4', 'evil.cap:5', 'evil.cap:6', 'evil.cap:7', 'evil.cap:8', 'evil.cap:9', 'evil.cap:10', 'batch'],
				cc,
				(c) => getWireCodec(c) !== null,
				null
			);
			expect(codecChecked.has('batch')).toBe(true);
			expect(codecChecked.size).toBe(1 + MAX_UNKNOWN_CAPS_PER_SOCKET);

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

		it('enforces hello.caps bounds and hello rate limiting on live test server sockets', async () => {
			let serverWs = null;
			let synced = 0;
			const srv = await createTestServer({
				handler: {
					open(ws) { serverWs = ws; },
					message() { synced++; }
				},
				authorizeWireSubscribe: false
			});
			try {
				const ws = new WebSocket(srv.wsUrl);
				await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
				const flood = Array.from({ length: 100 }, (_, i) => 'flood:' + i);
				ws.send(JSON.stringify({ type: 'hello', caps: [...flood, 'batch'] }));
				ws.send('sync');
				await vi.waitFor(() => expect(synced).toBe(1), { timeout: 3000 });
				expect(serverWs).not.toBeNull();
				const initialCaps = serverWs.getUserData()[WS_CAPS];
				expect(initialCaps.has('batch')).toBe(true);
				expect(initialCaps.size).toBe(1 + MAX_UNKNOWN_CAPS_PER_SOCKET);

				// Send MAX_HELLO_PER_WINDOW additional hellos in the same window:
				// the last one exceeds the window cap and must be ignored.
				for (let i = 0; i < MAX_HELLO_PER_WINDOW - 1; i++) {
					ws.send(JSON.stringify({ type: 'hello', caps: ['batch', 'lease'] }));
				}
				ws.send(JSON.stringify({ type: 'hello', caps: ['hello.ok:1'] }));
				ws.send('sync');
				await vi.waitFor(() => expect(synced).toBe(2), { timeout: 3000 });
				const finalCaps = serverWs.getUserData()[WS_CAPS];
				expect(finalCaps.has('batch')).toBe(true);
				expect(finalCaps.has('lease')).toBe(true);
				expect(finalCaps.has('hello.ok:1')).toBe(false);
				ws.close();
			} finally {
				await srv.close();
			}
		});

		it('preserves Set-Cookie headers on 401 when authenticate() returns false in Vite dev', async () => {
			const dev = await bootViteDev({
				handler: {
					authenticate({ cookies }) {
						cookies.delete('session', { path: '/' });
						return false;
					}
				}
			});
			try {
				const origin = `http://127.0.0.1:${dev.port}`;
				const res = await fetch(`${origin}/__ws/auth`, { method: 'POST', headers: { origin } });
				expect(res.status).toBe(401);
				const setCookies = res.headers.getSetCookie();
				expect(setCookies.some((c) => c.startsWith('session=') && c.includes('Max-Age=0'))).toBe(true);
			} finally {
				await dev.close();
			}
		});
	});
});
