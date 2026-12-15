import { connect } from 'node:net';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

// A connected TCP socket can still be waiting in the listen backlog. A full HTTP
// response confirms the app accepted it and left it open for another request.
async function keepAlive(server, sockets) {
	const socket = connect(server.port, '127.0.0.1');
	sockets.push(socket);
	socket.on('error', () => {}); // On Windows a forceful close can reset the peer.
	await once(socket, 'connect');
	const response = once(socket, 'data');
	socket.write('GET /test.txt HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
	const [data] = await response;
	expect(data.toString('latin1')).toMatch(/^HTTP\/1\.1 200/);
	expect(data.toString('latin1')).not.toMatch(/\r\nconnection:\s*close\b/i);
	expect(socket.destroyed).toBe(false);
	return socket;
}

(hasUWS ? it : it.skip)('stop closes accepted connections on a second boot of the same handler', async () => {
	const sockets = [];
	let current;
	try {
		const first = await startRealRuntime();
		current = first;
		first.handler.trackAppSockets();
		const a = await keepAlive(first, sockets);
		expect(first.handler.liveAppSockets()).toBeGreaterThan(0);
		await Promise.all([first.stop(), first.stop()]);
		await expect.poll(() => a.destroyed).toBe(true);
		const second = await startRealRuntime();
		current = second;
		expect(second.handler).toBe(first.handler);
		expect(second.handler.lifecycleState()).toBe('ready');
		const b = await keepAlive(second, sockets);
		expect(second.handler.liveAppSockets()).toBeGreaterThan(0);
		await first.stop();
		const c = await keepAlive(second, sockets);
		await second.stop();
		await expect.poll(() => b.destroyed && c.destroyed).toBe(true);
		await expect.poll(() => second.handler.liveAppSockets()).toBe(0);
	} finally {
		for (const socket of sockets) socket.destroy();
		await current?.stop();
	}
}, 120000);
