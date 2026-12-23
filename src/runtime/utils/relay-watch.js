import { diagnosticError, emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { detachName } from './topic.js';

/**
 * `platform[WS_RELAY_WATCH](topic, receive)` calls `receive` with the envelope
 * (`{ topic, event, data, seq?, epoch? }`) of every event another worker has
 * published on the topic, after this worker's sockets got it, and returns a
 * function that ends it. For libraries that keep state on the server: the relay
 * otherwise reaches sockets only. An event published on this worker, or
 * delivered by a bus, does not come through here. Callbacks are synchronous and
 * share one envelope. The dev server has no relay and no such method.
 */
export const WS_RELAY_WATCH = Symbol.for('adapter-uws.platform.relay-watch');

export function createRelayWatch() {
	/** @type {Map<string, Set<{ receive: (message: any) => void }>>} */
	const watched = new Map();
	return {
		/** Whether any topic is watched: a relayed batch asks once, not for each event. */
		get active() { return watched.size > 0; },
		/** @param {string} topic @param {(message: any) => void} receive */
		watch(topic, receive) {
			const watcher = { receive };
			let watchers = watched.get(topic);
			if (watchers === undefined) {
				detachName(topic);
				watched.set(topic, watchers = new Set());
			}
			watchers.add(watcher);
			return () => {
				if (watchers.delete(watcher) && watchers.size === 0) watched.delete(topic);
			};
		},
		/**
		 * @param {string} topic
		 * @param {string} json - the envelope, or the data when `event` is given
		 * @param {string} [event]
		 */
		received(topic, json, event) {
			const watchers = watched.get(topic);
			if (watchers === undefined) return;
			const message = JSON.parse(json);
			// A callback can end watches, and start its own again: that one is for
			// the next event.
			for (const watcher of [...watchers]) {
				if (!watchers.has(watcher)) continue;
				try { watcher.receive(event === undefined ? message : { topic, event, data: message }); }
				catch (error) {
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.relay',
						event: 'relay.watch.failed',
						severity: 'error',
						dataClass: 'application',
						message: 'Server code that watches relayed events threw. The event reached the sockets of this worker.',
						attributes: { errorId: ADAPTER_ERROR_IDS.RELAY_WATCH_FAILED, error: diagnosticError(error) }
					});
				}
			}
		}
	};
}
