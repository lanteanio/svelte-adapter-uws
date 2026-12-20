import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import * as enc from 'lib0/encoding';

const counters = vi.hoisted(() => ({
	shareSteps: 0,
	shareStepsOutsideEncode: 0,
	encodeCalls: 0,
	decodeCalls: 0,
	inEncode: 0,
	countingEnabled: false,
	listSteps: 0,
	countingListSteps: false,
	rangeReads: 0,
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

	it('releases its documents and remembered duplicates on destroy while still referenced', async () => {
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
		auth.destroy();
		// V8 can hold a recent admission's closure, and with it the document,
		// while it optimizes that code, so collection gets a few chances.
		let released = false;
		for (let attempt = 0; attempt < 50 && !released; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			gc();
			released = docs.every((ref) => ref.deref() === undefined);
		}
		expect(released).toBe(true);
		expect(auth.admitUpdate('a', frame).code).toBe('DESTROYED');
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
	});

	it('refuses anchors further apart than the frame budget after walking only the budget', async () => {
		// 20,000 items share one origin; the cluster source carries no
		// same-position cap, the client frame below does.
		const auth = await longListAuthority(2, 20_000, { source: 'cluster' });
		try {
			const far = countListSteps(auth, binaryRun(PROBE, 0, [{ o: [BLOCK, 19_999], r: [BLOCK, 0] }]));
			expect(far.res).toMatchObject({ ok: false, code: 'UPDATE_TOO_COMPLEX', limit: 256 * 64 });
			expect(far.steps).toBeLessThan(256 * 64 + 1000);
			// Anchors within the budget pass the same check.
			const near = countListSteps(auth, binaryRun(PROBE, 0, [{ o: [BLOCK, 19_999], r: [BLOCK, 19_000] }]));
			expect(near.res.applied).toBe(true);
		} finally {
			auth.destroy();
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
				// Walking the gap once per item, 300 x 2,000 steps, would run
				// past the 16,384-step budget and refuse this honest frame.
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
		const DEPTH = 1000;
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
			// Yjs would note half a million.
			expect(noted).toBe(0);
		} finally {
			auth.destroy();
		}
	});
});
