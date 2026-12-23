/**
 * Shared O(1)-timer scheduling structures for fixed-delay queues, variable
 * short-deadline queues, and coarse hashed timing wheels.
 *
 * Entries share a timer only while the timers are the native ones. On those of a
 * test or a simulation (`vi.useFakeTimers()`, `mock.timers`, `setRuntimeEnv()`)
 * each entry has a timer of its own: such timers can disappear with entries
 * pending and do not always bring a clock. Idle structures keep zero active timers.
 *
 * The callback of a queue runs in the async context its entry was scheduled in, as
 * with a timer for each: what it publishes carries the trace of its own request and
 * finds the AsyncLocalStorage values of it. The wheel does not keep that context.
 *
 * @module svelte-adapter-uws/src/runtime/utils/timing-wheel
 */

import { AsyncResource, executionAsyncId } from 'node:async_hooks';
import { setTimer, clearTimer, nativeTimers } from '../runtime.js';

/** The longest delay a timer can hold. A longer wait is armed in parts. */
const MAX_WAIT = 0x7fffffff;

/** @param {number} time @param {number} now */
function waitUntil(time, now) {
	return Math.min(Math.max(0, Math.ceil(time - now)), MAX_WAIT);
}

/**
 * Unref a timer handle when requested and supported by the runtime.
 * @param {any} timer
 * @param {boolean} unref
 */
function maybeUnref(timer, unref) {
	if (unref && timer && typeof timer.unref === 'function') timer.unref();
}

/** An entry of a shared timer. Starting a key again makes a new one, for the new context. */
class Entry extends AsyncResource {
	/** @param {any} key @param {any} value @param {number} deadline @param {number} seq */
	constructor(key, value, deadline, seq) {
		// The id is the default. Given as a number it halves the cost of an entry.
		super('adapter-uws.deadline', executionAsyncId());
		this.key = key;
		this.value = value;
		this.deadline = deadline;
		this.seq = seq;
	}
}

// Assigned in the constructors: as class fields they cost another 9 ns per entry.

/** Linked to its neighbours by deadline. */
class ListEntry extends Entry {
	/** @param {any} key @param {any} value @param {number} deadline @param {number} seq */
	constructor(key, value, deadline, seq) {
		super(key, value, deadline, seq);
		/** @type {ListEntry | null} */
		this.next = null;
		/** @type {ListEntry | null} */
		this.previous = null;
		this.linked = false;
	}
}

/** Knows its place in the heap. */
class HeapEntry extends Entry {
	/** @param {any} key @param {any} value @param {number} deadline @param {number} seq */
	constructor(key, value, deadline, seq) {
		super(key, value, deadline, seq);
		this.index = -1;
	}
}

/**
 * The entries of a queue whose timers are not native, each with its own.
 * @template K
 * @template V
 * @param {(key: K, value: V) => void} onExpire
 * @param {boolean} unref
 */
function createOwnTimers(onExpire, unref) {
	/** @type {Map<K, { timer: any }>} */
	const entries = new Map();
	return {
		entries,
		/** @param {K} key @param {number} delay @param {V} value */
		schedule(key, delay, value) {
			const entry = { timer: null };
			entries.set(key, entry);
			entry.timer = setTimer(() => {
				if (entries.get(key) !== entry) return;
				entries.delete(key);
				onExpire(key, value);
			}, delay);
			maybeUnref(entry.timer, unref);
		},
		/** @param {K} key */
		cancel(key) {
			const entry = entries.get(key);
			if (entry === undefined) return false;
			entries.delete(key);
			clearTimer(entry.timer);
			return true;
		},
		clear() {
			for (const { timer } of entries.values()) clearTimer(timer);
			entries.clear();
		}
	};
}

/**
 * Deadlines that all lie the same delay ahead, behind a single timer. They end in
 * the order they were started, so a linked list keeps them sorted, and starting or
 * cancelling one touches only its neighbours. The caller keeps the entry.
 *
 * @template K
 * @template V
 * @param {number} delayMs - Non-negative finite delay in milliseconds
 * @param {(key: K, value: V) => void} onExpire
 * @param {{ unref?: boolean }} [options]
 */
export function createDelayList(delayMs, onExpire, options = {}) {
	const delay = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
	const unref = Boolean(options && options.unref);
	/** @type {ListEntry | null} */
	let head = null;
	/** @type {ListEntry | null} */
	let tail = null;
	/** Made when the timers are not native for the first time. @type {ReturnType<typeof createOwnTimers<ListEntry, any>> | null} */
	let own = null;
	/** @type {any} */
	let timer = null;
	let draining = false;
	let nextSeq = 0;

	/** @param {ListEntry} entry */
	function unlink(entry) {
		const { next, previous } = entry;
		if (previous === null) head = next;
		else previous.next = next;
		if (next === null) tail = previous;
		else next.previous = previous;
		entry.next = entry.previous = null;
		entry.linked = false;
	}

	/** @param {number} now */
	function arm(now) {
		if (timer !== null || head === null) return;
		timer = nativeTimers.set(drain, waitUntil(head.deadline, now));
		maybeUnref(timer, unref);
	}

	function drain() {
		timer = null;
		if (draining) return;
		draining = true;
		const now = nativeTimers.now();
		const cutoff = nextSeq;
		let firstError;
		let hasError = false;
		try {
			while (head !== null && head.seq < cutoff && head.deadline <= now) {
				const entry = head;
				unlink(entry);
				try {
					entry.runInAsyncScope(onExpire, undefined, entry.key, entry.value);
				} catch (err) {
					if (!hasError) {
						firstError = err;
						hasError = true;
					}
				}
			}
		} finally {
			draining = false;
			if (head !== null) arm(nativeTimers.now());
		}
		if (hasError) throw firstError;
	}

	/** @param {ListEntry} entry @returns {boolean} whether it was still waiting */
	function cancel(entry) {
		if (!entry.linked) return own !== null && own.cancel(entry);
		unlink(entry);
		if (head === null && timer !== null) {
			nativeTimers.clear(timer);
			timer = null;
		}
		return true;
	}

	return {
		/**
		 * Start the delay, in place of `replaced` if that is given. The timer then
		 * goes on instead of being cleared and set again.
		 * @param {K} key
		 * @param {V} value
		 * @param {ListEntry | null} [replaced]
		 * @returns {ListEntry}
		 */
		start(key, value, replaced) {
			const now = nativeTimers.now();
			const entry = new ListEntry(key, value, now + delay, nextSeq++);
			if (nativeTimers.active()) {
				entry.linked = true;
				entry.previous = tail;
				if (tail === null) head = entry;
				else tail.next = entry;
				tail = entry;
				if (timer === null && !draining) arm(now);
			} else {
				own ??= createOwnTimers((waiting, waited) => onExpire(waiting.key, waited), unref);
				own.schedule(entry, delay, value);
			}
			if (replaced != null) cancel(replaced);
			return entry;
		},

		cancel,

		/** Cancel all entries and disarm the timer. */
		clear() {
			while (head !== null) unlink(head);
			own?.clear();
			if (timer !== null) {
				nativeTimers.clear(timer);
				timer = null;
			}
		}
	};
}

/**
 * {@link createDelayList} by key: scheduling a key again starts its delay anew.
 *
 * @template K
 * @template V
 * @param {number} delayMs - Non-negative finite delay in milliseconds
 * @param {(key: K, value: V) => void} onExpire - Invoked when an entry expires
 * @param {{ unref?: boolean }} [options]
 */
export function createFixedDelayQueue(delayMs, onExpire, options) {
	/** @type {Map<K, ListEntry>} */
	const entries = new Map();
	const list = createDelayList(delayMs, (/** @type {K} */ key, /** @type {V} */ value) => {
		entries.delete(key);
		onExpire(key, value);
	}, options);

	return {
		/** @param {K} key @param {V} value */
		schedule(key, value) {
			entries.set(key, list.start(key, value, entries.get(key)));
		},

		/** @param {K} key @returns {boolean} whether it was still waiting */
		cancel(key) {
			const entry = entries.get(key);
			if (entry === undefined) return false;
			entries.delete(key);
			return list.cancel(entry);
		},

		/** @param {K} key @returns {boolean} */
		has(key) {
			return entries.has(key);
		},

		/** Cancel all pending entries and disarm the timer. */
		clear() {
			entries.clear();
			list.clear();
		},

		/** Number of pending entries. */
		get size() {
			return entries.size;
		}
	};
}

/**
 * Variable-deadline exact-millisecond queue backed by a single underlying timer
 * and an index-tracked binary min-heap.
 *
 * Suitable for variable short delays (e.g. per-cursor trailing throttle windows)
 * where coarse 250 ms bucketing would distort cadence, while collapsing N active
 * entries onto 1 timer handle.
 *
 * @template K
 * @template V
 * @param {(key: K, value: V) => void} onExpire
 * @param {{ unref?: boolean }} [options]
 */
export function createDeadlineQueue(onExpire, options = {}) {
	const unref = Boolean(options && options.unref);
	/** @type {HeapEntry[]} */
	const heap = [];
	/** @type {Map<K, HeapEntry>} */
	const byKey = new Map();
	/** Made when the timers are not native for the first time. @type {ReturnType<typeof createOwnTimers<K, V>> | null} */
	let own = null;
	/** @type {any} */
	let timer = null;
	let armedFor = Infinity;
	let draining = false;
	let nextSeq = 0;

	/** @param {number} i @param {number} j */
	function swap(i, j) {
		const a = heap[i];
		const b = heap[j];
		heap[i] = b;
		heap[j] = a;
		b.index = i;
		a.index = j;
	}

	/** @param {number} i */
	function siftUp(i) {
		while (i > 0) {
			const parent = (i - 1) >> 1;
			if (heap[i].deadline >= heap[parent].deadline) break;
			swap(i, parent);
			i = parent;
		}
	}

	/** @param {number} i */
	function siftDown(i) {
		const n = heap.length;
		for (;;) {
			const left = i * 2 + 1;
			const right = left + 1;
			let smallest = i;
			if (left < n && heap[left].deadline < heap[smallest].deadline) smallest = left;
			if (right < n && heap[right].deadline < heap[smallest].deadline) smallest = right;
			if (smallest === i) break;
			swap(i, smallest);
			i = smallest;
		}
	}

	/** @param {number} index */
	function removeAt(index) {
		const node = heap[index];
		const last = heap.pop();
		if (index < heap.length && last !== undefined) {
			heap[index] = last;
			last.index = index;
			siftUp(index);
			siftDown(last.index);
		}
		node.index = -1;
		return node;
	}

	/** @param {number} [now] the time, when it was just read */
	function arm(now = nativeTimers.now()) {
		if (heap.length === 0) {
			if (timer !== null) {
				nativeTimers.clear(timer);
				timer = null;
				armedFor = Infinity;
			}
			return;
		}
		const earliest = heap[0].deadline;
		if (timer !== null && armedFor <= earliest) return;
		if (timer !== null) nativeTimers.clear(timer);
		armedFor = earliest;
		timer = nativeTimers.set(drain, waitUntil(earliest, now));
		maybeUnref(timer, unref);
	}

	function drain() {
		timer = null;
		armedFor = Infinity;
		if (draining) return;
		draining = true;
		const now = nativeTimers.now();
		const cutoff = nextSeq;
		/** @type {HeapEntry[]} */
		const deferred = [];
		let firstError;
		let hasError = false;
		try {
			while (heap.length > 0 && heap[0].deadline <= now) {
				const top = removeAt(0);
				if (top.seq >= cutoff) {
					deferred.push(top);
					continue;
				}
				byKey.delete(top.key);
				try {
					top.runInAsyncScope(onExpire, undefined, top.key, top.value);
				} catch (err) {
					if (!hasError) {
						firstError = err;
						hasError = true;
					}
				}
			}
		} finally {
			for (let i = 0; i < deferred.length; i++) {
				const node = deferred[i];
				if (byKey.get(node.key) === node) {
					node.index = heap.length;
					heap.push(node);
					siftUp(node.index);
				}
			}
			draining = false;
			arm();
		}
		if (hasError) throw firstError;
	}

	/** @param {K} key */
	function cancel(key) {
		const node = byKey.get(key);
		if (node === undefined) return own !== null && own.cancel(key);
		byKey.delete(key);
		if (node.index >= 0) removeAt(node.index);
		if (heap.length === 0 && timer !== null) {
			nativeTimers.clear(timer);
			timer = null;
			armedFor = Infinity;
		}
		return true;
	}

	return {
		/**
		 * Schedule or update `key` to expire after `delayMs`.
		 * @param {K} key
		 * @param {number} delayMs
		 * @param {V} value
		 */
		schedule(key, delayMs, value) {
			const delay = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
			if (own !== null || !nativeTimers.active()) {
				cancel(key);
				if (!nativeTimers.active()) return (own ??= createOwnTimers(onExpire, unref)).schedule(key, delay, value);
			}
			const now = nativeTimers.now();
			const node = new HeapEntry(key, value, now + delay, nextSeq++);
			const index = byKey.get(key)?.index ?? -1;
			byKey.set(key, node);
			node.index = index >= 0 ? index : heap.length;
			heap[node.index] = node;
			siftUp(node.index);
			siftDown(node.index);
			if (!draining) arm(now);
		},

		/**
		 * Cancel a pending entry. Clears the underlying timer when empty.
		 * @param {K} key
		 * @returns {boolean}
		 */
		cancel,

		/**
		 * @param {K} key
		 * @returns {boolean}
		 */
		has(key) {
			return byKey.has(key) || (own !== null && own.entries.has(key));
		},

		/** Cancel all pending entries and disarm the timer. */
		clear() {
			heap.length = 0;
			byKey.clear();
			own?.clear();
			if (timer !== null) {
				nativeTimers.clear(timer);
				timer = null;
				armedFor = Infinity;
			}
		},

		/** Number of pending entries. */
		get size() {
			return byKey.size + (own?.entries.size ?? 0);
		}
	};
}

/**
 * Coarse hashed timing wheel for varied long-horizon timeouts (e.g. RPC request
 * timeouts) with O(1) schedule and cancel and a single periodic timer when
 * non-empty. Timeouts shorter than `exactThresholdMs`, and all of them on timers
 * that are not native, have a timer of their own and end on the millisecond.
 *
 * @param {{ tickMs?: number, slots?: number, exactThresholdMs?: number, unref?: boolean }} [options]
 */
export function createCoarseTimingWheel(options = {}) {
	const tickMs = options.tickMs ?? 250;
	const slots = options.slots ?? 256;
	const exactThresholdMs = options.exactThresholdMs ?? 500;
	const unref = Boolean(options.unref);

	if (!Number.isInteger(tickMs) || tickMs < 1) {
		throw new RangeError('timing-wheel: tickMs must be a positive integer');
	}
	if (!Number.isInteger(slots) || slots < 2 || (slots & (slots - 1)) !== 0) {
		throw new RangeError('timing-wheel: slots must be a power of two >= 2');
	}

	const mask = slots - 1;
	/** @type {Array<Set<any> | null>} */
	const buckets = new Array(slots).fill(null);
	/** @type {Set<{ exact: true, timer: any, cancelled: boolean }>} */
	const exactHandles = new Set();

	let cursor = 0;
	let wheelCount = 0;
	let lastTickAt = 0;
	let clearEpoch = 0;
	/** @type {any} */
	let timer = null;
	let ticking = false;

	function armWheel() {
		if (timer !== null || wheelCount === 0) return;
		timer = nativeTimers.set(tick, Math.max(1, waitUntil(lastTickAt + tickMs, nativeTimers.now())));
		maybeUnref(timer, unref);
	}

	function tick() {
		timer = null;
		if (ticking || wheelCount === 0) return;
		ticking = true;
		let firstError;
		let hasError = false;
		/** @type {Array<{ exact: false, slot: number, rounds: number, callback: () => void, cancelled: boolean, inWheel: boolean, epoch: number }>} */
		const due = [];

		try {
			const now = nativeTimers.now();
			const elapsed = now - lastTickAt;
			let steps = Math.floor(elapsed / tickMs);
			if (steps <= 0) return;

			// First advance all wheel state (cursor, rounds, lastTickAt) and
			// collect due entries BEFORE running any callback so re-entrant
			// schedule() / cancel() / clear() always observe consistent state.
			if (steps > slots) {
				const fullRevs = Math.floor((steps - 1) / slots);
				if (fullRevs > 0) {
					for (let i = 0; i < slots && wheelCount > 0; i++) {
						const bucket = buckets[i];
						if (bucket === null) continue;
						buckets[i] = null;
						for (const entry of bucket) {
							if (entry.cancelled) continue;
							if (entry.rounds >= fullRevs) {
								entry.rounds -= fullRevs;
								let target = buckets[i];
								if (target === null) {
									target = new Set();
									buckets[i] = target;
								}
								target.add(entry);
							} else {
								entry.inWheel = false;
								wheelCount--;
								due.push(entry);
							}
						}
					}
					lastTickAt += fullRevs * slots * tickMs;
					steps -= fullRevs * slots;
				}
			}

			for (let s = 0; s < steps && wheelCount > 0; s++) {
				cursor = (cursor + 1) & mask;
				lastTickAt += tickMs;
				const bucket = buckets[cursor];
				if (bucket === null) continue;
				buckets[cursor] = null;
				for (const entry of bucket) {
					if (entry.cancelled) continue;
					if (entry.rounds > 0) {
						entry.rounds--;
						let target = buckets[cursor];
						if (target === null) {
							target = new Set();
							buckets[cursor] = target;
						}
						target.add(entry);
					} else {
						entry.inWheel = false;
						wheelCount--;
						due.push(entry);
					}
				}
			}

			// If the wheel drained mid-stall, finish advancing lastTickAt to the
			// latest elapsed tick boundary so callbacks scheduling new work anchor
			// at current time rather than the stale earlier tick.
			if (wheelCount === 0 && lastTickAt + tickMs <= now) {
				const remainingSteps = Math.floor((now - lastTickAt) / tickMs);
				cursor = (cursor + remainingSteps) & mask;
				lastTickAt += remainingSteps * tickMs;
			}

			// Invoke collected callbacks after wheel state settles, skipping
			// any cancelled or invalidated by a re-entrant cancel() or clear().
			for (let i = 0; i < due.length; i++) {
				const entry = due[i];
				if (entry.cancelled || entry.epoch !== clearEpoch) continue;
				entry.cancelled = true;
				try {
					entry.callback();
				} catch (err) {
					if (!hasError) {
						firstError = err;
						hasError = true;
					}
				}
			}
		} finally {
			ticking = false;
			if (wheelCount > 0) armWheel();
		}

		if (hasError) throw firstError;
	}

	return {
		/**
		 * Schedule `callback` to run after `delayMs`.
		 * @param {number} delayMs
		 * @param {() => void} callback
		 * @returns {any} opaque handle to pass to `cancel()`
		 */
		schedule(delayMs, callback) {
			const delay = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
			if (delay < exactThresholdMs || !nativeTimers.active()) {
				/** @type {{ exact: true, timer: any, cancelled: boolean }} */
				const handle = { exact: true, timer: null, cancelled: false };
				exactHandles.add(handle);
				handle.timer = setTimer(() => {
					if (handle.cancelled) return;
					handle.cancelled = true;
					handle.timer = null;
					exactHandles.delete(handle);
					callback();
				}, delay);
				maybeUnref(handle.timer, unref);
				return handle;
			}

			const now = nativeTimers.now();
			if (wheelCount === 0 && timer === null && !ticking) {
				lastTickAt = now;
			}
			const dueAt = now + delay;
			const ticks = Math.max(1, Math.ceil((dueAt - lastTickAt) / tickMs));
			const slot = (cursor + ticks) & mask;
			const rounds = Math.floor((ticks - 1) / slots);
			const handle = { exact: false, slot, rounds, callback, cancelled: false, inWheel: true, epoch: clearEpoch };
			let bucket = buckets[slot];
			if (bucket === null) {
				bucket = new Set();
				buckets[slot] = bucket;
			}
			bucket.add(handle);
			wheelCount++;
			if (!ticking && timer === null) armWheel();
			return handle;
		},

		/**
		 * Cancel a previously scheduled handle in O(1).
		 * @param {any} handle
		 * @returns {boolean}
		 */
		cancel(handle) {
			if (!handle || handle.cancelled) return false;
			handle.cancelled = true;
			if (handle.exact) {
				exactHandles.delete(handle);
				if (handle.timer !== null) {
					clearTimer(handle.timer);
					handle.timer = null;
				}
				return true;
			}
			if (handle.inWheel) {
				handle.inWheel = false;
				const bucket = buckets[handle.slot];
				if (bucket !== null && bucket.delete(handle) && bucket.size === 0) {
					buckets[handle.slot] = null;
				}
				wheelCount--;
				if (wheelCount === 0 && timer !== null) {
					nativeTimers.clear(timer);
					timer = null;
				}
			}
			return true;
		},

		/** Cancel all scheduled callbacks and stop the wheel. */
		clear() {
			clearEpoch++;
			for (const h of exactHandles) {
				h.cancelled = true;
				if (h.timer !== null) {
					clearTimer(h.timer);
					h.timer = null;
				}
			}
			exactHandles.clear();
			for (let i = 0; i < slots; i++) {
				const bucket = buckets[i];
				if (bucket !== null) {
					for (const entry of bucket) {
						entry.cancelled = true;
						entry.inWheel = false;
					}
					buckets[i] = null;
				}
			}
			wheelCount = 0;
			if (timer !== null) {
				nativeTimers.clear(timer);
				timer = null;
			}
		},

		/** Total active scheduled handles (wheel + exact). */
		get size() {
			return wheelCount + exactHandles.size;
		}
	};
}
