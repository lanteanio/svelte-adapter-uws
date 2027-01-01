// Every path of every arm, side by side. See README.md in this folder.

import { execFileSync, fork, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as dial } from 'node:net';
import { cpus, loadavg, release } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { count, cpuTime, residentMemory } from './counters.mjs';
import { Histogram, httpRequest } from './lib.mjs';
import { prepare } from './prepare.mjs';
import { sample } from './profile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
	options: {
		'server-cpus': { type: 'string' },
		'client-cpus': { type: 'string' },
		node: { type: 'string', default: process.execPath },
		bun: { type: 'string', default: 'bun' },
		/** Modules that say what is compared and on which paths, and the app. */
		arms: { type: 'string', default: path.join(here, 'arms.mjs') },
		paths: { type: 'string', default: path.join(here, 'paths.mjs') },
		app: { type: 'string', default: path.join(here, 'app') },
		work: { type: 'string', default: path.join(here, 'work') },
		/** Only some of them, by a part of the name or the group. */
		arm: { type: 'string', multiple: true },
		path: { type: 'string', multiple: true },
		rounds: { type: 'string', default: '3' },
		/** The number of the first round. It decides who is measured first. */
		from: { type: 'string', default: '1' },
		seconds: { type: 'string', default: '0.7' },
		/** How often every server is measured in a round. */
		turns: { type: 'string', default: '3' },
		/** All servers at the same time, measured in turns that go back and forth. */
		together: { type: 'boolean', default: false },
		out: { type: 'string', default: path.join(here, 'work', 'results.jsonl') },
		/** Also say who uses the time. */
		profile: { type: 'boolean', default: false },
		/** Count the bytes of JavaScript objects too. Node servers only. */
		objects: { type: 'boolean', default: false },
		/** What a server costs that has nothing to do, instead of the paths. */
		standing: { type: 'boolean', default: false },
		/** How many messages reach every reader in time, instead of what one costs. */
		limit: { type: 'boolean', default: false },
		port: { type: 'string', default: '27700' }
	}
});
if (process.platform !== 'linux') throw new Error('This needs Linux: taskset, perf, /proc and one monotonic clock for all processes.');
if (!args['server-cpus'] || !args['client-cpus']) throw new Error('Name the CPUs: --server-cpus 2,10 --client-cpus 3-7,11-15');

/** @param {string} text */
const list = (text) => text.split(',').flatMap((part) => {
	const [from, to = from] = part.split('-').map(Number);
	return Array.from({ length: to - from + 1 }, (_, i) => from + i);
});
const clientCpus = list(args['client-cpus']), siblings = new Set(list(args['server-cpus']).flatMap((cpu) => list(readFileSync(`/sys/devices/system/cpu/cpu${cpu}/topology/thread_siblings_list`, 'utf8').trim())));
if (clientCpus.some((cpu) => siblings.has(cpu))) throw new Error('A client CPU is the other half of a server CPU.');

const load = async (/** @type {string} */ file) => await import(pathToFileURL(path.resolve(file)).href);
/** @type {any[]} */
const arms = (await load(args.arms)).arms.filter((/** @type {any} */ arm) => args.arm === undefined || args.arm.includes(arm.name));
const table = await load(args.paths);
/** @type {any[]} */
const paths = (args.standing ? table.standing : args.limit ? table.paths.filter((/** @type {any} */ one) => one.fan && !one.free && one.timed !== false) : table.paths).filter((/** @type {any} */ one, /** @type {number} */ _, /** @type {any[]} */ all) => args.path === undefined
	// A whole name means this path, a part of one every path that has it.
	|| args.path.some((part) => one.group === part || one.name === part || (!all.some(({ name, group }) => name === part || group === part) && one.name.includes(part))));
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (/** @type {object} */ line) => appendFileSync(args.out, JSON.stringify(line) + '\n');

/** Servers that run. None may outlive this process. @type {Set<import('node:child_process').ChildProcess>} */
const alive = new Set();
process.on('exit', () => { for (const child of alive) child.kill('SIGKILL'); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

/** A load process on one CPU. @param {number} cpu */
function client(cpu) {
	const child = fork(path.join(here, 'client.mjs'), [], { execPath: 'taskset', execArgv: ['-c', String(cpu), args.node], env: { ...process.env, BENCH_CLIENT: String(cpu + 1), BENCH_PATHS: pathToFileURL(path.resolve(args.paths)).href } });
	let id = 0;
	/** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
	const open = new Map();
	const ready = new Promise((resolve, reject) => { open.set(0, { resolve, reject }); });
	child.on('message', (/** @type {any} */ { id, result, error }) => {
		const call = open.get(id);
		open.delete(id);
		if (error) call?.reject(new Error(error));
		else call?.resolve(result);
	});
	child.on('exit', (code) => { for (const call of open.values()) call.reject(new Error('a load process ended with ' + code)); });
	return {
		ready,
		call: (/** @type {string} */ type, message = {}) => new Promise((/** @type {(value: any) => void} */ resolve, reject) => {
			open.set(++id, { resolve, reject });
			child.send({ ...message, type, id });
		}),
		stop: () => child.disconnect()
	};
}

const folder = (/** @type {any} */ arm) => path.join(args.work, arm.again ?? arm.name);

/** @param {any} arm @param {any} one @param {number} port @param {Record<string, string>} [more] environment */
async function startServer(arm, one, port, more = {}) {
	const build = path.join(folder(arm), 'build-' + (one.build ?? 'plain')), scheme = one.tls ? 'https' : 'http';
	const command = arm.program !== undefined ? [path.join(args.work, arm.program)]
		: [...(arm.adapter === 'svelte-adapter-bunserve' ? [args.bun] : [args.node, '--expose-gc', ...(args.profile ? ['--perf-basic-prof'] : []), ...(arm.flags ?? [])]), arm.entry ?? 'index.js'];
	const begun = performance.now();
	const child = spawn('taskset', ['-c', args['server-cpus'] ?? '', ...command], {
		cwd: arm.program === undefined ? build : args.work, stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), ORIGIN: `${scheme}://127.0.0.1:${port}`,
			...(one.tls ? { SSL_CERT: path.join(args.work, 'cert.pem'), SSL_KEY: path.join(args.work, 'key.pem'), SSL_WATCH: '0' } : {}), ...one.env, ...more
		}
	});
	alive.add(child);
	let output = '';
	const exited = new Promise((resolve) => child.once('exit', resolve)).then(() => { alive.delete(child); });
	for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-20_000); });
	for (let i = 0; ; i++) {
		const answer = await (arm.program === undefined ? ask(port, one.tls) : reachable(port)).catch(() => null);
		if (answer === 200) break;
		if (i === 400 || child.exitCode !== null) throw new Error(`${arm.name} did not start:\n${output}`);
		await sleep(25);
	}
	return { port, pid: child.pid ?? 0, started: performance.now() - begun, said: () => output, async stop() { child.kill('SIGKILL'); await exited; } };
}

/** @param {number} port @param {boolean} secure @returns {Promise<number | undefined>} */
async function ask(port, secure) {
	const { get } = await import(secure ? 'node:https' : 'node:http');
	return new Promise((resolve, reject) => {
		get({ host: '127.0.0.1', port, path: '/json', agent: false, rejectUnauthorized: false }, (/** @type {any} */ answer) => { answer.resume(); resolve(answer.statusCode); }).on('error', reject);
	});
}

/** @param {number} port @returns {Promise<number>} */
const reachable = (port) => new Promise((resolve, reject) => {
	const socket = dial({ port, host: '127.0.0.1' }, () => { socket.destroy(); resolve(200); });
	socket.on('error', reject);
});

/** What a server answers to one request, byte for byte. @param {any} one @param {number} port @param {string} [extra] @returns {Promise<Buffer>} */
const capture = (one, port, extra) => new Promise((resolve, reject) => {
	/** @type {Buffer[]} */
	const parts = [];
	const socket = dial({ port, host: '127.0.0.1' }, () => socket.write(httpRequest(one, port, 1, '', extra)));
	/** @type {any} */
	let timer;
	socket.on('error', reject);
	socket.on('data', (chunk) => {
		parts.push(/** @type {Buffer} */ (chunk));
		clearTimeout(timer);
		timer = setTimeout(() => { socket.destroy(); resolve(Buffer.concat(parts)); }, 200);
	});
});

const clients = clientCpus.map(client);
await Promise.all(clients.map((part) => part.ready));
const share = (/** @type {number} */ total, /** @type {number} */ parts, /** @type {number} */ index) => Math.floor((total * (index + 1)) / parts) - Math.floor((total * index) / parts);

/** The clients of one server. @param {any} arm @param {any} one @param {any} server @param {number} round */
async function connect(arm, one, server, round) {
	const key = arm.name, total = one.connections ?? 32;
	let extra = '';
	if (one.etag) {
		const tag = /\r\netag: ?([^\r]+)/i.exec((await capture(one, server.port)).toString('latin1'))?.[1];
		extra = `If-None-Match: ${tag}\r\n`;
	}
	const common = { key, port: server.port, path: one.name, extra };
	const readers = one.fan ? clients.slice(1) : clients;
	const counts = readers.map((_, i) => share(total, readers.length, i));
	let first = 0;
	/** The index of the first connection of each process. @type {number[]} */
	const firsts = counts.map((number) => (first += number) - number);
	if (!one.churn) await Promise.all(readers.map((part, i) => part.call('open', { ...common, count: counts[i], first: firsts[i] })));
	else await Promise.all(readers.map((part) => part.call('open', { ...common, count: 0, first: 0 })));
	if (one.fan) await clients[0].call('open', { ...common, count: one.senders ?? 1, first: 0, sender: true });
	// What the others said while they connected is no part of a measurement.
	await sleep(50);
	const asking = one.asking ?? total;
	const sum = (/** @type {any[]} */ parts) => {
		/** @type {Record<string, number>} */
		const failed = {};
		for (const part of parts) for (const [why, number] of Object.entries(part.failed)) failed[why] = (failed[why] ?? 0) + Number(number);
		return {
			times: parts.reduce((all, part) => all.merge(new Histogram(part.times)), new Histogram()),
			wrong: parts.find((part) => part.wrong)?.wrong, bytes: parts.reduce((all, part) => all + part.bytes, 0), units: parts.reduce((all, part) => all + part.units, 0), failed
		};
	};
	return {
		/** @param {number} ops */
		async ask(ops) {
			const busy = one.churn ? readers : readers.filter((_, i) => firsts[i] < asking && counts[i] > 0), width = one.width ?? total;
			const parts = await Promise.all(busy.map((part, i) => part.call('ask', { key, ops: share(ops, busy.length, i), width: share(width, busy.length, i) })));
			return { ...sum(parts), took: Math.max(...parts.map((part) => part.took)) / 1e6 };
		},
		/** @param {number} ops @param {number} [rate] */
		async push(ops, rate = one.rate) {
			const slow = one.slow ?? 0, each = ops * (one.frames ?? one.per ?? 1);
			const frames = (/** @type {number} */ i) => one.spread ? (ops / total) * counts[i] : each * (counts[i] - Math.max(0, Math.min(slow - firsts[i], counts[i])));
			await Promise.all(readers.map((part, i) => part.call('expect', { key, frames: frames(i) })));
			const collect = () => Promise.all(readers.map((part) => part.call('collect', { key, quiet: 2000 })));
			const early = one.free ? null : collect();
			const sent = await clients[0].call('push', { key, ops, rate });
			if (one.free) await sleep(100);
			const parts = await (early ?? collect()), all = sum([...parts, { ...sent, times: [], bytes: 0, units: 0 }]);
			const wanted = readers.reduce((total, _, i) => total + frames(i), 0);
			if (!one.free && all.units !== wanted) all.failed['missing frames'] = wanted - all.units;
			return { ...all, took: sent.took / 1e6 };
		},
		refresh: () => Promise.all((one.fan ? clients.slice(0, 1) : clients).map((part) => part.call('refresh', { key }))),
		close: () => Promise.all(clients.map((part) => part.call('close', { key }))),
		round
	};
}

/**
 * One server after the other, each warm and then measured several times. With
 * `--together` all of them run, and the measurements take turns: for times, which
 * change with the machine, unlike counts.
 * @param {any} one @param {number} round
 */
async function measure(one, round) {
	const turn = arms.filter((arm) => (one.only === undefined || one.only.includes(arm.adapter)) && !one.without?.includes(arm.name) && (arm.can === undefined || arm.can(one)));
	// Nobody is always first. An arm that needs the answer of another one comes after it.
	const order = turn.map((_, i) => turn[(i + round * 3) % turn.length]).toSorted((a, b) => Number(a.program !== undefined) - Number(b.program !== undefined));
	const seconds = Number(args.seconds) * (one.longer ?? 1), turns = Number(args.turns), unit = one.spread ? one.connections : 1;
	const whole = (/** @type {number} */ ops) => Math.ceil(Math.max(3, ops) / unit) * unit;
	const answer = path.join(args.work, `answer-${args.port}.bin`);
	let place = 0;

	/** Starts a server with its clients and keeps it busy until it is warm. @param {any} arm @param {number} port */
	async function boot(arm, port) {
		const replays = arm.program !== undefined && one.http !== undefined && !one.fan;
		if (replays && !existsSync(answer)) return null;
		const server = await startServer(arm, one, port, replays ? { ANSWER: answer } : {});
		try {
			const load = await connect(arm, one, server, round);
			if (one.http !== undefined && !one.fan && !one.tls && turn.some((other) => other.like === arm.name)) {
				const tag = one.etag ? /\r\netag: ?([^\r]+)/i.exec((await capture(one, port)).toString('latin1'))?.[1] : undefined;
				writeFileSync(answer, await capture(one, port, tag === undefined ? '' : `If-None-Match: ${tag}\r\n`));
			}
			if (one.fan) {
				// The compiler counts calls: a slow path needs a faster start to be as warm as the others.
				const warm = async (/** @type {number} */ messages) => {
					const faster = one.rate * (one.rate <= 100 ? 4 : 2), most = performance.now() + 2500;
					for (let sent = 0; sent < messages && performance.now() < most;) {
						const some = whole(faster / 4);
						await load.push(some, faster);
						sent += some * (one.per ?? 1);
					}
				};
				await warm(6000);
				return { arm, server, load, warm, ops: whole(one.rate * seconds * (one.rate <= 100 ? 2 : 1)) };
			}
			let ops = Math.max(one.width ?? 0, 8);
			for (const part of [0.05, 0.25, 0.5, 1, 1, ...Array(Math.round((one.warm ?? 0) / seconds)).fill(1)]) {
				const { took } = await load.ask(ops);
				ops = Math.max(8, clients.length, Math.round((ops / took) * seconds * part));
			}
			return { arm, server, load, ops, warm: (/** @type {number} */ _) => load.ask(ops * (one.again ?? 1)) };
		} catch (error) { await server.stop(); throw error; }
	}

	/** @param {NonNullable<Awaited<ReturnType<typeof boot>>>} running */
	async function once({ arm, server, load, ops }) {
		await load.refresh();
		// A server of several processes answers with any of them.
		const counts = args.objects && arm.program === undefined && !one.tls && one.env === undefined;
		if (counts) await allocated(server.port);
		const stop = await count(server.pid);
		const result = one.fan ? await load.push(ops) : await load.ask(ops);
		const used = await stop(), per = ops * (one.per ?? 1), objects = counts ? await allocated(server.port) : null;
		record({
			type: 'window', path: one.name, group: one.group, arm: arm.name, round, place: place++, ops: per, rate: per / result.took, p50: result.times.at(0.5), p99: result.times.at(0.99), bytes: result.bytes / per,
			user: used.user / per, kernel: used.kernel / per, cycles: used.cycles / per, cpu: used.cpu / per, calls: used.calls / per, busy: used.cpu / 1e3 / used.took,
			by: Object.fromEntries(Object.entries(used.by).map(([call, number]) => [call, +(number / per).toPrecision(4)])), objects: objects === null ? undefined : objects / per, switches: used.switches / per, faults: used.faults / per, memory: residentMemory(server.pid),
			failed: Object.keys(result.failed).length > 0 ? result.failed : undefined
		});
		if (Object.keys(result.failed).length > 0) console.log(`  ${one.name}, ${arm.name}:`, result.failed, result.wrong ?? '', server.said().split('\n').slice(-3).join('\n'));
	}

	/** @param {NonNullable<Awaited<ReturnType<typeof boot>>>} running */
	async function look({ arm, server, load, ops }) {
		await load.refresh();
		const stop = await sample(server.pid, path.join(args.work, `perf-${args.port}.data`));
		for (let i = 0; i < 2; i++) await (one.fan ? load.push(ops) : load.ask(ops));
		record({ type: 'profile', path: one.name, arm: arm.name, ...await stop() });
	}

	/** @param {NonNullable<Awaited<ReturnType<typeof boot>>>} running */
	const end = async ({ load, server }) => { await load.close(); await server.stop(); };

	rmSync(answer, { force: true });
	if (!args.together) {
		for (const arm of order) {
			const running = await boot(arm, Number(args.port));
			if (running === null) continue;
			try {
				for (let i = 0; i < turns; i++) await once(running);
				if (args.profile) await look(running);
			} finally { await end(running); }
		}
		return;
	}
	/** @type {Array<NonNullable<Awaited<ReturnType<typeof boot>>>>} */
	const all = [];
	try {
		for (const [i, arm] of order.entries()) {
			const running = await boot(arm, Number(args.port) + i);
			if (running !== null) all.push(running);
		}
		for (const running of Array.from({ length: turns }, (_, i) => i % 2 === 0 ? all : all.toReversed()).flat()) {
			// While the others were measured this server had nothing to do: its caches are
			// cold, and V8 has made its heap smaller and thrown away some of its code.
			await running.warm(3000);
			await once(running);
		}
		if (args.profile) for (const running of all) await look(running);
	} finally { for (const running of all) await end(running); }
}

/** Nobody may wait longer for one percent of the messages, in microseconds. */
const LIMIT = 100_000;

/**
 * Doubles the rate until a message is late or missing, twice in a row, and
 * narrows it down to 9 percent.
 * @param {any} one @param {number} round
 */
async function climb(one, round) {
	const seconds = Math.max(2, Number(args.seconds)), unit = one.spread ? one.connections : 1;
	const turn = arms.filter((arm) => (one.only === undefined || one.only.includes(arm.adapter)) && !one.without?.includes(arm.name) && (arm.can === undefined || arm.can(one)));
	for (let i = 0; i < turn.length; i++) {
		const arm = turn[(i + round) % turn.length];
		/** @type {any} */
		let server = null, load = null;
		const boot = async () => {
			await load?.close();
			await server?.stop();
			server = await startServer(arm, one, Number(args.port));
			load = await connect(arm, one, server, round);
			for (let messages = 0; messages < 5000;) {
				const ops = Math.ceil(one.rate / unit) * unit;
				await load.push(ops, one.rate * (one.rate <= 100 ? 4 : 1));
				messages += ops * (one.per ?? 1);
			}
		};
		await boot();
		/** @type {any} */
		let best = null, why = '';
		const step = async (/** @type {number} */ rate) => {
			const ops = Math.max(1, Math.ceil((rate * seconds) / unit)) * unit, before = cpuTime(server.pid), result = await load.push(ops, rate), p99 = result.times.at(0.99);
			// A sender that cannot keep the time says nothing about the server.
			const slow = result.took > (ops / rate) * 1.1 + 0.01;
			why = Object.keys(result.failed)[0] ?? (p99 === null || p99 > LIMIT ? 'late' : slow ? 'the sender was too slow' : '');
			if (why !== '') { await boot(); return false; }
			best = { rate: rate * (one.per ?? 1), p50: result.times.at(0.5), p99, cpu: (cpuTime(server.pid) - before) / (ops * (one.per ?? 1)), memory: residentMemory(server.pid) };
			return true;
		};
		const reached = async (/** @type {number} */ rate) => await step(rate) || await step(rate);
		try {
			let low = one.rate, high = low * 2;
			if (await reached(low)) { while (await reached(high)) { low = high; high *= 2; } }
			else { high = low; low /= 2; while (low > 1 && !await reached(low)) { high = low; low /= 2; } }
			for (let narrower = 0; narrower < 3; narrower++) {
				const middle = Math.sqrt(low * high);
				if (await step(middle)) low = middle;
				else high = middle;
			}
			record({ type: 'limit', path: one.name, group: one.group, arm: arm.name, round, ...best, why });
			console.log(`  ${arm.name.padEnd(10)} ${Math.round(best?.rate ?? 0)}/s, p50 ${best?.p50} us, p99 ${best?.p99} us, then ${why}`);
		} finally {
			await load?.close();
			await server?.stop();
		}
	}
}

/** Bytes of JavaScript objects since the last call, null where nobody knows. @param {number} port @returns {Promise<number | null>} */
const allocated = async (port) => (await (await fetch(`http://127.0.0.1:${port}/control?allocated`)).json()).allocated;

/** Server memory, in bytes, after its garbage is collected. @param {number} port */
async function memory(port) {
	let last = Infinity;
	// A second collection finds what the first one let go.
	for (let i = 0; i < 5; i++) {
		const answer = await (await fetch(`http://127.0.0.1:${port}/control`)).json();
		if (answer.rss > last * 0.99) return answer;
		last = answer.rss;
		await sleep(200);
	}
	return await (await fetch(`http://127.0.0.1:${port}/control`)).json();
}

/** What a server costs without work: alone, and with connections that stay quiet. @param {any} one @param {number} round */
async function hold(one, round) {
	for (let i = 0; i < arms.length; i++) {
		const arm = arms[(i + round) % arms.length];
		if (arm.program !== undefined) continue;
		const server = await startServer(arm, one, Number(args.port));
		const started = server.started, booted = cpuTime(server.pid);
		try {
			await sleep(300);
			const before = await memory(server.port);
			const quiet = await count(server.pid);
			await sleep(3000);
			const alone = await quiet(), load = await connect(arm, one, server, round);
			await sleep(500);
			const after = await memory(server.port);
			const stop = await count(server.pid);
			await sleep(3000);
			const full = await stop(), each = one.connections * one.per;
			await load.close();
			record({
				type: 'standing', path: one.name, arm: arm.name, round, started, booted, idle: before.rss, heap: before.heapUsed, bytes: (after.rss - before.rss) / each, heapBytes: (after.heapUsed - before.heapUsed) / each,
				alone: { instructions: (alone.user + alone.kernel) / 3, calls: alone.calls / 3, cpu: alone.cpu / 3 }, full: { instructions: (full.user + full.kernel) / 3, calls: full.calls / 3, cpu: full.cpu / 3 }
			});
		} finally { await server.stop(); }
	}
}

const builds = [...new Set(paths.map((one) => one.build ?? 'plain'))];
if (arms.some((arm) => arm.program === 'floor')) {
	mkdirSync(args.work, { recursive: true });
	execFileSync('cc', ['-O3', '-o', path.join(args.work, 'floor'), path.join(here, 'floor.c')], { stdio: 'inherit' });
}
prepare({ arms: arms.filter((arm) => arm.program === undefined), builds, paths, app: args.app, work: args.work, node: args.node });
mkdirSync(path.dirname(args.out), { recursive: true });
const version = (/** @type {any} */ arm) => existsSync(path.join(folder(arm), 'node_modules', arm.adapter, 'package.json')) ? JSON.parse(readFileSync(path.join(folder(arm), 'node_modules', arm.adapter, 'package.json'), 'utf8')).version : null;
record({
	type: 'environment', at: new Date().toISOString(), cpu: cpus()[0].model, kernel: release(), load: loadavg(), serverCpus: args['server-cpus'], clientCpus: args['client-cpus'], seconds: args.seconds,
	node: execFileSync(args.node, ['--version'], { encoding: 'utf8' }).trim(), bun: arms.some((arm) => arm.adapter.endsWith('bunserve')) ? execFileSync(args.bun, ['--version'], { encoding: 'utf8' }).trim() : null,
	arms: arms.map((arm) => ({ name: arm.name, version: version(arm) }))
});
const begun = performance.now();
for (let round = Number(args.from); round < Number(args.from) + Number(args.rounds); round++) {
	for (const one of paths) {
		const from = performance.now();
		try { await (args.standing ? hold : args.limit ? climb : measure)(one, round); }
		catch (error) {
			record({ type: 'error', path: one.name, round, error: String(/** @type {any} */ (error)?.stack ?? error) });
			console.log(`  ${one.name}: ${/** @type {any} */ (error)?.stack}`);
		}
		console.log(`round ${round}  ${one.name}  ${((performance.now() - from) / 1e3).toFixed(0)} s, ${((performance.now() - begun) / 60e3).toFixed(0)} min in all`);
	}
}
for (const part of clients) part.stop();
