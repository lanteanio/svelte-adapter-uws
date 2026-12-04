import { connect } from './client.js';
import { clientStreamFactory } from './client-connection.js';
import { openReliableStream, reliableStreamUrl } from './client-webtransport-socket.js';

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
	const connectionOptions = { ...options, [clientStreamFactory]: openReliableStream };
	return connect(connectionOptions);
}
