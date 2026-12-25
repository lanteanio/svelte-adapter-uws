/**
 * Rate limit plugin for svelte-adapter-uws.
 *
 * Fixed-window rate limiter for inbound WebSocket messages.
 * Supports per-IP, per-connection, or custom key extraction,
 * with optional auto-ban when a bucket is exhausted.
 *
 * Fixed-window semantics: the allowance refills in full at each
 * interval boundary, so a client can fire a full window of messages
 * at the end of one interval and another full window at the start of
 * the next - up to 2x `points` inside a short seam. The adapter
 * core's upgrade limiter uses a sliding window to avoid exactly this.
 * If burst smoothness matters, prefer a smaller `points` / `interval`
 * pair with the same average rate.
 *
 * Two clocks, on purpose. The runtime's cached wall clock steps about once a
 * second and costs one variable read. It decides every message that is allowed
 * inside a running window. The exact wall clock sets the end of a window and
 * of a ban, and decides whether they have ended before a message is refused:
 * the cached one would stretch a window of one second to two. A refusal reads
 * the exact clock only in the last two seconds of the window or ban, where the
 * cached clock's lag could decide the answer; further out the cached clock
 * alone refuses it, so a client flooding while banned costs one compare per
 * message. `resetMs` of a refusal is therefore exact within those last two
 * seconds and may be overstated by the cached lag before that, but outside a
 * ban it is never more than `interval`.
 * After an event-loop stall longer than two seconds, a window or ban that is
 * over can still refuse until the cached clock next refreshes. Both end at a
 * time of the wall clock: when that is set back by a minute, an exhausted or
 * banned client waits a minute longer, and set forward, a minute less.
 *
 * Zero impact on the adapter core - this is a standalone module
 * that you call from your `message` hook to decide whether to
 * process or drop a message.
 *
 * @module svelte-adapter-uws/plugins/ratelimit
 */

import { containRejection } from '../../runtime/utils/callback-result.js';
import { now, monotonicNow, wallEpoch } from '../../runtime/runtime.js';
import { clientBucketKey } from '../../runtime/utils/rate-limiter.js';
import { detachName } from '../../runtime/utils/topic.js';
import { WS_ADDRESS_KEY, WS_ATTRIBUTION } from '../../runtime/utils/ws-symbols.js';
import { describeKind } from '../_shared/value-kind.js';
import { readPluginOptions } from '../_shared/options.js';

/**
 * How close to its end a window or a ban must be, by the cached clock, before a
 * refusal reads the exact clock to decide it: one cached-clock step plus slack.
 */
const EXACT_WINDOW_MS = 2000;

/** The keys createRateLimit reads; anything else draws one unknown-key warning. */
const RATELIMIT_OPTION_KEYS = new Set([
	'points', 'interval', 'blockDuration', 'keyBy', 'tenant', 'budget',
	'maxBuckets', 'evictionSample', 'onEvict'
]);

/*
 * Bucket names. Every bucket is a string key in one Map, and the encoding keeps
 * the kinds that share it apart whatever a key function returns, while reading
 * only the first character of a key on the hot path:
 * - a raw key that does not start with NUL is its own name;
 * - a raw key that starts with NUL gets two more in front, so its name starts
 *   with three NULs;
 * - a lone NUL is the bucket every caller without a key shares, and two NULs
 *   then 'conn:N' is connection N's;
 * - a tenant-scoped name is a NUL, the tenant id (non-empty, without NUL),
 *   a NUL, and one of the above. Its second character is the id's first, so
 *   it is never NUL, while every other name that starts with NUL has a NUL
 *   or nothing second. A raw key with a NUL inside it therefore stays in
 *   its own namespace.
 */

/** The bucket every `undefined` or `null` keyBy result shares - a caller with no key, such as an anonymous user keyed by user id. Admin calls address it with `null`. */
const NO_KEY_BUCKET = '\u0000';

/** Prefix of the bucket a `keyBy: 'connection'` limiter gives each connection. */
const CONNECTION_BUCKET = '\u0000\u0000conn:';

/**
 * The name of a raw string key: itself, or with two NULs in front when it
 * starts with one, so it can never meet a tenant-scoped name or a name the
 * limiter mints.
 * @param {string} raw
 * @returns {string}
 */
function escapeKey(raw) {
	return raw.charCodeAt(0) === 0 ? '\u0000\u0000' + raw : raw;
}

/**
 * The bucket name of a connection's address: the rule of the built-in upgrade
 * and preflight limits, which count a global IPv6 address by its /64 (a 6to4
 * address by its /48), because one line or server holds every address in it.
 *
 * `consume` runs for every message, so the name is worked out once and kept in
 * the connection's slot together with the address it belongs to; an application
 * that puts another address there is counted under that one. A `userData`
 * without the slot does not belong to an adapter connection and is left as it is.
 * @param {any} ud
 * @returns {string}
 */
function connectionAddressKey(ud) {
	const address = ud.remoteAddress || ud.ip || ud.address || 'unknown';
	const known = ud[WS_ADDRESS_KEY];
	if (known !== undefined && known.address === address) return known.key;
	const key = escapeKey(clientBucketKey(String(address)));
	if (Object.hasOwn(ud, WS_ADDRESS_KEY)) ud[WS_ADDRESS_KEY] = { address, key };
	return key;
}

/**
 * The bucket key for a key that is not a string (callers test for the string
 * case inline). A number, bigint or boolean is keyed by its string form, so
 * `42` and `'42'` share a bucket, as they do in the Redis limiter;
 * `undefined` and `null` share one bucket of their own, apart from the strings
 * `'undefined'` and `'null'`. An object, a function or a symbol is refused:
 * keyed by identity, an object built per call (`{ user, ip }`) would get a
 * fresh, never-exhausted bucket on every call, and its string form would put
 * every such caller in one shared bucket.
 * @param {unknown} key
 * @param {string} [source] who supplied the key, for the refusal
 * @returns {string}
 */
function customKeyString(key, source = 'keyBy must return') {
	if (key === undefined || key === null) return NO_KEY_BUCKET;
	if (typeof key !== 'object' && typeof key !== 'function' && typeof key !== 'symbol') return String(key);
	containRejection(key, 'ratelimit keyBy');
	throw new Error(
		`ratelimit: ${source} a string (or a number) - got ${describeKind(key)}. ` +
		'Join the parts into one string yourself, e.g. `${user}:${ip}`.'
	);
}

/**
 * Whether a tenant id names a namespace. `null`, `undefined` and the empty
 * string (what a resolver answers for an unscoped connection) do not; anything
 * else does and must pass {@link assertTenantId}.
 * @param {unknown} tenantId
 * @returns {boolean}
 */
function tenantScoped(tenantId) {
	return tenantId != null && tenantId !== '';
}

/**
 * Refuse a set tenant id that cannot name a namespace: anything but a string
 * without NUL. NUL ends the id inside a bucket name, so an id holding one would
 * read as another tenant's. Only the value's type reaches the message, since a
 * resolver's answer can carry user data.
 * @param {string} source where the id came from, for the refusal
 * @param {unknown} tenantId
 */
function assertTenantId(source, tenantId) {
	if (typeof tenantId !== 'string') {
		throw new TypeError(`ratelimit: the tenant id ${source} must be a string without NUL, or none - got a value of type ${typeof tenantId}`);
	}
	if (tenantId.indexOf('\0') !== -1) {
		throw new Error('ratelimit: tenant id must not contain a NUL byte (it is the bucket-key delimiter)');
	}
}

/**
 * @typedef {Object} RateLimitOptions
 * @property {number} points - Allowance per interval. Must be a positive integer.
 * @property {number} interval - Refill interval in milliseconds. Must be positive.
 * @property {number} [blockDuration=0] - If > 0, automatically ban the key for this many
 *   milliseconds when the allowance is exhausted. Subsequent `consume()` calls return
 *   `{ allowed: false }` until the ban expires.
 * @property {'ip' | 'connection' | ((ws: any) => string | number | bigint | boolean | null | undefined)} [keyBy='ip'] - How to derive the
 *   rate-limit key from a WebSocket connection.
 *   - `'ip'` (default): uses `userData.remoteAddress`, `userData.ip`, or `'unknown'`. An IPv6
 *     address counts as its /64 network (6to4: /48), as in the adapter's built-in limits
 *   - `'connection'`: each WebSocket object gets its own independent bucket
 *   - `function`: custom extractor, receives the ws and returns a string key
 * @property {(ws: any) => (string | null | undefined)} [tenant] - Optional per-connection
 *   tenant resolver. When set, the bucket key is scoped by the returned tenant id so two
 *   tenants sharing an IP / connection / custom key get independent buckets and a tenant's
 *   `reset` / `ban` / `unban` / `clear` touch only that tenant. Return null/undefined (or an
 *   empty string) for an unscoped connection; any other answer must be a string without NUL,
 *   or `consume` throws. The
 *   bucket name puts the id between NULs ahead of the key, so it stays unambiguous whatever
 *   the key is.
 *
 *   When OMITTED, the limiter reads the tenant id from the connection's frozen
 *   attribution slot - the answer the adapter settled at open from the handler module's
 *   `attribution(user)` export - and no resolver runs. The slot never changes for a
 *   connection's life, so how often the limiter reads it is a cost detail per keyBy, not
 *   a semantic one. An explicit resolver overrides that read; a deployment with neither
 *   stays byte-identical single-tenant.
 * @property {'principal' | 'tenant'} [budget='principal'] - What one bucket's allowance
 *   covers inside a tenant's namespace. Both values keep tenants NAMESPACE-scoped (two
 *   tenants never share a bucket, and tenant-scoped admin ops touch only their tenant);
 *   the budget decides how a tenant's own traffic shares the allowance:
 *   - `'principal'` (default): each resolved key (IP, connection, custom) gets its own
 *     bucket inside the tenant's namespace - per-principal budget, today's behavior.
 *   - `'tenant'`: the bucket key is the tenant id alone, so ALL of a tenant's principals
 *     draw from ONE shared allowance - a fair-share ceiling per tenant. Every consumed
 *     connection must then carry a tenant id (from the `tenant` resolver or the adapter
 *     attribution); `consume` throws for one that does not, because a shared null bucket
 *     would be one global bucket, which is not what `budget: 'tenant'` means. Admin ops
 *     (`reset`/`ban`/`unban`) address the tenant's one bucket by the tenantId argument
 *     and do not read the key argument in this mode; calling one without a tenant id
 *     throws.
 * @property {number} [maxBuckets=1_000_000] - Hard cap on retained buckets. When the
 *   map crosses this size on a new insert, one entry is evicted to make room. The
 *   lazy expired-entry sweep at 1000+ entries still runs first; the hard cap protects
 *   against sustained DDoS where every entry is unexpired. The victim is the least
 *   active unbanned entry of a sample; see {@link createRateLimit}'s `evictOne` for
 *   what eviction does and does not guarantee about a ban.
 * @property {number} [evictionSample=16] - How many entries an eviction inspects
 *   before choosing its victim. Must be a positive integer. Larger samples choose
 *   better and cost more; the whole map is inspected when it holds fewer entries
 *   than this.
 * @property {(evicted: { key: string, banned: boolean }) => void} [onEvict] - Called
 *   once per eviction with the name of the bucket that was dropped (see the bucket
 *   names note above `NO_KEY_BUCKET`). `banned` is true when
 *   every sampled candidate was still serving a ban and enforcement state had to be
 *   dropped anyway - the case worth alerting on. Called after the call that triggered
 *   the eviction has finished deciding, so a listener that throws cannot change what
 *   that call charged or recorded, only rob its caller of the return value.
 */

/**
 * @typedef {Object} Bucket
 * @property {number} points - Allowance left in the current window.
 * @property {number} resetAt - When the window refills.
 * @property {number} bannedUntil - 0 when the key is not banned.
 * @property {number} prev - Allowance drawn in the window before this one, or 0 when
 *   a whole window went by with nothing drawn. Together with the current window's draw
 *   it is the two-window activity score eviction ranks on.
 * @property {number} banSeq - Order in which this key's current ban was placed, from a
 *   per-limiter counter. 0 when the key has never been banned. Read only to pick the
 *   most recently placed ban when every SAMPLED eviction candidate is banned; a counter
 *   rather than a timestamp because a flood places many bans inside one millisecond.
 */

/**
 * @typedef {Object} ConsumeResult
 * @property {boolean} allowed - Whether the request was permitted.
 * @property {number} remaining - Allowance left in the current window (0 if banned or exhausted).
 * @property {number} resetMs - Milliseconds until the bucket refills or the ban expires.
 */

/**
 * @typedef {Object} RateLimiter
 * @property {(ws: any, cost?: number) => ConsumeResult} consume -
 *   Attempt to consume from the current window's allowance. Returns the result synchronously.
 * @property {(key: unknown, tenant?: string | null) => void} reset - Clear the bucket for a key,
 *   named as `consume` names a keyBy result.
 * @property {(key: unknown, duration?: number, tenant?: string | null) => void} ban -
 *   Manually ban a key. Uses `duration` or `blockDuration` or 60 000 ms. The window is
 *   untouched. Banning a key the limiter has not seen is an insert, so at `maxBuckets` it
 *   evicts another key's bucket to make room - an app that bans attacker-supplied ids
 *   therefore lets the attacker force one eviction of somebody else's state per ban.
 * @property {(key: unknown, tenant?: string | null) => void} unban - Remove a ban (the window counter is untouched).
 * @property {(tenant?: string | null) => void} clear - Reset all state, or only one tenant's buckets when a tenant id is given.
 */

/**
 * Create a fixed-window rate limiter.
 *
 * The allowance refills in full at each interval boundary (fixed
 * window, not token bucket): up to 2x `points` can pass inside a
 * short seam across a boundary. See the module header for the sizing
 * guidance.
 *
 * @param {RateLimitOptions} options
 * @returns {RateLimiter}
 *
 * @example
 * ```js
 * // src/lib/server/ratelimit.js
 * import { createRateLimit } from 'svelte-adapter-uws/plugins/ratelimit';
 *
 * export const limiter = createRateLimit({
 *   points: 10,
 *   interval: 1000,
 *   blockDuration: 30000
 * });
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js
 * import { limiter } from '#lib/server/ratelimit.js';
 *
 * export function message(ws, { data, platform }) {
 *   const { allowed } = limiter.consume(ws);
 *   if (!allowed) return; // drop the message
 *   // ... handle message
 * }
 * ```
 */
export function createRateLimit(options) {
	if (!options || typeof options !== 'object') {
		throw new Error('ratelimit: options object is required');
	}
	// null means "not set" for every option, as in the adapter's own config.
	options = readPluginOptions(options, {
		factory: 'createRateLimit',
		types: 'RateLimitOptions in svelte-adapter-uws/plugins/ratelimit',
		known: RATELIMIT_OPTION_KEYS
	});

	const {
		points,
		interval,
		blockDuration = 0,
		keyBy = 'ip',
		tenant,
		budget = 'principal',
		maxBuckets = 1_000_000,
		evictionSample = 16,
		onEvict = null
	} = options;

	if (!Number.isInteger(points) || points <= 0) {
		throw new Error('ratelimit: points must be a positive integer');
	}
	if (typeof interval !== 'number' || !Number.isFinite(interval) || interval <= 0) {
		throw new Error('ratelimit: interval must be a positive number');
	}
	if (typeof blockDuration !== 'number' || !Number.isFinite(blockDuration) || blockDuration < 0) {
		throw new Error('ratelimit: blockDuration must be a non-negative number');
	}
	if (keyBy !== 'ip' && keyBy !== 'connection' && typeof keyBy !== 'function') {
		throw new Error("ratelimit: keyBy must be 'ip', 'connection', or a function");
	}
	if (tenant !== undefined && typeof tenant !== 'function') {
		throw new Error('ratelimit: tenant must be a function (ws) => id | null');
	}
	if (budget !== 'principal' && budget !== 'tenant') {
		throw new Error("ratelimit: budget must be 'principal' or 'tenant'");
	}
	if (!Number.isInteger(maxBuckets) || maxBuckets < 1) {
		throw new Error('ratelimit: maxBuckets must be a positive integer');
	}
	// A sample of 0 or a non-number would make the victim loop never run, so
	// nothing would be evicted and the hard cap would silently stop bounding the
	// map - the guard's own bound disabled by a misconfigured knob.
	if (!Number.isInteger(evictionSample) || evictionSample < 1) {
		throw new Error('ratelimit: evictionSample must be a positive integer');
	}
	if (onEvict != null && typeof onEvict !== 'function') {
		throw new Error('ratelimit: onEvict must be a function');
	}

	/**
	 * Per-key bucket state.
	 * @type {Map<string, Bucket>}
	 */
	const buckets = new Map();

	/**
	 * Rotating position for {@link evictOne}, held ACROSS calls.
	 *
	 * Rotating rather than sampling from the head is what keeps eviction from
	 * targeting the clients worth keeping: insertion order puts the longest-lived
	 * legitimate keys first, so a fresh iterator would offer a flood of one-shot
	 * identities exactly those keys as victims, over and over.
	 *
	 * It is also the cheap way to sample. V8 marks a deleted Map slot with a
	 * tombstone and only compacts when the table rehashes, so at the cap - where
	 * every miss deletes one entry and inserts another - a fresh iterator must
	 * walk an ever-growing run of tombstones before it reaches the first live
	 * entry, which turns a bounded sample into a walk that gets more expensive as
	 * the cap grows. A kept iterator steps over each tombstone at most once.
	 *
	 * A live iterator pins the Map table it was opened on and every later rehash
	 * chains onto that one, so any delete this sampler did not make releases the
	 * cursor - otherwise a cursor stranded by a burst that stopped would retain
	 * superseded tables for the life of the process.
	 *
	 * @type {Iterator<[string, Bucket]> | null}
	 */
	let evictCursor = null;

	/**
	 * Counts bans placed, so eviction can tell which of two bans came later even
	 * when a flood placed both inside the same millisecond.
	 */
	let banSeq = 0;

	/** WeakMap for per-connection keying (avoids leaks). */
	const wsKeys = new WeakMap();
	let connCounter = 0;

	/**
	 * Derive the rate-limit key from a ws.
	 *
	 * With no explicit `tenant` resolver, `wsKeys` holds the FINAL
	 * tenant-scoped bucket key for `keyBy: 'connection'`: both the synthetic
	 * key and the attribution slot are settled for the connection's life
	 * before any frame can reach a consume call (the runtime installs the
	 * slot at open, before the app open hook), so deriving once is correct -
	 * and it keeps this path at its pre-attribution cost of one WeakMap hit,
	 * which is what the hot-path bench budget allows. With an explicit
	 * resolver the map holds the raw key and the resolver runs per call, as
	 * it always has; the shape is constant per limiter instance because the
	 * options are.
	 *
	 * @param {any} ws
	 * @returns {string} the FINAL bucket key (tenant scope applied)
	 */
	function principalBucketKey(ws) {
		if (tenant) return bucketKey(resolveRawKey(ws), tenant(ws));
		if (keyBy === 'connection') {
			let k = wsKeys.get(ws);
			if (k === undefined) {
				k = bucketKey(CONNECTION_BUCKET + (++connCounter), attributionTenantId(ws));
				wsKeys.set(ws, k);
			}
			return k;
		}
		if (typeof keyBy === 'function') {
			// A custom key function may derive a different key per call, so
			// only the tenant half is cacheable; it is read through the
			// per-connection cache below.
			const k = keyBy(ws);
			return bucketKey(typeof k === 'string' ? escapeKey(k) : customKeyString(k), attributionTenantId(ws));
		}
		// 'ip': the userData object is already in hand for the address read,
		// so the attribution slot costs one property read on it - no second
		// native call and no cache needed.
		const ud = typeof ws.getUserData === 'function' ? ws.getUserData() : null;
		if (ud) {
			const attr = ud[WS_ATTRIBUTION];
			return bucketKey(
				connectionAddressKey(ud),
				attr && typeof attr.tenantId === 'string' ? attr.tenantId : null
			);
		}
		return bucketKey('unknown', null);
	}

	/**
	 * The raw (unscoped) key, used when an explicit `tenant` resolver owns the
	 * scoping. Exactly the pre-attribution derivation.
	 * @param {any} ws
	 * @returns {string}
	 */
	function resolveRawKey(ws) {
		if (typeof keyBy === 'function') {
			const k = keyBy(ws);
			return typeof k === 'string' ? escapeKey(k) : customKeyString(k);
		}
		if (keyBy === 'connection') {
			let k = wsKeys.get(ws);
			if (!k) {
				k = CONNECTION_BUCKET + (++connCounter);
				wsKeys.set(ws, k);
			}
			return k;
		}
		// 'ip' - try common userData fields
		const ud = typeof ws.getUserData === 'function' ? ws.getUserData() : null;
		if (ud) {
			return connectionAddressKey(ud);
		}
		return 'unknown';
	}

	// Scope the bucket key by the connection's tenant (when one resolves): a NUL,
	// the id, a NUL, then the name (see the bucket names note at the top). An
	// unscoped connection keeps the plain name. The id
	// is rejected if it contains the NUL delimiter (the one char that would let two distinct
	// tenants collide on one bucket); the check short-circuits on the null (default) path.
	//
	// Under budget:'tenant' the key is the tenant id ALONE - one shared allowance
	// for all of a tenant's principals - and a missing tenant id is refused rather
	// than folded: a shared bucket for every id-less connection would be one global
	// bucket, which is neither the per-principal nor the per-tenant meaning, and a
	// silent fallback to per-key buckets would quietly be budget:'principal'.
	function bucketKey(rawKey, tenantId) {
		const scoped = tenantScoped(tenantId);
		if (scoped) assertTenantId('from the `tenant` option or the attribution', tenantId);
		if (budget === 'tenant') {
			if (!scoped) {
				throw new Error(
					"ratelimit: budget 'tenant' needs a tenant id for every connection, and this one has none. " +
					'Set the `tenant` option, or export `attribution(user)` (returning a tenantId) from the ' +
					"WebSocket handler module so the adapter attributes the connection at open. Without either, " +
					"the config can only describe one global bucket, which budget 'tenant' does not mean."
				);
			}
			return tenantId;
		}
		return scoped ? '\0' + tenantId + '\0' + rawKey : rawKey;
	}

	// Admin ops (reset/ban/unban) address one bucket directly, with no
	// connection to attribute. Under budget:'tenant' the bucket key IS the
	// tenant id - a per-principal key has no meaning there - so the tenantId
	// argument selects the bucket and the key argument is not read; calling
	// one without a tenant id in that mode is refused with wording for the
	// admin caller, not the consume path's connection wording.
	function adminBucketKey(key, tenantId, op) {
		const scoped = tenantScoped(tenantId);
		if (scoped) assertTenantId('passed to ' + op, tenantId);
		if (budget === 'tenant') {
			if (!scoped) {
				throw new Error(
					"ratelimit: budget 'tenant' keeps one bucket per tenant, so reset/ban/unban " +
					'address it by the tenantId argument (the key argument is not read in this mode). ' +
					'Pass the tenant id to name the bucket to act on.'
				);
			}
			return bucketKey('', tenantId);
		}
		// Named exactly as consume names a keyBy result, so ban(keyBy(ws) ?? null)
		// addresses the bucket that connection is charged to - null included,
		// the bucket callers without a key share (an undefined key was refused).
		// With keyBy 'ip' an address names the bucket its client is charged to.
		if (typeof key === 'string') return bucketKey(escapeKey(keyBy === 'ip' ? clientBucketKey(key) : key), tenantId);
		return bucketKey(customKeyString(key, op + ' takes a key that is'), tenantId);
	}

	/**
	 * Refuse an admin call without a key. `undefined`, given or omitted, is
	 * almost always a field that was not there, and reading it as the bucket
	 * every caller without a key shares would let one malformed request ban
	 * all of them; that bucket is addressed by an explicit `null` instead.
	 * Under budget:'tenant' the key is not read.
	 * @param {string} op
	 * @param {unknown} key
	 */
	function assertKeyGiven(op, key) {
		if (key === undefined && budget !== 'tenant') {
			throw new TypeError(`ratelimit: ${op} got no key (undefined), which is usually a missing field. Pass null to address the bucket every caller without a key shares; to act on a keyBy result, pass keyBy(ws) ?? null.`);
		}
	}

	// The adapter-resolved attribution, consulted only when no explicit
	// `tenant` resolver overrides it. The runtime settles the slot exactly
	// once per connection at open, before any message can reach a consume
	// call, and the stamped object is frozen - so the answer is immutable for
	// the connection's life and is cached per ws after the first read. The
	// cache is what keeps the no-attribution consume path within the bench
	// budget: getUserData() is a native uWS call, and paying it per consume
	// regressed the hot primitive double-digit percent; a WeakMap hit does
	// not. A connection with no slot (unattributed, a non-adapter socket, a
	// closed native handle) caches null and stays in the single-tenant key
	// space.
	/** @type {WeakMap<object, string | null>} */
	const tenantIds = new WeakMap();
	function attributionTenantId(ws) {
		let id = tenantIds.get(ws);
		if (id === undefined) {
			id = null;
			if (typeof ws?.getUserData === 'function') {
				try {
					const attr = ws.getUserData()?.[WS_ATTRIBUTION];
					if (attr && typeof attr.tenantId === 'string') id = attr.tenantId;
				} catch { /* native side already closed; stays unattributed */ }
			}
			tenantIds.set(ws, id);
		}
		return id;
	}

	const CLEANUP_THRESHOLD = 1000;
	const cleanupInterval = Math.max(1000, Math.min(interval, 60_000));
	let lastCleanup = -Infinity;
	/** The same moment on the clock consume() already reads. */
	let lastCleanupWall = -Infinity;

	/**
	 * Lazy cleanup when the map grows large or hits cap pressure, throttled on
	 * the monotonic clock so backward wall-clock steps cannot reset the cooldown
	 * and trigger O(N^2) sweeps. Reading that clock adds half again to the cost
	 * of a consume, so it is asked only when the wall clock says that a sweep may
	 * be due, or has stepped back.
	 */
	function cleanup(t, force = false) {
		if (buckets.size <= CLEANUP_THRESHOLD) return;
		const minGap = force ? 1000 : cleanupInterval;
		if (!force && t >= lastCleanupWall && t - lastCleanupWall < minGap) return;
		const mono = monotonicNow();
		const since = mono - lastCleanup;
		if (since < minGap) {
			lastCleanupWall = t - since;
			return;
		}
		lastCleanup = mono;
		lastCleanupWall = t;
		// The sweep walks the whole map, so one exact read for the ban half of
		// the test is noise next to it.
		const te = wallEpoch();
		let deleted = false;
		for (const [key, bucket] of buckets) {
			if (bucket.resetAt <= t && bucket.bannedUntil <= te) {
				buckets.delete(key);
				deleted = true;
			}
		}
		// A sweep that freed nothing cannot have moved the table, so the rotation
		// survives the case it exists for: a flood in which every entry is
		// unexpired and only the hard cap is reclaiming slots.
		if (deleted) evictCursor = null;
	}

	/**
	 * How much of its allowance a bucket has drawn across the current window and
	 * the one before it. Bounded by 2x `points`, and it decays: a bucket that has
	 * gone a whole window without a message scores 0 no matter how busy it once
	 * was. A lifetime counter would instead grow forever, which ranks by age
	 * rather than by activity and leaves an entry that was busy hours ago
	 * un-evictable while a client that arrived a second ago is the first to go.
	 *
	 * Scoring 0 for a bucket whose window has elapsed with nothing drawn since is
	 * exact rather than approximate: such a bucket refills to full on its owner's
	 * next message, and that message would leave it holding the same points, the
	 * same `prev` and the same score as a bucket recreated from scratch. Dropping
	 * it forfeits nothing at all.
	 *
	 * @param {Bucket} bucket
	 * @param {number} t
	 * @returns {number}
	 */
	function activity(bucket, t) {
		const drawn = points - bucket.points;
		if (bucket.resetAt > t) return drawn + bucket.prev;
		// The window ended, so the current one has drawn nothing yet and the
		// bucket's own window is the previous one - but only while less than a
		// full interval has passed, otherwise an empty window sits in between.
		if (bucket.resetAt + interval > t) return drawn;
		return 0;
	}

	/**
	 * Reclaim one slot for a key about to be inserted, and report what was dropped.
	 *
	 * Eviction must not be usable as a way to CLEAR ENFORCEMENT. A key serving a
	 * ban still owes it, and dropping its entry hands it a full fresh allowance on
	 * its next message, so anyone able to mint identities - a new address, a new
	 * value for a custom key - would otherwise push its own banned entry out of the
	 * map and walk straight back in. Two rules answer that:
	 *
	 * - A banned entry is not a candidate at all while any unbanned one is in the
	 *   sample, so an eviction that has an unbanned entry to take always takes it.
	 *   Note what that does NOT say: minted keys still occupy the map, and once
	 *   bans dominate it a sample can come up all-banned, which is the second rule
	 *   below. The guarantee is per eviction, not a promise that churn can never
	 *   reach a ban - `onEvict` reporting `banned: true` is how you learn it did,
	 *   and it means `maxBuckets` is too small for the bans in flight.
	 * - When every sampled candidate is banned something has to go, and it is the
	 *   most recently placed ban of that sample. Picking the soonest-expiring one
	 *   instead would target precisely the oldest ban in the map, which is the one
	 *   an attacker wants gone.
	 *
	 * The second rule decides inside the sample, so read what it guarantees at the
	 * far end: a sampled ban that is not the newest of its sample is never taken,
	 * therefore the ban placed longest ago in the WHOLE map is never taken (any
	 * other sampled ban outranks it, and an unbanned entry is preferred to it
	 * before that). Minting keys that deliberately exhaust themselves to earn a ban
	 * only ever adds bans newer than one already in the map, so a flood cannot
	 * clear the oldest ban. That holds wherever an eviction can see two entries at
	 * once - `evictionSample >= 2` and a cap above one bucket; a sample that lands
	 * on a single entry has no comparison to make and takes it.
	 *
	 * What that does NOT promise: a ban is not indestructible, and the choice is
	 * NOT map-wide. A map saturated with bans has to drop one to admit any new key,
	 * and the one dropped is only the newest of the entries this eviction happened
	 * to walk - newer bans elsewhere in the map are not consulted. So every ban but
	 * the oldest can be evicted, and traffic that first fills the map with a map's
	 * worth of its own bans can then have a ban placed after those taken out from
	 * under it by churn. Each such drop fires `onEvict` with `banned: true`, and
	 * sizing `maxBuckets` above the number of bans expected in flight is what keeps
	 * enforcement intact.
	 *
	 * Among unbanned candidates the victim is the lowest {@link activity} score; an
	 * elapsed window breaks a tie, since dropping such an entry forfeits nothing
	 * that its next message would not have restored anyway. Expiry is only a
	 * tiebreak: letting it win outright would feed eviction every client that
	 * messages more slowly than one interval, which is an ordinary client.
	 *
	 * @param {number} t - cached clock, for the window half of the score
	 * @returns {{ key: string, banned: boolean } | null}
	 */
	function evictOne(t) {
		// Ban expiry is judged on the exact clock everywhere; eviction runs
		// only at the cap, so the extra read stays off the common path.
		const te = wallEpoch();
		/** @type {string | null} */
		let victim = null;
		let victimScore = Infinity;
		let victimExpired = false;
		/** @type {string | null} */
		let bannedVictim = null;
		let bannedSeq = -1;
		let sampled = 0;
		let wrapped = 0;
		while (sampled < evictionSample && wrapped < 2) {
			if (evictCursor === null) {
				evictCursor = buckets.entries();
				wrapped++;
			}
			const step = evictCursor.next();
			if (step.done) {
				evictCursor = null;
				continue;
			}
			sampled++;
			const [k, bucket] = step.value;
			if (bucket.bannedUntil > te) {
				// Last resort only, and then the most recently placed ban of
				// the entries THIS sample walked - not of the whole map.
				if (bucket.banSeq > bannedSeq) {
					bannedSeq = bucket.banSeq;
					bannedVictim = k;
				}
				continue;
			}
			const score = activity(bucket, t);
			const expired = bucket.resetAt <= t;
			if (score < victimScore || (score === victimScore && expired && !victimExpired)) {
				victimScore = score;
				victimExpired = expired;
				victim = k;
			}
			// Nothing in the rest of the sample can beat an entry that has drawn
			// nothing across both windows and would refill on its next message.
			if (score === 0 && expired) break;
		}
		if (victim !== null) {
			buckets.delete(victim);
			return { key: victim, banned: false };
		}
		// Every sampled entry was still serving a ban. Refusing the insert instead
		// would leave the new key with no bucket and therefore no limit at all, so
		// the memory bound wins and the loss of enforcement is reported.
		if (bannedVictim !== null) {
			buckets.delete(bannedVictim);
			return { key: bannedVictim, banned: true };
		}
		return null;
	}

	/** The exact clock reading taken by the last {@link banRemaining}. */
	let lastExact = 0;

	/**
	 * Milliseconds left on a bucket's ban by the exact clock, or 0 once it has
	 * ended - in which case the ban is cleared so later calls skip the read.
	 * @param {Bucket} bucket
	 * @returns {number}
	 */
	function banRemaining(bucket) {
		lastExact = wallEpoch();
		const left = bucket.bannedUntil - lastExact;
		if (left > 0) return left;
		bucket.bannedUntil = 0;
		return 0;
	}

	return {
		consume(ws, cost = 1) {
			if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
				throw new Error('ratelimit: cost must be a non-negative finite number');
			}
			// Under budget:'tenant' the raw key never reaches the bucket key, so
			// the derivation (and the per-connection WeakMap entry keyBy
			// 'connection' would mint) is skipped entirely.
			const key = budget === 'tenant'
				? bucketKey('', tenant ? tenant(ws) : attributionTenantId(ws))
				: principalBucketKey(ws);
			const t = now();

			// Checked here so the common small map never pays for the call.
			if (buckets.size > CLEANUP_THRESHOLD) cleanup(t);

			let bucket = buckets.get(key);
			/** @type {{ key: string, banned: boolean } | null} */
			let evicted = null;
			if (!bucket) {
				// Hard cap: reclaim a slot if the lazy expired-entry sweep
				// above did not free one. Evicting rather than refusing the
				// new key is deliberate - the map is shared, so refusing at
				// the cap would let one flood of fresh keys lock out every
				// other client - and evictOne is what keeps the choice of
				// victim off the buckets worth keeping, and off an active
				// ban for as long as it has anything else to take.
				if (buckets.size >= maxBuckets) cleanup(t, true);
				if (buckets.size >= maxBuckets) evicted = evictOne(t);
				bucket = { points, resetAt: wallEpoch() + interval, bannedUntil: 0, prev: 0, banSeq: 0 };
				detachName(key);
				buckets.set(key, bucket);
			}

			/** @type {ConsumeResult} */
			let result;

			decide: {
				// Check ban. The cached clock lags the exact one by at most about
				// a second, so a ban it sees ending more than EXACT_WINDOW_MS
				// out is still in force and is refused on that alone; a ban it
				// already sees as over is over. Only the last stretch pays for the
				// exact read, and the unbanned path is the single compare it
				// always was.
				if (bucket.bannedUntil > t) {
					const banLeft = bucket.bannedUntil - t;
					if (banLeft > EXACT_WINDOW_MS) {
						result = { allowed: false, remaining: 0, resetMs: banLeft };
						break decide;
					}
					if (banRemaining(bucket) > 0) {
						result = { allowed: false, remaining: 0, resetMs: bucket.bannedUntil - lastExact };
						break decide;
					}
				}

				// Refill if interval elapsed. The window that just ended becomes
				// `prev` so the activity score spans two windows; a window that
				// elapsed with a whole empty one behind it leaves nothing behind.
				// A refusal near the end asks the exact clock first, or a window
				// that is over would go on until the cached clock's next step.
				let resetMs = bucket.resetAt - t;
				if (resetMs <= 0 || (bucket.points < cost && resetMs <= EXACT_WINDOW_MS)) {
					const te = wallEpoch();
					if (bucket.resetAt <= te) {
						bucket.prev = bucket.resetAt + interval > te ? points - bucket.points : 0;
						bucket.points = points;
						bucket.resetAt = te + interval;
					}
					resetMs = bucket.resetAt - te;
				}
				if (resetMs > interval) resetMs = interval;

				// Try to consume
				if (bucket.points >= cost) {
					bucket.points -= cost;
					result = {
						allowed: true,
						remaining: bucket.points,
						resetMs
					};
				} else if (blockDuration > 0) {
					// Exhausted - auto-ban if configured
					bucket.bannedUntil = wallEpoch() + blockDuration;
					bucket.banSeq = ++banSeq;
					result = { allowed: false, remaining: 0, resetMs: blockDuration };
				} else {
					result = {
						allowed: false,
						remaining: Math.max(0, bucket.points),
						resetMs
					};
				}
			}

			// Reported last, once the map is whole again AND this call has finished
			// deciding: a listener that throws must not be able to leave the new key
			// without its bucket, nor to skip the charge or the ban this call owed.
			if (evicted !== null && onEvict) containRejection(onEvict(evicted), 'ratelimit onEvict');

			return result;
		},

		reset(key, tenantId) {
			if (arguments.length > 2) {
				throw new TypeError('ratelimit: reset takes at most 2 arguments (key, tenantId)');
			}
			assertKeyGiven('reset', key);
			if (buckets.delete(adminBucketKey(key, tenantId, 'reset'))) evictCursor = null;
		},

		ban(key, duration, tenantId) {
			if (arguments.length > 3) {
				throw new TypeError('ratelimit: ban takes at most 3 arguments (key, duration, tenantId)');
			}
			assertKeyGiven('ban', key);
			if (duration !== undefined) {
				if (typeof duration !== 'number') {
					throw new TypeError(`ratelimit: ban duration must be a positive finite number (pass undefined before tenantId to use the default) - got ${describeKind(duration)}`);
				}
				if (!Number.isFinite(duration) || duration <= 0) {
					throw new RangeError('ratelimit: ban duration must be a positive finite number');
				}
				if (duration > Number.MAX_SAFE_INTEGER) {
					throw new RangeError('ratelimit: ban duration exceeds the safe timestamp range');
				}
			}
			const dur = duration === undefined ? (blockDuration || 60000) : duration;
			const bk = adminBucketKey(key, tenantId, 'ban');
			const epoch = wallEpoch();
			if (!Number.isFinite(epoch + dur) || epoch + dur > Number.MAX_SAFE_INTEGER) {
				throw new RangeError('ratelimit: ban duration exceeds the safe timestamp range');
			}
			const t = now();
			let bucket = buckets.get(bk);
			/** @type {{ key: string, banned: boolean } | null} */
			let evicted = null;
			if (!bucket) {
				// A ban on an unseen key is an insert like any other, so it is held
				// to the same bound: banning attacker-supplied keys must not be a
				// way to grow the map past the cap.
				if (buckets.size >= maxBuckets) cleanup(t, true);
				if (buckets.size >= maxBuckets) evicted = evictOne(t);
				// No window is running, so none may outlast the ban. An expired
				// bucket that no sweep has removed yet behaves the same.
				bucket = { points, resetAt: -Infinity, bannedUntil: 0, prev: 0, banSeq: 0 };
				detachName(bk);
				buckets.set(bk, bucket);
			}
			bucket.bannedUntil = epoch + dur;
			bucket.banSeq = ++banSeq;
			// Reported only once this ban is recorded, so a throwing listener cannot
			// leave the key inserted but unbanned.
			if (evicted !== null && onEvict) containRejection(onEvict(evicted), 'ratelimit onEvict');
		},

		unban(key, tenantId) {
			if (arguments.length > 2) {
				throw new TypeError('ratelimit: unban takes at most 2 arguments (key, tenantId)');
			}
			assertKeyGiven('unban', key);
			const bucket = buckets.get(adminBucketKey(key, tenantId, 'unban'));
			if (bucket) bucket.bannedUntil = 0;
		},

		// No tenant -> resets all state. Pass a tenant id to drop only that tenant's buckets.
		clear(tenantId) {
			if (arguments.length > 1) {
				throw new TypeError('ratelimit: clear takes at most 1 argument (tenantId)');
			}
			// Only an absent id clears everything. An empty or other falsy id is
			// refused here: as a mistyped tenant it must never lift every
			// tenant's bans.
			if (tenantId != null) {
				if (tenantId === '') throw new TypeError('ratelimit: clear needs a non-empty tenant id, or none to clear everything');
				assertTenantId('passed to clear', tenantId);
			}
			evictCursor = null;
			if (tenantId) {
				// The bare-id delete is gated on the mode: budget:'tenant'
				// stores the tenant's one shared bucket under the bare id, but
				// under budget:'principal' a raw UNSCOPED key can legitimately
				// equal a tenant id (raw keys are not derived from tenant ids),
				// and deleting it here would lift that unrelated connection's
				// ban - amnesty across the namespace boundary.
				if (budget === 'tenant') buckets.delete(tenantId);
				const prefix = '\0' + tenantId + '\0';
				for (const k of buckets.keys()) {
					if (k.startsWith(prefix)) buckets.delete(k);
				}
				return;
			}
			// The connection counter keeps counting: open connections keep the
			// names they were minted, and a new one must not be handed one.
			buckets.clear();
			lastCleanup = lastCleanupWall = -Infinity;
		}
	};
}
