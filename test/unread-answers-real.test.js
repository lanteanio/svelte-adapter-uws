// A client that writes requests and reads no answer, on the built runtime. What
// the socket does not take must not pile up: uWS closes the connection at the
// first request behind an answer that is still open. An answer with a body stays
// open until the socket has taken all of it, whatever its size.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

/** Write `count` requests and read nothing. Resolves to whether the server closed within `timeout` ms. */
function unread(port, target, count, timeout) {
	const request = `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`;
	return new Promise((resolve) => {
		const socket = net.connect({ port, host: '127.0.0.1' });
		let probe;
		const done = (closed) => { clearTimeout(timer); clearInterval(probe); socket.destroy(); resolve(closed); };
		// Well below the 10 seconds after which uWS gives up a silent client.
		const timer = setTimeout(() => done(false), timeout);
		socket.on('error', () => done(true));
		socket.on('close', () => done(true));
		socket.on('connect', () => {
			socket.pause();
			let left = count;
			const write = () => {
				while (left > 0 && !socket.destroyed) {
					const n = Math.min(left, 500);
					left -= n;
					if (!socket.write(request.repeat(n))) { socket.once('drain', write); return; }
				}
			};
			write();
			// A socket that is not read reports the close only to a write.
			probe = setInterval(() => { if (left === 0) socket.write(request); }, 100);
		});
	});
}

describeUWS('requests of a client that reads no answer', () => {
	let server;
	let dir;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-unread-'));
		fs.writeFileSync(path.join(dir, 'small.bin'), Buffer.alloc(300, 115));
		fs.writeFileSync(path.join(dir, 'chunk.bin'), Buffer.alloc(39000, 115));
		const { cacheDir } = await import('./fixture/build/handler/static-assets.js');
		cacheDir(dir, '/unread', false);
		// A page's modules load on its first request, which takes the answer out of the read.
		await (await fetch(server.httpUrl + '/')).arrayBuffer();
	}, 400000);
	afterAll(async () => {
		await server?.stop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	});

	it.skipIf(process.platform !== 'linux').each([
		['a file of 300 bytes', '/unread/small.bin', 40000],
		['a file of 39 KB', '/unread/chunk.bin', 4000],
		['a page', '/', 10000]
	])('close the connection behind an unsent answer: %s', async (_name, target, count) => {
		expect(await unread(server.port, target, count, 6000), 'closed by the server').toBe(true);
		const after = await fetch(server.httpUrl + target);
		expect(after.status).toBe(200);
		await after.arrayBuffer();
	}, 20000);
});
