// Injectable runtime environment: the clock, RNG, timers, and timezone that
// the rest of the adapter reads through named helpers instead of touching the
// native primitives directly. In production the helpers bind straight to the
// native primitives with zero measurable overhead; a controlled harness can
// install seeded virtual implementations to make behavior reproducible.
//
// Use `import { performance } from 'node:perf_hooks'` and
// `import { randomFillSync, randomBytes } from 'node:crypto'` so the module never
// relies on globals.

import { AsyncResource } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { randomFillSync, randomBytes as cryptoRandomBytes } from 'node:crypto';

// The default clock keeps the proven 1Hz-cached wall clock (a single variable
// read per call - the current hot-path cost) plus a monotonic source for
// duration math. The refresher is unref'd so it never holds the loop open.
let cachedNow = Date.now();
const _refresher = setInterval(() => { cachedNow = Date.now(); }, 1000);
if (_refresher && _refresher.unref) _refresher.unref();

// Snapshot at load: the wall time at performance.now() === 0. Adding
// performance.now() yields a monotonic ms-since-epoch value immune to clock steps.
//
// This anchor is snapshotted PER MODULE LOAD, so each worker thread computes its
// own. Two workers therefore agree only as closely as their anchors do: at boot
// they load milliseconds apart and agree to well under a millisecond, but a
// worker loaded much later (a respawn) anchors against a wall clock that NTP has
// since slewed or stepped, so ITS monotonic values sit that far off its siblings'.
// Which is why `monotonic` is for same-clock duration math only - anything that
// compares an instant ACROSS worker threads must use `processMonotonic` below.
const _processStartEpoch = Date.now() - performance.now();

// The timers and the clock of this process, kept because a test can put fake ones
// in their place. It can have done so before this module loads: a handle that is
// not one of Node's tells.
const _probe = /** @type {any} */ (setTimeout(() => {}, 0));
const _nativeSetTimeout = _probe?._idleTimeout === undefined ? null : setTimeout;
const _nativeClearTimeout = clearTimeout;
const _nativeDateNow = _nativeSetTimeout && Date.now;
const _nativeNow = performance.now.bind(performance);
clearTimeout(_probe);
const _outside = new AsyncResource('adapter-uws.shared-timer');

const _uuidBytes = new Uint8Array(128 * 16);
let _uuidAt = _uuidBytes.length;
const _hex = Uint8Array.from('0123456789abcdef', (digit) => digit.charCodeAt(0));

/**
 * A version 4 UUID. Like Node's `randomUUID` it takes the random bytes of 128
 * ids at once from the system. Node's joins more than twenty short strings and
 * they stay joined, 480 bytes for each id that is kept, and a connection keeps
 * two. This one is a single string.
 */
function uuidV4() {
	const b = _uuidBytes, d = _hex;
	if (_uuidAt === b.length) { randomFillSync(b); _uuidAt = 0; }
	const i = _uuidAt;
	_uuidAt = i + 16;
	return String.fromCharCode(
		d[b[i] >> 4], d[b[i] & 15], d[b[i + 1] >> 4], d[b[i + 1] & 15], d[b[i + 2] >> 4], d[b[i + 2] & 15], d[b[i + 3] >> 4], d[b[i + 3] & 15], 45,
		d[b[i + 4] >> 4], d[b[i + 4] & 15], d[b[i + 5] >> 4], d[b[i + 5] & 15], 45,
		52, d[b[i + 6] & 15], d[b[i + 7] >> 4], d[b[i + 7] & 15], 45,
		d[8 | b[i + 8] >> 4 & 3], d[b[i + 8] & 15], d[b[i + 9] >> 4], d[b[i + 9] & 15], 45,
		d[b[i + 10] >> 4], d[b[i + 10] & 15], d[b[i + 11] >> 4], d[b[i + 11] & 15], d[b[i + 12] >> 4], d[b[i + 12] & 15],
		d[b[i + 13] >> 4], d[b[i + 13] & 15], d[b[i + 14] >> 4], d[b[i + 14] & 15], d[b[i + 15] >> 4], d[b[i + 15] & 15]
	);
}

// One frozen environment object, one stable hidden class. In production
// `current === defaultEnv` for the whole process lifetime (no override ever
// installs), so V8 sees a monomorphic shape and inlines the helpers to the
// native primitives - zero measurable overhead on the hot path.
const defaultEnv = Object.freeze({
	clock: Object.freeze({
		now: () => cachedNow,                                   // wall, ~1s precision, cheap
		monotonic: () => _processStartEpoch + performance.now(), // strictly-forward duration math
		processMonotonic: () => performance.now(),              // one timeline shared by every worker thread
		wallEpoch: () => Date.now()                             // exact wall clock; process-identity baseline
	}),
	rng: Object.freeze({
		float: () => Math.random(),
		u32: () => (Math.random() * 0x100000000) >>> 0,
		uuid: uuidV4,
		bytes: (n) => cryptoRandomBytes(n)
	}),
	timers: Object.freeze({
		set: (cb, ms, ...a) => setTimeout(cb, ms, ...a),
		setInterval: (cb, ms, ...a) => setInterval(cb, ms, ...a),
		setImmediate: (cb, ...a) => setImmediate(cb, ...a),
		clear: (h) => clearTimeout(h),
		clearInterval: (h) => clearInterval(h),
		clearImmediate: (h) => clearImmediate(h),
		queueMicrotask: (cb) => queueMicrotask(cb)
	}),
	tz: undefined // effective timezone for cron evaluation; undefined = real local TZ
});

let current = defaultEnv;

// The named helpers are the ONLY thing framework code imports. Each is a
// one-line read over `current` - monomorphic in prod, inlined by V8.
export const now = () => current.clock.now();
export const monotonicNow = () => current.clock.monotonic();
/**
 * The timers and the clock of the process itself. They run together and never go
 * away, so many deadlines can share one timer. Neither is certain of the timers of
 * a test or a simulation: they can end with entries pending, and some bring no clock.
 */
export const nativeTimers = Object.freeze({
	/** Whether setTimer() uses them at the moment. */
	active: () => current.timers.set === defaultEnv.timers.set && setTimeout === _nativeSetTimeout,
	/** @param {() => void} cb @param {number} ms */
	set: (cb, ms) => outsideRequests(/** @type {any} */ (_nativeSetTimeout), cb, ms),
	clear: _nativeClearTimeout,
	now: _nativeNow
});
/**
 * Call `fn` outside the async context of the caller. A timer that many requests
 * share would otherwise hold what belongs to the request that started it, such
 * as its AsyncLocalStorage values, until it stops.
 * @template {any[]} A
 * @template R
 * @param {(...args: A) => R} fn
 * @param {A} args
 * @returns {R}
 */
export function outsideRequests(fn, ...args) {
	return _outside.runInAsyncScope(fn, undefined, ...args);
}
/**
 * The clock that advances together with `setTimer`, as far as there is one, for
 * code that compares a time with a timer. A replaced clock alone leaves native
 * timers running, and fake timers bring a clock or replace `Date`.
 */
export function deadlineNow() {
	if (nativeTimers.active()) return _processStartEpoch + _nativeNow();
	if (current.timers.set !== defaultEnv.timers.set) return current.clock.monotonic();
	const clock = /** @type {any} */ (setTimeout).clock?.performance;
	if (typeof clock?.now === 'function') return _processStartEpoch + clock.now();
	return Date.now !== _nativeDateNow ? Date.now() : defaultEnv.clock.monotonic();
}
export const wallEpoch = () => current.clock.wallEpoch();
export const wallIso = () => new Date(current.clock.wallEpoch()).toISOString();

/**
 * A monotonic reading on the timeline the WHOLE PROCESS shares, so two worker
 * threads can compare each other's instants.
 *
 * `performance.timeOrigin` is assigned once per process and every worker thread
 * inherits it verbatim - a thread spawned an hour in reads `performance.now()`
 * an hour ahead of one spawned at boot, on the same continuous scale. So the
 * raw reading, unlike `monotonicNow`, carries no per-load wall-clock anchor and
 * is immune to NTP entirely: two threads' values differ by exactly the real time
 * between them and by nothing else.
 *
 * The trade is that the value is meaningless on its own - it is ms since this
 * process started, not since the epoch, and it is NOT comparable across
 * processes (each has its own origin). Use `monotonicNow` for durations within
 * one worker and `now` / `wallEpoch` for anything a human or another host reads.
 * This is strictly for the cross-thread ordering questions - "was this stream
 * already running when I attached?" - that a per-thread anchor would blur.
 */
export const processMonotonicNow = () => current.clock.processMonotonic();
export const randomFloat = () => current.rng.float();
export const randomU32 = () => current.rng.u32();
export const randomUuid = () => current.rng.uuid();
export const randomBytes = (n) => current.rng.bytes(n);
export const setTimer = (cb, ms, ...a) => current.timers.set(cb, ms, ...a);
export const setIntervalTimer = (cb, ms, ...a) => current.timers.setInterval(cb, ms, ...a);
export const setImmediateTimer = (cb, ...a) => current.timers.setImmediate(cb, ...a);
export const clearTimer = (h) => current.timers.clear(h);
export const clearIntervalTimer = (h) => current.timers.clearInterval(h);
export const clearImmediateTimer = (h) => current.timers.clearImmediate(h);
export const microtask = (cb) => current.timers.queueMicrotask(cb);
export const effectiveTimeZone = () => current.tz;

// Install a virtual environment (the simulator/test harness only). Refuses in
// production unless explicitly forced, so a stray call can never swap the clock
// under a live deployment. A partial env merges over the native defaults, so a
// harness can override just the clock and keep native rng/timers.
export function setRuntimeEnv(env, opts) {
	const force = opts && opts.force === true;
	if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production' && !force) {
		throw new Error('runtime: setRuntimeEnv refused in production (pass { force: true } only inside a controlled simulation harness)');
	}
	current = Object.freeze({
		clock: Object.freeze({ ...defaultEnv.clock, ...(env && env.clock) }),
		rng: Object.freeze({ ...defaultEnv.rng, ...(env && env.rng) }),
		timers: Object.freeze({
			...defaultEnv.timers,
			...(env && env.timers),
			// A custom immediate handle does not belong to Node's canceller.
			// Older schedulers may let the harmless released callback run once.
			clearImmediate: env?.timers?.clearImmediate ?? (env?.timers?.setImmediate ? () => {} : defaultEnv.timers.clearImmediate)
		}),
		tz: env && Object.prototype.hasOwnProperty.call(env, 'tz') ? env.tz : defaultEnv.tz
	});
	return current;
}

// Restore the native environment. Cheap wholesale reassignment (no per-field
// mutation), so the hidden class stays stable.
export function resetRuntimeEnv() { current = defaultEnv; }

// Read-only accessor for the active env (test/sim introspection only).
export function getRuntimeEnv() { return current; }
