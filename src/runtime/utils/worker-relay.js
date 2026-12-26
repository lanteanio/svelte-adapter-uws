// The relay between the workers of one server, for a plugin that decides for
// each viewer what it gets. Such a plugin knows its own viewers only, so every
// worker needs the whole of it.

import { defineSlot } from './ws-symbols.js';

/**
 * @typedef {object} RelayReceiver
 * @property {(topic: string, key: string | null) => number} claim - The highest claim
 *   gets the frame, 0 is none. `key` is what `send` was called with, null for an
 *   ordinary publish.
 * @property {(topic: string, event: string | undefined, data: any, envelope: string | null, platform: any) => boolean} receive -
 *   True when the frame is delivered, false to deliver it as usual. Without an
 *   `event` the frame is in `envelope`.
 */

const WORKER_RELAY_KEY = /* @__PURE__ */ Symbol.for('adapter-uws.worker-relay');

/**
 * `send` hands a value to the other workers and delivers nothing here. It is null
 * without other workers. `receivers` is empty unless a plugin needs it, and does not
 * keep them alive. `made` counts them.
 *
 * On `globalThis`, because the bundler can give a plugin and the runtime separate
 * copies of this module.
 * @type {{ send: ((topic: string, event: string, data: any, key: string) => void) | null, receivers: Set<WeakRef<RelayReceiver>>, made: number }}
 */
export const workerRelay = /* @__PURE__ */ (() => {
	if (!globalThis[WORKER_RELAY_KEY]) defineSlot(globalThis, WORKER_RELAY_KEY, { send: null, receivers: new Set(), made: 0 });
	return globalThis[WORKER_RELAY_KEY];
})();

// Without other workers no frame arrives, so nothing else would drop the entry of a
// tracker that is gone.
const dropped = /* @__PURE__ */ new FinalizationRegistry((ref) => { workerRelay.receivers.delete(ref); });

/** @param {RelayReceiver} receiver */
export function addReceiver(receiver) {
	const ref = new WeakRef(receiver);
	workerRelay.receivers.add(ref);
	dropped.register(receiver, ref);
}

/**
 * Offer a frame of another worker to the receivers.
 * @param {string} topic
 * @param {string | null} key - null for an ordinary publish
 * @param {string | undefined} event
 * @param {any} data
 * @param {string | null} envelope
 * @param {any} platform
 * @returns {boolean} whether one of them has delivered it
 */
export function receiveRelayed(topic, key, event, data, envelope, platform) {
	let taker = null;
	let highest = 0;
	for (const ref of workerRelay.receivers) {
		const receiver = ref.deref();
		if (receiver === undefined) { workerRelay.receivers.delete(ref); continue; }
		const claim = receiver.claim(topic, key);
		if (claim <= highest) continue;
		taker = receiver;
		highest = claim;
	}
	return taker !== null && taker.receive(topic, event, data, envelope, platform);
}
