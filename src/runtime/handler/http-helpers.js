import { WEBSOCKET_VERSION } from '../utils/ws-handshake.js';
import { setImmediateTimer } from '../runtime.js';
import { diagnosticError, emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { assert } from '../utils/assertions.js';
import { createRequestHold, REQUEST_COST, REQUEST_HOLD_MS } from '../utils/loop-hold.js';
import { framingRefusal } from '../utils/request-headers.js';
import { onWritable, stopWaiting } from '../utils/writable-wait.js';

// In normal operation a synchronous route answers or yields without installing
// any wrappers. During shutdown, and for a client that asked for the close, it
// also needs the HTTP connection close policy.
const pendingHttp = Symbol('pendingHttp');

// One for the thread, as there is one event loop.
const requestHold = createRequestHold();

/** Say so in the log and close the connection. Apart from closeLoopHold, which every request goes through. */
function refuseLoopHold(res) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.http',
		event: 'http.loop-held',
		severity: 'warn',
		dataClass: 'operational',
		message: 'A connection sent HTTP requests faster than they could be handled, kept everything else waiting and was closed.',
		attributes: { errorId: ADAPTER_ERROR_IDS.HTTP_LOOP_HELD, limitMs: REQUEST_HOLD_MS }
	});
	res.close();
	return true;
}

/**
 * Count a request, or work of that size, and close its connection when that one
 * keeps the event loop from everybody else (see createRequestHold). The response
 * must not have ended.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {number} [cost]
 * @returns {boolean} whether the connection is closed
 */
export function closeLoopHold(res, cost = REQUEST_COST) {
	return requestHold(res, cost) && refuseLoopHold(res);
}

/** A piece of a body from this size on costs less than its bytes take on the wire. */
const SMALL_CHUNK_BYTES = 1024;

/**
 * `closeLoopHold` for a piece of a request body. A chunked body can come in
 * pieces of one byte, each of them a call, and the limits of a body act only once
 * the loop turns. Larger pieces are not counted, so that no upload is too fast,
 * except when the body is `past` its limit and nobody wants the rest.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {number} length
 * @param {boolean} [past]
 */
export function closeBodyLoopHold(res, length, past = false) {
	return (past || length < SMALL_CHUNK_BYTES) && closeLoopHold(res, past ? REQUEST_COST : 1);
}

/**
 * @param {{ inflightRequests: number, closeHttp?: boolean }} counters
 * @param {(res: any, req: any) => void} handler
 * @param {(() => () => void) | null} [onPending] Omitted for admin requests.
 */
export function trackHttp(counters, handler, onPending = null) {
	return (res, req) => {
		if (closeLoopHold(res)) return;
		counters.inflightRequests++;
		let returned = false;
		try {
			// uWS closes the connection after this answer but does not say so.
			if (counters.closeHttp || req.getHeader('connection').toLowerCase() === 'close') {
				const pending = bindHttp(res);
				pending.closing = true;
				trackConnection(res, req, pending);
			}
			handler(res, req);
			returned = true;
		} finally {
			const pending = res[pendingHttp];
			if (returned && pending?.async && !pending.done) {
				pending.owner = counters;
				// This is the last chance to read req. Shutdown can begin
				// while the route is waiting for its body or first response.
				if (!pending.closing && !pending.started) trackConnection(res, req, pending);
				if (onPending) pending.release = onPending();
			} else counters.inflightRequests--;
		}
	};
}

function finishHttp(pending) {
	if (pending.done) return;
	pending.done = true;
	stopWaiting(pending.res);
	if (pending.owner) pending.owner.inflightRequests--;
	pending.release?.();
}

function trackConnection(res, req, pending) {
	pending.peerCloses = req.getHeader('connection').toLowerCase() === 'close';
	res.writeHeader = drainingHeader;
}

function drainingHeader(name, value) {
	const pending = this[pendingHttp];
	if ((pending.closing || pending.owner?.closeHttp) && name.toLowerCase() === 'connection') return this;
	return pending.writeHeader.call(this, name, value);
}

// uWS supplies the header with its native close flag, except when the peer
// already asked for closure. Some writes have no native close flag at all.
function markClose(res, pending, headerOnly = false) {
	if (!pending.closing && !pending.owner?.closeHttp) return false;
	if (headerOnly || pending.peerCloses) pending.writeHeader.call(res, 'connection', 'close');
	return true;
}

// tryEnd and chunked writes cannot carry the native close flag. Write the
// header before the first byte only. Passing true to end after write would
// insert a header into the body of an already committed response.
function startStream(res, pending) {
	pending.started = true;
	markClose(res, pending, true);
}

function firstWrite() {
	const pending = this[pendingHttp];
	startStream(this, pending);
	this.write = pending.write;
	return pending.write.apply(this, arguments);
}

// Preserve the native argument counts, return values and any outer metrics
// hooks. A successful write can be just one piece of a known-length stream.
function trackedEnd() {
	const pending = this[pendingHttp];
	const result = !pending.started && markClose(this, pending)
		? pending.end.call(this, arguments[0] ?? '', true)
		: pending.end.apply(this, arguments);
	finishHttp(pending);
	return result;
}

function trackedEndWithoutBody() {
	const pending = this[pendingHttp];
	// With no length (e.g. 204), a second argument would manufacture a length.
	const close = markClose(this, pending, !arguments.length);
	const result = close && arguments.length
		? pending.endWithoutBody.call(this, arguments[0], true)
		: pending.endWithoutBody.apply(this, arguments);
	finishHttp(pending);
	return result;
}

function trackedClose() {
	const pending = this[pendingHttp];
	const result = pending.close.apply(this, arguments);
	finishHttp(pending);
	return result;
}

function trackedTryEnd() {
	const pending = this[pendingHttp];
	if (!pending.started) startStream(this, pending);
	const result = pending.tryEnd.apply(this, arguments);
	if (result[1]) finishHttp(pending);
	return result;
}

function bindHttp(res) {
	let pending = res[pendingHttp];
	if (!pending) {
		pending = res[pendingHttp] = {
			res, owner: null, release: null, done: false, async: false, closing: false, started: false,
			write: res.write, writeHeader: res.writeHeader,
			end: res.end, endWithoutBody: res.endWithoutBody, close: res.close, tryEnd: res.tryEnd
		};
		res.write = firstWrite;
		res.end = trackedEnd;
		res.endWithoutBody = trackedEndWithoutBody;
		res.close = trackedClose;
		res.tryEnd = trackedTryEnd;
	}
	return pending;
}

/**
 * Register the abort handler for a response that may outlive its route.
 * uWS replaces this callback on each registration (including the handoff
 * to a body drain), so carry the same completion state into the new one.
 * @param {any} res
 * @param {() => void} callback
 * @param {boolean} [started] The first bytes are out already: no header may be
 *   written into the response later.
 */
export function onHttpAborted(res, callback, started = false) {
	const pending = bindHttp(res);
	pending.async = true;
	if (started) pending.started = true;
	res.onAborted(() => {
		finishHttp(pending);
		callback();
	});
}

const SMALL_BODY_BYTES = 64 * 1024;

/**
 * Finish a response whose whole body is in hand and does not change any more.
 *
 * It goes out by tryEnd: what the socket does not take stays in `body`, which
 * many connections may share, and the response stays open until the rest is out.
 * res.end() would copy the rest into a buffer of the connection and report the
 * response as finished, so every further request of the connection would add its
 * answer there. A request parsed behind an open response makes uWS close the
 * connection, which can cut the answer short.
 *
 * Takes the response's abort callback, for a small body only when a part has to
 * wait: it nearly always fits, and then costs one native call. tryEnd cannot carry
 * the native close flag.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {Uint8Array} body
 */
export function endBody(res, body) {
	const total = body.byteLength;
	const small = total <= SMALL_BODY_BYTES;
	/** @type {Uint8Array | null} */
	let pending = body;
	const abort = () => { pending = null; };
	if (!small) onHttpAborted(res, abort);
	if (res.tryEnd(body, total)[1]) pending = null;
	if (pending === null) return;
	if (small) onHttpAborted(res, abort, true);
	onWritable(res, (offset) => {
		if (pending === null) return true;
		let writable = false;
		res.cork(() => {
			if (pending === null) {
				writable = true;
				return;
			}
			const [ok, finished] = res.tryEnd(pending.subarray(offset), total);
			writable = ok || pending === null;
			if (finished) pending = null;
		});
		return writable;
	});
}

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
	onHttpAborted(res, () => { aborted = true; });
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
 * @param {boolean} [closeConnection] close once written, for a body the
 *   server will not read to its end
 */
export function send413(res, closeConnection = false) {
	res.cork(() => {
		res.writeStatus('413 Content Too Large');
		res.writeHeader('content-type', 'text/plain');
		res.end('Content Too Large', closeConnection);
	});
}

// How much of a request body it will not use the server reads and discards:
// past its budget for a 413, and past what had arrived when nothing used the
// body any more for every other answer. An answer decided while such a body
// is still arriving is written once the rest has been read and discarded, so
// a client that sends its whole body before it reads the response still reads
// that answer. Closing earlier makes the kernel reset the connection under
// bytes still in flight, and the reset can reach the client before the answer
// does.
//
// 8 MiB lets a photo or a document sent to a form behind the default 512 KiB
// budget, or a body a few MiB over any larger budget, finish and read its 413.
// Past it the answer closes the connection. Discarding costs one native read
// buffer at a time and no copy, and the rest must keep up with the receive
// timeout uWebSockets arms for every body still arriving, 160 KiB within each
// 8 to 12 seconds, or the connection times out.
export const DRAIN_ALLOWANCE = 8 * 1024 * 1024;

/**
 * The most a request whose body goes unused makes the server read in all: its
 * budget when that is finite, and the allowance past it.
 *
 * @param {number} budget
 * @returns {number}
 */
export function drainLimit(budget) {
	return (Number.isFinite(budget) ? budget : 0) + DRAIN_ALLOWANCE;
}

/**
 * The framing question asked of a request whose header set was not collected,
 * by walking its header lines: a lookup cannot tell a header sent twice or sent
 * empty from one sent once or not at all. Answers as `framingRefusal` does for
 * the first value of each, and names a framing header that arrived more than
 * once after that, as `collectRequestHeaders` does. A walk costs more than a
 * lookup, so only a refusal asks it.
 *
 * @param {{ forEach(callback: (key: string, value: string) => void): void }} req
 * @returns {'transfer-encoding' | 'content-length' | null}
 */
export function scanFraming(req) {
	/** @type {string | undefined} */
	let transferEncoding;
	/** @type {string | undefined} */
	let contentLength;
	/** @type {'transfer-encoding' | 'content-length' | null} */
	let repeated = null;
	req.forEach((key, value) => {
		if (key === 'transfer-encoding') {
			if (transferEncoding === undefined) transferEncoding = value;
			else if (repeated === null) repeated = 'transfer-encoding';
		} else if (key === 'content-length') {
			if (contentLength === undefined) contentLength = value;
			else if (repeated === null) repeated = 'content-length';
		}
	});
	return framingRefusal(transferEncoding, contentLength) ?? repeated;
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
 * Write a refusal decided before any body reader exists, for a request whose
 * framing has one reading. A request that frames no body gets it at once. One
 * whose body fits the drain limit gets it once the body has arrived, read and
 * discarded, and keeps its connection: a next request starts where the body
 * ends. A declared length past the limit gets the refusal at once, which
 * closes the connection. A chunked body that runs past it gets it at the check
 * phase, with the response pending until then, as a framing refusal does (see
 * deferFramingRefusal): a refusal ended inside this read would have its close
 * flag reset by a request pipelined behind the body, and that request would be
 * served.
 *
 * The wait is bounded the way uWS bounds every body still arriving: a pending
 * response whose request has a data handler times out when less than 160 KiB
 * of the body arrives within one native timeout, 8 to 12 seconds, and the
 * refusal goes with the connection. So this must run inside the route handler,
 * before it returns: uWS arms that timeout only for a data handler installed
 * by then, and discards body bytes that arrive before one exists. It takes the
 * response's abort callback.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {boolean} chunked
 * @param {number} length the declared Content-Length, NaN without one
 * @param {number} budget what the request may have read: the route's budget
 *   for a 413, zero for a refusal of anything else
 * @param {(close: boolean) => void} write ends the response, closing the
 *   connection with it when `close` is set
 */
function refuseUnread(res, chunked, length, budget, write) {
	if (!chunked && !(length > 0)) {
		write(false);
		return;
	}
	const limit = drainLimit(budget);
	if (!chunked && length > limit) {
		write(true);
		return;
	}
	let reading = true;
	let gone = false;
	let read = 0;
	onHttpAborted(res, () => { gone = true; });
	res.onData((chunk, isLast) => {
		// uWS still hands over chunks behind an answer that has gone out.
		if (gone || closeBodyLoopHold(res, chunk.byteLength, !reading) || !reading) return;
		if (isLast) {
			reading = false;
			write(false);
		} else if ((read += chunk.byteLength) > limit) {
			reading = false;
			setImmediateTimer(() => {
				if (gone) return;
				gone = true;
				write(true);
			});
		}
	});
}

/**
 * `refuseUnread` for a refusal written before the headers are collected, so
 * before anything has asked whether the framing has one reading. The header
 * lines are walked for that first: a Content-Length or Transfer-Encoding sent
 * twice or sent empty leaves the server and a sender in front disagreeing
 * about where the body ends, and the refusal closes the connection at the
 * check phase instead (`framing`, by default the plain-text framing refusal).
 * uWS frames a request as chunked for any nonempty Transfer-Encoding.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {import('uWebSockets.js').HttpRequest} req
 * @param {(close: boolean) => void} write
 * @param {() => void} [framing] answers a framing that has two readings
 */
export function refuseRequest(res, req, write, framing) {
	if (scanFraming(req) !== null) {
		if (framing) framing();
		else sendFramingRefusal(res, req.getMethod() === 'head');
		return;
	}
	refuseUnread(res, req.getHeader('transfer-encoding') !== '', parseInt(req.getHeader('content-length'), 10), 0, write);
}

/**
 * `refuseUnread` for a refusal of a request whose headers were collected.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {Record<string, string>} headers
 * @param {(close: boolean) => void} write
 * @param {number} [budget]
 */
export function refuseHeaders(res, headers, write, budget = 0) {
	refuseUnread(res, headers['transfer-encoding'] !== undefined, parseInt(headers['content-length'], 10), budget, write);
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
 * @param {string} [text]
 */
export function send500(res, requestId, headOnly = false, closeConnection = false, text = 'Internal Server Error') {
	res.cork(() => {
		res.writeStatus('500 Internal Server Error');
		res.writeHeader('content-type', 'text/plain');
		if (requestId) res.writeHeader('x-request-id', requestId);
		endText(res, text, headOnly, closeConnection);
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
