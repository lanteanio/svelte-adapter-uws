import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { brotliCompressSync, deflateSync, gzipSync, gunzipSync } from 'node:zlib';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const body = Buffer.from('report bytes '.repeat(256));
const encoders = { identity: value => value, gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync };

function read(url, headers = {}) {
	return new Promise((resolve, reject) => {
		const req = request(url, { headers: { 'accept-encoding': 'identity', ...headers } }, response => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('error', reject);
			response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
		});
		req.on('error', reject);
		req.setTimeout(10000, () => req.destroy(new Error('Proxy response timed out')));
		req.end();
	});
}

it('executes the documented proxy endpoint unchanged', () => {
	const guide = readFileSync(new URL('../docs/proxy-responses.md', import.meta.url), 'utf8');
	const recipe = guide.match(/```js\r?\n([\s\S]+?)\r?\n```/)[1];
	const endpoint = readFileSync(new URL('./fixture/src/routes/fetch-proxy/+server.js', import.meta.url), 'utf8');
	expect(endpoint.trim().replaceAll('\r\n', '\n')).toBe(recipe.replaceAll('\r\n', '\n'));
});

(hasUWS ? describe : describe.skip)('decoded fetch proxy over the built adapter', () => {
	let upstream;
	let server;
	let coding = 'identity';
	let originBefore;
	beforeAll(async () => {
		originBefore = process.env.REPORT_ORIGIN;
		upstream = createServer((_req, res) => {
			const bytes = encoders[coding](body);
			res.writeHead(201, { 'content-type': 'text/plain', 'content-length': bytes.byteLength,
				...(coding === 'identity' ? {} : { 'content-encoding': coding }), 'x-report': 'present' });
			res.end(bytes);
		});
		upstream.listen(0, '127.0.0.1');
		await once(upstream, 'listening');
		process.env.REPORT_ORIGIN = 'http://127.0.0.1:' + upstream.address().port;
		server = await startRealRuntime();
	}, 400000);
	afterAll(async () => {
		await server?.stop();
		if (upstream) {
			upstream.closeAllConnections();
			await new Promise(resolve => upstream.close(resolve));
		}
		if (originBefore === undefined) delete process.env.REPORT_ORIGIN;
		else process.env.REPORT_ORIGIN = originBefore;
	});
	for (const credentialed of [false, true]) {
		it.each(Object.keys(encoders))(`forwards decoded %s bytes with valid headers, credentialed=${credentialed}`, async value => {
			coding = value;
			const result = await read(server.httpUrl + '/fetch-proxy', credentialed ? { cookie: 'session=test' } : {});
			expect(result.status).toBe(201);
			expect(result.headers['x-report']).toBe('present');
			expect(result.headers['content-encoding']).toBeUndefined();
			expect(result.body).toEqual(body);
			if (result.headers['content-length'] !== undefined) expect(Number(result.headers['content-length'])).toBe(body.length);
		});
	}
	it('preserves application-compressed bytes and their encoding', async () => {
		const result = await read(server.httpUrl + '/encoded-report');
		expect(result.status).toBe(200);
		expect(result.headers['content-encoding']).toBe('gzip');
		expect(Number(result.headers['content-length'])).toBe(result.body.length);
		expect(gunzipSync(result.body)).toEqual(body);
	});
});
