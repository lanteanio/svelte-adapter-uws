import { deadlineNow, outsideRequests, setIntervalTimer, clearIntervalTimer } from '../runtime.js';

// How long a response waits for its socket to take more before it is given up.
export const WRITABLE_LIMIT_MS = 60000;

// uWebSockets closes a response about 10 seconds after a write that did not fit
// into the socket. A slow line can need longer until the kernel reports the
// socket as writable again, although data flows all the time.
const RENEW_MS = 4000;

/** @type {Map<any, number>} Waiting responses and when each is given up. */
const waiting = new Map();
/** @type {ReturnType<typeof setIntervalTimer> | null} */
let timer = null;

// pause() followed by resume() changes nothing on the connection and starts the
// 10 seconds again. resume() alone would stop the polling of the socket.
function renew() {
	const now = deadlineNow();
	for (const [res, until] of waiting) {
		if (now < until) {
			res.pause();
			res.resume();
		} else stopWaiting(res);
	}
	if (waiting.size === 0 && timer !== null) stopTimer();
}

function stopTimer() {
	clearIntervalTimer(timer);
	timer = null;
}

function wait(res, until = deadlineNow() + WRITABLE_LIMIT_MS) {
	waiting.set(res, until);
	if (timer !== null) return;
	timer = outsideRequests(setIntervalTimer, renew, RENEW_MS);
	if (typeof timer?.unref === 'function') timer.unref();
}

/**
 * `res.onWritable` for a response whose last write did not fit. It stays open
 * until its socket was not writable for WRITABLE_LIMIT_MS.
 * @param {any} res
 * @param {(offset: number) => boolean} callback
 */
export function onWritable(res, callback) {
	wait(res);
	res.onWritable((offset) => {
		// Set before the callback, which may end the response.
		wait(res);
		const written = callback(offset);
		if (written) stopWaiting(res);
		return written;
	});
}

/**
 * For a response that goes on after a write that succeeded. A small one only
 * went into the cork, and uWebSockets does not say when the socket refuses it
 * after that. The 10 seconds run then, whatever is written later, and without a
 * callback the writable event starts them again. With one it ends them, and the
 * empty cork sends what was refused.
 * @param {any} res
 */
export function drainUnnoticed(res) {
	res.onWritable(() => {
		res.cork(() => {});
		return true;
	});
}

// A connection takes this much at least from a source that writes it at once.
const SOCKET_ROOM_BYTES = 16384;

/**
 * Keeps a stream open while its source is silent behind a chunk the socket may
 * have refused. Call it with the size of each chunk that was written. Whether the
 * socket did refuse it shows only in the next write, so this has no end of its
 * own. A stream that sends little at a time is left alone: renewing costs system
 * calls and has to go on once it has begun, because it arms the 10 seconds.
 * @param {any} res
 * @returns {(bytes: number) => void}
 */
export function silenceGuard(res) {
	let recent = 0;
	let last = 0;
	return (bytes) => {
		const now = deadlineNow();
		if (now - last > RENEW_MS) recent = 0;
		last = now;
		recent += bytes;
		if (recent > SOCKET_ROOM_BYTES && !waiting.has(res)) wait(res, Infinity);
	};
}

/** A finished response must not be touched again. @param {any} res */
export function stopWaiting(res) {
	const until = waiting.get(res);
	waiting.delete(res);
	// Most guarded streams end before the first renewal. The timer stays for the
	// next one then, and ends itself when there is none.
	if (waiting.size === 0 && timer !== null && until !== Infinity) stopTimer();
}
