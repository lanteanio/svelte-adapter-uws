export interface RateLimitOptions<UserData = unknown> {
	/**
	 * Allowance per interval. Must be a positive integer.
	 *
	 * @example
	 * ```js
	 * createRateLimit({ points: 10, interval: 1000 })
	 * // 10 messages per second
	 * ```
	 */
	points: number;

	/**
	 * Refill interval in milliseconds. Must be positive.
	 * When the interval elapses, the bucket refills to `points`.
	 */
	interval: number;

	/**
	 * If > 0, automatically ban the key for this many milliseconds
	 * when the allowance is exhausted. Subsequent `consume()` calls
	 * return `{ allowed: false }` until the ban expires. Windows
	 * and bans end on the exact wall clock.
	 *
	 * @default 0
	 */
	blockDuration?: number;

	/**
	 * How to derive the rate-limit key from a WebSocket connection.
	 *
	 * - `'ip'` (default): reads `userData.remoteAddress`, `.ip`, or `.address`.
	 *   An IPv6 address counts as its /64 network (6to4: /48), as in the adapter's
	 *   built-in limits. `reset`, `ban` and `unban` apply the same rule to a key
	 *   that is an address. Keys of a `keyBy` function are used as they are.
	 * - `'connection'`: each WebSocket object gets its own independent bucket
	 * - `function`: custom extractor, receives the ws and returns a string key.
	 *   A number, bigint or boolean is keyed by its string form (`42` and `'42'`
	 *   share a bucket), and `undefined` or `null` puts the call in one shared
	 *   no-key bucket; an object, function or symbol is refused when `consume()`
	 *   calls it, because neither its identity nor its string form names one caller.
	 *
	 * @default 'ip'
	 */
	keyBy?: 'ip' | 'connection' | ((ws: import('uWebSockets.js').WebSocket<UserData>) => RateLimitKey);

	/**
	 * Optional per-connection tenant resolver. When set, the bucket key is scoped by the
	 * returned tenant id (the bucket name puts the id between NULs ahead of the key, so it
	 * stays unambiguous whatever the key is), so two tenants sharing an IP / connection / custom key get independent
	 * buckets and a tenant's `reset` / `ban` / `unban` / `clear` touch only that tenant.
	 * Return null/undefined (or an empty string) for an unscoped connection; any
	 * other answer must be a string without NUL, or `consume` throws.
	 *
	 * When OMITTED, the limiter reads the tenant id from the connection's frozen
	 * attribution slot - the answer the adapter settled at open from the handler
	 * module's `attribution(user)` export - and no resolver runs. An explicit resolver
	 * overrides that read; a deployment with neither stays byte-identical
	 * single-tenant.
	 */
	tenant?: (ws: import('uWebSockets.js').WebSocket<UserData>) => string | null | undefined;

	/**
	 * What one bucket's allowance covers inside a tenant's namespace.
	 *
	 * Both values provide NAMESPACE scoping (two tenants never share a bucket, and
	 * tenant-scoped admin ops touch only their tenant); the budget decides how one
	 * tenant's own traffic shares the allowance:
	 *
	 * - `'principal'` (default): each resolved key (IP, connection, custom) gets its
	 *   own bucket inside the tenant's namespace - a per-principal budget. Exactly
	 *   the pre-existing behavior.
	 * - `'tenant'`: the bucket key is the tenant id alone, so ALL of a tenant's
	 *   principals draw from ONE shared allowance - a fair-share ceiling per tenant.
	 *   Every consumed connection must then carry a tenant id (from the `tenant`
	 *   resolver, or from the adapter attribution); `consume` throws for one that
	 *   does not, because a shared bucket for every id-less connection would be one
	 *   global bucket, which is not what `budget: 'tenant'` means. Admin ops
	 *   (`reset`/`ban`/`unban`) address the tenant's one bucket by their tenant
	 *   argument and do not read the key argument in this mode; calling one
	 *   without a tenant id throws.
	 *
	 * @default 'principal'
	 */
	budget?: 'principal' | 'tenant';

	/**
	 * Hard cap on retained buckets. When the map crosses this size on a
	 * new insert, one entry is evicted to make room. Above 1,000 buckets
	 * a sweep of expired entries runs first, at most once per second; the hard
	 * cap protects against sustained DDoS where every entry is unexpired.
	 *
	 * The victim is the least active entry of a sample, where activity is the
	 * allowance drawn across the current window and the one before it - so a
	 * flood of one-shot identities is evicted in preference to a client that
	 * has been messaging. A key still serving a ban is not a candidate at all
	 * while any unbanned entry is in the sample; when every SAMPLED candidate
	 * is banned, the one dropped is the most recently placed ban OF THAT
	 * SAMPLE. That rule is sample-local, not map-wide: an eviction inspects
	 * `evictionSample` entries, so it can drop a ban while newer bans sit
	 * elsewhere in the map.
	 *
	 * What holds map-wide is the far end of the same rule: the ban placed
	 * longest ago is never the victim, because any other sampled ban outranks
	 * it and any sampled unbanned entry is preferred to it - so identity
	 * churn, which can only add newer bans, cannot clear the OLDEST ban in
	 * the map. That needs an eviction able to see two entries at once -
	 * `evictionSample >= 2` (the default is 16) and a cap above one bucket;
	 * a sample that lands on a single entry takes it, ban and all.
	 *
	 * It is not a promise that a ban always survives. A map saturated with
	 * bans must drop one to admit any new key, and past the oldest one any
	 * ban can be the one that goes - including a chosen one, if the traffic
	 * first fills the map with bans placed BEFORE the ban it wants gone.
	 * Every such drop is reported through `onEvict` with `banned: true`, and
	 * sizing `maxBuckets` above the number of bans you expect in flight is
	 * what actually keeps enforcement intact.
	 *
	 * @default 1_000_000
	 */
	maxBuckets?: number;

	/**
	 * How many entries an eviction inspects before choosing its victim.
	 * Larger samples choose better and cost more; the whole map is inspected
	 * when it holds fewer entries than this.
	 *
	 * @default 16
	 */
	evictionSample?: number;

	/**
	 * Called once per eviction with the name of the bucket that was dropped:
	 * the key itself, or `'\0' + tenantId + '\0' + key` for a tenant-scoped
	 * one (the tenant id alone under `budget: 'tenant'`). A key that starts
	 * with a NUL appears with two more NULs in front, the bucket callers
	 * without a key share as a lone `'\0'`, and a `keyBy: 'connection'`
	 * bucket as `'\0\0conn:<n>'`, so no two buckets ever share a name
	 * whatever the keys are.
	 *
	 * `banned` is true when every sampled candidate was still serving a ban
	 * and enforcement state had to be dropped anyway - the case worth
	 * alerting on, since it means the cap is too small for the number of
	 * bans in flight.
	 *
	 * Called after the triggering call has finished deciding, so a listener
	 * that throws cannot change what that call charged, refused or banned -
	 * it only robs the caller of the return value.
	 *
	 * @example
	 * ```js
	 * createRateLimit({
	 *   points: 10,
	 *   interval: 1000,
	 *   onEvict: ({ banned }) => { if (banned) metrics.bansLost++; }
	 * })
	 * ```
	 *
	 * May be async: nothing waits for it, and a rejection is logged as
	 * `runtime.callback.rejected`.
	 */
	onEvict?: (evicted: { key: string; banned: boolean }) => void;
}

export interface ConsumeResult {
	/** Whether the request was permitted. */
	allowed: boolean;
	/** Tokens remaining in the bucket (0 if banned or exhausted). */
	remaining: number;
	/** Milliseconds until the bucket refills or the ban expires. Up to a second
	 * too long more than two seconds before the end, but outside a ban never
	 * above `interval`. */
	resetMs: number;
}

/**
 * What a `keyBy` function may return. `null` and `undefined` both put the
 * call in the bucket every caller without a key shares.
 */
export type RateLimitKey = string | number | bigint | boolean | null | undefined;

/**
 * The key an admin call addresses. `null` names the bucket every caller
 * without a key shares; `undefined` is refused, since it is usually a missing
 * field. Pass `keyBy(ws) ?? null` to act on a keyBy result.
 */
export type RateLimitAdminKey = string | number | bigint | boolean | null;

export interface RateLimiter {
	/**
	 * Attempt to consume `cost` from this connection's allowance for the current window.
	 * Returns synchronously.
	 *
	 * @example
	 * ```js
	 * const { allowed } = limiter.consume(ws);
	 * if (!allowed) return; // drop message
	 * ```
	 */
	consume(ws: import('../../index.js').PortableWebSocket<any>, cost?: number): ConsumeResult;

	/**
	 * Clear the bucket for a key (optionally scoped to a tenant), allowing fresh requests.
	 *
	 * The key names a bucket exactly as `consume` names a `keyBy` result, so a
	 * `keyBy` result (`keyBy(ws) ?? null`) addresses that connection's bucket: a number is its
	 * string form, and `null` is the bucket every caller without a key shares, so
	 * `reset(null)` resets every caller without a key at once. Outside
	 * `budget: 'tenant'`, where the key is not read, `undefined` (given or
	 * omitted) throws, and so does an object, function or symbol. A tenant id
	 * scopes the call as `consume` scoped the connection: pass the id the
	 * `tenant` resolver or the adapter's attribution gave it, or none (`null`,
	 * `undefined` or an empty string) for an unscoped one; any other id must be
	 * a string without NUL. Under `budget: 'tenant'` the tenant id is required
	 * and names the bucket, and the key is not read.
	 */
	reset(key: RateLimitAdminKey, tenant?: string | null): void;

	/**
	 * Manually ban a key (optionally scoped to a tenant). Uses `duration` in ms, or falls
	 * back to `blockDuration`, or defaults to 60 000 ms when `duration` is omitted or
	 * `undefined` (pass `undefined` before `tenant` to use the default duration for a
	 * tenant-scoped ban).
	 *
	 * When provided, `duration` must be a positive finite number whose expiry stays within
	 * `Number.MAX_SAFE_INTEGER`. Non-numbers (including `null` and strings such as a
	 * misordered tenant id) throw a `TypeError` naming the kind of value received without
	 * echoing the value; `0`, negative numbers, `NaN`, `Infinity`, and durations that
	 * overflow the safe timestamp range throw a `RangeError`. Extra arguments beyond
	 * `(key, duration, tenant)` throw a `TypeError`.
	 *
	 * A ban leaves the window alone: afterwards a running window keeps its points and
	 * refill time, and any other key starts a fresh one.
	 *
	 * Banning a key the limiter has not seen inserts a bucket, so at `maxBuckets` it
	 * evicts another key's bucket to make room. An app that bans ids supplied by the
	 * traffic it is defending against therefore hands the attacker one eviction of
	 * somebody else's rate-limit state per ban.
	 *
	 * The key and tenant id follow the same rules as `reset`, so banning a
	 * connection's `keyBy(ws) ?? null` with the tenant id `consume` used for it bans
	 * exactly the bucket that connection is charged to, keyless ones included -
	 * and `ban(null)` bans every caller without a key at once.
	 */
	ban(key: RateLimitAdminKey, duration?: number, tenant?: string | null): void;

	/** Remove a ban (optionally scoped to a tenant). The window is untouched. Takes `(key, tenant?)`; extra arguments throw a `TypeError`. The key follows the same rules as `reset`. */
	unban(key: RateLimitAdminKey, tenant?: string | null): void;

	/**
	 * Reset all state (buckets, bans) when called with no tenant or `null`, or
	 * only one tenant's buckets when a tenant id is given. An empty string or
	 * any other value throws instead of clearing everything.
	 */
	clear(tenant?: string | null): void;
}

/**
 * Create a fixed-window rate limiter for WebSocket messages. Refills the
 * bucket wholesale when the window elapses, so a client can fire a full
 * bucket at the end of one window and another at the start of the next
 * (up to ~2x `points` inside a small seam); sustained rate is unaffected.
 *
 * @example
 * ```js
 * import { createRateLimit } from 'svelte-adapter-uws/plugins/ratelimit';
 *
 * export const limiter = createRateLimit({
 *   points: 10,
 *   interval: 1000,
 *   blockDuration: 30000
 * });
 * ```
 */
export function createRateLimit<UserData = unknown>(
	options: RateLimitOptions<UserData>
): RateLimiter;
