// The stores and calls of the browser client that need the connection but no
// topics: status, failure, the notices of the server, onRequest() and ready().
//
// Bundlers share code between pages by whole modules. With these in client.js,
// a page that only shows `status` loads the topic plane as soon as another
// page of the same application uses it.
import { connectionFollowers, ensureConnection, followStore, singleton, withDenials, withOverloads, withOversized, withRequests, withRevoked } from './client-connection.js';
import { microtask } from './client-runtime.js';

/**
 * One store of the shared connection. It connects on the first read and
 * follows a replaced connection.
 * @param {(connection: any) => import('svelte/store').Readable<any>} select
 */
function connectionStore(select) {
	return { subscribe: (/** @type {(value: any) => void} */ fn) => followStore(select).subscribe(fn) };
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
export const status = /* @__PURE__ */ connectionStore(conn => conn.status);

/**
 * Readable store of the latest subscribe-denied response from the server.
 * Each entry is `{ topic, reason, ref }` where `reason` is one of the
 * built-in codes (`'UNAUTHENTICATED'`, `'FORBIDDEN'`, `'INVALID_TOPIC'`,
 * `'RATE_LIMITED'`, `'INTERNAL_ERROR'`) or any custom string the server's `subscribe` hook
 * returned. The store stays at `null` until the first denial.
 *
 * @type {import('svelte/store').Readable<{ topic: string, reason: string, ref: number | string } | null>}
 */
export const denials = /* @__PURE__ */ connectionStore(conn => withDenials(conn).denials);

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
export const failure = /* @__PURE__ */ connectionStore(conn => conn.failure);

/**
 * Latest established-message shed response from the server. A value names the
 * exceeded worker/connection scope and, for rate limits, when a retry can be
 * attempted. The connection remains open.
 *
 * @type {import('svelte/store').Readable<import('./client.js').MessageOverload | null>}
 */
export const overloads = /* @__PURE__ */ connectionStore(conn => withOverloads(conn).overloads);

/**
 * The latest message from the server that was dropped because it is too large.
 *
 * @type {import('svelte/store').Readable<import('./client.js').OversizedMessage | null>}
 */
export const oversized = /* @__PURE__ */ connectionStore(conn => withOversized(conn).oversized);

/**
 * The latest revocation of the connection: the server closed it with 4403 and
 * one reason token (PROTOCOL.md section 3.7). The client does not reconnect.
 * `null` until a revocation arrives.
 *
 * @type {import('svelte/store').Readable<import('./client.js').ConnectionRevocation | null>}
 */
export const revoked = /* @__PURE__ */ connectionStore(conn => withRevoked(conn).revoked);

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
		stop = withRequests(connection).onRequest(handler);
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
		/** @type {Array<() => void>} */
		const stops = [];
		/** @param {() => void} finish */
		const settle = (finish) => {
			microtask(() => { while (stops.length) stops.pop()?.(); });
			finish();
		};
		// 'suspended' means WS is open but tab is in the background -
		// the connection is established, so ready() resolves there too.
		stops.push(conn.status.subscribe((s) => {
			if (s === 'open' || s === 'suspended') settle(resolve);
		}));
		stops.push(conn._permaClosed.subscribe((dead) => {
			if (dead) settle(() => reject(new Error('WebSocket connection permanently closed')));
		}));
	});
}
