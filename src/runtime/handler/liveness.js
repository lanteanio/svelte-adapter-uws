/**
 * Application-level liveness (PROTOCOL.md section 3.12). The WebSocket
 * transport's own ping/pong never reaches page script, so a browser cannot
 * tell a quiet healthy socket from a half-open one whose peer is gone. A
 * client that advertised `liveness:1` may send `{"type":"liveness"}` and the
 * server answers each one with the same frame; the server also sends one
 * right after the `hello` that carried the token, which is how the client
 * learns it may probe at all.
 *
 * Only that exact frame is a probe. Any other frame whose type is
 * `liveness` - one with more fields, or from a connection that never
 * advertised the token - is application data and reaches the message hook.
 *
 * @module svelte-adapter-uws/src/runtime/handler/liveness
 */

/** The capability token a client advertises in `hello.caps`. */
export const LIVENESS_CAP = 'liveness:1';

/** The liveness frame, identical in both directions. */
export const LIVENESS_FRAME = '{"type":"liveness"}';

const LIVENESS_BYTES = LIVENESS_FRAME.length;

/**
 * Whether a text frame that parsed with `type: 'liveness'` is a probe this
 * connection gets answered. The caller tests the type first, so no other
 * frame pays for the capability lookup. Given that type, a frame of exactly
 * the probe's length IS the probe: any whitespace, escape or further field
 * makes it longer.
 * @param {{ byteLength: number }} frame the raw text frame
 * @param {Set<string> | undefined} caps the connection's advertised tokens
 * @returns {boolean}
 */
export function isLivenessProbe(frame, caps) {
	return frame.byteLength === LIVENESS_BYTES && caps !== undefined && caps.has(LIVENESS_CAP);
}
