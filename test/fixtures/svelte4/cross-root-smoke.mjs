// Two Vite 5 dev servers for two application roots in one process. Vite 5
// shares unfinished SSR imports process-wide by URL, and a module under a root
// has a root-relative URL, so while one root's /shared.js is still importing,
// the other root's /shared.js would resolve to that same pending module. Each
// root's WebSocket handler must still end up with its own module. A root whose
// graph shares no URL with the pending import must not wait for it at all, also
// when that import never settles and its server has closed, and a module the
// first root already finished evaluating is not shared any more. A root that
// takes over a module the other root was still evaluating, after its own
// check, loads its own module once that settles.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const scenarioIndex = process.argv.indexOf('--cross-root-scenario');
const scenarios = ['direct-success', 'direct-rejection', 'transitive-success', 'transitive-rejection', 'unrelated-concurrent', 'unrelated-after-hung-close', 'settled-shared-after-hung-close', 'settled-shared-edited-after-hung-close', 'settled-shared-reloaded-after-hung-close', 'joined-after-check', 'waited-pending', 'invalidated-pending', 'fixed-invalidated-pending'];
const fixture = fileURLToPath(new URL('.', import.meta.url));
if (scenarioIndex < 0) {
	const { spawnSync } = await import('node:child_process');
	for (const name of scenarios) {
		const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--cross-root-scenario', name], { stdio: 'inherit', timeout: 60000 });
		assert.equal(result.status, 0, name + ' failed: ' + (result.error?.message ?? ''));
	}
} else {
	await run(process.argv[scenarioIndex + 1]);
}

async function run(scenario) {
	assert.ok(scenarios.includes(scenario), 'Unknown cross-root scenario');
	process.chdir(fixture);
	const { createServer, version } = await import('vite');
	const { WebSocket } = await import('ws');
	assert.match(version, /^5\./);
	const { default: uws } = await import('svelte-adapter-uws/vite');
	const transitive = scenario.startsWith('transitive');
	// The second root shares only a module the first root finished evaluating.
	const settledShare = scenario.startsWith('settled-shared');
	const unrelated = scenario.startsWith('unrelated') || settledShare;
	const racing = scenario === 'joined-after-check';
	const waiting = scenario === 'waited-pending' || scenario.endsWith('invalidated-pending');
	const rejecting = scenario.endsWith('rejection');
	const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'uws-cross-root-')));
	const probe = globalThis.__uwsCrossRoot = { started: false };
	const servers = [];
	const sockets = new Set();

	// The same relative layout in both roots; only the first root's shared
	// module waits on the probe. The handler imports it directly, or through a
	// bridge module.
	function app(name, pending) {
		const root = path.join(base, name);
		const util = settledShare ? "import './util.js';\n" : '';
		if (unrelated && !pending) {
			// Other file names: no URL this root imports is one the first root
			// imports, except a util.js the first root finished evaluating.
			return { root, handler: './ws-entry.js', files: {
				'package.json': '{"type":"module"}\n',
				'util.js': 'export const util = 2;\n',
				'own-value.js': `export const owner = ${JSON.stringify(name)};\n`,
				'ws-entry.js': util + "import { owner } from './own-value.js';\nexport function open(ws) { ws.send(JSON.stringify({ owner })); }\n"
			} };
		}
		const wait = pending
			? `await new Promise((resolve, reject) => { const probe = globalThis.__uwsCrossRoot; probe.started = true; probe.release = ${rejecting ? "() => reject(new Error('Earlier import failed'))" : 'resolve'}; });\n`
			: '';
		const files = {
			'package.json': '{"type":"module"}\n',
			'shared.js': wait + `export const owner = ${JSON.stringify(name)};\n`,
			'bridge.js': "export { owner } from './shared.js';\n",
			'util.js': 'export const util = 1;\n',
			'handler.js': util + `import { owner } from './${transitive ? 'bridge' : 'shared'}.js';\n` + "export function open(ws) { ws.send(JSON.stringify({ owner })); }\nexport function authenticate() { return Response.json({ owner }); }\n"
		};
		return { root, handler: './handler.js', files };
	}
	async function start({ root, files, handler }) {
		const { mkdirSync } = await import('node:fs');
		mkdirSync(root, { recursive: true });
		for (const [file, source] of Object.entries(files)) writeFileSync(path.join(root, file), source);
		const server = await createServer({
			root, configFile: false, logLevel: 'silent', cacheDir: path.join(root, '.cache'),
			optimizeDeps: { noDiscovery: true },
			server: { host: '127.0.0.1', port: 0 },
			plugins: [scenario === 'fixed-invalidated-pending' && {
				name: 'fixed-graph', enforce: 'pre',
				configureServer(server) { Object.preventExtensions(server.moduleGraph); }
			}, uws({ handler, allowedOrigins: '*' })]
		});
		await server.listen();
		servers.push(server);
		return 'http://127.0.0.1:' + server.httpServer.address().port;
	}
	function connect(origin) {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws');
			sockets.add(ws);
			const timer = setTimeout(() => { ws.terminate(); reject(new Error('WebSocket timed out')); }, 3000);
			ws.once('unexpected-response', (_request, response) => { clearTimeout(timer); response.resume(); resolve({ status: response.statusCode }); });
			ws.on('error', error => { clearTimeout(timer); reject(error); });
			ws.on('message', data => {
				const body = JSON.parse(data.toString());
				if (body.type === 'welcome') return;
				clearTimeout(timer);
				ws.terminate();
				resolve({ status: 101, body });
			});
		});
	}
	async function owner(origin, label) {
		const end = Date.now() + 15000;
		let last;
		while (Date.now() < end) {
			try { last = await connect(origin); if (last.status === 101) return last.body.owner; } catch (error) { last = error; }
			await delay(50);
		}
		throw new Error(label + ' never admitted a WebSocket: ' + JSON.stringify(last?.status ?? last?.message));
	}
	const pendingErrors = [];
	const consoleError = console.error;
	console.error = (...args) => {
		if (String(args[0]).includes('import is still pending')) pendingErrors.push(args[0]);
		consoleError(...args);
	};
	try {
		if (unrelated) {
			const first = await start(app('first', true));
			const end = Date.now() + 10000;
			while (!probe.started && Date.now() < end) await delay(20);
			assert.ok(probe.started, 'The first root must be importing its shared module');
			// The settled module is invalidated afterwards, by an edit or a full
			// reload; it stays settled for Vite, which no longer shares it.
			const graph = servers[0].moduleGraph;
			if (scenario.startsWith('settled-shared-edited')) {
				for (const node of graph.getModulesByFile(path.join(base, 'first', 'util.js').split(path.sep).join('/')) ?? []) graph.invalidateModule(node);
			} else if (scenario.startsWith('settled-shared-reloaded')) graph.invalidateAll();
			// The first root's import never settles. Close its server, or keep it.
			if (scenario.endsWith('after-hung-close')) await servers.shift().close();
			else void first;
			const started = Date.now();
			const second = await start(app('second', false));
			assert.equal(await owner(second, 'Unrelated root'), 'second');
			assert.ok(Date.now() - started < 3000, 'An unrelated root must not wait for the import of another root');
			assert.deepEqual(pendingErrors, [], 'An unrelated root must not report a pending import');
			console.log('PASS Vite ' + version + ' cross-root ' + scenario);
			return;
		}
		if (waiting) {
			// The second root, whose handler has another name, imports a module the
			// first root is still evaluating. It waits for it, answering 503 with
			// the pending message meanwhile, instead of taking that module over,
			// and evaluates its own handler once, after the first root settles.
			// Invalidated, the first root's node keeps neither namespace nor error
			// while Vite still holds its evaluation pending.
			const gates = globalThis.__uwsCrossRootGates = { open: new Set(), evals: [] };
			const until = async (check, label) => {
				const deadline = Date.now() + 10000;
				while (!check()) { if (Date.now() > deadline) throw new Error(label + ' was never reached'); await delay(10); }
			};
			const slowRoot = { root: path.join(base, 'slow'), handler: './handler.js', files: {
				'package.json': '{"type":"module"}\n',
				'shared.js': "if (!globalThis.__uwsCrossRootGates.open.has('slowShared')) await new Promise(resolve => { globalThis.__uwsCrossRootGates.slowShared = resolve; });\nexport const owner = 'slow';\n",
				'handler.js': "import { owner } from './shared.js';\nexport function open(ws) { ws.send(JSON.stringify({ owner })); }\n"
			} };
			const fastRoot = { root: path.join(base, 'fast'), handler: './ws.js', files: {
				'package.json': '{"type":"module"}\n',
				'shared.js': "export const owner = 'fast';\n",
				'ws.js': "globalThis.__uwsCrossRootGates.evals.push('fast');\nimport { owner } from './shared.js';\nexport function open(ws) { ws.send(JSON.stringify({ owner })); }\n"
			} };
			await start(slowRoot);
			await until(() => typeof gates.slowShared === 'function', 'The first root\'s shared module');
			if (scenario.endsWith('invalidated-pending')) {
				const graph = servers[0].moduleGraph;
				for (const node of graph.getModulesByFile(path.join(slowRoot.root, 'shared.js').split(path.sep).join('/')) ?? []) graph.invalidateModule(node);
			}
			const fast = await start(fastRoot);
			const started = Date.now();
			let refused;
			while (Date.now() - started < 3000) {
				refused = await connect(fast).catch(error => ({ status: error.message }));
				if (refused.status === 503) break;
				await delay(50);
			}
			assert.equal(refused.status, 503, 'While the first root evaluates the shared module the second must refuse with 503');
			assert.ok(pendingErrors.length > 0, 'The refusal must explain the pending import');
			assert.deepEqual(gates.evals, [], 'The second root must not evaluate its handler before the first settles');
			gates.open.add('slowShared');
			gates.slowShared();
			assert.equal(await owner(fast, 'Second root'), 'fast');
			assert.deepEqual(gates.evals, ['fast'], 'The second root evaluates its handler module once');
			delete globalThis.__uwsCrossRootGates;
			console.log('PASS Vite ' + version + ' cross-root ' + scenario);
			return;
		}
		if (racing) {
			// The second root checks for pending imports before the first one has
			// started evaluating the shared module, then reaches that module while
			// it is still evaluating, so Vite 5 hands it over. Gates order both.
			// A released gate stays open, so a later import of the same module passes.
			const gates = globalThis.__uwsCrossRootGates = { open: new Set() };
			const release = name => { gates.open.add(name); gates[name](); };
			const gate = name => `if (!globalThis.__uwsCrossRootGates.open.has(${JSON.stringify(name)})) await new Promise(resolve => { globalThis.__uwsCrossRootGates[${JSON.stringify(name)}] = resolve; });\n`;
			const reached = name => until(() => typeof gates[name] === 'function', name);
			async function until(check, label) {
				const deadline = Date.now() + 10000;
				while (!check()) { if (Date.now() > deadline) throw new Error(label + ' was never reached'); await delay(10); }
			}
			const slowRoot = { root: path.join(base, 'slow'), handler: './handler.js', files: {
				'package.json': '{"type":"module"}\n',
				'gate.js': gate('slowGate'),
				'shared.js': gate('slowShared') + "export const owner = 'slow';\n",
				'handler.js': "import './gate.js';\nimport { owner } from './shared.js';\nexport function open(ws) { ws.send(JSON.stringify({ owner })); }\n"
			} };
			const fastRoot = { root: path.join(base, 'fast'), handler: './ws.js', files: {
				'package.json': '{"type":"module"}\n',
				'before.js': gate('fastGate'),
				'shared.js': "export const owner = 'fast';\n",
				'ws.js': "import './before.js';\nimport { owner } from './shared.js';\nexport function open(ws) { ws.send(JSON.stringify({ owner })); }\n"
			} };
			await start(slowRoot);
			await reached('slowGate');
			const fast = await start(fastRoot);
			await reached('fastGate');
			release('slowGate');
			await reached('slowShared');
			release('fastGate');
			await delay(200);
			release('slowShared');
			assert.equal(await owner(fast, 'Second root'), 'fast', 'A root must not keep a module it took over from another root mid-evaluation');
			delete globalThis.__uwsCrossRootGates;
			console.log('PASS Vite ' + version + ' cross-root ' + scenario);
			return;
		}
		const first = await start(app('first', true));
		const end = Date.now() + 10000;
		while (!probe.started && Date.now() < end) await delay(20);
		assert.ok(probe.started, 'The first root must be importing its shared module');
		const second = await start(app('second', false));
		await delay(300);
		probe.release();
		assert.equal(await owner(second, 'Second root'), 'second', 'The second root must load its own module, not the first root\'s pending one');
		if (!rejecting) assert.equal(await owner(first, 'First root'), 'first');
		console.log('PASS Vite ' + version + ' cross-root ' + scenario);
	} finally {
		console.error = consoleError;
		for (const ws of sockets) ws.terminate();
		if (!unrelated) probe.release?.();
		for (const server of servers) await server.close().catch(() => {});
		delete globalThis.__uwsCrossRoot;
		rmSync(base, { recursive: true, force: true });
	}
}
