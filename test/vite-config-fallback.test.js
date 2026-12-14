import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import adapter from '../src/index.js';
import uws from '../src/vite.js';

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

const kit3Dir = resolve('test/fixtures/kit3');
const kit3ViteCli = join(kit3Dir, 'node_modules/vite/bin/vite.js');

/**
 * Start `vite preview` as a child process with the target project's own Vite
 * binary and resolve once it prints its bound `127.0.0.1:<port>` URL.
 * @param {string} viteCli
 * @param {string} cwd
 */
function startVitePreview(viteCli, cwd) {
	return new Promise((resolveStart, rejectStart) => {
		const proc = spawn(process.execPath, [viteCli, 'preview', '--host', '127.0.0.1', '--port', '0', '--strictPort=false'], {
			cwd,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let out = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				proc.kill();
				rejectStart(new Error('vite preview timed out:\n' + out));
			}
		}, 30_000);
		const onChunk = (chunk) => {
			out += chunk.toString();
			const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
			const m = clean.match(/http:\/\/127\.0\.0\.1:(\d+)/);
			if (m && !settled) {
				settled = true;
				clearTimeout(timer);
				resolveStart({
					url: m[0],
					close: () => new Promise((r) => {
						if (proc.exitCode !== null || proc.signalCode !== null) return r();
						proc.once('exit', () => r());
						proc.kill();
					})
				});
			}
		};
		proc.stdout.on('data', onChunk);
		proc.stderr.on('data', onChunk);
		proc.once('exit', (code) => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				rejectStart(new Error(`vite preview exited ${code}:\n${out}`));
			}
		});
	});
}

describe.skipIf(!existsSync(kit3ViteCli))('real SvelteKit 3 prerender and preview without the Vite plugin', () => {
	it('builds and prerenders a Kit 3 page reading event.platform?.requestId without uws(), and serves it in vite preview', async () => {
		const appDir = mkdtempSync(join(kit3Dir, '.tmp-prerender-'));
		/** @type {{ url: string, close: () => Promise<void> } | null} */
		let previewServer = null;
		try {
			mkdirSync(join(appDir, 'src', 'routes', 'dynamic'), { recursive: true });
			writeFileSync(join(appDir, 'package.json'), JSON.stringify({ type: 'module' }));
			writeFileSync(
				join(appDir, 'vite.config.js'),
				`import { sveltekit } from '@sveltejs/kit/vite';\n` +
				`import adapter from 'svelte-adapter-uws';\n` +
				`export default { plugins: [sveltekit({ adapter: adapter({ out: 'build', websocket: true }) })] };\n`
			);
			writeFileSync(
				join(appDir, 'src', 'app.html'),
				'<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>\n'
			);
			writeFileSync(
				join(appDir, 'src', 'hooks.server.js'),
				'export async function handle({ event, resolve }) {\n' +
				'\tevent.locals.rid = event.platform?.requestId ?? "none";\n' +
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

			execFileSync(process.execPath, [kit3ViteCli, 'build'], {
				cwd: appDir,
				stdio: 'pipe',
				timeout: 120_000
			});

			const prerenderedHtml = join(appDir, 'build', 'prerendered', 'index.html');
			expect(existsSync(prerenderedHtml)).toBe(true);
			expect(readFileSync(prerenderedHtml, 'utf8')).toContain('<p id="rid">none</p>');

			previewServer = await startVitePreview(kit3ViteCli, appDir);
			const dynRes = await fetch(`${previewServer.url}/dynamic`);
			expect(dynRes.status).toBe(200);
			expect(await dynRes.text()).toContain('<p id="dyn">none</p>');
		} finally {
			if (previewServer) await previewServer.close();
			rmSync(appDir, { recursive: true, force: true });
		}
	}, 180_000);
});
