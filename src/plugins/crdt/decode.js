/** Negotiated capability for the CRDT binary wire. Bumped only for an incompatible schema. */
export const CRDT_CAPABILITY = 'crdt.protocol:1';

/**
 * The connection reads a sync answer in the Yjs v2 update format. Frames and
 * uploads stay v1, where a single edit is shorter.
 */
export const CRDT_SYNC_V2_CAPABILITY = 'crdt.protocol:2';

/**
 * The reserved topic-name prefix CRDT frames ride on. One definition for both
 * sides: the client registers its sink codec on it, the server publishes its
 * document topics under it (reserved-prefix topics never ride the client's
 * own subscribe frames; membership is server-side `platform.subscribe`).
 */
export const CRDT_TOPIC_PREFIX = '__crdt:';

/** 1-byte in-frame schema version for the CRDT wire. */
export const CRDT_SCHEMA_VERSION = 1;

/** Ingress kind for the client->server CRDT binary update wire (`0x03` ingress). */
export const CRDT_INGRESS_KIND = 'crdt.update:1';

/** 1-byte in-frame schema version for the CRDT binary ingress wire. */
export const CRDT_INGRESS_SCHEMA_VERSION = 1;

export const OP_UPDATE = 1;
export const OP_SNAPSHOT = 2;
export const OP_SYNC_REQUEST = 3;

const BYTE_TO_OP = { [OP_UPDATE]: 'update', [OP_SNAPSHOT]: 'snapshot', [OP_SYNC_REQUEST]: 'sync-request' };

/**
 * Normalize opaque CRDT bytes: a Uint8Array (native) or the JSON `number[]`
 * form. Returns null for anything else so a malformed payload drops instead
 * of corrupting the replica.
 * @param {any} bytes
 * @returns {Uint8Array | null}
 */
export function toBytes(bytes) {
	if (bytes instanceof Uint8Array) return bytes;
	if (!Array.isArray(bytes)) return null;
	const out = new Uint8Array(bytes.length);
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return null;
		out[i] = b;
	}
	return out;
}

/**
 * Decode a CRDT codec payload back into the `{ event, data }` shape the JSON
 * path would have dispatched. The decoded `data` is `{ op, bytes }` with `bytes`
 * a zero-copy view of the rest of the payload. Returns null on an unknown
 * opcode, an unknown schema version, or a truncated / empty frame (the frame is
 * then dropped; a CRDT reconciles on the next update / snapshot / sync).
 *
 * @param {Uint8Array} payload - codec bytes (frame header already stripped)
 * @param {any} [state] - unused; the CRDT wire is stateless at the codec layer
 *   (the document replica that consumes the bytes holds the state). Accepted for
 *   the codec-contract signature `decode(payload, state, schemaVersion, seq)`.
 * @param {number} [schemaVersion] - the frame's 1-byte schema version.
 * @returns {{ event: string, data: { op: string, bytes: Uint8Array } } | null}
 */
export function decodeCrdt(payload, state, schemaVersion = CRDT_SCHEMA_VERSION) {
	if (schemaVersion !== CRDT_SCHEMA_VERSION) {
		return null; // unknown schema: drop rather than mis-decode
	}
	try {
		const op = BYTE_TO_OP[payload[0]];
		if (op === undefined) return null;
		// The rest of the payload is the opaque update blob, handed back verbatim.
		const bytes = payload.subarray(1);
		return { event: 'crdt', data: { op, bytes } };
	} catch {
		return null;
	}
}

/**
 * Encode one client->server CRDT update ingress payload:
 * `[mountId:varint][raw update bytes...]` in a single exact-size Uint8Array
 * allocation (zero `Array.from` when `update` is already a Uint8Array).
 * Returns null for an empty update, a non-byte array, or an out-of-range
 * `mountId` (`0..0xffffffff`), so the caller falls back to JSON.
 *
 * @param {Uint8Array | number[]} update
 * @param {number} [mountId=0]
 * @returns {Uint8Array | null}
 */
export function encodeCrdtIngressUpdate(update, mountId = 0) {
	if (!Number.isInteger(mountId) || mountId < 0 || mountId > 0xffffffff) return null;
	const isTyped = update instanceof Uint8Array;
	if (!isTyped && !Array.isArray(update)) return null;
	const len = update.length;
	if (len === 0) return null;
	const vlen = mountId < 0x80 ? 1
		: mountId < 0x4000 ? 2
			: mountId < 0x200000 ? 3
				: mountId < 0x10000000 ? 4
					: 5;
	const out = new Uint8Array(vlen + len);
	let m = mountId;
	let pos = 0;
	while (m > 0x7f) {
		out[pos++] = (m & 0x7f) | 0x80;
		m = Math.floor(m / 128);
	}
	out[pos++] = m & 0x7f;
	if (isTyped) {
		out.set(update, pos);
		return out;
	}
	for (let i = 0; i < len; i++) {
		const b = update[i];
		if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return null;
		out[pos + i] = b;
	}
	return out;
}

/**
 * Decode a client->server CRDT update ingress payload back into
 * `{ mountId, bytes }` where `bytes` is a zero-copy subarray of `payload`.
 * Returns null on an unknown schema version, a malformed/out-of-range
 * `mountId`, or an empty update tail.
 * Copy `bytes` before retaining them beyond the synchronous ingress route.
 *
 * @param {Uint8Array} payload
 * @param {number} [schemaVersion]
 * @returns {{ mountId: number, bytes: Uint8Array } | null}
 */
export function decodeCrdtIngressUpdate(payload, schemaVersion = CRDT_INGRESS_SCHEMA_VERSION) {
	if (schemaVersion !== CRDT_INGRESS_SCHEMA_VERSION) return null;
	if (!(payload instanceof Uint8Array) || payload.length < 2) return null;
	// Canonical unsigned LEB128 varint for a 32-bit mountId (0..0xffffffff):
	// at most 5 bytes (4*7 = 28 payload bits + 4 bits <= 0x0f in byte 4).
	let mountId = payload[0];
	let pos = 1;
	if (mountId >= 0x80) {
		mountId &= 0x7f;
		let mul = 128;
		let done = false;
		for (let i = 1; i < 5; i++) {
			if (pos >= payload.length) return null;
			const b = payload[pos++];
			if ((b & 0x80) === 0) {
				if (b === 0 || (i === 4 && b > 0x0f)) return null;
				mountId += b * mul;
				done = true;
				break;
			}
			if (i === 4) return null;
			mountId += (b & 0x7f) * mul;
			mul *= 128;
		}
		if (!done) return null;
	}
	const bytes = payload.subarray(pos);
	if (bytes.length === 0) return null;
	return { mountId, bytes };
}

/**
 * A state vector does not cover deletions. A sync request names them with one
 * more entry, whose client id is this 52-bit hash above 2^52 and whose clock is
 * 0. A server with the same deletions and no edit to send answers with no
 * bytes. For any other server the entry says that the replica has no edit of
 * that client, and the channel adds it only while that is true. So it stays
 * right for a writer who takes such an id.
 * Two sets of deletions with the same hash would only delay a lost deletion
 * until the next.
 * @param {Uint8Array} update what a replica has beyond its own state vector
 */
export function deletionsId(update) {
	let a = 0x811c9dc5, b = 0x9e3779b9;
	for (let i = 0; i < update.length; i++) {
		a = Math.imul(a ^ update[i], 0x01000193);
		b = Math.imul(b ^ update[i], 0x5bd1e995);
	}
	return 2 ** 52 + (a >>> 0) * 2 ** 20 + (b >>> 12);
}
