// The relay between the workers of one server, for a plugin that decides for
// each viewer what it gets. Such a plugin knows its own viewers only, so every
// worker needs the whole of it.

import { defineSlot } from './ws-symbols.js';

/**
 * @typedef {object} RelayReceiver
 * @property {(topic: string) => boolean} holds - It decides who gets what of this topic.
 * @property {string} key - It also takes what another worker sent with this key.
 * @property {(topic: string, event: string | undefined, data: any, envelope: string | null, platform: any) => boolean} receive -
 *   True when the frame is delivered, false to deliver it as usual. Without an
 *   `event` the frame is in `envelope`.
 */

const WORKER_RELAY_KEY = /* @__PURE__ */ Symbol.for('adapter-uws.worker-relay');

/**
 * `send` hands a value to the other workers and delivers nothing here. It is null
 * without other workers. `receivers` is empty unless a plugin needs it.
 *
 * On `globalThis`, because the bundler can give a plugin and the runtime separate
 * copies of this module.
 * @type {{ send: ((topic: string, event: string, data: any, key: string) => void) | null, receivers: Set<RelayReceiver> }}
 */
export const workerRelay = /* @__PURE__ */ (() => {
	if (!globalThis[WORKER_RELAY_KEY]) defineSlot(globalThis, WORKER_RELAY_KEY, { send: null, receivers: new Set() });
	return globalThis[WORKER_RELAY_KEY];
})();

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
	for (const receiver of workerRelay.receivers) {
		if (receiver.holds(topic)) return receiver.receive(topic, event, data, envelope, platform);
	}
	if (key !== null) {
		for (const receiver of workerRelay.receivers) {
			if (receiver.key === key) return receiver.receive(topic, event, data, envelope, platform);
		}
	}
	return false;
}
