// A cursor or presence store asks the server for its `__` topic with a snapshot
// frame. Only the stores know when nobody on the page reads it any more, so the
// last one gives the topic back here, a moment later: a remount in between keeps it.

import { clientConnection } from '../../client-connection.js';
import { setTimer, clearTimer } from '../../client-runtime.js';

const RELEASE_DELAY = 1000;

/**
 * Topics the page asked for and has not given back, whichever store asked: one
 * that is mounted in a hidden tab does not ask itself.
 * @type {Set<string>}
 */
export const asked = /* @__PURE__ */ new Set();

/**
 * Mounted stores per topic. `cursor()` and `presence()` do not list them all: a
 * store that is first read later, or read a second time, is not in their memo.
 * @type {Map<string, number>}
 */
export const readers = /* @__PURE__ */ new Map();

/** The timers that give topics back. @type {Map<string, any>} */
const leaving = /* @__PURE__ */ new Map();

/** Count a store that is mounted on the topic. @param {string} tap */
export function readTap(tap) {
	readers.set(tap, (readers.get(tap) ?? 0) + 1);
	keepTap(tap);
}

/**
 * Take a store off the count.
 * @param {string} tap
 * @returns {boolean} whether it was the last one
 */
export function leaveTap(tap) {
	const left = readers.get(tap) - 1;
	if (left) readers.set(tap, left);
	else readers.delete(tap);
	return !left;
}

/** Keep the topic, because it is in use again. @param {string} tap */
export function keepTap(tap) {
	clearTimer(leaving.get(tap));
	leaving.delete(tap);
}

/**
 * Give a topic back that the page asked for, unless {@link keepTap} is called
 * within the delay.
 * @param {string} tap
 */
export function releaseTap(tap) {
	if (!asked.has(tap)) return;
	keepTap(tap);
	leaving.set(tap, setTimer(() => {
		leaving.delete(tap);
		asked.delete(tap);
		clientConnection.get().send({ type: 'unsubscribe', topic: tap });
	}, RELEASE_DELAY));
}
