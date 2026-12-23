import { describe, it, after } from 'node:test';
import { once } from 'node:events';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { realpathSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import WebSocket from 'ws';
const { createServer, version } = await import(process.env.VITE_HMR_ENTRY || 'vite');
import uws from '../src/vite.js';
if (process.env.EXPECTED_VITE_MAJOR) assert.equal(version.split('.')[0], process.env.EXPECTED_VITE_MAJOR);

// Windows temp directories can carry 8.3 short names. Vite spells such a path
// in its long form only after a startup probe, so the same file could get two
// module ids. The fixtures model an app in a canonical project directory.
const fixtureBase = realpathSync.native(process.env.UWS_HMR_TEST_ROOT || await mkdtemp(path.join(tmpdir(), 'uws-hmr-')));
after(() => rm(fixtureBase, { recursive: true, force: true }));

// Vite 5 to 7 read port 0 as their default port. Test apps of several processes
// would then follow one another on it and get each other's connections.
const freePort = () => new Promise((resolve, reject) => {
	const probe = createTcpServer().once('error', reject);
	probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

async function waitFor(check, timeout = 5000) {
	const deadline = Date.now() + timeout;
	for (;;) {
		try { return await check(); } catch (error) {
			if (Date.now() >= deadline) throw error;
			await delay(20);
		}
	}
}

const routeSource = (version, delay = 0) => `
export { state } from './shared.js';
export const version = ${version};
await new Promise(resolve => setTimeout(resolve, ${delay}));
`;
const handlerSource = (version) => `
import { state } from './shared.js';
export function open(ws) { ws.send(JSON.stringify({ state, handler: ${version} })); }
export function message(ws) { state.count++; ws.send(JSON.stringify({ state, handler: ${version} })); }
`;

const lifecycleHandler = (version, { importDelay = 0, initDelay = 20, shutdownDelay = 20, failInit = false, upgradeDelay = 0, platformChecks = false, pendingImport = false, pendingInit = false, platformMarker = false } = {}) => key => `
import { state } from './shared.js';
const lifecycle = globalThis[${JSON.stringify(key)}];
const id = crypto.randomUUID();
lifecycle.events.push(['load', ${version}, id]);
await new Promise(resolve => setTimeout(resolve, ${importDelay}));
${pendingImport ? 'await new Promise(resolve => { lifecycle.releaseImport = resolve; });' : ''}
let captured;
let timer;
const subscriptionData = { [Symbol.for('adapter-uws.ws.subscriptions')]: new Set() };
const subscriptionSocket = { getUserData: () => subscriptionData, subscribe() {}, unsubscribe() {} };
const snapshot = () => ({ state, version: ${version}, id, captured: !!captured });
export async function init({ platform }) {
	lifecycle.events.push(['init:start', ${version}, id]);
	${pendingInit ? 'await new Promise(resolve => { lifecycle.releaseInit = resolve; });' : ''}
	await new Promise(resolve => setTimeout(resolve, ${initDelay}));
	${failInit ? "throw new Error('Initialization failed');" : ''}
	captured = platform;
	${platformMarker ? `platform.initMarker = 'owner-${version}';` : ''}
	${platformChecks ? `subscriptionData[Symbol.for('adapter-uws.ws.platform')] = platform;
	lifecycle.events.push(['platform:check', ${version}, id, await platform.checkSubscribe(subscriptionSocket, 'private')]);
	lifecycle.events.push(['platform:subscribe', ${version}, id, await platform.subscribe(subscriptionSocket, 'private')]);
	lifecycle.events.push(['platform:public', ${version}, id, await platform.subscribe(subscriptionSocket, 'public')]);` : ''}
	timer = setInterval(() => {}, 10000);
	timer.unref();
	lifecycle.active.add(id);
	lifecycle.events.push(['init:end', ${version}, id]);
}
export async function shutdown({ platform }) {
	lifecycle.events.push(['shutdown:start', ${version}, id]);
	await new Promise(resolve => setTimeout(resolve, ${shutdownDelay}));
	${platformChecks ? "platform.unsubscribe(subscriptionSocket, 'public');" : ''}
	clearInterval(timer);
	lifecycle.active.delete(id);
	lifecycle.events.push(['shutdown:end', ${version}, id]);
}
${upgradeDelay ? `export async function upgrade() {
	lifecycle.events.push(['upgrade:start', ${version}, id]);
	await new Promise(resolve => setTimeout(resolve, ${upgradeDelay}));
	lifecycle.events.push(['upgrade:end', ${version}, id]);
	return {};
}` : ''}
export function open(ws) { lifecycle.events.push(['open', ${version}, id]); ws.send(JSON.stringify(snapshot())); }
export function message() { lifecycle.events.push(['message', ${version}, id]); }
export function subscribe(_ws, topic) { lifecycle.events.push(['subscribe', ${version}, id]); ${platformChecks ? "if (topic === 'private') return false;" : ''} }
export function unsubscribe() { lifecycle.events.push(['unsubscribe', ${version}, id]); }
export function resume() { lifecycle.events.push(['resume', ${version}, id]); }
export function close() { lifecycle.events.push(['close', ${version}, id]); }
export function authenticate() { return Response.json(snapshot()); }
`;

// Replace a complete source file so the watcher never reads a truncated save.
async function saveSource(file, source) {
	await writeFile(file + '.next', source);
	// Windows can briefly deny replacement while a watcher has the target
	// open. Retry only the atomic rename, preserving the original save.
	for (let attempt = 0; ; attempt++) {
		try {
			await rename(file + '.next', file);
			return;
		} catch (error) {
			if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
			await delay(20 * 2 ** attempt);
		}
	}
}

async function createFixture(hmr = true, handler = handlerSource(1), options = { allowedOrigins: '*' }, plugins = [], initialRoute = routeSource(1)) {
	const root = await mkdtemp(path.join(fixtureBase, 'app-'));
	const lifecycleKey = `uws-lifecycle:${root}`;
	const lifecycle = globalThis[lifecycleKey] = { events: [], active: new Set() };
	await Promise.all([
		writeFile(path.join(root, 'package.json'), '{"type":"module"}\n'),
		writeFile(path.join(root, 'shared.js'), 'export const state = { id: crypto.randomUUID(), count: 0 };\n'),
		writeFile(path.join(root, 'handler.js'), typeof handler === 'function' ? handler(lifecycleKey) : handler),
		writeFile(path.join(root, 'route.js'), initialRoute)
	]);
	let originalSend;
	let reloads = 0;
	let adapterReloads = 0;
	const clients = [];
	const requests = [];
	const server = await createServer({
		root,
		configFile: false,
		cacheDir: path.join(root, '.cache'),
		logLevel: 'error',
		optimizeDeps: { noDiscovery: true },
		server: { host: '127.0.0.1', port: await freePort(), hmr },
		plugins: [{
			name: 'vite-plugin-sveltekit-setup',
			api: { options: { paths: {}, kit: {}, adapter: { name: 'adapter-uws' } } },
			configureServer(vite) {
				const hot = vite.environments.ssr.hot;
				const send = hot.send;
				hot.send = function (...args) {
					if (args[0]?.type === 'full-reload' || args[0]?.type === 'update') reloads++;
					if (args[0]?.event === 'svelte-adapter-uws:reload') adapterReloads++;
					return send.apply(this, args);
				};
				originalSend = hot.send;
				vite.middlewares.use(async (req, res, next) => {
					requests.push(req.url);
					if (req.url !== '/state') return next();
					try {
						const { state, version } = await vite.environments.ssr.runner.import(path.join(root, 'route.js'));
						res.setHeader('content-type', 'application/json');
						res.end(JSON.stringify({ state, version, initMarker: globalThis.__uws_dev_platform.initMarker ?? null }));
					} catch (error) {
						res.statusCode = 500;
						res.end(String(error));
					}
				});
			}
		}, uws({ handler: './handler.js', ...options }), ...plugins]
	});
	await server.listen();
	const origin = () => `http://127.0.0.1:${server.httpServer.address().port}`;
	return {
		server, lifecycle, requests,
		writeHandlerSource: (source) => saveSource(path.join(root, 'handler.js'), typeof source === 'function' ? source(lifecycleKey) : source),
		removeHandler: () => rm(path.join(root, 'handler.js')),
		get reloads() { return reloads; },
		get adapterReloads() { return adapterReloads; },
		get originalSend() { return originalSend; },
		writeRoute: (version, delay) => saveSource(path.join(root, 'route.js'), routeSource(version, delay)),
		writeHandler: (version) => saveSource(path.join(root, 'handler.js'), handlerSource(version)),
		async http() {
			const response = await fetch(`${origin()}/state`);
			assert.equal(response.status, 200);
			return response.json();
		},
		async authenticate(status = 200) {
			const response = await fetch(`${origin()}/__ws/auth`, {
				method: 'POST', headers: { 'x-requested-with': 'XMLHttpRequest' }, signal: AbortSignal.timeout(3000)
			});
			assert.equal(response.status, status);
			return status === 200 ? response.json() : response.text();
		},
		async rejectedUpgrade() {
			const socket = new WebSocket(origin().replace('http:', 'ws:') + '/ws');
			clients.push(socket);
			return new Promise((resolve, reject) => {
				socket.once('error', error => resolve(error.message));
				socket.once('open', () => { socket.terminate(); reject(new Error('Upgrade unexpectedly succeeded')); });
			});
		},
		async connect() {
			const socket = new WebSocket(origin().replace('http:', 'ws:') + '/ws');
			clients.push(socket);
			const messages = [];
			let socketError;
			socket.on('error', error => { socketError = error; });
			socket.on('message', data => {
				const message = JSON.parse(data.toString());
				if (message.type !== 'welcome') messages.push(message);
			});
			const next = async () => {
				await waitFor(() => { if (socketError) throw socketError; assert.ok(messages.length > 0); });
				return messages.shift();
			};
			return { socket, next, initial: await next() };
		},
		async close() {
			try {
				for (const client of clients) client.terminate();
				lifecycle.releaseImport?.();
				lifecycle.releaseInit?.();
				lifecycle.releaseUpgrade?.();
				await server.close();
				assert.equal(server.environments.ssr.hot.send, originalSend);
			} finally {
				delete globalThis[lifecycleKey];
				await rm(root, { recursive: true, force: true });
			}
		}
	};
}

describe('shared SSR runner hot reload', () => {
	it('recomputes the subscription default when upgrade is removed and restored', async () => {
		const source = (version, guarded) => key => `
			export let upgrade;
			export function init() {
				${guarded ? 'upgrade = () => ({ id: 1 });' : ''}
				globalThis[${JSON.stringify(key)}].version = ${version};
			}
			export function open(ws) { ws.send(JSON.stringify({ version: ${version} })); }
		`;
		const fixture = await createFixture(true, source(1, true));
		try {
			for (const version of [1, 2, 3]) {
				const guarded = version !== 2;
				if (version > 1) await fixture.writeHandlerSource(source(version, guarded));
				await waitFor(() => assert.equal(fixture.lifecycle.version, version));
				const client = await fixture.connect();
				assert.equal(client.initial.version, version);
				for (const frame of [{ type: 'subscribe', topic: 'user:2' }, { type: 'subscribe-batch', topics: ['admin'] }]) {
					client.socket.send(JSON.stringify({ ...frame, ref: version }));
					const ack = await client.next();
					assert.equal(ack.type, guarded ? 'subscribe-denied' : 'subscribed');
					if (guarded) assert.equal(ack.reason, 'FORBIDDEN');
				}
			}
		} finally { await fixture.close(); }
	});

	it('awaits old shutdown and fresh init for WebSocket and authentication requests', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, { initDelay: 80, shutdownDelay: 80 }));
		try {
			const first = await fixture.connect();
			assert.equal(first.initial.captured, true);
			await fixture.http();
			await fixture.writeRoute(2);
			await waitFor(() => assert.ok(fixture.reloads > 0));
			const [second, auth] = await Promise.all([fixture.connect(), fixture.authenticate()]);
			assert.equal(second.initial.captured, true);
			assert.equal(auth.id, second.initial.id);
			assert.notEqual(auth.id, first.initial.id);
			assert.deepEqual(second.initial.state, (await fixture.http()).state);
			assert.deepEqual([...fixture.lifecycle.active], [second.initial.id]);
			assert.deepEqual(fixture.lifecycle.events.filter(([event]) => event.startsWith('init:') || event.startsWith('shutdown:')).map(([event, , id]) => [event, id]), [
				['init:start', first.initial.id], ['init:end', first.initial.id],
				['shutdown:start', first.initial.id], ['shutdown:end', first.initial.id],
				['init:start', second.initial.id], ['init:end', second.initial.id]
			]);
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, , id]) => event === 'close' && id === first.initial.id)));
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
	});

	it('never installs an initial import after a newer handler has initialized', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, { importDelay: 700 }));
		try {
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'load' && version === 1)));
			await fixture.writeHandlerSource(lifecycleHandler(2, { importDelay: 10 }));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 2)));
			const newest = await fixture.connect();
			assert.equal(newest.initial.version, 2);
			await delay(750);
			const later = await fixture.authenticate();
			assert.equal(later.id, newest.initial.id);
			assert.deepEqual(later.state, (await fixture.http()).state);
			assert.equal(fixture.lifecycle.events.some(([event, version]) => event === 'init:start' && version === 1), false);
			assert.deepEqual([...fixture.lifecycle.active], [newest.initial.id]);
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
	});

	it('moves early WebSocket and authentication requests past an unresolved old import', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, { pendingImport: true }));
		let requests;
		try {
			await waitFor(() => assert.equal(typeof fixture.lifecycle.releaseImport, 'function'));
			requests = Promise.all([fixture.connect(), fixture.authenticate()]);
			requests.catch(() => {});
			await waitFor(() => assert.ok(fixture.requests.includes('/__ws/auth')));
			await delay(50);
			await fixture.writeHandlerSource(lifecycleHandler(2));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 2)));
			const [socket, auth] = await requests;
			assert.equal(socket.initial.version, 2);
			assert.equal(auth.id, socket.initial.id);
			assert.equal(fixture.lifecycle.events.some(([event, version]) => event === 'init:start' && version === 1), false);
		} finally { await fixture.close(); await requests?.catch(() => {}); }
	});

	it('lets the runner process another save while a slow user init is pending', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1));
		try {
			await fixture.connect();
			const before = fixture.reloads;
			await fixture.writeHandlerSource(lifecycleHandler(2, { initDelay: 12000 }));
			await waitFor(() => assert.ok(fixture.reloads > before));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:start' && version === 2)));
			await delay(120);
			await fixture.writeHandlerSource(lifecycleHandler(3));
			await waitFor(() => assert.ok(fixture.reloads > before + 1));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'load' && version === 3)));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 3)), 16000);
			const current = await fixture.connect();
			assert.equal(current.initial.version, 3);
			assert.deepEqual([...fixture.lifecycle.active], [current.initial.id]);
		} finally { await fixture.close(); }
	});

	it('loads the handler once a runner reload that outlasted its deadline finishes', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1));
		try {
			const first = await fixture.connect();
			await fixture.http();
			// The route's top-level await holds the runner's full reload past ten seconds.
			await fixture.writeRoute(2, 12000);
			await waitFor(() => assert.ok(fixture.reloads > 0));
			await delay(10500);
			assert.match(await fixture.rejectedUpgrade(), /500/);
			const current = await waitFor(() => fixture.connect(), 8000);
			assert.notEqual(current.initial.id, first.initial.id);
			assert.equal(current.initial.captured, true);
			assert.deepEqual(current.initial.state, (await fixture.http()).state);
			assert.deepEqual([...fixture.lifecycle.active], [current.initial.id]);
		} finally { await fixture.close(); }
	});

	it('exposes initialized platform properties to HTTP routes', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, { platformMarker: true }));
		try {
			await fixture.connect();
			assert.equal((await fixture.http()).initMarker, 'owner-1');
			await fixture.writeHandlerSource(lifecycleHandler(2, { platformMarker: true }));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 2)));
			await fixture.connect();
			assert.equal((await fixture.http()).initMarker, 'owner-2');
		} finally { await fixture.close(); }
	});

	it('fails closed after init errors and recovers with exactly one initialized owner', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1));
		try {
			await fixture.connect();
			await fixture.writeHandlerSource(lifecycleHandler(2, { failInit: true }));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'shutdown:end' && version === 2)));
			assert.match(await fixture.rejectedUpgrade(), /500/);
			await fixture.authenticate(500);
			assert.equal(fixture.lifecycle.active.size, 0);
			// Keep distinct saves outside the watcher's atomic-save coalescing window.
			await delay(120);
			await fixture.writeHandlerSource(lifecycleHandler(3));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 3)));
			const recovered = await fixture.connect();
			assert.equal(recovered.initial.version, 3);
			assert.equal(recovered.initial.captured, true);
			assert.equal((await fixture.authenticate()).id, recovered.initial.id);
			assert.deepEqual([...fixture.lifecycle.active], [recovered.initial.id]);
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
	});

	for (const missing of ['configured handler', 'extensionless dependency', 'computed dependency']) {
		it('keeps an unrelated SSR route incremental while missing its ' + missing, async () => {
			const recoveredHandler = version => handlerSource(version) + 'export function authenticate() { return Response.json({ ready: true }); }';
			const incremental = version => routeSource(version) + 'if (import.meta.hot) import.meta.hot.accept();\n';
			const target = missing === 'configured handler' ? 'missing-handler.js' : 'missing-dependency.js';
			const options = { allowedOrigins: '*', handler: missing === 'configured handler' ? './' + target : './handler.js' };
			const missingImport = missing === 'computed dependency'
				? "const name = './missing-dependency.js'; await import(/* @vite-ignore */ name);\n"
				: "import './missing-dependency';\n";
			// Chokidar delivers the extensionless repair relative to watch.cwd,
			// a parent of the Vite root and different from process.cwd().
			const relative = missing === 'extensionless dependency';
			const plugins = relative ? [{ name: 'parent-watch-cwd', config: () => ({ server: { watch: { cwd: fixtureBase } } }) }] : [];
			const fixture = await createFixture(true, missingImport + recoveredHandler(1), options, plugins, incremental(1));
			try {
				await fixture.authenticate(500);
				const before = await fixture.http();
				const beforeAdapterReloads = fixture.adapterReloads;
				const { root } = fixture.server.config;
				const added = [];
				if (relative) fixture.server.watcher.on('add', file => added.push(file));
				const graph = fixture.server.environments.ssr.moduleGraph;
				const invalidate = graph.invalidateAll;
				let resets = 0;
				graph.invalidateAll = function (...args) { resets++; return invalidate.apply(this, args); };
				try {
					await saveSource(path.join(root, 'route.js'), incremental(2));
					const updated = await waitFor(async () => {
						const route = await fixture.http();
						assert.equal(route.version, 2);
						return route;
					});
					assert.equal(updated.state.id, before.state.id, 'the unaffected shared SSR module keeps its identity');
					assert.equal(resets, 0, 'the adapter did not reset the shared SSR graph');
					assert.equal(fixture.adapterReloads, beforeAdapterReloads, 'no handler retry was scheduled');
					await fixture.authenticate(500);
					await writeFile(path.join(root, target), missing === 'configured handler' ? recoveredHandler(2) : 'export {};');
					await waitFor(async () => assert.equal((await fixture.authenticate()).ready, true));
					const peer = await fixture.connect();
					if (relative) assert.ok(added.some(file => !path.isAbsolute(file) && path.resolve(fixtureBase, file) === path.join(root, target)), 'the repaired file arrived as a relative watcher event');
					assert.equal(peer.initial.handler, missing === 'configured handler' ? 2 : 1);
				} finally { graph.invalidateAll = invalidate; }
			} finally { await fixture.close(); }
		});
	}

	it('recovers after deleting and recreating the handler', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1));
		try {
			await fixture.connect();
			await fixture.removeHandler();
			await waitFor(() => assert.equal(fixture.lifecycle.active.size, 0));
			assert.match(await fixture.rejectedUpgrade(), /500/);
			await fixture.authenticate(500);
			await fixture.writeHandlerSource(lifecycleHandler(2));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 2)));
			const recovered = await fixture.connect();
			assert.equal(recovered.initial.version, 2);
			assert.equal(recovered.initial.captured, true);
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
	});

	for (const phase of ['startup', 'replacement']) it(`awaits ${phase} initialization before admitting a client without Origin`, async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, { initDelay: 300, upgradeDelay: 10 }), {});
		try {
			let initial;
			if (phase === 'replacement') {
				await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event]) => event === 'init:end')));
				initial = (await fixture.connect()).initial;
				await fixture.http();
				await fixture.writeRoute(2);
			}
			const expectedStarts = phase === 'startup' ? 1 : 2;
			await waitFor(() => assert.equal(fixture.lifecycle.events.filter(([event]) => event === 'init:start').length, expectedStarts));
			assert.equal(fixture.lifecycle.events.filter(([event]) => event === 'init:end').length, expectedStarts - 1);
			const current = await fixture.connect();
			assert.equal(current.initial.captured, true);
			if (initial) assert.notEqual(current.initial.id, initial.id);
			const events = fixture.lifecycle.events.filter(([, , id]) => id === current.initial.id).map(([event]) => event);
			assert.ok(events.indexOf('init:end') < events.indexOf('upgrade:start'));
			assert.ok(events.indexOf('upgrade:end') < events.indexOf('open'));
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
	});

	it('keeps subscription gates owned by the module during init and shutdown', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, { platformChecks: true }));
		let second;
		try {
			const first = await fixture.connect();
			assert.deepEqual(fixture.lifecycle.events.filter(([event]) => event.startsWith('platform:')).map(([event, , id, result]) => [event, id, result]), [
				['platform:check', first.initial.id, 'FORBIDDEN'],
				['platform:subscribe', first.initial.id, 'FORBIDDEN'],
				['platform:public', first.initial.id, null]
			]);
			await fixture.http();
			await fixture.writeRoute(2);
			await waitFor(() => assert.ok(fixture.reloads > 0));
			second = await fixture.connect();
			assert.notEqual(second.initial.id, first.initial.id);
			assert.deepEqual(fixture.lifecycle.events.filter(([event]) => event === 'unsubscribe').map(([, , id]) => id), [first.initial.id]);
			assert.equal(fixture.lifecycle.events.filter(([event, , , result]) => event === 'platform:check' && result === 'FORBIDDEN').length, 2);
			assert.equal(fixture.lifecycle.events.filter(([event, , , result]) => event === 'platform:subscribe' && result === 'FORBIDDEN').length, 2);
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
		assert.equal(fixture.lifecycle.events.filter(([event, , id]) => event === 'unsubscribe' && id === second.initial.id).length, 1);
	});

	it('rejects an old async upgrade once the replacement that started during it is ready', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, { initDelay: 400, upgradeDelay: 300 }));
		try {
			await fixture.authenticate();
			await fixture.http();
			const upgrading = fixture.rejectedUpgrade();
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event]) => event === 'upgrade:start')));
			await fixture.writeRoute(2);
			await waitFor(() => assert.equal(fixture.lifecycle.events.filter(([event]) => event === 'init:start').length, 2));
			// The refusal waits for the replacement, so it names a replaced handler.
			assert.match(await upgrading, /503/);
			assert.equal(fixture.lifecycle.events.filter(([event]) => event === 'init:end').length, 2);
			assert.equal(fixture.lifecycle.events.some(([event]) => event === 'open'), false);
			const current = await fixture.connect();
			assert.equal(current.initial.captured, true);
			assert.deepEqual(current.initial.state, (await fixture.http()).state);
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
	});

	it('rejects an upgrade whose ready handler changes before its hook starts', async () => {
		const source = version => key => `
const lifecycle = globalThis[${JSON.stringify(key)}];
lifecycle.events.push(['load', ${version}]);
export function authenticate() { return Response.json({ version: ${version} }); }
${version === 1 ? `export async function upgrade() {
	await new Promise(resolve => { lifecycle.releaseUpgrade = resolve; });
	return { version: 1 };
}` : ''}
export function open(ws) { ws.send(JSON.stringify({ version: ${version}, upgradeVersion: ws.getUserData().version })); }
`;
		const fixture = await createFixture(true, source(1));
		try {
			await fixture.authenticate();
			await fixture.server.watcher.close();
			await fixture.writeHandlerSource(source(2));
			fixture.server.httpServer.prependOnceListener('upgrade', () => queueMicrotask(() => {
				fixture.server.environments.ssr.moduleGraph.invalidateAll();
				fixture.server.environments.ssr.hot.send({ type: 'full-reload' });
			}));
			const upgrading = fixture.rejectedUpgrade();
			upgrading.catch(() => {});
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'load' && version === 2)));
			await waitFor(async () => assert.equal((await fixture.authenticate()).version, 2));
			fixture.lifecycle.releaseUpgrade?.();
			assert.match(await upgrading, /503/);
		} finally { await fixture.close(); }
	});

	it('drops queued data and control frames from a retired connection', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1));
		try {
			const first = await fixture.connect();
			await fixture.http();
			await fixture.writeRoute(2, 300);
			await waitFor(() => assert.ok(fixture.reloads > 0));
			first.socket.send('queued');
			first.socket.send(JSON.stringify({ type: 'subscribe', topic: 'queued', ref: 1 }));
			first.socket.send(JSON.stringify({ type: 'resume', sessionId: 'old', lastSeenSeqs: {} }));
			const current = await fixture.connect();
			assert.notEqual(first.initial.id, current.initial.id);
			await waitFor(() => assert.equal(first.socket.readyState, WebSocket.CLOSED));
			assert.equal(fixture.lifecycle.events.some(([event]) => ['message', 'subscribe', 'resume'].includes(event)), false);
			current.socket.send('new frame');
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, , id]) => event === 'message' && id === current.initial.id)));
		} finally { await fixture.close(); }
	});

	it('retires an initialization superseded by another real runner reload', async () => {
		const fixture = await createFixture(true, lifecycleHandler(1));
		try {
			await fixture.connect();
			const reloads = fixture.reloads;
			await fixture.writeHandlerSource(lifecycleHandler(2, { pendingInit: true }));
			await waitFor(() => assert.ok(fixture.reloads > reloads));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:start' && version === 2)));
			// Keep distinct saves outside the watcher's atomic-save coalescing window.
			await delay(120);
			await fixture.writeHandlerSource(lifecycleHandler(3));
			await waitFor(() => assert.ok(fixture.reloads > reloads + 1));
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'load' && version === 3)));
			assert.equal(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 2), false, 'The second reload must arrive during the previous initialization');
			fixture.lifecycle.releaseInit();
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event, version]) => event === 'init:end' && version === 3)));
			const current = await fixture.connect();
			assert.equal(current.initial.version, 3);
			assert.deepEqual([...fixture.lifecycle.active], [current.initial.id]);
			assert.deepEqual(fixture.lifecycle.events.filter(([event]) => event.startsWith('init:') || event.startsWith('shutdown:')).map(([event, version]) => [event, version]), [
				['init:start', 1], ['init:end', 1], ['shutdown:start', 1], ['shutdown:end', 1],
				['init:start', 2], ['init:end', 2], ['shutdown:start', 2], ['shutdown:end', 2],
				['init:start', 3], ['init:end', 3]
			]);
		} finally { await fixture.close(); }
		assert.equal(fixture.lifecycle.active.size, 0);
	});

	for (const stage of ['import', 'init']) it(`closes safely during pending handler ${stage}`, async () => {
		const fixture = await createFixture(true, lifecycleHandler(1, stage === 'import' ? { importDelay: 400 } : { initDelay: 400 }));
		try {
			await waitFor(() => assert.ok(fixture.lifecycle.events.some(([event]) => event === (stage === 'import' ? 'load' : 'init:start'))));
		} finally { await fixture.close(); }
		await delay(450);
		assert.equal(fixture.lifecycle.active.size, 0);
		assert.equal(fixture.lifecycle.events.some(([event]) => event === 'open'), false);
		assert.equal(fixture.lifecycle.events.filter(([event]) => event === 'shutdown:end').length, stage === 'init' ? 1 : 0);
		assert.equal(fixture.lifecycle.events.filter(([event]) => event === 'init:start').length, stage === 'init' ? 1 : 0);
	});

	it('keeps HTTP and WebSocket state shared after a route-only edit', async () => {
		const fixture = await createFixture();
		try {
			const first = await fixture.connect();
			assert.deepEqual((await fixture.http()).state, first.initial.state);
			await fixture.writeRoute(2, 100);
			await waitFor(async () => assert.equal((await fixture.http()).version, 2));
			const second = await fixture.connect();
			const current = await fixture.http();
			assert.deepEqual(second.initial.state, current.state);
			assert.notEqual(current.state.id, first.initial.state.id);
			assert.equal(first.socket.readyState, WebSocket.CLOSED);
			second.socket.send('increment');
			assert.equal((await second.next()).state.count, 1);
			assert.equal((await fixture.http()).state.count, 1);
		} finally {
			await fixture.close();
		}
	});

	it('reloads an authentication-only handler with the HTTP module graph', async () => {
		const fixture = await createFixture(true, `
import { state } from './shared.js';
export function authenticate() { return Response.json(state); }
`);
		try {
			const first = await fixture.authenticate();
			assert.deepEqual(first, (await fixture.http()).state);
			await fixture.writeRoute(2, 100);
			await waitFor(async () => assert.equal((await fixture.http()).version, 2));
			const second = await fixture.authenticate();
			assert.deepEqual(second, (await fixture.http()).state);
			assert.notEqual(second.id, first.id);
		} finally {
			await fixture.close();
		}
	});

	it('handles overlapping route and handler edits before the next connection', async () => {
		const fixture = await createFixture();
		try {
			await fixture.connect();
			await fixture.http();
			await fixture.writeRoute(2, 300);
			await waitFor(() => assert.ok(fixture.reloads > 0));
			await fixture.writeHandler(2);
			await waitFor(async () => assert.equal((await fixture.http()).version, 2));
			await waitFor(() => assert.ok(fixture.reloads > 1));
			const client = await fixture.connect();
			assert.equal(client.initial.handler, 2);
			assert.deepEqual(client.initial.state, (await fixture.http()).state);
		} finally {
			await fixture.close();
		}
	});

	it('restores the old hot channel and registers reloads again after a restart', async () => {
		const fixture = await createFixture();
		try {
			const first = await fixture.connect();
			assert.deepEqual(first.initial.state, (await fixture.http()).state);
			first.socket.close();
			await waitFor(() => assert.equal(first.socket.readyState, WebSocket.CLOSED));
			const oldHot = fixture.server.environments.ssr.hot;
			const oldSend = fixture.originalSend;
			await fixture.server.restart();
			assert.equal(oldHot.send, oldSend);
			const restarted = await fixture.connect();
			assert.deepEqual(restarted.initial.state, (await fixture.http()).state);
			assert.notEqual(restarted.initial.state.id, first.initial.state.id);
			await fixture.writeRoute(2);
			await waitFor(async () => assert.equal((await fixture.http()).version, 2));
			const reloaded = await fixture.connect();
			assert.deepEqual(reloaded.initial.state, (await fixture.http()).state);
		} finally {
			await fixture.close();
		}
	});

	it('keeps reload subscriptions after reloading every runner entrypoint', async () => {
		const fixture = await createFixture();
		try {
			const first = await fixture.connect();
			assert.deepEqual(first.initial.state, (await fixture.http()).state);
			fixture.server.environments.ssr.hot.send({ type: 'full-reload' });
			const second = await fixture.connect();
			assert.notEqual(second.initial.state.id, first.initial.state.id);
			assert.deepEqual(second.initial.state, (await fixture.http()).state);
			await fixture.writeRoute(2);
			await waitFor(async () => assert.equal((await fixture.http()).version, 2));
			const third = await fixture.connect();
			assert.notEqual(third.initial.state.id, second.initial.state.id);
			assert.deepEqual(third.initial.state, (await fixture.http()).state);
		} finally {
			await fixture.close();
		}
	});

	// A live-module framework: the handler imports a generated registry for
	// its side effects, and the registry loads each live module lazily. On a
	// save the framework re-imports the registry and the edited module, keeps
	// the previous module when the new one fails, and handles the update.
	function liveRegistry(key) {
		let vite;
		return [{
			name: 'test-live-registry',
			enforce: 'pre',
			// The registry's import of the live module must find its file.
			async configureServer(server) {
				vite = server;
				await writeFile(path.join(server.config.root, 'live.js'), liveSource(1));
			},
			resolveId(id) { if (id === '/@test-registry') return '\0test-registry'; },
			load(id) {
				if (id !== '\0test-registry') return;
				return `const box = globalThis[${JSON.stringify(key)}];\nbox.loadLive = () => import('/live.js');\n`;
			},
			async hotUpdate({ file }) {
				if (this.environment.name !== 'ssr' || path.basename(file) !== 'live.js') return;
				const graph = vite.environments.ssr.moduleGraph;
				// At the start of a millisecond, so the import below begins in the same one.
				for (const now = Date.now(); Date.now() === now;);
				for (const mod of graph.getModulesByFile(file) ?? []) graph.invalidateModule(mod);
				const registry = graph.getModuleById('\0test-registry');
				if (registry) graph.invalidateModule(registry);
				const box = globalThis[key];
				const previous = box.live;
				try {
					await vite.environments.ssr.runner.import('/@test-registry');
					box.live = await vite.environments.ssr.runner.import('/live.js');
				} catch {
					box.live = previous;
				}
				box.saves++;
				// Work the reload started gets a moment to begin before Vite continues.
				await delay(50);
				return [];
			}
		}, {
			// The adapter has seen the update by the time this hook runs.
			name: 'test-live-registry:updated',
			enforce: 'post',
			hotUpdate({ file }) {
				if (this.environment.name === 'ssr' && path.basename(file) === 'live.js') globalThis[key].updates++;
			}
		}];
	}
	const liveSource = version => `import { state } from './shared.js';\nexport { state };\nexport const version = ${version};\n`;
	const registryHandler = key => `
import '/@test-registry';
const box = globalThis[${JSON.stringify(key)}];
box.handlerLoads++;
await (box.gate ?? new Promise(resolve => setTimeout(resolve, 300)));
const current = async () => box.live ??= await box.loadLive();
export async function open(ws) { const live = await current(); ws.send(JSON.stringify({ state: live.state, version: live.version })); }
export async function message(ws, { data }) {
	const live = await current();
	if (Buffer.from(data).toString() === 'increment') live.state.count++;
	ws.send(JSON.stringify({ state: live.state, version: live.version }));
}
`;
	async function liveRegistryFixture(gate) {
		const key = 'uws-live-registry:' + crypto.randomUUID();
		const box = globalThis[key] = { handlerLoads: 0, saves: 0, updates: 0, gate };
		const fixture = await createFixture(true, registryHandler(key), undefined, [liveRegistry(key)]);
		const writeLive = source => saveSource(path.join(fixture.server.config.root, 'live.js'), source);
		return { fixture, box, writeLive, close: async () => { try { await fixture.close(); } finally { delete globalThis[key]; } } };
	}
	async function read(client, command = 'read') {
		client.socket.send(command);
		return client.next();
	}

	it('leaves a registry re-import of a good live-module save to the framework', async () => {
		const { fixture, box, writeLive, close } = await liveRegistryFixture();
		try {
			const client = await fixture.connect();
			assert.equal(client.initial.version, 1);
			assert.equal((await read(client, 'increment')).state.count, 1);
			const shared = client.initial.state.id;
			assert.equal((await fixture.http()).state.id, shared);
			const loads = box.handlerLoads;
			await delay(100);
			await writeLive(liveSource(2));
			await waitFor(() => assert.ok(box.saves >= 1));
			await waitFor(async () => assert.equal((await read(client)).version, 2));
			// Anything the adapter would start for the save has begun by now.
			await delay(500);
			assert.equal(box.handlerLoads, loads, 'The save must not reload the handler');
			assert.equal(client.socket.readyState, WebSocket.OPEN, 'The save must not close connections');
			assert.deepEqual((await read(client)).state, { id: shared, count: 1 });
			assert.deepEqual((await fixture.http()).state, { id: shared, count: 1 }, 'The shared module must keep its one evaluation');
		} finally { await close(); }
	});

	it('keeps the previous live module and HTTP on one shared instance after a broken registry save', async () => {
		const { fixture, box, writeLive, close } = await liveRegistryFixture();
		try {
			const client = await fixture.connect();
			assert.equal((await read(client, 'increment')).state.count, 1);
			const shared = client.initial.state.id;
			await delay(100);
			await writeLive(liveSource(2) + 'export const broken = (() => {;\n');
			await waitFor(() => assert.ok(box.saves >= 1));
			await delay(500);
			const kept = await waitFor(async () => {
				const fresh = await fixture.connect();
				assert.equal(fresh.initial.version, 1);
				return fresh;
			});
			assert.deepEqual(kept.initial.state, { id: shared, count: 1 });
			assert.deepEqual((await fixture.http()).state, { id: shared, count: 1 }, 'HTTP must read the instance the kept module uses');
			await delay(100);
			await writeLive(liveSource(3));
			await waitFor(async () => assert.equal((await read(kept)).version, 3));
			assert.deepEqual((await read(kept)).state, { id: shared, count: 1 });
			assert.deepEqual((await fixture.http()).state, { id: shared, count: 1 });
		} finally { await close(); }
	});

	for (const event of ['add', 'change']) it(`keeps a framework-loaded module and HTTP on one shared instance when its file fires ${event} during the first handler load`, async () => {
		const { promise: gate, resolve: open } = Promise.withResolvers();
		const { fixture, box, close } = await liveRegistryFixture(gate);
		try {
			await waitFor(() => assert.equal(box.handlerLoads, 1));
			const updates = box.updates;
			fixture.server.watcher.emit(event, path.join(fixture.server.config.root, 'live.js'));
			await waitFor(() => assert.ok(box.updates > updates));
			open();
			const client = await fixture.connect();
			assert.equal((await read(client, 'increment')).state.count, 1);
			assert.deepEqual((await fixture.http()).state, { id: client.initial.state.id, count: 1 });
		} finally {
			open();
			await close();
		}
	});

	it('follows an edit during a pending handler reload without rebuilding the module graph', async () => {
		const key = 'uws-pending-reload:' + crypto.randomUUID();
		const box = globalThis[key] = { evaluations: 0 };
		box.first = new Promise(resolve => { box.releaseFirst = resolve; });
		box.rest = new Promise(resolve => { box.releaseRest = resolve; });
		const handler = (version, held) => `
${held ? "import { value } from './dependency.js';" : 'const value = 0;'}
import { state } from './shared.js';
${held ? `const box = globalThis[${JSON.stringify(key)}];
const evaluation = ++box.evaluations;
box.started = evaluation;
await (evaluation === 1 ? box.first : box.rest);` : ''}
export function open(ws) { ws.send(JSON.stringify({ state, handler: ${version}, value })); }
`;
		const fixture = await createFixture(true, handler(1, false), undefined, [{
			// The framework handles these updates; Vite sends the SSR runner none.
			name: 'handled-ssr-updates',
			hotUpdate({ file }) { if (this.environment.name === 'ssr' && path.basename(file) === 'dependency.js') return []; }
		}]);
		const root = fixture.server.config.root;
		const graph = fixture.server.environments.ssr.moduleGraph;
		const invalidateAll = graph.invalidateAll;
		let rebuilds = 0;
		graph.invalidateAll = function (...args) { rebuilds++; return invalidateAll.apply(this, args); };
		try {
			const first = await fixture.connect();
			assert.equal(first.initial.handler, 1);
			await saveSource(path.join(root, 'dependency.js'), 'export const value = 1;\n');
			await delay(100);
			// The runner re-imports the edited handler first. Invalidating it
			// while that import is held makes the adapter's own import evaluate
			// it again, and that one is held as well: a reload of a loaded
			// handler is pending.
			await fixture.writeHandlerSource(handler(2, true));
			await waitFor(() => assert.equal(box.started, 1));
			for (const mod of graph.getModulesByFile(path.join(root, 'handler.js').replaceAll('\\', '/')) ?? []) graph.invalidateModule(mod);
			box.releaseFirst();
			await waitFor(() => assert.equal(box.started, 2));
			const shared = (await fixture.http()).state.id;
			await saveSource(path.join(root, 'dependency.js'), 'export const value = 2;\n');
			await delay(300);
			box.releaseRest();
			const current = await waitFor(async () => {
				const client = await fixture.connect();
				assert.equal(client.initial.handler, 2);
				assert.equal(client.initial.value, 2);
				return client;
			}, 8000);
			assert.equal(rebuilds, 0, 'The edit must not rebuild the whole module graph');
			assert.equal(current.initial.state.id, shared);
			assert.equal((await fixture.http()).state.id, shared);
		} finally {
			box.releaseFirst();
			box.releaseRest();
			graph.invalidateAll = invalidateAll;
			try { await fixture.close(); } finally { delete globalThis[key]; }
		}
	});

	it('follows a handler dependency edit when runner HMR is disabled', async () => {
		const fixture = await createFixture(false, lifecycleHandler(1), undefined, [{
			name: 'delayed-watch-change',
			async watchChange(file, { event }) {
				// Vite waits for every plugin before it invalidates a changed file.
				if (event === 'update' && (path.basename(file) === 'shared.js' || path.basename(file) === 'handler.js')) await delay(100);
			}
		}]);
		try {
			if (!fixture.server.watcher._readyEmitted) await once(fixture.server.watcher, 'ready', { signal: AbortSignal.timeout(5000) });
			await delay(100);
			const first = await fixture.connect();
			assert.deepEqual(first.initial.state, (await fixture.http()).state);
			// HTTP imports the edited module afresh; the handler must follow it.
			await saveSource(path.join(fixture.server.config.root, 'shared.js'), 'export const state = { id: crypto.randomUUID(), count: 0, edited: true };');
			const current = await waitFor(async () => {
				const client = await fixture.connect();
				assert.equal(client.initial.state.edited, true);
				return client;
			}, 8000);
			assert.deepEqual(current.initial.state, (await fixture.http()).state);
			assert.deepEqual([...fixture.lifecycle.active], [current.initial.id]);
			// Direct handler edits also follow slow watchChange hooks with HMR disabled.
			await delay(100);
			await fixture.writeHandlerSource(lifecycleHandler(2));
			const updated = await waitFor(async () => {
				const client = await fixture.connect();
				assert.equal(client.initial.version, 2);
				return client;
			}, 8000);
			assert.deepEqual(updated.initial.state, (await fixture.http()).state);
			assert.deepEqual([...fixture.lifecycle.active], [updated.initial.id]);
		} finally { await fixture.close(); }
	});

	it('follows handler and shared dependency edits when legacy HMR is disabled', async () => {
		const root = await mkdtemp(path.join(fixtureBase, 'legacy-no-hmr-'));
		const lifecycleKey = `uws-legacy-no-hmr:${root}`;
		const lifecycle = globalThis[lifecycleKey] = { events: [], active: new Set() };
		await Promise.all([
			writeFile(path.join(root, 'package.json'), '{"type":"module"}\n'),
			writeFile(path.join(root, 'shared.js'), 'export const state = { id: crypto.randomUUID(), count: 0, edited: false };\n'),
			writeFile(path.join(root, 'route.js'), "export { state } from './shared.js';\n"),
			writeFile(path.join(root, 'handler.js'), lifecycleHandler(1)(lifecycleKey))
		]);
		let originalOnFileChange;
		let originalOnFileDelete;
		let originalSsrWatchChange;
		let ssrGraph;
		let ssrContainer;
		const server = await createServer({
			root, configFile: false, cacheDir: path.join(root, '.cache'), logLevel: 'error',
			optimizeDeps: { noDiscovery: true }, server: { host: '127.0.0.1', port: await freePort(), hmr: false },
			plugins: [
				{
					name: 'capture-graph',
					enforce: 'pre',
					configureServer(vite) {
						ssrGraph = vite.environments?.ssr?.moduleGraph ?? vite.moduleGraph;
						originalOnFileChange = ssrGraph.onFileChange;
						originalOnFileDelete = ssrGraph.onFileDelete;
						ssrContainer = vite.environments?.ssr?.pluginContainer ?? vite.pluginContainer;
						originalSsrWatchChange = ssrContainer?.watchChange;
						vite.middlewares.use(async (req, res, next) => {
							if (req.url !== '/state') return next();
							const { state } = await vite.ssrLoadModule(path.join(root, 'route.js'));
							res.setHeader('content-type', 'application/json');
							res.end(JSON.stringify(state));
						});
					}
				},
				uws({ handler: './handler.js', allowedOrigins: '*' }),
				{
					name: 'delayed-watch-change',
					async watchChange(file, { event }) {
						if (path.basename(file) !== 'shared.js' && path.basename(file) !== 'handler.js') return;
						if (event === 'update' || event === 'delete' || event === 'create') {
							await delay(100);
							if (event === 'create' && path.basename(file) === 'handler.js') lifecycle.createHookSettled = true;
						}
					}
				}
			]
		});
		const sockets = [];
		try {
			await server.listen();
			if (!server.watcher._readyEmitted) await once(server.watcher, 'ready', { signal: AbortSignal.timeout(5000) });
			await delay(100);
			const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
			const both = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const message = await new Promise((resolve, reject) => {
					ws.on('error', reject);
					ws.on('message', data => { const body = JSON.parse(data.toString()); if (body.type !== 'welcome') resolve(body); });
				});
				ws.terminate();
				return { ws: message, http: await (await fetch(origin + '/state')).json() };
			};
			const first = await waitFor(both);
			assert.equal(first.ws.version, 1);
			assert.deepEqual(first.ws.state, first.http);
			assert.deepEqual([...lifecycle.active], [first.ws.id]);

			await saveSource(path.join(root, 'shared.js'), 'export const state = { id: crypto.randomUUID(), count: 0, edited: true };\n');
			const afterShared = await waitFor(async () => {
				const current = await both();
				assert.equal(current.ws.state.edited, true);
				assert.deepEqual(current.ws.state, current.http);
				return current;
			}, 8000);
			assert.notEqual(afterShared.ws.state.id, first.ws.state.id);
			assert.deepEqual([...lifecycle.active], [afterShared.ws.id]);

			await delay(100);
			await saveSource(path.join(root, 'handler.js'), lifecycleHandler(2)(lifecycleKey));
			const afterHandler = await waitFor(async () => {
				const current = await both();
				assert.equal(current.ws.version, 2);
				assert.deepEqual(current.ws.state, current.http);
				return current;
			}, 8000);
			assert.notEqual(afterHandler.ws.id, afterShared.ws.id);
			assert.deepEqual([...lifecycle.active], [afterHandler.ws.id]);

			// Deleting and recreating the handler waits for slow watchChange hooks
			// and reloads cleanly once.
			await delay(100);
			await rm(path.join(root, 'handler.js'));
			await waitFor(() => assert.equal(lifecycle.active.size, 0), 8000);
			lifecycle.createHookSettled = false;
			await writeFile(path.join(root, 'handler.js'), lifecycleHandler(3)(lifecycleKey));
			const afterRecreate = await waitFor(async () => {
				const current = await both();
				assert.equal(current.ws.version, 3);
				assert.deepEqual(current.ws.state, current.http);
				return current;
			}, 8000);
			assert.equal(lifecycle.createHookSettled, true);
			assert.deepEqual([...lifecycle.active], [afterRecreate.ws.id]);
		} finally {
			for (const ws of sockets) ws.terminate();
			await server.close();
			assert.equal(ssrGraph.onFileChange, originalOnFileChange);
			assert.equal(ssrGraph.onFileDelete, originalOnFileDelete);
			if (ssrContainer) assert.equal(ssrContainer.watchChange, originalSsrWatchChange);
			assert.equal(lifecycle.active.size, 0);
			delete globalThis[lifecycleKey];
			await rm(root, { recursive: true, force: true });
		}
	});

	// A later coordinator may hand on the update function it received, wrap
	// it, or filter the environments it updates. One that starts a timer which
	// reports a file event later must not have that event taken for a call
	// back into the chain.
	const laterCoordinators = {
		emitting: (previous, root) => {
			let once = true;
			return (s, u) => {
				if (once) { once = false; setTimeout(() => s.watcher.emit('change', path.join(root, 'shared.js')), 200); }
				return previous(s, u);
			};
		},
		chained: (previous) => (s, u) => previous(s, u),
		wrapping: (previous) => (s, u) => previous(s, (environment) => u(environment)),
		filtering: (previous) => (s, u) => previous(s, (environment) => environment.name === 'client' || environment.name === 'ssr' ? u(environment) : undefined)
	};
	for (const [kind, later] of Object.entries(laterCoordinators)) it(`runs coordinators other plugins assigned before and after the adapter on the legacy path (${kind})`, async () => {
		// Without the SvelteKit 3 setup plugin the adapter uses the legacy graph
		// and Vite's environment update coordinator.
		const root = await mkdtemp(path.join(fixtureBase, 'legacy-'));
		await Promise.all([
			writeFile(path.join(root, 'package.json'), '{"type":"module"}\n'),
			writeFile(path.join(root, 'shared.js'), 'export const state = { id: crypto.randomUUID() };\n'),
			writeFile(path.join(root, 'route.js'), "export { state } from './shared.js';\n"),
			writeFile(path.join(root, 'handler.js'), "import { state } from './shared.js';\nexport function open(ws) { ws.send(JSON.stringify({ state })); }\n")
		]);
		const calls = [];
		const runUpdates = (server, update) => Promise.all(Object.values(server.environments).map(environment => update(environment)));
		const server = await createServer({
			root, configFile: false, cacheDir: path.join(root, '.cache'), logLevel: 'error',
			optimizeDeps: { noDiscovery: true }, server: { host: '127.0.0.1', port: await freePort() },
			plugins: [
				{ name: 'earlier', enforce: 'pre', configureServer(vite) { vite.config.server.hotUpdateEnvironments = (s, u) => { calls.push('earlier'); return runUpdates(s, u); }; } },
				uws({ handler: './handler.js', allowedOrigins: '*' }),
				{ name: 'later', configureServer(vite) {
					const previous = vite.config.server.hotUpdateEnvironments;
					const next = later(previous, root);
					vite.config.server.hotUpdateEnvironments = (s, u) => { calls.push('later'); return next(s, u); };
					vite.middlewares.use(async (req, res, next) => {
						if (req.url !== '/state') return next();
						const { state } = await vite.ssrLoadModule(path.join(root, 'route.js'));
						res.end(JSON.stringify(state));
					});
				} }
			]
		});
		const sockets = [];
		try {
			await server.listen();
			const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
			const both = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const message = await new Promise((resolve, reject) => {
					ws.on('error', reject);
					ws.on('message', data => { const body = JSON.parse(data.toString()); if (body.type !== 'welcome') resolve(body); });
				});
				ws.terminate();
				return { ws: message.state, http: await (await fetch(origin + '/state')).json() };
			};
			const first = await waitFor(both);
			assert.deepEqual(first.ws, first.http);
			await saveSource(path.join(root, 'shared.js'), 'export const state = { id: crypto.randomUUID(), edited: true };\n');
			const after = await waitFor(async () => { const current = await both(); assert.equal(current.ws.edited, true); assert.deepEqual(current.ws, current.http); return current; }, 8000);
			assert.notEqual(after.ws.id, first.ws.id);
			if (kind === 'emitting') {
				// The timer's event has gone through; a later edit still reloads.
				await delay(400);
				await saveSource(path.join(root, 'shared.js'), 'export const state = { id: crypto.randomUUID(), edited: 2 };\n');
				await waitFor(async () => { const current = await both(); assert.equal(current.ws.edited, 2); assert.deepEqual(current.ws, current.http); }, 8000);
			}
			assert.deepEqual(calls.slice(0, 2), ['later', 'earlier'], 'Both assigned coordinators must run, the later around the earlier: ' + calls.join(','));
		} finally {
			for (const ws of sockets) ws.terminate();
			await server.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('loads and reloads a handler option naming a directory as Vite resolves it', async () => {
		const root = await mkdtemp(path.join(fixtureBase, 'dir-handler-'));
		const source = (which, version) => `export function open(ws) { ws.send(JSON.stringify({ which: ${JSON.stringify(which)}, version: ${version} })); }\n`;
		await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
		await mkdir(path.join(root, 'ws'));
		await writeFile(path.join(root, 'ws', 'package.json'), JSON.stringify({ exports: { '.': { node: './node.js', import: './esm.js', default: './def.js' } } }));
		for (const which of ['node', 'esm', 'def', 'index']) await writeFile(path.join(root, 'ws', which + '.js'), source(which, 1));
		const server = await createServer({
			root, configFile: false, cacheDir: path.join(root, '.cache'), logLevel: 'error',
			optimizeDeps: { noDiscovery: true }, server: { host: '127.0.0.1', port: await freePort() },
			plugins: [uws({ handler: './ws', allowedOrigins: '*' })]
		});
		const sockets = [];
		try {
			await server.listen();
			const container = server.environments?.ssr?.pluginContainer;
			const dir = path.join(root, 'ws').split(path.sep).join('/');
			const resolved = container ? await container.resolveId(dir) : await server.pluginContainer.resolveId(dir, undefined, { ssr: true });
			const expected = path.basename(resolved.id.split('?')[0], '.js');
			const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
			const message = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const body = await new Promise((resolve, reject) => {
					ws.on('error', reject);
					ws.on('message', data => { const parsed = JSON.parse(data.toString()); if (parsed.type !== 'welcome') resolve(parsed); });
				});
				ws.terminate();
				return body;
			};
			assert.deepEqual(await waitFor(message), { which: expected, version: 1 });
			// The handler is the file Vite resolved, so an edit to it reloads. An
			// edit within the first moments after startup can go unreported on
			// Windows, for any handler, so give the watcher a second.
			await delay(1000);
			await saveSource(path.join(root, 'ws', expected + '.js'), source(expected, 2));
			await waitFor(async () => assert.deepEqual(await message(), { which: expected, version: 2 }), 8000);
		} finally {
			for (const ws of sockets) ws.terminate();
			await server.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('serves HTTP and WebSockets when runner HMR is disabled', async () => {
		const fixture = await createFixture(false);
		try {
			const client = await fixture.connect();
			assert.deepEqual(client.initial.state, (await fixture.http()).state);
			client.socket.send('increment');
			assert.equal((await client.next()).state.count, 1);
			assert.equal((await fixture.http()).state.count, 1);
			assert.equal(fixture.server.environments.ssr.hot.send, fixture.originalSend);
		} finally {
			await fixture.close();
		}
	});
});
