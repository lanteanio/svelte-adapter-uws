/**
 * Parts of an upload that is too large for one update. No Node imports: the
 * client channel uses this.
 *
 * @module svelte-adapter-uws/plugins/crdt/parts
 */

import * as Y from 'yjs';
import { inOrder, writeUpdate } from './order.js';

/** @typedef {Map<number, Array<{ clock: number, len: number }>>} Deletes by client, in the order of their clocks */
/** @typedef {Y.Item | Y.GC} Struct */

/** Yjs goes through all of the updates it merges for each struct it writes. */
const MERGED_AT_ONCE = 64;

/** What an update takes at most for its counts, for each client with structs or with deletes, and for a range of deletes. */
const START_BYTES = 10;
const CLIENT_BYTES = 21;
const RANGE_BYTES = 16;

/**
 * Merge neighbours, as long as they stay within `limit` bytes together.
 * @param {Uint8Array[]} updates
 * @param {number} limit
 */
export function pack(updates, limit) {
	const packed = [];
	for (let from = 0, to = 1; from < updates.length; from = to++) {
		let size = updates[from].length;
		while (to < updates.length && to - from < MERGED_AT_ONCE && size + updates[to].length <= limit) size += updates[to++].length;
		packed.push(Y.mergeUpdates(updates.slice(from, to)));
	}
	return packed;
}

/**
 * The deletes that are not among those of `known`.
 * @param {Deletes} deletes
 * @param {Deletes} known
 * @returns {Deletes}
 */
function without(deletes, known) {
	const left = new Map();
	for (const [client, ranges] of deletes) {
		const held = known.get(client) ?? [];
		let at = 0;
		const missing = ranges.filter(({ clock, len }) => {
			while (at < held.length && held[at].clock + held[at].len < clock + len) at++;
			return !(held[at]?.clock <= clock);
		});
		if (missing.length > 0) left.set(client, missing);
	}
	return left;
}

/**
 * Whether a server lacks something of an update.
 * @param {Uint8Array} update
 * @param {Map<number, number>} clocks the server's state
 * @param {() => Deletes} known the server's deletes
 */
export function lacks(update, clocks, known) {
	const { structs, ds } = Y.decodeUpdate(update);
	return structs.some(({ id, length }) => id.clock + length > (clocks.get(id.client) ?? 0)) ||
		(ds.clients.size > 0 && without(ds.clients, known()).size > 0);
}

/** @param {Struct} struct */
export function sizeOf(struct) {
	const encoder = new Y.UpdateEncoderV1();
	struct.write(encoder, 0);
	return encoder.toUint8Array().length;
}

/** The bytes that a document loses when an item is deleted: its content, its place stays. @param {Y.Item} item */
export function contentBytes({ content }) {
	const { str } = /** @type {any} */ (content);
	if (str === undefined) {
		const encoder = new Y.UpdateEncoderV1();
		content.write(encoder, 0);
		return encoder.toUint8Array().length;
	}
	// One key press deletes one character: no encoder for that.
	let bytes = 0;
	for (let i = 0; i < str.length; i++) {
		const unit = str.charCodeAt(i);
		bytes += unit < 0x80 ? 1 : unit < 0x800 || (unit >= 0xd800 && unit < 0xe000) ? 2 : 3;
	}
	return bytes;
}

/** @param {Struct[]} row the structs of one client, without a gap */
const endOf = (row) => row[row.length - 1].id.clock + row[row.length - 1].length;

/**
 * What a document has beyond a server's state, without what waits in it for an
 * edit that it lacks.
 * @param {Y.Doc} doc
 * @param {Uint8Array} vector
 */
export function settled(doc, vector) {
	const { store } = doc, { pendingStructs, pendingDs } = store;
	store.pendingStructs = store.pendingDs = null;
	try {
		return Y.encodeStateAsUpdate(doc, vector);
	} finally {
		store.pendingStructs = pendingStructs;
		store.pendingDs = pendingDs;
	}
}

/**
 * What waits in a document for an edit that it lacks, in updates of at most
 * `limit` bytes. A value that is too large by itself is left out.
 * @param {Y.Doc} doc
 * @param {number} limit
 */
export function waiting({ store: { pendingStructs, pendingDs } }, limit) {
	/** @type {Struct[][]} */
	const rows = [];
	for (const struct of pendingStructs ? Y.decodeUpdateV2(pendingStructs.update).structs : []) {
		if (struct instanceof Y.Skip) continue;
		const row = rows.at(-1);
		if (row?.[0].id.client === struct.id.client && endOf(row) === struct.id.clock) row.push(struct);
		else rows.push([struct]);
	}
	const updates = rows.map((row) => writeUpdate(row, new Map()));
	if (pendingDs) updates.push(Y.convertUpdateFormatV2ToV1(pendingDs));
	return pack(updates.flatMap((update) => cut(update, limit) ?? []), limit);
}

/**
 * Cut a long text or a row of values in two.
 * @param {Struct} struct
 * @param {number} room the bytes that the first of them may take
 * @returns {[Y.Item, Y.Item] | null} null when it cannot be cut, or not one unit of it fits
 */
function halve(struct, room) {
	if (!(struct instanceof Y.Item)) return null;
	const { id: { client, clock }, origin, rightOrigin, parent, parentSub } = struct;
	const item = (/** @type {number} */ at, /** @type {Y.ID | null} */ left, /** @type {any} */ content) =>
		new Y.Item(Y.createID(client, clock + at), null, left, null, rightOrigin, parent, parentSub, content);
	for (let n = struct.length, size = sizeOf(struct); ;) {
		n = Math.min(n - 1, Math.floor(n * room / size));
		// Yjs would replace a character of two units that is cut in the middle.
		const unit = /** @type {any} */ (struct.content).str?.charCodeAt(n - 1);
		if (unit >= 0xd800 && unit < 0xdc00) n--;
		if (!(n > 0)) return null;
		const content = struct.content.copy(), rest = content.splice(n), first = item(0, origin, content);
		size = sizeOf(first);
		if (size <= room) return [first, item(n, Y.createID(client, clock + n - 1), rest)];
	}
}

/**
 * Cut an update into several that go in one after the other: the structs in
 * the order of `inOrder`, then the deletes, so that nothing is gone before what
 * replaces it is there. Only a struct that is too large for a part is cut
 * itself, between two characters or two values.
 * @param {Uint8Array} update a v1 update
 * @param {number} limit the bytes of a part
 * @param {Deletes} [known] deletes to leave out
 * @returns {Uint8Array[] | null} null when it cannot be cut into parts of this size
 */
export function cut(update, limit, known = new Map()) {
	const { structs, ds } = Y.decodeUpdate(update);
	/** @type {Map<number, Struct[]>} */
	const byClient = new Map();
	for (const struct of structs) {
		const row = byClient.get(struct.id.client);
		// What stands behind a gap waits for something that is not here.
		if (struct instanceof Y.Skip || (row !== undefined && endOf(row) !== struct.id.clock)) continue;
		if (row === undefined) byClient.set(struct.id.client, [struct]);
		else row.push(struct);
	}
	const order = inOrder(byClient);
	if (order === null) return null;

	const parts = [];
	/** @type {Struct[]} */
	let part = [];
	/** @type {Deletes} */
	let deletes = new Map();
	/** Clients that have structs in the part. */
	let clients = new Set();
	let size = START_BYTES;
	const close = () => {
		if (size > START_BYTES) parts.push(writeUpdate(part, deletes));
		part = [];
		deletes = new Map();
		clients = new Set();
		size = START_BYTES;
	};
	const addDelete = (/** @type {number} */ client, /** @type {number} */ clock, /** @type {number} */ len) => {
		if (len <= 0) return;
		if (size + RANGE_BYTES + CLIENT_BYTES > limit) close();
		const ranges = deletes.get(client);
		if (ranges === undefined) deletes.set(client, [{ clock, len }]);
		else ranges.push({ clock, len });
		size += RANGE_BYTES + (ranges === undefined ? CLIENT_BYTES : 0);
	};
	for (const each of order) {
		/** @type {Struct | null} */
		let struct = each;
		while (struct !== null) {
			const { client } = struct.id, header = clients.has(client) ? 0 : CLIENT_BYTES;
			let bytes = sizeOf(struct), rest = null;
			if (size + header + bytes > limit) {
				// What fits into a part of its own stays whole.
				const halves = START_BYTES + CLIENT_BYTES + bytes <= limit ? null : halve(struct, limit - size - header);
				if (halves === null) {
					if (size === START_BYTES) return null;
					close();
					continue;
				}
				[struct, rest] = halves;
				bytes = sizeOf(struct);
			}
			size += header + bytes;
			clients.add(client);
			part.push(struct);
			struct = rest;
		}
	}
	for (const [client, ranges] of without(ds.clients, known)) {
		const row = byClient.get(client);
		const after = row ? endOf(row) : Infinity;
		for (const { clock, len } of ranges) addDelete(client, clock, Math.min(clock + len, after) - clock);
	}
	close();
	return parts;
}
