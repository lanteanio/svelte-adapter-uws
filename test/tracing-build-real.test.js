import { beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));

const parent = { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', tracestate: 'app=west' };

(hasUWS ? describe : describe.skip)('native trace ingress', () => {
	it('requires an explicitly listed peer in proxy mode', () => {
		expect(buildFixtureOnce('traceproxy')).toBe(true);
		// The transport matcher is fixed at import time in each server.
		for (const proxies of ['', '192.0.2.1']) {
			execFileSync(process.execPath, ['--input-type=module', '-e', `
				import assert from 'node:assert/strict';
				import { incomingTraceContext } from './handler/trace-parent.js';
				import { isTrustedProxyPeer } from './handler/config.js';
				assert.equal(incomingTraceContext(${JSON.stringify(parent)}, isTrustedProxyPeer('127.0.0.1')), null);
			`], { cwd: join(fixtureDir, 'build-trace-proxy'), env: { ...process.env, TRUSTED_PROXIES: proxies } });
		}
	}, 400000);

	it.each([
		['hookcrash', undefined, parent],
		['traceproxy', '127.0.0.1', parent],
		['tracenever', '127.0.0.1', null]
	])('selects parents for requests and links independent messages on %s', async (variant, proxies, expected) => {
		const server = await startRealRuntime({ variant, env: { TRUSTED_PROXIES: proxies } });
		const spans = [];
		const observe = span => spans.push(span);
		const named = name => spans.filter(span => span.name === name);
		process.on('hookcrash:span', observe);
		let client;
		try {
			for (const path of ['/test.txt', '/client-address', '/__realtime/introspect', '/__ws/auth']) {
				const response = await fetch(server.httpUrl + path, {
					headers: parent, method: path === '/__ws/auth' ? 'POST' : 'GET'
				});
				await response.arrayBuffer();
				expect(response.ok, path).toBe(true);
			}
			client = await connectRealClient(server.wsUrl, { headers: parent });
			for (const kind of ['http.static', 'http.ssr', 'http.admin', 'http.websocket-authenticate', 'websocket.upgrade']) {
				expect(named('adapter.' + kind).at(-1)?.options.parent, kind).toEqual(expected);
			}
			if (variant === 'hookcrash') return;
			const upgrade = named('adapter.websocket.upgrade')[0].traceContext;
			for (const id of [1, 2]) {
				client.send({ type: 'rpc', id });
				expect(await client.waitFor(f => f?.event === 'rpc' && f.data === id, 3000)).not.toBeNull();
				const message = named('adapter.websocket.message').at(-1);
				expect(message.options).toMatchObject({ parent: null, links: [upgrade] });
				expect(named('rpc.test').at(-1).options.parent).toEqual(message.traceContext);
			}
			const [first, second] = named('adapter.websocket.message');
			const traceIds = [upgrade, first.traceContext, second.traceContext].map(ctx => ctx.traceparent.slice(3, 35));
			expect(new Set(traceIds).size).toBe(3);
		} finally {
			process.off('hookcrash:span', observe);
			client?.close();
			await server.stop();
		}
	}, 400000);
});

(hasUWS ? describe : describe.skip)('native HTTP spans', () => {
	it('writes one server span per request, with the status of its answer', async () => {
		const server = await startRealRuntime({ variant: 'hookcrash' });
		const ended = [];
		const observe = (span) => ended.push(span);
		process.on('hookcrash:end', observe);
		const ERROR = { code: 2 };
		try {
			for (const [path, name, attributes] of [
				['/client-address', 'ssr', { 'http.response.status_code': 200 }],
				['/response-guard?status=500&body=1', 'ssr', { 'http.response.status_code': 500, 'error.type': '500', status: ERROR }],
				['/response-guard?status=404&body=1', 'ssr', { 'http.response.status_code': 404 }],
				['/no-such-page', 'ssr', { 'http.response.status_code': 404 }],
				['/response-guard?error=1', 'ssr', { 'http.response.status_code': 500, 'error.type': expect.stringMatching(/Error$/), status: ERROR }],
				['/prerendered/caf%C3%A9', 'prerendered', { 'http.response.status_code': 200 }],
				['/prerendered/caf%C3%A9/', 'prerendered', { 'http.response.status_code': 308 }],
				['/%zz', 'prerendered', { 'http.response.status_code': 400 }],
				['/test.txt', 'static', { 'http.response.status_code': 200 }]
			]) {
				ended.length = 0;
				const response = await fetch(server.httpUrl + path, { redirect: 'manual' });
				await response.arrayBuffer();
				expect(response.status, path).toBe(attributes['http.response.status_code']);
				await vi.waitUntil(() => ended.length > 0, { timeout: 3000 });
				expect(ended, path).toEqual([{ name: 'adapter.http.' + name, attributes }]);
			}
		} finally {
			process.off('hookcrash:end', observe);
			await server.stop();
		}
	}, 400000);
});

describe('generated tracing runtime', () => {
	beforeAll(() => {
		expect(buildFixtureOnce('grant'), 'grant fixture failed to build').toBe(true);
	}, 400000);

	it('loads the copied W3C helpers from the generated server root', async () => {
		const tracingUrl = pathToFileURL(join(fixtureDir, 'build-grant', 'tracing.js'));
		tracingUrl.searchParams.set('test', String(Date.now()));
		const runtime = await import(tracingUrl.href);

		expect(runtime.tracingEnabled).toBe(false);
		expect(runtime.extractTraceContext({
			traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
		})).toEqual({
			traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
		});
	});

	it('suppresses the generated connection fallback only inside an explicit boundary', async () => {
		const { platform } = await import('./fixture/build-grant/handler/platform.js');
		const parent = { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' };
		const connection = Object.create(platform);
		connection.connectionTraceContext = parent;
		expect(connection.traceContext).toEqual(parent);
		await connection.trace.withContext(parent, async () => {
			await connection.trace.withContext(null, async () => {
				await Promise.resolve();
				expect(connection.traceContext).toBeNull();
				expect(connection.trace.current()).toBeNull();
				expect(connection.trace.inject({})).toEqual({});
			});
			expect(connection.traceContext).toEqual(parent);
		});
		expect(connection.traceContext).toEqual(parent);
	});

	it('fails generated-server startup for a configured provider with no startSpan', async () => {
		expect(buildFixtureOnce('badtracing'), 'badtracing fixture failed to build').toBe(true);
		const tracingUrl = pathToFileURL(join(fixtureDir, 'build-bad-tracing', 'tracing.js'));
		tracingUrl.searchParams.set('test', String(Date.now()));

		await expect(import(tracingUrl.href)).rejects.toThrow(
			'configured tracing module must export a provider with startSpan(name, options)'
		);
	}, 400000);
});
