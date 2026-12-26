import { monotonicNow, setImmediateTimer } from '../runtime.js';

// uSockets reads a socket again at once while a read fills its whole buffer of
// 512 KiB. A client that sends faster than its frames are handled therefore
// keeps the event loop inside that one read: no other socket, request or timer
// gets a turn for as long as it goes on. WebSockets cannot be paused, so the
// connection has to end.

/** How much of one connection is handled between two looks at the clock: 256 KiB. */
const LOOK_BYTES = 262144;

/** 1 MiB, past a single read, so that only a read that repeats can reach it. */
const HOLD_BYTES = 1048576;

/** How long one connection may keep the loop from its next turn. */
export const LOOP_HOLD_MS = 250;

/** What a frame costs beside its payload: a small one is mostly header. */
const FRAME_BYTES = 8;

export const LOOP_HOLD_CLOSE_REASON = 'event loop held';

/**
 * Tells when frames of one connection have kept the event loop from turning.
 * An immediate runs once per turn, so one that is still waiting after
 * LOOP_HOLD_MS says that nobody else had a turn either. A connection below
 * LOOK_BYTES costs one compare and one addition per frame.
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
	let waiting = false;
	const turned = () => { waiting = false; };

	const look = () => {
		held += bytes;
		bytes = 0;
		if (waiting && held >= 0) return held >= HOLD_BYTES && clock() - since >= LOOP_HOLD_MS;
		held = 0;
		since = clock();
		if (!waiting) {
			waiting = true;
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
