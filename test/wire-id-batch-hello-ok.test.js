import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, MessageChannel } from 'node:worker_threads';
import WebSocket from 'ws';
import { createTestServer } from '../src/testing.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { hasUWS, freePort, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import * as sharedIds from '../src/runtime/handler/shared-wire-id.js';
import {
	HELLO_OK_CAP,
	WIRE_ID_BATCH_CAP,
	BATCH_HOIST_CAP,
	MAX_ANNOUNCED_WIRE_IDS,
	helloOkFrame,
	wireIdBatchFrame,
	wireIdRetireFrame,
	wrapHoistedBatchEnvelope,
	evictUnsubscribedTopicWireIds,
	parseBinaryFrame
} from '../src/runtime/wire.js';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import {
	WS_CAPS,
	WS_SUBSCRIPTIONS,
	WS_TOPIC_IDS,
	WS_ANNOUNCED_SHARED_IDS,
	WS_SHARED_COHORTS,
	WS_STATS,
	declareConnectionSlots,
	accountClosedLogicalSubscriptions
} from '../src/runtime/utils/ws-symbols.js';
import { wireCodecs } from '../src/client-connection.js';
import { connectCore, registerWireCodec } from '../src/client.js';
import { withTopics } from '../src/client-topics.js';

const describeUWS = hasUWS ? describe : describe.skip;
// Builds the fixture and boots the built handler in a worker inside the test body.
const REAL_TEST_BUDGET_MS = REAL_BOOT_BUDGET_MS + 30_000;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const buildDir = path.join(fixtureDir, 'build');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(pred, what = 'condition', timeout = 3000, step = 10) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const val = pred();
		if (val) return val;
		if (Date.now() > deadline) throw new Error('until() timed out waiting for ' + what);
		await sleep(step);
	}
}

function connectRaw(url) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		const json = [];
		const binary = [];
		ws.on('message', (data, isBinary) => {
			if (isBinary) {
				binary.push(new Uint8Array(data));
			} else {
				json.push(JSON.parse(data.toString('utf8')));
			}
		});
		ws.once('open', () => resolve({ ws, json, binary }));
		ws.once('error', reject);
	});
}

function sharedCodec(cap = 'test.shared.batch:1', schemaVersion = 1) {
	return {
		capability: cap,
		schemaVersion,
		shared: true,
		encode: (_event, data) => new Uint8Array([Number(data?.v ?? 1) & 0xff])
	};
}

// Three 360 kB values cross the client byte ceiling in a single frame
// while staying well under the same limit measured in UTF-16 code units.
function largeBatch(topic) {
	return [1, 2, 3].map((n) => ({
		topic, event: 'large', data: n + '\u20ac'.repeat(120_000), options: { jitterMs: n * 100 }
	}));
}

async function expectSplit(peer, hoist) {
	const frames = () => peer.json.filter((f) => f.type === 'batch' && (f.event ?? f.events[0]?.event) === 'large');
	await until(() => frames().some((f) => f.events.some((event) => event.data[0] === '3')));
	const batches = frames();
	expect(batches.map((f) => f.events.length)).toEqual([2, 1]);
	for (const f of batches) {
		expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThanOrEqual(1_048_576);
		expect(f.event).toBe(hoist ? 'large' : undefined);
	}
	const events = batches.flatMap((f) => f.events);
	expect(events.map((e) => [e.data[0], e.j])).toEqual([['1', 100], ['2', 200], ['3', 300]]);
	return events;
}

describe('wire builders & delivery-authorization batch hoisting', () => {
	it('builds hello-ok, wire-id-batch, wire-id-retire, and hoisted batch frames', () => {
		const h1 = JSON.parse(helloOkFrame({ t: 1700000000000, lease: { count: 64, ttlMs: 5000 }, ingress: true, liveness: true }));
		expect(h1).toEqual({
			type: 'hello-ok',
			t: 1700000000000,
			unsubscribeBatch: true,
			lease: { count: 64, ttlMs: 5000 },
			ingress: true,
			liveness: true
		});

		const h2 = JSON.parse(helloOkFrame({ t: 1700000000001 }));
		expect(h2).toEqual({ type: 'hello-ok', t: 1700000000001, unsubscribeBatch: true });

		const b1 = JSON.parse(wireIdBatchFrame([
			['world:cell:10', 1],
			['world:cell:11', 3],
			['world:cell:12', 5]
		], [7, 9], 'cellsnap.protocol:1'));
		expect(b1).toEqual({
			type: 'wire-id-batch',
			p: 'world:cell:1',
			m: [['0', 1], ['1', 3], ['2', 5]],
			r: [7, 9],
			cap: 'cellsnap.protocol:1'
		});

		// Surrogate pair safety: shared high surrogate must not split a code point.
		const emojiBatch = JSON.parse(wireIdBatchFrame([
			['room:\u{1F600}', 11],
			['room:\u{1F601}', 13]
		]));
		expect(emojiBatch.p).toBe('room:');
		expect(emojiBatch.p + emojiBatch.m[0][0]).toBe('room:\u{1F600}');
		expect(emojiBatch.p + emojiBatch.m[1][0]).toBe('room:\u{1F601}');

		expect(JSON.parse(wireIdRetireFrame([3, 5]))).toEqual({ type: 'wire-id-retire', ids: [3, 5] });

		const envA = JSON.stringify({ topic: 'room:1', event: 'tick', data: { x: 1 }, seq: 1 });
		const envB = JSON.stringify({ topic: 'room:1', event: 'tick', data: { x: 2 }, seq: 2 });
		const envC = JSON.stringify({ topic: 'room:1', event: 'chat', data: { m: 'hi' }, seq: 3 });

		const hoistedBoth = JSON.parse(wrapHoistedBatchEnvelope([envA, envB], 'room:1', 'tick'));
		expect(hoistedBoth).toEqual({
			type: 'batch',
			topic: 'room:1',
			event: 'tick',
			events: [{ data: { x: 1 }, seq: 1 }, { data: { x: 2 }, seq: 2 }]
		});

		const hoistedTopic = JSON.parse(wrapHoistedBatchEnvelope([envA, envC], 'room:1', null));
		expect(hoistedTopic).toEqual({
			type: 'batch',
			topic: 'room:1',
			events: [{ event: 'tick', data: { x: 1 }, seq: 1 }, { event: 'chat', data: { m: 'hi' }, seq: 3 }]
		});
	});

	it('delivery-authorization inherits hoisted topic and event and rejects unattributed batches', () => {
		const seen = [];
		const auth = createDeliveryAuthorization();
		auth.configure((_ws, msg) => {
			seen.push({ topic: msg.topic, event: msg.event, data: msg.data });
			return msg.topic === 'room:allowed' && msg.event !== 'secret';
		});

		const sent = [];
		const closed = [];
		const fakeWs = {
			getBufferedAmount: () => 0,
			send: (payload) => { sent.push(payload); return 1; },
			end: (code, reason) => { closed.push({ code, reason }); }
		};

		const op = auth.begin();
		const allowedFrame = JSON.stringify({
			type: 'batch',
			topic: 'room:allowed',
			event: 'tick',
			events: [{ data: 1 }, { data: 2 }]
		});
		auth.send(fakeWs, allowedFrame, false, false, null, auth.cache());
		auth.finish(op);

		expect(sent).toHaveLength(1);
		expect(closed).toHaveLength(0);
		expect(seen).toEqual([
			{ topic: 'room:allowed', event: 'tick', data: 1 },
			{ topic: 'room:allowed', event: 'tick', data: 2 }
		]);

		// Denied when an item overrides event to a forbidden one under hoisted topic.
		const op2 = auth.begin();
		const deniedFrame = JSON.stringify({
			type: 'batch',
			topic: 'room:allowed',
			events: [{ event: 'ok', data: 1 }, { event: 'secret', data: 2 }]
		});
		auth.send(fakeWs, deniedFrame, false, false, null, auth.cache());
		auth.finish(op2);
		expect(sent).toHaveLength(1);
		expect(closed).toHaveLength(1);

		// Unattributed batch (neither top-level nor item carries topic) fails closed (code 1011).
		const sent2 = [];
		const closed2 = [];
		const fakeWs2 = {
			getBufferedAmount: () => 0,
			send: (payload) => { sent2.push(payload); return 1; },
			end: (code, reason) => { closed2.push({ code, reason }); }
		};
		const op3 = auth.begin();
		auth.send(fakeWs2, JSON.stringify({ type: 'batch', events: [{ event: 'x', data: 1 }] }), false, false, null, null);
		auth.finish(op3);
		expect(sent2).toHaveLength(0);
		expect(closed2).toHaveLength(1);
		expect(closed2[0].code).toBe(1011);
	});

	it('evictUnsubscribedTopicWireIds trims only unsubscribed entries above the cap', () => {
		const ud = {};
		declareConnectionSlots(ud);
		ud[WS_SUBSCRIPTIONS] = new Set(['live:0']);
		ud[WS_TOPIC_IDS] = {
			next: 20,
			byName: new Map([
				['live:0', 2],
				['old:1', 4],
				['old:2', 6],
				['old:3', { id: 8, gameJson: false }],
				['pinned:4', { id: 10, gameJson: true }]
			])
		};
		const retired = evictUnsubscribedTopicWireIds(ud, WS_TOPIC_IDS, WS_SUBSCRIPTIONS, 2);
		expect(retired).toEqual([4, 6, 8]);
		expect([...ud[WS_TOPIC_IDS].byName.keys()]).toEqual(['live:0', 'pinned:4']);
	});
});

describeUWS('production cohort.js batching, LRU cap, eager pruning, and backpressure rollback', () => {
	let cohort;
	let state;
	let table;
	const createdTopics = [];
	const createdSockets = [];

	beforeAll(async () => {
		expect(buildFixtureOnce(), 'fixture build must succeed').toBe(true);
		cohort = await import('./fixture/build/handler/cohort.js');
		state = await import('./fixture/build/handler/state.js');
		table = await import('./fixture/build/handler/shared-wire-id.js');
	}, 400000);

	function makeFakeSocket(caps, sendResult = 1) {
		const ud = {};
		declareConnectionSlots(ud);
		ud[WS_CAPS] = new Set(caps);
		ud[WS_SUBSCRIPTIONS] = new Set();
		ud[WS_STATS] = { messagesOut: 0, bytesOut: 0 };
		const subs = new Set();
		const sent = [];
		const ws = {
			getUserData: () => ud,
			getBufferedAmount: () => 0,
			subscribe: (t) => { subs.add(t); return true; },
			unsubscribe: (t) => { subs.delete(t); return true; },
			send: (payload) => {
				const r = typeof sendResult === 'function' ? sendResult(payload, sent.length) : sendResult;
				if (r !== 2) sent.push(JSON.parse(payload));
				return r;
			},
			_subs: subs,
			_sent: sent,
			_ud: ud
		};
		state.wsConnections.add(ws);
		createdSockets.push(ws);
		return ws;
	}

	function registerSharedTopic(topic, cap = 'unit.shared:1') {
		const entry = cohort.createSharedTopicEntry(topic, cap);
		state.sharedTopics.set(topic, entry);
		createdTopics.push(topic);
		return entry;
	}

	afterEach(() => {
		for (const ws of createdSockets.splice(0)) {
			state.wsConnections.delete(ws);
		}
		for (const topic of createdTopics.splice(0)) {
			state.topicSubscriberCounts.delete(topic);
			state.sharedTopics.delete(topic);
		}
		table._resetSharedWireIds();
		table._resetSharedTopicsFullReport();
	});

	it('emits prefix-compressed wire-id-batch, skips re-announce on re-entry, and prunes eagerly when empty', () => {
		const cap = 'unit.shared:1';
		const t1 = 'cell:zone:1';
		const t2 = 'cell:zone:2';
		const e1 = registerSharedTopic(t1, cap);
		const e2 = registerSharedTopic(t2, cap);

		const a = makeFakeSocket([cap, WIRE_ID_BATCH_CAP]);
		const b = makeFakeSocket([cap, WIRE_ID_BATCH_CAP]);

		a._ud[WS_SUBSCRIPTIONS].add(t1);
		a._ud[WS_SUBSCRIPTIONS].add(t2);
		state.topicSubscriberCounts.set(t1, 1);
		state.topicSubscriberCounts.set(t2, 1);

		cohort.joinSharedCohortsBatch(a, a._ud, [
			{ topic: t1, entry: e1 },
			{ topic: t2, entry: e2 }
		]);

		expect(a._sent).toHaveLength(1);
		expect(a._sent[0].type).toBe('wire-id-batch');
		expect(a._sent[0].p).toBe('cell:zone:');
		expect(a._sent[0].m).toHaveLength(2);
		const id1 = a._sent[0].m[0][1];
		const id2 = a._sent[0].m[1][1];
		expect(a._subs.has(e1.bin)).toBe(true);
		expect(a._subs.has(e2.bin)).toBe(true);

		// Peer B joins t1 as well so t1 stays alive when A temporarily leaves.
		b._ud[WS_SUBSCRIPTIONS].add(t1);
		state.topicSubscriberCounts.set(t1, 2);
		cohort.joinSharedCohort(b, b._ud, t1, e1);
		expect(b._sent).toHaveLength(1);
		expect(b._sent[0]).toEqual({ type: 'wire-id', topic: t1, id: id1 });

		// A leaves t1 (still held by B) -> NO wire-id-retire, sharedTopics still keeps t1.
		a._ud[WS_SUBSCRIPTIONS].delete(t1);
		state.topicSubscriberCounts.set(t1, 1);
		cohort.leaveSharedCohort(a, a._ud, t1, e1);
		expect(a._sent).toHaveLength(1);
		expect(state.sharedTopics.has(t1)).toBe(true);

		// A re-enters t1 while ID is still live -> skips re-announcing completely!
		a._ud[WS_SUBSCRIPTIONS].add(t1);
		state.topicSubscriberCounts.set(t1, 2);
		cohort.joinSharedCohort(a, a._ud, t1, e1);
		expect(a._sent).toHaveLength(1);
		expect(a._subs.has(e1.bin)).toBe(true);

		// A leaves t2 (last subscriber) -> emits wire-id-retire AND eagerly prunes sharedTopics!
		a._ud[WS_SUBSCRIPTIONS].delete(t2);
		state.topicSubscriberCounts.delete(t2);
		cohort.leaveSharedCohort(a, a._ud, t2, e2);
		expect(a._sent).toHaveLength(2);
		expect(a._sent[1]).toEqual({ type: 'wire-id-retire', ids: [id2] });
		expect(state.sharedTopics.has(t2)).toBe(false);
		expect(a._ud[WS_ANNOUNCED_SHARED_IDS].has(t2)).toBe(false);

		// Clean up t1.
		a._ud[WS_SUBSCRIPTIONS].delete(t1);
		b._ud[WS_SUBSCRIPTIONS].delete(t1);
		state.topicSubscriberCounts.delete(t1);
		cohort.leaveSharedCohort(a, a._ud, t1, e1);
		cohort.leaveSharedCohort(b, b._ud, t1, e1);
		expect(state.sharedTopics.has(t1)).toBe(false);
		expect(b._sent.at(-1)).toEqual({ type: 'wire-id-retire', ids: [id1] });
	});

	it('enforces per-socket WS_ANNOUNCED_SHARED_IDS LRU cap (512) without evicting live subscriptions', () => {
		const cap = 'unit.lru:1';
		const keeper = makeFakeSocket([cap, WIRE_ID_BATCH_CAP]);
		const roamer = makeFakeSocket([cap, WIRE_ID_BATCH_CAP]);

		const entries = [];
		for (let i = 0; i < MAX_ANNOUNCED_WIRE_IDS + 5; i++) {
			const topic = `roam:cell:${i}`;
			const entry = registerSharedTopic(topic, cap);
			entries.push({ topic, entry });
			// Keeper holds every topic alive so roamer's unsubscribe does not retire dead IDs.
			keeper._ud[WS_SUBSCRIPTIONS].add(topic);
			state.topicSubscriberCounts.set(topic, 1);
			cohort.joinSharedCohort(keeper, keeper._ud, topic, entry);
		}

		// Roamer subscribes to cell 0 and keeps it subscribed, then churns through 516 more cells.
		roamer._ud[WS_SUBSCRIPTIONS].add(entries[0].topic);
		state.topicSubscriberCounts.set(entries[0].topic, 2);
		cohort.joinSharedCohort(roamer, roamer._ud, entries[0].topic, entries[0].entry);

		for (let i = 1; i < entries.length; i++) {
			const { topic, entry } = entries[i];
			roamer._ud[WS_SUBSCRIPTIONS].add(topic);
			state.topicSubscriberCounts.set(topic, 2);
			cohort.joinSharedCohort(roamer, roamer._ud, topic, entry);
			roamer._ud[WS_SUBSCRIPTIONS].delete(topic);
			state.topicSubscriberCounts.set(topic, 1);
			cohort.leaveSharedCohort(roamer, roamer._ud, topic, entry);
		}

		// Announced map stays capped at MAX_ANNOUNCED_WIRE_IDS (512), still holds live cell 0,
		// and retired evicted unsubscribed IDs (inline via wire-id-batch.r or wire-id-retire).
		expect(roamer._ud[WS_ANNOUNCED_SHARED_IDS].size).toBe(MAX_ANNOUNCED_WIRE_IDS);
		expect(roamer._ud[WS_ANNOUNCED_SHARED_IDS].has(entries[0].topic)).toBe(true);
		const retiredCount = roamer._sent.reduce((acc, f) => {
			if (f.type === 'wire-id-retire' && Array.isArray(f.ids)) return acc + f.ids.length;
			if (f.type === 'wire-id-batch' && Array.isArray(f.r)) return acc + f.r.length;
			return acc;
		}, 0);
		expect(retiredCount).toBeGreaterThanOrEqual(5);

		// Tear down keeper cleanly.
		for (const { topic, entry } of entries) {
			if (roamer._ud[WS_SUBSCRIPTIONS].has(topic)) {
				roamer._ud[WS_SUBSCRIPTIONS].delete(topic);
				cohort.leaveSharedCohort(roamer, roamer._ud, topic, entry);
			}
			keeper._ud[WS_SUBSCRIPTIONS].delete(topic);
			state.topicSubscriberCounts.delete(topic);
			cohort.leaveSharedCohort(keeper, keeper._ud, topic, entry);
		}
		expect(state.sharedTopics.size).toBe(0);
	});

	it('keeps the previous id when an announcement with an inline retirement is refused', () => {
		const cap = 'unit.inline:1';
		const topic = 'inline:cell';
		const previous = 9001;
		const entry = registerSharedTopic(topic, cap);
		const ws = makeFakeSocket([cap, WIRE_ID_BATCH_CAP], 2);
		ws.end = vi.fn();
		ws._ud[WS_ANNOUNCED_SHARED_IDS] = new Map([[topic, previous]]);
		ws._ud[WS_SUBSCRIPTIONS].add(topic);
		state.topicSubscriberCounts.set(topic, 1);
		cohort.joinSharedCohortsBatch(ws, ws._ud, [{ topic, entry }]);
		expect(ws.end).not.toHaveBeenCalled();
		expect(ws._ud[WS_ANNOUNCED_SHARED_IDS].get(topic)).toBe(previous);
		expect(ws._subs.has(entry.json)).toBe(true);
		cohort.leaveSharedCohort(ws, ws._ud, topic, entry);
	});

	it('rolls back every topic in a dropped wire-id-batch chunk to its JSON cohort', () => {
		const cap = 'unit.drop:1';
		const t1 = 'drop:a';
		const t2 = 'drop:b';
		const e1 = registerSharedTopic(t1, cap);
		const e2 = registerSharedTopic(t2, cap);

		const ws = makeFakeSocket([cap, WIRE_ID_BATCH_CAP], 2); // CONTROL_REFUSED
		ws._ud[WS_SUBSCRIPTIONS].add(t1);
		ws._ud[WS_SUBSCRIPTIONS].add(t2);
		state.topicSubscriberCounts.set(t1, 1);
		state.topicSubscriberCounts.set(t2, 1);

		cohort.joinSharedCohortsBatch(ws, ws._ud, [
			{ topic: t1, entry: e1 },
			{ topic: t2, entry: e2 }
		]);

		expect(ws._sent).toHaveLength(0);
		expect(ws._subs.has(e1.bin)).toBe(false);
		expect(ws._subs.has(e2.bin)).toBe(false);
		expect(ws._subs.has(e1.json)).toBe(true);
		expect(ws._subs.has(e2.json)).toBe(true);
		expect(ws._ud[WS_SHARED_COHORTS]?.size ?? 0).toBe(0);
		expect(ws._ud[WS_ANNOUNCED_SHARED_IDS]?.size ?? 0).toBe(0);
		expect(table.sharedWireIdRefs(t1)).toBe(0);
		expect(table.sharedWireIdRefs(t2)).toBe(0);

		// Unsubscribing cleans up JSON cohorts and eagerly prunes both sharedTopics entries.
		ws._ud[WS_SUBSCRIPTIONS].delete(t1);
		ws._ud[WS_SUBSCRIPTIONS].delete(t2);
		state.topicSubscriberCounts.delete(t1);
		state.topicSubscriberCounts.delete(t2);
		cohort.leaveSharedCohort(ws, ws._ud, t1, e1);
		cohort.leaveSharedCohort(ws, ws._ud, t2, e2);
		cohort.pruneSharedTopic(t1);
		cohort.pruneSharedTopic(t2);
		expect(state.sharedTopics.has(t1)).toBe(false);
		expect(state.sharedTopics.has(t2)).toBe(false);
	});

	it('releases pending refs and stops cleanly if mid-batch joinSharedCohort closes and settles the socket', () => {
		const capA = 'unit.close.a:1';
		const capB = 'unit.close.b:1';
		const t1 = 'midclose:1';
		const t2 = 'midclose:2';
		const t3 = 'midclose:3';
		const e1 = registerSharedTopic(t1, capA);
		const e2 = registerSharedTopic(t2, capB);
		const e3 = registerSharedTopic(t3, capA);

		let closeOnNextSend = false;
		const ws = makeFakeSocket([capA, capB, WIRE_ID_BATCH_CAP], () => {
			if (closeOnNextSend) {
				accountClosedLogicalSubscriptions(ws._ud[WS_SUBSCRIPTIONS]);
				return 2;
			}
			return 1;
		});

		// First join t2 while holding capB so t2 sits in WS_SHARED_COHORTS with refcount 1.
		ws._ud[WS_SUBSCRIPTIONS].add(t2);
		state.topicSubscriberCounts.set(t2, 1);
		cohort.joinSharedCohort(ws, ws._ud, t2, e2);
		expect(table.sharedWireIdRefs(t2)).toBe(1);

		// Drop capB so t2 hits capability-loss inside joinSharedCohort -> emits wire-id-retire,
		// whose send triggers a synchronous control-egress close settling WS_SUBSCRIPTIONS.
		ws._ud[WS_CAPS].delete(capB);
		ws._ud[WS_SUBSCRIPTIONS].add(t1);
		ws._ud[WS_SUBSCRIPTIONS].add(t3);
		state.topicSubscriberCounts.delete(t1);
		state.topicSubscriberCounts.delete(t2);
		state.topicSubscriberCounts.delete(t3);
		closeOnNextSend = true;

		cohort.joinSharedCohortsBatch(ws, ws._ud, [
			{ topic: t1, entry: e1 },
			{ topic: t2, entry: e2 },
			{ topic: t3, entry: e3 }
		]);

		// Pending t1 must be released & pruned, and post-close t3 must never be acquired or mutated.
		expect(table.sharedWireIdRefs(t1)).toBe(0);
		expect(table.sharedWireIdRefs(t2)).toBe(0);
		expect(table.sharedWireIdRefs(t3)).toBe(0);
		expect(state.sharedTopics.has(t1)).toBe(false);
		expect(state.sharedTopics.has(t2)).toBe(false);
		expect(ws._ud[WS_SHARED_COHORTS]?.has(t1) ?? false).toBe(false);
		expect(ws._ud[WS_SHARED_COHORTS]?.has(t3) ?? false).toBe(false);
	});
});

describe('in-process testing.js surface: hello-ok, unsubscribe-batch, wire-id-batch/retire, batch.hoist:1', () => {
	let server = null;
	const openSockets = [];

	afterEach(async () => {
		for (const s of openSockets.splice(0)) {
			try { s.ws.terminate(); } catch { /* ignore */ }
		}
		if (server) {
			await server.close();
			server = null;
		}
	});

	it('coalesces post-hello control frames into hello-ok for hello.ok:1 and preserves legacy 4-frame reply', async () => {
		server = await createTestServer({});
		const modern = await connectRaw(server.wsUrl);
		const legacy = await connectRaw(server.wsUrl);
		openSockets.push(modern, legacy);

		await until(() => modern.json.length >= 1 && legacy.json.length >= 1);

		const beforeMs = Date.now();
		modern.ws.send(JSON.stringify({
			type: 'hello',
			caps: ['batch', 'lease', 'wire.ingress:1', 'liveness:1', HELLO_OK_CAP]
		}));
		legacy.ws.send(JSON.stringify({
			type: 'hello',
			caps: ['batch', 'lease', 'wire.ingress:1', 'liveness:1']
		}));

		await until(() => modern.json.some((f) => f.type === 'hello-ok'));
		await until(() => legacy.json.filter((f) => ['lease-ok', 'lease', 'ingress-ok', 'liveness'].includes(f.type)).length === 4);

		const modernControl = modern.json.filter((f) => f.type !== 'welcome');
		expect(modernControl).toHaveLength(1);
		expect(modernControl[0]).toMatchObject({
			type: 'hello-ok',
			unsubscribeBatch: true,
			ingress: true,
			liveness: true
		});
		expect(modernControl[0].t).toBeGreaterThanOrEqual(beforeMs - 1000);
		expect(modernControl[0].lease).toEqual({ count: expect.any(Number), ttlMs: expect.any(Number) });

		// Re-sent hello emits hello-ok WITHOUT re-arming lease.
		modern.ws.send(JSON.stringify({
			type: 'hello',
			caps: ['batch', 'lease', 'wire.ingress:1', 'liveness:1', HELLO_OK_CAP]
		}));
		await until(() => modern.json.filter((f) => f.type === 'hello-ok').length === 2);
		const secondHelloOk = modern.json.filter((f) => f.type === 'hello-ok')[1];
		expect(secondHelloOk.lease).toBeUndefined();
		expect(secondHelloOk.ingress).toBe(true);
		expect(secondHelloOk.liveness).toBe(true);

		const legacyTypes = legacy.json.filter((f) => f.type !== 'welcome').map((f) => f.type);
		expect(legacyTypes).toEqual(['lease-ok', 'lease', 'ingress-ok', 'liveness']);
	});

	it('handles unsubscribe-batch, wire-id-batch, wire-id-retire, re-entry skip, and eager sharedTopics pruning', async () => {
		const unsubHooks = [];
		const cap = 'test.roam:1';
		const codec = sharedCodec(cap);
		server = await createTestServer({
			handler: {
				unsubscribe: (_ws, topic) => { unsubHooks.push(topic); }
			}
		});

		const p1 = await connectRaw(server.wsUrl);
		const p2 = await connectRaw(server.wsUrl);
		openSockets.push(p1, p2);
		await until(() => p1.json.length >= 1 && p2.json.length >= 1);

		p1.ws.send(JSON.stringify({ type: 'hello', caps: [cap, WIRE_ID_BATCH_CAP, HELLO_OK_CAP] }));
		p2.ws.send(JSON.stringify({ type: 'hello', caps: [cap, WIRE_ID_BATCH_CAP, HELLO_OK_CAP] }));
		await until(() => p1.json.some((f) => f.type === 'hello-ok') && p2.json.some((f) => f.type === 'hello-ok'));

		// Promote 3 topics into sharedTopics via p1, capturing this server's registry.
		const topics = ['grid:cell:10', 'grid:cell:11', 'grid:cell:12'];
		p1.ws.send(JSON.stringify({ type: 'subscribe-batch', topics, ref: 1 }));
		await until(() => p1.json.filter((f) => f.type === 'subscribed').length === 3);

		let registry;
		const available = sharedIds.sharedTopicAvailable;
		const spy = vi.spyOn(sharedIds, 'sharedTopicAvailable').mockImplementationOnce((map, ...args) => {
			registry = map;
			return available(map, ...args);
		});
		try {
			for (let i = 0; i < topics.length; i++) {
				server.platform.publishWire(topics[i], 'snap', { v: i + 1 }, codec, { seq: false });
			}
		} finally {
			spy.mockRestore();
		}
		await until(() => p1.binary.length === 3);
		expect(registry.size).toBe(3);

		// p2 subscribes to all 3 via subscribe-batch -> receives ONE prefix-compressed wire-id-batch!
		p2.ws.send(JSON.stringify({ type: 'subscribe-batch', topics, ref: 1 }));
		await until(() => p2.json.filter((f) => f.type === 'subscribed').length === 3);
		const batchAnnounces = p2.json.filter((f) => f.type === 'wire-id-batch');
		expect(batchAnnounces).toHaveLength(1);
		expect(batchAnnounces[0].p).toBe('grid:cell:1');
		expect(batchAnnounces[0].m).toHaveLength(3);
		expect(p2.json.filter((f) => f.type === 'wire-id')).toHaveLength(0);

		// p2 unsubscribes all 3 via unsubscribe-batch while p1 still holds them -> NO retire yet.
		p2.ws.send(JSON.stringify({ type: 'unsubscribe-batch', topics }));
		await until(() => unsubHooks.length === 3);
		expect(unsubHooks).toEqual(topics);
		expect(registry.size).toBe(3);
		expect(p2.json.filter((f) => f.type === 'wire-id-retire')).toHaveLength(0);

		// p2 re-subscribes to the same 3 still-live topics -> zero re-announcements!
		p2.ws.send(JSON.stringify({ type: 'subscribe-batch', topics, ref: 2 }));
		await until(() => p2.json.filter((f) => f.type === 'subscribed').length === 6);
		expect(p2.json.filter((f) => f.type === 'wire-id-batch')).toHaveLength(1);

		// Both peers leave via unsubscribe-batch -> sharedTopics eagerly pruned to 0 and p1 gets ONE coalesced wire-id-retire!
		p2.ws.send(JSON.stringify({ type: 'unsubscribe-batch', topics }));
		await until(() => unsubHooks.length === 6);
		p1.ws.send(JSON.stringify({ type: 'unsubscribe-batch', topics }));
		await until(() => unsubHooks.length === 9);
		await until(() => p1.json.some((f) => f.type === 'wire-id-retire'));

		expect(registry.size).toBe(0);
		const retire = p1.json.find((f) => f.type === 'wire-id-retire');
		expect(retire.ids).toHaveLength(3);
	});

	it.each([{ caps: [] }, { caps: [WIRE_ID_BATCH_CAP] }])('moves a live subscription between shared cohorts on repeated hello ($caps)', async ({ caps }) => {
		const codec = sharedCodec();
		const topic = 'grid:cell:12';
		server = await createTestServer({});
		const peer = await connectRaw(server.wsUrl);
		openSockets.push(peer);
		const hello = async (enabled, count) => {
			const next = [HELLO_OK_CAP, ...caps];
			if (enabled) next.push(codec.capability);
			peer.ws.send(JSON.stringify({ type: 'hello', caps: next }));
			await until(() => peer.json.filter((f) => f.type === 'hello-ok').length === count);
		};
		await hello(true, 1);
		peer.ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
		await until(() => peer.json.some((f) => f.type === 'subscribed'));
		const publish = (v) => server.platform.publishWire(topic, 'snap', { v }, codec, { seq: false });
		publish(1);
		await hello(false, 2);
		publish(2);
		await hello(true, 3);
		publish(3);
		await hello(true, 4);
		expect(peer.json.filter((f) => f.event === 'snap').map((f) => f.data.v)).toEqual([2]);
		expect(peer.binary.map((frame) => parseBinaryFrame(frame).payload[0])).toEqual([1, 3]);
	});

	it.each([true, false])('splits large UTF-8 batches without repeating commits, mixed peers %s', async (mixed) => {
		const topic = 'room:split';
		server = await createTestServer({});
		for (const hoist of mixed ? [true, false] : [false]) {
			const peer = await connectRaw(server.wsUrl);
			openSockets.push(peer);
			peer.ws.send(JSON.stringify({ type: 'hello', caps: hoist ? ['batch', BATCH_HOIST_CAP] : ['batch'] }));
			peer.ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
			await until(() => peer.json.some((f) => f.type === 'subscribed'));
		}
		const committed = [];
		server.platform.publishBatched(largeBatch(topic), { onCommit: ({ index, seq }) => committed.push([index, seq]) });
		expect(committed.map(([i]) => i)).toEqual([0, 1, 2]);
		for (const [i, peer] of openSockets.entries()) {
			const events = await expectSplit(peer, mixed && i === 0);
			expect(events.map((e) => e.seq)).toEqual(committed.map(([, seq]) => seq));
			expect(events.every((e) => typeof e.epoch === 'number')).toBe(true);
		}
	});

	it('hoists topic (and event) in publishBatched only for batch.hoist:1 peers', async () => {
		server = await createTestServer({});
		const hoisted = await connectRaw(server.wsUrl);
		const legacyBatch = await connectRaw(server.wsUrl);
		openSockets.push(hoisted, legacyBatch);
		await until(() => hoisted.json.length >= 1 && legacyBatch.json.length >= 1);

		hoisted.ws.send(JSON.stringify({ type: 'hello', caps: ['batch', BATCH_HOIST_CAP] }));
		legacyBatch.ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));

		for (const client of [hoisted, legacyBatch]) {
			client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'room:1', ref: 1 }));
		}
		await until(() =>
			hoisted.json.some((f) => f.type === 'subscribed') &&
			legacyBatch.json.some((f) => f.type === 'subscribed')
		);

		// Same topic AND same event -> hoists both for hoisted, preserves full items for legacyBatch.
		server.platform.publishBatched([
			{ topic: 'room:1', event: 'tick', data: { n: 1 } },
			{ topic: 'room:1', event: 'tick', data: { n: 2 } }
		]);
		await until(() =>
			hoisted.json.some((f) => f.type === 'batch') &&
			legacyBatch.json.some((f) => f.type === 'batch')
		);

		const hFrame1 = hoisted.json.find((f) => f.type === 'batch');
		expect(hFrame1.topic).toBe('room:1');
		expect(hFrame1.event).toBe('tick');
		expect(hFrame1.events[0].topic).toBeUndefined();
		expect(hFrame1.events[0].event).toBeUndefined();
		expect(hFrame1.events.map((e) => e.data)).toEqual([{ n: 1 }, { n: 2 }]);

		const lFrame1 = legacyBatch.json.find((f) => f.type === 'batch');
		expect(lFrame1.topic).toBeUndefined();
		expect(lFrame1.event).toBeUndefined();
		expect(lFrame1.events.every((e) => e.topic === 'room:1' && e.event === 'tick')).toBe(true);

		// Same topic, mixed events -> hoists topic only.
		server.platform.publishBatched([
			{ topic: 'room:1', event: 'a', data: 1 },
			{ topic: 'room:1', event: 'b', data: 2 }
		]);
		await until(() => hoisted.json.filter((f) => f.type === 'batch').length === 2);
		const hFrame2 = hoisted.json.filter((f) => f.type === 'batch')[1];
		expect(hFrame2.topic).toBe('room:1');
		expect(hFrame2.event).toBeUndefined();
		expect(hFrame2.events[0].topic).toBeUndefined();
		expect(hFrame2.events.map((e) => e.event)).toEqual(['a', 'b']);

		// Adding a non-batch peer falls back to per-event envelopes without batching.
		const plain = await connectRaw(server.wsUrl);
		openSockets.push(plain);
		await until(() => plain.json.length >= 1);
		plain.ws.send(JSON.stringify({ type: 'subscribe', topic: 'room:1', ref: 1 }));
		await until(() => plain.json.some((f) => f.type === 'subscribed'));
		server.platform.publishBatched([
			{ topic: 'room:1', event: 'c', data: 3 },
			{ topic: 'room:1', event: 'c', data: 4 }
		]);
		await until(() => plain.json.filter((f) => f.topic === 'room:1' && f.event === 'c').length === 2);
		expect(plain.json.some((f) => f.type === 'batch')).toBe(false);
	});

	it('stops unsubscribe-batch cleanly without sending wire-id-retire if an unsubscribe hook ends the socket', async () => {
		const hookTopics = [];
		const cap = 'test.hookclose:1';
		const codec = sharedCodec(cap);
		server = await createTestServer({
			handler: {
				unsubscribe(ws, topic) {
					hookTopics.push(topic);
					if (hookTopics.length === 1) ws.end(1000, 'hook-closed');
				}
			}
		});

		const peer = await connectRaw(server.wsUrl);
		openSockets.push(peer);
		await until(() => peer.json.length >= 1, 'welcome');

		peer.ws.send(JSON.stringify({ type: 'hello', caps: [cap, WIRE_ID_BATCH_CAP, HELLO_OK_CAP] }));
		await until(() => peer.json.some((f) => f.type === 'hello-ok'), 'hello-ok');

		peer.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['hc:1', 'hc:2'], ref: 1 }));
		await until(() => peer.json.filter((f) => f.type === 'subscribed').length === 2, 'subscribed');

		let registry;
		const available = sharedIds.sharedTopicAvailable;
		const spy = vi.spyOn(sharedIds, 'sharedTopicAvailable').mockImplementationOnce((map, ...args) => {
			registry = map;
			return available(map, ...args);
		});
		try {
			server.platform.publishWire('hc:1', 'snap', { v: 1 }, codec, { seq: false });
			server.platform.publishWire('hc:2', 'snap', { v: 2 }, codec, { seq: false });
		} finally {
			spy.mockRestore();
		}
		await until(() => peer.binary.length === 2, 'binary');
		expect(registry.size).toBe(2);

		const closedPromise = new Promise((resolve) => peer.ws.once('close', resolve));
		peer.ws.send(JSON.stringify({ type: 'unsubscribe-batch', topics: ['hc:1', 'hc:2'] }));
		await closedPromise;

		// Hook ran once, socket closed cleanly without attempting post-settle sendControl, and sharedTopics pruned to 0.
		expect(hookTopics).toEqual(['hc:1']);
		expect(peer.json.some((f) => f.type === 'wire-id-retire')).toBe(false);
		expect(registry.size).toBe(0);
	});
});

describe('Vite dev plugin surface (src/vite.js): hello-ok, unsubscribe-batch, batch.hoist:1', () => {
	let dev = null;
	const openSockets = [];

	afterEach(async () => {
		for (const s of openSockets.splice(0)) {
			try { s.ws.terminate(); } catch { /* ignore */ }
		}
		if (dev) {
			await dev.close();
			dev = null;
		}
	});

	it('coalesces hello-ok, processes unsubscribe-batch, and hoists batch frames for batch.hoist:1', async () => {
		const unsubbed = [];
		let devPlatform = null;
		dev = await bootViteDev({
			pluginOptions: { allowedOrigins: '*' },
			handler: {
				open(_ws, { platform }) { devPlatform = platform; },
				unsubscribe(_ws, topic) { unsubbed.push(topic); }
			}
		});
		const wsUrl = `ws://127.0.0.1:${dev.port}/ws`;
		const modern = await connectRaw(wsUrl);
		const legacy = await connectRaw(wsUrl);
		openSockets.push(modern, legacy);
		await until(() => modern.json.length >= 1 && legacy.json.length >= 1 && devPlatform !== null);

		modern.ws.send(JSON.stringify({
			type: 'hello',
			caps: ['batch', BATCH_HOIST_CAP, 'lease', 'wire.ingress:1', 'liveness:1', HELLO_OK_CAP]
		}));
		legacy.ws.send(JSON.stringify({
			type: 'hello',
			caps: ['batch', 'lease', 'wire.ingress:1', 'liveness:1']
		}));

		await until(() => modern.json.some((f) => f.type === 'hello-ok'));
		await until(() => legacy.json.filter((f) => ['lease-ok', 'lease', 'ingress-ok', 'liveness'].includes(f.type)).length === 4);

		const modernCtrl = modern.json.filter((f) => f.type !== 'welcome');
		expect(modernCtrl).toHaveLength(1);
		expect(modernCtrl[0]).toMatchObject({
			type: 'hello-ok',
			unsubscribeBatch: true,
			ingress: true,
			liveness: true
		});
		expect(typeof modernCtrl[0].t).toBe('number');

		// Subscribe both to room:dev and test batch.hoist:1 vs legacy batch.
		modern.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['room:dev', 'room:dev2'], ref: 1 }));
		legacy.ws.send(JSON.stringify({ type: 'subscribe', topic: 'room:dev', ref: 1 }));
		await until(() =>
			modern.json.filter((f) => f.type === 'subscribed').length === 2 &&
			legacy.json.filter((f) => f.type === 'subscribed').length === 1
		);

		devPlatform.publishBatched([
			{ topic: 'room:dev', event: 'step', data: 1 },
			{ topic: 'room:dev', event: 'step', data: 2 }
		]);
		await until(() =>
			modern.json.some((f) => f.type === 'batch') &&
			legacy.json.some((f) => f.type === 'batch')
		);
		const mh = modern.json.find((f) => f.type === 'batch');
		expect(mh.topic).toBe('room:dev');
		expect(mh.event).toBe('step');
		expect(mh.events[0].topic).toBeUndefined();
		expect(mh.events[0].event).toBeUndefined();
		const lh = legacy.json.find((f) => f.type === 'batch');
		expect(lh.topic).toBeUndefined();
		expect(lh.events[0].topic).toBe('room:dev');
		devPlatform.publishBatched(largeBatch('room:dev'));
		await expectSplit(modern, true);
		await expectSplit(legacy, false);


		// unsubscribe-batch drops both topics and fires unsubscribe hooks.
		modern.ws.send(JSON.stringify({ type: 'unsubscribe-batch', topics: ['room:dev', 'room:dev2'] }));
		await until(() => unsubbed.length === 2);
		expect(unsubbed).toEqual(['room:dev', 'room:dev2']);
	}, 20_000);
});

describe('bundled client (client-connection + client-topics) end-to-end', () => {
	let server = null;
	let activeConn = null;
	const codecsToUnregister = [];

	afterEach(async () => {
		try { activeConn?.close(); } catch { /* ignore */ }
		activeConn = null;
		for (const prefix of codecsToUnregister.splice(0)) wireCodecs.delete(prefix);
		if (server) {
			await server.close();
			server = null;
		}
	});

	it('consumes hello-ok (baseEpochMs), decodes hoisted batches, batches unsubscribes, and evicts retired wireIds', async () => {
		const cap = 'client.roam:1';
		const codec = sharedCodec(cap);
		registerWireCodec('roam:', {
			capability: cap,
			decode(payload) {
				return { event: 'snap', data: { v: payload[0] } };
			}
		});
		codecsToUnregister.push('roam:');

		server = await createTestServer({
			handler: {
				unsubscribe() {}
			}
		});

		const sentFrames = [];
		const origWS = globalThis.WebSocket;
		globalThis.WebSocket = class extends WebSocket {
			constructor(url) {
				super(url);
				const origSend = this.send.bind(this);
				this.send = (data) => {
					if (typeof data === 'string') {
						sentFrames.push(JSON.parse(data));
					}
					return origSend(data);
				};
			}
			set onmessage(fn) {
				super.onmessage = fn ? (ev) => {
					// Normalize cross-realm ArrayBuffer from Node ws inside vmForks.
					if (typeof ev.data !== 'string') {
						const view = ArrayBuffer.isView(ev.data)
							? new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength)
							: new Uint8Array(ev.data);
						fn({ data: new Uint8Array(view).buffer });
						return;
					}
					fn(ev);
				} : null;
			}
			get onmessage() {
				return super.onmessage;
			}
		};

		try {
			const conn = activeConn = withTopics(connectCore({ url: server.wsUrl }));
			await until(() => conn.baseEpochMs !== null, 'baseEpochMs from hello-ok');
			expect(typeof conn.baseEpochMs).toBe('number');

			// Verify hello advertised the new caps.
			const hello = sentFrames.find((f) => f.type === 'hello');
			expect(hello.caps).toContain(HELLO_OK_CAP);
			expect(hello.caps).toContain(WIRE_ID_BATCH_CAP);
			expect(hello.caps).toContain(BATCH_HOIST_CAP);

			// Subscribe to a topic and receive a hoisted batch frame.
			const received = [];
			const unsubA = conn.on('roam:a').subscribe((ev) => { if (ev) received.push(ev); });
			const unsubB = conn.on('roam:b').subscribe((ev) => { if (ev) received.push(ev); });
			await until(() => server.platform.subscribers('roam:a') === 1 && server.platform.subscribers('roam:b') === 1, 'roam:a & roam:b subscribed');

			server.platform.publishBatched([
				{ topic: 'roam:a', event: 'tick', data: { n: 10 } },
				{ topic: 'roam:a', event: 'tick', data: { n: 20 } }
			]);
			await until(() => received.length === 2, 'hoisted batch events');
			expect(received.map((e) => ({ topic: e.topic, event: e.event, data: e.data }))).toEqual([
				{ topic: 'roam:a', event: 'tick', data: { n: 10 } },
				{ topic: 'roam:a', event: 'tick', data: { n: 20 } }
			]);

			// Promote roam:a and roam:b to shared wire IDs so client learns them.
			let registry;
			const available = sharedIds.sharedTopicAvailable;
			const spy = vi.spyOn(sharedIds, 'sharedTopicAvailable').mockImplementationOnce((map, ...args) => {
				registry = map;
				return available(map, ...args);
			});
			try {
				server.platform.publishWire('roam:a', 'snap', { v: 7 }, codec, { seq: false });
				server.platform.publishWire('roam:b', 'snap', { v: 8 }, codec, { seq: false });
			} finally {
				spy.mockRestore();
			}
			await until(() => received.length === 4, 'shared binary events');
			expect(registry.size).toBe(2);

			// Unsubscribe both in the same microtask -> collapses to ONE unsubscribe-batch!
			unsubA();
			unsubB();
			await until(() => server.platform.subscribers('roam:a') === 0 && server.platform.subscribers('roam:b') === 0, 'roam:a & roam:b unsubscribed');
			const unsubBatchFrames = sentFrames.filter((f) => f.type === 'unsubscribe-batch');
			expect(unsubBatchFrames).toHaveLength(1);
			expect(unsubBatchFrames[0].topics).toEqual(['roam:a', 'roam:b']);
			expect(registry.size).toBe(0);

			// Close resets baseEpochMs to null.
			conn.close();
			activeConn = null;
			expect(conn.baseEpochMs).toBeNull();
		} finally {
			globalThis.WebSocket = origWS;
		}
	});

	it('falls back to individual unsubscribe frames against a legacy server without hello-ok', async () => {
		const sent = [];
		let mockSock = null;
		const origWS = globalThis.WebSocket;
		globalThis.WebSocket = class MockWS {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			constructor() {
				this.readyState = 1;
				this.bufferedAmount = 0;
				mockSock = this;
				queueMicrotask(() => this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' }));
			}
			send(data) { sent.push(JSON.parse(data)); }
			close() { this.readyState = 3; }
		};
		try {
			const conn = activeConn = withTopics(connectCore({ url: 'ws://legacy.example/ws' }));
			await until(() => sent.some((f) => f.type === 'hello'));
			// Legacy server sends welcome + lease-ok (NO hello-ok).
			mockSock.onmessage({ data: JSON.stringify({ type: 'welcome', sessionId: 'legacy-1' }) });
			mockSock.onmessage({ data: JSON.stringify({ type: 'lease-ok' }) });
			mockSock.onmessage({ data: JSON.stringify({ type: 'lease', count: 32, ttlMs: 5000 }) });

			const u1 = conn.on('t:1').subscribe(() => {});
			const u2 = conn.on('t:2').subscribe(() => {});
			await sleep(5);
			u1();
			u2();
			// Synchronous individual unsubscribe frames, never unsubscribe-batch.
			expect(sent.filter((f) => f.type === 'unsubscribe-batch')).toHaveLength(0);
			expect(sent.filter((f) => f.type === 'unsubscribe').map((f) => f.topic)).toEqual(['t:1', 't:2']);

			// Verify wire-id-batch + wire-id-retire: bind id 1, verify binary delivers, retire id 1, verify binary drops.
			const cap = 'client.evict:1';
			registerWireCodec('zone:', {
				capability: cap,
				decode(payload) { return { event: 'ping', data: payload[0] }; }
			});
			codecsToUnregister.push('zone:');
			const events = [];
			const unsub = conn.on('zone:1').subscribe((ev) => { if (ev) events.push(ev); });
			mockSock.onmessage({
				data: JSON.stringify({
					type: 'wire-id-batch',
					p: 'zone:',
					m: [['1', 1], ['2', 3]],
					cap
				})
			});
			// Valid 0x03 frame with no-seq flag (0x81), topicId=1, payload=[99].
			mockSock.onmessage({ data: new Uint8Array([0x03, 0x81, 0x01, 99]).buffer });
			expect(events).toHaveLength(1);
			expect(events[0].data).toBe(99);

			// Retire id 1 -> evicted from frames.wireIds, so another binary frame for id 1 is ignored.
			mockSock.onmessage({ data: JSON.stringify({ type: 'wire-id-retire', ids: [1] }) });
			mockSock.onmessage({ data: new Uint8Array([0x03, 0x81, 0x01, 100]).buffer });
			expect(events).toHaveLength(1);

			// Also verify wire-id-batch.r retires id 3.
			mockSock.onmessage({
				data: JSON.stringify({
					type: 'wire-id-batch',
					p: 'zone:',
					m: [['4', 5]],
					r: [3],
					cap
				})
			});
			mockSock.onmessage({ data: new Uint8Array([0x03, 0x81, 0x03, 101]).buffer });
			expect(events).toHaveLength(1);

			// wire-id-batch applies `r` BEFORE `m` and rejects non-positive / non-safe-integer IDs.
			const reboundEvents = [];
			const unsubRebound = conn.on('zone:rebound').subscribe((ev) => { if (ev) reboundEvents.push(ev); });
			mockSock.onmessage({
				data: JSON.stringify({
					type: 'wire-id-batch',
					p: 'zone:',
					r: [1, 0, -5, 1.5, null],
					m: [['rebound', 1], ['bad0', 0], ['badNeg', -2], ['badFloat', 2.5], ['short']],
					cap
				})
			});
			// ID 1 was evicted first and rebound immediately, so binary frame for id=1 delivers to zone:rebound.
			mockSock.onmessage({ data: new Uint8Array([0x03, 0x81, 0x01, 77]).buffer });
			expect(reboundEvents).toHaveLength(1);
			expect(reboundEvents[0].data).toBe(77);
			// Invalid retire IDs do not disturb valid id=1.
			mockSock.onmessage({ data: JSON.stringify({ type: 'wire-id-retire', ids: [0, -1, 1.5, '1'] }) });
			mockSock.onmessage({ data: new Uint8Array([0x03, 0x81, 0x01, 78]).buffer });
			expect(reboundEvents).toHaveLength(2);

			// Non-string hoisted batch `event` is ignored (never dispatched as a valid event).
			mockSock.onmessage({
				data: JSON.stringify({
					type: 'batch',
					topic: 'zone:rebound',
					event: 123,
					events: [{ data: 'bad' }]
				})
			});
			expect(reboundEvents).toHaveLength(2);

			// Malformed non-object hello-ok.lease must NOT re-apply a stale frames.lease window.
			await sleep(5); // flush prior pending subscribe microtasks
			mockSock.onmessage({
				data: JSON.stringify({
					type: 'hello-ok',
					t: Date.now(),
					unsubscribeBatch: true,
					lease: { count: 1, ttlMs: 60000 }
				})
			});
			const subsBefore = sent.filter((f) => f.type === 'subscribe').length;
			const uLease1 = conn.on('lease:1').subscribe(() => {});
			await sleep(5);
			const uLease2 = conn.on('lease:2').subscribe(() => {});
			await sleep(5);
			expect(sent.filter((f) => f.type === 'subscribe').length).toBe(subsBefore + 1);
			// Malformed lease: true must NOT drain queued lease:2!
			mockSock.onmessage({
				data: JSON.stringify({
					type: 'hello-ok',
					t: Date.now(),
					lease: true
				})
			});
			await sleep(5);
			expect(sent.filter((f) => f.type === 'subscribe').length).toBe(subsBefore + 1);
			// A valid lease frame DOES drain queued lease:2.
			mockSock.onmessage({ data: JSON.stringify({ type: 'lease', count: 10, ttlMs: 5000 }) });
			await sleep(5);
			expect(sent.filter((f) => f.type === 'subscribe').length).toBe(subsBefore + 2);

			uLease1();
			uLease2();
			unsubRebound();
			unsub();
			conn.close();
			activeConn = null;
		} finally {
			globalThis.WebSocket = origWS;
		}
	});
});

describeUWS('production built handler.js surface (Worker): hello-ok, unsubscribe-batch, wire-id-batch, batch.hoist:1', () => {
	const PROD_WORKER = `
const { workerData } = require('node:worker_threads');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
	const { buildDir, port, control, cap } = workerData;
	const mod = (rel) => import(pathToFileURL(path.join(buildDir, rel)).href);
	const handler = await mod('handler.js');
	const { platform } = await mod('handler/platform.js');
	const { sharedTopics, wsConnections } = await mod('handler/state.js');
	const { registerWireCodec } = await mod('handler/codec-registry.js');

	const codec = {
		capability: cap,
		schemaVersion: 1,
		shared: true,
		encode: (_event, data) => new Uint8Array([Number(data?.v ?? 1) & 0xff])
	};
	registerWireCodec(codec);
	await handler.start('127.0.0.1', port);

	control.on('message', async (req) => {
		try {
			if (req.cmd === 'publishWire') {
				for (const t of req.topics) platform.publishWire(t, 'snap', { v: 42 }, codec, { seq: false });
				control.postMessage({ id: req.id, ok: true, sharedSize: sharedTopics.size });
				return;
			}
			if (req.cmd === 'publishBatched') {
				platform.publishBatched(req.messages);
				control.postMessage({ id: req.id, ok: true });
				return;
			}
			if (req.cmd === 'subscribeDirect') {
				let attached = 0;
				for (const ws of wsConnections) {
					const ud = ws.getUserData();
					const caps = ud[Symbol.for('adapter-uws.ws.caps')];
					if (caps && caps.has(req.markerCap)) {
						ws.subscribe(req.topic);
						attached++;
					}
				}
				control.postMessage({ id: req.id, ok: true, attached });
				return;
			}
			if (req.cmd === 'sharedSize') {
				control.postMessage({ id: req.id, ok: true, sharedSize: sharedTopics.size });
				return;
			}
			if (req.cmd === 'stop') {
				try { await handler.shutdown(); } finally { handler.forceCloseApp(); }
				control.postMessage({ id: req.id, ok: true });
				control.close();
				return;
			}
		} catch (err) {
			control.postMessage({ id: req.id, ok: false, error: String(err?.stack || err) });
		}
	});
	control.postMessage({ ready: true });
})().catch((err) => {
	workerData.control.postMessage({ ready: false, error: String(err?.stack || err) });
});
`;

	let worker = null;
	let stopWorker = null;
	const openSockets = [];

	afterEach(async () => {
		for (const s of openSockets.splice(0)) {
			try { s.ws.terminate(); } catch { /* ignore */ }
		}
		// An assertion can interrupt the test while the native listener is live.
		// Its poll handle belongs to the worker and must close there first.
		try {
			if (stopWorker) await stopWorker();
		} finally {
			stopWorker = null;
			if (worker) await worker.terminate();
			worker = null;
		}
	});

	it('delivers hello-ok, wire-id-batch, wire-id-retire, unsubscribe-batch, and hoisted batches on real uWS', async () => {
		expect(buildFixtureOnce(), 'fixture build must succeed').toBe(true);
		const listenPort = await freePort();
		const { port1, port2 } = new MessageChannel();
		const cap = 'prod.wire.batch:1';

		const ready = new Promise((resolve, reject) => {
			port1.once('message', (msg) => {
				if (msg.ready) resolve();
				else reject(new Error(msg.error || 'worker boot failed'));
			});
		});

		worker = new Worker(PROD_WORKER, {
			eval: true,
			workerData: { buildDir, port: listenPort, control: port2, cap },
			transferList: [port2]
		});
		await ready;

		let reqId = 0;
		const rpc = (payload) => new Promise((resolve, reject) => {
			const id = ++reqId;
			const onMsg = (msg) => {
				if (msg.id !== id) return;
				port1.off('message', onMsg);
				if (msg.ok) resolve(msg);
				else reject(new Error(msg.error));
			};
			port1.on('message', onMsg);
			port1.postMessage({ id, ...payload });
		});

		stopWorker = () => rpc({ cmd: 'stop' });
		const wsUrl = `ws://127.0.0.1:${listenPort}/ws`;
		const c1 = await connectRaw(wsUrl);
		const c2 = await connectRaw(wsUrl);
		openSockets.push(c1, c2);
		await until(() => c1.json.length >= 1 && c2.json.length >= 1);

		// c1 negotiates all new caps; c2 stays legacy.
		c1.ws.send(JSON.stringify({
			type: 'hello',
			caps: ['batch', BATCH_HOIST_CAP, 'lease', 'wire.ingress:1', 'liveness:1', HELLO_OK_CAP, WIRE_ID_BATCH_CAP, cap]
		}));
		c2.ws.send(JSON.stringify({
			type: 'hello',
			caps: ['batch', 'lease', 'wire.ingress:1', 'liveness:1', cap]
		}));

		await until(() => c1.json.some((f) => f.type === 'hello-ok'));
		await until(() => c2.json.filter((f) => ['lease-ok', 'lease', 'ingress-ok', 'liveness'].includes(f.type)).length === 4);

		expect(c1.json.filter((f) => f.type === 'hello-ok')).toHaveLength(1);
		expect(c1.json.some((f) => f.type === 'lease-ok')).toBe(false);

		// Mixed batch.hoist:1 (c1) + legacy batch (c2) on publishBatched.
		c1.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['prod:1', 'prod:2'], ref: 1 }));
		c2.ws.send(JSON.stringify({ type: 'subscribe', topic: 'prod:1', ref: 1 }));
		await until(() =>
			c1.json.filter((f) => f.type === 'subscribed').length === 2 &&
			c2.json.filter((f) => f.type === 'subscribed').length === 1
		);

		await rpc({
			cmd: 'publishBatched',
			messages: [
				{ topic: 'prod:1', event: 'upd', data: 1 },
				{ topic: 'prod:1', event: 'upd', data: 2 }
			]
		});
		await until(() => c1.json.some((f) => f.type === 'batch') && c2.json.some((f) => f.type === 'batch'));
		const b1 = c1.json.find((f) => f.type === 'batch');
		const b2 = c2.json.find((f) => f.type === 'batch');
		expect(b1.topic).toBe('prod:1');
		expect(b1.event).toBe('upd');
		expect(b1.events[0].topic).toBeUndefined();
		expect(b2.topic).toBeUndefined();
		expect(b2.events[0].topic).toBe('prod:1');
		await rpc({ cmd: 'publishBatched', messages: largeBatch('prod:1') });
		await expectSplit(c1, true);
		await expectSplit(c2, false);


		// Shared wire-id promotion + wire-id-batch + unsubscribe-batch + eager pruning.
		const promoted = await rpc({ cmd: 'publishWire', topics: ['prod:1', 'prod:2'] });
		expect(promoted.sharedSize).toBe(2);
		await until(() => c1.binary.length >= 2);
		expect(parseBinaryFrame(c1.binary[0]).topicId).toBeGreaterThanOrEqual(1);

		// c2 leaves prod:1, then c1 leaves both via unsubscribe-batch -> sharedTopics eagerly pruned to 0 + wire-id-retire sent!
		c2.ws.send(JSON.stringify({ type: 'unsubscribe', topic: 'prod:1' }));
		c1.ws.send(JSON.stringify({ type: 'unsubscribe-batch', topics: ['prod:1', 'prod:2'] }));
		await until(() => c1.json.some((f) => f.type === 'wire-id-retire'));
		const after = await rpc({ cmd: 'sharedSize' });
		expect(after.sharedSize).toBe(0);

		// Keep the epoch on hoisted and ordinary frames, including a raw subscription.
		const e1 = await connectRaw(wsUrl);
		const e2 = await connectRaw(wsUrl);
		const e3 = await connectRaw(wsUrl);
		openSockets.push(e1, e2, e3);
		await until(() => e1.json.length >= 1 && e2.json.length >= 1 && e3.json.length >= 1, 'mixed welcomes');
		e1.ws.send(JSON.stringify({ type: 'hello', caps: ['batch', BATCH_HOIST_CAP, HELLO_OK_CAP] }));
		e2.ws.send(JSON.stringify({ type: 'hello', caps: ['batch', HELLO_OK_CAP] }));
		e3.ws.send(JSON.stringify({ type: 'hello', caps: ['batch', 'direct.marker:1', HELLO_OK_CAP] }));
		await until(() =>
			e1.json.some((f) => f.type === 'hello-ok') &&
			e2.json.some((f) => f.type === 'hello-ok') &&
			e3.json.some((f) => f.type === 'hello-ok'),
			'mixed hello-ok'
		);
		e1.ws.send(JSON.stringify({ type: 'subscribe', topic: 'prod:mixed', ref: 1 }));
		e2.ws.send(JSON.stringify({ type: 'subscribe', topic: 'prod:mixed', ref: 1 }));
		await until(() =>
			e1.json.some((f) => f.type === 'subscribed') &&
			e2.json.some((f) => f.type === 'subscribed'),
			'mixed subscribed'
		);
		const direct = await rpc({ cmd: 'subscribeDirect', markerCap: 'direct.marker:1', topic: 'prod:mixed' });
		expect(direct.attached).toBe(1);

		await rpc({
			cmd: 'publishBatched',
			messages: [
				{ topic: 'prod:mixed', event: 'step', data: 1 },
				{ topic: 'prod:mixed', event: 'step', data: 2 }
			]
		});
		await until(() =>
			e1.json.some((f) => f.type === 'batch') &&
			e2.json.some((f) => f.type === 'batch') &&
			e3.json.some((f) => f.type === 'batch'),
			'mixed batch delivery'
		);
		const eb1 = e1.json.find((f) => f.type === 'batch');
		const eb2 = e2.json.find((f) => f.type === 'batch');
		const eb3 = e3.json.find((f) => f.type === 'batch');
		expect(eb1.topic).toBe('prod:mixed');
		expect(eb1.event).toBe('step');
		expect(typeof eb1.events[0].epoch).toBe('number');
		expect(eb2.topic).toBeUndefined();
		expect(typeof eb2.events[0].epoch).toBe('number');
		expect(eb3.topic).toBeUndefined();
		expect(eb3.events[0].topic).toBe('prod:mixed');
		expect(eb3.events[0].epoch).toBe(eb1.events[0].epoch);
	}, REAL_TEST_BUDGET_MS);
});

describe('PROTOCOL.md and protocol.schema.json registry completeness', () => {
	const protocolMd = readFileSync(new URL('../PROTOCOL.md', import.meta.url), 'utf8');
	const schema = JSON.parse(readFileSync(new URL('../protocol.schema.json', import.meta.url), 'utf8'));

	it('registers all required capabilities and ingress kinds in PROTOCOL.md', () => {
		for (const cap of [
			'cellsnap.protocol:1',
			'smooth.protocol:1',
			'hello.ok:1',
			'wire.id.batch:1',
			'batch.hoist:1'
		]) {
			expect(protocolMd).toContain(`| \`${cap}\` |`);
		}
		for (const kind of ['smooth.command:1', 'smooth.command:2', 'game:1', 'cursor.move:1', 'crdt.update:1']) {
			expect(protocolMd).toContain(`| \`${kind}\` |`);
		}
	});

	it('defines hello-ok, unsubscribe-batch, wire-id-batch, wire-id-retire, and hoisted batch in protocol.schema.json', () => {
		for (const def of ['hello-ok', 'unsubscribe-batch', 'wire-id-batch', 'wire-id-retire', 'batch-item']) {
			expect(schema.$defs[def]).toBeDefined();
		}
		expect(schema.$defs.batch.properties.topic).toEqual({ type: 'string' });
		expect(schema.$defs.batch.properties.event).toEqual({ type: 'string' });
	});
});
