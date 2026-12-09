// Lantean Protocol, section 15.1. The length excludes the prefix and kind.
export const MAX_STREAM_MESSAGE_BYTES = 1_048_576;
export const MIN_STREAM_MESSAGE_BYTES = 125;
export const MAX_EXPRESSIBLE_STREAM_MESSAGE_BYTES = 34_359_738_367;
export const MAX_PENDING_STREAM_RECORDS = 65_536;
export const STREAM_ERROR = /** @type {const} */ ({
	NO_ERROR: 0,
	STREAM_LIMIT: 1,
	RECORD_TOO_LARGE: 2,
	PROTOCOL_ERROR: 3,
	SLOW_CONSUMER: 4
});

const MAX_PREFIX_BYTES = 5;
const MAX_CLOSE_REASON_BYTES = 123;
const TEXT = 0;
const BINARY = 1;
const CLOSE = 2;

export class StreamRecordError extends Error {
	/** @param {number} code */
	constructor(code) {
		super('Reliable stream record error');
		this.code = code;
	}
}

/** @param {number} code */
function validCloseCode(code) {
	return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

/** @param {number} kind @param {Uint8Array} payload @param {number} [maxBytes] */
function encodeRecord(kind, payload, maxBytes = MAX_STREAM_MESSAGE_BYTES) {
	let length = payload.byteLength;
	if (length > maxBytes) throw new StreamRecordError(STREAM_ERROR.RECORD_TOO_LARGE);
	const prefix = [];
	do {
		const group = length % 128;
		length = Math.floor(length / 128);
		prefix.push(group + (length > 0 ? 128 : 0));
	} while (length > 0);
	const record = new Uint8Array(prefix.length + 1 + payload.byteLength);
	record.set(prefix);
	record[prefix.length] = kind;
	record.set(payload, prefix.length + 1);
	return record;
}

/** @param {string | ArrayBuffer | ArrayBufferView} message @param {number} [maxBytes] */
export function encodeStreamMessage(message, maxBytes = MAX_STREAM_MESSAGE_BYTES) {
	if (typeof message === 'string') {
		if (message.length > maxBytes) throw new StreamRecordError(STREAM_ERROR.RECORD_TOO_LARGE);
		const payload = new TextEncoder().encode(message);
		return { record: encodeRecord(TEXT, payload, maxBytes), messageBytes: payload.byteLength };
	}
	const payload = ArrayBuffer.isView(message)
		? new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
		: new Uint8Array(message);
	return { record: encodeRecord(BINARY, payload, maxBytes), messageBytes: payload.byteLength };
}

/** @param {number} [code] @param {string} [reason] */
export function encodeStreamClose(code, reason = '') {
	if (code === undefined) return encodeRecord(CLOSE, new Uint8Array(0));
	if (!Number.isInteger(code) || !validCloseCode(code)) throw new RangeError('Invalid reliable stream close code');
	const payload = new Uint8Array(2 + MAX_CLOSE_REASON_BYTES);
	payload[0] = code >> 8;
	payload[1] = code & 255;
	const { written } = new TextEncoder().encodeInto(reason, payload.subarray(2));
	return encodeRecord(CLOSE, payload.subarray(0, 2 + written));
}

/**
 * Decodes complete records across arbitrary read boundaries. Only a validated
 * length and kind can allocate a body; each emitted binary buffer is detached
 * from the input chunks and belongs to that message.
 * @param {(data: string | ArrayBuffer) => void} message
 * @param {(code: number, reason: string) => void} close
 */
export function createStreamRecordReader(message, close) {
	const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	let prefixBytes = 0;
	let length = 0;
	let kind = -1;
	let lengthComplete = false;
	let ended = false;
	/** @type {Uint8Array<ArrayBuffer> | null} */
	let body = null;
	let offset = 0;

	/** @param {Uint8Array<ArrayBuffer>} payload */
	function decodeText(payload) {
		try { return text.decode(payload); }
		catch { throw new StreamRecordError(STREAM_ERROR.PROTOCOL_ERROR); }
	}

	/** @param {Uint8Array<ArrayBuffer>} payload */
	function complete(payload) {
		const recordKind = kind;
		kind = -1;
		prefixBytes = length = offset = 0;
		lengthComplete = false;
		body = null;
		if (recordKind === TEXT) message(decodeText(payload));
		else if (recordKind === BINARY) message(payload.buffer);
		else {
			const code = payload.byteLength === 0 ? 1005 : (payload[0] << 8) | payload[1];
			if (payload.byteLength !== 0 && !validCloseCode(code)) throw new StreamRecordError(STREAM_ERROR.PROTOCOL_ERROR);
			const reason = decodeText(payload.subarray(2));
			ended = true;
			close(code, reason);
		}
	}

	return {
		/** @param {Uint8Array} bytes */
		read(bytes) {
			let index = 0;
			while (index < bytes.byteLength) {
				if (ended) throw new StreamRecordError(STREAM_ERROR.PROTOCOL_ERROR);
				if (!lengthComplete) {
					const byte = bytes[index++];
					const group = byte & 127;
					length += group * 128 ** prefixBytes++;
					if (byte >= 128) {
						if (prefixBytes === MAX_PREFIX_BYTES) throw new StreamRecordError(STREAM_ERROR.PROTOCOL_ERROR);
						continue;
					}
					if (prefixBytes > 1 && group === 0) throw new StreamRecordError(STREAM_ERROR.PROTOCOL_ERROR);
					if (length > MAX_STREAM_MESSAGE_BYTES) throw new StreamRecordError(STREAM_ERROR.RECORD_TOO_LARGE);
					lengthComplete = true;
				}
				if (kind === -1) {
					if (index === bytes.byteLength) return;
					kind = bytes[index++];
					if (kind > CLOSE || (kind === CLOSE && (length === 1 || length > MAX_CLOSE_REASON_BYTES + 2))) {
						throw new StreamRecordError(STREAM_ERROR.PROTOCOL_ERROR);
					}
					body = new Uint8Array(length);
				}
				const count = Math.min(length - offset, bytes.byteLength - index);
				const payload = /** @type {Uint8Array<ArrayBuffer>} */ (body);
				payload.set(bytes.subarray(index, index + count), offset);
				index += count;
				offset += count;
				if (offset === length) complete(payload);
			}
		},
		finish() {
			if (prefixBytes !== 0) throw new StreamRecordError(STREAM_ERROR.PROTOCOL_ERROR);
		}
	};
}
