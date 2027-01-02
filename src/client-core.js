import { ensureConnection, setReservedDispatch, withCore, withRevoked, withSend } from './client-connection.js';
import { containSubscriber } from './client-store.js';

export { sessionGeneration } from './client-connection.js';
// These live with the code they need, so a bundle that only uses the functions
// below loads neither the authentication and URL code nor the topics, also when
// it is split.
export { connectCore } from './client-connect-options.js';
export { withManagedTopics } from './client-managed-topics.js';

/**
 * The shared connection with default options, opened when there is none yet.
 * After close() it stays closed until connect() or connectCore().
 * @returns {import('./client.js').WSCoreConnection}
 */
export function getCoreConnection() {
	return withCore(ensureConnection());
}

/**
 * `getCoreConnection()` for a framework that knows what its page uses: a
 * connection that reports its state and sends. A bundle that calls nothing
 * else here leaves out the server's requests, its facts and its notices. Call
 * `getCoreConnection()` as well where a page needs them: it is the same object.
 */
export function getSendConnection() {
	return withSend(withRevoked(ensureConnection()));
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
	setReservedDispatch(dispatchReserved, reservedListeners);
	const listener = containSubscriber(handler);
	const listeners = reservedListeners.get(topic) ?? new Set();
	reservedListeners.set(topic, listeners.add(listener));
	return () => {
		if (listeners.delete(listener) && listeners.size === 0) reservedListeners.delete(topic);
	};
}
