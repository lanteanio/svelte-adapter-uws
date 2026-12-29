// The document of the client channel next to a plain Y.Doc: a wide delete is
// merged in one pass, and whoever reads what was deleted sees no difference.
// 2,000 pairs are 4,000 items, past the 1,024 from which on that happens.

import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { MergingDoc } from '../src/plugins/crdt/merge.js';
import { movesDuring } from './helpers/struct-moves.js';

const PAIRS = 2000;

/** Each pair in front of the one before: two items that merge only when they are deleted. @param {Y.Array<any>} list */
function fill(list, pairs = PAIRS) {
	for (let i = 0; i < pairs; i++) list.insert(0, [Uint8Array.of(i & 255), i]);
}

/** Run the same on a plain document and on one that merges in one pass. */
function both(options, run) {
	return [Y.Doc, MergingDoc].map((Doc) => {
		const doc = new Doc(options);
		doc.clientID = 1;
		return run(doc);
	});
}

/** What must be the same afterwards. @param {Y.Doc} doc */
const state = (doc) => ({
	list: doc.getArray('l').toJSON(),
	text: doc.getText('t').toDelta(),
	map: doc.getMap('m').toJSON(),
	vector: Y.encodeStateVector(doc),
	bytes: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('hex')
});

/** @param {any} item */
const content = ({ content: c, length }) => c === undefined ? length : c.arr ?? c.str ?? c.content ?? (c.type ? c.type.constructor.name : c);

/** An update of somebody else that deletes the whole list. */
function deleteAll(doc, name = 'l') {
	const other = new Y.Doc();
	Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
	const vector = Y.encodeStateVector(other);
	other.getArray(name).delete(0, other.getArray(name).length);
	return Y.encodeStateAsUpdate(other, vector);
}

describe('a delete over a list built in small pieces', () => {
	/** Each builds a document and returns the delete. @type {Record<string, (doc: Y.Doc) => () => void>} */
	const shapes = {
		'by its owner'(doc) {
			fill(doc.getArray('l'));
			return () => doc.getArray('l').delete(0, 2 * PAIRS);
		},
		'by somebody else'(doc) {
			fill(doc.getArray('l'));
			const update = deleteAll(doc);
			return () => Y.applyUpdate(doc, update);
		},
		'with the container it is in'(doc) {
			const inner = new Y.Array();
			doc.getArray('l').insert(0, [inner]);
			// An item of another list after each pair keeps them apart.
			for (let i = 0; i < PAIRS; i++) {
				fill(inner, 1);
				doc.getArray('other').insert(0, [i]);
			}
			return () => doc.getArray('l').delete(0, 1);
		},
		'with its container, after it was emptied'(doc) {
			const inner = new Y.Array();
			doc.getArray('l').insert(0, [inner]);
			doc.transact(() => { for (let i = 0; i < 2 * PAIRS; i++) inner.insert(0, [i]); });
			inner.delete(0, 2 * PAIRS);
			return () => doc.getArray('l').delete(0, 1);
		}
	};
	it.each(Object.keys(shapes))('moves next to nothing when it is deleted %s', (name) => {
		const [plain, merging] = both({}, (doc) => {
			const run = shapes[name](doc);
			return { moves: movesDuring(run), state: state(doc) };
		});
		expect(plain.moves).toBeGreaterThan(PAIRS * PAIRS / 2);
		expect(merging.moves).toBeLessThan(20 * PAIRS);
		expect(merging.state).toEqual(plain.state);
	}, 30_000);

	it.each([['letters', (doc) => doc.getText('t').insert(0, 'ab')], ['values', (doc, i) => doc.getArray('l').insert(0, [i, i])]])('does the same with %s that stay because gc is off', (_name, add) => {
		const [plain, merging] = both({ gc: false }, (doc) => {
			for (let i = 0; i < PAIRS; i++) add(doc, i);
			const type = doc.getText('t').length ? doc.getText('t') : doc.getArray('l');
			// One of each two first, so that the rest merges with it at the end.
			doc.transact(() => { for (let i = 0; i < PAIRS; i++) type.delete(i, 1); });
			return { moves: movesDuring(() => type.delete(0, PAIRS)), state: state(doc), kept: [...doc.store.clients.get(1)].map(content) };
		});
		expect(plain.moves).toBeGreaterThan(PAIRS * PAIRS / 2);
		expect(merging.moves).toBeLessThan(20 * PAIRS);
		expect(merging.state).toEqual(plain.state);
		expect(merging.kept).toEqual(plain.kept);
	}, 30_000);

	it('merges a long row of kept values without copying it for each of them', () => {
		const doc = new MergingDoc({ gc: false }), list = doc.getArray('l');
		list.insert(0, Array.from({ length: 6 * PAIRS }, (_, i) => i));
		doc.transact(() => { for (let i = 0; i < 3 * PAIRS; i++) list.delete(i, 1); });
		const { concat } = Array.prototype;
		let copied = 0;
		Array.prototype.concat = function (/** @type {any[]} */ other) {
			copied += this.length + other.length;
			return concat.call(this, other);
		};
		try {
			list.delete(0, 3 * PAIRS);
		} finally {
			Array.prototype.concat = concat;
		}
		expect(doc.store.clients.get(doc.clientID)).toHaveLength(1);
		// One at a time from the right it would be 6 * PAIRS * 6 * PAIRS / 2.
		expect(copied).toBeLessThan(400 * 6 * PAIRS);
	}, 30_000);

	it('leaves a delete of fewer items to Yjs', () => {
		const doc = new MergingDoc();
		fill(doc.getArray('l'));
		const rows = doc.store.clients.get(doc.clientID);
		doc.getArray('l').delete(0, 1024);
		expect(doc.store.clients.get(doc.clientID)).toBe(rows);
		doc.getArray('l').delete(0, 1025);
		expect(doc.store.clients.get(doc.clientID)).not.toBe(rows);
	});

	it('counts items, not the characters in them', () => {
		const doc = new MergingDoc();
		doc.getText('t').insert(0, 'x'.repeat(5000));
		const rows = doc.store.clients.get(doc.clientID);
		doc.getText('t').delete(10, 4000);
		expect(doc.store.clients.get(doc.clientID)).toBe(rows);
	});
});

describe('who reads what a wide delete removed', () => {
	it('relies on when Yjs reads `gc`: once, after the last reader and before it merges', () => {
		const doc = new Y.Doc(), text = doc.getText('t'), order = [];
		text.insert(0, 'aa', { bold: true });
		text.insert(2, 'bb');
		text.insert(0, 'cc');
		const held = () => doc.store.clients.get(doc.clientID).length;
		Object.defineProperty(doc, 'gc', { get() { order.push('gc', held()); return true; } });
		doc.gcFilter = () => { if (order.at(-1) !== 'content goes') order.push('content goes'); return true; };
		text.observe(() => order.push('observer'));
		text.observeDeep(() => order.push('deep observer'));
		doc.on('afterTransaction', ({ origin }) => order.push('afterTransaction ' + origin));
		// The cleanup of formats is a transaction of its own that starts before the end of this one.
		doc.on('beforeTransaction', ({ origin }) => { if (origin === null) order.push('formats'); });
		doc.on('afterTransactionCleanup', ({ origin }) => order.push('end ' + origin, held()));
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
		const vector = Y.encodeStateVector(other);
		other.getText('t').delete(0, 6);
		order.length = 0;
		const before = held();
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, vector), 'edit');
		expect(order.slice(0, 8)).toEqual(['observer', 'deep observer', 'afterTransaction edit', 'formats', 'gc', before, 'content goes', 'end edit']);
		expect(order[8]).toBeLessThan(before);
	});

	it('gives every observer the same events with the same content', () => {
		const [plain, merging] = both({}, (doc) => {
			const list = doc.getArray('l'), map = doc.getMap('m'), seen = [];
			fill(list);
			map.set('nested', new Y.Array());
			map.get('nested').insert(0, ['in a nested list']);
			map.set('key', 'old');
			const read = (event) => seen.push({
				path: event.path,
				delta: event.changes.delta,
				keys: [...event.changes.keys].map(([key, { action, oldValue }]) => [key, action, oldValue instanceof Y.Array ? oldValue.constructor.name : oldValue]),
				deleted: [...event.changes.deleted].map(content)
			});
			list.observe(read);
			map.observe(read);
			doc.getArray('l').observeDeep((events) => events.forEach(read));
			// The last event before Yjs lets the content go.
			doc.on('afterTransaction', (transaction) => {
				const last = [];
				Y.iterateDeletedStructs(transaction, transaction.deleteSet, (item) => { last.push(content(/** @type {any} */ (item))); });
				seen.push(last);
			});
			doc.on('update', (update) => seen.push(Buffer.from(update).toString('hex')));
			doc.transact(() => {
				list.delete(3, 2 * PAIRS - 3);
				map.delete('nested');
				map.set('key', 'new');
			});
			return { seen, state: state(doc) };
		});
		expect(plain.seen).toHaveLength(5);
		expect(plain.seen[0].deleted).toHaveLength(2 * PAIRS - 3);
		expect(merging.seen).toEqual(plain.seen);
		expect(merging.state).toEqual(plain.state);
	}, 30_000);

	it('cleans up the formats of a text as Yjs does, with the deleted content still there', () => {
		const [plain, merging] = both({}, (doc) => {
			const text = doc.getText('t'), seen = [];
			doc.transact(() => { for (let i = 0; i < 3 * PAIRS; i++) text.insert(0, 'ab', i % 2 ? { bold: true } : {}); });
			const other = new Y.Doc();
			Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
			const vector = Y.encodeStateVector(other);
			other.getText('t').delete(3, 6 * PAIRS - 6);
			let edit;
			doc.on('afterTransaction', (transaction) => { edit ??= transaction; });
			// Reading the setting during format cleanup must leave the deleted content intact.
			doc.on('beforeTransaction', () => { expect(doc.gc).toBe(true); });
			// Yjs opens this transaction to look at what was deleted.
			doc.on('beforeTransaction', ({ origin }) => {
				if (origin === null) Y.iterateDeletedStructs(edit, edit.deleteSet, (item) => { seen.push(item.content.constructor.name, content(/** @type {any} */ (item))); });
			});
			Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, vector), 'somebody else');
			return { seen, state: state(doc) };
		});
		expect(plain.seen).toContain('ContentString');
		expect(merging).toEqual(plain);
	}, 30_000);

	it.each([['one of its own', true], ['one of somebody else', false]])('lets an undo manager give back the content after %s', (_name, own) => {
		const [plain, merging] = both({}, (doc) => {
			const list = doc.getArray('l'), text = doc.getText('t');
			fill(list);
			text.insert(0, 'kept');
			const undo = new Y.UndoManager([list, text], { captureTimeout: 0 });
			const before = list.toJSON();
			text.delete(1, 2);
			if (own) list.delete(0, 2 * PAIRS);
			else Y.applyUpdate(doc, deleteAll(doc), 'somebody else');
			expect(list).toHaveLength(0);
			undo.undo();
			const once = list.toJSON();
			undo.undo();
			if (own) expect(once).toEqual(before);
			expect(text.toString()).toBe('kept');
			undo.redo();
			return { once, state: state(doc) };
		});
		expect(merging).toEqual(plain);
	}, 30_000);

	it('keeps relative positions', () => {
		const [plain, merging] = both({}, (doc) => {
			const list = doc.getArray('l');
			fill(list);
			const at = [0, 5, PAIRS, 2 * PAIRS - 3, 2 * PAIRS].flatMap((index) => [-1, 0].map((assoc) => Y.createRelativePositionFromTypeIndex(list, index, assoc)));
			list.delete(3, 2 * PAIRS - 6);
			return at.map((position) => Y.createAbsolutePositionFromRelativePosition(position, doc)?.index);
		});
		expect(plain[4]).toBe(3);
		expect(merging).toEqual(plain);
	}, 30_000);
});
