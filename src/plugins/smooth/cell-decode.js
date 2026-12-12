import { ByteReader } from '../../runtime/wire.js';
import { readValue } from '../../runtime/wire-value.js';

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

/**
 * Read a cell timestamp (2-byte big-endian `t16` unwrapped against
 * `refEpochMs`, or a full `varint` when `CELL_FLAG_FULL_T` is set).
 * @param {ByteReader} r
 * @param {number} flags
 * @param {number} refEpochMs
 * @returns {number | null}
 */
function readCellStamp(r, flags, refEpochMs) {
	if ((flags & CELL_FLAG_FULL_T) !== 0) {
		const t = r.varint();
		return Number.isSafeInteger(t) && t >= 0 ? t : null;
	}
	const hi = r.u8();
	const lo = r.u8();
	const t = unwrapT16((hi << 8) | lo, refEpochMs);
	return Number.isSafeInteger(t) && t >= 0 ? t : null;
}

/**
 * Read a cell entity identifier (numeric `entityId:varint` or `key:str`).
 * @param {ByteReader} r
 * @param {boolean} isNumeric
 * @param {((entityId: number) => string | null | undefined) | null | undefined} resolveEntityKey
 * @returns {{ key: string, entityId?: number } | null}
 */
function readCellIdentity(r, isNumeric, resolveEntityKey) {
	if (isNumeric) {
		const entityId = r.varint();
		if (!Number.isSafeInteger(entityId)) return null;
		const resolved = typeof resolveEntityKey === 'function' ? resolveEntityKey(entityId) : null;
		return { key: typeof resolved === 'string' ? resolved : String(entityId), entityId };
	}
	return { key: r.str() };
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
		const r = new ByteReader(payload);
		const op = r.u8();
		const decodeBinary = options?.decodeBinary ?? null;
		const resolveEntityKey = options?.resolveEntityKey ?? null;
		const rawRef = options?.refEpochMs;
		const refEpochMs = typeof rawRef === 'number' && Number.isFinite(rawRef) && rawRef >= 0 && Number.isSafeInteger(Math.trunc(rawRef))
			? rawRef
			: Date.now(); // determinism-allow: fallback wall clock when caller omits refEpochMs

		switch (op) {
			case OP_CELL_XY: {
				const flags = r.u8();
				if ((flags & 0xfc) !== 0) return null;
				const t = readCellStamp(r, flags, refEpochMs);
				if (t === null) return null;
				const ident = readCellIdentity(r, (flags & CELL_FLAG_NUMERIC_ID) !== 0, resolveEntityKey);
				if (ident === null) return null;
				const x = r.f32();
				const y = r.f32();
				if (!Number.isFinite(x) || !Number.isFinite(y) || !r.done) return null;
				const outData = ident.entityId !== undefined
					? { key: ident.key, entityId: ident.entityId, data: { x, y } }
					: { key: ident.key, data: { x, y } };
				return { event: 'update', data: outData, t };
			}
			case OP_CELL_VALUE: {
				const flags = r.u8();
				if ((flags & 0xfc) !== 0) return null;
				const t = readCellStamp(r, flags, refEpochMs);
				if (t === null) return null;
				const ident = readCellIdentity(r, (flags & CELL_FLAG_NUMERIC_ID) !== 0, resolveEntityKey);
				if (ident === null) return null;
				const value = readValue(r);
				if (!r.done) return null;
				const outData = ident.entityId !== undefined
					? { key: ident.key, entityId: ident.entityId, data: value }
					: { key: ident.key, data: value };
				return { event: 'update', data: outData, t };
			}
			case OP_CELL_BINARY: {
				if (typeof decodeBinary !== 'function') return null;
				const flags = r.u8();
				if ((flags & 0xfc) !== 0) return null;
				const t = readCellStamp(r, flags, refEpochMs);
				if (t === null) return null;
				const ident = readCellIdentity(r, (flags & CELL_FLAG_NUMERIC_ID) !== 0, resolveEntityKey);
				if (ident === null) return null;
				const len = r.varint();
				if (!Number.isSafeInteger(len) || len === 0 || len > CELL_MAX_BINARY_BYTES || len > r.remaining) return null;
				const raw = r.bytes(len);
				if (!r.done) return null;
				const decoded = decodeBinary(raw);
				const outData = ident.entityId !== undefined
					? { key: ident.key, entityId: ident.entityId, data: decoded }
					: { key: ident.key, data: decoded };
				return { event: 'update', data: outData, t };
			}
			case OP_CELL_STATE: {
				const flags = r.u8();
				if ((flags & 0xfc) !== 0) return null;
				const t = readCellStamp(r, flags, refEpochMs);
				if (t === null) return null;
				const ident = readCellIdentity(r, (flags & CELL_FLAG_NUMERIC_ID) !== 0, resolveEntityKey);
				if (ident === null) return null;
				const json = r.str();
				if (!r.done) return null;
				const value = JSON.parse(json);
				const outData = ident.entityId !== undefined
					? { key: ident.key, entityId: ident.entityId, data: value }
					: { key: ident.key, data: value };
				return { event: 'update', data: outData, t };
			}
			case OP_CELL_REMOVE: {
				const flags = r.u8();
				if ((flags & 0xfe) !== 0) return null;
				const ident = readCellIdentity(r, (flags & CELL_FLAG_NUMERIC_ID) !== 0, resolveEntityKey);
				if (ident === null || !r.done) return null;
				const outData = ident.entityId !== undefined
					? { key: ident.key, entityId: ident.entityId }
					: { key: ident.key };
				return { event: 'remove', data: outData };
			}
			case OP_CELL_BATCH: {
				const flags = r.u8();
				if ((flags & 0xfd) !== 0) return null;
				const t = readCellStamp(r, flags, refEpochMs);
				if (t === null) return null;
				const count = r.varint();
				// Minimum per-entry bytes: 1-byte entryKind + 1-byte key/id.
				if (!Number.isSafeInteger(count) || count === 0 || count > CELL_BATCH_MAX || count > r.remaining / 2) return null;
				const entries = new Array(count);
				for (let i = 0; i < count; i++) {
					const entryKind = r.u8();
					if ((entryKind & 0x78) !== 0) return null;
					const isNumeric = (entryKind & CELL_ENTRY_NUMERIC_ID) !== 0;
					const kind = entryKind & 0x07;
					const ident = readCellIdentity(r, isNumeric, resolveEntityKey);
					if (ident === null) return null;
					if (kind === CELL_ENTRY_XY) {
						const x = r.f32();
						const y = r.f32();
						if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
						entries[i] = ident.entityId !== undefined
							? { event: 'update', key: ident.key, entityId: ident.entityId, data: { x, y } }
							: { event: 'update', key: ident.key, data: { x, y } };
					} else if (kind === CELL_ENTRY_VALUE) {
						const value = readValue(r);
						entries[i] = ident.entityId !== undefined
							? { event: 'update', key: ident.key, entityId: ident.entityId, data: value }
							: { event: 'update', key: ident.key, data: value };
					} else if (kind === CELL_ENTRY_BINARY) {
						if (typeof decodeBinary !== 'function') return null;
						const len = r.varint();
						if (!Number.isSafeInteger(len) || len === 0 || len > CELL_MAX_BINARY_BYTES || len > r.remaining) return null;
						const raw = r.bytes(len);
						const decoded = decodeBinary(raw);
						entries[i] = ident.entityId !== undefined
							? { event: 'update', key: ident.key, entityId: ident.entityId, data: decoded }
							: { event: 'update', key: ident.key, data: decoded };
					} else if (kind === CELL_ENTRY_REMOVE) {
						entries[i] = ident.entityId !== undefined
							? { event: 'remove', key: ident.key, entityId: ident.entityId }
							: { event: 'remove', key: ident.key };
					} else if (kind === CELL_ENTRY_JSON) {
						const value = JSON.parse(r.str());
						entries[i] = ident.entityId !== undefined
							? { event: 'update', key: ident.key, entityId: ident.entityId, data: value }
							: { event: 'update', key: ident.key, data: value };
					} else {
						return null;
					}
				}
				if (!r.done) return null;
				return { event: 'cell-batch', data: { entries }, t };
			}
			default:
				return null;
		}
	} catch {
		return null;
	}
}
