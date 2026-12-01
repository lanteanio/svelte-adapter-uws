import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { WebSocket } from 'ws';

async function freePort() {
	const server = createNetServer();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	return port;
}

function frame(socket, predicate) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => finish(new Error('WebSocket frame timed out')), 10000);
		function finish(error, value) {
			clearTimeout(timer);
			socket.off('message', message);
			socket.off('error', fail);
			socket.off('close', closed);
			if (error) reject(error); else resolve(value);
		}
		function message(data) {
			try {
				const value = JSON.parse(data.toString());
				if (predicate(value)) finish(null, value);
			} catch (error) { finish(error); }
		}
		const fail = error => finish(error);
		const closed = code => finish(new Error('WebSocket closed: ' + code));
		socket.on('message', message);
		socket.on('error', fail);
		socket.on('close', closed);
	});
}

// Keep the caller's fetch; Kit's dev runtime instruments global fetch for SSR.
const fetchHTTP = globalThis.fetch;
process.env.KIT3_MODULE_TOKEN = 'fixture-secret';
const reload = process.argv.includes('--dev-reload');
const dev = reload || process.argv.includes('--dev');
const outIndex = process.argv.indexOf('--out');
const out = outIndex < 0 ? 'build' : process.argv[outIndex + 1];
const route = new URL('./src/routes/counter/+server.js', import.meta.url);
const routeSave = new URL('./src/routes/counter/+server.js.next', import.meta.url);
const shared = new URL('./src/shared.js', import.meta.url);
const sharedSave = new URL('./src/shared.js.next', import.meta.url);
let originalRoute;
let originalShared;
const port = await freePort();
const origin = 'http://127.0.0.1:' + port;
let output = '';
let server;
let child;
let socket;
try {
	if (dev) {
		const { createServer } = await import('vite');
		server = await createServer({ server: { host: '127.0.0.1', port, strictPort: true } });
		await server.listen();
	} else {
		child = spawn(process.execPath, [out + '/index.js'], {
			env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: origin },
			stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
		});
		child.stdout.on('data', data => { output += data; });
		child.stderr.on('data', data => { output += data; });
	}
	let response;
	const deadline = Date.now() + 20000;
	while (Date.now() < deadline) {
		if (child?.exitCode != null) throw new Error(output);
		try { response = await fetchHTTP(origin, { signal: AbortSignal.timeout(1000) }); } catch {}
		if (response?.ok) break;
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	assert.ok(response?.ok, 'HTTP server did not become ready: ' + output);
	assert.match(await response.text(), /SvelteKit 3 fixture/);
	socket = new WebSocket('ws://127.0.0.1:' + port + '/ws', { headers: { Origin: origin } });
	await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
	const lifecycleBefore = frame(socket, value => value.type === 'fixture-lifecycle');
	socket.send(JSON.stringify({ type: 'fixture-lifecycle' }));
	const before = await lifecycleBefore;
	assert.equal(before.initialized, true, 'The initial handler captured its platform in init');
	assert.deepEqual(before.active, [before.instance]);
	assert.deepEqual(before.events, [{ type: 'init', instance: before.instance }]);
	const subscribed = frame(socket, value => value.type === 'subscribed' && value.topic === 'kit3');
	socket.send(JSON.stringify({ type: 'subscribe', topic: 'kit3', ref: 'kit3-subscription' }));
	await subscribed;
	const delivered = frame(socket, value => value.topic === 'kit3' && value.event === 'roundtrip');
	socket.send(JSON.stringify({ type: 'fixture-publish', payload: { value: 42 } }));
	assert.deepEqual((await delivered).data, { value: 42 });
	assert.deepEqual(await (await fetchHTTP(origin + '/counter')).json(), { messages: 1 }, 'HTTP and WebSocket share one server module instance');
	if (reload) {
		// Editing only the route leaves its shared state and the healthy handler
		// in place on the locked runner. Wait until HTTP serves the new endpoint.
		originalRoute = await readFile(route, 'utf8');
		await writeFile(routeSave, originalRoute + "\nexport function OPTIONS() { return new Response(null, { headers: { 'x-fixture-edit': 'route' } }); }\n");
		await rename(routeSave, route);
		const editDeadline = Date.now() + 10000;
		for (;;) {
			const answer = await fetchHTTP(origin + '/counter', { method: 'OPTIONS' });
			if (answer.headers.get('x-fixture-edit') === 'route') break;
			assert.ok(Date.now() < editDeadline, 'HTTP did not serve the edited route');
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		const retained = frame(socket, value => value.type === 'fixture-lifecycle');
		socket.send(JSON.stringify({ type: 'fixture-lifecycle' }));
		assert.deepEqual(await retained, before, 'The same handler still serves the active connection');
		const onRetained = frame(socket, value => value.topic === 'kit3' && value.event === 'roundtrip');
		socket.send(JSON.stringify({ type: 'fixture-publish', initialized: true, payload: { value: 44 } }));
		assert.deepEqual((await onRetained).data, { value: 44 });
		assert.deepEqual(await (await fetchHTTP(origin + '/counter')).json(), { messages: 2 },
			'The edited route still observes the active handler');

		// Replacing a dependency of both owner modules creates a new handler
		// instance. The old one must shut down before the new one can serve.
		originalShared = await readFile(shared, 'utf8');
		const closed = once(socket, 'close', { signal: AbortSignal.timeout(10000) });
		await writeFile(sharedSave, originalShared + '\nstate.messages = 10;\n');
		await rename(sharedSave, shared);
		assert.equal((await closed)[0], 1012, 'A shared dependency edit restarts the WebSocket handler');
		socket = new WebSocket('ws://127.0.0.1:' + port + '/ws', { headers: { Origin: origin } });
		await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
		const lifecycleAfter = frame(socket, value => value.type === 'fixture-lifecycle');
		socket.send(JSON.stringify({ type: 'fixture-lifecycle' }));
		const after = await lifecycleAfter;
		assert.notEqual(after.instance, before.instance, 'The shared edit created a fresh handler module');
		assert.equal(after.initialized, true, 'The reloaded handler captured its platform before accepting messages');
		assert.deepEqual(after.active, [after.instance], 'The old handler finished shutdown before the replacement became ready');
		assert.deepEqual(after.events, [
			{ type: 'init', instance: before.instance },
			{ type: 'shutdown', instance: before.instance },
			{ type: 'init', instance: after.instance }
		]);
		const resubscribed = frame(socket, value => value.type === 'subscribed' && value.topic === 'kit3');
		socket.send(JSON.stringify({ type: 'subscribe', topic: 'kit3', ref: 'kit3-after-reload' }));
		await resubscribed;
		const redelivered = frame(socket, value => value.topic === 'kit3' && value.event === 'roundtrip');
		socket.send(JSON.stringify({ type: 'fixture-publish', initialized: true, payload: { value: 43 } }));
		assert.deepEqual((await redelivered).data, { value: 43 }, 'The replacement uses its initialized platform');
		assert.deepEqual(await (await fetchHTTP(origin + '/counter')).json(), { messages: 11 },
			'HTTP and the reloaded WebSocket handler share one fresh server module instance');
	}
	console.log('Kit 3 ' + (reload ? 'dev reload' : dev ? 'dev' : 'production') + ' smoke passed: HTTP and WebSocket roundtrip');
} finally {
	socket?.terminate();
	try {
		await server?.close();
	} finally {
		if (originalRoute !== undefined) await writeFile(route, originalRoute);
		if (originalShared !== undefined) await writeFile(shared, originalShared);
		await unlink(sharedSave).catch(error => { if (error.code !== 'ENOENT') throw error; });
		await unlink(routeSave).catch(error => { if (error.code !== 'ENOENT') throw error; });
	}
	if (child && child.exitCode === null) {
		const exited = once(child, 'exit');
		child.kill('SIGTERM');
		const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
		try { await exited; } finally { clearTimeout(timer); }
	}
}
