import { ByteReader } from '../../runtime/wire.js';

/**
 * Negotiated capability for the stateless cell-snapshot wire. A client advertises
 * it when the smooth client module is loaded (the same load that advertises the
 * smooth wire); the server fans a cell topic out in binary only to connections
 * carrying it, and JSON to everyone else.
 */
export const CELL_CAPABILITY = 'cellsnap.protocol:1';

/**
 * Wire topic prefix for cell-snapshot topics. Distinct from `__smooth:` because
 * client codec registration is prefix-keyed: cell frames must decode with THIS
 * stateless codec, not the stateful smooth codec, so they cannot share the smooth
 * prefix. A cell topic is `__smoothcell:<name>#<cx>,<cy>`.
 */
export const CELL_TOPIC_PREFIX = '__smoothcell:';

/** 1-byte in-frame schema version for the cell-snapshot wire. */
export const CELL_SCHEMA_VERSION = 1;

export const OP_STATE = 1;
export const OP_XY = 2;
export const OP_REMOVE = 3;

/**
 * Decode a cell-snapshot codec payload back into the `{ event, data }` shape the
 * JSON path would have dispatched - identical to the smooth codec's output shape
 * so the client channel ingests cell frames through the same path. Update frames
 * carry their absolute server stamp as `t`. Returns null on an unknown opcode /
 * schema version or a truncated frame (the frame is then dropped).
 *
 * Stateless: no per-connection decode dictionary.
 *
 * @param {Uint8Array} payload - codec bytes (frame header already stripped)
 * @param {number} [schemaVersion] - the frame's 1-byte schema version
 * @returns {{ event: string, data: any, t?: number } | null}
 */
export function decodeCell(payload, schemaVersion = CELL_SCHEMA_VERSION) {
	if (schemaVersion !== CELL_SCHEMA_VERSION) return null;
	try {
		const r = new ByteReader(payload);
		const op = r.u8();
		switch (op) {
			case OP_STATE: {
				const t = r.varint();
				const key = r.str();
				const data = JSON.parse(r.str());
				return { event: 'update', data: { key, data }, t };
			}
			case OP_XY: {
				const t = r.varint();
				const key = r.str();
				const x = r.f32();
				const y = r.f32();
				return { event: 'update', data: { key, data: { x, y } }, t };
			}
			case OP_REMOVE: {
				const key = r.str();
				return { event: 'remove', data: { key } };
			}
			default:
				return null;
		}
	} catch {
		return null;
	}
}
