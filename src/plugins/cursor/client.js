/** Cursor stores, movement and optional canvas rendering. */

import { on, status } from '../../client.js';
import { clientConnection, followWireRevision } from '../../client-connection.js';
import { monotonicNow, microtask } from '../../client-runtime.js';
import { managedTopics } from '../../client-topics.js';
import { describeKind } from '../_shared/value-kind.js';
import { clientWritable as writable } from '../../client-store.js';
import {
	TOPIC_PREFIX, advertiseTimeCap, cursorStore, releaseMovedTopic, selfChannels, selfReadable, watchViewport
} from './cursor-store.js';

export { move, reportViewport } from './cursor-store.js';

export function cursor(topic, options) {
	if (options?.canvas) return cursorOnCanvas(topic, options);
	return cursorStore(topic, options);
}

/**
 * Resolve and validate the `smooth` option into the interpolator's knob
 * object, throwing on the main thread for anything malformed (deferring to
 * the worker's first frame would surface as an opaque worker error).
 * `true` selects the tuned defaults; the object form exposes four knobs:
 *
 *   - `interpolationMs`: how far in the past remote cursors render. Larger
 *     survives more dropped frames but trails further behind; `'auto'`
 *     (default) tracks twice the measured update interval, so a fast LAN
 *     collapses toward the 32ms floor and a coarse stream widens itself.
 *   - `extrapolateMs`: hard cap on dead-reckoning when the buffer runs dry
 *     (default 250).
 *   - `snapGapMs`: sample gap treated as a discontinuity and snapped, not
 *     smeared (default 500) - view re-entry, idle resume, resumed delivery.
 *   - `snapSpeedPerSec`: how a jump is told from travel (default `'auto'`).
 *     A cursor the app relocates rather than the pointer moving arrives on the
 *     ordinary cadence, which the gap test cannot see; `'auto'` reads that off
 *     the cursor's own neighbouring samples, a positive number adds an
 *     absolute board-units-per-second ceiling, and 0 turns both off.
 *
 * @param {any} raw
 * @returns {{ delayMs: 'auto' | number, extrapolateMs: number, snapGapMs: number,
 *   snapSpeedPerSec: 'auto' | number } | null}
 */
function resolveSmoothOptions(raw) {
	if (raw === undefined || raw === null || raw === false) return null;
	if (raw === true) return { delayMs: 'auto', extrapolateMs: 250, snapGapMs: 500, snapSpeedPerSec: 'auto' };
	if (typeof raw !== 'object') {
		throw new Error('cursor: smooth must be true or an options object, got ' + describeKind(raw));
	}
	const delayMs = raw.interpolationMs === undefined ? 'auto' : raw.interpolationMs;
	if (delayMs !== 'auto' && !(typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0)) {
		throw new Error('cursor: smooth.interpolationMs must be \'auto\' or a non-negative number');
	}
	const extrapolateMs = raw.extrapolateMs === undefined ? 250 : raw.extrapolateMs;
	if (!(typeof extrapolateMs === 'number' && Number.isFinite(extrapolateMs) && extrapolateMs >= 0)) {
		throw new Error('cursor: smooth.extrapolateMs must be a non-negative number');
	}
	const snapGapMs = raw.snapGapMs === undefined ? 500 : raw.snapGapMs;
	if (!(typeof snapGapMs === 'number' && Number.isFinite(snapGapMs) && snapGapMs > 0)) {
		throw new Error('cursor: smooth.snapGapMs must be a positive number');
	}
	const snapSpeedPerSec = raw.snapSpeedPerSec === undefined ? 'auto' : raw.snapSpeedPerSec;
	if (
		snapSpeedPerSec !== 'auto' &&
		!(typeof snapSpeedPerSec === 'number' && Number.isFinite(snapSpeedPerSec) && snapSpeedPerSec >= 0)
	) {
		throw new Error("cursor: smooth.snapSpeedPerSec must be 'auto' or a non-negative number");
	}
	return { delayMs, extrapolateMs, snapGapMs, snapSpeedPerSec };
}

/*
 * Canvas rendering.
 *
 * `cursor(topic, { canvas })` hands the entire ingest-decode-merge-paint
 * pipeline to a dedicated worker that owns its own WebSocket and an
 * `OffscreenCanvas` transferred from the element, so the main thread reads
 * nothing from the cursor stream. Without browser worker support, a reusable
 * WebSocket URL or a worker script that starts, automatic mode paints on the
 * main thread using the connection's cursor store and the same renderer backends.
 *
 * A canvas can give its surface away only once, and a script can still fail to
 * load after `new Worker()` returned. The surface therefore stays with the
 * canvas until the worker's first message, and a worker that is unmounted
 * before that ends at once.
 *
 * One worker serves one canvas element for the element's whole lifetime:
 * `transferControlToOffscreen()` is once-per-element, so unmounting pauses
 * the worker (socket closed, loops stopped, state cleared) instead of
 * terminating it, and a remount - same or different topic - re-inits it on
 * the kept surface. A `FinalizationRegistry` ends the worker when the canvas
 * element itself is garbage collected. A running worker keeps its handlers
 * alive, so while nothing is mounted it must have none: any of them would
 * reach the canvas, and the canvas could never be collected.
 */

/** Per-canvas worker host. @type {WeakMap<any, any> | null} */
const canvasHosts = /* @__PURE__ */ (() => typeof WeakMap !== 'undefined' ? new WeakMap() : null)();

/** Terminates a host's worker once its canvas element is unreachable. */
const workerReaper = /* @__PURE__ */ (() => typeof FinalizationRegistry !== 'undefined'
	? new FinalizationRegistry((worker) => { try { worker.terminate(); } catch { /* already gone */ } })
	: null)();

let startWarned = false;

/**
 * Pack a display-config color into 0xRRGGBBAA. Accepts a packed 32-bit
 * integer or a hex string ('#rgb', '#rrggbb', '#rrggbbaa'); anything else
 * returns null and the deterministic default palette applies. Hex-only on
 * purpose: resolving arbitrary CSS color names would need a DOM round-trip
 * the worker path cannot afford, and hex covers the data-driven case
 * (a team color stored on the user object) completely.
 * @param {any} v
 * @returns {number | null}
 */
function packColor(v) {
	if (typeof v === 'number' && Number.isFinite(v)) return v >>> 0;
	if (typeof v !== 'string') return null;
	let s = v.trim();
	if (s.startsWith('#')) s = s.slice(1);
	if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
	if (s.length === 6) s += 'ff';
	if (s.length !== 8 || !/^[0-9a-fA-F]{8}$/.test(s)) return null;
	return parseInt(s, 16) >>> 0;
}

/**
 * Resolve the app's display-config callbacks against a roster, with the
 * callbacks contained: a throwing `colorOf`/`hide` skips that user and
 * keeps the pipeline alive (an app bug must degrade colors, not cursors).
 * @param {Map<string, any>} roster key -> user
 * @param {{ colorOf?: (user: any) => any, hide?: (user: any) => boolean }} cfg
 * @returns {{ colors: Array<[string, number]>, hidden: string[] }}
 */
function resolveDisplayConfig(roster, cfg) {
	const colors = [];
	const hidden = [];
	for (const [key, user] of roster) {
		if (cfg.colorOf) {
			try {
				const packed = packColor(cfg.colorOf(user));
				if (packed !== null) colors.push([key, packed]);
			} catch { /* contained: default palette applies */ }
		}
		if (cfg.hide) {
			try {
				if (cfg.hide(user) === true) hidden.push(key);
			} catch { /* contained: stays visible */ }
		}
	}
	return { colors, hidden };
}

/**
 * The canvas-mode entry behind `cursor(topic, { canvas })`.
 * @param {string} topic
 * @param {any} options
 */
function cursorOnCanvas(topic, options) {
	const canvas = options.canvas;
	const rendering = options.rendering === undefined ? 'auto' : options.rendering;
	if (rendering !== 'auto' && rendering !== 'main' && rendering !== 'worker') {
		throw new Error('cursor: unknown rendering mode - got ' + describeKind(rendering));
	}
	const gpu = options.gpu === undefined ? 'auto' : options.gpu;
	if (gpu !== 'auto' && gpu !== 'canvas2d' && gpu !== 'webgl2' && gpu !== 'webgpu') {
		// Fail here on the main thread; deferring to the worker's first frame
		// would surface as an opaque worker error event.
		throw new Error('cursor: unknown gpu mode - got ' + describeKind(gpu));
	}
	const gpuThreshold = options.gpuThreshold === undefined ? 500 : options.gpuThreshold;
	const hideSelf = options.hideSelf === undefined ? false : options.hideSelf;
	if (typeof hideSelf !== 'boolean') {
		// Fail on the main thread like the gpu mode; deferring to the worker
		// would surface as an opaque worker error.
		throw new Error('cursor: hideSelf must be a boolean, got ' + describeKind(options.hideSelf));
	}
	const maxAge = typeof options.maxAge === 'number' ? options.maxAge : 0;
	const feedRate = options.mainThreadFeed === true ? 10
		: (options.mainThreadFeed && typeof options.mainThreadFeed.rate === 'number' ? options.mainThreadFeed.rate : 0);
	// Resolved smoothing knobs, or null when off. Validated here on the main
	// thread like the gpu mode; the resolved plain object rides the worker
	// init message and feeds the fallback's interpolator identically, so the
	// worker/fallback split paints the same motion for the same frames.
	const smooth = resolveSmoothOptions(options.smooth);

	// SSR: an inert handle so `$effect(() => cursor(t, { canvas }).mount())`
	// is safe in universal components (effects only run in the browser, but
	// a stray server call must not throw).
	if (typeof window === 'undefined' || !canvasHosts) {
		const inert = writable(new Map());
		const inertSelf = writable(null);
		return {
			mount: () => () => {},
			viewport: () => {},
			configure: () => {},
			destroy: () => {},
			self: null,
			wireMismatch: { subscribe: inertSelf.subscribe },
			...(feedRate > 0 ? { feed: { subscribe: inert.subscribe } } : {}),
			...(rendering === 'main' ? { store: { subscribe: inert.subscribe, self: { subscribe: inertSelf.subscribe } } } : {})
		};
	}

	let host = canvasHosts.get(canvas);
	if (!host) {
		host = { worker: null, off: null, failed: false, mountId: 0, activeTopic: null, activeSink: null, handles: new Map() };
		canvasHosts.set(canvas, host);
	}
	const cached = host.handles.get(topic);
	if (cached) {
		if (options.viewport) cached.viewport(options.viewport);
		return cached;
	}

	// - per-handle state -
	let refCount = 0;
	let everMounted = false;
	let viewportSource = options.viewport ?? null;
	const cfg = { colorOf: null, hide: null };
	// This connection's own roster key on the topic. Seeded from any capture
	// another consumer (or an earlier move()) already holds, tracked live
	// while mounted, retained across unmounts. Always sourced from the MAIN
	// connection - the render worker's own socket has a different key and is
	// never consulted.
	/** @type {string | null} */
	let selfKey = selfChannels.get(topic)?.key ?? null;
	/** @type {(() => void) | null} */
	let selfUnsub = null;
	/** @type {Map<string, any>} latest roster (worker mode: pushed; fallback: derived) */
	let roster = new Map();
	const feedStore = feedRate > 0 ? writable(new Map()) : null;
	const wireMismatch = writable(null);

	// Worker-mode internals.
	let initSent = false;
	let statusUnsub = null;
	let workerAckUnsub = null;
	let endPump = null;
	let pumpSig = '';

	// Fallback internals.
	let fallback = null;

	// Motion preference is a live browser setting, not a construction-time
	// hint. The renderer keeps ingesting the latest cursor state while reduced
	// motion is active, but paints only discrete wire changes and never plays
	// interpolated frames between them. This also makes a preference change
	// take effect without replacing the canvas handle.
	let reducedMotion = false;
	let motionQuery = null;
	let motionQueryListener = null;

	function applyMotionPreference(reduced) {
		const next = reduced === true;
		if (next === reducedMotion) return;
		reducedMotion = next;
		post({ type: 'motion', reduced: reducedMotion });
		if (fallback) {
			fallback.resetSmoother();
			fallback.reducedMotion = reducedMotion;
			fallback.dirty = true;
		}
	}

	function watchMotionPreference() {
		if (motionQuery !== null || typeof window.matchMedia !== 'function') return;
		try {
			motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
			applyMotionPreference(motionQuery.matches === true);
			motionQueryListener = (event) => applyMotionPreference(event.matches === true);
			if (typeof motionQuery.addEventListener === 'function') {
				motionQuery.addEventListener('change', motionQueryListener);
			} else if (typeof motionQuery.addListener === 'function') {
				motionQuery.addListener(motionQueryListener);
			}
		} catch {
			motionQuery = null;
			motionQueryListener = null;
		}
	}

	function unwatchMotionPreference() {
		if (motionQuery && motionQueryListener) {
			if (typeof motionQuery.removeEventListener === 'function') {
				motionQuery.removeEventListener('change', motionQueryListener);
			} else if (typeof motionQuery.removeListener === 'function') {
				motionQuery.removeListener(motionQueryListener);
			}
		}
		motionQuery = null;
		motionQueryListener = null;
	}

	/** Tell the worker, if it renders this mount. A worker that already failed is no error. */
	function post(msg) {
		if (!host.worker || !initSent) return false;
		try { host.worker.postMessage(msg); } catch { /* worker already failed */ }
		return true;
	}

	/** Terminate the worker of this canvas. */
	function endWorker() {
		const worker = host.worker;
		host.worker = null;
		worker.onmessage = worker.onerror = null;
		worker.terminate();
		workerReaper?.unregister(worker);
	}

	function pushConfig() {
		if (!cfg.colorOf && !cfg.hide && !hideSelf) return;
		const resolved = resolveDisplayConfig(roster, cfg);
		// The self filter key always crosses from here, never from the
		// worker's own socket: the worker's second connection has its own
		// roster key, distinct from the main connection that sends the
		// user's moves.
		post({ type: 'config', ...resolved, selfKey: hideSelf ? selfKey : null });
		if (fallback) {
			fallback.colors = new Map(resolved.colors);
			fallback.hidden = new Set(resolved.hidden);
			fallback.dirty = true;
		}
	}

	/**
	 * Track the topic's self identity while mounted. The key can land after
	 * mount (the first move triggers it): when it does, the worker gets a
	 * fresh config push carrying the filter key and the fallback repaints.
	 */
	function watchSelf() {
		if (selfUnsub) return;
		selfUnsub = selfReadable(topic).subscribe((key) => {
			if (key === selfKey) return;
			selfKey = key;
			if (hideSelf) {
				pushConfig();
				if (fallback) fallback.dirty = true;
			}
		});
	}

	function unwatchSelf() {
		if (selfUnsub) {
			selfUnsub();
			selfUnsub = null;
		}
	}

	function workerSink(msg) {
		if (msg === null || typeof msg !== 'object') return;
		if (msg.type === 'wire-mismatch' && msg.topic === topic && msg.mountId === host.mountId) {
			const revision = msg.wireMismatch?.serverRevision ?? msg.serverRevision ?? null;
			wireMismatch.set(msg.wireMismatch);
			if (host.activeSink === workerSink && msg.mountId === host.mountId) followWireRevision(revision);
			return;
		}
		if (msg.type === 'roster' && Array.isArray(msg.users)) {
			roster = new Map(msg.users);
			pushConfig();
			return;
		}
		if (msg.type === 'feed' && feedStore && Array.isArray(msg.keys)) {
			const map = new Map();
			const { keys, positions, colors } = msg;
			// Shape guard: the buffers must cover every key or the join would
			// fabricate undefined coordinates.
			if (!positions || !colors || typeof positions.length !== 'number' || typeof colors.length !== 'number') return;
			if (positions.length < keys.length * 2 || colors.length < keys.length) return;
			for (let i = 0; i < keys.length; i++) {
				map.set(keys[i], {
					user: roster.get(keys[i]),
					data: { x: positions[i * 2], y: positions[i * 2 + 1] },
					colorRGBA: colors[i]
				});
			}
			feedStore.set(map);
		}
	}

	const workerUrlRequired = 'cursor: rendering "worker" requires a reusable WebSocket URL and a non-managed topic. Use rendering "auto" or "main".';

	const surfaceGone = 'cursor: this canvas cannot start a render worker - its drawing surface was already transferred or claimed';

	/** @param {(error?: Error) => void} abandon ends the mount, without an error it goes on on the main thread */
	function sendInit(abandon) {
		if (initSent) return;
		const connection = clientConnection.get();
		const url = connection._url();
		if (url === null) throw new Error(workerUrlRequired);
		if (!host.worker) {
			const failed = (cause) => {
				if (rendering === 'worker') return abandon(new Error('cursor: the render worker could not start - its script must be on the origin of the page and allowed by worker-src', { cause }));
				host.failed = true;
				if (!startWarned) {
					startWarned = true;
					console.warn('[svelte-adapter-uws] The cursor worker could not start from ' + new URL(import.meta.url).origin +
						'; drawing on the main thread. Use rendering "main" to skip it.', cause);
				}
				abandon();
			};
			try {
				host.worker = new Worker(new URL('./cursor-worker.js', import.meta.url), { type: 'module' });
			} catch (error) {
				return failed(error);
			}
			host.worker.onerror = failed;
			workerReaper?.register(canvas, host.worker, host.worker);
		}
		const worker = host.worker;
		host.activeSink = workerSink;
		worker.onmessage = ({ data }) => {
			if (data?.type !== 'ready') return host.activeSink?.(data);
			worker.onerror = null;
			try {
				host.off = canvas.transferControlToOffscreen();
			} catch (cause) {
				return abandon(new Error(surfaceGone + ' (' + cause?.message + ')', { cause }));
			}
			worker.postMessage({ type: 'canvas', canvas: host.off }, [host.off]);
		};
		const init = {
			type: 'init',
			mountId: host.mountId,
			topic,
			url,
			subscribeBase: connection._hasWireTopic?.(topic) === true && !managedTopics.has(topic),
			gpu,
			gpuThreshold,
			devicePixelRatio: window.devicePixelRatio || 1,
			maxAge,
			feedRate,
			smooth,
			reducedMotion,
			hideSelf
		};
		worker.postMessage(init);
		initSent = true;
		pushConfig();
		startPump();
	}

	function startPump() {
		endPump ??= watchViewport(() => viewportSource ?? canvas, (rect) => {
			if (!host.worker || !initSent) return;
			const dpr = window.devicePixelRatio || 1;
			const sig = rect.x + ',' + rect.y + ',' + rect.w + ',' + rect.h + ',' + rect.zoom + ',' + dpr;
			if (sig === pumpSig) return;
			pumpSig = sig;
			// dpr rides along so a monitor move / browser zoom rescales
			// the worker's renderer, not just this signature.
			post({ type: 'viewport', rect, dpr });
		});
	}

	function stopPump() {
		endPump?.();
		endPump = null;
		pumpSig = '';
	}

	let pageHidden = false;
	let pendingPageShow = false;
	let lastMainStatus = '';
	/** @type {(() => void) | null} */
	let pageLifecycleCleanup = null;

	function stopWorkerMount() {
		stopPump();
		if (pageLifecycleCleanup) { pageLifecycleCleanup(); pageLifecycleCleanup = null; }
		pageHidden = false;
		pendingPageShow = false;
		unwatchMotionPreference();
		unwatchSelf();
		if (statusUnsub) { statusUnsub(); statusUnsub = null; }
		workerAckUnsub?.();
		workerAckUnsub = null;
		if (host.worker) {
			if (host.off) {
				post({ type: 'pause' });
				host.worker.onmessage = null;
			} else endWorker();
		}
		initSent = false;
		host.activeTopic = null;
		host.activeSink = null;
		wireMismatch.set(null);
		releaseMovedTopic(topic);
	}

	function mountWorker() {
		// A reused worker may still have queued notices for this same topic.
		host.mountId++;
		host.activeTopic = topic;
		host.activeSink = workerSink;
		pageHidden = false;
		pendingPageShow = false;
		const onPageHide = () => {
			if (pageHidden) return;
			pageHidden = true;
			pendingPageShow = false;
			stopPump();
			post({ type: 'pagehide' });
		};
		let subscribing = true;
		let outcome = null;
		let stopFallback = null;
		const abandon = (error) => {
			outcome = { error };
			// The subscription below still runs; it deals with the outcome.
			if (subscribing) return;
			stopWorkerMount();
			if (!error) {
				watchMotionPreference();
				watchSelf();
				stopFallback = mountFallback();
				return;
			}
			refCount = 0;
			activeTeardown = null;
			microtask(() => { throw error; });
		};
		const activateWorkerOnOpen = () => {
			try {
				if (pendingPageShow) {
					pendingPageShow = false;
					if (post({ type: 'pageshow' })) {
						startPump();
						return;
					}
				}
				sendInit(abandon);
				if (!initSent) return;
				workerAckUnsub?.();
				const connection = clientConnection.get();
				workerAckUnsub = connection._onSubscribeAck?.((ack) => {
					if (ack.type === 'subscribed' && ack.topic === topic && connection._hasWireTopic?.(topic) && !managedTopics.has(topic)) {
						host.worker?.postMessage({ type: 'subscribe-base' });
					}
				}) ?? null;
			} catch (error) {
				abandon(error);
			}
		};
		const onPageRestore = () => {
			if (!pageHidden) return;
			pageHidden = false;
			if (lastMainStatus === 'open') {
				if (post({ type: 'pageshow' })) startPump();
				else activateWorkerOnOpen();
			} else {
				pendingPageShow = true;
			}
		};
		const onVisibilityChange = () => {
			if (!document.hidden) onPageRestore();
		};
		const listeners = [
			[window, 'pagehide', onPageHide],
			[window, 'pageshow', onPageRestore]
		];
		if (typeof document !== 'undefined') listeners.push(
			[document, 'visibilitychange', onVisibilityChange],
			[document, 'freeze', onPageHide],
			[document, 'resume', onPageRestore]
		);
		for (const [target, name, listener] of listeners) target.addEventListener?.(name, listener);
		pageLifecycleCleanup = () => {
			for (const [target, name, listener] of listeners) target.removeEventListener?.(name, listener);
		};

		// Init waits for the main connection's first 'open': by then the auth
		// preflight has run (cookies are minted) and the endpoint is proven
		// reachable, so the worker socket can dial the same URL cold.
		statusUnsub = status.subscribe((s) => {
			lastMainStatus = s;
			if (s !== 'open' || pageHidden) return;
			activateWorkerOnOpen();
		});
		subscribing = false;
		if (outcome?.error) {
			stopWorkerMount();
			refCount = 0;
			throw outcome.error;
		}
		if (outcome) abandon();
		return function teardown() {
			if (stopFallback) return stopFallback();
			if (--refCount > 0) return;
			stopWorkerMount();
		};
	}

	function mainStore() {
		const storeOpts = {};
		if (maxAge > 0) storeOpts.maxAge = maxAge;
		if (viewportSource) storeOpts.viewport = viewportSource;
		return cursorStore(topic, storeOpts);
	}

	function mountFallback() {
		const source = handle.store || mainStore();
		const bufferedEvents = [];
		const fb = {
			merged: new Map(),
			dirty: true,
			rectSig: '',
			colors: new Map(),
			hidden: new Set(),
			renderer: null,
			lastCount: 0,
			feedTimer: null,
			smoother: null,
			reducedMotion,
			resetSmoother() {
				bufferedEvents.length = 0;
				fb.smoother?.reset();
			}
		};
		fallback = fb;

		// Subscribe before loading the renderer so the store merges all updates
		// immediately. Preserve a bounded tail of raw samples and their arrival
		// times for smoothing, which cannot recover timing from the merged Map.
		let tapUnsub = null;
		let reconnectUnsub = null;
		if (smooth) {
			advertiseTimeCap();
			tapUnsub = on(TOPIC_PREFIX + topic).subscribe((event) => {
				if (!event) return;
				const receivedAt = monotonicNow();
				if (fb.smoother) {
					fb.smoother.ingest(event, receivedAt);
				} else {
					if (bufferedEvents.length === 64) bufferedEvents.shift();
					bufferedEvents.push({ event, receivedAt });
				}
			});
			reconnectUnsub = status.subscribe((s) => {
				if (s === 'open') fb.resetSmoother();
			});
		}
		const unsub = source.subscribe((map) => {
			fb.merged = map;
			fb.dirty = true;
			// Position-only frames keep the same keys and skip the display callbacks.
			let sameKeys = map.size === roster.size;
			if (sameKeys) {
				for (const key of map.keys()) {
					if (!roster.has(key)) { sameKeys = false; break; }
				}
			}
			if (!sameKeys) {
				roster = new Map();
				for (const [key, entry] of map) roster.set(key, entry.user);
				pushConfig();
			}
		});

		let stopRenderer = null;
		import('./canvas-fallback.js').then(({ startCanvasFallback }) => {
			if (fallback !== fb) return;
			stopRenderer = startCanvasFallback(fb, {
				canvas, gpu, gpuThreshold, smooth, hideSelf, feedStore, feedRate,
				readViewport: () => viewportSource,
				readSelf: () => selfKey
			}, bufferedEvents);
			bufferedEvents.length = 0;
		}).catch((error) => {
			if (fallback !== fb) return;
			refCount = 1;
			activeTeardown?.();
			activeTeardown = null;
			console.warn('[svelte-adapter-uws] Could not start main-thread cursor rendering', error);
		});

		return function teardown() {
			if (--refCount > 0) return;
			fallback = null;
			activeTeardown = null;
			unwatchMotionPreference();
			unwatchSelf();
			unsub();
			tapUnsub?.();
			reconnectUnsub?.();
			bufferedEvents.length = 0;
			stopRenderer?.();
		};
	}

	/** @type {(() => void) | null} active teardown while mounted */
	let activeTeardown = null;
	let handleDestroyed = false;

	/** Per-caller idempotent wrapper: a teardown invoked twice (a defensive
	 * caller, an effect framework bug) must decrement the refCount exactly
	 * once or a sibling mount's pipeline would be torn down under it. */
	function teardownOnce() {
		const teardown = activeTeardown;
		let torn = false;
		return () => {
			if (torn) return;
			torn = true;
			if (activeTeardown === teardown) teardown?.();
		};
	}

	const handle = {
		wireMismatch: { subscribe: wireMismatch.subscribe },
		/**
		 * Start rendering. Returns a teardown function, so the natural Svelte
		 * binding is `$effect(() => cursor(topic, { canvas }).mount())`.
		 * Unmounting pauses the pipeline; the same canvas can mount again.
		 */
		mount() {
			if (handleDestroyed) {
				throw new Error('cursor: this handle was destroyed; its canvas surface is gone - bind a fresh <canvas> element and call cursor() again');
			}
			everMounted = true;
			if (refCount > 0) {
				refCount++;
				return teardownOnce();
			}
			if (host.off && !host.worker) throw new Error(surfaceGone);
			const workerViable =
				typeof Worker !== 'undefined' &&
				typeof OffscreenCanvas !== 'undefined' &&
				typeof canvas.transferControlToOffscreen === 'function';
			if (rendering === 'worker' && !workerViable) {
				throw new Error('cursor: rendering "worker" requires Worker, OffscreenCanvas and transferControlToOffscreen; this browser lacks them - use rendering "auto" to fall back to main-thread rendering');
			}
			if (host.activeTopic !== null && host.activeTopic !== topic) {
				throw new Error('cursor: canvas is already rendering topic ' + JSON.stringify(host.activeTopic) + '; one canvas renders one topic at a time');
			}
			const useWorker = workerViable && rendering !== 'main' && (rendering === 'worker' || !host.failed) && !managedTopics.has(topic) && clientConnection.get()._url() !== null;
			if (!useWorker && (rendering === 'worker' || host.off !== null)) {
				throw new Error(rendering === 'worker' ? workerUrlRequired
					: 'cursor: use a fresh canvas to switch from worker to main-thread rendering');
			}
			refCount = 1;
			watchMotionPreference();
			activeTeardown = useWorker ? mountWorker() : mountFallback();
			if (handleDestroyed) {
				refCount = 1;
				activeTeardown?.();
				activeTeardown = null;
				return () => {};
			}
			watchSelf();
			return teardownOnce();
		},

		/**
		 * This connection's own roster key on the topic, or `null` until the
		 * server has assigned one (the first `move()` on the topic triggers
		 * it; a plain store's snapshot also carries it). Tracked while
		 * mounted; the last known key is retained across unmounts.
		 */
		get self() {
			return selfKey;
		},

		/**
		 * Push a viewport manually. Accepts the same sources as the
		 * `viewport` option (element, explicit rect, or getter); the value
		 * becomes the tracked source, so an explicit rect is re-sent only
		 * when replaced by the next call.
		 */
		viewport(source) {
			viewportSource = source;
			pumpSig = '';
			if (fallback) fallback.rectSig = '';
		},

		/**
		 * Display config. Functions run on the main thread against the
		 * roster; only the resolved per-key results cross to the worker. The
		 * callbacks deliberately receive the user object, never the
		 * connection key of another viewer's session.
		 */
		configure(config) {
			cfg.colorOf = config && typeof config.colorOf === 'function' ? config.colorOf : null;
			cfg.hide = config && typeof config.hide === 'function' ? config.hide : null;
			pushConfig();
		},

		/**
		 * Terminal teardown: stops the pipeline AND disposes the worker. The
		 * canvas element cannot host cursors afterwards (its surface was
		 * transferred once and the worker that owned it is gone); normal
		 * component lifecycles should rely on the mount() teardown instead.
		 */
		destroy() {
			handleDestroyed = true;
			if (activeTeardown) { refCount = 1; activeTeardown(); activeTeardown = null; }
			if (host.worker) {
				host.worker.postMessage({ type: 'destroy' });
				endWorker();
				host.activeSink = null;
				host.activeTopic = null;
			}
			host.handles.delete(topic);
		}
	};

	if (feedStore) handle.feed = { subscribe: feedStore.subscribe };
	if (rendering === 'main') handle.store = mainStore();

	host.handles.set(topic, handle);

	// Mirror the store path's cache hygiene: a handle nobody mounted by the
	// next microtask is forgotten.
	microtask(() => {
		if (!everMounted && refCount === 0) host.handles.delete(topic);
	});

	return handle;
}
