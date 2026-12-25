import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createCrdtAuthority } from '../../src/plugins/crdt/replica.js';

const counts = vi.hoisted(() => ({ roots: 0, encodes: 0, encoding: false }));

vi.mock(import('yjs'), async importOriginal => {
	const actual = await importOriginal();
	// Count root walks outside Yjs's own full-document encodes.
	function step() {
		if (!counts.encoding) counts.roots++;
	}
	class CountingDoc extends actual.Doc {
		constructor(options) {
			super(options);
			const roots = this.share;
			for (const method of [Symbol.iterator, 'entries', 'keys', 'values']) {
				const iterate = roots[method].bind(roots);
				roots[method] = function* () {
					for (const entry of iterate()) {
						step();
						yield entry;
					}
				};
			}
			const forEach = roots.forEach.bind(roots);
			roots.forEach = (fn, ctx) => forEach((value, key) => {
				step();
				fn.call(ctx, value, key, roots);
			});
		}
	}
	return {
		...actual,
		Doc: CountingDoc,
		decodeUpdate: vi.fn(actual.decodeUpdate),
		encodeStateAsUpdate(...args) {
			counts.encodes++;
			counts.encoding = true;
			try { return actual.encodeStateAsUpdate(...args); }
			finally { counts.encoding = false; }
		}
	};
});

function measure(fn) {
	const { roots, encodes } = counts;
	fn();
	return { roots: counts.roots - roots, encodes: counts.encodes - encodes };
}

function capture(doc, fn) {
	let bytes;
	doc.once('update', update => { bytes = update; });
	doc.transact(fn);
	return bytes;
}

describe('CRDT authority root lookups and document size checks', () => {
	it.each([200, 400])('looks up edited roots without walking all %i roots', async count => {
		const seed = new Y.Doc();
		seed.clientID = 10;
		const auth = createCrdtAuthority();
		try {
			seed.transact(() => {
				for (let i = 0; i < count; i++) seed.getArray('root-' + i).push([0, 2]);
			});
			// Positive controls for the same instrumented map and encoder.
			expect(measure(() => Array.from(seed.share))).toEqual({ roots: count, encodes: 0 });
			expect(measure(() => Y.encodeStateAsUpdate(seed))).toEqual({ roots: 0, encodes: 1 });
			await auth.acquire('t');
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(seed)).applied).toBe(true);
			const direct = capture(seed, () => seed.getArray('root-0').insert(1, [1]));
			const fill = capture(seed, () => seed.getArray('root-1').insert(1, [10]));
			const parked = capture(seed, () => seed.getArray('root-1').insert(2, [20]));
			function admit(bytes, code = null) {
				return measure(() => {
					expect(auth.admitUpdate('t', bytes)).toMatchObject({ ok: true, applied: !code, code });
				});
			}
			expect(admit(direct)).toEqual({ roots: 0, encodes: 0 });
			expect(admit(parked)).toEqual({ roots: 0, encodes: 0 });
			expect(admit(parked, 'DUPLICATE')).toEqual({ roots: 0, encodes: 0 });
			// The authority walks the roots before and after an encode, and once
			// more to read the lists of a document with 296 structs or more
			// before it builds that again.
			expect(admit(fill)).toEqual({ roots: 2 * 2 * count + (count >= 296 ? count : 0), encodes: 2 });
		} finally {
			auth.destroy();
			seed.destroy();
		}
	});

	it('decodes an unrelated text insert only once while a different editor has a gap', async () => {
		const editor = new Y.Doc();
		const peer = new Y.Doc();
		editor.clientID = 10;
		peer.clientID = 11;
		const auth = createCrdtAuthority({ maxSamePositionInserts: 1 });
		try {
			const title = editor.getText('title');
			title.insert(0, 'ab');
			const initial = Y.encodeStateAsUpdate(editor);
			Y.applyUpdate(peer, initial);
			const fill = capture(peer, () => peer.getText('title').insert(0, 'x'));
			const waiting = capture(peer, () => peer.getText('title').insert(1, 'y'));
			await auth.acquire('t');
			expect(auth.admitUpdate('t', initial).applied).toBe(true);
			expect(auth.admitUpdate('t', waiting).applied).toBe(true);

			const append = capture(editor, () => title.insert(title.length, 'c'));
			const before = Y.decodeUpdate.mock.calls.length;
			expect(auth.admitUpdate('t', append).applied).toBe(true);
			expect(Y.decodeUpdate.mock.calls).toHaveLength(before);
			expect(auth.admitUpdate('t', fill).applied).toBe(true);
			expect(Y.decodeUpdate.mock.calls.length).toBeGreaterThan(before);
			Y.applyUpdate(peer, append);
			expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(peer));
		} finally {
			auth.destroy();
			peer.destroy();
			editor.destroy();
		}
	});

	it('tightens the size bound once for repeated direct and parked refusals', async () => {
		const base = new Y.Doc();
		base.clientID = 1;
		base.transact(() => {
			for (let i = 0; i < 400; i++) base.getText('doc-' + i).insert(0, 'x'.repeat(20));
		});
		const snapshot = Y.encodeStateAsUpdate(base);
		const primer = capture(base, () => base.getText('doc-0').insert(20, 'p'));
		const current = Y.encodeStateAsUpdate(base);
		const ceiling = current.length + 640;
		const auth = createCrdtAuthority({ maxDocumentBytes: ceiling });
		try {
			await auth.acquire('t');
			expect(auth.admitUpdate('t', snapshot).applied).toBe(true);
			const result = auth.admitUpdate('t', primer);
			expect(result.applied).toBe(true);
			expect(result.documentBytes).toBeGreaterThan(current.length);
			for (let i = 0; i < 8; i++) {
				const peer = new Y.Doc();
				peer.clientID = 50 + i;
				try {
					Y.applyUpdate(peer, current);
					const direct = capture(peer, () => peer.getText('doc-0').insert(0, 'x'.repeat(641)));
					// The second update depends on the refused first update.
					const parked = capture(peer, () => peer.getText('doc-0').insert(641, 'x'.repeat(642)));
					for (const bytes of [direct, parked]) {
						const cost = measure(() => {
							const res = auth.admitUpdate('t', bytes);
							expect(res).toMatchObject({ ok: false, code: 'DOCUMENT_TOO_LARGE', limit: ceiling });
							expect(res.actual).toBeGreaterThan(ceiling);
						});
						expect(cost).toEqual(bytes === direct && i === 0 ? { roots: 2 * 400, encodes: 1 } : { roots: 0, encodes: 0 });
					}
				} finally {
					peer.destroy();
				}
			}
			expect(measure(() => {
				expect(auth.admitUpdate('t', snapshot).code).toBe('DUPLICATE');
			})).toEqual({ roots: 0, encodes: 0 });
			expect(auth.diff('t')).toEqual(current);
		} finally {
			auth.destroy();
			base.destroy();
		}
	});
});
