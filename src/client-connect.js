// connect() is in a module of its own, so pages that only use topic stores do
// not share the code for its options.
import { withTopics } from './client-topics.js';
import { connectCore } from './client-connect-options.js';

/**
 * Connect to the WebSocket server.
 *
 * Returns a singleton - calling `connect()` multiple times returns the same
 * connection. Safe to call from any component or module.
 *
 * Most users don't need this - use `on()` and `status` directly instead.
 *
 * @param {import('./client.js').ConnectOptions} [options]
 * @returns {import('./client.js').WSConnection}
 */
export function connect(options = undefined) {
	// connectCore owns the default object; the undefined default preserves connect.length.
	return withTopics(connectCore(options));
}
