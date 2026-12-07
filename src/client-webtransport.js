import { singleton, singletonClosed, wireCodecs } from './client-connection.js';
import { connectStreamCore } from './client-stream-core.js';
import { withTopics } from './client-topics.js';
import { openReliableStream, reliableStreamUrl } from './client-webtransport-socket.js';

const reliableConnections = new WeakSet();

function reliableHelloCaps() {
	const caps = ['batch', 'lease', 'wire.ingress:1', 'game.fanout:1', 'relay.resync:1', 'seq.epoch:1'];
	for (const codec of wireCodecs.values()) {
		const tokens = codec.capabilities || [codec.capability];
		for (let i = 0; i < tokens.length; i++) caps.push(tokens[i]);
	}
	return caps;
}

/**
 * Validate HTTPS in this entry, carry it as WSS through the shared WebSocket
 * resolver, and restore HTTPS in openResolvedStream before opening WebTransport.
 * @param {import('./client.js').ResolveUrlProvider} resolveUrl
 */
function reliableUrlProvider(resolveUrl) {
	return (context) => Promise.resolve(resolveUrl(context)).then((result) => {
		let target;
		try {
			if (typeof result === 'string') target = result;
			else if (result?.status === 'ok') target = result.url;
			else return result;
		} catch {
			return {};
		}
		if (typeof target !== 'string') return null;
		try {
			target = reliableStreamUrl(target);
		} catch {
			return null;
		}
		return 'wss:' + target.slice(6);
	});
}

/** @param {any} connection @param {() => any} getSocket */
function prepareReliableConnection(connection, getSocket) {
	reliableConnections.add(connection);
	connection._url = () => null;
	const send = connection.send;
	connection.send = (data) => send(data) && getSocket()?.lastSendAccepted === true;
	const sendSerialized = connection.sendSerialized;
	connection.sendSerialized = (text) => sendSerialized(text) && getSocket()?.lastSendAccepted === true;
}

/** @param {string} url */
function openResolvedStream(url) {
	return openReliableStream(url.startsWith('wss:') ? 'https:' + url.slice(4) : url);
}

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
	const resolveUrl = options.resolveUrl;
	if (resolveUrl !== undefined && typeof resolveUrl !== 'function') throw new TypeError('resolveUrl must be a function');
	const connectionOptions = resolveUrl
		? { ...options, resolveUrl: reliableUrlProvider(resolveUrl) }
		: options;
	const connection = connectStreamCore(connectionOptions, openResolvedStream, reliableHelloCaps, prepareReliableConnection);
	return withTopics(connection);
}
