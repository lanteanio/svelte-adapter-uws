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

function checkHook(warnings, name, hook) {
	if (hook != null && hook !== false && typeof hook !== 'function') {
		warnings.push(`createTestServer ${name} must be a function, got ${describeValue(hook)}`);
	}
}

// A connection can select its own handler through a getter or proxy. Reading
// it during startup would consume the first connection's dispatch target.
function staticHook(handler, name, dynamic = undefined) {
	for (let source = handler; source !== null; source = Object.getPrototypeOf(source)) {
		if (isProxy(source)) return dynamic;
		const descriptor = Object.getOwnPropertyDescriptor(source, name);
		if (descriptor) return descriptor.get ? dynamic : descriptor.value;
	}
}

// A startup notice can only describe a known policy. Do not consume a
// connection's dispatch target to guess what a dynamic handler will do.
export function staticSubscriptionHooks(handler) {
	const dynamic = Symbol();
	const upgrade = staticHook(handler, 'upgrade', dynamic);
	const subscribe = staticHook(handler, 'subscribe', dynamic);
	const subscribeBatch = staticHook(handler, 'subscribeBatch', dynamic);
	if (upgrade === dynamic || subscribe === dynamic || subscribeBatch === dynamic) return null;
	return { upgrade, subscribe, subscribeBatch };
}

/** Validate listener settings and handler exports before creating the native app. */
export function readTestServerOptions(input) {
	const notObject = 'createTestServer options must be an object';
	if (input === null) throw new TypeError(notObject);
	const warnings = [];
	// A disabled `enabled && options` and other non-objects start with the
	// defaults and a warning; only null is an error.
	if (typeof input !== 'object' || Array.isArray(input)) {
		warnings.push(notObject + ', got ' + (Array.isArray(input) ? 'an array' : describeValue(input)) + '. Using the defaults');
		input = {};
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
	const { host, handler = {}, primaryInit } = options;
	let { port = 0 } = options;
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		const problem = 'createTestServer port must be an integer from 0 to 65535, got ' + describeValue(port, { min: 0, max: 65535 });
		if (typeof port !== 'number' && port !== '') throw new RangeError(problem);
		// The native listener converts numeric ports to an unsigned short.
		port = Number(port) & 0xffff;
		warnings.push(problem + '. Listening on ' + (port || 'an available port'));
	}
	if (host !== undefined && (typeof host !== 'string' || host.length === 0)) {
		throw new TypeError('createTestServer host must be a non-empty string');
	}
	if (handler === null || (typeof handler !== 'object' && typeof handler !== 'function') || Array.isArray(handler)) {
		const problem = 'createTestServer handler must be an object of WebSocket hooks';
		if (handler === null) throw new TypeError(problem);
		warnings.push(problem);
	}
	// The harness never mounts the production worker pool or upgrade limiter.
	// Report mistakes in a forwarded production config without blocking tests.
	for (const validate of [
		() => assertUpgradeLimits(options, key => 'the createTestServer option ' + key),
		() => computeWorkerCount(options.workers, 'the createTestServer option workers')
	]) {
		try { validate(); } catch (error) { warnings.push(error.message); }
	}
	checkHook(warnings, 'primaryInit', primaryInit);
	// These hooks are consumed during startup. Connection hooks remain live.
	let init;
	let egressTenantOf;
	for (const name of knownWsExports) {
		const hook = name === 'init' || name === 'egressTenantOf' ? handler[name] : staticHook(handler, name);
		if (name === 'init') init = hook;
		if (name === 'egressTenantOf') {
			if (hook != null && hook !== false && typeof hook !== 'function') {
				throw new TypeError('handler.egressTenantOf must be a function');
			}
			egressTenantOf = hook || null;
			continue;
		}
		checkHook(warnings, 'handler.' + name, hook);
	}
	return { options, warnings, port, host, handler, primaryInit, init, egressTenantOf };
}

export function warnUnknownTestServerOptions(options, handler, warnings) {
	if (warnings.length) console.warn('[svelte-adapter-uws] createTestServer: ' + warnings.join('\n'));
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
