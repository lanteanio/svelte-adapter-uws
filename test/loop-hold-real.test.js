// A client that sends faster than its frames are handled, against the built
// server in a process of its own. Linux only, as the size of one read is.

import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createLoopHold, LOOP_HOLD_CLOSE_REASON } from '../src/runtime/utils/loop-hold.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

/** Masked with zeros, which leaves the payload as it is. */
function frames(opcode, text, count) {
	const body = Buffer.from(text);
	const frame = Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | body.length, 0, 0, 0, 0]), body]);
	return Buffer.alloc(frame.length * count, frame);
}

/** 4429 and the reason, as the server sends it. */
const closeFrame = Buffer.concat([Buffer.from([0x88, 2 + LOOP_HOLD_CLOSE_REASON.length, 4429 >> 8, 4429 & 255]), Buffer.from(LOOP_HOLD_CLOSE_REASON)]);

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
	])('is closed as soon as it holds everybody else up: %s', async (_name, chunk) => {
		const socket = await connect();
		const raw = socket._socket;
		socket.on('error', () => {});
		// Look for the close frame only: a client that parses every pong sends too slowly.
		raw.removeAllListeners('data');
		const closed = new Promise((resolve) => {
			let tail = Buffer.alloc(0);
			raw.on('data', (data) => {
				tail = Buffer.concat([tail.subarray(-32), data]);
				if (tail.includes(closeFrame)) resolve('closed');
			});
			raw.once('close', () => resolve('gone without a close frame'));
		});
		// Always some megabytes ahead, so that the server seldom gets to the end.
		// A failed write ends it: the socket is destroyed only after its callbacks.
		const block = Buffer.alloc(Math.floor(4e6 / chunk.length) * chunk.length, chunk);
		let queued = 0;
		const send = () => { for (; queued < 3 && !raw.destroyed; queued++) raw.write(block, (error) => { queued--; if (!error) send(); }); };
		send();
		let outcome;
		const over = Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5000, 'open'))]).then((value) => { outcome = value; });
		let longest = 0;
		while (!outcome) {
			const start = performance.now();
			expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
			longest = Math.max(longest, performance.now() - start);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await over;
		raw.destroy();
		// Where the kernel hands over less than a full read, everybody has a turn
		// and the connection may stay.
		if (outcome !== 'closed') expect({ outcome, held: longest > 1000 }).toEqual({ outcome: 'open', held: false });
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
					for (const until = performance.now() + 10; performance.now() < until;);
				}
			}
		});
		// The sender has a thread of its own, so it goes on while the work runs.
		const sender = new Worker(`
			const { parentPort, workerData } = require('node:worker_threads');
			const { WebSocket } = require('ws');
			const socket = new WebSocket(workerData, { perMessageDeflate: false });
			socket.on('message', (data) => { if (String(data).startsWith('handled')) parentPort.postMessage(String(data)); });
			socket.on('close', (code) => parentPort.postMessage('closed ' + code));
			socket.on('error', () => {});
			socket.on('open', () => {
				for (let i = 0; i < 70; i++) socket.send('x'.repeat(100000));
				socket.send('done');
			});
		`, { eval: true, workerData: server.wsUrl });
		try {
			expect(await new Promise((resolve, reject) => sender.once('message', resolve).once('error', reject))).toBe('handled 70');
		} finally {
			await sender.terminate();
			await server.close();
		}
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
