import { connect } from './client.js';
import { clientStreamFactory, singleton, singletonClosed } from './client-connection.js';
import { openReliableStream, reliableStreamUrl } from './client-webtransport-socket.js';

const reliableConnections = new WeakSet();

/**
 * Open the bundled client's reliable stream against a WebTransport endpoint.
 * Call before creating any stores so they all follow this singleton.
 * @param {import('./client-webtransport.js').WebTransportConnectOptions} options
 * @returns {import('./client.js').WSConnection}
 */
export function connectWebTransport(options) {
	if (options === null || typeof options !== 'object') throw new TypeError('WebTransport connect options must be an object');
	if (typeof globalThis.WebTransport !== 'function' || typeof globalThis.WebTransportError !== 'function') {
		throw new TypeError('WebTransport is unavailable in this environment');
	}
	if (options.url !== undefined) {
		if (typeof options.url !== 'string') throw new TypeError('WebTransport url must be a string');
		reliableStreamUrl(options.url);
	} else if (options.resolveUrl === undefined) {
		throw new TypeError('WebTransport requires url or resolveUrl');
	}
	if (singleton && !singletonClosed && !reliableConnections.has(singleton)) {
		throw new TypeError('Close the existing WebSocket connection before choosing WebTransport');
	}
	const connectionOptions = { ...options, [clientStreamFactory]: openReliableStream };
	const connection = connect(connectionOptions);
	reliableConnections.add(connection);
	return connection;
}
