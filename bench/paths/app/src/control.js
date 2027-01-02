import v8 from 'node:v8';

/** @type {any} */
let profiler = null;
let before = 0;
const used = () => process.memoryUsage().heapUsed;

/**
 * Bytes of JavaScript objects made since the last call: what the heap grew by
 * between two collections, added up. Only V8 tells when it collects.
 */
export function allocated() {
	if (typeof globalThis.Bun !== 'undefined') return null;
	let bytes = 0;
	if (profiler !== null) {
		let last = before;
		for (const { beforeGC, afterGC } of profiler.stop().statistics) {
			bytes += beforeGC.heapStatistics.usedHeapSize - last;
			last = afterGC.heapStatistics.usedHeapSize;
		}
		bytes += used() - last;
	}
	profiler = new v8.GCProfiler();
	profiler.start();
	before = used();
	return bytes;
}

/** Collects garbage where the runtime allows it, then reads the memory of this process. */
export function memory() {
	if (typeof globalThis.Bun !== 'undefined') globalThis.Bun.gc(true);
	else if (typeof globalThis.gc === 'function') { globalThis.gc(); globalThis.gc(); }
	const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
	return { rss, heapUsed, external, arrayBuffers };
}

/** The clock that all processes of one machine share, in microseconds. */
export function micros() {
	const [seconds, nanos] = process.hrtime();
	return seconds * 1e6 + nanos / 1e3;
}
