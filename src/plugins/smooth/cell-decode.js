import { StateReader } from './state-reader.js';
import { readCellValue } from '../../runtime/wire-value.js';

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

export const OP_CELL_STATE = 1;
export const OP_CELL_XY = 2;
export const OP_CELL_REMOVE = 3;
export const OP_CELL_BATCH = 4;
export const OP_CELL_BINARY = 5;
export const OP_CELL_VALUE = 6;

/** Defensive ceiling on entries in a single `OP_CELL_BATCH` frame. */
export const CELL_BATCH_MAX = 65536;

/** Maximum byte length for a raw binary cell state payload (`1 MiB`). */
export const CELL_MAX_BINARY_BYTES = 1_048_576;

/** Single-entity cell flags bit 0: identifier is a numeric `entityId:varint` instead of `key:str`. */
export const CELL_FLAG_NUMERIC_ID = 0x01;

/** Timed cell flags bit 1: timestamp is a full `varint` instead of a 2-byte wrapping `t16`. */
export const CELL_FLAG_FULL_T = 0x02;

/** `OP_CELL_BATCH` entry kind: `{ x: f32, y: f32 }`. */
export const CELL_ENTRY_XY = 0;

/** `OP_CELL_BATCH` entry kind: compact `wire-value` state (zero JSON). */
export const CELL_ENTRY_VALUE = 1;

/** `OP_CELL_BATCH` entry kind: raw binary state `[len:varint][raw bytes]`. */
export const CELL_ENTRY_BINARY = 2;

/** `OP_CELL_BATCH` entry kind: entity removal (no state bytes). */
export const CELL_ENTRY_REMOVE = 3;

/** `OP_CELL_BATCH` entry kind: JSON string fallback. */
export const CELL_ENTRY_JSON = 4;

/** `OP_CELL_BATCH` entry kind bit 7: identifier is `entityId:varint` instead of `key:str`. */
export const CELL_ENTRY_NUMERIC_ID = 0x80;

/**
 * Unwrap a 16-bit relative millisecond timestamp (`0..65535`) against a
 * reference epoch-ms timestamp (`refEpochMs`), returning the exact absolute
 * epoch-ms timestamp for any value within `[-32768, +32767]` ms of `refEpochMs`.
 *
 * Uses pure modulo arithmetic (no 32-bit bitwise truncation) so 13-digit Unix
 * epoch timestamps stay exact across `65535 -> 0` and `0 -> 65535` wraparounds.
 *
 * @param {number} t16
 * @param {number} refEpochMs
 * @returns {number}
 */
export function unwrapT16(t16, refEpochMs) {
	if (typeof t16 !== 'number' || !Number.isInteger(t16) || t16 < 0 || t16 > 65535) {
		throw new RangeError('cell-decode: t16 must be an integer in 0..65535');
	}
	if (typeof refEpochMs !== 'number' || !Number.isFinite(refEpochMs) || refEpochMs < 0) {
		throw new RangeError('cell-decode: refEpochMs must be a finite non-negative number');
	}
	const ref = Math.trunc(refEpochMs);
	if (!Number.isSafeInteger(ref)) {
		throw new RangeError('cell-decode: refEpochMs must be a safe integer');
	}
	const refMod = ((ref % 65536) + 65536) % 65536;
	let diff = t16 - refMod;
	if (diff > 32767) diff -= 65536;
	else if (diff < -32768) diff += 65536;
	const out = ref + diff;
	if (!Number.isSafeInteger(out) || out < 0) {
		throw new RangeError('cell-decode: unwrapped timestamp out of range');
	}
	return out;
}

/** The entry kind that holds the same state as each single-entity opcode. */
const KIND_OF_OP = [-1, CELL_ENTRY_JSON, CELL_ENTRY_XY, CELL_ENTRY_REMOVE, -1, CELL_ENTRY_BINARY, CELL_ENTRY_VALUE];

/**
 * Read an entity and the state or removal that follows it into `row`.
 * Returns null for a payload the caller must drop.
 * @param {StateReader} r
 * @param {any} row
 * @param {number} kind
 * @param {boolean} isNumeric
 * @param {boolean} last nothing may follow this entry
 * @param {{
 *   decodeBinary?: ((bytes: Uint8Array) => any) | null,
 *   resolveEntityKey?: ((entityId: number) => string | null | undefined) | null
 * } | undefined} options
 */
function readEntry(r, row, kind, isNumeric, last, options) {
	if (isNumeric) {
		const entityId = r.varint();
		const resolved = options?.resolveEntityKey?.(entityId);
		row.key = typeof resolved === 'string' ? resolved : String(entityId);
		row.entityId = entityId;
	} else row.key = r.str();
	if (kind === CELL_ENTRY_XY) {
		const x = r.f32();
		const y = r.f32();
		if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
		row.data = { x, y };
	} else if (kind === CELL_ENTRY_VALUE) {
		row.data = readCellValue(r);
	} else if (kind === CELL_ENTRY_JSON) {
		row.data = JSON.parse(r.str());
	} else if (kind === CELL_ENTRY_BINARY) {
		const decodeBinary = options?.decodeBinary;
		if (typeof decodeBinary !== 'function') return null;
		const len = r.varint();
		// The application decodes only bytes of a frame that is whole.
		if (len === 0 || len > CELL_MAX_BINARY_BYTES || (last && len !== r.remaining)) return null;
		row.data = decodeBinary(r.bytes(len));
	} else if (kind !== CELL_ENTRY_REMOVE) return null;
	return row;
}

/**
 * Decode a cell-snapshot codec payload back into the `{ event, data }` shape the
 * JSON path would have dispatched - identical to the smooth codec's output shape
 * so the client channel ingests cell frames through the same path. Update frames
 * carry their absolute server stamp as `t`. Returns null on an unknown opcode /
 * schema version or a truncated / malformed frame (the frame is then dropped).
 *
 * Stateless: no per-connection decode dictionary.
 *
 * @param {Uint8Array} payload - codec bytes (frame header already stripped)
 * @param {number} [schemaVersion] - the frame's 1-byte schema version
 * @param {{
 *   decodeBinary?: ((bytes: Uint8Array) => any) | null,
 *   refEpochMs?: number,
 *   resolveEntityKey?: ((entityId: number) => string | null | undefined) | null
 * }} [options]
 * @returns {{ event: string, data: any, t?: number } | null}
 */
export function decodeCell(payload, schemaVersion = CELL_SCHEMA_VERSION, options) {
	if (schemaVersion !== CELL_SCHEMA_VERSION) return null;
	try {
		const r = new StateReader(payload);
		const op = r.u8();
		const flags = r.u8();
		const batch = op === OP_CELL_BATCH;
		const remove = op === OP_CELL_REMOVE;
		// A batch marks ids per entry and a removal has no timestamp.
		if (flags & ~(batch ? CELL_FLAG_FULL_T : remove ? CELL_FLAG_NUMERIC_ID : CELL_FLAG_FULL_T | CELL_FLAG_NUMERIC_ID)) return null;
		let t;
		if (flags & CELL_FLAG_FULL_T) t = r.varint();
		else if (!remove) {
			// Short stamps throw without a valid reference.
			const high = r.u8();
			t = unwrapT16((high << 8) | r.u8(), options?.refEpochMs);
		}
		let out;
		if (batch) {
			const count = r.varint();
			// Minimum per-entry bytes: 1-byte entryKind + 1-byte key/id.
			if (count === 0 || count > CELL_BATCH_MAX || count * 2 > r.remaining) return null;
			const entries = [];
			for (let i = 0; i < count; i++) {
				const kind = r.u8();
				const row = { event: (kind & 0x7f) === CELL_ENTRY_REMOVE ? 'remove' : 'update' };
				if (readEntry(r, row, kind & 0x7f, kind > 0x7f, i === count - 1, options) === null) return null;
				entries.push(row);
			}
			out = { event: 'cell-batch', data: { entries }, t };
		} else {
			const data = readEntry(r, {}, KIND_OF_OP[op] ?? -1, (flags & CELL_FLAG_NUMERIC_ID) !== 0, true, options);
			if (data === null) return null;
			out = remove ? { event: 'remove', data } : { event: 'update', data, t };
		}
		return r.done ? out : null;
	} catch {
		return null;
	}
}
