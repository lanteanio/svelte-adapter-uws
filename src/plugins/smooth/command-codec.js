/**
 * Encoder and decoder of the `smooth.command:2` ingress wire: ordered command
 * batches with id deltas, and the center and action sub-ops. In a module of its
 * own because most pages never send it, and its importers can load it late.
 *
 * @module svelte-adapter-uws/plugins/smooth/command-codec
 */

import { ByteReader, acquireScratchWriter, releaseScratchWriter } from '../../runtime/wire.js';
import {
	CompactValueJSONError,
	CompactValueLimitError,
	MAX_VALUE_DEPTH,
	MAX_VALUE_NODES,
	isBytes,
	writePlainValue,
	readValue
} from '../../runtime/wire-value.js';
import {
	SMOOTH_COMMAND_MAX,
	SMOOTH_COLLECTION_MAX,
	SMOOTH_COMMAND_V2_SCHEMA_VERSION,
	CMD_OP_BATCH,
	CMD_OP_CENTER,
	CMD_OP_CENTER_CLEAR,
	CMD_OP_ACTION,
	CMD_FLAG_ABSOLUTE,
	CMD_ACTION_FLAG_ID,
	CMD_ACTION_FLAG_XY,
	CMD_ACTION_FLAG_ANGLE,
	CMD_ACTION_FLAG_DATA
} from './codec.js';

const CMD_ACTION_FLAGS_MASK = 0x0f;

/**
 * The plain data that JSON would send for a value. Bytes stay bytes. It copies
 * no more values than the frame has room for, so a cycle ends as well.
 * @param {any} value
 * @param {string} key
 * @param {number} depth
 * @param {{ left: number }} room
 * @returns {any}
 */
function plainForm(value, key, depth, room) {
	if (isBytes(value) || depth > MAX_VALUE_DEPTH) return value;
	const t = typeof value;
	if (value !== null && (t === 'object' || t === 'function' || t === 'bigint') && typeof value.toJSON === 'function') value = value.toJSON(key);
	if (typeof value === 'function') return undefined;
	if (value === null || typeof value !== 'object' || isBytes(value)) return value;
	if (Array.isArray(value)) {
		takeRoom(room, value.length);
		/** @type {any} */
		const list = Array.from({ length: value.length }, (_, i) => plainForm(value[i], String(i), depth + 1, room));
		// An application can give every array a toJSON(). This one was asked above.
		if (typeof list.toJSON === 'function') Object.defineProperty(list, 'toJSON', { value: undefined });
		return list;
	}
	const out = Object.create(null);
	for (const name of Object.keys(value)) {
		const field = plainForm(value[name], name, depth + 1, room);
		if (field === undefined) continue;
		takeRoom(room, 1);
		out[name] = field;
	}
	return out;
}

/** @param {{ left: number }} room @param {number} count */
function takeRoom(room, count) {
	room.left -= count;
	if (room.left < 0) throw new CompactValueLimitError('smooth: node limit exceeded');
}

/**
 * Write the value of one command or action. These frames have no JSON form to
 * fall back to, so a value with its own toJSON() is written as its plain form.
 * @param {import('../../runtime/wire.js').ByteWriter} w
 * @param {any} value
 */
function writeCommandValue(w, value) {
	const start = w.len;
	const nodes = w.valueNodes;
	try {
		writePlainValue(w, value);
	} catch (error) {
		if (!(error instanceof CompactValueJSONError)) throw error;
		w.len = start;
		w.valueNodes = nodes;
		writePlainValue(w, plainForm(value, '', 0, { left: MAX_VALUE_NODES - nodes }));
	}
}

/**
 * True when `v` is a finite number that survives IEEE-754 float32 narrowing
 * without overflowing to +/-Infinity.
 * @param {unknown} v
 * @returns {boolean}
 */
function isFiniteF32(v) {
	return typeof v === 'number' && Number.isFinite(v) && Number.isFinite(Math.fround(v));
}

/**
 * Create a per-binding encoder state for `smooth.command:2`.
 * Tracks the last committed command id so consecutive ordered batches encode
 * their first entry as a 1-byte delta (`id - prevCmdId`) instead of an
 * absolute varint. Reset on reconnect.
 *
 * @returns {{ prevCmdId: number, initialized: boolean }}
 */
export function createCommandV2EncoderState() {
	return { prevCmdId: 0, initialized: false };
}

/**
 * Create a per-binding decoder state for `smooth.command:2`.
 * Mirrors {@link createCommandV2EncoderState} and advances transactionally
 * only after an entire batch frame decodes cleanly with zero trailing bytes.
 *
 * @returns {{ prevCmdId: number, initialized: boolean }}
 */
export function createCommandV2DecoderState() {
	return { prevCmdId: 0, initialized: false };
}

/**
 * Advance a `smooth.command:2` state watermark after a batch send/decode
 * succeeds. Uses `Math.max` once initialized so an absolute redundant resend
 * carrying older ids never moves the watermark backwards.
 *
 * @param {{ prevCmdId: number, initialized: boolean }} state
 * @param {number} lastCmdId
 */
export function commitCommandV2EncoderState(state, lastCmdId) {
	if (!state || typeof lastCmdId !== 'number' || !Number.isSafeInteger(lastCmdId) || lastCmdId < 0) return;
	if (!state.initialized) {
		state.prevCmdId = lastCmdId;
		state.initialized = true;
	} else if (lastCmdId > state.prevCmdId) {
		state.prevCmdId = lastCmdId;
	}
}

/**
 * Reset a `smooth.command:2` encoder or decoder state back to its initial
 * uninitialized baseline (used on reconnect / rebind).
 *
 * @param {{ prevCmdId: number, initialized: boolean } | null | undefined} state
 */
export function resetCommandV2State(state) {
	if (!state) return;
	state.prevCmdId = 0;
	state.initialized = false;
}

/**
 * Validate and serialize a `CMD_OP_BATCH` payload without mutating `state`.
 *
 * @param {Array<{ id: number, input?: any, cmd?: any }>} entries
 * @param {{ prevCmdId: number, initialized: boolean } | null | undefined} [state]
 * @param {{ absolute?: boolean }} [options]
 * @returns {{ bytes: Uint8Array, hasEntries: boolean, lastId: number }}
 */
function buildCommandBatchV2(entries, state, options) {
	if (!Array.isArray(entries)) {
		throw new TypeError('smooth: command v2 batch entries must be an array');
	}
	const count = entries.length;
	if (count > SMOOTH_COMMAND_MAX || count > SMOOTH_COLLECTION_MAX) {
		throw new CompactValueLimitError('smooth: command count exceeded');
	}
	let prevCheck = -1;
	for (let i = 0; i < count; i++) {
		const entry = entries[i];
		if (entry === null || typeof entry !== 'object') {
			throw new RangeError('smooth: invalid command entry');
		}
		const id = entry.id;
		if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
			throw new RangeError('smooth: command id must be a non-negative safe integer');
		}
		if (i > 0 && id < prevCheck) {
			throw new RangeError('smooth: command batch ids must be non-decreasing');
		}
		prevCheck = id;
	}
	const hasState = state !== null && state !== undefined;
	const statePrev = hasState ? state.prevCmdId : 0;
	if (hasState && (typeof statePrev !== 'number' || !Number.isSafeInteger(statePrev) || statePrev < 0)) {
		throw new RangeError('smooth: invalid encoder prevCmdId state');
	}
	const useAbsolute = options?.absolute === true || !hasState || !state.initialized || (count > 0 && entries[0].id <= statePrev);
	const flags = useAbsolute ? CMD_FLAG_ABSOLUTE : 0;
	const w = acquireScratchWriter(8 + count * 8);
	try {
		w.u8(CMD_OP_BATCH);
		w.u8(flags);
		w.varint(count);
		let prev = useAbsolute ? 0 : statePrev;
		for (let i = 0; i < count; i++) {
			const entry = entries[i];
			const id = entry.id;
			w.varint(i === 0 && useAbsolute ? id : id - prev);
			prev = id;
			writeCommandValue(w, 'input' in entry ? entry.input : entry.cmd);
		}
		return { bytes: w.take(), hasEntries: count > 0, lastId: prev };
	} finally {
		releaseScratchWriter(w);
	}
}

/**
 * Encode a `smooth.command:2` `CMD_OP_BATCH` (`0x01`) payload.
 *
 * Only commits `state.prevCmdId` after encoding completes cleanly (and never
 * when `options.commit === false`), so a validation error, compact-value limit
 * error, or declined transport send never desynchronizes the ordered delta chain.
 *
 * @param {Array<{ id: number, input?: any, cmd?: any }>} entries
 * @param {{ prevCmdId: number, initialized: boolean } | null | undefined} [state]
 * @param {{ absolute?: boolean, commit?: boolean }} [options]
 * @returns {Uint8Array}
 */
export function encodeSmoothCommandBatchV2(entries, state, options) {
	const built = buildCommandBatchV2(entries, state, options);
	if (state && built.hasEntries && options?.commit !== false) {
		commitCommandV2EncoderState(state, built.lastId);
	}
	return built.bytes;
}

/**
 * Encode a `smooth.command:2` `CMD_OP_CENTER` (`0x02`) payload:
 * exact 9 bytes (`[0x02][x:f32 BE][y:f32 BE]`). Rejects non-finite float32
 * coordinates.
 *
 * @param {number} x
 * @param {number} y
 * @returns {Uint8Array}
 */
export function encodeSmoothCenterV2(x, y) {
	if (!isFiniteF32(x) || !isFiniteF32(y)) {
		throw new RangeError('smooth: center coordinates must be finite float32 values');
	}
	const w = acquireScratchWriter(16);
	try {
		w.u8(CMD_OP_CENTER);
		w.f32(x);
		w.f32(y);
		return w.take();
	} finally {
		releaseScratchWriter(w);
	}
}

/**
 * Encode a `smooth.command:2` `CMD_OP_CENTER_CLEAR` (`0x03`) payload:
 * exact 1 byte (`[0x03]`).
 *
 * @returns {Uint8Array}
 */
export function encodeSmoothCenterClearV2() {
	return Uint8Array.of(CMD_OP_CENTER_CLEAR);
}

/**
 * Encode a `smooth.command:2` `CMD_OP_ACTION` (`0x04`) payload:
 * `[0x04][flags:u8][id?:varint][x?:f32, y?:f32][angle?:f32][data?:wire-value]`.
 *
 * @param {{ id?: number, x?: number, y?: number, angle?: number, data?: any }} [opts]
 * @returns {Uint8Array}
 */
export function encodeSmoothActionV2(opts = {}) {
	if (opts === null || typeof opts !== 'object') {
		throw new TypeError('smooth: action options must be an object');
	}
	let flags = 0;
	if (opts.id !== undefined) {
		if (typeof opts.id !== 'number' || !Number.isSafeInteger(opts.id) || opts.id < 0) {
			throw new RangeError('smooth: action id must be a non-negative safe integer');
		}
		flags |= CMD_ACTION_FLAG_ID;
	}
	if (opts.x !== undefined || opts.y !== undefined) {
		if (!isFiniteF32(opts.x) || !isFiniteF32(opts.y)) {
			throw new RangeError('smooth: action x and y must both be finite float32 values');
		}
		flags |= CMD_ACTION_FLAG_XY;
	}
	if (opts.angle !== undefined) {
		if (!isFiniteF32(opts.angle)) {
			throw new RangeError('smooth: action angle must be a finite float32 value');
		}
		flags |= CMD_ACTION_FLAG_ANGLE;
	}
	if (opts.data !== undefined) {
		flags |= CMD_ACTION_FLAG_DATA;
	}
	const w = acquireScratchWriter(24);
	try {
		w.u8(CMD_OP_ACTION);
		w.u8(flags);
		if (flags & CMD_ACTION_FLAG_ID) w.varint(/** @type {number} */ (opts.id));
		if (flags & CMD_ACTION_FLAG_XY) {
			w.f32(/** @type {number} */ (opts.x));
			w.f32(/** @type {number} */ (opts.y));
		}
		if (flags & CMD_ACTION_FLAG_ANGLE) w.f32(/** @type {number} */ (opts.angle));
		if (flags & CMD_ACTION_FLAG_DATA) writeCommandValue(w, opts.data);
		return w.take();
	} finally {
		releaseScratchWriter(w);
	}
}

/**
 * Prepare a `smooth.command:2` message without committing encoder state until
 * the caller invokes `commit()` after the transport accepts the frame.
 *
 * @param {{ op: 'batch', entries: Array<{ id: number, input?: any, cmd?: any }>, absolute?: boolean }
 *   | { op: 'center', x: number, y: number }
 *   | { op: 'center-clear' }
 *   | { op: 'action', id?: number, x?: number, y?: number, angle?: number, data?: any }} msg
 * @param {{ prevCmdId: number, initialized: boolean } | null | undefined} [state]
 * @param {{ absolute?: boolean }} [options]
 * @returns {{ bytes: Uint8Array, nextPrevCmdId: number, commit: () => void }}
 */
export function prepareCommandBatchV2(entries, state, options) {
	const built = buildCommandBatchV2(entries, state, options);
	const nextPrevCmdId = built.hasEntries
		? (state && state.initialized ? Math.max(state.prevCmdId, built.lastId) : built.lastId)
		: (state ? state.prevCmdId : 0);
	let committed = false;
	return {
		bytes: built.bytes,
		nextPrevCmdId,
		commit() {
			if (committed) return;
			committed = true;
			if (state && built.hasEntries) commitCommandV2EncoderState(state, built.lastId);
		}
	};
}

export function prepareSmoothCommandV2(msg, state, options) {
	if (msg === null || typeof msg !== 'object') {
		throw new TypeError('smooth: command v2 message must be an object');
	}
	switch (msg.op) {
		case 'batch': {
			const batchOpts = options?.absolute !== undefined
				? options
				: (msg.absolute !== undefined ? { ...options, absolute: msg.absolute } : options);
			return prepareCommandBatchV2(msg.entries, state, batchOpts);
		}
		case 'center':
			return { bytes: encodeSmoothCenterV2(msg.x, msg.y), nextPrevCmdId: state ? state.prevCmdId : 0, commit() {} };
		case 'center-clear':
			return { bytes: encodeSmoothCenterClearV2(), nextPrevCmdId: state ? state.prevCmdId : 0, commit() {} };
		case 'action':
			return { bytes: encodeSmoothActionV2(msg), nextPrevCmdId: state ? state.prevCmdId : 0, commit() {} };
		default:
			throw new RangeError('smooth: unknown command v2 op');
	}
}

/**
 * Encode a discriminated `smooth.command:2` message (`batch`, `center`,
 * `center-clear`, or `action`).
 *
 * @param {{ op: 'batch', entries: Array<{ id: number, input?: any, cmd?: any }>, absolute?: boolean }
 *   | { op: 'center', x: number, y: number }
 *   | { op: 'center-clear' }
 *   | { op: 'action', id?: number, x?: number, y?: number, angle?: number, data?: any }} msg
 * @param {{ prevCmdId: number, initialized: boolean } | null | undefined} [state]
 * @param {{ absolute?: boolean, commit?: boolean }} [options]
 * @returns {Uint8Array}
 */
export function encodeSmoothCommandV2(msg, state, options) {
	const prepared = prepareSmoothCommandV2(msg, state, options);
	if (options?.commit !== false) prepared.commit();
	return prepared.bytes;
}

/**
 * Decode a `smooth.command:2` payload into its discriminated sub-op object.
 * Returns `null` on an unknown schema version, unknown sub-op, unknown flags,
 * non-finite float32, over-cap count, truncation, or trailing garbage.
 *
 * Decoder state advances TRANSACTIONALLY: `state.prevCmdId` and
 * `state.initialized` are mutated only after every entry in a `CMD_OP_BATCH`
 * frame decodes cleanly and `r.done` is confirmed.
 *
 * @param {Uint8Array} payload
 * @param {{ prevCmdId: number, initialized: boolean } | null | undefined} [state]
 * @param {number} [schemaVersion]
 * @returns {{ op: 'batch', entries: Array<{ id: number, input: any }>, absolute: boolean }
 *   | { op: 'center', x: number, y: number }
 *   | { op: 'center-clear' }
 *   | { op: 'action', id?: number, x?: number, y?: number, angle?: number, data?: any }
 *   | null}
 */
export function decodeSmoothCommandV2(payload, state, schemaVersion = SMOOTH_COMMAND_V2_SCHEMA_VERSION) {
	if (schemaVersion !== SMOOTH_COMMAND_V2_SCHEMA_VERSION) return null;
	if (!(payload instanceof Uint8Array) || payload.byteLength === 0) return null;
	try {
		const r = new ByteReader(payload);
		const op = r.u8();
		switch (op) {
			case CMD_OP_BATCH: {
				const flags = r.u8();
				if ((flags & ~CMD_FLAG_ABSOLUTE) !== 0) return null;
				const absolute = (flags & CMD_FLAG_ABSOLUTE) !== 0;
				const hasState = state !== null && state !== undefined;
				if (!absolute) {
					if (
						!hasState ||
						state.initialized !== true ||
						typeof state.prevCmdId !== 'number' ||
						!Number.isSafeInteger(state.prevCmdId) ||
						state.prevCmdId < 0
					) {
						return null;
					}
				}
				const count = r.varint();
				if (!Number.isSafeInteger(count) || count > SMOOTH_COMMAND_MAX || count > SMOOTH_COLLECTION_MAX || count * 2 > r.remaining) {
					return null;
				}
				const entries = [];
				let prev = absolute ? 0 : /** @type {{ prevCmdId: number }} */ (state).prevCmdId;
				for (let i = 0; i < count; i++) {
					const delta = r.varint();
					if (!Number.isSafeInteger(delta)) return null;
					const id = i === 0 && absolute ? delta : prev + delta;
					if (!Number.isSafeInteger(id) || id < 0) return null;
					if (i > 0 && id < prev) return null;
					const input = readValue(r);
					prev = id;
					entries.push({ id, input });
				}
				if (!r.done) return null;
				if (hasState && count > 0) {
					commitCommandV2EncoderState(state, prev);
				}
				return { op: 'batch', entries, absolute };
			}
			case CMD_OP_CENTER: {
				if (r.remaining !== 8) return null;
				const x = r.f32();
				const y = r.f32();
				if (!Number.isFinite(x) || !Number.isFinite(y) || !r.done) return null;
				return { op: 'center', x, y };
			}
			case CMD_OP_CENTER_CLEAR: {
				if (!r.done) return null;
				return { op: 'center-clear' };
			}
			case CMD_OP_ACTION: {
				const flags = r.u8();
				if ((flags & ~CMD_ACTION_FLAGS_MASK) !== 0) return null;
				/** @type {{ op: 'action', id?: number, x?: number, y?: number, angle?: number, data?: any }} */
				const out = { op: 'action' };
				if (flags & CMD_ACTION_FLAG_ID) {
					const id = r.varint();
					if (!Number.isSafeInteger(id)) return null;
					out.id = id;
				}
				if (flags & CMD_ACTION_FLAG_XY) {
					const x = r.f32();
					const y = r.f32();
					if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
					out.x = x;
					out.y = y;
				}
				if (flags & CMD_ACTION_FLAG_ANGLE) {
					const angle = r.f32();
					if (!Number.isFinite(angle)) return null;
					out.angle = angle;
				}
				if (flags & CMD_ACTION_FLAG_DATA) {
					out.data = readValue(r);
				}
				if (!r.done) return null;
				return out;
			}
			default:
				return null;
		}
	} catch {
		return null;
	}
}
