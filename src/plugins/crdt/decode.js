/** Negotiated capability for the CRDT binary wire. Bumped only for an incompatible schema. */
export const CRDT_CAPABILITY = 'crdt.protocol:1';

/**
 * The reserved topic-name prefix CRDT frames ride on. One definition for both
 * sides: the client registers its sink codec on it, the server publishes its
 * document topics under it (reserved-prefix topics never ride the client's
 * own subscribe frames; membership is server-side `platform.subscribe`).
 */
export const CRDT_TOPIC_PREFIX = '__crdt:';

/** 1-byte in-frame schema version for the CRDT wire. */
export const CRDT_SCHEMA_VERSION = 1;

export const OP_UPDATE = 1;
export const OP_SNAPSHOT = 2;
export const OP_SYNC_REQUEST = 3;

const BYTE_TO_OP = { [OP_UPDATE]: 'update', [OP_SNAPSHOT]: 'snapshot', [OP_SYNC_REQUEST]: 'sync-request' };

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
