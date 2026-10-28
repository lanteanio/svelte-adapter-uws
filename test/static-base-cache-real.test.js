import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

function get(port, path, method = 'GET') {
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path, method,
			headers: { 'accept-encoding': 'identity' } }, response => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
			response.on('error', reject);
		});
		req.setTimeout(5000, () => req.destroy(new Error('Static response timed out')));
		req.on('error', reject);
		req.end();
	});
}

(hasUWS ? describe : describe.skip)('built assets under a configured base path', () => {
	let server;
	let asset;
	let bytes;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'cachebase' });
		const directory = fileURLToPath(new URL('./fixture/build-cache-base/client/foo/_app/immutable/', import.meta.url));
		const relative = readdirSync(directory, { recursive: true }).find(name => /\.[\w-]{6,}\.js$/.test(name));
		expect(relative, 'the build must contain a hashed JavaScript asset').toBeTypeOf('string');
		asset = '/foo/_app/immutable/' + relative.replaceAll('\\', '/');
		bytes = readFileSync(join(directory, relative));
	}, 120000);
	afterAll(async () => { await server?.stop(); });

	it.each(['GET', 'HEAD'])('%s gives hashed client assets the immutable policy', async method => {
		const response = await get(server.port, asset, method);
		expect(response.status).toBe(200);
		expect(response.headers['cache-control']).toBe('public, max-age=31536000, immutable');
		expect(response.headers.etag).toBeUndefined();
		expect(response.headers['last-modified']).toBeUndefined();
		expect(response.body).toEqual(method === 'GET' ? bytes : Buffer.alloc(0));
	});

	it.each(['/foo/test.txt', '/foo/_app/version.json'])('keeps revalidation for %s', async target => {
		const response = await get(server.port, target);
		expect(response.status).toBe(200);
		expect(response.headers['cache-control']).toBe('no-cache');
		expect(response.headers.etag).toMatch(/^W\/".+"$/);
		expect(response.body.byteLength).toBeGreaterThan(0);
	});
});
