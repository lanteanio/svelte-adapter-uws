import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createOsPressureSampler } from '../../src/runtime/utils/os-pressure.js';
import { resolveCgroupScope } from '../../src/runtime/utils/cgroup.js';

const watchdog = setTimeout(() => { console.error('Cgroup service probe timed out'); process.exit(1); }, 15000);
const reads = [];
const readFile = path => { reads.push(path); return readFileSync(path, 'utf8'); };
const scope = resolveCgroupScope(readFile('/proc/self/cgroup'), readFile('/proc/self/mountinfo'), 'cpu');
assert.ok(scope?.unified, 'the proof requires a cgroup v2 service');
const quota = readFile(scope.directory + '/cpu.max').trim().split(/\s+/).map(Number);
assert.ok(quota[0] > 0 && quota[0] / quota[1] <= 0.25, 'run with a CPU quota of at most one quarter core');
const sampler = createOsPressureSampler({ readFile });
assert.deepEqual(sampler.sample(1000).cpuThrottle, { throttledRatio: 0, nrThrottledDelta: 0 });
const discoveryCosts = [];
for (let i = 0; i < 200; i++) {
	const start = performance.now();
	readFile('/proc/self/cgroup');
	readFile('/proc/self/mountinfo');
	discoveryCosts.push(performance.now() - start);
}
reads.length = 0;
let worker;
const samples = [];
try {
	worker = new Worker("const { parentPort } = require('node:worker_threads'); parentPort.postMessage('ready'); for (;;) Math.sqrt(Math.random());", { eval: true });
	await once(worker, 'message', { signal: AbortSignal.timeout(5000) });
	let previous = performance.now();
	for (let i = 0; i < 5; i++) {
		await new Promise(resolve => setTimeout(resolve, 300));
		const now = performance.now();
		samples.push(sampler.sample(now - previous));
		previous = now;
	}
	assert.ok(samples.some(sample => sample.cpuThrottle?.throttledRatio > 0.2 && sample.cpuThrottle.nrThrottledDelta > 0),
		'the running service must observe its actual kernel quota throttling');
	assert.ok(samples.every(sample => sample.psi !== null), 'the service PSI files must be readable');
	assert.ok(reads.includes(scope.directory + '/cpu.pressure'));
	assert.ok(!reads.some(path => path.startsWith('/proc/pressure/')), 'host PSI must not substitute for service pressure');
	assert.ok(!reads.includes('/proc/self/cgroup'), 'ordinary samples must retain the discovery cadence');
	discoveryCosts.sort((a, b) => a - b);
	console.log(JSON.stringify({
		node: process.version, scope: scope.directory, quota, samples,
		discoveryReadMs: { count: discoveryCosts.length, median: discoveryCosts[100], p99: discoveryCosts[198], max: discoveryCosts[199] }
	}));
} finally {
	await worker?.terminate();
	clearTimeout(watchdog);
}
