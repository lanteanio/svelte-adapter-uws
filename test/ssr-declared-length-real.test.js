// A streamed SSR body that declares its Content-Length goes out framed by it,
// on the built runtime: the client sees the size up front, and the connection
// stays usable after the body. A body that ends short of its declared length
// or runs past it ends the connection before the length completes, so the
// client sees a truncated answer and never more bytes than it was told.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;
const CHUNK = 64 * 1024;

/** The fixture route's body for `chunks` chunks of `size` bytes. */
function expectedBody(chunks, size = CHUNK) {
	const body = Buffer.alloc(chunks * size);
	for (let i = 0; i < chunks; i++) body.fill(i & 255, i * size, (i + 1) * size);
	return body;
}

const lanes = {
	credentialed: { method: 'GET', headers: 'Cookie: session=test\r\n' },
	post: { method: 'POST', headers: 'Content-Length: 0\r\n' },
	anonymous: { method: 'GET', headers: '' }
};

/**
 * Send `count` requests one after another on one keep-alive socket. Each
 * answer is read by its Content-Length; resolves with the parsed answers, the
 * bytes past the last complete one, and whether the server closed.
 */
function exchange(port, lane, target, { count = 1, pauseMs = 0 } = {}) {
	return new Promise((resolve) => {
		const socket = net.connect({ host: '127.0.0.1', port, highWaterMark: 1024 });
		const answers = [];
		let buffer = Buffer.alloc(0);
		let closed = false;
		const request = () => socket.write(`${lane.method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${lane.headers}\r\n`);
		const finish = () => {
			clearTimeout(deadline);
			socket.destroy();
			resolve({ answers, rest: buffer, closed });
		};
		const deadline = setTimeout(finish, 15000);
		const parse = () => {
			for (;;) {
				const end = buffer.indexOf('\r\n\r\n');
				if (end < 0) return;
				const head = buffer.subarray(0, end).toString('latin1');
				const length = Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1] ?? NaN);
				if (!Number.isFinite(length) || buffer.length < end + 4 + length) return;
				answers.push({ head, body: buffer.subarray(end + 4, end + 4 + length) });
				buffer = buffer.subarray(end + 4 + length);
				if (answers.length === count) { finish(); return; }
				request();
			}
		};
		socket.on('data', (chunk) => { buffer = Buffer.concat([buffer, chunk]); parse(); });
		socket.on('close', () => { closed = true; finish(); });
		socket.on('error', () => {});
		socket.on('connect', () => {
			request();
			if (pauseMs > 0) {
				socket.pause();
				setTimeout(() => socket.resume(), pauseMs);
			}
		});
	});
}

describeUWS('streamed SSR bodies framed by their declared length', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime({ variant: 'default' }); }, 400000);
	afterAll(async () => { await server?.stop(); });

	it.each(Object.keys(lanes))('frames a %s download by its length and keeps the connection', async (name) => {
		const { answers, closed } = await exchange(server.port, lanes[name], '/declared-stream?chunks=3', { count: 2 });
		expect(closed, 'the connection serves the next request').toBe(false);
		expect(answers).toHaveLength(2);
		for (const { head, body } of answers) {
			expect(head).toMatch(/^HTTP\/1\.1 200/);
			expect(head).toMatch(new RegExp('\\r\\ncontent-length: ' + 3 * CHUNK + '(\\r\\n|$)', 'i'));
			expect(head).not.toMatch(/transfer-encoding/i);
			expect(body.equals(expectedBody(3)), 'the body, byte for byte').toBe(true);
		}
	});

	it.each(Object.keys(lanes))('truncates a %s body that ends short of its declared length', async (name) => {
		const { answers, rest, closed } = await exchange(server.port, lanes[name], '/declared-stream?chunks=2&declare=3');
		expect(answers, 'no answer completes').toHaveLength(0);
		expect(closed).toBe(true);
		const end = rest.indexOf('\r\n\r\n');
		expect(rest.subarray(0, end).toString('latin1')).toMatch(new RegExp('\\r\\ncontent-length: ' + 3 * CHUNK + '(\\r\\n|$)', 'i'));
		const body = rest.subarray(end + 4);
		expect(body.equals(expectedBody(2).subarray(0, body.length)), 'a prefix of what the body sent').toBe(true);
		expect(body.length).toBeLessThan(3 * CHUNK);
	});

	it.each(Object.keys(lanes))('cuts a %s body that runs past its declared length before the length completes', async (name) => {
		const { answers, rest, closed } = await exchange(server.port, lanes[name], '/declared-stream?chunks=3&declare=2');
		expect(answers, 'no answer completes').toHaveLength(0);
		expect(closed).toBe(true);
		const end = rest.indexOf('\r\n\r\n');
		expect(rest.subarray(0, end).toString('latin1')).toMatch(new RegExp('\\r\\ncontent-length: ' + 2 * CHUNK + '(\\r\\n|$)', 'i'));
		const body = rest.subarray(end + 4);
		expect(body.length, 'never more bytes than declared').toBeLessThan(2 * CHUNK);
		expect(body.equals(expectedBody(2).subarray(0, body.length))).toBe(true);
	});

	it('resumes a large framed body for a reader that pauses, without loss or duplication', async () => {
		const size = 1024 * 1024;
		const { answers, closed } = await exchange(server.port, lanes.credentialed, `/declared-stream?chunks=24&size=${size}`, { pauseMs: 300 });
		expect(closed).toBe(false);
		expect(answers).toHaveLength(1);
		const expected = expectedBody(24, size);
		expect(answers[0].body.length).toBe(expected.length);
		expect(createHash('sha256').update(answers[0].body).digest('hex')).toBe(createHash('sha256').update(expected).digest('hex'));
	}, 30000);
});
