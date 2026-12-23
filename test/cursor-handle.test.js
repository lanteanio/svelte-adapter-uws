// Client-side tests for cursor(topic, { canvas }): the handle surface, the
// per-canvas worker host (spawn-once, transfer-once, pause-on-unmount), the
// init gating on the main connection's first 'open', the viewport pump, the
// feed/roster bridges, display-config resolution, and the main-thread
// fallback that renders through the same renderer backends.
//
// Browser globals are patched before the module import, mirroring
// cursor-viewport-client.test.js. Each vitest vmForks file owns its globals.

import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest';
import { get } from 'svelte/store';
import { WIRE_REVISION } from '../src/runtime/utils/wire-revision.js';

class MockWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor(url) {
		this.url = url;
		this.readyState = MockWebSocket.CONNECTING;
		this._sent = [];
		this.binaryType = 'blob';
		MockWebSocket._last = this;
		queueMicrotask(() => {
			if (this.readyState === MockWebSocket.CONNECTING) {
				this.readyState = MockWebSocket.OPEN;
				this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
			}
		});
	}
	send(data) { this._sent.push(data); }
	close(code = 1000, reason = '') {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.({ code, reason });
	}
	emit(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
}

class MockWorker {
	static instances = [];
	constructor(url, opts) {
		this.url = String(url);
		this.opts = opts;
		this.posted = [];
		this.terminated = false;
		this.onmessage = null;
		MockWorker.instances.push(this);
	}
	postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
	terminate() { this.terminated = true; }
	emit(msg) { this.onmessage?.({ data: msg }); }
}

class MockOffscreen {}

globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
globalThis.Worker = /** @type {any} */ (MockWorker);
globalThis.OffscreenCanvas = /** @type {any} */ (MockOffscreen);
globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: 'localhost:5173' }, devicePixelRatio: 2 });
globalThis.requestAnimationFrame = /** @type {any} */ ((cb) => setTimeout(cb, 0));

const clientModule = await import('../src/client.js');
const cursorClient = await import('../src/plugins/cursor/client.js');

const flush = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function mock2dCtx() {
	return {
		ops: [],
		fillStyles: [],
		set fillStyle(v) { this.fillStyles.push(v); },
		get fillStyle() { return this.fillStyles[this.fillStyles.length - 1]; },
		globalCompositeOperation: 'source-over',
		clearRect() {}, beginPath() {}, fill() {}, drawImage() {},
		arc(...a) { this.ops.push(['arc', ...a]); }
	};
}

function makeCanvas() {
	const ctx = mock2dCtx();
	return {
		clientWidth: 300,
		clientHeight: 150,
		scrollLeft: 0,
		scrollTop: 0,
		width: 0,
		height: 0,
		ctx,
		_transfers: 0,
		transferControlToOffscreen() {
			if (this._transfers++ > 0) throw new Error('InvalidStateError: surface already transferred');
			return new MockOffscreen();
		},
		getContext(t) { return t === '2d' ? ctx : null; }
	};
}

let topicCounter = 0;
const freshTopic = () => 'board-' + topicCounter++;

beforeEach(async () => {
	try { clientModule.connect().close(); } catch { /* no singleton yet */ }
	MockWorker.instances.length = 0;
	MockWebSocket._last = null;
	await flush(2);
	clientModule.connect();
});

const initsOf = (w) => w.posted.filter((p) => p.msg.type === 'init');
const ofType = (w, type) => w.posted.filter((p) => p.msg.type === type);

describe('handle shape and caching', () => {
	it('exposes a dedicated socket mismatch until recovery and requests just one newer-wire reload', async () => {
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas: makeCanvas(), rendering: 'worker' });
		const reload = vi.fn();
		const storage = new Map();
		vi.stubGlobal('location', { reload });
		vi.stubGlobal('sessionStorage', { getItem: (k) => storage.get(k), setItem: (k, v) => storage.set(k, v) });
		let stop = handle.mount();
		try {
			await flush();
			expect(get(handle.wireMismatch)).toBeNull();
			const worker = MockWorker.instances[0];
			const mountId = initsOf(worker)[0].msg.mountId;
			const notice = { type: 'wire-mismatch', topic, mountId, wireMismatch: { clientRevision: WIRE_REVISION, serverRevision: null } };
			worker.emit(notice);
			expect(get(handle.wireMismatch)).toEqual(notice.wireMismatch);
			expect(reload).not.toHaveBeenCalled();
			const newer = { ...notice, wireMismatch: { clientRevision: WIRE_REVISION, serverRevision: WIRE_REVISION + 1 } };
			worker.emit({ ...newer, topic: 'previous-board' });
			expect(reload).not.toHaveBeenCalled();
			worker.emit(newer);
			worker.emit(newer);
			expect(reload).toHaveBeenCalledTimes(1);
			expect(get(handle.wireMismatch)).toEqual(newer.wireMismatch);
			worker.emit({ ...notice, wireMismatch: null, serverRevision: null });
			expect([...storage.values()][0].endsWith('+')).toBe(false);
			stop();
			stop = handle.mount();
			await flush();
			const currentId = initsOf(worker).at(-1).msg.mountId;
			expect(currentId).not.toBe(mountId);
			worker.emit({ ...newer, mountId: currentId });
			worker.emit({ ...notice, wireMismatch: null, serverRevision: WIRE_REVISION });
			expect(get(handle.wireMismatch)).toEqual(newer.wireMismatch);
			expect([...storage.values()][0].endsWith('+')).toBe(false);
			worker.emit({ ...notice, mountId: currentId, wireMismatch: null, serverRevision: WIRE_REVISION });
			expect([...storage.values()][0].endsWith('+')).toBe(true);
			expect(get(handle.wireMismatch)).toBeNull();
			worker.emit({ ...notice, mountId: currentId });
			stop();
			expect(get(handle.wireMismatch)).toBeNull();
		} finally {
			stop();
			vi.unstubAllGlobals();
		}
	});

	it('pauses the dedicated worker on freeze and resumes it after the main socket reopens', async () => {
		clientModule.connect().close();
		const doc = new EventTarget();
		vi.stubGlobal('document', doc);
		const conn = clientModule.connect();
		const handle = cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), rendering: 'worker' });
		const stop = handle.mount();
		try {
			await flush();
			const worker = MockWorker.instances[0];
			doc.dispatchEvent(new Event('freeze'));
			expect(ofType(worker, 'pagehide')).toHaveLength(1);
			doc.dispatchEvent(new Event('resume'));
			expect(ofType(worker, 'pageshow')).toHaveLength(0);
			await flush();
			expect(ofType(worker, 'pageshow')).toHaveLength(1);
			stop();
			doc.dispatchEvent(new Event('freeze'));
			expect(ofType(worker, 'pagehide')).toHaveLength(1);
		} finally {
			stop();
			conn.close();
			vi.unstubAllGlobals();
		}
	});

	it('starts a page that is restored after close() only with the next connect()', async () => {
		clientModule.connect().close();
		const doc = new EventTarget();
		vi.stubGlobal('document', doc);
		let conn = clientModule.connect();
		const handle = cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), rendering: 'worker' });
		const stop = handle.mount();
		try {
			await flush();
			const worker = MockWorker.instances[0];
			doc.dispatchEvent(new Event('freeze'));
			conn.close();
			doc.dispatchEvent(new Event('resume'));
			await flush();
			expect([initsOf(worker).length, ofType(worker, 'pageshow').length]).toEqual([1, 0]);
			conn = clientModule.connect();
			await flush();
			expect([initsOf(worker).length, ofType(worker, 'pageshow').length]).toEqual([2, 0]);
		} finally {
			stop();
			conn.close();
			vi.unstubAllGlobals();
		}
	});

	it('returns a handle for a canvas call, a store otherwise, and caches by topic+canvas', () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas });
		expect(typeof handle.mount).toBe('function');
		expect(typeof handle.viewport).toBe('function');
		expect(typeof handle.configure).toBe('function');
		expect(typeof handle.destroy).toBe('function');
		expect(handle.feed).toBeUndefined();
		expect(handle.store).toBeUndefined();
		expect(cursorClient.cursor(topic, { canvas })).toBe(handle);
		const plain = cursorClient.cursor(topic);
		expect(typeof plain.subscribe).toBe('function');
		expect(plain.mount).toBeUndefined();
	});

	it('rejects unknown gpu and rendering values at call time', () => {
		expect(() => cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), gpu: 'cuda' })).toThrow(/unknown gpu mode/);
		expect(() => cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), rendering: 'gpu' })).toThrow(/unknown rendering mode/);
	});

	it('rejects a non-boolean hideSelf at call time', () => {
		expect(() => cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), hideSelf: 'yes' })).toThrow(/hideSelf must be a boolean/);
	});
});

describe('self identity', () => {
	it("captures the main connection's 'you' into the plain store's self readable", async () => {
		const topic = freshTopic();
		const store = cursorClient.cursor(topic);
		const seen = [];
		const unsub = store.self.subscribe((v) => seen.push(v));
		expect(seen).toEqual([null]); // null until the server assigns a key
		await flush();

		MockWebSocket._last.emit({ topic: '__cursor:' + topic, event: 'you', data: { key: 'k9' } });
		expect(seen[seen.length - 1]).toBe('k9');
		unsub();
	});

	it('passes hideSelf through init and ships the self key to the worker when it lands', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas, hideSelf: true });
		expect(handle.self).toBe(null);
		const teardown = handle.mount();
		await flush();

		const worker = MockWorker.instances[0];
		expect(initsOf(worker)[0].msg.hideSelf).toBe(true);
		// The post-init config push runs before the key is known.
		const before = ofType(worker, 'config');
		expect(before[before.length - 1].msg.selfKey).toBe(null);

		MockWebSocket._last.emit({ topic: '__cursor:' + topic, event: 'you', data: { key: 'k7' } });
		await flush();
		expect(handle.self).toBe('k7');
		const after = ofType(worker, 'config');
		expect(after.length).toBeGreaterThan(before.length);
		expect(after[after.length - 1].msg.selfKey).toBe('k7');
		teardown();
	});
});

describe('worker mount', () => {
	it('gives a worker its configured reusable WebSocket URL', async () => {
		clientModule.connect().close();
		const url = 'wss://cursor-static.test/custom-socket';
		const connection = clientModule.connect({ url });
		const canvas = makeCanvas();
		const handle = cursorClient.cursor(freshTopic(), { canvas, rendering: 'worker' });
		const teardown = handle.mount();
		try {
			await flush();
			expect(initsOf(MockWorker.instances[0])[0].msg.url).toBe(url);
			expect(canvas._transfers).toBe(1);
		} finally {
			teardown();
			handle.destroy();
			connection.close();
		}
	});

	it('unwinds a synchronous transfer failure before another topic mounts', async () => {
		clientModule.connect();
		await flush();
		const canvas = makeCanvas();
		const transfer = canvas.transferControlToOffscreen;
		let attempts = 0;
		canvas.transferControlToOffscreen = function () {
			if (attempts++ === 0) throw new Error('surface temporarily unavailable');
			return transfer.call(this);
		};
		const listeners = new Set();
		const previous = window.matchMedia;
		window.matchMedia = () => ({ matches: false,
			addEventListener: (_type, fn) => listeners.add(fn),
			removeEventListener: (_type, fn) => listeners.delete(fn) });
		const handle = cursorClient.cursor(freshTopic(), { canvas, smooth: true });
		try {
			expect(() => handle.mount()).toThrow(/surface temporarily unavailable/);
			expect(listeners.size).toBe(0);
			clientModule.connect().close();
			clientModule.connect();
			await flush();
			expect(attempts).toBe(1);
			const next = cursorClient.cursor(freshTopic(), { canvas });
			const teardown = next.mount();
			expect(initsOf(MockWorker.instances.at(-1))).toHaveLength(1);
			teardown();
			next.destroy();
		} finally {
			handle.destroy();
			if (previous === undefined) delete window.matchMedia;
			else window.matchMedia = previous;
		}
	});

	it('unwinds a falsy worker constructor failure and releases its mount reference', async () => {
		clientModule.connect();
		await flush();
		const previous = globalThis.Worker;
		const handle = cursorClient.cursor(freshTopic(), { canvas: makeCanvas() });
		globalThis.Worker = class { constructor() { throw null; } };
		let threw = false;
		try { handle.mount(); } catch (error) { threw = true; expect(error).toBe(null); }
		finally { globalThis.Worker = previous; }
		try {
			expect(threw).toBe(true);
			// The first attempt transferred the real surface; retry must reach
			// that constraint, not silently share a nonexistent mounted worker.
			expect(() => handle.mount()).toThrow(/transferred/);
		} finally { handle.destroy(); }
	});

	it('keeps a new mount alive when old cleanup follows delayed init failure', async () => {
		clientModule.connect().close();
		clientModule.connect();
		const canvas = makeCanvas();
		let attempts = 0;
		canvas.transferControlToOffscreen = () => {
			if (attempts++ === 0) throw new Error('surface temporarily unavailable');
			return new MockOffscreen();
		};
		const handle = cursorClient.cursor(freshTopic(), { canvas });
		const oldTeardown = handle.mount();
		const queue = globalThis.queueMicrotask;
		const deferred = [];
		globalThis.queueMicrotask = (fn) => deferred.push(fn);
		try { await flush(); } finally { globalThis.queueMicrotask = queue; }
		try {
			expect(deferred).toHaveLength(1);
			expect(deferred[0]).toThrow(/surface temporarily unavailable/);
			const newTeardown = handle.mount();
			const worker = MockWorker.instances.at(-1);
			oldTeardown();
			expect(ofType(worker, 'pause')).toHaveLength(0);
			newTeardown();
			expect(ofType(worker, 'pause')).toHaveLength(1);
		} finally { handle.destroy(); }
	});
	it('tracks the live reduced-motion media query and forwards it to the worker', async () => {
		const listeners = new Set();
		const query = {
			matches: true,
			addEventListener(type, listener) {
				if (type === 'change') listeners.add(listener);
			},
			removeEventListener(type, listener) {
				if (type === 'change') listeners.delete(listener);
			}
		};
		const previous = globalThis.window.matchMedia;
		globalThis.window.matchMedia = (value) => {
			expect(value).toBe('(prefers-reduced-motion: reduce)');
			return query;
		};
		try {
			const handle = cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), smooth: true });
			const teardown = handle.mount();
			await flush();
			const worker = MockWorker.instances[0];
			expect(initsOf(worker)[0].msg.reducedMotion).toBe(true);
			expect(listeners.size).toBe(1);

			query.matches = false;
			for (const listener of listeners) listener({ matches: false });
			expect(ofType(worker, 'motion').at(-1).msg).toEqual({ type: 'motion', reduced: false });

			teardown();
			expect(listeners.size).toBe(0);
		} finally {
			if (previous === undefined) delete globalThis.window.matchMedia;
			else globalThis.window.matchMedia = previous;
		}
	});

	it('spawns one module worker after the main connection opens, transfers the canvas once, and pumps the viewport', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas });
		const teardown = handle.mount();
		await flush();

		expect(MockWorker.instances).toHaveLength(1);
		const worker = MockWorker.instances[0];
		expect(worker.url).toContain('cursor-worker.js');
		expect(worker.opts).toEqual({ type: 'module' });

		const inits = initsOf(worker);
		expect(inits).toHaveLength(1);
		const init = inits[0].msg;
		expect(init.topic).toBe(topic);
		expect(init.url).toBe('ws://localhost:5173/ws');
		expect(init.devicePixelRatio).toBe(2);
		expect(init.canvas).toBeInstanceOf(MockOffscreen);
		expect(inits[0].transfer).toContain(init.canvas);
		expect(canvas._transfers).toBe(1);

		// The element itself is the default viewport source.
		const vps = ofType(worker, 'viewport');
		expect(vps.length).toBeGreaterThanOrEqual(1);
		expect(vps[0].msg.rect).toEqual({ x: 0, y: 0, w: 300, h: 150, zoom: 1 });

		teardown();
	});

	it('shares the pipeline across mounts; the last teardown pauses; a remount re-inits without re-transferring', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas });
		const t1 = handle.mount();
		await flush();
		const worker = MockWorker.instances[0];
		const t2 = handle.mount();
		await flush();
		expect(MockWorker.instances).toHaveLength(1);
		expect(initsOf(worker)).toHaveLength(1);

		t1();
		expect(ofType(worker, 'pause')).toHaveLength(0); // still one mount alive
		t2();
		expect(ofType(worker, 'pause')).toHaveLength(1);

		const t3 = handle.mount();
		await flush();
		expect(MockWorker.instances).toHaveLength(1); // same worker
		const inits = initsOf(worker);
		expect(inits).toHaveLength(2);
		expect(inits[1].msg.canvas).toBeUndefined(); // transfer happened once
		expect(canvas._transfers).toBe(1);
		t3();
	});

	it('throws on rendering "worker" when the worker pipeline is unavailable', () => {
		const saved = globalThis.Worker;
		delete globalThis.Worker;
		try {
			const handle = cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), rendering: 'worker' });
			expect(() => handle.mount()).toThrow(/requires Worker/);
		} finally {
			globalThis.Worker = saved;
		}
	});

	it('one canvas renders one topic at a time', async () => {
		const canvas = makeCanvas();
		const a = cursorClient.cursor(freshTopic(), { canvas });
		const ta = a.mount();
		await flush();
		const b = cursorClient.cursor(freshTopic(), { canvas });
		expect(() => b.mount()).toThrow(/one canvas renders one topic/);
		ta();
	});

	it('a teardown invoked twice decrements exactly once - a sibling mount keeps its pipeline', async () => {
		const canvas = makeCanvas();
		const handle = cursorClient.cursor(freshTopic(), { canvas });
		const t1 = handle.mount();
		await flush();
		const worker = MockWorker.instances[0];
		const t2 = handle.mount();
		t1();
		t1(); // defensive double-call must not steal t2's mount
		expect(ofType(worker, 'pause')).toHaveLength(0);
		t2();
		expect(ofType(worker, 'pause')).toHaveLength(1);
	});

	it('mount after destroy throws the terminal-handle error', async () => {
		const canvas = makeCanvas();
		const handle = cursorClient.cursor(freshTopic(), { canvas });
		const teardown = handle.mount();
		await flush();
		void teardown;
		handle.destroy();
		expect(() => handle.mount()).toThrow(/destroyed/);
	});

	it('destroy terminates the worker and a later mount on the transferred canvas fails with the real constraint', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas });
		const teardown = handle.mount();
		await flush();
		const worker = MockWorker.instances[0];
		void teardown;
		handle.destroy();
		expect(worker.terminated).toBe(true);
		expect(ofType(worker, 'destroy')).toHaveLength(1);

		const again = cursorClient.cursor(topic, { canvas });
		expect(again).not.toBe(handle);
		expect(() => { again.mount(); }).toThrow(/transferred/);
	});
});

describe('feed, roster, and display config', () => {
	it('reconstructs the feed Map from transferred buffers, joined with the cached roster', async () => {
		const canvas = makeCanvas();
		const handle = cursorClient.cursor(freshTopic(), { canvas, mainThreadFeed: { rate: 20 } });
		expect(handle.feed).toBeDefined();
		const teardown = handle.mount();
		await flush();
		const worker = MockWorker.instances[0];

		worker.emit({ type: 'roster', users: [['k1', { name: 'Ada' }]] });
		worker.emit({
			type: 'feed',
			keys: ['k1'],
			positions: new Float32Array([12.5, 34.5]),
			colors: new Uint32Array([0xdeadbeef])
		});
		const map = get(handle.feed);
		expect(map.size).toBe(1);
		expect(map.get('k1')).toEqual({ user: { name: 'Ada' }, data: { x: 12.5, y: 34.5 }, colorRGBA: 0xdeadbeef });
		teardown();
	});

	it('resolves configure() against the roster on the main thread and ships packed results; callbacks are contained', async () => {
		const canvas = makeCanvas();
		const handle = cursorClient.cursor(freshTopic(), { canvas });
		const teardown = handle.mount();
		await flush();
		const worker = MockWorker.instances[0];

		handle.configure({
			colorOf: (user) => {
				if (user.boom) throw new Error('app bug');
				return user.color;
			},
			hide: (user) => user.self === true
		});
		worker.emit({
			type: 'roster',
			users: [
				['a', { color: '#ff0000' }],
				['b', { color: 0x11223344 }],
				['c', { boom: true }],
				['d', { color: '#0f0', self: true }]
			]
		});
		// Two pushes: configure() resolves immediately against the (empty)
		// roster to clear stale state, then again when the roster lands.
		const configs = ofType(worker, 'config');
		expect(configs).toHaveLength(2);
		const cfg = configs[configs.length - 1].msg;
		expect(cfg.colors).toContainEqual(['a', 0xff0000ff]);
		expect(cfg.colors).toContainEqual(['b', 0x11223344]);
		expect(cfg.colors).toContainEqual(['d', 0x00ff00ff]);
		expect(cfg.colors.some(([k]) => k === 'c')).toBe(false); // contained throw
		expect(cfg.hidden).toEqual(['d']);
		teardown();
	});
});

describe('main-thread fallback', () => {

	it('auto renders on the authenticated main socket with a per-attempt URL provider', async () => {
		clientModule.connect().close();
		let attempts = 0;
		const url = 'wss://cursor-provider.test/socket?ticket=fixture-value';
		const connection = clientModule.connect({ resolveUrl: async () => { attempts++; return url; } });
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas });
		const teardown = handle.mount();
		try {
			await flush();
			expect(MockWebSocket._last.url).toBe(url);
			expect(MockWorker.instances).toHaveLength(0);
			expect(canvas._transfers).toBe(0);
			expect(attempts).toBe(1);
			const socket = MockWebSocket._last;
			socket.emit({ topic: '__cursor:' + topic, event: 'catalog', data: [{ key: 'u1', user: {} }] });
			socket.emit({ topic: '__cursor:' + topic, event: 'update', data: { key: 'u1', data: { x: 40, y: 50 } } });
			await expect.poll(() => canvas.ctx.ops.filter((op) => op[0] === 'arc').at(-1)?.slice(1, 3)).toEqual([80, 100]);
		} finally {
			teardown();
			connection.close();
		}
	});

	it('requires a reusable WebSocket URL for explicit worker rendering', async () => {
		clientModule.connect().close();
		const connection = clientModule.connect({ resolveUrl: async () => 'wss://cursor-provider.test/socket' });
		const canvas = makeCanvas();
		const handle = cursorClient.cursor(freshTopic(), { canvas, rendering: 'worker' });
		try {
			expect(() => handle.mount()).toThrow(/requires a reusable WebSocket URL/);
			await flush();
			expect(MockWorker.instances).toHaveLength(0);
			expect(canvas._transfers).toBe(0);
		} finally {
			handle.destroy();
			connection.close();
		}
	});

	it('reduced motion keeps smoothing to discrete dirty paints on the main thread', async () => {
		const previous = globalThis.window.matchMedia;
		globalThis.window.matchMedia = () => ({
			matches: true,
			addEventListener() {},
			removeEventListener() {}
		});
		try {
			const canvas = makeCanvas();
			const topic = freshTopic();
			const handle = cursorClient.cursor(topic, { canvas, rendering: 'main', smooth: true });
			const teardown = handle.mount();
			await flush();

			const mock = MockWebSocket._last;
			mock.emit({ topic: '__cursor:' + topic, event: 'catalog', data: [{ key: 'u1', user: {} }] });
			mock.emit({ topic: '__cursor:' + topic, event: 'update', data: { key: 'u1', data: { x: 10, y: 20 } } });
			mock.emit({ topic: '__cursor:' + topic, event: 'update', data: { key: 'u1', data: { x: 50, y: 20 } } });
			await flush(30);

			const arcs = canvas.ctx.ops.filter((op) => op[0] === 'arc');
			expect(arcs.length).toBeGreaterThanOrEqual(1);
			expect(arcs.every((arc) => arc[1] === 100 && arc[2] === 40)).toBe(true);
			const paints = arcs.length;
			await flush(30);
			expect(canvas.ctx.ops.filter((op) => op[0] === 'arc')).toHaveLength(paints);
			teardown();
		} finally {
			if (previous === undefined) delete globalThis.window.matchMedia;
			else globalThis.window.matchMedia = previous;
		}
	});

	it('rendering "main" never spawns a worker, exposes the classic store, and paints via the shared renderers', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas, rendering: 'main' });
		expect(handle.store).toBeDefined();
		const teardown = handle.mount();
		await flush();
		expect(MockWorker.instances).toHaveLength(0);

		// Drive the classic store through the MAIN connection's socket.
		const mock = MockWebSocket._last;
		mock.emit({ topic: '__cursor:' + topic, event: 'catalog', data: [{ key: 'u1', user: { name: 'Ada' } }] });
		mock.emit({ topic: '__cursor:' + topic, event: 'update', data: { key: 'u1', data: { x: 40, y: 50 } } });
		await flush(30);

		const arcs = canvas.ctx.ops.filter((o) => o[0] === 'arc');
		expect(arcs.length).toBeGreaterThanOrEqual(1);
		// dpr 2: view coords scale into device pixels inside the renderer.
		expect(arcs[arcs.length - 1].slice(1, 3)).toEqual([80, 100]);
		expect(get(handle.store).get('u1')).toEqual({ user: { name: 'Ada' }, data: { x: 40, y: 50 } });
		teardown();
	});

	it('project places a position in space on the canvas, frame by frame', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		let shift = 0;
		const project = vi.fn((p, key) => {
			if (key === 'broken') throw new Error('no such pointer');
			return p.z > 100 ? null : { x: p.x + p.z + shift, y: p.y };
		});
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const handle = cursorClient.cursor(topic, { canvas, project, smooth: { interpolationMs: 0 }, mainThreadFeed: { rate: 100 } });
		const teardown = handle.mount();
		await flush();
		// The worker cannot call the function, so nothing of it starts.
		expect(MockWorker.instances).toHaveLength(0);
		expect(MockWebSocket._last._sent.some((frame) => String(frame).includes('cursor.protocol:6'))).toBe(true);

		const mock = MockWebSocket._last;
		const users = ['far', 'near', 'broken'].map((key) => ({ key, user: {} }));
		mock.emit({ topic: '__cursor:' + topic, event: 'catalog', data: users });
		mock.emit({ topic: '__cursor:' + topic, event: 'bulk', data: [
			{ key: 'broken', data: { x: 1, y: 1 } }, { key: 'far', data: { x: 1, y: 1, z: 500 } }, { key: 'near', data: { x: 10, y: 20, z: 5, yaw: 1 } }
		] });
		const lastArc = () => canvas.ctx.ops.filter((o) => o[0] === 'arc').at(-1)?.slice(1, 3);
		await expect.poll(lastArc).toEqual([30, 40]);
		expect(canvas.ctx.ops.filter((o) => o[0] === 'arc').every((o) => o[1] === 30)).toBe(true);
		expect(project.mock.calls.find(([, key]) => key === 'near')[0]).toMatchObject({ x: 10, y: 20, z: 5, yaw: 1 });
		// A camera that moves needs no new position.
		shift = 40;
		await expect.poll(lastArc).toEqual([110, 40]);
		await expect.poll(() => [...get(handle.feed)].map(([key, entry]) => [key, entry.data])).toEqual([
			['broken', { x: 1, y: 1 }], ['far', { x: 1, y: 1, z: 500 }], ['near', { x: 10, y: 20, z: 5, yaw: 1 }]
		]);
		expect(errors).toHaveBeenCalledOnce();
		errors.mockRestore();
		teardown();
	});

	it('project places an object of the app only where it is drawn, also with a feed', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const placed = [];
		const place = (p) => { placed.push(p.x); return null; };
		const handle = cursorClient.cursor(topic, { canvas, project: place, smooth: { interpolationMs: 200 }, mainThreadFeed: { rate: 200 } });
		let teardown = handle.mount();
		await flush();
		const mock = MockWebSocket._last;
		mock.emit({ topic: '__cursor:' + topic, event: 'catalog', data: [{ key: 'peer', user: {} }] });
		for (const x of [0, 10, 20, 30, 40]) {
			mock.emit({ topic: '__cursor:' + topic, event: 'update', data: { key: 'peer', data: { x, y: 1, z: 1 } } });
			await flush(20);
		}
		await expect.poll(() => placed.at(-1)).toBeGreaterThan(30);
		expect(placed).toEqual(placed.toSorted((a, b) => a - b));
		expect(get(handle.feed).get('peer').data).toEqual({ x: 40, y: 1, z: 1 });

		// Another camera for the same canvas, while mounted and for the next mount.
		for (const mounted of [true, false]) {
			if (!mounted) teardown();
			const project = vi.fn(() => null);
			expect(cursorClient.cursor(topic, { canvas, project })).toBe(handle);
			if (!mounted) {
				teardown = handle.mount();
				MockWebSocket._last.emit({ topic: '__cursor:' + topic, event: 'catalog', data: [{ key: 'peer', user: {} }] });
				MockWebSocket._last.emit({ topic: '__cursor:' + topic, event: 'update', data: { key: 'peer', data: { x: 1, y: 1 } } });
			}
			await expect.poll(() => project.mock.calls.length).toBeGreaterThan(0);
			const before = placed.length;
			await flush(30);
			expect(placed.length).toBe(before);
		}
		teardown();
	});

	it('project refuses what it cannot be combined with', () => {
		const make = (options) => () => cursorClient.cursor(freshTopic(), { canvas: makeCanvas(), ...options });
		expect(make({ project: 'flat' })).toThrow(/project must be a function/);
		expect(make({ project: () => null, rendering: 'worker' })).toThrow(/runs on the main thread/);
		expect(make({ project: () => null, viewport: { x: 0, y: 0, w: 1, h: 1 } })).toThrow(/cannot be combined with viewport/);
	});

	it('hideSelf excludes the local cursor from the fallback paint but not from the store', async () => {
		const canvas = makeCanvas();
		const topic = freshTopic();
		const handle = cursorClient.cursor(topic, { canvas, rendering: 'main', hideSelf: true });
		const teardown = handle.mount();
		await flush();

		const mock = MockWebSocket._last;
		mock.emit({ topic: '__cursor:' + topic, event: 'you', data: { key: 'me' } });
		mock.emit({ topic: '__cursor:' + topic, event: 'catalog', data: [{ key: 'me', user: {} }, { key: 'other', user: {} }] });
		mock.emit({ topic: '__cursor:' + topic, event: 'bulk', data: [{ key: 'me', data: { x: 10, y: 10 } }, { key: 'other', data: { x: 40, y: 50 } }] });
		await flush(30);

		const arcs = canvas.ctx.ops.filter((o) => o[0] === 'arc');
		expect(arcs.length).toBeGreaterThanOrEqual(1);
		// Only the remote cursor painted (dpr 2 scales view coords); the local
		// cursor at (10,10) -> (20,20) never reached the renderer.
		expect(arcs.every((a) => a[1] === 80 && a[2] === 100)).toBe(true);
		// The data surface stays complete - hideSelf filters pixels, not data.
		expect(get(handle.store).has('me')).toBe(true);
		expect(handle.self).toBe('me');
		teardown();
	});

	it('falls back transparently under rendering "auto" when the worker pipeline is missing', async () => {
		const savedWorker = globalThis.Worker;
		const savedOff = globalThis.OffscreenCanvas;
		delete globalThis.Worker;
		delete globalThis.OffscreenCanvas;
		try {
			const canvas = makeCanvas();
			const topic = freshTopic();
			const handle = cursorClient.cursor(topic, { canvas });
			const teardown = handle.mount();
			await flush();
			expect(MockWorker.instances).toHaveLength(0);

			const mock = MockWebSocket._last;
			mock.emit({ topic: '__cursor:' + topic, event: 'catalog', data: [{ key: 'u1', user: {} }] });
			mock.emit({ topic: '__cursor:' + topic, event: 'update', data: { key: 'u1', data: { x: 10, y: 10 } } });
			await flush(30);
			expect(canvas.ctx.ops.some((o) => o[0] === 'arc')).toBe(true);
			teardown();
		} finally {
			globalThis.Worker = savedWorker;
			globalThis.OffscreenCanvas = savedOff;
		}
	});
});

describe('the viewport loop', () => {
	/** Every way to start one, with the number of loops it runs. */
	const consumers = {
		store: [1, (topic, canvas, viewport) => cursorClient.cursor(topic, { viewport }).subscribe(() => {})],
		worker: [1, (topic, canvas, viewport) => cursorClient.cursor(topic, { canvas, viewport }).mount()],
		main: [2, (topic, canvas, viewport) => cursorClient.cursor(topic, { canvas, viewport, rendering: 'main' }).mount()]
	};

	it.each([
		['store', true], ['store', false], ['worker', true], ['worker', false], ['main', true], ['main', false]
	])('ends with its %s, also from inside the source (cancelAnimationFrame: %s)', async (consumer, canCancel) => {
		await flush();
		const frames = new Map();
		let nextId = 0;
		vi.stubGlobal('requestAnimationFrame', (cb) => { frames.set(++nextId, cb); return nextId; });
		vi.stubGlobal('cancelAnimationFrame', canCancel ? (id) => frames.delete(id) : undefined);
		onTestFinished(() => { vi.unstubAllGlobals(); });
		const runFrame = () => {
			const due = [...frames.values()];
			frames.clear();
			for (const cb of due) cb();
		};
		const [loops, start] = consumers[consumer];
		const canvas = makeCanvas();
		const getContext = vi.spyOn(canvas, 'getContext');
		const rect = { x: 1, y: 0, w: 10, h: 10 };
		const before = MockWebSocket._last._sent.length;
		let reads = 0;

		// Torn down while the next frame is already scheduled.
		start(freshTopic(), canvas, () => { reads++; return rect; })();
		runFrame();
		expect([reads, frames.size]).toEqual([0, 0]);

		// Torn down by the source, which still answers with a rect.
		const end = start(freshTopic(), canvas, () => { reads++; end(); return rect; });
		await vi.waitFor(() => expect(frames.size).toBe(loops));
		runFrame();
		expect([reads, frames.size]).toEqual([1, 0]);

		expect(MockWebSocket._last._sent.slice(before).filter((m) => String(m).includes('cursor-viewport'))).toEqual([]);
		expect(MockWorker.instances.flatMap((worker) => ofType(worker, 'viewport'))).toEqual([]);
		expect(getContext).not.toHaveBeenCalled();
	});
});
