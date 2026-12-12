import process from 'node:process';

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
			if (!expected.has(unprefixed)) {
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

/** @param {string} name @param {'0' | '1'} fallback */
function envFlag(name, fallback) {
	const value = env(name, fallback);
	if (value === '0') return false;
	if (value === '1') return true;
	throw new Error(`${ENV_PREFIX}${name} must be '0' or '1'.`);
}

/**
 * Read these values before any feature gates. The primary also checks the
 * environment left by the app's init hook before passing it to workers.
 */
export function readBootSettings() {
	const raw = env('RECONNECT_DISPERSAL_MS', '5000');
	const reconnectDispersalMs = Number(raw);
	if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(reconnectDispersalMs)) {
		throw new Error(`${ENV_PREFIX}RECONNECT_DISPERSAL_MS must be a non-negative decimal integer up to ${Number.MAX_SAFE_INTEGER}.`);
	}
	return {
		reconnectDispersalMs,
		proxyProtocol: envFlag('PROXY_PROTOCOL', '0'),
		wsDebug: envFlag('WS_DEBUG', '0'),
		sslWatch: envFlag('SSL_WATCH', '1'),
		restartOnStateDivergence: envFlag('RESTART_ON_STATE_DIVERGENCE', '0')
	};
}
