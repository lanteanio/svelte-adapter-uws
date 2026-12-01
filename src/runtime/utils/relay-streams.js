import { processMonotonicNow } from '../runtime.js';

// Independent of sequence retention, including disabled or protected seq caps.
export const MAX_RELAY_STREAMS = 4096;

/**
 * Dense outbound ordinals. FIFO admission reads the clock once; an evicted
 * topic opens a distinct generation when it returns. Its birth stays physical.
 * @param {number} [capacity]
 * @param {() => number} [nowFn]
 */
export function createRelayOrdinalStreams(capacity = MAX_RELAY_STREAMS, nowFn = processMonotonicNow) {
	if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Relay stream capacity must be a positive safe integer');
	const streams = new Map();
	let generation = 0;
	function open(topic) {
		if (streams.size >= capacity) streams.delete(streams.keys().next().value);
		const now = nowFn();
		// Identity is independent of physical time, including a frozen clock.
		if (generation === Number.MAX_SAFE_INTEGER) throw new RangeError('Relay stream generation exhausted');
		const stream = { ord: 0, birth: now, generation: ++generation };
		streams.set(topic, stream);
		return stream;
	}
	return {
		next(topic) {
			const stream = streams.get(topic) ?? open(topic);
			stream.ord++;
			return stream;
		},
		size() { return streams.size; }
	};
}
