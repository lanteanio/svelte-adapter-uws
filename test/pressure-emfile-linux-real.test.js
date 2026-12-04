// Real Linux low-FD regression test: proves the built 1 Hz pressure sampler
// and process resource probes stay alive across multiple ticks when the kernel
// actually rejects process.memoryUsage() (/proc/self/statm via libuv's
// uv_resident_set_memory) with EMFILE, preserve a non-zero safe memoryMB, and
// recover live sampling once descriptors are released.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS } from './helpers/real-runtime.js';

const describeLinux = process.platform === 'linux' && hasUWS ? describe : describe.skip;
const builtRoot = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), 'build');
const RESULT_MARKER = '__EMFILE_RESULT__:';

const CHILD_SCRIPT = `
import { openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const builtRoot = process.env.BUILT_ROOT;
const load = (rel) => import(pathToFileURL(path.join(builtRoot, rel)).href);

const { counters, pressureSnapshot } = await load('handler/state.js');
const { startPressureSampling, stopPressureSampling } = await load('handler/pressure-metrics.js');
const { setOperationalEventSink } = await load('diagnostic.js');
const { processResourceProbes } = await load('leak-probes.js');

// Pure pass-through observer around the real native process.memoryUsage:
// always calls the native implementation and rethrows real kernel errors so
// assertions prove actual EMFILE throws during exhaustion and actual native
// successes after recovery rather than faked outcomes.
const nativeMemoryUsage = process.memoryUsage.bind(process);
let memTracePhase = 'init';
const memStats = {
	emfileSamplerThrows: 0,
	emfileSamplerSuccesses: 0,
	recoveredSamplerThrows: 0,
	recoveredSamplerSuccesses: 0,
	emfileProbeThrows: 0,
	recoveredProbeThrows: 0,
	recoveredProbeSuccesses: 0
};
const observedMemoryUsage = () => {
	try {
		const value = nativeMemoryUsage();
		if (memTracePhase === 'emfile-sampler') memStats.emfileSamplerSuccesses++;
		else if (memTracePhase === 'recovered-sampler') memStats.recoveredSamplerSuccesses++;
		else if (memTracePhase === 'recovered-probes') memStats.recoveredProbeSuccesses++;
		return value;
	} catch (err) {
		if (err?.code === 'EMFILE') {
			if (memTracePhase === 'emfile-sampler') memStats.emfileSamplerThrows++;
			else if (memTracePhase === 'recovered-sampler') memStats.recoveredSamplerThrows++;
			else if (memTracePhase === 'emfile-probes') memStats.emfileProbeThrows++;
			else if (memTracePhase === 'recovered-probes') memStats.recoveredProbeThrows++;
		}
		throw err;
	}
};
observedMemoryUsage.rss = process.memoryUsage.rss.bind(process.memoryUsage);
process.memoryUsage = observedMemoryUsage;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitUntil = async (predicate, timeoutMs, label) => {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('timed out waiting for ' + label);
		await sleep(50);
	}
};

const events = [];
setOperationalEventSink((record) => { events.push(record); });

let totalTicks = 0;
let phase = 'baseline';
let emfileTicks = 0;
let recoveredTicks = 0;
let minEmfileMemoryMB = Infinity;
let minEmfileResidentBytes = Infinity;

counters.metricsSampleHook = () => {
	totalTicks++;
	if (phase === 'emfile') {
		emfileTicks++;
		if (pressureSnapshot.memoryMB < minEmfileMemoryMB) minEmfileMemoryMB = pressureSnapshot.memoryMB;
		if (counters.lastResidentBytes < minEmfileResidentBytes) minEmfileResidentBytes = counters.lastResidentBytes;
	} else if (phase === 'recovered') {
		recoveredTicks++;
	}
};

const probes = processResourceProbes();
const readProbes = () => Object.fromEntries(probes.map((probe) => [probe.name, probe.read()]));
const baselineProbes = readProbes();

memTracePhase = 'baseline';
startPressureSampling({ sampleIntervalMs: 1000 });
await waitUntil(() => totalTicks >= 1 && pressureSnapshot.sampledAt !== null, 5000, 'baseline tick');
const baselineMemoryMB = pressureSnapshot.memoryMB;
const baselineResidentBytes = counters.lastResidentBytes;

const fds = [];
let openErrorCode = null;
let memErrCode = null;
try {
	memTracePhase = 'exhaust';
	for (let attempt = 0; attempt < 5 && memErrCode !== 'EMFILE'; attempt++) {
		try {
			for (let i = 0; i < 4096; i++) fds.push(openSync('/dev/null', 'r'));
		} catch (err) {
			openErrorCode = err?.code ?? openErrorCode;
		}
		try {
			nativeMemoryUsage();
		} catch (err) {
			memErrCode = err?.code ?? null;
		}
	}

	phase = 'emfile';
	memTracePhase = 'emfile-sampler';
	await waitUntil(() => emfileTicks >= 2, 8000, 'two EMFILE 1 Hz ticks');

	memTracePhase = 'emfile-probes';
	const emfileProbes = readProbes();
	memTracePhase = 'cleanup';
	const emfileWarnings = events.filter((e) => e.event === 'pressure.sample-failed');

	while (fds.length > 0) closeSync(fds.pop());

	const recoveredDirectRss = nativeMemoryUsage().rss;
	phase = 'recovered';
	memTracePhase = 'recovered-sampler';
	await waitUntil(() => recoveredTicks >= 1, 5000, 'recovered 1 Hz tick');

	stopPressureSampling();
	counters.metricsSampleHook = null;

	memTracePhase = 'recovered-probes';
	const recoveredProbes = readProbes();
	memTracePhase = 'done';

	const recoveredWarnings = events.filter((e) => e.event === 'pressure.sample-failed');
	const result = {
		openErrorCode,
		memErrCode,
		baselineMemoryMB,
		baselineResidentBytes,
		emfileTicks,
		minEmfileMemoryMB,
		minEmfileResidentBytes,
		emfileWarnings: emfileWarnings.map((event) => ({
			phase: event.attributes?.phase,
			code: event.attributes?.error?.code
		})),
		baselineProbeRss: baselineProbes.rss,
		emfileProbeRss: emfileProbes.rss,
		emfileProbeHeapUsed: emfileProbes.heapUsed,
		recoveredProbeRss: recoveredProbes.rss,
		recoveredProbeHeapUsed: recoveredProbes.heapUsed,
		recoveredDirectRss,
		recoveredTicks,
		recoveredMemoryMB: pressureSnapshot.memoryMB,
		recoveredResidentBytes: counters.lastResidentBytes,
		recoveredWarnCount: recoveredWarnings.length,
		memStats
	};
	setOperationalEventSink(null);
	process.stdout.write('${RESULT_MARKER}' + JSON.stringify(result) + '\\n');
} finally {
	while (fds.length > 0) {
		try { closeSync(fds.pop()); } catch { /* already closed */ }
	}
	stopPressureSampling();
	counters.metricsSampleHook = null;
	setOperationalEventSink(null);
}
`;

describeLinux('real Linux low-FD EMFILE survival', () => {
	beforeAll(() => {
		expect(buildFixtureOnce('default'), 'fixture build must succeed').toBe(true);
	}, 400_000);

	it('survives real kernel EMFILE on process.memoryUsage() across 1 Hz sampler ticks and recovers', () => {
		const child = spawnSync(
			'sh',
			[
				'-c',
				'cur=$(ulimit -n); if [ "$cur" = "unlimited" ] || [ "$cur" -gt 128 ]; then ulimit -n 128; fi; exec "$1" --input-type=module -e "$2"',
				'_',
				process.execPath,
				CHILD_SCRIPT
			],
			{
				env: { ...process.env, BUILT_ROOT: builtRoot },
				encoding: 'utf8',
				timeout: 30_000
			}
		);

		expect(child.error, 'failed to launch sh/node child').toBeUndefined();
		expect(
			child.status,
			`child crashed under EMFILE (status=${child.status}, signal=${child.signal})\nstdout:\n${child.stdout}\nstderr:\n${child.stderr}`
		).toBe(0);

		const line = String(child.stdout)
			.split(/\r?\n/)
			.find((entry) => entry.startsWith(RESULT_MARKER));
		expect(line, `missing result line in stdout:\n${child.stdout}\nstderr:\n${child.stderr}`).toBeTruthy();

		const result = JSON.parse(line.slice(RESULT_MARKER.length));
		expect(result.openErrorCode, 'filler opens must hit real kernel EMFILE').toBe('EMFILE');
		expect(result.memErrCode, 'process.memoryUsage() must hit real kernel EMFILE').toBe('EMFILE');
		expect(result.baselineMemoryMB).toBeGreaterThan(0);
		expect(result.emfileTicks).toBeGreaterThanOrEqual(2);
		expect(result.memStats.emfileSamplerThrows, 'sampler must hit real kernel EMFILE on >= 2 ticks')
			.toBeGreaterThanOrEqual(2);
		expect(result.memStats.emfileSamplerSuccesses, 'no sampler read should succeed while FDs are exhausted').toBe(0);
		expect(result.minEmfileMemoryMB, 'memoryMB must not drop below last known good value under EMFILE')
			.toBeGreaterThanOrEqual(result.baselineMemoryMB);
		expect(result.minEmfileResidentBytes).toBeGreaterThanOrEqual(result.baselineResidentBytes);
		const warnings = result.emfileWarnings;
		expect(warnings.filter((warning) => warning.phase === 'memory')).toEqual([{ phase: 'memory', code: 'EMFILE' }]);
		// Kernel pressure sources are optional. If available, they have their own
		// one-warning window and can fail independently of the memory sampler.
		const osWarnings = warnings.filter((warning) => warning.phase === 'os');
		expect(osWarnings.length, 'OS sampling warns at most once across repeated ticks').toBeLessThanOrEqual(1);
		expect(warnings.length).toBe(1 + osWarnings.length);
		expect(result.memStats.emfileProbeThrows, 'processResourceProbes must hit real kernel EMFILE')
			.toBeGreaterThanOrEqual(4);
		expect(result.emfileProbeRss).toBeGreaterThanOrEqual(result.baselineProbeRss);
		expect(result.emfileProbeHeapUsed).toBeGreaterThan(0);
		expect(result.recoveredDirectRss).toBeGreaterThan(0);
		expect(result.recoveredTicks).toBeGreaterThanOrEqual(1);
		expect(result.memStats.recoveredSamplerSuccesses, 'sampler must resume real process.memoryUsage() reads after recovery')
			.toBeGreaterThanOrEqual(1);
		expect(result.memStats.recoveredSamplerThrows, 'no EMFILE throws should occur after descriptors are released').toBe(0);
		expect(result.recoveredMemoryMB).toBeGreaterThan(0);
		expect(result.recoveredResidentBytes).toBeGreaterThan(0);
		expect(result.recoveredWarnCount, 'no extra warning should emit after recovery').toBe(warnings.length);
		expect(result.memStats.recoveredProbeSuccesses, 'processResourceProbes must resume real process.memoryUsage() reads')
			.toBeGreaterThanOrEqual(4);
		expect(result.memStats.recoveredProbeThrows).toBe(0);
		expect(result.recoveredProbeRss).toBeGreaterThan(0);
		expect(result.recoveredProbeHeapUsed).toBeGreaterThan(0);
	}, 45_000);
});
