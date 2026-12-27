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

import { containRejection } from '../../runtime/utils/callback-result.js';
import { emitOperationalEvent } from '../../runtime/diagnostic.js';
import v8 from 'node:v8';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import { now, monotonicNow, randomFloat, randomU32, setTimer, clearTimer } from '../../runtime/runtime.js';
import { detachName } from '../../runtime/utils/topic.js';
import { deletionsId } from './decode.js';
import { orderedPieces, relayRoom } from './order.js';

import { readPluginOptions, assertBooleanOption, assertTimerCeiling } from '../_shared/options.js';

const OPTION_KEYS = new Set([
	'persist', 'debounceWait', 'debounceMaxWait', 'snapshotEvery', 'flushTimeout', 'persistOnEmpty', 'gc', 'onError',
	'maxUpdateBytes', 'maxDocumentBytes', 'maxClusterUpdateBytes',
	'maxRootTypes', 'maxSubdocuments', 'maxSamePositionInserts', 'maxUpdateStructs', 'maxUpdateCopies'
]);
const PERSIST_OPTION_KEYS = new Set(['load', 'store']);
const APPLY_OPTION_KEYS = new Set(['source']);

/** Default ceiling on a single client CRDT update (256 KiB). */
const DEFAULT_MAX_UPDATE_BYTES = 256 * 1024;
/** Default ceiling on a topic's retained + pending CRDT state (1 MiB). */
const DEFAULT_MAX_DOCUMENT_BYTES = 1024 * 1024;
/** Default ceiling on distinct root types per CRDT document. */
const DEFAULT_MAX_ROOT_TYPES = 1024;
/** Default ceiling on subdocuments per CRDT document. Yjs holds about 3 KB for each. */
const DEFAULT_MAX_SUBDOCUMENTS = 1024;
/** Default for how many inserts at one place an item is compared with before it gets its neighbours as anchors. */
const DEFAULT_MAX_SAME_POSITION_INSERTS = 256;
/**
 * Default for how many array values a browser may copy for one client update.
 * Yjs copies the rest of a run at every place where an update cuts it, about a
 * second for this many.
 */
const DEFAULT_MAX_UPDATE_COPIES = 2 ** 28;
/** Weight of the copies Yjs holds until the whole update is done. The others are garbage at once. */
const HELD_COPY = 4;
/** Places in runs of values, in one update, that are not worth a saving or a count. */
const FEW_PLACES = 16;
/**
 * Items one delete frame may reach before it is applied in parts instead of by
 * Yjs directly. Yjs merges a delete from right to left and moves everything
 * behind each merged struct once per struct, so a single wide range over a list
 * built in small pieces costs the square of its items - seconds for a hundred
 * thousand. Above this many reached items the one-pass path is taken even when
 * the frame has only a few ranges.
 */
const WIDE_DELETE_ITEMS = 1024;
/**
 * Structs that may wait in a document for others before one more from a client
 * is refused. Yjs walks a row of them that wait for each other in the square of
 * their number, again whenever the client at its end sends something.
 */
const MAX_WAITING_STRUCTS = 1024;
/** With more of them, from several instances or an old stored document, a joiner gets none before they fit. */
const MAX_SENT_WAITING_STRUCTS = 4 * MAX_WAITING_STRUCTS;
/**
 * How many times the comparisons of one client update the build of a stored
 * document may take. Yjs builds a document in the order of its client ids, not
 * in the order its updates arrived in, so it can compare far more items for a
 * load than it did for all the updates together. This many keep the process
 * for about half a second. A document is refused if it takes more in that
 * order and in the authority's own (see `orderedPieces`), which follows how
 * the document was made, so that honest documents stay far under it.
 */
const LOAD_COMPARISON_UPDATES = 256;
/**
 * From how many comparisons a document is built in an order of the
 * authority's own instead of the one Yjs takes for an update (see
 * `orderedPieces`): a sixteenth of the limit of a default authority, 262,144
 * comparisons, less than a tenth of a second. It does not move with
 * `maxSamePositionInserts`, which only raises what is refused: an authority
 * that refuses nothing builds a slow document in pieces from the same point.
 */
const ORDERED_BUILD_AT = DEFAULT_MAX_SAME_POSITION_INSERTS * 64 * LOAD_COMPARISON_UPDATES / 16;
/**
 * The same for each struct of a document that has many. The pieces are put in
 * order, written, counted and read, which takes about as long as this many
 * comparisons for each.
 */
const ORDERED_BUILD_PER_STRUCT = 32;
/**
 * Structs that may have arrived since the order of a held document was
 * chosen by a count. For a joiner they go behind the pieces as one update,
 * and Yjs can compare each of them with all the others there.
 */
const SYNC_SUFFIX_STRUCTS = 256;
/**
 * How many times the time it took to look at a held document the answer is
 * kept after the document changed. One that many join while it is edited is
 * not looked at for each of them.
 */
const SYNC_REST = 64;
/**
 * How many times the time that reading the exact size of a document took has to
 * pass before a client update near `maxDocumentBytes` makes the authority do it
 * again, for any document. Until then the bound decides, which is a little
 * higher.
 */
const READ_REST = 20;
/** How many milliseconds of that rest can be taken in advance. */
const READ_AHEAD = 1000;
/**
 * How many values of a map key Yjs follows in the time of one comparison. For
 * a value without a left anchor it goes from the last value of its key to the
 * first one, and once more to link it, without comparing anything. Both walks
 * together take a sixteenth of a comparison or less for each value they pass.
 * It is charged as an eighth.
 */
const KEY_STEPS_PER_COMPARISON = 8;
/** How many refused documents are remembered. */
const MAX_REFUSED_BUILDS = 256;
/**
 * Documents whose build was refused, by limit and digest, with the count. The
 * count takes as long as the limit allows, and a document that cannot be
 * opened is asked for again by everybody who tries. They get the answer
 * without a second count.
 * @type {Map<string, number>}
 */
const refusedBuilds = new Map();

/** @param {number} limit @param {Uint8Array} bytes */
function buildKey(limit, bytes) {
	return limit + ':' + createHash('sha256').update(bytes).digest('base64');
}

/** From how many comparisons on it can be shorter to build so many structs in pieces. @param {number} structs */
function orderedBuildAt(structs) {
	return Math.max(ORDERED_BUILD_AT, structs * ORDERED_BUILD_PER_STRUCT);
}

/** @param {number} limit @param {Uint8Array} bytes @param {number} actual */
function rememberRefusedBuild(limit, bytes, actual) {
	if (refusedBuilds.size >= MAX_REFUSED_BUILDS) refusedBuilds.delete(refusedBuilds.keys().next().value);
	refusedBuilds.set(buildKey(limit, bytes), actual);
}
/** Canonical byte length of an empty Yjs v1 document update (`[0, 0]`). */
const EMPTY_DOC_ENCODED_BYTES = 2;
/** The state vector of a replica without any edit. */
const EMPTY_STATE_VECTOR = Uint8Array.of(0);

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
	 * @param {'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX' | 'MALFORMED_UPDATE'} code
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
/** Soonest retry a rejected store can ask for. */
const MIN_RETRY_MS = 100;
/** A flush asks for the last time this long before its budget ends. */
const LAST_TRY_MS = 1000;
/**
 * A document nobody has open that is not stored after this long no longer
 * keeps the process alive, and counts for the limit below.
 */
const UNSAVED_MS = 60_000;
/**
 * Encoded size of all such documents, as a share of the heap limit. Measured,
 * a document takes up to 18 times its encoded size as a text and 25 to 47 times
 * as a list of small maps, so those stay below half of the heap. One of empty
 * containers takes 72 times.
 */
const UNSAVED_HEAP_SHARE = 1 / 128;
/** Counted for each document on top. An empty one takes 5 KB. */
const UNSAVED_DOC_BYTES = 256;

/** What gives up each document that counts, for all authorities of the thread. @type {Map<TopicState, () => void>} */
const unsaved = new Map();
let unsavedBytes = 0;
/** @type {number | undefined} */
let unsavedShare;
/** @type {ReturnType<typeof setTimer> | null} */
let trimTimer = null;
/** What the last look allowed. */
let unsavedLimit = 0;
/** Dropped ones that no onError has heard of. */
let unreported = 0;
/** @typedef {{ unsavedBytes: number, inflight: Set<unknown>, chosen: boolean }} TopicState */

/**
 * Look soon after the documents have exceeded the limit whether they still do.
 * Sorting many takes time, and the writes of many often end together.
 */
function trimSoon() {
	unsavedShare ??= v8.getHeapStatistics().heap_size_limit * UNSAVED_HEAP_SHARE;
	if (unsavedBytes <= unsavedShare || trimTimer !== null) return;
	trimTimer = setTimer(trimUnsaved, 500);
}

/**
 * Drop the largest documents down to the limit, which is at least twice the
 * largest one. One that is being written stays chosen and goes when that write
 * has failed, whoever starts the next one. No other goes in its place.
 */
function trimUnsaved() {
	trimTimer = null;
	const docs = [...unsaved.keys()].sort((a, b) => b.unsavedBytes - a.unsavedBytes);
	unsavedLimit = Math.max(unsavedShare, 2 * docs[0].unsavedBytes);
	let left = unsavedBytes;
	for (const doc of docs) {
		doc.chosen = left > unsavedLimit;
		if (!doc.chosen) continue;
		left -= doc.unsavedBytes;
		if (doc.inflight.size === 0) unsaved.get(doc)?.();
	}
}

/** One line for all that were dropped in half a second. */
function reportDropped() {
	const documents = unreported;
	unreported = 0;
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'plugins.crdt',
		event: 'crdt.edits-dropped',
		severity: 'error',
		dataClass: 'operational',
		message: 'Unsaved edits of shared documents were dropped. persist.store has failed for more than a minute and the documents nobody has open took too much memory.',
		attributes: { documents }
	});
}

// Match lib0/string.utf8TextDecoder (`ignoreBOM: true`) so leading U+FEFF bytes
// are preserved verbatim instead of stripped into colliding root names.
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const ALLOWED_CONTENT_DOC_OPTS = new Set(['gc', 'autoLoad', 'shouldLoad', 'meta']);
/** How deep JSON, and the containers a client adds, may be nested. */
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
		// slice() of a Node Buffer is a view, and writing to it would change the
		// caller's bytes. A plain Uint8Array of the same memory copies.
		if (bytes.constructor !== Uint8Array) bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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

/**
 * `Y.encodeStateAsUpdate` with one step per root lookup. Yjs asks the document
 * of a root for its name, for every item without neighbours such as a map key,
 * and walks all roots for it. Meanwhile each root has a document with only itself.
 * @param {Y.Doc} doc
 * @param {Uint8Array} [stateVector]
 * @param {typeof Y.encodeStateAsUpdate} [encode]
 */
function encodeState(doc, stateVector = undefined, encode = Y.encodeStateAsUpdate) {
	try {
		for (const root of doc.share) root[1].doc = /** @type {any} */ ({ share: new Map([root]) });
		return encode(doc, stateVector);
	} finally {
		for (const root of doc.share) root[1].doc = doc;
	}
}

/**
 * Whether the value of an embed or a format reads the same from v2. It is JSON
 * in v1 and a typed value in v2.
 * @param {any} value
 * @returns {boolean}
 */
function survivesV2(value) {
	if (typeof value === 'string') return value.isWellFormed();
	if (typeof value === 'number') return Number.isFinite(value);
	if (value === null || typeof value !== 'object') return true;
	if (Array.isArray(value)) return value.every(survivesV2);
	return Object.keys(value).every((key) => key !== '__proto__' && key.isWellFormed() && survivesV2(value[key]));
}

/**
 * A document in which nothing waits for others, in the Yjs v2 update format.
 * Null when a value in it would read differently.
 * @param {Y.Doc} doc
 * @returns {Uint8Array | null}
 */
function encodeWholeV2(doc) {
	const encoder = new Y.UpdateEncoderV2();
	const writeJSON = encoder.writeJSON;
	let same = true;
	encoder.writeJSON = (value) => {
		same &&= survivesV2(value);
		if (same) writeJSON.call(encoder, value);
	};
	const bytes = encodeState(doc, EMPTY_STATE_VECTOR, (whole, vector) => Y.encodeStateAsUpdateV2(whole, vector, encoder));
	return same ? bytes : null;
}

/**
 * Encode the integrated history without merging the retained V2 buffers.
 * @param {Y.Doc} doc
 * @param {Uint8Array} [stateVector] only what this one lacks
 * @param {boolean} [deletes] with the deletes that wait
 */
function encodeIntegrated(doc, stateVector = undefined, deletes = false) {
	const store = doc.store;
	const { pendingStructs, pendingDs } = store;
	if (!pendingStructs && !pendingDs) return encodeState(doc, stateVector);
	store.pendingStructs = null;
	if (!deletes) store.pendingDs = null;
	try {
		return encodeState(doc, stateVector);
	} finally {
		store.pendingStructs = pendingStructs;
		store.pendingDs = pendingDs;
	}
}

/**
 * Measure the integrated prefix and the exact snapshot with a single history
 * encode. Keep Yjs's V1 merge order for the pending tail so the snapshot also
 * works for persistence and replica reconstruction.
 * @param {Y.Doc} doc
 */
function measureDocument(doc) {
	const integrated = encodeIntegrated(doc);
	const { pendingStructs, pendingDs } = doc.store;
	let encoded = integrated;
	if (pendingStructs || pendingDs) {
		const updates = [integrated];
		if (pendingDs) updates.push(Y.convertUpdateFormatV2ToV1(pendingDs));
		if (pendingStructs) updates.push(Y.convertUpdateFormatV2ToV1(pendingStructs.update));
		encoded = Y.mergeUpdates(updates);
	}
	const encodedBytes = encoded.byteLength;
	const pendingBytes = pendingBytesOf(doc);
	return { encoded, integratedBytes: integrated.byteLength, encodedBytes, totalBytes: encodedBytes + pendingBytes };
}

/**
 * Yjs collects an event at every ancestor of each changed container. A
 * deeply nested edit can take gigabytes. The server has no type observers.
 * Without its event a text also does not clean up its formatting. That copies
 * all active formats for every item, and what it deletes would stay on this
 * instance. The editors do it and send what they deleted.
 * @param {Y.Transaction} transaction
 */
function suppressNestedEvents(transaction) {
	transaction.changed.clear();
}

/**
 * Cut the items of a document at these places, the middle one first. Yjs copies
 * a run of values at every cut, so in clock order thousands of places cost their
 * number times its length. It also moves all later structs of the client, so
 * each item is cut in an array of its own. What Yjs does not need cut it merges
 * again.
 * @param {Y.Transaction} transaction
 * @param {Iterable<[number, number[]]>} places clocks by client, in any order
 * @param {boolean} deleted cut deleted items as well
 */
function cutItems(transaction, places, deleted) {
	const { clients } = transaction.doc.store;
	for (const [client, all] of places) {
		const structs = clients.get(client);
		const clocks = [...new Set(all)].sort((a, b) => a - b);
		if (clocks[0] >= Y.getState(transaction.doc.store, client)) continue;
		/** @param {number} from @param {number} to */
		const cut = (from, to) => {
			if (from === to) return;
			const middle = (from + to) >> 1;
			Y.getItemCleanStart(transaction, Y.createID(client, clocks[middle]));
			cut(from, middle);
			cut(middle + 1, to);
		};
		const out = [];
		let next = 0;
		for (const st of structs) {
			while (clocks[next] <= st.id.clock) next++;
			const from = next;
			while (clocks[next] < st.id.clock + st.length) next++;
			if (from === next || !(st instanceof Y.Item) || (st.deleted && !deleted)) {
				out.push(st);
				continue;
			}
			const parts = [st];
			clients.set(client, parts);
			cut(from, next);
			for (const part of parts) out.push(part);
		}
		clients.set(client, out);
	}
}

/**
 * Merge deleted items with the deleted ones beside them. Yjs does that at the
 * end of a transaction, for what it deleted, and moves all later structs of the
 * client each time. It leaves some behind that it merges when it reads the
 * document from its bytes, so a document in memory gets larger than its bytes.
 * @param {Y.Doc} doc
 * @param {Iterable<number>} clients
 */
function mergeDeleted(doc, clients) {
	const { store } = doc;
	const ids = [...clients];
	if (doc.gc) for (const client of ids) for (const st of store.clients.get(client)) {
		if (st instanceof Y.Item && st.deleted && !st.keep) st.gc(store, /** @type {Y.AbstractType<any>} */ (st.parent)._item?.deleted === true);
	}
	for (const client of ids) {
		const out = [];
		for (const st of store.clients.get(client)) {
			const left = out.at(-1);
			if (left?.deleted && st.deleted && left.constructor === st.constructor && !isValues(st.content) && left.mergeWith(st)) {
				if (st instanceof Y.Item && st.parentSub !== null && st.parent._map.get(st.parentSub) === st) st.parent._map.set(st.parentSub, left);
			} else out.push(st);
		}
		store.clients.set(client, out);
	}
}

/**
 * Apply an update that changes a document at many places, and the deletes that
 * waited for it: its structs first and its deletes last, as Yjs does, with the
 * items cut before each.
 * @param {Y.Transaction} transaction
 * @param {Uint8Array} bytes
 * @param {Map<number, number[]> | null | undefined} cuts where its items cut the document
 */
function applyInParts(transaction, bytes, cuts) {
	const { doc } = transaction;
	const { deletesAt } = scanUpdateV1(bytes, undefined);
	const waiting = doc.store.pendingDs;
	doc.store.pendingDs = null;
	if (cuts) cutItems(transaction, cuts, true);
	const structs = bytes.slice(0, deletesAt + 1);
	structs[deletesAt] = 0;
	Y.applyUpdate(doc, structs, REMOTE_ORIGIN);
	const deletes = new Uint8Array(1 + bytes.length - deletesAt);
	deletes.set(bytes.subarray(deletesAt), 1);
	/** @type {Map<number, number[]>} */
	const ends = new Map();
	for (const { clients } of [Y.decodeUpdate(deletes).ds, ...(waiting ? [Y.decodeUpdateV2(waiting).ds] : [])]) {
		for (const [client, ranges] of clients) {
			let at = ends.get(client);
			if (at === undefined) ends.set(client, at = []);
			for (const { clock, len } of ranges) at.push(clock, clock + len);
		}
	}
	cutItems(transaction, ends, false);
	doc.store.pendingDs = waiting;
	Y.applyUpdate(doc, deletes, REMOTE_ORIGIN);
	mergeDeleted(doc, transaction.deleteSet.clients.keys());
}

/**
 * Capture visible changes before Yjs calls the listener that clears them.
 * Only a transaction with no visible changes or deletes needs a clock check:
 * integrating an already deleted struct can still advance a writer.
 * @param {Y.Doc} doc
 * @param {Uint8Array} bytes
 * @param {{ cuts?: Map<number, number[]> | null, manyDeletes?: boolean }} [analysis] of an update that can be large
 * @returns {boolean | 'deleted'} whether the document changed, with deletions marked for the next encoding
 */
function applyAndDetectChange(doc, bytes, analysis = undefined) {
	let changed = false;
	const inParts = analysis !== undefined && (analysis.cuts || analysis.manyDeletes || doc.store.pendingDs !== null);
	const tx = Y.transact(doc, transaction => {
		try {
			if (inParts) applyInParts(transaction, bytes, analysis.cuts);
			else Y.applyUpdate(doc, bytes, REMOTE_ORIGIN);
			changed = transaction.changed.size > 0;
		} finally {
			// The authority's untyped roots have no ancestor events. Install
			// the listener on the first nested change, before Yjs cleans up
			// this transaction. Its listener set keeps one copy per document.
			for (const type of transaction.changed.keys()) {
				if (type._item === null) continue;
				doc.on('beforeObserverCalls', suppressNestedEvents);
				break;
			}
		}
		return transaction;
	}, REMOTE_ORIGIN);
	if (tx.deleteSet.clients.size > 0) return 'deleted';
	if (changed) return true;
	for (const [client, clock] of tx.afterState) {
		if (tx.beforeState.get(client) !== clock) return true;
	}
	return false;
}

/**
 * Apply an update that was analyzed. Yjs only gets the structs that fit. The
 * others wait beside it until the analysis finds that they fit too: Yjs itself
 * would try all of them again whenever one of the clients they wait for moves
 * on, and a long row of them takes it seconds.
 * @param {Y.Doc} doc
 * @param {Uint8Array} bytes
 * @param {ReturnType<typeof analyzeUpdate>} analysis
 */
function applyAnalyzed(doc, bytes, analysis) {
	const { store } = doc;
	const { waiting = null, missing, touchesPending } = analysis;
	const kept = store.pendingStructs;
	store.pendingStructs = null;
	try {
		const fits = waiting === null ? bytes : fittingPart(bytes, waiting);
		const changed = applyAndDetectChange(doc, fits, analysis);
		const stray = /** @type {typeof kept} */ (store.pendingStructs);
		if (waiting !== null || stray !== null || (kept !== null && touchesPending)) {
			const parts = [];
			if (kept !== null) parts.push(kept.update);
			if (waiting !== null) parts.push(waitingPart(bytes, waiting));
			if (stray !== null) parts.push(stray.update);
			store.pendingStructs = parkedStructs(doc, parts);
		} else {
			if (missing) kept.missing = missing;
			store.pendingStructs = kept;
		}
		return changed;
	} catch (err) {
		store.pendingStructs = kept;
		throw err;
	}
}

/**
 * The lowest clock per client that these structs wait for. None of them can fit
 * before the document has one of those.
 * @param {Iterable<Y.Item | Y.GC | Y.Skip>} structs
 * @param {(client: number) => number} stateOf
 */
function neededBy(structs, stateOf) {
	/** @type {Map<number, number>} */
	const missing = new Map();
	/** @param {number} client @param {number} clock */
	const needs = (client, clock) => {
		if (clock >= stateOf(client) && clock < (missing.get(client) ?? Infinity)) missing.set(client, clock);
	};
	for (const st of structs) {
		if (st instanceof Y.Skip) continue;
		needs(st.id.client, st.id.clock - 1);
		if (st instanceof Y.Item) for (const id of [st.origin, st.rightOrigin, st.parent]) if (id instanceof Y.ID) needs(id.client, id.clock);
	}
	return missing;
}

/**
 * What `doc.store.pendingStructs` holds once these updates wait together,
 * without the structs the document has by now: `diff()` could send a parked
 * copy in place of the struct that was integrated.
 * @param {Y.Doc} doc
 * @param {Uint8Array[]} updates V2
 */
function parkedStructs(doc, updates) {
	const stateOf = (client) => Y.getState(doc.store, client);
	const structsIn = (bytes) => Y.decodeUpdateV2(bytes).structs.filter((st) => !(st instanceof Y.Skip));
	let update = updates.length > 1 ? Y.mergeUpdatesV2(updates) : updates[0];
	let structs = structsIn(update);
	if (structs.some(({ id }) => id.clock < stateOf(id.client))) {
		update = Y.diffUpdateV2(update, Y.encodeStateVector(doc));
		structs = structsIn(update);
	}
	return structs.length === 0 ? null : { missing: neededBy(structs, stateOf), update, count: structs.length };
}

/**
 * A frame without its structs that have to wait.
 * @param {Uint8Array} u8
 * @param {Map<number, number>} waiting the first clock of them per client
 */
function fittingPart(u8, waiting) {
	return rewriteFrame(u8, { keep: (at) => at.clock < (waiting.get(at.client) ?? Infinity) });
}

/**
 * The structs of a frame that have to wait, as an update of their own.
 * @param {Uint8Array} u8
 * @param {Map<number, number>} waiting the first clock of them per client
 */
function waitingPart(u8, waiting) {
	return Y.convertUpdateFormatV1ToV2(rewriteFrame(u8, { keep: (at) => at.clock >= (waiting.get(at.client) ?? Infinity), deletes: false }));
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
 * Skip a JSON text and see how deep it is nested. `JSON.parse` takes any
 * depth, but `JSON.stringify` runs out of stack on what it returns, and then
 * nobody can store or join the document.
 * @param {Uint8Array} u8
 * @param {{ pos: number }} state
 * @returns {number} the levels of arrays and objects, or -1 for bad framing
 */
function skipJson(u8, state) {
	const byteLen = readStrictVarUint(u8, state);
	if (byteLen < 0 || state.pos + byteLen > u8.length) return -1;
	const start = state.pos;
	state.pos += byteLen;
	let depth = 0;
	let deepest = 0;
	let quoted = false;
	for (let i = start; i < state.pos; i++) {
		const c = u8[i];
		if (quoted) {
			if (c === 0x5c) i++;
			else if (c === 0x22) quoted = false;
		} else if (c === 0x22) quoted = true;
		else if (c === 0x5b || c === 0x7b) deepest = Math.max(deepest, ++depth);
		else if (c === 0x5d || c === 0x7d) depth--;
	}
	return deepest;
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
 * Per-source admission ceilings, fixed for an authority's lifetime. The size of
 * the document after the update is only counted with a `maxDepth`. `orInPieces`
 * stops the count where pieces can be shorter (see `orderedBuildAt`).
 * @typedef {{ maxRootTypes?: number, maxSubdocuments?: number, maxSamePositionInserts?: number, maxUpdateStructs?: number, maxUpdateCopies?: number, maxWaitingStructs?: number, maxWaitingDeletes?: number, maxDepth?: number, maxBuildComparisons?: number, orInPieces?: boolean, countAll?: boolean, piece?: boolean }} AdmissionLimits
 */

/**
 * Strictly validate Yjs v1 wire framing before calling Y.decodeUpdate:
 * - bounded safe varints (rejects NaN / overflow / truncation)
 * - unique client IDs across struct sections and numberOfStructs > 0
 * - exact Skip tag (info === 10), valid content tags (1..9), safe ContentDoc opts
 * - unique DeleteSet clients with strictly ascending non-overlapping ranges
 * - zero trailing bytes past the DeleteSet
 * - optional O(frame) enforcement of maxUpdateStructs, maxRootTypes and maxSubdocuments before
 *   Yjs decodes structs
 * - with `spans`, where each struct and an item's anchors or parent info sit in the frame
 *
 * `tooDeep` says that a frame is refused for nothing but JSON nested too deep.
 * @param {Uint8Array} u8
 * @param {AdmissionLimits | undefined} limits
 * @param {Y.Doc | null} [doc]
 * @param {Set<string> | null} [knownRoots]
 * @param {StructSpan[] | null} [spans]
 * @returns {{
 *   ok: boolean,
 *   refusalCode?: 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX',
 *   limit?: number,
 *   actual?: number,
 *   tooDeep?: boolean,
 *   newRoots?: Set<string> | null,
 *   covered?: Map<number, number> | null,
 *   deletesAt?: number
 * }} `covered`: the document's clock of each client with structs it holds already.
 *   `deletesAt`: where the delete set starts
 */
function scanUpdateV1(u8, limits, doc = null, knownRoots = null, spans = null) {
	const state = { pos: 0 };
	const numClients = readStrictVarUint(u8, state);
	if (numClients < 0 || numClients > u8.length - state.pos) return { ok: false };
	const maxRootTypes = limits?.maxRootTypes ?? Infinity;
	const maxUpdateStructs = limits?.maxUpdateStructs ?? Infinity;
	const maxSubdocuments = limits?.maxSubdocuments ?? Infinity;
	let subdocuments = doc?.subdocs.size ?? 0;
	const docStore = doc ? doc.store : null;
	const trackRoots = knownRoots !== null;
	const checkRootCap = Number.isFinite(maxRootTypes);
	const checkStructCap = Number.isFinite(maxUpdateStructs);
	/** @type {Set<string> | null} */
	let newRoots = null;
	/** @type {Uint8Array[] | null} */
	let deferredCoveredRoots = null;
	let hasUncoveredStruct = false;
	let tooDeep = false;
	/** @type {Map<number, number> | null} */
	let covered = null;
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
		if (clock < baseClock) (covered ??= new Map()).set(client, baseClock);
		for (let i = 0; i < numberOfStructs; i++) {
			if (state.pos >= u8.length) return { ok: false };
			const infoPos = state.pos;
			const info = u8[state.pos++];
			const tag = info & 31;
			if (tag === 0) {
				const len = readStrictVarUint(u8, state);
				if (len <= 0 || !Number.isSafeInteger(clock + len)) return { ok: false };
				clock += len;
				if (baseClock === 0 || clock > baseClock) hasUncoveredStruct = true;
				spans?.push({ tag, client, clock: clock - len, length: len, start: infoPos, anchorsEnd: infoPos, end: state.pos });
			} else if (tag === 10) {
				if (info !== 10) return { ok: false };
				const len = readStrictVarUint(u8, state);
				if (len <= 0 || !Number.isSafeInteger(clock + len)) return { ok: false };
				clock += len;
				if (baseClock === 0 || clock > baseClock) hasUncoveredStruct = true;
				spans?.push({ tag, client, clock: clock - len, length: len, start: infoPos, anchorsEnd: infoPos, end: state.pos });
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
				if (hasRightOrigin) {
					rClient = readStrictVarUint(u8, state);
					rClock = readStrictVarUint(u8, state);
					if (rClient < 0 || rClock < 0) return { ok: false };
				}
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
				const anchorsEnd = state.pos;
				const startClock = clock;
				/** How deep the JSON in the item is nested. */
				let depth = 0;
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
							const levels = skipJson(u8, state);
							if (levels < 0) return { ok: false };
							depth = Math.max(depth, levels);
						}
						clock += len;
						break;
					}
					case 3: // ContentBinary
						if (!skipVarBytes(u8, state) || !Number.isSafeInteger(clock + 1)) return { ok: false };
						clock += 1;
						break;
					case 5: // ContentEmbed
						depth = skipJson(u8, state);
						if (depth < 0 || !Number.isSafeInteger(clock + 1)) return { ok: false };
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
						if (!skipVarBytes(u8, state) || (depth = skipJson(u8, state)) < 0 || !Number.isSafeInteger(clock + 1)) return { ok: false };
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
						if (clock > baseClock && ++subdocuments > maxSubdocuments) {
							return { ok: false, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxSubdocuments, actual: subdocuments };
						}
						break;
				}
				if (depth > MAX_ANY_DEPTH) tooDeep = true;
				spans?.push({ tag, client, clock: startClock, length: clock - startClock, start: infoPos, anchorsEnd, end: state.pos, tooDeep: depth > MAX_ANY_DEPTH });
				// Covered duplicate structs skip eager UTF-8 decoding.
				// Because Yjs `readClientsStructRefs` calls `doc.get(rootName)` before
				// checking `localClock`, defer covered root slices and enforce `maxRootTypes`
				// below whenever the update has any uncovered struct or delete entry that
				// could cause `Y.applyUpdate` to run.
				if (baseClock === 0 || clock > baseClock) {
					hasUncoveredStruct = true;
					if (nameSlice !== null && trackRoots) {
						const rootName = UTF8_DECODER.decode(nameSlice);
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
				} else if (nameSlice !== null && trackRoots) {
					if (deferredCoveredRoots === null) deferredCoveredRoots = [];
					deferredCoveredRoots.push(nameSlice);
				}
			} else {
				return { ok: false };
			}
		}
	}
	const deletesAt = state.pos;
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
	return tooDeep ? { ok: false, tooDeep } : { ok: true, newRoots, covered, deletesAt };
}

/** @typedef {{ client: number, clock: number }} AnchorId */
/**
 * By `client:clock` of the item: its anchors, or null for an item that can
 * never integrate and becomes a GC struct. Without an anchor it keeps its
 * parent. With `lastOnly` every value but the last goes out as deleted, and
 * all of it if it holds something else than values.
 * @typedef {Map<string, { origin: AnchorId | null, rightOrigin: AnchorId | null, lastOnly?: boolean } | null>} AnchorRepairs
 */
/**
 * The repairs of an update and of the parked structs it releases. Both can hold
 * a struct with the same id, which the one of the update wins.
 * @typedef {{ own: AnchorRepairs | null, parked: AnchorRepairs | null }} FrameRepairs
 */
/**
 * How the runs of values in a frame end up: which items continue the one before
 * them, and at which clocks in an item, or behind it, others are inserted. Both
 * by `client:clock` of the item.
 * @typedef {{ joined: Set<string>, cuts: Map<string, Set<number>>, size: number }} FrameRuns
 */
/**
 * The clocks per client between which parked structs integrate after an update.
 * @typedef {{ from: Map<number, number>, to: Map<number, number> }} ReleasedRange
 */
/** Where a struct sits in a frame. @typedef {{ tag: number, client: number, clock: number, length: number, start: number, anchorsEnd: number, end: number, tooDeep?: boolean }} StructSpan */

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
 * Re-encode a frame with some of its items repaired, its runs of values in the
 * parts they end up in, and every other struct unchanged, the clients in the
 * order Yjs writes them, highest first: `Y.mergeUpdates` loses structs of a
 * frame in any other order. With `keep` only the structs it is true for.
 * @param {Uint8Array} u8 a frame `scanUpdateV1` accepts
 * @param {{ repairs?: AnchorRepairs | null, runs?: FrameRuns | null, keep?: ((at: StructSpan) => boolean) | null, deletes?: boolean }} [change]
 */
function rewriteFrame(u8, { repairs = null, runs = null, keep = null, deletes = true } = {}) {
	/** @type {StructSpan[]} */
	const spans = [];
	scanUpdateV1(u8, undefined, null, null, spans);
	/** @type {StructSpan[][]} */
	const sections = [];
	for (const at of spans) {
		if (keep !== null && !keep(at)) continue;
		const section = sections.at(-1);
		if (section !== undefined && section[0].client === at.client) section.push(at);
		else sections.push([at]);
	}
	// A gap at either end says nothing.
	if (keep !== null) for (const section of sections) {
		while (section.at(-1)?.tag === 10) section.pop();
		while (section[0]?.tag === 10) section.shift();
	}
	const kept = sections.filter((section) => section.length > 0).sort((a, b) => b[0].client - a[0].client);
	const out = new Uint8Array(u8.length + (repairs?.size ?? 0) * 64 + (runs?.size ?? 0) * 64 + kept.length * 32 + 16);
	let dst = writeVarUint(out, 0, kept.length);
	/** @param {number} from @param {number} to */
	const copy = (from, to) => {
		out.set(u8.subarray(from, to), dst);
		dst += to - from;
	};
	/** @param {AnchorId | null} origin @param {AnchorId | null} rightOrigin */
	const anchors = (origin, rightOrigin) => {
		for (const id of [origin, rightOrigin]) if (id !== null) dst = writeVarUint(out, writeVarUint(out, dst, id.client), id.clock);
		return (origin !== null ? 128 : 0) | (rightOrigin !== null ? 64 : 0);
	};
	const repairOf = (at) => (repairs === null || at.tag === 0 || at.tag === 10 ? undefined : repairs.get(at.client + ':' + at.clock));
	/**
	 * Write items that make up one run, cut at `places`.
	 * @param {StructSpan[]} items @param {number[]} places the last one is its end
	 */
	const writeRun = (items, places) => {
		const { tag, client, start, anchorsEnd } = items[0];
		const state = { pos: start + 1 };
		const readId = () => ({ client: readStrictVarUint(u8, state), clock: readStrictVarUint(u8, state) });
		if (u8[start] & 128) readId();
		const rightOrigin = u8[start] & 64 ? readId() : null;
		let { clock } = items[0];
		let next = 0;
		let left = 0;
		copy(start, anchorsEnd);
		for (const place of places) {
			if (clock > items[0].clock) {
				const infoAt = dst++;
				out[infoAt] = tag | anchors({ client, clock: clock - 1 }, rightOrigin);
			}
			dst = writeVarUint(out, dst, place - clock);
			while (clock < place) {
				if (left === 0) {
					state.pos = items[next++].anchorsEnd;
					left = readStrictVarUint(u8, state);
				}
				const from = state.pos;
				const taken = Math.min(left, place - clock);
				if (taken === left) state.pos = items[next - 1].end;
				else for (let i = 0; i < taken; i++) tag === 8 ? skipAny(u8, state) : skipVarBytes(u8, state);
				copy(from, state.pos);
				left -= taken;
				clock += taken;
			}
		}
	};
	for (const section of kept) {
		let count = section.length;
		for (const at of section) if (at.tag === 8 && repairOf(at)?.lastOnly) count++;
		/** By the first item of each. @type {Map<StructSpan, { items: StructSpan[], places: number[] }>} */
		const changed = new Map();
		if (runs !== null) {
			let run = null;
			/** Where others are inserted in the item before. @type {Set<number> | undefined} */
			let cuts;
			for (const at of section) {
				const id = at.client + ':' + at.clock;
				if ((at.tag !== 8 && at.tag !== 2) || repairOf(at) !== undefined) {
					run = null;
					continue;
				}
				if (run !== null && run.items[0].tag === at.tag && runs.joined.has(id) && !cuts?.has(at.clock)) run.places.pop();
				else run = { items: [], places: [] };
				run.items.push(at);
				cuts = runs.cuts.get(id);
				const end = at.clock + at.length;
				if (cuts) for (const clock of [...cuts].sort((a, b) => a - b)) if (clock > at.clock && clock < end) run.places.push(clock);
				run.places.push(end);
				if (run.items.length + run.places.length > 2) changed.set(run.items[0], run);
			}
			for (const { items, places } of changed.values()) count += places.length - items.length;
		}
		dst = writeVarUint(out, writeVarUint(out, writeVarUint(out, dst, count), section[0].client), section[0].clock);
		let src = section[0].start;
		for (const at of section) {
			const run = changed.get(at);
			if (run !== undefined) {
				copy(src, at.start);
				writeRun(run.items, run.places);
				src = /** @type {StructSpan} */ (run.items.at(-1)).end;
				continue;
			}
			const next = repairOf(at);
			if (next === undefined) continue;
			copy(src, at.start);
			src = at.end;
			if (next === null) {
				out[dst++] = 0;
				dst = writeVarUint(out, dst, at.length);
				continue;
			}
			const infoAt = dst++;
			const info = u8[at.start];
			const kind = next.lastOnly ? 1 : info & 31;
			if (next.origin !== null || next.rightOrigin !== null) {
				out[infoAt] = (info & 32) | kind | anchors(next.origin, next.rightOrigin);
			} else {
				out[infoAt] = (info & ~31) | kind;
				copy(at.start + 1, at.anchorsEnd);
			}
			if (!next.lastOnly) {
				copy(at.anchorsEnd, at.end);
				continue;
			}
			dst = writeVarUint(out, dst, at.tag === 8 ? at.length - 1 : at.length);
			if (at.tag !== 8) continue;
			const state = { pos: at.anchorsEnd };
			for (let left = readStrictVarUint(u8, state); left > 1; left--) skipAny(u8, state);
			const lastAt = dst++;
			out[lastAt] = 8 | anchors({ client: at.client, clock: at.clock + at.length - 2 }, next.rightOrigin);
			out[dst++] = 1;
			copy(state.pos, at.end);
		}
		copy(src, /** @type {StructSpan} */ (section.at(-1)).end);
	}
	if (deletes) copy(spans.length > 0 ? /** @type {StructSpan} */ (spans.at(-1)).end : 1, u8.length);
	else out[dst++] = 0;
	return out.slice(0, dst);
}

/**
 * A frame with its items that hold JSON nested too deep written as deleted.
 * What refers to them keeps its place.
 * @param {Uint8Array} u8
 */
function withoutDeepValues(u8) {
	/** @type {StructSpan[]} */
	const spans = [];
	scanUpdateV1(u8, undefined, null, null, spans);
	/** @type {AnchorRepairs} */
	const repairs = new Map();
	for (const at of spans) if (at.tooDeep) repairs.set(at.client + ':' + at.clock, { origin: null, rightOrigin: null, lastOnly: true });
	return rewriteFrame(u8, { repairs });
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
 * The container of an integrated Item on `doc`. Yjs has one object for each.
 * @param {Y.Item} item
 * @returns {StructEntry['parentInfo']}
 */
function resolveDocItemParent(item) {
	const p = item.parent;
	return p instanceof Y.AbstractType ? { parentKey: p, parentSub: item.parentSub } : null;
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
 *   content?: Y.Item['content'],
 *   contentClock?: number
 * }} NormalizedStruct
 * `contentClock` is the clock of the first unit in `content`, which can lie
 * before `clock`.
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

/** Whether an item holds plain array values. @param {Y.Item['content'] | undefined} content */
function isValues(content) {
	return content instanceof Y.ContentAny || content instanceof Y.ContentJSON;
}

/**
 * How many values or characters Yjs copies to cut a part of an item in two. For
 * a text it is only a cut through a surrogate pair that copies it: both sides
 * then get a replacement character.
 * @param {Y.Item['content'] | undefined} content
 * @param {number} offset units of the content before the cut
 * @param {number} length units of the part
 */
function copiesForCut(content, offset, length) {
	const copied = isValues(content) || (content instanceof Y.ContentString && (content.str.charCodeAt(offset - 1) & 0xfc00) === 0xd800);
	return copied ? length : 0;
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
 * An upper bound for what Yjs compares to build a document that is in memory
 * once more, in whatever order, read from its lists in one pass.
 *
 * Yjs places an item by walking from its left anchor towards its right one,
 * over the items with the same left anchor and over everything behind those.
 * Which of them are there at that moment depends on the order of the build. An
 * item walks past another one in some order if that one lies between its
 * anchors and does not need it to be there first. The bound is the number of
 * such pairs, one step for each item where its walk ends, and the share of a
 * comparison for each value of a map key that Yjs follows to the first one.
 * @param {Y.Doc} doc
 * @returns {number}
 */
function buildBound(doc) {
	let bound = 0;
	const types = [...doc.share.values()];
	while (types.length > 0) {
		const type = /** @type {Y.AbstractType<any>} */ (types.pop());
		if (type._start !== null) bound += listBound(doc, type._start, types, false);
		for (let first of type._map.values()) {
			while (first.left !== null) first = first.left;
			bound += listBound(doc, first, types, true);
		}
	}
	return bound;
}

/**
 * @param {Y.Doc} doc
 * @param {Y.Item} first the first item of the list
 * @param {Y.AbstractType<any>[]} types takes the containers found in the list
 * @param {boolean} keyed the list holds the values of a map key
 */
function listBound(doc, first, types, keyed) {
	// Where every item stands directly behind its left anchor, no two share
	// one, and nothing is walked past in any order.
	let plain = true;
	let length = 0;
	/** Values of a key that name no left anchor. */
	let unanchored = 0;
	/** @type {Y.Item | null} */
	let before = null;
	for (let item = first; item !== null; item = /** @type {Y.Item} */ (item.right)) {
		const { origin } = item;
		length++;
		if (origin === null) {
			unanchored++;
			if (before !== null) plain = false;
		} else if (before === null || origin.client !== before.id.client || origin.clock !== before.id.clock + before.length - 1) plain = false;
		before = item;
		if (item.content instanceof Y.ContentType) types.push(item.content.type);
	}
	let bound = length + (keyed ? unanchored * length / KEY_STEPS_PER_COMPARISON : 0);
	if (plain) return bound;
	/** @type {Y.Item[]} */
	const items = [];
	for (let item = first; item !== null; item = /** @type {Y.Item} */ (item.right)) items.push(item);
	// The items that hold the anchors of each one. Most anchors are the
	// neighbours, and need no search.
	/** @type {Array<Y.Item | null>} */
	const leftHolder = new Array(length);
	/** @type {Array<Y.Item | null>} */
	const rightHolder = new Array(length);
	// An anchor inside an item cuts it for this count: the units behind a left
	// anchor are the first of the items that share it, and a walk towards a
	// right anchor ends before its unit.
	/** @type {Map<Y.Item, number[]> | null} */
	let cuts = null;
	/** @param {Y.Item} holder @param {number} at */
	const cutAt = (holder, at) => {
		const known = (cuts ??= new Map()).get(holder);
		if (known === undefined) cuts.set(holder, [at]);
		else known.push(at);
	};
	for (let k = 0; k < length; k++) {
		const item = items[k];
		const { origin, rightOrigin, left } = item;
		const next = item.right;
		let holder = null;
		if (origin !== null) {
			holder = left !== null && left.id.client === origin.client && left.id.clock <= origin.clock && origin.clock < left.id.clock + left.length
				? left : getDocItem(doc, origin);
			if (holder !== null && origin.clock !== holder.id.clock + holder.length - 1) cutAt(holder, origin.clock + 1);
		}
		leftHolder[k] = holder;
		holder = null;
		if (rightOrigin !== null) {
			holder = next !== null && next.id.client === rightOrigin.client && next.id.clock === rightOrigin.clock ? next : getDocItem(doc, rightOrigin);
			if (holder !== null && rightOrigin.clock !== holder.id.clock) cutAt(holder, rightOrigin.clock);
		}
		rightHolder[k] = holder;
	}
	/** The first part of each item, by its place among all parts. @type {Map<Y.Item, number>} */
	const firstPart = new Map();
	/** The item of each part, as its place in `items`, and the clock the part starts with. */
	const partOf = [];
	const partFrom = [];
	for (let k = 0; k < length; k++) {
		const item = items[k];
		firstPart.set(item, partOf.length);
		partOf.push(k);
		partFrom.push(item.id.clock);
		const at = cuts?.get(item);
		if (at === undefined) continue;
		at.sort((a, b) => a - b);
		for (let i = 0; i < at.length; i++) {
			if (i > 0 && at[i] === at[i - 1]) continue;
			partOf.push(k);
			partFrom.push(at[i]);
		}
	}
	const n = partOf.length;
	bound += n - length;
	/** The part of an item that holds a clock, or -1 if the item is not in this list. @param {Y.Item | null} holder @param {number} clock */
	const partWith = (holder, clock) => {
		let i = holder === null ? undefined : firstPart.get(holder);
		if (i === undefined) return -1;
		if (cuts !== null) while (i + 1 < n && items[partOf[i + 1]] === holder && partFrom[i + 1] <= clock) i++;
		return i;
	};
	// The part each one stands behind, the part its walk ends before, and the
	// last part of what stands behind it, which is one run of the list. The
	// parts that share a left anchor are chained in the order of the list; the
	// ones without a left anchor are kept under the last index.
	const parent = new Int32Array(n);
	const right = new Int32Array(n);
	const end = new Int32Array(n).fill(n - 1);
	const sharing = new Int32Array(n + 1);
	const firstKid = new Int32Array(n + 1).fill(-1);
	const lastKid = new Int32Array(n + 1);
	const nextKid = new Int32Array(n).fill(-1);
	const open = [];
	let shared = false;
	for (let i = 0; i < n; i++) {
		const k = partOf[i];
		const item = items[k];
		if (partFrom[i] > item.id.clock) parent[i] = i - 1;
		else parent[i] = item.origin === null ? -1 : partWith(leftHolder[k], item.origin.clock);
		right[i] = item.rightOrigin === null ? n : partWith(rightHolder[k], item.rightOrigin.clock);
		if (right[i] < 0) right[i] = n;
		while (open.length > 0 && open[open.length - 1] !== parent[i]) end[/** @type {number} */ (open.pop())] = i - 1;
		if (open.length === 0) parent[i] = -1;
		open.push(i);
		const p = parent[i] < 0 ? n : parent[i];
		if (sharing[p]++ === 0) firstKid[p] = i;
		else {
			nextKid[lastKid[p]] = i;
			shared = true;
		}
		lastKid[p] = i;
	}
	if (!shared) return bound;
	for (let p = 0; p <= n; p++) {
		const m = sharing[p];
		if (m < 2) continue;
		const kids = new Int32Array(m);
		for (let j = 0, kid = firstKid[p]; j < m; j++, kid = nextKid[kid]) kids[j] = kid;
		const last = end[kids[m - 1]];
		// For each of them the one of the others that its right anchor stands
		// in or behind, which it needs to be there first, and so on from that one.
		const needs = new Int32Array(m);
		/** How many of those to its left reach each one: +1 where a reach begins, -1 behind its end. */
		const reach = new Int32Array(m + 1);
		for (let j = m - 1; j >= 0; j--) {
			const r = right[kids[j]];
			let t = m;
			if (r > kids[j] && r <= last) {
				let lo = j;
				let hi = m - 1;
				while (lo < hi) {
					const mid = (lo + hi + 1) >> 1;
					if (kids[mid] <= r) lo = mid;
					else hi = mid - 1;
				}
				if (lo > j) t = lo;
			}
			needs[j] = t < m ? 1 + needs[t] : 0;
			// It walks past the ones between it and its right anchor, and past
			// part of the one that anchor stands in.
			const to = t === m ? m - 1 : kids[t] === r ? t - 1 : t;
			if (to > j) {
				reach[j + 1]++;
				reach[to + 1]--;
			}
		}
		/** Those so far with the same right anchor, and their highest client id. @type {Map<number, [number, number]>} */
		const sameRight = new Map();
		let fromLeft = 0;
		for (let j = 0; j < m; j++) {
			fromLeft += reach[j];
			const client = items[partOf[kids[j]]].id.client;
			const same = sameRight.get(right[kids[j]]);
			// A walk ends at an item with the same anchors and a client id that is
			// not lower, and those to its left have lower ones.
			const stopped = same !== undefined && client >= same[1] ? same[0] : 0;
			if (same === undefined) sameRight.set(right[kids[j]], [1, client]);
			else {
				same[0]++;
				if (client > same[1]) same[1] = client;
			}
			// Those to its right walk past it unless it needs them, and past
			// everything behind it.
			const past = fromLeft - stopped + (m - 1 - j) - needs[j];
			if (past > 0) bound += past * (end[kids[j]] - kids[j] + 1);
		}
	}
	return bound;
}

/**
 * One admission's budget for walks along lists. `linked` is the part of the
 * steps that only followed the values of a map key to the first one. Yjs
 * compares nothing there, so a count of comparisons takes them apart.
 * @typedef {{ steps: number, limit: number, linked?: number }} ListWalk
 */

/**
 * A struct the dry run has integrated, or the document's own at some clock
 * (`docItem`). `isItem` is false for what Yjs holds as a GC struct. `struct` is
 * what the entry was read from, `left` and `right` the units it was placed
 * between; document items have neither. `above` counts the document structs of
 * the same client from this one on. `front` is what a frame put directly behind
 * the last unit of one of its own structs. `last` is false for a value of a map
 * key that another one may come behind. `depth` says how deep a container that
 * comes with the frame is nested.
 * @typedef {{
 *   client: number,
 *   clock: number,
 *   end: number,
 *   isItem: boolean,
 *   isContentType: boolean,
 *   isDeletedContent: boolean,
 *   parentInfo: { parentKey: ContainerKey, parentSub: string | null } | null,
 *   origin: AnchorId | null,
 *   rightOrigin: AnchorId | null,
 *   docItem: Y.Item | null,
 *   struct: NormalizedStruct | null,
 *   left: AnchorId | null,
 *   right: AnchorId | null,
 *   above: number,
 *   front?: AnchorId,
 *   last?: boolean,
 *   depth: number
 * }} StructEntry
 */
/**
 * What a container is known by: its type in the document, the entry of one that
 * comes with the frame, or the name of a root the document does not have yet.
 * @typedef {Y.AbstractType<any> | StructEntry | string} ContainerKey
 */

/**
 * An item of the frame, or a document item the frame splits or inserts beside,
 * cut into the parts between two splits. A link stays `undefined` as long as
 * it is the one the document has.
 * @typedef {{
 *   id: AnchorId,
 *   length: number,
 *   origin: AnchorId | null,
 *   rightOrigin: AnchorId | null,
 *   item: Y.Item | null,
 *   left: ListNode | null | undefined,
 *   right: ListNode | null | undefined
 * }} ListPart
 */
/** A document item the frame leaves alone stands for itself. @typedef {Y.Item | ListPart} ListNode */

/**
 * Both ends of a list. The last node is kept for the values of a map key only.
 * Their first one is looked up when an item needs it, `depth` values before it.
 * @typedef {{ first: ListNode | null | undefined, last: ListNode | null, depth: number }} ListEnds
 */

/**
 * The lists a frame inserts into as they look with the frame's own items in
 * place, so their order is known before anything is applied. Entries are
 * placed in integration order, by the rule of Yjs `Item.integrate`.
 * @param {(id: AnchorId) => Y.Item | StructEntry | null} holderOf the document item or frame entry with that unit
 * @param {(entry: StructEntry) => Y.AbstractType | null} container the document type the entry is in
 * @param {ListWalk} walk charged for the places looked up
 * @param {ListWalk} pairWalk charged for the order of two anchors
 * @param {number} coveredCost what an item behind units Yjs holds is charged on top
 */
function createListOrder(holderOf, container, walk, pairWalk, coveredCost) {
	/** @type {Map<Y.Item | StructEntry, ListPart[]>} in clock order */
	const partsOf = new Map();
	/** @type {Map<any, Map<string | null, ListEnds>>} */
	const ends = new Map();
	/** Comparisons for items that do not go directly in front of the one their writer put there before. */
	let single = 0;

	/** @param {Y.Item} item */
	function partsFor(item) {
		let parts = partsOf.get(item);
		if (parts === undefined) {
			parts = [{ id: item.id, length: item.length, origin: item.origin, rightOrigin: item.rightOrigin, item, left: undefined, right: undefined }];
			partsOf.set(item, parts);
		}
		return parts;
	}

	/** @param {ListNode | null} node @returns {ListNode | null} the part a document item starts with, if it has parts */
	function startOf(node) {
		return node instanceof Y.Item ? partsOf.get(node)?.[0] ?? node : node;
	}

	/** @param {ListNode | null} node @returns {ListNode | null} */
	function endOf(node) {
		return node instanceof Y.Item ? partsOf.get(node)?.at(-1) ?? node : node;
	}

	/** @param {ListNode} node @returns {ListNode | null} */
	function rightOf(node) {
		if (node instanceof Y.Item) return startOf(node.right);
		return node.right !== undefined ? node.right : startOf(/** @type {Y.Item} */ (node.item).right);
	}

	/** @param {ListNode} node @returns {ListNode | null} */
	function leftOf(node) {
		if (node instanceof Y.Item) return endOf(node.left);
		return node.left !== undefined ? node.left : endOf(/** @type {Y.Item} */ (node.item).left);
	}

	/** @param {ListPart[]} parts @param {number} clock */
	function indexAt(parts, clock) {
		let lo = 0;
		let hi = parts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (parts[mid].id.clock <= clock) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	}

	/** @param {AnchorId} id @returns {ListNode | null} */
	function nodeWith(id) {
		const holder = holderOf(id);
		if (holder === null) return null;
		const parts = partsOf.get(holder);
		if (parts !== undefined) return parts[indexAt(parts, id.clock)];
		return holder instanceof Y.Item ? holder : null;
	}

	/**
	 * The node that ends with the unit (`atEnd`) or starts with it, split off
	 * where needed. A split leaves the earlier units to the part it cuts.
	 * @param {AnchorId} id @param {boolean} atEnd @returns {ListNode | null}
	 */
	function nodeAt(id, atEnd) {
		let node = nodeWith(id);
		if (node === null) return null;
		const at = atEnd ? id.clock + 1 : id.clock;
		const before = at - node.id.clock;
		if (before === 0 || before === node.length) return node;
		const holder = /** @type {Y.Item | StructEntry} */ (holderOf(id));
		if (node instanceof Y.Item) node = partsFor(node)[0];
		const parts = /** @type {ListPart[]} */ (partsOf.get(holder));
		/** @type {ListPart} */
		const tail = { ...node, id: { client: id.client, clock: at }, length: node.length - before, origin: { client: id.client, clock: at - 1 }, left: node };
		if (node.right) /** @type {ListPart} */ (node.right).left = tail;
		node.length = before;
		node.right = tail;
		parts.splice(indexAt(parts, id.clock) + 1, 0, tail);
		return atEnd ? node : tail;
	}

	/** @param {StructEntry} entry */
	function endsOf(entry) {
		const { parentKey, parentSub } = entry.parentInfo;
		let bySub = ends.get(parentKey);
		if (bySub === undefined) ends.set(parentKey, bySub = new Map());
		let list = bySub.get(parentSub);
		if (list === undefined) {
			const type = container(entry);
			const last = type !== null && parentSub !== null ? type._map.get(parentSub) ?? null : null;
			list = { first: last !== null ? undefined : type !== null && parentSub === null ? type._start : null, last, depth: 0 };
			bySub.set(parentSub, list);
		}
		return list;
	}

	/** @param {ListEnds} list */
	function lastOf(list) {
		let node = /** @type {ListNode} */ (endOf(list.last));
		// A split leaves the later units to a new part.
		for (let next = rightOf(node); next !== null; next = rightOf(next)) node = next;
		return node;
	}

	/**
	 * The first node of a list, or undefined when the budget does not reach it.
	 * Yjs walks to the first value of a map key from the last one, again for
	 * every item it inserts there without an origin.
	 * @param {ListEnds} list
	 */
	function firstOf(list) {
		if (list.first !== undefined) {
			walk.steps += list.depth;
			if (walk.linked !== undefined) walk.linked += list.depth;
			return list.depth > 0 && walk.steps > walk.limit ? undefined : startOf(list.first);
		}
		let node = lastOf(list);
		let depth = 0;
		for (let before = leftOf(node); before !== null; before = leftOf(node)) {
			if (++walk.steps > walk.limit) return undefined;
			depth++;
			node = before;
		}
		if (walk.linked !== undefined) walk.linked += depth;
		list.depth = depth;
		return list.first = node;
	}

	return {
		/**
		 * Whether some state had these two units next to each other: `left`
		 * lies left of `right` and neither item's own other anchor between them.
		 * @param {AnchorId} left @param {AnchorId} right
		 * @param {AnchorId | null} rightOfLeft @param {AnchorId | null} leftOfRight
		 */
		ordered(left, right, rightOfLeft, leftOfRight) {
			const cut = () => [
				nodeAt(right, false),
				nodeAt(left, true),
				rightOfLeft === null ? null : nodeAt(rightOfLeft, false),
				leftOfRight === null ? null : nodeAt(leftOfRight, true)
			];
			// One cut can split the node another one found. After all four the
			// nodes stay as they are.
			cut();
			const [to, from, avoidA, avoidB] = cut();
			if (from === null || to === null || from === to) return false;
			let cur = rightOf(from);
			if (cur === to) return true;
			let back = leftOf(from);
			for (; cur !== null; cur = rightOf(cur)) {
				if (++pairWalk.steps > pairWalk.limit) return false;
				if (cur === to) return true;
				if (cur === avoidA || cur === avoidB || back === to) return false;
				if (back !== null) back = leftOf(back);
			}
			return false;
		},

		/**
		 * Put an entry of the frame into its list where Yjs puts it. Once the
		 * budget is spent, a second one of the same size is there for items
		 * whose place does not follow from the item before, and past that they
		 * go next to their own anchor. Sets `left` and `right` to the
		 * neighbours the entry gets.
		 * @param {StructEntry} entry
		 * @param {boolean} covered Yjs holds its first units and keeps it behind them
		 * @returns {boolean} false if the budget ran out
		 */
		place(entry, covered) {
			const { origin, rightOrigin, client } = entry;
			const keyed = entry.parentInfo.parentSub !== null;
			const list = endsOf(entry);
			const cut = rightOrigin === null ? null : nodeAt(rightOrigin, false);
			const start = origin === null ? null : nodeAt(origin, true);
			// The second cut can split the item the first one found whole.
			const stop = startOf(cut);
			let left = start;
			// A value of a key that names no left anchor always costs the way to
			// the first one, also when it names that one as its right anchor and
			// nothing lies between: Yjs still follows the key to link it.
			let cur = start !== null ? rightOf(start) : !keyed && stop !== null && leftOf(stop) === null ? stop : firstOf(list);
			let fits = cur !== undefined;
			let found = fits;
			// Its writer put it in front of an own item of the frame with the same
			// left anchor. Yjs compares both alike, so it goes there directly.
			const follows = !covered && stop !== null && !(stop instanceof Y.Item) && stop.item === null &&
				stop.id.client === client && sameId(stop.origin, origin);
			/** @type {Map<ListNode, number> | null} nodes met so far, numbered */
			let met = null;
			let count = 0;
			/** How many of them lie left of the item by now. */
			let passed = 0;
			for (; cur && cur !== stop; cur = rightOf(cur)) {
				if (++walk.steps > walk.limit) fits = false;
				if (covered || follows ? !fits : ++single > walk.limit) {
					found = false;
					break;
				}
				if (met === null) met = new Map();
				met.set(cur, ++count);
				if (sameId(origin, cur.origin)) {
					if (cur.id.client < client) {
						left = cur;
						passed = count;
					} else if (sameId(rightOrigin, cur.rightOrigin)) break;
				} else {
					const before = cur.origin === null ? null : nodeWith(cur.origin);
					const at = before === null ? undefined : met.get(before);
					if (at === undefined) break;
					if (at <= passed) {
						left = cur;
						passed = count;
					}
				}
			}
			if (covered && left !== start) {
				// It cannot get the neighbours there as anchors, so Yjs may have
				// to find this place again among other items of the frame.
				walk.steps += coveredCost;
				if (walk.steps > walk.limit) fits = false;
			}
			if (covered ? !fits : !found) {
				left = follows ? leftOf(stop) : start !== null ? start : stop !== null ? leftOf(stop) : keyed ? lastOf(list) : null;
				// In front of the first value of its key it would have no left
				// neighbour again, and every replica would walk the key for it.
				// Behind that value it is as dead as in front of it.
				if (left === null && keyed && stop !== null && rightOf(stop) !== null) left = stop;
			}
			const right = left !== null ? rightOf(left) : stop !== null && leftOf(stop) === null ? stop : startOf(list.first ?? null);
			entry.left = left === null ? null : { client: left.id.client, clock: left.id.clock + left.length - 1 };
			entry.right = right === null ? null : right.id;
			/** @type {ListPart} */
			const node = {
				id: { client, clock: entry.clock }, length: entry.end - entry.clock,
				origin: entry.origin, rightOrigin: entry.rightOrigin, item: null, left, right
			};
			partsOf.set(entry, [node]);
			if (left !== null) node.left = insertBeside(left, node, true);
			else if (list.first !== undefined) list.first = node;
			if (right !== null) node.right = insertBeside(right, node, false);
			if (keyed) {
				if (right === null) list.last = node;
				if (list.first !== undefined) list.depth++;
			}
			return fits;
		}
	};

	/** @param {ListNode} beside @param {ListPart} node @param {boolean} after */
	function insertBeside(beside, node, after) {
		const part = beside instanceof Y.Item ? partsFor(beside)[0] : beside;
		if (after) part.right = node;
		else part.left = node;
		return part;
	}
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

/** Whether none of these sorted delete items reaches into `[start, end)`. @param {Array<{ clock: number, len: number }> | undefined} ds @param {number} start @param {number} end */
function isRangeUntouched(ds, start, end) {
	return (ds?.[firstDeleteEndingAfter(ds, start)]?.clock ?? Infinity) >= end;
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
			isDeletedContent: s.content instanceof Y.ContentDeleted,
			content: s.content,
			contentClock: clock
		});
	}
	return byClient;
}

/**
 * Merge two per-client struct lists mirroring Yjs `mergeUpdatesV2`: sort by
 * clock ascending, discard consistent duplicates covered by an earlier struct,
 * slice consistent partially overlapping entries with origin pointing to the
 * previous end, and return `null` on equivocating overlaps (conflicting kind,
 * parent or anchors).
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
				} else if (!sameId(s.origin, { client: s.client, clock: s.clock - 1 }) || !sameId(s.rightOrigin, prev.rightOrigin)) {
					return null;
				}
			}
			if (end <= prevEnd) continue;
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
					isDeletedContent: s.isDeletedContent,
					content: s.content,
					contentClock: s.contentClock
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
 * How an update changes the size of the encoded document, apart from its own
 * bytes: at most `adds` for what it makes longer, at least `frees` for the
 * content that goes, and `known` for the deletes in it that change nothing now,
 * because they were made before or have to wait. A deleted item is never longer
 * than the live one, whatever it held.
 * @typedef {{ adds: number, frees: number, known: number }} SizeChange
 */

/** @param {{ client: number, clock: number } | null} id */
function idBytes(id) {
	return id === null ? 0 : varUintLen(id.client) + varUintLen(id.clock);
}

/**
 * What an item in a container takes to say where it is: its anchors, or the
 * container and the key.
 * @param {{ client: number, clock: number } | null} origin
 * @param {{ client: number, clock: number } | null} rightOrigin
 * @param {{ client: number, clock: number }} container
 * @param {string | null} key
 */
function placeBytes(origin, rightOrigin, container, key) {
	if (origin !== null || rightOrigin !== null) return idBytes(origin) + idBytes(rightOrigin);
	return 1 + idBytes(container) + (key === null ? 0 : 1 + Buffer.byteLength(key, 'utf8'));
}

/**
 * What it takes to cut an item in two: the second part names the first one, its
 * right anchor and a length of its own, and a character that is cut becomes two
 * that take a byte more each.
 * @param {{ client: number, clock: number }} at the first unit of the second part
 * @param {{ client: number, clock: number } | null} rightOrigin
 * @param {number} length of the whole item
 */
function cutBytes(at, rightOrigin, length) {
	return 5 + idBytes(at) + idBytes(rightOrigin) + varUintLen(length);
}

/**
 * How much longer the counts in a document can get for one update. Whatever
 * else its clients and items need is in the update as well.
 */
const HEADER_BYTES = 8;

/** An entry in the delete set, with a client of its own. @param {number} client @param {number} clock @param {number} len */
function deleteBytes(client, clock, len) {
	return 1 + varUintLen(client) + varUintLen(clock) + varUintLen(len);
}

/**
 * What is saved at least when these units of a content are deleted. Yjs keeps
 * their number.
 * @param {Y.Item['content']} content
 * @param {number} from @param {number} to
 */
function freedBytes(content, from, to) {
	if (content instanceof Y.ContentString) return Buffer.byteLength(content.str.slice(from, to), 'utf8');
	if (content instanceof Y.ContentJSON) return to - from;
	if (content instanceof Y.ContentBinary) return content.content.length;
	if (content instanceof Y.ContentType) return content.type.nodeName?.length ?? 0;
	if (content instanceof Y.ContentAny) {
		let bytes = 0;
		for (let i = from; i < to; i++) {
			const value = content.arr[i];
			if (typeof value === 'string') bytes += 2 + Buffer.byteLength(value, 'utf8');
			else if (value === null || typeof value !== 'object') bytes++;
			else {
				const encoder = new Y.UpdateEncoderV1();
				encoder.writeAny(value);
				bytes += encoder.toUint8Array().length;
			}
		}
		return bytes;
	}
	const encoder = new Y.UpdateEncoderV1();
	content.write(encoder, 0);
	return encoder.toUint8Array().length - 1;
}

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
 * nine bytes); a client without one yet gets it with a struct, and the charge
 * for that covers the Skip too. Spare eight bytes cover growth of the client
 * count. A pending
 * struct that starts inside the integrated run is dropped or sliced by the
 * merge, and a slice can re-encode one struct per side with a new left
 * origin (two safe varuints): 32 bytes per such struct. A merged delete set
 * is the union of both range lists, where shared client headers and
 * coalesced ranges only shrink it, with eight more spare bytes. The raw
 * buffers are retained as well and count once more. The charge holds for
 * any later integrated history while both buffers stay untouched and no
 * client clock moves past its lowest pending struct, so no new struct
 * starts inside the integrated run.
 * @param {import('yjs').Doc['store']} store
 * @param {Uint8Array | null} [structs] `pendingStructs.update` (V2)
 * @param {Uint8Array | null} [deletes] `pendingDs` (V2)
 */
function waitingBytesOf(store, structs = store.pendingStructs?.update ?? null, deletes = store.pendingDs) {
	let charge = 0;
	if (structs !== null) {
		let inside = 0;
		const behind = new Set();
		for (const struct of Y.decodeUpdateV2(structs).structs) {
			if (struct instanceof Y.Skip) continue;
			const known = Y.getState(store, struct.id.client);
			if (known > 0) behind.add(struct.id.client);
			if (struct.id.clock < known) inside++;
		}
		charge += Y.convertUpdateFormatV2ToV1(structs).byteLength + behind.size * 9 + 8 + inside * 32 + structs.byteLength;
	}
	if (deletes !== null) {
		charge += Y.convertUpdateFormatV2ToV1(deletes).byteLength + 8 + deletes.byteLength;
	}
	return charge;
}

const INVALID_UPDATE_ANALYSIS = Object.freeze({ valid: false, noop: false, createsPending: false, touchesPending: false });

/** @param {number} copies @param {number} limit */
function tooManyCopies(copies, limit) {
	return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit, actual: Math.ceil(copies) };
}

const EMPTY_UPDATE_ANALYSIS = Object.freeze({ valid: true, noop: true, createsPending: false, touchesPending: false });

const SINGLE_ITEM_ANALYSIS = Object.freeze({ valid: true, noop: false, createsPending: false, touchesPending: false });

/** The type with this key if the document has it. @param {ContainerKey} parentKey @returns {Y.AbstractType<any> | null} */
function typeOf(parentKey) {
	return parentKey instanceof Y.AbstractType ? parentKey : null;
}

/**
 * Count what containers take with them that an update deletes. An editor names
 * every item in them, and what is named was counted there. Anything else gets
 * an entry in the delete set. With garbage collection Yjs keeps the number of
 * units of every item in them and nothing else. Nothing is counted for
 * containers nested deeper than Yjs can delete.
 * @param {Map<ContainerKey, SizeChange>} goes takes the containers in these, with what each counts towards
 * @param {Map<number, Array<{ clock: number, len: number }>>} named the deletes of the update
 * @param {Y.Doc} doc
 * @returns {number} how deep they are nested in each other
 */
function countContainers(goes, named, doc) {
	/** @param {Y.AbstractType<any>} type @param {(item: Y.Item, size: SizeChange) => void} visit @param {SizeChange} size */
	const visitItems = (type, visit, size) => {
		for (let item = type._start; item !== null; item = item.right) visit(item, size);
		for (const value of type._map.values()) for (let item = value; item !== null; item = item.left) visit(item, size);
	};
	// A Map takes in what is added while it is walked, so each one is read once.
	for (const [type, size] of goes) if (type instanceof Y.AbstractType) visitItems(type, ({ deleted, content }) => {
		if (!deleted && content instanceof Y.ContentType && !goes.has(content.type)) goes.set(content.type, size);
	}, size);
	let deepest = 0;
	/** @type {Map<Y.AbstractType<any>, number>} */
	const depths = new Map();
	for (const type of goes.keys()) {
		if (!(type instanceof Y.AbstractType)) continue;
		const path = [];
		let above = type;
		for (; goes.has(above) && !depths.has(above); above = /** @type {any} */ (above._item).parent) path.push(above);
		let depth = depths.get(above) ?? 0;
		while (path.length > 0) depths.set(path.pop(), ++depth);
		deepest = Math.max(deepest, depth);
	}
	if (deepest > MAX_ANY_DEPTH) return deepest;
	for (const [type, size] of goes) {
		if (!(type instanceof Y.AbstractType)) continue;
		/** The units counted last. One entry holds all that follow each other. */
		let of = -1;
		let from = 0;
		let to = 0;
		visitItems(type, ({ id: { client, clock }, length, deleted, content, origin, rightOrigin, parentSub }) => {
			if (doc.gc) size.frees += placeBytes(origin, rightOrigin, type._item.id, parentSub);
			if (deleted) return;
			const ranges = named.get(client);
			const end = clock + length;
			if (isRangeCoveredByDeletes(ranges, undefined, clock, end)) return;
			if (doc.gc && isRangeUntouched(ranges, clock, end)) size.frees += freedBytes(content, 0, length);
			if (client === of && (clock === to || end === from)) {
				size.adds += varUintLen(to - from + length) - varUintLen(to - from);
				if (clock === to) to = end;
				else from = clock;
				return;
			}
			size.adds += deleteBytes(client, clock, length);
			[of, from, to] = [client, clock, end];
		}, size);
	}
	return deepest;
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

/**
 * A map entry overwritten by a single ContentAny value. Its only anchor
 * and only deletion must name the same live value. A concurrent write,
 * a container, or an edit that can release another needs the full check.
 * @param {Uint8Array} u8
 * @param {{ pos: number }} state
 * @param {Y.Doc} doc
 */
function mapValueGrowth(u8, state, doc) {
	if (doc.store.pendingStructs || doc.store.pendingDs) return 0;
	const client = readStrictVarUint(u8, state);
	const clock = readStrictVarUint(u8, state);
	if (client < 0 || clock < 0 || u8[state.pos++] !== 1 || !skipAny(u8, state)) return 0;
	// One client, one range, one unit. No other deletions or trailing bytes.
	if (u8[state.pos++] !== 1 || readStrictVarUint(u8, state) !== client || u8[state.pos++] !== 1 ||
		readStrictVarUint(u8, state) !== clock || u8[state.pos++] !== 1 || state.pos !== u8.length) return 0;
	const value = getDocItem(doc, { client, clock });
	if (value === null || value.length !== 1 || value.parentSub === null || value.right !== null ||
		!(value.content instanceof Y.ContentAny) || value.deleted ||
		!(value.parent instanceof Y.AbstractType) || value.parent._map.get(value.parentSub) !== value || isTypeOrAncestorDeleted(value.parent)) return 0;
	return u8.length + HEADER_BYTES - (doc.gc ? freedBytes(value.content, 0, 1) : 0);
}

/** Items between the anchors of a text insert that are not worth the general scanner, never more than the smallest comparison budget. */
const MAX_TEXT_INSERT_RIVALS = 64;

/**
 * Validate the complete V1 encoding of one map replacement or text insert.
 * Text anchors must be integrated in the same list and have been neighbours
 * there, with few items or none between them by now.
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @returns {number} upper bound on the size change, or 0 to use the general scanner
 */
function singleItemGrowth(u8, doc) {
	// Exactly one client section and one struct.
	if (u8[0] !== 1 || u8[1] !== 1) return 0;
	const state = { pos: 2, clock: -1 };
	const client = readStrictVarUint(u8, state);
	const clock = readStrictVarUint(u8, state);
	if (client < 0 || clock < 0 || clock !== Y.getState(doc.store, client)) return 0;
	const info = u8[state.pos++];
	// ContentAny with a key, a left anchor and no right anchor.
	if (info === (128 | 32 | 8) && Number.isSafeInteger(clock + 1)) return mapValueGrowth(u8, state, doc);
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
	const neighbours = lItem !== null && lItem === rItem
		? lClock + 1 === rClock
		: (lItem !== null ? lClock === lItem.id.clock + lItem.length - 1 && lItem.right === rItem : rItem.left === null) &&
			(rItem === null || rClock === rItem.id.clock);
	if (!neighbours) {
		// What others typed at the same place arrived first. The later one of two
		// neighbours names the other one.
		const left = lItem && { client: lItem.id.client, clock: lClock };
		const right = rItem && { client: rItem.id.client, clock: rClock };
		const leftOfRight = rItem && rClock > rItem.id.clock ? { client: rItem.id.client, clock: rClock - 1 } : rItem?.origin ?? null;
		if (!(lItem !== null && sameId(lItem.rightOrigin, right)) && !(rItem !== null && sameId(leftOfRight, left))) return 0;
		let between = lItem !== null ? lItem.right : rItem.parent._start;
		for (let steps = 0; between !== rItem; between = between.right) if (between === null || ++steps > MAX_TEXT_INSERT_RIVALS) return 0;
	}
	const parent = lItem !== null ? lItem.parent : rItem.parent;
	if (isTypeOrAncestorDeleted(parent)) return 0;
	const length = readStrictVarUint(u8, state);
	const end = state.pos + length;
	// The UTF-16 clock advance cannot exceed the valid UTF-8 byte length.
	// The only byte after the string is the zero DeleteSet client count.
	if (length <= 0 || !Number.isSafeInteger(clock + length) || end !== u8.length - 1 || u8[end] !== 0) return 0;
	const { pendingStructs, pendingDs } = doc.store;
	if (pendingStructs || pendingDs) {
		// Nothing held back may wait for these clocks or hold them itself.
		/** @param {Map<number, number> | null} floor */
		const reaches = (floor) => floor === null || clock + length > (floor.get(client) ?? Infinity);
		if (pendingStructs && (reaches(pendingStructs.missing) || reaches(pendingFloor(pendingStructs.update, false)))) return 0;
		if (pendingDs && reaches(pendingFloor(pendingDs, true))) return 0;
	}
	const validUtf8 = length === 1 ? u8[state.pos] < 128 : isUtf8(u8.subarray(state.pos, end));
	if (!validUtf8) return 0;
	// Typed on behind the same author's text, it becomes one item with that.
	if (neighbours && lItem !== null && lItem.id.client === client && lClock === clock - 1 && lItem.content instanceof Y.ContentString &&
		!lItem.deleted && sameId(lItem.rightOrigin, rItem && { client: rItem.id.client, clock: rClock })) return length + varUintLen(length);
	return u8.length + HEADER_BYTES +
		(lItem !== null && lClock < lItem.id.clock + lItem.length - 1 ? cutBytes({ client: lItem.id.client, clock: lClock + 1 }, lItem.rightOrigin, lItem.length) : 0) +
		(rItem !== null && rItem !== lItem && rClock > rItem.id.clock ? cutBytes({ client: rItem.id.client, clock: rClock }, rItem.rightOrigin, rItem.length) : 0);
}

/**
 * Units that are deleted here and that an update deletes once more. An editor
 * whose undo restored several values of one map key holds them in one item,
 * where everyone else got all but the last one deleted. Once the last one is
 * deleted there, or an insert splits the item, the others would stay behind a
 * deleted value, and Yjs fails on that when the map is deleted. Another value
 * after the last one needs no help: it deletes the whole item.
 * @typedef {{ client: number, clock: number, len: number }} DeleteRange
 */

/**
 * Read a frame's delete ranges against the replica: whether some reach clocks
 * it lacks and have to wait, whether something goes that is there or comes with
 * the frame, and what that changes in the size of the document. A range is read
 * to its end, as Yjs reads it to apply it.
 * @param {Map<number, Array<{ clock: number, len: number }>>} dsClients
 * @param {Y.Doc} doc
 * @param {(client: number) => number} afterClockOf a client's clock once the frame's structs integrate
 * @param {StructEntry[] | null} placed the items of the frame that integrate, null for a frame without structs
 * @param {Map<number, StructEntry[]> | null} brought what the frame integrates, by client in clock order
 * @param {SizeChange} size
 * @param {Map<ContainerKey, SizeChange>} goes takes the containers that go
 */
function readDeletes(dsClients, doc, afterClockOf, placed, brought, size, goes) {
	let createsPending = false;
	let pendingRanges = 0;
	let deletes = false;
	// Live items the ranges actually delete, counted on the walk this function
	// already makes. A single wide range over many of them is what Yjs merges in
	// quadratic time, so the count decides the one-pass path (WIDE_DELETE_ITEMS).
	let reached = 0;
	/** @type {DeleteRange[] | null} see `DeleteRange` */
	let extraDeletes = null;
	/** @type {Set<string> | null} */
	let overwritten = null;
	for (const [client, ranges] of dsClients) {
		const baseClock = Y.getState(doc.store, client);
		const afterClock = afterClockOf(client);
		const existing = doc.store.clients.get(client);
		const own = brought?.get(client);
		for (const { clock, len } of ranges) {
			const end = Math.min(clock + len, afterClock);
			if (clock + len > afterClock) { createsPending = true; pendingRanges++; }
			let changes = false;
			if (clock < baseClock) {
				let index = Y.findIndexSS(existing, clock);
				const value = existing[index];
				if (value instanceof Y.Item && value.parentSub !== null && !value.deleted && value.id.clock === clock) {
					const before = value.left;
					if (before !== null && before.deleted && before.id.client === client && before.id.clock + before.length === clock) {
						// A new value that waits for another struct deletes nothing yet.
						let replaced;
						if (placed === null || placed.length === 0) {
							replaced = false;
						} else if (placed.length === 1) {
							replaced = !placed[0].isDeletedContent && sameId(placed[0].origin, value.lastId);
						} else {
							overwritten ??= new Set(placed.map((entry) => !entry.isDeletedContent && entry.origin !== null ? entry.origin.client + ':' + entry.origin.clock : ''));
							replaced = overwritten.has(client + ':' + (value.id.clock + value.length - 1));
						}
						if (!replaced) {
							(extraDeletes ??= []).push({ client, clock: before.id.clock, len: before.length });
						}
					}
				}
				for (; index < existing.length && existing[index].id.clock < end; index++) {
					const item = existing[index];
					if (item.deleted) continue;
					reached++;
					changes = true;
					const { id, length, content, rightOrigin } = /** @type {Y.Item} */ (item);
					const from = Math.max(clock - id.clock, 0);
					const to = Math.min(end - id.clock, length);
					if (from > 0) size.adds += cutBytes({ client, clock }, rightOrigin, length);
					if (to < length) size.adds += cutBytes({ client, clock: end }, rightOrigin, length);
					if (doc.gc) size.frees += freedBytes(content, from, to);
					if (content instanceof Y.ContentType) goes.set(content.type, size);
				}
			}
			if (own !== undefined && end > baseClock) {
				changes = true;
				for (let i = entryEndingAfter(own, clock); i < own.length && own[i].clock < end; i++) {
					const entry = own[i];
					if (!entry.isItem || entry.isDeletedContent) continue;
					// A frame that brings structs and deletes them in the same update
					// reaches them here, not through the store, so count them too or a
					// brought list built in pairs would stall the same way.
					reached++;
					for (const at of [clock, end]) if (at > entry.clock && at < entry.end) size.adds += cutBytes({ client, clock: at }, entry.rightOrigin, entry.end - entry.clock);
					if (entry.isContentType) goes.set(entry, size);
					const { content, contentClock } = /** @type {NormalizedStruct} */ (entry.struct);
					if (doc.gc) size.frees += freedBytes(content, Math.max(clock, entry.clock) - contentClock, Math.min(end, entry.end) - contentClock);
				}
			}
			if (changes) deletes = true;
			else size.known += varUintLen(clock) + varUintLen(len);
		}
	}
	return { createsPending, pendingRanges, deletes, extraDeletes, reached };
}

/** Index of the first of these entries, in clock order, that ends after `clock`. @param {StructEntry[]} entries @param {number} clock */
function entryEndingAfter(entries, clock) {
	let lo = 0;
	let hi = entries.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (entries[mid].end <= clock) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** An update that deletes containers nested deeper than Yjs can delete. @param {number} depth */
function tooDeepToDelete(depth) {
	return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: MAX_ANY_DEPTH, actual: depth };
}

/**
 * What Yjs copies to cut the items of a document at both ends of these sorted
 * ranges. Each cut leaves the later units to a new struct, and the ones above
 * it move up in the list of its client, eight about as fast as one value.
 * @param {Map<number, Array<{ clock: number, len: number }>>} dsClients
 * @param {Y.Doc} doc
 * @param {Map<any, number[]> | null} cutsOf where the update's own items cut others before
 */
function copiesForDeletes(dsClients, doc, cutsOf) {
	let copies = 0;
	for (const [client, ranges] of dsClients) {
		const known = Y.getState(doc.store, client);
		const structs = doc.store.clients.get(client);
		let above = 0;
		/** @type {Y.Item | Y.GC | null} */
		let item = null;
		/** Where the part to cut starts. */
		let from = 0;
		/** @type {number[] | undefined} */
		let cuts;
		let next = 0;
		for (const { clock, len } of ranges) {
			if (clock >= known) break;
			for (const at of [clock, clock + len]) {
				if (at >= known) break;
				if (item === null || at >= item.id.clock + item.length) {
					const index = Y.findIndexSS(structs, at);
					item = structs[index];
					from = item.id.clock;
					above = structs.length - index;
					cuts = cutsOf?.get(item)?.sort((a, b) => a - b);
					next = 0;
				}
				while (cuts !== undefined && cuts[next] <= at) from = Math.max(from, cuts[next++]);
				if (item.deleted || at <= from) continue;
				copies += above / 8 + copiesForCut(item.content, at - item.id.clock, (cuts?.[next] ?? item.id.clock + item.length) - from);
				from = at;
			}
		}
	}
	return copies;
}

/**
 * Analyze a frame that carries only deletes, the shape of an honest delete,
 * without decoding it through Yjs or dry-running structs. Only while the
 * replica holds no pending structs or deletes, and only for a delete set the
 * general analysis would read the same way; otherwise returns null and the
 * general analysis runs. The answer is the one the general analysis gives.
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @param {number} maxCopies
 */
function analyzeDeleteOnly(u8, doc, maxCopies) {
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
	if (maxCopies < Infinity && numDeleteRanges > FEW_PLACES) {
		const copies = copiesForDeletes(dsClients, doc, null);
		if (copies > maxCopies) return tooManyCopies(copies, maxCopies);
	}
	/** @type {SizeChange} */
	const size = { adds: 0, frees: 0, known: 0 };
	/** @type {Map<Y.AbstractType<any> | string, SizeChange>} */
	const goes = new Map();
	const dels = readDeletes(dsClients, doc, (client) => Y.getState(doc.store, client), null, null, size, goes);
	const depth = goes.size > 0 ? countContainers(goes, dsClients, doc) : 0;
	if (depth > MAX_ANY_DEPTH) return tooDeepToDelete(depth);
	// A single map delete can only gain the contiguous tombstone on its
	// left. Write that one wider range directly, without merging two frames.
	let deleteBytes;
	if (numDeleteRanges === 1 && dels.extraDeletes) {
		const { client, clock, len } = dels.extraDeletes[0];
		const out = new Uint8Array(27); // Three counts and three safe varuints.
		out[1] = 1;
		let pos = writeVarUint(out, 2, client);
		out[pos++] = 1;
		pos = writeVarUint(out, pos, clock);
		pos = writeVarUint(out, pos, len + dsClients.get(client)[0].len);
		deleteBytes = out.subarray(0, pos);
		dels.extraDeletes = null;
	}
	return {
		valid: true,
		noop: !dels.createsPending && !dels.deletes,
		createsPending: dels.createsPending,
		pendingRanges: dels.pendingRanges,
		touchesPending: false,
		size: dels.deletes ? size : null,
		manyDeletes: numDeleteRanges > FEW_PLACES || dels.reached > WIDE_DELETE_ITEMS,
		newRoots: null,
		extraDeletes: dels.extraDeletes,
		deleteBytes
	};
}

/**
 * Fully decode, structurally validate, and classify an inbound Yjs v1 update
 * BEFORE applying it to the authoritative `Y.Doc`, including a read-only
 * dry-run of struct integration and any triggered `pendingStructs` retry.
 *
 * Also reports whether the update is a guaranteed no-op (`noop`), whether it
 * would create unintegrated pending structs/deletes (`createsPending`),
 * whether applying it would retry, apply or reach past retained pending
 * structs/deletes (`touchesPending`), whether parked structs still wait after
 * it (`stillWaits`), and how it changes the size of the document (`size`, null
 * when it changes nothing but what waits).
 *
 * Yjs can place an item whose anchors are out of order, or skip an anchor of
 * the items holding them, differently live and from stored state.
 * Y.UndoManager emits such items when it restores content. The analysis finds
 * new anchors for them (`repairs`), which every replica orders alike. A client
 * update also gets new anchors when Yjs would have to compare too many items
 * for it. `analyzeAndRepair` admits the repaired frame in place of this one.
 *
 * A struct Yjs could never integrate becomes a GC struct there. It does not
 * fail the rest of the frame: an editor uploads everything its replica holds,
 * foreign structs included, together with its own work.
 *
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @param {AdmissionLimits} [limits]
 * @param {Set<string> | null} [knownRoots] root names the document already holds
 * @param {boolean} [repaired] the frame is a repaired one: fail for what `repairs` would have to change
 * @param {boolean} [accepted] an authority accepted these structs before: a stored snapshot, or a relayed update
 * @param {boolean} [last] nothing more is tried: anchors of accepted structs that are still out of order stand
 * @param {boolean} [shaped] the runs of values in the frame are in the parts they end up in
 * @returns {{
 *   valid: boolean,
 *   runs?: FrameRuns | null,
 *   cuts?: Map<number, number[]> | null,
 *   repairs?: FrameRepairs,
 *   crowded?: 'own' | 'parked' | null,
 *   neighbours?: (own: boolean) => FrameRepairs,
 *   released?: ReleasedRange | null,
 *   contradicted?: Map<number, number>,
 *   tooDeep?: boolean,
 *   shared?: Map<number, number> | null,
 *   covered?: Map<number, number> | null,
 *   noop: boolean,
 *   createsPending: boolean,
 *   touchesPending: boolean,
 *   waiting?: Map<number, number> | null,
 *   missing?: Map<number, number> | null,
 *   stillWaits?: boolean,
 *   size?: SizeChange | null,
 *   compared?: number,
 *   manyDeletes?: boolean,
 *   deleteBytes?: Uint8Array,
 *   extraDeletes?: DeleteRange[] | null
 * }}
 */
function analyzeUpdate(u8, doc, limits = undefined, knownRoots = null, repaired = false, accepted = false, last = false, shaped = false) {
	// Canonical empty Yjs v1 update (`numClients = 0, numDsClients = 0`).
	if (u8.length === 2 && u8[0] === 0 && u8[1] === 0) return EMPTY_UPDATE_ANALYSIS;
	const maxSamePos = limits?.maxSamePositionInserts ?? Infinity;
	const checkSamePos = Number.isFinite(maxSamePos);
	const maxCopies = limits?.maxUpdateCopies ?? Infinity;
	// A client may delete clocks it has not created yet; those deletes wait in
	// pendingDs. Unbounded, they pile up until the client's own later run is
	// charged past the copy limit on every sync - the run is one pass here but
	// per-cut for every browser that applies it, so the copy limit must stand.
	// Bound the waiting deletes instead. Trusted sources (cluster, stored) omit it.
	const maxWaitingDeletes = limits?.maxWaitingDeletes ?? Infinity;
	const deleteOnly = analyzeDeleteOnly(u8, doc, maxCopies);
	if (deleteOnly !== null) {
		if (deleteOnly.valid && deleteOnly.pendingRanges > maxWaitingDeletes) return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxWaitingDeletes, actual: deleteOnly.pendingRanges };
		return deleteOnly;
	}
	const scan = scanUpdateV1(u8, limits, doc, knownRoots);
	if (!scan.ok) {
		if (scan.refusalCode) {
			return { ...INVALID_UPDATE_ANALYSIS, refusalCode: scan.refusalCode, limit: scan.limit, actual: scan.actual };
		}
		return scan.tooDeep ? { ...INVALID_UPDATE_ANALYSIS, tooDeep: true } : INVALID_UPDATE_ANALYSIS;
	}
	// Every walk along a list during this admission draws on one step budget,
	// so the cost of a frame never depends on how long the lists it anchors
	// into are.
	/** @type {ListWalk} */
	const walk = { steps: 0, limit: checkSamePos ? maxSamePos * 64 : Infinity, linked: 0 };
	let decoded;
	try {
		decoded = Y.decodeUpdate(u8);
	} catch {
		return INVALID_UPDATE_ANALYSIS;
	}
	if (decoded.structs.length === 0 && decoded.ds.clients.size === 0) return EMPTY_UPDATE_ANALYSIS;
	// Nothing accepted before is changed for what Yjs compares, so the walks for
	// it have no limit. But most pairs of anchors prove their own order, and
	// the lists only serve the few others, which can lie far apart by the time
	// a document is loaded. Their order is looked up within a budget in
	// proportion to the update, and past it they stand as they are.
	const pairWalk = accepted ? { steps: 0, limit: decoded.structs.length * 16 + 16384 } : walk;
	const pairsStand = () => accepted && pairWalk.steps > pairWalk.limit;
	// A stored document is built from nothing, and its items are compared in
	// that order. With n structs there are at most 3n items to compare each of
	// them with, so a small document needs no count.
	const maxBuild = !accepted ? Infinity
		: Math.min(limits?.maxBuildComparisons ?? Infinity, limits?.orInPieces ? orderedBuildAt(decoded.structs.length) : Infinity);
	// A piece of a document that is built in pieces can be compared with all
	// of the document so far, however small it is.
	const measured = limits?.countAll === true || decoded.structs.length ** 2 * 3 > maxBuild;
	/** Comparisons counted for the build, and whether the count is still running. */
	let built = 0;
	let counts = measured;
	/**
	 * Whether the lists were asked for the order of two anchors. Without the
	 * count they are made at that moment, and not before.
	 */
	let pairsAsked = !measured;
	/**
	 * Items placed only for the count, with the neighbours and the steps that
	 * placing them took. They show neither before the lists are asked for.
	 * @type {Array<[StructEntry, AnchorId | null, AnchorId | null, number]>}
	 */
	const counted = [];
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
	/** @type {Map<number, StructEntry[]>} */
	const virtualAdded = new Map();
	/** Every item so far in the order Yjs integrates them. @type {StructEntry[]} */
	const placed = [];
	/** @type {ReturnType<typeof createListOrder> | null} */
	let order = null;
	/** Whose items take more comparisons than a client gets. @type {'own' | 'parked' | null} */
	let crowded = null;
	/**
	 * What the frame put directly behind a unit, by its holder and clock, or
	 * at the start of a list, by container and key, while `order` is null.
	 * @type {Map<any, Map<number | string | null, StructEntry>> | null}
	 */
	let fronts = null;
	/** @type {FrameRepairs} */
	const repairs = { own: null, parked: null };
	/** How many of `placed` come from the frame itself, once the parked structs are tried. */
	let ownPlaced = Infinity;
	/** The structs of the frame that did not fit without the parked ones. @type {Set<string> | null} */
	let waiting = null;
	/** @type {ReleasedRange | null} */
	let released = null;
	/** Whether anything in the frame integrates in the list its sender put it into. */
	let usable = false;
	/** Clients whose structs in the frame contradict others under the same ids, by the first clock of those. @type {Map<number, number> | null} */
	let contradicted = null;
	/** Clients with waiting structs both in the frame and parked, by the first clock of those in the frame. @type {Map<number, number> | null} */
	let shared = null;
	/** What an item inserted between two values of a map key splits off. @type {DeleteRange[] | null} */
	let splitOff = null;
	/** How the runs of values in the frame end up. @type {FrameRuns} */
	const runs = { joined: new Set(), cuts: new Map(), size: 0 };
	/** Where the structs so far cut items of the document. @type {Map<number, number[]>} */
	const docCuts = new Map();
	let numDocCuts = 0;
	/** The last place that was cut. Many items can name one, mostly one after the other. */
	let lastCutClient = -1;
	let lastCutClock = -1;
	/** Whether what Yjs copies is counted. */
	const counting = maxCopies < Infinity && (decoded.structs.length + numDeleteRanges > FEW_PLACES || doc.store.pendingDs !== null);
	/** What Yjs copies for the structs so far, in array values. The next two are only there for a count. */
	let copies = 0;
	/** Where the structs so far cut runs of values, in the order they do. @type {Map<Y.Item | StructEntry, number[]> | null} */
	const cutsOf = counting ? new Map() : null;
	/** Those places. @type {Set<string> | null} */
	const cuts = counting ? new Set() : null;
	/** @type {Map<Y.AbstractType, boolean>} */
	const deletedParents = new Map();
	/** The value of each map key that the frame brings and that stays, as far as known. @type {Map<any, Map<string, StructEntry>>} */
	const values = new Map();
	/** The keys whose stored value is a container and gets a rival. @type {ReturnType<typeof createListOrder> | null} */
	let rivals = null;
	/** How deep containers of the document are nested. @type {Map<Y.AbstractType<any> | null, number>} */
	const depths = new Map();
	/** How deep a client may nest them. Not given for a document that is built, whose size is read afterwards. */
	const maxDepth = limits?.maxDepth;
	const sized = maxDepth !== undefined;
	let tooNested = 0;
	/** The containers that wait in the replica, once one of them matters. @type {Set<string> | null} */
	let waitingTypes = null;
	/** @type {SizeChange} */
	const size = { adds: 0, frees: 0, known: 0 };
	/**
	 * Containers that go, with what they count towards. One that may stay has a
	 * count of its own.
	 * @type {Map<ContainerKey, SizeChange>}
	 */
	const goes = new Map();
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
	 * @returns {StructEntry | null}
	 */
	function vLookupStruct(client, clock) {
		const baseEnd = Y.getState(doc.store, client);
		if (clock < baseEnd) {
			const existing = doc.store.clients.get(client);
			if (!existing || existing.length === 0 || clock < existing[0].id.clock) return null;
			const index = Y.findIndexSS(existing, clock);
			const st = existing[index];
			if (!st) return null;
			if (st instanceof Y.Item) {
				return {
					client,
					clock: st.id.clock,
					end: st.id.clock + st.length,
					isItem: true,
					isContentType: st.content instanceof Y.ContentType,
					isDeletedContent: st.content instanceof Y.ContentDeleted,
					parentInfo: resolveDocItemParent(st),
					origin: st.origin,
					rightOrigin: st.rightOrigin,
					docItem: st,
					struct: null,
					left: null,
					right: null,
					above: existing.length - index,
					depth: 0
				};
			}
			return {
				client,
				clock: st.id.clock,
				end: st.id.clock + st.length,
				isItem: false,
				isContentType: false,
				isDeletedContent: false,
				parentInfo: null,
				origin: null,
				rightOrigin: null,
				docItem: null,
				struct: null,
				left: null,
				right: null,
				above: 0,
				depth: 0
			};
		}
		return frameEntry(client, clock);
	}

	/**
	 * @param {number} client
	 * @param {number} clock
	 * @returns {StructEntry | null}
	 */
	function frameEntry(client, clock) {
		const added = virtualAdded.get(client);
		if (!added || added.length === 0) return null;
		const entry = added[entryEndingAfter(added, clock)];
		return entry !== undefined && entry.clock <= clock ? entry : null;
	}

	/**
	 * Whether nothing lies between the anchors of an item, so that it needs no
	 * place looked up for it. Holds for what one editor sends on its own.
	 * @param {StructEntry} entry
	 * @param {StructEntry | null} left the struct holding its origin
	 */
	function liesBeside(entry, left) {
		const { origin, rightOrigin } = entry;
		const { parentKey, parentSub } = /** @type {NonNullable<StructEntry['parentInfo']>} */ (entry.parentInfo);
		// Yjs links a value without a left anchor by walking its key from the
		// last value to the first one, whatever lies between its anchors. Only
		// the first value of a key has no walk, and that one names no anchor.
		if (origin === null && parentSub !== null && rightOrigin !== null) return false;
		// Most items of a frame go behind the last unit of another one of it. That
		// one keeps what follows it itself, without a map for each of them.
		if (left !== null && left.docItem === null && origin.clock === left.end - 1) {
			if (!sameId(left.front !== undefined ? left.front : left.rightOrigin, rightOrigin)) return false;
			left.front = entry;
			return true;
		}
		const holder = left !== null ? left.docItem ?? left : parentKey;
		const at = origin !== null ? origin.clock : parentSub;
		let behind = fronts?.get(holder);
		/** What lies behind the origin, or comes first. @type {AnchorId | null | undefined} */
		let next = behind?.get(at);
		if (next === undefined) {
			if (origin === null) {
				const type = typeOf(parentKey);
				if (type !== null && parentSub !== null && type._map.has(parentSub)) return false;
				next = type !== null && parentSub === null && type._start !== null ? type._start.id : null;
			} else if (origin.clock < left.end - 1) {
				next = { client: origin.client, clock: origin.clock + 1 };
			} else {
				next = left.docItem !== null ? left.docItem.right?.id ?? null : left.rightOrigin;
			}
		}
		if (!sameId(next, rightOrigin)) return false;
		if (behind === undefined) (fronts ??= new Map()).set(holder, behind = new Map());
		behind.set(at, entry);
		return true;
	}

	/**
	 * Put an item into its list, see `place` there.
	 * @param {StructEntry} entry @param {boolean} covered
	 */
	function placeItem(entry, covered) {
		const before = walk.steps;
		const linked = walk.linked;
		const fits = listOrder().place(entry, covered);
		if (accepted) pairWalk.steps += walk.steps - before;
		countBuild(walk.steps - before, walk.linked - linked);
		return fits;
	}

	/**
	 * Put an item of a stored document into its list only to count what Yjs
	 * compares it with. Everything else goes on as if this had not happened,
	 * so that the same anchors are looked at and the same repairs made with
	 * and without the count.
	 * @param {StructEntry} entry @param {boolean} covered
	 */
	function measureItem(entry, covered) {
		const before = walk.steps;
		const linked = walk.linked;
		listOrder(true).place(entry, covered);
		const steps = walk.steps - before;
		countBuild(steps, walk.linked - linked);
		if (!pairsAsked) counted.push([entry, entry.left, entry.right, steps]);
		entry.left = entry.right = null;
	}

	/**
	 * @param {number} steps
	 * @param {number} linked how many of them only followed the values of a map key
	 */
	function countBuild(steps, linked) {
		if (!counts) return;
		// A count that cannot be told is no ground to refuse a document.
		if (!Number.isFinite(steps)) counts = false;
		else built += steps - linked + linked / KEY_STEPS_PER_COMPARISON;
	}

	/** @param {AnchorId} id */
	const holderOf = (id) => id.clock < Y.getState(doc.store, id.client) ? getDocItem(doc, id) : frameEntry(id.client, id.clock);
	/** @param {StructEntry} entry */
	const containerOf = (entry) => typeOf(entry.parentInfo.parentKey);

	/**
	 * The lists with the items integrated so far in place, once an item needs
	 * them.
	 * @param {boolean} [measuring] only for the count of a stored document
	 */
	function listOrder(measuring = false) {
		if (order === null) {
			order = createListOrder(holderOf, containerOf, walk, pairWalk, maxSamePos);
			for (const entry of placed) {
				// A count needs every item in its list, also past the pair budget.
				if (measuring || (measured && pairsStand())) measureItem(entry, false);
				else if (pairsStand()) break;
				else placeItem(entry, false);
			}
		}
		if (!measuring && !pairsAsked) {
			// Without the count the lists would be made now, and the items so far
			// placed at the cost of the pair budget, as long as it lasts.
			pairsAsked = true;
			for (const [entry, left, right, steps] of counted) {
				if (pairsStand()) break;
				entry.left = left;
				entry.right = right;
				pairWalk.steps += steps;
			}
			counted.length = 0;
		}
		return order;
	}

	/**
	 * What was left of a unit when it was inserted.
	 * @param {AnchorId} id @param {StructEntry} holder
	 * @returns {AnchorId | null}
	 */
	function leftOf(id, holder) {
		return id.clock > holder.clock ? { client: id.client, clock: id.clock - 1 } : holder.origin;
	}

	/**
	 * Whether Yjs orders an item between these anchors alike on every replica,
	 * which holds when some earlier state had them next to each other. Either
	 * anchor's item naming the other one proves it; otherwise their order in
	 * the list decides, unless the pair stands.
	 * @param {AnchorId | null} leftId
	 * @param {AnchorId | null} rightId
	 * @param {StructEntry | null} L the struct holding the left anchor
	 * @param {StructEntry | null} R the struct holding the right anchor
	 */
	function vCheckYataAnchors(leftId, rightId, L, R) {
		if (accepted && last) return true;
		const rightOfL = L ? L.rightOrigin : null;
		const leftOfR = R ? leftOf(rightId, R) : null;
		if ((L !== null && sameId(rightOfL, rightId)) || sameId(leftOfR, leftId)) return true;
		if (L === null || R === null) return false;
		return pairsStand() || listOrder().ordered(leftId, rightId, rightOfL, leftOfR) || pairsStand();
	}

	/**
	 * Resolve an inbound Item's effective parent exactly as `Item.getMissing`
	 * does: returns `null` when Yjs converts the Item into a GC struct (e.g.
	 * its parent container was deleted and GC'd into ContentDeleted, or its
	 * origin/rightOrigin is a GC), or `{ parentKey, parentSub }` when live.
	 * `left` and `right` are the structs holding the two anchors.
	 * @param {NormalizedStruct} s
	 */
	function vResolveItem(s) {
		/** @type {StructEntry | null} */
		let left = null;
		/** @type {StructEntry | null} */
		let right = null;
		if (s.origin) {
			left = vLookupStruct(s.origin.client, s.origin.clock);
			if (!left) return { ok: false, resolvedParent: null, left, right };
		}
		if (s.rightOrigin) {
			right = vLookupStruct(s.rightOrigin.client, s.rightOrigin.clock);
			if (!right) return { ok: false, resolvedParent: null, left, right };
		}
		if ((left && !left.isItem) || (right && !right.isItem)) {
			// The units of a list are deleted together. With only the right one
			// gone it was of another list, or dropped here, and the item goes into
			// the list of its left one, as it does where the right one still is.
			const list = left?.isItem ? left.parentInfo : null;
			const type = list && typeOf(list.parentKey);
			const gone = list === null || (type !== null && isTypeOrAncestorDeleted(type, deletedParents));
			return { ok: gone, resolvedParent: gone ? null : list, left, right };
		}
		if (s.parent === null) {
			// Neighboring items belong to the same container and, for keyed
			// items, the same key. Both anchors must agree when both are live.
			const ok = !(left?.parentInfo && right?.parentInfo && (
				left.parentInfo.parentKey !== right.parentInfo.parentKey ||
				left.parentInfo.parentSub !== right.parentInfo.parentSub
			));
			return { ok, resolvedParent: (left ?? right)?.parentInfo ?? null, left, right };
		}
		if (typeof s.parent === 'string') {
			return { ok: true, resolvedParent: { parentKey: doc.share.get(s.parent) ?? s.parent, parentSub: s.parentSub }, left, right };
		}
		const parentSt = vLookupStruct(s.parent.client, s.parent.clock);
		if (!parentSt) return { ok: false, resolvedParent: null, left, right };
		if (!parentSt.isItem || parentSt.isDeletedContent) {
			return { ok: true, resolvedParent: null, left, right };
		}
		if (!parentSt.isContentType) return { ok: false, resolvedParent: null, left, right };
		return {
			ok: true,
			resolvedParent: { parentKey: parentSt.docItem !== null ? parentSt.docItem.content.type : parentSt, parentSub: s.parentSub },
			left,
			right
		};
	}

	/** @type {Map<number, Array<{ clock: number, len: number }>> | null | undefined} */
	let pendingDsClients = undefined;
	function pendingDeletes() {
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
		return pendingDsClients;
	}
	/** @param {number} client @param {number} start @param {number} end */
	function isClockRangeDeleted(client, start, end) {
		return isRangeCoveredByDeletes(decoded.ds.clients.get(client), pendingDeletes()?.get(client), start, end);
	}

	/**
	 * Note a repair for every place its struct comes from. One of the frame that
	 * waited for a parked struct integrates with those, and can be parked as well.
	 * @param {FrameRepairs} to
	 * @param {NormalizedStruct} st
	 * @param {boolean} own it integrated with the frame, before the parked ones
	 * @param {{ origin: AnchorId | null, rightOrigin: AnchorId | null, lastOnly?: boolean } | null} repair
	 */
	function addRepair(to, st, own, repair) {
		const key = st.client + ':' + st.clock;
		if (own || waiting?.has(key)) (to.own ??= new Map()).set(key, repair);
		if (!own) (to.parked ??= new Map()).set(key, repair);
	}

	/**
	 * The repairs with every item anchored to the neighbours it was placed
	 * between. Which items Yjs compares depends on the order it integrates them
	 * in, and new anchors can change that order. With these there is nothing
	 * left to compare in any order. The editor of the frame keeps the anchors it
	 * gave its own items and then orders later inserts beside them differently,
	 * so those change only with `own`.
	 * @param {boolean} own
	 * @returns {FrameRepairs}
	 */
	function neighbours(own) {
		const all = { own: new Map(repairs.own), parked: new Map(repairs.parked) };
		listOrder();
		for (const [i, { client, clock, struct, left, right }] of placed.entries()) {
			if (i < ownPlaced && !own) continue;
			let origin = left;
			if (clock > struct.clock) {
				// Yjs puts the rest of a covered item behind the units it holds. If
				// others lie between, the item keeps what it has.
				if (left === null || left.client !== client || left.clock !== clock - 1) continue;
				origin = struct.origin;
			}
			// Without an anchor it names its parent instead and stays as it is.
			if (origin === null && right === null) continue;
			const lastOnly = (i < ownPlaced ? all.own : all.parked).get(client + ':' + struct.clock)?.lastOnly;
			addRepair(all, struct, i < ownPlaced, { origin, rightOrigin: right, lastOnly });
		}
		return all;
	}

	/**
	 * Note the cut of a struct before a clock, and charge it. A run that comes
	 * with the frame is sent in the parts instead.
	 * @param {StructEntry} entry @param {number} clock
	 * @param {boolean} stays the item that needs the cut goes there. Otherwise Yjs merges the parts again.
	 */
	function chargeCut(entry, clock, stays) {
		const { docItem, struct } = entry;
		if (!entry.isItem || clock <= entry.clock || clock > entry.end || (clock === entry.end && (docItem !== null || !stays))) return;
		const key = docItem ?? entry;
		const content = docItem !== null ? docItem.content : struct.content;
		const again = clock === lastCutClock && entry.client === lastCutClient;
		if (clock < entry.end && !again) {
			if (sized) size.adds += cutBytes({ client: entry.client, clock }, entry.rightOrigin, entry.end - entry.clock);
			lastCutClient = entry.client;
			lastCutClock = clock;
		}
		if (docItem === null && stays && isValues(content) && entry.parentInfo.parentSub === null) {
			const id = entry.client + ':' + struct.clock;
			const known = runs.cuts.get(id);
			if (known === undefined) runs.cuts.set(id, new Set([clock]));
			else known.add(clock);
			if (clock < entry.end) runs.size++;
			return;
		}
		if (clock === entry.end) return;
		if (docItem !== null && !again) {
			const known = docCuts.get(entry.client);
			if (known === undefined) docCuts.set(entry.client, [clock]);
			else known.push(clock);
			numDocCuts++;
		}
		if (!counting) return;
		copies += entry.above / 8;
		if (!isValues(content)) {
			copies += copiesForCut(content, clock - (docItem !== null ? entry.clock : struct.contentClock), entry.end - entry.clock);
			return;
		}
		if (again && docItem !== null) return;
		const at = entry.client + ':' + clock;
		if (cuts.has(at)) return;
		cuts.add(at);
		let before = cutsOf.get(key);
		if (before === undefined) cutsOf.set(key, before = []);
		const last = before.at(-1) ?? entry.clock;
		before.push(clock);
		copies += clock > last ? entry.end - last : last - entry.clock;
		if (!stays) copies += (entry.end - entry.clock) * HELD_COPY;
	}

	/**
	 * What Yjs copies to delete parts of an item.
	 * @param {NormalizedStruct} st @param {number} from the first unit that is new
	 * @param {Array<Array<{ clock: number, len: number }> | undefined>} deletes sorted lists for its client
	 */
	function copiesToDelete({ content, contentClock, clock, length }, from, deletes) {
		const end = clock + length;
		let copied = 0;
		for (const ranges of deletes) {
			let start = from;
			for (let i = firstDeleteEndingAfter(ranges, from); i < (ranges?.length ?? 0) && ranges[i].clock < end; i++) {
				for (const at of [ranges[i].clock, ranges[i].clock + ranges[i].len]) {
					if (at <= start || at >= end) continue;
					copied += copiesForCut(content, at - contentClock, end - start);
					start = at;
				}
			}
		}
		return copied;
	}

	/**
	 * Charge what Yjs copies to integrate an item and to delete parts of it.
	 * It cuts others at the anchors before it looks where the item goes. Values
	 * that continue the item before them are sent in one item with it.
	 * @param {NormalizedStruct} st
	 * @param {ReturnType<typeof vResolveItem>} res
	 * @param {number} clock the first unit that is new
	 */
	function chargeItem(st, { resolvedParent, left, right }, clock) {
		const { client, origin, rightOrigin, content } = st;
		const stays = resolvedParent !== null && origin !== null && rightOrigin !== null &&
			rightOrigin.client === origin.client && rightOrigin.clock === origin.clock + 1;
		if (left !== null) chargeCut(left, origin.clock + 1, stays);
		if (right !== null) chargeCut(right, rightOrigin.clock, stays);
		if (resolvedParent === null) return;
		if (counting) copies += copiesToDelete(st, clock, [decoded.ds.clients.get(client), pendingDeletes()?.get(client)]);
		if (!isValues(content)) return;
		const before = left?.struct;
		if (before && clock === st.clock && resolvedParent.parentSub === null && content.constructor === before.content.constructor &&
			left.client === client && left.end === clock && origin.clock === clock - 1 && sameId(before.rightOrigin, rightOrigin) &&
			isClockRangeDeleted(client, clock - 1, clock) === isClockRangeDeleted(client, clock, clock + 1)) {
			runs.joined.add(client + ':' + clock);
			runs.size++;
		}
	}

	/** @param {number} client @param {number} clock @param {number} end @returns {StructEntry} */
	function gcEntry(client, clock, end) {
		return {
			client, clock, end, isItem: false, isContentType: false, isDeletedContent: false,
			parentInfo: null, origin: null, rightOrigin: null, docItem: null, struct: null, left: null, right: null, above: 0, depth: 0
		};
	}

	/** Units that are deleted although the frame does not name them. @param {number} client @param {number} clock @param {number} end */
	function goesUnnamed(client, clock, end) {
		if (sized && !isClockRangeDeleted(client, clock, end)) size.adds += deleteBytes(client, clock, end - clock);
	}

	/**
	 * Whether a new value ends up behind the stored one of its key, or null if
	 * that takes too long to tell.
	 * @param {StructEntry} entry @param {boolean} covered
	 */
	function winsKey(entry, covered) {
		if (rivals === null) {
			const steps = { steps: 0, limit: DEFAULT_MAX_SAME_POSITION_INSERTS * 64 };
			rivals = createListOrder(holderOf, containerOf, steps, steps, 0);
		}
		const { left, right } = entry;
		const fits = rivals.place(entry, covered);
		const last = entry.right === null;
		entry.left = left;
		entry.right = right;
		return fits ? last : null;
	}

	/**
	 * Of two values of a key Yjs keeps the later one in its list. That is the new
	 * one for certain if it comes right behind the last one. If a stored
	 * container is at stake it is looked up: one that stays would be counted
	 * again for every value that loses against it.
	 * @param {StructEntry} entry the new value
	 * @param {Y.AbstractType<any> | null} type the map, if the document has it
	 * @param {boolean} covered
	 */
	function chargeValue(entry, type, covered) {
		const { client, clock, end, parentInfo: { parentKey, parentSub } } = entry;
		let known = values.get(parentKey);
		if (known === undefined) values.set(parentKey, known = new Map());
		const own = known.get(parentSub);
		const stored = own === undefined ? type?._map.get(parentSub) : undefined;
		if (own === undefined && stored === undefined) {
			known.set(parentSub, entry);
			return;
		}
		const follows = sameId(entry.origin, own !== undefined ? { client: own.client, clock: own.end - 1 } : stored.lastId);
		const wins = follows || (stored !== undefined && !stored.deleted && stored.content instanceof Y.ContentType ? winsKey(entry, covered) : null);
		if (wins !== false) {
			known.set(parentSub, entry);
			const goesWith = wins ? size : { adds: 0, frees: 0, known: 0 };
			if (own !== undefined) {
				goesUnnamed(own.client, own.clock, own.end);
				if (own.isContentType) goes.set(own, goesWith);
			} else if (!stored.deleted) {
				goesUnnamed(stored.id.client, stored.id.clock, stored.id.clock + stored.length);
				if (stored.content instanceof Y.ContentType) goes.set(stored.content.type, goesWith);
			}
			entry.last = wins === true && own?.last !== false;
			if (entry.last) return;
		}
		goesUnnamed(client, clock, end);
		if (entry.isContentType) goes.set(entry, wins === false ? size : { adds: 0, frees: 0, known: 0 });
	}

	/** How deep an item in this container is nested. @param {ContainerKey} parentKey */
	function depthIn(parentKey) {
		if (!(parentKey instanceof Y.AbstractType)) return typeof parentKey === 'string' ? 0 : parentKey.depth;
		const known = depths.get(parentKey);
		if (known !== undefined) return known;
		const path = [];
		/** @type {Y.AbstractType<any> | null} */
		let type = parentKey;
		for (; type?._item && !depths.has(type); type = type._item.parent) path.push(type);
		let depth = depths.get(type) ?? 0;
		while (path.length > 0) depths.set(path.pop(), ++depth);
		return depth;
	}

	/** Whether this container waits in the replica. @param {NormalizedStruct} st */
	function waitsHere({ client, clock }) {
		if (waitingTypes === null) {
			waitingTypes = new Set();
			const { pendingStructs } = doc.store;
			if (pendingStructs !== null) for (const { id, content } of Y.decodeUpdateV2(pendingStructs.update).structs) {
				if (content instanceof Y.ContentType) waitingTypes.add(id.client + ':' + id.clock);
			}
		}
		return waitingTypes.has(client + ':' + clock);
	}

	/**
	 * Dry-run `Item.integrate` for one item whose references are all there.
	 * @param {NormalizedStruct} st
	 * @param {number} offset units of it the replica already holds
	 * @param {boolean} parked the item was accepted before
	 * @returns {StructEntry | null} null for an item to drop, and in a repaired frame for one that needs another repair
	 */
	function integrateItem(st, offset, parked) {
		const { client } = st;
		const clock = st.clock + offset;
		const end = st.clock + st.length;
		const res = vResolveItem(st);
		const parentInfo = res.resolvedParent;
		// Yjs puts an item between two lists into that of its origin. Its sender
		// may have typed beside it there, so it stays.
		if (!res.ok && (repaired || parentInfo === null)) return null;
		// A container that waits can fit with an update of somebody else, whose
		// upload can also bring it along. Refusing that update would keep out all
		// that person types from then on, so an empty struct takes its place. The
		// same for one from another instance, where it may not have waited: how
		// deep it lies never changes, so all instances leave out the same ones.
		if (sized && st.isContentType && parentInfo !== null && depthIn(parentInfo.parentKey) >= maxDepth && (parked || waitsHere(st))) return null;
		chargeItem(st, res, clock);
		let { left } = res;
		const { right } = res;
		if (offset > 0) {
			const tail = left = vLookupStruct(client, clock - 1);
			if (!tail || (parentInfo !== null && (
				tail.parentInfo === null ||
				tail.parentInfo.parentKey !== parentInfo.parentKey ||
				tail.parentInfo.parentSub !== parentInfo.parentSub
			))) return null;
		}
		if (parentInfo === null) {
			// Cut to the units that are new, it would take the parent of the unit
			// before them and be an item after all.
			if (offset > 0 && !repaired) addRepair(repairs, st, ownPlaced === Infinity, null);
			usable = true;
			return gcEntry(client, clock, end);
		}
		if (res.ok || !right.isItem) usable = true;
		// A map shows the last value of an item that has several for one key.
		// Y.UndoManager restores such items, and Yjs breaks on one that another
		// item splits, so the other values go out as deleted.
		// A piece of a document comes without the deletes of the document, which
		// was looked at whole before it was cut.
		const lastOnly = limits?.piece !== true && parentInfo.parentSub !== null && end - clock > 1 &&
			!st.isDeletedContent && !isClockRangeDeleted(client, clock, end);
		if (lastOnly && repaired) return null;
		/** @type {StructEntry} */
		const entry = {
			client, clock, end,
			isItem: true,
			isContentType: st.isContentType,
			isDeletedContent: st.isDeletedContent,
			parentInfo,
			// Yjs takes a covered prefix as the origin whatever the frame says.
			origin: offset > 0 ? { client, clock: clock - 1 } : st.origin,
			rightOrigin: st.rightOrigin,
			docItem: null,
			struct: st,
			left: null,
			right: null,
			above: 0,
			depth: 0
		};
		let origin = st.origin;
		let changed = lastOnly;
		// While nothing was placed by a walk, an item whose anchors are neighbours
		// needs none. Only a client update may skip the check of its anchors for it.
		const adjacent = (checkSamePos || measured) && order === null && res.ok && liesBeside(entry, left);
		const beside = checkSamePos && adjacent;
		if (!res.ok || (!beside && !vCheckYataAnchors(entry.origin, entry.rightOrigin, left, right))) {
			if (repaired) return null;
			// A unit and the other anchor of the item holding it are in order
			// whatever else the list holds, so every replica that repairs this
			// item picks the same pair.
			if (left !== null) {
				entry.rightOrigin = left.rightOrigin;
				if (left.rightOrigin !== null) chargeCut(vLookupStruct(left.rightOrigin.client, left.rightOrigin.clock), left.rightOrigin.clock, false);
			} else entry.origin = leftOf(/** @type {AnchorId} */ (entry.rightOrigin), /** @type {StructEntry} */ (right));
			if (offset === 0) origin = entry.origin;
			if (origin === null && entry.rightOrigin === null) return null;
			changed = true;
		}
		if (changed) addRepair(repairs, st, ownPlaced === Infinity, { origin, rightOrigin: entry.rightOrigin, lastOnly });
		if (!beside && (checkSamePos || (order !== null && pairsAsked)) && !pairsStand()) {
			if (!placeItem(entry, offset > 0)) {
				if (repaired) return null;
				if (ownPlaced === Infinity) crowded = 'own';
				else crowded ??= 'parked';
			}
		} else if (measured && !adjacent && built <= maxBuild) {
			// Past the limit the answer is known, and the rest is not walked.
			measureItem(entry, offset > 0);
		}
		placed.push(entry);
		const liveType = typeOf(parentInfo.parentKey);
		if (sized && st.isContentType) {
			entry.depth = depthIn(parentInfo.parentKey) + 1;
			if (!parked && entry.depth > maxDepth) tooNested = Math.max(tooNested, entry.depth);
		}
		if (parentInfo.parentSub !== null) {
			const before = offset === 0 ? left?.docItem : null;
			if (before?.deleted && (st.origin.clock < left.end - 1 ||
				sameId(getDocItem(doc, { client: before.id.client, clock: left.end })?.origin ?? null, st.origin))) {
				(splitOff ??= []).push({ client: before.id.client, clock: before.id.clock, len: st.origin.clock + 1 - before.id.clock });
			}
			if (sized) chargeValue(entry, liveType, offset > 0);
		}
		if (sized && (st.isDeletedContent || (liveType !== null && isTypeOrAncestorDeleted(liveType, deletedParents)))) goesUnnamed(client, clock, end);
		return entry;
	}

	/**
	 * Mirror Yjs `integrateStructs` against the virtual overlay. A struct over
	 * stored units of another list, or over units that turned into a GC struct,
	 * is dropped. `ok` is false for a repaired frame that still holds one.
	 * `restByClient` has what waits, by client.
	 * @param {Map<number, NormalizedStruct[]>} byClient
	 * @param {boolean} parked the structs were accepted before: parked, stored, or relayed
	 * @returns {{ ok: boolean, integrated: boolean, restByClient: Map<number, NormalizedStruct[]> }}
	 */
	function simulateIntegrate(byClient, parked) {
		let integrated = false;
		/** @param {NormalizedStruct} st */
		const drop = (st) => addRepair(repairs, st, ownPlaced === Infinity, null);
		/** @type {Map<number, { i: number, refs: NormalizedStruct[] }>} */
		const clientRefs = new Map();
		for (const [client, refs] of byClient) clientRefs.set(client, { i: 0, refs });
		const clientIds = [...clientRefs.keys()].sort((a, b) => a - b);
		/** @type {Map<number, NormalizedStruct[]>} */
		const restByClient = new Map();
		if (clientIds.length === 0) return { ok: true, integrated, restByClient };

		const getNextTarget = () => {
			while (clientIds.length > 0) {
				const target = clientRefs.get(clientIds[clientIds.length - 1]);
				if (target && target.i < target.refs.length) return target;
				clientIds.pop();
			}
			return null;
		};

		let curTarget = getNextTarget();
		if (!curTarget) return { ok: true, integrated, restByClient };
		/** @type {NormalizedStruct[]} */
		const stack = [];
		let stackHead = curTarget.refs[curTarget.i++];

		const parkStack = () => {
			for (const { client } of stack) {
				const target = clientRefs.get(client);
				if (target === undefined) continue;
				clientRefs.delete(client);
				target.refs = [];
				const known = vGetState(client);
				restByClient.set(client, byClient.get(client).filter((st) => st.clock >= known));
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
					// A struct over clocks the replica holds cannot honestly wait:
					// its first unit integrated, so its anchors did too. It is a
					// second struct under the same id and is dropped, or a
					// subscriber that joined while both were parked would keep a
					// different one than diff().
					// The neighbours this module gives a partially covered struct
					// can come later in the repaired frame, where Yjs finds them;
					// a completely covered one never integrates again.
					const dep = missing !== null ? clientRefs.get(missing) : undefined;
					const follows = dep !== undefined && dep.i < dep.refs.length;
					const misfit = missing !== null && offset > 0 && !(repaired && follows && offset < stackHead.length);
					if (missing !== null && !misfit) {
						stack.push(stackHead);
						if (!follows) {
							parkStack();
						} else {
							stackHead = dep.refs[dep.i++];
							continue;
						}
					} else if (offset < stackHead.length) {
						const end = stackHead.clock + stackHead.length;
						if (stackHead.kind === 'gc') usable = true;
						const entry = stackHead.kind === 'gc' ? gcEntry(client, localClock, end)
							: misfit ? null : integrateItem(stackHead, offset, parked);
						if (entry === null && repaired) return { ok: false, integrated, restByClient };
						if (entry === null && offset > 0 && !parked) {
							// Dropped, it would still take the clocks the replica does
							// not hold, which its real author may be using by now.
							(contradicted ??= new Map()).set(client, stackHead.clock);
							const rest = clientRefs.get(client);
							if (rest) rest.i = rest.refs.length;
						} else {
							if (entry === null) drop(stackHead);
							else if (!entry.isItem) goesUnnamed(client, localClock, end);
							let list = virtualAdded.get(client);
							if (!list) { list = []; virtualAdded.set(client, list); }
							list.push(entry ?? gcEntry(client, localClock, end));
							virtualState.set(client, end);
							integrated = true;
						}
					} else if (misfit && !repaired && ownPlaced === Infinity) {
						drop(stackHead);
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
		return { ok: true, integrated, restByClient };
	}

	const pass1 = simulateIntegrate(incomingByClient, accepted);
	if (!pass1.ok) return INVALID_UPDATE_ANALYSIS;
	if (built > maxBuild) return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxBuild, actual: Math.ceil(built) };
	// Yjs deletes a container with a call for each level in it, and runs out of
	// stack after some thousand, on the server and in every browser.
	if (tooNested > 0) return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxDepth, actual: tooNested };
	if (contradicted !== null) return { ...INVALID_UPDATE_ANALYSIS, contradicted };
	// None of it fits here: the sender's replica has another history under the
	// same ids. Dropped without a word, its edits would keep getting lost.
	if (!accepted && !usable && pass1.integrated && pass1.restByClient.size === 0 && numDeleteRanges === 0) return INVALID_UPDATE_ANALYSIS;
	if (runs.size > FEW_PLACES && !shaped && !repaired) return { ...INVALID_UPDATE_ANALYSIS, runs };

	// Whether applying this update would touch the retained pending buffers
	// or move past their charge (waitingBytesOf): a pending delete range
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
	if (counting) {
		copies += copiesForDeletes(decoded.ds.clients, doc, cutsOf);
		if (copies > maxCopies) return tooManyCopies(copies, maxCopies);
		copies = 0;
	}
	const pending = doc.store.pendingStructs;
	/** What the parked structs wait for if they were tried and still do not fit. @type {Map<number, number> | null} */
	let missing = null;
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
	const countStructs = (byClient) => {
		let count = 0;
		for (const structs of byClient.values()) for (const st of structs) if (st.kind !== 'skip') count++;
		return count;
	};
	/** How many structs wait before the update and after it, and what deletes copy in them. */
	let waitedBefore = 0;
	let waits = countStructs(pass1.restByClient);
	let waitingCopies = 0;
	if (counting) for (const [client, structs] of pass1.restByClient) {
		for (const st of structs) waitingCopies += copiesToDelete(st, st.clock, [decoded.ds.clients.get(client), pendingDeletes()?.get(client)]);
	}
	let mayFit = overlapsPending;
	if (pending) for (const [client, clock] of pending.missing) if (clock < vGetState(client)) mayFit = true;
	if (mayFit || (pending && (waits > 0 || (counting && numDeleteRanges > 0)))) {
		let structs;
		let retryByClient = null;
		try {
			({ structs } = Y.decodeUpdateV2(pending.update));
			retryByClient = normalizeStructsByClient(structs, true);
		} catch { /* refused below */ }
		if (retryByClient === null) return INVALID_UPDATE_ANALYSIS;
		waitedBefore = countStructs(retryByClient);
		waits += waitedBefore;
		if (counting) for (const [client, ranges] of decoded.ds.clients) {
			for (const st of retryByClient.get(client) ?? []) waitingCopies += copiesToDelete(st, st.clock, [ranges, pendingDeletes()?.get(client)]);
		}
		if (mayFit) {
			for (const [client, restList] of pass1.restByClient) {
				const existing = retryByClient.get(client);
				if (existing) {
					(shared ??= new Map()).set(client, restList[0].clock);
					const merged = mergeNormalizedClientLists(existing, restList);
					if (merged !== null) {
						retryByClient.set(client, merged);
					} else if (!repaired) {
						contradicted ??= new Map();
						contradicted.set(client, restList[0].clock);
					} else {
						return INVALID_UPDATE_ANALYSIS;
					}
				} else {
					const filtered = restList.filter(s => s.kind !== 'skip');
					if (filtered.length > 0) retryByClient.set(client, filtered);
				}
			}
			if (contradicted !== null) return { ...INVALID_UPDATE_ANALYSIS, contradicted };
			ownPlaced = placed.length;
			for (const rest of pass1.restByClient.values()) for (const st of rest) if (st.kind === 'item') (waiting ??= new Set()).add(st.client + ':' + st.clock);
			const before = new Map(virtualState);
			const retried = simulateIntegrate(retryByClient, true);
			if (!retried.ok) return INVALID_UPDATE_ANALYSIS;
			if (built > maxBuild) return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxBuild, actual: Math.ceil(built) };
			waits = countStructs(retried.restByClient);
			// When Yjs tries parked structs again depends on what each replica
			// noted as missing, which differs for one that joined while they were
			// parked. Every struct that fits by now goes out with this update, so
			// nobody has to find it among their own.
			if (retried.integrated || repairs.parked !== null) {
				const from = new Map();
				for (const client of virtualState.keys()) from.set(client, before.get(client) ?? Y.getState(doc.store, client));
				released = { from, to: virtualState };
			} else {
				missing = neededBy(structs, vGetState);
			}
		}
	}
	/** The first clock per client of what has to wait in the frame. @type {Map<number, number> | null} */
	let held = null;
	for (const client of pass1.restByClient.keys()) (held ??= new Map()).set(client, vGetState(client));
	const tooMany = waits > waitedBefore && waits > (limits?.maxWaitingStructs ?? Infinity);
	if (tooMany || waitingCopies > maxCopies) {
		// What fits is taken. The editor uploads the others again with its next sync.
		// When only deletes are left they stay out too: they mostly remove what the
		// refused content replaces, and `applied` would hide that it is missing.
		const addsSome = pass1.integrated || released !== null;
		if (held !== null && addsSome) return { ...INVALID_UPDATE_ANALYSIS, contradicted: held };
		if (!tooMany) return tooManyCopies(waitingCopies, maxCopies);
		return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: limits.maxWaitingStructs, actual: waits };
	}

	if (repairs.own !== null || released !== null || crowded !== null) {
		if (repaired) return INVALID_UPDATE_ANALYSIS;
		return { ...INVALID_UPDATE_ANALYSIS, repairs, runs, crowded, neighbours, released, shared, covered: scan.covered };
	}
	const dels = readDeletes(decoded.ds.clients, doc, vGetState, decoded.structs.length !== 0 ? placed : null, virtualAdded, size, goes);
	if (dels.pendingRanges > 0 && maxWaitingDeletes !== Infinity) {
		let waitingDeletes = dels.pendingRanges;
		for (const ranges of pendingDeletes()?.values() ?? []) waitingDeletes += ranges.length;
		if (waitingDeletes > maxWaitingDeletes) return { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxWaitingDeletes, actual: waitingDeletes };
	}
	if (splitOff !== null) dels.extraDeletes = splitOff.concat(dels.extraDeletes ?? []);
	if (sized) {
		// Deletes that waited go now where the frame brings what they name.
		for (const [client, ranges] of pendingDeletes() ?? []) {
			const from = Y.getState(doc.store, client);
			const to = vGetState(client);
			if (to === from) continue;
			const own = virtualAdded.get(client);
			for (let i = firstDeleteEndingAfter(ranges, from); i < ranges.length && ranges[i].clock < to; i++) {
				const { clock, len } = ranges[i];
				size.adds += deleteBytes(client, clock, len) + 2 * varUintLen(to);
				for (const at of [clock, clock + len]) {
					const entry = at < to ? frameEntry(client, at) : null;
					if (entry !== null && at > entry.clock) size.adds += cutBytes({ client, clock: at }, entry.rightOrigin, entry.end - entry.clock);
				}
				for (let k = entryEndingAfter(own, clock); k < own.length && own[k].clock < clock + len; k++) {
					const entry = own[k];
					if (entry.isContentType) goes.set(entry, size);
					// What the frame deletes as well was taken off with its own deletes.
					if (!doc.gc || !entry.isItem || entry.isDeletedContent || !isRangeUntouched(decoded.ds.clients.get(client), entry.clock, entry.end)) continue;
					const { content, contentClock } = /** @type {NormalizedStruct} */ (entry.struct);
					size.frees += freedBytes(content, Math.max(clock, entry.clock) - contentClock, Math.min(clock + len, entry.end) - contentClock);
				}
			}
		}
		if (goes.size > 0) {
			let depth = countContainers(goes, decoded.ds.clients, doc);
			// What the frame puts into them goes too. A container comes before what lies in it.
			for (const entry of placed) {
				const { client, clock, end, origin, rightOrigin, struct, isContentType } = entry;
				const goesWith = goes.get(entry.parentInfo.parentKey);
				if (goesWith !== undefined) {
					goesUnnamed(client, clock, end);
					if (doc.gc) goesWith.frees += placeBytes(origin, rightOrigin, struct.parent, struct.parentSub);
					if (isContentType && !goes.has(entry)) goes.set(entry, goesWith);
				}
				if (isContentType && goes.has(entry)) depth = Math.max(depth, entry.depth);
			}
			if (depth > MAX_ANY_DEPTH) return tooDeepToDelete(depth);
			for (const part of new Set(goes.values())) if (part !== size) size.adds += Math.max(0, part.adds - part.frees);
		}
	}
	const createsPending = pass1.restByClient.size > 0 || dels.createsPending;
	return {
		valid: true,
		noop: virtualAdded.size === 0 && !createsPending && !dels.deletes,
		createsPending,
		touchesPending,
		stillWaits: pending !== null && !(mayFit && waits === 0),
		waiting: held,
		missing,
		size: virtualAdded.size > 0 || dels.deletes ? size : null,
		compared: built,
		manyDeletes: numDeleteRanges > FEW_PLACES || dels.reached > WIDE_DELETE_ITEMS,
		newRoots: scan.newRoots ?? null,
		covered: scan.covered,
		runs: runs.size > FEW_PLACES && !shaped ? runs : null,
		cuts: numDocCuts > FEW_PLACES ? docCuts : null,
		extraDeletes: dels.extraDeletes
	};
}

/**
 * The frame to admit in place of `u8`. Parked structs it unblocks travel with
 * it: subscribers integrate those and find their own parked copies covered.
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @param {FrameRepairs} repairs
 * @param {{ runs?: FrameRuns | null, released?: ReleasedRange | null, covered?: Map<number, number> | null }} analysis
 */
function repairFrame(u8, doc, repairs, { runs, released, covered }) {
	let frame = rewriteFrame(u8, { repairs: repairs.own, runs });
	// The new units of an item can get one of its first units as a neighbour,
	// and an item that names itself is malformed.
	if (covered) frame = Y.diffUpdate(frame, Y.encodeStateVector(covered));
	if (!released) return frame;
	const { from, to } = released;
	const parked = rewriteFrame(Y.convertUpdateFormatV2ToV1(doc.store.pendingStructs.update), {
		repairs: repairs.parked, runs, keep: (at) => at.clock < (to.get(at.client) ?? 0), deletes: false
	});
	// Cut off what the update itself covers, so that a merge can never prefer
	// a parked struct to one of the update with the same id.
	return Y.mergeUpdates([frame, Y.diffUpdate(parked, Y.encodeStateVector(from))]);
}

/**
 * Add ranges to the deletes of an update.
 * @param {Uint8Array} u8
 * @param {DeleteRange[]} ranges
 */
function withDeletes(u8, ranges) {
	/** @type {Map<number, DeleteRange[]>} */
	const byClient = new Map();
	for (const range of ranges) {
		const list = byClient.get(range.client);
		if (list === undefined) byClient.set(range.client, [range]);
		else list.push(range);
	}
	// All of them in one update: Yjs merges the delete sets of many updates by
	// looking up every client in every update.
	const out = new Uint8Array(16 + byClient.size * 16 + ranges.length * 16);
	let dst = writeVarUint(out, 1, byClient.size);
	for (const [client, list] of byClient) {
		dst = writeVarUint(out, writeVarUint(out, dst, client), list.length);
		for (const { clock, len } of list) dst = writeVarUint(out, writeVarUint(out, dst, clock), len);
	}
	return Y.mergeUpdates([rewriteFrame(u8), out.subarray(0, dst)]);
}

/**
 * Analyze an update and give its items new anchors where they need them. The
 * bytes returned are the ones to apply, store and fan out.
 * @param {Uint8Array} u8
 * @param {Y.Doc} doc
 * @param {AdmissionLimits} limits
 * @param {Set<string> | null} knownRoots
 * @param {boolean} accepted
 */
function analyzeAndRepair(u8, doc, limits, knownRoots, accepted) {
	// Parked structs that travel with the update were held to its struct limit
	// when they arrived.
	// maxWaitingDeletes rides along so a repaired frame cannot carry an unbounded
	// speculative delete set past the guard, which sits after the repair return.
	const { maxRootTypes, maxSamePositionInserts, maxDepth, maxWaitingDeletes } = limits;
	/** @param {Uint8Array} bytes @param {AdmissionLimits} repairedLimits @param {boolean} last */
	const check = (bytes, repairedLimits, last) => {
		const analysis = analyzeUpdate(bytes, doc, repairedLimits, knownRoots, true, accepted, last);
		if (analysis.valid && analysis.runs) {
			// With their new anchors, items can make up runs they did not before.
			const inParts = rewriteFrame(bytes, { runs: analysis.runs });
			const again = analyzeUpdate(inParts, doc, repairedLimits, knownRoots, true, accepted, last, true);
			if (again.valid) return { bytes: inParts, analysis: again };
		}
		return { bytes, analysis };
	};
	let shaped = false;
	for (;;) {
		const first = analyzeUpdate(u8, doc, limits, knownRoots, false, accepted, false, shaped);
		if (first.tooDeep) {
			u8 = withoutDeepValues(u8);
			continue;
		}
		if (first.runs && !first.repairs) {
			u8 = rewriteFrame(u8, { runs: first.runs });
			shaped = true;
			continue;
		}
		if (!first.contradicted) {
			if (!first.repairs) return { bytes: first.deleteBytes ?? u8, analysis: first };
			for (const parked of [false, true]) {
				if (parked ? first.crowded === 'own' || !first.released : first.crowded !== null) continue;
				const bytes = repairFrame(u8, doc, parked ? first.neighbours(false) : first.repairs, first);
				const result = check(bytes, { maxRootTypes, maxSamePositionInserts, maxDepth, maxWaitingDeletes }, false);
				if (result.analysis.valid) return result;
			}
			const bytes = repairFrame(u8, doc, first.neighbours(true), first);
			const result = check(bytes, { maxRootTypes, maxDepth, maxWaitingDeletes }, true);
			if (result.analysis.valid || first.shared === null) return result;
		}
		// A client sent different structs under one id, and another one waits here
		// already. That one stays. The rest of the update does not depend on it: an
		// editor can carry such structs in the upload of its own work.
		const from = first.contradicted ?? first.shared;
		u8 = rewriteFrame(u8, { keep: (at) => at.clock < (from.get(at.client) ?? Infinity) });
	}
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
 * @returns {'durable' | 'declined' | 'failed' | 'refused'}
 */
function asOutcome(value) {
	return value === 'declined' || value === 'failed' || value === 'refused' ? value : 'durable';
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
 *   maxSubdocuments?: number,
 *   maxSamePositionInserts?: number,
 *   maxUpdateStructs?: number,
 *   maxUpdateCopies?: number,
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
	// An update can be longer than the document it leaves, and gets longer by the
	// deletes added to it, so what a client may send has to fit here as well.
	const maxClusterUpdateBytes = checkByteCeiling(options.maxClusterUpdateBytes, 'maxClusterUpdateBytes', 1) ?? maxDocumentBytes + maxUpdateBytes;
	const maxRootTypes = checkPositiveCapOrInfinity(options.maxRootTypes, 'maxRootTypes') ?? DEFAULT_MAX_ROOT_TYPES;
	const maxSubdocuments = checkPositiveCapOrInfinity(options.maxSubdocuments, 'maxSubdocuments') ?? DEFAULT_MAX_SUBDOCUMENTS;
	const maxSamePositionInserts = checkPositiveCapOrInfinity(options.maxSamePositionInserts, 'maxSamePositionInserts') ?? DEFAULT_MAX_SAME_POSITION_INSERTS;
	const maxUpdateStructs = checkPositiveCapOrInfinity(options.maxUpdateStructs, 'maxUpdateStructs') ?? Infinity;
	const maxUpdateCopies = checkPositiveCapOrInfinity(options.maxUpdateCopies, 'maxUpdateCopies') ?? DEFAULT_MAX_UPDATE_COPIES;
	const leftFree = relayRoom(maxDocumentBytes);
	const persistOnEmpty = options.persistOnEmpty !== false;
	const gc = options.gc !== false;
	const onError = options.onError;
	const hasStore = !!(persist && typeof persist.store === 'function');
	// Floored, so a zero max-wait cannot spin a hot loop against a down backend.
	const retryPace = Math.max(1000, debounceMaxWait);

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
	 *   release: (() => void) | null,
	 *   blob?: Uint8Array | null, the bytes of a store that waits behind another
	 * }} CallHandle
	 */
	/**
	 * @typedef {{
	 *   doc: import('yjs').Doc,
	 *   encodedBytes: number,
	 *   docBytes: number,
	 *   docBytesExact: boolean,
	 *   historyBytes: number,
	 *   waitingBytes: number,
	 *   changes: number,
	 *   mergeDeletes: boolean, items were deleted since the last encoding
	 *   order: { vector: Uint8Array | null, structs: number, changes: number, at: number, took: number } | null,
	 *   v2FromBytes: number,
	 *   knownRootTypes: Set<string>,
	 *   refs: number,
	 *   loading: Promise<void> | null,
	 *   loaded: boolean,
	 *   dirty: boolean,
	 *   lastNoop: Uint8Array | null,
	 *   lastNoopSource: string | null,
	 *   updatesSinceStore: number,
	 *   debounceTimer: any,
	 *   maxWaitStart: number | null,
	 *   storing: Promise<any>,
	 *   newest: CallHandle | null,
	 *   storeAttempt: number,
	 *   retryBytes: Uint8Array | null, what a store has refused more than once, until the next edit
	 *   retryAfterMs: number | null,
	 *   askedRetry: boolean,
	 *   leftAt: number,
	 *   unsavedBytes: number,
	 *   chosen: boolean, goes when the write that is under way has failed
	 *   inflight: Set<CallHandle>
	 * }} TopicRecord
	 */
	/** @type {Map<string, TopicRecord>} */
	const topics = new Map();
	/** @type {AdmissionLimits} */
	const clientLimits = Object.freeze({ maxRootTypes, maxSubdocuments, maxSamePositionInserts, maxUpdateStructs, maxUpdateCopies, maxWaitingStructs: MAX_WAITING_STRUCTS, maxWaitingDeletes: maxUpdateCopies === Infinity ? Infinity : Math.max(MAX_WAITING_STRUCTS, Math.floor(maxUpdateCopies / maxUpdateBytes)), maxDepth: MAX_ANY_DEPTH });
	/** @type {AdmissionLimits} */
	const clusterLimits = Object.freeze({ maxRootTypes, maxSamePositionInserts: Infinity, maxUpdateStructs: Infinity, maxUpdateCopies: Infinity, maxDepth: MAX_ANY_DEPTH });
	// A stored document can hold deeper containers, and stays whole on its way
	// to an instance that has nothing of it.
	const wholeLimits = Object.freeze({ ...clusterLimits, maxDepth: Infinity });
	// A stricter budget for client updates must not close documents that open
	// with the default one.
	const maxBuildComparisons = Math.max(maxSamePositionInserts, DEFAULT_MAX_SAME_POSITION_INSERTS) * 64 * LOAD_COMPARISON_UPDATES;
	/** When a client update may make the authority read an exact size again. */
	let readFrom = -Infinity;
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
			rec.lastNoopSource = source;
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
		if (u8.length <= MAX_CACHED_NOOP_BYTES) {
			return rec.lastNoop !== null && rec.lastNoopSource === source && sameBytes(rec.lastNoop, u8);
		}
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

	/** Encode a document and note its exact size. @param {TopicRecord} rec */
	function refreshExactBytes(rec) {
		// Inserting text or adding a key leaves no deleted items to merge.
		// A pass over the whole document for those edits would slow every save.
		if (rec.mergeDeletes) {
			mergeDeleted(rec.doc, rec.doc.store.clients.keys());
			rec.mergeDeletes = false;
		}
		const measured = measureDocument(rec.doc);
		noteBytes(rec, measured);
		return measured;
	}

	/** @param {TopicRecord} rec @param {ReturnType<typeof measureDocument>} measured */
	function noteBytes(rec, { encodedBytes, integratedBytes, totalBytes }) {
		rec.encodedBytes = encodedBytes;
		rec.historyBytes = integratedBytes;
		rec.docBytes = totalBytes;
		rec.docBytesExact = true;
	}

	/** At most how many bytes a document holds. @param {TopicRecord} rec */
	function boundOf(rec) {
		return rec.docBytesExact ? rec.docBytes : rec.historyBytes + rec.waitingBytes;
	}

	/** Report a persist I/O failure to the host without throwing into the schedule. */
	function reportError(err, topic, op) {
		if (onError) {
			// The host's handler must not break the schedule.
			try { containRejection(onError(err, { topic, op }), () => {}); } catch { /* nothing left to tell */ }
		}
	}

	/** Documents that wait for the retry their store asked for. */
	let askedRetries = 0;
	/** Ends the wait of a flush for its next try. @type {Set<() => void>} */
	const naps = new Set();

	function clearSchedule(rec) {
		if (rec.debounceTimer !== null) {
			clearTimer(rec.debounceTimer);
			rec.debounceTimer = null;
		}
		rec.maxWaitStart = null;
		if (rec.askedRetry) {
			rec.askedRetry = false;
			askedRetries--;
		}
	}

	/** @param {any} err @returns {number | null} how soon a rejected store wants to be asked again */
	function retryAfter(err) {
		const ms = err?.retryAfterMs;
		return typeof ms === 'number' && ms >= 0 ? Math.min(Math.max(MIN_RETRY_MS, ms), retryPace) : null;
	}

	/** @param {TopicRecord} rec a document that is stored, open again or gone */
	function uncount(rec) {
		unsavedBytes -= rec.unsavedBytes;
		rec.unsavedBytes = 0;
		unsaved.delete(rec);
		if (unsavedBytes > 0) return;
		clearTimer(trimTimer);
		trimTimer = null;
	}

	/** @param {string} topic @param {TopicRecord} rec */
	function giveUp(topic, rec) {
		unload(topic, rec);
		rec.dirty = true; // for a flush that has not answered yet
		reportError(new Error('crdt: dropped the unsaved edits of a document nobody has open, because all of them take too much memory'), topic, 'store');
		if (!onError && unreported++ === 0) setTimer(reportDropped, 500);
	}

	/**
	 * Arm the recovery timer for a record holding unstored bytes: retry at the
	 * max-wait cadence, or when the store asked for it once nobody references
	 * the replica. Many that asked spread their retries, by 1 ms for each.
	 * @param {string} topic @param {TopicRecord} rec
	 */
	function armRetry(topic, rec) {
		const counts = rec.refs === 0 && monotonicNow() - rec.leftAt >= UNSAVED_MS;
		if (rec.debounceTimer === null) {
			let wait = retryPace;
			if (rec.refs === 0 && rec.retryAfterMs !== null) {
				wait = Math.min(wait, rec.retryAfterMs + randomFloat() * askedRetries);
				rec.askedRetry = true;
				askedRetries++;
			}
			rec.debounceTimer = setTimer(() => {
				rec.debounceTimer = null;
				if (destroyed || topics.get(topic) !== rec || !rec.dirty) return;
				storeNow(topic, rec);
			}, wait);
		}
		if (!counts) return;
		rec.debounceTimer.unref?.();
		unsavedBytes -= rec.unsavedBytes;
		rec.unsavedBytes = boundOf(rec) + UNSAVED_DOC_BYTES;
		unsavedBytes += rec.unsavedBytes;
		unsaved.set(rec, () => giveUp(topic, rec));
		if (rec.chosen && rec.inflight.size === 0 && unsavedBytes > unsavedLimit) giveUp(topic, rec);
		trimSoon();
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
		handle.blob = null;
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
	 * marks the record dirty again and retries (see {@link armRetry}, with a
	 * failure surfaced through `onError` each attempt), so an edit-then-silence
	 * is never stranded in memory. Only a decline lets a dirty replica go.
	 * The returned promise never rejects: it resolves to this attempt's outcome
	 * so an explicit flush can report what actually happened to the bytes.
	 * @param {string} topic @param {TopicRecord} rec
	 * @param {FlushToken | null} [flush] - the explicit flush that armed this
	 *   store, registered as a waiter so its deadline only cancels writes no
	 *   other flush still needs and so its budget joins the deadline the host
	 *   is handed; null for a store the background schedule owns.
	 * @param {Uint8Array | null} [preencoded] - optional already-encoded full
	 *   snapshot captured during atomic update admission.
	 * @returns {Promise<'durable' | 'declined' | 'failed' | 'refused'>} `refused`
	 *   when the store rejected and asked for another try
	 */
	function storeNow(topic, rec, flush = null, preencoded = null) {
		clearSchedule(rec);
		rec.dirty = false;
		rec.retryAfterMs = null;
		rec.chosen = false;
		rec.updatesSinceStore = 0;
		if (!persist || typeof persist.store !== 'function') return rec.storing.then(asOutcome, () => 'failed');
		let blob;
		if (preencoded !== null) {
			blob = preencoded;
		} else {
			try {
				blob = rec.retryBytes ?? refreshExactBytes(rec).encoded;
				// A store that rejects while nobody edits is asked again with the
				// same bytes. The host gets a copy, it may change or transfer them.
				if (rec.storeAttempt > 0) {
					rec.retryBytes = blob;
					blob = blob.slice();
				}
			} catch (err) {
				rec.dirty = true;
				if (!destroyed) reportError(err, topic, 'store');
				if (!destroyed && topics.get(topic) === rec) armRetry(topic, rec);
				return Promise.resolve('failed');
			}
		}
		// A write that still waits behind another one takes the newer bytes, so a
		// store that hangs while somebody edits holds two copies and not one per save.
		if (rec.newest?.blob) {
			rec.newest.blob = blob;
			return rec.storing;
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
			release: null,
			blob
		};
		if (flush !== null) handle.waiters.add(flush);
		rec.inflight.add(handle);
		const settled = rec.storing
			// A store waits behind the previous one, so it can be abandoned
			// before it is ever issued: handing the host a signal that already
			// fired would be a write nobody wants. The deadline is read HERE,
			// not at capture time, so a longer-budget flush that joined while
			// this write was queued is already part of it.
			.then(() => {
				const bytes = handle.blob;
				handle.blob = null;
				if (!handle.abandoned) return persist.store(topic, bytes, { signal: handle.aborter.signal, deadline: waiterDeadline(handle), attempt });
			})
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
					// The host says that this state is safe elsewhere. The
					// bytes are NOT durable here, so keep the record dirty and
					// re-probe at the max-wait cadence while the replica is in
					// use. On the unload path it goes, so a host that always
					// declines never pins one. A host that only cannot write
					// NOW, such as an instance without the persist lease, has
					// to reject: the lease holder may never have seen the edit.
					rec.storeAttempt = attempt;
					rec.dirty = true;
					if (rec.refs === 0) unload(topic, rec);
					else armRetry(topic, rec);
					return outcome;
				}
				rec.storeAttempt = 0;
				rec.retryBytes = null;
				rec.leftAt = monotonicNow();
				uncount(rec);
				if (rec.refs === 0) {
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
				const wait = retryAfter(err);
				const outcome = wait === null ? 'failed' : 'refused';
				// Also for a flush that goes on when a shorter one gave the newer
				// write up.
				rec.retryAfterMs = wait;
				if (rec.newest !== handle) return outcome;
				rec.storeAttempt = attempt;
				rec.dirty = true;
				armRetry(topic, rec);
				return outcome;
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
		uncount(rec);
		clearSchedule(rec);
		rec.dirty = false;
		rec.retryBytes = null;
		// Nothing is normally in flight here (a clean unload follows a settled
		// store), but an erasure can land on top of live I/O: whatever it was
		// reading or writing is about to be irrelevant, so cancel it.
		abortInFlight(topic, rec, new Error('crdt: topic unloaded'));
		if (topics.get(topic) === rec) topics.delete(topic);
		try { rec.doc.destroy(); } catch { /* a destroyed doc must not break unload */ }
	}

	/**
	 * Reference the topic's replica and load it, coalescing concurrent
	 * cold joins onto ONE `persist.load` (the hydrate-stampede gate: N
	 * simultaneous joiners to an empty topic produce exactly one load; the
	 * rest await the same promise). A failed load forgets the topic and
	 * rejects every coalesced waiter, so a retry re-attempts the load. The
	 * reference counts from the call on: `refs === 0` is the one sign that
	 * nobody has the document.
	 * @param {string} topic
	 * @returns {Promise<TopicRecord>}
	 */
	function ensure(topic) {
		if (destroyed) return Promise.reject(new Error('crdt: authority destroyed'));
		let rec = topics.get(topic);
		if (rec) {
			// A re-join during the on-empty store keeps the live replica: the
			// store completes in the background and nothing is unloaded.
			rec.refs++;
			uncount(rec);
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
			docBytesExact: true,
			historyBytes: EMPTY_DOC_ENCODED_BYTES,
			waitingBytes: 0,
			changes: 0,
			mergeDeletes: false,
			order: null,
			v2FromBytes: 0,
			knownRootTypes: new Set(),
			refs: 1,
			loading: null,
			loaded: false,
			dirty: false,
			lastNoop: null,
			lastNoopSource: null,
			updatesSinceStore: 0,
			debounceTimer: null,
			maxWaitStart: null,
			storing: Promise.resolve(),
			newest: null,
			storeAttempt: 0,
			retryBytes: null,
			retryAfterMs: null,
			askedRetry: false,
			leftAt: 0,
			unsavedBytes: 0,
			chosen: false,
			inflight: new Set()
		};
		detachName(topic);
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
					if (norm.bytes.length === 0) {
						throw new CrdtAuthorityError(
							'MALFORMED_UPDATE',
							'crdt: persist.load returned malformed CRDT bytes'
						);
					}
					const started = monotonicNow();
					const { bytes, analysis: loadAnalysis, built } = analyzeWhole(norm.bytes, rec.doc, { maxRootTypes }, rec.knownRootTypes);
					if (!loadAnalysis.valid) {
						if (loadAnalysis.refusalCode === 'ROOT_TYPES_LIMIT_EXCEEDED') {
							throw new CrdtAuthorityError(
								'ROOT_TYPES_LIMIT_EXCEEDED',
								'crdt: persist.load document exceeds maxRootTypes',
								{ limit: loadAnalysis.limit, actual: loadAnalysis.actual }
							);
						}
						if (loadAnalysis.refusalCode === 'UPDATE_TOO_COMPLEX') {
							throw new CrdtAuthorityError(
								'UPDATE_TOO_COMPLEX',
								'crdt: persist.load document takes too many comparisons to build',
								{ limit: loadAnalysis.limit, actual: loadAnalysis.actual }
							);
						}
						throw new CrdtAuthorityError(
							'MALFORMED_UPDATE',
							'crdt: persist.load returned malformed CRDT bytes'
						);
					}
					try {
						if (built === null) applyAnalyzed(rec.doc, bytes, loadAnalysis);
						else {
							rec.doc.destroy();
							rec.doc = built;
						}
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
					noteBytes(rec, loaded);
					rec.waitingBytes = waitingBytesOf(rec.doc.store);
					noteOrder(rec, built !== null, started);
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
	 * @returns {Promise<'durable' | 'declined' | 'failed' | 'refused'>}
	 */
	function flushOne(topic, rec, flush) {
		for (const handle of rec.inflight) {
			if (handle.kind === 'store') handle.waiters.add(flush);
		}
		if (rec.loaded && rec.dirty && hasStore && topics.get(topic) === rec) return storeNow(topic, rec, flush);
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
			// The same goes for a newer write that is still under way, and for
			// a document that was dropped since.
			if (outcome !== 'durable' || rec.dirty || rec.inflight.has(rec.newest)) dirty.push(topic);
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
	 * Run one bounded flush over a snapshot of records. A topic is done when a
	 * write with all that was there at the call has landed. Each write holds the
	 * whole document, so when one is refused a newer one or the next try does.
	 * The deadline stops the WAIT, not the work: topics still in flight when it
	 * expires are reported as timed out, and every write this flush was the last
	 * one waiting on is abandoned - its signal fires, its captured state goes
	 * back to dirty, and the retry schedule picks it up - so a flush can never
	 * leave bytes it failed to confirm looking stored. A write another flush is
	 * still waiting on keeps running, and keeps being handed the LATER deadline:
	 * the shortest budget in the room must not decide for everybody, through the
	 * signal or through the hint.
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
			const end = monotonicNow() + timeout;
			/** @param {string} topic @param {TopicRecord} rec @param {{ last: boolean, newer: boolean }} tried @returns {boolean} whether the topic is tried again */
			const tryLater = (topic, rec, tried) => {
				let wait = rec.retryAfterMs;
				if (wait === null) return false;
				const left = end - monotonicNow();
				if (wait >= left) {
					if (tried.last) return false;
					tried.last = true;
					wait = left - Math.min(LAST_TRY_MS, left / 4);
				}
				const wake = () => {
					clearTimer(timer);
					naps.delete(wake);
					flushTopic(topic, rec, tried);
				};
				const timer = setTimer(wake, wait);
				naps.add(wake);
				return true;
			};
			/** @param {string} topic @param {TopicRecord} rec @param {{ last: boolean, newer: boolean }} tried what this flush had: its try shortly before the end, and a newer write after a failure */
			const flushTopic = (topic, rec, tried) => {
				// The deadline already answered for this topic: its late
				// settlement belongs to the schedule, not to this flush.
				if (!pending.has(topic)) return;
				flushOne(topic, rec, token).then((outcome) => {
					if (!pending.has(topic)) return;
					if ((outcome === 'failed' || outcome === 'refused') && topics.get(topic) === rec) {
						if (rec.inflight.has(rec.newest) && (outcome === 'refused' || !tried.newer)) {
							tried.newer = true;
							flushTopic(topic, rec, tried);
							return;
						}
						if (tryLater(topic, rec, tried)) return;
					}
					pending.delete(topic);
					outcomes.set(topic, outcome === 'refused' ? 'failed' : outcome);
					if (--waiting === 0) finish();
				});
			};
			for (const [topic, rec] of targets) {
				pending.set(topic, rec);
				flushTopic(topic, rec, { last: false, newer: false });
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
					// Without a write under way, the store has refused and was to be
					// asked again.
					outcomes.set(topic, 'failed');
					for (const handle of [...rec.inflight]) {
						// Only writes THIS flush was waiting on, and only once
						// it is the last one waiting: a concurrent flush with a
						// longer budget still needs its write to land.
						if (!handle.waiters.delete(token)) continue;
						outcomes.set(topic, 'timedout');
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
	 * Count what Yjs compares to build a whole document from one update.
	 * @param {Uint8Array} bytes
	 * @param {Y.Doc} blank
	 * @param {number} limit
	 */
	function countAsOne(bytes, blank, limit) {
		return analyzeUpdate(bytes, blank, { maxBuildComparisons: limit, countAll: true }, null, true, true, true);
	}

	/**
	 * Build a whole document in the order of `orderedPieces`, and count on the
	 * way what Yjs compares for it. It has to be half of the order of Yjs or
	 * less, as every piece is counted and then built. That order is only counted
	 * to the limit if the pieces take more than half of what is known of it.
	 * @param {Uint8Array} bytes the document, valid and with nothing that waits
	 * @param {number} clientID for the new replica
	 * @param {number} atLeast what Yjs compares for it as one update and more
	 * @param {() => number} asOne counts that, Infinity past the limit
	 * @returns {Y.Doc | null} null if it cannot be cut into pieces, or they take too long
	 */
	function buildInOrder(bytes, clientID, atLeast, asOne) {
		const pieces = orderedPieces(rewriteFrame(bytes, { deletes: false }));
		if (pieces === null) return null;
		const deletes = rewriteFrame(bytes, { keep: () => false });
		const doc = new Y.Doc({ gc });
		doc.clientID = clientID;
		let cap = atLeast / 2;
		let asked = false;
		let compared = 0;
		let done = false;
		/** @param {Uint8Array} piece */
		const count = (piece) => analyzeUpdate(piece, doc, { maxBuildComparisons: cap - compared, countAll: true, piece: true }, null, false, true, true, true);
		try {
			Y.transact(doc, (transaction) => {
				try {
					for (const piece of pieces) {
						let counted = count(piece);
						if (!asked && counted.refusalCode === 'UPDATE_TOO_COMPLEX') {
							asked = true;
							cap = Math.min(asOne() / 2, maxBuildComparisons);
							if (cap <= compared) return;
							counted = count(piece);
						}
						if (!counted.valid || counted.createsPending) return;
						compared += counted.compared;
						Y.applyUpdate(doc, piece, REMOTE_ORIGIN);
					}
					if (deletes.length > EMPTY_DOC_ENCODED_BYTES) applyInParts(transaction, deletes, null);
					done = true;
				} finally {
					// As in `applyAndDetectChange`.
					for (const type of transaction.changed.keys()) {
						if (type._item === null) continue;
						doc.on('beforeObserverCalls', suppressNestedEvents);
						break;
					}
				}
			}, REMOTE_ORIGIN);
		} catch {
			done = false;
		}
		if (done && doc.store.pendingStructs === null && doc.store.pendingDs === null) return doc;
		try { doc.destroy(); } catch { /* ignore */ }
		return null;
	}

	/**
	 * Analyze a whole document for a replica that holds nothing. Whatever was
	 * accepted once has to open again, unless the build alone would keep this
	 * process from everything else. A document that takes Yjs long as one update
	 * is built in pieces, in an order that follows how it was made. If that is
	 * not much shorter, the limit decides for the order of Yjs.
	 * @param {Uint8Array} bytes
	 * @param {Y.Doc} blank
	 * @param {AdmissionLimits} limits
	 * @param {Set<string>} knownRoots
	 * @returns {ReturnType<typeof analyzeAndRepair> & { built: Y.Doc | null }} `built`: the document, if it was built in pieces
	 */
	function analyzeWhole(bytes, blank, limits, knownRoots) {
		/** @param {number} actual */
		const refused = (actual) => ({
			bytes, analysis: { ...INVALID_UPDATE_ANALYSIS, refusalCode: 'UPDATE_TOO_COMPLEX', limit: maxBuildComparisons, actual }, built: null
		});
		const known = refusedBuilds.size > 0 ? refusedBuilds.get(buildKey(maxBuildComparisons, bytes)) : undefined;
		if (known !== undefined) return refused(known);
		const counted = analyzeAndRepair(bytes, blank, { ...limits, maxBuildComparisons, orInPieces: true }, knownRoots, true);
		if (counted.analysis.refusalCode !== 'UPDATE_TOO_COMPLEX') return { ...counted, built: null };
		const whole = analyzeAndRepair(bytes, blank, limits, knownRoots, true);
		const { valid, noop, createsPending } = whole.analysis;
		if (!valid) return { ...whole, built: null };
		/** @type {ReturnType<typeof analyzeUpdate> | null} */
		let one = null;
		const asOne = () => (one = countAsOne(whole.bytes, blank, maxBuildComparisons)).compared ?? Infinity;
		const built = noop || createsPending ? null : buildInOrder(whole.bytes, blank.clientID, counted.analysis.limit, asOne);
		if (built === null) {
			if (one === null) asOne();
			if (one.refusalCode === 'UPDATE_TOO_COMPLEX') {
				rememberRefusedBuild(maxBuildComparisons, bytes, one.actual);
				return refused(one.actual);
			}
		}
		return { ...whole, built };
	}

	/** @param {Y.Doc} doc */
	function countStructs(doc) {
		let structs = 0;
		for (const list of doc.store.clients.values()) structs += list.length;
		return structs;
	}

	/**
	 * Keep whether pieces are the shorter way to build a document.
	 * @param {TopicRecord} rec
	 * @param {boolean} inPieces
	 * @param {number} started when it began to be looked at
	 */
	function noteOrder(rec, inPieces, started) {
		const at = monotonicNow();
		rec.order = { vector: inPieces ? Y.encodeStateVector(rec.doc) : null, structs: countStructs(rec.doc), changes: rec.changes, at, took: at - started };
		return rec.order.vector;
	}

	/**
	 * Up to which state a client that holds nothing cuts the document into the
	 * pieces of `orderedPieces`, so that it does not build it in the order Yjs
	 * takes for one update when that order is the long one. A client cannot
	 * count, so the choice is made here, as at a load. What arrived since it was
	 * made is not cut.
	 *
	 * Most documents show in one pass over their lists that no order takes
	 * long, and need no count. The answer holds for the document as it is, and
	 * while little arrives for `SYNC_REST` times the time it took.
	 * @param {TopicRecord} rec a loaded topic in which nothing waits
	 * @returns {{ vector: Uint8Array | null, full?: Uint8Array } | null} the order and any bytes already written to choose it
	 */
	function syncBase(rec) {
		const structs = countStructs(rec.doc);
		if (structs ** 2 * 3 <= ORDERED_BUILD_AT) return null;
		const kept = rec.order;
		if (kept !== null && (kept.changes === rec.changes ||
			(structs - kept.structs <= SYNC_SUFFIX_STRUCTS && monotonicNow() - kept.at < kept.took * SYNC_REST))) return kept;
		const started = monotonicNow();
		const least = Math.min(orderedBuildAt(structs), maxBuildComparisons);
		let built = null;
		let full;
		if (buildBound(rec.doc) > least) {
			const bytes = refreshExactBytes(rec).encoded;
			full = bytes;
			const blank = new Y.Doc({ gc });
			/** @param {number} limit */
			const asOne = (limit) => countAsOne(bytes, blank, limit).compared ?? Infinity;
			if (asOne(least) === Infinity) built = buildInOrder(bytes, blank.clientID, least, () => asOne(maxBuildComparisons));
			blank.destroy();
			built?.destroy();
		}
		return { vector: noteOrder(rec, built !== null, started), full };
	}

	/**
	 * At most what waits after an update of which something waits: what does
	 * now, and all of the update that cannot fit yet.
	 * @param {TopicRecord} rec
	 * @param {Uint8Array} u8
	 * @param {Map<number, number> | null | undefined} waiting the first clock of its structs that wait, by client
	 */
	function waitingBytesWith({ doc }, u8, waiting) {
		const { pendingStructs, pendingDs } = doc.store;
		const structs = pendingStructs === null ? [] : [pendingStructs.update];
		if (waiting) structs.push(waitingPart(u8, waiting));
		const deletes = rewriteFrame(u8, { keep: () => false });
		return waitingBytesOf(
			doc.store,
			structs.length > 0 ? parkedStructs(doc, structs)?.update ?? null : null,
			deletes.length <= EMPTY_DOC_ENCODED_BYTES ? pendingDs : Y.mergeUpdatesV2([Y.convertUpdateFormatV1ToV2(deletes), ...(pendingDs === null ? [] : [pendingDs])])
		);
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
		rec.changes++;
		rec.retryBytes = null;
		rec.dirty = true;
		rec.updatesSinceStore++;
		if (rec.updatesSinceStore >= snapshotEvery) {
			storeNow(topic, rec, null, encoded);
		} else {
			scheduleStore(topic, rec);
		}
	}

	/**
	 * Admit and merge one inbound update into a topic's replica. Whether it fits
	 * is known before the replica changes, from what the update can add to it at
	 * most, so a refusal leaves everything as it was and nothing is copied.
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
		const reportedBytes = boundOf(rec);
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
		// O(u8.length).
		// Another instance accepted a cluster update before relaying it, parked
		// structs included, so it is repaired like a stored document. One that a
		// replica without content builds its document from is counted like one.
		const whole = source === 'cluster' && rec.doc.store.clients.size === 0 &&
			rec.doc.store.pendingStructs === null && rec.doc.store.pendingDs === null;
		const started = whole ? monotonicNow() : 0;
		/** By how many bytes what the document holds can grow. */
		let growth = singleItemGrowth(u8, rec.doc);
		/** @type {ReturnType<typeof analyzeUpdate>} */
		let analysis = SINGLE_ITEM_ANALYSIS;
		/** @type {Y.Doc | null} */
		let built = null;
		if (growth === 0) {
			/** @type {ReturnType<typeof analyzeAndRepair> & { built?: Y.Doc | null }} */
			const read = whole ? analyzeWhole(u8, rec.doc, wholeLimits, rec.knownRootTypes)
				: analyzeAndRepair(u8, rec.doc, source === 'client' ? clientLimits : clusterLimits, rec.knownRootTypes, source === 'cluster');
			({ analysis, built = null } = read);
			u8 = analysis.extraDeletes ? withDeletes(read.bytes, analysis.extraDeletes) : read.bytes;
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
			if (u8 === norm.bytes) rememberDuplicate(rec, source, norm.bytes);
			return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: reportedBytes };
		}
		if (built !== null) {
			const next = measureDocument(built);
			if (next.totalBytes > maxDocumentBytes) {
				built.destroy();
				return {
					ok: false, applied: false, bytes: null, code: 'DOCUMENT_TOO_LARGE',
					limit: maxDocumentBytes, actual: next.totalBytes, documentBytes: reportedBytes
				};
			}
			rec.doc.destroy();
			rec.doc = built;
			noteBytes(rec, next);
			recordAdmission(topic, rec, next.encoded, analysis.newRoots);
			noteOrder(rec, true, started);
			return { ok: true, applied: true, bytes: u8, code: null, documentBytes: next.totalBytes };
		}
		// A client can use its ids twice. A viewer that still lacks what the
		// document holds would take the struct of the update in its place.
		if (analysis.covered) u8 = Y.diffUpdate(u8, Y.encodeStateVector(analysis.covered));
		// The counts in an empty document cannot get longer than those of the
		// update. With deletes added its own are merged, and those that change
		// nothing can be part of others.
		if (analysis.size) growth = u8.length + analysis.size.adds - analysis.size.frees - (analysis.extraDeletes ? 0 : analysis.size.known) +
			(rec.doc.store.clients.size > 0 ? HEADER_BYTES : -EMPTY_DOC_ENCODED_BYTES);
		const { store } = rec.doc;
		const { pendingStructs, pendingDs } = store;
		// What waits stays as it is unless more has to wait or some of it fits now.
		const settled = !analysis.createsPending && !analysis.touchesPending;
		let waiting = rec.waitingBytes;
		if (analysis.createsPending) waiting = waitingBytesWith(rec, u8, analysis.waiting);
		else if (analysis.touchesPending && !analysis.stillWaits) waiting = waitingBytesOf(store, null, pendingDs);
		const total = () => rec.historyBytes + growth + waiting + (source === 'client' ? leftFree : 0);
		// An update that adds nothing fits whatever the document holds.
		if (growth + waiting > rec.waitingBytes && total() > maxDocumentBytes) {
			// What has to wait is no part of the history.
			if (analysis.size && analysis.waiting) growth -= u8.length - fittingPart(u8, analysis.waiting).length;
			const now = monotonicNow();
			if (total() > maxDocumentBytes && !rec.docBytesExact && (source === 'cluster' || now >= readFrom)) {
				refreshExactBytes(rec);
				if (source === 'client') readFrom = Math.max(readFrom, now - READ_AHEAD) + (monotonicNow() - now) * READ_REST;
			}
			if (total() > maxDocumentBytes) {
				return {
					ok: false, applied: false, bytes: null, code: 'DOCUMENT_TOO_LARGE',
					limit: maxDocumentBytes, actual: total(), documentBytes: boundOf(rec)
				};
			}
		}
		// Yjs reads and writes `pendingDs` after every update. With no range in
		// reach that changes nothing, and it sits out.
		if (settled) store.pendingDs = null;
		let changed;
		try {
			changed = applyAnalyzed(rec.doc, u8, analysis);
		} catch {
			refreshExactBytes(rec);
			return { ok: false, applied: false, bytes: null, code: 'MALFORMED_UPDATE', documentBytes: rec.docBytes };
		} finally {
			if (settled) store.pendingDs = pendingDs;
		}
		if (!changed && sameBytes(pendingStructs?.update, store.pendingStructs?.update) && sameBytes(pendingDs, store.pendingDs)) {
			if (u8 === norm.bytes) rememberDuplicate(rec, source, norm.bytes);
			return { ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes: reportedBytes };
		}
		rec.historyBytes += growth;
		rec.waitingBytes = analysis.touchesPending ? waitingBytesOf(store) : waiting;
		rec.docBytesExact = false;
		if (changed === 'deleted') rec.mergeDeletes = true;
		recordAdmission(topic, rec, null, analysis.newRoots);
		if (whole) noteOrder(rec, false, started);
		return { ok: true, applied: true, bytes: u8, code: null, documentBytes: boundOf(rec) };
	}

	const authority = {
		/**
		 * Load (once) and reference the topic's replica. Every successful
		 * acquire must be paired with one `release`.
		 * @param {string} topic
		 * @returns {Promise<void>}
		 */
		acquire(topic) {
			return ensure(topic).then(() => {});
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
			rec.leftAt = monotonicNow();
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
				// opted out of the final write by contract. The newest write
				// unloads the replica itself, and can hold a newer edit.
				if (rec.refs === 0 && !rec.inflight.has(rec.newest) && (!rec.dirty || !hasStore || !persistOnEmpty)) unload(topic, rec);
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
		 * No bytes at all when the vector names the same deletions and nothing is
		 * missing (`deletionsId`).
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
				// Yjs in a browser takes seconds for a longer row, so a joiner gets
				// it with the update that lets it fit. Without a state vector the
				// caller may want to store the document.
				const withheld = rec.doc.store.pendingStructs?.count > MAX_SENT_WAITING_STRUCTS;
				const svLimit = Math.max(maxUpdateBytes, maxDocumentBytes);
				const norm = normalizeBoundedBytes(stateVector, svLimit);
				// A vector with no clients asks for the whole document. Encoding
				// a delta first would write the same bytes twice after an edit.
				if (norm.ok && norm.bytes.length > 0 && norm.bytes[0] !== 0 && scanStateVector(norm.bytes)) {
					try {
						if (withheld) return encodeIntegrated(rec.doc, norm.bytes, true);
						const delta = encodeState(rec.doc, norm.bytes);
						if (delta.byteLength <= EMPTY_DOC_ENCODED_BYTES) return delta;
						const clocks = Y.decodeStateVector(norm.bytes);
						// Only the entry for the deletions has clock 0, do not hash without it.
						if ([...clocks.values()].includes(0) && clocks.has(deletionsId(delta))) return new Uint8Array(0);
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
				if (withheld) return encodeIntegrated(rec.doc, undefined, true);
			}
			const full = refreshExactBytes(rec).encoded;
			if (full.byteLength > maxDocumentBytes) return null;
			return full;
		},

		/**
		 * The answer to a sync request, in v2 when the client reads it, asks for
		 * the whole document and gets it in fewer bytes, else in v1. The client
		 * needs `format` to read `diff`.
		 *
		 * `pieces` comes along with a whole document, also one asked for without
		 * a state vector, when Yjs would take long to build it from one update,
		 * and less long in pieces. It is the state vector up to which
		 * `applySyncAnswer` cuts `diff` with `orderedPieces`. `diff` is v1 then,
		 * as it is without `pieces`.
		 * @param {string} topic
		 * @param {Uint8Array | number[] | null | undefined} stateVector
		 * @param {boolean} readsV2 what `connectionAcceptsCrdtV2(ws)` says
		 * @returns {{ format: 1 | 2, diff: Uint8Array | null, pieces?: Uint8Array }}
		 */
		answerSync(topic, stateVector, readsV2) {
			const rec = topics.get(topic);
			const empty = stateVector?.length === 1 && stateVector[0] === 0;
			const whole = (empty || stateVector === null || stateVector === undefined) && rec?.loaded &&
				!rec.doc.store.pendingStructs && !rec.doc.store.pendingDs;
			const order = whole ? syncBase(rec) : null;
			const pieces = order?.vector;
			let full = order?.full;
			if (!pieces && whole && empty && readsV2) {
				if (!rec.docBytesExact) full = refreshExactBytes(rec).encoded;
				const v1Bytes = rec.encodedBytes;
				if (v1Bytes >= rec.v2FromBytes) {
					const bytes = encodeWholeV2(rec.doc);
					if (bytes !== null && bytes.byteLength < v1Bytes) return { format: 2, diff: bytes };
					// No joiner pays for that attempt again before the document doubled.
					rec.v2FromBytes = v1Bytes * 2;
				}
			}
			const diff = full ? (full.byteLength <= maxDocumentBytes ? full : null) : authority.diff(topic, stateVector);
			return pieces ? { format: 1, diff, pieces } : { format: 1, diff };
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
		 * A store that rejects with `retryAfterMs` is asked again within the budget.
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
				uncount(rec);
				rec.retryBytes = null;
				abortInFlight(topic, rec, reason);
				try { rec.doc.destroy(); } catch { /* ignore */ }
			}
			topics.clear();
			for (const wake of naps) wake();
			forgetLargeRepeats(null);
		}
	};
	return authority;
}
