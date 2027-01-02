import { isTestInvariantFailure } from './assertions.js';
import { monotonicNow } from '../runtime.js';
import { compiledMembers } from './compiled-members.js';
import { copyTransientArrayBuffer, runMessageHook } from './hook-boundary.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { WS_PLATFORM } from './ws-symbols.js';

const DEFAULT_WINDOW_MS = 1000;
/** Least time between two notices of one kind to one connection, so a flood is not answered frame by frame. */
const NOTICE_INTERVAL_MS = 1000;
const MESSAGE_ADMISSION_KEYS = new Set([
	'perConnectionRate', 'globalRate',
	'perConnectionBytesRate', 'globalBytesRate', 'rateWindowMs',
	'perConnectionConcurrent', 'globalConcurrent', 'maxQueue'
]);
const STATIC_OVERLOAD_FRAMES = Object.freeze({
	'concurrency_limit:connection': '{"type":"message-overloaded","reason":"concurrency_limit","scope":"connection"}',
	'concurrency_limit:global': '{"type":"message-overloaded","reason":"concurrency_limit","scope":"global"}',
	'queue_full:connection': '{"type":"message-overloaded","reason":"queue_full","scope":"connection"}',
	'queue_full:global': '{"type":"message-overloaded","reason":"queue_full","scope":"global"}'
});

function limit(value, name, { positive = false } = {}) {
	if (value === undefined) return 0;
	if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
		throw new TypeError(`${name} must be ${positive ? 'a positive' : 'a non-negative'} safe integer.`);
	}
	return value;
}

/**
 * Validate and normalize the established-message admission options.
 *
 * Every limit is per worker. A zero limit is disabled. Rate permits use a
 * token bucket - the per-frame rates charge one token per frame, the byte
 * rates charge the incoming frame's byte length - while concurrency overflow
 * may wait in one bounded FIFO.
 *
 * @param {unknown} input
 * @param {string} [prefix]
 */
export function normalizeMessageAdmission(input, prefix = 'messageAdmission') {
	if (input === undefined) {
		return Object.freeze({
			perConnectionRate: 0,
			globalRate: 0,
			perConnectionBytesRate: 0,
			globalBytesRate: 0,
			rateWindowMs: DEFAULT_WINDOW_MS,
			perConnectionConcurrent: 0,
			globalConcurrent: 0,
			maxQueue: 0
		});
	}
	if (input === null || typeof input !== 'object' || Array.isArray(input)) {
		throw new TypeError(`${prefix} must be an object.`);
	}
	const value = /** @type {Record<string, unknown>} */ (input);
	const unknown = Object.keys(value).filter((key) => !MESSAGE_ADMISSION_KEYS.has(key));
	if (unknown.length > 0) {
		throw new TypeError(`${prefix} contains unsupported field${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}.`);
	}
	const perConnectionRate = limit(value.perConnectionRate, `${prefix}.perConnectionRate`);
	const globalRate = limit(value.globalRate, `${prefix}.globalRate`);
	const rateWindowMs = value.rateWindowMs === undefined
		? DEFAULT_WINDOW_MS
		: limit(value.rateWindowMs, `${prefix}.rateWindowMs`, { positive: true });
	const normalized = {
		perConnectionRate,
		globalRate,
		perConnectionBytesRate: limit(value.perConnectionBytesRate, `${prefix}.perConnectionBytesRate`),
		globalBytesRate: limit(value.globalBytesRate, `${prefix}.globalBytesRate`),
		rateWindowMs,
		perConnectionConcurrent: limit(value.perConnectionConcurrent, `${prefix}.perConnectionConcurrent`),
		globalConcurrent: limit(value.globalConcurrent, `${prefix}.globalConcurrent`),
		maxQueue: limit(value.maxQueue, `${prefix}.maxQueue`)
	};
	if (normalized.maxQueue > 0 && normalized.perConnectionConcurrent === 0 && normalized.globalConcurrent === 0) {
		throw new TypeError(`${prefix}.maxQueue requires perConnectionConcurrent or globalConcurrent.`);
	}
	return Object.freeze(normalized);
}

function computeRefilledTokens(bucket, capacity, windowMs, at) {
	if (bucket === null) return capacity;
	const elapsed = Math.max(0, at - bucket.updatedAt);
	return Math.min(capacity, bucket.tokens + elapsed * capacity / windowMs);
}

function commitBucket(bucket, tokens, at) {
	if (bucket === null) return { tokens, updatedAt: at };
	bucket.tokens = tokens;
	bucket.updatedAt = Math.max(bucket.updatedAt, at);
	return bucket;
}

class AdmissionDecision {
	/**
	 * @param {boolean | null} ok
	 * @param {string | undefined} reason
	 * @param {string | undefined} scope
	 * @param {number | undefined} retryAfterMs
	 * @param {boolean | undefined} queued
	 * @param {Promise<AdmissionDecision> | undefined} wait
	 * @param {any} state
	 * @param {((state: any) => void) | undefined} onRelease
	 */
	constructor(ok, reason, scope, retryAfterMs, queued, wait, state, onRelease) {
		this.ok = ok;
		this.reason = reason;
		this.scope = scope;
		this.retryAfterMs = retryAfterMs;
		this.queued = queued;
		this.wait = wait;
		this._state = state;
		this._onRelease = onRelease;
	}

	release() {
		const fn = this._onRelease;
		if (fn === undefined) return;
		this._onRelease = undefined;
		const state = this._state;
		this._state = undefined;
		fn(state);
	}
}

function rateRejection(scope, tokens, capacity, windowMs, cost = 1) {
	// A cost above the whole capacity can never be afforded; the delay until
	// the bucket is FULL is the honest floor of "not before then".
	return new AdmissionDecision(
		false,
		'rate_limit',
		scope,
		Math.max(1, Math.ceil((Math.min(cost, capacity) - tokens) * windowMs / capacity)),
		undefined,
		undefined,
		undefined,
		undefined
	);
}

function rejectDecision(reason, scope) {
	return new AdmissionDecision(false, reason, scope, undefined, undefined, undefined, undefined, undefined);
}

/**
 * Create a worker-local gate for application WebSocket messages.
 *
 * `enter()` never retains the native message buffer. It returns synchronously
 * so the caller can copy only frames that actually have to wait in the queue.
 *
 * @param {unknown} input
 * @param {() => number} [clock]
 */
export function createMessageAdmission(input, clock = monotonicNow) {
	const config = normalizeMessageAdmission(input);
	const enabled = config.perConnectionRate > 0 || config.globalRate > 0 ||
		config.perConnectionBytesRate > 0 || config.globalBytesRate > 0 ||
		config.perConnectionConcurrent > 0 || config.globalConcurrent > 0;
	/** @type {WeakMap<object, { active: number, queued: number, rate: { tokens: number, updatedAt: number } | null, bytes: { tokens: number, updatedAt: number } | null, notices: Map<string, number> | null, closed: boolean }>} */
	const connections = new WeakMap();
	/** @type {Array<{ ws: object, state: any, resolve: (value: any) => void }>} */
	const queue = [];
	let active = 0;
	/** @type {{ tokens: number, updatedAt: number } | null} */
	let globalBucket = null;
	/** @type {{ tokens: number, updatedAt: number } | null} */
	let globalBytesBucket = null;

	const stateFor = (ws) => {
		let state = connections.get(ws);
		if (state === undefined) {
			state = { active: 0, queued: 0, rate: null, bytes: null, notices: null, closed: false };
			connections.set(ws, state);
		}
		return state;
	};
	const canStart = (state) =>
		(config.globalConcurrent === 0 || active < config.globalConcurrent) &&
		(config.perConnectionConcurrent === 0 || state.active < config.perConnectionConcurrent);
	const releaseState = (state) => {
		active--;
		state.active--;
		drain();
	};
	const permit = (state) => {
		active++;
		state.active++;
		return new AdmissionDecision(true, undefined, undefined, undefined, undefined, undefined, state, releaseState);
	};
	const blockedScope = (state) =>
		config.perConnectionConcurrent > 0 && state.active >= config.perConnectionConcurrent
			? 'connection'
			: 'global';
	const drain = () => {
		for (;;) {
			let index = -1;
			for (let i = 0; i < queue.length; i++) {
				if (!queue[i].state.closed && canStart(queue[i].state)) {
					index = i;
					break;
				}
			}
			if (index === -1) return;
			const [entry] = queue.splice(index, 1);
			entry.state.queued--;
			entry.resolve(permit(entry.state));
		}
	};

	return Object.freeze(compiledMembers({
		enabled,
		config,
		get active() { return active; },
		get queued() { return queue.length; },
		/**
		 * @param {object} ws
		 * @param {number} [bytes] - the incoming frame's byte length, charged
		 * against the byte-rate buckets when they are configured. Defaults to 0
		 * so a caller without a frame in hand charges nothing by weight.
		 */
		enter(ws, bytes = 0) {
			if (!enabled) return permit(stateFor(ws));
			const state = stateFor(ws);
			if (state.closed) return rejectDecision('connection_closed', 'connection');

			const at = clock();
			const cost = bytes > 0 ? bytes : 0;
			// Every rate lane is CHECKED before any is CHARGED, so a frame refused
			// by a later lane leaves the earlier buckets untouched.
			let connTokens = -1;
			let globalTokens = -1;
			let connBytesTokens = -1;
			let globalBytesTokens = -1;
			if (config.perConnectionRate > 0) {
				connTokens = computeRefilledTokens(state.rate, config.perConnectionRate, config.rateWindowMs, at);
				if (connTokens < 1) {
					state.rate = commitBucket(state.rate, connTokens, at);
					return rateRejection('connection', connTokens, config.perConnectionRate, config.rateWindowMs);
				}
			}
			if (config.globalRate > 0) {
				globalTokens = computeRefilledTokens(globalBucket, config.globalRate, config.rateWindowMs, at);
				if (globalTokens < 1) {
					globalBucket = commitBucket(globalBucket, globalTokens, at);
					return rateRejection('global', globalTokens, config.globalRate, config.rateWindowMs);
				}
			}
			if (cost > 0 && config.perConnectionBytesRate > 0) {
				connBytesTokens = computeRefilledTokens(state.bytes, config.perConnectionBytesRate, config.rateWindowMs, at);
				if (connBytesTokens < cost) {
					state.bytes = commitBucket(state.bytes, connBytesTokens, at);
					return rateRejection('connection', connBytesTokens, config.perConnectionBytesRate, config.rateWindowMs, cost);
				}
			}
			if (cost > 0 && config.globalBytesRate > 0) {
				globalBytesTokens = computeRefilledTokens(globalBytesBucket, config.globalBytesRate, config.rateWindowMs, at);
				if (globalBytesTokens < cost) {
					globalBytesBucket = commitBucket(globalBytesBucket, globalBytesTokens, at);
					return rateRejection('global', globalBytesTokens, config.globalBytesRate, config.rateWindowMs, cost);
				}
			}
			if (connTokens >= 0) state.rate = commitBucket(state.rate, connTokens - 1, at);
			if (globalTokens >= 0) globalBucket = commitBucket(globalBucket, globalTokens - 1, at);
			if (connBytesTokens >= 0) state.bytes = commitBucket(state.bytes, connBytesTokens - cost, at);
			if (globalBytesTokens >= 0) globalBytesBucket = commitBucket(globalBytesBucket, globalBytesTokens - cost, at);

			if (canStart(state)) return permit(state);
			const scope = blockedScope(state);
			if (config.maxQueue === 0) return rejectDecision('concurrency_limit', scope);
			if (queue.length >= config.maxQueue || state.queued >= config.maxQueue) {
				return rejectDecision('queue_full', queue.length >= config.maxQueue ? 'global' : 'connection');
			}
			state.queued++;
			let resolve;
			const wait = new Promise((settle) => { resolve = settle; });
			queue.push({ ws, state, resolve });
			return new AdmissionDecision(null, undefined, undefined, undefined, true, wait, undefined, undefined);
		},
		/**
		 * The frame that tells a client about a refusal, or null when it had one
		 * for this reason and scope and neither a second nor `retryAfterMs` is over.
		 * @param {object} ws
		 * @param {{ reason: string, scope: string, retryAfterMs?: number }} rejection
		 */
		notice(ws, rejection) {
			const notices = stateFor(ws).notices ??= new Map();
			const kind = rejection.reason + rejection.scope;
			const at = clock();
			if (at < notices.get(kind)) return null;
			notices.set(kind, at + Math.max(NOTICE_INTERVAL_MS, rejection.retryAfterMs ?? 0));
			return messageOverloadedFrame(rejection);
		},
		/** Cancel queued work when its connection closes. Active work releases normally. @param {object} ws */
		close(ws) {
			const state = connections.get(ws);
			if (state === undefined) return;
			state.closed = true;
			for (let i = queue.length - 1; i >= 0; i--) {
				const entry = queue[i];
				if (entry.ws !== ws) continue;
				queue.splice(i, 1);
				state.queued--;
				entry.resolve(rejectDecision('connection_closed', 'connection'));
			}
			drain();
		}
	}));
}

/** @param {{ reason: string, scope: string, retryAfterMs?: number }} rejection */
export function messageOverloadedFrame(rejection) {
	const cached = STATIC_OVERLOAD_FRAMES[`${rejection.reason}:${rejection.scope}`];
	if (cached !== undefined && rejection.retryAfterMs === undefined) return cached;
	const frame = {
		type: 'message-overloaded',
		reason: rejection.reason,
		scope: rejection.scope
	};
	if (rejection.retryAfterMs !== undefined) frame.retryAfterMs = rejection.retryAfterMs;
	return JSON.stringify(frame);
}

/**
 * The byte weight a frame's context charges against the byte-rate buckets:
 * the incoming payload's length, 0 when the context carries none.
 * @param {any} context
 */
function contextBytes(context) {
	const length = context?.data?.byteLength;
	return typeof length === 'number' && length > 0 ? length : 0;
}

function retainedContext(context) {
	const data = context?.data;
	let retained = data;
	if (data instanceof ArrayBuffer) {
		retained = data.byteLength === 0 ? new ArrayBuffer(0) : data.slice(0);
	} else if (ArrayBuffer.isView(data)) {
		retained = data.byteLength === 0
			? new Uint8Array(0)
			: new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
	}
	return { ...context, data: retained };
}

function retainedHookContext(context, ownContext = false) {
	const data = context?.data;
	const retained = copyTransientArrayBuffer(data);
	if (retained === data) return context;
	if (ownContext) {
		context.data = retained;
		return context;
	}
	return { ...context, data: retained };
}

async function runQueuedAdmittedWork(wait, ws, queuedContext, work, onOverload) {
	const result = await wait;
	if (!result.ok) {
		if (result.reason !== 'connection_closed') {
			try { onOverload(ws, result); } catch {}
		}
		return;
	}
	try {
		return await work(ws, queuedContext);
	} catch (err) {
		containMessageWorkFailure(ws, err);
	} finally {
		result.release();
	}
}

/**
 * Attach failure containment (and optional permit release) to a thenable whose
 * `.then` property has already been read once. Never re-reads `result.then`,
 * and always returns a native Promise even if `result.constructor` throws or
 * `result` is a non-Promise thenable.
 *
 * @param {object} ws
 * @param {any} result
 * @param {Function} then
 * @param {(() => void) | null} onFinally
 * @returns {Promise<unknown>}
 */
function containThenable(ws, result, then, onFinally) {
	const onRejected = (err) => { containMessageWorkFailure(ws, err); };
	/** @type {Promise<unknown>} */
	let contained;
	if (then === Promise.prototype.then) {
		try {
			if (result.constructor === Promise) {
				contained = Promise.prototype.then.call(result, undefined, onRejected);
			} else {
				contained = new Promise((resolve, reject) => {
					then.call(result, resolve, reject);
				}).then(undefined, onRejected);
			}
		} catch (error) {
			contained = Promise.reject(error).then(undefined, onRejected);
		}
	} else {
		contained = new Promise((resolve, reject) => {
			then.call(result, resolve, reject);
		}).then(undefined, onRejected);
	}
	return onFinally === null ? contained : contained.finally(onFinally);
}

/**
 * Run one application-work lane through the established-message gate.
 * Protocol-control frames deliberately stay outside this boundary so clients
 * can still unsubscribe, request a fresh lease, or recover while application
 * work is saturated.
 *
 * `work` receives the socket and context separately so callers can pass a
 * stable function rather than allocating a closure for every hot-path frame.
 * Returns synchronously without allocating a Promise when work completes
 * synchronously and is not queued.
 *
 * @param {ReturnType<typeof createMessageAdmission>} admission
 * @param {object} ws
 * @param {any} context
 * @param {(ws: object, context: any) => unknown | Promise<unknown>} work
 * @param {(ws: object, rejection: { reason: string, scope: string, retryAfterMs?: number }) => void} onOverload
 */
export function runAdmittedMessageWork(admission, ws, context, work, onOverload) {
	if (!admission.enabled) return runContainedWork(ws, context, work);
	const decision = admission.enter(ws, contextBytes(context));
	if (decision.ok === null) {
		return runQueuedAdmittedWork(decision.wait, ws, retainedContext(context), work, onOverload);
	}
	if (!decision.ok) {
		if (decision.reason !== 'connection_closed') {
			try { onOverload(ws, decision); } catch {}
		}
		return;
	}
	let asyncWork = false;
	try {
		const result = work(ws, context);
		if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
			const then = /** @type {any} */ (result).then;
			if (typeof then === 'function') {
				const settled = containThenable(ws, result, then, () => { decision.release(); });
				asyncWork = true;
				return settled;
			}
		}
		return result;
	} catch (err) {
		containMessageWorkFailure(ws, err);
	} finally {
		if (!asyncWork) decision.release();
	}
}

/**
 * Run admitted work so that a throw or a rejection closes this connection
 * instead of escaping. The socket hosts do not await a message callback, so an
 * escape becomes an unhandled rejection, and under Node's default policy that
 * ends the worker and every connection on it. A synchronous result is handed
 * back as is, without an await, so the common path adds no microtask.
 *
 * @param {object} ws
 * @param {any} context
 * @param {(ws: object, context: any) => unknown} work
 * @returns {unknown}
 */
function runContainedWork(ws, context, work) {
	try {
		const result = work(ws, context);
		if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
			const then = /** @type {any} */ (result).then;
			if (typeof then === 'function') {
				return containThenable(ws, result, then, null);
			}
		}
		return result;
	} catch (error) {
		containMessageWorkFailure(ws, error);
	}
}

/**
 * Report a failure of the adapter's own work for one client frame and close
 * that connection with 1011, as a throwing message hook is closed. The cause
 * is reported server-side only; the client sees the close.
 *
 * @param {any} ws
 * @param {unknown} err
 */
export function containMessageWorkFailure(ws, err) {
	if (isTestInvariantFailure(err)) throw err;
	try {
		let requestId = null;
		try { requestId = ws.getUserData()?.[WS_PLATFORM]?.requestId ?? null; } catch { /* already closed */ }
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.websocket',
			event: 'ws.message-work.failed',
			severity: 'error',
			dataClass: 'application',
			message: 'Handling a client frame failed inside the adapter; the connection was closed.',
			attributes: { errorId: ADAPTER_ERROR_IDS.MESSAGE_WORK, requestId, error: diagnosticError(err) }
		});
	} catch { /* reporting must not prevent the close */ }
	try {
		if (typeof ws.end === 'function') ws.end(1011, 'Message handling error');
		else if (typeof ws.close === 'function') ws.close(1011, 'Message handling error');
	} catch {
		// The socket closed while the work was running; nothing is left to close.
	}
}

async function runQueuedAdmittedHook(wait, hook, ws, queuedContext, onOverload) {
	const result = await wait;
	if (!result.ok) {
		if (result.reason !== 'connection_closed') {
			try { onOverload(ws, result); } catch {}
		}
		return;
	}
	try {
		await runMessageHook(hook, ws, queuedContext);
	} finally {
		result.release();
	}
}

/**
 * Run an application message hook through the gate.
 *
 * Copies a transient payload buffer synchronously once on admission
 * (disabled, immediate, or queued) before uWebSockets.js detaches it on
 * callback return. Rejected frames and unmounted hooks skip the copy.
 *
 * @param {ReturnType<typeof createMessageAdmission>} admission
 * @param {unknown} hook
 * @param {object} ws
 * @param {any} context
 * @param {(ws: object, rejection: { reason: string, scope: string, retryAfterMs?: number }) => void} onOverload
 * @param {boolean} [ownContext=false]
 */
export function runAdmittedMessageHook(admission, hook, ws, context, onOverload, ownContext = false) {
	if (typeof hook !== 'function') return;
	if (!admission.enabled) return runMessageHook(hook, ws, retainedHookContext(context, ownContext));
	const decision = admission.enter(ws, contextBytes(context));
	if (decision.ok === null) {
		let queuedContext;
		try {
			queuedContext = retainedHookContext(context, ownContext);
		} catch (err) {
			decision.wait.then((result) => {
				if (result && result.ok) result.release();
			});
			throw err;
		}
		return runQueuedAdmittedHook(decision.wait, hook, ws, queuedContext, onOverload);
	}
	if (!decision.ok) {
		if (decision.reason !== 'connection_closed') {
			try { onOverload(ws, decision); } catch {}
		}
		return;
	}
	let ownedContext;
	try {
		ownedContext = retainedHookContext(context, ownContext);
	} catch (err) {
		decision.release();
		throw err;
	}
	let asyncHook = false;
	try {
		const result = runMessageHook(hook, ws, ownedContext);
		if (result !== undefined && result !== null && typeof result.then === 'function') {
			asyncHook = true;
			return result.finally(() => { decision.release(); });
		}
		return result;
	} finally {
		if (!asyncHook) decision.release();
	}
}
