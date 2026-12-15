import type { WebSocket } from 'uWebSockets.js';
import type {
	MetricsRegistry,
	MessageAdmissionOptions,
	EgressOptions,
	Platform,
	WaitingRoomRenderer,
	WebSocketHandler,
	WebSocketOptions,
	UpgradeContext
} from './index.js';

export interface TestServerOptions<UserData = unknown> {
	/** Integer port from 0 to 65535. The default 0 selects an available port. */
	port?: number;
	/** Optional bind address. Omit to preserve the native wildcard listener. */
	host?: string;
	/** WebSocket endpoint path. @default '/ws' */
	wsPath?: string;
	/** WebSocket handler hooks (same shape as hooks.ws.ts exports). */
	handler?: TestWebSocketHandler<UserData>;
	/** Validate the production worker settings. The test server runs in this process. */
	workers?: WebSocketOptions['workers'];
	/**
	 * Arm wire-subscribe authorization, mirroring
	 * `adapter({ websocket: { authorizeWireSubscribe: true } })`. A client may
	 * then only (re)subscribe to a topic the server already granted for that
	 * connection, unless the app ships its own subscribe hook.
	 *
	 * Declared here because an app verifying its own tenancy boundary against
	 * this server must be able to ARM the same posture production runs. Without
	 * it a TypeScript caller writes `createTestServer({})`, the grant conjunct
	 * never fires, and the double answers permissively where production denies -
	 * the exact shape of green false negative this harness exists to avoid.
	 * Use `'strict'` to require BOTH the server grant and an application-hook
	 * allow. Any other non-boolean value throws, matching adapter and Vite.
	 */
	authorizeWireSubscribe?: boolean | 'strict';
	/**
	 * Allow clients to subscribe to `__`-prefixed system topics, mirroring
	 * `adapter({ websocket: { allowSystemTopicSubscribe: true } })`.
	 */
	allowSystemTopicSubscribe?: boolean;
	/**
	 * Allow non-ASCII topic names, mirroring
	 * `adapter({ websocket: { allowNonAsciiTopics: true } })`.
	 */
	allowNonAsciiTopics?: boolean;
	/** Path of the auto-mounted admin route. @default '/__realtime' */
	adminPath?: string;
	/** Readiness probe path. @default '/readyz' */
	readinessCheckPath?: string;
	/** Liveness probe path. @default '/healthz' */
	healthCheckPath?: string;
	/**
	 * Spread reconnect attempts over this window (ms) so a mass disconnect does
	 * not return as a synchronized thundering herd. Mirrors the production
	 * handler's setting of the same name.
	 */
	reconnectDispersalMs?: number;
	/**
	 * Admission control on the WebSocket upgrade path. Same
	 * wiring as the production adapter's `websocket.upgradeAdmission`
	 * setting. The layers are opt-in and default to disabled (`0`);
	 * `maxDeferred` defaults to `1024` only while pacing is enabled.
	 *
	 * - `maxConcurrent` caps how many upgrades may be in flight at once.
	 *   Crossed requests get a fast `503 Service Unavailable` before
	 *   any per-request work (no header walk, no cookie parsing).
	 * - `maxConnections` caps reserved upgrades plus live sockets and
	 *   holds each permit through the close callback.
	 * - `maxConnectionsPerIp` limits pending and open sockets per address.
	 * - `firstMessageTimeoutMs` closes a silent connection after opening.
	 * - `perTickBudget` caps how many `res.upgrade()` calls run per
	 *   event-loop tick. Once spent, subsequent calls are deferred via
	 *   `setImmediate`; `maxDeferred` bounds those retained callbacks and
	 *   sheds overflow with `503 Service Unavailable`.
	 *
	 * Useful in integration tests that want to assert the admission
	 * shed-shape under a real connection storm without booting a full
	 * SvelteKit app. Production users configure the same options via
	 * `adapter({ websocket: { upgradeAdmission: { ... } } })`.
	 */
	upgradeAdmission?: {
		maxConcurrent?: number;
		maxConnections?: number;
		maxConnectionsPerIp?: number;
		firstMessageTimeoutMs?: number;
		perTickBudget?: number;
		/** Finite pacing-queue ceiling; default `1024`, and `0` retains none. */
		maxDeferred?: number;
		waitingRoom?: false | {
			path?: string;
			admitCheckPath?: string;
			retryAfterSeconds?: number;
			pollIntervalMs?: number;
			appName?: string;
			statusUrl?: string;
			supportUrl?: string;
			incidentId?: string;
			/** Full HTML document satisfying the public `AccessibleWaitingDocument` baseline. */
			template?: string;
			/**
			 * In-process equivalent of the production renderer module. The
			 * production adapter accepts a module path; the test server accepts
			 * the renderer function itself so locale behavior can be exercised.
			 */
			renderer?: WaitingRoomRenderer;
		};
	};
	/** Established-message admission, identical to `WebSocketOptions.messageAdmission`. */
	messageAdmission?: MessageAdmissionOptions;
	/**
	 * Publish-egress ceilings, identical to `WebSocketOptions.egress` and
	 * enforced by the same shared account: every fan-out mirror charges
	 * serialized wire bytes times local recipients, refusals are pre-hoc
	 * (the publish returns its refusal shape and delivers nothing), relayed
	 * frames are never refused, and the tenant resolver is the handler's
	 * `egressTenantOf` export exactly as in production. Refusals increment
	 * `egress_refused_total{scope}` on a configured `metrics` registry, and
	 * `platform.pressure.egress` carries LIVE CUMULATIVE totals (this
	 * harness runs no sampler window).
	 */
	egress?: EgressOptions;
	/**
	 * Protection posture, mirroring the production handler's `protection`
	 * option: `'elevated'`/`'siege'` pin a level (siege refuses every new
	 * upgrade), `'auto'` resolves from the gate. A running server can be
	 * moved between levels with the test-only `platform.__setProtection()`.
	 */
	protection?: 'normal' | 'elevated' | 'siege' | 'auto';
	/**
	 * Prometheus-style registry, mirroring the production handler's
	 * `metrics` option (and also attachable at runtime via
	 * `platform.setMetrics(registry)`) at the upgrade branches this harness mirrors:
	 * `upgrade_admitted_total` and `upgrade_rejected_total` with reasons
	 * `siege`, `over_capacity`, `connection_capacity`, `cursor_lane`, `auth_rejected`,
	 * `hook_error`, `duplicate_header`, `ambiguous_framing`, `malformed_handshake` and `deferred_overflow`, plus the
	 * live `upgrade_inflight`, `upgrade_max_concurrent`,
	 * `upgrade_per_tick_budget`, `upgrade_admission_saturated`,
	 * `upgrade_admission_recoveries_total` and the pacing-queue trio
	 * `upgrade_deferred_depth`,
	 * `upgrade_deferred_oldest_age_seconds` (event-driven here) and
	 * `upgrade_deferred_rejected_total`. When `maxConnections` is enabled,
	 * the harness also emits the event-driven `ws_connection_headroom` gauge.
	 * The pressure-sampled gauges and the `ip_rate_limit`,
	 * `bad_origin` and `auth_timeout` reasons are production-only - the
	 * harness runs no pressure sampler, no per-IP limiter, no origin
	 * check, and no upgrade timeout. Established-message sheds emit
	 * `ws_message_admission_rejected_total{reason,scope}` exactly as
	 * production, and egress-ceiling refusals emit
	 * `egress_refused_total{scope}` exactly as production, alongside
	 * `egress_window_evicted_total{scope}` when the egress ledger drops a live
	 * usage window at its key cap.
	 */
	metrics?: MetricsRegistry;
	/**
	 * Optional primary-thread init hook, mirroring the production
	 * `websocket.primaryInit` option (here a live function, since the harness is
	 * in-process). Runs ONCE before `handler.init`; its return value is surfaced to
	 * `init` as `workerData`, so a test can assert the cross-worker shared-memory
	 * contract without spawning real worker threads. Omitted -> `workerData` is
	 * `null`, matching single-process mode.
	 */
	primaryInit?: (ctx: { env: NodeJS.ProcessEnv }) => any;
	/**
	 * Inbound WebSocket payload ceiling in bytes, enforced by the harness's
	 * real uWS socket AND reported by `platform.maxPayloadLength` from the
	 * same value - the two can never disagree. Defaults to `1048576` (1 MiB),
	 * the production default, so chunking code sized off the report survives
	 * against the real receiver.
	 *
	 * @default 1048576
	 */
	maxPayloadLength?: number;
	/**
	 * Per-connection outbound backpressure limit in bytes, mirroring
	 * `websocket.maxBackpressure`. Use an integer from 1 to 2147483647.
	 * Defaults to `1048576` (1 MiB).
	 *
	 * @default 1048576
	 */
	maxBackpressure?: number;
	/**
	 * Close a connection that stays pinned over `maxBackpressure`, mirroring
	 * `websocket.closeOnBackpressureLimit`.
	 *
	 * @default false
	 */
	closeOnBackpressureLimit?: boolean;
	/**
	 * Maximum milliseconds a backpressured socket waits for `drain` before a
	 * deferred `ws.end(code, reason)` escalates to `ws.close()`, mirroring
	 * `websocket.closeDrainTimeoutMs`.
	 *
	 * @default 5000
	 */
	closeDrainTimeoutMs?: number;
	/**
	 * Seconds of inactivity before the test socket closes, with the same range as
	 * `websocket.idleTimeout`. Use whole seconds from 8 through 960 inclusive,
	 * or `0` to disable the idle reaper and automatic ping. uWS checks for
	 * inactivity on a coarse (roughly four-second) timer.
	 *
	 * @default 120
	 */
	idleTimeout?: number;
	/**
	 * Ceiling on the harness's per-topic sequence registry, mirroring the
	 * production `websocket.maxTopicSeqEntries` option with the same guard,
	 * the same default, the same protected-eviction policy (passing over a
	 * live subscriber or an open resume buffer), and the same floor carry: a
	 * topic evicted and re-published resumes above its old counter. `0`
	 * disables the bound. Set a small value (e.g. `4`) to exercise eviction
	 * in a test without publishing a million topics.
	 *
	 * The harness is single-process, so it keeps ONE registry where
	 * production keeps a publish-counter map and a relay-observed map; the
	 * counter lane is what this mirrors.
	 *
	 * @default 1000000
	 */
	maxTopicSeqEntries?: number;
}

/**
 * Chaos / fault-injection scenario passed to `platform.__chaos`.
 *
 * Continuous scenarios (consulted on every outbound frame):
 * - `'drop-outbound'` discards outbound frames before they reach the wire
 *   with the configured `dropRate` (a probability in [0, 1]).
 * - `'slow-drain'` defers outbound frames by `delayMs` milliseconds via
 *   `setTimeout`. Order is preserved (every frame waits the same delay).
 * - `'ipc-reorder'` defers each outbound frame by an independently-random
 *   delay in `[0, maxJitterMs)`. Adjacent frames can arrive out of order,
 *   simulating cross-worker relay reordering or queue jitter. Use to
 *   verify protocol code (seq gap detection, idempotency keys, resume
 *   tokens) handles disordered delivery. `maxJitterMs` is capped at
 *   60_000 ms.
 *
 * One-shot trigger (does NOT change continuous chaos state):
 * - `'worker-flap'` closes every currently-live WebSocket connection
 *   with the configured `code` (default `1012`) and `reason` (default
 *   `'worker restart'`). The server stays alive and accepts new
 *   connections. Use to verify clients reconnect and resume correctly
 *   after a worker process restart in cluster mode. A numeric `code` and a
 *   string `reason` follow the `ws.end()` rule: a code that cannot be sent
 *   throws a TypeError before any connection is closed. A `code` that is not
 *   a number, or a `reason` that is not a string, falls back to the default.
 *
 * Pass `null` (or call with no argument) to clear the active continuous
 * scenario; the harness returns to its zero-overhead fast paths.
 *
 * **Scope.** This is a WebSocket-frame outbound chokepoint. It intercepts
 * what the test harness sends to its connected WS clients - every frame
 * routed through `sendOutboundT` (`platform.publish`, `platform.send`,
 * `platform.sendTo`, `platform.request`, the welcome envelope, subscribe
 * acks, the resumed ack). It does NOT cover transport-level traffic
 * outside the harness: an ioredis client, a pg connection, a NATS
 * subscription, or any backend you've wired up alongside the adapter
 * stays untouched. For cross-wire fault injection, wrap the transport
 * client at the integration layer using the same `createChaosState`
 * factory exported from `svelte-adapter-uws/testing` - see the README
 * "Wrap your own transport for cross-wire chaos" pattern.
 */
export type ChaosScenario =
	| { scenario: 'drop-outbound'; dropRate: number }
	| { scenario: 'slow-drain'; delayMs: number }
	| { scenario: 'ipc-reorder'; maxJitterMs: number }
	| { scenario: 'worker-flap'; code?: number; reason?: string };

/**
 * Worker platform exposed by `createTestServer`. Request IDs belong to hook
 * connection contexts. This server has no pressure sampler: use the built
 * runtime to test `onPressure` and `onPublishRate` subscriptions. Tests can use the
 * harness to simulate broken-network conditions while exercising protocol
 * code (subscribe acks, session resume, sendCoalesced under backpressure,
 * request/reply timeouts, etc).
 */
export interface TestPlatform extends Omit<TestConnectionPlatform, 'requestId'> {
	/**
	 * Activate or clear a chaos / fault-injection scenario. Pass `null`
	 * to reset; the harness returns to its zero-overhead fast paths.
	 *
	 * Scope is the WS-frame outbound chokepoint inside the test harness;
	 * see the `ChaosScenario` JSDoc for what is and is not covered.
	 *
	 * @example
	 * ```js
	 * server.platform.__chaos({ scenario: 'drop-outbound', dropRate: 0.5 });
	 * // ... assert client recovers from 50% packet loss ...
	 * server.platform.__chaos(null);
	 * ```
	 */
	__chaos(cfg: ChaosScenario | null): void;
}

/** Connection-scoped platform with a request ID and no pressure sampler. */
export type TestConnectionPlatform = Omit<Platform, 'onPressure' | 'onPublishRate'>;

type TestHookArgument<Argument, ContextPlatform> = Argument extends { platform: Platform }
	? 'message' extends keyof Argument
		? Argument extends { readonly message?: ((...args: any[]) => any) | undefined }
			? Omit<Argument, 'platform' | 'message'> & {
				platform: ContextPlatform;
				readonly message?: TestHook<Argument['message'], ContextPlatform> | undefined;
			}
			: Omit<Argument, 'platform'> & { platform: ContextPlatform }
		: Omit<Argument, 'platform'> & { platform: ContextPlatform }
	: Argument;
type TestHook<Hook, ContextPlatform> = Hook extends (...args: infer Arguments) => infer Result
	? (...args: { [Index in keyof Arguments]: TestHookArgument<Arguments[Index], ContextPlatform> }) => Result
	: Hook;

/** Handler hooks with the platform members this in-process server supplies. */
export type TestWebSocketHandler<UserData = unknown> = {
	[Key in keyof WebSocketHandler<UserData>]: TestHook<
		WebSocketHandler<UserData>[Key],
		Key extends 'init' | 'shutdown' ? TestPlatform : TestConnectionPlatform
	>;
};

export interface TestServer {
	/** HTTP URL of the test server (e.g. 'http://localhost:12345'). */
	url: string;
	/** WebSocket URL of the test server (e.g. 'ws://localhost:12345/ws'). */
	wsUrl: string;
	/** The port the server is listening on. */
	port: number;
	/** Platform API for publishing, sending, and querying connections. */
	platform: TestPlatform;
	/**
	 * Live set of currently connected uWS WebSocket instances. Useful in
	 * tests that need to call `platform.request(ws, ...)` or otherwise
	 * target a specific connection.
	 */
	wsConnections: Set<import('uWebSockets.js').WebSocket<any>>;
	/**
	 * Stop the server and close all connections. Tracked client sockets are
	 * terminated and JOINED (their terminal event awaited, bounded) before
	 * the port is released, and the server-side close callbacks of the
	 * connection kicks are joined too - a resolved close() means the
	 * sockets are gone, not merely told to go.
	 */
	close(): Promise<void>;
	/**
	 * Register a client socket (any `ws`-shaped object with `once`,
	 * `terminate`/`close`, and `readyState`) that this server owns for
	 * teardown: `close()` terminates it and awaits its terminal event
	 * before releasing the port, so an in-flight dial can never race the
	 * next test's listen. Returns the socket for inline use:
	 * `const ws = server.track(new WebSocket(server.wsUrl))`.
	 */
	track<T>(sock: T): T;
	/** Wait for a WebSocket client to connect. */
	waitForConnection(timeout?: number): Promise<void>;
	/** Wait for the next WebSocket message (after subscribe/unsubscribe handling). */
	waitForMessage(timeout?: number): Promise<{ data: string; isBinary: boolean }>;
}

/**
 * Create a lightweight test server backed by a real uWebSockets.js instance.
 *
 * Starts on a random port and provides a Platform-compatible API for
 * publishing, sending, and asserting on WebSocket behavior. The server
 * uses the same subscribe/unsubscribe protocol as the production handler.
 * It is a separately implemented public test harness, not an import of the
 * production handler: it does not exercise the adapter build, worker/cluster
 * lifecycle, TLS, static serving, or every production admission branch. Use a
 * built-fixture integration test as well when the assertion is specifically
 * about production wiring or a runtime security boundary.
 *
 * @example
 * ```js
 * import { createTestServer } from 'svelte-adapter-uws/testing';
 * import { describe, it, expect, afterEach } from 'vitest';
 *
 * let server;
 * afterEach(() => server?.close());
 *
 * it('rejects unauthenticated upgrades', async () => {
 *   server = await createTestServer({
 *     handler: {
 *       upgrade({ cookies }) {
 *         return cookies.session ? { id: 'user-1' } : false;
 *       }
 *     }
 *   });
 *
 *   const res = await fetch(server.wsUrl, {
 *     headers: { upgrade: 'websocket', connection: 'upgrade' }
 *   });
 *   expect(res.status).toBe(401);
 * });
 *
 * it('broadcasts to subscribers', async () => {
 *   server = await createTestServer();
 *   const ws = new WebSocket(server.wsUrl);
 *   await server.waitForConnection();
 *
 *   ws.send(JSON.stringify({ type: 'subscribe', topic: 'chat' }));
 *   // small delay for subscribe to process
 *   await new Promise(r => setTimeout(r, 10));
 *
 *   server.platform.publish('chat', 'new-message', { text: 'hello' });
 *   const msg = await server.waitForMessage();
 *   expect(JSON.parse(msg.data)).toMatchObject({
 *     topic: 'chat', event: 'new-message', data: { text: 'hello' }
 *   });
 * });
 * ```
 */
export function createTestServer<UserData = unknown>(options?: TestServerOptions<UserData>): Promise<TestServer>;

// - Re-exported pure helpers -----------------------------------------------
// Curated for downstream test code asserting on wire shape, userData
// state, or chaos / fault-injection behavior. Production-internal helpers
// (mime lookup, byte parsing, sampler internals) deliberately stay
// unexported so the test surface can evolve without churning production.

/**
 * JSON-quote a topic or event name for use inside a wire envelope. Throws
 * on control characters, double-quotes, or backslashes - the same
 * validation the production handler enforces. Pure.
 */
export function esc(s: string): string;

/**
 * Append the JSON-encoded `data` (and optional `seq`) plus the closing
 * brace to a prebuilt envelope prefix. Pairs with the wire shape
 * `{topic, event, data, seq?}`. When `seq` is `null` / `undefined` the
 * field is omitted entirely so the envelope matches the legacy
 * `{topic,event,data}` shape verbatim. An optional `jitterMs` stamps a `j`
 * de-herd window up to 60000 ms. Non-positive values and NaN omit the field. Pure.
 */
export function completeEnvelope(prefix: string, data: unknown, seq?: number | null, jitterMs?: number | null): string;

/**
 * Wrap an array of pre-built per-event envelope strings into a single
 * `{"type":"batch","events":[...]}` wire frame. Each input is a complete
 * `{topic, event, data, seq?}` envelope as produced by `completeEnvelope`.
 * The output is the wire format `platform.publishBatched` emits. Pure.
 */
export function wrapBatchEnvelope(eventEnvelopes: string[]): string;

/**
 * True if the topic name is safe to interpolate into a wire envelope:
 * no control characters, no quotes, no backslashes, max 256 chars.
 * Pure helper used to validate subscribe / unsubscribe inputs.
 */
export function isValidWireTopic(topic: unknown): boolean;

/**
 * Build a `TopicHelper`-shaped scoped publisher bound to a single topic.
 * Used internally by `platform.topic(name)`; useful in tests that want to
 * exercise the `created` / `updated` / `deleted` / `set` / `increment` /
 * `decrement` shorthands without going through a real platform. Pure.
 */
export function createScopedTopic(
	publish: (topic: string, event: string, data?: unknown) => unknown,
	name: string
): {
	publish(event: string, data?: unknown): void;
	created(data?: unknown): void;
	updated(data?: unknown): void;
	deleted(data?: unknown): void;
	set(value: number): void;
	increment(amount?: number): void;
	decrement(amount?: number): void;
};

/**
 * Collapse events that share a `coalesceKey` so only the latest value
 * survives, preserving the latest occurrence's position. Events without a
 * `coalesceKey` pass through unchanged. Pure helper that drives the
 * coalesce-by-key behavior of `platform.publishBatched`.
 */
export function collapseByCoalesceKey<T extends { coalesceKey?: string }>(messages: T[]): T[];

/**
 * Sanitize a possibly-present `X-Request-ID` header value into a value
 * safe to expose as `platform.requestId`. Returns `null` for absent /
 * empty / over-128-char / control-char inputs; trims and validates
 * printable-ASCII otherwise. Pure.
 */
export function resolveRequestId(value: string | undefined | null): string | null;

/**
 * Chaos / fault-injection state machine consulted by the test harness.
 * The `createTestServer` instance owns one of these; callers normally
 * drive it via `server.platform.__chaos(cfg)`. Exposed directly here for
 * tests that want a unit-level helper with deterministic RNG injection.
 */
export function createChaosState(opts?: { random?: () => number }): {
	readonly scenario: 'drop-outbound' | 'slow-drain' | 'ipc-reorder' | null;
	readonly dropRate: number;
	readonly delayMs: number;
	readonly maxJitterMs: number;
	/**
	 * Activate a continuous scenario (`drop-outbound`, `slow-drain`,
	 * `ipc-reorder`) or pass `null` to clear. The `worker-flap`
	 * one-shot trigger is NOT routed through here; it is handled by
	 * `platform.__chaos` directly inside the test server.
	 */
	set(cfg: Exclude<ChaosScenario, { scenario: 'worker-flap' }> | null): void;
	reset(): void;
	shouldDropOutbound(): boolean;
	getDelayMs(): number;
};

// - Per-connection userData slot constants ---------------------------------
// Symbol-keyed slots the adapter stamps on `ws.getUserData()` for its own
// per-connection bookkeeping. Tests asserting on connection state read
// userData via these to avoid coupling to Symbol identity tricks.
//
// `WS_REQUEST_ID_KEY` names no slot any more: the request id crosses
// `res.upgrade()` on a key private to the runtime and lives on
// `userData[WS_PLATFORM].requestId` from `open` on, which is where test code
// reads it.

/** Set of topics a connection is subscribed to. Stamped before `open` fires. */
export const WS_SUBSCRIPTIONS: unique symbol;

/** `Map<key, {topic,event,data}>` of pending `sendCoalesced` messages. Lazy. */
export const WS_COALESCED: unique symbol;

/** Per-connection session UUID. Stamped in `open` and announced to the client. */
export const WS_SESSION_ID: unique symbol;

/** `Map<ref, {resolve,reject,timer}>` of in-flight `platform.request()` promises. Lazy. */
export const WS_PENDING_REQUESTS: unique symbol;

/** Per-connection traffic counters. Only allocated when a `close` hook is registered. */
export const WS_STATS: unique symbol;

/** Per-connection `TestConnectionPlatform` clone carrying the connection's `requestId`. */
export const WS_PLATFORM: unique symbol;

/** Set of capabilities the client advertised via `{type:'hello', caps:[...]}`. */
export const WS_CAPS: unique symbol;

/**
 * The connection's server-resolved attribution: a frozen
 * `{ tenantId?, principalId?, entitlement? }`, stamped once at open from the
 * handler module's `attribution(user)` export; absent when unattributed.
 * Prefer the `attribution(ws)` accessor from `svelte-adapter-uws/connection`.
 */
export const WS_ATTRIBUTION: unique symbol;

/**
 * The string key the per-connection requestId used to cross
 * `res.upgrade()` on. Nothing is stamped on it any more: uWS copies upgrade
 * userData with plain assignments, which an accessor on `Object.prototype`
 * for a nameable key can intercept, so the id now crosses on a key private
 * to the runtime. Read `userData[WS_PLATFORM].requestId` instead.
 *
 * @deprecated Names no slot; kept so an import of it still resolves.
 */
export const WS_REQUEST_ID_KEY: '__adapter_uws_request_id__';
