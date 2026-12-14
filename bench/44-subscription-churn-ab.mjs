// Compare one subscribe plus one unsubscribe across source checkouts.
//
// Each arm is a checkout (a folder holding src/ and package.json). The real
// handler module of that checkout is loaded with the build's generated modules
// stubbed, opened on a real native socket, and driven by calling its message
// handler with client frames ("wire") or platform.subscribe / unsubscribe
// ("platform"). Pass an identical copy of the first checkout as the second arm:
// its difference is what this machine cannot resolve.
//
// Workloads: "alone" leaves and rejoins one topic nobody else holds, "crowded"
// does the same on a topic other sockets hold, "roaming" joins the next of 64
// topics before leaving the previous one, as a route change does.
//
// Every arm runs in processes of its own, in rotating order, because two copies
// of the runtime in one process share their accounting hooks.
//
// Usage:
//   node bench/44-subscription-churn-ab.mjs <checkout> <copy> [more checkouts]
// Environment: RUNS (6 processes per arm), ROUNDS (12), PAIRS (2048),
// MEMBERS (64), LANES (comma list). Node flags are passed on to the processes.
// uWebSockets.js and parse5 have to resolve from every checkout.

import { spawnSync } from 'node:child_process';
import { createRequire, registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const arms = process.argv.slice(2);
const median = (values) => {
	const sorted = values.slice().sort((a, b) => a - b);
	return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
};

if (!process.env.CHURN_ARM) {
	if (arms.length < 2) {
		console.error('usage: node bench/44-subscription-churn-ab.mjs <checkout> <identical copy> [more checkouts]');
		process.exit(1);
	}
	const runs = Number(process.env.RUNS || 6);
	const results = arms.map(() => []);
	for (let run = 0; run < runs; run++) {
		for (let k = 0; k < arms.length; k++) {
			const i = (run + (run & 1 ? arms.length - 1 - k : k)) % arms.length;
			const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), arms[i]], {
				env: { ...process.env, CHURN_ARM: '1' }, encoding: 'utf8', maxBuffer: 1 << 26
			});
			const line = child.stdout.split('\n').find((l) => l.startsWith('RESULT '));
			if (!line) throw new Error(arms[i] + ' failed\n' + child.stdout + child.stderr);
			results[i].push(JSON.parse(line.slice(7)));
		}
	}
	for (const lane of Object.keys(results[0][0])) {
		console.log(lane);
		for (const key of Object.keys(results[0][0][lane])) {
			const values = results.map((r) => r.map((one) => one[lane][key]));
			const base = median(values[0]);
			console.log('  ' + key.padEnd(4) + values.map((v, i) => {
				const change = 100 * (median(v) / base - 1);
				return path.basename(arms[i]) + ' ' + median(v).toFixed(0) + (i ? ' (' + (change >= 0 ? '+' : '') + change.toFixed(2) + '%)' : '');
			}).join('  '));
		}
	}
	process.exit(0);
}

const ROUNDS = Number(process.env.ROUNDS || 12);
const WARMUP = 6;
const PAIRS = Number(process.env.PAIRS || 2048);
const MEMBERS = Number(process.env.MEMBERS || 64);

const native = createRequire(path.resolve(arms[0], 'package.json'))('uWebSockets.js');
const captured = [];
globalThis.__benchNative = new Proxy(native, {
	get(target, key) {
		if (key !== 'App') return target[key];
		return (...args) => {
			const app = target.App(...args);
			const ws = app.ws;
			app.ws = function (route, behavior) {
				captured.push(behavior);
				return ws.call(this, route, behavior);
			};
			return app;
		};
	}
});
// Optional hardware counters: PERF_ADDON names a native module whose read()
// answers [instructions, cycles] of this thread.
const counters = process.env.PERF_ADDON ? createRequire(import.meta.url)(path.resolve(process.env.PERF_ADDON)) : null;

Object.assign(globalThis, {
	ENV_PREFIX: '', PRECOMPRESS: false, WS_ENABLED: true, WS_PATH: '/ws',
	WS_OPTIONS: { allowedOrigins: '*', upgradeRateLimit: 0, maxBackpressure: 1 << 26, idleTimeout: 0 },
	WS_AUTH_PATH: '/__ws/auth', HEALTH_CHECK_PATH: '/healthz', READINESS_CHECK_PATH: '/readyz',
	STATIC_HEADERS: [], STATIC_CACHE_CONTROL: null, STATIC_DOTFILES: false, STATIC_LAST_MODIFIED: false,
	BODY_LIMIT_RULES: [], EXTRA_ENTRIES: [], WARMUP_PATHS: [], WORKERS_CONFIG: null
});
process.env.ORIGIN = 'http://127.0.0.1';

const stubs = {
	MANIFEST: 'export const prerendered = new Set(); export const base = ""; export const appPath = "_app"; export const routePatterns = []; export const server = {};',
	HANDLER: 'export const upgrade = () => ({}); export const subscribe = () => null;',
	NATIVE: 'export default globalThis.__benchNative;',
	NONE: 'export default null;',
	EMPTY: 'export const server = { respond() {} };'
};
const stub = (name) => ({ url: 'data:text/javascript,' + encodeURIComponent(stubs[name]) + '//' + name, shortCircuit: true });
registerHooks({
	resolve(name, context, next) {
		if (name === 'MANIFEST') return stub(name);
		if (name === 'ENV') return { url: context.parentURL.replace(/\/src\/runtime\/.*$/, '/src/runtime/env.js'), shortCircuit: true };
		if (name === 'WS_HANDLER') return stub('HANDLER');
		if (name === 'METRICS_REGISTRY' || name === 'WAITING_ROOM_RENDERER' || name === 'PRIMARY_INIT' || name === 'TRACING_PROVIDER') return stub('NONE');
		if (name === 'svelte-adapter-uws/internal/native' || name === 'uWebSockets.js') return stub('NATIVE');
		if (name === 'SHIMS' || name === 'SERVER' || name.endsWith('/_init.js')) return stub('EMPTY');
		return next(name, context);
	}
});

const encoder = new TextEncoder();
const frame = (value) => encoder.encode(JSON.stringify(value)).buffer;

async function load(checkout) {
	const file = (name) => import(pathToFileURL(path.resolve(checkout, 'src/runtime', name + '.js')).href);
	const before = captured.length;
	await file('handler');
	const behavior = captured.slice(before).find((b) => typeof b.message === 'function');
	const { app } = await file('handler/config');
	const { platform } = await file('handler/platform');
	const { wsConnections } = await file('handler/state');
	const { WS_SUBSCRIPTIONS, WS_CONTROL_BUDGET } = await file('utils');
	const token = await new Promise((resolve, reject) =>
		app.listen('127.0.0.1', 0, (t) => t ? resolve(t) : reject(new Error('listen failed'))));
	const url = 'ws://127.0.0.1:' + native.us_socket_local_port(token) + '/ws';
	const clients = [];
	async function open() {
		const known = new Set(wsConnections);
		const client = new WebSocket(url);
		clients.push(client);
		await new Promise((resolve, reject) => { client.onopen = resolve; client.onerror = () => reject(new Error('connect failed')); });
		for (let i = 0; i < 500; i++) {
			for (const ws of wsConnections) if (!known.has(ws)) return ws;
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
		throw new Error('the server never saw the socket');
	}
	for (let i = 0; i < MEMBERS; i++) await platform.subscribe(await open(), 'room:crowded');
	const ws = await open();
	const userData = ws.getUserData();
	const subscriptions = userData[WS_SUBSCRIPTIONS];
	const roaming = Array.from({ length: 64 }, (_, i) => 'room:roam-' + i);
	const frames = new Map(['room:alone', 'room:crowded', ...roaming].map((topic) => [topic, {
		join: frame({ type: 'subscribe', topic, ref: 7 }),
		leave: frame({ type: 'unsubscribe', topic })
	}]));
	const wire = {
		async join(topic) {
			behavior.message(ws, frames.get(topic).join, false);
			for (let i = 0; i < 100 && !subscriptions.has(topic); i++) await null;
			if (!subscriptions.has(topic)) throw new Error('subscribe did not land: ' + topic);
		},
		leave(topic) {
			behavior.message(ws, frames.get(topic).leave, false);
			if (subscriptions.has(topic)) throw new Error('unsubscribe did not land: ' + topic);
		}
	};
	const server = {
		join: (topic) => platform.subscribe(ws, topic),
		leave: (topic) => platform.unsubscribe(ws, topic)
	};
	const still = (lane, topic) => async (pairs) => {
		for (let i = 0; i < pairs; i++) { await lane.join(topic); lane.leave(topic); }
	};
	const moving = (lane) => async (pairs) => {
		await lane.join(roaming[63]);
		for (let i = 0; i < pairs; i++) { await lane.join(roaming[i & 63]); lane.leave(roaming[(i + 63) & 63]); }
		lane.leave(roaming[(pairs + 63) & 63]);
	};
	return {
		close() { for (const client of clients) client.close(); native.us_listen_socket_close(token); },
		// The acks of a block would otherwise add up to a control-frame flood.
		settle() { userData[WS_CONTROL_BUDGET] = undefined; return new Promise((resolve) => setTimeout(resolve, 5)); },
		run: {
			'wire alone': still(wire, 'room:alone'),
			'wire crowded': still(wire, 'room:crowded'),
			'wire roaming': moving(wire),
			'platform alone': still(server, 'room:alone'),
			'platform crowded': still(server, 'room:crowded'),
			'platform roaming': moving(server)
		}
	};
}

const arm = await load(arms[0]);
const lanes = process.env.LANES ? process.env.LANES.split(',') : Object.keys(arm.run);
const result = {};
for (const lane of lanes) {
	const run = arm.run[lane];
	const samples = counters ? { ins: [], cyc: [], ns: [] } : { ns: [] };
	for (let round = -WARMUP; round < ROUNDS; round++) {
		await arm.settle();
		const c0 = counters?.read();
		const start = performance.now();
		await run(PAIRS);
		const elapsed = performance.now() - start;
		const c1 = counters?.read();
		if (round < 0) continue;
		samples.ns.push(elapsed * 1e6 / PAIRS);
		if (counters) {
			samples.ins.push((c1[0] - c0[0]) / PAIRS);
			samples.cyc.push((c1[1] - c0[1]) / PAIRS);
		}
	}
	result[lane] = Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, median(values)]));
}
console.log('RESULT ' + JSON.stringify(result));
arm.close();
process.exit(0);
