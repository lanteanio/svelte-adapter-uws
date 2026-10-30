// A large single-chunk SSR body (an endpoint serving a buffer it holds in
// memory) on the built runtime, to clients that stop reading. The unsent part
// stays in the application's buffer rather than in one native copy per
// connection, the paused client still gets every byte once it reads again, and
// a client that leaves mid-body releases its request.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

const describeUWS = hasUWS ? describe : describe.skip;
const SIZE = 32 * 1024 * 1024;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The fixture route's buffer, rebuilt here as the independent expectation.
const expected = new Uint8Array(SIZE);
for (let i = 0; i < SIZE; i += 997) expected[i] = (i / 997) & 255;
const expectedHash = createHash('sha256').update(expected).digest('hex');

async function freePort() {
	const socket = net.createServer();
	await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
	const port = socket.address().port;
	await new Promise((resolve) => socket.close(resolve));
	return port;
}

const lanes = {
	credentialed: { method: 'GET', target: '/big-buffer', headers: 'Cookie: session=test\r\n' },
	post: { method: 'POST', target: '/big-buffer', headers: 'Content-Length: 0\r\n' },
	anonymous: { method: 'GET', target: '/big-buffer?declare=1', headers: '' }
};

/** Request on a socket that stops reading after the head; resolves once the head arrived. */
function hold(port, lane) {
	return new Promise((resolve, reject) => {
		const socket = net.connect({ host: '127.0.0.1', port, highWaterMark: 1024 }, () => {
			socket.write(`${lane.method} ${lane.target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${lane.headers}\r\n`);
		});
		const hash = createHash('sha256');
		let length = 0;
		let head = Buffer.alloc(0);
		let metadata;
		let finish;
		const done = new Promise((a) => { finish = a; });
		socket.setTimeout(20000, () => socket.destroy(new Error('held response timed out')));
		socket.on('error', reject);
		socket.on('data', (chunk) => {
			if (!metadata) {
				head = Buffer.concat([head, chunk]);
				const end = head.indexOf('\r\n\r\n');
				if (end < 0) return;
				const lines = head.subarray(0, end).toString('latin1').split('\r\n');
				const headers = {};
				for (const line of lines.slice(1)) {
					const colon = line.indexOf(':');
					headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
				}
				metadata = { status: Number(lines[0].split(' ')[1]), headers };
				chunk = head.subarray(end + 4);
				socket.pause();
				resolve({ socket, ...metadata, resume: () => { socket.resume(); return done; } });
			}
			length += chunk.length;
			hash.update(chunk);
		});
		socket.on('end', () => finish({ length, hash: hash.digest('hex') }));
	});
}

describeUWS('large single-chunk SSR bodies under backpressure', () => {
	let dir;
	let child;
	let port;
	let childErrors = '';
	let serial = 0;
	const pending = new Map();
	const sockets = new Set();
	beforeAll(async () => {
		expect(buildFixtureOnce()).toBe(true);
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-large-ssr-'));
		port = await freePort();
		child = fork(fileURLToPath(new URL('./helpers/static-backpressure-child.js', import.meta.url)), [dir, String(port)], {
			execArgv: ['--expose-gc'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
			env: { ...process.env, ORIGIN: 'http://127.0.0.1:' + port }
		});
		child.stderr.on('data', (chunk) => { childErrors += chunk; });
		child.on('message', (message) => pending.get(message.id)?.(message));
		await new Promise((resolve, reject) => {
			child.once('message', resolve);
			child.once('exit', (code) => reject(new Error('server exited ' + code + ': ' + childErrors)));
		});
	}, 400000);
	afterAll(async () => {
		for (const socket of sockets) socket.destroy();
		if (child && child.exitCode === null) {
			const stopped = new Promise((resolve) => child.once('exit', resolve));
			child.send({ op: 'stop' });
			await stopped;
		}
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	});
	async function ask(op) {
		const id = ++serial;
		const result = await new Promise((resolve) => { pending.set(id, resolve); child.send({ id, op }); });
		pending.delete(id);
		return result;
	}

	it.each(Object.keys(lanes))('delivers every byte to a %s reader that pauses and resumes', async (name) => {
		const peer = await hold(port, lanes[name]);
		sockets.add(peer.socket);
		expect(peer.status).toBe(200);
		expect(peer.headers['content-length']).toBe(String(SIZE));
		expect(peer.headers['transfer-encoding']).toBeUndefined();
		await delay(100);
		const received = await peer.resume();
		sockets.delete(peer.socket);
		expect(received.length).toBe(SIZE);
		expect(received.hash).toBe(expectedHash);
	}, 30000);

	// Windows loopback takes the whole body into the socket, so nothing stays
	// unsent there and the request is already done; the same holds below for
	// the resident-set effect of native send buffers.
	it.skipIf(process.platform !== 'linux')('releases the request of a paused reader that goes away mid-body', async () => {
		const peer = await hold(port, lanes.credentialed);
		sockets.add(peer.socket);
		await delay(100);
		expect((await ask('inflight')).inFlight, 'the request is in flight while its body is unsent').toBe(1);
		peer.socket.destroy();
		sockets.delete(peer.socket);
		for (let i = 0; i < 100 && (await ask('inflight')).inFlight !== 0; i++) await delay(20);
		expect(await ask('inflight')).toMatchObject({ inFlight: 0, signals: 0 });
	}, 30000);

	it.skipIf(process.platform !== 'linux')('keeps resident memory bounded while eight clients stop reading', async () => {
		const warm = await hold(port, lanes.credentialed);
		await warm.resume();
		const before = (await ask('memory')).rss;
		const held = [];
		for (let i = 0; i < 8; i++) {
			const peer = await hold(port, lanes.credentialed);
			sockets.add(peer.socket);
			held.push(peer);
		}
		await delay(150);
		const delta = (await ask('memory')).rss - before;
		expect(delta, 'eight paused readers must not each pin a native copy of a 32 MiB body').toBeLessThan(SIZE * 3);
		for (const peer of held) { peer.socket.destroy(); sockets.delete(peer.socket); }
	}, 30000);
});

describeUWS('a large single-chunk SSR body whose buffer is detached while it goes out', () => {
	let server;
	/** @type {any[]} */
	const events = [];
	let dispose;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		dispose = setOperationalEventSink((record) => { events.push(record); });
	}, 400000);
	afterAll(async () => { dispose?.(); await server?.stop(); });

	// Only where the socket leaves part of the body unsent: Windows loopback
	// takes all of it at once.
	it.skipIf(process.platform !== 'linux')('closes the connection and reports the failure', async () => {
		const before = events.length;
		const peer = await hold(server.port, { method: 'GET', target: '/big-buffer?detach=1', headers: 'Cookie: session=test\r\n' });
		expect(peer.status).toBe(200);
		await delay(300);
		const received = await peer.resume();
		expect(received.length, 'the body is cut short, not padded or completed').toBeLessThan(SIZE);
		await expect.poll(() => events.slice(before).filter((r) => r.event === 'runtime.ssr.failed').length).toBe(1);
		const failure = events.slice(before).find((r) => r.event === 'runtime.ssr.failed');
		expect(failure.attributes.error.message).toMatch(/detached/);
	}, 30000);
});
