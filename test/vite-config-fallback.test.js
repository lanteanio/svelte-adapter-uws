import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import adapter from '../src/index.js';
import uws from '../src/vite.js';
import { hasUWS } from './helpers/real-runtime.js';

let httpServer;
let configRoot;
const clients = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.terminate();
	if (httpServer) await new Promise(resolve => httpServer.close(resolve));
	httpServer = null;
	if (configRoot) rmSync(configRoot, { recursive: true, force: true });
	configRoot = null;
	vi.unstubAllEnvs();
});

describe('SvelteKit platform emulation', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('allows optional reads during prerender and preview without a plugin', () => {
		vi.stubGlobal('__uws_dev_platform', undefined);
		const emulator = adapter({ websocket: true }).emulate();
		for (const prerender of [false, true, 'auto']) {
			const platform = emulator.platform({ config: {}, prerender });
			expect(platform?.requestId).toBeUndefined();
			expect(platform).toBeUndefined();
		}
	});

	it('diagnoses a missing plugin only for a freshly started Kit dev server', async () => {
		vi.stubGlobal('__uws_dev_platform', undefined);
		const app = adapter({ websocket: true });
		vi.stubGlobal('__SVELTEKIT_TRACK__', () => {});
		const dev = app.emulate();
		const details = { config: {}, prerender: false };
		const platform = await dev.platform(details);
		expect(() => platform?.requestId).toThrow('WebSocket platform not available in dev. Add the Vite plugin.');
		expect(() => dev.platform({ ...details, prerender: true }).publish).toThrow('uws()');
		// A later preview in this process still sees the tracker dev left behind.
		expect(app.emulate().platform(details)).toBeUndefined();
		expect(adapter({ websocket: true }).emulate().platform(details)).toBeUndefined();
		vi.stubGlobal('__SVELTEKIT_TRACK__', () => {});
		expect(() => app.emulate().platform(details).publish).toThrow('uws()');
	});

	it('takes the mode from Vite ConfigEnv where SvelteKit installs the adapter plugin', () => {
		vi.stubGlobal('__uws_dev_platform', undefined);
		const details = { config: {}, prerender: false };
		for (const [env, hint] of [
			[{ command: 'serve', isPreview: false }, true],
			[{ command: 'serve', isPreview: true }, false],
			[{ command: 'build', isPreview: false }, false]
		]) {
			const app = adapter({ websocket: true });
			const plugin = app.vite.plugins[0];
			plugin.config({}, env);
			// Real Vite ResolvedConfig does not carry `isPreview`.
			plugin.configResolved({ root: process.cwd(), command: env.command });
			vi.stubGlobal('__SVELTEKIT_TRACK__', hint ? undefined : () => {});
			const platform = app.emulate().platform(details);
			if (hint) expect(() => platform.publish).toThrow('uws()');
			else expect(platform).toBeUndefined();
		}
	});

	it('hands out the platform of the plugin and gives each request its own id', () => {
		const dev = { publish: vi.fn() };
		vi.stubGlobal('__uws_dev_platform', dev);
		// Preview evaluates the plugin too and installs no tracker.
		const emulator = adapter({ websocket: true }).emulate();
		const a = emulator.platform({ config: {}, prerender: false });
		const b = emulator.platform({ config: {}, prerender: false });
		expect(a.publish).toBe(dev.publish);
		expect(a.requestId).toBeTruthy();
		expect(b.requestId).toBeTruthy();
		expect(b.requestId).not.toBe(a.requestId);
		expect(dev).not.toHaveProperty('requestId');
	});

	it('returns undefined in dev without throwing when websockets are disabled', () => {
		vi.stubGlobal('__uws_dev_platform', undefined);
		const app = adapter({ websocket: false });
		app.vite.plugins[0].config({}, { command: 'serve', isPreview: false });
		vi.stubGlobal('__SVELTEKIT_TRACK__', () => {});
		expect(app.emulate().platform({ config: {}, prerender: false })).toBeUndefined();
	});
});

function connect(port, origin) {
	return new Promise((resolve, reject) => {
		const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
			headers: { origin, host: 'untrusted.example' }
		});
		clients.push(client);
		client.on('message', data => {
			const message = JSON.parse(data.toString());
			if (message.type !== 'welcome') resolve({ status: 101, message });
		});
		client.once('unexpected-response', (_request, response) => {
			response.resume();
			resolve({ status: response.statusCode });
		});
		client.once('error', reject);
	});
}

describe('adapter configuration fallback', () => {
	it('refuses unreadable configuration instead of dropping its restrictions', async () => {
		const scratch = resolve('test-results');
		mkdirSync(scratch, { recursive: true });
		configRoot = mkdtempSync(join(scratch, 'vite-fallback-'));
		writeFileSync(join(configRoot, 'svelte.config.mjs'), "throw new Error('Configuration unavailable');\n");
		httpServer = createServer();
		await expect(uws().configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: configRoot, server: {}, plugins: [], logger: { warn() {}, info() {}, error() {} } }
		})).rejects.toThrow('Could not read svelte.config.mjs to resolve adapter WebSocket configuration');
	});

	it('loads handler, metrics and origin prefix from the config without a plugin API', async () => {
		const scratch = resolve('test-results');
		mkdirSync(scratch, { recursive: true });
		configRoot = mkdtempSync(join(scratch, 'vite-fallback-'));
		const handler = join(configRoot, 'handler.mjs');
		const metrics = join(configRoot, 'metrics.mjs');
		writeFileSync(join(configRoot, 'package.json'), '{"type":"module"}');
		writeFileSync(handler, `export function open(ws, ctx) {
			ws.send(JSON.stringify({ handler: 'configured', metrics: ctx.platform.metrics.marker }));
		}`);
		writeFileSync(metrics, "export default { marker: 'configured registry' };\n");
		writeFileSync(join(configRoot, 'svelte.config.js'),
			`import adapter from ${JSON.stringify(new URL('../src/index.js', import.meta.url).href)};
			export default { kit: { adapter: adapter({ envPrefix: 'FALLBACK_', websocket: {
				handler: ${JSON.stringify(handler)}, metrics: ${JSON.stringify(metrics)}
			} }) } };`);
		vi.stubEnv('ORIGIN', 'https://bare.example');
		vi.stubEnv('FALLBACK_ORIGIN', 'https://configured.example');
		httpServer = createServer((_req, res) => { res.writeHead(404); res.end(); });
		const loaded = [];
		await uws({ allowedOrigins: 'same-origin' }).configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: configRoot, server: {}, plugins: [], logger: { warn() {}, info() {}, error() {} } },
			async ssrLoadModule(id) {
				loaded.push(id);
				return import(pathToFileURL(id).href);
			}
		});
		await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
		const port = httpServer.address().port;
		expect(await connect(port, 'https://bare.example')).toEqual({ status: 403 });
		expect(await connect(port, 'http://untrusted.example')).toEqual({ status: 403 });
		expect(await connect(port, 'https://configured.example')).toEqual({
			status: 101, message: { handler: 'configured', metrics: 'configured registry' }
		});
		// Vite keys module files with forward slashes on Windows.
		const viteId = (file) => process.platform === 'win32' ? file.replaceAll('\\', '/') : file;
		expect(loaded).toEqual([viteId(metrics), viteId(handler)]);
	});

	it.each([null, false, true, 1, [], {}, () => 'APP_'])('rejects non-string envPrefix %#', envPrefix => {
		expect(() => adapter({ envPrefix })).toThrow('envPrefix must be a string');
	});

	it.each([undefined, '', 'APP_'])('accepts string prefixes and the default %#', envPrefix => {
		expect(adapter({ envPrefix }).envPrefix).toBe(envPrefix ?? '');
	});
});

const adapterEntryUrl = new URL('../src/adapter.js', import.meta.url).href;
const vitePluginEntryUrl = new URL('../src/vite.js', import.meta.url).href;
describe.runIf(hasUWS)('$env/static in server modules bundled without the Vite plugin', () => {
	it('comes from kit.env.dir', async () => {
		const root = mkdtempSync(join(tmpdir(), 'uws-fallback-env-'));
		const cwd = process.cwd();
		try {
			mkdirSync(join(root, 'config/env'), { recursive: true });
			writeFileSync(join(root, '.env.production'), 'FALLBACK_ENV_SOURCE=working directory\n');
			writeFileSync(join(root, 'config/env/.env.production'), 'FALLBACK_ENV_SOURCE=env directory\n');
			writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
			writeFileSync(join(root, 'hooks.ws.js'), "export { FALLBACK_ENV_SOURCE as source } from '$env/static/private';\n");
			const instance = adapter({ out: join(root, 'build'), precompress: false, websocket: { handler: join(root, 'hooks.ws.js') } });
			// Start esbuild's service here: it holds its directory open on Windows.
			await (await import('esbuild')).transform('');
			process.chdir(root);
			await instance.adapt({
				config: { kit: { paths: { base: '' }, env: { dir: 'config/env' } } },
				log: { minor() {}, warn() {} },
				getBuildDirectory: name => join(root, '.svelte-kit', name),
				rimraf: target => rmSync(target, { recursive: true, force: true }),
				mkdirp: target => mkdirSync(target, { recursive: true }),
				writeClient() {},
				writePrerendered() {},
				writeServer(dir) { writeFileSync(join(dir, 'index.js'), 'export class Server {}'); },
				generateManifest: () => '{}',
				getAppPath: () => '_app',
				prerendered: { paths: [] },
				routes: [],
				copy: (from, to) => cpSync(from, to, { recursive: true })
			});
			process.chdir(cwd);
			const built = await import(pathToFileURL(join(root, 'build/server/ws-handler.js')).href);
			expect(built.source).toBe('env directory');
		} finally {
			process.chdir(cwd);
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}, 60000);
});

describe.runIf(hasUWS)('the build mode without the Vite plugin', () => {
	// SvelteKit 2 with Vite's own command line, inside the fixture so that its
	// packages resolve.
	async function buildApp({ env: files, kit = '', route, hooks }, args = []) {
		const root = mkdtempSync(resolve('test/fixture/build-mode-'));
		try {
			mkdirSync(join(root, 'src/routes'), { recursive: true });
			for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
			writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
			writeFileSync(join(root, 'vite.config.js'), "import { sveltekit } from '@sveltejs/kit/vite';\nexport default { plugins: [sveltekit()] };\n");
			writeFileSync(join(root, 'svelte.config.js'), `import adapter from 'svelte-adapter-uws';\nexport default { kit: { adapter: adapter({ precompress: false, websocket: true })${kit} } };\n`);
			writeFileSync(join(root, 'src/app.html'), '%sveltekit.head%%sveltekit.body%');
			writeFileSync(join(root, 'src/routes/+server.js'), route);
			writeFileSync(join(root, 'src/hooks.ws.js'), hooks);
			const { NODE_ENV: _test, ...env } = process.env;
			execFileSync(process.execPath, [resolve('test/fixture/node_modules/vite/bin/vite.js'), 'build', ...args], { cwd: root, env, stdio: 'pipe' });
			const load = file => import(pathToFileURL(join(root, file)).href);
			return { hooks: await load('build/server/ws-handler.js'), route: await load('.svelte-kit/output/server/entries/endpoints/_server.js') };
		} finally {
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}

	it.each([[['--mode', 'staging'], 'staging'], [['--mode=staging'], 'staging'], [[], 'production']])(
		'reads the env files of vite build %j', async (args, source) => {
			const { hooks } = await buildApp({
				env: Object.fromEntries(['staging', 'production'].map(mode => ['.env.' + mode, `BUILD_MODE_SOURCE=${mode}\n`])),
				route: "import { BUILD_MODE_SOURCE } from '$env/static/private';\nexport const GET = () => new Response(BUILD_MODE_SOURCE);\n",
				hooks: "export { BUILD_MODE_SOURCE as source } from '$env/static/private';\n"
			}, args);
			expect(hooks.source).toBe(source);
		}, 120000);

	it('puts the names into the env modules that a route gets with kit.env.privatePrefix', async () => {
		const names = `import * as staticPrivate from '$env/static/private';
import * as staticPublic from '$env/static/public';
import { env as dynamicPrivate } from '$env/dynamic/private';
import { env as dynamicPublic } from '$env/dynamic/public';
const names = module => Object.keys(module).filter(name => name.startsWith('PREFIXED_')).sort();
`;
		const file = 'PREFIXED_SECRET_A=1\nPREFIXED_OTHER=2\nPREFIXED_PUBLIC_A=3\n';
		const { hooks, route } = await buildApp({
			env: { '.env': file },
			kit: ", env: { publicPrefix: 'PREFIXED_PUBLIC_', privatePrefix: 'PREFIXED_SECRET_' }",
			route: names + 'export const GET = () => Response.json([names(staticPrivate), names(staticPublic)]);\n',
			hooks: names + 'export const statics = [names(staticPrivate), names(staticPublic)];\nexport const dynamics = () => [names(dynamicPrivate), names(dynamicPublic)];\n'
		});
		expect(await (await route.GET()).json()).toEqual([['PREFIXED_SECRET_A'], ['PREFIXED_PUBLIC_A']]);
		expect(hooks.statics).toEqual([['PREFIXED_SECRET_A'], ['PREFIXED_PUBLIC_A']]);
		for (const line of file.trim().split('\n')) vi.stubEnv(...line.split('='));
		try { expect(hooks.dynamics()).toEqual([['PREFIXED_SECRET_A'], ['PREFIXED_PUBLIC_A']]); } finally { vi.unstubAllEnvs(); }
	}, 120000);
});

const kit3Dir = resolve('test/fixtures/kit3');
const kit3ViteCli = join(kit3Dir, 'node_modules/vite/bin/vite.js');
const kit2Dir = resolve('test/fixture');
const kit2ViteCli = join(kit2Dir, 'node_modules/vite/bin/vite.js');

/**
 * Stop a spawned Vite child process and wait until its stdio handles close,
 * escalating to SIGKILL if graceful termination stalls.
 * @param {import('node:child_process').ChildProcess} proc
 */
function stopProc(proc) {
	return new Promise((done) => {
		if (proc.exitCode !== null || proc.signalCode !== null) {
			if (proc.stdout?.destroyed && proc.stderr?.destroyed) return done();
		}
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			clearTimeout(killTimer);
			done();
		};
		proc.once('close', finish);
		const killTimer = setTimeout(() => {
			try { proc.kill('SIGKILL'); } catch {}
		}, 5_000);
		killTimer.unref();
		try { proc.kill(); } catch { finish(); }
	});
}

/**
 * Start `vite dev` or `vite preview` as a child process with the target
 * project's own Vite binary and resolve once it prints its bound
 * `127.0.0.1:<port>` URL.
 * @param {string} viteCli
 * @param {'dev' | 'preview'} command
 * @param {string} cwd
 */
function startViteServer(viteCli, command, cwd) {
	return new Promise((resolveStart, rejectStart) => {
		const proc = spawn(process.execPath, [viteCli, command, '--host', '127.0.0.1', '--port', '0', '--strictPort=false'], {
			cwd,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let cleanOut = '';
		let settled = false;
		/** @type {Set<() => void>} */
		const listeners = new Set();
		const notify = () => {
			for (const fn of [...listeners]) fn();
		};
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				stopProc(proc).finally(() => rejectStart(new Error(`vite ${command} timed out:\n${cleanOut}`)));
			}
		}, 30_000);
		const waitForOutput = (offset, needle, timeoutMs = 5_000) => new Promise((resolveWait) => {
			if (cleanOut.slice(offset).includes(needle)) return resolveWait(cleanOut.slice(offset));
			const check = () => {
				if (cleanOut.slice(offset).includes(needle)) {
					clearTimeout(waitTimer);
					listeners.delete(check);
					resolveWait(cleanOut.slice(offset));
				}
			};
			const waitTimer = setTimeout(() => {
				listeners.delete(check);
				resolveWait(cleanOut.slice(offset));
			}, timeoutMs);
			listeners.add(check);
		});
		const onChunk = (chunk) => {
			cleanOut += chunk.toString().replace(/\x1b\[[0-9;]*m/g, '');
			notify();
			const m = cleanOut.match(/http:\/\/127\.0\.0\.1:(\d+)/);
			if (m && !settled) {
				settled = true;
				clearTimeout(timer);
				resolveStart({
					url: m[0],
					outputOffset: () => cleanOut.length,
					waitForOutput,
					close: () => stopProc(proc)
				});
			}
		};
		proc.stdout.on('data', onChunk);
		proc.stderr.on('data', onChunk);
		proc.once('error', (error) => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				rejectStart(error);
			}
		});
		proc.once('close', (code) => {
			notify();
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				rejectStart(new Error(`vite ${command} exited ${code}:\n${cleanOut}`));
			}
		});
	});
}

/**
 * Write minimal prerendered and dynamic routes that read `event.platform?.requestId`.
 * @param {string} appDir
 * @param {{ publish?: boolean }} [options]
 */
function writePlatformProbeRoutes(appDir, options = {}) {
	mkdirSync(join(appDir, 'src', 'routes', 'dynamic'), { recursive: true });
	writeFileSync(join(appDir, 'package.json'), JSON.stringify({ type: 'module' }));
	writeFileSync(
		join(appDir, 'src', 'app.html'),
		'<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>\n'
	);
	writeFileSync(
		join(appDir, 'src', 'hooks.server.js'),
		'export async function handle({ event, resolve }) {\n' +
		'\tevent.locals.rid = event.platform?.requestId ?? "none";\n' +
		(options.publish ? '\tevent.platform?.publish("probe", "ping", { ok: true });\n' : '') +
		'\treturn resolve(event);\n' +
		'}\n'
	);
	writeFileSync(join(appDir, 'src', 'routes', '+page.js'), 'export const prerender = true;\n');
	writeFileSync(
		join(appDir, 'src', 'routes', '+page.server.js'),
		'export function load({ locals }) { return { rid: locals.rid }; }\n'
	);
	writeFileSync(
		join(appDir, 'src', 'routes', '+page.svelte'),
		'<script>let { data } = $props();</script><p id="rid">{data.rid}</p>\n'
	);
	writeFileSync(
		join(appDir, 'src', 'routes', 'dynamic', '+page.server.js'),
		'export function load({ locals }) { return { rid: locals.rid }; }\n'
	);
	writeFileSync(
		join(appDir, 'src', 'routes', 'dynamic', '+page.svelte'),
		'<script>let { data } = $props();</script><p id="dyn">{data.rid}</p>\n'
	);
}

describe.skipIf(!existsSync(kit3ViteCli))('real SvelteKit 3 prerender, preview and dev platform emulation', () => {
	it('builds and prerenders a Kit 3 page reading event.platform?.requestId without uws(), and serves it in vite preview', async () => {
		const appDir = mkdtempSync(join(kit3Dir, '.tmp-prerender-'));
		/** @type {{ url: string, outputOffset: () => number, waitForOutput: (offset: number, needle: string, timeoutMs?: number) => Promise<string>, close: () => Promise<void> } | null} */
		let previewServer = null;
		try {
			writePlatformProbeRoutes(appDir);
			// Import the checkout's adapter directly rather than the package copy
			// created by `npm ci --install-links` inside test/fixtures/kit3.
			writeFileSync(
				join(appDir, 'vite.config.js'),
				`import { sveltekit } from '@sveltejs/kit/vite';\n` +
				`import adapter from ${JSON.stringify(adapterEntryUrl)};\n` +
				`export default { plugins: [sveltekit({ adapter: adapter({ out: 'build', websocket: true }) })] };\n`
			);

			execFileSync(process.execPath, [kit3ViteCli, 'build'], {
				cwd: appDir,
				stdio: 'pipe',
				timeout: 120_000
			});

			const prerenderedHtml = join(appDir, 'build', 'prerendered', 'index.html');
			expect(existsSync(prerenderedHtml)).toBe(true);
			expect(readFileSync(prerenderedHtml, 'utf8')).toContain('<p id="rid">none</p>');

			previewServer = await startViteServer(kit3ViteCli, 'preview', appDir);
			const dynRes = await fetch(`${previewServer.url}/dynamic`);
			expect(dynRes.status).toBe(200);
			expect(await dynRes.text()).toContain('<p id="dyn">none</p>');
		} finally {
			if (previewServer) await previewServer.close();
			rmSync(appDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, 180_000);

	it('still diagnoses a missing Vite plugin during real Kit 3 vite dev without uws()', async () => {
		const appDir = mkdtempSync(join(kit3Dir, '.tmp-dev-missing-'));
		/** @type {{ url: string, outputOffset: () => number, waitForOutput: (offset: number, needle: string, timeoutMs?: number) => Promise<string>, close: () => Promise<void> } | null} */
		let devServer = null;
		try {
			writePlatformProbeRoutes(appDir);
			writeFileSync(
				join(appDir, 'vite.config.js'),
				`import { sveltekit } from '@sveltejs/kit/vite';\n` +
				`import adapter from ${JSON.stringify(adapterEntryUrl)};\n` +
				`export default { plugins: [sveltekit({ adapter: adapter({ out: 'build', websocket: true }) })] };\n`
			);

			devServer = await startViteServer(kit3ViteCli, 'dev', appDir);
			for (const route of ['/dynamic', '/']) {
				const offset = devServer.outputOffset();
				const res = await fetch(`${devServer.url}${route}`);
				const body = await res.text();
				expect(res.status).toBe(500);
				const logs = await devServer.waitForOutput(offset, 'WebSocket platform not available in dev. Add the Vite plugin.');
				expect(body + '\n' + logs).toContain('WebSocket platform not available in dev. Add the Vite plugin.');
				expect(body + '\n' + logs).toContain('uws()');
			}
		} finally {
			if (devServer) await devServer.close();
			rmSync(appDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, 180_000);

	it('provides per-request ids and publishable platform in Kit 3 prerender and preview with uws()', async () => {
		const appDir = mkdtempSync(join(kit3Dir, '.tmp-preview-uws-'));
		/** @type {{ url: string, outputOffset: () => number, waitForOutput: (offset: number, needle: string, timeoutMs?: number) => Promise<string>, close: () => Promise<void> } | null} */
		let previewServer = null;
		try {
			writePlatformProbeRoutes(appDir, { publish: true });
			writeFileSync(
				join(appDir, 'vite.config.js'),
				`import { sveltekit } from '@sveltejs/kit/vite';\n` +
				`import adapter from ${JSON.stringify(adapterEntryUrl)};\n` +
				`import uws from ${JSON.stringify(vitePluginEntryUrl)};\n` +
				`export default { plugins: [sveltekit({ adapter: adapter({ out: 'build', websocket: true }) }), uws()] };\n`
			);

			execFileSync(process.execPath, [kit3ViteCli, 'build'], {
				cwd: appDir,
				stdio: 'pipe',
				timeout: 120_000
			});

			const prerenderedHtml = join(appDir, 'build', 'prerendered', 'index.html');
			expect(existsSync(prerenderedHtml)).toBe(true);
			const prerenderMatch = readFileSync(prerenderedHtml, 'utf8').match(/<p id="rid">([^<]+)<\/p>/);
			expect(prerenderMatch?.[1]).toMatch(/^[0-9a-f-]{36}$/i);

			previewServer = await startViteServer(kit3ViteCli, 'preview', appDir);
			const first = await fetch(`${previewServer.url}/dynamic`);
			const second = await fetch(`${previewServer.url}/dynamic`);
			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
			const idA = (await first.text()).match(/<p id="dyn">([^<]+)<\/p>/)?.[1];
			const idB = (await second.text()).match(/<p id="dyn">([^<]+)<\/p>/)?.[1];
			expect(idA).toMatch(/^[0-9a-f-]{36}$/i);
			expect(idB).toMatch(/^[0-9a-f-]{36}$/i);
			expect(idA).not.toBe(idB);
		} finally {
			if (previewServer) await previewServer.close();
			rmSync(appDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, 180_000);
});

describe.skipIf(!existsSync(kit2ViteCli))('real SvelteKit 2 prerender, preview and dev without the Vite plugin', () => {
	it('builds, prerenders, previews, and still diagnoses vite dev without uws() on Kit 2', async () => {
		const appDir = mkdtempSync(join(kit2Dir, '.tmp-prerender-'));
		/** @type {{ url: string, outputOffset: () => number, waitForOutput: (offset: number, needle: string, timeoutMs?: number) => Promise<string>, close: () => Promise<void> } | null} */
		let previewServer = null;
		/** @type {{ url: string, outputOffset: () => number, waitForOutput: (offset: number, needle: string, timeoutMs?: number) => Promise<string>, close: () => Promise<void> } | null} */
		let devServer = null;
		try {
			writePlatformProbeRoutes(appDir);
			writeFileSync(
				join(appDir, 'svelte.config.js'),
				`import adapter from ${JSON.stringify(adapterEntryUrl)};\n` +
				`export default { kit: { adapter: adapter({ out: 'build', websocket: true }) } };\n`
			);
			writeFileSync(
				join(appDir, 'vite.config.js'),
				`import { sveltekit } from '@sveltejs/kit/vite';\n` +
				`export default { plugins: [sveltekit()] };\n`
			);

			execFileSync(process.execPath, [kit2ViteCli, 'build'], {
				cwd: appDir,
				stdio: 'pipe',
				timeout: 120_000
			});

			const prerenderedHtml = join(appDir, 'build', 'prerendered', 'index.html');
			expect(existsSync(prerenderedHtml)).toBe(true);
			expect(readFileSync(prerenderedHtml, 'utf8')).toContain('<p id="rid">none</p>');

			previewServer = await startViteServer(kit2ViteCli, 'preview', appDir);
			const dynRes = await fetch(`${previewServer.url}/dynamic`);
			expect(dynRes.status).toBe(200);
			expect(await dynRes.text()).toContain('<p id="dyn">none</p>');
			await previewServer.close();
			previewServer = null;

			devServer = await startViteServer(kit2ViteCli, 'dev', appDir);
			for (const route of ['/dynamic', '/']) {
				const offset = devServer.outputOffset();
				const devRes = await fetch(`${devServer.url}${route}`);
				const devBody = await devRes.text();
				expect(devRes.status).toBe(500);
				const logs = await devServer.waitForOutput(offset, 'WebSocket platform not available in dev. Add the Vite plugin.');
				expect(devBody + '\n' + logs).toContain('WebSocket platform not available in dev. Add the Vite plugin.');
				expect(devBody + '\n' + logs).toContain('uws()');
			}
		} finally {
			if (previewServer) await previewServer.close();
			if (devServer) await devServer.close();
			rmSync(appDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, 180_000);
});

describe.skipIf(!existsSync(kit2ViteCli) || !hasUWS)('real SvelteKit 2 build --watch', () => {
	it('rebuilds after each change', async () => {
		const appDir = mkdtempSync(join(kit2Dir, '.tmp-watch-'));
		let proc = null;
		try {
			writePlatformProbeRoutes(appDir);
			const page = join(appDir, 'src', 'routes', 'dynamic', '+page.svelte');
			writeFileSync(page, '<p>revision-0</p>');
			writeFileSync(join(appDir, 'svelte.config.js'),
				`import adapter from ${JSON.stringify(adapterEntryUrl)};\n` +
				`export default { kit: { adapter: adapter({ out: 'build', websocket: true }) } };\n`);
			writeFileSync(join(appDir, 'vite.config.js'),
				`import { sveltekit } from '@sveltejs/kit/vite';\n` +
				`import uws from ${JSON.stringify(vitePluginEntryUrl)};\n` +
				`export default { plugins: [sveltekit(), uws()] };\n`);
			proc = spawn(process.execPath, [kit2ViteCli, 'build', '--watch'], { cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'] });
			let output = '';
			for (const stream of [proc.stdout, proc.stderr]) stream.on('data', (chunk) => { output += chunk; });
			const adapted = () => output.split('✔ done').length - 1;
			const built = (text) => {
				const root = join(appDir, 'build', 'server');
				try {
					return readdirSync(root, { recursive: true }).some((file) => file.endsWith('.js') && readFileSync(join(root, file), 'utf8').includes(text));
				} catch { return false; }
			};
			for (let revision = 0; revision < 3; revision++) {
				const before = adapted();
				if (revision > 0) writeFileSync(page, `<p>revision-${revision}</p>`);
				const deadline = Date.now() + 50_000;
				while (!(adapted() > before && built(`revision-${revision}`))) {
					if (proc.exitCode !== null) throw new Error(`vite build --watch exited ${proc.exitCode} at revision ${revision}:\n${output.slice(-3000)}`);
					if (Date.now() > deadline) throw new Error(`revision ${revision} was not built:\n${output.slice(-3000)}`);
					await new Promise((done) => setTimeout(done, 100));
				}
			}
		} finally {
			if (proc) await stopProc(proc);
			rmSync(appDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	}, 180_000);
});
