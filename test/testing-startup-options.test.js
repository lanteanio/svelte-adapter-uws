import { once } from 'node:events';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { createInMemoryApp, createInMemoryUwsHelpers } from '../src/runtime/sim-inmemory.js';
import { connectRealClient, hasUWS } from './helpers/real-runtime.js';

function simulated(options, listen) {
	const app = createInMemoryApp({});
	if (listen) app.listen = listen;
	return createTestServer({ ...options, __app: app, __uws: createInMemoryUwsHelpers(app) });
}

afterEach(() => vi.restoreAllMocks());

async function expectWarning(options, expected) {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const server = await simulated(options);
	try {
		expect(warn.mock.calls.flat().join(' ')).toMatch(expected);
	} finally { await server.close(); }
}

describe('createTestServer startup', () => {
	it('warns and starts when a conditional init is not callable', async () => {
		await expectWarning({ handler: { init: true } }, /init/);
	});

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
	])('reports an unused production setting for %s', async (key, value) => {
		await expectWarning({ [key]: value }, 'createTestServer option ' + key);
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
		await expectWarning(options, problem);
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

	it.each(['abc', '8080', null])('rejects port %s before touching the listener', async port => {
		const App = vi.fn(() => { throw new Error('native app created'); });
		await expect(createTestServer({ port, __uws: { App } })).rejects.toThrow(/port.*0.*65535/);
		expect(App).not.toHaveBeenCalled();
	});

	it.each(['', -1, 70000, 45872.5, NaN, Infinity])('warns and starts for a coerced port %s', async port => {
		await expectWarning({ port }, /port.*0.*65535/);
	});

	it.each([null, false])('allows optional hooks to be disabled with %j', async disabled => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const handler = Object.assign(function hooks() {}, {
			message: disabled, open: disabled, subscribe: disabled, shutdown: disabled,
			upgrade: disabled, admin: disabled, init: disabled, authenticate: disabled
		});
		const server = await simulated({ handler, primaryInit: disabled });
		try {
			expect(warn).not.toHaveBeenCalled();
		} finally { await server.close(); }
	});

	it.each(['shutdown', 'open', 'message', 'upgrade', 'close', 'drain', 'subscribe', 'subscribeBatch',
		'unsubscribe', 'authenticate', 'resume', 'admin', 'attribution'])('reports a non-function handler.%s', async key => {
		await expectWarning({ handler: { [key]: 'yes' } }, new RegExp('handler\\.' + key + '.*function'));
	});

	it('still refuses an unusable tenant resolver', async () => {
		await expect(simulated({ handler: { egressTenantOf: 'yes' } })).rejects.toThrow(/egressTenantOf.*function/);
	});

	it('checks inherited values without invoking a connection hook getter at startup', async () => {
		const get = vi.fn(() => () => {});
		const parent = Object.defineProperty({ upgrade: 'broken' }, 'message', { get });
		const handler = Object.create(parent);
		await expectWarning({ handler }, /handler\.upgrade.*function/);
		handler.upgrade = () => {};
		const server = await simulated({ handler });
		try {
			expect(get).not.toHaveBeenCalled();
		} finally { await server.close(); }
	});

	it('diagnoses an invalid options bag, handler or primaryInit', async () => {
		await expect(createTestServer(null)).rejects.toThrow(/createTestServer.*options.*object/);
		await expect(simulated({ handler: null })).rejects.toThrow(/handler.*object/);
		await expectWarning({ primaryInit: 'file.js' }, /primaryInit.*function/);
	});

	it.runIf(hasUWS).each([[false], [''], [0], [[]]])('warns and delivers with handler %j', async handler => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const server = await createTestServer({ handler });
		let client;
		try {
			expect(warn.mock.calls.flat().join(' ')).toMatch(/handler.*object/);
			client = await connectRealClient(server.wsUrl);
			client.send({ type: 'subscribe', topic: 'clock', ref: 1 });
			expect(await client.waitFor(m => m?.type === 'subscribed' && m.topic === 'clock')).toBeTruthy();
			server.platform.publish('clock', 'tick', 42);
			expect((await client.waitFor(m => m?.event === 'tick'))?.parsed).toMatchObject({ topic: 'clock', data: 42 });
		} finally {
			client?.close();
			await server.close();
		}
	});

	it.runIf(hasUWS).each([[false], [0], [''], ['x'], [[]]])('warns and delivers with options %j', async options => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const server = await createTestServer(options);
		let client;
		try {
			expect(warn.mock.calls.flat().join(' ')).toMatch(/options must be an object.*defaults/);
			client = await connectRealClient(server.wsUrl);
			client.send({ type: 'subscribe', topic: 'clock', ref: 1 });
			expect(await client.waitFor(m => m?.type === 'subscribed' && m.topic === 'clock')).toBeTruthy();
			server.platform.publish('clock', 'tick', 42);
			expect((await client.waitFor(m => m?.event === 'tick'))?.parsed).toMatchObject({ topic: 'clock', data: 42 });
		} finally {
			client?.close();
			await server.close();
		}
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
