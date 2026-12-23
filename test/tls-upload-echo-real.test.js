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

describe.runIf(hasUWS && openssl)('an upload that is echoed over direct TLS', () => {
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
	])('comes back whole, %s', async (_name, framing) => {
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
});
