import net from 'node:net';
import { loadNative } from '../../src/internal/native-require.js';

// Send the same field to a bare listener. If the parser takes the request
// away from the adapter, it also decides the body and closes the socket.
/**
 * @param {string} host
 * @returns {Promise<string | null>} The parser's refusal body, or null if routed.
 */
export async function nativeHostError(host) {
	const uWS = loadNative();
	let routed = false;
	const app = uWS.App().any('/*', res => {
		routed = true;
		res.end('', true);
	});
	const listener = await new Promise(resolve => app.listen('127.0.0.1', 0, resolve));
	if (!listener) throw new Error('Could not bind the native parser probe');
	try {
		const socket = net.connect(uWS.us_socket_local_port(listener), '127.0.0.1');
		socket.setTimeout(3000, () => socket.destroy(new Error('Native parser probe timed out')));
		socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
		let reply = '';
		for await (const chunk of socket) reply += chunk.toString('latin1');
		if (routed) return null;
		const split = reply.indexOf('\r\n\r\n');
		if (split < 0 || !/^HTTP\/1\.1 400\b/.test(reply)) throw new Error('Unexpected native Host refusal: ' + reply);
		return reply.slice(split + 4);
	} finally {
		uWS.us_listen_socket_close(listener);
	}
}
