import { now, setTimer, clearTimer } from './client-runtime.js';
import { ATTEMPT_TIMEOUT_MS, connectionDiagnostics, singleton, singletonCreatedBy, singletonClosed, ensureConnection, withCore } from './client-connection.js';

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
export function createAuthPreflight({ url, auth, debug }) {
	const authPath = auth === true ? '/__ws/auth' : (typeof auth === 'string' && auth) ? auth : null;
	if (!authPath) return null;
	/** @type {{ abort: () => void } | null} the request that has no outcome yet */
	let inFlight = null;

	/**
	 * Build the HTTP URL for the auth preflight. Mirrors getUrl() but emits
	 * http/https instead of ws/wss so same-origin cookies flow correctly.
	 * Returns null when there is no HTTP origin to call.
	 */
	function getAuthUrl() {
		if (!url) return typeof window === 'undefined' ? null : window.location.origin + authPath;
		try {
			const { protocol, host } = new URL(url);
			return (protocol === 'wss:' || protocol === 'https:' ? 'https:' : 'http:') + '//' + host + authPath;
		} catch {
			return null;
		}
	}

	return {
		pending() { return inFlight !== null; },
		cancel() {
			const request = inFlight;
			inFlight = null;
			request?.abort();
		},
		/**
		 * Ask the auth endpoint, then report null to open the socket, or the
		 * failure and whether it is final:
		 *  - 2xx: accepted. So is a page without an HTTP origin to ask.
		 *  - 429: rate-limited, not refused. Many clients behind one address can
		 *    hit the per-IP budget together, and none of them is unauthorized.
		 *  - another 4xx: terminal. The user is not authenticated and retrying
		 *    won't help without new credentials. Not so 407 (a proxy or captive
		 *    portal), 408 (too slow) and 425 (too early): something on the way
		 *    answered, and none of them judged the user.
		 *  - 5xx or no answer: fall back to normal reconnect backoff so the
		 *    preflight retries alongside the socket.
		 * @param {() => boolean} current
		 * @param {(payload: import('./client.js').Failure | null, terminal?: boolean, waitMs?: number, throttle?: boolean) => void} done
		 */
		async run(current, done) {
			const target = getAuthUrl();
			let ok = !target, status = 0, reason = 'network error', waitMs;
			/** @type {typeof inFlight} */
			let request = null;
			if (target) {
				const abort = typeof AbortController === 'function' ? new AbortController() : null;
				// Bounded like the handshake: an abandoned preflight rejects and is
				// retried as a transient failure.
				const timer = abort && setTimer(() => abort.abort(), ATTEMPT_TIMEOUT_MS);
				request = inFlight = {
					abort() {
						clearTimer(timer);
						abort?.abort();
					}
				};
				try {
					const resp = await fetch(target, {
						method: 'POST',
						credentials: 'include',
						headers: { 'x-requested-with': 'XMLHttpRequest' },
						signal: abort?.signal
					});
					status = resp.status;
					ok = resp.ok;
					if (debug) console.log('[ws] auth preflight status=%d', status);
					reason = resp.statusText;
					waitMs = retryAfterMs(resp.headers?.get?.('retry-after'));
				} catch (err) {
					if (debug) console.warn('[ws] auth preflight network error:', err);
				}
				clearTimer(timer);
			}
			// The outcome comes after connect() has returned, also without a request
			// and when fetch throws at once.
			await null;
			if (inFlight === request) inFlight = null;
			if (!current()) return;
			if (ok) return done(null);
			const throttle = status === 429;
			const terminal = !throttle && status >= 400 && status < 500 && ![407, 408, 425].includes(status);
			reason ||= throttle ? 'too many requests' : terminal ? 'unauthorized' : 'service unavailable';
			if (debug) console.warn('[ws] auth preflight ' + (terminal ? 'rejected (4xx), not opening WebSocket'
				: throttle ? 'rate-limited (429), backing off'
					: 'transient failure, scheduling reconnect'));
			done({ kind: 'auth-preflight', class: throttle ? 'THROTTLE' : 'AUTH', status,
				diagnosticReason: reason, reason }, terminal, waitMs, throttle);
		}
	};
}

const MAX_PROVIDER_DELAY_MS = 300_000;
const MAX_IMMEDIATE_REFETCHES = 3;
const PROVIDER_TIMEOUT_MS = 15_000;
const UNAVAILABLE_DIAG = 'url provider unavailable';

/**
 * Validate `connect()` options before reading or mutating the singleton.
 * Return a snapshot of the subscription retry opt-in.
 * @param {import('./client.js').ConnectOptions} options
 */
export function validateConnectOptions(options) {
	/** @param {string} msg */
	const bad = (msg) => { throw new TypeError(msg); };
	if (options === null || typeof options !== 'object') bad('connect options must be an object');
	const { url, resolveUrl, refreshOnUnauthorized = false } = options;
	if (resolveUrl !== undefined && typeof resolveUrl !== 'function') bad('resolveUrl must be a function');
	if (url !== undefined && resolveUrl !== undefined) bad('connect: url and resolveUrl cannot both be set');
	if (typeof refreshOnUnauthorized !== 'boolean') bad('refreshOnUnauthorized must be a boolean');
	if (refreshOnUnauthorized && !resolveUrl) bad('refreshOnUnauthorized requires resolveUrl');
	const reasons = Object.hasOwn(options, 'retryDenied') ? options.retryDenied : undefined;
	if (reasons === undefined) return false;
	if (Array.isArray(reasons)) {
		const count = reasons.length;
		if (count === 0) return false;
		if (count === 1 && Object.hasOwn(reasons, 0) && reasons[0] === 'INTERNAL_ERROR') return true;
	}
	throw new TypeError("connect: retryDenied must be [] or ['INTERNAL_ERROR']");
}

/**
 * Normalize a `resolveUrl` return value into `[status, valueOrDelay, diagnostic]`.
 * Wraps every property access so proxies and throwing getters degrade cleanly to
 * `unavailable` without leaking credentials or causing an unhandled rejection.
 * @param {unknown} raw
 * @returns {['ok' | 'refetch' | 'unavailable' | 'terminal', any, string]}
 */
function normalizeResolveResult(raw) {
	try {
		// Anything but an object has to be the URL itself.
		const result = /** @type {any} */ (raw !== null && typeof raw === 'object' ? raw : { status: 'ok', url: raw });
		const { status } = result;
		if (status === 'ok') {
			const { url } = result;
			return typeof url === 'string' && isSocketUrl(url) ? ['ok', url, ''] : ['unavailable', null, 'invalid connection url'];
		}
		if (status === 'refetch' || status === 'unavailable') {
			const refetch = status === 'refetch';
			const ms = refetch ? result.delayMs : result.retryAfterMs;
			return [status, Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_PROVIDER_DELAY_MS) : null, refetch ? 'url refetch required' : UNAVAILABLE_DIAG];
		}
		if (status === 'terminal') {
			const { reason } = result;
			return [status, null, typeof reason === 'string' ? reason : 'url provider terminal'];
		}
	} catch { /* a throwing getter or proxy */ }
	return ['unavailable', null, 'invalid url provider result'];
}

/** @param {string} url */
function isSocketUrl(url) {
	try { return !/[#\x00-\x1f\x7f]/.test(url) && /^wss?:$/.test(new URL(url).protocol); }
	catch { return false; }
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
 * Build a per-attempt URL resolver wired only by an explicit connector with
 * `resolveUrl`; entries that never open a connection tree-shake this path away.
 * @param {import('./client.js').ResolveUrlProvider} resolveUrl
 */
export function createUrlResolver(resolveUrl) {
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
			function settle() {
				settled = true;
				clearTimer(timer);
			}
			/** @param {['ok' | 'refetch' | 'unavailable' | 'terminal', any, string]} res */
			const finish = ([status, val, diag]) => {
				if (settled) return;
				settle();
				if (status === 'ok') return done(val);
				if (debug) console.warn('[ws] url provider ' + status);
				const failure = providerFailure(status, diag);
				if (status === 'refetch' && val !== null && refetchStreak < MAX_IMMEDIATE_REFETCHES) {
					refetchStreak++;
					done(failure, false, undefined, val);
				} else {
					done(failure, status === 'terminal', val || 0);
				}
			};
			const timer = setTimer(() => {
				abort?.abort();
				finish(['unavailable', null, 'url provider timed out']);
			}, PROVIDER_TIMEOUT_MS);
			setHandle({
				abort() {
					settle();
					abort?.abort();
				}
			});
			new Promise((resolve) => resolve(resolveUrl({ attempt, signal: abort?.signal ?? /** @type {any} */ ({ aborted: false }), lastCloseCode, lastCloseReason }))).then(
				(raw) => finish(normalizeResolveResult(raw)),
				() => finish(['unavailable', null, UNAVAILABLE_DIAG])
			);
		}
	};
}

/**
 * Open the shared connection for requests and sends. Applications that only
 * import this entry and connection stores can omit topic subscriptions from
 * their browser bundle.
 * @param {import('./client.js').ConnectOptions} [options]
 */
export function connectCore(options = {}) {
	const retryInternalError = validateConnectOptions(options);
	if (singleton && !singletonClosed && singletonCreatedBy === 'implicit' && Object.keys(options).length) {
		console.warn(
			'[ws] connect() was called with options, but the connection already exists ' +
			'(created automatically by on(), status, or ready()). ' +
			'Your options are ignored. Call connect() before using other client functions.\n' +
			'  See: https://svti.me/client-connect'
		);
	}
	const createsConnection = !singleton || singletonClosed;
	const resolver = createsConnection && options.resolveUrl ? createUrlResolver(options.resolveUrl) : null;
	const preflight = createsConnection ? createAuthPreflight(options) : null;
	return withCore(ensureConnection(options, true, resolver, preflight, retryInternalError, connectionDiagnostics));
}
