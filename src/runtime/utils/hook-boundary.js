import { isArrayBuffer } from 'node:util/types';
import { recordTraceException, traceOperation, tracingEnabled } from '../tracing.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { openUserData } from './socket-receiver.js';
import { ensureSocketRecord, socketRecord } from './socket-record.js';
import { WS_PLATFORM } from './ws-symbols.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../error-registry.js';

export const knownWsExports = new Set([
	'init', 'shutdown', 'dispose',
	'open', 'message', 'upgrade', 'close', 'drain',
	'subscribe', 'subscribeBatch', 'unsubscribe',
	'authenticate', 'resume', 'admin', 'attribution', 'egressTenantOf'
]);

const MESSAGE_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.MESSAGE_HOOK);
const OPEN_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.OPEN_HOOK);
const DRAIN_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.DRAIN_HOOK);
const CLOSE_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.CLOSE_HOOK);

/**
 * The adapter keeps what it knows about a connection on the socket's user data,
 * and uWS hands out one object for both. A hook that froze it has to learn that
 * now: the connection takes no lease, no binary frames and no requests any more.
 * Sealed data is fine, every slot is there since open.
 * @param {any} ws
 */
function requireWritableUserData(ws) {
	// This runs behind every message, so it writes to the slot instead of asking.
	const platform = ws[WS_PLATFORM];
	if (platform !== undefined) {
		try { ws[WS_PLATFORM] = platform; return; }
		catch { /* frozen */ }
	}
	// The user data of a dev server's socket is another object. That of a closed
	// connection does not matter any more.
	const user = openUserData(ws);
	if (user === null || !Object.isFrozen(user ?? ws.getUserData?.() ?? ws)) return;
	throw new TypeError('The hook froze ws.getUserData(). The adapter needs it writable; freeze a value inside it instead.');
}

/** The same once an async hook has settled. */
function requireWritableAfter(ws, failed) {
	try { requireWritableUserData(ws); }
	catch (err) { failed(err); }
}

function handleMessageHookError(ws, err, span) {
	recordTraceException(span, err);
	// Reporting must not prevent the close when a host replaces its logger.
	try { reportMessageHook(err); }
	catch { /* logger unavailable */ }
	try {
		if (typeof ws.end === 'function') ws.end(1011, 'Message handler error');
		else if (typeof ws.close === 'function') ws.close(1011, 'Message handler error');
	} catch {
		// The socket may have closed while the hook was awaiting. There is
		// nothing left to contain once this connection is already gone.
	}
}

function containMessageHookThenable(ws, result, then) {
	const onRejected = (err) => { handleMessageHookError(ws, err, null); };
	const onFulfilled = () => { requireWritableAfter(ws, onRejected); };
	if (then === Promise.prototype.then) {
		try {
			if (result.constructor === Promise) {
				return Promise.prototype.then.call(result, onFulfilled, onRejected);
			}
		} catch (error) {
			handleMessageHookError(ws, error, null);
			return;
		}
	}
	return new Promise((resolve, reject) => {
		then.call(result, resolve, reject);
	}).then(onFulfilled, onRejected);
}

async function invokeMessageHook(hook, ws, context, span) {
	try {
		await hook(ws, context);
		requireWritableUserData(ws);
	} catch (err) {
		handleMessageHookError(ws, err, span);
	}
}

/**
 * Invoke the app/plugin message hook inside the runtime's exception boundary.
 *
 * Production dispatches synchronous routes inline. None of the three socket
 * hosts await async hooks. Letting a hook throw or reject out
 * of that callback therefore becomes an unhandled rejection and, under Node's
 * default policy, terminates the worker. A bad frame or plugin bug must take
 * down only the connection that triggered it.
 *
 * Returns synchronously without allocating a Promise when tracing is off and
 * the hook completes synchronously.
 *
 * @param {unknown} hook
 * @param {any} ws
 * @param {any} context
 * @returns {Promise<void> | void}
 */
export function runMessageHook(hook, ws, context) {
	if (typeof hook !== 'function') return;
	if (!tracingEnabled) {
		try {
			const result = hook(ws, context);
			if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
				const then = /** @type {any} */ (result).then;
				if (typeof then === 'function') {
					return containMessageHookThenable(ws, result, then);
				}
			}
			requireWritableUserData(ws);
			return;
		} catch (err) {
			handleMessageHookError(ws, err, null);
			return;
		}
	}
	return traceOperation('adapter.websocket.message', {
		kind: 'server',
		parent: null,
		link: context?.platform?.connectionTraceContext,
		attributes: { 'network.protocol.name': 'websocket' }
	}, async (span) => {
		await invokeMessageHook(hook, ws, context, span);
	});
}

function reportMessageHook(err) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: MESSAGE_HOOK.component,
		event: MESSAGE_HOOK.event,
		severity: MESSAGE_HOOK.severity,
		dataClass: 'application',
		message: MESSAGE_HOOK.problemPrefix,
		attributes: { errorId: MESSAGE_HOOK.id, error: diagnosticError(err) }
	});
}

function reportOpenHook(err) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: OPEN_HOOK.component,
		event: OPEN_HOOK.event,
		severity: OPEN_HOOK.severity,
		dataClass: 'application',
		message: OPEN_HOOK.problemPrefix,
		attributes: { errorId: OPEN_HOOK.id, error: diagnosticError(err) }
	});
}

function reportDrainHook(err) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: DRAIN_HOOK.component,
		event: DRAIN_HOOK.event,
		severity: DRAIN_HOOK.severity,
		dataClass: 'application',
		message: DRAIN_HOOK.problemPrefix,
		attributes: { errorId: DRAIN_HOOK.id, error: diagnosticError(err) }
	});
}

function reportCloseHook(err) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: CLOSE_HOOK.component,
		event: CLOSE_HOOK.event,
		severity: CLOSE_HOOK.severity,
		dataClass: 'application',
		message: CLOSE_HOOK.problemPrefix,
		attributes: { errorId: CLOSE_HOOK.id, error: diagnosticError(err) }
	});
}

/**
 * Capture the final handler's message export before open can delegate to any
 * other hook set. The read-only value is an identity attestation for consumers
 * that keep a separate registry of fixed message policies; it is not a claim
 * that an opaque wrapper inherits its delegate's policy. Storing only the
 * normalized function reference pins the connection's subsequent dispatch
 * target without retaining the mutable open context object.
 *
 * @param {any} handlers
 * @param {any} platform
 * @param {object} ws
 */
export function createOpenContext(handlers, platform, ws) {
	const mounted = attestMessageHook(handlers, ws);
	const context = Object.defineProperty({ platform }, 'message', {
		value: mounted,
		enumerable: true
	});
	return context;
}

/**
 * The part of {@link createOpenContext} that every connection needs, for an app
 * without an open hook.
 *
 * @param {any} handlers
 * @param {object} ws
 * @returns {Function | undefined}
 */
export function attestMessageHook(handlers, ws) {
	const raw = handlers.message;
	const mounted = typeof raw === 'function' ? raw : undefined;
	ensureSocketRecord(ws).messageHook = mounted;
	return mounted;
}

/**
 * Resolve the message hook attested at open. Fails closed (`undefined`) for
 * any socket that did not complete attested open setup.
 *
 * @param {object} ws
 */
export function getMountedMessageHook(ws) {
	return socketRecord(ws)?.messageHook;
}

function lifecycleHookFailed(ws, report, closeReason, err) {
	try { report(err); } catch { /* logger unavailable; still close the connection */ }
	if (closeReason === null) return;
	try {
		ws.end(1011, closeReason);
	} catch {
		// Already closed, by the hook itself or by the client.
	}
}

/**
 * uWebSockets.js detaches the native buffer when the callback returns.
 * Give the hook its own buffer so it can still read the bytes after an
 * await. Even an empty buffer must stay attached.
 *
 * @template T
 * @param {T} value
 * @returns {T | ArrayBuffer}
 */
export function copyTransientArrayBuffer(value) {
	// What a message comes as. It costs one object less than a copy of its buffer.
	if (value instanceof Uint8Array) return value.byteLength === 0 ? new ArrayBuffer(0) : new Uint8Array(value).buffer;
	if (value instanceof ArrayBuffer) {
		return value.byteLength === 0
			? new ArrayBuffer(0)
			: new Uint8Array(new Uint8Array(value)).buffer;
	}
	if (ArrayBuffer.isView(value)) {
		return value.byteLength === 0
			? new ArrayBuffer(0)
			: new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).buffer;
	}
	if (typeof value === 'object' && value !== null && isArrayBuffer(value)) {
		return value.byteLength === 0
			? new ArrayBuffer(0)
			: new Uint8Array(new Uint8Array(value)).buffer;
	}
	return value;
}

// The hosts call `open`, `drain` and `close` from a transport callback and
// never await the result. A synchronous throw out of a uWS callback is an
// uncaughtException and a rejection is an unhandled rejection; either one
// ends the worker and every connection on it. A bug in one connection's hook
// must cost that connection only, so the throw and the rejection both land
// here. The hook is still called as a method of the object that holds it and
// still not awaited: an async `open` has never held back the connection's
// first message, and this does not start to. The `then` read and attach sit
// inside the same try as the call, because a returned value whose `then`
// throws would otherwise leave through the seam the catch is here to close.
// An export that is present but not a function is still called, so its
// TypeError is reported for every connection rather than skipped in silence.
// Returns what settles with a promise the hook returned, for `close` to remember.
function invokeLifecycleHook(handlers, hook, ws, context, report, closeReason) {
	try {
		const result = typeof hook === 'function' ? hook.call(handlers, ws, context) : hook(ws, context);
		if (result != null && typeof result.then === 'function') {
			const failed = (err) => lifecycleHookFailed(ws, report, closeReason, err);
			return result.then(closeReason === null ? ignoreFulfilled : () => requireWritableAfter(ws, failed), failed);
		}
		if (closeReason !== null) requireWritableUserData(ws);
	} catch (err) {
		lifecycleHookFailed(ws, report, closeReason, err);
	}
}

function runLifecycleHook(handlers, name, ws, context, report, closeReason) {
	const hook = handlers?.[name];
	if (hook == null) return;
	invokeLifecycleHook(handlers, hook, ws, context, report, closeReason);
}

function ignoreFulfilled() {}

/**
 * Invoke the app `open` hook inside the exception boundary. A throw or
 * rejection closes that connection with 1011; the `close` hook then runs for
 * it as for any other close.
 * @param {any} handlers - the object holding the app hooks
 * @param {any} ws
 * @param {any} context
 */
export function runOpenHook(handlers, ws, context) {
	runLifecycleHook(handlers, 'open', ws, context, reportOpenHook, 'Open handler error');
}

/**
 * Invoke the app `drain` hook inside the exception boundary. A throw or
 * rejection closes that connection with 1011.
 * @param {any} handlers - the object holding the app hooks
 * @param {any} ws
 * @param {any} context
 */
export function runDrainHook(handlers, ws, context) {
	runLifecycleHook(handlers, 'drain', ws, context, reportDrainHook, 'Drain handler error');
}

/** Close hooks that still run, for apps whose `dispose` waits for them. @type {WeakMap<object, Set<Promise<void>>>} */
const runningCloseHooks = new WeakMap();

/**
 * Resolve once every `close` hook of these handlers has settled.
 * @param {object} handlers
 */
export async function closeHooksSettled(handlers) {
	const running = runningCloseHooks.get(handlers);
	while (running !== undefined && running.size > 0) await Promise.all(running);
}

/**
 * Invoke the app `close` hook inside the exception boundary. A throw or
 * rejection is logged and nothing else: the connection is already gone, and
 * the host's own teardown after the hook must still run.
 * @param {any} handlers - the object holding the app hooks
 * @param {any} ws
 * @param {any} context
 */
export function runCloseHook(handlers, ws, context) {
	const hook = handlers?.close;
	if (hook == null) return;
	let safeContext = context;
	if (typeof hook === 'function') {
		const message = context?.message;
		const retained = copyTransientArrayBuffer(message);
		if (retained !== message) safeContext = { ...context, message: retained };
	}
	const result = invokeLifecycleHook(handlers, hook, ws, safeContext, reportCloseHook, null);
	if (result === undefined || typeof handlers.dispose !== 'function') return;
	let running = runningCloseHooks.get(handlers);
	if (running === undefined) runningCloseHooks.set(handlers, running = new Set());
	const forget = () => { running.delete(settled); };
	const settled = Promise.resolve(result).then(forget, forget);
	running.add(settled);
}
