/**
 * Cursor / ephemeral state plugin for svelte-adapter-uws.
 *
 * Lightweight fire-and-forget broadcasting for transient state like
 * mouse cursors, text selections, drag positions, or drawing strokes.
 * Built-in throttle with trailing edge ensures the final position is
 * always delivered. Auto-cleanup on disconnect.
 *
 * Zero impact on the adapter core - this is a standalone module that
 * uses platform.publish() and platform.send().
 *
 * Wire shape (channel `__cursor:{topic}`):
 *   - `time`     {t}                 - server wall clock, sent to a single
 *                                      connection as the first snapshot()
 *                                      reply event. Seeds the client-side
 *                                      clock estimator; JSON-only (the
 *                                      binary codec declines it).
 *   - `you`      {key, feed?}        - the receiving connection's own
 *                                      roster key. Sent to that connection
 *                                      alone: once before its first `join`
 *                                      broadcast on the topic, and in every
 *                                      snapshot() reply between `time` and
 *                                      `catalog`. `feed: false` answers a
 *                                      request to move without the frames.
 *                                      JSON-only (the binary codec declines
 *                                      it).
 *   - `catalog`  [{key, user}, ...]  - sent on snapshot() to a single
 *                                      newly-attaching subscriber.
 *   - `join`     {key, user}         - emitted once per (ws, topic) the
 *                                      first time that ws updates on the
 *                                      topic. Broadcast to all subscribers.
 *   - `update`   {key, data}         - single-mover position update.
 *   - `bulk`     [{key, data}, ...]  - per-topic coalesced positions when
 *                                      `topicThrottle` is enabled and >1
 *                                      mover is pending in the window.
 *   - `remove`   {key}               - user is gone from the topic.
 *   - `roster`   [{key, user}, ...]  - periodic membership renewals for
 *                                      this tracker's live cursors.
 *
 * User metadata (the `select()`ed userData) lives on the catalog channel
 * (catalog + join + roster), not on every position frame. This matches the
 * cluster-aware Redis-backed variant in the extensions package so a
 * single browser bundle (`plugins/cursor/client`) works against either
 * backend.
 *
 * MULTI-TENANT NOTE
 * Cursor state is keyed by the topic name verbatim. Apps running
 * multiple tenants in one process must namespace topic names with
 * tenant scope to avoid cross-tenant cursor leakage. Same
 * recommendation for the `presence`, `groups`, and `replay` plugins.
 *
 * @module svelte-adapter-uws/plugins/cursor
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { containRejection } from '../../runtime/utils/callback-result.js';
import { FRAME_ENCODER } from '../../runtime/wire.js';
import { ROSTER_INTERVAL } from './roster.js';
import { brandedInstance } from '../_shared/error-brand.js';
import { assertSafeTopic } from '../_shared/topic.js';
import { INDEX_CROSSOVER, createViewportCuller } from './viewport-grid.js';
import { encodeCursor, encodeCursorInto, CURSOR_CAPABILITY, CURSOR_SCHEMA_VERSION, CURSOR_CAPABILITY_DICT, CURSOR_CAPABILITY_TIME, CURSOR_CAPABILITY_STREAM, CURSOR_CAPABILITY_SPACE, CursorEncodeDict, CursorTimeEncodeDict, CursorStreamEncodeDict } from './codec.js';
import { WS_CAPS, isSubscriptionSettled, observeSubscriptionRemovals, trackedUnsubscribe, registerDerivedTopicPrefix, afterServerGrant, authorizeDerivedSubscribe, pendingSubscribe, markSideEffectHooks, sendBurst } from '../../runtime/utils.js';
import { MAX_PROJECTION_DEPTH, exceedsDepth } from '../_shared/sensitive.js';
import { monotonicNow, wallEpoch, randomBytes as runtimeRandomBytes, setTimer, clearTimer } from '../../runtime/runtime.js';
import { detachName } from '../../runtime/utils/topic.js';
import { createFixedDelayQueue, createDeadlineQueue } from '../../runtime/utils/timing-wheel.js';
import { workerRelay } from '../../runtime/utils/worker-relay.js';
import { readPluginOptions, assertBooleanOption, assertTimerCeiling } from '../_shared/options.js';
import { createSnapshotRateLimit, SNAPSHOT_RATE_LIMIT_KEYS } from '../_shared/snapshot-rate-limit.js';

/** The keys createCursor reads; anything else draws one unknown-key warning. */
const CURSOR_OPTION_KEYS = new Set([
	'throttle', 'topicThrottle', 'select', 'maxConnections', 'maxTopics', 'maxTopicLength',
	'maxDataBytes', 'binary', 'dictionary', 'backpressure', 'position', 'minMove', 'viewport',
	'maxMovers', 'snapshotRateLimit'
]);

/**
 * Default cap on cursors one topic delivers per tick. Fan-out per tick is
 * movers x subscribers, so this is the factor that keeps a crowded or farmed
 * room from multiplying without bound; 64 positions is still one compact frame.
 */
const DEFAULT_MAX_MOVERS = 64;
/** A viewer gets the positions it missed at most this often, in ms. */
const OWED_MS = 100;

/** Radians of yaw or pitch that the jitter filter lets through as a move. */
const MIN_TURN = 0.01;

/** Whether two coordinates, absent ones included, differ by at least `by`. */
const apart = (a, b, by) => a !== b && !(Math.abs(a - b) < by);

/** Warn once per process about a maxMovers that topicThrottle: 0 makes inert. */
let maxMoversInertWarned = false;
const CURSOR_NESTED_OPTION_KEYS = {
	snapshotRateLimit: SNAPSHOT_RATE_LIMIT_KEYS,
	viewport: new Set(['enabled', 'padding', 'cell']),
	backpressure: new Set(['enabled', 'maxBufferedBytes'])
};

const TOPIC_PREFIX = '__cursor:';
// Held instead of the tap by a connection that moves its own cursor and gets no
// frames. Nothing is published here. As a name under the tap prefix it cannot be
// subscribed over the wire past the cursor's subscribe hook.
const MOVE_PREFIX = TOPIC_PREFIX + '__move:';
/** Its name in the snapshot limit, which names a request after the tap. */
const MOVE_REQUEST = MOVE_PREFIX.slice(TOPIC_PREFIX.length);
// One decoder for the process, like every other decode site in the runtime
// (handler/config.js, wire.js, relay-ring.js). Only the fallback path below
// uses it; the pre-parsed envelope needs no decode at all.
const FALLBACK_DECODER = new TextDecoder();

// The position tap is a DERIVED subscription with no unsubscribe hook of its
// own, so it outlived a revocation of the underlying topic. Declaring the
// prefix makes `platform.unsubscribe(ws, topic)` release it, which matters
// twice over here: the tap carries every peer's position TO the revoked client,
// and the publish gate authorizes an outgoing cursor frame by asking whether
// the socket still holds the tap - so leaving it in place let a revoked client
// keep broadcasting as well as keep receiving.
registerDerivedTopicPrefix(TOPIC_PREFIX);
registerDerivedTopicPrefix(MOVE_PREFIX);

/** Whether the connection passed the observer check for the topic and still holds what it got for it. */
function holds(ws, prefix, topic) {
	try { return !topic.startsWith('__') && ws.isSubscribed(prefix + topic); }
	catch { return false; /* closed or not a socket */ }
}

// Registered brands, so `instanceof` holds across module copies and across
// another package's classes that carry the same brand. `code` stays the
// stable string to branch on either way.
const WS_CLOSED_BRAND = Symbol.for('lantean.error.ws-closed.v1');
const SUBSCRIBE_DENIED_BRAND = Symbol.for('lantean.error.subscribe-denied.v1');

/**
 * Thrown by `attach()` when the websocket closed before the tap subscription
 * landed. Nothing was subscribed or sent.
 */
export class WsClosedError extends Error {
	/** @param {string} operation @param {string} topic */
	constructor(operation, topic) {
		super(operation + ': websocket closed before the subscription landed');
		this.name = 'WsClosedError';
		this.code = 'WS_CLOSED';
		this.operation = operation;
		this.topic = topic;
		Object.defineProperty(this, WS_CLOSED_BRAND, { value: true });
	}

	/** @param {unknown} value */
	static [Symbol.hasInstance](value) {
		return brandedInstance(this, WsClosedError, WS_CLOSED_BRAND, value);
	}
}

/**
 * Thrown by `attach()` when authorization, a detach while it waited, or the
 * subscription cap refuses the topic. Nothing was subscribed or sent;
 * `reason` carries the denial.
 */
export class SubscribeDeniedError extends Error {
	/** @param {string} operation @param {string} topic @param {string} reason */
	constructor(operation, topic, reason) {
		super(operation + ': subscribe denied (' + reason + ')');
		this.name = 'SubscribeDeniedError';
		this.code = 'SUBSCRIBE_DENIED';
		this.operation = operation;
		this.topic = topic;
		this.reason = reason;
		Object.defineProperty(this, SUBSCRIBE_DENIED_BRAND, { value: true });
	}

	/** @param {unknown} value */
	static [Symbol.hasInstance](value) {
		return brandedInstance(this, SubscribeDeniedError, SUBSCRIBE_DENIED_BRAND, value);
	}
}

/**
 * Observer-lane authorization: when the gate is armed the connection must already hold
 * the topic, or the tap that attach() has given it. Holding the move topic is not enough.
 */
const observerCheck = (topic) => ({ requireGrant: true, tap: TOPIC_PREFIX + topic });

/**
 * The attach() calls whose check is around the running code. attach() asks the
 * application's subscribe hook, and a hook that calls attach() for the topic it
 * is deciding would be asked again by its own call until the stack is full. A
 * list of the pairs being checked would not do: an attach() from another
 * message would find its pair there and report success before the answer.
 * `refused` is undefined until the check has answered.
 * @type {AsyncLocalStorage<{ ws: any, topic: string, outer: any, refused: string | null | undefined }>}
 */
const attachChecks = new AsyncLocalStorage();

/** The attach() for this connection and topic whose check led to the running code. */
function askingAttach(ws, topic) {
	let attach = attachChecks.getStore();
	while (attach && (attach.ws !== ws || attach.topic !== topic)) attach = attach.outer;
	return attach;
}

/** Whether the connection receives the topic's cursors. */
function holdsTap(ws, topic) {
	try { return ws.isSubscribed(TOPIC_PREFIX + topic); }
	catch { return false; /* closed */ }
}

/** Wire-protocol event names. */
const EVENTS = Object.freeze({
	CATALOG: 'catalog',
	JOIN: 'join',
	UPDATE: 'update',
	BULK: 'bulk',
	REMOVE: 'remove',
	TIME: 'time',
	YOU: 'you'
});

/**
 * @typedef {Object} CursorOptions
 * @property {boolean | { cooldownMs?: number, burst?: number, refillPerSec?: number }} [snapshotRateLimit] - Limits client snapshot requests on each socket.
 * @property {number} [throttle=16] - Minimum milliseconds between broadcasts
 *   per user per topic. A trailing-edge timer fires to ensure the final
 *   position is always sent. Default 16 (~60 Hz) suits collaborative
 *   apps; lower (e.g. 8 for 120 Hz) for high-refresh demos, higher to
 *   conserve bandwidth.
 * @property {number} [topicThrottle=16] - World-state tick rate, in ms.
 *   Per-topic aggregate cap on broadcasts: each topic emits at most one
 *   frame per window, carrying the latest position for every cursor that
 *   moved (a single `update` when one mover is dirty, a `bulk` array
 *   otherwise). Bandwidth per peer scales with active-mover count, not
 *   with mover-count times per-mover rate. Default 16 (~60 Hz) suits
 *   small-to-medium rooms; raise to 33 (~30 Hz) for high-density rooms
 *   where wire bytes dominate. 0 disables the tick; per-cursor `throttle`
 *   then governs broadcast rate.
 * @property {(userData: any) => any} [select] - Extract user-identifying data
 *   from the connection's userData. The selected fields appear in `catalog`
 *   snapshots and `join` announcements. Periodic `roster` confirmations
 *   resend them to topic subscribers on the 30 s renewal cycle.
 *   The default copies only an own `id` with a string or finite numeric
 *   value. Names, profiles, transport metadata and all
 *   other fields require an explicit `select` allowlist. An explicit selector
 *   is an application-owned override and its return value is used as-is.
 *   Should return JSON-serializable data (plain objects, arrays, strings,
 *   numbers, booleans, null). The same applies to the `data` argument
 *   passed to `update()`.
 * @property {number} [maxMovers=64] - Most cursors one topic delivers per
 *   `topicThrottle` tick, per tracker (so per process). Extra movers stay queued in arrival order with
 *   their latest position and go out on later ticks. `Infinity` removes the
 *   bound; with `topicThrottle: 0` there is no tick to bound.
 */

/**
 * @typedef {Object} CursorEntry
 * @property {string} key - Unique connection key.
 * @property {any} user - Selected user data.
 * @property {any} data - Latest cursor/position data.
 */

/**
 * @typedef {Object} CursorTracker
 * @property {(ws: any, topic: string, data: any, platform: import('../../index.js').Platform) => void} update -
 *   Broadcast a cursor position update. Throttled per user per topic and
 *   optionally coalesced per topic. Call this from your `message` hook
 *   when you receive cursor data.
 * @property {(ws: any, platform: import('../../index.js').Platform) => void} remove -
 *   Remove a connection's cursor state from all topics and broadcast removal.
 *   Call this from your `close` hook.
 * @property {(topic: string) => CursorEntry[]} list -
 *   Get current cursor positions for a topic. Use in load() functions for SSR.
 *   Returns deep copies (via structuredClone) when data is JSON-serializable.
 *   Falls back to shared references for non-cloneable data.
 * @property {(ws: any, topic: string, platform: import('../../index.js').Platform) => Promise<void>} snapshot -
 *   Send current cursor positions for a topic to a single connection as a
 *   `time` + `you` + `catalog` + `bulk` sequence (server clock seed, the
 *   requester's own roster key, the roster, then positions). Route client
 *   `cursor-snapshot` requests through `hooks.message` for rate limiting.
 * @property {(ws: any, topic: string, platform: import('../../index.js').Platform) => Promise<void>} attach -
 *   Server-side join: authorize the topic, subscribe the connection to its
 *   tap and send the snapshot. Throws TypeError for an invalid name,
 *   SubscribeDeniedError on refusal, WsClosedError on a closed socket.
 * @property {(ws: any, topic: string, platform?: import('../../index.js').Platform) => void} detach -
 *   Stop receiving the topic's tap, end the connection's frame membership and
 *   take its cursor off the topic.
 * @property {() => void} clear -
 *   Clear all cursor tracking state and pending timers.
 * @property {() => { flushes: number, driftMeanMs: number, driftMaxMs: number, dirtyTopicsCurrent: number, activeTopicsTotal: number, viewportsReported: number, perSubscriberFlushes: number, bpSkips: number, culledEntriesDropped: number, jitterDropped: number, moversDeferred: number }} stats -
 *   Snapshot of scheduler health. `flushes` is the total tick-driven
 *   flushes; `driftMeanMs` / `driftMaxMs` measure how much later than
 *   planned the flush timer runs (`> topicThrottle` indicates sustained
 *   event-loop saturation); `dirtyTopicsCurrent` is topics with
 *   pending coalesced entries (should hover near zero); `activeTopicsTotal`
 *   is topics with at least one local cursor. `viewportsReported`,
 *   `perSubscriberFlushes`, `bpSkips` and `culledEntriesDropped` describe the
 *   per-subscriber reducers, `jitterDropped` the `minMove` filter, and
 *   `moversDeferred` counts mover-ticks held back by `maxMovers` (a mover
 *   held for three ticks counts three).
 */

/**
 * Fail-closed default projection for catalog and join frames. Only a stable,
 * JSON-safe `id` is copied. Every display/profile field requires an explicit
 * application allowlist.
 * @param {unknown} obj
 * @returns {Record<string, string | number>}
 */
function defaultCursorSelect(obj) {
	const selected = {};
	if (!obj || typeof obj !== 'object') return selected;
	let value;
	try {
		if (!Object.prototype.hasOwnProperty.call(obj, 'id')) return selected;
		value = obj.id;
	} catch {
		return selected;
	}
	if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
		return selected;
	}
	selected.id = value;
	return selected;
}

/**
 * Create a cursor tracker.
 *
 * @param {CursorOptions} [options]
 * @returns {CursorTracker}
 *
 * @example
 * ```js
 * // src/lib/server/cursors.js
 * import { createCursor } from 'svelte-adapter-uws/plugins/cursor';
 *
 * export const cursors = createCursor({
 *   throttle: 16,        // 60 Hz per-cursor rate (default)
 *   topicThrottle: 16,   // 60 Hz per-topic coalescing (default)
 *   select: (userData) => ({ id: userData.id, name: userData.name, color: userData.color })
 * });
 * ```
 *
 * @example
 * ```js
 * // 120 Hz demo: halve both intervals
 * createCursor({ throttle: 8, topicThrottle: 8 });
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js - using hooks helper
 * import { cursors } from '#lib/server/cursors.js';
 *
 * export function message(ws, ctx) {
 *   if (cursors.hooks.message(ws, ctx)) return;
 *   // handle other messages...
 * }
 *
 * export const close = cursors.hooks.close;
 * ```
 */
export function createCursor(options = {}) {
	// null means "not set" for every option, as in the adapter's own config.
	options = readPluginOptions(options, {
		factory: 'createCursor',
		types: 'CursorOptions in svelte-adapter-uws/plugins/cursor',
		known: CURSOR_OPTION_KEYS,
		nested: CURSOR_NESTED_OPTION_KEYS
	});
	const throttleMs = options.throttle ?? 16;
	const snapshots = createSnapshotRateLimit('cursor', options.snapshotRateLimit, MOVE_PREFIX.slice(TOPIC_PREFIX.length));
	const topicThrottleMs = options.topicThrottle ?? 16;
	const select = options.select || defaultCursorSelect;
	const maxConnections = options.maxConnections ?? 1_000_000;
	const maxTopics = options.maxTopics ?? 1_000_000;
	const maxTopicLength = options.maxTopicLength ?? 256;
	const maxDataBytes = options.maxDataBytes ?? 8192;
	// Per-topic, per-tick mover bound. A tick delivers at most this many
	// cursors; the rest stay queued in arrival order with their latest
	// position and go out on the following ticks, so every mover is still
	// delivered, just later, and per-tick fan-out stays maxMovers x subscribers.
	const maxMovers = options.maxMovers ?? DEFAULT_MAX_MOVERS;

	// Backpressure-aware per-subscriber drop (opt-in). When enabled, a topic's
	// flush switches from the shared-frame fan-out to a per-subscriber walk that
	// skips any subscriber whose queued bytes exceed `maxBufferedBytes` for the
	// current flush. Cursors are latest-value, so a skipped subscriber gets the
	// last position of everybody who moved meanwhile, once, when its queue is
	// short again. A stalled consumer's write queue can therefore never exceed
	// the cap plus one such frame.
	// Off by default: the zero-config path keeps the shared-frame fan-out and
	// pays nothing.
	// `viewport: true` / `backpressure: true` are shorthand for `{ enabled: true }`
	// with defaults, so the zero-knob path is one token. A bare object with tuning
	// keys but no `enabled` is almost certainly a forgotten `enabled: true`, so it
	// throws below rather than silently culling nothing.
	const bp = options.backpressure === true ? { enabled: true } : (options.backpressure || {});
	const vp = options.viewport === true ? { enabled: true } : (options.viewport || {});

	const bpEnabled = bp.enabled === true;
	const bpMaxBufferedBytes = bp.maxBufferedBytes ?? 1024 * 1024;

	// Viewport culling (opt-in). When enabled, the per-subscriber walk sends each
	// reporting subscriber only the cursors that move inside its last reported
	// viewport rect (plus a padding overscan), and the first position of one that
	// leaves it. After a new rect it gets what it missed. A subscriber that never
	// reports a rect is treated as whole-board and is never culled - the
	// per-subscriber opt-in that makes culling safe by construction. The reported
	// rect is in the board's own coordinate space (the client reports the visible
	// board region), so its width/height bound the visible area directly; only the
	// overscan is widened by 1/zoom when zoomed out so it stays roughly constant on
	// screen.
	const viewportEnabled = vp.enabled === true;
	const viewportPadding = vp.padding ?? 256;
	const viewportCell = vp.cell ?? 256;

	// Read {x, y} out of the app's cursor `data` for culling and the jitter filter,
	// which also reads z, yaw and pitch from it. The default takes `data` itself when
	// `data.x` / `data.y` are finite; an app whose payload nests coordinates
	// elsewhere overrides it. Returning null (or throwing) opts a single frame
	// out of culling - it is delivered to every subscriber - so a coordinate-less
	// or malformed frame is never silently culled to nothing.
	const position = typeof options.position === 'function'
		? options.position
		: (data) =>
				data && typeof data.x === 'number' && typeof data.y === 'number'
					&& Number.isFinite(data.x) && Number.isFinite(data.y)
					? data
					: null;

	// Extract a finite {x, y} for the jitter filter. Mirrors the finiteness guard
	// the cull path applies to a custom extractor (the default extractor already
	// guards finiteness); a non-finite or unextractable coordinate yields null,
	// which the jitter filter treats as "always deliver" rather than letting a NaN
	// comparison silently fail open. A buggy extractor must not crash a flush.
	const finitePosition = (data) => {
		let p = null;
		try { p = position(data); } catch { p = null; }
		if (p && (typeof p.x !== 'number' || typeof p.y !== 'number'
			|| !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
			containRejection(p, 'cursor position');
			p = null;
		}
		return p || null;
	};

	// Jitter filter (opt-in). Drop a cursor move at ingest when it has not moved at
	// least `minMove` (Chebyshev distance in x, y and z) or turned at least MIN_TURN
	// (yaw and pitch) from the LAST BROADCAST position, so a
	// burst of sub-threshold wobble around a point is never fanned out. The distance
	// is in the units `position` returns and is measured against what the subscriber
	// last actually saw (not the last stored value), so a slow drift still delivers
	// every `minMove` units. When movement then stops, a debounced settle delivers
	// the final resting position once - even if it is within `minMove` of the last
	// broadcast - so a still cursor is never left stranded at a stale point; an exact
	// repeat stays dropped because the settle sends nothing when the data equals
	// the last broadcast. 0 (default) disables it. For integer-pixel cursor
	// data, `minMove: 1` drops exact-repeat frames at no visual cost; raise to 2-4 to
	// suppress sub-pixel wobble from high-DPI input. Off by default for parity with
	// viewport culling and backpressure and because the right threshold depends on the
	// app's coordinate scale (1 board unit can be many on-screen pixels when zoomed in).
	const minMove = options.minMove ?? 0;

	// Quiet time before the jitter filter sends where a cursor rests. After a real
	// move it follows the per-cursor throttle cadence (one ~60 Hz frame when
	// throttling is off), because a smoothing viewer draws the cursor on at its last
	// speed until then. Once the rest position is out, a hand that goes on trembling
	// waits several frames of a slow screen: a client sends one move per frame, so
	// anything shorter would take each of them for the end of the movement.
	const settleMs = throttleMs > 0 ? throttleMs : 16;
	const tremblingMs = Math.max(100, 2 * throttleMs);

	// Single boolean the flush hot path branches on. When false, the flush takes
	// the unchanged shared-frame path; when true it takes the per-subscriber walk.
	const perSubscriberWalk = bpEnabled || viewportEnabled;

	// Binary wire codec (cursor.protocol:2 full-string / :3 short-id dict), built
	// by the shared createCursorWireCodec factory so the cluster-backed variant
	// (svelte-adapter-uws-extensions redis/cursor) builds the identical codec.
	// null when binary:false. Transparent fallback: binary-capable clients get
	// 0x03 frames, everyone else (and any platform without publishWire, e.g. the
	// unit-test mock) gets the identical JSON frames.
	const wireCodec = createCursorWireCodec(options);

	// The platform reaches this plugin only per call (emit/emitTo receive it), never
	// at construction, so the codec is registered with the platform's wire-codec
	// registry lazily on first wire use. That lets the cross-worker relay re-derive
	// the codec and re-encode cursor binary for subscribers on other workers, instead
	// of degrading them to JSON. One registration per platform; a no-op on a platform
	// without the registry (the unit-test mock) or when binary is off (null codec).
	let wireCodecRegistered = false;
	function registerWireCodecOnce(platform) {
		if (wireCodecRegistered || !wireCodec) return;
		if (typeof platform.registerWireCodec === 'function') {
			platform.registerWireCodec(wireCodec);
			wireCodecRegistered = true;
		}
	}

	if (typeof throttleMs !== 'number' || !Number.isFinite(throttleMs) || throttleMs < 0) {
		throw new Error('cursor: throttle must be a non-negative number');
	}
	assertTimerCeiling('cursor: throttle', throttleMs);
	if (typeof topicThrottleMs !== 'number' || !Number.isFinite(topicThrottleMs) || topicThrottleMs < 0) {
		throw new Error('cursor: topicThrottle must be a non-negative number');
	}
	assertTimerCeiling('cursor: topicThrottle', topicThrottleMs);
	if (typeof select !== 'function') {
		throw new Error('cursor: select must be a function');
	}
	if (!Number.isInteger(maxConnections) || maxConnections < 1) {
		throw new Error('cursor: maxConnections must be a positive integer');
	}
	if (!Number.isInteger(maxTopics) || maxTopics < 1) {
		throw new Error('cursor: maxTopics must be a positive integer');
	}
	if (!Number.isInteger(maxTopicLength) || maxTopicLength < 1) {
		throw new Error('cursor: maxTopicLength must be a positive integer');
	}
	if (!Number.isInteger(maxDataBytes) || maxDataBytes < 1) {
		throw new Error('cursor: maxDataBytes must be a positive integer');
	}
	if (maxMovers !== Infinity && (!Number.isInteger(maxMovers) || maxMovers < 1)) {
		throw new Error('cursor: maxMovers must be a positive integer or Infinity');
	}
	// null was read as not set above, and Infinity asks for no bound, which is
	// what topicThrottle: 0 already gives; only a finite bound is inert here.
	if (options.maxMovers !== undefined && maxMovers !== Infinity && topicThrottleMs === 0 && !maxMoversInertWarned) {
		maxMoversInertWarned = true;
		console.warn(
			'[svelte-adapter-uws] cursor: maxMovers has no effect with topicThrottle: 0, because the bound ' +
			'counts movers per tick and topicThrottle: 0 sends every move at once with no tick. ' +
			'Set a topicThrottle above 0 to bound fan-out per topic.'
		);
	}
	for (const name of ['viewport', 'backpressure']) {
		const val = options[name];
		if (val !== undefined && val !== null && typeof val !== 'boolean' && typeof val !== 'object') {
			throw new Error(`cursor: ${name} must be true or an options object`);
		}
	}
	// Read with `=== true`, so `enabled: 'true'` would silently leave the
	// section off.
	assertBooleanOption('cursor: backpressure.enabled', bp.enabled);
	assertBooleanOption('cursor: viewport.enabled', vp.enabled);
	if (bp.maxBufferedBytes != null && bp.enabled == null) {
		throw new Error('cursor: backpressure.maxBufferedBytes is set but backpressure.enabled is not - did you mean { enabled: true }?');
	}
	if (
		bp.maxBufferedBytes != null &&
		(!Number.isInteger(bpMaxBufferedBytes) || bpMaxBufferedBytes < 1)
	) {
		throw new Error('cursor: backpressure.maxBufferedBytes must be a positive integer');
	}
	if (options.position !== undefined && typeof options.position !== 'function') {
		throw new Error('cursor: position must be a function');
	}
	if (typeof minMove !== 'number' || !Number.isFinite(minMove) || minMove < 0) {
		throw new Error('cursor: minMove must be a non-negative number');
	}
	if ((vp.padding != null || vp.cell != null) && vp.enabled == null) {
		throw new Error('cursor: viewport.padding/cell is set but viewport.enabled is not - did you mean { enabled: true }?');
	}
	if (
		vp.padding != null &&
		(typeof viewportPadding !== 'number' || !Number.isFinite(viewportPadding) || viewportPadding < 0)
	) {
		throw new Error('cursor: viewport.padding must be a non-negative number');
	}
	if (
		vp.cell != null &&
		(typeof viewportCell !== 'number' || !Number.isFinite(viewportCell) || viewportCell <= 0)
	) {
		throw new Error('cursor: viewport.cell must be a positive number');
	}

	// Keep the publishing platform with its room. clear() and viewport-induced
	// connection eviction have no caller platform to publish removals through.
	const roomPlatforms = new Map();
	const ROSTER_SLICE_ROOMS = 256;
	const ROSTER_SLICE_MIN_MS = 10;
	let rosterTimer = null;
	/** @type {{ rooms: string[], index: number, end: number, budget: number, sliceDelay: number, remainingDelay: number, current: Generator<void, void, unknown> | null } | null} */
	let rosterSweep = null;

	/**
	 * Per-ws state: connection key, selected user data, and which topics
	 * this ws has already announced (the `topics` set doubles as the
	 * already-joined set - presence in the set means a `join` has fired).
	 * Capped at `maxConnections` - oldest insertion-order entry evicted
	 * on new insert at cap. Eviction is rare in practice because user
	 * code is expected to call `remove(ws)` on disconnect.
	 *
	 * `views` holds the viewport rect it last reported for each topic, from the
	 * inbound `cursor-viewport` frame. A subscriber without one is treated as
	 * whole-board and never culled. Released per topic on tap or base
	 * unsubscribe, `detach()` or eviction at `maxTopics` rects, and in full on
	 * `remove()`, connection eviction, socket close or `clear()`.
	 * @type {Map<any, { key: string, user: any, topics: Set<string>, views: Map<string, { x: number, y: number, w: number, h: number, zoom: number, seen: number, at: number }> | null, stopWatch?: () => void }>}
	 */
	const wsState = new Map();

	/**
	 * Per-topic local cursor state. Drives the per-(ws, topic) throttle
	 * and the post-disconnect cleanup. Capped at `maxTopics` - oldest
	 * insertion-order topic evicted on new insert at cap. Each evicted
	 * topic's pending throttle and coalesce timers are cleared first.
	 * @type {Map<string, Map<string, { user: any, data: any, lastBroadcast: number, timer: any, memberships: Set<string>, lastSentPos?: { x: number, y: number, z: any, yaw: any, pitch: any, json: string }, json: string | undefined, unplaced: boolean, settled: boolean, settleTimer?: any, out: { feed: any, seq: number, data: any, x: number, y: number } | null }>>}
	 */
	const topics = new Map();

	/**
	 * Broadcast an entry and record `pos` for the jitter filter. Recorded first,
	 * because a publish can run a nested update that records a newer position,
	 * and taken back when the send throws. A frame without a position leaves the
	 * record alone but marks the entry, so the settle timer sends the position
	 * again even when it has not changed.
	 * @param {any} entry
	 * @param {string} topic
	 * @param {string} key
	 * @param {any} platform
	 * @param {any} pos - what finitePosition returned, null leaves the record alone
	 */
	function broadcastPosition(entry, topic, key, platform, pos) {
		const unplaced = entry.unplaced;
		entry.unplaced = pos === null;
		if (pos === null) { broadcast(topic, key, entry.data, platform); return; }
		const before = entry.lastSentPos;
		// Copied, a custom position() may reuse its object.
		const sent = { x: pos.x, y: pos.y, z: pos.z, yaw: pos.yaw, pitch: pos.pitch, json: entry.json };
		entry.lastSentPos = sent;
		try { broadcast(topic, key, entry.data, platform); }
		catch (error) {
			if (entry.lastSentPos === sent) {
				entry.lastSentPos = before;
				entry.unplaced = unplaced;
			}
			throw error;
		}
	}

	function settle(entry, meta) {
		const e = meta.topicMap.get(meta.key);
		if (e !== entry) return;
		e.settleTimer = null;
		e.settled = true;
		try {
			const p = finitePosition(e.data);
			if (p && (e.unplaced || !e.lastSentPos || e.json !== e.lastSentPos.json)) {
				e.lastBroadcast = monotonicNow();
				broadcastPosition(e, meta.topic, meta.key, meta.platform, p);
			}
		} catch { /* A failed ephemeral frame must not terminate the process. */ }
	}
	const settleQueue = minMove > 0 ? createFixedDelayQueue(settleMs, settle) : null;
	const tremblingQueue = minMove > 0 ? createFixedDelayQueue(tremblingMs, settle) : null;
	/** End the wait of an entry for its rest position. */
	function cancelSettle(entry) {
		if (!entry.settleTimer) return;
		(entry.settled ? tremblingQueue : settleQueue).cancel(entry);
		entry.settleTimer = null;
	}
	const trailingQueue = createDeadlineQueue((entry, meta) => {
		const e = meta.topicMap.get(meta.key);
		if (e !== entry) return;
		e.lastBroadcast = monotonicNow();
		e.timer = null;
		try {
			// Record the position actually broadcast (the latest stored
			// data, which may be newer than this call's), never a dropped or
			// failed one.
			const p = minMove > 0 ? finitePosition(e.data) : null;
			broadcastPosition(e, meta.topic, meta.key, meta.platform, p);
		} catch { /* A failed ephemeral frame must not terminate the process. */ }
	});

	/**
	 * Per-topic aggregate flush state.
	 *
	 * - `dirty`: cursors awaiting coalesced flush. Keyed by connection key;
	 *   latest-wins. When the coalesce window elapses, `dirty.size === 1`
	 *   sends a single `update`; any other count sends one `bulk` array.
	 * - `lastFlush`: target-anchored timestamp of the most recent flush.
	 *   Advanced by `topicThrottleMs` per cycle (not to actual fire time)
	 *   so a single late tick does not compound drift on subsequent cycles.
	 *
	 * @type {Map<string, { dirty: Map<string, { data: any, platform: any }>, lastFlush: number }>}
	 */
	const topicFlush = new Map();

	/**
	 * Topics with at least one pending dirty entry. Bounded by mover count,
	 * not active-topic count, so the scheduler walks only dirty topics on
	 * each tick instead of every active one.
	 * @type {Set<string>}
	 */
	const dirtyTopics = new Set();

	/** Subscribers with at least one viewport rect. */
	let viewportsReported = 0;

	/**
	 * Rooms where some viewer may lack positions: `reporters` counts the viewers
	 * with a visible part, `owed` holds those that get the positions they missed.
	 * Only such a room walks its viewers and notes on each cursor what went out
	 * last (`entry.out`); without one it stays on the shared frame and pays nothing.
	 * A note belongs to the feed it was made for, so none outlives it. `remote`
	 * has the notes on cursors of other workers, and when each was heard of last.
	 * @type {Map<string, { reporters: number, owed: Map<any, { seen: number, at: number }>, remote: Map<string, { out: any, heard: number }>, platform: any }>}
	 */
	const feeds = new Map();
	/** Topics whose feed owes somebody positions. @type {Set<string>} */
	const owing = new Set();
	/** Number of the last flush of a walk. A view has everything up to its `seen`. */
	let walkSeq = 0;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let oweTimer = null;
	/**
	 * What went out last of each cursor of a room, newest first, while answers go
	 * out. Null when a note or a removal since has made it wrong.
	 * @type {Array<{ seq: number, item: { key: string, data: any } }> | null}
	 */
	let newest = null;

	function openFeed(topic) {
		let feed = feeds.get(topic);
		if (!feed) feeds.set(topic, feed = { reporters: 0, owed: new Map(), remote: new Map(), platform: null });
		return feed;
	}
	function closeIdleFeed(topic, feed) {
		// A delivery callback may have closed this one and opened another.
		if (feed.reporters === 0 && feed.owed.size === 0 && feeds.get(topic) === feed) feeds.delete(topic);
	}

	/** Record that a subscriber stopped reporting a viewport. Counted with culling on only. */
	function dropReporter(topic) {
		if (!viewportEnabled) return;
		const feed = feeds.get(topic);
		feed.reporters--;
		closeIdleFeed(topic, feed);
	}

	/**
	 * Send `ws` what it missed: at once when its visible part has changed, and
	 * otherwise when its buffer is free, for which there is no event.
	 */
	function owe(topic, ws, view, delay = view.at + OWED_MS - monotonicNow()) {
		openFeed(topic).owed.set(ws, view);
		owing.add(topic);
		armOwed(delay);
	}
	function armOwed(delay) {
		if (oweTimer !== null) return;
		oweTimer = setTimer(sendOwed, Math.max(0, delay));
		oweTimer?.unref?.();
	}

	/** Forget cursors of a worker that ended without a word, when the clients do. */
	function dropSilent(remote) {
		const oldest = monotonicNow() - 3 * ROSTER_INTERVAL;
		for (const [key, { heard }] of remote) if (heard < oldest) remote.delete(key);
	}

	/** Every noted cursor that moved after flush `seen`. */
	function missedSince(topic, feed, seen) {
		if (newest === null) {
			newest = [];
			const note = ({ out }, key) => { if (out?.feed === feed) newest.push({ seq: out.seq, item: { key, data: out.data } }); };
			topics.get(topic)?.forEach(note);
			dropSilent(feed.remote);
			feed.remote.forEach(note);
			newest.sort((a, b) => b.seq - a.seq);
		}
		const missed = [];
		for (const { seq, item } of newest) {
			if (seq <= seen) break;
			missed.push(item);
		}
		return missed;
	}

	function sendOwed() {
		oweTimer = null;
		const now = monotonicNow();
		let wait = Infinity;
		for (const topic of owing) {
			const feed = feeds.get(topic);
			if (!feed) { owing.delete(topic); continue; }
			const tap = TOPIC_PREFIX + topic;
			const platform = roomPlatforms.get(topic) ?? feed.platform;
			newest = null;
			for (const [ws, view] of feed.owed) {
				let subscribed = false;
				try { subscribed = ws.isSubscribed(tap); } catch { /* closed */ }
				if (platform && subscribed) {
					const due = view.at + OWED_MS - now;
					if (due > 0 || (bpEnabled && platform.bufferedAmount(ws) > bpMaxBufferedBytes)) {
						wait = Math.min(wait, due > 0 ? due : OWED_MS / 2);
						continue;
					}
					// All that moved, also what is out of sight now: the viewer may
					// still have it where it was before.
					const missed = missedSince(topic, feed, view.seen);
					view.at = now;
					view.seen = walkSeq;
					// Before the send, a delivery callback can make a new debt.
					feed.owed.delete(ws);
					// Held back before, but not saved.
					if (lookupViewport(ws, topic) !== null) culledEntriesDropped -= missed.length;
					try { emitPositions(ws, tap, missed, platform); }
					catch { /* A failed ephemeral frame must not terminate the process. */ }
				} else feed.owed.delete(ws);
			}
			// A callback may have ended this feed and begun another.
			if (feed.owed.size === 0 && feeds.get(topic) === feed) {
				owing.delete(topic);
				closeIdleFeed(topic, feed);
			}
		}
		newest = null;
		if (wait < Infinity) armOwed(wait);
	}

	// Registry removal also runs when a base-topic withdrawal removes only its
	// derived tap, before the application unsubscribe hook would run.
	function releaseViewport(state, topic) {
		const views = state?.views;
		if (!views) return;
		if (topic === null) {
			for (const held of views.keys()) dropReporter(held);
		} else {
			if (!views.delete(topic)) return;
			dropReporter(topic);
			if (views.size) return;
		}
		state.views = null;
		viewportsReported--;
	}

	/**
	 * Whether a flush for `topic` must take the per-subscriber walk: always when
	 * backpressure is on (it needs per-socket queue checks), and when culling is
	 * on only while a viewer reports a visible part or is owed positions.
	 * @param {string} topic
	 */
	function topicNeedsWalk(topic) {
		return bpEnabled || feeds.has(topic);
	}

	/**
	 * Single tracker-wide timer. Always points at the next earliest topic
	 * deadline (or null when idle). Replaces the previous per-topic
	 * setTimeout pattern: N pending timers -> 1 pending timer regardless
	 * of topic count. Scheduling cost is O(dirty topics), not O(active
	 * topics).
	 * @type {ReturnType<typeof setTimeout> | null}
	 */
	let tickTimer = null;
	/** When `tickTimer` is due. In the past when a flush took longer than its cycle. */
	let tickAt = 0;
	/** The timer runs only to see how late the event loop is, nothing waits for it. */
	let tickIdle = false;

	/**
	 * Drift accounting for `stats()`: how much later than `tickAt` each run of
	 * the timer was.
	 */
	let driftSum = 0;
	let driftCount = 0;
	let driftMax = 0;
	let flushCount = 0;

	/**
	 * Per-subscriber-walk observability (lifetime counters, like `flushCount`).
	 * `perSubscriberFlushes` is how many flushes took the per-subscriber walk
	 * rather than the shared frame; `bpSkips` is how often the backpressure cap
	 * bit. Counts only - no topic names, keys, or coordinates.
	 */
	let perSubscriberFlushes = 0;
	let bpSkips = 0;
	let culledEntriesDropped = 0;
	// Lifetime count of moves the jitter filter dropped at ingest (minMove). Lets
	// an operator confirm the filter is firing, the way bpSkips/culledEntriesDropped
	// do for the fan-out reducers. Count only - no keys or coordinates.
	let jitterDropped = 0;
	// Lifetime count of cursor positions a tick held back for a later tick
	// because the topic had more than maxMovers pending.
	let moversDeferred = 0;

	/**
	 * Per-flush scratch and spatial culler, reused every flush so the
	 * per-subscriber walk allocates no new collections per flush. Factory-closure
	 * scoped (one set per tracker) so two trackers in one runtime never alias
	 * each other's scratch.
	 */
	const {
		flushItems,
		flushAt,
		alwaysVisible,
		buildFlushCells,
		releaseFlushCells,
		cullDirect,
		cullIndexed,
		clearScratch
	} = createViewportCuller(viewportCell, viewportPadding);
	/** @type {any[]} */
	const flushEntries = [];
	let inDeliver = false;
	/**
	 * What a delivery callback caused while a walk was sending, in order: a move
	 * needs the walk of its own, and everything else must not overtake it.
	 * @type {Array<() => void>}
	 */
	const afterWalk = [];
	function runAfterWalk() {
		// One round at a time: a callback that moves a cursor on each delivery
		// must not hold the event loop.
		for (const run of afterWalk.splice(0)) {
			try { run(); } catch { /* A failed ephemeral frame must not stop the others. */ }
		}
		if (afterWalk.length > 0) setTimer(runAfterWalk, 0);
		else inDeliver = false;
	}

	/**
	 * Get or create ws state and return the connection key + user data.
	 * @param {any} ws
	 * @returns {{ key: string, user: any, topics: Set<string> }}
	 */
	function getWsState(ws) {
		let state = wsState.get(ws);
		if (!state) {
			if (wsState.size >= maxConnections) {
				const oldest = wsState.keys().next().value;
				if (oldest !== undefined) removeConnection(oldest);
			}
			let userData = {};
			if (typeof ws.getUserData === 'function') {
				// Closed-WS race: caller may reach here after an `await`
				// that outlasted the socket; getUserData throws on a
				// freed handle. Fall back to an empty userData rather
				// than crashing the worker.
				try { userData = ws.getUserData(); } catch { userData = {}; }
			}
			state = {
				// Draw once when tracking starts or restarts after eviction. Moves and
				// the negotiated cursor dictionary reuse this opaque 96-bit key.
				key: Buffer.from(runtimeRandomBytes(12)).toString('base64url'),
				user: select(userData),
				topics: new Set(),
				views: null
			};
			containRejection(state.user, 'cursor select');
			wsState.set(ws, state);
			// A connection that may no longer move its cursor on a topic loses it
			// there, by whatever path the membership went.
			state.stopWatch = observeSubscriptionRemovals(ws, removed => {
				if (removed === null) return releaseViewport(state, null);
				const prefix = [MOVE_PREFIX, TOPIC_PREFIX].find(each => removed.startsWith(each)) ?? '';
				const topic = removed.slice(prefix.length);
				if (prefix !== MOVE_PREFIX) releaseViewport(state, topic);
				if (prefix && !holds(ws, prefix === MOVE_PREFIX ? TOPIC_PREFIX : MOVE_PREFIX, topic)) removeCursor(state, topic);
			});
		}
		return state;
	}

	/**
	 * Drop the topic's coalesce state. The single tracker-wide tickTimer is
	 * left alone (it self-cancels on the next tick when `dirtyTopics` is
	 * empty); we just remove this topic from both the flush map and the
	 * dirty set so the next tick skips it.
	 * @param {string} topic
	 */
	function clearTopicFlush(topic) {
		topicFlush.delete(topic);
		dirtyTopics.delete(topic);
	}

	/**
	 * Broadcast a cursor wire event. Routes through the binary `publishWire`
	 * path when a codec is configured AND the platform supports it (production /
	 * dev / test-server); otherwise falls back to the JSON `publish` - so the
	 * unit-test mock platform and `binary: false` both keep the exact JSON shape.
	 * @param {string} fullTopic - the channel name, already TOPIC_PREFIX-scoped
	 * @param {string} event
	 * @param {any} data
	 * @param {import('../../index.js').Platform} platform
	 */
	function emit(fullTopic, event, data, platform) {
		if (inDeliver) afterWalk.push(() => emitNow(fullTopic, event, data, platform));
		else emitNow(fullTopic, event, data, platform);
	}
	function emitNow(fullTopic, event, data, platform) {
		// `seq: false` declares this lane's ordering contract to the cluster
		// sequence guard: cursor frames are ephemeral last-write-wins state
		// re-established by snapshot on (re)connect, so they make no monotonic
		// promise and must not consume per-worker topic counters that would
		// fork across a multi-worker relay.
		if (wireCodec && typeof platform.publishWire === 'function') {
			registerWireCodecOnce(platform);
			platform.publishWire(fullTopic, event, data, wireCodec, { seq: false });
		} else {
			// `compress: false` keeps the 60 Hz cursor hot path uncompressed even on
			// the JSON fallback (binary: false, or a platform without publishWire) -
			// per-message deflate CPU scales per subscriber and would dominate here.
			platform.publish(fullTopic, event, data, { compress: false, seq: false });
		}
	}

	/**
	 * Single-target variant of {@link emit} (snapshot catalog + positions).
	 * @param {any} ws
	 * @param {string} fullTopic
	 * @param {string} event
	 * @param {any} data
	 * @param {import('../../index.js').Platform} platform
	 */
	function emitTo(ws, fullTopic, event, data, platform) {
		if (wireCodec && typeof platform.sendWire === 'function') {
			registerWireCodecOnce(platform);
			platform.sendWire(ws, fullTopic, event, data, wireCodec);
		} else {
			platform.send(ws, fullTopic, event, data, { compress: false });
		}
	}

	/**
	 * Emit `join` for a (ws, topic) pair the first time the ws moves on
	 * the topic. Broadcast (not single-target) so existing subscribers
	 * pick up the new user before any position frames arrive.
	 */
	function emitJoin(topic, key, user, platform) {
		emit(TOPIC_PREFIX + topic, EVENTS.JOIN, { key, user, renew: true }, platform);
	}

	/**
	 * Publish a single-mover position update.
	 * @param {string} topic
	 * @param {string} key
	 * @param {any} data
	 * @param {import('../../index.js').Platform} platform
	 */
	function doBroadcast(topic, key, data, platform) {
		emit(TOPIC_PREFIX + topic, EVENTS.UPDATE, { key, data }, platform);
	}

	/**
	 * Flush all coalesced entries for a topic. One entry -> `update`,
	 * many entries -> single `bulk` array.
	 *
	 * When a per-subscriber reducer is enabled the flush switches to a walk
	 * over the topic's subscribers (see {@link deliverFlush}); otherwise it
	 * takes the unchanged shared-frame path so the zero-config deployment keeps
	 * the single fan-out and pays nothing.
	 * @param {string} topic
	 * @param {Map<string, { data: any, platform: any }>} dirty
	 */
	function flushDirty(topic, dirty) {
		if (dirty.size === 0) return;
		flushCount++;
		if (perSubscriberWalk && topicNeedsWalk(topic)) {
			let platform = null;
			for (const v of dirty.values()) { platform = v.platform; break; }
			if (!platform) return;
			if (typeof platform.forEachSubscriber === 'function') {
				deliverFlush(topic, dirty, platform);
			} else {
				// Minimal or older host without the per-subscriber primitive:
				// degrade to the shared frame rather than throw.
				legacyEmit(topic, dirty, platform);
			}
			return;
		}
		if (dirty.size === 1) {
			const [k, v] = dirty.entries().next().value;
			doBroadcast(topic, k, v.data, v.platform);
			return;
		}
		const entries = [];
		let flushPlatform = null;
		for (const [k, v] of dirty) {
			entries.push({ key: k, data: v.data });
			flushPlatform = v.platform;
		}
		if (flushPlatform) {
			emit(TOPIC_PREFIX + topic, EVENTS.BULK, entries, flushPlatform);
		}
	}

	/**
	 * Per-subscriber flush walk. Used when a per-subscriber reducer (backpressure,
	 * culling) is enabled. Materializes the flush's entries once into shared scratch, then
	 * walks the topic's subscribers via `platform.forEachSubscriber`, skipping any
	 * whose queued bytes exceed the backpressure cap, and sends each survivor the
	 * frame via the per-target `emitTo` (which keeps the binary-wire / JSON split
	 * and swallows the closed-WS race). A single-entry frame is an `update`,
	 * multiple is a `bulk` - byte-identical to the shared-frame path, so an
	 * existing client merges a thinned stream exactly as it merges a normal one.
	 * @param {string} topic
	 * @param {Map<string, { data: any, platform: any }>} dirty
	 * @param {import('../../index.js').Platform} platform
	 */
	function deliverFlush(topic, dirty, platform) {
		// The walks share their scratch, so only one runs at a time.
		if (inDeliver) {
			afterWalk.push(() => {
				try { walk(topic, dirty, platform); } catch { forgetPositions(topic, dirty); }
			});
			return;
		}
		inDeliver = true;
		try { walk(topic, dirty, platform); }
		finally { runAfterWalk(); }
	}

	/**
	 * @param {string} topic
	 * @param {Map<string, { data: any }>} dirty
	 * @param {any} platform
	 * @param {Map<string, any>} [remote] - the notes, when another worker has sent the moves
	 */
	function walk(topic, dirty, platform, remote) {
		const seq = ++walkSeq;
		const feed = feeds.get(topic);
		const entries = remote ?? topics.get(topic);
		let sent = false;
		try {
			flushItems.length = flushEntries.length = 0;
			if (viewportEnabled) flushAt.length = alwaysVisible.length = 0;
			for (const [k, v] of dirty) {
				const entry = entries?.get(k);
				if (!entry) continue; // left before a queued walk came to it
				flushItems.push({ key: k, data: v.data });
				flushEntries.push(entry);
				if (viewportEnabled) {
					const pos = finitePosition(v.data);
					const x = pos ? pos.x : NaN;
					const y = pos ? pos.y : NaN;
					const out = feed !== undefined && entry.out?.feed === feed ? entry.out : null;
					// Before its first flush nobody has it anywhere else.
					const wasX = out === null ? NaN : out.seq > 0 ? out.x : x;
					const wasY = out === null ? NaN : out.seq > 0 ? out.y : y;
					flushAt.push(x, y, wasX, wasY);
					if (x !== x || wasX !== wasX) alwaysVisible.push(flushItems.length - 1);
				}
			}
			const n = flushItems.length;
			if (n === 0) return;
			const fullTopic = TOPIC_PREFIX + topic;
			// The other workers know what their viewers see.
			if (!remote) workerRelay.send?.(fullTopic, n === 1 ? EVENTS.UPDATE : EVENTS.BULK, n === 1 ? flushItems[0] : flushItems, receiver.key);
			const indexed = viewportEnabled && n >= INDEX_CROSSOVER;
			if (indexed) buildFlushCells(n);
			platform.forEachSubscriber(fullTopic, (ws) => {
				if (bpEnabled && platform.bufferedAmount(ws) > bpMaxBufferedBytes) {
					bpSkips++;
					if (!feeds.get(topic)?.owed.has(ws)) {
						owe(topic, ws, lookupViewport(ws, topic) ?? { seen: seq - 1, at: -Infinity }, OWED_MS / 2);
					}
					return;
				}
				let slice = flushItems;
				if (viewportEnabled) {
					const rect = lookupViewport(ws, topic);
					// A non-reporter (null rect) is whole-board and never culled.
					if (rect !== null) slice = indexed ? cullIndexed(rect) : cullDirect(rect);
				}
				const len = slice.length;
				// Count entries withheld by the cull, including when the whole
				// slice is culled away (an empty frame is not sent at all).
				if (slice !== flushItems) culledEntriesDropped += n - len;
				emitPositions(ws, fullTopic, slice, platform);
			});
			perSubscriberFlushes++;
			if (indexed) releaseFlushCells();
			sent = true;
		} finally {
			// Read again, a viewer over the limit may just have opened it.
			const open = feeds.get(topic);
			if (open) {
				newest = null;
				// After a failed walk nobody knows who has the position.
				const placed = sent && viewportEnabled;
				for (let i = 0; i < flushEntries.length; i++) {
					noteSent(flushEntries[i], open, seq, flushItems[i].data, placed ? flushAt[4 * i] : NaN, placed ? flushAt[4 * i + 1] : NaN);
				}
			}
		}
	}

	const limit = (bpEnabled ? bpMaxBufferedBytes : '') + '/';
	/** What this tracker does with frames of other workers. */
	const receiver = {
		key: '',
		claim(tap, key) {
			// The key of an application's own relayCoalesced() can look like one of these.
			if (!tap.startsWith(TOPIC_PREFIX)) return 0;
			const holds = feeds.has(tap.slice(TOPIC_PREFIX.length));
			// One with the same limit does the same for a room in which nobody here
			// reports a viewport.
			return (holds ? 4 : 0) + (key === receiver.key ? 2 : key?.startsWith(limit) ? 1 : 0);
		},
		receive(tap, event, data, envelope, platform) {
			if (event === undefined) ({ event, data } = JSON.parse(envelope));
			const topic = tap.slice(TOPIC_PREFIX.length);
			const now = monotonicNow();
			const feed = openFeed(topic);
			const { remote } = feed;
			feed.platform = platform;
			const moves = event === EVENTS.UPDATE ? [data] : event === EVENTS.BULK ? data : null;
			if (moves !== null) {
				const dirty = new Map();
				for (const { key, data } of moves) {
					const entry = remote.get(key);
					if (entry) entry.heard = now;
					else remote.set(key, { out: null, heard: now });
					dirty.set(key, { data });
				}
				// Between two rounds of runAfterWalk() that timer goes on with the rest.
				const waiting = inDeliver;
				inDeliver = true;
				try { walk(topic, dirty, platform, remote); }
				catch { /* A failed ephemeral frame must not terminate the process. */ }
				finally { if (!waiting) runAfterWalk(); }
			} else if (event === EVENTS.JOIN) {
				remote.set(data.key, { out: { feed, seq: 0, data: undefined, x: NaN, y: NaN }, heard: now });
			} else if (event === EVENTS.REMOVE) {
				remote.delete(data.key);
				newest = null;
			} else if (event === 'roster') {
				for (const { key } of data) {
					const entry = remote.get(key);
					if (entry) entry.heard = now;
				}
			}
			closeIdleFeed(topic, feed);
			return moves !== null;
		}
	};
	if (perSubscriberWalk) {
		// Every worker makes the same trackers, normally in the same order.
		receiver.key = limit + ++workerRelay.made;
		// Also without connections: a viewer that platform.subscribe put on the
		// channel is not known here.
		workerRelay.receivers.add(new WeakRef(receiver));
	}

	/** Send positions to one viewer: one as `update`, several as `bulk`, none as nothing. */
	function emitPositions(ws, tap, list, platform) {
		if (list.length === 0) return;
		if (list.length === 1) emitTo(ws, tap, EVENTS.UPDATE, list[0], platform);
		else emitTo(ws, tap, EVENTS.BULK, list, platform);
	}

	/** Note what of a cursor went out last. With NaN as its place it may be on any screen. */
	function noteSent(entry, feed, seq, data, x, y) {
		const { out } = entry;
		if (!out) { entry.out = { feed, seq, data, x, y }; return; }
		out.feed = feed;
		out.seq = seq;
		out.data = data;
		out.x = x;
		out.y = y;
	}

	/**
	 * Read a subscriber's viewport rect for a topic. Missing or released
	 * reports return null, so the subscriber receives the whole board.
	 * Does not create `wsState`.
	 * @param {any} ws
	 * @param {string} topic
	 * @returns {{ x: number, y: number, w: number, h: number, zoom: number, seen: number, at: number } | null}
	 */
	function lookupViewport(ws, topic) {
		return wsState.get(ws)?.views?.get(topic) ?? null;
	}

	/**
	 * Shared-frame fallback used when a per-subscriber reducer is enabled but the
	 * platform does not expose `forEachSubscriber` (a minimal or older host, or
	 * the unit-test mock). Reproduces today's shared-frame shape so enabling an
	 * option on such a host degrades to no reduction rather than throwing.
	 * @param {string} topic
	 * @param {Map<string, { data: any, platform: any }>} dirty
	 * @param {import('../../index.js').Platform} platform
	 */
	function legacyEmit(topic, dirty, platform) {
		if (dirty.size === 1) {
			const [k, v] = dirty.entries().next().value;
			doBroadcast(topic, k, v.data, platform);
			return;
		}
		const entries = [];
		for (const [k, v] of dirty) entries.push({ key: k, data: v.data });
		emit(TOPIC_PREFIX + topic, EVENTS.BULK, entries, platform);
	}

	/** A failed ephemeral frame must not stop other topics or the timer. */
	function flushMovers(topic, batch) {
		try { flushDirty(topic, batch); }
		catch { forgetPositions(topic, batch); }
	}

	/** Nobody saw these positions, so minMove must not measure from them. */
	function forgetPositions(topic, batch) {
		const entries = topics.get(topic);
		for (const key of batch.keys()) {
			const entry = entries?.get(key);
			if (entry) entry.lastSentPos = undefined;
		}
	}

	/**
	 * Scheduler tick. Walks `dirtyTopics`, flushes any topic whose deadline
	 * (`lastFlush + topicThrottleMs`) has passed, and re-arms `tickTimer`
	 * for the next earliest pending deadline. Topics whose deadline has
	 * not yet passed stay in `dirtyTopics` for the next tick.
	 *
	 * Target-anchored advance: on flush, `lastFlush` is set to the deadline
	 * (not the actual fire time) so a single late tick does not compound
	 * drift on subsequent cycles. If we fell behind by more than one cycle
	 * (event loop saturation > `topicThrottleMs`), `lastFlush` resets to
	 * `now` to avoid queueing phantom catch-up fires.
	 */
	function tick() {
		const now = monotonicNow();
		const drift = Math.max(0, now - tickAt);
		driftSum += drift;
		driftCount++;
		if (drift > driftMax) driftMax = drift;
		let nextDeadline = Infinity;
		let nextCheck = Infinity;

		// tickTimer stays set meanwhile, so an update made during a publish arms
		// no second timer. It puts its topic back in dirtyTopics, behind this loop.
		for (const topic of dirtyTopics) {
			const state = topicFlush.get(topic);
			if (!state) { dirtyTopics.delete(topic); continue; }
			if (state.dirty.size === 0) {
				dirtyTopics.delete(topic);
				continue;
			}
			const deadline = state.lastFlush + topicThrottleMs;
			if (deadline <= now) {
				state.lastFlush = now - deadline < topicThrottleMs ? deadline : now;
				nextCheck = Math.min(nextCheck, state.lastFlush + topicThrottleMs);
				if (state.dirty.size <= maxMovers) {
					const batch = state.dirty;
					// Never cleared and used again: V8 links the dropped table of a Map
					// to the next one, which would keep every payload until a major
					// garbage collection.
					state.dirty = new Map();
					dirtyTopics.delete(topic);
					flushMovers(topic, batch);
				} else {
					// Deliver the movers that have waited longest. A pending
					// mover keeps its place when it moves again (Map set on an
					// existing key), so every mover reaches the front.
					const batch = new Map();
					// The others move to a new Map as well, but only in a short queue:
					// copying a long one in every flush costs more than it frees.
					const rest = state.dirty.size <= 2 * maxMovers ? new Map() : null;
					for (const [k, v] of state.dirty) {
						if (batch.size < maxMovers) batch.set(k, v);
						else if (rest === null) break;
						else rest.set(k, v);
					}
					if (rest === null) for (const k of batch.keys()) state.dirty.delete(k);
					else state.dirty = rest;
					moversDeferred += state.dirty.size;
					flushMovers(topic, batch);
					const next = state.lastFlush + topicThrottleMs;
					if (next < nextDeadline) nextDeadline = next;
				}
			} else if (deadline < nextDeadline) {
				nextDeadline = deadline;
			}
		}

		// A clear() during a publish has ended it; an update after that armed one of
		// its own.
		if (tickTimer === null) return;
		clearTimer(tickTimer);
		// Once more after the last flush: a loop that is busy until then would
		// arm the next flush too late to be seen as late.
		tickIdle = dirtyTopics.size === 0 || nextDeadline === Infinity;
		tickAt = tickIdle ? nextCheck : nextDeadline;
		tickTimer = tickAt === Infinity
			? null // idle until the next broadcast()
			: setTimer(tick, Math.max(0, tickAt - monotonicNow()));
	}

	/** @param {number} at - when the flush is due @param {number} now */
	function armTick(at, now) {
		const idle = tickIdle;
		tickIdle = false;
		if (tickTimer !== null) {
			// An overdue one runs next anyway, and says by how much.
			if (!idle || tickAt === at || tickAt <= now) return;
			clearTimer(tickTimer);
		}
		tickAt = at;
		tickTimer = setTimer(tick, at - now);
	}

	/**
	 * Route a broadcast through the per-topic coalesce window when
	 * `topicThrottle` is enabled, or publish immediately when disabled.
	 *
	 * Every broadcast appends to `dirty` and arms (or shares) the
	 * tracker-wide tick timer. When the cadence window has already
	 * elapsed since the last flush, the tick is armed at delay 0 so it
	 * fires on the next event-loop iteration; otherwise it is armed at
	 * the remaining window time. Either way, the actual fanout happens
	 * inside `tick()`, never synchronously.
	 *
	 * Why no synchronous leading-edge fire: uWS dispatches each WS
	 * message as its own JS task. Microtasks drain at the C++ <-> JS
	 * boundary between tasks, so a `queueMicrotask`-deferred flush
	 * (previous design) runs BEFORE the next socket's message handler -
	 * cross-socket coalescing window is zero, and every "first message
	 * of a new cadence slot" from any socket fires alone as a single-
	 * cursor UPDATE. Going through the tick timer instead schedules a
	 * macrotask, which is dequeued only after the poll phase processes
	 * every ready message on every socket. All messages dispatched in
	 * the same loop iteration end up in one flush.
	 *
	 * Latency cost: the first cursor on an idle topic waits up to
	 * `topicThrottleMs` (one cycle) before its frame leaves. At the
	 * default 16 ms / 60 Hz this is one frame-budget; at 8 ms / 125 Hz
	 * it is half a frame. Below the perceptual floor for cursor.
	 */
	function broadcast(topic, key, data, platform) {
		if (topicThrottleMs <= 0) {
			// The immediate path bypasses the coalesce window entirely, so the
			// per-subscriber walk must engage here too or backpressure/culling
			// silently no-op for `topicThrottle: 0` apps. Route a single mover
			// through the same walk via a one-entry view.
			if (perSubscriberWalk && topicNeedsWalk(topic) && typeof platform.forEachSubscriber === 'function') {
				deliverFlush(topic, new Map([[key, { data, platform }]]), platform);
			} else {
				doBroadcast(topic, key, data, platform);
			}
			return;
		}

		let state = topicFlush.get(topic);
		if (!state) {
			// Anchor lastFlush one full cycle in the past so the first
			// broadcast on a fresh topic is treated as "cycle ready" and
			// schedules the tick at delay 0.
			state = { dirty: new Map(), lastFlush: monotonicNow() - topicThrottleMs };
			topicFlush.set(topic, state);
		}
		state.dirty.set(key, { data, platform });
		dirtyTopics.add(topic);

		const now = monotonicNow();
		armTick(Math.max(now, state.lastFlush + topicThrottleMs), now);
	}

	/**
	 * Why `topic` cannot name a cursor room, or null: the bounds `update`
	 * applies, the tap-recursion guard and the frame-safety check.
	 * @param {unknown} topic
	 * @returns {string | null}
	 */
	function invalidTopicReason(topic) {
		if (typeof topic !== 'string') return 'topic must be a string';
		if (topic.length === 0 || topic.length > maxTopicLength) return 'topic must be 1-' + maxTopicLength + ' characters';
		// A tap this plugin minted must never satisfy authorization for a
		// client-supplied internal name and create `__cursor:__cursor:...`.
		if (topic.startsWith('__')) return 'topic must not start with "__"';
		try { assertSafeTopic(topic); } catch { return 'topic must not contain quotes, backslashes, or control characters'; }
		return null;
	}

	/**
	 * Authorize `topic`, subscribe the socket to its tap channel and send the
	 * snapshot, or only its own key when it asked to move without the frames.
	 * Resolves to null once the socket holds the tap, or in the hook of a subscribe
	 * that has been withdrawn, which gets nothing. Otherwise to the refusal:
	 * the check's denial reason (FORBIDDEN when it gives none or the Platform
	 * cannot check), RATE_LIMITED at the subscription cap, or WS_CLOSED when the
	 * socket is gone. Authorization runs first, so a refused socket is never
	 * subscribed.
	 *
	 * Two revocations cancel it while the check is parked: a
	 * `platform.unsubscribe` of the base topic (the derived-subscribe guard) and
	 * a `detach` or `platform.unsubscribe` of the tap itself (the tap's own
	 * in-flight record, tombstoned by the unsubscribe). A cancelled attempt
	 * subscribes nothing and answers FORBIDDEN, as a revoked
	 * `platform.subscribe` does.
	 * @param {any} ws
	 * @param {string} topic
	 * @param {any} platform
	 * @param {{ requireGrant: true, tap: string } | undefined} check
	 * @param {boolean} [limited] - a client asked: wait for the snapshot limit
	 * @param {string} [prefix] - what the socket is subscribed to, the tap by default
	 * @returns {Promise<string | null>}
	 */
	async function admitTap(ws, topic, platform, check, limited = false, prefix = TOPIC_PREFIX) {
		if (!platform || typeof platform.checkSubscribe !== 'function') return 'FORBIDDEN';
		const tap = prefix + topic;
		try { ws.getUserData(); } catch { return 'WS_CLOSED'; }
		let reason = null;
		let refusedInstall = false;
		// Named after the tap, so the two kinds do not replace each other in the queue.
		const request = tap.slice(TOPIC_PREFIX.length);
		let passed = false;
		// The tap's own pending lane, with the install inside it: a detach
		// (trackedUnsubscribe of the tap) or a revocation of the base topic at
		// any point before the lane closes cancels the attach, and the lane
		// releases a tap it already installed.
		const { allowed, live, withdrawn } = await pendingSubscribe(ws, tap, async ({ cancelled, install }) => {
			const authorized = await authorizeDerivedSubscribe(ws, topic, async () => {
				if (limited && snapshots && (reason = await snapshots.request(ws, request)) !== null) return reason;
				passed = limited;
				reason = await platform.checkSubscribe(ws, topic, check);
				return reason;
			}, { runsHook: check === undefined });
			// A detach, or a revocation of the base topic, since the lane
			// opened: nothing is installed.
			if (!authorized || cancelled()) return false;
			// Tracked: the native subscribe alone would deliver JSON publishes
			// (uWS fans those out itself) but silently miss every binary
			// publishWire frame, whose per-subscriber walk reads the
			// connection's subscription registry rather than asking uWS.
			// The answer goes out in the same step, before a revocation can land.
			if (install()) {
				if (prefix === MOVE_PREFIX) sendSelf(ws, topic, platform);
				else sendBurst(platform, ws, () => sendSnapshot(ws, topic, platform));
				return true;
			}
			refusedInstall = true;
			return false;
		}, { inHook: !limited });
		if ((allowed && live) || withdrawn) return null;
		if (passed) snapshots?.unserved(ws, request);
		const closed = () => {
			if (typeof ws.getBufferedAmount !== 'function') return false;
			try { ws.getBufferedAmount(); return false; } catch { return true; }
		};
		// A refused tracked subscribe is a closed socket, a refused topic name, or the cap.
		if (refusedInstall) return closed() ? 'WS_CLOSED' : 'RATE_LIMITED';
		if (!allowed && typeof reason === 'string') return reason;
		return closed() ? 'WS_CLOSED' : 'FORBIDDEN';
	}

	/**
	 * Send a socket its own roster key, ahead of the roster it appears in
	 * (or will appear in on its first move). getWsState only allocates
	 * the connection key - the join broadcast still keys off
	 * `state.topics` on the first move - so a pure viewer is never
	 * announced to others by snapshotting. Snapshot-then-move keeps one
	 * identity: the key handed out here is the key the later join
	 * broadcasts. A connection that asked without the frames learns here that
	 * the server understood.
	 */
	function sendSelf(ws, topic, platform, feed = false) {
		emitTo(ws, TOPIC_PREFIX + topic, EVENTS.YOU, { key: getWsState(ws).key, ...(!feed && { feed }) }, platform);
	}

	/**
	 * Send the `time` + `you` + `catalog` + `bulk` snapshot to one socket
	 * that holds the tap.
	 * @param {any} ws
	 * @param {string} topic
	 * @param {any} platform
	 */
	function sendSnapshot(ws, topic, platform) {
		// Server time first, so the requester's clock estimator is seeded
		// before the first stamped position frame and the request/reply
		// round trip is measurable. Rides the codec's JSON fallback (the
		// codec declines the event), so it is an additive envelope an
		// older client's merge ignores as an unknown event.
		emitTo(ws, TOPIC_PREFIX + topic, EVENTS.TIME, { t: wallEpoch() }, platform);
		sendSelf(ws, topic, platform, true);
		const topicMap = topics.get(topic);
		// A host that cannot walk its viewers keeps no notes.
		const feed = typeof platform.forEachSubscriber === 'function' ? feeds.get(topic) : undefined;
		const dirty = topicFlush.get(topic)?.dirty;
		const catalog = [];
		const positions = [];
		if (topicMap) {
			for (const [key, entry] of topicMap) {
				catalog.push({ key, user: entry.user, renew: true });
				// As everybody else has it, so that culling knows where this viewer has
				// it too. A newer position follows with its flush.
				const { out } = entry;
				// What waits for its flush can be older than the latest move. The other
				// way round this viewer would see the cursor go back.
				if (feed === undefined || out?.feed !== feed) positions.push({ key, data: (dirty?.get(key) ?? entry).data });
				else if (out.seq > 0) positions.push({ key, data: out.data });
			}
		}
		if (feed) {
			dropSilent(feed.remote);
			for (const [key, { out }] of feed.remote) if (out?.seq > 0) positions.push({ key, data: out.data });
			const view = lookupViewport(ws, topic);
			if (view) view.seen = walkSeq;
			feed.owed.delete(ws);
			closeIdleFeed(topic, feed);
		}
		emitTo(ws, TOPIC_PREFIX + topic, EVENTS.CATALOG, catalog, platform);
		emitTo(ws, TOPIC_PREFIX + topic, EVENTS.BULK, positions, platform);
	}

	/**
	 * The observer lane shared by the `cursor-snapshot` frame and a wire
	 * subscribe to `__cursor:{topic}`: resolves to null after the tap is
	 * installed and the snapshot sent, or to the refusal reason.
	 * @param {any} ws
	 * @param {unknown} topic
	 * @param {any} platform
	 * @param {boolean} [limited]
	 * @param {boolean} [feed] - false for a connection that only moves its own cursor
	 * @returns {Promise<string | null>}
	 */
	async function observe(ws, topic, platform, limited = false, feed = true) {
		if (invalidTopicReason(topic) !== null) return 'INVALID_TOPIC';
		const room = /** @type {string} */ (topic);
		const refused = await admitTap(ws, room, platform, observerCheck(room), limited, feed ? TOPIC_PREFIX : MOVE_PREFIX);
		return refused === 'WS_CLOSED' ? 'FORBIDDEN' : refused;
	}

	/** The data of the last move that a connection made in a room, if its cursor is there. */
	const lastMove = (ws, topic) => topics.get(topic)?.get(wsState.get(ws)?.key)?.data;

	function forgetRoom(topic) {
		topics.delete(topic);
		newest = null;
		roomPlatforms.delete(topic);
		clearTopicFlush(topic);
		if (!topics.size) {
			if (rosterTimer !== null) {
				clearTimer(rosterTimer);
				rosterTimer = null;
			}
			rosterSweep = null;
		}
	}

	// Removals are best effort. A closing or wrapped transport can throw;
	// every local timer, membership and registry entry must still be freed.
	function publishRemoval(topic, key, platform) {
		try { emit(TOPIC_PREFIX + topic, EVENTS.REMOVE, { key }, platform); }
		catch { /* Observers reclaim this key when its confirmations expire. */ }
	}

	function removeRoom(topic) {
		const entries = topics.get(topic);
		const platform = roomPlatforms.get(topic);
		forgetRoom(topic);
		for (const [key, entry] of entries) {
			if (entry.timer) { trailingQueue.cancel(entry); entry.timer = null; }
			cancelSettle(entry);
			entry.memberships.delete(topic);
			publishRemoval(topic, key, platform);
		}
	}

	function scheduleRoster(delay = ROSTER_INTERVAL) {
		if (rosterTimer !== null) return;
		rosterTimer = setTimer(renewRoster, delay);
		rosterTimer?.unref?.();
	}

	/** @param {string} topic */
	function* renewRoom(topic) {
		const entries = topics.get(topic);
		if (!entries) return;
		try {
			const platform = roomPlatforms.get(topic);
			let users = [];
			let bytes = 0;
			let split = false;
			for (const [key, entry] of entries) {
				const member = { key, user: entry.user };
				let size;
				try { size = Buffer.byteLength(JSON.stringify(member)) + 1; }
				catch { continue; }
				if (users.length && (users.length === 64 || bytes + size > 16_384)) {
					emit(TOPIC_PREFIX + topic, 'roster', users, platform);
					users = [];
					bytes = 0;
					split = true;
					yield;
					if (topics.get(topic) !== entries) return;
					// This member did not fit in the earlier frame. It may have
					// left while the event loop served the next timer.
					if (entries.get(key) !== entry) continue;
				}
				users.push(member);
				bytes += size;
			}
			if (users.length) {
				emit(TOPIC_PREFIX + topic, 'roster', users, platform);
				if (split) yield;
			}
		} catch { /* Retry this room on the next renewal. */ }
	}

	function renewRoster() {
		rosterTimer = null;
		if (rosterSweep === null) {
			if (!topics.size) return;
			// Spread room counts across the renewal interval while retaining
			// the same cadence for a room that fits in one roster frame.
			const rooms = [...topics.keys()];
			const maxSlices = Math.floor(ROSTER_INTERVAL / ROSTER_SLICE_MIN_MS);
			const budget = Math.max(ROSTER_SLICE_ROOMS, Math.ceil(rooms.length / maxSlices));
			const sliceDelay = Math.floor(ROSTER_INTERVAL / Math.ceil(rooms.length / budget));
			rosterSweep = { rooms, index: 0, end: Math.min(budget, rooms.length), budget, sliceDelay, remainingDelay: sliceDelay, current: null };
		}
		const sweep = rosterSweep;
		for (; sweep.index < sweep.end; sweep.index++) {
			const room = sweep.current ??= renewRoom(sweep.rooms[sweep.index]);
			const { done } = room.next();
			if (rosterSweep !== sweep) return;
			if (!done) {
				// Let I/O drain after one frame of a dense room. Spend that
				// delay from the current slice so it keeps its renewal cadence.
				const delay = Math.max(1, Math.min(ROSTER_SLICE_MIN_MS, sweep.remainingDelay));
				sweep.remainingDelay = Math.max(0, sweep.remainingDelay - delay);
				scheduleRoster(delay);
				return;
			}
			sweep.current = null;
		}
		const delay = Math.max(1, sweep.remainingDelay);
		if (sweep.index === sweep.rooms.length) rosterSweep = null;
		else {
			sweep.end = Math.min(sweep.index + sweep.budget, sweep.rooms.length);
			sweep.remainingDelay = sweep.sliceDelay;
		}
		if (topics.size) scheduleRoster(delay);
	}

	/** Take one connection's cursor off one topic and tell the others. */
	function removeCursor(state, topic, platform) {
		if (!state?.topics.delete(topic)) return;
		const topicMap = topics.get(topic);
		const entry = topicMap?.get(state.key);
		if (!entry) return;
		const publisher = platform ?? roomPlatforms.get(topic);
		if (entry.timer) { trailingQueue.cancel(entry); entry.timer = null; }
		cancelSettle(entry);
		topicMap.delete(state.key);
		newest = null;
		if (topicMap.size === 0) forgetRoom(topic);
		else topicFlush.get(topic)?.dirty.delete(state.key);
		publishRemoval(topic, state.key, publisher);
	}

	function removeConnection(ws, platform = undefined) {
		snapshots?.close(ws);
		const state = wsState.get(ws);
		if (!state) return;
		for (const topic of state.topics) removeCursor(state, topic, platform);
		releaseViewport(state, null);
		state.stopWatch?.();
		wsState.delete(ws);
	}

	/** @type {CursorTracker} */
	const tracker = {
		update(ws, topic, data, platform) {
			// Reject malformed topic or oversized payload silently. Cursor
			// is best-effort fire-and-forget; a misbehaving client (or a
			// bug producing a giant `data` blob) gets its frame dropped
			// rather than throwing into the message hook. Legitimate
			// cursor moves are small ({x, y}-shaped, ~30 bytes) so the
			// 256/8192 caps are never reached in practice.
			if (typeof topic !== 'string' || topic.length === 0 || topic.length > maxTopicLength) return;
			let json;
			if (data !== undefined && data !== null) {
				let dataBytes;
				try {
					json = JSON.stringify(data);
					dataBytes = Buffer.byteLength(json);
				} catch {
					return;
				}
				if (dataBytes > maxDataBytes) return;
				// The byte cap does not bound DEPTH, and the two limits are far
				// apart: nesting costs about two bytes a level, so 8 KB of
				// client JSON reaches roughly 4000 levels while `structuredClone`
				// - which the cluster relay publishes through - overflows around
				// 1834. Stored, that blob is re-serialized on every read: it
				// throws out of `list()`, the documented SSR call, so every
				// render of the board 500s until the sender's socket closes, and
				// on the relay path it terminates the worker rather than dropping
				// one frame. Presence has bounded this since the same class was
				// found there; cursor takes client data on the identical path and
				// did not.
				if (exceedsDepth(data, MAX_PROJECTION_DEPTH)) return;
			}
			// Existing topic state proves the name was checked on its first update.
			let state = wsState.get(ws);
			if (!state) {
				assertSafeTopic(topic);
				state = getWsState(ws);
			}
			let topicMap = topics.get(topic);
			if (!topicMap) assertSafeTopic(topic);

			if (!topicMap) {
				if (topics.size >= maxTopics) {
					const oldest = topics.keys().next().value;
					if (oldest !== undefined) removeRoom(oldest);
				}
				topicMap = new Map();
				topics.set(topic, topicMap);
				roomPlatforms.set(topic, platform);
				scheduleRoster();
			}

			let entry = topicMap.get(state.key);
			if (!entry) {
				detachName(topic);
				state.topics.add(topic);
				// Tell the mover which roster key is its own BEFORE the join
				// broadcast announces that key to everyone (the mover included),
				// so the client can attribute the join - and every later frame -
				// to itself. Single-target and additive: the binary codec
				// declines the event, so it rides the JSON fallback even on a
				// binary-capable connection, and an older client's merge ignores
				// it as an unknown event. `state.topics` is the once-per-(ws,
				// topic) gate, the same one that gates the join itself.
				emitTo(ws, TOPIC_PREFIX + topic, EVENTS.YOU, { key: state.key }, platform);
				emitJoin(topic, state.key, state.user, platform);


				const feed = feeds.get(topic);
				entry = {
					topic, user: state.user, data, lastBroadcast: 0, timer: null, memberships: state.topics, json: undefined, unplaced: false, settled: false,
					// Number 0: nobody has it on screen yet.
					out: feed ? { feed, seq: 0, data: undefined, x: NaN, y: NaN } : null
				};
				topicMap.set(state.key, entry);
			}
			// The timers below must not keep the message this name was cut from.
			topic = entry.topic;
			const now = monotonicNow();

			// Jitter filter: drop a sub-threshold wobble before it reaches the
			// flush. Measured against the last BROADCAST position (`lastSentPos`,
			// set only on a real broadcast below) so repeated small moves never
			// accumulate into a delivered jump. A dropped move stays as entry.data
			// (so list()/snapshot() see the true position) and arms a debounced
			// settle timer so the final resting position is delivered once movement
			// stops - the cursor is never left stranded at a stale point. pos === null
			// (no usable coordinate) always passes through.
			let pos = null;
			if (minMove > 0) {
				entry.json = json;
				pos = finitePosition(data);
				if (
					pos && entry.lastSentPos &&
					!apart(pos.x, entry.lastSentPos.x, minMove) && !apart(pos.y, entry.lastSentPos.y, minMove) &&
					!apart(pos.z, entry.lastSentPos.z, minMove) &&
					!apart(pos.yaw, entry.lastSentPos.yaw, MIN_TURN) && !apart(pos.pitch, entry.lastSentPos.pitch, MIN_TURN)
				) {
					entry.data = data; // keep latest for a real move later + snapshot
					jitterDropped++;
					// Deliver the settled position once movement quiesces (debounced:
					// each drop refreshes the shared queue entry in place). Skipped
					// while a trailing throttle broadcast is pending - that already
					// sends the latest entry.data at the window end. On fire, send
					// only if the data differs from the last broadcast or
					// that one had no position, so
					// an exact repeat (minMove: 1) stays dropped.
					if (!entry.timer) {
						entry.settleTimer = true;
						(entry.settled ? tremblingQueue : settleQueue).schedule(entry, { topic, topicMap, key: state.key, platform });
					} else {
						cancelSettle(entry);
					}
					return;
				}
				// A real broadcast clears any pending settle timer.
				cancelSettle(entry);
				entry.settled = false;
			}

			// Always store latest data
			entry.data = data;
			entry.user = state.user;

			// Leading edge: broadcast immediately if throttle window passed
			if (now - entry.lastBroadcast >= throttleMs) {
				if (entry.timer) {
					trailingQueue.cancel(entry);
					entry.timer = null;
				}
				entry.lastBroadcast = now;
				// Positions are recorded only for the jitter filter.
				if (minMove > 0) broadcastPosition(entry, topic, state.key, platform, pos);
				else broadcast(topic, state.key, data, platform);
				return;
			}

			// Trailing edge: schedule a broadcast for the end of the window
			if (!entry.timer) {
				entry.timer = true;
				trailingQueue.schedule(entry, throttleMs - (now - entry.lastBroadcast), {
					topic,
					topicMap,
					key: state.key,
					platform
				});
			}
		},

		remove(ws, platform, topic) {
			if (topic === undefined) removeConnection(ws, platform);
			else removeCursor(wsState.get(ws), topic, platform);
		},

		list(topic) {
			const topicMap = topics.get(topic);
			if (!topicMap) return [];
			const result = [];
			for (const [key, entry] of topicMap) {
				const item = { key, user: entry.user, data: entry.data };
				try { result.push(structuredClone(item)); } catch { result.push(item); }
			}
			return result;
		},

		async snapshot(ws, topic, platform) {
			// The snapshot handshake is the membership-establishing path for this
			// tap channel: a client wire-subscribes a `__`-prefixed topic only
			// where the app opted into system-topic subscribes, so the plugin
			// subscribes the socket server-side here. It is gated on the REAL
			// topic's observer authorization first - the same check a
			// wire-subscribe to `topic` would run - so a client cannot join
			// `__cursor:{topic}` for a topic it is not allowed to subscribe to.
			// Subsequent `cursor` / `cursor-viewport` frames require this
			// membership via the isSubscribed gate in hooks.message. A refusal
			// sends nothing; the handshake is low-frequency (once per
			// (re)connect) so the await is off the hot path.
			await observe(ws, topic, platform);
		},

		async attach(ws, topic, platform) {
			const invalid = invalidTopicReason(topic);
			if (invalid !== null) throw new TypeError('cursor.attach: ' + invalid);
			const asking = askingAttach(ws, topic);
			// Called from the hook that is deciding the topic: the attach that
			// asked it grants the tap once it has answered.
			if (asking && asking.refused === undefined) return;
			// A hook that did not wait for its attach gets here after its answer.
			// Asking it again would never end, so the answer counts for this call.
			let refused = asking ? asking.refused : null;
			if (refused === null && !(asking && holdsTap(ws, topic))) {
				const attach = { ws, topic, outer: attachChecks.getStore(), refused: undefined };
				refused = 'FORBIDDEN';
				try {
					// Trusted server path: the ordinary check, as platform.subscribe
					// runs it, rather than the observer lane's grant requirement.
					refused = await attachChecks.run(attach, () => admitTap(ws, topic, platform, undefined));
				} finally {
					attach.refused = refused;
				}
			}
			if (refused === 'WS_CLOSED') throw new WsClosedError('cursor.attach', topic);
			if (refused !== null) throw new SubscribeDeniedError('cursor.attach', topic, refused);
		},

		detach(ws, topic, platform) {
			if (typeof topic !== 'string' || topic.length === 0) return;
			// Tombstones the tap's in-flight record too, so an attach or snapshot
			// still parked in authorization lands refused (see admitTap). Ends
			// the frame gate's membership.
			trackedUnsubscribe(ws, TOPIC_PREFIX + topic);
			trackedUnsubscribe(ws, MOVE_PREFIX + topic);
			// Without a tap there was nothing to observe: a cursor that only
			// `update()` calls placed goes here.
			const state = wsState.get(ws);
			releaseViewport(state, topic);
			removeCursor(state, topic, platform);
		},

		/**
		 * Record this subscriber's viewport rect for a topic, from the inbound
		 * `cursor-viewport` frame. The rect bounds which cursors the subscriber
		 * receives once viewport culling is enabled; a subscriber that never
		 * reports one is treated as whole-board and is never culled. Best-effort:
		 * a malformed rect (missing or non-finite `x`/`y`/`w`/`h`) is dropped
		 * silently, mirroring the oversized-data drop on the update path. `zoom`
		 * is optional and defaults to 1.
		 * @param {any} ws
		 * @param {string} topic
		 * @param {any} rect
		 */
		viewport(ws, topic, rect) {
			if (!rect || typeof rect !== 'object') return;
			const { x, y, w, h } = rect;
			const zoom = rect.zoom === undefined ? 1 : rect.zoom;
			if (![x, y, w, h, zoom].every((n) => typeof n === 'number' && Number.isFinite(n))) return;
			// A viewport has positive dimensions; a zero/negative w/h/zoom (an
			// unmounted or collapsed element) is degenerate. Drop it so the
			// subscriber stays "whole-board" (never culled) rather than recording
			// a rect culling would later resolve to an empty slice. x/y may be
			// negative (board coordinates).
			if (w <= 0 || h <= 0 || zoom <= 0) return;
			if (isSubscriptionSettled(ws)) return;
			const state = getWsState(ws);
			let { views } = state;
			if (!views) {
				views = state.views = new Map();
				viewportsReported++;
			}
			const view = views.get(topic);
			if (view) {
				if (view.x === x && view.y === y && view.w === w && view.h === h && view.zoom === zoom) return;
				Object.assign(view, { x, y, w, h, zoom });
				if (viewportEnabled) owe(topic, ws, view);
			} else {
				// Direct server-side reports can precede a subscription. Bound
				// these rectangles even when the caller never withdraws the topic.
				if (views.size >= maxTopics) {
					const [oldest, held] = views.entries().next().value;
					views.delete(oldest);
					if (viewportEnabled) owe(oldest, ws, held);
					dropReporter(oldest);
				}
				detachName(topic);
				// A delivery callback comes here before this viewer has got that flush.
				const first = { x, y, w, h, zoom, seen: inDeliver ? walkSeq - 1 : walkSeq, at: -Infinity };
				views.set(topic, first);
				if (viewportEnabled) {
					const feed = openFeed(topic);
					feed.reporters++;
					// Until now it got everything, except what its full buffer kept away.
					const late = feed.owed.get(ws);
					if (late) {
						first.seen = late.seen;
						feed.owed.set(ws, first);
					}
				}
			}
		},

		/**
		 * The last viewport rect this subscriber reported for a topic, or `null`
		 * when never reported or after rectangle release (unsubscribe of the tap
		 * or base topic, `detach()`, per-subscriber `maxTopics` or connection
		 * eviction, `remove()`, `clear()`, or socket close). The `null` return is
		 * the per-subscriber opt-in that makes culling safe by construction. Read
		 * by viewport culling; does not create `wsState`.
		 * @param {any} ws
		 * @param {string} topic
		 * @returns {{ x: number, y: number, w: number, h: number, zoom: number } | null}
		 */
		viewportFor(ws, topic) {
			const view = lookupViewport(ws, topic);
			return view && { x: view.x, y: view.y, w: view.w, h: view.h, zoom: view.zoom };
		},

		clear() {
			snapshots?.clear();
			for (const topic of topics.keys()) removeRoom(topic);
			trailingQueue.clear();
			settleQueue?.clear();
			tremblingQueue?.clear();
			if (rosterTimer !== null) { clearTimer(rosterTimer); rosterTimer = null; }
			rosterSweep = null;
			if (tickTimer !== null) { clearTimer(tickTimer); tickTimer = null; }
			dirtyTopics.clear();
			topics.clear();
			topicFlush.clear();
			for (const state of wsState.values()) state.stopWatch?.();
			viewportsReported = 0;
			feeds.clear();
			owing.clear();
			if (oweTimer !== null) { clearTimer(oweTimer); oweTimer = null; }
			wsState.clear();
			// Release per-flush scratch so a reset reclaims the last flush's
			// references (the lifetime stats counters are intentionally left
			// alone, matching `flushCount`).
			clearScratch();
			flushEntries.length = 0;
		},

		/**
		 * Snapshot of scheduler health. Always available, near-zero cost.
		 *
		 * - `flushes`: total tick-driven flushes since tracker creation.
		 * - `driftMeanMs`: how much later than planned the timer runs, on
		 *   average. It is set for each flush and once more after the last one,
		 *   so a pause in which nobody moves does not count. Values >
		 *   `topicThrottle` indicate sustained event-loop saturation or
		 *   CPU contention.
		 * - `driftMaxMs`: largest single observed late fire. Useful for
		 *   spotting one-off GC pauses vs. sustained drift.
		 * - `dirtyTopicsCurrent`: topics with pending coalesced entries
		 *   right now. Should hover near zero in healthy operation.
		 * - `activeTopicsTotal`: topics with at least one local cursor.
		 */
		stats() {
			return {
				flushes: flushCount,
				driftMeanMs: driftCount > 0 ? driftSum / driftCount : 0,
				driftMaxMs: driftMax,
				dirtyTopicsCurrent: dirtyTopics.size,
				activeTopicsTotal: topics.size,
				viewportsReported,
				perSubscriberFlushes,
				bpSkips,
				culledEntriesDropped,
				jitterDropped,
				moversDeferred
			};
		},

		// The subscribe hook answers only for its own `__cursor:` channel and
		// never decides an application topic. Marked as a side effect so that
		// exporting it does not disarm the server-grant gate for other topics.
		hooks: markSideEffectHooks({
			subscribe(ws, topic, { platform, authorizationOnly }) {
				if (authorizationOnly) return;
				// Reached for a client wire subscribe to the tap channel itself,
				// where the app opted into system-topic subscribes. The observer
				// decision is the answer, so a refused check cannot leave the
				// native subscription standing after this hook returns.
				if (typeof topic === 'string' && topic.startsWith(TOPIC_PREFIX)) return observe(ws, topic.slice(TOPIC_PREFIX.length), platform, true);
			},
			message(ws, ctx) {
				// The runtime decoded and parsed this frame already and handed the
				// object over as `msg`, so take it without touching `ctx.data`:
				// decoding and parsing it a second time repeats work on every frame,
				// and the binary `cursor.move:1` ingress bridge keeps `ctx.data`
				// lazy so this hot path performs zero JSON serialization or parse.
				// `msg` is absent exactly where it cannot help - a binary frame, one
				// over 8 KiB, one not starting `{"type":`, a parse failure, or a value
				// that is not a plain object - so the fallback still handles those. An
				// app that routes its own parsed frames may pass one as `data`.
				const { msg, platform } = ctx;
				let parsed = (msg && typeof msg === 'object' && !Array.isArray(msg)) ? msg : null;
				if (parsed === null) {
					const { data } = ctx;
					try { parsed = typeof data?.type === 'string' ? data : JSON.parse(FALLBACK_DECODER.decode(data)); } catch { return; }
					// `null` parses successfully, and the type reads below are outside
					// the catch: without this the frame `null` throws TypeError here.
					if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
				}
				if (parsed.type === 'cursor' && typeof parsed.topic === 'string') {
					if (!holds(ws, TOPIC_PREFIX, parsed.topic) && !holds(ws, MOVE_PREFIX, parsed.topic)) {
						// Somebody who comes back to a topic waits for the snapshot limit. The last
						// move until then is kept, from a frame that the runtime has parsed: those
						// have at most 8 KiB.
						const turn = parsed === msg ? snapshots?.waiting(ws, parsed.topic) ?? snapshots?.waiting(ws, MOVE_REQUEST + parsed.topic) : undefined;
						if (turn) turn.early = { data: msg.data ?? msg.position, after: lastMove(ws, parsed.topic) };
						return true;
					}
					tracker.update(ws, parsed.topic, parsed.data ?? parsed.position, platform);
					return true;
				}
				if (parsed.type === 'cursor-snapshot' && typeof parsed.topic === 'string') {
					const { topic } = parsed, feed = parsed.feed !== false, prefix = feed ? TOPIC_PREFIX : MOVE_PREFIX;
					// The snapshot installs the tap. Keep message dispatch synchronous
					// even if the request has to wait for the next refresh.
					afterServerGrant(ws, topic, async () => {
						const served = observe(ws, topic, platform, true, feed);
						const turn = snapshots?.waiting(ws, feed ? topic : MOVE_REQUEST + topic);
						const refused = await served;
						// A connection that something else has let in may have moved since.
						if (turn?.early && holds(ws, prefix, topic) && lastMove(ws, topic) === turn.early.after) tracker.update(ws, topic, turn.early.data, platform);
						return refused;
					}, prefix + topic).catch(() => {});
					return true;
				}
				if (parsed.type === 'cursor-viewport' && typeof parsed.topic === 'string') {
					if (!holds(ws, TOPIC_PREFIX, parsed.topic)) return true;
					tracker.viewport(ws, parsed.topic, parsed.rect);
					return true;
				}
			},
			close(ws, { platform }) {
				tracker.remove(ws, platform);
			}
		}, ['subscribe'], { observerCheck: true })
	};

	return tracker;
}

/**
 * Build the cursor binary wire codec (cursor.protocol:2 full-string / :3 short-id
 * dictionary). Exported so the cluster-backed variant (svelte-adapter-uws-
 * extensions redis/cursor) builds the IDENTICAL codec from one definition - no
 * drift. The per-connection dictionary state lives in the framework (publishWire
 * runs the per-subscriber encode against it), so the cluster variant just hands
 * this codec to publishWire and the adapter does the rest.
 *
 * Wire transport selection:
 *   - `binary: false` -> null (JSON for everyone).
 *   - `dictionary: false` -> stateless full-string binary (schemaVersion 1) for
 *     every binary-capable client, encoded once and fanned out to all. Use for a
 *     single process with very high per-topic fan-out, where the per-connection
 *     dictionary's per-subscriber encode would cost more CPU than the bandwidth.
 *   - default -> the short-id dictionary (schemaVersion 2) for clients that
 *     advertised it, full-string (schemaVersion 1) for older binary clients.
 * @param {{ binary?: boolean, dictionary?: boolean }} [options]
 */
export function createCursorWireCodec(options = {}) {
	// null means "not set", as for every plugin option.
	if (options == null) options = {};
	assertBooleanOption('cursor: binary', options.binary);
	assertBooleanOption('cursor: dictionary', options.dictionary);
	// Every cursor codec - stateless full-string or stateful short-id dictionary -
	// shares CURSOR_CAPABILITY: the capability identifies ONE wire contract that any
	// `cursor.protocol:2` client decodes (a v1 full-string frame is decodable by a
	// dictionary client - the schema rides in the frame header). The server codec
	// registry is capability-keyed (last registration wins), so the cross-worker
	// relay re-encode resolves whichever cursor instance registered last on a worker;
	// that is correct precisely because all instances under this capability encode
	// compatibly. Two cursor trackers with divergent `dictionary` options must not
	// expect per-instance wire formats from the relay - they share the contract.
	const useDictionary = options.binary !== false && options.dictionary !== false;
	const baseCodec = {
		capability: CURSOR_CAPABILITY,
		schemaVersion: CURSOR_SCHEMA_VERSION,
		[FRAME_ENCODER]: { encode: encodeCursor, write: encodeCursorInto },
		encode: encodeCursor
	};
	return options.binary === false
		? null
		: !useDictionary
			? baseCodec // stateless: full-string binary, encode-once-send-many
			: {
				...baseCodec,
				// Per-connection short-id dictionary state. `onAttach` reads the
				// connection's negotiated capabilities: a client that advertised
				// the time capability on top of the dictionary gets the stamped
				// dictionary (schemaVersion 3, position frames carry the server
				// wall clock for client-side interpolation); a dictionary-only
				// client gets the plain dictionary (schemaVersion 2); any other
				// binary-capable client returns null, which the framework treats
				// as the shared full-string encode (schemaVersion 1) - so an
				// older client keeps the single-encode fan-out and a
				// byte-for-byte compatible frame. The choice is fixed for the
				// life of the connection (reset on reconnect, not on re-hello).
				state: {
					onAttach(ws) {
						let caps;
						try { caps = ws.getUserData()[WS_CAPS]; } catch { return null; }
						if (!caps || !caps.has(CURSOR_CAPABILITY_DICT)) return null;
						// One linear ladder: stream implies stamped implies dictionary,
						// so every client gets exactly its negotiated form.
						if (caps.has(CURSOR_CAPABILITY_TIME)) {
							if (!caps.has(CURSOR_CAPABILITY_STREAM)) return new CursorTimeEncodeDict(wallEpoch);
							const state = new CursorStreamEncodeDict(wallEpoch);
							state.space = caps.has(CURSOR_CAPABILITY_SPACE);
							return state;
						}
						return new CursorEncodeDict();
					},
					onDetach(ws, state) {
						if (state && state.byKey) state.byKey.clear();
						if (state && state.slots) state.slots.clear();
					}
				}
			};
}
