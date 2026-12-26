import { responseConnectionHeaders, responseContentLength, isResponseHopHeader, responseHeaderBytes } from '../utils/response-headers.js';
import { origin, get_origin, resolveTransportAddress, isTrustedProxyPeer, bodyLimitFor, ADMIN_PATH } from './config.js';
import { onHttpAborted, METHODS, FORBIDDEN_METHODS, send405, endBodyless, bodylessCanClose, assertResponseStatus, declaresBody, refuseRequest, refuseHeaders, deferFramingRefusal, settleEscapedRequest, endBody } from './http-helpers.js';
import { readBody, answerBody } from './ssr.js';
import { openRequestSignal, closeRequestSignal } from './state-pool.js';
import { collectRequestHeaders, createRequest, isFramingHeader } from '../utils/request-headers.js';
import { wsModule } from '../ws-handler-bridge.js';
import { recordTraceException, traceHttp, tracingEnabled } from '../tracing.js';
import { incomingTraceContext } from './trace-parent.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { readResponseBytes, discardResponseBody } from './response-body.js';

function runAdminHandler(request, res, state, span, headOnly) {
	return Promise.resolve()
		.then(() => wsModule.admin(request))
		.then(async (response) => {
			if (state.aborted) { discardResponseBody(response); return; }
			if (!(response instanceof Response)) {
				let close = answerBody(state);
				if (close !== false) {
					close = await close;
					if (close === null || state.aborted) return;
				}
				state.responseStarted = true;
				sendAdminError(res, 500, 'internal error', headOnly, close);
				return;
			}
			try { assertResponseStatus(response.status); }
			catch (error) { discardResponseBody(response); throw error; }
			return writeAdminResponse(res, response, state, headOnly);
		})
		.catch(async (err) => {
			if (state.aborted) return;
			recordTraceException(span, err);
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.admin',
				event: 'admin.handler-failed',
				severity: 'error',
				dataClass: 'application',
				message: 'The admin handler failed; the request was answered 500.',
				attributes: { error: diagnosticError(err) }
			});
			if (state.aborted || state.responseStarted) return;
			let close = answerBody(state);
			if (close !== false) {
				close = await close;
				if (close === null || state.aborted || state.responseStarted) return;
			}
			state.responseStarted = true;
			sendAdminError(res, 500, 'internal error', headOnly, close);
		});
}

// Reserved admin / observability route. The app's WebSocket handler may export
// an `admin(request)` function (svelte-realtime's auth-gated introspection
// handler is the canonical one); when present, the adapter mounts it at the
// reserved `/__realtime/*` prefix BEFORE the SSR catch-all so admin traffic
// never hits page routing.
//
// This is pure transport plumbing: it bridges a uWS HTTP request to the
// framework-agnostic Web `Request` -> `Response` contract the app handler
// speaks, and writes the response back. ALL authorization lives in the app
// handler (it is handed the full Request, headers and all, and decides); the
// adapter never inspects or short-circuits the auth decision. A handler that
// throws or rejects yields a generic 500 with no detail leaked to the client.

/**
 * Write a small JSON error body for a transport-level failure (the app handler
 * threw, or the request could not be constructed). The app handler owns all
 * application-level status codes; this only covers the plumbing failing.
 *
 * A HEAD request gets the status and headers and no payload (see
 * `endText` in http-helpers.js for why the bytes must not be written).
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {number} status
 * @param {string} message
 * @param {boolean} [headOnly]
 * @param {boolean} [closeConnection] for a refusal that leaves the
 *   connection's remaining bytes untrustworthy
 */
function sendAdminError(res, status, message, headOnly = false, closeConnection = false) {
	const body = JSON.stringify({ error: message });
	res.cork(() => {
		res.writeStatus(String(status));
		res.writeHeader('content-type', 'application/json');
		res.writeHeader('cache-control', 'no-store');
		res.writeHeader('x-content-type-options', 'nosniff');
		// uWS writes `connection: close` itself for the flag below.
		if (headOnly) res.endWithoutBody(Buffer.byteLength(body), closeConnection);
		else res.end(body, closeConnection);
	});
}

/**
 * Write a Web `Response` back to the uWS response. Admin payloads are small
 * fully-buffered JSON, so the whole body is read into one Buffer and written
 * in a single cork (one syscall) - no streaming/backpressure machinery. A
 * default `x-content-type-options: nosniff` is filled in when the handler did
 * not set one, matching the SSR response writer.
 *
 * A HEAD request takes the handler's headers and the body's length, never its
 * bytes. What a bodyless 204 or 304 says about its length is endBodyless's
 * rule.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {Response} response
 * @param {{ aborted: boolean, responseStarted?: boolean, body?: any, cancelResponse: (() => void) | null }} state -
 *   a disconnect calls `cancelResponse`, which stops the body read
 * @param {boolean} [headOnly]
 */
async function writeAdminResponse(res, response, state, headOnly = false) {
	let body = null;
	try {
		if (response.body) body = await readResponseBytes(response.body, state);
	} catch {
		if (state.aborted || state.responseStarted) return;
		let close = answerBody(state);
		if (close !== false) {
			close = await close;
			if (close === null || state.aborted || state.responseStarted) return;
		}
		state.responseStarted = true;
		sendAdminError(res, 500, 'internal error', headOnly, close);
		return;
	}
	if (state.aborted || state.responseStarted) return;
	let close = state.body ? state.body.answer((body !== null && body.byteLength > 0) || bodylessCanClose(response.status, responseContentLength(response.headers))) : false;
	if (close !== false) {
		close = await close;
		if (close === null || state.aborted || state.responseStarted) return;
	}
	state.responseStarted = true;
	res.cork(() => {
		res.writeStatus(String(response.status));
		let hasContentTypeOptions = false;
		const nominated = responseConnectionHeaders(response.headers);
		for (const [key, value] of response.headers) {
			// Framing belongs to this writer; set-cookie is
			// emitted via getSetCookie() so multiple cookies are not folded.
			if (key === 'content-length' || key === 'set-cookie' || key === 'date' || isResponseHopHeader(key, nominated)) continue;
			if (key === 'x-content-type-options') hasContentTypeOptions = true;
			res.writeHeader(key, responseHeaderBytes(value));
		}
		if (!hasContentTypeOptions) res.writeHeader('x-content-type-options', 'nosniff');
		for (const cookie of nominated?.has('set-cookie') ? [] : response.headers.getSetCookie()) {
			res.writeHeader('set-cookie', responseHeaderBytes(cookie));
		}
		if (body && body.byteLength) {
			if (headOnly) res.endWithoutBody(body.byteLength);
			else if (close) res.end(body, true);
			else endBody(res, body);
		} else {
			endBodyless(res, response.status, responseContentLength(response.headers), headOnly, close);
		}
	});
}

let mounted = false;

/**
 * Record that the admin route was actually registered. Called by the route
 * registration itself rather than recomputing its condition, so the two cannot
 * disagree about whether the prefix is reserved on this instance.
 */
export function markAdminRouteMounted() {
	mounted = true;
}

/**
 * Is the admin route mounted? The main request edge asks before refusing a
 * target that resolves into the prefix: without the mount both spellings reach
 * the app anyway, so there is no lane for them to disagree about.
 *
 * @returns {boolean}
 */
export function adminRouteMounted() {
	return mounted;
}

/**
 * uWS handler for the reserved `/__realtime/*` route. Reads the request off the
 * stack-allocated `req` synchronously, builds a Web `Request`, hands it to the
 * app's `admin(request)` handler, and writes the resulting `Response` back.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {import('uWebSockets.js').HttpRequest} req
 */
export function handleAdminRequest(res, req) {
	// === SYNCHRONOUS PHASE ===
	// uWS HttpRequest is stack-allocated - read everything before any await.
	const method = req.getMethod();
	const pathname = req.getUrl();
	const query = req.getQuery();
	// Same refusal as the main request edge: this route builds a Request too, so
	// a forbidden method would throw here for the same reason.
	const mapped = METHODS[method];
	// A body sent along is never read: the refusal waits for it to be
	// discarded, within the drain limit. Framing with two readings gets this
	// lane's 400 instead, which closes the connection.
	if (mapped === undefined && FORBIDDEN_METHODS.has(method)) {
		return refuseRequest(res, req, (close) => send405(res, false, close),
			() => deferFramingRefusal(res, () => sendAdminError(res, 400, 'bad request', false, true)));
	}
	const METHOD = mapped || method.toUpperCase();
	// uWS routes HEAD to this `any` mount like every other method; every write
	// below takes this so the payload stays off the wire for it.
	const headOnly = METHOD === 'HEAD';

	// Repeated header lines are merged per header class. A repeated framing /
	// identity header cannot be merged into one meaning, and the admin handler
	// authorizes off these headers, so an ambiguous one is refused here rather
	// than handed on as whichever line happened to arrive last.
	/** @type {Record<string, string>} */
	const headers = {};
	const ambiguousHeader = collectRequestHeaders(req, headers);
	if (ambiguousHeader !== null) {
		if (isFramingHeader(ambiguousHeader)) deferFramingRefusal(res, () => sendAdminError(res, 400, 'bad request', headOnly, true));
		else refuseRequest(res, req, (close) => sendAdminError(res, 400, 'bad request', headOnly, close));
		return;
	}

	// Shared abort flag, mandatory uWS pattern: set onAborted before any async
	// work so an aborted request never writes to a freed response. Not pooled:
	// nothing else ever owns it, so its body is never released early.
	/** @type {{ aborted: boolean, responseStarted: boolean, bodyReceived: boolean, body: any, cancelResponse: (() => void) | null }} */
	const state = { aborted: false, responseStarted: false, bodyReceived: false, body: null, cancelResponse: null };
	/** @type {import('../utils/request-signal.js').RequestAbort | null} */
	let controller = null;
	// Aborted as the SSR lane aborts it: on a disconnect before the body arrived.
	// The disconnect also stops the read of the handler's Response body.
	onHttpAborted(res, () => {
		state.aborted = true;
		state.body?.fail();
		state.cancelResponse?.();
		if (!state.bodyReceived) controller?.abort();
	});

	// `get_origin` derives the base origin from the Host (and proxy) headers
	// when ORIGIN is unset - the zero-config default. It throws on a missing /
	// malformed Host (or PROTOCOL/PORT header), which a client can trivially
	// trigger, so it MUST be guarded: an unguarded throw here escapes the uWS
	// callback as an unhandled synchronous exception (the request would hang).
	// A usable origin is the client's responsibility, so this is a 400.
	// A refusal before the body is read is written once a body still coming
	// has been read and discarded, within the drain limit. It takes the abort
	// callback: nothing below has started by then.
	const carriesBody = !headOnly && METHOD !== 'GET' && declaresBody(headers);
	/** @param {boolean} close */
	const badRequest = (close) => sendAdminError(res, 400, 'bad request', headOnly, close);
	const adminAddr = resolveTransportAddress(res);
	const directPeerTrusted = isTrustedProxyPeer(adminAddr.direct, adminAddr.effective);
	let base_origin;
	try {
		base_origin = origin || get_origin(headers, directPeerTrusted);
	} catch {
		refuseHeaders(res, headers, badRequest);
		return;
	}
	const url = query ? `${pathname}?${query}` : pathname;

	// The route matched the RAW path, and building a Request NORMALIZES dot
	// segments. So `/__realtime/../reflect` matches `/__realtime/*`, reaches
	// this handler, and hands the app's `admin()` a request whose pathname is
	// `/reflect` - a path outside the prefix that was routed, and outside the
	// namespace the handler's own dispatch and authorization are written
	// against. The path that was ROUTED and the path the handler is TOLD about
	// have to be the same one; when normalization moves it out of the prefix
	// the request is ambiguous, and it is refused rather than resolved in
	// either party's favour.
	//
	// Parsed once here and reused for the Request below, so the comparison
	// costs no extra allocation on a route that is cold by construction. Before
	// the body is read, too: an ambiguous request should not stream one first.
	// A percent-encoded `..%2f` is NOT a segment separator and normalizes to
	// nothing, so it keeps the prefix and passes here, as it should.
	let parsed;
	try {
		parsed = new URL(base_origin + url);
	} catch {
		refuseHeaders(res, headers, badRequest);
		return;
	}
	if (ADMIN_PATH !== false &&
		parsed.pathname !== ADMIN_PATH &&
		!parsed.pathname.startsWith(ADMIN_PATH + '/')) {
		refuseHeaders(res, headers, badRequest);
		return;
	}

	// GET/HEAD carry no body, and neither does a request without a length or
	// chunked framing; others stream through readBody under the
	// body budget for this path (the admin router may grow POST endpoints). A
	// declared Content-Length over the budget is refused early with 413 before
	// any body is read, mirroring the SSR handler.
	let body;
	if (carriesBody) {
		const bodyLimit = bodyLimitFor(METHOD, url);
		let contentLengthHint = NaN;
		const cl = parseInt(headers['content-length'], 10);
		if (!isNaN(cl)) {
			if (cl > bodyLimit) {
				refuseHeaders(res, headers, (close) => sendAdminError(res, 413, 'payload too large', false, close), bodyLimit);
				return;
			}
			contentLengthHint = cl;
		}
		body = readBody(res, bodyLimit, state, contentLengthHint);
	} else if (METHOD !== 'GET' && METHOD !== 'HEAD') {
		// No body is a body that has arrived in full (see the SSR lane).
		state.bodyReceived = true;
	}

	// Opened here, past every early answer above, so a request refused before
	// it reaches the handler never registers one.
	controller = openRequestSignal();
	let request;
	try {
		request = createRequest(parsed, {
			method: METHOD,
			headers,
			body,
			// @ts-expect-error - duplex is required when a body stream is attached
			duplex: 'half'
		}, controller);
	} catch {
		// A method token the Request constructor refuses, for one. The body
		// reader is already installed and is settled before this answer.
		closeRequestSignal(controller);
		if (!state.aborted) {
			const close = answerBody(state);
			if (close === false) sendAdminError(res, 400, 'bad request', headOnly, false);
			else void close.then((closing) => { if (closing !== null && !state.aborted) sendAdminError(res, 400, 'bad request', headOnly, closing); });
		}
		return;
	}

	// === ASYNC PHASE ===
	// Resolve through Promise.resolve so a synchronous throw inside the app
	// handler is caught here too, not just a rejected promise.
	const opened = controller;
	const done = () => closeRequestSignal(opened);
	const escaped = (error) => settleEscapedRequest(res, state, 'admin.request-escaped', error, done);
	if (!tracingEnabled) {
		void runAdminHandler(request, res, state, null, headOnly).then(done, escaped);
		return;
	}
	traceHttp('adapter.http.admin', res, {
		kind: 'server',
		parent: incomingTraceContext(headers, directPeerTrusted),
		attributes: { 'http.request.method': METHOD, 'http.route.type': 'admin' }
	}, (span) => runAdminHandler(request, res, state, span, headOnly).then(done, escaped));
}
