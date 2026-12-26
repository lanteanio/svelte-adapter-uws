import {
	singleton, singletonCreatedBy, singletonClosed, ensureTransportConnection, withCore
} from './client-connection.js';
import { createAuthPreflight, createUrlResolver, validateConnectOptions } from './client-connect-options.js';

/**
 * Connect the shared singleton through an alternate socket policy. Send
 * acceptance is observed on the alternate socket, leaving native WebSocket
 * send semantics untouched in the ordinary connector.
 * @param {import('./client.js').ConnectOptions} options
 * @param {(url: string) => any} openSocket
 * @param {() => string[]} helloCaps
 * @param {(connection: any, getSocket: () => any) => void} prepare
 */
export function connectStreamCore(options, openSocket, helloCaps, prepare) {
	const retryInternalError = validateConnectOptions(options);
	if (singleton && !singletonClosed && singletonCreatedBy === 'implicit' && Object.keys(options).length) {
		console.warn(
			'[ws] connect() was called with options, but the connection already exists ' +
			'(created automatically by on(), status, or ready()). ' +
			'Your options are ignored. Call connect() before using other client functions.\n' +
			'  See: https://svti.me/client-connect'
		);
	}
	let socket = null;
	const openTrackedSocket = (url) => {
		const next = openSocket(url);
		const send = next.send;
		next.send = (data) => {
			const accepted = send(data) !== false;
			next.lastSendAccepted = accepted;
			return accepted;
		};
		socket = next;
		return next;
	};
	const createsConnection = !singleton || singletonClosed;
	const resolver = createsConnection && options.resolveUrl ? createUrlResolver(options.resolveUrl) : null;
	const preflight = createsConnection ? createAuthPreflight(options) : null;
	return withCore(ensureTransportConnection(options, resolver, preflight, retryInternalError, openTrackedSocket, helloCaps, (connection) => {
		prepare(connection, () => socket);
	}));
}
