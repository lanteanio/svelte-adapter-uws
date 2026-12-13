import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createBuilder } from 'vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { WebSocket } from 'ws';
import adapter from '../../../src/index.js';
import uws from '../../../src/vite.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const script = fileURLToPath(import.meta.url);
// The alias build runs from the repository root, so the Vite root is not the
// working directory. Its relative output must follow the working directory.
const aliasRootBuild = process.argv.includes('--build-alias-root');
if (!aliasRootBuild) process.chdir(root);
process.env.KIT3_MODULE_TOKEN = 'fixture-secret';
const aliasDir = path.join(root, 'src', 'ws-root-alias');
const aliasOut = path.join(root, 'build-alias-root');
const repository = path.resolve(root, '../../..');
// SvelteKit's build analysis loads the Vite configuration file again, so the
// alias build needs one; it names its root, which is not the working directory.
const aliasConfig = path.join(root, 'vite.alias-root.config.js');

function buildChild(mode) {
	const result = spawnSync(process.execPath, [script, mode], {
		cwd: root, env: process.env, encoding: 'utf8', timeout: 120000, windowsHide: true
	});
	assert.ifError(result.error);
	return result;
}

if (aliasRootBuild) {
	// No uws(): the adapter bundles the handler itself, resolving the alias
	// from the Vite root as SvelteKit 3 does.
	const builder = await createBuilder({ configFile: aliasConfig });
	await builder.buildApp();
} else if (process.argv.includes('--build') || process.argv.includes('--build-fallback')) {
	const fallback = process.argv.includes('--build-fallback');
	const builder = await createBuilder({
		configFile: false, root,
		plugins: [sveltekit({ adapter: adapter({ websocket: { handler: './src/socket.js', metrics: './src/metrics.js' } }) }),
			...(fallback ? [] : [uws(), {
				name: 'fixture-initialized-entries',
				buildStart() {
					if (this.environment?.name !== 'ssr') return;
					for (const [name, source] of [['__a#start.js', './src/entry-start.js'], ['__b%release.js', './src/entry-release.js']]) {
						this.emitFile({ type: 'chunk', id: fileURLToPath(new URL(source, import.meta.url)), fileName: name });
					}
				}
			}])]
	});
	await builder.buildApp();
} else if (process.argv.includes('--fallback')) {
	await import('./packed-modules.mjs');
	const handler = new URL('./src/socket.js', import.meta.url);
	const original = readFileSync(handler);
	try {
		for (const id of ['$app/env', '$app/env/private', '$app/env/public', '$app/environment',
			'$env/dynamic/private', '$env/dynamic/public', '$env/static/private', '$env/static/public']) {
			writeFileSync(handler, `import * as environment from ${JSON.stringify(id)};\nexport function message(ws) { ws.send(JSON.stringify(environment)); }\n`);
			const result = buildChild('--build-fallback');
			assert.notEqual(result.status, 0, `${id} without uws() must fail`);
			assert.match(result.stdout + result.stderr, /SvelteKit 3 virtual imports in server modules require the Vite plugin\. Add uws\(\)/, `${id} must explain the required configuration`);
		}
	} finally {
		writeFileSync(handler, original);
	}
	console.log('Kit 3 fallback: all eight virtual import forms give actionable errors');
	mkdirSync(aliasDir, { recursive: true });
	writeFileSync(aliasConfig, [
		"import { sveltekit } from '@sveltejs/kit/vite';",
		"import adapter from '../../../src/index.js';",
		'export default {',
		'	root: ' + JSON.stringify(root) + ", logLevel: 'error',",
		"	plugins: [sveltekit({ alias: { wsroot: 'src/ws-root-alias' }, adapter: adapter({ out: " + JSON.stringify(path.relative(repository, aliasOut)) + ", websocket: { handler: 'wsroot/handler.js' } }) })]",
		'};',
		''
	].join('\n'));
	try {
		writeFileSync(path.join(aliasDir, 'handler.js'), "export function open(ws) { ws.send('alias-root-marker'); }\n");
		const result = spawnSync(process.execPath, [script, '--build-alias-root'], {
			cwd: repository, env: process.env, encoding: 'utf8', timeout: 120000, windowsHide: true
		});
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		const bundled = readdirSync(aliasOut, { recursive: true }).filter(file => String(file).endsWith('.js'))
			.some(file => readFileSync(path.join(aliasOut, String(file)), 'utf8').includes('alias-root-marker'));
		assert.ok(bundled, 'The aliased handler must be bundled from the Vite root');
	} finally {
		rmSync(aliasDir, { recursive: true, force: true });
		rmSync(aliasOut, { recursive: true, force: true });
		rmSync(aliasConfig, { force: true });
	}
	console.log('Kit 3 fallback: an aliased handler resolves from the Vite root, not the working directory');
} else {
	const result = buildChild('--build');
	assert.equal(result.status, 0, result.stdout + result.stderr);
	for (const mode of ['single', 'acceptor', ...(process.platform === 'linux' ? ['reuseport'] : [])]) await exercise(mode);
}

async function exercise(mode) {
	const reserve = createNetServer();
	reserve.listen(0, '127.0.0.1');
	await once(reserve, 'listening');
	const port = reserve.address().port;
	await new Promise((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
	const origin = 'http://127.0.0.1:' + port;
	const child = spawn(process.execPath, ['build/index.js'], {
		cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: origin,
			CLUSTER_WORKERS: mode === 'single' ? '' : '2', CLUSTER_MODE: mode === 'reuseport' ? 'reuseport' : 'acceptor' }
	});
	let output = '';
	child.stdout.on('data', data => { output += data; });
	child.stderr.on('data', data => { output += data; });
	let socket;
	const watchdog = setTimeout(() => child.kill('SIGKILL'), 60000);
	try {
		const deadline = Date.now() + 25000;
		const workers = new Set();
		while (Date.now() < deadline && workers.size < (mode === 'single' ? 1 : 2)) {
			assert.equal(child.exitCode, null, output);
			let response;
			try { response = await fetch(origin + '/capabilities', { headers: { connection: 'close' }, signal: AbortSignal.timeout(1000) }); } catch {}
			if (!response?.ok) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
			const state = await response.json();
			assertCapabilities(state, mode);
			workers.add(state.threadId);
		}
		assert.equal(workers.size, mode === 'single' ? 1 : 2, 'Every serving worker must return initialized HTTP state: ' + output);
		for (let n = 0; n < (mode === 'single' ? 1 : 4); n++) {
			socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: { Origin: origin } });
			await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
			const reply = once(socket, 'message', { signal: AbortSignal.timeout(10000) });
			socket.send(JSON.stringify({ type: 'fixture-capabilities' }));
			const [frame] = await reply;
			assertCapabilities(JSON.parse(frame.toString()), mode);
			socket.terminate();
			socket = null;
		}
		console.log('Kit 3 initialized entries and instrumentation: ' + mode);
	} finally {
		socket?.terminate();
		if (child.exitCode === null && child.signalCode === null) {
			const exited = once(child, 'exit');
			child.kill('SIGTERM');
			const force = setTimeout(() => child.kill('SIGKILL'), 5000);
			try { await exited; } finally { clearTimeout(force); }
		}
		clearTimeout(watchdog);
	}
}

function assertCapabilities(state, mode) {
	assert.equal(state.applicationStarts, 1);
	assert.deepEqual(state.entries, ['start', 'release', 'ready']);
	assert.deepEqual(state.instrumentation, { count: 1, token: 'fixture-secret' });
	assert.equal(state.isMainThread, mode === 'single');
}
