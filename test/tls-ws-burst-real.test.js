// uWebSockets.js 20.72.0 can drop received bytes over direct TLS: more than
// 512 KB of one client wait at the server, and one of the messages is answered
// while they are read. The connection then ends. docs/http.md advises a proxy for
// such clients. When no connection is lost here any more, the library has
// changed: raise its minimum version, turn the expectation round and drop the
// advice.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const openssl = findOpenssl();

// Sends 8 MiB in frames of 16 KiB with a number of subscribes spread over them,
// and reports whether all of those were answered before the connection ended.
const client = `
	const { parentPort, workerData } = require('node:worker_threads');
	const { WebSocket } = require('ws');
	const ws = new WebSocket(workerData.url, { rejectUnauthorized: false, origin: workerData.url.replace('ws', 'http').replace('/ws', '') });
	let open = workerData.answers;
	ws.on('error', () => {});
	ws.on('message', (data, binary) => {
		if (!binary && data.includes('"subscribed"') && --open === 0) ws.close();
	});
	ws.on('close', () => parentPort.postMessage(open === 0));
	ws.on('open', () => {
		const frame = JSON.stringify({ filler: 'x'.repeat(16 * 1024) });
		for (let i = 1; i <= 512; i++) {
			ws.send(frame);
			if (i % (512 / workerData.answers) === 0) ws.send(JSON.stringify({ type: 'subscribe', topic: 'burst-' + i, ref: i }));
		}
		parentPort.postMessage('sending');
	});
`;

describe.runIf(hasUWS && openssl)('a burst of WebSocket messages over direct TLS', () => {
	let dir;
	let server;
	beforeAll(async () => {
		dir = mkdtempSync(path.join(tmpdir(), 'uws-tls-burst-'));
		loopbackCertificate(openssl, dir);
		server = await startRealRuntime({ env: { SSL_CERT: path.join(dir, 'loopback.crt'), SSL_KEY: path.join(dir, 'loopback.key'), SSL_WATCH: '0' } });
	}, 400000);
	afterAll(async () => {
		await server?.stop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	/** How many of five connections end early when the server gives `answers` during the burst. */
	async function lost(answers) {
		let count = 0;
		for (let i = 0; i < 5; i++) {
			const worker = new Worker(client, { eval: true, workerData: { answers, url: `wss://127.0.0.1:${server.port}/ws` } });
			await once(worker, 'message');
			// The server is busy while the client goes on sending.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
			const [whole] = await once(worker, 'message');
			await worker.terminate();
			if (!whole) count++;
		}
		return count;
	}

	it('arrives whole when only the last message is answered', async () => {
		expect(await lost(1)).toBe(0);
	}, 60000);

	it('ends connections when the server answers every 256 KiB', async () => {
		expect(await lost(32)).toBeGreaterThan(0);
	}, 60000);
});
