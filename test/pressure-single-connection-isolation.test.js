// Unit coverage for lease saturation, grant sizing, and kernel/RSS sample retention.
// The lease bookkeeping here models the worker. Real handler coverage for
// report replacement, close cleanup, and subscription accounting lives in
// pressure-worker-share-real.test.js.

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

import {
	startPressureSampling,
	stopPressureSampling,
	grantSizeFor
} from '../src/runtime/handler/pressure-metrics.js';
import { counters, wsConnections, pressureSnapshot } from '../src/runtime/handler/state.js';
import {
	leaseReportedSaturation,
	samplePressureValue
} from '../src/runtime/wire.js';
import {
	createPosture,
	LEASE_SUB_CONTRIBUTION_CAP,
	WS_SUBSCRIPTIONS,
	setSubscriptionAccountingHook,
	addLogicalSubscription,
	removeLogicalSubscription,
	accountClosedLogicalSubscriptions
} from '../src/runtime/utils.js';
import {
	createOsPressureSampler,
	emitPressureMetricTelemetry,
	retainOnTransientFailure
} from '../src/runtime/utils/os-pressure.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

const MIB = 1024 * 1024;

function emfileError(source = 'open') {
	return Object.assign(new Error(`EMFILE: too many open files, ${source}`), { code: 'EMFILE' });
}

function enoentError(path) {
	return Object.assign(new Error(`ENOENT: no such file ${path}`), { code: 'ENOENT' });
}

function resetState() {
	stopPressureSampling();
	wsConnections.clear();
	counters.totalSubscriptions = 0;
	counters.excessSubscriptions = 0;
	counters.leaseSaturationPeak = 0;
	counters.leaseSaturationWindowSum = 0;
	counters.leaseSaturationTick = 0;
	counters.lastHeapUsedRatio = 0;
	counters.activePosture = null;
	counters.metricsSampleHook = null;
	counters.postureExportHook = null;
	pressureSnapshot.stale = false;
	pressureSnapshot.reason = 'NONE';
	pressureSnapshot.active = false;
	pressureSnapshot.value = 0;
	pressureSnapshot.psi = null;
	pressureSnapshot.cpuThrottle = null;
	wallFixture.limit = 'max';
	wallFixture.failWith = null;
	setSubscriptionAccountingHook(null);
	setOperationalEventSink(null);
}

afterEach(() => {
	resetState();
	releaseRuntimeClock();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('lease saturation isolation: single connection cannot unilaterally pin worker pressure.value', () => {
	function recordRequestN(slot, rawQueued, granted) {
		const reported = leaseReportedSaturation(rawQueued, granted);
		const tick = counters.leaseSaturationTick;
		if (slot.saturationTick !== tick) {
			slot.saturationTick = tick;
			slot.saturation = reported;
			counters.leaseSaturationWindowSum += reported;
		} else if (reported > slot.saturation) {
			counters.leaseSaturationWindowSum += reported - slot.saturation;
			slot.saturation = reported;
		}
		return reported;
	}

	function closeLeaseSlot(slot) {
		if (slot.saturationTick === counters.leaseSaturationTick && slot.saturation > 0) {
			counters.leaseSaturationWindowSum = Math.max(0, counters.leaseSaturationWindowSum - slot.saturation);
			slot.saturation = 0;
		}
	}

	it('caps one rogue client asserting queued=999999 to 1/N across a 100-connection worker even under spam and churn', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		vi.spyOn(process, 'memoryUsage').mockReturnValue({
			rss: 64 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0
		});

		for (let i = 0; i < 100; i++) wsConnections.add({ id: i });
		startPressureSampling({
			sampleIntervalMs: 1000,
			memoryHeapUsedRatio: false,
			publishRatePerSec: false,
			subscriberRatio: false
		}, { psi: false, cpuThrottle: false });

		// One rogue sends queued=999999 a thousand times inside one tick.
		const rogue = { saturation: 0, saturationTick: -1 };
		for (let i = 0; i < 1000; i++) {
			recordRequestN(rogue, 999999, 256);
		}
		expect(counters.leaseSaturationWindowSum).toBe(1);
		expect(counters.leaseSaturationPeak).toBe(0);

		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.value).toBeCloseTo(0.01, 5);
		expect(pressureSnapshot.value).toBeLessThan(0.05);

		// Repeated open -> queued=999999 -> close churn 50 times in one tick deducts
		// completely before the sample tick, so the prior peak decays to 0.005 instead
		// of re-latching at 1/101.
		for (let i = 0; i < 50; i++) {
			const churnWs = { id: 'churn-' + i };
			wsConnections.add(churnWs);
			const churnSlot = { saturation: 0, saturationTick: -1 };
			recordRequestN(churnSlot, 999999, 256);
			closeLeaseSlot(churnSlot);
			wsConnections.delete(churnWs);
		}
		expect(counters.leaseSaturationWindowSum).toBe(0);
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.value).toBeCloseTo(0.005, 5);

		// Genuine fleet-wide starvation (80 of 100 connections) still raises worker pressure to 0.80.
		for (let i = 0; i < 80; i++) {
			recordRequestN({ saturation: 0, saturationTick: -1 }, 256, 256);
		}
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.value).toBeCloseTo(0.8, 5);
	});

	it('does not latch a stale peak when a solo visitor reports queued=256 and closes before the sample tick', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		vi.spyOn(process, 'memoryUsage').mockReturnValue({
			rss: 64 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0
		});
		startPressureSampling({
			sampleIntervalMs: 1000,
			memoryHeapUsedRatio: false,
			publishRatePerSec: false,
			subscriberRatio: false
		}, { psi: false, cpuThrottle: false });

		const soloWs = { id: 'solo-visitor' };
		wsConnections.add(soloWs);
		const slot = { saturation: 0, saturationTick: -1 };
		recordRequestN(slot, 256, 256);
		expect(counters.leaseSaturationWindowSum).toBe(1);
		expect(counters.leaseSaturationPeak).toBe(0);
		closeLeaseSlot(slot);
		wsConnections.delete(soloWs);

		expect(counters.leaseSaturationWindowSum).toBe(0);
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.value).toBe(0);
	});

	it('preserves legitimate 1:1 backpressure when there is only one connection and ignores ungranted connections', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		vi.spyOn(process, 'memoryUsage').mockReturnValue({
			rss: 64 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0
		});

		wsConnections.add({ id: 'solo' });
		startPressureSampling({
			sampleIntervalMs: 1000,
			memoryHeapUsedRatio: false,
			publishRatePerSec: false,
			subscriberRatio: false
		}, { psi: false, cpuThrottle: false });

		const solo = { saturation: 0, saturationTick: -1 };
		// Ungranted connection (granted=0) cannot assert saturation.
		recordRequestN(solo, 999999, 0);
		expect(counters.leaseSaturationWindowSum).toBe(0);
		expect(counters.leaseSaturationPeak).toBe(0);

		// Granted single connection asserting queued=128 reads 0.5, then decays to 0.25.
		recordRequestN(solo, 128, 256);
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.value).toBeCloseTo(0.5, 5);
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.value).toBeCloseTo(0.25, 5);
	});
});

describe('lease window sizing: subscriber-heavy connection cannot collapse healthy peers lease windows', () => {
	function installAccounting() {
		setSubscriptionAccountingHook((delta, _topic, excessDelta = 0) => {
			counters.totalSubscriptions = Math.max(0, counters.totalSubscriptions + delta);
			if (excessDelta !== 0) {
				counters.excessSubscriptions = Math.max(0, counters.excessSubscriptions + excessDelta);
			}
		});
	}

	it('tracks excessSubscriptions exactly across add, remove, and close and keeps healthy peers at 256 permits', () => {
		installAccounting();
		counters.lastHeapUsedRatio = 0;

		const peers = [];
		for (let i = 0; i < 99; i++) {
			const subs = new Set();
			for (let t = 0; t < 5; t++) addLogicalSubscription(subs, `room-${i}-${t}`);
			const ws = { getUserData: () => ({ [WS_SUBSCRIPTIONS]: subs }) };
			wsConnections.add(ws);
			peers.push({ ws, subs });
		}

		// One heavy outlier subscribes to 5,000 topics (well past LEASE_SUB_CONTRIBUTION_CAP = 100).
		const heavySubs = new Set();
		const heavyCount = 5000;
		for (let t = 0; t < heavyCount; t++) addLogicalSubscription(heavySubs, `heavy-${t}`);
		const heavyWs = { getUserData: () => ({ [WS_SUBSCRIPTIONS]: heavySubs }) };
		wsConnections.add(heavyWs);

		expect(counters.totalSubscriptions).toBe(99 * 5 + heavyCount);
		expect(counters.excessSubscriptions).toBe(heavyCount - LEASE_SUB_CONTRIBUTION_CAP);

		// Healthy peer's capped worker ratio is (99*5 + 100)/100 = 5.95 -> full 256-permit window.
		expect(grantSizeFor(peers[0].ws).count).toBe(256);
		// Heavy outlier's own count (5,000) still narrows its own window to the clamp (13).
		expect(grantSizeFor(heavyWs).count).toBe(13);

		// Removing topics down across the cap boundary decrements excessSubscriptions exactly.
		for (let t = heavyCount - 1; t >= LEASE_SUB_CONTRIBUTION_CAP - 5; t--) {
			removeLogicalSubscription(heavySubs, `heavy-${t}`);
		}
		expect(heavySubs.size).toBe(LEASE_SUB_CONTRIBUTION_CAP - 5);
		expect(counters.excessSubscriptions).toBe(0);
		expect(counters.totalSubscriptions).toBe(99 * 5 + (LEASE_SUB_CONTRIBUTION_CAP - 5));

		// Re-growing above cap and closing settles excessSubscriptions cleanly to 0.
		for (let t = 0; t < 250; t++) addLogicalSubscription(heavySubs, `burst-${t}`);
		expect(counters.excessSubscriptions).toBe(heavySubs.size - LEASE_SUB_CONTRIBUTION_CAP);
		accountClosedLogicalSubscriptions(heavySubs);
		wsConnections.delete(heavyWs);
		expect(counters.excessSubscriptions).toBe(0);
		expect(counters.totalSubscriptions).toBe(99 * 5);
	});

	it('still narrows lease windows under genuine fleet-wide subscriber pressure', () => {
		installAccounting();
		counters.lastHeapUsedRatio = 0;

		const peers = [];
		for (let i = 0; i < 10; i++) {
			const subs = new Set();
			for (let t = 0; t < 50; t++) addLogicalSubscription(subs, `fleet-${i}-${t}`);
			const ws = { getUserData: () => ({ [WS_SUBSCRIPTIONS]: subs }) };
			wsConnections.add(ws);
			peers.push(ws);
		}
		expect(counters.excessSubscriptions).toBe(0);
		// 50 subs/conn -> 25/50 = 0.5 -> 128 permits.
		expect(grantSizeFor(peers[0]).count).toBe(128);
	});
});

describe('transient sample retention: failed PSI, cpu.stat, and RSS samples retain prior values and mark stale', () => {
	function makeKernelFixture() {
		let psiCpu = 90;
		let throttledUsec = 100_000;
		let quota = '50000 100000\n';
		let failPsi = false;
		let failCpu = false;
		let absentQuota = false;

		const readFile = (path) => {
			if (path === '/proc/self/cgroup') return '0::/service\n';
			if (path === '/proc/self/mountinfo') return '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n';
			if (path === '/sys/fs/cgroup/service/cpu.max') {
				if (absentQuota) return 'max 100000\n';
				if (failCpu) throw emfileError('cpu.max');
				return quota;
			}
			if (path === '/sys/fs/cgroup/service/cpu.pressure') {
				if (failPsi) throw emfileError('cpu.pressure');
				return `some avg10=${psiCpu.toFixed(2)} avg60=0.00 avg300=0.00 total=1\n`;
			}
			if (path === '/sys/fs/cgroup/service/memory.pressure' || path === '/sys/fs/cgroup/service/io.pressure') {
				if (failPsi) throw emfileError(path);
				return 'some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n';
			}
			if (path === '/sys/fs/cgroup/service/cpu.stat') {
				if (failCpu) throw emfileError('cpu.stat');
				return `nr_throttled 4\nthrottled_usec ${throttledUsec}\n`;
			}
			throw enoentError(path);
		};
		return {
			setPsiCpu: (v) => { psiCpu = v; },
			advanceThrottleUsec: (d) => { throttledUsec += d; },
			setFailPsi: (v) => { failPsi = v; },
			setFailCpu: (v) => { failCpu = v; },
			setAbsentQuota: (v) => { absentQuota = v; },
			sources: {
				psi: true,
				cpuThrottle: true,
				readFile,
				readStat: (path) => ({ content: readFile(path), dev: 1, ino: 1 })
			}
		};
	}

	it('retainOnTransientFailure retains on transient failure, clears on confirmed absence, and resets stale on fresh read', () => {
		const prev = { cpuSome10: 85, memoryFull10: 0, ioFull10: 0 };
		expect(retainOnTransientFailure(null, true, prev)).toEqual({ value: prev, lastGood: prev, stale: true });
		expect(retainOnTransientFailure(null, true, null)).toEqual({ value: null, lastGood: null, stale: true });
		expect(retainOnTransientFailure(null, false, prev)).toEqual({ value: null, lastGood: null, stale: false });
		const fresh = { cpuSome10: 5, memoryFull10: 0, ioFull10: 0 };
		expect(retainOnTransientFailure(fresh, false, prev)).toEqual({ value: fresh, lastGood: fresh, stale: false });
	});

	it('retains PSI pressure across 15 EMFILE ticks so elevated posture does not silently relax, while gauges still emit NaN', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		vi.spyOn(process, 'memoryUsage').mockReturnValue({
			rss: 64 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0
		});

		const fixture = makeKernelFixture();
		const posture = createPosture({
			admission: { maxConcurrent: 10 },
			getThresholds: () => ({ sampleIntervalMs: 1000 })
		});
		counters.activePosture = posture;

		const gaugeValues = [];
		const diagEvents = [];
		setOperationalEventSink((ev) => diagEvents.push(ev));
		counters.metricsSampleHook = (telemetry) => {
			emitPressureMetricTelemetry(telemetry, {
				psiCpuSome: { set: (v) => gaugeValues.push(v) }
			});
		};

		startPressureSampling({
			sampleIntervalMs: 1000,
			memoryHeapUsedRatio: false,
			publishRatePerSec: false,
			subscriberRatio: false,
			cpuThrottledRatio: false
		}, fixture.sources);

		// 5 hot PSI ticks escalate posture to elevated.
		for (let i = 0; i < 5; i++) vi.advanceTimersByTime(1000);
		expect(posture.level).toBe('elevated');
		// The fifth window ran at normal. Its reason stays PSI while the
		// live posture already governs the next admission.
		expect(pressureSnapshot).toMatchObject({ reason: 'PSI', baseReason: 'PSI', protection: 'elevated' });
		expect(pressureSnapshot.psi.cpuSome10).toBe(90);
		expect(pressureSnapshot.stale).toBe(false);
		expect(gaugeValues.at(-1)).toBe(90);

		// Inject EMFILE for 15 consecutive ticks (> RELAX_SAMPLES = 10).
		fixture.setFailPsi(true);
		for (let i = 0; i < 15; i++) {
			vi.advanceTimersByTime(1000);
			expect(pressureSnapshot.stale).toBe(true);
			expect(pressureSnapshot.psi.cpuSome10).toBe(90);
			expect(counters.lastBasePressureReason).toBe('PSI');
			expect(pressureSnapshot).toMatchObject({ reason: 'CAPACITY', baseReason: 'PSI', protection: 'elevated' });
			expect(posture.level).toBe('elevated');
			expect(Number.isNaN(gaugeValues.at(-1))).toBe(true);
		}
		expect(diagEvents.some((e) => e.event === 'pressure.sample-failed' && e.attributes.phase === 'os')).toBe(true);

		// Recovery with calm PSI clears stale immediately and relaxes posture after 10 fresh calm ticks.
		fixture.setFailPsi(false);
		fixture.setPsiCpu(2);
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.stale).toBe(false);
		expect(pressureSnapshot.psi.cpuSome10).toBe(2);
		expect(counters.lastBasePressureReason).toBe('NONE');
		expect(pressureSnapshot).toMatchObject({ reason: 'CAPACITY', baseReason: 'NONE', protection: 'elevated' });
		expect(gaugeValues.at(-1)).toBe(2);
		expect(posture.level).toBe('elevated');

		for (let i = 0; i < 9; i++) vi.advanceTimersByTime(1000);
		expect(posture.level).toBe('normal');
		expect(pressureSnapshot).toMatchObject({ reason: 'CAPACITY', baseReason: 'NONE', protection: 'normal' });
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot).toMatchObject({ reason: 'NONE', baseReason: 'NONE', protection: 'normal' });
	});

	it('retains cpu.stat throttle across EMFILE ticks, keeps posture elevated, and clears cleanly when quota is removed', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		vi.spyOn(process, 'memoryUsage').mockReturnValue({
			rss: 64 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0
		});

		const fixture = makeKernelFixture();
		fixture.setPsiCpu(0);
		const posture = createPosture({
			admission: { maxConcurrent: 10 },
			getThresholds: () => ({ sampleIntervalMs: 1000 })
		});
		counters.activePosture = posture;

		startPressureSampling({
			sampleIntervalMs: 1000,
			memoryHeapUsedRatio: false,
			publishRatePerSec: false,
			subscriberRatio: false,
			psiCpuSome: false,
			psiMemoryFull: false,
			psiIoFull: false
		}, fixture.sources);

		// Baseline tick + 5 throttled ticks (0.50 >= 0.25) -> elevated posture.
		vi.advanceTimersByTime(1000);
		for (let i = 0; i < 5; i++) {
			fixture.advanceThrottleUsec(500_000);
			vi.advanceTimersByTime(1000);
		}
		expect(posture.level).toBe('elevated');
		expect(pressureSnapshot.cpuThrottle.throttledRatio).toBeCloseTo(0.5, 5);
		expect(pressureSnapshot.stale).toBe(false);

		// 12 EMFILE ticks keep last valid throttle and elevated posture.
		fixture.setFailCpu(true);
		for (let i = 0; i < 12; i++) {
			vi.advanceTimersByTime(1000);
			expect(pressureSnapshot.stale).toBe(true);
			expect(pressureSnapshot.cpuThrottle.throttledRatio).toBeCloseTo(0.5, 5);
			expect(counters.lastBasePressureReason).toBe('CPU_QUOTA');
			expect(posture.level).toBe('elevated');
		}

		// Confirmed absence (quota changed to unlimited `max`) clears retained value and stale flag.
		fixture.setFailCpu(false);
		fixture.setAbsentQuota(true);
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.cpuThrottle).toBeNull();
		expect(pressureSnapshot.stale).toBe(false);
		expect(counters.lastBasePressureReason).toBe('NONE');
	});

	it('marks snapshot stale and never treats failed/zero RSS reads as 0 bytes', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		let rssMode = 'ok';
		vi.spyOn(process, 'memoryUsage').mockImplementation(() => {
			if (rssMode === 'throw') throw emfileError('uv_resident_set_memory');
			if (rssMode === 'zero') return { rss: 0, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0 };
			return { rss: 128 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0 };
		});
		vi.spyOn(v8, 'getHeapStatistics').mockReturnValue({
			heap_size_limit: 512 * MIB,
			used_heap_size: 16 * MIB,
			total_heap_size: 32 * MIB,
			external_memory: 0
		});

		startPressureSampling({ sampleIntervalMs: 1000 }, { psi: false, cpuThrottle: false });

		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(128);
		expect(pressureSnapshot.stale).toBe(false);

		// Zero RSS (the C++ failure sentinel) retains prior RSS and marks stale.
		rssMode = 'zero';
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(128);
		expect(pressureSnapshot.stale).toBe(true);

		// Throwing RSS (the JS Linux EMFILE path) retains prior RSS and marks stale.
		rssMode = 'throw';
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(128);
		expect(pressureSnapshot.stale).toBe(true);

		// Recovery clears stale.
		rssMode = 'ok';
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.memoryMB).toBe(128);
		expect(pressureSnapshot.stale).toBe(false);
	});

	it('reports transient read failures accurately from createOsPressureSampler without changing raw null output', () => {
		const fixture = makeKernelFixture();
		const sampler = createOsPressureSampler(fixture.sources);
		expect(sampler.sample(1000).psi.cpuSome10).toBe(90);
		expect(sampler.lastReadFailed()).toEqual({ psi: false, cpuThrottle: false });

		fixture.setFailPsi(true);
		const failed = sampler.sample(1000);
		expect(failed.psi).toBeNull();
		expect(sampler.lastReadFailed()).toEqual({ psi: true, cpuThrottle: false });
		expect(sampler.lastReadError()?.code).toBe('EMFILE');

		// Pure value fold with retained PSI still scores saturation truthfully.
		expect(samplePressureValue(
			{ heapUsedRatio: 0, publishRate: 0, subscriberRatio: 0, psiCpuSome10: 90 },
			{ memoryHeapUsedRatio: 0.85, publishRatePerSec: 10000, subscriberRatio: 50, psiCpuSome: 60 },
			0
		)).toBe(1);
	});

	it('treats ENOENT, EOPNOTSUPP, and ENOTSUP on PSI files as confirmed absence (stale stays false, no failure diagnostic)', () => {
		for (const code of ['ENOENT', 'EOPNOTSUPP', 'ENOTSUP']) {
			stopPressureSampling();
			resetState();
			vi.useFakeTimers();
			installFakeRuntimeClock();
			vi.spyOn(process, 'memoryUsage').mockReturnValue({
				rss: 64 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0
			});
			const diagEvents = [];
			setOperationalEventSink((ev) => diagEvents.push(ev));

			const readFile = (path) => {
				if (path === '/proc/self/cgroup') return '0::/service\n';
				if (path === '/proc/self/mountinfo') return '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n';
				if (path.endsWith('.pressure')) {
					const err = new Error(`${code}: ${path}`);
					err.code = code;
					throw err;
				}
				throw enoentError(path);
			};

			startPressureSampling(
				{ sampleIntervalMs: 1000, memoryHeapUsedRatio: false, publishRatePerSec: false, subscriberRatio: false, cpuThrottledRatio: false },
				{ psi: true, cpuThrottle: false, readFile, readStat: (p) => ({ content: readFile(p), dev: 1, ino: 1 }) }
			);

			for (let i = 0; i < 3; i++) vi.advanceTimersByTime(1000);
			expect(pressureSnapshot.psi, code).toBeNull();
			expect(pressureSnapshot.stale, code).toBe(false);
			expect(diagEvents.filter((e) => e.event === 'pressure.sample-failed'), code).toHaveLength(0);
		}
	});

	it('handles a very-first-tick EMFILE when lastGood is still null without NaN or throws, and recovers cleanly', () => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		vi.spyOn(process, 'memoryUsage').mockReturnValue({
			rss: 64 * MIB, heapUsed: 16 * MIB, heapTotal: 32 * MIB, external: 0, arrayBuffers: 0
		});

		const fixture = makeKernelFixture();
		fixture.setFailPsi(true);
		fixture.setFailCpu(true);

		startPressureSampling(
			{ sampleIntervalMs: 1000, memoryHeapUsedRatio: false, publishRatePerSec: false, subscriberRatio: false },
			fixture.sources
		);

		// Very first tick fails before any valid kernel reading exists.
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.stale).toBe(true);
		expect(pressureSnapshot.psi).toBeNull();
		expect(pressureSnapshot.cpuThrottle).toBeNull();
		expect(Number.isFinite(pressureSnapshot.value)).toBe(true);
		expect(Number.isNaN(pressureSnapshot.value)).toBe(false);

		// Recovery populates fresh readings and clears stale cleanly.
		fixture.setFailPsi(false);
		fixture.setFailCpu(false);
		fixture.setPsiCpu(10);
		vi.advanceTimersByTime(1000);
		expect(pressureSnapshot.stale).toBe(false);
		expect(pressureSnapshot.psi.cpuSome10).toBe(10);
		expect(pressureSnapshot.cpuThrottle).toEqual({ throttledRatio: 0, nrThrottledDelta: 0 });
		expect(Number.isFinite(pressureSnapshot.value)).toBe(true);
	});
});
