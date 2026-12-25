// Vite must apply the same fixed-ORIGIN authority as production at the actual
// auth and upgrade boundaries. Helper-only tests cannot prove the plugin passed
// `pinnedOrigin` into either call site.

import { describe, it, expect, afterEach } from 'vitest';
import { connect as http2Connect } from 'node:http2';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { devHostPolicy } from '../src/vite-dev-host.js';
import { APP_STATUS, bootViteDev } from './helpers/vite-dev.js';

const originalOrigin = process.env.ORIGIN;
const servers = [];
const clients = [];

afterEach(async () => {
	for (const ws of clients.splice(0)) {
		try { ws.terminate(); } catch { /* already closed */ }
	}
	for (const server of servers.splice(0).reverse()) await server.close();
	if (originalOrigin === undefined) delete process.env.ORIGIN;
	else process.env.ORIGIN = originalOrigin;
});

async function bootDev({ origin, handler = {}, ready, allowedHosts, h2 } = {}) {
	if (origin === undefined) delete process.env.ORIGIN;
	else process.env.ORIGIN = origin;
	const server = await bootViteDev({ pluginOptions: { allowedOrigins: 'same-origin' }, handler, ready, allowedHosts, h2 });
	servers.push(server);
	return server;
}

function postAuth(port, origin, host = 'attacker.example') {
	return new Promise((resolve, reject) => {
		const req = httpRequest({
		host: '127.0.0.1',
			port,
			path: '/__ws/auth',
			method: 'POST',
			headers: { host, origin, 'content-length': '0' }
		}, (res) => {
			res.resume();
			res.once('end', () => resolve(res.statusCode));
		});
		req.once('error', reject);
		req.end();
	});
}

function connect(port, { origin, host = 'attacker.example' } = {}) {
	return new Promise((resolve, reject) => {
		const headers = { host };
		if (origin !== undefined) headers.origin = origin;
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
		clients.push(ws);
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		ws.once('open', () => finish(101));
		ws.once('unexpected-response', (_req, res) => {
			res.resume();
			finish(res.statusCode);
		});
		ws.once('error', (err) => { if (!settled) reject(err); });
	});
}

describe('Vite dev Host policy', () => {
	it('accepts local, literal, configured and resolved additional names at DNS label boundaries', () => {
		const accepts = devHostPolicy({ server: { host: 'dev.team.test', allowedHosts: ['.project.test'] }, additionalAllowedHosts: ['console.team.test'] });
		for (const host of ['localhost:5173', 'LOCALHOST:5173', 'app.localhost', 'Foo.LOCALHOST:5173', '127.0.0.1:5173', '192.0.2.1', '[::1]:5173', 'dev.team.test', 'project.test', 'PROJECT.TEST', 'app.project.test', 'APP.Project.Test:5173', 'console.team.test']) {
			expect(accepts(host), host).toBe(true);
		}
		for (const host of [undefined, 'unlisted.test', 'otherproject.test', 'project.test.other', 'localhost.other']) {
			expect(accepts(host), host).toBe(false);
		}
		expect(devHostPolicy({ server: { origin: 'https://public.team.test:4443' } })('public.team.test:5173')).toBe(true);
		expect(devHostPolicy({ server: { allowedHosts: true } })('custom.test')).toBe(true);
	});

	it('normalizes incoming Host headers and configured DNS entries case-insensitively', () => {
		const exact = devHostPolicy({
			server: {
				host: 'Dev.Team.Test',
				origin: 'https://Public.Team.Test:4443',
				allowedHosts: ['Example.COM']
			},
			additionalAllowedHosts: ['Console.Team.Test']
		});
		for (const host of [
			'LOCALHOST',
			'LOCALHOST:5173',
			'LocalHost:8080',
			'Foo.LOCALHOST:5173',
			'a.B.LocalHost',
			'example.com',
			'Example.COM',
			'EXAMPLE.COM:5173',
			'DEV.TEAM.TEST:5173',
			'PUBLIC.TEAM.TEST:5173',
			'CONSOLE.TEAM.TEST:5173'
		]) {
			expect(exact(host), host).toBe(true);
		}
		for (const host of ['sub.example.com', 'evil-example.com', 'example.com.evil.test']) {
			expect(exact(host), host).toBe(false);
		}

		const wildcard = devHostPolicy({
			server: { allowedHosts: ['.Example.COM'] },
			additionalAllowedHosts: ['.Extra.Test']
		});
		for (const host of [
			'example.com',
			'Example.COM',
			'EXAMPLE.COM:5173',
			'app.example.com',
			'APP.Example.COM:5173',
			'a.b.EXAMPLE.com',
			'SUB.EXTRA.TEST:5173'
		]) {
			expect(wildcard(host), host).toBe(true);
		}
		for (const host of ['evil-example.com', 'EVIL-Example.COM:5173', 'example.com.evil.test', '.example.com', 'example.com.', 'app.example.com.']) {
			expect(wildcard(host), host).toBe(false);
		}

		// Unicode characters whose lower-case form folds to ASCII (U+212A Kelvin sign -> 'k',
		// U+017F long s -> 's') must not accidentally match ASCII hostnames.
		expect(devHostPolicy({ server: { allowedHosts: ['\u212A.test'] } })('k.test')).toBe(false);
		expect(devHostPolicy({ server: { allowedHosts: ['\u017F.test'] } })('s.test')).toBe(false);
	});

	it('handles IPv6 literals and rejects malformed or attack Host headers', () => {
		const accepts = devHostPolicy({ server: { allowedHosts: ['Example.COM', '.Example.ORG', '.', '..', ''] } });
		for (const host of ['[::1]', '[::1]:5173', '[FE80::1]', '[FE80::1]:5173', '[fe80::1]:5173', '[2001:DB8::1]:8080', '[::FFFF:127.0.0.1]:5173']) {
			expect(accepts(host), host).toBe(true);
		}
		for (const host of [
			undefined,
			'',
			' ',
			':5173',
			'.',
			'.localhost',
			'.LOCALHOST:5173',
			'.example.org',
			'a..b.localhost',
			'a..b.example.org',
			'evil..',
			'localhost.',
			'foo.localhost.',
			'example.com.',
			'evil.test.',
			'evil-example.org',
			'evil-localhost',
			'user@localhost:5173',
			'localhost@evil.test',
			'localhost/path',
			'localhost?query=1',
			'localhost#frag',
			'localhost\\path',
			'localhost:5173:8080',
			'example.com:abc',
			'[1:2:3]',
			'[:::]',
			'[::1',
			'[::1]extra',
			'[::1]:abc',
			'[fe80::1%25eth0]',
			'[]'
		]) {
			expect(accepts(host), String(host)).toBe(false);
		}

		const allowAll = devHostPolicy({ server: { allowedHosts: true } });
		for (const host of [undefined, '', ':5173', 'user@localhost', 'localhost/path', 'localhost?q', 'localhost#f', 'localhost\\path']) {
			expect(allowAll(host), String(host)).toBe(false);
		}
	});

	it('admits local and configured development hosts to authentication and upgrades', async () => {
		let authenticated = 0;
		let upgraded = 0;
		const { port } = await bootDev({ allowedHosts: ['.project.test'], handler: {
			authenticate() { authenticated++; },
			upgrade() { upgraded++; return {}; }
		} });
		for (const host of ['127.0.0.1', 'localhost', 'project.test', 'app.project.test']) {
			const origin = 'http://' + host;
			expect(await postAuth(port, origin, host), host).toBe(204);
			expect(await connect(port, { origin, host }), host).toBe(101);
		}
		expect(authenticated).toBe(4);
		expect(upgraded).toBe(4);
	});

	it('enforces a finite allowlist before running native-client authentication and upgrade hooks', async () => {
		let authenticated = 0;
		let upgraded = 0;
		const { h2Port, port } = await bootDev({ allowedHosts: ['first.team.test'], h2: true, handler: {
			authenticate() { authenticated++; },
			upgrade() { upgraded++; return {}; }
		} });
		// Native clients can omit Origin when the application handles the upgrade.
		// The separate HTTP/2 authority reaches the adapter's own auth gate.
		expect(await connect(port, { host: 'second.team.test' })).toBe(403);
		const session = http2Connect('http://127.0.0.1:' + h2Port);
		try {
			const stream = session.request({ ':method': 'POST', ':path': '/__ws/auth', ':authority': 'second.team.test', 'x-requested-with': 'XMLHttpRequest' });
			const headers = once(stream, 'response');
			stream.end();
			let body = '';
			for await (const chunk of stream) body += chunk;
			expect((await headers)[0][':status']).toBe(403);
			expect(body).toBe('Host not allowed');
		} finally { session.close(); }
		expect(authenticated).toBe(0);
		expect(upgraded).toBe(0);
	});

	it('answers a non-GET before invoking the application upgrade hook', async () => {
		let upgraded = 0;
		const { httpServer } = await bootDev({ handler: { upgrade() { upgraded++; return {}; } } });
		// Isolate the method gate at the native listener boundary.
		const responses = [];
		const socket = { on() {}, end(value) { responses.push(value); } };
		await Promise.all(httpServer.listeners('upgrade').map(listener => listener.call(httpServer,
			{ url: '/ws', method: 'HEAD', rawHeaders: [], headers: { host: 'localhost' } }, socket, Buffer.alloc(0))));
		expect(responses).toHaveLength(1);
		expect(responses[0]).toMatch(/^HTTP\/1\.1 405 .*\r\nAllow: GET\r\n/);
		expect(upgraded).toBe(0);
	});
});

describe('Vite fixed-origin parity', () => {
	it('uses ORIGIN rather than attacker-controlled Host on auth and upgrade', async () => {
		let authenticated = 0;
		const { port } = await bootDev({
			origin: 'https://pinned.example',
			handler: {
				authenticate() { authenticated++; },
				open() {}
			}
		});
		// Let the handler module's promise settle before exercising the boundary;
		// the separate race test below deliberately does the opposite.
		await new Promise((resolve) => setTimeout(resolve, 20));

		// This fixture permits every development Host. The pin still requires
		// the configured canonical origin at both application boundaries.
		expect(await postAuth(port, 'http://attacker.example')).toBe(403);
		expect(await connect(port, { origin: 'http://attacker.example' })).toBe(403);

		// The fixed deployment origin is authoritative even when Host disagrees.
		expect(await postAuth(port, 'https://pinned.example')).toBe(204);
		expect(await connect(port, { origin: 'https://pinned.example' })).toBe(101);
		expect(authenticated).toBe(1);
	});

	it('waits for the handler before deciding whether a missing Origin is allowed', async () => {
		let releaseLoad;
		const loading = new Promise((resolve) => { releaseLoad = resolve; });
		const { port } = await bootDev({
			origin: undefined,
			handler: { upgrade: () => ({ id: 'hook-authenticated' }) },
			ready: loading
		});

		const connecting = connect(port, { host: 'localhost', origin: undefined });
		setTimeout(releaseLoad, 20);
		// Production knows its static handler before it checks Origin and permits
		// an Origin-less native client when upgrade() performs authentication.
		// Dev previously observed an empty userHandlers object while the module
		// was still loading and returned 403 before the hook existed.
		expect(await connecting).toBe(101);
	});

	it('refuses a Host that is not an authority on auth, as production does', async () => {
		let ran = 0;
		const { port } = await bootDev({
			origin: undefined,
			handler: {
				authenticate() { ran++; }
			}
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		/** @param {string} host */
		const post = (host) => new Promise((resolve, reject) => {
			const req = httpRequest({
				host: '127.0.0.1',
				port,
				path: '/__ws/auth',
				method: 'POST',
				headers: { host, 'x-requested-with': 'XMLHttpRequest', 'content-length': '0' }
			}, (res) => {
				res.resume();
				res.once('end', () => resolve(res.statusCode));
			});
			req.once('error', reject);
			req.end();
		});

		// node's parser hands each of these on; the last one passes the
		// grammar and is refused by the URL parser.
		for (const host of ['a/other?', 'a#', 'a b', '[1:2:3]']) {
			expect(await post(host), JSON.stringify(host)).toBe(400);
		}
		expect(ran, 'the hook ran for a refused Host').toBe(0);
		expect(await post('127.0.0.1')).toBe(204);
		expect(ran).toBe(1);
	});

	it('builds the auth request on ORIGIN and reads no Host, as production does', async () => {
		/** @type {string[]} */
		const origins = [];
		const { port } = await bootDev({
			origin: 'https://pinned.example',
			handler: {
				authenticate({ request }) { origins.push(new URL(request.url).origin); }
			}
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		for (const host of ['127.0.0.1', 'attacker.example', 'a/other?']) {
			expect(await postAuth(port, 'https://pinned.example', host), host).toBe(204);
		}
		expect(origins).toEqual(['https://pinned.example', 'https://pinned.example', 'https://pinned.example']);
	});

	it('requires origin-form for requests before application routing', async () => {
		const { port } = await bootDev({ origin: 'https://pinned.example' });
		const send = (method, path) => new Promise((resolve, reject) => {
			const req = httpRequest({ host: '127.0.0.1', port, method, path }, (res) => {
				res.resume();
				res.once('end', () => resolve(res.statusCode));
			});
			req.once('error', reject);
			req.end();
		});
		// A checkout mounted at /app lets Vite resolve that URL as a module.
		// Use a route that reaches the application's middleware in containers too.
		const path = '/origin-form/page';
		expect(await send('OPTIONS', '*')).toBe(400);
		expect(await send('GET', `http://127.0.0.1:${port}${path}`)).toBe(400);
		expect(await send('OPTIONS', path)).toBe(204); // Vite's CORS preflight
		expect(await send('GET', path)).toBe(APP_STATUS);
	});

	it('refuses an absolute-form target on auth, which production never routes', async () => {
		// Concatenated onto the origin, `http://evil.example/__ws/auth` puts its
		// scheme into the host and its own host into the path
		// (`http://127.0.0.1http//evil.example/__ws/auth`).
		for (const origin of [undefined, 'https://pinned.example']) {
			let ran = 0;
			const { port } = await bootDev({
				origin,
				handler: { authenticate() { ran++; } }
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			const status = await new Promise((resolve, reject) => {
				const req = httpRequest({
					host: '127.0.0.1',
					port,
					path: 'http://evil.example/__ws/auth',
					method: 'POST',
					headers: { host: '127.0.0.1', 'x-requested-with': 'XMLHttpRequest', 'content-length': '0' }
				}, (res) => {
					res.resume();
					res.once('end', () => resolve(res.statusCode));
				});
				req.once('error', reject);
				req.end();
			});
			expect(status, String(origin)).toBe(400);
			expect(ran, String(origin)).toBe(0);
		}
	});
});

// A fresh Node process lets SvelteKit load the real fixture configuration and
// handler through Vite's module runner, including the resolved adapter metadata.
describe('Vite reads the adapter environment prefix', () => {
	it.each(['prefixed', 'bare-only'])('uses the real consolidated adapter config for %s ORIGIN', async (mode) => {
		const runner = fileURLToPath(new URL('./helpers/vite-env-prefix-runner.js', import.meta.url));
		const result = await new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [runner, mode], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
			let output = '';
			child.stdout.on('data', chunk => { output += chunk; });
			child.stderr.on('data', chunk => { output += chunk; });
			let timedOut = false;
			const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60000);
			child.once('error', error => { clearTimeout(timer); reject(error); });
			child.once('close', code => { clearTimeout(timer); resolve({ code, output, timedOut }); });
		});
		expect(result.timedOut, result.output).toBe(false);
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain('vite-env-prefix: ' + mode + ' passed');
	}, 65000);
});
