/**
 * Application-level liveness (PROTOCOL.md section 3.12). The WebSocket
 * transport's own ping/pong never reaches page script, so a browser cannot
 * tell a quiet healthy socket from a half-open one whose peer is gone. A
 * client that advertised `liveness:1` may send a control-prefixed `liveness`
 * probe (optionally carrying additive fields) and the server answers each one
 * with `{"type":"liveness"}`; the server also sends one right after the `hello`
 * that carried the token, which is how the client learns it may probe at all.
 *
 * A `liveness`-typed frame from a connection that never advertised the token,
 * or one that does not start with the section 1.1 control prefix `{"type":`,
 * is application data and reaches the message hook.
 *
 * @module svelte-adapter-uws/src/runtime/handler/liveness
 */

/** The capability token a client advertises in `hello.caps`. */
export const LIVENESS_CAP = 'liveness:1';

/** The liveness frame, identical in both directions. */
export const LIVENESS_FRAME = '{"type":"liveness"}';

/**
 * Whether a control-prefixed text frame that parsed with `type: 'liveness'`
 * is a probe this connection gets answered. Callers already check the section
 * 1.1 `{"type":` prefix, the 8 KiB control-frame ceiling, and `msg.type ===
 * 'liveness'` before invoking this predicate.
 * @param {{ byteLength: number }} _frame the raw text frame
 * @param {Set<string> | undefined} caps the connection's advertised tokens
 * @returns {boolean}
 */
export function isLivenessProbe(_frame, caps) {
	return caps !== undefined && caps.has(LIVENESS_CAP);
}
