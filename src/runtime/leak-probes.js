// Probe factories for the resource-leak harness, plus the optional in-process
// growth auditor that rides a slow unref'd timer. Split out of leak-detect.js so
// that module stays a pure, dependency-free kernel: THIS module is the one that
// closes over live state (Map/Set sizes) and reaches the runtime seam for its
// timer. It mirrors audit-snapshot.js's posture - close over the live
// collections, read them once, bounded - against the trend kernel instead of the
// point-in-time predicates.
//
// EXCLUSION LIST (read before adding a probe). The trend kernel flags a series
// that grows monotonically, so it MUST only ever be fed a size that is expected
// to return to a baseline as connections come and go. NEVER probe a
// monotonic-by-DESIGN value, or the harness self-fires on healthy state:
//   - allocWireId's per-connection `next` counter (wire.js): increments forever.
//   - counters.nextRequestRef (handler/state.js): monotonic request-ref source.
//   - the VALUES inside topicSeqs / maxSeenSeq: per-topic broadcast sequence
//     numbers that only ever climb.
// The rule of thumb is baked into structuralResourceProbes: it reads a
// collection's `.size` (or a caller-supplied read function), never a stored
// counter value. topicSeqs.SIZE (topic cardinality) is a legitimate probe;
// topicSeqs's stored seq numbers are not.

import v8 from 'node:v8';
import { now, randomFloat, setIntervalTimer, clearIntervalTimer } from './runtime.js';
import { createResourceTracker } from './leak-detect.js';

/**
 * Build a structural probe list over live collections. Each source is either a
 * Map/Set (probed by `.size`) or a `() => number` read function (for a derived
 * size, e.g. a sum across connections). Deterministic: `.size` and the caller's
 * read are pure reads of in-memory structure, so the same live state yields the
 * same numbers - safe to feed the reproducer gate.
 *
 * @param {Record<string, { size?: number } | (() => number)>} sources
 * @returns {Array<{ name: string, read: () => number }>}
 */
export function structuralResourceProbes(sources) {
	/** @type {Array<{ name: string, read: () => number }>} */
	const probes = [];
	if (!sources || typeof sources !== 'object') return probes;
	for (const name of Object.keys(sources)) {
		const src = sources[name];
		if (typeof src === 'function') {
			probes.push({ name, read: () => Number(src()) || 0 });
		} else {
			// A Map / Set / anything exposing a numeric `.size`.
			probes.push({ name, read: () => (src && typeof src.size === 'number' ? src.size : 0) });
		}
	}
	return probes;
}

/** Length of an internal active-handle/request array, or 0 when unavailable. */
function activeCount(method) {
	const fn = typeof process !== 'undefined' ? process[method] : undefined;
	if (typeof fn !== 'function') return 0;
	try {
		const arr = fn.call(process);
		return Array.isArray(arr) ? arr.length : 0;
	} catch {
		return 0;
	}
}

/**
 * Build a process-level probe list: heap / rss / external / arrayBuffers plus
 * active libuv handle and request counts. These readings are NON-DETERMINISTIC
 * (GC timing, allocator behaviour), so they are for the standalone real-server
 * harness ONLY - never fed into the simulator's reproducer gate. Pass
 * `{ forceGc: true }` (with node --expose-gc) to settle the heap before each
 * memory read so a transient allocation is not mistaken for a leak.
 *
 * @param {{ forceGc?: boolean }} [opts]
 * @returns {Array<{ name: string, read: () => number }>}
 */
export function processResourceProbes(opts = {}) {
	const forceGc = opts.forceGc === true;
	const lastGood = { heapUsed: 0, rss: 0, external: 0, arrayBuffers: 0 };
	const hasGood = { heapUsed: false, rss: false, external: false, arrayBuffers: false };
	const fallbackMem = (field) => {
		try {
			const stats = v8.getHeapStatistics();
			const heapUsed = Number.isFinite(stats?.used_heap_size) && stats.used_heap_size >= 0 ? stats.used_heap_size : 0;
			const external = Number.isFinite(stats?.external_memory) && stats.external_memory >= 0 ? stats.external_memory : 0;
			if (field === 'heapUsed') return heapUsed || lastGood.heapUsed;
			if (field === 'external') return external || lastGood.external;
			if (field === 'rss') {
				const totalHeap = Number.isFinite(stats?.total_heap_size) && stats.total_heap_size >= 0 ? stats.total_heap_size : 0;
				const heapFloor = Math.max(heapUsed, totalHeap) + external;
				return hasGood.rss ? Math.max(lastGood.rss, heapFloor) : heapFloor;
			}
		} catch {
			// Fall through to last known reading.
		}
		return lastGood[field];
	};
	const readMem = (field) => () => {
		if (forceGc && typeof globalThis.gc === 'function') globalThis.gc();
		try {
			const value = process.memoryUsage()[field];
			const valid = field === 'rss'
				? (Number.isFinite(value) && value > 0)
				: (Number.isFinite(value) && value >= 0);
			if (valid) {
				lastGood[field] = value;
				hasGood[field] = true;
				return value;
			}
		} catch {
			// On Linux, process.memoryUsage() opens /proc/self/statm and throws
			// EMFILE under descriptor exhaustion. Fall back to in-process V8
			// heap statistics (zero FDs) or the last known reading so a probe
			// timer never crashes the worker.
		}
		return fallbackMem(field);
	};
	return [
		{ name: 'heapUsed', read: readMem('heapUsed') },
		{ name: 'rss', read: readMem('rss') },
		{ name: 'external', read: readMem('external') },
		{ name: 'arrayBuffers', read: readMem('arrayBuffers') },
		{ name: 'activeHandles', read: () => activeCount('_getActiveHandles') },
		{ name: 'activeRequests', read: () => activeCount('_getActiveRequests') }
	];
}

function wrapSafeProbe(probe) {
	if (!probe || typeof probe.name !== 'string' || typeof probe.read !== 'function') return probe;
	let lastValue = 0;
	return {
		name: probe.name,
		read() {
			try {
				const value = Number(probe.read());
				if (Number.isFinite(value)) {
					lastValue = value;
					return value;
				}
			} catch {
				// Observe-only: hold the last known value so sibling probes stay
				// synchronized and trend analysis keeps running on healthy series.
			}
			return lastValue;
		}
	};
}

function wrapSafeProbes(probes) {
	if (Array.isArray(probes)) return probes.map(wrapSafeProbe);
	if (probes && typeof probes === 'object') {
		/** @type {Record<string, () => number>} */
		const wrapped = {};
		for (const name of Object.keys(probes)) {
			const read = probes[name];
			if (typeof read !== 'function') {
				wrapped[name] = read;
				continue;
			}
			let lastValue = 0;
			wrapped[name] = () => {
				try {
					const value = Number(read());
					if (Number.isFinite(value)) {
						lastValue = value;
						return value;
					}
				} catch {
					// Observe-only: hold the last known value so sibling probes stay synchronized.
				}
				return lastValue;
			};
		}
		return wrapped;
	}
	return probes;
}

const DEFAULT_AUDIT_INTERVAL_MS = 30000;
const DEFAULT_WINDOW = 20;
const DEFAULT_JITTER_MS = 1000;

/**
 * Optional in-process resource-growth auditor. Mirrors createConsistencyAuditor's
 * shape (runOnce / start / stop / unref'd jittered timer) but drives the TREND
 * kernel over a bounded trailing window instead of the point-in-time predicates.
 *
 * OBSERVE-ONLY by contract: a suspected trend increments a metric (via `metrics`)
 * and/or calls `onGrowth(report)`; it NEVER throws and NEVER terminates. It is
 * meant to be opt-in (interval 0 = never installed) because a trend signal is
 * inherently probabilistic - the always-on structural guard is the deterministic
 * simulator, not production.
 *
 * @param {object} config
 * @param {Array<{ name: string, read: () => number }>} config.probes
 * @param {number} [config.intervalMs] tick cadence (default 30000).
 * @param {number} [config.window] trailing samples kept + analyzed (default 20).
 * @param {number} [config.jitterMs] max random jitter added per tick (default 1000).
 * @param {(report: import('./leak-detect.js').GrowthReport) => void} [config.onGrowth]
 *   called once per suspected series each tick (observe-only).
 * @param {{ inc?: (labels?: object) => void }} [config.metrics] optional counter;
 *   `.inc({ resource })` fires per suspected series.
 * @param {import('./leak-detect.js').GrowthOptions} [config.analyze] kernel opts.
 * @returns {{ start(): void, stop(): void, runOnce(): void, stats: { ticks: number, samples: number, suspected: number } }}
 */
export function createResourceGrowthAuditor(config = {}) {
	const probes = config.probes || [];
	const intervalMs = config.intervalMs ?? DEFAULT_AUDIT_INTERVAL_MS;
	const windowSize = config.window ?? DEFAULT_WINDOW;
	const jitterMs = config.jitterMs ?? DEFAULT_JITTER_MS;
	const onGrowth = typeof config.onGrowth === 'function' ? config.onGrowth : null;
	let metrics = config.metrics && typeof config.metrics.inc === 'function' ? config.metrics : null;
	// Default the minimum window to the smaller of the shipped kernel default and
	// the trailing window, so the auditor can flag before the window has filled to
	// its cap but never on a one- or two-sample fluke.
	const analyzeOpts = config.analyze || { minSamples: Math.min(8, windowSize) };

	const tracker = createResourceTracker(wrapSafeProbes(probes), { maxSamples: windowSize });
	const stats = { ticks: 0, samples: 0, suspected: 0 };

	let timer = null;
	let nextTickAt = 0;

	function runOnce() {
		stats.ticks++;
		try {
			tracker.sample();
		} catch {
			return;
		}
		stats.samples++;
		const { leaks } = tracker.analyze(analyzeOpts);
		for (const report of leaks) {
			stats.suspected++;
			if (metrics) {
				try { metrics.inc({ resource: report.name }); } catch { /* observe-only: never throw */ }
			}
			if (onGrowth) {
				try { onGrowth(report); } catch { /* observe-only: never throw */ }
			}
		}
	}

	function start() {
		if (timer) return;
		nextTickAt = now() + intervalMs + Math.floor(randomFloat() * jitterMs);
		// A short fixed poll gates against the jittered target so each tick's jitter
		// is independent without re-arming a fresh timer per fire. Unref'd, so it
		// never holds the event loop open.
		timer = setIntervalTimer(() => {
			if (now() < nextTickAt) return;
			runOnce();
			nextTickAt = now() + intervalMs + Math.floor(randomFloat() * jitterMs);
		}, Math.min(1000, intervalMs));
		if (timer && typeof timer.unref === 'function') timer.unref();
	}

	function stop() {
		if (!timer) return;
		clearIntervalTimer(timer);
		timer = null;
	}

	return {
		start,
		stop,
		runOnce,
		setMetrics(next) {
			metrics = next && typeof next.inc === 'function' ? next : null;
		},
		get stats() { return stats; }
	};
}
