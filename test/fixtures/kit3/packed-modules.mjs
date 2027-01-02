// An actual tarball outside the checkout cannot inherit its dev dependencies.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNpm } from '../../helpers/run-npm.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = fileURLToPath(new URL('.', import.meta.url));
// Kit resolves its files to their long names. The Windows temp folder can be the
// short one, such as RUNNER~1, and the build then misses its own files.
const app = realpathSync.native(mkdtempSync(join(tmpdir(), 'kit3-uws-modules-')));
const installed = join(app, 'node_modules', 'svelte-adapter-uws');
const links = [];

function build(options, plugin) {
	writeFileSync(join(app, 'vite.config.js'), `
import { sveltekit } from '@sveltejs/kit/vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';
export default { plugins: [sveltekit({ adapter: adapter(${JSON.stringify(options)}) })${plugin ? ', uws()' : ''}] };
`);
	const result = spawnSync(process.execPath, [join(app, 'node_modules/vite/bin/vite.js'), 'build'], {
		cwd: app, encoding: 'utf8', windowsHide: true, timeout: 120000
	});
	assert.ifError(result.error);
	const output = result.stdout + result.stderr;
	if (plugin) {
		assert.equal(result.status, 0, output);
	} else {
		assert.notEqual(result.status, 0, JSON.stringify(options));
		assert.match(output, /Add uws\(\) from 'svelte-adapter-uws\/vite'/, output);
	}
}

try {
	const [pack] = JSON.parse(runNpm(['pack', '--json', '--pack-destination', app], { cwd: root, encoding: 'utf8' }));
	mkdirSync(installed, { recursive: true });
	const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
	execFileSync(tar, ['-xzf', pack.filename, '-C', installed, '--strip-components=1'], { cwd: app });

	// Reuse the locked Kit 3 and Vite 8 install offline. Keep the adapter's
	// HTML parser private to it, as it is on a non-hoisted install.
	for (const name of readdirSync(join(fixture, 'node_modules'))) {
		if (name.startsWith('.') || name === 'svelte-adapter-uws' || name === 'esbuild') continue;
		const modules = join(name === 'parse5' ? installed : app, 'node_modules');
		mkdirSync(modules, { recursive: true });
		const target = join(modules, name);
		const source = join(fixture, 'node_modules', name);
		// Kit names fallback entries relative to the app's routes. A junction
		// to a checkout on another Windows drive gives it an absolute path.
		if (name === '@sveltejs') {
			cpSync(source, target, { recursive: true });
			continue;
		}
		symlinkSync(source, target, 'junction');
		links.push(target);
	}
	const resolve = createRequire(join(installed, 'package.json')).resolve;
	assert.throws(() => resolve('esbuild'), { code: 'MODULE_NOT_FOUND' });
	// Catch a link back to the checkout even on a single-drive host.
	assert.equal(resolve('@sveltejs/kit/package.json'), join(app, 'node_modules/@sveltejs/kit/package.json'));
	writeFileSync(join(app, 'package.json'), '{"type":"module","private":true}');
	mkdirSync(join(app, 'src/routes'), { recursive: true });
	copyFileSync(join(fixture, 'src/app.html'), join(app, 'src/app.html'));
	writeFileSync(join(app, 'src/routes/+page.svelte'), '<p>module test</p>');

	const tracing = './src/tracing.ts';
	const primaryInit = './src/primary.ts';
	const renderer = './src/waiting-room.ts';
	const metrics = './src/metrics.ts';
	const upgradeAdmission = { maxConcurrent: 2, waitingRoom: { renderer } };
	writeFileSync(join(app, tracing), 'export const provider = { startSpan: (name: string) => name };');
	writeFileSync(join(app, primaryInit), 'export function primaryInit() { return "primary"; }');
	writeFileSync(join(app, renderer), 'export function renderWaitingRoom() { return "rendered"; }');
	writeFileSync(join(app, metrics), 'export const registry = { label: "metrics" };');
	const hooks = join(app, 'src/hooks.ws.ts');
	writeFileSync(hooks, 'globalThis.__handlerLoaded = true; export function open() { return "open"; }');

	build({ tracing, websocket: { metrics, primaryInit, upgradeAdmission } }, true);
	const load = name => import(pathToFileURL(join(app, 'build', name + '.js')).href);
	assert.equal((await load('server/primary-init')).default(), 'primary');
	assert.equal(globalThis.__handlerLoaded, undefined, 'primaryInit must not evaluate hooks.ws');
	assert.equal((await load('server/ws-handler')).open(), 'open');
	assert.equal((await load('server/tracing-provider')).default.startSpan('trace'), 'trace');
	assert.equal((await load('server/waiting-room-renderer')).default(), 'rendered');
	assert.equal((await load('server/metrics-registry')).default.label, 'metrics');
	const parser = await load('utils/html-parser');
	assert.equal(parser.parse, undefined, 'only a waiting room needs the parser');
	await parser.loadHtmlParser();
	assert.equal(typeof parser.parse, 'function');

	build({ websocket: true }, false);
	unlinkSync(hooks);
	for (const options of [{ tracing }, { websocket: { metrics } }, { websocket: { primaryInit } }, { websocket: { upgradeAdmission } }]) {
		build(options, false);
	}
	console.log('Packed Kit 3 build: all five server modules work with uws() and explain its absence without esbuild');
} finally {
	for (const link of links) unlinkSync(link);
	rmSync(app, { recursive: true, force: true });
}
