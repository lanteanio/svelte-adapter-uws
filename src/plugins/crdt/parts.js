/**
 * Cutting an upload that is too large for one update. No Node imports: the
 * client channel uses this.
 *
 * @module svelte-adapter-uws/plugins/crdt/parts
 */

import * as Y from 'yjs';
import { inOrder, writeUpdate } from './order.js';

/** Yjs goes through all of the updates it merges for each struct it writes. */
const MERGED_AT_ONCE = 64;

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
 * The beginning of a long text or row of values.
 * @param {Y.Item | Y.GC} struct
 * @param {number} size its bytes
 * @param {number} room
 * @returns {Y.Item | null} null when not even one unit of it fits
 */
function head(struct, size, room) {
	if (!(struct instanceof Y.Item)) return null;
	for (let n = struct.length; ;) {
		n = Math.min(n - 1, Math.floor(n * room / size));
		// Yjs would replace a character of two units that is cut in the middle.
		const unit = /** @type {any} */ (struct.content).str?.charCodeAt(n - 1);
		if (unit >= 0xd800 && unit < 0xdc00) n--;
		if (!(n > 0)) return null;
		const content = struct.content.copy();
		content.splice(n);
		const item = new Y.Item(struct.id, null, struct.origin, null, struct.rightOrigin, struct.parent, struct.parentSub, content);
		size = sizeOf(item);
		if (size <= room) return item;
	}
}

/**
 * The first part of an update that is too large for a server, as an update of
 * its own: the deletes of what the server has, then as many structs as fit, in
 * an order in which none waits for a later one. Only what does not fit into a
 * part alone is cut, between two characters or two values.
 * @param {Uint8Array} update a v1 update that begins where the server's state ends
 * @param {number} limit in bytes
 * @param {Deletes} known deletes that the server has already
 * @returns {Uint8Array | null} null when not even its first struct fits, or for nothing at all
 */
export function firstPart(update, limit, known) {
	const { structs, ds } = Y.decodeUpdate(update);
	/** @type {Map<number, Array<Y.Item | Y.GC>>} */
	const byClient = new Map();
	for (const struct of structs) {
		const row = byClient.get(struct.id.client);
		const last = row?.[row.length - 1];
		if (struct instanceof Y.Skip) continue;
		// What stands behind a gap waits for something this update does not have.
		if (last === undefined) byClient.set(struct.id.client, [struct]);
		else if (last.id.clock + last.length === struct.id.clock) /** @type {Array<Y.Item | Y.GC>} */ (row).push(struct);
	}
	// The number of clients with structs, and with deletes.
	let size = 10;
	/** @type {Deletes} */
	const deletes = new Map();
	/** @returns {boolean} whether it fits */
	const addDelete = (/** @type {number} */ client, /** @type {number} */ clock, /** @type {number} */ len) => {
		const ranges = deletes.get(client);
		const more = bytesOf(clock) + bytesOf(len) + (ranges === undefined ? bytesOf(client) + 5 : 0);
		if (size + more > limit) return false;
		size += more;
		if (ranges === undefined) deletes.set(client, [{ clock, len }]);
		else ranges.push({ clock, len });
		return true;
	};
	/** @type {Array<Y.Item | Y.GC>} */
	const part = [];
	const finish = () => (part.length > 0 || deletes.size > 0 ? writeUpdate(part, deletes) : null);
	const missing = without(ds.clients, known);
	for (const [client, ranges] of missing) {
		const start = byClient.get(client)?.[0].id.clock ?? Infinity;
		for (const { clock, len } of ranges) {
			if (clock < start && !addDelete(client, clock, Math.min(len, start - clock))) return finish();
		}
	}
	const seen = new Set();
	for (const struct of inOrder(byClient) ?? []) {
		const { client, clock } = struct.id;
		const header = seen.has(client) ? 0 : 5 + bytesOf(client) + bytesOf(clock);
		const bytes = sizeOf(struct);
		if (size + header + bytes > limit) {
			const alone = 10 + 5 + bytesOf(client) + bytesOf(clock) + bytes <= limit;
			const cut = alone ? null : head(struct, bytes, limit - size - header);
			if (cut !== null) part.push(cut);
			break;
		}
		seen.add(client);
		size += header + bytes;
		part.push(struct);
	}
	return finish();
}
