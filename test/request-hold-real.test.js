// A client that sends HTTP requests without waiting for the answers, against the
// built server in a process of its own. Linux only, as the size of one read is.

import { fork } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closeBodyLoopHold, refuseRequest } from '../src/runtime/handler/http-helpers.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { createRequestHold, REQUEST_COST } from '../src/runtime/utils/loop-hold.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';

const linux = hasUWS && process.platform === 'linux';
const openssl = linux ? findOpenssl() : null;

/**
 * Send `head` once and `text` again and again, always some megabytes ahead, from a thread of
 * its own. Says 'closed' when the server ends it and 'open' after three seconds.
 */
function flood(port, secure, head, text) {
	const worker = new Worker(`
		const { parentPort, workerData: { port, secure, head, text } } = require('node:worker_threads');
		const options = { port, host: '127.0.0.1', rejectUnauthorized: false };
		const socket = secure ? require('node:tls').connect(options) : require('node:net').connect(options);
		const block = Buffer.from(text.repeat(Math.ceil(5e5 / text.length)));
		let queued = 0;
		const send = () => { for (; queued < 8 && !socket.destroyed; queued++) socket.write(block, (error) => { queued--; if (!error) send(); }); };
		socket.once(secure ? 'secureConnect' : 'connect', () => { socket.write(head || block); send(); });
		socket.on('data', () => {}).on('error', () => {}).on('close', () => { parentPort.postMessage('closed'); process.exit(); });
		setTimeout(() => { parentPort.postMessage('open'); process.exit(); }, 3000);
	`, { eval: true, workerData: { port, secure, head, text } });
	return new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject));
}

const HOST = 'Host: 127.0.0.1\r\n';
const chunked = (target) => `POST ${target} HTTP/1.1\r\n${HOST}Content-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n`;
const HEALTH = `GET /healthz HTTP/1.1\r\n${HOST}\r\n`;
const FLOODS = [
	['a health check', '', HEALTH],
	['a file', '', `GET /test.txt HTTP/1.1\r\n${HOST}\r\n`],
	// 64 pages take a while on a slow machine, and that many are always answered.
	['a page', '', `GET / HTTP/1.1\r\n${HOST}\r\n`, 250],
	['a request it refuses', '', `GET /x/../healthz HTTP/1.1\r\n${HOST}\r\n`],
	['a handshake it refuses', '', `GET /ws HTTP/1.1\r\n${HOST}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 12\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`],
	['a body in chunks of one byte', chunked('/upload-digest'), '1\r\nx\r\n'],
	['a body in chunks of one byte that nobody wants', chunked('/x/../healthz'), '1\r\nx\r\n']
];

describe.runIf(linux).each([['HTTP', false], ['TLS', true]])('a client that sends without a pause over %s', (_name, secure) => {
	let child, port, dir;
	let log = '';
	const skip = secure && openssl === null;
	beforeAll(async () => {
		if (skip) return;
		expect(buildFixtureOnce()).toBe(true);
		port = await freePort();
		const env = { ...process.env, ORIGIN: `http${secure ? 's' : ''}://127.0.0.1:${port}` };
		if (secure) {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-request-hold-'));
			loopbackCertificate(openssl, dir);
			Object.assign(env, { SSL_CERT: path.join(dir, 'loopback.crt'), SSL_KEY: path.join(dir, 'loopback.key') });
		}
		const here = (file) => fileURLToPath(new URL(file, import.meta.url));
		child = fork(here('./helpers/static-backpressure-child.js'), [path.join(here('./fixture'), 'static'), String(port)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env });
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log += data; });
		await new Promise((resolve, reject) => {
			child.once('message', resolve);
			child.once('exit', (code) => reject(new Error('server exited ' + code + '\n' + log)));
		});
		// The first pages are slow, as nothing is compiled yet.
		for (let i = 0; i < 200; i++) await visit('/');
	}, 400000);
	afterAll(() => {
		child?.kill('SIGKILL');
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	});

	/** The time another visitor waits for an answer, in ms. */
	const visit = (target = '/healthz') => new Promise((resolve, reject) => {
		const start = performance.now();
		(secure ? https : http).get({ port, host: '127.0.0.1', path: target, agent: false, rejectUnauthorized: false }, (response) => {
			response.resume().on('end', () => resolve(performance.now() - start));
		}).on('error', reject);
	});

	it.skipIf(skip).each(FLOODS)('leaves everybody else their turn: %s', async (_what, head, text, limit = 100) => {
		// A busy machine makes a visitor wait as well, but not every time.
		let shortest = Infinity;
		for (let attempt = 0; attempt < 20 && shortest >= limit; attempt++) {
			log = '';
			let outcome;
			const over = flood(port, secure, head, text).then((value) => { outcome = value; });
			let longest = 0;
			while (!outcome) longest = Math.max(longest, await visit());
			await over;
			longest = Math.max(longest, await visit());
			// Over TLS the server can lose a part of a large read behind an answer, which ends the
			// connection too. Plain connections end only by the guard.
			if (!secure) expect({ outcome, named: log.includes('event=http.loop-held') }).toEqual({ outcome: 'closed', named: true });
			shortest = Math.min(shortest, longest);
			if (outcome === 'open') break;
		}
		expect(shortest).toBeLessThan(limit);
	}, 60000);

	/** Send `count` requests over the connections of `agent`, all at once. Resolves to the answers other than 200. */
	const sendAll = async (agent, count, options, body) => {
		const sockets = new Set();
		const answers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
			const request = (secure ? https : http).request({ port, host: '127.0.0.1', agent, ...options }, (response) => {
				response.resume().on('end', () => resolve(response.statusCode));
			});
			request.on('socket', (socket) => sockets.add(socket)).on('error', reject).end(body);
		})));
		agent.destroy();
		return { failed: answers.filter((status) => status !== 200), connections: sockets.size };
	};
	const agent = (maxSockets) => new (secure ? https : http).Agent({ keepAlive: true, maxSockets, rejectUnauthorized: false });

	it.skipIf(skip)('serves many visitors over the few connections of a proxy', async () => {
		const body = Buffer.alloc(400000, 'x');
		const headers = { 'content-type': 'application/octet-stream', 'content-length': body.length };
		expect(await sendAll(agent(4), 600, { path: '/upload-digest', method: 'POST', headers }, body)).toEqual({ failed: [], connections: 4 });
	}, 30000);

	it.skipIf(skip)('serves a page that loads 200 files at once', async () => {
		expect(await sendAll(agent(6), 200, { path: '/test.txt' })).toEqual({ failed: [], connections: 6 });
	}, 15000);

	it.runIf(!secure)('serves a client that is ten requests ahead of the answers', async () => {
		const socket = net.connect({ port, host: '127.0.0.1' });
		const ask = `GET /test.txt HTTP/1.1\r\n${HOST}\r\n`;
		const status = 'HTTP/1.1 200 OK';
		let answered = 0, tail = '';
		const outcome = await new Promise((resolve, reject) => {
			socket.on('data', (data) => {
				const text = tail + data;
				const more = text.split(status).length - 1;
				tail = text.slice(1 - status.length);
				answered += more;
				if (answered >= 2000) resolve('served');
				else socket.write(ask.repeat(more));
			});
			socket.on('error', reject).on('close', () => resolve('closed after ' + answered));
			socket.write(ask.repeat(10));
		});
		expect(outcome).toBe('served');
		socket.destroy();
	}, 15000);
});

it.runIf(linux)('the test server closes such a client too', async () => {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer({});
	try {
		expect(await flood(server.port, false, '', HEALTH)).toBe('closed');
	} finally {
		await server.close();
	}
}, 15000);

describe('the hold of the event loop by requests', () => {
	let time, turn, hold;
	const setup = () => {
		time = 0;
		turn = () => {};
		hold = createRequestHold(() => time, (callback) => { turn = callback; });
	};
	const connection = (port, last = 1) => ({ getRemotePort: () => port, getRemoteAddress: () => new Uint8Array([192, 0, 2, last]).buffer });
	/** `count` requests of `res` that take `ms` in all. */
	const handle = (res, count, ms) => {
		let closed = false;
		for (let i = 0; i < count; i++) {
			time += ms / count;
			closed = hold(res, REQUEST_COST) || closed;
		}
		return closed;
	};

	it('closes a connection that has a turn to itself', () => {
		setup();
		expect(handle(connection(1), 400, 100)).toBe(true);
	});

	it('leaves many requests alone that take no time', () => {
		setup();
		expect(handle(connection(1), 10000, 20)).toBe(false);
	});

	it('leaves 64 slow requests of one connection alone', () => {
		setup();
		expect(handle(connection(1), 64, 60000)).toBe(false);
	});

	it('leaves any number of connections alone that share a slow turn', () => {
		setup();
		let closed = false;
		for (let i = 0; i < 20000; i++) closed = handle(connection(1000 + i % 5000, i % 7), 1, 5) || closed;
		expect(closed).toBe(false);
	});

	it('counts from the last turn', () => {
		setup();
		for (let i = 0; i < 50; i++) {
			expect(handle(connection(1), 64, 200)).toBe(false);
			turn();
		}
	});

	it('does not close the one that comes after the one that held the loop', () => {
		setup();
		expect(handle(connection(1), 64, 5000)).toBe(false);
		expect(handle(connection(2), 400, 20)).toBe(false);
	});
});

describe('the pieces of a body', () => {
	afterEach(resetRuntimeEnv);
	const pieces = (length, past) => {
		// Every reading of the clock is a second later, and no turn ends.
		let time = 0, closed = false;
		setRuntimeEnv({ clock: { monotonic: () => (time += 1000) }, timers: { setImmediate: () => {} } });
		const res = { getRemotePort: () => 1, getRemoteAddress: () => new ArrayBuffer(4), close: () => { closed = true; } };
		for (let i = 0; i < 100000 && !closed; i++) closeBodyLoopHold(res, length, past);
		return closed;
	};
	it('count when they are tiny, or past the end of what is read', () => {
		expect(pieces(1024)).toBe(false);
		expect(pieces(1)).toBe(true);
		expect(pieces(65536, true)).toBe(true);
	});

	it('leaves a response alone that has gone out before the body ended', () => {
		const immediates = [];
		setRuntimeEnv({ timers: { setImmediate: (callback) => { immediates.push(callback); } } });
		let ended = false, data;
		const touch = () => { if (ended) throw new Error('used after its end'); };
		const res = { onAborted() {}, onData: (callback) => { data = callback; }, getRemotePort: () => (touch(), 1), getRemoteAddress: () => (touch(), new ArrayBuffer(4)), close: touch };
		const req = { getHeader: (name) => (name === 'transfer-encoding' ? 'chunked' : ''), forEach: (callback) => callback('transfer-encoding', 'chunked') };
		refuseRequest(res, req, () => { ended = true; });
		const send = (count) => { for (let i = 0; i < count; i++) data(new ArrayBuffer(65536), false); };
		send(140);
		for (const callback of immediates.splice(0)) callback();
		expect(ended).toBe(true);
		expect(() => send(100)).not.toThrow();
	});
});
