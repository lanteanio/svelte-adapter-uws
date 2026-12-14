import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { APP_STATUS, bootViteDev, nodeBuiltins } from './helpers/vite-dev.js';
import uws from '../src/vite.js';

const describeUWS = hasUWS ? describe : describe.skip;

/**
 * Send a raw HTTP/1.1 payload over TCP and collect the status line, headers, and body.
 *
 * @param {number} port
 * @param {string | Buffer} request
 * @returns {Promise<{ status: number, raw: string, headers: string, body: string }>}
 */
function rawExchange(port, request) {
	return new Promise((resolve, reject) => {
		/** @type {Buffer[]} */
		const chunks = [];
		const socket = connect(port, '127.0.0.1', () => socket.write(request));
		socket.setTimeout(10_000, () => {
			socket.destroy();
			reject(new Error('No response within 10s'));
		});
		socket.on('data', (chunk) => chunks.push(chunk));
		socket.on('error', reject);
		socket.on('close', () => {
			const raw = Buffer.concat(chunks).toString('latin1');
			const sep = raw.indexOf('\r\n\r\n');
			const headers = sep === -1 ? raw : raw.slice(0, sep);
			const body = sep === -1 ? '' : raw.slice(sep + 4);
			const status = parseInt(raw.split(' ')[1], 10);
			resolve({ status, raw, headers, body });
		});
	});
}

/**
 * Build a minimal synthetic uWS request/response pair for exercising `handleRequest`
 * directly with non-origin-form targets (such as `pathname === '*'`).
 *
 * @param {{ method?: string, url: string, query?: string, headers?: Record<string, string> }} input
 */
function createMockUwsExchange({ method = 'options', url, query = '', headers = {} }) {
	/** @type {Record<string, string>} */
	const lowerHeaders = {};
	for (const [k, v] of Object.entries(headers)) lowerHeaders[k.toLowerCase()] = v;

	let status = '';
	/** @type {Array<[string, string]>} */
	const writtenHeaders = [];
	/** @type {string | null} */
	let endedBody = null;
	/** @type {boolean | undefined} */
	let closedFlag;
	let ended = false;
	let abortedHandlerInstalled = false;
	let remoteAddressCalled = false;
	/** @type {((chunk: ArrayBuffer, isLast: boolean) => void) | null} */
	let dataHandler = null;

	const res = {
		/** @param {() => void} fn */
		cork(fn) {
			fn();
			return res;
		},
		/** @param {string} value */
		writeStatus(value) {
			status = value;
			return res;
		},
		/** @param {string} key @param {string} value */
		writeHeader(key, value) {
			writtenHeaders.push([key, value]);
			return res;
		},
		/** @param {string} [body] @param {boolean} [closeConnection] */
		end(body = '', closeConnection = false) {
			ended = true;
			endedBody = body;
			closedFlag = closeConnection;
			return res;
		},
		/** @param {number} [_length] @param {boolean} [closeConnection] */
		endWithoutBody(_length = 0, closeConnection = false) {
			ended = true;
			endedBody = '';
			closedFlag = closeConnection;
			return res;
		},
		/** @param {() => void} _cb */
		onAborted(_cb) {
			abortedHandlerInstalled = true;
			return res;
		},
		/** @param {(chunk: ArrayBuffer, isLast: boolean) => void} cb */
		onData(cb) {
			dataHandler = cb;
			return res;
		},
		close() {
			closedFlag = true;
			return res;
		},
		getRemoteAddressAsText() {
			remoteAddressCalled = true;
			return new TextEncoder().encode('127.0.0.1').buffer;
		}
	};

	const req = {
		getMethod() {
			return method;
		},
		getUrl() {
			return url;
		},
		getQuery() {
			return query;
		},
		/** @param {string} name */
		getHeader(name) {
			return lowerHeaders[name.toLowerCase()] ?? '';
		},
		/** @param {(key: string, value: string) => void} cb */
		forEach(cb) {
			for (const [k, v] of Object.entries(lowerHeaders)) cb(k, v);
		}
	};

	return {
		req,
		res,
		get status() { return status; },
		get writtenHeaders() { return writtenHeaders; },
		get body() { return endedBody; },
		get closed() { return closedFlag; },
		get ended() { return ended; },
		get abortedHandlerInstalled() { return abortedHandlerInstalled; },
		get remoteAddressCalled() { return remoteAddressCalled; },
		get dataHandler() { return dataHandler; }
	};
}

describe('production catch-all handler non-slash target refusal', () => {
	/** @type {(res: any, req: any) => void} */
	let handleRequest;
	/** @type {{ inFlightCount: number }} */
	let counters;

	beforeAll(async () => {
		expect(buildFixtureOnce(), 'fixture build must succeed for this test').toBe(true);
		({ handleRequest } = await import('./fixture/build/handler/request.js'));
		({ counters } = await import('./fixture/build/handler/state.js'));
	}, 400_000);

	it.each([
		['asterisk-form', '*'],
		['empty target', ''],
		['relative target', 'relative'],
		['absolute-form', 'http://evil.example/foo']
	])('refuses %s (%j) with 400 Bad Request and zero SSR dispatch', (_label, target) => {
		const beforeInFlight = counters.inFlightCount;
		const exchange = createMockUwsExchange({ method: 'options', url: target });
		handleRequest(exchange.res, exchange.req);

		expect(exchange.ended).toBe(true);
		expect(exchange.status).toBe('400 Bad Request');
		expect(exchange.body).toBe('Bad Request');
		expect(exchange.closed).toBe(false);
		expect(exchange.writtenHeaders).toContainEqual(['content-type', 'text/plain']);
		expect(exchange.remoteAddressCalled).toBe(false);
		expect(exchange.abortedHandlerInstalled).toBe(false);
		expect(counters.inFlightCount).toBe(beforeInFlight);
	});

	it('drains a declared body on OPTIONS * within the drain limit before answering 400', () => {
		const beforeInFlight = counters.inFlightCount;
		const exchange = createMockUwsExchange({
			method: 'options',
			url: '*',
			headers: { 'content-length': '5' }
		});
		handleRequest(exchange.res, exchange.req);

		expect(exchange.ended).toBe(false);
		expect(typeof exchange.dataHandler).toBe('function');
		expect(exchange.remoteAddressCalled).toBe(false);
		expect(counters.inFlightCount).toBe(beforeInFlight);

		// Partial chunk: response stays held until the body finishes.
		exchange.dataHandler?.(new Uint8Array([104, 101]).buffer, false);
		expect(exchange.ended).toBe(false);

		// Final chunk: drains complete, answers 400 without closing.
		exchange.dataHandler?.(new Uint8Array([108, 108, 111]).buffer, true);
		expect(exchange.ended).toBe(true);
		expect(exchange.status).toBe('400 Bad Request');
		expect(exchange.body).toBe('Bad Request');
		expect(exchange.closed).toBe(false);
		expect(exchange.remoteAddressCalled).toBe(false);
		expect(counters.inFlightCount).toBe(beforeInFlight);
	});

	it('closes immediately with 400 when OPTIONS * declares a body past the 8 MiB drain limit', () => {
		const beforeInFlight = counters.inFlightCount;
		const exchange = createMockUwsExchange({
			method: 'options',
			url: '*',
			headers: { 'content-length': String(8 * 1024 * 1024 + 1) }
		});
		handleRequest(exchange.res, exchange.req);

		expect(exchange.ended).toBe(true);
		expect(exchange.status).toBe('400 Bad Request');
		expect(exchange.body).toBe('Bad Request');
		expect(exchange.closed).toBe(true);
		expect(exchange.dataHandler).toBeNull();
		expect(exchange.remoteAddressCalled).toBe(false);
		expect(counters.inFlightCount).toBe(beforeInFlight);
	});

	it('drains a chunked body on OPTIONS * before answering 400', () => {
		const beforeInFlight = counters.inFlightCount;
		const exchange = createMockUwsExchange({
			method: 'options',
			url: '*',
			headers: { 'transfer-encoding': 'chunked' }
		});
		handleRequest(exchange.res, exchange.req);

		expect(exchange.ended).toBe(false);
		expect(typeof exchange.dataHandler).toBe('function');

		exchange.dataHandler?.(new Uint8Array(0).buffer, true);
		expect(exchange.ended).toBe(true);
		expect(exchange.status).toBe('400 Bad Request');
		expect(exchange.body).toBe('Bad Request');
		expect(exchange.closed).toBe(false);
		expect(counters.inFlightCount).toBe(beforeInFlight);
	});
});

describeUWS('real production runtime raw-socket OPTIONS * refusal', () => {
	/** @type {Awaited<ReturnType<typeof startRealRuntime>>} */
	let server;

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
	}, 400_000);

	afterAll(async () => {
		await server?.stop();
	});

	it('refuses OPTIONS * HTTP/1.1 without dispatching to SSR', async () => {
		const res = await rawExchange(
			server.port,
			`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`
		);
		expect(res.status).toBe(400);
		expect(res.body).toBe('Bad Request');
		expect(res.body).not.toContain('hello from ssr');
	});

	it('refuses OPTIONS * HTTP/1.1 carrying a Content-Length body without dispatching to SSR', async () => {
		const res = await rawExchange(
			server.port,
			`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`
		);
		expect(res.status).toBe(400);
		expect(res.body).toBe('Bad Request');
		expect(res.body).not.toContain('hello from ssr');

		// Verify the server stays healthy and serves normal requests cleanly afterwards.
		const followUp = await rawExchange(
			server.port,
			`GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`
		);
		expect(followUp.status).toBe(200);
		expect(followUp.body).toContain('hello from ssr');
	});

	it('matches production OPTIONS * 400 refusal on createTestServer', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const testServer = await createTestServer({ handler: {} });
		try {
			const plain = await rawExchange(
				testServer.port,
				`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${testServer.port}\r\nConnection: close\r\n\r\n`
			);
			expect(plain.status).toBe(400);
			expect(plain.body).toBe('Bad Request');

			const withBody = await rawExchange(
				testServer.port,
				`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${testServer.port}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`
			);
			expect(withBody.status).toBe(400);
			expect(withBody.body).toBe('Bad Request');

			// Verify body drain preserves keep-alive on createTestServer by sending a
			// second request over the same TCP socket after OPTIONS * with a body.
			const keepAliveRes = await rawExchange(
				testServer.port,
				`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${testServer.port}\r\nContent-Length: 5\r\n\r\nhello` +
				`GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${testServer.port}\r\nConnection: close\r\n\r\n`
			);
			expect(keepAliveRes.raw).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
			expect(keepAliveRes.raw).toContain('HTTP/1.1 200 OK\r\n');

			const health = await rawExchange(
				testServer.port,
				`GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${testServer.port}\r\nConnection: close\r\n\r\n`
			);
			expect(health.status).toBe(200);

			const missing = await rawExchange(
				testServer.port,
				`GET /no-such-route HTTP/1.1\r\nHost: 127.0.0.1:${testServer.port}\r\nConnection: close\r\n\r\n`
			);
			expect(missing.status).toBe(404);
		} finally {
			await testServer.close();
		}
	});

	it('still delivers normal OPTIONS / and slash-prefixed targets cleanly', async () => {
		const optionsRoot = await rawExchange(
			server.port,
			`OPTIONS / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`
		);
		expect(optionsRoot.status).not.toBe(400);
		expect(optionsRoot.status).not.toBe(505);
		// SvelteKit answers OPTIONS on `/` with 204 No Content and an Allow header.
		expect(optionsRoot.status).toBe(204);
		expect(optionsRoot.headers.toLowerCase()).toContain('allow:');

		const staticWithQuery = await rawExchange(
			server.port,
			`GET /test.txt?bar=1 HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`
		);
		expect(staticWithQuery.status).toBe(200);

		const unknownPath = await rawExchange(
			server.port,
			`GET /foo?bar=1 HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`
		);
		expect(unknownPath.status).toBe(404);
	});
});

describe('Vite dev middleware OPTIONS * refusal', () => {
	/** @type {Awaited<ReturnType<typeof bootViteDev>>} */
	let devServer;

	beforeAll(async () => {
		devServer = await bootViteDev({ cors: false, handler: {} });
	}, 120_000);

	afterAll(async () => {
		await devServer?.close();
	});

	it('refuses raw OPTIONS * HTTP/1.1 with 400 Bad Request before reaching downstream middleware', async () => {
		const res = await rawExchange(
			devServer.port,
			`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${devServer.port}\r\nConnection: close\r\n\r\n`
		);
		expect(res.status).toBe(400);
		expect(res.body).toBe('Bad Request');
		expect(res.headers.toLowerCase()).toContain('content-type: text/plain');
	});

	it('refuses raw OPTIONS * HTTP/1.1 carrying a Content-Length body with 400 Bad Request', async () => {
		const res = await rawExchange(
			devServer.port,
			`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${devServer.port}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`
		);
		expect(res.status).toBe(400);
		expect(res.body).toBe('Bad Request');
	});

	it('closes immediately with 400 when raw OPTIONS * declares a body past 8 MiB', async () => {
		const res = await rawExchange(
			devServer.port,
			`OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${devServer.port}\r\nContent-Length: ${8 * 1024 * 1024 + 1}\r\n\r\n`
		);
		expect(res.status).toBe(400);
		expect(res.body).toBe('Bad Request');
		expect(res.headers.toLowerCase()).toContain('connection: close');
	});

	it('still forwards normal OPTIONS / HTTP/1.1 to downstream application middleware', async () => {
		const res = await rawExchange(
			devServer.port,
			`OPTIONS / HTTP/1.1\r\nHost: 127.0.0.1:${devServer.port}\r\nConnection: close\r\n\r\n`
		);
		expect(res.status).toBe(APP_STATUS);
		expect(res.body).toBe('app');
	});

	it('refuses mock req.url = "*" directly in the installed middleware without calling next()', async () => {
		const root = mkdtempSync(join(tmpdir(), 'uws-vite-asterisk-'));
		/** @type {import('vite').ViteDevServer | null} */
		let vite = null;
		try {
			vite = await createServer({
				configFile: false,
				root,
				logLevel: 'silent',
				clearScreen: false,
				appType: 'custom',
				environments: { ssr: { resolve: { builtins: nodeBuiltins } } },
				optimizeDeps: { noDiscovery: true, include: [] },
				server: { host: '127.0.0.1', allowedHosts: true, watch: null, hmr: false, ws: false, cors: false },
				plugins: [
					{
						name: 'test-handler-stub',
						enforce: 'pre',
						configureServer: {
							order: 'pre',
							handler(server) {
								server.ssrLoadModule = async () => ({});
							}
						}
					},
					uws({ handler: '/virtual-dev-handler' })
				]
			});

			const next = vi.fn();
			const headers = new Map();
			let endedWith = '';
			const res = {
				statusCode: 200,
				destroyed: false,
				headersSent: false,
				/** @param {string} name @param {string} value */
				setHeader(name, value) {
					headers.set(name.toLowerCase(), value);
				},
				/** @param {string} [body] */
				end(body = '') {
					endedWith = body;
					this.headersSent = true;
				}
			};
			const req = {
				method: 'OPTIONS',
				url: '*',
				headers: {},
				httpVersionMajor: 1,
				readableEnded: true,
				resume() {}
			};

			// Invoke Connect's middleware stack directly with req.url === '*'.
			vite.middlewares.handle(/** @type {any} */ (req), /** @type {any} */ (res), next);
			await new Promise((resolve) => setImmediate(resolve));

			expect(res.statusCode).toBe(400);
			expect(endedWith).toBe('Bad Request');
			expect(headers.get('content-type')).toBe('text/plain');
			expect(next).not.toHaveBeenCalled();

			// Verify normal origin-form OPTIONS / calls next() cleanly.
			const nextSlash = vi.fn();
			const resSlash = {
				statusCode: 200,
				destroyed: false,
				headersSent: false,
				setHeader() {},
				end() {}
			};
			const reqSlash = {
				method: 'OPTIONS',
				url: '/',
				headers: {},
				httpVersionMajor: 1,
				readableEnded: true,
				resume() {}
			};
			vite.middlewares.handle(/** @type {any} */ (reqSlash), /** @type {any} */ (resSlash), nextSlash);
			await new Promise((resolve) => setImmediate(resolve));

			expect(nextSlash).toHaveBeenCalledTimes(1);
			expect(resSlash.statusCode).not.toBe(400);

			// Exercise the installed guard directly on empty, missing, and truthy
			// non-string request targets so none throw or forward to next().
			const guardLayer = vite.middlewares.stack.find((layer) => layer.route === '*');
			expect(guardLayer).toBeDefined();
			for (const [label, fields] of /** @type {Array<[string, Record<string, unknown>]>} */ ([
				['empty url', { url: '' }],
				['undefined url', { url: undefined }],
				['numeric url', { url: 123 }],
				['object url', { url: {} }],
				['numeric originalUrl', { originalUrl: 123, url: '/' }],
				['object originalUrl', { originalUrl: {}, url: '/' }]
			])) {
				const caseNext = vi.fn();
				const caseHeaders = new Map();
				let caseBody = '';
				const caseRes = {
					statusCode: 200,
					destroyed: false,
					headersSent: false,
					/** @param {string} name @param {string} value */
					setHeader(name, value) {
						caseHeaders.set(name.toLowerCase(), value);
					},
					/** @param {string} [body] */
					end(body = '') {
						caseBody = body;
						this.headersSent = true;
					}
				};
				const caseReq = {
					method: 'OPTIONS',
					headers: {},
					httpVersionMajor: 1,
					readableEnded: true,
					resume() {},
					...fields
				};
				await /** @type {any} */ (guardLayer).handle(caseReq, caseRes, caseNext);
				expect(caseRes.statusCode, label).toBe(400);
				expect(caseBody, label).toBe('Bad Request');
				expect(caseHeaders.get('content-type'), label).toBe('text/plain');
				expect(caseNext, label).not.toHaveBeenCalled();
			}
		} finally {
			if (vite !== null) await vite.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
});
