import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import * as enc from 'lib0/encoding';
import { installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';
import { movesDuring } from './helpers/struct-moves.js';

const counters = vi.hoisted(() => ({
	shareSteps: 0,
	shareStepsOutsideEncode: 0,
	encodeCalls: 0,
	decodeCalls: 0,
	inEncode: 0,
	countingEnabled: false,
	listSteps: 0,
	countingListSteps: false,
	stateReads: 0,
	rangeReads: 0,
	itemChecks: 0,
	mostMerged: 0,
	/** @type {WeakRef<object>[] | null} */
	docRefs: null
}));

vi.mock('yjs', async (importOriginal) => {
	const actual = await importOriginal();
	// Yjs assigns `left` / `right` on its items, so prototype accessors see
	// every read of a list link, by Yjs and by the authority alike.
	for (const link of ['left', 'right']) {
		const slot = Symbol(link);
		Object.defineProperty(actual.Item.prototype, link, {
			configurable: true,
			get() {
				if (counters.countingListSteps) counters.listSteps++;
				return this[slot];
			},
			set(value) {
				this[slot] = value;
			}
		});
	}
	// The same for the length of a delete range, whose class Yjs keeps to itself.
	const range = actual.decodeUpdate(new Uint8Array([0, 1, 5, 1, 0, 1])).ds.clients.get(5)[0];
	const length = Symbol('len');
	Object.defineProperty(Object.getPrototypeOf(range), 'len', {
		configurable: true,
		get() {
			counters.rangeReads++;
			return this[length];
		},
		set(value) {
			this[length] = value;
		}
	});
	// A walk along a list asks at every step whether it stands on a document item.
	Object.defineProperty(actual.Item, Symbol.hasInstance, {
		value(x) {
			counters.itemChecks++;
			return Function.prototype[Symbol.hasInstance].call(this, x);
		}
	});
	class CountingDoc extends actual.Doc {
		constructor(opts) {
			super(opts);
			counters.docRefs?.push(new WeakRef(this));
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
		mergeUpdates: function (updates, ...rest) {
			counters.mostMerged = Math.max(counters.mostMerged, updates.length);
			return actual.mergeUpdates(updates, ...rest);
		},
		getState: function (...args) {
			counters.stateReads++;
			return actual.getState(...args);
		},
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
			// The client's proof does not answer the same bytes from the cluster.
			const beforeCluster = counters.decodeCalls;
			expect(auth.admitUpdate('a', frame, { source: 'cluster' }).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBeGreaterThan(beforeCluster);
			// Both proofs are kept: neither source decodes the frame again.
			const fromCluster = counters.decodeCalls;
			expect(auth.admitUpdate('a', frame).code).toBe('DUPLICATE');
			expect(auth.admitUpdate('a', frame, { source: 'cluster' }).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBe(fromCluster);
		} finally {
			auth.destroy();
			source.destroy();
		}
	});

	/** A frame over 256 bytes that one client's 32 text roots produce. @param {number} client */
	function largeFrame(client) {
		const source = new Y.Doc();
		source.clientID = client;
		for (let i = 0; i < 32; i++) source.getText('text-' + i).insert(0, 'line ' + i);
		const frame = Y.encodeStateAsUpdate(source);
		source.destroy();
		expect(frame.length).toBeGreaterThan(256);
		return frame;
	}

	it('answers alternating large duplicates without decoding them again, up to eight of them', async () => {
		const frames = Array.from({ length: 9 }, (_, i) => largeFrame(100 + i));
		const auth = createCrdtAuthority();
		try {
			await auth.acquire('a');
			for (const f of frames) expect(auth.admitUpdate('a', f).applied).toBe(true);
			// Proving a frame redundant decodes it once.
			for (const f of frames.slice(0, 2)) expect(auth.admitUpdate('a', f).code).toBe('DUPLICATE');
			const warm = counters.decodeCalls;
			for (let i = 0; i < 10; i++) expect(auth.admitUpdate('a', frames[i % 2]).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBe(warm);
			// Seven more fill the set past eight; frames[0] was used least recently.
			for (const f of frames.slice(2)) expect(auth.admitUpdate('a', f).code).toBe('DUPLICATE');
			const full = counters.decodeCalls;
			expect(auth.admitUpdate('a', frames[1]).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBe(full);
			expect(auth.admitUpdate('a', frames[0]).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBe(full + 1);
		} finally {
			auth.destroy();
		}
	});

	it('keeps the large duplicates used last, within a total and a per-update size', async () => {
		/** @param {number} client @param {number} length */
		const padded = (client, length) => {
			const source = new Y.Doc();
			source.clientID = client;
			source.getText('t' + client).insert(0, 'x'.repeat(length));
			const frame = Y.encodeStateAsUpdate(source);
			source.destroy();
			return frame;
		};
		const auth = createCrdtAuthority({ maxUpdateBytes: 1024 * 1024, maxDocumentBytes: 16 * 1024 * 1024 });
		await auth.acquire('a');
		/** @param {Uint8Array} frame @returns {boolean} answered without a decode */
		const remembered = (frame) => {
			const before = counters.decodeCalls;
			expect(auth.admitUpdate('a', frame).code).toBe('DUPLICATE');
			return counters.decodeCalls === before;
		};
		const prove = (frame) => {
			expect(auth.admitUpdate('a', frame).applied).toBe(true);
			expect(remembered(frame)).toBe(false);
		};
		try {
			const small = Array.from({ length: 9 }, (_, i) => padded(100 + i, 300));
			for (const f of small.slice(0, 8)) prove(f);
			// Using the oldest one again makes the second the next to go.
			expect(remembered(small[0])).toBe(true);
			prove(small[8]);
			expect(remembered(small[0])).toBe(true);
			expect(remembered(small[1])).toBe(false);
			// Four of 250 KiB fit into the megabyte, a fifth pushes out the first.
			const large = Array.from({ length: 5 }, (_, i) => padded(200 + i, 250 * 1024));
			for (const f of large) prove(f);
			for (const f of large.slice(1)) expect(remembered(f)).toBe(true);
			expect(remembered(large[0])).toBe(false);
			// One past 256 KiB is never kept and pushes nothing out.
			const oversized = padded(300, 257 * 1024);
			prove(oversized);
			expect(remembered(oversized)).toBe(false);
			expect(remembered(large[0])).toBe(true);
		} finally {
			auth.destroy();
		}
	});
	it('admits honest deletes without decoding them through Yjs', async () => {
		const editor = new Y.Doc();
		editor.clientID = 3;
		/** @type {Uint8Array[]} */
		const updates = [];
		editor.on('update', (u) => updates.push(u));
		editor.getText('t').insert(0, 'hello world');
		editor.getText('t').delete(2, 3);
		editor.getText('t').delete(0, 1);
		const auth = createCrdtAuthority();
		try {
			await auth.acquire('t');
			expect(auth.admitUpdate('t', updates[0]).applied).toBe(true);
			const before = counters.decodeCalls;
			expect(auth.admitUpdate('t', updates[1]).applied).toBe(true);
			expect(auth.admitUpdate('t', updates[2]).applied).toBe(true);
			expect(auth.admitUpdate('t', updates[1]).code).toBe('DUPLICATE');
			expect(counters.decodeCalls).toBe(before);
			const replica = new Y.Doc();
			Y.applyUpdate(replica, auth.diff('t'));
			expect(replica.getText('t').toString()).toBe(editor.getText('t').toString());
			replica.destroy();
		} finally {
			auth.destroy();
			editor.destroy();
		}
	});

	it.each([
		['destroy', (auth) => auth.destroy(), 'DESTROYED'],
		['drop', (auth) => auth.drop('a'), 'UNLOADED']
	])('releases its documents and remembered duplicates on %s while still referenced', async (_, end, code) => {
		setFlagsFromString('--expose-gc');
		const gc = runInNewContext('gc');
		const frame = largeFrame(100);
		const auth = createCrdtAuthority();
		/** @type {WeakRef<object>[]} */
		const docs = [];
		counters.docRefs = docs;
		try {
			await auth.acquire('a');
			expect(auth.admitUpdate('a', frame).applied).toBe(true);
			expect(auth.admitUpdate('a', frame).code).toBe('DUPLICATE');
		} finally {
			counters.docRefs = null;
		}
		expect(docs.length).toBeGreaterThan(0);
		end(auth);
		// V8 can hold a recent admission's closure, and with it the document,
		// while it optimizes that code, so collection gets a few chances.
		let released = false;
		for (let attempt = 0; attempt < 50 && !released; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			gc();
			released = docs.every((ref) => ref.deref() === undefined);
		}
		expect(released).toBe(true);
		expect(auth.admitUpdate('a', frame).code).toBe(code);
		auth.destroy();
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

	it('encodes a document once, however often its store refuses it, and lets it go afterwards', async () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		let attempts = 0;
		const auth = createCrdtAuthority({ persist: { store: async () => {
			if (++attempts < 15) throw Object.assign(new Error('lease held'), { retryAfterMs: 100 });
		} } });
		/** @type {WeakRef<object>[]} */
		const docs = counters.docRefs = [];
		try {
			await auth.acquire('t');
			auth.applyUpdate('t', largeFrame(1));
			counters.encodeCalls = 0;
			counters.countingEnabled = true;
			auth.release('t');
			const flushed = auth.persistNow();
			await vi.advanceTimersByTimeAsync(2000);
			expect(await flushed).toMatchObject({ ok: true });
			expect(attempts).toBe(15);
			expect(counters.encodeCalls).toBe(2); // the first write keeps no copy
		} finally {
			counters.countingEnabled = false;
			counters.docRefs = null;
			releaseRuntimeClock();
			vi.useRealTimers();
		}
		setFlagsFromString('--expose-gc');
		const gc = runInNewContext('gc');
		expect(docs.length).toBeGreaterThan(0);
		await expect.poll(() => {
			gc();
			return docs.some((ref) => ref.deref());
		}).toBe(false);
		auth.destroy();
	});

	it('does not scale doc.share iterations with root-type count between R=200 and R=400', async () => {
		const steps200 = await measureShareStepsForRootCount(200);
		const steps400 = await measureShareStepsForRootCount(400);

		expect(steps200.direct).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps400.direct).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps200.parked).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps400.parked).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps200.dupParked).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps400.dupParked).toEqual({ total: 0, own: 0, enc: 0 });
		// What waited goes into the document itself, too.
		expect(steps200.retry).toEqual({ total: 0, own: 0, enc: 0 });
		expect(steps400.retry).toEqual({ total: 0, own: 0, enc: 0 });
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
		// No client fills the last 1/256 of the limit.
		const size = Y.encodeStateAsUpdate(baseDoc).byteLength;
		const ceiling = size + (size >> 8) + 20;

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

			// One encode for all 100 over-cap refusals, and no walk over the 400 roots but its two.
			expect(encodesAfterDirect).toBe(1);
			expect(encodesAfterParked).toBe(1);
			expect(encodesAfterDup).toBe(1);
			expect(sharesAfterDirect).toBe(800);
			expect(sharesAfterParked).toBe(800);
			expect(sharesAfterDup).toBe(800);
		} finally {
			counters.countingEnabled = false;
			auth.destroy();
			baseDoc.destroy();
		}
	});

	/**
	 * Encode one client's run of single-byte ContentBinary items, which Yjs
	 * never merges, as a Yjs v1 update. Each item is `{ o?, r? }` with anchors
	 * as `[client, clock]`; an item with no anchors goes into root array 'a'.
	 * @param {number} client @param {number} clock @param {Array<{ o?: number[], r?: number[] }>} items
	 */
	function binaryRun(client, clock, items) {
		const e = enc.createEncoder();
		enc.writeVarUint(e, 1);
		enc.writeVarUint(e, items.length);
		enc.writeVarUint(e, client);
		enc.writeVarUint(e, clock);
		for (const it of items) {
			enc.writeUint8(e, 3 | (it.o ? 128 : 0) | (it.r ? 64 : 0));
			if (it.o) { enc.writeVarUint(e, it.o[0]); enc.writeVarUint(e, it.o[1]); }
			if (it.r) { enc.writeVarUint(e, it.r[0]); enc.writeVarUint(e, it.r[1]); }
			if (!it.o && !it.r) { enc.writeVarUint(e, 1); enc.writeVarString(e, 'a'); }
			enc.writeVarUint8Array(e, new Uint8Array([0]));
		}
		enc.writeVarUint(e, 0);
		return enc.toUint8Array(e);
	}

	/** @param {ReturnType<typeof createCrdtAuthority>} auth @param {Uint8Array} frame @param {object} [options] */
	function countListSteps(auth, frame, options) {
		counters.listSteps = 0;
		counters.countingListSteps = true;
		try {
			return { res: auth.admitUpdate('t', frame, options), steps: counters.listSteps };
		} finally {
			counters.countingListSteps = false;
		}
	}

	const LIST = 7;
	const BLOCK = 8;
	const PROBE = 9;

	/**
	 * A list of `listItems` items in root array 'a', each anchored to the one
	 * before, then `blockItems` items that all take the list tail as origin,
	 * which Yjs lays out newest first.
	 * @param {number} listItems @param {number} blockItems
	 * @param {{ source?: 'client' | 'cluster' }} [blockOptions]
	 */
	async function longListAuthority(listItems, blockItems, blockOptions) {
		const auth = createCrdtAuthority({ maxDocumentBytes: 4 * 1024 * 1024 });
		await auth.acquire('t');
		for (let clock = 0; clock < listItems; clock += 4096) {
			const items = [];
			for (let c = clock; c < Math.min(clock + 4096, listItems); c++) items.push(c === 0 ? {} : { o: [LIST, c - 1] });
			expect(auth.admitUpdate('t', binaryRun(LIST, clock, items)).applied).toBe(true);
		}
		const block = Array.from({ length: blockItems }, () => ({ o: [LIST, listItems - 1] }));
		expect(auth.admitUpdate('t', binaryRun(BLOCK, 0, block), blockOptions).applied).toBe(true);
		return auth;
	}

	it('walks the same list steps per admission for a 1,000-item and a 100,000-item list', async () => {
		/** @param {number} listItems */
		async function stepsPerProbe(listItems) {
			const auth = await longListAuthority(listItems, 200);
			try {
				const steps = [];
				// BLOCK:150 lies 100 list steps left of BLOCK:50, and neither
				// anchor's own origin lies between them.
				for (let k = 0; k < 3; k++) {
					const { res, steps: n } = countListSteps(auth, binaryRun(PROBE, k, [{ o: [BLOCK, 150], r: [BLOCK, 50] }]));
					expect(res.applied).toBe(true);
					steps.push(n);
				}
				return steps;
			} finally {
				auth.destroy();
			}
		}
		const short = await stepsPerProbe(1000);
		const long = await stepsPerProbe(100_000);
		expect(long).toEqual(short);
		for (const n of short) expect(n).toBeLessThan(1000);
	}, 30_000);

	it('stops comparing anchors at the frame budget and puts the item behind its origin', async () => {
		// 20,000 items share one origin; the cluster source has no budget, the
		// client frame below does.
		const auth = await longListAuthority(2, 20_000, { source: 'cluster' });
		try {
			const rightAnchor = (bytes) => Y.decodeUpdate(bytes).structs[0].rightOrigin;
			const far = countListSteps(auth, binaryRun(PROBE, 0, [{ o: [BLOCK, 19_999], r: [BLOCK, 0] }]));
			expect(rightAnchor(far.res.bytes)).toMatchObject({ client: BLOCK, clock: 19_998 });
			// The comparison reads one link in each direction per step.
			expect(far.steps).toBeLessThan(2 * 256 * 64 + 1000);
			// Anchors within the budget keep their place.
			const near = countListSteps(auth, binaryRun(PROBE, 1, [{ o: [BLOCK, 19_999], r: [BLOCK, 19_000] }]));
			expect(rightAnchor(near.res.bytes)).toMatchObject({ client: BLOCK, clock: 19_000 });
		} finally {
			auth.destroy();
		}
	});

	it('compares for the other items of an update as often as for a run at one place, and no more', async () => {
		const auth = await longListAuthority(2, 1000);
		try {
			// 40 items, each in front of the one before, then 1,000 that all have to be looked up.
			const run = Array.from({ length: 40 }, (_, i) => i === 0 ? { o: [LIST, 1] } : { o: [LIST, 1], r: [PROBE, i - 1] });
			const single = Array.from({ length: 1000 }, () => ({ o: [LIST, 1] }));
			const both = countListSteps(auth, binaryRun(PROBE, 0, [...run, ...single]));
			expect(both.res.applied).toBe(true);
			const limit = 256 * 64;
			expect(both.steps).toBeGreaterThan(limit);
			// Beside the comparisons, Yjs and the authority read about 20 links for each item.
			expect(both.steps).toBeLessThan(2 * limit + 25 * 1040);
		} finally {
			auth.destroy();
		}
	});

	it('admits rows an offline editor kept inserting at one index of a long list', async () => {
		const online = new Y.Doc();
		online.clientID = 1;
		for (let i = 0; i < 100; i++) online.getArray('rows').insert(i, [new Y.Map()]);
		const state = Y.encodeStateAsUpdate(online);
		const offline = new Y.Doc();
		offline.clientID = 2;
		Y.applyUpdate(offline, state);
		const before = Y.encodeStateVector(offline);
		for (let i = 0; i < 300; i++) offline.getArray('rows').insert(5, [new Y.Map()]);
		const auth = createCrdtAuthority({ persist: { load: () => state } });
		await auth.acquire('t');
		try {
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(offline, before))).toMatchObject({ applied: true, code: null });
		} finally {
			auth.destroy();
			online.destroy();
			offline.destroy();
		}
	});

	it('climbs from a container to the root once per update, not once per item', async () => {
		const depth = 400;
		const editor = new Y.Doc();
		editor.clientID = 1;
		let innermost = editor.getArray('a');
		for (let i = 0; i < depth; i++) {
			innermost.insert(0, [new Y.Array()]);
			innermost = innermost.get(0);
		}
		const auth = createCrdtAuthority({ persist: { load: () => Y.encodeStateAsUpdate(editor) } });
		await auth.acquire('t');
		const before = Y.encodeStateVector(editor);
		for (let i = 0; i < depth; i++) innermost.insert(i, [new Uint8Array([i & 255])]);
		const update = Y.encodeStateAsUpdate(editor, before);
		// Then one item into each container, the innermost first.
		const beforeEach = Y.encodeStateVector(editor);
		const containers = [];
		for (let t = editor.getArray('a').get(0); t !== innermost; t = t.get(0)) containers.unshift(t);
		for (const t of containers) t.insert(1, [new Uint8Array([0])]);
		const spread = Y.encodeStateAsUpdate(editor, beforeEach);
		const deleted = vi.spyOn(Y.Item.prototype, 'deleted', 'get');
		try {
			expect(auth.admitUpdate('t', update).applied).toBe(true);
			expect(deleted.mock.calls.length).toBeLessThan(20 * depth);
			deleted.mockClear();
			expect(auth.admitUpdate('t', spread).applied).toBe(true);
			expect(deleted.mock.calls.length).toBeLessThan(20 * depth);
		} finally {
			deleted.mockRestore();
			auth.destroy();
			editor.destroy();
		}
	});

	it('walks the gap between shared integrated anchors a fixed number of times for a run of chained items', async () => {
		/**
		 * Another editor fills the gap between two maps with `gap` items, then
		 * an offline editor's 300 items typed into the same gap arrive.
		 * @param {number} gap
		 */
		async function offlineRunSteps(gap) {
			const seed = new Y.Doc();
			seed.clientID = 1;
			seed.getArray('arr').insert(0, [new Y.Map(), new Y.Map()]);
			const base = Y.encodeStateAsUpdate(seed);
			const other = new Y.Doc();
			other.clientID = 3;
			Y.applyUpdate(other, base);
			other.transact(() => {
				for (let i = 0; i < gap; i++) other.getArray('arr').insert(1 + i, [new Y.Map()]);
			});
			const offline = new Y.Doc();
			offline.clientID = 2;
			Y.applyUpdate(offline, base);
			offline.transact(() => {
				for (let i = 0; i < 300; i++) offline.getArray('arr').insert(1 + i, [new Y.Map()]);
			});
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', base).applied).toBe(true);
				expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(other, Y.encodeStateVector(seed))).applied).toBe(true);
				const { res, steps } = countListSteps(auth, Y.encodeStateAsUpdate(offline, Y.encodeStateVector(seed)));
				expect(res.applied).toBe(true);
				const replica = new Y.Doc();
				Y.applyUpdate(replica, auth.diff('t'));
				expect(replica.getArray('arr').length).toBe(gap + 302);
				replica.destroy();
				return steps;
			} finally {
				auth.destroy();
				for (const d of [seed, other, offline]) d.destroy();
			}
		}
		const small = await offlineRunSteps(2000);
		const large = await offlineRunSteps(4000);
		// The anchor check and the conflict window each cross the gap once.
		expect(large - small).toBeLessThanOrEqual(2 * 2000);
	});

	it('looks for the place of an item within the frame budget, however long the list is', async () => {
		const auth = await longListAuthority(20_000, 1);
		try {
			const far = countListSteps(auth, binaryRun(PROBE, 0, [{ o: [LIST, 10] }]));
			expect(far.res).toMatchObject({ applied: true, code: null });
			expect(far.steps).toBeLessThan(256 * 64 + 100);
			// Behind its own anchor, with the neighbour there as the other one.
			expect(Y.decodeUpdate(far.res.bytes).structs[0].rightOrigin).toMatchObject({ client: LIST, clock: 11 });
			const near = binaryRun(PROBE, 1, [{ o: [LIST, 10_000] }]);
			expect(auth.admitUpdate('t', near).bytes).toEqual(near);
		} finally {
			auth.destroy();
		}
	});

	/** Join one client's sections into one update. @param {...Uint8Array} parts */
	function sections(...parts) {
		const e = enc.createEncoder();
		enc.writeVarUint(e, parts.length);
		for (const part of parts) enc.writeUint8Array(e, part.subarray(1, part.length - 1));
		enc.writeVarUint(e, 0);
		return enc.toUint8Array(e);
	}

	it('leaves Yjs nothing to compare among the items of an update that hits the budget', async () => {
		// Each of `n` clients inserts in front of the item the one before put at
		// the far end, so every item crosses all earlier ones.
		const crossing = (n) => sections(...Array.from({ length: n }, (_, k) => {
			const i = n - k;
			const c = 1000 + i;
			return binaryRun(c, 0, i === 1
				? [{ o: [LIST, 9] }, { o: [LIST, 9] }, { o: [c, 0] }]
				: [{ o: [1001, 0], r: [c - 1, 1] }, { o: [c - 1, 1] }]);
		}));
		// Every item of one client names the same origin and another one of the
		// items that a second client typed there.
		const named = (n) => sections(
			binaryRun(21, 0, Array.from({ length: n }, (_, i) => (i < 2 ? { o: i ? [21, 0] : [LIST, 9] } : { o: [21, 0], r: [21, i - 1] }))),
			binaryRun(20, 0, Array.from({ length: n }, (_, i) => ({ o: [21, 0], r: [21, 1 + i % (n - 1)] })))
		);
		/** @param {Uint8Array} frame */
		async function stepsFor(frame) {
			const auth = createCrdtAuthority({ maxUpdateStructs: 20_000 });
			await auth.acquire('t');
			const viewer = new Y.Doc();
			try {
				const list = binaryRun(LIST, 0, Array.from({ length: 10 }, (_, i) => (i === 0 ? {} : { o: [LIST, i - 1] })));
				Y.applyUpdate(viewer, auth.admitUpdate('t', list).bytes);
				const { res, steps } = countListSteps(auth, frame);
				expect(res).toMatchObject({ applied: true, code: null });
				Y.applyUpdate(viewer, res.bytes);
				const stored = new Y.Doc();
				Y.applyUpdate(stored, auth.diff('t'));
				const ids = (doc) => { const out = []; for (let i = doc.getArray('a')._start; i !== null; i = i.right) out.push(i.id.client + ':' + i.id.clock + '+' + i.length); return out; };
				expect(ids(viewer)).toEqual(ids(stored));
				stored.destroy();
				return steps;
			} finally {
				auth.destroy();
				viewer.destroy();
			}
		}
		for (const shape of [crossing, named]) {
			const small = await stepsFor(shape(1000));
			const large = await stepsFor(shape(2000));
			expect(large).toBeLessThan(2.5 * small);
		}
	});

	it('places parked items once, however many of them need the order of the list', async () => {
		const FIRST = 50;
		const PLAIN = 60;
		const REST = 61;
		/** @param {number} count */
		async function readsToUnblock(count) {
			const auth = createCrdtAuthority({ maxSamePositionInserts: 4 });
			await auth.acquire('t');
			try {
				expect(auth.admitUpdate('t', binaryRun(LIST, 0, Array.from({ length: 300 }, (_, i) => (i === 0 ? {} : { o: [LIST, i - 1] })))).applied).toBe(true);
				// All of these wait for FIRST: a run that meets nothing, one item
				// that meets a few, one whose window is past the budget, then pairs
				// in the wrong order, each of which needs the order of the list.
				expect(auth.admitUpdate('t', binaryRun(PLAIN, 0, Array.from({ length: count }, (_, i) => ({ o: i === 0 ? [FIRST, 0] : [PLAIN, i - 1] })))).applied).toBe(true);
				const rest = [{ o: [PLAIN, count - 1] }, { o: [LIST, 290] }, { o: [LIST, 0] }];
				for (let i = 0; i < count; i++) rest.push({ o: [PLAIN, 5 + i % (count - 5)], r: [PLAIN, 2 + i % (count - 5)] });
				expect(auth.admitUpdate('t', binaryRun(REST, 0, rest)).applied).toBe(true);
				counters.stateReads = 0;
				expect(auth.admitUpdate('t', binaryRun(FIRST, 0, [{ o: [LIST, 299] }])).applied).toBe(true);
				return counters.stateReads;
			} finally {
				auth.destroy();
			}
		}
		const small = await readsToUnblock(100);
		const large = await readsToUnblock(200);
		expect(large).toBeLessThan(2.5 * small);
	});
	it('places the update first, whatever the parked items it unblocks cost', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 4 });
		await auth.acquire('t');
		const editor = new Y.Doc();
		try {
			const list = binaryRun(LIST, 0, Array.from({ length: 300 }, (_, i) => (i === 0 ? {} : { o: [LIST, i - 1] })));
			expect(auth.admitUpdate('t', list).applied).toBe(true);
			Y.applyUpdate(editor, list);
			// The parked item has the higher client id, so Yjs takes it first. Each
			// of the two passes 200 items, and there are 256 steps for both.
			expect(auth.admitUpdate('t', binaryRun(PROBE, 0, [{ o: [BLOCK, 0] }, { o: [LIST, 100] }])).applied).toBe(true);
			const own = binaryRun(BLOCK, 0, [{ o: [LIST, 99] }]);
			const { bytes } = auth.admitUpdate('t', own);
			Y.applyUpdate(editor, own);
			const viewer = new Y.Doc();
			Y.applyUpdate(viewer, list);
			Y.applyUpdate(viewer, bytes);
			const leftOf = (doc) => { const { id } = doc.store.clients.get(BLOCK)[0].left; return [id.client, id.clock]; };
			expect(leftOf(viewer)).toEqual(leftOf(editor));
			viewer.destroy();
		} finally {
			auth.destroy();
			editor.destroy();
		}
	});

	it('reads the delete ranges a map value needs, not the whole delete set', async () => {
		const OWNER = 5;
		const VALUES = 100;
		/** @param {number} ranges */
		async function readsPerFrame(ranges) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			const source = new Y.Doc();
			source.clientID = OWNER;
			source.getText('text').insert(0, 'x'.repeat(2 * ranges));
			try {
				expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(source)).applied).toBe(true);
				// Two-unit map values, all deleted by the last range of the same
				// update, after one range for every second character of the text.
				const e = enc.createEncoder();
				for (const n of [1, VALUES, OWNER, 2 * ranges]) enc.writeVarUint(e, n);
				for (let i = 0; i < VALUES; i++) {
					enc.writeUint8(e, 4 | 32);
					enc.writeVarUint(e, 1);
					for (const text of ['map', 'key' + i, 'ab']) enc.writeVarString(e, text);
				}
				for (const n of [1, OWNER, ranges + 1]) enc.writeVarUint(e, n);
				for (let i = 0; i < ranges; i++) for (const n of [2 * i, 1]) enc.writeVarUint(e, n);
				for (const n of [2 * ranges, 2 * VALUES]) enc.writeVarUint(e, n);
				counters.rangeReads = 0;
				expect(auth.admitUpdate('t', enc.toUint8Array(e)).applied).toBe(true);
				return counters.rangeReads;
			} finally {
				auth.destroy();
				source.destroy();
			}
		}
		const small = await readsPerFrame(500);
		const large = await readsPerFrame(1000);
		expect(large).toBeLessThan(2.5 * small);
		expect(large).toBeLessThan(100 * 1000);
	});

	it('recognizes typing without searching the other writers for a changed clock', async () => {
		const auth = createCrdtAuthority();
		const editor = new Y.Doc();
		const docs = counters.docRefs = [];
		try {
			await auth.acquire('t');
			counters.docRefs = null;
			for (let i = 1; i <= 32; i++) {
				editor.clientID = i;
				const update = captureUpdate(editor, () => editor.getText('t').insert(i - 1, 'a'));
				expect(auth.admitUpdate('t', update).applied).toBe(true);
			}
			// Install suppression with a nested edit before the visible root edit.
			const nested = captureUpdate(editor, () => editor.getMap('m').set('nested', new Y.Map()));
			expect(auth.admitUpdate('t', nested).applied).toBe(true);
			const nestedEdit = captureUpdate(editor, () => editor.getMap('m').get('nested').set('x', 1));
			expect(auth.admitUpdate('t', nestedEdit).applied).toBe(true);
			let reads = 0;
			let transactions = 0;
			expect(docs).toHaveLength(1);
			expect(docs[0].deref()._observers.get('beforeObserverCalls')?.size).toBe(1);
			docs[0].deref().on('afterTransactionCleanup', ({ afterState }) => {
				transactions++;
				afterState[Symbol.iterator] = function* () {
					for (const entry of this.entries()) {
						reads++;
						yield entry;
					}
				};
			});
			const update = captureUpdate(editor, () => editor.getText('t').insert(32, 'b'));
			expect(auth.admitUpdate('t', update).applied).toBe(true);
			expect(transactions).toBe(1);
			expect(reads).toBe(0);
		} finally {
			counters.docRefs = null;
			auth.destroy();
			editor.destroy();
		}
	});

	it.each([[20, 0], [70, 1]])('reads a character without decoding it when others typed %i at the same place first', async (others, decodes) => {
		for (const source of /** @type {const} */ (['client', 'cluster'])) {
			for (const at of [0, 1, 2]) {
				const auth = createCrdtAuthority();
				const [seed, first, second] = [1, 2, 3].map((id) => { const d = new Y.Doc(); d.clientID = id; return d; });
				try {
					await auth.acquire('t');
					seed.getText('t').insert(0, 'a');
					seed.getText('t').insert(0, 'b');
					const start = Y.encodeStateAsUpdate(seed);
					for (const d of [first, second]) Y.applyUpdate(d, start);
					const late = captureUpdate(second, () => second.getText('t').insert(at, 'z'));
					auth.admitUpdate('t', start);
					for (let i = 0; i < others; i++) auth.admitUpdate('t', captureUpdate(first, () => first.getText('t').insert(at, 'x')));
					const before = counters.decodeCalls;
					expect(auth.admitUpdate('t', late, { source })).toMatchObject({ applied: true, bytes: late });
					expect(counters.decodeCalls - before).toBe(decodes);
					Y.applyUpdate(first, late);
					expect(auth.diff('t')).toEqual(Y.encodeStateAsUpdate(first));
				} finally {
					auth.destroy();
					for (const d of [seed, first, second]) d.destroy();
				}
			}
		}
	});

	it('counts an offline edit in a deleted parent even when only the clock advances', async () => {
		const auth = createCrdtAuthority();
		const editor = new Y.Doc();
		const offline = new Y.Doc();
		try {
			await auth.acquire('t');
			editor.getMap('m').set('one', new Y.Map());
			const initial = Y.encodeStateAsUpdate(editor);
			expect(auth.admitUpdate('t', initial).applied).toBe(true);
			Y.applyUpdate(offline, initial);
			const edit = captureUpdate(offline, () => offline.getMap('m').get('one').set('x', 1));
			const remove = captureUpdate(editor, () => editor.getMap('m').delete('one'));
			expect(auth.admitUpdate('t', remove).applied).toBe(true);
			expect(auth.admitUpdate('t', edit).applied).toBe(true);
			expect(auth.admitUpdate('t', edit).code).toBe('DUPLICATE');
			const clocks = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(auth.diff('t')));
			expect(clocks.get(offline.clientID)).toBe(1);
		} finally {
			auth.destroy();
			editor.destroy();
			offline.destroy();
		}
	});

	it('builds no change events for containers inside containers', async () => {
		const DEPTH = 500;
		const auth = createCrdtAuthority();
		const docs = counters.docRefs = [];
		await auth.acquire('t');
		counters.docRefs = null;
		let noted = 0;
		docs[0].deref().on('afterTransaction', (transaction) => {
			for (const events of transaction.changedParentTypes.values()) noted += events.length;
		});
		/** One item per client clock, each in the array `parentOf` names. @param {number} client @param {(i: number) => number} parentOf @param {number[]} content */
		const frame = (client, parentOf, content) => {
			const e = enc.createEncoder();
			for (const n of [1, DEPTH, client, 0]) enc.writeVarUint(e, n);
			for (let i = 0; i < DEPTH; i++) {
				enc.writeUint8(e, content[0]);
				if (parentOf(i) < 0) {
					enc.writeVarUint(e, 1);
					enc.writeVarString(e, 'list');
				} else {
					for (const n of [0, 1, parentOf(i)]) enc.writeVarUint(e, n);
				}
				enc.writeVarUint(e, content[1]);
			}
			enc.writeVarUint(e, 0);
			return enc.toUint8Array(e);
		};
		try {
			// Arrays (type 0) inside each other, then one deleted unit in every one of them.
			expect(auth.admitUpdate('t', frame(1, (i) => i - 1, [7, 0])).applied).toBe(true);
			expect(auth.admitUpdate('t', frame(2, (i) => i, [1, 1])).applied).toBe(true);
			// Yjs would note 125,000.
			expect(noted).toBe(0);
		} finally {
			auth.destroy();
		}
	});

	it('does not read the history of a map key to place an item behind its last value', async () => {
		const editors = [30, 31].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		// Two editors in turn, so that the old values do not merge into one item.
		for (let i = 0; i < 400; i++) {
			const [from, to] = i % 2 ? editors : [editors[1], editors[0]];
			from.getMap('map').set('k', i);
			Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
		}
		for (let i = 0; i < 4; i++) editors[0].getArray('a').insert(i, [new Uint8Array([i])]);
		const state = Y.encodeStateAsUpdate(editors[0]);
		const at = (i) => { let item = editors[0].getArray('a')._start; while (i-- > 0) item = item.right; return [item.id.client, item.id.clock]; };
		const { id } = editors[0].getMap('map')._map.get('k');
		const auth = createCrdtAuthority({ persist: { load: () => state } });
		await auth.acquire('t');
		try {
			// The first item is out of order, so every later one is placed in its list.
			const frame = binaryRun(PROBE, 0, [{ o: at(2), r: at(0) }, { o: [id.client, id.clock] }]);
			const { res, steps } = countListSteps(auth, frame);
			expect(res).toMatchObject({ applied: true, code: null });
			expect(steps).toBeLessThan(150);
		} finally {
			auth.destroy();
			for (const d of editors) d.destroy();
		}
	});

	it('looks for the first value of a map key no further than the frame budget', async () => {
		const auth = createCrdtAuthority({ maxSamePositionInserts: 4 });
		await auth.acquire('t');
		const editors = [30, 31].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		for (let i = 0; i < 2000; i++) {
			const [from, to] = i % 2 ? editors : [editors[1], editors[0]];
			const update = captureUpdate(from, () => { from.getMap('map').set('k', i); });
			expect(auth.admitUpdate('t', update).applied).toBe(true);
			Y.applyUpdate(to, update);
		}
		const newcomer = new Y.Doc();
		newcomer.clientID = 40;
		try {
			// Written without having seen any of the 2,000 values.
			const { res, steps } = countListSteps(auth, captureUpdate(newcomer, () => { newcomer.getMap('map').set('k', 'new'); }));
			expect(res.applied).toBe(true);
			expect(steps).toBeLessThan(1000);
		} finally {
			auth.destroy();
			for (const d of [...editors, newcomer]) d.destroy();
		}
	});

	it('copies no document for a map key that was written many times', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const editor = new Y.Doc();
		const card = editor.getMap('card');
		const refused = [];
		editor.on('update', (u) => { if (!auth.admitUpdate('t', u).applied) refused.push(u); });
		try {
			for (let i = 0; i < 20; i++) editor.transact(() => { card.set('x', i); card.set('y', i); });
			counters.docRefs = [];
			for (let i = 20; i < 40; i++) editor.transact(() => { card.set('x', i); card.set('y', i); });
			expect(counters.docRefs).toHaveLength(0);
			counters.docRefs = null;
			// A value that is a container takes its content with it.
			card.set('x', new Y.Map([['a', 1]]));
			card.set('x', 'plain');
			expect(refused).toHaveLength(0);
			const stored = new Y.Doc();
			Y.applyUpdate(stored, auth.diff('t'));
			expect(stored.getMap('card').toJSON()).toEqual({ x: 'plain', y: 39 });
			stored.destroy();
		} finally {
			counters.docRefs = null;
			auth.destroy();
			editor.destroy();
		}
	});

	it('takes a write over a value the editor never saw, whether that is a container or not, without a copy of the document', async () => {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const [first, second] = [1, 2].map((clientID) => Object.assign(new Y.Doc(), { clientID }));
		const stored = new Y.Doc();
		try {
			first.getMap('m').set('container', new Y.Map([['a', 1]]));
			first.getMap('m').set('plain', 1);
			expect(auth.admitUpdate('t', Y.encodeStateAsUpdate(first)).applied).toBe(true);
			// The second editor never saw the values, so its updates name no delete.
			for (const key of ['plain', 'container']) {
				const update = captureUpdate(second, () => { second.getMap('m').set(key, 2); });
				counters.docRefs = [];
				expect(auth.admitUpdate('t', update).applied).toBe(true);
				expect(counters.docRefs, key).toHaveLength(0);
				counters.docRefs = null;
			}
			Y.applyUpdate(stored, auth.diff('t'));
			expect(stored.getMap('m').toJSON()).toEqual({ container: 2, plain: 2 });
		} finally {
			counters.docRefs = null;
			auth.destroy();
			for (const doc of [first, second, stored]) doc.destroy();
		}
	});

	it('widens one map delete across a clock boundary without merging updates', async () => {
		const auth = createCrdtAuthority();
		const editor = new Y.Doc();
		const viewer = new Y.Doc();
		editor.clientID = 512;
		try {
			await auth.acquire('t');
			editor.getText('prefix').insert(0, 'x'.repeat(127));
			const map = editor.getMap('m');
			map.set('a', 1);
			map.set('a', 2);
			map.set('b', 3);
			map.set('keep', 4);
			const initial = auth.admitUpdate('t', Y.encodeStateAsUpdate(editor));
			expect(initial.applied).toBe(true);
			Y.applyUpdate(viewer, initial.bytes);
			const update = captureUpdate(editor, () => {
				map.delete('a');
				map.delete('b');
			});
			const original = update.slice();
			counters.mostMerged = 0;
			const result = auth.admitUpdate('t', update);
			expect(result.applied).toBe(true);
			expect(update).toEqual(original);
			expect(Y.decodeUpdate(result.bytes).ds.clients.get(512)).toMatchObject([{ clock: 127, len: 3 }]);
			Y.applyUpdate(viewer, result.bytes);
			expect(viewer.getMap('m').toJSON()).toEqual({ keep: 4 });
			expect(auth.admitUpdate('t', update).code).toBe('DUPLICATE');
			expect(counters.mostMerged).toBe(0);
		} finally {
			auth.destroy();
			editor.destroy();
			viewer.destroy();
		}
	});

	it('deletes the values many clients set twice without merging an update for each', async () => {
		const CLIENTS = 50;
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const editor = new Y.Doc();
		for (let i = 0; i < CLIENTS; i++) {
			const peer = new Y.Doc();
			peer.clientID = 100 + i;
			for (const value of [1, 2]) peer.getMap('map').set('key' + i, value);
			const update = Y.encodeStateAsUpdate(peer);
			expect(auth.admitUpdate('t', update).applied).toBe(true);
			Y.applyUpdate(editor, update);
			peer.destroy();
		}
		const clear = captureUpdate(editor, () => { for (let i = 0; i < CLIENTS; i++) editor.getMap('map').delete('key' + i); });
		try {
			counters.mostMerged = 0;
			const { applied, bytes } = auth.admitUpdate('t', clear);
			expect(applied).toBe(true);
			// Every delete takes along the value its client had there before.
			expect(Y.decodeUpdate(bytes).ds.clients.size).toBe(CLIENTS);
			for (const [range] of Y.decodeUpdate(bytes).ds.clients.values()) expect(range).toMatchObject({ clock: 0, len: 2 });
			// Yjs looks up each client of a delete set in every update it merges.
			expect(counters.mostMerged).toBe(2);
		} finally {
			auth.destroy();
			editor.destroy();
		}
	});

	it('opens a stored document without walking its whole list for every pair of anchors', async () => {
		const MIDDLE = 50;
		const SIDE = 20;
		/** @param {number} run items typed into the middle after the pairs @param {boolean} [relayed] */
		async function checksToOpen(run, relayed) {
			const auth = createCrdtAuthority();
			await auth.acquire('t');
			/** @param {number} client @param {number} clock @param {Array<object>} items */
			const admit = (client, clock, items) => expect(auth.admitUpdate('t', binaryRun(client, clock, items)).applied).toBe(true);
			admit(LIST, 0, [{}]);
			for (let i = 0; i < SIDE; i++) admit(10 + i, 0, [{ o: [LIST, 0] }]);
			admit(MIDDLE, 0, [{ o: [LIST, 0] }]);
			for (let i = 0; i < SIDE; i++) admit(100 + i, 0, [{ o: [LIST, 0] }]);
			// Items between one of the first twenty and one of the last twenty,
			// which do not name each other.
			for (let i = 0; i < SIDE * SIDE; i++) admit(200, i, [{ o: [10 + i % SIDE, 0], r: [100 + Math.floor(i / SIDE), 0] }]);
			admit(300, 0, Array.from({ length: run }, (_, i) => ({ o: i === 0 ? [MIDDLE, 0] : [300, i - 1] })));
			const state = auth.diff('t');
			auth.destroy();
			const opened = createCrdtAuthority(relayed ? {} : { persist: { load: () => state } });
			counters.itemChecks = 0;
			await opened.acquire('t');
			if (relayed) expect(opened.admitUpdate('t', state, { source: 'cluster' }).applied).toBe(true);
			const checks = counters.itemChecks;
			// Pairs past the budget stand as they were stored.
			expect(Buffer.compare(Buffer.from(opened.diff('t')), Buffer.from(state))).toBe(0);
			opened.destroy();
			return checks;
		}
		for (const relayed of [false, true]) {
			const small = await checksToOpen(2000, relayed);
			const large = await checksToOpen(8000, relayed);
			// 400 pairs across the whole run would take 400 x 6,000 steps more.
			expect(large - small).toBeLessThan(200 * 6000);
		}
	}, 30_000);
});

describe('one wide delete over a list built in pairs is applied in one pass', () => {
	// A list where each pair (a letter and a value behind it) is put in front of
	// the one before. Yjs merges such a delete from right to left and moves every
	// struct behind each merged one, once per pair, so deleting it with a single
	// range costs the square of its items. The contiguous row of the same length
	// merges with one splice and is the control. Raw v1 frames, like a client
	// sends; `pairs=false` builds the row. The clock of every struct is its index.
	const C = 5;
	class Out {
		constructor() { this.b = new Uint8Array(1 << 20); this.n = 0; }
		u(v) { while (v > 127) { this.b[this.n++] = 128 | (v % 128); v = Math.floor(v / 128); } this.b[this.n++] = v; }
		done() { return this.b.slice(0, this.n); }
	}
	/** @param {number} from @param {number} to @param {boolean} pairs */
	function frame(from, to, pairs) {
		const o = new Out();
		o.u(1); o.u(to - from); o.u(C); o.u(from);
		for (let i = from; i < to; i++) {
			const letter = i % 2 === 0;
			const before = pairs ? (i >> 1) - 1 : -1;
			const origin = pairs ? (letter ? null : i - 1) : i === 0 ? null : i - 1;
			const right = before < 0 ? null : before * 2;
			o.b[o.n++] = (letter ? 4 : 8) | (origin !== null ? 128 : 0) | (right !== null ? 64 : 0);
			if (origin !== null) { o.u(C); o.u(origin); }
			if (right !== null) { o.u(C); o.u(right); }
			if (origin === null && right === null) { o.u(1); o.u(1); o.b[o.n++] = 108; }
			if (letter) { o.u(1); o.b[o.n++] = 97; } else { o.u(1); o.b[o.n++] = 120; }
		}
		o.u(0);
		return o.done();
	}
	/**
	 * Elements shifted in a struct array while the one delete is applied. Yjs
	 * merges the delete with array splices that move every struct behind each
	 * merged one - quadratic for the pairs shape. The one-pass path rebuilds the
	 * array instead, so it shifts almost nothing. The count is deterministic
	 * where wall time is not (the same delete has been seen at 0.2 s and at 7 s).
	 * @param {boolean} pairs @param {number} total
	 */
	async function shiftsToDelete(pairs, total) {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		for (let i = 0; i < total; i += 2600) {
			const res = auth.admitUpdate('t', frame(i, Math.min(i + 2600, total), pairs));
			expect(res.applied, 'building the list is admitted').toBe(true);
		}
		const o = new Out();
		o.u(0); o.u(1); o.u(C); o.u(1); o.u(0); o.u(total); // no structs, one delete range over all of it
		const del = o.done();
		const realSplice = Array.prototype.splice;
		let shifts = 0;
		let counting = true;
		// Scoped to the one call, restored at once; small arrays are ignored as noise.
		Array.prototype.splice = function (start) {
			if (counting && typeof start === 'number' && this.length > 64) shifts += Math.max(0, this.length - start);
			return realSplice.apply(this, arguments);
		};
		let res;
		try { res = auth.admitUpdate('t', del); } finally { counting = false; Array.prototype.splice = realSplice; }
		expect(res.applied, 'the delete is admitted and applied').toBe(true);
		auth.destroy();
		return shifts;
	}

	it('merges it with a one-pass rebuild, not a splice per pair', async () => {
		const TOTAL = 6000; // comfortably past WIDE_DELETE_ITEMS (1024)
		const row = await shiftsToDelete(false, TOTAL);
		const pairs = await shiftsToDelete(true, TOTAL);
		console.log(`wide-delete struct-array shifts: row=${row} pairs=${pairs}`);
		// The one-pass rebuild shifts O(total) for either shape. A splice per pair
		// shifts about total*total/2 (millions here) for the pairs case.
		expect(pairs).toBeLessThan(50 * TOTAL);
	}, 30_000);

	/** One update that brings the whole list AND deletes it, so the delete reaches
	 * brought structs (clock >= baseClock), not ones already in the document. */
	function frameWithDelete(total, pairs) {
		const o = new Out();
		o.u(1); o.u(total); o.u(C); o.u(0);
		for (let i = 0; i < total; i++) {
			const letter = i % 2 === 0;
			const before = pairs ? (i >> 1) - 1 : -1;
			const origin = pairs ? (letter ? null : i - 1) : i === 0 ? null : i - 1;
			const right = before < 0 ? null : before * 2;
			o.b[o.n++] = (letter ? 4 : 8) | (origin !== null ? 128 : 0) | (right !== null ? 64 : 0);
			if (origin !== null) { o.u(C); o.u(origin); }
			if (right !== null) { o.u(C); o.u(right); }
			if (origin === null && right === null) { o.u(1); o.u(1); o.b[o.n++] = 108; }
			if (letter) { o.u(1); o.b[o.n++] = 97; } else { o.u(1); o.b[o.n++] = 120; }
		}
		o.u(1); o.u(C); o.u(1); o.u(0); o.u(total); // delete set: client C, one range over all of it
		return o.done();
	}
	async function shiftsToBringAndDelete(pairs, total) {
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const u = frameWithDelete(total, pairs);
		const realSplice = Array.prototype.splice;
		let shifts = 0;
		let counting = true;
		Array.prototype.splice = function (start) {
			if (counting && typeof start === 'number' && this.length > 64) shifts += Math.max(0, this.length - start);
			return realSplice.apply(this, arguments);
		};
		let res;
		try { res = auth.admitUpdate('t', u); } finally { counting = false; Array.prototype.splice = realSplice; }
		expect(res.applied, 'the brought-and-deleted update is admitted and applied').toBe(true);
		auth.destroy();
		return shifts;
	}

	it('merges a brought-and-deleted list in one pass too', async () => {
		const TOTAL = 6000;
		const row = await shiftsToBringAndDelete(false, TOTAL);
		const pairs = await shiftsToBringAndDelete(true, TOTAL);
		console.log(`brought-and-deleted struct-array shifts: row=${row} pairs=${pairs}`);
		expect(pairs).toBeLessThan(50 * TOTAL);
	}, 30_000);

	it.each(['full', 'emptied before'])('merges a list in one pass when its container is deleted, %s', async (how) => {
		// The delete names one item, the container. An item of another list after
		// each pair keeps the pairs apart, and an emptied list comes along in the
		// items that Yjs wants to look at once more.
		const PAIRS = 2000;
		const auth = createCrdtAuthority();
		await auth.acquire('t');
		const doc = new Y.Doc();
		doc.clientID = C;
		doc.on('update', (update) => expect(auth.admitUpdate('t', update).applied).toBe(true));
		const list = new Y.Array();
		doc.getArray('l').insert(0, [list]);
		doc.transact(() => {
			for (let i = 0; i < PAIRS; i++) {
				list.insert(0, [Uint8Array.of(1), i]);
				if (how === 'full') doc.getArray('other').insert(0, [i]);
			}
		});
		if (how !== 'full') list.delete(0, 2 * PAIRS);
		const o = new Out();
		o.u(0); o.u(1); o.u(C); o.u(1); o.u(0); o.u(1);
		let result;
		const moves = movesDuring(() => { result = auth.admitUpdate('t', o.done()); });
		expect(result.applied).toBe(true);
		// Yjs alone moves about PAIRS * PAIRS entries.
		expect(moves).toBeLessThan(20 * PAIRS);
		const copy = new Y.Doc();
		Y.applyUpdate(copy, auth.diff('t'));
		expect(copy.getArray('l').length).toBe(0);
		expect(copy.getArray('other').length).toBe(how === 'full' ? PAIRS : 0);
		auth.destroy();
	}, 30_000);
});
