import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import net from 'node:net';
import { hasUWS, rawUpgrade, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('hardened Origin and /__ws/auth CSRF validation on the built runtime', () => {
	let server;

	beforeAll(async () => {
		server = await startRealRuntime({
			variant: 'originproxy',
			env: {
				ORIGIN: undefined,
				HOST_HEADER: 'x-forwarded-host',
				PORT_HEADER: 'x-forwarded-port',
				PROTOCOL_HEADER: 'x-forwarded-proto',
				// No TRUSTED_PROXIES: single-proxy deployment keeps forwarding headers active.
				TRUSTED_PROXIES: undefined
			}
		});
	}, 400000);

	afterAll(async () => {
		await server?.stop();
	});

	function postAuth(headers, runtime = server) {
		return new Promise((resolve, reject) => {
			const req = request(runtime.httpUrl + '/__ws/auth', {
				method: 'POST',
				headers: {
					...headers,
					'content-length': '0',
					'x-auth-echo': '1'
				}
			}, (response) => {
				let body = '';
				response.on('data', (chunk) => { body += chunk; });
				response.on('end', () => resolve({ status: response.statusCode, body }));
				response.on('error', reject);
			});
			req.setTimeout(5000, () => req.destroy(new Error('auth response timed out')));
			req.on('error', reject);
			req.end();
		});
	}

	it('rejects /__ws/auth when x-requested-with is paired with a cross-origin Origin or Sec-Fetch-Site: cross-site', async () => {
		expect((await postAuth({
			'x-forwarded-host': 'app.example',
			'x-forwarded-proto': 'https',
			origin: 'https://evil.example',
			'x-requested-with': 'XMLHttpRequest'
		})).status).toBe(403);

		expect((await postAuth({
			'x-forwarded-host': 'app.example',
			'x-forwarded-proto': 'https',
			'sec-fetch-site': 'cross-site',
			'x-requested-with': 'XMLHttpRequest'
		})).status).toBe(403);

		expect((await postAuth({
			'x-forwarded-host': 'app.example',
			'x-forwarded-proto': 'https',
			origin: 'https://app.example',
			'sec-fetch-site': 'cross-site',
			'x-requested-with': 'XMLHttpRequest'
		})).status).toBe(403);

		expect((await postAuth({
			'x-forwarded-host': 'app.example',
			'x-forwarded-proto': 'https',
			'sec-fetch-site': 'same-site',
			'x-requested-with': 'XMLHttpRequest'
		})).status).toBe(403);
	});

	it.each([
		'blob:https://app.example/1234',
		'https://user:pass@app.example',
		'https://app.example/',
		'https://app.example/evil',
		'https://app.example?q=1',
		'https://app.example#frag',
		'https://app.example:443'
	])('rejects non-serialized Origin %j on both /__ws/auth and WS upgrade', async (badOrigin) => {
		const headers = {
			'x-forwarded-host': 'app.example',
			'x-forwarded-proto': 'https',
			origin: badOrigin,
			'x-requested-with': 'XMLHttpRequest'
		};
		expect((await postAuth(headers)).status).toBe(403);
		expect((await rawUpgrade(server.port, headers)).status).toBe('403');
	});

	function rawUpgradeWithHost(host, origin) {
		return new Promise((resolve, reject) => {
			let raw = '';
			const sock = net.connect(server.port, '127.0.0.1', () => {
				sock.write([
					'GET /ws HTTP/1.1',
					`Host: ${host}`,
					'Upgrade: websocket',
					'Connection: Upgrade',
					'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
					'Sec-WebSocket-Version: 13',
					`Origin: ${origin}`,
					'', ''
				].join('\r\n'));
			});
			sock.setTimeout(5000, () => { sock.destroy(); reject(new Error('upgrade timed out')); });
			sock.on('data', (chunk) => {
				raw += chunk.toString('latin1');
				if (raw.includes('\r\n\r\n')) {
					sock.destroy();
					resolve(raw.split('\r\n')[0].split(' ')[1]);
				}
			});
			sock.on('error', reject);
		});
	}

	it('accepts uppercase Host / X-Forwarded-Host and uppercase X-Forwarded-Proto on WS upgrade', async () => {
		const upgrade = await rawUpgrade(server.port, {
			'x-forwarded-host': 'APP.EXAMPLE:443',
			'x-forwarded-proto': 'HTTPS',
			origin: 'https://app.example'
		});
		expect(upgrade.status).toBe('101');

		expect(await rawUpgradeWithHost('APP.EXAMPLE', 'http://app.example')).toBe('101');
	});

	it('accepts a non-browser auth POST without origin hints only under the wildcard policy', async () => {
		const wildcard = await startRealRuntime({ variant: 'default' });
		try {
			const result = await postAuth({}, wildcard);
			expect(result.status).toBe(200);
			const { headerNames } = JSON.parse(result.body);
			for (const header of ['origin', 'sec-fetch-site', 'x-requested-with']) {
				expect(headerNames).not.toContain(header);
			}
			expect((await postAuth({})).status).toBe(403);
		} finally {
			await wildcard.stop();
		}
	}, 400000);

	it('accepts /__ws/auth with matching Origin and Sec-Fetch-Site: same-origin', async () => {
		const ok = await postAuth({
			'x-forwarded-host': 'APP.EXAMPLE',
			'x-forwarded-proto': 'https',
			origin: 'https://app.example',
			'sec-fetch-site': 'same-origin',
			'x-requested-with': 'XMLHttpRequest'
		});
		expect(ok.status).toBe(200);
		expect(new URL(JSON.parse(ok.body).requestUrl).origin).toBe('https://app.example');
	});
});
