import { describe, it, expect, vi, afterEach } from 'vitest';
import * as Y from 'yjs';
import { get } from 'svelte/store';
import { createMetricsCollections } from '../src/runtime/metrics-collector.js';
import { attachCursorWorker } from '../src/plugins/cursor/cursor-worker.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';
import { WIRE_REVISION } from '../src/runtime/utils/wire-revision.js';

function makeClock(start = 10_000) {
	let wall = start;
	let mono = start;
	const timers = [];
	let nextId = 1;
	const env = {
		clock: {
			now: () => wall,
			monotonic: () => mono,
			wallEpoch: () => wall
		},
		timers: {
			set(fn, ms) {
				const entry = { id: nextId++, fn, at: wall + Math.max(0, ms || 0), interval: null, cleared: false };
				timers.push(entry);
				return entry.id;
			},
			clear(id) {
				const e = timers.find((t) => t.id === id);
				if (e) e.cleared = true;
			},
			setInterval(fn, ms) {
				const entry = { id: nextId++, fn, at: wall + Math.max(1, ms || 1), interval: Math.max(1, ms || 1), cleared: false };
				timers.push(entry);
				return entry.id;
			},
			clearInterval(id) {
				const e = timers.find((t) => t.id === id);
				if (e) e.cleared = true;
			},
			queueMicrotask(fn) {
				Promise.resolve().then(fn);
			}
		}
	};
	return {
		env,
		get wall() { return wall; },
		get mono() { return mono; },
		advance(wallDelta, monoDelta = wallDelta) {
			wall += wallDelta;
			mono += monoDelta;
			const due = timers.filter((t) => !t.cleared && t.at <= wall);
			for (const t of due) {
				if (t.cleared) continue;
				if (t.interval !== null) t.at = wall + t.interval;
				else t.cleared = true;
				t.fn();
			}
		}
	};
}

function makeMockWsClass() {
	const instances = [];
	class MockWS {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
		constructor(url, protocols) {
			this.url = url;
			this.protocols = protocols;
			this.readyState = 0;
			this.bufferedAmount = 0;
			this.sent = [];
			this.closeCodes = [];
			instances.push(this);
		}
		send(data) { this.sent.push(data); }
		close(code) {
			this.closeCodes.push(code);
			this.readyState = 3;
		}
		openWithWelcome() {
			this.readyState = 1;
			this.onopen?.();
			this.onmessage?.({ data: JSON.stringify({ type: 'welcome', sessionId: 's-' + instances.length, wireRevision: WIRE_REVISION }) });
		}
		receive(obj) {
			this.onmessage?.({ data: JSON.stringify(obj) });
		}
		drop(code = 1006, reason = '') {
			this.readyState = 3;
			this.onclose?.({ code, reason });
		}
	}
	return { MockWS, instances };
}

describe('client lifecycle, cursor worker bfcache, flow-control reset, and cluster metrics collector', () => {
	const prevWS = globalThis.WebSocket;
	const prevWin = globalThis.window;
	const prevDoc = globalThis.document;

	afterEach(() => {
		vi.restoreAllMocks();
		resetRuntimeEnv();
		globalThis.WebSocket = prevWS;
		if (prevWin === undefined) delete globalThis.window;
		else globalThis.window = prevWin;
		if (prevDoc === undefined) delete globalThis.document;
		else globalThis.document = prevDoc;
	});

	describe('ws.onopen wire ordering and CRDT tab-refocus lifecycle', () => {
		it('sends hello and tracked resubscribes ahead of status open subscribers and queued sends', async () => {
			vi.resetModules();
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);
			const mod = await import('../src/client.js');

			const conn = mod.connect({ url: 'ws://localhost/ws', reconnectInterval: 10 });
			const unsubTopic = conn.on('room:1').subscribe(() => {});
			conn.sendQueued({ type: 'app-queued' });

			const first = instances.at(-1);
			first.openWithWelcome();
			let statusSentOnOpen = false;
			const unsubStatus = conn.status.subscribe((s) => {
				if (s === 'open' && instances.length === 2 && !statusSentOnOpen) {
					statusSentOnOpen = true;
					conn.send({ type: 'from-status-open' });
				}
			});
			first.drop(1006);
			await new Promise((r) => setTimeout(r, 30));

			const second = instances.at(-1);
			expect(second).not.toBe(first);
			conn.sendQueued({ type: 'queued-on-reconnect' });
			second.openWithWelcome();

			const types = second.sent.map((raw) => JSON.parse(raw).type);
			const helloIdx = types.indexOf('hello');
			const resubIdx = types.indexOf('subscribe-batch');
			const statusIdx = types.indexOf('from-status-open');
			const queuedIdx = types.indexOf('queued-on-reconnect');
			expect(helloIdx).toBe(0);
			expect(resubIdx).toBeGreaterThan(helloIdx);
			expect(statusIdx).toBeGreaterThan(resubIdx);
			expect(queuedIdx).toBeGreaterThan(statusIdx);

			unsubStatus();
			unsubTopic();
			conn.close();
		});

		it('preserves CRDT synced state across healthy open -> suspended -> open and still resyncs after real disconnect', async () => {
			vi.resetModules();
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);
			const docListeners = new Map();
			let hidden = false;
			globalThis.document = /** @type {any} */ ({
				get hidden() { return hidden; },
				addEventListener(type, fn) {
					if (!docListeners.has(type)) docListeners.set(type, new Set());
					docListeners.get(type).add(fn);
				},
				removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); }
			});
			const emitVisibility = (nextHidden) => {
				hidden = nextHidden;
				for (const fn of [...(docListeners.get('visibilitychange') || [])]) fn();
			};

			const clientMod = await import('../src/client.js');
			const crdtMod = await import('../src/plugins/crdt/channel.js');
			const conn = clientMod.connect({ url: 'ws://localhost/ws', reconnectInterval: 10 });
			const first = instances.at(-1);
			first.openWithWelcome();

			let syncCalls = 0;
			const emptySv = Y.encodeStateVector(new Y.Doc());
			const channel = crdtMod.createCrdtChannel({
				transport: {
					sendUpdate: () => {},
					sync: async () => {
						syncCalls++;
						return { topic: '__crdt:doc1', diff: null, sv: emptySv, access: { read: true, write: true, comment: true } };
					}
				},
				reconcileIntervalMs: 0
			});

			await new Promise((r) => setTimeout(r, 25));
			expect(syncCalls).toBe(1);
			expect(channel.synced).toBe(true);

			// Healthy tab hide -> refocus: synced stays true and ZERO redundant resync runs.
			emitVisibility(true);
			expect(get(conn.status)).toBe('suspended');
			expect(channel.synced).toBe(true);
			emitVisibility(false);
			expect(get(conn.status)).toBe('open');
			await new Promise((r) => setTimeout(r, 25));
			expect(syncCalls).toBe(1);
			expect(channel.synced).toBe(true);

			// In-flight reconcile settling while suspended (synced === true) still delivers accessChanged.
			let resolveSuspendedSync;
			let syncStep = 0;
			const channel2 = crdtMod.createCrdtChannel({
				transport: {
					sendUpdate: () => {},
					sync: async () => {
						if (syncStep++ === 0) {
							return { topic: '__crdt:doc2', diff: null, sv: emptySv, access: { read: true, write: true, comment: true } };
						}
						return await new Promise((r) => { resolveSuspendedSync = r; });
					}
				},
				reconcileIntervalMs: 30
			});
			const states2 = [];
			channel2.onState((st) => states2.push(st));
			await new Promise((r) => setTimeout(r, 55)); // initial sync settles + background reconcile starts
			expect(channel2.synced).toBe(true);
			emitVisibility(true);
			expect(get(conn.status)).toBe('suspended');
			resolveSuspendedSync({ topic: '__crdt:doc2', diff: null, sv: emptySv, access: { read: true, write: false, comment: false } });
			await new Promise((r) => setTimeout(r, 25));
			expect(states2.at(-1)?.access?.write).toBe(false);
			expect(channel2.readOnly).toBe(true);
			channel2.destroy();
			emitVisibility(false);

			// Real disconnect while hidden -> reconnect -> refocus MUST clear synced and resync.
			emitVisibility(true);
			first.drop(1006);
			expect(channel.synced).toBe(false);
			await new Promise((r) => setTimeout(r, 30));
			const second = instances.at(-1);
			second.openWithWelcome();
			expect(get(conn.status)).toBe('suspended');
			expect(channel.synced).toBe(false);
			emitVisibility(false);
			await new Promise((r) => setTimeout(r, 25));
			expect(syncCalls).toBe(2);
			expect(channel.synced).toBe(true);

			channel.destroy();
			conn.close();
		});
	});

	describe('zombie TCP detection under 60s background timer throttling', () => {
		it('abandons a zombie socket on the second throttled livenessTick while surviving laptop sleep wake', async () => {
			vi.resetModules();
			const clock = makeClock(100_000);
			const runtimeMod = await import('../src/client-runtime.js');
			runtimeMod.setRuntimeEnv(clock.env);
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);
			globalThis.window = /** @type {any} */ ({
				location: { protocol: 'http:', host: 'localhost' },
				addEventListener() {},
				removeEventListener() {}
			});

			const mod = await import('../src/client.js');
			const conn = mod.connect({ url: 'ws://localhost/ws', maxReconnectAttempts: 1 });
			const sock = instances.at(-1);
			sock.openWithWelcome();
			sock.receive({ type: 'hello-ok', liveness: true });

			// 1. Healthy short sleep/timer stall (< 60s OS suspend gap, > 20s liveness+late):
			// wall jumps 40s, mono jumps only 200ms -> grace probe sent, NOT abandoned.
			clock.advance(40_000, 40_000);
			expect(sock.sent.filter((s) => s.includes('"liveness"')).length).toBe(1);
			clock.advance(40_000, 200);
			expect(sock.readyState).toBe(1);
			expect(sock.sent.filter((s) => s.includes('"liveness"')).length).toBe(2);
			sock.receive({ type: 'liveness' });
			expect(sock.readyState).toBe(1);

			// 2. Continuous 60s background throttling on dead TCP:
			clock.advance(40_000, 40_000);
			const probesBeforeThrottle = sock.sent.filter((s) => s.includes('"liveness"')).length;
			clock.advance(60_000, 60_000); // 1st throttled tick -> grace probe
			expect(sock.readyState).toBe(1);
			expect(sock.sent.filter((s) => s.includes('"liveness"')).length).toBe(probesBeforeThrottle + 1);
			clock.advance(60_000, 60_000); // 2nd throttled tick -> abandons zombie socket!
			expect(sock.readyState).toBe(3);

			conn.close();
			runtimeMod.resetRuntimeEnv();
		});

		it('keeps a healthy socket through two sleeps with no time awake in between', async () => {
			vi.resetModules();
			const clock = makeClock(100_000);
			const runtimeMod = await import('../src/client-runtime.js');
			runtimeMod.setRuntimeEnv(clock.env);
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);
			const conn = (await import('../src/client.js')).connect({ url: 'ws://localhost/ws', maxReconnectAttempts: 1 });
			const sock = instances.at(-1);
			sock.openWithWelcome();
			sock.receive({ type: 'hello-ok', liveness: true });
			clock.advance(36_000);
			expect(sock.sent.filter((s) => s.includes('"liveness"'))).toHaveLength(1);
			clock.advance(25_000, 200);
			clock.advance(25_000, 200);
			expect(sock.readyState).toBe(1);
			sock.receive({ type: 'liveness' });
			expect(get(conn.status)).toBe('open');
			conn.close();
			runtimeMod.resetRuntimeEnv();
		});

		it('abandons a zombie socket under continuous 60s throttled activityTick without liveness:1', async () => {
			vi.resetModules();
			const clock = makeClock(100_000);
			const runtimeMod = await import('../src/client-runtime.js');
			runtimeMod.setRuntimeEnv(clock.env);
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);
			globalThis.window = /** @type {any} */ ({
				location: { protocol: 'http:', host: 'localhost' },
				addEventListener() {},
				removeEventListener() {}
			});

			const mod = await import('../src/client.js');
			const conn = mod.connect({ url: 'ws://localhost/ws', maxReconnectAttempts: 1 });
			const sock = instances.at(-1);
			sock.openWithWelcome();

			clock.advance(60_000, 60_000);
			expect(sock.readyState).toBe(1);
			clock.advance(60_000, 60_000);
			expect(sock.readyState).toBe(1);
			clock.advance(60_000, 60_000); // 180s > 150s -> 1st throttled tick arms grace
			expect(sock.readyState).toBe(1);
			clock.advance(60_000, 60_000); // 240s -> 2nd throttled tick >= 15s awake mono abandons
			expect(sock.readyState).toBe(3);

			conn.close();
			runtimeMod.resetRuntimeEnv();
		});
	});

	describe('flow-control lease reset on reconnect', () => {
		it('clears stale lease active/queue/degraded state across reconnect to a non-lease server', async () => {
			vi.resetModules();
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);
			const mod = await import('../src/client.js');

			const conn = mod.connect({ url: 'ws://localhost/ws', reconnectInterval: 10 });
			const degraded = [];
			conn._onLeaseDegraded((d) => degraded.push(d));
			const s1 = instances.at(-1);
			s1.openWithWelcome();
			s1.receive({ type: 'lease', count: 0, ttlMs: 60_000 });
			const u1 = conn.on('topic-a').subscribe(() => {});
			await Promise.resolve();
			expect(degraded.at(-1)).toBe(true);

			s1.drop(1006);
			expect(degraded.at(-1)).toBe(false);
			await new Promise((r) => setTimeout(r, 30));
			const s2 = instances.at(-1);
			expect(s2).not.toBe(s1);
			expect(degraded.at(-1)).toBe(false);

			s2.openWithWelcome();
			// What a server without flow control answers to the hello: no lease.
			s2.receive({ type: 'hello-ok', t: Date.now(), unsubscribeBatch: true });
			const u2 = conn.on('topic-b').subscribe(() => {});
			await Promise.resolve();
			const sentFrames = s2.sent.map((x) => JSON.parse(x));
			expect(sentFrames.some((f) => f.type === 'subscribe' && f.topic === 'topic-b')).toBe(true);

			u1();
			u2();
			conn.close();
		});
	});

	describe('cursor-worker bfcache lifecycle, handshake timeout, and movedTopics cleanup', () => {
		it('closes worker socket with code 1000 on pagehide, reconnects on pageshow, honors pause during pagehidden, and times out stalled handshakes', () => {
			const clock = makeClock(50_000);
			setRuntimeEnv(clock.env);
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);

			const posted = [];
			const scope = { postMessage(msg) { posted.push(msg); } };
			const ctrl = attachCursorWorker(scope);
			ctrl.handleMessage({ type: 'init', topic: 'board:1', url: 'ws://localhost/ws', gpu: 'canvas2d', devicePixelRatio: 1 });

			const stalled = instances.at(-1);
			expect(stalled.readyState).toBe(0);
			clock.advance(15_000, 15_000);
			expect(stalled.readyState).toBe(3);

			clock.advance(10_000, 10_000);
			const live = instances.at(-1);
			expect(live).not.toBe(stalled);
			live.openWithWelcome();
			expect(ctrl._phase).toBe('running');

			ctrl.handleMessage({ type: 'pagehide' });
			expect(ctrl._phase).toBe('pagehidden');
			expect(live.closeCodes).toContain(1000);

			ctrl.handleMessage({ type: 'pageshow' });
			expect(ctrl._phase).toBe('running');
			const restored = instances.at(-1);
			expect(restored).not.toBe(live);
			restored.openWithWelcome();

			ctrl.handleMessage({ type: 'pagehide' });
			ctrl.handleMessage({ type: 'pause' });
			expect(ctrl._phase).toBe('paused');
			const countBefore = instances.length;
			ctrl.handleMessage({ type: 'pageshow' });
			expect(ctrl._phase).toBe('paused');
			expect(instances.length).toBe(countBefore);

			ctrl.handleMessage({ type: 'destroy' });
		});

		it('releases movedTopics on unmount, bounds move-only topics at 64, and preserves self key across SPA round-trips', async () => {
			vi.resetModules();
			const { MockWS, instances } = makeMockWsClass();
			globalThis.WebSocket = /** @type {any} */ (MockWS);
			globalThis.window = /** @type {any} */ ({
				location: { protocol: 'http:', host: 'localhost' },
				addEventListener() {},
				removeEventListener() {}
			});

			const clientMod = await import('../src/client.js');
			const storeMod = await import('../src/plugins/cursor/cursor-store.js');
			const conn = clientMod.connect({ url: 'ws://localhost/ws' });
			const sock = instances.at(-1);
			sock.openWithWelcome();

			const st1 = storeMod.cursorStore('board-spa');
			const unsub1 = st1.subscribe(() => {});
			storeMod.move('board-spa', { x: 1, y: 2 });
			sock.receive({ topic: '__cursor:board-spa', event: 'you', data: { key: 'me-123' } });
			expect(get(st1.self)).toBe('me-123');
			unsub1();
			expect(storeMod.selfChannels.has('board-spa')).toBe(false);

			const st2 = storeMod.cursorStore('board-spa');
			const unsub2 = st2.subscribe(() => {});
			expect(get(st2.self)).toBe('me-123');
			unsub2();

			for (let i = 0; i < 80; i++) storeMod.move('roam-' + i, { x: i, y: i });
			const held = () => [...storeMod.selfChannels.keys()].sort();
			const roams = (from) => Array.from({ length: 80 - from }, (_, i) => 'roam-' + (from + i));
			expect(held()).toEqual(roams(16));
			// A topic that moved again outlives the ones pinned after it.
			storeMod.move('roam-16', { x: 0, y: 0 });
			storeMod.move('roam-new', { x: 0, y: 0 });
			expect(held()).toEqual(['roam-16', 'roam-new', ...roams(18)].sort());

			conn.close();
		});
	});

	describe('cluster metrics collector missed() stale carry and retire() answered accounting', () => {
		it('preserves cumulative counters/histograms (not gauges) on missed() and decrements answered on retire()', () => {
			const col = createMetricsCollections();
			const w1Samples = [
				{ name: 'ws_messages_total', type: 'counter', labels: {}, value: 42 },
				{ name: 'ws_connections', type: 'gauge', labels: {}, value: 9 }
			];
			const w2Samples = [
				{ name: 'ws_messages_total', type: 'counter', labels: {}, value: 10 },
				{ name: 'ws_connections', type: 'gauge', labels: {}, value: 3 }
			];

			col.begin('req', 'c1', [1, 2]);
			col.note('c1', 1, w1Samples);
			col.note('c1', 2, w2Samples);
			col.take();

			col.begin('req', 'c2', [1, 2]);
			col.note('c2', 1, w1Samples);
			expect(col.missed(2)).toBe(true);
			expect(col.note('c2', 2, w2Samples)).toBe(false);
			const scrape2 = col.take();
			expect(scrape2.answered).toBe(1);
			expect(scrape2.stale.some((s) => s.name === 'ws_messages_total' && s.value === 10)).toBe(true);
			expect(scrape2.stale.some((s) => s.name === 'ws_connections')).toBe(false);

			col.begin('req', 'c3', [1, 2]);
			col.note('c3', 1, w1Samples);
			col.note('c3', 2, w2Samples);
			col.retire(1);
			const scrape3 = col.take();
			expect(scrape3.reports).toHaveLength(1);
			expect(scrape3.answered).toBe(1);
			expect(col.retiredReport()?.samples.some((s) => s.name === 'ws_messages_total' && s.value === 42)).toBe(true);

			// Warming-up worker 3 answers with empty [] (absent from lastByThread), then retires -> still withdrawn & answered decrements.
			col.begin('req', 'c4', [2, 3]);
			col.note('c4', 2, w2Samples);
			col.note('c4', 3, []);
			col.retire(3);
			col.retire(3);
			const scrape4 = col.take();
			expect(scrape4.reports).toHaveLength(1);
			expect(scrape4.answered).toBe(1);
		});
	});
});
