import process from 'node:process';
import { isMainThread } from 'node:worker_threads';

/* global ENV_PREFIX */

const expected = new Set([
	'HOST',
	'PORT',
	'ORIGIN',
	'CANONICAL_HOST_ALIASES',
	'XFF_DEPTH',
	'ADDRESS_HEADER',
	'TRUSTED_PROXIES',
	'PROXY_PROTOCOL',
	'PROTOCOL_HEADER',
	'HOST_HEADER',
	'PORT_HEADER',
	'BODY_SIZE_LIMIT',
	'SHUTDOWN_TIMEOUT',
	'SHUTDOWN_DELAY_MS',
	'RECONNECT_DISPERSAL_MS',
	'SSL_CERT',
	'SSL_KEY',
	'SSL_CIPHER_POLICY',
	'SSL_WATCH',
	'SSL_RELOAD_DEBOUNCE_MS',
	'SSL_SNI_HOSTS',
	'CLUSTER_WORKERS',
	'CLUSTER_MODE',
	'CLUSTER_RELAY_RING_KB',
	'CLUSTER_RELAY_MAX_PENDING_KB',
	'CLUSTER_RELAY_MAX_PENDING_MS',
	'CLUSTER_RELAY_MAX_FRAME_KB',
	'RESTART_ON_STATE_DIVERGENCE',
	'STATE_HASH_EPOCH_MS',
	'WORKER_BOOT_TIMEOUT_MS',
	'WS_DEBUG'
]);

if (ENV_PREFIX) {
	for (const name in process.env) {
		if (name.startsWith(ENV_PREFIX)) {
			const unprefixed = name.slice(ENV_PREFIX.length);
			// A variable of uWebSockets.js, set before workers start.
			if (!expected.has(unprefixed) && name !== 'UWS_HTTP_MAX_HEADERS_SIZE') {
				throw new Error(
					`You should change envPrefix (${ENV_PREFIX}) to avoid conflicts with existing environment variables - unexpectedly saw ${name}`
				);
			}
		}
	}
}

// IMPORTANT: process.env property access crosses the V8-to-OS boundary on every
// call (uv_os_getenv() behind a global mutex  - it is NOT a cached Map lookup).
// All env() calls must be at module level, never inside request handlers or
// per-message callbacks. One access per call; the `in` + property pattern
// would cost two OS round-trips.

/**
 * @param {string} name
 * @param {any} fallback
 */
export function env(name, fallback) {
	const prefixed = ENV_PREFIX + name;
	const value = process.env[prefixed];
	return value !== undefined ? value : fallback;
}

/** Settings already reported; the primary reads them again after its hook. */
const reported = new Set();

/**
 * @param {string} key
 * @param {string} message
 */
function warnOnce(key, message) {
	// Workers inherit the environment, so the main thread speaks for them.
	if (!isMainThread || reported.has(key)) return;
	reported.add(key);
	console.warn(`[svelte-adapter-uws] Unexpected environment value: ${message}`);
}

/**
 * A flag with one value that changes it: '1' turns an off flag on and '0'
 * turns an on flag off. Every other value keeps the default, so a value that
 * reads like the opposite is reported.
 *
 * @param {string} name
 * @param {'0' | '1'} fallback
 */
function envFlag(name, fallback) {
	const value = env(name, fallback);
	if (value === '0') return false;
	if (value === '1') return true;
	const enabled = fallback === '1';
	if (value !== '' && value !== String(enabled)) {
		const key = ENV_PREFIX + name;
		// Only the two words are repeated; other text stays out of the log.
		const given = value === 'true' || value === 'false' ? `${key}=${value}` : `The value of ${key}`;
		warnOnce(key, `${given} is not '0' or '1' and leaves the setting ${enabled ? 'on' : 'off'}. Set ${key}=${enabled ? '0 to turn it off' : '1 to turn it on'}, or ${key}=${fallback} to keep it ${enabled ? 'on' : 'off'}.`);
	}
	return enabled;
}

/**
 * Read these values before any feature gates. The primary also reads the
 * environment left by the app's init hook before passing it to workers.
 */
export function readBootSettings() {
	// A decimal prefix counts, so 12ms is 12.
	let reconnectDispersalMs = parseInt(env('RECONNECT_DISPERSAL_MS', '') || '5000', 10);
	if (!Number.isFinite(reconnectDispersalMs) || reconnectDispersalMs < 0) {
		reconnectDispersalMs = 5000;
		const key = ENV_PREFIX + 'RECONNECT_DISPERSAL_MS';
		warnOnce(key, `${key} does not start with a non-negative whole number of milliseconds. Using 5000.`);
	}
	return {
		reconnectDispersalMs,
		proxyProtocol: envFlag('PROXY_PROTOCOL', '0'),
		wsDebug: envFlag('WS_DEBUG', '0'),
		sslWatch: envFlag('SSL_WATCH', '1'),
		restartOnStateDivergence: envFlag('RESTART_ON_STATE_DIVERGENCE', '0')
	};
}
