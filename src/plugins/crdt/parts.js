/**
 * Parts of an upload that is too large for one update. No Node imports: the
 * client channel uses this.
 *
 * @module svelte-adapter-uws/plugins/crdt/parts
 */

import * as Y from 'yjs';
import { inOrder, writeUpdate } from './order.js';

/** Yjs goes through all of the updates it merges for each struct it writes. */
const MERGED_AT_ONCE = 64;

/** The bytes of the counts in front of the structs and the deletes, and of each count in them, at most. */
const COUNT_BYTES = 5;

/** @typedef {Map<number, Array<{ clock: number, len: number }>>} Deletes by client, in the order of their clocks */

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

/** @param {number} n @returns {number} the bytes it takes in an update */
function bytesOf(n) {
	let bytes = 1;
	for (; n >= 128; n /= 128) bytes++;
	return bytes;
}

/** @param {Y.Item | Y.GC} struct */
function sizeOf(struct) {
	const encoder = new Y.UpdateEncoderV1();
	struct.write(encoder, 0);
	return encoder.toUint8Array().length;
}

/**
 * Cut a long text or a row of values in two, the first of which has at most
 * `room` bytes.
 * @param {Y.Item | Y.GC} struct
 * @param {number} room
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
		const content = struct.content.copy(), rest = content.splice(n);
		const first = item(0, origin, content);
		size = sizeOf(first);
		if (size <= room) return [first, item(n, Y.createID(client, clock + n - 1), rest)];
	}
}

/**
 * Cut an update into several that go in one after the other: first the deletes
 * of what is there already, then the structs, in an order in which none waits
 * for a later one. Only a struct that is too large for a part is cut itself,
 * between two characters or two values.
 * @param {Uint8Array} update a v1 update that waits for nothing
 * @param {number} limit the bytes of a part
 * @param {Deletes} [known] deletes to leave out
 * @returns {Uint8Array[] | null} null when it cannot be cut into parts of this size
 */
export function cut(update, limit, known = new Map()) {
	const { structs, ds } = Y.decodeUpdate(update);
	/** @type {Map<number, Array<Y.Item | Y.GC>>} */
	const byClient = new Map();
	for (const struct of structs) {
		if (struct instanceof Y.Skip) continue;
		const row = byClient.get(struct.id.client);
		const last = row?.[row.length - 1];
		if (row === undefined) byClient.set(struct.id.client, [struct]);
		// What stands behind a gap waits for something that is not here.
		else if (last !== undefined && last.id.clock + last.length === struct.id.clock) row.push(struct);
	}
	const order = inOrder(byClient);
	if (order === null) return null;

	const parts = [];
	/** @type {Array<Y.Item | Y.GC>} */
	let part = [];
	/** @type {Deletes} */
	let deletes = new Map();
	let size = 2 * COUNT_BYTES;
	const clients = new Set();
	const close = () => {
		if (part.length > 0 || deletes.size > 0) parts.push(writeUpdate(part, deletes));
		part = [];
		deletes = new Map();
		size = 2 * COUNT_BYTES;
		clients.clear();
	};
	/** @returns {boolean} whether a range fits into a part */
	const addDelete = (/** @type {number} */ client, /** @type {number} */ clock, /** @type {number} */ len) => {
		const more = () => bytesOf(clock) + bytesOf(len) + (deletes.has(client) ? 0 : COUNT_BYTES + bytesOf(client));
		if (size + more() > limit) close();
		size += more();
		if (!deletes.has(client)) deletes.set(client, []);
		/** @type {Array<{ clock: number, len: number }>} */ (deletes.get(client)).push({ clock, len });
		return size <= limit;
	};
	const missing = without(ds.clients, known);
	/** Deletes of what the update itself brings. @type {Array<[number, number, number]>} */
	const own = [];
	for (const [client, ranges] of missing) {
		const row = byClient.get(client);
		const start = row?.[0].id.clock ?? Infinity, last = row?.[row.length - 1];
		const end = last === undefined ? Infinity : last.id.clock + last.length;
		for (const { clock, len } of ranges) {
			const middle = Math.max(clock, Math.min(clock + len, start));
			if (middle > clock && !addDelete(client, clock, middle - clock)) return null;
			if (Math.min(clock + len, end) > middle) own.push([client, middle, Math.min(clock + len, end) - middle]);
		}
	}
	for (const each of order) {
		/** @type {Y.Item | Y.GC | null} */
		let struct = each;
		while (struct !== null) {
			const { client, clock } = struct.id;
			const first = COUNT_BYTES + bytesOf(client) + bytesOf(clock), header = clients.has(client) ? 0 : first;
			let bytes = sizeOf(struct), rest = null;
			if (size + header + bytes > limit) {
				// What fits into a part of its own stays whole.
				const halves = 2 * COUNT_BYTES + first + bytes <= limit ? null : halve(struct, limit - size - header);
				if (halves === null) {
					if (size === 2 * COUNT_BYTES) return null;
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
	for (const [client, clock, len] of own) if (!addDelete(client, clock, len)) return null;
	close();
	return parts;
}
