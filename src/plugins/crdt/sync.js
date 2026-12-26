/**
 * The receiving end of `authority.answerSync()`, for a browser and for a
 * server. No Node imports: the client channel uses this too.
 *
 * @module svelte-adapter-uws/plugins/crdt/sync
 */

import * as Y from 'yjs';
import { toBytes } from './decode.js';
import { orderedPieces } from './order.js';

/**
 * Bring a sync answer into a document, the way `Y.applyUpdate` does with an
 * update: in one transaction, with `origin` as its origin.
 *
 * An answer with `pieces` is one that Yjs takes long to build from one update.
 * Only the server can tell, because it counts what each order costs. The
 * document is the same with and without them.
 * @param {Y.Doc} doc
 * @param {{ diff?: Uint8Array | number[] | null, format?: 1 | 2, pieces?: Uint8Array | number[] | null }} answer
 * @param {any} [origin]
 */
export function applySyncAnswer(doc, answer, origin) {
	// Yjs knows its own classes only. Items of another copy would stay invisible.
	if (!(doc instanceof Y.Doc)) {
		throw new TypeError('crdt: applySyncAnswer needs a Y.Doc of the yjs that svelte-adapter-uws uses; `npm ls yjs` shows whether two versions are installed');
	}
	if (answer.diff === null || answer.diff === undefined) return;
	const diff = toBytes(answer.diff);
	if (diff === null) throw new TypeError('crdt: diff must be a Uint8Array or an array of bytes');
	// The document has everything already.
	if (diff.length === 0) return;
	if (answer.format === 2) {
		Y.applyUpdateV2(doc, diff, origin);
		return;
	}
	const upTo = toBytes(answer.pieces);
	const pieces = upTo === null ? null : orderedPieces(diff, upTo);
	if (pieces === null) Y.applyUpdate(doc, diff, origin);
	else Y.transact(doc, () => { for (const piece of pieces) Y.applyUpdate(doc, piece, origin); }, origin, false);
}
