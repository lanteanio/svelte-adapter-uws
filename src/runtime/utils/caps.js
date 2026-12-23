// - Bounded-by-default capacity caps ---------------------------------------
// Single source of truth for the per-connection and module-level Map / Set
// caps that handler.js, vite.js, and testing.js all enforce. The numbers
// are deliberately generous - far above any healthy single-connection use,
// even at uWS's million-connection scale - so they catch obvious bugs
// (subscribe-in-a-loop, request-without-await, coalesce-key-leak) without
// ever biting real apps. Aggregate memory is bounded separately by
// `upgradeAdmission.maxConnections`; per-conn caps are not the right place
// to defend against a 1M-connection DoS.

/**
 * Max distinct topics one connection may be subscribed to before further
 * subscribes are denied with `RATE_LIMITED`.
 *
 * The one retained-state cap that is not a million, because a landed
 * subscription is not only a Set entry: it is a native uWS topic-tree entry
 * as well, measured at about 700 bytes of resident memory each on the test
 * server, so one admitted connection at a million subscriptions would hold
 * about 700 MB that `upgradeAdmission.maxConnections` cannot see. 65,536 is
 * about 46 MB at worst per connection and sixty-four times a thousand-topic
 * client, which is already far past any healthy single-connection use; a
 * capped client is answered loudly and keeps everything it has.
 */
export const MAX_SUBSCRIPTIONS_PER_CONNECTION = 65_536;

/**
 * Maximum subscriptions any single connection contributes to the worker-wide
 * average used by `grantSizeFor()` to size send-gate lease windows.
 *
 * `MAX_SUBSCRIPTIONS_PER_CONNECTION` (65,536) is intentionally generous for a
 * single heavy client, while the default `subscriberRatio` pressure threshold
 * is 50 and the lease-window knee is 25. Without a per-connection cap on the
 * average, one connection at 65,536 subscriptions on a 100-connection worker
 * drives `totalSubscriptions / connections` to 655+ and collapses every healthy
 * peer's window to 13 permits. Capping each connection's contribution to the
 * worker average at 100 (2x the default `subscriberRatio` threshold, 4x the
 * lease knee) keeps fleet-wide subscriber pressure responsive in O(1) while
 * preventing one outlier from starving peers (the outlier itself is still
 * narrowed against its own subscription count).
 */
export const LEASE_SUB_CONTRIBUTION_CAP = 100;

/** Max in-flight server-initiated `platform.request` calls per connection before further requests reject immediately. */
export const MAX_PENDING_REQUESTS_PER_CONNECTION = 1_000_000;

/**
 * Max subscribe attempts one connection may hold IN AUTHORIZATION at once -
 * wire `subscribe` / `subscribe-batch` frames and `platform.subscribe` calls
 * parked in their (possibly async) hook await - before further attempts are
 * denied with `RATE_LIMITED`. Deliberately much smaller than the landed
 * subscription cap above: a landed subscription is one Set entry, while every
 * pending attempt is a live hook invocation (typically a DB or session-store
 * query) plus a pending-map entry, so an unbounded count turns one hostile
 * connection into unbounded concurrent application work. The landed cap
 * cannot see any of it - a denied or slow attempt never lands. 4096 keeps
 * sixteen full 256-topic batch frames in flight at once, far above a healthy
 * reconnect resubscribe, and a capped client is answered loudly and can
 * simply retry once its in-flight attempts settle.
 */
export const MAX_PENDING_SUBSCRIBES_PER_CONNECTION = 4096;

/**
 * Max concurrent in-flight `resume` hook invocations one connection may hold
 * at once before further `resume` frames close the connection with `1013`
 * (`Too many concurrent resumes`). Each `resume` frame invokes the app's
 * async `resume` hook (typically replay-store reads), so without a bound one
 * connection flooding `resume` frames against a slow replay store can pile up
 * unbounded concurrent application work. 256 is far above any healthy
 * reconnect flow while bounding worst-case per-connection concurrency.
 */
export const MAX_PENDING_RESUMES_PER_CONNECTION = 256;

/**
 * Max distinct keys in the per-connection sendCoalesced buffer. A new key past
 * it drops the entry that was queued first, never the new value, and the client
 * is told that it lost something. The queue holds about 180 bytes for a key
 * beside the application's own value. The size of the values has no bound: they
 * are held by reference, often one object for many connections, and measuring
 * them would mean serializing each call that only replaces a waiting value.
 */
export const MAX_COALESCED_KEYS_PER_CONNECTION = 131_072;

/**
 * Consecutive times a sendCoalesced value may be replaced, from inside its own
 * serialization, by a newer value for the same key before that key is dropped
 * and reported. A toJSON that queues its own key again on every call would
 * otherwise be serialized forever without a frame ever going out.
 */
export const MAX_COALESCED_SELF_REPLACEMENTS = 8;

/**
 * Distinct topics in the server-side seq registry that triggers a single
 * structured warning. The registry cannot be evicted (the resume protocol
 * depends on each topic's monotonic counter persisting), so the limit is
 * warn-only - a high-cardinality publisher gets surfaced via console.warn
 * before it can OOM the worker, but publish() never throws on cap.
 */
export const TOPIC_SEQS_WARN_THRESHOLD = 1_000_000;

/** Max entries in the runaway-publisher warn-throttle dedup. FIFO-evicted - dropping oldest just resets the warn cooldown for that topic. */
export const PUBLISH_WARN_DEDUP_MAX = 1_000_000;

/**
 * Max ingress bindings (client->server `0x03` id -> destination, see
 * handler/ingress.js) one connection may hold before further `ingress-bind`
 * frames get no ack and the client keeps those destinations on its JSON
 * fallback. Deliberately much smaller than the siblings above: a binding is
 * pure per-connection retained state, and the stock client binds exactly one
 * id per binary command channel (the smooth command channel), so 32 is
 * already generous headroom - while an unbounded map let a client pin one
 * retained entry per control frame for the connection's whole lifetime.
 */
export const MAX_INGRESS_BINDINGS_PER_CONNECTION = 32;

/**
 * Max serialized (JSON) size of an ingress binding's retained `target` before
 * the bind is refused (no ack, JSON fallback). The smooth command target is
 * `{ path, room }` - a volatile-RPC path string plus room args, tens of bytes
 * in practice - so 1 KiB is generous while stopping multi-KB attacker blobs
 * from being pinned for the connection's lifetime. Kinds whose route never
 * reads the target retain nothing at all (see handler/ingress.js), so the
 * bound only applies to kinds that actually use it.
 */
export const MAX_INGRESS_TARGET_BYTES = 1024;
