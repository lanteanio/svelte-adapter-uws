import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createCrdtAuthority, CrdtAuthorityError, features } from '../src/plugins/crdt/replica.js';
import { orderedPieces } from '../src/plugins/crdt/order.js';
import { installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

/** @param {Y.Doc} doc @param {() => void} fn */
function captureUpdate(doc, fn) {
	let out = null;
	const onUpdate = (u) => { out = u; };
	doc.on('update', onUpdate);
	doc.transact(fn);
	doc.off('update', onUpdate);
	return out;
}

/**
 * One client section of a raw Yjs update: single characters directly after the
 * first character of client 1, each naming its own right neighbour.
 * @param {number} client @param {number} clock @param {Array<[number, number]>} rights
 */
function insertsAfterFirst(client, clock, rights) {
	const bytes = [];
	const varUint = (n) => { for (; n > 127; n >>>= 7) bytes.push((n & 127) | 128); bytes.push(n); };
	varUint(rights.length);
	varUint(client);
	varUint(clock);
	for (const right of rights) {
		bytes.push(4 | 0x80 | 0x40, 1, 0);
		right.forEach(varUint);
		bytes.push(1, 97);
	}
	return bytes;
}

/** Build one Yjs update containing `count` distinct root types starting at `offset`. */
function buildRootTypesUpdate(count, offset = 0, clientID = 100) {
	const doc = new Y.Doc();
	doc.clientID = clientID;
	doc.transact(() => {
		for (let i = 0; i < count; i++) {
			doc.getText('r-' + (offset + i)).insert(0, 'a');
		}
	});
	const bytes = Y.encodeStateAsUpdate(doc);
	doc.destroy();
	return bytes;
}

/** Build one Yjs update containing `count` concurrent inserts at the same empty root position. */
function buildSamePositionBomb(count, startClientId = 1, rootName = 't') {
	const updates = [];
	for (let i = 0; i < count; i++) {
		const peer = new Y.Doc();
		peer.clientID = startClientId + i;
		peer.getText(rootName).insert(0, 'x');
		updates.push(Y.encodeStateAsUpdate(peer));
		peer.destroy();
	}
	return Y.mergeUpdates(updates);
}

describe('CRDT authority root-type and same-position insert DoS bounds', () => {
	it('exposes feature flags and validates the options for limits', () => {
		expect(features).toMatchObject({
			documentBudget: true,
			rootTypesLimit: true,
			samePositionInsertLimit: true
		});

		for (const opt of ['maxRootTypes', 'maxSubdocuments', 'maxSamePositionInserts', 'maxUpdateStructs', 'maxUpdateCopies']) {
			expect(() => createCrdtAuthority({ [opt]: 0 })).toThrow(/positive safe integer or Infinity/);
			expect(() => createCrdtAuthority({ [opt]: -5 })).toThrow(/positive safe integer or Infinity/);
			expect(() => createCrdtAuthority({ [opt]: 1.5 })).toThrow(/positive safe integer or Infinity/);
			expect(() => createCrdtAuthority({ [opt]: Number.NaN })).toThrow(/positive safe integer or Infinity/);
			const a = createCrdtAuthority({ [opt]: Infinity });
			a.destroy();
		}
	});

	it('enforces default maxRootTypes (1024), refuses atomically without polluting known roots, and supports opt-out', async () => {
		const auth = createCrdtAuthority({ maxUpdateBytes: 1024 * 1024, maxDocumentBytes: 2 * 1024 * 1024 });
		await auth.acquire('doc');
		try {
			const atCap = buildRootTypesUpdate(1024, 0, 1);
			expect(auth.admitUpdate('doc', atCap)).toMatchObject({ ok: true, applied: true });

			// Duplicate arrival of already-known roots stays DUPLICATE, not ROOT_TYPES_LIMIT_EXCEEDED.
			expect(auth.admitUpdate('doc', atCap)).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });

			// One additional root type pushes total to 1025 -> refused with typed code and zero mutation.
			const overCap = buildRootTypesUpdate(1, 1024, 2);
			expect(auth.admitUpdate('doc', overCap)).toMatchObject({
				ok: false,
				applied: false,
				code: 'ROOT_TYPES_LIMIT_EXCEEDED',
				limit: 1024,
				actual: 1025
			});

			// Huge single-frame root-type bomb is refused quickly without mutating replica state.
			const bomb = buildRootTypesUpdate(5000, 2000, 3);
			const t0 = performance.now();
			const bombRes = auth.admitUpdate('doc', bomb, { source: 'cluster' });
			const elapsedMs = performance.now() - t0;
			expect(bombRes).toMatchObject({
				ok: false,
				applied: false,
				code: 'ROOT_TYPES_LIMIT_EXCEEDED',
				limit: 1024
			});
			expect(elapsedMs).toBeLessThan(200);

			// Existing root type edits continue to succeed cleanly.
			const peer = new Y.Doc();
			peer.clientID = 4;
			Y.applyUpdate(peer, atCap);
			const existingRootEdit = captureUpdate(peer, () => { peer.getText('r-0').insert(1, 'b'); });
			peer.destroy();
			expect(auth.admitUpdate('doc', existingRootEdit)).toMatchObject({ ok: true, applied: true });
		} finally {
			auth.destroy();
		}

		// Explicit opt-out via Infinity admits > 1024 root types.
		const unbounded = createCrdtAuthority({
			maxRootTypes: Infinity,
			maxUpdateBytes: 1024 * 1024,
			maxDocumentBytes: 2 * 1024 * 1024
		});
		await unbounded.acquire('doc');
		try {
			const many = buildRootTypesUpdate(1100, 0, 10);
			expect(unbounded.admitUpdate('doc', many)).toMatchObject({ ok: true, applied: true });
		} finally {
			unbounded.destroy();
		}
	});

	it('counts parked pending root types against maxRootTypes and rejects oversized persist.load snapshots', async () => {
		const auth = createCrdtAuthority({ maxRootTypes: 4 });
		await auth.acquire('doc');
		try {
			// Create 4 parked root types (clock gap: skip clock 0 for each client).
			for (let i = 0; i < 4; i++) {
				const peer = new Y.Doc();
				peer.clientID = 50 + i;
				peer.getText('seed').insert(0, 'a');
				const parked = captureUpdate(peer, () => { peer.getText('p-' + i).insert(0, 'b'); });
				peer.destroy();
				expect(auth.admitUpdate('doc', parked)).toMatchObject({ ok: true, applied: true });
			}
			// 5th parked root type exceeds maxRootTypes: 4.
			const peer5 = new Y.Doc();
			peer5.clientID = 99;
			peer5.getText('seed').insert(0, 'a');
			const parked5 = captureUpdate(peer5, () => { peer5.getText('p-4').insert(0, 'b'); });
			peer5.destroy();
			expect(auth.admitUpdate('doc', parked5)).toMatchObject({
				ok: false,
				applied: false,
				code: 'ROOT_TYPES_LIMIT_EXCEEDED',
				limit: 4,
				actual: 5
			});
		} finally {
			auth.destroy();
		}

		// persist.load exceeding maxRootTypes throws CrdtAuthorityError('ROOT_TYPES_LIMIT_EXCEEDED').
		const snap = buildRootTypesUpdate(10, 0, 20);
		const loader = createCrdtAuthority({
			maxRootTypes: 5,
			persist: { load: async () => snap }
		});
		try {
			await expect(loader.acquire('doc')).rejects.toMatchObject({
				name: 'CrdtAuthorityError',
				code: 'ROOT_TYPES_LIMIT_EXCEEDED',
				limit: 5
			});
			try {
				await loader.acquire('doc');
			} catch (err) {
				expect(err).toBeInstanceOf(CrdtAuthorityError);
			}
		} finally {
			loader.destroy();
		}
	});

	it('places more than maxSamePositionInserts concurrent inserts where Yjs does', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 32, maxUpdateBytes: 1024 * 1024 });
		await auth.acquire('doc');
		const plain = new Y.Doc();
		const viewer = new Y.Doc();
		/** Admit one update, and report whether it went out with other anchors. @param {Uint8Array} update */
		const admit = (update) => {
			const res = auth.admitUpdate('doc', update);
			expect(res).toMatchObject({ ok: true, applied: true, code: null });
			Y.applyUpdate(plain, update);
			Y.applyUpdate(viewer, res.bytes);
			return Buffer.compare(Buffer.from(res.bytes), Buffer.from(update)) !== 0;
		};
		/** @param {number} clientID @param {Uint8Array | null} base @param {(peer: Y.Doc) => void} edit */
		const from = (clientID, base, edit) => {
			const peer = new Y.Doc();
			peer.clientID = clientID;
			if (base) Y.applyUpdate(peer, base);
			const update = captureUpdate(peer, () => edit(peer));
			peer.destroy();
			return update;
		};
		try {
			admit(buildSamePositionBomb(500, 1, 't'));

			// One update each, which meets at most 39 others at its place.
			const changed = [];
			for (let i = 0; i < 40; i++) changed.push(admit(from(1000 + i, null, (peer) => peer.getText('u').insert(0, String.fromCharCode(97 + i)))));
			expect(changed).not.toContain(true);
			// One of 60 such inserts takes 60 times 40 comparisons, more than an update gets.
			expect(admit(from(1100, null, (peer) => { for (let i = 0; i < 60; i++) peer.getText('u').insert(0, '-', { n: i }); }))).toBe(true);

			// The same behind a character, which the fast path for text leaves to the full check.
			const seed = from(2000, null, (peer) => peer.getText('anchored').insert(0, 'X'));
			admit(seed);
			for (let i = 0; i < 40; i++) admit(from(3000 + i, seed, (peer) => peer.getText('anchored').insert(1, String.fromCharCode(97 + i))));

			// And for one key of a map, where the last value in the list counts.
			for (let i = 0; i < 40; i++) admit(from(5000 - i, null, (peer) => peer.getMap('m').set('k', i)));

			const stored = new Y.Doc();
			Y.applyUpdate(stored, auth.diff('doc'));
			for (const doc of [stored, viewer]) {
				expect(doc.getText('t').length).toBe(500);
				for (const name of ['u', 'anchored']) expect(doc.getText(name).toString()).toBe(plain.getText(name).toString());
				expect(doc.getMap('m').get('k')).toBe(plain.getMap('m').get('k'));
			}
			stored.destroy();
		} finally {
			auth.destroy();
			plain.destroy();
			viewer.destroy();
		}
	});

	it.each([64, 65])('places a waiting insert once its gap closes across %i edits', async count => {
		const seed = new Y.Doc();
		const writer = new Y.Doc();
		const peer = new Y.Doc();
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		try {
			seed.clientID = 1;
			writer.clientID = 2;
			peer.clientID = 3;
			seed.getText('t').insert(0, 'ac');
			const initial = Y.encodeStateAsUpdate(seed);
			Y.applyUpdate(writer, initial);
			Y.applyUpdate(peer, initial);
			const gap = captureUpdate(writer, () => writer.getMap('meta').set('title', 1));
			const parked = captureUpdate(writer, () => writer.getText('t').insert(1, 'b'));
			const typing = captureUpdate(peer, () => {
				for (let i = 0; i < count; i++) peer.getText('t').insert(1, 'x');
			});
			await auth.acquire('t');
			const history = Y.mergeUpdates([initial, parked, typing]);
			expect(auth.admitUpdate('t', history, { source: 'cluster' }).applied).toBe(true);
			const { applied, bytes } = auth.admitUpdate('t', gap);
			expect(applied).toBe(true);
			// At 65 edits the comparisons run out and it goes out with its neighbours as anchors.
			const moved = Y.decodeUpdate(bytes).structs.find((st) => st.content instanceof Y.ContentString);
			expect([moved.origin.client, moved.rightOrigin.client]).toEqual(count === 64 ? [1, 1] : [1, 3]);
			for (const update of [typing, bytes]) Y.applyUpdate(seed, update);
			Y.applyUpdate(writer, typing);
			expect(seed.getText('t').toString()).toBe(writer.getText('t').toString());
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(seed));
		} finally {
			auth.destroy();
			peer.destroy();
			writer.destroy();
			seed.destroy();
		}
	});

	it.each(['text', 'array'])('accepts any number of %s inserts at one index in a single update', async kind => {
		const seed = new Y.Doc();
		const editor = new Y.Doc();
		const auth = createCrdtAuthority();
		const insert = (doc, index, value) => kind === 'text' ? doc.getText('t').insert(index, value) : doc.getArray('t').insert(index, [value]);
		try {
			seed.clientID = 1;
			editor.clientID = 2;
			insert(seed, 0, 'a');
			insert(seed, 1, 'b');
			const initial = Y.encodeStateAsUpdate(seed);
			Y.applyUpdate(editor, initial);
			const typed = captureUpdate(editor, () => editor.transact(() => {
				for (let i = 0; i < 1000; i++) insert(editor, 1, 'x');
			}));
			await auth.acquire('t');
			expect(auth.admitUpdate('t', initial).applied).toBe(true);
			expect(auth.admitUpdate('t', typed)).toMatchObject({ ok: true, applied: true });
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(editor));
		} finally {
			auth.destroy();
			editor.destroy();
			seed.destroy();
		}
	});

	it.each([[1, 1], [0, 1], [2, 1], [1, 100]])('places 1,000 inserts of one update at index %i next to %i of another editor', async (index, others) => {
		const seed = new Y.Doc();
		const other = new Y.Doc();
		const editor = new Y.Doc();
		const auth = createCrdtAuthority();
		try {
			seed.clientID = 1;
			other.clientID = 5;
			editor.clientID = 9;
			seed.getText('t').insert(0, 'ab');
			const initial = Y.encodeStateAsUpdate(seed);
			Y.applyUpdate(other, initial);
			Y.applyUpdate(editor, initial);
			const theirs = captureUpdate(other, () => other.transact(() => {
				for (let i = 0; i < others; i++) other.getText('t').insert(index, 'o');
			}));
			const typed = captureUpdate(editor, () => editor.transact(() => {
				for (let i = 0; i < 1000; i++) editor.getText('t').insert(index, 'x');
			}));
			await auth.acquire('t');
			expect(auth.admitUpdate('t', initial).applied).toBe(true);
			expect(auth.admitUpdate('t', theirs).applied).toBe(true);
			const { applied, bytes } = auth.admitUpdate('t', typed);
			expect(applied).toBe(true);
			expect(bytes === typed || Buffer.compare(bytes, typed) === 0).toBe(others === 1);
			for (const update of [theirs, bytes]) Y.applyUpdate(seed, update);
			Y.applyUpdate(editor, theirs);
			expect(editor.getText('t').toString()).toBe(seed.getText('t').toString());
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(seed));
		} finally {
			auth.destroy();
			editor.destroy();
			other.destroy();
			seed.destroy();
		}
	});

	describe.each([
		['a list', (doc) => doc.getArray('l'), (list, at, value) => list.insert(at, [value])],
		['a text', (doc) => doc.getText('t'), (text, at, value) => text.insert(at, String(value % 10))]
	])('entries that an editor added offline to %s past the comparison limit', (_, listOf, insert) => {
		/** @param {number[]} counts entries by others, by the editor, and by the editor under another client id */
		const setUp = async (at, [others, offline, second = 0], more = () => {}) => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const plain = new Y.Doc();
			const [other, editor, third] = [500, 900, 700].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
			const all = [other, editor, third];
			for (let i = 0; i < 20; i++) insert(listOf(other), i, i);
			for (const doc of [plain, editor, third]) Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
			auth.admitUpdate('t', Y.encodeStateAsUpdate(other));
			const before = Y.encodeStateVector(editor);
			for (let i = 0; i < others; i++) insert(listOf(other), at, i);
			more(listOf(other));
			for (let i = 0; i < offline; i++) insert(listOf(editor), at, i);
			editor.clientID = 300;
			for (let i = 0; i < second; i++) insert(listOf(editor), at, i);
			more(listOf(editor));
			editor.clientID = 900;
			/** What a client uploads goes to everybody as the authority changed it. */
			const upload = (doc, vector) => {
				const update = Y.encodeStateAsUpdate(doc, vector);
				Y.applyUpdate(plain, update);
				const { bytes } = auth.admitUpdate('t', update);
				for (const each of all) Y.applyUpdate(each, bytes);
			};
			upload(other, before);
			upload(editor, before);
			const expectSame = () => {
				const fresh = new Y.Doc();
				Y.applyUpdate(fresh, auth.diff('t'));
				const want = JSON.stringify(listOf(plain).toJSON());
				for (const doc of [fresh, ...all]) expect(JSON.stringify(listOf(doc).toJSON()) === want).toBe(true);
			};
			return { auth, all, upload, expectSame };
		};

		it.each([
			['17 at index 2', 2, [1000, 17]],
			['40 at index 1', 1, [1000, 40]],
			['1,000 at index 2', 2, [1000, 1000]],
			['16 and 10 under a lower client id', 2, [1000, 16, 10]],
			['130 at index 2, three in the middle and one at the end', 2, [130, 130], (list) => {
				for (const at of [135, 135, 135, list.length]) insert(list, at, 5);
			}]
		])('ends with the order of plain Yjs for everybody: %s', async (_name, at, counts, more) => {
			const { auth, expectSame } = await setUp(at, counts, more);
			expectSame();
			auth.destroy();
		});

		it('keeps it when all of them add more there at the same time', async () => {
			const { auth, all, upload, expectSame } = await setUp(2, [1000, 17]);
			for (let round = 0; round < 100; round++) {
				const vectors = all.map((doc) => Y.encodeStateVector(doc));
				for (const doc of all) insert(listOf(doc), 2, round);
				// The others apply it only after they wrote their own.
				all.forEach((doc, i) => upload(doc, vectors[i]));
			}
			expectSame();
			auth.destroy();
		});
	});

	it('accepts typing in front of a character written before the first sync', async () => {
		const other = new Y.Doc();
		const editor = new Y.Doc();
		const auth = createCrdtAuthority();
		try {
			other.clientID = 5;
			editor.clientID = 9;
			other.getText('t').insert(0, 'Hello');
			editor.getText('t').insert(0, '!');
			const theirs = Y.encodeStateAsUpdate(other);
			Y.applyUpdate(editor, theirs);
			for (let i = 0; i < 1000; i++) editor.getText('t').insert(5, 'x');
			await auth.acquire('t');
			expect(auth.admitUpdate('t', theirs).applied).toBe(true);
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(editor, Y.encodeStateVector(other)))).toMatchObject({ ok: true, applied: true });
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(editor));
		} finally {
			auth.destroy();
			editor.destroy();
			other.destroy();
		}
	});

	it('places rivals that each name a different insert of the same update as their neighbour', async () => {
		const count = 400;
		const chain = Array.from({ length: count }, (_, i) => i === 0 ? [1, 1] : [40, i - 1]);
		const rivals = Array.from({ length: count }, (_, i) => [40, count - 1 - i]);
		const update = new Uint8Array([2, ...insertsAfterFirst(80, 0, rivals), ...insertsAfterFirst(40, 0, chain), 0]);
		const seed = new Y.Doc();
		const auth = createCrdtAuthority();
		try {
			seed.clientID = 1;
			seed.getText('t').insert(0, 'ab');
			await auth.acquire('t');
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(seed)).applied).toBe(true);
			const { applied, bytes } = auth.admitUpdate('t', update);
			expect(applied).toBe(true);
			const plain = new Y.Doc();
			for (const known of [Y.encodeStateAsUpdate(seed), update]) Y.applyUpdate(plain, known);
			Y.applyUpdate(seed, bytes);
			expect(seed.getText('t').toString()).toBe(plain.getText('t').toString());
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(seed));
			plain.destroy();
		} finally {
			auth.destroy();
			seed.destroy();
		}
	});

	it('places an insert next to a waiting one inside a nested text', async () => {
		const author = new Y.Doc();
		const peer = new Y.Doc();
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		try {
			author.clientID = 1;
			peer.clientID = 2;
			const title = new Y.Text('ac');
			author.getMap('notes').set('title', title);
			const seed = Y.encodeStateAsUpdate(author);
			Y.applyUpdate(peer, seed);
			const earlier = captureUpdate(peer, () => peer.getMap('notes').set('author', 'team'));
			const waiting = captureUpdate(peer, () => peer.getMap('notes').get('title').insert(1, 'b'));
			const append = captureUpdate(author, () => title.insert(title.length, 'd'));
			const competing = captureUpdate(author, () => title.insert(1, 'x'));

			await auth.acquire('t');
			for (const bytes of [seed, waiting, append]) expect(auth.admitUpdate('t', bytes).applied).toBe(true);
			expect(auth.admitUpdate('t', competing)).toMatchObject({ applied: true, bytes: competing });
			expect(auth.admitUpdate('t', earlier).applied).toBe(true);
			for (const bytes of [append, competing]) Y.applyUpdate(peer, bytes);
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(peer));
		} finally {
			auth.destroy();
			peer.destroy();
			author.destroy();
		}
	});

	it('takes a two-character edit in front of 17,000 characters typed in turn', async () => {
		const editor = new Y.Doc();
		const text = editor.getText('t');
		for (let i = 0; i < 17000; i++) {
			editor.clientID = 1 + i % 2;
			text.insert(i, 'x');
		}
		const auth = createCrdtAuthority({ persist: { load: () => Y.encodeStateAsUpdate(editor) } });
		await auth.acquire('doc');
		try {
			const edit = captureUpdate(editor, () => {
				text.insert(5, 'b');
				text.insert(5, 'a');
			});
			const admitted = auth.admitUpdate('doc', edit);
			expect(admitted).toMatchObject({ ok: true, applied: true });
			expect(admitted.bytes).toEqual(edit);
			expect(auth.diff('doc')).toEqual(Y.encodeStateAsUpdate(editor));
		} finally {
			auth.destroy();
			editor.destroy();
		}
	});

	it('takes 300 inserts each of six people who wrote in the same text offline', async () => {
		let seed = 11;
		const below = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
		const base = new Y.Doc();
		base.clientID = 1;
		base.getText('t').insert(0, 'lorem ips '.repeat(40));
		const before = Y.encodeStateAsUpdate(base);
		const plain = new Y.Doc();
		Y.applyUpdate(plain, before);
		const auth = createCrdtAuthority();
		await auth.acquire('doc');
		try {
			auth.admitUpdate('doc', before);
			for (let person = 0; person < 6; person++) {
				const doc = new Y.Doc();
				doc.clientID = 10 + person;
				Y.applyUpdate(doc, before);
				for (let i = 0; i < 300; i++) doc.getText('t').insert(below(doc.getText('t').length), String.fromCharCode(65 + person));
				const upload = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(base));
				expect(auth.admitUpdate('doc', upload)).toMatchObject({ ok: true, applied: true });
				Y.applyUpdate(plain, upload);
				doc.destroy();
			}
			expect(auth.diff('doc')).toEqual(Y.encodeStateAsUpdate(plain));
		} finally {
			auth.destroy();
			plain.destroy();
			base.destroy();
		}
	});

	it('takes the rest of a word it holds the first letter of, at the strictest limit', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		await auth.acquire('doc');
		const words = [[1, 'ab'], [2, 'xy']].map(([clientID, word]) => {
			const doc = Object.assign(new Y.Doc(), { clientID });
			doc.getText('t').insert(0, word[0]);
			const first = Y.encodeStateAsUpdate(doc);
			doc.getText('t').insert(1, word[1]);
			return [first, Y.encodeStateAsUpdate(doc)];
		});
		try {
			for (const [first] of words) expect(auth.admitUpdate('doc', first)).toMatchObject({ applied: true });
			expect(auth.admitUpdate('doc', Y.mergeUpdates(words.map(([, all]) => all)))).toMatchObject({ applied: true });
			const loaded = new Y.Doc();
			Y.applyUpdate(loaded, auth.diff('doc'));
			expect(loaded.getText('t').toString()).toBe('abxy');
		} finally {
			auth.destroy();
		}
	});

	it('admits a row added offline at the top while hundreds of rows were added there', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('doc');
		for (const [offlineClient, onlineClient] of [[1, 2], [4, 3]]) {
			const online = new Y.Doc();
			const offline = new Y.Doc();
			online.clientID = onlineClient;
			offline.clientID = offlineClient;
			const name = 'rows' + offlineClient;
			try {
				const admit = (u, origin) => {
					if (origin === 'remote') return;
					expect(auth.admitUpdate('doc', u)).toMatchObject({ applied: true, code: null });
				};
				online.on('update', admit);
				online.getArray(name).insert(0, ['first']);
				Y.applyUpdate(offline, auth.diff('doc'));
				const row = captureUpdate(offline, () => offline.getArray(name).insert(0, ['offline']));
				for (let i = 0; i < 1000; i++) online.getArray(name).insert(0, [i]);
				const res = auth.admitUpdate('doc', row);
				expect(res).toMatchObject({ applied: true, code: null });
				Y.applyUpdate(online, res.bytes, 'remote');
				Y.applyUpdate(offline, auth.diff('doc'));
				// The editor that sent it shows it in the same place.
				expect(offline.getArray(name).toJSON()).toEqual(online.getArray(name).toJSON());
				expect(online.getArray(name).length).toBe(1002);
			} finally {
				online.destroy();
				offline.destroy();
			}
		}
		auth.destroy();
	});

	it('allows legitimate sequential appends, prepends, middle inserts, and explicit opt-out without false positives', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 16 });
		await auth.acquire('doc');
		try {
			const editor = new Y.Doc();
			editor.clientID = 77;
			const text = editor.getText('body');
			// 100 sequential appends, 100 sequential prepends, 50 middle inserts (all > 16!).
			for (let i = 0; i < 100; i++) {
				const u = captureUpdate(editor, () => { text.insert(text.length, 'a'); });
				expect(auth.admitUpdate('doc', u)).toMatchObject({ ok: true, applied: true });
			}
			for (let i = 0; i < 100; i++) {
				const u = captureUpdate(editor, () => { text.insert(0, 'p'); });
				expect(auth.admitUpdate('doc', u)).toMatchObject({ ok: true, applied: true });
			}
			for (let i = 0; i < 50; i++) {
				const u = captureUpdate(editor, () => { text.insert(Math.floor(text.length / 2), 'm'); });
				expect(auth.admitUpdate('doc', u)).toMatchObject({ ok: true, applied: true });
			}
			editor.destroy();
		} finally {
			auth.destroy();
		}

		// maxUpdateStructs is off by default, so a paste of thousands of rows goes through in one update.
		const open = createCrdtAuthority();
		await open.acquire('doc');
		const paste = new Y.Doc();
		const rows = captureUpdate(paste, () => {
			paste.getArray('rows').insert(0, Array.from({ length: 1000 }, (_, i) => new Y.Map([['id', i], ['title', 'row'], ['done', false], ['tag', null]])));
		});
		expect(Y.decodeUpdate(rows).structs.length).toBe(5000);
		expect(open.admitUpdate('doc', rows)).toMatchObject({ ok: true, applied: true });
		paste.destroy();
		open.destroy();

		// Set, it applies to clients and not to the cluster.
		const structCapped = createCrdtAuthority({ maxUpdateStructs: 10, maxSamePositionInserts: Infinity });
		await structCapped.acquire('doc');
		try {
			for (const [structs, first] of [[12, 10], [60, 100]]) {
				const big = buildSamePositionBomb(structs, first, 's');
				const refused = { ok: false, applied: false, code: 'UPDATE_TOO_COMPLEX', limit: 10 };
				expect(structCapped.admitUpdate('doc', big)).toMatchObject(refused);
				expect(structCapped.admitUpdate('doc', big, { source: 'cluster' })).toMatchObject({ ok: true, applied: true });
				// Each source gets the answer it got before, also for bytes the other one sent again.
				expect(structCapped.admitUpdate('doc', big)).toMatchObject(refused);
				expect(structCapped.admitUpdate('doc', big, { source: 'cluster' })).toMatchObject({ ok: true, code: 'DUPLICATE' });
				expect(structCapped.admitUpdate('doc', big)).toMatchObject(refused);
			}
		} finally {
			structCapped.destroy();
		}
	});

	it('counts a root name with a BOM on its own, and places deleted and interleaved crowds', async () => {
		// 1. Leading UTF-8 BOM root names must not collide with non-BOM roots to double maxRootTypes.
		const bomAuth = createCrdtAuthority({ maxRootTypes: 4 });
		await bomAuth.acquire('doc');
		try {
			const plain = buildRootTypesUpdate(4, 0, 1);
			expect(bomAuth.admitUpdate('doc', plain)).toMatchObject({ ok: true, applied: true });

			const bomDoc = new Y.Doc();
			bomDoc.clientID = 2;
			bomDoc.getText('\uFEFFr-0').insert(0, 'x');
			const bomBytes = Y.encodeStateAsUpdate(bomDoc);
			bomDoc.destroy();
			expect(bomAuth.admitUpdate('doc', bomBytes)).toMatchObject({
				ok: false,
				applied: false,
				code: 'ROOT_TYPES_LIMIT_EXCEEDED',
				limit: 4,
				actual: 5
			});
		} finally {
			bomAuth.destroy();
		}

		// 2. Items whose content is gone already still take a place each.
		const delAuth = createCrdtAuthority({ maxSamePositionInserts: 16 });
		await delAuth.acquire('doc');
		try {
			const buildDeletedBomb = (count, startClient) => {
				const updates = [];
				for (let i = 0; i < count; i++) {
					const peer = new Y.Doc();
					peer.clientID = startClient + i;
					const t = peer.getText('d');
					t.insert(0, 'x');
					t.delete(0, 1);
					updates.push(Y.encodeStateAsUpdate(peer));
					peer.destroy();
				}
				return Y.mergeUpdates(updates);
			};
			expect(delAuth.admitUpdate('doc', buildDeletedBomb(20, 1))).toMatchObject({ ok: true, applied: true });
			for (let i = 0; i < 20; i++) {
				expect(delAuth.admitUpdate('doc', buildDeletedBomb(1, 100 + i))).toMatchObject({ ok: true, applied: true });
			}
			const replica = new Y.Doc();
			Y.applyUpdate(replica, delAuth.diff('doc'));
			expect(replica.store.pendingStructs).toBeNull();
			expect(replica.store.clients.size).toBe(40);
			replica.destroy();
		} finally {
			delAuth.destroy();
		}

		// 3. Items without a left anchor in front of four others, all in one frame.
		const interleaveAuth = createCrdtAuthority({ maxSamePositionInserts: 16 });
		await interleaveAuth.acquire('doc');
		try {
			const baseDoc = new Y.Doc();
			baseDoc.clientID = 1;
			const anchors = [];
			for (let i = 0; i < 4; i++) {
				const peer = new Y.Doc();
				peer.clientID = 10 + i;
				peer.getText('t').insert(0, String(i));
				const u = Y.encodeStateAsUpdate(peer);
				anchors.push(u);
				Y.applyUpdate(baseDoc, u);
				peer.destroy();
			}
			const baseSnap = Y.encodeStateAsUpdate(baseDoc);
			baseDoc.destroy();
			expect(interleaveAuth.admitUpdate('doc', baseSnap)).toMatchObject({ ok: true, applied: true });

			// Craft 20 items in one frame (5 per distinct rightOrigin, all with origin=null).
			const parts = [];
			let cid = 1000;
			for (let r = 0; r < 4; r++) {
				for (let k = 0; k < 5; k++) {
					const p = new Y.Doc();
					p.clientID = cid++;
					Y.applyUpdate(p, anchors[r]);
					parts.push(captureUpdate(p, () => { p.getText('t').insert(0, 'x'); }));
					p.destroy();
				}
			}
			const interleaved = Y.mergeUpdates(parts);
			expect(interleaveAuth.admitUpdate('doc', interleaved)).toMatchObject({ ok: true, applied: true });
			const replica = new Y.Doc();
			Y.applyUpdate(replica, interleaveAuth.diff('doc'));
			const plain = new Y.Doc();
			for (const u of [baseSnap, interleaved]) Y.applyUpdate(plain, u);
			expect(replica.getText('t').toString()).toBe(plain.getText('t').toString());
			replica.destroy();
			plain.destroy();
		} finally {
			interleaveAuth.destroy();
		}
	});

	it('admits multi-struct batch pastes, batch prepends, and gc:false map overwrites without false positives', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 16, gc: false });
		await auth.acquire('doc');
		try {
			const editor = new Y.Doc({ gc: false });
			editor.clientID = 1;
			const arr = editor.getArray('items');
			const seedArr = captureUpdate(editor, () => {
				for (let i = 0; i < 500; i++) arr.push([new Y.Map()]);
			});
			expect(auth.admitUpdate('doc', seedArr)).toMatchObject({ ok: true, applied: true });

			// Paste 25 non-merging Y.Map structs in ONE transaction into a 500-item Y.Array.
			const batchPaste = captureUpdate(editor, () => {
				for (let i = 0; i < 25; i++) arr.push([new Y.Map()]);
			});
			expect(auth.admitUpdate('doc', batchPaste)).toMatchObject({ ok: true, applied: true });

			// Seed 500-item Y.Text and batch-prepend 25 chars in ONE transaction.
			const text = editor.getText('text');
			const seedText = captureUpdate(editor, () => {
				for (let i = 0; i < 500; i++) text.insert(0, 'a');
			});
			expect(auth.admitUpdate('doc', seedText)).toMatchObject({ ok: true, applied: true });
			const batchPrepend = captureUpdate(editor, () => {
				for (let i = 0; i < 25; i++) text.insert(0, 'p');
			});
			expect(auth.admitUpdate('doc', batchPrepend)).toMatchObject({ ok: true, applied: true });

			// Seed 200 historical gc:false Y.Map overwrites, then overwrite 50 times in ONE transaction.
			const map = editor.getMap('m');
			const seedMap = captureUpdate(editor, () => {
				for (let i = 0; i < 200; i++) map.set('k', i);
			});
			expect(auth.admitUpdate('doc', seedMap)).toMatchObject({ ok: true, applied: true });
			const batchOverwrite = captureUpdate(editor, () => {
				for (let i = 0; i < 50; i++) map.set('k', 200 + i);
			});
			expect(auth.admitUpdate('doc', batchOverwrite)).toMatchObject({ ok: true, applied: true });
			editor.destroy();
		} finally {
			auth.destroy();
		}
	});

	it('takes at most 1,024 subdocuments from clients, and opens a stored document with more', async () => {
		const editor = Object.assign(new Y.Doc(), { clientID: 7 });
		/** @type {Uint8Array[]} */
		const updates = [];
		editor.on('update', (u) => updates.push(u));
		const add = (count) => editor.transact(() => { for (let i = 0; i < count; i++) editor.getArray('a').push([new Y.Doc({ guid: 'd' })]); });
		add(1023);
		const almost = Y.encodeStateAsUpdate(editor);
		add(1);
		add(1);
		const [, last, above] = updates.splice(0);
		const refused = { ok: false, applied: false, code: 'UPDATE_TOO_COMPLEX', limit: 1024, actual: 1025 };
		const auth = createCrdtAuthority({ persist: { load: (topic) => topic === 'stored' ? Y.encodeStateAsUpdate(editor) : almost, store: () => {} } });
		try {
			await auth.acquire('t');
			expect(auth.admitUpdate('t', last)).toMatchObject({ applied: true });
			expect(auth.admitUpdate('t', above)).toMatchObject(refused);
			// An editor that uploads all it has is only charged for what is new.
			expect(auth.admitUpdate('t', Y.mergeUpdates([almost, last]))).toMatchObject({ code: 'DUPLICATE' });
			// Deleting one makes room, and another instance is not limited.
			const other = Object.assign(new Y.Doc(), { clientID: 8 });
			Y.applyUpdate(other, auth.diff('t'));
			other.getArray('a').delete(0, 1);
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(other))).toMatchObject({ applied: true });
			expect(auth.admitUpdate('t', above)).toMatchObject({ applied: true });
			other.getArray('a').push([new Y.Doc({ guid: 'd' })]);
			const relayed = Y.encodeStateAsUpdate(other);
			expect(auth.admitUpdate('t', relayed)).toMatchObject(refused);
			expect(auth.admitUpdate('t', relayed, { source: 'cluster' })).toMatchObject({ applied: true });

			await auth.acquire('stored');
			editor.getText('t').insert(0, 'typed');
			add(1);
			const [typed, more] = updates;
			expect(auth.admitUpdate('stored', typed)).toMatchObject({ applied: true });
			expect(auth.admitUpdate('stored', more)).toMatchObject({ ...refused, actual: 1026 });
		} finally {
			auth.destroy();
		}
	});

	it('looks up the root of each item in one step for a sync and a save, and none for an update', async () => {
		const roots = 1024;
		const keys = 60_000;
		const editor = Object.assign(new Y.Doc(), { clientID: 7 });
		// The editor has the large map first, so its own Yjs finds it at once. The authority gets it last.
		const large = editor.getMap('large');
		const updates = [];
		editor.on('update', (u) => updates.push(u));
		editor.transact(() => { for (let i = 1; i < roots; i++) editor.getText('small' + i).insert(0, '.'); });
		for (let i = 0; i < keys; i += 4000) editor.transact(() => { for (let k = i; k < i + 4000; k++) large.set(k.toString(36), 1); });
		const built = updates.splice(0);
		const saved = [];
		const auth = createCrdtAuthority({
			persist: { load: async () => null, store: async (_topic, bytes) => { saved.push(bytes); } }
		});
		// Yjs finds the name of a root by walking the root types with Map.entries().
		let lookups = 0;
		const entries = Map.prototype.entries;
		const count = async (work) => {
			lookups = 0;
			Map.prototype.entries = function () {
				const iterator = entries.call(this);
				const next = iterator.next.bind(iterator);
				iterator.next = () => { lookups++; return next(); };
				return iterator;
			};
			try { await work(); } finally { Map.prototype.entries = entries; }
			return lookups;
		};
		const encode = keys + 4 * roots;
		const sameAsEditor = (bytes) => Buffer.compare(bytes, Y.encodeStateAsUpdate(editor)) === 0;
		await auth.acquire('bounded');
		try {
			for (const update of built) expect(await count(() => expect(auth.admitUpdate('bounded', update).applied).toBe(true))).toBeLessThan(10);
			expect(await count(() => expect(auth.admitUpdate('bounded', built[1].slice()).code).toBe('DUPLICATE'))).toBe(0);
			let full;
			const sync = await count(() => { full = auth.diff('bounded', new Uint8Array([0])); });
			expect(sameAsEditor(full)).toBe(true);
			// The first sync also measures the whole document.
			expect(sync).toBeGreaterThanOrEqual(keys);
			expect(sync).toBeLessThanOrEqual(2 * encode);
			expect(await count(() => auth.persistNow('bounded'))).toBeLessThanOrEqual(encode);
			expect(saved.map(sameAsEditor)).toEqual([true]);
			large.set('sub', new Y.Doc({ guid: 'sub' }));
			expect(await count(() => expect(auth.admitUpdate('bounded', updates[0]).applied).toBe(true))).toBeLessThan(10);
			expect(sameAsEditor(auth.diff('bounded'))).toBe(true);
		} finally {
			auth.destroy();
			editor.destroy();
		}
	}, 20_000);

	it('blocks covered-struct root-type injection combined with an uncovered struct', async () => {
		const auth = createCrdtAuthority({ maxRootTypes: 4 });
		await auth.acquire('hybrid');
		try {
			// Advance client 1 to clock 6 on 1 benign root.
			const seed = new Y.Doc();
			seed.clientID = 1;
			seed.getText('ok').insert(0, 'abcdef');
			expect(auth.admitUpdate('hybrid', Y.encodeStateAsUpdate(seed))).toMatchObject({ ok: true, applied: true });
			seed.destroy();

			// Craft an update where client 1 has 6 covered structs (clock 0..5) naming 6 distinct
			// brand-new roots PLUS 1 uncovered struct (clock 6) so the frame is NOT a pure no-op.
			const crafted = new Y.Doc();
			crafted.clientID = 1;
			for (let i = 0; i < 6; i++) {
				crafted.getText('evil_' + i).insert(0, 'x');
			}
			crafted.getText('ok').insert(0, 'z');
			const hybridUpdate = Y.encodeStateAsUpdate(crafted);
			crafted.destroy();

			const refused = auth.admitUpdate('hybrid', hybridUpdate);
			expect(refused).toMatchObject({
				ok: false,
				applied: false,
				code: 'ROOT_TYPES_LIMIT_EXCEEDED',
				limit: 4
			});
			// Replica must still hold only the single original root.
			const checkDoc = new Y.Doc();
			Y.applyUpdate(checkDoc, auth.diff('hybrid', new Uint8Array([0])));
			expect(checkDoc.share.size).toBe(1);
			checkDoc.destroy();
		} finally {
			auth.destroy();
		}
	});

	it('counts a root named only by known structs once the update can change the document', async () => {
		const update = (name, remove = false) => {
			const doc = new Y.Doc();
			doc.clientID = 5;
			doc.getText(name).insert(0, 'ab');
			if (remove) doc.getText(name).delete(0, 1);
			const bytes = Y.encodeStateAsUpdate(doc);
			doc.destroy();
			return bytes;
		};
		const auth = createCrdtAuthority({ maxRootTypes: 1 });
		await auth.acquire('doc');
		try {
			expect(auth.admitUpdate('doc', update('title'))).toMatchObject({ applied: true });
			const before = auth.diff('doc', new Uint8Array([0]));
			expect(auth.admitUpdate('doc', update('other'))).toMatchObject({ ok: true, code: 'DUPLICATE' });
			// Its delete could still change the document, and applying it would create the root.
			expect(auth.admitUpdate('doc', update('other', true))).toMatchObject({
				applied: false, code: 'ROOT_TYPES_LIMIT_EXCEEDED', limit: 1, actual: 2
			});
			expect(auth.diff('doc', new Uint8Array([0]))).toEqual(before);
			expect(auth.admitUpdate('doc', update('title', true))).toMatchObject({ applied: true });
		} finally {
			auth.destroy();
		}
	});

	it('opens a stored document and takes a relayed update with hundreds of inserts that name neighbours out of order', async () => {
		const doc = new Y.Doc();
		doc.clientID = 1;
		doc.getText('t').insert(0, 'a'.repeat(1000));
		const base = Y.encodeStateAsUpdate(doc);
		const inserts = Uint8Array.from([1, ...insertsAfterFirst(7, 0, Array.from({ length: 400 }, (_, i) => [1, 2 + i])), 0]);
		Y.applyUpdate(doc, inserts);
		const stored = Y.encodeStateAsUpdate(doc);
		const auth = createCrdtAuthority({ persist: { load: (topic) => topic === 'stored' ? stored : base, store: () => {} } });
		const textOf = (...updates) => {
			const reader = new Y.Doc();
			for (const u of updates) Y.applyUpdate(reader, u);
			return reader.getText('t').toString();
		};
		try {
			await auth.acquire('stored');
			expect(textOf(auth.diff('stored'))).toHaveLength(1400);
			await auth.acquire('relayed');
			const relayed = auth.admitUpdate('relayed', inserts, { source: 'cluster' });
			expect(relayed).toMatchObject({ applied: true });
			expect(textOf(auth.diff('relayed'))).toHaveLength(1400);
			expect(textOf(base, relayed.bytes)).toBe(textOf(auth.diff('relayed')));
		} finally {
			auth.destroy();
		}
	});

	describe('what Yjs copies for an update', () => {
		const limit = 2 ** 28;
		const numbers = (length) => Array.from({ length }, (_, i) => i % 100);
		/** A run of values in one item. @param {number} length */
		const runOf = (length) => {
			const doc = new Y.Doc();
			doc.clientID = 5;
			doc.getArray('a').insert(0, numbers(length));
			return Y.encodeStateAsUpdate(doc);
		};
		/** @param {Uint8Array} base @param {number} clientID @param {(a: Y.Array<any>) => void} fn */
		const editOf = (base, clientID, fn) => {
			const doc = new Y.Doc();
			doc.clientID = clientID;
			Y.applyUpdate(doc, base);
			return captureUpdate(doc, () => fn(doc.getArray('a')));
		};
		/** Values pushed one by one, each in an update of its own. @param {number} count */
		const pushes = (count) => {
			const doc = new Y.Doc();
			doc.clientID = 6;
			const updates = [];
			doc.on('update', (u) => updates.push(u));
			for (let i = 0; i < count; i++) doc.getArray('a').push([i % 100]);
			return updates;
		};
		/** An update that only deletes single units of client 5. @param {number[]} clocks */
		const deletesAt = (clocks) => {
			const bytes = [0, 1, 5];
			const varUint = (n) => { for (; n > 127; n >>>= 7) bytes.push((n & 127) | 128); bytes.push(n); };
			varUint(clocks.length);
			for (const clock of clocks) { varUint(clock); bytes.push(1); }
			return Uint8Array.from(bytes);
		};
		/**
		 * Containers of client 7, each between two units.
		 * @param {Array<[[number, number] | null, [number, number] | null]>} anchors
		 */
		const itemsBetween = (anchors) => {
			const bytes = [1];
			const varUint = (n) => { for (; n > 127; n >>>= 7) bytes.push((n & 127) | 128); bytes.push(n); };
			varUint(anchors.length);
			bytes.push(7, 0);
			for (const [left, right] of anchors) {
				bytes.push(7 | (left ? 128 : 0) | (right ? 64 : 0));
				for (const id of [left, right]) if (id) id.forEach(varUint);
				bytes.push(1);
			}
			return Uint8Array.from([...bytes, 0]);
		};
		/** How many values and characters Yjs really copies meanwhile. @param {() => void} fn */
		const copiesIn = (fn) => {
			const anyProto = Y.ContentAny.prototype;
			const textProto = Y.ContentString.prototype;
			const { splice, mergeWith } = anyProto;
			const cutText = textProto.splice;
			let copied = 0;
			anyProto.splice = function (offset) { copied += this.arr.length; return splice.call(this, offset); };
			anyProto.mergeWith = function (right) { copied += this.arr.length + right.arr.length; return mergeWith.call(this, right); };
			textProto.splice = function (offset) {
				const right = cutText.call(this, offset);
				if (right.str.startsWith('\ufffd')) copied += right.str.length;
				return right;
			};
			try {
				fn();
			} finally {
				Object.assign(anyProto, { splice, mergeWith });
				textProto.splice = cutText;
			}
			return copied;
		};
		/** The same for an update a browser applies. @param {Uint8Array[]} before @param {Uint8Array} update */
		const copiedBy = (before, update) => {
			const doc = new Y.Doc();
			for (const u of before) Y.applyUpdate(doc, u);
			return copiesIn(() => Y.applyUpdate(doc, update));
		};

		const run = runOf(2000);
		const places = Array.from({ length: 400 }, (_, i) => 1 + 4 * i);
		const gone = (() => {
			const doc = new Y.Doc();
			doc.clientID = 6;
			doc.getArray('b').insert(0, [new Y.Map([['k', 1]])]);
			doc.getArray('b').delete(0);
			return Y.encodeStateAsUpdate(doc);
		})();
		const emoji = (() => {
			const doc = new Y.Doc();
			doc.clientID = 5;
			doc.getText('t').insert(0, '\u{1f600}'.repeat(2000));
			return Y.encodeStateAsUpdate(doc);
		})();
		// One item with 2,000 values for the key "k" of the root "a".
		const keyed = Uint8Array.from([1, 1, 5, 0, 8 | 32, 1, 1, 97, 1, 107, 0xd0, 0x0f, ...Array(2000).fill(126), 0]);
		const singlesBeforeRun = (() => {
			const doc = new Y.Doc();
			doc.clientID = 6;
			const updates = [];
			doc.on('update', (u) => updates.push(u));
			for (let i = 0; i < 100; i++) doc.getArray('a').push([i]);
			doc.getArray('a').push(numbers(4000));
			return Y.mergeUpdates(updates);
		})();

		it.each([
			['deletes all over a run', [run], deletesAt(places)],
			['inserts all over a run', [run], itemsBetween(places.map((at) => [[5, at], [5, at + 1]]))],
			['inserts all over a run, the last place first', [run], itemsBetween(places.slice(200).toReversed().map((at) => [[5, at], [5, at + 1]]))],
			['values replaced all over a run', [run], editOf(run, 7, (a) => { for (const at of places) { a.delete(at); a.insert(at, [7]); } })],
			['a run together with deletes all over it', [], Y.mergeUpdates([run, deletesAt(places)])],
			['a run after the deletes for it', [deletesAt(places)], run],
			['inserts beside a run that name a deleted neighbour', [run, gone], itemsBetween(places.map((at) => [[5, at], [6, 1]]))],
			['inserts at the start of a run that name neighbours all over it', [run], itemsBetween(places.slice(0, 90).map((at) => [[5, 0], [5, at + 1]]))],
			['inserts all over the values of a map key', [], Y.mergeUpdates([keyed, itemsBetween(places.map((at) => [[5, at], null]))])],
			['deletes that cut characters of a text in two', [emoji], deletesAt(places)]
		])('counts and limits %s', async (_, before, update) => {
			const copied = copiedBy(before, update);
			expect(copied).toBeGreaterThan(50_000);
			/** @type {any} */
			let refused;
			for (const options of [{ maxUpdateCopies: 1 }, { maxUpdateCopies: Infinity }]) {
				const auth = createCrdtAuthority(options);
				try {
					for (const topic of ['client', 'cluster']) {
						await auth.acquire(topic);
						for (const u of before) expect(auth.admitUpdate(topic, u)).toMatchObject({ applied: true });
					}
					const state = auth.diff('client');
					const result = auth.admitUpdate('client', update);
					if (refused === undefined) {
						refused = result;
						expect(refused).toMatchObject({ ok: false, applied: false, code: 'UPDATE_TOO_COMPLEX', limit: 1 });
						expect(refused.actual).toBeGreaterThanOrEqual(copied);
						expect(refused.actual).toBeLessThan(copied * 12);
						expect(auth.diff('client')).toEqual(state);
						expect(auth.admitUpdate('cluster', update, { source: 'cluster' })).toMatchObject({ applied: true });
					} else {
						expect(result).toMatchObject({ applied: true });
					}
				} finally {
					auth.destroy();
				}
			}
			const exact = createCrdtAuthority({ maxUpdateCopies: refused.actual });
			await exact.acquire('t');
			for (const u of before) exact.admitUpdate('t', u);
			expect(exact.admitUpdate('t', update)).toMatchObject({ applied: true });
			exact.destroy();
		});

		it.each([
			['deletes relayed for a run', [run], deletesAt(places)],
			['a run relayed for the deletes before it', [deletesAt(places)], run],
			['inserts relayed for a run', [run], itemsBetween(places.map((at) => [[5, at], [5, at + 1]]))]
		])('cuts a run in halves for %s', async (_, before, update) => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			try {
				const plain = new Y.Doc();
				for (const u of [...before, update]) Y.applyUpdate(plain, u);
				for (const u of before) expect(auth.admitUpdate('t', u)).toMatchObject({ applied: true });
				expect(copiedBy(before, update)).toBeGreaterThan(400_000);
				// 800 places need ten rounds of halves, 2,000 values each.
				expect(copiesIn(() => expect(auth.admitUpdate('t', update, { source: 'cluster' })).toMatchObject({ applied: true }))).toBeLessThan(25_000);
				expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(plain));
			} finally {
				auth.destroy();
			}
		});

		/** 400 values of client 7 behind each other. All but the first name the unit before the run as their right neighbour, or none. */
		const outOfOrder = (() => {
			const bytes = [1, 144, 3, 7, 0, 8 | 192, 5, 0, 5, 1, 1, 126];
			const varUint = (n) => { for (; n > 127; n >>>= 7) bytes.push((n & 127) | 128); bytes.push(n); };
			for (let i = 1; i < 400; i++) {
				bytes.push(8 | (i % 2 ? 192 : 128), 7);
				varUint(i - 1);
				bytes.push(...(i % 2 ? [5, 0] : []), 1, 126);
			}
			return Uint8Array.from([...bytes, 0]);
		})();

		it('joins values that only make up a run with the anchors they get', async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			try {
				auth.admitUpdate('t', run);
				const { applied, bytes } = auth.admitUpdate('t', outOfOrder);
				expect(applied).toBe(true);
				expect(Y.decodeUpdate(bytes).structs).toHaveLength(1);
				const viewer = new Y.Doc();
				for (const u of [run, bytes]) Y.applyUpdate(viewer, u);
				expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(viewer));
				expect(viewer.getArray('a').length).toBe(2400);
			} finally {
				auth.destroy();
			}
		});

		it.each([
			['values added one by one', Y.mergeUpdates(pushes(400))],
			['single values before a long run', singlesBeforeRun],
			['a run others insert into', Y.mergeUpdates([run, itemsBetween(places.map((at) => [[5, at], [5, at + 1]]))])]
		])('sends %s in the parts they end up in', async (_, update) => {
			expect(copiedBy([], update)).toBeGreaterThan(50_000);
			const auth = createCrdtAuthority({ maxUpdateCopies: 1 });
			await auth.acquire('t');
			try {
				let sent;
				expect(copiesIn(() => { sent = auth.admitUpdate('t', update); })).toBe(0);
				expect(sent).toMatchObject({ applied: true });
				expect(copiedBy([], sent.bytes)).toBe(0);
				const plain = new Y.Doc();
				Y.applyUpdate(plain, update);
				expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(plain));
			} finally {
				auth.destroy();
			}
		});

		it('ends with the document of plain Yjs whatever parts the runs of an update are sent in', async () => {
			for (let seed = 1; seed <= 40; seed++) {
				let state = seed;
				const random = (n) => (state = (state * 48271) % 2147483647) % n;
				const auth = createCrdtAuthority();
				await auth.acquire('t');
				try {
					const plain = new Y.Doc();
					const viewer = new Y.Doc();
					const editors = [11, 5, 900].map((id) => Object.assign(new Y.Doc(), { clientID: id }));
					for (let round = 0; round < 3; round++) {
						const sent = editors.flatMap((doc) => {
							const updates = [];
							const collect = (u) => updates.push(u);
							doc.on('update', collect);
							const list = doc.getArray('a');
							for (let i = 0; i < 40; i++) {
								const kind = random(10);
								if (kind < 2) list.insert(random(list.length + 1), numbers(1 + random(50)));
								else if (kind < 6) list.push([i]);
								else if (kind < 8) list.insert(random(list.length + 1), [new Y.Map()]);
								else if (list.length > 0) list.delete(random(list.length), 1);
							}
							doc.off('update', collect);
							return updates;
						});
						const upload = Y.mergeUpdates(sent);
						const { applied, bytes } = auth.admitUpdate('t', upload);
						expect(applied).toBe(true);
						Y.applyUpdate(plain, upload);
						Y.applyUpdate(viewer, bytes);
						const all = Y.encodeStateAsUpdate(plain);
						expect(Buffer.compare(auth.diff('t'), all), `seed ${seed}`).toBe(0);
						expect(Buffer.compare(Y.encodeStateAsUpdate(viewer), all), `seed ${seed}`).toBe(0);
						for (const doc of editors) Y.applyUpdate(doc, all);
					}
				} finally {
					auth.destroy();
				}
			}
		});

		it('limits updates that move thousands of structs over and over', async () => {
			const auth = createCrdtAuthority({ maxUpdateCopies: 100_000 });
			await auth.acquire('t');
			try {
				const doc = new Y.Doc();
				doc.clientID = 5;
				doc.getText('t').insert(0, 'a'.repeat(1601));
				expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(doc))).toMatchObject({ applied: true });
				expect(auth.admitUpdate('t', deletesAt(places))).toMatchObject({ applied: true });
				await auth.acquire('u');
				doc.getArray('a').insert(0, Array.from({ length: 4000 }, () => new Y.Map()));
				expect(auth.admitUpdate('u', Y.encodeStateAsUpdate(doc))).toMatchObject({ applied: true });
				expect(auth.admitUpdate('u', deletesAt(places))).toMatchObject({ code: 'UPDATE_TOO_COMPLEX', limit: 100_000 });
			} finally {
				auth.destroy();
			}
		});

		it.each([
			['deletes in a text', (text) => { for (let i = 0; i < 3000; i++) text.delete(1 + 2 * i, 1); }],
			['inserts in a text', (text) => { for (let i = 0; i < 3000; i++) text.insert(1 + 4 * i, '-'); }],
			['deletes in a run of values', (_, run) => { for (let i = 0; i < 3000; i++) run.delete(1 + 2 * i, 1); }],
			['deletes beside deleted items', (_, __, mixed) => { for (let i = 0; i < 3000; i++) mixed.delete(i, 1); }]
		])('does not move the later items of a client for each of its places: %s', async (_, edit) => {
			const parts = (doc) => [doc.getText('t'), doc.getArray('a'), doc.getArray('mixed')];
			const editor = Object.assign(new Y.Doc(), { clientID: 5 });
			const [text, run, mixed] = parts(editor);
			editor.transact(() => {
				text.insert(0, 'x'.repeat(15_000));
				run.push(numbers(15_000));
				for (let i = 0; i < 3000; i++) mixed.push([new Y.Map(), i, new Y.Map()]);
			});
			editor.transact(() => { for (let i = 0; i < 3000; i++) mixed.delete(2 * i, 1); });
			const base = Y.encodeStateAsUpdate(editor);
			const [plain, other] = [6, 7].map((clientID) => { const doc = Object.assign(new Y.Doc(), { clientID }); Y.applyUpdate(doc, base); return doc; });
			/** @type {Uint8Array | null} */
			let update = null;
			other.once('update', (u) => { update = u; });
			other.transact(() => edit(...parts(other)));
			const { splice } = Array.prototype;
			let moved = 0;
			const countMoves = (fn) => {
				moved = 0;
				Array.prototype.splice = function (...args) { moved += this.length - args[0]; return splice.apply(this, args); };
				try { fn(); } finally { Array.prototype.splice = splice; }
				return moved;
			};
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			try {
				auth.admitUpdate('t', base);
				expect(countMoves(() => Y.applyUpdate(plain, update))).toBeGreaterThan(5_000_000);
				expect(countMoves(() => expect(auth.admitUpdate('t', update, { source: 'cluster' })).toMatchObject({ applied: true }))).toBeLessThan(500_000);
				expect(Buffer.compare(auth.diff('t'), Y.encodeStateAsUpdate(plain))).toBe(0);
			} finally {
				auth.destroy();
			}
		});

		it('takes edits at thousands of places by default', async () => {
			const auth = createCrdtAuthority();
			try {
				for (const [topic, length, answer] of [
					['fits', 23_000, { applied: true }],
					['above', 24_000, { ok: false, code: 'UPDATE_TOO_COMPLEX', limit }]
				]) {
					await auth.acquire(topic);
					expect(auth.admitUpdate(topic, runOf(length))).toMatchObject({ applied: true });
					expect(auth.admitUpdate(topic, deletesAt(Array.from({ length: length >> 1 }, (_, i) => i * 2)))).toMatchObject(answer);
				}
				await auth.acquire('replaced');
				expect(auth.admitUpdate('replaced', runOf(20_000))).toMatchObject({ applied: true });
				/** @param {number} count @param {number} step */
				const replacedAt = (count, step) => {
					const all = Array.from({ length: count }, (_, i) => 1 + step * i);
					return Y.mergeUpdates([itemsBetween(all.map((at) => [[5, at], [5, at + 1]])), deletesAt(all.map((at) => at + 1))]);
				};
				expect(auth.admitUpdate('replaced', replacedAt(9_999, 2))).toMatchObject({ applied: true });
				await auth.acquire('scattered');
				const long = runOf(100_000);
				expect(auth.admitUpdate('scattered', long)).toMatchObject({ applied: true });
				expect(auth.admitUpdate('scattered', replacedAt(5000, 19))).toMatchObject({ applied: true });
				await auth.acquire('one place');
				expect(auth.admitUpdate('one place', long)).toMatchObject({ applied: true });
				const atOnePlace = editOf(long, 7, (a) => { for (let i = 0; i < 4000; i++) a.insert(50_000 + i, [new Y.Map()]); });
				expect(auth.admitUpdate('one place', atOnePlace)).toMatchObject({ applied: true });
			} finally {
				auth.destroy();
			}
		});

		it('takes an update with a few edits whatever they cost', async () => {
			const auth = createCrdtAuthority({ maxUpdateCopies: 1 });
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', run)).toMatchObject({ applied: true });
				expect(auth.admitUpdate('t', deletesAt(places.slice(0, 16)))).toMatchObject({ applied: true });
				expect(auth.admitUpdate('t', itemsBetween(places.slice(20, 36).map((at) => [[5, at], [5, at + 1]])))).toMatchObject({ applied: true });
				expect(auth.admitUpdate('t', deletesAt(places.slice(40, 57)))).toMatchObject({ code: 'UPDATE_TOO_COMPLEX' });
			} finally {
				auth.destroy();
			}
		});

		it('leaves a Node Buffer as it came, from a client and from the store', async () => {
			const editor = new Y.Doc();
			const text = editor.getText('t');
			const first = captureUpdate(editor, () => text.insert(0, 'abcdefghij'.repeat(10)));
			const deletes = captureUpdate(editor, () => { for (let i = 0; i < 20; i++) text.delete(i * 3, 1); });
			const stored = Y.encodeStateAsUpdate(editor);
			const textOf = (...updates) => {
				const doc = new Y.Doc();
				for (const update of updates) Y.applyUpdate(doc, update);
				return doc.getText('t').toString();
			};

			const authority = createCrdtAuthority();
			await authority.acquire('t');
			authority.admitUpdate('t', Buffer.from(first));
			const sent = Buffer.from(deletes);
			const result = authority.admitUpdate('t', sent);
			expect(result).toMatchObject({ ok: true, applied: true });
			expect(sent.equals(deletes)).toBe(true);
			expect(textOf(authority.diff('t'))).toBe(text.toString());
			expect(textOf(first, result.bytes)).toBe(text.toString());
			authority.destroy();

			const cached = Buffer.from(stored);
			for (let open = 0; open < 2; open++) {
				const reader = createCrdtAuthority({ persist: { load: () => cached } });
				await reader.acquire('t');
				expect(textOf(reader.diff('t'))).toBe(text.toString());
				expect(cached.equals(stored)).toBe(true);
				reader.destroy();
			}
		});

		it('keeps every value that waited, however many arrived one by one', async () => {
			const [first, ...rest] = pushes(1000);
			// Somebody else added a text behind the first value and wrote in it.
			const added = editOf(first, 4, (a) => { a.push([new Y.Text('typed by another editor')]); });
			const auth = createCrdtAuthority({ maxUpdateCopies: 1 });
			await auth.acquire('doc');
			const viewer = new Y.Doc();
			const send = (update) => {
				const result = auth.admitUpdate('doc', update);
				expect(result).toMatchObject({ applied: true });
				Y.applyUpdate(viewer, result.bytes);
			};
			try {
				for (let i = 0; i < rest.length; i += 400) send(Y.mergeUpdates(rest.slice(i, i + 400)));
				send(added);
				send(first);
				const loaded = new Y.Doc();
				Y.applyUpdate(loaded, auth.diff('doc'));
				const all = loaded.getArray('a').toArray();
				const kept = all.filter((value) => typeof value === 'number');
				expect(all.filter((value) => typeof value !== 'number').map(String)).toEqual(['typed by another editor']);
				expect(kept).toEqual(numbers(1000));
				expect(viewer.getArray('a').toJSON()).toEqual(loaded.getArray('a').toJSON());
			} finally {
				auth.destroy();
			}
		});

		it.each([['before', 0], ['after', 1]])('refuses a run and deletes all over it that wait for the same update, the deletes %s the run', async (_, at) => {
			const [first] = pushes(1);
			const [, second] = (() => {
				const doc = new Y.Doc();
				doc.clientID = 6;
				const updates = [];
				doc.on('update', (u) => updates.push(u));
				doc.getArray('a').push([0]);
				doc.getArray('a').push(numbers(2000));
				return updates;
			})();
			const deletes = deletesAt(places.map((clock) => clock + 1));
			deletes[2] = 6;
			const parked = [second];
			parked.splice(at, 0, deletes);
			const auth = createCrdtAuthority({ maxUpdateCopies: 2 ** 17 });
			await auth.acquire('doc');
			try {
				const [taken, refused] = parked.map((update) => auth.admitUpdate('doc', update));
				expect(taken).toMatchObject({ applied: true });
				expect(refused).toMatchObject({ ok: false, code: 'UPDATE_TOO_COMPLEX', limit: 2 ** 17 });
				expect(refused.actual).toBeGreaterThan(2 ** 17);
				expect(auth.admitUpdate('doc', first)).toMatchObject({ applied: true });
				const loaded = new Y.Doc();
				Y.applyUpdate(loaded, auth.diff('doc'));
				expect(loaded.getArray('a').toJSON()).toEqual(at === 0 ? [0] : [0, ...numbers(2000)]);
			} finally {
				auth.destroy();
			}
		});

		it('bounds the deletes that may wait for a client\'s not-yet-created clocks', async () => {
			// A peer deletes every second one of client 5's future clocks before they
			// exist. Unbounded, those waiting deletes would charge client 5's own later
			// run past the copy limit on every sync and strand it. The authority caps how
			// many may wait (client source), so the run still integrates.
			const auth = createCrdtAuthority();
			try {
				await auth.acquire('t');
				// Flood speculative deletes in chunks of 1,000; past the cap they are refused.
				let retained = 0;
				let refused = false;
				for (let chunk = 0; chunk < 20; chunk++) {
					const clocks = Array.from({ length: 1000 }, (_, i) => 1 + 2 * (chunk * 1000 + i));
					const r = auth.admitUpdate('t', deletesAt(clocks));
					if (r.code === 'UPDATE_TOO_COMPLEX') { refused = true; break; }
					expect(r).toMatchObject({ applied: true });
					retained += 1000;
				}
				expect(refused).toBe(true);
				expect(retained).toBeLessThanOrEqual(1024);
				// Client 5's run now integrates instead of being charged for 20,000 cuts.
				const result = auth.admitUpdate('t', runOf(40000));
				expect(result.code).not.toBe('UPDATE_TOO_COMPLEX');
				expect(result.applied).toBe(true);
				const viewer = new Y.Doc();
				Y.applyUpdate(viewer, auth.diff('t'));
				expect(viewer.getArray('a').length).toBeGreaterThan(0);
				viewer.destroy();
			} finally {
				auth.destroy();
			}
		});

		it('bounds waiting deletes even on a frame that needs repair', async () => {
			// A struct whose anchors are out of order routes the frame through the repair
			// path, which re-analyses it. The waiting-delete bound must hold there too, or a
			// peer slips an unbounded speculative delete set past it by attaching one struct.
			const seed = new Y.Doc();
			seed.clientID = 5;
			seed.getArray('a').insert(0, [10, 20]); // client 5, clocks 0 and 1
			// One client-7 item names origin (5,1) with right origin (5,0): its right sits
			// left of its left, so the authority repairs it. `dels` single-unit deletes for a
			// client that does not exist yet ride along.
			const frame = (dels) => {
				const b = [];
				const vu = (n) => { for (; n > 127; n = Math.floor(n / 128)) b.push(128 | (n % 128)); b.push(n); };
				vu(1); vu(1); vu(7); vu(0);
				b.push(195); vu(5); vu(1); vu(5); vu(0); vu(1); b.push(0);
				if (dels > 0) { vu(1); vu(9); vu(dels); for (let i = 0; i < dels; i++) { vu(1 + 2 * i); vu(1); } } else vu(0);
				return Uint8Array.from(b);
			};
			// The inverted-anchor struct on its own repairs and applies.
			const ok = createCrdtAuthority();
			try {
				await ok.acquire('t');
				ok.admitUpdate('t', Y.encodeStateAsUpdate(seed));
				expect(ok.admitUpdate('t', frame(0)).applied).toBe(true);
			} finally { ok.destroy(); }
			// The same struct cannot smuggle a speculative delete flood past the bound.
			const guarded = createCrdtAuthority();
			try {
				await guarded.acquire('t');
				guarded.admitUpdate('t', Y.encodeStateAsUpdate(seed));
				expect(guarded.admitUpdate('t', frame(1100))).toMatchObject({ ok: false, code: 'UPDATE_TOO_COMPLEX', limit: 1024 });
			} finally { guarded.destroy(); }
		});
	});

	describe('structs that wait for others', () => {
		/** One text item for each `[client, clock, text, origin]`, highest client first. A null origin starts the root "t". */
		const items = (...all) => {
			const bytes = [];
			const varUint = (n) => { for (; n > 127; n >>>= 7) bytes.push((n & 127) | 128); bytes.push(n); };
			const clients = Map.groupBy(all, ([client]) => client);
			varUint(clients.size);
			for (const [client, own] of [...clients].sort(([a], [b]) => b - a)) {
				[own.length, client, own[0][1]].forEach(varUint);
				for (const [, , text, origin] of own) {
					bytes.push(origin ? 0x84 : 4);
					if (origin) origin.forEach(varUint);
					else bytes.push(1, 1, 116);
					varUint(text.length);
					bytes.push(...new TextEncoder().encode(text));
				}
			}
			return Uint8Array.from([...bytes, 0]);
		};
		const WRITER = 900_000;
		/** Clients 1 to `count`, each behind the one before and the first behind a unit of WRITER. */
		const row = (count, clock) => items(...Array.from({ length: count }, (_, i) => [i + 1, 0, '.', i === 0 ? [WRITER, clock] : [i, 0]]));
		/** How many array elements a call filters. Yjs filters all clients once for every struct in a row that waits. */
		const filteredBy = async (fn) => {
			const { filter } = Array.prototype;
			let elements = 0;
			Array.prototype.filter = function (...args) { elements += this.length; return filter.apply(this, args); };
			try {
				await fn();
			} finally {
				Array.prototype.filter = filter;
			}
			return elements;
		};
		const textOf = (update) => {
			const doc = new Y.Doc();
			Y.applyUpdate(doc, update);
			return doc.getText('t').toString();
		};

		it('does not try a row of them again with every character of the client it waits for', async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			try {
				const elements = await filteredBy(() => {
					expect(auth.admitUpdate('t', row(1000, 50))).toMatchObject({ applied: true });
					for (let i = 0; i < 40; i++) expect(auth.admitUpdate('t', items([WRITER, i, 'x', i === 0 ? null : [WRITER, i - 1]]))).toMatchObject({ applied: true });
				});
				expect(elements).toBeLessThan(20_000);
				const viewer = new Y.Doc();
				Y.applyUpdate(viewer, auth.diff('t'));
				const released = auth.admitUpdate('t', items([WRITER, 40, 'y'.repeat(11), [WRITER, 39]]));
				Y.applyUpdate(viewer, released.bytes);
				expect(viewer.getText('t').toString()).toBe('x'.repeat(40) + 'y'.repeat(11) + '.'.repeat(1000));
				expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(viewer));
			} finally {
				auth.destroy();
			}
		});

		it.each([
			['keeps the old title while 1,024 others wait and the new one finds no place', 1024],
			['lets the new title wait while there is a place', 1023]
		])('%s', async (_, waiting) => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const seen = () => { const doc = new Y.Doc(); Y.applyUpdate(doc, auth.diff('t')); return [doc.getMap('list').get('title'), doc.getArray('done').toArray()]; };
			try {
				const owner = new Y.Doc();
				const rename = (title) => captureUpdate(owner, () => owner.getMap('list').set('title', title));
				auth.admitUpdate('t', rename('Groceries'));
				auth.admitUpdate('t', captureUpdate(owner, () => owner.getArray('done').push(['milk', 'eggs'])));
				expect(auth.admitUpdate('t', row(waiting, 5))).toMatchObject({ applied: true });
				const before = auth.diff('t');
				// The first of two edits is late. The second one renames the list and
				// clears it, so it brings one item that has to wait and two deletes.
				const late = captureUpdate(owner, () => owner.getArray('done').push(['bread']));
				const early = captureUpdate(owner, () => { owner.getMap('list').set('title', 'Party'); owner.getArray('done').delete(0, 2); });
				const answer = auth.admitUpdate('t', early);
				if (waiting === 1024) {
					expect(answer).toMatchObject({ ok: false, applied: false, code: 'UPDATE_TOO_COMPLEX', limit: 1024, actual: 1025 });
					expect(auth.diff('t')).toEqual(before);
					expect(seen()).toEqual(['Groceries', ['milk', 'eggs']]);
				} else {
					expect(answer).toMatchObject({ ok: true, applied: true });
				}
				// An update that only deletes has nothing to wait for.
				const other = new Y.Doc();
				Y.applyUpdate(other, before);
				expect(auth.admitUpdate('t', captureUpdate(other, () => other.getArray('done').delete(1, 1)))).toMatchObject({ ok: true });
				expect(seen()[1]).not.toContain('eggs');
				expect(auth.admitUpdate('t', late)).toMatchObject({ applied: true });
				if (waiting === 1024) expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(owner, auth.stateVector('t')))).toMatchObject({ applied: true });
				expect(seen()).toEqual(['Party', ['bread']]);
			} finally {
				auth.destroy();
			}
		});

		it('refuses what waits past 1,024 of them, but takes what fits in the same update', async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			try {
				// Two clients that wait for each other in turns, which Yjs loses count of.
				const turns = items(...Array.from({ length: 1200 }, (_, i) => [1 + i % 2, i >> 1, '.', i === 0 ? [WRITER, 5] : [2 - i % 2, i - 1 >> 1]]));
				expect(auth.admitUpdate('t', turns)).toEqual({ ok: false, applied: false, bytes: null, code: 'UPDATE_TOO_COMPLEX', limit: 1024, actual: 1200, documentBytes: 2 });
				expect(auth.admitUpdate('t', row(1024, 5))).toMatchObject({ applied: true });
				expect(auth.admitUpdate('t', row(1024, 5))).toMatchObject({ code: 'DUPLICATE' });
				const more = [2000, 0, '!', [WRITER, 6]];
				expect(auth.admitUpdate('t', items(more))).toMatchObject({ code: 'UPDATE_TOO_COMPLEX', limit: 1024, actual: 1025 });
				const mixed = auth.admitUpdate('t', items(more, [3000, 0, 'typed', null]));
				expect(mixed).toMatchObject({ applied: true });
				expect(textOf(mixed.bytes)).toBe('typed');
				expect(Y.decodeUpdate(mixed.bytes).structs).toHaveLength(1);
				// Another instance took it, and what others type goes on.
				expect(auth.admitUpdate('t', items(more), { source: 'cluster' })).toMatchObject({ applied: true });
				expect(auth.admitUpdate('t', items([3000, 5, '.', [3000, 4]]))).toMatchObject({ applied: true });
				expect(auth.admitUpdate('t', items([WRITER, 0, '1234567', null]))).toMatchObject({ applied: true });
				expect(textOf(auth.diff('t'))).toHaveLength(6 + 7 + 1024 + 1);
			} finally {
				auth.destroy();
			}
		});

		it('opens a stored document with a longer row, and joiners get the row once it fits', async () => {
			const stored = Y.mergeUpdates([row(6000, 5), items([950_000, 0, 'typed', null])]);
			/** @type {Uint8Array | null} */
			let written = null;
			const auth = createCrdtAuthority({ persist: { load: () => stored, store: (_topic, bytes) => { written = bytes; } } });
			try {
				expect(await filteredBy(() => auth.acquire('t'))).toBeLessThan(100_000);
				const viewer = new Y.Doc();
				for (const vector of [[0], Y.encodeStateVector(viewer), [1]]) {
					Y.applyUpdate(viewer, auth.diff('t', vector));
					expect(viewer.store.pendingStructs).toBeNull();
					expect(viewer.getText('t').toString()).toBe('typed');
				}
				// Without a state vector it is for a store and complete.
				expect(Y.decodeUpdate(auth.diff('t')).structs.length).toBe(6001);
				const typed = auth.admitUpdate('t', items([WRITER, 0, 'abc', null]));
				Y.applyUpdate(viewer, typed.bytes);
				await auth.persistNow('t');
				expect(Y.decodeUpdate(written).structs.length).toBe(6002);
				Y.applyUpdate(viewer, auth.admitUpdate('t', items([WRITER, 3, 'def', [WRITER, 2]])).bytes);
				expect(viewer.getText('t').length).toBe(5 + 6 + 6000);
				expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(viewer));
			} finally {
				auth.destroy();
			}
		});

		it('counts the deletes that wait for a run together with it', async () => {
			const auth = createCrdtAuthority({ maxUpdateCopies: 2 ** 22 });
			await auth.acquire('t');
			try {
				const writer = Object.assign(new Y.Doc(), { clientID: 6 });
				const updates = [];
				writer.on('update', (u) => updates.push(u));
				writer.getText('t').insert(0, 'first');
				writer.getArray('a').push(Array.from({ length: 20_000 }, (_, i) => i));
				const [first, run] = updates.splice(0);
				expect(auth.admitUpdate('t', run)).toMatchObject({ applied: true });
				const codes = [];
				for (let k = 0; k < 10; k++) {
					const deletes = updates.length;
					writer.transact(() => { for (let i = 0; i < 50; i++) writer.getArray('a').delete(k * 1500 + 3 * i, 1); });
					codes.push(auth.admitUpdate('t', updates[deletes]).code);
				}
				// Each of them stays below the limit, three do not.
				expect(codes).toEqual([null, null, ...Array(8).fill('UPDATE_TOO_COMPLEX')]);
				expect(auth.admitUpdate('t', first)).toMatchObject({ applied: true });
			} finally {
				auth.destroy();
			}
		});

		it('ends with the same values on two instances that both get the update they wait for', async () => {
			const writer = Object.assign(new Y.Doc(), { clientID: 6 });
			const updates = [];
			writer.on('update', (u) => updates.push(u));
			for (let i = 0; i < 1000; i++) writer.getArray('a').push([i]);
			const [first, ...rest] = updates;
			const [a, b] = [createCrdtAuthority({ maxUpdateCopies: 1 }), createCrdtAuthority({ maxUpdateCopies: 1 })];
			try {
				for (const auth of [a, b]) await auth.acquire('t');
				const waiting = a.admitUpdate('t', Y.mergeUpdates(rest));
				const relayed = [a.admitUpdate('t', first), b.admitUpdate('t', first)];
				b.admitUpdate('t', waiting.bytes, { source: 'cluster' });
				b.admitUpdate('t', relayed[0].bytes, { source: 'cluster' });
				a.admitUpdate('t', relayed[1].bytes, { source: 'cluster' });
				for (const auth of [a, b]) expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(writer));
			} finally {
				a.destroy();
				b.destroy();
			}
		});
	});

	describe('what a stored document costs to build', () => {
		/** @param {(varUint: (n: number) => void, out: number[]) => void} write */
		const rawUpdate = (write) => {
			const out = [];
			write((n) => { for (; n > 127; n = Math.floor(n / 128)) out.push(128 | n % 128); out.push(n); }, out);
			return Uint8Array.from(out);
		};
		// (5,0): one character in the root text "a".
		const first = rawUpdate((v, o) => { [1, 1, 5, 0].forEach(v); o.push(4, 1, 1, 97, 1, 120); v(0); });
		/** `m` characters of client 6, each directly in front of the one before, all behind (5,0). */
		const fan = (m) => rawUpdate((v, o) => {
			[1, m, 6, 0].forEach(v);
			for (let i = 0; i < m; i++) {
				o.push(4 | 128 | (i ? 64 : 0));
				v(5); v(0);
				if (i) { v(6); v(i - 1); }
				o.push(1, 121);
			}
			v(0);
		});
		/** One item of client 5 behind (5,0), and under it `n` items of client 9 that Yjs cannot merge. */
		const chain = (n) => rawUpdate((v, o) => {
			v(2); [n, 9, 0].forEach(v);
			for (let i = 0; i < n; i++) {
				const kind = i % 2 ? 4 : 8;
				o.push(kind | 128);
				if (i === 0) { v(5); v(1); } else { v(9); v(i - 1); }
				o.push(1, kind === 4 ? 120 : 126);
			}
			[1, 5, 1].forEach(v); o.push(8 | 128); v(5); v(0); o.push(1, 126);
			v(0);
		});
		/** A new `Y.Map` as the value of key "box" in the root map "m": the first value, or the one that replaces the value at `clock - 1`. */
		const box = (clock) => rawUpdate((v, o) => {
			[1, 1, 77, clock].forEach(v);
			if (clock === 0) o.push(7 | 32, 1, 1, 109, 3, 98, 111, 120);
			else { o.push(7 | 128); v(77); v(clock - 1); }
			o.push(1);
			v(0);
		});
		/**
		 * `n` items of client 7 behind (5,0), and before them `m` of its own under an item of client 4.
		 * Each of the `n` walks past the `m`, which Yjs has to build first in any order, so every
		 * build of this compares n times m.
		 */
		const forced = (n, m) => [
			rawUpdate((v, o) => { [1, 1, 4, 0].forEach(v); o.push(8 | 128); v(5); v(0); o.push(1, 126); v(0); }),
			rawUpdate((v, o) => {
				[1, m, 7, 0].forEach(v);
				for (let i = 0; i < m; i++) {
					const kind = i % 2 ? 4 : 8;
					o.push(kind | 128);
					if (i === 0) { v(4); v(0); } else { v(7); v(i - 1); }
					o.push(1, kind === 4 ? 120 : 126);
				}
				v(0);
			}),
			rawUpdate((v, o) => {
				[1, n, 7, m].forEach(v);
				for (let i = 0; i < n; i++) { const kind = i % 2 ? 4 : 8; o.push(kind | 128); v(5); v(0); o.push(1, kind === 4 ? 120 : 126); }
				v(0);
			})
		];
		/** A document that takes Yjs more than the limit in any order. */
		let costly;
		beforeAll(() => {
			const doc = new Y.Doc();
			for (const update of [first, ...forced(2060, 2060)]) Y.applyUpdate(doc, update);
			costly = Y.encodeStateAsUpdate(doc);
			doc.destroy();
		}, 60_000);
		/** The stored document after these client updates, each of them cheap when it arrives. */
		const storedAfter = async (updates) => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			for (const update of [first, ...updates]) expect(auth.admitUpdate('t', update).applied).toBe(true);
			const stored = auth.diff('t');
			auth.destroy();
			return stored;
		};
		const LIMIT = 256 * 64 * 256;
		/** What Yjs compares while `run` runs: it puts every item it passes into two sets. */
		const compared = (run) => {
			const add = Set.prototype.add;
			let count = 0;
			Set.prototype.add = function (value) {
				if (value instanceof Y.Item) count++;
				return add.call(this, value);
			};
			try { run(); } finally { Set.prototype.add = add; }
			return count / 2;
		};
		/** The same while something runs that has to be waited for. */
		const comparedBy = async (run) => {
			const add = Set.prototype.add;
			let count = 0;
			Set.prototype.add = function (value) {
				if (value instanceof Y.Item) count++;
				return add.call(this, value);
			};
			try { await run(); } finally { Set.prototype.add = add; }
			return count / 2;
		};
		/** A guestbook: every visitor puts an entry in front of the first one it sees, and four in ten do not see the last one or two. */
		const guestbook = (entries) => {
			const book = new Y.Doc();
			let seed = 4242;
			const rnd = (k) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
			const heads = [null];
			const visitors = new Set();
			while (visitors.size < entries) visitors.add(1000 + rnd(1 << 30));
			// In one transaction: Yjs reads the clocks of all clients for each one.
			book.transact(() => {
				for (const client of visitors) {
					const head = heads[Math.max(0, heads.length - 1 - (rnd(100) < 43 ? 1 + rnd(2) : 0))];
					Y.applyUpdate(book, rawUpdate((v, o) => {
						[1, 1, client, 0].forEach(v);
						if (head === null) o.push(8, 1, 1, 97);
						else { o.push(8 | 64); v(head.client); v(head.clock); }
						o.push(1, 126);
						v(0);
					}));
					heads.push(book.getArray('a')._start.id);
				}
			});
			const stored = Y.encodeStateAsUpdate(book);
			book.destroy();
			return stored;
		};
		const timed = async (run) => {
			const started = performance.now();
			const result = await run();
			return { result, ms: performance.now() - started };
		};

		it('compares little for thousands of inserts at one place, when they arrive and when the document is opened', async () => {
			// One letter at the start of the text by each of 3,000 people who see
			// nothing of each other, three times, with ever higher client ids.
			const people = 3000;
			const inserts = (from) => rawUpdate((v, o) => {
				v(people);
				for (let i = people - 1; i >= 0; i--) { v(1); v(from + i); v(0); o.push(4, 1, 1, 116, 1, 120); }
				v(0);
			});
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const viewer = new Y.Doc();
			for (let k = 0; k < 3; k++) {
				let result;
				expect(compared(() => { result = auth.admitUpdate('t', inserts(1000 + k * people)); })).toBeLessThan(3 * people);
				expect(result).toMatchObject({ applied: true });
				expect(compared(() => Y.applyUpdate(viewer, result.bytes))).toBeLessThan(3 * people);
			}
			const stored = auth.diff('t');
			auth.destroy();
			const opened = createCrdtAuthority({ persist: { load: () => stored } });
			expect(await comparedBy(() => opened.acquire('t'))).toBeLessThan(3 * people);
			expect(Buffer.compare(opened.diff('t'), stored)).toBe(0);
			expect(viewer.getText('t').length).toBe(3 * people);
			opened.destroy();
		});

		it('refuses a stored document that Yjs would build with more comparisons than 256 client updates get, and answers at once from then on', async () => {
			const stored = costly;
			const errors = [];
			let loads = 0;
			const auth = createCrdtAuthority({
				persist: { load: () => { loads++; return stored; } },
				onError: (err, info) => errors.push([err.code, info.op])
			});
			const open = () => timed(() => auth.acquire('t').catch((err) => err));
			const { result: refusal, ms } = await open();
			expect(refusal).toBeInstanceOf(CrdtAuthorityError);
			expect(refusal).toMatchObject({ code: 'UPDATE_TOO_COMPLEX', limit: LIMIT });
			expect(refusal.actual).toBeGreaterThan(LIMIT);
			expect(errors).toEqual([['UPDATE_TOO_COMPLEX', 'load']]);
			expect(auth.has('t')).toBe(false);
			// The first answer takes a count of more than four million comparisons, twice.
			for (const again of [await open(), await open(), await open()]) {
				expect(again.result).toMatchObject({ code: 'UPDATE_TOO_COMPLEX', limit: LIMIT, actual: refusal.actual });
				expect(again.ms).toBeLessThan(ms / 4);
			}
			expect(loads).toBe(4);
			// Another instance that sends the same bytes to a replica without content is answered alike.
			const other = createCrdtAuthority();
			await other.acquire('t');
			expect(other.admitUpdate('t', stored, { source: 'cluster' })).toMatchObject({ ok: false, code: 'UPDATE_TOO_COMPLEX', actual: refusal.actual });
			auth.destroy();
			other.destroy();
		}, 60_000);

		it('opens the same items when they are cheap to build, and a document under the limit whatever a client update gets', async () => {
			// The other order of arrival: the fan is compared with the chain, takes
			// more than an update gets, and is stored with its neighbours as anchors.
			const cheap = await storedAfter([chain(800), fan(400)]);
			const plain = createCrdtAuthority({ persist: { load: () => cheap } });
			await plain.acquire('t');
			expect(Buffer.compare(plain.diff('t'), cheap)).toBe(0);
			plain.destroy();

			// 320,000 comparisons. A smaller maxSamePositionInserts is stricter with
			// client updates, and closes no document that opens without it.
			const stored = await storedAfter([fan(400), chain(800)]);
			for (const maxSamePositionInserts of [1, 16, 256, Infinity]) {
				const auth = createCrdtAuthority({ persist: { load: () => stored }, maxSamePositionInserts });
				await auth.acquire('t');
				expect(Buffer.compare(auth.diff('t'), stored)).toBe(0);
				auth.destroy();
			}

			// 490,000 comparisons in whatever order, which is more than a limit
			// that followed a small maxSamePositionInserts would allow.
			const doc = new Y.Doc();
			for (const update of [first, ...forced(700, 700)]) Y.applyUpdate(doc, update);
			const slow = Y.encodeStateAsUpdate(doc);
			doc.destroy();
			for (const maxSamePositionInserts of [1, 16]) {
				const auth = createCrdtAuthority({ persist: { load: () => slow }, maxSamePositionInserts });
				await auth.acquire('t');
				expect(Buffer.compare(auth.diff('t'), slow)).toBe(0);
				auth.destroy();
			}
		}, 30_000);

		it('builds the document of another instance for a replica without content in the same way', async () => {
			// 4.5 million comparisons as one update, a few thousand in pieces.
			const stored = await storedAfter([fan(1510), chain(3010)]);
			const auth = createCrdtAuthority();
			await auth.acquire('blank');
			const taken = auth.admitUpdate('blank', stored, { source: 'cluster' });
			expect(taken).toMatchObject({ ok: true, applied: true, code: null, documentBytes: stored.length });
			expect(Buffer.compare(taken.bytes, stored)).toBe(0);
			expect(Buffer.compare(auth.diff('blank'), stored)).toBe(0);
			expect(compared(() => expect(auth.answerSync('blank', [0], false).pieces).toBeInstanceOf(Uint8Array))).toBe(0);
			// It goes on as any other replica.
			expect(auth.admitUpdate('blank', box(0)).applied).toBe(true);
			expect(auth.admitUpdate('blank', stored, { source: 'cluster' })).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
			// One that is too slow in every order is refused, and counted by itself:
			// other bytes than the stored document that was refused above.
			const other = Y.mergeUpdates([costly, rawUpdate((v, o) => { [1, 1, 79, 0].forEach(v); o.push(4, 1, 1, 121, 1, 120); v(0); })]);
			await auth.acquire('slow');
			expect(auth.admitUpdate('slow', other, { source: 'cluster' })).toMatchObject({
				ok: false, applied: false, code: 'UPDATE_TOO_COMPLEX', limit: LIMIT
			});
			expect(auth.diff('slow')).toEqual(new Uint8Array([0, 0]));
			auth.destroy();
		}, 60_000);

		it('opens a map key that thousands of visitors gave a first value, which Yjs walks along without comparing', async () => {
			// 6,500 values without a left anchor at one key, as a page leaves them that
			// sets a default before its first sync. For each of them Yjs follows the
			// others from the last to the first: 21 million steps and 6,499 comparisons.
			const visits = 6500;
			const stored = rawUpdate((v, o) => {
				v(visits);
				for (let client = visits; client > 0; client--) {
					[1, client + 1000, 0].forEach(v);
					o.push(8 | 32, 1, 1, 109, 5, 116, 105, 116, 108, 101, 1, 126);
				}
				v(0);
			});
			const auth = createCrdtAuthority({ persist: { load: () => stored } });
			await auth.acquire('t');
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getMap('m').has('title')).toBe(true);
			expect(replica.store.clients.size).toBe(visits);
			replica.destroy();
			auth.destroy();
		}, 30_000);

		it('charges a value put in front of the first value of its key for the way Yjs walks to link it', async () => {
			/** `count` values of the key "k" from `clock` on, each directly in front of the one before. Nothing lies between their anchors. */
			const inFront = (clock, count) => rawUpdate((v, o) => {
				[1, count, 7, clock].forEach(v);
				for (let i = clock; i < clock + count; i++) {
					if (i === 0) o.push(4 | 32, 1, 1, 109, 1, 107, 1, 121);
					else { o.push(4 | 64); v(7); v(i - 1); o.push(1, 120); }
				}
				v(0);
			});
			/** How many values of the key have no left neighbour to name, and how many there are. */
			const shape = (doc) => {
				let values = 0;
				let unanchored = 0;
				for (let item = doc.getMap('m')._map.get('k'); item; item = item.left) {
					values += item.length;
					if (item.origin === null) unanchored++;
				}
				return { values, unanchored, live: doc.getMap('m').get('k') };
			};
			// From a client: past the budget of the update the values go behind
			// the first one, where no replica walks the key for them.
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const sent = inFront(0, 4000);
			const result = auth.admitUpdate('t', sent);
			expect(result.applied).toBe(true);
			expect(result.bytes).not.toEqual(sent);
			const viewer = new Y.Doc();
			Y.applyUpdate(viewer, auth.diff('t'));
			const seen = shape(viewer);
			expect(seen.values).toBe(4000);
			expect(seen.live).toBe('y');
			expect(seen.unanchored).toBeLessThan(200);
			viewer.destroy();
			auth.destroy();
			// In a stored document: 4,000 such values are a million steps, 12,000
			// are nine times as many and over the limit in every order.
			const storedWith = (count) => {
				const doc = new Y.Doc();
				Y.applyUpdate(doc, inFront(0, count));
				const stored = Y.encodeStateAsUpdate(doc);
				doc.destroy();
				return stored;
			};
			const few = createCrdtAuthority({ persist: { load: () => storedWith(4000) } });
			await few.acquire('t');
			const replica = new Y.Doc();
			Y.applyUpdate(replica, few.diff('t'));
			expect(shape(replica)).toEqual({ values: 4000, unanchored: 4000, live: 'y' });
			replica.destroy();
			few.destroy();
			const many = createCrdtAuthority({ persist: { load: () => storedWith(12000) }, onError: () => {} });
			await expect(many.acquire('t')).rejects.toMatchObject({ code: 'UPDATE_TOO_COMPLEX', limit: LIMIT });
			many.destroy();
		}, 30_000);

		it('opens a document that takes Yjs long as one update, in an order of its own', async () => {
			// In the order of arrival the chain is compared with the fan once. As one
			// update Yjs builds the chain first, and each of the 1,500 fan items
			// passes all of it: 4.5 million comparisons.
			const attack = await storedAfter([fan(1500), chain(3000)]);
			// 6,000 visitors of a guestbook. As one update that is 5 million
			// comparisons, and a few thousand as they arrived.
			for (const stored of [attack, guestbook(6000)]) {
				const auth = createCrdtAuthority({ persist: { load: () => stored } });
				await auth.acquire('t');
				expect(Buffer.compare(auth.diff('t'), stored)).toBe(0);
				auth.destroy();
			}
		}, 60_000);

		it('tells a client that holds nothing to build such a document in pieces, which give the same document', async () => {
			const typed = rawUpdate((v, o) => { [1, 1, 78, 0].forEach(v); o.push(4, 1, 1, 122, 1, 120); v(0); });
			for (const stored of [await storedAfter([fan(1500), chain(3000)]), guestbook(6000)]) {
				const auth = createCrdtAuthority({ persist: { load: () => stored } });
				await auth.acquire('t');
				const whole = new Y.Doc();
				const asOne = compared(() => Y.applyUpdate(whole, auth.diff('t')));
				expect(asOne).toBeGreaterThan(LIMIT);
				for (const edit of [null, typed]) {
					// The second time something arrived since the pieces were cut.
					if (edit !== null) {
						expect(auth.admitUpdate('t', edit).applied).toBe(true);
						Y.applyUpdate(whole, edit);
					}
					// The answer stays one update. The client cuts it up to this state.
					let answer;
					// The load has looked at that already, and the first joiner gets what it found.
					expect(compared(() => { answer = auth.answerSync('t', [0], true); })).toBe(0);
					const { format, diff, pieces: upTo } = answer;
					expect(format).toBe(1);
					expect(upTo).toBeInstanceOf(Uint8Array);
					expect(Buffer.compare(diff, auth.diff('t', [0]))).toBe(0);
					const pieces = orderedPieces(diff, upTo);
					expect(pieces.length).toBeGreaterThan(1);
					const joiner = new Y.Doc();
					expect(compared(() => joiner.transact(() => { for (const piece of pieces) Y.applyUpdate(joiner, piece); }))).toBeLessThan(asOne / 10);
					expect(joiner.store.pendingStructs).toBe(null);
					expect(Buffer.compare(Y.encodeStateAsUpdate(joiner), Y.encodeStateAsUpdate(whole))).toBe(0);
					expect(Buffer.compare(Y.encodeStateAsUpdate(joiner), auth.diff('t'))).toBe(0);
					joiner.destroy();
				}
				// Only the first sync of a client that holds nothing comes in pieces.
				for (const [topic, vector] of [['t', Y.encodeStateVector(whole)], ['other', [0]], ['other', null]]) {
					expect(auth.answerSync(topic, vector, true)).not.toHaveProperty('pieces');
				}
				// Without a state vector it is the whole document as well.
				expect(auth.answerSync('t', null, true)).toEqual(auth.answerSync('t', [0], true));
				whole.destroy();
				auth.destroy();
			}
		}, 60_000);

		it('leaves a document one update when that is the shorter way, or short enough', async () => {
			// Made against the pieces: 600 clients put an item behind the end of a long
			// list of its own and then one behind (5,0), so the second one is late in
			// the pieces. Then a chain of 600 beside those. As one update Yjs takes
			// the 600 first and compares next to nothing; the pieces take the chain
			// first and compare every one of the 600 with all of it.
			const deep = 640;
			const against = [
				first,
				rawUpdate((v, o) => {
					[1, deep, 4, 0].forEach(v);
					for (let i = 0; i < deep; i++) {
						const kind = i % 2 ? 4 : 8;
						if (i === 0) o.push(kind, 1, 1, 122);
						else { o.push(kind | 128); v(4); v(i - 1); }
						o.push(1, kind === 4 ? 120 : 126);
					}
					v(0);
				}),
				...Array.from({ length: 600 }, (_, j) => rawUpdate((v, o) => {
					[1, 2, 700 - j, 0].forEach(v);
					o.push(4 | 128); v(4); v(deep - 1); o.push(1, 120);
					o.push(8 | 128); v(5); v(0); o.push(1, 126);
					v(0);
				})),
				rawUpdate((v, o) => {
					[1, 600, 9, 0].forEach(v);
					for (let i = 0; i < 600; i++) {
						const kind = i % 2 ? 4 : 8;
						o.push(kind | 128);
						if (i === 0) { v(5); v(0); } else { v(9); v(i - 1); }
						o.push(1, kind === 4 ? 120 : 126);
					}
					v(0);
				})
			];
			const doc = new Y.Doc();
			doc.transact(() => { for (const update of against) Y.applyUpdate(doc, update); });
			const stored = Y.encodeStateAsUpdate(doc);
			doc.destroy();
			expect(compared(() => Y.applyUpdate(new Y.Doc(), stored))).toBeLessThan(10_000);
			const auth = createCrdtAuthority({ persist: { load: () => stored } });
			await auth.acquire('t');
			expect(auth.answerSync('t', [0], false)).toEqual({ format: 1, diff: auth.diff('t', [0]) });
			// A document in which no order takes long is not looked at twice.
			const plain = createCrdtAuthority({ persist: { load: () => chain(3000) } });
			await plain.acquire('t');
			for (let i = 0; i < 2; i++) expect(plain.answerSync('t', [0], false)).toEqual({ format: 1, diff: plain.diff('t', [0]) });
			auth.destroy();
			plain.destroy();
		}, 60_000);

		it.each([256, Infinity])('never builds a document it holds again for an update, with maxSamePositionInserts at %s', async (maxSamePositionInserts) => {
			const auth = createCrdtAuthority({ maxSamePositionInserts });
			await auth.acquire('t');
			expect(auth.admitUpdate('t', first).applied).toBe(true);
			// No order of this one is short, and from another instance it is taken as it is.
			expect(auth.admitUpdate('t', costly, { source: 'cluster' }).applied).toBe(true);
			const sub = rawUpdate((v, o) => { [1, 1, 79, 0].forEach(v); o.push(9 | 32, 1, 1, 109, 3, 115, 117, 98, 1, 103, 118, 0); v(0); });
			// One that fits, and one after a gap that waits.
			const gap = rawUpdate((v, o) => {
				v(2);
				[1, 81, 1].forEach(v); o.push(4 | 128); v(81); v(0); o.push(1, 121);
				[1, 80, 0].forEach(v); o.push(4, 1, 1, 122, 1, 120);
				v(0);
			});
			const fill = rawUpdate((v, o) => { [1, 1, 81, 0].forEach(v); o.push(4, 1, 1, 122, 1, 120); v(0); });
			// Containers replaced, a subdocument, content that waits and content that lets it fit.
			for (const update of [box(0), box(1), box(2), sub, gap, fill]) {
				expect(compared(() => expect(auth.admitUpdate('t', update).applied).toBe(true))).toBeLessThan(10);
			}
			auth.destroy();
		}, 60_000);

		it('reuses the document encoded to choose the order of a first sync', async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			for (const update of [first, fan(1500), chain(3000)]) expect(auth.admitUpdate('t', update).applied).toBe(true);
			const whole = auth.diff('t');
			const encoded = vi.spyOn(Y.UpdateEncoderV1.prototype, 'toUint8Array');
			try {
				const answer = auth.answerSync('t', [0], true);
				expect(answer.pieces).toBeInstanceOf(Uint8Array);
				expect(Buffer.compare(answer.diff, whole)).toBe(0);
				// Ordering also encodes the pieces. Only count the full document.
				expect(encoded.mock.results.filter(({ value }) => Buffer.compare(value, whole) === 0)).toHaveLength(1);
			} finally {
				encoded.mockRestore();
				auth.destroy();
			}
		});

		it('keeps what it told a joiner while little arrives, and no longer than a while', async () => {
			// The clock of the process, which the test can put forward.
			let ahead = 1_000_000;
			const read = vi.spyOn(Date, 'now').mockImplementation(() => ahead + performance.now());
			installFakeRuntimeClock();
			try {
				const auth = createCrdtAuthority();
				await auth.acquire('t');
				for (const update of [first, fan(1500), chain(3000)]) expect(auth.admitUpdate('t', update).applied).toBe(true);
				/** What it takes to look at the document again, which builds it in pieces, or nothing. */
				const ask = () => compared(() => expect(auth.answerSync('t', [0], false).pieces).toBeInstanceOf(Uint8Array));
				expect(ask()).toBeGreaterThan(1000);
				expect(ask()).toBe(0);
				const characters = (client, count) => rawUpdate((v, o) => {
					[1, count, client, 0].forEach(v);
					for (let i = 0; i < count; i++) {
						const kind = i % 2 ? 4 : 8;
						if (i === 0) o.push(kind, 1, 1, 98);
						else { o.push(kind | 128); v(client); v(i - 1); }
						o.push(1, kind === 4 ? 120 : 126);
					}
					v(0);
				});
				expect(auth.admitUpdate('t', characters(90, 100)).applied).toBe(true);
				expect(ask()).toBe(0);
				// More than 256 structs that are not in the pieces.
				expect(auth.admitUpdate('t', characters(91, 200)).applied).toBe(true);
				expect(ask()).toBeGreaterThan(1000);
				expect(ask()).toBe(0);
				// Unchanged it holds for ever, and after a change for a while.
				ahead += 3_600_000;
				expect(ask()).toBe(0);
				expect(auth.admitUpdate('t', characters(92, 1)).applied).toBe(true);
				expect(ask()).toBeGreaterThan(1000);
				// What waits is not part of any piece.
				expect(auth.admitUpdate('t', rawUpdate((v, o) => { [1, 1, 93, 5].forEach(v); o.push(4 | 128); v(93); v(4); o.push(1, 120); v(0); })).applied).toBe(true);
				expect(auth.answerSync('t', [0], false).pieces).toBeUndefined();
				auth.destroy();
			} finally {
				releaseRuntimeClock();
				read.mockRestore();
			}
		}, 60_000);

		it('builds a slow document in pieces from the same point, whatever maxSamePositionInserts is', async () => {
			const stored = await storedAfter([fan(1500), chain(3000)]);
			// A larger option raises what is refused, up to nothing at all. It must
			// not bring back the 4.5 million comparisons of the order of Yjs.
			for (const maxSamePositionInserts of [16384, Infinity]) {
				const auth = createCrdtAuthority({ persist: { load: () => stored }, maxSamePositionInserts });
				expect(await comparedBy(() => auth.acquire('t'))).toBeLessThan(100_000);
				expect(Buffer.compare(auth.diff('t'), stored)).toBe(0);
				auth.destroy();
			}
		}, 60_000);

		it('takes the order of Yjs for a document that takes longer in pieces', async () => {
			// 1,500 rivals that each need the end of a deep chain, so the order of
			// the pieces puts them last. Their second items then walk past a chain
			// that Yjs builds after them: 2.2 million comparisons in pieces, a few
			// thousand for Yjs. A fan and a chain beside them take Yjs just long
			// enough to try the pieces.
			const rivals = 1500;
			const deep = rivals + 20;
			const item = (v, o, kind, left) => {
				o.push(kind | (left ? 128 : 0));
				if (left) left.forEach(v);
				else o.push(1, 1, 122);
				o.push(1, kind === 4 ? 120 : 126);
			};
			const run = (client, count, left) => rawUpdate((v, o) => {
				[1, count, client, 0].forEach(v);
				for (let i = 0; i < count; i++) item(v, o, i % 2 ? 4 : 8, i ? [client, i - 1] : left);
				v(0);
			});
			const updates = [rawUpdate((v, o) => { [1, 1, 3, 0].forEach(v); o.push(4, 1, 1, 121, 1, 120); v(0); }), run(4, deep, null)];
			for (let j = rivals; j > 0; j--) {
				updates.push(rawUpdate((v, o) => { [1, 2, 100 + j, 0].forEach(v); item(v, o, 4, [4, deep - 1]); item(v, o, 8, [3, 0]); v(0); }));
			}
			updates.push(run(8, rivals, [3, 0]), first, fan(620), chain(620));
			const stored = Y.mergeUpdates(updates);
			const plain = compared(() => Y.applyUpdate(new Y.Doc(), stored));
			expect(plain).toBeGreaterThan(262_144);
			expect(plain).toBeLessThan(600_000);
			const auth = createCrdtAuthority({ persist: { load: () => stored } });
			// What it builds in pieces before it knows better, and the document itself.
			expect(await comparedBy(() => auth.acquire('t'))).toBeLessThan(plain * 2.5);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			const expected = new Y.Doc();
			Y.applyUpdate(expected, stored);
			expect(Buffer.compare(Y.encodeStateAsUpdate(replica), Y.encodeStateAsUpdate(expected))).toBe(0);
			replica.destroy();
			expected.destroy();
			auth.destroy();
		}, 60_000);

		it('takes the pieces only if they are half as long or less', async () => {
			/** As `forced`, in a list of its own. */
			const apart = (n, m) => {
				const item = (v, o, i, left) => { o.push((i % 2 ? 4 : 8) | 128); left.forEach(v); o.push(1, i % 2 ? 120 : 126); };
				return [
					rawUpdate((v, o) => { [1, 1, 25, 0].forEach(v); o.push(4, 1, 1, 98, 1, 120); v(0); }),
					rawUpdate((v, o) => { [1, 1, 24, 0].forEach(v); item(v, o, 0, [25, 0]); v(0); }),
					rawUpdate((v, o) => { [1, m, 27, 0].forEach(v); for (let i = 0; i < m; i++) item(v, o, i, i ? [27, i - 1] : [24, 0]); v(0); }),
					rawUpdate((v, o) => { [1, n, 27, m].forEach(v); for (let i = 0; i < n; i++) item(v, o, i, [25, 0]); v(0); })
				];
			};
			// A map value that an undo restored holds two values, and goes out with the first one deleted.
			const undone = rawUpdate((v, o) => { [1, 1, 88, 0].forEach(v); o.push(8 | 32, 1, 1, 109, 1, 117); v(2); o.push(126, 126); v(0); });
			// 320,000 comparisons that the pieces save, and 160,000 or 360,000 that every order takes.
			for (const [square, inPieces, more] of [[400, true, []], [400, true, [undone]], [600, false, []]]) {
				const stored = Y.mergeUpdates([first, fan(400), chain(800), ...apart(square, square), ...more]);
				const asOne = compared(() => Y.applyUpdate(new Y.Doc(), stored));
				expect(asOne).toBeGreaterThan(320_000 + square * square);
				const auth = createCrdtAuthority({ persist: { load: () => stored } });
				const work = await comparedBy(() => auth.acquire('t'));
				if (inPieces) expect(work).toBeLessThan(square * square * 1.1);
				else expect(work).toBeLessThan(asOne * 1.5);
				expect(compared(() => expect(auth.answerSync('t', [0], false).pieces !== undefined).toBe(inPieces))).toBe(0);
				// Asked again after more than a few edits it says the same.
				for (let i = 0; i < 300; i++) {
					expect(auth.admitUpdate('t', rawUpdate((v, o) => {
						[1, 1, 90, i].forEach(v);
						if (i === 0) o.push(8, 1, 1, 99); else { o.push((i % 2 ? 4 : 8) | 128); v(90); v(i - 1); }
						o.push(1, i % 2 ? 120 : 126);
						v(0);
					})).applied).toBe(true);
				}
				expect(auth.answerSync('t', [0], false).pieces !== undefined).toBe(inPieces);
				auth.destroy();
			}
		}, 60_000);

		it('builds a large document from one update while the pieces would save little for each of its structs', async () => {
			// 1,600 entries of a guestbook, and beside them a text of three authors
			// who write a word each in turn.
			const doc = new Y.Doc();
			Y.applyUpdate(doc, guestbook(1600));
			const words = 13_000;
			Y.applyUpdate(doc, rawUpdate((v, o) => {
				v(3);
				for (let author = 13; author > 10; author--) {
					const count = Math.ceil((words - author + 11) / 3);
					[count, author, 0].forEach(v);
					for (let i = 0; i < count; i++) {
						if (author === 11 && i === 0) o.push(4, 1, 1, 116);
						else { o.push(4 | 128); v(author === 11 ? 13 : author - 1); v(author === 11 ? i - 1 : i); }
						o.push(1, 120);
					}
				}
				v(0);
			}));
			const stored = Y.encodeStateAsUpdate(doc);
			doc.destroy();
			const asOne = compared(() => Y.applyUpdate(new Y.Doc(), stored));
			expect(asOne).toBeGreaterThan(300_000);
			const auth = createCrdtAuthority({ persist: { load: () => stored } });
			expect(await comparedBy(() => auth.acquire('t'))).toBe(asOne);
			expect(auth.answerSync('t', [0], false).pieces).toBeUndefined();
			auth.destroy();
		}, 60_000);

		it('builds a document without garbage collection in pieces, also where one client wrote a key several times', async () => {
			const doc = new Y.Doc({ gc: false });
			for (const update of [first, fan(1520), chain(3020)]) Y.applyUpdate(doc, update);
			// Without garbage collection the values that were replaced stay, as one
			// item of several values that the deletes of the document mark.
			const editor = new Y.Doc({ gc: false });
			editor.clientID = 77;
			for (let i = 0; i < 3; i++) editor.getMap('m').set('title', 'v' + i);
			Y.applyUpdate(doc, Y.encodeStateAsUpdate(editor));
			const stored = Y.encodeStateAsUpdate(doc);
			doc.destroy();
			editor.destroy();
			const auth = createCrdtAuthority({ gc: false, persist: { load: () => stored } });
			await auth.acquire('t');
			const replica = new Y.Doc({ gc: false });
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getMap('m').get('title')).toBe('v2');
			expect(Buffer.compare(auth.diff('t'), stored)).toBe(0);
			replica.destroy();
			auth.destroy();
		}, 60_000);

		it('builds a document of many structs that needs no comparison as before', async () => {
			// 6,000 items one behind the other: every one goes directly between its anchors.
			const long = await storedAfter([chain(3000), rawUpdate((v, o) => {
				[1, 3000, 9, 3000].forEach(v);
				for (let i = 3000; i < 6000; i++) { const kind = i % 2 ? 4 : 8; o.push(kind | 128); v(9); v(i - 1); o.push(1, kind === 4 ? 120 : 126); }
				v(0);
			})]);
			const auth = createCrdtAuthority({ persist: { load: () => long } });
			await auth.acquire('t');
			expect(Buffer.compare(auth.diff('t'), long)).toBe(0);
			const reference = new Y.Doc();
			Y.applyUpdate(reference, long);
			expect(Buffer.compare(Y.encodeStateAsUpdate(reference), long)).toBe(0);
			auth.destroy();
		});
	});

	describe('JSON values nested too deep to be written again', () => {
		/** An array nested that deep, with a flat one behind it. @param {number} levels */
		const nested = (levels) => '['.repeat(levels) + ']'.repeat(levels - 1) + ',[]]';
		const varUint = (n) => { const out = []; for (; n > 127; n >>>= 7) out.push((n & 127) | 128); return [...out, n]; };
		const string = (text) => { const bytes = [...new TextEncoder().encode(text)]; return [...varUint(bytes.length), ...bytes]; };
		/** One client section holding one item. @param {number} client @param {number[]} item */
		const section = (client, item) => [1, client, 0, ...item];
		/** @param {number[][]} sections highest client first */
		const update = (...sections) => new Uint8Array([sections.length, ...sections.flat(), 0]);
		/** What an item can hold as JSON: its content tag and the bytes after it. */
		const kinds = [
			['a list value', 2, (json) => [3, ...string('1'), ...string(json), ...string('1')]],
			['an embed', 5, (json) => string(json)],
			['a format', 6, (json) => [...string('bold'), ...string(json)]]
		];
		/** Client 1 writes `text` in root `t`. @param {string} text */
		const typed = (text) => section(1, [4, 1, ...string('t'), ...string(text)]);

		/** @param {ReturnType<typeof createCrdtAuthority>} auth */
		const joined = (auth) => {
			const doc = new Y.Doc();
			Y.applyUpdate(doc, auth.diff('doc'));
			return doc;
		};

		it.each(kinds)('takes %s from a client as deleted, and what came with it', async (_, tag, content) => {
			let stored = null;
			const auth = createCrdtAuthority({ persist: { load: () => null, store: (_topic, bytes) => { stored = bytes; } } });
			await auth.acquire('doc');
			try {
				const at = (client, json) => update(section(client, [tag, 1, ...string('t'), ...content(json)]));
				const own = (client) => section(client, [4, 1, ...string('mine'), ...string('x')]);
				expect(auth.admitUpdate('doc', update(typed('ab')))).toMatchObject({ applied: true });
				let client = 10;
				for (const levels of [513, 20_000]) {
					for (const json of [nested(levels), '{"a":'.repeat(levels) + '1' + '}'.repeat(levels)]) {
						// An editor can hold it from an older server and upload it with its own work.
						const upload = update(own(client + 1), section(client, [tag, 1, ...string('t'), ...content(json)]));
						const { applied, bytes } = auth.admitUpdate('doc', upload);
						expect(applied).toBe(true);
						expect(Y.decodeUpdate(bytes).structs.map((s) => s.content.constructor.name)).toEqual(['ContentString', 'ContentDeleted']);
						expect(auth.admitUpdate('doc', upload)).toMatchObject({ code: 'DUPLICATE' });
						client += 2;
					}
				}
				expect(joined(auth).getText('mine').toString()).toBe('xxxx');
				expect(auth.admitUpdate('doc', at(2, nested(512)))).toMatchObject({ applied: true });
				const brackets = JSON.stringify({ '[\\': '"' + '[{'.repeat(1000), list: Array.from({ length: 1000 }, () => [{}]) });
				expect(auth.admitUpdate('doc', at(3, brackets))).toMatchObject({ applied: true });
				expect(joined(auth).getText('t').toString()).toBe('ab');
				expect(await auth.persistNow('doc')).toMatchObject({ ok: true });
				expect(stored).toEqual(auth.diff('doc'));
			} finally {
				auth.destroy();
			}
		});

		it.each(kinds)('opens a stored document that holds %s, and other documents', async (_, tag, content) => {
			// Client 2 has it between the two characters of client 1, client 3 types behind it.
			const between = [tag | 0x80 | 0x40, 1, 0, 1, 1, ...content(nested(20_000))];
			const behind = [4 | 0x80, 2, 0, ...string('c')];
			const documents = { doc: update(section(3, behind), section(2, between), typed('ab')), other: update(typed('other')) };
			let stored = null;
			const auth = createCrdtAuthority({ persist: { load: (topic) => documents[topic], store: (_topic, bytes) => { stored = bytes; } } });
			try {
				await auth.acquire('doc');
				await auth.acquire('other');
				expect(joined(auth).getText('t').toDelta()).toEqual([{ insert: 'acb' }]);
				expect(auth.admitUpdate('doc', update(section(4, [4 | 0x80, 1, 1, ...string('d')])))).toMatchObject({ applied: true });
				expect(await auth.persistNow('doc')).toMatchObject({ ok: true });
				const reopened = new Y.Doc();
				Y.applyUpdate(reopened, stored);
				expect(reopened.getText('t').toDelta()).toEqual([{ insert: 'acbd' }]);
			} finally {
				auth.destroy();
			}
		});

		it.each(kinds)('takes the rest of a relayed update with %s, also while it waits', async (_, tag, content) => {
			const auth = createCrdtAuthority();
			await auth.acquire('doc');
			const viewer = new Y.Doc();
			try {
				const between = [tag | 0x80 | 0x40, 1, 0, 1, 1, ...content(nested(20_000))];
				const relayed = auth.admitUpdate('doc', update(section(3, [4 | 0x80, 2, 0, ...string('c')]), section(2, between)), { source: 'cluster' });
				expect(relayed).toMatchObject({ applied: true });
				Y.applyUpdate(viewer, relayed.bytes);
				joined(auth);
				const released = auth.admitUpdate('doc', update(typed('ab')));
				expect(released).toMatchObject({ applied: true });
				Y.applyUpdate(viewer, released.bytes);
				expect(viewer.getText('t').toDelta()).toEqual([{ insert: 'acb' }]);
				expect(Y.encodeStateAsUpdate(viewer)).toEqual(auth.diff('doc'));
			} finally {
				auth.destroy();
			}
		});

		it('refuses a broken relayed update that holds one', async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('doc');
			try {
				const embed = section(2, [5, 1, ...string('t'), ...string(nested(513))]);
				// Without the embed, what is left of the last one reads as a delete set.
				for (const broken of [update(embed).slice(0, -1), [...update(embed), 0], [2, ...embed, 1, 1, 0]]) {
					expect(auth.admitUpdate('doc', new Uint8Array(broken), { source: 'cluster' })).toMatchObject({ ok: false, code: 'MALFORMED_UPDATE' });
				}
			} finally {
				auth.destroy();
			}
		});
	});

	describe('containers nested too deep to be deleted again', () => {
		/** Put maps into each other, the outermost one into the last of `within` or into the root. @param {Y.Doc} doc @param {number} levels @param {Y.Map<any>} [within] */
		const nest = (doc, levels, within = doc.getMap('m')) => doc.transact(() => {
			for (; levels > 0; levels--) within = within.set('k', new Y.Map());
			return within;
		});
		const refused = { ok: false, applied: false, code: 'UPDATE_TOO_COMPLEX', limit: 512 };

		it('takes 512 levels from a client, which everybody can delete again, and refuses the next one', async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('doc');
			const editor = new Y.Doc();
			try {
				let innermost = nest(editor, 300);
				expect(auth.admitUpdate('doc', Y.encodeStateAsUpdate(editor))).toMatchObject({ applied: true });
				const early = Y.encodeStateVector(editor);
				innermost = nest(editor, 212, innermost);
				expect(auth.admitUpdate('doc', Y.encodeStateAsUpdate(editor, early))).toMatchObject({ applied: true });
				const before = Y.encodeStateVector(editor);
				innermost.set('typed', 'x');
				expect(auth.admitUpdate('doc', Y.encodeStateAsUpdate(editor, before))).toMatchObject({ applied: true });

				const other = new Y.Doc();
				Y.applyUpdate(other, Y.encodeStateAsUpdate(editor));
				const deeper = captureUpdate(other, () => nest(other, 3, innermostOf(other)));
				expect(auth.admitUpdate('doc', deeper)).toMatchObject({ ...refused, actual: 515 });
				expect(auth.diff('doc')).toEqual(Y.encodeStateAsUpdate(editor));

				const viewer = new Y.Doc();
				Y.applyUpdate(viewer, auth.diff('doc'));
				const deletion = captureUpdate(viewer, () => viewer.getMap('m').delete('k'));
				expect(auth.admitUpdate('doc', deletion)).toMatchObject({ applied: true });
				Y.applyUpdate(editor, deletion);
				expect(auth.diff('doc')).toEqual(Y.encodeStateAsUpdate(editor));
				expect(editor.getMap('m').size).toBe(0);
			} finally {
				auth.destroy();
			}
		});

		it('counts the levels of one update, also when its containers name no parent of their own', async () => {
			const auth = createCrdtAuthority();
			await auth.acquire('doc');
			try {
				const deep = new Y.Doc();
				nest(deep, 513);
				expect(auth.admitUpdate('doc', Y.encodeStateAsUpdate(deep))).toMatchObject({ ...refused, actual: 513 });
				// The second map in each array takes its parent from the item before it.
				const lists = new Y.Doc();
				lists.transact(() => {
					let list = lists.getArray('l');
					for (let i = 0; i < 513; i++) {
						const next = new Y.Array();
						list.insert(0, [1]);
						list.insert(1, [next]);
						list = next;
					}
				});
				expect(auth.admitUpdate('doc', Y.encodeStateAsUpdate(lists))).toMatchObject({ ...refused, actual: 513 });
				expect(auth.diff('doc')).toEqual(new Uint8Array([0, 0]));
				// Side by side they are not nested.
				const flat = new Y.Doc();
				flat.transact(() => { for (let i = 0; i < 1000; i++) flat.getArray('l').push([new Y.Map()]); });
				expect(auth.admitUpdate('doc', Y.encodeStateAsUpdate(flat))).toMatchObject({ applied: true });
			} finally {
				auth.destroy();
			}
		});

		it('opens a stored document with more, takes them from another instance, and adds none to them', async () => {
			const stored = new Y.Doc();
			nest(stored, 600);
			const auth = createCrdtAuthority({ persist: { load: (topic) => topic === 'stored' ? Y.encodeStateAsUpdate(stored) : null, store: () => {} } });
			try {
				await auth.acquire('stored');
				await auth.acquire('relayed');
				expect(auth.diff('stored')).toEqual(Y.encodeStateAsUpdate(stored));
				expect(auth.admitUpdate('relayed', Y.encodeStateAsUpdate(stored), { source: 'cluster' })).toMatchObject({ applied: true });
				const value = captureUpdate(stored, () => innermostOf(stored).set('typed', 'x'));
				const container = captureUpdate(stored, () => innermostOf(stored).set('k', new Y.Map()));
				for (const topic of ['stored', 'relayed']) {
					expect(auth.admitUpdate(topic, value)).toMatchObject({ applied: true });
					expect(auth.admitUpdate(topic, container)).toMatchObject({ ...refused, actual: 601 });
				}
			} finally {
				auth.destroy();
			}
		});

		describe('that wait for the next letter of somebody else', () => {
			/** Containers nested `levels` deep, the outermost one behind clock 5 of client 5. @param {number} levels @param {number} [from] the levels before it stay out */
			const chain = (levels, from = 0) => {
				const bytes = [];
				const v = (n) => { for (; n > 127; n = Math.floor(n / 128)) bytes.push(128 | n % 128); bytes.push(n); };
				[1, levels - from, 900, from].forEach(v);
				for (let i = from; i < levels; i++) {
					if (i === 0) [0x87, 5, 5].forEach((n) => bytes.push(n));
					else { bytes.push(7, 0); v(900); v(i - 1); }
					bytes.push(0);
				}
				bytes.push(0);
				return Uint8Array.from(bytes);
			};
			/** How many letters a text holds, and how deep containers are nested in it. @param {Y.Doc} doc */
			const shape = (doc) => {
				const inside = (type) => { for (let i = type._start; i; i = i.right) if (!i.deleted && i.content instanceof Y.ContentType) return i.content.type; return null; };
				let levels = 0;
				for (let type = inside(doc.getText('t')); type; type = inside(type)) levels++;
				return { letters: doc.getText('t').toString().length, levels, waits: doc.store.pendingStructs !== null };
			};
			const loaded = (bytes) => { const doc = new Y.Doc(); Y.applyUpdate(doc, bytes); return doc; };
			/** Two instances, a subscriber and a person who has typed five letters. @param {(send: (update: Uint8Array) => any, person: Y.Doc, here: any) => void} scene */
			const play = async (scene) => {
				const [here, there] = [createCrdtAuthority(), createCrdtAuthority()];
				await Promise.all([here.acquire('doc'), there.acquire('doc')]);
				const subscriber = new Y.Doc();
				const send = (update) => {
					const result = here.admitUpdate('doc', update);
					if (result.applied) {
						Y.applyUpdate(subscriber, result.bytes);
						expect(there.admitUpdate('doc', result.bytes, { source: 'cluster' })).toMatchObject({ applied: true });
					}
					return result;
				};
				const person = new Y.Doc();
				person.clientID = 5;
				try {
					send(captureUpdate(person, () => person.getText('t').insert(0, 'hello')));
					scene(send, person, here);
					expect(there.diff('doc')).toEqual(here.diff('doc'));
					const joiner = loaded(here.diff('doc'));
					expect(shape(subscriber)).toEqual(shape(joiner));
					// Everybody can still delete all of it.
					expect(send(captureUpdate(joiner, () => joiner.getText('t').delete(0, joiner.getText('t').length)))).toMatchObject({ applied: true });
					return shape(subscriber);
				} finally {
					here.destroy();
					there.destroy();
				}
			};

			it.each([[512, 512], [513, 512], [600, 512]])('keeps 512 of %i levels, and everything the person types', async (levels, kept) => {
				await play((send, person, here) => {
					expect(send(chain(levels))).toMatchObject({ applied: true });
					for (let i = 0; i < 20; i++) expect(send(captureUpdate(person, () => person.getText('t').insert(5 + i, 'x')))).toMatchObject({ applied: true });
					expect(shape(loaded(here.diff('doc')))).toEqual({ letters: 25, levels: kept, waits: false });
				});
			});

			it.each([[512, 512], [513, 512], [600, 512]])('keeps 512 of %i levels when the person uploads them with what was typed offline', async (levels, kept) => {
				await play((send, person, here) => {
					Y.applyUpdate(person, send(chain(levels)).bytes);
					person.getText('t').insert(5, 'x');
					// The next update they get lets the containers fit in their editor.
					Y.applyUpdate(person, here.diff('doc'));
					expect(shape(person)).toEqual({ letters: 6, levels, waits: false });
					for (let i = 0; i < 3; i++) {
						expect(send(Y.encodeStateAsUpdate(person, here.stateVector('doc')))).toMatchObject({ applied: true });
						expect(shape(loaded(here.diff('doc')))).toEqual({ letters: 6 + i, levels: kept, waits: false });
						person.getText('t').insert(0, 'y');
					}
				});
			});

			/** Arrays inside each other by one client, the first one in `parent`. @param {number} client @param {number} levels @param {[number, number]} parent */
			const row = (client, levels, parent) => {
				const bytes = [];
				const v = (n) => { for (; n > 127; n = Math.floor(n / 128)) bytes.push(128 | n % 128); bytes.push(n); };
				[1, levels, client, 1].forEach(v);
				for (let clock = 1; clock <= levels; clock++, parent = [client, clock - 1]) { bytes.push(7, 0); parent.forEach(v); bytes.push(0); }
				bytes.push(0);
				return Uint8Array.from(bytes);
			};
			/** What the first level of a row waits for: clock 0 of its client. @param {number} client */
			const gapOf = (client) => {
				const doc = new Y.Doc();
				doc.clientID = client;
				return captureUpdate(doc, () => doc.getText('gap').insert(0, 'a'));
			};

			it('adds none with row after row that waits, on one instance or between two', async () => {
				await play((send, person, here) => {
					send(chain(300));
					send(captureUpdate(person, () => person.getText('t').insert(5, 'x')));
					let parent = /** @type {[number, number]} */ ([900, 299]);
					for (const client of [901, 902, 903]) {
						expect(send(row(client, 400, parent))).toMatchObject({ applied: true });
						expect(send(gapOf(client))).toMatchObject({ applied: true });
						parent = [client, 400];
					}
					expect(shape(loaded(here.diff('doc')))).toEqual({ letters: 6, levels: 512, waits: false });
				});

				const [one, two] = [createCrdtAuthority(), createCrdtAuthority()];
				try {
					await Promise.all([one.acquire('doc'), two.acquire('doc')]);
					const person = new Y.Doc();
					person.clientID = 5;
					for (const update of [captureUpdate(person, () => person.getText('t').insert(0, 'hello')), chain(300), captureUpdate(person, () => person.getText('t').insert(5, 'x'))]) {
						two.admitUpdate('doc', one.admitUpdate('doc', update).bytes, { source: 'cluster' });
					}
					let parent = /** @type {[number, number]} */ ([900, 299]);
					for (const client of [901, 902, 903]) {
						// Each takes one of the two before it hears of the other.
						const gap = one.admitUpdate('doc', gapOf(client));
						const waits = two.admitUpdate('doc', row(client, 400, parent));
						expect(two.admitUpdate('doc', gap.bytes, { source: 'cluster' })).toMatchObject({ applied: true });
						expect(one.admitUpdate('doc', waits.bytes, { source: 'cluster' })).toMatchObject({ applied: true });
						parent = [client, 400];
					}
					expect(two.diff('doc')).toEqual(one.diff('doc'));
					const editor = loaded(one.diff('doc'));
					expect(shape(editor)).toEqual({ letters: 6, levels: 512, waits: false });
					const deletion = captureUpdate(editor, () => editor.getText('t').delete(0, 7));
					for (const instance of [one, two]) expect(instance.admitUpdate('doc', deletion)).toMatchObject({ applied: true });
				} finally {
					one.destroy();
					two.destroy();
				}
			});

			it('still refuses a client that brings levels of its own below them', async () => {
				await play((send, person, here) => {
					send(chain(512));
					send(captureUpdate(person, () => person.getText('t').insert(5, 'x')));
					expect(send(chain(513, 512))).toMatchObject({ ...refused, actual: 513 });
					expect(shape(loaded(here.diff('doc')))).toEqual({ letters: 6, levels: 512, waits: false });
				});
			});
		});

		it('refuses to delete more than 512 levels at once, which can fail half way, and takes them from the inside', async () => {
			const stored = new Y.Doc();
			nest(stored, 1200);
			const auth = createCrdtAuthority({ persist: { load: () => Y.encodeStateAsUpdate(stored) } });
			await auth.acquire('doc');
			try {
				const before = auth.diff('doc');
				const editorOf = (bytes) => { const doc = new Y.Doc(); Y.applyUpdate(doc, bytes); return doc; };
				const all = editorOf(before);
				const deletion = captureUpdate(all, () => all.getMap('m').delete('k'));
				const other = editorOf(before);
				const replaced = captureUpdate(other, () => { other.getMap('m').set('k', 1); other.getText('t').insert(0, 'beside'); });
				for (const source of ['client', 'cluster']) {
					for (const update of [deletion, replaced]) expect(auth.admitUpdate('doc', update, { source })).toMatchObject({ ...refused, actual: 1200 });
				}
				// Brought and deleted by one update of another instance.
				const passing = new Y.Doc({ gc: false });
				const brought = captureUpdate(passing, () => nest(passing, 600, passing.getMap('n')));
				const dropped = captureUpdate(passing, () => passing.getMap('n').delete('k'));
				const both = Y.mergeUpdates([brought, dropped]);
				const instance = createCrdtAuthority();
				await instance.acquire('doc');
				expect(instance.admitUpdate('doc', both, { source: 'cluster' })).toMatchObject({ ...refused, actual: 600 });
				// Beside other content only 512 of them get in, and those can go.
				const writer = new Y.Doc();
				instance.admitUpdate('doc', captureUpdate(writer, () => writer.getText('t').insert(0, 'beside')));
				expect(instance.admitUpdate('doc', both, { source: 'cluster' })).toMatchObject({ applied: true });
				expect(editorOf(instance.diff('doc')).getMap('n').size).toBe(0);
				instance.destroy();
				expect(Buffer.compare(auth.diff('doc'), before)).toBe(0);

				const patient = editorOf(before);
				for (const level of [800, 400, 0]) {
					const inner = captureUpdate(patient, () => {
						let map = patient.getMap('m');
						for (let i = 0; i < level; i++) map = map.get('k');
						map.delete('k');
					});
					expect(auth.admitUpdate('doc', inner)).toMatchObject({ applied: true });
				}
				expect(Buffer.compare(auth.diff('doc'), Y.encodeStateAsUpdate(patient))).toBe(0);
				expect(patient.getMap('m').size).toBe(0);
			} finally {
				auth.destroy();
			}
		});

		/** @param {Y.Doc} doc */
		function innermostOf(doc) {
			let map = doc.getMap('m');
			while (map.get('k') instanceof Y.Map) map = map.get('k');
			return map;
		}
	});

	it('excludes historical prerelease logs from npm pack while preserving scripts/doctor.js for preflight', () => {
		const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
		expect(pkg.files).toContain('!docs/prereleases.md');
		expect(pkg.files).toContain('!docs/early-prereleases.md');
		expect(pkg.files).toContain('scripts/doctor.js');
		expect(pkg.files).toContain('scripts/preflight.js');
	});
});
