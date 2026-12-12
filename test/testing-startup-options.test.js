import { once } from 'node:events';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { createInMemoryApp, createInMemoryUwsHelpers } from '../src/runtime/sim-inmemory.js';
import { hasUWS } from './helpers/real-runtime.js';

function simulated(options, listen) {
	const app = createInMemoryApp({});
	if (listen) app.listen = listen;
	return createTestServer({ ...options, __app: app, __uws: createInMemoryUwsHelpers(app) });
}

afterEach(() => vi.restoreAllMocks());

describe('createTestServer startup', () => {
	it('warns about dropped settings and handler typos with their correct paths', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const server = await simulated({
			maxPayload: 10,
			idleTimout: 30,
			upgradeAdmission: { maxConections: 1, maxConcurent: 2, waitingRoom: { pollIntervlMs: 300 } },
			egress: { topic: { deliverys: 2 } },
			handler: { opne() {} }
		});
		try {
			const message = warn.mock.calls.flat().join(' ');
			expect(message).toContain('createTestServer');
			for (const [bad, good] of [
				['maxPayload', 'maxPayloadLength'],
				['idleTimout', 'idleTimeout'],
				['upgradeAdmission.maxConections', 'upgradeAdmission.maxConnections'],
				['upgradeAdmission.maxConcurent', 'upgradeAdmission.maxConcurrent'],
				['upgradeAdmission.waitingRoom.pollIntervlMs', 'upgradeAdmission.waitingRoom.pollIntervalMs'],
				['egress.topic.deliverys', 'egress.topic.deliveries'],
				['handler.opne', 'handler.open']
			]) {
				expect(message).toContain(bad);
				expect(message).toContain(good);
			}
			expect(message).not.toContain('__app');
		} finally { await server.close(); }
	});

	it('accepts shared production settings, test-only controls and optional hooks', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const init = vi.fn();
		const server = await simulated({
			port: 65535, host: '127.0.0.1', path: '/prod', wsPath: '/test',
			healthCheckPath: '/live', readinessCheckPath: '/ready', reconnectDispersalMs: 0,
			allowedOrigins: '*', sendPingsAutomatically: false, workers: { compute: 1 },
			upgradeAdmission: { maxConnections: 1, waitingRoom: false },
			primaryInit: () => 'worker', handler: { init, admin() {}, open: undefined, attribution: null, egressTenantOf: null },
			__processId: 'test', __onPublish() {}
		});
		try {
			expect(warn).not.toHaveBeenCalled();
			expect(server.wsUrl).toMatch(/\/test$/);
			expect(init).toHaveBeenCalledWith(expect.objectContaining({ workerData: 'worker' }));
		} finally { await server.close(); }
	});

	it.each([
		['upgradeRateLimit', -1], ['authPathRateLimit', '5'], ['upgradeTimeout', -1],
		['upgradeRateLimitWindow', 0], ['authPathRateLimitWindow', 0]
	])('applies the production value check to %s', async (key, value) => {
		await expect(simulated({ [key]: value })).rejects.toThrow('createTestServer option ' + key);
	});

	it.each([
		[{ path: 'test' }, /option path/],
		[{ authPath: 42 }, /option authPath/],
		[{ path: '/a', authPath: '/a' }, /authPath.*differ.*option path/],
		[{ path: '/__realtime/a' }, /option path.*adminPath/],
		[{ authPath: '/healthz' }, /healthCheckPath.*authPath/],
		[{ workers: 0 }, /workers.*object/],
		[{ workers: { compute: -1 } }, /workers.compute.*non-negative integer/]
	])('checks forwarded production values %j', async (options, problem) => {
		await expect(simulated(options).then(server => server.close())).rejects.toThrow(problem);
	});

	it('checks and uses the same admission settings when supplied by a getter', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const app = createInMemoryApp({});
		let reads = 0;
		const server = await createTestServer({
			get upgradeAdmission() { return ++reads === 1 ? { maxConnnnections: 1 } : { maxConnections: 1 }; },
			get unusedOption() { throw new Error('an unknown value must stay unread'); },
			__app: app, __uws: createInMemoryUwsHelpers(app)
		});
		try {
			expect(reads).toBe(1);
			expect(warn.mock.calls.flat().join(' ')).toContain('upgradeAdmission.maxConnnnections');
		} finally { await server.close(); }
	});

	it('starts with the exact init and tenant resolver functions it checked', async () => {
		const init = vi.fn();
		let initReads = 0;
		let tenantReads = 0;
		const handler = {
			get init() { return ++initReads === 1 ? init : undefined; },
			get egressTenantOf() { return ++tenantReads === 1 ? () => null : 'invalid'; }
		};
		const server = await simulated({ handler });
		try {
			expect(initReads).toBe(1);
			expect(tenantReads).toBe(1);
			expect(init).toHaveBeenCalledOnce();
			expect(init.mock.contexts[0]).toBe(handler);
		} finally { await server.close(); }
	});

	it('preserves rejection for unsupported message admission fields', async () => {
		await expect(simulated({ messageAdmission: { maxQueu: 1 } })).rejects.toThrow(/messageAdmission.*maxQueu/);
	});

	it.each(['abc', '8080', -1, 65536, 0.5, NaN, Infinity, null])('rejects port %s before touching the listener', async port => {
		const App = vi.fn(() => { throw new Error('native app created'); });
		await expect(createTestServer({ port, __uws: { App } })).rejects.toThrow(/port.*0.*65535/);
		expect(App).not.toHaveBeenCalled();
	});

	it.each(['init', 'shutdown', 'open', 'message', 'upgrade', 'close', 'drain', 'subscribe', 'subscribeBatch',
		'unsubscribe', 'authenticate', 'resume', 'admin', 'attribution', 'egressTenantOf'])('rejects a non-function handler.%s before binding', async key => {
		const App = vi.fn(() => { throw new Error('native app created'); });
		await expect(createTestServer({ handler: { [key]: 'yes' }, __uws: { App } }))
			.rejects.toThrow(new RegExp('handler\\.' + key + '.*function'));
		expect(App).not.toHaveBeenCalled();
	});

	it('checks inherited values without invoking a connection hook getter at startup', async () => {
		const get = vi.fn(() => () => {});
		const parent = Object.defineProperty({ upgrade: 'broken' }, 'message', { get });
		const handler = Object.create(parent);
		await expect(simulated({ handler })).rejects.toThrow(/handler\.upgrade.*function/);
		handler.upgrade = () => {};
		const server = await simulated({ handler });
		try {
			expect(get).not.toHaveBeenCalled();
		} finally { await server.close(); }
	});

	it('rejects an invalid options bag, handler or primaryInit', async () => {
		await expect(createTestServer(null)).rejects.toThrow(/createTestServer.*options.*object/);
		await expect(simulated({ handler: [] })).rejects.toThrow(/handler.*object/);
		await expect(simulated({ primaryInit: 'file.js' })).rejects.toThrow(/primaryInit.*function/);
	});

	it('keeps the original cause of a thrown bind error and names the requested endpoint', async () => {
		const cause = Object.assign(new Error('bind refused'), { code: 'EADDRINUSE' });
		const start = simulated({ host: '::1', port: 4321 }, () => { throw cause; });
		await expect(start).rejects.toMatchObject({ cause, message: expect.stringContaining('[::1]:4321') });
		await expect(start).rejects.toThrow('bind refused');
	});

	it.runIf(hasUWS)('reports an occupied loopback port without guessing the native errno', async () => {
		const listener = createServer();
		listener.listen(0, '127.0.0.1');
		await once(listener, 'listening');
		const { address: host, port } = listener.address();
		try {
			await expect(createTestServer({ host, port }).then(server => server.close())).rejects.toMatchObject({
				message: expect.stringContaining(host + ':' + port),
				cause: expect.objectContaining({ code: 'LISTEN_FAILED', message: expect.stringContaining('listen socket') })
			});
		} finally {
			await new Promise(resolve => listener.close(resolve));
		}
	});
});
