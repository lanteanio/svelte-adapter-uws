import { REQUEST_CLOSED_DETAIL } from '../error-registry.js';

/**
 * Classify a failed send without probing a successful request. Native sockets
 * can retain their user data after closing, but transport methods then throw.
 * @param {{ getBufferedAmount(): number }} ws
 */
export function requestSendFailureDetail(ws) {
	try { ws.getBufferedAmount(); }
	catch { return REQUEST_CLOSED_DETAIL.NEVER_SENT; }
	return REQUEST_CLOSED_DETAIL.SEND_FAILED;
}

/**
 * The time a request may take. A longer delay than this ceiling makes a Node
 * timer fire at once.
 * @param {{ timeoutMs?: number } | undefined} options
 * @param {number} [fallback]
 */
export function requestTimeoutMs(options, fallback = 5000) {
	return Math.min((options && options.timeoutMs) || fallback, 0x7fffffff);
}
