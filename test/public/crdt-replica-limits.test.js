import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createCrdtAuthority, CrdtAuthorityError, features } from '../../src/plugins/crdt/replica.js';

function edit(clientID, fn, initial) {
	const doc = new Y.Doc();
	doc.clientID = clientID;
	try {
		if (initial) Y.applyUpdate(doc, initial);
		let bytes;
		doc.on('update', update => { bytes = update; });
		doc.transact(() => fn(doc));
		return bytes;
	} finally {
		doc.destroy();
	}
}

function roots(count) {
	return edit(1, doc => {
		for (let i = 0; i < count; i++) doc.getText('section-' + i).insert(0, 'a');
	});
}

function entries(count) {
	return edit(2, doc => {
		const map = doc.getMap('notes');
		for (let i = 0; i < count; i++) map.set('key-' + i, i);
	});
}

function concurrent(count) {
	return Y.mergeUpdates(Array.from({ length: count }, (_, i) =>
		edit(i + 10, doc => doc.getText('paragraph').insert(0, 'a'))));
}

const applied = { ok: true, applied: true, code: null };

function refused(auth, bytes, code, limit, actual, options) {
	const before = auth.diff('t');
	const size = auth.documentBytes('t');
	const vector = auth.stateVector('t');
	expect(auth.admitUpdate('t', bytes, options)).toMatchObject({
		ok: false, applied: false, bytes: null, code, limit, actual, documentBytes: size
	});
	expect(auth.applyUpdate('t', bytes, options)).toBeNull();
	expect(auth.diff('t')).toEqual(before);
	expect(auth.documentBytes('t')).toBe(size);
	expect(auth.stateVector('t')).toEqual(vector);
}

/** Applied as it came: the document is the one plain Yjs makes of the same updates. */
function taken(auth, bytes) {
	const plain = new Y.Doc();
	try {
		Y.applyUpdate(plain, auth.diff('t'));
		Y.applyUpdate(plain, bytes);
		const { bytes: out, ...result } = auth.admitUpdate('t', bytes);
		expect(result).toMatchObject(applied);
		// Comparing the arrays with toEqual takes seconds at this size.
		expect(Buffer.compare(out, bytes)).toBe(0);
		expect(Buffer.compare(auth.diff('t'), Y.encodeStateAsUpdate(plain))).toBe(0);
	} finally {
		plain.destroy();
	}
}

const duplicate = { ok: true, applied: false, code: 'DUPLICATE' };

describe('CRDT authority root and update limits', () => {
	it('publishes the supported limits and checks the option values', () => {
		expect(features).toMatchObject({
			documentBudget: true, rootTypesLimit: true, samePositionInsertLimit: true
		});
		expect(Object.isFrozen(features)).toBe(true);
		for (const key of ['maxRootTypes', 'maxSubdocuments', 'maxSamePositionInserts', 'maxUpdateStructs', 'maxUpdateCopies']) {
			for (const value of [0, -1, 1.5, NaN, -Infinity, Number.MAX_SAFE_INTEGER + 1, '1']) {
				expect(() => createCrdtAuthority({ [key]: value })).toThrow(
					key + ' must be a positive safe integer or Infinity'
				);
			}
		}
	});

	it.each([
		['maxRootTypes', 1024, roots, 'ROOT_TYPES_LIMIT_EXCEEDED', {}],
		['maxUpdateStructs', 4096, entries, 'UPDATE_TOO_COMPLEX', { maxUpdateStructs: 4096 }]
	])('allows exactly %s and accepts Infinity', async (key, limit, make, code, options) => {
		const auth = createCrdtAuthority(options);
		const unbounded = createCrdtAuthority({ [key]: Infinity });
		try {
			await auth.acquire('t');
			await unbounded.acquire('t');
			const above = make(limit + 1);
			refused(auth, above, code, limit, limit + 1);
			expect(unbounded.admitUpdate('t', above)).toMatchObject(applied);
			const atLimit = make(limit);
			expect(auth.admitUpdate('t', atLimit)).toMatchObject(applied);
			expect(auth.admitUpdate('t', atLimit)).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
		} finally {
			unbounded.destroy();
			auth.destroy();
		}
	});

	it.each([['inserts at one place', concurrent(257)], ['structs', entries(4097)]])('takes any number of %s by default', async (_name, update) => {
		const auth = createCrdtAuthority();
		try {
			await auth.acquire('t');
			taken(auth, update);
		} finally {
			auth.destroy();
		}
	});

	it('counts parked roots, accepts the missing edit and leaves refused roots available', async () => {
		const auth = createCrdtAuthority({ maxRootTypes: 2 });
		const doc = new Y.Doc();
		doc.clientID = 5;
		try {
			await auth.acquire('t');
			const updates = [];
			doc.on('update', u => updates.push(u));
			doc.getText('title').insert(0, 'title');
			doc.getText('body').insert(0, 'body');
			expect(auth.admitUpdate('t', updates[1])).toMatchObject(applied);
			refused(auth, roots(2), 'ROOT_TYPES_LIMIT_EXCEEDED', 2, 3, { source: 'cluster' });
			expect(auth.admitUpdate('t', updates[0])).toMatchObject(applied);
			refused(auth, roots(1), 'ROOT_TYPES_LIMIT_EXCEEDED', 2, 3);
			doc.getText('body').insert(4, '!');
			expect(auth.admitUpdate('t', updates[2])).toMatchObject(applied);
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(doc));
			await auth.acquire('other');
			expect(auth.admitUpdate('other', roots(2))).toMatchObject(applied);
		} finally {
			doc.destroy();
			auth.destroy();
		}
	});

	it('rejects a persisted document above the root limit and retries with a fresh topic', async () => {
		const load = vi.fn().mockResolvedValueOnce(roots(3)).mockResolvedValueOnce(roots(2));
		const auth = createCrdtAuthority({
			maxRootTypes: 2, maxUpdateStructs: 1, persist: { load }
		});
		try {
			const first = auth.acquire('t');
			await expect(first).rejects.toBeInstanceOf(CrdtAuthorityError);
			await expect(first).rejects.toMatchObject({ code: 'ROOT_TYPES_LIMIT_EXCEEDED', limit: 2, actual: 3 });
			expect(auth.has('t')).toBe(false);
			expect(auth.documentBytes('t')).toBeNull();
			await auth.acquire('t');
			expect(auth.diff('t')).toEqual(roots(2));
			refused(auth, entries(1), 'ROOT_TYPES_LIMIT_EXCEEDED', 2, 3);
		} finally {
			auth.destroy();
		}
	});

	it('counts structs across editors and reserves client limits for client updates', async () => {
		const store = vi.fn();
		const auth = createCrdtAuthority({
			maxUpdateStructs: 2,
			persist: { load: async () => null, store }
		});
		try {
			await auth.acquire('t');
			const three = Y.mergeUpdates([entries(2), roots(1)]);
			refused(auth, three, 'UPDATE_TOO_COMPLEX', 2, 3);
			await auth.persistNow();
			expect(store).not.toHaveBeenCalled();
			expect(auth.admitUpdate('t', three, { source: 'cluster' })).toMatchObject(applied);
			const saved = auth.diff('t');
			const reload = createCrdtAuthority({
				maxUpdateStructs: 1,
				persist: { load: async () => saved }
			});
			try {
				await reload.acquire('t');
				expect(reload.diff('t')).toEqual(saved);
			} finally {
				reload.destroy();
			}
		} finally {
			auth.destroy();
		}
	});

	it('charges fresh map keys against the document size including a new editor', async () => {
		const initial = entries(1);
		const next = edit(3, doc => doc.getMap('notes').set('topic', 'layout'), initial);
		const reference = new Y.Doc();
		try {
			Y.applyUpdate(reference, initial);
			Y.applyUpdate(reference, next);
			const merged = Y.encodeStateAsUpdate(reference);
			// The authority goes by what the update can add at most, a few bytes more.
			for (const maxDocumentBytes of [merged.length - 1, merged.length + 16]) {
				const auth = createCrdtAuthority({
					maxDocumentBytes, maxUpdateStructs: 1, maxSamePositionInserts: 1, maxRootTypes: 1,
					persist: { load: async () => initial }
				});
				try {
					await auth.acquire('t');
					if (maxDocumentBytes < merged.length) {
						refused(auth, next, 'DOCUMENT_TOO_LARGE', maxDocumentBytes, expect.toSatisfy((actual) => actual >= merged.length));
					} else {
						expect(auth.admitUpdate('t', next)).toMatchObject(applied);
						expect(auth.diff('t')).toEqual(merged);
						expect(auth.documentBytes('t')).toBe(merged.length);
					}
				} finally {
					auth.destroy();
				}
			}
		} finally {
			reference.destroy();
		}
	});

	it('keeps duplicate decisions within the same source limits', async () => {
		const auth = createCrdtAuthority({ maxUpdateStructs: 1 });
		try {
			await auth.acquire('t');
			const update = entries(2);
			const client = () => auth.admitUpdate('t', update);
			const cluster = () => auth.admitUpdate('t', update, { source: 'cluster' });
			const tooMany = { ok: false, code: 'UPDATE_TOO_COMPLEX', limit: 1, actual: 2 };
			expect(client()).toMatchObject(tooMany);
			expect(cluster()).toMatchObject(applied);
			expect(client()).toMatchObject(tooMany);
			expect(cluster()).toMatchObject({ ok: true, code: 'DUPLICATE' });
			expect(client()).toMatchObject(tooMany);
		} finally {
			auth.destroy();
		}
	});

	it('distinguishes map names and keys containing NUL and punctuation', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		try {
			await auth.acquire('t');
			const separate = edit(2, doc => {
				doc.getMap('a').set('b\x00c', 1);
				doc.getMap('a\x00b').set('c', 2);
				doc.getMap('a\x00b').set('', 3);
				doc.getText('a\x00b\x00').insert(0, 'd');
				doc.getMap('a|1:2>').set('c', 4);
			});
			expect(auth.admitUpdate('t', separate)).toMatchObject(applied);
			expect(auth.diff('t')).toEqual(separate);
			const same = edit(3, doc => doc.getMap('a').set('b\x00c', 5));
			taken(auth, same);
		} finally {
			auth.destroy();
		}
	});

	it.each(['append', 'prepend', 'map'])('takes edits at one %s position before its parent arrives', async kind => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 2 });
		try {
			await auth.acquire('t');
			const change = (doc, value) => {
				if (kind === 'map') return doc.getMap('theme').set('name', value);
				const text = doc.getText('title');
				text.insert(kind === 'append' ? text.length : 0, value);
			};
			const seed = edit(1, doc => change(doc, 'initial'));
			const peer = id => edit(id, doc => change(doc, String(id)), seed);
			const one = peer(2);
			const two = peer(3);
			const three = peer(4);
			expect(auth.admitUpdate('t', one)).toMatchObject(applied);
			expect(auth.admitUpdate('t', Y.mergeUpdates([one, two]))).toMatchObject(applied);
			expect(auth.admitUpdate('t', two)).toMatchObject({ ok: true, code: 'DUPLICATE' });
			taken(auth, three);
			expect(auth.admitUpdate('t', Y.mergeUpdates([one, three]))).toMatchObject(duplicate);
			expect(auth.admitUpdate('t', seed)).toMatchObject(applied);
			const reference = new Y.Doc();
			try {
				for (const bytes of [seed, one, two, three]) Y.applyUpdate(reference, bytes);
				expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(reference));
			} finally {
				reference.destroy();
			}
		} finally {
			auth.destroy();
		}
	});

	it.each([
		['append', false], ['append', true], ['prepend', false], ['prepend', true],
		['map', false], ['map', true], ['new map key', false], ['new map key', true]
	])('takes live and pending %s edits at one place (pending first: %s)', async (kind, pendingFirst) => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		const editor = new Y.Doc();
		editor.clientID = 3;
		const reference = new Y.Doc();
		try {
			await auth.acquire('t');
			const insert = (doc, value) => {
				if (kind === 'map' || kind === 'new map key') return doc.getMap('theme').set('name', value);
				doc.getText('title').insert(kind === 'append' ? 1 : 0, value);
			};
			const seed = edit(1, doc => {
				if (kind === 'map') insert(doc, 'blue');
				else doc.getText('title').insert(0, 'a');
			});
			const direct = edit(2, doc => insert(doc, 'b'), seed);
			Y.applyUpdate(editor, seed);
			const updates = [];
			editor.on('update', bytes => updates.push(bytes));
			editor.getMap('meta').set('version', 1);
			insert(editor, 'c');
			const [earlier, parked] = updates;
			const [first, second] = pendingFirst ? [parked, direct] : [direct, parked];
			expect(auth.admitUpdate('t', seed)).toMatchObject(applied);
			expect(auth.admitUpdate('t', first)).toMatchObject(applied);
			taken(auth, second);
			expect(auth.admitUpdate('t', first).code).toBe('DUPLICATE');
			expect(auth.admitUpdate('t', earlier)).toMatchObject(applied);
			for (const bytes of [seed, earlier, first, second]) Y.applyUpdate(reference, bytes);
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(reference));
		} finally {
			reference.destroy();
			editor.destroy();
			auth.destroy();
		}
	});

	it.each(['text', 'map'])('takes direct and parked %s edits in a single update next to a live sibling', async kind => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 2 });
		const editor = new Y.Doc();
		editor.clientID = 4;
		try {
			await auth.acquire('t');
			const insert = (doc, value) => {
				if (kind === 'map') return doc.getMap('theme').set('name', value);
				const text = doc.getText('title');
				text.insert(text.length, value);
			};
			const seed = edit(1, doc => insert(doc, 'a'));
			const sibling = edit(2, doc => insert(doc, 'b'), seed);
			const direct = edit(3, doc => insert(doc, 'c'), seed);
			Y.applyUpdate(editor, seed);
			const updates = [];
			editor.on('update', bytes => updates.push(bytes));
			editor.getMap('meta').set('version', 1);
			insert(editor, 'd');
			const [earlier, parked] = updates;
			expect(auth.admitUpdate('t', seed)).toMatchObject(applied);
			expect(auth.admitUpdate('t', sibling)).toMatchObject(applied);
			taken(auth, Y.mergeUpdates([direct, parked]));
			expect(auth.admitUpdate('t', parked)).toMatchObject(duplicate);
			expect(auth.admitUpdate('t', direct)).toMatchObject(duplicate);
			expect(auth.admitUpdate('t', earlier)).toMatchObject(applied);
		} finally {
			editor.destroy();
			auth.destroy();
		}
	});

	it.each(['cluster', 'load'])('accepts a missing dependency of trusted %s history', async source => {
		const seed = edit(1, doc => doc.getText('title').insert(0, 'a'));
		const peer = id => edit(id, doc => doc.getText('title').insert(1, String(id)), seed);
		const history = Y.mergeUpdates([peer(2), peer(3), peer(4)]);
		const auth = createCrdtAuthority({
			maxSamePositionInserts: 2,
			persist: { load: async () => source === 'load' ? history : null }
		});
		try {
			await auth.acquire('t');
			if (source === 'cluster') {
				expect(auth.admitUpdate('t', history, { source })).toMatchObject(applied);
			}
			// The waiting history goes out with the update that releases it.
			const both = Y.mergeUpdates([seed, peer(5)]);
			expect(auth.admitUpdate('t', both)).toMatchObject({ ...applied, bytes: Y.mergeUpdates([both, history]) });
			expect(auth.admitUpdate('t', seed)).toMatchObject(duplicate);
			expect(auth.diff('t')).toEqual(Y.mergeUpdates([both, history]));
		} finally {
			auth.destroy();
		}
	});

	it('takes a partially repeated text insert while it waits for its anchor', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		const editor = new Y.Doc();
		editor.clientID = 2;
		try {
			await auth.acquire('t');
			const seed = edit(1, doc => doc.getText('title').insert(0, 's'));
			Y.applyUpdate(editor, seed);
			const vector = Y.encodeStateVector(editor);
			const text = editor.getText('title');
			text.insert(1, 'a');
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(editor, vector))).toMatchObject(applied);
			text.insert(2, 'b');
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(editor, vector))).toMatchObject(applied);
			const next = edit(3, doc => doc.getText('title').insert(1, 'x'), seed);
			taken(auth, next);
			Y.applyUpdate(editor, next);
			expect(auth.admitUpdate('t', seed)).toMatchObject(applied);
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(editor));
		} finally {
			editor.destroy();
			auth.destroy();
		}
	});

	it.each([64, 66])('gives an insert its neighbours as anchors past the comparison limit (%i sequential map writes)', async count => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 2 });
		try {
			await auth.acquire('t');
			// Different editors keep each write separate in Yjs's map history.
			for (let i = 0; i < count; i++) {
				const next = edit(i + 1, doc => doc.getMap('theme').set('name', i), auth.diff('t'));
				expect(auth.admitUpdate('t', next)).toMatchObject(applied);
			}
			const concurrent = edit(100, doc => doc.getMap('theme').set('name', 'blue'));
			if (count === 64) return taken(auth, concurrent);
			const plain = new Y.Doc();
			Y.applyUpdate(plain, auth.diff('t'));
			Y.applyUpdate(plain, concurrent);
			const { bytes } = auth.admitUpdate('t', concurrent);
			const [{ origin, rightOrigin }] = Y.decodeUpdate(bytes).structs;
			const { left, right } = plain.store.clients.get(100)[0];
			expect([origin, rightOrigin]).toEqual([left?.id ?? null, right?.id ?? null]);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getMap('theme').toJSON()).toEqual(plain.getMap('theme').toJSON());
			plain.destroy();
			replica.destroy();
		} finally {
			auth.destroy();
		}
	});

	it.each(['text', 'map'])('takes concurrent %s edits across separate updates', async kind => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 2 });
		try {
			await auth.acquire('t');
			const seed = edit(1, doc => doc.getText('title').insert(0, 'a'));
			expect(auth.admitUpdate('t', seed)).toMatchObject(applied);
			const peer = id => edit(id, doc => {
				if (kind === 'text') doc.getText('title').insert(1, 'b');
				else doc.getMap('fields').set('color', id);
			}, seed);
			expect(auth.admitUpdate('t', peer(2))).toMatchObject(applied);
			expect(auth.admitUpdate('t', peer(3))).toMatchObject(applied);
			taken(auth, peer(4));
			const sequential = edit(5, doc => {
				if (kind === 'text') doc.getText('title').insert(3, 'c');
				else doc.getMap('fields').set('theme', 'light');
			}, auth.diff('t'));
			expect(auth.admitUpdate('t', sequential)).toMatchObject(applied);
		} finally {
			auth.destroy();
		}
	});
});
