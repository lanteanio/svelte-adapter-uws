import { createServer, request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { createTestServer } from '../src/testing.js';
import { headerResponse } from './fixture/src/response-headers.js';

function read(url, options = {}) {
	return new Promise((resolve, reject) => {
		const req = request(url, options, response => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, distinct: response.headersDistinct, complete: response.complete, body: Buffer.concat(chunks) }));
			response.on('error', reject);
		});
		req.on('error', reject);
		req.end();
	});
}
function within(promise, ms = 1000) {
	let timer;
	return Promise.race([promise.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); })]).finally(() => clearTimeout(timer));
}
(hasUWS ? describe : describe.skip)('Response framing and HEAD body ownership', () => {
	let server, mirror, upstream, upstreamUrl, nonce = 0;
	beforeAll(async () => {
		upstream = createServer((_req, res) => {
			res.setHeader('content-type', 'text/plain');
			res.setHeader('connection', 'keep-alive, X-Private, x-other');
			res.setHeader('keep-alive', 'timeout=7');
			res.setHeader('proxy-connection', 'keep-alive');
			res.setHeader('upgrade', 'h2c');
			res.setHeader('http2-settings', 'AAMAAABkAAQAAP__');
			res.setHeader('te', 'trailers');
			res.setHeader('trailer', 'x-sum');
			res.setHeader('x-private', 'hidden');
			res.setHeader('x-other', 'hidden');
			res.setHeader('x-kept', 'visible');
			res.setHeader('x-latin1', '\u00e9');
			res.setHeader('x-upstream-utf8', '\u00c3\u00a9');
			res.setHeader('set-cookie', ['a=\u00e9', 'b=\u00c3\u00a9']);
			res.write('relay ');
			res.end('response');
		});
		await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
		upstreamUrl = 'http://127.0.0.1:' + upstream.address().port;
		server = await startRealRuntime({ variant: 'responseframing' });
		mirror = await createTestServer({ handler: { admin(request) {
			return headerResponse(request.headers.get('x-framing-upstream') ? upstreamUrl : null, request.headers.get('x-framing-policy'));
		} } });
	}, 400000);
	afterAll(async () => { await mirror?.close(); await server?.stop(); if (upstream) await new Promise(resolve => upstream.close(resolve)); });
	for (const lane of ['anonymous SSR', 'credentialed SSR', 'POST SSR', 'authenticate', 'admin', 'testing admin']) {
		it(`${lane} drops nominated cookies and the declared 304 length`, async () => {
			const headers = { 'x-framing-policy': 'nominated' }, options = { headers };
			let url = server.httpUrl + '/response-framing?policy=nominated';
			if (lane === 'credentialed SSR') headers.cookie = 'session=test';
			if (lane === 'POST SSR') options.method = 'POST';
			if (lane === 'authenticate') { url = server.httpUrl + '/__ws/auth'; options.method = 'POST'; headers.origin = server.httpUrl; }
			if (lane === 'admin') url = server.httpUrl + '/__realtime/framing';
			if (lane === 'testing admin') url = mirror.url + '/__realtime/framing';
			const response = await read(url, options);
			expect(response.status).toBe(304);
			expect(response.headers['content-length']).toBeUndefined();
			expect(response.headers['x-kept']).toBe('visible');
			const cookies = response.headers['set-cookie'] ?? [];
			expect(cookies.some(cookie => cookie.startsWith('hidden='))).toBe(false);
			if (lane === 'authenticate') expect(cookies.some(cookie => cookie.startsWith('retained=visible;'))).toBe(true);
			else expect(cookies).toEqual([]);
		});
		it.each(['explicit header', 'fetch response'])(`${lane} owns framing for a %s`, async shape => {
			const headers = {}, options = { headers };
			let url = server.httpUrl + '/response-framing';
			if (lane === 'credentialed SSR') headers.cookie = 'session=test';
			if (lane === 'POST SSR') options.method = 'POST';
			if (lane === 'authenticate') { url = server.httpUrl + '/__ws/auth'; options.method = 'POST'; headers.origin = server.httpUrl; }
			if (lane === 'admin') url = server.httpUrl + '/__realtime/framing';
			if (lane === 'testing admin') url = mirror.url + '/__realtime/framing';
			if (shape === 'fetch response') { url += '?upstream=' + encodeURIComponent(upstreamUrl); headers['x-framing-upstream'] = upstreamUrl; }
			const response = await read(url, options);
			expect(response.status).toBe(200);
			// Fetch can expose the two upstream writes separately. These SSR
			// paths stream a pending second chunk, while the other paths buffer.
			const canStream = shape === 'fetch response' && (lane === 'credentialed SSR' || lane === 'POST SSR');
			expect(response.complete).toBe(true);
			if (canStream && response.headers['transfer-encoding'] !== undefined) {
				expect(response.distinct['transfer-encoding']).toEqual(['chunked']);
				expect(response.distinct['content-length']).toBeUndefined();
			} else {
				expect(response.distinct['transfer-encoding']).toBeUndefined();
				expect(response.distinct['content-length']).toEqual(['14']);
			}
			expect(response.body.toString()).toBe('relay response');
			for (const name of ['keep-alive', 'proxy-connection', 'upgrade', 'http2-settings', 'te', 'trailer', 'x-private', 'x-other']) {
				expect(response.headers[name], name).toBeUndefined();
			}
			expect(response.headers.connection ?? '').not.toMatch(/x-private/i);
			expect(response.headers['x-kept']).toBe('visible');
			expect(Buffer.from(response.headers['x-latin1'], 'latin1').toString('hex')).toBe('e9');
			expect(Buffer.from(response.headers['x-upstream-utf8'], 'latin1').toString('hex')).toBe('c3a9');
			expect(response.headers['set-cookie']).toEqual(['a=\u00e9', 'b=\u00c3\u00a9']);
		});
	}
	const state = id => fetch(server.httpUrl + '/response-framing?mode=stats&id=' + id).then(r => r.json());
	const release = id => fetch(server.httpUrl + '/response-framing?mode=release&id=' + id);
	it('HEAD does not relay a Connection-nominated declared length', async () => {
		const response = await read(server.httpUrl + '/response-framing?policy=nominated-head', { method: 'HEAD' });
		expect(response.status).toBe(200);
		expect(response.headers['content-length']).toBeUndefined();
		expect(response.headers['set-cookie']).toBeUndefined();
	});
	it.each(['anonymous', 'credentialed'])('%s HEAD cancels without pulling the response body', async lane => {
		const id = String(++nonce);
		const pending = read(server.httpUrl + '/response-framing?mode=head&id=' + id, { method: 'HEAD', headers: lane === 'credentialed' ? { cookie: 'session=test' } : {} });
		let early, before, response;
		try { early = await within(pending); before = await state(id); }
		finally { await release(id); response = await pending; }
		expect(early).toBe(true);
		expect(before).toEqual({ pulls: 0, cancelled: true });
		expect(response.status).toBe(200); expect(response.body.length).toBe(0);
		expect(response.headers['content-length']).toBe('123');
		expect(response.headers['transfer-encoding']).toBeUndefined();
	});
	it('GET still consumes the same gated body after release', async () => {
		const id = String(++nonce);
		const pending = read(server.httpUrl + '/response-framing?mode=head&id=' + id);
		await expect.poll(async () => (await state(id))?.pulls).toBe(1);
		await release(id);
		const response = await pending;
		expect(response.status).toBe(200); expect(response.body.equals(Buffer.alloc(123, 120))).toBe(true);
		expect(response.headers['content-length']).toBe('123');
	});
});
