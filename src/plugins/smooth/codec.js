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
import { ByteWriter, ByteReader, acquireScratchWriter, releaseScratchWriter } from '../../runtime/wire.js';
import { StateReader } from './state-reader.js';
import { CompactValueLimitError, StateRequiresJSON, writePlainValue, writeStateValue, writeStringValue, readValue, stateNeedsJSON, readStateItem, stringifyState } from '../../runtime/wire-value.js';
import { bitWriterFor, BitReader } from '../../runtime/wire-bits.js';
import {
	createStreamSlot,
	cloneStreamSlot,
	writeSmoothValue,
	readXYPair,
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
	const w = acquireScratchWriter(16 + kept.length * 8);
	try {
		w.varint(kept.length);
		let prev = 0;
		for (let i = 0; i < kept.length; i++) {
			const c = kept[i];
			w.varint(c.id - prev);
			prev = c.id;
			writePlainValue(w, c.cmd);
		}
		return w.take();
	} finally {
		releaseScratchWriter(w);
	}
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
		if (!Number.isSafeInteger(count) || count > SMOOTH_COMMAND_MAX || count * 2 > r.remaining) return null;
		const out = [];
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
			out.push({ id, cmd });
		}
		return r.done ? out : null;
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
			writePlainValue(w, 'input' in entry ? entry.input : entry.cmd);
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
		if (flags & CMD_ACTION_FLAG_DATA) writePlainValue(w, opts.data);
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
	 * @param {number | { maxEntries?: number, encodeBinary?: ((state: any) => Uint8Array | null) | null }} [maxEntries]
	 */
	constructor(timeSource, maxEntries = DEFAULT_MAX_ENTRIES) {
		const isOpts = typeof maxEntries === 'object' && maxEntries !== null;
		const cap = isOpts ? (maxEntries.maxEntries ?? DEFAULT_MAX_ENTRIES) : maxEntries;
		const encodeBinary = isOpts ? (maxEntries.encodeBinary ?? null) : null;
		super(cap);
		this.schemaVersion = SMOOTH_SCHEMA_VERSION;
		this.timeSource = timeSource;
		this.lastT = -1;
		// ACK delta state (kept separate from entity keys so it can never
		// collide with entity baselines or evict entity dictionary entries).
		this.lastAckId = -1;
		/** @type {number | null} */
		this.lastAckT = null;
		/** @type {Map<string, ReturnType<typeof createStreamSlot>>} */
		this.ackSlots = new Map();
		// The sent value of every field outside the numeric streams. These
		// are decoded copies, so changing the application's state in place
		// still shows up as a difference at the next acknowledgement.
		/** @type {Map<string, any>} */
		this.ackValues = new Map();
		/** @type {string[] | undefined} */
		this.ackLastNum = undefined;
		/** @type {((state: any) => Uint8Array | null) | null} */
		this.encodeBinary = encodeBinary;
		// Field-delta state. `fields` is a SECOND short-id dictionary, over field
		// NAMES rather than entity keys - shared across every entity on the
		// connection because a topic's entities share a field vocabulary, so a name
		// interns once. `baseline` holds the last-sent state per key, the reference
		// the field delta encodes against. `slots` holds the temporal stream state
		// per (key, field) for the numeric value streams.
		this.fields = new KeyEncodeDict(cap);
		/** @type {Map<string, { state: any, literals?: Map<string, any> }>} */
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
		this.ackSlots.clear();
		this.ackValues.clear();
		this.ackLastNum = undefined;
	}
}

/**
 * Per-connection decoder dictionary for the smooth wire. Reset on reconnect.
 */
export class SmoothDecodeDict extends KeyDecodeDict {
	/**
	 * @param {number | { maxEntries?: number, decodeBinary?: ((bytes: Uint8Array) => any) | null }} [maxEntries]
	 */
	constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
		const isOpts = typeof maxEntries === 'object' && maxEntries !== null;
		const cap = isOpts ? (maxEntries.maxEntries ?? DEFAULT_MAX_ENTRIES) : maxEntries;
		const decodeBinary = isOpts ? (maxEntries.decodeBinary ?? null) : null;
		super(cap);
		this.schemaVersion = SMOOTH_SCHEMA_VERSION;
		this.lastT = -1;
		// Decode-side twin of ACK delta state.
		this.lastAckId = -1;
		/** @type {number | null} */
		this.lastAckT = null;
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
		// The acknowledged state is a stream with a single entry of its own.
		this.ack = { maxEntries: 1, fields: this.fields, baseline: new Map(), slots: new Map(), lastNum: new Map() };
		this.onEvict = (evictedKey) => {
			knownRows.delete(this);
			this.baseline.delete(evictedKey);
			this.slots.delete(evictedKey);
			this.lastNum.delete(evictedKey);
		};
	}

	/** Reset ACK delta state (called on reconnect / detach). */
	resetAck() {
		this.lastAckId = -1;
		this.lastAckT = null;
		this.ack.baseline.clear();
		this.ack.slots.clear();
		this.ack.lastNum.clear();
	}
}

/** Create an empty reusable delta/batch plan slot. */
function createPlanSlot() {
	return {
		sub: 0,
		key: '',
		state: /** @type {any} */ (null),
		buffer: /** @type {typeof buffers[number] | null} */ (null),
		log: undefined,
		original: /** @type {any[] | undefined} */ (undefined),
		lenient: false,
		x: 0,
		y: 0,
		fieldCount: 0,
		sameLiterals: false,
		same: false,
		numStart: 0,
		numEnd: 0,
		litStart: 0,
		litEnd: 0,
		remStart: 0,
		remEnd: 0,
		litBytes: /** @type {Uint8Array | null} */ (null),
		litText: /** @type {string | undefined} */ (undefined),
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

/** @type {string[] | undefined} */
let spareKeys;

/** @param {string[]} keys */
function releaseKeys(keys) {
	keys.length = 0;
	spareKeys = keys;
}

/** @param {any} state */
function stateKeys(state, ack = false) {
	if (state === null || typeof state !== 'object' || Array.isArray(state) || stateNeedsJSON(state)) return null;
	if (ack) return Object.keys(state);
	// Reserve the scratch before enumeration. Even ownKeys can send a frame.
	const keys = spareKeys ?? [];
	spareKeys = undefined;
	for (const key in state) {
		if (Object.hasOwn(state, key)) keys.push(key);
	}
	return keys;
}

/**
 * Capture all fields before looking up the baseline. Getters can send
 * another frame synchronously, including one for this same entity.
 * @param {ReturnType<typeof createPlanSlot>} slot
 * @param {Record<string, any>} state
 * @param {string[]} keys
 */
function captureFields(slot, state, keys) {
	const buf = buffers.pop() ?? { keys, values: [], numbers: [], size: 0 };
	slot.buffer = buf;
	buf.keys = keys;
	for (let i = 0; i < keys.length; i++) buf.values[buf.size++] = state[keys[i]];
}

// A small pool shared by all connections keeps the scratch proportional
// to one group in flight. No connection keeps a copy of each entity.
/** @type {Array<{ keys: string[] | null, values: any[], numbers: number[], size: number }>} */
const buffers = [];

function clearFields(slot) {
	const buf = slot.buffer;
	if (buf) {
		if (buf.keys && buf.keys.length <= 256 && buffers.length < 128) {
			releaseKeys(buf.keys);
			buf.keys = null;
			for (let i = 0; i < buf.size; i++) {
				buf.values[i] = undefined;
				buf.numbers[i] = 0;
			}
			buf.size = 0;
			buffers.push(buf);
		}
		slot.buffer = null;
	}
	slot.log = undefined;
	slot.original = undefined;
	slot.litBytes = null;
	slot.litText = undefined;
	slot.litOffsets = null;
}

function capturedJSON(slot, key = 'state') {
	const fields = Object.create(null);
	const { size, keys, values } = slot.buffer;
	for (let i = 0; i < size; i++) fields[keys[i]] = values[i];
	return stringifyState(key, fields, slot, keys);
}

// Make a view only for the path to the first difference. Its matched
// children come from the decoder's plain baseline. An unread sibling is
// fetched in wire order with its original receiver.
/** @param {any[]} value @param {any[]} saved @param {number} length @param {number} at @param {any} [changed] */
function changedArray(value, saved, length, at, changed = undefined) {
	const view = at > 0 ? saved.slice(0, at) : [];
	if (at >= 0) view[at] = changed;
	if (at + 1 >= length) return view;
	return new Proxy(view, {
		get(target, key) {
			if (key === 'length') return length;
			if (typeof key === 'symbol' || key === 'toJSON' || Object.hasOwn(target, key)) return target[key];
			return value[key];
		}
	});
}

/** @param {any} value @param {any} saved @param {string[]} keys @param {number} at @param {any} [changed] */
function changedObject(value, saved, keys, at, changed = undefined) {
	const view = Object.create(null);
	for (let i = 0; i < at; i++) {
		const k = keys[i];
		if (Object.hasOwn(saved, k)) view[k] = saved[k];
	}
	if (at < keys.length) view[keys[at]] = changed;
	for (let i = at + 1; i < keys.length; i++) {
		const key = keys[i];
		Object.defineProperty(view, key, { enumerable: true, get: () => value[key] });
	}
	// A proxy can put integer keys after other fields. Preserve that order
	// when the writer visits the unread suffix.
	for (let i = at + 2; i < keys.length; i++) {
		if (/^\d/.test(keys[i])) return new Proxy(view, { ownKeys: () => keys });
	}
	return view;
}

/**
 * Return the saved value on equality, otherwise the value to write.
 * @param {any} value @param {any} saved @returns {any}
 */
function compareSent(value, saved) {
	if (value === saved || value === null || saved === null ||
			typeof value !== 'object' || typeof saved !== 'object' || stateNeedsJSON(value)) return value;
	if (Array.isArray(value)) {
		if (!Array.isArray(saved)) return value;
		const length = Math.max(0, Math.trunc(+value.length) || 0);
		if (length !== saved.length) return changedArray(value, saved, length, -1);
		for (let i = 0; i < length; i++) {
			const before = saved[i];
			const item = value[i];
			if (item === before) continue;
			const after = compareSent(item, before);
			if (after !== before) return changedArray(value, saved, length, i, after);
		}
		return saved;
	}
	if (Array.isArray(saved)) return value;
	const keys = Object.keys(value);
	let count = 0;
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		const item = value[key];
		if (!Object.hasOwn(saved, key)) {
			if (!isKeptValue(item) && !(typeof item === 'function' && 'toJSON' in item)) continue;
			return changedObject(value, saved, keys, i, item);
		}
		const before = saved[key];
		if (item !== before) {
			const after = compareSent(item, before);
			if (after !== before) return changedObject(value, saved, keys, i, after);
		}
		count++;
	}
	return count === Object.keys(saved).length ? saved : changedObject(value, saved, keys, keys.length);
}

/**
 * Classify a captured row against the current baseline. An entity stream
 * keeps the state object the caller passed. An acknowledgement always
 * delivers the current state, so it compares against copies of sent values.
 * @param {SmoothEncodeDict} dict
 * @param {string | null} key Null selects the acknowledgement stream.
 * @param {number} valueNodes
 * @param {ReturnType<typeof createPlanSlot>} slot
 * @param {string[]} numBuf
 * @param {string[]} litBuf
 * @param {string[]} remBuf
 */
function planObjectDelta(dict, key, valueNodes, slot, numBuf, litBuf, remBuf) {
	const ack = key === null;
	// Updates keep byte slices and send BigInt as null.
	// An acknowledgement delivers exactly what JSON would.
	slot.lenient = !ack;
	const baseline = ack ? undefined : dict.baseline.get(key);
	const lastNum = ack ? dict.ackLastNum : dict.lastNum.get(key);
	const streams = ack ? dict.ackSlots : dict.slots.get(key);
	const sent = ack ? dict.ackValues : baseline?.literals;
	let unmatched = (streams?.size ?? 0) + (sent?.size ?? 0);
	let fields = 0;
	const numStart = numBuf.length;
	const litStart = litBuf.length;
	const remStart = remBuf.length;
	const { size, keys, values, numbers } = slot.buffer;
	// A serializer can send a nested frame and return a number. The second
	// pass writes its recorded answer but still compares the original field.
	const source = slot.original ?? values;
	const restored = source !== values;
	let free = dict.fields.maxEntries - (streams?.size ?? 0);
	let lw;
	let litOffsets;
	let litBytes = null;
	let litText;
	let finalValueNodes = valueNodes;
	try {
		for (let i = 0; i < size; i++) {
			const k = keys[i];
			let v = values[i];
			if (!isKeptValue(v)) {
				if (typeof v === 'function' && 'toJSON' in v) throw new StateRequiresJSON('smooth: state requires JSON');
				continue;
			}
			fields++;
			const stream = streams?.get(k);
			if (stream !== undefined) {
				unmatched--;
				if (source[i] === stream.prev) continue;
			} else if (sent?.has(k)) {
				unmatched--;
				const saved = sent.get(k);
				if (source[i] === saved && (!restored || values[i] === source[i])) continue;
				if (ack && v !== null && typeof v === 'object') {
					v = values[i] = compareSent(v, saved);
					if (v === saved) continue;
				}
			}
			if (!k.isWellFormed()) throw new StateRequiresJSON('smooth: field name requires JSON');
			// The decoder opens streams before it removes retired fields. A new
			// name at capacity travels as a literal, even during a rename.
			if (typeof source[i] === 'number' && Number.isFinite(v) && (stream !== undefined || free > 0)) {
				if (stream === undefined) free--;
				numbers[numBuf.length - numStart] = v;
				numBuf.push(k);
			} else {
				// One changing ACK label can go directly into the frame.
				// Validate before committing any dictionary assignments.
				if (ack && lw === undefined && litText === undefined && typeof v === 'string' && v.isWellFormed()) {
					litBuf.push(k);
					litText = v;
					continue;
				}
				if (lw === undefined) {
					lw = acquireScratchWriter(64);
					lw.valueNodes = valueNodes;
					litOffsets = [0];
					if (litText !== undefined) {
						writeStateValue(lw, litText);
						litOffsets.push(lw.len);
						litText = undefined;
					}
				}
				litBuf.push(k);
				const item = ack ? v : readStateItem(v, k, values, i, slot);
				if (!isKeptValue(item)) throw new StateRequiresJSON('smooth: field requires JSON');
				writeStateValue(lw, item, slot);
				litOffsets.push(lw.len);
			}
		}
		if (lw !== undefined) {
			litBytes = lw.take();
			finalValueNodes = lw.valueNodes;
		}
	} finally {
		if (lw !== undefined) releaseScratchWriter(lw);
	}
	slot.fieldCount = fields;
	slot.sameLiterals = !unmatched && litBuf.length === litStart;
	if (unmatched > 0) {
		const present = new Set();
		for (let i = 0; i < size; i++) if (isKeptValue(values[i])) present.add(keys[i]);
		if (streams) for (const k of streams.keys()) if (!present.has(k)) remBuf.push(k);
		if (sent) for (const k of sent.keys()) if (!present.has(k)) remBuf.push(k);
	}
	const numEnd = numBuf.length;
	const numCount = numEnd - numStart;
	let same = false;
	if (numCount > 0 && lastNum && litBuf.length === litStart && remBuf.length === remStart) {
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
	slot.litBytes = litBytes;
	slot.litText = litText;
	slot.litOffsets = litOffsets ?? null;
	slot.valueNodes = finalValueNodes;
}

/**
 * A later callback changed this connection. Recover nested literal values
 * from the already encoded bytes so replanning does not run getters twice.
 */
function restoreLiterals(slot, litBuf) {
	if (slot.litBytes) {
		if (slot.lenient) slot.original ??= slot.buffer.values.slice();
		const reader = new ByteReader(slot.litBytes);
		for (let i = slot.litStart; i < slot.litEnd; i++) {
			slot.buffer.values[slot.buffer.keys.indexOf(litBuf[i])] = readValue(reader);
		}
	}
}

/**
 * Write one planned field list, stream its numeric values into `bw` and
 * advance the streams. A repeat-set plan writes no field list at all.
 *
 * @param {import('../../runtime/wire.js').ByteWriter} w
 * @param {import('../../runtime/wire-bits.js').BitWriter} bw
 * @param {SmoothEncodeDict} dict
 * @param {Map<string, ReturnType<typeof createStreamSlot>> | undefined} streams
 * @param {string[] | undefined} lastNum the previous frame's numeric fields
 * @param {ReturnType<typeof createPlanSlot>} plan
 * @param {string[]} numBuf
 * @param {string[]} litBuf
 * @param {string[]} remBuf
 * @returns {string[]} the numeric fields the next frame can repeat
 */
function writeDeltaFields(w, bw, dict, streams, lastNum, plan, numBuf, litBuf, remBuf) {
	if (!plan.same) {
		const { numStart, litStart, litEnd, remStart, remEnd } = plan;
		const numCount = plan.numEnd - numStart;
		lastNum ??= new Array(numCount);
		lastNum.length = numCount;
		w.varint(numCount);
		for (let i = 0; i < numCount; i++) {
			const k = numBuf[numStart + i];
			lastNum[i] = k;
			dict.fields.writeKey(w, k);
		}
		w.varint(litEnd - litStart);
		for (let i = litStart; i < litEnd; i++) {
			dict.fields.writeKey(w, litBuf[i]);
			if (plan.litText !== undefined) {
				const start = w.len;
				writeStringValue(w, plan.litText);
				// Read back the wire copy. A short slice of a large application
				// string must not pin its backing store in the ACK baseline.
				plan.litBytes = w._buf.subarray(start, w.len);
				continue;
			}
			w.bytes(/** @type {Uint8Array} */ (plan.litBytes).subarray(
				/** @type {number[]} */ (plan.litOffsets)[i - litStart],
				/** @type {number[]} */ (plan.litOffsets)[i - litStart + 1]
			));
		}
		w.varint(remEnd - remStart);
		for (let i = remStart; i < remEnd; i++) dict.fields.writeKey(w, remBuf[i]);
	}
	for (let i = 0; i < lastNum.length; i++) {
		const k = lastNum[i];
		let slot = streams.get(k);
		if (slot === undefined) {
			slot = createStreamSlot();
			streams.set(k, slot);
		}
		const v = plan.buffer.numbers[i];
		// Normalize -0 to 0 so the stream matches the JSON / value-codec
		// round trip (JSON has no negative zero).
		writeSmoothValue(bw, slot, v === 0 ? 0 : v);
	}
	// A field that left the numeric stream (sent as a literal now, or removed)
	// drops its slot so a later numeric value first-sights. A repeat-set frame
	// by definition has neither.
	if (streams !== undefined && !plan.same) {
		for (let i = plan.litStart; i < plan.litEnd; i++) streams.delete(litBuf[i]);
		for (let i = plan.remStart; i < plan.remEnd; i++) streams.delete(remBuf[i]);
	}
	return lastNum;
}

/**
 * Write one planned delta body - keyref plus the byte-aligned head - into `w`,
 * stream the numeric values into `bw`, and advance the key's delta state
 * (baseline, slots, remembered numeric set). Shared by the single-frame delta
 * ops and the batch entries.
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
	let streams = dict.slots.get(key);
	if (streams === undefined && plan.numEnd > plan.numStart) {
		streams = new Map();
		dict.slots.set(key, streams);
	}
	const lastNum = dict.lastNum.get(key);
	const numeric = writeDeltaFields(w, bw, dict, streams, lastNum, plan, numBuf, litBuf, remBuf);
	if (lastNum === undefined) dict.lastNum.set(key, numeric);
	// Advance the baseline only after the whole body is built. Keep the
	// original state reference across recipients.
	const baseline = dict.baseline.get(key);
	const literals = plan.fieldCount === (streams?.size ?? 0) ? undefined
		: sentLiterals(s, plan, streams, baseline?.literals);
	if (baseline === undefined) dict.baseline.set(key, { state: s, literals });
	else {
		baseline.state = s;
		baseline.literals = literals;
	}
	return numeric.length > 0;
}

// Numeric values already live in the streams. A getter can replace a
// sibling while it is being read, so the object alone cannot tell us which
// literals went out. Share these references across recipients of one state.
/** @type {WeakMap<object, Map<string, any>>} */
const sharedLiterals = /* @__PURE__ */ new WeakMap();

/**
 * @param {object} state
 * @param {ReturnType<typeof createPlanSlot>} slot
 * @param {Map<string, any> | undefined} streams
 * @param {Map<string, any> | undefined} previous
 */
function sentLiterals(state, slot, streams, previous) {
	const { keys, size } = slot.buffer;
	const values = slot.original ?? slot.buffer.values;
	const prior = sharedLiterals.get(state);
	const count = slot.fieldCount - (streams?.size ?? 0);
	if (slot.sameLiterals && previous?.size === count && (!prior || prior === previous)) {
		if (!prior) sharedLiterals.set(state, previous);
		return previous;
	}
	if (prior?.size === count) {
		let i = 0;
		while (i < size && (!isKeptValue(values[i]) || streams?.has(keys[i]) || Object.is(prior.get(keys[i]), values[i]))) i++;
		if (i === size) return prior;
	}
	const literals = new Map();
	for (let i = 0; i < size; i++) {
		if (isKeptValue(values[i]) && !streams?.has(keys[i])) literals.set(keys[i], values[i]);
	}
	sharedLiterals.set(state, literals);
	return literals;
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

// A full-state update never advances the field baseline. Use the same
// enclosing property as the JSON envelope, including for custom toJSON.
function writeJSONUpdate(dict, key, json, scratch) {
	if (typeof json !== 'string') return null;
	const w = scratch ?? new ByteWriter(32 + json.length);
	w.u8(OP_STATE);
	writeDeltaStamp(w, dict);
	dict.writeKey(w, key);
	w.str(json);
	return w.take();
}

export function encodeSmooth(event, data, state) {
	return encodeSmoothInto(event, data, state, undefined);
}

/**
 * @param {string} event
 * @param {any} data
 * @param {SmoothEncodeDict} [state]
 * @param {import('../../runtime/wire.js').ByteWriter | null} [scratch] Borrowed only for a synchronous native send.
 * @param {((state: any) => Uint8Array | null) | null} [encodeBinary] State encoder for this publish.
 */
export function encodeSmoothInto(event, data, state, scratch, encodeBinary = state?.encodeBinary) {
	const dict = state != null && state.schemaVersion === SMOOTH_SCHEMA_VERSION ? state : null;
	if (!dict) return null;
	const ownedScratch = scratch == null;
	const writer = ownedScratch ? acquireScratchWriter(128) : scratch;
	try {
		return encodeSmoothWithWriter(event, data, dict, writer, encodeBinary);
	} finally {
		if (ownedScratch) releaseScratchWriter(writer);
	}
}

/**
 * @param {string} event
 * @param {any} data
 * @param {SmoothEncodeDict} dict
 * @param {import('../../runtime/wire.js').ByteWriter} scratch
 * @param {((state: any) => Uint8Array | null) | null | undefined} encodeBinary
 */
function encodeSmoothWithWriter(event, data, dict, scratch, encodeBinary) {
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
				const keys = stateKeys(s);
				const xy = keys && readXY(s, undefined, keys);
				if (xy && !('fallback' in xy)) {
					releaseKeys(keys);
					const w = scratch ?? new ByteWriter(24);
					w.u8(OP_XY);
					writeDeltaStamp(w, dict);
					dict.writeKey(w, key);
					w.f32(xy.x);
					w.f32(xy.y);
					return w.take();
				}
				if (keys) {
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
							captureFields(plan, xy ? xy.fallback : s, keys);
							planObjectDelta(dict, key, 0, plan, numBuf, litBuf, remBuf);
						} catch (error) {
							if (!(error instanceof StateRequiresJSON)) return null;
							return writeJSONUpdate(dict, key, capturedJSON(plan, 'data'), scratch);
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
				return writeJSONUpdate(dict, key, stringifyState('data', s), scratch);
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
						const keys = stateKeys(s);
						const xy = keys && readXY(s, slot, keys);
						if (xy && !('fallback' in xy)) {
							releaseKeys(keys);
							slot.sub = OP_XY;
							continue;
						}
						if (keys) {
							captureFields(slot, xy ? xy.fallback : s, keys);
							try {
								planObjectDelta(dict, key, valueNodes, slot, numBuf, litBuf, remBuf);
							} catch (error) {
								if (!(error instanceof StateRequiresJSON)) return null;
								const json = capturedJSON(slot, 'data');
								if (typeof json !== 'string') return null;
								slot.sub = OP_STATE;
								slot.json = json;
								continue;
							}
							valueNodes = slot.valueNodes;
							slot.sub = slot.same ? OP_STATE_DELTA_SAME : OP_STATE_DELTA;
							continue;
						}
						const json = stringifyState('data', s);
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
				const keys = stateKeys(s, true);
				const xy = keys && readXY(s, undefined, keys);
				if (xy && !('fallback' in xy)) {
					const w = scratch ?? new ByteWriter(20);
					writeAckHeader(w, ACK_SUB_XY, id, t, dict);
					w.f32(xy.x);
					w.f32(xy.y);
					dict.lastAckId = id;
					dict.lastAckT = t;
					return w.take();
				}
				if (keys) {
					const reuse = !dict._planning && dict._numBuf !== undefined;
					const numBuf = reuse ? dict._numBuf : [];
					const litBuf = reuse ? dict._litBuf : [];
					const remBuf = reuse ? dict._remBuf : [];
					const plan = reuse ? dict._singlePlan : createPlanSlot();
					if (reuse) dict._planning = true;
					let planned = false;
					try {
						captureFields(plan, xy ? xy.fallback : s, keys);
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
						} catch (error) {
							if (!(error instanceof StateRequiresJSON || error instanceof CompactValueLimitError)) return null;
							json = capturedJSON(plan);
						}
						if (planned) {
							dict.fields.beginFrame();
							const w = scratch ?? new ByteWriter(32);
							writeAckHeader(w, ACK_SUB_DELTA, id, t, dict);
							w.u8(plan.same ? 1 : 0);
							const bw = bitWriterFor(scratch);
							dict.ackLastNum = writeDeltaFields(w, bw, dict, dict.ackSlots, dict.ackLastNum, plan, numBuf, litBuf, remBuf);
							if (dict.ackLastNum.length > 0) bw.appendTo(w);
							const values = dict.ackValues;
							if (!plan.same) {
								for (let i = plan.numStart; i < plan.numEnd; i++) values.delete(numBuf[i]);
								for (let i = plan.remStart; i < plan.remEnd; i++) values.delete(remBuf[i]);
								if (plan.litBytes !== null) {
									const copies = new ByteReader(plan.litBytes);
									for (let i = plan.litStart; i < plan.litEnd; i++) values.set(litBuf[i], readValue(copies));
								}
							}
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
						writeStateValue(w, s === undefined ? null : s, capture);
						if (dict.clock !== frameClock) {
							const payload = w._buf.slice(body, w.len);
							w.len = start;
							writeAckHeader(w, ACK_SUB_VALUE, id, t, dict);
							w.bytes(payload);
						}
						dict.lastAckId = id;
						dict.lastAckT = t;
						return w.take();
					} catch (error) {
						if (!(error instanceof StateRequiresJSON || error instanceof CompactValueLimitError)) return null;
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
 * Read one field-delta head (numeric field names, literal field/value pairs,
 * removed field names) off the byte-aligned section. Throws on an invalid
 * reference. The caller commits field assignments once the numeric values in
 * the trailing bit block have also been read.
 * @param {import('../../runtime/wire.js').ByteReader} r
 * @param {SmoothDecodeDict} dict
 * @param {{ byId: Map<number, string> | null, list: Array<number | string>, addedCount: number }} [stagedFields]
 */
function readDeltaHead(r, dict, stagedFields) {
	// References read directly until this frame assigns its first id.
	const fields = (pairs) => {
		const count = r.varint();
		if (count * (pairs ? 2 : 1) > r.remaining) throw new RangeError();
		const names = [];
		for (let i = 0; i < count; i++) {
			const name = !stagedFields && r._buf[r.pos] > 1
				? dict.fields.byId.get(r.varint() - 2) ?? null
				: readStagedKey(r, dict.fields, stagedFields ??= createStagedKeys());
			if (name === null) throw new RangeError();
			names.push(name);
			if (pairs) names.push(readValue(r));
		}
		return names;
	};
	const numFields = fields(false);
	const litPairs = fields(true);
	const remFields = fields(false);
	return { numFields, litPairs, remFields, stagedFields };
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
 * A group's working view of one dictionary. Only changed keys and numeric
 * slots that are read for an update are copied. Track the exact size after
 * each insertion, eviction and removal, even when a group repeats a key.
 */
class StagedMap {
	constructor(base, copy) {
		this.base = base;
		this.size = base.size;
		this.copy = copy;
		this.changes = new Map();
	}
	get(key) {
		if (this.changes.has(key)) return this.changes.get(key);
		const current = this.base.get(key);
		if (current === undefined || !this.copy) return current;
		const value = this.copy(current);
		this.changes.set(key, value);
		return value;
	}
	has(key) {
		return this.changes.has(key) ? this.changes.get(key) !== undefined : this.base.has(key);
	}
	set(key, value) {
		if (!this.has(key)) this.size++;
		this.changes.set(key, value);
	}
	delete(key) {
		if (this.has(key)) this.size--;
		this.changes.set(key, undefined);
	}
	commit() {
		for (const [k, value] of this.changes) {
			if (value === undefined) this.base.delete(k);
			else if (value instanceof StagedMap) value.commit();
			else this.base.set(k, value);
		}
		numericOrders.delete(this.base);
	}
}

/** @param {any} dict */
function stageDict(dict) {
	return {
		maxEntries: dict.maxEntries,
		fields: dict.fields,
		baseline: new StagedMap(dict.baseline),
		lastNum: new StagedMap(dict.lastNum),
		slots: new StagedMap(dict.slots, slots => new StagedMap(slots, cloneStreamSlot))
	};
}

/** @param {ReturnType<typeof stageDict>} staged */
function commitStage(staged) {
	staged.baseline.commit();
	staged.lastNum.commit();
	staged.slots.commit();
}

/**
 * The application owns an acknowledged state and may change it while it
 * predicts. Hand out a copy, so the next delta still finds what was sent.
 * @param {any} value
 * @returns {any}
 */
function copyState(value) {
	if (value === null || typeof value !== 'object') return value;
	if (Array.isArray(value)) return value.map(copyState);
	if (ArrayBuffer.isView(value)) return value.slice();
	const out = { ...value };
	for (const field in out) {
		const item = out[field];
		if (item !== null && typeof item === 'object') setDecodedField(out, field, copyState(item));
	}
	return out;
}

/**
 * Clone `prev` without keys listed in `remFields` (and apply `litPairs`
 * respecting `remFields` precedence) without using `delete`, keeping both
 * decoded objects and `dict.baseline` in V8 fast-property mode while
 * preserving own-data `'__proto__'`.
 * @param {Record<string, any> | undefined} prev
 * @param {any[]} litPairs Alternating field names and values.
 * @param {string[]} remFields
 */
function buildDeltaBase(prev, litPairs, remFields) {
	if (remFields.length === 0) {
		const out = prev === undefined ? {} : { ...prev };
		for (let i = 0; i < litPairs.length; i += 2) setDecodedField(out, litPairs[i], litPairs[i + 1]);
		return out;
	}
	const singleRem = remFields.length === 1 ? remFields[0] : null;
	const removed = singleRem === null ? new Set(remFields) : null;
	const out = {};
	if (prev !== undefined) {
		const keys = Object.keys(prev);
		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			if (removed !== null ? removed.has(k) : k === singleRem) continue;
			setDecodedField(out, k, prev[k]);
		}
	}
	for (let i = 0; i < litPairs.length; i += 2) {
		const k = litPairs[i];
		if (removed !== null ? removed.has(k) : k === singleRem) continue;
		setDecodedField(out, k, litPairs[i + 1]);
	}
	return out;
}

// A successful key assignment may release a slot at the dictionary limit.
function hasRoom(map, limit, evicted) {
	return map.size < limit || (evicted !== undefined && map.size - 1 < limit && map.has(evicted));
}

/**
 * Apply one delta or repeat the last field set when the head is absent.
 * Grouped updates already have a private dictionary. A single update or
 * acknowledgement needs only the changed numeric streams until its exact end.
 * @param {SmoothDecodeDict} dict
 * @param {string} key
 * @param {ReturnType<typeof readDeltaHead> | null} head
 * @param {BitReader | null} br
 * @param {boolean} [exact]
 * @param {string} [evicted]
 */
function applyDeltaEntry(dict, key, head, br, exact = false, evicted) {
	const maxKeys = dict.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const maxFields = dict.fields?.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const prev = dict.baseline.get(key);
	const fields = head ? head.numFields : dict.lastNum.get(key);
	const current = dict.slots.get(key);
	if (!head) {
		if (!fields?.length || !current || prev === undefined) return null;
	} else if ((prev === undefined && !hasRoom(dict.baseline, maxKeys, evicted)) ||
		(!dict.lastNum.has(key) && !hasRoom(dict.lastNum, maxKeys, evicted)) ||
		(fields.length && !current && !hasRoom(dict.slots, maxKeys, evicted))) {
		throw new RangeError();
	}

	const out = head ? buildDeltaBase(prev, head.litPairs, head.remFields) : { ...prev };
	const slots = current ?? (fields.length ? new Map() : null);
	const undo = exact && current && fields.length ? spareUndo ?? [] : null;
	if (undo) spareUndo = undefined;
	let used = 0;
	try {
		for (let i = 0; i < fields.length; i++) {
			const field = fields[i];
			let slot = slots.get(field);
			if (slot === undefined) {
				if (!head || !(slots.size < maxFields)) throw new RangeError();
				slot = createStreamSlot();
				slots.set(field, slot);
				if (undo) undo[used++] = undefined;
			} else if (undo) {
				undo[used] = cloneStreamSlot(slot, undo[used]);
				used++;
			}
			setDecodedField(out, field, readSmoothValue(br, slot));
		}
		if (exact && !br.done) return null;
		used = 0;
	} finally {
		// Restore repeated fields in reverse order, including a new field
		// first introduced by the incomplete update.
		while (used) {
			const field = fields[--used];
			if (undo[used]) cloneStreamSlot(undo[used], slots.get(field));
			else slots.delete(field);
		}
		if (undo && undo.length <= 1024) spareUndo = undo;
	}
	if (head) {
		if (slots && !current) dict.slots.set(key, slots);
		commitHead(dict, key, slots, head);
	}
	dict.baseline.set(key, out);
	return out;
}

function commitHead(dict, key, slots, head) {
	if (slots) {
		const size = slots.size;
		for (let i = 0; i < head.litPairs.length; i += 2) slots.delete(head.litPairs[i]);
		for (let i = 0; i < head.remFields.length; i++) slots.delete(head.remFields[i]);
		if (size !== slots.size) numericOrders.delete(slots);
	}
	dict.lastNum.set(key, head.numFields);
}

function readSingleDelta(r, dict, key, same, evicted) {
	const head = same ? null : readDeltaHead(r, dict);
	const br = same || head.numFields.length ? new BitReader(r._buf, r.pos) : null;
	if (!br && !r.done) return null;
	const data = applyDeltaEntry(dict, key, head, br, !!br, evicted);
	if (data === null) return null;
	// The bit reader consumed the complete tail, including its padding.
	r.pos = r._buf.length;
	if (head?.stagedFields) commitStagedKeys(dict.fields, head.stagedFields);
	return data;
}

let spareUndo;

// Known stream maps keep their last resolved field order. Key changes
// and general groups invalidate it before a stream can be replaced.
const numericOrders = /* @__PURE__ */ new WeakMap();
// Only repeated deltas can reuse the same id and stream map by row.
// Discard the array before parsing, so even a failed group cannot retain
// partial heads. A single update or reassignment breaks the sequence.
const knownRows = /* @__PURE__ */ new WeakMap();

// The row of an entity without streamed numbers in this group.
const noStreams = { list: [], fields: [] };

/**
 * Read a group of distinct entities in one pass. Known streams change in place
 * and are restored on failure; everything else waits for the last bit. Return
 * undefined for a group that needs the general decoder (a new field name, a
 * reassigned id, a full dictionary, a repeated entity or a binary state), null
 * for a malformed payload.
 * @param {ByteReader} r
 * @param {SmoothDecodeDict} dict
 * @param {number} count
 */
function readKnownBatch(r, dict, count) {
	const rows = knownRows.get(dict) ?? [];
	knownRows.delete(dict);
	if (rows.length !== count) rows.length = count;
	// Not sized in advance: the app gets this list, and it should have no holes.
	const updates = [];
	const seen = {};
	// Entities without streams, and the ids that this group assigns.
	let opened;
	let assigned;
	for (let i = 0; i < count; i++) {
		const sub = r.u8();
		const ref = r.varint();
		let order = rows[i];
		let key;
		if (order?.ref === ref) key = order.key;
		else {
			order = undefined;
			if (ref === 0) {
				// A leading zero assigns an id. It is read again with its key.
				r.pos--;
				key = readStagedKey(r, dict, assigned ??= createStagedKeys());
				if (assigned.addedCount * 2 !== assigned.list.length) return;
			} else {
				key = dict.byId.get(ref - 2);
				if (key === undefined) return;
			}
		}
		if (sub === OP_XY || sub === OP_STATE) {
			const data = sub === OP_XY ? readXYPair(r) : JSON.parse(r.str());
			if (sub === OP_XY && data === null) return null;
			updates[i] = { key, data };
			rows[i] = noStreams;
			continue;
		}
		if (!order) {
			let streams = dict.slots.get(key);
			if (streams) order = numericOrders.get(streams);
			else {
				// The streams of a new entity stay out of the dictionary until the end.
				if (opened?.has(key) || dict.baseline.size + count > dict.maxEntries) return;
				(opened ??= new Set()).add(key);
			}
			if (!order) {
				order = { key, ref: 0, streams: streams ?? new Map(), seen: null, fields: null, list: [], head: undefined };
				if (streams) numericOrders.set(streams, order);
			}
			// A row that assigned its id never matches the next assignment.
			order.ref = ref || -1;
		}
		if (order.seen === seen) return;
		order.seen = seen;
		if (sub === OP_REMOVE) {
			updates[i] = { key, remove: true };
			rows[i] = noStreams;
			continue;
		}
		if (sub !== OP_STATE_DELTA && sub !== OP_STATE_DELTA_SAME) return;
		let streams = order.streams;
		const base = dict.baseline.get(key);
		let head;
		if (sub === OP_STATE_DELTA) {
			head = readDeltaHead(r, dict);
			if (head.stagedFields) return;
		}
		const fields = head ? head.numFields : dict.lastNum.get(key);
		if (!head && !fields?.length) return null;
		if (order.fields !== fields) {
			order.fields = null;
			const list = order.list;
			list.length = fields.length;
			for (let j = 0; j < fields.length; j++) {
				const field = fields[j];
				let stream = streams.get(field);
				if (!stream) {
					if (!head) return null;
					// A full entity gets room when a later row reassigns its id.
					if (streams.size >= dict.fields.maxEntries) return;
					// Duplicate fields use the same provisional stream.
					if (!(streams instanceof StagedMap) && !opened?.has(key)) streams = new StagedMap(streams);
					streams.set(field, stream = createStreamSlot());
				}
				list[j] = stream;
			}
			order.fields = fields;
		}
		const data = head ? buildDeltaBase(base, head.litPairs, head.remFields) : { ...base };
		rows[i] = head ? { list: order.list, fields, head, streams } : order;
		updates[i] = { key, data };
	}
	if (!readStreams(new BitReader(r._buf, r.pos), rows, updates)) return null;
	if (assigned) commitStagedKeys(dict, assigned);
	for (let i = 0; i < count; i++) {
		const { key, data } = updates[i];
		const { head, streams } = rows[i];
		if (!streams) {
			if (updates[i].remove) clearKeyState(dict, key);
			continue;
		}
		if (head) {
			commitHead(dict, key, streams, head);
			if (streams instanceof StagedMap) streams.commit();
			else if (opened?.has(key) && streams.size) dict.slots.set(key, streams);
			// Resolve a changed list again after the new streams take effect.
			rows[i] = undefined;
		}
		dict.baseline.set(key, data);
	}
	knownRows.set(dict, rows);
	return updates;
}

/**
 * Read every number of a frame with resolved streams, up to its
 * exact end. A frame that fails leaves all of the streams as they were.
 * @param {BitReader} br
 * @param {Array<{ list: Array<ReturnType<typeof createStreamSlot>>, fields: string[] }>} rows
 * @param {Array<{ data: Record<string, any> }>} updates
 * @returns {boolean}
 */
function readStreams(br, rows, updates) {
	const undo = spareUndo ?? [];
	spareUndo = undefined;
	let used = 0;
	try {
		for (let i = 0; i < rows.length; i++) {
			const { fields, list } = rows[i];
			const data = updates[i].data;
			for (let j = 0; j < fields.length; j++) {
				const f = fields[j];
				const stream = list[j];
				undo[used] = cloneStreamSlot(stream, undo[used]);
				used++;
				setDecodedField(data, f, readSmoothValue(br, stream));
			}
		}
		if (!br.done) return false;
		used = 0;
		return true;
	} finally {
		// If we leave early restore even the last partial stream. The
		// first snapshot of a repeated field is its original state.
		if (used) {
			let at = 0;
			for (let i = 0; at < used; i++) {
				const { list } = rows[i];
				for (let j = Math.min(used - at, list.length) - 1; j >= 0; j--) cloneStreamSlot(undo[at + j], list[j]);
				at += list.length;
			}
		}
		if (undo.length <= 1024) spareUndo = undo;
	}
}

function createStagedKeys(stageEviction) {
	return { byId: null, list: [], addedCount: 0, stageEviction };
}

function clearKeyState(dict, key) {
	dict.baseline.delete(key);
	dict.slots.delete(key);
	dict.lastNum.delete(key);
}

const INVALID = {};

function readBinaryState(r, decodeBinary, exact) {
	if (typeof decodeBinary !== 'function') return INVALID;
	const len = r.varint();
	if (!Number.isSafeInteger(len) || len === 0 || len > MAX_BINARY_STATE_BYTES || (exact ? len !== r.remaining : len > r.remaining)) {
		return INVALID;
	}
	return decodeBinary(r.bytes(len));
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
export function decodeSmooth(payload, state, schemaVersion = SMOOTH_SCHEMA_VERSION, options) {
	if (schemaVersion !== SMOOTH_SCHEMA_VERSION) return null;
	const dict = state != null && state.byId instanceof Map ? state : null;
	if (!dict) return null;
	const decodeBinary = options?.decodeBinary !== undefined ? options.decodeBinary : dict.decodeBinary;
	try {
		const r = new StateReader(payload);
		const op = r.u8();
		switch (op) {
			case OP_STATE_DELTA:
			case OP_STATE_DELTA_SAME:
			case OP_STATE:
			case OP_STATE_BINARY:
			case OP_XY:
			case OP_REMOVE: {
				const t = op === OP_REMOVE ? undefined : readDeltaStamp(r, dict.lastT);
				// Only a zero keyref can assign an id. A nonzero low group
				// lets existing references skip staging even on long varints.
				let evicted;
				const staged = (r._buf[r.pos] & 0x7f) ? null : createStagedKeys(k => { evicted = k; });
				const key = staged ? readStagedKey(r, dict, staged) : dict.readKey(r);
				if (key === null) return null;
				let data;
				if (op === OP_STATE_BINARY) {
					data = readBinaryState(r, decodeBinary, true);
					if (data === INVALID) return null;
				} else if (op === OP_XY) {
					data = readXYPair(r);
					if (data === null) return null;
				} else if (op === OP_STATE) {
					data = JSON.parse(r.str());
				} else if (op !== OP_REMOVE) {
					data = readSingleDelta(r, dict, key, op === OP_STATE_DELTA_SAME, evicted);
					if (data === null) return null;
				}
				if (!r.done) return null;
				knownRows.delete(dict);
				if (staged) commitStagedKeys(dict, staged);
				if (op === OP_REMOVE) {
					clearKeyState(dict, key);
					return { event: 'remove', data: { key } };
				}
				dict.lastT = t;
				return { event: 'update', data: { key, data }, t };
			}
			case OP_UPDATE_BATCH: {
				const t = readDeltaStamp(r, dict.lastT);
				const count = r.varint();
				if (!Number.isSafeInteger(count) || count === 0 || count > UPDATE_BATCH_MAX || count * 2 > r.remaining) return null;
				const start = r.pos;
				const known = readKnownBatch(r, dict, count);
				if (known === null) return null;
				if (known !== undefined) {
					dict.lastT = t;
					return { event: 'update-batch', data: { updates: known }, t };
				}
				// A general frame may follow already parsed literal values.
				r.pos = start;
				r.valueNodes = 0;
				let staged;
				const remove = key => clearKeyState(staged ??= stageDict(dict), key);
				const stagedKeys = createStagedKeys(remove);
				let stagedFields;
				const updates = [];
				// Plain updates can fill their result immediately. Defer only
				// the entries that touch a baseline or use the trailing bits.
				let pending;
				let anyBits = false;
				for (let i = 0; i < count; i++) {
					const sub = r.u8();
					const key = readStagedKey(r, dict, stagedKeys);
					if (key === null) return null;
					let data;
					if (sub === OP_XY) {
						data = readXYPair(r);
						if (data === null) return null;
					} else if (sub === OP_STATE) {
						data = JSON.parse(r.str());
					} else if (sub === OP_STATE_BINARY) {
						data = readBinaryState(r, decodeBinary, false);
						if (data === INVALID) return null;
					} else {
						let head = null;
						if (sub === OP_STATE_DELTA) {
							head = readDeltaHead(r, dict, stagedFields ??= createStagedKeys());
							if (head.numFields.length > 0) anyBits = true;
						} else if (sub === OP_STATE_DELTA_SAME) {
							anyBits = true;
						} else if (sub !== OP_REMOVE) return null;
						(pending ??= []).push({ i, sub, head });
					}
					updates[i] = sub === OP_REMOVE ? { key, remove: true } : { key, data };
				}
				if (!anyBits && !r.done) return null;
				const br = anyBits ? new BitReader(r._buf, r.pos) : null;
				if (pending) {
					staged ??= stageDict(dict);
					for (const { i, sub, head } of pending) {
						const update = updates[i];
						if (sub === OP_REMOVE) remove(update.key);
						else {
							update.data = applyDeltaEntry(staged, update.key, head, br);
							if (update.data === null) return null;
						}
					}
				}
				if (anyBits && !br.done) return null;

				dict.lastT = t;
				commitStagedKeys(dict, stagedKeys);
				if (stagedFields) commitStagedKeys(dict.fields, stagedFields);
				if (staged) commitStage(staged);
				knownRows.delete(dict);
				return { event: 'update-batch', data: { updates }, t };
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

				let state;
				if (sub === ACK_SUB_XY) {
					state = readXYPair(r);
					if (state === null) return null;
				} else if (sub === ACK_SUB_JSON) {
					state = JSON.parse(r.str());
				} else if (sub === ACK_SUB_VALUE) {
					state = readValue(r);
				} else if (sub === ACK_SUB_BINARY) {
					state = readBinaryState(r, decodeBinary, true);
					if (state === INVALID) return null;
				} else if (sub === ACK_SUB_DELTA) {
					const same = r.u8();
					if (same > 1) return null;
					state = readSingleDelta(r, dict.ack, '', same);
					if (state === null) return null;
					state = copyState(state);
				} else return null;
				if (!r.done) return null;
				dict.lastAckId = id;
				dict.lastAckT = t;
				return { event: 'ack', data: { id, state, t } };
			}
			default:
				return null;
		}
	} catch {
		return null;
	}
}
