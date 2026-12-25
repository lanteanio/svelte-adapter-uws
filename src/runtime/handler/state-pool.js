import { statePool, requestSignals } from './state.js';
import { RequestAbort } from '../utils/request-signal.js';

const STATE_POOL_MAX = 256;

export function acquireState() {
	const s = statePool.pop();
	if (s) {
		s.aborted = false;
		s.responseStarted = false;
		s.closedByServer = false;
		s.bodyReceived = false;
		return s;
	}
	return {
		aborted: false,
		responseStarted: false,
		closedByServer: false,
		bodyReceived: false,
		body: null,
		cancelResponse: null,
		signal: null
	};
}

/** @param {{ aborted: boolean, responseStarted: boolean, closedByServer: boolean, bodyReceived: boolean, body: { release: () => void } | null, cancelResponse: (() => void) | null, signal: RequestAbort | null }} s */
export function releaseState(s) {
	// The signal and the body stream belong to the request that just finished;
	// a pooled state must not keep either reachable. The body is detached
	// first, so no timer of its own acts on the next owner.
	s.body?.release();
	s.body = null;
	s.signal = null;
	s.cancelResponse = null;
	if (statePool.length < STATE_POOL_MAX) statePool.push(s);
}

/**
 * What ends an SSR or admin request's `request.signal`, registered while the
 * request is in flight. It aborts when the client goes
 * away during GET or HEAD, before a request body arrives in full, or
 * when shutdown stops waiting for the request. An
 * application that awaits slow work can pass the signal on and stop with it.
 */
export function openRequestSignal() {
	const controller = new RequestAbort();
	requestSignals.add(controller);
	return controller;
}

/** @param {RequestAbort} controller */
export function closeRequestSignal(controller) {
	requestSignals.delete(controller);
}
