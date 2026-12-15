import { statePool, requestSignals } from './state.js';

const STATE_POOL_MAX = 256;

/**
 * Abort a pooled request state's lazy signal without forcing an
 * AbortController allocation when the app never inspected `request.signal`.
 * @this {any}
 * @param {any} [reason]
 */
function abortPooledState(reason) {
	if (this.signalAborted) return;
	this.signalAborted = true;
	this.abortReason = reason;
	if (this.controller !== null) this.controller.abort(reason);
}

/**
 * Lazily materialize the AbortController/AbortSignal on first `request.signal`
 * access so SSR requests that never read `request.signal` pay zero allocation.
 * @this {any}
 * @returns {AbortSignal}
 */
function getPooledSignal() {
	if (this.controller === null) {
		const controller = new AbortController();
		if (this.signalAborted) controller.abort(this.abortReason);
		this.controller = controller;
		this.signal = controller.signal;
	}
	return this.controller.signal;
}

export function acquireState() {
	const s = statePool.pop();
	if (s) {
		s.aborted = false;
		s.responseStarted = false;
		s.closedByServer = false;
		s.bodyReceived = false;
		s.signal = null;
		s.controller = null;
		s.detachSignal = null;
		s.signalAborted = false;
		s.abortReason = undefined;
		return s;
	}
	return {
		aborted: false,
		responseStarted: false,
		closedByServer: false,
		bodyReceived: false,
		body: null,
		cancelResponse: null,
		signal: null,
		controller: null,
		detachSignal: null,
		signalAborted: false,
		abortReason: undefined,
		abort: abortPooledState,
		getSignal: getPooledSignal
	};
}

/** @param {{ aborted: boolean, responseStarted: boolean, closedByServer: boolean, bodyReceived: boolean, body: { release: () => void } | null, cancelResponse: (() => void) | null, signal: AbortSignal | null, controller?: AbortController | null, detachSignal?: (() => void) | null, signalAborted?: boolean, abortReason?: any }} s */
export function releaseState(s) {
	// Detach any request closure still referencing this pooled state before
	// clearing its fields so post-release `request.signal` reads observe this
	// request's final abort state and never alias a later request's signal.
	s.detachSignal?.();
	s.detachSignal = null;
	// The signal and the body stream belong to the request that just finished;
	// a pooled state must not keep either reachable. The body is detached
	// first, so no timer of its own acts on the next owner.
	s.body?.release();
	s.body = null;
	s.signal = null;
	s.controller = null;
	s.signalAborted = false;
	s.abortReason = undefined;
	s.cancelResponse = null;
	if (statePool.length < STATE_POOL_MAX) statePool.push(s);
}

/**
 * The AbortController an SSR or admin request's `request.signal` comes from,
 * registered while the request is in flight. It aborts when the client goes
 * away during GET or HEAD, before a request body arrives in full, or
 * when shutdown stops waiting for the request. An
 * application that awaits slow work can pass the signal on and stop with it.
 */
export function openRequestSignal() {
	const controller = new AbortController();
	requestSignals.add(controller);
	return controller;
}

/** @param {{ abort: (reason?: any) => void }} controller */
export function registerRequestSignal(controller) {
	requestSignals.add(controller);
}

/** @param {{ abort: (reason?: any) => void }} controller */
export function closeRequestSignal(controller) {
	requestSignals.delete(controller);
}
