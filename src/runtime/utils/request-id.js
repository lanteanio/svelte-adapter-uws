/**
 * The string key the request id used to cross `res.upgrade()` on. Nothing is
 * stamped on it any more. The id lives on
 * `userData[WS_PLATFORM].requestId` from `open` on - and it stays exported so
 * an import of it still resolves.
 */
export const WS_REQUEST_ID_KEY = '__adapter_uws_request_id__';

/**
 * Legacy keys accepted by `open` when the synchronous upgrade handoff is
 * absent. New upgrades pass these values outside the user data object.
 */
export const CARRY_REQUEST_ID = Symbol('adapter-uws.carry.request-id');
export const CARRY_TRACE_CONTEXT = Symbol('adapter-uws.carry.trace-context');

/**
 * Sanitize a possibly-present `X-Request-ID` header value into a value
 * safe to expose as `platform.requestId`. Returns `null` if the input is
 * absent, empty, longer than 128 chars, or contains anything outside the
 * printable ASCII range (0x21-0x7e). Callers fall back to `randomUUID()`
 * on `null`.
 *
 * The whitelist matters: `requestId` flows into structured logs and error
 * messages, where a smuggled control char (CR/LF, ANSI escape, NUL) can
 * fragment a log line or inject formatting. A single printable token is
 * the universal contract across logging libraries and tracing backends.
 *
 * @param {string | undefined | null} value
 * @returns {string | null}
 */
export function resolveRequestId(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > 128) return null;
	for (let i = 0; i < trimmed.length; i++) {
		const c = trimmed.charCodeAt(i);
		if (c < 0x21 || c > 0x7e) return null;
	}
	return trimmed;
}
