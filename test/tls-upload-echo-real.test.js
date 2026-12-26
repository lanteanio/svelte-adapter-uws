// A route that answers while its request is still arriving, with TLS ended in the
// server itself. uWebSockets.js forgets received bytes when something is sent
// while it is still handing out a large read, so the runtime gives the app the
// body between reads. The library itself still sends then when it has to finish an
// earlier write to a client that reads slowly, which is why docs/http.md advises a
// proxy and some uploads may fail here. Without that care at most two of ten came
// back.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { connect } from 'node:tls';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const openssl = findOpenssl();

// Sends ten uploads of 8 MiB, one after the other, and reports each answer. A
// thread of its own: the client reads while the server works.
const client = `
	const { parentPort, workerData } = require('node:worker_threads');
	const { request } = require('node:https');
	const upload = Buffer.from(Uint32Array.from({ length: 2 * 1024 * 1024 }, (_, i) => Math.imul(i, 2654435761)).buffer);
	const echo = () => new Promise((resolve) => {
		const req = request({ ...workerData, agent: false, rejectUnauthorized: false }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('error', (error) => resolve(error.message));
			res.on('end', () => resolve(res.statusCode === 200 && Buffer.concat(chunks).equals(upload) ? 'whole' : 'status ' + res.statusCode));
		});
		req.on('error', (error) => resolve(error.message));
		for (let at = 0; at < upload.length; at += 1024 * 1024) req.write(upload.subarray(at, at + 1024 * 1024));
		req.end();
	});
	(async () => {
		const answers = [];
		for (let i = 0; i < 10; i++) answers.push(await echo());
		parentPort.postMessage(answers);
	})();
`;

// Starts uploads of 8 MiB side by side and reports how many were answered. uSockets
// reads on for as long as each read fills its 512 KiB, and a client on the same
// Windows machine always fills them. So there it sends in small parts.
const waiting = `
	const { parentPort, workerData: { count, parts, ...options } } = require('node:worker_threads');
	const { request } = require('node:https');
	const upload = Buffer.alloc(8 * 1024 * 1024, 7);
	Promise.all(Array.from({ length: count }, (_, i) => new Promise((resolve) => {
		const req = request({ ...options, path: options.path + i, agent: false, rejectUnauthorized: false }, (res) => {
			let size = 0;
			res.on('data', (chunk) => { size += chunk.length; });
			res.on('error', () => resolve(0));
			res.on('end', () => resolve(size));
		});
		req.on('error', () => resolve(0));
		if (!parts) return req.end(upload);
		const next = (at) => at < upload.length ? req.write(upload.subarray(at, at + 65536), () => setTimeout(next, 1, at + 65536)) : req.end();
		next(0);
	}))).then((sizes) => parentPort.postMessage(sizes));
`;

describe.runIf(hasUWS && openssl)('an upload over direct TLS', () => {
	let dir;
	let server;
	beforeAll(async () => {
		dir = mkdtempSync(path.join(tmpdir(), 'uws-tls-echo-'));
		loopbackCertificate(openssl, dir);
		server = await startRealRuntime({ env: { SSL_CERT: path.join(dir, 'loopback.crt'), SSL_KEY: path.join(dir, 'loopback.key'), SSL_WATCH: '0', BODY_SIZE_LIMIT: '32M' } });
	}, 400000);
	afterAll(async () => {
		await server?.stop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it.each([
		['with a length', { 'content-length': 8 * 1024 * 1024 }],
		['chunked', { 'transfer-encoding': 'chunked' }]
	])('comes back whole from an echo, %s', async (_name, framing) => {
		const worker = new Worker(client, { eval: true, workerData: {
			host: '127.0.0.1', port: server.port, path: '/ssr-echo', method: 'POST',
			headers: { origin: `https://127.0.0.1:${server.port}`, 'content-type': 'application/octet-stream', ...framing }
		} });
		try {
			const [answers] = await once(worker, 'message');
			expect(answers.filter((answer) => answer === 'whole').length, answers.join(', ')).toBeGreaterThan(5);
		} finally {
			await worker.terminate();
		}
	}, 60000);

	it('waits at the client while the app does not read it', async () => {
		const count = 16;
		const reads = globalThis.__delayedBodyReads = new Map();
		setFlagsFromString('--expose-gc');
		const gc = runInNewContext('gc');
		// Without what the uploads before left to be collected.
		const memory = () => { gc(); return process.memoryUsage().arrayBuffers / 1024 / 1024; };
		const before = memory();
		const worker = new Worker(waiting, { eval: true, workerData: {
			count, parts: process.platform === 'win32', host: '127.0.0.1', port: server.port, path: '/delayed-body-read?id=', method: 'POST',
			headers: { origin: `https://127.0.0.1:${server.port}`, 'content-type': 'application/octet-stream', 'content-length': 8 * 1024 * 1024 }
		} });
		try {
			const answered = once(worker, 'message');
			await expect.poll(() => reads.size, { timeout: 20000 }).toBe(count);
			// The clients could send all of it in this time.
			let most = 0;
			for (let i = 0; i < 40; i++) {
				await new Promise((resolve) => setTimeout(resolve, 25));
				most = Math.max(most, memory() - before);
			}
			// The queue of 64 KiB and what one read brings, not one read more for each.
			expect(most).toBeLessThan(count);
			for (const read of reads.values()) read.release();
			expect((await answered)[0]).toEqual(Array(count).fill(8 * 1024 * 1024));
		} finally {
			delete globalThis.__delayedBodyReads;
			await worker.terminate();
		}
	}, 60000);

	// The second request arrives in the same read as the end of the first.
	it.each([10, 40000, 65536, 70000].flatMap((size) => [[size, 'with a length', 2], [size, 'chunked', 2], [size, 'chunked', 1]]))('of %i bytes, %s and in %i parts, is answered before the request behind it', async (size, framing, parts) => {
		const socket = connect({ host: '127.0.0.1', port: server.port, rejectUnauthorized: false });
		try {
			await once(socket, 'secureConnect');
			let answers = '';
			socket.on('data', (chunk) => { answers += chunk.toString('latin1'); });
			const chunked = framing === 'chunked';
			const host = `Host: 127.0.0.1:${server.port}\r\n`;
			const part = (text) => chunked ? text.length.toString(16) + '\r\n' + text + '\r\n' : text;
			const head = 'POST /ssr-echo HTTP/1.1\r\n' + host + `Origin: https://127.0.0.1:${server.port}\r\nContent-Type: application/octet-stream\r\n`
				+ (chunked ? 'Transfer-Encoding: chunked' : 'Content-Length: ' + size) + '\r\n\r\n';
			const first = parts === 2 ? size >> 1 : 0;
			if (first) {
				socket.write(head + part('a'.repeat(first)));
				// More than one read of the server lies in between.
				await new Promise((resolve) => setTimeout(resolve, 40));
			}
			socket.write((first ? '' : head) + part('b'.repeat(size - first)) + (chunked ? '0\r\n\r\n' : '') + 'GET /healthz HTTP/1.1\r\n' + host + 'Connection: close\r\n\r\n');
			await once(socket, 'close');
			expect(answers.match(/HTTP\/1\.1 200/g)).toHaveLength(2);
			expect(answers.split('b').length - 1).toBeGreaterThanOrEqual(size - first);
		} finally {
			socket.destroy();
		}
	});
});
