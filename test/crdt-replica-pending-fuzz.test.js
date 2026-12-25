// Seeded randomized check of the CRDT authority's byte budget while the
// replica retains pending structs or deletes. Each case builds a document,
// parks several kinds of out-of-order state on it (a struct past its client's
// clock, a struct anchored on a client the replica has never seen, a struct
// that starts inside a client's integrated history, and delete ranges nobody
// has written yet, including several merged into one pending delete set),
// interleaves ordinary edits, and checks:
// - every reported size is at least the exact retained size,
// - an edit that does not touch the pending state encodes nothing
//   (no `Y.encodeStateAsUpdate` call, the same seam as the other budget tests),
// - a replica capped just above its exact size refuses growth past the cap,
//   or up to a few hundred bytes early, without changing, and never holds
//   more than the cap,
// - once every hole is filled the replica matches a plain Yjs reference.

import { it, expect, vi } from 'vitest';
import * as Y from 'yjs';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';

vi.mock(import('yjs'), async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		encodeStateAsUpdate: vi.fn(actual.encodeStateAsUpdate)
	};
});

const CASES = 160;
const SEED = 0x5eed2246;

/** Deterministic PRNG (mulberry32). */
function prng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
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

/** Exact retained bytes of a plain Yjs doc: canonical state plus pending buffers. */
function retainedBytes(doc) {
	return Y.encodeStateAsUpdate(doc).byteLength
		+ (doc.store.pendingStructs?.update.byteLength ?? 0)
		+ (doc.store.pendingDs?.byteLength ?? 0);
}

/** A doc with a fixed client id holding `state`. */
function docAt(clientID, state) {
	const doc = new Y.Doc();
	doc.clientID = clientID;
	Y.applyUpdate(doc, state);
	return doc;
}

/**
 * One pending-creating frame plus the update that later fills its hole.
 * `nextClient` hands out fresh client ids; `seedClient` and `seedLength`
 * describe a client whose history is already integrated.
 */
function pendingFrame(kind, rand, nextClient, seedClient, seedLength) {
	const word = (n) => 'abcdefghijklmnopqrstuvwxyz'.slice(0, 1 + Math.floor(rand() * n));
	if (kind === 'clock gap') {
		const peer = new Y.Doc();
		peer.clientID = nextClient();
		const text = peer.getText('t');
		const fill = captureUpdate(peer, () => text.insert(0, word(20)));
		const frame = captureUpdate(peer, () => text.insert(text.length, word(40)));
		return { frames: [frame], fills: [fill] };
	}
	if (kind === 'clock gaps') {
		// Clock gaps from several clients merged into one frame.
		const frames = [];
		const fills = [];
		const clients = 2 + Math.floor(rand() * 11);
		for (let i = 0; i < clients; i++) {
			const peer = new Y.Doc();
			peer.clientID = nextClient();
			const text = peer.getText('t');
			fills.push(captureUpdate(peer, () => text.insert(0, word(8))));
			frames.push(captureUpdate(peer, () => text.insert(text.length, word(16))));
		}
		return { frames: [Y.mergeUpdates(frames)], fills };
	}
	if (kind === 'unknown origin') {
		const origin = new Y.Doc();
		origin.clientID = nextClient();
		const fill = captureUpdate(origin, () => origin.getText('t').insert(0, word(12)));
		const peer = docAt(nextClient(), fill);
		const frame = captureUpdate(peer, () => peer.getText('t').insert(1, word(30)));
		return { frames: [frame], fills: [fill] };
	}
	if (kind === 'inside run') {
		// A struct whose clock lies inside the seed client's integrated
		// history, anchored on a client the replica has never seen. It starts
		// after clock 0 and ends before that history does, so the merged
		// snapshot keeps the integrated run whole and filling its anchor
		// leaves it a no-op, as in plain Yjs.
		const origin = new Y.Doc();
		origin.clientID = nextClient();
		const fill = captureUpdate(origin, () => origin.getText('t').insert(0, 'u'));
		const forged = docAt(seedClient, fill);
		const length = 1 + Math.floor(rand() * 3);
		const start = 1 + Math.floor(rand() * (seedLength - length - 1));
		forged.getText('t').insert(1, 'p'.repeat(start));
		const frame = captureUpdate(forged, () => forged.getText('t').insert(0, 'X'.repeat(length)));
		return { frames: [frame], fills: [fill] };
	}
	// Delete ranges nobody has written yet: two separate frames from one
	// peer plus one frame merging a second peer's delete, so the replica
	// keeps a merged pending delete set across several clients. A sparse
	// first frame (every other character) makes that set hundreds of ranges.
	const first = new Y.Doc();
	first.clientID = nextClient();
	const second = new Y.Doc();
	second.clientID = nextClient();
	const sparse = rand() < 0.35;
	const firstLength = sparse ? 200 + Math.floor(rand() * 400) : 10 * (1 + Math.floor(rand() * 3));
	const fillFirst = captureUpdate(first, () => first.getText('t').insert(0, 'abcdefghij'.repeat(firstLength / 10 + 1).slice(0, firstLength)));
	const fillSecond = captureUpdate(second, () => second.getText('t').insert(0, 'klmnopqrst'));
	const deleteA = captureUpdate(first, () => {
		if (!sparse) return first.getText('t').delete(0, 2);
		for (let i = 0; i < firstLength / 2 - 4; i++) first.getText('t').delete(i, 1);
	});
	const deleteB = captureUpdate(first, () => first.getText('t').delete(3, 2));
	const deleteC = captureUpdate(second, () => second.getText('t').delete(1, 1 + Math.floor(rand() * 3)));
	return { frames: [deleteA, Y.mergeUpdates([deleteB, deleteC])], fills: [fillFirst, fillSecond] };
}

/** An ordinary edit by the editor that never moves any other client's clock. */
function ordinaryEdit(editor, rand, step) {
	const text = editor.getText('t');
	const map = editor.getMap('m');
	const pick = rand();
	if (pick < 0.35 || text.length < 4) {
		return captureUpdate(editor, () => text.insert(Math.floor(rand() * (text.length + 1)), 'e'.repeat(1 + Math.floor(rand() * 6))));
	}
	if (pick < 0.6) {
		return captureUpdate(editor, () => text.delete(Math.floor(rand() * (text.length - 3)), 1 + Math.floor(rand() * 3)));
	}
	if (pick < 0.8) return captureUpdate(editor, () => map.set('k' + step, 'v'.repeat(Math.floor(rand() * 24))));
	const nested = [...map.keys()].filter((key) => key.startsWith('n'));
	if (nested.length > 0 && pick < 0.9) {
		return captureUpdate(editor, () => map.delete(nested[Math.floor(rand() * nested.length)]));
	}
	return captureUpdate(editor, () => {
		const entry = new Y.Map();
		map.set('n' + step, entry);
		entry.set('v', step);
	});
}

it(`keeps the retained-byte bound, the ceiling and convergence over ${CASES} seeded pending-state cases`, async () => {
	const rand = prng(SEED);
	const encodeCalls = () => Y.encodeStateAsUpdate.mock.calls.length;
	for (let c = 0; c < CASES; c++) {
		let clientCounter = 100000 + c * 100;
		const nextClient = () => ++clientCounter;
		const editorClient = 10000 + c;
		const seedClient = 20000 + c;

		const seedDoc = new Y.Doc();
		seedDoc.clientID = seedClient;
		const seedLength = 12 + Math.floor(rand() * 40);
		seedDoc.getText('t').insert(0, 's'.repeat(seedLength));
		const editor = docAt(editorClient, Y.encodeStateAsUpdate(seedDoc));
		editor.getText('t').insert(0, 'Notes '.repeat(2 + Math.floor(rand() * 20)));
		editor.getMap('m').set('title', 'draft');
		const initial = Y.encodeStateAsUpdate(editor);

		const reference = docAt(1, initial);
		const authority = createCrdtAuthority({ persist: { load: async () => initial } });
		const holes = [];
		try {
			await authority.acquire('t');
			const kinds = ['clock gap', 'clock gaps', 'unknown origin', 'inside run', 'unknown range delete'];
			const steps = 10 + Math.floor(rand() * 10);
			for (let step = 0; step < steps; step++) {
				const roll = rand();
				if (roll < 0.3) {
					const kind = kinds[Math.floor(rand() * kinds.length)];
					const { frames, fills } = pendingFrame(kind, rand, nextClient, seedClient, seedLength);
					if (kind === 'inside run') {
						// Forged equivocating structs at already-integrated clocks with
						// missing dependencies change nothing.
						const beforeDiff = authority.diff('t');
						for (const frame of frames) {
							expect(authority.admitUpdate('t', frame), `case ${c} step ${step} ${kind}`).toMatchObject({
								ok: true, applied: false, code: 'DUPLICATE'
							});
						}
						expect(Buffer.compare(authority.diff('t'), beforeDiff), `case ${c} step ${step} ${kind} unchanged`).toBe(0);
						continue;
					}
					for (const frame of frames) {
						const result = authority.admitUpdate('t', frame);
						expect(result, `case ${c} step ${step} ${kind}`).toMatchObject({ ok: true });
						Y.applyUpdate(reference, frame);
						if (result.applied) {
							expect(result.documentBytes, `case ${c} step ${step} ${kind} bound`).toBeGreaterThanOrEqual(authority.documentBytes('t'));
						}
					}
					holes.push(...fills);
				} else if (roll < 0.4 && holes.length > 0) {
					const fill = holes.splice(Math.floor(rand() * holes.length), 1)[0];
					const result = authority.admitUpdate('t', fill);
					expect(result, `case ${c} step ${step} fill`).toMatchObject({ ok: true });
					Y.applyUpdate(reference, fill);
					if (result.applied) {
						expect(result.documentBytes, `case ${c} step ${step} fill bound`).toBeGreaterThanOrEqual(authority.documentBytes('t'));
					}
				} else {
					const update = ordinaryEdit(editor, rand, step);
					if (update === null) continue;
					const before = encodeCalls();
					const result = authority.admitUpdate('t', update);
					expect(result, `case ${c} step ${step} edit`).toMatchObject({ ok: true, applied: true });
					// The editor's edits never retry, apply or reach past the
					// pending state, so nothing has to be measured for them.
					expect(encodeCalls(), `case ${c} step ${step} direct path`).toBe(before);
					Y.applyUpdate(reference, update);
					expect(result.documentBytes, `case ${c} step ${step} bound`).toBeGreaterThanOrEqual(authority.documentBytes('t'));
				}
			}

			// A replica capped just above its exact size: growth past the cap
			// is refused without mutation, accepted growth stays under it.
			const snapshot = authority.diff('t');
			const measured = createCrdtAuthority({ persist: { load: async () => snapshot } });
			await measured.acquire('t');
			const cap = measured.documentBytes('t') + Math.floor(rand() * 600);
			measured.destroy();
			const capped = createCrdtAuthority({ maxDocumentBytes: cap, persist: { load: async () => snapshot } });
			try {
				await capped.acquire('t');
				for (let step = 0; step < 6; step++) {
					const update = captureUpdate(editor, () => editor.getText('t').insert(0, 'g'.repeat(1 + Math.floor(rand() * 80))));
					const beforeDiff = capped.diff('t');
					const beforeBytes = capped.documentBytes('t');
					const result = capped.admitUpdate('t', update);
					const exactIfApplied = docAt(2, beforeDiff);
					Y.applyUpdate(exactIfApplied, update);
					if (result.ok) {
						expect(result, `case ${c} capped step ${step}`).toMatchObject({ applied: true });
						const exact = capped.documentBytes('t');
						expect(exact, `case ${c} capped step ${step} within cap`).toBeLessThanOrEqual(cap);
						expect(result.documentBytes, `case ${c} capped step ${step} bound`).toBeGreaterThanOrEqual(exact);
						exactIfApplied.destroy();
					} else {
						expect(result, `case ${c} capped step ${step}`).toMatchObject({ code: 'DOCUMENT_TOO_LARGE' });
						expect(retainedBytes(exactIfApplied), `case ${c} capped step ${step} refused only near the cap`).toBeGreaterThan(cap - 128);
						expect(Buffer.compare(capped.diff('t'), beforeDiff), `case ${c} capped step ${step} unchanged`).toBe(0);
						expect(capped.documentBytes('t')).toBe(beforeBytes);
						exactIfApplied.destroy();
						break;
					}
				}
			} finally {
				capped.destroy();
			}
			// Fill every remaining hole at once (single fills ran above); the
			// replica must end byte-identical to a plain Yjs doc that saw the
			// same updates.
			if (holes.length > 0) {
				const fill = Y.mergeUpdates(holes.splice(0));
				expect(authority.admitUpdate('t', fill), `case ${c} final fill`).toMatchObject({ ok: true, applied: true });
				Y.applyUpdate(reference, fill);
			}
			expect(reference.store.pendingStructs, `case ${c} reference pending structs`).toBeNull();
			expect(reference.store.pendingDs, `case ${c} reference pending deletes`).toBeNull();
			// Byte comparison through Buffer.compare keeps a large mismatch cheap.
			expect(Buffer.compare(authority.diff('t'), Y.encodeStateAsUpdate(reference)), `case ${c} convergence`).toBe(0);
			expect(authority.documentBytes('t')).toBe(retainedBytes(reference));
		} finally {
			authority.destroy();
			reference.destroy();
			editor.destroy();
			seedDoc.destroy();
		}
	}
}, 60_000);
