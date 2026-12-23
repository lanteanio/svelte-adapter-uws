/**
 * Client-side cursor helper for svelte-adapter-uws.
 *
 * Subscribes to the internal `__cursor:{topic}` channel and maintains
 * a live Map of cursor positions. The server handles throttling and
 * cleanup; this module keeps the client-side state in sync.
 *
 * Wire shape (catalog / positions split):
 *   - `time`     {t}            - server wall clock, first event of every
 *                                  snapshot reply (smoothing clock seed).
 *   - `you`      {key, feed?}   - this connection's own roster key, sent
 *                                  single-target: in every snapshot reply
 *                                  and once before this connection's first
 *                                  join broadcast on the topic. Captured
 *                                  into the per-topic self identity; never
 *                                  merged into the cursor Map. `feed: false`
 *                                  says that no frames will come.
 *   - `catalog`  [{key, user}]  - roster sent on snapshot to a fresh
 *                                  subscriber. Replaces local user map.
 *   - `join`     {key, user}    - new user announced on the topic.
 *   - `roster`   [{key, user}]  - periodic membership confirmation (every 30 s).
 *                                  Adds missing entries and renews confirmed
 *                                  members; unconfirmed entries lapse after 90 s.
 *   - `update`   {key, data}    - single-mover position frame.
 *   - `bulk`     [{key, data}]  - multi-mover coalesced position frame.
 *   - `remove`   {key}          - user gone (catalog + positions cleared).
 *
 * User metadata arrives in `catalog`, `join` and `roster`. Positions
 * arrive in `update` and `bulk`. The public Readable yields
 * `Map<key, {user, data}>` once each position has matching user metadata.
 *
 * When `maxAge` is set, cursor entries that haven't received a position
 * update within that window are automatically removed. This makes
 * clients self-healing when the server fails to broadcast a `remove`
 * event (e.g. mass disconnects overwhelming Redis cleanup). An expired
 * cursor reappears with its user's next position: the sweep removes stale
 * positions independently of the server's membership confirmations.
 *
 * @module svelte-adapter-uws/plugins/cursor/store
 */

export const TOPIC_PREFIX = '__cursor:';
/** What the server subscribes a connection to that moves without the frames. */
const MOVE_PREFIX = TOPIC_PREFIX + '__move:';

import { on, status, registerWireCodec } from '../../client.js';
import { withIngress } from '../../client-ingress.js';
import { clientConnection } from '../../client-connection.js';
import { monotonicNow, setTimer, setIntervalTimer, clearTimer, clearIntervalTimer, microtask } from '../../client-runtime.js';
import { managedTopics } from '../../client-topics.js';
import { clientWritable as writable, subscribeWithCleanup } from '../../client-store.js';
import {
	decodeCursor,
	encodeCursorMove,
	isPlainXY,
	CURSOR_CAPABILITY,
	CURSOR_CAPABILITY_DICT,
	CURSOR_CAPABILITY_TIME,
	CURSOR_CAPABILITY_STREAM,
	CURSOR_MOVE_INGRESS_KIND,
	CURSOR_MOVE_SCHEMA_VERSION,
	CursorDecodeDict
} from './codec.js';
import { ROSTER_INTERVAL } from './roster.js';
import { applyEvent, mergeOutput, sweepExpired, sweepRoster } from './decode.js';
import { isLeaving, keepTap, releaseTap } from '../_shared/tap.js';

// Opt this connection into binary cursor frames: advertise both the full-string
// and the short-id dictionary capabilities in the `hello` frame and route
// inbound `0x03` frames on `__cursor:` topics through the cursor decoder, which
// yields the identical { event, data } the JSON path produced - so the store
// merge logic below is untouched. Advertising both tokens lets a new server send
// the compact dictionary form while an older server still sends the full-string
// form this client also decodes. The decoder dispatches on the frame's
// schemaVersion; the per-connection `state` is the short-id dictionary (id ->
// key), reset on reconnect by the connection. Registered at module load so the
// first `hello` already carries both capabilities. Fully transparent: nothing in
// the cursor() store knows whether a frame was binary or which schema it used.
registerWireCodec(TOPIC_PREFIX, {
	capability: CURSOR_CAPABILITY,
	capabilities: [CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT],
	state: { onAttach: () => new CursorDecodeDict() },
	decode: decodeCursor
});

// The time and stream capabilities are advertised lazily, the first time a
// smoothing pipeline needs server-stamped frames on the MAIN connection (the
// dedicated worker socket manages its own hello): re-registering the codec
// with the extended token list triggers a hello re-send, and the per-prefix
// decoder dictionary survives the swap, so a live connection upgrades without
// a desync. A connection whose server-side cursor codec state was already
// attached keeps its negotiated schema until the next reconnect (the
// attach-once contract); smoothing degrades to the arrival-time axis until
// then. Never advertised by default: stamped frames cost one extra byte
// steady-state, and a client that never smooths would pay it for nothing.
// The stream token rides the same advert: the smoothing consumer is exactly
// the high-cadence one the temporal position stream pays off for.
let timeCapAdvertised = false;
export function advertiseTimeCap() {
	if (timeCapAdvertised) return;
	timeCapAdvertised = true;
	registerWireCodec(TOPIC_PREFIX, {
		capability: CURSOR_CAPABILITY,
		capabilities: [CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT, CURSOR_CAPABILITY_TIME, CURSOR_CAPABILITY_STREAM],
		state: { onAttach: () => new CursorDecodeDict() },
		decode: decodeCursor
	});
}

/** @type {Map<string, ReturnType<typeof cursorStore>>} */
const cursorStores = /* @__PURE__ */ new Map();

/**
 * Per-topic self-identity capture. The server tells each connection which
 * roster key is its own via the single-target `you` event - in every
 * snapshot reply and once before the connection's first join broadcast on
 * the topic. One channel per topic serves every consumer (the plain store's
 * `self` readable, the canvas handle's `self` getter, the `hideSelf` render
 * filter), ref-counted like the topic stores: the event listener detaches
 * when the last consumer releases. {@link move} pins one permanent reference
 * for any topic it ever sends on, so the once-per-connection `you` that the
 * first move triggers is captured even when nothing else is listening yet
 * (the canvas worker path never attaches the main connection to the cursor
 * channel). The render worker's own socket also receives a `you`, naming the
 * WORKER connection's key - that one is deliberately ignored; only the main
 * connection (the one that sends the user's moves) carries the user's
 * identity.
 * @type {Map<string, { key: string | null, store: import('svelte/store').Writable<string | null>, refs: number, unsub: (() => void) | null }>}
 */
export const selfChannels = /* @__PURE__ */ new Map();

const MAX_REMEMBERED_SELF_KEYS = 64;
/** @type {WeakMap<object, Map<string, string>>} */
const rememberedSelfByConn = /* @__PURE__ */ new WeakMap();

function selfCache(create) {
	let conn = null;
	try { conn = clientConnection.get(); } catch { return null; }
	if (!conn?.status?.subscribe) return null;
	let map = rememberedSelfByConn.get(conn);
	if (!map && create) {
		map = new Map();
		rememberedSelfByConn.set(conn, map);
		conn.status.subscribe((s) => { if (s !== 'open' && s !== 'suspended') map.clear(); });
	}
	return map ?? null;
}

/** Start (or share) the `you` capture for a topic. Pair with {@link releaseSelf}. */
function acquireSelf(topic) {
	let ch = selfChannels.get(topic);
	if (!ch) {
		const map = selfCache(false);
		const initial = map?.get(topic) ?? null;
		if (initial !== null) { map.delete(topic); map.set(topic, initial); }
		ch = { key: initial, store: writable(initial), refs: 0, unsub: null, frameless: false, onFrameless: null };
		selfChannels.set(topic, ch);
	}
	if (ch.refs++ === 0) {
		ch.unsub = on(TOPIC_PREFIX + topic).subscribe((event) => {
			if (!event || event.event !== 'you' || event.data == null) return;
			if (event.data.feed === false) {
				ch.frameless = true;
				ch.onFrameless?.();
				ch.onFrameless = null;
			}
			const key = event.data.key;
			if (typeof key !== 'string' || key === ch.key) return;
			ch.key = key;
			const map = selfCache(true);
			if (map) {
				if (map.has(topic)) map.delete(topic);
				else if (map.size >= MAX_REMEMBERED_SELF_KEYS) map.delete(map.keys().next().value);
				map.set(topic, key);
			}
			ch.store.set(key);
		});
	}
	return ch;
}

/** Release one reference on a topic's `you` capture. */
function releaseSelf(topic) {
	const ch = selfChannels.get(topic);
	if (!ch || --ch.refs > 0) return;
	if (ch.unsub) {
		ch.unsub();
		ch.unsub = null;
	}
	selfChannels.delete(topic);
}

/**
 * A readable over a topic's self identity: `null` until the server has
 * assigned this connection a roster key on the topic. Subscribing holds one
 * reference on the capture channel; unsubscribing releases it idempotently.
 * @param {string} topic
 * @returns {import('svelte/store').Readable<string | null>}
 */
export function selfReadable(topic) {
	return {
		subscribe(fn) {
			const ch = acquireSelf(topic);
			const unsub = ch.store.subscribe(fn);
			let done = false;
			return () => {
				if (done) return;
				done = true;
				unsub();
				releaseSelf(topic);
			};
		}
	};
}

/**
 * Get a reactive store of cursor positions on a topic.
 *
 * Returns a readable Svelte store containing a Map of connection keys
 * to `{ user, data }` objects. The Map updates automatically when
 * cursors move, join, or disconnect.
 *
 * @template UserInfo, Data
 * @param {string} topic - Topic to track cursors on
 * @param {{ maxAge?: number }} [options] - Options
 * @returns {import('svelte/store').Readable<Map<string, { user: UserInfo, data: Data }>>}
 *
 * @example
 * ```svelte
 * <script>
 *   import { cursor, move } from 'svelte-adapter-uws/plugins/cursor/store';
 *
 *   const cursors = cursor('canvas');
 *
 *   function onmousemove(e) {
 *     move('canvas', { x: e.clientX, y: e.clientY });
 *   }
 * </script>
 *
 * <div on:mousemove={onmousemove}>
 *   {#each [...$cursors] as [key, { user, data }] (key)}
 *     <div style="left: {data.x}px; top: {data.y}px" class="cursor">
 *       {user.name}
 *     </div>
 *   {/each}
 * </div>
 * ```
 *
 * @example
 * ```svelte
 * <script>
 *   // Self-healing: cursors expire after 30s without a position update.
 *   const cursors = cursor('canvas', { maxAge: 30_000 });
 * </script>
 * ```
 */
export function cursorStore(topic, options) {
	if (options && options.smooth) {
		// The plain store has no render loop to play interpolated motion
		// through - it ships raw wire positions at wire rate by contract.
		throw new Error('cursor: smooth requires { canvas } (render-time interpolation needs a render loop; the plain cursor() store ships raw wire positions)');
	}
	const maxAge = options?.maxAge;
	const cacheKey = maxAge > 0 ? topic + '\0' + maxAge : topic;

	const cached = cursorStores.get(cacheKey);
	if (cached) {
		// A later caller can supply the viewport source the first did not (e.g. a
		// board-owner component mounting after a plain reader). Last writer wins.
		if (options?.viewport) cached._setViewportSource(options.viewport);
		return cached;
	}

	const cursorTopic = TOPIC_PREFIX + topic;

	// decode.js merges catalog, join, roster, update, bulk and remove events,
	// builds the output, and sweeps expired state. This store owns
	// subscription, the writable, and viewport reporting. Keeping the same
	// `state` object across a (re)subscribe cycle (clearing in place rather than
	// reassigning) keeps every closure below pointing at the live Maps.
	/** @type {import('./decode.js').CursorState} */
	const state = { positionMap: new Map(), userMap: new Map(), timestamps: new Map(), rosterSeen: new Map() };
	const output = writable(/** @type {Map<string, any>} */ (new Map()));

	let sourceUnsub = /** @type {(() => void) | null} */ (null);
	let stopAsking = /** @type {(() => any) | null} */ (null);
	/** @type {ReturnType<typeof setIntervalTimer> | null} */
	let sweepTimer = null;
	let rosterTimer = null;
	let refCount = 0;
	let cancelled = false;

	// Optional viewport auto-reporting. When a `viewport` source is given, the
	// store polls it on each animation frame while subscribed and sends
	// `cursor-viewport` when the resolved rect changes or when a snapshot
	// `catalog` lands (after server subscribe admission installs the tap and
	// after reconnects) - so scroll / resize / zoom / late mount / slow
	// subscribe / reconnect are all covered with no per-app wiring and no
	// redundant sends. Plain `cursor(topic)` usage never starts the poll.
	let viewportSource = options?.viewport ?? null;
	/** @type {(() => void) | null} */
	let stopViewportWatch = null;
	let viewportLastSig = '';

	function sendViewportIfChanged(rect) {
		const sig = rect.x + ',' + rect.y + ',' + rect.w + ',' + rect.h + ',' + rect.zoom;
		if (sig === viewportLastSig) return;
		// The poll IS the rAF cadence, so send the frame directly rather
		// than routing through reportViewport's own rAF-coalesce hop.
		// Record the signature only when the open socket accepted the frame;
		// if the socket is still connecting, the next tick or snapshot
		// catalog retries automatically.
		try {
			if (clientConnection.get().send({ type: 'cursor-viewport', topic, rect })) {
				viewportLastSig = sig;
			}
		} catch { /* not connected yet */ }
	}

	function startViewportPoll() {
		if (typeof window === 'undefined' || !viewportSource) return;
		stopViewportWatch ??= watchViewport(() => viewportSource, sendViewportIfChanged);
	}

	function stopViewportPoll() {
		stopViewportWatch?.();
		stopViewportWatch = null;
		viewportLastSig = '';
	}

	function emitOutput() {
		output.set(mergeOutput(state));
	}

	function sweep() {
		if (sweepExpired(state, maxAge)) emitOutput();
	}

	function startListening() {
		cancelled = false;
		keepTap(cursorTopic);
		// Hold the self-identity capture for the whole listening window: the
		// snapshot this store requests below replies with the single-target
		// `you` event, and it must be captured even when nothing has
		// subscribed the `self` readable yet (a late `self` reader would
		// otherwise miss the one reply).
		acquireSelf(topic);
		const source = on(cursorTopic);
		let subscribing = true;
		sourceUnsub = source.subscribe((event) => {
			if (applyEvent(state, event)) emitOutput();
			if (!subscribing && !cancelled && event && event.event === 'catalog') {
				// The server sends `catalog` only after subscribe admission
				// installs the `__cursor:` tap; any viewport frame sent
				// earlier (or before a reconnect) was dropped, so re-send
				// the current viewport now.
				viewportLastSig = '';
				if (viewportSource) {
					const rect = resolveViewportRect(viewportSource);
					if (rect && !cancelled) sendViewportIfChanged(rect);
				} else {
					try {
						const conn = clientConnection.get();
						const remembered = getReportedViewport(conn, topic);
						if (remembered && conn.send({ type: 'cursor-viewport', topic, rect: remembered })) {
							viewportPending.delete(topic);
						}
					} catch { /* not connected yet */ }
				}
			}
		});
		subscribing = false;

		rosterTimer = setIntervalTimer(() => {
			if (sweepRoster(state)) emitOutput();
		}, ROSTER_INTERVAL);
		if (maxAge > 0) {
			sweepTimer = setIntervalTimer(sweep, Math.max(maxAge / 2, 1000));
		}

		// Request a snapshot of existing cursor positions every time the socket
		// opens (initial connect and reconnects). Without this, the store would
		// miss cursors that appeared while the client was offline.
		stopAsking = askOnOpen({ type: 'cursor-snapshot', topic }, () => {
			// Re-establish the viewport after a (re)connect so a reconnecting
			// tab is not culled to an empty slice before its next report.
			viewportLastSig = '';
		});

		startViewportPoll();
	}

	function stopListening() {
		cancelled = true;
		releaseSelf(topic);
		if (sourceUnsub) {
			sourceUnsub();
			sourceUnsub = null;
		}
		const asked = stopAsking?.();
		stopAsking = null;
		if (sweepTimer) {
			clearIntervalTimer(sweepTimer);
			sweepTimer = null;
		}
		clearIntervalTimer(rosterTimer);
		rosterTimer = null;
		stopViewportPoll();
		if (!hasOtherStoreForTopic(topic, cacheKey)) {
			viewportPending.delete(topic);
			try { forgetReportedViewport(clientConnection.get(), topic); } catch { /* not connected */ }
			releaseMovedTopic(topic);
			if (asked) releaseFeed(topic, asked, moveHolds.get(topic)?.self);
		}
		state.rosterSeen.clear();
		state.positionMap.clear();
		state.userMap.clear();
		state.timestamps.clear();
		// Push the cleared state to the output store so a new subscriber does
		// not see ghost cursors from the previous subscription cycle.
		output.set(new Map());
	}

	const store = {
		subscribe(fn) {
			if (refCount++ === 0) startListening();
			return subscribeWithCleanup(output, fn, () => {
				if (--refCount === 0) {
					cursorStores.delete(cacheKey);
					stopListening();
				}
			});
		},
		/**
		 * This connection's own roster key on the topic - `null` until the
		 * server has assigned one (the snapshot reply carries it, so it is
		 * known as soon as the store syncs; the first `move()` on the topic
		 * triggers it for a connection that never snapshots). Compare against
		 * the merged Map's keys to find - or skip - the local user's own
		 * cursor.
		 */
		self: selfReadable(topic),
		/**
		 * @internal Adopt a viewport source supplied by a later `cursor()` call,
		 * starting the poll if the store is already subscribed.
		 */
		_setViewportSource(src) {
			viewportSource = src;
			viewportLastSig = '';
			if (refCount > 0) startViewportPoll();
		}
	};

	cursorStores.set(cacheKey, store);

	// If nothing subscribes before the next microtask, remove the cache entry.
	microtask(() => {
		if (refCount === 0) cursorStores.delete(cacheKey);
	});

	return store;
}

/**
 * What `move()` keeps per topic: its latest data, the turn it moved in and, on a
 * page without a reader of the topic, the connection it asked for it on.
 * @typedef {{ data: any, turn: number, asked: any }} MovedTopic
 */

/**
 * Send `frame` for a topic on every open, once the server can admit it.
 * @param {{ topic: string }} frame
 * @param {() => void} [opened]
 * @returns {() => any} stops it, answers the connection it was last sent on
 */
function askOnOpen(frame, opened) {
	const { topic } = frame;
	let asked = null;
	let ackUnsub = null;
	let previousStatus;
	const statusUnsub = status.subscribe((s) => {
		const freshDial = previousStatus === 'connecting';
		previousStatus = s;
		if (s !== 'open') return;
		const connection = clientConnection.get();
		const ask = () => { if (connection.send(frame)) asked = connection; };
		ackUnsub?.();
		// A guarded observer can ask once the base subscribe lands.
		ackUnsub = connection._onSubscribeAck?.((ack) => {
			if (ack.type === 'subscribed' && ack.topic === topic) {
				ackUnsub?.();
				ackUnsub = null;
				ask();
			}
		}) ?? null;
		if (!freshDial || !ackUnsub || !connection._hasWireTopic?.(topic) || managedTopics.has(topic)) ask();
		opened?.();
	});
	return () => {
		statusUnsub();
		ackUnsub?.();
		return asked;
	};
}

/**
 * Topics this page only moves on, because a worker reads their frames on its own
 * socket: how many canvases show them.
 * @type {Map<string, { refs: number, self: any, stop: () => any }>}
 */
const moveHolds = /* @__PURE__ */ new Map();

/**
 * Give back the frames of a topic that no store reads any more. A page that goes on
 * moving waits until the server has said that it takes moves without them: one that
 * does not know `feed` takes them only from a connection that gets the frames.
 * @param {string} topic @param {any} connection
 * @param {any} [self] the topic's `you` capture, when the page goes on moving
 */
function releaseFeed(topic, connection, self) {
	const give = () => { if (!hasOtherStoreForTopic(topic)) releaseTap(TOPIC_PREFIX + topic, connection); };
	if (!self || self.frameless) give();
	else self.onFrameless = give;
}

/** End what a request without frames got, on a server that knows it or not. */
function releaseMoves(topic, connection, self) {
	releaseTap(MOVE_PREFIX + topic, connection);
	if (!self.frameless) releaseFeed(topic, connection);
}

/**
 * Let this page move its cursor on a topic without the frames of the others.
 * @param {string} topic
 * @returns {() => void}
 */
export function holdMoves(topic) {
	let hold = moveHolds.get(topic);
	if (!hold) {
		keepTap(MOVE_PREFIX + topic);
		const self = acquireSelf(topic);
		// What was there a moment ago may still have the frames to give back.
		const feed = keepTap(TOPIC_PREFIX + topic) || self.onFrameless !== null;
		// Every socket has to say it anew, and a new one has nothing to give back yet.
		const stop = askOnOpen({ type: 'cursor-snapshot', topic, feed: false }, () => {
			keepTap(TOPIC_PREFIX + topic);
			self.frameless = false;
			self.onFrameless = null;
		});
		moveHolds.set(topic, hold = { refs: 0, self, stop });
		if (feed) releaseFeed(topic, clientConnection.get(), self);
	}
	hold.refs++;
	return () => {
		if (--hold.refs) return;
		moveHolds.delete(topic);
		const asked = hold.stop();
		if (asked) releaseMoves(topic, asked, hold.self);
		releaseSelf(topic);
	};
}

/** Counts every `move()`. */
let moveTurn = 0;
/** `moveTurn` at the last flush: a topic with a later turn is in `movePending`. */
let flushedTurn = 0;

/**
 * Internal coalesce buffer for `move()`. One entry per topic; latest-
 * wins inside a single animation frame. Flushed on the next rAF tick.
 * @type {Map<string, MovedTopic>}
 */
const movePending = /* @__PURE__ */ new Map();
let moveScheduled = false;

/**
 * Topics `move()` has pinned a self-identity capture for. Bounded at
 * `MAX_MOVED_TOPICS` and released when a cursor store or canvas mount for the
 * topic unmounts, preventing unbounded listener growth across SPA navigation.
 * @type {Map<string, MovedTopic>}
 */
const movedTopics = /* @__PURE__ */ new Map();
const MAX_MOVED_TOPICS = 64;

/**
 * Release an idle `move()` self-capture pin when the topic's store or canvas
 * unmounts. Safe to call even if `move()` was never invoked for `topic`.
 * @param {string} topic
 */
export function releaseMovedTopic(topic) {
	const moved = movedTopics.get(topic);
	if (!moved) return;
	movedTopics.delete(topic);
	if (moved.asked && !moveHolds.has(topic)) releaseMoves(topic, moved.asked, selfChannels.get(topic));
	releaseSelf(topic);
}

/**
 * Bounded per-connection binary ingress bindings for `move()`, keyed by the
 * live connection object and topic name. Keying on `conn` isolates recreated
 * connections (closing and reconnecting drops stale bindings without leaking)
 * while surviving socket reconnects on the same connection (`client-connection`
 * resets `bound` on reconnect and re-announces once `ingress-ok` arrives).
 * Capped well below the server's per-connection ingress cap (32) so other
 * ingress consumers (`smooth.command:1`, `game:1`) keep headroom. New rooms
 * reuse settled bindings from rooms with no queued move, using JSON until the
 * replacement is acknowledged.
 * @type {WeakMap<object, Map<string, ReturnType<ReturnType<typeof withIngress>['bind']>>>}
 */
const moveBindings = /* @__PURE__ */ new WeakMap();
const MAX_MOVE_INGRESS_BINDINGS = 16;

/** @param {unknown} topic */
function canBindMoveTopic(topic) {
	if (typeof topic !== 'string' || topic.length === 0 || topic.length > 256 || topic.startsWith('__')) return false;
	for (let i = 0; i < topic.length; i++) {
		const c = topic.charCodeAt(i);
		if (c < 32 || c === 34 || c === 92) return false;
		if ((c & 0xf800) === 0xd800) {
			if (c > 0xdbff || i + 1 >= topic.length) return false;
			const low = topic.charCodeAt(i + 1);
			if (low < 0xdc00 || low > 0xdfff) return false;
			i++;
		}
	}
	return true;
}

/** @param {any} conn @param {string} topic */
function ensureMoveBinding(conn, topic) {
	if (!conn || typeof conn._ingress !== 'function') return null;
	let byTopic = moveBindings.get(conn);
	const existing = byTopic?.get(topic);
	if (existing !== undefined) return existing;
	if (!canBindMoveTopic(topic)) return null;
	if (!byTopic) {
		byTopic = new Map();
		moveBindings.set(conn, byTopic);
	}
	if (byTopic.size >= MAX_MOVE_INGRESS_BINDINGS) {
		const target = { topic };
		for (const [previous, binding] of byTopic) {
			if (movePending.has(previous) || !binding.replace(target)) continue;
			byTopic.delete(previous);
			byTopic.set(topic, binding);
			return binding;
		}
		return null;
	}
	const binding = withIngress(conn).bind(CURSOR_MOVE_INGRESS_KIND, { topic }, true);
	byTopic.set(topic, binding);
	return binding;
}

// Resolve `requestAnimationFrame` at call time so a polyfill installed
// after this module imports (or a test harness substitution) is honored.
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
 * Send a cursor move on a topic. Frames are coalesced via
 * `requestAnimationFrame` so calling `move()` at 1000 Hz (high-DPI
 * mouse) collapses to at most one send per repaint, matching the
 * server-side `topicThrottle` default. Multi-topic callers do not
 * clobber each other.
 *
 * No-op in non-browser environments.
 *
 * @param {string} topic
 * @param {any} data
 *
 * @example
 * ```svelte
 * <script>
 *   import { move } from 'svelte-adapter-uws/plugins/cursor/client';
 *
 *   function onmousemove(e) {
 *     move('canvas', { x: e.clientX, y: e.clientY });
 *   }
 * </script>
 *
 * <div on:mousemove={onmousemove}> ... </div>
 * ```
 */
export function move(topic, data) {
	if (typeof window === 'undefined') return;
	let moved = movedTopics.get(topic);
	let strayed = false;
	if (!moved) {
		// The page goes on moving on a topic whose last reader went, and the
		// server takes a move only from a connection that asked for the topic.
		strayed = !moveHolds.has(topic) && !hasOtherStoreForTopic(topic) &&
			(isLeaving(TOPIC_PREFIX + topic) || isLeaving(MOVE_PREFIX + topic));
		if (movedTopics.size >= MAX_MOVED_TOPICS) {
			// Only a new topic at the cap looks for the one unused the longest.
			let oldest = movedTopics.entries().next().value;
			for (const entry of movedTopics) if (entry[1].turn < oldest[1].turn) oldest = entry;
			releaseMovedTopic(oldest[0]);
		}
		moved = { data, turn: 0, asked: null };
		movedTopics.set(topic, moved);
		acquireSelf(topic);
	}
	let queuedConn = null;
	try { queuedConn = clientConnection.get(); } catch { /* not connected yet */ }
	if (queuedConn) {
		if (strayed) {
			const self = selfChannels.get(topic);
			self.frameless = false;
			if (keepTap(TOPIC_PREFIX + topic)) releaseFeed(topic, queuedConn, self);
			keepTap(MOVE_PREFIX + topic);
			if (queuedConn.send({ type: 'cursor-snapshot', topic, feed: false })) moved.asked = queuedConn;
		}
		const byTopic = moveBindings.get(queuedConn);
		if (!byTopic?.has(topic) && isPlainXY(data)) {
			ensureMoveBinding(queuedConn, topic);
		}
	}
	if (moved.turn <= flushedTurn) movePending.set(topic, moved);
	moved.data = data;
	moved.turn = ++moveTurn;
	if (moveScheduled) return;
	moveScheduled = true;
	scheduleFrame(() => {
		moveScheduled = false;
		const conn = clientConnection.get();
		for (const [t, { data: d }] of movePending) {
			const binding = moveBindings.get(conn)?.get(t);
			if (binding?.live()) {
				const payload = encodeCursorMove(d);
				if (payload !== null && binding.send(CURSOR_MOVE_SCHEMA_VERSION, payload)) continue;
			} else if (!binding && isPlainXY(d)) {
				ensureMoveBinding(conn, t);
			}
			conn.send({ type: 'cursor', topic: t, data: d });
		}
		movePending.clear();
		flushedTurn = moveTurn;
	});
}

/**
 * Internal coalesce buffer for `reportViewport()`. One entry per topic;
 * latest-wins inside a single animation frame, bound to the connection that
 * queued it so closing and replacing the connection drops stale frames.
 * @type {Map<string, { conn: object | null, rect: { x: number, y: number, w: number, h: number, zoom: number } }>}
 */
const viewportPending = /* @__PURE__ */ new Map();
let viewportScheduled = false;

/**
 * Last resolved viewport reported via standalone `reportViewport()`, keyed
 * per connection and topic (bounded per connection) so snapshot completion
 * (`catalog`) and reconnects re-establish it once the server installs the
 * `__cursor:` tap. Keying on the connection object isolates recreated
 * connections while surviving socket reconnects on the same connection.
 * @type {WeakMap<object, Map<string, { x: number, y: number, w: number, h: number, zoom: number }>>}
 */
const reportedViewports = /* @__PURE__ */ new WeakMap();
const MAX_REPORTED_VIEWPORTS = 256;

function rememberReportedViewport(conn, topic, rect) {
	let byTopic = reportedViewports.get(conn);
	if (!byTopic) {
		byTopic = new Map();
		reportedViewports.set(conn, byTopic);
	}
	if (byTopic.has(topic)) byTopic.delete(topic);
	else if (byTopic.size >= MAX_REPORTED_VIEWPORTS) {
		const oldest = byTopic.keys().next().value;
		if (oldest !== undefined) byTopic.delete(oldest);
	}
	byTopic.set(topic, rect);
}

function getReportedViewport(conn, topic) {
	return reportedViewports.get(conn)?.get(topic) ?? null;
}

function forgetReportedViewport(conn, topic) {
	const byTopic = reportedViewports.get(conn);
	if (!byTopic) return;
	byTopic.delete(topic);
	if (byTopic.size === 0) reportedViewports.delete(conn);
}

function hasOtherStoreForTopic(topic, selfKey) {
	const prefix = topic + '\0';
	for (const k of cursorStores.keys()) {
		if (k !== selfKey && (k === topic || k.startsWith(prefix))) return true;
	}
	return false;
}

/**
 * Resolve a viewport source to a `{ x, y, w, h, zoom }` rect in the board's
 * coordinate space. Accepts:
 *   - a scroll-container element: the visible content region is
 *     `{ x: scrollLeft, y: scrollTop, w: clientWidth, h: clientHeight, zoom: 1 }`.
 *   - an explicit rect object `{ x, y, w, h, zoom? }` (a virtualized canvas with
 *     its own transform computes this itself).
 *   - a getter returning either of the above.
 * Returns `null` for an unresolvable / malformed source.
 * @param {any} source
 */
export function resolveViewportRect(source) {
	if (typeof source === 'function') source = source();
	if (!source || typeof source !== 'object') return null;
	if (typeof source.clientWidth === 'number' && typeof source.clientHeight === 'number') {
		const w = source.clientWidth;
		const h = source.clientHeight;
		// An unmounted / collapsed / pre-layout element reports 0x0; do not send
		// a degenerate viewport for it.
		if (w <= 0 || h <= 0) return null;
		return { x: source.scrollLeft || 0, y: source.scrollTop || 0, w, h, zoom: 1 };
	}
	const { x, y, w, h } = source;
	const zoom = source.zoom === undefined ? 1 : source.zoom;
	if (![x, y, w, h, zoom].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
	if (w <= 0 || h <= 0 || zoom <= 0) return null;
	return { x, y, w, h, zoom };
}

/**
 * Resolve a viewport source on every animation frame and pass its rect on. A
 * source that does not resolve yet (a getter whose element is not bound) is
 * asked again on the next frame. The returned function ends it for good, also
 * when the source itself calls it and where a frame cannot be cancelled.
 * @param {() => any} readSource
 * @param {(rect: { x: number, y: number, w: number, h: number, zoom: number }) => void} onRect
 * @returns {() => void}
 */
export function watchViewport(readSource, onRect) {
	let stopped = false;
	let handle;
	const tick = () => {
		if (stopped) return;
		try {
			const rect = resolveViewportRect(readSource());
			if (rect && !stopped) onRect(rect);
		} finally {
			if (!stopped) handle = scheduleFrame(tick);
		}
	};
	handle = scheduleFrame(tick);
	return () => {
		stopped = true;
		cancelFrame(handle);
	};
}

/**
 * Report this subscriber's viewport on a topic so the server can cull cursors
 * outside the visible region (once viewport culling is enabled server-side).
 * Reporting is per-subscriber and opt-in: a subscriber that never reports a
 * viewport is treated as whole-board and is never culled. Frames are coalesced
 * via `requestAnimationFrame` so a scroll burst collapses to one send per
 * repaint; multi-topic callers do not clobber each other.
 *
 * Most apps do not call this directly - pass `{ viewport }` to `cursor()` and
 * the store reports automatically. Use this for a source `cursor()` cannot
 * observe (e.g. a custom transform you recompute yourself).
 *
 * The reported rect and your `move()` data must share one coordinate space (the
 * board's): a scroll container reports `scrollLeft`/`scrollTop` board offsets,
 * so send board coordinates (`clientX + scrollLeft`), not raw screen `clientX`.
 *
 * No-op in non-browser environments and for an unresolvable source.
 *
 * @param {string} topic
 * @param {Element | { x: number, y: number, w: number, h: number, zoom?: number } | (() => any)} source
 *   a scroll-container element, an explicit `{ x, y, w, h, zoom? }` rect, or a
 *   getter returning either.
 *
 * @example
 * ```svelte
 * <script>
 *   import { reportViewport } from 'svelte-adapter-uws/plugins/cursor/client';
 *   // A virtualized canvas with its own pan/zoom transform:
 *   $effect(() => reportViewport('board', { x: panX, y: panY, w: viewW, h: viewH, zoom }));
 * </script>
 * ```
 */
export function reportViewport(topic, source) {
	if (typeof window === 'undefined') return;
	const rect = resolveViewportRect(source);
	if (!rect) return;
	let queuedConn = null;
	try {
		queuedConn = clientConnection.get();
		if (queuedConn) rememberReportedViewport(queuedConn, topic, rect);
	} catch { /* not connected yet */ }
	viewportPending.set(topic, { conn: queuedConn, rect });
	if (viewportScheduled) return;
	viewportScheduled = true;
	scheduleFrame(() => {
		viewportScheduled = false;
		let conn = null;
		try { conn = clientConnection.get(); } catch { /* not connected */ }
		if (conn) {
			for (const [t, entry] of viewportPending) {
				if (entry.conn !== conn) continue;
				rememberReportedViewport(conn, t, entry.rect);
				conn.send({ type: 'cursor-viewport', topic: t, rect: entry.rect });
			}
		}
		viewportPending.clear();
	});
}
