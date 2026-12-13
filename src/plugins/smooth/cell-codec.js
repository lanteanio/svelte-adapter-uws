/**
 * Stateless binary wire codec for spatial cell-snapshot topics.
 *
 * The smooth wire codec (./codec.js) is per-connection stateful (a short-id key
 * dictionary + delta-coded stamps), so it cannot fan out natively - each capable
 * connection is encoded against its own dictionary. For a high-population spatial
 * topic, area-of-interest is expressed as SUBSCRIPTION to grid-cell topics rather
 * than per-client server-side filtering; each cell's snapshot is then identical to
 * all its subscribers, so it can ride the native cohort fan-out (one encode, C++
 * TopicTree does the sends) instead of a per-connection walk.
 *
 * This codec is that identical-to-all form: STATELESS (no per-connection
 * dictionary), so every subscriber's `0x03` frame is byte-identical and eligible
 * for the `shared: true` cohort path. Each frame carries string keys or numeric
 * entity ids and a full timestamp or its low 16 bits. Compact timestamps
 * need a reference clock within 32768 ms of the server stamp. A batch
 * carries a single timestamp and any mix of XY, structured values, raw
 * bytes and removals. Each frame can be decoded without previous frames.
 *
 * There is no ACK op: an acknowledgement is a per-owner single-target frame and
 * stays on the stateful self channel (./codec.js); a cell broadcast carries only
 * the interpolated remote states everyone in the cell shares. `t` is the server
 * tick stamp the caller supplies in the frame data (the codec holds no clock), the
 * same value client-side interpolation reconstructs its time axis from.
 *
 * Pure: no clocks, no timers, no runtime state - bundles for the browser unchanged
 * and decodes with no per-connection dictionary.
 *
 * @module svelte-adapter-uws/plugins/smooth/cell-codec
 */

import { readXY } from './coordinates.js';
import { ByteWriter } from '../../runtime/wire.js';
import { writeStateValue, stringifyState, stateNeedsJSON } from '../../runtime/wire-value.js';
import { readPluginOptions, assertBooleanOption } from '../_shared/options.js';
import {
	CELL_CAPABILITY,

	CELL_SCHEMA_VERSION,

	OP_STATE,
	OP_XY,
	OP_REMOVE,
	OP_CELL_STATE,
	OP_CELL_XY,
	OP_CELL_REMOVE,
	OP_CELL_BATCH,
	OP_CELL_BINARY,
	OP_CELL_VALUE,
	CELL_BATCH_MAX,
	CELL_MAX_BINARY_BYTES,
	CELL_FLAG_NUMERIC_ID,
	CELL_FLAG_FULL_T,
	CELL_ENTRY_XY,
	CELL_ENTRY_VALUE,
	CELL_ENTRY_BINARY,
	CELL_ENTRY_REMOVE,
	CELL_ENTRY_JSON,
	CELL_ENTRY_NUMERIC_ID
} from './cell-decode.js';

export {
	CELL_CAPABILITY,

	CELL_TOPIC_PREFIX,
	CELL_SCHEMA_VERSION,

	OP_STATE,
	OP_XY,
	OP_REMOVE,
	OP_CELL_STATE,
	OP_CELL_XY,
	OP_CELL_REMOVE,
	OP_CELL_BATCH,
	OP_CELL_BINARY,
	OP_CELL_VALUE,
	CELL_BATCH_MAX,
	CELL_MAX_BINARY_BYTES,
	CELL_FLAG_NUMERIC_ID,
	CELL_FLAG_FULL_T,
	CELL_ENTRY_XY,
	CELL_ENTRY_VALUE,
	CELL_ENTRY_BINARY,
	CELL_ENTRY_REMOVE,
	CELL_ENTRY_JSON,
	CELL_ENTRY_NUMERIC_ID,
	unwrapT16,
	decodeCell
} from './cell-decode.js';

const WIRE_OPTION_KEYS = /* @__PURE__ */ new Set(['binary', 'encodeBinary', 'sharedPrefix', 'fullTimestamp']);

/**
 * Create a stateless room-wide registry mapping string entity keys to monotonic
 * non-negative integer ids (and back) for `cellsnap.protocol:1` numeric
 * `entityId` encoding. Released ids are not immediately reused so an in-flight
 * cell frame for a departed entity can never alias a newly spawned entity.
 */
export function createEntityIdRegistry() {
	/** @type {Record<string, number>} */
	const keyToId = Object.create(null);
	/** @type {Map<number, string>} */
	const idToKey = new Map();
	let nextId = 0;
	return {
		/**
		 * Return the numeric id for `key`, assigning the next monotonic id if absent.
		 * @param {string} key
		 * @returns {number}
		 */
		getOrAssign(key) {
			if (typeof key !== 'string') throw new TypeError('smooth cells: entity key must be a string');
			const existing = keyToId[key];
			if (existing !== undefined) return existing;
			const id = nextId++;
			keyToId[key] = id;
			Map.prototype.set.call(idToKey, id, key);
			return id;
		},
		/**
		 * Look up the numeric id for `key`, or `undefined` if not registered.
		 * @param {string} key
		 * @returns {number | undefined}
		 */
		getId(key) {
			return typeof key === 'string' ? keyToId[key] : undefined;
		},
		/**
		 * Look up the string key for a numeric `id`, or `undefined` if absent/released.
		 * @param {number} id
		 * @returns {string | undefined}
		 */
		getKey(id) {
			if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) return undefined;
			return idToKey.get(id);
		},
		/**
		 * Release `key` from the registry. Returns `true` when it existed.
		 * @param {string} key
		 * @returns {boolean}
		 */
		release(key) {
			if (typeof key !== 'string') return false;
			const id = keyToId[key];
			if (id === undefined) return false;
			delete keyToId[key];
			idToKey.delete(id);
			return true;
		},
		/** Reset all assignments and the monotonic counter. */
		clear() {
			for (const k in keyToId) delete keyToId[k];
			idToKey.clear();
			nextId = 0;
		},
		/** Number of currently active entity id bindings. */
		get size() {
			return idToKey.size;
		}
	};
}

/**
 * Resolve an entity identifier from `entry` for cell frames: prefers a valid
 * non-negative safe integer `entityId` (or numeric `key`), falling back to a
 * string `key`. Returns `null` when neither is valid.
 * @param {any} entry
 * @returns {{ numeric: boolean, id: number, key: string } | null}
 */
function resolveCellIdentity(entry) {
	if (typeof entry === 'number') {
		if (Number.isSafeInteger(entry) && entry >= 0) return { numeric: true, id: entry, key: '' };
		return null;
	}
	if (typeof entry === 'string') {
		return { numeric: false, id: 0, key: entry };
	}
	if (!entry || typeof entry !== 'object') return null;
	const id = entry.entityId;
	if (Number.isSafeInteger(id) && id >= 0) return { numeric: true, id, key: '' };
	const key = entry.key;
	if (Number.isSafeInteger(key) && key >= 0) return { numeric: true, id: key, key: '' };
	if (typeof key === 'string') return { numeric: false, id: 0, key };
	return null;
}

/**
 * Write a cell timestamp: 2-byte big-endian `t16` by default (pure modulo so
 * 13-digit epoch timestamps stay exact), or full `varint` when `fullT` is true.
 * @param {ByteWriter} w
 * @param {number} t
 * @param {boolean} fullT
 */
function writeCellStamp(w, t, fullT) {
	if (fullT) {
		w.varint(t);
		return;
	}
	const t16 = ((Math.trunc(t) % 65536) + 65536) % 65536;
	w.u8((t16 >>> 8) & 0xff);
	w.u8(t16 & 0xff);
}

/**
 * Write a cell entity identifier (numeric `varint` or length-prefixed string).
 * @param {ByteWriter} w
 * @param {{ numeric: boolean, id: number, key: string }} ident
 */
function writeCellIdentity(w, ident) {
	if (ident.numeric) w.varint(ident.id);
	else {
		if (!ident.key.isWellFormed()) throw new TypeError('smooth: cell key requires JSON');
		w.str(ident.key);
	}
}

// Field and entity names often fit a single length byte. Write short ASCII
// names directly, using the ordinary UTF-8 writer for every other string.
class CellWriter extends ByteWriter {
	str(s) {
		if (s.length > 127) return super.str(s);
		const start = this.len;
		this._ensure(1 + s.length);
		for (let i = 0; i < s.length; i++) {
			const code = s.charCodeAt(i);
			if (code > 127) return super.str(s);
			this._buf[start + 1 + i] = code;
		}
		this._buf[start] = s.length;
		this.len += 1 + s.length;
	}
}

let spareWriter;

// A nested serializer may require JSON after compact encoding has read
// other fields. Capture them once, in wire order, without building a
// second object or enumerating its keys on the compact path.
/** @param {any} state */
function captureCellState(state) {
	if (state === null || typeof state !== 'object' || Array.isArray(state) || ArrayBuffer.isView(state) || stateNeedsJSON(state)) return undefined;
	const keys = Object.keys(state);
	const values = new Array(keys.length);
	for (let i = 0; i < keys.length; i++) values[i] = state[keys[i]];
	return { keys, values };
}

/** @param {any} state @param {ReturnType<typeof captureCellState>} captured @param {import('../../runtime/wire-value.js').StateReads} reads */
function cellJSON(state, captured, reads) {
	if (!captured) return stringifyState('data', state, reads);
	const fields = Object.create(null);
	const { keys, values } = captured;
	for (let i = 0; i < keys.length; i++) fields[keys[i]] = values[i];
	return stringifyState('data', fields, reads);
}

/**
 * Encode one cell frame (`cellsnap.protocol:1`).
 *
 * @param {string} event
 * @param {any} data
 * @param {{ encodeBinary?: ((state: any) => Uint8Array | null) | null, fullTimestamp?: boolean } | undefined} options
 * @param {CellWriter} w
 * @returns {Uint8Array | null}
 */
function encodeCellInternal(event, data, options, w) {
	const encodeBinary = options?.encodeBinary ?? null;
	// Standalone frames may be recorded or use a room clock. Only the
	// live codec opts into wrapping timestamps by default.
	const defaultFullT = options?.fullTimestamp !== false;
	switch (event) {
		case 'update': {
			const ident = resolveCellIdentity(data);
			if (ident === null) return null;
			const time = data.t;
			if (!Number.isFinite(time) || time < 0) return null;
			const t = Math.floor(time);
			if (!Number.isSafeInteger(t)) return null;
			// A short absolute varint costs at most two bytes and needs no clock anchor.
			const fullT = t < 0x4000 || data.fullT === true || defaultFullT;
			const flags = (ident.numeric ? CELL_FLAG_NUMERIC_ID : 0) | (fullT ? CELL_FLAG_FULL_T : 0);
			let s = data.data;
			if (s === undefined) return null;
			if (typeof encodeBinary === 'function') {
				const bin = encodeBinary(s);
				if (bin instanceof Uint8Array) {
					if (bin.byteLength > CELL_MAX_BINARY_BYTES) return null;
					if (bin.byteLength > 0) {
						const capacity = 24 + ident.key.length + bin.byteLength;
						if (capacity > 65536) w = new CellWriter(capacity);
						w.u8(OP_CELL_BINARY);
						w.u8(flags);
						writeCellStamp(w, t, fullT);
						writeCellIdentity(w, ident);
						w.varint(bin.byteLength);
						w.bytes(bin);
						return w.take();
					}
				}
			}
			const xy = readXY(s);
			if (xy && 'fallback' in xy) s = xy.fallback;
			else if (xy) {
				w.u8(OP_CELL_XY);
				w.u8(flags);
				writeCellStamp(w, t, fullT);
				writeCellIdentity(w, ident);
				w.f32(xy.x);
				w.f32(xy.y);
				return w.take();
			}
			const captured = captureCellState(s);
			const reads = {};
			try {
				w.u8(OP_CELL_VALUE);
				w.u8(flags);
				writeCellStamp(w, t, fullT);
				writeCellIdentity(w, ident);
				writeStateValue(w, s, reads, captured);
				return w.take();
			} catch {
				// Exceeded wire-value limits: fall back to OP_CELL_STATE JSON string.
				w.len = 0;
				w.valueNodes = 0;
			}
			const json = cellJSON(s, captured, reads);
			if (typeof json !== 'string') return null;
			w.u8(OP_CELL_STATE);
			w.u8(flags);
			writeCellStamp(w, t, fullT);
			writeCellIdentity(w, ident);
			w.str(json);
			return w.take();
		}
		case 'remove': {
			const ident = resolveCellIdentity(data);
			if (ident === null) return null;
			const flags = ident.numeric ? CELL_FLAG_NUMERIC_ID : 0;
			w.u8(OP_CELL_REMOVE);
			w.u8(flags);
			writeCellIdentity(w, ident);
			return w.take();
		}
		case 'cell-batch':
		case 'batch':
		case 'update-batch': {
			if (!data || typeof data !== 'object') return null;
			const time = data.t;
			if (!Number.isFinite(time) || time < 0) return null;
			const t = Math.floor(time);
			if (!Number.isSafeInteger(t)) return null;
			// A short absolute varint costs at most two bytes and needs no clock anchor.
			const fullT = t < 0x4000 || data.fullT === true || defaultFullT;
			const flags = fullT ? CELL_FLAG_FULL_T : 0;

			// Accept either unified `entries` or split `updates` + `removes`.
			const rawEntries = Array.isArray(data.entries) ? data.entries : null;
			const rawUpdates = rawEntries === null && Array.isArray(data.updates) ? data.updates : null;
			const rawRemoves = rawEntries === null && Array.isArray(data.removes) ? data.removes : null;
			const totalCount = rawEntries !== null
				? rawEntries.length
				: (rawUpdates !== null ? rawUpdates.length : 0) + (rawRemoves !== null ? rawRemoves.length : 0);
			if (totalCount === 0 || totalCount > CELL_BATCH_MAX) return null;

			// Pre-size large batches once without displacing the small reusable writer.
			const capacity = 16 + totalCount * 16;
			if (capacity > 65536) w = new CellWriter(capacity);
			else w._ensure(capacity);
			w.u8(OP_CELL_BATCH);
			w.u8(flags);
			writeCellStamp(w, t, fullT);
			w.varint(totalCount);

			/** @param {any} entry @param {boolean} forceRemove */
			const writeEntry = (entry, forceRemove) => {
				const ident = resolveCellIdentity(entry);
				if (ident === null) return false;
				const idBit = ident.numeric ? CELL_ENTRY_NUMERIC_ID : 0;
				const isRemove = forceRemove || (typeof entry === 'object' && (entry.remove === true || entry.event === 'remove'));
				if (isRemove) {
					w.u8(CELL_ENTRY_REMOVE | idBit);
					writeCellIdentity(w, ident);
					return true;
				}
				let s = entry.data;
				if (s === undefined) return false;
				if (typeof encodeBinary === 'function') {
					const bin = encodeBinary(s);
					if (bin instanceof Uint8Array) {
						if (bin.byteLength > CELL_MAX_BINARY_BYTES) return false;
						if (bin.byteLength > 0) {
							w.u8(CELL_ENTRY_BINARY | idBit);
							writeCellIdentity(w, ident);
							w.varint(bin.byteLength);
							w.bytes(bin);
							return true;
						}
					}
				}
				const xy = readXY(s);
				if (xy && 'fallback' in xy) s = xy.fallback;
				else if (xy) {
					w.u8(CELL_ENTRY_XY | idBit);
					writeCellIdentity(w, ident);
					w.f32(xy.x);
					w.f32(xy.y);
					return true;
				}
				const captured = captureCellState(s);
				const reads = {};
				const start = w.len;
				const nodes = w.valueNodes;
				try {
					w.u8(CELL_ENTRY_VALUE | idBit);
					writeCellIdentity(w, ident);
					writeStateValue(w, s, reads, captured);
					return true;
				} catch {
					// Discard this partial entry and its node charges only.
					w.len = start;
					w.valueNodes = nodes;
				}
				const json = cellJSON(s, captured, reads);
				if (typeof json !== 'string') return false;
				w.u8(CELL_ENTRY_JSON | idBit);
				writeCellIdentity(w, ident);
				w.str(json);
				return true;
			};

			if (rawEntries !== null) {
				for (let i = 0; i < rawEntries.length; i++) {
					if (!writeEntry(rawEntries[i], false)) return null;
				}
			} else {
				if (rawUpdates !== null) {
					for (let i = 0; i < rawUpdates.length; i++) {
						if (!writeEntry(rawUpdates[i], false)) return null;
					}
				}
				if (rawRemoves !== null) {
					for (let i = 0; i < rawRemoves.length; i++) {
						if (!writeEntry(rawRemoves[i], true)) return null;
					}
				}
			}
			return w.take();
		}
		default:
			return null;
	}
}

/**
 * Encode a cell-snapshot wire event into a codec payload. Stateless: no
 * per-connection dictionary, so the returned bytes are identical for every
 * subscriber of the cell (the requirement for native cohort fan-out).
 *
 * @param {string} event - `'update'` | `'remove'`, or `'cell-batch'` / `'batch'` / `'update-batch'`
 * @param {any} data - `t` is the absolute server tick stamp (required on `'update'` and batch events).
 * @param {{ encodeBinary?: ((state: any) => Uint8Array | null) | null, fullTimestamp?: boolean }} [options]
 * @returns {Uint8Array | null} payload bytes, or null to fall back to JSON
 */
export function encodeCell(event, data, options) {
	// A getter or application codec can reenter. Only the current call owns
	// this writer, and take() copies the exact result before we reuse it.
	const w = spareWriter ?? new CellWriter(128);
	spareWriter = undefined;
	try {
		return encodeCellInternal(event, data, options, w);
	} catch {
		// Any encode failure falls back to JSON for this frame rather than
		// throwing into publish.
		return null;
	} finally {
		if (w._buf.length <= 65536) {
			w.len = 0;
			w.valueNodes = 0;
			spareWriter = w;
		}
	}
}

/**
 * Build the stateless cell-snapshot wire codec. No per-connection state and no
 * clock (the caller stamps each frame's `t`), so a single definition serves the
 * server (publishWire) and any consumer. `shared: true` marks it eligible for the
 * native cohort fan-out: because every subscriber's frame is byte-identical, one
 * `app.publish` to the binary cohort replaces the per-connection walk.
 *
 * @param {{
 *   binary?: boolean,
 *   encodeBinary?: ((state: any) => Uint8Array | null) | null,
 *   sharedPrefix?: string,
 *   fullTimestamp?: boolean
 * }} [options] `binary: false` -> null (JSON for everyone), matching the smooth
 *   codec factory's escape hatch.
 */
export function createCellWireCodec(options = {}) {
	options = readPluginOptions(options ?? {}, {
		factory: 'createCellWireCodec', types: 'createCellWireCodec options', known: WIRE_OPTION_KEYS
	});
	assertBooleanOption('smooth cells: binary', options.binary);
	assertBooleanOption('smooth cells: fullTimestamp', options.fullTimestamp);
	if (options.encodeBinary !== undefined && options.encodeBinary !== null && typeof options.encodeBinary !== 'function') {
		throw new Error('smooth cells: encodeBinary must be a function');
	}
	if (options.sharedPrefix !== undefined && typeof options.sharedPrefix !== 'string') {
		throw new Error('smooth cells: sharedPrefix must be a string');
	}
	if (options.binary === false) return null;
	const encodeOpts = {
		encodeBinary: options.encodeBinary ?? null,
		fullTimestamp: options.fullTimestamp === true
	};
	/** @type {{ capability: string, schemaVersion: number, encode: (event: string, data: any) => Uint8Array | null, shared: true, sharedPrefix?: string }} */
	const codec = {
		capability: CELL_CAPABILITY,
		schemaVersion: CELL_SCHEMA_VERSION,
		encode: (event, data) => encodeCell(event, data, encodeOpts),
		shared: true
	};
	if (options.sharedPrefix !== undefined) codec.sharedPrefix = options.sharedPrefix;
	return codec;
}
