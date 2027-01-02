// node --expose-gc bench/micro-request-signals-ab.mjs
// The requests in flight, in a Set and in the shipped list: what one request
// costs to enter and leave, and how many bytes of each finished request
// outlive a collection of the young generation. The Set runs a second time as
// the control. Each request holds 1 kB, as a request with its headers does.
//
// The bytes are the result: they count what collections have to copy, and they
// repeat. A full collection comes first, as in a server that runs for a while.
import { GCProfiler } from 'node:v8';
import { RequestAbort, RequestSignals } from '../src/runtime/utils/request-signal.js';

if (!globalThis.gc) throw new Error('Run with --expose-gc');
const REQUESTS = 400_000;

/** @param {{ add(signal: RequestAbort): unknown, delete(signal: RequestAbort): unknown }} signals @param {number} inFlight */
function run(signals, inFlight) {
	const open = /** @type {any[]} */ (Array(inFlight).fill(null));
	const turnOver = (/** @type {number} */ count) => {
		for (let i = 0; i < count; i++) {
			const signal = new RequestAbort(), at = i % inFlight;
			signal.reason = Array(120).fill(i);
			signals.add(signal);
			if (open[at] !== null) signals.delete(open[at]);
			open[at] = signal;
		}
	};
	turnOver(20_000);
	for (let i = 0; i < 3; i++) globalThis.gc?.();
	const profiler = new GCProfiler();
	profiler.start();
	const begun = process.hrtime.bigint();
	turnOver(REQUESTS);
	const ns = Number(process.hrtime.bigint() - begun) / REQUESTS;
	let survived = 0, longest = 0;
	for (const { gcType, beforeGC, afterGC, cost } of profiler.stop().statistics) {
		if (gcType !== 'Scavenge') continue;
		const used = (/** @type {any} */ heap, /** @type {string} */ space) => heap.heapSpaceStatistics.find((/** @type {any} */ one) => one.spaceName === space).spaceUsedSize;
		survived += used(afterGC, 'new_space') + Math.max(0, used(afterGC, 'old_space') - used(beforeGC, 'old_space'));
		longest = Math.max(longest, cost / 1000);
	}
	return { ns, survived: survived / REQUESTS, longest };
}

for (const inFlight of [1, 20, 200]) for (const [name, make] of /** @type {[string, () => any][]} */ ([['Set', () => new Set()], ['list', () => new RequestSignals()], ['Set again', () => new Set()]])) {
	const { ns, survived, longest } = run(make(), inFlight);
	console.log(`${String(inFlight).padStart(3)} in flight  ${name.padEnd(9)} ${survived.toFixed(0).padStart(6)} bytes survive each  longest pause ${longest.toFixed(2).padStart(6)} ms  ${ns.toFixed(0).padStart(5)} ns each`);
}
