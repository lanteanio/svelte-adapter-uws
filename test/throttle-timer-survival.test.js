import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const throttleUrl = pathToFileURL(path.join(repoRoot, 'src/plugins/throttle/server.js')).href;
const cursorUrl = pathToFileURL(path.join(repoRoot, 'src/plugins/cursor/server.js')).href;
const testingUrl = pathToFileURL(path.join(repoRoot, 'src/testing.js')).href;
const observabilityUrl = pathToFileURL(path.join(repoRoot, 'src/observability.js')).href;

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
import { setOperationalEventSink } from ${JSON.stringify(observabilityUrl)};
import assert from 'node:assert/strict';

const server = await createTestServer({ authorizeWireSubscribe: false });
const reports = [];
const unsubscribe = setOperationalEventSink(record => {
	if (record.component === 'plugins.throttle') reports.push(record);
});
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

	// 2. Leading-edge synchronous throw does not leave an orphan entry in throttle,
	//    so a subsequent valid publish still fires immediately on the leading edge.
	let leadingThrew = false;
	try { t.publish(server.platform, 'orphan-check', 'tick', { bad: 1n }); }
	catch (err) { leadingThrew = err instanceof TypeError; }
	if (!leadingThrew) throw new Error('expected leading-edge TypeError');

	let sent = [];
	const trackedPlatform = {
		publish(topic, event, data, opts) {
			server.platform.publish(topic, event, data, opts);
			sent.push({ topic, event, data });
		}
	};
	t.publish(trackedPlatform, 'orphan-check', 'tick', { recovered: true });
	if (!sent.some((m) => m.topic === 'orphan-check' && m.data?.recovered === true)) {
		throw new Error('orphan-check did not fire immediately on leading edge after sync throw');
	}

	// 2b. Leading-edge re-entrancy queues into state.pending without double-firing
	//     or leaking a second cooldown timer.
	const reentrant = throttle(20);
	const reEvents = [];
	const rePlatform = {
		publish(topic, event, data) {
			reEvents.push(data.n);
			if (data.n === 1) {
				reentrant.publish(rePlatform, topic, event, { n: 2 });
			}
		}
	};
	reentrant.publish(rePlatform, 'reentrant-topic', 'tick', { n: 1 });
	if (JSON.stringify(reEvents) !== '[1]') {
		throw new Error('re-entrant leading publish fired immediately instead of queueing: ' + JSON.stringify(reEvents));
	}
	await new Promise((r) => setTimeout(r, 55));
	if (JSON.stringify(reEvents) !== '[1,2]') {
		throw new Error('re-entrant trailing publish missing or duplicated: ' + JSON.stringify(reEvents));
	}

	// 2c. evictOldestIfAtCap removes the evicted key before invoking publish so
	//     re-entrancy on that key does not double-publish or wipe the new entry.
	const capped = throttle(40, { maxTopics: 1 });
	const capEvents = [];
	const capPlatform = {
		publish(topic, event, data) {
			capEvents.push([topic, data.n]);
			if (topic === 'cap-a' && data.n === 2) {
				capped.publish(capPlatform, 'cap-a', 'tick', { n: 3 });
			}
		}
	};
	capped.publish(capPlatform, 'cap-a', 'tick', { n: 1 });
	capped.publish(capPlatform, 'cap-a', 'tick', { n: 2 });
	capped.publish(capPlatform, 'cap-b', 'tick', { n: 10 });
	capped.cancel();
	if (JSON.stringify(capEvents) !== '[["cap-a",1],["cap-a",2],["cap-a",3],["cap-b",10]]') {
		throw new Error('evictOldestIfAtCap re-entrancy mismatch: ' + JSON.stringify(capEvents));
	}

	// 3. Trailing throttle timer survives an unserializable mutated payload and keeps serving the topic.
	t.publish(trackedPlatform, 'live-throttle', 'tick', { v: 1 });
	const mutable = { v: 2 };
	t.publish(trackedPlatform, 'live-throttle', 'tick', mutable);
	mutable.self = mutable; // becomes circular before trailing timer fires
	await new Promise((r) => setTimeout(r, 60));
	assert.deepEqual(reports.map(r => r.attributes.path), ['throttle']);

	// 4. Debounce timer survives an unserializable mutated payload and cleans up state.
	const debMutable = { v: 10 };
	d.publish(trackedPlatform, 'live-debounce', 'tick', debMutable);
	debMutable.bad = 1n;
	d.publish(trackedPlatform, 'other-topic', 'tick', { v: 12 });

	await new Promise((r) => setTimeout(r, 60));
	assert.equal(sent.filter(m => m.topic === 'other-topic').length, 1);
	assert.deepEqual(reports.map(r => r.attributes.path), ['throttle', 'debounce']);

	const evict = debounce(5000, { maxTopics: 1 });
	evict.publish(server.platform, 'first', 'tick', debMutable);
	evict.publish(server.platform, 'second', 'tick', debMutable);
	assert.throws(() => evict.flush(), TypeError);

	// Both limiters must still publish subsequent valid updates cleanly.
	t.publish(trackedPlatform, 'live-throttle', 'tick', { v: 3 });
	d.publish(trackedPlatform, 'live-debounce', 'tick', { v: 11 });
	await new Promise((r) => setTimeout(r, 60));

	const gotThrottle = sent.some((m) => m.topic === 'live-throttle' && m.data?.v === 3);
	const gotDebounce = sent.some((m) => m.topic === 'live-debounce' && m.data?.v === 11);
	if (!gotThrottle || !gotDebounce) {
		throw new Error('follow-up publishes missing: ' + JSON.stringify(sent));
	}
	assert.deepEqual(reports.map(r => r.attributes.path), ['throttle', 'debounce', 'eviction']);
	for (const r of reports) {
		assert.equal(r.event, 'throttle.publish-failed');
		assert.equal(r.severity, 'error');
		assert.equal(r.attributes.errorId, 'ADAPTER-ERR-THROTTLE-PUBLISH');
		assert.deepEqual(Object.keys(r.attributes).sort(), ['error', 'errorId', 'path']);
		assert.equal(r.attributes.error.name, 'TypeError');
		assert.match(r.attributes.error.message, /BigInt|circular/);
	}
	console.log('SURVIVED_THROTTLE_DEBOUNCE');
} finally {
	unsubscribe();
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
// lastSentPos must remain at (10, 10) because the trailing broadcast failed.
failNext = true;
cursor.update(ws, 'room:1', { x: 30, y: 30 }, fakePlatform);
await new Promise((r) => setTimeout(r, 80));
if (threw !== 1) throw new Error('expected trailing timer throw, threw=' + threw);

// Sub-minMove jitter move relative to (10, 10) arms settleTimer, then platform throws on settle fire.
// (If lastSentPos had been wrongly updated to (30, 30), (11, 11) would bypass jitter filtering.)
const callsBeforeJitter = calls;
failNext = true;
cursor.update(ws, 'room:1', { x: 11, y: 11 }, fakePlatform);
if (calls !== callsBeforeJitter) throw new Error('expected (11, 11) to be jitter-filtered against lastSentPos (10, 10)');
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

	it.each([['trailing', 20], ['settle', 1]])('a position that cannot be read when the cursor %s timer fires costs that frame only', async (_timer, x) => {
		const script = `
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createCursor } from ${JSON.stringify(cursorUrl)};
import { createTestServer } from ${JSON.stringify(testingUrl)};

const cursor = createCursor({ throttle: 100, topicThrottle: 0, minMove: 5, binary: false, position: (data) => data });
const server = await createTestServer({
	authorizeWireSubscribe: false,
	handler: { open(ws) { ws.subscribe('__cursor:room'); } }
});
const client = new WebSocket(server.wsUrl);
const seen = [];
client.on('message', (raw) => {
	const frame = JSON.parse(raw.toString());
	if (frame.event === 'update') seen.push(frame.data.data.x);
});
try {
	await once(client, 'open');
	// The first move counts as a leading one only past the throttle window.
	while (performance.now() <= 100) await delay(5);
	const move = (data) => cursor.update([...server.wsConnections][0], 'room', data, server.platform);
	const pending = { x: ${x}, y: 0 };
	let reads = 0;
	move({ x: 0, y: 0 });
	move(pending);
	Object.defineProperty(pending, 'x', { get() { reads++; throw new Error('unreadable'); } });
	while (reads === 0) await delay(5);
	move({ x: ${x}, y: 0 });
	while (seen.length < 2) await delay(5);
	assert.deepEqual(seen, [0, ${x}]);
	assert.equal(reads, 1);
	console.log('RECOVERED');
} finally {
	cursor.clear();
	client.terminate();
	await server.close();
}
`;
		const res = await runChild(script);
		expect(res.stderr).toBe('');
		expect(res.code).toBe(0);
		expect(res.stdout).toContain('RECOVERED');
	}, 20000);

	it('sendCoalesced rejects invalid names even on closed sockets and survives deferred continuation failures', async () => {
		const script = `
import { WebSocket } from 'ws';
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

	// Deferred continuation path: a toJSON hook queues a key that fails serialization
	// on the setImmediate continuation; the process must report the diagnostic, stay alive,
	// and still deliver a healthy sibling queued right behind it.
	const client = new WebSocket(server.wsUrl);
	const received = [];
	client.on('message', (raw) => received.push(JSON.parse(raw.toString())));
	await new Promise((resolve, reject) => {
		client.once('open', resolve);
		client.once('error', reject);
	});
	const ws = [...server.wsConnections][0];
	let calls = 0;
	const trigger = {
		toJSON() {
			if (calls++ === 0) {
				server.platform.sendCoalesced(ws, { key: 'k-bad', topic: 't', event: 'ev', data: { bad: 1n } });
				server.platform.sendCoalesced(ws, { key: 'k-good', topic: 't', event: 'ev', data: { step: 2 } });
			}
			return { step: 1 };
		}
	};
	server.platform.sendCoalesced(ws, { key: 'k-first', topic: 't', event: 'ev', data: trigger });
	await new Promise((r) => setTimeout(r, 80));
	if (!received.some((m) => m.topic === 't' && m.data?.step === 2)) {
		throw new Error('healthy coalesced sibling did not deliver after deferred failure: ' + JSON.stringify(received));
	}
	client.terminate();
	console.log('SURVIVED_COALESCED');
} finally {
	await server.close();
}
`;
		const res = await runChild(script);
		expect(res.code).toBe(0);
		expect(res.stderr).toContain('ADAPTER-ERR-COALESCED-UNSERIALIZABLE');
		expect(res.stdout).toContain('SURVIVED_COALESCED');
	}, 20000);

	it('worker relay batch flush survives DataCloneError on non-cloneable wire data and preserves healthy siblings (async and commit)', async () => {
		const relayUrl = pathToFileURL(path.join(repoRoot, 'src/runtime/handler/relay.js')).href;
		const script = `
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

if (isMainThread) {
	const received = [];
	const results = {};
	const w = new Worker(new URL('data:text/javascript,' + encodeURIComponent(\`
		import { parentPort } from 'node:worker_threads';
		import { batchRelay } from \${JSON.stringify(${JSON.stringify(relayUrl)})};
		// Case 1: async flush with one non-cloneable wire sibling + one healthy sibling.
		batchRelay('t:bad', '{"topic":"t:bad","event":"e","data":{"x":1}}', false, 1, 'cap:1', 'e', { x: 1, fn() {} }, false, null);
		batchRelay('t:good', '{"topic":"t:good","event":"e","data":{"x":2}}', false, 1, undefined, undefined, undefined, false, null);
		setTimeout(() => {
			// Case 2: commit flush alongside queued healthy async + non-cloneable async siblings.
			batchRelay('t:async-healthy', '{"topic":"t:async-healthy","event":"e","data":{"x":3}}', false, 1, undefined, undefined, undefined, false, null);
			batchRelay('t:async-bad', '{"topic":"t:async-bad","event":"e","data":{"x":4}}', false, 1, 'cap:1', 'e', { x: 4, fn() {} }, false, null);
			const okHealthyCommit = batchRelay('t:commit-good', '{"topic":"t:commit-good","event":"e","data":{"x":5}}', false, 1, undefined, undefined, undefined, true, null);
			// Case 3: commit entry itself is non-cloneable -> healthy async sibling still ships, commit returns false without stripping.
			batchRelay('t:async-healthy-2', '{"topic":"t:async-healthy-2","event":"e","data":{"x":6}}', false, 1, undefined, undefined, undefined, false, null);
			const okBadCommit = batchRelay('t:commit-bad', '{"topic":"t:commit-bad","event":"e","data":{"x":7}}', false, 1, 'cap:1', 'e', { x: 7, fn() {} }, true, null);
			setTimeout(() => parentPort.postMessage({ type: 'done', okHealthyCommit, okBadCommit }), 40);
		}, 30);
	\`)), { eval: false });
	await new Promise((resolve, reject) => {
		w.on('message', (m) => {
			if (m.type === 'done') { Object.assign(results, m); resolve(); }
			else received.push(m);
		});
		w.on('error', reject);
		w.on('exit', (code) => { if (code !== 0) reject(new Error('worker exited ' + code)); });
	});
	await w.terminate();
	const topics = received.flatMap((m) => (m.messages || []).map((x) => x.topic));
	for (const expected of ['t:good', 't:bad', 't:async-healthy', 't:async-bad', 't:commit-good', 't:async-healthy-2']) {
		if (!topics.includes(expected)) {
			throw new Error('missing relayed sibling ' + expected + ' in ' + JSON.stringify(topics));
		}
	}
	if (topics.includes('t:commit-bad')) {
		throw new Error('failing commit entry must not be stripped/double-sent: ' + JSON.stringify(topics));
	}
	if (results.okHealthyCommit !== true || results.okBadCommit !== false) {
		throw new Error('unexpected commit results: ' + JSON.stringify(results));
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
