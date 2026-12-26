import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { cellSpan, createViewportCuller } from '../src/plugins/cursor/viewport-grid.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { setRuntimeEnv } from '../src/runtime/runtime.js';
import { receiveRelayed, workerRelay } from '../src/runtime/utils/worker-relay.js';
import { mockWs, mockPlatform, mockWalkPlatform, installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';
import { WS_SUBSCRIPTIONS, MAX_SUBSCRIPTIONS_PER_CONNECTION, createUnaccountedSubscriptionRegistry, addLogicalSubscription, removeLogicalSubscription, accountClosedLogicalSubscriptions } from '../src/runtime/utils.js';

// Helpers to filter the new split-wire-format publish stream. The plugin
// emits `join` (with user metadata) then `update` / `bulk` (positions
// only) on the same topic; tests typically only care about one or two
// of those streams.
const pubs = (p, event) => p.published.filter((e) => e.event === event);
const positionEvents = (p) => p.published.filter((e) => e.event === 'update' || e.event === 'bulk');

describe('cursor plugin - server', () => {
	let cursors;
	let platform;

	beforeEach(() => {
		vi.useRealTimers();
		// The cursor scheduler reads duration time through the injectable
		// runtime clock; bind it to the global Date.now() so a test that drives
		// time with vi.useFakeTimers()/advanceTimersByTime() moves the
		// scheduler's clock too (under real timers this is the real clock).
		installFakeRuntimeClock();
		// All-immediate defaults for assertion convenience: 0/0 = no
		// throttle, no topic coalescing. Individual tests opt into
		// throttled behavior explicitly.
		cursors = createCursor({
			throttle: 0,
			topicThrottle: 0,
			select: (userData) => ({ id: userData.id, name: userData.name })
		});
		platform = mockPlatform();
	});

	afterEach(() => {
		releaseRuntimeClock();
	});

	describe('createCursor', () => {
		it('returns a cursor tracker with the expected API', () => {
			expect(typeof cursors.update).toBe('function');
			expect(typeof cursors.remove).toBe('function');
			expect(typeof cursors.list).toBe('function');
			expect(typeof cursors.snapshot).toBe('function');
			expect(typeof cursors.clear).toBe('function');
		});

		it('works with default options', () => {
			const c = createCursor();
			expect(typeof c.update).toBe('function');
		});

		it('throws on negative throttle', () => {
			expect(() => createCursor({ throttle: -1 })).toThrow('non-negative');
		});

		it('throws on negative topicThrottle', () => {
			expect(() => createCursor({ topicThrottle: -1 })).toThrow('non-negative');
		});

		it('throws on non-function select', () => {
			expect(() => createCursor({ select: 'bad' })).toThrow('function');
		});
	});

	describe('wire format', () => {
		it('first update on a topic emits join then update', () => {
			const ws = mockWs({ id: '1', name: 'Alice' });
			cursors.update(ws, 'canvas', { x: 10, y: 20 }, platform);

			expect(platform.published).toHaveLength(2);
			expect(platform.published[0].event).toBe('join');
			expect(platform.published[0].topic).toBe('__cursor:canvas');
			expect(platform.published[0].data).toEqual({
				key: expect.any(String), renew: true,
				user: { id: '1', name: 'Alice' }
			});
			expect(platform.published[1].event).toBe('update');
			expect(platform.published[1].topic).toBe('__cursor:canvas');
			expect(platform.published[1].data).toEqual({
				key: platform.published[0].data.key,
				data: { x: 10, y: 20 }
			});
		});

		it('subsequent updates on the same topic skip the join event', () => {
			const ws = mockWs({ id: '1', name: 'Alice' });
			cursors.update(ws, 'canvas', { x: 0, y: 0 }, platform);
			platform.reset();
			cursors.update(ws, 'canvas', { x: 1, y: 1 }, platform);

			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].event).toBe('update');
		});

		it('update payload does not carry user metadata', () => {
			const ws = mockWs({ id: '1', name: 'Alice' });
			cursors.update(ws, 'canvas', { x: 5, y: 5 }, platform);

			const update = pubs(platform, 'update')[0];
			expect(update.data).not.toHaveProperty('user');
			expect(update.data.data).toEqual({ x: 5, y: 5 });
		});

		it('cursor broadcasts opt OUT of compression (the 60Hz hot path stays uncompressed)', () => {
			// Hot-path-safe guarantee: cursor never asks the framework to compress,
			// on the binary wire (no opt-in) or the JSON fallback (explicit
			// { compress: false }). A recording mock captures the per-call option.
			const seen = [];
			const p = {
				published: [],
				publish(topic, event, data, options) { seen.push(options); p.published.push({ topic, event, data }); return true; },
				send(ws, topic, event, data, options) { seen.push(options); return 1; }
			};
			const ws = mockWs({ id: '1', name: 'Alice' });
			cursors.update(ws, 'canvas', { x: 5, y: 5 }, p); // join + update, synchronous at throttle 0
			expect(seen.length).toBeGreaterThan(0);
			expect(seen.every((o) => o && o.compress === false)).toBe(true);
		});

		it('first update on each topic for the same ws emits its own join', () => {
			const ws = mockWs({ id: '1', name: 'Alice' });
			cursors.update(ws, 'canvas-a', { x: 1 }, platform);
			cursors.update(ws, 'canvas-b', { x: 2 }, platform);

			const joins = pubs(platform, 'join');
			expect(joins).toHaveLength(2);
			expect(joins.map((j) => j.topic).sort()).toEqual([
				'__cursor:canvas-a',
				'__cursor:canvas-b'
			]);
		});

		it('uses select to extract user info on the join event', () => {
			const c = createCursor({
				throttle: 0,
				topicThrottle: 0,
				select: (ud) => ({ id: ud.id })
			});
			const ws = mockWs({ id: '1', name: 'Alice', secret: 'token' });
			c.update(ws, 'room', { x: 0, y: 0 }, platform);

			const join = pubs(platform, 'join')[0];
			expect(join.data.user).toEqual({ id: '1' });
			expect(join.data.user.secret).toBeUndefined();
		});

		it('without select, the join event carries only a stable id', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', role: 'admin' });
			c.update(ws, 'room', { x: 5, y: 5 }, platform);

			const join = pubs(platform, 'join')[0];
			expect(join.data.user).toEqual({ id: '1' });
		});

		it('default select omits profile, transport, medical, and credential fields', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			// Shaped like a real upgrade hook's userData plus the adapter's
			// injected remoteAddress (src/runtime/handler.js).
			const ws = mockWs({
				id: 'u-7',
				name: 'Vera',
				position: { x: 1, y: 2 },
				remoteAddress: '203.0.113.7',
				rawHeaders: ['authorization', 'Bearer secret', 'cookie', 'sid=secret'],
				medicalDiagnosis: 'private',
				sessionToken: 'sess_9f8e7d6c',
				apiKey: 'ak_live_1234'
			});
			c.update(ws, 'room', { x: 5, y: 5 }, platform);

			const join = pubs(platform, 'join')[0];
			expect(join.data.user).toEqual({ id: 'u-7' });
		});

		it('matches presence on the shared identity-only zero-config contract', () => {
			const userData = {
				id: 'u-7',
				name: 'Vera',
				apiKey: 'ak', api_key: 'ak2', key: 'k', KEY: 'K',
				accessKey: 'AKIA', privateKey: 'pk', licenseKey: 'lic',
				sessionToken: 'st', password: 'pw', jwt: 'j', credential: 'c',
				remoteAddress: '203.0.113.7', __internal: 'x',
				primaryKey: 'pkey', foreignKey: 'fkey', sortKey: 'skey',
				publicKey: 'ssh-ed25519', monkey: 'see', keyboard: 'cowboy'
			};

			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			c.update(mockWs({ ...userData }), 'room', { x: 5, y: 5 }, platform);
			const cursorUser = pubs(platform, 'join')[0].data.user;

			const p = createPresence({ key: 'id', heartbeat: 0 });
			const presencePlatform = mockPlatform();
			p.join(mockWs({ ...userData }), 'room', presencePlatform);
			const presenceUser = presencePlatform.sent[0].data['u-7'];

			expect(cursorUser).toEqual({ id: 'u-7' });
			expect(presenceUser).toEqual({ id: 'u-7' });
		});

		it('default select strips sensitive keys from the snapshot catalog too', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const writer = mockWs({ id: '1', name: 'Alice', password: 'hunter2', remoteAddress: '198.51.100.9' });
			c.update(writer, 'room', { x: 1, y: 1 }, platform);
			platform.reset();

			const reader = mockWs({ id: '2' });
			await c.snapshot(reader, 'room', platform);

			const catalog = platform.sent.find((s) => s.event === 'catalog');
			expect(catalog.data).toEqual([{ key: expect.any(String), user: { id: '1' }, renew: true }]);
		});

		it('does not retain flat contact identifiers in joins, list(), or the snapshot catalog', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const writer = mockWs({
				id: '1',
				name: 'Alice',
				userphone: '+1-555-0100',
				usertelephone: '+1-555-0101',
				faxNumber: '+1-555-0102',
				msisdn: '15550103',
				e164: '+15550104'
			});

			c.update(writer, 'room', { x: 1, y: 1 }, platform);
			expect(pubs(platform, 'join')[0].data.user).toEqual({ id: '1' });
			expect(c.list('room')[0].user).toEqual({ id: '1' });
			platform.reset();

			await c.snapshot(mockWs({ id: '2' }), 'room', platform);
			const catalog = platform.sent.find((s) => s.event === 'catalog');
			expect(catalog.data).toEqual([{ key: expect.any(String), user: { id: '1' }, renew: true }]);
		});

		it('default select does not inspect nested or __-prefixed profile data', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({
				id: '1',
				__internal: 'x',
				meta: { color: 'red', jwt: 'eyJ...', nested: { cookie: 'c=1' } }
			});
			c.update(ws, 'room', { x: 0, y: 0 }, platform);

			const join = pubs(platform, 'join')[0];
			expect(join.data.user).toEqual({ id: '1' });
		});
	});

	describe('per-cursor throttle', () => {
		it('second update within throttle window is not broadcast immediately', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0, y: 0 }, p); // join + update
			expect(pubs(p, 'update')).toHaveLength(1);
			p.reset();

			vi.advanceTimersByTime(50); // still within 100ms window
			c.update(ws, 'canvas', { x: 10, y: 10 }, p);
			expect(pubs(p, 'update')).toHaveLength(0); // throttled
		});

		it('trailing edge fires after throttle window', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0, y: 0 }, p);
			p.reset();

			vi.advanceTimersByTime(50);
			c.update(ws, 'canvas', { x: 10, y: 10 }, p); // sets trailing timer

			vi.advanceTimersByTime(50); // timer fires
			const updates = pubs(p, 'update');
			expect(updates).toHaveLength(1);
			expect(updates[0].data.data).toEqual({ x: 10, y: 10 });
		});

		it('trailing edge sends latest data, not intermediate', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0, y: 0 }, p);
			p.reset();

			vi.advanceTimersByTime(30);
			c.update(ws, 'canvas', { x: 5, y: 5 }, p);
			vi.advanceTimersByTime(30);
			c.update(ws, 'canvas', { x: 99, y: 99 }, p);

			vi.advanceTimersByTime(40); // timer fires
			const updates = pubs(p, 'update');
			expect(updates).toHaveLength(1);
			expect(updates[0].data.data).toEqual({ x: 99, y: 99 });
		});

		it('update after throttle window passes broadcasts immediately', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0, y: 0 }, p);
			p.reset();

			vi.advanceTimersByTime(100);
			c.update(ws, 'canvas', { x: 50, y: 50 }, p);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('throttle: 0 broadcasts every update', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0, y: 0 }, p);
			c.update(ws, 'canvas', { x: 1, y: 1 }, p);
			c.update(ws, 'canvas', { x: 2, y: 2 }, p);

			expect(pubs(p, 'update')).toHaveLength(3);
		});
	});

	describe('topicThrottle (per-topic coalescing)', () => {
		it('single mover: tick fires on next cadence boundary, emits one update', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 16 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0 }, p);
			// Nothing flushes synchronously - the tracker scheduler is now
			// always-tick (no leading-edge sync path). All flushes go
			// through the macrotask tick so cross-socket co-arrivals
			// (each their own JS task in production) batch correctly.
			expect(positionEvents(p)).toHaveLength(0);

			vi.advanceTimersByTime(16);
			expect(pubs(p, 'update')).toHaveLength(1);
			expect(pubs(p, 'bulk')).toHaveLength(0);
		});

		it('co-arriving movers in the same JS pass batch into one bulk on the tick', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 16 });
			const wsA = mockWs({ id: 'A' });
			const wsB = mockWs({ id: 'B' });
			const p = mockPlatform();

			c.update(wsA, 'canvas', { x: 1 }, p);
			c.update(wsB, 'canvas', { x: 2 }, p);
			expect(positionEvents(p)).toHaveLength(0);

			vi.advanceTimersByTime(16);
			expect(pubs(p, 'update')).toHaveLength(0);
			const bulks = pubs(p, 'bulk');
			expect(bulks).toHaveLength(1);
			expect(bulks[0].data).toHaveLength(2);
		});

		it('cross-task-boundary movers still coalesce into one bulk per cadence cycle', async () => {
			// THE PRODUCTION SHAPE. uWS dispatches each WS message as its
			// own JS task, microtasks drain between tasks. Pre-0.5.5 fix
			// (synchronous flush) and the 0.5.5 microtask-defer attempt
			// BOTH failed here: each broadcast fired its own UPDATE
			// because there was no shared task in which to coalesce.
			// Always-tick (macrotask via setTimeout) batches every
			// broadcast that lands before the timer fires, regardless of
			// how many task boundaries separate them.
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 16 });
			const p = mockPlatform();
			const COUNT = 50;

			for (let i = 0; i < COUNT; i++) {
				c.update(mockWs({ id: 'c' + i }), 'canvas', { x: i }, p);
				// Cross a microtask boundary between each broadcast -
				// uWS does the same between socket dispatches.
				await Promise.resolve();
			}

			expect(positionEvents(p)).toHaveLength(0);

			// Fire the tick.
			vi.advanceTimersByTime(16);
			expect(pubs(p, 'update')).toHaveLength(0);
			const bulks = pubs(p, 'bulk');
			expect(bulks).toHaveLength(1);
			expect(bulks[0].data).toHaveLength(COUNT);
		});

		it('mid-window mover joins the next tick instead of firing alone', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 16 });
			const wsA = mockWs({ id: 'A' });
			const wsB = mockWs({ id: 'B' });
			const p = mockPlatform();

			c.update(wsA, 'canvas', { x: 1 }, p);
			vi.advanceTimersByTime(16);
			expect(pubs(p, 'update')).toHaveLength(1);
			p.reset();

			// Mid-window: tick is no longer pending; new broadcast re-arms
			// for the remaining time in this cycle.
			vi.advanceTimersByTime(5);
			c.update(wsB, 'canvas', { x: 2 }, p);
			expect(positionEvents(p)).toHaveLength(0);

			vi.advanceTimersByTime(11);
			expect(pubs(p, 'update')).toHaveLength(1);
			expect(pubs(p, 'update')[0].data).toEqual({ key: expect.any(String), data: { x: 2 } });
		});

		it('multi-cycle saturation: bursts > topicThrottleMs apart produce one bulk per burst', async () => {
			// Repro of the demo's "1794 single-cursor UPDATEs / 38 BULKs
			// in 30s" pathology. Under steady production load the
			// message handler sees bursts of N broadcasts separated by
			// event-loop pauses (V8 GC, uWS internal work, outbound
			// drain). Each broadcast inside a burst arrives as its own
			// JS task (one per socket). Pre-fix, the first cursor of
			// each burst fired alone as an UPDATE; post-microtask-fix,
			// every cursor fired alone because microtasks drain between
			// tasks. With always-tick, every burst collapses to one
			// bulk holding the full burst population.
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 8 });
			const p = mockPlatform();
			const BURSTS = 10;
			const CURSORS_PER_BURST = 50;

			for (let b = 0; b < BURSTS; b++) {
				// Each burst arrives one task at a time (mimics N sockets
				// each dispatching their own message in sequence).
				for (let i = 0; i < CURSORS_PER_BURST; i++) {
					c.update(mockWs({ id: `c${b}_${i}` }), 'canvas', { x: i }, p);
					await Promise.resolve();
				}
				// Pause between bursts > topicThrottleMs so each burst
				// starts at a fresh cadence slot.
				vi.advanceTimersByTime(12);
			}

			const updates = pubs(p, 'update');
			const bulks = pubs(p, 'bulk');
			expect(updates.length).toBe(0);
			expect(bulks.length).toBe(BURSTS);
			for (const bulk of bulks) {
				expect(bulk.data.length).toBe(CURSORS_PER_BURST);
			}
		});

		it('topicThrottle: 0 disables coalescing - every broadcast goes out', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const wsA = mockWs({ id: 'A' });
			const wsB = mockWs({ id: 'B' });
			const p = mockPlatform();

			c.update(wsA, 'canvas', { x: 1 }, p);
			c.update(wsB, 'canvas', { x: 2 }, p);
			c.update(wsA, 'canvas', { x: 11 }, p);

			expect(pubs(p, 'update')).toHaveLength(3);
			expect(pubs(p, 'bulk')).toHaveLength(0);
		});

		it('clear() cancels the pending scheduler tick (no stale flush after reset)', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 16 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 1 }, p);  // leading-edge
			c.update(ws, 'canvas', { x: 2 }, p);  // queued for tick
			c.clear();

			vi.advanceTimersByTime(50);
			// Nothing should have fired post-clear.
			expect(p.published.filter((m) => m.event === 'update' || m.event === 'bulk').length).toBeLessThanOrEqual(1);
		});

		it('different topics are independently scheduled (one tick walks dirty topics only)', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 16 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();

			c.update(ws, 'canvas-a', { x: 1 }, p);  // leading-edge a
			vi.advanceTimersByTime(5);
			c.update(ws, 'canvas-b', { x: 1 }, p);  // leading-edge b
			// Both lead-edge fires went through; subsequent moves in-window
			// queue per-topic.
			p.reset();
			c.update(ws, 'canvas-a', { x: 11 }, p);
			c.update(ws, 'canvas-b', { x: 22 }, p);

			// canvas-a's deadline lands first (lastFlush=0 vs lastFlush=5).
			vi.advanceTimersByTime(11);  // canvas-a deadline
			expect(pubs(p, 'update').some((u) => u.topic === '__cursor:canvas-a')).toBe(true);

			vi.advanceTimersByTime(5);  // canvas-b deadline
			expect(pubs(p, 'update').some((u) => u.topic === '__cursor:canvas-b')).toBe(true);
		});
	});

	describe('stats() scheduler health accessor', () => {
		it('exposes flushes / drift / dirtyTopics / activeTopics', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			expect(c.stats()).toEqual({
				flushes: 0,
				driftMeanMs: 0,
				driftMaxMs: 0,
				dirtyTopicsCurrent: 0,
				activeTopicsTotal: 0,
				viewportsReported: 0,
				perSubscriberFlushes: 0,
				bpSkips: 0,
				culledEntriesDropped: 0,
				jitterDropped: 0,
				moversDeferred: 0
			});
		});

		it('activeTopicsTotal increments per touched topic', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();
			c.update(ws, 'a', { x: 1 }, p);
			c.update(ws, 'b', { x: 1 }, p);
			expect(c.stats().activeTopicsTotal).toBe(2);
		});

		it('flushes counter increments on every tick that fans out dirty entries', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 100 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 1 }, p);
			expect(c.stats().flushes).toBe(0);
			vi.advanceTimersByTime(100);
			expect(c.stats().flushes).toBe(1);

			c.update(ws, 'canvas', { x: 2 }, p);
			expect(c.stats().flushes).toBe(1);
			vi.advanceTimersByTime(100);
			expect(c.stats().flushes).toBe(2);
		});
	});

	describe('update - multiple topics', () => {
		it('same ws can have cursor state on different topics', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas-a', { x: 1 }, p);
			c.update(ws, 'canvas-b', { x: 2 }, p);

			const updates = pubs(p, 'update');
			expect(updates).toHaveLength(2);
			expect(updates.map((u) => u.topic).sort()).toEqual([
				'__cursor:canvas-a',
				'__cursor:canvas-b'
			]);
		});

		it('throttle is per-user per-topic', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas-a', { x: 0 }, p);
			c.update(ws, 'canvas-b', { x: 0 }, p);
			expect(pubs(p, 'update')).toHaveLength(2); // both immediate (different topics)
		});

		it('different connections have independent throttle', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws1 = mockWs({ id: '1', name: 'Alice' });
			const ws2 = mockWs({ id: '2', name: 'Bob' });
			const p = mockPlatform();

			c.update(ws1, 'canvas', { x: 0 }, p);
			c.update(ws2, 'canvas', { x: 0 }, p);
			expect(pubs(p, 'update')).toHaveLength(2); // both immediate (different users)
		});
	});

	describe('remove', () => {
		it('removes ws from all topics and broadcasts removal', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas-a', { x: 1 }, p);
			c.update(ws, 'canvas-b', { x: 2 }, p);
			p.reset();

			c.remove(ws, p);

			const removes = pubs(p, 'remove');
			expect(removes).toHaveLength(2);
			expect(removes.map((r) => r.topic).sort()).toEqual([
				'__cursor:canvas-a',
				'__cursor:canvas-b'
			]);
		});

		it('remove payload contains only the connection key', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();
			c.update(ws, 'canvas', { x: 1 }, p);
			p.reset();
			c.remove(ws, p);
			expect(pubs(p, 'remove')[0].data).toEqual({ key: expect.any(String) });
			expect(pubs(p, 'remove')[0].data).not.toHaveProperty('user');
		});

		it('is safe to call for unknown ws', () => {
			const ws = mockWs({ id: '1' });
			expect(() => cursors.remove(ws, platform)).not.toThrow();
			expect(platform.published).toHaveLength(0);
		});

		it('cleans up empty topic maps', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 1 }, p);
			c.remove(ws, p);

			expect(c.list('canvas')).toEqual([]);
		});

		it('clears pending trailing-edge timers', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0, y: 0 }, p);
			p.reset();

			vi.advanceTimersByTime(50);
			c.update(ws, 'canvas', { x: 10, y: 10 }, p); // sets timer

			c.remove(ws, p); // should clear timer

			vi.advanceTimersByTime(100);
			const updates = pubs(p, 'update');
			expect(updates).toHaveLength(0);
		});

		it('clears pending topic-coalesce timers when last ws leaves', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 50 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 1 }, p); // leading edge fires
			vi.advanceTimersByTime(5);
			c.update(ws, 'canvas', { x: 2 }, p); // schedules trailing topic-coalesce timer
			p.reset();

			c.remove(ws, p);
			vi.advanceTimersByTime(60);

			expect(pubs(p, 'update')).toHaveLength(0);
			expect(pubs(p, 'bulk')).toHaveLength(0);
		});
	});

	describe('list', () => {
		it('returns current cursor positions for a topic', () => {
			const c = createCursor({
				throttle: 0,
				topicThrottle: 0,
				select: (ud) => ({ id: ud.id, name: ud.name })
			});
			const ws1 = mockWs({ id: '1', name: 'Alice' });
			const ws2 = mockWs({ id: '2', name: 'Bob' });
			const p = mockPlatform();

			c.update(ws1, 'canvas', { x: 10, y: 20 }, p);
			c.update(ws2, 'canvas', { x: 30, y: 40 }, p);

			const list = c.list('canvas');
			expect(list).toHaveLength(2);
			expect(list[0]).toEqual({
				key: expect.any(String),
				user: { id: '1', name: 'Alice' },
				data: { x: 10, y: 20 }
			});
		});

		it('returns empty array for unknown topic', () => {
			expect(cursors.list('nonexistent')).toEqual([]);
		});

		it('returns copies - mutating list() results does not affect internal state', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id, name: ud.name }) });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();
			c.update(ws, 'canvas', { x: 5, y: 10 }, p);

			const list1 = c.list('canvas');
			list1[0].user.name = 'Hacked';
			list1[0].data.x = 999;
			list1[0].extra = true;

			const list2 = c.list('canvas');
			expect(list2[0].user.name).toBe('Alice');
			expect(list2[0].data.x).toBe(5);
			expect(list2[0].extra).toBeUndefined();
		});

		it('handles non-object user and data values without mangling them', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ud.name });
			const ws = mockWs({ name: 'Alice' });
			const p = mockPlatform();
			c.update(ws, 'canvas', 42, p);

			const list = c.list('canvas');
			expect(list[0].user).toBe('Alice');
			expect(list[0].data).toBe(42);
		});

		it('handles null and undefined user and data values', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: () => null });
			const ws = mockWs({});
			const p = mockPlatform();
			c.update(ws, 'canvas', undefined, p);

			const list = c.list('canvas');
			expect(list[0].user).toBe(null);
			expect(list[0].data).toBe(undefined);
		});

		it('handles array data without converting to an object', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ud });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();
			c.update(ws, 'canvas', [1, 2, 3], p);

			const list = c.list('canvas');
			expect(Array.isArray(list[0].data)).toBe(true);
			expect(list[0].data).toEqual([1, 2, 3]);
		});

		it('deeply isolates nested objects from internal state', () => {
			const c = createCursor({
				throttle: 0,
				topicThrottle: 0,
				select: (ud) => ({ id: ud.id, meta: { color: ud.color } })
			});
			const ws = mockWs({ id: '1', color: 'red' });
			const p = mockPlatform();
			c.update(ws, 'canvas', { pos: { x: 1, y: 2 } }, p);

			const list1 = c.list('canvas');
			list1[0].user.meta.color = 'blue';
			list1[0].data.pos.x = 999;

			const list2 = c.list('canvas');
			expect(list2[0].user.meta.color).toBe('red');
			expect(list2[0].data.pos.x).toBe(1);
		});

		it('does not throw when data contains non-cloneable values', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id, fn: ud.fn }) });
			const ws = mockWs({ id: '1', fn: () => {} });
			const p = mockPlatform();
			c.update(ws, 'canvas', { handler: () => {} }, p);

			expect(() => c.list('canvas')).not.toThrow();
			const list = c.list('canvas');
			expect(list).toHaveLength(1);
			expect(list[0].user.id).toBe('1');
		});

		it('reflects latest stored data even if not yet broadcast', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0 }, p);
			vi.advanceTimersByTime(50);
			c.update(ws, 'canvas', { x: 99 }, p); // throttled, not broadcast yet

			const list = c.list('canvas');
			expect(list[0].data).toEqual({ x: 99 });
		});
	});

	describe('snapshot', () => {
		it('returns the cursor tracker with a snapshot method', () => {
			expect(typeof cursors.snapshot).toBe('function');
		});

		it('sends catalog + bulk events with current positions to the given ws', async () => {
			const c = createCursor({
				throttle: 0,
				topicThrottle: 0,
				select: (ud) => ({ id: ud.id, name: ud.name })
			});
			const ws1 = mockWs({ id: '1', name: 'Alice' });
			const ws2 = mockWs({ id: '2', name: 'Bob' });
			const p = mockPlatform();

			c.update(ws1, 'canvas', { x: 10, y: 20 }, p);
			c.update(ws2, 'canvas', { x: 30, y: 40 }, p);
			p.reset();

			const newWs = mockWs({ id: '3', name: 'Carol' });
			await c.snapshot(newWs, 'canvas', p);

			// The reply leads with the server time event (the smoothing clock
			// seed), then the requester's own roster key, then the roster,
			// then the positions.
			expect(p.sent).toHaveLength(4);
			expect(p.sent[0].ws).toBe(newWs);
			expect(p.sent[0].topic).toBe('__cursor:canvas');
			expect(p.sent[0].event).toBe('time');
			expect(typeof p.sent[0].data.t).toBe('number');

			expect(p.sent[1].ws).toBe(newWs);
			expect(p.sent[1].event).toBe('you');
			expect(p.sent[1].data).toEqual({ key: expect.any(String) });

			expect(p.sent[2].event).toBe('catalog');
			expect(Array.isArray(p.sent[2].data)).toBe(true);
			expect(p.sent[2].data).toHaveLength(2);
			for (const entry of p.sent[2].data) {
				expect(entry).toEqual({ key: expect.any(String), user: expect.any(Object), renew: true });
				expect(entry).not.toHaveProperty('data');
			}

			expect(p.sent[3].event).toBe('bulk');
			expect(Array.isArray(p.sent[3].data)).toBe(true);
			expect(p.sent[3].data).toHaveLength(2);
			for (const entry of p.sent[3].data) {
				expect(entry).toEqual({ key: expect.any(String), data: expect.any(Object) });
				expect(entry).not.toHaveProperty('user');
			}
		});

		it('catalog and bulk reference the same key set', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id, name: ud.name }) });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();
			c.update(ws, 'room', { x: 5, y: 15 }, p);
			p.reset();

			const newWs = mockWs({ id: '2', name: 'Bob' });
			await c.snapshot(newWs, 'room', p);

			const catalogKeys = p.sent[2].data.map((e) => e.key).sort();
			const bulkKeys = p.sent[3].data.map((e) => e.key).sort();
			expect(catalogKeys).toEqual(bulkKeys);
			expect(p.sent[2].data[0].user).toEqual({ id: '1', name: 'Alice' });
			expect(p.sent[3].data[0].data).toEqual({ x: 5, y: 15 });
		});

		it('sends empty catalog + bulk for an unknown topic', async () => {
			const p = mockPlatform();
			await cursors.snapshot(mockWs({ id: '1' }), 'nonexistent', p);
			expect(p.sent).toHaveLength(4);
			expect(p.sent[0].event).toBe('time');
			expect(p.sent[1].event).toBe('you');
			expect(p.sent[2].event).toBe('catalog');
			expect(p.sent[2].data).toEqual([]);
			expect(p.sent[3].event).toBe('bulk');
			expect(p.sent[3].data).toEqual([]);
		});

		it('sends empty catalog + bulk when the topic has no active cursors', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 1 }, p);
			c.remove(ws, p);
			p.reset();

			await c.snapshot(mockWs({ id: '2' }), 'canvas', p);
			expect(p.sent).toHaveLength(4);
			expect(p.sent[2].data).toEqual([]);
			expect(p.sent[3].data).toEqual([]);
		});

		it('reflects the latest stored position even if not yet broadcast', async () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0 }, p);
			vi.advanceTimersByTime(50);
			c.update(ws, 'canvas', { x: 99 }, p); // throttled
			p.reset();

			const newWs = mockWs({ id: '2' });
			await c.snapshot(newWs, 'canvas', p);

			expect(p.sent[3].data[0].data).toEqual({ x: 99 });
		});

		it.each([['no option', {}], ['more movers than a flush takes', { maxMovers: 1 }]])('is never ahead of the flush that follows (%s)', async (_, options) => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, ...options });
			const p = mockPlatform();
			const [first, mover] = [mockWs({ id: '1' }), mockWs({ id: '2' })];
			c.update(first, 'canvas', { x: 0 }, p);
			c.update(mover, 'canvas', { x: 1 }, p);
			c.update(mover, 'canvas', { x: 2 }, p); // throttled, the flush has the 1
			await c.snapshot(mockWs({ id: '3' }), 'canvas', p);
			const { key } = p.sent.at(-1).data.at(-1);
			vi.advanceTimersByTime(200);
			const got = [p.sent.at(-1), ...p.published.filter(({ event }) => event === 'update' || event === 'bulk')]
				.flatMap(({ data }) => data).filter((e) => e.key === key).map((e) => e.data.x);
			expect(got).toEqual([1, 1, 2]);
		});

		it('sends snapshots independently per topic', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas-a', { x: 1 }, p);
			c.update(ws, 'canvas-b', { x: 2 }, p);
			p.reset();

			const viewer = mockWs({ id: '2' });
			await c.snapshot(viewer, 'canvas-a', p);

			expect(p.sent).toHaveLength(4);
			expect(p.sent[0].topic).toBe('__cursor:canvas-a');
			expect(p.sent[1].topic).toBe('__cursor:canvas-a');
			expect(p.sent[2].topic).toBe('__cursor:canvas-a');
			expect(p.sent[3].topic).toBe('__cursor:canvas-a');
		});
	});

	describe('clear', () => {
		it('resets all state', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 1 }, p);
			c.clear();

			expect(c.list('canvas')).toEqual([]);
		});

		it('clears all pending per-cursor timers', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 100, topicThrottle: 0 });
			const ws = mockWs({ id: '1', name: 'Alice' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0 }, p);
			p.reset();

			vi.advanceTimersByTime(50);
			c.update(ws, 'canvas', { x: 10 }, p); // sets timer

			c.clear();

			vi.advanceTimersByTime(100);
			expect(positionEvents(p)).toHaveLength(0);
		});

		it('clears all pending topic-coalesce timers', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 0, topicThrottle: 50 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 0 }, p); // leading edge
			vi.advanceTimersByTime(5);
			c.update(ws, 'canvas', { x: 1 }, p); // schedules trailing coalesce
			p.reset();

			c.clear();
			vi.advanceTimersByTime(60);

			expect(positionEvents(p)).toHaveLength(0);
		});
	});

	describe('hooks', () => {
		it('exposes message and close functions', () => {
			expect(typeof cursors.hooks.message).toBe('function');
			expect(typeof cursors.hooks.close).toBe('function');
		});

		function mockWsSubs(userData, subscribedTopics) {
			const subs = new Set(subscribedTopics);
			return {
				getUserData: () => userData,
				isSubscribed: (topic) => subs.has(topic)
			};
		}

		function encode(obj) {
			return new TextEncoder().encode(JSON.stringify(obj)).buffer;
		}

		it('hooks.message handles cursor updates for subscribed clients', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const ws = mockWsSubs({ id: '1' }, ['__cursor:canvas']);
			const p = mockPlatform();

			const handled = c.hooks.message(ws, { data: encode({ type: 'cursor', topic: 'canvas', data: { x: 5, y: 10 } }), platform: p });

			expect(handled).toBe(true);
			expect(pubs(p, 'join')).toHaveLength(1);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('takes the runtime pre-parsed envelope instead of decoding the frame again', () => {
			// The two carriers are made to DISAGREE, so which one the hook acted on
			// is observable. `msg` names the topic the socket actually holds; the
			// raw bytes name one it does not. Re-decoding `data` would look up an
			// unsubscribed topic and publish nothing.
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const ws = mockWsSubs({ id: '1' }, ['__cursor:from-msg']);
			const p = mockPlatform();

			const handled = c.hooks.message(ws, {
				data: encode({ type: 'cursor', topic: 'from-data', data: { x: 1, y: 2 } }),
				msg: { type: 'cursor', topic: 'from-msg', data: { x: 5, y: 10 } },
				platform: p
			});

			expect(handled).toBe(true);
			expect(pubs(p, 'update')).toHaveLength(1);
			expect(pubs(p, 'update')[0].topic).toBe('__cursor:from-msg');
		});

		it('still decodes the frame when the runtime supplied no pre-parsed envelope', () => {
			// The shapes MessageContext.msg is documented to leave undefined - binary,
			// over 8 KiB, not a plain object - must keep working off the raw bytes.
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const ws = mockWsSubs({ id: '1' }, ['__cursor:canvas']);
			const p = mockPlatform();

			const handled = c.hooks.message(ws, { data: encode({ type: 'cursor', topic: 'canvas', data: { x: 5, y: 10 } }), platform: p });

			expect(handled).toBe(true);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('ignores a frame that parses to null rather than throwing on it', () => {
			// `JSON.parse('null')` SUCCEEDS, so the type reads sit outside the catch
			// and a bare `null` frame used to raise TypeError out of the hook.
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const ws = mockWsSubs({ id: '1' }, ['__cursor:canvas']);
			const p = mockPlatform();

			expect(() => c.hooks.message(ws, { data: encode(null), platform: p })).not.toThrow();
			expect(c.hooks.message(ws, { data: encode(null), platform: p })).toBeUndefined();
			expect(pubs(p, 'update')).toHaveLength(0);
		});

		it('hooks.message handles cursor-snapshot and subscribes the socket (zero-config)', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const ws1 = mockWs({ id: '1' });
			const p = mockPlatform();

			c.update(ws1, 'canvas', { x: 1 }, p);
			p.reset();

			// A fresh socket sends cursor-snapshot. The plugin owns membership: it
			// subscribes the socket to the tap channel (the client never
			// wire-subscribes a __ topic), then sends the catalog + bulk. This is
			// the regression guard for "cursor sync silently no-ops zero-config".
			const ws2 = mockWs({ id: '2' });
			const handled = c.hooks.message(ws2, { data: encode({ type: 'cursor-snapshot', topic: 'canvas' }), platform: p });
			await vi.waitFor(() => expect(ws2.isSubscribed('__cursor:canvas')).toBe(true));

			expect(handled).toBe(true);
			expect(ws2.isSubscribed('__cursor:canvas')).toBe(true); // now actually subscribed
			expect(p.sent).toHaveLength(4);
			expect(p.sent[0].event).toBe('time');
			expect(p.sent[1].event).toBe('you');
			expect(p.sent[2].event).toBe('catalog');
			expect(p.sent[3].event).toBe('bulk');
		});

		it('cursor-snapshot is denied for a topic the client cannot subscribe to (authz, no leak)', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const writer = mockWs({ id: 'w' });
			// checkSubscribe gates the snapshot on the REAL topic's authorization.
			const p = { ...mockPlatform(), checkSubscribe: async (_ws, topic) => (topic === 'secret' ? 'FORBIDDEN' : null) };
			c.update(writer, 'secret', { x: 9 }, p);
			p.reset();

			const attacker = mockWs({ id: 'a' });
			await c.snapshot(attacker, 'secret', p); // denied
			expect(attacker.isSubscribed('__cursor:secret')).toBe(false); // not subscribed
			expect(p.sent).toHaveLength(0); // roster/positions not leaked

			// ...but an authorized topic still works.
			await c.snapshot(attacker, 'public', p);
			expect(attacker.isSubscribed('__cursor:public')).toBe(true);
		});

		it('refuses the cursor-snapshot subscribe at the per-connection subscription cap', async () => {
			// The snapshot handshake subscribes the socket to __cursor:{topic}
			// via trackedSubscribe, which never consulted the wire-enforced
			// MAX_SUBSCRIPTIONS_PER_CONNECTION cap - one connection could
			// accumulate unbounded subscriptions through this lane. The cap is
			// now enforced centrally in trackedSubscribe; the handshake fails
			// silently, exactly like its other gate failures.
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const writer = mockWs({ id: 'w' });
			c.update(writer, 'board', { x: 1 }, p);
			p.reset();

			const attacker = mockWs({ id: 'a' });
			const subs = new Set();
			for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CONNECTION; i++) subs.add('filler:' + i);
			attacker.getUserData()[WS_SUBSCRIPTIONS] = subs;

			await c.snapshot(attacker, 'board', p);

			expect(attacker.isSubscribed('__cursor:board')).toBe(false); // cap refused
			expect(subs.size).toBe(MAX_SUBSCRIPTIONS_PER_CONNECTION); // registry unchanged
			expect(p.sent).toHaveLength(0); // no catalog / positions emitted
		});

		it('cursor-snapshot subscribe works below the cap', async () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const viewer = mockWs({ id: 'v' });
			viewer.getUserData()[WS_SUBSCRIPTIONS] = new Set(['existing']);

			await c.snapshot(viewer, 'board', p);

			expect(viewer.isSubscribed('__cursor:board')).toBe(true);
			expect(viewer.getUserData()[WS_SUBSCRIPTIONS].has('__cursor:board')).toBe(true);
		});

		it('hooks.message rejects cursor updates from unsubscribed clients', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const ws = mockWsSubs({ id: '1' }, []);
			const p = mockPlatform();

			const handled = c.hooks.message(ws, { data: encode({ type: 'cursor', topic: 'secret', data: { x: 1 } }), platform: p });

			expect(handled).toBe(true);
			expect(p.published).toHaveLength(0);
		});

		it('hooks.message works with manual ws.subscribe() (isSubscribed-based auth)', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const subs = new Set();
			const ws = {
				getUserData: () => ({ id: '1' }),
				isSubscribed: (topic) => subs.has(topic),
				subscribe: (topic) => subs.add(topic)
			};
			const p = mockPlatform();

			// Not subscribed yet - rejected.
			const r1 = c.hooks.message(ws, { data: encode({ type: 'cursor', topic: 'canvas', data: { x: 1 } }), platform: p });
			expect(r1).toBe(true);
			expect(p.published).toHaveLength(0);

			// Manually subscribe.
			ws.subscribe('__cursor:canvas');

			// Now accepted: join + update fire.
			const r2 = c.hooks.message(ws, { data: encode({ type: 'cursor', topic: 'canvas', data: { x: 2 } }), platform: p });
			expect(r2).toBe(true);
			expect(pubs(p, 'join')).toHaveLength(1);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('hooks.message returns undefined for non-JSON data', () => {
			const data = new TextEncoder().encode('not json').buffer;
			const result = cursors.hooks.message(mockWs(), { data, platform });
			expect(result).toBeUndefined();
		});

		it('hooks.message surfaces errors from select() instead of swallowing them', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: () => { throw new Error('select failed'); } });
			const ws = mockWsSubs({}, ['__cursor:canvas']);
			expect(() => c.hooks.message(ws, { data: encode({ type: 'cursor', topic: 'canvas', data: { x: 1 } }), platform })).toThrow('select failed');
		});

		it('hooks.message surfaces errors from platform.publish() instead of swallowing them', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const badPlatform = {
				...mockPlatform(),
				publish() { throw new Error('publish failed'); }
			};
			const ws = mockWsSubs({}, ['__cursor:canvas']);
			expect(() => c.hooks.message(ws, { data: encode({ type: 'cursor', topic: 'canvas', data: { x: 1 } }), platform: badPlatform })).toThrow('publish failed');
		});

		it('hooks.message returns undefined for non-cursor messages', () => {
			const result = cursors.hooks.message(mockWs(), { data: encode({ type: 'chat', text: 'hello' }), platform });
			expect(result).toBeUndefined();
		});

		it('hooks.close calls remove', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();

			c.update(ws, 'canvas', { x: 1 }, p);
			expect(c.list('canvas')).toHaveLength(1);

			c.hooks.close(ws, { platform: p });

			expect(c.list('canvas')).toEqual([]);
		});
	});

	describe('throttle leading-edge clears pending timer', () => {
		it('clears trailing timer when leading edge fires after window passes', () => {
			vi.useFakeTimers();
			const c = createCursor({ throttle: 200, topicThrottle: 0 });
			const ws = mockWs({ id: '1' });
			const p = mockPlatform();

			// T=0: leading edge fires immediately
			c.update(ws, 'canvas', { x: 0, y: 0 }, p);
			expect(pubs(p, 'update')).toHaveLength(1);

			// T=10: within window, schedules trailing timer at T=10+(200-10)=T=200
			vi.advanceTimersByTime(10);
			c.update(ws, 'canvas', { x: 1, y: 1 }, p);
			expect(pubs(p, 'update')).toHaveLength(1);

			// Jump Date.now() to T=210 WITHOUT advancing timers (timer stays pending)
			const base = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(base + 200);

			// Update: 210-0 >= 200 -> leading edge, entry.timer exists -> clearTimeout
			c.update(ws, 'canvas', { x: 2, y: 2 }, p);
			expect(pubs(p, 'update')).toHaveLength(2);

			Date.now.mockRestore();

			// Advance timers far past the scheduled time - the cleared timer must not fire
			vi.advanceTimersByTime(500);
			expect(pubs(p, 'update')).toHaveLength(2);

			vi.useRealTimers();
		});
	});

	describe('caps', () => {
		it('rejects invalid maxConnections / maxTopics', () => {
			expect(() => createCursor({ maxConnections: 0 })).toThrow('maxConnections must be a positive integer');
			expect(() => createCursor({ maxTopics: -1 })).toThrow('maxTopics must be a positive integer');
		});

		it('evicts oldest connection state when at maxConnections', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, maxConnections: 2, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const wsA = mockWs({ id: 'A' });
			const wsB = mockWs({ id: 'B' });
			const wsC = mockWs({ id: 'C' });
			c.update(wsA, 'topic', { x: 1 }, p);
			c.update(wsB, 'topic', { x: 2 }, p);
			c.update(wsC, 'topic', { x: 3 }, p);
			expect(c.list('topic').map(entry => entry.user.id)).toEqual(['B', 'C']);
		});

		it('evicts oldest topic when at maxTopics', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, maxTopics: 2, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			c.update(ws, 'a', { x: 1 }, p);
			c.update(ws, 'b', { x: 2 }, p);
			c.update(ws, 'c', { x: 3 }, p);
			// Topic 'a' was evicted to make room for 'c'.
			expect(c.list('a')).toEqual([]);
			expect(c.list('b').length).toBe(1);
			expect(c.list('c').length).toBe(1);
		});

		it.each(['remove', 'clear'])('finishes %s across rooms when the first removal publication throws', (action) => {
			vi.useFakeTimers();
			try {
				const c = createCursor({ throttle: 100, topicThrottle: 0, select: ud => ({ id: ud.id }) });
				const p = mockPlatform();
				const a = mockWs({ id: 'a' }), b = mockWs({ id: 'b' });
				for (const topic of ['one', 'two']) {
					for (const mover of [a, b]) {
						c.update(mover, topic, { x: 1 }, p);
						c.update(mover, topic, { x: 2 }, p);
					}
				}
				const oldKey = c.list('one').find(entry => entry.user.id === 'a').key;
				const publish = p.publish.bind(p);
				let removals = 0;
				p.publish = (topic, event, ...args) => {
					if (event === 'remove' && ++removals === 1) throw new Error('transport closed');
					return publish(topic, event, ...args);
				};
				if (action === 'clear') c.clear();
				else c.remove(a, p);
				const expected = action === 'clear' ? [] : ['b'];
				for (const topic of ['one', 'two']) expect(c.list(topic).map(entry => entry.user.id)).toEqual(expected);
				expect(removals).toBe(action === 'clear' ? 4 : 2);
				const before = positionEvents(p).length;
				vi.advanceTimersByTime(200);
				expect(positionEvents(p)).toHaveLength(before + expected.length * 2);
				c.update(a, 'one', { x: 3 }, p);
				expect(c.list('one').find(entry => entry.user.id === 'a').key).not.toBe(oldKey);
				c.clear();
				expect(vi.getTimerCount()).toBe(0);
			} finally { vi.useRealTimers(); }
		});

		it('rejects invalid maxTopicLength / maxDataBytes at construction', () => {
			expect(() => createCursor({ maxTopicLength: 0 })).toThrow('maxTopicLength must be a positive integer');
			expect(() => createCursor({ maxTopicLength: -1 })).toThrow('maxTopicLength must be a positive integer');
			expect(() => createCursor({ maxDataBytes: 0 })).toThrow('maxDataBytes must be a positive integer');
			expect(() => createCursor({ maxDataBytes: -1 })).toThrow('maxDataBytes must be a positive integer');
		});
	});

	describe('topic + payload caps', () => {
		it('silently drops updates whose topic exceeds the default 256-char cap', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			c.update(ws, 'a'.repeat(257), { x: 1 }, p);
			expect(p.published).toHaveLength(0);
			expect(c.list('a'.repeat(257))).toEqual([]);
		});

		it('accepts topic exactly at the cap', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			c.update(ws, 'a'.repeat(256), { x: 1 }, p);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('silently drops updates whose JSON-encoded data exceeds the default 8 KB cap', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			// 9 KB payload exceeds 8 KB cap.
			const tooBig = { payload: 'x'.repeat(9 * 1024) };
			c.update(ws, 'topic', tooBig, p);
			expect(p.published).toHaveLength(0);
		});

		it('accepts data exactly at the cap', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			// Build payload exactly at the cap. JSON wrapping adds ~14 bytes
			// for { "payload": "..." } so the inner string is 8192 - ~14.
			const fits = { payload: 'x'.repeat(8192 - 16) };
			c.update(ws, 'topic', fits, p);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('honors custom maxTopicLength and maxDataBytes', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, maxTopicLength: 16, maxDataBytes: 64, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			c.update(ws, 'a'.repeat(17), { x: 1 }, p);
			expect(p.published).toHaveLength(0);
			c.update(ws, 'short', { payload: 'x'.repeat(80) }, p);
			expect(p.published).toHaveLength(0);
			c.update(ws, 'short', { x: 1 }, p);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('drops updates whose data is unserializable (BigInt / circular)', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			c.update(ws, 'topic', { big: BigInt(42) }, p);
			expect(p.published).toHaveLength(0);
		});

		it('accepts undefined/null data (no JSON.stringify needed)', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			c.update(ws, 'topic', null, p);
			expect(pubs(p, 'update')).toHaveLength(1);
		});

		it('drops empty or non-string topic', () => {
			const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
			const p = mockPlatform();
			const ws = mockWs({ id: 'A' });
			c.update(ws, '', { x: 1 }, p);
			c.update(ws, /** @type {any} */ (123), { x: 1 }, p);
			c.update(ws, /** @type {any} */ (null), { x: 1 }, p);
			expect(p.published).toHaveLength(0);
		});
	});
});

describe('cursor plugin - viewport ingress', () => {
	let cursors;
	let platform;
	const enc = (obj) => new TextEncoder().encode(JSON.stringify(obj));

	beforeEach(() => {
		vi.useRealTimers();
		cursors = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
		platform = mockPlatform();
	});

	it('exposes viewport / viewportFor on the tracker', () => {
		expect(typeof cursors.viewport).toBe('function');
		expect(typeof cursors.viewportFor).toBe('function');
	});

	it('withdraws a base-only report and refuses a late report after registry close', () => {
		const subscriptions = createUnaccountedSubscriptionRegistry();
		const ws = mockWs({ [WS_SUBSCRIPTIONS]: subscriptions });
		const rect = { x: 2, y: 3, w: 50, h: 40 };
		addLogicalSubscription(subscriptions, 'base');
		cursors.viewport(ws, 'base', rect);
		removeLogicalSubscription(subscriptions, 'base');
		expect(cursors.viewportFor(ws, 'base')).toBeNull();
		cursors.viewport(ws, 'open', rect);
		accountClosedLogicalSubscriptions(subscriptions);
		expect(cursors.stats().viewportsReported).toBe(0);
		cursors.viewport(ws, 'late', rect);
		expect(cursors.viewportFor(ws, 'late')).toBeNull();
	});

	it('bounds direct reports and keeps other trackers independent across withdrawals', () => {
		const limited = createCursor({ maxTopics: 1 });
		const data = { [WS_SUBSCRIPTIONS]: new Set() };
		const ws = mockWs(data);
		const rect = { x: 2, y: 3, w: 50, h: 40 };
		limited.viewport(ws, 'a', rect);
		limited.viewport(ws, 'b', rect);
		expect(limited.viewportFor(ws, 'a')).toBeNull();
		cursors.viewport(ws, 'c', rect);
		limited.clear();
		expect(cursors.viewportFor(ws, 'c')).toMatchObject(rect);
		cursors.detach(ws, 'c');
		expect(cursors.stats().viewportsReported).toBe(0);
	});

	it('records a reported viewport rect and reads it back via viewportFor', () => {
		const ws = mockWs({ id: 'A' });
		cursors.viewport(ws, 'board', { x: 100, y: 200, w: 1920, h: 1080, zoom: 1 });
		expect(cursors.viewportFor(ws, 'board')).toEqual({ x: 100, y: 200, w: 1920, h: 1080, zoom: 1 });
	});

	it('defaults zoom to 1 when omitted', () => {
		const ws = mockWs({ id: 'A' });
		cursors.viewport(ws, 'board', { x: 0, y: 0, w: 800, h: 600 });
		expect(cursors.viewportFor(ws, 'board')).toEqual({ x: 0, y: 0, w: 800, h: 600, zoom: 1 });
	});

	it('viewportFor returns null for a subscriber that never reported (the never-cull opt-in)', () => {
		const ws = mockWs({ id: 'A' });
		expect(cursors.viewportFor(ws, 'board')).toBeNull();
	});

	it('drops a malformed rect silently (missing field, non-number, non-object)', () => {
		const ws = mockWs({ id: 'A' });
		cursors.viewport(ws, 'board', { x: 1, y: 2, w: 3 });          // missing h
		cursors.viewport(ws, 'board', { x: 1, y: 2, w: 3, h: 'nope' }); // non-number
		cursors.viewport(ws, 'board', null);                            // non-object
		expect(cursors.viewportFor(ws, 'board')).toBeNull();
	});

	it('drops a degenerate zero / negative-size rect (stays whole-board, never culled)', () => {
		const ws = mockWs({ id: 'A' });
		cursors.viewport(ws, 'board', { x: 0, y: 0, w: 0, h: 100 });             // zero width
		cursors.viewport(ws, 'board', { x: 0, y: 0, w: 100, h: -5 });            // negative height
		cursors.viewport(ws, 'board', { x: 0, y: 0, w: 100, h: 100, zoom: 0 });  // zero zoom
		expect(cursors.viewportFor(ws, 'board')).toBeNull();
	});

	it('tears down an evicted subscriber viewport at the maxConnections cap (no subViewport leak)', () => {
		const c = createCursor({ throttle: 0, topicThrottle: 0, maxConnections: 1, select: (ud) => ({ id: ud.id }) });
		const a = mockWs({ id: 'A' });
		c.viewport(a, 'board', { x: 0, y: 0, w: 10, h: 10 });
		expect(c.viewportFor(a, 'board')).not.toBeNull();
		expect(c.stats().viewportsReported).toBe(1);

		// A second pure viewer trips the cap (1) and evicts A's wsState; A's
		// subViewport entry must be torn down with it.
		const b = mockWs({ id: 'B' });
		c.viewport(b, 'board', { x: 0, y: 0, w: 10, h: 10 });
		expect(c.viewportFor(a, 'board')).toBeNull();
		expect(c.stats().viewportsReported).toBe(1); // only B, not A + B
	});

	it('hooks.message routes a cursor-viewport frame for a subscribed ws', () => {
		const ws = mockWs({ id: 'A' });
		ws.subscribe('__cursor:board');
		const handled = cursors.hooks.message(ws, {
			data: enc({ type: 'cursor-viewport', topic: 'board', rect: { x: 10, y: 20, w: 640, h: 480, zoom: 2 } }),
			platform
		});
		expect(handled).toBe(true);
		expect(cursors.viewportFor(ws, 'board')).toEqual({ x: 10, y: 20, w: 640, h: 480, zoom: 2 });
	});

	it('hooks.message claims but does not record a cursor-viewport frame from an unsubscribed ws', () => {
		const ws = mockWs({ id: 'A' }); // not subscribed to __cursor:board
		const handled = cursors.hooks.message(ws, {
			data: enc({ type: 'cursor-viewport', topic: 'board', rect: { x: 10, y: 20, w: 640, h: 480 } }),
			platform
		});
		expect(handled).toBe(true);                          // claimed, so the app handler skips it
		expect(cursors.viewportFor(ws, 'board')).toBeNull(); // but the rect is not recorded
	});

	it('a viewport frame broadcasts nothing', () => {
		const ws = mockWs({ id: 'A' });
		ws.subscribe('__cursor:board');
		cursors.hooks.message(ws, {
			data: enc({ type: 'cursor-viewport', topic: 'board', rect: { x: 0, y: 0, w: 1, h: 1 } }),
			platform
		});
		expect(platform.published).toHaveLength(0);
		expect(platform.sent).toHaveLength(0);
	});

	it('remove(ws) tears down the subscriber viewport', () => {
		const ws = mockWs({ id: 'A' });
		cursors.viewport(ws, 'board', { x: 0, y: 0, w: 10, h: 10 });
		expect(cursors.viewportFor(ws, 'board')).not.toBeNull();
		cursors.remove(ws, platform);
		expect(cursors.viewportFor(ws, 'board')).toBeNull();
	});

	it('clear() tears down all subscriber viewports', () => {
		const ws = mockWs({ id: 'A' });
		cursors.viewport(ws, 'board', { x: 0, y: 0, w: 10, h: 10 });
		cursors.clear();
		expect(cursors.viewportFor(ws, 'board')).toBeNull();
	});

	it('stats().viewportsReported counts distinct reporting subscribers', () => {
		const a = mockWs({ id: 'A' });
		const b = mockWs({ id: 'B' });
		expect(cursors.stats().viewportsReported).toBe(0);
		cursors.viewport(a, 'board', { x: 0, y: 0, w: 1, h: 1 });
		cursors.viewport(b, 'board', { x: 0, y: 0, w: 1, h: 1 });
		cursors.viewport(a, 'other', { x: 0, y: 0, w: 1, h: 1 }); // same subscriber, second topic
		expect(cursors.stats().viewportsReported).toBe(2);
	});
});

describe('cursor plugin - backpressure (per-subscriber drop)', () => {
	const CURSOR = '__cursor:board';

	// The coalescing scheduler reads duration time through the injectable runtime
	// clock; bind it to the global Date.now() so the tick deadline math follows a
	// faked clock (and the real clock when these tests do not fake timers).
	beforeEach(() => installFakeRuntimeClock());
	afterEach(() => releaseRuntimeClock());

	function setup(bpOptions = { enabled: true }) {
		const c = createCursor({
			throttle: 0,
			topicThrottle: 0,
			backpressure: bpOptions,
			select: (ud) => ({ id: ud.id })
		});
		const p = mockWalkPlatform();
		return { c, p };
	}

	it('validates backpressure.maxBufferedBytes', () => {
		expect(() => createCursor({ backpressure: { enabled: true, maxBufferedBytes: 0 } })).toThrow('positive integer');
		expect(() => createCursor({ backpressure: { enabled: true, maxBufferedBytes: 1.5 } })).toThrow('positive integer');
		expect(() => createCursor({ backpressure: { enabled: true, maxBufferedBytes: -1 } })).toThrow('positive integer');
		expect(() => createCursor({ backpressure: { enabled: true } })).not.toThrow(); // default cap
	});

	it('accepts the boolean shorthand and rejects a half-set or mistyped object', () => {
		expect(() => createCursor({ backpressure: true })).not.toThrow();
		expect(() => createCursor({ viewport: true })).not.toThrow();
		// tuning key without enabled is almost certainly a forgotten enabled:true
		expect(() => createCursor({ backpressure: { maxBufferedBytes: 4096 } })).toThrow('enabled');
		expect(() => createCursor({ viewport: { padding: 512 } })).toThrow('enabled');
		// non-boolean, non-object
		expect(() => createCursor({ viewport: 1 })).toThrow('true or an options object');
		expect(() => createCursor({ backpressure: 'x' })).toThrow('true or an options object');
	});

	it('viewport: true / backpressure: true actually engage the walk', () => {
		const c = createCursor({ throttle: 0, topicThrottle: 0, backpressure: true, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const a = mockWs({ id: 'A' });
		p.addSubscriber(a, CURSOR);
		c.update(a, 'board', { x: 1, y: 1 }, p);
		expect(c.stats().perSubscriberFlushes).toBe(1); // shorthand enabled backpressure -> walk
	});

	it('routes through the per-subscriber walk (sends), not the shared frame, for positions', () => {
		const { c, p } = setup();
		const a = mockWs({ id: 'A' });
		const b = mockWs({ id: 'B' });
		p.addSubscriber(a, CURSOR);
		p.addSubscriber(b, CURSOR);

		c.update(a, 'board', { x: 1, y: 2 }, p);

		// join is still a shared-frame broadcast; positions go per-subscriber.
		expect(p.published.map((e) => e.event)).toEqual(['join']);
		const updates = p.sent.filter((e) => e.event === 'update');
		expect(updates).toHaveLength(2); // delivered to both subscribers individually
		expect(updates.every((e) => e.data.data).valueOf()).toBeTruthy();
		expect(c.stats().perSubscriberFlushes).toBe(1);
		expect(c.stats().bpSkips).toBe(0);
	});

	it('skips a subscriber over the cap and lets it catch up on the next flush', () => {
		const { c, p } = setup({ enabled: true, maxBufferedBytes: 1024 });
		const a = mockWs({ id: 'A' });
		const slow = mockWs({ id: 'S' });
		p.addSubscriber(a, CURSOR);
		p.addSubscriber(slow, CURSOR);
		p.setBuffered(slow, 4096); // over the 1 KiB cap

		c.update(a, 'board', { x: 1, y: 1 }, p);
		expect(p.sentTo(slow)).toHaveLength(0); // skipped
		// healthy subscriber unaffected (its own first move also hands it its
		// roster key as the single-target 'you' event)
		expect(p.sentTo(a).map((e) => e.event)).toEqual(['you', 'update']);
		expect(c.stats().bpSkips).toBe(1);

		// Next flush, the slow consumer has drained below the cap: it receives
		// the LATEST position, not a replay of the skipped frame.
		p.reset();
		p.setBuffered(slow, 0);
		c.update(a, 'board', { x: 9, y: 9 }, p);
		const got = p.sentTo(slow);
		expect(got).toHaveLength(1);
		expect(got[0].data.data).toEqual({ x: 9, y: 9 });
		expect(c.stats().bpSkips).toBe(1); // no new skip
	});

	it('a closed/unknown ws reads bufferedAmount 0 and is never falsely skipped', () => {
		const { c, p } = setup({ enabled: true, maxBufferedBytes: 1024 });
		const a = mockWs({ id: 'A' });
		p.addSubscriber(a, CURSOR); // never setBuffered -> reads 0
		c.update(a, 'board', { x: 1, y: 1 }, p);
		expect(p.sentTo(a).filter((e) => e.event === 'update')).toHaveLength(1);
		expect(c.stats().bpSkips).toBe(0);
	});

	it('coalesces multiple movers into one per-subscriber bulk under topicThrottle', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, topicThrottle: 16, backpressure: { enabled: true }, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const a = mockWs({ id: 'A' });
		const b = mockWs({ id: 'B' });
		const viewer = mockWs({ id: 'V' });
		[a, b, viewer].forEach((ws) => p.addSubscriber(ws, CURSOR));

		c.update(a, 'board', { x: 1, y: 1 }, p);
		c.update(b, 'board', { x: 2, y: 2 }, p);
		expect(p.sent.filter((e) => e.event === 'bulk' || e.event === 'update')).toHaveLength(0); // nothing before the tick

		vi.advanceTimersByTime(16);
		const bulks = p.sent.filter((e) => e.event === 'bulk');
		expect(bulks).toHaveLength(3); // one bulk per subscriber
		expect(bulks[0].data).toHaveLength(2); // both movers coalesced
		vi.useRealTimers();
	});

	it('degrades to the shared frame on a platform without forEachSubscriber (no throw)', () => {
		const c = createCursor({ throttle: 0, topicThrottle: 0, backpressure: { enabled: true }, select: (ud) => ({ id: ud.id }) });
		const p = mockPlatform(); // minimal: no forEachSubscriber / bufferedAmount
		const a = mockWs({ id: 'A' });
		expect(() => c.update(a, 'board', { x: 1, y: 1 }, p)).not.toThrow();
		// fell back to the shared publish fan-out (join + update on published[]);
		// only the mover's single-target 'you' goes through send.
		expect(p.published.map((e) => e.event)).toEqual(['join', 'update']);
		expect(p.sent.map((e) => e.event)).toEqual(['you']);
	});

	it('does not touch the per-subscriber primitives when backpressure is disabled', () => {
		const c = createCursor({ throttle: 0, topicThrottle: 0, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const forEachSpy = vi.spyOn(p, 'forEachSubscriber');
		const bufferedSpy = vi.spyOn(p, 'bufferedAmount');
		const a = mockWs({ id: 'A' });
		p.addSubscriber(a, CURSOR);

		c.update(a, 'board', { x: 1, y: 1 }, p);

		expect(forEachSpy).not.toHaveBeenCalled();
		expect(bufferedSpy).not.toHaveBeenCalled();
		// zero-config path: positions on the shared frame, nothing per-subscriber
		expect(p.published.map((e) => e.event)).toEqual(['join', 'update']);
		expect(c.stats().perSubscriberFlushes).toBe(0);
	});

	it('keeps two trackers in one process isolated (factory-closure scratch)', () => {
		const { c: c1, p: p1 } = setup();
		const { c: c2, p: p2 } = setup();
		const a = mockWs({ id: 'A' });
		const b = mockWs({ id: 'B' });
		p1.addSubscriber(a, CURSOR);
		p2.addSubscriber(b, CURSOR);

		c1.update(a, 'board', { x: 11, y: 11 }, p1);
		c2.update(b, 'board', { x: 22, y: 22 }, p2);

		const updatesTo = (p, ws) => p.sentTo(ws).filter((e) => e.event === 'update');
		expect(updatesTo(p1, a)[0].data.data).toEqual({ x: 11, y: 11 });
		expect(updatesTo(p2, b)[0].data.data).toEqual({ x: 22, y: 22 });
		expect(p1.sentTo(b)).toHaveLength(0);
		expect(p2.sentTo(a)).toHaveLength(0);
	});

	it('delivers to every healthy subscriber and skips only the over-cap ones', () => {
		const { c, p } = setup({ enabled: true, maxBufferedBytes: 1024 });
		const mover = mockWs({ id: 'M' });
		const healthy = [mockWs({ id: 'H1' }), mockWs({ id: 'H2' }), mockWs({ id: 'H3' })];
		const slow = [mockWs({ id: 'S1' }), mockWs({ id: 'S2' })];
		[mover, ...healthy, ...slow].forEach((ws) => p.addSubscriber(ws, CURSOR));
		slow.forEach((ws) => p.setBuffered(ws, 99999));

		c.update(mover, 'board', { x: 7, y: 7 }, p);

		// mover + 3 healthy receive; 2 slow skipped.
		expect(p.sent.filter((e) => e.event === 'update')).toHaveLength(4);
		slow.forEach((ws) => expect(p.sentTo(ws)).toHaveLength(0));
		expect(c.stats().bpSkips).toBe(2);
		expect(c.stats().perSubscriberFlushes).toBe(1);
	});
});

describe('cursor plugin - viewport culling', () => {
	const CURSOR = '__cursor:board';

	// The coalescing scheduler reads duration time through the injectable runtime
	// clock; bind it to the global Date.now() so the tick deadline math follows a
	// faked clock (and the real clock when these tests do not fake timers).
	beforeEach(() => installFakeRuntimeClock());
	afterEach(() => releaseRuntimeClock());

	function viewportTracker(extra = {}) {
		return createCursor({
			throttle: 0,
			topicThrottle: 0,
			viewport: { enabled: true },
			select: (ud) => ({ id: ud.id }),
			...extra
		});
	}

	// Positions delivered to a subscriber, as a sorted "x,y" set, across both
	// the single-mover `update` and coalesced `bulk` wire shapes.
	function deliveredPositions(p, ws) {
		const out = [];
		for (const e of p.sentTo(ws)) {
			if (e.event === 'update') out.push(`${e.data.data.x},${e.data.data.y}`);
			else if (e.event === 'bulk') for (const it of e.data) out.push(`${it.data.x},${it.data.y}`);
		}
		return out.sort();
	}

	it('validates viewport.padding / viewport.cell and position', () => {
		expect(() => createCursor({ viewport: { enabled: true, padding: -1 } })).toThrow('non-negative');
		expect(() => createCursor({ viewport: { enabled: true, cell: 0 } })).toThrow('positive');
		expect(() => createCursor({ viewport: { enabled: true, cell: -5 } })).toThrow('positive');
		expect(() => createCursor({ position: 'bad' })).toThrow('function');
		expect(() => createCursor({ viewport: { enabled: true } })).not.toThrow();
	});

	it('keeps the shared fast path when viewport is enabled but nobody reports a rect', () => {
		const c = viewportTracker();
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' }); // never reports a rect
		p.addSubscriber(viewer, CURSOR);

		c.update(mockWs({ id: 'M' }), 'board', { x: 99999, y: 99999 }, p);

		// Zero reporters -> one shared publish, not an O(connections) walk.
		// The mover's single-target 'you' is the only send.
		expect(p.published.map((e) => e.event)).toEqual(['join', 'update']);
		expect(p.sent.map((e) => e.event)).toEqual(['you']);
		expect(c.stats().perSubscriberFlushes).toBe(0);
	});

	it('never culls a non-reporting subscriber even when the walk is active', () => {
		const c = viewportTracker();
		const p = mockWalkPlatform();
		const reporter = mockWs({ id: 'R' });
		const nonReporter = mockWs({ id: 'N' });
		p.addSubscriber(reporter, CURSOR);
		p.addSubscriber(nonReporter, CURSOR);
		// The reporter's rect flips the topic onto the per-subscriber walk.
		c.viewport(reporter, 'board', { x: 0, y: 0, w: 10, h: 10, zoom: 1 });

		c.update(mockWs({ id: 'M' }), 'board', { x: 99999, y: 99999 }, p);

		expect(deliveredPositions(p, reporter)).toEqual([]); // culled (far outside)
		expect(deliveredPositions(p, nonReporter)).toEqual(['99999,99999']); // whole-board, never culled
		expect(c.stats().perSubscriberFlushes).toBe(1);
	});

	it('returns to the shared fast path after the last reporter leaves', () => {
		const c = viewportTracker();
		const p = mockWalkPlatform();
		const reporter = mockWs({ id: 'R' });
		p.addSubscriber(reporter, CURSOR);
		c.viewport(reporter, 'board', { x: 0, y: 0, w: 10, h: 10, zoom: 1 });
		c.update(mockWs({ id: 'M' }), 'board', { x: 5, y: 5 }, p);
		expect(c.stats().perSubscriberFlushes).toBe(1); // walked while a reporter existed

		c.remove(reporter, p); // last reporter gone -> reporter count back to 0
		p.reset();
		const viewer = mockWs({ id: 'V2' });
		p.addSubscriber(viewer, CURSOR);
		c.update(mockWs({ id: 'M2' }), 'board', { x: 6, y: 6 }, p);
		// Back on the shared frame; only the mover's 'you' goes through send.
		expect(p.published.map((e) => e.event)).toContain('update');
		expect(p.sent.map((e) => e.event)).toEqual(['you']);
		expect(c.stats().perSubscriberFlushes).toBe(1); // unchanged - no walk this flush
	});

	it('culls movers outside a reporter viewport, keeping the padding band', () => {
		const c = viewportTracker(); // default padding 256
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });

		c.update(mockWs({ id: 'near' }), 'board', { x: 500, y: 500 }, p); // inside
		c.update(mockWs({ id: 'band' }), 'board', { x: 1100, y: 500 }, p); // in 256 padding band
		c.update(mockWs({ id: 'far' }), 'board', { x: 2000, y: 500 }, p); // beyond padding

		expect(deliveredPositions(p, viewer)).toEqual(['1100,500', '500,500']);
		expect(c.stats().culledEntriesDropped).toBe(1); // the far mover, withheld from V
	});

	it('widens the overscan for a zoomed-out subscriber', () => {
		const c = viewportTracker(); // padding 256
		const p = mockWalkPlatform();
		const z1 = mockWs({ id: 'Z1' });
		const zHalf = mockWs({ id: 'ZH' });
		p.addSubscriber(z1, CURSOR);
		p.addSubscriber(zHalf, CURSOR);
		c.viewport(z1, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 }); // band -> 1256
		c.viewport(zHalf, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 0.5 }); // pad 512 -> 1512

		c.update(mockWs({ id: 'M' }), 'board', { x: 1400, y: 500 }, p);

		expect(deliveredPositions(p, z1)).toEqual([]); // 1400 > 1256, culled
		expect(deliveredPositions(p, zHalf)).toEqual(['1400,500']); // 1400 < 1512, delivered
	});

	it('delivers a coordinate-less frame to every subscriber (null-pos always visible)', () => {
		const c = viewportTracker();
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1, h: 1, zoom: 1 }); // excludes ~everything

		c.update(mockWs({ id: 'M' }), 'board', { stroke: 'abc' }, p); // no x/y -> position null

		expect(p.sentTo(viewer).filter((e) => e.event === 'update')).toHaveLength(1);
		expect(c.stats().culledEntriesDropped).toBe(0); // a null-pos entry is never "dropped"
	});

	it('a position extractor that throws degrades that entry to always-delivered', () => {
		const c = viewportTracker({ position: () => { throw new Error('boom'); } });
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1, h: 1, zoom: 1 });

		expect(() => c.update(mockWs({ id: 'M' }), 'board', { x: 5, y: 5 }, p)).not.toThrow();
		expect(p.sentTo(viewer).filter((e) => e.event === 'update')).toHaveLength(1);
	});

	it('sends a single visible mover as update and several as bulk, none as nothing', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const one = mockWs({ id: 'one' }); // viewport holds exactly one mover
		const many = mockWs({ id: 'many' }); // holds several
		const none = mockWs({ id: 'none' }); // holds zero
		[one, many, none].forEach((ws) => p.addSubscriber(ws, CURSOR));
		c.viewport(one, 'board', { x: 0, y: 0, w: 10, h: 10, zoom: 1 });
		c.viewport(many, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });
		c.viewport(none, 'board', { x: 50000, y: 50000, w: 10, h: 10, zoom: 1 });

		c.update(mockWs({ id: 'a' }), 'board', { x: 5, y: 5 }, p);
		c.update(mockWs({ id: 'b' }), 'board', { x: 400, y: 400 }, p);
		c.update(mockWs({ id: 'd' }), 'board', { x: 700, y: 700 }, p);
		vi.advanceTimersByTime(16);

		expect(p.sentTo(one).map((e) => e.event)).toEqual(['update']); // just (5,5)
		const manyEv = p.sentTo(many);
		expect(manyEv).toHaveLength(1);
		expect(manyEv[0].event).toBe('bulk');
		expect(manyEv[0].data).toHaveLength(3);
		expect(p.sentTo(none)).toHaveLength(0); // empty slice -> no frame
		vi.useRealTimers();
	});

	// Grid positions and a viewport rect; the visible set is whatever a flat
	// bounds test yields, independent of whether the index was built.
	function gridScenario(c, p, count) {
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 2000, h: 2000, zoom: 1 });
		const pad = 256;
		const expected = [];
		for (let i = 0; i < count; i++) {
			const x = (i * 137) % 4000; // spread across and beyond the rect
			const y = (i * 251) % 4000;
			c.update(mockWs({ id: 'm' + i }), 'board', { x, y }, p);
			if (x >= -pad && x <= 2000 + pad && y >= -pad && y <= 2000 + pad) expected.push(`${x},${y}`);
		}
		return { viewer, expected: expected.sort() };
	}

	it('direct path (below crossover) matches a brute-force bounds test', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const { viewer, expected } = gridScenario(c, p, 20); // < 64 -> direct
		vi.advanceTimersByTime(16);
		expect(deliveredPositions(p, viewer)).toEqual(expected);
		vi.useRealTimers();
	});

	it('bounds an index axis before walking any cells', () => {
		const edge = Number.MAX_SAFE_INTEGER;
		expect(cellSpan(edge - 1, edge)).toBe(2);
		expect(cellSpan(-edge, -edge + 1)).toBe(2);
		expect(cellSpan(-32768, 32767)).toBe(65536);
		for (const [first, last] of [
			[-32768, 32768], [edge + 1, edge + 1], [-Infinity, 0],
			[0, Infinity], [NaN, NaN], [1, 0]
		]) {
			expect(cellSpan(first, last)).toBe(0);
		}
	});

	it('indexed path (above crossover) matches the same brute-force bounds test', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, maxMovers: Infinity, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const { viewer, expected } = gridScenario(c, p, 600); // > 512 -> indexed
		vi.advanceTimersByTime(16);
		expect(deliveredPositions(p, viewer)).toEqual(expected);
		vi.useRealTimers();
	});

	it('finds a mover by the cell it left as well, and each one once', () => {
		const culler = createViewportCuller(100, 50);
		let seed = 7;
		const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
		const place = () => Math.round(rnd() * 3000) - 500;
		for (let round = 0; round < 60; round++) {
			for (let i = 0; i < 700; i++) {
				const kind = i % 10;
				culler.flushItems[i] = { key: 'k' + i, data: i };
				const now = kind === 0 ? [NaN, NaN] : [place(), place()];
				// Most stay near the place they had.
				const was = kind === 1 ? [NaN, NaN] : kind === 2 ? now : kind < 7 ? now.map((n) => n + rnd() * 60) : [place(), place()];
				culler.flushAt.splice(4 * i, 4, ...now, ...was);
			}
			culler.alwaysVisible.length = 0;
			for (let i = 0; i < 700; i++) if (i % 10 < 2) culler.alwaysVisible.push(i);
			culler.buildFlushCells(700);
			const rect = { x: place(), y: place(), w: 200 + rnd() * 700, h: 300, zoom: rnd() < 0.5 ? 1 : 0.5 };
			const pad = 50 / rect.zoom;
			const inside = (x, y) => x >= rect.x - pad && x <= rect.x + rect.w + pad && y >= rect.y - pad && y <= rect.y + rect.h + pad;
			const want = [];
			for (let i = 0; i < 700; i++) {
				const [x, y, wasX, wasY] = culler.flushAt.slice(4 * i, 4 * i + 4);
				if (i % 10 < 2 || inside(x, y) || inside(wasX, wasY)) want.push(i);
			}
			expect(want.length).toBeLessThan(700);
			const sorted = (list) => list.map((item) => item.data).sort((a, b) => a - b);
			expect(sorted(culler.cullDirect(rect))).toEqual(want);
			expect(sorted(culler.cullIndexed(rect))).toEqual(want);
		}
	});

	it.each([['', {}], [' with a bound on movers and minMove', { maxMovers: 3, minMove: 3, throttle: 30 }], [' without a tick', { topicThrottle: 0 }]])('leaves every viewer who scrolls or falls behind with the true picture%s', async (_, extra) => {
		vi.useFakeTimers();
		try {
			for (let seed = 1; seed <= 12; seed++) {
				let state = seed * 7919;
				const rnd = (n) => (state = (state * 48271) % 2147483647) % n;
				const c = viewportTracker({ topicThrottle: 16, backpressure: { enabled: true, maxBufferedBytes: 10 }, ...extra });
				const p = mockWalkPlatform();
				p.checkSubscribe = async () => null;
				const pictures = new Map();
				const send = p.send;
				p.send = (ws, topic, event, data) => {
					const seen = pictures.get(ws);
					if (seen && event === 'update') seen.set(data.key, data.data);
					if (seen && event === 'bulk') for (const e of data) seen.set(e.key, e.data);
					return send(ws, topic, event, data);
				};
				p.publish = (topic, event, data) => {
					for (const seen of pictures.values()) {
						if (event === 'remove') seen.delete(data.key);
						if (event === 'update') seen.set(data.key, data.data);
						if (event === 'bulk') for (const e of data) seen.set(e.key, e.data);
					}
					return true;
				};
				const join = async () => {
					const ws = mockWs({ id: 'V' });
					pictures.set(ws, new Map());
					p.addSubscriber(ws, CURSOR);
					await c.snapshot(ws, 'board', p);
					return ws;
				};
				const look = (ws) => c.viewport(ws, 'board', { x: rnd(5000), y: 0, w: 1000, h: 500, zoom: 1 });
				const viewers = [await join(), await join(), await join(), await join()];
				const movers = Array.from({ length: 12 }, (_, i) => mockWs({ id: i }));
				const at = new Map();
				for (let round = 0; round < 12; round++) {
					for (let step = 0; step < 40; step++) {
						const mover = rnd(movers.length);
						const what = rnd(40);
						if (what === 0) {
							c.remove(movers[mover], p);
							movers[mover] = mockWs({ id: mover });
							at.delete(mover);
						} else {
							const x = at.has(mover) && what < 30 ? at.get(mover) + rnd(300) - 150 : rnd(6000);
							at.set(mover, x);
							c.update(movers[mover], 'board', { x, y: rnd(500) }, p);
						}
						if (step % 5 === 0) look(viewers[rnd(3)]);
						const slow = viewers[rnd(4)];
						p.setBuffered(slow, rnd(3) ? 100 : 0);
						if (rnd(30) === 0) await c.snapshot(viewers[rnd(4)], 'board', p);
						if (rnd(100) === 0) {
							const i = rnd(4);
							p.removeSubscriber(viewers[i], CURSOR);
							c.remove(viewers[i], p);
							pictures.delete(viewers[i]);
							viewers[i] = await join();
						}
						await vi.advanceTimersByTimeAsync(rnd(20));
					}
					for (const ws of viewers) p.setBuffered(ws, 0);
					await vi.advanceTimersByTimeAsync(400);
					const list = c.list('board');
					for (const ws of viewers) {
						const rect = c.viewportFor(ws, 'board');
						const inside = (e) => !rect || (e.data.x >= rect.x && e.data.x <= rect.x + rect.w);
						const rows = (from) => from.filter(inside).map((e) => e.key + ' ' + e.data.x).sort();
						const seen = rows([...pictures.get(ws)].map(([key, data]) => ({ key, data })));
						expect(seen, 'seed ' + seed + ' round ' + round).toEqual(rows(list));
					}
				}
				look(viewers[0]);
				c.clear();
				p.reset();
				await vi.advanceTimersByTimeAsync(400);
				expect(p.sent).toEqual([]);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it('answers viewers who scroll from one look at the room, and counts what was not sent', () => {
		vi.useFakeTimers();
		const read = vi.spyOn(Map.prototype, Symbol.iterator);
		try {
			let flushed = 0;
			const c = viewportTracker({ topicThrottle: 16, position: (d) => { flushed++; return d; } });
			const p = mockWalkPlatform();
			const viewers = Array.from({ length: 20 }, (_, i) => mockWs({ id: 'V' + i }));
			const movers = Array.from({ length: 40 }, (_, i) => mockWs({ id: i }));
			const look = (x) => viewers.forEach((ws, i) => c.viewport(ws, 'board', { x: x + 300 * i, y: 0, w: 1000, h: 500 }));
			for (const ws of viewers) p.addSubscriber(ws, CURSOR);
			look(0);
			for (let round = 0; round < 30; round++) {
				movers.forEach((ws, i) => c.update(ws, 'board', { x: 150 * i + round, y: 0 }, p));
				look(round);
				vi.advanceTimersByTime(16);
			}
			vi.advanceTimersByTime(200);
			let sent = 0;
			for (const ws of viewers) sent += deliveredPositions(p, ws).length;
			expect(c.stats().culledEntriesDropped).toBe(flushed * viewers.length - sent);

			// All of them owe the same few moves.
			c.update(movers[0], 'board', { x: 1, y: 1 }, p);
			vi.advanceTimersByTime(200);
			read.mockClear();
			p.sent.length = 0;
			look(5);
			vi.advanceTimersByTime(20);
			expect(p.sent.map((e) => e.data.data)).toEqual(viewers.map(() => ({ x: 1, y: 1 })));
			expect(read.mock.contexts.filter((map) => map.size === movers.length).length).toBeLessThanOrEqual(1);
			c.clear();
		} finally {
			read.mockRestore();
			vi.useRealTimers();
		}
	});

	it.each([
		['somebody who leaves', (c, p, who) => c.remove(who, p), undefined],
		['a move', (c, p, who) => c.update(who, 'board', { x: 5200, y: 0 }, p), 5200]
	])('knows %s while the answers go out', (_, act, place) => {
		vi.useFakeTimers();
		try {
			const c = viewportTracker();
			const p = mockWalkPlatform();
			const viewers = [mockWs({ id: 'V' }), mockWs({ id: 'W' })];
			const [other, mover] = [mockWs({ id: 'O' }), mockWs({ id: 'M' })];
			for (const ws of viewers) {
				p.addSubscriber(ws, CURSOR);
				c.viewport(ws, 'board', { x: 0, y: 0, w: 1000, h: 500 });
			}
			c.update(other, 'board', { x: 5000, y: 0 }, p);
			c.update(mover, 'board', { x: 5100, y: 0 }, p);
			const { key } = c.list('board')[1];
			const picture = new Map();
			let acted = false;
			const { send, publish } = p;
			p.publish = (topic, event, data) => {
				if (event === 'remove') picture.delete(data.key);
				return publish(topic, event, data);
			};
			p.send = (ws, topic, event, data) => {
				if (ws === viewers[1]) for (const e of [data].flat()) picture.set(e.key, e.data.x);
				if (!acted) { acted = true; act(c, p, mover); }
				return send(ws, topic, event, data);
			};
			for (const ws of viewers) c.viewport(ws, 'board', { x: 4600, y: 0, w: 1000, h: 500 });
			vi.advanceTimersByTime(10);
			expect(picture.size).toBe(place ? 2 : 1);
			expect(picture.get(key)).toBe(place);
			c.clear();
		} finally {
			vi.useRealTimers();
		}
	});

	it('knows what a viewer lacks whose first visible part comes from a delivery callback', () => {
		vi.useFakeTimers();
		try {
			const c = viewportTracker();
			const p = mockWalkPlatform();
			const [near, late, mover] = [mockWs({ id: 'N' }), mockWs({ id: 'L' }), mockWs({ id: 'M' })];
			p.addSubscriber(near, CURSOR);
			p.addSubscriber(late, CURSOR);
			const look = (ws, x) => c.viewport(ws, 'board', { x, y: 0, w: 1000, h: 500 });
			look(near, 5000);
			c.update(mover, 'board', { x: 5000, y: 0 }, p);
			const { send } = p;
			p.send = (ws, ...rest) => {
				if (ws === near) look(late, 0);
				return send(ws, ...rest);
			};
			c.update(mover, 'board', { x: 6000, y: 0 }, p);
			expect(deliveredPositions(p, late)).toEqual(['5000,0']);
			look(late, 5500);
			vi.advanceTimersByTime(10);
			expect(deliveredPositions(p, late)).toEqual(['5000,0', '6000,0']);
			c.clear();
		} finally {
			vi.useRealTimers();
		}
	});

	it('takes a cursor off the screen when the flush on the way to a viewer has failed', () => {
		vi.useFakeTimers();
		try {
			const c = viewportTracker({ topicThrottle: 16 });
			const p = mockWalkPlatform();
			const viewer = mockWs({ id: 'V' });
			const mover = mockWs({ id: 'M' });
			p.addSubscriber(viewer, CURSOR);
			c.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000 });
			c.update(mover, 'board', { x: 500, y: 0 }, p);
			vi.advanceTimersByTime(20);
			c.update(mover, 'board', { x: 5000, y: 0 }, p);
			const broken = mockWs({ id: 'B' });
			p.removeSubscriber(viewer, CURSOR);
			p.addSubscriber(broken, CURSOR);
			p.addSubscriber(viewer, CURSOR);
			const send = p.send;
			p.send = (ws, ...rest) => {
				if (ws === broken) throw new Error('encode fixture');
				return send(ws, ...rest);
			};
			vi.advanceTimersByTime(20);
			p.removeSubscriber(broken, CURSOR);
			c.update(mover, 'board', { x: 6000, y: 0 }, p);
			vi.advanceTimersByTime(20);
			expect(p.sentTo(viewer).at(-1)).toMatchObject({ event: 'update', data: { data: { x: 6000 } } });
			c.clear();
		} finally {
			vi.useRealTimers();
		}
	});

	it('sends a viewer what it missed when another topic pushes its visible part out', () => {
		vi.useFakeTimers();
		try {
			const c = viewportTracker({ topicThrottle: 16, maxTopics: 1 });
			const p = mockWalkPlatform();
			const viewer = mockWs({ id: 'V' });
			const mover = mockWs({ id: 'M' });
			p.addSubscriber(viewer, CURSOR);
			const xs = () => p.sentTo(viewer).map((e) => e.data.data.x);
			c.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000 });
			c.update(mover, 'board', { x: 500, y: 0 }, p);
			vi.advanceTimersByTime(20);
			c.viewport(viewer, 'board', { x: 40_000, y: 0, w: 1000, h: 1000 });
			vi.advanceTimersByTime(200);
			c.update(mover, 'board', { x: 5000, y: 0 }, p);
			vi.advanceTimersByTime(20);
			expect(xs().at(-1)).toBe(500);
			c.viewport(viewer, 'other', { x: 0, y: 0, w: 1000, h: 1000 });
			vi.advanceTimersByTime(200);
			expect(xs().at(-1)).toBe(5000);
			c.clear();
		} finally {
			vi.useRealTimers();
		}
	});

	describe('what a delivery callback does during a walk', () => {
		let c, p, wire, mover, near, far, onSend;

		beforeEach(() => {
			vi.useFakeTimers();
			c = viewportTracker();
			p = mockWalkPlatform();
			wire = [];
			onSend = () => {};
			// Everything that far, the last one in the walk, is sent.
			const note = (event, data) => wire.push(event === 'update' ? data.data.x : event);
			const { send } = p;
			p.publish = (_topic, event, data) => { note(event, data); return true; };
			p.send = (ws, topic, event, data) => {
				if (ws === far) note(event, data);
				if (event === 'update') onSend(ws, data.data.x);
				return send(ws, topic, event, data);
			};
			[mover, near, far] = [mockWs({ id: 'M' }), mockWs({ id: 'N' }), mockWs({ id: 'F' })];
			p.addSubscriber(near, CURSOR);
			p.addSubscriber(far, CURSOR);
			c.viewport(near, 'board', { x: 0, y: 0, w: 100, h: 100 });
			c.update(mover, 'board', { x: 0, y: 0 }, p);
			wire.length = 0;
		});
		afterEach(() => {
			c.clear();
			vi.useRealTimers();
		});
		const to = (x, who = mover) => c.update(who, 'board', { x, y: 0 }, p);
		/** Run `act` when near gets the cursor at `x`, before far has got it. */
		const when = (x, act) => { onSend = (ws, at) => { if (ws === near && at === x) act(); }; };

		it('keeps the order of moves, also of moves they cause', () => {
			onSend = (ws, x) => { if (ws === near && x < 4) to(x + 1); };
			to(1);
			vi.advanceTimersByTime(10);
			expect(wire).toEqual([1, 2, 3, 4]);
		});

		it('sends no move of somebody who has left, and the removal last', () => {
			when(1, () => { to(2); c.remove(mover, p); });
			to(1);
			expect(wire).toEqual([1, 'remove']);
			expect(c.list('board')).toEqual([]);
		});

		it('sends a rejoin and its move after the removal', () => {
			when(1, () => { to(2); c.remove(mover, p); to(3); });
			to(1);
			expect(wire).toEqual([1, 'remove', 'join', 3]);
		});

		it('sends the removals of clear(), and works on', () => {
			when(1, () => { to(2); c.clear(); });
			to(1);
			expect(wire).toEqual(['remove']);
			to(5);
			expect(wire).toEqual(['remove', 'join', 5]);
		});

		it('sends the moves behind one that fails', () => {
			onSend = (ws, x) => {
				if (ws !== near) return;
				if (x === 1) { to(2); to(3); throw new Error('first'); }
				if (x === 2) throw new Error('second');
			};
			expect(() => to(1)).toThrow('first');
			expect(wire).toEqual([3]);
			expect(p.sentTo(near).at(-1).data.data.x).toBe(3);
		});

		it('leaves the event loop alone when every delivery causes a move', () => {
			let x = 0;
			onSend = (ws) => { if (ws === near && x < 1000) to(++x % 100); };
			to(1);
			expect(wire.length).toBeLessThan(5);
			vi.advanceTimersByTime(1100);
			expect(wire.length).toBe(1001);
		});
	});

	describe('moves of another worker', () => {
		const { receivers } = workerRelay;
		let there, away, here, p, viewer, mover, connected;

		beforeEach(() => {
			vi.useFakeTimers();
			receivers.clear(); // trackers of other tests
			[there, here] = [viewportTracker(), viewportTracker()];
			[away, p] = [mockWalkPlatform(), mockWalkPlatform()];
			p.checkSubscribe = async () => null;
			[viewer, mover] = [mockWs({ id: 'V' }), mockWs({ id: 'M' })];
			connected = true;
			// What the runtime does with it on the other worker. Both trackers are in
			// this thread, so `there` must not see its own frames.
			const relay = (topic, key, event, data, envelope) => {
				if (!connected) return;
				const own = [...receivers][0];
				receivers.delete(own);
				const taken = receiveRelayed(topic, key, event, data, envelope, p);
				const rest = [...receivers];
				receivers.clear();
				for (const receiver of [own, ...rest]) receivers.add(receiver);
				if (!taken) p.publish(topic, event ?? JSON.parse(envelope).event, data);
			};
			away.publish = (topic, event, data) => relay(topic, null, undefined, undefined, JSON.stringify({ topic, event, data }));
			workerRelay.send = (topic, event, data, key) => relay(topic, key, event, JSON.parse(JSON.stringify(data)), null);
			p.addSubscriber(viewer, CURSOR);
			here.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000 });
		});
		afterEach(() => {
			there.clear();
			here.clear();
			workerRelay.send = null;
			vi.useRealTimers();
		});
		const to = (x) => there.update(mover, 'board', { x, y: 0 }, away);
		const got = () => p.sentTo(viewer).flatMap((e) => [e.data].flat()).map((e) => e.data?.x);
		const look = (x) => {
			here.viewport(viewer, 'board', { x, y: 0, w: 1000, h: 1000 });
			vi.advanceTimersByTime(200);
		};

		it.each([['nobody there', () => {}], ['somebody there too', () => there.viewport(mover, 'board', { x: 0, y: 0, w: 1, h: 1 })]])('culls them here when %s reports a visible part', (_, prepare) => {
			prepare();
			for (const x of [9000, 9100, 500, 5000, 5100]) to(x);
			expect(got()).toEqual([500, 5000]);
			look(5050);
			expect(got()).toEqual([500, 5000, 5100]);
		});

		it.each([[true, [500, 5000, 5100]], [false, [500, 5000]]])('sends a cursor that rests after 100 s when its worker lives: %s', (lives, want) => {
			for (const x of [500, 5000, 5100]) to(x);
			connected = lives;
			vi.advanceTimersByTime(100_000);
			look(5050);
			expect(got()).toEqual(want);
		});

		it('has them in a snapshot, and not after they have left', async () => {
			for (const x of [500, 5000, 5100]) to(x);
			const late = mockWs({ id: 'L' });
			await here.snapshot(late, 'board', p);
			expect(p.sentTo(late).at(-1)).toMatchObject({ event: 'bulk', data: [{ data: { x: 5100 } }] });
			there.remove(mover, away);
			await here.snapshot(late, 'board', p);
			expect(p.sentTo(late).at(-1)).toMatchObject({ event: 'bulk', data: [] });
			look(5050);
			expect(got()).toEqual([500, 5000]);
		});

		it('leaves the room to the tracker whose viewers report a visible part', () => {
			viewportTracker();
			const [sender, ref, twin] = receivers;
			twin.deref().key = sender.deref().key;
			receivers.delete(ref);
			receivers.add(ref); // the twin comes first
			there.viewport(mover, 'board', { x: 0, y: 0, w: 1, h: 1 });
			for (const x of [500, 5000, 5100]) to(x);
			expect(got()).toEqual([500, 5000]);
		});

		it('delivers them after clear() to viewers that are still there', () => {
			there.viewport(mover, 'board', { x: 0, y: 0, w: 1, h: 1 });
			here.clear();
			for (const x of [500, 5000]) to(x);
			expect(got()).toEqual([500, 5000]);
		});

		it('leaves other rooms to a tracker with the same buffer limit, first of all to the same one', () => {
			const trackers = [10, 1000, 1000].map((maxBufferedBytes) => createCursor({ backpressure: { enabled: true, maxBufferedBytes } }));
			const same = [...receivers].at(-1).deref().key;
			const taken = (key) => {
				const before = trackers.map((tracker) => tracker.stats().bpSkips);
				const answer = receiveRelayed('__cursor:other', key, 'update', { key: 'k', data: { x: 1, y: 1 } }, null, p);
				for (const tracker of trackers) tracker.clear(); // else it keeps the room for the slow viewer
				return answer && trackers.map((tracker, i) => tracker.stats().bpSkips - before[i]);
			};
			p.addSubscriber(viewer, '__cursor:other');
			p.setBuffered(viewer, 5000);
			expect(taken(same)).toEqual([0, 0, 1]);
			expect(taken('1000/0')).toEqual([0, 1, 0]);
			expect(taken('10/0')).toEqual([1, 0, 0]);
			expect(taken('100/0')).toBe(false);
		});

		it.each(['/1', '/about', '1000/7'])('leaves a coalesced message of the application alone (key %s)', (key) => {
			createCursor({ backpressure: { enabled: true, maxBufferedBytes: 1000 } });
			for (const [event, data] of [['update', { title: 'new' }], ['update', null], ['bulk', { rows: 1 }]]) {
				expect(receiveRelayed('page', key, event, data, null, p)).toBe(false);
			}
			expect(p.sentTo(viewer)).toEqual([]);
		});

		it('keeps a report that a delivery ended and began again', () => {
			const { send } = p;
			const report = () => here.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000 });
			here.remove(viewer, p);
			there.viewport(mover, 'board', { x: 0, y: 0, w: 1, h: 1 });
			p.send = (...frame) => {
				p.send = send;
				report();
				here.remove(viewer, p);
				report();
				return send(...frame);
			};
			to(500);
			expect(p.send).toBe(send);
			expect(() => here.remove(viewer, p)).not.toThrow();
		});

		it('does not speed up a delivery that moves a cursor each time', () => {
			const { send } = p;
			let moves = 0;
			p.send = (ws, topic, event, data) => {
				if (event === 'update') here.update(viewer, 'board', { x: ++moves % 100, y: 0 }, p);
				return send(ws, topic, event, data);
			};
			to(1);
			const timers = vi.getTimerCount();
			const before = moves;
			for (let x = 2; x < 7; x++) to(x);
			// One for each frame that came in. The rest waits for the timer.
			expect(moves - before).toBe(5);
			expect(vi.getTimerCount()).toBe(timers);
			p.send = send;
		});
	});

	it('bounds a tick at 64 movers by default', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, select: (ud) => ({ id: ud.id }) });
		const p = mockPlatform();
		for (let i = 0; i < 65; i++) c.update(mockWs({ id: 'm' + i }), 'board', { x: i, y: i }, p);
		vi.advanceTimersByTime(0);
		const first = p.published.filter((e) => e.event === 'bulk' || e.event === 'update');
		expect(first.map((e) => (e.event === 'bulk' ? e.data.length : 1))).toEqual([64]);
		expect(c.stats().moversDeferred).toBe(1);
		vi.advanceTimersByTime(16);
		const all = p.published.filter((e) => e.event === 'bulk' || e.event === 'update');
		expect(all.map((e) => (e.event === 'bulk' ? e.data.length : 1))).toEqual([64, 1]);
		vi.useRealTimers();
	});

	it('never delivers a waiting mover after its remove', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, maxMovers: 2, select: (ud) => ({ id: ud.id }) });
		const p = mockPlatform();
		const sockets = [];
		for (let i = 0; i < 10; i++) {
			const ws = mockWs({ id: 'm' + i });
			sockets.push(ws);
			c.update(ws, 'board', { x: i, y: i }, p);
		}
		vi.advanceTimersByTime(0); // m0, m1 out; m2..m9 wait
		const gone = sockets[6];
		const goneKey = p.published.find((e) => e.event === 'join' && e.data.user.id === 'm6').data.key;
		c.remove(gone, p);
		const removedAt = p.published.length;
		vi.advanceTimersByTime(16 * 10);
		const after = p.published.slice(removedAt).filter((e) => e.event === 'bulk' || e.event === 'update')
			.flatMap((e) => (e.event === 'bulk' ? e.data : [e.data]));
		expect(after.map((entry) => entry.key)).not.toContain(goneKey);
		expect(after).toHaveLength(7);
		vi.useRealTimers();
	});

	it('warns once that maxMovers is inert with topicThrottle: 0', async () => {
		vi.resetModules();
		const { createCursor: fresh } = await import('../src/plugins/cursor/server.js');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const inert = () => warn.mock.calls.map((call) => String(call[0])).filter((l) => l.includes('maxMovers has no effect')).length;
		fresh({ topicThrottle: 0 });
		fresh({ maxMovers: 8 });
		fresh({ topicThrottle: 0, maxMovers: null });
		fresh({ topicThrottle: 0, maxMovers: Infinity });
		expect(inert(), 'no finite maxMovers, or a tick to bound').toBe(0);
		fresh({ topicThrottle: 0, maxMovers: 8 });
		fresh({ topicThrottle: 0, maxMovers: 8 });
		expect(inert()).toBe(1);
		warn.mockRestore();
	});

	it('splits an over-limit tick across later ticks on the per-subscriber walk too', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, maxMovers: 4, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });
		for (let i = 0; i < 10; i++) c.update(mockWs({ id: 'm' + i }), 'board', { x: i, y: i }, p);
		const sizes = () => p.sentTo(viewer).filter((e) => e.event === 'bulk' || e.event === 'update')
			.map((e) => (e.event === 'bulk' ? e.data.length : 1));
		vi.advanceTimersByTime(0);
		expect(sizes()).toEqual([4]);
		vi.advanceTimersByTime(16);
		expect(sizes()).toEqual([4, 4]);
		vi.advanceTimersByTime(16);
		expect(sizes()).toEqual([4, 4, 2]);
		expect(c.stats().moversDeferred).toBe(6 + 2);
		vi.useRealTimers();
	});

	it('delivers everything (no blank board) for a degenerate wide viewport (deliver-all clamp)', () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, maxMovers: Infinity, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		// A huge rect spans far more cells than there are movers -> clamp to all.
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 100000, h: 100000, zoom: 1 });
		const COUNT = 600; // > 512 -> indexed path where the clamp lives
		for (let i = 0; i < COUNT; i++) c.update(mockWs({ id: 'm' + i }), 'board', { x: i, y: i }, p);
		// A mover far outside the rect a precise cull would drop: the clamp must
		// still deliver it (over-deliver to bound cost), proving no blank board.
		c.update(mockWs({ id: 'far' }), 'board', { x: 9999999, y: 9999999 }, p);
		vi.advanceTimersByTime(16);
		const bulks = p.sentTo(viewer).filter((e) => e.event === 'bulk');
		expect(bulks).toHaveLength(1);
		expect(bulks[0].data).toHaveLength(COUNT + 1); // all delivered, incl. the far one
		vi.useRealTimers();
	});

	it('delivers the whole flush on the indexed path when either axis exceeds the safe grid range, while the direct path still culls', () => {
		vi.useFakeTimers();
		try {
			const c = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, maxMovers: Infinity, select: (ud) => ({ id: ud.id }) });
			const p = mockWalkPlatform();
			const wideViewer = mockWs({ id: 'W' });
			const tallViewer = mockWs({ id: 'T' });
			p.addSubscriber(wideViewer, CURSOR);
			p.addSubscriber(tallViewer, CURSOR);
			// w = 2 ** 25 spans > 65536 cells on X so cellSpan returns 0 while rows = 3 (columns * rows === 0 <= 600).
			c.viewport(wideViewer, 'board', { x: 0, y: 0, w: 2 ** 25, h: 100, zoom: 1 });
			// Symmetric Y-axis overflow: cellSpan returns 0 on Y while columns = 3.
			c.viewport(tallViewer, 'board', { x: 0, y: 0, w: 100, h: 2 ** 25, zoom: 1 });

			const COUNT = 600; // >= 512 -> indexed path
			for (let i = 0; i < COUNT; i++) {
				// Place half the movers far outside the narrow axis so exact culling would drop them.
				const x = i % 2 === 0 ? i : 50_000 + i;
				const y = i % 2 === 0 ? 50_000 + i : i;
				c.update(mockWs({ id: 'm' + i }), 'board', { x, y }, p);
			}
			vi.advanceTimersByTime(16);

			const wideBulks = p.sentTo(wideViewer).filter((e) => e.event === 'bulk');
			const tallBulks = p.sentTo(tallViewer).filter((e) => e.event === 'bulk');
			expect(wideBulks).toHaveLength(1);
			expect(wideBulks[0].data).toHaveLength(COUNT);
			expect(tallBulks).toHaveLength(1);
			expect(tallBulks[0].data).toHaveLength(COUNT);
			expect(c.stats().culledEntriesDropped).toBe(0);

			// Below 512 movers, the direct path still culls oversized viewports by exact bounds.
			const cSmall = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, select: (ud) => ({ id: ud.id }) });
			const pSmall = mockWalkPlatform();
			const smallViewer = mockWs({ id: 'SW' });
			pSmall.addSubscriber(smallViewer, CURSOR);
			cSmall.viewport(smallViewer, 'board', { x: 0, y: 0, w: 2 ** 25, h: 100, zoom: 1 });
			for (let i = 0; i < 10; i++) {
				cSmall.update(mockWs({ id: 's' + i }), 'board', { x: i * 100, y: i < 4 ? 50 : 50_000 }, pSmall);
			}
			vi.advanceTimersByTime(16);
			const smallBulks = pSmall.sentTo(smallViewer).filter((e) => e.event === 'bulk');
			expect(smallBulks).toHaveLength(1);
			expect(smallBulks[0].data).toHaveLength(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it('coalesces cross-task-boundary movers into one culled bulk', async () => {
		vi.useFakeTimers();
		const c = createCursor({ throttle: 0, topicThrottle: 16, viewport: { enabled: true }, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });

		// Half inside the rect, half far outside, each across a microtask boundary.
		for (let i = 0; i < 10; i++) {
			const inside = i % 2 === 0;
			c.update(mockWs({ id: 'm' + i }), 'board', { x: inside ? 100 + i : 90000, y: 100 }, p);
			await Promise.resolve();
		}
		vi.advanceTimersByTime(16);
		const bulks = p.sentTo(viewer).filter((e) => e.event === 'bulk');
		expect(bulks).toHaveLength(1);
		expect(bulks[0].data).toHaveLength(5); // only the 5 inside survive the cull
		vi.useRealTimers();
	});

	it('broadcasts remove to every subscriber, even one culling that cursor', () => {
		const c = viewportTracker();
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		const mover = mockWs({ id: 'M' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1, h: 1, zoom: 1 }); // excludes the mover
		c.update(mover, 'board', { x: 9000, y: 9000 }, p);

		c.remove(mover, p);
		// remove is a shared-frame broadcast (never culled), so it reaches everyone.
		expect(p.published.filter((e) => e.event === 'remove')).toHaveLength(1);
	});

	it('composes with backpressure: an over-cap reporter is skipped before culling', () => {
		const c = createCursor({
			throttle: 0, topicThrottle: 0,
			viewport: { enabled: true },
			backpressure: { enabled: true, maxBufferedBytes: 1024 },
			select: (ud) => ({ id: ud.id })
		});
		const p = mockWalkPlatform();
		const healthy = mockWs({ id: 'H' });
		const slow = mockWs({ id: 'S' });
		[healthy, slow].forEach((ws) => p.addSubscriber(ws, CURSOR));
		c.viewport(healthy, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });
		c.viewport(slow, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });
		p.setBuffered(slow, 99999);

		c.update(mockWs({ id: 'M' }), 'board', { x: 500, y: 500 }, p);

		expect(deliveredPositions(p, healthy)).toEqual(['500,500']);
		expect(p.sentTo(slow)).toHaveLength(0);
		expect(c.stats().bpSkips).toBe(1);
	});

	it('tears down per-flush scratch and viewports on clear(); the tracker still works after', () => {
		const c = viewportTracker();
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		p.addSubscriber(viewer, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });
		c.update(mockWs({ id: 'M' }), 'board', { x: 100, y: 100 }, p);
		expect(c.stats().viewportsReported).toBe(1);

		c.clear();
		expect(c.stats().viewportsReported).toBe(0);
		expect(c.viewportFor(viewer, 'board')).toBeNull();

		// Re-arm and flush again - scratch was reset, not corrupted.
		const v2 = mockWs({ id: 'V2' });
		p.addSubscriber(v2, CURSOR);
		p.reset();
		c.viewport(v2, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });
		c.update(mockWs({ id: 'M2' }), 'board', { x: 200, y: 200 }, p);
		expect(deliveredPositions(p, v2)).toEqual(['200,200']);
	});
});

describe('cursor plugin - jitter filter (minMove)', () => {
	// Fake timers for the whole block: a sub-threshold drop arms a debounced
	// settle timer (settleMs = throttle, or 16 when throttle is 0) and these tests
	// assert exactly when it fires. Freezing the clock also keeps a dropped frame's
	// settle from leaking past the test. The settle math reads duration time
	// through the injectable runtime clock, so bind it to the faked Date.now().
	beforeEach(() => { vi.useFakeTimers(); installFakeRuntimeClock(); });
	afterEach(() => { releaseRuntimeClock(); vi.useRealTimers(); });

	const CURSOR = '__cursor:board';

	// throttle:0 makes every passing update a leading-edge broadcast, so each
	// update either broadcasts immediately or is dropped/deferred by the filter.
	function tracker(minMove, position) {
		return createCursor({ throttle: 0, topicThrottle: 0, minMove, position, select: (ud) => ({ id: ud.id }) });
	}
	const positions = (p) => pubs(p, 'update').map((e) => e.data.data);

	it('validates minMove', () => {
		expect(() => createCursor({ minMove: -1 })).toThrow('non-negative');
		expect(() => createCursor({ minMove: 'x' })).toThrow('non-negative');
		expect(() => createCursor({ minMove: NaN })).toThrow('non-negative');
		expect(() => createCursor({ minMove: 0 })).not.toThrow();
		expect(() => createCursor({ minMove: 2.5 })).not.toThrow(); // fractional ok
	});

	it('does not filter by default (minMove 0): identical repeats still broadcast', () => {
		const c = tracker(0);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 5, y: 5 }, p);
		c.update(ws, 'board', { x: 5, y: 5 }, p);
		expect(positions(p)).toEqual([{ x: 5, y: 5 }, { x: 5, y: 5 }]);
	});

	it('drops exact-repeat positions with minMove >= 1, and the settle re-sends nothing', () => {
		const c = tracker(1);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 5, y: 5 }, p); // delivered (first)
		c.update(ws, 'board', { x: 5, y: 5 }, p); // exact repeat -> dropped
		c.update(ws, 'board', { x: 5, y: 5 }, p); // dropped
		expect(positions(p)).toEqual([{ x: 5, y: 5 }]);
		vi.advanceTimersByTime(100); // the settle fires, but the rest equals the last sent
		expect(positions(p)).toEqual([{ x: 5, y: 5 }]); // so nothing is re-sent
		expect(c.stats().jitterDropped).toBe(2);
	});

	it('drops a sub-threshold move and delivers one that crosses the threshold', () => {
		const c = tracker(2);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p);   // delivered
		c.update(ws, 'board', { x: 1, y: 0 }, p);   // |dx|=1 < 2 -> dropped
		c.update(ws, 'board', { x: 0, y: 1.5 }, p); // |dy|=1.5 < 2 (vs {0,0}) -> dropped
		c.update(ws, 'board', { x: 2, y: 0 }, p);   // |dx|=2 >= 2 -> delivered (cancels the pending settle)
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 2, y: 0 }]);
	});

	it('measures against the last broadcast, not the last stored', () => {
		const c = tracker(5);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p); // delivered, last-broadcast {0,0}
		c.update(ws, 'board', { x: 3, y: 0 }, p); // 3 < 5 vs {0,0} -> dropped
		c.update(ws, 'board', { x: 6, y: 0 }, p); // 6 >= 5 vs {0,0} -> delivered
		// If it had measured against the last STORED (3), 6-3=3 < 5 would wrongly drop.
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 6, y: 0 }]);
	});

	it('delivers the final resting position once movement stops (settle)', () => {
		const c = tracker(4);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p); // delivered
		c.update(ws, 'board', { x: 3, y: 0 }, p); // 3 < 4 -> dropped (this is the final move)
		expect(positions(p)).toEqual([{ x: 0, y: 0 }]);      // not on the wire yet
		expect(c.list('board')[0].data).toEqual({ x: 3, y: 0 }); // but stored
		vi.advanceTimersByTime(16); // movement stopped -> the settle fires
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 3, y: 0 }]); // final position delivered
	});

	it('debounces the settle: a fresh sub-threshold move resets the quiet timer', () => {
		const c = tracker(10);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p); // delivered
		c.update(ws, 'board', { x: 3, y: 0 }, p); // dropped, settle armed (+16)
		vi.advanceTimersByTime(10);               // not yet
		c.update(ws, 'board', { x: 5, y: 0 }, p); // dropped, settle re-armed (+16 from here)
		vi.advanceTimersByTime(10);               // 20ms since the first drop; the original would have fired
		expect(positions(p)).toEqual([{ x: 0, y: 0 }]); // debounced: nothing yet
		vi.advanceTimersByTime(16);               // quiet long enough
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 5, y: 0 }]); // latest rest, delivered once
	});

	it('a threshold-crossing move cancels a pending settle (no duplicate)', () => {
		const c = tracker(5);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p); // delivered
		c.update(ws, 'board', { x: 3, y: 0 }, p); // dropped, settle armed
		c.update(ws, 'board', { x: 9, y: 0 }, p); // 9 >= 5 -> delivered, settle canceled
		vi.advanceTimersByTime(100);
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 9, y: 0 }]); // no stray settle frame
	});

	it('always delivers a frame whose position cannot be extracted (null pos)', () => {
		const c = tracker(100); // huge threshold
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { stroke: 'a' }, p); // no x/y -> null -> delivered
		c.update(ws, 'board', { stroke: 'b' }, p); // null -> delivered (never filtered)
		expect(pubs(p, 'update')).toHaveLength(2);
	});

	it('a null-position passthrough does not corrupt the lastSentPos anchor', () => {
		const c = tracker(3);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p);  // delivered, anchor {0,0}
		c.update(ws, 'board', { stroke: 'a' }, p); // null pos -> delivered, anchor stays {0,0}
		c.update(ws, 'board', { x: 1, y: 0 }, p);  // 1 < 3 vs {0,0} -> still dropped (anchor intact)
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { stroke: 'a' }]);
		vi.advanceTimersByTime(16); // the {1,0} rest settles in
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { stroke: 'a' }, { x: 1, y: 0 }]);
	});

	it('isolates lastSentPos per mover on a shared topic', () => {
		const c = tracker(5);
		const p = mockPlatform();
		const a = mockWs({ id: 'A' });
		const b = mockWs({ id: 'B' });
		c.update(a, 'board', { x: 0, y: 0 }, p);     // A delivered, A anchor {0,0}
		c.update(b, 'board', { x: 100, y: 100 }, p); // B delivered (own first frame), B anchor {100,100}
		c.update(b, 'board', { x: 101, y: 100 }, p); // 1 < 5 vs B's {100,100} -> dropped
		c.update(a, 'board', { x: 3, y: 0 }, p);     // 3 < 5 vs A's {0,0} -> dropped
		// Each small move is measured against its OWN anchor. A topic-global anchor
		// would compare B's 101 against A's 0 (>= 5) and wrongly deliver it.
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 100, y: 100 }]);
		expect(c.stats().jitterDropped).toBe(2);
	});

	it('uses a custom position extractor for the threshold', () => {
		const c = tracker(2, (d) => (Array.isArray(d.pt) ? { x: d.pt[0], y: d.pt[1] } : null));
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { pt: [0, 0] }, p); // delivered
		c.update(ws, 'board', { pt: [1, 0] }, p); // 1 < 2 -> dropped
		c.update(ws, 'board', { pt: [3, 0] }, p); // 3 >= 2 -> delivered
		expect(pubs(p, 'update')).toHaveLength(2);
	});

	it('treats a non-finite extractor result as null: delivered, anchor uncorrupted', () => {
		const c = tracker(2, (d) => ({ x: d.x, y: d.y })); // a custom extractor with no finite guard
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p);   // delivered, anchor {0,0}
		c.update(ws, 'board', { x: NaN, y: 0 }, p); // non-finite -> treated as null -> delivered
		c.update(ws, 'board', { x: 1, y: 0 }, p);   // 1 < 2 vs {0,0} -> dropped (anchor was not set to NaN)
		expect(pubs(p, 'update')).toHaveLength(2);  // {0,0} and the NaN frame
		expect(c.stats().jitterDropped).toBe(1);    // only the {1,0} sub-threshold move
	});

	it('records the trailing-edge broadcast position, then settles a later sub-threshold rest', () => {
		const c = createCursor({ throttle: 16, topicThrottle: 0, minMove: 2, select: (ud) => ({ id: ud.id }) });
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p);  // leading -> broadcast {0,0}
		c.update(ws, 'board', { x: 10, y: 0 }, p); // within window, 10>=2 -> arms trailing timer with {10,0}
		vi.advanceTimersByTime(16);                // trailing fires -> broadcast {10,0}, last-broadcast {10,0}
		c.update(ws, 'board', { x: 11, y: 0 }, p); // 1 < 2 vs {10,0} -> dropped (proves the anchor moved to 10)
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }]);
		vi.advanceTimersByTime(16);                // movement stopped -> the settle delivers {11,0}
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 11, y: 0 }]);
	});

	it('composes with viewport culling: jitter drops at ingest, upstream of the walk', () => {
		const c = createCursor({ throttle: 0, topicThrottle: 0, minMove: 5, viewport: { enabled: true }, select: (ud) => ({ id: ud.id }) });
		const p = mockWalkPlatform();
		const viewer = mockWs({ id: 'V' });
		const out = mockWs({ id: 'OUT' });
		const mover = mockWs({ id: 'M' });
		p.addSubscriber(viewer, CURSOR);
		p.addSubscriber(out, CURSOR);
		c.viewport(viewer, 'board', { x: 0, y: 0, w: 1000, h: 1000, zoom: 1 });
		c.viewport(out, 'board', { x: 50000, y: 50000, w: 10, h: 10, zoom: 1 });
		const seen = (ws) => p.sentTo(ws).filter((e) => e.event === 'update').map((e) => `${e.data.data.x},${e.data.data.y}`);

		c.update(mover, 'board', { x: 100, y: 100 }, p); // in viewport -> viewer only
		c.update(mover, 'board', { x: 102, y: 100 }, p); // 2 < 5 -> dropped at ingest, never walks
		expect(c.stats().jitterDropped).toBe(1);
		expect(seen(viewer)).toEqual(['100,100']);
		expect(seen(out)).toEqual([]); // culled throughout

		c.update(mover, 'board', { x: 200, y: 200 }, p); // 100 >= 5 -> delivered, cancels the pending settle
		expect(seen(viewer)).toEqual(['100,100', '200,200']);
		expect(seen(out)).toEqual([]);
	});

	it('clears the settle timer on remove (no post-remove delivery)', () => {
		const c = tracker(5);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p); // delivered
		c.update(ws, 'board', { x: 3, y: 0 }, p); // dropped, settle armed
		c.remove(ws, p);
		const before = pubs(p, 'update').length;
		vi.advanceTimersByTime(100);
		expect(pubs(p, 'update').length).toBe(before); // settle did not fire after remove
	});

	it('re-anchors lastSentPos to the settled position', () => {
		const c = tracker(5);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p); // delivered, anchor {0,0}
		c.update(ws, 'board', { x: 4, y: 0 }, p); // 4 < 5 -> dropped, settle armed
		vi.advanceTimersByTime(16);               // settle delivers {4,0} and re-anchors to it
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 4, y: 0 }]);
		c.update(ws, 'board', { x: 7, y: 0 }, p); // 3 < 5 vs the SETTLED {4,0} -> dropped
		// Had the settle not re-anchored, 7 vs the stale {0,0} would be >= 5 and deliver now.
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 4, y: 0 }]);
		vi.advanceTimersByTime(100);              // {7,0} then settles against {4,0}
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 7, y: 0 }]);
	});

	/** Move by 1 to 2 units around 500, one move every `dt` ms, and let the last `dt` pass too. */
	function tremble(c, p, ws, dt, moves) {
		for (let i = 0; i < moves; i++) {
			c.update(ws, 'board', { x: 500 + [1, 2, 0, -1, 2, 1][i % 6], y: 0 }, p);
			vi.advanceTimersByTime(dt);
		}
	}

	it.each([17, 20, 33])('sends one position while a hand trembles on a screen with a frame every %i ms, and one when it rests', (dt) => {
		const c = createCursor({ topicThrottle: 0, minMove: 4 });
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 500, y: 0 }, p);
		vi.advanceTimersByTime(dt);
		tremble(c, p, ws, dt, 60);
		expect(positions(p)).toEqual([{ x: 500, y: 0 }, { x: 501, y: 0 }]);
		c.update(ws, 'board', { x: 499, y: 0 }, p);
		vi.advanceTimersByTime(99);
		expect(positions(p)).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(positions(p).slice(2)).toEqual([{ x: 499, y: 0 }]);
		vi.advanceTimersByTime(1000);
		expect(positions(p)).toHaveLength(3);
	});

	it('waits twice the throttle for a trembling hand to rest', () => {
		const c = createCursor({ topicThrottle: 0, minMove: 4, throttle: 200 });
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 500, y: 0 }, p);
		c.update(ws, 'board', { x: 501, y: 0 }, p);
		vi.advanceTimersByTime(200);
		c.update(ws, 'board', { x: 502, y: 0 }, p);
		vi.advanceTimersByTime(399);
		expect(positions(p)).toEqual([{ x: 500, y: 0 }, { x: 501, y: 0 }]);
		vi.advanceTimersByTime(1);
		expect(positions(p)).toEqual([{ x: 500, y: 0 }, { x: 501, y: 0 }, { x: 502, y: 0 }]);
	});

	it('sends a fifth of a slow drag, and where it ends', () => {
		const c = createCursor({ topicThrottle: 0, minMove: 10 });
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		for (let x = 1; x <= 100; x++) {
			c.update(ws, 'board', { x, y: 0 }, p);
			vi.advanceTimersByTime(20);
		}
		vi.advanceTimersByTime(100);
		expect(positions(p).length).toBeLessThanOrEqual(20);
		expect(positions(p).at(-1)).toEqual({ x: 100, y: 0 });
	});

	it.each([
		['a real move', (c, p, ws) => c.update(ws, 'board', { x: 900, y: 0 }, p), [{ x: 900, y: 0 }], 1],
		['a removal', (c, p, ws) => c.remove(ws, p), [], 0],
		['clear()', (c) => c.clear(), [], 0]
	])('ends the wait of a trembling cursor on %s', (_, end, last, timers) => {
		const c = tracker(4);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 500, y: 0 }, p);
		vi.advanceTimersByTime(20);
		tremble(c, p, ws, 20, 4);
		const before = positions(p).length;
		end(c, p, ws);
		// A room with a cursor in it keeps the roster timer.
		expect(vi.getTimerCount()).toBe(timers);
		vi.advanceTimersByTime(1000);
		expect(positions(p).slice(before)).toEqual(last);
	});

	it('settles through topicThrottle coalescing (final position flushed once)', () => {
		const c = createCursor({ throttle: 0, topicThrottle: 16, minMove: 4, select: (ud) => ({ id: ud.id }) });
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p); // leading broadcast -> coalesced
		vi.advanceTimersByTime(16);               // flush {0,0}
		c.update(ws, 'board', { x: 3, y: 0 }, p); // 3 < 4 -> dropped, settle armed (+16)
		vi.advanceTimersByTime(40);               // settle fires, broadcasts {3,0}, which coalesces and flushes
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 3, y: 0 }]);
	});

	it('suppresses the settle while a trailing throttle broadcast is pending (no double)', () => {
		const c = createCursor({ throttle: 16, topicThrottle: 0, minMove: 3, select: (ud) => ({ id: ud.id }) });
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p);  // leading -> {0,0}
		c.update(ws, 'board', { x: 10, y: 0 }, p); // supra, within window -> arms trailing timer (no settle)
		c.update(ws, 'board', { x: 2, y: 0 }, p);  // 2 < 3 vs {0,0} -> dropped; trailing pending -> NO settle armed
		vi.advanceTimersByTime(16);                // trailing fires -> delivers the latest {2,0}
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 2, y: 0 }]);
		vi.advanceTimersByTime(100);               // and there is no stray settle frame
		expect(positions(p)).toEqual([{ x: 0, y: 0 }, { x: 2, y: 0 }]);
	});

	it('drops nothing visible: the dropped frame is kept as latest for snapshot/list', () => {
		const c = tracker(5);
		const p = mockPlatform();
		const ws = mockWs({ id: 'A' });
		c.update(ws, 'board', { x: 0, y: 0 }, p);
		c.update(ws, 'board', { x: 2, y: 0 }, p); // dropped on the wire (until the settle)...
		// ...but list() reflects the latest stored data immediately (SSR / late-joiner snapshot).
		expect(c.list('board')[0].data).toEqual({ x: 2, y: 0 });
	});

	it.each([
		['leading', 0, [0, 10, 0]],
		['settled', 1, [0, 1, 10, 0]]
	])('filters against the position a nested update sent during a %s broadcast', (_kind, outer, expected) => {
		const c = createCursor({ throttle: 0, topicThrottle: 0, minMove: 3, binary: false });
		const ws = mockWs({ id: 'mover' });
		const seen = [];
		const move = (x) => c.update(ws, 'board', { x, y: 0 }, p);
		const p = {
			...mockPlatform(),
			publish(_topic, event, frame) {
				if (event !== 'update') return;
				seen.push(frame.data.x);
				if (frame.data.x === outer && seen.length < 3) move(10);
			}
		};
		move(0);
		if (outer) move(outer);
		vi.advanceTimersByTime(60);
		move(10);
		vi.advanceTimersByTime(60);
		move(0);
		vi.advanceTimersByTime(60);
		expect(seen).toEqual(expected);
		c.clear();
	});

	it('takes the position of a failed send back, but not one a nested update sent', () => {
		const shared = {};
		const c = createCursor({ throttle: 0, topicThrottle: 0, minMove: 3, binary: false, position: (data) => Object.assign(shared, data) });
		const ws = mockWs({ id: 'mover' });
		const seen = [];
		const move = (x) => c.update(ws, 'board', { x, y: 0 }, p);
		const p = {
			...mockPlatform(),
			publish(_topic, event, frame) {
				if (event !== 'update') return;
				const x = frame.data.x;
				if (x === 20) move(10);
				if (x === 5 || x === 20) throw new Error('publish failed');
				seen.push(x);
			}
		};
		move(0);
		expect(() => move(5)).toThrow('publish failed');
		move(0); // still where the last delivered frame was
		expect(() => move(20)).toThrow('publish failed');
		move(10); // delivered from inside the failed send
		vi.advanceTimersByTime(40);
		expect(seen).toEqual([0, 10]);
		c.clear();
	});

	it.each([Infinity, 1])('sends a position again after its tick failed (maxMovers: %s)', (maxMovers) => {
		const c = createCursor({ throttle: 0, topicThrottle: 16, minMove: 3, maxMovers, binary: false });
		const movers = [mockWs({ id: 'a' }), mockWs({ id: 'b' })];
		const seen = [];
		let fail = false;
		const p = {
			...mockPlatform(),
			publish(_topic, event, frame) {
				if (fail) throw new Error('publish failed');
				if (event === 'update') seen.push(frame.data.x);
				if (event === 'bulk') seen.push(...frame.map((mover) => mover.data.x));
			}
		};
		const move = (x) => { movers.forEach((ws, i) => c.update(ws, 'board', { x: x + i, y: 0 }, p)); vi.advanceTimersByTime(40); };
		move(0);
		fail = true;
		move(50);
		fail = false;
		seen.length = 0;
		move(50);
		expect(seen.sort()).toEqual([50, 51]);
		c.clear();
	});

	it('keeps an update made while a tick publishes, on one timer', () => {
		const c = createCursor({ throttle: 0, topicThrottle: 16, binary: false });
		const ws = mockWs({ id: 'mover' });
		const other = mockWs({ id: 'other' });
		const seen = [];
		const p = {
			...mockPlatform(),
			publish(topic, event, frame) {
				if (event !== 'update') return;
				seen.push(topic.slice('__cursor:'.length) + frame.data.x);
				if (frame.data.x === 0) c.update(ws, 'board', { x: 10, y: 0 }, p);
			}
		};
		c.update(other, 'later', { x: 1, y: 0 }, p);
		vi.advanceTimersByTime(40);
		const idle = vi.getTimerCount();
		c.update(ws, 'board', { x: 0, y: 0 }, p);
		c.update(other, 'later', { x: 2, y: 0 }, p);
		vi.advanceTimersByTime(0);
		expect(seen).toEqual(['later1', 'board0', 'later2']);
		expect(vi.getTimerCount()).toBe(idle + 1);
		vi.advanceTimersByTime(16);
		expect(seen).toEqual(['later1', 'board0', 'later2', 'board10']);
		// One more run, which only sees how late it is.
		expect(vi.getTimerCount()).toBe(idle + 1);
		vi.advanceTimersByTime(16);
		expect(vi.getTimerCount()).toBe(idle);
		c.clear();
	});

	describe('lateness of the flush timer', () => {
		let clock, due, took, sent, c, p;
		const ws = [mockWs({ id: 'a' }), mockWs({ id: 'b' })];
		const move = (topic = 'board', who = 0) => c.update(ws[who], topic, { x: clock, y: 0 }, p);
		/** Run the timer `late` ms after it was due. A busy loop makes it later by itself. */
		const run = (late = 0) => {
			const { fn, at } = due;
			clock = Math.max(clock, at + late);
			due = null;
			fn();
		};
		const drift = () => { const { driftMeanMs, driftMaxMs } = c.stats(); return [driftMeanMs, driftMaxMs]; };

		beforeEach(() => {
			clock = 1000;
			due = null;
			took = 0;
			sent = [];
			setRuntimeEnv({
				clock: { now: () => clock, monotonic: () => clock },
				timers: {
					// The roster timer never runs here.
					set: (fn, ms) => ms > 100 ? {} : (due = { fn, at: clock + ms }),
					clear: (timer) => { if (due === timer) due = null; }
				}
			});
			c = createCursor({ throttle: 0, topicThrottle: 16, binary: false });
			p = { ...mockPlatform(), publish(topic, event) { if (event === 'update') { sent.push([topic.slice(9), clock]); clock += took; } return true; } };
		});

		it('does not count a pause in which nobody moves', () => {
			for (let i = 0; i < 5; i++) {
				move();
				run(1);
				run(1);
				expect(due).toBeNull();
				clock += 2000;
			}
			expect(drift()).toEqual([1, 1]);
			expect(c.stats().flushes).toBe(5);
		});

		it('counts one run once, whichever room it was set for', () => {
			move('one');
			clock += 5;
			move('two', 1);
			run(50);
			expect(sent).toEqual([['one', 1050], ['two', 1050]]);
			expect(drift()).toEqual([50, 50]);
		});

		it('sees flushes that take longer than their cycle', () => {
			took = 30;
			for (let i = 0; i < 40; i++) {
				move();
				run();
			}
			expect(drift()[0]).toBeGreaterThan(16);
			expect(drift()[1]).toBeLessThanOrEqual(30);
		});

		it('sees a loop that stands still right after a flush', () => {
			move();
			run();
			clock += 250;
			move();
			run();
			expect(drift()[1]).toBe(234);
		});

		it('keeps the pace of every room', () => {
			move('one');
			run();
			clock += 1;
			move('two', 1);
			run();
			clock += 2;
			move('one');
			move('two', 1);
			run();
			run();
			expect(sent).toEqual([['one', 1000], ['two', 1001], ['one', 1016], ['two', 1017]]);
			run();
			expect(due).toBeNull();
		});
	});

	it.each([false, true])('leaves no timer behind when a publish clears the tracker (then updates: %s)', (updates) => {
		const c = createCursor({ throttle: 0, topicThrottle: 16, maxMovers: 1, binary: false });
		const ws = mockWs({ id: 'a' });
		let cleared = false;
		const p = {
			...mockPlatform(),
			publish(_topic, event) {
				if (event !== 'update' || cleared) return;
				cleared = true;
				c.clear();
				if (updates) c.update(ws, 'board', { x: 5, y: 0 }, p);
			}
		};
		c.update(ws, 'board', { x: 0, y: 0 }, p);
		c.update(mockWs({ id: 'b' }), 'board', { x: 10, y: 0 }, p);
		vi.advanceTimersByTime(0);
		expect(cleared).toBe(true);
		// The roster and the run after the flush.
		expect(vi.getTimerCount()).toBe(updates ? 2 : 0);
		c.clear();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('cursor roster renewal slicing', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('spreads large room counts across bounded ticks within ROSTER_INTERVAL without dropping or starving any room', () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const c = createCursor({ throttle: 0, topicThrottle: 0, binary: false });
		const roomCount = 1000;
		const renewedPerTick = [];
		let tickRenewed = new Set();
		const p = {
			send() {},
			publish(topic, event) {
				if (event === 'roster') tickRenewed.add(topic);
			}
		};
		for (let i = 0; i < roomCount; i++) {
			c.update(mockWs({ id: 'u-' + i }), 'room:' + i, { x: i, y: 0 }, p);
		}

		// Trigger initial renewal at ROSTER_INTERVAL (30,000 ms), then step tick-by-tick across one full sweep.
		const seen = new Set();
		let sweepStart = null;
		for (let step = 0; step < 50 && seen.size < roomCount; step++) {
			tickRenewed = new Set();
			vi.advanceTimersToNextTimer();
			if (sweepStart === null) sweepStart = Date.now();
			renewedPerTick.push(tickRenewed.size);
			for (const topic of tickRenewed) seen.add(topic);
		}
		const sweepEnd = Date.now();

		expect(sweepStart).toBe(30_000);
		expect(sweepEnd - sweepStart).toBeLessThanOrEqual(30_000);
		expect(renewedPerTick.length).toBeGreaterThan(1);
		expect(Math.max(...renewedPerTick)).toBeLessThanOrEqual(256);
		expect(seen.size).toBe(roomCount);

		// A second full sweep starts 30,000 ms after the first and completes within ROSTER_INTERVAL.
		const secondSweep = new Set();
		let secondStart = null;
		for (let step = 0; step < 50 && secondSweep.size < roomCount; step++) {
			tickRenewed = new Set();
			vi.advanceTimersToNextTimer();
			if (secondStart === null) secondStart = Date.now();
			for (const topic of tickRenewed) secondSweep.add(topic);
		}
		expect(secondStart).toBe(sweepStart + 30_000);
		expect(Date.now() - secondStart).toBeLessThanOrEqual(30_000);
		expect(secondSweep.size).toBe(roomCount);
		c.clear();
	});

	it('paces dense room frames, skips a member that leaves between frames, and keeps the next renewal due', () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const c = createCursor({
			throttle: 0, topicThrottle: 0, binary: false,
			select: ({ id }) => ({ id })
		});
		const confirmations = [];
		const p = {
			send() {},
			publish(topic, event, users) {
				if (event === 'roster') confirmations.push({ topic, time: Date.now(), users: users.map(({ user }) => user.id) });
			}
		};
		const members = Array.from({ length: 130 }, (_, id) => mockWs({ id: String(id) }));
		for (const ws of members) c.update(ws, 'dense', { x: 1, y: 2 }, p);
		c.update(mockWs({ id: 'small' }), 'small', { x: 1, y: 2 }, p);

		vi.advanceTimersByTime(30_000);
		expect(confirmations.map(({ time, users }) => [time, users.length])).toEqual([[30_000, 64]]);
		c.remove(members[64], p);
		vi.advanceTimersByTime(30);
		expect(confirmations.map(({ topic, time, users }) => [topic, time, users.length])).toEqual([
			['__cursor:dense', 30_000, 64],
			['__cursor:dense', 30_010, 64],
			['__cursor:dense', 30_020, 1],
			['__cursor:small', 30_030, 1]
		]);
		const expected = members.map((_, id) => String(id)).filter((id) => id !== '64');
		expect(confirmations.slice(0, 3).flatMap(({ users }) => users)).toEqual(expected);

		confirmations.length = 0;
		vi.advanceTimersByTime(30_000);
		expect(confirmations[0].time).toBe(60_000);
		expect(confirmations.slice(0, 3).flatMap(({ users }) => users)).toEqual(expected);
		c.clear();
		vi.advanceTimersByTime(90_000);
		expect(confirmations).toHaveLength(4);
	});

	it('renews remaining rooms 30 s after the first slice when shrinking past the slice threshold mid-sweep', () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const c = createCursor({ throttle: 0, topicThrottle: 0, binary: false });
		let tickRenewed = new Set();
		const p = {
			send() {},
			publish(topic, event) {
				if (event === 'roster') tickRenewed.add(topic);
			}
		};
		const sockets = [];
		for (let i = 0; i < 600; i++) {
			const ws = mockWs({ id: 'm-' + i });
			sockets.push(ws);
			c.update(ws, 'mid:' + i, { x: 1, y: 2 }, p);
		}

		// The first slice at t = 30,000 renews mid:0..255; slice delay for 3 slices is 10,000 ms.
		tickRenewed = new Set();
		vi.advanceTimersToNextTimer();
		expect(Date.now()).toBe(30_000);
		expect(tickRenewed.size).toBe(256);

		// Shrink room count to 256 (at or below the slice threshold) mid-sweep.
		for (let i = 256; i < 600; i++) c.remove(sockets[i], p);

		// Remaining two slices at t = 40,000 and t = 50,000 skip the deleted rooms.
		tickRenewed = new Set();
		vi.advanceTimersToNextTimer();
		expect(Date.now()).toBe(40_000);
		expect(tickRenewed.size).toBe(0);

		tickRenewed = new Set();
		vi.advanceTimersToNextTimer();
		expect(Date.now()).toBe(50_000);
		expect(tickRenewed.size).toBe(0);

		// Next renewal must run at t = 60,000 (30 s after the first slice), not t = 80,000.
		tickRenewed = new Set();
		vi.advanceTimersToNextTimer();
		expect(Date.now()).toBe(60_000);
		expect(tickRenewed.size).toBe(256);

		c.clear();
		tickRenewed = new Set();
		vi.advanceTimersByTime(60_000);
		expect(tickRenewed.size).toBe(0);
	});

	it('handles re-entrant clear() synchronously from platform.publish during a sliced renewal', () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const c = createCursor({ throttle: 0, topicThrottle: 0, binary: false });
		let rosterCalls = 0;
		const p = {
			send() {},
			publish(_topic, event) {
				if (event === 'roster') {
					rosterCalls++;
					if (rosterCalls === 5) c.clear();
				}
			}
		};
		for (let i = 0; i < 600; i++) {
			c.update(mockWs({ id: 'rc-' + i }), 'clear-room:' + i, { x: 1, y: 2 }, p);
		}

		expect(() => vi.advanceTimersToNextTimer()).not.toThrow();
		expect(rosterCalls).toBe(5);
		vi.advanceTimersByTime(60_000);
		expect(rosterCalls).toBe(5);
	});

	it('handles synchronous removal of the last room from platform.publish during a sliced renewal', () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const c = createCursor({ throttle: 0, topicThrottle: 0, binary: false });
		const sockets = [];
		let rosterCalls = 0;
		const p = {
			send() {},
			publish(_topic, event) {
				if (event === 'roster') {
					rosterCalls++;
					if (rosterCalls === 1) {
						for (const ws of sockets) c.remove(ws, p);
					}
				}
			}
		};
		for (let i = 0; i < 600; i++) {
			const ws = mockWs({ id: 'rr-' + i });
			sockets.push(ws);
			c.update(ws, 'rem-room:' + i, { x: 1, y: 2 }, p);
		}

		expect(() => vi.advanceTimersToNextTimer()).not.toThrow();
		expect(rosterCalls).toBe(1);
		vi.advanceTimersByTime(60_000);
		expect(rosterCalls).toBe(1);
	});
});
