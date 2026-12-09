import { PayloadTooLargeError, drainLimit, DRAIN_ALLOWANCE } from './runtime/handler/http-helpers.js';
import { setTimer, clearTimer, setImmediateTimer, clearImmediateTimer } from './runtime/runtime.js';

// An answer held for the rest of its body is bounded as production bounds it:
// the rest has to arrive at 16 KiB/s or more, measured over each period, and a
// period that falls short ends the wait and the connection with it.
const BODY_WAIT_LIMIT_MS = 10000;
const BODY_WAIT_BYTES = 16 * 1024 * (BODY_WAIT_LIMIT_MS / 1000);
const BODY_HIGH_WATER_MARK = 64 * 1024;
const BODY_PAUSE_LIMIT_MS = 10000;

/** @param {any} timer */
const unref = (timer) => {
	if (typeof timer?.unref === 'function') timer.unref();
	return timer;
};

/**
 * The auth endpoint's request body under a byte budget, settled the way
 * production settles it before each answer.
 *
 * Node owns these chunks beyond its callback, so the Request can consume them
 * directly. The stream queues up to 64 KiB before pausing after the current
 * read pass. Each pause lasts at most ten seconds, so an ignoring hook cannot
 * indefinitely defer counting bytes behind the queue. Every byte counts toward
 * the budget, including the ones discarded once nothing reads the body. Past
 * it the 413 waits for the rest, read and discarded, and `refuse` writes it
 * (see drainRest).
 *
 * `answer(canClose)` settles the body for the answer about to be written. A
 * complete body answers at once and keeps the connection. Otherwise the
 * answer waits for the rest to arrive and be discarded (or read, by a reader
 * that keeps up), bounded by the pace above, and keeps the connection too.
 * The rest of a body nothing uses any more is discarded up to the drain
 * allowance past what had arrived by then (see unused); past it, and when the
 * rest stalls, the answer closes the connection, or goes without it when it
 * cannot carry the close (the implicit 204).
 *
 * @param {import('node:http').IncomingMessage | import('node:http2').Http2ServerRequest} req
 * @param {number} limit
 * @param {{ refuse: (close: boolean) => void, close: () => void }} hooks -
 *   `refuse`: answer the budget overrun, closing the connection with it when
 *   `close` is set; `close`: drop the connection with no answer
 */
export function authRequestBody(req, limit, { refuse, close }) {
	/** @type {ReadableStreamDefaultController<Uint8Array>} */
	let controller;
	let total = 0;
	let settled = false;    // the stream takes no more bytes
	let complete = false;   // the last byte arrived
	let refused = false;    // the budget was exceeded
	let answering = false;  // a reader holds the body while an answer waits
	let finalized = false;
	/** @type {boolean | null} */
	let closing = false;
	/** @type {((close: boolean | null) => void) | null} */
	let waiting = null;
	let canCloseHeld = true;
	/** @type {any} */
	let waitTimer = null;
	let waitBytes = 0;
	/** @type {any} */
	let passCheck = null;
	/** @type {any} */
	let keepUpCheck = null;
	// Once nothing uses the body: where its discarded rest may end.
	let drainEnd = Infinity;
	const declared = parseInt(/** @type {any} */ (req.headers)['content-length'] ?? '', 10);
	/** @type {Buffer | null} */
	let queuedFirst = null;
	/** @type {Array<Buffer | undefined> | null} */
	let queued = null;
	let queuedHead = 0;
	let queuedBytes = 0;
	let pulling = false;
	/** @type {any} */
	let pauseTask = null;
	/** @type {any} */
	let pauseTimer = null;
	const stopPause = () => {
		if (pauseTask !== null) { clearImmediateTimer(pauseTask); pauseTask = null; }
		if (pauseTimer !== null) { clearTimer(pauseTimer); pauseTimer = null; }
	};

	const detach = () => {
		stopPause();
		req.off('data', onData);
		req.off('end', onEnd);
		req.off('aborted', onAborted);
		req.off('error', onError);
	};
	/** @param {Error} [error] */
	const settle = (error) => {
		if (settled) return;
		settled = true;
		stopPause();
		queuedFirst = null;
		queued = null;
		queuedHead = queuedBytes = 0;
		pulling = false;
		if (keepUpCheck !== null) { clearImmediateTimer(keepUpCheck); keepUpCheck = null; }
		if (error) controller.error(error);
		else controller.close();
		// Discarded from here on, never retained.
		req.resume();
	};
	/** @param {boolean | null} decision */
	const finish = (decision) => {
		finalized = true;
		closing = decision;
	};
	/** @param {boolean | null} decision */
	const endWait = (decision) => {
		const resolve = /** @type {(close: boolean | null) => void} */ (waiting);
		waiting = null;
		if (passCheck !== null) { clearImmediateTimer(passCheck); passCheck = null; }
		if (waitTimer !== null) { clearTimer(waitTimer); waitTimer = null; }
		finish(decision);
		resolve(decision);
	};
	const armWait = () => {
		if (waitTimer !== null) clearTimer(waitTimer);
		waitBytes = 0;
		waitTimer = unref(setTimer(onWaitLimit, BODY_WAIT_LIMIT_MS));
	};
	const onWaitLimit = () => {
		waitTimer = null;
		if (waiting === null) return;
		settle(new Error('Request body not read'));
		stopWaiting();
	};
	// A held answer stops waiting for the rest: it closes the connection, or
	// goes with it when it cannot carry the close.
	const stopWaiting = () => {
		if (canCloseHeld) {
			endWait(true);
			return;
		}
		detach();
		endWait(null);
		close();
	};
	// A decision to close waits for the read in progress, which can complete
	// the body.
	const closeAfterRead = () => {
		if (passCheck !== null) return;
		passCheck = unref(setImmediateTimer(() => {
			passCheck = null;
			if (waiting !== null) endWait(true);
		}));
	};
	// Nothing uses the body any more: its rest is discarded for the answer, up
	// to the drain allowance past what had arrived by now, and never past the
	// budget, which refuses it. The end is fixed the first time. Says whether a
	// declared rest fits.
	const unused = () => {
		if (drainEnd === Infinity) drainEnd = Math.min(limit, total + DRAIN_ALLOWANCE);
		return !(declared > drainEnd);
	};
	// A reader holding the body while its answer waits has to keep up: a queue
	// still full once this read pass is over fails the body, and the answer
	// waits for the rest to be discarded instead.
	const checkKeepsUp = () => {
		if (keepUpCheck !== null) return;
		keepUpCheck = setImmediateTimer(() => {
			keepUpCheck = null;
			if (settled || complete || queuedBytes < BODY_HIGH_WATER_MARK) return;
			settle(new Error('Request body not read'));
			if (waiting !== null && !unused()) stopWaiting();
		});
	};
	const onEnd = () => {
		complete = true;
		if (keepUpCheck !== null) { clearImmediateTimer(keepUpCheck); keepUpCheck = null; }
		detach();
		if (!settled && queuedFirst === null) {
			settled = true;
			controller.close();
		}
		if (waiting !== null) endWait(false);
	};
	/** @param {Error} error */
	const onGone = (error) => {
		detach();
		settle(error);
		if (waiting !== null) endWait(null);
		else if (!finalized) finish(null);
	};
	const onAborted = () => onGone(new Error('Request aborted'));
	/** @param {Error} error */
	const onError = (error) => onGone(error);
	/** @param {Buffer} chunk */
	const onData = (chunk) => {
		total += chunk.byteLength;
		if (total > limit) {
			refused = true;
			detach();
			settle(new PayloadTooLargeError());
			if (waiting !== null) endWait(null);
			else finish(null);
			if (req.httpVersionMajor >= 2) refuse(false);
			else if (total > drainLimit(limit)) refuse(true);
			else drainRest(req, total, drainLimit(limit), (decision) => { if (decision === null) close(); else refuse(decision); });
			return;
		}
		if (waitTimer !== null && (waitBytes += chunk.byteLength) >= BODY_WAIT_BYTES) armWait();
		if (settled) {
			if (waiting !== null && total > drainEnd) {
				if (canCloseHeld) closeAfterRead();
				else stopWaiting();
			}
			return;
		}
		if (pulling) {
			pulling = false;
			controller.enqueue(chunk);
		} else {
			if (queuedFirst === null) queuedFirst = chunk;
			else (queued ??= []).push(chunk);
			queuedBytes += chunk.byteLength;
		}
		if (queuedBytes >= BODY_HIGH_WATER_MARK) {
			if (answering) checkKeepsUp();
			else if (pauseTask === null && pauseTimer === null) {
				pauseTask = setImmediateTimer(() => {
					pauseTask = null;
					if (settled || complete || answering || queuedBytes < BODY_HIGH_WATER_MARK) return;
					req.pause();
					pauseTimer = unref(setTimer(() => {
						pauseTimer = null;
						req.resume();
					}, BODY_PAUSE_LIMIT_MS));
				});
			}
		}
	};
	const body = new ReadableStream({
		start(value) {
			controller = value;
			req.on('data', onData);
			req.once('end', onEnd);
			req.once('aborted', onAborted);
			req.once('error', onError);
			if (req.aborted) onAborted();
			else if (req.readableEnded) onEnd();
			else req.resume();
		},
		pull() {
			if (settled) return;
			if (queuedFirst !== null) {
				const chunk = queuedFirst;
				queuedBytes -= chunk.byteLength;
				if (queued === null) queuedFirst = null;
				else {
					queuedFirst = /** @type {Buffer} */ (queued[queuedHead]);
					queued[queuedHead++] = undefined;
					if (queuedHead === queued.length) { queued = null; queuedHead = 0; }
					else if (queuedHead >= 64 && queuedHead * 2 >= queued.length) {
						queued = queued.slice(queuedHead);
						queuedHead = 0;
					}
				}
				controller.enqueue(chunk);
				if (complete && queuedFirst === null) { settled = true; controller.close(); return; }
			} else {
				pulling = true;
			}
			if (queuedBytes < BODY_HIGH_WATER_MARK) { stopPause(); req.resume(); }
		},
		cancel() {
			// Discard, not retain, what still arrives; it still counts.
			settled = true;
			queuedFirst = null;
			queued = null;
			queuedHead = queuedBytes = 0;
			pulling = false;
			stopPause();
			req.resume();
			const fits = unused();
			if (waiting !== null && canCloseHeld && !fits) closeAfterRead();
		}
	}, { highWaterMark: 0 });

	return {
		body,
		/** Whether the budget was exceeded, and `refuse` called for it. */
		get refused() { return refused; },
		/**
		 * Settle the body for the final answer about to be written.
		 *
		 * @param {boolean} [canClose] - that answer can carry Connection: close
		 * @returns {false | Promise<boolean | null>} false: write it and keep
		 *   the connection. Otherwise a promise for the decision: null when the
		 *   answer must not be written, else whether it closes the connection.
		 */
		answer(canClose = true) {
			// Asked again, as a failure path does after a throw: the same
			// decision, and never a second write behind an answer still held.
			if (finalized) return closing === false ? false : Promise.resolve(closing);
			if (waiting !== null) return Promise.resolve(null);
			if (complete) {
				finish(false);
				return false;
			}
			const locked = !settled && body.locked;
			if (locked) {
				answering = true;
				stopPause();
				req.resume();
				if (queuedBytes >= BODY_HIGH_WATER_MARK) checkKeepsUp();
			} else {
				settle(new Error('Request completed'));
			}
			const fits = locked || unused();
			return new Promise((resolve) => {
				waiting = resolve;
				canCloseHeld = canClose;
				armWait();
				if (canClose && !fits) closeAfterRead();
			});
		},
		/** Stop counting once the answer is written; what still arrives is drained. */
		release() {
			if (waiting !== null) endWait(null);
			if (waitTimer !== null) { clearTimer(waitTimer); waitTimer = null; }
			if (keepUpCheck !== null) { clearImmediateTimer(keepUpCheck); keepUpCheck = null; }
			detach();
			req.resume();
		}
	};
}

/**
 * Read and discard the rest of a body an answer waits for, as production
 * drains one. `decide(false)` once the rest has arrived, so the answer keeps
 * the connection; `decide(true)` once the request runs past `limit` bytes in
 * all, so the answer closes it; `decide(null)` when the rest stops coming at
 * the pace production holds every body to, so the connection goes without
 * the answer. Nothing is decided once the client is gone.
 *
 * @param {import('node:http').IncomingMessage | import('node:http2').Http2ServerRequest} req
 * @param {number} read bytes of the body already read
 * @param {number} limit
 * @param {(decision: boolean | null) => void} decide
 */
function drainRest(req, read, limit, decide) {
	/** @type {any} */
	let timer = null;
	let waitBytes = 0;
	const stop = () => {
		req.off('data', onData);
		req.off('end', onEnd);
		req.off('close', stop);
		if (timer !== null) { clearTimer(timer); timer = null; }
	};
	/** @param {boolean | null} decision */
	const finish = (decision) => {
		stop();
		decide(decision);
	};
	const arm = () => {
		if (timer !== null) clearTimer(timer);
		waitBytes = 0;
		timer = unref(setTimer(() => { timer = null; finish(null); }, BODY_WAIT_LIMIT_MS));
	};
	/** @param {Buffer} chunk */
	const onData = (chunk) => {
		if ((read += chunk.byteLength) > limit) finish(true);
		else if ((waitBytes += chunk.byteLength) >= BODY_WAIT_BYTES) arm();
	};
	const onEnd = () => finish(false);
	req.on('data', onData);
	req.once('end', onEnd);
	req.once('close', stop);
	arm();
	req.resume();
}

/**
 * Write an auth endpoint refusal decided before the body is read, as
 * production writes one. A request that frames no body gets it at once. One
 * whose body fits the drain limit gets it once that body has arrived, read and
 * discarded, and keeps its connection; a declared length past the limit gets
 * it at once, and a chunked body once it runs past it, and both close the
 * connection. Over HTTP/2 the refusal ends the stream at once, and node drains
 * the rest.
 *
 * @param {import('node:http').IncomingMessage | import('node:http2').Http2ServerRequest} req
 * @param {import('node:http').ServerResponse | import('node:http2').Http2ServerResponse} res
 * @param {(close: boolean) => void} write ends the response, closing the
 *   connection with it when `close` is set
 * @param {number} [budget] what the request may have read: the endpoint's cap
 *   for a 413, zero for a refusal of anything else
 */
export function refuseUnreadBody(req, res, write, budget = 0) {
	const headers = /** @type {Record<string, string | undefined>} */ (req.headers);
	const chunked = headers['transfer-encoding'] !== undefined;
	const length = parseInt(headers['content-length'] ?? '', 10);
	if (req.httpVersionMajor >= 2 || req.readableEnded || (!chunked && !(length > 0))) {
		req.resume();
		write(false);
		return;
	}
	const limit = drainLimit(budget);
	if (!chunked && length > limit) {
		req.resume();
		write(true);
		return;
	}
	drainRest(req, 0, limit, (decision) => {
		if (res.destroyed || res.headersSent) return;
		if (decision === null) res.destroy();
		else write(decision);
	});
}
