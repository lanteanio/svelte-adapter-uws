// A hot update that the replaced server started before a restart, and that
// another plugin holds until after it, finishes through the new server's
// environment update coordinator on Vite 6. It must not count against the new
// server's own updates: a handler dependency edited on the new server has to
// reload the handler once Vite has invalidated it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const fixtureIndex = process.argv.indexOf('--fixture');
const fixture = fixtureIndex < 0 ? fileURLToPath(new URL('.', import.meta.url)) : resolve(process.argv[fixtureIndex + 1]);
process.chdir(fixture);
const { createServer, loadConfigFromFile, version } = await import(pathToFileURL(resolve(fixture, 'node_modules/vite/dist/node/index.js')));
if (!/^[67]\./.test(version)) {
	console.log('Coordinator smoke: Vite 6 and 7 only, skipped on Vite ' + version);
	process.exit(0);
}
const { WebSocket } = await import(pathToFileURL(resolve(fixture, 'node_modules/ws/wrapper.mjs')));
const hooks = resolve(fixture, 'src/hooks.ws.js');
const dependency = resolve(fixture, 'src/coordinator-value.js');
const trigger = resolve(fixture, 'src/coordinator-trigger.js');
const routeDir = resolve(fixture, 'src/routes/coordinator-proof');
const route = resolve(routeDir, '+server.js');
const originalHooks = readFileSync(hooks);
const created = [dependency, trigger, route, dependency + '.next', trigger + '.next'];
for (const file of [...created, routeDir]) assert.equal(existsSync(file), false, file + ' must not exist');

const valueSource = value => `export const value = ${JSON.stringify(value)};\nexport const id = crypto.randomUUID();\n`;
const save = (file, source) => { writeFileSync(file + '.next', source); renameSync(file + '.next', file); };
async function until(check, label, timeout = 10000) {
	const deadline = Date.now() + timeout;
	let last;
	while (Date.now() < deadline) {
		try { const result = await check(); if (result) return result; } catch (error) { last = error; }
		await delay(25);
	}
	throw new Error(label + ' timed out' + (last ? ': ' + last.message : ''));
}

// Holds the SSR environment's hot update for one file: the client hooks,
// this adapter's among them, have run, and Vite has not yet read the update
// coordinator it will finish through.
const gates = new Map();
const entered = new Set();
const holder = {
	name: 'hold-hot-update', enforce: 'post',
	hotUpdate: {
		order: 'post',
		handler({ file }) {
			if (this.environment.name !== 'ssr') return;
			const gate = gates.get(resolve(file));
			if (!gate) return;
			entered.add(resolve(file));
			return gate.promise.then(() => undefined);
		}
	}
};
function hold(file) {
	let release;
	const promise = new Promise(done => { release = done; });
	const gate = { promise, release: () => { gates.delete(file); release(); } };
	gates.set(file, gate);
	return gate.release;
}

let server;
let origin;
const sockets = new Set();
async function state() {
	const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: { Origin: origin } });
	sockets.add(ws);
	ws.on('error', () => {});
	const message = await new Promise((resolveMessage, reject) => {
		const timer = setTimeout(() => reject(new Error('WebSocket reply timed out')), 4000);
		ws.once('unexpected-response', (_request, response) => { clearTimeout(timer); response.resume(); reject(new Error('Upgrade answered ' + response.statusCode)); });
		ws.on('message', data => {
			const body = JSON.parse(data.toString());
			if (body.type === 'welcome') return;
			clearTimeout(timer);
			resolveMessage(body);
		});
	});
	ws.terminate();
	const response = await fetch(origin + '/coordinator-proof', { signal: AbortSignal.timeout(4000) });
	assert.equal(response.status, 200);
	const http = await response.json();
	return { ws: message.value, http: http.value, same: message.id === http.id };
}

const output = fixtureIndex < 0 ? mkdtempSync(resolve(fixture, 'build-coordinator-')) : null;
function checkWatchedFiles() {
	if (!output) return;
	const watched = new Set(Object.keys(server.watcher.getWatched()).map(file => resolve(file)));
	assert.ok(watched.has(resolve(fixture, 'src')), 'The coordinator must watch source edits');
	assert.ok(!watched.has(output), 'Inline startup must ignore generated adapter output');
}

try {
	mkdirSync(routeDir);
	writeFileSync(dependency, valueSource('first'));
	writeFileSync(trigger, 'export const trigger = 0;\n');
	writeFileSync(route, "import { value, id } from '../../coordinator-value.js';\nexport function GET() { return Response.json({ value, id }); }\n");
	writeFileSync(hooks, "import { value, id } from './coordinator-value.js';\nimport './coordinator-trigger.js';\nexport function open(ws) { ws.send(JSON.stringify({ value, id })); }\n");
	const reservation = createNetServer();
	await new Promise((done, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', done); });
	const port = reservation.address().port;
	await new Promise((done, reject) => reservation.close(error => error ? reject(error) : done()));
	// One plugin instance across the restart, as an inline configuration has.
	const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, resolve(fixture, 'vite.config.js'), fixture);
	server = await createServer({
		...loaded.config, configFile: false, root: fixture,
		plugins: [...loaded.config.plugins, holder],
		server: { ...loaded.config.server, host: '127.0.0.1', port, strictPort: true }
	});
	await server.listen();
	origin = 'http://127.0.0.1:' + port;
	await until(async () => { const current = await state(); return current.ws === 'first' && current.http === 'first' && current.same; }, 'Initial shared state');
	checkWatchedFiles();
	await delay(200);

	// An update the replaced server starts, held past the restart.
	const releaseStale = hold(trigger);
	save(trigger, 'export const trigger = 1;\n');
	await until(() => entered.has(trigger), 'Held replaced-server update');
	await server.restart();
	origin = 'http://127.0.0.1:' + server.httpServer.address().port;
	await until(async () => (await state()).ws === 'first', 'Restarted handler');
	checkWatchedFiles();
	await delay(200);

	// A handler dependency edit on the new server, held before its coordinator.
	const releaseCurrent = hold(dependency);
	save(dependency, valueSource('second'));
	await until(() => entered.has(dependency), 'Held current-server update');
	releaseStale();
	await delay(300);
	releaseCurrent();
	const settled = await until(async () => { const current = await state(); return current.http === 'second' && current.ws === 'second' && current.same && current; }, 'Handler reload after the current update', 8000).catch(async error => {
		throw new Error(error.message + '; last state ' + JSON.stringify(await state().catch(() => null)));
	});
	assert.deepEqual(settled, { ws: 'second', http: 'second', same: true });
	console.log('Coordinator smoke passed on Vite ' + version + ': a replaced server update does not settle the current one');
} finally {
	for (const ws of sockets) ws.terminate();
	for (const gate of [...gates.values()]) gate.release();
	try { await server?.close(); } finally {
		writeFileSync(hooks, originalHooks);
		for (const file of created) if (existsSync(file)) unlinkSync(file);
		if (existsSync(routeDir)) rmdirSync(routeDir);
		if (output) rmdirSync(output);
	}
}
