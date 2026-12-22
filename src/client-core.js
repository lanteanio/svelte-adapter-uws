import { connectionDiagnostics, singleton, singletonCreatedBy, singletonClosed, ensureConnection } from './client-connection.js';
import { createAuthPreflight, createUrlResolver, validateConnectOptions } from './client-connect-options.js';

export { sessionGeneration } from './client-connection.js';

/**
 * Open the shared connection for requests and sends. Applications that only
 * import this entry and connection stores can omit topic subscriptions from
 * their browser bundle.
 * @param {import('./client.js').ConnectOptions} [options]
 */
export function connectCore(options = {}) {
	const retryInternalError = validateConnectOptions(options);
	if (singleton && !singletonClosed && singletonCreatedBy === 'implicit' && Object.keys(options).length) {
		console.warn(
			'[ws] connect() was called with options, but the connection already exists ' +
			'(created automatically by on(), status, or ready()). ' +
			'Your options are ignored. Call connect() before using other client functions.\n' +
			'  See: https://svti.me/client-connect'
		);
	}
	const createsConnection = !singleton || singletonClosed;
	const resolver = createsConnection && options.resolveUrl ? createUrlResolver(options.resolveUrl) : null;
	const preflight = createsConnection ? createAuthPreflight(options) : null;
	return ensureConnection(options, true, resolver, preflight, retryInternalError, connectionDiagnostics);
}
