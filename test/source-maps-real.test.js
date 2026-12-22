// A build started where the intermediate files of the build machine do not
// exist. Its stack traces have to name the files and lines of the app, for an
// error in a route and for one created in src/hooks.ws.js.

import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { freePort, hasUWS } from './helpers/real-runtime.js';

const { NODE_ENV: _test, ...env } = process.env;
const baseEnv = { ...env, USED_KEY: 'value-in-the-bundle', UNUSED_KEY: 'value-nobody-imports' };

// The SvelteKit 3 fixture has an installed copy of the adapter, not this checkout.
const source = file => JSON.stringify(pathToFileURL(resolve(file)).href);

function writeApp(root, kit3, sourcemap) {
	mkdirSync(join(root, 'src/routes/boom'), { recursive: true });
	const adapter = "adapter: adapter({ precompress: false, warmup: false, websocket: true })";
	writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
	writeFileSync(join(root, 'vite.config.js'), [
		"import { sveltekit } from '@sveltejs/kit/vite';",
		`import adapter from ${source('src/index.js')};`,
		`import uws from ${source('src/vite.js')};`,
		`export default { plugins: [sveltekit(${kit3 ? `{ ${adapter} }` : ''}), uws()]${sourcemap === undefined ? '' : `, build: { sourcemap: ${sourcemap} }`} };`
	].join('\n'));
	if (!kit3) writeFileSync(join(root, 'svelte.config.js'), `import adapter from ${source('src/index.js')};\nexport default { kit: { ${adapter} } };\n`);
	writeFileSync(join(root, 'src/app.html'), '%sveltekit.head%%sveltekit.body%');
	// The thrown errors stand on line 4 of their files.
	writeFileSync(join(root, 'src/routes/boom/+server.js'), '// one\n// two\nexport function GET() {\n\tthrow new Error("route");\n}\n');
	if (kit3) {
		writeFileSync(join(root, 'src/env.js'), `import { defineEnvVars } from '@sveltejs/kit/env';\nexport const variables = defineEnvVars({ USED_KEY: { static: true }, UNUSED_KEY: { static: true } });\n`);
		mkdirSync(join(root, 'src/routes/key'));
		writeFileSync(join(root, 'src/routes/key/+server.js'), "import { USED_KEY } from '$app/env/private';\nexport const GET = () => new Response(USED_KEY);\n");
	}
	writeFileSync(join(root, 'src/hooks.ws.js'), '// one\n// two\nexport function init() {\n\tconsole.error("socket hook " + new Error("hook").stack);\n}\n');
	writeFileSync(join(root, 'src/hooks.server.js'), 'export function handleError({ error }) {\n\tconsole.error("handled " + error.stack + "\\nend of stack");\n}\n');
}

/** Build, move the result away from .svelte-kit, start it and request the route. */
async function traces({ fixture, kit3, sourcemap, flags }) {
	const root = mkdtempSync(resolve(fixture, 'build-maps-'));
	const deployed = mkdtempSync(resolve(fixture, 'build-deployed-'));
	let child;
	try {
		writeApp(root, kit3, sourcemap);
		execFileSync(process.execPath, [resolve(fixture, 'node_modules/vite/bin/vite.js'), 'build'], { cwd: root, env: baseEnv, stdio: 'pipe' });
		cpSync(join(root, 'build'), join(deployed, 'app'), { recursive: true });
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		writeFileSync(join(deployed, 'package.json'), '{"type":"module"}\n');
		const read = dir => readdirSync(join(deployed, 'app', dir), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
			.map(entry => readFileSync(join(entry.parentPath, entry.name), 'latin1')).join('\n');
		const client = read('client'), all = read('.');
		const port = await freePort();
		let output = '';
		child = spawn(process.execPath, [...flags, join(deployed, 'app/index.js')], {
			cwd: deployed, env: { ...baseEnv, HOST: '127.0.0.1', PORT: String(port), ORIGIN: 'http://127.0.0.1:' + port }, stdio: ['ignore', 'pipe', 'pipe']
		});
		child.stdout.on('data', chunk => { output += chunk; });
		child.stderr.on('data', chunk => { output += chunk; });
		await expect.poll(() => output, { timeout: 20000 }).toContain('Listening on');
		expect((await fetch(`http://127.0.0.1:${port}/boom`)).status).toBe(500);
		await expect.poll(() => output, { timeout: 5000 }).toContain('end of stack');
		return { output: output.replaceAll('\\', '/'), client, all };
	} finally {
		if (child?.exitCode === null) {
			child.kill('SIGKILL');
			await new Promise(done => child.once('close', done));
		}
		for (const dir of [root, deployed]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

const kit2 = { fixture: 'test/fixture', kit3: false };
const kit3 = { fixture: 'test/fixtures/kit3', kit3: true };
const ROUTE = /handled Error: route\s+at GET \(.*src\/routes\/boom\/\+server\.js:4:/;
const HOOK = /socket hook Error: hook\s+at .*src\/hooks\.ws\.js:4:/;

describe.runIf(hasUWS)('stack traces of a deployed build', () => {
	it.each([
		['SvelteKit 3', { ...kit3, flags: ['--enable-source-maps'] }],
		['SvelteKit 2 with build.sourcemap', { ...kit2, sourcemap: true, flags: ['--enable-source-maps'] }]
	])('name the files of the app (%s)', async (_name, options) => {
		const { output } = await traces(options);
		expect(output).toMatch(ROUTE);
		expect(output).toMatch(HOOK);
	}, 120000);

	it('name the route without a flag on SvelteKit 3, and no source reaches the browser files or unused private value the build', async () => {
		const { output, client, all } = await traces({ ...kit3, flags: [] });
		expect(output).toMatch(ROUTE);
		expect(client).not.toContain('throw new Error("route")');
		// The maps hold the text of the app, but not of the modules SvelteKit
		// generates: one of them has the value of every static private variable.
		expect(all.includes('// one\\n// two\\nexport function GET()')).toBe(true);
		expect(all.includes('value-in-the-bundle')).toBe(true);
		expect(all.includes('value-nobody-imports')).toBe(false);
	}, 120000);

	it('stay as they are without the maps of Vite', async () => {
		const { output } = await traces({ ...kit2, sourcemap: false, flags: ['--enable-source-maps'] });
		expect(output).toContain('handled Error: route');
		expect(output).not.toMatch(ROUTE);
	}, 120000);
});
