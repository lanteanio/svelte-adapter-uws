// A request with `Connection: close` is answered with the same header, so a
// client that pools connections does not reuse the one the server closes.

import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

(hasUWS ? describe : describe.skip)('Connection: close in a request', () => {
	let server;
	let agent;
	beforeAll(async () => {
		server = await startRealRuntime();
		agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
	}, 400000);
	afterAll(async () => {
		agent?.destroy();
		await server?.stop();
	});

	const ask = (path, method, headers) => new Promise((resolve, reject) => {
		http.request(server.httpUrl + path, { method, agent, headers }, (res) => {
			let length = 0;
			res.on('data', (chunk) => { length += chunk.length; });
			res.on('end', () => resolve({ status: res.statusCode, connection: res.headersDistinct.connection, length }));
			res.on('error', reject);
		}).on('error', reject).end(method === 'POST' ? 'x' : undefined);
	});

	it.each([
		['a static file', '/test.txt', 'GET'],
		['a static file', '/test.txt', 'HEAD'],
		['a large static file', '/big-asset.txt', 'GET'],
		['an unchanged file', '/test.txt', 'GET', { 'if-none-match': '*' }, 304],
		['a page', '/', 'GET'],
		['a page', '/', 'HEAD'],
		['a streamed answer', '/stream-big', 'GET'],
		['a posted body', '/ssr-echo', 'POST'],
		['the health check', '/healthz', 'GET']
	])('is said in the answer to %s (%s %s)', async (_name, path, method, extra = {}, status = 200) => {
		const kept = await ask(path, method, extra);
		expect(kept.connection ?? ['keep-alive']).toEqual(['keep-alive']);
		for (const value of ['close', 'Close']) {
			for (let i = 0; i < 20; i++) {
				const answer = await ask(path, method, { ...extra, connection: value });
				expect(answer).toEqual({ ...kept, status, connection: ['close'] });
			}
		}
	});
});
