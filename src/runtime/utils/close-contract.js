// The close contract every surface, and every package built on the adapter, reads:
// the leave code, the revocation code and its registered reasons, and the
// rule that decides whether per-user state outlives a close (PROTOCOL.md
// section 3.7, appendix C.7). Published through `svelte-adapter-uws/connection`.
//
// This module imports nothing and keeps nothing a bundler must retain at its
// top level, because the browser client and the connection subpath both
// load it and neither may pull a runtime graph in with it.

/**
 * The close code a client sends when its user leaves for good
 * (`close({ leave: true })` in the bundled client). Every surface reports it
 * to the close hook as `ctx.leave === true`. It is the client's statement, not
 * an authenticated fact: it only ever makes a departure take effect sooner.
 */
export const LEAVE_CLOSE_CODE = 4410;

/**
 * The close code of a refusal for good. With exactly one registered reason
 * token it is a revocation of a connection the server had admitted.
 */
export const REVOCATION_CLOSE_CODE = 4403;

/** The registered revocation tokens, in registry order. The registry is additive. */
export const REVOCATION_REASONS = /* @__PURE__ */ Object.freeze(['session_revoked', 'user_banned', 'tenant_suspended', 'replaced', 'policy']);

/**
 * Whether per-user state that is held across a reconnect (a presence entry, a
 * room seat, an owner role) may be held after this close instead of ending
 * with it.
 *
 * Only a close that a reload, a navigation, a network drop, a server fault or
 * a server restart produces may be held: 1000 normal and page-cache close,
 * 1001 going away, 1005 no code, 1006 no close frame, 1011 a server fault the
 * client reconnects after, 1012 service restart, 1014 bad gateway - and then
 * only when the client did not say it left. The native runtime also holds a
 * 1013 that it issued to recover a resume or relay gap. Every other close ends the state at
 * once: the leave code, a refusal or revocation (1008, 4401, 4403), any other 1013,
 * 4429, any other application code, and a close context that carries no code.
 *
 * @param {{ code?: unknown, leave?: unknown, recovery?: unknown } | null | undefined} close the close hook's context, or any object with its `code` and `leave`
 * @returns {boolean}
 */
export function mayHoldAfterClose(close) {
	if (close === null || typeof close !== 'object' || close.leave === true) return false;
	switch (close.code) {
		case 1000:
		case 1001:
		case 1005:
		case 1006:
		case 1011:
		case 1012:
		case 1014:
			return true;
		case 1013:
			return close.recovery === true;
		default:
			return false;
	}
}
