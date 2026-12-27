import { monotonicNow, setImmediateTimer } from '../runtime.js';

// uSockets reads a socket again at once while a read fills its whole buffer of
// 512 KiB. A client that sends faster than its frames are handled therefore
// keeps the event loop inside that one read: no other socket, request or timer
// gets a turn for as long as it goes on. WebSockets cannot be paused, so the
// connection has to end.

/** How much of one connection is handled between two looks at the clock: 256 KiB. */
const LOOK_BYTES = 262144;

/** 1 MiB. A connection below that is not what holds the loop. */
const HOLD_BYTES = 1048576;

/**
 * 8 MiB. A burst with slow work can hold the loop for long too, but it ends, and
 * only its size tells it from a flood.
 */
const TURN_BYTES = 8388608;

/** How long a turn of the loop may last once that much went by in it. */
export const LOOP_HOLD_MS = 250;

/** What a frame costs beside its payload: a small one is mostly header. */
const FRAME_BYTES = 8;

/**
 * What a ping or pong counts on top, 64 bytes in all. An empty one takes 6 bytes
 * on the wire but as much work as a small message, and nobody needs many.
 */
export const PING_BYTES = 56;

/** What one HTTP request counts. Everything below is in this unit. */
export const REQUEST_COST = 32;

/** 32 requests, how many are handled between two looks. */
const LOOK_COST = 1024;

/**
 * 64 requests. A connection with fewer in one turn stays, however slow they are:
 * the few clients that do not wait for each answer send about ten ahead.
 */
const HOLD_LOOKS = 2;

/**
 * How long one connection may have a turn of the loop to itself with its requests.
 * A visitor who connects waits for two turns, one to be let in and one to be read.
 */
export const REQUEST_HOLD_MS = 25;

export const LOOP_HOLD_CLOSE_REASON = 'event loop held';

/**
 * Tells when frames keep the event loop from turning. An immediate runs once per
 * turn, so one that is still waiting after LOOP_HOLD_MS says how long the turn
 * lasts. The time and TURN_BYTES count for the whole turn, because several
 * connections can hold it one after the other, HOLD_BYTES for each of them.
 * A connection below LOOK_BYTES costs one compare and one addition per frame.
 *
 * @param {() => number} [clock]
 * @param {(callback: () => void) => unknown} [immediate]
 */
export function createLoopHold(clock = monotonicNow, immediate = setImmediateTimer) {
	/** @type {object | null} */
	let current = null;
	let bytes = 0;
	let held = -Infinity;
	let since = 0;
	let turnBytes = 0;
	let waiting = false;
	const turned = () => { waiting = false; };

	const look = () => {
		held += bytes;
		turnBytes += bytes;
		bytes = 0;
		if (waiting && held >= 0) return held >= HOLD_BYTES && turnBytes >= TURN_BYTES && clock() - since >= LOOP_HOLD_MS;
		held = 0;
		if (!waiting) {
			waiting = true;
			since = clock();
			turnBytes = 0;
			immediate(turned);
		}
		return false;
	};

	return {
		/** @param {object} ws @param {number} length of the payload @returns {boolean} whether to close `ws` */
		holds(ws, length) {
			if (ws !== current) {
				current = ws;
				bytes = 0;
				held = -Infinity;
			}
			bytes += length + FRAME_BYTES;
			return bytes >= LOOK_BYTES && look();
		},
		/** @param {object} ws */
		closed(ws) {
			if (ws === current) current = null;
		}
	};
}

/**
 * The same for HTTP, where the parser hands over request after request of one
 * connection. Browsers and proxies wait for each answer, so a connection of theirs has one
 * request in a turn of the loop, however many visitors it carries. The limits
 * can therefore be much lower than for WebSockets.
 *
 * A response does not say which connection it belongs to. A look asks for the port,
 * and only when that is the one of the look before for the address, the clock and an
 * immediate that tells when the turn is over, as those cost more. All requests a
 * connection has in one turn come one after the other, so the same peer at two looks
 * in one turn means that everything in between was its own.
 *
 * @param {() => number} [clock]
 * @param {(callback: () => void) => unknown} [immediate]
 */
export function createRequestHold(clock = monotonicNow, immediate = setImmediateTimer) {
	let sum = 0;
	let looks = 0;
	let port = 0;
	let address = '';
	let since = 0;
	let waiting = false;
	const turned = () => { waiting = false; };

	const look = (/** @type {{ getRemotePort(): number, getRemoteAddress(): ArrayBuffer }} */ res) => {
		sum = 0;
		const last = port;
		port = res.getRemotePort();
		if (port !== last) {
			address = '';
			return false;
		}
		const from = Buffer.from(res.getRemoteAddress()).toString('latin1');
		if (waiting && from === address) return ++looks >= HOLD_LOOKS && clock() - since >= REQUEST_HOLD_MS;
		address = from;
		looks = 0;
		since = clock();
		if (!waiting) {
			waiting = true;
			immediate(turned);
		}
		return false;
	};

	return (/** @type {any} */ res, /** @type {number} */ cost) => {
		sum += cost;
		return sum >= LOOK_COST && look(res);
	};
}
