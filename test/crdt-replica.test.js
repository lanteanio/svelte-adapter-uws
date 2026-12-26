// Server-side tests for the CRDT document authority: access-record
// normalization, the reference-counted replica lifecycle, the coalesced
// (hydrate-stampede-safe) load, update merge + convergence invariants, the
// state-vector diff, the persistence schedule (debounce, max-wait force,
// update-count compaction, persist-on-empty, store-failure retry), and the
// explicit flush (per-topic durable/declined/failed/timed-out reporting, the
// deadline that keeps a wedged store from hanging shutdown, what happens to the
// state of a write the deadline abandoned, and the signal / deadline / attempt
// metadata the host's I/O receives). Time and timers are scripted through the
// injectable runtime, the same harness shape as the other plugin servers.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as Y from 'yjs';
import { createCrdtAuthority, normalizeCrdtAccess, CrdtAuthorityError, features } from '../src/plugins/crdt/replica.js';
import { setRuntimeEnv } from '../src/runtime/runtime.js';
import { installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

vi.mock(import('yjs'), async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		decodeUpdate: vi.fn(actual.decodeUpdate),
		encodeStateAsUpdate: vi.fn(actual.encodeStateAsUpdate)
	};
});

/** Drain pending microtasks (promise chains between scripted timer steps). */
const tick = async (n = 4) => {
	for (let i = 0; i < n; i++) await Promise.resolve();
};

/** A scratch client doc whose root map holds `entries`, plus its full state. */
function docWith(entries) {
	const doc = new Y.Doc();
	const m = doc.getMap('root');
	doc.transact(() => {
		for (const [k, v] of Object.entries(entries)) m.set(k, v);
	});
	return doc;
}

/** Materialize an authority topic's state into plain JSON via its full diff. */
function readState(auth, topic) {
	const full = auth.diff(topic);
	const scratch = new Y.Doc();
	Y.applyUpdate(scratch, full);
	return scratch.getMap('root').toJSON();
}

/** Capture the incremental update for one transaction on a doc. */
function captureUpdate(doc, fn) {
	let update = null;
	const grab = (u) => { update = u; };
	doc.on('update', grab);
	doc.transact(fn);
	doc.off('update', grab);
	return update;
}

it('admits anchored text inserts without a second Yjs decode', async () => {
	const editor = new Y.Doc();
	const seed = editor.getText('notes');
	seed.insert(0, 'Weekly notes');
	const initial = Y.encodeStateAsUpdate(editor);
	const authority = createCrdtAuthority({ persist: { load: async () => initial } });
	try {
		await authority.acquire('document');
		const edits = [
			() => seed.insert(0, '!'),
			() => seed.insert(seed.length, ' end'),
			() => seed.insert(4, 'résumé 📄')
		];
		for (const edit of edits) {
			const update = captureUpdate(editor, edit);
			const decodesBefore = Y.decodeUpdate.mock.calls.length;
			expect(authority.admitUpdate('document', update)).toMatchObject({ ok: true, applied: true });
			expect(Y.decodeUpdate.mock.calls).toHaveLength(decodesBefore);
			expect(authority.diff('document')).toEqual(Y.encodeStateAsUpdate(editor));
		}
	} finally {
		editor.destroy();
		authority.destroy();
	}
});

it('stores and relays an anchored text edit received before its own previous change', async () => {
	const seed = new Y.Doc();
	const editor = new Y.Doc();
	const live = new Y.Doc();
	const restored = new Y.Doc();
	seed.getText('notes').insert(0, 'ac');
	const initial = Y.encodeStateAsUpdate(seed);
	Y.applyUpdate(editor, initial);
	Y.applyUpdate(live, initial);
	const earlier = captureUpdate(editor, () => editor.getMap('meta').set('author', 'team'));
	const update = captureUpdate(editor, () => editor.getText('notes').insert(1, 'b'));
	const stores = [];
	const authority = createCrdtAuthority({ persist: {
		load: () => initial,
		store: (_topic, bytes) => { stores.push(bytes); }
	} });
	try {
		await authority.acquire('notes');
		const before = authority.diff('notes');
		expect(authority.admitUpdate('notes', update.subarray(0, -1)).code).toBe('MALFORMED_UPDATE');
		expect(authority.diff('notes')).toEqual(before);
		const held = authority.admitUpdate('notes', update);
		expect(held).toMatchObject({ ok: true, applied: true, bytes: update });
		Y.applyUpdate(live, held.bytes);
		expect((await authority.persistNow()).ok).toBe(true);
		expect(stores).toHaveLength(1);
		Y.applyUpdate(restored, stores[0]);
		expect(authority.admitUpdate('notes', update).code).toBe('DUPLICATE');
		const release = authority.admitUpdate('notes', earlier);
		expect(release.applied).toBe(true);
		for (const replica of [live, restored]) {
			Y.applyUpdate(replica, release.bytes);
			expect(replica.getText('notes').toString()).toBe('abc');
			expect(Y.encodeStateAsUpdate(replica)).toEqual(authority.diff('notes'));
		}
	} finally {
		authority.destroy();
		for (const doc of [seed, editor, live, restored]) doc.destroy();
	}
});

describe('bounded nested removals', () => {
	it.each([true, false])('fast-paths a bounded pure removal with gc=%s', async (gc) => {
		const editor = new Y.Doc({ gc });
		const root = editor.getMap('root');
		const folder = new Y.Map();
		root.set('folder', folder);
		folder.set('name', 'completed checklist');
		folder.set('entries', new Y.Array());
		folder.get('entries').push(['prepare agenda', 'publish decision']);
		const initial = Y.encodeStateAsUpdate(editor);
		const deletion = captureUpdate(editor, () => root.delete('folder'));
		const final = Y.encodeStateAsUpdate(editor);
		const auth = createCrdtAuthority({ gc, persist: { load: async () => initial } });
		try {
			await auth.acquire('t');
			const encodesBefore = Y.encodeStateAsUpdate.mock.calls.length;
			expect(auth.admitUpdate('t', deletion)).toMatchObject({ ok: true, applied: true });
			expect(Y.encodeStateAsUpdate.mock.calls).toHaveLength(encodesBefore);
			expect(auth.diff('t')).toEqual(final);
		} finally {
			auth.destroy();
			editor.destroy();
		}
	});

	it('takes a larger nested removal in the same way', async () => {
		const editor = new Y.Doc();
		const root = editor.getMap('root');
		const folder = new Y.Map();
		root.set('folder', folder);
		for (let i = 0; i < 80; i++) folder.set('note:' + i, 'completed');
		const initial = Y.encodeStateAsUpdate(editor);
		const deletion = captureUpdate(editor, () => root.delete('folder'));
		const final = Y.encodeStateAsUpdate(editor);
		const auth = createCrdtAuthority({ persist: { load: async () => initial } });
		try {
			await auth.acquire('t');
			const encodesBefore = Y.encodeStateAsUpdate.mock.calls.length;
			expect(auth.admitUpdate('t', deletion)).toMatchObject({ ok: true, applied: true });
			expect(Y.encodeStateAsUpdate.mock.calls).toHaveLength(encodesBefore);
			expect(auth.diff('t')).toEqual(final);
		} finally {
			auth.destroy();
			editor.destroy();
		}
	});

	it('refuses document growth from a normal nested removal near the byte ceiling', async () => {
		const editor = new Y.Doc({ gc: false });
		const peer = new Y.Doc({ gc: false });
		const root = editor.getMap('root');
		root.set('folder', new Y.Map());
		Y.applyUpdate(peer, Y.encodeStateAsUpdate(editor));
		peer.getMap('root').get('folder').set('title', 'team notes');
		Y.applyUpdate(editor, Y.encodeStateAsUpdate(peer));
		const initial = Y.encodeStateAsUpdate(editor);
		const deletion = captureUpdate(editor, () => root.delete('folder'));
		const final = Y.encodeStateAsUpdate(editor);
		expect(final.byteLength).toBeGreaterThan(initial.byteLength);
		const auth = createCrdtAuthority({
			gc: false,
			maxDocumentBytes: initial.byteLength,
			persist: { load: async () => initial }
		});
		try {
			await auth.acquire('t');
			const refusal = auth.admitUpdate('t', deletion);
			expect(refusal).toMatchObject({ ok: false, applied: false, code: 'DOCUMENT_TOO_LARGE' });
			expect(refusal.actual).toBeGreaterThanOrEqual(final.byteLength);
			expect(auth.diff('t')).toEqual(initial);
		} finally {
			auth.destroy();
			peer.destroy();
			editor.destroy();
		}
	});
});

it('keeps incremental subscribers and full snapshots equal through ordinary nested edits', async () => {
	const authority = createCrdtAuthority();
	const editors = [new Y.Doc(), new Y.Doc()];
	editors[0].clientID = 101;
	editors[1].clientID = 102;
	const subscriber = new Y.Doc();
	const topic = 'board:notes';
	await authority.acquire(topic);
	try {
		function submit(editor, edit) {
			const update = captureUpdate(editor, () => edit(editor.getMap('root')));
			expect(update).toBeInstanceOf(Uint8Array);
			const result = authority.admitUpdate(topic, update);
			expect(result).toMatchObject({ ok: true, applied: true });
			Y.applyUpdate(subscriber, result.bytes);
			for (const other of editors) if (other !== editor) Y.applyUpdate(other, result.bytes);
			expect(subscriber.getMap('root').toJSON()).toEqual(readState(authority, topic));
		}
		submit(editors[0], (root) => {
			root.set('text', new Y.Text('abcd'));
			root.set('left', new Y.Array());
			root.set('right', new Y.Array());
			const note = new Y.Map();
			note.set('label', 'draft');
			root.get('left').push([note]);
		});
		for (let index = 0; index < 60; index++) {
			submit(editors[index % 2], (root) => {
				if (index % 3 === 0) {
					const text = root.get('text');
					text.insert(1 + index % (text.length - 1), String(index));
				} else if (index % 3 === 1) {
					const text = root.get('text');
					text.delete(index % text.length, 1);
				} else {
					const left = root.get('left');
					const right = root.get('right');
					const [from, to] = left.length > 0 ? [left, right] : [right, left];
					const item = from.get(0);
					const moved = new Y.Map();
					moved.set('label', item.get('label'));
					moved.set('edit', index);
					from.delete(0, 1);
					to.insert(0, [moved]);
				}
			});
		}
	} finally {
		authority.destroy();
		for (const editor of editors) editor.destroy();
		subscriber.destroy();
	}
});

// Two restored copies used the same actor id for incompatible histories.
// Every submitted update is produced by a normal edit on one of the copies.
it.each(['text', 'nested'])('requires matching %s containers across restored histories', async kind => {
	const current = new Y.Doc();
	const older = new Y.Doc();
	current.clientID = older.clientID = 91;
	if (kind === 'text') {
		current.getText('notes').insert(0, 'a');
		current.getText('title').insert(0, 'c');
		older.getText('notes').insert(0, 'ac');
	} else {
		current.getMap('root').set('draft', 'archived');
		older.getMap('root').set('draft', new Y.Map());
	}
	const initial = Y.encodeStateAsUpdate(current);
	const authority = createCrdtAuthority({ persist: { load: () => initial } });
	try {
		await authority.acquire('room');
		for (const after of [false, true]) {
			const editor = new Y.Doc();
			try {
				Y.applyUpdate(editor, Y.encodeStateAsUpdate(older));
				if (after) {
					expect(authority.applyUpdate('room', captureUpdate(editor, () => editor.getMap('metadata').set('author', 'team')))).not.toBeNull();
				}
				const before = authority.diff('room');
				const update = captureUpdate(editor, () => {
					if (kind === 'text') editor.getText('notes').insert(1, 'b');
					else editor.getMap('root').get('draft').set('name', 'Agenda');
				});
				expect(authority.admitUpdate('room', update)).toMatchObject({
					ok: false, code: 'MALFORMED_UPDATE', bytes: null
				});
				expect(authority.diff('room')).toEqual(before);
				expect(authority.documentBytes('room')).toBe(before.byteLength);
			} finally { editor.destroy(); }
		}
	} finally {
		authority.destroy();
		current.destroy();
		older.destroy();
	}
});

it.each([5, 17, 91])('keeps incremental and joining replicas aligned after reordered edits (seed %i)', async seed => {
	const editors = [new Y.Doc(), new Y.Doc()];
	const live = new Y.Doc();
	const frames = [];
	const authority = createCrdtAuthority();
	let state = seed;
	const draw = n => ((state = Math.imul(1664525, state) + 1013904223 >>> 0) % n);
	try {
		await authority.acquire('notes');
		for (const [i, doc] of editors.entries()) doc.clientID = i + 1;
		for (let i = 0; i < 32; i++) {
			const editor = editors[i % 2];
			const frame = captureUpdate(editor, () => {
				const notes = editor.getArray('notes');
				if (i % 5 === 4) notes.delete(draw(notes.length), 1);
				else if (i % 3 === 2) notes.get(draw(notes.length)).set('title', 'draft-' + i);
				else {
					const row = new Y.Map();
					row.set('title', 'note-' + i);
					notes.insert(draw(notes.length + 1), [row]);
				}
			});
			frames.push(frame);
			Y.applyUpdate(editors[1 - i % 2], frame);
		}
		while (frames.length) {
			const [frame] = frames.splice(draw(frames.length), 1);
			const admitted = authority.admitUpdate('notes', frame);
			expect(admitted.ok).toBe(true);
			if (admitted.applied) Y.applyUpdate(live, admitted.bytes);
			const joining = new Y.Doc();
			try {
				Y.applyUpdate(joining, authority.diff('notes'));
				expect(joining.getArray('notes').toJSON()).toEqual(live.getArray('notes').toJSON());
				expect(Y.encodeStateVector(joining)).toEqual(Y.encodeStateVector(live));
			} finally { joining.destroy(); }
		}
		expect(live.getArray('notes').toJSON()).toEqual(editors[0].getArray('notes').toJSON());
	} finally {
		authority.destroy();
		for (const doc of [...editors, live]) doc.destroy();
	}
});

describe('normalizeCrdtAccess', () => {
	it('widens a boolean gate to all three rights', () => {
		expect(normalizeCrdtAccess(true)).toEqual({ read: true, write: true, comment: true });
		expect(normalizeCrdtAccess(false)).toEqual({ read: false, write: false, comment: false });
	});
	it('treats a truthy non-object as a boolean gate', () => {
		expect(normalizeCrdtAccess('editor')).toEqual({ read: true, write: true, comment: true });
		expect(normalizeCrdtAccess(0)).toEqual({ read: false, write: false, comment: false });
		expect(normalizeCrdtAccess(undefined)).toEqual({ read: false, write: false, comment: false });
		expect(normalizeCrdtAccess(null)).toEqual({ read: false, write: false, comment: false });
	});
	it('defaults a missing right to false (the safe choice): {read} means read-only', () => {
		expect(normalizeCrdtAccess({ read: true })).toEqual({ read: true, write: false, comment: false });
		expect(normalizeCrdtAccess({ read: true, write: true })).toEqual({ read: true, write: true, comment: false });
		expect(normalizeCrdtAccess({})).toEqual({ read: false, write: false, comment: false });
	});
	it('coerces record fields to booleans and ignores extras', () => {
		expect(normalizeCrdtAccess({ read: 1, write: '', comment: 'yes', role: 'x' }))
			.toEqual({ read: true, write: false, comment: true });
	});
});

describe('lifecycle and the coalesced load', () => {
	it('loads a cold topic from persist.load and serves its state', async () => {
		const stored = Y.encodeStateAsUpdate(docWith({ title: 'hello' }));
		const load = vi.fn(async () => stored);
		const auth = createCrdtAuthority({ persist: { load } });
		await auth.acquire('board:1');
		expect(load).toHaveBeenCalledTimes(1);
		expect(auth.has('board:1')).toBe(true);
		expect(auth.refs('board:1')).toBe(1);
		expect(readState(auth, 'board:1')).toEqual({ title: 'hello' });
		auth.destroy();
	});

	it('accepts a number[] load result and a null (brand-new) result', async () => {
		const stored = Array.from(Y.encodeStateAsUpdate(docWith({ n: 1 })));
		const auth = createCrdtAuthority({ persist: { load: async (t) => (t === 'a' ? stored : null) } });
		await auth.acquire('a');
		await auth.acquire('b');
		expect(readState(auth, 'a')).toEqual({ n: 1 });
		expect(readState(auth, 'b')).toEqual({});
		auth.destroy();
	});

	it('coalesces concurrent cold joins onto exactly one load (the stampede gate)', async () => {
		let resolveLoad;
		const load = vi.fn(() => new Promise((r) => { resolveLoad = r; }));
		const auth = createCrdtAuthority({ persist: { load } });
		const a = auth.acquire('board:1');
		const b = auth.acquire('board:1');
		const c = auth.acquire('board:1');
		await tick();
		expect(load).toHaveBeenCalledTimes(1);
		resolveLoad(null);
		await Promise.all([a, b, c]);
		expect(auth.refs('board:1')).toBe(3);
		expect(load).toHaveBeenCalledTimes(1);
		auth.destroy();
	});

	it('rejects every coalesced waiter on a failed load, then retries fresh', async () => {
		const load = vi.fn()
			.mockRejectedValueOnce(new Error('db down'))
			.mockResolvedValueOnce(null);
		const errors = [];
		const auth = createCrdtAuthority({ persist: { load }, onError: (e, info) => errors.push(info.op) });
		const a = auth.acquire('t');
		const b = auth.acquire('t');
		await expect(a).rejects.toThrow('db down');
		await expect(b).rejects.toThrow('db down');
		expect(auth.has('t')).toBe(false);
		expect(errors).toEqual(['load']);
		await auth.acquire('t');
		expect(load).toHaveBeenCalledTimes(2);
		expect(auth.has('t')).toBe(true);
		auth.destroy();
	});

	it('rejects a load result that is not bytes', async () => {
		const auth = createCrdtAuthority({ persist: { load: async () => 'not-bytes' } });
		await expect(auth.acquire('t')).rejects.toThrow('persist.load');
		expect(auth.has('t')).toBe(false);
		auth.destroy();
	});

	it('refuses to acquire after destroy', async () => {
		const auth = createCrdtAuthority();
		auth.destroy();
		await expect(auth.acquire('t')).rejects.toThrow('destroyed');
	});

	it('rejects an in-flight acquire when the authority is destroyed mid-load', async () => {
		let resolveLoad;
		const auth = createCrdtAuthority({ persist: { load: () => new Promise((r) => { resolveLoad = r; }) } });
		const pending = auth.acquire('t');
		await tick();
		auth.destroy();
		resolveLoad(null);
		await expect(pending).rejects.toThrow('destroyed');
	});
});

describe('drop (whole-document erasure)', () => {
	/** Apply one client edit to a loaded topic so its replica turns dirty. */
	function editTopic(auth, topic, entries) {
		const client = new Y.Doc();
		Y.applyUpdate(client, auth.diff(topic));
		const update = captureUpdate(client, () => {
			const m = client.getMap('root');
			for (const [k, v] of Object.entries(entries)) m.set(k, v);
		});
		auth.applyUpdate(topic, update);
	}

	it('drops a referenced replica without running any store', async () => {
		const store = vi.fn(async () => {});
		const auth = createCrdtAuthority({ persist: { load: async () => null, store } });
		await auth.acquire('board:1');
		editTopic(auth, 'board:1', { secret: 'pii' });

		expect(auth.drop('board:1')).toBe(true);
		expect(auth.has('board:1')).toBe(false);
		// The dirty state was NOT written back - an erasure must never persist
		// the state it is erasing.
		expect(store).not.toHaveBeenCalled();
		// A late release from a live holder no-ops instead of throwing.
		auth.release('board:1');
		auth.destroy();
	});

	it('returns false for an unknown topic', () => {
		const auth = createCrdtAuthority();
		expect(auth.drop('never-acquired')).toBe(false);
		auth.destroy();
	});

	it('a re-acquire after drop cold-loads from persistence', async () => {
		const stored = Y.encodeStateAsUpdate(docWith({ title: 'from-store' }));
		const load = vi.fn(async () => stored);
		const auth = createCrdtAuthority({ persist: { load } });
		await auth.acquire('board:1');
		editTopic(auth, 'board:1', { title: 'edited' });
		auth.drop('board:1');

		await auth.acquire('board:1');
		expect(load).toHaveBeenCalledTimes(2);
		// The in-memory edits died with the drop; the store copy is the truth.
		expect(readState(auth, 'board:1')).toEqual({ title: 'from-store' });
		auth.destroy();
	});

	it('live holders observe the dropped topic as unloaded', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('board:1');
		auth.drop('board:1');
		expect(auth.stateVector('board:1')).toBeNull();
		expect(auth.diff('board:1')).toBeNull();
		auth.destroy();
	});
});

describe('update merge and convergence', () => {
	let auth;
	beforeEach(async () => {
		auth = createCrdtAuthority();
		await auth.acquire('t');
	});
	afterEach(() => auth.destroy());

	it.each([false, true])('looks up edited roots without rescanning the document (out of order: %s)', delayed => {
		const client = new Y.Doc();
		const names = Array.from({ length: 64 }, (_, i) => 'list-' + i);
		const lists = names.map(name => client.getArray(name));
		client.transact(() => { for (const list of lists) list.push([0, 2]); });
		expect(auth.applyUpdate('t', Y.encodeStateAsUpdate(client))).not.toBeNull();
		const earlier = captureUpdate(client, () => client.getMap('meta').set('step', 1));
		if (!delayed) auth.applyUpdate('t', earlier);
		const next = captureUpdate(client, () => { for (const list of lists) list.insert(1, [1]); });
		const maps = Object.getPrototypeOf(client.share);
		const iterate = maps[Symbol.iterator];
		let scans = 0;
		const spy = vi.spyOn(maps, Symbol.iterator).mockImplementation(function () {
			if (this.has(names[0])) scans++;
			return iterate.call(this);
		});
		try {
			auth.applyUpdate('t', next);
			expect(auth.applyUpdate('t', next)).toBeNull();
		} finally { spy.mockRestore(); }
		expect(scans).toBeLessThan(8);
		if (delayed) auth.applyUpdate('t', earlier);
		const copy = new Y.Doc();
		Y.applyUpdate(copy, auth.diff('t'));
		for (const name of names) expect(copy.getArray(name).toArray()).toEqual([0, 1, 2]);
	});

	it('merges an inbound update and returns the normalized bytes for fan-out', () => {
		const client = docWith({});
		const update = captureUpdate(client, () => client.getMap('root').set('a', 1));
		const out = auth.applyUpdate('t', Array.from(update));
		expect(out).toBeInstanceOf(Uint8Array);
		expect(Array.from(out)).toEqual(Array.from(update));
		expect(readState(auth, 't')).toEqual({ a: 1 });
	});

	it('drops malformed bytes without corrupting the replica', () => {
		const client = docWith({});
		const update = captureUpdate(client, () => client.getMap('root').set('a', 1));
		expect(auth.applyUpdate('t', update)).not.toBe(null);
		expect(auth.applyUpdate('t', new Uint8Array([255, 254, 253, 99, 1]))).toBe(null);
		expect(auth.applyUpdate('t', [1, 2, 'x'])).toBe(null);
		expect(auth.applyUpdate('t', 'nope')).toBe(null);
		expect(auth.applyUpdate('t', new Uint8Array(0))).toBe(null);
		expect(readState(auth, 't')).toEqual({ a: 1 });
	});

	it('returns null for an unloaded topic', () => {
		expect(auth.applyUpdate('other', new Uint8Array([0, 0]))).toBe(null);
	});

	it('re-applying the same update is a no-op (idempotent merge)', () => {
		const client = docWith({});
		const update = captureUpdate(client, () => client.getMap('root').set('a', 1));
		auth.applyUpdate('t', update);
		const before = auth.diff('t');
		expect(auth.applyUpdate('t', update)).toBeNull();
		expect(Array.from(auth.diff('t'))).toEqual(Array.from(before));
	});

	it('returns null for an already-held full resync reply', () => {
		const client = docWith({ a: 1, b: 2 });
		const snapshot = Y.encodeStateAsUpdate(client);
		expect(auth.applyUpdate('t', snapshot)).not.toBeNull();
		expect(auth.applyUpdate('t', snapshot)).toBeNull();
		expect(readState(auth, 't')).toEqual({ a: 1, b: 2 });
	});

	it('does not trust a caller-owned buffer after recognizing a duplicate', () => {
		const first = new Y.Doc();
		const second = new Y.Doc();
		try {
			first.clientID = 19;
			second.clientID = 20;
			first.getMap('root').set('a', 1);
			second.getMap('root').set('a', 2);
			const bytes = Buffer.from(Y.encodeStateAsUpdate(first));
			expect(auth.applyUpdate('t', bytes)).not.toBeNull();
			expect(auth.applyUpdate('t', bytes)).toBeNull();
			const replacement = Y.encodeStateAsUpdate(second);
			expect(replacement.length).toBe(bytes.length);
			bytes.set(replacement);
			expect(auth.applyUpdate('t', bytes)).not.toBeNull();
			expect(readState(auth, 't')).toEqual({ a: 2 });
		} finally {
			first.destroy();
			second.destroy();
		}
	});

	it('accepts a delete-only change with an unchanged state vector and drops its duplicate', () => {
		const client = docWith({ a: 1 });
		auth.applyUpdate('t', Y.encodeStateAsUpdate(client));
		const before = auth.stateVector('t');
		const deletion = captureUpdate(client, () => client.getMap('root').delete('a'));
		expect(auth.applyUpdate('t', deletion)).not.toBeNull();
		expect(auth.stateVector('t')).toEqual(before);
		expect(readState(auth, 't')).toEqual({});
		expect(auth.applyUpdate('t', deletion)).toBeNull();
	});

	it.each(['insert', 'delete'])('relays a pending %s once before its predecessor arrives', kind => {
		const client = new Y.Doc();
		const receiver = new Y.Doc();
		try {
			const array = client.getArray('items');
			const first = captureUpdate(client, () => array.push(['a']));
			const second = captureUpdate(client, () => kind === 'insert' ? array.push(['b']) : array.delete(0));
			const pending = auth.applyUpdate('t', second);
			expect(pending).not.toBeNull();
			Y.applyUpdate(receiver, pending);
			expect(auth.applyUpdate('t', second)).toBeNull();
			const ready = auth.applyUpdate('t', first);
			expect(ready).not.toBeNull();
			Y.applyUpdate(receiver, ready);
			expect(receiver.getArray('items').toArray()).toEqual(kind === 'insert' ? ['a', 'b'] : []);
			expect(auth.applyUpdate('t', Y.encodeStateAsUpdate(client))).toBeNull();
		} finally {
			client.destroy();
			receiver.destroy();
		}
	});

	it('concurrent updates converge regardless of apply order', async () => {
		const auth2 = createCrdtAuthority();
		await auth2.acquire('t');
		const c1 = docWith({});
		const c2 = docWith({});
		const u1 = captureUpdate(c1, () => c1.getMap('root').set('x', 'from-c1'));
		const u2 = captureUpdate(c2, () => c2.getMap('root').set('y', 'from-c2'));
		auth.applyUpdate('t', u1);
		auth.applyUpdate('t', u2);
		auth2.applyUpdate('t', u2);
		auth2.applyUpdate('t', u1);
		expect(readState(auth, 't')).toEqual(readState(auth2, 't'));
		auth2.destroy();
	});
});

describe('state-vector diff', () => {
	it('serves the full state for a missing/empty vector and the tail for a partial one', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const client = docWith({});
		const u1 = captureUpdate(client, () => client.getMap('root').set('a', 1));
		auth.applyUpdate('t', u1);
		// A client that already holds u1 syncs: the diff must not resend it.
		const sv = Y.encodeStateVector(client);
		const u2 = captureUpdate(client, () => client.getMap('root').set('b', 2));
		auth.applyUpdate('t', u2);
		const tail = auth.diff('t', Array.from(sv));
		const full = auth.diff('t');
		expect(tail.length).toBeLessThan(full.length);
		const scratch = new Y.Doc();
		Y.applyUpdate(scratch, Y.encodeStateAsUpdate(client, Y.encodeStateVector(scratch)));
		// applying only the tail on top of u1 yields the full state
		const fromTail = new Y.Doc();
		Y.applyUpdate(fromTail, u1);
		Y.applyUpdate(fromTail, tail);
		expect(fromTail.getMap('root').toJSON()).toEqual({ a: 1, b: 2 });
		auth.destroy();
	});

	it('falls back to the full state for a malformed vector', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const client = docWith({});
		auth.applyUpdate('t', captureUpdate(client, () => client.getMap('root').set('a', 1)));
		const diff = auth.diff('t', new Uint8Array([250, 251, 252]));
		const scratch = new Y.Doc();
		Y.applyUpdate(scratch, diff);
		expect(scratch.getMap('root').toJSON()).toEqual({ a: 1 });
		auth.destroy();
	});

	it('returns null diff/stateVector for an unloaded topic and bytes for a loaded one', async () => {
		const auth = createCrdtAuthority();
		expect(auth.diff('t')).toBe(null);
		expect(auth.stateVector('t')).toBe(null);
		await auth.acquire('t');
		expect(auth.diff('t')).toBeInstanceOf(Uint8Array);
		expect(auth.stateVector('t')).toBeInstanceOf(Uint8Array);
		auth.destroy();
	});
});

describe('persistence schedule', () => {
	let stores;
	let auth;
	const edit = (topic = 't', key = 'k', value = Math.floor(1000)) => {
		const client = docWith({});
		const u = captureUpdate(client, () => client.getMap('root').set(key, value));
		return auth.applyUpdate(topic, u);
	};

	beforeEach(() => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		stores = [];
	});
	afterEach(() => {
		if (auth) auth.destroy();
		auth = null;
		releaseRuntimeClock();
		vi.useRealTimers();
	});

	const makeAuth = (opts = {}) =>
		createCrdtAuthority({
			persist: {
				load: async () => null,
				store: async (topic, bytes) => { stores.push({ topic, bytes }); }
			},
			debounceWait: 2000,
			debounceMaxWait: 5000,
			snapshotEvery: 100,
			...opts
		});

	it('does not dirty or schedule a store for duplicate updates or already-held resync state', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		const client = docWith({});
		const update = captureUpdate(client, () => client.getMap('root').set('a', 1));
		auth.applyUpdate('t', update);
		await vi.advanceTimersByTimeAsync(2100);
		expect(stores).toHaveLength(1);
		expect(auth.applyUpdate('t', update)).toBeNull();
		expect(auth.applyUpdate('t', Y.encodeStateAsUpdate(client))).toBeNull();
		await vi.advanceTimersByTimeAsync(6000);
		expect(stores).toHaveLength(1);
		auth.release('t');
		await vi.advanceTimersByTimeAsync(1);
		expect(stores).toHaveLength(1);
	});

	it('rejects truncated map updates at every prefix without mutating state or blocking a valid retry', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		const client = new Y.Doc();
		const restored = new Y.Doc();
		try {
			client.clientID = 123456;
			const valid = captureUpdate(client, () => client.getMap('root').set('title', 'hello-world'));
			expect(valid.length).toBeGreaterThan(20);
			const beforeDiff = auth.diff('t');

			// Missing only the trailing delete-set byte: without pre-validation,
			// Yjs integrates the map entry before throwing on the delete set.
			const missingFinalByte = valid.subarray(0, valid.length - 1);
			expect(auth.applyUpdate('t', missingFinalByte)).toBeNull();
			expect(Array.from(auth.diff('t'))).toEqual(Array.from(beforeDiff));
			expect(readState(auth, 't')).toEqual({});

			// Every strict prefix 1..len-1 must fail cleanly with zero state mutation.
			for (let len = 1; len < valid.length; len++) {
				expect(auth.applyUpdate('t', valid.subarray(0, len)), 'prefix ' + len).toBeNull();
				expect(Array.from(auth.diff('t')), 'diff after prefix ' + len).toEqual(Array.from(beforeDiff));
				expect(readState(auth, 't'), 'state after prefix ' + len).toEqual({});
			}

			// Empty and no-op updates stay rejected with zero store calls.
			expect(auth.applyUpdate('t', new Uint8Array(0))).toBeNull();
			expect(auth.applyUpdate('t', new Uint8Array([0, 0]))).toBeNull();
			await vi.advanceTimersByTimeAsync(6000);
			expect(stores).toHaveLength(0);

			// Retrying the complete valid update afterward succeeds, updates
			// authority, marks dirty, and persists cleanly.
			expect(auth.applyUpdate('t', valid)).not.toBeNull();
			expect(readState(auth, 't')).toEqual({ title: 'hello-world' });
			expect(auth.diff('t').length).toBeGreaterThan(beforeDiff.length);
			await vi.advanceTimersByTimeAsync(2100);
			expect(stores).toHaveLength(1);
			Y.applyUpdate(restored, stores[0].bytes);
			expect(restored.getMap('root').toJSON()).toEqual({ title: 'hello-world' });
		} finally {
			client.destroy();
			restored.destroy();
		}
	});

	it('rejects crafted updates that decode cleanly yet fail mid-apply without partial mutation', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		const client = new Y.Doc();
		const restored = new Y.Doc();
		try {
			client.clientID = 10;
			const valid = captureUpdate(client, () => client.getMap('root').set('k', 'v'));
			const client10Section = valid.subarray(1, -1);

			// Seed a GC struct on client 2 so the overlap-over-GC vector targets a live tail.
			const seedGc = new Uint8Array([1, 1, 2, 0, 0, 2, 0]);
			expect(auth.applyUpdate('t', seedGc)).not.toBeNull();
			await vi.advanceTimersByTimeAsync(2100);
			expect(stores).toHaveLength(1);
			const beforeDiff = auth.diff('t');

			// 1. Valid map entry followed by a zero-length delete-set entry.
			const zeroLenDelete = new Uint8Array([...valid.subarray(0, -1), 1, 5, 1, 0, 0]);
			// 2. Valid map entry on client 10 followed by a same-client self-origin Item on client 2.
			const selfRefItem = new Uint8Array([2, ...client10Section, 1, 2, 2, 0x84, 2, 2, 1, 0x61, 0]);
			// 3. Valid map entry on client 10 followed by an Item partially overlapping client 2's GC tail.
			const overlapGc = new Uint8Array([2, ...client10Section, 1, 2, 1, 0x04, 1, 4, 114, 111, 111, 116, 2, 97, 98, 0]);

			for (const [label, malformed] of [
				['zero-length delete', zeroLenDelete],
				['same-client self reference', selfRefItem]
			]) {
				expect(auth.applyUpdate('t', malformed), label).toBeNull();
				expect(Array.from(auth.diff('t')), label + ' diff').toEqual(Array.from(beforeDiff));
				expect(readState(auth, 't'), label + ' state').toEqual({});
			}

			await vi.advanceTimersByTimeAsync(6000);
			expect(stores).toHaveLength(1);

			// The valid entry still applies and persists, without the item that overlaps the GC tail.
			expect(auth.applyUpdate('t', overlapGc)).toEqual(valid);
			expect(readState(auth, 't')).toEqual({ k: 'v' });
			await vi.advanceTimersByTimeAsync(2100);
			expect(stores).toHaveLength(2);
			Y.applyUpdate(restored, stores[1].bytes);
			expect(restored.getMap('root').toJSON()).toEqual({ k: 'v' });
		} finally {
			client.destroy();
			restored.destroy();
		}
	});

	it('accepts legitimate reconnect updates that overlap GC tails of deleted nested types', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		const clientA = new Y.Doc();
		const clientB = new Y.Doc();
		const restored = new Y.Doc();
		try {
			clientA.clientID = 101;
			clientB.clientID = 102;
			const nested = new Y.Text();
			clientA.getMap('root').set('notes', nested);
			nested.insert(0, 'ab');
			expect(auth.applyUpdate('t', Y.encodeStateAsUpdate(clientA))).not.toBeNull();
			Y.applyUpdate(clientB, auth.diff('t'));

			// Client B deletes the nested type so the server GC converts nested items to GC(clock=1, len=2).
			const deletion = captureUpdate(clientB, () => clientB.getMap('root').delete('notes'));
			expect(auth.applyUpdate('t', deletion)).not.toBeNull();
			await vi.advanceTimersByTimeAsync(2100);
			expect(stores).toHaveLength(1);

			// Offline, Client A appends to the deleted nested text (merged into Item(clock=1, len=3))
			// and edits a live top-level key, then reconnects with full state.
			nested.insert(2, 'c');
			clientA.getMap('root').set('live', 'kept');
			const resync = Y.encodeStateAsUpdate(clientA);
			expect(auth.applyUpdate('t', resync)).not.toBeNull();
			expect(readState(auth, 't')).toEqual({ live: 'kept' });

			const flush = await auth.persistNow('t');
			expect(flush.ok).toBe(true);
			expect(flush.durable).toEqual(['t']);
			expect(stores).toHaveLength(2);
			Y.applyUpdate(restored, stores[1].bytes);
			expect(restored.getMap('root').toJSON()).toEqual({ live: 'kept' });
		} finally {
			clientA.destroy();
			clientB.destroy();
			restored.destroy();
		}
	});

	it('rejects hostile ContentDoc opts, overlong varints, trailing bytes, and invalid struct/delete sections', async () => {
		const enc = new TextEncoder();
		const writeVarUint = (out, n) => {
			let v = n;
			while (v > 0x7f) { out.push(0x80 | (v & 0x7f)); v = Math.floor(v / 128); }
			out.push(v);
		};
		const writeStr = (out, s) => {
			const b = enc.encode(s);
			writeVarUint(out, b.length);
			for (let i = 0; i < b.length; i++) out.push(b[i]);
		};
		const assertUntouched = async (malformed, label, beforeSv, beforeDiff, expectedStores) => {
			expect(auth.applyUpdate('t', malformed), label).toBeNull();
			expect(Array.from(auth.stateVector('t')), label + ' sv').toEqual(Array.from(beforeSv));
			expect(Array.from(auth.diff('t')), label + ' diff').toEqual(Array.from(beforeDiff));
			const flush = await auth.persistNow('t');
			expect(flush.ok, label + ' persistNow ok').toBe(true);
			expect(stores, label + ' stores').toHaveLength(expectedStores);
		};

		auth = makeAuth({ snapshotEvery: 2 });
		await auth.acquire('t');
		const arrClient = new Y.Doc();
		const mapClient = new Y.Doc();
		const c10 = new Y.Doc();
		const subHost = new Y.Doc();
		const restored = new Y.Doc();
		try {
			arrClient.clientID = 7;
			mapClient.clientID = 9;
			c10.clientID = 10;
			subHost.clientID = 11;

			// Seed an Item tail on client 7 (arr = ['a', 'b']) and a valid merged-deleted keyed Item tail on client 9.
			const arrInit = captureUpdate(arrClient, () => arrClient.getArray('arr').push(['a', 'b']));
			expect(auth.applyUpdate('t', arrInit)).not.toBeNull();
			mapClient.getMap('root').set('k1', 1);
			mapClient.getMap('root').set('k1', 2);
			mapClient.getMap('root').delete('k1');
			const keyedSeed = Y.encodeStateAsUpdate(mapClient);
			expect(auth.applyUpdate('t', keyedSeed)).not.toBeNull();
			await vi.advanceTimersByTimeAsync(1);
			expect(stores).toHaveLength(1);

			// Apply 1 valid update (updatesSinceStore becomes 1 of 2; snapshotEvery:2 must not fire on rejected updates).
			const validStep1 = captureUpdate(c10, () => c10.getMap('root').set('s1', 1));
			expect(auth.applyUpdate('t', validStep1)).not.toBeNull();
			expect(stores).toHaveLength(1);
			await auth.persistNow('t');
			expect(stores).toHaveLength(2);
			// Re-seed updatesSinceStore = 1 with one more clean edit so we verify rejected updates do not advance it.
			const validStep2 = captureUpdate(c10, () => c10.getMap('root').set('s2', 2));
			expect(auth.applyUpdate('t', validStep2)).not.toBeNull();
			expect(stores).toHaveLength(2);
			await auth.persistNow('t');
			expect(stores).toHaveLength(3);

			// Park an out-of-order Item on client 2 (clock=1, len=2, parent='root') in pendingStructs.
			const parkBytes = [];
			writeVarUint(parkBytes, 1);
			writeVarUint(parkBytes, 1);
			writeVarUint(parkBytes, 2);
			writeVarUint(parkBytes, 1);
			parkBytes.push(0x04); // ContentString, root parent
			writeVarUint(parkBytes, 1);
			writeStr(parkBytes, 'root');
			writeStr(parkBytes, 'bc');
			writeVarUint(parkBytes, 0);
			expect(auth.applyUpdate('t', new Uint8Array(parkBytes))).not.toBeNull();
			await auth.persistNow('t');
			expect(stores).toHaveLength(4);

			const beforeSv = auth.stateVector('t');
			const beforeDiff = auth.diff('t');

			// 1. Cross-parentSub partial overlap over client 9's keyed Item tail (root['k1'] vs root['k2']).
			const crossSub = [];
			writeVarUint(crossSub, 1);
			writeVarUint(crossSub, 1);
			writeVarUint(crossSub, 9);
			writeVarUint(crossSub, 1);
			crossSub.push(0x21); // BIT6 parentSub | ContentDeleted (1)
			writeVarUint(crossSub, 1);
			writeStr(crossSub, 'root');
			writeStr(crossSub, 'k2');
			writeVarUint(crossSub, 2);
			writeVarUint(crossSub, 0);

			const c10Edit = captureUpdate(c10, () => c10.getMap('root').set('poison', 'no'));
			const c10Section = c10Edit.subarray(1, -1);

			// 2. Crafted ContentDoc with hostile opts ({ guid: { toString: 1 } }, { gcFilter: 123 }, null opts).
			const makeBadDoc = (optsBytes) => {
				const out = [];
				writeVarUint(out, 1);
				writeVarUint(out, 1);
				writeVarUint(out, 40);
				writeVarUint(out, 0);
				out.push(0x29); // BIT6 parentSub | ContentDoc (9)
				writeVarUint(out, 1);
				writeStr(out, 'root');
				writeStr(out, 'bad');
				writeStr(out, 'sub-guid');
				for (const b of optsBytes) out.push(b);
				writeVarUint(out, 0);
				return new Uint8Array(out);
			};
			const badGuidOpts = [118, 1];
			writeStr(badGuidOpts, 'guid');
			badGuidOpts.push(118, 1);
			writeStr(badGuidOpts, 'toString');
			badGuidOpts.push(125, 1);
			const badFilterOpts = [118, 1];
			writeStr(badFilterOpts, 'gcFilter');
			badFilterOpts.push(125, 42);
			const protoMetaOpts = [118, 1];
			writeStr(protoMetaOpts, 'meta');
			protoMetaOpts.push(118, 1);
			writeStr(protoMetaOpts, '__proto__');
			protoMetaOpts.push(116, 0);

			// 3. Overlong varints (155x 0x80 + 0x00 -> NaN in lib0) and trailing garbage bytes.
			const nanVarint = new Uint8Array(156).fill(0x80);
			nanVarint[155] = 0x00;
			const nanStructs = new Uint8Array([2, ...c10Section, ...nanVarint, 50, 0, 0]);
			const nanDs = new Uint8Array([...c10Edit.subarray(0, -1), ...nanVarint]);
			const trailingGarbage = new Uint8Array([...c10Edit, 0x00]);

			// 4. Duplicate struct client, zero numberOfStructs, duplicate/unsorted/overlapping DeleteSet.
			const dupStructClient = new Uint8Array([2, ...c10Section, ...c10Section, 0]);
			const zeroStructs = new Uint8Array([1, 0, 50, 0, 0]);
			const dupDsClient = new Uint8Array([...c10Edit.subarray(0, -1), 2, 10, 1, 0, 1, 10, 1, 2, 1]);
			const unsortedDs = new Uint8Array([...c10Edit.subarray(0, -1), 1, 10, 2, 3, 1, 0, 1]);
			const overlapDs = new Uint8Array([...c10Edit.subarray(0, -1), 1, 10, 2, 0, 3, 2, 2]);

			for (const [label, malformed] of [
				['cross-parentSub overlap', new Uint8Array(crossSub)],
				['ContentDoc hostile guid opts', makeBadDoc(badGuidOpts)],
				['ContentDoc hostile gcFilter opts', makeBadDoc(badFilterOpts)],
				['ContentDoc null opts', makeBadDoc([126])],
				['ContentDoc __proto__ meta', makeBadDoc(protoMetaOpts)],
				['overlong varint in numberOfStructs', nanStructs],
				['overlong varint in ds.numClients', nanDs],
				['trailing garbage byte', trailingGarbage],
				['duplicate struct client section', dupStructClient],
				['zero numberOfStructs section', zeroStructs],
				['duplicate DeleteSet client', dupDsClient],
				['unsorted DeleteSet ranges', unsortedDs],
				['overlapping DeleteSet ranges', overlapDs]
			]) {
				await assertUntouched(malformed, label, beforeSv, beforeDiff, 4);
			}

			// Verify updatesSinceStore stayed at 0 across all rejections and valid updates still work:
			// 1) A valid subdoc (ContentDoc) applies cleanly (updatesSinceStore -> 1, no auto-store yet).
			const legSub = new Y.Doc({ gc: false, meta: { ok: true } });
			const subUpdate = captureUpdate(subHost, () => subHost.getMap('root').set('sub', legSub));
			expect(auth.applyUpdate('t', subUpdate)).not.toBeNull();
			expect(stores).toHaveLength(4);
			// 2) A valid append to arrClient (updatesSinceStore -> 2, triggers snapshotEvery:2 store).
			const arrNext = captureUpdate(arrClient, () => arrClient.getArray('arr').push(['c']));
			expect(auth.applyUpdate('t', arrNext)).not.toBeNull();
			await vi.advanceTimersByTimeAsync(1);
			expect(stores).toHaveLength(5);
			// 3) The exact valid predecessor for parked client 2 integrates cleanly.
			const validPred = [];
			writeVarUint(validPred, 1);
			writeVarUint(validPred, 1);
			writeVarUint(validPred, 2);
			writeVarUint(validPred, 0);
			validPred.push(0x04);
			writeVarUint(validPred, 1);
			writeStr(validPred, 'root');
			writeStr(validPred, 'a');
			writeVarUint(validPred, 0);
			expect(auth.applyUpdate('t', new Uint8Array(validPred))).not.toBeNull();
			const finalFlush = await auth.persistNow('t');
			expect(finalFlush.ok).toBe(true);
			expect(stores).toHaveLength(6);
			Y.applyUpdate(restored, stores[5].bytes);
			expect(restored.getArray('arr').toArray()).toEqual(['a', 'b', 'c']);
			expect(restored.getMap('root').get('poison')).toBeUndefined();
		} finally {
			arrClient.destroy();
			mapClient.destroy();
			c10.destroy();
			subHost.destroy();
			restored.destroy();
		}
	});

	it('stores a multi-unit string under a map key as deleted, however a later item or delete splits it', async () => {
		const enc = new TextEncoder();
		const writeVarUint = (out, n) => {
			let v = n;
			while (v > 0x7f) { out.push(0x80 | (v & 0x7f)); v = Math.floor(v / 128); }
			out.push(v);
		};
		const writeStr = (out, s) => {
			const b = enc.encode(s);
			writeVarUint(out, b.length);
			for (let i = 0; i < b.length; i++) out.push(b[i]);
		};
		const pushRootSet = (out, key, val) => {
			out.push(0x28); // BIT6 parentSub | ContentAny (8)
			writeVarUint(out, 1);
			writeStr(out, 'root');
			writeStr(out, key);
			writeVarUint(out, 1);
			out.push(119); // string
			writeStr(out, val);
		};
		const pushRootMap = (out, key) => {
			out.push(0x27); // BIT6 parentSub | ContentType (7)
			writeVarUint(out, 1);
			writeStr(out, 'root');
			writeStr(out, key);
			writeVarUint(out, 1); // YMap
		};

		// Variant A: single-update fresh-doc origin-split keyed item before parent Y.Map deletion.
		const variantA = [];
		writeVarUint(variantA, 1); // 1 client
		writeVarUint(variantA, 4); // 4 structs
		writeVarUint(variantA, 10);
		writeVarUint(variantA, 0);
		pushRootSet(variantA, 'hacked', 'yes'); // (10, 0)
		pushRootMap(variantA, 'sub'); // (10, 1)
		variantA.push(0x24); // BIT6 parentSub | ContentString (4) -> (10, 2..3)
		writeVarUint(variantA, 0);
		writeVarUint(variantA, 10);
		writeVarUint(variantA, 1);
		writeStr(variantA, 'k');
		writeStr(variantA, 'ab');
		variantA.push(0x84); // BIT8 origin | ContentString (4) -> (10, 4) splits (10, 2..3)
		writeVarUint(variantA, 10);
		writeVarUint(variantA, 2);
		writeStr(variantA, 'x');
		writeVarUint(variantA, 1); // DS deletes (10, 1)
		writeVarUint(variantA, 10);
		writeVarUint(variantA, 1);
		writeVarUint(variantA, 1);
		writeVarUint(variantA, 1);

		// Variant B: DeleteSet-split keyed item ((2, 0..1) split at clock 1 before deleting (10, 1)).
		const variantB = [];
		writeVarUint(variantB, 2); // 2 clients: 10 and 2
		writeVarUint(variantB, 2);
		writeVarUint(variantB, 10);
		writeVarUint(variantB, 0);
		pushRootSet(variantB, 'hacked', 'yes'); // (10, 0)
		pushRootMap(variantB, 'sub'); // (10, 1)
		writeVarUint(variantB, 1);
		writeVarUint(variantB, 2);
		writeVarUint(variantB, 0);
		variantB.push(0x24); // (2, 0..1)
		writeVarUint(variantB, 0);
		writeVarUint(variantB, 10);
		writeVarUint(variantB, 1);
		writeStr(variantB, 'k');
		writeStr(variantB, 'ab');
		writeVarUint(variantB, 2); // DS: client 2 deletes clock 1 (len 1), client 10 deletes clock 1 (len 1)
		writeVarUint(variantB, 2);
		writeVarUint(variantB, 1);
		writeVarUint(variantB, 1);
		writeVarUint(variantB, 1);
		writeVarUint(variantB, 10);
		writeVarUint(variantB, 1);
		writeVarUint(variantB, 1);
		writeVarUint(variantB, 1);

		// Variant C: inherited parentSub via origin on a multi-unit Item subsequently split.
		const variantC = [];
		writeVarUint(variantC, 1);
		writeVarUint(variantC, 5);
		writeVarUint(variantC, 10);
		writeVarUint(variantC, 0);
		pushRootSet(variantC, 'hacked', 'yes'); // (10, 0)
		pushRootMap(variantC, 'sub'); // (10, 1)
		variantC.push(0x24); // (10, 2) len 1, parentSub='k'
		writeVarUint(variantC, 0);
		writeVarUint(variantC, 10);
		writeVarUint(variantC, 1);
		writeStr(variantC, 'k');
		writeStr(variantC, 'a');
		variantC.push(0x84); // (10, 3..4) origin=(10, 2), inherits parentSub='k'
		writeVarUint(variantC, 10);
		writeVarUint(variantC, 2);
		writeStr(variantC, 'bc');
		variantC.push(0x84); // (10, 5) origin=(10, 3), splits (10, 3..4)
		writeVarUint(variantC, 10);
		writeVarUint(variantC, 3);
		writeStr(variantC, 'x');
		writeVarUint(variantC, 1); // DS deletes (10, 1)
		writeVarUint(variantC, 10);
		writeVarUint(variantC, 1);
		writeVarUint(variantC, 1);
		writeVarUint(variantC, 1);

		// Yjs throws while it applies any of the three.
		for (const [label, payload] of [
			['origin-split keyed item', new Uint8Array(variantA)],
			['delete-split keyed item', new Uint8Array(variantB)],
			['inherited parentSub split keyed item', new Uint8Array(variantC)]
		]) {
			const plain = new Y.Doc();
			expect(() => Y.applyUpdate(plain, payload), label).toThrow();
			plain.destroy();
			const authority = createCrdtAuthority();
			await authority.acquire('t');
			const viewer = new Y.Doc();
			try {
				Y.applyUpdate(viewer, authority.applyUpdate('t', payload));
				const next = captureUpdate(viewer, () => viewer.getMap('root').set('next', 1));
				expect(authority.applyUpdate('t', next), label).not.toBeNull();
				expect(readState(authority, 't'), label).toEqual({ hacked: 'yes', next: 1 });
				expect(Buffer.compare(authority.diff('t'), Y.encodeStateAsUpdate(viewer)), label).toBe(0);
			} finally {
				authority.destroy();
				viewer.destroy();
			}
		}

		// Merged deleted keyed items of a gc:false editor (covered by its delete set) stay as they are.
		auth = makeAuth();
		await auth.acquire('t');
		const noGcClient = new Y.Doc({ gc: false });
		const restored = new Y.Doc();
		try {
			noGcClient.clientID = 33;
			noGcClient.getMap('root').set('k1', 1);
			noGcClient.getMap('root').set('k1', 2);
			noGcClient.getMap('root').set('k1', 3);
			const validNoGc = Y.encodeStateAsUpdate(noGcClient);
			expect(auth.applyUpdate('t', validNoGc)).not.toBeNull();
			expect(readState(auth, 't')).toEqual({ k1: 3 });
			const flush = await auth.persistNow('t');
			expect(flush.ok).toBe(true);
			expect(stores).toHaveLength(1);
			Y.applyUpdate(restored, stores[0].bytes);
			expect(restored.getMap('root').toJSON()).toEqual({ k1: 3 });
		} finally {
			noGcClient.destroy();
			restored.destroy();
		}
	});

	it('rejects deeply nested multi-element ContentAny arrays in linear time without stack amplification', async () => {
		const enc = new TextEncoder();
		const writeVarUint = (out, n) => {
			let v = n;
			while (v > 0x7f) { out.push(0x80 | (v & 0x7f)); v = Math.floor(v / 128); }
			out.push(v);
		};
		const writeStr = (out, s) => {
			const b = enc.encode(s);
			writeVarUint(out, b.length);
			for (let i = 0; i < b.length; i++) out.push(b[i]);
		};

		const payload = [];
		writeVarUint(payload, 1); // 1 client
		writeVarUint(payload, 1); // 1 struct
		writeVarUint(payload, 99);
		writeVarUint(payload, 0);
		payload.push(0x08); // ContentAny, root parent
		writeVarUint(payload, 1);
		writeStr(payload, 'root');
		writeVarUint(payload, 1); // 1 Any item
		// 500 nested array headers each claiming 5000 elements + 64 KiB of null tags.
		for (let i = 0; i < 500; i++) {
			payload.push(117); // array tag
			writeVarUint(payload, 5000);
		}
		for (let i = 0; i < 65536; i++) payload.push(126); // null
		writeVarUint(payload, 0); // DS

		auth = makeAuth();
		await auth.acquire('t');
		const beforeSv = auth.stateVector('t');
		const beforeDiff = auth.diff('t');

		const u8 = new Uint8Array(payload);
		expect(auth.applyUpdate('t', u8)).toBeNull();
		expect(Array.from(auth.stateVector('t'))).toEqual(Array.from(beforeSv));
		expect(Array.from(auth.diff('t'))).toEqual(Array.from(beforeDiff));
		expect(await auth.persistNow('t')).toMatchObject({ ok: true, durable: ['t'], dirty: [] });
		expect(stores).toHaveLength(0);
	});

	it('does not advance the checkpoint count or postpone a dirty store on duplicates', async () => {
		auth = makeAuth({ snapshotEvery: 2 });
		await auth.acquire('t');
		const client = docWith({});
		const update = captureUpdate(client, () => client.getMap('root').set('a', 1));
		auth.applyUpdate('t', update);
		await vi.advanceTimersByTimeAsync(1500);
		expect(auth.applyUpdate('t', update)).toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		expect(stores).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(500);
		expect(stores).toHaveLength(1);
	});

	it('stores pending updates once and restores them before their predecessor arrives', async () => {
		auth = makeAuth({ snapshotEvery: 1 });
		await auth.acquire('t');
		const client = new Y.Doc();
		const restored = new Y.Doc();
		try {
			const first = captureUpdate(client, () => client.getArray('items').push(['a']));
			const second = captureUpdate(client, () => client.getArray('items').push(['b']));
			expect(auth.applyUpdate('t', second)).not.toBeNull();
			await vi.advanceTimersByTimeAsync(1);
			expect(stores).toHaveLength(1);
			Y.applyUpdate(restored, stores[0].bytes);
			Y.applyUpdate(restored, first);
			expect(restored.getArray('items').toArray()).toEqual(['a', 'b']);
			expect(auth.applyUpdate('t', second)).toBeNull();
			await vi.advanceTimersByTimeAsync(6000);
			expect(stores).toHaveLength(1);
		} finally {
			client.destroy();
			restored.destroy();
		}
	});

	it('coalesces a burst of edits into one store after debounceWait', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(500);
		edit('t', 'b');
		await vi.advanceTimersByTimeAsync(500);
		edit('t', 'c');
		expect(stores.length).toBe(0);
		await vi.advanceTimersByTimeAsync(2100);
		expect(stores.length).toBe(1);
		const scratch = new Y.Doc();
		Y.applyUpdate(scratch, stores[0].bytes);
		expect(Object.keys(scratch.getMap('root').toJSON()).sort()).toEqual(['a', 'b', 'c']);
	});

	it('reports a debounced snapshot encoding failure and retries the same dirty replica', async () => {
		const failure = new Error('snapshot encoding failed');
		const onError = vi.fn();
		auth = makeAuth({ onError });
		await auth.acquire('t');
		edit('t', 'a', true);

		const encode = vi.mocked(Y.encodeStateAsUpdate).mockImplementationOnce(() => { throw failure; });
		try {
			await vi.advanceTimersByTimeAsync(2000);
			expect(onError).toHaveBeenCalledExactlyOnceWith(failure, { topic: 't', op: 'store' });
			expect(stores).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(4999);
			expect(stores).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(1);
			expect(stores).toHaveLength(1);

			const restored = new Y.Doc();
			try {
				Y.applyUpdate(restored, stores[0].bytes);
				expect(restored.getMap('root').toJSON()).toEqual({ a: true });
			} finally {
				restored.destroy();
			}
		} finally {
			encode.mockRestore();
		}
	});

	it('forces a checkpoint at debounceMaxWait during sustained editing', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		// keep editing every 1.5s: the trailing debounce never fires on its
		// own, but the max-wait clamp forces one store by t=5000.
		for (let i = 0; i < 4; i++) {
			edit('t', 'k' + i);
			await vi.advanceTimersByTimeAsync(1500);
		}
		expect(stores.length).toBe(1);
	});

	it('compacts immediately every snapshotEvery updates', async () => {
		auth = makeAuth({ snapshotEvery: 3 });
		await auth.acquire('t');
		edit('t', 'a');
		edit('t', 'b');
		expect(stores.length).toBe(0);
		edit('t', 'c');
		await tick();
		expect(stores.length).toBe(1);
	});

	it('runs one final store on the empty transition and unloads', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await tick(8);
		expect(stores.length).toBe(1);
		expect(auth.has('t')).toBe(false);
	});

	it('a re-acquire during the on-empty store keeps the replica live', async () => {
		let releaseStore;
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: () => new Promise((r) => { releaseStore = r; })
			}
		});
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await tick();
		await auth.acquire('t'); // re-join while the final store is in flight
		releaseStore();
		await tick(8);
		expect(auth.has('t')).toBe(true);
		expect(readState(auth, 't')).toEqual({ a: expect.anything() });
	});

	it('an older store settling never unloads while a newer store is chained; the newer settlement owns the lifecycle', async () => {
		const gates = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: (topic, bytes) => new Promise((resolve, reject) => { gates.push({ resolve, reject, bytes }); })
			},
			debounceWait: 2000,
			debounceMaxWait: 5000
		});
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t'); // final store, slow in flight
		await tick();
		expect(gates.length).toBe(1);
		await auth.acquire('t'); // flap back while the store is pending
		edit('t', 'b');
		auth.release('t'); // a SECOND final store chains behind the first
		await tick();
		gates[0].resolve(); // the OLDER store settles first: must not unload
		await tick(8);
		expect(auth.has('t')).toBe(true);
		expect(gates.length).toBe(2); // the newer store is now running
		gates[1].reject(new Error('disk full')); // the NEWEST store fails
		await tick(8);
		expect(auth.has('t')).toBe(true); // dirty replica survived; retry armed
		await vi.advanceTimersByTimeAsync(5100);
		await tick(8);
		expect(gates.length).toBe(3);
		gates[2].resolve();
		await tick(8);
		expect(auth.has('t')).toBe(false); // retry succeeded, deferred unload ran
		const scratch = new Y.Doc();
		Y.applyUpdate(scratch, gates[2].bytes);
		expect(Object.keys(scratch.getMap('root').toJSON()).sort()).toEqual(['a', 'b']);
	});

	it('never unloads a dirty replica on store failure; retries and then unloads', async () => {
		const calls = [];
		let failNext = true;
		const errors = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: async (topic, bytes) => {
					calls.push(bytes);
					if (failNext) { failNext = false; throw new Error('disk full'); }
				}
			},
			debounceWait: 2000,
			debounceMaxWait: 5000,
			onError: (e, info) => errors.push(info.op)
		});
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await tick(8);
		expect(calls.length).toBe(1);
		expect(errors).toEqual(['store']);
		expect(auth.has('t')).toBe(true); // dirty replica survived the failure
		await vi.advanceTimersByTimeAsync(5100); // retry cadence
		await tick(8);
		expect(calls.length).toBe(2);
		expect(auth.has('t')).toBe(false); // retry succeeded, deferred unload ran
	});

	it('asks a rejected store again after retryAfterMs, but only for a replica without references', async () => {
		let error = Object.assign(new Error('lease held'), { retryAfterMs: 1000 });
		const attempts = [];
		auth = createCrdtAuthority({
			persist: { store: async (topic, bytes, { attempt }) => { attempts.push(attempt); if (error) throw error; } },
			debounceMaxWait: 5000
		});
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(2000);
		expect(attempts).toEqual([1]);
		await vi.advanceTimersByTimeAsync(4900);
		expect(attempts).toEqual([1]); // somebody is there: the usual pace
		auth.release('t');
		await vi.advanceTimersByTimeAsync(2500);
		expect(attempts).toEqual([1, 2, 3, 4]);
		// Never slower than the usual pace, never a hot loop, and an ordinary failure waits.
		for (const [retryAfterMs, wait] of [[60000, 5000], [0, 100], [NaN, 5000], ['1', 5000], [undefined, 5000]]) {
			error = Object.assign(new Error('failed'), { retryAfterMs });
			await vi.advanceTimersByTimeAsync(5000);
			attempts.length = 0;
			auth.persistNow('t', { timeout: 0 });
			await vi.advanceTimersByTimeAsync(0);
			expect(attempts, String(retryAfterMs)).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(wait - 1);
			expect(attempts, String(retryAfterMs)).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(attempts, String(retryAfterMs)).toHaveLength(2);
		}
		error = null;
		await vi.advanceTimersByTimeAsync(5000);
		expect(auth.has('t')).toBe(false);
	});

	it('goes back to the usual pace when a write hangs after one that asked for a retry', async () => {
		let calls = 0;
		auth = createCrdtAuthority({
			debounceMaxWait: 5000,
			persist: { store: () => {
				if (++calls === 1) throw Object.assign(new Error('lease held'), { retryAfterMs: 200 });
				return new Promise(() => {});
			} }
		});
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await vi.advanceTimersByTimeAsync(200);
		expect(calls).toBe(2);
		auth.persistNow({ timeout: 100 });
		await vi.advanceTimersByTimeAsync(5000);
		expect(calls).toBe(2);
		await vi.advanceTimersByTimeAsync(200);
		expect(calls).toBe(3);
	});

	it('spreads the retries of many documents and never stores bytes that the host changed', async () => {
		const at = new Map();
		let busy = true;
		const start = Date.now();
		auth = createCrdtAuthority({ debounceMaxWait: 1200, persist: { store: async (topic, bytes) => {
			if (!at.has(topic)) at.set(topic, []);
			at.get(topic).push(Date.now() - start);
			if (busy) { bytes.fill(0); throw Object.assign(new Error('lease held'), { retryAfterMs: 1000 }); }
			const doc = new Y.Doc();
			Y.applyUpdate(doc, bytes);
			expect(doc.getMap('root').toJSON()).toEqual({ a: 1000 });
		} } });
		for (let i = 0; i < 300; i++) {
			await auth.acquire('t' + i);
			edit('t' + i, 'a');
			auth.release('t' + i);
		}
		await vi.advanceTimersByTimeAsync(2100);
		const second = [...at.values()].map((times) => times[1]);
		expect(Math.min(...second)).toBeGreaterThanOrEqual(1000);
		expect(Math.max(...second)).toBe(1200); // never later than the usual pace
		expect(new Set(second).size).toBeGreaterThan(80);
		busy = false;
		await vi.advanceTimersByTimeAsync(2100);
		expect(auth.size()).toBe(0);
		// One that is alone again does not wait for the others.
		busy = true;
		await auth.acquire('last');
		edit('last', 'a');
		auth.release('last');
		await vi.advanceTimersByTimeAsync(1000);
		expect(at.get('last')).toHaveLength(2);
	});

	it('writes an edit that comes after the same bytes were refused several times', async () => {
		const written = [];
		let busy = true;
		auth = createCrdtAuthority({ persist: { store: async (_topic, bytes) => {
			const doc = new Y.Doc();
			Y.applyUpdate(doc, bytes);
			written.push(Object.keys(doc.getMap('root').toJSON()).sort().join());
			if (busy) throw Object.assign(new Error('lease held'), { retryAfterMs: 200 });
		} } });
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await vi.advanceTimersByTimeAsync(700);
		expect(written.length).toBeGreaterThan(2);
		edit('t', 'b');
		busy = false;
		await vi.advanceTimersByTimeAsync(5000);
		expect(written.at(-1)).toBe('a,b');
		expect(auth.size()).toBe(0);
	});

	it('writes nothing any more for a document erased while its store waits', async () => {
		const store = vi.fn(async () => { throw Object.assign(new Error('lease held'), { retryAfterMs: 200 }); });
		auth = createCrdtAuthority({ persist: { store } });
		await auth.acquire('t');
		edit('t', 'a');
		const flushed = auth.persistNow('t');
		auth.release('t');
		await vi.advanceTimersByTimeAsync(300);
		expect(auth.drop('t')).toBe(true);
		const calls = store.mock.calls.length;
		await vi.advanceTimersByTimeAsync(200);
		expect(await flushed).toMatchObject({ ok: false, failed: ['t'], timedOut: [] });
		await vi.advanceTimersByTimeAsync(20000);
		expect(store).toHaveBeenCalledTimes(calls);
	});

	it('has nothing left to store of a document erased during a flush', async () => {
		let finish;
		auth = createCrdtAuthority({ persist: { store: (topic) => topic === 'slow' ? new Promise((resolve) => { finish = resolve; }) : undefined } });
		for (const topic of ['t', 'slow']) {
			await auth.acquire(topic);
			edit(topic, 'a');
		}
		const flushed = auth.persistNow();
		await tick(8);
		edit('t', 'b');
		auth.drop('t');
		finish();
		expect(await flushed).toMatchObject({ ok: true, durable: ['t', 'slow'], dirty: [] });
	});

	it('queues one write behind a store that hangs, with the newest edits', async () => {
		const writes = [];
		auth = createCrdtAuthority({ snapshotEvery: 1, persist: { store: (_topic, bytes) => new Promise((_resolve, reject) => { writes.push({ bytes, reject }); }) } });
		await auth.acquire('t');
		let flushed;
		for (let i = 0; i < 20; i++) {
			edit('t', 'k' + i);
			if (i === 10) flushed = auth.persistNow({ timeout: Infinity });
			await vi.advanceTimersByTimeAsync(3000);
		}
		expect(writes).toHaveLength(1);
		writes[0].reject(new Error('timeout'));
		await tick();
		expect(writes).toHaveLength(2);
		const doc = new Y.Doc();
		Y.applyUpdate(doc, writes[1].bytes);
		expect(doc.getMap('root').size).toBe(20);
		auth.destroy();
		expect(await flushed).toMatchObject({ ok: false });
	});

	it('unloads when the newest write has landed, although an older one still hangs', async () => {
		const writes = [];
		auth = createCrdtAuthority({ debounceMaxWait: 5000, persist: { store: (_topic, _bytes, { signal }) => new Promise((resolve) => { writes.push({ signal, resolve }); }) } });
		await auth.acquire('t');
		edit('t', 'a');
		auth.persistNow({ timeout: Infinity });
		await tick();
		edit('t', 'b');
		auth.persistNow({ timeout: 500 });
		await vi.advanceTimersByTimeAsync(5600); // the short one gave its write up, the retry does not wait for the hanging one
		expect(writes).toHaveLength(2);
		writes[1].resolve();
		await tick(8);
		auth.release('t');
		await tick(8);
		expect(auth.has('t')).toBe(false);
		expect(writes[0].signal.aborted).toBe(true);
	});

	it('unloads without storing when no store hook is configured', async () => {
		auth = createCrdtAuthority({ persist: { load: async () => null } });
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await tick(8);
		expect(auth.has('t')).toBe(false);
	});

	it('a declined store (store returns false) keeps the topic dirty and re-probes at the max-wait cadence', async () => {
		let allow = false;
		const writes = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: async (topic, bytes) => {
					if (!allow) return false;
					writes.push({ topic, bytes });
				}
			},
			debounceWait: 2000,
			debounceMaxWait: 5000
		});
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(2100); // first scheduled store
		await tick();
		expect(writes).toHaveLength(0); // declined
		expect(auth.has('t')).toBe(true); // still loaded, still dirty
		allow = true;
		await vi.advanceTimersByTimeAsync(5100);
		await tick(8);
		expect(writes).toHaveLength(1);
		const scratch = new Y.Doc();
		Y.applyUpdate(scratch, writes[0].bytes);
		expect(Object.keys(scratch.getMap('root').toJSON())).toEqual(['a']);
	});

	it('a declined final store still unloads the replica (the host says the data is safe elsewhere)', async () => {
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: async () => false
			}
		});
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await tick(8);
		// A host that always declines must not pin replicas.
		expect(auth.has('t')).toBe(false);
	});

	it('keeps an edit that arrives and is stored in the turn after the last release', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		auth.release('t');
		edit('t', 'a');
		const flushed = auth.persistNow('t');
		await tick(12);
		expect(await flushed).toMatchObject({ ok: true, durable: ['t'] });
		expect(stores).toHaveLength(1);
		expect(auth.has('t')).toBe(false);
	});

	it('skips the final store when persistOnEmpty is off', async () => {
		auth = makeAuth({ persistOnEmpty: false });
		await auth.acquire('t');
		edit('t', 'a');
		auth.release('t');
		await tick(8);
		expect(stores.length).toBe(0);
		expect(auth.has('t')).toBe(false);
	});

	it('persistNow forces a store immediately and clears the schedule', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		edit('t', 'a');
		await auth.persistNow('t');
		expect(stores.length).toBe(1);
		await vi.advanceTimersByTimeAsync(10000);
		expect(stores.length).toBe(1); // the pending debounce was consumed
	});

	it('destroy cancels every pending schedule', async () => {
		auth = makeAuth();
		await auth.acquire('t');
		edit('t', 'a');
		auth.destroy();
		await vi.advanceTimersByTimeAsync(10000);
		expect(stores.length).toBe(0);
		auth = null;
	});
});

describe('explicit flush (persistNow)', () => {
	let auth;
	const edit = (topic = 't', key = 'k', value = 1) => {
		const client = docWith({});
		const u = captureUpdate(client, () => client.getMap('root').set(key, value));
		return auth.applyUpdate(topic, u);
	};

	beforeEach(() => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
	});
	afterEach(() => {
		if (auth) auth.destroy();
		auth = null;
		releaseRuntimeClock();
		vi.useRealTimers();
	});

	it('reports the flushed topic as durable when the store lands', async () => {
		auth = createCrdtAuthority({ persist: { load: async () => null, store: async () => {} } });
		await auth.acquire('t');
		edit('t', 'a');
		expect(await auth.persistNow()).toEqual({
			ok: true, durable: ['t'], declined: [], failed: [], timedOut: [], dirty: []
		});
	});

	it('reports a rejecting store instead of resolving as if the bytes were durable', async () => {
		const errors = [];
		auth = createCrdtAuthority({
			persist: { load: async () => null, store: async () => { throw new Error('disk full'); } },
			onError: (e, info) => errors.push(info.op)
		});
		await auth.acquire('t');
		edit('t', 'a');
		const result = await auth.persistNow();
		expect(result.ok).toBe(false);
		expect(result.failed).toEqual(['t']);
		expect(result.durable).toEqual([]);
		expect(result.dirty).toEqual(['t']);
		expect(errors).toEqual(['store']);
	});

	it('reports a declined store as declined, distinct from durable', async () => {
		auth = createCrdtAuthority({ persist: { load: async () => null, store: async () => false } });
		await auth.acquire('t');
		edit('t', 'a');
		const result = await auth.persistNow();
		expect(result.ok).toBe(false);
		expect(result.declined).toEqual(['t']);
		expect(result.durable).toEqual([]);
		expect(result.dirty).toEqual(['t']);
	});

	it('times out a never-settling store instead of waiting forever, and aborts its signal', async () => {
		let handed = null;
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: (topic, bytes, info) => { handed = info; return new Promise(() => {}); }
			},
			flushTimeout: 500
		});
		await auth.acquire('t');
		edit('t', 'a');
		let settled = null;
		const flush = auth.persistNow().then((r) => { settled = r; });
		await tick(8);
		expect(settled).toBe(null); // still waiting on the store
		expect(handed.signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(600);
		await flush;
		expect(settled.ok).toBe(false);
		expect(settled.timedOut).toEqual(['t']);
		expect(settled.durable).toEqual([]);
		expect(settled.dirty).toEqual(['t']);
		expect(handed.signal.aborted).toBe(true);
	});

	it('puts a timed-out store back on the retry schedule instead of dropping the state', async () => {
		const calls = [];
		auth = createCrdtAuthority({
			// The worst case the deadline exists for: a host that never answers
			// and never honours the abort either.
			persist: {
				load: async () => null,
				store: (topic, bytes) => { calls.push(bytes); return new Promise(() => {}); }
			},
			flushTimeout: 500,
			debounceMaxWait: 2000
		});
		await auth.acquire('t');
		edit('t', 'a');
		let settled = null;
		const flush = auth.persistNow().then((r) => { settled = r; });
		await vi.advanceTimersByTimeAsync(600);
		await flush;
		expect(settled.timedOut).toEqual(['t']);
		expect(calls.length).toBe(1);
		// The capture cleared the dirty flag; abandoning the write has to put it
		// back, or the state sits in memory with nothing left to write it.
		await vi.advanceTimersByTimeAsync(2100);
		await tick(8);
		expect(calls.length).toBe(2); // the schedule tried again
		expect(auth.has('t')).toBe(true);
	});

	it('never reads a store the deadline abandoned as durable, and the next flush really writes', async () => {
		const written = [];
		let stalled = true;
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				// A host that honours the abort the obvious way: it gives up on
				// the write - having written nothing - and RESOLVES.
				store: (topic, bytes, info) => new Promise((resolve) => {
					if (!stalled) { written.push(bytes); resolve(); return; }
					info.signal.addEventListener('abort', () => resolve());
				})
			},
			flushTimeout: 500,
			debounceMaxWait: 2000
		});
		await auth.acquire('t');
		edit('t', 'a');
		let first = null;
		const flush = auth.persistNow().then((r) => { first = r; });
		await vi.advanceTimersByTimeAsync(600);
		await flush;
		expect(first.timedOut).toEqual(['t']);
		expect(written).toHaveLength(0);
		await tick(8); // the abandoned write resolves, claiming a write it never did
		stalled = false;
		const second = await auth.persistNow();
		expect(written).toHaveLength(1); // the bytes finally left the process
		const scratch = new Y.Doc();
		Y.applyUpdate(scratch, written[0]);
		expect(Object.keys(scratch.getMap('root').toJSON())).toEqual(['a']);
		expect(second).toEqual({
			ok: true, durable: ['t'], declined: [], failed: [], timedOut: [], dirty: []
		});
	});

	it('never issues a write whose signal has already fired', async () => {
		const seen = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: (topic, bytes, info) => { seen.push(info.signal.aborted); return new Promise(() => {}); }
			},
			debounceWait: 2000,
			debounceMaxWait: 60000,
			flushTimeout: 500
		});
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(2100); // the scheduled write, wedged
		await tick(8);
		expect(seen).toEqual([false]);
		edit('t', 'b');
		const flush = auth.persistNow(); // a second write, queued behind the wedged one
		await vi.advanceTimersByTimeAsync(600);
		expect((await flush).timedOut).toEqual(['t']);
		await tick(8);
		// Releasing the wedged write lets the queued one start. It was cancelled
		// before it was ever dispatched, so it must not reach the host at all:
		// a write handed a signal that already fired is a write nobody wants.
		expect(seen).toEqual([false]);
	});

	it('an abandoned write never resets the retry count by answering late', async () => {
		const attempts = [];
		let mode = 'fail';
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: (topic, bytes, info) => {
					attempts.push(info.attempt);
					if (mode === 'fail') return Promise.reject(new Error('disk full'));
					// Abandons the write on abort and resolves, having written
					// nothing - the shape that looks like success from outside.
					if (mode === 'stall') return new Promise((resolve) => { info.signal.addEventListener('abort', () => resolve()); });
					return Promise.resolve();
				}
			},
			flushTimeout: 500,
			debounceWait: 2000,
			debounceMaxWait: 2000,
			onError: () => {}
		});
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(2100); // scheduled write, rejects
		await tick(8);
		expect(attempts).toEqual([1]);
		mode = 'stall';
		const flush = auth.persistNow();
		await vi.advanceTimersByTimeAsync(600); // budget expires, the write is abandoned
		expect((await flush).timedOut).toEqual(['t']);
		await tick(8); // the abandoned write now resolves
		mode = 'ok';
		await auth.persistNow();
		// Three writes of the same unstored state, two of which did not stick.
		// A write the flush gave up on cannot claim the count back.
		expect(attempts).toEqual([1, 2, 3]);
	});

	it('a short-budget flush does not cancel the write a longer-budget flush is waiting on', async () => {
		const written = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				// A legitimately slow but perfectly healthy write.
				store: (topic, bytes, info) => new Promise((resolve, reject) => {
					const t = setTimeout(() => { written.push(bytes); resolve(); }, 800);
					info.signal.addEventListener('abort', () => { clearTimeout(t); reject(info.signal.reason); });
				})
			}
		});
		await auth.acquire('t');
		edit('t', 'a');
		let short = null;
		let long = null;
		const a = auth.persistNow({ timeout: 100 }).then((r) => { short = r; });
		const b = auth.persistNow({ timeout: 5000 }).then((r) => { long = r; });
		await vi.advanceTimersByTimeAsync(1000);
		await Promise.all([a, b]);
		// The short budget answers only for itself.
		expect(short.timedOut).toEqual(['t']);
		// The write it did not own ran to completion for the caller that still
		// had budget for it.
		expect(long.durable).toEqual(['t']);
		expect(long.ok).toBe(true);
		expect(written).toHaveLength(1);
	});

	it('hands a store the longest budget waiting on it, so a host that sizes its own timeout by the deadline does not fail the long flush', async () => {
		const written = [];
		const deadlines = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				// A host that does exactly what the deadline documents: it bounds
				// its own I/O by it.
				store: (topic, bytes, info) => new Promise((resolve, reject) => {
					deadlines.push(info.deadline);
					const budget = setTimeout(
						() => reject(new Error('statement timeout')),
						info.deadline - Date.now()
					);
					const write = setTimeout(() => {
						clearTimeout(budget);
						written.push(bytes);
						resolve();
					}, 800);
					info.signal.addEventListener('abort', () => {
						clearTimeout(budget);
						clearTimeout(write);
						reject(info.signal.reason);
					});
				})
			}
		});
		await auth.acquire('t');
		edit('t', 'a');
		const at = Date.now();
		let short = null;
		let long = null;
		const a = auth.persistNow({ timeout: 100 }).then((r) => { short = r; });
		const b = auth.persistNow({ timeout: 5000 }).then((r) => { long = r; });
		await vi.advanceTimersByTimeAsync(1000);
		await Promise.all([a, b]);

		// One write, told the LATER of the two budgets. Stamping it with the
		// arming flush's own 100 ms instead makes the host abort at 96 ms and the
		// long flush fail with nothing written - the short budget deciding for
		// everybody through the hint rather than through the signal.
		expect(deadlines).toEqual([at + 5000]);
		expect(written).toHaveLength(1);
		expect(short.timedOut).toEqual(['t']);
		expect(long.durable).toEqual(['t']);
		expect(long.ok).toBe(true);
	});

	it('does not widen the deadline of a write already dispatched, but keeps that write alive', async () => {
		const deadlines = [];
		let handed = null;
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: (topic, bytes, info) => {
					deadlines.push(info.deadline);
					handed = info;
					return new Promise(() => {});
				}
			}
		});
		await auth.acquire('t');
		edit('t', 'a');
		const at = Date.now();
		const short = auth.persistNow({ timeout: 100 });
		await tick(8); // the store is dispatched, holding the 100 ms reading
		const long = auth.persistNow({ timeout: 5000 });
		await vi.advanceTimersByTimeAsync(200);
		expect((await short).timedOut).toEqual(['t']);

		// The residual the deadline documents: a flush that joins after the write
		// went out cannot change the reading the host already took.
		expect(deadlines).toEqual([at + 100]);
		// What the long flush does get is the signal - the short flush is no
		// longer the last waiter, so the write keeps running for it.
		expect(handed.signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(5000);
		expect((await long).timedOut).toEqual(['t']);
		expect(handed.signal.aborted).toBe(true);
	});

	it('an edit does not restart a topic whose rescheduled write also wedged - only persistNow does', async () => {
		const dispatched = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				// Wedged forever, and it ignores the abort as well.
				store: (topic, bytes) => { dispatched.push(bytes); return new Promise(() => {}); }
			},
			flushTimeout: 500,
			debounceWait: 100,
			debounceMaxWait: 1000
		});
		await auth.acquire('t');
		edit('t', 'a');
		const first = auth.persistNow();
		await vi.advanceTimersByTimeAsync(600);
		expect((await first).timedOut).toEqual(['t']);

		await vi.advanceTimersByTimeAsync(1100); // the one rescheduled write
		await tick(8);
		expect(dispatched).toHaveLength(2);

		// Traffic alone does not recover it: the edit's own capture queues behind
		// the wedged write and is never dispatched. An operator told that the next
		// edit heals the topic would schedule no periodic flush and never persist
		// this document again.
		edit('t', 'b');
		await vi.advanceTimersByTimeAsync(3000);
		await tick(8);
		expect(dispatched).toHaveLength(2);

		// Only a flush deadline abandons the wedged write and frees the chain.
		const second = auth.persistNow();
		await vi.advanceTimersByTimeAsync(600);
		expect((await second).timedOut).toEqual(['t']);
		await vi.advanceTimersByTimeAsync(1100);
		await tick(8);
		expect(dispatched).toHaveLength(3);
	});

	it('attempt counts retries of the same unstored state, not writes', async () => {
		const attempts = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				// Healthy, just slow: every write lands.
				store: async (topic, bytes, info) => {
					attempts.push(info.attempt);
					await new Promise((r) => { setTimeout(r, 120); });
				}
			},
			snapshotEvery: 1
		});
		await auth.acquire('t');
		for (let i = 0; i < 6; i++) {
			edit('t', 'k' + i);
			await vi.advanceTimersByTimeAsync(100);
		}
		await vi.advanceTimersByTimeAsync(3000);
		// Sustained editing against a working backend is not a retry storm: a
		// host backing off or paging on `attempt` must not be told otherwise.
		expect(attempts).toEqual([1, 1, 1, 1, 1, 1]);
	});

	it('does not report an error for a store its own teardown cancelled', async () => {
		const errors = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				// The common shape of honouring an abort: reject with the reason.
				store: (topic, bytes, info) => new Promise((resolve, reject) => {
					info.signal.addEventListener('abort', () => reject(info.signal.reason));
				})
			},
			debounceWait: 2000,
			onError: (e, info) => errors.push(info.op)
		});
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(2100);
		await tick(8);
		auth.destroy();
		await tick(8);
		// Shutting down is not a persistence fault; an operator's handler must
		// not page on every clean exit that had writes in flight.
		expect(errors).toEqual([]);
		auth = null;
	});

	it('does not report an error for a load its own drop cancelled', async () => {
		const errors = [];
		auth = createCrdtAuthority({
			persist: {
				load: (topic, info) => new Promise((resolve, reject) => {
					info.signal.addEventListener('abort', () => reject(info.signal.reason));
				})
			},
			onError: (e, info) => errors.push(info.op)
		});
		const joining = auth.acquire('t');
		await tick();
		auth.drop('t');
		await expect(joining).rejects.toThrow();
		await tick(8);
		expect(errors).toEqual([]);
	});

	it('still reports a store the flush deadline cancelled: that host really ran out of budget', async () => {
		const errors = [];
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: (topic, bytes, info) => new Promise((resolve, reject) => {
					info.signal.addEventListener('abort', () => reject(info.signal.reason));
				})
			},
			flushTimeout: 500,
			onError: (e, info) => errors.push(info.op)
		});
		await auth.acquire('t');
		edit('t', 'a');
		const flush = auth.persistNow();
		await vi.advanceTimersByTimeAsync(600);
		await flush;
		await tick(8);
		expect(errors).toEqual(['store']);
	});

	it('a topic array throws instead of silently flushing every topic', async () => {
		const writes = [];
		auth = createCrdtAuthority({
			persist: { load: async () => null, store: async (topic) => { writes.push(topic); } }
		});
		await auth.acquire('a');
		await auth.acquire('b');
		edit('a', 'x');
		edit('b', 'x');
		expect(() => auth.persistNow(['a'])).toThrow('crdt: persistNow topic must be a string');
		await tick(8);
		expect(writes).toEqual([]);
	});

	it('waits for a slow store when the caller opts out with Infinity', async () => {
		let releaseStore;
		auth = createCrdtAuthority({
			persist: { load: async () => null, store: () => new Promise((r) => { releaseStore = r; }) },
			flushTimeout: 500
		});
		await auth.acquire('t');
		edit('t', 'a');
		let settled = null;
		const flush = auth.persistNow({ timeout: Infinity }).then((r) => { settled = r; });
		await vi.advanceTimersByTimeAsync(5000);
		expect(settled).toBe(null); // the default budget did not apply
		releaseStore();
		await flush;
		expect(settled.ok).toBe(true);
		expect(settled.durable).toEqual(['t']);
	});

	it('reports each topic of an every-topic flush separately', async () => {
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: async (topic) => {
					if (topic === 'b') throw new Error('disk full');
					if (topic === 'c') return false;
				}
			}
		});
		await auth.acquire('a');
		await auth.acquire('b');
		await auth.acquire('c');
		edit('a', 'x');
		edit('b', 'x');
		edit('c', 'x');
		const result = await auth.persistNow();
		expect(result.ok).toBe(false);
		expect(result.durable).toEqual(['a']);
		expect(result.failed).toEqual(['b']);
		expect(result.declined).toEqual(['c']);
		expect(result.dirty.slice().sort()).toEqual(['b', 'c']);
	});

	it('flushes only the named topic', async () => {
		const writes = [];
		auth = createCrdtAuthority({
			persist: { load: async () => null, store: async (topic) => { writes.push(topic); } }
		});
		await auth.acquire('a');
		await auth.acquire('b');
		edit('a', 'x');
		edit('b', 'x');
		const result = await auth.persistNow('a');
		expect(writes).toEqual(['a']);
		expect(result.durable).toEqual(['a']);
		expect(result.dirty).toEqual([]);
	});

	it('flushing an unknown topic reports an empty, successful flush', async () => {
		auth = createCrdtAuthority({ persist: { load: async () => null, store: async () => {} } });
		expect(await auth.persistNow('never-acquired')).toEqual({
			ok: true, durable: [], declined: [], failed: [], timedOut: [], dirty: []
		});
	});

	it('repeats a store that asked for it until the budget ends', async () => {
		let held = true;
		const store = vi.fn(async () => { if (held) throw Object.assign(new Error('lease held'), { retryAfterMs: 200 }); });
		auth = createCrdtAuthority({ persist: { load: async () => null, store } });
		await auth.acquire('t');
		edit('t', 'a');
		const short = auth.persistNow({ timeout: 500 });
		await vi.advanceTimersByTimeAsync(499);
		expect(await short).toMatchObject({ ok: false, failed: ['t'], timedOut: [], dirty: ['t'] });
		expect(store).toHaveBeenCalledTimes(4); // at 0, 200 and 400 ms, and shortly before the end
		const long = auth.persistNow();
		await vi.advanceTimersByTimeAsync(300);
		held = false;
		await vi.advanceTimersByTimeAsync(200);
		expect(await long).toMatchObject({ ok: true, durable: ['t'] });
	});

	it.each([
		[10_000, 9000],
		[1000, 750],
		[Infinity, 10_000] // never later than the usual pace
	])('asks once more shortly before the budget ends when the store wants to wait longer (%s ms)', async (timeout, second) => {
		const asked = [];
		const start = Date.now();
		const store = async () => {
			asked.push(Date.now() - start);
			if (asked.length === 1) throw Object.assign(new Error('lease held'), { retryAfterMs: 60_000 });
		};
		auth = createCrdtAuthority({ persist: { load: async () => null, store } });
		await auth.acquire('t');
		edit('t', 'a');
		const flushed = auth.persistNow({ timeout });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await flushed).toMatchObject({ ok: true });
		expect(asked).toEqual([0, second]);
	});

	it('goes on while the store asks for it, however often the visitor types', async () => {
		const start = Date.now();
		auth = createCrdtAuthority({ snapshotEvery: 1, persist: { load: async () => null, store: async () => {
			const refused = Date.now() - start < 1000;
			await new Promise((resolve) => setTimeout(resolve, 300));
			if (refused) throw Object.assign(new Error('lease held'), { retryAfterMs: 200 });
		} } });
		await auth.acquire('t');
		edit('t', 'a');
		const flushed = auth.persistNow();
		await vi.advanceTimersByTimeAsync(100);
		// Each edit queues the next write while one is refused.
		for (let i = 0; i < 6; i++) {
			edit('t', 'k' + i);
			await vi.advanceTimersByTimeAsync(300);
		}
		expect(await flushed).toMatchObject({ durable: ['t'], failed: [], dirty: ['t'] });
	});

	it('goes on for a flush whose newer write a shorter one gave up', async () => {
		const start = Date.now();
		auth = createCrdtAuthority({ persist: { load: async () => null, store: async () => {
			if (Date.now() > start) return;
			await new Promise((resolve) => setTimeout(resolve, 1000));
			throw Object.assign(new Error('lease held'), { retryAfterMs: 200 });
		} } });
		await auth.acquire('t');
		edit('t', 'a');
		const long = auth.persistNow();
		await vi.advanceTimersByTimeAsync(10);
		edit('t', 'b');
		const short = auth.persistNow({ timeout: 300 });
		await vi.advanceTimersByTimeAsync(1300);
		expect(await short).toMatchObject({ ok: false, timedOut: ['t'] });
		expect(await long).toMatchObject({ ok: true, durable: ['t'] });
	});

	it('writes again after a store that rejected without an error', async () => {
		let calls = 0;
		auth = createCrdtAuthority({ persist: { load: async () => null, store: () => ++calls === 1 ? Promise.reject() : undefined } });
		await auth.acquire('t');
		edit('t', 'a');
		expect(await auth.persistNow()).toMatchObject({ ok: false, failed: ['t'] });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(calls).toBe(2);
		expect(await auth.persistNow()).toMatchObject({ ok: true });
	});

	it('has nothing to store of a document that is still loading', async () => {
		let load;
		auth = createCrdtAuthority({ persist: { load: () => new Promise((resolve) => { load = resolve; }), store: async () => {} } });
		const opened = auth.acquire('t');
		await tick();
		expect(await auth.persistNow()).toMatchObject({ ok: true, dirty: [] });
		load(null);
		await opened;
	});

	it('does not ask again for a flush that has answered, when the timers run late', async () => {
		const store = vi.fn(() => new Promise((_resolve, reject) => {
			setTimeout(() => reject(Object.assign(new Error('lease held'), { retryAfterMs: 290 })), 200);
		}));
		auth = createCrdtAuthority({ persist: { load: async () => null, store } });
		await auth.acquire('t');
		edit('t', 'a');
		const start = Date.now();
		setRuntimeEnv({ clock: { now: () => start, monotonic: () => start } });
		const flushed = auth.persistNow({ timeout: 300 });
		await vi.advanceTimersByTimeAsync(300);
		expect(await flushed).toMatchObject({ ok: false, failed: ['t'] });
		await vi.advanceTimersByTimeAsync(1000);
		expect(store).toHaveBeenCalledTimes(1);
	});

	it('goes on with the newer write when the visitor types and leaves during a refused one', async () => {
		const start = Date.now();
		let stored;
		auth = createCrdtAuthority({ persist: { load: async () => null, store: async (_topic, bytes) => {
			const refused = Date.now() - start < 1000;
			await new Promise((resolve) => setTimeout(resolve, 150));
			if (refused) throw Object.assign(new Error('lease held'), { retryAfterMs: 200 });
			const doc = new Y.Doc();
			Y.applyUpdate(doc, bytes);
			stored = Object.keys(doc.getMap('root').toJSON()).sort();
		} } });
		await auth.acquire('t');
		edit('t', 'a');
		let result;
		const flushed = auth.persistNow().then((value) => { result = value; });
		await vi.advanceTimersByTimeAsync(50);
		edit('t', 'b');
		auth.release('t');
		await vi.advanceTimersByTimeAsync(800);
		expect(result).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1000);
		await flushed;
		expect(result).toMatchObject({ ok: true, durable: ['t'], dirty: [] });
		expect(stored).toEqual(['a', 'b']);
	});

	it.each([
		['stored', { durable: ['t'], failed: [] }, 300],
		['failed', { durable: [], failed: ['t'] }, 600] // with the write queued at 300 ms
	])('does not wait for what is typed after the call (%s)', async (outcome, expected, took) => {
		auth = createCrdtAuthority({ snapshotEvery: 1, persist: { load: async () => null, store: async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			if (outcome === 'failed') throw new Error('disk full');
		} } });
		await auth.acquire('t');
		edit('t', 'a');
		const start = Date.now();
		let at;
		const flushed = auth.persistNow({ timeout: Infinity }).then((value) => { at = Date.now() - start; return value; });
		for (let i = 0; i < 40; i++) {
			await vi.advanceTimersByTimeAsync(50);
			edit('t', 'k' + i);
		}
		expect(at).toBe(took);
		// The newer edits are not stored yet, and it says so.
		expect(await flushed).toMatchObject({ ok: false, ...expected, dirty: ['t'] });
	});

	it('leaves a newer write alone when its own has landed and the budget ends', async () => {
		const signals = [];
		auth = createCrdtAuthority({ persist: { load: async () => null, store: (_topic, _bytes, { signal }) => {
			signals.push(signal);
			return new Promise((resolve) => setTimeout(resolve, signals.length === 1 ? 100 : 5000));
		} } });
		await auth.acquire('t');
		edit('t', 'a');
		const flushed = auth.persistNow({ timeout: 1000 });
		await vi.advanceTimersByTimeAsync(50);
		edit('t', 'b');
		auth.release('t');
		await vi.advanceTimersByTimeAsync(1000);
		expect(await flushed).toMatchObject({ ok: false, durable: ['t'], timedOut: [], dirty: ['t'] });
		expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
		await vi.advanceTimersByTimeAsync(5000);
		expect(auth.has('t')).toBe(false);
		expect(signals).toHaveLength(2);
	});

	it.each(['destroy', 'budget'])('leaves no timer behind (%s)', async (end) => {
		const store = vi.fn(async () => { throw Object.assign(new Error('lease held'), { retryAfterMs: 9000 }); });
		auth = createCrdtAuthority({ persist: { load: async () => null, store } });
		await auth.acquire('t');
		edit('t', 'a');
		const flushed = auth.persistNow({ timeout: end === 'budget' ? 300 : 20_000 });
		await vi.advanceTimersByTimeAsync(300);
		auth.destroy();
		expect(await flushed).toMatchObject({ ok: false, failed: ['t'] });
		expect(vi.getTimerCount()).toBe(0);
		expect(store).toHaveBeenCalledTimes(end === 'budget' ? 2 : 1);
	});

	it('claims nothing durable when no store hook is configured', async () => {
		auth = createCrdtAuthority();
		await auth.acquire('t');
		await auth.acquire('untouched');
		edit('t', 'a');
		const result = await auth.persistNow();
		expect(result.durable).toEqual([]);
		// Only the topic holding edits is at risk; an unedited one is not dirty.
		expect(result.dirty).toEqual(['t']);
		// An authority with no store hook cannot make bytes durable, so the
		// one-line shutdown check must not wave those edits through.
		expect(result.ok).toBe(false);
	});

	it('ok tracks dirty, so a topic edited during the flush is not reported as a clean shutdown', async () => {
		let releaseStore;
		auth = createCrdtAuthority({
			persist: { load: async () => null, store: () => new Promise((r) => { releaseStore = r; }) }
		});
		await auth.acquire('t');
		edit('t', 'a');
		const flush = auth.persistNow({ timeout: Infinity });
		await tick();
		edit('t', 'b'); // an edit the in-flight capture does not contain
		releaseStore();
		const result = await flush;
		expect(result.durable).toEqual(['t']);
		expect(result.dirty).toEqual(['t']);
		expect(result.ok).toBe(false);
	});

	it('hands the store a signal, the flush deadline and a retry-counting attempt', async () => {
		const infos = [];
		let failNext = true;
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: async (topic, bytes, info) => {
					infos.push({ deadline: info.deadline, attempt: info.attempt, aborted: info.signal.aborted });
					if (failNext) { failNext = false; throw new Error('disk full'); }
				}
			},
			debounceWait: 2000,
			debounceMaxWait: 5000
		});
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(2100); // the scheduled store: nobody is waiting
		await tick(8);
		expect(infos[0]).toEqual({ deadline: null, attempt: 1, aborted: false });
		await vi.advanceTimersByTimeAsync(5100); // the retry after the failure
		await tick(8);
		expect(infos[1].attempt).toBe(2);
		expect(infos[1].deadline).toBe(null);
		// A durable store restarts the count; an explicit flush carries its
		// deadline through to the host so its own I/O can respect it.
		edit('t', 'b');
		const at = Date.now();
		await auth.persistNow({ timeout: 1000 });
		expect(infos[2].attempt).toBe(1);
		expect(infos[2].deadline).toBe(at + 1000);
	});

	it('aborts an in-flight store when the authority is destroyed', async () => {
		let handed = null;
		auth = createCrdtAuthority({
			persist: {
				load: async () => null,
				store: (topic, bytes, info) => { handed = info; return new Promise(() => {}); }
			},
			debounceWait: 2000
		});
		await auth.acquire('t');
		edit('t', 'a');
		await vi.advanceTimersByTimeAsync(2100);
		await tick();
		expect(handed.signal.aborted).toBe(false);
		auth.destroy();
		expect(handed.signal.aborted).toBe(true);
		auth = null;
	});

	it('aborts an in-flight load when the topic is erased', async () => {
		let handed = null;
		auth = createCrdtAuthority({
			persist: { load: (topic, info) => { handed = info; return new Promise(() => {}); } }
		});
		void auth.acquire('t');
		await tick();
		expect(handed.signal.aborted).toBe(false);
		auth.drop('t');
		expect(handed.signal.aborted).toBe(true);
	});

	it('rejects a malformed flush budget or topic eagerly', async () => {
		expect(() => createCrdtAuthority({ flushTimeout: -1 })).toThrow('flushTimeout');
		expect(() => createCrdtAuthority({ flushTimeout: 'soon' })).toThrow('flushTimeout');
		auth = createCrdtAuthority();
		expect(() => auth.persistNow(5)).toThrow('topic');
		expect(() => auth.persistNow(['a', 'b'])).toThrow('topic');
		expect(() => auth.persistNow('t', 'later')).toThrow('options');
		expect(() => auth.persistNow('t', ['later'])).toThrow('options');
		expect(() => auth.persistNow({ timeout: -1 })).toThrow('timeout');
		expect(() => auth.persistNow('t', { timeout: 'later' })).toThrow('timeout');
	});
});

describe('option validation', () => {
	it('rejects malformed options eagerly', () => {
		expect(() => createCrdtAuthority(null)).toThrow('options');
		expect(() => createCrdtAuthority({ persist: 5 })).toThrow('persist');
		expect(() => createCrdtAuthority({ persist: { load: 1 } })).toThrow('persist.load');
		expect(() => createCrdtAuthority({ persist: { store: 1 } })).toThrow('persist.store');
		expect(() => createCrdtAuthority({ debounceWait: -1 })).toThrow('debounceWait');
		expect(() => createCrdtAuthority({ snapshotEvery: 0 })).toThrow('snapshotEvery');
		expect(() => createCrdtAuthority({ onError: 'x' })).toThrow('onError');
		expect(() => createCrdtAuthority({ maxUpdateBytes: 0 })).toThrow('maxUpdateBytes');
		expect(() => createCrdtAuthority({ maxUpdateBytes: -1 })).toThrow('maxUpdateBytes');
		expect(() => createCrdtAuthority({ maxUpdateBytes: 1.5 })).toThrow('maxUpdateBytes');
		expect(() => createCrdtAuthority({ maxUpdateBytes: Infinity })).toThrow('maxUpdateBytes');
		expect(() => createCrdtAuthority({ maxUpdateBytes: '100' })).toThrow('maxUpdateBytes');
		expect(() => createCrdtAuthority({ maxDocumentBytes: 0 })).toThrow('maxDocumentBytes');
		expect(() => createCrdtAuthority({ maxDocumentBytes: 1 })).toThrow('maxDocumentBytes');
		expect(() => createCrdtAuthority({ maxDocumentBytes: NaN })).toThrow('maxDocumentBytes');
		expect(() => createCrdtAuthority({ maxClusterUpdateBytes: 0 })).toThrow('maxClusterUpdateBytes');
		expect(() => createCrdtAuthority({ maxClusterUpdateBytes: -10 })).toThrow('maxClusterUpdateBytes');
	});

	it('accepts maxDocumentBytes === 2 (canonical empty document) and serves its diff', async () => {
		const a = createCrdtAuthority({ maxDocumentBytes: 2 });
		await a.acquire('empty');
		expect(a.documentBytes('empty')).toBe(2);
		expect(a.diff('empty')).toEqual(new Uint8Array([0, 0]));
		a.destroy();
	});

	it('treats null byte ceilings as defaults', () => {
		const a = createCrdtAuthority({ maxUpdateBytes: null, maxDocumentBytes: null, maxClusterUpdateBytes: null });
		expect(features.documentBudget).toBe(true);
		a.destroy();
	});
});

/** Encode an unsigned LEB128 varint (Yjs / lib0 format). */
function varUint(n) {
	const out = [];
	let v = n;
	while (v > 0x7f) {
		out.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	out.push(v & 0x7f);
	return out;
}

describe('document and update byte budgets', () => {
	it('bounds an out-of-order text suffix without encoding the integrated document', async () => {
		const editor = new Y.Doc();
		const peer = new Y.Doc();
		const notes = editor.getText('notes');
		notes.insert(0, 'Notes for the weekly meeting. '.repeat(1024));
		const initial = Y.encodeStateAsUpdate(editor);
		Y.applyUpdate(peer, initial);
		const edits = ['One ', 'two ', 'three.'].map((text) =>
			captureUpdate(editor, () => notes.insert(notes.length, text))
		);
		const authority = createCrdtAuthority({ persist: { load: async () => initial } });
		const tight = createCrdtAuthority({
			maxDocumentBytes: initial.byteLength,
			persist: { load: async () => initial }
		});
		try {
			await authority.acquire('notes');
			await tight.acquire('notes');
			for (const edit of [edits[2], edits[1]]) {
				const start = Y.encodeStateAsUpdate.mock.calls.length;
				const result = authority.admitUpdate('notes', edit);
				expect(result).toMatchObject({ ok: true, applied: true });
				expect(Y.encodeStateAsUpdate.mock.calls).toHaveLength(start);
				Y.applyUpdate(peer, edit);
				const snapshot = Y.encodeStateAsUpdate(peer);
				const retainedBytes = snapshot.byteLength + peer.store.pendingStructs.update.byteLength;
				expect(result.documentBytes).toBeGreaterThanOrEqual(retainedBytes);
				expect(authority.documentBytes('notes')).toBe(retainedBytes);
				expect(authority.diff('notes')).toEqual(snapshot);
				expect(tight.admitUpdate('notes', edit)).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE' });
				expect(tight.diff('notes')).toEqual(initial);
			}
			expect(authority.admitUpdate('notes', edits[1])).toMatchObject({ ok: true, code: 'DUPLICATE' });
			expect(authority.admitUpdate('notes', edits[0])).toMatchObject({ ok: true, applied: true });
			expect(authority.diff('notes')).toEqual(Y.encodeStateAsUpdate(editor));
		} finally {
			editor.destroy();
			peer.destroy();
			authority.destroy();
			tight.destroy();
		}
	});

	it('keeps ordinary edits direct after a partial fill and after reloading the same snapshot', async () => {
		const editor = docWith({ title: 'notes' });
		const first = new Y.Doc();
		const second = new Y.Doc();
		const third = new Y.Doc();
		const reference = new Y.Doc();
		const initial = Y.encodeStateAsUpdate(editor);
		Y.applyUpdate(reference, initial);
		const firstText = first.getText('notes');
		const fill = captureUpdate(first, () => firstText.insert(0, 'first'));
		const tail = captureUpdate(first, () => firstText.insert(firstText.length, '!'));
		const secondText = second.getText('notes');
		secondText.insert(0, 'second');
		const pending = captureUpdate(second, () => secondText.insert(secondText.length, '!'));
		const thirdText = third.getText('notes');
		thirdText.insert(0, 'third');
		const deletion = captureUpdate(third, () => thirdText.delete(0, 1));
		let stored;
		const authority = createCrdtAuthority({
			persist: { load: async () => initial, store: async (_, bytes) => { stored = bytes; } },
			snapshotEvery: 4
		});
		const restored = createCrdtAuthority({ persist: { load: async () => stored } });
		try {
			await authority.acquire('t');
			for (const frame of [tail, pending, deletion]) {
				expect(authority.admitUpdate('t', frame)).toMatchObject({ ok: true, applied: true });
				Y.applyUpdate(reference, frame);
			}
			const beforeFill = Y.encodeStateAsUpdate.mock.calls.length;
			expect(authority.admitUpdate('t', fill)).toMatchObject({ ok: true, applied: true });
			// The snapshot that is stored.
			expect(Y.encodeStateAsUpdate.mock.calls.length - beforeFill).toBeLessThanOrEqual(1);
			Y.applyUpdate(reference, fill);
			expect(reference.store.pendingStructs).not.toBeNull();
			expect(reference.store.pendingDs).not.toBeNull();
			await tick();
			expect(stored).toEqual(Y.encodeStateAsUpdate(reference));
			await restored.acquire('t');
			const edit = captureUpdate(editor, () => editor.getMap('root').set('author', 'team'));
			Y.applyUpdate(reference, edit);
			const snapshot = Y.encodeStateAsUpdate(reference);
			const exact = snapshot.byteLength + reference.store.pendingStructs.update.byteLength + reference.store.pendingDs.byteLength;
			for (const replica of [authority, restored]) {
				const before = Y.encodeStateAsUpdate.mock.calls.length;
				const result = replica.admitUpdate('t', edit);
				expect(result).toMatchObject({ ok: true, applied: true });
				expect(Y.encodeStateAsUpdate.mock.calls).toHaveLength(before);
				expect(result.documentBytes).toBeGreaterThanOrEqual(exact);
				expect(replica.documentBytes('t')).toBe(exact);
				expect(replica.diff('t')).toEqual(snapshot);
			}
		} finally {
			for (const replica of [authority, restored, editor, first, second, third, reference]) replica.destroy();
		}
	});

	// One frame that leaves pending state behind (a struct past its client's
	// clock, a struct anchored on a client the replica has never seen, or a
	// delete of a range nobody has written yet) must not push every later
	// unrelated edit through an encode of the whole document.
	it.each(['clock gap', 'multiple gap items', 'GC with pending delete', 'unknown origin', 'unknown range delete'])(
		'encodes nothing for deferred changes and unrelated edits (%s)',
		async (kind) => {
			const editor = new Y.Doc();
			const notes = editor.getText('notes');
			const root = editor.getMap('root');
			notes.insert(0, 'Agenda for the planning meeting. '.repeat(64));
			root.set('owner', 'ops');
			for (let i = 0; i < 3; i++) {
				const entry = new Y.Map();
				root.set('entry:' + i, entry);
				entry.set('n', i);
			}
			const initial = Y.encodeStateAsUpdate(editor);
			const peer = new Y.Doc();
			const origin = new Y.Doc();
			let missing;
			let frame;
			if (kind === 'clock gap') {
				const text = peer.getText('notes');
				missing = captureUpdate(peer, () => text.insert(0, 'early '));
				frame = captureUpdate(peer, () => text.insert(text.length, 'late'));
			} else if (kind === 'multiple gap items') {
				const text = peer.getText('notes');
				missing = captureUpdate(peer, () => text.insert(0, 'early '));
				frame = captureUpdate(peer, () => {
					text.insert(text.length, 'late');
					peer.getMap('meta').set('author', 'team');
				});
			} else if (kind === 'GC with pending delete') {
				const parent = peer.getMap('meta');
				const child = new Y.Map();
				missing = captureUpdate(peer, () => parent.set('draft', child));
				const prior = Y.encodeStateVector(peer);
				child.set('note', 'discarded');
				parent.delete('draft');
				frame = Y.encodeStateAsUpdate(peer, prior);
				expect(Y.decodeUpdate(frame).structs[0]).toBeInstanceOf(Y.GC);
			} else if (kind === 'unknown origin') {
				missing = captureUpdate(origin, () => origin.getText('notes').insert(0, 'anchor'));
				Y.applyUpdate(peer, missing);
				frame = captureUpdate(peer, () => peer.getText('notes').insert(3, 'ed'));
			} else {
				missing = captureUpdate(peer, () => peer.getText('notes').insert(0, 'draft'));
				frame = captureUpdate(peer, () => peer.getText('notes').delete(0, 5));
			}
			const reference = new Y.Doc();
			Y.applyUpdate(reference, initial);
			const retainedBytes = () => Y.encodeStateAsUpdate(reference).byteLength
				+ (reference.store.pendingStructs?.update.byteLength ?? 0)
				+ (reference.store.pendingDs?.byteLength ?? 0);
			Y.applyUpdate(reference, frame);
			expect(reference.store.pendingStructs !== null || reference.store.pendingDs !== null).toBe(true);
			const authority = createCrdtAuthority({ persist: { load: async () => initial } });
			// Its ceiling is the retained size once the frame is merged, and a few
			// bytes because the authority goes by what the frame can add at most.
			const tight = createCrdtAuthority({
				maxDocumentBytes: retainedBytes() + 40,
				persist: { load: async () => initial }
			});
			try {
				await authority.acquire('t');
				await tight.acquire('t');
				const before = Y.encodeStateAsUpdate.mock.calls.length;
				const held = authority.admitUpdate('t', frame);
				expect(held).toMatchObject({ ok: true, applied: true });
				expect(held.bytes).toEqual(frame);
				expect(authority.admitUpdate('t', frame)).toMatchObject({ ok: true, code: 'DUPLICATE' });
				expect(Y.encodeStateAsUpdate.mock.calls).toHaveLength(before);
				expect(held.documentBytes).toBeGreaterThanOrEqual(retainedBytes());
				expect(authority.documentBytes('t')).toBe(retainedBytes());
				expect(tight.admitUpdate('t', frame)).toMatchObject({ ok: true, applied: true });
				const tightBefore = tight.diff('t');
				const edits = [
					() => notes.insert(0, '!'.repeat(40)),
					() => root.set('owner', 'platform'),
					() => root.delete('entry:0'),
					() => notes.insert(notes.length, ' Done.')
				];
				for (const [i, edit] of edits.entries()) {
					const update = captureUpdate(editor, edit);
					if (i === 0) {
						// The ceiling still holds with pending state retained,
						// and a refusal leaves the replica untouched.
						expect(tight.admitUpdate('t', update)).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE' });
						expect(tight.diff('t')).toEqual(tightBefore);
					}
					const encodes = Y.encodeStateAsUpdate.mock.calls.length;
					const result = authority.admitUpdate('t', update);
					expect(result).toMatchObject({ ok: true, applied: true });
					expect(Y.encodeStateAsUpdate.mock.calls).toHaveLength(encodes);
					Y.applyUpdate(reference, update);
					expect(result.documentBytes).toBeGreaterThanOrEqual(retainedBytes());
				}
				expect(authority.documentBytes('t')).toBe(retainedBytes());
				expect(authority.diff('t')).toEqual(Y.encodeStateAsUpdate(reference));

				// Filling the hole integrates the pending state exactly as Yjs does.
				expect(authority.admitUpdate('t', missing)).toMatchObject({ ok: true, applied: true });
				Y.applyUpdate(reference, missing);
				expect(reference.store.pendingStructs).toBeNull();
				expect(reference.store.pendingDs).toBeNull();
				expect(authority.diff('t')).toEqual(Y.encodeStateAsUpdate(reference));
				expect(authority.documentBytes('t')).toBe(retainedBytes());
			} finally {
				authority.destroy();
				tight.destroy();
				editor.destroy();
				peer.destroy();
				origin.destroy();
				reference.destroy();
			}
		}
	);

	it('bounds repeated unique-update growth (10x 100 KiB reproducer) under the default 1 MiB ceiling with zero partial mutation', async () => {
		let stores = 0;
		const auth = createCrdtAuthority({
			persist: { load: async () => null, store: async () => { stores++; } }
		});
		await auth.acquire('room');
		expect(auth.documentBytes('room')).toBe(2);

		// Each ~100 KiB unique update from a distinct client grows retained state.
		const chunk = 'x'.repeat(100 * 1024);
		let accepted = 0;
		let refused = null;
		for (let i = 0; i < 12; i++) {
			const c = new Y.Doc();
			c.getMap('root').set('k' + i, chunk + i);
			const u = Y.encodeStateAsUpdate(c);
			const svBefore = auth.stateVector('room');
			const diffBefore = auth.diff('room');
			const bytesBefore = auth.documentBytes('room');
			const res = auth.admitUpdate('room', u);
			if (res.applied) {
				accepted++;
				expect(res.code).toBe(null);
				expect(res.bytes).toBeInstanceOf(Uint8Array);
				expect(auth.documentBytes('room')).toBeLessThanOrEqual(1024 * 1024);
			} else {
				refused = res;
				expect(res.code).toBe('DOCUMENT_TOO_LARGE');
				expect(res.bytes).toBe(null);
				expect(res.limit).toBe(1024 * 1024);
				expect(res.actual).toBeGreaterThan(1024 * 1024);
				// Zero partial mutation on refusal.
				expect(auth.stateVector('room')).toEqual(svBefore);
				expect(Buffer.compare(auth.diff('room'), diffBefore)).toBe(0);
				expect(auth.documentBytes('room')).toBe(bytesBefore);
				expect(auth.applyUpdate('room', u)).toBe(null);
				expect(auth.stateVector('room')).toEqual(svBefore);
				break;
			}
		}
		expect(accepted).toBeGreaterThanOrEqual(9);
		expect(accepted).toBeLessThanOrEqual(10);
		expect(refused).not.toBe(null);

		const flush = await auth.persistNow('room');
		expect(flush.ok).toBe(true);
		expect(stores).toBe(1);

		// Deleting existing entries reclaims document budget so subsequent edits succeed.
		const editor = new Y.Doc();
		Y.applyUpdate(editor, auth.diff('room'));
		const del = captureUpdate(editor, () => {
			const m = editor.getMap('root');
			m.delete('k0');
			m.delete('k1');
		});
		expect(auth.admitUpdate('room', del).applied).toBe(true);
		expect(auth.documentBytes('room')).toBeLessThan(900 * 1024);
		const fresh = new Y.Doc();
		fresh.getMap('root').set('afterDelete', 'y'.repeat(50 * 1024));
		expect(auth.admitUpdate('room', Y.encodeStateAsUpdate(fresh)).applied).toBe(true);
		expect(readState(auth, 'room').afterDelete).toHaveLength(50 * 1024);
		auth.destroy();
	});

	it('refuses oversized single client updates before copying or decoding (Uint8Array and number[])', async () => {
		const auth = createCrdtAuthority({ maxUpdateBytes: 64, maxDocumentBytes: 4096 });
		await auth.acquire('t');
		const ok = Y.encodeStateAsUpdate(docWith({ a: 'ok' }));
		expect(auth.admitUpdate('t', ok).applied).toBe(true);
		const svBefore = auth.stateVector('t');
		const bytesBefore = auth.documentBytes('t');

		const big = Y.encodeStateAsUpdate(docWith({ payload: 'z'.repeat(120) }));
		expect(big.byteLength).toBeGreaterThan(64);
		const r1 = auth.admitUpdate('t', big);
		expect(r1).toEqual({
			ok: false,
			applied: false,
			code: 'UPDATE_TOO_LARGE',
			bytes: null,
			limit: 64,
			actual: big.byteLength,
			documentBytes: bytesBefore
		});
		expect(auth.applyUpdate('t', big)).toBe(null);

		// Oversized number[] is rejected by length before copying into a Uint8Array.
		const bigArr = new Array(65).fill(0);
		const r2 = auth.admitUpdate('t', bigArr);
		expect(r2).toEqual({
			ok: false,
			applied: false,
			code: 'UPDATE_TOO_LARGE',
			bytes: null,
			limit: 64,
			actual: 65,
			documentBytes: bytesBefore
		});

		expect(auth.stateVector('t')).toEqual(svBefore);
		expect(auth.documentBytes('t')).toBe(bytesBefore);
		expect(readState(auth, 't')).toEqual({ a: 'ok' });
		auth.destroy();
	});

	it('counts pendingStructs and pendingDs from disconnected clocks against maxDocumentBytes', async () => {
		const src = new Y.Doc();
		src.clientID = 77;
		const txt = src.getText('t');
		// First transaction establishes clock 0..9 (withheld so later updates stay pending).
		const u0 = captureUpdate(src, () => { txt.insert(0, '0123456789'); });
		// Subsequent disconnected inserts & a delete accumulate in pendingStructs + pendingDs.
		const pendingUpdates = [];
		for (let i = 0; i < 6; i++) {
			pendingUpdates.push(captureUpdate(src, () => { txt.insert(txt.length, 'p'.repeat(24) + i); }));
		}
		const pendingDel = captureUpdate(src, () => { txt.delete(0, 5); });

		const auth = createCrdtAuthority({ maxUpdateBytes: 512, maxDocumentBytes: 320 });
		await auth.acquire('t');

		// Apply first disconnected update + delete -> retained doc has pendingStructs + pendingDs.
		const rFirst = auth.admitUpdate('t', pendingUpdates[0]);
		expect(rFirst.applied).toBe(true);
		const rDel = auth.admitUpdate('t', pendingDel);
		expect(rDel.applied).toBe(true);
		// Measured documentBytes MUST exceed raw encoded state because pending buffers are counted.
		expect(auth.documentBytes('t')).toBeGreaterThan(auth.diff('t').byteLength);

		let refused = null;
		for (let i = 1; i < pendingUpdates.length; i++) {
			const svBefore = auth.stateVector('t');
			const diffBefore = auth.diff('t');
			const bytesBefore = auth.documentBytes('t');
			const res = auth.admitUpdate('t', pendingUpdates[i]);
			if (!res.applied) {
				refused = res;
				expect(res.code).toBe('DOCUMENT_TOO_LARGE');
				expect(res.limit).toBe(320);
				expect(res.actual).toBeGreaterThan(320);
				expect(auth.stateVector('t')).toEqual(svBefore);
				expect(auth.diff('t')).toEqual(diffBefore);
				expect(auth.documentBytes('t')).toBe(bytesBefore);
				break;
			}
		}
		expect(refused).not.toBe(null);

		// Delivering the missing predecessor integrates pending structs and still converges cleanly.
		const rPred = auth.admitUpdate('t', u0);
		expect(rPred.applied).toBe(true);
		const check = new Y.Doc();
		Y.applyUpdate(check, auth.diff('t'));
		expect(check.getText('t').toString().startsWith('56789' + 'p'.repeat(24) + '0')).toBe(true);
		auth.destroy();
	});

	it('refuses delete expansion even when beforeBytes + updateBytes <= maxDocumentBytes', async () => {
		// With gc: false, splitting one ContentString via alternating single-char deletes
		// keeps every character plus per-split Item headers, so post-merge encoded state
		// exceeds beforeBytes + updateBytes.
		const seed = new Y.Doc({ gc: false });
		seed.clientID = 555;
		const text = seed.getText('t');
		const uInsert = captureUpdate(seed, () => { text.insert(0, 'a'.repeat(80)); });
		const uSplitDel = captureUpdate(seed, () => {
			for (let pos = 78; pos >= 0; pos -= 2) text.delete(pos, 1);
		});

		// Measure exact before and expanded-after sizes on an offline doc.
		const probe = new Y.Doc({ gc: false });
		Y.applyUpdate(probe, uInsert);
		const beforeBytes = Y.encodeStateAsUpdate(probe).byteLength;
		Y.applyUpdate(probe, uSplitDel);
		const afterBytes = Y.encodeStateAsUpdate(probe).byteLength;
		expect(afterBytes).toBeGreaterThan(beforeBytes + uSplitDel.byteLength);

		// Place ceiling strictly between naive sum (before + update) and real post-merge size.
		const ceiling = beforeBytes + uSplitDel.byteLength + 1;
		expect(ceiling).toBeLessThan(afterBytes);

		const auth = createCrdtAuthority({ gc: false, maxUpdateBytes: 1024, maxDocumentBytes: ceiling });
		await auth.acquire('t');
		expect(auth.admitUpdate('t', uInsert).applied).toBe(true);
		expect(auth.documentBytes('t')).toBe(beforeBytes);

		const svBefore = auth.stateVector('t');
		const diffBefore = auth.diff('t');
		const res = auth.admitUpdate('t', uSplitDel);
		expect(res).toMatchObject({ ok: false, applied: false, code: 'DOCUMENT_TOO_LARGE', bytes: null, limit: ceiling, documentBytes: beforeBytes });
		// What it could be at most.
		expect(res.actual).toBeGreaterThanOrEqual(afterBytes);
		// Zero partial mutation: live document still has all 80 unsplit characters.
		expect(auth.stateVector('t')).toEqual(svBefore);
		expect(auth.diff('t')).toEqual(diffBefore);
		expect(auth.documentBytes('t')).toBe(beforeBytes);
		const verify = new Y.Doc({ gc: false });
		Y.applyUpdate(verify, auth.diff('t'));
		expect(verify.getText('t').toString()).toBe('a'.repeat(80));
		auth.destroy();
	});

	it('enforces maxDocumentBytes and structural validation on persist.load without corrupting state', async () => {
		const bigBlob = Y.encodeStateAsUpdate(docWith({ body: 'b'.repeat(400) }));
		// Build a persisted blob whose raw size fits maxDocumentBytes (200),
		// while its loaded doc retains pendingStructs + pendingDs pushing total > 200.
		const pSrc = new Y.Doc();
		pSrc.clientID = 88;
		const pTxt = pSrc.getText('t');
		captureUpdate(pSrc, () => { pTxt.insert(0, 'seed'); });
		const pUnapplied = captureUpdate(pSrc, () => { pTxt.insert(4, 'q'.repeat(90)); });
		const pProbe = new Y.Doc();
		Y.applyUpdate(pProbe, pUnapplied);
		const rawPendingSize = pUnapplied.byteLength;
		const loadedTotalSize = Y.encodeStateAsUpdate(pProbe).byteLength
			+ (pProbe.store.pendingStructs?.update?.byteLength ?? 0)
			+ (pProbe.store.pendingDs?.byteLength ?? 0);
		expect(loadedTotalSize).toBeGreaterThan(rawPendingSize);
		const pendingCeiling = rawPendingSize + Math.floor((loadedTotalSize - rawPendingSize) / 2);

		const bomb = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]);
		const validBlob = Y.encodeStateAsUpdate(docWith({ ok: 1 }));
		let mode = 'big';
		const errors = [];
		const auth = createCrdtAuthority({
			maxDocumentBytes: pendingCeiling,
			persist: {
				load: async () => {
					if (mode === 'big') return bigBlob;
					if (mode === 'pending') return pUnapplied;
					if (mode === 'bomb') return bomb;
					return validBlob;
				}
			},
			onError: (err, info) => errors.push({ code: err.code, op: info.op, topic: info.topic })
		});

		// 1. Raw persisted blob exceeds maxDocumentBytes.
		let caught = null;
		try { await auth.acquire('t'); } catch (e) { caught = e; }
		expect(caught).toBeInstanceOf(CrdtAuthorityError);
		expect(caught.code).toBe('DOCUMENT_TOO_LARGE');
		expect(caught.limit).toBe(pendingCeiling);
		expect(caught.actual).toBe(bigBlob.byteLength);
		expect(auth.has('t')).toBe(false);
		expect(auth.refs('t')).toBe(0);
		expect(auth.documentBytes('t')).toBe(null);

		// 2. Raw persisted blob fits, but retained + pending structs exceeds maxDocumentBytes.
		mode = 'pending';
		caught = null;
		try { await auth.acquire('t'); } catch (e) { caught = e; }
		expect(caught).toBeInstanceOf(CrdtAuthorityError);
		expect(caught.code).toBe('DOCUMENT_TOO_LARGE');
		expect(caught.limit).toBe(pendingCeiling);
		expect(caught.actual).toBe(loadedTotalSize);
		expect(auth.has('t')).toBe(false);

		// 3. Declared-count bomb from persistence.
		mode = 'bomb';
		caught = null;
		try { await auth.acquire('t'); } catch (e) { caught = e; }
		expect(caught).toBeInstanceOf(CrdtAuthorityError);
		expect(caught.code).toBe('MALFORMED_UPDATE');
		expect(auth.has('t')).toBe(false);

		expect(errors).toEqual([
			{ code: 'DOCUMENT_TOO_LARGE', op: 'load', topic: 't' },
			{ code: 'DOCUMENT_TOO_LARGE', op: 'load', topic: 't' },
			{ code: 'MALFORMED_UPDATE', op: 'load', topic: 't' }
		]);

		// 4. Recovery: once valid data is returned, the same topic loads cleanly.
		mode = 'valid';
		await auth.acquire('t');
		expect(auth.has('t')).toBe(true);
		expect(readState(auth, 't')).toEqual({ ok: 1 });
		auth.destroy();
	});

	it('honors separate cluster sync ceiling (maxClusterUpdateBytes) and maxDocumentBytes without partial mutation', async () => {
		const auth = createCrdtAuthority({
			maxUpdateBytes: 64,
			maxClusterUpdateBytes: 256,
			maxDocumentBytes: 384
		});
		await auth.acquire('t');

		const medium = Y.encodeStateAsUpdate(docWith({ s: 'm'.repeat(140) }));
		expect(medium.byteLength).toBeGreaterThan(64);
		expect(medium.byteLength).toBeLessThanOrEqual(256);

		// Client ingress refuses medium update, cluster relay admits it.
		expect(auth.admitUpdate('t', medium)).toMatchObject({ applied: false, code: 'UPDATE_TOO_LARGE', limit: 64 });
		expect(auth.admitUpdate('t', medium, { source: 'cluster' }).applied).toBe(true);
		expect(readState(auth, 't')).toEqual({ s: 'm'.repeat(140) });

		// Cluster update larger than maxClusterUpdateBytes is refused with UPDATE_TOO_LARGE.
		const tooLargeCluster = Y.encodeStateAsUpdate(docWith({ big: 'c'.repeat(280) }));
		const svBefore = auth.stateVector('t');
		const bytesBefore = auth.documentBytes('t');
		expect(auth.admitUpdate('t', tooLargeCluster, { source: 'cluster' })).toEqual({
			ok: false,
			applied: false,
			code: 'UPDATE_TOO_LARGE',
			bytes: null,
			limit: 256,
			actual: tooLargeCluster.byteLength,
			documentBytes: bytesBefore
		});
		expect(auth.stateVector('t')).toEqual(svBefore);

		// Cluster updates that fit maxClusterUpdateBytes individually still honor maxDocumentBytes.
		const second = Y.encodeStateAsUpdate(docWith({ s2: 'n'.repeat(150) }));
		const third = Y.encodeStateAsUpdate(docWith({ s3: 'o'.repeat(150) }));
		expect(auth.admitUpdate('t', second, { source: 'cluster' }).applied).toBe(true);
		const sv2 = auth.stateVector('t');
		const r3 = auth.admitUpdate('t', third, { source: 'cluster' });
		expect(r3.applied).toBe(false);
		expect(r3.code).toBe('DOCUMENT_TOO_LARGE');
		expect(r3.limit).toBe(384);
		expect(auth.stateVector('t')).toEqual(sv2);

		// Invalid options / source throw eagerly.
		expect(() => auth.admitUpdate('t', medium, { source: 'peer' })).toThrow(TypeError);
		expect(() => auth.applyUpdate('t', medium, 'cluster')).toThrow(TypeError);
		auth.destroy();
	});

	it('bounds diff() output against differential expansion and oversized or malformed stateVectors', async () => {
		const src = new Y.Doc();
		src.clientID = 1_000_000_000;
		src.getText('t').insert(0, 'abcdef');
		const full = Y.encodeStateAsUpdate(src);

		// Craft a stateVector claiming client 1_000_000_000 already has clock 2 (splits the ContentString).
		const sv = new Uint8Array([1, ...varUint(1_000_000_000), 2]);
		const rawDiff = Y.encodeStateAsUpdate(src, sv);
		expect(rawDiff.byteLength).toBeGreaterThan(full.byteLength);

		const auth = createCrdtAuthority({ maxUpdateBytes: 128, maxDocumentBytes: full.byteLength });
		await auth.acquire('t');
		expect(auth.admitUpdate('t', full).applied).toBe(true);

		// Authority diff collapses back to full canonical state instead of expanding past it.
		const bounded = auth.diff('t', sv);
		expect(bounded.byteLength).toBeLessThanOrEqual(full.byteLength);
		expect(bounded).toEqual(full);

		// Applying the fallback full state to a peer that already holds clock 0..1 converges cleanly.
		const prefixDoc = new Y.Doc();
		prefixDoc.clientID = 1_000_000_000;
		prefixDoc.getText('t').insert(0, 'ab');
		const peer = new Y.Doc();
		Y.applyUpdate(peer, Y.encodeStateAsUpdate(prefixDoc));
		Y.applyUpdate(peer, bounded);
		expect(peer.getText('t').toString()).toBe('abcdef');

		// Oversized, truncated, or count-bomb stateVectors fall back cleanly to full state.
		expect(auth.diff('t', new Uint8Array(256))).toEqual(full);
		expect(auth.diff('t', new Uint8Array([1, 5]))).toEqual(full);
		expect(auth.diff('t', new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]))).toEqual(full);
		auth.destroy();
	});

	it('rejects tiny malformed declared-count bombs with MALFORMED_UPDATE and zero mutation', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(docWith({ safe: true }))).applied).toBe(true);
		const svBefore = auth.stateVector('t');
		const bytesBefore = auth.documentBytes('t');

		const bombs = [
			new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]),                 // huge numClients
			new Uint8Array([1, 0xff, 0xff, 0xff, 0xff, 0x0f, 1, 0]),       // huge numberOfStructs
			new Uint8Array([1, 1, 1, 0, 8, 0xff, 0xff, 0xff, 0xff, 0x0f]), // huge ContentAny len
			new Uint8Array([1, 1, 1, 0, 2, 0xff, 0xff, 0xff, 0xff, 0x0f]), // huge ContentJSON len
			new Uint8Array([0, 0xff, 0xff, 0xff, 0xff, 0x0f]),             // huge numDels
			'not-bytes'
		];
		for (const payload of bombs) {
			const res = auth.admitUpdate('t', payload);
			expect(res).toEqual({
				ok: false,
				applied: false,
				code: 'MALFORMED_UPDATE',
				bytes: null,
				documentBytes: bytesBefore
			});
			expect(auth.applyUpdate('t', payload)).toBe(null);
		}
		expect(auth.stateVector('t')).toEqual(svBefore);
		expect(auth.documentBytes('t')).toBe(bytesBefore);
		expect(readState(auth, 't')).toEqual({ safe: true });
		auth.destroy();
	});

	it('returns typed DUPLICATE, UNLOADED, and DESTROYED outcomes from admitUpdate', async () => {
		const auth = createCrdtAuthority();
		const u = Y.encodeStateAsUpdate(docWith({ k: 'v' }));
		expect(auth.admitUpdate('missing', u)).toEqual({ ok: false, applied: false, code: 'UNLOADED', bytes: null });
		expect(auth.documentBytes('missing')).toBe(null);

		await auth.acquire('t');
		const first = auth.admitUpdate('t', u);
		expect(first.ok).toBe(true);
		expect(first.applied).toBe(true);
		expect(first.code).toBe(null);
		expect(auth.admitUpdate('t', u)).toEqual({
			ok: true,
			applied: false,
			code: 'DUPLICATE',
			bytes: null,
			documentBytes: first.documentBytes
		});

		auth.destroy();
		expect(auth.admitUpdate('t', u)).toEqual({ ok: false, applied: false, code: 'DESTROYED', bytes: null });
		expect(auth.documentBytes('t')).toBe(null);
	});

	it('clamps default maxUpdateBytes to maxDocumentBytes while allowing explicit overrides', async () => {
		const auth = createCrdtAuthority({ maxDocumentBytes: 4096 });
		await auth.acquire('t');
		const over = new Uint8Array(5000);
		// Default maxUpdateBytes clamps to 4096 so oversized client updates refuse before decoding.
		expect(auth.admitUpdate('t', over)).toEqual({
			ok: false,
			applied: false,
			bytes: null,
			code: 'UPDATE_TOO_LARGE',
			limit: 4096,
			actual: 5000,
			documentBytes: 2
		});
		// Oversized stateVector also falls back cleanly to canonical full state.
		expect(auth.diff('t', over)).toEqual(new Uint8Array([0, 0]));
		auth.destroy();

		// Explicit maxUpdateBytes override above maxDocumentBytes is still honored.
		const override = createCrdtAuthority({ maxDocumentBytes: 4096, maxUpdateBytes: 8192 });
		await override.acquire('t');
		const medium = Y.encodeStateAsUpdate(docWith({ body: 'm'.repeat(4500) }));
		expect(override.admitUpdate('t', medium)).toMatchObject({
			ok: false,
			applied: false,
			code: 'DOCUMENT_TOO_LARGE',
			limit: 4096
		});
		expect(override.admitUpdate('t', new Uint8Array(9000))).toMatchObject({
			ok: false,
			applied: false,
			code: 'UPDATE_TOO_LARGE',
			limit: 8192,
			actual: 9000
		});
		override.destroy();
	});

	it('handles empty [0, 0], alternating duplicate updates, and replayed deletes in O(update)', async () => {
		const bigSrc = new Y.Doc();
		const m = bigSrc.getMap('root');
		bigSrc.transact(() => {
			for (let i = 0; i < 4000; i++) m.set('k' + i, i);
		});
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(bigSrc)).applied).toBe(true);

		const c1 = new Y.Doc();
		const u1 = captureUpdate(c1, () => { c1.getMap('root').set('a', 1); });
		const d1 = captureUpdate(c1, () => { c1.getMap('root').delete('a'); });
		const c2 = new Y.Doc();
		const u2 = captureUpdate(c2, () => { c2.getMap('root').set('b', 2); });
		expect(auth.admitUpdate('t', u1).applied).toBe(true);
		expect(auth.admitUpdate('t', d1).applied).toBe(true);
		expect(auth.admitUpdate('t', u2).applied).toBe(true);

		const empty = new Uint8Array([0, 0]);
		expect(auth.admitUpdate('t', empty)).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });

		// Alternating u1 / u2 / d1 defeats the single-entry lastNoop cache, and
		// all of them have to be recognized quickly without it.
		const start = performance.now();
		for (let i = 0; i < 150; i++) {
			const payload = i % 3 === 0 ? u1 : i % 3 === 1 ? u2 : d1;
			const r = auth.admitUpdate('t', payload);
			expect(r.ok).toBe(true);
			expect(r.applied).toBe(false);
			expect(r.code).toBe('DUPLICATE');
		}
		expect(performance.now() - start).toBeLessThan(200);
		auth.destroy();
	});

	it('refuses a container overwrite whose deletes do not fit, with zero mutation', async () => {
		// Seed a doc (gc: false) with a nested Y.Map containing 30 keys from distinct clients.
		const seed = new Y.Doc({ gc: false });
		const outer = seed.getMap('root');
		const nested = new Y.Map();
		outer.set('folder', nested);
		const uBase = Y.encodeStateAsUpdate(seed);

		const childUpdates = [];
		for (let i = 0; i < 30; i++) {
			const peer = new Y.Doc({ gc: false });
			peer.clientID = 10_000 + i;
			Y.applyUpdate(peer, uBase);
			const f = peer.getMap('root').get('folder');
			childUpdates.push(captureUpdate(peer, () => { f.set('c' + i, i); }));
		}
		// Overwriting root.folder with a primitive cascades delete() onto all 30 children.
		const overwriter = new Y.Doc({ gc: false });
		overwriter.clientID = 99_999;
		Y.applyUpdate(overwriter, uBase);
		const uOverwrite = captureUpdate(overwriter, () => { overwriter.getMap('root').set('folder', 'flat'); });

		// Measure exact before/after sizes offline.
		const probe = new Y.Doc({ gc: false });
		Y.applyUpdate(probe, uBase);
		for (const cu of childUpdates) Y.applyUpdate(probe, cu);
		const stored = Y.encodeStateAsUpdate(probe);
		const beforeBytes = stored.byteLength;
		Y.applyUpdate(probe, uOverwrite);
		const afterBytes = Y.encodeStateAsUpdate(probe).byteLength;
		expect(afterBytes).toBeGreaterThan(beforeBytes + uOverwrite.byteLength);

		// Put ceiling between before + update and real post-cascade size.
		const ceiling = beforeBytes + uOverwrite.byteLength + 40;
		expect(ceiling).toBeLessThan(afterBytes);

		const auth = createCrdtAuthority({
			gc: false, maxUpdateBytes: 2048, maxDocumentBytes: ceiling,
			persist: { load: () => stored }
		});
		await auth.acquire('t');
		expect(auth.documentBytes('t')).toBe(beforeBytes);

		// Consecutive refusals never mutate live state.
		const diffBefore = auth.diff('t');
		for (let attempt = 0; attempt < 3; attempt++) {
			const res = auth.admitUpdate('t', uOverwrite);
			expect(res).toMatchObject({ ok: false, applied: false, bytes: null, code: 'DOCUMENT_TOO_LARGE', limit: ceiling, documentBytes: beforeBytes });
			expect(res.actual).toBeGreaterThanOrEqual(afterBytes);
			expect(Buffer.compare(auth.diff('t'), diffBefore)).toBe(0);
		}
		// A tiny valid edit still commits cleanly.
		const tiny = captureUpdate(new Y.Doc({ gc: false }), (tx) => { tx.doc.getMap('root').set('ok', 1); });
		if (beforeBytes + tiny.byteLength + 4 <= ceiling) {
			expect(auth.admitUpdate('t', tiny).applied).toBe(true);
		}
		auth.destroy();
	});

	it('snapshots number[] length before reading elements so a mutating getter cannot run past maxUpdateBytes', async () => {
		const auth = createCrdtAuthority({ maxUpdateBytes: 4, maxDocumentBytes: 1024 });
		await auth.acquire('t');
		let reads = 0;
		const hostile = [0, 0];
		Object.defineProperty(hostile, 0, {
			enumerable: true,
			configurable: true,
			get() {
				reads++;
				// Appends past maxUpdateBytes during the read of element 0.
				hostile.push(1, 2, 3, 4, 5, 6);
				return 0;
			}
		});
		const res = auth.admitUpdate('t', hostile);
		expect(reads).toBe(1);
		expect(res).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
		auth.destroy();
	});
});
