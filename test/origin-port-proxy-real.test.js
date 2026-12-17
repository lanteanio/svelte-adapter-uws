import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { hasUWS, rawUpgrade, startRealRuntime } from './helpers/real-runtime.js';

(hasUWS ? describe : describe.skip)('forwarded ports at the built origin boundary', () => {
	let server;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'originproxy', env: {
			ORIGIN: undefined, HOST_HEADER: 'x-forwarded-host',
			PORT_HEADER: 'x-forwarded-port', PROTOCOL_HEADER: 'x-forwarded-proto'
		} });
	}, 400000);
	afterAll(async () => { await server?.stop(); });

	function postAuth(headers) {
		return new Promise((resolve, reject) => {
			const req = request(server.httpUrl + '/__ws/auth', { method: 'POST', headers: {
				...headers, 'content-length': '0', 'x-auth-echo': '1'
			} }, response => {
				let body = '';
				response.on('data', chunk => { body += chunk; });
				response.on('end', () => resolve({ status: response.statusCode, body }));
				response.on('error', reject);
			});
			req.setTimeout(5000, () => req.destroy(new Error('auth response timed out')));
			req.on('error', reject);
			req.end();
		});
	}

	it.each([['http', '3000:80'], ['https', '3000:443']])('refuses a malformed port before %s upgrade and auth', async (scheme, port) => {
		const headers = { 'x-forwarded-host': 'example.com', 'x-forwarded-proto': scheme,
			'x-forwarded-port': port, origin: `${scheme}://example.com:3000` };
		expect((await rawUpgrade(server.port, headers)).status).toBe('403');
		expect((await postAuth(headers)).status).toBe(403);
	});

	it.each([['scheme %68ttps', '%68ttps', '443'], ['port 65536', 'https', '65536']])('refuses forwarded %s on every lane', async (_, scheme, port) => {
		const headers = { 'x-forwarded-host': 'example.com', 'x-forwarded-proto': scheme,
			'x-forwarded-port': port, origin: 'https://example.com' };
		expect((await rawUpgrade(server.port, headers)).status).toBe('403');
		expect((await postAuth(headers)).status).toBe(403);
		const page = await fetch(server.httpUrl + '/', { headers });
		expect(page.status).toBe(400);
		await page.text();
	});

	it.each([
		['HTTPS', 'example.com', '443'], ['hTtP', 'example.com', '80'],
		['http', 'example.com', '000'], ['https', '[::1]', '00065535'],
		['http', 'example.com', '8080'], ['https', 'example.com', '4433'],
		['http', '[2001:80::1]', '80'], ['https', '[2001:443::1]', '443']
	])('preserves %s host %s with forwarded port %s', async (scheme, host, port) => {
		const origin = new URL(`${scheme}://${host}:${port}`).origin;
		const headers = { 'x-forwarded-host': host, 'x-forwarded-proto': scheme,
			'x-forwarded-port': port, origin };
		expect((await rawUpgrade(server.port, headers)).status).toBe('101');
		const page = await fetch(server.httpUrl + '/', { headers });
		expect(page.status).toBe(200);
		await page.text();
		const auth = await postAuth(headers);
		expect(auth.status).toBe(200);
		expect(new URL(JSON.parse(auth.body).requestUrl).origin).toBe(origin);
	});
});
