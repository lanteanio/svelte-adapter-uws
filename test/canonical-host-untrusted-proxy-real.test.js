import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { requestWire } from './helpers/http-wire.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('canonical host redirects ignore proxy headers from untrusted peers', () => {
	let server;

	beforeAll(async () => {
		server = await startRealRuntime({
			variant: 'canonicalproxy',
			env: {
				ORIGIN: 'https://example.com',
				CANONICAL_HOST_ALIASES: 'www.example.com:8443',
				HOST_HEADER: 'x-site-host',
				PORT_HEADER: 'x-site-port',
				PROTOCOL_HEADER: 'x-site-proto',
				// Localhost is intentionally unlisted.
				TRUSTED_PROXIES: '192.0.2.1'
			}
		});
	}, 400000);

	afterAll(async () => {
		await server?.stop();
	});

	it('does not redirect on spoofed HOST_HEADER / PORT_HEADER / PROTOCOL_HEADER from an unlisted peer', async () => {
		const response = await requestWire(server.port, '/test.txt?keep=%2F', {
			host: 'example.com',
			headers: [
				['X-Site-Host', 'WWW.EXAMPLE.COM:3000'],
				['X-Site-Port', '8443'],
				['X-Site-Proto', 'https']
			]
		});
		expect(response.status).toBe(200);
		expect(response.headers.location).toBeUndefined();
	});

	it('ignores malformed spoofed proxy headers from an unlisted peer instead of returning 400', async () => {
		for (const headers of [
			[['X-Site-Host', 'www.example.com/path']],
			[['X-Site-Host', 'www.example.com'], ['X-Site-Port', '8443/path']],
			[['X-Site-Host', 'www.example.com'], ['X-Site-Port', '8443'], ['X-Site-Proto', 'javascript']]
		]) {
			const response = await requestWire(server.port, '/', { host: 'example.com', headers });
			expect(response.status).toBe(200);
			expect(response.headers.location).toBeUndefined();
		}
	});

	it('still redirects when the direct Host header itself matches a configured alias', async () => {
		const response = await requestWire(server.port, '/test.txt?keep=%2F', {
			host: 'WWW.EXAMPLE.COM:8443'
		});
		expect(response.status).toBe(308);
		expect(response.headers.location).toBe('https://example.com/test.txt?keep=%2F');
	});
});
