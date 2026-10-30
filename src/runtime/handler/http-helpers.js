import { WEBSOCKET_VERSION } from '../utils/ws-handshake.js';
import { setImmediateTimer } from '../runtime.js';
import { diagnosticError } from '../diagnostic.js';
import { assert } from '../utils/assertions.js';

// What a body read rejects with once the body passes its budget. The transport
// has answered 413, or cut the response short, by then.
export class PayloadTooLargeError extends Error {
	constructor() {
		super('Payload too large');
	}
}

// Uppercase method lookup - avoids a string allocation from toUpperCase() per SSR request.
// uWS returns lowercase; the Request constructor expects uppercase.
export const METHODS = /** @type {Record<string, string>} */ ({
	get: 'GET', head: 'HEAD', post: 'POST', put: 'PUT',
	delete: 'DELETE', patch: 'PATCH', options: 'OPTIONS'
});

// The fetch specification forbids exactly these three methods, so `new Request()`
// throws a TypeError for them. That throw surfaced as a generic 500 AND emitted a
// full error-severity diagnostic per request, so probing TRACE was a one-line way
// to fill an operator's error log. They can never reach an application route, so
// they are refused at the edge with the status the RFC requires. The list is
// fixed by the specification rather than by what a given Node happens to reject,
// and it is checked only for methods the METHODS map does not carry, so no
// supported method pays for it.
export const FORBIDDEN_METHODS = new Set(['connect', 'trace', 'track']);

// RFC 9110: a 405 response MUST generate an Allow header. These are the methods
// METHODS carries, which is what this adapter can actually deliver to a route.
const ALLOW_HEADER = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';

/**
 * Finish a generated response whose payload is a short ASCII text. A HEAD
 * request gets the same status and headers and NO payload: uWS writes whatever
 * `end()` is handed, and a client stops reading a HEAD response at the header
 * terminator (RFC 9112 6.3), so payload bytes written after it sit in the
 * connection buffer and are parsed as the start of the next response on a
 * keep-alive connection. Content-Length still names the entity size, exactly as
 * it does for the GET.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {string} text ASCII, so its length is its byte length
 * @param {boolean} headOnly
 * @param {boolean} [closeConnection] end the TCP connection with the response,
 *   for a refusal that leaves the connection's remaining bytes untrustworthy
 */
export function endText(res, text, headOnly, closeConnection = false) {
	if (headOnly) res.endWithoutBody(text.length, closeConnection);
	else res.end(text, closeConnection);
}

/**
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {boolean} [headOnly]
 * @param {boolean} [closeConnection] see `endText`
 */
export function send405(res, headOnly = false, closeConnection = false) {
	res.cork(() => {
		res.writeStatus('405 Method Not Allowed');
		res.writeHeader('allow', ALLOW_HEADER);
		res.writeHeader('content-type', 'text/plain');
		endText(res, 'Method Not Allowed', headOnly, closeConnection);
	});
}

/**
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {boolean} [headOnly]
 * @param {boolean} [closeConnection] see `endText`
 */
export function send400(res, headOnly = false, closeConnection = false) {
	res.cork(() => {
		res.writeStatus('400 Bad Request');
		res.writeHeader('content-type', 'text/plain');
		// No `connection: close` written here: uWS emits the field itself for a
		// response finished with its close flag, and writing one too puts it on
		// the wire twice.
		endText(res, 'Bad Request', headOnly, closeConnection);
	});
}

/**
 * Refuse a request whose framing two readings disagree about, and end its
 * connection before anything behind it is dispatched.
 *
 * The answer waits for the check phase with the response still pending. uWS
 * resets a finished response's close flag when the parser dispatches the next
 * request from the same read, so a 400 ended inline would leave the connection
 * open and serve the bytes behind it. A response still pending when the parser
 * reaches a further request makes uWS close the connection before dispatching
 * it, without the refusal. A request with nothing behind it gets the refusal
 * and the close here.
 *
 * Takes the response's abort callback, so it must run before any other is
 * installed.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {() => void} write ends the response with its close flag set
 */
export function deferFramingRefusal(res, write) {
	let aborted = false;
	res.onAborted(() => { aborted = true; });
	setImmediateTimer(() => { if (!aborted) write(); });
}

/**
 * The plain-text 400 for an ambiguous framing (see `deferFramingRefusal`).
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {boolean} [headOnly]
 */
export function sendFramingRefusal(res, headOnly = false) {
	deferFramingRefusal(res, () => send400(res, headOnly, true));
}

/**
 * A WebSocket handshake refused by `webSocketHandshakeRefusal`: 400, or 426
 * naming the version the client should retry with (RFC 6455 4.4).
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {400 | 426} status
 */
export function sendHandshakeRefusal(res, status) {
	if (status === 400) {
		send400(res);
		return;
	}
	res.cork(() => {
		res.writeStatus('426 Upgrade Required');
		res.writeHeader('upgrade', 'websocket');
		res.writeHeader('connection', 'Upgrade');
		res.writeHeader('sec-websocket-version', WEBSOCKET_VERSION);
		res.writeHeader('content-type', 'text/plain');
		res.end('Upgrade Required');
	});
}

/**
 * No HEAD flag: a 413 answers a request body, which a HEAD never carries.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {boolean} [closeConnection] close once written, so uWS does not
 *   read and discard the refused remainder to reach a next request
 */
export function send413(res, closeConnection = false) {
	res.cork(() => {
		res.writeStatus('413 Content Too Large');
		res.writeHeader('content-type', 'text/plain');
		res.end('Content Too Large', closeConnection);
	});
}

/**
 * Does this request frame a body that still has bytes to come? Framing was
 * validated where the headers were collected: a Transfer-Encoding is chunked,
 * and a Content-Length is digits.
 *
 * @param {Record<string, string>} headers
 * @returns {boolean}
 */
export function declaresBody(headers) {
	return headers['transfer-encoding'] !== undefined || parseInt(headers['content-length'], 10) > 0;
}

/**
 * The same question asked of the native request, for a refusal written before
 * the headers are collected: it closes the connection when a body is coming,
 * so uWS does not read and discard that body to reach a next request. uWS
 * frames a request as chunked for any nonempty Transfer-Encoding, and only
 * refusals read these two headers.
 *
 * @param {import('uWebSockets.js').HttpRequest} req
 * @returns {boolean}
 */
export function requestDeclaresBody(req) {
	return req.getHeader('transfer-encoding') !== '' || parseInt(req.getHeader('content-length'), 10) > 0;
}

/**
 * Finish a response that carries no content, choosing what to say about its
 * length. A 204 never reports one: RFC 9110 8.6 forbids Content-Length there.
 * A 304 reports one only when the app declared it, because the header is
 * permitted on a 304 only when it names the length of the 200's content, and
 * a zero on a 304 for a rendered page is never that. A HEAD is the same
 * case: the header may only name the GET's content length, and the Response
 * carries that only when whoever built it declared it - SvelteKit does for a
 * rendered page, an app answering HEAD itself does by hand - so a HEAD
 * reports the declared length or none. Every other bodyless response names zero, whatever
 * it declared: a length with no bytes behind it would leave the client
 * waiting for them. With no length reported uWS emits neither Content-Length
 * nor Transfer-Encoding.
 *
 * uWS.js takes the close flag only together with a length, so an answer that
 * reports none cannot close the connection, and keeps it.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {number} status
 * @param {string | null | undefined} declaredLength the response's own
 *   Content-Length header, when it carries one
 * @param {boolean} headOnly the request was a HEAD
 * @param {boolean} [closeConnection]
 */
export function endBodyless(res, status, declaredLength, headOnly, closeConnection = false) {
	if (status === 204) res.endWithoutBody();
	else if (status === 304 || headOnly) {
		const length = declaredLength ? parseInt(declaredLength, 10) : NaN;
		if (Number.isSafeInteger(length) && length >= 0) res.endWithoutBody(length, closeConnection);
		else res.endWithoutBody();
	} else res.endWithoutBody(0, closeConnection);
}

/**
 * Whether endBodyless can carry the close flag for this answer to a request
 * other than HEAD: only when it reports a length (see there). A HEAD never
 * has a body to close behind.
 *
 * @param {number} status
 * @param {string | null | undefined} declaredLength
 */
export function bodylessCanClose(status, declaredLength) {
	if (status === 204) return false;
	if (status !== 304) return true;
	const length = declaredLength ? parseInt(declaredLength, 10) : NaN;
	return Number.isSafeInteger(length) && length >= 0;
}

/**
 * A network-error Response has status 0, which cannot be written as an HTTP
 * final response. Validate before any application headers or cookies escape.
 *
 * @param {number} status
 */
export function assertResponseStatus(status) {
	if (!(Number.isInteger(status) && status >= 200 && status <= 999)) {
		throw new RangeError('Response has no valid final HTTP status: ' + status);
	}
}

/**
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {string} [requestId]
 * @param {boolean} [headOnly]
 * @param {boolean} [closeConnection]
 */
export function send500(res, requestId, headOnly = false, closeConnection = false) {
	res.cork(() => {
		res.writeStatus('500 Internal Server Error');
		res.writeHeader('content-type', 'text/plain');
		if (requestId) res.writeHeader('x-request-id', requestId);
		endText(res, 'Internal Server Error', headOnly, closeConnection);
	});
}

/**
 * The rejection handler at the end of a request lane's promise chain. The lane
 * answers every failure it can inside the chain, so a rejection that gets here
 * is an adapter defect. The connection closes if the response may still be
 * open, so the request does not hang; `done` releases what the request holds;
 * and the escape is recorded as an invariant violation under `category`. That
 * logs it in production, where an unhandled rejection would end the process,
 * and throws in tests, where it has to fail the run.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {{ aborted: boolean }} state
 * @param {string} category
 * @param {unknown} error
 * @param {() => void} done
 */
export function settleEscapedRequest(res, state, category, error, done) {
	if (!state.aborted) {
		try { res.cork(() => res.close()); } catch { /* the response already ended */ }
	}
	done();
	assert(false, category, { error: diagnosticError(error) });
}
