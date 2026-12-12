import { isProxy } from 'node:util/types';
import { assertUpgradeLimits, computeWorkerCount, suggestOptionKey } from '../config-guards.js';
import { KNOWN_WEBSOCKET_OPTION_KEYS, unknownWebsocketOptionKeys } from '../websocket-option-keys.js';
import { knownWsExports } from '../runtime/utils/hook-boundary.js';
import { describeValue } from '../runtime/utils/option-values.js';
import { listenFailureDiagnostic } from '../runtime/utils/operational-diagnostic.js';
import { warnUnknown } from '../plugins/_shared/options.js';

let cachedKeys;
function testServerKeys() {
	return cachedKeys ??= new Set([
		...KNOWN_WEBSOCKET_OPTION_KEYS,
		'host', 'port', 'wsPath', 'healthCheckPath', 'readinessCheckPath', 'reconnectDispersalMs',
		// Private transport and relay controls used by the simulator.
		'__app', '__uws', '__onPublish', '__processId'
	]);
}

function describeUnknown(key, keys, prefix) {
	const suggestion = keys === testServerKeys() && key === 'maxPayload' ? 'maxPayloadLength' : suggestOptionKey(key, keys);
	return suggestion ? `${prefix}${key} (did you mean '${prefix}${suggestion}'?)` : prefix + key;
}

function checkHook(name, hook) {
	if (hook !== undefined && typeof hook !== 'function') {
		throw new TypeError(`createTestServer ${name} must be a function, got ${describeValue(hook)}`);
	}
}

// A connection can select its own handler through a getter or proxy. Reading
// it during startup would consume the first connection's dispatch target.
function staticHook(handler, name) {
	for (let source = handler; source !== null; source = Object.getPrototypeOf(source)) {
		if (isProxy(source)) return;
		const descriptor = Object.getOwnPropertyDescriptor(source, name);
		if (descriptor) return descriptor.value;
	}
}

/** Validate listener settings and handler exports before creating the native app. */
export function readTestServerOptions(input) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError('createTestServer options must be an object');
	}
	// Check and use the same values even for getters. Only the names of
	// unknown settings matter. Keep the handler itself live for test doubles.
	const options = Object.create(null);
	const known = testServerKeys();
	for (const key of known) {
		if (key in input) options[key] = input[key];
	}
	for (const key of Object.keys(input)) {
		if (!known.has(key)) options[key] = undefined;
	}
	const { port = 0, host, handler = {}, primaryInit } = options;
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new RangeError('createTestServer port must be an integer from 0 to 65535, got ' + describeValue(port, { min: 0, max: 65535 }));
	}
	if (host !== undefined && (typeof host !== 'string' || host.length === 0)) {
		throw new TypeError('createTestServer host must be a non-empty string');
	}
	if (!handler || typeof handler !== 'object' || Array.isArray(handler)) {
		throw new TypeError('createTestServer handler must be an object of WebSocket hooks');
	}
	assertUpgradeLimits(options, key => `the createTestServer option ${key}`);
	computeWorkerCount(options.workers, 'the createTestServer option workers');
	checkHook('primaryInit', primaryInit);
	// These hooks are consumed during startup. Connection hooks remain live.
	let init;
	let egressTenantOf;
	for (const name of knownWsExports) {
		const hook = name === 'init' || name === 'egressTenantOf' ? handler[name] : staticHook(handler, name);
		if (name === 'init') init = hook;
		if (name === 'egressTenantOf') egressTenantOf = hook;
		// Both resolvers explicitly accept null to turn off attribution.
		if (hook === null && (name === 'attribution' || name === 'egressTenantOf')) continue;
		checkHook('handler.' + name, hook);
	}
	return { options, port, host, handler, primaryInit, init, egressTenantOf };
}

export function warnUnknownTestServerOptions(options, handler) {
	const unknown = unknownWebsocketOptionKeys(options, testServerKeys(), describeUnknown);
	for (const name of Object.keys(handler)) {
		if (!knownWsExports.has(name)) unknown.push(describeUnknown(name, knownWsExports, 'handler.'));
	}
	if (unknown.length) warnUnknown('createTestServer', 'TestServerOptions and TestWebSocketHandler in testing.d.ts', unknown);
}

export function testServerListenError(host, port, error) {
	const { error: cause } = listenFailureDiagnostic(host, port, error);
	const reason = cause instanceof Error ? cause.message : 'the transport refused the bind';
	return new Error(`createTestServer failed to listen on ${host}:${port}. ${reason}. Check address availability, port conflicts and bind permissions.`, { cause });
}
