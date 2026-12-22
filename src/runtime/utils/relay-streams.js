import { processMonotonicNow } from '../runtime.js';
import { detachName } from './topic.js';

// Independent of sequence retention, including disabled or protected seq caps.
export const MAX_RELAY_STREAMS = 4096;

/**
 * Dense outbound ordinals. Admission reads the clock once; an evicted
 * topic opens a distinct generation when it returns. Its birth stays physical.
 * @param {number} [capacity]
 * @param {() => number} [nowFn]
 */
export function createRelayOrdinalStreams(capacity = MAX_RELAY_STREAMS, nowFn = processMonotonicNow) {
	if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Relay stream capacity must be a positive safe integer');
	/** @type {Map<string, { ord: number, birth: number, generation: number, scannedOrd: number }>} */
	const streams = new Map();
	let generation = 0;

	// Give each used entry one more pass before eviction. Each entry is
	// moved at most once per admission, including when all entries are active.
	function evict(order) {
		for (const [topic, stream] of order) {
			order.delete(topic);
			if (stream.ord === stream.scannedOrd) return;
			stream.scannedOrd = stream.ord;
			order.set(topic, stream);
		}
	}

	function open(topic) {
		const now = nowFn();
		// Identity is independent of physical time, including a frozen clock.
		if (generation === Number.MAX_SAFE_INTEGER) throw new RangeError('Relay stream generation exhausted');
		if (streams.size >= capacity) evict(streams);
		const stream = { ord: 0, birth: now, generation: ++generation, scannedOrd: 1 };
		detachName(topic);
		streams.set(topic, stream);
		return stream;
	}
	return {
		next(topic) {
			const stream = streams.get(topic) ?? open(topic);
			stream.ord++;
			return stream;
		},
		/**
		 * Project outbound stream metadata for a whole batch without mutating
		 * the live map or generation counter until `commit()` is called.
		 * Keeps ordinals strictly contiguous when a batched frame is refused
		 * after serialization or rejected by the ring writer.
		 *
		 * @param {string[]} topics
		 */
		beginBatch(topics) {
			/** @type {Array<{ ord: number, birth: number, generation: number }>} */
			const entries = new Array(topics.length);
			/** @type {Map<string, { ord: number, birth: number, generation: number, scannedOrd: number }>} */
			const pending = new Map();
			/** @type {ReturnType<typeof streams.keys> | null} */
			let liveOrder = null;
			/** @type {string[] | null} */
			let movedToTail = null;
			/** @type {Set<string> | null} */
			let movedOrEvicted = null;
			let tailHead = 0;
			let liveSize = streams.size;
			let simGen = generation;

			for (let i = 0; i < topics.length; i++) {
				const topic = topics[i];
				let stream = pending.get(topic);
				if (stream !== undefined) {
					stream.ord++;
				} else {
					const existing = movedOrEvicted?.has(topic) ? undefined : streams.get(topic);
					if (existing !== undefined) {
						stream = { ord: existing.ord + 1, birth: existing.birth, generation: existing.generation, scannedOrd: existing.scannedOrd };
					} else {
						if (liveSize >= capacity) {
							if (liveOrder === null) {
								// Advance a live-order cursor without changing the map.
								// Keep changes to its order in the staged tail.
								liveOrder = streams.keys();
								movedToTail = [];
								movedOrEvicted = new Set();
								for (const key of pending.keys()) if (!streams.has(key)) movedToTail.push(key);
							}
							for (;;) {
								const old = liveOrder.next();
								const key = old.done ? movedToTail[tailHead++] : old.value;
								const entry = pending.get(key) ?? streams.get(key);
								movedOrEvicted.add(key);
								if (entry.ord === entry.scannedOrd) {
									pending.delete(key);
									liveSize--;
									break;
								}
								pending.set(key, { ...entry, scannedOrd: entry.ord });
								movedToTail.push(key);
							}
						}
						if (simGen === Number.MAX_SAFE_INTEGER) throw new RangeError('Relay stream generation exhausted');
						stream = { ord: 1, birth: nowFn(), generation: ++simGen, scannedOrd: 1 };
						detachName(topic);
						movedToTail?.push(topic);
						liveSize++;
					}
					pending.set(topic, stream);
				}
				entries[i] = { ord: stream.ord, birth: stream.birth, generation: stream.generation };
			}

			return {
				entries,
				commit() {
					if (movedOrEvicted !== null) for (const key of movedOrEvicted) streams.delete(key);
					for (const [topic, entry] of pending) {
						const cur = streams.get(topic);
						if (cur !== undefined) {
							cur.ord = entry.ord;
						} else if (movedToTail === null) streams.set(topic, entry);
					}
					if (movedToTail !== null) {
						for (let i = tailHead; i < movedToTail.length; i++) {
							const key = movedToTail[i];
							streams.set(key, pending.get(key));
						}
					}
					generation = simGen;
				}
			};
		},
		size() { return streams.size; }
	};
}
