import { REVOCATION_CLOSE_CODE } from './runtime/utils/close-contract.js';

// Injectable runtime environment for the BROWSER client bundle: the clock, RNG
// and timers that the client reads through named helpers instead of touching the
// native primitives directly. The same helper names and env shape as the
// server-side runtime module so call sites are identical, but backed by browser
// globals (no node: imports) so the client bundles can import it, and limited
// to what the browser modules use: no UUID or random-bytes helpers, which only
// the server needs. A simulator running the client code under node still drives
// it via setRuntimeEnv.
//
// The browser clock is a DIRECT wall read (the clients never had a 1Hz cache,
// so a direct read preserves their existing behavior). `performance` is used for
// monotonic duration math when present; a fake-timer Date mock therefore
// propagates straight into now() with no extra bridge.

// Probing the globals happens inside this function, called once at load, so a
// bundler can drop the whole environment from a bundle that never reads a
// clock, a random source or a timer. A top-level probe would be kept as a
// possible side effect.
function createDefaultEnv() {
	const hasPerf = typeof globalThis.performance !== 'undefined' && typeof globalThis.performance.now === 'function';
	// Snapshot at load: the wall time at performance.now() === 0. Adding
	// performance.now() yields a monotonic ms-since-epoch value immune to clock steps.
	const processStartEpoch = hasPerf ? Date.now() - globalThis.performance.now() : 0;
	return Object.freeze({
		clock: Object.freeze({
			now: () => Date.now(),                                          // exact wall clock; direct read
			monotonic: hasPerf ? () => processStartEpoch + globalThis.performance.now() : () => Date.now(), // duration math
			wallEpoch: () => Date.now()                                     // exact wall clock; process-identity baseline
		}),
		rng: Object.freeze({
			float: () => Math.random(),
			u32: () => (Math.random() * 0x100000000) >>> 0
		}),
		timers: Object.freeze({
			set: (cb, ms, ...a) => setTimeout(cb, ms, ...a),
			setInterval: (cb, ms, ...a) => setInterval(cb, ms, ...a),
			// No setImmediate in the browser: a zero-delay macrotask is the closest.
			setImmediate: (cb, ...a) => setTimeout(cb, 0, ...a),
			clear: (h) => clearTimeout(h),
			clearInterval: (h) => clearInterval(h),
			queueMicrotask: (typeof globalThis.queueMicrotask === 'function')
				? (cb) => globalThis.queueMicrotask(cb)
				: (cb) => Promise.resolve().then(cb)
		}),
		tz: undefined // effective timezone for cron evaluation; undefined = real local TZ
	});
}

// One frozen environment object, one stable hidden class. In a real browser
// `current === defaultEnv` for the whole page lifetime (no override ever
// installs), so V8 sees a monomorphic shape and inlines the helpers to the
// native primitives - zero measurable overhead on the hot path.
const defaultEnv = /* @__PURE__ */ createDefaultEnv();

let current = defaultEnv;

// The named helpers are the ONLY thing client code imports. Each is a one-line
// read over `current` - monomorphic in a real browser, inlined by V8.
export const now = () => current.clock.now();
export const monotonicNow = () => current.clock.monotonic();
export const wallEpoch = () => current.clock.wallEpoch();
export const randomFloat = () => current.rng.float();
export const randomU32 = () => current.rng.u32();
export const setTimer = (cb, ms, ...a) => current.timers.set(cb, ms, ...a);
export const setIntervalTimer = (cb, ms, ...a) => current.timers.setInterval(cb, ms, ...a);
export const setImmediateTimer = (cb, ...a) => current.timers.setImmediate(cb, ...a);
export const clearTimer = (h) => current.timers.clear(h);
export const clearIntervalTimer = (h) => current.timers.clearInterval(h);
export const microtask = (cb) => current.timers.queueMicrotask(cb);
export const effectiveTimeZone = () => current.tz;

export const UNAUTHORIZED_CLOSE_CODE = 4401;

/**
 * Classify a WebSocket close code into one of three reconnect behaviors.
 *
 * - `'TERMINAL'`: the server has permanently rejected this client.
 *   Reconnecting would be pointless. The client store transitions to a
 *   permanently-closed state and stops trying. Codes: 1008 (policy
 *   violation), 4401 (unauthorized), 4403 (forbidden).
 * - `'THROTTLE'`: the server is rate-limiting. Reconnect is still
 *   attempted but the client jumps ahead in the backoff curve to avoid
 *   hammering a busy server. Code: 4429 (too many requests).
 * - `'RETRY'`: every other code, including normal closes (1000/1001) and
 *   abnormal ones (1006/1011/1012). The client reconnects with the
 *   standard backoff curve.
 *
 * Pure: no I/O, no globals. Suitable for unit tests.
 *
 * @param {number | undefined} code
 * @returns {'TERMINAL' | 'THROTTLE' | 'RETRY'}
 */
export function classifyCloseCode(code) {
	if (code === 1008) return 'TERMINAL';
	if (typeof code !== 'number' || code < UNAUTHORIZED_CLOSE_CODE) return 'RETRY';
	if (code === UNAUTHORIZED_CLOSE_CODE || code === REVOCATION_CLOSE_CODE) return 'TERMINAL';
	if (code === 4429) return 'THROTTLE';
	return 'RETRY';
}

/**
 * Keep a drain window until close, with five seconds of grace. A later
 * unrelated disconnect must use the ordinary reconnect backoff.
 * @param {any} msg
 */
export function drainAdvisory(msg) {
	const windowMs = msg.windowMs;
	if (typeof windowMs !== 'number' || !(windowMs > 0)) return null;
	const afterMs = typeof msg.afterMs === 'number' && msg.afterMs > 0 ? msg.afterMs : 0;
	return { afterMs, windowMs, deadline: monotonicNow() + afterMs + windowMs + 5000 };
}

/**
 * Compute the next reconnect delay using exponential backoff with
 * proportional jitter.
 *
 * The capped delay is `min(base * 2.2^attempt, maxDelay)`. A random factor
 * in `[0.75, 1.25]` is then applied multiplicatively, so the final delay
 * spans +/- 25% of the capped value. Multiplicative jitter keeps spread
 * meaningful at high attempt counts: with 10K clients all reconnecting
 * after a server restart, additive +/- 500ms jitter clusters reconnects
 * inside a 1 second window; proportional jitter spreads them across
 * a window proportional to the current backoff.
 *
 * The 2.2 exponent with a 5 minute cap is aggressive enough to back off
 * fast under sustained server pain (the default 3 second base hits the
 * cap by attempt 6) and gentle enough that a brief restart resolves
 * before the user notices.
 *
 * Pure given an explicit `randFactor`: no I/O, no globals. Pass a fixed
 * value for reproducible assertions in tests.
 *
 * Lives here (not client.js) because every socket owner shares one curve -
 * the main connection and any dedicated secondary socket - and this module
 * is the only client module such a socket owner can import without dragging
 * the whole connection surface (and Svelte) into its bundle. The default
 * `randFactor` is the runtime float source: backoff jitter spreads retries
 * across a fleet, never crosses a trust boundary, and routing it through
 * the runtime lets a seeded harness reproduce the reconnect schedule.
 *
 * @param {number} base       base interval in ms (e.g. 3000)
 * @param {number} maxDelay   cap in ms (e.g. 300000)
 * @param {number} attempt    zero-based attempt counter
 * @param {number} [randFactor]  random factor in [0, 1); defaults to randomFloat()
 * @returns {number}
 */
export function nextReconnectDelay(base, maxDelay, attempt, randFactor = randomFloat()) {
	const capped = Math.min(base * Math.pow(2.2, attempt), maxDelay);
	return capped * (0.75 + randFactor * 0.5);
}

/**
 * Roll this client's own reconnect delay for a server drain advisory, spreading
 * the reconnect across the advertised window so a draining node's whole fleet
 * does not stampede the replacement in one backoff window. The delay is uniform
 * in `[afterMs, afterMs + windowMs)`: each client rolls independently (the server
 * advertises the WINDOW, never a pre-rolled offset, exactly like the data-event
 * `j` de-herd field). Non-finite / negative inputs clamp to 0, so a malformed
 * advisory degrades to an immediate reconnect rather than NaN.
 *
 * Pure given an explicit `randFactor`; the default is the runtime float source
 * (routed through the seam so a seeded harness reproduces the schedule). Kept
 * internal, mirroring `nextReconnectDelay`.
 *
 * @param {number} afterMs      floor delay in ms (>= 0)
 * @param {number} windowMs     dispersal window width in ms (> 0)
 * @param {number} [randFactor] random factor in [0, 1); defaults to randomFloat()
 * @returns {number}
 */
export function dispersedReconnectDelay(afterMs, windowMs, randFactor = randomFloat()) {
	const floor = afterMs > 0 ? afterMs : 0;
	const width = windowMs > 0 ? windowMs : 0;
	const r = randFactor >= 0 && randFactor < 1 ? randFactor : 0;
	return floor + width * r;
}

// Install a virtual environment (the simulator/test harness only). Refuses under
// a node production build unless explicitly forced, so a stray call can never
// swap the clock under a live deployment; in a real browser there is no process
// and nothing calls this anyway. A partial env merges over the native defaults,
// so a harness can override just the clock and keep native rng/timers.
export function setRuntimeEnv(env, opts) {
	const force = opts && opts.force === true;
	if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production' && !force) {
		throw new Error('client runtime: setRuntimeEnv refused in production (pass { force: true } only inside a controlled simulation harness)');
	}
	current = Object.freeze({
		clock: Object.freeze({ ...defaultEnv.clock, ...(env && env.clock) }),
		rng: Object.freeze({ ...defaultEnv.rng, ...(env && env.rng) }),
		timers: Object.freeze({ ...defaultEnv.timers, ...(env && env.timers) }),
		tz: env && Object.prototype.hasOwnProperty.call(env, 'tz') ? env.tz : defaultEnv.tz
	});
	return current;
}

// Restore the native environment. Cheap wholesale reassignment (no per-field
// mutation), so the hidden class stays stable.
export function resetRuntimeEnv() { current = defaultEnv; }

// Read-only accessor for the active env (test/sim introspection only).
export function getRuntimeEnv() { return current; }
