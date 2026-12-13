/**
 * Binary wire codec for smoothed (predicted/reconciled) topics.
 *
 * Produces / consumes the codec payload that rides inside the framework's
 * `0x03` topic frame (see src/runtime/wire.js for the frame envelope). The payload
 * is `[op:u8][op-specific...]`, one op per smooth wire event:
 *
 *   STATE_DELTA [op][t][keyref][nChanged][fieldref,value]*[nRemoved][fieldref]*  object state, field delta
 *   STATE_DELTA_SAME [op][t][keyref][bits]           field delta, repeat set (field list implied)
 *   UPDATE_BATCH [op][t][count][sub,keyref,head]*[bits]  one tick's updates, one shared stamp
 *   STATE  [op][t:varint][keyref][stateJson]         array / primitive state (full)
 *   XY     [op][t:varint][keyref][x:f32][y:f32]      exactly-{x,y} state
 *   ACK    [op][flags:u8][id:varint][t:varint][state]  per-owner acknowledgement
 *   REMOVE [op][keyref]                              entity departure
 *
 * `keyref` is the shared per-connection short-id dictionary encoding and `t`
 * on STATE_DELTA/STATE/XY is the shared delta-coded server stamp
 * (src/runtime/keydict.js for both disciplines: in-order, reset on reconnect,
 * untouched on JSON fallback). The stamp is what client-side interpolation
 * reconstructs its server time axis from.
 *
 * STATE_DELTA carries an object entity state as a FIELD delta against the
 * connection's last-sent state for that key, not the whole state every tick. A
 * field counts as changed by the SAME reference-inequality the authority's own
 * change detection uses (`e.state !== before` - a functional update makes a
 * changed value a new reference), so an unchanged field costs nothing. The
 * changed fields split by value type:
 *
 *   - NUMERIC (finite number) fields ride a temporal value stream
 *     (src/runtime/wire-stream.js): each field's value is delta-of-delta /
 *     XOR-encoded against that field's previous sample on the connection, so a
 *     coordinate that drifts a little costs a handful of bits, not eight bytes.
 *     Their values travel bit-packed in a trailing block; the field NAMES ride
 *     the byte-aligned head.
 *   - every other kept field rides the JSON-faithful value codec
 *     (src/runtime/wire-value.js) inline, exactly as the full state did.
 *
 * The layout is `[nNumChanged][numFieldref]* [nLitChanged][litFieldref,value]*
 * [nRemoved][fieldref]* [numericBitStream]`. `fieldref` is a second short-id
 * dictionary over field NAMES, shared across every entity on the connection (a
 * topic's entities share a field vocabulary, so a name interns once). The
 * reconstruction is byte-identical (deep-equal) to the full-state round trip.
 *
 * The per-key baseline and the per-(key,field) numeric slots live on the
 * connection dictionary beside the key map and the stamp, with the identical
 * discipline: they advance only on a STATE_DELTA frame, are left frozen by an
 * XY / full-STATE / JSON-fallback frame (so an object stream that resumes after
 * them still deltas against a basis both ends hold), a field's numeric slot is
 * reset when that field is sent as a literal or removed, the whole key is
 * cleared on REMOVE, and everything resets on reconnect. Array / primitive /
 * null states ride the full STATE encoding and do not join the delta chain.
 *
 * ACK is a single-target frame (an entity's acknowledgement goes only to its
 * owning connection), so it carries no keyref - the owner knows which entity
 * is its own. The id and timestamp can be deltas from the previous ACK.
 * ACKs have an independent baseline, so interleaved updates cannot disturb
 * this clock. The flags select XY, JSON, compact value, field delta, or
 * application-provided binary bytes.
 *
 * Every other event (the snapshot-time 'time' seed, additive roster-style
 * events) is declined with null, telling the framework to send JSON for that
 * frame - additive events stay additive for old clients by construction.
 *
 * The encoder returns null for any frame it cannot represent, and a null
 * return leaves the dictionaries UNTOUCHED (everything that could fail is
 * validated and pre-serialized before the first key is interned or a stamp
 * is written), so the JSON-fallback frame can never desync the decoder.
 *
 * Pure: no clocks, no timers, no runtime imports. The encoder dictionary
 * takes an INJECTED time source (the server factory binds its own clock
 * seam), so this module bundles for the browser unchanged.
 *
 * @module svelte-adapter-uws/plugins/smooth/codec
 */

import { readXY } from './coordinates.js';
import { ByteWriter, ByteReader } from '../../runtime/wire.js';
import { CompactValueLimitError, writeValue, readValue, stateNeedsJSON, stringifyState } from '../../runtime/wire-value.js';
import { bitWriterFor, BitReader } from '../../runtime/wire-bits.js';
import {
	createStreamSlot,
	writeSmoothValue,
	readSmoothValue
} from '../../runtime/wire-stream.js';
import {
	KeyEncodeDict,
	KeyDecodeDict,
	readStagedKey,
	commitStagedKeys,
	writeDeltaStamp,
	readDeltaStamp,
	DEFAULT_MAX_ENTRIES
} from '../../runtime/keydict.js';

/**
 * Negotiated capability for the smooth binary wire. A client advertises it in
 * hello caps when the smooth client module is loaded; the server sends binary
 * smooth frames only to connections carrying it. Everyone else gets JSON.
 */
export const SMOOTH_CAPABILITY = 'smooth.protocol:1';

/**
 * Wire topic prefix for smoothed entity topics. Client codec registration is
 * prefix-keyed and `__`-prefixed topics use plugin-managed membership (the
 * server subscribes the socket during the sync request), so both ends of the
 * smooth wire share this one constant.
 */
export const SMOOTH_TOPIC_PREFIX = '__smooth:';

/** 1-byte in-frame schema version for the smooth wire. */
export const SMOOTH_SCHEMA_VERSION = 1;

/** Maximum byte length for a raw binary state payload (`1 MiB`). */
export const MAX_BINARY_STATE_BYTES = 1_048_576;

/**
 * Ingress kind + schema for the client->server smooth COMMAND wire (the `0x03`
 * ingress frame, orthogonal to the egress topic wire above). A client that
 * negotiated binary ingress binds a command channel under this kind and sends
 * each flush batch as a `0x03` frame this schema decodes, removing the
 * per-flush `JSON.parse` the JSON volatile-RPC envelope costs. Its own number
 * space, independent of `SMOOTH_SCHEMA_VERSION` (a different direction and
 * codec).
 */
export const SMOOTH_COMMAND_CAPABILITY = 'smooth.command:1';

/** 1-byte in-frame schema version for the smooth command (ingress) wire. */
export const SMOOTH_COMMAND_SCHEMA_VERSION = 1;

/** Defensive ceiling on the decoded command count (a flush batch is tiny). */
const SMOOTH_COMMAND_MAX = 4096;

/** Defensive ceiling on decoded collection lengths in smooth command v2. */
export const SMOOTH_COLLECTION_MAX = 65536;

/**
 * Ingress kind / capability for smooth command wire v2: stateful `prevCmdId`
 * delta compression across ordered frames, optional `CMD_FLAG_ABSOLUTE` reset
 * for unreliable / redundant resends, and binary multiplexed sub-ops (`batch`,
 * `center`, `center-clear`, `action`) on one `0x03` ingress binding.
 */
export const SMOOTH_COMMAND_V2_CAP = 'smooth.command:2';

/** Alias for {@link SMOOTH_COMMAND_V2_CAP} matching the v1 capability name. */
export const SMOOTH_COMMAND_V2_CAPABILITY = SMOOTH_COMMAND_V2_CAP;

/** 1-byte in-frame schema version for the smooth command v2 (ingress) wire. */
export const SMOOTH_COMMAND_V2_SCHEMA_VERSION = 2;

/** Smooth command v2 sub-op: bundled command batch. */
export const CMD_OP_BATCH = 0x01;

/** Smooth command v2 sub-op: interest center update (`[0x02][x:f32][y:f32]`). */
export const CMD_OP_CENTER = 0x02;

/** Smooth command v2 sub-op: interest center clear (`[0x03]`). */
export const CMD_OP_CENTER_CLEAR = 0x03;

/** Smooth command v2 sub-op: application-defined action. */
export const CMD_OP_ACTION = 0x04;

/** Batch flag bit 0: first entry `cmdId` is encoded as an absolute varint. */
export const CMD_FLAG_ABSOLUTE = 0x01;

/** Action flag bit 0: optional `id:varint` is present. */
export const CMD_ACTION_FLAG_ID = 0x01;

/** Action flag bit 1: optional `x:f32 BE, y:f32 BE` coordinates are present. */
export const CMD_ACTION_FLAG_XY = 0x02;

/** Action flag bit 2: optional `angle:f32 BE` is present. */
export const CMD_ACTION_FLAG_ANGLE = 0x04;

/** Action flag bit 3: optional `data:wire-value` payload is present. */
export const CMD_ACTION_FLAG_DATA = 0x08;

const CMD_ACTION_FLAGS_MASK = 0x0f;

/**
 * Encode a smooth command flush batch into an ingress `0x03` payload.
 *
 * The batch is `Array<{ id, cmd }>` where `cmd` is already the app's
 * `wire.command.pack` output (or the raw command). Layout:
 *
 *   [count:varint] then per entry [idDelta:varint][cmd via wire-value]
 *
 * Ids are delta-coded from the previous entry (the first from 0, so its delta
 * IS its absolute id); the channel transmits commands in strictly ascending id
 * order, and BOTH halves enforce it: encode drops any non-monotonic or invalid
 * entry so the delta is always non-negative, and decode drops an entry whose
 * id fails to increase past the first - a zero delta, or a delta so large
 * that float addition collapses onto the previous id, the two spellings a
 * crafted or corrupt frame can use to smuggle a duplicate.
 * `cmd` uses the generic compact value codec, matching the
 * JSON round trip exactly - so the decoded batch equals what the JSON path
 * delivers to `authority.enqueue`.
 *
 * @param {Array<{ id: number, cmd: any }>} batch
 * @returns {Uint8Array}
 */
export function encodeSmoothCommandBatch(batch) {
	// Keep only valid, strictly-increasing-id entries. Beyond validation, the
	// strict-increase filter makes the delta encoding total (never a negative
	// varint) even if a caller ever violated the id-order invariant.
	const kept = [];
	let last = -1;
	for (let i = 0; i < batch.length; i++) {
		const c = batch[i];
		if (!c || typeof c.id !== 'number' || !Number.isSafeInteger(c.id) || c.id <= last) continue;
		kept.push(c);
		last = c.id;
	}
	if (kept.length > SMOOTH_COMMAND_MAX) throw new CompactValueLimitError('smooth: command count exceeded');
	const w = new ByteWriter(16 + kept.length * 8);
	w.varint(kept.length);
	let prev = 0;
	for (let i = 0; i < kept.length; i++) {
		const c = kept[i];
		w.varint(c.id - prev);
		prev = c.id;
		writeValue(w, c.cmd);
	}
	return w.take();
}

/**
 * Decode an ingress command payload back into the `Array<{ id, cmd }>` batch
 * the JSON volatile-RPC path would have delivered. Returns null on an unknown
 * schema version or a truncated / malformed / over-long frame (the frame is
 * then dropped); an empty batch decodes to `[]`.
 *
 * @param {Uint8Array} payload - codec bytes (frame header already stripped)
 * @param {number} [schemaVersion] - the frame's 1-byte schema version
 * @returns {Array<{ id: number, cmd: any }> | null}
 */
export function decodeSmoothCommandBatch(payload, schemaVersion = SMOOTH_COMMAND_SCHEMA_VERSION) {
	if (schemaVersion !== SMOOTH_COMMAND_SCHEMA_VERSION) return null;
	try {
		const r = new ByteReader(payload);
		const count = r.varint();
		if (!Number.isSafeInteger(count) || count > SMOOTH_COMMAND_MAX || count > r.remaining / 2) return null;
		const out = new Array(count);
		let n = 0;
		let prev = 0;
		for (let i = 0; i < count; i++) {
			const delta = r.varint();
			if (!Number.isSafeInteger(delta)) return null;
			const id = prev + delta;
			if (!Number.isSafeInteger(id)) return null;
			const cmd = readValue(r);
			// The encoder never emits an id that fails to increase, so a zero
			// delta past the first entry is a crafted or corrupt duplicate. The
			// entry is dropped and the remaining entries kept - the decode mirror
			// of the encode filter; the value was already consumed, so the read
			// stays aligned for the entries that follow.
			if (i > 0 && id <= prev) continue;
			prev = id;
			out[n++] = { id, cmd };
		}
		out.length = n;
		return out;
	} catch {
		return null;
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
	const w = new ByteWriter(8 + count * 8);
	w.u8(CMD_OP_BATCH);
	w.u8(flags);
	w.varint(count);
	let prev = useAbsolute ? 0 : statePrev;
	for (let i = 0; i < count; i++) {
		const entry = entries[i];
		const id = entry.id;
		w.varint(i === 0 && useAbsolute ? id : id - prev);
		prev = id;
		writeValue(w, 'input' in entry ? entry.input : entry.cmd);
	}
	return { bytes: w.take(), hasEntries: count > 0, lastId: prev };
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
	const w = new ByteWriter(9);
	w.u8(CMD_OP_CENTER);
	w.f32(x);
	w.f32(y);
	return w.take();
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
	const w = new ByteWriter(24);
	w.u8(CMD_OP_ACTION);
	w.u8(flags);
	if (flags & CMD_ACTION_FLAG_ID) w.varint(/** @type {number} */ (opts.id));
	if (flags & CMD_ACTION_FLAG_XY) {
		w.f32(/** @type {number} */ (opts.x));
		w.f32(/** @type {number} */ (opts.y));
	}
	if (flags & CMD_ACTION_FLAG_ANGLE) w.f32(/** @type {number} */ (opts.angle));
	if (flags & CMD_ACTION_FLAG_DATA) writeValue(w, opts.data);
	return w.take();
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
export function prepareSmoothCommandV2(msg, state, options) {
	if (msg === null || typeof msg !== 'object') {
		throw new TypeError('smooth: command v2 message must be an object');
	}
	switch (msg.op) {
		case 'batch': {
			const batchOpts = options?.absolute !== undefined
				? options
				: (msg.absolute !== undefined ? { ...options, absolute: msg.absolute } : options);
			const built = buildCommandBatchV2(msg.entries, state, batchOpts);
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
	if (msg === null || typeof msg !== 'object') {
		throw new TypeError('smooth: command v2 message must be an object');
	}
	switch (msg.op) {
		case 'batch': {
			const batchOpts = options?.absolute !== undefined
				? options
				: (msg.absolute !== undefined ? { ...options, absolute: msg.absolute } : options);
			return encodeSmoothCommandBatchV2(msg.entries, state, batchOpts);
		}
		case 'center':
			return encodeSmoothCenterV2(msg.x, msg.y);
		case 'center-clear':
			return encodeSmoothCenterClearV2();
		case 'action':
			return encodeSmoothActionV2(msg);
		default:
			throw new RangeError('smooth: unknown command v2 op');
	}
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
				if (!Number.isSafeInteger(count) || count > SMOOTH_COMMAND_MAX || count > SMOOTH_COLLECTION_MAX || count > r.remaining / 2) {
					return null;
				}
				const entries = new Array(count);
				let prev = absolute ? 0 : /** @type {{ prevCmdId: number }} */ (state).prevCmdId;
				for (let i = 0; i < count; i++) {
					const delta = r.varint();
					if (!Number.isSafeInteger(delta)) return null;
					const id = i === 0 && absolute ? delta : prev + delta;
					if (!Number.isSafeInteger(id) || id < 0) return null;
					if (i > 0 && id < prev) return null;
					const input = readValue(r);
					prev = id;
					entries[i] = { id, input };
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

export const OP_STATE = 1;
export const OP_XY = 2;
export const OP_ACK = 3;
export const OP_REMOVE = 4;
export const OP_STATE_DELTA = 5;
// Repeat-set field delta: the changed NUMERIC field set (and its order) is
// identical to this key's previous delta frame, no literals changed, nothing
// removed - the steady-motion common case. The frame carries no field list at
// all (both ends replay the key's remembered list), so the byte-aligned head
// collapses to the keyref.
export const OP_STATE_DELTA_SAME = 6;
// One tick's updates in one frame: a shared stamp, then per entity a sub-op
// byte + keyref + that op's byte-aligned head, then ONE trailing bit block
// carrying every entity's numeric values in entry order. Cuts the per-entity
// frame overhead (op + stamp + transport framing) to once per tick.
export const OP_UPDATE_BATCH = 7;
// Raw binary state payload: `[8][t:deltaStamp][keyref][len:varint][raw bytes...]`.
export const OP_STATE_BINARY = 8;

export const BATCH_SUB_STATE = 1;
export const BATCH_SUB_XY = 2;
export const BATCH_SUB_REMOVE = 4;
export const BATCH_SUB_DELTA = 5;
export const BATCH_SUB_DELTA_SAME = 6;
export const BATCH_SUB_BINARY = 8;

export const ACK_SUB_XY = 0;
export const ACK_SUB_JSON = 1;
export const ACK_SUB_VALUE = 2;
export const ACK_SUB_DELTA = 3;
export const ACK_SUB_BINARY = 4;

/** OP_ACK flags bit 0: `id` is encoded as an unsigned delta from `lastAckId`. */
export const ACK_FLAG_ID_DELTA = 0x01;
/** OP_ACK flags bit 1: `t` is encoded as a signed zigzag delta from `lastAckT`. */
export const ACK_FLAG_T_DELTA = 0x02;

/** Maximum signed delta magnitude for exact safe-integer zigzag coding (`2^52 - 1`). */
const MAX_ZIGZAG_DELTA = 4503599627370495;

/** Encode a signed safe integer (`|n| <= 2^52 - 1`) as a non-negative zigzag integer. */
function zigzagEncode(n) {
	return n >= 0 ? n * 2 : (-n) * 2 - 1;
}

/** Decode a non-negative zigzag integer back to a signed integer. */
function zigzagDecode(u) {
	return (u % 2) === 0 ? u / 2 : -((u + 1) / 2);
}

/** A full snapshot for staged decodes and the numeric rollback journal. */
function cloneStreamSlot(slot, out = createStreamSlot()) {
	out.has = slot.has;
	out.prev = slot.prev;
	out.prevDelta = slot.prevDelta;
	out.hasWindow = slot.hasWindow;
	out.wLead = slot.wLead;
	out.wLen = slot.wLen;
	out.mode = slot.mode;
	out.prevF32Bits = slot.prevF32Bits;
	out.hasF32Window = slot.hasF32Window;
	out.f32Lead = slot.f32Lead;
	out.f32Trail = slot.f32Trail;
	return out;
}

/** Defensive ceiling on a decoded batch's entry count. */
const UPDATE_BATCH_MAX = 65536;

/**
 * True when a value survives a JSON round trip at an object-field position:
 * `undefined`, functions and symbols are dropped by JSON.stringify (and by the
 * wire-value codec), so a field holding one is treated as absent by the field
 * delta - matching what the full-state JSON path would carry.
 * @param {any} v
 */
function isKeptValue(v) {
	if (v === undefined) return false;
	const t = typeof v;
	return t !== 'function' && t !== 'symbol';
}

/**
 * Per-connection encoder dictionary for the smooth wire: the shared short-id
 * dictionary plus the delta-coded stamp state and the injected time source
 * the update stamps are read from.
 */
export class SmoothEncodeDict extends KeyEncodeDict {
	/**
	 * @param {() => number} timeSource
	 * @param {number | { maxEntries?: number, version?: number, encodeBinary?: ((state: any) => Uint8Array | null) | null }} [maxEntries]
	 * @param {number} [schemaVersion]
	 */
	constructor(timeSource, maxEntries = DEFAULT_MAX_ENTRIES, schemaVersion = SMOOTH_SCHEMA_VERSION) {
		const isOpts = typeof maxEntries === 'object' && maxEntries !== null;
		const cap = isOpts ? (maxEntries.maxEntries ?? DEFAULT_MAX_ENTRIES) : maxEntries;
		const version = isOpts ? (maxEntries.version ?? SMOOTH_SCHEMA_VERSION) : schemaVersion;
		const encodeBinary = isOpts ? (maxEntries.encodeBinary ?? null) : null;
		super(cap);
		this.schemaVersion = version;
		this.timeSource = timeSource;
		this.lastT = -1;
		// ACK delta state (kept separate from entity keys so it can never
		// collide with entity baselines or evict entity dictionary entries).
		this.lastAckId = -1;
		/** @type {number | null} */
		this.lastAckT = null;
		/** @type {any} */
		this.ackBaseline = undefined;
		/** @type {Record<string, ReturnType<typeof createStreamSlot>>} */
		this.ackSlots = Object.create(null);
		/** @type {string[] | null} */
		this.ackLastNum = null;
		/** @type {((state: any) => Uint8Array | null) | null} */
		this.encodeBinary = encodeBinary;
		// Field-delta state. `fields` is a SECOND short-id dictionary, over field
		// NAMES rather than entity keys - shared across every entity on the
		// connection because a topic's entities share a field vocabulary, so a name
		// interns once. `baseline` holds the last-sent state per key, the reference
		// the field delta encodes against. `slots` holds the temporal stream state
		// per (key, field) for the numeric value streams.
		this.fields = new KeyEncodeDict(cap);
		/** @type {Map<string, { state: any, count: number }>} */
		this.baseline = new Map();
		/** @type {Map<string, Map<string, ReturnType<typeof createStreamSlot>>>} */
		this.slots = new Map();
		// The numeric-changed field list of each key's last full delta frame: the
		// basis the repeat-set frame (OP_STATE_DELTA_SAME) elides its field list
		// against. Advances only on a full delta frame, is left untouched by a
		// repeat-set / XY / full-state / JSON-fallback frame, cleared on REMOVE,
		// reset on reconnect - the same discipline as the baseline, mirrored in
		// lock-step by the decode dictionary.
		/** @type {Map<string, string[]>} */
		this.lastNum = new Map();
		// Reusable per-connection scratch buffers for delta planning and
		// update-batch encoding. Cleared in `finally` after every synchronous
		// encode so no entity payload references or serialized literal buffers
		// are ever retained past a call; `_planning` guards re-entrancy.
		this._planning = false;
		/** @type {string[]} */
		this._numBuf = [];
		/** @type {string[]} */
		this._litBuf = [];
		/** @type {string[]} */
		this._remBuf = [];
		/** @type {Set<string>} */
		this._seen = new Set();
		/** @type {Array<ReturnType<typeof createPlanSlot>>} */
		this._planPool = [];
		this._singlePlan = createPlanSlot();
		this.onEvict = (evictedKey) => {
			this.baseline.delete(evictedKey);
			this.slots.delete(evictedKey);
			this.lastNum.delete(evictedKey);
		};
	}

	/** Reset ACK delta state (called on reconnect / detach). */
	resetAck() {
		this.lastAckId = -1;
		this.lastAckT = null;
		this.ackBaseline = undefined;
		this.ackSlots = Object.create(null);
		this.ackLastNum = null;
	}
}

/**
 * Per-connection decoder dictionary for the smooth wire. Reset on reconnect.
 */
export class SmoothDecodeDict extends KeyDecodeDict {
	/**
	 * @param {number | { maxEntries?: number, version?: number | null, decodeBinary?: ((bytes: Uint8Array) => any) | null }} [maxEntries]
	 * @param {number | null} [schemaVersion]
	 */
	constructor(maxEntries = DEFAULT_MAX_ENTRIES, schemaVersion = SMOOTH_SCHEMA_VERSION) {
		const isOpts = typeof maxEntries === 'object' && maxEntries !== null;
		const cap = isOpts ? (maxEntries.maxEntries ?? DEFAULT_MAX_ENTRIES) : maxEntries;
		const version = isOpts ? (maxEntries.version !== undefined ? maxEntries.version : SMOOTH_SCHEMA_VERSION) : schemaVersion;
		const decodeBinary = isOpts ? (maxEntries.decodeBinary ?? null) : null;
		super(cap);
		/** @type {number | null} */
		this.schemaVersion = version;
		this.lastT = -1;
		// Decode-side twin of ACK delta state.
		this.lastAckId = -1;
		/** @type {number | null} */
		this.lastAckT = null;
		/** @type {any} */
		this.ackBaseline = undefined;
		/** @type {Record<string, ReturnType<typeof createStreamSlot>>} */
		this.ackSlots = Object.create(null);
		/** @type {string[] | null} */
		this.ackLastNum = null;
		/** @type {((bytes: Uint8Array) => any) | null} */
		this.decodeBinary = decodeBinary;
		// The decode-side twins of the encoder's field-delta state: the field-name
		// dictionary, the last-reconstructed state per key (the basis the next
		// delta applies onto), and the per-(key,field) numeric stream slots.
		this.fields = new KeyDecodeDict(cap);
		/** @type {Map<string, any>} */
		this.baseline = new Map();
		/** @type {Map<string, Map<string, ReturnType<typeof createStreamSlot>>>} */
		this.slots = new Map();
		// Decode-side twin of the encoder's `lastNum` (see SmoothEncodeDict).
		/** @type {Map<string, string[]>} */
		this.lastNum = new Map();
		this.onEvict = (evictedKey) => {
			this.baseline.delete(evictedKey);
			this.slots.delete(evictedKey);
			this.lastNum.delete(evictedKey);
		};
	}

	/** Reset ACK delta state (called on reconnect / detach). */
	resetAck() {
		this.lastAckId = -1;
		this.lastAckT = null;
		this.ackBaseline = undefined;
		this.ackSlots = Object.create(null);
		this.ackLastNum = null;
	}
}

/** Create an empty reusable delta/batch plan slot. */
function createPlanSlot() {
	return {
		sub: 0,
		key: '',
		state: /** @type {any} */ (null),
		buffer: /** @type {typeof buffers[number] | null} */ (null),
		reads: undefined,
		x: 0,
		y: 0,
		fieldCount: 0,
		same: false,
		numStart: 0,
		numEnd: 0,
		litStart: 0,
		litEnd: 0,
		remStart: 0,
		remEnd: 0,
		litBytes: /** @type {Uint8Array | null} */ (null),
		litOffsets: /** @type {number[] | null} */ (null),
		valueNodes: 0,
		json: /** @type {string | null} */ (null),
		bin: /** @type {Uint8Array | null} */ (null)
	};
}

/**
 * True when `buf[start .. start + len - 1]` equals `b` element-for-element in order.
 * @param {string[]} buf
 * @param {number} start
 * @param {number} len
 * @param {string[] | undefined} b
 */
function sameFieldSlice(buf, start, len, b) {
	if (b === undefined || len !== b.length) return false;
	for (let i = 0; i < len; i++) if (buf[start + i] !== b[i]) return false;
	return true;
}

/**
 * Capture all fields before looking up the baseline. Getters can send
 * another frame synchronously, including one for this same entity.
 * @param {ReturnType<typeof createPlanSlot>} slot
 * @param {Record<string, any>} state
 */
function captureFields(slot, state) {
	const buf = buffers.pop() ?? { keys: [], values: [], numbers: [], size: 0 };
	slot.buffer = buf;
	for (const name in state) {
		if (!Object.hasOwn(state, name)) continue;
		const value = state[name];
		buf.keys[buf.size] = name;
		buf.values[buf.size++] = value;
	}
}

// A small pool shared by all connections keeps the scratch proportional
// to one group in flight. No connection keeps a copy of each entity.
/** @type {Array<{ keys: string[], values: any[], numbers: number[], size: number }>} */
const buffers = [];

function clearFields(slot) {
	const buf = slot.buffer;
	if (buf) {
		if (buf.size <= 256 && buffers.length < 128) {
			for (let i = 0; i < buf.size; i++) {
				buf.keys[i] = '';
				buf.values[i] = undefined;
				buf.numbers[i] = 0;
			}
			buf.size = 0;
			buffers.push(buf);
		}
		slot.buffer = null;
	}
	slot.reads = undefined;
	slot.litBytes = null;
	slot.litOffsets = null;
}

function capturedJSON(slot) {
	const fields = Object.create(null);
	const { size, keys, values } = slot.buffer;
	for (let i = 0; i < size; i++) fields[keys[i]] = values[i];
	return stringifyState('state', fields, slot);
}

/**
 * Classify a captured row against the current baseline. Only the original
 * immutable state is retained by the connection between frames.
 * @param {SmoothEncodeDict} dict
 * @param {string | null} key Null selects the acknowledgement stream.
 * @param {number} valueNodes
 * @param {ReturnType<typeof createPlanSlot>} slot
 * @param {string[]} numBuf
 * @param {string[]} litBuf
 * @param {string[]} remBuf
 */
function planObjectDelta(dict, key, valueNodes, slot, numBuf, litBuf, remBuf) {
	const baseline = key === null ? dict.ackBaseline : dict.baseline.get(key);
	const lastNum = key === null ? dict.ackLastNum : dict.lastNum.get(key);
	const streams = key === null ? undefined : dict.slots.get(key);
	const prev = baseline?.state;
	let unmatched = baseline?.count ?? 0;
	let fields = 0;
	const numStart = numBuf.length;
	const litStart = litBuf.length;
	const remStart = remBuf.length;
	const { size, keys, values, numbers } = slot.buffer;
	const limit = dict.fields.maxEntries;
	let free = limit - (streams?.size ?? 0);
	if (key === null && unmatched + size > limit) {
		for (const _field in dict.ackSlots) free--;
	}
	let lw;
	let litOffsets;
	for (let i = 0; i < size; i++) {
		const k = keys[i];
		const v = values[i];
		if (!isKeptValue(v)) {
			if (key === null && typeof v === 'function' && 'toJSON' in v) throw new TypeError('smooth: acknowledgement requires JSON');
			continue;
		}
		fields++;
		const stream = key === null ? dict.ackSlots[k] : streams?.get(k);
		if (stream !== undefined) {
			unmatched--;
			if (v === stream.prev) continue;
		} else if (prev !== undefined) {
			// A getter on an old row may no longer be readable. Send its
			// current value rather than calling it to compare two frames.
			const old = Object.getOwnPropertyDescriptor(prev, k);
			if (old?.enumerable && isKeptValue(old.value)) {
				unmatched--;
				if (v === old.value) continue;
			}
		}
		if (!k.isWellFormed()) throw new TypeError('smooth: field name requires JSON');
		// The decoder opens streams before it removes retired fields. A new
		// name at capacity travels as a literal, even during a rename.
		if (typeof v === 'number' && Number.isFinite(v) && (stream !== undefined || free > 0)) {
			if (stream === undefined) free--;
			numbers[numBuf.length - numStart] = v;
			numBuf.push(k);
		} else {
			if (lw === undefined) {
				lw = new ByteWriter(16);
				lw.valueNodes = valueNodes;
				litOffsets = [0];
			}
			litBuf.push(k);
			writeValue(lw, v, key === null ? slot : false);
			litOffsets.push(lw.len);
		}
	}
	slot.fieldCount = fields;
	if (unmatched > 0) {
		const present = new Set();
		for (let i = 0; i < size; i++) if (isKeptValue(values[i])) present.add(keys[i]);
		for (const k in prev) {
			if (present.has(k)) continue;
			const old = Object.getOwnPropertyDescriptor(prev, k);
			if (old?.enumerable && (old.get || isKeptValue(old.value))) remBuf.push(k);
		}
	}
	const numEnd = numBuf.length;
	const numCount = numEnd - numStart;
	let same = false;
	if (prev !== undefined && numCount > 0 && lastNum && litBuf.length === litStart && remBuf.length === remStart) {
		same = sameFieldSlice(numBuf, numStart, numCount, lastNum);
		// If a moving integer paused for one tick, a ten-bit stop can
		// cost less than spelling out a new set of field references.
		// A second tick at rest retires it from the moving set.
		if (!same && streams && lastNum.length > numCount && (lastNum.length - numCount) * 10 < (numCount + 3) * 8) {
			let j = numEnd - 1;
			let i = lastNum.length - 1;
			for (; i >= 0; i--) {
				if (j >= numStart && numBuf[j] === lastNum[i]) j--;
				else {
					const stream = streams.get(lastNum[i]);
					if (stream?.mode !== 'int' || !stream.prevDelta || stream.prevDelta < -63 || stream.prevDelta > 64) break;
				}
			}
			if (i < 0 && j < numStart) {
				same = true;
				j = numCount - 1;
				for (i = lastNum.length - 1; i >= 0; i--) {
					numbers[i] = j >= 0 && numBuf[numStart + j] === lastNum[i] ? numbers[j--] : streams.get(lastNum[i]).prev;
				}
			}
		}
	}
	slot.same = same;
	slot.numStart = numStart;
	slot.numEnd = same ? numStart : numEnd;
	slot.litStart = litStart;
	slot.litEnd = litBuf.length;
	slot.remStart = remStart;
	slot.remEnd = remBuf.length;
	slot.litBytes = lw?.take() ?? null;
	slot.litOffsets = litOffsets ?? null;
	slot.valueNodes = lw?.valueNodes ?? valueNodes;
}

/**
 * A later callback changed this connection. Recover nested literal values
 * from the already encoded bytes so replanning does not run getters twice.
 */
function restoreLiterals(slot, litBuf) {
	if (slot.litBytes) {
		const reader = new ByteReader(slot.litBytes);
		for (let i = slot.litStart; i < slot.litEnd; i++) {
			slot.buffer.values[slot.buffer.keys.indexOf(litBuf[i])] = readValue(reader);
		}
	}
}

/**
 * Write one planned delta body - keyref plus the byte-aligned head - into `w`,
 * stream the numeric values into `bw`, and advance the key's delta state
 * (baseline, slots, remembered numeric set). A repeat-set plan writes no field
 * list at all. Shared by the single-frame delta ops and the batch entries.
 *
 * @param {import('../../runtime/wire.js').ByteWriter} w
 * @param {import('../../runtime/wire-bits.js').BitWriter} bw
 * @param {SmoothEncodeDict} dict
 * @param {string} key
 * @param {Record<string, any>} s
 * @param {ReturnType<typeof createPlanSlot>} plan
 * @param {string[]} numBuf
 * @param {string[]} litBuf
 * @param {string[]} remBuf
 * @returns {boolean} true when numeric bits were written to `bw`
 */
function writeDeltaBody(w, bw, dict, key, s, plan, numBuf, litBuf, remBuf) {
	dict.writeKey(w, key);
	/** @type {string[]} */
	let numList;
	let numStart;
	let numCount;
	if (plan.same) {
		numList = /** @type {string[]} */ (dict.lastNum.get(key));
		numStart = 0;
		numCount = numList.length;
	} else {
		numList = numBuf;
		numStart = plan.numStart;
		numCount = plan.numEnd - numStart;
		const litStart = plan.litStart;
		const litCount = plan.litEnd - litStart;
		const remStart = plan.remStart;
		const remCount = plan.remEnd - remStart;
		w.varint(numCount);
		for (let i = 0; i < numCount; i++) dict.fields.writeKey(w, numBuf[numStart + i]);
		w.varint(litCount);
		for (let i = 0; i < litCount; i++) {
			dict.fields.writeKey(w, litBuf[litStart + i]);
			w.bytes(/** @type {Uint8Array} */ (plan.litBytes).subarray(
				/** @type {number[]} */ (plan.litOffsets)[i],
				/** @type {number[]} */ (plan.litOffsets)[i + 1]
			));
		}
		w.varint(remCount);
		for (let i = 0; i < remCount; i++) dict.fields.writeKey(w, remBuf[remStart + i]);
	}
	// Per-(key,field) numeric slots for the temporal streams.
	let keySlots = dict.slots.get(key);
	if (numCount > 0) {
		if (keySlots === undefined) {
			keySlots = new Map();
			dict.slots.set(key, keySlots);
		}
		for (let i = 0; i < numCount; i++) {
			const k = numList[numStart + i];
			let slot = keySlots.get(k);
			if (slot === undefined) {
				slot = createStreamSlot();
				keySlots.set(k, slot);
			}
			const v = plan.buffer.numbers[i];
			// Normalize -0 to 0 so the stream matches the JSON / value-codec
			// round trip (JSON has no negative zero).
			writeSmoothValue(bw, slot, v === 0 ? 0 : v);
		}
	}
	// A field that left the numeric stream (sent as a literal now, or removed)
	// drops its slot so a later numeric value first-sights. A repeat-set frame
	// by definition has neither.
	if (keySlots !== undefined && !plan.same) {
		for (let i = plan.litStart; i < plan.litEnd; i++) keySlots.delete(litBuf[i]);
		for (let i = plan.remStart; i < plan.remEnd; i++) keySlots.delete(remBuf[i]);
	}
	// Advance the baseline only after the whole body is built - the freeze
	// discipline the stamp and key dicts keep. Store the state reference
	// itself: the next frame's reference-inequality reads it.
	const baseline = dict.baseline.get(key);
	if (baseline === undefined) dict.baseline.set(key, { state: s, count: plan.fieldCount });
	else {
		baseline.state = s;
		baseline.count = plan.fieldCount;
	}
	if (!plan.same) {
		let savedNum = dict.lastNum.get(key);
		if (savedNum === undefined) {
			savedNum = new Array(numCount);
			for (let i = 0; i < numCount; i++) savedNum[i] = numBuf[numStart + i];
			dict.lastNum.set(key, savedNum);
		} else {
			savedNum.length = numCount;
			for (let i = 0; i < numCount; i++) savedNum[i] = numBuf[numStart + i];
		}
	}
	return numCount > 0;
}

/**
 * Write the `OP_ACK` header: `[OP_ACK][ackFlags][id][t]`.
 *
 * @param {import('../../runtime/wire.js').ByteWriter} w
 * @param {number} sub
 * @param {number} id
 * @param {number} t
 * @param {SmoothEncodeDict} dict
 */
function writeAckHeader(w, sub, id, t, dict) {
	const idDelta = dict.lastAckId >= 0 && id >= dict.lastAckId;
	const tDelta = dict.lastAckT !== null && Math.abs(t - dict.lastAckT) <= MAX_ZIGZAG_DELTA;
	const flags = (idDelta ? ACK_FLAG_ID_DELTA : 0) | (tDelta ? ACK_FLAG_T_DELTA : 0) | ((sub & 0x07) << 2);
	w.u8(OP_ACK);
	w.u8(flags);
	w.varint(idDelta ? id - dict.lastAckId : id);
	w.varint(tDelta ? zigzagEncode(t - /** @type {number} */ (dict.lastAckT)) : t);
}

/**
 * Pure O(1) predicate mirroring {@link encodeSmooth}'s event/shape dispatch:
 * returns `false` only when `encodeSmooth(event, data, state)` is guaranteed
 * to return `null` for EVERY connection state (regardless of `schemaVersion`
 * or dictionary state). Lets `publishWire` / `publishWireBatch` bypass the
 * per-connection stateful walk for declined events (e.g. discrete `'event'`
 * or `'sync'` frames) and fan out via a single native JSON publish instead.
 *
 * @param {string} event
 * @param {unknown} data
 * @returns {boolean}
 */
export function canEncodeSmooth(event, data) {
	try {
		switch (event) {
			case 'update':
				return Boolean(data) && typeof /** @type {any} */ (data).key === 'string' && /** @type {any} */ (data).data !== undefined;
			case 'update-batch': {
				const u = data && Array.isArray(/** @type {any} */ (data).updates) ? /** @type {any} */ (data).updates : null;
				return u !== null && u.length > 0 && u.length <= UPDATE_BATCH_MAX;
			}
			case 'ack': {
				const d = /** @type {any} */ (data);
				if (!d || typeof d.id !== 'number' || !Number.isSafeInteger(d.id) || d.id < 0) return false;
				if (typeof d.t !== 'number' || !Number.isFinite(d.t) || d.t < 0) return false;
				return Number.isSafeInteger(Math.floor(d.t));
			}
			case 'remove':
				return Boolean(data) && typeof /** @type {any} */ (data).key === 'string';
			default:
				return false;
		}
	} catch {
		return false;
	}
}

let spareWriter;

/**
 * Encode a smooth wire event into a codec payload.
 *
 * @param {string} event - 'update' | 'update-batch' | 'ack' | 'remove'
 *   (anything else declines)
 * @param {any} data - the same value the JSON envelope would carry
 * @param {SmoothEncodeDict} [state] - per-connection dictionary; without one
 *   every frame declines to JSON (the smooth wire is dictionary-only).
 * @returns {Uint8Array | null} payload bytes, or null to fall back to JSON
 */
export function encodeSmooth(event, data, state) {
	// Public calls own their payload. Borrow the backing store only until
	// take() copies the frame, including when a getter sends a nested frame.
	const writer = spareWriter ?? new ByteWriter(128);
	spareWriter = undefined;
	try {
		return encodeSmoothInto(event, data, state, writer);
	} finally {
		if (writer._buf.length <= 65536 && (writer.bits?.bytes.length ?? 0) <= 65536) {
			writer.len = 0;
			writer.valueNodes = 0;
			spareWriter = writer;
		}
	}
}

/**
 * @param {string} event
 * @param {any} data
 * @param {SmoothEncodeDict} [state]
 * @param {import('../../runtime/wire.js').ByteWriter} [scratch] Borrowed only for a synchronous native send.
 * @param {((state: any) => Uint8Array | null) | null} [encodeBinary] State encoder for this publish.
 */
export function encodeSmoothInto(event, data, state, scratch, encodeBinary = state?.encodeBinary) {
	const dict = state != null && state.schemaVersion === SMOOTH_SCHEMA_VERSION ? state : null;
	if (!dict) return null;
	try {
		dict.beginFrame();
		const frameClock = dict.clock;
		switch (event) {
			case 'update': {
				const key = data?.key;
				if (typeof key !== 'string' || !key.isWellFormed()) return null;
				if (!(dict.maxEntries >= 1)) return null;
				const s = data.data;
				if (s === undefined) return null;
				if (typeof encodeBinary === 'function') {
					const bin = encodeBinary(s);
					if (bin instanceof Uint8Array) {
						if (bin.byteLength > MAX_BINARY_STATE_BYTES) return null;
						if (bin.byteLength > 0) {
							const w = scratch ?? new ByteWriter(24 + bin.byteLength);
							w.u8(OP_STATE_BINARY);
							writeDeltaStamp(w, dict);
							dict.writeKey(w, key);
							w.varint(bin.byteLength);
							w.bytes(bin);
							return w.take();
						}
					}
				}
				const xy = readXY(s);
				if (xy && !('fallback' in xy)) {
					const w = scratch ?? new ByteWriter(24);
					w.u8(OP_XY);
					writeDeltaStamp(w, dict);
					dict.writeKey(w, key);
					w.f32(xy.x);
					w.f32(xy.y);
					return w.take();
				}
				if (s !== null && typeof s === 'object' && !Array.isArray(s)) {
					// Field delta. Split the changed fields into NUMERIC (a temporal
					// value stream, bit-packed in a trailing block) and LITERAL (the
					// JSON-faithful value codec, inline), plus the fields that dropped
					// out. A field is "changed" by reference-inequality (a functional
					// update makes a changed value a new reference, the same contract
					// the authority's change detection rests on), so unchanged fields
					// cost nothing and the reconstruction is byte-identical to the
					// full-state round trip. When the numeric set repeats the key's
					// previous delta frame with no literals and no removals (steady
					// motion), the repeat-set op elides the field list entirely.
					const reuse = !dict._planning && dict._numBuf !== undefined;
					const numBuf = reuse ? dict._numBuf : [];
					const litBuf = reuse ? dict._litBuf : [];
					const remBuf = reuse ? dict._remBuf : [];
					const plan = reuse ? dict._singlePlan : createPlanSlot();
					if (reuse) dict._planning = true;
					try {
						try {
							captureFields(plan, xy ? xy.fallback : s);
							planObjectDelta(dict, key, 0, plan, numBuf, litBuf, remBuf);
						} catch {
							// A literal the value codec cannot carry: JSON fallback with
							// every dictionary untouched (planDelta is read-only).
							return null;
						}
						const time = dict.timeSource() ?? NaN;
						if (dict.clock !== frameClock) {
							dict.beginFrame();
							restoreLiterals(plan, litBuf);
							numBuf.length = litBuf.length = remBuf.length = 0;
							const clock = dict.clock;
							planObjectDelta(dict, key, 0, plan, numBuf, litBuf, remBuf);
							if (dict.clock !== clock) return null;
						}
						dict.fields.beginFrame();
						const w = scratch ?? new ByteWriter(32);
						w.u8(plan.same ? OP_STATE_DELTA_SAME : OP_STATE_DELTA);
						writeDeltaStamp(w, dict, time);
						const bw = bitWriterFor(scratch);
						const hasBits = writeDeltaBody(w, bw, dict, key, s, plan, numBuf, litBuf, remBuf);
						if (hasBits) bw.appendTo(w);
						return w.take();
					} finally {
						if (reuse) {
							numBuf.length = 0;
							litBuf.length = 0;
							remBuf.length = 0;
							clearFields(plan);
							dict._planning = false;
						}
					}
				}
				// Array / primitive / null state: the full JSON encoding. Serialize
				// before the stamp is written or any key interned, so a
				// non-serializable state falls back to JSON with the dict and stamp
				// state untouched. Does not join the delta chain (baseline frozen).
				const json = JSON.stringify(s);
				if (typeof json !== 'string') return null;
				const w = scratch ?? new ByteWriter(32 + json.length);
				w.u8(OP_STATE);
				writeDeltaStamp(w, dict);
				dict.writeKey(w, key);
				w.str(json);
				return w.take();
			}
			case 'update-batch': {
				// One tick's updates in one frame. Two passes: EVERY entry is
				// validated and planned (throw-capable work included: literal
				// pre-serialization, full-state JSON.stringify, encodeBinary) before
				// the first dictionary mutation, so a rejected batch returns null
				// with both ends' state untouched and the caller can fall back to
				// the per-entity path, which has per-entity fallback. One entry per
				// key (the decoder applies entries in order against shared per-key
				// state); a duplicate rejects the batch.
				const u = data?.updates;
				const count = Array.isArray(u) ? u.length : 0;
				if (count === 0 || count > UPDATE_BATCH_MAX || !(count <= dict.maxEntries)) return null;
				const reuse = !dict._planning && dict._numBuf !== undefined;
				const numBuf = reuse ? dict._numBuf : [];
				const litBuf = reuse ? dict._litBuf : [];
				const remBuf = reuse ? dict._remBuf : [];
				// A pair needs one string comparison. Filling and clearing a Set
				// for it would allocate a new hash table on every tick.
				const seen = count > 2 ? (reuse ? dict._seen : new Set()) : null;
				let firstKey;
				const plans = reuse ? dict._planPool : new Array(count);
				if (reuse) dict._planning = true;
				let plannedCount = 0;
				try {
					let valueNodes = 0;
					for (let i = 0; i < count; i++) {
						const e = u[i];
						const key = e?.key;
						if (typeof key !== 'string' || !key.isWellFormed()) return null;
						if (seen !== null) {
							if (seen.has(key)) return null;
							seen.add(key);
						} else if (i === 0) firstKey = key;
						else if (firstKey === key) return null;
						let slot = plans[i];
						if (slot === undefined) {
							slot = createPlanSlot();
							plans[i] = slot;
						}
						// Pin getter results across validation, planning and assembly.
						slot.key = key;
						plannedCount = i + 1;
						if (e.remove === true) {
							slot.sub = OP_REMOVE;
							continue;
						}
						const s = e.data;
						if (s === undefined) return null;
						if (typeof encodeBinary === 'function') {
							const bin = encodeBinary(s);
							if (bin instanceof Uint8Array) {
								if (bin.byteLength > MAX_BINARY_STATE_BYTES) return null;
								if (bin.byteLength > 0) {
									slot.sub = OP_STATE_BINARY;
									// The next callback may refill the same binary scratch buffer
									// before the planned batch reaches the writer.
									slot.bin = new Uint8Array(bin);
									continue;
								}
							}
						}
						slot.state = s;
						const xy = readXY(s, slot);
						if (xy && !('fallback' in xy)) {
							slot.sub = OP_XY;
							continue;
						}
						if (s !== null && typeof s === 'object' && !Array.isArray(s)) {
							captureFields(slot, xy ? xy.fallback : s);
							planObjectDelta(dict, key, valueNodes, slot, numBuf, litBuf, remBuf);
							valueNodes = slot.valueNodes;
							slot.sub = slot.same ? OP_STATE_DELTA_SAME : OP_STATE_DELTA;
							continue;
						}
						const json = JSON.stringify(s);
						if (typeof json !== 'string') return null;
						slot.sub = OP_STATE;
						slot.json = json;
					}
					const time = dict.timeSource() ?? NaN;
					if (dict.clock !== frameClock) {
						dict.beginFrame();
						const clock = dict.clock;
						for (let i = 0; i < count; i++) {
							const p = plans[i];
							if (p.sub === OP_STATE_DELTA || p.sub === OP_STATE_DELTA_SAME) restoreLiterals(p, litBuf);
						}
						numBuf.length = litBuf.length = remBuf.length = 0;
						valueNodes = 0;
						for (let i = 0; i < count; i++) {
							const p = plans[i];
							if (p.sub !== OP_STATE_DELTA && p.sub !== OP_STATE_DELTA_SAME) continue;
							planObjectDelta(dict, p.key, valueNodes, p, numBuf, litBuf, remBuf);
							valueNodes = p.valueNodes;
							p.sub = p.same ? OP_STATE_DELTA_SAME : OP_STATE_DELTA;
						}
						if (dict.clock !== clock) return null;
					}
					// Pin every already-interned key in this batch to the current frame
					// clock before any allocation runs so a new key in Pass 2 can never
					// evict a later key in the same batch whose delta was planned in Pass 1.
					if (dict.byKey.size + count > dict.maxEntries) {
						for (let i = 0; i < count; i++) dict.touch(plans[i].key);
					}
					// Assembly: shared stamp, then per entry a sub-op byte + keyref +
					// that op's byte-aligned head; every entity's numeric values ride
					// ONE trailing bit block in entry order.
					dict.fields.beginFrame();
					const w = scratch ?? new ByteWriter(64);
					w.u8(OP_UPDATE_BATCH);
					writeDeltaStamp(w, dict, time);
					w.varint(count);
					const bw = bitWriterFor(scratch);
					let anyBits = false;
					for (let i = 0; i < count; i++) {
						const p = plans[i];
						const key = p.key;
						w.u8(p.sub);
						if (p.sub === OP_REMOVE) {
							dict.writeKey(w, key);
							dict.baseline.delete(key);
							dict.slots.delete(key);
							dict.lastNum.delete(key);
							continue;
						}
						if (p.sub === OP_STATE_BINARY) {
							dict.writeKey(w, key);
							const bin = /** @type {Uint8Array} */ (p.bin);
							w.varint(bin.byteLength);
							w.bytes(bin);
							continue;
						}
						if (p.sub === OP_XY) {
							dict.writeKey(w, key);
							w.f32(p.x);
							w.f32(p.y);
							continue;
						}
						if (p.sub === OP_STATE) {
							dict.writeKey(w, key);
							w.str(/** @type {string} */ (p.json));
							continue;
						}
						if (writeDeltaBody(w, bw, dict, key, p.state, p, numBuf, litBuf, remBuf)) anyBits = true;
					}
					if (anyBits) bw.appendTo(w);
					return w.take();
				} finally {
					if (reuse) {
						if (seen !== null) seen.clear();
						if (numBuf.length) numBuf.length = 0;
						if (litBuf.length) litBuf.length = 0;
						if (remBuf.length) remBuf.length = 0;
						for (let i = 0; i < plannedCount; i++) {
							const slot = plans[i];
							slot.key = '';
							slot.state = null;
							clearFields(slot);
							slot.json = null;
							slot.bin = null;
						}
						dict._planning = false;
					}
				}
			}
			case 'ack': {
				const id = data?.id;
				if (!Number.isSafeInteger(id) || id < 0) return null;
				const time = data.t;
				if (!Number.isFinite(time) || time < 0) return null;
				const t = Math.floor(time);
				if (!Number.isSafeInteger(t)) return null;
				const s = data.state;
				let json;
				if (typeof encodeBinary === 'function' && s !== undefined) {
					const bin = encodeBinary(s);
					if (bin instanceof Uint8Array) {
						if (bin.byteLength > MAX_BINARY_STATE_BYTES) return null;
						if (bin.byteLength > 0) {
							const w = scratch ?? new ByteWriter(16 + bin.byteLength);
							writeAckHeader(w, ACK_SUB_BINARY, id, t, dict);
							w.varint(bin.byteLength);
							w.bytes(bin);
							dict.lastAckId = id;
							dict.lastAckT = t;
							return w.take();
						}
					}
				}
				const xy = readXY(s);
				if (xy && !('fallback' in xy)) {
					const w = scratch ?? new ByteWriter(20);
					writeAckHeader(w, ACK_SUB_XY, id, t, dict);
					w.f32(xy.x);
					w.f32(xy.y);
					dict.lastAckId = id;
					dict.lastAckT = t;
					return w.take();
				}
				if (s !== null && typeof s === 'object' && !Array.isArray(s) && !stateNeedsJSON(s)) {
					const reuse = !dict._planning && dict._numBuf !== undefined;
					const numBuf = reuse ? dict._numBuf : [];
					const litBuf = reuse ? dict._litBuf : [];
					const remBuf = reuse ? dict._remBuf : [];
					const plan = reuse ? dict._singlePlan : createPlanSlot();
					if (reuse) dict._planning = true;
					let planned = false;
					try {
						captureFields(plan, xy ? xy.fallback : s);
						try {
							planObjectDelta(dict, null, 0, plan, numBuf, litBuf, remBuf);
							if (dict.clock !== frameClock) {
								restoreLiterals(plan, litBuf);
								numBuf.length = litBuf.length = remBuf.length = 0;
								const clock = dict.clock;
								planObjectDelta(dict, null, 0, plan, numBuf, litBuf, remBuf);
								if (dict.clock !== clock) return null;
							}
							planned = true;
						} catch {
							json = capturedJSON(plan);
						}
						if (planned) {
							dict.fields.beginFrame();
							const w = scratch ?? new ByteWriter(32);
							writeAckHeader(w, ACK_SUB_DELTA, id, t, dict);
							w.u8(plan.same ? 1 : 0);
							/** @type {string[]} */
							let numList;
							let numStart;
							let numCount;
							if (plan.same) {
								numList = /** @type {string[]} */ (dict.ackLastNum);
								numStart = 0;
								numCount = numList.length;
							} else {
								numList = numBuf;
								numStart = plan.numStart;
								numCount = plan.numEnd - numStart;
								const litStart = plan.litStart;
								const litCount = plan.litEnd - litStart;
								const remStart = plan.remStart;
								const remCount = plan.remEnd - remStart;
								w.varint(numCount);
								for (let i = 0; i < numCount; i++) dict.fields.writeKey(w, numBuf[numStart + i]);
								w.varint(litCount);
								for (let i = 0; i < litCount; i++) {
									dict.fields.writeKey(w, litBuf[litStart + i]);
									w.bytes(/** @type {Uint8Array} */ (plan.litBytes).subarray(
										/** @type {number[]} */ (plan.litOffsets)[i],
										/** @type {number[]} */ (plan.litOffsets)[i + 1]
									));
								}
								w.varint(remCount);
								for (let i = 0; i < remCount; i++) dict.fields.writeKey(w, remBuf[remStart + i]);
							}
							const ackSlots = dict.ackSlots;
							if (numCount > 0) {
								const bw = bitWriterFor(scratch);
								for (let i = 0; i < numCount; i++) {
									const k = numList[numStart + i];
									let slot = ackSlots[k];
									if (slot === undefined) {
										slot = createStreamSlot();
										ackSlots[k] = slot;
									}
									const v = plan.buffer.numbers[i];
									writeSmoothValue(bw, slot, v === 0 ? 0 : v);
								}
								bw.appendTo(w);
							}
							if (!plan.same) {
								for (let i = plan.litStart; i < plan.litEnd; i++) delete ackSlots[litBuf[i]];
								for (let i = plan.remStart; i < plan.remEnd; i++) delete ackSlots[remBuf[i]];
								const savedNum = dict.ackLastNum ?? [];
								savedNum.length = numCount;
								for (let i = 0; i < numCount; i++) savedNum[i] = numBuf[numStart + i];
								dict.ackLastNum = savedNum;
							}
							dict.ackBaseline = { state: s, count: plan.fieldCount };
							dict.lastAckId = id;
							dict.lastAckT = t;
							return w.take();
						}
					} finally {
						if (reuse) {
							numBuf.length = 0;
							litBuf.length = 0;
							remBuf.length = 0;
							clearFields(plan);
							dict._planning = false;
						}
					}
				} else if (s === null || typeof s !== 'object' || Array.isArray(s)) {
					// Non-object state (array / primitive / null): compact wire-value (zero JSON).
					const w = scratch ?? new ByteWriter(40);
					const start = w.len;
					const nodes = w.valueNodes;
					const capture = {};
					try {
						writeAckHeader(w, ACK_SUB_VALUE, id, t, dict);
						const body = w.len;
						writeValue(w, s === undefined ? null : s, capture);
						if (dict.clock !== frameClock) {
							const payload = w._buf.slice(body, w.len);
							w.len = start;
							writeAckHeader(w, ACK_SUB_VALUE, id, t, dict);
							w.bytes(payload);
						}
						dict.lastAckId = id;
						dict.lastAckT = t;
						return w.take();
					} catch {
						// Rewind before writing the JSON form into the same borrowed buffer.
						w.len = start;
						w.valueNodes = nodes;
						json = stringifyState('state', s === undefined ? null : s, capture);
					}
				}
				if (json === undefined) json = stringifyState('state', s === undefined ? null : s);
				if (typeof json !== 'string') return null;
				const w = scratch ?? new ByteWriter(24 + json.length);
				writeAckHeader(w, ACK_SUB_JSON, id, t, dict);
				w.str(json);
				dict.lastAckId = id;
				dict.lastAckT = t;
				return w.take();
			}
			case 'remove': {
				const key = data?.key;
				if (typeof key !== 'string' || !key.isWellFormed()) return null;
				const w = scratch ?? new ByteWriter(16);
				w.u8(OP_REMOVE);
				dict.writeKey(w, key);
				// A departed entity leaves the delta chain: a re-appearing key is
				// first-sight again. Both ends clear from the same REMOVE frame.
				dict.baseline.delete(key);
				dict.slots.delete(key);
				dict.lastNum.delete(key);
				return w.take();
			}
			default:
				return null;
		}
	} catch {
		// Any encode failure falls back to JSON for this frame rather than
		// throwing into publish.
		return null;
	}
}

/**
 * True when a `BitReader` has consumed the entire buffer with zero trailing
 * bytes and zero non-zero padding bits in the final partial byte.
 * @param {import('../../runtime/wire-bits.js').BitReader} br
 */
function isBitReaderExactEnd(br) {
	if (br._byte + (br._bit > 0 ? 1 : 0) !== br._buf.length) return false;
	if (br._bit > 0 && (br._buf[br._byte] & ((1 << (8 - br._bit)) - 1)) !== 0) return false;
	return true;
}

/**
 * Read one field-delta head (numeric field names, literal field/value pairs,
 * removed field names) off the byte-aligned section. Returns null on a keyref
 * desync. Shared by the single delta frame and the batch entries; the numeric
 * VALUES ride a bit block the caller hands to {@link applyDeltaEntry}.
 * When `stagedFields` is supplied, `KEY-ASSIGN` bindings on `dict.fields` are
 * staged rather than mutating `dict.fields` immediately.
 * @param {import('../../runtime/wire.js').ByteReader} r
 * @param {SmoothDecodeDict} dict
 * @param {{ byId: Record<number, string>, list: Array<number | string>, addedCount: number }} [stagedFields]
 */
function readDeltaHead(r, dict, stagedFields) {
	const readFieldKey = stagedFields !== undefined
		? () => readStagedKey(r, dict.fields, stagedFields)
		: () => dict.fields.readKey(r);
	const nNum = r.varint();
	if (!Number.isSafeInteger(nNum) || nNum > r.remaining) return null;
	const numFields = [];
	for (let i = 0; i < nNum; i++) {
		const fname = readFieldKey();
		if (fname === null) return null;
		numFields.push(fname);
	}
	const nLit = r.varint();
	if (!Number.isSafeInteger(nLit) || nLit > r.remaining / 2) return null;
	const litPairs = [];
	for (let i = 0; i < nLit; i++) {
		const fname = readFieldKey();
		if (fname === null) return null;
		litPairs.push([fname, readValue(r)]);
	}
	const nRem = r.varint();
	if (!Number.isSafeInteger(nRem) || nRem > r.remaining) return null;
	const remFields = [];
	for (let i = 0; i < nRem; i++) {
		const fname = readFieldKey();
		if (fname === null) return null;
		remFields.push(fname);
	}
	return { numFields, litPairs, remFields };
}

/**
 * Set one decoded field on a reconstructed state. A '__proto__' field name is
 * defined as an OWN DATA property - matching JSON.parse, whose reconstruction
 * the field delta must stay byte-identical to - rather than assigned through
 * the inherited setter, which would replace the object's prototype with
 * wire-controlled data instead of creating the field.
 * @param {Record<string, any>} out
 * @param {string} field
 * @param {any} value
 */
function setDecodedField(out, field, value) {
	if (field === '__proto__') {
		Object.defineProperty(out, field, { value, enumerable: true, writable: true, configurable: true });
	} else {
		out[field] = value;
	}
}

/**
 * Apply one decoded field-delta entry: reconstruct the state from the key's
 * baseline plus the head, pull the numeric values off `br`, and advance the
 * key's delta state (baseline, slots, remembered numeric set). A fresh object
 * each frame (never the one handed to the consumer last time), so a
 * downstream reader mutating a frame cannot corrupt the reconstruction basis.
 * @param {SmoothDecodeDict} dict
 * @param {string} key
 * @param {ReturnType<typeof readDeltaHead>} head
 * @param {import('../../runtime/wire-bits.js').BitReader | null} br
 */
function applyDeltaEntry(dict, key, head, br) {
	const maxKeys = dict.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxFields = dict.fields?.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const prev = dict.baseline.get(key);
	if (prev === undefined && !(dict.baseline.size < maxKeys)) {
		throw new RangeError('wire: smooth baseline capacity exceeded');
	}
	if (!dict.lastNum.has(key) && !(dict.lastNum.size < maxKeys)) {
		throw new RangeError('wire: smooth delta history capacity exceeded');
	}
	let keySlots = dict.slots.get(key);
	if (head.numFields.length > 0 && keySlots === undefined && !(dict.slots.size < maxKeys)) {
		throw new RangeError('wire: smooth stream slots capacity exceeded');
	}
	const out = prev === undefined ? {} : { ...prev };
	for (let i = 0; i < head.litPairs.length; i++) setDecodedField(out, head.litPairs[i][0], head.litPairs[i][1]);
	for (let i = 0; i < head.remFields.length; i++) delete out[head.remFields[i]];
	if (head.numFields.length > 0) {
		if (keySlots === undefined) {
			keySlots = new Map();
			dict.slots.set(key, keySlots);
		}
		for (let i = 0; i < head.numFields.length; i++) {
			const f = head.numFields[i];
			let slot = keySlots.get(f);
			if (slot === undefined) {
				if (!(keySlots.size < maxFields)) {
					throw new RangeError('wire: smooth field stream slots capacity exceeded');
				}
				slot = createStreamSlot();
				keySlots.set(f, slot);
			}
			setDecodedField(out, f, readSmoothValue(br, slot));
		}
	}
	if (keySlots !== undefined) {
		numericOrders.delete(keySlots);
		for (let i = 0; i < head.litPairs.length; i++) keySlots.delete(head.litPairs[i][0]);
		for (let i = 0; i < head.remFields.length; i++) keySlots.delete(head.remFields[i]);
	}
	dict.lastNum.set(key, head.numFields);
	dict.baseline.set(key, out);
	return out;
}

/**
 * Apply one repeat-set entry: the field list is the key's remembered numeric
 * set from its previous delta frame. Null (a dropped frame) when the mirror
 * state is missing - a desync this connection heals from on reconnect. The
 * slot presence is verified for EVERY field before the first bit is read, so
 * a rejected entry leaves the stream slots untouched.
 * @param {SmoothDecodeDict} dict
 * @param {string} key
 * @param {import('../../runtime/wire-bits.js').BitReader} br
 */
function applySameEntry(dict, key, br) {
	const fields = dict.lastNum.get(key);
	if (fields === undefined || fields.length === 0) return null;
	const prev = dict.baseline.get(key);
	if (prev === undefined) return null;
	const keySlots = dict.slots.get(key);
	if (keySlots === undefined) return null;
	for (let i = 0; i < fields.length; i++) {
		if (keySlots.get(fields[i]) === undefined) return null;
	}
	const out = { ...prev };
	for (let i = 0; i < fields.length; i++) {
		const slot = keySlots.get(fields[i]);
		setDecodedField(out, fields[i], readSmoothValue(br, slot));
	}
	dict.baseline.set(key, out);
	return out;
}

let spareUndo;

// Known stream maps keep their last resolved field order. Key changes
// and general groups invalidate it before a stream can be replaced.
const numericOrders = /* @__PURE__ */ new WeakMap();

/**
 * The steady stream has known ids and only numeric changes. With no
 * dictionary assignments, removals or new fields we need to stage just
 * the affected streams and states. Return undefined for a general frame,
 * null for a malformed payload. Neither path commits provisional values.
 * @param {ByteReader} r
 * @param {SmoothDecodeDict} dict
 * @param {number} count
 */
function readNumericBatch(r, dict, count) {
	const rows = new Array(count);
	const updates = new Array(count);
	const seen = {};
	for (let i = 0; i < count; i++) {
		const sub = r.u8();
		if (sub !== OP_STATE_DELTA && sub !== OP_STATE_DELTA_SAME) return;
		const ref = r.varint();
		if (ref < 2) return;
		const key = dict.byId.get(ref - 2);
		if (key === undefined) return;
		const base = dict.baseline.get(key);
		const streams = dict.slots.get(key);
		if (base === undefined || streams === undefined) return;
		let order = numericOrders.get(streams);
		if (order === undefined) {
			order = { seen, fields: null, list: [] };
			numericOrders.set(streams, order);
		} else {
			if (order.seen === seen) return;
			order.seen = seen;
		}
		let fields;
		if (sub === OP_STATE_DELTA_SAME) {
			fields = dict.lastNum.get(key);
			if (!fields?.length) return null;
		} else {
			const n = r.varint();
			if (n > r.remaining) return null;
			fields = new Array(n);
			for (let j = 0; j < n; j++) {
				const id = r.varint();
				if (id < 2) return;
				const field = dict.fields.byId.get(id - 2);
				if (field === undefined) return null;
				fields[j] = field;
			}
			if (r.varint() || r.varint()) return;
		}
		if (fields.length > streams.size) return;
		if (order.fields !== fields) {
			order.fields = null;
			const list = order.list;
			list.length = fields.length;
			for (let j = 0; j < fields.length; j++) {
				const stream = streams.get(fields[j]);
				if (stream === undefined) return;
				list[j] = stream;
			}
			order.fields = fields;
		}
		rows[i] = { order, fields, sub };
		updates[i] = { key, data: { ...base } };
	}
	const br = new BitReader(r._buf, r.pos);
	const undo = spareUndo ?? [];
	spareUndo = undefined;
	let used = 0;
	try {
		for (let i = 0; i < count; i++) {
			const { fields, order } = rows[i];
			const data = updates[i].data;
			for (let j = 0; j < fields.length; j++) {
				const f = fields[j];
				const stream = order.list[j];
				undo[used] = cloneStreamSlot(stream, undo[used]);
				used++;
				setDecodedField(data, f, readSmoothValue(br, stream));
			}
		}
		if (!isBitReaderExactEnd(br)) return null;
		for (let i = 0; i < count; i++) {
			const { key, data } = updates[i];
			dict.baseline.set(key, data);
			if (rows[i].sub === OP_STATE_DELTA) dict.lastNum.set(key, rows[i].fields);
		}
		used = 0;
		return updates;
	} finally {
		// If we leave early restore even the last partial stream. The
		// first snapshot of a repeated field is its original state.
		if (used) {
			let at = 0;
			for (let i = 0; at < used; i++) {
				const list = rows[i].order.list;
				for (let j = Math.min(used - at, list.length) - 1; j >= 0; j--) cloneStreamSlot(undo[at + j], list[j]);
				at += list.length;
			}
		}
		if (undo.length <= 1024) spareUndo = undo;
	}
}

/**
 * Decode a smooth codec payload back into the `{ event, data }` shape the
 * JSON path would have dispatched. Returns null on an unknown opcode, an
 * unknown schema version, a dictionary desync, or a truncated / malformed
 * frame (the frame is then dropped). Update frames additionally carry their
 * server stamp as `t` on the returned object - the additive field the
 * interpolation ingest reads; ack frames carry `t` inside the data,
 * mirroring the JSON form. A batch frame decodes to ONE
 * `{ event: 'update-batch', data: { updates }, t }` envelope; the client
 * channel splits it back into per-entity updates sharing the stamp.
 *
 * @param {Uint8Array} payload - codec bytes (frame header already stripped)
 * @param {SmoothDecodeDict} [state] - per-connection dictionary, required.
 * @param {number} [schemaVersion] - the frame's 1-byte schema version.
 * @param {{ decodeBinary?: ((bytes: Uint8Array) => any) | null }} [options]
 * @returns {{ event: string, data: any, t?: number } | null}
 */
export function decodeSmooth(payload, state, schemaVersion, options) {
	const dict = state != null && state.byId instanceof Map ? state : null;
	if (!dict) return null;
	const version = schemaVersion !== undefined
		? schemaVersion
		: (typeof dict.schemaVersion === 'number' ? dict.schemaVersion : SMOOTH_SCHEMA_VERSION);
	if (version !== SMOOTH_SCHEMA_VERSION) return null;
	if (dict.schemaVersion !== undefined && dict.schemaVersion !== null && dict.schemaVersion !== version) return null;
	const decodeBinary = options?.decodeBinary !== undefined ? options.decodeBinary : dict.decodeBinary;
	const pinVersion = dict.schemaVersion === null;
	/** @param {{ event: string, data: any, t?: number }} res */
	const finish = (res) => {
		if (pinVersion) dict.schemaVersion = version;
		return res;
	};
	try {
		const r = new ByteReader(payload);
		const op = r.u8();
		switch (op) {
			case OP_STATE: {
				const t = readDeltaStamp(r, dict);
				const key = dict.readKey(r);
				if (key === null) return null;
				const data = JSON.parse(r.str());
				return finish({ event: 'update', data: { key, data }, t });
			}
			case OP_STATE_BINARY: {
				if (typeof decodeBinary !== 'function') return null;
				const prevLastT = dict.lastT;
				const t = readDeltaStamp(r, dict);
				dict.lastT = prevLastT;
				const stagedKey = { byId: Object.create(null), list: [], addedCount: 0 };
				const key = readStagedKey(r, dict, stagedKey);
				if (key === null) return null;
				const len = r.varint();
				if (!Number.isSafeInteger(len) || len === 0 || len > MAX_BINARY_STATE_BYTES || len > r.remaining) return null;
				const raw = r.bytes(len);
				if (!r.done) return null;
				const data = decodeBinary(raw);
				dict.lastT = t;
				commitStagedKeys(dict, stagedKey);
				return finish({ event: 'update', data: { key, data }, t });
			}
			case OP_STATE_DELTA: {
				const t = readDeltaStamp(r, dict);
				const key = dict.readKey(r);
				if (key === null) return null;
				const head = readDeltaHead(r, dict);
				if (head === null) return null;
				const br = head.numFields.length > 0 ? new BitReader(r._buf, r.pos) : null;
				const out = applyDeltaEntry(dict, key, head, br);
				return finish({ event: 'update', data: { key, data: out }, t });
			}
			case OP_STATE_DELTA_SAME: {
				const t = readDeltaStamp(r, dict);
				const key = dict.readKey(r);
				if (key === null) return null;
				const out = applySameEntry(dict, key, new BitReader(r._buf, r.pos));
				if (out === null) return null;
				return finish({ event: 'update', data: { key, data: out }, t });
			}
			case OP_UPDATE_BATCH: {

				// OP_UPDATE_BATCH: transactional decode across stamp, entity
				// key dictionary, field dictionary, per-entity baselines/slots,
				// removals, and trailing bit stream exact-end verification.
				const prevLastT = dict.lastT;
				const t = readDeltaStamp(r, dict);
				dict.lastT = prevLastT;
				const count = r.varint();
				if (!Number.isSafeInteger(count) || count === 0 || count > UPDATE_BATCH_MAX || count > r.remaining / 2) return null;
				const start = r.pos;
				const numeric = readNumericBatch(r, dict, count);
				if (numeric === null) return null;
				if (numeric !== undefined) {
					dict.lastT = t;
					return finish({ event: 'update-batch', data: { updates: numeric }, t });
				}
				r.pos = start;
				const stagedKeys = { byId: Object.create(null), list: [], addedCount: 0 };
				const stagedFields = { byId: Object.create(null), list: [], addedCount: 0 };
				const heads = new Array(count);
				let anyBits = false;
				for (let i = 0; i < count; i++) {
					const sub = r.u8();
					const key = readStagedKey(r, dict, stagedKeys);
					if (key === null) return null;
					if (sub === OP_XY) {
						const x = r.f32();
						const y = r.f32();
						if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
						heads[i] = { sub, key, out: { x, y } };
						continue;
					}
					if (sub === OP_STATE) {
						heads[i] = { sub, key, out: JSON.parse(r.str()) };
						continue;
					}
					if (sub === OP_STATE_BINARY) {
						if (typeof decodeBinary !== 'function') return null;
						const len = r.varint();
						if (!Number.isSafeInteger(len) || len === 0 || len > MAX_BINARY_STATE_BYTES || len > r.remaining) return null;
						const raw = r.bytes(len);
						heads[i] = { sub, key, out: decodeBinary(raw) };
						continue;
					}
					if (sub === OP_REMOVE) {
						heads[i] = { sub, key };
						continue;
					}
					if (sub === OP_STATE_DELTA) {
						const head = readDeltaHead(r, dict, stagedFields);
						if (head === null) return null;
						if (head.numFields.length > 0) anyBits = true;
						heads[i] = { sub, key, head };
						continue;
					}
					if (sub === OP_STATE_DELTA_SAME) {
						anyBits = true;
						heads[i] = { sub, key };
						continue;
					}
					return null;
				}
				if (!anyBits && !r.done) return null;
				const br = anyBits ? new BitReader(r._buf, r.pos) : null;
				const maxKeys = dict.maxEntries ?? DEFAULT_MAX_ENTRIES;
				const maxFields = dict.fields?.maxEntries ?? DEFAULT_MAX_ENTRIES;
				// Track keys that `commitStagedKeys(dict, stagedKeys)` will evict so
				// capacity accounting stays accurate on LRU-evicting batches.
				const evictedKeys = new Set();
				const simById = new Map();
				for (let i = 0; i < stagedKeys.list.length; i += 2) {
					const id = /** @type {number} */ (stagedKeys.list[i]);
					const key = /** @type {string} */ (stagedKeys.list[i + 1]);
					const prevKey = simById.has(id) ? simById.get(id) : dict.byId.get(id);
					Map.prototype.set.call(simById, id, key);
					if (prevKey !== undefined && prevKey !== key) evictedKeys.add(prevKey);
				}
				let baselineDelta = 0;
				let lastNumDelta = 0;
				let slotsDelta = 0;
				for (const ek of evictedKeys) {
					if (dict.baseline.has(ek)) baselineDelta--;
					if (dict.lastNum.has(ek)) lastNumDelta--;
					if (dict.slots.has(ek)) slotsDelta--;
				}
				/** @type {Record<string, { removed: boolean, clearedSlots: boolean, baseline: any, lastNum: string[] | undefined, slots: Record<string, ReturnType<typeof createStreamSlot>> | null, deletedFields: Record<string, boolean> }>} */
				const stagedEntities = Object.create(null);
				/** @type {string[]} */
				const stagedOrder = [];
				const updates = new Array(count);

				/** @param {string} key */
				const getStagedEntity = (key) => {
					let ent = stagedEntities[key];
					if (ent === undefined) {
						const wasEvicted = evictedKeys.has(key);
						ent = {
							removed: false,
							clearedSlots: false,
							baseline: wasEvicted ? undefined : dict.baseline.get(key),
							lastNum: wasEvicted ? undefined : dict.lastNum.get(key),
							slots: null,
							deletedFields: Object.create(null)
						};
						stagedEntities[key] = ent;
						stagedOrder.push(key);
					}
					return ent;
				};

				for (let i = 0; i < count; i++) {
					const h = heads[i];
					if (h.sub === OP_REMOVE) {
						const ent = getStagedEntity(h.key);
						if (ent.baseline !== undefined) baselineDelta--;
						if (ent.lastNum !== undefined) lastNumDelta--;
						if (ent.slots !== null || (!ent.clearedSlots && !evictedKeys.has(h.key) && dict.slots.has(h.key))) slotsDelta--;
						ent.removed = true;
						ent.clearedSlots = true;
						ent.baseline = undefined;
						ent.lastNum = undefined;
						ent.slots = null;
						ent.deletedFields = Object.create(null);
						updates[i] = { key: h.key, remove: true };
						continue;
					}
					if (h.sub === OP_XY || h.sub === OP_STATE || h.sub === OP_STATE_BINARY) {
						updates[i] = { key: h.key, data: h.out };
						continue;
					}
					const ent = getStagedEntity(h.key);
					const baseKeySlots = ent.clearedSlots || evictedKeys.has(h.key) ? undefined : dict.slots.get(h.key);
					if (h.sub === OP_STATE_DELTA_SAME) {
						const fields = ent.lastNum;
						if (fields === undefined || fields.length === 0 || ent.baseline === undefined) return null;
						if (ent.slots === null && baseKeySlots === undefined) return null;
						const stagedSlots = ent.slots ?? Object.create(null);
						for (let j = 0; j < fields.length; j++) {
							const f = fields[j];
							if (stagedSlots[f] === undefined) {
								const existing = ent.deletedFields[f] ? undefined : baseKeySlots?.get(f);
								if (existing === undefined) return null;
								stagedSlots[f] = cloneStreamSlot(existing);
							}
						}
						const out = { ...ent.baseline };
						for (let j = 0; j < fields.length; j++) {
							const f = fields[j];
							setDecodedField(out, f, readSmoothValue(/** @type {BitReader} */ (br), stagedSlots[f]));
						}
						ent.slots = stagedSlots;
						ent.baseline = out;
						updates[i] = { key: h.key, data: out };
						continue;
					}
					// OP_STATE_DELTA
					const head = h.head;
					if (ent.baseline === undefined && !(dict.baseline.size + baselineDelta < maxKeys)) {
						throw new RangeError('wire: smooth baseline capacity exceeded');
					}
					if (ent.lastNum === undefined && !(dict.lastNum.size + lastNumDelta < maxKeys)) {
						throw new RangeError('wire: smooth delta history capacity exceeded');
					}
					const hasKeySlots = ent.slots !== null || baseKeySlots !== undefined;
					if (head.numFields.length > 0 && !hasKeySlots && !(dict.slots.size + slotsDelta < maxKeys)) {
						throw new RangeError('wire: smooth stream slots capacity exceeded');
					}
					const out = ent.baseline === undefined ? {} : { ...ent.baseline };
					for (let j = 0; j < head.litPairs.length; j++) setDecodedField(out, head.litPairs[j][0], head.litPairs[j][1]);
					for (let j = 0; j < head.remFields.length; j++) delete out[head.remFields[j]];
					if (head.numFields.length > 0) {
						if (!hasKeySlots) slotsDelta++;
						const stagedSlots = ent.slots ?? Object.create(null);
						let existingFieldCount = 0;
						if (baseKeySlots !== undefined) {
							for (const k of baseKeySlots.keys()) {
								if (!ent.deletedFields[k]) existingFieldCount++;
							}
						}
						for (const f in stagedSlots) {
							if (!baseKeySlots || !baseKeySlots.has(f) || ent.deletedFields[f]) existingFieldCount++;
						}
						for (let j = 0; j < head.numFields.length; j++) {
							const f = head.numFields[j];
							let slot = stagedSlots[f];
							if (slot === undefined) {
								const existing = ent.deletedFields[f] ? undefined : baseKeySlots?.get(f);
								if (existing !== undefined) {
									slot = cloneStreamSlot(existing);
								} else {
									if (!(existingFieldCount < maxFields)) {
										throw new RangeError('wire: smooth field stream slots capacity exceeded');
									}
									slot = createStreamSlot();
									existingFieldCount++;
								}
								stagedSlots[f] = slot;
								delete ent.deletedFields[f];
							}
							setDecodedField(out, f, readSmoothValue(/** @type {BitReader} */ (br), slot));
						}
						ent.slots = stagedSlots;
					}
					for (let j = 0; j < head.litPairs.length; j++) {
						const f = head.litPairs[j][0];
						if (ent.slots !== null) delete ent.slots[f];
						ent.deletedFields[f] = true;
					}
					for (let j = 0; j < head.remFields.length; j++) {
						const f = head.remFields[j];
						if (ent.slots !== null) delete ent.slots[f];
						ent.deletedFields[f] = true;
					}
					if (ent.baseline === undefined) baselineDelta++;
					if (ent.lastNum === undefined) lastNumDelta++;
					ent.removed = false;
					ent.lastNum = head.numFields;
					ent.baseline = out;
					updates[i] = { key: h.key, data: out };
				}
				if (anyBits && !isBitReaderExactEnd(/** @type {BitReader} */ (br))) return null;

				// Commit transactionally after every byte, bit, and padding bit verified.
				dict.lastT = t;
				commitStagedKeys(dict, stagedKeys);
				commitStagedKeys(dict.fields, stagedFields);
				for (let i = 0; i < stagedOrder.length; i++) {
					const key = stagedOrder[i];
					const ent = stagedEntities[key];
					if (ent.removed) {
						dict.baseline.delete(key);
						dict.slots.delete(key);
						dict.lastNum.delete(key);
						continue;
					}
					if (ent.clearedSlots) dict.slots.delete(key);
					let keySlots = dict.slots.get(key);
					if (ent.slots !== null) {
						if (keySlots === undefined) {
							keySlots = new Map();
							dict.slots.set(key, keySlots);
						}
						for (const f in ent.slots) keySlots.set(f, ent.slots[f]);
					}
					if (keySlots !== undefined) {
						numericOrders.delete(keySlots);
						for (const f in ent.deletedFields) keySlots.delete(f);
					}
					dict.lastNum.set(key, /** @type {string[]} */ (ent.lastNum));
					dict.baseline.set(key, ent.baseline);
				}
				return finish({ event: 'update-batch', data: { updates }, t });
			}
			case OP_XY: {
				const t = readDeltaStamp(r, dict);
				const key = dict.readKey(r);
				if (key === null) return null;
				const x = r.f32();
				const y = r.f32();
				return finish({ event: 'update', data: { key, data: { x, y } }, t });
			}
			case OP_ACK: {
				// OP_ACK: `[OP_ACK][ackFlags][id][t][payload...]`.
				// All validation and decoding finishes before committing dict state.
				const ackFlags = r.u8();
				if ((ackFlags & 0xe0) !== 0) return null;
				const idDelta = (ackFlags & ACK_FLAG_ID_DELTA) !== 0;
				const tDelta = (ackFlags & ACK_FLAG_T_DELTA) !== 0;
				const sub = (ackFlags >>> 2) & 0x07;
				let id;
				if (idDelta) {
					if (dict.lastAckId < 0) return null;
					const d = r.varint();
					if (!Number.isSafeInteger(d)) return null;
					id = dict.lastAckId + d;
				} else {
					id = r.varint();
				}
				if (!Number.isSafeInteger(id) || id < 0) return null;
				let t;
				if (tDelta) {
					if (dict.lastAckT === null) return null;
					const u = r.varint();
					if (!Number.isSafeInteger(u)) return null;
					t = dict.lastAckT + zigzagDecode(u);
				} else {
					t = r.varint();
				}
				if (!Number.isSafeInteger(t) || t < 0) return null;

				if (sub === ACK_SUB_XY) {
					const x = r.f32();
					const y = r.f32();
					if (!Number.isFinite(x) || !Number.isFinite(y) || !r.done) return null;
					dict.lastAckId = id;
					dict.lastAckT = t;
					return finish({ event: 'ack', data: { id, state: { x, y }, t } });
				}
				if (sub === ACK_SUB_JSON) {
					const json = r.str();
					if (!r.done) return null;
					const stateValue = JSON.parse(json);
					dict.lastAckId = id;
					dict.lastAckT = t;
					return finish({ event: 'ack', data: { id, state: stateValue, t } });
				}
				if (sub === ACK_SUB_VALUE) {
					const stateValue = readValue(r);
					if (!r.done) return null;
					dict.lastAckId = id;
					dict.lastAckT = t;
					return finish({ event: 'ack', data: { id, state: stateValue, t } });
				}
				if (sub === ACK_SUB_BINARY) {
					if (typeof decodeBinary !== 'function') return null;
					const len = r.varint();
					if (!Number.isSafeInteger(len) || len === 0 || len > MAX_BINARY_STATE_BYTES || len > r.remaining) return null;
					const raw = r.bytes(len);
					if (!r.done) return null;
					const stateValue = decodeBinary(raw);
					dict.lastAckId = id;
					dict.lastAckT = t;
					return finish({ event: 'ack', data: { id, state: stateValue, t } });
				}
				if (sub === ACK_SUB_DELTA) {
					const deltaFlags = r.u8();
					if (deltaFlags !== 0 && deltaFlags !== 1) return null;
					const ackSlots = dict.ackSlots;
					if (deltaFlags === 1) {
						const fields = dict.ackLastNum;
						if (fields === null || fields.length === 0 || dict.ackBaseline === undefined) return null;
						const staged = new Array(fields.length);
						for (let i = 0; i < fields.length; i++) {
							const existing = ackSlots[fields[i]];
							if (existing === undefined) return null;
							staged[i] = cloneStreamSlot(existing);
						}
						const br = new BitReader(r._buf, r.pos);
						const out = { ...dict.ackBaseline };
						for (let i = 0; i < fields.length; i++) {
							setDecodedField(out, fields[i], readSmoothValue(br, staged[i]));
						}
						if (!isBitReaderExactEnd(br)) return null;
						for (let i = 0; i < fields.length; i++) ackSlots[fields[i]] = staged[i];
						dict.ackBaseline = out;
						dict.lastAckId = id;
						dict.lastAckT = t;
						return finish({ event: 'ack', data: { id, state: out, t } });
					}
					const stagedFields = { byId: Object.create(null), list: [], addedCount: 0 };
					const head = readDeltaHead(r, dict, stagedFields);
					if (head === null) return null;
					if (head.numFields.length === 0 && !r.done) return null;
					const maxFields = dict.fields?.maxEntries ?? DEFAULT_MAX_ENTRIES;
					const out = dict.ackBaseline === undefined ? {} : { ...dict.ackBaseline };
					for (let i = 0; i < head.litPairs.length; i++) setDecodedField(out, head.litPairs[i][0], head.litPairs[i][1]);
					for (let i = 0; i < head.remFields.length; i++) delete out[head.remFields[i]];
					/** @type {Record<string, ReturnType<typeof createStreamSlot>>} */
					const stagedSlots = Object.create(null);
					let newSlotCount = 0;
					if (head.numFields.length > 0) {
						let existingCount = 0;
						for (const _k in ackSlots) existingCount++;
						const br = new BitReader(r._buf, r.pos);
						for (let i = 0; i < head.numFields.length; i++) {
							const f = head.numFields[i];
							let slot = stagedSlots[f];
							if (slot === undefined) {
								const existing = ackSlots[f];
								if (existing !== undefined) {
									slot = cloneStreamSlot(existing);
								} else {
									if (!(existingCount + newSlotCount < maxFields)) {
										throw new RangeError('wire: smooth ack field stream slots capacity exceeded');
									}
									slot = createStreamSlot();
									newSlotCount++;
								}
								stagedSlots[f] = slot;
							}
							setDecodedField(out, f, readSmoothValue(br, slot));
						}
						if (!isBitReaderExactEnd(br)) return null;
					}
					commitStagedKeys(dict.fields, stagedFields);
					for (const f in stagedSlots) ackSlots[f] = stagedSlots[f];
					for (let i = 0; i < head.litPairs.length; i++) delete ackSlots[head.litPairs[i][0]];
					for (let i = 0; i < head.remFields.length; i++) delete ackSlots[head.remFields[i]];
					dict.ackLastNum = head.numFields;
					dict.ackBaseline = out;
					dict.lastAckId = id;
					dict.lastAckT = t;
					return finish({ event: 'ack', data: { id, state: out, t } });
				}
				return null;
			}
			case OP_REMOVE: {
				const key = dict.readKey(r);
				if (key === null) return null;
				dict.baseline.delete(key);
				dict.slots.delete(key);
				dict.lastNum.delete(key);
				return finish({ event: 'remove', data: { key } });
			}
			default:
				return null;
		}
	} catch {
		return null;
	}
}
