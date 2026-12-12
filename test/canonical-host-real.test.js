import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { hasUWS, startRealRuntime, EVAL_TIME_ENV } from './helpers/real-runtime.js';
import { requestWire } from './helpers/http-wire.js';

const describeUWS = hasUWS ? describe : describe.skip;
describeUWS('canonical hosts on the built HTTP runtime', () => {
	let server;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'canonicalhost', env: {
			ORIGIN: 'https://example.com',
			CANONICAL_HOST_ALIASES: ' www.example.com, WWW.EXAMPLE.COM, preview.example.com:8443 '
		} });
	}, 400000);
	afterAll(async () => { await server?.stop(); });

	it.each(['GET', 'HEAD', 'POST', 'PUT', 'DELETE'])('redirects %s before static, prerendered and SSR work', async (method) => {
		for (const target of ['/test.txt?x=%2F&x=two+words', '/prerendered/caf%C3%A9?raw=%2520', '/?keep=%2f']) {
			const response = await requestWire(server.port, target, { method, host: 'WWW.Example.COM' });
			expect(response.status, target).toBe(308);
			expect(response.headers.location, target).toBe('https://example.com' + target);
			expect(response.body).toBe('');
			expect(response.headers['content-length']).toBe('0');
		}
	});

	it('serves the canonical static and prerendered controls without a host redirect', async () => {
		for (const target of ['/test.txt', '/prerendered/caf%C3%A9']) {
			const response = await requestWire(server.port, target);
			expect(response.status, target).toBe(200);
			expect(response.headers.location, target).toBeUndefined();
			expect(response.body.length, target).toBeGreaterThan(0);
		}
	});

	it('matches only listed authorities and exact ports', async () => {
		for (const host of ['example.com', 'www.example.com:443', 'preview.example.com', 'www.example.com.evil', 'other.example.com', '127.0.0.1:' + server.port, 'container-name']) {
			const response = await requestWire(server.port, '/', { host });
			expect(response.status, host).toBe(200);
			expect(response.headers.location, host).toBeUndefined();
			expect(response.body, host).toContain('hello from ssr');
		}
		expect((await requestWire(server.port, '/', { host: 'preview.example.com:8443' })).status).toBe(308);
	});

	it('keeps configured liveness and readiness probes available even for an alias', async () => {
		for (const host of ['www.example.com', '127.0.0.1:' + server.port, 'container-name']) {
			for (const method of ['GET', 'HEAD']) {
				for (const target of ['/alive-canonical', '/ready-canonical']) {
					const response = await requestWire(server.port, target, { host, method });
					expect(response.status, host + target).toBe(200);
					expect(response.headers.location).toBeUndefined();
					if (method === 'HEAD') expect(response.body).toBe('');
				}
			}
		}
	});

	it('redirects an alias while the same canonical SSR request is still in flight', async () => {
		const target = '/slow-hold?ms=250';
		const started = globalThis.__slowHoldStarted ?? 0;
		const canonical = requestWire(server.port, target);
		try {
			await expect.poll(() => globalThis.__slowHoldStarted ?? 0).toBeGreaterThan(started);
			const alias = await requestWire(server.port, target, { host: 'www.example.com' });
			expect(alias.status).toBe(308);
			expect(alias.headers.location).toBe('https://example.com' + target);
		} finally {
			expect((await canonical).status).toBe(200);
		}
	});

	it('ignores unconfigured forwarding and refuses malformed inputs before redirecting', async () => {
		expect((await requestWire(server.port, '/', { headers: [['X-Forwarded-Host', 'www.example.com']] })).status).toBe(200);
		for (const options of [
			{ host: 'www.example.com', headers: [['Host', 'example.com']] },
			{ host: 'www.example.com/path' },
			{ host: 'www.example.com', headers: [['Transfer-Encoding', 'gzip']] },
			{ host: 'www.example.com', headers: [['Content-Length', '']] }
		]) expect((await requestWire(server.port, '/', options)).status).toBe(400);
		for (const target of ['/test.txt#fragment', '/?bad=#fragment']) {
			expect((await requestWire(server.port, target, { host: 'www.example.com' })).status).toBe(400);
		}
		expect((await requestWire(server.port, '/', { host: 'www.example.com', method: 'TRACE' })).status).toBe(405);
	});

	// A keep-alive exchange: the status, and whether the server closed the
	// connection within the window.
	function exchange(head, body = '', ms = 500) {
		return new Promise((resolve) => {
			let text = '';
			const socket = net.connect(server.port, '127.0.0.1', () => socket.write(head + body));
			const finish = (closed) => {
				clearTimeout(timer);
				socket.destroy();
				resolve({ status: Number(text.slice(9, 12)) || null, closed, text });
			};
			socket.on('data', (data) => { text += data.toString('latin1'); });
			socket.on('error', () => {});
			socket.once('close', () => finish(true));
			const timer = setTimeout(() => finish(false), ms);
		});
	}

	// Nothing reads a body behind these answers: one still coming is read and
	// discarded first, within the drain limit, and the connection kept. Past
	// that limit the answer goes out at once and closes the connection.
	it.each([
		['the alias redirect', 'POST /form HTTP/1.1\r\nHost: www.example.com\r\n', 308],
		['the alias method refusal', 'TRACE / HTTP/1.1\r\nHost: www.example.com\r\n', 405],
		// A slash is refused by uWS itself since 20.72. A backslash still
		// reaches the adapter's Host grammar and exercises its body drain.
		['the Host refusal', 'POST / HTTP/1.1\r\nHost: www.example.com\\path\r\n', 400],
		['the port refusal', 'POST / HTTP/1.1\r\nHost: www.example.com:99999\r\n', 400],
		['the repeated header refusal', 'POST / HTTP/1.1\r\nHost: www.example.com\r\nOrigin: http://a.test\r\nOrigin: http://b.test\r\n', 400]
	])('answers %s once a body still coming has arrived', async (_case, head, status) => {
		for (const [framing, body, rest] of [['Transfer-Encoding: chunked\r\n', '5\r\nhello\r\n', '0\r\n\r\n'], ['Content-Length: 10\r\n', 'hello', 'world']]) {
			const partial = await exchange(head + framing + '\r\n', body);
			expect(partial.status, framing).toBe(null);
			const withBody = await exchange(head + framing + '\r\n', body + rest);
			expect(withBody.status, framing).toBe(status);
			expect(withBody.text, framing).not.toMatch(/\r\nconnection: close\r\n/i);
			expect(withBody.closed, framing).toBe(false);
		}
		const without = await exchange(head + '\r\n');
		expect(without.status).toBe(status);
		expect(without.text).not.toMatch(/\r\nconnection: close\r\n/i);
		expect(without.closed).toBe(false);
		const past = await exchange(head + `Content-Length: ${8 * 1024 * 1024 + 1}\r\n\r\n`);
		expect(past.status).toBe(status);
		expect(past.closed).toBe(true);
	});

	// A refusal for ambiguous framing waits for the check phase, so a request
	// pipelined behind it in the same read is never dispatched. The repeated
	// Content-Length is refused by the canonical-host door itself; an unknown
	// coding is refused earlier, by the route wrapper every route has, and the
	// alias host does not change that.
	it.each([
		['a repeated Content-Length, at the canonical-host door', 'Content-Length: 0\r\nContent-Length: 0\r\n', ''],
		['an unknown coding, at the route wrapper ahead of it', 'Transfer-Encoding: xchunked\r\n', '0\r\n\r\n']
	])('never serves a request pipelined behind %s on an alias', async (_case, framing, body) => {
		const renders = async () => Number((await requestWire(server.port, '/big-shared?renders=1')).body);
		const before = await renders();
		const follower = 'GET /big-shared?kb=64&after=10 HTTP/1.1\r\nHost: example.com\r\n\r\n';
		const result = await exchange('GET / HTTP/1.1\r\nHost: www.example.com\r\n' + framing + '\r\n', body + follower, 1000);
		expect(result.closed, result.text.slice(0, 200)).toBe(true);
		expect(result.text).not.toMatch(/HTTP\/1\.1 200/);
		expect(await renders(), 'the follower never ran application code').toBe(before);
	});

	it.each([
		[undefined, 'www.example.com'], ['https://user@example.com', 'www.example.com'],
		['https://example.com/path', 'www.example.com'], ['https://example.com?query', 'www.example.com'],
		['https://example.com#fragment', 'www.example.com'], ['ftp://example.com', 'www.example.com'],
		['https://example.com', 'www.example.com/path'], ['https://example.com', 'user@www.example.com'],
		['https://example.com', 'www.example.com:99999'], ['https://example.com', 'www.example.com:'],
		['https://example.com', 'www.example.com,'], ['https://example.com', 'example.com'],
		['https://example.com', 'example.com:443']
	])('rejects an invalid redirect configuration before starting: %s / %s', (origin, aliases) => {
		const env = { ...process.env };
		for (const key of EVAL_TIME_ENV) delete env[key];
		if (origin !== undefined) env.ORIGIN = origin;
		env.CANONICAL_HOST_ALIASES = aliases;
		const config = pathToFileURL(resolve('test/fixture/build-canonical-host/handler/config.js')).href;
		const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(config) + ')'], { env, encoding: 'utf8', timeout: 10000 });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/CANONICAL_HOST_ALIASES|Invalid ORIGIN/);
	});
});
