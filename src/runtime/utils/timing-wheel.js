/**
 * Shared O(1)-timer scheduling structures for fixed-delay queues, variable
 * short-deadline queues, and coarse hashed timing wheels.
 *
 * All timing runs through `src/runtime/runtime.js` (`setTimer`, `clearTimer`,
 * `monotonicNow`) so deterministic virtual-clock simulations and tests observe
 * exact behavior, and idle structures keep zero active timers.
 *
 * @module svelte-adapter-uws/src/runtime/utils/timing-wheel
 */

import { setTimer, clearTimer, monotonicNow } from '../runtime.js';

/**
 * Unref a timer handle when requested and supported by the runtime.
 * @param {any} timer
 * @param {boolean} unref
 */
function maybeUnref(timer, unref) {
	if (unref && timer && typeof timer.unref === 'function') timer.unref();
}

/**
 * Fixed-delay FIFO expiration queue backed by a single underlying timer.
 *
 * Because every entry uses the same `delayMs`, insertion order in a `Map` is
 * strictly monotonic by deadline: `schedule`, refresh (re-schedule an existing
 * key), and `cancel` are all O(1) with zero syscalls on refresh when a timer is
 * already armed.
 *
 * @template K
 * @template V
 * @param {number} delayMs - Non-negative finite delay in milliseconds
 * @param {(key: K, value: V) => void} onExpire - Invoked when an entry expires
 * @param {{ unref?: boolean }} [options]
 */
export function createFixedDelayQueue(delayMs, onExpire, options = {}) {
	const delay = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
	const unref = Boolean(options && options.unref);
	/** @type {Map<K, { deadline: number, value: V, seq: number }>} */
	const entries = new Map();
	/** @type {any} */
	let timer = null;
	let draining = false;
	let nextSeq = 0;

	function arm() {
		if (timer !== null || entries.size === 0) return;
		const head = entries.values().next().value;
		const wait = Math.max(0, Math.ceil(head.deadline - monotonicNow()));
		timer = setTimer(drain, wait);
		maybeUnref(timer, unref);
	}

	function drain() {
		timer = null;
		if (draining) return;
		draining = true;
		const now = monotonicNow();
		const cutoff = nextSeq;
		let firstError;
		let hasError = false;
		try {
			while (entries.size > 0) {
				const first = entries.entries().next().value;
				const key = first[0];
				const item = first[1];
				if (item.seq >= cutoff || item.deadline > now) break;
				entries.delete(key);
				try {
					onExpire(key, item.value);
				} catch (err) {
					if (!hasError) {
						firstError = err;
						hasError = true;
					}
				}
			}
		} finally {
			draining = false;
			arm();
		}
		if (hasError) throw firstError;
	}

	return {
		/**
		 * Schedule or refresh `key` to expire after `delayMs`.
		 * @param {K} key
		 * @param {V} value
		 */
		schedule(key, value) {
			if (entries.has(key)) entries.delete(key);
			entries.set(key, { deadline: monotonicNow() + delay, value, seq: nextSeq++ });
			if (!draining && timer === null) arm();
		},

		/**
		 * Cancel a pending entry in O(1). Clears the underlying timer when empty.
		 * @param {K} key
		 * @returns {boolean}
		 */
		cancel(key) {
			const removed = entries.delete(key);
			if (removed && entries.size === 0 && timer !== null) {
				clearTimer(timer);
				timer = null;
			}
			return removed;
		},

		/**
		 * @param {K} key
		 * @returns {boolean}
		 */
		has(key) {
			return entries.has(key);
		},

		/** Cancel all pending entries and disarm the timer. */
		clear() {
			entries.clear();
			if (timer !== null) {
				clearTimer(timer);
				timer = null;
			}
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
	/** @type {Array<{ key: K, deadline: number, value: V, seq: number, index: number }>} */
	const heap = [];
	/** @type {Map<K, { key: K, deadline: number, value: V, seq: number, index: number }>} */
	const byKey = new Map();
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

	function arm() {
		if (heap.length === 0) {
			if (timer !== null) {
				clearTimer(timer);
				timer = null;
				armedFor = Infinity;
			}
			return;
		}
		const earliest = heap[0].deadline;
		if (timer !== null && armedFor <= earliest) return;
		if (timer !== null) clearTimer(timer);
		armedFor = earliest;
		const wait = Math.max(0, Math.ceil(earliest - monotonicNow()));
		timer = setTimer(drain, wait);
		maybeUnref(timer, unref);
	}

	function drain() {
		timer = null;
		armedFor = Infinity;
		if (draining) return;
		draining = true;
		const now = monotonicNow();
		const cutoff = nextSeq;
		/** @type {Array<{ key: K, deadline: number, value: V, seq: number, index: number }>} */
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
					onExpire(top.key, top.value);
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

	return {
		/**
		 * Schedule or update `key` to expire at `monotonicNow() + delayMs`.
		 * @param {K} key
		 * @param {number} delayMs
		 * @param {V} value
		 */
		schedule(key, delayMs, value) {
			const delay = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
			const deadline = monotonicNow() + delay;
			const existing = byKey.get(key);
			if (existing !== undefined) {
				existing.deadline = deadline;
				existing.value = value;
				existing.seq = nextSeq++;
				if (existing.index >= 0) {
					siftUp(existing.index);
					siftDown(existing.index);
				}
			} else {
				const node = { key, deadline, value, seq: nextSeq++, index: heap.length };
				byKey.set(key, node);
				heap.push(node);
				siftUp(node.index);
			}
			if (!draining) arm();
		},

		/**
		 * Cancel a pending entry. Clears the underlying timer when empty.
		 * @param {K} key
		 * @returns {boolean}
		 */
		cancel(key) {
			const node = byKey.get(key);
			if (node === undefined) return false;
			byKey.delete(key);
			if (node.index >= 0) removeAt(node.index);
			if (heap.length === 0 && timer !== null) {
				clearTimer(timer);
				timer = null;
				armedFor = Infinity;
			}
			return true;
		},

		/**
		 * @param {K} key
		 * @returns {boolean}
		 */
		has(key) {
			return byKey.has(key);
		},

		/** Cancel all pending entries and disarm the timer. */
		clear() {
			heap.length = 0;
			byKey.clear();
			if (timer !== null) {
				clearTimer(timer);
				timer = null;
				armedFor = Infinity;
			}
		},

		/** Number of pending entries. */
		get size() {
			return byKey.size;
		}
	};
}

/**
 * Coarse hashed timing wheel for varied long-horizon timeouts (e.g. RPC request
 * timeouts) with O(1) schedule and cancel and a single periodic timer when
 * non-empty. Timeouts shorter than `exactThresholdMs` fall back to exact
 * `setTimer` so short unit-test deadlines retain exact millisecond precision.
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
		const wait = Math.max(1, Math.ceil(lastTickAt + tickMs - monotonicNow()));
		timer = setTimer(tick, wait);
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
			const now = monotonicNow();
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
			if (delay < exactThresholdMs) {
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

			const now = monotonicNow();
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
					clearTimer(timer);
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
				clearTimer(timer);
				timer = null;
			}
		},

		/** Total active scheduled handles (wheel + exact). */
		get size() {
			return wheelCount + exactHandles.size;
		}
	};
}
