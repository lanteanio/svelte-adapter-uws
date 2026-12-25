import type { Readable } from 'svelte/store';
import type { REVOCATION_CLOSE_CODE, RevocationReason } from './connection.js';

/**
 * Context passed to {@link ConnectOptions.resolveUrl} on each connection attempt.
 */
export interface ResolveUrlContext {
	/**
	 * Starts at `0` and resets on a successful open. Retries increment it.
	 * Browser wake events preserve the current retry count.
	 */
	readonly attempt: number;
	/**
	 * Aborted whenever this attempt is canceled (`close()`, `simulateOffline()`,
	 * `pagehide`, `freeze`, browser `offline`, or the 15-second timeout).
	 * Forward this signal to `fetch()` so canceled mint requests abort promptly.
	 */
	readonly signal: AbortSignal;
	/** Most recent WebSocket close code, or `0` before any close since open. */
	readonly lastCloseCode: number;
	/** Most recent WebSocket close reason, or `''` before any close since open. */
	readonly lastCloseReason: string;
}

/**
 * Outcome returned by {@link ConnectOptions.resolveUrl}.
 *
 * Returning a bare string is shorthand for `{ status: 'ok', url }`.
 */
export type ResolveUrlResult =
	| {
		/** Mint succeeded; open the socket to `url` (must be a `ws:` or `wss:` URL without a fragment). */
		status: 'ok';
		url: string;
	}
	| {
		/** Credential expired or must be re-minted; schedule a bounded retry. */
		status: 'refetch';
		/** Optional bounded retry delay in ms (clamped to `[0, 300000]`). */
		delayMs?: number;
	}
	| {
		/** Credential issuer or upstream temporarily unavailable; apply bounded backoff. */
		status: 'unavailable';
		/** Optional minimum retry delay in ms (clamped to `[0, 300000]`). */
		retryAfterMs?: number;
	}
	| {
		/** Unrecoverable auth/session rejection; stop automatic retries immediately. */
		status: 'terminal';
		/** Optional diagnostic reason reported on the `failure` store. */
		reason?: string;
	};

/**
 * Per-attempt connection URL provider for deployments that admit sockets with
 * single-use or short-lived URL credentials.
 */
export type ResolveUrlProvider = (
	ctx: ResolveUrlContext
) => string | ResolveUrlResult | Promise<string | ResolveUrlResult>;

/**
 * Use a static endpoint or a per-attempt URL provider. To extend this union,
 * use an intersection, e.g. `type AppOptions = ConnectOptions & { label: string }`.
 * For a stored options object, `satisfies ConnectOptions` preserves literal flags.
 */
export type ConnectOptions = ({
	/**
	 * Full WebSocket URL to connect to.
	 * When set, `path` is ignored and the client connects to this URL directly.
	 * Enables cross-origin usage (e.g. svelte-native, React Native, standalone clients).
	 * Mutually exclusive with `resolveUrl`; passing both throws a `TypeError`.
	 * @example 'wss://my-app.com/ws'
	 */
	url?: string | undefined;
	resolveUrl?: undefined;
	refreshOnUnauthorized?: false | undefined;
} | {
	url?: undefined;

	/**
	 * Per-attempt asynchronous connection URL provider for deployments
	 * that admit WebSocket upgrades with single-use URL credentials (signed tickets,
	 * short-lived grants). Called fresh before every connect and reconnect attempt
	 * with `{ attempt, signal, lastCloseCode, lastCloseReason }`.
	 *
	 * Return a `ws:`/`wss:` URL string (shorthand for `{ status: 'ok', url }`) or
	 * a typed {@link ResolveUrlResult} (`ok`, `refetch`, `unavailable`, `terminal`).
	 * Throws, rejections, timeouts (15s) and invalid URLs degrade cleanly to
	 * `unavailable` with bounded backoff and never log the URL or query credentials.
	 *
	 * Mutually exclusive with `url`; passing both throws a `TypeError`.
	 */
	resolveUrl: ResolveUrlProvider;

	/**
	 * When `true` alongside `resolveUrl`, a server close with code `4401`
	 * (unauthorized / expired grant) schedules a bounded reconnect and re-invokes
	 * `resolveUrl` so the credential issuer can either mint a fresh URL or return
	 * `{ status: 'terminal' }`. Close codes `4403` (revocation / forbidden) and
	 * `1008` (policy violation) always remain strictly terminal and never re-invoke
	 * `resolveUrl`.
	 *
	 * Requires `resolveUrl`; setting `true` without `resolveUrl` throws a `TypeError`.
	 * @default false
	 */
	refreshOnUnauthorized?: boolean | undefined;
}) & {
	/**
	 * WebSocket endpoint path. Must match the adapter config.
	 * @default '/ws'
	 */
	path?: string;

	/**
	 * Opt into retrying temporary subscription hook failures with
	 * `['INTERNAL_ERROR']`. The default retries only `RATE_LIMITED`.
	 * One jittered backoff per topic allows three retries for internal
	 * errors and six for rate limits. Every one of these denials still reaches
	 * `denials`.
	 * Permission denials and other custom reasons are final.
	 */
	retryDenied?: readonly [] | readonly ['INTERNAL_ERROR'];

	/**
	 * Base delay in ms before reconnecting after a disconnect.
	 * The actual delay grows as `base * 2.2^attempt` with a +/- 25%
	 * jitter, capped at `maxReconnectInterval`.
	 * @default 3000
	 */
	reconnectInterval?: number;

	/**
	 * Maximum delay in ms between reconnection attempts. Once the
	 * exponential curve hits this cap it stays there until the
	 * connection succeeds. The default 5 minute cap is long enough
	 * that 10K clients hammering a recovering server don't sustain the
	 * outage, short enough that a recovered server picks up its
	 * clients within a coffee break.
	 * @default 300000
	 */
	maxReconnectInterval?: number;

	/**
	 * Randomize reconnects after going online, becoming visible or restoring a
	 * frozen or cached page. The delay is uniform from zero to this many
	 * milliseconds, capped at 500. Zero restores synchronously.
	 * @default 0
	 */
	wakeJitterMs?: number;

	/**
	 * Maximum number of reconnection attempts before giving up.
	 * Throttling increases the delay without spending extra attempts.
	 * Auth preflights, `resolveUrl` calls, and socket opening each have a 15-second timeout.
	 * @default Infinity
	 */
	maxReconnectAttempts?: number;

	/**
	 * Log all WebSocket events to the console.
	 * Useful during development to see exactly what's happening.
	 * @default false
	 */
	debug?: boolean;

	/**
	 * Run a pre-WebSocket HTTP preflight against the adapter's `authenticate`
	 * endpoint before opening the socket. Required only when your server's
	 * `hooks.ws` exports an `authenticate` hook that refreshes session cookies.
	 *
	 * - `true` (recommended) - use the default path `/__ws/auth`
	 * - `string` - use a custom path, e.g. `'/api/ws/auth'`
	 * - `false` / omit - disabled, no preflight (default)
	 *
	 * The preflight is a `fetch(authPath, { method: 'POST', credentials: 'include' })`
	 * that runs before every connect (including reconnects) so rotated session
	 * cookies are picked up. Concurrent connect attempts share a single in-flight
	 * request. A 407, 408, 425, 429 or 5xx answer and a network error retry through
	 * the reconnect policy, which waits at least as long as Retry-After says; a page
	 * that wakes up asks once without waiting. Other 4xx responses stop retries and
	 * transition the status store to `'failed'` without opening a socket.
	 *
	 * This exists because `Set-Cookie` on a 101 Switching Protocols response is
	 * silently dropped by Cloudflare Tunnel and some other strict edge proxies,
	 * which closes the WebSocket with code 1006 before any frames are exchanged.
	 * Refreshing cookies via a normal HTTP response works behind every proxy.
	 *
	 * @default false
	 *
	 * @example
	 * ```ts
	 * // src/hooks.ws.ts
	 * export function authenticate({ cookies }) {
	 *   const session = validateSession(cookies.get('session'));
	 *   if (!session) return false;
	 *   cookies.set('session', renewSession(session), {
	 *     httpOnly: true, secure: true, sameSite: 'lax', path: '/'
	 *   });
	 * }
	 *
	 * // src/routes/+layout.svelte
	 * import { connect } from 'svelte-adapter-uws/client';
	 * connect({ auth: true });
	 * ```
	 */
	auth?: boolean | string;
};

/**
 * A message received from the server via `platform.publish(topic, event, data)`.
 */
export interface WSEvent<T = unknown> {
	/** The topic this message was published to. */
	topic: string;
	/** The event name (e.g. `'created'`, `'updated'`, `'deleted'`). */
	event: string;
	/** The event payload. */
	data: T;
	/** Client input id echoed on game fan-out when the sender supplied one. */
	id?: number | string;
	/**
	 * Monotonic per-topic sequence number stamped by the server on every
	 * `platform.publish()` (omitted when the publisher opts out via
	 * `{ seq: false }`). Each topic has an independent counter starting
	 * at 1.
	 *
	 * Worker-local in clustered mode unless an extension provides a
	 * cluster-wide source of truth (e.g. Redis Lua INCR).
	 */
	seq?: number;
	/**
	 * Opaque uint32 topic sequence-space generation carried on numbered live
	 * frames. Omitted on unsequenced frames.
	 */
	epoch?: number;
	/**
	 * Server wall-clock stamp reconstructed by a binary topic codec (the
	 * stamped cursor and smooth wires). The time axis interpolation ingests;
	 * absent on JSON frames and on codecs that carry no stamp.
	 */
	t?: number;
	/**
	 * De-herd window (ms) stamped by `publish(..., { jitterMs })`. A consumer
	 * that staggers thundering-herd reactions reads this and defers dispatch by a
	 * local random delay in `[0, j)`; absent on normal publishes.
	 */
	j?: number;
	/**
	 * `true` only on a complete external-source gap notice (PROTOCOL.md
	 * section 4.1): a JSON frame named `__realtime.gap` that carried no `type`,
	 * `seq` or `id`, on an application topic, with a non-blank string
	 * `data.source`, a string `data.reason` when present and a `j` in
	 * `[0, 60000]` when present. The client checks the frame as it arrives and
	 * never copies this field from the wire. Absent on every other event,
	 * including `game` fan-out and application events that reuse the name.
	 */
	sourceGap?: true;
}

/**
 * Capabilities a consumer may need to detect in this client, one `true` flag
 * each, frozen. A flag is added with the behaviour it names and is never
 * removed or set false within a major version. Read it through a namespace
 * import, so an older client without the export reads as undefined instead of
 * failing to link.
 *
 * @example
 * ```js
 * import * as adapterClient from 'svelte-adapter-uws/client';
 * if (adapterClient.features?.sourceGap === true) {
 *   // events carry `sourceGap: true` on a complete external-source gap notice
 * }
 * ```
 */
export const features: Readonly<{
	/** Events carry `sourceGap: true` on a complete external-source gap notice. */
	sourceGap: true;
	/** `connect()` accepts `resolveUrl` and `refreshOnUnauthorized` for single-use URL credentials. */
	resolveUrl: true;
	/** The {@link oversized} store reports a message dropped for its size. */
	oversized: true;
}>;

// - Scannable store ----------------------------------------------------------

/**
 * A readable store with an additional `.scan()` method for accumulating state.
 */
export interface TopicStore<T> extends Readable<T | null> {
	/**
	 * Create a derived store that accumulates events using a reducer.
	 *
	 * Like `Array.reduce` but reactive - each new event feeds through
	 * the reducer and the store updates with the new accumulated value.
	 *
	 * @example
	 * ```svelte
	 * <script>
	 *   import { on } from 'svelte-adapter-uws/client';
	 *
	 *   const todos = on('todos').scan([], (list, { event, data }) => {
	 *     if (event === 'created') return [...list, data];
	 *     if (event === 'deleted') return list.filter(t => t.id !== data.id);
	 *     if (event === 'updated') return list.map(t => t.id === data.id ? data : t);
	 *     return list;
	 *   });
	 * </script>
	 *
	 * {#each $todos as todo}
	 *   <p>{todo.text}</p>
	 * {/each}
	 * ```
	 *
	 * @param initial - Starting value (e.g. `[]`, `{}`, `0`)
	 * @param reducer - Called with `(accumulator, event)` on each new event. A
	 *   store of a whole topic leaves out source-gap notices (`sourceGap: true`).
	 */
	scan<A>(initial: A, reducer: (acc: A, value: T) => A): Readable<A>;
}

// - Direct exports (recommended) --------------------------------------------

/**
 * Get a reactive Svelte store for a topic. Auto-connects and auto-subscribes.
 *
 * **This is the only function most users need.**
 *
 * @example Topic-level (all events):
 * ```svelte
 * <script>
 *   import { on } from 'svelte-adapter-uws/client';
 *   const todos = on('todos');
 * </script>
 *
 * {#if $todos}
 *   <p>{$todos.event}: {JSON.stringify($todos.data)}</p>
 * {/if}
 * ```
 *
 * @example Event-level (filtered, wrapped in `{ data }`):
 * ```svelte
 * <script>
 *   import { on } from 'svelte-adapter-uws/client';
 *   const newTodo = on('todos', 'created');
 * </script>
 *
 * {#if $newTodo}
 *   <p>New: {$newTodo.data.text}</p>
 * {/if}
 * ```
 *
 * @example Accumulate state with .scan() (Svelte 5):
 * ```svelte
 * <script>
 *   import { on } from 'svelte-adapter-uws/client';
 *   const todos = on('todos').scan([], (list, { event, data }) => {
 *     if (event === 'created') return [...list, data];
 *     if (event === 'deleted') return list.filter(t => t.id !== data.id);
 *     return list;
 *   });
 * </script>
 * ```
 *
 * @example With TypeScript, name the type of the data. It is your own statement
 * about what the server publishes; nothing checks it in the browser:
 * ```ts
 * type Todo = { id: string; text: string };
 *
 * const newTodo = on<Todo>('todos', 'created');
 * const todos = on<Todo>('todos').scan<Todo[]>([], (list, { event, data }) =>
 *   event === 'created' ? [...list, data] : list
 * );
 * ```
 */
export function on<T = unknown>(topic: string): TopicStore<WSEvent<T>>;
export function on<T = unknown>(topic: string, event: string): TopicStore<{ data: T; sourceGap?: true }>;

/**
 * Readable store - connection status. Auto-connects on first access and follows
 * explicit connection replacement. After close(), access alone never reconnects.
 *
 * Five states drive distinct UI affordances:
 * - `'connecting'` - establishing a connection (initial attempt or retry)
 * - `'open'` - connected, live data is flowing
 * - `'suspended'` - WS is technically open but the tab is in the background;
 *   server may close idle backgrounded sockets, so live data is best-effort
 * - `'disconnected'` - lost connection; retries automatically unless simulateOffline() paused it
 * - `'failed'` - terminal: auth denied, max retries exhausted, or `close()` called
 *
 * @example
 * ```svelte
 * <script>
 *   import { status } from 'svelte-adapter-uws/client';
 * </script>
 *
 * {#if $status === 'open'}
 *   <span class="badge">Live</span>
 * {:else if $status === 'suspended'}
 *   <span class="badge muted">Paused (background)</span>
 * {:else if $status === 'failed'}
 *   <span class="badge error">Connection failed</span>
 * {:else}
 *   <span class="badge">Reconnecting...</span>
 * {/if}
 * ```
 */
export const status: Readable<'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'>;

/**
 * Canonical reasons for a `subscribe-denied` server response. The
 * server's `subscribe` hook may return any of these or any custom
 * string; the framework also emits `'INVALID_TOPIC'` automatically
 * when a client sends a malformed topic and `'INTERNAL_ERROR'` when a
 * subscription hook throws or rejects.
 */
export type SubscribeDenialReason =
	| 'UNAUTHENTICATED'
	| 'FORBIDDEN'
	| 'INVALID_TOPIC'
	| 'INTERNAL_ERROR'
	| 'RATE_LIMITED';

/**
 * Latest subscribe-denied response from the server. The store stays at
 * `null` until the first denial; on each new denial it emits
 * `{ topic, reason, ref }`. `reason` is one of the canonical codes
 * above, or any custom string the server hook returned.
 *
 * The denial of a subscribe that the page released before the answer came is
 * left out, so nobody is shown an error for leaving a room and coming back at
 * once.
 *
 * @example
 * ```svelte
 * <script>
 *   import { denials } from 'svelte-adapter-uws/client';
 * </script>
 *
 * {#if $denials}
 *   <p class="error">Subscription to {$denials.topic} denied: {$denials.reason}</p>
 * {/if}
 * ```
 */
export const denials: Readable<{
	topic: string;
	reason: SubscribeDenialReason | string;
	ref: number | string;
} | null>;

export type MessageOverloadReason = 'rate_limit' | 'concurrency_limit' | 'queue_full';

/** A message shed by the server-side established-message admission gate. */
export interface MessageOverload {
	reason: MessageOverloadReason | string;
	scope: 'connection' | 'global';
	/** Present for rate-limit responses. */
	retryAfterMs?: number;
}

/** Latest established-message overload response. The socket remains open. */
export const overloads: Readable<MessageOverload | null>;

/** A message from the server that was dropped because it is too large. */
export interface OversizedMessage {
	/** `null` when the start of the message does not name it. */
	topic: string | null;
	/** `null` for a binary message, or when the start of the message does not name it. */
	event: string | null;
	/** Size of the message in bytes. */
	bytes: number;
	/** The largest size the client reads: 1048576 bytes. */
	limit: number;
}

/**
 * Latest message that was dropped because it is above the client's fixed limit
 * of 1 MiB. The stores of its topic keep the value they have.
 */
export const oversized: Readable<OversizedMessage | null>;

/**
 * Registered reasons a server gives when it revokes a connection: the same
 * union as `RevocationReason` from `svelte-adapter-uws/connection`. The
 * registry is additive (PROTOCOL.md section 3.7), so a client may also see a
 * token it does not know; it arrives as the plain string.
 */
export type ConnectionRevocationReason = RevocationReason;

/**
 * A server-initiated revocation: the server closed the connection with 4403
 * and one reason token. No free text travels with it; fetch any detail for
 * the user over HTTP after the close.
 */
export interface ConnectionRevocation {
	code: typeof REVOCATION_CLOSE_CODE;
	reason: ConnectionRevocationReason | (string & {});
}

/**
 * The latest revocation of the connection, or `null`. Set when the server
 * closes with 4403 and a reason token (`ws.end(4403, 'session_revoked')`);
 * the client does not reconnect, and `failure` reports the close as
 * `TERMINAL` as for any 4403. With `debug`, the client also logs a
 * `client.connection.revoked` diagnostic.
 */
export const revoked: Readable<ConnectionRevocation | null>;

/**
 * Coarse classification of the cause behind a non-open status transition.
 *
 * - `'TERMINAL'` - server permanently rejected the client (1008, 4401, 4403),
 *   or a `resolveUrl` provider returned `{ status: 'terminal' }`.
 *   The retry loop is stopped; the user must re-authenticate or refresh.
 * - `'EXHAUSTED'` - consecutive retries reached `maxReconnectAttempts`;
 *   throttling raises the delay without spending attempts. The user
 *   typically needs a manual retry.
 * - `'THROTTLE'` - rate limiting (4429 or HTTP 429). Reconnect is still
 *   scheduled, but jumped ahead in the backoff curve.
 * - `'RETRY'` - normal transient drop (1006 abnormal closure, network blip,
 *   server restart, etc), a `4401` close with `refreshOnUnauthorized: true`,
 *   or a retryable `resolveUrl` outcome (`'refetch'` / `'unavailable'`).
 *   Reconnect is in progress.
 * - `'AUTH'` - auth preflight (`{ auth: true }`) failed before the WebSocket
 *   was opened. HTTP 429 reports `'THROTTLE'`. Network errors, 407, 408, 425
 *   and 5xx responses retry. Other 4xx responses stop retries.
 * - `'DRAIN'` - the server sent a reconnect advisory before closing (it is
 *   draining or restarting). Reconnect is scheduled on a dispersed delay so a
 *   whole fleet does not stampede the replacement node all at once; distinct
 *   from a generic drop so a consumer can show "server updating, reconnecting."
 */
export type FailureClass = 'TERMINAL' | 'EXHAUSTED' | 'THROTTLE' | 'RETRY' | 'AUTH' | 'DRAIN';

/**
 * External diagnostic text carried by a failure. It may be HTTP status text,
 * browser WebSocket close text, or a library fallback, so it is neither stable
 * nor localized and must not be rendered directly as application UI.
 */
type FailureDiagnosticText = {
	/** External diagnostic/support text; map stable failure fields to an application message key for UI. */
	diagnosticReason: string;
	/** @deprecated Use `diagnosticReason`. */
	reason: string;
};

/**
 * Latest failure cause behind a non-open status transition. The `kind`
 * discriminator tells you whether the failure came from a WebSocket close
 * frame (`'ws-close'`, with a `code` field), from the HTTP auth preflight
 * (`'auth-preflight'`, with an HTTP `status` code), or from a `resolveUrl`
 * provider (`'url-provider'`, with `status` naming the provider outcome).
 */
export type Failure =
	| ({ kind: 'ws-close'; class: 'TERMINAL' | 'EXHAUSTED' | 'THROTTLE' | 'RETRY' | 'DRAIN'; code: number;
		/** The first welcome was incompatible. A missing or invalid revision is null. */
		wireMismatch?: { clientRevision: number; serverRevision: number | null };
	} & FailureDiagnosticText)
	| ({ kind: 'auth-preflight'; class: 'AUTH' | 'THROTTLE'; status: number } & FailureDiagnosticText)
	| ({ kind: 'url-provider'; class: 'TERMINAL' | 'RETRY'; status: 'refetch' | 'unavailable' | 'terminal' } & FailureDiagnosticText);

/**
 * Cause of the most recent non-open status transition. `null` while
 * connected (or before any failure has occurred). Set on TERMINAL /
 * THROTTLE / RETRY close codes, on the reconnect cap being exhausted
 * (`'EXHAUSTED'`), on auth-preflight failures (`'AUTH'`), and on
 * `resolveUrl` outcomes (`'url-provider'`). Cleared on the next
 * successful `'open'`. Not set on an intentional `close()` call -
 * `status === 'failed'` plus `failure === null` is the deliberately-ended
 * state.
 *
 * @example
 * ```svelte
 * <script>
 *   import { status, failure } from 'svelte-adapter-uws/client';
 * </script>
 *
 * {#if $failure?.class === 'TERMINAL'}
 *   <p class="error">Session expired. Please log in again.</p>
 * {:else if $failure?.class === 'THROTTLE'}
 *   <p class="warn">Server is busy, retrying shortly...</p>
 * {:else if $failure?.class === 'EXHAUSTED'}
 *   <button onclick={() => location.reload()}>Reconnect</button>
 * {:else if $failure?.class === 'AUTH' && $status === 'failed'}
 *   <a href="/login">Sign in</a>
 * {:else if $status === 'disconnected'}
 *   <span>Reconnecting...</span>
 * {/if}
 * ```
 */
export const failure: Readable<Failure | null>;

/**
 * Install a handler for server-initiated requests over the same WebSocket.
 *
 * The server calls `platform.request(ws, event, data)` and awaits a
 * reply; this handler is where that lands. Return a value (sync or
 * async) and the framework sends it back. Throw or reject to send an
 * error reply, which surfaces on the server as a Promise rejection.
 * A reply frame above 8191 bytes becomes an error reply that names its size.
 *
 * Only one handler may be installed at a time. Calling `onRequest`
 * again replaces the previous handler; the returned function clears
 * the handler if it is still the active one. A pending request keeps its
 * original handler and can reply only on its original socket.
 * The module handler follows an
 * explicit connect() after close(). With no handler
 * installed, incoming request frames are dropped and the server's
 * awaiting Promise times out.
 *
 * @example
 * ```js
 * import { onRequest } from 'svelte-adapter-uws/client';
 *
 * onRequest(async (event, data) => {
 *   if (event === 'confirm-action') {
 *     return { confirmed: confirm(`Are you sure? (${data.op})`) };
 *   }
 *   throw new Error('unknown event: ' + event);
 * });
 * ```
 */
export function onRequest(
	handler: (event: string, data: unknown) => unknown | Promise<unknown>
): () => void;

/**
 * Live CRUD list - one line for real-time collections.
 *
 * Subscribes to a topic and automatically handles `created`, `updated`,
 * and `deleted` events. A `created` row whose key is already in the list
 * replaces that row. Pair with `platform.topic('...').created(item)`
 * on the server for zero-boilerplate real-time lists.
 *
 * @param topic - Topic to subscribe to
 * @param initial - Starting data (e.g. from a load function). Unless it is
 *   empty, an event that arrived before the first read is skipped.
 * @param options - Options (default key: `'id'`). When `maxAge` is set, items
 *   whose `key` field is missing or not a string or number (including `initial`
 *   items) are skipped and emit a one-time `client.store.key.invalid` debug
 *   diagnostic.
 *
 * @example
 * ```svelte
 * <script>
 *   import { crud } from 'svelte-adapter-uws/client';
 *   let { data } = $props(); // { todos: [...] } from +page.server.js load()
 *
 *   const todos = crud('todos', data.todos);
 *   // $todos auto-updates when server publishes created/updated/deleted
 * </script>
 *
 * {#each $todos as todo (todo.id)}
 *   <p>{todo.text}</p>
 * {/each}
 * ```
 *
 * @example Notification feed (newest first):
 * ```js
 * const notifications = crud('notifications', [], { prepend: true });
 * ```
 */
export function crud<T extends Record<string, any>>(
	topic: string,
	initial?: T[],
	options?: {
		/** Property to match items by (default: `'id'`). When `maxAge` is set, values must be strings or numbers; other items (including `initial` items) are skipped. */
		key?: keyof T & string;
		prepend?: boolean;
		maxAge?: number;
	}
): Readable<T[]>;

/**
 * Live keyed object - like `crud()` but returns a `Record` keyed by ID.
 * Better for dashboards and fast lookups where you need `$users['abc']`.
 *
 * @param topic - Topic to subscribe to
 * @param initial - Starting data (e.g. from a load function). Unless it is
 *   empty, an event that arrived before the first read is skipped.
 * @param options - Options (default key: `'id'`). Items whose `key` field is
 *   missing or not a string or number (including `initial` items) are skipped
 *   and emit a one-time `client.store.key.invalid` debug diagnostic.
 *
 * @example
 * ```svelte
 * <script>
 *   import { lookup } from 'svelte-adapter-uws/client';
 *   let { data } = $props();
 *
 *   const users = lookup('users', data.users);
 * </script>
 *
 * {#if $users[selectedId]}
 *   <UserCard user={$users[selectedId]} />
 * {/if}
 * ```
 */
export function lookup<T extends Record<string, any>>(
	topic: string,
	initial?: T[],
	options?: {
		/** Property to match items by (default: `'id'`). Values must be strings or numbers; items with missing or non-string/non-number keys (including `initial` items) are skipped. */
		key?: keyof T & string;
		maxAge?: number;
	}
): Readable<Record<string, T>>;

/**
 * Ring buffer of the last N events on a topic.
 * Perfect for chat messages, activity feeds, and notification lists.
 * Source-gap notices (`sourceGap: true`) are left out.
 *
 * @param topic - Topic to subscribe to
 * @param max - Maximum number of events to keep (default: 50)
 * @param initial - Starting data. Unless it is empty, an event that arrived
 *   before the first read is skipped.
 *
 * @example
 * ```svelte
 * <script>
 *   import { latest } from 'svelte-adapter-uws/client';
 *
 *   const messages = latest('chat', 100);
 * </script>
 *
 * {#each $messages as msg}
 *   <p><b>{msg.event}:</b> {msg.data.text}</p>
 * {/each}
 * ```
 */
export function latest<T = unknown>(
	topic: string,
	max?: number,
	initial?: WSEvent<T>[]
): Readable<WSEvent<T>[]>;

/**
 * Live counter store - handles `set`, `increment`, and `decrement` events.
 *
 * Pair with `platform.topic('metric').publish('increment', 1)` on the server.
 *
 * @param topic - Topic to subscribe to
 * @param initial - Starting value (default: 0). An `increment` or `decrement`
 *   that arrived before the first read is skipped, a `set` is taken.
 *
 * @example
 * ```svelte
 * <script>
 *   import { count } from 'svelte-adapter-uws/client';
 *   const online = count('online-users');
 * </script>
 *
 * <p>{$online} users online</p>
 * ```
 */
export function count(topic: string, initial?: number): Readable<number>;

/**
 * Wait for a specific event on a topic. Resolves once and unsubscribes.
 * Follows an explicit connect() after close() until resolved or timed out.
 *
 * @param topic - Topic to listen on
 * @param event - Optional event name to filter on. Without one, the next event
 *   of the app counts, not a source-gap notice.
 * @param options - Options (e.g. `{ timeout: 5000 }`)
 *
 * @example
 * ```js
 * import { once } from 'svelte-adapter-uws/client';
 *
 * // Wait for server confirmation after a form submit
 * const result = await once('jobs', 'completed');
 *
 * // With a timeout (rejects if no event within 5s)
 * const result = await once('jobs', 'completed', { timeout: 5000 });
 *
 * // Timeout without event filter
 * const event = await once('jobs', { timeout: 5000 });
 * ```
 */
export function once<T = unknown>(topic: string, options?: { timeout?: number }): Promise<WSEvent<T>>;
export function once<T = unknown>(topic: string, event: string, options?: { timeout?: number }): Promise<{ data: T; sourceGap?: true }>;

/**
 * Create a store that subscribes to a topic derived from a reactive value.
 * When the source store changes, the subscription automatically switches to
 * the new topic and the old one is released.
 *
 * Useful when the topic depends on runtime state like a user ID, selected item,
 * or route parameter - no manual subscribe/unsubscribe lifecycle to manage.
 *
 * @example
 * ```svelte
 * <script>
 *   import { page } from '$app/stores';
 *   import { onDerived } from 'svelte-adapter-uws/client';
 *   import { derived } from 'svelte/store';
 *
 *   // Subscribe to a topic based on the current page's item ID
 *   const roomId = derived(page, ($page) => $page.params.id);
 *   const messages = onDerived((id) => `room:${id}`, roomId);
 * </script>
 * ```
 */
export function onDerived<T = unknown>(
	topicFn: (value: T) => string,
	store: import('svelte/store').Readable<T>
): import('svelte/store').Readable<WSEvent | null>;

/**
 * Returns a promise that resolves when the WebSocket connection is open.
 * Auto-connects if not already connected.
 *
 * Resolves immediately in SSR (no WebSocket available).
 *
 * Rejects with an error if the connection is permanently closed before it
 * opens - for example, when the server sends a terminal close code (1008,
 * 4401, 4403), retries are exhausted, or `close()` is called explicitly.
 *
 * @example
 * ```js
 * import { ready } from 'svelte-adapter-uws/client';
 * await ready();
 * // connection is now open
 * ```
 */
export function ready(): Promise<void>;

// - Power-user API ----------------------------------------------------------

export interface WSConnection {
	/** Readable store - the latest event from any subscribed topic. */
	events: Readable<WSEvent | null>;

	/** Readable store - connection status. */
	status: Readable<'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'>;

	/**
	 * Readable store - latest subscribe-denied response from the server.
	 * `null` until the first denial.
	 */
	denials: Readable<{
		topic: string;
		reason: SubscribeDenialReason | string;
		ref: number | string;
	} | null>;

	/** Latest established-message overload response. */
	overloads: Readable<MessageOverload | null>;

	/** Latest message that was dropped because it is too large. See the top-level `oversized`. */
	oversized: Readable<OversizedMessage | null>;

	/** The latest revocation of this connection, or `null`. See the top-level `revoked`. */
	revoked: Readable<ConnectionRevocation | null>;

	/**
	 * Readable store - cause of the most recent non-open status
	 * transition. `null` while connected. See the `failure` top-level
	 * export for full semantics and the `Failure` discriminated union
	 * for the value shape.
	 */
	failure: Readable<Failure | null>;

	/**
	 * Install a handler for server-initiated requests. Returns an
	 * unsubscribe function that clears the handler if still active.
	 */
	onRequest: (
		handler: (event: string, data: unknown) => unknown | Promise<unknown>
	) => () => void;

	/**
	 * Get a reactive store for a specific topic.
	 * Auto-subscribes to the topic.
	 */
	on<T = unknown>(topic: string): TopicStore<WSEvent<T>>;

	/**
	 * Subscribe to a topic. Duplicate calls are ignored.
	 * Subscriptions persist across reconnects.
	 *
	 * **Tip:** `on()` calls this automatically.
	 */
	subscribe(topic: string): void;

	/** Unsubscribe from a topic. */
	unsubscribe(topic: string): void;

	/**
	 * Send a custom message to the server. Returns true when the frame was
	 * handed to the current OPEN socket, or false when disconnected or paused.
	 * This is local admission, not acknowledgement or delivery confirmation.
	 * Serialization and transport exceptions propagate.
	 *
	 * Strings and JSON-serializable objects are sent as text frames after
	 * `JSON.stringify`. `ArrayBuffer` and any `ArrayBufferView` (Uint8Array,
	 * DataView, etc) are sent as binary frames unchanged.
	 */
	send(data: unknown): boolean;

	/**
	 * Send a complete JSON message already encoded as text, unchanged.
	 * The caller validates and serializes it; this method never parses or
	 * serializes the text. Non-string input throws a TypeError.
	 *
	 * Returns false unless the underlying socket is OPEN, including during
	 * reconnect and SSR. Never retains a message for reconnect. Returns true
	 * after WebSocket.send accepts the text, not after server acknowledgement;
	 * transport errors propagate. Available since 0.6.0-next.96.
	 */
	sendSerialized(text: string): boolean;

	/**
	 * Send a message, queuing it if not currently connected.
	 * Queued messages flush automatically on reconnect (FIFO order).
	 * The queue holds up to 1000 entries and drops the oldest on overflow.
	 * A transient refusal keeps the unsent frame at the front. Oversized
	 * stream records and already accepted frames are never retried.
	 *
	 * Strings and JSON-serializable objects are sent as text frames after
	 * `JSON.stringify`. `ArrayBuffer` and any `ArrayBufferView` (Uint8Array,
	 * DataView, etc) are sent as binary frames unchanged. Queued binary
	 * payloads are kept as-is in the in-memory queue and flushed verbatim
	 * on reconnect.
	 */
	sendQueued(data: unknown): void;

	/**
	 * Bytes the browser has accepted via `ws.send` but not yet flushed to
	 * the OS socket buffer. Mirrors the native WebSocket property of the
	 * same name. Returns 0 when the underlying socket does not exist
	 * (pre-connect or post-close).
	 *
	 * Use for client-side paced sending: after each chunk, check
	 * `conn.bufferedAmount` against a high-water mark and back off until
	 * it drops below a low-water mark before sending the next chunk.
	 * Keeps the browser send queue bounded regardless of payload size.
	 *
	 * @example
	 * ```js
	 * const HIGH = 4 * 1024 * 1024;
	 * const LOW = 1 * 1024 * 1024;
	 * for (const chunk of chunks) {
	 *   while (conn.bufferedAmount > HIGH) await delay(LOW_WAIT_MS);
	 *   conn.sendQueued(chunk);
	 * }
	 * ```
	 */
	readonly bufferedAmount: number;

	/**
	 * Maximum inbound message payload length in bytes advertised by the server
	 * in the current connection's `welcome` frame, or `null` when absent or
	 * disconnected. Advisory for outbound sizing; does not raise the client's
	 * own 1 MiB inbound frame guard.
	 */
	readonly maxPayloadLength: number | null;

	/**
	 * Server capability tokens advertised in the current connection's `welcome`
	 * frame, or `null` when absent or disconnected.
	 */
	readonly serverCaps: readonly string[] | null;

	/** Server Unix time in ms from the current connection's `hello-ok` frame (`t`), or `null` before it arrives and after a disconnect. */
	readonly baseEpochMs: number | null;

	/**
	 * Pause this connection until resumeOnline(). Cancels the current socket or
	 * auth attempt and emits disconnected immediately, preserving subscriptions,
	 * listeners and queued messages. Browser events and retry timers cannot
	 * reconnect while paused; canceled retries do not spend the retry
	 * budget. Repeated calls are harmless. Inert during SSR without a URL.
	 */
	simulateOffline(): void;

	/**
	 * Resume a paused connection immediately with its configured URL and a fresh
	 * auth preflight, when enabled. Normal resubscription and queued sends follow.
	 * Repeated calls are harmless. Cannot revive a permanently closed connection.
	 */
	resumeOnline(): void;

	/**
	 * Close this connection permanently. Module stores and plugin accessors stay
	 * inert until a later explicit connect() creates a replacement, which global
	 * topic/diagnostic stores and ingress handles follow. Connection-bound stores
	 * remain attached to this closed connection.
	 *
	 * Pass `{ leave: true }` when the user is leaving on purpose (signing out,
	 * leaving a room view): the socket closes with code 4410 and the server's
	 * close hook sees `ctx.leave === true`, so a presence `grace` window is
	 * skipped and peers see the user go at once. Without it the close carries no
	 * code, which the server treats like a dropped connection.
	 */
	close(options?: { leave?: boolean }): void;
}

/**
 * Connect to the adapter's WebSocket server.
 *
 * Returns a **singleton**. Auto-connects and auto-reconnects.
 *
 * Most users should use `on()` and `status` directly - they auto-connect
 * behind the scenes. Use `connect()` when you need `close()`, `send()`,
 * or custom `ConnectOptions`.
 *
 * @example
 * ```js
 * import { connect } from 'svelte-adapter-uws/client';
 * const ws = connect();
 * ws.subscribe('notifications');
 * ws.close(); // when done
 * ```
 */
export function connect(options?: ConnectOptions): WSConnection;

/** The shared connection surface for applications that only send or answer requests. */
export type WSCoreConnection = Pick<WSConnection,
	| 'status' | 'failure' | 'overloads' | 'oversized' | 'revoked' | 'onRequest'
	| 'send' | 'sendQueued' | 'sendSerialized' | 'bufferedAmount'
	| 'maxPayloadLength' | 'serverCaps' | 'baseEpochMs'
	| 'simulateOffline' | 'resumeOnline' | 'close'
>;

/**
 * Open the same singleton as `connect()` for sends and requests. Browser
 * bundles that only use this entry and connection stores omit the topic plane.
 * `connect()` and `on()` can later attach topic subscriptions to this connection.
 * Import from `svelte-adapter-uws/client/core` to keep that later import lazy.
 */
export function connectCore(options?: ConnectOptions): WSCoreConnection;

/**
 * How often the shared connection was closed with `close()`, starting at 0.
 * Reading it opens no connection and works during SSR. Reconnects, connections
 * the server ends and a following `connect()` leave it unchanged, so state kept
 * under one value belongs to one session.
 */
export function sessionGeneration(): number;

/**
 * A live client->server binary ingress binding handle (see {@link bindIngress}).
 */
export interface IngressBinding {
	/**
	 * Emit a `0x03` ingress frame for this binding. Returns `true` when the frame
	 * was sent (when `options?.volatile !== false`, a volatile drop under
	 * backpressure also returns `true`; pass `{ volatile: false }` for reliable
	 * ingress that must not be silently dropped under backpressure), or `false`
	 * when the binding is not currently live so the caller must use its own
	 * fallback transport - a message is never silently lost. `schemaVersion` is
	 * an integer from 0 through 127; another value throws a `RangeError`.
	 */
	send(schemaVersion: number, payload: Uint8Array, options?: { volatile?: boolean }): boolean;
	/** Whether binary sends are currently accepted. */
	live(): boolean;
	/**
	 * Re-announce this binding if it is not yet live. The first announce can
	 * lose a race against the server's lazy load of the destination handler; a
	 * consumer that reaches a known-ready point calls this to converge. A no-op
	 * once the binding is live.
	 */
	reannounce(): void;
	/** Release the binding. */
	dispose(): void;
}

/**
 * Bind a client->server binary ingress destination on the singleton connection.
 *
 * A plugin consumer (e.g. the smooth command channel) negotiates an
 * id-addressed `0x03` ingress binding for a `kind` plus an opaque `target` the
 * server-side handler interprets, and gets back a handle whose `send` emits
 * binary when the binding is live and reports when it is not (so the consumer
 * falls back to its JSON path). The transport is generic - any consumer can
 * encode any payload; the server decodes and routes by the registered `kind`.
 * Auto-connects, like {@link on}.
 *
 * @param kind - the binding kind (e.g. `'smooth.command:1'`)
 * @param target - opaque destination the server-side ingress handler interprets
 */
export function bindIngress(kind: string, target: unknown): IngressBinding;

/**
 * Register a client-side binary wire codec for a topic-name prefix. This is a
 * plugin-author surface, not an app-author one - a plugin (e.g. the cursor
 * client) calls it at import time. The connection then advertises
 * `codec.capability` in its `hello` frame and routes inbound binary topic
 * frames whose resolved topic starts with `prefix` to `codec.decode`, which
 * must return the same `{ event, data }` the JSON path would have dispatched
 * (or `null` to drop a malformed frame). Idempotent per prefix. A client
 * always advertises what it can decode; whether a topic is actually sent as
 * binary is the server's decision (the plugin's codec, or `binary: false`).
 *
 * A codec may advertise more than one capability via `capabilities` (e.g. a
 * cursor client that decodes both the full-string and the short-id dictionary
 * wire advertises both tokens, negotiating the best the server offers while an
 * older server still sends the form it knows). A codec may also declare a
 * per-connection `state` factory (`state.onAttach` / `state.onDetach`) for a
 * stateful wire (the cursor short-id dictionary); `decode` then receives that
 * per-connection state and the frame's `schemaVersion` so it can resolve
 * references and dispatch between schema revisions. The state is reset on every
 * (re)connect, in lock-step with the server's matching encoder state.
 *
 * A codec marked `sink: true` applies each frame in place inside `decode` (e.g.
 * into a local document replica that drives its own reactive surface) rather
 * than returning a store event. Its `decode` return value is ignored and no
 * `{ event, data }` is dispatched, so a frame that mutated local state never
 * also fans out as a store update. The default codec (`sink` absent) returns
 * `{ event, data }` for the shared store ladder; a `null` return there is a
 * decode miss that drops the frame. Because a sink dispatches no store event,
 * the framework does NOT track `lastSeenSeqs` for a sink codec's topic, so a
 * sink codec that needs resume must recover its own state (e.g. a CRDT codec
 * resyncs via a state-vector diff, not seq replay). `decode` receives the
 * frame's `seq` as a fourth argument, the resolved topic name as a fifth, and
 * any value returned by `parseTopic(topic)` (cached once per announced
 * `wire-id` and refreshed if the codec registry changes) as a sixth, for
 * codecs that want them (a multi-document or cell sink routes frames by topic
 * without re-parsing on every frame).
 *
 * @param prefix - topic-name prefix the codec owns (e.g. `'__cursor:'`)
 * @param codec - `{ capability, capabilities?, sink?, parseTopic?, state?, decode }`
 */
export function registerWireCodec(
	prefix: string,
	codec: {
		capability: string;
		capabilities?: string[];
		sink?: boolean;
		parseTopic?: (topic: string) => unknown;
		state?: {
			onAttach?: () => unknown;
			onDetach?: (state: unknown) => void;
		};
		decode: (
			payload: Uint8Array,
			state?: unknown,
			schemaVersion?: number,
			seq?: number,
			topic?: string,
			parsedTopic?: unknown
		) => { event: string; data: unknown } | null | void;
	}
): void;

/**
 * Mark `topic` as SERVER-MANAGED: the server subscribes the socket itself
 * (e.g. svelte-realtime's stream RPC runs `platform.subscribe`), so the client
 * must not also emit its own `subscribe` wire frame for it, and must not
 * include it in the reconnect resubscribe-batch. Dispatch still flows through
 * `on(topic)` exactly as normal - only the redundant outbound subscribe frame
 * is suppressed, the same way the client already handles `__`-prefixed
 * framework taps. A framework that owns subscription authorization calls this
 * before attaching the client-side store; app code rarely needs it. Idempotent
 * and safe to call before the connection exists.
 *
 * Management applies to every local holder of the topic. Releasing one holder
 * does not transfer subscription authority to another: all holders depend on
 * the server to authorize membership and restore it after reconnect. A denied
 * managed attachment leaves remaining listeners waiting for a later authorized
 * attachment; they do not fall back to client wire subscriptions.
 *
 * The mark clears when the last local reference is released or `unsubscribe(topic)`
 * force-clears the topic. Release every holder before attaching a new ordinary
 * client subscription. This preserves framework authorization even when a plain
 * listener outlives the framework's own listener.
 */
export function setTopicManaged(topic: string): void;

/**
 * How a WebSocket close code should be treated by the reconnect loop:
 * `TERMINAL` (do not retry), `THROTTLE` (retry, but back off harder) or
 * `RETRY` (ordinary reconnect).
 * @internal
 */
export function classifyCloseCode(
	code: number | undefined
): 'TERMINAL' | 'THROTTLE' | 'RETRY';

/**
 * The next reconnect delay in milliseconds: exponential backoff from `base`,
 * capped at `maxDelay`, jittered to spread a fleet's reconnects.
 * @internal
 */
export function nextReconnectDelay(
	base: number,
	maxDelay: number,
	attempt: number,
	randFactor?: number
): number;
