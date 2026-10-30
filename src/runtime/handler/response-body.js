import { isArrayBuffer, isUint8Array } from 'node:util/types';

const encoder = new TextEncoder();

/** Convert an application stream chunk to its exact wire bytes. @param {unknown} value */
export function responseChunkBytes(value) {
	if (isUint8Array(value)) return value;
	if (typeof value === 'string') return encoder.encode(value);
	if (isArrayBuffer(value)) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	throw new TypeError('Response body chunks must be strings, ArrayBuffers or ArrayBuffer views');
}

/**
 * Cancel the body of a value a hook returned, when nothing will read it: the
 * client left first, or the Response cannot be answered. Its source (a
 * proxied upstream fetch, a file stream) is released instead of staying open.
 *
 * @param {unknown} value
 */
export function discardResponseBody(value) {
	if (value instanceof Response && value.body !== null && !value.body.locked) value.body.cancel().catch(() => {});
}

/**
 * Read a Response body to its bytes, as `arrayBuffer()` does, but stoppable:
 * while the read runs, `holder.cancelResponse` cancels it, which ends the read
 * with the bytes so far. A caller that cancels on a client abort checks for the
 * abort itself before writing anything.
 *
 * @param {ReadableStream<unknown>} body
 * @param {{ cancelResponse?: (() => void) | null }} holder
 * @returns {Promise<Buffer>}
 */
export async function readResponseBytes(body, holder) {
	const reader = body.getReader();
	const cancel = () => { reader.cancel().catch(() => {}); };
	holder.cancelResponse = cancel;
	/** @type {Uint8Array[]} */
	const chunks = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			const bytes = responseChunkBytes(value);
			chunks.push(bytes);
			total += bytes.byteLength;
		}
	} catch (error) {
		reader.cancel(error).catch(() => {});
		throw error;
	} finally {
		if (holder.cancelResponse === cancel) holder.cancelResponse = null;
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total);
}
