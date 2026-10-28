import { MAX_COALESCED_KEYS_PER_CONNECTION } from '../../../src/runtime/utils/caps.js';

export function createCoalescedCapProbe() {
	const holds = new WeakMap();
	return {
		init({ platform }) {
			platform.authorizeDelivery((ws, delivery) => {
				if (delivery.event === 'cap-hold') return holds.get(ws);
				// Hold the tail after the ordered report; there is no reason to
				// send a million filler frames to prove the oldest-key decision.
				if (delivery.event === 'cap-tail') return new Promise(() => {});
				return true;
			});
		},
		message(ws, { platform }) {
			let release;
			holds.set(ws, new Promise(resolve => { release = resolve; }));
			platform.send(ws, 'probe', 'cap-hold', 0);
			const send = (key, event, data) => platform.sendCoalesced(ws, { key, topic: 'probe', event, data });
			send(undefined, 'cap-evicted', 0);
			send('report', 'cap-report', { updated: false });
			for (let key = 0; key < MAX_COALESCED_KEYS_PER_CONNECTION - 2; key++) send(key, 'cap-tail', 0);
			// Updating at capacity must preserve insertion order and evict none.
			send('report', 'cap-report', { updated: true, cap: MAX_COALESCED_KEYS_PER_CONNECTION });
			// A new key at the real configured capacity must evict undefined.
			send('overflow', 'cap-tail', 0);
			release(true);
		}
	};
}

const probe = createCoalescedCapProbe();
export const init = probe.init;
export const message = probe.message;
