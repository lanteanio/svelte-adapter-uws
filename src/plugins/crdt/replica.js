/**
 * Server-side CRDT document authority: the per-topic replica set behind
 * `live.doc` / `live.map` / `live.array`.
 *
 * One authority instance manages every active document topic for one
 * declaration: a per-topic Yjs replica (the authoritative copy new joiners
 * sync against), reference-counted lifecycle, the durable persistence
 * schedule, and the access-record normalization for the `{read, write,
 * comment}` guard. The wire stays the shipped CRDT codec's concern; this
 * module never frames bytes, it produces and consumes them:
 *
 *   - `acquire(topic)` loads the durable state once per cold topic (concurrent
 *     joiners coalesce on one in-flight load - the hydrate-stampede gate) and
 *     counts a reference.
 *   - `applyUpdate(topic, bytes)` merges an inbound update into the replica
 *     and returns the normalized bytes for the caller to fan out verbatim.
 *   - `diff(topic, stateVector)` answers a joiner's sync with exactly the
 *     structs it lacks; `stateVector(topic)` is the server's own summary so
 *     the client can upload what the SERVER lacks - the two-way exchange that
 *     makes reconnect and offline recovery one idempotent round trip.
 *   - `release(topic)` drops a reference; the last release runs the final
 *     store (edit-then-disconnect is never lost) and unloads the replica.
 *
 * Persistence is scheduled, never inline on the message path: a trailing
 * debounce (`debounceWait`) with a sustained-edit force (`debounceMaxWait`),
 * an update-count compaction trigger (`snapshotEvery`), and the on-empty
 * final store (`persistOnEmpty`). The durable artifact is always the full
 * document state in one blob (`encodeStateAsUpdate`), captured synchronously
 * at schedule time so a consistent point is stored; the host app owns the
 * I/O through the `persist.load` / `persist.store` hooks and this module owns
 * only the schedule. A flapping client cannot multiply `store` calls: the
 * debounce coalesces and the final store runs once per empty transition.
 *
 * The scheduled path is best-effort by design (a failed store retries, an
 * operator watches `onError`), but an EXPLICIT flush - `persistNow()`, the
 * shutdown path - is not: it is bounded by a deadline so a host store that
 * never settles cannot wedge the exit, and it resolves to the per-topic
 * outcome (durable / declined / failed / timed out / still dirty) so a caller
 * can never mistake "every store rejected" for "everything is durable". The
 * host's own I/O is bounded with it: each `load` / `store` call receives an
 * `AbortSignal` that fires when the flush deadline expires or the authority
 * is torn down. Giving up on a write is never the same as it succeeding: an
 * abandoned store's answer is discarded whatever it turns out to be - the
 * alternative, trusting whatever a cancelled write reports, is how a flush
 * would report bytes durable that were never written. When it was a flush
 * deadline that gave up, the captured state also goes back to dirty and the
 * retry schedule takes it; a teardown (`drop`, `destroy`) has no record left
 * to reschedule and is not a persistence fault either.
 *
 * The document bytes are opaque to the wire codec but NOT to this module:
 * this is the one place the CRDT library lives server-side. Yjs types never
 * leak through the public surface.
 *
 * @module svelte-adapter-uws/plugins/crdt/replica
 */

import { isUtf8 } from 'node:buffer';
import * as Y from 'yjs';
import { now, monotonicNow, randomU32, setTimer, clearTimer } from '../../runtime/runtime.js';

import { readPluginOptions, assertBooleanOption, assertTimerCeiling } from '../_shared/options.js';

const OPTION_KEYS = new Set([
	'persist', 'debounceWait', 'debounceMaxWait', 'snapshotEvery', 'flushTimeout', 'persistOnEmpty', 'gc', 'onError',
	'maxUpdateBytes', 'maxDocumentBytes', 'maxClusterUpdateBytes',
	'maxRootTypes', 'maxSamePositionInserts', 'maxUpdateStructs'
]);
const PERSIST_OPTION_KEYS = new Set(['load', 'store']);
const APPLY_OPTION_KEYS = new Set(['source']);

/** Default ceiling on a single client CRDT update (256 KiB). */
const DEFAULT_MAX_UPDATE_BYTES = 256 * 1024;
/** Default ceiling on a topic's retained + pending CRDT state (1 MiB). */
const DEFAULT_MAX_DOCUMENT_BYTES = 1024 * 1024;
/** Default ceiling on distinct root types per CRDT document (bounds Yjs O(R^2) encode). */
const DEFAULT_MAX_ROOT_TYPES = 1024;
/** Default ceiling on concurrent inserts targeting one YATA position (blunts O(K^2) sibling scans). */
const DEFAULT_MAX_SAME_POSITION_INSERTS = 256;
/** Default ceiling on structs in a single client update frame. */
const DEFAULT_MAX_UPDATE_STRUCTS = 4096;
/** Canonical byte length of an empty Yjs v1 document update (`[0, 0]`). */
const EMPTY_DOC_ENCODED_BYTES = 2;

/** Detect document budget and typed admission support through a namespace import. */
export const features = /* @__PURE__ */ Object.freeze({
	documentBudget: true,
	rootTypesLimit: true,
	samePositionInsertLimit: true
});

/**
 * Typed error raised when a CRDT persistence load violates structural
 * validation or the configured document budget.
 */
export class CrdtAuthorityError extends Error {
	/**
	 * @param {'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'MALFORMED_UPDATE'} code
	 * @param {string} message
	 * @param {{ limit?: number, actual?: number }} [details]
	 */
	constructor(code, message, details = undefined) {
		super(message);
		this.name = 'CrdtAuthorityError';
		this.code = code;
		if (details && details.limit !== undefined) this.limit = details.limit;
		if (details && details.actual !== undefined) this.actual = details.actual;
	}
}

/**
 * Transaction origin tag for updates applied from the wire, so a hook on the
 * document's own `update` event (none in this module, but a power user can
 * reach the doc in a test) can tell a remote merge from a local mutation.
 * A module-private object reference cannot collide with any app origin.
 */
const REMOTE_ORIGIN = Object.freeze({ crdt: 'remote' });
const MAX_CACHED_NOOP_BYTES = 256;
/** Larger proven no-ops an authority keeps, each at most DEFAULT_MAX_UPDATE_BYTES. */
const MAX_LARGE_REPEATS = 8;
/** Ceiling on the bytes of all larger proven no-ops an authority keeps. */
const MAX_LARGE_REPEAT_BYTES = 1024 * 1024;
// Match lib0/string.utf8TextDecoder (`ignoreBOM: true`) so leading U+FEFF bytes
// are preserved verbatim instead of stripped into colliding root names.
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const ALLOWED_CONTENT_DOC_OPTS = new Set(['gc', 'autoLoad', 'shouldLoad', 'meta']);
const MAX_ANY_DEPTH = 512;

/**
 * Normalize opaque CRDT bytes with an explicit length ceiling checked BEFORE
 * copying a JSON `number[]` into a `Uint8Array`. Returns a typed outcome so
 * callers can distinguish oversized payloads from malformed values without
 * allocating for over-cap arrays.
 * @param {any} bytes
 * @param {number} maxBytes
 * @returns {{ ok: true, bytes: Uint8Array } | { ok: false, reason: 'too_large', length: number } | { ok: false, reason: 'malformed' }}
 */
function normalizeBoundedBytes(bytes, maxBytes) {
	if (bytes instanceof Uint8Array) {
		if (bytes.byteLength > maxBytes) return { ok: false, reason: 'too_large', length: bytes.byteLength };
		return { ok: true, bytes };
	}
	if (!Array.isArray(bytes)) return { ok: false, reason: 'malformed' };
	const len = bytes.length;
	if (len > maxBytes) return { ok: false, reason: 'too_large', length: len };
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const b = bytes[i];
		if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b > 255) return { ok: false, reason: 'malformed' };
		out[i] = b;
	}
	return { ok: true, bytes: out };
}

/**
 * Total byte size of unintegrated pending structures retained on `doc.store`.
 * Both `pendingStructs.update` and `pendingDs` are v2 buffers held in memory
 * alongside the integrated struct store when out-of-order updates or deletes
 * arrive ahead of their predecessors.
 * @param {Y.Doc} doc
 * @returns {number}
 */
function pendingBytesOf(doc) {
	const ps = doc.store.pendingStructs?.update?.byteLength ?? 0;
	const pd = doc.store.pendingDs?.byteLength ?? 0;
	return ps + pd;
}

/** Encode the integrated history without merging the retained V2 buffers. @param {Y.Doc} doc */
function encodeIntegrated(doc) {
	const store = doc.store;
	const { pendingStructs, pendingDs } = store;
	if (!pendingStructs && !pendingDs) return Y.encodeStateAsUpdate(doc);
	store.pendingStructs = null;
	store.pendingDs = null;
	try {
		return Y.encodeStateAsUpdate(doc);
	} finally {
		store.pendingStructs = pendingStructs;
		store.pendingDs = pendingDs;
	}
}

/**
 * Measure the integrated prefix and the exact snapshot with a single history
 * encode. Keep Yjs's V1 merge order and empty target vector for the pending
 * tail so the snapshot also works for persistence and replica reconstruction.
 * @param {Y.Doc} doc
 */
function measureDocument(doc) {
	const integrated = encodeIntegrated(doc);
	const { pendingStructs, pendingDs } = doc.store;
	let encoded = integrated;
	if (pendingStructs || pendingDs) {
		const updates = [integrated];
		if (pendingDs) updates.push(Y.convertUpdateFormatV2ToV1(pendingDs));
		if (pendingStructs) {
			const tail = Y.diffUpdateV2(pendingStructs.update, new Uint8Array([0]));
			updates.push(Y.convertUpdateFormatV2ToV1(tail));
		}
		encoded = Y.mergeUpdates(updates);
	}
	const encodedBytes = encoded.byteLength;
	const pendingBytes = pendingBytesOf(doc);
	return { encoded, integratedBytes: integrated.byteLength, encodedBytes, pendingBytes, totalBytes: encodedBytes + pendingBytes };
}

/**
 * Yjs collects an event at every ancestor of each changed container. A
 * deeply nested edit can take gigabytes. The server has no type observers.
 * @param {Y.Transaction} transaction
 */
function suppressNestedEvents(transaction) {
	// With its event a text also asks for the cleanup of its formatting.
	if (!transaction.local) for (const type of transaction.changed.keys()) {
		if (type instanceof Y.Text && type._hasFormatting && !type._item?.deleted) transaction._needFormattingCleanup = true;
	}
	transaction.changed.clear();
}

/**
 * Capture visible changes before Yjs calls the listener that clears them.
 * Only a transaction with no visible changes or deletes needs a clock check:
 * integrating an already deleted struct can still advance a writer.
 * @param {Y.Doc} doc
 * @param {Uint8Array} bytes
 */
function applyAndDetectChange(doc, bytes) {
	let changed = false;
	const tx = Y.transact(doc, transaction => {
		try {
			Y.applyUpdate(doc, bytes, REMOTE_ORIGIN);
			changed = transaction.changed.size > 0;
		} finally {
			// The authority's untyped roots have no ancestor events. Install
			// the listener on the first nested change, before Yjs cleans up
			// this transaction. Its listener set keeps one copy per document,
			// including for follow-up transactions that clean up formatting.
			for (const type of transaction.changed.keys()) {
				if (type._item === null) continue;
				doc.on('beforeObserverCalls', suppressNestedEvents);
				break;
			}
		}
		return transaction;
	}, REMOTE_ORIGIN);
	if (changed || tx.deleteSet.clients.size > 0) return true;
	for (const [client, clock] of tx.afterState) {
		if (tx.beforeState.get(client) !== clock) return true;
	}
	return false;
}

/** @param {Uint8Array | null | undefined} left @param {Uint8Array | null | undefined} right */
function sameBytes(left, right) {
	if (left === right) return true;
	if (!left || !right || left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
	return true;
}

/** @param {unknown} value */
function isNonNegSafeInt(value) {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validate a Yjs ID reference on an inbound Item: non-negative safe integers
 * and never a same-client self or future clock reference (which Yjs skips
 * during missing-dependency checks and then crashes on mid-apply after
 * integrating earlier clients).
 * @param {any} ref
 * @param {number} client
 * @param {number} clock
 */
function isValidItemRef(ref, client, clock) {
	if (ref === null || ref === undefined) return true;
	if (!isNonNegSafeInt(ref.client) || !isNonNegSafeInt(ref.clock)) return false;
	return !(ref.client === client && ref.clock >= clock);
}

/**
 * Strict bounded unsigned varint reader for Yjs v1 framing: rejects truncated
 * input, values above MAX_SAFE_INTEGER, and overlong continuation chains
 * (which lib0's readVarUint decodes to NaN once the multiplier overflows).
 * @param {Uint8Array} u8
 * @param {{ pos: number }} state
 * @returns {number} non-negative safe integer, or -1 if malformed
 */
function readStrictVarUint(u8, state) {
	let num = 0;
	let mult = 1;
	const len = u8.length;
	for (let k = 0; k < 8; k++) {
		if (state.pos >= len) return -1;
		const r = u8[state.pos++];
		num += (r & 0x7f) * mult;
		if (r < 0x80) return Number.isSafeInteger(num) ? num : -1;
		if (k === 7 || num > Number.MAX_SAFE_INTEGER) return -1;
		mult *= 128;
	}
	return -1;
}

/**
 * Strict bounded signed varint skipper matching lib0/decoding readVarInt.
 * @param {Uint8Array} u8
 * @param {{ pos: number }} state
 * @returns {boolean}
 */
function skipStrictVarInt(u8, state) {
	const len = u8.length;
	if (state.pos >= len) return false;
	let r = u8[state.pos++];
	let num = r & 0x3f;
	if ((r & 0x80) === 0) return true;
	let mult = 64;
	for (let k = 1; k < 8; k++) {
		if (state.pos >= len) return false;
		r = u8[state.pos++];
		num += (r & 0x7f) * mult;
		if (r < 0x80) return Number.isSafeInteger(num);
		if (k === 7 || num > Number.MAX_SAFE_INTEGER) return false;
		mult *= 128;
	}
	return false;
}

/**
 * @param {Uint8Array} u8
 * @param {{ pos: number }} state
 * @returns {boolean}
 */
function skipVarBytes(u8, state) {
	const byteLen = readStrictVarUint(u8, state);
	if (byteLen < 0 || state.pos + byteLen > u8.length) return false;
	state.pos += byteLen;
	return true;
}

/**
 * Iteratively validate one lib0 `readAny` value: checks every tag, bounded
 * varints, depth limit, and rejects `__proto__` object keys (which mutate
 * decoded object prototypes in lib0's readAny).
 * @param {Uint8Array} u8
 * @param {{ pos: number }} state
 * @returns {boolean}
 */
function skipAny(u8, state) {
	const stack = [0];
	while (stack.length > 0) {
		const entry = /** @type {number} */ (stack.pop());
		const depth = entry >> 1;
		if ((entry & 1) === 1) {
			const keyLen = readStrictVarUint(u8, state);
			if (keyLen < 0 || state.pos + keyLen > u8.length) return false;
			if (keyLen === 9 && UTF8_DECODER.decode(u8.subarray(state.pos, state.pos + keyLen)) === '__proto__') {
				return false;
			}
			state.pos += keyLen;
			continue;
		}
		if (state.pos >= u8.length) return false;
		const tag = u8[state.pos++];
		switch (tag) {
			case 127: // undefined
			case 126: // null
			case 121: // false
			case 120: // true
				break;
			case 125: // varInt
				if (!skipStrictVarInt(u8, state)) return false;
				break;
			case 124: // float32
				if (state.pos + 4 > u8.length) return false;
				state.pos += 4;
				break;
			case 123: // float64
			case 122: // bigint64
				if (state.pos + 8 > u8.length) return false;
				state.pos += 8;
				break;
			case 119: // string
			case 116: // Uint8Array
				if (!skipVarBytes(u8, state)) return false;
				break;
			case 118: { // object
				const count = readStrictVarUint(u8, state);
				const remaining = u8.length - state.pos;
				if (count < 0 || count > Math.floor(remaining / 2) || stack.length + count * 2 > remaining || depth >= MAX_ANY_DEPTH) {
					return false;
				}
				const nextVal = (depth + 1) << 1;
				const nextKey = nextVal | 1;
				for (let i = 0; i < count; i++) stack.push(nextVal, nextKey);
				break;
			}
			case 117: { // array
				const count = readStrictVarUint(u8, state);
				const remaining = u8.length - state.pos;
				if (count < 0 || count > remaining || stack.length + count > remaining || depth >= MAX_ANY_DEPTH) {
					return false;
				}
				const nextVal = (depth + 1) << 1;
				for (let i = 0; i < count; i++) stack.push(nextVal);
				break;
			}
			default:
				return false;
		}
	}
	return true;
}

/**
 * Validate the `opts` map of a ContentDoc item before `readContentDoc` runs
 * `new Doc({ guid, ...opts })`, preventing crafted keys such as `guid` or
 * `gcFilter` from poisoning the replica and breaking subsequent encoding.
 * @param {Uint8Array} u8
 * @param {{ pos: number }} state
 * @returns {boolean}
 */
function scanContentDocOpts(u8, state) {
	if (state.pos >= u8.length || u8[state.pos++] !== 118) return false;
	const count = readStrictVarUint(u8, state);
	if (count < 0 || count > Math.floor((u8.length - state.pos) / 2)) return false;
	for (let i = 0; i < count; i++) {
		const keyLen = readStrictVarUint(u8, state);
		if (keyLen < 0 || state.pos + keyLen > u8.length) return false;
		const key = UTF8_DECODER.decode(u8.subarray(state.pos, state.pos + keyLen));
		state.pos += keyLen;
		if (!ALLOWED_CONTENT_DOC_OPTS.has(key)) return false;
		if (key === 'meta') {
			if (!skipAny(u8, state)) return false;
		} else {
			if (state.pos >= u8.length) return false;
			const tag = u8[state.pos++];
			if (tag !== 120 && tag !== 121) return false;
		}
	}
	return true;
}

/**
 * Per-source admission ceilings, fixed for an authority's lifetime.
 * @typedef {{ maxRootTypes?: number, maxSamePositionInserts?: number, maxUpdateStructs?: number }} AdmissionLimits
 */

/**
 * Strictly validate Yjs v1 wire framing before calling Y.decodeUpdate:
 * - bounded safe varints (rejects NaN / overflow / truncation)
 * - unique client IDs across struct sections and numberOfStructs > 0
 * - exact Skip tag (info === 10), valid content tags (1..9), safe ContentDoc opts
 * - unique DeleteSet clients with strictly ascending non-overlapping ranges
 * - zero trailing bytes past the DeleteSet
 * - optional O(frame) enforcement of maxUpdateStructs, maxRootTypes, and
 *   per-frame same-position concurrent inserts before Yjs decodes structs
 * - `sameAnchor` when an item not yet covered by `doc` has an origin equal to
 *   its rightOrigin, and with `structs` the byte layout of every struct
 * @param {Uint8Array} u8
 * @param {AdmissionLimits | undefined} limits
 * @param {Y.Doc | null} [doc]
 * @param {Set<string> | null} [knownRoots]
 * @param {ScannedStruct[] | null} [structSink]
 * @returns {{
 *   ok: boolean,
 *   refusalCode?: 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX',
 *   limit?: number,
 *   actual?: number,
 *   newRoots?: Set<string> | null,
 *   sameAnchor?: boolean
 * }}
 */
function scanUpdateV1(u8, limits, doc = null, knownRoots = null, structSink = null) {
	const state = { pos: 0 };
	const numClients = readStrictVarUint(u8, state);
	if (numClients < 0 || numClients > u8.length - state.pos) return { ok: false };
	const maxRootTypes = limits?.maxRootTypes ?? Infinity;
	const maxSamePositionInserts = limits?.maxSamePositionInserts ?? Infinity;
	const maxUpdateStructs = limits?.maxUpdateStructs ?? Infinity;
	const docStore = doc ? doc.store : null;
	let sameAnchor = false;
	const trackRoots = knownRoots !== null;
	const checkRootCap = Number.isFinite(maxRootTypes);
	const checkSlotCap = Number.isFinite(maxSamePositionInserts);
	const checkStructCap = Number.isFinite(maxUpdateStructs);
	/** @type {Set<string> | null} */
	let newRoots = null;
	/** @type {Uint8Array[] | null} */
	let deferredCoveredRoots = null;
	let hasUncoveredStruct = false;
	/** @type {Map<string, number> | null} */
	let slotCounts = null;
	let totalStructs = 0;
	/** @type {Set<number> | null} */
	const seenStructClients = numClients > 1 ? new Set() : null;
	for (let c = 0; c < numClients; c++) {
		const numberOfStructs = readStrictVarUint(u8, state);
		if (numberOfStructs <= 0 || numberOfStructs > u8.length - state.pos) return { ok: false };
		totalStructs += numberOfStructs;
		if (checkStructCap && totalStructs > maxUpdateStructs) {
			return { ok: false, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxUpdateStructs, actual: totalStructs };
		}
		const client = readStrictVarUint(u8, state);
		if (client < 0 || seenStructClients?.has(client)) return { ok: false };
		seenStructClients?.add(client);
		let clock = readStrictVarUint(u8, state);
		if (clock < 0) return { ok: false };
		const baseClock = docStore ? Y.getState(docStore, client) : 0;
		for (let i = 0; i < numberOfStructs; i++) {
			if (state.pos >= u8.length) return { ok: false };
			const infoPos = state.pos;
			const startClock = clock;
			const info = u8[state.pos++];
			const tag = info & 31;
			if (tag === 0) {
				const len = readStrictVarUint(u8, state);
				if (len <= 0 || !Number.isSafeInteger(clock + len)) return { ok: false };
				clock += len;
				if (baseClock === 0 || clock > baseClock) hasUncoveredStruct = true;
				structSink?.push({ kind: 'gc', client, clock: startClock, end: clock, infoPos, rightOrigin: null, rStart: -1, rEnd: -1, sameAnchor: false });
			} else if (tag === 10) {
				if (info !== 10) return { ok: false };
				const len = readStrictVarUint(u8, state);
				if (len <= 0 || !Number.isSafeInteger(clock + len)) return { ok: false };
				clock += len;
				if (baseClock === 0 || clock > baseClock) hasUncoveredStruct = true;
				structSink?.push({ kind: 'skip', client, clock: startClock, end: clock, infoPos, rightOrigin: null, rStart: -1, rEnd: -1, sameAnchor: false });
			} else if (tag >= 1 && tag <= 9) {
				const hasOrigin = (info & 128) !== 0;
				const hasRightOrigin = (info & 64) !== 0;
				let oClient = -1;
				let oClock = -1;
				let rClient = -1;
				let rClock = -1;
				if (hasOrigin) {
					oClient = readStrictVarUint(u8, state);
					oClock = readStrictVarUint(u8, state);
					if (oClient < 0 || oClock < 0) return { ok: false };
				}
				const rStart = state.pos;
				if (hasRightOrigin) {
					rClient = readStrictVarUint(u8, state);
					rClock = readStrictVarUint(u8, state);
					if (rClient < 0 || rClock < 0) return { ok: false };
				}
				const rEnd = state.pos;
				/** @type {Uint8Array | null} */
				let nameSlice = null;
				let parentClient = -1;
				let parentClock = -1;
				/** @type {Uint8Array | null} */
				let subSlice = null;
				if (!hasOrigin && !hasRightOrigin) {
					const parentInfo = readStrictVarUint(u8, state);
					if (parentInfo !== 0 && parentInfo !== 1) return { ok: false };
					if (parentInfo === 1) {
						const nameLen = readStrictVarUint(u8, state);
						if (nameLen < 0 || state.pos + nameLen > u8.length) return { ok: false };
						nameSlice = u8.subarray(state.pos, state.pos + nameLen);
						if (!isUtf8(nameSlice)) return { ok: false };
						state.pos += nameLen;
					} else {
						parentClient = readStrictVarUint(u8, state);
						parentClock = readStrictVarUint(u8, state);
						if (parentClient < 0 || parentClock < 0) return { ok: false };
					}
					if ((info & 32) !== 0) {
						const subLen = readStrictVarUint(u8, state);
						if (subLen < 0 || state.pos + subLen > u8.length) return { ok: false };
						subSlice = u8.subarray(state.pos, state.pos + subLen);
						if (!isUtf8(subSlice)) return { ok: false };
						state.pos += subLen;
					}
				}
				switch (tag) {
					case 1: { // ContentDeleted
						const len = readStrictVarUint(u8, state);
						if (len <= 0 || !Number.isSafeInteger(clock + len)) return { ok: false };
						clock += len;
						break;
					}
					case 2: { // ContentJSON
						const len = readStrictVarUint(u8, state);
						if (len <= 0 || len > u8.length - state.pos || !Number.isSafeInteger(clock + len)) return { ok: false };
						for (let k = 0; k < len; k++) {
							if (!skipVarBytes(u8, state)) return { ok: false };
						}
						clock += len;
						break;
					}
					case 3: // ContentBinary
					case 5: // ContentEmbed
						if (!skipVarBytes(u8, state) || !Number.isSafeInteger(clock + 1)) return { ok: false };
						clock += 1;
						break;
					case 4: { // ContentString
						const byteLen = readStrictVarUint(u8, state);
						if (byteLen <= 0 || state.pos + byteLen > u8.length) return { ok: false };
						const start = state.pos;
						const end = start + byteLen;
						let utf16Len = 0;
						let bits = 0;
						for (let p = start; p < end; p++) {
							const b = u8[p];
							bits |= b;
							if ((b & 0xc0) !== 0x80) utf16Len += b >= 0xf0 ? 2 : 1;
						}
						if (bits > 127 && !isUtf8(u8.subarray(start, end))) return { ok: false };
						if (utf16Len <= 0 || !Number.isSafeInteger(clock + utf16Len)) return { ok: false };
						state.pos = end;
						clock += utf16Len;
						break;
					}
					case 6: // ContentFormat
						if (!skipVarBytes(u8, state) || !skipVarBytes(u8, state) || !Number.isSafeInteger(clock + 1)) return { ok: false };
						clock += 1;
						break;
					case 7: { // ContentType
						const typeRef = readStrictVarUint(u8, state);
						if (typeRef < 0 || typeRef > 6) return { ok: false };
						if ((typeRef === 3 || typeRef === 5) && !skipVarBytes(u8, state)) return { ok: false };
						if (!Number.isSafeInteger(clock + 1)) return { ok: false };
						clock += 1;
						break;
					}
					case 8: { // ContentAny
						const len = readStrictVarUint(u8, state);
						if (len <= 0 || len > u8.length - state.pos || !Number.isSafeInteger(clock + len)) return { ok: false };
						for (let k = 0; k < len; k++) {
							if (!skipAny(u8, state)) return { ok: false };
						}
						clock += len;
						break;
					}
					case 9: // ContentDoc
						if (!skipVarBytes(u8, state) || !scanContentDocOpts(u8, state) || !Number.isSafeInteger(clock + 1)) return { ok: false };
						clock += 1;
						break;
				}
				// Covered duplicate structs skip eager UTF-8 decoding and slot counting.
				// Because Yjs `readClientsStructRefs` calls `doc.get(rootName)` before
				// checking `localClock`, defer covered root slices and enforce `maxRootTypes`
				// below whenever the update has any uncovered struct or delete entry that
				// could cause `Y.applyUpdate` to run.
				const uncovered = baseClock === 0 || clock > baseClock;
				const itemSameAnchor = uncovered && hasOrigin && hasRightOrigin && oClient === rClient && oClock === rClock;
				if (itemSameAnchor) sameAnchor = true;
				structSink?.push({
					kind: 'item', client, clock: startClock, end: clock, infoPos,
					rightOrigin: hasRightOrigin ? { client: rClient, clock: rClock } : null,
					rStart, rEnd, sameAnchor: itemSameAnchor
				});
				if (uncovered) {
					hasUncoveredStruct = true;
					let rootName = null;
					if (nameSlice !== null && (trackRoots || checkSlotCap)) {
						rootName = UTF8_DECODER.decode(nameSlice);
						if (trackRoots && !knownRoots.has(rootName)) {
							if (newRoots === null) newRoots = new Set();
							if (!newRoots.has(rootName)) {
								newRoots.add(rootName);
								const totalRoots = knownRoots.size + newRoots.size;
								if (checkRootCap && totalRoots > maxRootTypes) {
									return { ok: false, refusalCode: 'ROOT_TYPES_LIMIT_EXCEEDED', limit: maxRootTypes, actual: totalRoots };
								}
							}
						}
					}
					if (checkSlotCap) {
						let slotKey;
						if (hasOrigin || hasRightOrigin) {
							slotKey = (hasOrigin ? oClient + ':' + oClock : '') + '>' + (hasRightOrigin ? rClient + ':' + rClock : '');
						} else {
							const pKey = rootName !== null ? 'r:' + rootName : 'i:' + parentClient + ':' + parentClock;
							const parentSub = subSlice !== null ? UTF8_DECODER.decode(subSlice) : null;
							slotKey = parentSub !== null ? pKey + '\0' + parentSub : pKey;
						}
						if (slotCounts === null) slotCounts = new Map();
						const nextCount = (slotCounts.get(slotKey) ?? 0) + 1;
						if (nextCount > maxSamePositionInserts) {
							return { ok: false, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxSamePositionInserts, actual: nextCount };
						}
						slotCounts.set(slotKey, nextCount);
					}
				} else if (nameSlice !== null && trackRoots) {
					if (deferredCoveredRoots === null) deferredCoveredRoots = [];
					deferredCoveredRoots.push(nameSlice);
				}
			} else {
				return { ok: false };
			}
		}
	}
	const numDsClients = readStrictVarUint(u8, state);
	if (numDsClients < 0 || numDsClients > u8.length - state.pos) return { ok: false };
	/** @type {Set<number> | null} */
	const seenDsClients = numDsClients > 1 ? new Set() : null;
	for (let c = 0; c < numDsClients; c++) {
		const client = readStrictVarUint(u8, state);
		if (client < 0 || seenDsClients?.has(client)) return { ok: false };
		seenDsClients?.add(client);
		const numDels = readStrictVarUint(u8, state);
		if (numDels < 0 || numDels > Math.floor((u8.length - state.pos) / 2)) return { ok: false };
		let prevEnd = 0;
		for (let i = 0; i < numDels; i++) {
			const dClock = readStrictVarUint(u8, state);
			const dLen = readStrictVarUint(u8, state);
			if (dClock < prevEnd || dLen <= 0 || !Number.isSafeInteger(dClock + dLen)) return { ok: false };
			prevEnd = dClock + dLen;
		}
	}
	if (state.pos !== u8.length) return { ok: false };
	if (deferredCoveredRoots !== null && (hasUncoveredStruct || numDsClients > 0)) {
		for (let i = 0; i < deferredCoveredRoots.length; i++) {
			const rootName = UTF8_DECODER.decode(deferredCoveredRoots[i]);
			if (!knownRoots.has(rootName)) {
				if (newRoots === null) newRoots = new Set();
				if (!newRoots.has(rootName)) {
					newRoots.add(rootName);
					const totalRoots = knownRoots.size + newRoots.size;
					if (checkRootCap && totalRoots > maxRootTypes) {
						return { ok: false, refusalCode: 'ROOT_TYPES_LIMIT_EXCEEDED', limit: maxRootTypes, actual: totalRoots };
					}
				}
			}
		}
	}
	return { ok: true, newRoots, sameAnchor };
}

/**
 * @typedef {{
 *   kind: 'item' | 'gc' | 'skip',
 *   client: number,
 *   clock: number,
 *   end: number,
 *   infoPos: number,
 *   rightOrigin: { client: number, clock: number } | null,
 *   rStart: number,
 *   rEnd: number,
 *   sameAnchor: boolean
 * }} ScannedStruct
 */

/** A same-anchor item whose origin unit is a GC struct: Yjs turns it into one too. */
const KEEP_ANCHOR = Symbol('keep');
/** A same-anchor item whose origin unit is neither integrated nor in the frame. */
const UNRESOLVED_ANCHOR = Symbol('unresolved');

/** @param {Uint8Array} out @param {number} pos @param {number} n */
function writeVarUint(out, pos, n) {
	while (n > 0x7f) {
		out[pos++] = 0x80 | (n % 128);
		n = Math.floor(n / 128);
	}
	out[pos++] = n;
	return pos;
}

/**
 * Give every not yet integrated item whose origin equals its rightOrigin the
 * rightOrigin of the item that holds that origin unit, taken from the frame
 * or from `doc`, or no rightOrigin when that item has none.
 *
 * Y.UndoManager emits this shape when it restores content. Yjs integrates it
 * against two different neighbours depending on how the holding item is
 * split, so a live subscriber and a replica rebuilt from encoded state can
 * order it differently. Rewritten, it is an ordinary insert right after its
 * origin that every replica places alike. An item whose origin unit is a GC
 * struct keeps its bytes, because Yjs turns it into a GC struct either way.
 *
 * @param {Uint8Array} u8 a frame `scanUpdateV1` accepts
 * @param {Y.Doc} doc
 * @returns {Uint8Array | null} the frame to admit in place of `u8`, or `null`
 *   when an origin cannot be resolved
 */
function rewriteSameAnchorItems(u8, doc) {
	/** @type {ScannedStruct[]} */
	const structs = [];
	if (!scanUpdateV1(u8, undefined, doc, null, structs).ok) return null;
	/** @type {Map<number, { from: number, to: number }>} */
	const sections = new Map();
	for (let i = 0; i < structs.length; i++) {
		const sec = sections.get(structs[i].client);
		if (sec === undefined) sections.set(structs[i].client, { from: i, to: i + 1 });
		else sec.to = i + 1;
	}
	/** @type {Map<ScannedStruct, { client: number, clock: number } | null | symbol>} */
	const resolved = new Map();

	/**
	 * @param {ScannedStruct} st
	 * @returns {{ client: number, clock: number } | null | symbol}
	 */
	function resolveStruct(st) {
		const known = resolved.get(st);
		if (known !== undefined) return known;
		// An origin chain that leads back to this item can never integrate.
		resolved.set(st, UNRESOLVED_ANCHOR);
		// The scanner flags an item only when its rightOrigin equals its origin.
		const anchor = st.rightOrigin;
		let right = anchor === null ? UNRESOLVED_ANCHOR : rightAnchorOf(anchor.client, anchor.clock);
		if (right !== null && typeof right === 'object' && right.client === anchor.client && right.clock === anchor.clock) {
			right = UNRESOLVED_ANCHOR;
		}
		resolved.set(st, right);
		return right;
	}

	/**
	 * @param {number} client
	 * @param {number} clock
	 * @returns {{ client: number, clock: number } | null | symbol}
	 */
	function rightAnchorOf(client, clock) {
		if (clock < Y.getState(doc.store, client)) {
			const list = doc.store.clients.get(client);
			if (!list || list.length === 0 || clock < list[0].id.clock) return UNRESOLVED_ANCHOR;
			const holder = list[Y.findIndexSS(list, clock)];
			if (!(holder instanceof Y.Item)) return KEEP_ANCHOR;
			return holder.rightOrigin === null ? null : { client: holder.rightOrigin.client, clock: holder.rightOrigin.clock };
		}
		const sec = sections.get(client);
		if (sec === undefined) return UNRESOLVED_ANCHOR;
		let lo = sec.from;
		let hi = sec.to - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const holder = structs[mid];
			if (clock < holder.clock) hi = mid - 1;
			else if (clock >= holder.end) lo = mid + 1;
			else if (holder.kind === 'gc') return KEEP_ANCHOR;
			else if (holder.kind === 'skip') return UNRESOLVED_ANCHOR;
			else if (holder.sameAnchor) return resolveStruct(holder);
			else return holder.rightOrigin;
		}
		return UNRESOLVED_ANCHOR;
	}

	/** @type {Array<{ st: ScannedStruct, right: { client: number, clock: number } | null }>} */
	const edits = [];
	let length = u8.length;
	for (const st of structs) {
		if (!st.sameAnchor) continue;
		const right = resolveStruct(st);
		if (right === UNRESOLVED_ANCHOR) return null;
		if (right === KEEP_ANCHOR) continue;
		const next = /** @type {{ client: number, clock: number } | null} */ (right);
		edits.push({ st, right: next });
		length += (next === null ? 0 : varUintLen(next.client) + varUintLen(next.clock)) - (st.rEnd - st.rStart);
	}
	if (edits.length === 0) return u8;
	const out = new Uint8Array(length);
	let src = 0;
	let dst = 0;
	for (const { st, right } of edits) {
		out.set(u8.subarray(src, st.infoPos), dst);
		dst += st.infoPos - src;
		// Clearing the rightOrigin flag keeps the origin, so no parent info follows.
		out[dst++] = right === null ? u8[st.infoPos] & ~64 : u8[st.infoPos];
		out.set(u8.subarray(st.infoPos + 1, st.rStart), dst);
		dst += st.rStart - st.infoPos - 1;
		if (right !== null) {
			dst = writeVarUint(out, dst, right.client);
			dst = writeVarUint(out, dst, right.clock);
		}
		src = st.rEnd;
	}
	out.set(u8.subarray(src), dst);
	return out;
}

/**
 * Strictly validate a Yjs v1 state vector before handing it to
 * `Y.encodeStateAsUpdate(doc, sv)`: rejects declared client-count bombs,
 * overlong varints, duplicate client IDs, and trailing bytes in linear time.
 * @param {Uint8Array} u8
 * @returns {boolean}
 */
function scanStateVector(u8) {
	const state = { pos: 0 };
	const numClients = readStrictVarUint(u8, state);
	if (numClients < 0 || numClients > Math.floor((u8.length - state.pos) / 2)) return false;
	/** @type {Set<number>} */
	const seen = new Set();
	for (let i = 0; i < numClients; i++) {
		const client = readStrictVarUint(u8, state);
		const clock = readStrictVarUint(u8, state);
		if (client < 0 || clock < 0 || seen.has(client)) return false;
		seen.add(client);
	}
	return state.pos === u8.length;
}

/**
 * Canonical parent identity for an integrated Item on `doc`: distinguishes
 * root types by object identity and nested types by their creating item
 * together with `parentSub`.
 * @param {Y.Item} item
 * @returns {{ parentKey: string | Y.AbstractType, parentSub: string | null } | null}
 */
function resolveDocItemParent(item) {
	const p = item.parent;
	if (!(p instanceof Y.AbstractType)) return null;
	if (p._item !== null) {
		return {
			parentKey: 'i:' + p._item.id.client + ':' + p._item.id.clock,
			parentSub: item.parentSub
		};
	}
	// Yjs interns the current root type in doc.share. Comparing the object
	// avoids searching the entire root map for every integrated anchor.
	return { parentKey: p, parentSub: item.parentSub };
}

/**
 * @typedef {{
 *   kind: 'item' | 'gc' | 'skip',
 *   client: number,
 *   clock: number,
 *   length: number,
 *   origin: { client: number, clock: number } | null,
 *   rightOrigin: { client: number, clock: number } | null,
 *   parent: string | { client: number, clock: number } | null,
 *   parentSub: string | null,
 *   isContentType: boolean,
 *   isDeletedContent: boolean,
 *   minBytes: number,
 *   mergeableContent: boolean
 * }} NormalizedStruct
 */

/** @param {number} n */
function varUintLen(n) {
	let bytes = 1;
	while (n > 0x7f) {
		n = Math.floor(n / 128);
		bytes++;
	}
	return bytes;
}

/** @param {{ client: number, clock: number } | null} a @param {{ client: number, clock: number } | null} b */
function sameId(a, b) {
	return a === b || (a !== null && b !== null && a.client === b.client && a.clock === b.clock);
}

/** @param {string | { client: number, clock: number } | null} a @param {string | { client: number, clock: number } | null} b */
function sameParent(a, b) {
	return a === b || (
		typeof a === 'object' && a !== null &&
		typeof b === 'object' && b !== null &&
		a.client === b.client && a.clock === b.clock
	);
}

/**
 * Provable lower bound on V1 encoded payload bytes added by one live,
 * non-overlapping, non-deleted Yjs Item. Returns 0 for GC / ContentDeleted
 * (which may merge into adjacent tombstones without growing V1 output).
 * @param {Y.Item} item
 */
function itemMinContentBytes(item) {
	const c = item.content;
	if (c instanceof Y.ContentString) return Buffer.byteLength(c.str, 'utf8');
	if (c instanceof Y.ContentBinary) return 1 + c.content.byteLength;
	if (c instanceof Y.ContentAny || c instanceof Y.ContentJSON) return c.arr.length;
	if (c instanceof Y.ContentType || c instanceof Y.ContentFormat || c instanceof Y.ContentEmbed) return 2;
	return 0;
}

/**
 * Look up an already-integrated Y.Item at `(id.client, id.clock)` in `doc.store`.
 * @param {Y.Doc} doc
 * @param {{ client: number, clock: number }} id
 * @returns {Y.Item | null}
 */
function getDocItem(doc, id) {
	const existing = doc.store.clients.get(id.client);
	if (!existing || existing.length === 0 || id.clock < existing[0].id.clock) return null;
	const last = existing[existing.length - 1];
	if (id.clock >= last.id.clock + last.length) return null;
	const st = existing[Y.findIndexSS(existing, id.clock)];
	return st instanceof Y.Item ? st : null;
}

/**
 * One admission's budget for walks along integrated lists: the anchor-order
 * checks and the conflict windows share `limit` (the frame's conflict-step
 * budget). Anchor-order answers are kept per (from, to) pair while the
 * admission is analyzed, which never changes the document, so a run of
 * items sharing the same integrated anchors walks their span once.
 * `walkedFrom` / `walkedTo` name the span the last fresh walk charged.
 * @typedef {{
 *   steps: number,
 *   limit: number,
 *   exceeded: boolean,
 *   between: Map<Y.Item, Map<Y.Item, boolean>> | null,
 *   reach: Map<Y.Item, Map<Y.Item, boolean>> | null,
 *   walkedFrom: Y.Item | null,
 *   walkedTo: Y.Item | null
 * }} ListWalk
 */

/** @param {number} limit @returns {ListWalk} */
function createListWalk(limit) {
	return { steps: 0, limit, exceeded: false, between: null, reach: null, walkedFrom: null, walkedTo: null };
}

/**
 * Whether `to` lies strictly right of `from` in their integrated list with
 * neither `avoidA` nor `avoidB` strictly between them. Walks right from
 * `from`, charging every item it visits to `walk`; once the walk passes its
 * limit the answer is false and `walk.exceeded` is set.
 * @param {Y.Item} from
 * @param {Y.Item} to
 * @param {Y.Item | null} avoidA
 * @param {Y.Item | null} avoidB
 * @param {ListWalk} walk
 * @param {'between' | 'reach'} memoName answers for one fixed choice of
 *   `avoidA` / `avoidB` per (from, to) pair
 * @returns {boolean}
 */
function walksRightTo(from, to, avoidA, avoidB, walk, memoName) {
	let memo = walk[memoName];
	let byTo = memo?.get(from);
	const known = byTo?.get(to);
	if (known !== undefined) return known;
	let found = false;
	for (let cur = from.right; cur !== null; cur = cur.right) {
		if (++walk.steps > walk.limit) {
			walk.exceeded = true;
			return false;
		}
		if (cur === to) {
			found = true;
			break;
		}
		if (cur === avoidA || cur === avoidB) break;
	}
	if (memo === null) memo = walk[memoName] = new Map();
	if (byTo === undefined) {
		byTo = new Map();
		memo.set(from, byTo);
	}
	byTo.set(to, found);
	walk.walkedFrom = from;
	walk.walkedTo = to;
	return found;
}

/**
 * Whether `type` or any of its nested-container ancestors is already deleted.
 * @param {Y.AbstractType} type
 * @param {Map<Y.AbstractType, boolean> | null} [known] earlier answers for an
 *   unchanged document; takes the one for every container on the way up, so
 *   all containers of a frame together climb each one once
 * @returns {boolean}
 */
function isTypeOrAncestorDeleted(type, known = null) {
	/** @type {any} */
	let cur = type;
	let deleted = false;
	while (cur instanceof Y.AbstractType && cur._item !== null) {
		const answer = known?.get(cur);
		if (answer !== undefined) deleted = answer;
		else if (cur._item.deleted) deleted = true;
		if (deleted || answer !== undefined) break;
		cur = cur._item.parent;
	}
	if (known !== null) {
		for (let t = /** @type {any} */ (type); t !== cur; t = t._item.parent) known.set(t, deleted);
	}
	return deleted;
}

/**
 * Verify YATA anchor ordering and non-skipping invariants when both endpoints
 * (when non-null) reside in `doc.store`:
 * - A null left anchor requires the right anchor to start at its own first
 *   clock and carry `origin === null`.
 * - A null right anchor requires the left anchor to carry `rightOrigin === null`.
 * - Equal item objects require an exact adjacent mid-item split
 *   (`leftClock + 1 === rightClock`).
 * - Distinct items require `rightClock === rItem.id.clock`, `lItem` strictly
 *   left of `rItem`, and neither `rItem.origin` nor `lItem.rightOrigin`
 *   lying strictly between them (nor `rItem.origin` inside `lItem` past `leftClock`).
 * The ordering walk covers only the span between the anchors, the same span
 * Yjs scans for concurrent inserts, and is charged to `walk`; without a walk
 * the answer is false whenever the anchors are not adjacent.
 * @param {Y.Doc} doc
 * @param {Y.Item | null} lItem
 * @param {number} leftClock
 * @param {Y.Item | null} rItem
 * @param {number} rightClock
 * @param {ListWalk | null} walk
 * @returns {boolean}
 */
function isValidDocYataAnchors(doc, lItem, leftClock, rItem, rightClock, walk) {
	if (lItem === null && rItem === null) return true;
	if (lItem === null) {
		return rightClock === rItem.id.clock && rItem.origin === null;
	}
	if (rItem === null) {
		// Item.mergeWith can merge later same-client appends into lItem, so
		// an honest concurrent insert after an earlier clock inside lItem is
		// valid whenever lItem itself carries rightOrigin === null.
		return lItem.rightOrigin === null;
	}
	if (lItem === rItem) {
		return leftClock + 1 === rightClock;
	}
	if (rightClock !== rItem.id.clock) {
		return false;
	}
	// rItem's origin inside lItem past leftClock would be skipped. A clock
	// range test, so adjacent anchors cost no struct lookup.
	const ro = rItem.origin;
	if (ro !== null && ro.client === lItem.id.client && ro.clock > leftClock && ro.clock < lItem.id.clock + lItem.length) {
		return false;
	}
	if (lItem.right === rItem) return true;
	if (lItem.right === null || rItem.left === null || walk === null) return false;
	const roItem = ro !== null ? getDocItem(doc, ro) : null;
	const lrItem = lItem.rightOrigin ? getDocItem(doc, lItem.rightOrigin) : null;
	if (
		(roItem !== null && roItem.right === rItem && roItem !== lItem) ||
		(lrItem !== null && lItem.right === lrItem && lrItem !== rItem)
	) {
		return false;
	}
	// roItem and lrItem follow from the pair, so one answer serves the pair.
	return walksRightTo(lItem, rItem, roItem, lrItem, walk, 'between');
}

/**
 * Index of the first of these sorted delete items that ends after `clock`.
 * @param {Array<{ clock: number, len: number }> | undefined} ds
 * @param {number} clock
 */
function firstDeleteEndingAfter(ds, clock) {
	let lo = 0;
	let hi = ds ? ds.length : 0;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (ds[mid].clock + ds[mid].len <= clock) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * Whether every clock in `[start, end)` is covered by the union of two sorted
 * delete-item lists (`dsA` and `dsB`, either optional). Reads only the items
 * that reach into the range.
 * @param {Array<{ clock: number, len: number }> | undefined} dsA
 * @param {Array<{ clock: number, len: number }> | undefined} dsB
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isRangeCoveredByDeletes(dsA, dsB, start, end) {
	let cursor = start;
	let ia = firstDeleteEndingAfter(dsA, start);
	let ib = firstDeleteEndingAfter(dsB, start);
	const la = dsA ? dsA.length : 0;
	const lb = dsB ? dsB.length : 0;
	while (cursor < end && (ia < la || ib < lb)) {
		let item;
		if (ia < la && (ib >= lb || dsA[ia].clock <= dsB[ib].clock)) {
			item = dsA[ia++];
		} else {
			item = dsB[ib++];
		}
		const itemEnd = item.clock + item.len;
		if (itemEnd <= cursor) continue;
		if (item.clock > cursor) return false;
		cursor = itemEnd;
	}
	return cursor >= end;
}

/**
 * Normalize and validate decoded Yjs structs grouped by client.
 * @param {Array<Y.Item | Y.GC | Y.Skip>} structs
 * @param {boolean} filterSkips
 * @returns {Map<number, NormalizedStruct[]> | null}
 */
function normalizeStructsByClient(structs, filterSkips) {
	/** @type {Map<number, NormalizedStruct[]>} */
	const byClient = new Map();
	for (let i = 0; i < structs.length; i++) {
		const s = structs[i];
		if (!s || !s.id) return null;
		const client = s.id.client;
		const clock = s.id.clock;
		const len = s.length;
		if (
			!isNonNegSafeInt(client) ||
			!isNonNegSafeInt(clock) ||
			typeof len !== 'number' ||
			!Number.isSafeInteger(len) ||
			len <= 0 ||
			!Number.isSafeInteger(clock + len)
		) {
			return null;
		}
		if (s instanceof Y.Skip) {
			if (filterSkips) continue;
			let list = byClient.get(client);
			if (!list) { list = []; byClient.set(client, list); }
			list.push({
				kind: 'skip', client, clock, length: len,
				origin: null, rightOrigin: null, parent: null, parentSub: null,
				isContentType: false, isDeletedContent: false, minBytes: 0, mergeableContent: false
			});
			continue;
		}
		if (s instanceof Y.GC) {
			let list = byClient.get(client);
			if (!list) { list = []; byClient.set(client, list); }
			if (list.length > 0 && clock < list[list.length - 1].clock + list[list.length - 1].length) return null;
			list.push({
				kind: 'gc', client, clock, length: len,
				origin: null, rightOrigin: null, parent: null, parentSub: null,
				isContentType: false, isDeletedContent: false, minBytes: 0, mergeableContent: false
			});
			continue;
		}
		if (!(s instanceof Y.Item)) return null;
		if (!isValidItemRef(s.origin, client, clock) || !isValidItemRef(s.rightOrigin, client, clock)) {
			return null;
		}
		if (s.parent instanceof Y.ID && !isValidItemRef(s.parent, client, clock)) {
			return null;
		}
		if (s.content instanceof Y.ContentDoc) {
			const sub = s.content.doc;
			if (
				!(sub instanceof Y.Doc) ||
				typeof sub.guid !== 'string' ||
				typeof sub.gc !== 'boolean' ||
				typeof sub.gcFilter !== 'function' ||
				typeof sub.autoLoad !== 'boolean' ||
				typeof sub.shouldLoad !== 'boolean'
			) {
				return null;
			}
		}
		let list = byClient.get(client);
		if (!list) { list = []; byClient.set(client, list); }
		if (list.length > 0 && clock < list[list.length - 1].clock + list[list.length - 1].length) return null;
		const parent = typeof s.parent === 'string'
			? s.parent
			: (s.parent instanceof Y.ID ? { client: s.parent.client, clock: s.parent.clock } : null);
		list.push({
			kind: 'item',
			client,
			clock,
			length: len,
			origin: s.origin ? { client: s.origin.client, clock: s.origin.clock } : null,
			rightOrigin: s.rightOrigin ? { client: s.rightOrigin.client, clock: s.rightOrigin.clock } : null,
			parent,
			parentSub: s.parentSub ?? null,
			isContentType: s.content instanceof Y.ContentType,
			isDeletedContent: s.content instanceof Y.ContentDeleted,
			minBytes: itemMinContentBytes(s),
			mergeableContent: (
				s.content instanceof Y.ContentString ||
				s.content instanceof Y.ContentAny ||
				s.content instanceof Y.ContentJSON
			) && s.parentSub === null
		});
	}
	return byClient;
}

/**
 * Merge two per-client struct lists mirroring Yjs `mergeUpdatesV2`: sort by
 * clock ascending, discard consistent duplicates covered by an earlier struct,
 * slice consistent partially overlapping entries with origin pointing to the
 * previous end, and return `null` on equivocating overlaps (conflicting kind,
 * parent, or same-start anchors).
 * @param {NormalizedStruct[]} left
 * @param {NormalizedStruct[]} right
 * @returns {NormalizedStruct[] | null}
 */
function mergeNormalizedClientLists(left, right) {
	const combined = [];
	for (let i = 0; i < left.length; i++) if (left[i].kind !== 'skip') combined.push(left[i]);
	for (let i = 0; i < right.length; i++) if (right[i].kind !== 'skip') combined.push(right[i]);
	combined.sort((a, b) => a.clock - b.clock);
	/** @type {NormalizedStruct[]} */
	const out = [];
	let prevEnd = -1;
	for (let i = 0; i < combined.length; i++) {
		const s = combined[i];
		const end = s.clock + s.length;
		if (s.clock < prevEnd) {
			const prev = out[out.length - 1];
			if (s.kind !== prev.kind) return null;
			if (s.kind === 'item') {
				if (s.clock === prev.clock) {
					if (
						!sameId(s.origin, prev.origin) ||
						!sameId(s.rightOrigin, prev.rightOrigin) ||
						!sameParent(s.parent, prev.parent) ||
						s.parentSub !== prev.parentSub
					) {
						return null;
					}
				} else if (
					s.parent !== null &&
					(!sameParent(s.parent, prev.parent) || s.parentSub !== prev.parentSub)
				) {
					return null;
				}
			}
			if (end <= prevEnd) continue;
			if (s.kind === 'gc') {
				out.push({
					kind: 'gc', client: s.client, clock: prevEnd, length: end - prevEnd,
					origin: null, rightOrigin: null, parent: null, parentSub: null,
					isContentType: false, isDeletedContent: false, minBytes: 0, mergeableText: false
				});
			} else {
				out.push({
					kind: 'item', client: s.client, clock: prevEnd, length: end - prevEnd,
					origin: { client: s.client, clock: prevEnd - 1 },
					rightOrigin: s.rightOrigin,
					parent: null,
					parentSub: null,
					isContentType: false,
					isDeletedContent: s.isDeletedContent,
					minBytes: 0,
					mergeableText: false
				});
			}
		} else {
			out.push(s);
		}
		prevEnd = end;
	}
	return out;
}

const MAX_PREVIEWED_CASCADE_ITEMS = 64;
const CASCADE_GROWTH_BYTES_PER_ITEM = 128;

/** @type {WeakMap<Uint8Array, Map<number, number> | null>} */
const PENDING_FLOORS = new WeakMap();

/**
 * Lowest pending clock per client of one retained pending buffer (struct
 * starts for `pendingStructs.update`, range starts for `pendingDs`), decoded
 * once per buffer. `null` when the buffer does not decode.
 * @param {Uint8Array} buffer
 * @param {boolean} deletes
 * @returns {Map<number, number> | null}
 */
function pendingFloor(buffer, deletes) {
	const cached = PENDING_FLOORS.get(buffer);
	if (cached !== undefined) return cached;
	/** @type {Map<number, number> | null} */
	let floor = new Map();
	/** @param {Map<number, number>} map @param {number} client @param {number} clock */
	const lower = (map, client, clock) => {
		const min = map.get(client);
		if (min === undefined || clock < min) map.set(client, clock);
	};
	try {
		const decoded = Y.decodeUpdateV2(buffer);
		if (deletes) {
			for (const [client, ranges] of decoded.ds.clients) {
				for (let i = 0; i < ranges.length; i++) lower(floor, client, ranges[i].clock);
			}
		} else {
			for (const struct of decoded.structs) {
				if (!(struct instanceof Y.Skip)) lower(floor, struct.id.client, struct.id.clock);
			}
		}
	} catch {
		floor = null;
	}
	PENDING_FLOORS.set(buffer, floor);
	return floor;
}

/**
 * Upper bound on what retained pending buffers add to a replica's retained
 * bytes on top of the canonical encoding of its integrated history alone,
 * which `encodeStateAsUpdate` merges with both buffers. Per client the
 * integrated run is contiguous from clock 0. A pending run past its end
 * costs at most one Skip between the two (one tag and one safe varuint,
 * nine bytes); spare eight bytes cover growth of the client count. A pending
 * struct that starts inside the integrated run is dropped or sliced by the
 * merge, and a slice can re-encode one struct per side with a new left
 * origin (two safe varuints): 32 bytes per such struct. A merged delete set
 * is the union of both range lists, where shared client headers and
 * coalesced ranges only shrink it, with eight more spare bytes. The raw
 * buffers are retained as well and count once more. The charge holds for
 * any later integrated history while both buffers stay untouched and no
 * client clock moves past its lowest pending struct, so no new struct
 * starts inside the integrated run.
 * @param {Uint8Array | null} structs `pendingStructs.update` (V2)
 * @param {Uint8Array | null} deletes `pendingDs` (V2)
 * @param {import('yjs').Doc['store']} store
 * @returns {number} the charge, or -1 when a buffer does not convert
 */
function pendingChargeOf(structs, deletes, store) {
	let charge = 0;
	if (structs !== null) {
		const snapshot = Y.convertUpdateFormatV2ToV1(structs);
		const clients = readStrictVarUint(snapshot, { pos: 0 });
		if (clients < 1) return -1;
		let inside = 0;
		for (const struct of Y.decodeUpdateV2(structs).structs) {
			if (!(struct instanceof Y.Skip) && struct.id.clock < Y.getState(store, struct.id.client)) inside++;
		}
		charge += snapshot.byteLength + clients * 9 + 8 + inside * 32 + structs.byteLength;
	}
	if (deletes !== null) {
		charge += Y.convertUpdateFormatV2ToV1(deletes).byteLength + 8 + deletes.byteLength;
	}
	return charge;
}

const INVALID_UPDATE_ANALYSIS = Object.freeze({
	valid: false,
	noop: false,
	createsPending: false,
	touchesPending: false,
	hasComplexDelete: false,
	cascadeItems: 0,
	numStructs: 0,
	numDeleteRanges: 0,
	minGrowthBytes: 0
});

/** The frame holds a same-anchor item: rewrite it (rewriteSameAnchorItems) and analyze again. */
const SAME_ANCHOR_ANALYSIS = Object.freeze({ ...INVALID_UPDATE_ANALYSIS, sameAnchor: true });

const EMPTY_UPDATE_ANALYSIS = Object.freeze({
	valid: true,
	noop: true,
	createsPending: false,
	touchesPending: false,
	hasComplexDelete: false,
	cascadeItems: 0,
	numStructs: 0,
	numDeleteRanges: 0,
	minGrowthBytes: 0
});

const TEXT_INSERT_ANALYSIS = Object.freeze({
	valid: true,
	noop: false,
	createsPending: false,
	touchesPending: false,
	hasComplexDelete: false,
	cascadeItems: 0,
	numStructs: 1,
	numDeleteRanges: 0,
	minGrowthBytes: 1
});

/**
 * Look up an already-integrated `Y.AbstractType` container on `doc` from a
 * root object or an unresolved root or nested item key. Returns `null`
 * when the container is not yet present on `doc`.
 * @param {string | Y.AbstractType} parentKey
 * @param {Y.Doc} doc
 * @returns {Y.AbstractType | null}
 */
function resolveLiveType(parentKey, doc) {
	if (typeof parentKey !== 'string') return parentKey;
	if (parentKey.startsWith('r:')) {
		return doc.share.get(parentKey.slice(2)) ?? null;
	}
	if (parentKey.startsWith('i:')) {
		const sep = parentKey.indexOf(':', 2);
		if (sep < 0) return null;
		const client = Number(parentKey.slice(2, sep));
		const clock = Number(parentKey.slice(sep + 1));
		const existing = doc.store.clients.get(client);
		if (!existing || existing.length === 0 || clock < existing[0].id.clock || clock >= Y.getState(doc.store, client)) {
			return null;
		}
		const st = existing[Y.findIndexSS(existing, clock)];
		if (st instanceof Y.Item && st.content instanceof Y.ContentType) return st.content.type;
	}
	return null;
}

/**
 * Count whole items that Yjs can revisit when a shared type is deleted and
 * garbage-collected. Include map history as well as current keys and sequence
 * items because GC walks both. When the walk exhausts its allowance or finds a
 * subdocument, take the exact staging path.
 * @param {Y.AbstractType<any>} type
 * @param {number} limit
 * @returns {number}
 */
function countCascadeItems(type, limit) {
	const pending = [type];
	let count = 1;
	/** @param {Y.Item} item */
	function visit(item) {
		count++;
		if (count > limit || item.content instanceof Y.ContentDoc) return false;
		if (item.content instanceof Y.ContentType) pending.push(item.content.type);
		return true;
	}
	if (count > limit) return -1;
	while (pending.length > 0) {
		const current = pending.pop();
		for (let item = current._start; item !== null; item = item.right) {
			if (!visit(item)) return -1;
		}
		for (const tail of current._map.values()) {
			for (let item = tail; item !== null; item = item.left) {
				if (!visit(item)) return -1;
			}
		}
	}
	return count;
}

/**
 * Find the integrated item holding the anchor unit read at `state.pos`,
 * without splitting it, and leave the unit's clock in `state.clock`.
 * @param {Uint8Array} u8
 * @param {{ pos: number, clock: number }} state
 * @param {Y.Doc} doc
 * @returns {Y.Item | null} an item of an unkeyed list, or null
 */
function readTextAnchor(u8, state, doc) {
	const client = readStrictVarUint(u8, state);
	const clock = readStrictVarUint(u8, state);
	if (client < 0 || clock < 0) return null;
	const items = doc.store.clients.get(client);
	if (!items?.length || clock < items[0].id.clock) return null;
	const last = items[items.length - 1];
	if (clock >= last.id.clock + last.length) return null;
	const item = items[Y.findIndexSS(items, clock)];
	if (!(item instanceof Y.Item) || item.parentSub !== null || !(item.parent instanceof Y.AbstractType)) return null;
	state.clock = clock;
	return item;
}

/** Frozen text-insert analyses by minimum growth, built on first use. */
const TEXT_INSERT_ANALYSES = /** @type {Array<typeof TEXT_INSERT_ANALYSIS>} */ ([]);

/** @param {number} minGrowthBytes */
function textInsertAnalysis(minGrowthBytes) {
	if (minGrowthBytes > 64) return { ...TEXT_INSERT_ANALYSIS, minGrowthBytes };
	let analysis = TEXT_INSERT_ANALYSES[minGrowthBytes];
	if (analysis === undefined) {
		analysis = Object.freeze({ ...TEXT_INSERT_ANALYSIS, minGrowthBytes });
		TEXT_INSERT_ANALYSES[minGrowthBytes] = analysis;
	}
	return analysis;
}

/**
 * Validate the complete single-item V1 encoding of an anchored text insert.
 * The anchors must be integrated list neighbors in the same container and
 * satisfy YATA ordering/non-skipping invariants. Returns a provable lower
 * bound on V1 encoded byte growth (> 0), or 0 when the general scanner must
 * run instead.
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @param {boolean} checkConflict
 * @returns {number}
 */
function isAnchoredTextInsert(u8, doc, checkConflict) {
	// Exactly one client section and one struct, with no pending retry work.
	if (u8[0] !== 1 || u8[1] !== 1 || doc.store.pendingStructs || doc.store.pendingDs) return 0;
	const state = { pos: 2, clock: -1 };
	const client = readStrictVarUint(u8, state);
	const clock = readStrictVarUint(u8, state);
	if (client < 0 || clock < 0 || clock !== Y.getState(doc.store, client)) return 0;
	const info = u8[state.pos++];
	// ContentString, no keyed parent and at least one inherited anchor.
	if ((info & 63) !== 4 || (info & 192) === 0) return 0;
	let lItem = null;
	let lClock = -1;
	if ((info & 128) !== 0) {
		lItem = readTextAnchor(u8, state, doc);
		if (lItem === null) return 0;
		lClock = state.clock;
	}
	let rItem = null;
	let rClock = -1;
	if ((info & 64) !== 0) {
		rItem = readTextAnchor(u8, state, doc);
		if (rItem === null || (lItem !== null && lItem.parent !== rItem.parent)) return 0;
		rClock = state.clock;
	}
	if (checkConflict) {
		const adjacent = lItem !== null
			? ((lItem === rItem && lClock + 1 === rClock) ||
				(lClock === lItem.id.clock + lItem.length - 1 && lItem.right === rItem))
			: (rClock === rItem.id.clock && rItem.left === null);
		if (!adjacent) return 0;
	}
	const parent = lItem !== null ? lItem.parent : rItem.parent;
	if (isTypeOrAncestorDeleted(parent)) return 0;
	// Anchors that need a walk to verify go through the general path.
	if (!isValidDocYataAnchors(doc, lItem, lClock, rItem, rClock, null)) return 0;
	const length = readStrictVarUint(u8, state);
	const end = state.pos + length;
	// The UTF-16 clock advance cannot exceed the valid UTF-8 byte length.
	// The only byte after the string is the zero DeleteSet client count.
	if (length <= 0 || !Number.isSafeInteger(clock + length) || end !== u8.length - 1 || u8[end] !== 0) return 0;
	const validUtf8 = length === 1 ? u8[state.pos] < 128 : isUtf8(u8.subarray(state.pos, end));
	if (!validUtf8) return 0;
	let canMerge = false;
	if (clock > 0 && lItem !== null && lItem.id.client === client && lClock === clock - 1 &&
		lItem.content instanceof Y.ContentString && !lItem.deleted) {
		const lro = lItem.rightOrigin;
		canMerge = rItem === null
			? lro === null
			: lro !== null && lro.client === rItem.id.client && lro.clock === rClock;
	}
	return (clock === 0 ? 2 + varUintLen(client) : 0) + (canMerge ? 0 : 2) + length;
}

/**
 * Classify a frame's delete ranges against the replica: whether they reach
 * clocks it lacks (pending), touch integrated clocks, are already applied,
 * or need exact staging, and how many items a delete-only cascade visits.
 * @param {Map<number, Array<{ clock: number, len: number }>>} dsClients
 * @param {Y.Doc} doc
 * @param {(client: number) => number} afterClockOf a client's clock once the frame's structs integrate
 * @param {boolean} hasStructs
 * @param {boolean} hasComplexDelete already known to need exact staging
 */
function classifyDeleteRanges(dsClients, doc, afterClockOf, hasStructs, hasComplexDelete) {
	let createsPending = false;
	let deletesIntegrated = false;
	let allDeletesAlreadyApplied = true;
	let deleteScanSteps = 0;
	let cascadeItems = 0;
	for (const [client, items] of dsClients) {
		const baseClock = Y.getState(doc.store, client);
		const afterClock = afterClockOf(client);
		const existing = doc.store.clients.get(client);
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			const end = item.clock + item.len;
			if (item.clock < baseClock) deletesIntegrated = true;
			if (end > afterClock) {
				createsPending = true;
				allDeletesAlreadyApplied = false;
				continue;
			}
			if (end > baseClock) {
				allDeletesAlreadyApplied = false;
				hasComplexDelete = true;
				continue;
			}
			if (!existing || existing.length === 0 || item.clock < existing[0].id.clock) {
				allDeletesAlreadyApplied = false;
				hasComplexDelete = true;
				continue;
			}
			let idx = Y.findIndexSS(existing, item.clock);
			while (idx < existing.length) {
				const st = existing[idx];
				if (st.id.clock >= end) break;
				if (++deleteScanSteps > 64) {
					allDeletesAlreadyApplied = false;
					hasComplexDelete = true;
					break;
				}
				if (!(st instanceof Y.GC) && !(st instanceof Y.Item && st.deleted)) {
					allDeletesAlreadyApplied = false;
					if (!(st instanceof Y.Item) || st.content instanceof Y.ContentDoc) {
						hasComplexDelete = true;
					} else if (st.content instanceof Y.ContentType && !hasComplexDelete) {
						// Retained pending structures stay out of the cascade:
						// an update that would retry or apply them takes
						// exact staging (`touchesPending`).
						if (hasStructs) {
							hasComplexDelete = true;
						} else {
							const count = countCascadeItems(st.content.type, MAX_PREVIEWED_CASCADE_ITEMS - cascadeItems);
							if (count < 0) hasComplexDelete = true;
							else cascadeItems += count;
						}
					}
				}
				idx++;
			}
		}
	}
	return { createsPending, deletesIntegrated, allDeletesAlreadyApplied, hasComplexDelete, cascadeItems };
}

/**
 * Analyze a frame that carries only deletes, the shape of an honest delete,
 * without decoding it through Yjs or dry-running structs. Only while the
 * replica holds no pending structs or deletes, and only for a delete set the
 * general analysis would read the same way; otherwise returns null and the
 * general analysis runs. The answer is the one the general analysis gives.
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 */
function analyzeDeleteOnly(u8, doc) {
	if (u8[0] !== 0 || doc.store.pendingStructs || doc.store.pendingDs) return null;
	const state = { pos: 1 };
	const numDsClients = readStrictVarUint(u8, state);
	if (numDsClients <= 0 || numDsClients > u8.length - state.pos) return null;
	/** @type {Map<number, Array<{ clock: number, len: number }>>} */
	const dsClients = new Map();
	let numDeleteRanges = 0;
	for (let c = 0; c < numDsClients; c++) {
		const client = readStrictVarUint(u8, state);
		if (client < 0 || dsClients.has(client)) return null;
		const numDels = readStrictVarUint(u8, state);
		if (numDels <= 0 || numDels > Math.floor((u8.length - state.pos) / 2)) return null;
		/** @type {Array<{ clock: number, len: number }>} */
		const ranges = [];
		let prevEnd = 0;
		for (let i = 0; i < numDels; i++) {
			const clock = readStrictVarUint(u8, state);
			const len = readStrictVarUint(u8, state);
			if (clock < prevEnd || len <= 0 || !Number.isSafeInteger(clock + len)) return null;
			prevEnd = clock + len;
			ranges.push({ clock, len });
		}
		dsClients.set(client, ranges);
		numDeleteRanges += numDels;
	}
	if (state.pos !== u8.length) return null;
	const dels = classifyDeleteRanges(dsClients, doc, (client) => Y.getState(doc.store, client), false, false);
	return {
		valid: true,
		noop: dels.allDeletesAlreadyApplied,
		createsPending: dels.createsPending,
		touchesPending: false,
		clockGap: null,
		pendingOnly: dels.createsPending && !dels.hasComplexDelete && !dels.deletesIntegrated ? new Map() : null,
		hasComplexDelete: dels.hasComplexDelete,
		cascadeItems: dels.cascadeItems,
		numStructs: 0,
		numDeleteRanges,
		minGrowthBytes: 0,
		newRoots: null
	};
}

/**
 * Fully decode, structurally validate, and classify an inbound Yjs v1 update
 * BEFORE applying it to the authoritative `Y.Doc`, including a read-only
 * dry-run of struct integration and any triggered `pendingStructs` retry.
 *
 * Also reports in O(u8.length) whether the update is a guaranteed no-op
 * (`noop`), whether it would create unintegrated pending structs/deletes
 * (`createsPending`), whether applying it would retry, apply or reach
 * past retained pending structs/deletes (`touchesPending`), whether it needs
 * exact staging for a complex delete
 * (`hasComplexDelete`), and its struct/delete counts for the conservative
 * direct-apply byte bound.
 *
 * A frame holding an item whose origin equals its rightOrigin comes back as
 * `sameAnchor` unless `sameAnchorRewritten` is set: the caller admits
 * `rewriteSameAnchorItems(u8, doc)` in its place and analyzes that.
 *
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @param {AdmissionLimits} [limits]
 * @param {Set<string> | null} [knownRoots] root names the document already holds
 * @param {boolean} [sameAnchorRewritten]
 * @returns {{
 *   valid: boolean,
 *   sameAnchor?: boolean,
 *   noop: boolean,
 *   createsPending: boolean,
 *   touchesPending: boolean,
 *   pendingOnly?: Map<number, NormalizedStruct[]> | null,
 *   clockGap?: Y.ID | null,
 *   hasComplexDelete: boolean,
 *   cascadeItems?: number,
 *   numStructs: number,
 *   numDeleteRanges: number
 * }}
 */
function analyzeUpdate(u8, doc, limits = undefined, knownRoots = null, sameAnchorRewritten = false) {
	// Canonical empty Yjs v1 update (`numClients = 0, numDsClients = 0`).
	if (u8.length === 2 && u8[0] === 0 && u8[1] === 0) return EMPTY_UPDATE_ANALYSIS;
	const maxSamePos = limits?.maxSamePositionInserts ?? Infinity;
	const checkSamePos = Number.isFinite(maxSamePos);
	const textMinGrowth = isAnchoredTextInsert(u8, doc, checkSamePos);
	if (textMinGrowth > 0) return textInsertAnalysis(textMinGrowth);
	const deleteOnly = analyzeDeleteOnly(u8, doc);
	if (deleteOnly !== null) return deleteOnly;
	const scan = scanUpdateV1(u8, limits, doc, knownRoots);
	if (!scan.ok) {
		if (scan.refusalCode) {
			return { ...INVALID_UPDATE_ANALYSIS, refusalCode: scan.refusalCode, limit: scan.limit, actual: scan.actual };
		}
		return INVALID_UPDATE_ANALYSIS;
	}
	// A same-anchor item left in a rewritten frame has a GC struct as its
	// origin unit, which Yjs integrates as a GC struct; the checks below see it.
	if (scan.sameAnchor && !sameAnchorRewritten) return SAME_ANCHOR_ANALYSIS;
	// Every walk along an integrated list during this admission draws on one
	// conflict-step budget, so the cost of a frame never depends on how long
	// the lists it anchors into are.
	const walk = createListWalk(checkSamePos ? maxSamePos * 64 : Infinity);
	let decoded;
	try {
		decoded = Y.decodeUpdate(u8);
	} catch {
		return INVALID_UPDATE_ANALYSIS;
	}
	if (decoded.structs.length === 0 && decoded.ds.clients.size === 0) return EMPTY_UPDATE_ANALYSIS;
	let hasContentDoc = false;
	for (let i = 0; i < decoded.structs.length; i++) {
		const st = decoded.structs[i];
		if (st instanceof Y.Item && st.content instanceof Y.ContentDoc) {
			hasContentDoc = true;
			break;
		}
	}
	const incomingByClient = normalizeStructsByClient(decoded.structs, false);
	if (incomingByClient === null) return INVALID_UPDATE_ANALYSIS;
	let numDeleteRanges = 0;
	for (const [client, items] of decoded.ds.clients) {
		if (!isNonNegSafeInt(client)) return INVALID_UPDATE_ANALYSIS;
		let prevEnd = 0;
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			if (
				!item ||
				!isNonNegSafeInt(item.clock) ||
				item.clock < prevEnd ||
				typeof item.len !== 'number' ||
				!Number.isSafeInteger(item.len) ||
				item.len <= 0 ||
				!Number.isSafeInteger(item.clock + item.len)
			) {
				return INVALID_UPDATE_ANALYSIS;
			}
			prevEnd = item.clock + item.len;
		}
		numDeleteRanges += items.length;
	}

	/** @type {Map<number, number>} */
	const virtualState = new Map();
	/**
	 * @type {Map<number, Array<{
	 *   clock: number,
	 *   end: number,
	 *   isItem: boolean,
	 *   isContentType: boolean,
	 *   isDeletedContent: boolean,
	 *   parentInfo: { parentKey: string | Y.AbstractType, parentSub: string | null } | null,
	 *   origin: { client: number, clock: number } | null,
	 *   rightOrigin: { client: number, clock: number } | null,
	 *   docItem: Y.Item | null,
	 *   leftDoc: { item: Y.Item, clock: number } | null,
	 *   rightDoc: { item: Y.Item, clock: number } | null
	 * }>>}
	 */
	const virtualAdded = new Map();
	let hasComplexDelete = hasContentDoc;
	let implicitOverwriteCount = 0;
	let minGrowthBytes = 0;
	/** @type {Set<number>} */
	const countedNewClients = new Set();
	/** @type {Map<any, Set<string>>} */
	const seenKeyedByParent = new Map();
	/** @type {Map<Y.AbstractType, boolean>} */
	const deletedParents = new Map();
	/** @type {Map<string, number> | null} */
	let frameAnchorCounts = null;
	/** @type {Map<string, number> | null} */
	let nonAdjacentOriginCounts = null;
	/** @type {Map<string, number> | null} */
	let maxSameOriginCounts = null;
	/** @type {Map<any, number> | null} */
	let parentIds = null;
	let nextParentId = 1;
	/** @type {{ code: 'UPDATE_TOO_COMPLEX', limit: number, actual: number } | null} */
	let complexityRefusal = null;
	/**
	 * Charge one step of a conflict-window walk. A window that repeats the
	 * span this item's anchor check just walked was charged by that walk.
	 * @param {boolean} charged
	 */
	function conflictStep(charged) {
		if (charged || ++walk.steps <= walk.limit) return true;
		complexityRefusal = { code: 'UPDATE_TOO_COMPLEX', limit: walk.limit, actual: walk.steps };
		return false;
	}

	/** @param {string | Y.AbstractType} parentKey */
	function anchorParentTag(parentKey) {
		if (typeof parentKey === 'string') return parentKey;
		if (parentIds === null) parentIds = new Map();
		let id = parentIds.get(parentKey);
		if (id === undefined) {
			id = nextParentId++;
			parentIds.set(parentKey, id);
		}
		return 'o:' + id;
	}

	/** @param {number} client */
	function vGetState(client, stateMap = virtualState) {
		const v = stateMap.get(client);
		return v !== undefined ? v : Y.getState(doc.store, client);
	}

	/**
	 * Look up the struct covering `(client, clock)` across `doc.store` and the
	 * dry-run virtual overlay without mutating `doc`.
	 * @param {number} client
	 * @param {number} clock
	 */
	function vLookupStruct(client, clock, addedMap = virtualAdded) {
		const baseEnd = Y.getState(doc.store, client);
		if (clock < baseEnd) {
			const existing = doc.store.clients.get(client);
			if (!existing || existing.length === 0 || clock < existing[0].id.clock) return null;
			const st = existing[Y.findIndexSS(existing, clock)];
			if (!st) return null;
			if (st instanceof Y.Item) {
				return {
					clock: st.id.clock,
					end: st.id.clock + st.length,
					isItem: true,
					isContentType: st.content instanceof Y.ContentType,
					isDeletedContent: st.content instanceof Y.ContentDeleted,
					parentInfo: resolveDocItemParent(st),
					origin: st.origin,
					rightOrigin: st.rightOrigin,
					docItem: st
				};
			}
			return {
				clock: st.id.clock,
				end: st.id.clock + st.length,
				isItem: false,
				isContentType: false,
				isDeletedContent: false,
				parentInfo: null,
				origin: null,
				rightOrigin: null,
				docItem: null
			};
		}
		const added = addedMap.get(client);
		if (!added || added.length === 0) return null;
		let lo = 0;
		let hi = added.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const entry = added[mid];
			if (clock < entry.clock) hi = mid - 1;
			else if (clock >= entry.end) lo = mid + 1;
			else return entry;
		}
		return null;
	}

	/**
	 * Check YATA anchor ordering & non-skipping invariants across `doc.store`
	 * and `addedMap` for one live integrating Item, using O(1) cached doc
	 * endpoints on virtual entries. A false answer with `walk.exceeded` set
	 * means the frame ran out of walk budget, not that the anchors are wrong.
	 * @param {{ client: number, clock: number } | null} leftId
	 * @param {{ client: number, clock: number } | null} rightId
	 * @param {typeof virtualAdded} addedMap
	 */
	function vCheckYataAnchors(leftId, rightId, addedMap) {
		if (leftId === null && rightId === null) return true;
		if (leftId !== null && rightId !== null && leftId.client === rightId.client && leftId.clock === rightId.clock) {
			return false;
		}
		const L = leftId ? vLookupStruct(leftId.client, leftId.clock, addedMap) : null;
		const R = rightId ? vLookupStruct(rightId.client, rightId.clock, addedMap) : null;
		if ((L === null || L.docItem !== null) && (R === null || R.docItem !== null)) {
			return isValidDocYataAnchors(
				doc,
				L ? L.docItem : null,
				leftId ? leftId.clock : -1,
				R ? R.docItem : null,
				rightId ? rightId.clock : -1,
				walk
			);
		}
		if (L === null && R !== null) {
			return rightId.clock === R.clock && R.origin === null;
		}
		if (R === null && L !== null) {
			return L.rightOrigin === null;
		}
		if (L === R) {
			return leftId.clock + 1 === rightId.clock;
		}
		if (L.docItem === null && R.docItem !== null) {
			const lDoc = L.leftDoc;
			if (lDoc !== null) {
				if (!isValidDocYataAnchors(doc, lDoc.item, lDoc.clock, R.docItem, rightId.clock, walk)) {
					return false;
				}
			} else if (rightId.clock !== R.docItem.id.clock) {
				return false;
			}
			const lRightDoc = L.rightDoc;
			if (lRightDoc !== null && !(lRightDoc.item === R.docItem && lRightDoc.clock >= rightId.clock)) {
				// L's own right anchor must lie right of R, never left of it.
				if (lRightDoc.item === R.docItem) return false;
				if (!walksRightTo(R.docItem, lRightDoc.item, null, null, walk, 'reach')) return false;
			}
			return true;
		}
		if (L.docItem !== null && R.docItem === null) {
			const rDoc = R.rightDoc;
			if (rDoc !== null && !isValidDocYataAnchors(doc, L.docItem, leftId.clock, rDoc.item, rDoc.clock, walk)) {
				return false;
			}
			const rLeftDoc = R.leftDoc;
			if (rLeftDoc !== null && !(rLeftDoc.item === L.docItem && rLeftDoc.clock <= leftId.clock)) {
				// R's own left anchor must lie left of L, never right of it.
				if (rLeftDoc.item === L.docItem) return false;
				if (!walksRightTo(rLeftDoc.item, L.docItem, null, null, walk, 'reach')) return false;
			}
			return true;
		}
		// Both L and R are in virtualAdded; verify their doc-level bounds do not cross.
		const lDoc = L.leftDoc;
		const rDoc = R.rightDoc;
		if (lDoc !== null && rDoc !== null) {
			if (lDoc.item === rDoc.item) return lDoc.clock < rDoc.clock;
			return isValidDocYataAnchors(doc, lDoc.item, lDoc.clock, rDoc.item, rDoc.clock, walk);
		}
		return true;
	}

	/**
	 * Resolve an inbound Item's effective parent exactly as `Item.getMissing`
	 * does: returns `null` when Yjs converts the Item into a GC struct (e.g.
	 * its parent container was deleted and GC'd into ContentDeleted, or its
	 * origin/rightOrigin is a GC), or `{ parentKey, parentSub }` when live.
	 * @param {NormalizedStruct} s
	 */
	function vResolveItem(s, addedMap = virtualAdded) {
		let left = null;
		if (s.origin) {
			left = vLookupStruct(s.origin.client, s.origin.clock, addedMap);
			if (!left) return { ok: false, resolvedParent: null };
		}
		let right = null;
		if (s.rightOrigin) {
			right = vLookupStruct(s.rightOrigin.client, s.rightOrigin.clock, addedMap);
			if (!right) return { ok: false, resolvedParent: null };
		}
		if ((left && !left.isItem) || (right && !right.isItem)) {
			return { ok: true, resolvedParent: null };
		}
		if (s.parent === null) {
			// Neighboring items belong to the same container and, for keyed
			// items, the same key. Both anchors must agree when both are live.
			if (left?.parentInfo && right?.parentInfo && (
				left.parentInfo.parentKey !== right.parentInfo.parentKey ||
				left.parentInfo.parentSub !== right.parentInfo.parentSub
			)) return { ok: false, resolvedParent: null };
			if (left && left.isItem) return { ok: true, resolvedParent: left.parentInfo };
			if (right && right.isItem) return { ok: true, resolvedParent: right.parentInfo };
			return { ok: true, resolvedParent: null };
		}
		if (typeof s.parent === 'string') {
			return { ok: true, resolvedParent: { parentKey: doc.share.get(s.parent) ?? 'r:' + s.parent, parentSub: s.parentSub } };
		}
		const parentSt = vLookupStruct(s.parent.client, s.parent.clock, addedMap);
		if (!parentSt) return { ok: false, resolvedParent: null };
		if (!parentSt.isItem || parentSt.isDeletedContent) {
			return { ok: true, resolvedParent: null };
		}
		if (!parentSt.isContentType) return { ok: false, resolvedParent: null };
		return {
			ok: true,
			resolvedParent: { parentKey: 'i:' + s.parent.client + ':' + s.parent.clock, parentSub: s.parentSub }
		};
	}

	/** @type {Map<number, Array<{ clock: number, len: number }>> | null | undefined} */
	let pendingDsClients = undefined;
	/** @param {number} client @param {number} start @param {number} end */
	function isClockRangeDeleted(client, start, end) {
		if (pendingDsClients === undefined) {
			if (doc.store.pendingDs) {
				try {
					pendingDsClients = Y.decodeUpdateV2(doc.store.pendingDs).ds.clients;
				} catch {
					pendingDsClients = null;
				}
			} else {
				pendingDsClients = null;
			}
		}
		return isRangeCoveredByDeletes(
			decoded.ds.clients.get(client),
			pendingDsClients ? pendingDsClients.get(client) : undefined,
			start,
			end
		);
	}

	/**
	 * Mirror Yjs `integrateStructs` against the virtual overlay, checking
	 * every partial overlap against the existing tail (rejecting live-parent
	 * overlaps over GC tails and cross-parent/cross-parentSub overlaps over
	 * Item tails while allowing legitimate GC conversions) and rejecting
	 * undeleted multi-unit keyed items (which cannot be produced by Yjs and
	 * can crash ContentType.gc if split).
	 * @param {Map<number, NormalizedStruct[]>} byClient
	 * @returns {{ ok: boolean, restByClient: Map<number, NormalizedStruct[]> }}
	 */
	function simulateIntegrate(byClient, stateMap = virtualState, addedMap = virtualAdded, trackGrowth = true) {
		/** @type {Map<number, { i: number, refs: NormalizedStruct[] }>} */
		const clientRefs = new Map();
		for (const [client, refs] of byClient) clientRefs.set(client, { i: 0, refs });
		const clientIds = [...clientRefs.keys()].sort((a, b) => a - b);
		/** @type {Map<number, NormalizedStruct[]>} */
		const restByClient = new Map();
		if (clientIds.length === 0) return { ok: true, restByClient };

		const getNextTarget = () => {
			while (clientIds.length > 0) {
				const target = clientRefs.get(clientIds[clientIds.length - 1]);
				if (target && target.i < target.refs.length) return target;
				clientIds.pop();
			}
			return null;
		};

		let curTarget = getNextTarget();
		if (!curTarget) return { ok: true, restByClient };
		/** @type {NormalizedStruct[]} */
		const stack = [];
		let stackHead = curTarget.refs[curTarget.i++];

		const parkStack = () => {
			for (let k = 0; k < stack.length; k++) {
				const item = stack[k];
				const c = item.client;
				const inapplicable = clientRefs.get(c);
				if (inapplicable) {
					inapplicable.i--;
					restByClient.set(c, inapplicable.refs.slice(inapplicable.i));
					clientRefs.delete(c);
					inapplicable.i = 0;
					inapplicable.refs = [];
				} else {
					restByClient.set(c, [item]);
				}
			}
			stack.length = 0;
		};

		while (true) {
			if (stackHead.kind !== 'skip') {
				const client = stackHead.client;
				const localClock = vGetState(client, stateMap);
				const offset = localClock - stackHead.clock;
				if (offset < 0) {
					stack.push(stackHead);
					parkStack();
				} else {
					let missing = null;
					if (stackHead.kind === 'item') {
						if (stackHead.origin && stackHead.origin.client !== client && stackHead.origin.clock >= vGetState(stackHead.origin.client, stateMap)) {
							missing = stackHead.origin.client;
						} else if (stackHead.rightOrigin && stackHead.rightOrigin.client !== client && stackHead.rightOrigin.clock >= vGetState(stackHead.rightOrigin.client, stateMap)) {
							missing = stackHead.rightOrigin.client;
						} else if (
							stackHead.parent !== null &&
							typeof stackHead.parent !== 'string' &&
							stackHead.parent.client !== client &&
							stackHead.parent.clock >= vGetState(stackHead.parent.client, stateMap)
						) {
							missing = stackHead.parent.client;
						}
					}
					if (missing !== null) {
						// Yjs waits on the dependency even for a struct that overlaps
						// clocks it already holds. Found later in this frame, both
						// integrate it alike; parked, the struct is refused below,
						// because mergeUpdates drops its covered prefix and diff()
						// would no longer match incremental subscribers.
						stack.push(stackHead);
						const dep = clientRefs.get(missing);
						if (!dep || dep.i >= dep.refs.length) {
							parkStack();
						} else {
							stackHead = dep.refs[dep.i++];
							continue;
						}
					} else if (offset === 0 || offset < stackHead.length) {
						const end = stackHead.clock + stackHead.length;
						let list = addedMap.get(client);
						if (!list) { list = []; addedMap.set(client, list); }
						if (stackHead.kind === 'gc') {
							list.push({
								clock: localClock, end, isItem: false, isContentType: false,
								isDeletedContent: false, parentInfo: null,
								origin: null, rightOrigin: null, docItem: null,
								leftDoc: null, rightDoc: null
							});
							stateMap.set(client, end);
						} else {
							const res = vResolveItem(stackHead, addedMap);
							if (!res.ok) return { ok: false, restByClient };
							if (offset > 0) {
								const tail = vLookupStruct(client, localClock - 1, addedMap);
								if (!tail) return { ok: false, restByClient };
								if (res.resolvedParent !== null) {
									if (!tail.isItem) return { ok: false, restByClient };
									if (
										!tail.parentInfo ||
										tail.parentInfo.parentKey !== res.resolvedParent.parentKey ||
										tail.parentInfo.parentSub !== res.resolvedParent.parentSub
									) {
										return { ok: false, restByClient };
									}
								}
							}
							const effOrigin = offset > 0 ? { client, clock: localClock - 1 } : stackHead.origin;
							if (res.resolvedParent !== null) {
								walk.walkedFrom = null;
								walk.walkedTo = null;
								if (!vCheckYataAnchors(effOrigin, stackHead.rightOrigin, addedMap)) {
									if (walk.exceeded) {
										complexityRefusal = { code: 'UPDATE_TOO_COMPLEX', limit: walk.limit, actual: walk.steps };
									}
									return { ok: false, restByClient };
								}
								if (checkSamePos) {
									const pTag = anchorParentTag(res.resolvedParent.parentKey);
									const subTag = res.resolvedParent.parentSub !== null ? '\0' + res.resolvedParent.parentSub : '';
									const oTag = effOrigin !== null ? effOrigin.client + ':' + effOrigin.clock : '';
									const rTag = stackHead.rightOrigin !== null ? stackHead.rightOrigin.client + ':' + stackHead.rightOrigin.clock : '';
									const slotKey = pTag + subTag + '|' + oTag + '>' + rTag;
									if (frameAnchorCounts === null) frameAnchorCounts = new Map();
									const slotCount = (frameAnchorCounts.get(slotKey) ?? 0) + 1;
									frameAnchorCounts.set(slotKey, slotCount);
									if (slotCount > maxSamePos) {
										complexityRefusal = { code: 'UPDATE_TOO_COMPLEX', limit: maxSamePos, actual: slotCount };
										return { ok: false, restByClient };
									}
									const liveType = resolveLiveType(res.resolvedParent.parentKey, doc);
									if (liveType !== null) {
										const oDoc = effOrigin !== null ? getDocItem(doc, effOrigin) : null;
										// If effOrigin was created earlier in this same frame (not yet in doc),
										// no pre-existing doc item can share effOrigin; skip the doc walk.
										if (effOrigin === null || oDoc !== null) {
											let rDoc = stackHead.rightOrigin !== null ? getDocItem(doc, stackHead.rightOrigin) : null;
											let rClock = stackHead.rightOrigin !== null ? stackHead.rightOrigin.clock : -1;
											if (effOrigin === null && stackHead.rightOrigin !== null && rDoc === null) {
												const rEntry = vLookupStruct(stackHead.rightOrigin.client, stackHead.rightOrigin.clock, addedMap);
												if (rEntry && rEntry.rightDoc !== null) {
													rDoc = rEntry.rightDoc.item;
													rClock = rEntry.rightDoc.clock;
												}
											}
											const sub = res.resolvedParent.parentSub;
											const originKey = pTag + subTag + '|' + oTag;
											const spanCharged = oDoc !== null && walk.walkedFrom === oDoc && walk.walkedTo === rDoc;
											if (sub === null) {
												const isAdjacent = oDoc !== null
													? ((rDoc === oDoc && rClock === effOrigin.clock + 1) ||
														(effOrigin.clock === oDoc.id.clock + oDoc.length - 1 && oDoc.right === rDoc))
													: (rDoc === null ? liveType._start === null : (rDoc.left === null && rClock === rDoc.id.clock));
												if (!isAdjacent || slotCount > 1) {
													if (nonAdjacentOriginCounts === null) nonAdjacentOriginCounts = new Map();
													const nonAdjCount = (nonAdjacentOriginCounts.get(originKey) ?? 0) + 1;
													nonAdjacentOriginCounts.set(originKey, nonAdjCount);
													const priorMaxSame = maxSameOriginCounts?.get(originKey) ?? 0;
													if (priorMaxSame + nonAdjCount > maxSamePos) {
														complexityRefusal = { code: 'UPDATE_TOO_COMPLEX', limit: maxSamePos, actual: priorMaxSame + nonAdjCount };
														return { ok: false, restByClient };
													}
													if (!isAdjacent) {
														// Walk the exact conflict window Yjs Item.integrate() scans:
														// count siblings sharing `effOrigin` and total conflict steps.
														let cur = oDoc !== null ? oDoc.right : liveType._start;
														let sameOrigin = 0;
														while (cur !== null && cur !== rDoc) {
															if (!conflictStep(spanCharged)) return { ok: false, restByClient };
															if (sameId(cur.origin, effOrigin)) {
																sameOrigin++;
																if (sameOrigin + nonAdjCount > maxSamePos) {
																	complexityRefusal = { code: 'UPDATE_TOO_COMPLEX', limit: maxSamePos, actual: sameOrigin + nonAdjCount };
																	return { ok: false, restByClient };
																}
															}
															cur = cur.right;
														}
														if (sameOrigin > priorMaxSame) {
															if (maxSameOriginCounts === null) maxSameOriginCounts = new Map();
															maxSameOriginCounts.set(originKey, sameOrigin);
														}
													}
												}
											} else {
												const mapTail = liveType._map.get(sub) ?? null;
												const isAdjacent = (oDoc === null && mapTail === null) || (oDoc !== null && oDoc === mapTail && rDoc === null);
												if ((!isAdjacent || slotCount > 1) && mapTail !== null) {
													if (nonAdjacentOriginCounts === null) nonAdjacentOriginCounts = new Map();
													const nonAdjCount = (nonAdjacentOriginCounts.get(originKey) ?? 0) + 1;
													nonAdjacentOriginCounts.set(originKey, nonAdjCount);
													const priorMaxSame = maxSameOriginCounts?.get(originKey) ?? 0;
													if (priorMaxSame + nonAdjCount > maxSamePos) {
														complexityRefusal = { code: 'UPDATE_TOO_COMPLEX', limit: maxSamePos, actual: priorMaxSame + nonAdjCount };
														return { ok: false, restByClient };
													}
													if (!isAdjacent) {
														let cur;
														if (oDoc !== null) {
															cur = oDoc.right;
														} else {
															cur = mapTail;
															while (cur.left !== null) {
																if (!conflictStep(false)) return { ok: false, restByClient };
																cur = cur.left;
															}
														}
														let sameOrigin = 0;
														while (cur !== null && cur !== rDoc) {
															if (!conflictStep(spanCharged)) return { ok: false, restByClient };
															if (sameId(cur.origin, effOrigin)) {
																sameOrigin++;
																if (sameOrigin + nonAdjCount > maxSamePos) {
																	complexityRefusal = { code: 'UPDATE_TOO_COMPLEX', limit: maxSamePos, actual: sameOrigin + nonAdjCount };
																	return { ok: false, restByClient };
																}
															}
															cur = cur.right;
														}
														if (sameOrigin > priorMaxSame) {
															if (maxSameOriginCounts === null) maxSameOriginCounts = new Map();
															maxSameOriginCounts.set(originKey, sameOrigin);
														}
													}
												}
											}
										}
									}
								}
							}
							if (
								res.resolvedParent !== null &&
								res.resolvedParent.parentSub !== null &&
								end - localClock > 1 &&
								!stackHead.isDeletedContent &&
								!isClockRangeDeleted(client, localClock, end)
							) {
								return { ok: false, restByClient };
							}
							if (res.resolvedParent !== null && res.resolvedParent.parentSub !== null) {
								let seenSubs = seenKeyedByParent.get(res.resolvedParent.parentKey);
								if (seenSubs === undefined) {
									seenSubs = new Set();
									seenKeyedByParent.set(res.resolvedParent.parentKey, seenSubs);
								}
								const repeatKeyInUpdate = seenSubs.has(res.resolvedParent.parentSub);
								seenSubs.add(res.resolvedParent.parentSub);
								const liveType = resolveLiveType(res.resolvedParent.parentKey, doc);
								if (repeatKeyInUpdate || liveType === null) {
									// Same-update overwrites or writes into a newly created nested
									// map can delete and GC earlier payloads within this update.
									implicitOverwriteCount++;
								} else if (!hasComplexDelete) {
									// Yjs deletes a value as soon as another one follows it, so only
									// the last one can still hold a container.
									const last = liveType._map.get(res.resolvedParent.parentSub);
									if (last !== undefined) {
										implicitOverwriteCount++;
										hasComplexDelete = !last.deleted && (last.content instanceof Y.ContentType || last.content instanceof Y.ContentDoc);
									}
								}
							}
							if (trackGrowth && offset === 0 && res.resolvedParent !== null && !stackHead.isDeletedContent && stackHead.minBytes > 0) {
								const liveParent = resolveLiveType(res.resolvedParent.parentKey, doc);
								const parentDeleted = liveParent !== null && isTypeOrAncestorDeleted(liveParent, deletedParents);
								const parentIsNewNested = typeof res.resolvedParent.parentKey === 'string' && res.resolvedParent.parentKey.startsWith('i:') && liveParent === null;
								if (!parentDeleted && !parentIsNewNested) {
									if (Y.getState(doc.store, client) === 0 && !countedNewClients.has(client)) {
										countedNewClients.add(client);
										minGrowthBytes += 2 + varUintLen(client);
									}
									const canMerge = stackHead.mergeableContent && localClock > 0 &&
										effOrigin !== null && effOrigin.client === client && effOrigin.clock === localClock - 1;
									minGrowthBytes += stackHead.minBytes + (canMerge ? 0 : 1);
								}
							}
							let leftDoc = null;
							let rightDoc = null;
							if (res.resolvedParent !== null) {
								if (effOrigin !== null) {
									const oEntry = vLookupStruct(effOrigin.client, effOrigin.clock, addedMap);
									if (oEntry && oEntry.isItem) {
										leftDoc = oEntry.docItem !== null ? { item: oEntry.docItem, clock: effOrigin.clock } : oEntry.leftDoc;
									}
								}
								if (stackHead.rightOrigin !== null) {
									const rEntry = vLookupStruct(stackHead.rightOrigin.client, stackHead.rightOrigin.clock, addedMap);
									if (rEntry && rEntry.isItem) {
										rightDoc = rEntry.docItem !== null ? { item: rEntry.docItem, clock: stackHead.rightOrigin.clock } : rEntry.rightDoc;
									}
								}
							}
							list.push({
								clock: localClock,
								end,
								isItem: res.resolvedParent !== null,
								isContentType: res.resolvedParent !== null && stackHead.isContentType,
								isDeletedContent: res.resolvedParent !== null && stackHead.isDeletedContent,
								parentInfo: res.resolvedParent,
								origin: effOrigin,
								rightOrigin: stackHead.rightOrigin,
								docItem: null,
								leftDoc,
								rightDoc
							});
							stateMap.set(client, end);
						}
					}
				}
			}
			if (stack.length > 0) {
				stackHead = /** @type {NormalizedStruct} */ (stack.pop());
			} else if (curTarget !== null && curTarget.i < curTarget.refs.length) {
				stackHead = curTarget.refs[curTarget.i++];
			} else {
				curTarget = getNextTarget();
				if (curTarget === null) break;
				stackHead = curTarget.refs[curTarget.i++];
			}
		}
		// A gap can park a whole suffix before Yjs inspects any of its
		// parents. Reject any parked struct whose clock is already covered by
		// live state (which mergeUpdates drops differently from incremental
		// subscribers), and check references already available now.
		for (const suffix of restByClient.values()) {
			for (const item of suffix) {
				if (item.kind !== 'skip' && item.clock < vGetState(item.client, stateMap)) {
					return { ok: false, restByClient };
				}
				if (item.kind !== 'item') continue;
				const parent = item.parent;
				if (parent !== null && typeof parent !== 'string') {
					if (parent.clock >= vGetState(parent.client, stateMap)) continue;
				} else if (item.origin && item.rightOrigin) {
					if (item.origin.clock >= vGetState(item.origin.client, stateMap) ||
						item.rightOrigin.clock >= vGetState(item.rightOrigin.client, stateMap)) continue;
				} else continue;
				if (!vResolveItem(item, addedMap).ok) return { ok: false, restByClient };
			}
		}
		return { ok: true, restByClient };
	}

	const pass1 = simulateIntegrate(incomingByClient);
	if (!pass1.ok) {
		if (complexityRefusal !== null) {
			return { ...INVALID_UPDATE_ANALYSIS, refusalCode: complexityRefusal.code, limit: complexityRefusal.limit, actual: complexityRefusal.actual };
		}
		return INVALID_UPDATE_ANALYSIS;
	}

	// Whether applying this update would touch the retained pending buffers
	// or move past their charge (pendingChargeOf): a pending delete range
	// whose client clock it reaches (Yjs re-reads `pendingDs` after every
	// update), a client clock moved past its lowest pending struct, or a
	// pending struct retry once a missing clock is reached.
	let touchesPending = false;
	if (doc.store.pendingDs) {
		const floor = pendingFloor(doc.store.pendingDs, true);
		if (floor === null) {
			touchesPending = true;
		} else {
			for (const [client, clock] of floor) {
				if (clock < vGetState(client)) {
					touchesPending = true;
					break;
				}
			}
		}
	}
	const pending = doc.store.pendingStructs;
	let overlapsPending = false;
	if (pending) {
		const floor = pendingFloor(pending.update, false);
		if (floor === null) {
			touchesPending = true;
			overlapsPending = true;
		} else {
			for (const [client, clock] of virtualState) {
				if (clock > (floor.get(client) ?? Infinity)) {
					touchesPending = true;
					overlapsPending = true;
					break;
				}
			}
			if (!overlapsPending) {
				for (const client of pass1.restByClient.keys()) {
					if (floor.has(client)) {
						overlapsPending = true;
						break;
					}
				}
			}
		}
	}
	if (pending) {
		let retry = false;
		let touchesMissingClient = false;
		for (const [client, clock] of pending.missing) {
			const nextClock = vGetState(client);
			if (clock < nextClock) {
				retry = true;
				break;
			}
			if (virtualState.has(client)) touchesMissingClient = true;
		}
		if (retry || overlapsPending || touchesMissingClient) {
			if (retry) touchesPending = true;
			let pendingDecoded;
			try {
				pendingDecoded = Y.decodeUpdateV2(pending.update);
			} catch {
				return INVALID_UPDATE_ANALYSIS;
			}
			const retryByClient = normalizeStructsByClient(pendingDecoded.structs, true);
			if (retryByClient === null) return INVALID_UPDATE_ANALYSIS;
			for (const [client, restList] of pass1.restByClient) {
				const existing = retryByClient.get(client);
				if (existing) {
					const merged = mergeNormalizedClientLists(existing, restList);
					if (merged === null) return INVALID_UPDATE_ANALYSIS;
					retryByClient.set(client, merged);
				} else {
					const filtered = restList.filter(s => s.kind !== 'skip');
					if (filtered.length > 0) retryByClient.set(client, filtered);
				}
			}
			if (retry) {
				if (!simulateIntegrate(retryByClient, virtualState, virtualAdded, false).ok) {
					if (complexityRefusal !== null) {
						return { ...INVALID_UPDATE_ANALYSIS, refusalCode: complexityRefusal.code, limit: complexityRefusal.limit, actual: complexityRefusal.actual };
					}
					return INVALID_UPDATE_ANALYSIS;
				}
			} else {
				const dryState = new Map(virtualState);
				const dryAdded = new Map();
				for (const [c, list] of virtualAdded) dryAdded.set(c, list.slice());
				if (!simulateIntegrate(retryByClient, dryState, dryAdded, false).ok) {
					if (complexityRefusal !== null) {
						return { ...INVALID_UPDATE_ANALYSIS, refusalCode: complexityRefusal.code, limit: complexityRefusal.limit, actual: complexityRefusal.actual };
					}
					return INVALID_UPDATE_ANALYSIS;
				}
				// Yjs will NOT retry pendingStructs when retry is false, but
				// encodeStateAsUpdate merges pendingStructs with the integrated
				// store and re-runs integration from scratch on diff(). If any
				// parked struct would now integrate on dryState (e.g. because
				// Yjs overwrote pending.missing[c] with a higher gap clock),
				// incremental subscribers and diff() would immediately diverge.
				for (const [c, afterClock] of dryState) {
					if (afterClock > vGetState(c)) return INVALID_UPDATE_ANALYSIS;
				}
			}
		}
	}

	const dels = classifyDeleteRanges(decoded.ds.clients, doc, vGetState, decoded.structs.length !== 0, hasComplexDelete);
	const createsPending = pass1.restByClient.size > 0 || dels.createsPending;
	const deletesIntegrated = dels.deletesIntegrated;
	const cascadeItems = dels.cascadeItems;
	hasComplexDelete = dels.hasComplexDelete;

	const noop = virtualAdded.size === 0 && pass1.restByClient.size === 0 && dels.allDeletesAlreadyApplied;
	const first = decoded.structs[0];
	return {
		valid: true,
		noop,
		createsPending,
		touchesPending,
		clockGap: createsPending && !doc.store.pendingDs && numDeleteRanges === 0 &&
			decoded.structs.length === 1 && first instanceof Y.Item &&
			first.id.clock > Y.getState(doc.store, first.id.client) ? first.id : null,
		pendingOnly: createsPending && !hasComplexDelete && !touchesPending &&
			!deletesIntegrated && virtualAdded.size === 0 ? incomingByClient : null,
		hasComplexDelete,
		cascadeItems,
		numStructs: decoded.structs.length,
		numDeleteRanges: numDeleteRanges + implicitOverwriteCount,
		minGrowthBytes: numDeleteRanges === 0 && implicitOverwriteCount === 0 ? minGrowthBytes : 0,
		newRoots: scan.newRoots ?? null
	};
}

/**
 * Normalize a guard's return value into the `{read, write, comment}` access
 * record.
 *
 * - A non-object return is read as a boolean gate and widened to all three
 *   rights (`guard: () => user != null` never learns the record shape).
 * - An object return is read as a partial record; a missing right is `false`,
 *   so the safe choice is the default when a field is omitted (`{read: true}`
 *   means read-only).
 *
 * The `comment` right is carried and cached in the access record. Shared
 * document updates require write access because the authority cannot verify
 * that a client-tagged update changes only comment metadata.
 *
 * @param {any} value - whatever the guard returned
 * @returns {{ read: boolean, write: boolean, comment: boolean }}
 */
export function normalizeCrdtAccess(value) {
	if (value !== null && typeof value === 'object') {
		return { read: !!value.read, write: !!value.write, comment: !!value.comment };
	}
	const b = !!value;
	return { read: b, write: b, comment: b };
}

/**
 * Validate one numeric knob: undefined adopts the default, anything else must
 * be a finite number >= min.
 * @param {any} v @param {string} label @param {number} min
 * @returns {number | undefined}
 */
function checkKnob(v, label, min) {
	if (v === undefined) return undefined;
	if (!(typeof v === 'number' && Number.isFinite(v) && v >= min)) {
		throw new Error('crdt: ' + label + ' must be a number >= ' + min);
	}
	return v;
}

/**
 * Validate a flush budget: milliseconds as a finite number >= 0, or `Infinity`
 * to wait indefinitely (the explicit opt-out of the deadline).
 * @param {any} v @param {string} label
 * @returns {number | undefined}
 */
function checkTimeout(v, label) {
	if (v === undefined) return undefined;
	if (v === Infinity) return Infinity;
	if (!(typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
		throw new Error('crdt: ' + label + ' must be a number >= 0 or Infinity');
	}
	assertTimerCeiling('crdt: ' + label, v);
	return v;
}

/**
 * Read the outcome of a settled store chain. A chain that ran no store of its
 * own (the initial resolved promise, or a flush that found nothing to write)
 * resolves undefined, which means there is nothing unwritten.
 * @param {any} value
 * @returns {'durable' | 'declined' | 'failed'}
 */
function asOutcome(value) {
	return value === 'declined' || value === 'failed' ? value : 'durable';
}

/**
 * Whether a value is a plain options bag. An array is NOT one, and neither is
 * any other class instance: `persistNow(['a', 'b'])` is a caller passing topics
 * where one topic string belongs (an easy mistake to make when the RESULT is
 * topic arrays), and it has to throw rather than be read as an every-topic
 * flush that silently writes more than the caller asked for.
 * @param {any} v
 * @returns {boolean}
 */
function isOptionsBag(v) {
	if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
}

/**
 * Validate a positive-integer byte ceiling option.
 * @param {any} v @param {string} label @param {number} [min]
 * @returns {number | undefined}
 */
function checkByteCeiling(v, label, min = 1) {
	if (v === undefined) return undefined;
	if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) {
		throw new Error(min > 1
			? 'crdt: ' + label + ' must be a safe integer >= ' + min
			: 'crdt: ' + label + ' must be a positive safe integer');
	}
	return v;
}

/**
 * Validate a positive-integer ceiling option that also allows `Infinity` as an
 * explicit opt-out.
 * @param {any} v @param {string} label
 * @returns {number | undefined}
 */
function checkPositiveCapOrInfinity(v, label) {
	if (v === undefined) return undefined;
	if (v === Infinity) return Infinity;
	if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
		throw new Error('crdt: ' + label + ' must be a positive safe integer or Infinity');
	}
	return v;
}

/**
 * Validate per-call update options and return the normalized origin class.
 * @param {any} options
 * @returns {'client' | 'cluster'}
 */
function readApplySource(options) {
	if (options === undefined || options === null) return 'client';
	if (!isOptionsBag(options)) {
		throw new TypeError('crdt: apply options must be a plain object');
	}
	for (const key of Object.keys(options)) {
		if (!APPLY_OPTION_KEYS.has(key)) {
			throw new TypeError('crdt: unknown apply option');
		}
	}
	const source = options.source;
	if (source === undefined || source === null) return 'client';
	if (source !== 'client' && source !== 'cluster') {
		throw new TypeError('crdt: apply source must be "client" or "cluster"');
	}
	return source;
}

/**
 * Create the document authority for one CRDT declaration.
 *
 * @param {{
 *   persist?: {
 *     load?: (topic: string, info: { signal: AbortSignal }) => Promise<Uint8Array | number[] | null | undefined> | Uint8Array | number[] | null | undefined,
 *     store?: (topic: string, bytes: Uint8Array, info: { signal: AbortSignal, deadline: number | null, attempt: number }) => Promise<void | boolean> | void | boolean
 *   },
 *   debounceWait?: number,
 *   debounceMaxWait?: number,
 *   snapshotEvery?: number,
 *   flushTimeout?: number,
 *   persistOnEmpty?: boolean,
 *   gc?: boolean,
 *   maxUpdateBytes?: number,
 *   maxDocumentBytes?: number,
 *   maxClusterUpdateBytes?: number,
 *   maxRootTypes?: number,
 *   maxSamePositionInserts?: number,
 *   maxUpdateStructs?: number,
 *   onError?: (err: unknown, info: { topic: string, op: 'load' | 'store' }) => void
 * }} [options]
 */
export function createCrdtAuthority(options = {}) {
	if (options === null || typeof options !== 'object') {
		throw new Error('crdt: options must be an object');
	}

	options = readPluginOptions(options ?? {}, {
		factory: 'createCrdtAuthority', types: 'CrdtAuthorityOptions in svelte-adapter-uws/plugins/crdt/replica', known: OPTION_KEYS, nested: { persist: PERSIST_OPTION_KEYS }
	});
	assertBooleanOption('crdt: persistOnEmpty', options.persistOnEmpty);
	assertBooleanOption('crdt: gc', options.gc);
	const persist = options.persist;
	if (persist !== undefined && (persist === null || typeof persist !== 'object')) {
		throw new Error('crdt: persist must be an object with load/store hooks');
	}
	if (persist && persist.load != null && typeof persist.load !== 'function') {
		throw new Error('crdt: persist.load must be a function');
	}
	if (persist && persist.store != null && typeof persist.store !== 'function') {
		throw new Error('crdt: persist.store must be a function');
	}
	if (options.onError !== undefined && typeof options.onError !== 'function') {
		throw new Error('crdt: onError must be a function');
	}
	const debounceWait = checkKnob(options.debounceWait, 'debounceWait', 0) ?? 2000;
	const debounceMaxWait = checkKnob(options.debounceMaxWait, 'debounceMaxWait', 0) ?? 10000;
	assertTimerCeiling('crdt: debounceWait', debounceWait);
	assertTimerCeiling('crdt: debounceMaxWait', debounceMaxWait);
	const snapshotEvery = checkKnob(options.snapshotEvery, 'snapshotEvery', 1) ?? 200;
	// The default budget for an explicit flush. Well inside a typical process
	// shutdown grace period, so a wedged store surfaces as a reported timeout
	// instead of an orchestrator kill with no diagnosis.
	const flushTimeout = checkTimeout(options.flushTimeout, 'flushTimeout') ?? 10000;
	const maxDocumentBytes = checkByteCeiling(options.maxDocumentBytes, 'maxDocumentBytes', EMPTY_DOC_ENCODED_BYTES) ?? DEFAULT_MAX_DOCUMENT_BYTES;
	const maxUpdateBytes = checkByteCeiling(options.maxUpdateBytes, 'maxUpdateBytes', 1) ?? Math.min(DEFAULT_MAX_UPDATE_BYTES, maxDocumentBytes);
	const maxClusterUpdateBytes = checkByteCeiling(options.maxClusterUpdateBytes, 'maxClusterUpdateBytes', 1) ?? maxDocumentBytes;
	const maxRootTypes = checkPositiveCapOrInfinity(options.maxRootTypes, 'maxRootTypes') ?? DEFAULT_MAX_ROOT_TYPES;
	const maxSamePositionInserts = checkPositiveCapOrInfinity(options.maxSamePositionInserts, 'maxSamePositionInserts') ?? DEFAULT_MAX_SAME_POSITION_INSERTS;
	const maxUpdateStructs = checkPositiveCapOrInfinity(options.maxUpdateStructs, 'maxUpdateStructs') ?? DEFAULT_MAX_UPDATE_STRUCTS;
	const persistOnEmpty = options.persistOnEmpty !== false;
	const gc = options.gc !== false;
	const onError = options.onError;
	const hasStore = !!(persist && typeof persist.store === 'function');

	/**
	 * One in-flight host call. `waiters` holds the explicit flushes currently
	 * awaiting it, each carrying its own deadline, so a flush that runs out of
	 * budget cancels only calls that nobody else is still waiting on - a short
	 * flush must not pull the write out from under a longer-budget one - and the
	 * deadline the host is handed is the whole room's rather than one caller's.
	 * `abandoned` marks a call whose answer is no longer trusted - its signal was
	 * fired and its captured state was put back on the retry schedule, so a late
	 * resolution proves nothing.
	 * @typedef {{ deadline: number | null }} FlushToken
	 * @typedef {{
	 *   kind: 'load' | 'store',
	 *   attempt: number,
	 *   aborter: AbortController,
	 *   waiters: Set<FlushToken>,
	 *   abandoned: boolean,
	 *   silent: boolean,
	 *   release: (() => void) | null
	 * }} CallHandle
	 */
	/**
	 * @typedef {{
	 *   doc: import('yjs').Doc,
	 *   encodedBytes: number,
	 *   docBytes: number,
	 *   docBytesBound: number,
	 *   docBytesExact: boolean,
	 *   pendingBaseBytesBound: number | null,
	 *   pendingBaseExact: boolean,
	 *   pendingChargeBytes: number,
	 *   cachedEncoded: Uint8Array | null,
	 *   knownRootTypes: Set<string>,
	 *   refs: number,
	 *   loading: Promise<void> | null,
	 *   loaded: boolean,
	 *   dirty: boolean,
	 *   lastNoop: Uint8Array | null,
	 *   updatesSinceStore: number,
	 *   debounceTimer: any,
	 *   maxWaitStart: number | null,
	 *   storing: Promise<any>,
	 *   newest: CallHandle | null,
	 *   storeAttempt: number,
	 *   inflight: Set<CallHandle>,
	 *   unloading: boolean
	 * }} TopicRecord
	 */
	/** @type {Map<string, TopicRecord>} */
	const topics = new Map();
	/** @type {AdmissionLimits} */
	const clientLimits = Object.freeze({ maxRootTypes, maxSamePositionInserts, maxUpdateStructs });
	/** @type {AdmissionLimits} */
	const clusterLimits = Object.freeze({ maxRootTypes, maxSamePositionInserts: Infinity, maxUpdateStructs: Infinity });
	let destroyed = false;

	// Each document keeps its small repeat. Larger repeats share a few slots
	// across the authority, least recently used first, bounded per entry and
	// in total even with custom byte ceilings.
	/** @type {Array<{ owner: TopicRecord, source: string, bytes: Uint8Array }>} */
	let largeRepeats = [];
	let largeRepeatBytes = 0;
	/** @param {TopicRecord} rec @param {string} source @param {Uint8Array} bytes */
	function rememberDuplicate(rec, source, bytes) {
		if (bytes.length <= MAX_CACHED_NOOP_BYTES) {
			rec.lastNoop = new Uint8Array(bytes);
			return;
		}
		if (bytes.length > DEFAULT_MAX_UPDATE_BYTES) return;
		largeRepeats.push({ owner: rec, source, bytes: new Uint8Array(bytes) });
		largeRepeatBytes += bytes.length;
		while (largeRepeats.length > MAX_LARGE_REPEATS || largeRepeatBytes > MAX_LARGE_REPEAT_BYTES) {
			largeRepeatBytes -= /** @type {{ bytes: Uint8Array }} */ (largeRepeats.shift()).bytes.length;
		}
	}
	/** @param {TopicRecord | null} rec forget the entries of this document, or all of them */
	function forgetLargeRepeats(rec) {
		largeRepeats = rec === null ? [] : largeRepeats.filter((entry) => entry.owner !== rec);
		largeRepeatBytes = 0;
		for (const entry of largeRepeats) largeRepeatBytes += entry.bytes.length;
	}
	// Once a merge proves an update redundant it stays redundant: CRDT state
	// only advances. The copies are private, so callers can mutate their input
	// without changing the cached bytes.
	/** @param {TopicRecord} rec @param {string} source @param {Uint8Array} u8 */
	function isKnownDuplicate(rec, source, u8) {
		if (u8.length <= MAX_CACHED_NOOP_BYTES) return rec.lastNoop !== null && sameBytes(rec.lastNoop, u8);
		for (let i = largeRepeats.length - 1; i >= 0; i--) {
			const entry = largeRepeats[i];
			if (entry.owner === rec && entry.source === source &&
				entry.bytes.length === u8.length && Buffer.compare(entry.bytes, u8) === 0) {
				if (i !== largeRepeats.length - 1) {
					largeRepeats.splice(i, 1);
					largeRepeats.push(entry);
				}
				return true;
			}
		}
		return false;
	}

	/**
	 * Compute and record exact encoded + pending bytes for `rec.doc`, tightening
	 * `docBytesBound` back to truth and optionally caching the encoded snapshot
	 * for consecutive staging refusals.
	 * @param {TopicRecord} rec
	 * @param {boolean} [cacheEncoded]
	 */
	function refreshExactBytes(rec, cacheEncoded = false) {
		const measured = measureDocument(rec.doc);
		rec.encodedBytes = measured.encodedBytes;
		rec.docBytes = measured.totalBytes;
		rec.docBytesBound = measured.totalBytes;
		rec.docBytesExact = true;
		if (cacheEncoded) rec.cachedEncoded = measured.encoded;
		return measured;
	}

	/** Report a persist I/O failure to the host without throwing into the schedule. */
	function reportError(err, topic, op) {
		if (onError) {
			try { onError(err, { topic, op }); } catch { /* the host's handler must not break the schedule */ }
		}
	}

	function clearSchedule(rec) {
		if (rec.debounceTimer !== null) {
			clearTimer(rec.debounceTimer);
			rec.debounceTimer = null;
		}
		rec.maxWaitStart = null;
	}

	/**
	 * Arm the recovery timer for a record holding unstored bytes: retry at the
	 * max-wait cadence, floored so a zero max-wait configuration cannot spin a
	 * hot retry loop against a down backend.
	 * @param {string} topic @param {TopicRecord} rec
	 */
	function armRetry(topic, rec) {
		if (rec.debounceTimer !== null) return;
		rec.debounceTimer = setTimer(() => {
			rec.debounceTimer = null;
			if (destroyed || topics.get(topic) !== rec || !rec.dirty) return;
			storeNow(topic, rec);
		}, Math.max(1000, debounceMaxWait));
	}

	/**
	 * Stop waiting on one in-flight host call and cancel it.
	 *
	 * Abandoning a store is not the same as it failing: the authority no longer
	 * knows whether those bytes landed, so it must assume they did not. The
	 * captured state therefore goes back to dirty and back on the retry
	 * schedule, and the call's own late answer is ignored - a host that honours
	 * the signal by abandoning the write and RESOLVING must never be read as
	 * "durable". The store chain is released at the same time: the next store
	 * for a topic waits behind the previous one, so a host promise that never
	 * settles would otherwise wedge that topic's persistence for good.
	 *
	 * `silent` marks an intentional teardown (the topic was erased, the
	 * authority destroyed). There is no record left to keep dirty and the
	 * cancellation is not a persistence fault, so it neither reschedules nor
	 * reports through `onError`.
	 * @param {string} topic @param {TopicRecord} rec @param {CallHandle} handle
	 * @param {Error} reason @param {boolean} silent
	 */
	function abandon(topic, rec, handle, reason, silent) {
		if (handle.abandoned) return;
		handle.abandoned = true;
		handle.silent = silent;
		rec.inflight.delete(handle);
		try { handle.aborter.abort(reason); } catch { /* an already-settled controller must not break teardown */ }
		if (handle.release) handle.release();
		if (handle.kind !== 'store' || silent) return;
		if (destroyed || topics.get(topic) !== rec) return;
		// A write that did not confirm counts as an attempt of this unstored
		// state, so a host reading `attempt` backs off against a wedged backend
		// exactly as it does against a rejecting one.
		rec.storeAttempt = handle.attempt;
		rec.dirty = true;
		armRetry(topic, rec);
	}

	/**
	 * Cancel every host call still in flight for one record because the record
	 * itself is going away: the topic was erased, or the authority was torn
	 * down. A host that ignores the signal simply runs to completion - nothing
	 * is left to strand.
	 * @param {string} topic @param {TopicRecord} rec @param {Error} reason
	 */
	function abortInFlight(topic, rec, reason) {
		if (rec.inflight.size === 0) return;
		for (const handle of [...rec.inflight]) abandon(topic, rec, handle, reason, true);
	}

	/**
	 * The moment the LAST flush still waiting on one call stops waiting: the
	 * latest of its waiters' deadlines, and null when nothing bounds it (no
	 * waiter at all - a store the background schedule owns - or a waiter that
	 * opted out with an `Infinity` budget). Handing the host the latest rather
	 * than the arming flush's own is what keeps a short flush from shortening
	 * the write a longer one is waiting on: the signal already outlives the
	 * short flush, and a host that sizes its I/O by the deadline has to reach
	 * the same conclusion or the short budget decides for everybody anyway.
	 * @param {CallHandle} handle
	 * @returns {number | null}
	 */
	function waiterDeadline(handle) {
		let latest = null;
		for (const flush of handle.waiters) {
			if (flush.deadline === null) return null;
			if (latest === null || flush.deadline > latest) latest = flush.deadline;
		}
		return latest;
	}

	/**
	 * Capture the full state NOW (a consistent point) and chain the host's
	 * `store` behind any in-flight store, so writes for one topic never race
	 * each other or arrive out of order - with the one documented exception
	 * that {@link abandon} releases the chain, so a host that ignores the abort
	 * signal can see the rescheduled write overlap the one the flush gave up
	 * on. Success completes a deferred on-empty unload; anything short of
	 * success - a failure, a decline, or a write a flush deadline abandoned -
	 * marks the record dirty again and retries at the `debounceMaxWait` cadence
	 * (with a genuine failure surfaced through `onError` each attempt), so an
	 * edit-then-silence is never stranded in memory and a dirty replica is
	 * never unloaded.
	 * The returned promise never rejects: it resolves to this attempt's outcome
	 * so an explicit flush can report what actually happened to the bytes.
	 * @param {string} topic @param {TopicRecord} rec
	 * @param {FlushToken | null} [flush] - the explicit flush that armed this
	 *   store, registered as a waiter so its deadline only cancels writes no
	 *   other flush still needs and so its budget joins the deadline the host
	 *   is handed; null for a store the background schedule owns.
	 * @param {Uint8Array | null} [preencoded] - optional already-encoded full
	 *   snapshot captured during atomic update admission.
	 * @returns {Promise<'durable' | 'declined' | 'failed'>}
	 */
	function storeNow(topic, rec, flush = null, preencoded = null) {
		clearSchedule(rec);
		rec.dirty = false;
		rec.updatesSinceStore = 0;
		if (!persist || typeof persist.store !== 'function') return rec.storing.then(asOutcome, () => 'failed');
		let blob;
		if (preencoded !== null) {
			blob = preencoded;
		} else {
			try {
				blob = Y.encodeStateAsUpdate(rec.doc);
			} catch (err) {
				rec.dirty = true;
				if (!destroyed) reportError(err, topic, 'store');
				if (!destroyed && topics.get(topic) === rec) armRetry(topic, rec);
				return Promise.resolve('failed');
			}
			const pendingBytes = pendingBytesOf(rec.doc);
			rec.encodedBytes = blob.byteLength;
			rec.docBytes = blob.byteLength + pendingBytes;
			rec.docBytesBound = rec.docBytes;
			rec.docBytesExact = true;
		}
		// 1 for the first write of the current unstored state. The count only
		// grows where the documented meaning says it does - a write of that
		// same state that did not confirm, whether it failed, was declined, or
		// was abandoned by a flush deadline - so a host that backs off or
		// escalates on it is reading retries, not throughput: sustained editing
		// against a healthy backend reports 1 every time.
		const attempt = rec.storeAttempt + 1;
		/** @type {CallHandle} */
		const handle = {
			kind: 'store',
			attempt,
			aborter: new AbortController(),
			waiters: new Set(),
			abandoned: false,
			silent: false,
			release: null
		};
		if (flush !== null) handle.waiters.add(flush);
		rec.inflight.add(handle);
		const settled = rec.storing
			// A store waits behind the previous one, so it can be abandoned
			// before it is ever issued: handing the host a signal that already
			// fired would be a write nobody wants. The deadline is read HERE,
			// not at capture time, so a longer-budget flush that joined while
			// this write was queued is already part of it.
			.then(() => (handle.abandoned ? undefined : persist.store(topic, blob, { signal: handle.aborter.signal, deadline: waiterDeadline(handle), attempt })))
			.then((result) => {
				rec.inflight.delete(handle);
				// An abandoned attempt is not evidence. The flush that owned it
				// stopped waiting and fired its signal, so a host answering
				// late - including one that honours the abort by dropping the
				// write and resolving - must not clear the retry count, finish
				// an unload, or be reported as durable.
				if (handle.abandoned) return 'failed';
				// The outcome describes the host's answer, so it is read before
				// any lifecycle guard can return early: a caller awaiting this
				// attempt must learn a decline even when the replica went away
				// underneath it.
				const outcome = result === false ? 'declined' : 'durable';
				if (destroyed || topics.get(topic) !== rec) return outcome;
				// Only the NEWEST store in the chain owns the lifecycle: an
				// older store settling while a newer captured state is still
				// in flight behind it must neither unload the replica nor
				// decide the empty transition - the newest store's own
				// settlement does.
				if (rec.newest !== handle) return outcome;
				if (outcome === 'declined') {
					// The host declined to write this captured state (e.g. a
					// cluster instance that does not currently hold the
					// per-topic persist lease). The bytes are NOT durable here,
					// so keep the record dirty and re-probe at the max-wait
					// cadence until a write succeeds - tightening a stale
					// snapshot to debounceMaxWait rather than next-edit. The
					// data is not lost: it lives in this replica and (in a
					// cluster) was relayed to the lease holder, which persists
					// it. On the unload path we still let the replica go - the
					// holder owns the durable write - so a decline never pins a
					// replica in memory.
					rec.storeAttempt = attempt;
					rec.dirty = true;
					if (rec.unloading && rec.refs === 0) unload(topic, rec);
					else armRetry(topic, rec);
					return outcome;
				}
				rec.storeAttempt = 0;
				if (rec.unloading && rec.refs === 0) {
					// Edits that landed while the store was in flight re-store
					// before the deferred unload completes; a clean store
					// finishes the empty transition.
					if (rec.dirty) storeNow(topic, rec);
					else unload(topic, rec);
				}
				return outcome;
			})
			.catch((err) => {
				rec.inflight.delete(handle);
				// A write cancelled on purpose (the topic was erased, the
				// authority destroyed) rejects with this module's own abort
				// reason coming back. That is an intentional stop, not a
				// persistence fault, so it must not reach an operator's error
				// handler and page them on every clean shutdown. The load path
				// guards the same way. A deadline-aborted write is NOT silent:
				// there the host really did run out of budget.
				if (!handle.silent && !destroyed) reportError(err, topic, 'store');
				if (handle.abandoned) return 'failed';
				if (destroyed || topics.get(topic) !== rec) return 'failed';
				// A newer chained store carries a superset of this blob (the
				// full state captured later), so its settlement owns the
				// dirty/retry decision; this older failure is already
				// superseded.
				if (rec.newest !== handle) return 'failed';
				rec.storeAttempt = attempt;
				rec.dirty = true;
				armRetry(topic, rec);
				return 'failed';
			});
		// What the NEXT store for this topic waits behind. It completes when
		// this attempt settles OR when this attempt is abandoned, so a host
		// promise that never settles cannot wedge the topic's persistence for
		// good: the recovery store issued after a flush deadline has to be able
		// to run.
		const chain = new Promise((resolve) => {
			handle.release = () => resolve('failed');
			settled.then(resolve, () => resolve('failed'));
		});
		rec.newest = handle;
		rec.storing = chain;
		return chain;
	}

	/**
	 * Trailing debounce with a sustained-edit force: persist `debounceWait`
	 * after the last edit, but never let a continuously-edited document go
	 * longer than `debounceMaxWait` without a checkpoint.
	 * @param {string} topic @param {TopicRecord} rec
	 */
	function scheduleStore(topic, rec) {
		if (!persist || typeof persist.store !== 'function') return;
		const mono = monotonicNow();
		if (rec.maxWaitStart === null) rec.maxWaitStart = mono;
		if (rec.debounceTimer !== null) clearTimer(rec.debounceTimer);
		const untilMax = rec.maxWaitStart + debounceMaxWait - mono;
		const wait = Math.max(0, Math.min(debounceWait, untilMax));
		rec.debounceTimer = setTimer(() => {
			rec.debounceTimer = null;
			if (destroyed || topics.get(topic) !== rec || !rec.dirty) return;
			storeNow(topic, rec);
		}, wait);
	}

	/** Destroy a record's doc and forget the topic. */
	function unload(topic, rec) {
		forgetLargeRepeats(rec);
		clearSchedule(rec);
		rec.cachedEncoded = null;
		// Nothing is normally in flight here (a clean unload follows a settled
		// store), but an erasure can land on top of live I/O: whatever it was
		// reading or writing is about to be irrelevant, so cancel it.
		abortInFlight(topic, rec, new Error('crdt: topic unloaded'));
		if (topics.get(topic) === rec) topics.delete(topic);
		try { rec.doc.destroy(); } catch { /* a destroyed doc must not break unload */ }
	}

	/**
	 * Ensure the topic's replica exists and is loaded, coalescing concurrent
	 * cold joins onto ONE `persist.load` (the hydrate-stampede gate: N
	 * simultaneous joiners to an empty topic produce exactly one load; the
	 * rest await the same promise). A failed load forgets the topic and
	 * rejects every coalesced waiter, so a retry re-attempts the load.
	 * @param {string} topic
	 * @returns {Promise<TopicRecord>}
	 */
	function ensure(topic) {
		if (destroyed) return Promise.reject(new Error('crdt: authority destroyed'));
		let rec = topics.get(topic);
		if (rec) {
			// A re-join during the on-empty store keeps the live replica: the
			// store completes in the background and the unload is cancelled.
			rec.unloading = false;
			if (rec.loaded) return Promise.resolve(rec);
			return rec.loading.then(() => rec);
		}
		const doc = new Y.Doc({ gc });
		// Route the replica's actor id through the injectable RNG so a
		// deterministic harness reproduces identical struct ids run to run.
		doc.clientID = randomU32();
		rec = {
			doc,
			encodedBytes: EMPTY_DOC_ENCODED_BYTES,
			docBytes: EMPTY_DOC_ENCODED_BYTES,
			docBytesBound: EMPTY_DOC_ENCODED_BYTES,
			docBytesExact: true,
			pendingBaseBytesBound: null,
			pendingBaseExact: false,
			pendingChargeBytes: 0,
			cachedEncoded: null,
			knownRootTypes: new Set(),
			refs: 0,
			loading: null,
			loaded: false,
			dirty: false,
			lastNoop: null,
			updatesSinceStore: 0,
			debounceTimer: null,
			maxWaitStart: null,
			storing: Promise.resolve(),
			newest: null,
			storeAttempt: 0,
			inflight: new Set(),
			unloading: false
		};
		topics.set(topic, rec);
		const hasLoad = !!(persist && typeof persist.load === 'function');
		/** @type {CallHandle} */
		const handle = {
			kind: 'load',
			attempt: 1,
			aborter: new AbortController(),
			waiters: new Set(),
			abandoned: false,
			silent: false,
			release: null
		};
		rec.inflight.add(handle);
		rec.loading = Promise.resolve()
			.then(() => (hasLoad ? persist.load(topic, { signal: handle.aborter.signal }) : null))
			.then((stored) => {
				rec.inflight.delete(handle);
				if (topics.get(topic) !== rec) {
					// The authority was torn down while the load was in
					// flight: every coalesced waiter must REJECT (destroy is
					// terminal), never resolve onto a destroyed replica.
					throw new Error('crdt: authority destroyed');
				}
				if (stored !== null && stored !== undefined) {
					const norm = normalizeBoundedBytes(stored, maxDocumentBytes);
					if (!norm.ok) {
						if (norm.reason === 'too_large') {
							throw new CrdtAuthorityError(
								'DOCUMENT_TOO_LARGE',
								'crdt: persist.load document exceeds maxDocumentBytes',
								{ limit: maxDocumentBytes, actual: norm.length }
							);
						}
						throw new CrdtAuthorityError(
							'MALFORMED_UPDATE',
							'crdt: persist.load must return bytes (Uint8Array or number[]) or null'
						);
					}
					let bytes = norm.bytes;
					if (bytes.length === 0) {
						throw new CrdtAuthorityError(
							'MALFORMED_UPDATE',
							'crdt: persist.load returned malformed CRDT bytes'
						);
					}
					const loadLimits = { maxRootTypes };
					let loadAnalysis = analyzeUpdate(bytes, rec.doc, loadLimits, rec.knownRootTypes);
					if (loadAnalysis.sameAnchor) {
						// A snapshot stored before admission rewrote this shape loads
						// the way a live update carrying it is admitted.
						const rewritten = rewriteSameAnchorItems(bytes, rec.doc);
						if (rewritten !== null) {
							bytes = rewritten;
							loadAnalysis = analyzeUpdate(bytes, rec.doc, loadLimits, rec.knownRootTypes, true);
						}
					}
					if (!loadAnalysis.valid) {
						if (loadAnalysis.refusalCode === 'ROOT_TYPES_LIMIT_EXCEEDED') {
							throw new CrdtAuthorityError(
								'ROOT_TYPES_LIMIT_EXCEEDED',
								'crdt: persist.load document exceeds maxRootTypes',
								{ limit: loadAnalysis.limit, actual: loadAnalysis.actual }
							);
						}
						throw new CrdtAuthorityError(
							'MALFORMED_UPDATE',
							'crdt: persist.load returned malformed CRDT bytes'
						);
					}
					try {
						applyAndDetectChange(rec.doc, bytes);
					} catch {
						throw new CrdtAuthorityError(
							'MALFORMED_UPDATE',
							'crdt: persist.load returned malformed CRDT bytes'
						);
					}
					if (rec.doc.share.size > maxRootTypes) {
						throw new CrdtAuthorityError(
							'ROOT_TYPES_LIMIT_EXCEEDED',
							'crdt: persist.load document exceeds maxRootTypes',
							{ limit: maxRootTypes, actual: rec.doc.share.size }
						);
					}
					if (loadAnalysis.newRoots) {
						for (const name of loadAnalysis.newRoots) rec.knownRootTypes.add(name);
					}
					for (const name of rec.doc.share.keys()) rec.knownRootTypes.add(name);
					const loaded = measureDocument(rec.doc);
					if (loaded.totalBytes > maxDocumentBytes) {
						throw new CrdtAuthorityError(
							'DOCUMENT_TOO_LARGE',
							'crdt: persist.load document exceeds maxDocumentBytes',
							{ limit: maxDocumentBytes, actual: loaded.totalBytes }
						);
					}
					rec.encodedBytes = loaded.encodedBytes;
					rec.docBytes = loaded.totalBytes;
					rec.docBytesBound = loaded.totalBytes;
					if (loaded.pendingBytes) measurePendingBase(rec, loaded.integratedBytes);
					rec.docBytesExact = true;
				}
				rec.loaded = true;
				rec.loading = null;
			})
			.catch((err) => {
				rec.inflight.delete(handle);
				// Forget the topic so the NEXT join retries the load; every
				// waiter coalesced on this flight sees the same rejection.
				unload(topic, rec);
				// A load cancelled by teardown rejects with this module's own
				// abort reason; erasing a topic is not a load failure, so it
				// does not reach the operator's error handler.
				if (!handle.silent && !destroyed) reportError(err, topic, 'load');
				throw err;
			});
		return rec.loading.then(() => rec);
	}

	/**
	 * One topic's contribution to a flush: force a store when the replica holds
	 * unstored edits, otherwise join whatever store is already in flight so the
	 * flush reports on bytes it did not itself capture too.
	 *
	 * Either way the flush registers itself on every store it ends up waiting
	 * on - the one it arms AND the older ones that one is chained behind - so
	 * its deadline can tell "nobody else needs this write" from "another flush
	 * is still waiting on it", and so a write not yet dispatched is handed this
	 * flush's budget too.
	 * @param {string} topic @param {TopicRecord} rec @param {FlushToken} flush
	 * @returns {Promise<'durable' | 'declined' | 'failed'>}
	 */
	function flushOne(topic, rec, flush) {
		for (const handle of rec.inflight) {
			if (handle.kind === 'store') handle.waiters.add(flush);
		}
		if (rec.loaded && rec.dirty && hasStore) return storeNow(topic, rec, flush);
		return rec.storing.then(asOutcome, () => 'failed');
	}

	/**
	 * Assemble the caller-facing flush report. The four outcome sets partition
	 * the flushed topics; `dirty` is the crosscutting "bytes this authority has
	 * NOT confirmed durable" view: every non-durable outcome, plus a topic that
	 * took an edit while the flush ran, plus (with no `store` hook) anything
	 * holding edits at all. A topic is only claimed durable when a store hook
	 * exists to have made it so.
	 * @param {Array<[string, TopicRecord]>} targets
	 * @param {Map<string, string>} outcomes
	 */
	function buildFlushResult(targets, outcomes) {
		const durable = [];
		const declined = [];
		const failed = [];
		const timedOut = [];
		const dirty = [];
		for (const [topic, rec] of targets) {
			const outcome = outcomes.get(topic);
			if (outcome === 'declined') declined.push(topic);
			else if (outcome === 'failed') failed.push(topic);
			else if (outcome === 'timedout') timedOut.push(topic);
			else if (hasStore) durable.push(topic);
			// A timed-out store reads clean (the record is cleared when the
			// capture is taken, not when it lands), so the outcome - not
			// `rec.dirty` alone - decides whether the bytes are unconfirmed.
			if (outcome !== 'durable' || (rec.dirty && topics.get(topic) === rec)) dirty.push(topic);
		}
		return {
			// The shutdown question in one boolean, so it has to answer for
			// everything unconfirmed - not only for the stores that reported a
			// problem. `dirty` is already that whole set: every non-durable
			// outcome, plus a topic edited while the flush ran, plus (with no
			// store hook, where nothing can be durable) anything holding edits
			// at all. An authority deliberately run without persistence
			// therefore reports ok:false while it holds edits, which is the
			// truth: `if (result.ok) destroy()` must never discard bytes.
			ok: dirty.length === 0,
			durable,
			declined,
			failed,
			timedOut,
			dirty
		};
	}

	/**
	 * Run one bounded flush over a snapshot of records. The deadline stops the
	 * WAIT, not the work: topics still in flight when it expires are reported
	 * as timed out, and every write this flush was the last one waiting on is
	 * abandoned - its signal fires, its captured state goes back to dirty, and
	 * the retry schedule picks it up - so a flush can never leave bytes it
	 * failed to confirm looking stored. A write another flush is still waiting
	 * on keeps running, and keeps being handed the LATER deadline: the shortest
	 * budget in the room must not decide for everybody, through the signal or
	 * through the hint.
	 * @param {Array<[string, TopicRecord]>} targets @param {number} timeout
	 */
	function runFlush(targets, timeout) {
		// This flush's identity among the waiters on a shared store chain, and
		// the budget it contributes to the deadline those writes are handed.
		/** @type {FlushToken} */
		const token = { deadline: timeout === Infinity ? null : now() + timeout };
		/** @type {Map<string, TopicRecord>} */
		const pending = new Map();
		/** @type {Map<string, string>} */
		const outcomes = new Map();
		return new Promise((resolve) => {
			let timer = null;
			let waiting = targets.length;
			const finish = () => {
				if (timer !== null) {
					clearTimer(timer);
					timer = null;
				}
				// Stop counting as a waiter everywhere: a finished flush must
				// not keep another flush's deadline from cancelling a write.
				for (const [, rec] of targets) {
					for (const handle of rec.inflight) handle.waiters.delete(token);
				}
				resolve(buildFlushResult(targets, outcomes));
			};
			for (const [topic, rec] of targets) {
				pending.set(topic, rec);
				flushOne(topic, rec, token).then((outcome) => {
					// The deadline already answered for this topic: its late
					// settlement belongs to the schedule, not to this flush.
					if (!pending.has(topic)) return;
					pending.delete(topic);
					outcomes.set(topic, outcome);
					if (--waiting === 0) finish();
				});
			}
			if (waiting === 0) {
				finish();
				return;
			}
			if (token.deadline === null) return;
			timer = setTimer(() => {
				timer = null;
				const reason = new Error('crdt: persist flush deadline exceeded');
				for (const [topic, rec] of pending) {
					outcomes.set(topic, 'timedout');
					for (const handle of [...rec.inflight]) {
						// Only writes THIS flush was waiting on, and only once
						// it is the last one waiting: a concurrent flush with a
						// longer budget still needs its write to land.
						if (!handle.waiters.delete(token)) continue;
						if (handle.waiters.size > 0) continue;
						abandon(topic, rec, handle, reason, false);
					}
				}
				pending.clear();
				finish();
			}, timeout);
		});
	}

	/**
	 * Retain the integrated history size and fixed charge while pending
	 * buffers stay untouched. Reuse an existing snapshot measurement after
	 * load or a partial fill so the next unrelated edit needs no encode.
	 * @param {TopicRecord} rec
	 * @param {number} [integrated]
	 */
	function measurePendingBase(rec, integrated) {
		const store = rec.doc.store;
		rec.pendingBaseBytesBound = null;
		rec.pendingBaseExact = false;
		try {
			const charge = pendingChargeOf(store.pendingStructs?.update ?? null, store.pendingDs, store);
			if (charge < 0) return;
			rec.pendingBaseBytesBound = integrated ?? encodeIntegrated(rec.doc).byteLength;
			rec.pendingBaseExact = true;
			rec.pendingChargeBytes = charge;
		} catch {
			// A buffer that cannot be priced stays on exact staging.
		}
	}

	/**
	 * Preview an update that cannot integrate a struct or delete any live
	 * range. Only the clocks referenced by the update matter for deciding
	 * which dependency Yjs waits for. Represent each known prefix by a
	 * single GC span in a private store. No live items are shared or copied.
	 * @param {TopicRecord} rec
	 * @param {Uint8Array} u8
	 * @param {Map<number, NormalizedStruct[]>} incoming
	 * @param {Y.ID | null} [gap]
	 */
	function previewPending(rec, u8, incoming, gap) {
		const store = rec.doc.store;
		const previous = store.pendingStructs;
		const holdsPending = previous !== null || store.pendingDs !== null;
		if (holdsPending && rec.pendingBaseBytesBound === null) measurePendingBase(rec);
		const baseBytes = holdsPending ? rec.pendingBaseBytesBound : rec.docBytesBound;
		if (baseBytes === null) return null;
		// A single item ahead of its own client clock is parked before any
		// other lookup, so it needs no private document.
		if (gap) {
			try {
				const addition = Y.convertUpdateFormatV1ToV2(u8);
				const update = previous === null ? addition : Y.mergeUpdatesV2([previous.update, addition]);
				const charge = pendingChargeOf(update, null, store);
				if (charge < 0) return null;
				const missing = new Map(previous?.missing);
				missing.set(gap.client, Math.min(missing.get(gap.client) ?? gap.clock, gap.clock - 1));
				return { pending: { missing, update }, deletes: null, bound: baseBytes + charge, baseBytes, charge };
			} catch {
				return null;
			}
		}
		const preview = new Y.Doc({ gc });
		const trial = preview.store;
		/** @param {number} client */
		function copyClock(client) {
			if (trial.clients.has(client)) return;
			const clock = Y.getState(store, client);
			if (clock > 0) trial.clients.set(client, [new Y.GC(new Y.ID(client, 0), clock)]);
		}
		try {
			for (const [client, structs] of incoming) {
				copyClock(client);
				for (const s of structs) {
					if (s.origin) copyClock(s.origin.client);
					if (s.rightOrigin) copyClock(s.rightOrigin.client);
					if (s.parent !== null && typeof s.parent !== 'string') copyClock(s.parent.client);
				}
			}
			// Yjs replaces the buffers but mutates the missing-clock map.
			if (previous) trial.pendingStructs = { missing: new Map(previous.missing), update: previous.update };
			trial.pendingDs = store.pendingDs;
			if (applyAndDetectChange(preview, u8)) return null;
			const pending = trial.pendingStructs;
			const deletes = trial.pendingDs;
			const charge = pendingChargeOf(pending?.update ?? null, deletes, store);
			if (charge < 0) return null;
			return { pending, deletes, bound: baseBytes + charge, baseBytes, charge };
		} catch {
			return null;
		} finally {
			preview.destroy();
		}
	}

	/**
	 * @param {string} topic
	 * @param {TopicRecord} rec
	 * @param {Uint8Array | null} [encoded]
	 */
	function recordAdmission(topic, rec, encoded = null, newRoots = null) {
		if (newRoots) {
			for (const name of newRoots) rec.knownRootTypes.add(name);
		}
		rec.cachedEncoded = null;
		rec.dirty = true;
		rec.updatesSinceStore++;
		if (rec.updatesSinceStore >= snapshotEvery) {
			storeNow(topic, rec, null, encoded);
		} else {
			scheduleStore(topic, rec);
		}
	}

	/**
	 * Admit and merge one inbound update into a topic's replica with exact
	 * pre-commit byte budgeting (retained canonical state plus any unintegrated
	 * pendingStructs/pendingDs) and zero partial mutation on refusal.
	 * @param {string} topic
	 * @param {Uint8Array | number[]} bytes
	 * @param {{ source?: 'client' | 'cluster' }} [options]
	 * @returns {
	 *   { ok: true, applied: true, bytes: Uint8Array, code: null, documentBytes: number } |
	 *   { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: number } |
	 *   { ok: false, applied: false, bytes: null, code: 'UPDATE_TOO_LARGE' | 'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX' | 'MALFORMED_UPDATE' | 'UNLOADED' | 'DESTROYED', limit?: number, actual?: number, documentBytes?: number }
	 * }
	 */
	function admitUpdate(topic, bytes, options) {
		const source = readApplySource(options);
		if (destroyed) return { ok: false, applied: false, bytes: null, code: 'DESTROYED' };
		const rec = topics.get(topic);
		if (!rec || !rec.loaded) return { ok: false, applied: false, bytes: null, code: 'UNLOADED' };
		const reportedBytes = rec.docBytesExact ? rec.docBytes : rec.docBytesBound;
		const updateLimit = source === 'cluster' ? maxClusterUpdateBytes : maxUpdateBytes;
		const norm = normalizeBoundedBytes(bytes, updateLimit);
		if (!norm.ok) {
			if (norm.reason === 'too_large') {
				return {
					ok: false, applied: false, bytes: null, code: 'UPDATE_TOO_LARGE',
					limit: updateLimit, actual: norm.length, documentBytes: reportedBytes
				};
			}
			return { ok: false, applied: false, bytes: null, code: 'MALFORMED_UPDATE', documentBytes: reportedBytes };
		}
		let u8 = norm.bytes;
		if (u8.length === 0) {
			return { ok: false, applied: false, bytes: null, code: 'MALFORMED_UPDATE', documentBytes: reportedBytes };
		}
		if (isKnownDuplicate(rec, source, u8)) {
			return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: reportedBytes };
		}
		// Validate, decode, and classify the full update before touching any doc:
		// rejects count bombs, malformed framing, hostile ContentDoc opts, and
		// mid-apply integration traps, and detects guaranteed no-ops in
		// O(u8.length) without cloning or encoding rec.doc.
		const limits = source === 'client' ? clientLimits : clusterLimits;
		let analysis = analyzeUpdate(u8, rec.doc, limits, rec.knownRootTypes);
		if (analysis.sameAnchor) {
			// From here on the rewritten frame is the update: it is analyzed,
			// applied, stored and fanned out, and it keys the duplicate caches.
			const rewritten = rewriteSameAnchorItems(u8, rec.doc);
			if (rewritten === null) {
				return { ok: false, applied: false, bytes: null, code: 'MALFORMED_UPDATE', documentBytes: reportedBytes };
			}
			u8 = rewritten;
			if (isKnownDuplicate(rec, source, u8)) {
				return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: reportedBytes };
			}
			analysis = analyzeUpdate(u8, rec.doc, limits, rec.knownRootTypes, true);
		}
		if (!analysis.valid) {
			if (analysis.refusalCode) {
				return {
					ok: false,
					applied: false,
					bytes: null,
					code: analysis.refusalCode,
					limit: analysis.limit,
					actual: analysis.actual,
					documentBytes: reportedBytes
				};
			}
			return { ok: false, applied: false, bytes: null, code: 'MALFORMED_UPDATE', documentBytes: reportedBytes };
		}
		if (analysis.noop) {
			rememberDuplicate(rec, source, u8);
			return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: reportedBytes };
		}
		// Fast path: when the update neither creates pending structs/deletes
		// nor retries or applies retained ones, cascading deletes have a
		// conservative bound, and the post-merge upper bound stays within
		// maxDocumentBytes, apply directly to rec.doc in O(u8.length) with
		// zero full-doc clone or encode.
		const store = rec.doc.store;
		const keptStructs = store.pendingStructs;
		const keptStructsUpdate = keptStructs?.update ?? null;
		const keptDeletes = store.pendingDs;
		const holdsPending = keptStructs !== null || keptDeletes !== null;
		const directEligible =
			!analysis.createsPending &&
			!analysis.hasComplexDelete &&
			!(holdsPending && analysis.touchesPending);
		if (directEligible) {
			// A delete-only cascade never splits a descendant or introduces
			// content. Charge each visited whole item for a potential new
			// V1 delete range (client, clock, length and counts, up to 8 bytes
			// per integer), a GC replacement and length-prefix growth from merges.
			// Explicit range splits remain covered by the per-delete-range charge.
			const expansion =
				u8.byteLength * 8 + analysis.numStructs * 128 + analysis.numDeleteRanges * 160 +
				(analysis.cascadeItems ?? 0) * CASCADE_GROWTH_BYTES_PER_ITEM + 256;
			// Retained pending buffers stay untouched by such an update, so
			// only the integrated history grows, by at most `expansion` as on
			// a pending-free replica. The retained total then stays within
			// that history's own bound plus the buffers' fixed charge
			// (pendingChargeOf), which needs no full encode per update.
			let base;
			let charge = 0;
			if (holdsPending) {
				if (rec.pendingBaseBytesBound === null || (
					!rec.pendingBaseExact &&
					rec.pendingBaseBytesBound + expansion + rec.pendingChargeBytes > maxDocumentBytes
				)) {
					measurePendingBase(rec);
				}
				base = rec.pendingBaseBytesBound;
				charge = rec.pendingChargeBytes;
			} else {
				if (rec.docBytesBound + expansion > maxDocumentBytes && !rec.docBytesExact) {
					// Re-tighten to exact bytes once (caching the encoded snapshot so
					// if staging is still required below, rec.doc is not re-encoded).
					refreshExactBytes(rec, true);
				}
				base = rec.docBytesBound;
			}
			if (base !== null && base + expansion + charge <= maxDocumentBytes) {
				let changed;
				let strayDeletes = null;
				// Yjs re-reads and re-encodes `pendingDs` after every update.
				// With no range reachable that pass changes nothing, so the
				// buffer sits out and keeps exactly the bytes it was charged.
				store.pendingDs = null;
				try {
					changed = applyAndDetectChange(rec.doc, u8);
				} catch {
					return { ok: false, applied: false, bytes: null, code: 'MALFORMED_UPDATE', documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound };
				} finally {
					strayDeletes = store.pendingDs;
					store.pendingDs = strayDeletes === null || keptDeletes === null
						? strayDeletes ?? keptDeletes
						: Y.mergeUpdatesV2([strayDeletes, keptDeletes]);
				}
				const drifted = strayDeletes !== null || store.pendingStructs !== keptStructs ||
					(store.pendingStructs?.update ?? null) !== keptStructsUpdate;
				if (!changed && !drifted) {
					rememberDuplicate(rec, source, u8);
					return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound };
				}
				if (drifted) {
					// Reachable only if the analysis misjudged pending state:
					// drop the stale charge and return to measured bytes.
					rec.pendingBaseBytesBound = null;
					refreshExactBytes(rec);
				} else if (holdsPending) {
					rec.pendingBaseBytesBound += expansion;
					rec.pendingBaseExact = false;
					rec.docBytesBound = rec.pendingBaseBytesBound + charge;
					rec.docBytesExact = false;
				} else {
					rec.docBytesBound += expansion;
					rec.docBytesExact = false;
				}
				recordAdmission(topic, rec, null, analysis.newRoots);
				return { ok: true, applied: true, bytes: u8, code: null, documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound };
			}
			// O(frame) sound lower-bound refusal for non-delete inserts once exact
			// document size is known: avoids O(doc) staging on repeated over-cap frames.
			if (
				!holdsPending &&
				analysis.numDeleteRanges === 0 &&
				analysis.minGrowthBytes > 0 &&
				rec.docBytesExact &&
				rec.docBytes + analysis.minGrowthBytes > maxDocumentBytes
			) {
				return {
					ok: false, applied: false, bytes: null, code: 'DOCUMENT_TOO_LARGE',
					limit: maxDocumentBytes, actual: rec.docBytes + analysis.minGrowthBytes, documentBytes: rec.docBytes
				};
			}
		}
		if (analysis.pendingOnly) {
			const preview = previewPending(rec, u8, analysis.pendingOnly, analysis.clockGap);
			if (preview !== null) {
				if (sameBytes(keptStructsUpdate, preview.pending?.update ?? null) && sameBytes(keptDeletes, preview.deletes)) {
					rememberDuplicate(rec, source, u8);
					return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: reportedBytes };
				}
				let effectiveBase = preview.baseBytes;
				if (preview.bound > maxDocumentBytes) {
					if (holdsPending) {
						if (!rec.pendingBaseExact) measurePendingBase(rec);
						effectiveBase = rec.pendingBaseBytesBound;
					} else {
						if (!rec.docBytesExact) refreshExactBytes(rec, true);
						effectiveBase = rec.docBytes;
					}
				}
				if (effectiveBase !== null && effectiveBase + preview.charge <= maxDocumentBytes) {
					// A pending-free replica's whole retained size is its
					// integrated history, exact when its total was exact.
					if (!holdsPending) rec.pendingBaseExact = rec.docBytesExact;
					store.pendingStructs = preview.pending;
					store.pendingDs = preview.deletes;
					rec.pendingBaseBytesBound = effectiveBase;
					rec.pendingChargeBytes = preview.charge;
					rec.docBytesBound = effectiveBase + preview.charge;
					rec.docBytesExact = false;
					recordAdmission(topic, rec, null, analysis.newRoots);
					return { ok: true, applied: true, bytes: u8, code: null, documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound };
				}
				if (effectiveBase !== null) {
					const minPendingTotal = effectiveBase +
						(preview.pending?.update.byteLength ?? 0) +
						(preview.deletes?.byteLength ?? 0);
					if (minPendingTotal > maxDocumentBytes) {
						return {
							ok: false, applied: false, bytes: null, code: 'DOCUMENT_TOO_LARGE',
							limit: maxDocumentBytes, actual: minPendingTotal,
							documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound
						};
					}
				}
			}
		}
		// Exact staging path: near the ceiling, with pending structs/deletes, or
		// on cascading/complex deletes. Verify exact post-merge encoded + pending
		// bytes on an isolated replica BEFORE committing, reusing any cached
		// canonical snapshot across consecutive refusals until rec.doc mutates.
		const staged = new Y.Doc({ gc });
		staged.clientID = rec.doc.clientID;
		let committed = false;
		try {
			if (holdsPending) {
				// Replicate the exact live integrated history and pending V2
				// buffers onto `staged` so applying `u8` follows the identical
				// incremental trajectory as live subscribers while keeping
				// `rec.doc` untouched on refusal or error.
				if (rec.doc.store.clients.size > 0) {
					applyAndDetectChange(staged, encodeIntegrated(rec.doc));
				}
				if (rec.doc.store.pendingStructs) {
					staged.store.pendingStructs = {
						missing: new Map(rec.doc.store.pendingStructs.missing),
						update: new Uint8Array(rec.doc.store.pendingStructs.update)
					};
				}
				if (rec.doc.store.pendingDs) {
					staged.store.pendingDs = new Uint8Array(rec.doc.store.pendingDs);
				}
			} else if (rec.doc.store.clients.size > 0) {
				let snap = rec.cachedEncoded;
				if (snap === null) {
					snap = refreshExactBytes(rec, true).encoded;
				}
				applyAndDetectChange(staged, snap);
			}
			// Out-of-order structs and deletes are durable state too, even
			// before their missing predecessors let a transaction integrate them.
			const pendingStructs = staged.store.pendingStructs?.update;
			const pendingDeletes = staged.store.pendingDs;
			let changed;
			try {
				changed = applyAndDetectChange(staged, u8);
			} catch {
				return { ok: false, applied: false, bytes: null, code: 'MALFORMED_UPDATE', documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound };
			}
			if (!changed && sameBytes(pendingStructs, staged.store.pendingStructs?.update)
				&& sameBytes(pendingDeletes, staged.store.pendingDs)) {
				rememberDuplicate(rec, source, u8);
				return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound };
			}
			const next = measureDocument(staged);
			if (next.totalBytes > maxDocumentBytes) {
				return {
					ok: false, applied: false, bytes: null, code: 'DOCUMENT_TOO_LARGE',
					limit: maxDocumentBytes, actual: next.totalBytes, documentBytes: rec.docBytesExact ? rec.docBytes : rec.docBytesBound
				};
			}
			const previousDoc = rec.doc;
			rec.doc = staged;
			committed = true;
			try { previousDoc.destroy(); } catch { /* ignore */ }
			rec.encodedBytes = next.encodedBytes;
			rec.docBytes = next.totalBytes;
			rec.docBytesBound = next.totalBytes;
			rec.docBytesExact = true;
			if (next.pendingBytes) measurePendingBase(rec, next.integratedBytes);
			else rec.pendingBaseBytesBound = null;
			recordAdmission(topic, rec, next.encoded, analysis.newRoots);
			return { ok: true, applied: true, bytes: u8, code: null, documentBytes: next.totalBytes };
		} finally {
			if (!committed) {
				try { staged.destroy(); } catch { /* ignore */ }
			}
		}
	}

	return {
		/**
		 * Load (once) and reference the topic's replica. Every successful
		 * acquire must be paired with one `release`.
		 * @param {string} topic
		 * @returns {Promise<void>}
		 */
		acquire(topic) {
			return ensure(topic).then((rec) => {
				rec.refs++;
			});
		},

		/**
		 * Drop one reference. The last release runs the final on-empty store
		 * (when `persistOnEmpty`, the default) and unloads the replica once
		 * that store has settled - unless a new joiner re-acquired the topic
		 * meanwhile, in which case the replica stays live (a connect/disconnect
		 * flap coalesces instead of multiplying store calls).
		 * @param {string} topic
		 */
		release(topic) {
			const rec = topics.get(topic);
			if (!rec || !rec.loaded) return;
			if (rec.refs > 0) rec.refs--;
			if (rec.refs > 0) return;
			rec.unloading = true;
			if (persistOnEmpty && rec.dirty && hasStore) {
				// The unload completes in the store's success path, so a dirty
				// replica is never destroyed before its bytes are durable.
				storeNow(topic, rec);
				return;
			}
			rec.storing.then(() => {
				if (destroyed || topics.get(topic) !== rec) return;
				// Dirty blocks the unload only when an on-empty store could
				// still make the bytes durable: with no store hook there is
				// nothing to write, and with persistOnEmpty off the caller
				// opted out of the final write by contract.
				if (rec.refs === 0 && rec.unloading && (!rec.dirty || !hasStore || !persistOnEmpty)) unload(topic, rec);
			});
		},

		/**
		 * Admit one inbound update with a typed result distinguishing applied
		 * updates, idempotent duplicates, oversized updates (`UPDATE_TOO_LARGE`),
		 * document budget refusals (`DOCUMENT_TOO_LARGE`), malformed payloads
		 * (`MALFORMED_UPDATE`), and unloaded/destroyed topics.
		 */
		admitUpdate,

		/**
		 * Merge one inbound update into the authoritative replica and return
		 * the normalized bytes for the caller to fan out verbatim (the same
		 * bytes every capable subscriber decodes; design rule: never re-encode
		 * from the replica's own update event, so an applied-remote update is
		 * never re-broadcast to its sender by accident). Returns `null` when
		 * the topic is not loaded, the bytes are malformed or exceed the
		 * configured update/document byte ceiling, or the replica already holds
		 * the update. An unchanged or refused merge schedules no store and
		 * never mutates the live replica.
		 *
		 * Apply + persist-schedule is one synchronous unit: a second update
		 * arriving in the next task sees this one's applied state.
		 * @param {string} topic
		 * @param {Uint8Array | number[]} bytes
		 * @param {{ source?: 'client' | 'cluster' }} [options]
		 * @returns {Uint8Array | null}
		 */
		applyUpdate(topic, bytes, options) {
			const res = admitUpdate(topic, bytes, options);
			return res.applied ? res.bytes : null;
		},

		/**
		 * The missing-structs diff for a joiner: exactly what a client holding
		 * `stateVector` lacks, independent of how long it was away. A missing,
		 * empty, oversized, or malformed state vector yields the full document
		 * state - always correct, because re-applying known structs is a no-op.
		 * When a differential sync expands past the canonical full state or
		 * `maxDocumentBytes`, the smaller bounded full state is returned instead.
		 * @param {string} topic
		 * @param {Uint8Array | number[] | null} [stateVector]
		 * @returns {Uint8Array | null} diff bytes, or null when the topic is not loaded
		 */
		diff(topic, stateVector) {
			const rec = topics.get(topic);
			if (!rec || !rec.loaded) return null;
			if (stateVector !== null && stateVector !== undefined) {
				const svLimit = Math.max(maxUpdateBytes, maxDocumentBytes);
				const norm = normalizeBoundedBytes(stateVector, svLimit);
				if (norm.ok && norm.bytes.length > 0 && scanStateVector(norm.bytes)) {
					try {
						const delta = Y.encodeStateAsUpdate(rec.doc, norm.bytes);
						if (delta.byteLength <= EMPTY_DOC_ENCODED_BYTES) return delta;
						if (rec.docBytesExact) {
							if (delta.byteLength <= rec.encodedBytes && delta.byteLength <= maxDocumentBytes) {
								return delta;
							}
						} else {
							const full = refreshExactBytes(rec).encoded;
							if (delta.byteLength <= full.byteLength && delta.byteLength <= maxDocumentBytes) {
								return delta;
							}
							if (full.byteLength > maxDocumentBytes) return null;
							return full;
						}
					} catch {
						// fall through: a malformed vector gets the full state
					}
				}
			}
			const full = refreshExactBytes(rec).encoded;
			if (full.byteLength > maxDocumentBytes) return null;
			return full;
		},

		/**
		 * Current retained + pending byte size of a loaded topic's replica
		 * (`encodeStateAsUpdate` length plus any retained `pendingStructs` and
		 * `pendingDs` bytes), or `null` when unloaded.
		 * @param {string} topic
		 * @returns {number | null}
		 */
		documentBytes(topic) {
			const rec = topics.get(topic);
			if (!rec || !rec.loaded) return null;
			if (!rec.docBytesExact) refreshExactBytes(rec);
			return rec.docBytes;
		},

		/**
		 * The server replica's state vector, sent to a syncing client so it
		 * can upload exactly what the SERVER lacks (the offline-edit flush).
		 * @param {string} topic
		 * @returns {Uint8Array | null} vector bytes, or null when the topic is not loaded
		 */
		stateVector(topic) {
			const rec = topics.get(topic);
			if (!rec || !rec.loaded) return null;
			return Y.encodeStateVector(rec.doc);
		},

		/**
		 * Force the persistence of one topic now (bypassing the debounce), or
		 * of every topic when none is given. For graceful shutdown and tests.
		 *
		 * Resolves - never rejects - to the per-topic outcome, because the
		 * whole point of an explicit flush is that the caller learns whether
		 * the bytes are safe: a store that rejected lands in `failed`, one that
		 * declined in `declined`, one that never settled within the budget in
		 * `timedOut`, and anything still holding unconfirmed bytes in `dirty`.
		 * `ok` is the single shutdown question, "did everything land here": it
		 * is false whenever `dirty` is non-empty, including for an authority
		 * with no `store` hook, which can never make bytes durable.
		 *
		 * The wait is bounded by `timeout` ms (the authority's `flushTimeout`
		 * by default, `Infinity` to wait indefinitely). On expiry each store
		 * this flush was the LAST one waiting on is abandoned: its signal
		 * fires, its captured state goes back to dirty and onto the retry
		 * schedule, and its late answer is ignored - so the topic is reported
		 * as timed out instead of the flush hanging forever, and no unconfirmed
		 * write is left looking stored. A store a concurrent longer-budget
		 * flush is still waiting on keeps running untouched, and the deadline
		 * that store was handed is the longer flush's - the short budget
		 * decides for nobody but itself, neither through the signal nor
		 * through the hint. The seam: a flush that joins a write already
		 * dispatched cannot widen the deadline the host has already read, so
		 * a host that bounds its own I/O by that reading stops at the earlier
		 * one even though the write is still wanted.
		 * @param {string | { timeout?: number }} [topic]
		 * @param {{ timeout?: number }} [options]
		 * @returns {Promise<{ ok: boolean, durable: string[], declined: string[], failed: string[], timedOut: string[], dirty: string[] }>}
		 */
		persistNow(topic, options) {
			let name = topic;
			let opts = options;
			if (isOptionsBag(name)) {
				// The every-topic flush with options: persistNow({ timeout }).
				opts = name;
				name = undefined;
			}
			if (name !== undefined && typeof name !== 'string') {
				throw new Error('crdt: persistNow topic must be a string');
			}
			if (opts !== undefined && !isOptionsBag(opts)) {
				throw new Error('crdt: persistNow options must be an object');
			}
			const timeout = checkTimeout(opts ? opts.timeout : undefined, 'persistNow timeout') ?? flushTimeout;
			/** @type {Array<[string, TopicRecord]>} */
			const targets = [];
			if (name !== undefined) {
				const rec = topics.get(name);
				if (rec) targets.push([name, rec]);
			} else {
				// Snapshot first: a store settling during the flush can unload
				// its topic, and a mutating map must not break the iteration.
				for (const entry of topics) targets.push(entry);
			}
			return runFlush(targets, timeout);
		},

		/** Whether the topic currently holds a loaded replica. */
		has(topic) {
			const rec = topics.get(topic);
			return !!(rec && rec.loaded);
		},

		/** Live references on the topic (0 when absent). */
		refs(topic) {
			const rec = topics.get(topic);
			return rec ? rec.refs : 0;
		},

		/** Number of loaded topics (diagnostics). */
		size() {
			let n = 0;
			for (const rec of topics.values()) if (rec.loaded) n++;
			return n;
		},

		/**
		 * Erase one topic's replica REGARDLESS of live references: cancel its
		 * persistence schedule and destroy the doc WITHOUT running any store -
		 * an erasure must never write back the state it is erasing. Returns
		 * `true` when a replica (loaded or still loading) was dropped. Live
		 * holders observe the topic as unloaded from the next call on
		 * (`applyUpdate`/`diff` return null, exactly like a never-acquired
		 * topic) and their later `release` calls no-op. A subsequent `acquire`
		 * cold-loads from persistence - deleting the persisted copy is the
		 * `persist`-store owner's half of a whole-document erasure.
		 * @param {string} topic
		 * @returns {boolean}
		 */
		drop(topic) {
			const rec = topics.get(topic);
			if (!rec) return false;
			unload(topic, rec);
			return true;
		},

		/**
		 * Tear the authority down: cancel every schedule, abort the host I/O
		 * still in flight, and destroy every replica. Pending edits are NOT
		 * stored (call `persistNow()` first for a graceful path, and check its
		 * result before destroying); destroy is the hard-stop for tests and
		 * shutdown.
		 */
		destroy() {
			if (destroyed) return;
			destroyed = true;
			const reason = new Error('crdt: authority destroyed');
			for (const [topic, rec] of topics) {
				clearSchedule(rec);
				rec.cachedEncoded = null;
				abortInFlight(topic, rec, reason);
				try { rec.doc.destroy(); } catch { /* ignore */ }
			}
			topics.clear();
			forgetLargeRepeats(null);
		}
	};
}
