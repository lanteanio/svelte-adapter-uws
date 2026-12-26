import type { Platform, PortableWebSocket } from '../../index.js';

export interface CursorOptions<UserData = unknown, UserInfo = unknown> {
	/**
	 * Client snapshot requests share a token bucket per socket. Defaults to
	 * 240 requests, refilling at 40 per second, with a 250 ms cooldown per
	 * topic. Repeated requests share one pending refresh. Set false to disable.
	 */
	snapshotRateLimit?: boolean | { cooldownMs?: number; burst?: number; refillPerSec?: number };

	/**
	 * Minimum milliseconds between broadcasts per user per topic.
	 * A trailing-edge timer ensures the final position is always sent.
	 *
	 * Lower for high-refresh demos (8 = 120 Hz), higher to conserve
	 * bandwidth (33 = 30 Hz). Set to 0 to disable.
	 *
	 * @default 16 (~60 Hz)
	 */
	throttle?: number;

	/**
	 * Per-topic aggregate coalesce window in ms. Each topic emits at
	 * most one frame per window, carrying the latest position for every
	 * cursor that moved (a single `update` when one mover is dirty, a
	 * `bulk` array otherwise). Bandwidth per peer scales with active-
	 * mover count, not with mover-count times per-mover rate.
	 *
	 * Raise (e.g. 33 = 30 Hz) for high-density rooms where wire bytes
	 * dominate. Lower (e.g. 8 = 120 Hz) for high-refresh demos. 0
	 * disables coalescing; per-cursor `throttle` then governs broadcast
	 * rate.
	 *
	 * @default 16 (~60 Hz)
	 */
	topicThrottle?: number;

	/**
	 * Extract user-identifying data from a connection's userData.
	 * The selected fields appear in `catalog` snapshots and `join`
	 * announcements. Periodic `roster` confirmations resend them to topic
	 * subscribers on the 30 s renewal cycle. The default copies only an own `id`
	 * whose value is a string or finite number. Names, profiles, transport
	 * metadata and every other field require an explicit selector.
	 *
	 * An explicit selector is an application-owned policy override and its
	 * return value is used as-is. Prefer a strict allowlist such as
	 * `select: (ud) => ({ id: ud.id, name: ud.name })`.
	 *
	 * Should return JSON-serializable data (plain objects, arrays, strings,
	 * numbers, booleans, null). The same applies to the `data` argument
	 * passed to `update()`.
	 *
	 * @example
	 * ```js
	 * select: (userData) => ({ id: userData.id, name: userData.name, color: userData.color })
	 * ```
	 */
	select?: (userData: UserData) => UserInfo;

	/**
	 * Hard cap on tracked connections. When the cap is reached, the
	 * oldest insertion-order connection state is dropped on the next
	 * `update()` for a new ws. In practice eviction is rare because
	 * user code is expected to call `remove(ws)` on disconnect.
	 *
	 * @default 1_000_000
	 */
	maxConnections?: number;

	/**
	 * Hard cap on the active topic registry. When the cap is reached,
	 * the oldest insertion-order topic is dropped on the next `update()`
	 * for a new topic; any pending throttle and coalesce timers on the
	 * dropped topic are cleared first. Each subscriber also keeps at most this
	 * many viewport rectangles, replacing the oldest on a new report at capacity.
	 *
	 * @default 1_000_000
	 */
	maxTopics?: number;

	/**
	 * Most cursors one topic delivers per `topicThrottle` tick. The bound is
	 * per tracker, so per process: each worker or node running its own tracker
	 * bounds its own ticks. Fan-out per tick is movers times subscribers, so
	 * this bounds a crowded or farmed room. Past the limit nothing is dropped: the extra movers stay queued
	 * in arrival order, keep only their latest position, and go out on the
	 * following ticks, so each still arrives, a few ticks later. Count them
	 * with `stats().moversDeferred`. `Infinity` removes the bound. With
	 * `topicThrottle: 0` there is no tick and the bound does not apply; an
	 * explicit finite `maxMovers` there draws a one-time warning (`null` and
	 * `Infinity` do not).
	 * Backpressure and viewport culling never switch on by themselves; they
	 * stay opt-in.
	 *
	 * @default 64
	 */
	maxMovers?: number;

	/**
	 * Reject cursor `update()` calls whose `topic` string is longer than
	 * this many characters. Generous for typical cursor-topic shapes
	 * (`board:${boardId}:cursor`, etc.). The cap prevents an oversized
	 * topic from anchoring a large internal string in the per-topic
	 * cursor state map.
	 *
	 * @default 256
	 */
	maxTopicLength?: number;

	/**
	 * Reject cursor `update()` calls whose JSON-encoded `data` payload
	 * exceeds this many bytes. Cursor positions are by definition small
	 * ({x, y}-shaped, ~30 bytes); a payload above the cap is a sign of
	 * either misuse (cursor used as a general-purpose broadcast channel)
	 * or a misbehaving / hostile client. Rejection is silent so a single
	 * bad frame does not throw into the message hook.
	 *
	 * @default 8192 (8 KB)
	 */
	maxDataBytes?: number;

	/**
	 * Binary wire transport. When `true` (the default), cursor frames are sent
	 * as compact binary `0x03` frames to clients that negotiated the
	 * `cursor.protocol:2` capability, and as JSON to everyone else - fully
	 * transparent, no app-code change, and a large wire-size reduction on the
	 * position hot path. Set `false` to force JSON for every client (e.g. to
	 * keep DevTools' WS inspector readable). The wire format is the server's
	 * decision - clients never opt out via a URL parameter.
	 *
	 * Non-`{x, y}`-numeric cursor data (extra fields, non-numeric positions)
	 * transparently falls back to JSON per frame, so richer cursor payloads
	 * keep working regardless of this flag.
	 *
	 * @default true
	 */
	binary?: boolean;

	/**
	 * Short-id dictionary wire. When `true` (the default), a client that
	 * advertised the `cursor.protocol:3` capability receives the compact
	 * dictionary form: each cursor key is announced once, then referenced by a
	 * 1-2 byte per-connection id, so the key bytes leave the wire and decode no
	 * longer allocates a string per entry. Older binary clients keep the
	 * full-string form transparently.
	 *
	 * The dictionary is per-connection stateful, so each capable subscriber's
	 * frame is encoded independently - the foundation's encode-once-send-many no
	 * longer applies to those recipients. A warm dictionary encode is far cheaper
	 * than a full-string encode, so this is a net win (cheaper CPU and smaller
	 * frames) for typical per-process fan-out; only a single process with very
	 * high per-topic subscriber counts (hundreds-plus on one worker) pays more
	 * CPU than the bandwidth is worth. Set `false` there to keep the full-string
	 * binary wire with its single shared encode. Ignored when `binary` is `false`.
	 *
	 * @default true
	 */
	dictionary?: boolean;

	/**
	 * Backpressure-aware per-subscriber drop (opt-in). When enabled, a topic's
	 * flush switches from the shared-frame fan-out to a per-subscriber walk that
	 * skips any subscriber whose queued bytes exceed `maxBufferedBytes` for the
	 * current flush. Cursors are latest-value, so a skipped subscriber gets the
	 * last position of everybody who moved meanwhile within 100 ms after its queue
	 * is short again, also when nobody moves any more. It never gets a backlog, and
	 * a stalled consumer's write queue can never exceed the cap plus one frame with
	 * all cursors of the room.
	 *
	 * The walk is `O(connections)` per flush, so enable it on high-fan-out topics
	 * rather than on every tracker. Independent of viewport culling: an app can
	 * enable backpressure alone. Disabled by default - the zero-config path keeps
	 * the shared-frame fan-out. `backpressure: true` is shorthand for
	 * `{ enabled: true }` with the default cap.
	 */
	backpressure?: boolean | {
		/** Engage the per-subscriber backpressure drop. Only literal `true` enables it. @default false */
		enabled?: boolean;
		/**
		 * Skip a subscriber for the current flush when its queued bytes exceed
		 * this. Cursor frames are tiny (~30 bytes), so the default is generous;
		 * lower it to shed a slow consumer's queue sooner.
		 * @default 1048576 (1 MiB)
		 */
		maxBufferedBytes?: number;
	};

	/**
	 * Read `{ x, y }` out of the app's cursor `data` for viewport culling. The
	 * default reads finite `data.x` / `data.y`; override it when your cursor
	 * payload nests coordinates elsewhere. Returning `null` (or throwing) opts a
	 * single frame out of culling - it is then delivered to every subscriber - so
	 * a coordinate-less or malformed frame is never culled to nothing.
	 *
	 * Cursor positions and reported viewport rects must share one coordinate
	 * space (the board's); mapping screen coordinates into board space is the
	 * app's responsibility.
	 */
	position?: (data: unknown) => { x: number; y: number; z?: number; yaw?: number; pitch?: number } | null | undefined;

	/**
	 * Jitter filter (opt-in). Drop a cursor move at ingest when it has not moved
	 * at least this far (Chebyshev distance in `x`, `y` and `z`, in the units
	 * `position` returns) or turned at least 0.01 radians (`yaw` or `pitch`) from
	 * the last broadcast position, so sub-threshold wobble around a point is never
	 * fanned out. When movement then stops, the final resting position is delivered
	 * once: `throttle` ms (at least one frame of 60 Hz) after a real move, and after
	 * a longer trembling when it has been quiet for 100 ms, or twice `throttle` if
	 * that is more. It is sent even if it is within `minMove` of the last broadcast -
	 * so a still cursor is never left stranded at a stale point (an exact repeat
	 * stays dropped: nothing is sent when the data is unchanged).
	 * A dropped move is still kept as the latest value, so `list()` / `snapshot()`
	 * see the true current position. `0` (default) disables it.
	 *
	 * For integer-pixel cursor data, `minMove: 1` drops exact-repeat frames at no
	 * visual cost; raise to `2`-`4` to suppress sub-pixel wobble from high-DPI
	 * input. The right value depends on your coordinate scale (1 board unit can be
	 * many on-screen pixels when zoomed in), which is why it is off by default.
	 *
	 * @default 0
	 */
	minMove?: number;

	/**
	 * Viewport culling (opt-in). When enabled, the per-subscriber walk sends each
	 * reporting subscriber only the cursors that move inside its last reported
	 * viewport rect (plus a padding overscan), and the first position of one that
	 * leaves it. When the rect changes, the subscriber gets the last position of
	 * every cursor that moved since it last did, at most ten times a second. A
	 * subscriber that never reports a rect (see {@link CursorTracker.viewport}) is
	 * treated as whole-board and is never culled - the per-subscriber opt-in that
	 * makes culling safe by construction.
	 *
	 * Like `backpressure`, the walk engages per topic only once a subscriber on
	 * that topic has reported a viewport, so enabling it costs nothing on topics
	 * whose clients have not reported. Disabled by default; the zero-config path
	 * keeps the shared-frame fan-out. `viewport: true` is shorthand for
	 * `{ enabled: true }` with default padding/cell.
	 */
	viewport?: boolean | {
		/** Engage viewport culling. Only literal `true` enables it. @default false */
		enabled?: boolean;
		/**
		 * Overscan, in board coordinate units, added around each reported rect so
		 * a cursor just off-screen is already present when the user pans toward it.
		 * Widened by `1 / zoom` when a subscriber is zoomed out, so the overscan
		 * stays roughly constant on screen.
		 * @default 256
		 */
		padding?: number;
		/**
		 * Spatial-grid cell size in board coordinate units. Larger cells are a
		 * cheaper index and coarser culling; smaller are finer culling over more
		 * cells. Choose so board coordinates stay within `+-(cell * 32768)`.
		 * @default 256
		 */
		cell?: number;
	};
}

/**
 * Thrown by `attach()` when the websocket closed before the tap subscription
 * landed. Nothing was subscribed or sent.
 *
 * Branded with `Symbol.for('lantean.error.ws-closed.v1')`: `instanceof`
 * answers by the brand on an error (one from another realm included), so it
 * holds across module copies and for another package's class that sets the
 * same brand; a non-error object carrying the brand does not pass. `code` is the stable value to
 * branch on either way.
 */
export class WsClosedError extends Error {
	name: 'WsClosedError';
	code: 'WS_CLOSED';
	/** Dotted operation path, `'cursor.attach'`. */
	operation: string;
	topic: string;
}

/**
 * Thrown by `attach()` when authorization, a `detach` while it waited, or
 * the per-connection subscription cap refuses the topic. Nothing was
 * subscribed or sent.
 *
 * Branded with `Symbol.for('lantean.error.subscribe-denied.v1')`, as
 * {@link WsClosedError} is.
 */
export class SubscribeDeniedError extends Error {
	name: 'SubscribeDeniedError';
	code: 'SUBSCRIBE_DENIED';
	/** Dotted operation path, `'cursor.attach'`. */
	operation: string;
	topic: string;
	/**
	 * The check's denial reason (`'FORBIDDEN'` when it gave none, and for an
	 * attach a `detach` cancelled), or `'RATE_LIMITED'` at the cap.
	 */
	reason: string;
}

export interface CursorEntry<UserInfo = unknown, Data = unknown> {
	/** Unique connection key. */
	key: string;
	/** Selected user data. */
	user: UserInfo;
	/** Latest cursor/position data. */
	data: Data;
}

export interface CursorTracker<UserInfo = unknown> {
	/**
	 * Broadcast a cursor position update. Throttled per user per topic
	 * and optionally coalesced per topic via `topicThrottle`.
	 *
	 * The first call for a (ws, topic) pair also sends the mover its own
	 * roster key as a single-target `you` event and then broadcasts a
	 * `join` event carrying the user's catalog entry; subsequent calls
	 * emit only positions (`update` or `bulk`).
	 *
	 * Call this from your `message` hook when you receive cursor data.
	 *
	 * @example
	 * ```js
	 * cursors.update(ws, 'canvas', { x: 120, y: 340 }, platform);
	 * ```
	 * @throws {TypeError} Topic contains quotes, backslashes, or control characters.
	 */
	update(ws: PortableWebSocket<any>, topic: string, data: unknown, platform: Platform): void;

	/**
	 * Remove a connection's cursor from one topic, or its cursor state from all
	 * topics when `topic` is omitted. Broadcasts a `remove` event for each topic.
	 *
	 * Call this from your `close` hook. With a topic it hides the cursor and
	 * keeps the connection in the room: its next move shows the cursor again.
	 */
	remove(ws: PortableWebSocket<any>, platform?: Platform, topic?: string): void;

	/**
	 * Get current cursor positions for a topic.
	 * Use in `load()` functions for SSR.
	 *
	 * Returns deep copies when data is JSON-serializable.
	 * Falls back to shared references for non-cloneable data.
	 */
	list(topic: string): CursorEntry<UserInfo>[];

	/**
	 * Send current cursor positions for a topic to a single connection
	 * as a `time` + `you` + `catalog` + `bulk` sequence (server clock
	 * seed, the requester's own roster key, the roster, then positions).
	 *
	 * This server call runs immediately, including for an empty room.
	 * Route client `cursor-snapshot` requests through `hooks.message`
	 * to apply `snapshotRateLimit`.
	 */
	snapshot(ws: PortableWebSocket<any>, topic: string, platform: Platform): Promise<void>;

	/**
	 * Server-side join: authorize `topic`, subscribe the connection to its
	 * `__cursor:{topic}` tap and send the same `time` + `you` + `catalog` +
	 * `bulk` snapshot. Call it from trusted server code such as a "join room"
	 * RPC, the way `presence.join` is called. The membership it grants is what
	 * lets `hooks.message` accept the connection's `cursor` and
	 * `cursor-viewport` frames for the topic.
	 *
	 * Authorization runs first and is the ordinary `platform.checkSubscribe`
	 * a server-side `platform.subscribe` would run (the application hook), not
	 * the observer lane's grant requirement. Nothing is subscribed or sent
	 * when it refuses. A `platform.unsubscribe(ws, topic)` or a
	 * `detach(ws, topic)` landing while the check is parked cancels the attach,
	 * which then throws {@link SubscribeDeniedError} with `'FORBIDDEN'`.
	 *
	 * @throws {TypeError} before authorizing, when `topic` is not a string, is
	 *   empty or longer than `maxTopicLength`, starts with `__`, or contains a
	 *   double quote, a backslash or a control character.
	 * @throws {SubscribeDeniedError} when the check refuses the topic
	 *   (`reason` is its denial, `'FORBIDDEN'` when it gave none or the
	 *   Platform has no `checkSubscribe`) or the connection is at its
	 *   subscription cap (`'RATE_LIMITED'`).
	 * @throws {WsClosedError} when the socket closed before the subscription
	 *   landed.
	 *
	 * @example
	 * ```js
	 * await cursors.attach(ws, 'board:' + boardId, platform);
	 * ```
	 */
	attach(ws: PortableWebSocket<any>, topic: string, platform: Platform): Promise<void>;

	/**
	 * Stop the connection receiving `__cursor:{topic}` and end its frame
	 * membership, so its `cursor` frames for the topic are dropped. Also
	 * cancels an `attach` or snapshot still waiting on authorization. Safe on
	 * a closed connection; the socket's close releases taps by itself. The
	 * connection's own cursor leaves the topic with a `remove` event.
	 *
	 * A page whose cursors are drawn by a canvas worker holds
	 * `__cursor:__move:{topic}` instead, which lets it move without receiving
	 * the frames. `detach` ends that as well.
	 */
	detach(ws: PortableWebSocket<any>, topic: string, platform?: Platform): void;

	/**
	 * Record a subscriber's viewport rect for a topic, from the inbound
	 * `cursor-viewport` frame (handled automatically by `hooks.message`).
	 * The rect bounds which cursors the subscriber receives once viewport
	 * culling is enabled; a subscriber that never reports one is treated as
	 * whole-board and is never culled. A malformed rect (missing or
	 * non-finite `x`/`y`/`w`/`h`) is dropped silently; `zoom` defaults to 1.
	 */
	viewport(
		ws: PortableWebSocket<any>,
		topic: string,
		rect: { x: number; y: number; w: number; h: number; zoom?: number }
	): void;

	/**
	 * The last viewport rect this subscriber reported for a topic, or `null`
	 * when never reported or after rectangle release (unsubscribe of the tap
	 * or base topic, `detach()`, per-subscriber `maxTopics` or connection
	 * eviction, `remove()`, `clear()`, or socket close). The `null` return is
	 * the per-subscriber opt-in that makes culling safe by construction. Read
	 * by viewport culling.
	 */
	viewportFor(
		ws: PortableWebSocket<any>,
		topic: string
	): { x: number; y: number; w: number; h: number; zoom: number } | null;

	/** Clear all cursor tracking state and pending timers. */
	clear(): void;

	/**
	 * Snapshot of scheduler and fan-out health. Near-zero cost.
	 *
	 * - `flushes`: total tick-driven flushes since tracker creation.
	 * - `driftMeanMs` / `driftMaxMs`: how much later than planned the flush timer
	 *   runs. Pauses in which nobody moves do not count; values above
	 *   `topicThrottle` indicate sustained event-loop saturation.
	 * - `dirtyTopicsCurrent`: topics with pending coalesced entries right now.
	 * - `activeTopicsTotal`: topics with at least one local cursor.
	 * - `viewportsReported`: subscribers that have reported a viewport rect.
	 * - `perSubscriberFlushes`: flushes that took the per-subscriber walk rather
	 *   than the shared frame (non-zero only when a per-subscriber reducer is on).
	 * - `bpSkips`: cumulative subscribers skipped by the backpressure cap.
	 * - `culledEntriesDropped`: cumulative entries saved by viewport culling;
	 *   divided by `perSubscriberFlushes` it approximates entries saved per flush.
	 *   What a subscriber gets later, after its rect has changed, is taken off
	 *   again, so the number can go down.
	 * - `jitterDropped`: cumulative moves the `minMove` jitter filter dropped at
	 *   ingest. Zero unless `minMove > 0`; confirms the filter is firing.
	 * - `moversDeferred`: cumulative mover-ticks held back because their topic
	 *   had more than `maxMovers` pending; a mover held for three ticks counts
	 *   three.
	 */
	stats(): {
		flushes: number;
		driftMeanMs: number;
		driftMaxMs: number;
		dirtyTopicsCurrent: number;
		activeTopicsTotal: number;
		viewportsReported: number;
		perSubscriberFlushes: number;
		bpSkips: number;
		culledEntriesDropped: number;
		jitterDropped: number;
		moversDeferred: number;
	};

	/**
	 * Ready-made WebSocket hooks for cursor tracking.
	 *
	 * `message` handles `cursor`, `cursor-snapshot`, and `cursor-viewport`
	 * messages automatically.
	 * `subscribe` answers a client wire subscribe to `__cursor:{topic}`, which
	 * reaches it only where the app enabled `allowSystemTopicSubscribe`. It
	 * requires the same observer authorization as `cursor-snapshot`. With an
	 * application authorization hook or armed wire authorization, the socket
	 * must already hold the base topic. On success it installs the
	 * tap and sends the snapshot, and resolves to `null` then; to
	 * `'INVALID_TOPIC'` for a name `attach` would reject; to `'RATE_LIMITED'`
	 * when a newer request replaced one waiting under `snapshotRateLimit`; or to
	 * the denial reason. Other topics return `undefined`. It is marked as a plugin side
	 * effect, so exporting it does not disarm an armed `authorizeWireSubscribe`
	 * gate. An application hook that wraps it must return its result.
	 * Returns `true` when the message was handled (use this to skip your own
	 * message handler). `close` calls `remove()`.
	 *
	 * The hooks take `cursor` messages only from a connection that was let into
	 * the topic: it holds `__cursor:{topic}`, or `__cursor:__move:{topic}` when
	 * it asked to move without the frames. `cursor-viewport` needs the first.
	 * Both are given after the same check of the base topic, so decide access to
	 * a private topic there, in your `subscribe` hook. A snapshot request does
	 * not ask that hook about `__cursor:{topic}`, so refusing that name alone
	 * keeps nobody out.
	 *
	 * @example
	 * ```js
	 * export function message(ws, ctx) {
	 *   if (cursors.hooks.message(ws, ctx)) return;
	 *   // handle other messages...
	 * }
	 * export const close = cursors.hooks.close;
	 * ```
	 */
	hooks: {
		subscribe(ws: PortableWebSocket<any>, topic: string, ctx: { platform: Platform }): void | Promise<string | null>;
		message(ws: PortableWebSocket<any>, ctx: { data: ArrayBuffer | Uint8Array | Record<string, any>; msg?: any; isBinary?: boolean; platform: Platform }): boolean | void;
		close(ws: PortableWebSocket<any>, ctx: { platform: Platform }): void;
	};
}

/**
 * Create a cursor tracker for ephemeral state like mouse positions,
 * selections, or drag handles.
 *
 * @example
 * ```js
 * import { createCursor } from 'svelte-adapter-uws/plugins/cursor';
 *
 * export const cursors = createCursor({
 *   throttle: 16,        // 60 Hz per-cursor rate (default)
 *   topicThrottle: 16,   // 60 Hz per-topic coalescing (default)
 *   select: (userData) => ({ id: userData.id, name: userData.name })
 * });
 * ```
 */
export function createCursor<UserData = unknown, UserInfo = unknown>(
	options?: CursorOptions<UserData, UserInfo>
): CursorTracker<UserInfo>;

/**
 * Build the cursor binary wire codec (`cursor.protocol:2` full-string /
 * `cursor.protocol:3` short-id dictionary) without creating a tracker.
 *
 * Exported so a cluster-backed cursor backend (e.g.
 * `svelte-adapter-uws-extensions/redis/cursor`) builds the IDENTICAL codec from
 * one definition - the in-memory and cluster cursor backends never drift on the
 * wire. Hand the result to `platform.publishWire` / `platform.sendWire`; the
 * per-connection short-id dictionary state lives in the framework, so the caller
 * does not manage it.
 *
 * Returns `null` when `binary: false` (JSON for every client). With
 * `dictionary: false` the codec is the stateless full-string form
 * (`schemaVersion` 1), encoded once and fanned out to all subscribers.
 *
 * @param options - Only `binary` and `dictionary` are read.
 */
export function createCursorWireCodec(
	options?: Pick<CursorOptions, 'binary' | 'dictionary'>
): {
	capability: string;
	schemaVersion: number;
	encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
	state?: {
		onAttach: (ws: any) => unknown;
		onDetach?: (ws: any, state: unknown) => void;
	};
} | null;
