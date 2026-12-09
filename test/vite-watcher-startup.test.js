import { expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import uws from '../src/vite.js';

const script = fileURLToPath(new URL('./vite-watcher-startup.mjs', import.meta.url));
const versions = [['7', null], ['5', 'fixtures/svelte4'], ['6', 'fixture'], ['8', 'fixtures/kit3']];
it.each(versions)('reconciles startup saves and keeps one HTTP/WS graph on Vite %s', async (major, directory) => {
	const env = { ...process.env, VITE_WATCHER_ENTRY: 'vite7', EXPECTED_VITE_MAJOR: major };
	if (directory) {
		const entry = fileURLToPath(new URL('./' + directory + '/node_modules/vite/dist/node/index.js', import.meta.url));
		if (!existsSync(entry)) throw new Error('The fixture install is missing: ' + entry);
		env.VITE_WATCHER_ENTRY = pathToFileURL(entry).href;
	}
	try {
		await promisify(execFile)(process.execPath, ['--test', script], { timeout: 120_000, windowsHide: true, env });
	} catch (error) {
		throw new Error((error.stdout || '') + '\n' + (error.stderr || ''), { cause: error });
	}
}, 125_000);

it('waits for Date.now() to advance past invalidation before environment-runner reload import', async () => {
	const httpServer = createServer();
	const root = process.cwd();
	const handlerFile = path.resolve(root, './handler.js');
	const viteId = handlerFile.replaceAll('\\', '/');
	let onReloadCb = null;
	let reloadPhase = false;
	const reloadImportTimes = [];
	let initCount = 0;
	let resolveInitialInit;
	let resolveReloadImport;
	let resolveReloadInit;
	const initialInit = new Promise((resolve) => { resolveInitialInit = resolve; });
	const reloadImport = new Promise((resolve) => { resolveReloadImport = resolve; });
	const reloadInit = new Promise((resolve) => { resolveReloadInit = resolve; });

	const evaluatedModules = {
		getModuleById: vi.fn(() => null),
		getModuleByUrl: vi.fn(() => null),
		getModulesByFile: vi.fn(() => []),
		invalidateModule: vi.fn()
	};
	const runnerImport = vi.fn(async (id) => {
		if (id.startsWith('\0')) {
			return {
				onReload(cb) {
					onReloadCb = cb;
					return () => { if (onReloadCb === cb) onReloadCb = null; };
				}
			};
		}
		if (reloadPhase) {
			reloadImportTimes.push(Date.now());
			resolveReloadImport();
		}
		return {
			init() {
				initCount++;
				if (initCount === 1) resolveInitialInit();
				else if (initCount === 2) resolveReloadInit();
			}
		};
	});
	const hotSend = vi.fn((payload) => {
		if (payload?.type === 'full-reload') {
			server.environments.ssr.moduleGraph.invalidateAll();
		}
		if (payload?.type === 'custom' && typeof onReloadCb === 'function') {
			queueMicrotask(() => onReloadCb(payload.data));
		}
	});
	const server = {
		httpServer,
		close: vi.fn(async () => {}),
		middlewares: { stack: [], use: vi.fn() },
		config: {
			command: 'serve',
			root,
			server: { watch: null },
			logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
			plugins: [{
				name: 'vite-plugin-sveltekit-setup',
				api: { options: { paths: {}, adapter: { name: 'adapter-uws' } } }
			}]
		},
		ssrLoadModule: vi.fn(),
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

	const plugin = uws({ handler: './handler.js' });
	let dateNowSpy;
	try {
		await plugin.configureServer(server);
		httpServer.listen(0, '127.0.0.1');
		await once(httpServer, 'listening');
		await initialInit;
		expect(server.ssrLoadModule).not.toHaveBeenCalled();

		const invalidatedAt = 1_700_000_000_000;
		let now = invalidatedAt;
		let sameMsPolls = 0;
		let notifyPolled;
		const polledInSameMs = new Promise((resolve) => { notifyPolled = resolve; });
		dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
			if (now === invalidatedAt && ++sameMsPolls >= 3) notifyPolled();
			return now;
		});

		reloadPhase = true;
		server.environments.ssr.hot.send({ type: 'full-reload' });
		await Promise.race([polledInSameMs, reloadImport]);

		expect(sameMsPolls).toBeGreaterThanOrEqual(3);
		expect(reloadImportTimes).toEqual([]);

		now = invalidatedAt + 1;
		await reloadImport;
		await reloadInit;

		expect(reloadImportTimes).toEqual([invalidatedAt + 1]);
		expect(reloadImportTimes[0]).toBeGreaterThan(invalidatedAt);
		expect(runnerImport).toHaveBeenCalledWith(viteId);
		expect(server.ssrLoadModule).not.toHaveBeenCalled();
	} finally {
		dateNowSpy?.mockRestore();
		await plugin.closeBundle.call({ environment: server.environments.ssr });
		if (httpServer.listening) await new Promise((resolve) => httpServer.close(resolve));
	}
});
