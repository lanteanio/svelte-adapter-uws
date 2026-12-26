/**
 * The receiving end of `authority.answerSync()`, for an application with a
 * transport and a document of its own. A channel of `createCrdtChannel` does
 * this itself. Works in a browser and on a server.
 *
 * @module svelte-adapter-uws/plugins/crdt/sync
 */

import type { Doc } from 'yjs';

/**
 * What `authority.answerSync()` returns. The bytes may also be the arrays of
 * numbers that JSON makes of them. Other fields of a sync reply do no harm.
 */
export interface CrdtSyncAnswer {
	/** Nothing is applied when it is null or left out: the server does not hold the document. */
	diff?: Uint8Array | number[] | null;
	/** The Yjs update format of `diff`. Left out it is 1. */
	format?: 1 | 2;
	/** Only for a document that Yjs takes long to build from one update. */
	pieces?: Uint8Array | number[] | null;
}

/**
 * Bring a sync answer into a document, the way `Y.applyUpdate` does with an
 * update: in one transaction, with `origin` as its origin. An answer with
 * `pieces` is built from several updates, which takes Yjs a fraction of the
 * time and gives the same document.
 *
 * Throws when the bytes are malformed, as `Y.applyUpdate` does, and when `doc`
 * comes from another copy of yjs than the one the adapter uses.
 */
export function applySyncAnswer(doc: Doc, answer: CrdtSyncAnswer, origin?: unknown): void;
