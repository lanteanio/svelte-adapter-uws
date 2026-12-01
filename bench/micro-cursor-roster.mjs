// node bench/micro-cursor-roster.mjs <base-commit> [shape]
// node bench/micro-cursor-roster.mjs --renew-10k
// Compare working-tree and baseline position/renewal paths on the same cores. A
// second load of the baseline measures the noise floor for every shape.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const ref = process.argv[2];
const shapes = ['dict-1', 'dict-64', 'full-string-1', 'json-64', 'client-1', 'client-64', 'renew-10k'];

function measureRenewIdleRooms(lib, runtimeMod, roomCount = 10_000) {
	let nextId = 1;
	const scheduled = new Map();
	runtimeMod.setRuntimeEnv({
		timers: {
			set(cb, ms, ...args) {
				const id = nextId++;
				scheduled.set(id, { cb: () => cb(...args), ms });
				return id;
			},
			clear(id) { scheduled.delete(id); }
		}
	});
	const tracker = lib.createCursor({ throttle: 0, topicThrottle: 0, binary: false });
	let roomsRenewed = 0;
	const platform = {
		send() {},
		publish(_topic, event) {
			if (event === 'roster') roomsRenewed++;
		}
	};
	for (let i = 0; i < roomCount; i++) {
		tracker.update({ getUserData: () => ({ id: String(i) }) }, 'room:' + i, { x: 1, y: 2 }, platform);
	}
	let ticks = 0;
	let maxTickMs = 0;
	let totalMs = 0;
	try {
		while (roomsRenewed < roomCount && scheduled.size > 0 && ticks < roomCount) {
			const [id, entry] = scheduled.entries().next().value;
			scheduled.delete(id);
			const start = performance.now();
			entry.cb();
			const elapsed = performance.now() - start;
			ticks++;
			totalMs += elapsed;
			if (elapsed > maxTickMs) maxTickMs = elapsed;
		}
		if (roomsRenewed < roomCount) throw new Error('incomplete roster renewal: ' + roomsRenewed);
		return { rooms: roomCount, ticks, maxTickMs: +maxTickMs.toFixed(3), totalMs: +totalMs.toFixed(3), roomsRenewed };
	} finally {
		tracker.clear();
		runtimeMod.resetRuntimeEnv();
	}
}

if (ref === '--renew-10k') {
	const [server, runtimeMod] = await Promise.all([
		import(pathToFileURL(resolve('.', 'src/plugins/cursor/server.js')).href),
		import(pathToFileURL(resolve('.', 'src/runtime/runtime.js')).href)
	]);
	console.log(JSON.stringify({ name: 'renew-10k', result: measureRenewIdleRooms(server, runtimeMod, 10_000) }));
	process.exit(0);
}

if (!ref || !/^[0-9a-f]{7,40}$/.test(ref)) throw new Error('pass the baseline commit SHA or --renew-10k');
if (!process.argv[3]) {
	for (const shape of shapes) {
		execFileSync(process.execPath, [process.argv[1], ref, shape], { stdio: 'inherit' });
	}
	process.exit(0);
}
const tmp = mkdtempSync(resolve('.cursor-bench-'));
const quantile = (values, p) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];
const loads = async (dir, arm) => {
	const load = name => import(pathToFileURL(resolve(dir, 'src/plugins/cursor/' + name + '.js')).href + '?arm=' + arm);
	const [server, decode, runtimeMod] = await Promise.all([
		load('server'),
		load('decode'),
		import(pathToFileURL(resolve(dir, 'src/runtime/runtime.js')).href)
	]);
	return { ...server, ...decode, codec: await load('codec'), runtimeMod };
};

function serverPath(lib, count, transport) {
	const peers = Array.from({ length: count }, (_, id) => ({ getUserData: () => ({ id: String(id) }) }));
	const tracker = lib.createCursor({ throttle: 0, topicThrottle: 0, binary: transport !== 'json' });
	const dictionary = transport === 'dictionary' ? new lib.codec.CursorEncodeDict() : null;
	let frames = 0, lastBytes = 0;
	const platform = {
		send() {}, sendWire() {},
		publish(topic, event, data) {
			if (event === 'update') {
				lastBytes = Buffer.byteLength(JSON.stringify({ topic, event, data }));
				frames++;
			}
		},
		publishWire(topic, event, data, codec) {
			const bytes = codec.encode(event, data, dictionary);
			if (event === 'update') { lastBytes = bytes.byteLength; frames++; }
		}
	};
	const data = { x: 300, y: 120 };
	for (const peer of peers) tracker.update(peer, 'room', data, platform);
	return {
		run(n) {
			const before = frames;
			const start = performance.now();
			for (let i = 0; i < n; i++) tracker.update(peers[i % count], 'room', data, platform);
			const elapsed = performance.now() - start;
			if (frames - before !== n) throw new Error('missing position');
			return elapsed * 1e6 / n;
		},
		bytes: () => lastBytes, close: () => tracker.clear()
	};
}

function clientPath(lib, count) {
	const state = { positionMap: new Map(), userMap: new Map(), timestamps: new Map(), rosterSeen: new Map() };
	const events = Array.from({ length: count }, (_, i) => {
		const key = String(i);
		lib.applyEvent(state, { event: 'join', data: { key, user: { id: key } } });
		return { event: 'update', data: { key, data: { x: i, y: 120 } } };
	});
	return {
		run(n) {
			let result;
			const start = performance.now();
			for (let i = 0; i < n; i++) {
				lib.applyEvent(state, events[i % count]);
				result = lib.mergeOutput(state);
			}
			const elapsed = performance.now() - start;
			if (result.size !== count) throw new Error('missing visible peer');
			return elapsed * 1e6 / n;
		},
		bytes: () => null, close() {}
	};
}

try {
	const tar = execFileSync('git', ['archive', ref, 'src'], { maxBuffer: 64 * 1024 * 1024 });
	execFileSync('tar', ['-xf', '-', '-C', tmp], { input: tar });
	const arms = await Promise.all([loads(tmp, 'base'), loads(tmp, 'control'), loads('.', 'candidate')]);
	if (process.argv[3] === 'renew-10k') {
		const results = arms.map((arm, i) => ({
			arm: ['base', 'control', 'candidate'][i],
			...measureRenewIdleRooms(arm, arm.runtimeMod, 10_000)
		}));
		console.log(JSON.stringify({ name: 'renew-10k', results }));
	}
	for (const [name, create] of [
		['dict-1', lib => serverPath(lib, 1, 'dictionary')],
		['dict-64', lib => serverPath(lib, 64, 'dictionary')],
		['full-string-1', lib => serverPath(lib, 1, 'full-string')],
		['json-64', lib => serverPath(lib, 64, 'json')],
		['client-1', lib => clientPath(lib, 1)],
		['client-64', lib => clientPath(lib, 64)]
	]) {
		if (name !== process.argv[3]) continue;
		const paths = arms.map(create);
		const readings = [[], [], []];
		for (const path of paths) path.run(60_000);
		for (let round = 0; round < 24; round++) {
			for (let j = 0; j < paths.length; j++) {
				const index = (round + (round % 2 ? 2 - j : j)) % paths.length;
				readings[index].push(paths[index].run(60_000));
			}
		}
		const results = readings.map((samples, i) => ({
			arm: ['base', 'control', 'candidate'][i],
			medianNs: +quantile(samples, 0.5).toFixed(1), p90Ns: +quantile(samples, 0.9).toFixed(1),
			lastPositionBytes: paths[i].bytes()
		}));
		console.log(JSON.stringify({ name, results }));
		for (const path of paths) path.close();
	}
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
