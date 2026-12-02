import v8 from 'node:v8';
import { afterEach, describe, expect, it, vi } from 'vitest';

const wallFixture = vi.hoisted(() => ({ limit: 'max', failWith: null }));

vi.mock('../src/runtime/handler/config.js', () => ({ closeHookRegistered: false }));
vi.mock('../src/runtime/utils/memory-wall.js', async (original) => {
	const actual = await original();
	return {
		...actual,
		createMemoryWallReader: () => actual.createMemoryWallReader({
			readFile(path) {
				if (wallFixture.failWith !== null) throw wallFixture.failWith;
				if (path === '/proc/self/cgroup') return '0::/';
				if (path === '/sys/fs/cgroup/memory.max') return wallFixture.limit;
				throw Object.assign(new Error('absent'), { code: 'ENOENT' });
			}
		})
	};
});

import { startPressureSampling, stopPressureSampling } from '../src/runtime/handler/pressure-metrics.js';
import { counters, pressureSnapshot } from '../src/runtime/handler/state.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { ADAPTER_ERROR_IDS, ADAPTER_ERROR_REGISTRY } from '../src/runtime/error-registry.js';
import { processResourceProbes, createResourceGrowthAuditor } from '../src/runtime/leak-probes.js';
import { setRuntimeEnv } from '../src/runtime/runtime.js';
import { installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

const MIB = 1024 * 1024;

function emfileError() {
	return Object.assign(new Error('EMFILE: too many open files, uv_resident_set_memory'), { code: 'EMFILE' });
}

afterEach(() => {
	wallFixture.limit = 'max';
	wallFixture.failWith = null;
	stopPressureSampling();
	counters.metricsSampleHook = null;
	setOperationalEventSink(null);
	releaseRuntimeClock();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('pressure sampler EMFILE containment', () => {
	it('preserves safe memoryMB on EMFILE, tracks external-memory growth into cgroup MEMORY pressure, rate-limits diagnostics, and recovers cleanly', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		wallFixture.limit = String(200 * MIB);
		let mode = 'baseline';
		vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
			if (mode === 'emfile') throw emfileError();
			if (mode === 'recovered') {
				return { rss: 96 * MIB, heapUsed: 24 * MIB, heapTotal: 32 * MIB, external: MIB, arrayBuffers: 0 };
			}
			return { rss: 120 * MIB, heapUsed: 30 * MIB, heapTotal: 40 * MIB, external: 2 * MIB, arrayBuffers: 0 };
		});

		let heapStats = {
			heap_size_limit: 512 * MIB,
			used_heap_size: 40 * MIB,
			total_heap_size: 64 * MIB,
			external_memory: 2 * MIB
		};
		vi.spyOn(v8, 'getHeapStatistics').mockImplementation(() => heapStats);

		startPressureSampling({ sampleIntervalMs: 1000, memoryHeapUsedRatio: 0.8 }, { psi: false, cpuThrottle: false });

		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(120);
		expect(pressureSnapshot.stale).toBe(false);
		expect(counters.lastResidentBytes).toBe(120 * MIB);
		expect(pressureSnapshot.reason).toBe('NONE');
		expect(events).toHaveLength(0);
		const firstSampleAt = pressureSnapshot.sampledAt;

		// Trigger EMFILE on process.memoryUsage() and cgroup reads (as Linux /proc/self/statm does).
		mode = 'emfile';
		wallFixture.failWith = emfileError();
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(pressureSnapshot.memoryMB).toBe(120);
		expect(pressureSnapshot.stale).toBe(true);
		expect(counters.lastResidentBytes).toBe(120 * MIB);
		expect(counters.lastHeapUsedRatio).toBeCloseTo(0.6, 5);
		expect(pressureSnapshot.reason).toBe('NONE');
		expect(pressureSnapshot.sampledAt).toBeGreaterThan(firstSampleAt);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			source: 'svelte-adapter-uws',
			component: 'runtime.pressure',
			event: 'pressure.sample-failed',
			severity: 'warn',
			attributes: { phase: 'memory', error: { code: 'EMFILE' } }
		});

		// Repeated EMFILE ticks inside the 60s throttle window stay quiet and keep safe memoryMB.
		expect(() => vi.advanceTimersByTime(5000)).not.toThrow();
		expect(pressureSnapshot.memoryMB).toBe(120);
		expect(events).toHaveLength(1);

		// External-memory growth during a socket/buffer storm under EMFILE raises memoryMB
		// above lastGoodMemory.rss (64 MiB committed heap + 110 MiB external = 174 MiB) and
		// trips cgroup MEMORY pressure (174 / 200 = 0.87 >= 0.80) even while used_heap_size stays low.
		heapStats = { ...heapStats, used_heap_size: 40 * MIB, total_heap_size: 64 * MIB, external_memory: 110 * MIB };
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(pressureSnapshot.memoryMB).toBe(174);
		expect(counters.lastResidentBytes).toBe(174 * MIB);
		expect(counters.lastHeapUsedRatio).toBeCloseTo(174 / 200, 5);
		expect(pressureSnapshot.reason).toBe('MEMORY');
		expect(events).toHaveLength(1);

		// After the 60s throttle window elapses, one more diagnostic is emitted.
		expect(() => vi.advanceTimersByTime(54_000)).not.toThrow();
		expect(events).toHaveLength(2);

		// Once descriptors recover, live process.memoryUsage() readings resume cleanly.
		mode = 'recovered';
		wallFixture.failWith = null;
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(pressureSnapshot.memoryMB).toBe(96);
		expect(pressureSnapshot.stale).toBe(false);
		expect(counters.lastResidentBytes).toBe(96 * MIB);
		expect(pressureSnapshot.reason).toBe('NONE');
		expect(events).toHaveLength(2);
	});

	it('preserves lastGoodMemory when process.memoryUsage() returns zero or non-finite rss', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();

		let reading = { rss: 120 * MIB, heapUsed: 30 * MIB, heapTotal: 40 * MIB, external: 2 * MIB, arrayBuffers: 0 };
		vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
			if (reading === null) throw emfileError();
			return reading;
		});
		vi.spyOn(v8, 'getHeapStatistics').mockReturnValue({
			heap_size_limit: 512 * MIB,
			used_heap_size: 30 * MIB,
			total_heap_size: 48 * MIB,
			external_memory: 2 * MIB
		});

		startPressureSampling({ sampleIntervalMs: 1000 }, { psi: false, cpuThrottle: false });

		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(120);

		reading = { rss: 0, heapUsed: 30 * MIB, heapTotal: 40 * MIB, external: 2 * MIB, arrayBuffers: 0 };
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(120);
		expect(counters.lastResidentBytes).toBe(120 * MIB);

		reading = { rss: Number.NaN, heapUsed: 30 * MIB, heapTotal: 40 * MIB, external: 2 * MIB, arrayBuffers: 0 };
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(120);

		// A subsequent EMFILE still sees the preserved 120 MiB baseline rather than 0.
		reading = null;
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(120);
	});

	it('falls back to V8 heap statistics when EMFILE occurs before any baseline sample', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		let failing = true;
		vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
			if (failing) throw emfileError();
			return { rss: 88 * MIB, heapUsed: 20 * MIB, heapTotal: 32 * MIB, external: MIB, arrayBuffers: 0 };
		});
		vi.spyOn(v8, 'getHeapStatistics').mockReturnValue({
			heap_size_limit: 512 * MIB,
			used_heap_size: 32 * MIB,
			total_heap_size: 48 * MIB,
			external_memory: 4 * MIB
		});

		startPressureSampling({ sampleIntervalMs: 1000 }, { psi: false, cpuThrottle: false });

		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(pressureSnapshot.memoryMB).toBe(52);
		expect(counters.lastResidentBytes).toBe(52 * MIB);
		expect(events).toHaveLength(1);
		expect(events[0].attributes.error.code).toBe('EMFILE');

		failing = false;
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(pressureSnapshot.memoryMB).toBe(88);
		expect(counters.lastResidentBytes).toBe(88 * MIB);
	});

	it('rate-limits memory and tick phases independently on monotonic time and contains clock errors', () => {
		vi.useFakeTimers();
		let wallMs = 1_700_000_000_000;
		let monoMs = 10_000;
		let throwClock = false;
		setRuntimeEnv({
			clock: {
				now: () => wallMs,
				monotonic: () => {
					if (throwClock) throw new Error('monotonic clock unavailable');
					return monoMs;
				}
			}
		});

		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		vi.spyOn(process, 'memoryUsage').mockImplementation(() => { throw emfileError(); });
		vi.spyOn(v8, 'getHeapStatistics').mockReturnValue({
			heap_size_limit: 512 * MIB,
			used_heap_size: 16 * MIB,
			total_heap_size: 24 * MIB,
			external_memory: 0
		});

		let hookCalls = 0;
		counters.metricsSampleHook = () => {
			hookCalls++;
			throw new Error('transient metrics fault');
		};

		startPressureSampling({ sampleIntervalMs: 1000 }, { psi: false, cpuThrottle: false });

		// Tick 1: BOTH phase=memory and phase=tick emit without starving each other.
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(hookCalls).toBe(1);
		expect(events.map((e) => e.attributes.phase)).toEqual(['memory', 'tick']);

		// Tick 2: within 60s monotonic window, both phases stay throttled.
		monoMs += 1000;
		wallMs += 1000;
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(hookCalls).toBe(2);
		expect(events).toHaveLength(2);

		// Tick 3: wall clock steps BACKWARD by 2 minutes (NTP step), while monotonic time
		// advances past the 60s window; both phases emit again on schedule.
		wallMs -= 120_000;
		monoMs += 60_000;
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(hookCalls).toBe(3);
		expect(events.map((e) => e.attributes.phase)).toEqual(['memory', 'tick', 'memory', 'tick']);

		// Tick 4: even if the monotonic clock seam throws inside the error reporter
		// (and samplePressure), nothing escapes the 1 Hz interval callback.
		throwClock = true;
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();

		// Tick 5: once the clock recovers, the 1 Hz interval is still alive and resumes.
		throwClock = false;
		monoMs += 60_000;
		expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
		expect(hookCalls).toBe(4);
		expect(events.map((e) => e.attributes.phase)).toEqual(['memory', 'tick', 'memory', 'tick', 'memory', 'tick']);
	});

	it('indexes pressure.sample-failed in the error registry', () => {
		const entry = ADAPTER_ERROR_REGISTRY.find((candidate) => candidate.id === ADAPTER_ERROR_IDS.PRESSURE_SAMPLE);
		expect(entry).toBeTruthy();
		expect(entry.event).toBe('pressure.sample-failed');
		expect(entry.component).toBe('runtime.pressure');
		expect(entry.severity).toBe('warn');
		expect(entry.sources).toContain('src/runtime/handler/pressure-metrics.js');
	});
});

describe('leak-probes EMFILE containment', () => {
	it('keeps processResourceProbes alive on EMFILE, reflects external-memory growth, and recovers', () => {
		let mode = 'baseline';
		vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
			if (mode === 'emfile') throw emfileError();
			if (mode === 'recovered') {
				return { rss: 72 * MIB, heapUsed: 18 * MIB, heapTotal: 28 * MIB, external: 2 * MIB, arrayBuffers: 512 * 1024 };
			}
			return { rss: 80 * MIB, heapUsed: 20 * MIB, heapTotal: 32 * MIB, external: 3 * MIB, arrayBuffers: MIB };
		});
		let heapStats = {
			heap_size_limit: 512 * MIB,
			used_heap_size: 25 * MIB,
			total_heap_size: 36 * MIB,
			external_memory: 4 * MIB
		};
		vi.spyOn(v8, 'getHeapStatistics').mockImplementation(() => heapStats);

		const probes = processResourceProbes();
		const readAll = () => Object.fromEntries(probes.map((probe) => [probe.name, probe.read()]));

		expect(readAll()).toMatchObject({
			rss: 80 * MIB,
			heapUsed: 20 * MIB,
			external: 3 * MIB,
			arrayBuffers: MIB
		});

		mode = 'emfile';
		expect(readAll()).toMatchObject({
			rss: 80 * MIB,
			heapUsed: 25 * MIB,
			external: 4 * MIB,
			arrayBuffers: MIB
		});

		// External-memory growth pushing total_heap_size + external_memory past prior RSS raises rss probe.
		heapStats = { ...heapStats, total_heap_size: 40 * MIB, external_memory: 90 * MIB };
		expect(readAll()).toMatchObject({
			rss: 130 * MIB,
			heapUsed: 25 * MIB,
			external: 90 * MIB,
			arrayBuffers: MIB
		});

		mode = 'recovered';
		expect(readAll()).toMatchObject({
			rss: 72 * MIB,
			heapUsed: 18 * MIB,
			external: 2 * MIB,
			arrayBuffers: 512 * 1024
		});
	});

	it('isolates a throwing probe inside createResourceGrowthAuditor so sibling probes stay synchronized and still detect leaks', () => {
		let beforeCount = 0;
		let afterCount = 0;
		let middleTick = 0;
		const reports = [];
		const auditor = createResourceGrowthAuditor({
			probes: [
				{ name: 'leakyBefore', read: () => ++beforeCount },
				{
					name: 'flakyMiddle',
					read: () => {
						middleTick++;
						if (middleTick === 1) return 10;
						throw emfileError();
					}
				},
				{ name: 'leakyAfter', read: () => ++afterCount }
			],
			onGrowth: (report) => { reports.push(report); }
		});

		expect(() => {
			for (let i = 0; i < 12; i++) auditor.runOnce();
		}).not.toThrow();

		expect(auditor.stats.ticks).toBe(12);
		expect(auditor.stats.samples).toBe(12);

		const beforeReports = reports.filter((r) => r.name === 'leakyBefore');
		const afterReports = reports.filter((r) => r.name === 'leakyAfter');
		const middleReports = reports.filter((r) => r.name === 'flakyMiddle');

		expect(beforeReports.length).toBeGreaterThan(0);
		expect(afterReports.length).toBe(beforeReports.length);
		expect(afterReports.map((r) => r.n)).toEqual(beforeReports.map((r) => r.n));
		expect(afterReports[afterReports.length - 1]).toMatchObject({ n: 12, leaking: true });
		expect(middleReports).toEqual([]);
	});
});
