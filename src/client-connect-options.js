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
	 *  - `'unauthorized'` - server rejected with another 4xx. Terminal: the user is
	 *    not authenticated and retrying won't help without new credentials.
	 *  - `'transient'` - 407, 408, 425, 5xx or network error. Fall back to normal
	 *    reconnect backoff so the preflight retries alongside the socket.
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
				const wait = retryAfterMs(resp.headers?.get?.('retry-after'));
				if (resp.status === 429) {
					// Rate-limited, not refused: many clients behind one address can
					// hit the per-IP budget together, and none of them is unauthorized.
					return {
						outcome: 'throttled',
						status: 429,
						reason: resp.statusText || 'too many requests',
						retryAfterMs: wait
					};
				}
				// Something on the way answered 407 (a proxy or captive portal), 408
				// (too slow) or 425 (too early): none of them judged the user.
				if (resp.status >= 400 && resp.status < 500 && ![407, 408, 425].includes(resp.status)) {
					return { outcome: 'unauthorized', status: resp.status, reason: resp.statusText || 'unauthorized' };
				}
				return { outcome: 'transient', status: resp.status, reason: resp.statusText || 'service unavailable', retryAfterMs: wait };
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
		if (typeof target === 'string' && !/[#\x00-\x1f\x7f]/.test(target)) {
			try {
				const { protocol } = new URL(target);
				if (protocol === 'ws:' || protocol === 'wss:') return ['ok', target, ''];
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
					(raw) => finish(normalizeResolveResult(raw)),
					() => fail(UNAVAILABLE_DIAG)
				);
			} catch {
				Promise.resolve().then(() => fail(UNAVAILABLE_DIAG));
			}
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
