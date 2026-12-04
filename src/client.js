import { derived } from 'svelte/store';
import { clientWritable as writable, subscribeContained } from './client-store.js';
import { reportStoreFailure, reportInvalidKey } from './client-diagnostic.js';
import { now, setTimer, setIntervalTimer, clearTimer, clearIntervalTimer, microtask, nextReconnectDelay } from './client-runtime.js';
import { withIngress } from './client-ingress.js';
import { ATTEMPT_TIMEOUT_MS, singleton, singletonCreatedBy, singletonClosed, connectionFollowers, wireCodecs, ensureConnection, followStore, classifyCloseCode, clientStreamFactory } from './client-connection.js';
import { managedTopics, makeScan, withTopics } from './client-topics.js';

/**
 * Capabilities a consumer may need to detect in this client, one `true` flag
 * each. A flag is added with the behaviour it names and is never removed or
 * set false within a major version. Read it through a namespace import, so an
 * older client without the export reads as undefined instead of failing to
 * link: `adapterClient.features?.sourceGap === true`.
 *
 * - `sourceGap`: events carry `sourceGap: true` on a complete external-source
 *   gap notice (see `WSEvent.sourceGap`).
 * - `resolveUrl`: `connect()` accepts a per-attempt async `resolveUrl` provider
 *   and `refreshOnUnauthorized` for single-use URL credentials.
 */
export const features = /* @__PURE__ */ Object.freeze({ sourceGap: true, resolveUrl: true });

/**
 * Mark `topic` as server-managed (see {@link managedTopics}). A framework that
 * subscribes the socket server-side calls this before attaching the client-side
 * store, so the store attach does not also send a client subscribe frame. Safe
 * to call repeatedly (idempotent) and before the connection exists.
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
 * @param {string} topic
 */
export function setTopicManaged(topic) {
	managedTopics.add(topic);
}

/**
 * Register a binary wire codec for a topic-name prefix. Idempotent per prefix.
 * Plugins call this at module load (before connect) so the first `hello`
 * already advertises the capability; if a connection is already open, its
 * `hello` is re-sent so a lazily-imported plugin still negotiates binary.
 *
 * A codec marked `sink: true` applies each frame in place inside `decode`
 * (e.g. into a local document replica) and drives its own reactive surface;
 * its `decode` return value is ignored and no store event is dispatched. The
 * default (`sink` absent/false) codec returns `{ event, data }` for the shared
 * store ladder. Because a sink dispatches no store event, the framework does
 * NOT track `lastSeenSeqs` for a sink codec's topic, so a sink codec that needs
 * resume must recover its own state (e.g. a CRDT codec resyncs via a
 * state-vector diff, not seq replay). `decode` receives the frame's `seq` as a
 * fourth argument and the resolved topic name as a fifth, for codecs that want
 * them (a multi-document sink routes frames by topic).
 *
 * @param {string} prefix - topic-name prefix the codec owns (e.g. '__cursor:')
 * @param {{ capability: string, capabilities?: string[], sink?: boolean, state?: { onAttach?: () => any, onDetach?: (state: any) => void }, decode: (payload: Uint8Array, state?: any, schemaVersion?: number, seq?: number, topic?: string) => ({ event: string, data: any } | null | void) }} codec
 */
export function registerWireCodec(prefix, codec) {
	wireCodecs.set(prefix, codec);
	// The topic plane decodes the frames a codec is registered for, so going
	// through withTopics keeps the plane in every bundle that registers one -
	// a sink codec reached only through this call still gets its frames.
	if (singleton) withTopics(singleton)._resendHello();
}

/**
 * Bind a client->server binary ingress destination on the singleton
 * connection. A plugin consumer (e.g. the smooth command channel) calls this
 * to negotiate an id-addressed `0x03` ingress binding for a `kind` + opaque
 * `target`; it returns a handle:
 *
 *   - `send(schemaVersion, payload)` emits a `0x03` frame when the binding is
 *     live (returns true; a volatile drop under backpressure also returns
 *     true), or returns false when the binding is not yet/never live so the
 *     caller uses its existing JSON fallback - a command is never silently
 *     lost.
 *   - `live()` reports whether binary sends are currently accepted.
 *   - `dispose()` releases the binding.
 *
 * The transport is generic (any consumer can encode any payload); the server
 * decodes and routes by the registered `kind`. Follows the singleton, with the
 * same auto-connect and permanent-close barrier as `on()`.
 *
 * @param {string} kind - the binding kind (e.g. `'smooth.command:1'`)
 * @param {any} target - opaque destination the server-side handler interprets
 * @returns {{ send: (schemaVersion: number, payload: Uint8Array) => boolean, live: () => boolean, dispose: () => void }}
 */
export function bindIngress(kind, target) {
	let binding = null;
	const stop = followStore(connection => ({
		subscribe(fn) {
			const next = withIngress(connection).bind(kind, target);
			fn(next);
			return () => next.dispose();
		}
	})).subscribe(value => { binding = value; });
	return {
		send(schemaVersion, payload) { return binding?.send(schemaVersion, payload) ?? false; },
		live() { return binding?.live() ?? false; },
		reannounce() { binding?.reannounce(); },
		dispose() { stop(); binding = null; }
	};
}

/**
 * A `Retry-After` value as milliseconds: delta-seconds or an HTTP date, capped
 * at five minutes so one bad header cannot park a client; 0 when absent or
 * unreadable.
 * @param {string | null | undefined} value
 * @returns {number}
 */
function retryAfterMs(value) {
	if (typeof value !== 'string') return 0;
	const text = value.trim();
	if (text === '') return 0;
	const seconds = /^\d+$/.test(text) ? Number(text) : (Date.parse(text) - now()) / 1000;
	if (!Number.isFinite(seconds) || seconds <= 0) return 0;
	return Math.min(seconds, 300) * 1000;
}

/**
 * Attach HTTP preflight only to explicit connections that request it.
 * @param {import('./client.js').ConnectOptions} options
 */
function createAuthPreflight({ url, auth, debug }) {
	const authPath = auth === true ? '/__ws/auth' : (typeof auth === 'string' && auth) ? auth : null;
	if (!authPath) return null;
	let authInFlight = null;
	let authAbort = null;
	let authTimer = null;

	/**
	 * Build the HTTP URL for the auth preflight. Mirrors getUrl() but emits
	 * http/https instead of ws/wss so same-origin cookies flow correctly.
	 * Returns null when there is no HTTP origin to call.
	 */
	function getAuthUrl() {
		if (url) {
			try {
				const wsUrl = new URL(url);
				const httpScheme = wsUrl.protocol === 'wss:' || wsUrl.protocol === 'https:' ? 'https:' : 'http:';
				return httpScheme + '//' + wsUrl.host + authPath;
			} catch {
				return null;
			}
		}
		if (typeof window === 'undefined') return null;
		return window.location.origin + authPath;
	}

	/**
	 * Run the auth preflight. Returns one of:
	 *  - `'ok'` - request accepted (2xx). Open the socket.
	 *  - `'unauthorized'` - server rejected with 4xx. Terminal: the user is
	 *    not authenticated and retrying won't help without new credentials.
	 *  - `'transient'` - 5xx or network error. Fall back to normal reconnect
	 *    backoff so the preflight retries alongside the socket.
	 *
	 * Deduped: concurrent doConnect() calls share a single in-flight fetch.
	 *
	 * Returns the outcome plus the HTTP status (0 on network error) and a
	 * human-readable reason label, so callers can populate the failure
	 * store without repeating the fetch logic.
	 *
	 * @returns {Promise<{ outcome: 'ok' | 'unauthorized' | 'transient' | 'throttled', status: number, reason: string, retryAfterMs?: number }>}
	 */
	function runAuth() {
		if (authInFlight) return authInFlight;
		const target = getAuthUrl();
		if (!target) return Promise.resolve({ outcome: 'ok', status: 0, reason: '' });

		const abort = typeof AbortController === 'function' ? new AbortController() : null;
		const abortTimer = abort ? setTimer(() => abort.abort(), ATTEMPT_TIMEOUT_MS) : null;
		authAbort = abort;
		authTimer = abortTimer;
		const pending = (async () => {
			try {
				// Bounded like the handshake: an abandoned preflight rejects, and
				// the catch below treats it as a transient failure to retry.
				let resp;
				try {
					resp = await fetch(target, {
						method: 'POST',
						credentials: 'include',
						headers: { 'x-requested-with': 'XMLHttpRequest' },
						signal: abort?.signal
					});
				} finally {
					if (abortTimer !== null) clearTimer(abortTimer);
					if (authTimer === abortTimer) authTimer = null;
				}
				if (debug) console.log('[ws] auth preflight status=%d', resp.status);
				if (resp.ok) return { outcome: 'ok', status: resp.status, reason: '' };
				if (resp.status === 429) {
					// Rate-limited, not refused: many clients behind one address can
					// hit the per-IP budget together, and none of them is unauthorized.
					return {
						outcome: 'throttled',
						status: 429,
						reason: resp.statusText || 'too many requests',
						retryAfterMs: retryAfterMs(resp.headers?.get?.('retry-after'))
					};
				}
				if (resp.status >= 400 && resp.status < 500) {
					return { outcome: 'unauthorized', status: resp.status, reason: resp.statusText || 'unauthorized' };
				}
				return { outcome: 'transient', status: resp.status, reason: resp.statusText || 'service unavailable' };
			} catch (err) {
				if (debug) console.warn('[ws] auth preflight network error:', err);
				return { outcome: 'transient', status: 0, reason: 'network error' };
			}
		})();
		authInFlight = pending;
		const clearAuth = () => {
			if (authInFlight !== pending) return;
			authInFlight = null;
			if (authAbort === abort) authAbort = null;
		};
		pending.then(clearAuth, clearAuth);
		return pending;
	}

	return {
		pending() { return authInFlight !== null; },
		cancel() {
			const abort = authAbort;
			authAbort = authInFlight = null;
			if (authTimer !== null) clearTimer(authTimer);
			authTimer = null;
			abort?.abort();
		},
		/**
		 * @param {() => boolean} current
		 * @param {(payload: import('./client.js').Failure | null, terminal?: boolean, waitMs?: number, throttle?: boolean) => void} done
		 */
		run(current, done) {
			runAuth().then(({ outcome, status, reason, retryAfterMs: waitMs }) => {
				if (!current()) return;
				if (outcome === 'ok') { done(null); return; }
				const terminal = outcome === 'unauthorized';
				const throttle = outcome === 'throttled';
				if (debug) console.warn('[ws] auth preflight ' + (terminal ? 'rejected (4xx), not opening WebSocket'
					: throttle ? 'rate-limited (429), backing off'
						: 'transient failure, scheduling reconnect'));
				done({ kind: 'auth-preflight', class: throttle ? 'THROTTLE' : 'AUTH', status,
					diagnosticReason: reason, reason }, terminal, waitMs, throttle);
			});
		}
	};
}

const MAX_PROVIDER_DELAY_MS = 300_000;
const MAX_IMMEDIATE_REFETCHES = 3;
const PROVIDER_TIMEOUT_MS = 15_000;
const INVALID_RESULT_DIAG = 'invalid url provider result';
const UNAVAILABLE_DIAG = 'url provider unavailable';

/**
 * Validate `connect()` options before reading or mutating the singleton.
 * @param {import('./client.js').ConnectOptions} options
 */
function validateConnectOptions(options) {
	/** @param {string} msg */
	const bad = (msg) => { throw new TypeError(msg); };
	if (options === null || typeof options !== 'object') bad('connect options must be an object');
	const { url, resolveUrl, refreshOnUnauthorized = false } = options;
	if (resolveUrl !== undefined && typeof resolveUrl !== 'function') bad('resolveUrl must be a function');
	if (url !== undefined && resolveUrl !== undefined) bad('connect: url and resolveUrl cannot both be set');
	if (typeof refreshOnUnauthorized !== 'boolean') bad('refreshOnUnauthorized must be a boolean');
	if (refreshOnUnauthorized && !resolveUrl) bad('refreshOnUnauthorized requires resolveUrl');
}

/**
 * Normalize a `resolveUrl` return value into `[status, valueOrDelay, diagnostic]`.
 * Wraps every property access so proxies and throwing getters degrade cleanly to
 * `unavailable` without leaking credentials or causing an unhandled rejection.
 * @param {unknown} raw
 * @param {boolean} secureStream
 * @returns {['ok' | 'refetch' | 'unavailable' | 'terminal', any, string]}
 */
function normalizeResolveResult(raw, secureStream) {
	try {
		let target = typeof raw === 'string' ? raw : null;
		if (raw !== null && typeof raw === 'object') {
			const r = /** @type {any} */ (raw);
			const s = r.status;
			if (s === 'ok') target = r.url;
			else if (s === 'refetch' || s === 'unavailable') {
				const ms = s === 'refetch' ? r.delayMs : r.retryAfterMs;
				const delay = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_PROVIDER_DELAY_MS) : null;
				return [s, delay, s === 'refetch' ? 'url refetch required' : UNAVAILABLE_DIAG];
			} else if (s === 'terminal') {
				const reason = r.reason;
				return [s, null, typeof reason === 'string' ? reason : 'url provider terminal'];
			} else {
				return ['unavailable', null, INVALID_RESULT_DIAG];
			}
		}
		if (typeof target === 'string' && target !== '' && !target.includes('#') && !/[\x00-\x1f\x7f]/.test(target)) {
			try {
				const parsed = new URL(target);
				if (secureStream ? parsed.protocol === 'https:' && !parsed.username && !parsed.password
					: parsed.protocol === 'ws:' || parsed.protocol === 'wss:') return ['ok', target, ''];
			} catch {}
		}
		return ['unavailable', null, 'invalid connection url'];
	} catch {
		return ['unavailable', null, INVALID_RESULT_DIAG];
	}
}

/**
 * Build a `url-provider` failure payload matching `docs/messages.v1.json`.
 * @param {'refetch' | 'unavailable' | 'terminal'} status
 * @param {string} diag
 */
function providerFailure(status, diag) {
	return {
		kind: 'url-provider',
		class: status === 'terminal' ? 'TERMINAL' : 'RETRY',
		status,
		diagnosticReason: diag,
		reason: diag
	};
}

/**
 * Build the per-attempt URL resolver wired only by `connect({ resolveUrl })`.
 * Keeping this in `client.js` lets entries that never import `connect`
 * (`status`, `on`, `crud`) tree-shake the entire `resolveUrl` path away.
 * @param {import('./client.js').ResolveUrlProvider} resolveUrl
 * @param {boolean} secureStream
 */
function createUrlResolver(resolveUrl, secureStream) {
	let refetchStreak = 0;
	return {
		reset() { refetchStreak = 0; },
		fail() { return providerFailure('unavailable', 'socket open failed'); },
		/**
		 * @param {number} attempt
		 * @param {number} lastCloseCode
		 * @param {string} lastCloseReason
		 * @param {boolean} debug
		 * @param {(handle: { abort: () => void }) => void} setHandle
		 * @param {(urlOrFail: any, terminal?: boolean, floorMs?: number, refetchDelayMs?: number) => void} done
		 */
		run(attempt, lastCloseCode, lastCloseReason, debug, setHandle, done) {
			const abort = typeof AbortController === 'function' ? new AbortController() : null;
			let settled = false;
			/** @param {['ok' | 'refetch' | 'unavailable' | 'terminal', any, string]} res */
			const finish = (res) => {
				if (settled) return;
				settled = true;
				clearTimer(timer);
				const [status, val, diag] = res;
				if (status === 'ok') {
					done(val);
					return;
				}
				if (debug) console.warn('[ws] url provider ' + status);
				const terminal = status === 'terminal';
				if (!terminal && status === 'refetch' && val !== null && refetchStreak < MAX_IMMEDIATE_REFETCHES) {
					refetchStreak++;
					done(providerFailure(status, diag), false, undefined, val);
				} else {
					done(providerFailure(status, diag), terminal, val || 0);
				}
			};
			/** @param {string} diag */
			const fail = (diag) => finish(['unavailable', null, diag]);
			const timer = setTimer(() => {
				if (settled) return;
				abort?.abort();
				if (!settled) fail('url provider timed out');
			}, PROVIDER_TIMEOUT_MS);
			setHandle({
				abort() {
					settled = true;
					clearTimer(timer);
					abort?.abort();
				}
			});
			try {
				Promise.resolve(resolveUrl({
					attempt,
					signal: abort ? abort.signal : /** @type {any} */ ({ aborted: false }),
					lastCloseCode,
					lastCloseReason
				})).then(
					(raw) => finish(normalizeResolveResult(raw, secureStream)),
					() => fail(UNAVAILABLE_DIAG)
				);
			} catch {
				Promise.resolve().then(() => fail(UNAVAILABLE_DIAG));
			}
		}
	};
}

/**
 * Connect to the WebSocket server.
 *
 * Returns a singleton - calling `connect()` multiple times returns the same
 * connection. Safe to call from any component or module.
 *
 * Most users don't need this - use `on()` and `status` directly instead.
 *
 * @param {import('./client.js').ConnectOptions} [options]
 * @returns {import('./client.js').WSConnection}
 */
export function connect(options = {}) {
	validateConnectOptions(options);
	const openStream = options[clientStreamFactory] ?? null;
	if (singleton && !singletonClosed && singletonCreatedBy === 'implicit' && Object.keys(options).length > 0) {
		console.warn(
			'[ws] connect() was called with options, but the connection already exists ' +
			'(created automatically by on(), status, or ready()). ' +
			'Your options are ignored. Call connect() before using other client functions.\n' +
			'  See: https://svti.me/client-connect'
		);
	}
	const createsConnection = !singleton || singletonClosed;
	const resolver = createsConnection && options.resolveUrl ? createUrlResolver(options.resolveUrl, openStream !== null) : null;
	const preflight = createsConnection ? createAuthPreflight(options) : null;
	return withTopics(ensureConnection(options, true, resolver, preflight, openStream));
}

/**
 * Get a reactive Svelte store for a topic (and optionally a specific event).
 * Auto-connects and auto-subscribes on first use. After close(), stays inert
 * until explicit connect(); existing stores then follow the new connection.
 *
 * @overload
 * @param {string} topic - Topic to subscribe to
 * @returns {import('svelte/store').Readable<import('./client.js').WSEvent | null>}
 * Full event envelope `{ topic, event, data }`.
 *
 * @overload
 * @param {string} topic - Topic to subscribe to
 * @param {string} event - Filter to a specific event name
 * @returns {import('svelte/store').Readable<unknown>}
 * Just the `data` payload - no envelope.
 *
 * @param {string} topic
 * @param {string} [event]
 */
export function on(topic, event) {
	const store = followStore(conn => event !== undefined ? withTopics(conn)._onEvent(topic, event) : withTopics(conn).on(topic));
	return { subscribe: store.subscribe, scan: makeScan(store) };
}

/**
 * Create a store that subscribes to a topic derived from a reactive value.
 * When the source store changes, the subscription automatically switches to
 * the new topic and the old one is released.
 *
 * Useful when the topic depends on runtime state like a user ID, selected item,
 * or route parameter  - no manual subscribe/unsubscribe lifecycle to manage.
 *
 * @template T
 * @param {(value: T) => string} topicFn - Maps the source store's value to a topic name
 * @param {import('svelte/store').Readable<T>} store - Reactive input value
 * @returns {import('svelte/store').Readable<import('./client.js').WSEvent | null>}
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
 *
 * {#if $messages}
 *   <p>{$messages.event}: {JSON.stringify($messages.data)}</p>
 * {/if}
 * ```
 */
export function onDerived(topicFn, store) {
	const selected = derived(store, ($value, set) => {
		if ($value == null) {
			set(null);
			return;
		}
		// on() is ref-counted  - the returned unsubscribe function decrements
		// the ref count and releases the server subscription when it hits zero.
		// derived() calls this cleanup whenever the source store produces a new
		// value or when all subscribers of the derived store are gone.
		try { return on(topicFn($value)).subscribe(set); }
		catch { reportStoreFailure(); set(null); }
	}, null);
	return { subscribe: (run, invalidate) => subscribeContained(selected, run, invalidate) };
}

/**
 * Readable store - connection status. Auto-connects on first access and follows
 * explicit connection replacement. After close(), access alone never reconnects.
 *
 * Five states drive distinct UI affordances:
 * - `'connecting'` - establishing a connection (initial attempt or retry)
 * - `'open'` - connected, live data is flowing
 * - `'suspended'` - WS is technically open but the tab is in the background;
 *   server may close idle backgrounded sockets, so live data is best-effort
 * - `'disconnected'` - lost connection, will retry automatically
 * - `'failed'` - terminal: auth denied, max retries exhausted, or `close()` called
 *
 * @type {import('svelte/store').Readable<'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'>}
 */
export const status = {
	subscribe(fn) {
		return followStore(conn => conn.status).subscribe(fn);
	}
};

/**
 * Readable store of the latest subscribe-denied response from the server.
 * Each entry is `{ topic, reason, ref }` where `reason` is one of the
 * built-in codes (`'UNAUTHENTICATED'`, `'FORBIDDEN'`, `'INVALID_TOPIC'`,
 * `'RATE_LIMITED'`) or any custom string the server's `subscribe` hook
 * returned. The store stays at `null` until the first denial.
 *
 * @type {import('svelte/store').Readable<{ topic: string, reason: string, ref: number | string } | null>}
 */
export const denials = {
	subscribe(fn) {
		return followStore(conn => conn.denials).subscribe(fn);
	}
};

/**
 * Readable store - cause of the most recent non-open status transition.
 * `null` while connected (or before any failure has occurred). Set when
 * the connection drops via a recognised close code, when the reconnect
 * cap is hit, when the auth preflight fails, or when a `resolveUrl`
 * provider reports a `url-provider` outcome (`'refetch'`, `'unavailable'`,
 * or `'terminal'`). Cleared on the next successful `'open'`. Does not fire
 * for an intentional `close()` call - `status === 'failed'` plus
 * `failure === null` is the deliberately-ended state.
 *
 * Use this alongside `status` to render targeted UI per failure cause:
 * "Session expired" for `class: 'TERMINAL'`, "Server is busy" for
 * `'THROTTLE'`, generic "Reconnecting" for `'RETRY'`, etc.
 *
 * @type {import('svelte/store').Readable<import('./client.js').Failure | null>}
 */
export const failure = {
	subscribe(fn) {
		return followStore(conn => conn.failure).subscribe(fn);
	}
};

/**
 * Latest established-message shed response from the server. A value names the
 * exceeded worker/connection scope and, for rate limits, when a retry can be
 * attempted. The connection remains open.
 *
 * @type {import('svelte/store').Readable<import('./client.js').MessageOverload | null>}
 */
export const overloads = {
	subscribe(fn) {
		return followStore(conn => conn.overloads).subscribe(fn);
	}
};

/**
 * The latest revocation of the connection: the server closed it with 4403 and
 * one reason token (PROTOCOL.md section 3.7). The client does not reconnect.
 * `null` until a revocation arrives.
 *
 * @type {import('svelte/store').Readable<import('./client.js').ConnectionRevocation | null>}
 */
export const revoked = {
	subscribe(fn) {
		return followStore(conn => conn.revoked).subscribe(fn);
	}
};

/** @type {(() => void) | null} */
let stopModuleRequest = null;

/**
 * Install a handler for server-initiated requests. The server may call
 * `platform.request(ws, event, data)` and await your reply; this is
 * where that lands. Return a value (sync or async) and the framework
 * sends it back as the reply. Throw or reject to send an error reply
 * the server will surface as a Promise rejection.
 *
 * Only one handler may be installed at a time. Calling `onRequest`
 * again replaces the previous handler. Returns an unsubscribe function
 * that clears the handler if it is still the active one. The module handler
 * follows an explicit connect() after close(). With no
 * handler installed, incoming request frames are dropped and the
 * server's awaiting Promise times out.
 *
 * @param {(event: string, data: unknown) => unknown | Promise<unknown>} handler
 * @returns {() => void}
 */
export function onRequest(handler) {
	stopModuleRequest?.();
	let stop = () => {};
	let active = true;
	function follow(connection) {
		if (!active || singleton !== connection) return;
		stop();
		stop = connection.onRequest(handler);
	}
	const cleanup = () => {
		if (!active) return;
		active = false;
		connectionFollowers.delete(follow);
		stop();
		if (stopModuleRequest === cleanup) stopModuleRequest = null;
	};
	stopModuleRequest = cleanup;
	const connection = ensureConnection();
	connectionFollowers.add(follow);
	follow(connection);
	return cleanup;
}

/**
 * Returns a promise that resolves when the WebSocket connection is open.
 * Auto-connects if not already connected.
 *
 * @returns {Promise<void>}
 */
export function ready() {
	if (typeof window === 'undefined' && !(singleton && singleton._hasUrl)) return Promise.resolve();

	const conn = ensureConnection();
	return new Promise((resolve, reject) => {
		let settled = false;
		/** @type {(() => void) | null} */
		let statusUnsub = null;
		/** @type {(() => void) | null} */
		let permaUnsub = null;

		function cleanup() {
			if (settled) return;
			settled = true;
			microtask(() => {
				statusUnsub?.();
				permaUnsub?.();
			});
		}

		statusUnsub = conn.status.subscribe((s) => {
			// 'suspended' means WS is open but tab is in the background -
			// the connection is established, so ready() resolves there too.
			if (s === 'open' || s === 'suspended') { cleanup(); resolve(); }
		});

		permaUnsub = conn._permaClosed.subscribe((dead) => {
			if (dead) {
				cleanup();
				reject(new Error('WebSocket connection permanently closed'));
			}
		});
	});
}

// Storage adapters for the live-CRUD reducer pattern shared by crud()
// and lookup() (with and without maxAge). Each adapter implements
// create / update / delete for a particular collection shape (Array or
// Record). The keyOf(item) extractor lets callers control whether keys
// are coerced to string (e.g. for the maxAge variants whose long-lived
// timestamp Map needs primitive-stable keys) or left as-is.

const arrayCrudStorage = {
	create(list, item, { prepend }) {
		return prepend ? [item, ...list] : [...list, item];
	},
	update(list, item, { keyOf }) {
		const id = keyOf(item);
		return list.map((x) => keyOf(x) === id ? item : x);
	},
	delete(list, item, { keyOf }) {
		const id = keyOf(item);
		return list.filter((x) => keyOf(x) !== id);
	}
};

function collectionId(item, key) {
	const value = item?.[key];
	if (typeof value === 'string' || typeof value === 'number') return String(value);
	reportInvalidKey();
	return undefined;
}

const recordCrudStorage = {
	create(map, item, { keyOf }) {
		const id = keyOf(item);
		return id === undefined ? map : { ...map, [id]: item };
	},
	update(map, item, { keyOf }) {
		const id = keyOf(item);
		return id === undefined ? map : { ...map, [id]: item };
	},
	delete(map, item, { keyOf }) {
		const id = keyOf(item);
		if (id === undefined || !Object.hasOwn(map, id)) return map;
		const { [id]: _, ...rest } = map;
		return rest;
	}
};

/**
 * Apply a single created / updated / deleted event to a collection.
 * Returns the new collection, or the original reference if the event
 * was not a CRUD verb or the data was not an object.
 *
 * @template S
 * @param {S} state
 * @param {string} event
 * @param {unknown} data
 * @param {{ create: Function, update: Function, delete: Function }} storage
 * @param {{ keyOf: (item: any) => unknown, prepend?: boolean }} options
 * @returns {S}
 */
function applyCrudReducer(state, event, data, storage, options) {
	if (data == null || typeof data !== 'object') return state;
	if (event === 'created') return storage.create(state, data, options);
	if (event === 'updated') return storage.update(state, data, options);
	if (event === 'deleted') return storage.delete(state, data, options);
	return state;
}

/**
 * Live CRUD list - one line for real-time collections.
 * Auto-connects, auto-subscribes, and auto-handles created/updated/deleted events.
 *
 * When `maxAge` is set, entries that haven't been created or updated
 * within that window are automatically removed from the list.
 *
 * @template T
 * @param {string} topic - Topic to subscribe to
 * @param {T[]} [initial] - Starting data (e.g. from a load function)
 * @param {{ key?: string, prepend?: boolean, maxAge?: number }} [options] - Options
 * @returns {import('svelte/store').Readable<T[]>}
 */
export function crud(topic, initial = [], options = {}) {
	const key = options.key || 'id';
	const prepend = options.prepend || false;
	const maxAge = options.maxAge;

	if (maxAge == null || maxAge <= 0) {
		const opts = { keyOf: (/** @type {any} */ x) => x[key], prepend };
		return on(topic).scan(/** @type {any[]} */ (initial), (list, { event, data }) =>
			applyCrudReducer(list, event, data, arrayCrudStorage, opts)
		);
	}

	// maxAge mode: track timestamps per key, sweep on interval
	const source = on(topic);
	const keyOf = (/** @type {any} */ x) => collectionId(x, key);
	const reducerOpts = { keyOf, prepend };

	/** @type {any[]} */
	let list = initial.filter(item => keyOf(item) !== undefined);
	/** @type {Map<string, number>} */
	const timestamps = new Map();
	const seededAt = now();
	for (const item of initial) {
		const id = keyOf(item);
		if (id !== undefined) timestamps.set(id, seededAt);
	}

	const output = writable(list);
	/** @type {(() => void) | null} */
	let sourceUnsub = null;
	/** @type {ReturnType<typeof setIntervalTimer> | null} */
	let sweepTimer = null;
	let subCount = 0;

	function sweep() {
		const cutoff = now() - /** @type {number} */ (maxAge);
		let changed = false;
		for (const [id, ts] of timestamps) {
			if (ts < cutoff) {
				timestamps.delete(id);
				const before = list.length;
				list = list.filter((item) => keyOf(item) !== id);
				if (list.length !== before) changed = true;
			}
		}
		if (changed) output.set(list);
	}

	function start() {
		sourceUnsub = source.subscribe((event) => {
			if (event === null) return;
			const { event: evt, data } = event;
			if (evt !== 'created' && evt !== 'updated' && evt !== 'deleted') return;
			if (data == null || typeof data !== 'object') return;
			const id = keyOf(data);
			if (id === undefined) return;
			if (evt === 'deleted') timestamps.delete(id);
			else timestamps.set(id, now());
			list = applyCrudReducer(list, evt, data, arrayCrudStorage, reducerOpts);
			output.set(list);
		});
		sweepTimer = setIntervalTimer(sweep, Math.max(maxAge / 2, 1000));
	}

	function stop() {
		if (sourceUnsub) { sourceUnsub(); sourceUnsub = null; }
		if (sweepTimer) { clearIntervalTimer(sweepTimer); sweepTimer = null; }
		list = initial.filter(item => keyOf(item) !== undefined);
		const seededAt = now();
		timestamps.clear();
		for (const item of initial) {
			const id = keyOf(item);
			if (id !== undefined) timestamps.set(id, seededAt);
		}
		output.set(list);
	}

	return {
		subscribe(fn) {
			if (subCount++ === 0) start();
			const unsub = output.subscribe(fn);
			return () => {
				unsub();
				if (--subCount === 0) stop();
			};
		}
	};
}

/**
 * Live keyed object - like `crud()` but returns a `Record` keyed by ID.
 * Better for dashboards and fast lookups.
 *
 * When `maxAge` is set, entries that haven't been created or updated
 * within that window are automatically removed. Useful for presence,
 * cursors, or any state backed by an external store with TTL expiry.
 *
 * @template T
 * @param {string} topic - Topic to subscribe to
 * @param {T[]} [initial] - Starting data (e.g. from a load function)
 * @param {{ key?: string, maxAge?: number }} [options] - Options
 * @returns {import('svelte/store').Readable<Record<string, T>>}
 */
export function lookup(topic, initial = [], options = {}) {
	const key = options.key || 'id';
	const maxAge = options.maxAge;
	/** @type {Record<string, any>} */
	const initialMap = {};
	for (const item of initial) {
		const id = collectionId(item, key);
		if (id !== undefined) Object.defineProperty(initialMap, id, { value: item, enumerable: true, writable: true, configurable: true });
	}

	if (maxAge == null || maxAge <= 0) {
		const opts = { keyOf: (/** @type {any} */ x) => collectionId(x, key) };
		return on(topic).scan(initialMap, (map, { event, data }) =>
			applyCrudReducer(map, event, data, recordCrudStorage, opts)
		);
	}

	// maxAge mode: track timestamps per key, sweep on interval
	const source = on(topic);
	const keyOf = (/** @type {any} */ x) => collectionId(x, key);
	const reducerOpts = { keyOf };

	/** @type {Record<string, any>} */
	let map = { ...initialMap };
	/** @type {Map<string, number>} */
	const timestamps = new Map();
	const seededAt = now();
	for (const id in initialMap) {
		timestamps.set(id, seededAt);
	}

	const output = writable(map);
	/** @type {(() => void) | null} */
	let sourceUnsub = null;
	/** @type {ReturnType<typeof setIntervalTimer> | null} */
	let sweepTimer = null;
	let subCount = 0;

	function sweep() {
		const cutoff = now() - /** @type {number} */ (maxAge);
		let changed = false;
		for (const [id, ts] of timestamps) {
			if (ts < cutoff) {
				timestamps.delete(id);
				if (id in map) {
					const { [id]: _, ...rest } = map;
					map = rest;
					changed = true;
				}
			}
		}
		if (changed) output.set(map);
	}

	function start() {
		sourceUnsub = source.subscribe((event) => {
			if (event === null) return;
			const { event: evt, data } = event;
			if (evt !== 'created' && evt !== 'updated' && evt !== 'deleted') return;
			if (data == null || typeof data !== 'object') return;
			const id = keyOf(data);
			if (id === undefined) return;
			if (evt === 'deleted') timestamps.delete(id);
			else timestamps.set(id, now());
			const next = applyCrudReducer(map, evt, data, recordCrudStorage, reducerOpts);
			if (next === map) return;
			map = next;
			output.set(map);
		});
		// Sweep at half the maxAge interval for responsive cleanup
		// without burning cycles on very short intervals
		sweepTimer = setIntervalTimer(sweep, Math.max(maxAge / 2, 1000));
	}

	function stop() {
		if (sourceUnsub) { sourceUnsub(); sourceUnsub = null; }
		if (sweepTimer) { clearIntervalTimer(sweepTimer); sweepTimer = null; }
		map = { ...initialMap };
		const seededAt = now();
		timestamps.clear();
		for (const id in initialMap) {
			timestamps.set(id, seededAt);
		}
		output.set(map);
	}

	return {
		subscribe(fn) {
			if (subCount++ === 0) start();
			const unsub = output.subscribe(fn);
			return () => {
				unsub();
				if (--subCount === 0) stop();
			};
		}
	};
}

/**
 * Ring buffer of the last N events on a topic.
 * Perfect for chat, activity feeds, and notifications.
 *
 * @template T
 * @param {string} topic - Topic to subscribe to
 * @param {number} [max] - Maximum number of events to keep
 * @param {T[]} [initial] - Starting data
 * @returns {import('svelte/store').Readable<import('./client.js').WSEvent<T>[]>}
 */
export function latest(topic, max = 50, initial = []) {
	return on(topic).scan(/** @type {any[]} */ (initial), (buffer, event) => {
		const next = [...buffer, event];
		return next.length > max ? next.slice(next.length - max) : next;
	});
}

/**
 * Live counter store - handles set/increment/decrement events.
 *
 * @param {string} topic - Topic to subscribe to
 * @param {number} [initial] - Starting value
 * @returns {import('svelte/store').Readable<number>}
 */
export function count(topic, initial = 0) {
	return on(topic).scan(initial, (n, { event, data }) => {
		if (event === 'set') return typeof data === 'number' ? data : n;
		if (event === 'increment') return n + (typeof data === 'number' ? data : 1);
		if (event === 'decrement') return n - (typeof data === 'number' ? data : 1);
		return n;
	});
}

/**
 * Wait for a specific event on a topic. Resolves once and unsubscribes.
 * Follows an explicit connect() after close() until resolved or timed out.
 *
 * @param {string} topic - Topic to listen on
 * @param {string} [event] - Optional event name to filter on
 * @param {{ timeout?: number }} [options] - Options
 * @returns {Promise<unknown>}
 */
export function once(topic, event, options) {
	// Allow once(topic, { timeout }) shorthand (skip event)
	if (typeof event === 'object' && event !== null) {
		options = event;
		event = undefined;
	}
	const timeout = options?.timeout;

	return new Promise((resolve, reject) => {
		const store = followStore(conn => event !== undefined ? withTopics(conn)._onEvent(topic, event) : withTopics(conn).on(topic));
		let settled = false;
		let first = true;
		let timer;

		function cleanup() {
			if (settled) return;
			settled = true;
			if (timer) clearTimer(timer);
			microtask(() => unsub());
		}

		const unsub = store.subscribe((data) => {
			// Skip the synchronous initial emission - stores fire immediately
			// with their current value, which may be stale from a previous event
			if (first) { first = false; return; }
			if (data !== null) {
				cleanup();
				resolve(data);
			}
		});
		if (timeout !== undefined) {
			timer = setTimer(() => {
				cleanup();
				reject(new Error(`once('${topic}'${event ? `, '${event}'` : ''}) timed out after ${timeout}ms`));
			}, timeout);
		}
	});
}

// Close-code classification lives with the connection that applies it.
export { classifyCloseCode };

// Reconnect backoff curve. Defined in client-runtime.js (the worker-safe
// module every socket owner can import); re-exported here so the public
// surface of this module is unchanged.
export { nextReconnectDelay };
