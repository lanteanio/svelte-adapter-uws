/**
 * Presence plugin for svelte-adapter-uws.
 *
 * Tracks which users are connected to which topics and provides live
 * presence lists. Handles multi-tab dedup (same user, multiple connections
 * = one presence entry) via a configurable key field.
 *
 * Zero impact on the adapter core - this is a standalone module that
 * uses ws.subscribe(), platform.publish(), and platform.send().
 *
 * MULTI-TENANT NOTE
 * In a single-process deployment running multiple tenants, the plugin's
 * `Map<topic, ...>` state is keyed by the topic name verbatim. Two
 * tenants whose UI happens to share a room name (`'lobby'`, `'support'`,
 * `'chat-1'`) will collide on the SAME map entry: tenant A's roster
 * includes tenant B's members and vice versa. The fix is at the call
 * site - prefix room/topic names with a tenant scope before passing
 * them to `presence.join` / `presence.list`:
 *
 *     presence.join(ws, 'org-' + ctx.user.tenantId + ':lobby', platform);
 *     presence.list('org-' + ctx.user.tenantId + ':lobby');
 *
 * Same recommendation for `groups`, `replay`, and `cursor` plugins.
 * Live.room consumers can lift this into their `topic: (ctx, room) =>
 * 'org-' + ctx.user.tenantId + ':' + room` factory once and forget it.
 *
 * @module svelte-adapter-uws/plugins/presence
 */

const TOPIC_PREFIX = '__presence:';

/** Tells a waiting join from a waiting snapshot of the same topic. */
const JOIN_REQUEST = 'join:';

// The roster tap is a DERIVED subscription: it is deliberately kept alive
// across a participant leave (so a co-resident observer's roster does not
// freeze) and released only on socket close. Declaring the prefix is what makes
// `platform.unsubscribe(ws, topic)` release it too, so a kick, ban or lease
// expiry stops the roster and its live diffs instead of leaving the revoked
// client subscribed to the channel the revocation was about.
registerDerivedTopicPrefix(TOPIC_PREFIX);

import { containRejection } from '../../runtime/utils/callback-result.js';
import { assertSafeTopic } from '../_shared/topic.js';
import { encodePresence, PRESENCE_CAPABILITY, PRESENCE_SCHEMA_VERSION } from './codec.js';
import { setTimer, clearTimer, setIntervalTimer, clearIntervalTimer } from '../../runtime/runtime.js';
import { detachName, isValidWireTopic } from '../../runtime/utils/topic.js';
import { createFixedDelayQueue } from '../../runtime/utils/timing-wheel.js';
import { trackedSubscribe, trackedUnsubscribe, observableSubscriptions, subscribeMemberTap, releaseMemberTap, observeSubscriptionRemovals, registerDerivedTopicPrefix, markSideEffectHooks, afterServerGrant, authorizeDerivedSubscribe } from '../../runtime/utils/ws-symbols.js';
import { isSensitiveFieldName, isStructurallyUnsafeFieldName, MAX_PROJECTION_DEPTH, exceedsDepth, isUnsafeProjectionFieldName } from '../_shared/sensitive.js';
import { readPluginOptions, assertBooleanOption, assertStringArrayOption, assertTimerCeiling } from '../_shared/options.js';
import { mayHoldAfterClose } from '../../runtime/utils/close-contract.js';
import { reportSubscribeHookError } from '../../runtime/utils/hook-failure-diagnostic.js';
import { createSnapshotRateLimit, SNAPSHOT_RATE_LIMIT_KEYS } from '../_shared/snapshot-rate-limit.js';

export { PRESENCE_CAPABILITY, PRESENCE_SCHEMA_VERSION };

/** The keys createPresence reads; anything else draws one unknown-key warning. */
const PRESENCE_OPTION_KEYS = new Set([
	'key', 'select', 'heartbeat', 'maxConnections', 'maxTopics', 'binary', 'transient',
	'topicThrottle', 'maxFieldsBytes', 'maxTotalFieldsBytes', 'maxTopicsPerConnection', 'clientUpdateFields',
	'grace', 'snapshotRateLimit'
]);

/**
 * @typedef {Object} PresenceOptions
 * @property {boolean | { cooldownMs?: number, burst?: number, refillPerSec?: number }} [snapshotRateLimit] - Limits client snapshot requests and joins on each socket.
 * @property {string} [key='id'] - Field in the selected data that uniquely identifies a user.
 *   Used for multi-tab dedup: if two connections share the same key value, they count as one
 *   presence entry. If the field is missing from the data, each connection is tracked separately.
 * @property {(userData: any) => Record<string, any>} [select] - Function to extract the public
 *   presence data from the connection's userData (whatever your `upgrade` handler returned).
 *   Only the selected fields are broadcast to other clients. By default the
 *   projection copies only the configured `key` field, and only when its name
 *   is structurally safe and its value is a string or finite number. Display
 *   names, profiles, transport metadata and every other field require an
 *   explicit `select` allowlist.
 *
 *   The sensitive-name guard applies to the `key` field too, with no exemption: the
 *   resolved dedup key is broadcast as the roster key in every frame, so a
 *   credential-shaped one must not survive. Nominating `key: 'sessionId'`
 *   logs a warning at construction and falls back to per-connection entries
 *   (no multi-tab dedup) rather than publishing the value - dedup on a
 *   non-secret identifier, or pass an explicit `select` if the field really
 *   is one.
 *
 *   Cursor follows the same fail-closed rule, with `id` as its sole default
 *   identity field.
 *   An explicit selector is an application-owned policy override and its
 *   return value is used as-is. Prefer an allowlist such as
 *   `select: (ud) => ({ id: ud.id, name: ud.name })`.
 *
 *   Must return data with a JSON form (plain objects, arrays, strings, numbers,
 *   booleans, null) since the result is sent over WebSocket. `join()` throws a
 *   TypeError otherwise.
 * @property {number} [heartbeat=30000] - Interval in milliseconds between heartbeat broadcasts.
 *   The server periodically publishes a `heartbeat` event to all presence topics carrying a
 *   `{userKey: data}` map of every active user. This refreshes each entry's `maxAge` timer on
 *   the client AND re-adds any entry the client swept while the user was still present, so
 *   live users do not flicker out when a `diff` is missed (e.g. transient network
 *   blip, JS thread saturation). Set this to a value shorter than the client's `maxAge`
 *   (default client `maxAge` is 90 s, so 30 s gives a 3x safety margin). Pass `0` to disable
 *   heartbeats entirely - which is not only a traffic decision. Presence diffs carry no
 *   sequence, so nothing else re-establishes a roster mid-session: with `0`, a missed `join`
 *   or `leave` diverges silently until the client rejoins, and against a client still running
 *   the default `maxAge` sweep the roster empties on its own about 135 s after the last diff,
 *   with no dropped frame involved. The opt-out is only complete when clients also pass
 *   `maxAge: 0` to `presence()`; the constructor warns once when it sees `heartbeat: 0`.
 * @property {boolean} [binary=true] - When true (the default), presence frames go
 *   to binary-capable clients as compact `0x03` frames via the presence codec and
 *   to everyone else as the identical JSON frames; fully transparent. Set `false`
 *   to force JSON for every client (e.g. to compare wire sizes, or on a platform
 *   whose `publishWire`/`sendWire` you do not want exercised). The codec is
 *   stateless - a roster frame is encoded once and fanned out to all subscribers.
 * @property {string[]} [transient] - Dynamic field names (set via `update()`)
 *   that end with the connection that sent them. They are broadcast live and in
 *   the heartbeat, but never in the `state` snapshot, a `join` or `list()`.
 *   Typical: `['typing', 'selection']`. Identity fields (from `select`) and
 *   `update()` fields not listed here ride the snapshot normally. Default: none
 *   (every `update()` field is durable).
 * @property {number} [grace=0] - Milliseconds a member whose last connection
 *   dropped stays in the roster before its `leave` goes out. A connection that
 *   joins the topic under the same presence key inside that window takes the
 *   entry back with no leave or join diff, so a network blip does not flap the
 *   roster. Applies only through `hooks.close`, and only for a close code a
 *   drop, a navigation, a server fault, a server restart or native recovery produces
 *   (`mayHoldAfterClose` from `svelte-adapter-uws/connection` decides); the
 *   client's 4410 leave, a refusal or revocation code, an explicit `leave()`,
 *   an unsubscribe and a connection without its own key field leave at once.
 *   Held members count against `maxConnections`. 0 (default) leaves at once.
 * @property {number} [topicThrottle=16] - Minimum gap in milliseconds between
 *   two diff publishes for a topic. The byte caps bound how much state one user
 *   can retain; this bounds how often it is re-broadcast, which is the other
 *   half of the same amplification. The 16 ms default caps a topic at roughly
 *   60 diff publishes per second and matches the cursor plugin's option of the
 *   same name. Pass `0` to retain the old next-tick-only coalescing.
 * @property {number} [maxFieldsBytes=8192] - Maximum serialized size of one
 *   `update()` fields blob. An over-cap (or unserializable) update is silently
 *   dropped, mirroring the cursor plugin's `maxDataBytes`. Legitimate presence
 *   fields are small (a typing flag, a selection range), so the default is
 *   never reached in practice.
 * @property {number} [maxTotalFieldsBytes=65536] - Cumulative serialized-size
 *   budget for one user's durable `update()` fields on a topic. Durable fields
 *   ride every future `state` snapshot and heartbeat, so the per-frame cap
 *   alone would still let a client accumulate unbounded stored state one small
 *   frame at a time. An update that would exceed the budget is dropped whole
 *   (no partial merge).
 * @property {number} [maxTopicsPerConnection=100] - Maximum presence topics
 *   tracked for one connection. Together with `maxTotalFieldsBytes`, this caps
 *   one connection's retained dynamic-field footprint at about 6.25 MiB by
 *   default instead of allowing the global one-million-topic registry limit to
 *   multiply the per-entry budget. A connection gets the messages of a topic
 *   beyond the cap without being in its roster; the log says so once.
 * @property {string[]} [clientUpdateFields] - Allowlist for field names accepted
 *   from wire `presence-update` frames. Unset (the default), client frames may
 *   not add any dynamic fields. Set it to accept only the listed names. Direct
 *   server calls to `update()` retain the reserved-name guard; when this option
 *   is set, the same allowlist also applies to direct calls.
 */

/**
 * Where a value that JSON.stringify refused has no JSON form, and why. Never
 * the value itself.
 * @param {any} root
 * @returns {string}
 */
function findNonJson(root) {
	const parents = new Set();
	/** @param {any} value @param {string} path @param {string} key @returns {string | null} */
	const visit = (value, path, key) => {
		const at = path || 'the result';
		if (typeof value === 'bigint') return at + ' is a BigInt';
		if (value === null || typeof value !== 'object') return null;
		if (parents.has(value)) return at + ' refers back to an object that contains it';
		if (parents.size >= MAX_PROJECTION_DEPTH) return at + ' is nested too deeply';
		if (typeof value.toJSON === 'function') {
			let json;
			try { json = value.toJSON(key); } catch { return at + ' has a toJSON() that throws'; }
			if (json !== value) return visit(json, path, key);
		}
		parents.add(value);
		for (const k of Object.keys(value)) {
			const childPath = Array.isArray(value) ? `${path}[${k}]` : path ? `${path}.${k}` : k;
			let child;
			try { child = value[k]; } catch { return childPath + ' has a getter that throws'; }
			const found = visit(child, childPath, k);
			if (found) return found;
		}
		parents.delete(value);
		return null;
	};
	return visit(root, '', '') ?? 'a value in it cannot be serialized';
}

/**
 * @typedef {Object} PresenceTracker
 * @property {(ws: any, topic: string, platform: import('../../index.js').Platform) => void} join -
 *   Add a connection to a topic's presence. Call this from your `subscribe` hook.
 *   Automatically ignores `__`-prefixed internal topics. Idempotent.
 * @property {(ws: any, platform: import('../../index.js').Platform) => void} leave -
 *   Remove a connection from all topics. Call this from your `close` hook.
 * @property {(topic: string, key: string) => boolean} releaseHeld -
 *   Release one grace-held roster key and attempt to publish its leave at once.
 * @property {(ws: any, topic: string, platform: import('../../index.js').Platform) => void} sync -
 *   Send the current presence list to a single connection without joining.
 *   Use this for admin dashboards or observers who want to see presence
 *   without being present themselves.
 * @property {(ws: any, topic: string, fields: Record<string, any>, platform: import('../../index.js').Platform) => void} update -
 *   Set dynamic fields on the present user (typing, selection, a lock map), as a
 *   field-level delta: only fields whose value changed are merged into the user
 *   and broadcast in the next `diff` under `updates[key]`. The update applies to
 *   the user (per dedup key), so any of a multi-tab user's connections may call
 *   it. A connection that is not present on the topic is a silent no-op, but
 *   while a repeated join of the subscribe hook waits, its fields wait with it. Fields
 *   named in the `transient` option are broadcast live and in the heartbeat, but
 *   excluded from the snapshot, and end with the connection that sent them. Server-reserved field names (identity / credential-shaped; see the
 *   `clientUpdateFields` option) are stripped, and the whole update is dropped
 *   when it exceeds `maxFieldsBytes` or the user's `maxTotalFieldsBytes` budget.
 *   No-op if no field actually changed.
 * @property {(topic: string) => Record<string, any>[]} list -
 *   Get the current presence list for a topic. Use in load() functions or API routes.
 *   Each entry is the same shape the `state` snapshot puts on the wire: the
 *   identity from `select` plus the durable `update()` fields, minus anything
 *   named in `transient` - so an SSR render and the client's first WebSocket
 *   snapshot agree. Returns deep copies (via structuredClone) when data is
 *   JSON-serializable. Falls back to shared references for non-cloneable data.
 * @property {(topic: string) => number} count -
 *   Get the number of unique users present on a topic.
 * @property {() => void} clear -
 *   Clear all presence tracking state.
 * @property {{ subscribe: Function, unsubscribe: Function, close: Function }} hooks -
 *   Ready-made WebSocket hooks. subscribe handles join, unsubscribe removes
 *   from a single topic, close removes from all topics.
 */

/**
 * Recursion budget for deepEqual. A presence field nested thousands of
 * levels deep (a hostile `presence-update` frame - the plugin's own
 * JSON.parse path has no depth limit) would otherwise blow the stack with a
 * RangeError out of the message hook. A few hundred levels is generous for
 * presence data (a typing flag, a selection range, a lock map).
 */
const DEEP_EQUAL_MAX_DEPTH = 256;

/**
 * Per-field JSON framing charged against `maxTotalFieldsBytes` alongside the
 * name and value: the colon and the comma separating this field from the next.
 * Without it the budget bounds the values but not the serialized entry, which
 * is what actually rides every snapshot and heartbeat.
 *
 * Two rather than four because the name is charged as `JSON.stringify(name)`,
 * which already includes the surrounding quotes - and, more to the point, the
 * ESCAPING. Charging the raw name under-counted by up to six times: a control
 * character is one byte raw and six once serialized (U+0001 becomes a six-byte
 * escape), and the serialized form is what lands in every frame. A name made
 * of them bought roughly six times the documented budget in retained state.
 */
const JSON_FIELD_OVERHEAD_BYTES = 2;
const fieldNameBytes = (name) => Buffer.byteLength(JSON.stringify(name)) + JSON_FIELD_OVERHEAD_BYTES;

/**
 * Set once the `heartbeat: 0` pairing warning has been printed. Process-wide
 * rather than per-instance: an app that turns the heartbeat off usually does it
 * for every presence instance it builds, and the message is the same each time.
 */
let heartbeatOptOutWarned = false;
let topicCapWarned = false;

/**
 * Deep equality check for presence data.
 * Handles plain objects, arrays, Date, and primitives. Set and Map are
 * compared by membership/entries but only reliably for primitive members
 * and primitive keys (object members use identity via has()).
 * Cycle-safe via pair tracking: if the same (a, b) pair is encountered
 * again during recursion, it is assumed equal (co-inductive equality).
 * Shared subobjects are handled correctly - the same object appearing
 * in multiple fields does not trigger false positives.
 * Depth-capped (DEEP_EQUAL_MAX_DEPTH): past the cap the check stops
 * recursing and reports UNEQUAL rather than throwing - the safe direction,
 * since "changed" just stores and broadcasts the new value.
 * @param {any} a
 * @param {any} b
 * @param {Map<any, Set<any>>} [seen]
 * @param {number} [depth]
 * @returns {boolean}
 */
function deepEqual(a, b, seen, depth) {
	if (a === b) return true;
	if (a == null || b == null || typeof a !== typeof b) return false;
	if (typeof a !== 'object') return false;

	depth = (depth || 0) + 1;
	if (depth > DEEP_EQUAL_MAX_DEPTH) {
		// Past the cap, fall back to a serialized comparison rather than
		// reporting UNEQUAL. Reporting unequal looks like the safe direction
		// but is not: an unchanged deep value would then re-broadcast on every
		// frame at zero byte-budget cost (the delta is 0), handing a client an
		// O(subscribers) fan-out it can repeat forever with an identical
		// payload - exactly the amplification the field-level delta prevents.
		// Anything deep enough to blow the stack here was already rejected by
		// the JSON.stringify size check update() runs before change detection.
		try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
	}

	if (!seen) seen = new Map();
	const seenB = seen.get(a);
	if (seenB && seenB.has(b)) return true;
	if (!seenB) seen.set(a, new Set([b]));
	else seenB.add(b);

	if (a instanceof Date) return b instanceof Date && a.getTime() === b.getTime();
	if (b instanceof Date) return false;

	if (a instanceof Set) {
		if (!(b instanceof Set) || a.size !== b.size) return false;
		for (const v of a) if (!b.has(v)) return false;
		return true;
	}
	if (b instanceof Set) return false;

	if (a instanceof Map) {
		if (!(b instanceof Map) || a.size !== b.size) return false;
		for (const [k, v] of a) {
			if (!b.has(k) || !deepEqual(b.get(k), v, seen, depth)) return false;
		}
		return true;
	}
	if (b instanceof Map) return false;

	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i], seen, depth)) return false;
		}
		return true;
	}
	if (Array.isArray(b)) return false;

	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (const k of keysA) {
		if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k], seen, depth)) return false;
	}
	return true;
}

/**
 * Build the fail-closed default selector for one tracker. Only the configured
 * dedup key is copied, and only when the field name is safe and its value is a
 * stable JSON scalar (string or finite number). Every display/profile field
 * requires an explicit application allowlist.
 *
 * @param {string} keyField
 * @returns {(obj: unknown) => Record<string, string | number>}
 */
function makeDefaultPresenceSelect(keyField) {
	return function defaultPresenceSelect(obj) {
		const selected = {};
		if (
			!obj ||
			typeof obj !== 'object' ||
			isSensitiveFieldName(keyField) ||
			isStructurallyUnsafeFieldName(keyField)
		) return selected;

		let value;
		try {
			if (!Object.prototype.hasOwnProperty.call(obj, keyField)) return selected;
			value = obj[keyField];
		} catch {
			return selected;
		}
		if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
			return selected;
		}
		Object.defineProperty(selected, keyField, {
			value,
			enumerable: true,
			configurable: true,
			writable: true
		});
		return selected;
	};
}

/**
 * Create a presence tracker.
 *
 * @param {PresenceOptions} [options]
 * @returns {PresenceTracker}
 *
 * @example
 * ```js
 * // src/lib/server/presence.js
 * import { createPresence } from 'svelte-adapter-uws/plugins/presence';
 *
 * export const presence = createPresence({
 *   key: 'id',
 *   select: (userData) => ({ id: userData.id, name: userData.name })
 * });
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js - zero-config (just spread hooks)
 * import { presence } from '#lib/server/presence.js';
 *
 * export const { subscribe, unsubscribe, close } = presence.hooks;
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js - with custom logic
 * import { presence } from '#lib/server/presence.js';
 *
 * export function subscribe(ws, topic, ctx) {
 *   if (topic === 'vip' && !ws.getUserData().isVip) return false;
 *   return presence.hooks.subscribe(ws, topic, ctx);
 * }
 *
 * export const { unsubscribe, close } = presence.hooks;
 * ```
 *
 * @example
 * ```js
 * // +page.server.js - server-side presence for SSR
 * import { presence } from '#lib/server/presence.js';
 *
 * export async function load() {
 *   return { users: presence.list('room'), online: presence.count('room') };
 * }
 * ```
 */
export function createPresence(options = {}) {
	// null means "not set" for every option, as in the adapter's own config.
	options = readPluginOptions(options, {
		factory: 'createPresence',
		types: 'PresenceOptions in svelte-adapter-uws/plugins/presence',
		known: PRESENCE_OPTION_KEYS,
		nested: { snapshotRateLimit: SNAPSHOT_RATE_LIMIT_KEYS }
	});
	const snapshots = createSnapshotRateLimit('presence', options.snapshotRateLimit);
	// Checked here rather than at the first join, where a non-function select
	// would only fail once a user is already connecting.
	if (options.select !== undefined && typeof options.select !== 'function') {
		throw new Error('presence: select must be a function');
	}
	assertStringArrayOption('presence: transient', options.transient);
	const keyField = options.key || 'id';
	const select = options.select || makeDefaultPresenceSelect(keyField);

	// A credential-shaped dedup key cannot work with the default projection,
	// and must not be made to: the resolved key becomes the roster map key in
	// every wire frame, so honouring `key: 'sessionId'` would broadcast the
	// session token to every peer. The field is dropped, dedup falls back to
	// the per-connection key, and the app is TOLD - silently losing multi-tab
	// dedup is what made this hard to diagnose before.
	if (!options.select && (isSensitiveFieldName(keyField) || isStructurallyUnsafeFieldName(keyField))) {
		console.warn(
			`[svelte-adapter-uws] presence: key field '${keyField}' is credential-shaped, so the default select() drops it ` +
			'and each connection gets its own presence entry (no multi-tab dedup). The dedup key is ' +
			'broadcast as the roster key, so it must not be a secret: dedup on a non-secret identifier ' +
			`(e.g. a user id), or pass an explicit select() that returns '${keyField}' if it really is one.`
		);
	}
	// Default 30 s heartbeat keeps the client's `maxAge` sweep self-healing:
	// a still-present user re-appears on the next heartbeat after their
	// entry ages out of the local map. Apps that want zero heartbeat
	// traffic (no `maxAge` consumers, or out-of-band liveness) pass
	// `heartbeat: 0` explicitly to opt out.
	const heartbeatMs = options.heartbeat ?? 30000;
	if (typeof heartbeatMs !== 'number' || !Number.isFinite(heartbeatMs) || heartbeatMs < 0) {
		throw new Error('presence: heartbeat must be a non-negative number');
	}
	assertTimerCeiling('presence: heartbeat', heartbeatMs);
	// `heartbeat: 0` is only half a decision, and the other half lives on the
	// client where this constructor cannot see it. Diffs carry no sequence, so
	// the heartbeat is both the refresh that holds an entry inside the client's
	// `maxAge` window and the only thing that re-adds one the sweep removed.
	// Turned off against a default client, a room where nobody joins, leaves or
	// updates empties itself within one sweep past the window - no dropped frame
	// required - and nothing restores it until that client reconnects. Paired
	// with `maxAge: 0` it is sound: nothing decays, and a dropped diff is simply
	// permanent. Warn once per process rather than per instance, and say which
	// client option completes the pair.
	if (heartbeatMs === 0 && !heartbeatOptOutWarned) {
		heartbeatOptOutWarned = true;
		console.warn(
			'[svelte-adapter-uws] presence: heartbeat: 0 removes the periodic full-roster broadcast, which is the ' +
			"only thing that refreshes a client's maxAge window and the only thing that re-adds an entry its sweep " +
			'removed. Clients on the default 90 s maxAge will empty their rosters roughly 135 s after the last diff. ' +
			'Pass maxAge: 0 to presence() on the client to complete the opt-out, or keep a heartbeat shorter than ' +
			'a third of the client maxAge.'
		);
	}
	const maxConnections = options.maxConnections ?? 1_000_000;
	const maxTopics = options.maxTopics ?? 1_000_000;
	const maxTopicsPerConnection = options.maxTopicsPerConnection ?? 100;
	const graceMs = options.grace ?? 0;
	if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs < 0) {
		throw new Error('presence: grace must be a non-negative number');
	}
	assertTimerCeiling('presence: grace', graceMs);

	if (!Number.isInteger(maxConnections) || maxConnections < 1) {
		throw new Error('presence: maxConnections must be a positive integer');
	}
	if (!Number.isInteger(maxTopics) || maxTopics < 1) {
		throw new Error('presence: maxTopics must be a positive integer');
	}
	if (!Number.isInteger(maxTopicsPerConnection) || maxTopicsPerConnection < 1) {
		throw new Error('presence: maxTopicsPerConnection must be a positive integer');
	}
	// Joins of the subscribe hook have a budget of their own, so a page that joins
	// its rooms still gets the snapshots of its stores. The bucket has a token
	// for every allowed room, but the cooldown and queue each track at most 4,096.
	const joins = createSnapshotRateLimit('presence', options.snapshotRateLimit, JOIN_REQUEST, maxTopicsPerConnection);

	// update() ingress bounds. The per-frame byte cap mirrors the cursor
	// plugin's maxDataBytes (same default, same drop-don't-throw behavior):
	// legitimate presence fields are small (a typing flag, a selection range),
	// so 8 KB is never reached in practice. The cumulative per-entry budget
	// bounds what one user can ACCUMULATE across many under-cap frames -
	// durable fields ride every future state snapshot and heartbeat, so the
	// per-frame cap alone would still allow unbounded stored state (and
	// unbounded snapshot fan-out) one small frame at a time. 64 KB gives
	// headroom for several distinct fields (8x the per-frame cap) while
	// keeping the snapshot bloat a single entry can cause tightly bounded.
	const maxFieldsBytes = options.maxFieldsBytes ?? 8192;
	const maxTotalFieldsBytes = options.maxTotalFieldsBytes ?? 65536;
	// Lower bound on the gap between two diff publishes for a topic. The byte
	// caps above bound how much state one user can retain; this bounds how OFTEN
	// that state is re-broadcast, which is the other half of the same
	// amplification - a client sending tick-separated updates otherwise produces
	// one topic-wide publish each, times every subscriber. Passing 0 keeps the
	// long-standing behaviour exactly (coalesce within one event-loop iteration
	// and publish on the next). The secure default matches cursor: roughly one
	// topic-wide publish per display frame. Apps that need the former next-tick
	// latency can opt out explicitly with 0.
	const topicThrottle = options.topicThrottle ?? 16;

	if (!Number.isInteger(maxFieldsBytes) || maxFieldsBytes < 1) {
		throw new Error('presence: maxFieldsBytes must be a positive integer');
	}
	if (!Number.isInteger(maxTotalFieldsBytes) || maxTotalFieldsBytes < 1) {
		throw new Error('presence: maxTotalFieldsBytes must be a positive integer');
	}
	// What arrives for a waiting join goes through update() as one object once it
	// lands. Its JSON is one byte longer than the count of its fields.
	const maxEarlyFieldsBytes = Math.min(maxFieldsBytes - 1, maxTotalFieldsBytes);
	if (typeof topicThrottle !== 'number' || !Number.isFinite(topicThrottle) || topicThrottle < 0) {
		throw new Error('presence: topicThrottle must be a non-negative number');
	}
	assertTimerCeiling('presence: topicThrottle', topicThrottle);

	// Wire presence-update frames are fail closed: without an explicit
	// allowlist they cannot add durable or transient fields. Direct server calls
	// retain the reserved-name guard for compatibility. When configured, the
	// allowlist applies to both paths and is the deliberate escape hatch for an
	// app that accepts a client-owned display field such as `role`.
	// A bare string is the obvious typo. Silently treating it as the omitted
	// fail-closed default would make the requested client update disappear, so
	// it is refused, and so is a non-string entry, which could never match.
	assertStringArrayOption('presence: clientUpdateFields', options.clientUpdateFields);
	const clientUpdateFields = Array.isArray(options.clientUpdateFields)
		? new Set(options.clientUpdateFields)
		: null;
	// The allowlist is an escape hatch for identity-ish names an app really
	// does let clients write (a display `role`). It is NOT a way to opt into
	// the prototype gadgets: those must never become properties of a wire
	// object, whatever the app asked for.
	if (clientUpdateFields) {
		for (const gadget of ['__proto__', 'constructor', 'prototype']) {
			clientUpdateFields.delete(gadget);
		}
	}

	// A trusted direct `presence.update(ws, topic, { role })` is still subject
	// to the historical reserved-name guard. Say so once per finite reserved
	// name outside production, so an intentional server-owned field is easy to
	// diagnose and opt into.
	//
	// Deliberately limited to the FINITE reserved names. The credential-shaped
	// and `__`-prefixed rules match an unbounded name space, so warning on
	// those would let a hostile client mint `aaaToken`, `bbbToken`, ... and
	// drive both an unbounded log and an unbounded dedup set from the wire.
	// They are also the names a server would never set on purpose, so a
	// warning there has no DX value to trade for that risk.
	// Compared on the FOLDED name, matching how isReservedField refuses. The
	// refusal case-folds and de-punctuates; this set did not, so exactly the
	// spellings the fold was widened to catch - `ID`, `Role`, `userId`,
	// `user_id`, `roles` - were refused in silence. The newly-refused names were
	// the only ones an app could not already see coming.
	const foldName = /** @param {string} k */ (k) => k.toLowerCase().replace(/[^a-z0-9]+/g, '');
	const foldedKeyField = foldName(keyField);
	const WARNABLE_RESERVED = new Set(
		[keyField, 'id', 'userId', 'role', 'roles', 'userRole', 'constructor', 'prototype']
			.map(foldName).filter(Boolean)
	);
	const warnedReservedFields = new Set();
	const warnOnReservedField = process.env.NODE_ENV === 'production'
		? null
		: /** @param {string} k */ (k) => {
			if ((k !== keyField && !WARNABLE_RESERVED.has(foldName(k))) || warnedReservedFields.has(k)) return;
			warnedReservedFields.add(k);
			console.warn(
				`[svelte-adapter-uws] presence.update(): field '${k}' is reserved and was dropped. ` +
				'Reserved names are the dedup key field, id, role, __-prefixed, ' +
				'constructor/prototype and credential-shaped names, so a client ' +
				'cannot overwrite the identity its peers see. If this call is ' +
				`server-owned and intentional, pass clientUpdateFields: ['${k}', ...] ` +
				'to replace the guard with an explicit allowlist.'
			);
		};

	/**
	 * Field names a direct update() may not write by default:
	 * the identity the server's own `select` produced (the dedup key field,
	 * `id`, `role` - a client-written value would impersonate it to peers),
	 * anything the default denylist treats as credential-shaped, and the
	 * `__`-prefixed / prototype-gadget names that must never become
	 * wire-object properties. A configured `clientUpdateFields` allowlist
	 * replaces this guard for direct calls and independently gates wire calls.
	 * @param {string} k
	 */
	function isReservedField(k) {
		// No keyField exemption here, unlike the default `select`: the select
		// projects what the SERVER already established, while update() writes
		// what a client asked for - the dedup key is precisely the field a
		// client must not be able to rewrite.
		//
		// Compared with separators removed and case folded, which the transport
		// half of the denylist already does and this half did not. The exact
		// comparison refused `id` and `role` while admitting `ID`, `Id`, `Role`,
		// `ROLE`, `userId` and `user_id` - so a client could not overwrite the
		// identity its peers see, but could plant a confusable one BESIDE it,
		// which spoofs any client rendering `entry.userId ?? entry.id`.
		// An empty fold carries no identity: unrelated Unicode or punctuation
		// names must not alias the configured key. Reserve its exact spelling.
		const folded = foldName(k);
		return (
			(foldedKeyField ? folded === foldedKeyField : k === keyField) ||
			folded === 'id' ||
			folded === 'userid' ||
			folded === 'role' ||
			folded === 'roles' ||
			folded === 'userrole' ||
			// MEMOISED in the shared predicate: direct update paths may reuse the
			// same dynamic field names at high frequency.
			isUnsafeProjectionFieldName(k)
		);
	}

	// Binary wire is on by default and fully transparent: a binary-capable client
	// receives compact `0x03` presence frames, everyone else (and any platform
	// without the publishWire/sendWire methods, e.g. the unit-test mock) receives
	// the identical JSON frames. `binary: false` forces JSON for everyone. The
	// codec is stateless: a roster frame is encoded once and fanned out to all
	// subscribers (the foundation's encode-once-send-many), the right trade for
	// presence's infrequent-but-full-roster broadcasts.
	const wireCodec = createPresenceWireCodec(options);

	// The platform reaches this plugin only per call (emit/emitTo receive it), never
	// at construction, so the codec is registered with the platform's wire-codec
	// registry lazily on first wire use. One registration per platform; a no-op on
	// a platform without the registry (the unit-test mock) or when binary is off.
	let wireCodecRegistered = false;
	function registerWireCodecOnce(platform) {
		if (wireCodecRegistered || !wireCodec) return;
		if (typeof platform.registerWireCodec === 'function') {
			platform.registerWireCodec(wireCodec);
			wireCodecRegistered = true;
		}
	}

	// Fields tagged transient belong to the connection that sent them last and
	// end when it leaves the topic, so a stored one is never left over from a
	// closed tab. They go out as `update` diffs and in the heartbeat, which
	// repairs a client that missed one, and are EXCLUDED from the `state`
	// snapshot, the `join` roster and list(). Dynamic fields set via `update()`
	// that are NOT tagged transient are durable and ride the snapshot like
	// identity fields.
	const transientFields = new Set(Array.isArray(options.transient) ? options.transient : []);

	/**
	 * The public presence value for a user: the identity `data` (from `select`)
	 * merged with the user's durable dynamic `fields` (from `update()`), with
	 * transient fields stripped. Used by every snapshot-shaped path (`state`,
	 * list(), the `join` roster at flush). The heartbeat keeps the transient
	 * fields. The no-`fields` user (the overwhelming common case) returns
	 * `entry.data` with zero copy.
	 * @param {{ data: Record<string, any>, fields: Record<string, any> | null }} entry
	 * @param {boolean} [withTransient]
	 * @returns {Record<string, any>}
	 */
	function publicData(entry, withTransient = false) {
		if (!entry.fields) return entry.data;
		const out = { ...entry.data };
		for (const k of Object.keys(entry.fields)) {
			if (!withTransient && transientFields.has(k)) continue;
			// Defence in depth: the field names reaching here are already
			// gadget-free (update() refuses them and the clientUpdateFields
			// allowlist cannot re-admit them), but this object becomes a wire
			// frame, and a plain assignment of a '__proto__' key would hit the
			// inherited setter - swapping the frame's prototype and dropping
			// the field instead of sending it. Same treatment the roster
			// accumulators get.
			if (k === '__proto__') {
				Object.defineProperty(out, k, { value: entry.fields[k], enumerable: true, writable: true, configurable: true });
			} else {
				out[k] = entry.fields[k];
			}
		}
		return out;
	}

	/**
	 * The transient fields a member holds, or null.
	 * @param {{ fields: Record<string, any> | null }} entry
	 * @returns {Record<string, any> | null}
	 */
	function transientData(entry) {
		let out = null;
		if (entry.fields) for (const k of transientFields) {
			if (k in entry.fields) (out ??= Object.create(null))[k] = entry.fields[k];
		}
		return out;
	}

	/**
	 * End the transient fields `ws` sent last, or all of them without `ws`, and
	 * send `null` for each.
	 * @param {string} topic @param {string} key @param {any} entry
	 * @param {import('../../index.js').Platform} platform
	 * @param {any} [ws]
	 */
	function endTransient(topic, key, entry, platform, ws) {
		const held = transientData(entry);
		if (!held) return;
		let ended = null;
		for (const k of Object.keys(held)) {
			if (ws !== undefined && entry.senders?.get(k) !== ws) continue;
			delete entry.fields[k];
			entry.senders?.delete(k);
			entry.fieldsBytes -= Buffer.byteLength(JSON.stringify(held[k]) ?? '') + fieldNameBytes(k);
			(ended ??= Object.create(null))[k] = null;
		}
		if (ended) bufferUpdate(topic, key, ended, platform);
	}

	/**
	 * Broadcast a presence wire event. Routes through the binary `publishWire`
	 * path when a codec is configured AND the platform supports it (production /
	 * dev / test-server); otherwise falls back to the JSON `publish` - so the
	 * unit-test mock platform and `binary: false` both keep the exact JSON shape.
	 * @param {string} fullTopic - the channel name, already TOPIC_PREFIX-scoped
	 * @param {string} event
	 * @param {any} data
	 * @param {import('../../index.js').Platform} platform
	 */
	function emit(fullTopic, event, data, platform) {
		// `seq: false` declares this lane's ordering contract to the cluster
		// sequence guard: presence broadcasts are roster snapshots and diffs
		// whose consistency is re-established by the state snapshot on join,
		// so they make no monotonic promise and must not consume per-worker
		// topic counters that would fork across a multi-worker relay.
		//
		// `relay: false` keeps in-memory presence strictly local to the worker
		// that owns those connections: each worker maintains its own roster
		// map and per-connection `__conn:N` counter, so relaying diffs or
		// heartbeats across workers would overwrite or remove another worker's
		// anonymous or multi-tab members. Cluster-wide presence uses the
		// Redis-backed variant in `svelte-adapter-uws-extensions`.
		if (wireCodec && typeof platform.publishWire === 'function') {
			registerWireCodecOnce(platform);
			// Presence frames are low-frequency (a diff on join/leave; one heartbeat
			// per interval), so opting into permessage-deflate is a cheap bandwidth
			// win - the opposite of the 60 Hz cursor hot path, which stays
			// uncompressed. No-op unless a compressor is configured.
			platform.publishWire(fullTopic, event, data, wireCodec, { compress: true, seq: false, relay: false });
		} else {
			platform.publish(fullTopic, event, data, { seq: false, relay: false });
		}
	}

	/**
	 * Single-target variant of {@link emit} (the `state` snapshot).
	 * @param {any} ws
	 * @param {string} fullTopic
	 * @param {string} event
	 * @param {any} data
	 * @param {import('../../index.js').Platform} platform
	 */
	function emitTo(ws, fullTopic, event, data, platform) {
		if (wireCodec && typeof platform.sendWire === 'function') {
			registerWireCodecOnce(platform);
			platform.sendWire(ws, fullTopic, event, data, wireCodec, { compress: true });
		} else {
			platform.send(ws, fullTopic, event, data);
		}
	}

	// Auto-generated ID counter for connections without a key field
	let connCounter = 0;

	// Monotonic generation bumped by clear() so an in-flight join() whose
	// maxTopics eviction reentrantly called clear() aborts cleanly instead of
	// writing an orphaned entry into the cleared tracker.
	let clearEpoch = 0;

	/**
	 * Active join() calls currently inside the maxTopics eviction loop. Checked
	 * by leaveAll() so a reentrant close/leave of the joining socket during
	 * eviction's synchronous emit() aborts the outer join cleanly.
	 * @type {Array<{ ws: any, left: boolean }>}
	 */
	const evictingJoins = [];

	/**
	 * Platform reference, captured on first use of join/leave/sync.
	 * Needed by the heartbeat timer to publish without a hook context.
	 * @type {import('../../index.js').Platform | null}
	 */
	let _platform = null;

	/** @type {ReturnType<typeof setInterval> | null} */
	let heartbeatTimer = null;

	/**
	 * Per-connection state: which topics they've joined and their key on each.
	 * `matchable` is true when the key came from the selected key field, so a
	 * later connection can be recognised as the same member; a per-connection
	 * fallback key never can.
	 * @type {Map<any, Map<string, { key: string, data: Record<string, any>, matchable: boolean }>>}
	 */
	const wsTopics = new Map();

	/**
	 * Per-topic presence: Map<key, { data, fields, fieldsBytes, count }>.
	 * count > 1 means multiple connections share the same key (multi-tab).
	 * `data` is the identity (from `select`); `fields` (lazily allocated, `null`
	 * until the first `update()`) holds the dynamic fields set via `update()`
	 * (typing, selection, locks). `publicData()` merges the two minus transient.
	 * `fieldsBytes` is the running serialized size of `fields`, enforced against
	 * the `maxTotalFieldsBytes` budget by `update()` (meaningful only once
	 * `fields` is allocated).
	 * `senders` maps each transient field to the connection that sent it last.
	 * `held` is `true` while a member with no connection left waits in
	 * `holdQueue` for a reconnect (count 0), otherwise null.
	 * @type {Map<string, Map<string, { data: Record<string, any>, fields: Record<string, any> | null, fieldsBytes: number, senders?: Map<string, any> | null, count: number, held?: any }>>}
	 */
	const topicPresence = new Map();

	/**
	 * Reverse index from topic to the live connections that currently hold a
	 * participant entry for it in `wsTopics`. Kept in lockstep with `wsTopics`
	 * so `maxTopics` eviction cleans up only the evicted topic's connections
	 * without scanning every connection on the server.
	 * @type {Map<string, Set<any>>}
	 */
	const topicSockets = new Map();

	/**
	 * Members held by the grace window, oldest hold first. A held member has no
	 * connection left, so the per-connection cap cannot see it through
	 * `wsTopics`; it counts here instead, and connections plus held members
	 * together stay within `maxConnections`.
	 * @type {Map<object, { topic: string, key: string, platform: any }>}
	 */
	const heldMembers = new Map();
	const holdQueue = graceMs > 0
		? createFixedDelayQueue(graceMs, (existing, meta) => expireHeld(meta.topic, meta.key, existing, meta.platform), { unref: true })
		: null;

	/**
	 * Sync-observer interest: Map<ws, Set<topic>>. A socket becomes an observer
	 * of a topic via the presence-snapshot handshake (`sync`), independently of
	 * any participant role (`join`). Tracked so a participant leaving a topic does
	 * not tear down the wire subscription a co-resident observer still needs; the
	 * observer is released with the tap or on socket close. Mirrors the Redis presence variant.
	 * @type {Map<any, Set<string> & { stop?: (() => void) | null }>}
	 */
	const syncObservers = new Map();

	/** End a socket's observer interest in one topic. */
	function forgetObserver(ws, topic) {
		const observed = syncObservers.get(ws);
		if (!observed?.delete(topic) || observed.size) return;
		syncObservers.delete(ws);
		observed.stop?.();
	}

	/**
	 * Per-topic pending diff buffer: latest op per key wins. Joins and leaves
	 * happening on the same key in one event-loop iteration collapse so the
	 * wire only sees the net change. Flushed once per iteration via
	 * `setTimeout(() => flushDiffs(platform), 0)` armed when the first dirty
	 * entry lands.
	 *
	 * Why `setTimeout(0)` and not `queueMicrotask`: uWS dispatches each WS
	 * message as its own JS task, and N-API drains microtasks at the C++/JS
	 * boundary between tasks. A microtask-deferred flush fires BEFORE the
	 * next socket's handler runs, so cross-socket coalescing is impossible
	 * at the microtask level - a mass-join into a populated topic produces
	 * O(N) one-entry diffs instead of one batched diff. `setTimeout(0)`
	 * lands in libuv's timers phase, which fires only after the poll phase
	 * has dispatched every ready socket message in the current iteration -
	 * so all joins arriving together end up in one flush regardless of how
	 * many task boundaries separate them. Same structural choice the
	 * 0.5.6 cursor always-tick rewrite locked in.
	 *
	 * Per-key entry shape by op (latest net change per key per flush):
	 *   join   -> { op: 'join' }            - flush reads the live `publicData`,
	 *                                          and puts transient fields in `updates`
	 *   leave  -> { op: 'leave', data }     - entry is gone by flush, so the
	 *                                          leave roster value is snapshotted
	 *   update -> { op: 'update', changed } - accumulated changed dynamic fields
	 * @type {Map<string, Map<string, { op: 'join' | 'leave' | 'update', data?: Record<string, any>, changed?: Record<string, any> }>>}
	 */
	const pendingDiffs = new Map();
	/** @type {ReturnType<typeof setTimeout> | null} */
	let diffFlushTimer = null;

	/** @param {import('../../index.js').Platform} platform */
	function armDiffTimer(platform) {
		if (diffFlushTimer === null) {
			diffFlushTimer = setTimer(() => flushDiffs(platform), topicThrottle);
			if (diffFlushTimer.unref) diffFlushTimer.unref();
		}
	}

	/**
	 * Buffer a join/leave for the next flush. Latest op wins per key, so a
	 * join-then-leave (or leave-then-join) in one flush collapses to the net op.
	 * @param {string} topic
	 * @param {'join' | 'leave'} op
	 * @param {string} key
	 * @param {Record<string, any>} data - the leave roster snapshot (ignored for join, which reads live at flush)
	 * @param {import('../../index.js').Platform} platform
	 */
	function bufferDiff(topic, op, key, data, platform) {
		let entries = pendingDiffs.get(topic);
		if (!entries) {
			entries = new Map();
			pendingDiffs.set(topic, entries);
		}
		entries.set(key, op === 'leave' ? { op: 'leave', data } : { op: 'join' });
		armDiffTimer(platform);
	}

	/**
	 * Buffer a field-level update for the next flush, collapsing against any
	 * op already pending for the key:
	 *   - pending leave  -> drop (the user left this flush; the update is moot)
	 *   - pending join   -> drop (the flush reads the live entry anyway)
	 *   - pending update -> accumulate the changed fields
	 * @param {string} topic
	 * @param {string} key
	 * @param {Record<string, any>} changed
	 * @param {import('../../index.js').Platform} platform
	 */
	function bufferUpdate(topic, key, changed, platform) {
		let entries = pendingDiffs.get(topic);
		if (!entries) {
			entries = new Map();
			pendingDiffs.set(topic, entries);
		}
		const prev = entries.get(key);
		if (prev) {
			if (prev.op === 'leave' || prev.op === 'join') return;
			Object.assign(prev.changed, changed);
			armDiffTimer(platform);
			return;
		}
		entries.set(key, { op: 'update', changed: { ...changed } });
		armDiffTimer(platform);
	}

	/** @param {import('../../index.js').Platform} platform */
	function flushDiffs(platform) {
		if (diffFlushTimer !== null) {
			clearTimer(diffFlushTimer);
			diffFlushTimer = null;
		}
		for (const [topic, entries] of pendingDiffs) {
			try {
				// Null-prototype roster objects: the keys are resolved dedup keys
				// (attacker-controlled strings) and this object becomes a wire
				// frame verbatim, so no key may ever reach an inherited
				// `__proto__` setter (which would silently turn the entry into
				// the object's prototype instead of an own, serializable key).
				/** @type {Record<string, Record<string, any>>} */
				const joins = Object.create(null);
				/** @type {Record<string, Record<string, any>>} */
				const leaves = Object.create(null);
				/** @type {Record<string, Record<string, any>> | null} */
				let updates = null;
				const users = topicPresence.get(topic);
				for (const [key, e] of entries) {
					if (e.op === 'join') {
						// Read the live entry so the join roster carries the latest
						// durable fields; the user is still present (a leave would have
						// superseded the join).
						const live = users && users.get(key);
						if (live) {
							joins[key] = publicData(live);
							// A client applies `joins` before `updates`.
							const transient = transientData(live);
							if (transient) (updates ??= Object.create(null))[key] = transient;
						}
					} else if (e.op === 'leave') {
						leaves[key] = /** @type {Record<string, any>} */ (e.data);
					} else {
						if (!updates) updates = Object.create(null);
						updates[key] = /** @type {Record<string, any>} */ (e.changed);
					}
				}
				// Keep the common diff shape `{ joins, leaves }` byte-identical when
				// no field-level update is pending, so a deployment that never calls
				// update() sees an unchanged wire (and the binary codec encodes it as
				// before). `updates` is additive: an old client ignores it.
				const diff = updates ? { joins, leaves, updates } : { joins, leaves };
				emit(TOPIC_PREFIX + topic, 'diff', diff, platform);
			} catch {
				// A later heartbeat repairs missed joins and durable updates; missed leaves end with the client maxAge sweep. Other topics must still flush.
			}
		}
		pendingDiffs.clear();
	}

	/**
	 * Build a state snapshot for a topic: {[key]: data}.
	 * @param {Map<string, { data: Record<string, any>, count: number }> | undefined} users
	 * @returns {Record<string, Record<string, any>>}
	 */
	function snapshotState(users) {
		/** @type {Record<string, Record<string, any>>} */
		const state = Object.create(null); // attacker-controlled keys - see flushDiffs
		if (!users) return state;
		for (const [k, entry] of users) state[k] = publicData(entry);
		return state;
	}

	/**
	 * Resolve the dedup key from selected data.
	 * Return null when the membership needs a generated key.
	 * @param {Record<string, any>} data
	 * @returns {string | null}
	 */
	function resolveKey(data) {
		if (data && Object.prototype.hasOwnProperty.call(data, keyField) && data[keyField] != null) {
			const key = String(data[keyField]);
			// The resolved key is attacker-controlled (it stringifies whatever
			// the select produced for the key field) and lands as a property
			// name in every roster-shaped wire frame. Refuse the
			// prototype-gadget names outright - on any plain-object consumer
			// (the JSON-decoding client, an app's own merge) `__proto__` hits
			// the inherited setter instead of creating a key, which made the
			// user an invisible full participant. The connection still joins,
			// but under the per-connection fallback key: visible in every
			// roster, just not deduped with its other tabs (same as a missing
			// key field).
			if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
				return null;
			}
			// Generated keys use __conn:<number>. Escape this prefix on all
			// selected keys, including ones already starting with __conn:user:.
			return key.startsWith('__conn:') ? '__conn:user:' + key : key;
		}
		return null;
	}

	/**
	 * Capture the platform reference and start the heartbeat if configured.
	 * Called lazily on first join/leave/sync - the platform object isn't
	 * available at createPresence() time.
	 * @param {import('../../index.js').Platform} platform
	 */
	function capturePlatform(platform) {
		if (_platform) return;
		_platform = platform;
		if (heartbeatMs > 0) {
			heartbeatTimer = setIntervalTimer(() => {
				for (const [topic, users] of topicPresence) {
					try {
						// Publish a `{userKey: data}` map (rather than a keys-only
						// array) so a client whose entry aged out of its local
						// `maxAge` sweep between heartbeats can re-add it from the
						// heartbeat alone, without waiting for a diff /
						// state to reconcile. Matches the Redis-backed
						// variant in svelte-adapter-uws-extensions.
						/** @type {Record<string, any>} */
						const dataMap = Object.create(null); // attacker-controlled keys - see flushDiffs
						for (const [userKey, entry] of users) dataMap[userKey] = publicData(entry, true);
						emit(TOPIC_PREFIX + topic, 'heartbeat', dataMap, _platform);
					} catch {
						// Publication failure is confined to this topic and this heartbeat.
					}
				}
			}, heartbeatMs);
		}
	}

	/**
	 * Remove a connection from a single topic's presence.
	 * @param {any} ws
	 * @param {string} topic
	 * @param {Map<string, { key: string, data: Record<string, any> }>} connTopics
	 * @param {import('../../index.js').Platform} platform
	 * @param {boolean} [graceful] - the connection dropped without saying it
	 *   left; hold a matchable member for `grace` ms instead of removing it
	 */
	function leaveTopic(ws, topic, connTopics, platform, graceful = false) {
		const entry = connTopics.get(topic);
		if (!entry) return;
		connTopics.delete(topic);
		if (connTopics.size === 0) wsTopics.delete(ws);
		const sockets = topicSockets.get(topic);
		if (sockets) {
			sockets.delete(ws);
			if (sockets.size === 0) topicSockets.delete(topic);
		}

		const users = topicPresence.get(topic);
		if (!users) return;

		const existing = users.get(entry.key);
		if (!existing) return;

		existing.count--;
		if (existing.count <= 0) {
			if (graceful && graceMs > 0 && entry.matchable) {
				makeRoomToHold();
				// Keep the member in the roster - snapshots, heartbeats, list()
				// and count() still show it - and send its leave only if no
				// connection with the same key joins before the timer.
				existing.count = 0;
				existing.senders = null;
				const key = entry.key;
				const meta = { topic, key, platform };
				existing.held = true;
				heldMembers.set(existing, meta);
				holdQueue.schedule(existing, meta);
			} else {
				removeMember(topic, users, entry.key, existing, platform);
			}
		} else {
			endTransient(topic, entry.key, existing, platform, ws);
		}
		// Release the wire subscription only if this socket is not ALSO a
		// sync-observer of the topic: a participant leaving must not evict a
		// co-resident observer role (whose roster would then freeze). The observer
		// is released on socket close (see leave()), and one whose snapshot still waits
		// keeps its place.
		if (!syncObservers.get(ws)?.has(topic)) {
			releaseMemberTap(ws, TOPIC_PREFIX + topic);
		}
	}

	/**
	 * Drop a member from a topic's roster and publish or queue its leave diff.
	 * @param {string} topic
	 * @param {Map<string, any>} users
	 * @param {string} key
	 * @param {{ data: Record<string, any>, fields: Record<string, any> | null }} existing
	 * @param {import('../../index.js').Platform} platform
	 * @param {boolean} [immediate] - publish this key before returning
	 */
	function removeMember(topic, users, key, existing, platform, immediate = false) {
		const data = publicData(existing);
		users.delete(key);
		if (users.size === 0) topicPresence.delete(topic);
		if (!immediate) {
			bufferDiff(topic, 'leave', key, data, platform);
			return;
		}
		// The immediate leave supersedes any buffered join/update for this
		// member. Other people's changes keep their normal batching window.
		const pending = pendingDiffs.get(topic);
		if (pending?.delete(key) && pending.size === 0) pendingDiffs.delete(topic);
		if (pendingDiffs.size === 0 && diffFlushTimer !== null) {
			clearTimer(diffFlushTimer);
			diffFlushTimer = null;
		}
		const leaves = Object.create(null);
		leaves[key] = data;
		try {
			emit(TOPIC_PREFIX + topic, 'diff', { joins: Object.create(null), leaves }, platform);
		} catch { /* A missed leave ends with the client maxAge sweep, as for batched leaves. */ }
	}

	/**
	 * Stop holding a member: cancel its timer and drop it from the held set.
	 * @param {{ held?: any }} existing
	 */
	function cancelHold(existing) {
		if (!heldMembers.delete(existing)) return;
		holdQueue?.cancel(existing);
		existing.held = null;
	}

	/**
	 * Send the leave of the member held longest, now.
	 */
	function evictOldestHeld() {
		const first = heldMembers.entries().next().value;
		if (!first) return;
		const [existing, { topic, key, platform }] = first;
		cancelHold(existing);
		const users = topicPresence.get(topic);
		if (users && users.get(key) === existing && existing.count <= 0) {
			removeMember(topic, users, key, existing, platform);
		}
	}

	/**
	 * Free a slot for one more held member under `maxConnections`, by sending
	 * the oldest holds' leaves early. While a closing connection leaves its
	 * topics it still counts as live, so its own holds can pass the cap for
	 * that moment; its last topic removes it, and the bound holds again once
	 * the close has finished.
	 */
	function makeRoomToHold() {
		while (heldMembers.size > 0 && wsTopics.size + heldMembers.size >= maxConnections) evictOldestHeld();
	}

	/**
	 * The grace window of a held member ran out with no reconnect.
	 * @param {string} topic
	 * @param {string} key
	 * @param {{ count: number, held?: any, data: Record<string, any>, fields: Record<string, any> | null }} existing
	 * @param {import('../../index.js').Platform} platform
	 */
	function expireHeld(topic, key, existing, platform) {
		existing.held = null;
		heldMembers.delete(existing);
		const users = topicPresence.get(topic);
		// Gone already (topic evicted, clear(), or replaced): nothing to send.
		if (!users || users.get(key) !== existing || existing.count > 0) return;
		removeMember(topic, users, key, existing, platform);
	}

	/**
	 * True when `ws` still answers as a live socket. uWS throws from
	 * `getUserData()` once closed; Vite and `createTestServer` throw from
	 * `getBufferedAmount()` while `getUserData()` keeps returning cached data.
	 * @param {any} ws
	 * @returns {boolean}
	 */
	function isSocketOpen(ws) {
		try {
			ws.getUserData();
			if (typeof ws.getBufferedAmount === 'function') ws.getBufferedAmount();
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Evict one topic when `maxTopics` is reached. Removes every participant's
	 * `wsTopics` entry for the topic, cancels held grace timers, folds any
	 * buffered leaves for the topic into one immediate leave diff covering
	 * every visible member (live or held) while discarding superseded buffered
	 * joins and updates, and releases non-observer wire subscriptions.
	 * @param {string} topic
	 * @param {import('../../index.js').Platform} platform
	 */
	function evictTopic(topic, platform) {
		const evictedUsers = topicPresence.get(topic);
		const sockets = topicSockets.get(topic);
		const pending = pendingDiffs.get(topic);
		topicPresence.delete(topic);
		topicSockets.delete(topic);

		if (sockets) {
			for (const ws of sockets) {
				const connTopics = wsTopics.get(ws);
				if (!connTopics) continue;
				connTopics.delete(topic);
				if (connTopics.size === 0) wsTopics.delete(ws);
			}
		}

		// Discard buffered diffs for the evicted topic: buffered `leave` entries
		// are folded into the immediate leave diff below, while buffered `join`
		// and `update` entries are superseded by `evictedUsers` and must not
		// flush on the next tick to race a later join on the same topic name.
		if (pendingDiffs.delete(topic) && pendingDiffs.size === 0 && diffFlushTimer !== null) {
			clearTimer(diffFlushTimer);
			diffFlushTimer = null;
		}

		// Cancel held timers and publish one coalesced leave diff for every
		// member still visible in the roster (live or grace-held) plus any
		// already-departed member whose leave was still buffered, BEFORE
		// releasing participant subscriptions so observers and evicted
		// participants alike see the departures immediately.
		/** @type {Record<string, Record<string, any>>} */
		const leaves = Object.create(null);
		let hasLeaves = false;
		if (pending) {
			for (const [key, e] of pending) {
				if (e.op === 'leave') {
					leaves[key] = /** @type {Record<string, any>} */ (e.data);
					hasLeaves = true;
				}
			}
		}
		if (evictedUsers) {
			for (const [key, member] of evictedUsers) {
				cancelHold(member);
				leaves[key] = publicData(member);
				hasLeaves = true;
			}
		}
		if (hasLeaves) {
			try {
				emit(TOPIC_PREFIX + topic, 'diff', { joins: Object.create(null), leaves }, platform);
			} catch { /* Missed leaves clear on the client maxAge sweep or a later state snapshot. */ }
		}

		if (sockets) {
			for (const ws of sockets) {
				if (!wsTopics.get(ws)?.has(topic) && !syncObservers.get(ws)?.has(topic)) {
					releaseMemberTap(ws, TOPIC_PREFIX + topic);
				}
			}
		}
	}

	/**
	 * Leave every topic a connection joined, and release its observer taps.
	 * @param {any} ws
	 * @param {import('../../index.js').Platform} platform
	 * @param {boolean} graceful
	 */
	function leaveAll(ws, platform, graceful) {
		snapshots?.close(ws);
		joins?.close(ws);
		capturePlatform(platform);
		if (evictingJoins.length > 0) {
			for (let i = 0; i < evictingJoins.length; i++) {
				if (evictingJoins[i].ws === ws) evictingJoins[i].left = true;
			}
		}
		const connTopics = wsTopics.get(ws);
		if (connTopics) {
			for (const [topic] of connTopics) {
				leaveTopic(ws, topic, connTopics, platform, graceful);
			}
			wsTopics.delete(ws);
		}

		// Release any sync-observer subscriptions held by this socket. leave()
		// runs on socket close, so the unsubscribe is belt-and-suspenders (uWS
		// drops a closing socket from every topic); the map entry must be
		// cleared to avoid a leak. An observer-only socket (no participant
		// topics) is handled here too.
		const observed = syncObservers.get(ws);
		if (observed) {
			for (const topic of observed) {
				trackedUnsubscribe(ws, TOPIC_PREFIX + topic);
				forgetObserver(ws, topic);
			}
		}
	}

	/**
	 * Subscribe a member to the presence channel of its topic and send it the roster.
	 * @param {any} ws
	 * @param {string} topic
	 * @param {Map<string, any>} connTopics
	 * @param {import('../../index.js').Platform} platform
	 */
	function openMemberTap(ws, topic, connTopics, platform) {
		// Subscribe this ws to the presence channel (server-side, idempotent,
		// registry-tracked so the binary publishWire walk delivers to it).
		// `platform.send` is closed-ws-safe on the adapter side; the direct
		// socket access is not - the tracked subscribe guards it.
		//
		// On failure (closed socket, or the connection is at its
		// subscription cap) roll the join back rather than returning
		// half-done: the roster entry and the join diff are staged already,
		// so bailing here would leave the user visible to every peer on a
		// channel they will never receive.
		if (!subscribeMemberTap(ws, TOPIC_PREFIX + topic)) {
			leaveTopic(ws, topic, connTopics, platform);
			return;
		}

		// Send the full current snapshot to this connection. The joining
		// user sees the complete state (including themselves) immediately;
		// any pending diff fan-out reaches them too but is idempotent on
		// the client (joins[key] = data is a no-op if already set).
		emitTo(ws, TOPIC_PREFIX + topic, 'state', snapshotState(topicPresence.get(topic)), platform);
	}

	/**
	 * Whether a member still holds the tap of its topic. platform.unsubscribe
	 * takes the tap of a member whose subscribe has not landed yet, and this
	 * plugin is not told. A closed socket counts as holding it.
	 * @param {any} ws
	 * @param {string} topic
	 * @returns {boolean}
	 */
	function holdsMemberTap(ws, topic) {
		try { return typeof ws.isSubscribed !== 'function' || ws.isSubscribed(TOPIC_PREFIX + topic); }
		catch { return true; }
	}

	/**
	 * Whether a connection is in as many rosters as it may be. Its next topic is
	 * delivered without its member, which nobody sees, so the log says it once.
	 * @param {Map<string, any> | undefined} connTopics
	 */
	function atTopicCap(connTopics) {
		if (!connTopics || connTopics.size < maxTopicsPerConnection) return false;
		if (!topicCapWarned) {
			topicCapWarned = true;
			console.warn(
				'[svelte-adapter-uws] presence: a connection is in ' + maxTopicsPerConnection + ' rosters, as many as maxTopicsPerConnection ' +
				'allows. It still gets the messages of further topics, but other members do not see it there. Raise ' +
				'maxTopicsPerConnection, or call presence.hooks.subscribe only for topics that show who is there. ' +
				'This is logged once per process.'
			);
		}
		return true;
	}

	/**
	 * Join for a client's subscribe. Each join sends the whole roster and each
	 * change of membership goes to every member, so a client that leaves and joins
	 * in turn waits its cooldown out. Leaving the topic, losing it or closing the
	 * socket cancels the wait, and then nobody hears of that join.
	 * @param {any} ws
	 * @param {string} topic
	 * @param {import('../../index.js').Platform} platform
	 * @param {string} [wireTopic] - the name the connection holds the topic under
	 */
	function joinFromClient(ws, topic, platform, wireTopic = topic) {
		assertSafeTopic(topic);
		if (topic.startsWith('__')) return;
		const connTopics = wsTopics.get(ws);
		// These joins do nothing, so they cost nothing.
		if (connTopics && (connTopics.has(topic) ? holdsMemberTap(ws, topic) : atTopicCap(connTopics))) return;
		const wait = joins === null ? null : joins.request(ws, JOIN_REQUEST + topic);
		if (wait === null) return tracker.join(ws, topic, platform);
		if (typeof wait === 'string') return;
		const turn = joins.waiting(ws, JOIN_REQUEST + topic);
		let lost = false;
		const stop = observeSubscriptionRemovals(ws, (removed) => {
			if (removed !== wireTopic) return;
			lost = true;
			joins.cancel(ws, JOIN_REQUEST + topic);
		});
		wait.then((refused) => {
			stop?.();
			if (refused !== null || lost) return;
			tracker.join(ws, topic, platform);
			applyEarlyFields(ws, topic, turn, platform);
		}).catch(reportSubscribeHookError);
	}

	/**
	 * Hand the fields that arrived while a join waited to the member it became.
	 * @param {any} ws
	 * @param {string} topic
	 * @param {Record<string, any> | undefined} turn - the turn that the join waited for
	 * @param {import('../../index.js').Platform} platform
	 */
	function applyEarlyFields(ws, topic, turn, platform) {
		const early = turn?.early;
		if (!early) return;
		turn.early = undefined;
		tracker.update(ws, topic, early.fields, platform);
	}

	/**
	 * Install the observer tap for `topic` and send its snapshot. Resolves to
	 * null once the socket holds `__presence:{topic}`, or to the reason it was
	 * refused, so the wire subscribe hook can deny the tap with it.
	 * @returns {Promise<string | null>}
	 */
	async function observe(ws, topic, platform, limited = false) {
		// Bound the base topic before the limiter can spend a token or queue it.
		// Leave the configured Unicode policy to checkSubscribe. An internal
		// tap must never self-authorize a second, doubly-prefixed tap.
		if (!isValidWireTopic(topic, true) || topic.startsWith('__')) return 'INVALID_TOPIC';
		capturePlatform(platform);
		// Authorize against the REAL topic before granting tap-channel
		// membership: the presence-snapshot message is otherwise an
		// un-authorized path to subscribe to __presence:{topic} and read its
		// roster, around the wire-level `__`-subscribe block. Gate it on the
		// same check a wire-subscribe to `topic` would run. A Platform without
		// that method cannot prove access, so fail closed; the snapshot is
		// low-frequency (once per (re)connect) so the await is off the hot path.
		// Run under the revocation guard: a `platform.unsubscribe` landing
		// while this await is parked must cancel the tap, not be undone by it.
		// So must an unsubscribe of the tap, which is how a page gives it back.
		if (!platform || typeof platform.checkSubscribe !== 'function') return 'FORBIDDEN';
		const presenceTopic = TOPIC_PREFIX + topic;
		let reason = null;
		let passed = false;
		const holds = (name) => observableSubscriptions(ws, name)?.has(name) === true;
		/** @type {{ requireGrant: true, tap: string, tapOnly?: boolean }} */
		const check = { requireGrant: true, tap: presenceTopic };
		const allowed = await authorizeDerivedSubscribe(ws, topic, async () => {
			if (limited && snapshots && (reason = await snapshots.request(ws, topic)) !== null) return reason;
			passed = limited;
			reason = await platform.checkSubscribe(ws, topic, check);
			return reason;
		}, { tap: presenceTopic, inHook: !limited, install: () => {
			// Let through because join() has put it on the channel: it gets the list and
			// stays a member. An observer would keep the channel, and with it the list,
			// after it has been taken out of the room.
			if (check.tapOnly && !holds(topic)) {
				if (!holds(presenceTopic)) return false;
				emitTo(ws, presenceTopic, 'state', snapshotState(topicPresence.get(topic)), platform);
				return true;
			}
			// Record the observer interest BEFORE subscribing so leaveTopic knows
			// the socket still wants the channel even after its participant role
			// (if any) leaves.
			let observed = syncObservers.get(ws);
			if (!observed) {
				observed = new Set();
				syncObservers.set(ws, observed);
				// The interest ends with the tap, by whatever path the tap goes. A
				// record left behind would keep a later leave from releasing the tap.
				observed.stop = observeSubscriptionRemovals(ws, removed => {
					if (removed?.startsWith(TOPIC_PREFIX)) forgetObserver(ws, removed.slice(TOPIC_PREFIX.length));
				});
			}
			detachName(topic);
			observed.add(topic);
			if (!trackedSubscribe(ws, presenceTopic)) {
				forgetObserver(ws, topic);
				// Closed, or at the per-connection subscription cap.
				reason = 'RATE_LIMITED';
				return false;
			}
			emitTo(ws, presenceTopic, 'state', snapshotState(topicPresence.get(topic)), platform);
			return true;
		} });
		if (!allowed && passed) snapshots?.unserved(ws, topic);
		// A refusal without a reason of its own (pending-attempt budget, a
		// revocation while the check was parked, a closed socket) is FORBIDDEN.
		if (!allowed) return typeof reason === 'string' ? reason : 'FORBIDDEN';
		return null;
	}

	/** @type {PresenceTracker} */
	const tracker = {
		join(ws, topic, platform) {
			assertSafeTopic(topic);
			capturePlatform(platform);

			// Skip internal topics to prevent recursion when the subscribe
			// hook fires for __presence:* subscriptions
			if (topic.startsWith('__')) return;

			// Idempotent: skip if this ws is already on this topic
			let connTopics = wsTopics.get(ws);
			if (connTopics && connTopics.has(topic)) {
				if (!holdsMemberTap(ws, topic)) openMemberTap(ws, topic, connTopics, platform);
				return;
			}
			// A per-entry byte budget is not an aggregate bound while one socket
			// may join up to the global million-topic registry limit. Cap the
			// multiplier before select(), topic state, or a wire subscription is
			// touched. This also avoids ambiguous byte ownership for multi-tab
			// entries, whose fields are deliberately shared by every connection
			// with the same key.
			if (atTopicCap(connTopics)) return;

			// Callers typically reach here after an `await` in their own
			// join flow (auth, loader, RPC handshake). If the socket
			// closed mid-await `getUserData()` throws; presence is a
			// best-effort layer, so silently no-op rather than crash.
			let userData;
			try {
				userData = ws.getUserData();
				if (typeof ws.getBufferedAmount === 'function') ws.getBufferedAmount();
			} catch { return; }
			const data = select(userData);
			containRejection(data, 'presence select');
			if (!data || typeof data !== 'object') {
				throw new TypeError(
					`presence select() must return a plain object, got ${data === null ? 'null' : typeof data}`
				);
			}
			// Stored, this would fail every later snapshot, diff and heartbeat of
			// the topic, so the join is refused before any state is touched. The
			// original error is not attached: a toJSON may quote the value.
			try { JSON.stringify(data); } catch {
				throw new TypeError('presence select() must return data with a JSON form: ' + findNonJson(data));
			}
			const selectedKey = resolveKey(data);
			const matchable = selectedKey !== null;

			// Run maxTopics eviction BEFORE mutating wsTopics, topicSockets,
			// topicPresence, or maxConnections. Eviction emits synchronously and
			// can trigger reentrant hooks (authorizeDelivery closing this socket,
			// joining this or another topic, or calling clear()), so loop until
			// capacity holds and re-verify socket and membership state before
			// committing the new membership atomically.
			if (!topicPresence.has(topic) && topicPresence.size >= maxTopics) {
				const epoch = clearEpoch;
				const joinFrame = { ws, left: false };
				evictingJoins.push(joinFrame);
				try {
					while (!topicPresence.has(topic) && topicPresence.size >= maxTopics) {
						const oldest = topicPresence.keys().next().value;
						if (oldest === undefined || oldest === topic) break;
						evictTopic(oldest, platform);
					}
				} finally {
					const idx = evictingJoins.lastIndexOf(joinFrame);
					if (idx !== -1) evictingJoins.splice(idx, 1);
				}
				if (clearEpoch !== epoch || joinFrame.left || !isSocketOpen(ws)) return;
				connTopics = wsTopics.get(ws);
				if (connTopics && connTopics.has(topic)) return;
				if (atTopicCap(connTopics)) return;
			}

			const key = selectedKey ?? '__conn:' + (++connCounter);

			// Track per-connection
			if (!connTopics) {
				// Held members count against the cap too, and go first: they
				// have no connection to lose.
				while (heldMembers.size > 0 && wsTopics.size + heldMembers.size >= maxConnections) evictOldestHeld();
				if (wsTopics.size >= maxConnections) {
					const oldest = wsTopics.keys().next().value;
					if (oldest !== undefined) {
						const oldestTopics = wsTopics.get(oldest);
						// Eviction must remove the topic entries too. Deleting only
						// wsTopics orphaned the selected data and durable fields in
						// topicPresence, so they kept riding every heartbeat forever
						// and could never be released by close().
						if (oldestTopics) {
							for (const oldTopic of [...oldestTopics.keys()]) {
								leaveTopic(oldest, oldTopic, oldestTopics, platform);
							}
						}
						wsTopics.delete(oldest);
					}
				}
				connTopics = new Map();
				wsTopics.set(ws, connTopics);
			}
			detachName(topic);
			connTopics.set(topic, { key, data, matchable });
			let sockets = topicSockets.get(topic);
			if (!sockets) {
				sockets = new Set();
				topicSockets.set(topic, sockets);
			}
			sockets.add(ws);

			// Track per-topic (re-read in case a reentrant join created it)
			let users = topicPresence.get(topic);
			if (!users) {
				users = new Map();
				topicPresence.set(topic, users);
			}

			const existing = users.get(key);
			if (existing) {
				// Same user, additional connection (another tab) - bump count.
				// A data change (e.g. avatar updated in another session) becomes
				// a `join` entry in the next diff: client overwrites
				// the existing key with the new data.
				// A member held after a dropped connection is taken back here,
				// silently: peers never saw it leave. The transient fields of the
				// dropped connection end here.
				if (existing.held) endTransient(topic, key, existing, platform);
				cancelHold(existing);
				existing.count++;
				if (!deepEqual(existing.data, data)) {
					existing.data = data;
					bufferDiff(topic, 'join', key, data, platform);
				}
			} else {
				// New user on this topic - record the join in the next diff so
				// other subscribers see them appear. `fields` is lazily allocated
				// on the first update(), so a presence deployment that never calls
				// update() pays no per-user allocation.
				users.set(key, { data, fields: null, fieldsBytes: 0, count: 1 });
				bufferDiff(topic, 'join', key, data, platform);
			}

			openMemberTap(ws, topic, connTopics, platform);
			// Server code can join while the client's own join still waits.
			applyEarlyFields(ws, topic, joins?.waiting(ws, JOIN_REQUEST + topic), platform);
		},

		leave(ws, platform) {
			leaveAll(ws, platform, false);
		},

		releaseHeld(topic, key) {
			const users = topicPresence.get(topic);
			const existing = users?.get(key);
			const hold = heldMembers.get(existing);
			if (!hold) return false;
			cancelHold(existing);
			removeMember(topic, users, key, existing, hold.platform, true);
			return true;
		},

		async sync(ws, topic, platform) {
			await observe(ws, topic, platform);
		},

		update(ws, topic, fields, platform, fromClient = false) {
			capturePlatform(platform);
			if (topic.startsWith('__')) return;
			if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return;
			// Filter client-owned names before JSON serialization or depth walking.
			// With no allowlist this returns without touching nested values at all;
			// with one, unlisted getters and toJSON hooks remain unreachable.
			let effectiveFields = fields;
			if (fromClient) {
				if (!clientUpdateFields) return;
				effectiveFields = Object.create(null);
				let accepted = false;
				for (const k of Object.keys(fields)) {
					if (!clientUpdateFields.has(k)) continue;
					effectiveFields[k] = fields[k];
					accepted = true;
				}
				if (!accepted) return;
			}
			// Resolve the user this connection represents on the topic. A
			// connection that is not present (never joined, or the socket closed
			// mid-await) is a silent no-op - presence is best-effort. The update
			// applies to the user (per dedup key), so any of a multi-tab user's
			// connections can set the field and every observer sees one change.
			// While a join of the client's waits for its turn, the turn collects them.
			const connTopics = wsTopics.get(ws);
			const connEntry = connTopics && connTopics.get(topic);
			const turn = connEntry ? undefined : joins?.waiting(ws, JOIN_REQUEST + topic);
			const users = topicPresence.get(topic);
			const entry = turn ? (turn.early ??= { fields: null, fieldsBytes: 0 }) : connEntry && users && users.get(connEntry.key);
			if (!entry) return;
			// Reject an oversized or unserializable fields blob silently,
			// before any filtering or change detection. Presence is best-effort
			// fire-and-forget like cursor (whose update() caps `data` the same
			// way): a misbehaving client gets its frame dropped rather than
			// throwing into the message hook, and the byte cap keeps one
			// frame's O(subscribers) fan-out bounded.
			let fieldsBytes;
			try {
				fieldsBytes = Buffer.byteLength(JSON.stringify(effectiveFields));
			} catch {
				return;
			}
			if (fieldsBytes > maxFieldsBytes) return;
			// Depth as well as size. A nested value can sit far under the byte cap
			// and still terminate the worker on the cluster relay, whose
			// structuredClone serializer overflows about four times shallower than
			// 8 KB admits - and a worker exit is a much worse outcome than a
			// dropped frame. Rejected silently, like every other malformed update.
			if (exceedsDepth(effectiveFields, MAX_PROJECTION_DEPTH)) return;
			if (!entry.fields) {
				entry.fields = Object.create(null); // client-controlled field names - see flushDiffs
				entry.fieldsBytes = 0;
			}
			// Per-field change detection: only fields whose value actually changed
			// are merged and broadcast (the field-level delta). deepEqual so an
			// object field (a selection range) set to an equal value does not
			// spuriously re-broadcast.
			/** @type {Record<string, any>} */
			const changed = Object.create(null);
			let any = false;
			// Running serialized-size delta of this update against the per-entry
			// cumulative budget (durable fields ride every future snapshot and
			// heartbeat, so the per-frame cap alone is not enough).
			let deltaBytes = 0;
			for (const k of Object.keys(effectiveFields)) {
				// Wire updates accept nothing until the application names the
				// writable fields. Trusted direct calls keep the historical reserved
				// field guard; a configured allowlist narrows both paths.
				const refused = fromClient
					? (!clientUpdateFields || !clientUpdateFields.has(k))
					: (clientUpdateFields ? !clientUpdateFields.has(k) : isReservedField(k));
				if (refused) {
					if (warnOnReservedField) warnOnReservedField(k);
					continue;
				}
				const v = effectiveFields[k];
				if (deepEqual(entry.fields[k], v)) {
					if (entry.senders?.has(k)) entry.senders.set(k, ws);
					continue;
				}
				let valueBytes;
				let oldBytes = 0;
				const isNewField = !Object.prototype.hasOwnProperty.call(entry.fields, k);
				try {
					valueBytes = Buffer.byteLength(JSON.stringify(v) ?? '');
					if (!isNewField) {
						oldBytes = Buffer.byteLength(JSON.stringify(entry.fields[k]) ?? '');
					}
				} catch {
					continue; // unserializable value - skip the field, keep the rest
				}
				changed[k] = v;
				// Charge the field NAME and its JSON framing ("":, plus a comma)
				// too, once, when the field first appears. Values alone are not
				// what the budget is for: a client sending long names with
				// 1-byte values stored megabytes under a 64 KB budget, and every
				// byte of that rides each future state snapshot and heartbeat -
				// the exact fan-out the cap exists to bound. Charging the framing
				// is what keeps the budget an upper bound on the SERIALIZED
				// entry rather than on the values alone.
				// The name is charged SERIALIZED, not raw: JSON.stringify escapes it,
				// and the escaped form is what is stored and re-broadcast. A raw
				// count reads a control character as one byte where the wire carries
				// six.
				deltaBytes += valueBytes - oldBytes + (isNewField ? fieldNameBytes(k) : 0);
				any = true;
			}
			if (!any) return;
			// Over the cumulative budget the WHOLE update is dropped (no
			// partial merge), so a client cannot sneak state in field-by-field
			// and the stored fields never exceed the budget.
			if (entry.fieldsBytes + deltaBytes > (turn ? maxEarlyFieldsBytes : maxTotalFieldsBytes)) return;
			for (const k of Object.keys(changed)) {
				entry.fields[k] = changed[k];
				if (transientFields.has(k)) (entry.senders ??= new Map()).set(k, ws);
			}
			entry.fieldsBytes += deltaBytes;
			if (connEntry) bufferUpdate(topic, connEntry.key, changed, platform);
		},

		list(topic) {
			const users = topicPresence.get(topic);
			if (!users) return [];
			const result = [];
			for (const [, entry] of users) {
				// publicData(), not entry.data: identity PLUS the durable
				// update() fields, minus transient - byte-identical to what
				// the `state` snapshot puts on the wire. A load() that
				// rendered entry.data alone produced a roster without those
				// fields, which the client then gained the instant its
				// WebSocket snapshot arrived.
				const data = publicData(entry);
				try { result.push(structuredClone(data)); } catch { result.push(data); }
			}
			return result;
		},

		count(topic) {
			const users = topicPresence.get(topic);
			return users ? users.size : 0;
		},

		clear() {
			snapshots?.clear();
			joins?.clear();
			clearEpoch++;
			if (heartbeatTimer) {
				clearIntervalTimer(heartbeatTimer);
				heartbeatTimer = null;
			}
			_platform = null;
			for (const existing of [...heldMembers.keys()]) cancelHold(existing);
			wsTopics.clear();
			topicSockets.clear();
			topicPresence.clear();
			pendingDiffs.clear();
			if (diffFlushTimer !== null) {
				clearTimer(diffFlushTimer);
				diffFlushTimer = null;
			}
		},

		/**
		 * Drain any buffered diff publishes synchronously. Tests use this
		 * to assert on the wire output without awaiting the next-tick
		 * setTimeout flush. Production code generally does not need to call
		 * it - the tick flush happens automatically. Useful when a caller
		 * needs presence state visible to subscribers before its own
		 * synchronous block returns (e.g. before responding to an HTTP
		 * request that just triggered a leave).
		 */
		flushDiffs() {
			if (diffFlushTimer === null || !_platform) return;
			flushDiffs(_platform);
		},

		// This subscribe hook is a SIDE EFFECT for the grant gate: it joins the
		// roster, and for a `__presence:` tap it answers only for the tap it
		// installs (see below). Marked as such (see
		// markSideEffectHooks) because the server-grant gate steps aside whenever
		// the app exports a subscribe hook, and the documented wiring re-exports
		// this one - so arming `authorizeWireSubscribe` and following this
		// plugin's README used to disarm the gate the observer lane depends on,
		// leaving any client able to name any topic and receive its roster. The
		// hook still runs exactly as before. An app that WRAPS it in its own
		// function is not marked, and the gate steps aside as documented, because
		// that wrapper is app code which may decide.
		hooks: markSideEffectHooks({
			subscribe(ws, topic, { platform, authorizationOnly, wireTopic }) {
				if (authorizationOnly) return;
				// A wire subscribe to the tap channel itself is reachable when
				// system topics are wire-subscribable. Deny it with the observer
				// decision, so a refused check cannot leave the native
				// subscription to `__presence:{topic}` standing after this hook.
				if (topic.startsWith(TOPIC_PREFIX)) return observe(ws, topic.slice(TOPIC_PREFIX.length), platform, true);
				joinFromClient(ws, topic, platform, wireTopic);
			},
			unsubscribe(ws, topic, { platform }) {
				if (topic.startsWith(TOPIC_PREFIX)) snapshots?.cancel(ws, topic.slice(TOPIC_PREFIX.length));
				if (topic.startsWith('__')) return;
				joins?.cancel(ws, JOIN_REQUEST + topic);
				const connTopics = wsTopics.get(ws);
				if (connTopics) leaveTopic(ws, topic, connTopics, platform);
			},
			message(ws, ctx) {
				// The store requests a fresh roster on reconnect. Accept the
				// adapter's parsed msg, a router's parsed data or the raw bytes.
				const { msg, platform } = ctx;
				let env = (msg && typeof msg === 'object') ? msg : null;
				if (!env) {
					const data = ctx.data;
					if (data && typeof data === 'object' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
						env = data;
					} else {
						try { env = JSON.parse(new TextDecoder().decode(data)); } catch { return; }
					}
				}
				if (env && env.type === 'presence-snapshot' && typeof env.topic === 'string') {
					// The request can wait for long: keep the name, not the message.
					const { topic } = env;
					afterServerGrant(ws, topic, () => observe(ws, topic, platform, true), TOPIC_PREFIX + topic).catch(() => {});
					return true;
				}
				if (env && env.type === 'presence-update' && typeof env.topic === 'string' && env.fields && typeof env.fields === 'object') {
					// Client-pushed field update for this connection's user on the
					// topic (a typing flag, a selection, a status). `update` self-gates
					// on membership (a connection that has not joined the topic is a
					// silent no-op) and on field shape, so an unsubscribed socket
					// cannot inject fields.
					/** @type {any} */ (tracker).update(ws, env.topic, env.fields, platform, true);
					return true;
				}
			},
			close(ws, ctx) {
				// Only a close that can be an unplanned or navigational drop gets
				// the grace window. A client that said it left (4410), and every
				// close the server chose for a reason - a policy or auth refusal,
				// a revocation, an app-range code - leaves at once. Of the closes
				// a server sends, only a refusal or revocation also keeps the
				// client away. The rule is the exported one, so a backend that
				// imports it holds and ends alike.
				leaveAll(ws, ctx.platform, mayHoldAfterClose(ctx));
			}
		}, ['subscribe'], { observerCheck: true })
	};

	return tracker;
}

/**
 * Stateless presence roster and field updates share one encode per publish.
 * @param {{ binary?: boolean }} [options]
 */
export function createPresenceWireCodec(options = {}) {
	if (options == null) options = {};
	assertBooleanOption('presence: binary', options.binary);
	return options.binary === false ? null : {
		capability: PRESENCE_CAPABILITY,
		schemaVersion: PRESENCE_SCHEMA_VERSION,
		encode: encodePresence
	};
}
