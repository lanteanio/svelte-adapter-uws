/** The per-document access record a CRDT guard resolves to. */
export interface CrdtAccess {
	/** May subscribe: receives the initial diff and live updates. */
	read: boolean;
	/** May emit document updates that mutate shared state. */
	write: boolean;
	/**
	 * Carried and cached in the access record. Shared document updates require
	 * write access because the authority cannot verify comment-only changes.
	 */
	comment: boolean;
}

/**
 * Normalize a guard's return value into the access record: a non-object is a
 * boolean gate widened to all three rights; an object is a partial record
 * whose missing rights default to `false` (so `{read: true}` means read-only).
 */
export function normalizeCrdtAccess(value: unknown): CrdtAccess;

/** What the authority tells a `persist.load` call about the context it runs in. */
export interface CrdtLoadInfo {
	/**
	 * Aborts when the topic is erased (`drop`) or the authority is destroyed
	 * while the load is in flight - the handle for cancelling the host's own
	 * query instead of leaving it running against a torn-down authority. Loads
	 * are not retried by the authority (a failed load forgets the topic and the
	 * next `acquire` re-attempts it), so there is no attempt count here.
	 */
	signal: AbortSignal;
}

/** What the authority tells a `persist.store` call about the context it runs in. */
export interface CrdtStoreInfo {
	/**
	 * Aborts when the last explicit flush waiting on this call runs out of
	 * budget, when the topic is erased, or when the authority is destroyed
	 * (a flush that gives up while another is still waiting does not fire
	 * it - see `deadline`). Honouring it is optional -
	 * ignoring it simply runs the write to completion - but a host that passes
	 * it into its client turns a wedged backend into a bounded shutdown.
	 *
	 * Once it fires, this write no longer counts either way: whatever it
	 * resolves or rejects with is discarded. So a host may honour the abort
	 * however it likes - reject, or abandon the write and resolve - without
	 * the flush ever reading the abandoned write as durable. When it was a
	 * flush budget that fired it, the state this write captured also goes back
	 * to dirty and the authority reschedules a fresh full-state write; an
	 * erase or a teardown has no record left to reschedule, which is why those
	 * two do not report through `onError` either. The one thing an ignoring
	 * host gives up is ordering: the rescheduled write can overlap the one it
	 * abandoned, so a host that wants its writes for a topic strictly
	 * serialized should honour the signal.
	 */
	signal: AbortSignal;
	/**
	 * Epoch ms (a `Date.now()` reading) at which the last flush still waiting
	 * on this write stops waiting, or `null` when nothing bounds it: a store
	 * the background schedule owns (no caller is waiting on it), or one whose
	 * only waiters opted out with an `Infinity` budget. Use it to size a
	 * statement timeout.
	 *
	 * It is the LATEST budget among the flushes waiting when the write is
	 * dispatched, not the budget of the one that armed it, so a short flush
	 * running next to a long one does not shorten the long one's write. The
	 * residual: a flush that starts waiting on a write already dispatched
	 * cannot widen the reading the host already took. That write is not
	 * aborted (the signal fires only when the LAST flush waiting on it gives
	 * up), but a host that bounded its own I/O by the earlier reading has
	 * already stopped - bound on `signal` too if the write must survive for
	 * whoever is still waiting.
	 */
	deadline: number | null;
	/**
	 * 1 on the first store of the current unstored state, incremented for every
	 * consecutive retry after a write that did not confirm (one that failed,
	 * declined, or was abandoned by a flush deadline), reset by a successful
	 * one. Lets a host back off or escalate without tracking state per topic.
	 *
	 * It counts retries, not writes: sustained editing against a healthy
	 * backend reports 1 on every store however fast the edits arrive, so
	 * `attempt > n` means "n writes of this state did not stick", never "this
	 * document is busy".
	 */
	attempt: number;
}

/** Durable persistence hooks - the host app owns the I/O, the authority owns the schedule. */
export interface CrdtPersist {
	/** Load the durable full-state blob for a cold topic; null/undefined for a brand-new document. */
	load?: (topic: string, info: CrdtLoadInfo) => Promise<Uint8Array | number[] | null | undefined> | Uint8Array | number[] | null | undefined;
	/**
	 * Store the compacted full-state blob. Called on the debounce schedule,
	 * never inline on the message path.
	 *
	 * Throw (or reject) when the bytes are not stored: the replica stays loaded
	 * and the write is repeated every `debounceMaxWait` (at least 1000 ms), each
	 * failure reported through `onError`. An error with a numeric `retryAfterMs`
	 * (at least 100) asks for an earlier retry once the last reference is
	 * released, and `persistNow()` then repeats the write within its budget.
	 * Use it when the write only has to wait, such as for a persist lease that
	 * another instance holds.
	 *
	 * Resolve `false` only when the data is known to be safe elsewhere: a
	 * replica without references is unloaded then. An instance that did not get
	 * the lease does not know that, its holder may have missed the last edit.
	 */
	store?: (topic: string, bytes: Uint8Array, info: CrdtStoreInfo) => Promise<void | boolean> | void | boolean;
}

/** Per-call overrides for an explicit flush. */
export interface CrdtFlushOptions {
	/**
	 * Milliseconds to wait before giving up on the topics still in flight.
	 * Defaults to the authority's `flushTimeout`. `Infinity` waits
	 * indefinitely - only correct when something else bounds the caller.
	 */
	timeout?: number;
}

/**
 * What one explicit flush did, per topic. The four outcome sets partition the
 * flushed topics; `dirty` is the crosscutting view of what is NOT known
 * durable, so a shutdown path can log exactly which documents are at risk.
 */
export interface CrdtFlushResult {
	/**
	 * True when nothing is left unconfirmed - exactly `dirty.length === 0`, so
	 * `if (result.ok) authority.destroy()` can never discard bytes. A decline
	 * is not data loss when the host is right that the data is safe elsewhere,
	 * but it is not durable at THIS authority, so it still clears `ok`; so does
	 * a topic edited while the flush ran, and so does any topic holding edits
	 * on an authority with no `store` hook, which has nothing to make them
	 * durable with.
	 */
	ok: boolean;
	/**
	 * Topics whose store resolved, plus topics that had nothing unstored. Empty
	 * when no `persist.store` hook is configured: an authority with no store
	 * hook can never claim a topic is durable.
	 */
	durable: string[];
	/** Topics whose store resolved `false` (declined the write). */
	declined: string[];
	/**
	 * Topics whose store rejected, also on the last try the budget allowed when
	 * it asked for one with `retryAfterMs`. The error itself is reported through
	 * `onError`.
	 */
	failed: string[];
	/**
	 * Topics whose store had not settled when the budget expired. The write is
	 * abandoned - its signal fires and its answer is discarded however it
	 * eventually settles - the record goes back to dirty, and a fresh
	 * full-state write is scheduled at the `debounceMaxWait` cadence (floored
	 * at 1000 ms). The flush stopped waiting; it did not decide the bytes were
	 * safe.
	 *
	 * The rescheduled write is one attempt, not an unbounded retry loop: only
	 * an explicit flush has a deadline, so if that write ALSO never settles the
	 * topic's persistence stalls until it settles or until the next
	 * `persistNow()` abandons it. Editing does NOT clear the stall: the edit's
	 * own write is captured behind the wedged one in the topic's store chain
	 * and is never dispatched, so a deployment that can wedge a write needs a
	 * periodic `persistNow()`, such as one every minute, not traffic. The flush
	 * result is where a caller learns that, which is why a shutdown path should
	 * act on `dirty` rather than flush and exit.
	 *
	 * A write another flush with a longer budget is still waiting on is NOT
	 * abandoned: this flush reports the topic as timed out and leaves the write
	 * running for the flush that still needs it, with the longer flush's
	 * `deadline` (see `CrdtStoreInfo.deadline` for the one seam in that).
	 */
	timedOut: string[];
	/**
	 * Every flushed topic still holding bytes this authority has not confirmed
	 * durable: the failed, declined and timed-out ones, anything edited while
	 * the flush ran, and - with no `persist.store` hook - anything holding
	 * edits at all.
	 */
	dirty: string[];
}

export interface CrdtAuthorityOptions {
	/** Durable backing hooks. Omit for a purely in-memory document set. */
	persist?: CrdtPersist;
	/** Persist this long after the last edit (0..2147483647 ms). Default 2000. */
	debounceWait?: number;
	/** Force a persist at least this often during sustained editing (0..2147483647 ms). Default 10000. */
	debounceMaxWait?: number;
	/** Compact (full-state store) every N updates. Default 200. */
	snapshotEvery?: number;
	/**
	 * How long an explicit `persistNow()` waits for the host's stores before
	 * reporting them as timed out and aborting their signals (ms). Default
	 * 10000. Finite delays must not exceed 2147483647. `Infinity` waits indefinitely, which is what a flush on the
	 * shutdown path must never do unless the caller bounds it itself.
	 */
	flushTimeout?: number;
	/** Run a final store when the last reference releases. Default true. */
	persistOnEmpty?: boolean;
	/** CRDT garbage collection on the server replicas. Default true. */
	gc?: boolean;
	/**
	 * Maximum byte size of a single client update (`source: 'client'`).
	 * Positive safe integer. Oversized updates are refused as `UPDATE_TOO_LARGE`
	 * before decoding or copying. Defaults to `Math.min(262144, maxDocumentBytes)`.
	 */
	maxUpdateBytes?: number;
	/**
	 * Maximum retained + pending byte size per topic (`encodeStateAsUpdate`
	 * length plus retained `pendingStructs` and `pendingDs` bytes). Enforced
	 * atomically on client updates, cluster sync/relay updates, persistence
	 * loads, and diff outputs without partially mutating the live replica. A
	 * client update that would take a document within a few hundred bytes of it
	 * can be refused as well. What an update deletes is taken off first.
	 * Safe integer >= 2 (the canonical empty document length). Default 1048576 (1 MiB).
	 */
	maxDocumentBytes?: number;
	/**
	 * Maximum byte size of a single cluster-relayed update or snapshot
	 * (`source: 'cluster'`). Positive safe integer. Defaults to
	 * `maxDocumentBytes + maxUpdateBytes`. An instance with a lower one can
	 * refuse what another has accepted, and the two documents differ from then on.
	 */
	maxClusterUpdateBytes?: number;
	/**
	 * Maximum distinct root types (`doc.share` keys, including pending updates)
	 * allowed per document. Yjs in a browser walks all of them for every item
	 * without neighbours, such as a map key. An update past it is refused with
	 * `ROOT_TYPES_LIMIT_EXCEEDED`, and so is a stored document. Positive safe
	 * integer, or `Infinity` to opt out. Default 1024.
	 */
	maxRootTypes?: number;
	/**
	 * Maximum subdocuments in a document. Yjs keeps about 3 KB in memory for
	 * each. A client update that would add more is refused with
	 * `UPDATE_TOO_COMPLEX`. Positive safe integer, or `Infinity` for no limit.
	 * Default 1024. Does not apply to `source: 'cluster'` or `persist.load`.
	 */
	maxSubdocuments?: number;
	/**
	 * Yjs compares an item with the concurrent inserts at its place. A client
	 * update gets 64 times this many comparisons. Past that, its items get the
	 * neighbours at their place as anchors.
	 * No client update is refused for it. Positive safe integer, or `Infinity`
	 * for no limit. Default 256. An update with `source: 'cluster'` and a stored
	 * document keep their anchors. A document that takes Yjs long to build as
	 * one update is built in pieces, in an order that follows how it was made.
	 * One that would take more than 4,194,304 comparisons in that order and
	 * as one update is refused with `UPDATE_TOO_COMPLEX`: by `persist.load`,
	 * and from another instance when the replica holds nothing. That limit is
	 * 256 times what a client update gets by default. A larger value here
	 * raises it in proportion, a smaller one does not lower it.
	 */
	maxSamePositionInserts?: number;
	/**
	 * Maximum Yjs structs in a single client update. One past it is refused
	 * with `UPDATE_TOO_COMPLEX`. Positive safe integer. Default `Infinity`:
	 * `maxUpdateBytes` bounds an update already, and a large paste or undo has
	 * thousands of them. Does not apply to `source: 'cluster'` or
	 * `persist.load`.
	 */
	maxUpdateStructs?: number;
	/**
	 * How many array values a browser may copy for a single client update. Yjs
	 * copies long runs of plain array values at every place where an update
	 * changes them. An update past it is refused with `UPDATE_TOO_COMPLEX`.
	 * Positive safe integer, or `Infinity` for no limit. Default 268435456,
	 * which takes a browser about a second. Does not apply to `source: 'cluster'` or `persist.load`.
	 */
	maxUpdateCopies?: number;
	/**
	 * Observe persist I/O failures (the schedule retries; this is the operator
	 * signal). A store aborted by a flush deadline surfaces here too, as
	 * whatever the host's client throws on abort - the host really did run out
	 * of budget. A call cancelled by `drop()` or `destroy()` does NOT: erasing
	 * a topic and tearing the authority down are intentional stops, and a
	 * handler that pages or increments an error counter must not fire on every
	 * clean shutdown that had writes in flight.
	 */
	onError?: (err: unknown, info: { topic: string; op: 'load' | 'store' }) => void;
}

/** Origin class for an inbound CRDT update. */
export type CrdtUpdateSource = 'client' | 'cluster';

/** Per-call admission options for `applyUpdate` / `admitUpdate`. */
export interface CrdtApplyOptions {
	/**
	 * `'client'` (default) enforces `maxUpdateBytes` and `maxDocumentBytes`.
	 * `'cluster'` enforces `maxClusterUpdateBytes` (default
	 * `maxDocumentBytes + maxUpdateBytes`) and `maxDocumentBytes`.
	 */
	source?: CrdtUpdateSource;
}

/** Machine-readable refusal codes produced by CRDT admission and load checks. */
export type CrdtRefusalCode =
	| 'UPDATE_TOO_LARGE'
	| 'DOCUMENT_TOO_LARGE'
	| 'ROOT_TYPES_LIMIT_EXCEEDED'
	| 'UPDATE_TOO_COMPLEX'
	| 'MALFORMED_UPDATE'
	| 'UNLOADED'
	| 'DESTROYED';

/** Discriminated result returned by `CrdtAuthority.admitUpdate`. */
export type CrdtApplyResult =
	| {
		ok: true;
		applied: true;
		bytes: Uint8Array;
		code: null;
		documentBytes: number;
	}
	| {
		ok: true;
		applied: false;
		bytes: null;
		code: 'DUPLICATE';
		documentBytes: number;
	}
	| {
		ok: false;
		applied: false;
		bytes: null;
		code: CrdtRefusalCode;
		limit?: number;
		actual?: number;
		documentBytes?: number;
	};

/**
 * Typed error raised when `persist.load` returns malformed bytes, a document
 * exceeding `maxDocumentBytes` or `maxRootTypes`, or one that Yjs would compare
 * too many items to build (`UPDATE_TOO_COMPLEX`).
 */
export class CrdtAuthorityError extends Error {
	constructor(
		code: 'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX' | 'MALFORMED_UPDATE',
		message: string,
		details?: { limit?: number; actual?: number }
	);
	readonly code: 'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX' | 'MALFORMED_UPDATE';
	readonly limit?: number;
	readonly actual?: number;
}

/** Detect document budget and typed admission support through a namespace import. */
export const features: Readonly<{
	documentBudget: true;
	rootTypesLimit: true;
	samePositionInsertLimit: true;
}>;

/**
 * The server-side document authority: per-topic authoritative replicas,
 * reference-counted lifecycle, hydrate-stampede-safe loading, and the
 * persistence schedule. The wire stays the CRDT codec's concern; this is
 * where the document bytes are produced and merged server-side.
 */
export interface CrdtAuthority {
	/**
	 * Load (once - concurrent cold joins coalesce on one `persist.load`) and
	 * reference the topic's replica. Pair every successful acquire with one
	 * `release`. Rejects when the load failed (including `CrdtAuthorityError`
	 * with `DOCUMENT_TOO_LARGE`, `ROOT_TYPES_LIMIT_EXCEEDED`, `UPDATE_TOO_COMPLEX` or
	 * `MALFORMED_UPDATE`); the next acquire retries.
	 */
	acquire(topic: string): Promise<void>;
	/**
	 * Drop one reference. The last release runs the final on-empty store and
	 * unloads the replica once the store settled; a re-acquire meanwhile keeps
	 * the replica live (flap-safe). While the store fails the replica stays.
	 * Replicas that are still not stored a minute after their last release take
	 * a 128th of the heap limit (encoded) at most, all authorities of a thread
	 * together, or twice the largest one if that is more. Past that the largest are
	 * dropped with their unsaved edits and reported through `onError`, or in the
	 * log without it. One that is being written goes when that write has
	 * failed or was given up.
	 * A `store` call that never answers keeps its replica.
	 */
	release(topic: string): void;
	/**
	 * Admit one inbound update with a typed result distinguishing applied edits,
	 * idempotent duplicates (`DUPLICATE`), oversized updates (`UPDATE_TOO_LARGE`),
	 * document budget refusals (`DOCUMENT_TOO_LARGE`), client updates past
	 * `maxSubdocuments`, `maxUpdateStructs` or `maxUpdateCopies`, with
	 * containers nested more than 512 levels deep, or with structs that wait for
	 * others once 1,024 do, updates that delete more than 512 levels of
	 * containers at once (`UPDATE_TOO_COMPLEX`), payloads that are
	 * malformed or hold nothing that fits the replica (`MALFORMED_UPDATE`),
	 * and unloaded/destroyed topics. A refused update changes nothing.
	 * `documentBytes` in a result is what the document holds at most;
	 * `documentBytes()` reads the exact number.
	 * Fan out `bytes` from an applied result, not the input: an item whose
	 * anchors are out of order, as `Y.UndoManager` can emit, gets new ones
	 * before it is applied, and a struct that can never integrate is dropped.
	 * Send them to the sender too when they differ from the input.
	 */
	admitUpdate(topic: string, bytes: Uint8Array | number[], options?: CrdtApplyOptions): CrdtApplyResult;
	/**
	 * Merge one inbound update into the replica and return the normalized
	 * bytes for fan-out, or null when the topic is unloaded, the bytes are
	 * malformed or refused by a configured byte ceiling, or the replica already
	 * holds the update. An unchanged or refused merge schedules no store and
	 * never mutates the live replica.
	 */
	applyUpdate(topic: string, bytes: Uint8Array | number[], options?: CrdtApplyOptions): Uint8Array | null;
	/**
	 * The missing-structs diff against a joiner's state vector (full state for
	 * a missing/empty/oversized/malformed vector, or when a differential diff
	 * expands past the canonical full state or `maxDocumentBytes`), or null when
	 * the topic is unloaded. When more than 4,096 structs wait for others, a
	 * joiner gets the document without them. Leave the vector out to store it.
	 * No bytes (length 0) when the vector comes from a channel that has every
	 * edit and every deletion.
	 */
	diff(topic: string, stateVector?: Uint8Array | number[] | null): Uint8Array | null;
	/**
	 * The answer to a sync request. `diff` is what `diff()` returns, or the
	 * whole document in the Yjs v2 update format when the client reads that
	 * (`readsV2`, from `connectionAcceptsCrdtV2(ws)`), its state vector is
	 * `[0]`, v2 is shorter and no value in the document would change in it.
	 * Spread the result into the answer: the client needs `format` to read
	 * `diff`.
	 *
	 * `pieces` is there for a whole document (state vector `[0]` or none) that
	 * Yjs takes long to build from one update. A channel of `createCrdtChannel`
	 * and `applySyncAnswer` then build it in pieces, which takes less long. A
	 * client that does not know the field applies `diff` as it is and ends with
	 * the same document.
	 */
	answerSync(
		topic: string,
		stateVector: Uint8Array | number[] | null | undefined,
		readsV2: boolean
	): { format: 1 | 2; diff: Uint8Array | null; pieces?: Uint8Array };
	/**
	 * Current retained + pending byte size of a loaded topic (`encodeStateAsUpdate`
	 * length plus retained `pendingStructs` and `pendingDs` bytes), or null when
	 * the topic is unloaded.
	 */
	documentBytes(topic: string): number | null;
	/** The replica's own state vector (what the client uploads against), or null when unloaded. */
	stateVector(topic: string): Uint8Array | null;
	/**
	 * Force persistence of one topic (or every topic) now, bounded by
	 * `timeout` / the authority's `flushTimeout`. Waits for the edits made before
	 * the call; later ones are in `dirty` as long as they are not stored.
	 * Resolves - never rejects - to what happened per topic, so a caller cannot
	 * mistake a flush in which every store rejected for a durable one; a store
	 * still running when the budget expires is reported in `timedOut` rather
	 * than hanging the flush, and has its signal aborted unless another flush is
	 * still waiting on it.
	 *
	 * The first argument is a topic name or an options bag, and nothing else:
	 * `persistNow(['a', 'b'])` throws rather than being read as an every-topic
	 * flush, so a caller who confuses the topic argument with the topic ARRAYS
	 * in the result cannot get a wider flush than it asked for reported as a
	 * success.
	 */
	persistNow(topic?: string, options?: CrdtFlushOptions): Promise<CrdtFlushResult>;
	persistNow(options: CrdtFlushOptions): Promise<CrdtFlushResult>;
	/** Whether the topic currently holds a loaded replica. */
	has(topic: string): boolean;
	/**
	 * Erase one topic's replica regardless of live references: cancel its
	 * persistence schedule and destroy the doc WITHOUT running any store (an
	 * erasure must never write back the state it is erasing). Returns `true`
	 * when a replica was dropped. Live holders observe the topic as unloaded
	 * from the next call on; a subsequent `acquire` cold-loads from
	 * persistence - deleting the persisted copy is the `persist`-store
	 * owner's half of a whole-document erasure.
	 */
	drop(topic: string): boolean;
	/** Live references on the topic (0 when absent). */
	refs(topic: string): number;
	/** Number of loaded topics. */
	size(): number;
	/**
	 * Hard-stop: cancel schedules, abort in-flight host I/O, destroy replicas.
	 * Call `persistNow()` first for a graceful path, and check its result -
	 * destroying after a flush that reported `dirty` topics discards them.
	 */
	destroy(): void;
}

/** Create the document authority for one CRDT declaration. */
export function createCrdtAuthority(options?: CrdtAuthorityOptions): CrdtAuthority;
