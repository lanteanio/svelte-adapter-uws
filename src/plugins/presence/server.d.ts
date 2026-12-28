import type { Platform, PortableWebSocket } from '../../index.js';

export interface PresenceOptions<UserData = unknown, Selected extends Record<string, any> = Record<string, any>> {
	/**
	 * Client snapshot requests share a token bucket per socket. Defaults to
	 * 240 requests, refilling at 40 per second, with a 250 ms cooldown per
	 * topic. Repeated requests share one pending refresh. Set false to disable.
	 *
	 * Joins through `hooks.subscribe` use a separate bucket with at least
	 * `maxTopicsPerConnection` tokens when full. A nonzero cooldown limits
	 * immediate joins to 4,096 distinct topics per socket. Up to 4,096 more
	 * can wait. The plugin drops further joins that need to wait without
	 * cancelling the base subscriptions. Set false to disable pacing for both
	 * joins and snapshots. The membership limit still applies.
	 */
	snapshotRateLimit?: boolean | { cooldownMs?: number; burst?: number; refillPerSec?: number };

	/**
	 * Field in the selected data that uniquely identifies a user.
	 * Used for multi-tab dedup: if two connections share the same key value,
	 * they count as one presence entry. The second tab bumps a ref count
	 * instead of adding a duplicate.
	 *
	 * If the field is missing from the data, each connection is tracked separately.
	 * Generated roster keys use `__conn:<number>`. A selected id beginning with
	 * `__conn:` is prefixed with `__conn:user:` in roster keys. The selected data
	 * keeps the original id.
	 *
	 * The default update guard reserves aliases after lowercasing and removing
	 * everything except ASCII letters and digits. If that leaves an empty name
	 * (for example, `key: '用户'`), it reserves only the exact configured spelling;
	 * unrelated Unicode or punctuation names remain eligible for updates.
	 *
	 * @default 'id'
	 */
	key?: keyof Selected & string;

	/**
	 * Extract the public presence data from a connection's userData.
	 * Only the returned fields are broadcast to other clients.
	 *
	 * By default, only the configured {@link PresenceOptions.key} field is
	 * copied, and only when the field name is structurally safe and its value is
	 * a string or finite number. Names, avatars, profiles, transport metadata
	 * and every other field require an explicit `select` allowlist.
	 *
	 * The sensitive-name guard covers the {@link PresenceOptions.key} field too, with no
	 * exemption: the resolved dedup key becomes the roster key in every wire
	 * frame, so a credential-shaped one must not survive the projection.
	 * Nominating `key: 'sessionId'` warns at construction and falls back to
	 * per-connection entries (no multi-tab dedup) rather than broadcasting the
	 * value - dedup on a non-secret identifier, or pass an explicit `select`.
	 *
	 * The cursor plugin follows the same fail-closed rule, with `id` as its sole
	 * default identity field.
	 * An explicit selector is an application-owned policy override and its
	 * return value is used as-is. Prefer an allowlist such as
	 * `select: (ud) => ({ id: ud.id, name: ud.name })`.
	 *
	 * Must return data with a JSON form (plain objects, arrays, strings,
	 * numbers, booleans, null) since the result is sent over WebSocket. For
	 * a BigInt, a cycle or a `toJSON` that throws, `join()` throws a TypeError
	 * that names the field, and the bundled subscribe hook refuses that
	 * connection's room with `'INTERNAL_ERROR'`.
	 *
	 * @example
	 * ```js
	 * // Custom allowlist - useful when you want strict control over what is shared
	 * select: (userData) => ({ id: userData.id, name: userData.name, avatar: userData.avatar })
	 * ```
	 */
	select?: (userData: UserData) => Selected;

	/**
	 * Interval in milliseconds between heartbeat broadcasts.
	 *
	 * The server periodically publishes a `heartbeat` event to all presence
	 * topics carrying a `{userKey: data}` map of every active user. This
	 * refreshes each entry's `maxAge` timer on the client AND re-adds any
	 * entry the client swept while the user was still present, so live
	 * users do not flicker out when a `diff` is missed (transient
	 * network blip, JS thread saturation).
	 *
	 * Set this to a value shorter than the client's `maxAge`. The 30 s
	 * default fits the 90 s default client `maxAge` with a 3x safety
	 * margin.
	 *
	 * Pass `0` to disable heartbeats entirely. That is not only a traffic
	 * decision: presence diffs carry no sequence, so the heartbeat is the
	 * only thing that re-establishes a roster mid-session. With `0`, a
	 * missed `join` or `leave` diverges silently until the client rejoins,
	 * and a client still running the default `maxAge` sweep empties its
	 * roster roughly 135 s after the last diff even when nothing was
	 * dropped - the sweep has no counterpart that restores an entry. The
	 * opt-out is complete only when clients also pass `maxAge: 0`;
	 * `createPresence` warns once per process when it sees `heartbeat: 0`.
	 *
	 * @default 30000
	 *
	 * @example
	 * ```js
	 * // Slower heartbeat (less wire traffic, larger window for ghost entries)
	 * const presence = createPresence({ heartbeat: 60_000 });
	 * ```
	 *
	 * @example
	 * ```js
	 * // No heartbeat: pair it with maxAge: 0 on every client, or their
	 * // rosters decay to empty on their own.
	 * const presence = createPresence({ heartbeat: 0 });
	 * // client: presence('room', { maxAge: 0 })
	 * ```
	 */
	heartbeat?: number;

	/**
	 * Hard cap on tracked connections. When the cap is reached, the
	 * oldest insertion-order connection state is dropped on the next
	 * `join()` for a new ws. In practice eviction is rare because user
	 * code is expected to call `leave(ws)` on disconnect.
	 *
	 * @default 1_000_000
	 */
	maxConnections?: number;

	/**
	 * Hard cap on the active topic registry. When the cap is reached,
	 * the oldest insertion-order topic is dropped on the next `join()`
	 * for a new topic.
	 *
	 * @default 1_000_000
	 */
	maxTopics?: number;

	/**
	 * Binary wire transport for presence frames.
	 *
	 * When `true` (the default), a binary-capable client (one that advertised
	 * `presence.protocol:1`) receives binary topic frames encoded by the
	 * presence codec, and every other client - plus any platform without the
	 * `publishWire`/`sendWire` methods - receives the identical JSON frames.
	 * Fully transparent: the client `presence()` store decodes binary frames back
	 * to the same `{ event, data }` the JSON path produced.
	 *
	 * The codec is stateless: a roster frame is encoded once and fanned out to
	 * all subscribers (encode-once-send-many), which suits presence's
	 * infrequent-but-full-roster broadcasts.
	 *
	 * Set `false` to force JSON for every client - useful to compare wire sizes
	 * or on a platform whose binary methods you do not want exercised.
	 *
	 * @default true
	 */
	binary?: boolean;

	/**
	 * Dynamic field names (set via {@link PresenceTracker.update}) that end with
	 * the connection that sent them last: when it leaves the topic and the user
	 * still has another one, everybody receives `null` for the field. A field
	 * that is set stays set until then, so send `false` or `null` to end it.
	 *
	 * They are broadcast live and repeated by the heartbeat, but NEVER included
	 * in the `state` snapshot or `list()`, so somebody who joins sees one with
	 * the next change or heartbeat. Identity fields (from `select`) and durable
	 * `update()` fields not listed here ride the snapshot normally.
	 *
	 * @example
	 * ```js
	 * const presence = createPresence({ transient: ['typing', 'selection'] });
	 * ```
	 *
	 * @default [] // every update() field is durable
	 */
	transient?: string[];

	/**
	 * Minimum gap in milliseconds between two diff publishes for a topic.
	 *
	 * The byte caps bound how much dynamic state a user can retain; this bounds
	 * how often it is fanned out to every topic subscriber. The default caps a
	 * topic at roughly 60 diff publishes per second. Pass `0` to coalesce only
	 * within the current event-loop iteration and publish on the next tick.
	 *
	 * @default 16
	 */
	topicThrottle?: number;

	/**
	 * Milliseconds a member whose last connection dropped stays in the roster
	 * before its `leave` goes out. A connection that joins the topic under the
	 * same presence key (the `key` field of `select`'s result, so the identity
	 * the server authenticated) inside the window takes the entry back with no
	 * leave and no join diff, so a network blip or a reload does not flap the
	 * roster. While held, the member still appears in snapshots, heartbeats,
	 * `list()` and `count()`; its transient fields stay as last sent until it
	 * returns, which ends them, or leaves.
	 *
	 * Grace applies only to a close that reaches `hooks.close` and that
	 * `mayHoldAfterClose(ctx)` from `svelte-adapter-uws/connection` accepts: a
	 * code a reload, a navigation, a network drop, a server fault or a server
	 * restart produces: 1000, 1001, 1005 (no code), 1006 (no close frame), 1011
	 * (a server fault such as a throwing hook), 1012 or 1014. A native recovery 1013 also qualifies. Any other code
	 * leaves at once - the client's 4410 (`close({ leave: true })`), a policy
	 * or auth refusal or a revocation (1008, 4401, 4403), and every other code
	 * the server or the app chose. Of the closes a server sends, only 1008,
	 * 4401 and 4403 keep the client away; after a deliberate 1013, 4429 or an application
	 * code it reconnects and joins again. `ws.end(1000)` and `ws.close()`
	 * (1006) read as a navigation and a drop and are held. An explicit
	 * `leave()`, an unsubscribe, a context without a `code` and a connection
	 * whose selected data has no key field also leave at once. Held members
	 * count against `maxConnections` together with live connections; at the cap
	 * the oldest hold sends its leave early. The window is per process: a
	 * reconnect that lands on another worker or node is a fresh join there.
	 *
	 * @default 0
	 */
	grace?: number;

	/**
	 * Maximum serialized size (bytes) of one `update()` fields blob.
	 *
	 * An over-cap (or unserializable) update is silently dropped - presence is
	 * best-effort fire-and-forget, mirroring the cursor plugin's `maxDataBytes`
	 * (same default, same behavior). Legitimate presence fields are small
	 * (a typing flag, a selection range), so the default is never reached in
	 * practice.
	 *
	 * @default 8192
	 */
	maxFieldsBytes?: number;

	/**
	 * Cumulative serialized-size budget (bytes) for one user's durable
	 * `update()` fields on a topic.
	 *
	 * Durable fields ride every future `state` snapshot and heartbeat, so the
	 * per-frame `maxFieldsBytes` cap alone would still let a client accumulate
	 * unbounded stored state (and unbounded snapshot fan-out) one small frame
	 * at a time. An update that would exceed the budget is dropped whole -
	 * no partial merge.
	 *
	 * @default 65536
	 */
	maxTotalFieldsBytes?: number;

	/**
	 * Maximum number of presence topics tracked for one connection.
	 *
	 * `maxTotalFieldsBytes` is a per-topic/user budget. Without a separate
	 * membership cap, one connection could multiply that budget by the global
	 * one-million-topic registry limit. At the defaults, the two options bound
	 * one connection's retained dynamic fields to about 6.25 MiB. A connection
	 * gets the messages of a topic beyond the cap without being in its roster,
	 * and the server logs that once per process.
	 *
	 * @default 100
	 */
	maxTopicsPerConnection?: number;

	/**
	 * Allowlist for dynamic fields accepted from wire `presence-update` frames.
	 *
	 * Unset (the default), client frames cannot add any durable or transient
	 * fields. Set this to accept only the listed names. Listing a reserved name
	 * is a deliberate application policy decision; prototype gadget names are
	 * always removed from the allowlist.
	 *
	 * Direct server calls to {@link PresenceTracker.update} retain the existing
	 * reserved-name guard when this option is omitted. When configured, the same
	 * allowlist also applies to direct calls.
	 *
	 * @example
	 * ```js
	 * const presence = createPresence({ clientUpdateFields: ['typing', 'selection'] });
	 * ```
	 *
	 * @default undefined // wire presence-update frames accept no fields
	 */
	clientUpdateFields?: string[];
}

export interface PresenceTracker<Selected extends Record<string, any> = Record<string, any>> {
	/**
	 * Add a connection to a topic's presence list.
	 *
	 * Call this from your `subscribe` hook. Automatically ignores `__`-prefixed
	 * internal topics (prevents recursion). Idempotent - calling twice for the
	 * same ws + topic is a no-op.
	 *
	 * What happens:
	 * 1. Adds the user to the topic's presence map
	 * 2. Buffers a `join` entry into the next diff broadcast (microtask-flushed)
	 * 3. Subscribes this ws to the presence channel
	 * 4. Sends the full current snapshot (`state`) to this ws
	 *
	 * @example
	 * ```js
	 * export function subscribe(ws, topic, { platform }) {
	 *   if (topic !== 'room') return false; // a topic this hook does not know
	 *   presence.join(ws, topic, platform);
	 * }
	 * ```
	 * @throws {TypeError} Topic contains quotes, backslashes, or control characters.
	 */
	join(ws: PortableWebSocket<any>, topic: string, platform: Platform): void;

	/**
	 * Remove a connection from all topics.
	 *
	 * Call this from your `close` hook. Handles multi-tab correctly:
	 * if the user has other connections still open, they stay present.
	 * Only buffers a `leave` entry into the next diff when the
	 * last connection closes. Always immediate: the `grace` window applies
	 * through `hooks.close`, which reads the close context.
	 *
	 * @example
	 * ```js
	 * export function close(ws, { platform }) {
	 *   presence.leave(ws, platform);
	 * }
	 * ```
	 */
	leave(ws: PortableWebSocket<any>, platform: Platform): void;

	/**
	 * Release the local grace hold for one topic and string roster key. Returns
	 * true when it removed the hold locally. It attempts to publish the leave
	 * diff before returning. A member
	 * that has a live connection on this topic, or an absent key, returns false.
	 * The freed hold no longer counts against `maxConnections`.
	 */
	releaseHeld(topic: string, key: string): boolean;

	/**
	 * Send the current presence snapshot (`state`) to a connection without joining.
	 *
	 * Use this for observers (admin dashboards, spectators) who want to
	 * see who's present without being counted as present themselves. With an
	 * application authorization hook or armed wire authorization, grant the
	 * base topic before requesting the snapshot.
	 *
	 * This server call runs immediately. Route client `presence-snapshot`
	 * requests through `hooks.message` to apply `snapshotRateLimit`.
	 *
	 * @example
	 * ```js
	 * export async function open(ws, { platform }) {
	 *   if (!ws.getUserData().admin) return;
	 *   await platform.subscribe(ws, 'lobby');
	 *   presence.sync(ws, 'lobby', platform);
	 * }
	 * ```
	 */
	sync(ws: PortableWebSocket<any>, topic: string, platform: Platform): void;

	/**
	 * Set dynamic fields on the present user as a field-level delta.
	 *
	 * Only fields whose value actually changed are merged into the user and
	 * broadcast in the next `diff` under `updates[key]` - so a typing toggle
	 * sends `{ typing: true }`, not the whole user object. The update applies to
	 * the user (per dedup key), so any of a multi-tab user's connections may call
	 * it and every observer sees one change. An update where no field changed is a
	 * no-op, and so is one for a connection that is not present on the topic. While
	 * a repeated join of the subscribe hook waits, its fields wait with it.
	 *
	 * Fields listed in the `transient` option are broadcast live and in the
	 * heartbeat, stay out of the `state` snapshot, and end with the connection
	 * that sent them last, also when it repeated the value. Other `update()`
	 * fields are durable and ride the snapshot.
	 *
	 * This method is the trusted server-side path. Server-reserved field names
	 * (the dedup key field, `id`, `role`, `__`-prefixed, `constructor`,
	 * `prototype`, credential-shaped names) are stripped by default. The
	 * `clientUpdateFields` option replaces that guard with an explicit allowlist
	 * and independently gates wire `presence-update` frames. The whole update is
	 * silently dropped when it exceeds `maxFieldsBytes` or the user's
	 * `maxTotalFieldsBytes` cumulative budget.
	 *
	 * @example
	 * ```js
	 * // a typing indicator that ends with the tab (with `transient: ['typing']`)
	 * presence.update(ws, 'room', { typing: true }, platform);
	 * ```
	 */
	update(ws: PortableWebSocket<any>, topic: string, fields: Record<string, any>, platform: Platform): void;

	/**
	 * Get the current presence list for a topic.
	 *
	 * Each entry is the same shape the `state` snapshot puts on the wire: the
	 * identity produced by `select` plus the durable `update()` fields, minus
	 * anything named in `transient`. An SSR render and the client's first
	 * WebSocket snapshot therefore agree, instead of the page appearing
	 * without typing / selection / lock state until the socket opens.
	 *
	 * Returns deep copies when data is JSON-serializable.
	 * Falls back to shared references for non-cloneable data.
	 *
	 * Use in `load()` functions or API routes for SSR.
	 *
	 * @example
	 * ```js
	 * export async function load() {
	 *   return { users: presence.list('room') };
	 * }
	 * ```
	 */
	list(topic: string): Selected[];

	/**
	 * Get the number of unique users present on a topic.
	 *
	 * @example
	 * ```js
	 * export async function GET({ platform }) {
	 *   return json({ online: presence.count('room') });
	 * }
	 * ```
	 */
	count(topic: string): number;

	/** Clear all presence tracking state. */
	clear(): void;

	/**
	 * Drain any buffered `diff` publishes synchronously.
	 *
	 * Diffs are normally microtask-batched: multiple joins / leaves in the
	 * same tick collapse into one broadcast frame. Tests use this to
	 * assert on the wire output without awaiting the microtask queue.
	 * Production code rarely needs it; useful when a caller must make
	 * presence state visible before its own synchronous block returns.
	 *
	 * No-op when there is nothing buffered.
	 */
	flushDiffs(): void;

	/**
	 * Ready-made WebSocket hooks for zero-config presence.
	 *
	 * `subscribe` handles both regular topics (requests a presence join
	 * subject to the pacing and queue limits of `snapshotRateLimit`) and `__presence:*`
	 * topics (installs the same observer tap as `sync` and sends the current
	 * snapshot, under `snapshotRateLimit`). For a `__presence:*` topic it resolves to
	 * `null` once the tap is installed, `'INVALID_TOPIC'` for a name that cannot
	 * frame a snapshot topic, `'RATE_LIMITED'` when a newer request replaced one
	 * waiting under `snapshotRateLimit`, or the observer authorization's denial reason
	 * (`'FORBIDDEN'` when the check gives none).
	 * `unsubscribe` removes the user from a single topic's presence when the
	 * client unsubscribes without disconnecting.
	 * `message` handles the client's `{type:'presence-snapshot', topic}` reconnect
	 * frame by sending the current `state` under `snapshotRateLimit`. It accepts the envelope
	 * pre-parsed (`ctx.msg`, or a parsed object in `ctx.data`) or as raw frame
	 * bytes (`ctx.data`), and returns `true` when it owns the frame (so it can be
	 * chained with the cursor hook through one message handler) and `undefined`
	 * otherwise. Wire `message` into your message hook for late-join / reconnect
	 * snapshots to work (see the destructure example below).
	 *
	 * Both snapshot paths check observer access to the base topic with
	 * `platform.checkSubscribe` before installing the tap or sending the roster.
	 * `close` removes the connection from all topics, holding a member for
	 * `grace` ms only after a close code a drop or a navigation produces (see
	 * `grace`). Pass it the whole close context.
	 *
	 * @example
	 * ```js
	 * // src/hooks.ws.js
	 * import { presence } from '#lib/server/presence.js';
	 * export const { subscribe, unsubscribe, message, close } = presence.hooks;
	 * ```
	 */
	hooks: {
		subscribe(ws: PortableWebSocket<any>, topic: string, ctx: { platform: Platform }): void | Promise<string | null>;
		unsubscribe(ws: PortableWebSocket<any>, topic: string, ctx: { platform: Platform }): void;
		message(ws: PortableWebSocket<any>, ctx: { data: ArrayBuffer | Uint8Array | Record<string, any>; msg?: any; platform: Platform }): true | void;
		close(ws: PortableWebSocket<any>, ctx: { platform: Platform; code?: number; leave?: boolean }): void;
	};
}

/**
 * Create a presence tracker for real-time "who's online" features.
 *
 * @example
 * ```js
 * import { createPresence } from 'svelte-adapter-uws/plugins/presence';
 *
 * export const presence = createPresence({
 *   key: 'id',
 *   select: (userData) => ({ id: userData.id, name: userData.name })
 * });
 * ```
 */
export function createPresence<UserData = unknown, Selected extends Record<string, any> = Record<string, any>>(
	options?: PresenceOptions<UserData, Selected>
): PresenceTracker<Selected>;

/** Binary presence roster and field updates. */
export const PRESENCE_CAPABILITY: 'presence.protocol:1';
export const PRESENCE_SCHEMA_VERSION: 1;

/**
 * Build a stateless presence codec for shared roster and field-update broadcasts.
 * Pass it to `platform.publishWire` or `platform.sendWire`.
 * Returns `null` when `binary: false` forces JSON for every client.
 */
export function createPresenceWireCodec(
	options?: Pick<PresenceOptions, 'binary'>
): {
	capability: typeof PRESENCE_CAPABILITY;
	schemaVersion: typeof PRESENCE_SCHEMA_VERSION;
	encode: (event: string, data: unknown) => Uint8Array | null;
} | null;
