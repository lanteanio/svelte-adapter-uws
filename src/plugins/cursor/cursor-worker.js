/**
 * Dedicated render worker for the cursor plugin.
 *
 * Owns a second WebSocket for one cursor stream, decodes the
 * frames off the main thread, and paints into an `OffscreenCanvas` the main
 * thread transferred at mount. The main thread reads NOTHING from the cursor
 * stream while this worker runs; the only traffic back is the low-rate
 * roster (user metadata, so display config can resolve) and the optional
 * thinned position feed.
 *
 * The socket here is a deliberately minimal protocol client, not a port of
 * client.js:
 *
 *   - A welcome naming another wire revision, or none, ends this socket. The
 *     worker reports the mismatch to the page that owns it.
 *   - `hello` advertises cursor codecs and liveness. Without 'batch'
 *     the server never sends batch envelopes here, and without 'lease' flow
 *     control never activates - this socket's egress is a throttled viewport
 *     rect, nothing worth windowing - so neither demux arm exists.
 *   - When the app tracks a wire base subscription, the worker requests its
 *     own membership and waits for its acknowledgement on this socket.
 *     For an observer-only topic it requests the snapshot directly. The
 *     snapshot installs the cursor tap and returns the catalog in either case.
 *   - No resume/session state: cursors are ephemeral presence. A reconnect
 *     re-requests the snapshot and rebuilds state from scratch.
 *   - The main connection and the worker share close-code handling and
 *     drain windows. Quiet sockets use negotiated liveness probes, with
 *     a 150s inactivity timeout when the server does not confirm support.
 *   - Per-connection wire state (topic-id map, short-id decode dictionary)
 *     resets on every (re)connect, in lock-step with the server's fresh
 *     encoder dictionary.
 *
 * Identifies itself at upgrade with the cursor lane subprotocol so a
 * deployment running the admission gate's cursor lane can route and shed it
 * independently of main connections.
 *
 * Lifecycle: `transferControlToOffscreen()` can run exactly once per canvas
 * element, so this worker outlives any single mount. It posts `ready` once
 * this module has run, and the main thread answers with the canvas: before
 * that a script that fails to load would take the canvas with it. `init`
 * starts (or restarts, possibly on a different topic) the socket and loops,
 * also while the canvas is still on its way; `pause` stops everything and clears
 * cursor state but keeps the canvas and renderer so a later `init` resumes
 * on the same surface; `destroy` is terminal and precedes terminate().
 *
 * The render loop applies the same visibility rule as the main-thread
 * store's merge. A position becomes visible once catalog, join or roster
 * supplies its user metadata, so worker and fallback paint identical sets
 * for the same frame sequence.
 *
 * In a real worker this module attaches itself to the global scope on
 * import. Tests import {@link attachCursorWorker} and drive a fake scope
 * directly - no Worker global required.
 *
 * @module svelte-adapter-uws/plugins/cursor/cursor-worker
 */

import { now, monotonicNow, setTimer, clearTimer, setIntervalTimer, clearIntervalTimer, randomFloat, nextReconnectDelay, dispersedReconnectDelay, classifyCloseCode, drainAdvisory } from '../../client-runtime.js';
import { parseBinaryFrame } from '../../runtime/wire.js';
import { parseWireWelcome, WIRE_REVISION } from '../../runtime/utils/wire-revision.js';
import { decodeCursor, CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT, CURSOR_CAPABILITY_TIME, CURSOR_CAPABILITY_STREAM, CursorDecodeDict } from './codec.js';
import { ROSTER_INTERVAL } from './roster.js';
import { applyEvent, sweepExpired, sweepRoster } from './decode.js';
import { createSmoother, SAMPLE_EMPTY } from '../smooth/interpolate.js';
import { selectRenderer, hashColor } from './render/index.js';

/**
 * Subprotocol token marking this socket for the cursor admission lane. Must
 * byte-match the token the server's upgrade gate discriminates on
 * (`CURSOR_LANE_SUBPROTOCOL` in the adapter's admission module); the server
 * echoes it during the upgrade, so a mismatch would hard-fail the handshake
 * in every browser.
 */
export const CURSOR_SUBPROTOCOL = 'svelte-realtime-cursor';

const TOPIC_PREFIX = '__cursor:';
const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_MS = 300000;
const PROBE_TIMEOUT_MS = 15000;
const HANDSHAKE_TIMEOUT_MS = 15000;
const WELCOME_GRACE_MS = 1000;
const SERVER_TIMEOUT_MS = 150000;
const VIEWPORT_WIRE_MIN_INTERVAL_MS = 100;
const MAX_FRAME_BYTES = 1048576;

// requestAnimationFrame resolved at call time (worker scopes expose it when
// an OffscreenCanvas is in play; a test harness substitutes it; otherwise a
// 16ms timer approximates the cadence through the runtime seam).
function scheduleFrame(cb) {
	if (typeof requestAnimationFrame !== 'undefined') return requestAnimationFrame(cb);
	return setTimer(cb, 16);
}
function cancelFrame(handle) {
	if (handle == null) return;
	if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(handle);
	else clearTimer(handle);
}

/**
 * Wire the cursor worker onto a worker-like scope. Returns the controller so
 * a test can drive messages and inspect state without a real Worker.
 *
 * @param {{ postMessage: (msg: any, transfer?: any[]) => void, onmessage: ((ev: { data: any }) => void) | null }} scope
 */
export function attachCursorWorker(scope) {
	/** @type {import('./decode.js').CursorState} */
	const state = { positionMap: new Map(), userMap: new Map(), timestamps: new Map(), rosterSeen: new Map() };

	/** @type {'idle' | 'running' | 'paused' | 'destroyed'} */
	let phase = 'idle';
	let topic = '';
	let mountId = 0;
	let cursorTopic = '';
	let url = '';
	let subscribeBase = false;
	let awaitingBase = false;
	let canvas = null;
	let renderOpts = { gpu: 'auto', gpuThreshold: 500, devicePixelRatio: 1 };
	let maxAge = 0;
	let feedRate = 0;
	/** @type {{ delayMs: 'auto' | number, extrapolateMs: number, snapGapMs: number, snapSpeedPerSec: 'auto' | number } | null} */
	let smoothCfg = null;
	/** @type {ReturnType<typeof createSmoother> | null} */
	let smoother = null;
	// A reduced-motion pipeline still ingests the newest cursor position, but
	// never synthesizes in-between frames. Wire changes remain visible as
	// discrete updates and the render loop returns to its ordinary dirty gate.
	let reducedMotion = false;
	// Monotonic send time of the last snapshot request, pairing the server's
	// time reply into a measurable round trip for the clock estimator.
	let snapshotSentMono = -1;
	// Caller-owned scratch the interpolator samples into - per-frame
	// allocation-free by construction.
	const samplePoint = { x: 0, y: 0 };

	/** @type {any} */
	let renderer = null;
	/** @type {{ x: number, y: number, w: number, h: number, zoom: number } | null} */
	let rect = null;
	let dirty = false;
	let lastVisibleCount = 0;
	let frameHandle = null;

	/** @type {Map<string, number>} app color overrides (key -> packed RGBA) */
	const configColors = new Map();
	/** @type {Set<string>} keys hidden from render AND feed */
	const configHidden = new Set();
	// Exclude the viewer's own cursor from render and feed. Both pieces come
	// from the main thread: the flag rides init, the key rides config
	// messages. This socket's own `you` event is deliberately never adopted -
	// the worker's second connection has its own roster key, distinct from
	// the main connection that sends the user's moves.
	let hideSelf = false;
	/** @type {string | null} */
	let selfKey = null;

	// - socket state -
	/** @type {WebSocket | null} */
	let ws = null;
	let negotiated = false;
	let reportedMismatch = false;
	let attempt = 0;
	let reconnectTimer = null;
	let idleTimer = null;
	let idleMs = SERVER_TIMEOUT_MS;
	let probeDeadline = 0;
	/** @type {ReturnType<typeof drainAdvisory>} */
	let advisory = null;
	let sweepTimer = null;
	let rosterTimer = null;
	let feedTimer = null;
	let lastServerMessage = 0;
	/** @type {Map<number, string>} per-connection topic-id assignments */
	const wireIdMap = new Map();
	/** @type {CursorDecodeDict | null} per-connection short-id dictionary */
	let decodeDict = null;
	// Wire-frame viewport throttle: change-gated AND time-gated.
	let viewportWireSig = '';
	let viewportWireAt = 0;
	let viewportWireTimer = null;

	function markDirty() { dirty = true; }

	function applyDecoded(decoded) {
		if (!decoded) return;
		if (smoother) {
			// The time reply is paired with the snapshot request that provoked
			// it (a measurable round trip); every other event is a one-way
			// ingest that appends ring samples and clock samples.
			smoother.ingest(decoded, monotonicNow(), decoded.event === 'time' && snapshotSentMono >= 0 ? snapshotSentMono : undefined);
		}
		const changed = applyEvent(state, decoded);
		if (changed) markDirty();
		// Forward snapshot catalogs, joins, removals and roster confirmations
		// that restore metadata. The main thread uses that metadata for the
		// optional feed join and display-config callbacks.
		if (decoded.event === 'catalog' || decoded.event === 'join' || decoded.event === 'remove' || (changed && decoded.event === 'roster')) {
			postRoster();
		}
		if (decoded.event === 'catalog') {
			// The server sends `catalog` only after subscribe admission
			// installs the `__cursor:` tap; any earlier `cursor-viewport`
			// frame was dropped, so re-establish the current viewport now.
			if (viewportWireTimer !== null) {
				clearTimer(viewportWireTimer);
				viewportWireTimer = null;
			}
			viewportWireSig = '';
			viewportWireAt = 0;
			sendViewportWire();
		}
	}

	function postRoster() {
		const users = [];
		for (const [key, user] of state.userMap) users.push([key, user]);
		scope.postMessage({ type: 'roster', users });
	}

	function requestSnapshot(socket) {
		snapshotSentMono = monotonicNow();
		socket.send(JSON.stringify({ type: 'cursor-snapshot', topic }));
	}

	function handleWireMessage(raw) {
		lastServerMessage = monotonicNow();
		probeDeadline = 0;
		if (raw instanceof ArrayBuffer) {
			if (raw.byteLength > MAX_FRAME_BYTES) return;
			const parsed = parseBinaryFrame(new Uint8Array(raw));
			if (!parsed) return;
			const name = wireIdMap.get(parsed.topicId);
			if (name !== cursorTopic) return;
			applyDecoded(decodeCursor(parsed.payload, decodeDict, parsed.schemaVersion, parsed.seq));
			return;
		}
		if (typeof raw !== 'string' || raw.length > MAX_FRAME_BYTES) return;
		let msg;
		try { msg = JSON.parse(raw); } catch { return; }
		if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return;
		if (msg.type === 'reconnect') {
			advisory = drainAdvisory(msg) ?? advisory;
			return;
		}
		if (msg.type === 'liveness' || (msg.type === 'hello-ok' && msg.liveness === true)) {
			if (idleMs === SERVER_TIMEOUT_MS) {
				idleMs = 30000 + randomFloat() * 5000;
				clearTimer(idleTimer);
				idleTimer = setTimer(checkIdle, idleMs);
			}
			return;
		}
		if (awaitingBase && msg.topic === topic && msg.ref === 1) {
			if (msg.type === 'subscribed') {
				awaitingBase = false;
				requestSnapshot(ws);
				return;
			}
			if (msg.type === 'subscribe-denied') {
				awaitingBase = false;
				clearCursorState();
				postRoster();
				markDirty();
				return;
			}
		}
		if (msg.topic === cursorTopic && typeof msg.event === 'string') {
			applyDecoded({ event: msg.event, data: msg.data });
			return;
		}
		if (msg.type === 'wire-id' && typeof msg.topic === 'string' && typeof msg.id === 'number') {
			if (typeof msg.cap === 'string' && msg.cap.length > 0 && !msg.cap.startsWith('cursor.protocol:')) {
				wireIdMap.delete(msg.id);
			} else {
				wireIdMap.set(msg.id, msg.topic);
			}
		}
		// Everything else (welcome, subscribed, unknown control frames) is
		// irrelevant to this socket and ignored silently.
	}

	function clearReconnect() {
		if (reconnectTimer !== null) { clearTimer(reconnectTimer); reconnectTimer = null; }
	}

	function clearIdle() {
		if (idleTimer !== null) clearTimer(idleTimer);
		idleTimer = null;
		probeDeadline = 0;
		idleMs = SERVER_TIMEOUT_MS;
	}

	function checkIdle() {
		idleTimer = null;
		if (ws?.readyState !== 1) return;
		const mono = monotonicNow();
		const elapsed = mono - lastServerMessage;
		if (probeDeadline === 0 && elapsed < idleMs) {
			idleTimer = setTimer(checkIdle, Math.ceil(idleMs - elapsed));
			return;
		}
		// A timer delayed by background suspension cannot establish that the
		// peer went silent. Give a fresh probe its own reply window.
		if (idleMs !== SERVER_TIMEOUT_MS && (probeDeadline === 0 || mono > probeDeadline + 5000)) {
			try {
				ws.send('{"type":"liveness"}');
				probeDeadline = mono + PROBE_TIMEOUT_MS;
				idleTimer = setTimer(checkIdle, PROBE_TIMEOUT_MS);
				return;
			} catch { /* recycle below */ }
		}
		// A silent transport might never complete the closing handshake.
		closeSocket();
		scheduleReconnect();
	}

	/** @param {number} [code] */
	function scheduleReconnect(code) {
		if (phase !== 'running' || reconnectTimer !== null) return;
		const cls = classifyCloseCode(code);
		if (cls === 'TERMINAL') {
			stopRuntime();
			phase = 'paused';
			postRoster();
			if (feedRate > 0) postFeed();
			return;
		}
		if (cls === 'THROTTLE') attempt = Math.max(attempt, 5);
		const delay = advisory && monotonicNow() < advisory.deadline
			? dispersedReconnectDelay(advisory.afterMs, advisory.windowMs)
			: nextReconnectDelay(RECONNECT_BASE_MS, RECONNECT_MAX_MS, attempt++);
		reconnectTimer = setTimer(() => { reconnectTimer = null; connect(); }, delay);
	}

	function connect() {
		advisory = null;
		if (phase !== 'running') return;
		// Fresh per-connection wire state, in lock-step with the server's new
		// encoder dictionary and topic-id space. The smoother resets with it:
		// a reconnect may land on a different machine with a different wall
		// clock, so neither the offset estimate nor ring samples on the old
		// axis may survive (the snapshot reply repopulates positions).
		wireIdMap.clear();
		decodeDict = new CursorDecodeDict();
		if (smoother) smoother.reset();
		let sock;
		try {
			sock = new WebSocket(url, [CURSOR_SUBPROTOCOL]);
		} catch {
			scheduleReconnect();
			return;
		}
		ws = sock;
		negotiated = false;
		sock.binaryType = 'arraybuffer';
		idleTimer = setTimer(() => {
			idleTimer = null;
			if (phase !== 'running' || ws !== sock || negotiated) return;
			closeSocket();
			scheduleReconnect();
		}, HANDSHAKE_TIMEOUT_MS);
		const priorAttempt = attempt;
		function refuseWelcome(revision) {
			if (ws !== sock) return;
			// Undo a grace admission if the first frame eventually rejects this socket.
			if (negotiated) attempt = priorAttempt;
			const serverRevision = Number.isSafeInteger(revision) && revision > 0 ? revision : null;
			closeSocket();
			scheduleReconnect();
			clearCursorState();
			postRoster();
			if (feedRate > 0) postFeed();
			markDirty();
			reportedMismatch = true;
			scope.postMessage({ type: 'wire-mismatch', topic, mountId, wireMismatch: { clientRevision: WIRE_REVISION, serverRevision } });
		}
		sock.onopen = () => {
			if (phase !== 'running' || ws !== sock) return;
			clearIdle();
			idleTimer = setTimer(admit, WELCOME_GRACE_MS);
		};
		// The adapter sends welcome first. Anything else comes from a custom
		// server speaking the base JSON protocol. Steady-state decoding needs
		// no revision check.
		sock.onmessage = (ev) => {
			if (ws !== sock) return;
			const welcome = parseWireWelcome(ev.data);
			if (welcome && welcome.wireRevision !== WIRE_REVISION) return refuseWelcome(welcome.wireRevision);
			sock.onmessage = (event) => { if (ws === sock) handleWireMessage(event.data); };
			admit(Boolean(welcome));
			if (!welcome && ws === sock) handleWireMessage(ev.data);
		};
		function admit(matched = false) {
			if (phase !== 'running' || ws !== sock) return;
			// Only a matching welcome can rearm the page's reload guard, even after grace.
			if (reportedMismatch || matched) {
				reportedMismatch = false;
				const serverRevision = matched ? WIRE_REVISION : null;
				scope.postMessage({ type: 'wire-mismatch', topic, mountId, wireMismatch: null, serverRevision });
			}
			if (negotiated) return;
			negotiated = true;
			clearIdle();
			attempt = 0;
			lastServerMessage = monotonicNow();
			idleTimer = setTimer(checkIdle, idleMs);
			// The time and stream capabilities are advertised only when this
			// pipeline smooths: stamped frames cost one extra byte steady-state a
			// non-smoothing canvas would pay for and never read, and the temporal
			// position stream pays off exactly on that high-cadence consumer.
			sock.send(JSON.stringify({
				type: 'hello',
				wireRevision: WIRE_REVISION,
				caps: smoother
					? [CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT, CURSOR_CAPABILITY_TIME, CURSOR_CAPABILITY_STREAM, 'liveness:1']
					: [CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT, 'liveness:1']
			}));
			// This socket needs its own base grant when the app subscribes to
			// the base topic. A public observer can request the snapshot directly.
			awaitingBase = subscribeBase;
			if (awaitingBase) sock.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
			else requestSnapshot(sock);
			// Re-establish the viewport so a reconnecting worker is not culled
			// to a stale slice (or whole-board fanout) until the next pan.
			viewportWireSig = '';
			viewportWireAt = 0;
			sendViewportWire();
		}
		sock.onclose = (ev) => {
			if (ws !== sock) return;
			ws = null;
			clearIdle();
			scheduleReconnect(ev?.code);
		};
		sock.onerror = () => { /* onclose follows and owns recovery */ };
	}

	function closeSocket(code) {
		clearIdle();
		const sock = ws;
		ws = null;
		if (sock) {
			sock.onopen = null;
			sock.onmessage = null;
			sock.onclose = null;
			try {
				if (code !== undefined) sock.close(code);
				else sock.close();
			} catch { /* already closed */ }
		}
	}

	function sendViewportWire() {
		if (!rect || !negotiated || !ws || ws.readyState !== 1) return;
		const sig = rect.x + ',' + rect.y + ',' + rect.w + ',' + rect.h + ',' + rect.zoom;
		if (sig === viewportWireSig) return;
		const wait = viewportWireAt + VIEWPORT_WIRE_MIN_INTERVAL_MS - now();
		if (wait > 0) {
			// Trailing edge: one timer carries the latest rect once the gate opens.
			if (viewportWireTimer === null) {
				viewportWireTimer = setTimer(() => { viewportWireTimer = null; sendViewportWire(); }, wait);
			}
			return;
		}
		viewportWireSig = sig;
		viewportWireAt = now();
		try { ws.send(JSON.stringify({ type: 'cursor-viewport', topic, rect })); } catch { /* socket raced shut; reconnect resends */ }
	}

	// - render loop -

	/** Reused frame-to-frame: object pool + visible list, so the per-frame
	 * cull/transform allocates nothing once the pool is warm. Slots carry the
	 * view-space x/y for the renderer plus the board-space bx/by so the feed
	 * can ship the same coordinates the classic store exposes. */
	const pool = [];
	const visible = [];

	/**
	 * Rebuild the visible slot list from the position map. With `sampled`
	 * true (the smoothing render path) each position is resolved through the
	 * interpolator at the frame's render time; the raw path (`sampled` false:
	 * non-smoothing pipelines, and the feed, which ships wire positions by
	 * contract) reads the merged positions directly. Culling always runs on
	 * the coordinates that will be painted.
	 * @param {boolean} sampled
	 */
	function buildVisible(sampled) {
		visible.length = 0;
		if (!rect) return;
		const renderTime = sampled ? smoother.beginFrame(monotonicNow()) : 0;
		const zoom = rect.zoom || 1;
		// Pad by one dot radius in board units so a cursor sliding off the
		// edge disappears at its rim, not its center.
		const pad = 8 / zoom;
		const minX = rect.x - pad, maxX = rect.x + rect.w + pad;
		const minY = rect.y - pad, maxY = rect.y + rect.h + pad;
		let n = 0;
		for (const [key, data] of state.positionMap) {
			// Same rule as the store merge: no roster entry, not visible yet.
			if (!state.userMap.has(key)) continue;
			if (configHidden.has(key)) continue;
			if (hideSelf && key === selfKey) continue;
			if (data === null || typeof data !== 'object') continue;
			let x = data.x, y = data.y;
			if (typeof x !== 'number' || typeof y !== 'number') continue;
			if (sampled && smoother.sampleInto(key, renderTime, samplePoint) !== SAMPLE_EMPTY) {
				x = samplePoint.x;
				y = samplePoint.y;
			}
			if (x < minX || x > maxX || y < minY || y > maxY) continue;
			let slot = pool[n];
			if (slot === undefined) { slot = { x: 0, y: 0, bx: 0, by: 0, colorRGBA: 0, hidden: false, key: '' }; pool[n] = slot; }
			slot.x = (x - rect.x) * zoom;
			slot.y = (y - rect.y) * zoom;
			slot.bx = x;
			slot.by = y;
			const override = configColors.get(key);
			slot.colorRGBA = override === undefined ? hashColor(key) : override;
			slot.hidden = false;
			slot.key = key;
			visible.push(slot);
			n++;
		}
	}

	function ensureRenderer() {
		if (!canvas || !rect) return null;
		renderer = selectRenderer(canvas, {
			gpu: renderOpts.gpu,
			gpuThreshold: renderOpts.gpuThreshold,
			devicePixelRatio: renderOpts.devicePixelRatio,
			lastCount: lastVisibleCount
		}, renderer);
		return renderer;
	}

	function fitRenderer() {
		ensureRenderer()?.resize(rect.w * rect.zoom, rect.h * rect.zoom, renderOpts.devicePixelRatio);
		markDirty();
	}

	function frame() {
		frameHandle = scheduleFrame(frame);
		// The dirty gate keeps an idle board near-free. Smoothing widens it:
		// while any ring holds un-played motion (buffered samples ahead of the
		// render time, live extrapolation) the loop must keep painting frames
		// no new wire data produced - then the gate closes again once every
		// entity settles.
		const sampleMotion = smoother !== null && !reducedMotion;
		if (!dirty && !(sampleMotion && smoother.motionPending)) return;
		const r = ensureRenderer();
		if (!r) return;
		dirty = false;
		buildVisible(sampleMotion);
		lastVisibleCount = visible.length;
		r.render(visible, visible.length);
	}

	// - feed -

	function postFeed() {
		// The feed ships raw wire positions by contract - smoothing changes
		// pixels, never the data surface - so this build never samples.
		buildVisible(false);
		const n = visible.length;
		const keys = new Array(n);
		const positions = new Float32Array(n * 2);
		const colors = new Uint32Array(n);
		for (let i = 0; i < n; i++) {
			const c = visible[i];
			keys[i] = c.key;
			positions[i * 2] = c.bx;
			positions[i * 2 + 1] = c.by;
			colors[i] = c.colorRGBA;
		}
		scope.postMessage(
			{ type: 'feed', keys, positions, colors },
			[positions.buffer, colors.buffer]
		);
	}

	// - lifecycle -

	function clearCursorState() {
		state.rosterSeen.clear();
		state.positionMap.clear();
		state.userMap.clear();
		state.timestamps.clear();
		smoother?.reset();
	}

	function stopRuntime(closeCode) {
		clearReconnect();
		if (rosterTimer !== null) { clearIntervalTimer(rosterTimer); rosterTimer = null; }
		if (sweepTimer !== null) { clearIntervalTimer(sweepTimer); sweepTimer = null; }
		if (feedTimer !== null) { clearIntervalTimer(feedTimer); feedTimer = null; }
		if (viewportWireTimer !== null) { clearTimer(viewportWireTimer); viewportWireTimer = null; }
		cancelFrame(frameHandle);
		frameHandle = null;
		closeSocket(closeCode);
		attempt = 0;
		viewportWireSig = '';
		viewportWireAt = 0;
		wireIdMap.clear();
		decodeDict = null;
		clearCursorState();
		smoother = null;
		snapshotSentMono = -1;
		lastVisibleCount = 0;
		// Leave the surface blank rather than frozen on the last frame: a
		// paused overlay showing stale cursors reads as a live board.
		if (renderer) {
			visible.length = 0;
			renderer.render(visible, 0);
		}
		dirty = false;
	}

	function startRuntime() {
		phase = 'running';
		smoother = smoothCfg ? createSmoother(smoothCfg) : null;
		connect();
		rosterTimer = setIntervalTimer(() => {
			if (sweepRoster(state)) {
				if (smoother) smoother.compact(state.positionMap);
				markDirty();
				postRoster();
			}
		}, ROSTER_INTERVAL);
		if (maxAge > 0) {
			sweepTimer = setIntervalTimer(() => {
				if (sweepExpired(state, maxAge)) {
					markDirty();
					// Expiry leaves no remove event behind; drop the swept
					// keys' sample history with the same cadence.
					if (smoother) smoother.compact(state.positionMap);
				}
			}, Math.max(maxAge / 2, 1000));
		}
		if (feedRate > 0) {
			feedTimer = setIntervalTimer(postFeed, 1000 / feedRate);
		}
		frameHandle = scheduleFrame(frame);
		markDirty();
	}

	// - control messages from the main thread -

	function handleMessage(msg) {
		if (msg === null || typeof msg !== 'object' || phase === 'destroyed') return;

		if (msg.type === 'init') {
			const nextTopic = String(msg.topic);
			mountId = msg.mountId;
			if (phase === 'running') stopRuntime();
			reportedMismatch = false;
			if (msg.canvas) canvas = msg.canvas;
			if (nextTopic !== topic) {
				// Keys are per-topic; stale display config must not leak onto
				// a new board's key space. The main thread re-resolves config
				// once the new roster lands (the self filter key rides along).
				// The viewport rect is also per-board: keeping it would cull
				// and transform the new topic against the old board's
				// coordinates until the next report, so render nothing until
				// the pump's first rect for this board arrives.
				configColors.clear();
				configHidden.clear();
				selfKey = null;
				rect = null;
			}
			topic = nextTopic;
			cursorTopic = TOPIC_PREFIX + topic;
			url = String(msg.url);
			subscribeBase = msg.subscribeBase === true;
			maxAge = typeof msg.maxAge === 'number' ? msg.maxAge : 0;
			feedRate = typeof msg.feedRate === 'number' && msg.feedRate > 0 ? msg.feedRate : 0;
			// The main thread validates and resolves the smoothing knobs; the
			// worker still defends each field so a malformed init degrades to
			// the tuned defaults instead of a broken interpolator.
			smoothCfg = (msg.smooth && typeof msg.smooth === 'object') ? {
				delayMs: msg.smooth.delayMs === 'auto' || typeof msg.smooth.delayMs === 'number' ? msg.smooth.delayMs : 'auto',
				extrapolateMs: typeof msg.smooth.extrapolateMs === 'number' ? msg.smooth.extrapolateMs : 250,
				snapGapMs: typeof msg.smooth.snapGapMs === 'number' ? msg.smooth.snapGapMs : 500,
				snapSpeedPerSec: typeof msg.smooth.snapSpeedPerSec === 'number' ? msg.smooth.snapSpeedPerSec : 'auto'
			} : null;
			reducedMotion = msg.reducedMotion === true;
			hideSelf = msg.hideSelf === true;
			renderOpts = {
				gpu: msg.gpu === undefined ? 'auto' : msg.gpu,
				gpuThreshold: msg.gpuThreshold === undefined ? 500 : msg.gpuThreshold,
				devicePixelRatio: msg.devicePixelRatio || 1
			};
			startRuntime();
			return;
		}

		if (msg.type === 'subscribe-base' && !subscribeBase) {
			subscribeBase = true;
			if (phase === 'running') {
				stopRuntime();
				postRoster();
				startRuntime();
			}
			return;
		}

		if (msg.type === 'viewport' && msg.rect && typeof msg.rect === 'object') {
			const r = msg.rect;
			if (![r.x, r.y, r.w, r.h].every((v) => typeof v === 'number' && Number.isFinite(v))) return;
			const zoom = r.zoom === undefined ? 1 : r.zoom;
			if (typeof zoom !== 'number' || !(zoom > 0) || r.w <= 0 || r.h <= 0) return;
			rect = { x: r.x, y: r.y, w: r.w, h: r.h, zoom };
			// The viewport message also carries the CURRENT device pixel ratio:
			// a monitor move or browser zoom changes it mid-session, and the
			// renderer must rescale rather than paint at the stale density.
			if (typeof msg.dpr === 'number' && msg.dpr > 0) renderOpts.devicePixelRatio = msg.dpr;
			fitRenderer();
			sendViewportWire();
			return;
		}

		if (msg.type === 'canvas') {
			canvas = msg.canvas;
			fitRenderer();
			return;
		}

		if (msg.type === 'config') {
			if (Array.isArray(msg.colors)) {
				configColors.clear();
				for (const entry of msg.colors) {
					if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number') {
						configColors.set(entry[0], entry[1] >>> 0);
					}
				}
			}
			if (Array.isArray(msg.hidden)) {
				configHidden.clear();
				for (const key of msg.hidden) {
					if (typeof key === 'string') configHidden.add(key);
				}
			}
			// The main connection's roster key for this user. An absent field
			// (an older main thread) leaves the current value alone; an
			// explicit null clears it.
			if (msg.selfKey === null || typeof msg.selfKey === 'string') selfKey = msg.selfKey;
			markDirty();
			return;
		}

		if (msg.type === 'motion') {
			const next = msg.reduced === true;
			if (next === reducedMotion) return;
			reducedMotion = next;
			if (smoother) smoother.reset();
			markDirty();
			return;
		}

		if (msg.type === 'pagehide') {
			// Close the worker WebSocket cleanly for bfcache WITHOUT terminating
			// the worker: transferControlToOffscreen() can only run once per canvas.
			if (phase === 'running') {
				stopRuntime(1000);
				phase = 'pagehidden';
			}
			return;
		}

		if (msg.type === 'pageshow') {
			if (phase === 'pagehidden') {
				attempt = 0;
				startRuntime();
			}
			return;
		}

		if (msg.type === 'pause') {
			if (phase === 'running') stopRuntime();
			phase = 'paused';
			return;
		}

		if (msg.type === 'destroy') {
			if (phase === 'running') stopRuntime();
			phase = 'destroyed';
			if (renderer) { renderer.dispose(); renderer = null; }
			canvas = null;
			rect = null;
		}
	}

	scope.onmessage = (ev) => handleMessage(ev.data);

	// Read-only diagnostic surface on the worker scope, for end-to-end tests
	// and production debugging via the devtools worker console. Numbers and
	// strings only - nothing here can mutate the pipeline.
	try {
		Object.defineProperty(scope, '__cursorWorkerDebug', {
			value: {
				get phase() { return phase; },
				get topic() { return topic; },
				get url() { return url; },
				get wsReadyState() { return ws ? ws.readyState : -1; },
				get reconnectAttempts() { return attempt; },
				get positions() { return state.positionMap.size; },
				get users() { return state.userMap.size; },
				get wireIds() { return wireIdMap.size; },
				get hasRect() { return rect !== null; },
				get lastVisible() { return lastVisibleCount; },
				get smoothing() { return smoother !== null; },
				get reducedMotion() { return reducedMotion; },
				get smoothRings() { return smoother === null ? 0 : smoother.size; },
				get smoothDelayMs() { return smoother === null ? 0 : smoother.delay; },
				get smoothMotionPending() { return smoother !== null && smoother.motionPending; },
				get clockOffsetMs() {
					if (smoother === null) return 0;
					const o = smoother.clock.offset();
					return o === null ? 0 : o;
				}
			},
			configurable: true
		});
	} catch { /* frozen scope: diagnostics unavailable */ }

	// Exposed for tests: drive messages synchronously and inspect internals.
	return {
		handleMessage,
		_state: state,
		_visible: visible,
		get _phase() { return phase; },
		get _wireIds() { return wireIdMap; },
		get _ws() { return ws; },
		get _renderer() { return renderer; },
		get _rect() { return rect; },
		get _smoother() { return smoother; }
	};
}

// Self-attach inside a real dedicated worker; inert under node and on the
// main thread, so tests and bundlers can import this module freely.
if (typeof DedicatedWorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof DedicatedWorkerGlobalScope) {
	attachCursorWorker(self);
	self.postMessage({ type: 'ready' });
}
