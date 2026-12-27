import type { CrdtAccess } from './replica.js';

/** The injected transport for one CRDT document channel. */
export interface CrdtChannelTransport {
	/**
	 * Reliable no-reply upstream send for one opaque update (bytes as a JSON
	 * `number[]`). Must not silently drop while the connection is open; while
	 * disconnected the channel does not call it (the next sync's state-vector
	 * exchange uploads everything the server lacks). With limits in the sync
	 * reply it gets an update past them only when that cannot go up in parts,
	 * once for a connection, so that the transport can refuse it.
	 */
	sendUpdate: (bytes: number[]) => void;
	/**
	 * The awaited sync exchange: sends this replica's state vector and this
	 * mount's identity, resolves with the server's reply - the resolved wire
	 * topic (bare name, without the `__crdt:` prefix), the access record, the
	 * missing-structs diff, and the server's own state vector. The mount id
	 * lets the server count mounts (not syncs) when several channels on one
	 * connection resolve to the same document. A state vector of `[0]`
	 * requests the full document, including after a write downgrade. The reply
	 * tells what the updates that were sent before it have changed.
	 */
	sync: (stateVector: number[], mountId: number) => Promise<{
		topic?: string;
		access?: Partial<CrdtAccess> | null;
		/**
		 * What this replica lacks. Without it the channel sees from `sv` which
		 * inserts the server is missing, but not which deletes.
		 */
		diff?: number[] | Uint8Array | null;
		/** The Yjs update format of `diff`, both from `authority.answerSync`. Left out it is 1. */
		format?: 1 | 2;
		/**
		 * From `authority.answerSync`, for a document that Yjs takes long to
		 * build from one update: the state vector up to which the channel cuts
		 * a v1 `diff` into several updates before it applies them. Left out or
		 * null, `diff` goes in as it is.
		 */
		pieces?: number[] | Uint8Array | null;
		sv?: number[] | Uint8Array | null;
		/**
		 * The most bytes the server takes in one update. A larger upload goes up
		 * in parts of whole transactions, one after the other. One transaction
		 * that is larger is cut. Left out, all goes up as one update.
		 */
		maxUpdateBytes?: number;
		/** The most bytes the server takes in one WebSocket message, which bounds a part as well. */
		maxFrameBytes?: number;
		/** The most bytes the server keeps for the document. A transaction it has no room for is not cut. */
		maxDocumentBytes?: number;
	} | null | undefined>;
	/** Optional: tell the server this mount is gone (reference release before socket close). */
	close?: (mountId: number) => void;
	/**
	 * Optional: opaque binary ingress destination for `crdt.update:1`. When
	 * provided, the channel binds an upstream `0x03` ingress id and sends raw
	 * update bytes directly (falling back to `sendUpdate` while unbound or
	 * rejected by `canSendBinaryUpdate`).
	 */
	ingress?: Record<string, unknown>;
	/**
	 * Optional: predicate checked before sending an update over binary ingress.
	 * Returning `false` routes that update through `sendUpdate` instead.
	 */
	canSendBinaryUpdate?: (byteLength: number) => boolean;
}

/** A keyed container facet over the local replica. */
export interface CrdtMapFacet<V = unknown> {
	get(key: string): V | undefined;
	has(key: string): boolean;
	readonly size: number;
	keys(): IterableIterator<string>;
	values(): IterableIterator<V>;
	entries(): IterableIterator<[string, V]>;
	toJSON(): Record<string, V>;
	/** Applies locally now, merges everywhere. Throws on a read-only mount. */
	set(key: string, value: V): void;
	delete(key: string): void;
	clear(): void;
	/** Observe changes; the callback receives the Set of changed keys. Returns unsubscribe. */
	onChange(cb: (changedKeys: Set<string>) => void): () => void;
}

/** One step of an ordered-container change delta. */
export interface CrdtArrayDeltaStep {
	retain?: number;
	insert?: unknown[];
	delete?: number;
}

/** An ordered container facet over the local replica. */
export interface CrdtArrayFacet<V = unknown> {
	at(index: number): V | undefined;
	readonly length: number;
	toArray(): V[];
	toJSON(): V[];
	/** Applies locally now, merges everywhere. Throws on a read-only mount. */
	push(...items: V[]): void;
	insert(index: number, ...items: V[]): void;
	delete(index: number, length?: number): void;
	/** Observe changes; the callback receives the positional delta. Returns unsubscribe. */
	onChange(cb: (delta: CrdtArrayDeltaStep[]) => void): () => void;
}

/** A collaborative text facet over the local replica. */
export interface CrdtTextFacet {
	toString(): string;
	readonly length: number;
	/** Applies locally now, merges everywhere. Throws on a read-only mount. */
	insert(index: number, content: string): void;
	delete(index: number, length?: number): void;
	/**
	 * Encode a `[start, end)` range as a position anchor that survives concurrent
	 * edits (a selection highlight stays on the same characters as others edit around
	 * it). Returns opaque bytes; resolve them with `resolveRange` on any converged
	 * replica. The start binds right and the end binds left, so an insert exactly at
	 * either edge stays outside the range and an insert strictly inside it extends the
	 * range. The two offsets may come in either order, such as the anchor and focus of
	 * a browser selection. Two equal ones are a caret, which stays in front of text that
	 * others insert there. A read - no write access required.
	 */
	anchorRange(start: number, end: number): Uint8Array;
	/**
	 * Resolve anchor bytes from `anchorRange` to current `{ start, end }` offsets
	 * (normalized so `start <= end`), or `null` if the blob is malformed or a position
	 * cannot be resolved against this replica (a different document, or before the first
	 * sync). If the anchored text was deleted the range collapses to a zero-width caret
	 * at the deletion point.
	 */
	resolveRange(bytes: Uint8Array): { start: number; end: number } | null;
	/** Observe changes; read `toString()` for the value. Returns unsubscribe. */
	onChange(cb: () => void): () => void;
}

/**
 * The client-side channel for one CRDT document topic: a local replica every
 * read hits, kept converged with the server through an idempotent two-way
 * state-vector exchange on initial open, reconnect and when recovery is needed.
 * A healthy suspended -> open refocus does not repeat the exchange.
 */
export interface CrdtChannel {
	/** A keyed container facet (default name `'root'`). */
	map<V = unknown>(name?: string): CrdtMapFacet<V>;
	/** An ordered container facet (default name `'root'`). */
	array<V = unknown>(name?: string): CrdtArrayFacet<V>;
	/** A collaborative text facet (default name `'root'`). */
	text(name?: string): CrdtTextFacet;
	/** Batch several mutations into one transaction = one wire update. */
	transact(fn: () => void): void;
	/** Observe channel state transitions (one consumer; the reactive wrapper owns fan-out). */
	onState(cb: (state: { synced: boolean; degraded: boolean; access: CrdtAccess | null }) => void): void;
	/** Re-run now. Initial open, reconnect and recovery-driven refocus also sync. */
	resync(): void;
	/** The current access record, or null before the first sync reply. */
	readonly access: CrdtAccess | null;
	/**
	 * True when the guard granted read but not write. Disable editing.
	 * The next complete server snapshot corrects optimistic edits and
	 * notifies existing facet observers before the channel reports synced.
	 */
	readonly readOnly: boolean;
	/** True after a successful sync on the current connection, with all parts of a large upload sent. */
	readonly synced: boolean;
	/**
	 * True while the last sync attempt failed and recovery is pending, while
	 * later edits go up in parts, and while the server does not take an edit.
	 */
	readonly degraded: boolean;
	/** The resolved wire topic (`__crdt:` + name), or null before the first sync reply. */
	readonly topic: string | null;
	/** Release the server reference (best-effort), unbind, destroy the local replica. */
	destroy(): void;
}

/**
 * Create the channel for one CRDT document topic. Importing this module also
 * registers the CRDT sink codec, so the connection's first `hello` advertises
 * `crdt.protocol:1` and `crdt.protocol:2`.
 */
export function createCrdtChannel(options: {
	transport: CrdtChannelTransport;
	/** CRDT garbage collection on the local replica. Default true. */
	gc?: boolean;
	/**
	 * Cadence (ms) of the healthy-channel background reconcile - the periodic
	 * state-vector exchange that converges a terminally-dropped fan-out frame
	 * (a loss with no causally-later update, which the pending-structs
	 * detector cannot see) without waiting for a reconnect. An in-sync
	 * exchange uploads nothing and gets an empty `diff`. `0` disables it. A
	 * present value must be finite, non-negative and no greater than
	 * 2147483647 ms. Null uses the default of 30000.
	 */
	reconcileIntervalMs?: number;
}): CrdtChannel;
