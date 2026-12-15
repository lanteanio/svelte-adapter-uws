import { describe, expect, it, vi } from 'vitest';

const counters = vi.hoisted(() => ({
	shareSteps: 0,
	shareStepsOutsideEncode: 0,
	encodeCalls: 0,
	decodeCalls: 0,
	inEncode: 0,
	countingEnabled: false
}));

vi.mock('yjs', async (importOriginal) => {
	const actual = await importOriginal();
	class CountingDoc extends actual.Doc {
		constructor(opts) {
			super(opts);
			const rawShare = this.share;
			const recordStep = () => {
				if (!counters.countingEnabled) return;
				counters.shareSteps++;
				if (counters.inEncode === 0) counters.shareStepsOutsideEncode++;
			};
			const countIter = (fn) => function (...args) {
				const iter = fn.apply(rawShare, args);
				return {
					[Symbol.iterator]() { return this; },
					next() {
						const res = iter.next();
						if (!res.done) recordStep();
						return res;
					}
				};
			};
			rawShare[Symbol.iterator] = countIter(Map.prototype[Symbol.iterator]);
			rawShare.keys = countIter(Map.prototype.keys);
			rawShare.values = countIter(Map.prototype.values);
			rawShare.entries = countIter(Map.prototype.entries);
			const origForEach = Map.prototype.forEach;
			rawShare.forEach = function (cb, thisArg) {
				return origForEach.call(rawShare, function (v, k, m) {
					recordStep();
					return cb.call(thisArg, v, k, m);
				});
			};
		}
	}
	return {
		...actual,
		Doc: CountingDoc,
		decodeUpdate: function (...args) {
			counters.decodeCalls++;
			return actual.decodeUpdate(...args);
		},
		encodeStateAsUpdate: function (...args) {
			if (counters.countingEnabled) counters.encodeCalls++;
			counters.inEncode++;
			try {
				return actual.encodeStateAsUpdate(...args);
			} finally {
				counters.inEncode--;
			}
		}
	};
});

const Y = await import('yjs');
const { createCrdtAuthority } = await import('../src/plugins/crdt/replica.js');

/** @param {Y.Doc} doc @param {() => void} fn */
function captureUpdate(doc, fn) {
	let out = null;
	const onU = (u) => { out = u; };
	doc.on('update', onU);
	doc.transact(fn);
	doc.off('update', onU);
	return out;
}

describe('CRDT authority clockless O(1) root lookup and O(frame) cap refusal', () => {
	it('reuses a large duplicate only for the same document, bytes and source', async () => {
		const source = new Y.Doc();
		for (let i = 0; i < 32; i++) source.getText('text-' + i).insert(0, 'line ' + i);
		const frame = Y.encodeStateAsUpdate(source);
		expect(frame.length).toBeGreaterThan(256);
		const auth = createCrdtAuthority();
		try {
			await auth.acquire('a');
			await auth.acquire('b');
			expect(auth.admitUpdate('a', frame).applied).toBe(true);
			const copy = frame.slice();
			expect(auth.admitUpdate('a', copy).code).toBe('DUPLICATE');
			const measured = counters.decodeCalls;
			copy.fill(0);
			expect(auth.admitUpdate('a', frame).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBe(measured);
			expect(auth.admitUpdate('b', frame).applied).toBe(true);
			expect(auth.admitUpdate('a', frame, { source: 'cluster' }).code).toBe('DUPLICATE');
			const fromCluster = counters.decodeCalls;
			expect(auth.admitUpdate('a', frame).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBeGreaterThan(fromCluster);
		} finally {
			auth.destroy();
			source.destroy();
		}
	});

	async function measureShareStepsForRootCount(rootCount) {
		const seed = new Y.Doc();
		seed.clientID = 10;
		const names = Array.from({ length: rootCount }, (_, i) => 'root-' + i);
		seed.transact(() => {
			for (const name of names) seed.getArray(name).push([0, 2]);
		});
		const initial = Y.encodeStateAsUpdate(seed);

		const auth = createCrdtAuthority({ maxDocumentBytes: 2 * 1024 * 1024 });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', initial).applied).toBe(true);

			// 1. Integrating update touching root-0
			const directEdit = captureUpdate(seed, () => { seed.getArray(names[0]).insert(1, [1]); });
			// 2. Gap update (parked), then its filler
			const gapFiller = captureUpdate(seed, () => { seed.getArray(names[1]).insert(1, [10]); });
			const parkedEdit = captureUpdate(seed, () => { seed.getArray(names[1]).insert(2, [20]); });

			counters.shareSteps = 0;
			counters.shareStepsOutsideEncode = 0;
			counters.encodeCalls = 0;
			counters.countingEnabled = true;

			expect(auth.admitUpdate('t', directEdit)).toMatchObject({ ok: true, applied: true });
			const afterDirect = { total: counters.shareSteps, own: counters.shareStepsOutsideEncode, enc: counters.encodeCalls };

			expect(auth.admitUpdate('t', parkedEdit)).toMatchObject({ ok: true, applied: true });
			const afterParked = { total: counters.shareSteps, own: counters.shareStepsOutsideEncode, enc: counters.encodeCalls };

			// Duplicate parked arrival must be a no-op with 0 share steps.
			expect(auth.admitUpdate('t', parkedEdit)).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
			const afterDupParked = { total: counters.shareSteps, own: counters.shareStepsOutsideEncode, enc: counters.encodeCalls };

			// Retried gap fill
			expect(auth.admitUpdate('t', gapFiller)).toMatchObject({ ok: true, applied: true });
			const afterRetry = { total: counters.shareSteps, own: counters.shareStepsOutsideEncode, enc: counters.encodeCalls };

			counters.countingEnabled = false;
			return {
				direct: afterDirect,
				parked: { total: afterParked.total - afterDirect.total, own: afterParked.own - afterDirect.own, enc: afterParked.enc - afterDirect.enc },
				dupParked: { total: afterDupParked.total - afterParked.total, own: afterDupParked.own - afterParked.own, enc: afterDupParked.enc - afterParked.enc },
				retry: { total: afterRetry.total - afterDupParked.total, own: afterRetry.own - afterDupParked.own, enc: afterRetry.enc - afterDupParked.enc }
			};
		} finally {
			counters.countingEnabled = false;
			auth.destroy();
			seed.destroy();
		}
	}

	it('does not scale doc.share iterations with root-type count between R=200 and R=400', async () => {
		const steps200 = await measureShareStepsForRootCount(200);
		const steps400 = await measureShareStepsForRootCount(400);

		expect(steps200.direct).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps400.direct).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps200.parked).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps400.parked).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps200.dupParked).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps400.dupParked).toEqual({ total: 0, own: 0, enc: 0 });
		// Retry stages once (2 Yjs encodes, independent of R) and adds 0 doc.share walks in replica.js itself.
		expect(steps200.retry.own).toBe(0);
		expect(steps400.retry.own).toBe(0);
		expect(steps200.retry.enc).toBeLessThanOrEqual(2);
		expect(steps400.retry.enc).toBe(steps200.retry.enc);
	});

	it('refuses repeated over-cap direct and parked frames in O(frame) without re-encoding the document', async () => {
		const baseDoc = new Y.Doc();
		baseDoc.clientID = 1;
		// Build a 400-root document near a tight byte ceiling.
		baseDoc.transact(() => {
			for (let i = 0; i < 400; i++) baseDoc.getText('doc-' + i).insert(0, 'x'.repeat(20));
		});
		const snap = Y.encodeStateAsUpdate(baseDoc);
		const primer = captureUpdate(baseDoc, () => { baseDoc.getText('doc-0').insert(20, 'p'); });
		const ceiling = Y.encodeStateAsUpdate(baseDoc).byteLength + 4;

		// Seed a small fast-path update under a generous headroom first so
		// `rec.docBytesExact === false` when the over-cap loop begins, genuinely
		// exercising the single tightening encode alongside 99 zero-encode refusals.
		const auth = createCrdtAuthority({ maxDocumentBytes: ceiling });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', snap).applied).toBe(true);
			expect(auth.admitUpdate('t', primer).applied).toBe(true);

			// Prepare 50 distinct tiny over-cap direct text inserts from distinct clients.
			const overCapDirect = [];
			for (let i = 0; i < 50; i++) {
				const peer = new Y.Doc();
				peer.clientID = 5000 + i;
				Y.applyUpdate(peer, snap);
				Y.applyUpdate(peer, primer);
				overCapDirect.push(captureUpdate(peer, () => { peer.getText('doc-0').insert(0, 'hello'); }));
				peer.destroy();
			}

			// Prepare 50 distinct tiny over-cap parked (clock-gap) frames.
			const overCapParked = [];
			for (let i = 0; i < 50; i++) {
				const peer = new Y.Doc();
				peer.clientID = 9000 + i;
				captureUpdate(peer, () => { peer.getText('doc-0').insert(0, 'seed'); });
				overCapParked.push(captureUpdate(peer, () => { peer.getText('doc-0').insert(4, 'parked'); }));
				peer.destroy();
			}

			counters.encodeCalls = 0;
			counters.shareSteps = 0;
			counters.countingEnabled = true;

			for (const frame of overCapDirect) {
				const res = auth.admitUpdate('t', frame);
				expect(res).toMatchObject({ ok: false, applied: false, code: 'DOCUMENT_TOO_LARGE', limit: ceiling });
				expect(res.actual).toBeGreaterThan(ceiling);
			}
			const encodesAfterDirect = counters.encodeCalls;
			const sharesAfterDirect = counters.shareSteps;

			for (const frame of overCapParked) {
				const res = auth.admitUpdate('t', frame);
				expect(res).toMatchObject({ ok: false, applied: false, code: 'DOCUMENT_TOO_LARGE', limit: ceiling });
				expect(res.actual).toBeGreaterThan(ceiling);
			}
			const encodesAfterParked = counters.encodeCalls;
			const sharesAfterParked = counters.shareSteps;

			// Duplicate arrival of already-applied snap on a near-cap doc costs 0 encodes and 0 share walks.
			expect(auth.admitUpdate('t', snap)).toMatchObject({ ok: true, applied: false, code: 'DUPLICATE' });
			const encodesAfterDup = counters.encodeCalls;
			const sharesAfterDup = counters.shareSteps;

			counters.countingEnabled = false;

			// At most 1 tightening encode across all 100 over-cap refusals (0 for the remaining 99) and 0 share walks.
			expect(encodesAfterDirect).toBeLessThanOrEqual(1);
			expect(encodesAfterParked).toBeLessThanOrEqual(1);
			expect(encodesAfterDup).toBe(encodesAfterParked);
			expect(sharesAfterDirect).toBe(0);
			expect(sharesAfterParked).toBe(0);
			expect(sharesAfterDup).toBe(0);
		} finally {
			counters.countingEnabled = false;
			auth.destroy();
			baseDoc.destroy();
		}
	});
});
