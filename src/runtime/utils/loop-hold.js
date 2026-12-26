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
