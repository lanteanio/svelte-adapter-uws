/**
 * Per-connection short-id key dictionaries and the delta-coded stamp helpers
 * shared by the binary topic codecs.
 *
 * A dictionaried wire replaces repeated key strings with small per-connection
 * integer ids: the first time a key appears on a connection it is announced
 * inline (the key string travels once); after that a frame carries a 1-2 byte
 * id and the decoder resolves it from a cached id->key map. The keyref is a
 * single varint `v`:
 *
 *   - `v == 0` KEY-ASSIGN: followed by `varint(id)` then the key string.
 *     Binds `id -> key` for this connection, then this occurrence uses `id`.
 *   - `v == 1` INLINE: followed by the key string, with no id binding. The
 *     overflow fallback when the id space is exhausted within a single frame.
 *   - `v >= 2` REF: the id is `v - 2` (0 and 1 are reserved for the escapes
 *     above). No key bytes on the wire.
 *
 * Eviction: ids live in a bounded space (`maxEntries`, default 65536). The
 * dict grows until the cap, then a new key reclaims the least-recently-used
 * entry whose last use predates the current frame (so an id assigned earlier
 * in the same frame is never reused by a later entry in that frame) and takes
 * its id; the decoder re-syncs from the KEY-ASSIGN that carries the reused
 * id. A key that still cannot get an id (a single frame referencing more than
 * `maxEntries` distinct keys) falls back to a full-string INLINE keyref.
 * There is no free-on-remove: a removal leaves the id bound, so a
 * re-appearing key reuses it with no new assign, and LRU reclaims genuinely
 * departed ids at the cap. State is per-connection and discarded when the
 * connection closes; both sides reset on reconnect.
 *
 * The delta-stamp helpers carry a server wall-clock stamp at one byte
 * steady-state: the first stamp a fresh dictionary writes is the absolute
 * epoch-ms value; every later one is the non-negative delta against the
 * dictionary's `lastT` (a backward wall step writes 0 and holds, so both
 * sides stay non-decreasing and in lock-step). The stamp state lives on the
 * dictionaries with the same in-order, reset-on-reconnect,
 * untouched-on-JSON-fallback discipline as the key map - a codec must fully
 * validate a frame BEFORE writing its stamp, so a frame that falls back to
 * JSON leaves both sides' state unchanged.
 *
 * Pure: no clocks, no timers, no imports. Time enters only through the
 * injected `timeSource` a consuming codec binds, so the module bundles for
 * the browser and runs under a deterministic harness unchanged.
 *
 * @module svelte-adapter-uws/src/runtime/keydict
 */

/** Default id-space size: 16-bit ids, evicted least-recently-used at the cap. */
export const DEFAULT_MAX_ENTRIES = 65536;

/**
 * Strict total order for LRU eviction: oldest `lastUsed` first, breaking ties
 * by oldest insertion order (`insertSeq`), matching a Map-insertion-order
 * linear scan identically.
 * @param {{ lastUsed: number, insertSeq: number }} a
 * @param {{ lastUsed: number, insertSeq: number }} b
 */
function entryBefore(a, b) {
	return a.lastUsed < b.lastUsed || (a.lastUsed === b.lastUsed && a.insertSeq < b.insertSeq);
}

/**
 * Per-connection encoder dictionary: maps each key to a small integer id so a
 * frame carries a 1-2 byte ref rather than the full key string on every entry.
 *
 * Once full, uses an indexed binary min-heap keyed by `(lastUsed, insertSeq)` so LRU
 * eviction at `maxEntries` runs in O(log N) while keeping tie-breaking
 * byte-identical to a Map-insertion-order scan.
 */
export class KeyEncodeDict {
	/**
	 * @param {number} [maxEntries]
	 * @param {(evictedKey: string, reusedId: number) => void} [onEvict]
	 */
	constructor(maxEntries = DEFAULT_MAX_ENTRIES, onEvict = undefined) {
		this.maxEntries = maxEntries;
		/** @type {((evictedKey: string, reusedId: number) => void) | undefined} */
		this.onEvict = onEvict;
		/** @type {Map<string, { key: string, id: number, lastUsed: number, insertSeq: number, heapIdx: number }>} */
		this.byKey = new Map();
		/** @type {Array<{ key: string, id: number, lastUsed: number, insertSeq: number, heapIdx: number }>} */
		this._heap = [];
		this._insertSeq = 0;
		this.nextId = 0;
		// Monotonic per-frame counter. `beginFrame()` advances it; an entry's
		// `lastUsed` records the frame it was last referenced, so eviction can
		// skip ids touched in the current frame.
		this.clock = 0;
	}

	/** Advance the per-frame clock. Call once at the start of each encode. */
	beginFrame() {
		this.clock++;
	}

	/**
	 * Pin an already-interned key to the current frame clock without emitting a
	 * wire reference, keeping the min-heap invariant intact (used by multi-pass
	 * batch encoders before allocating new ids in the same frame).
	 * @param {string} key
	 */
	touch(key) {
		const entry = this.byKey.get(key);
		if (entry === undefined) return;
		if (this._heap.length === 0) { entry.lastUsed = this.clock; return; }
		if (entry.lastUsed === this.clock) return;
		const prev = entry.lastUsed;
		entry.lastUsed = this.clock;
		if (this.clock > prev) this._siftDown(entry.heapIdx);
		else this._siftUp(entry.heapIdx);
	}

	/**
	 * Write a keyref for `key`: a REF (`varint(id + 2)`) when the key is already
	 * interned, otherwise a KEY-ASSIGN (`varint(0)`, `varint(id)`, key string)
	 * after allocating an id - or an INLINE (`varint(1)`, key string) when the
	 * id space is exhausted for this frame.
	 * @param {import('./wire.js').ByteWriter} w
	 * @param {string} key
	 */
	writeKey(w, key) {
		const entry = this.byKey.get(key);
		if (entry !== undefined) {
			if (this._heap.length === 0) entry.lastUsed = this.clock;
			else if (entry.lastUsed !== this.clock) {
				const prev = entry.lastUsed;
				entry.lastUsed = this.clock;
				if (this.clock > prev) this._siftDown(entry.heapIdx);
				else this._siftUp(entry.heapIdx);
			}
			w.varint(entry.id + 2);
			return;
		}
		const id = this._alloc();
		if (id < 0) {
			w.varint(1);
			w.str(key);
			return;
		}
		const next = { key, id, lastUsed: this.clock, insertSeq: this._insertSeq++, heapIdx: -1 };
		this.byKey.set(key, next);
		// Before the dictionary fills, every hit only updates its timestamp.
		// Build the index once, in linear time at the last free id. Every
		// subsequent eviction and replacement then costs O(log N).
		if (this._heap.length > 0) {
			next.heapIdx = this._heap.length;
			this._heap.push(next);
			this._siftUp(next.heapIdx);
		} else if (this.byKey.size === this.maxEntries) {
			for (const item of this.byKey.values()) {
				item.heapIdx = this._heap.length;
				this._heap.push(item);
			}
			for (let i = (this._heap.length >> 1) - 1; i >= 0; i--) this._siftDown(i);
		}
		w.varint(0);
		w.varint(id);
		w.str(key);
	}

	/** @param {number} idx */
	_siftUp(idx) {
		const heap = this._heap;
		const node = heap[idx];
		while (idx > 0) {
			const parentIdx = (idx - 1) >> 1;
			const parent = heap[parentIdx];
			if (!entryBefore(node, parent)) break;
			heap[idx] = parent;
			parent.heapIdx = idx;
			idx = parentIdx;
		}
		heap[idx] = node;
		node.heapIdx = idx;
	}

	/** @param {number} idx */
	_siftDown(idx) {
		const heap = this._heap;
		const n = heap.length;
		const node = heap[idx];
		while (true) {
			const left = (idx << 1) + 1;
			if (left >= n) break;
			let smallest = left;
			const right = left + 1;
			if (right < n && entryBefore(heap[right], heap[left])) smallest = right;
			const child = heap[smallest];
			if (!entryBefore(child, node)) break;
			heap[idx] = child;
			child.heapIdx = idx;
			idx = smallest;
		}
		heap[idx] = node;
		node.heapIdx = idx;
	}

	/** @returns {number} a usable id, or -1 when none can be freed this frame. */
	_alloc() {
		if (this.byKey.size === 0 && this._heap.length > 0) this._heap.length = 0;
		if (this.nextId < this.maxEntries) return this.nextId++;
		const heap = this._heap;
		if (heap.length === 0) return -1;
		// At cap: reclaim the least-recently-used id whose last use predates the
		// current frame, so a key this frame just assigned is never evicted by a
		// later key in the same frame.
		const victim = heap[0];
		if (victim.lastUsed >= this.clock) return -1;
		const last = heap.pop();
		if (heap.length > 0) {
			heap[0] = last;
			last.heapIdx = 0;
			this._siftDown(0);
		}
		victim.heapIdx = -1;
		this.byKey.delete(victim.key);
		if (this.onEvict) this.onEvict(victim.key, victim.id);
		return victim.id;
	}
}

/**
 * Per-connection decoder dictionary: the inverse of {@link KeyEncodeDict}.
 * Resolves a keyref back to its key, caching `id -> key` so a REF costs one
 * `Map.get` and no per-entry string decode. Reset on reconnect.
 */
export class KeyDecodeDict {
	/**
	 * @param {number} [maxEntries]
	 * @param {(prevKey: string, id: number) => void} [onEvict]
	 */
	constructor(maxEntries = DEFAULT_MAX_ENTRIES, onEvict = undefined) {
		this.maxEntries = maxEntries;
		/** @type {((prevKey: string, id: number) => void) | undefined} */
		this.onEvict = onEvict;
		/** @type {Map<number, string>} */
		this.byId = new Map();
	}

	/**
	 * Read a keyref and resolve it to a key, recording any KEY-ASSIGN binding.
	 * Returns null when a REF cannot be resolved (a desync the caller turns into
	 * a dropped frame).
	 * @param {import('./wire.js').ByteReader} r
	 * @returns {string | null}
	 */
	readKey(r) {
		const v = r.varint();
		if (!Number.isSafeInteger(v)) throw new RangeError('wire: keyref varint overflow');
		if (v === 0) {
			const id = r.varint();
			if (!Number.isSafeInteger(id)) throw new RangeError('wire: key id varint overflow');
			if (!(id >= 0 && id < this.maxEntries)) throw new RangeError('wire: key id out of range');
			const key = r.str();
			const prev = this.byId.get(id);
			if (prev === undefined && !(this.byId.size < this.maxEntries)) {
				throw new RangeError('wire: key dictionary capacity exceeded');
			}
			this.byId.set(id, key);
			if (prev !== undefined && prev !== key && this.onEvict) {
				this.onEvict(prev, id);
			}
			return key;
		}
		if (v === 1) return r.str();
		const key = this.byId.get(v - 2);
		return key === undefined ? null : key;
	}
}

/**
 * Read a keyref against `keyDict` without mutating `keyDict.byId` yet; any
 * `KEY-ASSIGN` bindings are recorded in `staged` and committed only after the
 * surrounding frame finishes validating.
 * @param {import('./wire.js').ByteReader} r
 * @param {KeyDecodeDict} keyDict
 * @param {{ byId: Record<number, string>, list: Array<number | string>, addedCount: number, stageEviction?: (key: string) => void }} staged
 * @returns {string | null}
 */
export function readStagedKey(r, keyDict, staged) {
	const v = r.varint();
	if (!Number.isSafeInteger(v)) throw new RangeError('wire: keyref varint overflow');
	if (v === 0) {
		const id = r.varint();
		if (!Number.isSafeInteger(id)) throw new RangeError('wire: key id varint overflow');
		const maxEntries = keyDict.maxEntries ?? DEFAULT_MAX_ENTRIES;
		if (!(id >= 0 && id < maxEntries)) throw new RangeError('wire: key id out of range');
		const key = r.str();
		const prevStaged = staged.byId[id];
		const prevExisting = prevStaged !== undefined ? prevStaged : keyDict.byId.get(id);
		if (prevExisting === undefined && !(keyDict.byId.size + staged.addedCount < maxEntries)) {
			throw new RangeError('wire: key dictionary capacity exceeded');
		}
		if (prevExisting === undefined) staged.addedCount++;
		else if (prevExisting !== key) staged.stageEviction?.(prevExisting);
		staged.byId[id] = key;
		staged.list.push(id, key);
		return key;
	}
	if (v === 1) return r.str();
	const refId = v - 2;
	const stagedVal = staged.byId[refId];
	if (stagedVal !== undefined) return stagedVal;
	const key = keyDict.byId.get(refId);
	return key === undefined ? null : key;
}

/**
 * Commit key-assign bindings staged by {@link readStagedKey} into `keyDict`,
 * firing `keyDict.onEvict` identically to `KeyDecodeDict.readKey`.
 * @param {KeyDecodeDict} keyDict
 * @param {{ list: Array<number | string> }} staged
 */
export function commitStagedKeys(keyDict, staged) {
	const list = staged.list;
	for (let i = 0; i < list.length; i += 2) {
		const id = /** @type {number} */ (list[i]);
		const key = /** @type {string} */ (list[i + 1]);
		const prev = keyDict.byId.get(id);
		Map.prototype.set.call(keyDict.byId, id, key);
		if (prev !== undefined && prev !== key && keyDict.onEvict) {
			keyDict.onEvict(prev, id);
		}
	}
}

/**
 * Write the delta-coded server stamp for a frame. Runs only after the frame
 * is fully validated - a JSON fallback never reaches this point, so the stamp
 * state, like the key dictionary, is untouched on fallback.
 * @param {import('./wire.js').ByteWriter} w
 * @param {{ timeSource: () => number, lastT: number }} dict
 * @param {number} [t] Pre-sampled when the time source can reenter a planned encode.
 */
export function writeDeltaStamp(w, dict, t = dict.timeSource()) {
	if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) t = dict.lastT < 0 ? 0 : dict.lastT;
	t = Math.floor(t);
	if (dict.lastT < 0) {
		w.varint(t);
		dict.lastT = t;
		return;
	}
	let d = t - dict.lastT;
	if (d < 0) d = 0;
	w.varint(d);
	dict.lastT += d;
}

/**
 * Read a delta-coded server stamp, mirroring {@link writeDeltaStamp}.
 * @param {import('./wire.js').ByteReader} r
 * @param {{ lastT: number }} dict
 * @returns {number}
 */
export function readDeltaStamp(r, dict) {
	const v = r.varint();
	if (!Number.isSafeInteger(v)) throw new RangeError('wire: stamp varint overflow');
	if (dict.lastT < 0) {
		dict.lastT = v;
		return v;
	}
	const next = dict.lastT + v;
	if (!Number.isSafeInteger(next)) throw new RangeError('wire: stamp overflow');
	dict.lastT = next;
	return next;
}
