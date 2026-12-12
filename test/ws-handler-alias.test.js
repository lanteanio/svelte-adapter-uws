// `websocket.handler` and `websocket.metrics` written through SvelteKit
// aliases. The Vite plugin and the adapter's esbuild fallback both resolve the
// option before anything imports it, so an alias the option is written with
// has to be resolved there, the way SvelteKit configures it for imports.

import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync, realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { resolveAliasedModule, kitAliases, directoryOptionWarning } from '../src/module-option.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS, startRealRuntime, connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(ROOT, 'test/fixture');

describe('resolveAliasedModule', () => {
	const kit = {
		lib: 'src/lib',
		alias: { plain: 'src/plain', 'wild/*': 'src/wild/*', both: 'src/both.js', 'both/*': 'src/both-dir/*' }
	};

	it('maps $lib, plain and wildcard aliases as SvelteKit configures them', () => {
		expect(resolveAliasedModule('$lib/server/ws.js', kit)).toBe(path.resolve('src/lib/server/ws.js'));
		expect(resolveAliasedModule('plain/ws.js', kit)).toBe(path.resolve('src/plain/ws.js'));
		expect(resolveAliasedModule('plain', kit)).toBe(path.resolve('src/plain'));
		expect(resolveAliasedModule('wild/deep/ws.js', kit)).toBe(path.resolve('src/wild/deep/ws.js'));
		// A key with a sibling `key/*` matches only itself; the wildcard takes the rest.
		expect(resolveAliasedModule('both', kit)).toBe(path.resolve('src/both.js'));
		expect(resolveAliasedModule('both/ws.js', kit)).toBe(path.resolve('src/both-dir/ws.js'));
	});

	it('leaves everything else to the caller', () => {
		expect(resolveAliasedModule('./src/hooks.ws.js', kit)).toBeNull();
		expect(resolveAliasedModule('wild', kit)).toBeNull();
		expect(resolveAliasedModule('plainer/ws.js', kit)).toBeNull();
		expect(resolveAliasedModule('$library/ws.js', kit)).toBeNull();
		expect(resolveAliasedModule('$lib/ws.js', null)).toBeNull();
	});

	it('reads alias targets written with backslashes, as SvelteKit does', () => {
		expect(resolveAliasedModule('wild/ws.js', { alias: { 'wild/*': String.raw`src\wild\*` } })).toBe(path.resolve('src/wild/ws.js'));
	});

	it('completes an aliased path to a module file as Vite does', () => {
		const fixture = path.join(ROOT, 'test/fixture/src');
		const kit = { alias: { wsdir: fixture + '/ws-alias', wsbare: fixture + '/ws-alias/handler' } };
		// A directory resolves to its index file only when it has one; this one has none.
		expect(resolveAliasedModule('wsdir', kit)).toBe(path.join(fixture, 'ws-alias'));
		expect(resolveAliasedModule('wsbare', kit)).toBe(path.join(fixture, 'ws-alias', 'handler.js'));
		expect(resolveAliasedModule('$lib/server/ws-alias-lib', { lib: fixture + '/lib' })).toBe(path.join(fixture, 'lib', 'server', 'ws-alias-lib.js'));
	});

	it('completes an extension before a directory and leaves a directory to the importing resolver', () => {
		const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'uws-alias-order-')));
		try {
			mkdirSync(path.join(dir, 'both'));
			writeFileSync(path.join(dir, 'both.js'), 'export {};\n');
			writeFileSync(path.join(dir, 'both', 'index.js'), 'export {};\n');
			mkdirSync(path.join(dir, 'pkg'));
			writeFileSync(path.join(dir, 'pkg', 'package.json'), '{"main":"lib/entry"}\n');
			const kit = { alias: { $both: path.join(dir, 'both'), $pkg: path.join(dir, 'pkg') } };
			// As Vite: the path with an extension wins over a directory of that name.
			expect(resolveAliasedModule('$both', kit)).toBe(path.join(dir, 'both.js'));
			// A directory is resolved by whatever imports it: Vite with its package
			// entry rules for the plugin, esbuild in the fallback.
			expect(resolveAliasedModule('$pkg', kit)).toBe(path.join(dir, 'pkg'));
			// A target written with backslashes reads as slashes before /* is stripped.
			const written = dir.split(path.sep).join('\\') + '\\*';
			expect(resolveAliasedModule('$w/both', { alias: { '$w/*': written } })).toBe(path.join(dir, 'both.js'));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('warns when the fallback bundles a directory whose package.json the routes may resolve otherwise', () => {
		const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'uws-alias-warn-')));
		try {
			for (const [name, manifest] of [['exported', { exports: { '.': { node: './node.js', default: './index.js' } } }], ['moduled', { module: './esm.js' }], ['plain', { main: './index.js' }], ['bare', null]]) {
				mkdirSync(path.join(dir, name));
				if (manifest) writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify(manifest));
			}
			writeFileSync(path.join(dir, 'file.js'), 'export {};\n');
			expect(directoryOptionWarning('websocket.handler', path.join(dir, 'exported'))).toMatch(/^websocket\.handler names the directory .*"exports" or "module".*Add uws\(\)/);
			expect(directoryOptionWarning('websocket.metrics', path.join(dir, 'moduled'))).toMatch(/^websocket\.metrics names the directory/);
			expect(directoryOptionWarning('websocket.handler', path.join(dir, 'plain'))).toBeNull();
			expect(directoryOptionWarning('websocket.handler', path.join(dir, 'bare'))).toBeNull();
			expect(directoryOptionWarning('websocket.handler', path.join(dir, 'file.js'))).toBeNull();
			expect(directoryOptionWarning('websocket.handler', null)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('resolves SvelteKit 3 alias targets from the Vite root and SvelteKit 2 ones from the working directory', () => {
		const viteRoot = path.join(ROOT, 'test', 'fixture');
		expect(resolveAliasedModule('wsalias/handler.js', kitAliases({ alias: { wsalias: 'src/ws-alias' } }, true, viteRoot))).toBe(path.join(viteRoot, 'src', 'ws-alias', 'handler.js'));
		expect(resolveAliasedModule('wsalias/handler.js', kitAliases({ alias: { wsalias: 'src/ws-alias' } }, false, viteRoot))).toBe(path.resolve('src/ws-alias/handler.js'));
	});

	it('has no $lib on SvelteKit 3, whose configuration is flat', () => {
		expect(kitAliases({ alias: { x: 'y' } }, true, '/root')).toEqual({ lib: null, alias: { x: 'y' }, base: '/root' });
		expect(resolveAliasedModule('$lib/ws.js', kitAliases({}, true))).toBeNull();
		expect(kitAliases({}, false).lib).toBe('src/lib');
		expect(kitAliases({ files: { lib: 'app/lib' } }, false).lib).toBe('app/lib');
	});
});

const describeBuild = hasUWS ? describe : describe.skip;
const ALIASED_BUILD_BUDGET_MS = REAL_BOOT_BUDGET_MS * 4;

describeBuild('aliased module options in a real build', () => {
	/** @type {Array<{ stop: () => Promise<void> }>} */
	const running = [];
	afterEach(async () => {
		while (running.length) await running.pop().stop();
	});

	it.each([
		['aliaslib', 'Vite plugin', 'lib', 'plain'],
		['aliaswild', 'Vite plugin', 'wild', 'lib'],
		['aliaslibfallback', 'esbuild fallback', 'lib', 'wild'],
		['aliasplainfallback', 'esbuild fallback', 'plain', 'lib']
	])('builds and serves %s through the %s', async (variant, _path, handler, metrics) => {
		expect(buildFixtureOnce(variant), `${variant} failed to build`).toBe(true);
		const bundle = readFileSync(path.join(fixtureDir, variantOut(variant), 'server/ws-handler.js'), 'utf8');
		expect(bundle).toMatch(new RegExp(`handler: ["']${handler}["']`));
		const runtime = await startRealRuntime({ variant });
		running.push(runtime);
		const client = await connectRealClient(runtime.wsUrl, { headers: { Origin: runtime.httpUrl } });
		try {
			const opened = await client.waitFor((frame) => frame?.type === 'alias-handler', 5000);
			expect(opened?.parsed).toEqual({ type: 'alias-handler', handler, metrics });
		} finally {
			client.close();
		}
	}, ALIASED_BUILD_BUDGET_MS);
});

describeBuild('the esbuild fallback with a package-like directory option', () => {
	it('warns for the handler and for the metrics option', async () => {
		const { default: adapter } = await import('../src/index.js');
		const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'uws-adapt-dir-')));
		try {
			for (const [name, manifest] of [['ws', { exports: { '.': { node: './node.js', default: './index.js' } } }], ['metrics', { module: './esm.js' }]]) {
				mkdirSync(path.join(dir, name));
				writeFileSync(path.join(dir, name, 'package.json'), JSON.stringify(manifest));
				writeFileSync(path.join(dir, name, 'index.js'), name === 'ws' ? 'export function open() {}\n' : 'export default {};\n');
			}
			const warnings = [];
			const log = { minor() {}, info() {}, success() {}, error() {}, warn: (message) => warnings.push(String(message)) };
			const builder = {
				config: { kit: { paths: { base: '' }, files: { lib: 'src/lib' }, alias: { $wsdir: path.join(dir, 'ws'), $metricsdir: path.join(dir, 'metrics') } } },
				log,
				getBuildDirectory: (name) => path.join(dir, '.svelte-kit', name),
				rimraf: (target) => { expect(path.relative(dir, target)).not.toMatch(/^\.\./); },
				mkdirp: (target) => mkdirSync(target, { recursive: true }),
				writeClient() { return []; },
				writePrerendered() { return []; },
				writeServer() {},
				generateManifest: () => '{}',
				getAppPath: () => '_app',
				prerendered: { paths: [] },
				routes: []
			};
			const instance = adapter({ out: 'build', precompress: false, websocket: { handler: '$wsdir', metrics: '$metricsdir' } });
			instance.vite.plugins[0].configResolved({ root: dir });
			// The server bundle this mock builder never wrote fails a later step;
			// both options have been bundled, and warned about, by then.
			await instance.adapt(builder).catch(() => {});
			expect(warnings.filter(message => message.startsWith('websocket.handler names the directory'))).toHaveLength(1);
			expect(warnings.filter(message => message.startsWith('websocket.metrics names the directory'))).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60000);
});
