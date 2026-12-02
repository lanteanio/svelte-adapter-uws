/**
 * Service cgroup PSI and CPU-quota throttling, sampled outside frame paths.
 * Quota counters belong to their hierarchy and inode; replacing a group or
 * moving the process starts a new delta baseline. Ancestor quotas overlap,
 * so the reported throttle ratio is their maximum, never their sum.
 *
 * Membership reads can wait on the kernel's cgroup lock. Like the memory-wall
 * sampler, discovery refreshes every 60 samples, and immediately when a known
 * source disappears or a sampled CPU counter's inode changes. A move that leaves the old files in
 * place is followed within that bound. Quotas and pressure files are reread on
 * every sample. No host-wide PSI or fixed root cpu.stat substitutes for a service.
 *
 * The caller supplies the interval; there are no clocks, timers or random draws.
 */
import { readFileSync, openSync, closeSync, fstatSync } from 'node:fs';
import { resolveCgroupScope } from './cgroup.js';

export const OS_SCOPE_EVERY = 60;
const MAX_SOURCE_BYTES = 1024 * 1024;
const SELF_CGROUP = '/proc/self/cgroup';
const MOUNTINFO = '/proc/self/mountinfo';

function isConfirmedAbsence(error) {
	const code = error?.code ?? String(error?.message ?? error).split(/[:\s]/, 1)[0];
	return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'ENOTSUP';
}

function readText(path) {
	const text = readFileSync(path, 'utf8');
	if (text.length > MAX_SOURCE_BYTES) throw new Error('Cgroup source exceeds the read bound');
	return text;
}

/** Read counters and identity from the same open file, even during replacement. */
function readStatFile(path) {
	const fd = openSync(path, 'r');
	try {
		const identity = fstatSync(fd, { bigint: true });
		return { content: readText(fd), dev: identity.dev, ino: identity.ino };
	} finally { closeSync(fd); }
}

function discover(readFile) {
	const membership = readFile(SELF_CGROUP);
	const mounts = readFile(MOUNTINFO);
	const psi = resolveCgroupScope(membership, mounts);
	const cpu = resolveCgroupScope(membership, mounts, 'cpu');
	return { psi, cpu, identity: membership + '\0' + JSON.stringify([psi, cpu]) };
}

function readServicePsi(scope, readFile) {
	if (!scope) return { value: null, failed: false, error: null };
	try {
		// The host hierarchy root has no events file; a private namespace's
		// service root does, even if its visible path is simply '/'.
		if (scope.directory === scope.mount) readFile(scope.directory + '/cgroup.events');
		const cpu = readFile(scope.directory + '/cpu.pressure');
		const memory = readFile(scope.directory + '/memory.pressure');
		const io = readFile(scope.directory + '/io.pressure');
		if (!/^some\s+avg10=[0-9.]+/m.test(cpu) || !/^full\s+avg10=[0-9.]+/m.test(memory) || !/^full\s+avg10=[0-9.]+/m.test(io)) {
			return { value: null, failed: false, error: null };
		}
		return {
			value: { cpuSome10: parsePsi(cpu).some10, memoryFull10: parsePsi(memory).full10, ioFull10: parsePsi(io).full10 },
			failed: false,
			error: null
		};
	} catch (error) {
		return { value: null, failed: !isConfirmedAbsence(error), error };
	}
}

/**
 * Apply fail-safe retention to one kernel pressure signal across transient
 * read failures (for example `EMFILE` during descriptor exhaustion or `EIO`).
 *
 * - A fresh non-null reading updates `lastGood` and clears staleness.
 * - A transient failure (`failed === true`) retains `lastGood` instead of
 *   collapsing to `null` ("no pressure") and marks the signal stale, so an
 *   elevated protection posture cannot silently relax while reads fail.
 * - A confirmed absence (`current === null && !failed`, such as `ENOENT`, an
 *   unlimited quota `max`, or a disabled source) clears `lastGood` and is not
 *   marked stale.
 *
 * Pure: no I/O, no clocks.
 *
 * @template T
 * @param {T | null} current
 * @param {boolean} failed
 * @param {T | null} lastGood
 * @returns {{ value: T | null, lastGood: T | null, stale: boolean }}
 */
export function retainOnTransientFailure(current, failed, lastGood) {
	if (current !== null) return { value: current, lastGood: current, stale: false };
	if (failed) return { value: lastGood, lastGood, stale: true };
	return { value: null, lastGood: null, stale: false };
}

function quotaState(content, unified) {
	const text = String(content).trim();
	if (unified) {
		const match = /^(max|[0-9]+)\s+([0-9]+)$/.exec(text);
		if (!match || Number(match[2]) <= 0) return null;
		return match[1] === 'max' ? false : Number(match[1]) > 0 ? true : null;
	}
	if (text === '-1') return false;
	return /^[0-9]+$/.test(text) && Number(text) > 0 ? true : null;
}

/**
 * Publish the low-cardinality incident timeline and the optional kernel
 * readings for one completed pressure sample. A transient source failure
 * writes NaN deliberately: leaving the previous value untouched while the
 * generic sample timestamp advances makes a stale reading look current.
 *
 * @param {{ transition: { from: string, to: string } | null, os: { psi: { cpuSome10: number, memoryFull10: number, ioFull10: number } | null, cpuThrottle: { throttledRatio: number } | null } }} telemetry
 * @param {{ reasonTransitions?: any, psiCpuSome?: any, psiMemoryFull?: any, psiIoFull?: any, cpuThrottled?: any }} instruments
 */
export function emitPressureMetricTelemetry(telemetry, instruments) {
	if (telemetry.transition !== null) {
		instruments.reasonTransitions?.inc({
			from: telemetry.transition.from,
			to: telemetry.transition.to
		});
	}
	if (telemetry.os.psi === null) {
		instruments.psiCpuSome?.set(NaN);
		instruments.psiMemoryFull?.set(NaN);
		instruments.psiIoFull?.set(NaN);
	} else {
		instruments.psiCpuSome?.set(telemetry.os.psi.cpuSome10);
		instruments.psiMemoryFull?.set(telemetry.os.psi.memoryFull10);
		instruments.psiIoFull?.set(telemetry.os.psi.ioFull10);
	}
	if (telemetry.os.cpuThrottle === null) instruments.cpuThrottled?.set(NaN);
	else instruments.cpuThrottled?.set(telemetry.os.cpuThrottle.throttledRatio);
}

/**
 * Parse one PSI file. Returns the avg10 percentages for the `some` and
 * `full` lines (older kernels omit `full` for cpu - reads as 0).
 *
 * @param {string} content
 * @returns {{ some10: number, full10: number }}
 */
export function parsePsi(content) {
	let some10 = 0;
	let full10 = 0;
	for (const line of String(content).split('\n')) {
		const m = /^(some|full)\s+avg10=([0-9.]+)/.exec(line);
		if (!m) continue;
		const v = parseFloat(m[2]);
		if (!Number.isFinite(v)) continue;
		if (m[1] === 'some') some10 = v; else full10 = v;
	}
	return { some10, full10 };
}

/**
 * Parse a cgroup cpu.stat file. Normalizes v1 (`throttled_time`,
 * nanoseconds) and v2 (`throttled_usec`, microseconds) to microseconds.
 * Returns null when the file carries no throttling fields at all (an
 * unlimited cgroup still reports zeros - that parses fine).
 *
 * @param {string} content
 * @returns {{ nrThrottled: number, throttledUsec: number } | null}
 */
export function parseCpuStat(content) {
	let nrThrottled = null;
	let throttledUsec = null;
	for (const line of String(content).split('\n')) {
		const m = /^(nr_throttled|throttled_usec|throttled_time)\s+(\d+)/.exec(line);
		if (!m) continue;
		const v = Number(m[2]);
		if (!Number.isFinite(v)) continue;
		if (m[1] === 'nr_throttled') nrThrottled = v;
		else if (m[1] === 'throttled_usec') throttledUsec = v;
		else throttledUsec = v / 1000; // throttled_time is nanoseconds (v1)
	}
	if (nrThrottled === null && throttledUsec === null) return null;
	return { nrThrottled: nrThrottled ?? 0, throttledUsec: throttledUsec ?? 0 };
}

/**
 * Probe optional gauges before the registry is installed. A visible hierarchy
 * can gain a controller or quota later, so missing service files remain unknown.
 * Only an absent discovery interface confirms the zero-read disabled state.
 *
 * @param {{ readFile?: (path: string) => string, readStat?: (path: string) => { content: string, dev: number | bigint, ino: number | bigint } }} [deps]
 * @returns {{ psi: boolean | null, cpuThrottle: boolean | null }}
 */
export function probeOsPressureSources(deps) {
	const readFile = deps?.readFile ?? readText;
	const readStat = deps?.readStat ?? readStatFile;
	let scope;
	try { scope = discover(readFile); }
	catch (error) {
		const available = isConfirmedAbsence(error) ? false : null;
		return { psi: available, cpuThrottle: available };
	}
	const psi = readServicePsi(scope.psi, readFile).value === null ? null : true;
	let cpuThrottle = null;
	for (const directory of scope.cpu?.ancestors ?? []) {
		try {
			const quota = readFile(directory + (scope.cpu.unified ? '/cpu.max' : '/cpu.cfs_quota_us'));
			if (quotaState(quota, scope.cpu.unified) === null) continue;
			if (parseCpuStat(readStat(directory + '/cpu.stat').content) !== null) { cpuThrottle = true; break; }
		} catch { /* The next sample retries an unavailable controller. */ }
	}
	return { psi, cpuThrottle };
}

/**
 * Stateful service sampler. First samples and changed counter identities report
 * a zero delta; unavailable or incomplete readings are null. An unavailable
 * sample discards its baseline, so recovery cannot divide several windows by one.
 *
 * @param {{
 *   readFile?: (path: string) => string,
 *   readStat?: (path: string) => { content: string, dev: number | bigint, ino: number | bigint },
 *   sources?: { psi: boolean | null, cpuThrottle: boolean | null }
 * }} [deps]
 */
export function createOsPressureSampler(deps) {
	const readFile = deps?.readFile ?? readText;
	const readStat = deps?.readStat ?? readStatFile;
	const psiEnabled = deps?.sources?.psi !== false;
	const cpuEnabled = deps?.sources?.cpuThrottle !== false;
	const confirmed = deps?.sources?.psi === true || deps?.sources?.cpuThrottle === true;
	let disabled = !psiEnabled && !cpuEnabled;
	let scope = null;
	let discovered = false;
	let sinceDiscovery = OS_SCOPE_EVERY;
	let baselines = new Map();
	const seen = new Set();
	let lastFailed = { psi: false, cpuThrottle: false };
	/** @type {unknown} */
	let lastError = null;

	function refresh() {
		try {
			const next = discover(readFile);
			if (scope?.identity !== next.identity) { baselines.clear(); seen.clear(); }
			scope = next;
			discovered = true;
			sinceDiscovery = 0;
			return { ok: true, transient: false, error: null };
		} catch (error) {
			baselines.clear();
			scope = null;
			const absent = isConfirmedAbsence(error);
			if (!discovered && !confirmed && absent) disabled = true;
			return { ok: false, transient: !absent, error };
		}
	}

	function collect(intervalMs) {
		let changed = false;
		const read = path => {
			try { const value = readFile(path); seen.add(path); return value; }
			catch (error) { if (seen.has(path) && isConfirmedAbsence(error)) { seen.delete(path); changed = true; } throw error; }
		};
		const psiResult = psiEnabled ? readServicePsi(scope.psi, read) : { value: null, failed: false, error: null };
		const psi = psiResult.value;
		const psiFailed = psiResult.failed;
		let readErr = psiResult.failed ? psiResult.error : null;
		const next = new Map();
		let cpuThrottle = null;
		let incomplete = false;
		let cpuFailed = false;
		if (cpuEnabled && scope.cpu) for (const directory of scope.cpu.ancestors) {
			const quotaPath = directory + (scope.cpu.unified ? '/cpu.max' : '/cpu.cfs_quota_us');
			let quota;
			try { quota = quotaState(read(quotaPath), scope.cpu.unified); }
			catch (error) {
				if (!isConfirmedAbsence(error)) {
					incomplete = true;
					cpuFailed = true;
					if (readErr === null) readErr = error;
				}
				continue;
			}
			if (quota === false) continue;
			if (quota === null) { incomplete = true; continue; }
			const path = directory + '/cpu.stat';
			try {
				const file = readStat(path);
				seen.add(path);
				const counters = parseCpuStat(file.content);
				if (!counters) { incomplete = true; continue; }
				const identity = String(file.dev) + ':' + String(file.ino);
				const before = baselines.get(path);
				let reading = { throttledRatio: 0, nrThrottledDelta: 0 };
				if (before && before.identity !== identity) changed = true;
				if (before && before.identity === identity && intervalMs > 0 &&
					counters.throttledUsec >= before.counters.throttledUsec && counters.nrThrottled >= before.counters.nrThrottled) {
					reading = {
						throttledRatio: Math.min(1, (counters.throttledUsec - before.counters.throttledUsec) / (intervalMs * 1000)),
						nrThrottledDelta: counters.nrThrottled - before.counters.nrThrottled
					};
				}
				next.set(path, { identity, counters });
				if (cpuThrottle === null || reading.throttledRatio > cpuThrottle.throttledRatio) cpuThrottle = reading;
			} catch (error) {
				incomplete = true;
				if (seen.has(path) && isConfirmedAbsence(error)) { seen.delete(path); changed = true; }
				else if (!isConfirmedAbsence(error)) {
					cpuFailed = true;
					if (readErr === null) readErr = error;
				}
			}
		}
		baselines = next;
		if (incomplete) cpuThrottle = null;
		return { psi, cpuThrottle, changed, psiFailed, cpuFailed, error: readErr };
	}

	return {
		/** @param {number} intervalMs elapsed window supplied by the caller */
		sample(intervalMs) {
			lastFailed = { psi: false, cpuThrottle: false };
			lastError = null;
			if (disabled) return { psi: null, cpuThrottle: null };
			if (!scope || ++sinceDiscovery >= OS_SCOPE_EVERY) {
				const r = refresh();
				if (!r.ok) {
					if (r.transient) {
						lastFailed = { psi: psiEnabled, cpuThrottle: cpuEnabled };
						lastError = r.error;
					}
					return { psi: null, cpuThrottle: null };
				}
			}
			let result = collect(intervalMs);
			if (result.changed) {
				baselines.clear();
				const r = refresh();
				if (!r.ok) {
					if (r.transient) {
						lastFailed = { psi: psiEnabled, cpuThrottle: cpuEnabled };
						lastError = r.error;
					}
					return { psi: null, cpuThrottle: null };
				}
				result = collect(intervalMs);
				// A hierarchy changing again within one sample cannot define a window.
				if (result.changed) { baselines.clear(); return { psi: null, cpuThrottle: null }; }
			}
			lastFailed = { psi: result.psiFailed, cpuThrottle: result.cpuFailed };
			lastError = result.error;
			return { psi: result.psi, cpuThrottle: result.cpuThrottle };
		},
		/** Whether the most recent sample hit a transient read failure per source. */
		lastReadFailed() {
			return { psi: lastFailed.psi, cpuThrottle: lastFailed.cpuThrottle };
		},
		/** First transient error encountered on the most recent sample, or null. */
		lastReadError() {
			return lastError;
		}
	};
}
