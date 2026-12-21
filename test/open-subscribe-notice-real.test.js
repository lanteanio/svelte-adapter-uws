import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import uws from '../src/vite.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { markSideEffectHooks, registerPrefixSubscribeGate } from '../src/subscriptions.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { connectRealClient, freePort, hasUWS } from './helpers/real-runtime.js';
import { bootViteDev, nodeBuiltins } from './helpers/vite-dev.js';
import { variantOut } from './fixture/variants.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const EVENT = 'runtime.subscription.open';

describe.skipIf(!hasUWS)('the open-subscription notice of a built app', () => {
	async function run(variant, env = {}) {
		expect(buildFixtureOnce(variant)).toBe(true);
		const port = await freePort();
		const child = spawn(process.execPath, [path.join(fixtureDir, variantOut(variant), 'index.js')], {
			cwd: fixtureDir,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: 'http://127.0.0.1:' + port, ...env }
		});
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		child.stderr.on('data', (chunk) => { output += chunk; });
		try {
			await expect.poll(async () => {
				if (child.exitCode !== null) throw new Error('exited early\n' + output);
				return fetch('http://127.0.0.1:' + port + '/readyz').then((res) => res.status, () => 0);
			}, { timeout: 30000 }).toBe(200);
			// Every worker reports before it becomes ready; leave the pipes a turn.
			await new Promise((resolve) => setTimeout(resolve, env.CLUSTER_WORKERS ? 3000 : 250));
			const lines = output.split('\n');
			return {
				open: lines.filter(line => line.includes('event=' + EVENT)),
				unbounded: lines.filter(line => line.includes('event=runtime.connection.unbounded'))
			};
		} finally {
			const exited = new Promise((resolve) => child.once('exit', resolve));
			child.kill('SIGKILL');
			await exited;
		}
	}

	it('is printed once for public subscriptions, also with several workers', async () => {
		const single = await run('resumeopen');
		expect(single.open).toHaveLength(1);
		expect(single.open[0]).toContain('Export a subscribe hook');
		expect(single.open[0]).toContain('websocket.authorizeWireSubscribe');
		expect(single.unbounded).toHaveLength(1);
		expect(single.unbounded[0]).toContain('websocket.upgradeAdmission.maxConnections');
		const cluster = await run('resumeopen', { CLUSTER_WORKERS: '3', CLUSTER_MODE: 'acceptor' });
		expect(cluster.open).toHaveLength(1);
		expect(cluster.unbounded).toHaveLength(1);
	}, 400000);

	it('omits the capacity notice when the worker has a live connection ceiling', async () => {
		expect((await run('addresscapacity')).unbounded).toEqual([]);
	}, 400000);

	it.each([['a subscribe hook', 'pagecache'], ['armed authorization', 'grant'], ['a stated false', 'capwire'], ['an upgrade hook and only a plugin hook', 'upgradegrant'], ['an upgrade hook with a plugin subscribeBatch masking subscribe', 'mixedsubhooks']])(
		'stays away with %s', async (_what, variant) => {
			expect((await run(variant)).open).toEqual([]);
		}, 400000);
});

const GATE = '@notice/';
const cases = [
	['no hook at all', {}, {}, 1],
	['an upgrade hook alone', { upgrade: () => ({ id: 1 }) }, {}, 0],
	['an upgrade hook and a plugin hook', markSideEffectHooks({ upgrade: () => ({}), subscribe() {} }, ['subscribe']), {}, 0],
	['a plugin hook alone', markSideEffectHooks({ subscribe() {} }, ['subscribe']), {}, 1],
	['an app subscribe masked by a plugin subscribeBatch', { subscribe: () => 'FORBIDDEN', ...markSideEffectHooks({ subscribeBatch: () => ({}) }, ['subscribeBatch']) }, {}, 1],
	['an upgrade hook with an app subscribe masked by a plugin subscribeBatch', { upgrade: () => ({}), subscribe: () => 'FORBIDDEN', ...markSideEffectHooks({ subscribeBatch: () => ({}) }, ['subscribeBatch']) }, {}, 0],
	['a plugin subscribe alongside an app subscribeBatch', { ...markSideEffectHooks({ subscribe() {} }, ['subscribe']), subscribeBatch: () => ({}) }, {}, 0],
	['a subscribe hook that allows everything', { subscribe: () => null }, {}, 0],
	['a subscribeBatch hook', { subscribeBatch: () => ({}) }, {}, 0],
	['the option on', {}, { authorizeWireSubscribe: true }, 0],
	['the option stated as false', {}, { authorizeWireSubscribe: false }, 0],
	['authorization armed by init', { init: ({ platform }) => { platform.authorizeWireSubscribe('strict'); } }, {}, 0],
	['a prefix gate registered by init', { init: () => registerPrefixSubscribeGate(GATE, () => null) }, {}, 0]
];
for (const surface of ['test server', 'vite dev']) {
	describe.skipIf(surface === 'test server' && !hasUWS)('the open-subscription notice on ' + surface, () => {
		let close = null;
		const noticed = Symbol.for('adapter-uws.open-subscribe-noticed');
		const events = [];

		async function start(handler, options) {
			delete globalThis[noticed];
			events.length = 0;
			setOperationalEventSink((record) => { if (record.event === EVENT) events.push(record); });
			if (surface === 'vite dev') {
				const server = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*', ...options } });
				close = server.close;
				return server.port;
			}
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler, ...options });
			close = () => server.close();
			return server.port;
		}

		afterEach(async () => {
			setOperationalEventSink(null);
			globalThis[noticed] = true;
			globalThis[Symbol.for('adapter-uws.prefix-subscribe-gates')]?.delete(GATE);
			await close?.();
			close = null;
		});

		it.each(cases)('with %s', async (_name, handler, options, expected) => {
			await start(handler, options);
			if (expected) await expect.poll(() => events.length, { timeout: 5000 }).toBe(1);
			else await new Promise((resolve) => setTimeout(resolve, 400));
			expect(events).toHaveLength(expected);
			if (expected) expect(events[0]).toMatchObject({ severity: 'warn', component: 'runtime.subscription' });
		});

		if (surface === 'test server') it('does not guess at the policy of a dynamic handler', async () => {
			const handler = new Proxy({ upgrade: () => ({}) }, {});
			await start(handler, {});
			expect(events).toHaveLength(0);
		});

		it('still admits the subscription', async () => {
			const port = await start({}, {});
			const client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
			try {
				client.send({ type: 'subscribe', topic: 'user:someone', ref: 1 });
				expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 3000)).not.toBeNull();
			} finally { client.close(); }
		});
	});
}

describe('the open-subscription notice on Vite dev without a handler file', () => {
	const noticed = Symbol.for('adapter-uws.open-subscribe-noticed');
	const events = [];
	let close = null;

	async function startNoHandler(pluginOptions = {}) {
		delete globalThis[noticed];
		events.length = 0;
		setOperationalEventSink((record) => { if (record.event === EVENT) events.push(record); });
		const root = mkdtempSync(path.join(tmpdir(), 'uws-vite-no-handler-'));
		const server = await createServer({
			configFile: false,
			root,
			logLevel: 'silent',
			clearScreen: false,
			appType: 'custom',
			environments: { ssr: { resolve: { builtins: nodeBuiltins } } },
			optimizeDeps: { noDiscovery: true, include: [] },
			server: { host: '127.0.0.1', allowedHosts: true, watch: null, hmr: false, ws: false },
			plugins: [uws({ allowedOrigins: '*', ...pluginOptions })]
		});
		const httpServer = server.httpServer;
		await new Promise((resolve, reject) => {
			httpServer.once('error', reject);
			httpServer.listen(0, '127.0.0.1', () => {
				httpServer.off('error', reject);
				resolve(undefined);
			});
		});
		const port = /** @type {import('node:net').AddressInfo} */ (httpServer.address()).port;
		close = async () => {
			await server.close();
			rmSync(root, { recursive: true, force: true });
		};
		return port;
	}

	afterEach(async () => {
		setOperationalEventSink(null);
		globalThis[noticed] = true;
		await close?.();
		close = null;
	});

	it('emits once when no handler file or policy option is configured, and admits subscriptions', async () => {
		const port = await startNoHandler();
		await expect.poll(() => events.length, { timeout: 5000 }).toBe(1);
		expect(events[0]).toMatchObject({ severity: 'warn', component: 'runtime.subscription' });
		const client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
		try {
			client.send({ type: 'subscribe', topic: 'public:lobby', ref: 1 });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 3000)).not.toBeNull();
		} finally { client.close(); }
	});

	it.each([
		['explicit false', { authorizeWireSubscribe: false }],
		['explicit true', { authorizeWireSubscribe: true }]
	])('stays away with no handler file when %s is set', async (_label, pluginOptions) => {
		await startNoHandler(pluginOptions);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(events).toHaveLength(0);
	});
});
