/**
 * Minimum payload wire-byte floors for permessage-deflate WebSocket compression.
 *
 * Tiny frames (such as small RPC acknowledgements or compact binary diffs) spend
 * deflate CPU for zero or negative wire savings. Enforcing byte floors at the
 * transport boundary keeps tiny frames uncompressed while larger snapshots,
 * heartbeats, and payloads still compress when compression is enabled.
 *
 * @module svelte-adapter-uws/src/runtime/utils/ws-compress
 */

export const MIN_COMPRESS_TEXT_BYTES = 256;
export const MIN_COMPRESS_BINARY_BYTES = 512;

/**
 * Return the byte length of a binary WebSocket payload.
 * @param {any} payload
 * @returns {number}
 */
function binaryByteLength(payload) {
	if (payload == null) return 0;
	if (typeof payload.byteLength === 'number') return payload.byteLength;
	return 0;
}

/**
 * Decide whether a WebSocket frame should enable permessage-deflate.
 *
 * O(1) length checks avoid UTF-8 byte counting outside the narrow
 * `[MIN_COMPRESS_TEXT_BYTES / 3 .. MIN_COMPRESS_TEXT_BYTES - 1]` band where
 * multi-byte characters could push a short UTF-16 string over the floor.
 *
 * @param {boolean} enabled
 * @param {string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer} payload
 * @param {boolean} isBinary
 * @returns {boolean}
 */
export function shouldCompressFrame(enabled, payload, isBinary) {
	if (!enabled) return false;
	if (isBinary || typeof payload !== 'string') {
		return binaryByteLength(payload) >= MIN_COMPRESS_BINARY_BYTES;
	}
	const len = payload.length;
	if (len >= MIN_COMPRESS_TEXT_BYTES) return true;
	if (len * 3 < MIN_COMPRESS_TEXT_BYTES) return false;
	return Buffer.byteLength(payload, 'utf8') >= MIN_COMPRESS_TEXT_BYTES;
}
