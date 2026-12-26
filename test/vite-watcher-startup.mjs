import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import uws from '../src/vite.js';
import { snapshotHandlerFiles, watchHandlerFiles } from '../src/vite-handler-watch.js';
// Vite 5 to 7 read port 0 as their default port. Test apps of several processes
// would then follow one another on it and get each other's connections.
import { freePort } from './helpers/free-port.js';
const { createServer, version } = await import(process.env.VITE_WATCHER_ENTRY || 'vite');
if (process.env.EXPECTED_VITE_MAJOR) assert.equal(version.split('.')[0], process.env.EXPECTED_VITE_MAJOR);
const base = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'uws-startup-watch-')));
const ownedServers = new Set();
after(async () => {
	await Promise.all([...ownedServers].map(server => server.close()));
	assert.ok(path.basename(base).startsWith('uws-startup-watch-'));
	await rm(base, { recursive: true, force: true });
});
const vite5 = Number(version.split('.')[0]) === 5;
const viteFile = file => file.replaceAll('\\', '/');

async function until(check) {
	const deadline = Date.now() + 7000;
	for (;;) {
		try { return await check(); } catch (error) {
			if (Date.now() >= deadline) throw error;
			await delay(15);
		}
	}
}

async function waitForWatchedFile(watcher, file) {
	if (!watcher._readyEmitted) await once(watcher, 'ready', { signal: AbortSignal.timeout(5000) });
	// Chokidar can announce ready while the source directory scan is pending.
	await until(() => assert.ok(watcher.getWatched()[path.dirname(file)]?.includes(path.basename(file)),
		'The native watcher must attach to ' + file));
}

// The operating system may report one save as several change events. Each is a
// save to Vite, and a new instance of the module, so a test that counts
// evaluations or compares instances runs with `watch: null` and reports a save once.
function saveOnce(server, file, source) {
	writeFileSync(file, source);
	server.watcher.emit('change', viteFile(file));
}

async function boundedPreload(promise, label, timeout = 5000) {
	let timer;
	try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), timeout); })]); }
	finally { clearTimeout(timer); }
}

async function fixture({ shape = 'auto', mode = 'legacy', startup = 'change', dropBackend = true, sharedPlugin, beforePreload, observerPost = false, watchCwd = false, handlerQuery = '', loaderCase, onWatchChange, hmr, latePlugin } = {}) {
	const root = await mkdtemp(path.join(base, 'app-'));
	const key = 'watcher-lifecycle:' + root;
	const life = globalThis[key] = { events: [], active: new Set(), failures: 0, failureVersions: [], error: new Error('shared startup failure') };
	const directory = path.join(root, 'src', ['directory', 'custom', 'custom-outside'].includes(shape) ? 'handler' : '');
	await mkdir(directory, { recursive: true });
	const handler = shape === 'custom-outside' ? path.join(root, 'src', 'custom.js') : path.join(directory, shape.startsWith('custom') ? 'custom.js' : shape === 'directory' ? 'index.js' : 'hooks.ws.js');
	const handlerId = handler + handlerQuery;
	const shared = path.join(root, watchCwd ? 'src/SharedCase.js' : 'src/shared.js');
	const sharedEntries = startup === 'query-siblings';
	const metrics = path.join(root, sharedEntries ? 'src/registry-entry' : 'src/metrics.js');
	if (sharedEntries) await mkdir(metrics);
	const dependency = startup.includes('-dependency');
	const vite5Dependency = vite5 && startup === 'during-import-dependency-native';
	const handlerDuringMetrics = startup.includes('-metrics-handler-change');
	const unrelated = path.join(root, 'src/unrelated.js');
	const racedFile = dependency ? shared : startup.includes('-metrics') ? metrics : handler;
	const sharedSource = value => 'export const state = { id: crypto.randomUUID(), count: 0, revision: ' + value + ' };\n';
	const metricsSource = value => 'export default { version: ' + value + ', id: crypto.randomUUID() };\n';
	const source = value => `import { state } from '${['directory', 'custom'].includes(shape) ? '../' : './'}${path.basename(shared)}${watchCwd ? '?room' : ''}';
export const id = crypto.randomUUID();
const life = globalThis[${JSON.stringify(key)}];
export const version = ${value};
${sharedEntries ? 'export default { version, id };' : ''}
${startup.endsWith('-shared-error') ? 'life.failures++; life.failureVersions.push(version); throw life.error;' : ''}
let registry;
export function init({ platform }) { registry = platform.metrics; life.events.push(['init', version, id]); life.active.add(id); ${vite5Dependency ? "(life.dependencyRevisions ??= []).push(state.revision);" : ""} }
export function shutdown() { life.events.push(['shutdown', version, id]); life.active.delete(id); }
export function open(ws) { state.count++; ws.send(JSON.stringify({ version, id, state, metrics: registry, events: life.events, active: [...life.active] })); }
`;
	await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
	await writeFile(path.join(root, 'index.html'), '<p>watcher</p>');
	await writeFile(shared, sharedSource(1));
	await writeFile(unrelated, 'export const revision = 1;\n');
	await writeFile(handler, source(1));
	if (racedFile === metrics) await writeFile(metrics, metricsSource(1));
	if (shape.startsWith('custom')) await writeFile(path.join(directory, 'index.js'), source(0));
	let releaseResolver, notifyResolver;
	const resolverReleased = new Promise(resolve => { releaseResolver = resolve; });
	const resolverStarted = new Promise(resolve => { notifyResolver = resolve; });
	let releaseSource, notifyRead;
	const sourceRead = new Promise(resolve => { notifyRead = resolve; });
	const sourceReleased = new Promise(resolve => { releaseSource = resolve; });
	let firstSource = true;
	let configurations = 0;
	let broadcasts = 0;
	let preloaded;
	let observerServer;
	let finishTransform, notifyHeld, notifySettled;
	const transformReleased = new Promise(resolve => { finishTransform = resolve; });
	const held = new Promise(resolve => { notifyHeld = resolve; });
	const transformSettled = new Promise(resolve => { notifySettled = resolve; });
	let delayedTransform = false;
	let finishJoinedImport;
	const joinedImport = new Promise(resolve => { finishJoinedImport = resolve; });
	let finishUpdate;
	const updateFinished = new Promise(resolve => { finishUpdate = resolve; });
	let updates = 0;
	let backendChanges = 0;
	const notifications = [];
	let readyMutation;
	let resolveMutation;
	const mutated = new Promise(resolve => { resolveMutation = resolve; });
	const externalWrite = loaderCase?.startsWith('external');
	const load = (server, file) => mode === 'runner'
		? server.environments.ssr.runner.import(viteFile(file))
		: server.ssrLoadModule(viteFile(file));
	const adapter = { name: 'adapter-uws', ...(racedFile === metrics || sharedEntries ? { websocketMetrics: metrics } : {}) };
	const alias = { 'watcher-handler': handler };
	const options = shape === 'auto' ? {} : { handler: shape === 'alias' ? 'watcher-handler' : ['directory', 'custom', 'custom-outside'].includes(shape) ? './src/handler' : './src/hooks.ws.js' };
	const plugins = [{
		name: 'vite-plugin-sveltekit-setup',
		enforce: 'pre',
		load: { order: 'pre', async handler(id) {
			if (watchCwd && id === 'virtual:uws-watch-cwd') return 'export const virtualMarker = true;\n';
			if (!loaderCase || viteFile(id) !== viteFile(handlerId)) return;
			const before = readFileSync(handler, 'utf8');
			if (!firstSource) return (loaderCase === 'post' || loaderCase === 'external-once') ? undefined : '// compiled input\n' + before;
			firstSource = false;
			if (externalWrite) {
				notifyRead();
				await sourceReleased;
				return '// compiled input\n' + before;
			}
			await Promise.resolve();
			writeFileSync(handler, source(2));
			return '// compiled input\n' + readFileSync(handler, 'utf8');
		} },
		async transform(code, id) {
			if (!startup.startsWith('during-import') || delayedTransform || viteFile(id) !== viteFile(racedFile)) return;
			delayedTransform = true;
			const changed = handlerDuringMetrics ? handler : startup.endsWith('-unrelated') ? unrelated : racedFile;
			if ((dependency || handlerDuringMetrics) && startup.endsWith('-native')) {
				await waitForWatchedFile(observerServer.watcher, changed);
			}
			writeFileSync(changed, changed === unrelated ? 'export const revision = 2;\n' : changed === shared ? sharedSource(2) : changed === metrics ? metricsSource(2) : source(2));
			if ((dependency || handlerDuringMetrics) && !startup.endsWith('-native')) observerServer.watcher.emit('change', viteFile(changed));
			let timer;
			try {
				const released = startup.startsWith('during-import-joined') ? Promise.all([updateFinished, joinedImport]) : updateFinished;
				await Promise.race([released, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The update and joined import must arrive while the first transform is held')), 5000); })]);
			} finally { clearTimeout(timer); }
			notifyHeld();
			if (startup.endsWith('-close') || startup.endsWith('-restart')) await transformReleased;
			notifySettled();
			if (startup.endsWith('-reject')) throw new Error('invalidated transform rejection');
		},
		resolveId(id) {
			if (watchCwd && id === 'virtual:uws-watch-cwd') return id;
			if (sharedEntries && viteFile(id) === viteFile(metrics)) return viteFile(handler) + '?registry';
			if (!shape.startsWith('custom') || viteFile(id) !== viteFile(directory)) return;
			if (startup === 'held-selected-resolution') { notifyResolver(); return resolverReleased.then(() => viteFile(handlerId)); }
			return viteFile(handlerId);
		},
		api: { options: mode === 'runner' ? { paths: {}, adapter, alias } : { kit: { adapter, alias } } },
		async configureServer(server) {
			configurations++;
			observerServer = server;
			ownedServers.add(server);
			if (handlerDuringMetrics && startup.endsWith('-native')) {
				const emit = server.watcher._emit;
				server.watcher._emit = function (event, file, ...args) {
					if (event === 'change' && typeof file === 'string' && path.resolve(file) === handler) backendChanges++;
					return emit.call(this, event, file, ...args);
				};
			}
			const hot = server.environments?.ssr?.hot;
			if (hot) {
				const send = hot.send;
				hot.send = function (payload, ...args) {
					if (payload?.type === 'full-reload') broadcasts++;
					return send.call(this, payload, ...args);
				};
			}
			if (startup.startsWith('during-import-joined')) {
				const runner = server.environments.ssr.runner;
				if (dependency && typeof runner.cachedModule === 'function') {
					const cachedModule = runner.cachedModule;
					let sharedFetches = 0;
					runner.cachedModule = function (url, importer) {
						const result = cachedModule.call(this, url, importer);
						if (typeof url === 'string' && path.basename(url.split('?')[0]) === path.basename(shared) && ++sharedFetches === 2) {
							runner.cachedModule = cachedModule;
							finishJoinedImport();
						}
						return result;
					};
				} else {
					const importModule = runner.import;
					let imports = 0;
					runner.import = function (url) {
						const result = importModule.call(this, url);
						if (viteFile(url) === viteFile(dependency ? handler : racedFile) && ++imports === 2) finishJoinedImport();
						return result;
					};
				}
			}
			if (dependency && startup.startsWith('during-import-joined') && !startup.endsWith('-native')) {
				const emit = server.watcher._emit;
				server.watcher._emit = function (event, file, ...args) {
					if (typeof file === 'string' && path.resolve(file) === shared) return this;
					return emit.call(this, event, file, ...args);
				};
			}
			await beforePreload?.(server);
			if (startup === 'held-selected-resolution') {
				const selected = load(server, directory);
				void selected.catch(() => {});
				try {
					await boundedPreload(resolverStarted, 'The selected handler resolver must be pending');
					const route = await boundedPreload(load(server, unrelated), 'An unrelated preload must finish while the selected handler resolver is held');
					assert.equal(route.revision, 1);
				} finally { releaseResolver(); await selected.catch(() => {}); }
			}
			if (startup.endsWith('-unrelated')) await load(server, unrelated);
			if (dropBackend) {
				// Reproduce a lost backend notification without changing the user's
				// watch policy. The adapter still receives real parent-directory events.
				const emit = server.watcher._emit;
				server.watcher._emit = function (event, file, ...args) {
					if (typeof file === 'string' && (path.resolve(file) === handler || path.resolve(file) === metrics)) return this;
					return emit.call(this, event, file, ...args);
				};
			}
			if (startup === 'ready-change' || startup === 'ready-unlink') {
				server.watcher.once('ready', () => {
					readyMutation = setTimeout(() => {
						if (startup === 'ready-unlink') unlinkSync(handler); else writeFileSync(handler, source(2));
						resolveMutation();
					}, 0);
				});
			}

			server.middlewares.use(async (req, res, next) => {
				if (req.url === '/metrics') {
					const registry = await load(server, metrics);
					res.end(JSON.stringify(registry.default));
					return;
				}
				if (req.url !== '/state') return next();
				try {
					const { state } = await load(server, watchCwd ? shared + '?room' : shared);
					res.setHeader('content-type', 'application/json');
					res.end(JSON.stringify(state));
				} catch (error) { res.statusCode = 500; res.end(String(error)); }
			});
			const preload = async () => {
			// A prior plugin can populate the same SSR cache before this plugin
			// has installed its development lifecycle.
			if (sharedEntries) {
				[preloaded] = await Promise.all([load(server, directory), load(server, metrics)]);
			} else if (loaderCase) {
				if (externalWrite) {
					server.watcher.add(handler);
					if (!server.watcher._readyEmitted) await boundedPreload(once(server.watcher, 'ready'), 'The watcher must become ready');
					await delay(100);
				}
				const loading = load(server, directory);
				if (externalWrite) {
					try {
						await boundedPreload(sourceRead, 'The selected loader must read the old file');
						const physicalChange = new Promise(resolve => {
							const raw = (_event, file) => {
								if (path.basename(String(file)) !== path.basename(handler)) return;
								server.watcher.off('raw', raw);
								resolve();
							};
							server.watcher.on('raw', raw);
						});
						writeFileSync(handler, source(2));
						await boundedPreload(physicalChange, 'The file subscription must observe the external save');
					} finally { releaseSource(); }
				}
				preloaded = await loading;
			} else if (!startup.startsWith('ready-') && !startup.startsWith('during-import')) preloaded = await load(server, handlerId);
			if (startup === 'change' || startup === 'restart' && configurations === 2) writeFileSync(handler, source(2));
			if (startup === 'unlink') unlinkSync(handler);
			};
			// Vite 5 initializes its SSR resolver in its own configure hooks.
			// Its post hook is the earliest point that can preload imports.
			if (vite5 || loaderCase === 'post' || sharedEntries) return preload;
			await preload();
		},
		watchChange(file, change) {
			updates++;
			return onWatchChange?.(file, change);
		}
	}, sharedPlugin ?? uws({ ...options, allowedOrigins: '*' }), latePlugin, {
		name: 'late-handler-observer',
		handleHotUpdate({ file }) {
			// Vite 5 invalidates the legacy graph before these hooks. This
			// callback is ordered after the adapter's own handleHotUpdate.
			if (vite5Dependency && path.resolve(file) === shared) finishUpdate();
		},
		configureServer(server) {
			const observe = () => {
				server.watcher.on('change', file => { if (path.resolve(file) === handler) notifications.push('change'); });
				server.watcher.on('all', (event, file) => { if (event === 'change' && path.resolve(file) === handler) notifications.push('all:change'); });
			};
			if (observerPost) return observe;
			observe();
		}
	}];
	// This save has one explicit change event. Exclude its file from the
	// initial scan, since unwatch can leave a native change in flight.
	const watch = startup.endsWith('-unrelated') ? { ignored: [viteFile(unrelated)] }
		: watchCwd ? { cwd: process.platform === 'win32' ? root.toUpperCase() : root } : undefined;
	const server = await createServer({
		root, configFile: false, logLevel: 'silent', plugins,
		optimizeDeps: { noDiscovery: true },
		server: { host: '127.0.0.1', port: await freePort(), hmr, watch,
			hotUpdateEnvironments: async (server, update) => {
				await Promise.all(Object.values(server.environments).map(environment => update(environment)));
				finishUpdate();
			}
		}
	});
	await server.listen();
	const clients = [];
	const origin = () => 'http://127.0.0.1:' + server.httpServer.address().port;
	return {
		server, handler, key, life, source, mutated, held, transformSettled, releaseTransform: () => finishTransform(),
		get preloaded() { return preloaded; },
		get updates() { return updates; },
		get backendChanges() { return backendChanges; },
		notifications,
		get broadcasts() { return broadcasts; },
		async httpMetrics() { return (await fetch(origin() + '/metrics')).json(); },
		async http() {
			const response = await fetch(origin() + '/state', { signal: AbortSignal.timeout(3000) });
			assert.equal(response.status, 200);
			return response.json();
		},
		async connect(application = true) {
			const ws = new WebSocket(origin().replace('http:', 'ws:') + '/ws');
			clients.push(ws);
			// A handler reload closes the socket. The caller may connect again, so
			// it hears of that at once instead of after the whole wait.
			const answered = new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('The requested handler state must arrive')), 7000);
				const end = settle => value => { clearTimeout(timer); settle(value); };
				ws.on('error', end(reject));
				ws.on('close', end(code => reject(new Error('The socket closed with ' + code + ' before the requested handler state'))));
				ws.on('message', value => {
					const frame = JSON.parse(value.toString());
					if (application ? typeof frame.version === 'number' : frame.type === 'welcome') end(resolve)(frame);
				});
			});
			answered.catch(() => {});
			await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
			return answered;
		},
		async close() {
			clearTimeout(readyMutation);
			for (const ws of clients) ws.terminate();
			await server.close();
			ownedServers.delete(server);
			assert.equal(life.active.size, 0, 'Server close releases every handler instance');
			for (const [, , id] of life.events.filter(([kind]) => kind === 'init')) {
				assert.equal(life.events.filter(([kind, , other]) => kind === 'shutdown' && other === id).length, 1);
			}
			delete globalThis[key];
		}
	};
}

if (vite5) it('keeps non-extensible Vite 5 graphs independent through saves and close', async () => {
	let prototype, methods;
	function beforePreload({ moduleGraph: graph }) {
		prototype ??= Object.getPrototypeOf(graph);
		assert.equal(Object.getPrototypeOf(graph), prototype);
		methods ??= Object.getOwnPropertyDescriptors(prototype);
		// Another server using the same class must still read the original methods.
		for (const name of ['invalidateModule', 'getModulesByFile', 'onFileChange', 'onFileDelete']) {
			assert.equal(graph[name], methods[name].value);
		}
		Object.preventExtensions(graph);
	}
	const options = { startup: 'unchanged', dropBackend: false, beforePreload };
	const first = await fixture(options);
	let second;
	try {
		const shared = await first.server.ssrLoadModule('/src/shared.js');
		assert.notEqual(await first.server.ssrLoadModule('/src/unrelated.js'), shared);
		assert.equal(await first.server.ssrLoadModule('/src/shared.js'), shared);
		assert.deepEqual((await first.connect()).state, await first.http());
		await waitForWatchedFile(first.server.watcher, first.handler);
		writeFileSync(first.handler, first.source(2));
		await until(() => assert.ok(first.life.events.some(([kind, version]) => kind === 'init' && version === 2)));
		assert.equal((await first.connect()).version, 2);
		second = await fixture({ ...options, hmr: false, watchCwd: true });
	} finally { await first.close(); }
	try {
		const graph = second.server.moduleGraph;
		assert.equal(Object.isExtensible(graph), false);
		assert.notEqual(graph.invalidateModule, methods.invalidateModule.value);
		const initial = await second.connect();
		// An extensible graph can still install its own hooks while the second is live.
		const ordinary = await fixture({ startup: 'unchanged', hmr: false, watchCwd: true });
		try {
			assert.ok(Object.hasOwn(ordinary.server.moduleGraph, 'onFileChange'));
			assert.notEqual((await ordinary.connect()).state.id, initial.state.id);
		} finally { await ordinary.close(); }
		const relative = path.join('src', 'SharedCase.js');
		const absolute = path.join(second.server.config.root, relative);
		assert.equal(graph.getModulesByFile(viteFile(relative)), graph.getModulesByFile(viteFile(absolute)));
		await waitForWatchedFile(second.server.watcher, relative);
		writeFileSync(absolute, 'export const state = { id: crypto.randomUUID(), count: 0, revision: 2 };');
		await until(() => assert.ok(second.life.events.some(([kind, , id]) => kind === 'init' && id !== initial.id)));
		const fresh = await second.connect();
		assert.equal(fresh.state.revision, 2);
		assert.deepEqual(fresh.state, await second.http());
		unlinkSync(second.handler);
		await until(() => assert.equal(second.life.active.size, 0));
	} finally { await second.close(); }
	assert.deepEqual(Object.getOwnPropertyDescriptors(prototype), methods);
});

if (vite5) it('restores configurable own methods on a non-extensible Vite 5 graph', async () => {
	let graph, descriptors;
	const f = await fixture({
		startup: 'unchanged', dropBackend: false, hmr: false, watchCwd: true,
		beforePreload(server) {
			graph = server.moduleGraph;
			const lookup = graph.getModulesByFile;
			Object.defineProperties(graph, {
				invalidateModule: { configurable: true, value: graph.invalidateModule.bind(graph) },
				getModulesByFile: { configurable: true, get: () => lookup }
			});
			descriptors = Object.getOwnPropertyDescriptors(graph);
			Object.preventExtensions(graph);
		}
	});
	try {
		assert.deepEqual((await f.connect()).state, await f.http());
		const url = '/src/SharedCase.js';
		const shared = await f.server.ssrLoadModule(url);
		graph.invalidateModule(await graph.getModuleByUrl(url, true));
		assert.notEqual(await f.server.ssrLoadModule(url), shared);
		const relative = path.join('src', 'SharedCase.js');
		const nodes = graph.getModulesByFile(viteFile(relative));
		assert.ok(nodes?.size);
		assert.equal(nodes, graph.getModulesByFile(viteFile(path.join(f.server.config.root, relative))));
	} finally { await f.close(); }
	for (const name of ['invalidateModule', 'getModulesByFile']) {
		assert.deepEqual(Object.getOwnPropertyDescriptor(graph, name), descriptors[name]);
	}
});

if (vite5) it('keeps a replaced Vite 5 setup from installing new hooks after it resumes', async () => {
	const sharedPlugin = uws({ allowedOrigins: '*' });
	const options = { sharedPlugin, startup: 'unchanged', hmr: false, watchCwd: true, dropBackend: false };
	let prototype, methods, waiting, release, second;
	const key = 'config:' + base;
	const gate = new Promise(resolve => { release = resolve; });
	globalThis[key] = () => { waiting = true; return gate; };
	const first = fixture({
		...options,
		beforePreload(server) {
			prototype = Object.getPrototypeOf(Object.preventExtensions(server.moduleGraph));
			methods = Object.getOwnPropertyDescriptors(prototype);
			// Older Kit releases expose the adapter through the config file.
			delete server.config.plugins.find(plugin => plugin.name === 'vite-plugin-sveltekit-setup').api;
			writeFileSync(path.join(server.config.root, 'svelte.config.mjs'), `await globalThis[${JSON.stringify(key)}]();`);
		}
	});
	try {
		await until(() => assert.ok(waiting));
		second = await fixture(options);
		release();
		await first;
		assert.deepEqual(Object.getOwnPropertyDescriptors(prototype), methods);
		assert.deepEqual((await second.connect()).state, await second.http());
	} finally {
		release();
		await (await first).close();
		await second?.close();
		delete globalThis[key];
	}
});

if (vite5) for (const method of ['onFileDelete', 'ssrLoadModule']) it(`releases hooks when Vite 5 rejects ${method}`, async () => {
	let captured, prototype, methods;
	try {
		await assert.rejects(fixture({
			startup: 'unchanged', dropBackend: false, hmr: false, watchCwd: true,
			beforePreload(server) {
				captured = server;
				const graph = server.moduleGraph;
				prototype = Object.getPrototypeOf(graph);
				methods = Object.getOwnPropertyDescriptors(prototype);
				const target = method === 'ssrLoadModule' ? server : graph;
				Object.defineProperty(target, method, { value: target[method], writable: false });
				Object.preventExtensions(graph);
			}
		}), new RegExp(method));
		assert.deepEqual(Object.getOwnPropertyDescriptors(prototype), methods);
	} finally {
		await captured.close();
		ownedServers.delete(captured);
	}
	assert.deepEqual(Object.getOwnPropertyDescriptors(prototype), methods);
});

if (vite5) it('reloads a shared dependency through a transparent proxy for a fixed Vite 5 graph', async () => {
	const f = await fixture({
		startup: 'unchanged', dropBackend: false, hmr: false, watchCwd: true,
		beforePreload(server) {
			const graph = Object.preventExtensions(server.moduleGraph);
			server.moduleGraph = new Proxy(graph, { setPrototypeOf: () => false });
		}
	});
	try {
		const initial = await f.connect();
		const relative = path.join('src', 'SharedCase.js');
		await waitForWatchedFile(f.server.watcher, relative);
		writeFileSync(path.join(f.server.config.root, relative), 'export const state = { id: crypto.randomUUID(), count: 0, revision: 2 };');
		await until(() => assert.ok(f.life.events.some(([kind, , id]) => kind === 'init' && id !== initial.id)));
		assert.equal((await f.connect()).state.revision, 2);
	} finally { await f.close(); }
});

const modes = Number(version.split('.')[0]) >= 6 ? ['legacy', 'runner'] : ['legacy'];
for (const mode of modes) describe('startup file reconciliation in ' + mode, { timeout: 60_000 }, () => {
	if (vite5) for (const [method, enforce, copy] of [
		['ensureEntryFromUrl', 'pre'], ['_ensureEntryFromUrl', 'pre'],
		['_getUnresolvedUrlToModule', 'pre'], ['ensureEntryFromUrl', 'post'],
		['ensureEntryFromUrl', 'pre', 'descriptors']
	]) {
		it('keeps inherited ' + method + ' redirects in a ' + enforce + ' plugin on Vite 5' + (copy ? ' with copied descriptors' : ''), async () => {
			const url = '/src/shared.js';
			const other = '/src/unrelated.js';
			let redirect = false;
			const plugin = {
				name: 'redirect-server-import', enforce,
				configureServer(server) {
					const graph = server.moduleGraph;
					class RedirectGraph extends graph.constructor {
						[method](id, ssr, ...args) {
							return super[method](redirect && ssr && id === url ? other : id, ssr, ...args);
						}
					}
					if (copy) return () => {
						const next = new RedirectGraph(graph.resolveId);
						server.moduleGraph = Object.defineProperties(next, Object.getOwnPropertyDescriptors(graph));
					};
					server.moduleGraph = Object.assign(new RedirectGraph(graph.resolveId), graph);
				}
			};
			const f = await fixture({ mode, startup: 'unchanged', dropBackend: false,
				sharedPlugin: [plugin, uws({ allowedOrigins: '*' })] });
			try {
				const shared = await f.server.ssrLoadModule(url);
				const unrelated = await f.server.ssrLoadModule(other);
				assert.notEqual(unrelated, shared);
				redirect = true;
				assert.equal(await f.server.ssrLoadModule(url), unrelated);
				if (copy) {
					const child = Object.create(f.server.moduleGraph);
					const entry = await child.ensureEntryFromUrl(url, true);
					assert.equal(entry.ssrModule, unrelated);
					let calls = 0;
					const delegate = {
						__proto__: f.server.moduleGraph,
						ensureEntryFromUrl(id, ssr, ...args) {
							assert.equal(++calls, 1, 'inherited resolver re-entered');
							return super.ensureEntryFromUrl(id, ssr, ...args);
						}
					};
					const nested = Object.create(delegate, Object.getOwnPropertyDescriptors(f.server.moduleGraph));
					Object.seal(nested);
					assert.equal((await nested.ensureEntryFromUrl(url, true)).ssrModule, unrelated);
				}
				redirect = false;
				assert.equal(await f.server.ssrLoadModule(url), shared);
			} finally { await f.close(); }
		});
	}

	if (vite5) for (const method of ['ensureEntryFromUrl', '_ensureEntryFromUrl', '_getUnresolvedUrlToModule']) {
		const variants = ['before', 'after'];
		if (method === 'ensureEntryFromUrl') variants.push('captured', 'deferred');
		for (const when of variants) it('keeps the ' + method + ' prototype redirect (' + when + ')', async () => {
			const url = '/src/shared.js';
			const other = '/src/unrelated.js';
			let redirect = false;
			let calls = 0;
			let restore;
			const plugin = {
				name: 'redirect-graph-prototype', enforce: 'pre',
				configureServer(server) {
					const graph = server.moduleGraph;
					function install() {
						const prototype = Object.getPrototypeOf(graph);
						const original = prototype[method];
						// A plugin can save the callable from the instance and then
						// forward through it after replacing the prototype method.
						const prior = graph[method];
						prototype[method] = function (id, ssr, ...args) {
							if (this === graph && redirect && ssr && (id === url || id === other)) {
								assert.equal(++calls, 1, 'The saved resolver must not call its replacement');
								if (when === 'captured') return prior.call(this, id, ssr, ...args);
								if (when === 'deferred') return Promise.resolve().then(() => prior.call(this, id, ssr, ...args));
								id = other;
							}
							return original.call(this, id, ssr, ...args);
						};
						restore = () => { prototype[method] = original; };
					}
					if (when !== 'before') return install;
					install();
				}
			};
			let f;
			try {
				f = await fixture({ mode, startup: 'unchanged', dropBackend: false,
					sharedPlugin: [plugin, uws({ allowedOrigins: '*' })] });
				const shared = await f.server.ssrLoadModule(url);
				const unrelated = await f.server.ssrLoadModule(other);
				assert.notEqual(unrelated, shared);
				redirect = true;
				const expected = when === 'captured' || when === 'deferred' ? shared : unrelated;
				assert.equal(await f.server.ssrLoadModule(url), expected);
				assert.equal(calls, 1);
				redirect = false;
				assert.equal(await f.server.ssrLoadModule(url), shared);
			} finally {
				restore?.();
				await f?.close();
			}
		});
	}

	if (vite5) it('keeps the resolver of a proxy that protects its prototype', async () => {
		let original;
		const f = await fixture({ mode, startup: 'unchanged', dropBackend: false,
			beforePreload(server) {
				original = server.moduleGraph.ensureEntryFromUrl;
				server.moduleGraph = new Proxy(server.moduleGraph, { setPrototypeOf: () => false });
			} });
		try {
			assert.equal(f.server.moduleGraph.ensureEntryFromUrl, original);
			assert.deepEqual((await f.connect()).state, await f.http());
		} finally { await f.close(); }
	});

	if (vite5) it('uses the native Vite 5 resolver when a plugin binds invalidation and prevents extensions', async () => {
		const f = await fixture({
			mode, startup: 'unchanged', dropBackend: false,
			beforePreload({ moduleGraph: graph }) {
				graph.invalidateModule = graph.invalidateModule.bind(graph);
				Object.preventExtensions(graph);
			}
		});
		try {
			const graph = f.server.moduleGraph;
			assert.equal(Object.hasOwn(graph, 'ensureEntryFromUrl'), false);
			const url = '/src/shared.js';
			const shared = await f.server.ssrLoadModule(url);
			assert.notEqual(await f.server.ssrLoadModule('/src/unrelated.js'), shared);
			assert.equal(await f.server.ssrLoadModule(url), shared);
			assert.deepEqual((await f.connect()).state, await f.http());
			graph.invalidateModule(await graph.getModuleByUrl(url, true));
			assert.notEqual(await f.server.ssrLoadModule(url), shared);
		} finally { await f.close(); }
	});

	if (vite5) it('restores Vite 5 resolution when a later plugin seals the graph', async () => {
		let load, ensure;
		const f = await fixture({
			mode, startup: 'unchanged', dropBackend: false,
			beforePreload(server) {
				load = server.ssrLoadModule;
				ensure = server.moduleGraph.ensureEntryFromUrl;
			},
			latePlugin: { name: 'seal-module-graph', enforce: 'post',
				configureServer(server) { Object.seal(server.moduleGraph); }
			}
		});
		const graph = f.server.moduleGraph;
		try {
			assert.ok(Object.isSealed(graph));
			assert.notEqual(graph.ensureEntryFromUrl, ensure);
			assert.notEqual(f.server.ssrLoadModule, load);
			assert.deepEqual((await f.connect()).state, await f.http());
		} finally { await f.close(); }
		assert.equal(f.server.ssrLoadModule, load);
		assert.equal(graph.ensureEntryFromUrl, ensure);
	});

	if (vite5) it('respects a resolver installed after a Vite 5 module has loaded', async () => {
		let original, prototype;
		const f = await fixture({ mode, startup: 'unchanged', dropBackend: false,
			beforePreload(server) {
				original = server.moduleGraph.ensureEntryFromUrl;
				prototype = Object.getPrototypeOf(server.moduleGraph);
			} });
		const graph = f.server.moduleGraph;
		const url = '/src/shared.js';
		const other = '/src/unrelated.js';
		const load = () => f.server.ssrLoadModule(url);
		try {
			// A stock graph still gets the fast lookup until the server closes.
			assert.notEqual(graph.ensureEntryFromUrl, original);
			const shared = await load();
			const unrelated = await f.server.ssrLoadModule(other);
			assert.notEqual(unrelated, shared);
			for (const name of ['_ensureEntryFromUrl', '_getUnresolvedUrlToModule']) {
				const original = graph[name];
				graph[name] = function (id, ssr, ...rest) {
					return original.call(this, ssr && id === url ? other : id, ssr, ...rest);
				};
				try { assert.equal(await load(), unrelated); }
				finally { delete graph[name]; }
				assert.equal(await load(), shared);
			}
			assert.equal((await graph.ensureEntryFromUrl(url + '?raw', true)).url, url + '?raw');
			assert.equal((await graph.ensureEntryFromUrl(url, false)).url, url);
		} finally {
			await f.close();
		}
		assert.equal(Object.hasOwn(graph, 'ensureEntryFromUrl'), false);
		assert.equal(graph.ensureEntryFromUrl, original);
		assert.equal(Object.getPrototypeOf(graph), prototype);
	});

	it('shares a dependency after a native watch.cwd change', async () => {
		let graph, lookup;
		const f = await fixture({
			mode, shape: 'directory', startup: 'unchanged', dropBackend: false, watchCwd: true,
			beforePreload(server) {
				graph = server.environments?.ssr?.moduleGraph ?? server.moduleGraph;
				lookup = graph.getModulesByFile;
			}
		});
		try {
			const watcher = f.server.watcher;
			if (!watcher._readyEmitted) await once(watcher, 'ready', { signal: AbortSignal.timeout(5000) });
			const first = await f.connect();
			assert.deepEqual(first.state, await f.http());
			const relative = path.join('src', 'SharedCase.js');
			const absolute = path.join(f.server.config.root, relative);
			assert.equal(graph.getModulesByFile(viteFile(relative)), graph.getModulesByFile(viteFile(absolute)));
			const virtualLoaded = mode === 'runner'
				? await f.server.environments.ssr.runner.import('virtual:uws-watch-cwd')
				: await f.server.ssrLoadModule('virtual:uws-watch-cwd');
			assert.equal(virtualLoaded.virtualMarker, true);
			const virtualMods = graph.getModulesByFile('virtual:uws-watch-cwd');
			assert.ok(virtualMods && virtualMods.size > 0, 'Non-absolute virtual module lookup must still succeed when watch.cwd is set');
			const unrelated = path.join('src', 'unrelated.js');
			assert.equal(graph.getModulesByFile(viteFile(unrelated)), undefined);
			// With watch.cwd both names appear relative to the watched directory.
			await waitForWatchedFile(watcher, unrelated);
			await waitForWatchedFile(watcher, relative);
			const untouched = once(watcher, 'change', { signal: AbortSignal.timeout(5000) });
			writeFileSync(path.join(f.server.config.root, unrelated), 'export const revision = 2;');
			assert.equal((await untouched)[0], unrelated);
			assert.equal((await f.connect()).id, first.id);
			const native = once(watcher, 'change', { signal: AbortSignal.timeout(5000) });
			writeFileSync(absolute, 'export const state = { id: crypto.randomUUID(), count: 0, revision: 2 };');
			assert.equal((await native)[0], relative);
			await until(() => assert.ok(f.life.events.some(([kind, , id]) => kind === 'init' && id !== first.id)));
			const fresh = await f.connect();
			assert.equal(fresh.state.revision, 2);
			assert.notEqual(fresh.state.id, first.state.id);
			assert.deepEqual(fresh.state, await f.http());
		} finally { await f.close(); }
		assert.equal(graph.getModulesByFile, lookup);
	});
	for (const shape of ['auto', 'file', 'directory', 'alias', 'custom', 'custom-outside']) it('loads a missed preloaded edit for ' + shape, async () => {
		const f = await fixture({ mode, shape });
		try {
			if (vite5) await until(() => assert.equal(f.life.events.filter(([kind, value]) => kind === 'init' && value === 2).length, 1));
			const first = await f.connect();
			assert.equal(first.version, 2);
			assert.notEqual(first.id, f.preloaded.id, 'A changed handler retires its stale preloaded namespace');
			assert.deepEqual(first.state, await f.http(), 'HTTP and WebSocket share the same module graph');
			const initial = f.life.events.map(([kind, value]) => [kind, value]);
			if (vite5 && initial.length === 3) assert.deepEqual(initial, [['init', 1], ['shutdown', 1], ['init', 2]]);
			else assert.deepEqual(initial, [['init', 2]]);
			const updates = f.updates;
			f.server.watcher.emit('change', viteFile(f.handler));
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(f.updates, updates, 'The delayed notification cannot invalidate the repaired graph twice');
			assert.equal(f.life.events.length, initial.length);
			assert.deepEqual(first.state, await f.http());
			// The bytes are identical, but this later save is a different file
			// revision and still requests a real reload.
			const stat = statSync(f.handler);
			writeFileSync(f.handler, readFileSync(f.handler));
			utimesSync(f.handler, stat.atime, new Date(stat.mtimeMs + 1000));
			f.server.watcher.emit('change', viteFile(f.handler));
			await until(() => assert.equal(f.life.events.filter(([kind, value]) => kind === 'init' && value === 2).length, 2));
			const next = await f.connect();
			assert.notEqual(next.id, first.id);
			assert.deepEqual(next.state, await f.http());
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [...initial, ['shutdown', 2], ['init', 2]]);
		} finally { await f.close(); }
	});

	if (!vite5 && mode === 'legacy') it('waits for Vite to invalidate a startup edit before admitting the first socket', async () => {
		let enterUpdate, releaseUpdate;
		const updateStarted = new Promise(resolve => { enterUpdate = resolve; });
		const updateReleased = new Promise(resolve => { releaseUpdate = resolve; });
		const f = await fixture({
			mode, shape: 'custom-outside',
			onWatchChange(file, change) {
				if (change.event !== 'update' || path.basename(file) !== 'custom.js') return;
				enterUpdate();
				return updateReleased;
			}
		});
		try {
			await boundedPreload(updateStarted, 'The startup update must reach the watcher hook');
			const upgrading = once(f.server.httpServer, 'upgrade', { signal: AbortSignal.timeout(5000) });
			const connecting = f.connect();
			void connecting.catch(() => {});
			await upgrading;
			const premature = await Promise.race([connecting, delay(60, null)]);
			assert.equal(premature, null, 'The cached old handler must not admit the socket during the startup update');
			assert.deepEqual(f.life.events, []);
			releaseUpdate();
			const current = await connecting;
			assert.equal(current.version, 2);
			assert.notEqual(current.id, f.preloaded.id);
			assert.deepEqual(current.state, await f.http());
			assert.deepEqual(f.life.events.map(([kind, revision]) => [kind, revision]), [['init', 2]]);
		} finally { releaseUpdate(); await f.close(); }
	});

	for (const shape of ['custom', 'custom-outside']) it('keeps an unchanged preloaded namespace for ' + shape, async () => {
		const f = await fixture({ mode, shape, startup: 'unchanged' });
		try {
			const first = await f.connect();
			assert.equal(first.version, 1);
			assert.equal(first.id, f.preloaded.id, 'An unchanged preloaded namespace remains the handler instance');
			assert.deepEqual(first.state, await f.http());
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 1]]);
		} finally { await f.close(); }
	});

	for (const changed of ['first', 'second']) it('owns interleaved reused-plugin snapshots when ' + changed + ' changes', async () => {
		const plugin = uws({ handler: './src/handler', allowedOrigins: '*' });
		let releaseFirst, releaseSecond, firstEntered, secondEntered;
		const firstGate = new Promise(resolve => { releaseFirst = resolve; });
		const secondGate = new Promise(resolve => { releaseSecond = resolve; });
		const firstWaiting = new Promise(resolve => { firstEntered = resolve; });
		const secondWaiting = new Promise(resolve => { secondEntered = resolve; });
		const firstPromise = fixture({ mode, shape: 'custom-outside', startup: changed === 'first' ? 'change' : 'unchanged', sharedPlugin: plugin,
			beforePreload: async () => { firstEntered(); await firstGate; } });
		await firstWaiting;
		const secondPromise = fixture({ mode, shape: 'custom-outside', startup: changed === 'second' ? 'change' : 'unchanged', sharedPlugin: plugin,
			beforePreload: async () => { secondEntered(); await secondGate; } });
		await secondWaiting;
		let first, second;
		try {
			releaseFirst();
			first = await firstPromise;
			if (vite5 && changed === 'first') await until(() => assert.ok(first.life.events.some(([kind, value]) => kind === 'init' && value === 2)));
			const a = await first.connect();
			assert.equal(a.version, changed === 'first' ? 2 : 1);
			if (changed !== 'first') assert.equal(a.id, first.preloaded.id);
			assert.deepEqual(a.state, await first.http());
			// The other server is still inside its earlier configureServer hook.
			await first.close(); first = null;
			releaseSecond();
			second = await secondPromise;
			if (vite5 && changed === 'second') await until(() => assert.ok(second.life.events.some(([kind, value]) => kind === 'init' && value === 2)));
			const b = await second.connect();
			assert.equal(b.version, changed === 'second' ? 2 : 1);
			if (changed !== 'second') assert.equal(b.id, second.preloaded.id);
			assert.deepEqual(b.state, await second.http());
			assert.equal(second.life.active.size, 1);
		} finally {
			releaseFirst(); releaseSecond();
			first ??= await firstPromise;
			second ??= await secondPromise;
			// close is idempotent; both watcher owners must be released.
			await first.close(); await second.close();
		}
	});

	it('treats a missed discovered-handler deletion as a fresh start without a handler', async () => {
		const f = await fixture({ mode, startup: 'unlink' });
		try {
			if (vite5) await until(() => { assert.ok(f.updates > 0); assert.equal(f.life.active.size, 0); });
			await f.connect(false);
			if (vite5 && f.life.events.length) assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 1], ['shutdown', 1]]);
			else assert.deepEqual(f.life.events, []);
			assert.equal(typeof (await f.http()).id, 'string');
		} finally { await f.close(); }
	});

	for (const observerPost of [false, true]) it('delivers preloaded startup edits to a later ' + (observerPost ? 'post hook' : 'configure hook'), async () => {
		const f = await fixture({ mode, startup: 'change', observerPost });
		try {
			await until(() => assert.deepEqual(f.notifications, ['change', 'all:change']));
			const current = await f.connect();
			assert.equal(current.version, 2);
			assert.notEqual(current.id, f.preloaded.id);
			assert.deepEqual(current.state, await f.http());
			const events = f.life.events.slice();
			f.server.watcher.emit('change', viteFile(f.handler));
			f.server.watcher.emit('all', 'change', viteFile(f.handler));
			await new Promise(resolve => setImmediate(resolve));
			assert.deepEqual(f.notifications, ['change', 'all:change']);
			assert.deepEqual(f.life.events, events);
		} finally { await f.close(); }
	});

	for (const hmr of [undefined, false]) it('imports a handler that creates a file and throws once, and retries for its missing import: hmr ' + (hmr ?? true), async () => {
		const f = await fixture({ mode, startup: 'none', dropBackend: false, hmr });
		try {
			await until(async () => assert.equal((await f.connect()).version, 1));
			await waitForWatchedFile(f.server.watcher, f.handler);
			writeFileSync(f.handler, `import { writeFileSync } from 'node:fs';
const life = globalThis[${JSON.stringify(f.key)}];
life.failures++;
writeFileSync(${JSON.stringify(viteFile(path.dirname(f.handler)))} + '/import-' + life.failures + '.log', 'x');
throw new Error('no luck');
`);
			await until(() => assert.ok(f.life.failures > 0));
			await delay(800);
			const { failures } = f.life;
			// One save can reach Vite as two change events.
			assert.ok(failures <= 2, failures + ' imports');
			writeFileSync(f.handler, `import './late-dependency.js';\n` + f.source(3));
			await delay(300);
			writeFileSync(path.join(path.dirname(f.handler), 'late-dependency.js'), 'export {};\n');
			await until(() => assert.deepEqual(f.life.events.at(-1)?.slice(0, 2), ['init', 3]));
			assert.equal((await f.connect()).version, 3);
		} finally { await f.close(); }
	});

	for (const hmr of [undefined, false]) for (const [name, body] of [
		['names in its error', `writeFileSync(file, 'x'); throw new Error('failed, see ' + file);`],
		// Five milliseconds later is after the import failed.
		['writes just after the failure', `setImmediate(() => { const from = Date.now(); while (Date.now() - from < 5); writeFileSync(file, 'x'); }); throw new Error('no luck');`]
	]) it('does not import a handler again for a file that it ' + name + ': hmr ' + (hmr ?? true), async () => {
		const f = await fixture({ mode, startup: 'none', dropBackend: false, hmr });
		try {
			await until(async () => assert.equal((await f.connect()).version, 1));
			await waitForWatchedFile(f.server.watcher, f.handler);
			writeFileSync(f.handler, `import { writeFileSync } from 'node:fs';
const life = globalThis[${JSON.stringify(f.key)}];
life.failures++;
const file = ${JSON.stringify(viteFile(path.dirname(f.handler)))} + '/crash-' + life.failures + '.json';
${body}
`);
			await until(() => assert.ok(f.life.failures > 0));
			await delay(800);
			const { failures } = f.life;
			assert.ok(failures <= 2, failures + ' imports');
		} finally { await f.close(); }
	});

	for (const hmr of [undefined, false]) it('imports a handler again when its missing import appears right after the failure: hmr ' + (hmr ?? true), async () => {
		const f = await fixture({ mode, startup: 'none', dropBackend: false, hmr });
		try {
			await until(async () => assert.equal((await f.connect()).version, 1));
			await waitForWatchedFile(f.server.watcher, f.handler);
			const late = viteFile(path.join(path.dirname(f.handler), 'late-dependency.js'));
			writeFileSync(f.handler, `import { writeFileSync } from 'node:fs';
await import('./late-dependency.js').catch((error) => { setTimeout(() => writeFileSync(${JSON.stringify(late)}, 'export {};'), 20); throw error; });
` + f.source(3));
			await until(() => assert.deepEqual(f.life.events.at(-1)?.slice(0, 2), ['init', 3]));
			assert.equal((await f.connect()).version, 3);
		} finally { await f.close(); }
	});

	for (const setup of ['hmr off', 'slow hotUpdate']) it('loads the new code of a handler that is deleted and created again: ' + setup, async () => {
		const slow = setup === 'slow hotUpdate';
		const f = await fixture({ mode, startup: 'none', dropBackend: false, hmr: slow ? undefined : false, latePlugin: slow && { name: 'slow-hot-update', enforce: 'post', hotUpdate: { order: 'post', handler: () => delay(300) } } });
		try {
			await until(async () => assert.equal((await f.connect()).version, 1));
			await waitForWatchedFile(f.server.watcher, f.handler);
			unlinkSync(f.handler);
			await until(() => assert.equal(f.life.active.size, 0));
			await until(() => f.connect(false));
			writeFileSync(f.handler, f.source(2));
			await until(() => assert.deepEqual(f.life.events.map(([kind]) => kind), ['init', 'shutdown', 'init']));
			// A second load would run here.
			await delay(slow ? 700 : 300);
			assert.equal((await f.connect()).version, 2);
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 1], ['shutdown', 1], ['init', 2]]);
		} finally { await f.close(); }
	});

	it('deduplicates delayed backend notifications for plugins registered after the adapter', async () => {
		const f = await fixture({ mode, startup: 'ready-change' });
		try {
			await f.mutated;
			await until(async () => assert.equal((await f.connect()).version, 2));
			await until(() => assert.deepEqual(f.notifications, ['change', 'all:change']));
			f.server.watcher.emit('change', viteFile(f.handler));
			f.server.watcher.emit('all', 'change', viteFile(f.handler));
			await new Promise(resolve => setImmediate(resolve));
			assert.deepEqual(f.notifications, ['change', 'all:change']);
		} finally { await f.close(); }
	});

	for (const startup of ['ready-change', 'ready-unlink']) it('handles ' + startup + ' at the first timer turn after ready', async () => {
		for (let attempt = 0; attempt < 3; attempt++) {
			const f = await fixture({ mode, startup, dropBackend: false, onWatchChange: () => delay(attempt * 20) });
			try {
				await f.mutated;
				if (startup === 'ready-change') {
					// The first load can read the new file before its change event
					// arrives, which then reloads the handler once more.
					await until(async () => {
						const current = await f.connect();
						assert.equal(current.version, 2);
						assert.deepEqual(current.state, await f.http());
					});
				} else {
					await until(() => { assert.ok(f.updates > 0); assert.equal(f.life.active.size, 0); });
					// Until the deletion has been handled, the handler counts as failed
					// and upgrades answer 500.
					await until(() => f.connect(false));
				}
			} finally { await f.close(); }
		}
	});

	if (mode === 'runner') for (const startup of ['during-import', 'during-import-joined', 'during-import-joined-reject']) it('reconciles a save while the first handler transform is held: ' + startup, async () => {
		const f = await fixture({ mode, startup });
		try {
			await until(async () => assert.equal((await f.connect()).version, 2));
			const current = await f.connect();
			assert.deepEqual(current.state, await f.http());
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 2]]);
		} finally { await f.close(); }
	});

	if (mode === 'runner') for (const startup of ['during-import-dependency', 'during-import-joined-dependency', 'during-import-joined-dependency-reject', 'during-import-dependency-native']) it('keeps the shared dependency current during its first transform: ' + startup, async () => {
		const f = await fixture({ mode, startup, dropBackend: false });
		try {
			// An HTTP request imports the dependency as well while it is held.
			if (startup.includes('-joined')) void f.http().catch(() => {});
			const current = await f.connect();
			assert.equal(current.state.revision, 2);
			assert.deepEqual(current.state, await f.http(), 'HTTP and WebSocket share the dependency namespace');
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 1]]);
		} finally { f.releaseTransform(); await f.close(); }
	});

	if (vite5 && mode === 'legacy') it('keeps one current shared namespace when Vite 5 HMR races its first dependency transform', async () => {
		const f = await fixture({ mode, startup: 'during-import-dependency-native', dropBackend: false });
		try {
			const current = await until(() => f.connect());
			assert.equal(current.state.revision, 2);
			assert.deepEqual(current.state, await f.http(), 'HTTP and WebSocket share the dependency namespace');
			assert.deepEqual(f.life.dependencyRevisions, [2], 'Only the current namespace reaches init');
		} finally { await f.close(); }
	});

	if (mode === 'runner') for (const startup of ['during-import-joined-metrics-handler-change', 'during-import-joined-metrics-handler-change-native']) it('keeps unchanged pending metrics in the handler graph: ' + startup, async () => {
		const f = await fixture({ mode, startup, dropBackend: false });
		try {
			const current = await f.connect();
			assert.equal(current.version, 2);
			assert.equal(current.metrics.version, 1, 'Saving the handler does not change metrics source');
			assert.deepEqual(current.metrics, await f.httpMetrics(), 'An invalidated pending metrics import cannot split the graph');
			assert.deepEqual(current.state, await f.http());
			if (startup.endsWith('-native')) await until(() => assert.ok(f.backendChanges > 0, 'The real watcher must observe the handler save'));
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 2]]);
		} finally { f.releaseTransform(); await f.close(); }
	});

	if (mode === 'runner') it('does not restart a pending handler for an unrelated dependency update', async () => {
		const f = await fixture({ mode, startup: 'during-import-dependency-unrelated', dropBackend: false });
		try {
			const current = await f.connect();
			assert.equal(current.state.revision, 1);
			assert.deepEqual(current.state, await f.http());
			assert.equal(f.updates, 1);
			assert.equal(f.broadcasts, 1);
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 1]]);
		} finally { f.releaseTransform(); await f.close(); }
	});

	if (mode === 'runner') for (const action of ['close', 'restart']) it('retires a pending dependency transform on server ' + action, async () => {
		const f = await fixture({ mode, startup: 'during-import-dependency-' + action, dropBackend: false });
		try {
			await f.held;
			const closed = once(f.server.httpServer, 'close');
			const stopping = action === 'close' ? f.server.close() : f.server.restart();
			await closed;
			f.releaseTransform();
			await Promise.all([stopping, f.transformSettled]);
			if (action === 'close') assert.deepEqual(f.life.events, []);
			else {
				const current = await f.connect();
				assert.equal(current.state.revision, 2);
				assert.deepEqual(current.state, await f.http());
				assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 1]]);
			}
		} finally { f.releaseTransform(); await f.close(); }
	});

	if (mode === 'runner') it('rejects a stale joined registry even when the handler namespace is fresh', async () => {
		const f = await fixture({ mode, startup: 'during-import-joined-metrics' });
		try {
			await until(async () => assert.equal((await f.connect()).metrics.version, 2));
			const current = await f.connect();
			assert.deepEqual(current.state, await f.http());
			assert.deepEqual(current.metrics, await f.httpMetrics());
			assert.deepEqual(f.life.events.map(([kind, value]) => [kind, value]), [['init', 1]]);
		} finally { await f.close(); }
	});

	if (mode === 'runner') it('consumes stale rejection evidence once when fresh code throws the same Error object', async () => {
		const f = await fixture({ mode, startup: 'during-import-joined-shared-error' });
		try {
			await assert.rejects(f.connect(), /Unexpected server response: 500/);
			assert.equal(f.broadcasts, 2, 'One initial reservation and one consumed-identity repair, without a reload loop');
			assert.equal(f.life.failureVersions[0], 1);
			assert.ok(f.life.failureVersions.length >= 2);
			assert.ok(f.life.failureVersions.slice(1).every(version => version === 2), 'Every subsequent evaluation uses fresh source');
			assert.deepEqual(f.life.events, []);
		} finally { await f.close(); }
	});

	if (mode === 'runner') it('routes a replaced server file notification through the live SSR graph', async () => {
		const plugin = uws({ allowedOrigins: '*' });
		const f = await fixture({ mode, startup: 'unchanged', sharedPlugin: plugin });
		try {
			await f.connect();
			const retired = f.server.environments.ssr;
			await f.server.restart();
			await f.connect();
			assert.notEqual(f.server.environments.ssr, retired);
			let retiredInvalidations = 0;
			const invalidate = retired.moduleGraph.invalidateAll;
			retired.moduleGraph.invalidateAll = function (...args) { retiredInvalidations++; return invalidate.apply(this, args); };
			const shared = path.join(path.dirname(f.handler), 'shared.js');
			// Only the replaced server reports this physical save. Its retired
			// coordinator cannot invalidate the live server's SSR graph.
			await f.server.watcher.unwatch(shared);
			writeFileSync(shared, 'export const state = { id: crypto.randomUUID(), count: 0, revision: 2 };\n');
			await plugin.hotUpdate.call({ environment: retired }, { type: 'update', file: viteFile(shared) });
			await until(async () => assert.equal((await f.connect()).state.revision, 2));
			const current = await f.connect();
			assert.deepEqual(current.state, await f.http());
			assert.equal(retiredInvalidations, 0);
			assert.equal(f.life.active.size, 1);
		} finally { await f.close(); }
	});

	it('reconciles the new server after restart and retires the old watcher', async () => {
		const f = await fixture({ mode, startup: 'restart' });
		try {
			const first = await f.connect();
			assert.equal(first.version, 1);
			await f.server.restart();
			if (vite5) await until(() => assert.equal(f.life.events.filter(([kind, value]) => kind === 'init' && value === 2).length, 1));
			const next = await f.connect();
			assert.equal(next.version, 2);
			assert.deepEqual(next.state, await f.http());
			const history = f.life.events.map(([kind, value]) => [kind, value]);
			if (vite5 && history.length === 5) assert.deepEqual(history, [['init', 1], ['shutdown', 1], ['init', 1], ['shutdown', 1], ['init', 2]]);
			else assert.deepEqual(history, [['init', 1], ['shutdown', 1], ['init', 2]]);
		} finally { await f.close(); }
	});

	if (mode === 'runner') it('reconciles a second save arriving during a failed handler retry transform', async () => {
		const root = await mkdtemp(path.join(base, 'retry-race-'));
		const key = 'watcher-retry-race:' + root;
		const life = globalThis[key] = { events: [], active: new Set() };
		const srcDir = path.join(root, 'src');
		await mkdir(srcDir, { recursive: true });
		const shared = path.join(srcDir, 'shared.js');
		const handler = path.join(srcDir, 'hooks.ws.js');
		const validHandler = version => `import { state } from './shared.js';
const life = globalThis[${JSON.stringify(key)}];
export const id = crypto.randomUUID();
export const version = ${version};
export function init() { life.events.push(['init', version, id]); life.active.add(id); }
export function shutdown() { life.events.push(['shutdown', version, id]); life.active.delete(id); }
export function open(ws) { ws.send(JSON.stringify({ version, id, state })); }
`;
		await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
		await writeFile(shared, 'export const state = { id: crypto.randomUUID(), revision: 1 };\n');
		await writeFile(handler, 'export const broken = ;\n');
		let heldOnce = false;
		let finishJoined;
		const joinedRetry = new Promise(resolve => { finishJoined = resolve; });
		let server;
		server = await createServer({
			root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true },
			server: { host: '127.0.0.1', port: await freePort() },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				enforce: 'pre',
				api: { options: { paths: {}, adapter: { name: 'adapter-uws' } } },
				configureServer(vite) {
					const emit = vite.watcher._emit;
					vite.watcher._emit = function (event, file, ...args) {
						if (typeof file === 'string' && path.resolve(file) === handler) return this;
						return emit.call(this, event, file, ...args);
					};
					vite.middlewares.use(async (req, res, next) => {
						if (req.url !== '/state') return next();
						const { state } = await vite.environments.ssr.runner.import(viteFile(shared));
						res.setHeader('content-type', 'application/json');
						res.end(JSON.stringify(state));
					});
				},
				async transform(code, id) {
					if (heldOnce || viteFile(id) !== viteFile(handler) || !code.includes('version = 1')) return;
					heldOnce = true;
					const runner = server.environments.ssr.runner;
					const cachedModule = runner.cachedModule;
					let joined = false;
					runner.cachedModule = function (url, importer) {
						const result = cachedModule.call(this, url, importer);
						if (!joined && typeof url === 'string' && path.basename(url.split('?')[0]) === 'hooks.ws.js') {
							joined = true;
							runner.cachedModule = cachedModule;
							finishJoined();
						}
						return result;
					};
					writeFileSync(handler, validHandler(2));
					server.watcher.emit('change', viteFile(handler));
					await boundedPreload(joinedRetry, 'The second save reload must join the pending retry transform');
				}
			}, uws({ allowedOrigins: '*' })]
		});
		ownedServers.add(server);
		const sockets = [];
		try {
			await server.listen();
			if (!server.watcher._readyEmitted) await once(server.watcher, 'ready', { signal: AbortSignal.timeout(5000) });
			const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
			const connect = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const frames = [];
				let error;
				ws.on('error', value => { error = value; });
				ws.on('message', value => frames.push(JSON.parse(value.toString())));
				await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
				return until(() => {
					if (error) throw error;
					const frame = frames.find(item => typeof item.version === 'number');
					assert.ok(frame);
					return frame;
				});
			};
			await assert.rejects(connect(), /Unexpected server response: 500/);
			writeFileSync(handler, validHandler(1));
			server.watcher.emit('change', viteFile(handler));
			await until(async () => assert.equal((await connect()).version, 2));
			const current = await connect();
			const httpState = await (await fetch(origin + '/state', { signal: AbortSignal.timeout(3000) })).json();
			assert.deepEqual(current.state, httpState);
			assert.deepEqual(life.events.map(([kind, value]) => [kind, value]), [['init', 2]]);
		} finally {
			for (const ws of sockets) ws.terminate();
			await server.close();
			ownedServers.delete(server);
			assert.equal(life.active.size, 0);
			delete globalThis[key];
		}
	});

	it('keeps the shared dependency current when a save races its first transform with server.hmr disabled', async () => {
		const root = await mkdtemp(path.join(base, `no-hmr-race-${mode}-`));
		const key = `watcher-no-hmr-race:${mode}:${root}`;
		const life = globalThis[key] = { events: [], active: new Set() };
		const srcDir = path.join(root, 'src');
		await mkdir(srcDir, { recursive: true });
		const shared = path.join(srcDir, 'shared.js');
		const handler = path.join(srcDir, 'hooks.ws.js');
		const route = path.join(srcDir, 'route.js');
		const sharedCode = revision => `export const state = { id: crypto.randomUUID(), revision: ${revision} };\n`;
		await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
		await writeFile(shared, sharedCode(1));
		await writeFile(route, "export { state } from './shared.js';\n");
		await writeFile(handler, `import { state } from './shared.js';
const life = globalThis[${JSON.stringify(key)}];
export const id = crypto.randomUUID();
export function init() { life.events.push(['init', state.revision, id]); life.active.add(id); }
export function shutdown() { life.events.push(['shutdown', state.revision, id]); life.active.delete(id); }
export function open(ws) { ws.send(JSON.stringify({ id, state })); }
`);
		const loadMod = (vite, file) => mode === 'runner'
			? vite.environments.ssr.runner.import(viteFile(file))
			: vite.ssrLoadModule(viteFile(file));
		let heldOnce = false;
		let finishJoined;
		const joined = new Promise(resolve => { finishJoined = resolve; });
		let server;
		server = await createServer({
			root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true },
			server: { host: '127.0.0.1', port: await freePort(), hmr: false },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				enforce: 'pre',
				api: { options: mode === 'runner' ? { paths: {}, adapter: { name: 'adapter-uws' } } : { kit: { adapter: { name: 'adapter-uws' } } } },
				configureServer(vite) {
					const emit = vite.watcher._emit;
					vite.watcher._emit = function (event, file, ...args) {
						if (typeof file === 'string' && path.resolve(file) === shared) return this;
						return emit.call(this, event, file, ...args);
					};
					vite.middlewares.use(async (req, res, next) => {
						if (req.url !== '/state') return next();
						const { state } = await loadMod(vite, route);
						res.setHeader('content-type', 'application/json');
						res.end(JSON.stringify(state));
					});
				},
				async transform(code, id) {
					if (heldOnce || viteFile(id) !== viteFile(shared)) return;
					heldOnce = true;
					const runner = mode === 'runner' ? server.environments?.ssr?.runner : server._ssrCompatModuleRunner;
					if (runner && typeof runner.cachedModule === 'function') {
						const cachedModule = runner.cachedModule;
						let seen = false;
						runner.cachedModule = function (url, importer) {
							const result = cachedModule.call(this, url, importer);
							if (!seen && typeof url === 'string' && path.basename(url.split('?')[0]) === 'shared.js') {
								seen = true;
								runner.cachedModule = cachedModule;
								finishJoined();
							}
							return result;
						};
					} else {
						setTimeout(finishJoined, 40);
					}
					writeFileSync(shared, sharedCode(2));
					server.watcher.emit('change', viteFile(shared));
					await boundedPreload(joined, 'The server.hmr: false reload must join the pending first dependency transform');
				}
			}, uws({ allowedOrigins: '*' })]
		});
		ownedServers.add(server);
		const sockets = [];
		try {
			await server.listen();
			const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
			const connect = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const frames = [];
				let error;
				ws.on('error', value => { error = value; });
				ws.on('message', value => frames.push(JSON.parse(value.toString())));
				await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
				return until(() => {
					if (error) throw error;
					const frame = frames.find(item => item.state);
					assert.ok(frame);
					return frame;
				});
			};
			await until(async () => assert.equal((await connect()).state.revision, 2));
			const current = await connect();
			const httpState = await (await fetch(origin + '/state', { signal: AbortSignal.timeout(3000) })).json();
			assert.equal(current.state.revision, 2);
			assert.deepEqual(current.state, httpState, 'HTTP and WebSocket must share the revision 2 dependency namespace');
			assert.deepEqual(life.events.map(([kind, rev]) => [kind, rev]), [['init', 2]]);
		} finally {
			for (const ws of sockets) ws.terminate();
			await server.close();
			ownedServers.delete(server);
			assert.equal(life.active.size, 0);
			delete globalThis[key];
		}
	});

	for (const warm of vite5 ? [false, true] : [false]) it('loads modules that import each other when their graph is invalidated meanwhile' +
		(warm ? ' after a cache hit' : ''), { timeout: 20_000 }, async () => {
		const root = await mkdtemp(path.join(base, 'cycle-' + mode + '-'));
		const key = 'watcher-cycle:' + root;
		const gates = () => Object.fromEntries(['inner', 'first', 'second'].map((name) => [name, Promise.withResolvers()]));
		const box = globalThis[key] = { turn: 0, ...gates() };
		const file = name => path.join(root, 'src', name);
		await mkdir(path.join(root, 'src'));
		await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
		await writeFile(file('hooks.ws.js'), 'export function open() {}\n');
		// Vite 5 fails the inner module, whose import of the outer one finds no
		// namespace. Later versions let the outer evaluation from before the
		// invalidation end while the inner module waits to import the new one.
		const slot = 'globalThis[' + JSON.stringify(key) + ']';
		await writeFile(file('outer.js'), vite5
			? "export { inner } from './inner.js';\nexport const outer = 1;\n"
			: `export const outer = 1;
const turn = ++${slot}.turn;
if (turn === 1) await ${slot}.first.promise;
export const { inner } = turn === 1 ? { inner: 0 } : await import('./inner.js');
`);
		await writeFile(file('inner.js'), vite5
			? "import './outer.js';\nexport const inner = 1;\n"
			: `${slot}.inner.resolve();
await ${slot}.second.promise;
await import('./outer.js');
export const inner = 1;
`);
		const server = await createServer({
			root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true },
			server: { host: '127.0.0.1', port: await freePort(), watch: null },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				enforce: 'pre',
				api: { options: mode === 'runner' ? { paths: {}, adapter: { name: 'adapter-uws' } } : { kit: { adapter: { name: 'adapter-uws' } } } },
				async transform(code, id) {
					if (!vite5 || path.basename(id) !== 'inner.js') return;
					box.inner.resolve();
					await box.second.promise;
				}
			}, uws()]
		});
		ownedServers.add(server);
		try {
			await server.listen();
			await fetch('http://127.0.0.1:' + server.httpServer.address().port + '/__ws/auth', { method: 'POST' });
			const graph = mode === 'runner' ? server.environments.ssr.moduleGraph : server.moduleGraph;
			const load = () => mode === 'runner'
				? server.environments.ssr.runner.import(viteFile(file('outer.js')))
				: server.ssrLoadModule('/src/outer.js');
			if (warm) {
				box.second.resolve();
				await load();
				Object.assign(box, gates());
			}
			const before = load();
			before.catch(() => {});
			// A cached namespace can disappear before Vite resumes the import.
			if (warm) graph.invalidateAll();
			const concurrent = warm ? load() : null;
			concurrent?.catch(() => {});
			if (vite5) await box.inner.promise;
			else await until(() => assert.equal(box.turn, 1));
			await delay(2);
			graph.invalidateAll();
			await delay(2);
			const after = vite5 ? null : load();
			if (!vite5) {
				await box.inner.promise;
				box.first.resolve();
				await before;
			}
			box.second.resolve();
			const loaded = await boundedPreload(after ?? before, 'Modules that import each other wait for each other');
			if (concurrent) assert.equal((await boundedPreload(concurrent, 'The warm import is stuck')).inner, 1);
			assert.deepEqual([loaded.outer, loaded.inner], [1, 1]);
			assert.equal((await boundedPreload(load(), 'The next import waits too')).inner, 1);
		} finally {
			await server.close();
			ownedServers.delete(server);
			delete globalThis[key];
		}
	});

	async function sharedDependencyApp({ httpFirst, editedRevision = 2, holdFirstTransform, holdEvaluation,
		sharedName = 'shared.js', handlerName = 'hooks.ws.js', settledChild = false, handlerDependency }) {
		const root = await mkdtemp(path.join(base, `http-race-${mode}-`));
		const key = `watcher-http-race:${mode}:${root}`;
		const life = globalThis[key] = { events: [], active: new Set(), states: [], evaluations: [], holdEvaluation };
		const holdThroughClear = httpFirst && mode === 'runner';
		const srcDir = path.join(root, 'src');
		await mkdir(srcDir, { recursive: true });
		const shared = path.join(srcDir, sharedName);
		const route = path.join(srcDir, 'route.js');
		const handler = path.join(srcDir, handlerName);
		const sharedCode = revision => `${settledChild ? "import './settled.js';\n" : ''}globalThis[${JSON.stringify(key)}].evaluations.push(${revision});\nexport const state = { id: crypto.randomUUID(), revision: ${revision} };\n`;
		await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
		if (settledChild) await writeFile(path.join(srcDir, 'settled.js'), 'export const value = 1;\n');
		if (handlerDependency) await writeFile(path.join(srcDir, handlerDependency), 'export const value = 1;\n');
		await writeFile(shared, sharedCode(1));
		await writeFile(route, `export { state } from './${sharedName}';\n`);
		if (holdThroughClear) await writeFile(path.join(srcDir, 'before-reload.js'), 'export const observed = true;\n');
		await writeFile(handler, `${handlerDependency ? `import './${handlerDependency}';\n` : ''}import { state } from './${sharedName}';
const life = globalThis[${JSON.stringify(key)}];
export const id = crypto.randomUUID();
export function init() { life.events.push(['init', state.revision, id]); life.states.push(state); life.active.add(id); }
export function shutdown() { life.events.push(['shutdown', state.revision, id]); life.active.delete(id); }
export function open(ws) { ws.send(JSON.stringify({ id, state })); }
${holdThroughClear ? `if (import.meta.hot) import.meta.hot.on('vite:beforeFullReload', async () => {
	life.beforeFullReload = (await import('./before-reload.js')).observed;
});` : ''}
`);
		const loadMod = (vite, file) => mode === 'runner'
			? vite.environments.ssr.runner.import(viteFile(file))
			: vite.ssrLoadModule(viteFile(file));
		let editStarted = false;
		let httpDuringUpdate;
		let rev2Transforms = 0;
		let markRacingImport;
		const racingImportStarted = new Promise(resolve => { markRacingImport = resolve; });
		const { promise: runnerCleared, resolve: observeRunnerClear } = Promise.withResolvers();
		let releaseFirstTransform;
		const secondTransform = new Promise(resolve => { releaseFirstTransform = resolve; });
		let server;
		server = await createServer({
			root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true },
			server: { host: '127.0.0.1', port: await freePort(), watch: null },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				enforce: 'pre',
				api: { options: mode === 'runner' ? { paths: {}, adapter: { name: 'adapter-uws' } } : { kit: { adapter: { name: 'adapter-uws' } } } },
				configureServer(vite) {
					if (holdThroughClear) {
						const evaluated = vite.environments.ssr.runner.evaluatedModules;
						const clear = evaluated.clear;
						evaluated.clear = function (...args) {
							const result = clear.apply(this, args);
							if (httpDuringUpdate) {
								evaluated.clear = clear;
								observeRunnerClear();
							}
							return result;
						};
					}
					if (httpFirst) {
						// The early import runs before the adapter starts the handler reload.
						const hot = vite.environments?.ssr?.hot ?? vite.hot ?? vite.ws;
						const send = hot.send;
						hot.send = function (payload, ...args) {
							if (editStarted && !httpDuringUpdate && (payload?.type === 'full-reload' || payload?.type === 'update')) {
								httpDuringUpdate = loadMod(vite, shared);
								markRacingImport();
							}
							return send.call(this, payload, ...args);
						};
					}
					vite.middlewares.use(async (req, res, next) => {
						if (req.url !== '/state' && req.url !== '/route') return next();
						const { state } = await loadMod(vite, req.url === '/route' ? route : shared);
						res.setHeader('content-type', 'application/json');
						res.end(JSON.stringify(state));
					});
				},
				async transform(code, id) {
					if (!editStarted || holdEvaluation || viteFile(id) !== viteFile(shared) || !code.includes('revision: ' + editedRevision)) return;
					const count = ++rev2Transforms;
					if (httpFirst) {
						// Let a second transform finish first if these requests did not join.
						if (count === 1) {
							// Keep the HTTP import pending through Vite's actual generation change.
							if (holdThroughClear) await boundedPreload(runnerCleared, 'The runner must clear its cache while the HTTP transform is pending');
							if (holdFirstTransform) await holdFirstTransform();
							else await Promise.race([secondTransform.then(() => delay(40)), delay(300)]);
						} else if (count === 2) releaseFirstTransform();
					} else if (count === 1 && !httpDuringUpdate) {
						httpDuringUpdate = loadMod(server, shared);
						markRacingImport();
					} else if (count === 2) {
						await delay(30);
					}
				}
			}, uws({ allowedOrigins: '*', handler })]
		});
		ownedServers.add(server);
		const sockets = [];
		const close = async () => {
			for (const ws of sockets) ws.terminate();
			await server.close();
			ownedServers.delete(server);
			assert.equal(life.active.size, 0);
			delete globalThis[key];
		};
		try {
			await server.listen();
			const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
			const httpGet = async pathname => (await fetch(origin + pathname, { signal: AbortSignal.timeout(3000) })).json();
			const connect = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const frames = [];
				let error;
				ws.on('error', value => { error = value; });
				ws.on('message', value => frames.push(JSON.parse(value.toString())));
				await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
				return until(() => {
					if (error) throw error;
					const frame = frames.find(item => item.state);
					assert.ok(frame);
					return frame;
				});
			};
			const first = await connect();
			assert.equal(first.state.revision, 1);
			assert.deepEqual(first.state, await httpGet('/state'));
			assert.deepEqual(first.state, await httpGet('/route'));

			return {
				close,
				evaluations: life.evaluations,
				async directRevision(revision) {
					writeFileSync(shared, sharedCode(revision));
					const graph = server.environments?.ssr?.moduleGraph ?? server.moduleGraph;
					const node = graph.getModuleById(viteFile(shared));
					assert.ok(node, 'The shared dependency must have a graph node');
					graph.invalidateModule(node);
					return (await loadMod(server, shared)).state;
				},
				racingImportStarted,
				server,
				async authStatus() {
					const response = await fetch(origin + '/__ws/auth', {
						method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' }, signal: AbortSignal.timeout(3000)
					});
					await response.text();
					return response.status;
				},
				edit(revision = editedRevision) {
					editStarted = true;
					const wait = holdEvaluation ? `await globalThis[${JSON.stringify(key)}].holdEvaluation();\n` : '';
					saveOnce(server, shared, wait + sharedCode(revision));
				},
				async current(revision, racing) {
					return until(async () => {
						const fresh = await connect();
						assert.equal(fresh.state.revision, revision);
						if (racing) assert.deepEqual(fresh.state, racing);
						assert.deepEqual(fresh.state, await httpGet('/state'));
						assert.deepEqual(fresh.state, await httpGet('/route'));
						return fresh.state;
					});
				},
				async racingState() {
					assert.ok(httpDuringUpdate, 'The racing HTTP import must begin during the update');
					const { state } = await httpDuringUpdate;
					if (holdThroughClear) assert.equal(life.beforeFullReload, true, 'A Vite reload callback can import another module');
					return state;
				}
			};
		} catch (error) {
			await close();
			throw error;
		}
	}

	for (const httpFirst of [false, true]) it('keeps one shared dependency namespace when the ' +
		(httpFirst ? 'HTTP import starts at the SSR update broadcast' : 'handler transform starts before the HTTP import'), async () => {
		const app = await sharedDependencyApp({ httpFirst });
		try {
			app.edit();
			await boundedPreload(app.racingImportStarted, 'No HTTP import started during the update', 7000);
			await app.current(2, await app.racingState());
			// A second update still uses the shared graph.
			app.edit(3);
			await app.current(3);
			assert.deepEqual(app.evaluations, [1, 2, 3], 'Each revision evaluates once across HTTP and WebSocket');
		} finally { await app.close(); }
	});

	it('loads a newer handler dependency revision without an adapter reload', async () => {
		const app = await sharedDependencyApp({ httpFirst: false });
		try {
			await app.server.watcher.close();
			assert.equal((await app.directRevision(2)).revision, 2);
			assert.equal((await app.directRevision(3)).revision, 3);
			assert.deepEqual(app.evaluations, [1, 2, 3]);
		} finally { await app.close(); }
	});

	if (vite5) for (const settledChild of [false, true]) it(settledChild
		? 'does not block a Vite 5 HTTP-first reload on a foreign settled dependency'
		: 'keeps overlapping HTTP-first reloads isolated across Vite 5 roots', async () => {
		let firstTransformStarted;
		const firstTransform = new Promise(resolve => { firstTransformStarted = resolve; });
		let finish;
		const firstMayFinish = new Promise(resolve => { finish = resolve; });
		const first = await sharedDependencyApp({
			httpFirst: true,
			settledChild,
			async holdFirstTransform() {
				firstTransformStarted();
				await firstMayFinish;
			}
		});
		let second;
		try {
			second = await sharedDependencyApp({
				httpFirst: true, editedRevision: 3, settledChild,
				...(settledChild ? { sharedName: 'other.js', handlerName: 'other.ws.js' } : {})
			});
			first.edit();
			await boundedPreload(firstTransform, 'First root did not begin its shared dependency transform');
			second.edit();
			await boundedPreload(second.racingImportStarted, 'Second root did not start its racing import');
			if (settledChild) {
				// The only URL the two roots share finished before this edit.
				const secondState = await boundedPreload(second.racingState(), 'Second root waited for a settled dependency');
				assert.deepEqual(secondState, await second.current(3));
			} else {
				// Keep the first URL pending until the second handler has begun its reload.
				await until(async () => assert.equal(await second.authStatus(), 503));
			}
			finish();
			const [firstRace, secondRace] = await Promise.all([first.racingState(), second.racingState()]);
			const firstState = await first.current(2);
			const secondState = await second.current(3);
			assert.deepEqual(firstState, firstRace);
			assert.deepEqual(secondState, secondRace);
			assert.notEqual(firstState.id, secondState.id);
		} finally {
			finish();
			await Promise.all([first.close(), second?.close()]);
		}
	});


	if (vite5) it('repairs the Vite 5 handler graph when it waits for an additional foreign import', async () => {
		const gate = () => {
			let entered, release;
			const started = new Promise(resolve => { entered = resolve; });
			const held = new Promise(resolve => { release = resolve; });
			return { started, release, hold() { entered(); return held; } };
		};
		const first = gate(), second = gate();
		const apps = [];
		const start = async options => {
			const app = await sharedDependencyApp({ httpFirst: true, ...options });
			apps.push(app);
			return app;
		};
		try {
			// A second transform can overtake one started in the millisecond of
			// invalidation. Hold the imports themselves until both block the handler.
			const a = await start({ handlerName: 'a.ws.js', holdEvaluation: first.hold });
			const b = await start({ handlerName: 'b.ws.js', sharedName: 'other.js', holdEvaluation: second.hold });
			const local = await start({ editedRevision: 3, handlerDependency: 'other.js' });
			const graph = local.server.moduleGraph;
			const invalidateAll = graph.invalidateAll;
			const events = [];
			graph.invalidateAll = function (...args) {
				events.push('repair');
				return invalidateAll.apply(this, args);
			};
			const load = local.server.ssrLoadModule;
			local.server.ssrLoadModule = function (url, ...args) {
				if (url.endsWith('/hooks.ws.js')) events.push('load');
				return load.call(this, url, ...args);
			};
			a.edit();
			b.edit();
			await boundedPreload(Promise.all([first.started, second.started]), 'The foreign imports did not start');
			local.edit();
			await boundedPreload(local.racingImportStarted, 'The local racing import did not start');
			await until(async () => assert.equal(await local.authStatus(), 503));
			first.release();
			second.release();
			assert.equal((await local.racingState()).revision, 3);
			// Vite 5 keys pending SSR modules by URL for the whole process, so a
			// route loaded while another root evaluates the same URL joins that root.
			for (const app of [a, b]) {
				await app.racingState();
				await until(async () => assert.notEqual(await app.authStatus(), 503));
			}
			await local.current(3);
			assert.equal(events[0], 'repair', 'The HTTP import covered only one of the handler blockers');
		} finally {
			first.release();
			second.release();
			await Promise.all(apps.map(app => app.close()));
		}
	});

	it('keeps one shared dependency namespace when an async shared dependency updates during an HTTP import', async () => {
		const root = await mkdtemp(path.join(base, `http-async-${mode}-`));
		const key = `watcher-http-async:${mode}:${root}`;
		const life = globalThis[key] = { events: [], active: new Set(), evaluations: [] };
		const srcDir = path.join(root, 'src');
		await mkdir(srcDir, { recursive: true });
		const shared = path.join(srcDir, 'shared.js');
		const route = path.join(srcDir, 'route.js');
		const handler = path.join(srcDir, 'hooks.ws.js');
		const sharedCode = revision => `await new Promise(resolve => setTimeout(resolve, 25));
globalThis[${JSON.stringify(key)}].evaluations.push(${revision});
export const state = { id: crypto.randomUUID(), revision: ${revision} };
`;
		await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
		await writeFile(shared, sharedCode(1));
		await writeFile(route, "export { state } from './shared.js';\n");
		await writeFile(handler, `import { state } from './shared.js';
const life = globalThis[${JSON.stringify(key)}];
export const id = crypto.randomUUID();
export function init() { life.events.push(['init', state.revision, id]); life.active.add(id); }
export function shutdown() { life.events.push(['shutdown', state.revision, id]); life.active.delete(id); }
export function open(ws) { ws.send(JSON.stringify({ id, state })); }
`);
		const loadMod = (vite, file) => mode === 'runner'
			? vite.environments.ssr.runner.import(viteFile(file))
			: vite.ssrLoadModule(viteFile(file));
		let editStarted = false;
		let httpDuringUpdate;
		let rev2Transforms = 0;
		let server;
		server = await createServer({
			root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true },
			server: { host: '127.0.0.1', port: await freePort(), watch: null },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				enforce: 'pre',
				api: { options: mode === 'runner' ? { paths: {}, adapter: { name: 'adapter-uws' } } : { kit: { adapter: { name: 'adapter-uws' } } } },
				configureServer(vite) {
					vite.middlewares.use(async (req, res, next) => {
						if (req.url !== '/state' && req.url !== '/route') return next();
						const { state } = await loadMod(vite, req.url === '/route' ? route : shared);
						res.setHeader('content-type', 'application/json');
						res.end(JSON.stringify(state));
					});
				},
				async transform(code, id) {
					if (!editStarted || viteFile(id) !== viteFile(shared) || !code.includes('revision: 2')) return;
					const count = ++rev2Transforms;
					if (count === 1 && !httpDuringUpdate) httpDuringUpdate = loadMod(server, shared);
					else if (count === 2) await delay(30);
				}
			}, uws({ allowedOrigins: '*' })]
		});
		ownedServers.add(server);
		const sockets = [];
		try {
			if (process.platform === 'win32' && version.startsWith('7.')) {
				// Register the drive-qualified spelling before the handler imports
				// the root-relative URL. Vite must still recognize it as a file.
				const pending = await server.environments.ssr.moduleGraph.ensureEntryFromUrl(viteFile(shared));
				assert.equal(pending.url, viteFile(shared));
			}
			await server.listen();
			const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
			const httpGet = async pathname => (await fetch(origin + pathname, { signal: AbortSignal.timeout(3000) })).json();
			const connect = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const frames = [];
				let error;
				ws.on('error', value => { error = value; });
				ws.on('message', value => frames.push(JSON.parse(value.toString())));
				await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
				return until(() => {
					if (error) throw error;
					const frame = frames.find(item => item.state);
					assert.ok(frame);
					return frame;
				});
			};
			const first = await connect();
			assert.equal(first.state.revision, 1);
			assert.deepEqual(first.state, await httpGet('/state'));
			editStarted = true;
			saveOnce(server, shared, sharedCode(2));
			await until(async () => {
				assert.ok(httpDuringUpdate, 'The racing HTTP import must begin during the update');
				const during = (await httpDuringUpdate).state;
				const fresh = await connect();
				assert.equal(fresh.state.revision, 2);
				assert.deepEqual(fresh.state, during);
				assert.deepEqual(fresh.state, await httpGet('/state'));
				assert.deepEqual(fresh.state, await httpGet('/route'));
			});
			assert.deepEqual(life.evaluations, [1, 2], 'Each revision evaluates once across HTTP and WebSocket');
		} finally {
			for (const ws of sockets) ws.terminate();
			await server.close();
			ownedServers.delete(server);
			assert.equal(life.active.size, 0);
			delete globalThis[key];
		}
	});

	it('keeps one shared dependency namespace across a circular import during an SSR update', async () => {
		const root = await mkdtemp(path.join(base, `http-cycle-${mode}-`));
		const key = `watcher-http-cycle:${mode}:${root}`;
		const life = globalThis[key] = { events: [], active: new Set() };
		const srcDir = path.join(root, 'src');
		await mkdir(srcDir, { recursive: true });
		const shared = path.join(srcDir, 'shared.js');
		const helper = path.join(srcDir, 'helper.js');
		const route = path.join(srcDir, 'route.js');
		const handler = path.join(srcDir, 'hooks.ws.js');
		// Keep the cycle, but read tag after both sides have evaluated on Vite 5.
		const sharedCode = revision => `import { tag } from './helper.js';
export const state = { id: crypto.randomUUID(), revision: ${revision}, get tag() { return tag(); } };
`;
		await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
		await writeFile(helper, "import { state } from './shared.js';\nexport function tag() { return 'cycle'; }\nexport function readState() { return state; }\n");
		await writeFile(shared, sharedCode(1));
		await writeFile(route, "export { state } from './shared.js';\n");
		await writeFile(handler, `import { readState } from './helper.js';
const life = globalThis[${JSON.stringify(key)}];
export const id = crypto.randomUUID();
export function init() { life.events.push(['init', readState().revision, id]); life.active.add(id); }
export function shutdown() { life.events.push(['shutdown', readState().revision, id]); life.active.delete(id); }
export function open(ws) { ws.send(JSON.stringify({ id, state: readState() })); }
`);
		const loadMod = (vite, file) => mode === 'runner'
			? vite.environments.ssr.runner.import(viteFile(file))
			: vite.ssrLoadModule(viteFile(file));
		let editStarted = false;
		let httpDuringUpdate;
		let rev2Transforms = 0;
		let server;
		server = await createServer({
			root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true },
			server: { host: '127.0.0.1', port: await freePort(), watch: null },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				enforce: 'pre',
				api: { options: mode === 'runner' ? { paths: {}, adapter: { name: 'adapter-uws' } } : { kit: { adapter: { name: 'adapter-uws' } } } },
				configureServer(vite) {
					vite.middlewares.use(async (req, res, next) => {
						if (req.url !== '/state' && req.url !== '/route') return next();
						const { state } = await loadMod(vite, req.url === '/route' ? route : shared);
						res.setHeader('content-type', 'application/json');
						res.end(JSON.stringify(state));
					});
				},
				async transform(code, id) {
					if (!editStarted || viteFile(id) !== viteFile(shared) || !code.includes('revision: 2')) return;
					const count = ++rev2Transforms;
					if (count === 1 && !httpDuringUpdate) httpDuringUpdate = loadMod(server, shared);
					else if (count === 2) await delay(30);
				}
			}, uws({ allowedOrigins: '*' })]
		});
		ownedServers.add(server);
		const sockets = [];
		try {
			await server.listen();
			const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
			const httpGet = async pathname => (await fetch(origin + pathname, { signal: AbortSignal.timeout(3000) })).json();
			const connect = async () => {
				const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
				sockets.push(ws);
				const frames = [];
				let error;
				ws.on('error', value => { error = value; });
				ws.on('message', value => frames.push(JSON.parse(value.toString())));
				await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
				return until(() => {
					if (error) throw error;
					const frame = frames.find(item => item.state);
					assert.ok(frame);
					return frame;
				});
			};
			const first = await connect();
			assert.equal(first.state.revision, 1);
			assert.deepEqual(first.state, await httpGet('/state'));
			editStarted = true;
			saveOnce(server, shared, sharedCode(2));
			await until(async () => {
				assert.ok(httpDuringUpdate, 'The racing HTTP import must begin during the update');
				const during = (await httpDuringUpdate).state;
				assert.equal(during.revision, 2);
				const fresh = await connect();
				assert.equal(fresh.state.revision, 2);
				assert.deepEqual(fresh.state, await httpGet('/state'));
				assert.deepEqual(fresh.state, await httpGet('/route'));
			});
		} finally {
			for (const ws of sockets) ws.terminate();
			await server.close();
			ownedServers.delete(server);
			assert.equal(life.active.size, 0);
			delete globalThis[key];
		}
	});
});

// Use Vite's own Chokidar instance as the event-path oracle.
it('matches native Vite cwd paths and deduplicates the delayed native change', async () => {
	const root = await mkdtemp(path.join(base, 'cwd-'));
	const file = path.join(root, 'entry.js');
	await writeFile(file, 'export const version = 1;\n');
	const server = await createServer({ root, configFile: false, logLevel: 'silent', optimizeDeps: { noDiscovery: true }, server: { hmr: false, watch: { cwd: root }, host: '127.0.0.1', port: await freePort() } });
	ownedServers.add(server);
	let watch;
	try {
		await server.listen();
		// With cwd configured, Chokidar lists the watched file relative to that directory.
		await waitForWatchedFile(server.watcher, path.relative(root, file));
		const nativeChange = once(server.watcher, 'change', { signal: AbortSignal.timeout(5000) });
		writeFileSync(file, 'export const version = 2;\n');
		const [nativePath] = await nativeChange;
		assert.equal(nativePath, path.relative(root, file));
		await delay(60);
		const paths = [];
		const all = [];
		server.watcher.on('change', file => paths.push(file));
		server.watcher.on('all', (event, file) => { if (event === 'change') all.push(file); });
		let finishBackend;
		const backend = new Promise(resolve => { finishBackend = resolve; });
		const emit = server.watcher._emit;
		server.watcher._emit = function (event, changed, ...args) {
			const result = emit.call(this, event, changed, ...args);
			if (event === 'change' && path.resolve(root, changed) === file) Promise.resolve(result).then(finishBackend);
			return result;
		};
		watch = watchHandlerFiles(server.watcher, snapshotHandlerFiles([file]));
		writeFileSync(file, 'export const version = 3;\n');
		watch.activate();
		let timeout;
		try {
			await Promise.race([backend, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Native cwd change was not observed')), 5000); })]);
		} finally { clearTimeout(timeout); }
		assert.deepEqual(paths, [nativePath]);
		assert.deepEqual(all, paths);
	} finally {
		watch?.close();
		await server.close();
		ownedServers.delete(server);
	}
});

for (const mode of vite5 ? [] : modes) for (const loaderCase of ['external', 'external-once', 'fresh', 'post']) {
	it('recovers the selected compiled input and preserves its current instance: ' + mode + '/' + loaderCase, async () => {
		const f = await fixture({ shape: 'custom-outside', mode, startup: 'unchanged', handlerQuery: '?selected', loaderCase });
		try {
			const current = await f.connect();
			assert.equal(current.version, 2);
			assert.equal(f.preloaded.version, loaderCase.startsWith('external') ? 1 : 2);
			if (loaderCase.startsWith('external')) assert.notEqual(current.id, f.preloaded.id);
			else assert.equal(current.id, f.preloaded.id);
			assert.deepEqual(current.state, await f.http());
			assert.deepEqual(f.life.events.map(([kind, version]) => [kind, version]), [['init', 2]]);
		} finally { await f.close(); }
	});
}

for (const mode of vite5 ? [] : ['legacy', 'runner']) it('keeps an unrelated preload independent of a held selected handler resolver: ' + mode, async () => {
	const f = await fixture({ shape: 'custom-outside', mode, startup: 'held-selected-resolution', handlerQuery: '?selected' });
	try {
		const current = await f.connect();
		assert.equal(current.version, 1);
		assert.equal(current.id, f.preloaded.id, 'The unchanged preloaded handler keeps its namespace');
		assert.deepEqual(current.state, await f.http());
		assert.deepEqual(f.life.events.map(([kind, version]) => [kind, version]), [['init', 1]]);
	} finally { await f.close(); }
});

for (const mode of vite5 ? [] : modes) it('keeps the query namespaces of two selected directories sharing a file: ' + mode, async () => {
	const f = await fixture({ shape: 'custom-outside', mode, startup: 'query-siblings', handlerQuery: '?handler' });
	try {
		const current = await f.connect();
		assert.equal(current.id, f.preloaded.id);
		assert.equal(current.version, 1);
		const registry = await f.httpMetrics();
		assert.deepEqual(current.metrics, registry);
		assert.equal(registry.version, 1);
		assert.notEqual(registry.id, current.id);
		assert.deepEqual(f.life.events.map(([kind, version]) => [kind, version]), [['init', 1]]);
	} finally { await f.close(); }
});

if (!vite5) it('does not rewrite a resolved path URL to a non-path resolve.alias specifier', async () => {
	const root = await mkdtemp(path.join(base, 'alias-canonical-'));
	const genDir = path.join(root, '.generated');
	const srcDir = path.join(root, 'src');
	await mkdir(genDir, { recursive: true });
	await mkdir(srcDir, { recursive: true });
	const configFile = path.join(genDir, 'config.js');
	const protoConfigFile = path.join(genDir, 'proto-config.js');
	const privateFile = path.join(genDir, 'private.js');
	const handlerFile = path.join(srcDir, 'hooks.ws.js');
	await writeFile(path.join(root, 'package.json'), '{"type":"module"}\n');
	await writeFile(configFile, 'export const state = { token: "ok" };\n');
	await writeFile(protoConfigFile, 'export const proto = { ok: true };\n');
	await writeFile(privateFile, "export { state } from './config.js';\nexport { proto } from './proto-config.js';\n");
	await writeFile(handlerFile, `import { state, proto } from '../.generated/private.js';
export function open(ws) { ws.send(JSON.stringify({ state, proto })); }
`);
	const server = await createServer({
		root,
		configFile: false,
		logLevel: 'silent',
		optimizeDeps: { noDiscovery: true },
		resolve: {
			alias: [
				{ find: '<test:generated>', replacement: viteFile(genDir) },
				{ find: '//proto-alias', replacement: viteFile(genDir) }
			]
		},
		server: { host: '127.0.0.1', port: await freePort(), watch: null },
		plugins: [
			{
				name: 'vite-plugin-sveltekit-setup',
				enforce: 'pre',
				api: { options: { paths: {}, adapter: { name: 'adapter-uws' } } }
			},
			uws({ handler: './src/hooks.ws.js' })
		]
	});
	ownedServers.add(server);
	let ws;
	try {
		// Enter the SSR graph under non-path and protocol-relative alias specifiers
		// BEFORE server.listen() wakes reloadHandlers(), guaranteeing the precondition.
		const fromAlias = await server.environments.ssr.runner.import('<test:generated>/config.js');
		assert.deepEqual(fromAlias.state, { token: 'ok' });
		assert.equal(server.environments.ssr.moduleGraph.getModuleById(viteFile(configFile))?.url, '<test:generated>/config.js');
		await server.environments.ssr.moduleGraph.ensureEntryFromUrl('//proto-alias/proto-config.js');
		assert.equal(server.environments.ssr.moduleGraph.getModuleById(viteFile(protoConfigFile))?.url, '//proto-alias/proto-config.js');
		await server.listen();
		const port = server.httpServer.address().port;
		ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}` } });
		const payload = await new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('WebSocket payload timed out')), 5000);
			ws.on('message', (raw) => {
				const frame = JSON.parse(raw.toString());
				if (frame.type === 'welcome') return;
				clearTimeout(timer);
				resolve(frame);
			});
			ws.once('error', (err) => { clearTimeout(timer); reject(err); });
		});
		assert.deepEqual(payload, { state: { token: 'ok' }, proto: { ok: true } });
		const fromRelative = await server.environments.ssr.runner.import(viteFile(privateFile));
		assert.equal(fromRelative.state, fromAlias.state);
		assert.deepEqual(fromRelative.proto, { ok: true });
	} finally {
		ws?.terminate();
		await server.close();
		ownedServers.delete(server);
	}
});
