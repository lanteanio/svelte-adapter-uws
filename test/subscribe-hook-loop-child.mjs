// One server for subscribe-hook-loop.test.js: node subscribe-hook-loop-child.mjs
// <production | testing | vite> <subscribe | subscribeBatch>. Its hook asks the
// platform about the topic it is deciding. Prints what each page was told and how
// often the hook ran.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const [, , surface, mode] = process.argv;
const root = fileURLToPath(new URL('..', import.meta.url));
let runs = 0;

const deep = (depth, ask) => depth > 0 ? deep(depth - 1, ask) : ask();
async function decide(ws, topic, platform) {
	runs++;
	const [shape, call, depth] = topic.split(':');
	const ask = (about) => deep(Number(depth), () => platform[call](ws, about));
	if (shape === 'waits') return await ask(topic) ?? true;
	if (shape === 'twice') return await ask(topic) ?? await ask(topic) ?? true;
	if (shape === 'loose') ask(topic);
	// A new topic each time: two that grow until the name is too long, and one that counts.
	if (shape.startsWith('grows')) {
		await platform.checkSubscribe(ws, topic + '/m');
		await platform.checkSubscribe(ws, topic + '/n');
	}
	if (shape === 'counts') return await platform.checkSubscribe(ws, 'counts:' + (Number(call) + 1)) ?? true;
	if (shape === 'counts-loose') platform.checkSubscribe(ws, 'counts-loose:' + (Number(call) + 1));
	if (shape.startsWith('parent')) return await platform.checkSubscribe(ws, topic.split('/')[0]) ?? true;
	// Ten thousand different topics at once, each answered later.
	if (shape === 'many') {
		const answers = await Promise.all(Array.from({ length: 10000 }, (_, i) => platform.checkSubscribe(ws, 'later' + i)));
		return answers.every((answer) => answer === null);
	}
	if (shape.startsWith('later')) await new Promise(setImmediate);
	return true;
}
const hooks = {
	subscribe: { subscribe: (ws, topic, { platform }) => decide(ws, topic, platform) },
	subscribeBatch: { subscribeBatch: async (ws, topics, { platform }) => Object.fromEntries(await Promise.all(topics.map(async (topic) => [topic, await decide(ws, topic, platform)]))) }
}[mode];
globalThis.__hooks = hooks;

const dir = mkdtempSync(path.join(root, 'test', '.hook-loop-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const hookFile = path.join(dir, 'hooks.ws.js');
writeFileSync(hookFile, `export const ${mode} = globalThis.__hooks.${mode};\n`);

let url;
if (surface === 'testing') {
	const { createTestServer } = await import('../testing.js');
	url = (await createTestServer({ handler: hooks })).wsUrl;
} else if (surface === 'vite') {
	const { createServer } = await import('vite');
	const { default: uws } = await import('../vite.js');
	const server = await createServer({ root: dir, configFile: false, logLevel: 'error', appType: 'custom', server: { port: 0, host: '127.0.0.1' }, plugins: [uws({ handler: hookFile })] });
	await server.listen();
	url = `ws://127.0.0.1:${server.httpServer.address().port}/ws`;
} else {
	// The files the adapter copies, filled in as it does, around an empty application.
	const values = {
		ENV: './env.js', HANDLER: './handler.js', EXTRA_ENTRIES: '', MANIFEST: './manifest.js', SHIMS: './shims.js', WS_HANDLER: './hooks.ws.js',
		ENV_PREFIX: '""', PRECOMPRESS: 'false', STATIC_HEADERS: '{}', WS_ENABLED: 'true', WS_PATH: '"/ws"', WS_AUTH_PATH: '"/__ws/auth"', HEALTH_CHECK_PATH: '"/healthz"',
		WS_OPTIONS: '{ maxPayloadLength: 1048576, idleTimeout: 120, maxBackpressure: 1048576, sendPingsAutomatically: true, compression: false, allowedOrigins: "*", upgradeTimeout: 10, upgradeRateLimit: 10, upgradeRateLimitWindow: 10 }'
	};
	for (const file of readdirSync(path.join(root, 'files'))) {
		const source = readFileSync(path.join(root, 'files', file), 'utf8');
		writeFileSync(path.join(dir, file), source.replace(new RegExp(`\\b(${Object.keys(values).join('|')})\\b`, 'g'), (_, name) => values[name]));
	}
	mkdirSync(path.join(dir, 'client'));
	writeFileSync(path.join(dir, 'manifest.js'), 'export const server = { async init() {}, async respond() { return new Response("ok"); } }; export const base = ""; export const appPath = "_app"; export const prerendered = new Set();');
	const listening = new Promise((resolve) => {
		const log = console.log;
		console.log = (line, ...rest) => { const port = /Listening on \S+:(\d+)/.exec(line); if (port) resolve(port[1]); log(line, ...rest); };
	});
	process.env.HOST = '127.0.0.1';
	process.env.PORT = '27' + String(process.pid % 1000).padStart(3, '0');
	await import(pathToFileURL(path.join(dir, 'index.js')).href);
	url = `ws://127.0.0.1:${await listening}/ws`;
}

const ws = new WebSocket(url, { headers: { origin: url.replace('ws', 'http').replace('/ws', '') } });
await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
const rows = {};
let ref = 0;
for (const topic of [
	...['subscribe', 'checkSubscribe'].flatMap((call) => ['waits', 'twice', 'loose'].flatMap((shape) => [0, 3, 10, 30].map((depth) => `${shape}:${call}:${depth}`))),
	'parent', 'parent/child', 'grows', 'counts:0', 'counts-loose:0', 'many', 'plain'
]) {
	runs = 0;
	const mine = ++ref;
	const answered = new Promise((resolve) => ws.on('message', function read(raw) {
		const frame = JSON.parse(raw.toString());
		if (frame.ref !== mine) return;
		ws.off('message', read);
		resolve(frame.reason ?? frame.type);
	}));
	ws.send(JSON.stringify({ type: 'subscribe', topic, ref: mine }));
	const started = performance.now();
	rows[topic] = [await answered, runs];
	if (process.env.TIMES) console.log(topic, runs, Math.round(performance.now() - started) + ' ms', Math.round(process.memoryUsage().rss / 1048576) + ' MB');
}
console.log('ROWS ' + JSON.stringify(rows));
process.exit(0);
