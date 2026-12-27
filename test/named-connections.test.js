// The list of connections that a certificate renewal closes, on a real
// uWebSockets.js app. It must hold every open HTTP connection and none that is
// gone: closing one of those writes to freed memory. No TLS here, the list does
// not depend on it; test/tls-watch.test.js drives the renewal itself.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect } from 'node:net';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createNamedConnections, guardRoute } from '../src/runtime/utils/named-connections.js';

let uWS = null;
try { uWS = createRequire(import.meta.url)('uWebSockets.js'); } catch { /* optional */ }

const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(uWS === null)('the connections a renewal closes', () => {
	let app, port, named, live, aborted;
	const clients = new Set();

	beforeEach(async () => {
		named = createNamedConnections();
		live = 0;
		aborted = 0;
		app = uWS.App();
		app.filter((res, count) => {
			live += count;
			if (count < 0) named.closed();
			else named.opened(res);
		});
		const route = (path, handler) => app.any(path, guardRoute(handler, (res) => named.named(res)));
		const delayed = (answer) => (res) => {
			let gone = false;
			res.onAborted(() => { gone = true; aborted++; });
			setTimeout(() => { if (!gone) answer(res); }, 20);
		};
		route('/now', (res) => { res.end('ok'); });
		route('/close', (res) => { res.end('ok', true); });
		route('/later', delayed((res) => res.cork(() => res.end('ok'))));
		route('/later-close', delayed((res) => res.end('ok', true)));
		route('/empty', delayed((res) => res.cork(() => res.endWithoutBody(0))));
		route('/pieces', delayed((res) => { res.cork(() => res.write('o')); res.end('k'); }));
		route('/never', delayed(() => {}));
		app.get('/yields', guardRoute((res, req) => { req.setYield(true); }, (res) => named.named(res)));
		route('/yields', (res) => { res.end('ok'); });
		const large = Buffer.alloc(4 << 20, 120);
		route('/large', (res) => {
			res.onAborted(() => { aborted++; });
			if (!res.tryEnd(large, large.length)[1]) res.onWritable((at) => res.tryEnd(large.subarray(at), large.length)[0]);
		});
		app.get('/own', guardRoute((res) => { res.end('ok'); }, (res) => { named.request(res); return true; }));
		let context;
		app.ws('/ws', guardRoute({
			upgrade(res, req, socketContext) {
				context = socketContext;
				const key = req.getHeader('sec-websocket-key');
				if (req.getQuery() !== 'later') return void res.upgrade({}, key, '', '', context);
				let gone = false;
				res.onAborted(() => { gone = true; });
				setTimeout(() => { if (!gone) res.cork(() => res.upgrade({}, key, '', '', context)); }, 20);
			},
			message(ws, data) { ws.send(data); }
		}, (res) => named.named(res)));
		port = await new Promise((resolve) => app.listen('127.0.0.1', 0, (socket) => resolve(uWS.us_socket_local_port(socket))));
	});

	afterEach(() => {
		for (const client of clients) client.destroy();
		clients.clear();
		app.close();
	});

	async function open() {
		const socket = connect(port, '127.0.0.1');
		clients.add(socket);
		socket.on('error', () => {});
		await once(socket, 'connect');
		return socket;
	}
	const send = (socket, path, headers = '') => socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n${headers}\r\n`);
	const ask = async (socket, path, headers) => {
		send(socket, path, headers);
		return String((await once(socket, 'data'))[0]);
	};
	const handshake = `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${KEY}\r\nSec-WebSocket-Version: 13\r\n`;
	const settled = (size, answering = 0) => expect.poll(() => [named.size, named.answering]).toEqual([size, answering]);

	it.each(['/now', '/later', '/empty', '/pieces', '/yields'])('holds a connection before, during and after %s', async (path) => {
		const socket = await open();
		await settled(1);
		for (let i = 0; i < 3; i++) {
			await ask(socket, path);
			await settled(1);
		}
		const closed = once(socket, 'close');
		named.closeAll();
		await closed;
		await settled(0);
		expect(live).toBe(0);
	});

	it.each(['/now', '/later', '/empty', '/pieces', '/close', '/later-close', '/never', '/large'])('drops a connection that the client ends after %s', async (path) => {
		const kept = await open();
		const socket = await open();
		await settled(2);
		const arrived = path === '/never' ? later(50) : once(socket, 'data');
		send(socket, path);
		await arrived;
		socket.destroy();
		await settled(1);
		expect(live).toBe(1);
		expect(await ask(kept, '/now')).toContain('200 OK');
	});

	it.each(['/close', '/later-close'])('drops a connection that %s ends', async (path) => {
		const socket = await open();
		const closed = once(socket, 'close');
		await ask(socket, path);
		await closed;
		await settled(0);
		expect(live).toBe(0);
	});

	it('drops one whose client asked for the close', async () => {
		const socket = await open();
		const closed = once(socket, 'close');
		await ask(socket, '/later', 'Connection: close\r\n');
		await closed;
		await settled(0);
	});

	it('counts a request until its answer ended, and tells its route when it is cut', async () => {
		const socket = await open();
		send(socket, '/never');
		await settled(1, 1);
		const closed = once(socket, 'close');
		named.closeAll();
		await closed;
		await settled(0);
		expect(aborted).toBe(1);
	});

	it.each(['/ws', '/ws?later'])('lets go of a connection that becomes a WebSocket on %s', async (path) => {
		const socket = await open();
		expect(await ask(socket, path, handshake)).toContain('101 Switching Protocols');
		await settled(0);
		named.closeAll();
		// A masked text frame with "hi".
		socket.write(Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0x68, 0x69]));
		expect([...(await once(socket, 'data'))[0]]).toEqual([0x81, 2, 0x68, 0x69]);
	});

	it('leaves a connection alone whose requests come through the router of the app', async () => {
		const socket = await open();
		await settled(1);
		await ask(socket, '/own');
		await settled(0);
		named.closeAll();
		expect(await ask(socket, '/own')).toContain('200 OK');
	});

	it('closes an unknown connection that asks through the router of a name', async () => {
		const socket = await open();
		await ask(socket, '/own');
		await settled(0);
		const closed = once(socket, 'close');
		send(socket, '/now');
		await closed;
		expect(live).toBe(0);
	});

	it('holds exactly the open connections while clients come, ask and leave', async () => {
		const paths = ['/now', '/later', '/empty', '/pieces', '/close', '/later-close', '/never', '/large', '/yields'];
		let seed = 7;
		const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
		let rounds = 0;
		const until = Date.now() + 2000;
		await Promise.all(Array.from({ length: 40 }, async () => {
			while (Date.now() < until) {
				const socket = await open();
				for (let i = random(4); i > 0 && !socket.destroyed; i--) {
					socket.resume();
					send(socket, paths[random(paths.length)]);
					await later(random(40));
				}
				socket.destroy();
				clients.delete(socket);
				// Now and then a renewal in between.
				if (random(50) === 0) named.closeAll();
				rounds++;
			}
		}));
		expect(rounds).toBeGreaterThan(100);
		await settled(0);
		expect(live).toBe(0);
	}, 15000);
});
