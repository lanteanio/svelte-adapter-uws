/**
 * The order in which a whole CRDT document is cheap to build, for the server
 * that loads it and for the client that gets it, and for a client that sends a
 * large upload in parts. No Node imports: the client channel uses this too.
 *
 * @module svelte-adapter-uws/plugins/crdt/order
 */

import * as Y from 'yjs';

/**
 * How many bytes of the limit of a document no client fills. They are left to
 * what other instances took at the same moment: refused here, it would leave
 * the two with different documents.
 * @param {number} maxDocumentBytes
 */
export function relayRoom(maxDocumentBytes) {
	return Math.min(512, Math.floor(maxDocumentBytes / 256));
}

/** Structs of several clients that go into one piece of such a build. Yjs takes its own order for them. */
const ORDERED_PIECE_STRUCTS = 64;

/**
 * A whole document as updates to apply one after the other, or null if this one
 * cannot be cut that way.
 *
 * Yjs ends with the same document whatever order its structs arrive in, but
 * what it compares on the way depends on that order. As one update it builds
 * client by client, highest id first, and an item can then find everything
 * between its anchors that was put there after it was made. Editors paid
 * nothing like that, because each item arrived before most of what stands
 * beside it now.
 *
 * The pieces follow an order that can be read from the structs alone. Each
 * struct gets a depth, which is how many left anchors lie above it, or the
 * depth of anything it needs if that is deeper, and a chain, which is one more
 * than the longest chain of structs it needs: its anchors, its parent and the
 * struct before it of its client. Sorted by depth, then by chain, no struct
 * comes before one it needs, the items that share a left anchor come before
 * what stands behind any of them, and those in the order they were made. A run
 * of one client in that order is one piece, and so are up to
 * `ORDERED_PIECE_STRUCTS` structs of several clients.
 *
 * It is a rule of thumb: a document can be made so that this order is the
 * costly one. Whoever builds by it still counts, and a client only cuts what
 * its server counted (`pieces` in `authority.answerSync`).
 *
 * With `vector` only the structs that begin before it are cut. The others
 * arrived after the server had counted, and go into the last piece as they
 * are, with the deletes of the update.
 * @param {Uint8Array} bytes a v1 update that holds a whole document and waits for nothing
 * @param {Uint8Array | null} [vector] the state vector up to which to cut
 * @returns {Uint8Array[] | null}
 */
export function orderedPieces(bytes, vector = null) {
	let decoded;
	let before = null;
	try {
		decoded = Y.decodeUpdate(bytes);
		if (vector !== null) before = Y.decodeStateVector(vector);
	} catch {
		return null;
	}
	/** @type {Map<number, Array<Y.Item | Y.GC>>} */
	const byClient = new Map();
	/** What begins at or behind the vector. @type {Array<Y.Item | Y.GC>} */
	const later = [];
	for (const st of decoded.structs) {
		// A gap means that something waits, and a subdocument is made when it is read.
		if (st instanceof Y.Skip || (st instanceof Y.Item && st.content instanceof Y.ContentDoc)) return null;
		if (before !== null && st.id.clock >= (before.get(st.id.client) ?? 0)) {
			later.push(st);
			continue;
		}
		const list = byClient.get(st.id.client);
		if (list === undefined) byClient.set(st.id.client, [st]);
		else list.push(st);
	}
	const order = inOrder(byClient);
	if (order === null) return null;
	const pieces = [];
	/** @type {Array<Y.Item | Y.GC>} */
	let piece = [];
	let mixed = false;
	const close = () => {
		pieces.push(writeUpdate(piece, new Map()));
		piece = [];
		mixed = false;
	};
	for (const st of order) {
		if (piece.length > 0 && piece[piece.length - 1].id.client !== st.id.client) {
			if (piece.length >= ORDERED_PIECE_STRUCTS) close();
			else mixed = true;
		} else if (mixed && piece.length >= ORDERED_PIECE_STRUCTS) close();
		piece.push(st);
	}
	if (piece.length > 0) close();
	const deletes = decoded.ds.clients;
	if (later.length > 0 || deletes.size > 0) pieces.push(writeUpdate(later, deletes));
	return pieces;
}

/**
 * Structs in the order that `orderedPieces` describes: none comes before one
 * it needs.
 * @param {Map<number, Array<Y.Item | Y.GC>>} byClient the structs of each client, in a row
 * @returns {Array<Y.Item | Y.GC> | null} null when two need each other
 */
export function inOrder(byClient) {
	let n = 0;
	for (const list of byClient.values()) n += list.length;
	/** @type {Map<Y.Item | Y.GC, number>} */
	const indexOf = new Map();
	/** The struct before each one of its client, or -1. */
	const prior = new Int32Array(n);
	for (const list of byClient.values()) for (let i = 0; i < list.length; i++) {
		prior[indexOf.size] = i === 0 ? -1 : indexOf.size - 1;
		indexOf.set(list[i], indexOf.size);
	}
	const all = [...indexOf.keys()];
	/** @param {Y.ID | null} id @returns {number} the struct with that unit, or -1 */
	const find = (id) => {
		const list = id === null ? undefined : byClient.get(id.client);
		if (list === undefined) return -1;
		let lo = 0;
		let hi = list.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const st = list[mid];
			if (id.clock < st.id.clock) hi = mid - 1;
			else if (id.clock >= st.id.clock + st.length) lo = mid + 1;
			else return /** @type {number} */ (indexOf.get(st));
		}
		return -1;
	};
	/** What each struct needs: the one above it first, then its right anchor. */
	const above = new Int32Array(n).fill(-1);
	const right = new Int32Array(n).fill(-1);
	for (let i = 0; i < n; i++) {
		const st = all[i];
		if (!(st instanceof Y.Item)) continue;
		above[i] = st.origin !== null ? find(st.origin) : st.parent instanceof Y.ID ? find(st.parent) : -1;
		right[i] = find(st.rightOrigin);
		// An item that names itself is malformed, and never gets here.
		if (above[i] === i) above[i] = -1;
		if (right[i] === i) right[i] = -1;
	}
	const own = new Int32Array(n);
	const depth = new Int32Array(n);
	const chain = new Int32Array(n);
	/** 1 while a struct waits for what it needs, 2 once it has its numbers. */
	const state = new Uint8Array(n);
	const stack = [];
	for (let start = 0; start < n; start++) {
		if (state[start] === 2) continue;
		stack.push(start);
		while (stack.length > 0) {
			const i = stack[stack.length - 1];
			if (state[i] === 2) {
				stack.pop();
				continue;
			}
			const needs = [prior[i], above[i], right[i]];
			let open = false;
			for (const need of needs) if (need >= 0 && state[need] !== 2) {
				// Two structs that need each other cannot be built by anybody.
				if (state[need] === 1) return null;
				stack.push(need);
				open = true;
			}
			if (open) {
				state[i] = 1;
				continue;
			}
			own[i] = above[i] >= 0 ? own[above[i]] + 1 : 1;
			let deepest = own[i];
			let longest = 1;
			for (const need of needs) if (need >= 0) {
				if (depth[need] > deepest) deepest = depth[need];
				if (chain[need] >= longest) longest = chain[need] + 1;
			}
			depth[i] = deepest;
			chain[i] = longest;
			state[i] = 2;
			stack.pop();
		}
	}
	return Array.from({ length: n }, (_, i) => i).sort((a, b) =>
		depth[a] - depth[b] || chain[a] - chain[b] || all[b].id.client - all[a].id.client || all[a].id.clock - all[b].id.clock)
		.map((i) => all[i]);
}

/**
 * @param {Array<Y.Item | Y.GC>} structs those of each client in their order
 * @param {Map<number, Array<{ clock: number, len: number }>>} deletes by client
 * @returns {Uint8Array} a v1 update
 */
export function writeUpdate(structs, deletes) {
	/** @type {Map<number, Array<Y.Item | Y.GC>>} */
	const byClient = new Map();
	for (const struct of structs) {
		const row = byClient.get(struct.id.client);
		if (row === undefined) byClient.set(struct.id.client, [struct]);
		else row.push(struct);
	}
	const encoder = new Y.UpdateEncoderV1();
	encoder.writeLen(byClient.size);
	for (const [client, row] of [...byClient].sort((a, b) => b[0] - a[0])) {
		encoder.writeLen(row.length);
		encoder.writeClient(client);
		encoder.writeLen(row[0].id.clock);
		for (const struct of row) struct.write(encoder, 0);
	}
	encoder.writeLen(deletes.size);
	for (const [client, ranges] of [...deletes].sort((a, b) => b[0] - a[0])) {
		encoder.writeClient(client);
		encoder.writeLen(ranges.length);
		for (const { clock, len } of ranges) {
			encoder.writeDsClock(clock);
			encoder.writeDsLen(len);
		}
	}
	return encoder.toUint8Array();
}
