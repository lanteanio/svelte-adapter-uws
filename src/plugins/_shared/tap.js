// A cursor or presence store asks the server for its `__` topic with a snapshot
// frame. Only that store knows when nobody on the page reads it any more, so it
// gives the topic back here, a moment later: a remount in between keeps it.

import { setTimer, clearTimer } from '../../client-runtime.js';

const RELEASE_DELAY = 1000;
const MAX_RELEASED = 64;

/**
 * Topics without a reader: the timer that gives one back, or null once it went.
 * @type {Map<string, any>}
 */
const leaving = /* @__PURE__ */ new Map();

/**
 * Keep the topic, because it is in use again.
 * @param {string} tap
 * @returns {boolean} whether this came in time, before it was given back
 */
export function keepTap(tap) {
	const timer = leaving.get(tap);
	leaving.delete(tap);
	clearTimer(timer);
	return timer != null;
}

/**
 * Whether the topic lost its last reader and none came back.
 * @param {string} tap
 * @returns {boolean}
 */
export function isLeaving(tap) {
	return leaving.has(tap);
}

/**
 * Give the topic back unless {@link keepTap} is called within the delay.
 * @param {string} tap
 * @param {{ send(data: any): boolean }} connection - the one it was asked on
 */
export function releaseTap(tap, connection) {
	keepTap(tap);
	leaving.set(tap, setTimer(() => {
		leaving.set(tap, null);
		if (leaving.size > MAX_RELEASED) {
			for (const [released, timer] of leaving) {
				if (timer === null) { leaving.delete(released); break; }
			}
		}
		connection.send({ type: 'unsubscribe', topic: tap });
	}, RELEASE_DELAY));
}
