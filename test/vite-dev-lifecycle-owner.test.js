import { describe, it, expect, vi } from 'vitest';
import { AsyncResource } from 'node:async_hooks';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import uws from '../src/vite.js';

const DEV_LIFECYCLE_CONTEXT_KEY = Symbol.for('svelte-adapter-uws.dev-lifecycle-context');
const DEV_LIFECYCLE_OWNER = Symbol.for('svelte-adapter-uws.dev-lifecycle-owner');

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function getContext() {
	return globalThis[DEV_LIFECYCLE_CONTEXT_KEY];
}

function createMockServer(mode, loadModule, options = {}) {
	const httpServer = createServer();
	const adapter = { name: 'adapter-uws' };
	const root = options.root ?? process.cwd();
	const handlerFile = path.resolve(root, './handler.js');
	const viteId = process.platform === 'win32' ? handlerFile.replaceAll('\\', '/') : handlerFile;
	let onReloadCb = null;
	const onReloadRegistrationOwners = [];
	const onReloadInvocationOwners = [];
	const reloadModuleImportOwners = [];
	const hotSend = vi.fn((payload) => {
		if (payload?.type === 'custom' && typeof onReloadCb === 'function') {
			queueMicrotask(() => onReloadCb(payload.data));
		}
	});
	const evaluatedModules = {
		getModuleById: vi.fn(() => null),
		getModuleByUrl: vi.fn(() => null),
		getModulesByFile: vi.fn(() => []),
		invalidateModule: vi.fn()
	};
	const runnerImport = vi.fn(async (id) => {
		if (id.startsWith('\0')) {
			reloadModuleImportOwners.push(getContext().scopedOwner());
			return {
				onReload(cb) {
					onReloadRegistrationOwners.push(getContext().scopedOwner());
					// Binding with AsyncResource captures whatever AsyncLocalStorage
					// context is active during connectRunnerReload registration.
					const bound = AsyncResource.bind((reloadId) => {
						onReloadInvocationOwners.push(getContext().scopedOwner());
						return cb(reloadId);
					});
					onReloadCb = bound;
					return () => {
						if (onReloadCb === bound) onReloadCb = null;
					};
				}
			};
		}
		return loadModule(id);
	});
	const ssrLoadModule = vi.fn((id) => loadModule(id));
	const server = {
		httpServer,
		close: vi.fn(async () => {}),
		middlewares: { stack: [], use: vi.fn() },
		config: {
			command: 'serve',
			root,
			server: {},
			logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				api: {
					options: mode === 'runner'
						? { paths: {}, adapter }
						: { kit: { adapter } }
				}
			}]
		},
		ssrLoadModule,
		_ssrCompatModuleRunner: { evaluatedModules },
		moduleGraph: { invalidateAll: vi.fn() },
		environments: {
			client: { name: 'client' },
			ssr: {
				name: 'ssr',
				hot: { send: hotSend },
				moduleGraph: {
					invalidateAll: vi.fn(),
					getModulesByFile: vi.fn(() => new Set([{ file: handlerFile, importedModules: new Set() }]))
				},
				runner: {
					import: runnerImport,
					evaluatedModules
				}
			}
		}
	};

	async function listen() {
		httpServer.listen(0, '127.0.0.1');
		await once(httpServer, 'listening');
	}

	async function triggerReload(plugin) {
		if (mode === 'runner') {
			server.environments.ssr.hot.send({ type: 'full-reload' });
			return;
		}
		await plugin.hotUpdate.call(
			{ environment: server.environments.client },
			{ type: 'update', file: viteId, server }
		);
		await server.config.server.hotUpdateEnvironments(server, async () => {});
	}

	async function teardown(plugin) {
		await plugin.closeBundle.call({ environment: server.environments.ssr });
		if (httpServer.listening) await new Promise((resolve) => httpServer.close(resolve));
	}

	return {
		server,
		httpServer,
		handlerFile,
		viteId,
		evaluatedModules,
		reloadModuleImportOwners,
		onReloadRegistrationOwners,
		onReloadInvocationOwners,
		getOnReload: () => onReloadCb,
		listen,
		triggerReload,
		teardown
	};
}

describe('dev-lifecycle evaluation-time instance ownership', () => {
	it('installs a process-wide coordinator with frozen lightweight WeakMap-keyable owner tokens', () => {
		const ctx = getContext();
		expect(ctx).toBeTruthy();
		expect(Object.isFrozen(ctx)).toBe(true);
		expect(ctx.ownerSymbol).toBe(DEV_LIFECYCLE_OWNER);

		const a = ctx.createOwner();
		const b = ctx.createOwner();
		expect(Object.isFrozen(a)).toBe(true);
		expect(Object.isFrozen(b)).toBe(true);
		expect(Reflect.ownKeys(a)).toEqual(['id']);
		expect(typeof a.id).toBe('number');
		expect(b.id).toBeGreaterThan(a.id);
		expect(a).not.toBe(b);

		const map = new WeakMap();
		map.set(a, 'first');
		map.set(b, 'second');
		expect(map.get(a)).toBe('first');
		expect(map.get(b)).toBe('second');

		expect(ctx.scopedOwner()).toBeNull();
		expect(ctx.ownerOf(null)).toBeNull();
		expect(ctx.ownerOf(undefined)).toBeNull();
		expect(ctx.ownerOf(42)).toBeNull();
		expect(ctx.ownerOf({})).toBeNull();

		// Null-prototype objects, revoked/throwing proxies, and multi-level prototype chains.
		const nullProto = Object.create(null);
		expect(ctx.ownerOf(nullProto)).toBeNull();
		expect(ctx.currentOwner(nullProto)).toBeNull();
		nullProto[DEV_LIFECYCLE_OWNER] = a;
		expect(ctx.ownerOf(nullProto)).toBe(a);
		expect(ctx.currentOwner(nullProto)).toBe(a);

		const { proxy: revokedProxy, revoke } = Proxy.revocable({ [DEV_LIFECYCLE_OWNER]: a }, {});
		revoke();
		expect(ctx.ownerOf(revokedProxy)).toBeNull();
		expect(ctx.currentOwner(revokedProxy)).toBeNull();

		const throwingProxy = new Proxy({}, {
			get() { throw new Error('proxy trap failure'); }
		});
		expect(ctx.ownerOf(throwingProxy)).toBeNull();
		expect(ctx.currentOwner(throwingProxy)).toBeNull();

		const fakePlatform = { [DEV_LIFECYCLE_OWNER]: a };
		const twoLevelChild = Object.create(Object.create(fakePlatform));
		expect(ctx.ownerOf(fakePlatform)).toBe(a);
		expect(ctx.ownerOf(Object.create(fakePlatform))).toBe(a);
		expect(ctx.ownerOf(twoLevelChild)).toBe(a);
		expect(ctx.currentOwner(fakePlatform)).toBe(a);
		expect(ctx.currentOwner(twoLevelChild)).toBe(a);

		// Nested run(null / undefined) clears ALS instead of inheriting the outer owner.
		expect(ctx.run(b, () => ctx.run(null, () => ctx.scopedOwner()))).toBeNull();
		expect(ctx.run(b, () => ctx.run(undefined, () => ctx.scopedOwner()))).toBeNull();
		expect(ctx.run(b, () => ({
			clearedNull: ctx.run(null, () => ctx.currentOwner(twoLevelChild)),
			clearedUndefined: ctx.run(undefined, () => ctx.currentOwner(twoLevelChild)),
			restored: ctx.scopedOwner()
		}))).toEqual({
			clearedNull: a,
			clearedUndefined: a,
			restored: b
		});

		const inside = ctx.run(b, () => ({
			scoped: ctx.scopedOwner(),
			current: ctx.currentOwner(twoLevelChild),
			exited: ctx.exit(() => ({
				scoped: ctx.scopedOwner(),
				current: ctx.currentOwner(twoLevelChild)
			}))
		}));
		expect(inside.scoped).toBe(b);
		expect(inside.current).toBe(b);
		expect(inside.exited.scoped).toBeNull();
		expect(inside.exited.current).toBe(a);
		expect(ctx.run(null, () => ctx.scopedOwner())).toBeNull();
		expect(ctx.scopedOwner()).toBeNull();
	});

	it.each(['legacy', 'runner'])('tracks distinct eval, transitive-dep, init, shutdown, and platform owners across %s reloads', async (mode) => {
		const ctx = getContext();
		const events = [];
		const records = { v1: {}, v2: {} };
		let version = 0;

		async function loadTransitiveDep(tag) {
			await Promise.resolve();
			events.push(`${tag}:dep`);
			return {
				scoped: ctx.scopedOwner(),
				current: ctx.currentOwner(globalThis.__uws_dev_platform)
			};
		}

		const harness = createMockServer(mode, async () => {
			version++;
			const tag = version === 1 ? 'v1' : 'v2';
			const rec = records[tag];

			// Top-level code executed before building the exported hooks.
			events.push(`${tag}:eval`);
			rec.evalScoped = ctx.scopedOwner();
			rec.evalCurrent = ctx.currentOwner(globalThis.__uws_dev_platform);
			rec.dep = await loadTransitiveDep(tag);

			return {
				init({ platform }) {
					events.push(`${tag}:init`);
					rec.initScoped = ctx.scopedOwner();
					rec.initCurrent = ctx.currentOwner(platform);
					rec.initPlatform = platform;
					rec.initPlatformOwner = platform[DEV_LIFECYCLE_OWNER];
					rec.initChildOwner = Object.create(platform)[DEV_LIFECYCLE_OWNER];
					rec.initTwoLevelChildOwner = Object.create(Object.create(platform))[DEV_LIFECYCLE_OWNER];
					platform.initOnly = tag;
				},
				shutdown({ platform }) {
					events.push(`${tag}:shutdown`);
					rec.shutdownScoped = ctx.scopedOwner();
					rec.shutdownCurrent = ctx.currentOwner(platform);
					rec.shutdownPlatform = platform;
					rec.shutdownPlatformOwner = platform[DEV_LIFECYCLE_OWNER];
					platform.carriedFromShutdown = `${tag}-carried`;
				}
			};
		});
		const plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(events).toContain('v1:init'));

			const owner1 = records.v1.evalScoped;
			expect(owner1).toBeTruthy();
			expect(Object.isFrozen(owner1)).toBe(true);
			expect(records.v1.dep.scoped).toBe(owner1);
			expect(records.v1.initScoped).toBe(owner1);
			expect(records.v1.initCurrent).toBe(owner1);
			expect(records.v1.initPlatformOwner).toBe(owner1);
			expect(records.v1.initChildOwner).toBe(owner1);
			expect(records.v1.initTwoLevelChildOwner).toBe(owner1);
			expect(ctx.scopedOwner()).toBeNull();
			expect(ctx.ownerOf(records.v1.initPlatform)).toBe(owner1);
			expect(ctx.ownerOf(Object.create(records.v1.initPlatform))).toBe(owner1);
			expect(ctx.ownerOf(Object.create(Object.create(records.v1.initPlatform)))).toBe(owner1);
			expect(ctx.currentOwner(records.v1.initPlatform)).toBe(owner1);

			// Reload: replacement module evaluates BEFORE retiring shutdown runs.
			await harness.triggerReload(plugin);
			await vi.waitFor(() => expect(events).toContain('v2:init'));

			expect(events).toEqual([
				'v1:eval',
				'v1:dep',
				'v1:init',
				'v2:eval',
				'v2:dep',
				'v1:shutdown',
				'v2:init'
			]);

			const owner2 = records.v2.evalScoped;
			expect(owner2).toBeTruthy();
			expect(owner2).not.toBe(owner1);
			expect(owner2.id).toBeGreaterThan(owner1.id);

			// During v2 evaluation, ALS wins over the still-active v1 platform.
			expect(records.v2.evalCurrent).toBe(owner2);
			expect(records.v2.dep.scoped).toBe(owner2);
			expect(records.v2.dep.current).toBe(owner2);

			// Retiring v1 shutdown observes owner1 (NOT owner2), even though v2 already evaluated.
			expect(records.v1.shutdownScoped).toBe(owner1);
			expect(records.v1.shutdownCurrent).toBe(owner1);
			expect(records.v1.shutdownPlatformOwner).toBe(owner1);

			// Replacement v2 init observes owner2 on ALS, platform, and derived child platforms.
			expect(records.v2.initScoped).toBe(owner2);
			expect(records.v2.initCurrent).toBe(owner2);
			expect(records.v2.initPlatformOwner).toBe(owner2);
			expect(records.v2.initChildOwner).toBe(owner2);
			expect(records.v2.initTwoLevelChildOwner).toBe(owner2);
			expect(records.v2.initPlatform).not.toBe(records.v1.initPlatform);

			// replacePlatform() did NOT copy owner1 onto v2, while shutdown writes still carried over
			// and init writes stayed scoped to v1.
			expect(records.v1.initPlatform[DEV_LIFECYCLE_OWNER]).toBe(owner1);
			expect(records.v2.initPlatform[DEV_LIFECYCLE_OWNER]).toBe(owner2);
			expect(records.v2.initPlatform.carriedFromShutdown).toBe('v1-carried');
			expect(records.v2.initPlatform.initOnly).toBe('v2');
		} finally {
			await harness.teardown(plugin);
		}
	});

	it.each(['legacy', 'runner'])('attributes a cached re-exported hook set to distinct owners across %s reloads', async (mode) => {
		const ctx = getContext();
		const registeredCleanups = new WeakMap();
		const evalOwners = [];
		const initOwners = [];
		const shutdownOwners = [];
		const cleanupRan = [];
		let evalIndex = 0;

		function onShutdown(fn) {
			const owner = ctx.currentOwner(globalThis.__uws_dev_platform);
			let list = registeredCleanups.get(owner);
			if (!list) {
				list = [];
				registeredCleanups.set(owner, list);
			}
			list.push(fn);
		}

		// Shared cached hooks object (identical function references re-exported across reloads).
		const cachedHooks = {
			init() {
				initOwners.push(ctx.scopedOwner());
			},
			shutdown() {
				const owner = ctx.scopedOwner();
				shutdownOwners.push(owner);
				for (const fn of registeredCleanups.get(owner) ?? []) fn();
			}
		};

		const harness = createMockServer(mode, async () => {
			const n = ++evalIndex;
			evalOwners.push(ctx.scopedOwner());
			onShutdown(() => cleanupRan.push(n));
			return { ...cachedHooks };
		});
		const plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(initOwners).toHaveLength(1));

			await harness.triggerReload(plugin);
			await vi.waitFor(() => expect(initOwners).toHaveLength(2));

			expect(evalOwners).toHaveLength(2);
			expect(evalOwners[0]).not.toBe(evalOwners[1]);
			expect(initOwners).toEqual([evalOwners[0], evalOwners[1]]);
			expect(shutdownOwners).toEqual([evalOwners[0]]);
			expect(cleanupRan).toEqual([1]);

			await harness.teardown(plugin);
			expect(shutdownOwners).toEqual([evalOwners[0], evalOwners[1]]);
			expect(cleanupRan).toEqual([1, 2]);
		} finally {
			await harness.teardown(plugin);
		}
	});

	it.each(['legacy', 'runner'])('keeps timed-out late init and late shutdown bound to their obsolete owner in %s mode', async (mode) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const ctx = getContext();
		const firstInitGate = deferred();
		let loadCount = 0;
		const seen = {};

		const harness = createMockServer(mode, async () => {
			loadCount++;
			if (loadCount === 1) {
				seen.eval1 = ctx.scopedOwner();
				return {
					async init({ platform }) {
						seen.init1Start = ctx.scopedOwner();
						seen.platform1 = platform;
						await firstInitGate.promise;
						seen.init1ResumeScoped = ctx.scopedOwner();
						seen.init1ResumePlatformOwner = platform[DEV_LIFECYCLE_OWNER];
					},
					shutdown({ platform }) {
						seen.shutdown1Scoped = ctx.scopedOwner();
						seen.shutdown1PlatformOwner = platform[DEV_LIFECYCLE_OWNER];
					}
				};
			}
			seen.eval2 = ctx.scopedOwner();
			return {
				init({ platform }) {
					seen.init2Scoped = ctx.scopedOwner();
					seen.platform2 = platform;
					seen.init2PlatformOwner = platform[DEV_LIFECYCLE_OWNER];
				},
				shutdown({ platform }) {
					seen.shutdown2Scoped = ctx.scopedOwner();
					seen.shutdown2PlatformOwner = platform[DEV_LIFECYCLE_OWNER];
				}
			};
		});
		const plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(seen.init1Start).toBeTruthy());

			// Expire the 30-second init deadline so instance 1 is abandoned while still pending.
			await vi.advanceTimersByTimeAsync(30000);
			await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('init hook did not finish')));
			expect(seen.platform1[DEV_LIFECYCLE_OWNER]).toBe(seen.eval1);
			expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBeNull();

			// Load and activate replacement instance 2 while instance 1 is still unsettled.
			await harness.triggerReload(plugin);
			await vi.advanceTimersByTimeAsync(20);
			await vi.waitFor(() => expect(seen.init2Scoped).toBeTruthy());

			expect(seen.eval2).not.toBe(seen.eval1);
			expect(seen.init2Scoped).toBe(seen.eval2);
			expect(seen.init2PlatformOwner).toBe(seen.eval2);
			expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBe(seen.eval2);

			// Now settle the obsolete timed-out init and verify its late continuation and cleanup
			// both stay bound to eval1 without disturbing active instance 2.
			firstInitGate.resolve();
			await vi.waitFor(() => expect(seen.shutdown1Scoped).toBeTruthy());

			expect(seen.init1ResumeScoped).toBe(seen.eval1);
			expect(seen.init1ResumePlatformOwner).toBe(seen.eval1);
			expect(seen.shutdown1Scoped).toBe(seen.eval1);
			expect(seen.shutdown1PlatformOwner).toBe(seen.eval1);
			expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBe(seen.eval2);
			expect(seen.platform2[DEV_LIFECYCLE_OWNER]).toBe(seen.eval2);
		} finally {
			firstInitGate.resolve();
			vi.useRealTimers();
			errorSpy.mockRestore();
			await harness.teardown(plugin);
		}
	});

	it('does not leak evalOwner0 into connectRunnerReload, watchEvaluatedModules, split-node reconciliation, or startupObserver finish', async () => {
		const ctx = getContext();
		const root = mkdtempSync(path.join(tmpdir(), 'uws-lifecycle-owner-'));
		const handlerPath = path.join(root, 'handler.js');
		writeFileSync(handlerPath, 'export {};\n');
		// Directory at a discovery candidate activates the startupObserver revisions path.
		mkdirSync(path.join(root, 'src', 'hooks.ws.ts'), { recursive: true });

		const runnerOwners = [];
		const watchSetupOwners = [];
		const startupFinishLoadOwners = [];
		const reconcileInvalidateOwners = [];

		let plugin;
		let harness;
		let startupObserver = null;
		let ssrEnv;
		const depId = path.join(root, 'shared-dep.js').replaceAll('\\', '/');
		const depExportsV1 = { value: 1 };
		const depExportsV2 = { value: 2 };
		const depNode = { id: depId, exports: depExportsV1, imports: new Set(), importers: new Set() };
		const handlerNode = { id: handlerPath.replaceAll('\\', '/'), exports: {}, imports: new Set([depId]), importers: new Set() };

		harness = createMockServer('runner', async () => {
			runnerOwners.push(ctx.scopedOwner());
			if (runnerOwners.length === 1 && startupObserver) {
				// Simulate Vite running startupObserver.load + chokidar raw notification +
				// startupObserver.transform during the initial handler import while evalOwner0 is active.
				startupObserver.load.handler.call({ environment: ssrEnv }, handlerPath);
				for (const listener of rawListeners) listener('change', handlerPath);
				await startupObserver.transform.handler.call({ environment: ssrEnv }, 'transformed-differing-source', handlerPath);
			}
			const mod = { init() {} };
			handlerNode.exports = mod;
			return mod;
		}, { root });

		ssrEnv = harness.server.environments.ssr;
		ssrEnv.getTopLevelConfig = () => harness.server.config;
		ssrEnv.pluginContainer = {
			load: vi.fn(async () => {
				startupFinishLoadOwners.push(ctx.scopedOwner());
				return 'transformed-differing-source';
			})
		};
		ssrEnv.moduleGraph.invalidateAll = vi.fn(() => {
			reconcileInvalidateOwners.push(ctx.scopedOwner());
		});
		harness.evaluatedModules.getModuleById.mockImplementation((id) => {
			if (id === handlerNode.id) return handlerNode;
			if (id === depId) return depNode;
			return null;
		});
		const rawListeners = [];
		harness.server.watcher = {
			on: vi.fn((event, fn) => { if (event === 'raw') rawListeners.push(fn); }),
			off: vi.fn(),
			once: vi.fn(),
			emit: vi.fn()
		};

		const originalInvalidate = harness.evaluatedModules.invalidateModule;
		let currentInvalidate = originalInvalidate;
		Object.defineProperty(harness.evaluatedModules, 'invalidateModule', {
			configurable: true,
			get() { return currentInvalidate; },
			set(fn) {
				watchSetupOwners.push(ctx.scopedOwner());
				currentInvalidate = fn;
			}
		});

		plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configResolved(harness.server.config);
			startupObserver = harness.server.config.plugins.find((p) => p?.name === 'svelte-adapter-uws:startup-files');
			expect(startupObserver).toBeTruthy();
			startupObserver.configureServer.handler(harness.server);

			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(runnerOwners).toHaveLength(1));

			expect(runnerOwners[0]).toBeTruthy();
			expect(harness.reloadModuleImportOwners).toEqual([null]);
			expect(harness.onReloadRegistrationOwners).toEqual([null]);
			expect(watchSetupOwners).toEqual([null]);
			expect(startupFinishLoadOwners).toEqual([null]);

			// Trigger a real reload via hot.send -> custom -> AsyncResource-bound onReload callback
			// from inside an unrelated ALS owner to verify the bound callback itself runs with null.
			const foreignOwner = ctx.createOwner();
			ctx.run(foreignOwner, () => {
				harness.server.environments.ssr.hot.send({ type: 'full-reload' });
			});
			await vi.waitFor(() => expect(runnerOwners).toHaveLength(2));
			expect(harness.onReloadInvocationOwners).toEqual([null]);
			expect(runnerOwners[1]).not.toBe(runnerOwners[0]);
			expect(runnerOwners[1]).not.toBe(foreignOwner);

			// Trigger watchEvaluatedModules -> invalidateModule split-node reconciliation from
			// inside an active ALS scope; the async setImmediate reconciler must exit ALS first.
			depNode.exports = depExportsV1;
			ctx.run(foreignOwner, () => {
				harness.evaluatedModules.invalidateModule(depNode);
			});
			depNode.exports = depExportsV2;
			await vi.waitFor(() => expect(reconcileInvalidateOwners).toHaveLength(1));
			expect(reconcileInvalidateOwners).toEqual([null]);
			await vi.waitFor(() => expect(runnerOwners).toHaveLength(3));
		} finally {
			await harness.teardown(plugin);
			rmSync(root, { recursive: true, force: true });
		}

		// Legacy mode: watchEvaluatedModules runs on the first ssrLoadModule() call inside evalOwner0.
		const legacyOwners = [];
		const legacyWatchSetupOwners = [];
		const legacyHarness = createMockServer('legacy', async () => {
			legacyOwners.push(ctx.scopedOwner());
			return { init() {} };
		});
		let legacyInvalidate = legacyHarness.evaluatedModules.invalidateModule;
		Object.defineProperty(legacyHarness.evaluatedModules, 'invalidateModule', {
			configurable: true,
			get() { return legacyInvalidate; },
			set(fn) {
				legacyWatchSetupOwners.push(ctx.scopedOwner());
				legacyInvalidate = fn;
			}
		});
		const legacyPlugin = uws({ handler: './handler.js' });

		try {
			await legacyPlugin.configureServer(legacyHarness.server);
			await legacyHarness.listen();
			await vi.waitFor(() => expect(legacyOwners).toHaveLength(1));

			expect(legacyOwners[0]).toBeTruthy();
			expect(legacyWatchSetupOwners).toEqual([null]);
		} finally {
			await legacyHarness.teardown(legacyPlugin);
		}
	});

	it.each(['legacy', 'runner'])('keeps active v1 owner intact when a %s reload fails and gives the failed attempt a distinct owner', async (mode) => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const ctx = getContext();
		const evalOwners = [];
		let v1Platform = null;
		let v1Shutdown = null;
		let attempt = 0;

		const harness = createMockServer(mode, async () => {
			attempt++;
			evalOwners.push(ctx.scopedOwner());
			if (attempt === 1) {
				return {
					init({ platform }) {
						v1Platform = platform;
					},
					shutdown({ platform }) {
						v1Shutdown = {
							scoped: ctx.scopedOwner(),
							platform: platform[DEV_LIFECYCLE_OWNER]
						};
					}
				};
			}
			throw new Error('simulated v2 reload failure');
		});
		const plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(v1Platform).not.toBeNull());

			const owner1 = evalOwners[0];
			expect(v1Platform[DEV_LIFECYCLE_OWNER]).toBe(owner1);

			await harness.triggerReload(plugin);
			await vi.waitFor(() => expect(evalOwners).toHaveLength(2));
			await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());

			const owner2 = evalOwners[1];
			expect(owner2).toBeTruthy();
			expect(owner2).not.toBe(owner1);
			expect(owner2.id).toBeGreaterThan(owner1.id);

			// Active v1 platform retains owner1 and v1 did not shut down on the failed reload.
			expect(v1Shutdown).toBeNull();
			expect(v1Platform[DEV_LIFECYCLE_OWNER]).toBe(owner1);
			expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBe(owner1);

			// Later v1 teardown still runs under owner1.
			await harness.teardown(plugin);
			expect(v1Shutdown).toEqual({ scoped: owner1, platform: owner1 });
		} finally {
			errorSpy.mockRestore();
			await harness.teardown(plugin);
		}
	});

	it.each(['legacy', 'runner'])('does not leak a superseded %s reload owner into retireHandlers or the winning reload', async (mode) => {
		const ctx = getContext();
		const v2Gate = deferred();
		const evalOwners = [];
		const v2Init = vi.fn();
		const v2Shutdown = vi.fn();
		let v1InitDone = false;
		let v1ShutdownOwner = null;
		let v3InitOwner = null;
		let attempt = 0;

		const harness = createMockServer(mode, async () => {
			attempt++;
			evalOwners.push(ctx.scopedOwner());
			if (attempt === 1) {
				return {
					init() {
						v1InitDone = true;
					},
					shutdown({ platform }) {
						v1ShutdownOwner = {
							scoped: ctx.scopedOwner(),
							platform: platform[DEV_LIFECYCLE_OWNER]
						};
					}
				};
			}
			if (attempt === 2) {
				await v2Gate.promise;
				return { init: v2Init, shutdown: v2Shutdown };
			}
			if (attempt === 3) {
				return {
					init({ platform }) {
						v3InitOwner = {
							scoped: ctx.scopedOwner(),
							platform: platform[DEV_LIFECYCLE_OWNER]
						};
					}
				};
			}
			// Legacy settleLegacyLoad repairs the graph after a superseded import finishes.
			return { init() {} };
		});
		const plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(v1InitDone).toBe(true));

			// Start v2 reload and wait until it is actively parked inside loading.
			await harness.triggerReload(plugin);
			await vi.waitFor(() => expect(evalOwners).toHaveLength(2));

			// Supersede v2 with v3 before v2 finishes loading.
			await harness.triggerReload(plugin);
			await vi.waitFor(() => expect(v3InitOwner).not.toBeNull());

			const [owner1, owner2, owner3] = evalOwners;
			expect(owner1).toBeTruthy();
			expect(owner2).toBeTruthy();
			expect(owner3).toBeTruthy();
			expect(new Set([owner1, owner2, owner3]).size).toBe(3);

			expect(v1ShutdownOwner).toEqual({ scoped: owner1, platform: owner1 });
			expect(v3InitOwner).toEqual({ scoped: owner3, platform: owner3 });
			expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBe(owner3);

			// Unpark stale v2: it must never run init or leak owner2 onto the active platform.
			v2Gate.resolve();
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(v2Init).not.toHaveBeenCalled();
			expect(v2Shutdown).not.toHaveBeenCalled();
			if (mode === 'runner') {
				expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBe(owner3);
			} else {
				// Legacy settleLegacyLoad rebuilds the graph with a fresh owner4, never stale owner2.
				const activeOwner = globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER];
				expect(activeOwner).not.toBe(owner2);
				expect(activeOwner).toBe(evalOwners.at(-1));
			}
		} finally {
			v2Gate.resolve();
			await harness.teardown(plugin);
		}
	});

	it.each(['legacy', 'runner'])('binds platform and instance owners when %s handlers omit init or both lifecycle hooks', async (mode) => {
		const ctx = getContext();
		const evalOwners = [];
		let v1Shutdown = null;
		let attempt = 0;

		const harness = createMockServer(mode, async () => {
			attempt++;
			evalOwners.push(ctx.scopedOwner());
			if (attempt === 1) {
				// Only shutdown, no init export.
				return {
					shutdown({ platform }) {
						v1Shutdown = {
							scoped: ctx.scopedOwner(),
							platform: platform[DEV_LIFECYCLE_OWNER]
						};
					}
				};
			}
			// Neither init nor shutdown export.
			return { open() {} };
		});
		const plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(evalOwners).toHaveLength(1));

			const owner1 = evalOwners[0];
			await vi.waitFor(() => expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBe(owner1));
			expect(Object.create(globalThis.__uws_dev_platform)[DEV_LIFECYCLE_OWNER]).toBe(owner1);
			expect(ctx.ownerOf(globalThis.__uws_dev_platform)).toBe(owner1);

			await harness.triggerReload(plugin);
			await vi.waitFor(() => expect(evalOwners).toHaveLength(2));

			const owner2 = evalOwners[1];
			expect(owner2).toBeTruthy();
			expect(owner2).not.toBe(owner1);
			await vi.waitFor(() => expect(globalThis.__uws_dev_platform[DEV_LIFECYCLE_OWNER]).toBe(owner2));
			expect(v1Shutdown).toEqual({ scoped: owner1, platform: owner1 });
			expect(Object.create(globalThis.__uws_dev_platform)[DEV_LIFECYCLE_OWNER]).toBe(owner2);
			expect(ctx.ownerOf(globalThis.__uws_dev_platform)).toBe(owner2);
		} finally {
			await harness.teardown(plugin);
		}
	});

	it.each(['legacy', 'runner'])('mints a fresh evalOwner when a failed %s load is followed by a retry', async (mode) => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const ctx = getContext();
		const evalOwners = [];
		let attempt = 0;
		let activatedOwner = null;

		const harness = createMockServer(mode, async () => {
			attempt++;
			evalOwners.push(ctx.scopedOwner());
			if (attempt === 1) throw new Error('simulated transient syntax failure');
			return {
				init({ platform }) {
					activatedOwner = {
						scoped: ctx.scopedOwner(),
						platform: platform[DEV_LIFECYCLE_OWNER]
					};
				}
			};
		});
		const plugin = uws({ handler: './handler.js' });

		try {
			await plugin.configureServer(harness.server);
			await harness.listen();
			await vi.waitFor(() => expect(evalOwners).toHaveLength(1));
			await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());

			await harness.triggerReload(plugin);
			await vi.waitFor(() => expect(activatedOwner).not.toBeNull());

			expect(evalOwners).toHaveLength(2);
			expect(evalOwners[0]).toBeTruthy();
			expect(evalOwners[1]).toBeTruthy();
			expect(evalOwners[1]).not.toBe(evalOwners[0]);
			expect(evalOwners[1].id).toBeGreaterThan(evalOwners[0].id);
			expect(activatedOwner.scoped).toBe(evalOwners[1]);
			expect(activatedOwner.platform).toBe(evalOwners[1]);
		} finally {
			errorSpy.mockRestore();
			await harness.teardown(plugin);
		}
	});
});
