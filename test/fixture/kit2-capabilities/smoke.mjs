import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';

const root = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(import.meta.url);
assert.match(require('@sveltejs/kit/package.json').version, /^2\./, 'Fixture must use SvelteKit 2');
const result = spawnSync(process.execPath, [fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)), 'build'], {
	cwd: root, env: { ...process.env, FIXTURE_MODULE_TOKEN: 'kit2-secret' },
	encoding: 'utf8', timeout: 120000, windowsHide: true
});
assert.ifError(result.error);
assert.equal(result.status, 0, result.stdout + result.stderr);
for (const mode of ['single', 'acceptor', ...(process.platform === 'linux' ? ['reuseport'] : [])]) await exercise(mode);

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
			try { response = await fetch(origin + '', { headers: { connection: 'close' }, signal: AbortSignal.timeout(1000) }); } catch {}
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
		console.log('Kit 2 independent builder capabilities and instrumentation: ' + mode);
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
	assert.equal(state.token, 'kit2-secret');
	assert.equal(state.instrumentation, 1);
	assert.equal(state.isMainThread, mode === 'single');
}
