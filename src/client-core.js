import { ensureConnection, setReservedDispatch, withCore } from './client-connection.js';
import { containSubscriber } from './client-store.js';

export { sessionGeneration } from './client-connection.js';
// Lives with the options it reads, so a bundle that only uses the functions
// below does not load the authentication and URL code, also when it is split.
export { connectCore } from './client-connect-options.js';

/**
 * The shared connection with default options, opened when there is none yet.
 * After close() it stays closed until connect() or connectCore().
 * @returns {import('./client.js').WSCoreConnection}
 */
export function getCoreConnection() {
	return withCore(ensureConnection());
}

/** @type {Map<string, Set<(event: any) => void>>} */
const reservedListeners = new Map();

/** @param {any} msg */
function dispatchReserved(msg) {
	const listeners = reservedListeners.get(msg.topic);
	if (!listeners) return;
	for (const listener of [...listeners]) if (listeners.has(listener)) listener(msg);
}

/**
 * Listen to the JSON events of a reserved `__` topic, which the server sends
 * without a subscription. Opens no connection and follows whichever is shared.
 * @param {string} topic
 * @param {(event: import('./client.js').WSEvent<any>) => void} handler
 * @returns {() => void}
 */
export function onReservedEvent(topic, handler) {
	if (!String(topic).startsWith('__')) throw new TypeError('onReservedEvent: topic must start with "__". Use on() for other topics.');
	setReservedDispatch(dispatchReserved);
	const listener = containSubscriber(handler);
	const listeners = reservedListeners.get(topic) ?? new Set();
	reservedListeners.set(topic, listeners.add(listener));
	return () => {
		if (listeners.delete(listener) && listeners.size === 0) reservedListeners.delete(topic);
	};
}
