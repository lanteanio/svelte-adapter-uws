// uWebSockets.js 20.72.0 accepts sockets that a child process inherits on
// Windows. Closing one on the server then does not end the connection while the
// child runs. docs/troubleshooting.md tells apps on Windows what to do about it. When the
// connection closes in the second case as well, the library has changed: turn the
// expectation round and drop the paragraph.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, hasUWS } from './helpers/real-runtime.js';

describe.runIf(process.platform === 'win32' && hasUWS)('sockets a child process inherits on Windows', () => {
	let port;
	let listening;
	let uWS;
	beforeAll(async () => {
		uWS = (await import('uWebSockets.js')).default;
		port = await freePort();
		await new Promise((resolve) => {
			uWS.App()
				.get('/close', (res) => { res.close(); })
				.any('/*', (res) => { res.end('ok'); })
				.listen('127.0.0.1', port, (socket) => { listening = socket; resolve(); });
		});
	});
	afterAll(() => { uWS?.us_listen_socket_close(listening); });

	/** Open a connection, run `between`, then have the server close it. */
	async function closedByServer(between) {
		const socket = connect(port, '127.0.0.1');
		socket.on('error', () => {});
		let closed = false;
		socket.once('close', () => { closed = true; });
		socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
		await once(socket, 'data');
		const child = await between?.();
		socket.write('GET /close HTTP/1.1\r\nHost: x\r\n\r\n');
		return { socket, child, closed: () => closed };
	}

	it('close at once while no child runs', async () => {
		const { closed } = await closedByServer();
		await expect.poll(closed).toBe(true);
	});

	it('stay open for the client until the child ends', async () => {
		const { child, closed } = await closedByServer(async () => {
			const started = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
			await once(started.stdout, 'data');
			return started;
		});
		try {
			// A connection opened after the child was started is not affected.
			const later = await closedByServer();
			await expect.poll(later.closed).toBe(true);
			expect(closed()).toBe(false);
		} finally {
			child.kill();
		}
		await expect.poll(closed, { timeout: 5000 }).toBe(true);
	});
});
