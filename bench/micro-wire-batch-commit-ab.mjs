// Microbenchmark: A/B the publishWireBatch stateless reroute loop before and
// after the onCommit report.
//
// The reroute publishes entry by entry. Reporting the committed prefix adds a
// once-per-call option read, a try/finally around the loop, one counter store
// per entry and one undefined test per call. This measures that against the
// previous loop, with an identical copy of the previous loop as the control arm
// so run noise is visible beside the delta. Each entry pays real stampSeq and
// completeEnvelope work, standing in for the per-entry publishWire, so the
// delta reads as a fraction of real work rather than of a bare loop. The
// reporting arm (onCommit set) is measured too, as the cost a relaying wrapper
// pays.
//
// Result, three runs at 9 rounds with realistic options on every arm: the
// shipped loop reads within the identical control arm's own spread at 8 and 64
// entries; at 1 entry it reads 3% over the previous loop in every run (about
// 3 ns of a 100 ns stand-in), the option read and the settle call, against a
// per-entry publishWire that costs far more than the stand-in here.
//
// Usage:
//   node bench/micro-wire-batch-commit-ab.mjs [iterations] [rounds]
// Defaults: 200_000 iterations, 9 rounds.

import { performance } from 'node:perf_hooks';
import { stampSeq, completeEnvelope, readBatchCommitHook, settleBatchCommits } from '../src/runtime/utils/epoch.js';

const ITERATIONS = parseInt(process.argv[2] || '200000', 10);
const ROUNDS = parseInt(process.argv[3] || '9', 10);
const ENV_PREFIX = '{"topic":"room","event":"tick","data":';
const SEQ_OPTIONS = { seq: false };

function median(xs) {
	const s = [...xs].sort((a, b) => a - b);
	const n = s.length;
	return n % 2 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

const seqMap = new Map();
let sink = 0;
function publishWire(data) {
	const seq = stampSeq(SEQ_OPTIONS, seqMap, 'room');
	sink += completeEnvelope(ENV_PREFIX, data, seq, null).length;
	return true;
}

function snapshot(entries) {
	const count = entries.length;
	const datas = new Array(count);
	for (let i = 0; i < count; i++) datas[i] = entries[i].data;
	return datas;
}

// The previous loop.
function before(entries, options) {
	void options;
	const datas = snapshot(entries);
	const count = datas.length;
	let ok = false;
	for (let i = 0; i < count; i++) ok = publishWire(datas[i]) || ok;
	return ok;
}

// Identical copy of the previous loop: the control arm.
function control(entries, options) {
	void options;
	const datas = snapshot(entries);
	const count = datas.length;
	let ok = false;
	for (let i = 0; i < count; i++) ok = publishWire(datas[i]) || ok;
	return ok;
}

// The shipped loop.
function after(entries, options) {
	const onCommit = readBatchCommitHook(options);
	const datas = snapshot(entries);
	const count = datas.length;
	let ok = false;
	let committed = 0;
	let failed = false;
	let failure;
	try {
		for (let i = 0; i < count; i++) {
			ok = publishWire(datas[i]) || ok;
			committed = i + 1;
		}
	} catch (error) {
		failed = true;
		failure = error;
	}
	settleBatchCommits(onCommit, committed, datas, null, failed, failure);
	return ok;
}

function makeEntries(count) {
	return Array.from({ length: count }, (_, i) => ({ data: { x: i, y: i * 2, id: 'e' + i, n: 42 } }));
}

// Callers pass options, so every arm reads them: the no-hook arms measure the
// onCommit miss on a real options object, not on undefined.
const plain = { seq: false, relay: true };
const reported = { seq: false, relay: true, onCommit(entry) { sink += entry.index; } };
const variants = [
	['before', before, plain],
	['control', control, plain],
	['after', after, plain],
	['after+onCommit', after, reported]
];

for (const size of [1, 8, 64]) {
	const entries = makeEntries(size);
	const iterations = Math.max(1000, Math.floor(ITERATIONS / size));
	const times = Object.fromEntries(variants.map(([name]) => [name, []]));
	for (let round = 0; round < ROUNDS; round++) {
		// Rotate the order per round so no arm always runs first.
		for (let k = 0; k < variants.length; k++) {
			const [name, fn, options] = variants[(k + round) % variants.length];
			for (let i = 0; i < 2000; i++) fn(entries, options);
			const start = performance.now();
			for (let i = 0; i < iterations; i++) fn(entries, options);
			times[name].push((performance.now() - start) * 1e6 / iterations);
		}
	}
	const base = median(times.before);
	const line = variants.map(([name]) => {
		const m = median(times[name]);
		return `${name} ${m.toFixed(0)} ns (${(((m - base) / base) * 100).toFixed(1)}%)`;
	}).join(' | ');
	console.log(`entries=${size}: ${line}`);
}
if (sink === -1) console.log(sink);
