import { containRejection } from '../utils/callback-result.js';
import v8 from 'node:v8';
import { computePressureReason, computeTopPublishers, buildPublishRateTable, applyCapacityReason, WS_STATS, WS_SUBSCRIPTIONS, TOPIC_SEQS_WARN_THRESHOLD, PUBLISH_WARN_DEDUP_MAX } from '../utils.js';
import { foldConnectionBackpressure, takeBackpressureDropWindow, BACKPRESSURE_SAMPLE_CAP, BACKPRESSURE_SAMPLE_THRESHOLD_BYTES } from '../utils/backpressure.js';
import { DEFAULT_GRANT, leaseGrantSize, leaseWorkerSaturation, samplePressureValue } from '../wire.js';
import { now, monotonicNow, setIntervalTimer, clearIntervalTimer } from '../runtime.js';
import { createOsPressureSampler, retainOnTransientFailure } from '../utils/os-pressure.js';
import { createMemoryWallReader } from '../utils/memory-wall.js';
import { counters, wsConnections, topicSeqs, topicPublishStats, pressureSnapshot, publishRateWindow, pressureListeners, publishRateListeners, lastPublishWarnAt } from './state.js';
import { closeHookRegistered } from './config.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { privateValueMetadata } from '../utils/observability-privacy.js';
import { deliveryAuthorization } from './delivery-authorization.js';

// Kernel pressure sources (PSI + cgroup CPU quota), sampled on the same 1 Hz
// tick as the process-local counters. Probes once; on hosts without the
// source (non-Linux, PSI compiled out, no cgroup limits) the sampler returns
// nulls at zero further cost and the pressure math is byte-identical.
let osPressure = createOsPressureSampler();

// Distance to the nearest memory wall (heapUsed against the V8 limit, rss
// against the cgroup limit, worst-of) - the basis of the MEMORY signal. Held
// here so the cgroup discovery state and the latched V8 limit live for the
// worker.
const memoryWall = createMemoryWallReader();

/**
 * Bump the per-connection inbound counters. No-op when no `close` hook
 * is registered (zero-cost when the user does not need stats).
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {ArrayBuffer | string} message
 */
export function bumpIn(ws, message) {
	if (!closeHookRegistered) return;
	let stats;
	try { stats = ws.getUserData()[WS_STATS]; } catch { return; }
	if (!stats) return;
	stats.messagesIn++;
	stats.bytesIn += typeof message === 'string' ? message.length : message.byteLength;
}

/**
 * bumpIn for a caller that already holds the connection's userData.
 * @param {any} userData
 * @param {ArrayBuffer | string} message
 */
export function bumpInUserData(userData, message) {
	if (!closeHookRegistered) return;
	const stats = userData[WS_STATS];
	if (!stats) return;
	stats.messagesIn++;
	stats.bytesIn += typeof message === 'string' ? message.length : message.byteLength;
}

/**
 * Bump the per-connection outbound counters for a direct send to this
 * connection (welcome / resumed / subscribe-ack / reply / send /
 * sendCoalesced / sendTo). Topic `publish()` fan-out is not counted -
 * uWS does the dispatch in C++ and counting per-recipient would mean
 * walking subscribers in JS on every publish, defeating the fast path.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string} payload
 */
export function bumpOut(ws, payload) {
	if (!closeHookRegistered) return;
	let stats;
	try { stats = ws.getUserData()[WS_STATS]; } catch { return; }
	if (!stats) return;
	stats.messagesOut++;
	// Bytes for a binary frame, UTF-16 code units for a text one: an exact UTF-8
	// count would scan every frame on every send. The unit is documented on
	// CloseContext.bytesOut.
	stats.bytesOut += payload.length;
}

/**
 * bumpOut for a caller that already holds the connection's userData.
 * @param {any} userData
 * @param {string | Uint8Array} payload
 */
export function bumpOutUserData(userData, payload) {
	if (!closeHookRegistered) return;
	const stats = userData[WS_STATS];
	if (!stats) return;
	stats.messagesOut++;
	stats.bytesOut += payload.length;
}

// Fires once when a topic registry first crosses the warn threshold. Apps
// with unbounded topic cardinality (e.g. publishing to a topic keyed on a
// per-user id) work the registries hard: the bound (handler/seq-bound.js)
// keeps them from growing without limit, but it can only evict a topic no
// client is actively subscribed to, so a scheme whose whole working set is
// live still accumulates and is admitted over the cap. Surfacing the
// threshold loudly with the topN publishers lets ops identify the source
// before OOM.
let topicSeqsWarnFired = false;
// Monotonic start of the publish-stats window still open, or null before the
// sampler starts. The warning above reads rates out of that open window.
let publishWindowOpenedAt = null;

export function maybeWarnTopicRegistry(threshold = TOPIC_SEQS_WARN_THRESHOLD, observed = topicSeqs.size) {
	if (topicSeqsWarnFired) return;
	// The seq-bound over-cap path passes its own (possibly lower) capacity AND
	// the registry size that tripped it, because the lane that overflowed may
	// be the observed-seq map rather than the publish counters - reading
	// topicSeqs.size there would silently drop the warning on a worker that
	// mostly receives relayed frames.
	if (observed < threshold) return;
	topicSeqsWarnFired = true;
	let topPublishers;
	try {
		// The busiest topics of the open window, by message count. Rates
		// divide by that window's true age so far; before the sampler opens a
		// window, or within the millisecond it opened, there is no age to divide
		// by and the rates read 0 rather than an inflated figure.
		const ageMs = publishWindowOpenedAt === null ? 0 : monotonicNow() - publishWindowOpenedAt;
		topPublishers = [...topicPublishStats].sort((a, b) => b[1].m - a[1].m).slice(0, 5).map(([topic, stats]) => ({
			topic: privateValueMetadata(topic, 'topic'),
			messagesPerSec: ageMs > 0 ? stats.m * 1000 / ageMs : 0,
			bytesPerSec: ageMs > 0 ? stats.b * 1000 / ageMs : 0
		}));
	}
	catch { topPublishers = []; }
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.pressure',
		event: 'pressure.topic-registry-high',
		severity: 'warn',
		dataClass: 'pseudonymous',
		message: 'The topic registry crossed its cardinality warning threshold.',
		attributes: {
			topicCount: observed,
			topPublishers,
			action: 'Reduce topic cardinality or publish high-cardinality topics with sequence stamping disabled.',
			help: 'https://svti.me/topic-cardinality'
		}
	});
}

// Soft cap on a single batched WebSocket frame produced by
// platform.publishBatched. Above this size, uWS per-message-deflate may
// kick in (depending on user config) and large frames can surprise
// per-CPU-cycle budgets; we emit a throttled console.warn rather than
// hard-rejecting so the call still delivers. Callers chunk via repeated
// publishBatched calls when the warning fires.
export const BATCH_FRAME_WARN_BYTES = 256 * 1024;

let lastBatchOversizeWarnAt = 0;

export function warnLargeBatchFrame(size) {
	const t = now();
	if (t - lastBatchOversizeWarnAt < 60000) return;
	lastBatchOversizeWarnAt = t;
	console.warn('[ws] publishBatched frame is ' + size + ' bytes (>' + BATCH_FRAME_WARN_BYTES +
		'). Large frames may trip per-message-deflate and surprise CPU budgets. ' +
		'Consider chunking the batch into multiple publishBatched calls.' +
		'\n  See: https://svti.me/publish-batched');
}

/** @type {ReturnType<typeof setInterval> | null} */
let pressureTimer = null;

// Last successful process.memoryUsage() reading. Retained across transient
// failures (such as Linux EMFILE on /proc/self/statm inside libuv's
// uv_resident_set_memory) so memoryMB and resident_memory_bytes never drop to
// zero during descriptor exhaustion and falsely relax memory pressure.
/** @type {{ rss: number, heapUsed: number } | null} */
let lastGoodMemory = null;
// Last valid kernel pressure readings retained across transient read failures
// (notably EMFILE under fd exhaustion) so failed kernel reads never collapse to
// "no pressure" and silently relax an elevated posture. Cleared on confirmed
// absence (ENOENT / unlimited quota / disabled source) or sampler reset.
/** @type {{ cpuSome10: number, memoryFull10: number, ioFull10: number } | null} */
let lastGoodPsi = null;
/** @type {{ throttledRatio: number, nrThrottledDelta: number } | null} */
let lastGoodCpuThrottle = null;
/** @type {{ memory: number | null, os: number | null, tick: number | null }} */
const lastSampleErrorWarnAt = { memory: null, os: null, tick: null };
const SAMPLE_ERROR_WARN_INTERVAL_MS = 60_000;

/**
 * Emit a per-phase rate-limited diagnostic when a 1 Hz pressure sample fails
 * (for example, EMFILE from process.memoryUsage() or kernel cgroup reads on
 * Linux). Uses monotonic time so backward wall-clock steps cannot silence
 * diagnostics, and contains any clock or diagnostic failure so nothing escapes
 * the 1 Hz timer.
 *
 * @param {'memory' | 'os' | 'tick'} phase
 * @param {unknown} err
 */
function reportPressureSampleFailure(phase, err) {
	try {
		const t = monotonicNow();
		const last = lastSampleErrorWarnAt[phase];
		if (last !== null && t - last < SAMPLE_ERROR_WARN_INTERVAL_MS) return;
		lastSampleErrorWarnAt[phase] = t;
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.pressure',
			event: 'pressure.sample-failed',
			severity: 'warn',
			dataClass: 'pseudonymous',
			message: 'The pressure sampler encountered a sampling error; the worker continues with fallback or prior readings.',
			attributes: { phase, error: diagnosticError(err) }
		});
	} catch {
		// Never allow a diagnostic or clock-seam error to escape the 1 Hz timer.
	}
}

/**
 * Fallback memory reading when process.memoryUsage() throws or yields a
 * non-positive resident size. Uses v8.getHeapStatistics() (in-process V8 call,
 * zero file descriptors) and takes the greater of lastGoodMemory.rss and the
 * committed V8 heap plus external memory floor so memoryMB never drops to zero
 * and still reflects external-memory or heap growth during descriptor storms.
 *
 * @returns {{ rss: number, heapUsed: number }}
 */
function fallbackProcessMemory() {
	let heapUsed = lastGoodMemory ? lastGoodMemory.heapUsed : 0;
	let heapFloor = heapUsed;
	try {
		const stats = v8.getHeapStatistics();
		if (Number.isFinite(stats?.used_heap_size) && stats.used_heap_size >= 0) {
			heapUsed = stats.used_heap_size;
		}
		const totalHeap = Number.isFinite(stats?.total_heap_size) && stats.total_heap_size >= 0 ? stats.total_heap_size : 0;
		const external = Number.isFinite(stats?.external_memory) && stats.external_memory >= 0 ? stats.external_memory : 0;
		heapFloor = Math.max(heapUsed, totalHeap) + external;
	} catch {
		// Fall back to lastGoodMemory (or zeroes if never sampled) without throwing.
	}
	const rss = lastGoodMemory !== null
		? Math.max(lastGoodMemory.rss, heapFloor)
		: heapFloor;
	return { rss, heapUsed };
}

/**
 * Read process memory for the 1 Hz pressure tick without letting transient OS
 * failures (notably EMFILE on Linux /proc/self/statm inside libuv's
 * uv_resident_set_memory) crash the worker timer.
 *
 * When process.memoryUsage() throws, process.memoryUsage.rss() is not called
 * because it opens the same proc file. Non-finite or non-positive rss readings
 * also fall back rather than overwriting lastGoodMemory with zero, and mark the
 * reading stale so consumers never treat a failed RSS read as 0 bytes.
 *
 * @returns {{ rss: number, heapUsed: number, stale: boolean }}
 */
function readProcessMemory() {
	try {
		const mem = process.memoryUsage();
		if (Number.isFinite(mem?.rss) && mem.rss > 0) {
			const heapUsed = Number.isFinite(mem?.heapUsed) && mem.heapUsed >= 0
				? mem.heapUsed
				: (lastGoodMemory ? lastGoodMemory.heapUsed : 0);
			lastGoodMemory = { rss: mem.rss, heapUsed };
			return { rss: lastGoodMemory.rss, heapUsed: lastGoodMemory.heapUsed, stale: false };
		}
		const fallback = fallbackProcessMemory();
		return { rss: fallback.rss, heapUsed: fallback.heapUsed, stale: true };
	} catch (err) {
		reportPressureSampleFailure('memory', err);
		const fallback = fallbackProcessMemory();
		return { rss: fallback.rss, heapUsed: fallback.heapUsed, stale: true };
	}
}

/**
 * Default pressure thresholds. Designed to be safe rather than tight: the
 * goal is "no false positives in the steady state of a healthy small app,"
 * not "perfectly tuned for sustained five-figure publish rates." Override
 * per-deployment via the `pressure` field on the WebSocket options.
 */
const DEFAULT_PRESSURE_THRESHOLDS = {
	memoryHeapUsedRatio: 0.85,
	publishRatePerSec: 10000,
	subscriberRatio: 50,
	sampleIntervalMs: 1000,
	// Per-topic runaway-publisher thresholds. A topic that crosses
	// either of these in a sample window fires the configured callback
	// (or a throttled console.warn by default). Both can be set to
	// false to disable per-topic tracking entirely; in that case the
	// hot-path bump is skipped.
	topicPublishRatePerSec: 5000,
	topicPublishBytesPerSec: 10 * 1024 * 1024,
	// Kernel pressure thresholds, active only where the source exists
	// (/proc/pressure on a PSI-enabled Linux kernel; cgroup cpu.stat inside
	// a quota-limited container) - on any other host the sample fields are
	// absent and these never fire. PSI values are avg10 percentages of
	// wall time stalled: cpu 'some' 60% means most of the last 10s had at
	// least one runnable task waiting for a CPU; memory/io use the 'full'
	// line (everyone stalled at once - thrash / device saturation), which
	// fires meaningfully earlier than an OOM-adjacent heap ratio.
	// cpuThrottledRatio is the fraction of the sample window the CFS quota
	// held the whole process suspended.
	psiCpuSome: 60,
	psiMemoryFull: 15,
	psiIoFull: 50,
	cpuThrottledRatio: 0.25
};

/**
 * Sample once: read counters, fold them into the snapshot, fire listeners
 * iff `reason` changed. Called by the 1 Hz timer; also extracted so a test
 * harness can drive samples directly without spinning real timers.
 *
 * @param {{ memoryHeapUsedRatio: number | false, publishRatePerSec: number | false, subscriberRatio: number | false, sampleIntervalMs: number, topicPublishRatePerSec: number | false, topicPublishBytesPerSec: number | false }} thresholds
 */
function samplePressure(thresholds) {
	const interval = thresholds.sampleIntervalMs / 1000;
	const publishRate = interval > 0 ? counters.publishCountWindow / interval : 0;
	// Retain the raw window count before it is zeroed. The metrics hook exports
	// it as a monotonic counter rather than re-exporting `publishRate`: a
	// precomputed rate is only readable at the sampler's own cadence, while a
	// counter lets the query choose its window and survives a scrape interval
	// that does not match ours.
	counters.lastPublishCount = counters.publishCountWindow;
	counters.publishCountWindow = 0;

	const connections = wsConnections.size;
	counters.lastConnections = connections;
	const subscriberRatio = connections > 0 ? counters.totalSubscriptions / connections : 0;

	// Aggregate outbound backpressure across a bounded sample of the live
	// connections. `getBufferedAmount()` is one C++ call per connection; the
	// walk is capped at BACKPRESSURE_SAMPLE_CAP so a worker holding tens of
	// thousands of sockets pays a fixed per-tick cost. This is the ONLY
	// per-connection iteration the sampler performs and it never runs on the
	// publish path (uWS fans out in C++; this reads a coarse 1 Hz health
	// gauge). The fold is zero-alloc and unit-tested in isolation.
	const { maxBufferedBytes, backpressuredConnections } = foldConnectionBackpressure(
		wsConnections, BACKPRESSURE_SAMPLE_CAP, BACKPRESSURE_SAMPLE_THRESHOLD_BYTES,
		deliveryAuthorization.armed ? deliveryAuthorization.pendingBytes : null
	);
	// uWS reports every frame it sheds through `dropped`. Close that exact event
	// window independently of the bounded queue-depth walk above: a queue can
	// drain before this tick, and a dropping socket can sit beyond the walk cap.
	const { droppedFrames, droppedBytes } = takeBackpressureDropWindow(counters);
	counters.lastDroppedFrames = droppedFrames;
	counters.lastDroppedBytes = droppedBytes;

	const mem = readProcessMemory();
	// Distance to the nearest memory WALL, not arena fullness:
	// heapUsed/heapTotal reads 60-90% on an idle process because V8 keeps the
	// arena small, which made the MEMORY signal and the headline value fire on
	// a sleeping server. Each wall is measured with the quantity it kills on -
	// heapUsed against the V8 limit, rss against the cgroup limit - because
	// the kernel's OOM killer charges the whole resident set, never the JS
	// heap alone.
	const measuredHeapUsedRatio = memoryWall.measure(mem);
	const heapUsedRatio = measuredHeapUsedRatio ?? 0;
	const memoryMB = mem.rss / (1024 * 1024);
	// Both retained for the metrics hook. Resident memory is process-wide
	// (worker threads share one address space); the wall ratio's heap arm is
	// per-isolate while its rss arm is that same process-wide value, so
	// workers report identically whenever the container wall dominates.
	counters.lastHeapUsedRatio = heapUsedRatio;
	counters.lastMeasuredHeapUsedRatio = measuredHeapUsedRatio;
	counters.memoryWallPermanent = memoryWall.hasEngineLimit();
	counters.lastResidentBytes = mem.rss;

	// Kernel signals for this window. Raw `os` keeps `null` on transient read
	// failure so optional Prometheus gauges still emit NaN rather than presenting
	// a stale gauge as fresh; for pressure decisions and the snapshot, transient
	// failures retain the last known valid kernel reading and mark `stale: true`
	// so descriptor exhaustion cannot masquerade as "no pressure" and silently
	// relax an elevated posture.
	const os = osPressure.sample(thresholds.sampleIntervalMs);
	const osFailed = osPressure.lastReadFailed();
	if (osFailed.psi || osFailed.cpuThrottle) {
		reportPressureSampleFailure('os', osPressure.lastReadError() ?? new Error('OS pressure source read failed'));
	}
	const psiState = retainOnTransientFailure(os.psi, osFailed.psi, lastGoodPsi);
	lastGoodPsi = psiState.lastGood;
	const cpuState = retainOnTransientFailure(os.cpuThrottle, osFailed.cpuThrottle, lastGoodCpuThrottle);
	lastGoodCpuThrottle = cpuState.lastGood;
	const sampleStale = mem.stale || memoryWall.lastReadStale() || psiState.stale || cpuState.stale;
	/** @type {{ heapUsedRatio: number, publishRate: number, subscriberRatio: number, psiCpuSome10?: number, psiMemoryFull10?: number, psiIoFull10?: number, cpuThrottledRatio?: number }} */
	const sampleReadings = { heapUsedRatio, publishRate, subscriberRatio };
	if (psiState.value !== null) {
		sampleReadings.psiCpuSome10 = psiState.value.cpuSome10;
		sampleReadings.psiMemoryFull10 = psiState.value.memoryFull10;
		sampleReadings.psiIoFull10 = psiState.value.ioFull10;
	}
	if (cpuState.value !== null) {
		sampleReadings.cpuThrottledRatio = cpuState.value.throttledRatio;
	}

	// Drain per-topic counters into per-second rates. The pure helper
	// reads but does not mutate; we clear the source map after to start
	// the next window fresh.
	const { topPublishers, overThreshold, rates } = computeTopPublishers(
		topicPublishStats, interval, thresholds
	);
	topicPublishStats.clear();
	publishWindowOpenedAt = monotonicNow();
	// The per-topic lookup for this window, swapped in whole with the other
	// snapshot fields below so a reader never mixes two windows.
	const rateTable = buildPublishRateTable(rates);

	const reason = computePressureReason(sampleReadings, thresholds);
	counters.lastBasePressureReason = reason;
	// Layer the protection posture's CAPACITY reason on top of the pure
	// pressure reason. When no posture is engaged this is byte-identical to
	// the base reason. The level read here is the one the gate enforced during
	// the window just measured; the posture advances for the NEXT sample below.
	const effectiveReason = counters.activePosture !== null
		? applyCapacityReason(reason, counters.activePosture.level)
		: reason;

	// Fold a worker-global 0..1 saturation scalar into `value`. Each active
	// threshold contributes its sample's distance toward the threshold
	// (worst-of), clamped to 0..1; a fully healthy worker reads 0. The
	// connection-weighted send-gate backlog reported during this window is folded
	// in worst-of too, so a fleet experiencing permit starvation lifts the worker
	// value while one lying client on a multi-connection worker contributes at
	// most 1 / connections. The peak is then decayed so a spike fades across ticks.
	const windowLeaseSaturation = leaseWorkerSaturation(counters.leaseSaturationWindowSum, connections);
	if (windowLeaseSaturation > counters.leaseSaturationPeak) {
		counters.leaseSaturationPeak = windowLeaseSaturation;
	}
	counters.leaseSaturationWindowSum = 0;
	counters.leaseSaturationTick++;
	const value = samplePressureValue(
		sampleReadings,
		thresholds,
		counters.leaseSaturationPeak
	);
	counters.leaseSaturationPeak *= 0.5;

	const previousReason = pressureSnapshot.reason;
	const transitioned = effectiveReason !== previousReason;
	pressureSnapshot.stale = sampleStale;
	pressureSnapshot.value = value;
	pressureSnapshot.subscriberRatio = subscriberRatio;
	pressureSnapshot.publishRate = publishRate;
	pressureSnapshot.memoryMB = memoryMB;
	pressureSnapshot.reason = effectiveReason;
	pressureSnapshot.active = effectiveReason !== 'NONE';
	pressureSnapshot.topPublishers = topPublishers;
	publishRateWindow.fallback = rateTable.fallback;
	publishRateWindow.rates = rateTable.rates;
	// Aggregate outbound-queue telemetry from the bounded walk above. maxBufferedBytes
	// is the worst per-connection queue depth seen this tick (compare against
	// maxBackpressure, 1 MB default, to gauge headroom before uWS sheds);
	// backpressuredConnections is how many sampled sockets are holding a
	// notable queue. Both read 0 in the healthy steady state.
	pressureSnapshot.maxBufferedBytes = maxBufferedBytes;
	pressureSnapshot.backpressuredConnections = backpressuredConnections;
	pressureSnapshot.droppedFrames = droppedFrames;
	pressureSnapshot.droppedBytes = droppedBytes;
	// Publish-egress figures for the window just closed, drained exactly like
	// the publish count above: read into the snapshot, then zeroed so the next
	// window starts fresh. One stable nested object, mutated in place.
	pressureSnapshot.egress.deliveries = counters.egressDeliveriesWindow;
	pressureSnapshot.egress.bytes = counters.egressBytesWindow;
	pressureSnapshot.egress.refusedTopic = counters.egressRefusedTopicWindow;
	pressureSnapshot.egress.refusedTenant = counters.egressRefusedTenantWindow;
	counters.egressDeliveriesWindow = 0;
	counters.egressBytesWindow = 0;
	counters.egressRefusedTopicWindow = 0;
	counters.egressRefusedTenantWindow = 0;
	// Kernel readings ride the snapshot (platform.pressure / introspect /
	// the posture export) as small stable objects; null when unavailable, or
	// retained from the last valid tick with `stale: true` on transient failure.
	pressureSnapshot.psi = psiState.value;
	pressureSnapshot.cpuThrottle = cpuState.value;

	// Advance the posture once per sample, AFTER folding the snapshot - the
	// level just read drove this sample's reason; the tick decides the next.
	// Rides the existing pressure timer, so no new timer is introduced. The
	// posture must read the BASE pressure signal, not the CAPACITY-layered one:
	// once the level is engaged, `effectiveReason` is forced to CAPACITY every
	// sample, so feeding the layered activity back would mean the relaxation
	// dwell never sees a calm sample and the level could never relax. The base
	// `reason` is the true load signal that drives both directions.
	if (counters.activePosture !== null) counters.activePosture.tick({ active: reason !== 'NONE' });

	// Stamp the fold as complete BEFORE the hook publishes it, so the freshness
	// gauge dates the sample it is exported with rather than the previous one.
	counters.lastSampleWallMs = now();
	// The same stamp on the snapshot itself. Every numeric field folded above
	// starts at 0 and stays 0 on an idle worker, so nothing in the shape told a
	// reader whether it holds measurements or the initial placeholder; this
	// does, generically, without them inventing a per-field impossibility rule
	// like "rss can never be 0". It also dates the reading, so a consumer sees a
	// wedged sampler the same way the freshness gauge's alert does.
	pressureSnapshot.sampledAt = counters.lastSampleWallMs;

	// Sample the admission gauges on the same cadence. Null unless a metrics
	// registry is configured, so the zero-config sampler is unchanged.
	if (counters.metricsSampleHook !== null) {
		counters.metricsSampleHook({
			transition: transitioned ? { from: previousReason, to: effectiveReason } : null,
			os
		});
	}

	// Push the posture line to export subscribers on the same cadence (the
	// 1 Hz heartbeat is the export contract: silence means the adapter is
	// gone). Null unless a posture export is configured.
	if (counters.postureExportHook !== null) counters.postureExportHook();

	if (transitioned) {
		// Iterate a snapshot, not the live Set: a listener that registers
		// another listener from inside its callback would otherwise extend
		// this sweep and run the newcomer against a transition it never saw
		// begin. Allocation only on transitions, which are rare.
		for (const cb of [...pressureListeners]) {
			// This runs on the 1 Hz timer: a user callback error must come out
			// as one structured event, never as an exception or a rejection
			// that escapes the interval and kills the worker.
			const failed = (/** @type {unknown} */ err) => {
				emitOperationalEvent({
					source: 'svelte-adapter-uws',
					component: 'runtime.pressure',
					event: 'pressure.listener-failed',
					severity: 'error',
					dataClass: 'application',
					message: 'A pressure listener failed.',
					attributes: { error: diagnosticError(err) }
				});
			};
			try { containRejection(cb(pressureSnapshot), failed); } catch (err) { failed(err); }
		}
	}

	if (overThreshold.length > 0) {
		if (publishRateListeners.size > 0) {
			// Snapshot for the same reason as the pressure sweep above.
			for (const cb of [...publishRateListeners]) {
				const failed = (/** @type {unknown} */ err) => {
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.pressure',
						event: 'pressure.publish-rate-listener-failed',
						severity: 'error',
						dataClass: 'application',
						message: 'A publish-rate listener failed.',
						attributes: { error: diagnosticError(err) }
					});
				};
				try { containRejection(cb(overThreshold), failed); } catch (err) { failed(err); }
			}
		} else {
			// Default: throttled console.warn per topic so a sustained
			// runaway does not flood the log. Suppressed entirely when
			// the user has registered an onPublishRate callback - they
			// own the surface at that point.
			const t = now();
			for (const e of overThreshold) {
				const last = lastPublishWarnAt.get(e.topic) || 0;
				if (t - last < 60_000) continue;
				// FIFO-evict the oldest entry once at cap. Pure dedup
				// state, so dropping the oldest just resets the warn
				// throttle for that topic on its next over-threshold
				// publish - no correctness impact.
				if (lastPublishWarnAt.size >= PUBLISH_WARN_DEDUP_MAX && !lastPublishWarnAt.has(e.topic)) {
					const oldest = lastPublishWarnAt.keys().next().value;
					if (oldest !== undefined) lastPublishWarnAt.delete(oldest);
				}
				lastPublishWarnAt.set(e.topic, t);
				emitOperationalEvent({
					source: 'svelte-adapter-uws',
					component: 'runtime.pressure',
					event: 'pressure.runaway-publisher',
					severity: 'warn',
					dataClass: 'pseudonymous',
					message: 'A publisher crossed a configured per-topic pressure threshold.',
					attributes: {
						topic: privateValueMetadata(e.topic, 'topic'),
						messagesPerSec: Math.round(e.messagesPerSec),
						bytesPerSec: Math.round(e.bytesPerSec),
						deliveriesPerSec: Math.round(e.deliveriesPerSec),
						help: 'https://svti.me/pressure'
					}
				});
			}
		}
	}
}

/**
 * Size the next send-gate window for an opted-in connection. Derived from the
 * same inputs that drive pressure: heap headroom and subscriber load narrow
 * the window so a tightening worker hands out smaller windows. Zero-config
 * defaults; never user exposed. Always floors to a window large enough that a
 * connection makes forward progress.
 *
 * The heap reading is the 1 Hz sampler's cached ratio, never a live
 * `process.memoryUsage()`: this runs per inbound `request-n` frame, so a
 * syscall here would sit on the replenish hot path, and a live read would
 * make grant sizes depend on the host heap while every other input under the
 * sim is virtualized through the deterministic seam. Before the first sample
 * the cache reads 0 and the full base window is handed out - the healthy
 * default.
 *
 * Each connection's contribution to the worker-wide average is capped at
 * `LEASE_SUB_CONTRIBUTION_CAP` via `counters.excessSubscriptions` in O(1), so
 * one subscriber-heavy outlier cannot collapse every healthy peer's window to
 * the floor; when `ws` is supplied, the requesting connection's own
 * subscription count still narrows its own window if higher.
 *
 * @param {any} [ws]
 * @returns {{ count: number, ttlMs: number }}
 */
export function grantSizeFor(ws) {
	const heapRatio = counters.lastHeapUsedRatio;
	const conns = wsConnections.size || 1;
	const cappedSubs = counters.totalSubscriptions > counters.excessSubscriptions
		? counters.totalSubscriptions - counters.excessSubscriptions
		: 0;
	let subRatio = cappedSubs / conns;
	if (ws !== undefined && ws !== null) {
		try {
			const subs = ws.getUserData?.()?.[WS_SUBSCRIPTIONS];
			if (subs instanceof Set) subRatio = Math.max(subRatio, subs.size);
		} catch { /* closed socket falls back to worker ratio */ }
	}
	const count = leaseGrantSize({ heapRatio, subscriberRatio: subRatio });
	return { count, ttlMs: DEFAULT_GRANT.ttlMs };
}

/**
 * Merge user-supplied pressure options on top of the safe defaults. Each
 * threshold accepts `false` to disable that signal. A `null` (or undefined)
 * value is ABSENT and keeps the default: a JSON round trip writes an unset
 * option as null, and a spread that let null replace a numeric default would
 * hand the comparators a threshold that coerces to 0 - `sample >= null` is
 * true on every sample, a signal permanently on while the worker is healthy.
 * `sampleIntervalMs` that is not a number >= 100 is replaced by the default
 * cadence to avoid pathological tight-loop sampling.
 *
 * @param {{ memoryHeapUsedRatio?: number | false, publishRatePerSec?: number | false, subscriberRatio?: number | false, sampleIntervalMs?: number, topicPublishRatePerSec?: number | false, topicPublishBytesPerSec?: number | false } | undefined} opts
 */
export function resolvePressureThresholds(opts) {
	const merged = { ...DEFAULT_PRESSURE_THRESHOLDS };
	if (opts && typeof opts === 'object') {
		for (const key of Object.keys(opts)) {
			const value = opts[key];
			if (value === undefined || value === null) continue;
			merged[key] = value;
		}
	}
	if (typeof merged.sampleIntervalMs !== 'number' || merged.sampleIntervalMs < 100) {
		merged.sampleIntervalMs = DEFAULT_PRESSURE_THRESHOLDS.sampleIntervalMs;
	}
	return merged;
}

/**
 * Update the OS pressure sampler's probed sources when a metrics registry is
 * attached at runtime after `startPressureSampling` has already begun.
 *
 * @param {Parameters<typeof startPressureSampling>[1]} sources
 */
export function setOsPressureSources(sources) {
	if (sources !== undefined && sources !== null) {
		osPressure = createOsPressureSampler({ sources, readFile: sources.readFile, readStat: sources.readStat });
	}
}

/**
 * Start the 1 Hz pressure sampler. Idempotent: a second call replaces the
 * existing timer with a new one using the supplied thresholds.
 *
 * @param {Parameters<typeof resolvePressureThresholds>[0]} opts
 * @param {{ psi: boolean | null, cpuThrottle: boolean | null, readFile?: (path: string) => string, readStat?: (path: string) => { content: string, dev: number | bigint, ino: number | bigint } } | undefined} sources
 *   Availability already established while optional metric instruments were
 *   registered. Passing it prevents a transient first timer read from
 *   overturning that successful probe forever. `readFile` rides along for the
 *   same reason the deterministic seam injects clocks and timers: the kernel
 *   sources are files, and a caller that supplies both availability and the
 *   reader can drive the whole sampling chain on a host that has neither
 *   /proc/pressure nor a cgroup. The boot path never sets it.
 */
export function startPressureSampling(opts, sources) {
	const thresholds = resolvePressureThresholds(opts);
	if (pressureTimer) clearIntervalTimer(pressureTimer);
	if (sources !== undefined) {
		osPressure = createOsPressureSampler({ sources, readFile: sources.readFile, readStat: sources.readStat });
		lastGoodPsi = null;
		lastGoodCpuThrottle = null;
	}
	publishWindowOpenedAt = monotonicNow();
	pressureTimer = setIntervalTimer(() => {
		try {
			samplePressure(thresholds);
		} catch (err) {
			reportPressureSampleFailure('tick', err);
		}
	}, thresholds.sampleIntervalMs);
	if (typeof pressureTimer.unref === 'function') pressureTimer.unref();
}

export function stopPressureSampling() {
	if (pressureTimer) {
		clearIntervalTimer(pressureTimer);
		pressureTimer = null;
	}
	lastGoodMemory = null;
	lastGoodPsi = null;
	lastGoodCpuThrottle = null;
	lastSampleErrorWarnAt.memory = null;
	lastSampleErrorWarnAt.os = null;
	lastSampleErrorWarnAt.tick = null;
}
