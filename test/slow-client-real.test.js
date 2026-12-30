// Clients that read slowly, or not at all, on the built runtime over HTTP and
// HTTPS. uWebSockets closes a response about 10 seconds after a write that did
// not fit into the socket, so a pause of 14 seconds stands for a slow line.
// Linux only: elsewhere the loopback takes a whole body at once.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { freePort, hasUWS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';

const PAUSE_MS = 14000;
const MB = 1024 * 1024;
const openssl = findOpenssl();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const files = { memory: randomBytes(4 * MB), disk: randomBytes(21 * MB), part: randomBytes(60 * 1024) };
let dir;

async function startServer(client) {
	const port = await freePort();
	const env = { ...process.env, ADDRESS_HEADER: 'x-forwarded-for', ORIGIN: `${client === https ? 'https' : 'http'}://127.0.0.1:${port}` };
	if (client === https) Object.assign(env, { SSL_CERT: path.join(dir, 'loopback.crt'), SSL_KEY: path.join(dir, 'loopback.key') });
	const child = fork(fileURLToPath(new URL('./helpers/static-backpressure-child.js', import.meta.url)), [path.join(dir, 'static'), String(port)], {
		execArgv: ['--expose-gc'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env
	});
	await new Promise((resolve, reject) => {
		child.once('message', resolve);
		child.once('exit', (code) => reject(new Error('server exited ' + code)));
	});
	return {
		child,
		port,
		ask: (op, options) => new Promise((resolve) => { child.once('message', resolve); child.send({ id: 1, op, ...options }); }),
		/** GET a path. `read` gets the response as it starts and may pause it. */
		get: (target, read = () => {}, headers = {}) => new Promise((resolve, reject) => {
			client.get({ host: '127.0.0.1', port, path: target, headers, agent: false, rejectUnauthorized: false }, (res) => {
				const hash = createHash('sha256');
				res.received = 0;
				res.on('data', (chunk) => { res.received += chunk.length; hash.update(chunk); });
				res.on('error', () => {});
				res.on('close', () => resolve({ complete: res.complete, length: res.received, hash: hash.digest('hex') }));
				read(res);
			}).on('error', reject);
		})
	};
}
const pause = (res, ms = PAUSE_MS) => { res.pause(); setTimeout(() => res.resume(), ms); };

describe.runIf(hasUWS && process.platform === 'linux')('slow clients', () => {
	const servers = [];
	beforeAll(async () => {
		expect(buildFixtureOnce()).toBe(true);
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-slow-client-'));
		fs.mkdirSync(path.join(dir, 'static'));
		for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'static', name), bytes);
		if (openssl) loopbackCertificate(openssl, dir);
		for (const client of openssl ? [http, https] : [http]) servers.push(await startServer(client));
	}, 400000);
	afterAll(async () => {
		for (const { child } of servers) {
			if (child.exitCode !== null) continue;
			const stopped = new Promise((resolve) => child.once('exit', resolve));
			child.send({ op: 'stop' });
			await stopped;
		}
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	});

	it.concurrent('get the whole answer after a pause on every lane', async () => {
		const lanes = [
			['/large-static/memory', 4 * MB, {}, sha(files.memory)],
			['/large-static/disk', 21 * MB, {}, sha(files.disk)],
			['/large-static/disk', 19 * MB, { range: `bytes=${MB}-${20 * MB - 1}` }, sha(files.disk.subarray(MB, 20 * MB))],
			['/big-buffer', 32 * MB],
			['/stream-big?mb=16', 16 * MB],
			['/declared-stream?te=1&chunks=256', 16 * MB]
		];
		await Promise.all(servers.flatMap(({ get }) => lanes.map(async ([target, length, headers, hash]) => {
			const answer = await get(target, pause, headers);
			expect({ target, ...answer }).toEqual({ target, complete: true, length, hash: hash ?? expect.any(String) });
		})));
	}, 60000);

	it.concurrent('get large chunks of a stream whole, whoever pauses', async () => {
		const size = 16 * MB;
		const stream = '/declared-stream?te=1&size=' + size;
		await Promise.all(servers.flatMap(({ get }) => [
			// The rest of the last chunk is still on its way when the source ends.
			async () => {
				let paused = false;
				const answer = await get(stream + '&chunks=2', (res) => {
					pause(res);
					res.on('data', () => { if (!paused && res.received > 3 * MB) { paused = true; pause(res); } });
				});
				expect(answer).toMatchObject({ complete: true, length: 2 * size });
			},
			// The source pauses before its last chunk, after one or two large ones.
			...[2, 3].map((chunks) => async () => {
				let before = 0;
				const answer = await get(`${stream}&chunks=${chunks}&wait=${PAUSE_MS}`, (res) => {
					setTimeout(() => { before = res.received; }, PAUSE_MS - 2000);
				});
				expect(before).toBe((chunks - 1) * size);
				expect(answer).toMatchObject({ complete: true, length: chunks * size });
			}),
			// The source pauses right after a chunk that did not fit.
			async () => {
				let before = 0;
				const answer = await get('/declared-stream?te=1&chunks=1000&held=5000', (res) => {
					pause(res, 2000);
					setTimeout(() => { before = res.received; }, 5000);
				});
				expect(before).toBeGreaterThan(MB);
				expect(answer).toMatchObject({ complete: true, length: before });
			},
			// The source writes its next chunk into the same buffer.
			async () => {
				const answer = await get(stream + '&chunks=2&reuse=1', (res) => pause(res, 500));
				expect(answer.hash).toBe(sha(Buffer.concat([Buffer.alloc(size, 0), Buffer.alloc(size, 1)])));
			}
		].map((run) => run())));
	}, 60000);

	// uWebSockets does not say that the socket refused a chunk of less than 16 KB,
	// only the next write fails. Which chunk is the first one differs a little from
	// one connection to the next, so many end their burst around it. With twice as
	// many they fill the TCP memory of a machine with 16 GB: the kernel drops
	// packets then and sends some of them again only 13 seconds later.
	it.concurrent.each([['at once', 2000], ['after a pause', PAUSE_MS]])('get small chunks when the source pauses after the first one that did not fit, read %s', async (_when, pauseMs) => {
		const size = 15000;
		const wait = pauseMs + 12000;
		const stream = '/declared-stream?burst=1&size=' + size;
		await Promise.all(servers.flatMap(({ get }) => ['&te=1', ''].map(async (framing) => {
			const { length } = await get(stream + '&te=1&chunks=100000&held=1', (res) => pause(res, 1000));
			const cut = [];
			await Promise.all(Array.from({ length: 20 }, async (_, i) => {
				const chunks = length / size - 20 + 2 * i;
				let before = 0;
				const answer = await get(`${stream}${framing}&chunks=${chunks + 1}&wait=${wait}`, (res) => {
					pause(res, pauseMs);
					setTimeout(() => { before = res.received; }, wait - 2000);
				});
				if (before !== chunks * size || !answer.complete) cut.push({ chunks, before: before / size, ...answer });
			}));
			expect(cut).toEqual([]);
		})));
	}, 60000);

	it('are closed when they read nothing, and may leave at any time', async () => {
		const targets = ['/large-static/disk', '/big-buffer', '/declared-stream?te=1&chunks=256'];
		await Promise.all(servers.map(async ({ ask, get }) => {
			const responses = async () => (await ask('inflight')).responses;
			const open = [];
			// Read in full, and then its source is silent for longer than all of this takes.
			const silent = get('/declared-stream?te=1&burst=1&size=15000&chunks=4&wait=45000');
			const answers = targets.concat(targets).map((target) => get(target, (res) => { res.pause(); open.push(res); }));
			await expect.poll(() => open.length, { timeout: 20000 }).toBe(targets.length * 2);
			await delay(5000);
			for (const res of open.splice(0, targets.length)) res.destroy();
			await expect.poll(responses, { timeout: 20000 }).toBe(targets.length + 1);
			// The others are still open past the native 10 seconds, which nothing
			// starts again once their minute is over.
			await delay(9000);
			expect(await responses()).toBe(targets.length + 1);
			await ask('time', { ahead: 70000 });
			await expect.poll(responses, { timeout: 20000, interval: 500 }).toBe(1);
			for (const res of open) res.destroy();
			for (const answer of await Promise.all(answers)) expect(answer.complete).toBe(false);
			await ask('time');
			expect((await get('/test.txt')).complete).toBe(true);
			expect(await silent).toMatchObject({ complete: true, length: 60000 });
		}));
	}, 90000);

	// One client that does not read asks until an answer has to wait. The stop
	// comes then, and the client reads after it.
	it.concurrent.each([
		['a file', 'GET /large-static/part'],
		['a page', 'GET /'],
		// The body names the target twice.
		['an answer of the authenticate hook', 'POST /__ws/auth?' + 'x'.repeat(3000)]
	])('get the rest of an answer after a stop has begun: %s', async (_name, target) => {
		const { child, ask, port } = await startServer(http);
		const stopped = new Promise((resolve) => child.once('exit', resolve));
		try {
			const socket = net.connect(port, '127.0.0.1');
			await new Promise((resolve) => socket.once('connect', resolve));
			socket.pause();
			let asked = 0;
			for (; asked < 5000; asked++) {
				socket.write(`${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Requested-With: XMLHttpRequest\r\nX-Auth-Echo: 1\r\nX-Forwarded-For: 10.1.${asked >> 8}.${asked & 255}\r\n\r\n`);
				let seen;
				do seen = await ask('inflight'); while (seen.requests === asked);
				// A page takes a moment to render. One that is still open later waits for the socket.
				for (let i = 0; seen.responses > 0 && i < 50; i++) { await delay(10); seen = await ask('inflight'); }
				if (seen.responses > 0) break;
			}
			expect(asked).toBeLessThan(5000);
			child.send({ op: 'stop', drain: true });
			let text = '';
			socket.setEncoding('latin1').on('data', (chunk) => { text += chunk; }).resume();
			await new Promise((resolve) => socket.once('close', resolve));
			const answers = text.split(/(?=HTTP\/1\.1 \d{3})/);
			expect(answers).toHaveLength(asked + 1);
			for (const answer of answers) {
				const [head, body] = answer.split(/\r\n\r\n(.*)/s);
				expect(body.length).toBe(Number(/content-length: (\d+)/i.exec(head)[1]));
			}
		} finally { child.kill('SIGKILL'); await stopped; }
	}, 60000);

	// Over TLS the write offset stands still until a whole chunk is out. The first
	// chunk takes 10 seconds, the limit is shorter. A reader that stands still for a
	// few seconds, as on a machine with too much to do, stays within it.
	it('are not given up in the middle of a large chunk they read', async () => {
		const { ask, get } = /** @type {any} */ (servers.at(-1));
		const limit = 8000;
		await ask('time', { limit });
		const started = performance.now();
		let first = 0;
		const answer = await get(`/declared-stream?chunks=2&size=${32 * MB}`, (res) => res.on('data', () => {
			if (res.received < 32 * MB) pause(res, 5);
			else first ||= performance.now() - started;
		}));
		await ask('time');
		expect(answer).toMatchObject({ complete: true, length: 64 * MB });
		expect(first).toBeGreaterThan(limit);
	}, 120000);
});
