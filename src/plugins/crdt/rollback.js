import * as Y from 'yjs';
import { randomU32 } from '../../client-runtime.js';
import { sizeOf } from './parts.js';

// Each observer gets its own change payload, just as on a live update.
function correction(before, after) {
	if (before instanceof Y.Map) {
		const keys = new Set([...before.keys(), ...after.keys()]);
		for (const key of keys) {
			if (before.has(key) === after.has(key) && Object.is(before.get(key), after.get(key))) keys.delete(key);
		}
		return keys.size ? () => new Set(keys) : null;
	}
	if (before instanceof Y.Array) {
		const length = before.length;
		const items = after.toArray();
		if (items.length === length && before.toArray().every((value, i) => Object.is(value, items[i]))) return null;
		return () => {
			const delta = [];
			if (length) delta.push({ delete: length });
			if (items.length) delta.push({ insert: items.slice() });
			return delta;
		};
	}
	// Equal text can have different character identities. Readers need to
	// resolve their range anchors again after a replacement.
	return () => undefined;
}

// Give a nested type and all types in it to another document. Returns the
// bytes of all items in them: of these nothing stays when the type is deleted.
export function detachTypeTree(root, owner) {
	const types = [root];
	let bytes = 0;
	for (let type; (type = types.pop());) {
		type.doc = owner;
		for (let item of [type._start, ...type._map.values()]) {
			// The older values of a map key are on the left, list items on the right.
			const next = item === type._start ? 'right' : 'left';
			for (; item; item = item[next]) {
				bytes += sizeOf(item);
				if (item.content instanceof Y.ContentType) types.push(item.content.type);
			}
		}
	}
	return bytes;
}

// A merge cannot resurrect a local deletion. Undo would create fresh edits
// that a later writable sync could upload. Rebuild the store from a complete
// reply, retaining the mounted document and all existing facet handles.
// `apply` reads the update format of the reply.
// Returns the calls that notify their observers, or null for a bad reply.
export function restoreSnapshot(doc, diff, vector, facets, apply = Y.applyUpdate) {
	if (!diff?.length) return null;
	const staged = new Y.Doc({ gc: doc.gc });
	try {
		apply(staged, diff);
		// Incomplete updates can be parked without an error. Accept parked
		// data only if the server confirms the integrated state too.
		if (vector) {
			const state = Y.encodeStateVector(staged);
			// Client order is immaterial. Check the original length too, since
			// decoding alone accepts duplicate entries and trailing bytes.
			const canonical = Y.encodeStateVector(Y.decodeStateVector(vector));
			if (state.length !== vector.length || state.some((b, i) => b !== canonical[i])) return null;
		} else if (staged.store.pendingStructs || staged.store.pendingDs) return null;
	} catch {
		return null;
	}

	const notify = [];
	for (const [name, root] of facets) {
		const { type, listeners } = root;
		const next = staged.get(name, type.constructor);
		const change = listeners.size && correction(type, next);
		for (const [observer, cb] of listeners) {
			type.unobserve(observer);
			next.observe(observer);
			if (change) notify.push(() => {
				if (listeners.has(observer)) cb(change());
			});
		}
		root.type = next;
	}
	// A new actor keeps a later edit from reusing a rejected text anchor.
	let id = randomU32();
	while (id === doc.clientID || doc.store.clients.has(id) || staged.store.clients.has(id)) id = (id + 1) >>> 0;
	staged.clientID = id;
	// Move both ways. A retained nested handle from the discarded draft
	// must never write into the mounted document after access returns.
	for (const key of ['store', 'share', 'subdocs', 'clientID']) {
		[doc[key], staged[key]] = [staged[key], doc[key]];
	}
	for (const owner of [doc, staged]) {
		for (const type of owner.share.values()) type.doc = owner;
		for (const structs of owner.store.clients.values()) {
			for (const { content } of structs) {
				if (content instanceof Y.ContentType) content.type.doc = owner;
			}
		}
	}
	for (const subdoc of doc.getSubdocs()) subdoc.clientID = id;
	return notify;
}
