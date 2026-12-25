// Attribution resolution on the dev plugin (src/vite.js), driven through the
// real plugin against a real http.Server and a real `ws` client. Dev must
// attribute exactly as production does - resolve once at open, before the app
// open hook, fail closed - or a resolver defect ships unseen because dev
// admitted what the built runtime refuses.

import { describe, it, expect, afterEach } from 'vitest';
import { createServer } from 'node:http';
import path from 'node:path';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';
import { ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS } from '../src/runtime/utils/attribution.js';
import { attribution } from '../src/connection.js';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';

/** @type {any} */
let httpServer = null;
/** @type {any[]} */
const clients = [];

async function connectClient(port) {
	const wsMod = await import('ws');
	const WebSocket = wsMod.WebSocket ?? wsMod.default;
	const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
	clients.push(ws);
	/** @type {any[]} */
	const frames = [];
	/** @type {{ code: number, reason: string } | null} */
	let closed = null;
	const closedPromise = new Promise((resolve) => {
		ws.on('close', (code, reason) => {
			closed = { code, reason: reason.toString() };
			resolve(closed);
		});
	});
	ws.on('message', (raw) => {
		try { frames.push(JSON.parse(raw.toString())); } catch { /* non-JSON frame */ }
	});
	await new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	await new Promise((r) => setTimeout(r, 60));

	return {
		ws,
		frames,
		get closed() { return closed; },
		closedPromise,
		/** @param {any} obj */
		send: (obj) => ws.send(JSON.stringify(obj)),
		/**
		 * @param {(f: any) => boolean} predicate
		 * @param {number} [ms]
		 */
		async waitFor(predicate, ms = 1000) {
			const deadline = Date.now() + ms;
			for (;;) {
				const hit = frames.find(predicate);
				if (hit) return hit;
				if (Date.now() > deadline) return null;
				await new Promise((r) => setTimeout(r, 10));
			}
		}
	};
}

/**
 * Boot the Vite plugin against a real HTTP server and connect a real client.
 * Shaped after test/dev-batch-landing-order.test.js: the dev runtime is built
 * inside the plugin's `configureServer` closure, so the only way to reach it
 * is to boot the plugin.
 *
 * @param {any} handler - the ws handler module (or getter) the plugin will load
 */
async function bootDev(handler) {
	const mod = await import('../src/vite.js');
	const plugin = mod.default({ allowedOrigins: '*', handler: '/virtual-ws-handler' });

	httpServer = createServer();
	await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
	const port = httpServer.address().port;

	let activeHandler = typeof handler === 'function' ? handler() : handler;
	const hot = { send() {} };
	const server = {
		httpServer,
		hot,
		moduleGraph: {
			getModulesByFile: () => new Set(),
			urlToModuleMap: new Map(),
			invalidateModule() {},
			invalidateAll() {}
		},
		middlewares: { stack: [], use() {} },
		config: {
			root: process.cwd(),
			logger: { warn() {}, info() {}, error() {} },
			server: {}
		},
		async ssrLoadModule() {
			const current = typeof handler === 'function' ? handler() : activeHandler;
			return { default: current, ...current };
		}
	};
	await plugin.configureServer(server);

	const first = await connectClient(port);

	return {
		ws: first.ws,
		frames: first.frames,
		get closed() { return first.closed; },
		closedPromise: first.closedPromise,
		send: first.send,
		waitFor: first.waitFor,
		port,
		connectMore: () => connectClient(port),
		async reload(nextHandler) {
			let resolveInit;
			const initDone = new Promise((resolve) => { resolveInit = resolve; });
			const origInit = nextHandler.init;
			activeHandler = {
				...nextHandler,
				async init(ctx) {
					await origInit?.(ctx);
					resolveInit();
				}
			};
			plugin.handleHotUpdate({ file: path.resolve(process.cwd(), '/virtual-ws-handler') });
			server.hot.send({ type: 'full-reload' });
			await initDone;
			// Allow reloadHandlers() to commit userHandlers and reset the reporter after init().
			await new Promise((r) => setTimeout(r, 20));
		}
	};
}

describe('attribution on the dev plugin (src/vite.js)', () => {
	afterEach(async () => {
		setOperationalEventSink(null);
		resetRuntimeEnv();
		for (const ws of clients.splice(0)) {
			try { ws.terminate(); } catch { /* already gone */ }
		}
		await new Promise((resolve) => {
			if (!httpServer) return resolve(undefined);
			httpServer.close(() => resolve(undefined));
		});
		httpServer = null;
	});

	it('resolves once before the open hook and the accessor reads the frozen result', async () => {
		let resolverCalls = 0;
		let openSaw = null;
		const dev = await bootDev({
			upgrade: () => ({ orgId: 'acme' }),
			attribution: (user) => { resolverCalls++; return { tenantId: user.orgId }; },
			open: (ws) => { openSaw = attribution(ws); }
		});
		expect(await dev.waitFor((f) => f.type === 'welcome')).toBeTruthy();
		expect(openSaw).toEqual({ tenantId: 'acme' });
		expect(Object.isFrozen(openSaw)).toBe(true);
		expect(resolverCalls).toBe(1);
	});

	it('the rate limit plugin counts IPv6 visitors by network', async () => {
		const limiter = createRateLimit({ points: 5, interval: 900000 });
		const addresses = ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::9', '2001:db8:1:3::1'];
		const remaining = [];
		const dev = await bootDev({
			upgrade: () => ({ remoteAddress: addresses[remaining.length] }),
			open: (ws) => { remaining.push(limiter.consume(ws).remaining); }
		});
		await dev.connectMore();
		await dev.connectMore();
		expect(remaining).toEqual([4, 3, 4]);
	});

	it('admits an unattributed connection unchanged', async () => {
		let openSaw = 'unset';
		const dev = await bootDev({
			open: (ws) => { openSaw = attribution(ws); }
		});
		expect(await dev.waitFor((f) => f.type === 'welcome')).toBeTruthy();
		expect(openSaw).toBeNull();
	});

	it('closes 1008 before welcome and the open hook on an invalid id, with the indexed line', async () => {
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });
		let openRan = false;
		const dev = await bootDev({
			attribution: () => ({ tenantId: 'not a valid id' }),
			open: () => { openRan = true; }
		});
		const closed = await dev.closedPromise;
		expect(closed.code).toBe(1008);
		expect(openRan).toBe(false);
		expect(dev.frames.find((f) => f.type === 'welcome')).toBeUndefined();
		const hit = events.find((e) => e.event === 'runtime.websocket-attribution.failed');
		expect(hit, 'the refusal must be reported').toBeTruthy();
		expect(hit.attributes.error.message).toContain('attribution.tenantId');
		expect(hit.attributes.error.message).toContain('14 UTF-16 code units with a disallowed character at index 3');
		expect(JSON.stringify(hit)).not.toContain('not a valid id');
	});

	it('closes 1008 on a throwing resolver', async () => {
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });
		const dev = await bootDev({
			attribution: () => { throw new Error('__DEV_RESOLVER_BOOM__'); }
		});
		const closed = await dev.closedPromise;
		expect(closed.code).toBe(1008);
		const hit = events.find((e) => e.event === 'runtime.websocket-attribution.failed');
		expect(hit.attributes.error.message).toContain('__DEV_RESOLVER_BOOM__');
	});

	it('throttles repeated refusals over 60 s monotonic windows and reports suppressed repeats', async () => {
		let mono = 10_000;
		setRuntimeEnv({ clock: { monotonic: () => mono } });
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });
		const dev = await bootDev({
			attribution: () => ({ tenantId: 'not a valid id' })
		});
		expect((await dev.closedPromise).code).toBe(1008);
		for (let i = 0; i < 2; i++) {
			const next = await dev.connectMore();
			expect((await next.closedPromise).code).toBe(1008);
		}
		const firstWindow = events.filter((e) => e.event === 'runtime.websocket-attribution.failed');
		expect(firstWindow).toHaveLength(1);
		expect(firstWindow[0].dataClass).toBe('application');
		expect(firstWindow[0].attributes.suppressed).toBeUndefined();

		mono += ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS;
		const afterWindow = await dev.connectMore();
		expect((await afterWindow.closedPromise).code).toBe(1008);
		const all = events.filter((e) => e.event === 'runtime.websocket-attribution.failed');
		expect(all).toHaveLength(2);
		expect(all[1].dataClass).toBe('application');
		expect(all[1].attributes.suppressed).toBe(2);
	});

	it('closes 1008 and emits bounded diagnostics on hostile Proxy throws', async () => {
		let mono = 20_000;
		setRuntimeEnv({ clock: { monotonic: () => mono } });
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });
		let mode = 'revoked';
		const dev = await bootDev({
			attribution() {
				if (mode === 'revoked') {
					const { proxy, revoke } = Proxy.revocable({}, {});
					revoke();
					throw proxy;
				}
				throw new Proxy({}, { get() { throw new Error('trap boom'); } });
			}
		});
		expect((await dev.closedPromise).code).toBe(1008);

		mode = 'trap';
		const second = await dev.connectMore();
		expect((await second.closedPromise).code).toBe(1008);
		expect(events.filter((e) => e.event === 'runtime.websocket-attribution.failed')).toHaveLength(1);

		mono += ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS;
		const third = await dev.connectMore();
		expect((await third.closedPromise).code).toBe(1008);
		const all = events.filter((e) => e.event === 'runtime.websocket-attribution.failed');
		expect(all).toHaveLength(2);
		expect(all[1].dataClass).toBe('application');
		expect(all[1].attributes.suppressed).toBe(1);
		expect(all[1].attributes.error.message).toBe('Uninspectable thrown value');
	});

	it('resets the attribution failure throttle window across handler HMR reloads', async () => {
		let mono = 30_000;
		setRuntimeEnv({ clock: { monotonic: () => mono } });
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		const dev = await bootDev({
			attribution: () => ({ tenantId: 'bad v1' })
		});
		expect((await dev.closedPromise).code).toBe(1008);
		// Second refusal inside the same 60 s window is suppressed before reload.
		const suppressed = await dev.connectMore();
		expect((await suppressed.closedPromise).code).toBe(1008);
		expect(events.filter((e) => e.event === 'runtime.websocket-attribution.failed')).toHaveLength(1);

		// Reload the handler without advancing the monotonic clock: throttle state resets.
		await dev.reload({
			attribution: () => ({ tenantId: 'bad v2' })
		});
		const afterReload = await dev.connectMore();
		expect((await afterReload.closedPromise).code).toBe(1008);
		const all = events.filter((e) => e.event === 'runtime.websocket-attribution.failed');
		expect(all).toHaveLength(2);
		expect(all[1].dataClass).toBe('application');
		expect(all[1].attributes.suppressed).toBeUndefined();
	});
});
