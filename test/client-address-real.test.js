// One client is one address wherever the app reads it: SSR
// `event.getClientAddress()`, the authenticate event, the upgrade context and
// the userData a message hook reads all report the same string, on the built
// runtime, on createTestServer and under `vite dev`.
//
// The listener is dual-stack (`::`), the bind the README documents for IPv6.
// An IPv4 client reaches it as an IPv4-mapped IPv6 address, which uWS prints
// as `0000:0000:0000:0000:0000:ffff:7f00:0001` and Node as `::ffff:127.0.0.1`;
// every surface must report `127.0.0.1`. An IPv6 client must read `::1`, not
// the expanded text uWS prints for it.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import net from 'node:net';
import { once } from 'node:events';
import { connect as http2Connect } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';
import * as hooks from './fixture/src/hooks.ws.client-address.js';

const describeUWS = hasUWS ? describe : describe.skip;

/**
 * Which loopback clients this machine can point at a dual-stack listener.
 * @returns {Promise<{ ipv4: boolean, ipv6: boolean }>}
 */
async function probeDualStack() {
	const server = net.createServer((socket) => socket.destroy());
	try {
		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '::', () => resolve(undefined));
		});
	} catch {
		return { ipv4: false, ipv6: false };
	}
	const { port } = /** @type {net.AddressInfo} */ (server.address());
	/** @param {string} host */
	const reach = (host) => new Promise((resolve) => {
		const socket = net.connect(port, host);
		socket.once('connect', () => { socket.destroy(); resolve(true); });
		socket.once('error', () => resolve(false));
	});
	const result = { ipv4: await reach('127.0.0.1'), ipv6: await reach('::1') };
	await new Promise((resolve) => server.close(() => resolve(undefined)));
	return result;
}

const loopback = await probeDualStack();

/** Each client this machine can open, and the address every surface must report for it. */
const CLIENTS = [
	...(loopback.ipv4 ? [{ host: '127.0.0.1', authority: '127.0.0.1', expected: '127.0.0.1' }] : []),
	...(loopback.ipv6 ? [{ host: '::1', authority: '[::1]', expected: '::1' }] : [])
];

// A machine without a dual-stack listener has nothing to compare. Skip
// visibly rather than pass with no client.
const describeDualStack = CLIENTS.length > 0 ? describe : describe.skip;

/**
 * What the upgrade context and userData said for one WebSocket client.
 * @param {string} url
 * @param {import('ws').ClientOptions} [options]
 * @returns {Promise<{ upgrade: string, userData: string }>}
 */
async function webSocketAddresses(url, options) {
	const ws = new WebSocket(url, options);
	ws.on('error', () => {});
	try {
		await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
		const reply = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('no address reply')), 5000);
			ws.on('message', (data) => {
				let parsed;
				try { parsed = JSON.parse(String(data)); } catch { return; }
				if (parsed && typeof parsed === 'object' && 'upgradeAddress' in parsed) {
					clearTimeout(timer);
					resolve(parsed);
				}
			});
		});
		ws.send('addresses');
		const { upgradeAddress, userDataAddress } = /** @type {any} */ (await reply);
		return { upgrade: upgradeAddress, userData: userDataAddress };
	} finally {
		ws.terminate();
	}
}

/**
 * The authenticate event's two readings for one client.
 * @param {string} origin
 * @returns {Promise<{ authenticate: string, authenticateGetClientAddress: string }>}
 */
async function authenticateAddresses(origin) {
	const res = await fetch(origin + '/__ws/auth', {
		method: 'POST',
		headers: { 'x-requested-with': 'XMLHttpRequest' },
		signal: AbortSignal.timeout(5000)
	});
	expect(res.status).toBe(200);
	const body = await res.json();
	return { authenticate: body.remoteAddress, authenticateGetClientAddress: body.clientAddress };
}

/**
 * What SSR `getClientAddress()` answered for one client.
 * @param {string} origin
 * @returns {Promise<string>}
 */
async function ssrAddress(origin) {
	const res = await fetch(origin + '/client-address', { signal: AbortSignal.timeout(5000) });
	const body = await res.json();
	expect(res.status, JSON.stringify(body)).toBe(200);
	return body.address;
}

/** @param {string} expected */
const everySurface = (expected) => ({
	ssr: expected,
	authenticate: expected,
	authenticateGetClientAddress: expected,
	upgrade: expected,
	userData: expected
});

describeUWS('the built runtime on a dual-stack listener', () => {
	/** @type {Awaited<ReturnType<typeof startRealRuntime>> | null} */
	let server = null;
	beforeAll(async () => {
		if (CLIENTS.length === 0) return;
		// The runtime has to choose its own port: one that is free on 127.0.0.1
		// can still be taken on ::1.
		const probe = vi.spyOn(net.Server.prototype, 'listen');
		try {
			server = await startRealRuntime({ variant: 'clientaddress', host: '::' });
			expect(probe).not.toHaveBeenCalled();
		} finally {
			probe.mockRestore();
		}
	}, 400000);
	afterAll(async () => { await server?.stop(); });

	describeDualStack('reports one address per client', () => {
		for (const client of CLIENTS) {
			it(`answers ${client.expected} for a client at ${client.host} on SSR, authenticate, upgrade and userData`, async () => {
				const origin = `http://${client.authority}:${server.port}`;
				expect({
					ssr: await ssrAddress(origin),
					...(await authenticateAddresses(origin)),
					...(await webSocketAddresses(`ws://${client.authority}:${server.port}/ws`))
				}).toEqual(everySurface(client.expected));
			});
		}
	});
});

describeUWS('createTestServer on a dual-stack listener', () => {
	/** @type {any} */
	let server = null;
	beforeAll(async () => {
		if (CLIENTS.length === 0) return;
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ host: '::', handler: { upgrade: hooks.upgrade, message: hooks.message } });
	});
	afterAll(async () => { await server?.close(); });

	describeDualStack('reports one address per client', () => {
		for (const client of CLIENTS) {
			it(`answers ${client.expected} for a client at ${client.host} on upgrade and userData`, async () => {
				expect(await webSocketAddresses(`ws://${client.authority}:${server.port}/ws`))
					.toEqual({ upgrade: client.expected, userData: client.expected });
			});
		}
	});
});

/**
 * Stands where SvelteKit's dev middleware stands and answers what its dev
 * server hands the app as `getClientAddress()`: `req.socket.remoteAddress`.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function kitDevClientAddress(req, res) {
	req.resume();
	res.setHeader('content-type', 'application/json');
	res.end(JSON.stringify({ address: req.socket.remoteAddress }));
}

const devHandler = { authenticate: hooks.authenticate, upgrade: hooks.upgrade, message: hooks.message };

describeDualStack('vite dev on a dual-stack listener', () => {
	/** @type {Awaited<ReturnType<typeof bootViteDev>> | null} */
	let dev = null;
	beforeAll(async () => {
		dev = await bootViteDev({ host: '::', handler: devHandler, pluginOptions: { allowedOrigins: '*' }, app: kitDevClientAddress });
	}, 120000);
	afterAll(async () => { await dev?.close(); });

	for (const client of CLIENTS) {
		it(`answers ${client.expected} for a client at ${client.host} on SSR, authenticate, upgrade and userData`, async () => {
			const origin = `http://${client.authority}:${dev.port}`;
			expect({
				ssr: await ssrAddress(origin),
				...(await authenticateAddresses(origin)),
				...(await webSocketAddresses(`ws://${client.authority}:${dev.port}/ws`))
			}).toEqual(everySurface(client.expected));
		});
	}
});

/**
 * One request over HTTP/2 on TLS, answered as text.
 * @param {number} port
 * @param {Record<string, string>} headers
 * @param {string} ca
 * @returns {Promise<{ status: number, body: string }>}
 */
function h2Request(port, headers, ca) {
	return new Promise((resolve, reject) => {
		const session = http2Connect(`https://127.0.0.1:${port}`, { ca });
		session.once('error', reject);
		const stream = session.request(headers);
		let status = 0;
		let body = '';
		stream.setEncoding('utf8');
		stream.once('response', (head) => { status = Number(head[':status']); });
		stream.on('data', (chunk) => { body += chunk; });
		stream.once('end', () => { session.close(); resolve({ status, body }); });
		stream.once('error', reject);
		stream.end();
	});
}

/**
 * The authenticate POST over HTTP/1.1 on TLS.
 * @param {number} port
 * @param {string} ca
 * @returns {Promise<{ status: number, body: string }>}
 */
function tlsAuthenticate(port, ca) {
	return new Promise((resolve, reject) => {
		const req = httpsRequest({
			host: '127.0.0.1',
			port,
			path: '/__ws/auth',
			method: 'POST',
			ca,
			headers: { 'x-requested-with': 'XMLHttpRequest', 'content-length': '0' }
		}, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => { body += chunk; });
			res.once('end', () => resolve({ status: res.statusCode ?? 0, body }));
		});
		req.once('error', reject);
		req.end();
	});
}

const openssl = findOpenssl();

// Under `server.https` Vite serves through `http2.createSecureServer` with
// HTTP/1.1 allowed: SvelteKit's dev middleware gets an HTTP/2 compatibility
// request, the authenticate POST and the WebSocket arrive over HTTP/1.1, all
// on the TLS socket rather than the raw one. CI provides openssl.
(loopback.ipv4 && (openssl !== null || process.env.CI === 'true') ? describe : describe.skip)('vite dev under server.https on a dual-stack listener', () => {
	/** @type {Awaited<ReturnType<typeof bootViteDev>> | null} */
	let dev = null;
	/** @type {string} */
	let ca;
	/** @type {string | undefined} */
	let dir;
	beforeAll(async () => {
		if (openssl === null) throw new Error('the server.https case needs openssl, which CI must provide');
		dir = mkdtempSync(join(tmpdir(), 'uws-client-address-tls-'));
		const tls = loopbackCertificate(openssl, dir);
		ca = tls.cert;
		dev = await bootViteDev({ host: '::', tls, handler: devHandler, pluginOptions: { allowedOrigins: '*' }, app: kitDevClientAddress });
	}, 120000);
	afterAll(async () => {
		await dev?.close();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	});

	it('answers 127.0.0.1 for an IPv4 client on SSR over HTTP/2, authenticate, upgrade and userData', async () => {
		const ssr = await h2Request(dev.port, { ':method': 'GET', ':path': '/client-address', ':authority': `127.0.0.1:${dev.port}` }, ca);
		expect(ssr.status, ssr.body).toBe(200);
		const auth = await tlsAuthenticate(dev.port, ca);
		expect(auth.status, auth.body).toBe(200);
		const authBody = JSON.parse(auth.body);
		expect({
			ssr: JSON.parse(ssr.body).address,
			authenticate: authBody.remoteAddress,
			authenticateGetClientAddress: authBody.clientAddress,
			...(await webSocketAddresses(`wss://127.0.0.1:${dev.port}/ws`, { ca }))
		}).toEqual(everySurface('127.0.0.1'));
	});
});
