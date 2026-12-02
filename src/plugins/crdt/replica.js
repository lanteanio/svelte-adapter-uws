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

import * as Y from 'yjs';
import { now, monotonicNow, randomU32, setTimer, clearTimer } from '../../runtime/runtime.js';

import { readPluginOptions, assertBooleanOption, assertTimerCeiling } from '../_shared/options.js';

const OPTION_KEYS = new Set([
	'persist', 'debounceWait', 'debounceMaxWait', 'snapshotEvery', 'flushTimeout', 'persistOnEmpty', 'gc', 'onError'
]);
const PERSIST_OPTION_KEYS = new Set(['load', 'store']);

/**
 * Transaction origin tag for updates applied from the wire, so a hook on the
 * document's own `update` event (none in this module, but a power user can
 * reach the doc in a test) can tell a remote merge from a local mutation.
 * A module-private object reference cannot collide with any app origin.
 */
const REMOTE_ORIGIN = Object.freeze({ crdt: 'remote' });
const MAX_CACHED_NOOP_BYTES = 256;
const UTF8_DECODER = new TextDecoder();
const ALLOWED_CONTENT_DOC_OPTS = new Set(['gc', 'autoLoad', 'shouldLoad', 'meta']);
const MAX_ANY_DEPTH = 512;

/**
 * Normalize opaque CRDT bytes: accept a Uint8Array (native) or the JSON
 * `number[]` form, reject anything else. Mirrors the codec's tolerance so the
 * authority and the wire never disagree on what counts as bytes.
 * @param {any} bytes
 * @returns {Uint8Array | null}
 */
function toBytes(bytes) {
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
				if (count < 0 || count > (remaining >> 1) || stack.length + count * 2 > remaining || depth >= MAX_ANY_DEPTH) {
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
	if (count < 0 || count > ((u8.length - state.pos) >> 1)) return false;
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
 * Strictly validate Yjs v1 wire framing before calling Y.decodeUpdate:
 * - bounded safe varints (rejects NaN / overflow / truncation)
 * - unique client IDs across struct sections and numberOfStructs > 0
 * - exact Skip tag (info === 10), valid content tags (1..9), safe ContentDoc opts
 * - unique DeleteSet clients with strictly ascending non-overlapping ranges
 * - zero trailing bytes past the DeleteSet
 * @param {Uint8Array} u8
 * @returns {boolean}
 */
function scanUpdateV1(u8) {
	const state = { pos: 0 };
	const numClients = readStrictVarUint(u8, state);
	if (numClients < 0 || numClients > u8.length - state.pos) return false;
	/** @type {Set<number>} */
	const seenStructClients = new Set();
	for (let c = 0; c < numClients; c++) {
		const numberOfStructs = readStrictVarUint(u8, state);
		if (numberOfStructs <= 0 || numberOfStructs > u8.length - state.pos) return false;
		const client = readStrictVarUint(u8, state);
		if (client < 0 || seenStructClients.has(client)) return false;
		seenStructClients.add(client);
		let clock = readStrictVarUint(u8, state);
		if (clock < 0) return false;
		for (let i = 0; i < numberOfStructs; i++) {
			if (state.pos >= u8.length) return false;
			const info = u8[state.pos++];
			const tag = info & 31;
			if (tag === 0) {
				const len = readStrictVarUint(u8, state);
				if (len <= 0 || !Number.isSafeInteger(clock + len)) return false;
				clock += len;
			} else if (tag === 10) {
				if (info !== 10) return false;
				const len = readStrictVarUint(u8, state);
				if (len <= 0 || !Number.isSafeInteger(clock + len)) return false;
				clock += len;
			} else if (tag >= 1 && tag <= 9) {
				const hasOrigin = (info & 128) !== 0;
				const hasRightOrigin = (info & 64) !== 0;
				if (hasOrigin) {
					if (readStrictVarUint(u8, state) < 0 || readStrictVarUint(u8, state) < 0) return false;
				}
				if (hasRightOrigin) {
					if (readStrictVarUint(u8, state) < 0 || readStrictVarUint(u8, state) < 0) return false;
				}
				if (!hasOrigin && !hasRightOrigin) {
					const parentInfo = readStrictVarUint(u8, state);
					if (parentInfo !== 0 && parentInfo !== 1) return false;
					if (parentInfo === 1) {
						if (!skipVarBytes(u8, state)) return false;
					} else if (readStrictVarUint(u8, state) < 0 || readStrictVarUint(u8, state) < 0) {
						return false;
					}
					if ((info & 32) !== 0 && !skipVarBytes(u8, state)) return false;
				}
				switch (tag) {
					case 1: { // ContentDeleted
						const len = readStrictVarUint(u8, state);
						if (len <= 0 || !Number.isSafeInteger(clock + len)) return false;
						clock += len;
						break;
					}
					case 2: { // ContentJSON
						const len = readStrictVarUint(u8, state);
						if (len <= 0 || len > u8.length - state.pos || !Number.isSafeInteger(clock + len)) return false;
						for (let k = 0; k < len; k++) {
							if (!skipVarBytes(u8, state)) return false;
						}
						clock += len;
						break;
					}
					case 3: // ContentBinary
					case 5: // ContentEmbed
						if (!skipVarBytes(u8, state) || !Number.isSafeInteger(clock + 1)) return false;
						clock += 1;
						break;
					case 4: { // ContentString
						const byteLen = readStrictVarUint(u8, state);
						if (byteLen <= 0 || state.pos + byteLen > u8.length) return false;
						state.pos += byteLen;
						// Exact UTF-16 length overflow is checked after decoding.
						break;
					}
					case 6: // ContentFormat
						if (!skipVarBytes(u8, state) || !skipVarBytes(u8, state) || !Number.isSafeInteger(clock + 1)) return false;
						clock += 1;
						break;
					case 7: { // ContentType
						const typeRef = readStrictVarUint(u8, state);
						if (typeRef < 0 || typeRef > 6) return false;
						if ((typeRef === 3 || typeRef === 5) && !skipVarBytes(u8, state)) return false;
						if (!Number.isSafeInteger(clock + 1)) return false;
						clock += 1;
						break;
					}
					case 8: { // ContentAny
						const len = readStrictVarUint(u8, state);
						if (len <= 0 || len > u8.length - state.pos || !Number.isSafeInteger(clock + len)) return false;
						for (let k = 0; k < len; k++) {
							if (!skipAny(u8, state)) return false;
						}
						clock += len;
						break;
					}
					case 9: // ContentDoc
						if (!skipVarBytes(u8, state) || !scanContentDocOpts(u8, state) || !Number.isSafeInteger(clock + 1)) return false;
						clock += 1;
						break;
				}
			} else {
				return false;
			}
		}
	}
	const numDsClients = readStrictVarUint(u8, state);
	if (numDsClients < 0 || numDsClients > u8.length - state.pos) return false;
	/** @type {Set<number>} */
	const seenDsClients = new Set();
	for (let c = 0; c < numDsClients; c++) {
		const client = readStrictVarUint(u8, state);
		if (client < 0 || seenDsClients.has(client)) return false;
		seenDsClients.add(client);
		const numDels = readStrictVarUint(u8, state);
		if (numDels < 0 || numDels > ((u8.length - state.pos) >> 1)) return false;
		let prevEnd = 0;
		for (let i = 0; i < numDels; i++) {
			const dClock = readStrictVarUint(u8, state);
			const dLen = readStrictVarUint(u8, state);
			if (dClock < prevEnd || dLen <= 0 || !Number.isSafeInteger(dClock + dLen)) return false;
			prevEnd = dClock + dLen;
		}
	}
	return state.pos === u8.length;
}

/**
 * Canonical parent identity for an integrated Item on `doc`: distinguishes
 * every root type (`r:<key>`) and every nested type (`i:<client>:<clock>`)
 * together with `parentSub`.
 * @param {Y.Item} item
 * @param {Y.Doc} doc
 * @returns {{ parentKey: string, parentSub: string | null } | null}
 */
function resolveDocItemParent(item, doc) {
	const p = item.parent;
	if (!(p instanceof Y.AbstractType)) return null;
	if (p._item !== null) {
		return {
			parentKey: 'i:' + p._item.id.client + ':' + p._item.id.clock,
			parentSub: item.parentSub
		};
	}
	for (const [key, value] of doc.share) {
		if (value === p) return { parentKey: 'r:' + key, parentSub: item.parentSub };
	}
	return null;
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
 *   isDeletedContent: boolean
 * }} NormalizedStruct
 */

/**
 * Whether every clock in `[start, end)` is covered by the union of two sorted
 * delete-item lists (`dsA` and `dsB`, either optional).
 * @param {Array<{ clock: number, len: number }> | undefined} dsA
 * @param {Array<{ clock: number, len: number }> | undefined} dsB
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isRangeCoveredByDeletes(dsA, dsB, start, end) {
	let cursor = start;
	let ia = 0;
	let ib = 0;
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
				isContentType: false, isDeletedContent: false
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
				isContentType: false, isDeletedContent: false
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
			isDeletedContent: s.content instanceof Y.ContentDeleted
		});
	}
	return byClient;
}

/**
 * Merge two per-client struct lists mirroring Yjs `mergeUpdatesV2`: sort by
 * clock ascending, discard entries covered by an earlier struct, and slice
 * partially overlapping entries with origin pointing to the previous end.
 * @param {NormalizedStruct[]} left
 * @param {NormalizedStruct[]} right
 * @returns {NormalizedStruct[]}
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
		if (end <= prevEnd) continue;
		if (s.clock < prevEnd) {
			if (s.kind === 'gc') {
				out.push({
					kind: 'gc', client: s.client, clock: prevEnd, length: end - prevEnd,
					origin: null, rightOrigin: null, parent: null, parentSub: null,
					isContentType: false, isDeletedContent: false
				});
			} else {
				out.push({
					kind: 'item', client: s.client, clock: prevEnd, length: end - prevEnd,
					origin: { client: s.client, clock: prevEnd - 1 },
					rightOrigin: s.rightOrigin,
					parent: null,
					parentSub: null,
					isContentType: false,
					isDeletedContent: s.isDeletedContent
				});
			}
		} else {
			out.push(s);
		}
		prevEnd = end;
	}
	return out;
}

/**
 * Fully decode and structurally validate an inbound Yjs v1 update BEFORE
 * applying it to the authoritative `Y.Doc`, including a read-only dry-run of
 * struct integration and any triggered `pendingStructs` retry. Yjs transactions
 * do not roll back already-integrated structs when a trailing parse error or
 * mid-apply integration / GC failure throws, so unvalidated bytes can mutate
 * or brick the live replica while returning null and skipping persistence.
 *
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @returns {boolean}
 */
function isValidUpdate(u8, doc) {
	if (!scanUpdateV1(u8)) return false;
	let decoded;
	try {
		decoded = Y.decodeUpdate(u8);
	} catch {
		return false;
	}
	const incomingByClient = normalizeStructsByClient(decoded.structs, false);
	if (incomingByClient === null) return false;
	for (const [client, items] of decoded.ds.clients) {
		if (!isNonNegSafeInt(client)) return false;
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
				return false;
			}
			prevEnd = item.clock + item.len;
		}
	}

	/** @type {Map<number, number>} */
	const virtualState = new Map();
	/**
	 * @type {Map<number, Array<{
	 *   clock: number,
	 *   end: number,
	 *   isItem: boolean,
	 *   isContentType: boolean,
	 *   parentInfo: { parentKey: string, parentSub: string | null } | null
	 * }>>}
	 */
	const virtualAdded = new Map();

	/** @param {number} client */
	function vGetState(client) {
		const v = virtualState.get(client);
		return v !== undefined ? v : Y.getState(doc.store, client);
	}

	/**
	 * Look up the struct covering `(client, clock)` across `doc.store` and the
	 * dry-run virtual overlay without mutating `doc`.
	 * @param {number} client
	 * @param {number} clock
	 */
	function vLookupStruct(client, clock) {
		const baseEnd = Y.getState(doc.store, client);
		if (clock < baseEnd) {
			const existing = doc.store.clients.get(client);
			if (!existing || existing.length === 0 || clock < existing[0].id.clock) return null;
			const st = existing[Y.findIndexSS(existing, clock)];
			if (!st) return null;
			if (st instanceof Y.Item) {
				return {
					isItem: true,
					isContentType: st.content instanceof Y.ContentType,
					parentInfo: resolveDocItemParent(st, doc)
				};
			}
			return { isItem: false, isContentType: false, parentInfo: null };
		}
		const added = virtualAdded.get(client);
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
	 * Resolve an inbound Item's effective parent exactly as `Item.getMissing`
	 * does: returns `null` when Yjs converts the Item into a GC struct (e.g.
	 * its parent container was deleted and GC'd into ContentDeleted, or its
	 * origin/rightOrigin is a GC), or `{ parentKey, parentSub }` when live.
	 * @param {NormalizedStruct} s
	 */
	function vResolveItem(s) {
		let left = null;
		if (s.origin) {
			left = vLookupStruct(s.origin.client, s.origin.clock);
			if (!left) return { ok: false, resolvedParent: null };
		}
		let right = null;
		if (s.rightOrigin) {
			right = vLookupStruct(s.rightOrigin.client, s.rightOrigin.clock);
			if (!right) return { ok: false, resolvedParent: null };
		}
		if ((left && !left.isItem) || (right && !right.isItem)) {
			return { ok: true, resolvedParent: null };
		}
		if (s.parent === null) {
			if (left && left.isItem) return { ok: true, resolvedParent: left.parentInfo };
			if (right && right.isItem) return { ok: true, resolvedParent: right.parentInfo };
			return { ok: true, resolvedParent: null };
		}
		if (typeof s.parent === 'string') {
			return { ok: true, resolvedParent: { parentKey: 'r:' + s.parent, parentSub: s.parentSub } };
		}
		const parentSt = vLookupStruct(s.parent.client, s.parent.clock);
		if (!parentSt) return { ok: false, resolvedParent: null };
		if (!parentSt.isItem || !parentSt.isContentType) {
			return { ok: true, resolvedParent: null };
		}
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
	function simulateIntegrate(byClient) {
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
				const localClock = vGetState(client);
				const offset = localClock - stackHead.clock;
				if (offset < 0) {
					stack.push(stackHead);
					parkStack();
				} else {
					let missing = null;
					if (stackHead.kind === 'item') {
						if (stackHead.origin && stackHead.origin.client !== client && stackHead.origin.clock >= vGetState(stackHead.origin.client)) {
							missing = stackHead.origin.client;
						} else if (stackHead.rightOrigin && stackHead.rightOrigin.client !== client && stackHead.rightOrigin.clock >= vGetState(stackHead.rightOrigin.client)) {
							missing = stackHead.rightOrigin.client;
						} else if (
							stackHead.parent !== null &&
							typeof stackHead.parent !== 'string' &&
							stackHead.parent.client !== client &&
							stackHead.parent.clock >= vGetState(stackHead.parent.client)
						) {
							missing = stackHead.parent.client;
						}
					}
					if (missing !== null) {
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
						let list = virtualAdded.get(client);
						if (!list) { list = []; virtualAdded.set(client, list); }
						if (stackHead.kind === 'gc') {
							list.push({ clock: localClock, end, isItem: false, isContentType: false, parentInfo: null });
							virtualState.set(client, end);
						} else {
							const res = vResolveItem(stackHead);
							if (!res.ok) return { ok: false, restByClient };
							if (offset > 0) {
								const tail = vLookupStruct(client, localClock - 1);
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
							if (
								res.resolvedParent !== null &&
								res.resolvedParent.parentSub !== null &&
								end - localClock > 1 &&
								!stackHead.isDeletedContent &&
								!isClockRangeDeleted(client, localClock, end)
							) {
								return { ok: false, restByClient };
							}
							list.push({
								clock: localClock,
								end,
								isItem: res.resolvedParent !== null,
								isContentType: res.resolvedParent !== null && stackHead.isContentType,
								parentInfo: res.resolvedParent
							});
							virtualState.set(client, end);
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
		return { ok: true, restByClient };
	}

	const pass1 = simulateIntegrate(incomingByClient);
	if (!pass1.ok) return false;

	const pending = doc.store.pendingStructs;
	if (pending) {
		let retry = false;
		for (const [client, clock] of pending.missing) {
			if (clock < vGetState(client)) {
				retry = true;
				break;
			}
		}
		if (retry) {
			let pendingDecoded;
			try {
				pendingDecoded = Y.decodeUpdateV2(pending.update);
			} catch {
				return false;
			}
			const retryByClient = normalizeStructsByClient(pendingDecoded.structs, true);
			if (retryByClient === null) return false;
			for (const [client, restList] of pass1.restByClient) {
				const existing = retryByClient.get(client);
				if (existing) {
					retryByClient.set(client, mergeNormalizedClientLists(existing, restList));
				} else {
					const filtered = restList.filter(s => s.kind !== 'skip');
					if (filtered.length > 0) retryByClient.set(client, filtered);
				}
			}
			if (!simulateIntegrate(retryByClient).ok) return false;
		}
	}

	return true;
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
 * The `comment` right is carried, cached, and surfaced in full, but no
 * comment producer exists in 0.6: comment-tagged updates are not a separate
 * accepted class yet, because the server cannot structurally verify that a
 * client-tagged update touches only comment marks until the rich-text marks
 * layer lands. Guards written against the record today keep working
 * unchanged when that layer activates the right.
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
	let destroyed = false;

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
	 * @returns {Promise<'durable' | 'declined' | 'failed'>}
	 */
	function storeNow(topic, rec, flush = null) {
		clearSchedule(rec);
		rec.dirty = false;
		rec.updatesSinceStore = 0;
		if (!persist || typeof persist.store !== 'function') return rec.storing.then(asOutcome, () => 'failed');
		let blob;
		try {
			blob = Y.encodeStateAsUpdate(rec.doc);
		} catch (err) {
			rec.dirty = true;
			if (!destroyed) reportError(err, topic, 'store');
			if (!destroyed && topics.get(topic) === rec) armRetry(topic, rec);
			return Promise.resolve('failed');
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
		clearSchedule(rec);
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
					const bytes = toBytes(stored);
					if (bytes === null) throw new Error('crdt: persist.load must return bytes (Uint8Array or number[]) or null');
					Y.applyUpdate(rec.doc, bytes, REMOTE_ORIGIN);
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
		 * Merge one inbound update into the authoritative replica and return
		 * the normalized bytes for the caller to fan out verbatim (the same
		 * bytes every capable subscriber decodes; design rule: never re-encode
		 * from the replica's own update event, so an applied-remote update is
		 * never re-broadcast to its sender by accident). Returns `null` when
		 * the topic is not loaded, the bytes are malformed, or the replica
		 * already holds the update. An unchanged merge schedules no store.
		 *
		 * Apply + persist-schedule is one synchronous unit: a second update
		 * arriving in the next task sees this one's applied state.
		 * @param {string} topic
		 * @param {Uint8Array | number[]} bytes
		 * @returns {Uint8Array | null}
		 */
		applyUpdate(topic, bytes) {
			const rec = topics.get(topic);
			if (!rec || !rec.loaded || destroyed) return null;
			const u8 = toBytes(bytes);
			if (u8 === null || u8.length === 0) return null;
			// Once a merge proves an update redundant it stays redundant: CRDT
			// state only advances. Keep one small copy for repeated relay frames;
			// callers can mutate their input without changing the cached bytes.
			if (rec.lastNoop && sameBytes(rec.lastNoop, u8)) return null;
			// Validate and decode the full update before touching the live Y.Doc:
			// Yjs transactions do not roll back already-integrated structs when a
			// trailing delete-set byte is missing or an integration error throws.
			if (!isValidUpdate(u8, rec.doc)) return null;
			// Out-of-order structs and deletes are durable state too, even
			// before their missing predecessors let a transaction integrate them.
			const pendingStructs = rec.doc.store.pendingStructs?.update;
			const pendingDeletes = rec.doc.store.pendingDs;
			let transaction;
			try {
				transaction = Y.transact(rec.doc, tx => {
					Y.applyUpdate(rec.doc, u8, REMOTE_ORIGIN);
					return tx;
				}, REMOTE_ORIGIN);
			} catch {
				return null; // malformed update: drop, never corrupt the replica
			}
			let changed = transaction.changed.size > 0 || transaction.deleteSet.clients.size > 0;
			// Integrating an already-deleted struct may advance a clock without
			// changing a visible type. The transaction owns the captured vectors.
			if (!changed) for (const [client, clock] of transaction.afterState) {
				if (transaction.beforeState.get(client) !== clock) { changed = true; break; }
			}
			if (!changed && sameBytes(pendingStructs, rec.doc.store.pendingStructs?.update)
				&& sameBytes(pendingDeletes, rec.doc.store.pendingDs)) {
				if (u8.length <= MAX_CACHED_NOOP_BYTES) rec.lastNoop = new Uint8Array(u8);
				return null;
			}
			rec.dirty = true;
			rec.updatesSinceStore++;
			if (rec.updatesSinceStore >= snapshotEvery) {
				storeNow(topic, rec);
			} else {
				scheduleStore(topic, rec);
			}
			return u8;
		},

		/**
		 * The missing-structs diff for a joiner: exactly what a client holding
		 * `stateVector` lacks, independent of how long it was away. A missing,
		 * empty, or malformed state vector yields the full document state -
		 * always correct, because re-applying known structs is a no-op.
		 * @param {string} topic
		 * @param {Uint8Array | number[] | null} [stateVector]
		 * @returns {Uint8Array | null} diff bytes, or null when the topic is not loaded
		 */
		diff(topic, stateVector) {
			const rec = topics.get(topic);
			if (!rec || !rec.loaded) return null;
			const sv = stateVector === null || stateVector === undefined ? null : toBytes(stateVector);
			if (sv !== null && sv.length > 0) {
				try {
					return Y.encodeStateAsUpdate(rec.doc, sv);
				} catch {
					// fall through: a malformed vector gets the full state
				}
			}
			return Y.encodeStateAsUpdate(rec.doc);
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
				abortInFlight(topic, rec, reason);
				try { rec.doc.destroy(); } catch { /* ignore */ }
			}
			topics.clear();
		}
	};
}
