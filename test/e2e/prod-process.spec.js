import { test, expect } from '@playwright/test';
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import WebSocket from 'ws';
import { SIZE, large } from '../fixture/src/lib/large.js';
import { BUILD_DIR, startServer } from './server-process.js';

/**
 * Raw requests whose answer has a body of SIZE bytes, one for each way a body
 * is sent. A request without a cookie shares its render with others.
 * @param {string} [headers]
 */
const largeAnswers = (headers = '') => ({
	file: `GET /large.bin HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n`,
	range: `GET /large.bin HTTP/1.1\r\nHost: localhost\r\nRange: bytes=0-\r\n${headers}\r\n`,
	endpoint: `GET /response/large?kind=whole HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n`,
	'endpoint with a cookie': `GET /response/large?kind=whole HTTP/1.1\r\nHost: localhost\r\nCookie: a=1\r\n${headers}\r\n`,
	stream: `GET /response/large?kind=chunks HTTP/1.1\r\nHost: localhost\r\nCookie: a=1\r\n${headers}\r\n`,
	authenticate: `POST /__ws/auth HTTP/1.1\r\nHost: localhost\r\nX-Requested-With: XMLHttpRequest\r\nX-Auth-Response: large\r\n${headers}\r\n`
});

/**
 * A client that takes the first bytes of the answer to `request` and then reads
 * nothing until `rest()`, which resolves with all bytes once the server closes.
 */
async function slowClient(port, request) {
	const socket = net.connect(port, '127.0.0.1');
	const parts = [];
	const closed = new Promise((resolve) => socket.on('close', resolve));
	socket.on('error', () => {});
	socket.write(request);
	await Promise.race([
		new Promise((resolve) => socket.once('data', (part) => { socket.pause(); parts.push(part); resolve(); })),
		closed
	]);
	return {
		socket,
		async rest() {
			socket.on('data', (part) => parts.push(part));
			socket.resume();
			await closed;
			return Buffer.concat(parts);
		}
	};
}

/** Status and body of one answer, and what follows it; body null when it is cut. */
function parseAnswer(bytes) {
	const start = bytes.indexOf('\r\n\r\n') + 4;
	const head = bytes.toString('latin1', 0, start);
	const status = Number(head.slice(9, 12));
	const length = /^content-length: (\d+)/im.exec(head);
	if (length) {
		const end = start + Number(length[1]);
		return { status, body: bytes.length < end ? null : bytes.subarray(start, end), after: bytes.toString('latin1', end) };
	}
	const chunks = [];
	for (let at = start; ;) {
		const line = bytes.indexOf('\r\n', at);
		const size = line < 0 ? NaN : parseInt(bytes.toString('latin1', at, line), 16);
		const end = line + 2 + size;
		if (!(end + 2 <= bytes.length)) return { status, body: null, after: '' };
		if (size === 0) return { status, body: Buffer.concat(chunks), after: bytes.toString('latin1', end + 2) };
		chunks.push(bytes.subarray(line + 2, end));
		at = end + 2;
	}
}

/** Name, status and whether the body is whole, for a readable comparison. */
function summary(name, bytes, byte = 0x6c) {
	const { status, body } = parseAnswer(bytes);
	return `${name}: ${status} ${body === null ? 'cut' : body.length === SIZE && body.every((b) => b === byte) ? 'whole' : 'wrong'}`;
}

test.describe('answers larger than the socket takes at once', () => {
	test.describe.configure({ timeout: 90000 });
	const file = path.join(BUILD_DIR, 'client', 'large.bin');
	/** @type {Awaited<ReturnType<typeof startServer>>} */
	let server;

	test.beforeAll(() => writeFileSync(file, large()));
	test.afterAll(() => rmSync(file));
	test.beforeEach(async () => { server = await startServer({ SHUTDOWN_TIMEOUT: '60' }); });
	test.afterEach(() => server.stop());

	test('arrive whole at a slow reader, whatever way they are sent', async () => {
		for (const [name, request] of Object.entries(largeAnswers('Connection: close\r\n'))) {
			const client = await slowClient(server.port, request);
			expect(summary(name, await client.rest())).toBe(`${name}: ${name === 'range' ? 206 : 200} whole`);
		}
	});

	// An answer is finished when the client has it. The server takes no further
	// request of the connection before that, so the answers cannot queue up.
	test('stay open until the client has taken them', async () => {
		for (const [name, request] of Object.entries(largeAnswers())) {
			const client = await slowClient(server.port, request);
			await new Promise((resolve) => client.socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n', resolve));
			// The second of two answers on another connection comes from a later turn
			// of the server, so by then it has read the request above.
			await fetch(`http://127.0.0.1:${server.port}/healthz`);
			await fetch(`http://127.0.0.1:${server.port}/healthz`);
			const received = (await client.rest()).toString('latin1');
			expect(received, name).toMatch(/^HTTP\/1\.1 20[06]\b/);
			expect(received.endsWith('\r\n\r\nOK'), `${name}: answered the next request early`).toBe(false);
		}
	});

	test('keep their bytes when the application fills its buffer again', async () => {
		const request = (byte) => `GET /response/large?kind=reused&byte=${byte} HTTP/1.1\r\nHost: localhost\r\nCookie: a=1\r\nConnection: close\r\n\r\n`;
		const first = await slowClient(server.port, request(1));
		const second = await slowClient(server.port, request(2));
		expect(summary('first', await first.rest(), 1)).toBe('first: 200 whole');
		expect(summary('second', await second.rest(), 2)).toBe('second: 200 whole');
	});

	// Windows has no signal that lets a process stop itself in order.
	test.describe('during a graceful stop', () => {
		test.skip(process.platform === 'win32');

		async function signalStop() {
			server.child.kill('SIGTERM');
			await expect.poll(() => server.output()).toMatch(/received SIGTERM, shutting down/i);
		}

		test('are delivered whole before the process exits', async () => {
			const clients = [];
			for (const [name, request] of Object.entries(largeAnswers())) {
				clients.push([name, await slowClient(server.port, request)]);
			}
			await signalStop();
			const outcomes = await Promise.all(clients.map(async ([name, client]) => summary(name, await client.rest())));
			expect(outcomes).toEqual(clients.map(([name]) => `${name}: ${name === 'range' ? 206 : 200} whole`));
			expect(await server.exited).toEqual({ code: 0, signal: null });
		});

		// A worker thread that ends around an open socket takes the others with it.
		for (const CLUSTER_MODE of process.platform === 'linux' ? ['reuseport', 'acceptor'] : ['acceptor']) {
			test(`are delivered whole with worker threads and idle connections (${CLUSTER_MODE})`, async () => {
				await server.stop();
				server = await startServer({ SHUTDOWN_TIMEOUT: '60', CLUSTER_WORKERS: '2', CLUSTER_MODE });
				await expect.poll(() => server.output().match(/Worker thread \d+ (listening|registered)/g)?.length).toBe(2);
				const idle = await Promise.all(Array.from({ length: 16 }, () =>
					slowClient(server.port, 'GET /healthz HTTP/1.1\r\nHost: localhost\r\n\r\n')));
				const client = await slowClient(server.port, largeAnswers().file);
				await signalStop();
				await expect.poll(() => server.output()).toContain('Shutdown complete.');
				expect(summary('file', await client.rest())).toBe('file: 200 whole');
				expect(await server.exited).toEqual({ code: 0, signal: null });
				for (const { socket } of idle) socket.destroy();
			});
		}

		for (const CLUSTER_MODE of process.platform === 'linux' ? ['reuseport', 'acceptor'] : ['acceptor']) {
			test(`are given up after SHUTDOWN_TIMEOUT, also with worker threads (${CLUSTER_MODE})`, async () => {
				await server.stop();
				server = await startServer({ SHUTDOWN_TIMEOUT: '1', CLUSTER_WORKERS: '2', CLUSTER_MODE });
				await expect.poll(() => server.output().match(/Worker thread \d+ (listening|registered)/g)?.length).toBe(2);
				const clients = [];
				for (const request of Object.values(largeAnswers())) clients.push(await slowClient(server.port, request));
				const started = Date.now();
				await signalStop();
				expect(await server.exited).toEqual({ code: 0, signal: null });
				expect(Date.now() - started).toBeGreaterThan(900);
				expect(Date.now() - started).toBeLessThan(10000);
				expect(server.output().match(/Shutdown complete/g)?.length).toBe(2);
				for (const { socket } of clients) socket.destroy();
			});
		}

		test('do not hold it up once the client has left', async () => {
			const clients = [];
			for (const request of Object.values(largeAnswers())) clients.push(await slowClient(server.port, request));
			await signalStop();
			for (const client of clients) client.socket.destroy();
			const started = Date.now();
			expect(await server.exited).toEqual({ code: 0, signal: null });
			expect(Date.now() - started).toBeLessThan(20000);
		});

		test('go out for a request whose body ends meanwhile', async () => {
			const socket = net.connect(server.port, '127.0.0.1');
			let received = '';
			socket.on('data', (part) => { received += part; });
			socket.on('error', () => {});
			const closed = new Promise((resolve) => socket.on('close', resolve));
			await new Promise((resolve) => socket.write('POST /response/large HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\nab', resolve));
			await fetch(`http://127.0.0.1:${server.port}/healthz`);
			await signalStop();
			socket.write('cd');
			await closed;
			expect(received).toMatch(/^HTTP\/1\.1 200\b[^]*\r\n\r\nread 4$/);
		});
	});

	test('leave requests sent ahead alone while the answers fit', async () => {
		const client = await slowClient(server.port,
			'GET /test.txt HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(50) +
			'GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
		const received = (await client.rest()).toString('latin1');
		expect(received.split('static file content').length - 1).toBe(50);
		expect(received.endsWith('\r\n\r\nOK')).toBe(true);
	});
});

test.describe('events published together', () => {
	/** A client in a topic of its own that the hook joined it to, and the thread that serves it. */
	async function member(port, topic) {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const frames = [];
		ws.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
		await new Promise((resolve, reject) => ws.on('open', resolve).on('error', reject));
		ws.send(JSON.stringify({ type: 'join', topic }));
		await expect.poll(() => frames.some((f) => f.event === 'joined')).toBe(true);
		return {
			ws, topic,
			thread: frames.find((f) => f.event === 'joined').data.threadId,
			events: () => frames.flatMap((f) => f.type === 'batch' ? f.events : [f]).filter((f) => f.topic?.startsWith('user:')).map((f) => [f.topic, f.data])
		};
	}

	for (const threads of [1, 2]) {
		test(`reach the members of their own topic only (${threads} ${threads === 1 ? 'thread' : 'worker threads'})`, async () => {
			const server = await startServer(threads === 1 ? {} : { CLUSTER_WORKERS: '2' });
			const members = [];
			try {
				// The connections spread over the threads by chance: go on until each serves three.
				const served = (thread) => members.filter((m) => m.thread === thread).length;
				await expect.poll(async () => {
					members.push(await member(server.port, `user:${members.length}`));
					const all = new Set(members.map((m) => m.thread));
					return all.size === threads && [...all].every((thread) => served(thread) >= 3);
				}, { timeout: 30000, intervals: [0] }).toBe(true);

				// Each thread sends to all, and to the members that only the other thread has.
				const notes = (list) => JSON.stringify({ type: 'batch', events: list.map(({ topic }) => ({ topic, event: 'note', data: `for ${topic}` })) });
				for (const thread of new Set(members.map((m) => m.thread))) {
					const { ws } = members.find((m) => m.thread === thread);
					ws.send(notes(members));
					ws.send(notes(members.filter((m) => m.thread !== thread)));
				}
				const expected = threads === 1 ? 1 : 3;
				for (const m of members) await expect.poll(() => m.events().length).toBeGreaterThanOrEqual(expected);
				await new Promise((resolve) => setTimeout(resolve, 300));
				for (const m of members) expect(m.events()).toEqual(Array(expected).fill([m.topic, `for ${m.topic}`]));
			} finally {
				for (const { ws } of members) ws.terminate();
				await server.stop();
			}
		});
	}
});

test.describe('static file validators across restarts', () => {
	test('the ETag follows the content of the file, not its date', async () => {
		const file = path.join(BUILD_DIR, 'client', 'test.txt');
		const original = readFileSync(file);
		const { atime, mtime } = statSync(file);
		const tagOf = async (held) => {
			const server = await startServer();
			try {
				const res = await fetch(`http://127.0.0.1:${server.port}/test.txt`, { headers: held ? { 'if-none-match': held } : {} });
				await res.arrayBuffer();
				expect(res.headers.get('last-modified')).toBeNull();
				return { status: res.status, etag: res.headers.get('etag') };
			} finally {
				await server.stop();
			}
		};
		try {
			const first = await tagOf();
			expect(first.status).toBe(200);
			utimesSync(file, new Date(1e12), new Date(1e12));
			expect(await tagOf(first.etag)).toEqual({ status: 304, etag: first.etag });

			const changed = Buffer.from(original);
			changed[0] ^= 1;
			writeFileSync(file, changed);
			utimesSync(file, atime, mtime);
			const second = await tagOf(first.etag);
			expect(second.status).toBe(200);
			expect(second.etag).not.toBe(first.etag);
		} finally {
			writeFileSync(file, original);
			utimesSync(file, atime, mtime);
		}
	});
});
