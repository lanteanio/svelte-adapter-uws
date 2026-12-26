// An update goes into the document itself, so what it does to the size has to be
// known before: never too low, or it would take the document past
// maxDocumentBytes, and hardly too high, or one that fits would be refused.

import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

/** A document of a client that has seen these updates. @param {number} clientID @param {...Uint8Array} seen */
function editorOf(clientID, ...seen) {
	const doc = new Y.Doc();
	for (const update of seen) Y.applyUpdate(doc, update);
	doc.clientID = clientID;
	return doc;
}

/** What an editor sends for one transaction. @param {Y.Doc} doc @param {() => void} change @returns {Uint8Array} */
function sent(doc, change) {
	let update;
	const keep = (bytes) => { update = bytes; };
	doc.on('update', keep);
	doc.transact(change);
	doc.off('update', keep);
	return update;
}

/** @param {Uint8Array} state @param {object} [options] */
async function open(state, options = {}) {
	const authority = createCrdtAuthority({ maxUpdateBytes: 1_048_576, ...options, persist: { load: () => state } });
	await authority.acquire('t');
	return authority;
}

/**
 * The smallest maxDocumentBytes at which a document takes an update, and the
 * size before and after it. Checks on the way that no limit is passed, and that
 * a refused update changes nothing.
 * @param {Uint8Array} state @param {Uint8Array} update @param {object} [options] @param {'client' | 'cluster'} [source]
 */
async function limitOf(state, update, options = {}, source = 'client') {
	const roomy = await open(state, options);
	const before = roomy.documentBytes('t');
	const result = roomy.admitUpdate('t', update, { source });
	expect(result).toMatchObject({ ok: true, applied: true });
	const after = roomy.documentBytes('t');
	expect(result.documentBytes).toBeGreaterThanOrEqual(after);
	roomy.destroy();
	let least = before;
	let most = before + 2 * update.length + 65_536;
	while (least < most) {
		const maxDocumentBytes = (least + most) >> 1;
		const authority = await open(state, { ...options, maxDocumentBytes });
		const held = authority.diff('t');
		const { applied, code, actual } = authority.admitUpdate('t', update, { source });
		if (applied) {
			expect(authority.documentBytes('t')).toBe(after);
			expect(after).toBeLessThanOrEqual(maxDocumentBytes);
			most = maxDocumentBytes;
		} else {
			expect(code).toBe('DOCUMENT_TOO_LARGE');
			expect(actual).toBeGreaterThan(maxDocumentBytes);
			expect(Buffer.compare(authority.diff('t'), held)).toBe(0);
			least = maxDocumentBytes + 1;
		}
		authority.destroy();
	}
	// Clients leave a part of the limit to other instances.
	return { limit: source === 'client' ? least - Math.min(512, least >> 8) : least, before, after };
}

/** The same bytes without the deletes at the end. @param {Uint8Array} update */
function withoutDeletes(update) {
	const { ds } = Y.decodeUpdate(update);
	let length = 1;
	const count = (n) => { do { length++; n = Math.floor(n / 128); } while (n > 0); };
	for (const [client, ranges] of ds.clients) {
		count(client);
		count(ranges.length);
		for (const { clock, len } of ranges) { count(clock); count(len); }
	}
	const out = update.slice(0, update.length - length + 1);
	out[out.length - 1] = 0;
	return out;
}

describe('the size of a document after an update, told before it is applied', () => {
	const cards = 40;
	const board = editorOf(900);
	board.getText('t').insert(0, 'Notes. '.repeat(100));
	const beforeBoard = Y.encodeStateAsUpdate(board);
	sent(board, () => {
		const map = board.getMap('m').set('board', new Y.Map());
		for (let i = 0; i < cards; i++) map.set('card' + i, new Y.Map([['title', 'Card number ' + i], ['x', i], ['y', new Y.Array()]]));
	});
	const state = Y.encodeStateAsUpdate(board);
	const boardBytes = state.length - beforeBoard.length;

	it('counts what goes with a container once, although its editor names every item in it', async () => {
		const editor = editorOf(7, state);
		const update = sent(editor, () => {
			editor.getMap('m').delete('board');
			editor.getText('t').insert(3, 'x'.repeat(boardBytes + 1000));
		});
		const { limit, before, after } = await limitOf(state, update);
		expect(after).toBeGreaterThan(before + 500);
		// About two bytes for each of the 200 items: what is left of them is counted one by one.
		expect(limit - after).toBeLessThan(400);
	});

	it('takes nothing off for a container that stays when two set its key at the same time', async () => {
		// Of the two the value of the higher client id stays.
		const loser = editorOf(5, beforeBoard);
		const lost = sent(loser, () => {
			loser.getMap('m').set('board', 'none');
			loser.getText('t').insert(3, 'x'.repeat(200));
		});
		const { limit, before, after } = await limitOf(state, lost);
		expect(after).toBeGreaterThan(before + 200);
		expect(limit - after).toBeLessThan(100);
		// One that does replace it is taken where the document is full.
		const winner = editorOf(1000, beforeBoard);
		const won = sent(winner, () => winner.getMap('m').set('board', 'none'));
		const authority = await open(state, { maxDocumentBytes: before + 1024 });
		expect(authority.admitUpdate('t', won)).toMatchObject({ applied: true });
		expect(authority.documentBytes('t')).toBeLessThan(before);
		authority.destroy();
	});

	it.each(['client', 'cluster'])('does not read a container again for every value that loses against it (%s)', async (source) => {
		const owner = editorOf(900);
		owner.transact(() => {
			const list = owner.getMap('m').set('board', new Y.Map()).set('list', new Y.Array());
			list.push(Array.from({ length: 3000 }, (_, i) => i % 2 ? i : new Uint8Array([1])));
		});
		const stored = Y.encodeStateAsUpdate(owner);
		const authority = await open(stored);
		/** How many items a delete, a value or an answer reads: every item says so when it is asked whether it is deleted. */
		const reads = (run) => {
			const { get } = Object.getOwnPropertyDescriptor(Y.Item.prototype, 'deleted');
			let count = 0;
			const spy = vi.spyOn(Y.Item.prototype, 'deleted', 'get').mockImplementation(function () { count++; return get.call(this); });
			try { run(); } finally { spy.mockRestore(); }
			return count;
		};
		// Each of these editors never saw the board. Its value comes before the board and is dead at once.
		for (let i = 1; i <= 20; i++) {
			const late = new Y.Doc();
			late.clientID = i;
			const one = sent(late, () => late.getMap('m').set('board', 'mine'));
			const two = sent(late, () => late.getMap('m').set('board', 'again'));
			expect(reads(() => expect(authority.admitUpdate('t', i % 2 ? one : Y.mergeUpdates([one, two]), { source })).toMatchObject({ applied: true }))).toBeLessThan(500);
		}
		const replica = editorOf(1, authority.diff('t'));
		expect(replica.getMap('m').get('board').get('list').length).toBe(3000);
		// One that wins takes the board away, and that is counted.
		const last = new Y.Doc();
		last.clientID = 1000;
		expect(reads(() => expect(authority.admitUpdate('t', sent(last, () => last.getMap('m').set('board', 'none')), { source })).toMatchObject({ applied: true }))).toBeGreaterThan(3000);
		expect(authority.documentBytes('t')).toBeLessThan(1000);
		authority.destroy();
	});

	it('counts for both cases when a key has too many values to tell which one stays', async () => {
		// 16,400 dead values of two clients in turns, each behind the one before.
		const bytes = [];
		const varUint = (n) => { for (; n > 127; n >>>= 7) bytes.push((n & 127) | 128); bytes.push(n); };
		varUint(2);
		for (const client of [901, 900]) {
			[8200, client, 0].forEach(varUint);
			for (let i = 0; i < 8200; i++) {
				if (client === 900 && i === 0) bytes.push(1 | 32, 1, 1, 109, 5, ...Buffer.from('board'));
				else { bytes.push(1 | 128); (client === 901 ? [900, i] : [901, i - 1]).forEach(varUint); }
				bytes.push(1);
			}
		}
		[2, 901, 1, 0, 8200, 900, 1, 0, 8200].forEach(varUint);
		const owner = editorOf(900, Uint8Array.from(bytes));
		sent(owner, () => {
			const entries = owner.getMap('m').set('board', new Y.Map());
			for (let i = 0; i < 100; i++) { entries.set('e' + i, 'value ' + i); owner.getText('t').insert(0, 'x'); }
		});
		const stored = Y.encodeStateAsUpdate(owner);
		const value = (client) => {
			const doc = new Y.Doc();
			doc.clientID = client;
			return sent(doc, () => { doc.getMap('m').set('board', 'none'); doc.getText('u').insert(0, 'y'.repeat(300)); });
		};
		// The board stays, so nothing of it is taken off.
		const lost = await limitOf(stored, value(5), {}, 'cluster');
		expect(lost.after).toBeGreaterThan(lost.before + 300);
		// It goes, and without garbage collection each of its entries needs one in the delete set.
		const won = await limitOf(stored, value(1000), { gc: false }, 'cluster');
		expect(won.after).toBeGreaterThan(won.before + 300 + 100 * 3);
	}, 60000);

	it.each([true, false])('reads a replacement of one map value once, checking its size and deletion (gc: %s)', async (gc) => {
		const writer = editorOf(7);
		writer.getMap('m').set('revision', 0);
		const stored = Y.encodeStateAsUpdate(writer);
		const authority = await open(stored, { gc, maxDocumentBytes: 512 });
		try {
			const second = editorOf(10, stored);
			for (const [i, value] of [1, { n: 2, tags: ['a', false] }, 'three'].entries()) {
				const update = sent(second, () => second.getMap('m').set('revision', value));
				const prior = authority.diff('t');
				// Neither a missing deletion length nor trailing data is a full update.
				for (const broken of [update.slice(0, -1), Uint8Array.of(...update, 0)]) {
					expect(authority.admitUpdate('t', broken)).toMatchObject({ ok: false, code: 'MALFORMED_UPDATE' });
					expect(authority.diff('t')).toEqual(prior);
				}
				const reads = vi.spyOn(Y.UpdateDecoderV1.prototype, 'readInfo');
				try {
					const result = authority.admitUpdate('t', update, { source: i === 1 ? 'cluster' : 'client' });
					expect(result.applied).toBe(true);
					expect(reads).toHaveBeenCalledTimes(1);
					expect(result.documentBytes).toBeGreaterThanOrEqual(authority.documentBytes('t'));
				} finally {
					reads.mockRestore();
				}
				expect(editorOf(1, authority.diff('t')).getMap('m').get('revision')).toEqual(value);
				expect(authority.admitUpdate('t', update).code).toBe('DUPLICATE');
			}
			const large = sent(second, () => second.getMap('m').set('revision', 'x'.repeat(600)));
			expect(authority.admitUpdate('t', large).code).toBe('DOCUMENT_TOO_LARGE');
			expect(editorOf(1, authority.diff('t')).getMap('m').get('revision')).toBe('three');
		} finally {
			authority.destroy();
		}
	});

	it('makes room at the size limit only if the overwritten value is collected', async () => {
		const editor = editorOf(7);
		editor.getMap('m').set('k', 'x'.repeat(8000));
		const stored = Y.encodeStateAsUpdate(editor);
		const smaller = sent(editor, () => editor.getMap('m').set('k', 'y'));
		for (const gc of [true, false]) {
			const authority = await open(stored, { gc, maxDocumentBytes: stored.length });
			expect(authority.admitUpdate('t', smaller)).toMatchObject({ applied: gc, code: gc ? null : 'DOCUMENT_TOO_LARGE' });
			if (gc) expect(authority.documentBytes('t')).toBeLessThan(100);
			else expect(authority.diff('t')).toEqual(stored);
			authority.destroy();
		}
	});

	it('counts the deletes that waited for what an update brings', async () => {
		const author = editorOf(7, state);
		const text = sent(author, () => author.getText('t').insert(5, 'ab'.repeat(200)));
		const deletes = sent(author, () => { for (let i = 0; i < 200; i++) author.getText('t').delete(5 + i, 1); });
		const authority = await open(state);
		expect(authority.admitUpdate('t', deletes)).toMatchObject({ applied: true });
		const waiting = authority.diff('t');
		authority.destroy();
		const { after } = await limitOf(waiting, text);
		// Every character that is left is an item of its own by now.
		expect(after).toBeGreaterThan(state.length + 200 * 10);
		// Content that one of them deletes takes no room.
		const paster = editorOf(8, state);
		const pasted = sent(paster, () => paster.getText('t').insert(5, 'p'.repeat(20_000)));
		const undone = sent(paster, () => paster.getText('t').delete(5, 20_000));
		const early = await open(state);
		early.admitUpdate('t', undone);
		const overtaken = early.diff('t');
		early.destroy();
		const paste = await limitOf(overtaken, pasted);
		expect(paste.limit - paste.after).toBeLessThan(100);
		// Counted once, also when the update names the delete again.
		const again = await limitOf(overtaken, Y.mergeUpdates([pasted, undone, sent(paster, () => paster.getText('t').insert(5, 'q'.repeat(20_500)))]));
		expect(again.after).toBeGreaterThan(state.length + 20_500);
		expect(again.limit - again.after).toBeLessThan(200);
	});

	it('counts an entry for what comes as deleted without being named', async () => {
		const author = editorOf(7, state);
		sent(author, () => author.getText('t').insert(5, 'ab'.repeat(200)));
		sent(author, () => { for (let i = 0; i < 200; i++) author.getText('t').delete(5 + i, 1); });
		const update = withoutDeletes(Y.encodeStateAsUpdate(author, Y.encodeStateVectorFromUpdate(state)));
		const { limit, after } = await limitOf(state, update);
		expect(after).toBeGreaterThan(state.length + update.length + 350);
		expect(limit - after).toBeLessThan(1500);
	});

	it('counts an entry for every item that goes unnamed where the content of deleted items stays', async () => {
		// The entries of two boards, written in turn with a text, so that no two
		// of them follow each other and each one gets an entry of its own.
		const interleaved = (doc, key) => {
			const entries = doc.getMap('m').set(key, new Y.Map());
			for (let i = 0; i < 120; i++) { entries.set('e' + i, i); doc.getText('t').insert(0, 'x'); }
		};
		const before = editorOf(900);
		before.getText('t').insert(0, 'start');
		const seen = Y.encodeStateAsUpdate(before);
		sent(before, () => { interleaved(before, 'board'); before.getMap('m').set('title', 'kept'); });
		const stored = Y.encodeStateAsUpdate(before);
		// Set at the same time by a higher client id, the value takes the place of the whole board.
		const winner = editorOf(1000, seen);
		const won = await limitOf(stored, sent(winner, () => winner.getMap('m').set('board', 'none')), { gc: false });
		expect(won.after).toBeGreaterThan(won.before + 120 * 2);
		expect(won.limit - won.after).toBeLessThan(120 * 8);
		// The items of a list that one author wrote in one go share an entry.
		const list = editorOf(900);
		list.getMap('m').set('board', new Y.Map()).set('list', Y.Array.from(Array.from({ length: 300 }, (_, i) => i % 2 ? i : new Uint8Array([1]))));
		const [board] = Y.decodeUpdate(Y.encodeStateAsUpdate(list)).structs;
		const byName = Uint8Array.from([0, 1, 128 + board.id.client % 128, board.id.client >> 7, 1, 0, 1]);
		const alone = await limitOf(Y.encodeStateAsUpdate(list), byName, { gc: false });
		expect(alone.limit - alone.after).toBeLessThan(40);
		// From a lower one a board goes with all its entries, although it follows another value of its author.
		const loser = editorOf(5, seen);
		const lost = sent(loser, () => { loser.getMap('m').set('title', 'mine'); interleaved(loser, 'title'); });
		const { after } = await limitOf(stored, lost, { gc: false });
		expect(after).toBeGreaterThan(won.before + lost.length + 120 * 2);
	});

	it('charges an editor that uploads its whole document only for what is new', async () => {
		const editor = editorOf(7, state);
		sent(editor, () => { for (let i = 0; i < 30; i++) editor.getText('t').delete(i * 3, 1); });
		const stored = Y.encodeStateAsUpdate(editor);
		sent(editor, () => editor.getText('t').insert(200, 'offline'));
		const { limit, after } = await limitOf(stored, Y.encodeStateAsUpdate(editor));
		expect(after).toBeGreaterThan(stored.length);
		expect(limit - after).toBeLessThan(40);
	});

	it('takes off what an update brings and deletes itself', async () => {
		const editor = editorOf(7, state);
		const pasted = sent(editor, () => {
			editor.getText('t').insert(5, 'p'.repeat(20_000));
			editor.getMap('m').set('copy', new Y.Map([['big', 'q'.repeat(5_000)]]));
		});
		const undone = sent(editor, () => {
			editor.getText('t').delete(5, 20_000);
			editor.getMap('m').delete('copy');
		});
		const { limit, before, after } = await limitOf(state, Y.mergeUpdates([pasted, undone]));
		expect(after).toBeLessThan(before + 100);
		expect(limit - after).toBeLessThan(100);
	});

	it('counts the cuts of a delete in the middle, and of an insert there', async () => {
		const editor = editorOf(7, state);
		const deleted = await limitOf(state, sent(editor, () => editor.getText('t').delete(300, 1)));
		expect(deleted.after).toBeGreaterThan(deleted.before);
		expect(deleted.limit - deleted.after).toBeLessThan(60);
		const other = editorOf(8, state);
		const inserted = await limitOf(state, sent(other, () => other.getArray('a').insert(0, ['x', 1, { y: 2 }])));
		expect(inserted.limit - inserted.after).toBeLessThan(40);
	});

	describe('beside content that waits', () => {
		const author = editorOf(7, state);
		const first = sent(author, () => author.getText('t').insert(5, 'first'));
		const second = sent(author, () => author.getText('t').insert(10, 'w'.repeat(3000)));

		/** The state with `second` waiting for `first`. */
		async function waiting() {
			const authority = await open(state);
			expect(authority.admitUpdate('t', second)).toMatchObject({ applied: true });
			const bytes = authority.diff('t');
			const size = authority.documentBytes('t');
			authority.destroy();
			return { bytes, size };
		}

		it('takes the update it waits for in a full document, which gets smaller with it', async () => {
			const { bytes, size } = await waiting();
			const authority = await open(bytes, { maxDocumentBytes: size });
			expect(authority.admitUpdate('t', first)).toMatchObject({ applied: true });
			expect(authority.documentBytes('t')).toBeLessThan(size - 2900);
			expect(editorOf(1, authority.diff('t')).getText('t').toString()).toBe(author.getText('t').toString());
			authority.destroy();
		});

		it('keeps counting it when an update only deletes', async () => {
			const { bytes, size } = await waiting();
			const editor = editorOf(8, state);
			const authority = await open(bytes, { maxDocumentBytes: size + 100 });
			let refused = 0;
			for (let i = 0; i < 40; i++) {
				const { applied } = authority.admitUpdate('t', sent(editor, () => editor.getText('t').delete(i * 5, 1)));
				if (!applied) refused++;
				expect(authority.documentBytes('t')).toBeLessThanOrEqual(size + 100);
			}
			expect(refused).toBeGreaterThan(20);
			authority.destroy();
		});

		it('keeps counting what still waits when an update lets another part fit', async () => {
			const other = editorOf(8, state);
			const missing = sent(other, () => other.getText('t').insert(5, 'missing'));
			const small = sent(other, () => other.getText('t').insert(12, 'small'));
			const authority = await open(state);
			for (const update of [small, second]) expect(authority.admitUpdate('t', update)).toMatchObject({ applied: true });
			const both = authority.diff('t');
			authority.destroy();
			const typist = editorOf(9, state);
			const { limit, after } = await limitOf(both, Y.mergeUpdates([missing, sent(typist, () => typist.getText('t').insert(20, 'x'.repeat(400)))]));
			expect(after).toBeGreaterThan(state.length + 2 * second.length);
			expect(limit - after).toBeLessThan(250);
		});

		it('answers what waits already as a duplicate, not as too large', async () => {
			const { bytes, size } = await waiting();
			const authority = await open(bytes, { maxDocumentBytes: size });
			expect(authority.admitUpdate('t', second)).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
			authority.destroy();
		});

		it('takes what fits of an update into the document and counts the rest as waiting', async () => {
			const other = editorOf(8, state);
			const fits = sent(other, () => other.getText('t').insert(20, 'fits'));
			const { limit, after } = await limitOf(state, Y.mergeUpdates([second, fits]));
			expect(limit - after).toBeLessThan(200);
		});
	});

	it.each(['save', 'full answer', 'one missing edit'])('does not visit every item again to merge deletions (%s)', async (action) => {
		const editor = editorOf(7, state);
		const vector = Y.encodeStateVector(editor);
		let saved;
		const authority = createCrdtAuthority({ persist: { load: () => state, store: (_, bytes) => { saved = bytes; } } });
		await authority.acquire('t');
		const update = sent(editor, () => editor.getText('t').insert(7, 'x'));
		expect(authority.admitUpdate('t', update).applied).toBe(true);
		// Count reads by the real Yjs encoder. A pass to merge deletions
		// would ask every item once more whether it was deleted.
		const reads = vi.spyOn(Y.Item.prototype, 'deleted', 'get');
		try {
			const whole = Y.encodeStateAsUpdate(editor);
			const bytes = action === 'one missing edit' ? Y.encodeStateAsUpdate(editor, vector) : whole;
			const needed = reads.mock.calls.length;
			expect(needed).toBeGreaterThan(cards);
			reads.mockClear();
			if (action === 'save') await authority.persistNow('t');
			else if (action === 'full answer') saved = authority.diff('t');
			else saved = authority.diff('t', vector);
			expect(reads.mock.calls.length).toBeLessThanOrEqual(needed);
			expect(saved).toEqual(bytes);
		} finally {
			reads.mockRestore();
			authority.destroy();
		}
	});

	it('writes only the missing item when a tab catches up with a large board', async () => {
		const editor = editorOf(7, state);
		const peer = editorOf(8, state);
		const authority = await open(state);
		const vector = Y.encodeStateVector(peer);
		const update = sent(editor, () => editor.getText('t').insert(7, 'x'));
		expect(authority.admitUpdate('t', update).applied).toBe(true);
		const expected = Y.encodeStateAsUpdate(editor, vector);
		const written = vi.spyOn(Y.UpdateEncoderV1.prototype, 'writeInfo');
		try {
			const delta = authority.diff('t', vector);
			expect(delta).toEqual(expected);
			expect(written).toHaveBeenCalledTimes(1);
			Y.applyUpdate(peer, delta);
			const whole = Y.encodeStateAsUpdate(editor);
			expect(Y.encodeStateAsUpdate(peer)).toEqual(whole);
			expect(authority.documentBytes('t')).toBe(whole.length);
			expect(authority.diff('t')).toEqual(whole);
		} finally {
			written.mockRestore();
			authority.destroy();
		}
	});

	it('still sends the shorter full update when a split string fits the byte budget', async () => {
		const editor = editorOf(1_000_000_000);
		const peer = editorOf(editor.clientID);
		const whole = sent(editor, () => editor.getText('t').insert(0, 'abcdef'));
		peer.getText('t').insert(0, 'ab');
		peer.clientID = 8;
		const vector = Y.encodeStateVector(peer);
		const expanded = Y.encodeStateAsUpdate(editor, vector);
		expect(expanded.length).toBeGreaterThan(whole.length);
		const authority = await open(Uint8Array.of(0, 0));
		try {
			expect(authority.admitUpdate('t', whole).applied).toBe(true);
			const reply = authority.diff('t', vector);
			expect(reply).toEqual(whole);
			Y.applyUpdate(peer, reply);
			expect(peer.getText('t').toString()).toBe('abcdef');
		} finally {
			authority.destroy();
		}
	});

	it.each([false, true])('holds a document no longer than the bytes it is stored in after replacements (saved: %s)', async (save) => {
		const start = editorOf(1000);
		start.transact(() => {
			for (let i = 0; i < 12; i++) start.getMap('cards').set('c' + i, new Y.Map([['x', i]]));
			start.getText('t').insert(0, 'z'.repeat(4000));
		});
		const stored = Y.encodeStateAsUpdate(start);
		const editor = editorOf(7, stored);
		const updates = [];
		for (let i = 0; i < 1400; i++) {
			const key = 'c' + (Math.floor(i / 7) % 12);
			const map = editor.getMap('cards');
			updates.push(sent(editor, () => {
				if (i % 7 < 5) map.get(key).set('x', i);
				else if (i % 7 === 5) map.delete(key);
				else map.set(key, new Y.Map([['x', i]]));
			}));
		}
		const reopened = Y.encodeStateAsUpdate(editorOf(1, Y.encodeStateAsUpdate(editor)));
		const paste = sent(editor, () => editor.getText('t').insert(10, 'p'.repeat(3000)));
		const maxDocumentBytes = reopened.length + 3000 + 120;
		let saved;
		const authority = createCrdtAuthority({
			maxDocumentBytes, snapshotEvery: updates.length + 1,
			persist: { load: () => stored, store: (_, bytes) => { saved = bytes; } }
		});
		await authority.acquire('t');
		for (const update of updates) expect(authority.admitUpdate('t', update).applied).toBe(true);
		if (save) {
			expect((await authority.persistNow('t')).ok).toBe(true);
			expect(saved.length).toBe(reopened.length);
			expect(Y.encodeStateAsUpdate(editorOf(1, saved))).toEqual(reopened);
		} else expect(authority.documentBytes('t')).toBe(reopened.length);
		expect(authority.admitUpdate('t', paste)).toMatchObject({ applied: true });
		expect(authority.documentBytes('t')).toBeLessThanOrEqual(maxDocumentBytes);
		authority.destroy();
	});

	it.each([false, true])('encodes a full sync reply only once in the same format (reads v2: %s)', async (readsV2) => {
		const editor = editorOf(7);
		const authority = await open(Uint8Array.of(0, 0));
		const letter = sent(editor, () => editor.getText('t').insert(0, 'x'));
		expect(authority.admitUpdate('t', letter).applied).toBe(true);
		// With just one item, v1 is shorter even for a reader that accepts v2.
		const written = vi.spyOn(Y.UpdateEncoderV1.prototype, 'writeInfo');
		try {
			const answer = authority.answerSync('t', Uint8Array.of(0), readsV2);
			expect(answer.format).toBe(1);
			expect(answer.diff).toEqual(letter);
			expect(written).toHaveBeenCalledTimes(1);
		} finally {
			written.mockRestore();
			authority.destroy();
		}
	});

	it('can delete containers whose replaced values it merged', async () => {
		const editor = editorOf(1);
		const boxes = editor.getArray('boxes');
		const updates = [sent(editor, () => boxes.push(Array.from({ length: 20 }, () => new Y.Map())))];
		// Two values for a key of each and no third one. The letter keeps the
		// deletes apart, so that they are too many to be applied one by one.
		for (const box of boxes) {
			updates.push(sent(editor, () => box.set('k', 'first')));
			updates.push(sent(editor, () => box.set('k', 'second')));
			updates.push(sent(editor, () => box.delete('k')));
			updates.push(sent(editor, () => editor.getText('t').insert(0, 'x')));
		}
		const authority = await open(Uint8Array.of(0, 0));
		expect(authority.admitUpdate('t', Y.mergeUpdates(updates))).toMatchObject({ applied: true });
		expect(authority.admitUpdate('t', sent(editor, () => boxes.delete(0, 20)))).toMatchObject({ applied: true });
		expect(authority.admitUpdate('t', sent(editor, () => editor.getText('t').insert(20, 'end')))).toMatchObject({ applied: true });
		expect(authority.stateVector('t')).toEqual(Y.encodeStateVector(editor));
		expect(Y.encodeStateAsUpdate(editorOf(1, authority.diff('t')))).toEqual(Y.encodeStateAsUpdate(editorOf(1, Y.encodeStateAsUpdate(editor))));
		authority.destroy();
	});

	it('leaves the last bytes to updates that another instance has taken', async () => {
		const editor = editorOf(7);
		editor.getText('t').insert(0, 'n'.repeat(200_000));
		const full = Y.encodeStateAsUpdate(editor);
		const maxDocumentBytes = full.length + 400;
		const here = await open(full, { maxDocumentBytes });
		const more = editorOf(8, full);
		const update = sent(more, () => more.getText('t').insert(9, 'x'.repeat(100)));
		expect(here.admitUpdate('t', update)).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE', limit: maxDocumentBytes });
		expect(here.admitUpdate('t', update, { source: 'cluster' })).toMatchObject({ applied: true });
		// The limit itself holds for them as well.
		const large = sent(more, () => more.getText('t').insert(9, 'x'.repeat(400)));
		expect(here.admitUpdate('t', large, { source: 'cluster' })).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE' });
		expect(here.documentBytes('t')).toBeLessThanOrEqual(maxDocumentBytes);
		here.destroy();
	});

	it('takes what another instance has accepted, although it is longer than the document may be', async () => {
		// Text that is typed and deleted again, sent as one update.
		const typedAndDeleted = (editor) => {
			const typed = sent(editor, () => editor.getText('t').insert(0, 'x'.repeat(3000)));
			return Y.mergeUpdates([typed, sent(editor, () => editor.getText('t').delete(0, 2990))]);
		};
		// Such an update that also deletes the last of 128 values of a key. The
		// authority deletes the values before it as well, which is a byte longer.
		const setter = editorOf(1);
		for (let i = 0; i < 128; i++) setter.getMap('m').set('k', i);
		const values = Y.encodeStateAsUpdate(setter);
		const editor = editorOf(2, values);
		const deleted = sent(editor, () => editor.getMap('m').delete('k'));
		const longer = Y.mergeUpdates([typedAndDeleted(editor), deleted]);
		for (const [state, update, options] of [
			[Uint8Array.of(0, 0), typedAndDeleted(editorOf(1)), { maxDocumentBytes: 1000, maxUpdateBytes: 5000 }],
			[values, longer, { maxDocumentBytes: longer.length, maxUpdateBytes: undefined }]
		]) {
			const [here, there] = [await open(state, options), await open(state, options)];
			const result = here.admitUpdate('t', update);
			expect(result).toMatchObject({ ok: true, applied: true });
			expect(result.bytes.length).toBeGreaterThan(options.maxDocumentBytes);
			expect(there.admitUpdate('t', result.bytes, { source: 'cluster' })).toMatchObject({ ok: true, applied: true });
			expect(Buffer.compare(here.diff('t'), there.diff('t'))).toBe(0);
			here.destroy();
			there.destroy();
		}
	});

	it('spends a twentieth of the time on exact sizes near the limit, and looks for another instance at any time', async () => {
		let now = 1_000_000;
		/** How long the clock moves on with every look at it, and so how long a reading takes. */
		let look = 0;
		const clock = vi.spyOn(Date, 'now').mockImplementation(() => now += look);
		installFakeRuntimeClock();
		try {
			const editor = editorOf(7);
			editor.getText('t').insert(0, 'Text of some length. '.repeat(20));
			const stored = Y.encodeStateAsUpdate(editor);
			const authority = await open(stored, { maxDocumentBytes: stored.length + 140 });
			const other = editorOf(8, stored);
			/** Replaces a value, after which the document is about as long as before. The count is a little higher. */
			const write = () => sent(other, () => other.getMap('m').set('k', 'x'));
			for (let i = 0; i < 60; i++) expect(authority.admitUpdate('t', write()).applied).toBe(true);
			/** Writes until one is refused, and returns that one. */
			const fill = () => {
				for (let i = 0; i < 20; i++) {
					const update = write();
					if (!authority.admitUpdate('t', update).applied) return update;
				}
			};
			look = 100;
			const refused = fill();
			look = 0;
			expect(authority.admitUpdate('t', refused)).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE' });
			expect(authority.admitUpdate('t', refused, { source: 'cluster' })).toMatchObject({ applied: true });
			const next = fill();
			now += 2000;
			expect(authority.admitUpdate('t', next)).toMatchObject({ applied: true });
			expect(authority.documentBytes('t')).toBeLessThan(stored.length + 60);
			authority.destroy();
		} finally {
			releaseRuntimeClock();
			clock.mockRestore();
		}
	});

	it('ends with the document of plain Yjs, on two instances, and never past its limit', async () => {
		let seed = 1;
		const rand = () => {
			seed = (seed + 0x6d2b79f5) >>> 0;
			let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const int = (n) => Math.floor(rand() * n);
		const pick = (list) => list[int(list.length)];
		const value = () => pick([1, true, null, 'v', 'a longer value ' + int(1000), { a: 1, b: [1, 2] }, new Uint8Array([1, 2])]);
		const container = (depth = 0) => pick([
			() => new Y.Text(pick(['a', 'words', 'x\u{1F600}y'])),
			() => new Y.Map([['i', depth < 3 && rand() < 0.4 ? container(depth + 1) : value()]]),
			() => Y.Array.from([depth < 3 && rand() < 0.4 ? container(depth + 1) : value(), value()])
		])();
		/** One change somewhere in a document. @param {Y.Doc} doc */
		const change = (doc) => {
			const all = [doc.getText('t'), doc.getMap('m'), doc.getArray('a')];
			for (let i = 0; i < all.length && i < 30; i++) {
				if (!(all[i] instanceof Y.Text)) all[i].forEach((inner) => { if (inner instanceof Y.AbstractType) all.push(inner); });
			}
			const type = pick(all);
			if (type instanceof Y.Map) {
				const key = pick(['k', 'l', 'm']);
				if (rand() < 0.25) type.delete(key);
				else type.set(key, rand() < 0.4 ? container() : value());
				return;
			}
			const at = int(type.length + 1);
			if (type.length > at && rand() < 0.4) type.delete(at, 1 + int(Math.min(6, type.length - at)));
			else if (type instanceof Y.Text) type.insert(at, pick(['a', 'bc', 'lorem ipsum', '\u{1F600}', 'z'.repeat(70)]), rand() < 0.2 ? { b: pick([true, null]) } : undefined);
			else type.insert(at, [rand() < 0.3 ? container() : value(), value()]);
		};
		const size = (doc) => Y.encodeStateAsUpdate(doc).length + (doc.store.pendingStructs?.update.length ?? 0) + (doc.store.pendingDs?.length ?? 0);
		let applied = 0;
		let refused = 0;
		for (let c = 0; c < 300; c++) {
			seed = c * 7919 + 1;
			const author = editorOf(9);
			for (let i = int(10); i > 0; i--) author.transact(() => change(author));
			const base = Y.encodeStateAsUpdate(author);
			const limit = rand() < 0.5 ? base.length + int(1500) : 1_048_576;
			const gc = rand() < 0.8;
			const [here, there] = await Promise.all([open(base, { gc, maxDocumentBytes: limit }), open(base, { gc, maxDocumentBytes: limit })]);
			const plain = new Y.Doc({ gc });
			// A server has no observers, and without them a text does not tidy its formats.
			plain.on('beforeObserverCalls', (transaction) => transaction.changed.clear());
			Y.applyUpdate(plain, base);
			const editors = [1, 4_294_967_295, 300].map((id) => ({ doc: editorOf(id, base), inbox: [] }));
			const late = [];
			for (let step = 0; step < 14; step++) {
				const editor = pick(editors);
				const updates = [];
				for (let i = 1 + int(3); i > 0; i--) updates.push(sent(editor.doc, () => { for (let k = 1 + int(3); k > 0; k--) change(editor.doc); }));
				let update = Y.mergeUpdates(updates.filter(Boolean));
				if (update.length <= 2) continue;
				// Some come late, and what builds on them waits.
				if (rand() < 0.2) { late.push(update); continue; }
				if (late.length > 0 && rand() < 0.4) update = late.shift();
				const result = here.admitUpdate('t', update);
				if (!result.ok) {
					expect(result.code, `case ${c}`).toBe('DOCUMENT_TOO_LARGE');
					refused++;
					break;
				}
				if (!result.applied) continue;
				applied++;
				Y.applyUpdate(plain, result.bytes);
				expect(there.admitUpdate('t', result.bytes, { source: 'cluster' }), `case ${c}`).toMatchObject({ applied: true });
				expect(here.documentBytes('t'), `case ${c}`).toBeLessThanOrEqual(Math.min(limit, result.documentBytes));
				for (const { doc, inbox } of editors) {
					inbox.push(result.bytes);
					// The others see it some time later, so they edit the same places.
					if (doc === editor.doc || rand() < 0.5) for (const seen of inbox.splice(0)) Y.applyUpdate(doc, seen);
				}
			}
			expect(Buffer.compare(here.diff('t'), there.diff('t')), `case ${c}`).toBe(0);
			expect(there.documentBytes('t'), `case ${c}`).toBe(here.documentBytes('t'));
			const [held, expected] = [here.diff('t'), Y.encodeStateAsUpdate(plain)].map((bytes) => editorOf(1, bytes));
			for (const read of [(doc) => doc.getText('t').toDelta(), (doc) => doc.getMap('m').toJSON(), (doc) => doc.getArray('a').toJSON()]) {
				expect(read(held), `case ${c}`).toEqual(read(expected));
			}
			expect(size(held), `case ${c}`).toBeLessThanOrEqual(size(expected));
			here.destroy();
			there.destroy();
		}
		expect(applied).toBeGreaterThan(1500);
		expect(refused).toBeGreaterThan(30);
	}, 60_000);
});
