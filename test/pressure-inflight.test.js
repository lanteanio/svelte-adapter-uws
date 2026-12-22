import { connect } from 'node:net';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import uws from '../src/vite.js';
import { onHttpAborted, trackHttp, refuseRequest } from '../src/runtime/handler/http-helpers.js';
import { hasUWS } from './helpers/real-runtime.js';

function response() {
	return {
		onAborted(callback) { this.abort = callback; },
		end() { return this; },
		endWithoutBody() { return this; },
		close() { this.abort(); },
		tryEnd(part, length) { return [true, part.length === length]; }
	};
}

it('counts synchronous dispatch, yielding and exceptional exits without retaining them', () => {
	const counters = { inflightRequests: 0 };
	const res = response();
	const req = { getHeader: () => '' };
	trackHttp(counters, () => {
		expect(counters.inflightRequests).toBe(1);
	})(res, req);
	expect(counters.inflightRequests).toBe(0);
	const end = res.end;
	trackHttp(counters, r => r.end())(res, req);
	expect(res.end).toBe(end);
	expect(counters.inflightRequests).toBe(0);
	expect(() => trackHttp(counters, r => {
		onHttpAborted(r, () => {});
		throw new Error('test failure');
	})(res, req)).toThrow('test failure');
	res.abort();
	expect(counters.inflightRequests).toBe(0);
});

it('counts a known-length stream until its final write and an overlapping abort once', () => {
	const counters = { inflightRequests: 0 };
	let waiting = 0;
	const dispatch = trackHttp(counters, res => onHttpAborted(res, () => {}), () => {
		waiting++;
		return () => { waiting--; };
	});
	const a = response();
	const b = response();
	const req = { getHeader: () => '' };
	dispatch(a, req);
	dispatch(b, req);
	expect(a.tryEnd('one', 6)).toEqual([true, false]);
	expect(counters.inflightRequests).toBe(2);
	expect(waiting).toBe(2);
	let atAbort;
	onHttpAborted(b, () => { atAbort = [counters.inflightRequests, waiting]; });
	b.close();
	expect(atAbort).toEqual([1, 1]);
	expect(waiting).toBe(1);
	expect(counters.inflightRequests).toBe(1);
	expect(a.tryEnd('oneTwo', 6)).toEqual([true, true]);
	expect(counters.inflightRequests).toBe(0);
	expect(waiting).toBe(0);
});

it('keeps an early refusal pending while the request body drains', () => {
	const counters = { inflightRequests: 0 };
	const res = response();
	res.onData = callback => { res.data = callback; };
	const req = {
		getHeader: name => name === 'content-length' ? '3' : '',
		forEach: callback => callback('content-length', '3')
	};
	trackHttp(counters, (r, q) => refuseRequest(r, q, () => r.endWithoutBody()))(res, req);
	expect(counters.inflightRequests).toBe(1);
	res.data(new Uint8Array(3), true);
	expect(counters.inflightRequests).toBe(0);
});

it('Vite counts before middleware runs and releases on finish and disconnect', async () => {
	const plugin = uws({ allowedOrigins: '*', handler: '/virtual-ws-handler' });
	const platform = globalThis.__uws_dev_platform;
	const retained = platform.pressure;
	const httpServer = createServer((req, res) => {
		res.write(String(platform.introspect().pressure.inflightRequests));
		if (req.url === '/end') res.end();
	});
	await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
	const base = 'http://127.0.0.1:' + httpServer.address().port;
	const disconnect = new AbortController();
	try {
		await plugin.configureServer({
			httpServer, ws: { send() {} }, middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return { default: {} }; }
		});
		const stream = await fetch(base + '/stream', { signal: disconnect.signal });
		expect(new TextDecoder().decode((await stream.body.getReader().read()).value)).toBe('1');
		expect(retained.inflightRequests).toBe(1);
		expect(await (await fetch(base + '/end')).text()).toBe('2');
		expect(retained.inflightRequests).toBe(1);
		disconnect.abort();
		await expect.poll(() => retained.inflightRequests).toBe(0);
	} finally {
		disconnect.abort();
		httpServer.closeAllConnections();
		await new Promise(resolve => httpServer.close(resolve));
	}
});

it.each([false, true])('releases pipelined Vite requests on a shared disconnect (middleware mode %s)', async (middleware) => {
	const plugin = uws({ allowedOrigins: '*', handler: '/virtual-ws-handler' });
	const pressure = globalThis.__uws_dev_platform.pressure;
	let dispatch;
	const server = createServer((req, res) => {
		const run = () => res.write('still working');
		if (middleware) dispatch(req, res, run);
		else run();
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	let socket;
	try {
		await plugin.configureServer({
			httpServer: middleware ? null : server, ws: { send() {} },
			middlewares: { stack: [], use(fn) { dispatch = fn; } },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return { default: {} }; }
		});
		if (middleware) expect(dispatch).toBeTypeOf('function');
		socket = connect(server.address().port, '127.0.0.1');
		socket.write('GET /stream HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(3));
		await expect.poll(() => pressure.inflightRequests).toBe(3);
		socket.destroy();
		await expect.poll(() => pressure.inflightRequests).toBe(0);
	} finally {
		socket?.destroy();
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
	}
});

it.runIf(hasUWS)('the test server counts its own admin streams from entry to end or abort', async () => {
	const { createTestServer } = await import('../src/testing.js');
	const streams = [];
	const atEntry = [];
	const server = await createTestServer({ handler: {
		admin() {
			atEntry.push(server.platform.introspect().pressure.inflightRequests);
			return new Response(new ReadableStream({
				start(controller) { streams.push(controller); }
			}));
		}
	} });
	const retained = server.platform.pressure;
	const url = 'http://127.0.0.1:' + server.port + '/__realtime/hold';
	const client = new AbortController();
	const primary = new AbortController();
	const first = fetch(url, { signal: primary.signal });
	try {
		await expect.poll(() => streams.length).toBe(1);
		const second = fetch(url, { signal: client.signal }).catch(e => e.name);
		await expect.poll(() => streams.length).toBe(2);
		expect(atEntry).toEqual([1, 2]);
		expect(retained.inflightRequests).toBe(2);
		expect((await fetch('http://127.0.0.1:' + server.port + '/healthz', { method: 'HEAD' })).status).toBe(200);
		expect(retained.inflightRequests).toBe(2);
		client.abort();
		expect(await second).toBe('AbortError');
		await expect.poll(() => retained.inflightRequests).toBe(1);
		streams[0].close();
		expect((await first).status).toBe(200);
		expect(retained.inflightRequests).toBe(0);
	} finally {
		client.abort();
		primary.abort();
		await Promise.allSettled([first, server.close()]);
	}
});
