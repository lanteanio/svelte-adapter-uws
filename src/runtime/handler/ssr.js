// Substituted by the adapter's build step; free identifiers until then.
/* global WS_OPTIONS */
/* global ENV_PREFIX */
import * as zlib from 'node:zlib';
const { brotliCompressSync, brotliCompress, gzipSync, gzip, constants: zlibConstants } = zlib;
const zstdCompressSync = typeof zlib.zstdCompressSync === 'function' ? zlib.zstdCompressSync : null;
const zstdCompress = typeof zlib.zstdCompress === 'function' ? zlib.zstdCompress : null;
const ZSTD_OPTIONS = zstdCompressSync && zlibConstants.ZSTD_c_compressionLevel !== undefined
	? { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } }
	: undefined;
const BR_SYNC_OPTIONS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 2 } };
const BR_ASYNC_OPTIONS = { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } };
const GZ_OPTIONS = { level: 6 };
import { responseChunkBytes } from './response-body.js';
import { bodyIsSpent, discardBody, noteEmptyBody, readReady, readReadyChunks, releaseReadAllowance } from './response-read.js';
import { negotiateEncoding } from '../utils/content-coding.js';
import { createRequest } from '../utils/request-headers.js';
import { responseConnectionHeaders, responseContentLength, isResponseHopHeader, responseHeaderBytes } from '../utils/response-headers.js';
import { server } from '../_init.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { resolveRequestId, writeChunkWithBackpressure } from '../utils.js';
import { randomUuid, setTimer, clearTimer, setImmediateTimer, clearImmediateTimer } from '../runtime.js';
import { onHttpAborted, PayloadTooLargeError, send400, send413, send500, endBodyless, bodylessCanClose, assertResponseStatus, declaresBody, refuseHeaders, drainLimit, DRAIN_ALLOWANCE, closeBodyLoopHold } from './http-helpers.js';
import { WRITABLE_LIMIT_MS, drainUnnoticed, onWritable, silenceGuard } from '../utils/writable-wait.js';
import { untrustedHop } from '../utils/trusted-proxies.js';
import { canonicalizeAddress } from '../utils/address.js';
import { TurnoverMap } from '../utils/turnover-map.js';
import { is_tls, origin, address_header, bodyLimitFor, get_origin, isTrustedProxyPeer, WS_COMPRESSION_ON, trusted_proxies, resolveClientIp } from './config.js';
import { platform } from './platform.js';
import { base as basePath, routePatterns } from '../manifest-bridge.js';
import { declaresBodyPastCap, isDedupBufferable, readBodyUpTo, requestMayShare, responseMayBeCompressed, responseMayBeShared, PublicKeys } from './ssr-dedup.js';
import { recordTraceException, traceHttp, tracingEnabled } from '../tracing.js';
import { incomingTraceContext } from './trace-parent.js';

// Maximum number of requests, across all keys, that render as leaders or
// read an answer into the sharing buffer at once (ssrHeld).
const MAX_SSR_DEDUP = 500;

// Maximum number of Accept values with a render in flight for one key, and
// with a recent public answer remembered for one key.
const MAX_SSR_DEDUP_ACCEPTS = 4;

// Maximum response body size (bytes) that may be shared across waiters.
// Responses larger than this are not shared  - each waiter makes its own call.
const MAX_SSR_DEDUP_BODY = 512 * 1024;

/**
 * @typedef {Pick<Response, 'status' | 'headers' | 'body'>} WritableResponse
 * @typedef {{
 *   response: WritableResponse,
 *   body: Uint8Array,
 *   headerTuples: ReturnType<typeof extractResponseHeaders> | null,
 *   br?: Uint8Array | Promise<Uint8Array>,
 *   gzip?: Uint8Array | Promise<Uint8Array>,
 *   zstd?: Uint8Array | Promise<Uint8Array>
 * }} SharedResponse
 */

/**
 * @typedef {{
 *   accept: string | undefined,
 *   departed: boolean,
 *   settled: boolean,
 *   result: SharedResponse | null,
 *   waiters: Set<(shared: SharedResponse | null) => void> | null
 * }} InflightRender
 */

/**
 * In-flight SSR dedup map. Key is method, origin and target (see sharingKey).
 * Value is the renders in flight for that key, one per Accept: the leader's
 * Accept, whether it settled null because the leader's client went away,
 * whether it has settled and its SharedResponse (or null), and a lazily
 * allocated set of waiter callbacks so a waiter whose own client disconnects
 * can detach and release immediately without retaining references on the leader.
 * @type {TurnoverMap<string, InflightRender[]>}
 */
const ssrInflight = new TurnoverMap();
let ssrHeld = 0;

/**
 * The render in flight for `key` and `accept`, if there is one.
 *
 * @param {string} key
 * @param {string | undefined} accept
 * @returns {InflightRender | undefined}
 */
function inflightRender(key, accept) {
	const renders = ssrInflight.get(key);
	if (renders !== undefined) {
		for (let i = 0; i < renders.length; i++) if (renders[i].accept === accept) return renders[i];
	}
	return undefined;
}

/**
 * Wait for an in-flight render to settle, releasing immediately if this
 * waiter's client disconnects so the waiter drops its entry from `entry.waiters`
 * and retains no reference on the leader.
 *
 * @param {InflightRender} entry
 * @param {{ aborted: boolean, cancelResponse?: (() => void) | null }} state
 * @returns {SharedResponse | null | Promise<SharedResponse | null>}
 */
function waitForRender(entry, state) {
	if (state.aborted) return null;
	if (entry.settled) return entry.result;
	return new Promise((resolve) => {
		let done = false;
		/** @param {SharedResponse | null} value */
		const finish = (value) => {
			if (done) return;
			done = true;
			if (state.cancelResponse === onAbort) state.cancelResponse = null;
			if (entry.waiters !== null) {
				entry.waiters.delete(finish);
				if (entry.waiters.size === 0) entry.waiters = null;
			}
			resolve(value);
		};
		const onAbort = () => finish(null);
		if (entry.waiters === null) entry.waiters = new Set();
		entry.waiters.add(finish);
		state.cancelResponse = onAbort;
		if (state.aborted) onAbort();
	});
}

// Keys a render answered publicly within the last 30 s, with up to four
// Accept values each: only a request for one of them, with one of those
// values, leads a render others may wait for (see PublicKeys). A key of up
// to 2048 characters and an Accept of up to 512 are held.
const ssrPublic = new PublicKeys({ keys: 1024, accepts: MAX_SSR_DEDUP_ACCEPTS, ttl: 30000, keyLength: 2048, acceptLength: 512 });

/**
 * The dedup key of an uncredentialed GET, or null when it renders on its own.
 *
 * base_origin is part of the key so virtual-hosting deployments (one uWS
 * instance behind multiple `Host` aliases) keep per-tenant dedup buckets -
 * SvelteKit consults `request.url`'s host when rendering, so the response IS
 * host-dependent. Accept is not part of the key, which would hash the whole
 * header on every request; a waiter instead joins only a render whose leader
 * sent the same Accept, since SvelteKit picks a page or an endpoint, and an
 * HTML or a JSON error body, from it.
 *
 * @param {string} base_origin
 * @param {string} url
 * @param {Record<string, string>} headers
 * @returns {string | null}
 */
function sharingKey(base_origin, url, headers) {
	return requestMayShare(headers) ? 'GET\0' + base_origin + '\0' + url : null;
}

// When Content-Length is known and fits in this threshold, pre-allocate
// a single Buffer and fill it as chunks arrive instead of creating a
// separate Buffer per chunk. Reduces GC pressure for typical form/JSON bodies.
const SMALL_BODY_THRESHOLD = 65536;

// Dynamic response compression: only compress text content types within
// [COMPRESS_MIN_SIZE, MAX_DYNAMIC_COMPRESS_BYTES]. Static files use build-time
// precompression and are never affected by this. Bodies up to the limit of their
// coding compress on the event loop, larger ones on libuv's threadpool: the loop
// also carries every WebSocket, and gzip takes the longest of the three.
const COMPRESS_MIN_SIZE = 1024;
const SYNC_COMPRESS_MAX_BYTES = { gzip: 8 * 1024, br: 64 * 1024, zstd: 64 * 1024 };
export const MAX_DYNAMIC_COMPRESS_BYTES = 1024 * 1024;

/**
 * Compress a dynamic SSR body above its synchronous limit on libuv's
 * threadpool. Returns `body` unchanged when compression does not shrink it.
 *
 * @param {Uint8Array} body
 * @param {'zstd' | 'br' | 'gzip'} chosen
 * @returns {Promise<Uint8Array>}
 */
function compressDynamicAsync(body, chosen) {
	return new Promise((resolve, reject) => {
		const cb = (/** @type {Error | null} */ err, /** @type {Buffer} */ out) => {
			if (err) reject(err);
			else resolve(out.byteLength < body.byteLength ? out : body);
		};
		if (chosen === 'zstd' && zstdCompress !== null) {
			if (ZSTD_OPTIONS !== undefined) zstdCompress(body, ZSTD_OPTIONS, cb);
			else zstdCompress(body, cb);
		} else if (chosen === 'br') {
			brotliCompress(body, BR_ASYNC_OPTIONS, cb);
		} else {
			gzip(body, GZ_OPTIONS, cb);
		}
	});
}

// BREACH defense: dynamic compression of credentialed responses turns the
// response length into a side channel that leaks any secret reflected
// alongside attacker-influenced input (CSRF tokens, session IDs, API keys
// in the page body). Skip compression on every request that carries a
// `Cookie` or `Authorization` header. Apps that have audited their pages
// for BREACH defenses (random per-response masking, prefix randomization,
// no secrets reflected with attacker input) can opt back in via
// `websocket.compressCredentialedResponses: true`.
const COMPRESS_CREDENTIALED = WS_OPTIONS?.compressCredentialedResponses === true;

const COMPRESSIBLE_TYPES = new Set([
	'text/html', 'text/css', 'text/plain', 'text/xml', 'text/javascript',
	'text/csv', 'text/markdown',
	'application/json', 'application/xml', 'application/javascript',
	'application/xhtml+xml', 'application/ld+json', 'application/manifest+json',
	'application/rss+xml', 'application/atom+xml',
	'image/svg+xml'
]);

// A Content-Range that counts bytes. The unit is not case-sensitive.
const BYTE_RANGE = /^bytes(?:[ \t]|$)/i;

// Bytes the request stream queues before it asks uWS to stop reading.
const BODY_HIGH_WATER_MARK = 64 * 1024;

// uWS pause() stops polling the socket for reads AND writes and disables its
// timeout, so a peer that goes away while paused is noticed only once input
// is polled again. Each pause therefore lasts at most uWS's own HTTP idle
// timeout: then the socket is resumed for one more poll than a read needs, so
// a disconnect queued behind the waiting bytes shows, and is paused again
// while the stream queue is still full. A read by the consumer resumes it
// earlier, and the next pause starts a fresh limit.
//
// The pause is taken once the current read pass is over (setImmediate), never
// inside it. uSockets keeps reading a socket for as long as each read fills its
// whole 512 KiB buffer, whatever the poll says, and uWS re-arms its timeout as
// those bytes arrive; a pause taken mid-pass would be undone that way, and one
// still standing when the last chunk arrives could only be lifted by resume(),
// which arms a 10 s timeout that nothing switches off once no body is coming.
const BODY_PAUSE_LIMIT_MS = 10000;

// An answer held for the rest of its body is bounded the way uWS bounds a
// pending body, whose timeout the adapter cannot rely on: a writable event on
// a backed-up response sets it to none. While the socket is not paused, the
// rest has to arrive at 16 KiB/s or more, measured over each period; a period
// that falls short ends the wait and the connection with it.
const BODY_WAIT_LIMIT_MS = 10000;
const BODY_WAIT_BYTES = 16 * 1024 * (BODY_WAIT_LIMIT_MS / 1000);

const BODY_STRATEGY = { highWaterMark: BODY_HIGH_WATER_MARK, size: (chunk) => chunk.byteLength };

// No body timer may hold the process open on its own.
const unref = (timer) => {
	if (typeof timer?.unref === 'function') timer.unref();
	return timer;
};

/**
 * One request body bridged from uWS into a ReadableStream under a byte budget.
 * A class so a request pays for one object and one data callback; the timer
 * callbacks are only made when a timer is armed.
 *
 * The lane that owns the request reaches it as `state.body`:
 * - `fail()` from the abort callback ends a read in progress;
 * - `streamStarts()` before the first write of a streamed response, and
 *   `answer(canClose)` (through answerBody) before the write that ends one;
 * - `release()` from releaseState, after which neither `res` nor `state` is
 *   touched again, so a pooled state never sees writes from a finished request.
 *
 * Once a response ends, uWS invalidates `res`, so nothing could close the
 * connection after it, and it would give the connection no idle timeout once a
 * body arriving later completed. So no answer leaves a connection open behind a
 * body that has not arrived in full. A body something still holds is read on
 * until it has, under the same backpressure, and its answer waits for that.
 * The rest of a body nothing reads, or whose reader stopped taking chunks, is
 * read and discarded, and its answer waits for it too, so a client that sends
 * its whole body before it reads still reads the answer; the 413 for a body
 * past its budget waits the same way. The connection closes behind the answer
 * once the client stops sending, or once the discarded rest runs past its
 * drain allowance (see DRAIN_ALLOWANCE and unused). Every answer resumes a
 * paused socket first - uWS cannot drain a response while paused - and ends
 * pausing for the request.
 */
class RequestBody {
	/**
	 * @param {import('uWebSockets.js').HttpResponse} res
	 * @param {number} limit
	 * @param {any} state
	 * @param {number} contentLength - Known Content-Length (NaN if unknown)
	 */
	constructor(res, limit, state, contentLength) {
		this.res = res;
		this.limit = limit;
		this.state = state;
		this.buf = contentLength >= 0 && contentLength <= SMALL_BODY_THRESHOLD && contentLength <= limit
			? Buffer.alloc(contentLength)
			: null;
		this.declared = contentLength;   // NaN without a Content-Length
		this.drainEnd = Infinity;        // once unused: where the discarded rest may end
		this.controller = null;
		this.size = 0;
		this.complete = false;   // the last chunk arrived
		this.settled = false;    // the stream takes no more bytes
		this.refused = false;    // the budget was exceeded
		this.refusal = 0;        // its 413: 1 reading the rest, 2 closing, 3 written or gone
		this.drained = 0;        // bytes read past the budget
		this.live = true;        // `res` may be called: not ended, aborted or released
		this.pausable = true;
		this.responding = false;
		this.finalized = false;
		this.closing = false;    // once finalized: close with the answer, or null for no answer
		this.paused = false;
		this.pausedAt = 0;       // what the reader had taken when the pause began
		this.waiting = null;     // an answer held until the rest arrives
		this.canClose = true;    // whether that answer can carry Connection: close
		this.passCheck = null;
		this.waitTimer = null;
		this.waitBytes = 0;
		this.keepUpCheck = null;
		this.polled = false;     // a pause limit ran out: poll once more before pausing
		this.pauseTask = null;
		this.pauseTimer = null;
		this.held = null;        // over TLS: what the read under way has brought
		this.begin = null;       // over TLS: starts the app
		this.stream = new ReadableStream(this, BODY_STRATEGY);
	}

	// Underlying source of the stream.
	start(controller) {
		this.controller = controller;
		if (this.state.aborted) {
			this.settled = true;
			this.live = false;
			controller.error(new Error('Request aborted'));
			return;
		}
		this.state.body = this;
		// Install synchronously: native chunks arriving while the route is
		// awaiting authentication must never be lost before the first pull.
		this.res.onData((chunk, isLast) => {
			if (this.holdsLoop(chunk.byteLength)) return;
			if (is_tls) this.afterRead(chunk, isLast);
			else this.onData(chunk, isLast);
		});
	}

	// Closes the connection when small pieces of the body, or those past what is
	// read of it, keep the event loop from everybody else.
	holdsLoop(length) {
		if (!this.live && this.refusal !== 1 && this.refusal !== 2) return false;
		const held = this.held;
		// Not for the app any more once the connection closes: to hand thousands of
		// held pieces over would keep the event loop as long again.
		this.held = null;
		if (closeBodyLoopHold(this.res, length, this.refusal === 2 || this.size > this.drainEnd)) return true;
		this.held = held;
		return false;
	}

	// uWS hands out a large TLS read in parts, and a write on any connection in
	// between makes it drop the parts still to come. So the app, which may answer
	// a chunk at once, sees the body after the read, or with its last chunk: no
	// part of it can be dropped then, and a request behind it in the same read
	// finds the answer written. Chunks the app does not get need no wait, and it
	// gets a small body of known length only as a whole.
	afterRead(chunk, isLast) {
		const held = this.held?.bytes ?? 0;
		if (isLast || this.buf !== null || this.settled || this.refused || chunk.byteLength > this.limit - this.size - held) {
			this.flushHeld();
			this.onData(chunk, isLast);
			if (isLast) this.begin?.();
			return;
		}
		if (this.held === null) {
			this.held = { bytes: 0, chunks: [] };
			setImmediateTimer(() => this.flushHeld());
			// Behind the flush and what the app reads of it, but in front of the
			// next read, which would be held on top of a full queue.
			this.pauseTask ??= setImmediateTimer(() => this.pauseAfterRead());
		}
		this.held.bytes += chunk.byteLength;
		this.held.chunks.push(chunk.slice(0));
	}

	flushHeld() {
		if (this.held === null) return;
		const { chunks } = this.held;
		this.held = null;
		for (const chunk of chunks) this.onData(chunk, false, true);
	}

	// The read that brought the head may hold more of the body, so the app starts
	// after it, or once the body is complete.
	appMayStart() {
		return new Promise((resolve) => {
			this.begin = resolve;
			setImmediateTimer(resolve);
		});
	}

	pull() { this.resume(); }

	cancel() {
		// Discard, not retain, what still arrives. Never touch the stream
		// controller after it was closed.
		this.settle();
		// A held answer no longer has a reader to wait for, and waits for the
		// rest to be discarded instead, within the drain allowance.
		const fits = this.unused();
		if (this.waiting !== null && this.canClose && !fits) this.closeAfterRead();
	}

	// Nothing uses the body any more: its rest is read and discarded for the
	// answer, up to the drain allowance past what had arrived by now, and never
	// past the budget, which refuses it. The end is fixed the first time. Says
	// whether a declared rest fits; one of undeclared length is stopped at the
	// end as it arrives (see onData).
	unused() {
		if (this.drainEnd === Infinity) this.drainEnd = Math.min(this.limit, this.size + DRAIN_ALLOWANCE);
		return !(this.declared > this.drainEnd);
	}

	closeAfterRead() {
		if (this.passCheck !== null) return;
		this.passCheck = setImmediateTimer(() => {
			this.passCheck = null;
			if (this.waiting !== null) this.endWait(true);
		});
	}

	// `owned`: the chunk is a copy already, not memory uWS takes back.
	onData(chunk, isLast, owned = false) {
		const length = chunk.byteLength;
		if (this.refused) {
			if (this.refusal === 1) this.drain(length, isLast);
			return;
		}
		const buf = this.buf;
		// Bytes discarded after a cancel still count, so cancelling never lifts
		// the budget.
		if (length > this.limit - this.size || (buf !== null && length > buf.byteLength - this.size)) {
			this.refuse();
			if (this.refusal === 1) this.drain(length, isLast);
			return;
		}
		this.size += length;
		if (isLast) {
			this.complete = true;
			// Request.signal follows receipt on the wire, including a body the
			// app did not consume. Released requests no longer own their state.
			if (this.live) this.state.bodyReceived = true;
			if (this.waiting !== null) this.endWait(false);
		} else if (this.waitTimer !== null && (this.waitBytes += length) >= BODY_WAIT_BYTES) {
			this.armWait();
		}
		if (this.settled) {
			// A discarded rest past its end. A close waits for this read pass
			// to end with the answer still pending, so uWS closes before it
			// dispatches a request behind the body rather than serve it.
			if (this.waiting !== null && this.size > this.drainEnd) {
				if (this.canClose) this.closeAfterRead();
				else this.stopWaiting();
			}
			return;
		}
		// Once response writes need the socket, an unclaimed body cannot apply
		// native backpressure. Refuse the late read before copying a chunk that
		// would exceed the queue. A reader already held by the app can finish.
		if (this.responding && buf === null && length > this.controller.desiredSize && !this.stream.locked) {
			this.settle(new Error('Request body not read'));
			this.unused();
			return;
		}
		if (buf !== null) buf.set(new Uint8Array(chunk), this.size - length);
		else if (length !== 0) this.controller.enqueue(owned ? Buffer.from(chunk) : Buffer.from(new Uint8Array(chunk)));
		if (isLast) {
			if (buf !== null) this.controller.enqueue(buf.subarray(0, this.size));
			this.controller.close();
			this.settle();
			return;
		}
		if (buf !== null || this.controller.desiredSize > 0) return;
		if (this.pausable) {
			// The rest of this read pass still arrives and is held within the
			// byte budget.
			if (this.pauseTask === null && !this.paused && this.live) this.pauseTask = setImmediateTimer(() => this.pauseAfterRead());
		} else if (this.waiting !== null) this.checkKeepsUp();
	}

	// Never while a response may be written: uWS polls neither direction while
	// paused, and a partial write would re-arm both behind this flag.
	pauseAfterRead() {
		this.pauseTask = null;
		if (!this.pausable || !this.live || this.paused || this.settled || this.controller.desiredSize > 0) return;
		if (this.polled) {
			// Bytes that waited out the limit came in this pass; an end of stream
			// behind them is only read by the next poll.
			this.polled = false;
			this.pauseTask = setImmediateTimer(() => this.pauseAfterRead());
			return;
		}
		this.paused = true;
		this.res.pause();
		this.pausedAt = this.size + this.controller.desiredSize;
		// A paused client is held back, not slow: a held answer stops counting
		// its pace until the socket is read again.
		if (this.waitTimer !== null) { clearTimer(this.waitTimer); this.waitTimer = null; }
		this.pauseTimer = unref(setTimer(() => this.onPauseLimit(), BODY_PAUSE_LIMIT_MS));
	}

	onPauseLimit() {
		this.pauseTimer = null;
		// An answer is held for a reader that took nothing in a whole limit: it
		// has stopped. Its read fails, and the answer waits for the rest to be
		// discarded instead, within the drain allowance.
		if (this.waiting !== null && this.size + this.controller.desiredSize === this.pausedAt) {
			this.settle(new Error('Request body not read'));
			if (!this.unused()) this.stopWaiting();
			return;
		}
		this.polled = true;
		this.resume();
	}

	stopPauseTimers() {
		if (this.pauseTask !== null) { clearImmediateTimer(this.pauseTask); this.pauseTask = null; }
		if (this.pauseTimer !== null) { clearTimer(this.pauseTimer); this.pauseTimer = null; }
	}

	resume() {
		if (!this.paused) return;
		this.paused = false;
		this.stopPauseTimers();
		if (this.live) this.res.resume();
		if (this.waiting !== null && this.waitTimer === null) this.armWait();
	}

	// `res` is gone (aborted, or the response ended elsewhere): forget the
	// pause without calling it.
	detach() {
		this.live = false;
		this.paused = false;
		this.stopPauseTimers();
	}

	// A response under way cannot be paused under, so the reader of a body
	// whose end waits for it has to keep up: a queue still full once this read
	// pass is over fails the body, and the end waits for the rest to be
	// discarded instead.
	checkKeepsUp() {
		if (this.keepUpCheck !== null) return;
		this.keepUpCheck = setImmediateTimer(() => {
			this.keepUpCheck = null;
			if (this.waiting === null || this.settled || this.controller.desiredSize > 0) return;
			this.settle(new Error('Request body not read'));
			if (!this.unused()) this.stopWaiting();
		});
	}

	settle(error) {
		if (this.settled) return;
		this.settled = true;
		if (this.keepUpCheck !== null) { clearImmediateTimer(this.keepUpCheck); this.keepUpCheck = null; }
		this.resume();
		if (error) this.controller.error(error);
	}

	refuse() {
		this.refused = true;
		this.settle(new PayloadTooLargeError());
		if (!this.live) return;
		// SvelteKit or user code can catch a failed body read. The transport
		// still owns its limit and answers independently: an abrupt close once
		// a response is under way, otherwise a 413 once the rest has been
		// discarded (see drain). A live body is never released yet, so the
		// state is still this request's. The 413 needs neither the state nor
		// the lane, which hands the state back without waiting for it, so the
		// abort callback becomes this body's own.
		this.live = false;
		this.state.aborted = true;
		if (this.responding) this.res.cork(() => this.res.close());
		else {
			this.refusal = 1;
			onHttpAborted(this.res, () => { this.refusal = 3; });
		}
		if (this.waiting !== null) this.endWait(null);
		else this.finish(null);
	}

	// The rest of a refused body is read and discarded, and its 413 written
	// once the last of it has arrived. Past the drain limit the 413 closes the
	// connection, written at the check phase with the response pending until
	// then, as a framing refusal is (see deferFramingRefusal): a 413 ended
	// inside this read would have its close flag reset by a request pipelined
	// behind the body, and that request would be served. Nothing is written to
	// the response before either, so the native receive timeout bounds a
	// client that stops sending.
	drain(length, isLast) {
		if (isLast) {
			this.refusal = 3;
			send413(this.res, false);
		} else if (this.size + (this.drained += length) > drainLimit(this.limit)) {
			this.refusal = 2;
			setImmediateTimer(() => {
				if (this.refusal !== 2) return;
				this.refusal = 3;
				send413(this.res, true);
			});
		}
	}

	fail() {
		this.flushHeld();
		this.detach();
		this.settle(new Error('Request aborted'));
		if (this.waiting !== null) this.endWait(null);
		else this.finish(null);
	}

	// The answer is decided: whether it closes the connection, or null when it
	// must not be written. The socket is read again for it, and nothing calls
	// `res` for the body after this but the 413 of a refused one (see drain).
	finish(close) {
		this.pausable = false;
		this.resume();
		this.finalized = true;
		this.live = false;
		this.closing = close;
		return close;
	}

	// Resolve a held answer with its decision (see finish).
	endWait(close) {
		const resolve = this.waiting;
		this.waiting = null;
		if (this.passCheck !== null) { clearImmediateTimer(this.passCheck); this.passCheck = null; }
		if (this.waitTimer !== null) { clearTimer(this.waitTimer); this.waitTimer = null; }
		this.finish(close);
		resolve(close);
	}

	// Each period of a held answer starts afresh once enough of the rest came.
	armWait() {
		if (this.waitTimer !== null) clearTimer(this.waitTimer);
		this.waitBytes = 0;
		this.waitTimer = unref(setTimer(() => this.onWaitLimit(), BODY_WAIT_LIMIT_MS));
	}

	onWaitLimit() {
		this.waitTimer = null;
		if (this.waiting === null) return;
		if (this.canClose && !this.settled) this.settle(new Error('Request body not read'));
		this.stopWaiting();
	}

	// A held answer stops waiting for the rest: it closes the connection, or
	// goes with it when it cannot carry the close, and then the abort callback
	// this fires ends the wait.
	stopWaiting() {
		if (this.canClose) {
			this.endWait(true);
			return;
		}
		if (this.live) this.res.cork(() => this.res.close());
		if (this.waiting !== null) this.endWait(null);
	}

	// A response is under way: uWS must poll to drain it, so pausing is over.
	streamStarts() {
		if (this.finalized) return;
		this.pausable = false;
		this.resume();
		this.responding = true;
		if (!this.settled && this.buf === null && this.controller.desiredSize <= 0 && !this.stream.locked) {
			this.settle(new Error('Request body not read'));
			this.unused();
		}
	}

	/**
	 * Settle the body for the final answer the caller is about to write.
	 *
	 * @param {boolean} [canClose] - that answer can carry Connection: close
	 * @returns {false | Promise<boolean | null>} false: write it and keep the
	 *   connection. Otherwise a promise for the decision: null when the answer
	 *   must not be written, else whether it closes the connection.
	 */
	answer(canClose = true) {
		// Asked again, as a failure path does after a throw: the same decision,
		// and never a second write behind an answer still held.
		if (this.finalized) return this.closing === false ? false : Promise.resolve(this.closing);
		if (this.waiting !== null) return Promise.resolve(null);
		if (this.complete) return this.finish(false);
		// A body something holds is read on and its answer waits for the rest.
		// The rest of any other is discarded, and its answer waits for that,
		// within the drain allowance. A declared rest past it closes instead:
		// bytes that arrived with the request are handed over only after the
		// callback in progress returns, so that decision waits for this read
		// pass to end.
		const locked = !this.settled && this.stream.locked;
		if (!locked) this.settle(new Error('Request completed'));
		const fits = locked || this.unused();
		return new Promise((resolve) => {
			this.waiting = resolve;
			this.canClose = canClose;
			if (!this.paused) this.armWait();
			if (locked) {
				if (!this.pausable && this.buf === null && this.controller.desiredSize <= 0) this.checkKeepsUp();
			} else if (canClose && !fits) {
				this.closeAfterRead();
			}
		});
	}

	release() {
		this.detach();
		if (this.waiting !== null) this.endWait(null);
	}
}

/**
 * Settle a request's body, if it has one, for the final answer about to be
 * written (see RequestBody.answer).
 *
 * @param {{ body?: RequestBody | null }} state
 * @param {boolean} [canClose]
 * @returns {false | Promise<boolean | null>}
 */
export const answerBody = (state, canClose = true) => (state.body ? state.body.answer(canClose) : false);

/**
 * Bridge a uWS request body into a ReadableStream under a byte budget, and
 * hand the lane its controls as `state.body` (see RequestBody).
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {number} limit
 * @param {{ aborted: boolean, bodyReceived?: boolean, body?: RequestBody | null }} state -
 *   Shared with the request handler; `bodyReceived` is set once the last chunk
 *   of the body has arrived, and `aborted` once the transport refused it
 * @param {number} [contentLength] - Known Content-Length (NaN if unknown)
 * @returns {ReadableStream<Uint8Array>}
 */
export function readBody(res, limit, state, contentLength) {
	return new RequestBody(res, limit, state, contentLength).stream;
}

/**
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {string} method
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {string} remoteAddress - Effective client IP (after any PROXY-protocol substitution)
 * @param {{ aborted: boolean }} state
 * @param {string} [directAddress] - Direct socket peer, checked alongside the effective address for ADDRESS_HEADER
 */
export function handleSSR(res, method, url, headers, remoteAddress, state, directAddress = remoteAddress) {
	const directPeerTrusted = isTrustedProxyPeer(directAddress, remoteAddress);
	if (!tracingEnabled) {
		return handleSSRTraced(res, method, url, headers, remoteAddress, state, directAddress, directPeerTrusted, null);
	}
	return traceHttp('adapter.http.ssr', res, {
		kind: 'server',
		parent: incomingTraceContext(headers, directPeerTrusted),
		attributes: {
			'http.request.method': method,
			'network.protocol.name': 'http'
		}
	}, (span) => handleSSRTraced(res, method, url, headers, remoteAddress, state, directAddress, directPeerTrusted, span));
}

async function handleSSRTraced(res, method, url, headers, remoteAddress, state, directAddress, directPeerTrusted, span) {
	const requestId = resolveRequestId(headers['x-request-id']) || randomUuid();
	const headOnly = method === 'HEAD';
	try {
		// A request whose Host (or configured proxy header) cannot be part of an
		// origin is the client's fault, and refused before any body is read, as
		// the admin and auth lanes refuse it. A refusal before the body is read
		// is written once a body still coming has been read and discarded,
		// within the drain limit. It takes the abort callback, which only a
		// body reader needs, so the lane can hand its state back at once.
		let base_origin;
		try {
			base_origin = origin || get_origin(headers, directPeerTrusted);
		} catch {
			refuseHeaders(res, headers, (close) => send400(res, headOnly, close));
			return;
		}

		// Parse Content-Length once for both the 413 check and the small-body
		// pre-allocation hint. Keep NaN when the header is absent or non-numeric.
		// GET and HEAD bodies are never read, and a request without a length
		// or chunked framing has none, as SvelteKit's Node adapter reads it; a
		// request without a body never selects a budget.
		const carriesBody = method !== 'GET' && method !== 'HEAD' && declaresBody(headers);
		let body;
		if (carriesBody) {
			const bodyLimit = bodyLimitFor(method, url);
			let contentLengthHint = NaN;
			const cl = parseInt(headers['content-length'], 10);
			if (!isNaN(cl)) {
				if (cl > bodyLimit) {
					refuseHeaders(res, headers, (close) => send413(res, close), bodyLimit);
					return;
				}
				contentLengthHint = cl;
			}
			body = readBody(res, bodyLimit, state, contentLengthHint);
			if (is_tls && !(contentLengthHint <= SMALL_BODY_THRESHOLD)) await state.body?.appMayStart();
		} else if (method !== 'GET' && method !== 'HEAD') {
			// A form post without fields has all of its body already: a
			// disconnect from here on leaves its signal alone, as it does once
			// any other body has arrived.
			state.bodyReceived = true;
		}

		// An origin that passed the checks above can still name a host the URL
		// parser refuses - a port past 65535, a malformed `xn--` label - and a
		// method token the Request constructor refuses; the client sent those
		// too. The body reader is already installed, so it is settled first and
		// never touches the response after this answer.
		let request;
		try {
			request = createRequest(base_origin + url, {
				method,
				headers,
				body,
				// @ts-expect-error
				duplex: 'half'
			}, state.signal);
		} catch {
			let close = answerBody(state);
			if (close !== false) {
				close = await close;
				if (close === null || state.aborted) return;
			}
			send400(res, headOnly, close);
			return;
		}

		// Branch at definition time on the module-level constant address_header.
		// In the common case (no proxy), the closure captures only remoteAddress
		// and V8 sees a trivially-inlinable one-liner. When address_header IS set,
		// the closure captures the full set of proxy variables. Both answer the
		// canonical spelling the authenticate and upgrade paths report, so one
		// client is one address on every surface; the parse runs only when the
		// app asks.
		const getClientAddress = address_header
			? () => {
				if (!(address_header in headers) && untrustedHop(trusted_proxies, remoteAddress, directAddress) === null) {
					throw new Error(
						`Address header was specified with ${ENV_PREFIX + 'ADDRESS_HEADER'}=${address_header} but is absent from request`
					);
				}
				return resolveClientIp(remoteAddress, headers, directAddress);
			}
			: () => canonicalizeAddress(remoteAddress);

		// Inherit live getters while keeping the id local to this request.
		const requestPlatform = Object.create(platform);
		requestPlatform.requestId = requestId;

		// Dedup: concurrent uncredentialed GETs for the same key may share one
		// render. A request leads a render others may wait for only when a
		// render of its key, for its Accept, answered publicly within the last
		// 30 s (ssrPublic), and waits only for a leader that sent the same
		// Accept; each key has at most one render in flight per Accept. The
		// leader's answer goes to the waiters only if it, too, is public and
		// complete within the cap, and each waiter renders for itself
		// otherwise. When a leader's client goes away its waiters are let go at
		// once, its render is neither shared nor noted, and one of them leads
		// in its place. This prevents redundant SSR work during traffic spikes
		// on public pages.
		//
		// Every uncredentialed GET is read into the sharing buffer up to the
		// cap before it is written, whether it may share or not, so how a body
		// is framed and compressed never depends on sharing. MAX_SSR_DEDUP
		// bounds the requests that render as leaders or read into the buffer
		// at once; past it a request joins a render for its key or writes as
		// it streams.
		//
		// Sharing is skipped for:
		//   - Non-GET methods (HEAD must never consume the response body)
		//   - Credentialed requests, and requests whose answer depends on
		//     more than the key (requestMayShare)
		//   - A new leader while MAX_SSR_DEDUP requests render or read, or
		//     MAX_SSR_DEDUP_ACCEPTS renders of its key take waiters (safety valve)
		//
		// There is no opt-out header; a client that must reach the handler
		// itself sends a Cookie or `Cache-Control: no-cache`.
		const isCredentialedRequest = !!(headers.cookie || headers.authorization);
		// BREACH defense: suppress the accept-encoding signal for credentialed
		// requests so writeResponse() leaves the body uncompressed. Apps that
		// have audited their reflected-input surface can opt back in via the
		// COMPRESS_CREDENTIALED module flag.
		const respAcceptEncoding = (isCredentialedRequest && !COMPRESS_CREDENTIALED)
			? ''
			: headers['accept-encoding'];

		if (method === 'GET' && !isCredentialedRequest) {
			const dedupKey = sharingKey(base_origin, url, headers);
			const accept = headers.accept;
			let existing = dedupKey === null ? undefined : inflightRender(dedupKey, accept);
			// Waiter. A render for another Accept is not this request's answer,
			// and waiting for it would only delay its own. A waiter whose leader
			// went away waits for the render that takes its place, and follows
			// at most two leaders before it renders for itself.
			for (let round = 0; existing !== undefined && round < 2; round++) {
				const shared = await waitForRender(existing, state);
				if (state.aborted) return;
				if (shared) {
					await writeResponse(res, shared.response, state, respAcceptEncoding, headOnly, url, requestId, shared);
					return;
				}
				// The leader's answer was not shareable: render our own.
				if (!existing.departed) break;
				existing = inflightRender(/** @type {string} */ (dedupKey), accept);
			}
			/** @type {InflightRender | null} */
			let entry = null;
			const settle = (/** @type {SharedResponse | null} */ shared) => {
				if (entry === null || entry.settled) return;
				entry.settled = true;
				entry.result = shared;
				const list = ssrInflight.get(/** @type {string} */ (dedupKey));
				if (list !== undefined) {
					const at = list.indexOf(entry);
					if (at !== -1) list.splice(at, 1);
					if (list.length === 0) ssrInflight.delete(/** @type {string} */ (dedupKey));
				}
				const waiters = entry.waiters;
				if (waiters !== null) {
					entry.waiters = null;
					for (const finish of waiters) finish(shared);
					waiters.clear();
				}
			};
			// A place among the MAX_SSR_DEDUP requests that render as leaders or
			// read into the sharing buffer. It is given back once the answer is
			// read and settled, before it is written, so a slow reader holds none.
			let holds = false;
			const release = () => { if (holds) { holds = false; ssrHeld--; } };
			/** @type {(() => void) | null} */
			let depart = null;
			if (dedupKey !== null && existing === undefined && ssrHeld < MAX_SSR_DEDUP && !state.aborted && !state.signal?.aborted) {
				const renders = ssrInflight.get(dedupKey);
				if ((renders === undefined || renders.length < MAX_SSR_DEDUP_ACCEPTS) && ssrPublic.has(dedupKey, accept)) {
					// Leader: register the entry before any await so waiters attach to it
					const leaderEntry = /** @type {InflightRender} */ ({
						accept,
						departed: false,
						settled: false,
						result: null,
						waiters: null
					});
					entry = leaderEntry;
					if (renders === undefined) ssrInflight.set(dedupKey, [leaderEntry]);
					else renders.push(leaderEntry);
					holds = true;
					ssrHeld++;
					// A render whose client went away may have seen its request
					// signal abort, and its answer may show it, so it is not handed
					// on: the waiters are let go when the client goes, not after
					// the render, and its place goes back with them. The
					// disconnect calls state.cancelResponse, which nothing else
					// holds while the render runs.
					depart = () => {
						if (!leaderEntry.settled) {
							leaderEntry.departed = true;
							settle(null);
						}
						release();
					};
				}
			}
			let judged = false;
			// What this request's answer says about its key, unless its signal
			// aborted (its client went away, or the server is stopping): such
			// a render says nothing reliable about the key.
			const note = (/** @type {boolean} */ publicly) => {
				judged = true;
				if (dedupKey !== null && !state.signal?.aborted) ssrPublic.note(dedupKey, accept, publicly);
			};

			try {
				if (depart !== null) state.cancelResponse = depart;
				const response = await server.respond(request, { platform: requestPlatform, getClientAddress });
				if (state.cancelResponse === depart) state.cancelResponse = null;
				if (state.aborted) {
					if (depart !== null) depart();
					else settle(null);
					void discardBody(response.body);
					return;
				}

				// Reject invalid Fetch Response metadata before sharing or writing
				// without paying for a wrapper `new Response(...)` allocation.
				if (response.body && !response.body.locked && isDedupBufferable(response) && !declaresBodyPastCap(response, MAX_SSR_DEDUP_BODY)) {
					try {
						validateResponseWithBody(response);
					} catch (err) {
						response.body.cancel().catch(() => {});
						throw err;
					}
				}
				// Skip buffering altogether for non-shareable answers (e.g. private,
				// Set-Cookie, non-200) and never-ending streams (SSE), avoiding
				// double ReadableStream construction and body copying on the hot path.
				if (!response.body || response.body.locked || !responseMayBeShared(response) || response.bodyUsed ||
					!isDedupBufferable(response) || declaresBodyPastCap(response, MAX_SSR_DEDUP_BODY)) {
					note(false);
					settle(null);
					release();
					await writeResponse(res, response, state, respAcceptEncoding, headOnly, url, requestId);
					return;
				}
				if (!holds) {
					// Every place is taken: written as it streams, and saying
					// nothing about whether the key answers publicly.
					if (ssrHeld >= MAX_SSR_DEDUP) {
						judged = true;
						await writeResponse(res, response, state, respAcceptEncoding, headOnly, url, requestId);
						return;
					}
					holds = true;
					ssrHeld++;
				}
				const read = await readBodyUpTo(response.body, MAX_SSR_DEDUP_BODY, state);
				if (state.aborted) {
					// The read's own cancel answered the disconnect; a leader's
					// waiters are let go as departed, so one of them leads.
					if (depart !== null) depart();
					else settle(null);
					if (!read.complete) read.stream.cancel().catch(() => {});
					return;
				}
				if (read.complete) {
					validateResponseWithBody(response);
					const shareable = responseMayBeShared(response);
					note(shareable);
					// A server that is stopping aborts every request signal without
					// a disconnect: such an answer is not handed on either.
					// The application can still edit its Response while compression
					// runs. Give every writer the same private headers from EOF,
					// including the fields used for negotiation and framing.
					const shared = shareable && !state.signal?.aborted
						? {
							response: { status: response.status, headers: new Headers(response.headers), body: null },
							body: read.bytes,
							headerTuples: null
						} : null;
					settle(shared);
					release();
					await writeResponse(res, shared?.response ?? response, state, respAcceptEncoding, headOnly, url, requestId, shared, shared === null ? read.bytes : null);
				} else {
					const init = { status: response.status, statusText: response.statusText, headers: response.headers };
					let own;
					try {
						own = new Response(read.stream, init);
					} catch (err) {
						read.stream.cancel().catch(() => {});
						throw err;
					}
					note(false);
					settle(null);
					release();
					await writeResponse(res, own, state, respAcceptEncoding, headOnly, url, requestId);
				}
			} catch (err) {
				// A render that failed before its answer was judged is no public
				// answer: waiting for its key would only cost a second render.
				if (!judged && !state.aborted) note(false);
				if (state.aborted && depart !== null) depart();
				else settle(null);
				throw err;
			} finally {
				if (depart !== null && state.cancelResponse === depart) state.cancelResponse = null;
				settle(null);
				release();
			}
			return;
		}

		// Credentialed requests and other methods, written as they stream.
		const response = await server.respond(request, { platform: requestPlatform, getClientAddress });
		if (state.aborted) { void discardBody(response.body); return; }
		await writeResponse(res, response, state, respAcceptEncoding, headOnly, url, requestId);
	} catch (err) {
		recordTraceException(span, err);
		// A body over its budget was answered by the transport, which marked the
		// request aborted; so does any failure that follows from it.
		if (state.aborted && !state.closedByServer) return;
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.ssr',
			event: 'runtime.ssr.failed',
			severity: 'error',
			dataClass: 'application',
			message: 'SvelteKit request handling failed.',
			attributes: { requestId, error: diagnosticError(err) }
		});
		// Once any byte of the real response has reached the wire, no error
		// response can be delivered: the streaming path has either ended or
		// abruptly closed the exchange, and writing a 500 into it would be a
		// second response. The event above is the failure's record.
		if (!state.aborted && !state.responseStarted) {
			let close = answerBody(state);
			if (close !== false) {
				close = await close;
				if (close === null || state.aborted) return;
			}
			send500(res, requestId, headOnly, close, err instanceof SpentBodyError ? 'Fatal error: ' + err.message : undefined);
		}
	}
}

/** A route returned a Response whose body was read before. */
class SpentBodyError extends TypeError {
	constructor() {
		super('Response body is locked. ' +
			"This can happen when the response was already read (for example through 'response.json()' or 'response.text()').");
	}
}

/**
 * Validate Fetch Response status and statusText for responses that carry a
 * non-null body, matching `new Response(body, init)` without allocating a
 * wrapper Response.
 *
 * @param {Response} response
 */
function validateResponseWithBody(response) {
	const status = response.status;
	if (!Number.isInteger(status) || status < 200 || status > 599 || status === 204 || status === 205 || status === 304) {
		throw new TypeError('Response with a body cannot have status ' + status);
	}
	if (typeof response.statusText === 'string' && /[^\t \x21-\x7e\x80-\xff]/.test(response.statusText)) {
		throw new TypeError('Invalid response statusText');
	}
}

/**
 * Weaken a strong ETag (`"..."` -> `W/"..."`) when dynamic content-coding
 * transforms the representation bytes (RFC 9110 8.8.3.3). Already-weak tags
 * (`W/"..."`) and non-quoted values are preserved unchanged.
 *
 * @param {string} value
 * @returns {string}
 */
export function weakenStrongEtag(value) {
	const trimmed = value.trim();
	return trimmed.startsWith('"') ? `W/${trimmed}` : value;
}

/**
 * Whether a Vary header value already names `Accept-Encoding` or `*`.
 * @param {string} value
 * @returns {boolean}
 */
export function varyIncludesAcceptEncoding(value) {
	if (!value) return false;
	const parts = value.split(',');
	for (let i = 0; i < parts.length; i++) {
		const token = parts[i].trim().toLowerCase();
		if (token === 'accept-encoding' || token === '*') return true;
	}
	return false;
}

/**
 * Pre-extract normalized response headers once for a shared SSR render so
 * every waiter replays tuples without re-iterating `Response.headers` or
 * re-encoding header bytes.
 * @param {WritableResponse} response
 */
function extractResponseHeaders(response) {
	const status = String(response.status);
	/** @type {Array<[string, Buffer | string]>} */
	const entries = [];
	let hasContentTypeOptions = false;
	let length = null;
	let coded = false;
	let etagIndex = -1;
	let etagWeakened = null;
	let varyIndex = -1;
	let varyHasAcceptEncoding = false;
	let varyWithAcceptEncoding = null;
	const nominated = responseConnectionHeaders(response.headers);
	for (const [key, value] of response.headers) {
		if (key === 'content-length') {
			if (nominated === null || !nominated.has(key)) length = value;
			continue;
		}
		if (key === 'transfer-encoding') coded = true;
		if (key === 'set-cookie' || key === 'date' || isResponseHopHeader(key, nominated)) continue;
		if (key === 'x-content-type-options') hasContentTypeOptions = true;
		const encoded = responseHeaderBytes(value);
		if (key === 'etag') {
			etagIndex = entries.length;
			const weak = weakenStrongEtag(value);
			etagWeakened = weak === value ? encoded : responseHeaderBytes(weak);
		} else if (key === 'vary') {
			varyIndex = entries.length;
			varyHasAcceptEncoding = varyIncludesAcceptEncoding(value);
			if (!varyHasAcceptEncoding) {
				const merged = value.trim() ? value + ', Accept-Encoding' : 'Accept-Encoding';
				varyWithAcceptEncoding = responseHeaderBytes(merged);
			}
		}
		entries.push([key, encoded]);
	}
	if (!hasContentTypeOptions) {
		entries.push(['x-content-type-options', 'nosniff']);
	}
	/** @type {Array<Buffer | string>} */
	const setCookies = [];
	if (!nominated?.has('set-cookie')) {
		for (const cookie of response.headers.getSetCookie()) {
			setCookies.push(responseHeaderBytes(cookie));
		}
	}
	return {
		status,
		entries,
		etagIndex,
		etagWeakened,
		varyIndex,
		varyHasAcceptEncoding,
		varyWithAcceptEncoding,
		setCookies,
		contentLength: coded ? null : length
	};
}

/**
 * Write response headers inside a cork. Injects a default
 * `x-content-type-options: nosniff` if the response did not already set
 * one - the header is safe in every legitimate scenario (it tells the
 * browser not to MIME-sniff away the server's declared content-type)
 * and closes a known MIME-confusion vector for any future SSR response
 * whose author forgets to set the header explicitly. Apps that want to
 * override (e.g. set to a different X-Content-Type-Options policy) can
 * just include their own header on the Response - the default-fill
 * only fires when the response is silent on the matter.
 *
 * When `addVaryAcceptEncoding` is true, deduplicates `Vary: Accept-Encoding`
 * against any existing `Vary` header on the response (including `*` and
 * case-insensitive matches) rather than emitting a duplicate header line.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {WritableResponse} response
 * @param {boolean} [weakenEtag] - weaken strong ETags when dynamic
 *   content-coding is applied (RFC 9110 8.8.3.3)
 * @param {boolean} [addVaryAcceptEncoding] - ensure `Vary` covers `Accept-Encoding`
 * @param {SharedResponse | null} [shared] - optional shared render with cached header tuples
 * @returns {string | null}
 */
function writeHeaders(res, response, weakenEtag = false, addVaryAcceptEncoding = false, shared = null) {
	if (shared !== null) {
		let h = shared.headerTuples;
		if (!h) {
			h = extractResponseHeaders(response);
			shared.headerTuples = h;
		}
		res.writeStatus(h.status);
		const entries = h.entries;
		for (let i = 0; i < entries.length; i++) {
			const [key, val] = entries[i];
			if (weakenEtag && i === h.etagIndex) {
				res.writeHeader(key, /** @type {any} */ (h.etagWeakened));
			} else if (addVaryAcceptEncoding && i === h.varyIndex && !h.varyHasAcceptEncoding) {
				res.writeHeader(key, /** @type {any} */ (h.varyWithAcceptEncoding));
			} else {
				res.writeHeader(key, val);
			}
		}
		if (addVaryAcceptEncoding && h.varyIndex === -1) {
			res.writeHeader('vary', 'Accept-Encoding');
		}
		for (let i = 0; i < h.setCookies.length; i++) {
			res.writeHeader('set-cookie', h.setCookies[i]);
		}
		return h.contentLength;
	}
	res.writeStatus(String(response.status));
	let hasContentTypeOptions = false;
	let hasVary = false;
	let length = null;
	let coded = false;
	const nominated = responseConnectionHeaders(response.headers);
	for (const [key, value] of response.headers) {
		if (key === 'content-length') {
			if (nominated === null || !nominated.has(key)) length = value;
			continue;
		}
		if (key === 'transfer-encoding') coded = true;
		if (key === 'set-cookie' || key === 'date' || isResponseHopHeader(key, nominated)) continue;
		if (key === 'x-content-type-options') hasContentTypeOptions = true;
		let outValue = weakenEtag && key === 'etag' ? weakenStrongEtag(value) : value;
		if (key === 'vary') {
			hasVary = true;
			if (addVaryAcceptEncoding && !varyIncludesAcceptEncoding(outValue)) {
				outValue = outValue.trim() ? outValue + ', Accept-Encoding' : 'Accept-Encoding';
			}
		}
		res.writeHeader(key, responseHeaderBytes(outValue));
	}
	if (!hasContentTypeOptions) {
		res.writeHeader('x-content-type-options', 'nosniff');
	}
	if (addVaryAcceptEncoding && !hasVary) {
		res.writeHeader('vary', 'Accept-Encoding');
	}
	for (const cookie of nominated?.has('set-cookie') ? [] : response.headers.getSetCookie()) {
		res.writeHeader('set-cookie', responseHeaderBytes(cookie));
	}
	return coded ? null : length;
}

// A complete body that the socket does not take at once waits outside the
// native buffer while the socket drains: each tryEnd writes from the
// connection's offset into it. res.end() would copy the unsent remainder into
// a per-connection native buffer and report the response as finished, so every
// further request of the connection would add its answer to it. An answer that
// closes the connection keeps res.end(), the only call that can carry the close.
// A body past this size waits in the application's own buffer, which it may
// share between requests. A smaller one is copied when it has to wait, so the
// application may use its buffer again as soon as it has returned the answer.
const SSR_BACKPRESSURE_THRESHOLD = 64 * 1024;

/**
 * Write the head and as much of a large complete body as the socket takes.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {WritableResponse} response
 * @param {Uint8Array} body
 * @param {string} encoding
 * @param {SharedResponse | null} [shared]
 * @returns {boolean} whether the whole body went out
 */
function startBoundedBody(res, response, body, encoding, shared = null) {
	let finished = false;
	res.cork(() => {
		const isEncoded = encoding !== '';
		writeHeaders(res, response, isEncoded, isEncoded, shared);
		if (encoding) {
			res.writeHeader('content-encoding', encoding);
		}
		finished = res.tryEnd(body, body.byteLength)[1];
	});
	return finished;
}

/**
 * The error a body chunk reports when its buffer was detached (transferred)
 * after it was handed to the writer and before all of it went out.
 */
const detachedChunk = () => new TypeError('A response body chunk was detached before it was written in full');

/**
 * Finish a body whose first tryEnd left part of it unsent. The request stays
 * in flight until the body is out or the client is gone, so its state is still
 * its own when the abort callback fires; a client that stops reading is closed
 * by uWS's idle timeout, which fires that callback. The unsent part is read
 * from `body` as the socket drains, so a producer that detaches the buffer in
 * between fails the response: the connection closes as for any body that
 * fails part way, and the error reaches the request's failure report.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {Uint8Array} body
 * @param {{ aborted: boolean, closedByServer?: boolean, cancelResponse?: (() => void) | null }} state
 * @returns {Promise<void>}
 */
function endBoundedBody(res, body, state) {
	if (state.aborted) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const total = body.byteLength;
		const previous = state.cancelResponse ?? null;
		let open = true;
		const finish = () => {
			if (!open) return false;
			open = false;
			if (state.cancelResponse === stop) state.cancelResponse = previous;
			return true;
		};
		const settle = () => { if (finish()) resolve(); };
		const stop = () => { previous?.(); settle(); };
		state.cancelResponse = stop;
		onWritable(res, (offset) => {
			if (!open) return true;
			if (state.aborted) {
				settle();
				return true;
			}
			if (body.byteLength !== total) {
				if (finish()) {
					state.closedByServer = true;
					void closeAtCheckPhase(res, state).then(() => reject(detachedChunk()));
				}
				return true;
			}
			let ok = false;
			res.cork(() => {
				if (state.aborted) {
					settle();
					ok = true;
					return;
				}
				const [written, done] = res.tryEnd(body.subarray(offset), total);
				ok = written;
				if (done || state.aborted) settle();
			});
			return ok || state.aborted;
		});
	});
}

/**
 * Whether the response declares a length other than the body it has in hand,
 * read off its headers for the paths that do not write them first.
 *
 * @param {WritableResponse} response
 * @param {Uint8Array} body
 */
function declaresOtherLength(response, body) {
	const declared = framedLength(response.status, response.headers.has('transfer-encoding') ? null : responseContentLength(response.headers));
	return declared !== null && declared !== body.byteLength;
}

/**
 * The Content-Length a response frames its body by: an end-to-end field of
 * plain decimal digits, on a status that carries a body, with no
 * Transfer-Encoding beside it. A body the adapter compresses is framed by its
 * coded length instead; anything else streams chunked, as does a response
 * without one.
 *
 * @param {number} status
 * @param {string | null} value - what writeHeaders returned
 * @returns {number | null}
 */
function framedLength(status, value) {
	if (value === null || status === 204 || status === 205 || status === 304 || !/^\d{1,15}$/.test(value)) return null;
	return Number(value);
}

const EMPTY = new Uint8Array(0);

/**
 * Whether a body handed over in several chunks is read on to see if it ends
 * there. An event stream never does, and one that declares more than the
 * limit cannot.
 *
 * @param {WritableResponse} response
 */
function readsAhead(response) {
	const { headers } = response;
	if (/^text\/event-stream/i.test(headers.get('content-type') ?? '')) return false;
	const declared = framedLength(response.status, headers.has('transfer-encoding') ? null : responseContentLength(headers));
	return declared === null || declared <= MAX_DYNAMIC_COMPRESS_BYTES;
}

// Routes whose length mismatch was reported, so each is reported once. The key
// is the SvelteKit route id, or the request path for one no route pattern
// matches (a rerouted request); it never reaches the report. Once the set
// holds LENGTH_REPORTED_LIMIT keys it starts over, so a sweep of paths cannot
// silence the report for good: past that, a route reports again.
export const LENGTH_REPORTED_LIMIT = 1024;
const lengthReported = new Set();

/**
 * The route a request target reached: the id of the first route whose
 * pattern matches its path with the base removed, as SvelteKit matches it, or
 * the path itself when none does.
 *
 * @param {string} target
 * @returns {string}
 */
function routeKey(target) {
	const query = target.indexOf('?');
	const path = query === -1 ? target : target.slice(0, query);
	let routed = basePath && path.startsWith(basePath) ? path.slice(basePath.length) || '/' : path;
	try { routed = decodeURI(routed); } catch { /* matched as sent */ }
	for (const [id, pattern] of routePatterns) if (pattern.test(routed)) return id;
	return path;
}

/**
 * Report a body that did not match its declared Content-Length, once per
 * route (see routeKey). The record carries the request id and the two
 * lengths, nothing of the body or of any other header.
 *
 * @param {string} target - the request target; its route is the dedupe key
 * @param {string} requestId
 * @param {number} declaredLength
 * @param {number} observedLength - bytes the body produced; for a body that
 *   ran past its length, the count when the overrun was seen
 * @param {'short' | 'long'} direction
 */
export function reportLengthMismatch(target, requestId, declaredLength, observedLength, direction) {
	const key = routeKey(target);
	if (lengthReported.has(key)) return;
	if (lengthReported.size >= LENGTH_REPORTED_LIMIT) lengthReported.clear();
	lengthReported.add(key);
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.ssr',
		event: 'runtime.ssr.length-mismatch',
		severity: 'warn',
		dataClass: 'pseudonymous',
		message: 'A response body did not match its declared Content-Length.',
		attributes: { requestId, declaredLength, observedLength, direction }
	});
}

/**
 * A body framed by its declared length. Each chunk goes out by tryEnd, which
 * writes what the socket takes and leaves the rest of the chunk to be retried
 * from the response's write offset once it drains, so nothing is copied into
 * a native buffer. The last declared byte is held back until the body has
 * ended: tryEnd completes the response with it, after which the connection can
 * no longer be closed. So a body that runs past its declared length is cut
 * before that byte and closed, and one that ends short of it closes too; the
 * client sees either as a truncated answer and never more bytes than it was
 * told, whatever the body's chunks were, and the mismatch is reported once
 * per route. A wait ends after WRITABLE_LIMIT_MS without a writable event, not
 * per chunk, so a slow reader that keeps reading is not cut.
 */
class FramedBody {
	/**
	 * @param {import('uWebSockets.js').HttpResponse} res
	 * @param {number} total
	 * @param {{ aborted: boolean, cancelResponse?: (() => void) | null }} state
	 * @param {string} target - request target, for the mismatch report
	 * @param {string} requestId
	 */
	constructor(res, total, state, target, requestId) {
		this.res = res;
		this.total = total;
		this.state = state;
		this.target = target;
		this.requestId = requestId;
		this.sent = 0;
		/** @type {Uint8Array | null} */
		this.tail = null;
	}

	/**
	 * Write one chunk.
	 *
	 * @param {Uint8Array} bytes
	 * @param {boolean} alreadyCorked
	 * @returns {true | false | Promise<boolean>} true: written; false: the body
	 *   ran past its declared length; a promise: true once the socket drained,
	 *   false on the drain deadline, an abort or an overrun. It rejects when the
	 *   chunk's buffer was detached before it went out.
	 */
	push(bytes, alreadyCorked = false) {
		const n = bytes.byteLength;
		if (n === 0) return true;
		const held = this.tail === null ? 0 : 1;
		if (held === 1 || this.sent + n > this.total) {
			reportLengthMismatch(this.target, this.requestId, this.total, this.sent + held + n, 'long');
			// What fits before the held byte still goes out, so every lane and
			// every chunking of the same body leaves the same bytes on the wire.
			const room = held === 1 ? 0 : this.total - 1 - this.sent;
			if (room <= 0) return false;
			const written = this.send(bytes.subarray(0, room), false, alreadyCorked);
			return written === true ? false : written.then(() => false);
		}
		let out = bytes;
		if (this.sent + n === this.total) {
			this.tail = bytes.subarray(n - 1);
			out = bytes.subarray(0, n - 1);
		}
		return this.send(out, false, alreadyCorked);
	}

	/**
	 * End the body: write the held byte, which completes the response.
	 *
	 * @returns {true | false | Promise<boolean>} false: the body ended short of
	 *   its declared length
	 */
	finish() {
		if (this.tail === null) {
			if (this.total === 0) return this.send(EMPTY, true);
			reportLengthMismatch(this.target, this.requestId, this.total, this.sent, 'short');
			return false;
		}
		const tail = this.tail;
		this.tail = null;
		if (tail.byteLength === 0) throw detachedChunk();
		return this.send(tail, true);
	}

	/**
	 * @param {Uint8Array} out
	 * @param {boolean} final - this write completes the response
	 * @param {boolean} alreadyCorked
	 * @returns {true | Promise<boolean>}
	 */
	send(out, final, alreadyCorked = false) {
		if (this.state.aborted) return Promise.resolve(false);
		const { res, total } = this;
		const start = this.sent;
		const length = out.byteLength;
		this.sent += length;
		let ok = true;
		if (length > 0 || final) {
			if (alreadyCorked) ok = res.tryEnd(out, total)[0];
			else res.cork(() => { ok = res.tryEnd(out, total)[0]; });
		}
		if (this.state.aborted) return Promise.resolve(false);
		if (ok) return true;
		return new Promise((resolve, reject) => {
			const state = this.state;
			const previous = state.cancelResponse ?? null;
			let settled = false;
			const end = () => {
				if (settled) return false;
				settled = true;
				clearTimer(timer);
				if (state.cancelResponse === cancel) state.cancelResponse = previous;
				return true;
			};
			const settle = (/** @type {boolean} */ drained) => { if (end()) resolve(drained); };
			const cancel = () => { try { previous?.(); } finally { settle(false); } };
			let timer = setTimer(() => settle(false), WRITABLE_LIMIT_MS);
			state.cancelResponse = cancel;
			onWritable(res, (offset) => {
				if (settled || state.aborted) {
					settle(false);
					// A later chunk that only went into the cork, see drainUnnoticed.
					if (!state.aborted) res.cork(() => {});
					return true;
				}
				// The unsent part is read from the chunk as the socket drains.
				if (out.byteLength !== length) {
					if (end()) reject(detachedChunk());
					return true;
				}
				// Not the offset: over TLS it moves only once a whole chunk is out.
				clearTimer(timer);
				timer = setTimer(() => settle(false), WRITABLE_LIMIT_MS);
				let written = false;
				res.cork(() => {
					if (state.aborted) return;
					written = res.tryEnd(out.subarray(offset - start), total)[0];
				});
				if (state.aborted) {
					settle(false);
					return true;
				}
				if (written) settle(true);
				return written;
			});
		});
	}
}

/**
 * Close a response whose body failed after bytes went out, once the native
 * read in progress is over. uWS corks the answers of one read together, and a
 * close inside that read discards the cork, taking with it the answers to
 * earlier pipelined requests that were already complete. By the check phase
 * the cork has been handed to the socket: those answers first, then this
 * answer's prefix. The state stays with the request until then, so its abort
 * callback still runs: for the close itself, or for an abort in between, which
 * leaves nothing to close.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {{ aborted: boolean }} state
 * @returns {Promise<void>}
 */
function closeAtCheckPhase(res, state) {
	return new Promise((resolve) => {
		setImmediateTimer(() => {
			if (!state.aborted) res.cork(() => res.close());
			resolve();
		});
	});
}

/**
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {WritableResponse} response
 * @param {{ aborted: boolean, responseStarted?: boolean, closedByServer?: boolean, cancelResponse?: (() => void) | null }} state -
 *   Shared with the request handler; `responseStarted` flips once any byte
 *   reaches the wire, which is what tells the failure path an error response
 *   can no longer be sent, and `closedByServer` marks an abort this teardown
 *   inflicted on itself so the failure path can tell it from a client abort.
 * @param {string} [acceptEncoding]
 * @param {boolean} [headOnly] the request was a HEAD: headers go out, the
 *   body never does
 * @param {string} [target] the request target and
 * @param {string} [requestId] the request id, for a length mismatch report
 * @param {SharedResponse | null} [shared] complete GET render owned by the dedup entry
 * @param {Uint8Array | null} [bufferedBody] pre-read complete body when not shared
 */
export async function writeResponse(res, response, state, acceptEncoding, headOnly = false, target = '', requestId = '', shared = null, bufferedBody = null) {
	assertResponseStatus(response.status);
	let preRead = shared ? shared.body : bufferedBody;
	// No body - write headers + end in a single cork (one syscall). What the
	// response may say about its length - and when a declared Content-Length
	// counts - is endBodyless's rule.
	if (preRead === null && !response.body) {
		if (state.aborted) return;
		const cl = responseContentLength(response.headers);
		let close = state.body ? state.body.answer(bodylessCanClose(response.status, cl)) : false;
		if (close !== false) {
			close = await close;
			if (close === null || state.aborted) return;
		}
		state.responseStarted = true;
		res.cork(() => {
			writeHeaders(res, response);
			endBodyless(res, response.status, cl, headOnly, close);
		});
		return;
	}

	// The application answered with this Response before, or read it itself.
	if (preRead === null && (response.body.locked || response.bodyUsed)) {
		const spent = await bodyIsSpent(response.body);
		if (state.aborted) return;
		if (spent) throw new SpentBodyError();
		preRead = EMPTY;
	}

	// HEAD: SvelteKit renders it as the GET - its endpoint lane routes HEAD to
	// the GET handler and hands that Response back unchanged, and pages render
	// in full - and leaves dropping the body to the server (adapter-node gets
	// that from node:http, which uWS does not replicate). The body is never
	// sent; endBodyless reports a declared Content-Length or none. No encoding
	// is negotiated for it either, a trade taken deliberately: the length
	// named is the identity one and no Content-Encoding or Vary of the
	// adapter's own accompanies it, so a HEAD sent with Accept-Encoding sees a
	// consistent identity header set rather than the coded length the GET
	// would carry (RFC 9110 9.3.2 lets a HEAD omit fields settled only while
	// generating the content; the GET's coded length is one).
	if (headOnly) {
		if (state.aborted) return;
		const cl = responseContentLength(response.headers);
		state.responseStarted = true;
		res.cork(() => {
			writeHeaders(res, response, false, false, shared);
			endBodyless(res, response.status, cl, true);
		});
		if (preRead === null) void discardBody(response.body);
		return;
	}

	// The Response constructor refuses a body on these statuses, so one gets
	// here only with a status changed after construction. Written as is, the
	// body would be read by the client as the start of the next response.
	if (response.status === 204 || response.status === 205 || response.status === 304) {
		if (preRead === null) response.body.cancel().catch(() => {});
		throw new TypeError('Response with status ' + response.status + ' cannot have a body');
	}

	const reader = preRead !== null ? null : response.body.getReader();
	const cancel = reader ? () => { reader.cancel().catch(() => {}); } : null;
	state.cancelResponse = cancel;
	let streaming = false;
	let streamDone = false;
	/** @type {FramedBody | null} */
	let framed = null;
	/** @type {import('./response-read.js').ReadAllowance} */
	const allowance = { spent: false };
	try {
		// Read first chunk - if it's also the last, write headers + body in one cork
		const first = reader ? await reader.read() : { done: false, value: preRead };
		if (first.done || state.aborted) {
			if (!state.aborted) {
				noteEmptyBody(response.body);
				let close = answerBody(state);
				if (close !== false) {
					close = await close;
					if (close === null || state.aborted) return;
				}
				state.responseStarted = true;
				res.cork(() => {
					const length = writeHeaders(res, response);
					if (length !== null) {
						const declared = framedLength(response.status, length);
						if (declared !== null && declared !== 0) {
							framed = new FramedBody(res, declared, state, target, requestId);
							return;
						}
					}
					res.end(undefined, close);
				});
				if (framed !== null) {
					streaming = true;
					streamDone = true;
				}
			}
			return;
		}

		let firstBytes = responseChunkBytes(first.value);
		const second = reader ? await readReady(reader, allowance) : null;
		let complete = !second || second.done;
		/** @type {Promise<ReadableStreamReadResult<unknown>> | null} */
		let pending = second?.pending ?? null;
		// Chunks read past the first, in the order they go out.
		/** @type {Array<Uint8Array | null>} */
		let ready = [];
		if (!complete && pending === null && !state.aborted) {
			const secondBytes = responseChunkBytes(/** @type {any} */ (second).value);
			if (readsAhead(response)) {
				// A body whose chunks are all there is complete, however many it
				// was handed over in.
				const ahead = await readReadyChunks(/** @type {any} */ (reader), firstBytes, secondBytes, MAX_DYNAMIC_COMPRESS_BYTES, allowance, state);
				complete = ahead.done;
				pending = ahead.pending;
				if (complete) {
					firstBytes = ahead.parts.length === 1 ? ahead.parts[0] : Buffer.concat(ahead.parts);
					if (firstBytes.byteLength !== ahead.total) throw detachedChunk();
				}
				else [firstBytes = EMPTY, ...ready] = ahead.parts;
			} else ready = [secondBytes];
		}
		releaseReadAllowance(allowance);
		if (complete || state.aborted) {
			// Complete response (common for SSR) - one cork, one syscall
			if (!state.aborted) {
				let close = answerBody(state);
				if (close !== false) {
					close = await close;
					if (close === null || state.aborted) return;
				}
				let body = firstBytes;
				let encoding = '';
				// A partial answer and any other with a Content-Range in bytes
				// stay as they are: the range counts the bytes the app wrote. One
				// in another unit, such as the rows of a list, says nothing about
				// them. Bodies above MAX_DYNAMIC_COMPRESS_BYTES skip synchronous
				// compression so a multi-megabyte dynamic response cannot stall the
				// event loop.
				if (acceptEncoding && body.byteLength >= COMPRESS_MIN_SIZE && body.byteLength <= MAX_DYNAMIC_COMPRESS_BYTES &&
					response.status !== 206 && !response.headers.has('content-encoding') && !BYTE_RANGE.test(response.headers.get('content-range') ?? '') && !declaresOtherLength(response, body) &&
					responseMayBeCompressed(response.headers)) {
					const ctRaw = response.headers.get('content-type') || '';
					const semi = ctRaw.indexOf(';');
					const type = semi === -1 ? ctRaw : ctRaw.slice(0, semi);
					if (COMPRESSIBLE_TYPES.has(type.trim().toLowerCase())) {
						// The header's weights decide, not a substring: `br;q=0` is a
						// refusal, and `gzip;q=1, br;q=0.5` prefers gzip.
						const chosen = negotiateEncoding(acceptEncoding, true, true, zstdCompressSync !== null && zstdCompress !== null);
						if (chosen !== '') {
							/** @type {Uint8Array | Promise<Uint8Array> | undefined} */
							let compressed = shared?.[chosen];
							if (compressed === undefined) {
								if (body.byteLength <= SYNC_COMPRESS_MAX_BYTES[chosen]) {
									const out = chosen === 'zstd' && zstdCompressSync !== null
										? zstdCompressSync(body, ZSTD_OPTIONS)
										: chosen === 'br'
											? brotliCompressSync(body, BR_SYNC_OPTIONS)
											: gzipSync(body, GZ_OPTIONS);
									compressed = out.byteLength < body.byteLength ? out : body;
									if (shared) shared[chosen] = compressed;
								} else {
									const pendingCompress = compressDynamicAsync(body, chosen).then(
										(result) => {
											if (shared) shared[chosen] = result;
											return result;
										},
										(err) => {
											if (shared && shared[chosen] === pendingCompress) delete shared[chosen];
											throw err;
										}
									);
									if (shared) shared[chosen] = pendingCompress;
									compressed = await pendingCompress;
									if (state.aborted) return;
								}
							} else if (typeof /** @type {any} */ (compressed).then === 'function') {
								compressed = await compressed;
								if (state.aborted) return;
							}
							if (/** @type {Uint8Array} */ (compressed).byteLength < body.byteLength) {
								body = /** @type {Uint8Array} */ (compressed);
								encoding = chosen;
							}
						}
					}
				}
				state.responseStarted = true;
				// A body that differs from the length its response declares is
				// framed by that length, as a streamed one is (see FramedBody).
				// A body that keeps the connection goes out by tryEnd, which writes
				// what the socket takes now and leaves the rest to endBoundedBody.
				/** @type {true | false | Promise<boolean>} */
				let opened = true;
				if (close !== false) {
					res.cork(() => {
						const isEncoded = encoding !== '';
						const length = writeHeaders(res, response, isEncoded, isEncoded, shared);
						if (encoding) {
							res.writeHeader('content-encoding', encoding);
						} else if (length !== null) {
							const declared = framedLength(response.status, length);
							if (declared !== null && declared !== body.byteLength) {
								framed = new FramedBody(res, declared, state, target, requestId);
								opened = framed.push(body, true);
								return;
							}
						}
						res.end(body, close);
					});
				} else if (!encoding && declaresOtherLength(response, body)) {
					res.cork(() => {
						framed = new FramedBody(res, /** @type {number} */ (framedLength(response.status, writeHeaders(res, response, false, false, shared))), state, target, requestId);
						opened = framed.push(body, true);
					});
				} else if (!startBoundedBody(res, response, body, encoding, shared) && !state.aborted) {
					await endBoundedBody(res, body.byteLength <= SSR_BACKPRESSURE_THRESHOLD ? new Uint8Array(body) : body, state);
				}
				if (framed !== null) {
					// The finish path below ends or closes it, as for a stream.
					streaming = true;
					streamDone = opened === true || (opened !== false && await opened);
				}
			}
			return;
		}

		// Streaming response. Headers and the first two chunks in hand share one
		// cork so a pending chunk cannot hold them. Each later write has its own, which
		// also avoids the uWS "writes must be made from within a corked callback"
		// warning.
		if (state.aborted) return;
		streaming = true;
		state.body?.streamStarts();
		state.responseStarted = true;
		let sent = 0;
		// The next chunk in hand, released here so a slow client does not hold
		// the ones already written; null once reading goes on.
		const inHand = () => {
			if (sent >= ready.length) return null;
			const bytes = ready[sent];
			ready[sent++] = null;
			return bytes;
		};
		const write = (/** @type {Uint8Array} */ bytes, corked = false) => framed !== null
			? framed.push(bytes, corked)
			: writeChunkWithBackpressure(res, bytes, WRITABLE_LIMIT_MS, state);

		// A declared length frames the stream instead of chunked coding, so a
		// download reports its size and progress (see FramedBody). The first
		// chunk goes out in the head's cork either way.
		/** @type {true | false | Promise<boolean>} */
		let result = true;
		let written = firstBytes.byteLength;
		res.cork(() => {
			const declared = framedLength(response.status, writeHeaders(res, response));
			if (declared !== null) framed = new FramedBody(res, declared, state, target, requestId);
			result = write(firstBytes, true);
			const next = result === true && !state.aborted ? inHand() : null;
			if (next !== null) {
				written += next.byteLength;
				result = write(next, true);
			}
		});
		if (state.aborted) return;
		if (result === true) drainUnnoticed(res);
		const stayOpen = silenceGuard(res);
		for (;;) {
			if (result === false) break;
			if (result !== true && (!(await result) || state.aborted)) break;
			stayOpen(written);
			let bytes = inHand();
			if (bytes === null) {
				const next = pending || reader.read();
				pending = null;
				const { done, value } = await next;
				if (done) { streamDone = true; break; }
				if (state.aborted) break;
				bytes = responseChunkBytes(value);
			}
			if (bytes.byteLength === 0 && bytes.buffer.detached) throw detachedChunk();
			written = bytes.byteLength;
			result = write(bytes);
		}
	} finally {
		/** @type {unknown} */
		let failure = null;
		if (state.cancelResponse === cancel) state.cancelResponse = null;
		releaseReadAllowance(allowance);
		if (streaming && !state.aborted) {
			if (streamDone) {
				// A chunked response cannot add Connection: close after its
				// headers, so its end waits for the rest of the body.
				// A framed one ends with its last byte, held back for this, and
				// one that ended short of its declared length closes instead.
				const end = answerBody(state, false);
				if (end === false || ((await end) !== null && !state.aborted)) {
					if (framed === null) res.cork(() => res.end());
					else {
						let ended = false;
						try {
							const finished = framed.finish();
							ended = finished === true || (finished !== false && await finished);
						} catch (error) { failure = error; }
						if (!ended && !state.aborted) {
							state.closedByServer = true;
							await closeAtCheckPhase(res, state);
						}
					}
				}
			} else {
				// Backpressure drained past its deadline, the source
				// failed mid-body (a rejecting reader.read() exits the loop
				// without setting streamDone), or a framed body ran past its
				// declared length. Abruptly close the connection
				// rather than sending a clean EOF on a partial body, which
				// would look like a successful but truncated response.
				// close() fires the abort callback, so mark the close as ours:
				// the failure path must still report a source fault it is
				// about to rethrow, where a client-initiated abort stays silent.
				state.closedByServer = true;
				await closeAtCheckPhase(res, state);
			}
		}
		reader?.cancel().catch(() => {});
		reader?.releaseLock();
		if (failure !== null) throw failure;
	}
}
