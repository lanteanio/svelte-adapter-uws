import type { Adapter } from '@sveltejs/kit';
import type { WebSocket } from 'uWebSockets.js';
import type { TraceContext, TraceOperationOptions, TraceSpan } from './observability.js';
// The upgrade-response helper lives on its own subpath ('svelte-adapter-uws/upgrade-response')
// so runtime code can import it without pulling in this build-time module. Its type is imported
// here only for the internal ReturnType<> reference in WebSocketHandler below; it is NOT re-exported.
import type { upgradeResponse } from './upgrade-response.js';
import type { Attribution } from './connection.js';
export type { WebSocket } from 'uWebSockets.js';

/**
 * The connection methods every adapter of the family has. Annotate shared hook
 * code with it to keep to them, or with `WebSocket` for all of uWebSockets.js.
 * See [Socket methods on every adapter](../docs/platform-contract.md#socket-methods-on-every-adapter).
 */
export type PortableWebSocket<UserData> = Pick<WebSocket<UserData>,
	| 'cork' | 'getUserData' | 'send' | 'publish' | 'subscribe' | 'unsubscribe'
	| 'isSubscribed' | 'getBufferedAmount' | 'end' | 'close'>;

/**
 * ## Environment variables (runtime)
 *
 * See [Environment variables](../docs/environment.md#environment-variables) in the
 * runtime guide for environment settings, defaults and `envPrefix` behavior.
 *
 * ### Multi-core clustering
 *
 * ```sh
 * CLUSTER_WORKERS=auto node build    # one worker per CPU core
 * CLUSTER_WORKERS=4 node build       # fixed 4 workers
 * ```
 *
 * Two clustering modes are available:
 *
 * - **`reuseport`** (Linux default) - each worker binds to the same port via `SO_REUSEPORT`.
 *   The kernel distributes incoming connections across workers. No single-threaded acceptor
 *   bottleneck, no single point of failure. One worker crashing does not affect others.
 *
 * - **`acceptor`** (macOS/Windows default) - a primary thread accepts all connections and
 *   distributes them to workers via uWS child app descriptors. Works on all platforms.
 *
 * The mode is auto-detected from the platform. Override with `CLUSTER_MODE=acceptor` or
 * `CLUSTER_MODE=reuseport` (reuseport requires Linux). Workers auto-restart on crash.
 *
 * **WebSocket + clustering:** `publish()` is automatically relayed across all workers.
 * `sendTo()`, `connections`, and `subscribers()` operate on the local worker only.
 *
 * ### Native TLS (no proxy needed)
 *
 * ```sh
 * SSL_CERT=/path/to/cert.pem SSL_KEY=/path/to/key.pem node build
 * ```
 *
 * This uses uWebSockets.js `SSLApp` - HTTPS and WSS with zero proxy overhead.
 *
 * A renewed cert on disk (certbot / cert-manager) is picked up automatically: the
 * server watches the cert directory, compares the status of both files once a
 * minute and swaps the SNI server name in place, so a fresh cert is served
 * without dropping the listen socket or live connections.
 * Set `SSL_WATCH=0` to opt out. A non-SNI / unmatched-SNI client keeps the boot
 * cert until a restart (the SSLApp default context is static). In clustered modes
 * the primary watches the cert directory and broadcasts the reload to every
 * worker, so a renewed cert is picked up live there too - no restart needed.
 */

/** A path-specific cache policy for static build output. */
export interface StaticCacheControlRule {
	/**
	 * Asset path relative to SvelteKit's configured base. A trailing slash
	 * matches that directory tree; otherwise the path matches one exact file.
	 * @example '/fonts/'
	 * @example '/logo.v2.svg'
	 */
	pattern: string;

	/** A complete Cache-Control field value. */
	cacheControl: string;
}

/**
 * A native HTTP transport body budget, selected before request bytes are buffered.
 * Rules match the path the client requested, before any SvelteKit `reroute` hook.
 */
export interface BodyLimitRule {
	/** Decoded absolute pathname including SvelteKit's base. No query, fragment or dot segments. */
	path: string;
	/** Match this path and descendants at a segment boundary. Exact match by default. */
	prefix?: boolean;
	/**
	 * Uppercase HTTP methods, compared with the request method in upper case. Omit
	 * to match every method. A fallback handler can receive any method, so list every
	 * method that should share the budget. GET and HEAD bodies are never read, so no
	 * rule applies to them and neither may be listed.
	 */
	methods?: string[];
	/** Maximum received bytes, including multipart framing. A nonnegative safe integer. */
	bytes: number;
}

/** One event about to go out to a topic's subscribers on this worker, as `observeDelivery` sees it. */
export interface LocalDelivery {
	topic: string;
	event: string;
	/** The published value. In a batch, and from another worker, parsed from its JSON form. */
	data: unknown;
	/** Connections on this worker that are to get the event, without a socket `excludeWs` leaves out. */
	recipients: number;
}

/**
 * Decides about one event on this worker, synchronously. `false` refuses it,
 * nothing or `true` lets it go out. A function also lets it go out and is then
 * called exactly once, before the publishing call returns: with `true` when the
 * transport or an `authorizeDelivery` queue took the event for at least one
 * connection, else with `false`. After a plain `publish` that means only that the
 * topic had a subscriber. The function may be async, a rejection is reported.
 */
export type DeliveryObserver = (delivery: LocalDelivery) => boolean | void | ((accepted: boolean) => void | Promise<void>);

/**
 * One logical message of an outbound frame, as `authorizeDelivery` sees it.
 * A batch frame is checked once per event. The object is frozen (its `data`
 * is not). A text frame an adapter call sends to several sockets is parsed
 * once and the same object is shown for every recipient; a binary frame's
 * descriptor is built per recipient. Branch on `kind` first.
 */
export interface DeliveryAuthorizationContext {
	/**
	 * Application topic. A replay-channel frame (`__replay:<topic>`, such as
	 * the replay plugin's `msg` and `end`, whose data may carry
	 * `truncated: true`) is shown under the topic it replays, with kind
	 * `replay`. A server request has kind `request`. A `platform.requestTopic`
	 * delivery carries the addressed topic. Direct `platform.request`
	 * deliveries have a null topic.
	 */
	topic: string | null;
	/** Event name, or null for a binary frame or an envelope that names none. */
	event: string | null;
	/** Parsed payload; undefined for a binary frame, whose topic is still named. */
	data: unknown;
	binary: boolean;
	/** `message` for publishes and sends, `replay` for replay-channel frames, `request` for server requests. */
	kind: 'message' | 'replay' | 'request';
}

/** Bounds for delivery authorization in each worker. */
export interface DeliveryAuthorizationOptions {
	/**
	 * Bytes a socket may hold while decisions are pending or the transport is
	 * backpressured, counted with the transport's own unflushed bytes. The
	 * bound charges a held application text frame twice its encoded size (it
	 * keeps its parse) and a held control or binary frame once, each plus a
	 * fixed 128-byte entry; `bufferedAmount` reports the payload bytes held.
	 * A frame offered once what is already held plus the unflushed transport
	 * bytes exceed the bound is dropped (send status 2) and, in the production
	 * runtime, counted in `platform.pressure.droppedFrames`; with
	 * closeOnBackpressureLimit the connection is closed instead, once the
	 * adapter call in progress finished. A frame is never refused for its own
	 * size: one offered to an empty transport with nothing held is admitted.
	 * Default: websocket.maxBackpressure (1 MiB).
	 */
	maxPendingBytes?: number;
	/**
	 * Longest a pending decision may take, in milliseconds, and how long an
	 * adapter-initiated close, shutdown included, waits for held frames. At
	 * most 2147483647. Default: 5000.
	 */
	timeoutMs?: number;
}

/**
 * Options for the adapter factory. An unrecognized KEY (top-level or under
 * `websocket`) warns at build time with a closest-match suggestion and is
 * ignored, so a config carrying a newer version's key still builds; a
 * recognized key with a VALUE the option cannot honor fails the build with an
 * error naming what the option accepts.
 */
export interface AdapterOptions {
	/**
	 * Dedicated output directory, relative to the working directory or absolute.
	 * The build removes its previous contents. Never target a project root or its parents.
	 * @default 'build'
	 */
	out?: string;

	/**
	 * Precompress static assets with gzip and brotli.
	 * @default true
	 */
	precompress?: boolean | null | '' | 0;

	/**
	 * Prefix for environment variables. The Vite plugin also uses this prefix
	 * for its ORIGIN pin; with a prefix set, bare ORIGIN is ignored.
	 * @default ''
	 */
	envPrefix?: string;

	/**
	 * Liveness probe path. Reports `200` whenever the process is up, including
	 * during a graceful drain - so a liveness probe never restarts a draining
	 * instance mid-shutdown. Answers GET and HEAD (uptime monitors and HAProxy
	 * `option httpchk` probe with HEAD or GET; configure HAProxy checks to send
	 * HTTP/1.1 with a `Host` header since uWebSockets.js 20.72 refuses HTTP/1.0
	 * with `400`). Set to `false` to disable.
	 * @default '/healthz'
	 */
	healthCheckPath?: string | false;

	/**
	 * Readiness probe path, distinct from the `healthCheckPath` liveness probe.
	 * Reports `200` with the body `ready` only while this instance can take new
	 * traffic, and `503` otherwise, so a fronting load balancer stops routing
	 * NEW traffic while in-flight requests finish. The `503` body names WHICH
	 * not-ready state it is: `starting` (the socket is bound but the app's `init`
	 * hook has not committed yet), `draining` (graceful shutdown has begun) or
	 * `closed` (the listen socket is gone) - during a rolling deploy that is the
	 * difference between an instance still booting and one going away. Keep it
	 * separate from `healthCheckPath` (a readiness `503` must not trip a liveness
	 * probe into a restart). Must differ from `healthCheckPath`. Answers GET and
	 * HEAD with the same status (send HTTP/1.1 with a `Host` header from HAProxy
	 * `option httpchk`). Set to `false` to disable.
	 * @default '/readyz'
	 */
	readinessCheckPath?: string | false;

	/**
	 * Readiness-gated boot warmup. During the `starting` window - after the
	 * `init` hook, before the readiness probe reports ready - the configured
	 * paths are rendered once through the real SSR engine, so the render path
	 * is warm before a load balancer routes the first real client in. A cold
	 * SSR render costs roughly twenty times a warm one (measured ~20ms versus
	 * ~1ms), and that penalty otherwise lands on the first request after every
	 * deploy or scale-up. A warmup render runs the app's server hooks like any
	 * request; `event.platform.isWarmupRequest(event.request)` lets a
	 * `hooks.server.js` handle recognize it and skip per-visit side effects.
	 *
	 * `true` warms `/`; `false` disables warmup; `{ paths }` names the absolute
	 * routes to warm. A path configured here is declared surface both family
	 * adapters carry.
	 * @default true
	 */
	warmup?: boolean | { paths: string[] };

	/**
	 * Response headers added to every static and prerendered asset
	 * (`/llms.txt`, `favicon.ico`, `robots.txt`, `.well-known/*`, prerendered
	 * pages, hashed JS/CSS). These responses are served from an in-memory fast
	 * path that returns BEFORE SSR, so security headers set in
	 * `hooks.server.js` `handle` - which only runs on the SSR path - never reach
	 * them. Use this to put CSP, HSTS, X-Frame-Options, Referrer-Policy,
	 * Permissions-Policy (and any custom `x-*` header) on static responses.
	 *
	 * Pass a plain object of string values (not a `Map`, `Headers` or array).
	 * Keys are case-insensitive, and are held to the RFC 9110 token grammar;
	 * values may not carry a control character. A name or value that could end
	 * a header field on the wire - and so inject headers, or a whole second
	 * response - fails the BUILD rather than being quietly rewritten at request
	 * time, so what you configure here is what is served or nothing is.
	 *
	 * The handler's own transfer / caching / range
	 * headers cannot be overridden (`content-type`, `content-encoding`,
	 * `content-range`, `content-length`, `transfer-encoding`, `date`, `etag`,
	 * `last-modified`, `cache-control`, `vary`, `accept-ranges`); supplying one logs a
	 * build warning and is ignored. Use `staticCacheControl` for path-specific
	 * cache policies. Merged once at build/index time, so there is zero
	 * per-request cost.
	 *
	 * @example
	 * ```js
	 * adapter({
	 *   staticHeaders: {
	 *     'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
	 *     'x-frame-options': 'DENY',
	 *     'referrer-policy': 'strict-origin-when-cross-origin'
	 *   }
	 * })
	 * ```
	 */
	staticHeaders?: Record<string, string>;

	/**
	 * Path-specific Cache-Control policies for versioned custom assets. Rules
	 * match build-output paths relative to SvelteKit's configured base. A
	 * pattern ending in `/` selects that directory tree; another pattern
	 * selects one exact file. When rules overlap, the most specific pattern
	 * wins. SvelteKit's built-in `/_app/immutable/` policy always takes
	 * precedence.
	 *
	 * Files outside these rules keep `Cache-Control: no-cache` and their ETag.
	 * Configured files also retain their representation-specific ETag and byte
	 * range support. Use immutable caching only when the filename changes with
	 * the content.
	 *
	 * @example
	 * ```js
	 * adapter({
	 *   staticCacheControl: [
	 *     {
	 *       pattern: '/fonts/',
	 *       cacheControl: 'public, max-age=31536000, immutable'
	 *     },
	 *     {
	 *       pattern: '/pictures/',
	 *       cacheControl: 'public, max-age=86400'
	 *     }
	 *   ]
	 * })
	 * ```
	 */
	staticCacheControl?: StaticCacheControlRule[];

	/**
	 * Send Last-Modified for mutable static and prerendered files with a
	 * representable file time. By default only entity tags are used and
	 * date preconditions are ignored.
	 * @default false
	 */
	staticLastModified?: boolean;

	/**
	 * Serve dotfiles from the static/prerendered output. Off by default: a
	 * path with a dot segment (`.env`, `a/.hidden/b`) is left out of the
	 * static index and responds 404, as `adapter-node`'s dotfile default
	 * also refuses them - the files that land in `static/` by accident are
	 * exactly the sensitive ones (a stray `.env`, `.htpasswd`, editor
	 * backups, an unpacked `.git`).
	 *
	 * A top-level `.well-known/` keeps serving its own non-dot files (RFC 8615
	 * discovery: `security.txt`, ACME HTTP-01 challenges). The carve-out
	 * exempts that first path segment, not the tree beneath it, so
	 * `x/.well-known/y` is not an escape hatch and a dotfile inside
	 * `.well-known/` is still refused. Both shapes are stricter than
	 * `adapter-node`, whose static server keeps any path under `.well-known/`.
	 *
	 * Dev and preview do not match this rule and are not evidence about it:
	 * `vite dev` serves `static/` through `sirv` with no dotfile filter at all,
	 * and preview's filter keeps everything under `.well-known/`. Verify
	 * against the production build.
	 *
	 * The exclusion is decided once when assets are indexed, so it has no
	 * per-request cost and no request can reach an excluded file through
	 * encoding tricks - the index simply has no entry. The build warns when
	 * it writes a dot path that serving will refuse, naming each offender
	 * once.
	 * Set `true` to index and serve every dotfile.
	 *
	 * @default false
	 */
	staticDotfiles?: boolean;

	/**
	 * Narrow the native HTTP body ceiling per route, before buffering or parsing.
	 * Every matching rule applies: the effective budget is the minimum of the
	 * rules and BODY_SIZE_LIMIT. Declared and chunked bodies share this budget;
	 * a body over it is answered 413 once the rest has been read and discarded,
	 * keeping the connection, up to 8 MiB past the budget; past that the 413
	 * closes the connection, and a response already under way is cut short.
	 * A GET or HEAD body is never read or budgeted.
	 * Paths include SvelteKit's base; queries are ignored and trailing slashes
	 * are equivalent. Prefix matching respects segment boundaries.
	 *
	 * These build-time rules apply to the generated native server. Vite dev
	 * and preview own their transports and do not enforce this option.
	 * Omit to retain only the process-wide ceiling.
	 */
	bodyLimits?: BodyLimitRule[];

	/**
	 * Module path to an optional vendor-neutral tracing provider. The module's
	 * default or named tracing export implements startSpan(name, options)
	 * using the types from svelte-adapter-uws/observability. The adapter
	 * extracts validated W3C traceparent / tracestate headers, keeps the
	 * resulting context active across async native work, and exposes it through
	 * platform.trace and platform.traceContext.
	 *
	 * The provider may return an OpenTelemetry Span directly: its
	 * spanContext(), recordException(), and end() methods are recognized. When
	 * omitted, tracing is a no-op and the native hot path does not allocate
	 * spans.
	 *
	 * @example './src/lib/server/tracing.js'
	 */
	tracing?: string;
	/**
	 * Accept incoming W3C trace context from all peers (default), only
	 * through a proxy listed in TRUSTED_PROXIES, or never. This affects
	 * native HTTP and WebSocket ingress when tracing is enabled.
	 */
	trustTraceparent?: 'always' | 'proxy' | 'never';

	/**
	 * Enable WebSocket support.
	 *
	 * - `true` - enable with built-in pub/sub handler (**no auth, no per-topic
	 *   authorization** - any connected client can subscribe to any topic.
	 *   Use a custom handler with `upgrade` for auth gating)
	 * - `WebSocketOptions` - enable with custom config and/or auth handler
	 *
	 * @example
	 * ```js
	 * // Simplest - just turn it on:
	 * adapter({ websocket: true })
	 *
	 * // With auth:
	 * adapter({
	 *   websocket: {
	 *     handler: './src/lib/server/websocket.js'
	 *   }
	 * })
	 * ```
	 */
	websocket?: boolean | WebSocketOptions | null | '' | 0;
}

export interface MessageAdmissionOptions {
	/** Maximum application-work frames accepted per connection in `rateWindowMs`. `0` disables. */
	perConnectionRate?: number;
	/** Maximum application-work frames accepted across this worker in `rateWindowMs`. `0` disables. */
	globalRate?: number;
	/**
	 * Maximum application-work payload bytes accepted per connection in
	 * `rateWindowMs`, charged by each incoming frame's byte length. `0`
	 * disables. Refusals use the same `rate_limit` reason and scopes as the
	 * per-frame rates. A single frame larger than the whole window's byte
	 * allowance can never afford its own cost and is refused every time, so
	 * size the allowance against `maxPayloadLength` deliberately.
	 */
	perConnectionBytesRate?: number;
	/**
	 * Maximum application-work payload bytes accepted across this worker in
	 * `rateWindowMs`, charged by each incoming frame's byte length. `0`
	 * disables. Same refusal semantics as `perConnectionBytesRate`.
	 */
	globalBytesRate?: number;
	/** Token-bucket refill window in milliseconds. @default 1000 */
	rateWindowMs?: number;
	/** Maximum concurrently-running application frames per connection. `0` disables. */
	perConnectionConcurrent?: number;
	/** Maximum concurrently-running application frames across this worker. `0` disables. */
	globalConcurrent?: number;
	/**
	 * Maximum messages waiting for a concurrency permit across this worker.
	 * `0` sheds immediately. Queued native payloads are copied before the
	 * uWebSockets.js callback returns; the bound therefore also bounds retained
	 * ingress memory by `maxQueue * maxPayloadLength`.
	 * @default 0
	 */
	maxQueue?: number;
}

/**
 * One scope's publish-egress ceilings, each per rotation window
 * (`EgressOptions.windowMs`). Every ceiling must be a non-negative safe
 * integer; `0` (or omitted) disables that ceiling deliberately, and a value
 * of any other shape refuses the build on every intake surface.
 *
 * Size a ceiling above the largest single publish it must admit. A batch frame
 * is admitted whole or refused whole (`platform.batch()` is a loop over
 * independent publishes, not one frame), and a publish heavier than the entire
 * window allowance (a 10-entry batch under `messages: 5`, or a topic whose
 * subscriber count exceeds `deliveries`) can never fit a window: it is
 * refused on every attempt, reported through the refusal counter and the
 * throttled operational event rather than silently.
 *
 * Ceilings are held per key in a ledger bounded per scope - 4096 keys unless
 * `EgressOptions.maxKeys` sizes it. Keys approaching the bound reclaim windows that have
 * already lapsed, a little at a time, so that the lapsed ones are gone before
 * the ledger is full; a ceiling is given up only when it is full anyway and
 * nothing in it has lapsed. So the bound is on the keys LIVE at once rather
 * than on every key the worker has published to, and a population that fits
 * inside the bound keeps every ceiling however close to the bound it sits.
 * Below it the ceilings apply to every key.
 *
 * Above it - more distinct topics (or tenants) live inside one window than the
 * bound - the ledger evicts, and an evicted key stops being held to its ceiling
 * for the rest of its window. The victim is the key that has spent least of its
 * allowance among a bounded sample (`EgressOptions.evictionSample`) rather than
 * the least-spent key overall, so a group of keys that became busy together can
 * lose some of its members even while quieter keys survive elsewhere. Every
 * eviction that costs enforcement increments
 * `egress_window_evicted_total{scope}`; sustained churn there means live key
 * cardinality has outgrown the ledger, and `maxKeys` is the lever sized for it.
 * A `tenant` ceiling stays the durable one for a high-cardinality topic space:
 * tenant ids have to outnumber the ledger before the tenant scope can be
 * affected at all.
 */
export interface EgressCeilings {
	/** Maximum logical publishes per window. `0` disables. */
	messages?: number;
	/**
	 * Maximum charged wire bytes per window (serialized frame bytes summed
	 * over recipients, pre-compression). `0` disables. This ceiling refuses
	 * once the window's charge has REACHED it - the publish that crosses it
	 * is delivered and the next is refused - because a publish's byte weight
	 * exists only after serialization, which must not precede admission.
	 */
	bytes?: number;
	/**
	 * Maximum deliveries per window (local recipients times messages, an
	 * excluded socket deducted). `0` disables. Refuses the publish that
	 * would cross it.
	 */
	deliveries?: number;
}

/**
 * The `websocket.egress` section: publish-egress accounting ceilings per
 * worker. See the `egress` option on {@link WebSocketOptions} for the charge
 * law, the refusal shape, and the tenant attribution contract.
 */
export interface EgressOptions {
	/**
	 * Accounting window in milliseconds. Rotated lazily per scope key - no
	 * timer. Must be a number `>= 100` (and below the 32-bit timer ceiling,
	 * the shared bound every interval option takes).
	 * @default 1000
	 */
	windowMs?: number;
	/**
	 * Keys each scope's usage ledger may hold at once (one ledger per scope
	 * per worker, plus the tenant-resolution memo). Must be a safe integer
	 * between `1024` and `2^24` (the largest bound a V8 Map can actually
	 * hold); the ledger rounds it UP to the next power of two, because V8
	 * sizes a Map's backing table to a power of two anyway - the rounded
	 * bound holds no fewer keys in the same memory the
	 * requested value would have taken. Memory is paid only for keys actually
	 * seated (~56 bytes per entry at steady churn), so an oversized cap on a
	 * small population costs nothing; size it to the keys LIVE inside one
	 * window when `egress_window_evicted_total{scope}` shows sustained churn.
	 * There is no disable value: an unbounded ledger would turn topic
	 * cardinality into unbounded memory.
	 * @default 4096
	 */
	maxKeys?: number;
	/**
	 * Entries an at-cap eviction inspects before taking the least-active one
	 * it saw (an expired window wins outright and ends the sample). Must be a
	 * safe integer `>= 1`. A deployment that raises `maxKeys` by an order of
	 * magnitude may widen it to match; the walk stays bounded at any width,
	 * because a pass wraps the ledger at most once per eviction.
	 * @default 8
	 */
	evictionSample?: number;
	/** Ceilings applied per topic, to attributed and unattributed publishes alike. */
	topic?: EgressCeilings;
	/**
	 * Ceilings applied per tenant, keyed by the tenant a publish is charged
	 * to (the game lane sender's `attribution` tenant id, or the handler
	 * module's `egressTenantOf(topic)` result). Unattributed publishes are
	 * not bounded here - they fall under `topic` only.
	 */
	tenant?: EgressCeilings;
}

export type { ExternalBusEgressOptions } from './egress.d.ts';

/**
 * Commit outcome reported to `options.onCommit` on `publish()` and `publishWire()`.
 * No `onCommit` is waited for. An async one that rejects is logged as
 * `runtime.callback.rejected`; a synchronous throw reaches the caller.
 */
export interface PublishCommit {
	/** Whether the native cross-worker relay actually admitted this frame. */
	relayed: boolean;
	/** The sequence number stamped onto this publish, or `null` when unstamped. */
	seq: number | null;
	/**
	 * The JSON text of the data as it was published, for a bus that sends it on
	 * without serializing it again. Read it inside the callback. A `publishWire`
	 * that needed no JSON makes it on the first read, and throws when the data has
	 * no JSON form.
	 */
	readonly json: string;
}

/** Commit outcome reported to call-level `options.onCommit` on `batch()` and `publishBatched()`. */
export interface BatchPublishCommit {
	/** Zero-based index of the committed entry (for `publishBatched`, after `coalesceKey` dedup). */
	index: number;
	topic: string;
	event: string;
	data: unknown;
	/** Whether the native cross-worker relay actually admitted this entry. */
	relayed: boolean;
	/** The sequence number stamped onto this entry, or `null` when unstamped. */
	seq: number | null;
}

/** Commit outcome reported to `options.onCommit` on `relayCoalesced()`. */
export interface RelayCoalescedCommit {
	/** Whether the native cross-worker relay actually admitted this coalesced frame. */
	relayed: boolean;
}

export type MessageOverloadReason = 'rate_limit' | 'concurrency_limit' | 'queue_full';

/** Server response for an application message shed by `messageAdmission`. */
export interface MessageOverloadedFrame {
	type: 'message-overloaded';
	reason: MessageOverloadReason;
	scope: 'connection' | 'global';
	/** Present only for a rate-limit response. */
	retryAfterMs?: number;
}

export interface WebSocketOptions {
	/**
	 * Path to a JS module that exports WebSocket handler functions
	 * (`upgrade`, `open`, `message`, `close`).
	 *
	 * **Optional.** The adapter auto-discovers `src/hooks.ws.js` (or `.ts`, `.mjs`)
	 * if it exists - no config needed. If neither a handler path nor a hooks file
	 * is found, a built-in handler is used that accepts all connections and handles
	 * subscribe/unsubscribe messages from the client store.
	 *
	 * Only specify this if your handler lives at a non-standard path. Naming it
	 * here is enough - the dev plugin reads this value too, so the module the
	 * dev server runs is the module the build bundles. Naming a *different*
	 * module on the plugin (`uws({ handler })`) is a configuration error and
	 * fails the build, rather than letting one of the two win silently.
	 *
	 * A path written with a SvelteKit alias (`$lib/...` on SvelteKit 2, or a
	 * `kit.alias` entry) resolves as SvelteKit resolves that alias for imports.
	 *
	 * @example './src/lib/server/websocket.js'
	 */
	handler?: string;

	/**
	 * URL path to serve WebSocket connections on.
	 * @default '/ws'
	 */
	path?: string;

	/**
	 * URL path for the `authenticate` preflight endpoint.
	 *
	 * The adapter auto-mounts a `POST` endpoint here when your `hooks.ws` file
	 * exports an `authenticate` function. The client store hits it before
	 * opening a WebSocket when `connect({ auth: true })` is used.
	 *
	 * Must differ from `path`. Change this only if the default collides with
	 * your routing or if Cloudflare Access requires a non-`__`-prefixed path.
	 *
	 * @default '/__ws/auth'
	 */
	authPath?: string;

	/**
	 * Open the WebSocket while the browser reads the HTML, when the page asked
	 * for the connection during server rendering. Set `false` when the client
	 * connects with options the server cannot see, for example a `url` set in
	 * `src/hooks.client.js`: it would close the early socket unused.
	 *
	 * Off by itself when the handler exports `authenticate` or
	 * `upgradeAdmission.firstMessageTimeoutMs` is set.
	 *
	 * @default true
	 */
	earlyConnection?: boolean;

	/**
	 * Prefix for the reserved admin / observability route. When your WebSocket
	 * handler exports an `admin(request)` function (svelte-realtime's auth-gated
	 * introspection handler is the canonical one), the adapter auto-mounts it at
	 * `<adminPath>/*`, registered before the SSR catch-all so it never hits page
	 * routing. The handler is mount-prefix agnostic, so relocating it is a
	 * one-place change here.
	 *
	 * Set `false` to disable the auto-mount entirely - for apps that mount the
	 * `admin` handler themselves (e.g. a SvelteKit `+server.js` route with their
	 * own middleware) and do not want a second, adapter-owned mount point. No
	 * effect unless the handler exports `admin`.
	 *
	 * Must be an absolute path (starting with `/`) that differs from `path` and
	 * `authPath`.
	 * @default '/__realtime'
	 */
	adminPath?: string | false;

	/**
	 * Silence the boot warning that the auto-mounted admin route carries no
	 * adapter-level authentication.
	 *
	 * The adapter mounts `admin` without gating it - whether requests are
	 * authenticated is entirely up to the handler, and the adapter cannot
	 * inspect that - so it warns once at startup. Set this to `true` after
	 * confirming the handler validates a session cookie, bearer token or
	 * equivalent, so the line stops appearing in logs an operator has already
	 * acted on. It changes nothing about routing or authorization.
	 *
	 * @default false
	 */
	adminAuthAcknowledged?: boolean;

	/**
	 * Max message size in bytes. Connections sending larger messages are closed.
	 * Default 1 MB is balanced for typical app payloads in a single frame; uWS
	 * itself defaults to 16 KB. Lower this for stricter caps (e.g. `16 * 1024`
	 * for the uWS-matching 16 KB) when payload-size discipline matters.
	 * @default 1048576 (1 MB)
	 */
	maxPayloadLength?: number;

	/**
	 * Ceiling on the per-topic sequence registries a worker retains (the
	 * publish counters and the highest-observed map). At the cap, inserting a
	 * new topic evicts the oldest entry that has no live subscribers and no
	 * open resume buffer, and both registries forget it together.
	 *
	 * Eviction cannot corrupt a resuming client, because a forgotten counter
	 * is never REUSED: the evicted value is carried in a bounded floor map,
	 * and when that map fills, every floor in it collapses into one
	 * high-water number, so a re-published topic always resumes above what
	 * any forgotten topic reached. A counter may skip numbers; it never
	 * repeats one. No epoch changes and no client is asked to rehydrate.
	 *
	 * When every eviction candidate is protected, the insert is admitted over
	 * the cap and the cardinality warning fires instead. That protection is
	 * best-effort - an exact-topic subscriber count does not see a wildcard
	 * subscription - and correctness does not depend on it.
	 *
	 * In a cluster, eviction additionally takes only topics the cross-worker
	 * state reporter has judged quiet, so a sibling that still holds a busy
	 * topic cannot read the difference as active divergence. A topic is
	 * unevictable until judged, so the effective clustered ceiling is
	 * `maxTopicSeqEntries + newTopicsPerSecond * 2 * stateHashIntervalMs/1000`
	 * - two reporter intervals of arrivals. Size the option with that second
	 * term in mind rather than from the cap alone. A registry that rises
	 * above the cap holds that level rather than draining back to it:
	 * eviction stops further growth, it does not compact.
	 *
	 * Set `0` to disable the bound entirely (the pre-existing unbounded
	 * behavior). Topics published with `seq: false` never enter these
	 * registries. The carried floor covers the counter this worker issues; a
	 * topic whose sequence comes from an external authority (a numeric `seq`)
	 * is that authority's to keep continuous, and its numbers are
	 * deliberately not folded into this worker's counters.
	 *
	 * Applies to the production runtime and `createTestServer`. `vite dev`
	 * stamps per-topic sequences only on the `game` lane, so its registry is
	 * bounded by the rooms in one dev session and needs no ceiling.
	 * @default 1000000 (the cardinality warning threshold)
	 */
	maxTopicSeqEntries?: number;

	/**
	 * Seconds of inactivity before the connection is closed. Accepts whole seconds
	 * from 8 through 960 inclusive, or `0`.
	 * Set to `0` to disable the idle timeout and uWS's automatic ping. A peer
	 * that disappears silently is then never reaped and keeps its connection
	 * slot until the socket is closed by some other means.
	 * @default 120
	 */
	idleTimeout?: number;

	/**
	 * Max bytes of backpressure per connection before messages are dropped.
	 * The browser client learns which topics it has to load again.
	 * Use an integer from 1 to 2147483647 bytes.
	 * The uWebSockets.js default is 64 KB; this adapter defaults to 1 MB to
	 * accommodate pub/sub broadcast spikes. Lower this if you expect many
	 * concurrent connections with slow consumers.
	 * @default 1048576 (1 MB)
	 */
	maxBackpressure?: number;

	/**
	 * When `true`, uWS closes a connection that stays pinned over
	 * `maxBackpressure` instead of perpetually shedding its frames. This is the
	 * bounded-recovery knob for a chronically slow consumer that would otherwise
	 * wedge a worker's outbound queue: the default shed-and-continue behavior
	 * keeps the connection alive and silently drops frames past the cap, which is
	 * correct for a transient spike but lets a permanently-slow client tie up
	 * buffer memory indefinitely. Opt in to drop such a client instead.
	 *
	 * Watch `platform.pressure.maxBufferedBytes` /
	 * `platform.pressure.backpressuredConnections` (or the `ws_backpressure_*`
	 * metrics gauges) to decide whether your workload needs it.
	 *
	 * @default false (shed-and-continue; zero-config behavior unchanged)
	 */
	closeOnBackpressureLimit?: boolean;

	/**
	 * Maximum milliseconds a backpressured socket may wait for `drain` before a
	 * deferred `ws.end(code, reason)` escalates to a forceful `ws.close()`.
	 *
	 * uWebSockets.js drops a close frame when `ws.getBufferedAmount()` is at or
	 * near `maxBackpressure`, sending only a TCP FIN so the client sees `1006`
	 * instead of the server's close code (`4429`, `4403`, `1013`, `1008`, etc.).
	 * When a socket is backed up near `maxBackpressure`, the adapter immediately
	 * marks it closing (blocking further outbound frames, native topic fan-out,
	 * and inbound messages), waits for `drain` to clear headroom so the exact
	 * close frame is delivered, and forcefully terminates the socket once this
	 * bounded deadline expires if the peer never drains. Normal non-backpressured
	 * closes execute synchronously with zero timer overhead. Must be a positive
	 * integer at most 2147483647.
	 *
	 * @default 5000
	 */
	closeDrainTimeoutMs?: number;

	/**
	 * Enable per-message deflate compression. Pass `true` for `SHARED_COMPRESSOR`,
	 * or a uWS compression constant (e.g. `uWS.DEDICATED_COMPRESSOR_4KB`) for finer
	 * control. Numeric constants must be integers from 0 to 2147483647.
	 *
	 * Default `false`, which is byte-identical to no compression. When a compressor
	 * IS configured, compression is applied per frame, not blanket: text frames
	 * (`publish` / `send`) compress by default, binary codec frames
	 * (`publishWire` / `sendWire`) are opt-in, the cursor plugin stays uncompressed
	 * (its 60 Hz hot path), and the presence plugin opts in (low-frequency). Pass
	 * `{ compress: false }` to `publish` / `send` for a high-frequency, high-fan-out
	 * text topic: permessage-deflate CPU scales per subscriber (it does not
	 * compress-once-and-fan-out, even for `SHARED_COMPRESSOR`), so compressing a hot
	 * broadcast to many subscribers is expensive. Prefer `SHARED_COMPRESSOR` over a
	 * `DEDICATED_*` compressor on a many-connection server: `DEDICATED_*` keeps a
	 * sliding window per socket (memory grows with connection count) for a small
	 * extra compression gain.
	 *
	 * @default false
	 */
	compression?: boolean | number;

	/**
	 * Automatically send pings to keep the connection alive.
	 * @default true
	 */
	sendPingsAutomatically?: boolean;

	/**
	 * Timeout in seconds for async `upgrade` handlers.
	 * If the upgrade hook doesn't resolve within this time, the connection
	 * is rejected with 504 Gateway Timeout. Set to `0` to disable.
	 * @default 10
	 */
	upgradeTimeout?: number;

	/**
	 * Allowed origins for WebSocket connections.
	 *
	 * - `'same-origin'` - only accept connections whose Origin matches the
	 *   deployment's own origin *(default)*. When the `ORIGIN` env var is set
	 *   it is the authority and the request Host header is NOT consulted:
	 *   Host is attacker-controlled for a non-browser client, so comparing
	 *   two attacker-supplied headers accepts anything. Without `ORIGIN`, the
	 *   comparison falls back to Host (with `HOST_HEADER` / `PROTOCOL_HEADER`
	 *   / `PORT_HEADER` overrides applied). Consequence worth knowing: a
	 *   deployment reachable at several hostnames (apex plus www, a staging
	 *   alias, an internal load-balancer name) must either leave `ORIGIN`
	 *   unset or list every origin explicitly with the array form - with
	 *   `ORIGIN` set, WebSocket upgrades from the other names are refused
	 *   while ordinary HTTP keeps working.
	 * - `'*'` - accept connections from any origin
	 * - `string[]` - whitelist of allowed origin URLs (e.g. `['https://example.com']`)
	 *
	 * Requests without an Origin header (non-browser clients) are rejected
	 * unless an upgrade handler is configured to authenticate them.
	 *
	 * @default 'same-origin'
	 */
	allowedOrigins?: 'same-origin' | '*' | string[];

	/**
	 * Maximum number of WebSocket upgrade requests allowed per IP address
	 * within `upgradeRateLimitWindow` seconds.
	 * Set to `0` to disable upgrade rate limiting.
	 *
	 * The key is the client IP, which is the raw socket address unless
	 * `ADDRESS_HEADER` is set. Behind a reverse proxy, an L4 load balancer, or
	 * docker's `userland-proxy` (its default) that rewrites the source address,
	 * every client arrives as the same gateway IP and this "per-IP" limit
	 * silently collapses into a single GLOBAL cap. Set
	 * `ADDRESS_HEADER=x-forwarded-for` (with `XFF_DEPTH`) so the limiter sees the
	 * real client, set docker `userland-proxy: false` so the source IP is
	 * preserved, or set this to `0` if you rate-limit upstream. The runtime
	 * warns once if it rejects an upgrade keyed on a private/loopback address
	 * while `ADDRESS_HEADER` is unset.
	 *
	 * A global IPv6 address is keyed on its /64 prefix rather than the full
	 * address: a /64 is the smallest block a host is routinely given, so keying
	 * on the /128 would let one host source every request from a fresh address
	 * and never share a bucket with itself. The consequence for legitimate
	 * traffic is that clients behind one /64 (a campus, an office, a VPN
	 * egress) share a bucket. A 6to4 address (`2002::/16`) encodes its site
	 * allocation, so it is keyed coarser, on its /48 site prefix - the whole
	 * site shares one bucket. IPv4, IPv4-mapped addresses and ranges whose
	 * /64 is shared by unrelated clients (NAT64, Teredo, link-local) keep the
	 * full address.
	 *
	 * An upgrade refused for its `Origin` does not count.
	 * @default 10
	 */
	upgradeRateLimit?: number;

	/**
	 * Time window in seconds for the upgrade rate limiter.
	 * @default 10
	 */
	upgradeRateLimitWindow?: number;

	/**
	 * Per-IP sliding-window rate limit on the auth preflight endpoint - the
	 * request `connect({ auth: true })` clients POST before upgrading. Clients
	 * over the limit get `429 Too Many Requests` and the `authenticate` hook is
	 * never called, so a credential check against a database cannot be driven at
	 * raw server capacity from one address. Set to `0` to disable.
	 *
	 * The default is HIGHER than `upgradeRateLimit` on purpose. Every reconnect
	 * that preflights also upgrades, so this door sees at least as much traffic
	 * as the upgrade door during a deploy's reconnect wave, and a NAT'd network
	 * behind one address multiplies both. Matching them 1:1 would make the
	 * preflight the binding constraint and refuse traffic the upgrade limit would
	 * have admitted.
	 *
	 * Same identity resolution as `upgradeRateLimit`, so it inherits the same
	 * caveat: behind an address-rewriting proxy with `ADDRESS_HEADER` unset,
	 * every client shares one bucket and this becomes a global cap.
	 * @default 30
	 */
	authPathRateLimit?: number;

	/**
	 * Time window in seconds for the auth preflight rate limiter.
	 * @default 10
	 */
	authPathRateLimitWindow?: number;

	/**
	 * Server-enforced admission for established application messages. The gate
	 * covers the app/plugin `message` hook, binary `0x03` ingress routes, and the
	 * JSON `game` publish lane. Protocol-control frames stay outside the gate so
	 * an overloaded client can still unsubscribe, replenish a lease, or recover.
	 *
	 * Rate overflow is shed immediately. Concurrency overflow waits only while
	 * `maxQueue` has room; otherwise it is shed. The client is told with a typed
	 * `{ type: 'message-overloaded', reason, scope, retryAfterMs? }` frame, at most
	 * once a second for each reason and scope.
	 * All limits are per worker and opt-in; zero or omitted means disabled.
	 */
	messageAdmission?: MessageAdmissionOptions;

	/**
	 * Publish-egress accounting ceilings - the outbound half of a tenant
	 * budget, enforced per worker at every publish-family fan-out
	 * (`publish`, `publishWire`, `publishWireBatch`, `publishBatched`,
	 * `publishGame`, `sendTo`). Every logical publish is charged as
	 * serialized wire bytes times local recipients; the optional ceilings
	 * refuse a publish BEFORE anything happens - no sequence is stamped, no
	 * frame is built, nothing reaches the native layer or the cross-worker
	 * relay - so subscribers never see a sequence gap from a refusal. The
	 * caller receives the refusal shape (`false`, a zero count, or
	 * `{ seq: null, delivered: 0 }` on the game lane).
	 *
	 * Frames received over the cross-worker relay are never charged and never
	 * refused: the origin worker charged its own local recipients, and each
	 * instance owns only its own egress. The Redis buses `createPubSubBus`
	 * and `createShardedBus` have no limit and can still relay a refused
	 * publish to other instances (see `docs/tenancy.md`).
	 *
	 * The `tenant` ceilings key on the tenant a publish is charged to: the
	 * SENDER's frozen attribution (`attribution` export) on the client-relay
	 * game lane, and the handler module's `egressTenantOf(topic)` export for
	 * server-side publishes. An unattributed publish is bounded by the
	 * `topic` ceilings only. `tenantOf` cannot be configured here - a
	 * function does not survive the build's option serialization, so a
	 * `tenantOf` key in this section refuses the build and points to the
	 * handler export.
	 *
	 * Enforcement semantics, identical on production, `createTestServer`,
	 * and the dev plugin: the `messages` and `deliveries` ceilings refuse
	 * the publish that would cross them; the `bytes` ceiling refuses once
	 * the window's charged bytes have reached it (a publish's byte weight
	 * exists only after serialization, which must not precede admission), so
	 * the crossing publish is delivered and the next is refused. A batching
	 * primitive with pooled admission - `publishBatched`,
	 * `publishWireBatch` - is atomic: it is admitted against the pooled weight
	 * of every topic it spans and every tenant that owns them, then delivered
	 * whole or refused whole. `platform.batch()` is not one of them; it loops
	 * independent publishes, so a ceiling can admit part of a `batch()` call.
	 * Refusals are visible as `egress_refused_total{scope}`
	 * on a configured metrics registry, in `platform.pressure.egress`, and
	 * as a throttled `ADAPTER-ERR-EGRESS-REFUSED` operational event -
	 * `publishBatched` returns nothing, so those signals are its only
	 * refusal report.
	 *
	 * The charged `bytes` are the encoded UTF-8 length while a `bytes`
	 * ceiling is armed, and the character length otherwise: measuring the
	 * encoding walks the envelope, so a server that configured no budget - or
	 * one that counts messages rather than bytes - does not pay for a number
	 * nothing decides on. The two agree for ASCII.
	 */
	egress?: EgressOptions;

	/**
	 * Independent, opt-in limits on WebSocket upgrades and live connections.
	 *
	 * - `maxConcurrent` caps how many upgrades may be in flight at once.
	 *   Crossed requests get a fast `503 Service Unavailable` before any
	 *   per-request work, so a connection storm can be shed without
	 *   spending CPU on TLS / header parsing / cookie decoding.
	 * - `maxConnections` caps reserved upgrades plus live WebSocket
	 *   connections per worker. Its permit is acquired before per-request
	 *   work and held through the socket's close callback, so sequential
	 *   handshakes cannot bypass the ceiling. Crossed requests get `503`.
	 * - `maxConnectionsPerIp` limits the same reservations by client address.
	 * - `firstMessageTimeoutMs` limits how long an open socket may stay silent.
	 * - `perTickBudget` caps how many `res.upgrade()` calls run per
	 *   event-loop tick. Once the budget is spent, the actual upgrade
	 *   call is deferred via `setImmediate` so the loop is not starved
	 *   by 10K synchronous handshakes from one I/O batch. Pre-upgrade
	 *   work (origin check, rate limit check, hook dispatch) still runs
	 *   in the original tick; only the hand-off to the C++ upgrade
	 *   path is paced. Its deferred queue is finite and sheds overflow with
	 *   `503 Service Unavailable`.
	 *
	 * These limits default to `0` (disabled). `maxDeferred` applies only
	 * when pacing is enabled, defaults to `1024`, and may be set to `0` to
	 * retain no callbacks after the current tick's budget is spent. Tune to your
	 * peak-load envelope:
	 * `maxConcurrent` should be just above your steady-state in-flight
	 * handshake count; `maxConnections` should reflect the per-worker
	 * socket/file-descriptor and memory budget; `perTickBudget` should be
	 * small enough that one full burst does not block other I/O for
	 * more than a few milliseconds (start with `64` and adjust).
	 *
	 * @example
	 * ```js
	 * adapter({
	 *   websocket: {
	 *     upgradeAdmission: {
	 *       maxConcurrent: 1000,
	 *       maxConnections: 50000,
	 *       perTickBudget: 64,
	 *       maxDeferred: 1024
	 *     }
	 *   }
	 * });
	 * ```
	 */
	upgradeAdmission?: {
		/**
		 * Ceiling on upgrades in flight at once; crossed requests receive a
		 * fast `503 Service Unavailable`. Must be a non-negative safe integer.
		 * `0` or omitted keeps the ceiling disabled.
		 */
		maxConcurrent?: number;
		/**
		 * Finite per-worker ceiling for reserved upgrades plus live WebSocket
		 * connections. A permit is held until `close`; crossed requests receive
		 * `503 Service Unavailable`. Must be a non-negative safe integer.
		 * `0` or omitted keeps the backward-compatible unlimited default.
		 */
		maxConnections?: number;
		/**
		 * Per worker, count pending upgrades and open sockets with the same
		 * address key as `upgradeRateLimit`. Further upgrades receive `429`.
		 * A non-negative safe integer. Default `0` disables the limit.
		 */
		maxConnectionsPerIp?: number;
		/**
		 * Close with code 1008 if the first text or binary message has not
		 * arrived within this many milliseconds of opening. Transport pings
		 * and pongs do not count. Integer from 0 to 2147483647, default 0
		 * (disabled). Leave disabled for receive-only clients.
		 */
		firstMessageTimeoutMs?: number;
		/**
		 * Ceiling on `res.upgrade()` calls per event-loop tick; the overflow is
		 * deferred via `setImmediate`. Must be a non-negative safe integer.
		 * `0` or omitted keeps upgrade pacing disabled.
		 */
		perTickBudget?: number;
		/**
		 * Finite per-worker ceiling for callbacks waiting behind
		 * `perTickBudget`. Must be a non-negative safe integer. Defaults to
		 * `1024` while pacing is enabled; `0` rejects every attempt after the
		 * current tick budget instead of retaining it.
		 */
		maxDeferred?: number;
		/**
		 * Reserve a fraction of `maxConcurrent` for a deprioritised cursor-only
		 * upgrade lane (the worker's second WebSocket). A cursor upgrade is
		 * admitted only while both the main ceiling and this sub-budget have
		 * room, so a flood of cursor reconnects can never starve main-WS
		 * admission. The cursor lane is refused first and refused entirely under
		 * siege (a bare `503`, never the holding page - a worker is never a
		 * browser). Default `fraction` is `0.25`. Omit `cursorLane` to disable
		 * the lane: the second counter never increments and the main lane is
		 * byte-identical.
		 */
		cursorLane?: {
			/** Fraction of `maxConcurrent` reserved for the cursor lane. Default `0.25`. */
			fraction?: number;
		};
		/**
		 * Content-negotiated response when an upgrade is refused at capacity.
		 * Defaults to ON whenever `maxConcurrent`, `maxConnections`, or
		 * `perTickBudget` is set: browser navigations
		 * get a self-polling holding page that reloads when a slot frees;
		 * WebSocket upgrades and non-browser HTTP clients keep `503` with a
		 * jittered `Retry-After`. Set `false` to disable polling: an HTML
		 * navigation still receives a minimal accessible `503` document, while
		 * WebSocket and non-HTML clients retain the bare text `503` body.
		 * Every refused lane carries the jittered `Retry-After` - waiting room
		 * on or off, cursor lane included - over a band of at least two whole
		 * seconds (base 2 when no room configures one), so refusals are never
		 * answered one constant second. A per-address refusal (429) does
		 * not engage the waiting room.
		 */
		waitingRoom?: false | {
			/** Holding-page route the adapter serves. Default `'/__waiting-room'`. */
			path?: string;
			/** Poll endpoint the page hits. Default `'/__admit-check'`. */
			admitCheckPath?: string;
			/** Base seconds for the jittered Retry-After. Default derived from `pollIntervalMs`. */
			retryAfterSeconds?: number;
			/** Page poll cadence in ms. Default `2000`. */
			pollIntervalMs?: number;
			/**
			 * Optional application name shown above the capacity message and in
			 * the document title. HTML-escaped before rendering.
			 */
			appName?: string;
			/**
			 * Optional service-status URL: relative, or `http`, `https`,
			 * `mailto`, `tel`. Rendered as a neutral "Service status" link,
			 * trimmed and HTML-escaped. Any other scheme renders no link.
			 */
			statusUrl?: string;
			/**
			 * Optional help URL: relative, or `http`, `https`, `mailto`,
			 * `tel`. Rendered as a neutral "Get help" link, trimmed and
			 * HTML-escaped. Any other scheme renders no link.
			 */
			supportUrl?: string;
			/** Optional incident reference shown as escaped text. */
			incidentId?: string;
			/**
			 * Module path for locale-aware per-request rendering. The module must
			 * synchronously default-export a `WaitingRoomRenderer` (a named
			 * `renderWaitingRoom` export is also accepted). It receives a safe
			 * request facade with URL, method, and `headers.get(name)`, plus the
			 * live waiting-room context. Return a full HTML document, BCP 47
			 * `lang`, `dir`, and optional response headers. The adapter makes
			 * `lang`/`dir` authoritative on `<html>`, writes
			 * `Content-Language`, and writes `Vary: Accept-Language`.
			 *
			 * This is a build-serializable module path, not a live function.
			 * Mutually exclusive with `template`.
			 *
			 * @example
			 * ```js
			 * // Adapter options in vite.config.ts
			 * waitingRoom: { renderer: './src/lib/server/waiting-room.js' }
			 *
			 * // waiting-room.js
			 * export function renderWaitingRoom({ request }) {
			 *   const german = request.headers.get('accept-language')?.startsWith('de');
			 *   return {
			 *     body: '<!doctype html><html><head><title>...</title></head><body>' +
			 *       '<main><h1>...</h1><p role="status" aria-live="polite">...</p>' +
			 *       '<form method="get"><button>Try again</button></form></main></body></html>',
			 *     lang: german ? 'de' : 'en',
			 *     dir: 'ltr',
			 *     headers: { 'content-security-policy': "default-src 'none'" }
			 *   };
			 * }
			 * ```
			 */
			renderer?: string;
			/**
			 * Override the built-in holding page with a full HTML document. It must
			 * satisfy `AccessibleWaitingDocument`: doctype, valid `html[lang]`
			 * and `html[dir]`, a non-empty title and body, exposed main
			 * landmark and non-empty status live region, plus an exposed enabled
			 * named recovery control or non-empty safe link. The adapter validates this
			 * at construction.
			 * This is
			 * a string (not a function): adapter options are serialized into the
			 * build, so a function could never reach the production runtime. The
			 * following `{{tokens}}` are substituted with the live, escaped values:
			 * `{{queueDepth}}`, `{{estimatedSeconds}}`, `{{pollIntervalMs}}`,
			 * `{{retryAfterSeconds}}`, `{{admitCheckPath}}`, `{{appName}}`,
			 * `{{statusUrl}}`, `{{supportUrl}}`, `{{incidentId}}`. Include your
			 * own poll script (hitting `{{admitCheckPath}}`) if you want
			 * auto-reload; the
			 * built-in page is recommended for that behaviour. Templates are
			 * compiled when the adapter is configured: an unknown token or unclosed
			 * `{{` throws with the supported-token list. Repeat supported tokens as
			 * needed. Write `{{{{token}}}}` to emit literal `{{token}}` text.
			 *
			 * @example
			 * ```js
			 * template: '<!doctype html><html lang="en" dir="ltr"><head>' +
			 *   '<title>Please wait</title></head><body><main><h1>Server at capacity</h1>' +
			 *   '<p role="status" aria-live="polite" aria-atomic="true">' +
			 *   'Waiting for a free slot. Recent availability checks: {{queueDepth}}.</p>' +
			 *   '<form method="get"><button type="submit">Try again</button></form>' +
			 *   '</main></body></html>'
			 * ```
			 */
			template?: string;
		};
	};

	/**
	 * Graduated protection posture over the live `platform.pressure` signal,
	 * governing only the admission of NEW upgrades - existing connections are
	 * never affected at any level.
	 *
	 * - `'normal'` (default): today's behaviour. The posture machine is inert
	 *   and adds no work to the hot path.
	 * - `'auto'`: the adapter escalates under sustained pressure and relaxes on
	 *   recovery with asymmetric dwell hysteresis (escalate fast, relax slow)
	 *   to damp brief spikes. `normal -> elevated` on sustained
	 *   `pressure.active`; `elevated -> siege` when over-capacity upgrade
	 *   rejects run at twice the ceiling's admit rate. Siege steps down to
	 *   `elevated` after ten consecutive samples with a rolling
	 *   admission-capacity rejection rate below that threshold, whatever
	 *   `platform.pressure` reports. `elevated -> normal` takes ten samples
	 *   with no base pressure and no such rejection.
	 *   Refusals made solely by siege contribute only to the `siege` refusal
	 *   metric without counting as fresh admission-capacity rejects, so under a
	 *   continuing upgrade flood, `'auto'` probes `elevated` after each
	 *   recovery dwell (where configured admission ceilings still enforce
	 *   bounds) and re-escalates to `siege` if the flood continues.
	 * - `'elevated'` / `'siege'`: pin a level for incident response or testing.
	 *
	 * At `'elevated'` every refusal widens its `Retry-After` jitter. At
	 * `'siege'` new upgrades are refused at static-serve cost and
	 * `/__admit-check` always reports busy. Only the auto step INTO `'siege'`
	 * needs `upgradeAdmission.maxConcurrent` or
	 * `upgradeAdmission.maxConnections`: it compares over-capacity rejects
	 * against that ceiling's admit rate, and with no ceiling the gate emits no
	 * capacity reject for it to count. `'auto'` still reaches `'elevated'` from
	 * pressure alone, and a pinned level needs no ceiling at all.
	 */
	protection?: 'normal' | 'elevated' | 'siege' | 'auto';

	/**
	 * Prometheus-style registry for admission and posture observability.
	 * Off by default; when set, the adapter registers and emits:
	 *
	 * - `http_requests_total{method,outcome}` - completed HTTP requests
	 *   (counter), with a bounded verb and success/client-error/server-error/
	 *   aborted outcome.
	 * - `http_request_duration_seconds{method,outcome}` - time until an answer
	 *   is ready and handed to the socket, for a streamed one until its last
	 *   piece is out (histogram with explicit fractional-second buckets).
	 * - `upgrade_admitted_total` - upgrades accepted (counter).
	 * - `upgrade_rejected_total{reason}` - upgrades rejected before open
	 *   (counter). Reasons, roughly in the order the upgrade path can reach
	 *   them. `ambiguous_framing` comes first of all when the handshake's own
	 *   `Transfer-Encoding` names anything but chunked: a request whose end
	 *   this server and the one in front of it read differently is refused
	 *   before capacity is consulted, and the connection is closed with it.
	 *   First a non-chunked `Transfer-Encoding` (`ambiguous_framing`), then
	 *   `malformed_handshake` (decided before any capacity reason, checking
	 *   hidden framing first: 400 without exactly one Upgrade line naming
	 *   `websocket` in any letter case, a Connection that lists `upgrade`,
	 *   exactly one key that is the base64 of 16 octets, or with a repeated
	 *   version line or a query outside visible ASCII or carrying a `#`; 426
	 *   with `Sec-WebSocket-Version: 13` for any version but 13). Then
	 *   `shutdown` (from the start of the `shutdown` hook), `siege`, `over_capacity`, `cursor_lane`, `connection_capacity`, and
	 *   then header collection, which answers either `ambiguous_framing` (for
	 *   a framing header sent empty or sent twice) or `duplicate_header` (for
	 *   a repeated `Host`, `Origin`, `Authorization`, `Proxy-Authorization`,
	 *   or `Content-Type`). Then `bad_origin`, `ip_rate_limit` (rate or
	 *   per-address connection ceiling),
	 *   `deferred_overflow`, `auth_timeout`, `auth_rejected`, `hook_error`.
	 *   One more reason, `auth_rate_limit`, is emitted on the
	 *   `connect({ auth: true })` preflight POST rather than on an upgrade -
	 *   it shares this counter because it refuses the same client at the door
	 *   in front of the handshake. That preflight also refuses a repeated
	 *   framing header with a `400`, and THAT rejection is not counted on any
	 *   series, so a dashboard built on this counter sees duplicate-header
	 *   refusals from the upgrade path only. On uWebSockets.js 20.72 and
	 *   newer, the native HTTP parser rejects `Transfer-Encoding` alongside
	 *   `Content-Length` (including an empty `Transfer-Encoding`), malformed
	 *   `Host` headers, non-HTTP/1.1 request lines, oversized header blocks,
	 *   and raw target bytes before the upgrade handler runs; those refusals
	 *   return the native 400 page, close the connection, and do not
	 *   increment `upgrade_rejected_total`.
	 * - `upgrade_duration_seconds{outcome}` - admit/reject/abort/error decision
	 *   duration (histogram with explicit seconds-valued buckets).
	 * - `upgrade_inflight` - live upgrades between admission and open (gauge).
	 * - `upgrade_max_concurrent`, `upgrade_per_tick_budget` - configured
	 *   per-worker limits (gauges, zero disables the corresponding limit).
	 * - `upgrade_admission_saturated` - 1 after an over_capacity refusal
	 *   until a concurrent handshake slot opens, otherwise 0 (gauge).
	 * - `upgrade_admission_recoveries_total` - one increment when that
	 *   worker regains a slot, regardless of how many upgrades it refused.
	 * - `upgrade_deferred_depth` - callbacks retained by the bounded pacing
	 *   queue (gauge).
	 * - `upgrade_deferred_oldest_age_seconds` - live age of the oldest retained
	 *   callback (gauge).
	 * - `upgrade_deferred_rejected_total` - callbacks shed because that finite
	 *   queue was full (counter).
	 * - `ws_connection_headroom` - remaining reserved-or-live connection
	 *   permits (gauge). Registered only when `maxConnections` is enabled
	 *   and updated on each permit acquire/release.
	 * - `waiting_room_queue_depth` - recent waiting-room poll requests, including repeats
	 *   (gauge, sampled; `0` when the room is off).
	 * - `protection_posture_state` - `0` normal / `1` elevated / `2` siege
	 *   (gauge, sampled).
	 * - `protection_posture_transitions_total{from,to}` - posture level
	 *   changes (counter).
	 * - `framework_assertion_violations_total{category,severity}` - framework
	 *   invariant violations, mirroring the queryable `platform.assertions`
	 *   Map. `severity` is `soft` (a recoverable `assert`) or `fatal` (a
	 *   hard-tier termination). Category cardinality is bounded by the
	 *   source-declared categories (counter).
	 * - `upgrade_rate_map_evicted_total{door}` - rate-limit entries evicted at
	 *   the map cap; `door` is `upgrade` or `auth` (counter).
	 * - `ws_connections` - live WebSocket connections on this worker (gauge,
	 *   sampled).
	 * - `ws_connection_duration_seconds{outcome}` - clean/abnormal connection
	 *   lifetime (histogram).
	 * - `ws_messages_total{kind,outcome}` - completed inbound text/binary
	 *   messages by success/error outcome (counter).
	 * - `ws_message_admission_rejected_total{reason,scope}` - application
	 *   messages shed by the established-message rate/concurrency/queue gate.
	 * - `ws_message_duration_seconds{kind,outcome}` - awaited inbound handler
	 *   duration (histogram with explicit fractional-second buckets).
	 * - `ws_subscriptions` - live topic subscriptions across this worker's
	 *   connections (gauge, sampled). Divide by `ws_connections` for the
	 *   subscriber ratio; the two are exported separately because averaging
	 *   per-worker ratios is not the cluster ratio.
	 * - `ws_publishes_total` - publish calls on this worker (counter). Counts
	 *   publishes, never per-recipient deliveries: uWS fans out in C++.
	 * - `ws_publish_outcomes_total{outcome}` - native TopicTree publish calls
	 *   classified as delivered/no-subscribers (counter), with no recipient
	 *   walk. A publish that excludes a socket is delivered by a per-socket
	 *   walk instead of one native call, so it is counted by
	 *   `ws_publishes_total` and is absent here: the two do not sum. In the
	 *   other direction, a publish that splits its topic into cohorts - what a
	 *   `shared: true` codec's publish does - makes one native call per cohort
	 *   it publishes to, and contributes one outcome for each. So an outcome
	 *   answers for one CALL, not for the publish: a `no_subscribers` on a
	 *   cohort-split topic is one empty cohort, and says nothing by itself
	 *   about whether the other call delivered. `ws_publishes_total` is the
	 *   count of logical publishes.
	 * - `ws_backpressure_max_bytes` - worst per-connection outbound buffered
	 *   bytes over the sampled connection set (gauge, sampled; `0` when healthy).
	 * - `ws_backpressure_connections` - sampled connections holding a
	 *   backpressured outbound queue (gauge, sampled; `0` when healthy).
	 * - `ws_dropped_frames_total` - outbound frames uWS reported as shed at the
	 *   configured backpressure limit (counter). A lower bound: of several small
	 *   events skipped for a connection in one turn uWS names the first only.
	 * - `ws_dropped_bytes_total` - payload bytes in those frames
	 *   (counter, bytes).
	 * - `egress_refused_total{scope}` - local `websocket.egress` refusals
	 *   (counter). No local delivery or worker relay. A Redis bus can still
	 *   relay the publish. `scope` is `topic` or `tenant`.
	 * - `egress_window_evicted_total{scope}` - live usage windows dropped at
	 *   the egress ledger's key cap (counter). Each one stops enforcing that
	 *   key's ceiling for the rest of its window, and the symptom is FEWER
	 *   refusals, so a non-zero rate here is what distinguishes a budget that
	 *   has run out of ledger room from traffic that simply fits.
	 * - `pressure_saturation` - worker saturation, `0` healthy to `1` at the
	 *   configured thresholds (gauge, sampled).
	 * - `pressure_reason` - the live pressure reason as a severity-ordered
	 *   code: `0` none, `1` subscribers, `2` publish rate, `3` psi, `4` cpu
	 *   quota, `5` capacity, `6` memory (gauge, sampled).
	 * - `pressure_reason_transitions_total{from,to}` - pressure reason changes,
	 *   including incident entry and recovery (counter). Both labels use the
	 *   bounded reason vocabulary, so brief incidents remain visible without
	 *   introducing unbounded cardinality.
	 * - `pressure_sample_timestamp_seconds` - unix time of the most recent
	 *   completed pressure sample (gauge). The sampling timer is `unref`'d; if
	 *   it stops, every sampled gauge above keeps serving its last value while
	 *   the target still reads up. Alert on this timestamp's age.
	 * - `resident_memory_bytes` - process RSS (gauge, sampled). Worker threads
	 *   share one address space, so every worker reports the same value.
	 * - `heap_used_ratio` - used fraction of the nearest memory wall: heap
	 *   against the V8 `heap_size_limit`, resident set against the cgroup
	 *   memory limit, worst-of (gauge, sampled). The heap arm is
	 *   per-isolate, so each worker has its own. Absent when neither wall is
	 *   known; a registry with `remove()` drops a cgroup-only sample whose limit
	 *   disappears. Above 0.7 the send gate grants flow-controlled connections
	 *   smaller windows, half-size at the default 0.85 MEMORY threshold.
	 * - `psi_cpu_some_avg10`, `psi_memory_full_avg10`, `psi_io_full_avg10` -
	 *   service cgroup pressure-stall readings (gauges, sampled). Registered when
	 *   discovery is available or inconclusive; unavailable readings write `NaN`
	 *   instead of serving a stale reading beside a fresh sample timestamp.
	 * - `cpu_throttled_ratio` - fraction of the sampled window the cgroup CPU
	 *   quota held the process suspended (gauge, sampled). Same startup-probe and
	 *   transient-`NaN` semantics as the PSI gauges.
	 * - `open_fds` / `fd_soft_limit` - open descriptors and the soft limit
	 *   (gauges, sampled every ~5 pressure intervals). Registered only where
	 *   the source exists (Linux, macOS). Whole-process values: every worker
	 *   reports the same number.
	 * - `state_divergence_total{role}` - cross-worker state-hash divergence
	 *   detections; `role` is `majority` or `minority` (counter). Structure-only
	 *   hash, so no topic strings and no client identity.
	 * - `relay_gap_frames_total` - relayed frames proven lost to this worker
	 *   (counter). Counts frames, not incidents; a lower bound.
	 * - `relay_spill_quarantines_total{reason}` - lagging relay peers quarantined
	 *   at the finite pending-byte or pending-age ceiling (`bytes` or `age`).
	 * - `relay_spill_dropped_bytes_total` - pending relay bytes discarded at
	 *   quarantine (counter).
	 * - `relay_spill_pending_age_seconds` - worst oldest-pending age observed by
	 *   the reporting worker at quarantine (gauge). Measured from the peer's
	 *   last drain progress, so it reads "stopped draining", not "behind".
	 * - `relay_frame_refused_total{lane}` - publishes refused by the sender-side
	 *   relay frame ceiling or the fixed 65535-byte UTF-8 name limit (counter).
	 *   `publish` and `batched` retain local delivery; `coalesced` performs no
	 *   local delivery and refused values reach no sibling workers. `lane` is
	 *   `publish`, `batched`, or `coalesced`.
	 * - `relay_frame_oversized_total` - relay frames the primary refused to
	 *   reassemble at the reader ceiling, attributed once to a surviving
	 *   worker's registry (counter).
	 * - `framework_resource_growth_suspected_total{resource}` - sustained-growth
	 *   suspicions from the optional resource-growth auditor (counter).
	 *   Registered only when `resourceGrowthAuditIntervalMs` is set.
	 * - `smooth_commands_evicted_total{queue}` - queued commands evicted at
	 *   `queueCap` by the optional smooth authority (counter). `queue` is
	 *   `client` or `server`. Registered only when a smooth authority receives a
	 *   `metrics` registry.
	 *
	 * Every metric declares how it combines across worker threads. That law is
	 * executed, not merely documented: `platform.metricsSnapshot()` merges the
	 * cluster with it. See the README metrics table for the per-metric column.
	 *
	 * With metrics enabled, transport completion wrappers read a monotonic
	 * timer and emit bounded-label counters/histograms; gauges ride the existing
	 * pressure sampler. With the option unset the original handlers are
	 * registered unchanged and native publish sites make only a null-hook check:
	 * no timer, label, request closure, WeakMap entry, or recipient walk. A registry built with
	 * `createMetrics({ prefix: 'app_' })` prefixes its own `serialize()` output;
	 * `platform.metricsSnapshot()` deliberately stays on canonical, unprefixed
	 * manifest names so its merge law is independent of registry rendering.
	 * No client identity (IP, session) ever appears in a label.
	 *
	 * The two counters record server decisions, not client behaviour: a
	 * client that disconnects mid-upgrade is counted in neither, so their
	 * sum can read below a load balancer's attempt count under flappy
	 * clients. Instrument failures are contained - a registry that throws
	 * on emit logs once and is silenced, never disturbing the upgrade path
	 * or the sampler - while a registry that throws during instrument
	 * creation fails at startup, loudly.
	 *
	 * This is a **module path** (like `handler`), not a live object: adapter
	 * options are serialized into the build, so a registry constructed in
	 * the adapter configuration could never reach the production runtime. Point it at a
	 * module whose default export (or a named `metrics` / `registry` export) is
	 * the registry; the adapter populates it and exposes it on
	 * `platform.metrics`.
	 *
	 * **One instance, with the Vite plugin - or attach at runtime.** With the
	 * adapter's Vite plugin in `vite.config.js` (`import uws from
	 * 'svelte-adapter-uws/vite'` - the standard setup, it also provides dev
	 * WebSockets), the registry is bundled into the app's own server graph and
	 * deduplicated with every route that imports it, so `platform.metrics` and a
	 * direct `import { metrics } from '#lib/server/metrics.js'` read the SAME
	 * instance and either read point works. Without the plugin the adapter falls
	 * back to a standalone bundle, which instantiates the module a second time:
	 * adapter counters then land on a copy that only `platform.metrics` can
	 * reach, a direct app-graph import reads the other, empty copy, and any
	 * module-level side effect runs twice per process. The build warns when it
	 * takes that fallback. To avoid bundling a separate metrics entry altogether
	 * (for example when the metrics module carries boot-time side effects or
	 * must stay strictly inside the app's server graph), leave `metrics` unset
	 * here and call `platform.setMetrics(registry)` inside your `init({ platform })`
	 * hook instead.
	 *
	 * @example
	 * ```js
	 * // src/lib/server/metrics.js
	 * import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';
	 * export const metrics = createMetrics();
	 *
	 * // Adapter options in vite.config.ts
	 * adapter({
	 *   websocket: {
	 *     upgradeAdmission: { maxConcurrent: 1000, maxConnections: 50000 },
	 *     protection: 'auto',
	 *     metrics: './src/lib/server/metrics.js'
	 *   }
	 * });
	 *
	 * // src/routes/metrics/+server.js
	 * export const GET = ({ platform }) =>
	 *   new Response(platform.metrics.serialize(), {
	 *     headers: { 'content-type': 'text/plain; version=0.0.4' }
	 *   });
	 * ```
	 */
	metrics?: string;

	/**
	 * Module path to a primary-thread init hook that runs ONCE, in the primary
	 * thread, before any worker spawns (clustered mode only). Use it to allocate
	 * cross-worker shared memory - a `SharedArrayBuffer`, SPSC/MPSC rings, a
	 * `MessagePort` - that every worker then receives, same references, no race.
	 *
	 * This is a **module path** (like `metrics`), not a live function: adapter
	 * options are serialized into the build, so a function written in
	 * the adapter configuration could never reach the production runtime. Point it at a
	 * module whose default export (or a named `primaryInit` export) is
	 * `({ env }) => any`. The return value is attached to every worker's
	 * `workerData` and surfaced to the `init` hook as `workerData`; it is replayed
	 * IDENTICALLY when a crashed worker is respawned (a fresh buffer would be a
	 * different world). The module is bundled as its own isolated entry, so the
	 * primary loads only it - never the app graph - and a top-level side effect in
	 * `hooks.ws` never runs in the supervisor.
	 *
	 * No effect in single-process mode (there is no primary thread and nothing to
	 * share memory with). Pairs with `workers` for dedicated compute workers.
	 *
	 * @example
	 * ```js
	 * // src/lib/server/cluster.js
	 * export default function primaryInit({ env }) {
	 *   const world = new SharedArrayBuffer(WORLD_BYTES);
	 *   return { world };   // -> every worker's init({ workerData }) sees the same buffer
	 * }
	 *
	 * // Adapter options in vite.config.ts
	 * adapter({ websocket: { primaryInit: './src/lib/server/cluster.js', workers: { compute: 2 } } });
	 *
	 * // src/hooks.ws.js
	 * export function init({ platform, workerData }) {
	 *   const view = new Int32Array(workerData.world);
	 *   // ...drive the shared world
	 * }
	 * ```
	 */
	primaryInit?: string;

	/**
	 * Worker roles for a clustered deployment. Splits the `CLUSTER_WORKERS` pool
	 * (or `'auto'` = CPU count) into I/O workers (listen + serve connections) and
	 * dedicated compute workers that NEVER bind a listen socket - so a
	 * latency-critical tick loop pays no connection-I/O jitter - while staying
	 * under the same unified lifecycle (drain, crash-respawn with identical
	 * `workerData`, heartbeat, metrics).
	 *
	 * `compute` is how many of the total workers are compute workers; I/O workers
	 * = total - compute. A compute worker fires the `init` hook (receiving the
	 * `primaryInit` shared memory via `workerData`) and runs entirely app-driven.
	 * `compute` must be less than the total worker count.
	 *
	 * No effect in single-process mode. Requires `CLUSTER_WORKERS` to be set for
	 * the cluster to exist at all.
	 *
	 * @default { compute: 0 }
	 * @example
	 * ```js
	 * // 12 total workers: 6 serve connections, 6 run the shared-memory sim
	 * // CLUSTER_WORKERS=12 node build
	 * adapter({ websocket: { primaryInit: './src/lib/server/cluster.js', workers: { compute: 6 } } });
	 * ```
	 */
	workers?: {
		/** How many of the `CLUSTER_WORKERS` total are dedicated compute workers (no listen socket). Must be < total. @default 0 */
		compute?: number;
	};

	/**
	 * Interval in milliseconds for the cross-worker state-hash reporter
	 * (clustered mode only). When greater than `0`, each worker periodically
	 * folds a structure-only projection of its per-topic delivered-sequence
	 * map into a single 32-bit hash and reports it to the primary, which
	 * compares the live workers' hashes per primary-assigned epoch and logs a
	 * `state-divergence` event (and increments the `state_divergence_total`
	 * metric when a `metrics` registry is configured) if they disagree at rest.
	 *
	 * Divergence means a publish that reached some workers did not reach
	 * another - a relay drop, partial fan-out, or a frame one worker failed to
	 * apply - which a single-worker deployment can never have. Only the integer
	 * hash and the worker's thread id cross the thread boundary: no topic
	 * strings, no payloads, no client identity.
	 *
	 * Relay-contiguity metadata is independently capped at 4096 outbound topics
	 * and 4096 inbound (topic, origin) streams per worker. Sequence topics
	 * rehydrate under a new topic epoch when continuity is retired, without
	 * claiming proven frame loss.
	 * This budget does not grow with this interval or maxTopicSeqEntries.
	 *
	 * Off by default (`0`): no reporter timer is scheduled and the path costs
	 * nothing. In single-process mode the reporter never runs regardless of
	 * this value (there are no other workers to compare against). The detection
	 * is observe-only; the optional auto-restart of a diverged worker is a
	 * separate primary-level switch (`RESTART_ON_STATE_DIVERGENCE=1`) that
	 * defaults off. `30000` (30s) is a sensible enabled value.
	 *
	 * @default 0 (disabled)
	 */
	stateHashIntervalMs?: number;

	/**
	 * Interval in milliseconds for the per-worker consistency auditor - a
	 * background safety net that runs the framework's structural invariant
	 * predicates against a bounded, structure-only snapshot of the worker's live
	 * connections on a slow, jittered, unref'd timer.
	 *
	 * It runs OFF the hot path: publish, send, subscribe, and close pay nothing;
	 * the only cost is reading state the worker already maintains, on a timer
	 * that never holds the event loop open. The snapshot is bounded - a fixed
	 * slice of connections per tick, walked round-robin - so a worker with a
	 * million connections audits a constant amount of work each tick regardless
	 * of population, and the snapshot carries no payloads, no topic strings, and
	 * no client identity beyond the per-connection session id used as a log
	 * label.
	 *
	 * A detected violation logs a package-attributed `[lantean/diagnostic ...]` line and
	 * increments the queryable `platform.assertions` counter (the soft tier) - it
	 * never terminates the worker. The single exception is a subscription slot
	 * that has become a non-`Set` (heap or dispatch corruption that cannot heal):
	 * if it persists across two consecutive audits, it escalates to a deferred
	 * worker restart (exit code 78). A healthy or transient state is never killed.
	 *
	 * On by default at `5000` (5s). Set to `0` to disable entirely - no timer is
	 * scheduled and the path costs nothing. Unlike `stateHashIntervalMs`, this
	 * runs in single-process AND clustered deployments alike (it is a per-worker
	 * net, not a cross-worker comparison).
	 *
	 * @default 5000
	 */
	consistencyAuditIntervalMs?: number;

	/**
	 * Interval in milliseconds for the optional per-worker resource-growth
	 * auditor - a background trend detector that samples the SIZE of the live
	 * bookkeeping collections (connections, topic index, caches) on a slow,
	 * jittered, unref'd timer and flags a series that climbs monotonically, the
	 * signature of a close / unsubscribe / eviction path that stopped shedding.
	 * It reads only Map/Set sizes, never a monotonic-by-design counter.
	 *
	 * OBSERVE-ONLY: a suspected trend increments the
	 * `framework_resource_growth_suspected_total{resource}` metric and logs at
	 * most one throttled warning per worker; it NEVER asserts, throws, or
	 * terminates. Distinct from `consistencyAuditIntervalMs`, which checks
	 * point-in-time invariants rather than a time-series trend.
	 *
	 * Off by default (`0` - no timer is scheduled and the path costs nothing),
	 * because a trend signal is probabilistic; the always-on structural guard is
	 * the deterministic simulator (`svelte-adapter-uws/sim`), not production.
	 * `30000` (30s) is a sensible enabled value.
	 *
	 * @default 0 (disabled)
	 */
	resourceGrowthAuditIntervalMs?: number;

	/**
	 * Backpressure-signal thresholds for `platform.pressure` and
	 * `platform.onPressure(cb)`. The adapter samples the worker once per
	 * `sampleIntervalMs` and reports the most urgent active signal.
	 *
	 * Any individual threshold may be set to `false` to disable that
	 * signal entirely. The defaults are conservative: a small healthy app
	 * should never trip them in steady state.
	 *
	 * @example
	 * ```js
	 * adapter({
	 *   websocket: {
	 *     pressure: {
	 *       memoryHeapUsedRatio: 0.9,
	 *       publishRatePerSec: 50000,
	 *       subscriberRatio: false  // disable this signal
	 *     }
	 *   }
	 * });
	 * ```
	 */
	pressure?: {
		/**
		 * Trigger `'MEMORY'` pressure when the used fraction of the nearest
		 * memory wall is greater than or equal to this ratio (0 to 1). Two
		 * walls are measured, each with the quantity it kills on, and the
		 * worse reading is reported: `heapUsed` against
		 * `v8.getHeapStatistics().heap_size_limit` (the ceiling allocation
		 * failure crashes into), and the resident set against the cgroup
		 * memory limit where one is discoverable (the kernel's OOM killer
		 * charges the whole resident set, never the JS heap alone - and in
		 * a container without `--max-old-space-size` V8's default limit can
		 * exceed the cgroup's). An idle worker therefore reads a few
		 * percent, and the ratio approaches 1 as the worker approaches
		 * whichever out-of-memory death is nearest. (It is
		 * deliberately not `heapUsed/heapTotal`: V8 keeps the live arena
		 * sized to current usage, so that fraction reads 60-90% on a
		 * sleeping server.)
		 *
		 * Memory has the highest precedence: a worker approaching OOM
		 * reports `'MEMORY'` even if publish rate or fan-out are also
		 * elevated.
		 *
		 * Set to `false` to disable.
		 *
		 * @default 0.85
		 */
		memoryHeapUsedRatio?: number | false;

		/**
		 * Trigger `'PUBLISH_RATE'` pressure when `platform.publish()`
		 * calls per second on this worker reach this value.
		 *
		 * Set to `false` to disable.
		 *
		 * @default 10000
		 */
		publishRatePerSec?: number | false;

		/**
		 * Trigger `'SUBSCRIBERS'` pressure when the average number of
		 * subscriptions per active connection (total subscriptions /
		 * connections, on the local worker) reaches this value.
		 *
		 * High fan-out per connection means each `publish()` does heavy
		 * work; this signal lets a multi-tenant deployment shed
		 * background streams before broadcast latency climbs.
		 *
		 * Set to `false` to disable.
		 *
		 * @default 50
		 */
		subscriberRatio?: number | false;

		/**
		 * Sample interval in milliseconds. Must be a number of at least
		 * 100 ms - the floor that prevents pathological tight-loop
		 * sampling - and no greater than `2147483647` (Node stores a
		 * timer delay in a signed 32-bit integer, and a larger delay
		 * overflows to fire every millisecond). The build refuses
		 * anything outside those bounds or misshaped rather than
		 * silently running at the default cadence.
		 *
		 * @default 1000
		 */
		sampleIntervalMs?: number;

		/**
		 * Per-topic message-rate threshold for runaway-publisher detection.
		 * When a topic crosses this value in a sample window the
		 * `onPublishRate` callback fires (or a throttled `console.warn`
		 * does, by default). Independent of the aggregate
		 * `publishRatePerSec` signal - this one names the offender.
		 *
		 * Set to `false` to disable per-topic message-rate detection.
		 *
		 * @default 5000
		 */
		topicPublishRatePerSec?: number | false;

		/**
		 * Per-topic byte-rate threshold for runaway-publisher detection.
		 * When a topic's outgoing bytes per second cross this value the
		 * same surface fires as `topicPublishRatePerSec`.
		 *
		 * Count each publish once. A stateless publish that skips JSON uses
		 * the binary frame charge in bytes, including the shared topic id
		 * when known. Otherwise use UTF-16 code units of the JSON envelope,
		 * which equals bytes for ASCII envelopes; a heavily non-ASCII
		 * payload reads up to 3x under its UTF-8 wire size. The unit is
		 * deliberate: this is an advisory detection signal, and an exact
		 * byte count would put an O(length) encode on every publish. The
		 * `egress` ceilings - which refuse rather than warn - charge real
		 * wire bytes.
		 *
		 * Set to `false` to disable per-topic byte-rate detection.
		 *
		 * @default 10485760 (10 MB/s)
		 */
		topicPublishBytesPerSec?: number | false;

		/**
		 * Trigger `'PSI'` pressure when the kernel's cpu `some` avg10 stall
		 * percentage (the service cgroup's `cpu.pressure`) reaches this value -
		 * the share of the last 10s in which at least one runnable task waited for a CPU.
		 * Active only on a PSI-enabled Linux kernel; elsewhere the source is
		 * absent and this signal never fires. Set to `false` to disable.
		 *
		 * @default 60
		 */
		psiCpuSome?: number | false;

		/**
		 * Trigger `'PSI'` pressure when the kernel's memory `full` avg10
		 * stall percentage (the service cgroup's `memory.pressure`) reaches this
		 * value - time in which every non-idle task stalled on memory at once
		 * (thrash), which fires meaningfully earlier than an OOM-adjacent
		 * heap ratio. Set to `false` to disable.
		 *
		 * @default 15
		 */
		psiMemoryFull?: number | false;

		/**
		 * Trigger `'PSI'` pressure when the kernel's io `full` avg10 stall
		 * percentage (the service cgroup's `io.pressure`) reaches this value.
		 * Set to `false` to disable.
		 *
		 * @default 50
		 */
		psiIoFull?: number | false;

		/**
		 * Trigger `'CPU_QUOTA'` pressure when the container's CFS quota held
		 * the process suspended for at least this fraction of the sample
		 * window (from cgroup `cpu.stat` throttled-time deltas; v1 and v2
		 * layouts both supported). A quota-throttled worker is not merely
		 * contended - it is periodically STOPPED - so this is a distinct,
		 * higher-precedence signal than PSI. Active only inside a
		 * quota-limited cgroup. Set to `false` to disable.
		 *
		 * @default 0.25
		 */
		cpuThrottledRatio?: number | false;
	};

	/**
	 * Posture push-export (opt-in): listen on a local stream socket (a unix
	 * domain socket path, or a `\\.\pipe\...` named pipe on Windows) and push
	 * the live protection posture as newline-delimited JSON -
	 * `{"v":1,"posture":"elevated","reason":"PSI","value":0.83,"psi":{...},"cpuThrottle":{...}}` -
	 * to every connected consumer: once on connect, once on every posture or
	 * reason transition, and once per 1 Hz pressure sample (the steady cadence
	 * doubles as a liveness signal - silence means the adapter is gone). Built
	 * for an external edge-defense daemon or watchdog that wants the app's
	 * load state without speaking its protocol. Local-only and payload-free.
	 *
	 * With `workers` configured the line describes the DEPLOYMENT: one socket
	 * cannot have several owners, so each worker reports inward and the primary
	 * serves the highest posture any worker is in, carrying that worker's own
	 * `reason` and pressure numbers, plus a `workers` count of the threads it
	 * summarizes. A worker that exits is dropped rather than remembered. A
	 * single-process deployment is unchanged and carries no `workers` field.
	 *
	 * @example
	 * ```js
	 * adapter({ websocket: { postureExport: '/run/app/posture.sock' } });
	 * ```
	 */
	postureExport?: string | { path: string } | false;

	// - Security and policy opt-ins -------------------------------------------

	/**
	 * Allow wire-level subscribes to `__`-prefixed topics. Default `false`:
	 * the server rejects any `subscribe` / `subscribe-batch` whose topic
	 * starts with `__` (those are framework-internal channels for signals,
	 * presence, replay, etc.). Set `true` only for advanced apps that
	 * intentionally route public topics through the `__` prefix.
	 *
	 * Server-side `platform.subscribe(ws, '__signal:userId')` and the like
	 * always work because the block is on the wire layer only.
	 *
	 * @default false
	 */
	allowSystemTopicSubscribe?: boolean;

	/**
	 * Require wire-subscribe authorization. When `true`, a client-initiated `subscribe`
	 * / `subscribe-batch` frame is honored only for a topic the server already
	 * authorized for that connection via `platform.subscribe` (recorded in its
	 * subscription set), unless the app exports its own `subscribe` /
	 * `subscribeBatch` hook - in which case that hook decides every topic.
	 * Set `'strict'` for a hybrid framework/app: every topic must already have
	 * a server grant AND the application hook must allow it. This preserves the
	 * legacy `true` contract while preventing a permissive hybrid hook from
	 * bypassing a framework's tenant or room grant.
	 *
	 * This closes the bypass where a client names a topic it was never granted
	 * (a private room, another tenant's channel) and receives its fan-out,
	 * because the server-side guard ran only on the server-initiated subscribe,
	 * not the client's wire frame. Server-side `platform.subscribe` is the
	 * trusted grant-establishing path and is never gated by this.
	 * `platform.checkSubscribe(ws, topic, { requireGrant: true })` - the gate
	 * `presence.sync` and `cursor.snapshot` run - requires confirmed base-topic membership
	 * whenever wire authorization is armed or the app exports an authorization hook. A held topic must pass the
	 * hook chain, so those snapshot lanes cannot bypass tenant isolation
	 * either. (`presence.join` is invoked by the app from its own already
	 * gated subscribe path and is not covered by this.) A framework whose subscriptions
	 * are all server-initiated (svelte-realtime) arms this automatically via
	 * `platform.authorizeWireSubscribe()`; direct adapter apps set it here.
	 * The Vite dev server reads it from here unless `uws()` sets its own.
	 *
	 * By default an `upgrade` hook without an application `subscribe` or
	 * `subscribeBatch` hook requires server grants. Plugin side effects do
	 * not count as authorization. Set `false` to allow public topics.
	 * Without any of these hooks or an explicit policy, topics are public
	 * and the server warns once at startup.
	 */
	authorizeWireSubscribe?: boolean | 'strict';

	/**
	 * Allow non-ASCII characters in wire-submitted topic names. Default
	 * `false`: only printable ASCII (0x20-0x7E) excluding `"` and `\` is
	 * accepted, blocking line separators (U+2028/U+2029), bidirectional
	 * overrides (U+202E), the byte-order mark, and other surprise runes
	 * that survive the wire and confuse log dashboards / admin UIs.
	 *
	 * Always-illegal `"` and `\` remain rejected even with this set.
	 *
	 * @default false
	 */
	allowNonAsciiTopics?: boolean;

	/**
	 * Require an `Origin`-equivalent header on the `/__ws/auth` POST
	 * endpoint (CSRF defense). When `true`, `Sec-Fetch-Site: cross-site` is
	 * refused; a request with an `Origin` passes only when that origin
	 * passes `allowedOrigins`; one without passes under `allowedOrigins:
	 * '*'`, with `Sec-Fetch-Site: same-origin`, or, when `Sec-Fetch-Site` is
	 * absent, with `x-requested-with: XMLHttpRequest`, which the adapter
	 * client always stamps.
	 *
	 * Set `false` to accept native (non-browser) clients that send neither.
	 * A request that names an `Origin` still has to pass `allowedOrigins`, and
	 * `Sec-Fetch-Site: cross-site` without an `Origin` is refused. List the
	 * origin of a webview or of a page on another site that uses the endpoint.
	 *
	 * @default true
	 */
	authPathRequireOrigin?: boolean;

	/**
	 * Apply dynamic compression to responses for credentialed
	 * requests (those carrying `Cookie` or `Authorization`). Default
	 * `false` defends against the [BREACH](https://en.wikipedia.org/wiki/BREACH)
	 * attack (compressed length leaks attacker-influenced reflected
	 * input alongside a secret in the page body).
	 *
	 * Set `true` only after auditing the page surface for BREACH
	 * defenses (random per-response masking, prefix randomization, no
	 * secrets reflected with attacker input). Build-time precompressed
	 * static files are unaffected.
	 *
	 * @default false
	 */
	compressCredentialedResponses?: boolean;

	/**
	 * Restore the previous warn-only behavior when `allowedOrigins:
	 * 'same-origin'` is paired with no fronting trust (no `ORIGIN` env,
	 * no `HOST_HEADER` env, no native TLS, no `upgrade()` hook). Default
	 * `false`: the runtime throws at startup because the same-origin
	 * check then compares two attacker-controlled headers.
	 *
	 * Set `true` only when the deployment context has been independently
	 * audited; pin the deployment shape first (`ORIGIN`, `HOST_HEADER`,
	 * native TLS, or an `upgrade()` hook).
	 *
	 * @default false
	 */
	unsafeSameOriginWithoutHostPin?: boolean;
}

// - User's WebSocket handler module exports ---------------------------------

/**
 * Options accepted by `authenticateCookies.set()` and `.delete()`. Matches the
 * shape SvelteKit uses for `cookies.set()`.
 */
export interface CookieSerializeOptions {
	/** Required by `authenticateCookies.set()` and `.delete()`. */
	path: string;
	domain?: string;
	/** A finite Date; native UTC formatting ignores instance method overrides. */
	expires?: Date;
	/** In seconds. */
	maxAge?: number;
	/** Defaults to `true`. */
	httpOnly?: boolean;
	/** Defaults to `true`, except on plain HTTP at `localhost`. */
	secure?: boolean;
	partitioned?: boolean;
	/** Defaults to `'lax'`. Set to `false` to omit the attribute. */
	sameSite?: 'strict' | 'lax' | 'none' | boolean;
	/** Defaults to `true`. Set to `false` to skip URI-encoding the value. */
	encode?: boolean;
}

/**
 * SvelteKit-like cookies API available inside the `authenticate` hook.
 * Mutations via `.set()` and `.delete()` become `Set-Cookie` headers on the
 * HTTP response returned from the endpoint.
 */
export interface AuthenticateCookies {
	get(name: string): string | undefined;
	getAll(): Record<string, string>;
	set(name: string, value: string, options: CookieSerializeOptions): void;
	delete(name: string, options: CookieSerializeOptions): void;
}

/**
 * Live context passed to a custom `waitingRoom.template`. All numeric fields
 * are UX estimates surfaced for the holding page, never an admission input.
 */
export interface WaitingRoomContext {
	/** Rolling count of poll requests over two poll intervals. Repeated requests each count; not unique visitors or an admission input. */
	queueDepth: number;
	/** Poll count projected at a nominal one slot per second; not a measured wait or an admission input. */
	estimatedSeconds: number;
	/** Configured page poll cadence in ms. */
	pollIntervalMs: number;
	/** Configured base for the jittered Retry-After in seconds. */
	retryAfterSeconds: number;
	/** The poll endpoint path the page should fetch. */
	admitCheckPath: string;
	/** Configured application name, or an empty string when omitted. */
	appName: string;
	/** Configured service-status URL, or an empty string when omitted. */
	statusUrl: string;
	/** Configured support URL, or an empty string when omitted. */
	supportUrl: string;
	/** Configured incident reference, or an empty string when omitted. */
	incidentId: string;
}

/** Synchronous request facade passed to a waiting-room renderer module. */
export interface WaitingRoomRequestContext {
	/** Uppercase request method. */
	readonly method: string;
	/** Path plus query string for the holding-page request. */
	readonly url: string;
	/** Case-insensitive request-header lookup; absent headers return `null`. */
	readonly headers: {
		get(name: string): string | null;
	};
}

/** Per-request context passed to a locale-aware waiting-room renderer. */
export interface WaitingRoomRendererContext extends WaitingRoomContext {
	readonly request: WaitingRoomRequestContext;
}

/**
 * One accessible document baseline for every custom waiting path.
 *
 * At runtime `body` is parsed and validated for a doctype; valid
 * `html[lang]` and `html[dir]`; non-empty title and body; exposed main
 * landmark and non-empty status live region; and an exposed enabled named recovery
 * control or non-empty safe link. Comments and hidden, inert, template, script,
 * and style subtrees cannot satisfy the contract. Renderer `lang` and
 * `dir` are authoritative and are applied before that validation.
 */
export interface AccessibleWaitingDocument {
	/**
	 * A full HTML document containing an `<html>` element. This is trusted
	 * application HTML; escape every request/configuration value you interpolate.
	 */
	body: string;
	/** Valid BCP 47 language tag; emitted as `Content-Language` and `html[lang]`. */
	lang: string;
	/** Document direction; emitted as `html[dir]`. */
	dir: 'ltr' | 'rtl' | 'auto';
	/**
	 * Optional extra response headers. Adapter-owned framing, cache, language,
	 * and variation headers and the transport-owned `Date` cannot be
	 * overridden; a renderer that sets them falls back to the built-in page.
	 */
	headers?: Record<string, string>;
}

/** Compatibility name for the document returned by a waiting-room renderer. */
export interface WaitingRoomRendererResult extends AccessibleWaitingDocument {}

/** Synchronous build-bundled renderer for a localized waiting-room document. */
export type WaitingRoomRenderer = (
	context: WaitingRoomRendererContext
) => AccessibleWaitingDocument;

/**
 * Minimal registry contract for the `metrics` option: the subset of a
 * Prometheus-style registry the adapter calls. The `createMetrics()` registry
 * from `svelte-adapter-uws-extensions/prometheus` satisfies it as-is (and
 * owns naming concerns like a global prefix); any object with the same shape
 * works. Registration must be idempotent per name if the registry is shared
 * across consumers.
 */
export interface MetricsRegistry {
	counter(
		name: string,
		help: string,
		labelNames?: string[]
	): {
		/**
		 * Increment the counter. `value` defaults to 1; a registry that ignores it
		 * will under-count any metric the runtime increments in bulk (the relay-gap
		 * counter reports FRAMES lost, not incidents), so implement it.
		 */
		inc(labels?: Record<string, string>, value?: number): void;
	};
	gauge(
		name: string,
		help: string
	): {
		set(value: number): void;
		/**
		 * Remove this gauge's sample when its source becomes unavailable.
		 * Optional. Without it, a cgroup-only heap_used_ratio is omitted from
		 * this registry; a permanent engine ceiling remains supported.
		 */
		remove?(): void;
	};
	/**
	 * Observe a distribution. Optional: the adapter registers no histogram
	 * today, so a registry without this method satisfies the contract and
	 * nothing breaks.
	 *
	 * It is declared because a registry that omits it cannot be TOLD what
	 * buckets to use, and a duration histogram is worthless with the wrong
	 * ones. Bucket bounds are the caller's to choose and are always in the
	 * metric's own unit.
	 *
	 * Unit convention: durations are `seconds`, named with a `_seconds`
	 * suffix, with bucket bounds written as fractions of a second
	 * (`0.001`, `0.005`, `0.01`, ...). Milliseconds are not used in a metric
	 * name or value even where the source clock reports them, so a bound
	 * always reads in the same unit as the sample. Sizes are `bytes` with a
	 * `_bytes` suffix. A histogram of sub-second work whose buckets start at
	 * `1` records every sample in the first bucket and measures nothing.
	 */
	histogram?(
		name: string,
		help: string,
		options?: { labelNames?: string[]; buckets?: number[] }
	): { observe(labels?: Record<string, string>, value?: number): void };
	/**
	 * Render all metrics in Prometheus text exposition format. Present on the
	 * `createMetrics()` registry from `svelte-adapter-uws-extensions/prometheus`;
	 * optional here because the adapter itself only ever calls `counter`/`gauge`.
	 * Read it from a scrape route via `platform.metrics`.
	 *
	 * NOT required for `platform.metricsSnapshot()`, which is built from the
	 * values the adapter wrote rather than from rendered text.
	 */
	serialize?(): string;
}

/**
 * Context passed to the `upgrade` handler.
 */
export interface UpgradeContext {
	/** Request headers (all lowercase keys). */
	headers: Record<string, string>;
	/** Parsed cookies from the Cookie header. */
	cookies: Record<string, string>;
	/** The request URL path, including query string if present (e.g. '/ws?token=abc'). */
	url: string;
	/**
	 * Client IP address (honoring `ADDRESS_HEADER` / `XFF_DEPTH`). Canonical:
	 * an IPv4 client is a dotted quad even on a dual-stack listener, IPv6 is
	 * RFC 5952 compressed lowercase. SSR `event.getClientAddress()`, the
	 * `authenticate` event and `userData.remoteAddress` report the same string.
	 */
	remoteAddress: string;
	/**
	 * Per-connection correlation id. Reads `X-Request-ID` from the upgrade
	 * request when present (sanitized; printable ASCII, max 128 chars), else
	 * a fresh UUID. Stamped once at upgrade and reused for every WS hook on
	 * this connection (`platform.requestId` matches in `open`, `message`,
	 * `subscribe`, `drain`, `close`, etc.).
	 */
	requestId: string;
	/** Validated W3C context active for this upgrade, or null when tracing is disabled. */
	traceContext: TraceContext | null;
}

/**
 * Context passed to the optional `authenticate` handler.
 *
 * `authenticate` runs as a normal HTTP POST before the WebSocket upgrade, so
 * any `Set-Cookie` headers from `cookies.set()` ride on a standard response
 * and work behind every proxy (unlike `Set-Cookie` on the 101 upgrade, which
 * Cloudflare Tunnel and some other strict edge proxies silently drop).
 */
export interface AuthenticateContext {
	/** The incoming request (standard `Request` object, with body). */
	request: Request;
	/** Request headers (all lowercase keys). */
	headers: Record<string, string>;
	/** SvelteKit-like cookies API. Mutations become Set-Cookie on the response. */
	cookies: AuthenticateCookies;
	/** The request URL path, including query string if present. */
	url: string;
	/**
	 * Client IP address (honoring `ADDRESS_HEADER` / `XFF_DEPTH`), in the same
	 * canonical spelling as SSR `event.getClientAddress()` and the `upgrade`
	 * context: a dotted quad for an IPv4 client, RFC 5952 text for IPv6.
	 */
	remoteAddress: string;
	/** Shorthand for returning `remoteAddress`. Matches the SvelteKit event shape. */
	getClientAddress: () => string;
	/** The platform API (publish, send, topic helpers, etc.). */
	platform: Platform;
}

/**
 * Context passed to the `open` handler.
 */
export interface OpenContext {
	/** The platform API - publish, send, topic helpers, etc. */
	platform: Platform;
	/**
	 * The exact `message` function mounted on the final handler object, captured
	 * before `open` runs and before any client frame is dispatched. `undefined`
	 * when the handler has no message hook.
	 *
	 * Composition layers can use this function's identity to select a fixed
	 * policy from their own registry without relying on `this` or a later message
	 * invocation. The attestation proves identity only: an unregistered wrapper
	 * does not inherit its delegate's policy and must fail closed when a fixed
	 * policy is required. The property is read-only on the context object.
	 *
	 * This same reference handles subsequent ordinary and decoded cursor messages
	 * on the connection, even if the handler object or a live export changes after
	 * open. Reading a throwing getter is contained as connection setup failure.
	 */
	readonly message?: WebSocketHandler<any>['message'];
}

/**
 * Context passed to the `drain` handler.
 */
export interface DrainContext {
	/** The platform API - publish, send, topic helpers, etc. */
	platform: Platform;
}

/**
 * Context passed to the `message` handler.
 */
export interface MessageContext {
	/** Raw message data, or UTF-8 JSON materialized on first read for a decoded compact cursor move. */
	data: ArrayBuffer;
	/** Whether the logical hook message is binary. Decoded compact cursor moves enter as JSON messages. */
	isBinary: boolean;
	/**
	 * The JSON-parsed envelope, when the adapter parsed the frame for
	 * control-message routing (subscribe / unsubscribe / hello / resume /
	 * reply / subscribe-batch) but no control type matched.
	 *
	 * Plugin-layer JSON envelope dispatchers (e.g. svelte-realtime's
	 * `createMessage({ onJsonMessage })`) consume this directly instead of
	 * re-running `TextDecoder + JSON.parse` on every frame. A decoded
	 * `cursor.move:1` frame also supplies its logical `{ type: 'cursor', topic, data }`
	 * envelope here, with `isBinary: false`.
	 *
	 * For ordinary frames, this is `undefined` when:
	 * - the frame is binary (`isBinary === true`), or
	 * - the frame did not start with `{"type":` (8-byte compact prefix), or
	 * - the frame was larger than 8 KiB, or
	 * - `JSON.parse` threw, or
	 * - the parsed value was not a plain object (null / array / primitive).
	 *
	 * The adapter's `websocket.maxPayloadLength` (default 1 MB) is the
	 * structural ceiling for frame size; this field adds no separate cap.
	 */
	msg?: any;
	/** The platform API - publish, send, topic helpers, etc. */
	platform: Platform;
}

/**
 * Context passed to the `close` handler.
 *
 * The `id` / `duration` / `messagesIn` / `messagesOut` / `bytesIn` /
 * `bytesOut` fields are populated only when a `close` hook is exported
 * - the adapter skips the per-connection counter bookkeeping otherwise
 * to keep the hot path zero-cost for stats-uninterested apps.
 */
export interface CloseContext {
	/** The WebSocket close code. */
	code: number;
	/** The close reason (as ArrayBuffer). */
	message: ArrayBuffer;
	/**
	 * True when the connection closed with code 4410, which the bundled client
	 * sends for `close({ leave: true })`: the user left on purpose, as opposed
	 * to a dropped network path or a page entering the back/forward cache
	 * (1000). It is the client's statement, so use it only to make a departure
	 * take effect sooner, never to grant anything. Whether per-user state may
	 * outlive this close is `mayHoldAfterClose(ctx)` from
	 * `svelte-adapter-uws/connection`, which reads `code` and `leave` together.
	 */
	leave: boolean;
	/** Present only when the native runtime issued this 1013 to recover a resume or relay gap. */
	recovery?: true;
	/** The platform API - publish, send, topic helpers, etc. */
	platform: Platform;
	/**
	 * Topics this connection was subscribed to via the client store's
	 * subscribe/unsubscribe protocol. Does not include topics subscribed
	 * via manual `ws.subscribe()` calls in server hooks. `ws.getTopics()` and
	 * `ws.isSubscribed()` throw in this hook, as the connection has closed.
	 */
	subscriptions: Set<string>;
	/**
	 * Per-connection session id, the same UUID announced to the client
	 * in the `welcome` envelope. Useful for correlating server logs with
	 * a specific socket lifecycle.
	 */
	id?: string;
	/** Connection lifetime in milliseconds (open -> close). */
	duration?: number;
	/** Count of incoming messages from the client over the connection. */
	messagesIn?: number;
	/**
	 * Count of direct outgoing messages to this specific connection
	 * (welcome, subscribe acks, replies, `platform.send`,
	 * `platform.sendCoalesced`, matched `platform.sendTo`).
	 *
	 * Topic-broadcast `platform.publish()` fan-out is **not** counted
	 * because uWS does the dispatch in C++ and per-recipient byte
	 * accounting would defeat the fast path. For aggregate publish-rate
	 * pressure use `platform.pressure.publishRate` instead.
	 */
	messagesOut?: number;
	/** Total bytes received over the connection. */
	bytesIn?: number;
	/**
	 * Total sent directly to this connection (same caveat as `messagesOut`):
	 * binary frames in bytes, text frames in UTF-16 code units - the `length`
	 * JavaScript reports, which equals the UTF-8 byte count for ASCII and
	 * undercounts non-ASCII text. An exact UTF-8 count costs a scan of every
	 * frame on every send (about 28 ns for a 90-character envelope, 140 ns for
	 * 400, measured), which this per-send stat does not pay; the same unit
	 * `topicPublishBytesPerSec` uses.
	 */
	bytesOut?: number;
}

/**
 * Context passed to the subscription hooks.
 */
export interface SubscribeContext {
	/** The platform API - publish, send, topic helpers, etc. */
	platform: Platform;
	/** The original wire topic passed to a single-topic authorization hook. */
	wireTopic?: string;
	/** Original wire topics in the same order as the batch's logical topics, when supplied. */
	wireTopics?: readonly string[];
	/** Observer authorization check. Skip joins and other subscription side effects. */
	authorizationOnly?: true;
}

/**
 * Canonical reasons for a `subscribe-denied` ack. The `subscribe` hook
 * may return any of these strings, or any other string (forwarded
 * verbatim to the client). The framework also emits `'INVALID_TOPIC'`
 * automatically when a client sends a malformed topic.
 *
 * - `'UNAUTHENTICATED'` - no valid session / user identity.
 * - `'FORBIDDEN'` - user is identified but not authorised for the topic.
 * - `'INVALID_TOPIC'` - topic failed wire-protocol validation
 *   (length / control chars). Emitted by the framework, not the hook.
 * - `'INTERNAL_ERROR'` - the subscribe or subscribeBatch hook threw or
 *   rejected. Clients can opt into bounded retries with
 *   `retryDenied: ['INTERNAL_ERROR']`.
 * - `'RATE_LIMITED'` - a per-connection subscribe bound tripped. Emitted by
 *   the framework for the landed-subscription cap, and for the in-flight
 *   authorization cap - the count of attempts currently parked in their
 *   (possibly async) hook await; an attempt refused there never reaches the
 *   hook. Hooks may also return it for their own rate policies. Settled
 *   attempts free the in-flight budget, and the stock client re-sends a
 *   topic refused for this reason on a short jittered delay, so the
 *   condition resolves without application code.
 */
export type SubscribeDenialReason =
	| 'UNAUTHENTICATED'
	| 'FORBIDDEN'
	| 'INVALID_TOPIC'
	| 'INTERNAL_ERROR'
	| 'RATE_LIMITED';

/**
 * The client-driven relay lane (the `game` lane; see `platform.grantPublish`).
 *
 * Client -> server: `{ type: 'game', event, data, id? }`. There is NO
 * client-supplied topic - the server derives it from the connection's publish
 * grant, so a client can never publish to a room it was not granted. `event` is
 * a string; `data` is arbitrary JSON; `id` is an optional client-chosen input
 * id (number or string) echoed to the other receivers for input ordering /
 * prediction-reconcile.
 *
 * Server -> the room (fan-out): the standard `{ topic, event, data, seq }`
 * envelope with `id` echoed when the sender supplied one. The SENDER is excluded
 * (it already holds its own input and predicts locally). `seq` is a monotonic
 * per-room counter stamped by the home worker.
 *
 * Server -> the sender, on an ungranted or malformed frame:
 * `{ type: 'game-denied', reason, id? }` (a valid `id` is echoed when present).
 */
export interface GameFrame {
	type: 'game';
	event: string;
	data?: unknown;
	id?: number | string;
}

/**
 * The `game-denied` ack sent back to the SENDER of a rejected `game` frame.
 *
 * - `'FORBIDDEN'` - the connection holds no publish grant (never granted, or
 *   revoked). Grant one with `platform.grantPublish(ws, topic)`.
 * - `'INVALID'` - a supplied id must be a finite number or a string. An invalid
 *   id is omitted from the denial. A granted frame also receives this denial if
 *   its payload cannot be serialized or its event is not a valid string name
 *   (empty, over 256 UTF-16 code units, or containing a quote, backslash, code
 *   unit below U+0020 or unpaired surrogate), and without an `id` if it is a
 *   binary frame of 8,192 bytes or more, or one whose shapes repeat more than
 *   262,144 letters of property names. No room seq is consumed.
 */
export type GameDenialReason = 'FORBIDDEN' | 'INVALID';

export interface GameDeniedFrame {
	type: 'game-denied';
	reason: GameDenialReason;
	id?: number | string;
}

/**
 * Context passed to the `resume` handler.
 *
 * Fired when a reconnecting client presents the session id from its
 * previous connection plus the per-topic seq numbers it last saw. Use
 * this to fill the disconnect gap, typically by calling
 * `replay.replay(ws, topic, sinceSeq, platform)` per entry.
 */
export interface ResumeContext {
	/**
	 * On the whole-session `resume` frame, the session id the client presents
	 * from the welcome envelope of its previous connection; on a resubscribe
	 * carrying `recover`, this connection's own session id. A presented id is
	 * not verified: use it to correlate sessions, never as an identity or an
	 * authorization.
	 */
	sessionId: string;
	/**
	 * Highest seq the client saw per topic before disconnecting. Topics the
	 * client never received a message for are absent. Pass each
	 * `(topic, sinceSeq)` to your replay buffer.
	 *
	 * The topics are named by the client. On a resubscribe carrying an
	 * explicit `recover`, each topic has passed that subscribe's authorization
	 * and carries a non-negative integer offset. On the whole-session `resume`
	 * frame, which subscribes nothing, every served value and every deferred
	 * offset kept for a later subscribe is validated as a non-negative safe
	 * integer (entries with strings, floats, negative numbers, objects,
	 * `null`, or unsafe integers are filtered out before the hook runs); each
	 * served key is a topic the connection already holds or, with no
	 * authorization in force (no truthy `subscribe` / `subscribeBatch` export,
	 * `authorizeWireSubscribe` off, and the connection was not admitted by an
	 * `upgrade` hook with `authorizeWireSubscribe` unset), any well-formed
	 * topic other than a plugin channel such as `__group:*` it does not hold.
	 * Under an authorization the other topics are kept: the next subscribe
	 * frame naming one takes it, and recovers it only when that frame carries a
	 * `ref` and no `recover` field and is allowed (a `RATE_LIMITED` or
	 * `BATCH_OVERFLOW` refusal leaves it kept for the retry); your subscribe
	 * hook is not run for the frame. A refused topic is absent here and the
	 * client was told (`__replay:{topic}` `denied` on the whole-session frame,
	 * `subscribe-denied` on a resubscribe). If no topics remain in
	 * `lastSeenSeqs` on a whole-session `resume` frame, the `resume` hook is
	 * not called and the server still answers with `resumed`.
	 */
	lastSeenSeqs: Record<string, number>;
	/**
	 * Generation the client last saw per topic, for topics that are also
	 * in `lastSeenSeqs`. Compare each to `platform.topicEpoch(topic)`: on a
	 * match the client's offset is valid and you gap-fill as usual; on a
	 * mismatch the topic's seq space reset since the client last saw it
	 * (a restart, or a per-topic authority bump), so re-read it from the
	 * source of truth instead of replaying a reset space against a stale
	 * offset. Absent (the field omitted on the wire) for a client that
	 * never received an epoch; absence is treated as a match.
	 */
	lastSeenEpochs?: Record<string, number>;
	/** The platform API - publish, send, topic helpers, etc. */
	platform: Platform;
}

/**
 * A connection's server-resolved attribution (declared with its reader in
 * `svelte-adapter-uws/connection`, whose types import nothing, so the
 * browser client's types can share the close contract declared there).
 */
export type { Attribution } from './connection.js';

// Keep the synchronous signature separate so callbacks with an ignored
// return value (such as the revocation registry's boolean open) still fit.
type SocketHook<UserData, Context> =
	| ((ws: WebSocket<UserData>, ctx: Context) => void)
	| ((ws: WebSocket<UserData>, ctx: Context) => Promise<void>);

/**
 * Shape of the user's WebSocket handler module.
 *
 * Create a file (e.g. `src/lib/server/websocket.js`) and export any
 * of these functions. All are optional - the built-in handler already
 * handles subscribe/unsubscribe for the client store.
 *
 * Every hook receives `(ws, context)` where context always includes `platform`
 * plus any hook-specific fields. This gives you full access to publish, send,
 * and topic helpers directly in your WebSocket hooks.
 *
 * @example
 * ```js
 * // src/hooks.ws.js - auto-discovered, no config needed
 *
 * export async function upgrade({ cookies }) {
 *   if (!cookies.session_id) return false; // reject with 401
 *   const user = await validateSession(cookies.session_id);
 *   if (!user) return false;
 *   return { userId: user.id }; // attach data to socket
 * }
 *
 * export function open(ws, { platform }) {
 *   // Clients behind an upgrade hook can join only the topics granted here
 *   platform.subscribe(ws, `user:${ws.getUserData().userId}`);
 *   platform.topic('users').increment();
 * }
 *
 * export function close(ws, { platform }) {
 *   platform.topic('users').decrement();
 * }
 * ```
 */
export interface WebSocketHandler<UserData = unknown> {
	/**
	 * Optional HTTP preflight that runs before the WebSocket upgrade.
	 *
	 * Recommended for any flow that needs to refresh a session cookie on WS
	 * connect. Returning cookies from this hook goes out via a standard HTTP
	 * response, which works behind every proxy. Setting `Set-Cookie` on the
	 * 101 upgrade response (via `upgradeResponse()`) is silently dropped by
	 * Cloudflare Tunnel and some other strict edge proxies.
	 *
	 * Triggered by the client store via `connect({ auth: true })`, which
	 * POSTs to `/__ws/auth` (configurable via `websocket.authPath`) before
	 * opening every WebSocket - including after reconnects.
	 *
	 * Return values:
	 * - `undefined` / `void` - success, responds 204 with any cookies set via `cookies.set()`.
	 * - `false` - respond 401 Unauthorized.
	 * - `Response` - use the returned response directly; any `cookies.set()` calls are merged in.
	 *
	 * May be async.
	 *
	 * @example
	 * ```js
	 * export function authenticate({ cookies }) {
	 *   const session = validateSessionToken(cookies.get('session'));
	 *   if (!session) return false;
	 *   cookies.set('session', renewSession(session), {
	 *     httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 60 * 60 * 24 * 7
	 *   });
	 * }
	 * ```
	 */
	authenticate?: (ctx: AuthenticateContext) =>
		| Response | false | void
		| Promise<Response | false | void>;

	/**
	 * Called once after the listen socket is bound and before any
	 * `upgrade` / `open` / `message` hooks fire. Use this to capture
	 * `platform` at boot time - the canonical entry point for cron
	 * registration, warmup tasks, scheduled metrics dumps, external
	 * pubsub bridge setup, or any "I need platform before the first
	 * connection" pattern.
	 *
	 * Async-allowed. The adapter awaits the returned promise before
	 * `start()` resolves (production) or `createTestServer()` resolves
	 * (test harness). Connections accepted at the kernel level during a
	 * slow async init queue until init resolves - but `open` / `message`
	 * hooks for those queued connections may run concurrently with the
	 * tail of init's execution. For most "capture platform" patterns the
	 * race is harmless (writes are idempotent); use synchronous init or
	 * an app-level ready-gate if strict ordering matters.
	 *
	 * **Per-worker firing in clustered mode.** Each worker process calls
	 * `start()` and fires `init` independently. An app running with N
	 * workers will see N `init` calls - one per worker. Do not assume
	 * singleton semantics; if you need a singleton (e.g. a single cron
	 * publisher across the cluster), layer leader election on top.
	 *
	 * Throws re-throw to the caller: boot failure should be loud. The
	 * `start()` promise rejects, the index.js entrypoint logs it, and the
	 * process crashes - which is the right behavior for a server that
	 * cannot complete its boot work.
	 *
	 * **A stop meanwhile.** On `SIGTERM` or `SIGINT` the built server waits up
	 * to 5 seconds for a running `init`, at most half of `SHUTDOWN_TIMEOUT`, and
	 * then stops without it. `shutdown` and `dispose` do not run then. Register
	 * the cleanup of what `init` has already opened with `onShutdown()` from
	 * `svelte-adapter-uws/shutdown`: it also runs when `init` never finishes.
	 *
	 * @example
	 * ```js
	 * // hooks.ws.js
	 * let ticks = 0;
	 * let timer;
	 *
	 * export function init({ platform }) {
	 *   // Publish without waiting for the first WebSocket connection. Every worker
	 *   // runs this timer, for its own connections only.
	 *   timer = setInterval(() => {
	 *     platform.publish('clock', 'tick', ++ticks, { relay: false, seq: false });
	 *   }, 1000);
	 * }
	 * ```
	 *
	 * An app with svelte-realtime exports the `init` and `shutdown` that its
	 * `realtime()` returns, and calls them from its own hook when it needs both.
	 *
	 * **`workerData`** is whatever the `websocket.primaryInit` module returned,
	 * replayed identically to every worker (and every respawn) - the cross-worker
	 * shared memory (a `SharedArrayBuffer`, rings, a `MessagePort`) seeded once in
	 * the primary thread before any worker spawned. It is `null` in single-process
	 * mode and when no `primaryInit` is configured. A dedicated compute worker
	 * (`websocket.workers.compute`) also fires `init` with `workerData` but never
	 * binds a listen socket.
	 */
	init?: (ctx: { platform: Platform; workerData: any }) => void | Promise<void>;

	/**
	 * Called once during graceful shutdown, before the listen socket is
	 * closed and before existing WebSocket connections are kicked. Not called
	 * when `init` has not finished or has thrown. Use
	 * this for app-level teardown that needs `platform` - cron drain,
	 * last metrics dump, external pubsub bridge teardown, queue flush.
	 *
	 * Async-allowed, and awaited before the listen socket closes - but only
	 * until the shutdown budget is spent. `SHUTDOWN_TIMEOUT` (seconds,
	 * default `30`) bounds the whole shutdown sequence, this hook included:
	 * when it expires the adapter logs that the hook did not settle and
	 * closes anyway. The hook itself is not interrupted (user code cannot
	 * be), it simply stops holding the close path, so work still running
	 * past that point may be lost. `SHUTDOWN_TIMEOUT=0` is the no-budget
	 * spelling: the await is unbounded and a wedged hook holds the process
	 * until something kills it.
	 *
	 * Throws are logged and ignored: shutdown is best-effort and the
	 * adapter cannot refuse to stop. If your teardown is strictly required,
	 * surface its failure via your own logging / alerting before the
	 * adapter logs it.
	 *
	 * The context carries the budget so a hook can honour it rather than be
	 * cut off by it:
	 *
	 * - `reason` - what started the shutdown (`'SIGTERM'`, `'SIGINT'`, or
	 *   `'shutdown'` for a programmatic close).
	 * - `signal` - aborts when the budget is spent, so a flush can stop
	 *   cleanly at a consistent point. `null` when no budget is configured.
	 * - `deadline` - wall-clock epoch ms the budget expires at, to compare
	 *   against your own `Date.now()`. `null` when no budget is configured.
	 *
	 * The three budget fields are OPTIONAL because one surface does not have
	 * them: the `vite dev` plugin fires this hook with `platform` alone. A
	 * dev server has no shutdown budget to report, so read them with a
	 * default (`signal ?? null`) if your hook must also run under dev. The
	 * built server and `createTestServer` both pass all four.
	 *
	 * Per-worker firing in clustered mode, same as `init`. Each worker
	 * fires `shutdown` independently when it receives the shutdown signal.
	 *
	 * @example
	 * ```js
	 * // hooks.ws.js
	 * import { writeFile } from 'node:fs/promises';
	 *
	 * // With the `init` example above.
	 * export async function shutdown({ signal }) {
	 *   clearInterval(timer);
	 *   // The last write gives up when the shutdown budget is spent.
	 *   await writeFile('ticks.txt', String(ticks), { signal: signal ?? undefined });
	 * }
	 * ```
	 */
	shutdown?: (ctx: {
		platform: Platform;
		reason?: string | null;
		signal?: AbortSignal | null;
		deadline?: number | null;
		/** Set when the handler exports `dispose`: leave that part to it. */
		deferDispose?: true;
	}) => void | Promise<void>;

	/**
	 * Called once after `shutdown`, when every `close` hook has finished, with the
	 * promise it returned, and the requests in flight are done, before the
	 * `sveltekit:shutdown` listeners.
	 * Use it for what those still need: a message bus, a presence registry, a
	 * store of sessions. Same context, budget and error handling as `shutdown`.
	 *
	 * With this export the context of `shutdown` carries `deferDispose: true`.
	 */
	dispose?: (ctx: {
		platform: Platform;
		reason?: string | null;
		signal?: AbortSignal | null;
		deadline?: number | null;
	}) => void | Promise<void>;

	/**
	 * Called during the HTTP upgrade handshake.
	 *
	 * - Return an object to accept - it becomes `ws.getUserData()`. Top-level `__proto__` and native WebSocket method names are dropped.
	 * - Return the result of `upgradeResponse()` directly to set handshake headers. A plain object's `__upgradeResponse` key is ordinary user data.
	 * - Return `false` to reject with 401.
	 * - `null`, `undefined`, `0`, `NaN` and `''` reject with 401 as well, bare or as the user data of `upgradeResponse()`. They are what a lookup that found nobody answers. Return `{}` to accept a visitor without user data.
	 * - Return a `Response` to reject with its status, headers and body. The connection is never opened, whatever the status.
	 * - Throw, or return an `Error`, to reject with 500.
	 * - Omit this export to accept all connections with `{}` as user data.
	 *
	 * May be async.
	 */
	upgrade?: (ctx: UpgradeContext) =>
		| UserData | false | Response
		| ReturnType<typeof upgradeResponse<UserData>>
		| Promise<UserData | false | Response | ReturnType<typeof upgradeResponse<UserData>>>;

	/**
	 * Resolve who traffic on a connection is accounted to.
	 *
	 * Called exactly once per connection at open, BEFORE the `open` hook, with
	 * the connection's `ws.getUserData()` - the server-trusted identity the
	 * `upgrade` hook established. The result is validated, frozen, stored for
	 * the connection's life, and read back via `attribution(ws)` from
	 * `svelte-adapter-uws/connection`; the bundled ratelimit plugin reads its
	 * `tenantId` when no `tenant` resolver of its own is configured.
	 *
	 * MUST be synchronous - it runs inside the open callback, ahead of every
	 * hook that needs the answer. Resolve identity itself in the async-capable
	 * `upgrade` hook; derive the attribution from userData here.
	 *
	 * Fail-closed: a throwing resolver, a promise, a misshaped result, or an
	 * id outside `[a-zA-Z0-9_-]` / 64 chars refuses the connection at open
	 * (close code 1008) with one logged error line, rather than admitting it
	 * unattributed. Returning `null` / `undefined` (or omitting the export)
	 * means unattributed and is always accepted.
	 */
	attribution?: (user: UserData) => Attribution | null | undefined;

	/**
	 * Resolve the tenant a server-side publish on `topic` is charged to, for
	 * the `websocket.egress` tenant ceilings. This is how a framework's topic
	 * namespace convention (svelte-realtime's `@t/<id>/` prefix, for one)
	 * plugs into the egress budget without the adapter hardcoding any topic
	 * grammar.
	 *
	 * MUST be a pure synchronous function of the topic string - its answers
	 * are memoized. Return a tenant id under the shared attribution rule
	 * (`[a-zA-Z0-9_-]`, 1-64 chars) or `null` / `undefined` for an
	 * unattributed topic. Fail-closed on defects: an invalid id or a throwing
	 * resolver charges the publish UNATTRIBUTED (never a mangled key) and
	 * reports `ADAPTER-ERR-EGRESS-TENANT-RESOLVER` once per worker; a defined
	 * non-function export refuses startup outright.
	 *
	 * Not consulted on the client-relay game lane, where the SENDER's frozen
	 * `attribution` tenant id is the charged tenant. The ledger keys tenants
	 * only - `principalId` rides the attribution object for the inbound
	 * limiter surfaces, because per-principal budgets are the inbound rate
	 * limiter's job while egress budgets are tenant fair-share.
	 */
	egressTenantOf?: (topic: string) => string | null | undefined;

	/**
	 * Called when a WebSocket connection is established. A throw, or a
	 * returned promise that rejects, closes this connection with 1011 and is
	 * logged as `ADAPTER-ERR-OPEN-HOOK`; other connections are unaffected.
	 */
	open?: SocketHook<UserData, OpenContext>;

	/**
	 * Called when a message is received.
	 *
	 * **Note:** subscribe/unsubscribe messages from the client store are
	 * handled automatically before this is called. You only need this for
	 * custom application-level messages.
	 *
	 * A throw, or a returned promise that rejects, closes this connection with
	 * 1011 and is logged as `ADAPTER-ERR-MESSAGE-HOOK`.
	 */
	message?: SocketHook<UserData, MessageContext>;

	/**
	 * Called when a client tries to subscribe to a topic.
	 *
	 * **Wire-level scope only.** This hook fires when a client sends a
	 * `{type:'subscribe'}` (or `{type:'subscribe-batch'}`) wire frame.
	 * Server-side code that calls `ws.subscribe(topic)` directly bypasses
	 * this hook - the uWS C++ subscribe is not intercepted. Frameworks
	 * and plugins that subscribe a connection on the user's behalf
	 * (RPC handlers, integration layers) must route through
	 * `platform.subscribe(ws, topic)` to inherit this gate. Otherwise the
	 * loader / RPC response runs and any data fans out before the
	 * client's eventual wire-level subscribe is denied.
	 *
	 * Return values:
	 * - `false` - deny with the default reason `'FORBIDDEN'`.
	 * - A string - deny with that string as the reason. The framework
	 *   recognises `'UNAUTHENTICATED'`, `'FORBIDDEN'`, `'INVALID_TOPIC'`,
	 *   `'INTERNAL_ERROR'` and `'RATE_LIMITED'` as the canonical codes. Other
	 *   strings are forwarded verbatim to the client.
	 * - `true`, `null`, `undefined` or no return - allow.
	 * - Anything else, such as a number, an object, a `Response` or an `Error` -
	 *   deny with `'INTERNAL_ERROR'` and report the type of the answer.
	 *
	 * Without a `subscribe` or `subscribeBatch` export, connections accepted by
	 * an `upgrade` hook need a server grant for each topic, unless
	 * `authorizeWireSubscribe` says otherwise. Other connections may subscribe
	 * to any non-system topic.
	 *
	 * May be async: the returned promise is awaited before the value is
	 * inspected, so `async () => false` denies just like `() => false`,
	 * and a rejection denies with `'INTERNAL_ERROR'` exactly like a throw.
	 *
	 * When the client supplied a `ref` with its subscribe op, the
	 * server emits a `{type:'subscribed', topic, ref}` ack on accept or
	 * a `{type:'subscribe-denied', topic, ref, reason}` ack on deny.
	 * Old clients that send subscribe without a `ref` get no ack
	 * (silent allow / silent deny, as before).
	 *
	 * @example
	 * ```js
	 * export function subscribe(ws, topic, { platform }) {
	 *   const { role, userId } = ws.getUserData();
	 *   if (!userId) return 'UNAUTHENTICATED';
	 *   if (topic === `user:${userId}`) return true;
	 *   if (topic === 'admin' && role === 'admin') return true;
	 *   return 'FORBIDDEN'; // every topic this hook does not know
	 * }
	 * ```
	 */
	subscribe?: (ws: WebSocket<UserData>, topic: string, ctx: SubscribeContext) =>
		| boolean | null | void | SubscribeDenialReason | string
		| Promise<boolean | null | void | SubscribeDenialReason | string>;

	/**
	 * Optional batch variant of `subscribe`. Called once when a client
	 * sends a `subscribe-batch` frame (typically on reconnect, where
	 * the client resubscribes to every topic it had before in a single
	 * message). Use this to authorise N topics with one DB query
	 * instead of N.
	 *
	 * **Wire-level scope only.** Same caveat as `subscribe`: server-side
	 * code that calls `ws.subscribe(topic)` directly does not pass through
	 * this hook. Frameworks subscribing on the user's behalf must route
	 * through `platform.subscribe(ws, topic)` - one call per topic, the
	 * per-topic `subscribe` hook fires for each. This hook is exclusively
	 * the optimization point for client-initiated bulk authorization.
	 *
	 * Receives the set of pre-validated topics (already filtered for
	 * `INVALID_TOPIC`) and returns a record mapping the topics you
	 * want to deny to a reason. Use:
	 *
	 * - `false` -> deny with the default reason `'FORBIDDEN'`.
	 * - A string -> deny with that string as the reason. Canonical
	 *   codes are `'UNAUTHENTICATED'`, `'FORBIDDEN'`, `'INVALID_TOPIC'`,
	 *   `'INTERNAL_ERROR'` and `'RATE_LIMITED'`. Other strings are forwarded
	 *   verbatim to the client.
	 * - Omit a topic, or give it `true`, `null` or `undefined` -> allow.
	 * - Any other value, such as a number, an object or a promise -> deny
	 *   with `'INTERNAL_ERROR'`.
	 *
	 * Returning `undefined`, `null` or `{}` from the hook means "allow
	 * everything". Any other answer that is not a plain object, such as
	 * `false`, a string, an array or a `Map`, denies the whole batch with
	 * `'INTERNAL_ERROR'`. May be async: the returned promise is awaited before
	 * its entries are read, and a rejection denies the whole batch with
	 * `'INTERNAL_ERROR'` exactly like a throw.
	 *
	 * If you do not export this hook, the per-topic `subscribe` hook
	 * is called once per topic in the batch (unchanged behaviour).
	 *
	 * @example
	 * ```js
	 * export async function subscribeBatch(ws, topics, { platform }) {
	 *   const { userId } = ws.getUserData();
	 *   const allowed = await db.allowedTopics(userId, topics);
	 *   const allowedSet = new Set(allowed);
	 *   const denials = {};
	 *   for (const topic of topics) {
	 *     if (!allowedSet.has(topic)) denials[topic] = 'FORBIDDEN';
	 *   }
	 *   return denials;
	 * }
	 * ```
	 */
	subscribeBatch?: (
		ws: WebSocket<UserData>,
		topics: string[],
		ctx: SubscribeContext
	) =>
		| Record<string, boolean | null | undefined | SubscribeDenialReason | string> | null | void
		| Promise<Record<string, boolean | null | undefined | SubscribeDenialReason | string> | null | void>;

	/**
	 * Called with the wire topic when a client unsubscribes (ref count reached zero).
	 *
	 * Use this to clean up per-topic state like presence or group membership
	 * without waiting for the socket to close. It also runs when the subscribe
	 * hook admitted a topic and the adapter then refused it with
	 * `'RATE_LIMITED'`, because the connection had no subscription left, and a
	 * second time once an async subscribe hook has finished for a topic that was
	 * unsubscribed meanwhile.
	 *
	 * Fire-and-forget, unlike `subscribe`: the adapter neither awaits nor
	 * tracks a returned promise, so nothing bounds work suspended in one. A
	 * throw, or the rejection of a promise the hook returned, is contained and
	 * reported once as `ADAPTER-ERR-UNSUBSCRIBE-HOOK` with the topic and the
	 * connection's request id; the connection and its remaining subscriptions
	 * are unaffected. Cleanup that must finish before the socket is reused
	 * needs its own owner inside the hook.
	 */
	unsubscribe?: (ws: WebSocket<UserData>, topic: string, ctx: SubscribeContext) => void | Promise<void>;

	/**
	 * Called when the connection's send buffer drains (buffered data was
	 * written; check `ws.getBufferedAmount()` for what is left). Use this for
	 * flow control when sending large or frequent messages. A
	 * throw, or a returned promise that rejects, closes this connection with
	 * 1011 and is logged as `ADAPTER-ERR-DRAIN-HOOK`.
	 */
	drain?: SocketHook<UserData, DrainContext>;

	/**
	 * Called when a reconnecting client presents a previous session id and
	 * the per-topic sequence numbers it last saw. Use this to fill the gap
	 * caused by the disconnect window, typically by calling
	 * `replay.replay(ws, topic, sinceSeq, platform)` from the replay plugin
	 * for each topic the client cares about.
	 *
	 * If you do not export this hook, reconnects still work; the client
	 * just falls through to live mode without a gap fill (same as a cold
	 * connect). Wire it up only when your app needs in-flight events that
	 * landed during a brief network blip.
	 *
	 * The `lastSeenSeqs` object keys are topic names, values are the highest
	 * `seq` the client received before disconnect. On a whole-session `resume`
	 * frame, only non-negative safe integers are served or kept (other values
	 * are filtered out, and the hook is skipped when no topics remain, while
	 * still emitting `resumed`); on an explicit per-subscribe `recover`,
	 * offsets are validated as non-negative integers. Topics the client never
	 * received a message for are absent. The client names these topics, and
	 * the server has already decided which of them this connection may read
	 * before calling this hook (see `ResumeContext.lastSeenSeqs`).
	 *
	 * The hook may be async. On a resubscribe carrying `recover`, while it runs
	 * the server buffers any live frame published to a recovering topic and
	 * flushes it once the connection goes live, so a message that lands
	 * mid-resume is never lost. On the whole-session frame a topic may already
	 * be live and nothing is held back, so the client orders by `seq`. Return the highest
	 * `seq` you delivered per topic - a `{ [topic]: seq }` map, or a bare number
	 * for a single-topic resume - and the server de-duplicates those buffered
	 * frames against it exactly. Return nothing and they are still delivered, but
	 * a frame from the narrow window between the buffer opening and your backend
	 * read may arrive twice (at-least-once) instead of exactly once.
	 *
	 * When the hook throws or rejects, the client gets `truncated` on
	 * `__replay:{topic}` for each topic handed to it, so it can load them again.
	 *
	 * @example
	 * ```js
	 * import { createReplay } from 'svelte-adapter-uws/plugins/replay';
	 * const replay = createReplay({ size: 500 });
	 *
	 * export function resume(ws, { lastSeenSeqs, platform }) {
	 *   for (const [topic, sinceSeq] of Object.entries(lastSeenSeqs)) {
	 *     replay.replay(ws, topic, sinceSeq, platform);
	 *   }
	 * }
	 * ```
	 *
	 * @example
	 * ```js
	 * // Exact de-dup: report the highest seq delivered per topic.
	 * export async function resume(ws, { lastSeenSeqs, platform }) {
	 *   const covered = {};
	 *   for (const [topic, sinceSeq] of Object.entries(lastSeenSeqs)) {
	 *     covered[topic] = await myBackend.replay(ws, topic, sinceSeq, platform);
	 *   }
	 *   return covered;
	 * }
	 * ```
	 */
	resume?: (ws: WebSocket<UserData>, ctx: ResumeContext) =>
		void | Record<string, number> | number | Promise<void | Record<string, number> | number>;

	/**
	 * Called when the connection closes. A throw, or a returned promise that
	 * rejects, is logged as `ADAPTER-ERR-CLOSE-HOOK`; the adapter's own cleanup
	 * for the connection still runs.
	 */
	close?: SocketHook<UserData, CloseContext>;
}

// - Platform type for event.platform ----------------------------------------

/**
 * Snapshot returned by `platform.pressure` and supplied to
 * `platform.onPressure(cb)` callbacks. All numbers are worker-local.
 */
export interface PressureSnapshot {
	/**
	 * Wall-clock milliseconds of the most recent completed sample, or `null`
	 * when the sampler has not folded yet - which is the only thing in this
	 * shape that distinguishes a reading from the initial placeholder, since
	 * sampled numbers start at `0` and `0` is legitimate for all of them
	 * except `memoryMB`. The live `inflightRequests` count is independent
	 * of the sampler. For sampled fields, check before rendering or alerting:
	 *
	 * ```js
	 * const p = platform.pressure;
	 * if (p.sampledAt === null) return 'not sampled yet';
	 * ```
	 *
	 * It also dates the reading, so `Date.now() - sampledAt` growing past the
	 * sample interval is a wedged sampler - the same condition the
	 * `pressure_sample_timestamp_seconds` gauge exists to alert on. Always
	 * `null` in the Vite dev plugin and in `createTestServer`, which fabricate
	 * the snapshot and never sample.
	 */
	readonly sampledAt: number | null;
	/**
	 * `true` when at least one kernel (`psi`, `cpuThrottle`, cgroup memory wall)
	 * or process-memory (`memoryMB` / RSS) source encountered a transient read
	 * failure on the latest sample (for example `EMFILE` under fd exhaustion)
	 * and retained its last known valid reading instead of collapsing to `null`
	 * or `0`. `false` when all active sources read cleanly or before sampling.
	 */
	readonly stale: boolean;
	/** `true` when `reason !== 'NONE'`. Convenience flag for boolean checks. */
	readonly active: boolean;
	/**
	 * Worker-global saturation in `0..1`. `0` is idle, `1` is saturated;
	 * higher always means more pressure. It is the worst-of the active
	 * threshold signals' distance toward their thresholds, folded with the
	 * connection-weighted per-connection internal flow-control reading. Use it
	 * for a coarse "how loaded is this worker" gauge (e.g. `value > 0.8` for a
	 * high-load guard); `reason` still names the most urgent specific signal.
	 *
	 * The per-connection component is a client-asserted report: a
	 * flow-controlled client states its own starved-send backlog when it asks
	 * for a fresh window, because the server deliberately never mirrors the
	 * client's permit consumption. Each connection's report is clamped to at
	 * most `1` (requiring an active granted window), deduplicated per sample
	 * window, deducted on socket close, and averaged over live connections so
	 * one lying client on an N-connection worker contributes at most `1 / N`
	 * and cannot unilaterally pin `value` to `1.0`. `reason`, `active`, and
	 * every admission posture still derive from server-side counters alone.
	 */
	readonly value: number;
	/**
	 * Average subscriptions per connection on this worker
	 * (`totalSubscriptions / connections`). `0` when the worker has no
	 * connections.
	 */
	readonly subscriberRatio: number;
	/** `platform.publish()` calls per second on this worker, last sample window. */
	readonly publishRate: number;
	/** Resident-set size in megabytes (`process.memoryUsage().rss`). */
	readonly memoryMB: number;
	/**
	 * Most urgent active signal. Precedence is fixed:
	 * `MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS > NONE`.
	 * `'CAPACITY'` appears only when the protection posture is engaged
	 * (`elevated`/`siege`) and outranks every signal except `MEMORY`.
	 * `'CPU_QUOTA'` (container CFS quota suspending the process) and `'PSI'`
	 * (kernel stall time) appear only on hosts exposing those sources.
	 */
	readonly reason: 'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI' | 'CAPACITY';
	/**
	 * Live HTTP requests on this worker, including the current request,
	 * until response completion or abort. Includes streamed responses,
	 * excludes WebSocket upgrades and is available before the first sample.
	 */
	readonly inflightRequests: number;
	/** Highest-priority sampled signal before protection applies `CAPACITY`. */
	readonly baseReason: Exclude<PressureSnapshot['reason'], 'CAPACITY'>;
	/**
	 * Live posture, including a transition triggered by the last sample.
	 * `reason` uses the level that applied during that sample window.
	 */
	readonly protection: 'normal' | 'elevated' | 'siege';
	/**
	 * Service cgroup v2 stall-time readings (avg10 percentages), or `null`
	 * while those files are unavailable. Host-wide PSI is not substituted.
	 */
	readonly psi: { cpuSome10: number, memoryFull10: number, ioFull10: number } | null;
	/**
	 * Maximum CFS-quota throttling across visible quota-bearing ancestors over
	 * the last sample window, or `null` when no complete reading is available.
	 * `throttledRatio` is the fraction of the window the whole process sat
	 * suspended by the scheduler.
	 */
	readonly cpuThrottle: { throttledRatio: number, nrThrottledDelta: number } | null;
	/**
	 * Worst per-connection outbound queue depth (`ws.getBufferedAmount()`, in
	 * bytes) seen over the connections sampled this tick. `0` in the healthy
	 * steady state. Compare against `maxBackpressure` (1 MB default) to gauge how
	 * close the worst consumer is to the point where uWS begins shedding frames.
	 * The walk is bounded (up to 1024 connections per tick), so on a worker
	 * holding more than that this is a bounded sample rather than an exact max.
	 */
	readonly maxBufferedBytes: number;
	/**
	 * Number of sampled connections holding a notable outbound queue (more than
	 * 64 KB of un-flushed bytes) at sample time - a wedged or slow consumer count
	 * rather than the transient in-flight bytes of a healthy flush. Bounded by
	 * the same per-tick sample cap as `maxBufferedBytes`.
	 */
	readonly backpressuredConnections: number;
	/**
	 * Frames uWS reported as dropped during the last sample window. A lower
	 * bound: of several small events skipped for a connection in one turn it
	 * names the first only. A frame put together from several publishes counts
	 * as that many.
	 */
	readonly droppedFrames: number;
	/** Payload bytes of those frames. */
	readonly droppedBytes: number;
	/**
	 * Worker publish-egress figures for the last sample window: local
	 * deliveries (recipients times messages, exclusions deducted), charged
	 * wire bytes, and `websocket.egress` ceiling refusals per scope. All
	 * zeros while nothing publishes; the ceilings' own enforcement window
	 * (`egress.windowMs`) is independent of this reporting window.
	 *
	 * `bytes` is the encoded UTF-8 length while a `bytes` ceiling is armed -
	 * the unit that ceiling decides on - and the character length while none
	 * is, because measuring an encoding walks every envelope and nothing
	 * reads the result until a ceiling does. The two agree for ASCII
	 * payloads, which is what the adapter's own envelope framing is.
	 * In `createTestServer` these are live cumulative totals instead (the
	 * harness runs no sampler; `sampledAt` stays `null` there), and the dev
	 * plugin reports inert zeros while still enforcing the ceilings.
	 */
	readonly egress: {
		deliveries: number;
		bytes: number;
		refusedTopic: number;
		refusedTenant: number;
	};
	/**
	 * Top 5 topics by message rate during the last sample window, sorted
	 * descending by `messagesPerSec`. Each entry is
	 * `{ topic, messagesPerSec, bytesPerSec, deliveriesPerSec }`. Empty when
	 * no `platform.publish()` calls landed in the window.
	 */
	readonly topPublishers: TopicPublishRate[];
	/**
	 * Publish rate of one topic in the last completed sample window, for
	 * per-topic shedding that must not fall back on the whole worker's rate.
	 * It counts what THIS worker originated and admitted on the publish
	 * family: not frames relayed in from sibling workers or other instances,
	 * not publishes an egress ceiling refused, and not `sendTo`. A cluster
	 * wide rate is the sum over workers.
	 * The window keeps an exact record for its 4096 busiest topics by message
	 * rate. A topic among them reads its own figures with `exact: true`. Any
	 * other topic reads exact zeros when the window omitted no topic (it
	 * published nothing), and otherwise the per-dimension maximum over the
	 * omitted topics with `exact: false` - an upper bound, since an idle topic
	 * cannot be told apart from an omitted one.
	 *
	 * Returns `null` before the first sample, and always on `createTestServer`
	 * and the Vite dev plugin, which run no sampler. The answer always
	 * describes the latest window, like every other field here. A lookup with
	 * no allocation; the topic is never exported to metrics or introspection.
	 * Non-enumerable, so spreading or serialising the snapshot leaves it out.
	 *
	 * @throws {TypeError} when `topic` is not a string.
	 *
	 * @example
	 * ```js
	 * const rate = platform.pressure.publishRateFor(topic);
	 * if (rate !== null && rate.messagesPerSec > 100) return 'RATE_LIMITED';
	 * ```
	 */
	publishRateFor(topic: string): TopicPublishRateEstimate | null;
	/**
	 * The `limit` busiest topics of the last completed sample window, and a
	 * bound for all the others. Use it to rank or merge more topics than the
	 * five of `topPublishers`, for example across instances: a topic that is
	 * missing from `topics` published at most `omittedMax`, and nothing at all
	 * when `omittedMax` is zero.
	 *
	 * Counts what `publishRateFor` counts and lists at most the 4096 topics
	 * that one is exact for. Returns `null` before the first sample, and always
	 * on `createTestServer` and the Vite dev plugin. Each call reads the
	 * window's table once, so call it per sample rather than per message.
	 * Non-enumerable.
	 *
	 * @throws {TypeError} when `limit` is not a positive integer.
	 *
	 * @example
	 * ```js
	 * const top = platform.pressure.topPublishRates(20);
	 * if (top) report(top.topics, top.omittedMax.messagesPerSec);
	 * ```
	 */
	topPublishRates(limit: number): TopPublishRates | null;
}

/** The answer of {@link PressureSnapshot.topPublishRates}. */
export interface TopPublishRates {
	/** Busiest first, by `messagesPerSec`. */
	topics: TopicPublishRate[];
	/**
	 * The highest value of each figure among the topics left out of `topics`,
	 * not necessarily all of the same topic. Zero when none was left out.
	 */
	omittedMax: Omit<TopicPublishRate, 'topic'>;
}

/** One topic's figures from {@link PressureSnapshot.publishRateFor}. Frozen. */
export interface TopicPublishRateEstimate {
	readonly messagesPerSec: number;
	/** Envelope size per second, in the unit of {@link TopicPublishRate.bytesPerSec}. */
	readonly bytesPerSec: number;
	readonly deliveriesPerSec: number;
	/** False when the figures are the omitted-topic upper bound rather than this topic's own. */
	readonly exact: boolean;
}

/**
 * Per-topic publish-rate sample, surfaced via `platform.pressure.topPublishers`
 * and the `platform.onPublishRate(cb)` callback.
 */
export interface TopicPublishRate {
	topic: string;
	messagesPerSec: number;
	/**
	 * Serialized size per second, counted once per publish. Uses JSON
	 * UTF-16 code units when available, otherwise binary frame bytes,
	 * as described by `topicPublishBytesPerSec`.
	 */
	bytesPerSec: number;
	/**
	 * Egress deliveries per second for the topic (local recipients times
	 * messages). Additive: `messagesPerSec` and `bytesPerSec` keep their
	 * meanings, and no over-threshold decision reads this dimension.
	 */
	deliveriesPerSec: number;
}

/**
 * Available on `event.platform` in server hooks, load functions, and actions.
 *
 * To get type-checking, add this to your `src/app.d.ts`:
 *
 * ```ts
 * import type { Platform as AdapterPlatform } from 'svelte-adapter-uws';
 *
 * declare global {
 *   namespace App {
 *     interface Platform extends AdapterPlatform {}
 *   }
 * }
 * ```
 */
export interface RuntimeVersionInfo {
	/** Adapter version read from the package metadata that produced this runtime. */
	adapter: string | null;
	/** Frozen wire revision parsed from protocol.schema.json. */
	protocolRevision: number | null;
	/**
	 * Actually resolved svelte-realtime version. `null` when the resolver
	 * reports the package absent; the literal `'unresolvable'` when something
	 * is present that cannot be read (a broken exports map, an invalid
	 * package config) - a configuration to fix, not an absence.
	 */
	realtime: string | null;
	/**
	 * Actually resolved extensions version. `null` when the resolver reports
	 * the package absent; the literal `'unresolvable'` when something is
	 * present that cannot be read - a configuration to fix, not an absence.
	 */
	extensions: string | null;
}

export interface Platform {
	/**
	 * Per-request / per-connection correlation id, suitable for threading
	 * through structured logs.
	 *
	 * For HTTP requests, a fresh UUID is generated per request. For WS
	 * connections, the id is stamped once at upgrade and reused for every
	 * hook on that connection. In both cases, an inbound `X-Request-ID`
	 * header overrides the generated value when present (sanitized:
	 * printable ASCII only, max 128 chars; invalid values are ignored).
	 *
	 * Application responses do not receive a header automatically. Adapter-owned
	 * 500 responses (SSR, authentication endpoint, and WebSocket upgrade-hook
	 * failures) echo the resolved id as `X-Request-ID` for operator correlation.
	 *
	 * @example
	 * ```js
	 * export async function GET({ platform, url }) {
	 *   logger.info({ requestId: platform.requestId, path: url.pathname }, 'request started');
	 *   const data = await loadData();
	 *   return json({ data, requestId: platform.requestId });
	 * }
	 * ```
	 */
	readonly requestId: string;

	/**
	 * Validated W3C context for the currently active HTTP, WebSocket, RPC, bus,
	 * or durable-work operation. Concurrent operations on one connection remain
	 * isolated. Null when no context exists or withContext(null) clears it.
	 */
	readonly traceContext: TraceContext | null;

	/**
	 * Vendor-neutral trace boundary. run() creates a provider span and keeps its
	 * context active across async work; inject() writes traceparent/tracestate to
	 * an outbound carrier. Explicit contexts work without a configured provider;
	 * run() then calls the callback without allocating a span.
	 */
	readonly trace: Readonly<{
		readonly enabled: boolean;
		current(): TraceContext | null;
		extract(carrier: Headers | Record<string, unknown>): TraceContext | null;
		inject<T extends Headers | Record<string, string>>(carrier: T, context?: TraceContext | null): T;
		run<T>(name: string, options: TraceOperationOptions, fn: (span: TraceSpan | null) => T): T;
		/** Activate a received context, or clear inherited context with null.
		 * Applies across awaits and restores the caller context on return or throw. */
		withContext<T>(context: TraceContext | null, fn: () => T): T;
	}>;

	/**
	 * Publish a message to all WebSocket clients subscribed to a topic.
	 *
	 * The message is automatically wrapped in a `{ topic, event, data }` envelope
	 * that the client store (`svelte-adapter-uws/client`) understands.
	 *
	 * In a single-worker built server and `createTestServer`, every published
	 * frame is automatically stamped with a monotonic per-topic `seq` field in
	 * the envelope. The first publish to a topic sends `seq: 1`, the next
	 * `seq: 2`, and so on; each topic has an independent counter. Reconnecting
	 * clients can use the seq to detect gaps and resume from where they left
	 * off. Pass `{ seq: false }` to skip stamping for high-cardinality or
	 * perf-sensitive topics where the counter map would grow unbounded.
	 *
	 * Under `vite dev`, application publish envelopes are unsequenced (default,
	 * `seq: true`, and explicit numeric/bigint `seq` alike, though invalid
	 * `seq` values still throw): the dev server holds no cross-reload sequence
	 * counters so HMR reloads would otherwise reset sequences. Exercise resume
	 * offsets against the built server or `createTestServer`, and pass
	 * `{ seq: false }` when emitting external-source gap notices
	 * (`__realtime.gap`) so all three surfaces agree.
	 *
	 * A multi-worker runtime refuses that worker-local default because it
	 * cannot preserve one monotonic sequence across multiple origins. Use
	 * unsequenced frames or an external ordered sequencer and fan-out as
	 * described by the options below.
	 *
	 * @param topic - Topic string (e.g. `'todos'`, `'user:123'`, `'org:456'`)
	 * @param event - Event name (e.g. `'created'`, `'updated'`, `'deleted'`)
	 * @param data - Payload (will be JSON-serialized)
	 * @param options - Optional.
	 *   - `relay: false` skips cross-worker relay (use when the message
	 *     comes from an external pub/sub source like Redis or Postgres
	 *     that already delivers to every process).
	 *   - `seq: false` (or `null` - what a nullable column round-trips) skips
	 *     the per-topic monotonic seq stamp (use for ephemeral or
	 *     high-cardinality topics where the counter map would grow unbounded).
	 *     `seq: <number>` or `seq: <bigint>` (a positive integer) stamps
	 *     that exact value instead of the in-memory counter and does not
	 *     advance it - a non-positive-integer seq is rejected, not stamped - the hook
	 *     a replay backend uses to put the broadcast frame and its buffer on
	 *     one authoritative seq space (see the extensions replay layer). The
	 *     wire's seq space is IEEE double, so both spellings are held to the
	 *     safe-integer range (2^53 - 1): an id past it (a snowflake, a large
	 *     Kafka offset) throws rather than rounding, because neighbouring ids
	 *     would collapse onto one seq and stall the client's watermark.
	 *     `seq: true` means the
	 *     in-memory counter, and any other value - a string from a JSON
	 *     column, an object - throws naming the legal forms rather than
	 *     silently drawing the counter.
	 *     Under `vite dev`, valid `seq` options are accepted for parity
	 *     (invalid values still throw) and application publish envelopes stay
	 *     unsequenced because the dev server holds no cross-reload sequence
	 *     counters.
	 *     In a multi-worker runtime, an omitted/`true` seq throws because each
	 *     worker owns a different counter. Use `{ seq: false }`, or supply a
	 *     positive externally-authoritative number together with `relay: false`
	 *     so the external ordered source, not the built-in multi-origin relay,
	 *     fans the frame to every process.
	 *   - `compress: false` skips permessage-deflate for this frame. No-op
	 *     unless `websocket.compression` is configured, where text frames
	 *     compress by default; pass `false` for a high-frequency,
	 *     high-fan-out topic (deflate CPU scales per subscriber).
	 *   - `jitterMs: <ms>` stamps a de-herd window on the frame. Each receiving
	 *     client rolls its own random delay in `[0, jitterMs)` before handing the
	 *     frame to its subscribers, so a single broadcast that makes N clients all
	 *     act (retry, refetch, re-render) ramps across the window instead of
	 *     spiking at t+0. The outbound fan-out stays one native publish; only the
	 *     clients' local dispatch is staggered. The window is clamped to 60000 ms.
	 *     Omitted, non-positive, nonnumeric or NaN values deliver immediately.
	 *
	 * @example
	 * ```js
	 * // In a form action or API route:
	 * export async function POST({ platform }) {
	 *   const todo = await db.save(data);
	 *   platform.publish('todos', 'created', todo);
	 * }
	 * ```
	 *
	 * @returns `true` when native local fan-out found subscribers or worker
	 *   relay was scheduled. Neither confirms delivery to a client. Returns
	 *   `false` with no local subscribers and no relay, or when a configured
	 *   `websocket.egress` ceiling refused the publish. A refusal
	 *   stamps no sequence. A Redis bus can still relay the publish unless
	 *   you pass `onCommit`.
	 */
	publish(topic: string, event: string, data?: unknown, options?: {
		relay?: boolean;
		seq?: boolean | number | bigint | null;
		/**
		 * Optional explicit uint32 replay generation token stamped on numbered
		 * live frames. Defaults to
		 * `platform.topicEpoch(topic)` when sequenced; ignored when unsequenced.
		 */
		epoch?: number | null;
		compress?: boolean;
		jitterMs?: number;
		/**
		 * Called synchronously when this publish actually commits (including with
		 * zero local subscribers), and NEVER on an egress refusal or thrown error.
		 * Deferred until drain when called while an `authorizeDelivery` policy is
		 * deciding. `relayed` reports exact native worker-relay admission.
		 */
		onCommit?: (commit: PublishCommit) => void;
	}): boolean;

	/**
	 * Deliver a message received from an external cross-instance bus (Redis,
	 * Postgres, NATS, etc.) to local subscribers on this worker only.
	 *
	 * Exempt from local `websocket.egress` admission and egress charge (never
	 * refused even when local ceilings are exhausted), never re-relays to
	 * sibling workers, never increments publish-rate stats, and never draws the
	 * local in-memory sequence counter. Preserves explicit external `seq`
	 * (`true` throws `TypeError`), optional binary `wire` codec delivery,
	 * resume-buffer capture, and `authorizeDelivery` enforcement. Use
	 * `jitterMs` for plain received publishes without a wire codec.
	 */
	deliverReceived(topic: string, event: string, data?: unknown, options?: {
		seq?: number | bigint | false | null;
		/** Optional explicit uint32 replay generation token for sequenced deliveries. */
		epoch?: number | null;
		compress?: boolean;
		jitterMs?: number;
		wire?: {
			capability: string;
			schemaVersion: number;
			/**
			 * Optional pure O(1) pre-filter for stateful codecs. Returning `false`
			 * guarantees `encode(event, data, state)` returns `null` for every
			 * connection state (regardless of `schemaVersion` or dictionary state),
			 * allowing the runtime to skip the per-connection stateful walk and take
			 * the native JSON fan-out directly.
			 */
			canEncode?: (event: string, data: unknown) => boolean;
			encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
			shared?: boolean;
			state?: {
				onAttach: (ws: WebSocket<any>) => unknown;
				onDetach?: (ws: WebSocket<any>, state: unknown) => void;
			};
		};
	}): boolean;

	/**
	 * Deliver a batch of events received from an external bus (Redis, Postgres,
	 * NATS, Kafka) to local subscribers in one `{ type: 'batch', events: [...] }`
	 * WebSocket frame per capable subscriber (split at 1 MiB boundaries),
	 * **exempt** from local egress admission and charging. Never re-relays to
	 * sibling workers, never increments publish-rate stats, and never draws the
	 * local in-memory sequence counter.
	 *
	 * Honors per-entry `seq` (`true` throws `TypeError`), `epoch`, `jitterMs`,
	 * `compress`, and `coalesceKey`, plus resume-buffer capture and
	 * `authorizeDelivery` enforcement. Each subscriber gets only its topics in
	 * order. Peers without `batch` receive individual events. Compression
	 * defaults to `false` and requires every entry in the subscriber's batch to
	 * opt in via its own `options.compress` or the call-level `options.compress`.
	 */
	deliverReceivedBatch(messages: Array<{
		topic: string;
		event: string;
		data?: unknown;
		coalesceKey?: string;
		options?: {
			seq?: number | bigint | false | null;
			/** Optional explicit uint32 replay generation token for sequenced deliveries. */
			epoch?: number | null;
			jitterMs?: number;
			compress?: boolean;
		};
	}>, options?: {
		compress?: boolean;
	}): void;

	/**
	 * Publish via a plugin-declared binary wire codec. Subscribers that
	 * advertised `wire.capability` in their `hello` frame receive a compact
	 * binary topic frame; everyone else receives the identical JSON envelope
	 * `publish()` would have sent. App authors never call this - it is the
	 * plugin-author surface for a high-throughput topic family (the cursor
	 * plugin is the first beneficiary, gated by `cursor.protocol:2`).
	 *
	 * Zero-cost when no connected client wants binary: this takes the same
	 * single `app.publish` fan-out as `publish()`. The codec's `encode` may
	 * return `null` for a frame it cannot represent, which transparently falls
	 * back to JSON for that one frame.
	 * A non-nullish codec result must be a Uint8Array. A stateless codec that
	 * throws or returns anything else refuses the call before anything is sent.
	 * A stateful one fails only for the connection it was encoding for, which
	 * gets the JSON envelope and stays on JSON until it reconnects.
	 *
	 * `data` is serialized before the seq is stamped whenever this call needs
	 * its JSON form, so a value with no JSON form (a BigInt, a cycle, a
	 * `toJSON` that throws, a function) throws `TypeError` then, with no seq,
	 * watermark or frame left behind. The call needs it unless every one of
	 * these holds when it is made: the codec has no `state` and `encode`
	 * returned bytes for this value; nothing relays the frame to other workers
	 * or holds it for a resuming client; and the topic has no local subscriber,
	 * its `shared` binary cohort serves all readers, or every live connection
	 * decodes the capability. With `shared` and `excludeWs`, only the remaining
	 * subscribers to this topic count, including any that degraded to JSON.
	 * On the first shared publish, cohort announcements run before this check
	 * unless the registry is full or the call excludes a socket. A stateful
	 * codec always needs JSON, because any connection's `encode` may return
	 * `null` once the walk runs. So the same value can go out as binary while
	 * every reader decodes it and refuse once a JSON reader is present; convert
	 * values such as a BigInt before publishing. A connection that needs the
	 * JSON form only after the stamp (its wire-id announcement was dropped
	 * under backpressure, or it joined during the call) does not receive a
	 * frame that has none, and the runtime reports it as the operational
	 * event `wire.json-fallback.unserializable`. The vite dev server delivers
	 * JSON to every client, so there it always needs the JSON form.
	 *
	 * @param topic - Topic string
	 * @param event - Event name (the codec maps it to an opcode)
	 * @param data - Payload (passed to `wire.encode`, or JSON-serialized on fallback)
	 * @param wire - The plugin's wire codec: a negotiated `capability` token, a
	 *   `schemaVersion` from 0 through 127 (another value throws a
	 *   `RangeError`), an `encode(event, data, state?)` returning the
	 *   payload bytes or `null` to fall back to JSON for this frame, and an
	 *   optional `state` factory (`onAttach(ws)` / `onDetach(ws, state)`) for a
	 *   stateful codec - the framework creates one state object per connection,
	 *   passes it to `encode`, and stamps `state.schemaVersion ?? schemaVersion`
	 *   on the frame. A stateless codec (no `state`) keeps the single
	 *   encode-once-send-many fan-out; a stateful one is encoded per connection.
	 * @param options - Same `relay` / `seq` semantics as `publish()`, plus
	 *   `compress` (binary codec frames are NOT compressed by default; pass
	 *   `{ compress: true }` to opt a low-frequency codec into permessage-deflate
	 *   when `websocket.compression` is configured - the cursor hot path leaves
	 *   it off, presence opts in) and `excludeWs` (sender exclusion for echo
	 *   suppression: the frame is never delivered to that socket on any path -
	 *   binary, JSON fallback, or JSON fast path; the cross-instance relay
	 *   still fires, since the excluded socket only exists locally). `jitterMs`
	 *   is not supported on wire publishes and is ignored across all surfaces;
	 *   use `publish()`, `batch()`, or `publishBatched()` for de-herd windows.
	 */
	publishWire(
		topic: string,
		event: string,
		data: unknown,
		wire: {
			capability: string;
			schemaVersion: number;
			/**
			 * Optional pure O(1) pre-filter for stateful codecs. Returning `false`
			 * guarantees `encode(event, data, state)` returns `null` for every
			 * connection state (regardless of `schemaVersion` or dictionary state),
			 * allowing `publishWire` to skip the per-connection stateful walk and
			 * take the native JSON fan-out directly.
			 */
			canEncode?: (event: string, data: unknown) => boolean;
			encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
			/**
			 * Stateless codec only: route this topic through native cohort fan-out so
			 * one publish becomes two native fan-outs (the byte-identical binary frame
			 * to the binary cohort, the JSON envelope to the JSON cohort) instead of a
			 * per-connection walk. For a high-fan-out topic where every binary
			 * subscriber receives the IDENTICAL frame - a mega-lobby world snapshot. The
			 * first shared publish migrates the topic's current subscribers into
			 * cohorts; later joiners are cohorted at subscribe time. An excluding publish
			 * (`excludeWs`) or a declined encode falls back to the per-connection walk.
			 * Register the codec via `registerWireCodec` for the clustered path.
			 */
			shared?: boolean;
			state?: {
				onAttach: (ws: WebSocket<any>) => unknown;
				onDetach?: (ws: WebSocket<any>, state: unknown) => void;
			};
		},
		options?: {
			relay?: boolean;
			/**
			 * `false` or `null` omits the seq; a positive safe-integer `number` or
			 * `bigint` stamps that exact authoritative seq (from a replay backend)
			 * onto both the JSON envelope and the `0x04` binary frame without
			 * advancing the in-memory counter; omitted or `true` uses the in-memory
			 * per-worker counter; anything else throws naming the legal forms, and
			 * an integer past the safe range throws naming the range.
			 */
			seq?: boolean | number | bigint | null;
			/** Optional explicit uint32 replay generation token for sequenced wire deliveries. */
			epoch?: number | null;
			compress?: boolean;
			/** Never delivered to this socket; exclusion is local to this instance. */
			excludeWs?: PortableWebSocket<any>;
			/**
			 * Called synchronously when this wire publish commits (including with
			 * zero local subscribers), and NEVER on an egress refusal or error.
			 * Deferred until drain while `authorizeDelivery` is deciding.
			 */
			onCommit?: (commit: PublishCommit) => void;
		}
	): boolean;

	/**
	 * Prepare one message for connections you pick yourself, for example inside
	 * `forEachSubscriber`. The function it returns sends the message to one
	 * connection and answers like `send`, or like `sendWire` when `wire` is given:
	 * same bytes, checks and return codes. The JSON text, and the bytes of a codec
	 * without `state`, are made for the first connection that needs them and used
	 * for the rest, so nothing is made when every connection is skipped.
	 *
	 * Use it within the same synchronous step and leave `data` unchanged until
	 * the last send. Prepare again for the next flush. `options` are read once.
	 */
	prepareSend(
		topic: string,
		event: string,
		data?: unknown,
		wire?: Parameters<Platform['sendWire']>[4] | null,
		options?: Parameters<Platform['sendWire']>[5]
	): (ws: PortableWebSocket<any>) => number;

	/**
	 * Single-target counterpart to `publishWire()`. The connection receives a
	 * binary topic frame when it advertised `wire.capability` and the codec
	 * can encode the frame; otherwise the JSON envelope `send()` would have
	 * sent. By default no per-topic seq is stamped (matches `send()`); an
	 * explicit `options.seq` - positive safe-integer `number` or `bigint`, the
	 * publish lanes' validation, so an id past `Number.MAX_SAFE_INTEGER` throws
	 * rather than rounding onto a neighbour - rides the binary frame's seq slot and the
	 * JSON fallback identically: the gap-fill channel a resume hook replays
	 * seq'd history through. `true` throws (this lane has no counter), and a
	 * seq'd send stays side-effect-free - no counter advance, no max-seen
	 * record, no resume capture. Used for snapshot/catalog frames and
	 * gap-fill replay to a single late-joining subscriber.
	 * A non-nullish codec result must be a Uint8Array; otherwise TypeError is
	 * thrown before its wire id or frame is sent. Codec exceptions propagate.
	 */
	sendWire(
		ws: PortableWebSocket<any>,
		topic: string,
		event: string,
		data: unknown,
		wire: {
			capability: string;
			schemaVersion: number;
			/**
			 * Optional pure O(1) pre-filter. Returning `false` guarantees
			 * `encode(event, data, state)` returns `null` for every connection state
			 * (regardless of `schemaVersion` or dictionary state).
			 */
			canEncode?: (event: string, data: unknown) => boolean;
			encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
			state?: {
				onAttach: (ws: WebSocket<any>) => unknown;
				onDetach?: (ws: WebSocket<any>, state: unknown) => void;
			};
		},
		options?: { compress?: boolean; seq?: number | bigint | false | null; epoch?: number | null }
	): number;

	/**
	 * Multi-entry fan-out via a STATEFUL wire codec: one tick's same-event
	 * updates delivered as ONE binary frame per capable connection (the codec's
	 * `<event>-batch` form, `{ updates }` data) and as the per-entry JSON
	 * envelopes - byte-identical to N `publishWire` calls - for everyone else.
	 * Each entry may carry its own `excludeWs` (per-entry author suppression).
	 * Sequencing, accounting, and the cross-instance relay match N
	 * `publishWire` calls (one seq and one relay envelope per entry).
	 * An entry may carry its own explicit `seq` - the cluster-authoritative
	 * number a replay backend already allocated for that frame - with exactly
	 * `publishWire({ seq: N })`'s rules: an explicit value must be a positive
	 * safe integer - `number` or `bigint`, one rule for both - or the whole
	 * batch is refused, it is stamped verbatim without advancing
	 * the counter, and on a multi-worker runtime it additionally requires
	 * `{ seq: false, relay: false }` on the options (options renounce the
	 * counter, entries carry the authority, and `relay: false` proves the
	 * multi-origin built-in relay is not also fanning out). `true`, `false`
	 * and `null` act per entry as overrides of the shared options; an entry
	 * without a `seq` draws from those options as before. Every explicit
	 * per-entry seq is validated before anything is stamped or delivered: an
	 * invalid one refuses the WHOLE batch, so a mid-batch refusal cannot leave
	 * earlier entries already fanned out. That refusal names the offending
	 * entry's position, since one bad value takes the whole call down with it. A batch-level numeric `options.seq` stays refused outright
	 * - on every topology, and whatever the entries array holds, including
	 * one entry or none, so that contract never changes shape with the data:
	 * one number cannot be the one-seq-per-entry this method publishes.
	 * Degradation is per connection: a codec that declines the batch falls back
	 * to per-entry encodes, a per-entry decline to that entry's JSON envelope,
	 * and a dropped frame or announce poisons the capability to JSON until
	 * reconnect. A stateless codec routes through the per-entry path unchanged.
	 * Non-null batch and per-entry codec results must be Uint8Array values.
	 * Both lanes serialize every entry that needs its JSON form before the
	 * first is stamped or sent, and the stateless lane also encodes each
	 * payload it will send first, so a value with no JSON form where one is
	 * needed, or a stateless codec that throws or returns an invalid result,
	 * refuses the whole call with nothing delivered or stamped. The stateful
	 * lane always needs every entry's JSON form. Stateless entries use the
	 * `publishWire` rules with each entry's effective exclusion. If only some
	 * entries exclude a socket on a new shared topic, the adapter checks the
	 * others for a valid JSON form before promotion. A stateful codec encodes
	 * against each connection's own state during the walk. If that fails, the
	 * connection gets the JSON form and stays on JSON for the capability until
	 * it reconnects, and the others are served as usual.
	 *
	 * The whole array is read before any of it is published. The length and the
	 * options object are pinned on entry, and every entry's `data`,
	 * `excludeWs` and `seq` are read in a pass of their own before the first
	 * envelope is built - which is where a payload's `toJSON` first runs. So
	 * application code running inside this call cannot change what the call
	 * publishes: not an entry already built, and not one whose turn has yet to
	 * come. No two subscribers are handed different bytes for the same entry,
	 * an exclusion cannot be cleared out from under the delivery walk, an
	 * exclusion cannot be installed on an entry that did not carry one, and a
	 * seq cannot be rewritten after its entry was read.
	 *
	 * Treat the `updates` array passed to `encode` and its payload objects as
	 * read-only. Subscribers with no excluded entries can share this array.
	 * The fallback and relay paths use the same positions to pair data with
	 * sequence numbers. To reorder updates for encoding, sort a copy. The
	 * adapter does not freeze payload fields, even in a filtered array.
	 *
	 * `jitterMs` is not supported on `publishWireBatch()` and is ignored across
	 * all surfaces; use `publish()`, `batch()`, or `publishBatched()` for
	 * de-herd windows.
	 */
	publishWireBatch(
		topic: string,
		event: string,
		entries: Array<{ data: unknown; excludeWs?: PortableWebSocket<any>; seq?: boolean | number | bigint | null }>,
		wire: {
			capability: string;
			schemaVersion: number;
			/**
			 * Optional pure O(1) pre-filter for stateful codecs. Returning `false`
			 * guarantees `encode(event, data, state)` returns `null` for every
			 * connection state (regardless of `schemaVersion` or dictionary state).
			 * When both `<event>-batch` and every entry's `<event>` return `false`,
			 * `publishWireBatch` skips the per-connection stateful walk and fans out
			 * via native JSON publishes.
			 */
			canEncode?: (event: string, data: unknown) => boolean;
			encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
			state?: {
				onAttach: (ws: WebSocket<any>) => unknown;
				onDetach?: (ws: WebSocket<any>, state: unknown) => void;
			};
		},
		options?: {
			seq?: boolean | null;
			/** Optional explicit uint32 replay generation token for sequenced batch entries. */
			epoch?: number | null;
			relay?: boolean;
			compress?: boolean;
			/**
			 * Default exclusion for every entry - the author of a tick's updates
			 * is one socket for the whole batch. An entry's own `excludeWs`
			 * overrides it for that entry. Honoured identically on both batch
			 * lanes; whether the codec has state decides framing, never who is
			 * excluded.
			 */
			excludeWs?: PortableWebSocket<any>;
			/**
			 * Called synchronously, in entry order, once for every entry this
			 * call delivered, with the batch's own snapshot of it: `index` in
			 * `entries`, the `data` reference it delivered, and the entry's
			 * own `seq` as resolved (a validated number, `true`, `false` for
			 * both `false` and `null`, or `undefined` when the entry
			 * inherits these options). This is the seam for a wrapper that
			 * relays a batch to other instances: it calls this method on the
			 * source platform, keeps its whole-batch validation, egress
			 * admission, return value and exceptions, and relays exactly the
			 * reported entries with the same `seq` and options.
			 *
			 * Nothing is reported for an entry that was not delivered: a refused
			 * batch (a thrown contract violation, a value with no JSON form where
			 * the call needs one, a stateless codec that throws or returns a
			 * non-Uint8Array, an egress refusal or an empty array) delivers and
			 * reports nothing, and when an exception propagates after entries
			 * were delivered, only those entries are reported before it. The report runs where the
			 * built-in relay commits, inside the call. A deferred call (one made
			 * while a delivery policy is deciding) reports when it runs.
			 *
			 * An exception from `onCommit` propagates once delivery has finished
			 * and stops the report there: entries after the one that threw were
			 * delivered but are not reported. When a delivery exception is
			 * already propagating, the two are thrown together as an
			 * `AggregateError`, the delivery exception first. Must be a function
			 * when present; anything else throws a TypeError before the batch
			 * runs.
			 */
			onCommit?: (entry: { index: number; data: unknown; seq: number | boolean | undefined; relayed: boolean }) => void;
		}
	): boolean;

	/**
	 * Multi-entry single-target counterpart to `publishWireBatch()`: one tick's
	 * same-event updates for ONE subscriber as a single binary frame, or the
	 * per-entry JSON envelopes when the connection has no capability. The
	 * per-subscriber twin for culled (per-viewer) delivery walks. No per-topic
	 * seq is stamped (matches `send()` / `sendWire()`). Returns the uWS send
	 * status of the last frame sent. A non-null codec result that is not a
	 * Uint8Array throws TypeError before announcing a wire id or constructing
	 * that frame. Codec exceptions propagate unchanged; entries already sent
	 * remain sent.
	 */
	sendWireBatch(
		ws: PortableWebSocket<any>,
		topic: string,
		event: string,
		entries: Array<{ data: unknown }>,
		wire: {
			capability: string;
			schemaVersion: number;
			/**
			 * Optional pure O(1) pre-filter. Returning `false` guarantees
			 * `encode(event, data, state)` returns `null` for every connection state
			 * (regardless of `schemaVersion` or dictionary state).
			 */
			canEncode?: (event: string, data: unknown) => boolean;
			encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
			state?: {
				onAttach: (ws: WebSocket<any>) => unknown;
				onDetach?: (ws: WebSocket<any>, state: unknown) => void;
			};
		},
		options?: { compress?: boolean }
	): number;

	/**
	 * Register a wire codec under its capability so a clustered deployment's
	 * cross-worker relay can re-derive it on a receiving worker and re-encode binary
	 * locally for that worker's binary-capable subscribers - without it, subscribers
	 * on a worker other than the publisher's receive the JSON envelope. The bundled
	 * cursor and presence plugins register their codec automatically on first use;
	 * call this only for a custom plugin-author codec you publish through
	 * `publishWire`. Idempotent (last registration per capability wins); relay
	 * re-encoding is a no-op in single-process mode, while stateless `shared: true`
	 * prefix registration applies in both single-process and clustered deployments.
	 * A no-op for a codec with no string capability.
	 *
	 * Stateless `shared: true` codecs may also declare `sharedPrefix` /
	 * `sharedPrefixes` (or pass `(prefix, wire)`). The longest matching prefix
	 * wins among up to 128 distinct prefixes per worker. Register before the
	 * first subscription to enroll matching clients as they join. Late or
	 * excess registrations use ordinary enrollment on the first shared publish.
	 * An existing binary cohort retains its capability. Shared publishes with
	 * another capability use JSON.
	 */
	registerWireCodec(wire: {
		capability: string;
		schemaVersion: number;
		/**
		 * Optional pure O(1) pre-filter for stateful codecs. Returning `false`
		 * guarantees `encode(event, data, state)` returns `null` for every
		 * connection state (regardless of `schemaVersion` or dictionary state).
		 */
		canEncode?: (event: string, data: unknown) => boolean;
		encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
		/** Stateless shared codec (see `publishWire`). Registering a `shared: true`
		 *  codec is what lets the clustered relay re-derive it and run the cohort split
		 *  on each receiving worker. Same shape the codec carries to `publishWire`. */
		shared?: boolean;
		/**
		 * Optional topic prefix for a stateless `shared: true` codec. Subscriptions to
		 * topics starting with this prefix enroll into the binary/JSON cohort immediately
		 * at subscribe time (O(1)) instead of waiting for the first `publishWire` to scan
		 * live connections.
		 */
		sharedPrefix?: string;
		/** Optional list of topic prefixes for a stateless `shared: true` codec (see `sharedPrefix`). */
		sharedPrefixes?: readonly string[];
		state?: {
			onAttach: (ws: WebSocket<any>) => unknown;
			onDetach?: (ws: WebSocket<any>, state: unknown) => void;
		};
	}): void;
	registerWireCodec(prefix: string, wire: {
		capability: string;
		schemaVersion: number;
		canEncode?: (event: string, data: unknown) => boolean;
		encode: (event: string, data: unknown, state?: unknown) => Uint8Array | null;
		shared?: boolean;
		sharedPrefix?: string;
		sharedPrefixes?: readonly string[];
		state?: {
			onAttach: (ws: WebSocket<any>) => unknown;
			onDetach?: (ws: WebSocket<any>, state: unknown) => void;
		};
	}): void;

	/**
	 * Publish multiple messages, returning per-message delivery results.
	 * Use an array. Array-like arguments work with a warning. Each entry must
	 * supply a string topic and event before publishing starts.
	 *
	 * **NOT wire-level batching.** Under the hood this is a `for` loop
	 * calling the built-in `publish()` once per message, so N submitted messages still
	 * produce N WebSocket frames per subscribed connection. For
	 * wire batching, use `publishBatched()`.
	 *
	 * Two distinct contracts:
	 * - `batch(messages)` -> N frames per subscriber, returns `boolean[]`.
	 * - `publishBatched(messages)` -> groups events for capable subscribers
	 *   and returns `void`.
	 *
	 * @example
	 * ```js
	 * export async function POST({ platform, request }) {
	 *   const { items } = await request.json();
	 *   platform.batch(items.map(item => ({ topic: 'orders', event: 'created', data: item })));
	 * }
	 * ```
	 */
	batch(messages: {
		topic: string;
		event: string;
		data?: unknown;
		options?: {
			relay?: boolean;
			seq?: boolean | number | bigint | null;
			/** Optional explicit uint32 replay generation token for sequenced deliveries. */
			epoch?: number | null;
			compress?: boolean;
			jitterMs?: number;
			/** Called synchronously when this individual message commits. */
			onCommit?: (commit: PublishCommit) => void;
		};
	}[], options?: {
		/** Called synchronously for each individual message in `messages` that commits. */
		onCommit?: (entry: BatchPublishCommit) => void;
	}): boolean[];

	/**
	 * Publish events in order, coalescing repeated keys at their last occurrence.
	 * Capable subscribers receive batches split at event boundaries to fit
	 * 1 MiB per frame. An event that cannot fit a batch travels individually.
	 * A single event must itself fit the receiver's frame budget. Each
	 * worker selects its own delivery path. See the README for relay rules.
	 */
	publishBatched(messages: Array<{
		topic: string;
		event: string;
		data?: unknown;
		/**
		 * Optional coalesce key. When two events in the same call share
		 * a `coalesceKey`, only the latest one survives - the earlier
		 * value is dropped before the batch frame is built. Use this
		 * for high-frequency streams where intermediate values are
		 * noise (cursor positions, price ticks, presence, typing
		 * indicators). Events without a `coalesceKey` are never
		 * coalesced.
		 *
		 * @example
		 * ```js
		 * platform.publishBatched(positions.map(p => ({
		 *   topic: 'cursors',
		 *   event: 'move',
		 *   data: p,
		 *   coalesceKey: 'cursor:' + p.userId  // latest position per user
		 * })));
		 * ```
		 */
		coalesceKey?: string;
		/** Per-message `seq`: `false`/`null` omits it, a positive safe-integer `number` or `bigint` stamps that exact authoritative seq, omitted/`true` uses the in-memory counter, anything else throws - as does an integer past the safe-integer range, which the double seq space cannot carry unchanged. Multi-worker runtimes require `false` or an authoritative number with `relay:false`. */
		options?: {
			relay?: boolean;
			seq?: boolean | number | bigint | null;
			/** Optional explicit uint32 replay generation token for sequenced batched deliveries. */
			epoch?: number | null;
			jitterMs?: number;
			/** Called synchronously when this surviving entry commits. */
			onCommit?: (commit: PublishCommit) => void;
		};
	}>, options?: {
		/**
		 * Compress the batch frame when `websocket.compression` is configured.
		 * Default `false`: a batched frame mixes event types, so compression is
		 * opt-in. Applies to the whole batch (the shared-frame fast path and the
		 * per-event slow-path fallback alike).
		 */
		compress?: boolean;
		/**
		 * Called synchronously, in surviving entry order, for every entry when the
		 * batch commits (never on an egress refusal or validation error). Deferred
		 * until drain when called while `authorizeDelivery` is deciding.
		 */
		onCommit?: (entry: BatchPublishCommit) => void;
	}): void;

	/**
	 * Send a request to a single connection and await its reply.
	 *
	 * The server picks a fresh `ref`, sends `{type:'request', ref, event, data}`,
	 * and the returned Promise resolves with whatever the client's
	 * `onRequest` handler returned (or rejects with an `Error` carrying
	 * the message the client sent back if its handler threw / rejected).
	 *
	 * Rejects with `Error('request timed out')` after `timeoutMs`
	 * (default `5000`; in production up to 250 ms later when it is 500 ms
	 * or more) and with `Error('connection closed')` if the
	 * WebSocket closes before a reply arrives. The closed rejection
	 * appends which side of transmission the close landed on: a frame
	 * that was `never sent` or `could not be sent` leaves the remote
	 * outcome known and is safe to retry after reconnect, while one
	 * `handed to the transport and no reply had arrived` must be
	 * reconciled or retried only through an idempotent operation.
	 * Pending requests are tracked per-connection, so close cleanup
	 * is automatic.
	 *
	 * Pairs with the client store's `onRequest(handler)`. Use this for
	 * server-driven confirmations, capability challenges, or
	 * push-driven state queries.
	 *
	 * @example
	 * ```js
	 * // In a hook on the server:
	 * const reply = await platform.request(ws, 'confirm-action', { op: 'delete' }, {
	 *   timeoutMs: 5000
	 * });
	 * if (reply.confirmed) await actuallyDelete();
	 * ```
	 */
	request<TReply = unknown>(
		ws: PortableWebSocket<any>,
		event: string,
		data?: unknown,
		options?: { timeoutMs?: number }
	): Promise<TReply>;

	/**
	 * Broadcast a request to EVERY connection subscribed to `topic` on this
	 * instance and collect their replies - the request/reply analog of
	 * `publish`. Each subscriber's client `onRequest` handler runs; partial
	 * success is the contract, so a subscriber that times out, errors, or
	 * whose socket closed lands in the result as `{ ok: false, error }` and
	 * never fails the whole call. Returns one entry per subscribed socket.
	 *
	 * `timeoutMs` (default 5000) is the budget of the whole call. Walks THIS
	 * worker's subscriber set (cluster-wide broadcast is the extensions layer).
	 *
	 * @example
	 * ```js
	 * const results = await platform.requestTopic('room:42', 'ping', {});
	 * const live = results.filter((r) => r.ok).map((r) => r.reply);
	 * ```
	 */
	requestTopic<TReply = unknown>(
		topic: string,
		event: string,
		data?: unknown,
		options?: { timeoutMs?: number }
	): Promise<Array<{ ok: true; reply: TReply } | { ok: false; error: string }>>;

	/**
	 * Send a message to a single WebSocket connection.
	 * A missing socket returns `2` (DROPPED) and warns once.
	 * Wraps in the same `{ topic, event, data }` envelope as `publish()`.
	 *
	 * Returns the uWS send result: `0` = BACKPRESSURE (accepted into the
	 * local buffer), `1` = SUCCESS, `2` = DROPPED (frame refused because
	 * the socket has closed or its queue is over the limit). These are local
	 * transport statuses, not acknowledgements from the remote application;
	 * even an accepted write can be lost if the connection closes.
	 *
	 * Closed-WS safe: if the socket has already closed, returns `2`
	 * (DROPPED) and bumps `platform.closedWsAborts` rather than
	 * propagating uWS's "Invalid access" exception.
	 *
	 * @example
	 * ```js
	 * // In hooks.ws.js - reply to sender:
	 * export function message(ws, { data }) {
	 *   const msg = JSON.parse(Buffer.from(data).toString());
	 *   ws.send(JSON.stringify({ topic: 'echo', event: 'reply', data: { got: msg } }));
	 * }
	 * ```
	 */
	send(ws: PortableWebSocket<any>, topic: string, event: string, data?: unknown, options?: { compress?: boolean; seq?: number | bigint | false | null; epoch?: number | null }): number;

	/**
	 * Send a message to a single connection with coalesce-by-key semantics.
	 *
	 * Each `(ws, key)` pair holds at most one pending message. If a newer
	 * `sendCoalesced` for the same `key` arrives before the previous frame
	 * drains to the wire, the older one is dropped in place: latest value
	 * wins. Insertion order is preserved across overwrites.
	 *
	 * Use for latest-value streams where intermediate values are noise -
	 * price ticks, cursor positions, presence state, typing indicators,
	 * scroll/scrub positions. For at-least-once delivery, use `send()` or
	 * `publish()` instead.
	 *
	 * Serialization is deferred to the actual flush, so a stream that
	 * overwrites the same `key` 1000 times before a single drain pays one
	 * `JSON.stringify`, not 1000.
	 *
	 * A send made from inside `toJSON` queues without recursively flushing.
	 * A newer value for the current key replaces it before its frame is sent.
	 *
	 * Topic and event names containing quotes, backslashes, control
	 * characters or an unpaired surrogate throw before queueing, leaving any
	 * pending value unchanged.
	 *
	 * The flush attempts immediately and again on every uWS drain event.
	 * On backpressure or drop from the underlying socket, pumping stops
	 * and resumes when the connection drains; until then a call only records
	 * its value, without serializing it or attempting a send. A `send` or
	 * `publish` made while it waits is not held behind it, so it can reach the
	 * client before a coalesced value queued earlier. A toJSON that
	 * queues its own key again on every serialization is dropped after eight
	 * consecutive replacements and reported with a RangeError. A value JSON cannot carry
	 * throws from this call when it flushes at once, as `send`
	 * does; one queued behind backpressure is dropped when it drains and
	 * reported as `ADAPTER-ERR-COALESCED-UNSERIALIZABLE` through the operational
	 * sink event `ws.send-coalesced.unserializable`. Register
	 * `setOperationalEventSink` from `svelte-adapter-uws/observability` to act
	 * on its connection requestId, bounded error and private key/topic/event
	 * references. Queued payload objects are not retained; identifier
	 * fields use private references and bounded error text is application-provided.
	 *
	 * @example
	 * ```js
	 * // In hooks.ws.js - cursor positions during a collaborative edit.
	 * // Each peer sees only the latest cursor for every other user;
	 * // intermediate positions are dropped under load.
	 * export function message(ws, { data, platform }) {
	 *   const msg = JSON.parse(Buffer.from(data).toString());
	 *   if (msg.event !== 'cursor') return;
	 *   const { docId, userId } = ws.getUserData();
	 *   for (const peer of getPeersOf(docId)) {
	 *     platform.sendCoalesced(peer, {
	 *       key: 'cursor:' + userId,
	 *       topic: 'doc:' + docId,
	 *       event: 'cursor',
	 *       data: { userId, x: msg.data.x, y: msg.data.y }
	 *     });
	 *   }
	 * }
	 * ```
	 *
	 * @param ws - The WebSocket connection.
	 * @param message - `{ key, topic, event, data }`. `key` identifies the
	 *   coalesce slot per connection; `topic`, `event`, `data` are the
	 *   envelope fields the client store understands.
	 */
	sendCoalesced(
		ws: PortableWebSocket<any>,
		message: { key: string; topic: string; event: string; data?: unknown }
	): void;

	/**
	 * The cluster half of a coalesced topic: carry one latest-value message to
	 * every OTHER worker of this process. Each receiving worker re-coalesces it
	 * onto its own subscribers of `topic` with `sendCoalesced` under the key
	 * `topic + '\0' + (coalesceKey ?? '')`, so a newer value for the same key
	 * replaces one still queued behind backpressure there.
	 *
	 * Nothing is delivered on the calling worker. The intended shape is a local
	 * `sendCoalesced` loop over this worker's subscribers, using that same key,
	 * followed by one `relayCoalesced`; a `publish` in its place would deliver the
	 * value a second time to the subscribers the loop already reached.
	 *
	 * Unsequenced and latest-wins, like `sendCoalesced`: no `seq` is stamped and a
	 * value lost to a restarting worker is not replayed. Topic and event names are
	 * validated in every mode. Without worker threads (single-process, the dev
	 * server, `createTestServer`) there is no sibling to reach: the call sends
	 * nothing, does not serialize the value, and returns `false`. On a clustered
	 * runtime the value is serialized once by this call (one with no JSON form
	 * throws a `TypeError`) and the call returns `true` once it is queued for the
	 * relay. The relay frame ceiling (`CLUSTER_RELAY_MAX_FRAME_KB`) applies to the
	 * serialized value together with the topic, event and key, and each name
	 * field (topic, event, codec capability) is capped at 65535 UTF-8 bytes; a
	 * refused frame still returns `true`, is not relayed, and is reported as a
	 * refused relay frame, as a refused publish envelope is.
	 *
	 * @example
	 * ```js
	 * // Latest cursor per user, on every worker.
	 * const key = 'doc:' + docId + '\0' + userId;
	 * platform.forEachSubscriber('doc:' + docId, (peer) => {
	 *   platform.sendCoalesced(peer, { key, topic: 'doc:' + docId, event: 'cursor', data: pos });
	 * });
	 * platform.relayCoalesced('doc:' + docId, 'cursor', pos, userId);
	 * ```
	 *
	 * @param topic - Topic whose subscribers on the other workers receive the value.
	 * @param event - Envelope event name.
	 * @param data - Any JSON-serializable value.
	 * @param coalesceKey - Per-topic coalesce slot; absent or null means the
	 *   topic's single slot.
	 */
	relayCoalesced(
		topic: string,
		event: string,
		data?: unknown,
		coalesceKey?: string | null,
		options?: {
			/**
			 * Called synchronously when this call commits (deferred until drain
			 * while `authorizeDelivery` is deciding), reporting whether the native
			 * cross-worker relay actually admitted the coalesced frame.
			 */
			onCommit?: (commit: RelayCoalescedCommit) => void;
		}
	): boolean;

	/**
	 * Send a message to all connections whose userData matches a filter.
	 * Returns the number of connections the message was sent to.
	 *
	 * The filter receives each connection's userData (whatever `upgrade()` returned).
	 * If the filter is not callable, an empty server warns and returns zero.
	 * With connections present, an invalid filter throws a TypeError.
	 *
	 * **Performance note:** `sendTo()` iterates every open connection on the local
	 * worker to evaluate the filter. For broadcasting to large groups, prefer
	 * `publish()` with a topic - topics are dispatched by uWS's C++ TopicTree
	 * with O(subscribers) fan-out and no JS loop. Use `sendTo()` when you need
	 * to target connections by arbitrary runtime properties that can't be mapped
	 * to a static topic name (e.g., filtering by session data set at upgrade time).
	 *
	 * In clustered mode, `sendTo()` only reaches connections on the local worker.
	 * `publish()` relays across all workers automatically.
	 *
	 * @example
	 * ```js
	 * // Send to a specific user (no need to maintain your own Map):
	 * export async function POST({ platform, request }) {
	 *   const { targetUserId, message } = await request.json();
	 *   platform.sendTo(
	 *     (userData) => userData.userId === targetUserId,
	 *     'dm', 'new-message', { message }
	 *   );
	 * }
	 *
	 * // For a known user ID, subscribing each user to a personal topic
	 * // at upgrade time and using publish() is more efficient at scale:
	 * // platform.publish(`user:${targetUserId}`, 'dm', 'new-message', { message });
	 * ```
	 *
	 * Egress note: the filter pass runs over every connection FIRST and the
	 * sends follow, so a configured `websocket.egress` ceiling can refuse the
	 * whole fan-out pre-hoc - a refused call sends nothing and returns `0`.
	 * The count is charged to the topic's egress (and its resolved tenant),
	 * but never to the per-topic publish-rate stats, which keep meaning
	 * publish-family calls.
	 */
	sendTo(filter: (userData: any) => boolean, topic: string, event: string, data?: unknown, options?: { compress?: boolean }): number;

	/**
	 * Advise connected clients to reconnect on a jittered schedule, then (by
	 * default) close them. A draining or restarting node broadcasts the additive
	 * `reconnect` control frame so each client rolls its own delay in
	 * `[afterMs, afterMs + windowMs)` instead of a whole fleet stampeding the
	 * replacement node in one backoff window. The frame is unknown-type-safe, so an
	 * old client simply ignores it and falls back to normal backoff.
	 *
	 * `windowMs` (required, > 0) is the dispersal width; `afterMs` (default 0) is a
	 * floor delay to hold clients off while the replacement warms. `close` (default
	 * `true`) sends a graceful `1001` close after the advisory; pass `false` to
	 * advise without closing. `filter` limits the advisory to matching connections
	 * (by their upgrade `userData`, evaluated synchronously like `sendTo`). Returns
	 * the number of connections advised. Graceful `shutdown()` calls this
	 * automatically when `RECONNECT_DISPERSAL_MS > 0` (default 5000).
	 *
	 * @example
	 * ```js
	 * // Drain this node before a rolling deploy, scattering reconnects over 10s:
	 * platform.adviseReconnect({ windowMs: 10000 });
	 * ```
	 *
	 * Egress note: the advisory is operator-lane egress - it carries no topic
	 * and no tenant, so it lands in the worker egress figures but sits
	 * outside every `websocket.egress` ceiling; a drain command is never
	 * refusable by a budget.
	 */
	adviseReconnect(options?: { windowMs?: number; afterMs?: number; close?: boolean; filter?: (userData: any) => boolean; compress?: boolean }): number;

	/**
	 * Number of active WebSocket connections.
	 *
	 * @example
	 * ```js
	 * export async function GET({ platform }) {
	 *   return json({ online: platform.connections });
	 * }
	 * ```
	 */
	readonly connections: number;

	/**
	 * A random id (a UUID string) shared by every worker of this process,
	 * worker respawns included, and different in every other process and after
	 * the process restarts. Single-process it is still present and stable for
	 * the process lifetime; `createTestServer` gives each server its own id, the
	 * cluster simulator (`svelte-adapter-uws/sim`) gives every worker of its
	 * simulated process one id derived from the seed, respawns included, and the
	 * dev server has one.
	 *
	 * It is not a secret and is safe to put on the wire. The intended use is an
	 * external fan-out (a Redis or Postgres bus) that lets the built-in cluster
	 * relay reach this process's workers: stamp outgoing messages with it and
	 * drop the incoming ones that carry this process's id and that the relay
	 * already delivered.
	 *
	 * In a multi-worker runtime, stamping `platform.processId` to drop local
	 * echoes is safe only for `{ seq: false }` (or `null`) publishes. Ordered
	 * streams with a positive authoritative `seq` require `{ seq, relay: false }`
	 * and external fan-out without the built-in relay. `onCommit` does not run
	 * when local egress refuses a publish, and nothing orders the built-in
	 * worker relay against an external bus, so an echo-dropping bus must forward
	 * only from `onCommit` (or deliver every remote frame through
	 * `platform.deliverReceived()` / `platform.deliverReceivedBatch()`).
	 *
	 * @example
	 * ```js
	 * import { threadId } from 'node:worker_threads';
	 *
	 * // Safe only for { seq: false } publishes forwarded from onCommit:
	 * platform.publish(topic, event, data, {
	 *   seq: false,
	 *   onCommit({ relayed }) {
	 *     bus.publish(channel, JSON.stringify({ origin: platform.processId, thread: threadId, relayed, topic, event, data }));
	 *   }
	 * });
	 * bus.on('message', (raw) => {
	 *   const msg = JSON.parse(raw);
	 *   // Skip our own publish, and one the built-in relay already brought here.
	 *   // `relayed` is false with one worker or a refused relay.
	 *   if (msg.origin === platform.processId && (msg.thread === threadId || msg.relayed)) return;
	 *   platform.deliverReceived(msg.topic, msg.event, msg.data, { seq: false });
	 * });
	 * ```
	 */
	readonly processId: string;

	/**
	 * Per-worker count of best-effort uWS operations that aborted
	 * because the underlying WebSocket had already closed.
	 *
	 * Ws-targeted platform methods (`subscribe`, `unsubscribe`, `send`,
	 * `sendCoalesced`, `sendTo`, `request`) and the wire-level
	 * subscribe / subscribe-batch handlers swallow uWS's "Invalid
	 * access of closed uWS.WebSocket" exception so callers never need
	 * a per-site try/catch when a socket closes mid-async-setup.
	 * Each swallow bumps this counter.
	 *
	 * A non-zero value is normal under client churn (browser tab close,
	 * network blips, mass-reconnect waves). A rapidly-growing value
	 * under steady load indicates either pathological client behaviour
	 * or that the server's async setup path is too long for its
	 * connect rate - worth investigating but not, on its own, a bug.
	 *
	 * Monotonic, per-worker, reset only on process restart. In
	 * clustered mode, sum across workers to get the cluster total.
	 *
	 * @example
	 * ```js
	 * // periodic ops log
	 * setInterval(() => {
	 *   console.log('closed-ws aborts:', platform.closedWsAborts);
	 * }, 60_000);
	 * ```
	 */
	readonly closedWsAborts: number;

	/**
	 * Per-category count of framework invariant violations on this worker,
	 * keyed by category string. The Map is live and owned by the runtime -
	 * read it, do not modify it. `introspect()` reports the same counts as a
	 * plain object.
	 */
	readonly assertions: ReadonlyMap<string, number>;

	/**
	 * A PII-free snapshot of this worker's transport-layer health: connection
	 * count, backpressure posture, protection level, payload cap, and the
	 * framework-invariant counters. Counts and enums only - never a topic
	 * name, never a user id, never a socket handle. Counts, enums, and package
	 * versions only. Pure read (a fresh plain object each call), so it is safe
	 * to expose behind an auth-gated admin route or feed to a dashboard.
	 *
	 * The scalar pressure signals are reported but `topPublishers` is omitted
	 * (topic names can embed ids); read `pressure` directly with your own
	 * authorization when you need per-topic detail.
	 *
	 * svelte-realtime's `introspect()` composes this under a `transport` key
	 * when present, so an app-level admin route surfaces the dispatch snapshot
	 * and this transport snapshot from one call.
	 *
	 * @example
	 * ```js
	 * export function GET({ platform }) {
	 *   return Response.json(platform.introspect());
	 * }
	 * ```
	 */
	introspect(): {
		connections: number;
		closedWsAborts: number;
		protection: 'normal' | 'elevated' | 'siege';
		maxPayloadLength: number;
		versions: RuntimeVersionInfo;
		pressure: {
			/** `null` until the first sample; see `PressureSnapshot.sampledAt`. */
			sampledAt: number | null;
			/** `true` when any kernel or RSS sample retained its last valid reading across a transient read error. */
			stale: boolean;
			active: boolean;
			reason: PressureSnapshot['reason'];
			inflightRequests: number;
			baseReason: PressureSnapshot['baseReason'];
			protection: PressureSnapshot['protection'];
			value: number;
			subscriberRatio: number;
			publishRate: number;
			memoryMB: number;
			maxBufferedBytes: number;
			backpressuredConnections: number;
			droppedFrames: number;
			droppedBytes: number;
			egress: {
				deliveries: number;
				bytes: number;
				refusedTopic: number;
				refusedTenant: number;
			};
		};
		assertions: Record<string, number>;
		diagnostics: {
			retained: number;
			recent: Array<{
				diagnosticId: string;
				kind: 'state-divergence';
				observedAt: number;
				complete: boolean;
				affectedStreamCount: number;
				evidenceTruncated: boolean;
			}>;
		};
	};

	/**
	 * Resolve a bounded state-divergence diagnostic by the opaque id emitted in
	 * the primary log. The returned stream identifiers are process-lifetime
	 * HMACs, never raw topic names. This is sensitive operational evidence:
	 * expose it only through an authenticated admin route.
	 */
	diagnostic(diagnosticId: string): {
		diagnosticId: string;
		kind: 'state-divergence';
		epoch: number;
		observedAt: number;
		complete: boolean;
		evidenceTruncated: boolean;
		explainedBySequenceSummary: boolean;
		expectedWorkers: number;
		reportingWorkers: number;
		workers: Array<{
			threadId: number;
			role: 'majority' | 'minority';
			totalStreams: number;
			sampledStreams: number;
			truncated: boolean;
		}>;
		affectedStreams: Array<{
			streamId: string;
			classification: 'tail-sequence-gap' | 'stream-presence-mismatch';
			gapLowerBound: number | null;
			workers: Array<{
				threadId: number;
				role: 'majority' | 'minority';
				sequence: number | null;
			}>;
		}>;
	} | null;

	/**
	 * Number of clients subscribed to a specific topic.
	 *
	 * @example
	 * ```js
	 * export async function GET({ platform, params }) {
	 *   return json({ viewers: platform.subscribers(`page:${params.id}`) });
	 * }
	 * ```
	 */
	subscribers(topic: string): number;

	/**
	 * Whether `request` is a synthetic boot-warmup render rather than a real
	 * client request. Boot warmup renders the configured paths once during
	 * `starting` to warm the SSR path before readiness; those renders run the
	 * app's server hooks like any request, so a `hooks.server.js` handle that
	 * writes analytics, counts a visit, or touches a per-request resource can
	 * call this to skip that work for the warmup. The tag is by object identity,
	 * never a header, so a real client cannot forge a request that reads as
	 * synthetic.
	 *
	 * @example
	 * ```js
	 * export async function handle({ event, resolve }) {
	 *   if (!event.platform?.isWarmupRequest(event.request)) recordVisit(event);
	 *   return resolve(event);
	 * }
	 * ```
	 */
	isWarmupRequest(request: Request): boolean;

	/**
	 * Whether this worker is ready for traffic, as `readinessCheckPath` answers
	 * it: `false` during `init` and the boot warmup, `true` while serving and
	 * `false` again once shutdown has begun.
	 *
	 * @example
	 * ```js
	 * // src/routes/readyz/+server.js, with readinessCheckPath: false
	 * export function GET({ platform }) {
	 *   return new Response(null, { status: platform.ready ? 200 : 503 });
	 * }
	 * ```
	 */
	readonly ready: boolean;

	/**
	 * Invoke `fn(ws, userData)` once for every connection currently
	 * subscribed to `topic`, on this instance. Where `subscribers(topic)`
	 * returns a count, this yields the sockets themselves so a plugin can
	 * make a per-subscriber decision the shared `publish` fan-out cannot:
	 * send a culled / per-viewport slice, skip a back-pressured consumer,
	 * or vary the payload per recipient.
	 *
	 * Production cost is O(local subscribers to this topic). Reserve it
	 * for topics that genuinely need per-subscriber treatment (a high-
	 * fan-out cursor topic with viewport culling); the zero-config publish
	 * path never calls it. Pair it with `send` (closed-WS safe) and
	 * `bufferedAmount` inside `fn`.
	 *
	 * Cluster note: each instance holds only its own connections, so this
	 * walks the local subscriber set; a topic whose subscribers span
	 * instances is handled per-instance.
	 *
	 * @example
	 * ```js
	 * // Backpressure-aware per-subscriber cursor fan-out:
	 * platform.forEachSubscriber(`__cursor:${board}`, (ws) => {
	 *   if (platform.bufferedAmount(ws) > maxQueued) return; // skip slow consumer
	 *   platform.send(ws, topic, 'bulk', sliceFor(ws));
	 * });
	 * ```
	 */
	forEachSubscriber(
		topic: string,
		fn: (ws: WebSocket<unknown>, userData: any) => void
	): void;

	/**
	 * The configured maximum size, in bytes, of a single inbound
	 * WebSocket frame. Frames larger than this are rejected by uWS at the
	 * protocol level (the connection is closed). Read this from server-
	 * side code (RPC frameworks, upload primitives, chunked stream
	 * protocols) to size payloads against the actual cap rather than
	 * guessing or piggybacking the value on the wire.
	 *
	 * Configured via `websocket.maxPayloadLength` in the adapter options;
	 * defaults to 1 MB.
	 *
	 * @example
	 * ```js
	 * // Size upload chunks below the cap, leaving room for envelope:
	 * const chunkSize = Math.floor(platform.maxPayloadLength * 0.9);
	 * ```
	 */
	readonly maxPayloadLength: number;

	/**
	 * Bytes currently queued on `ws` that uWS has accepted but not yet
	 * flushed to the OS socket buffer, plus the payload bytes of frames an
	 * `authorizeDelivery` policy still holds for it. Returns 0 for closed
	 * connections.
	 *
	 * Use for backpressure-aware sends (skip / coalesce / pace publishes
	 * when the queue is large) and per-connection memory-pressure
	 * telemetry. Constant-time: one C++ call, plus one map lookup while an
	 * `authorizeDelivery` policy is installed; safe to invoke on every send.
	 *
	 * @example
	 * ```js
	 * // Skip publish to slow consumer above 4 MB queued:
	 * if (platform.bufferedAmount(ws) > 4 * 1024 * 1024) return;
	 * platform.send(ws, topic, event, data);
	 * ```
	 */
	bufferedAmount(ws: PortableWebSocket<any>): number;

	/**
	 * Subscribe a connection to a topic from server-side code, running the
	 * user's `hooks.ws.subscribe` authorization hook first.
	 *
	 * Use this from any server-side path that needs to subscribe a
	 * connection on the user's behalf - RPC handlers, framework
	 * integration layers, plugins - to inherit the centralized
	 * `hooks.ws.subscribe` authorization gate. Calling `ws.subscribe(topic)`
	 * directly bypasses the gate (the wire-level subscribe hook fires only
	 * for `{type:'subscribe'}` and `{type:'subscribe-batch'}` wire frames,
	 * not for direct uWS API calls).
	 *
	 * Returns `null` on success, or a denial reason string on failure
	 * (`SubscribeDenialReason` or any custom string returned from the
	 * user's subscribe hook). On denial, no
	 * subscription is created and internal state is unchanged.
	 *
	 * Once a subscription is granted, repeating the same `(ws, topic)` call
	 * returns `null` without double-charging counters or triggering the hook
	 * again. Updates `WS_SUBSCRIPTIONS` and `totalSubscriptions` so
	 * observability stays consistent with client-initiated subscribes.
	 *
	 * Membership installed by an awaiting hook is unconfirmed until an
	 * authorized attempt completes. A call for that held topic must pass
	 * authorization again and can resolve a denial, including
	 * `'RATE_LIMITED'`; await and check its result. A successful call records
	 * a fresh grant that an older revoked attempt cannot remove.
	 *
	 * Revocation is a separate exception to success on a held topic: if
	 * {@link Platform.unsubscribe} cancels this call while its hook is still
	 * awaiting, and the topic is nonetheless held afterwards only because that
	 * cancelled hook installed membership itself (a plugin join), the call
	 * resolves `'FORBIDDEN'` and removes that membership rather than reporting
	 * it as a success. A subscription granted AFTER the revocation is current
	 * authority and still resolves `null`.
	 * Does not send a `{type:'subscribed', topic, ref}` ack frame - there
	 * is no client `ref` for a server-initiated subscribe.
	 *
	 * Returns a `Promise` because the user's subscribe / subscribeBatch
	 * hook may be async (the framework awaits the hook before inspecting
	 * its return). A new membership can land synchronously when no subscribe
	 * hook or matching prefix gate applies and no grant is pending. Callers
	 * must still `await` the result.
	 *
	 * Closed-WS safe: if the socket closes during the awaited hook (or
	 * before the call, e.g. caller `await`-ed something else first) the
	 * method silently returns `null` rather than propagating uWS's
	 * "Invalid access of closed uWS.WebSocket" exception. Each abort
	 * increments `platform.closedWsAborts`. Callers can fire-and-forget
	 * without a per-site try/catch.
	 *
	 * Trusted server topic names may use the reserved `__` prefix; the app's
	 * subscription hook still authorizes them. Validate client-selected names
	 * before calling this server API.
	 *
	 * @example
	 * ```js
	 * // In an RPC handler that needs to subscribe the connection
	 * // on the user's behalf, with the centralized auth gate:
	 * const denial = await platform.subscribe(ws, topic);
	 * if (denial) {
	 *   return reply({ error: denial });
	 * }
	 * // Authorized - proceed with the loader / initial data.
	 * ```
	 */
	subscribe(ws: PortableWebSocket<any>, topic: string): Promise<string | null>;

	/**
	 * Consult the user's subscribe-hook chain for a single topic without
	 * actually subscribing the connection. Returns `null` to allow or a
	 * string denial reason to deny. Ordinary checks accept server-selected `__`
	 * system topics through the app hook.
	 * Validate client-selected names before calling this trusted server API.
	 *
	 * Use this when the caller wants to make the subscribe decision in
	 * one step and subscribe later with `platform.subscribe` as part of a
	 * different orchestration - e.g. an RPC framework that runs a
	 * loader between authorization and the subscribe, and wants the
	 * loader to fail cleanly without leaving a half-subscribed
	 * connection or a spurious 'join' broadcast.
	 *
	 * Mirrors the wire-level subscribe-batch precedence: if the user
	 * has exported `subscribeBatch`, that hook is consulted first (with
	 * the single topic in a 1-element array); otherwise the per-topic
	 * `subscribe` hook is consulted. A user who exports only one of the
	 * two still gets a consistent gate across single and batch entry
	 * points.
	 *
	 * Pure - does not modify subscription state, does not call
	 * `ws.subscribe`, does not increment the subscription counter. The
	 * cap (`MAX_SUBSCRIPTIONS_PER_CONNECTION`) is NOT consulted here
	 * because no subscription is being created; cap enforcement belongs
	 * on the actual subscribe action. If the caller plans to follow a
	 * `null` return with a `ws.subscribe`, route through
	 * `platform.subscribe` for atomic gate + subscribe + cap + state
	 * update instead.
	 *
	 * Returns a `Promise` because the user's subscribe / subscribeBatch
	 * hook may be async (the framework awaits the hook before inspecting
	 * its return). Callers must `await` the result. Fail-closed: a
	 * throwing user hook denies with `'INTERNAL_ERROR'` rather than
	 * crashing the caller. Past 4096 unanswered calls on one connection, or
	 * 16384 started without a pause, it resolves to `'RATE_LIMITED'` until none
	 * is unanswered. Do not call it in a subscribe hook for the topic that hook
	 * is deciding, because it runs the hook again.
	 *
	 * Pass `{ requireGrant: true }` for a client-named observer such as a
	 * presence or cursor snapshot. Confirmed membership is required when wire
	 * authorization is armed, a prefix gate matches, or an exported hook lacks
	 * the observer-check opt-in. A held topic remains subject to the hook and
	 * a second membership check after it settles. An unarmed public observer
	 * may use an explicitly opted-in side-effect hook, which receives
	 * `authorizationOnly: true` and skips subscription side effects.
	 * Observer mode uses the configured client wire-topic alphabet. Ordinary
	 * server checks may authorize a topic before establishing membership.
	 *
	 * A plugin that puts connections on a channel of its own passes it as
	 * `tap`: `__name:` followed by `topic`. Confirmed membership of it then
	 * counts like that of the topic, before and after the hook. A name of
	 * another form, or for another topic, is ignored. When the answer depends on
	 * the channel alone, the call sets `tapOnly` on the options object: do not
	 * keep the connection on the channel longer than whoever put it there.
	 *
	 * @example
	 * ```js
	 * // Inside a stream-RPC handler that gates before running the
	 * // loader, and subscribes only if the loader succeeds:
	 * const denial = await platform.checkSubscribe(ws, topic);
	 * if (denial) return reply({ id, ok: false, error: denial });
	 * const initial = await loader(args, ws);
	 * const refused = await platform.subscribe(ws, topic);
	 * if (refused) return reply({ id, ok: false, error: refused });
	 * onJoin(ws, topic);
	 * reply({ id, ok: true, data: initial, topic });
	 * ```
	 */
	checkSubscribe(
		ws: PortableWebSocket<any>,
		topic: string,
		options?: { requireGrant?: boolean; tap?: string; tapOnly?: boolean }
	): Promise<string | null>;

	/**
	 * Arm wire-subscribe authorization for this worker (the programmatic
	 * equivalent of the `websocket.authorizeWireSubscribe` option). Once armed,
	 * a CLIENT-initiated `subscribe` / `subscribe-batch` frame is honored only
	 * for a topic the server already authorized for that connection via
	 * `platform.subscribe`, unless the app exports its own `subscribe` /
	 * `subscribeBatch` hook (which then decides). Pass `'strict'` to require
	 * BOTH that server grant and an application-hook allow; strict is latched and
	 * cannot be downgraded by a later legacy call. Server-side `platform.subscribe`
	 * is the trusted grant-establishing path and is never gated by this;
	 * `platform.checkSubscribe(ws, topic, { requireGrant: true })` - the
	 * observer-lane mode - requires confirmed membership whenever armed, a prefix
	 * gate matches, or the exported hooks lack the observer-check opt-in.
	 *
	 * Arming, and a later change to strict, end the subscriptions clients already
	 * made that the new policy refuses. The client gets `subscribe-denied`.
	 *
	 * For a framework that owns subscription authorization and routes every
	 * legitimate subscribe through `platform.subscribe` (e.g. svelte-realtime,
	 * which gates each subscription in its stream RPC): call once at startup,
	 * before connections arrive. Idempotent and worker-wide; call it from each
	 * worker's startup hook rather than expecting one worker's call to mutate
	 * another worker's JavaScript realm.
	 */
	authorizeWireSubscribe(): 'legacy' | 'strict';
	authorizeWireSubscribe(mode: 'legacy' | 'strict'): 'legacy' | 'strict';

	/**
	 * Install a worker-wide policy for outbound application delivery, once,
	 * during init in every worker. A second installation throws. Re-read
	 * authoritative session and membership state here when it can change after
	 * subscribe; only a literal true admits a message.
	 *
	 * Every adapter-built frame carrying application data is checked per
	 * recipient: sends, publishes, batches, replay, resume flushes, relayed
	 * frames, requests and binary wire frames. Payload-free adapter markers
	 * (gap, truncation) and protocol control frames are not checked. A
	 * synchronous answer delivers at once; a promise or other thenable holds
	 * that frame, and every later frame for the socket, control frames and
	 * markers included, queues behind it in order. Frames held behind transport
	 * backpressure are decided after drain. The payload bytes held count in
	 * `bufferedAmount` and the pressure sample.
	 *
	 * With a policy installed a publish no longer uses the native topic
	 * fan-out: it walks the topic's local subscribers and sends to each one
	 * separately, so it costs O(subscribers) per publish in production
	 * (O(connections) under createTestServer and the Vite plugin). It still returns
	 * true when the topic had a subscriber, whatever each send returned.
	 *
	 * A refusal ends the connection with 1013, a retry-class close: the bundled
	 * client reconnects after its base reconnect delay (about 3 s; each
	 * successful connection resets its backoff) and the admission hooks decide
	 * again. Unsubscribe a connection when its access changes, or a hook that
	 * still admits a refused topic repeats the refusal once per reconnect
	 * interval. A throw, a non-boolean answer or a decision slower than
	 * `timeoutMs` ends it with 1011. Both discard what it still held and emit
	 * a `delivery-authorization.*` diagnostic whose `reason` tells them apart
	 * (its `closeCode` is null when the connection was already closed when the
	 * decision landed). A `request` whose frame was held and then refused
	 * rejects as never sent. Every operation a policy issues through the adapter
	 * while a policy call is running (send, publish, control frame, end) runs after the whole
	 * platform call being decided, in the order issued, and none while a
	 * policy call is running; a refused connection is closed once that call
	 * finished. A nested publish or wire send validates seq options, captures
	 * scalar options and entry references, and serializes its JSON data
	 * payload at the call, throwing synchronously there; queued delivery reuses
	 * those call-time JSON bytes rather than serializing again. Codec encoding,
	 * codec state, sequence allocation and relay still run after the enclosing
	 * platform call returns, so only a wire codec and its live input object
	 * have to stay unchanged until then. Exceptions: `publishWireBatch`
	 * captures each entry's data JSON at the call while invalid topic or event
	 * names throw on drain, and `sendWire` / `sendWireBatch` to a connection
	 * holding an active binary capability (with a stateful codec for
	 * `sendWireBatch`) capture no JSON up front, so if the codec declines on
	 * drain an unserializable value fails then. A queued wire send returns 0; a
	 * publish reports current subscribers (or relay), not eventual admission. A
	 * failure of the queued part (codec encode throw or deferred drain failure)
	 * fails the policy recipient with 1011. A nested publishGame returns
	 * { seq: null, delivered: 0 }: queued, with no sequence assigned yet.
	 * Plugin helpers such as `replay.replay()` make one platform
	 * call per frame. After a connection's close event, sends to it fail as on the
	 * closed socket and publishes skip it.
	 * A send followed by a direct `ws.end()` delivers only frames already
	 * handed to the transport. Raw `ws.send` / `ws.publish` calls, and bytes
	 * the transport already accepted, are outside the policy.
	 */
	authorizeDelivery(
		authorize: (ws: WebSocket<unknown>, delivery: DeliveryAuthorizationContext) => boolean | PromiseLike<boolean>,
		options?: DeliveryAuthorizationOptions
	): void;

	/**
	 * Opt-in: ask `observer` once about every event published to a topic, before
	 * this worker sends it to the topic's subscribers. For metering application
	 * data. It covers `publish`, `batch`, `publishBatched`, `publishWire`,
	 * `publishWireBatch`, `publishGame`, `deliverReceived`,
	 * `deliverReceivedBatch` and events relayed from other workers, but not what
	 * is addressed to a connection, nor replay. An event without a subscriber on
	 * this worker is not asked about.
	 *
	 * A refused event is treated like one that nobody here is subscribed to: it
	 * is still relayed, and every worker asks its own observer. An observer that
	 * throws or returns anything else, such as a promise, refuses the event.
	 *
	 * Throws while another observer is installed. The returned function removes
	 * this one; deliveries it has already allowed are still settled.
	 */
	observeDelivery(observer: DeliveryObserver): () => void;

	/**
	 * Unsubscribe a connection from a topic from server-side code.
	 * Symmetric counterpart to `platform.subscribe()`.
	 *
	 * Idempotent: returns `false` if the connection was not subscribed,
	 * otherwise removes the subscription, decrements `totalSubscriptions`,
	 * fires `hooks.ws.unsubscribe` (informational, not a gate - mirrors
	 * the wire-level unsubscribe path), and returns `true`.
	 *
	 * The decrement describes LIVE connections. Once a socket's close has
	 * been accounted, every membership it held has already been deducted.
	 * The close hook still sees the topic names in its snapshot. A late
	 * call cannot deduct those memberships again.
	 *
	 * A topic whose subscribe is still in flight (parked in an async
	 * authorization-hook await) is tombstoned instead: the pending grant
	 * is discarded when the awaited subscribe lands, and the cancel
	 * counts as a removal (`true`).
	 *
	 * If the closed socket refuses the removal, this returns `false`, increments
	 * `platform.closedWsAborts` and skips the unsubscribe hook.
	 */
	unsubscribe(ws: PortableWebSocket<any>, topic: string): boolean;

	/**
	 * Authorize a connection to publish to `topic` via the client-driven relay
	 * (`game`) lane - the trusted server-side dual of `platform.subscribe`. Bind
	 * this at join, after the connection is authorized for the room.
	 *
	 * A client `game` frame carries NO topic; the server derives it from this
	 * binding, so a client can only publish to a room it was granted. A
	 * connection holds at most one publish binding (one room per socket); a
	 * second call re-binds to the new topic. This is the general
	 * publish-authorization primitive - a real-time game session is its first
	 * consumer, but any app can grant a client the right to publish to a room.
	 *
	 * The client sends `{ type: 'game', event, data, id? }`; the server stamps a
	 * monotonic per-room `seq` and fans `{ topic, event, data, seq, id? }` out to
	 * the room's other subscribers (the sender is excluded - it predicts locally
	 * from its own input). An ungranted or malformed frame is answered to the
	 * sender with `{ type: 'game-denied', reason, id? }`.
	 *
	 * Closed-WS safe: returns `false` (and bumps `platform.closedWsAborts`) if the
	 * socket has closed or is closing, otherwise binds and returns `true`. A topic
	 * `platform.subscribe` would refuse as `INVALID_TOPIC` (empty, over 256
	 * UTF-16 units, a quote, backslash, control character or unpaired
	 * surrogate) is not granted: the call returns `false` and binds nothing.
	 * Throws when the runtime has more than one I/O worker: this lane's sequencer
	 * is deliberately single-home. A clustered deployment may keep one I/O
	 * worker and use the remaining workers as compute workers, or supply an
	 * external authoritative room sequencer instead.
	 */
	grantPublish(ws: PortableWebSocket<any>, topic: string): boolean;

	/**
	 * Clear a connection's client-publish binding - the dual of `unsubscribe`,
	 * for session end. After this the connection's `game` frames are denied
	 * (`game-denied` `FORBIDDEN`) until re-granted. Idempotent: returns `true` if
	 * a binding was cleared, `false` if there was none (or the socket had closed).
	 */
	revokePublish(ws: PortableWebSocket<any>): boolean;

	/**
	 * The topic a connection is currently bound to publish to via the `game`
	 * lane, or `null` when it holds no grant. Read-only introspection.
	 */
	publishGrant(ws: PortableWebSocket<any>): string | null;

	/**
	 * Relay a `game`-lane message to a topic's local subscribers from
	 * server-side code, EXCLUDING `senderWs` and echoing its client `id`. The
	 * server stamps the per-room `seq`. This is the same primitive the wire-level
	 * `game` handler calls after resolving the topic from the sender's grant;
	 * call it directly to inject a server-authored frame into the relay sequence
	 * (e.g. a bot's input). Returns the stamped `seq` and the number of
	 * subscribers delivered to.
	 * Throws in a topology with more than one I/O worker for the same reason as
	 * `grantPublish`: local fan-out cannot satisfy the cluster-wide contract.
	 *
	 * Egress note: this is the one publish with a socket in hand, so its
	 * `websocket.egress` tenant is the SENDER's frozen `attribution` tenant
	 * id (never the `egressTenantOf` topic resolver). A ceiling refusal
	 * returns `{ seq: null, delivered: 0 }` with no sequence consumed.
	 * Inside an authorizeDelivery callback, the same result means this operation
	 * is queued: it has assigned no sequence or delivered any frame yet. The
	 * result stays unchanged; call outside the policy when the assigned sequence
	 * is needed.
	 */
	publishGame(
		senderWs: PortableWebSocket<any> | null,
		topic: string,
		event: string,
		data?: unknown,
		id?: number | string
	): { seq: number | null; delivered: number };

	/**
	 * Live snapshot of worker-local backpressure signals.
	 *
	 * Sampled by a coarse 1 Hz timer (configurable via
	 * `WebSocketOptions.pressure.sampleIntervalMs`). Reading the snapshot
	 * is a property access; no I/O or computation per read.
	 *
	 * `reason` is the most urgent active signal. Precedence is fixed:
	 * `MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS`. A
	 * worker under multiple stresses reports the highest-priority one.
	 * `'CAPACITY'` appears only when the protection posture is engaged (see
	 * `protection`); `'CPU_QUOTA'` and `'PSI'` only on hosts exposing the
	 * kernel sources.
	 *
	 * @example
	 * ```js
	 * export async function POST({ platform, request }) {
	 *   if (platform.pressure.reason === 'MEMORY') {
	 *     return new Response('Try again shortly', { status: 503 });
	 *   }
	 *   const todo = await db.create(await request.formData());
	 *   platform.publish('todos', 'created', todo);
	 *   return new Response('OK');
	 * }
	 * ```
	 */
	readonly pressure: PressureSnapshot;

	/**
	 * Live protection posture: `'normal'`, `'elevated'`, or `'siege'`. Resolves
	 * the operator's `WebSocketOptions.protection` setting against the current
	 * pressure (when set to `'auto'`); a pinned value reads back as itself, and
	 * an absent setting reads `'normal'`. Reading is a property access. Governs
	 * only NEW-upgrade admission; existing connections are never affected.
	 *
	 * Use it in hook code to tighten an extension's behaviour under load, e.g.
	 * require a capability cookie only when `platform.protection !== 'normal'`.
	 */
	readonly protection: 'normal' | 'elevated' | 'siege';

	/**
	 * The active metrics registry: either the registry configured via
	 * `WebSocketOptions.metrics`, attached at runtime via
	 * `platform.setMetrics(registry)`, or the adapter's own built-in registry
	 * created lazily on first access. This is the SAME instance the adapter
	 * populates with admission/posture instruments, so a scrape route can
	 * expose its Prometheus-text output directly or create custom counters,
	 * gauges, and histograms in `init({ platform })` with nothing to configure.
	 * An application that never reads `platform.metrics` or calls
	 * `platform.metricsSnapshot()` pays nothing: adapter instruments bind only
	 * once a registry exists.
	 *
	 * @example
	 * ```js
	 * // src/routes/metrics/+server.js
	 * export const GET = async ({ platform }) =>
	 *   new Response(await platform.metricsSnapshot(), {
	 *     headers: { 'content-type': 'text/plain; version=0.0.4' }
	 *   });
	 * ```
	 */
	readonly metrics: MetricsRegistry;

	/**
	 * Attach a live `MetricsRegistry` to this worker at runtime, typically inside
	 * your `hooks.ws` `init({ platform })` hook.
	 *
	 * Use this instead of `WebSocketOptions.metrics` when your application owns
	 * a single shared metrics registry in its server module graph and does not
	 * want the build to bundle a second entry point for the metrics module. Every
	 * adapter counter, gauge, and optional histogram - including pre-hook upgrade
	 * refusals (`403` `bad_origin`, `429` `ip_rate_limit`, `503`
	 * `connection_capacity` / `deferred_overflow` / `over_capacity` / `siege`),
	 * transport RED metrics, and `platform.metricsSnapshot()` - binds to this
	 * registry immediately, and any pre-attach upgrade counts recorded during the
	 * boot window are replayed onto it.
	 *
	 * Idempotent when called again with the exact same registry reference;
	 * replaces a lazily created built-in registry when no application
	 * instruments have been registered on it yet; throws `TypeError` if
	 * `registry` does not implement `counter` and `gauge`, and throws `Error` if
	 * a different user registry is already configured or if instruments were
	 * already registered on the built-in `platform.metrics` registry.
	 * Worker-local: call it from each worker's `init` hook in clustered mode.
	 *
	 * @example
	 * ```js
	 * // src/hooks.ws.js
	 * import { metrics } from '#lib/server/metrics.js';
	 *
	 * export function init({ platform }) {
	 *   platform.setMetrics(metrics);
	 * }
	 * ```
	 */
	setMetrics(registry: MetricsRegistry): void;

	/**
	 * Cluster-wide metrics in Prometheus text format.
	 *
	 * When no registry was configured through `WebSocketOptions.metrics` or
	 * `platform.setMetrics()`, the first call activates the adapter's built-in
	 * registry lazily and includes both adapter families and custom instruments
	 * registered on that built-in `platform.metrics` registry (summed across
	 * workers; counters and histograms carried across restarts).
	 *
	 * `platform.metrics.serialize()` renders ONE worker: every worker thread
	 * builds its own registry, and they all serve the same port, so a scrape
	 * lands on an arbitrary worker and gets an arbitrary fraction of the truth.
	 * Counters appear to jump backwards between scrapes, gauges alias across
	 * workers, and every `rate()` over them is noise. There is no per-worker
	 * port to scrape instead - this is the way to get the whole picture.
	 *
	 * Each metric combines by its declared law: counters and per-worker
	 * quantities add, process-wide readings and saturation take the worst,
	 * sample freshness takes the stalest.
	 *
	 * For an application-supplied registry (`WebSocketOptions.metrics` or
	 * `platform.setMetrics(registry)`), this reports the ADAPTER's metrics only:
	 * what crosses the thread boundary is the values the adapter itself wrote,
	 * keyed by its own declared names, never your registry's rendered text. A
	 * prefix therefore affects only `platform.metrics.serialize()`; this
	 * snapshot always emits unprefixed adapter names, and `serialize()` is not
	 * required. A metric registered on a supplied registry is not included in
	 * the snapshot; read those from `platform.metrics` per worker.
	 *
	 * Cluster counters do not decrease between consecutive documents from one
	 * process. That takes three mechanisms, because a summed counter can fall
	 * for three different reasons and only one of them involves a restart:
	 *
	 * - A worker that EXITS has its final counter totals carried forward, so a
	 *   replacement starting at zero does not drop the sum.
	 * - A LIVE worker that misses the collection deadline - a long synchronous
	 *   stretch, a major collection - contributes its last known counter totals
	 *   rather than dropping out. A per-worker counter never decreases, so
	 *   re-using its previous total undercounts it for that scrape instead of
	 *   erasing it.
	 * - A DEGRADED document omits counter families entirely rather than
	 *   publishing one worker's fraction of them. A gap reads as staleness; a
	 *   smaller value for a growing series reads as a counter reset, and the
	 *   recovery then gets charged as traffic that never happened.
	 *
	 * Only counters are carried - a gauge describes a live worker, and a stale
	 * connection count is a wrong number rather than a lagging one. So gauges
	 * DO dip when a worker is missing, which is what
	 * `metrics_snapshot_workers_reporting` is for.
	 *
	 * The residual is one-directional: a total can lag reality by up to one
	 * collection interval of one worker's traffic. It does not go backwards.
	 *
	 * The document always carries `metrics_snapshot_workers_expected` and
	 * `metrics_snapshot_workers_reporting`. Reporting means more than answering
	 * IPC: every required counter factory must be registered and every required
	 * worker gauge must have produced a numeric sample. An empty, restarted, or
	 * partly initialized worker therefore lowers reporting instead of silently
	 * omitting families from a document that claims completeness. When the two
	 * values differ, alert on the partial answer rather than reading a summed
	 * series dip as a real traffic drop.
	 *
	 * It also carries `metrics_snapshot_degraded`, `1` when the collection did
	 * not complete at all and the document is this worker alone. That case
	 * needs its own flag: a worker that never heard back from the primary does
	 * not know how many siblings it has, so expected and reporting would agree
	 * with each other and the partial-answer alert above would stay silent.
	 *
	 * One collection runs at a time across the whole cluster - a request that
	 * arrives while one is open joins it - so hitting the route hard cannot fan
	 * out into a cluster broadcast per request. The bound is enforced by the
	 * primary, not per worker: N workers each admitting one collection that
	 * fans out to all N would be the amplification it is meant to prevent.
	 *
	 * In a single-process deployment this still merges (of one worker), so the
	 * document has the same shape either way and enabling `CLUSTER_WORKERS`
	 * does not change what your dashboard reads.
	 *
	 * @param options.timeoutMs How long to wait for workers to report, clamped
	 *   to 50-10000ms. Default 2000. The ceiling sits below a default Prometheus
	 *   scrape timeout on purpose: a slower snapshot is useless to its caller,
	 *   and one generous deadline would become the wait for every caller that
	 *   joins that collection.
	 *
	 * @example
	 * ```js
	 * // src/routes/metrics/+server.js
	 * export const GET = async ({ platform }) => {
	 *   const body = await platform.metricsSnapshot();
	 *   return new Response(body, {
	 *     headers: { 'content-type': 'text/plain; version=0.0.4' }
	 *   });
	 * };
	 * ```
	 */
	metricsSnapshot(options?: { timeoutMs?: number }): Promise<string>;

	/**
	 * Register a callback fired on each pressure-state transition (when
	 * `pressure.reason` changes between samples). Fired at most once per
	 * sample tick. Returns an unsubscribe function.
	 *
	 * Use this for push-style reaction: pause background streams when the
	 * worker is under load, resume them when it recovers.
	 *
	 * Callbacks run synchronously inside the sampler. A listener that throws
	 * or rejects does not break the sampler or other listeners; the error is
	 * logged and the next listener still runs.
	 *
	 * @example
	 * ```js
	 * export function open(ws, { platform }) {
	 *   const off = platform.onPressure(({ reason, active }) => {
	 *     ws.send(JSON.stringify({ topic: '__pressure', event: reason, data: { active } }));
	 *   });
	 *   ws.getUserData().__offPressure = off;
	 * }
	 *
	 * export function close(ws) {
	 *   ws.getUserData().__offPressure?.();
	 * }
	 * ```
	 */
	onPressure(cb: (snapshot: PressureSnapshot) => void): () => void;

	/**
	 * Register a callback fired once per sample window with the list of
	 * topics whose publish rate has crossed `topicPublishRatePerSec` or
	 * `topicPublishBytesPerSec` for that window. Each entry is
	 * `{ topic, messagesPerSec, bytesPerSec }`.
	 *
	 * Use this to log, page on-call, or apply a per-topic backpressure
	 * response. Registering at least one callback suppresses the
	 * default throttled `console.warn` output - the user owns the
	 * surface at that point.
	 *
	 * Callbacks run synchronously inside the sampler. A listener that
	 * throws or rejects does not break the sampler or other listeners;
	 * the error is logged and the next listener still runs. Returns an
	 * unsubscribe function.
	 *
	 * @example
	 * ```js
	 * adapter({
	 *   websocket: {
	 *     pressure: {
	 *       topicPublishRatePerSec: 10000,
	 *       topicPublishBytesPerSec: 5 * 1024 * 1024
	 *     }
	 *   }
	 * });
	 *
	 * // In a server hook or load function:
	 * platform.onPublishRate((events) => {
	 *   for (const e of events) {
	 *     metrics.record('runaway_publisher', { topic: e.topic, rate: e.messagesPerSec });
	 *   }
	 * });
	 * ```
	 */
	onPublishRate(cb: (events: TopicPublishRate[]) => void): () => void;

	/**
	 * Get a scoped helper for a topic. Reduces repetition when publishing
	 * multiple events to the same topic, and provides CRUD shorthand methods
	 * that pair with the client's `crud()` helper.
	 *
	 * @param topic - Topic string (e.g. `'todos'`, `'user:123'`)
	 *
	 * @example
	 * ```js
	 * // In a form action:
	 * export async function POST({ platform, request }) {
	 *   const todos = platform.topic('todos');
	 *   const todo = await db.create(await request.formData());
	 *   todos.created(todo);   // clients see 'created' event
	 * }
	 *
	 * export const actions = {
	 *   update: async ({ platform, request }) => {
	 *     const todos = platform.topic('todos');
	 *     const todo = await db.update(await request.formData());
	 *     todos.updated(todo); // clients see 'updated' event
	 *   },
	 *   delete: async ({ platform, request }) => {
	 *     const todos = platform.topic('todos');
	 *     const id = (await request.formData()).get('id');
	 *     await db.delete(id);
	 *     todos.deleted({ id }); // clients see 'deleted' event
	 *   }
	 * };
	 * ```
	 */
	topic(topic: string): TopicHelper;

	/**
	 * Current generation of a topic's seq space. A reconnecting client
	 * presents the epoch it last saw per topic (alongside its `lastSeenSeqs`);
	 * compare each to this value in your `resume` hook to decide whether the
	 * client's offset is still valid (gap-fill) or points into a seq space
	 * that has since reset (cold-rehydrate).
	 *
	 * In a single worker the seq counters live in process memory and all
	 * reset together on a restart, so every topic normally shares the one
	 * per-process generation. A topic whose cluster-relayed history a worker
	 * proved it lost carries a minted per-topic value on that worker instead
	 * (each worker's generation is already its own random latch, so only the
	 * losing worker's answer could still match a pre-loss offset), and such
	 * offsets then cold-rehydrate rather than gap-fill past frames their
	 * holder never received. A backend with its own per-topic seq authority
	 * (a shared store) reports a per-topic value of the same shape.
	 */
	topicEpoch(topic: string): number;

	/**
	 * Mint this topic a fresh seq-space generation on THIS worker and return
	 * it, so every offset a client recorded under the previous epoch
	 * mismatches at its next resume and cold-rehydrates instead of
	 * gap-filling. The escape hatch for changing a topic's seq AUTHORITY -
	 * the explicit lane is single-authority per topic, and moving a topic
	 * between authorities (counter to external allocator, partition to
	 * partition, a reset store) leaves client offsets pointing into a seq
	 * space that no longer continues them, with nothing else repudiating
	 * them. Worker-local: call it on each worker where the authority change
	 * lands (app code runs on every worker); the epoch is equality-only, so
	 * independently minted values repudiate old offsets on every worker
	 * identically. The subscribe ack and every resume compare pick the new
	 * value up immediately. A bumped topic never answers its earlier
	 * generation again, however many other topics are bumped later.
	 */
	bumpTopicEpoch(topic: string): number;

	/**
	 * Current wall-clock time in milliseconds since the epoch, read through the
	 * adapter's injectable runtime so plugins and app code share one swappable
	 * clock a controlled harness can seed. Coarsely cached (about 1 Hz), so it
	 * is for timestamps and throttle windows rather than sub-millisecond timing.
	 */
	now(): number;

	/**
	 * Strictly-forward monotonic time in milliseconds, immune to wall-clock
	 * steps. Use for measuring durations; pair two reads and subtract.
	 *
	 * The value is anchored to the Unix epoch: the wall-clock time when the
	 * runtime loaded in this worker, plus the monotonic time elapsed since. It
	 * is therefore epoch-scale, comparable in magnitude with `now()`, and
	 * differs from it by the wall-clock drift or steps since that moment. Each
	 * worker thread anchors when it loads, so a worker started later (a
	 * respawn) can sit off its siblings by that drift: compare readings within
	 * one worker only. Under a controlled clock, such as the simulator's
	 * virtual time, it returns that clock's values instead.
	 */
	monotonic(): number;

	/**
	 * A hybrid logical clock stamp for events that must order consistently
	 * across workers (or across a coarse / briefly-backward wall clock).
	 *
	 * - `wall` is a non-decreasing wall-clock value in epoch milliseconds,
	 *   sourced from the injectable runtime clock. It never moves backward:
	 *   a same-millisecond or backward clock read holds the previous value.
	 * - `logical` is a tiebreaker that resets to `0` whenever `wall` advances
	 *   and increments when two stamps share a millisecond, so the
	 *   `(wall, logical)` pair is a strict per-process ordering.
	 * - `nodeId` is a short, stable per-process identity assigned once at
	 *   init from the injectable runtime RNG (a seeded harness reproduces it);
	 *   in clustered mode it is effectively the worker identity.
	 *
	 * Call only when an event needs a causal stamp - it is intentionally off
	 * the per-publish hot path.
	 */
	hlc(): { wall: number; logical: number; nodeId: string };

	/**
	 * Random source read through the adapter's injectable runtime, so a seeded
	 * harness can make values reproducible while production uses the native RNG.
	 */
	random: {
		/** A float in `[0, 1)`, the `Math.random()` contract. */
		float(): number;
		/** An unsigned 32-bit integer. */
		u32(): number;
		/** A RFC 4122 v4 UUID string. */
		uuid(): string;
		/** `n` random bytes. */
		bytes(n: number): Uint8Array;
	};
}

export interface TopicHelper {
	/** Publish a custom event to this topic. */
	publish(event: string, data?: unknown, options?: { relay?: boolean; seq?: boolean | number | bigint | null; epoch?: number | null; compress?: boolean; jitterMs?: number; onCommit?: (commit: PublishCommit) => void }): void;
	/** Shorthand for `.publish('created', data)`. Pairs with `crud()` / `lookup()`. */
	created(data?: unknown, options?: { relay?: boolean; seq?: boolean | number | bigint | null; epoch?: number | null; compress?: boolean; jitterMs?: number; onCommit?: (commit: PublishCommit) => void }): void;
	/** Shorthand for `.publish('updated', data)`. Pairs with `crud()` / `lookup()`. */
	updated(data?: unknown, options?: { relay?: boolean; seq?: boolean | number | bigint | null; epoch?: number | null; compress?: boolean; jitterMs?: number; onCommit?: (commit: PublishCommit) => void }): void;
	/** Shorthand for `.publish('deleted', data)`. Pairs with `crud()` / `lookup()`. */
	deleted(data?: unknown, options?: { relay?: boolean; seq?: boolean | number | bigint | null; epoch?: number | null; compress?: boolean; jitterMs?: number; onCommit?: (commit: PublishCommit) => void }): void;
	/** Shorthand for `.publish('set', value)`. Pairs with `count()`. */
	set(value: number, options?: { relay?: boolean; seq?: boolean | number | bigint | null; epoch?: number | null; compress?: boolean; jitterMs?: number; onCommit?: (commit: PublishCommit) => void }): void;
	/** Shorthand for `.publish('increment', amount)`. Pairs with `count()`. */
	increment(amount?: number, options?: { relay?: boolean; seq?: boolean | number | bigint | null; epoch?: number | null; compress?: boolean; jitterMs?: number; onCommit?: (commit: PublishCommit) => void }): void;
	/** Shorthand for `.publish('decrement', amount)`. Pairs with `count()`. */
	decrement(amount?: number, options?: { relay?: boolean; seq?: boolean | number | bigint | null; epoch?: number | null; compress?: boolean; jitterMs?: number; onCommit?: (commit: PublishCommit) => void }): void;
}

// `upgradeResponse` is exported from the 'svelte-adapter-uws/upgrade-response' subpath, not
// from this root module - see src/upgrade-response.d.ts for the helper and its docs.

export default function adapter(options?: AdapterOptions): Adapter;
