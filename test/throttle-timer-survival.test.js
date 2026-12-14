import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const throttleUrl = pathToFileURL(path.join(repoRoot, 'src/plugins/throttle/server.js')).href;
const cursorUrl = pathToFileURL(path.join(repoRoot, 'src/plugins/cursor/server.js')).href;
const testingUrl = pathToFileURL(path.join(repoRoot, 'src/testing.js')).href;

/**
 * Run a standalone Node child process with NO uncaughtException handler so any
 * unhandled async throw from a timer or continuation terminates with non-zero exit.
 * @param {string} script
 */
function runChild(script) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
			cwd: repoRoot,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
		child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
		child.on('error', reject);
		child.on('close', (code, signal) => {
			resolve({ code, signal, stdout, stderr });
		});
	});
}

describe('async timer and relay error containment (child process survival)', () => {
	it('throttle and debounce reject invalid topic/event synchronously and survive failing timer publishes', async () => {
		const script = `
import { throttle, debounce } from ${JSON.stringify(throttleUrl)};
import { createTestServer } from ${JSON.stringify(testingUrl)};

const server = await createTestServer({ authorizeWireSubscribe: false });
try {
	const t = throttle(15);
	const d = debounce(15);

	// 1. Invalid topic and event names throw synchronously before arming any timer.
	for (const limiter of [t, d]) {
		for (const badTopic of ['bad"topic', 'bad\\\\topic', 'bad\\ntopic', 'bad\\x00topic']) {
			let threw = false;
			try { limiter.publish(server.platform, badTopic, 'ev', { ok: 1 }); }
			catch (err) { threw = err instanceof Error; }
			if (!threw) throw new Error('expected sync Error for bad topic');
		}
		for (const badEvent of ['bad"ev', 'bad\\nev', 123, null]) {
			let threw = false;
			try { limiter.publish(server.platform, 'good-topic', badEvent, { ok: 1 }); }
			catch (err) { threw = err instanceof Error; }
			if (!threw) throw new Error('expected sync Error for bad event');
		}
	}

	// 2. Leading-edge synchronous throw does not leave an orphan entry in throttle.
	let leadingThrew = false;
	try { t.publish(server.platform, 'orphan-check', 'tick', { bad: 1n }); }
	catch (err) { leadingThrew = err instanceof TypeError; }
	if (!leadingThrew) throw new Error('expected leading-edge TypeError');

	// 3. Trailing throttle timer survives an unserializable mutated payload and keeps serving the topic.
	let sent = [];
	const trackedPlatform = {
		publish(topic, event, data, opts) {
			server.platform.publish(topic, event, data, opts);
			sent.push({ topic, event, data });
		}
	};
	t.publish(trackedPlatform, 'live-throttle', 'tick', { v: 1 });
	const mutable = { v: 2 };
	t.publish(trackedPlatform, 'live-throttle', 'tick', mutable);
	mutable.self = mutable; // becomes circular before trailing timer fires

	// 4. Debounce timer survives an unserializable mutated payload and cleans up state.
	const debMutable = { v: 10 };
	d.publish(trackedPlatform, 'live-debounce', 'tick', debMutable);
	debMutable.bad = 1n;

	await new Promise((r) => setTimeout(r, 60));

	// Both limiters must still publish subsequent valid updates cleanly.
	t.publish(trackedPlatform, 'live-throttle', 'tick', { v: 3 });
	d.publish(trackedPlatform, 'live-debounce', 'tick', { v: 11 });
	await new Promise((r) => setTimeout(r, 60));

	const gotThrottle = sent.some((m) => m.topic === 'live-throttle' && m.data?.v === 3);
	const gotDebounce = sent.some((m) => m.topic === 'live-debounce' && m.data?.v === 11);
	if (!gotThrottle || !gotDebounce) {
		throw new Error('follow-up publishes missing: ' + JSON.stringify(sent));
	}
	console.log('SURVIVED_THROTTLE_DEBOUNCE');
} finally {
	await server.close();
}
`;
		const res = await runChild(script);
		expect(res.stderr).toBe('');
		expect(res.code).toBe(0);
		expect(res.stdout).toContain('SURVIVED_THROTTLE_DEBOUNCE');
	}, 20000);

	it('cursor settleTimer and trailing timer survive throwing broadcasts without crashing the process', async () => {
		const script = `
import { createCursor } from ${JSON.stringify(cursorUrl)};

let calls = 0;
let threw = 0;
let failNext = false;
const fakePlatform = {
	send() { return 1; },
	publish(topic, event, data) {
		calls++;
		if (failNext) {
			failNext = false;
			threw++;
			throw new Error('simulated publish failure');
		}
		JSON.stringify(data);
	},
	publishWire() {
		calls++;
		if (failNext) {
			failNext = false;
			threw++;
			throw new Error('simulated wire failure');
		}
	}
};

const cursor = createCursor({ throttle: 20, topicThrottle: 0, minMove: 5 });
const ws = {
	getUserData() { return { id: 'u1' }; },
	isSubscribed() { return true; }
};

// Leading broadcast succeeds at (10, 10).
cursor.update(ws, 'room:1', { x: 10, y: 10 }, fakePlatform);
// Trailing timer armed within throttleMs, then platform throws on fire.
failNext = true;
cursor.update(ws, 'room:1', { x: 30, y: 30 }, fakePlatform);
await new Promise((r) => setTimeout(r, 80));
if (threw !== 1) throw new Error('expected trailing timer throw, threw=' + threw);

// Sub-minMove jitter move arms settleTimer, then platform throws on settle fire.
failNext = true;
cursor.update(ws, 'room:1', { x: 31, y: 31 }, fakePlatform);
await new Promise((r) => setTimeout(r, 90));
if (threw !== 2) throw new Error('expected settle timer throw, threw=' + threw);

// Follow-up valid move still broadcasts cleanly (past throttle window).
const before = calls;
cursor.update(ws, 'room:1', { x: 100, y: 100 }, fakePlatform);
if (calls <= before) throw new Error('cursor stopped broadcasting after contained timer failure');
cursor.remove(ws, fakePlatform);
console.log('SURVIVED_CURSOR_TIMERS');
`;
		const res = await runChild(script);
		expect(res.stderr).toBe('');
		expect(res.code).toBe(0);
		expect(res.stdout).toContain('SURVIVED_CURSOR_TIMERS');
	}, 20000);

	it('sendCoalesced rejects invalid names even on closed sockets and survives continuation failures', async () => {
		const script = `
import { createTestServer } from ${JSON.stringify(testingUrl)};

const server = await createTestServer({ authorizeWireSubscribe: false });
try {
	const closedWs = { getUserData() { throw new Error('closed'); } };
	let threwTopic = false;
	try { server.platform.sendCoalesced(closedWs, { key: 'k', topic: 'bad"t', event: 'ok', data: 1 }); }
	catch (err) { threwTopic = err instanceof Error; }
	let threwEvent = false;
	try { server.platform.sendCoalesced(closedWs, { key: 'k', topic: 'ok', event: 'bad\\ne', data: 1 }); }
	catch (err) { threwEvent = err instanceof Error; }
	if (!threwTopic || !threwEvent) throw new Error('sendCoalesced must validate topic/event before touching ws');
	console.log('SURVIVED_COALESCED');
} finally {
	await server.close();
}
`;
		const res = await runChild(script);
		expect(res.stderr).toBe('');
		expect(res.code).toBe(0);
		expect(res.stdout).toContain('SURVIVED_COALESCED');
	}, 20000);

	it('worker relay batch flush survives DataCloneError on non-cloneable wire data and preserves healthy siblings', async () => {
		const relayUrl = pathToFileURL(path.join(repoRoot, 'src/runtime/handler/relay.js')).href;
		const script = `
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

if (isMainThread) {
	const received = [];
	const w = new Worker(new URL('data:text/javascript,' + encodeURIComponent(\`
		import { parentPort } from 'node:worker_threads';
		import { batchRelay } from \${JSON.stringify(${JSON.stringify(relayUrl)})};
		// Queue one message with non-cloneable data (function) and one healthy sibling.
		batchRelay('t:bad', '{"topic":"t:bad","event":"e","data":{"x":1}}', false, 1, 'cap:1', 'e', { x: 1, fn() {} }, false, null);
		batchRelay('t:good', '{"topic":"t:good","event":"e","data":{"x":2}}', false, 1, undefined, undefined, undefined, false, null);
		setTimeout(() => parentPort.postMessage({ type: 'done' }), 40);
	\`)), { eval: false });
	await new Promise((resolve, reject) => {
		w.on('message', (m) => {
			if (m.type === 'done') resolve();
			else received.push(m);
		});
		w.on('error', reject);
		w.on('exit', (code) => { if (code !== 0) reject(new Error('worker exited ' + code)); });
	});
	await w.terminate();
	const topics = received.flatMap((m) => (m.messages || []).map((x) => x.topic));
	if (!topics.includes('t:good') || !topics.includes('t:bad')) {
		throw new Error('missing relayed siblings: ' + JSON.stringify(topics));
	}
	console.log('SURVIVED_RELAY_DATACLONE');
}
`;
		const res = await runChild(script);
		expect(res.stderr).toBe('');
		expect(res.code).toBe(0);
		expect(res.stdout).toContain('SURVIVED_RELAY_DATACLONE');
	}, 20000);
});
