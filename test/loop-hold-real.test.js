// A client that sends faster than its frames are handled, against the built
// server in a process of its own. Linux only, as the size of one read is.

import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createLoopHold } from '../src/runtime/utils/loop-hold.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

/** Masked with zeros, which leaves the payload as it is. */
function frames(opcode, text, count) {
	const body = Buffer.from(text);
	const frame = Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | body.length, 0, 0, 0, 0]), body]);
	return Buffer.alloc(frame.length * count, frame);
}

describe.runIf(hasUWS && process.platform === 'linux')('a client that sends without a pause', () => {
	let child, port;
	beforeAll(async () => {
		expect(buildFixtureOnce()).toBe(true);
		port = await freePort();
		const here = (file) => fileURLToPath(new URL(file, import.meta.url));
		child = fork(here('./helpers/static-backpressure-child.js'), [path.join(here('./fixture'), 'static'), String(port)], {
			stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ORIGIN: `http://127.0.0.1:${port}` }
		});
		await new Promise((resolve, reject) => {
			child.once('message', resolve);
			child.once('exit', (code) => reject(new Error('server exited ' + code)));
		});
	}, 400000);
	afterAll(() => { child?.kill('SIGKILL'); });

	const connect = () => new Promise((resolve, reject) => {
		const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		socket.once('open', () => resolve(socket));
		socket.once('error', reject);
	});

	it.each([
		['control frames', frames(1, '{"type":"unsubscribe","topic":"a"}', 8000)],
		['pings', frames(9, '', 40000)],
		['application messages', frames(1, '{"rpc":"board/known","args":[1200]}', 8000)]
	])('is closed, and everybody else gets a turn: %s', async (_name, chunk) => {
		const socket = await connect();
		const raw = socket._socket;
		const closed = new Promise((resolve) => socket.once('close', resolve));
		socket.on('error', () => {});
		const send = () => { if (!raw.destroyed) raw.write(chunk) ? setImmediate(send) : raw.once('drain', send); };
		send();
		const answer = fetch(`http://127.0.0.1:${port}/healthz`).then((response) => response.status);
		expect(await closed).toBe(4429);
		expect(await answer).toBe(200);
	}, 15000);

	it('keeps a client that sends a lot at once', async () => {
		const socket = await connect();
		socket._socket.write(frames(1, '{"type":"unsubscribe","topic":"a"}', 50000));
		const answered = new Promise((resolve) => socket.on('message', (data) => { if (String(data).includes('"ref":7')) resolve(true); }));
		socket.send('{"type":"subscribe","topic":"b","ref":7}');
		expect(await answered).toBe(true);
		expect(socket.readyState).toBe(WebSocket.OPEN);
		socket.terminate();
	}, 15000);
});

describe.runIf(hasUWS)('a burst that ends', () => {
	it('is handled whole although its work takes a while', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let handled = 0;
		const server = await createTestServer({
			handler: {
				message(ws, { data }) {
					if (data.byteLength < 100) return void ws.send('handled ' + handled);
					handled++;
					for (const until = performance.now() + 30; performance.now() < until;);
				}
			}
		});
		try {
			const socket = new WebSocket(server.wsUrl, { perMessageDeflate: false });
			await new Promise((resolve) => socket.once('open', resolve));
			const answer = new Promise((resolve) => {
				socket.on('message', (data) => { if (String(data).startsWith('handled')) resolve(String(data)); });
				socket.once('close', (code) => resolve('closed ' + code));
			});
			for (let i = 0; i < 20; i++) socket.send(JSON.stringify({ text: 'x'.repeat(100000) }));
			socket.send('done');
			expect(await answer).toBe('handled 20');
			socket.terminate();
		} finally { await server.close(); }
	}, 15000);
});

describe('the hold of the event loop', () => {
	const MB = 1024 * 1024;
	let time, turn, hold;
	const setup = () => {
		time = 0;
		turn = () => {};
		hold = createLoopHold(() => time, (callback) => { turn = callback; });
	};
	/** Handle `megabytes` of `ws` in `ms`. */
	const handle = (ws, megabytes, ms) => {
		let closed = false;
		for (let i = 0; i < megabytes * 16; i++) {
			time += ms / (megabytes * 16);
			closed = hold.holds(ws, MB / 16) || closed;
		}
		return closed;
	};

	it('counts from the last turn', () => {
		setup();
		const client = {};
		expect(handle(client, 9, 200)).toBe(false);
		turn();
		expect(handle(client, 9, 200)).toBe(false);
		expect(handle(client, 1, 100)).toBe(true);
	});

	it('counts what all connections took of a turn, and closes only those with a large part', () => {
		setup();
		expect(handle({}, 7, 600)).toBe(false);
		expect(handle({}, 1, 100)).toBe(false);
		expect(handle({}, 2, 100)).toBe(true);
	});

	it('leaves slow work on little data alone', () => {
		setup();
		expect(handle({}, 8, 60000)).toBe(false);
	});
});
