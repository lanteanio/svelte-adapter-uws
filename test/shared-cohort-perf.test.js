// Regression coverage for hot-path shared-cohort caching, empty JSON cohort
// skip when an envelope was materialized anyway, single getUserData() crossing
// in control/direct sends, and guarded assert context allocations.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { WS_CAPS, WS_STATS, WS_SHARED_COHORTS, WS_SUBSCRIPTIONS } from '../src/runtime/utils.js';
import { REPLAY_GENERATION_CAP } from '../src/runtime/replay-generation.js';
import { createTestServer } from '../src/testing.js';

const describeUWS = hasUWS ? describe : describe.skip;
const CAP = 'perf.shared:1';

function makeFakeSocket({ caps = [CAP], subs = [], sendResult = 1 } = {}) {
	const ud = {
		[WS_CAPS]: new Set(caps),
		[WS_STATS]: { messagesIn: 0, bytesIn: 0, messagesOut: 0, bytesOut: 0 },
		[WS_SUBSCRIPTIONS]: new Set(subs)
	};
	const sent = [];
	const topics = new Set(subs);
	let getUserDataCalls = 0;
	const ws = {
		sendResult,
		getUserData() {
			getUserDataCalls++;
			return ud;
		},
		send(payload, isBinary) {
			sent.push({ payload, isBinary: Boolean(isBinary) });
			return ws.sendResult;
		},
		subscribe(topic) {
			topics.add(topic);
			return true;
		},
		unsubscribe(topic) {
			topics.delete(topic);
			return true;
		},
		isSubscribed(topic) {
			return topics.has(topic);
		},
		end() {}
	};
	return {
		ws,
		ud,
		sent,
		topics,
		get getUserDataCalls() { return getUserDataCalls; },
		resetGetUserDataCalls() { getUserDataCalls = 0; },
		cohorts() { return [...topics].filter((t) => t.includes('\0')).map((t) => t.slice(t.indexOf('\0') + 1)); }
	};
}

describeUWS('shared cohort entry cache, empty JSON cohort skip, and hot-path FFI guards', () => {
	let cohort;
	let wireIds;
	let state;
	let platformMod;
	let config;
	let controlEgress;
	let egressBudget;
	let lifecycle;
	let server;
	const clients = [];

	beforeAll(async () => {
		expect(buildFixtureOnce(), 'fixture build must succeed').toBe(true);
		server = await startRealRuntime();
		const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
		const mod = (file) => import(pathToFileURL(path.join(built, file)).href);
		[cohort, wireIds, state, platformMod, config, controlEgress, egressBudget, lifecycle] = await Promise.all([
			mod('cohort.js'),
			mod('shared-wire-id.js'),
			mod('state.js'),
			mod('platform.js'),
			mod('config.js'),
			mod('control-egress.js'),
			mod('egress-budget.js'),
			mod('lifecycle.js')
		]);
	}, 400000);

	afterEach(() => {
		vi.restoreAllMocks();
		state.counters.publishOutcomeHook = null;
	});

	afterAll(async () => {
		for (const c of clients) c.close();
		await server?.stop();
	});

	it('createSharedTopicEntry caches capability and all 4 cohort topic strings', () => {
		const topic = 'world:alpha';
		const entry = cohort.createSharedTopicEntry(topic, CAP);
		const expected = cohort.cohortTopics(topic);
		expect(entry).toEqual({
			capability: CAP,
			bin: expected.bin,
			binEpoch: expected.binEpoch,
			json: expected.json,
			jsonEpoch: expected.jsonEpoch
		});
		expect(entry.bin).toBe(topic + '\0bin');
		expect(entry.binEpoch).toBe(topic + '\0bin4');
		expect(entry.json).toBe(topic + '\0json');
		expect(entry.jsonEpoch).toBe(topic + '\0json4');
	});

	it('joinSharedCohort and leaveSharedCohort accept both cached entry objects and legacy string capabilities', () => {
		const topicEntry = 'perf:entry-mode';
		const topicString = 'perf:string-mode';
		const entry = cohort.createSharedTopicEntry(topicEntry, CAP);

		const binEntry = makeFakeSocket({ caps: [CAP] });
		const binEpochEntry = makeFakeSocket({ caps: [CAP, REPLAY_GENERATION_CAP] });
		const jsonEntry = makeFakeSocket({ caps: [] });
		const jsonEpochEntry = makeFakeSocket({ caps: [REPLAY_GENERATION_CAP] });

		const binStr = makeFakeSocket({ caps: [CAP] });
		const jsonStr = makeFakeSocket({ caps: [] });

		try {
			cohort.joinSharedCohort(binEntry.ws, binEntry.ud, topicEntry, entry);
			cohort.joinSharedCohort(binEpochEntry.ws, binEpochEntry.ud, topicEntry, entry);
			cohort.joinSharedCohort(jsonEntry.ws, jsonEntry.ud, topicEntry, entry);
			cohort.joinSharedCohort(jsonEpochEntry.ws, jsonEpochEntry.ud, topicEntry, entry);

			expect(binEntry.cohorts()).toEqual(['bin']);
			expect(binEpochEntry.cohorts()).toEqual(['bin4']);
			expect(jsonEntry.cohorts()).toEqual(['json']);
			expect(jsonEpochEntry.cohorts()).toEqual(['json4']);
			expect(wireIds.sharedWireIdRefs(topicEntry)).toBe(2);
			expect(wireIds.sharedJsonCohortRefs(topicEntry)).toBe(2);

			cohort.joinSharedCohort(binStr.ws, binStr.ud, topicString, CAP);
			cohort.joinSharedCohort(jsonStr.ws, jsonStr.ud, topicString, CAP);
			expect(binStr.cohorts()).toEqual(['bin']);
			expect(jsonStr.cohorts()).toEqual(['json']);
			expect(wireIds.sharedWireIdRefs(topicString)).toBe(1);
			expect(wireIds.sharedJsonCohortRefs(topicString)).toBe(1);

			cohort.leaveSharedCohort(binEntry.ws, binEntry.ud, topicEntry, entry);
			cohort.leaveSharedCohort(binEpochEntry.ws, binEpochEntry.ud, topicEntry, entry);
			cohort.leaveSharedCohort(jsonEntry.ws, jsonEntry.ud, topicEntry, entry);
			cohort.leaveSharedCohort(jsonEpochEntry.ws, jsonEpochEntry.ud, topicEntry, entry);
			expect(binEntry.cohorts()).toEqual([]);
			expect(binEpochEntry.cohorts()).toEqual([]);
			expect(jsonEntry.cohorts()).toEqual([]);
			expect(jsonEpochEntry.cohorts()).toEqual([]);
			expect(wireIds.sharedWireIdRefs(topicEntry)).toBe(0);
			expect(wireIds.sharedJsonCohortRefs(topicEntry)).toBe(0);

			cohort.leaveSharedCohort(binStr.ws, binStr.ud, topicString);
			cohort.leaveSharedCohort(jsonStr.ws, jsonStr.ud, topicString);
			expect(binStr.cohorts()).toEqual([]);
			expect(jsonStr.cohorts()).toEqual([]);
			expect(wireIds.sharedWireIdRefs(topicString)).toBe(0);
			expect(wireIds.sharedJsonCohortRefs(topicString)).toBe(0);
		} finally {
			cohort.leaveSharedCohort(binEntry.ws, binEntry.ud, topicEntry, entry);
			cohort.leaveSharedCohort(binEpochEntry.ws, binEpochEntry.ud, topicEntry, entry);
			cohort.leaveSharedCohort(jsonEntry.ws, jsonEntry.ud, topicEntry, entry);
			cohort.leaveSharedCohort(jsonEpochEntry.ws, jsonEpochEntry.ud, topicEntry, entry);
			cohort.leaveSharedCohort(binStr.ws, binStr.ud, topicString);
			cohort.leaveSharedCohort(jsonStr.ws, jsonStr.ud, topicString);
		}
	});

	it('caches the 4-string entry in sharedTopics and skips native app.publish on empty JSON cohorts even when envelope is materialized', async () => {
		const topic = 'perf:empty-json-cohort';
		const codec = {
			capability: CAP,
			schemaVersion: 1,
			shared: true,
			encode: (_event, data) => Uint8Array.of(data.n & 0xff)
		};

		const binClient = await connectRealClient(server.wsUrl);
		clients.push(binClient);
		const binFrames = [];
		binClient.ws.on('message', (bytes, isBinary) => {
			if (!isBinary) return;
			const parsed = parseBinaryFrame(new Uint8Array(bytes));
			if (parsed) binFrames.push(parsed);
		});
		expect(await binClient.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		binClient.send({ type: 'hello', caps: [CAP] });
		binClient.send({ type: 'subscribe', topic, ref: 1 });
		expect(await binClient.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();

		const publishSpy = vi.spyOn(config.app, 'publish');
		const outcomes = [];
		state.counters.publishOutcomeHook = (delivered) => outcomes.push(delivered);

		// 1. First promotion publish: envelope was materialized before promotion walk,
		//    yet every subscriber joined the binary cohort (sharedJsonCohortRefs === 0).
		publishSpy.mockClear();
		outcomes.length = 0;
		expect(platformMod.platform.publishWire(topic, 'tick', { n: 1 }, codec, { relay: false })).toBe(true);
		const cached = state.sharedTopics.get(topic);
		expect(cached).toEqual(cohort.createSharedTopicEntry(topic, CAP));
		const firstTopics = publishSpy.mock.calls.map((c) => c[0]);
		expect(firstTopics).toContain(cached.bin);
		expect(firstTopics).not.toContain(cached.json);
		expect(firstTopics).not.toContain(cached.jsonEpoch);
		expect(outcomes).toEqual([true, false]);

		// 2. Active resume buffer forces envelope materialization: resume buffer gets
		//    the JSON envelope, binary cohort publishes, JSON app.publish is still skipped,
		//    and publishOutcomeHook(false) is still reported.
		const resumeBuf = { frames: [], overflow: false };
		const bufSet = new Set([resumeBuf]);
		state.resumeBuffers.set(topic, bufSet);
		publishSpy.mockClear();
		outcomes.length = 0;
		try {
			expect(platformMod.platform.publishWire(topic, 'tick', { n: 2 }, codec, { relay: false })).toBe(true);
		} finally {
			state.resumeBuffers.delete(topic);
		}
		expect(resumeBuf.frames).toHaveLength(1);
		expect(JSON.parse(resumeBuf.frames[0].envelope)).toMatchObject({ topic, event: 'tick', data: { n: 2 } });
		const resumeTopics = publishSpy.mock.calls.map((c) => c[0]);
		expect(resumeTopics).toContain(cached.bin);
		expect(resumeTopics).not.toContain(cached.json);
		expect(resumeTopics).not.toContain(cached.jsonEpoch);
		expect(outcomes).toEqual([true, false]);

		// 3. deliverReceived with wire (relay-receive / preparedBody path) forces envelope
		//    materialization yet still skips empty JSON cohort app.publish.
		publishSpy.mockClear();
		outcomes.length = 0;
		expect(platformMod.platform.deliverReceived(topic, 'tick', { n: 3 }, { seq: 10, wire: codec })).toBe(true);
		const deliveredTopics = publishSpy.mock.calls.map((c) => c[0]);
		expect(deliveredTopics).toContain(cached.bin);
		expect(deliveredTopics).not.toContain(cached.json);
		expect(deliveredTopics).not.toContain(cached.jsonEpoch);
		expect(outcomes).toEqual([true, false]);

		// 4. Add a second binary client advertising seq.epoch:1 (still zero JSON cohort
		//    members) + active resume buffer: BOTH bin and binEpoch publish, NEITHER
		//    json nor jsonEpoch calls app.publish, and both false outcomes fire.
		const epochBinClient = await connectRealClient(server.wsUrl);
		clients.push(epochBinClient);
		const epochBinFrames = [];
		epochBinClient.ws.on('message', (bytes, isBinary) => {
			if (!isBinary) return;
			const parsed = parseBinaryFrame(new Uint8Array(bytes));
			if (parsed) epochBinFrames.push(parsed);
		});
		expect(await epochBinClient.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		epochBinClient.send({ type: 'hello', caps: [CAP, REPLAY_GENERATION_CAP] });
		epochBinClient.send({ type: 'subscribe', topic, ref: 2 });
		expect(await epochBinClient.waitFor((f) => f?.type === 'subscribed' && f.ref === 2, 2000)).not.toBeNull();

		const resumeBuf2 = { frames: [], overflow: false };
		state.resumeBuffers.set(topic, new Set([resumeBuf2]));
		publishSpy.mockClear();
		outcomes.length = 0;
		try {
			expect(platformMod.platform.publishWire(topic, 'tick', { n: 4 }, codec, { relay: false })).toBe(true);
		} finally {
			state.resumeBuffers.delete(topic);
		}
		expect(resumeBuf2.frames).toHaveLength(1);
		const mixedEpochTopics = publishSpy.mock.calls.map((c) => c[0]);
		expect(mixedEpochTopics).toContain(cached.bin);
		expect(mixedEpochTopics).toContain(cached.binEpoch);
		expect(mixedEpochTopics).not.toContain(cached.json);
		expect(mixedEpochTopics).not.toContain(cached.jsonEpoch);
		expect(outcomes).toEqual([true, true, false, false]);

		// 5. Once a JSON-only client subscribes, app.publish DOES publish to the JSON cohort.
		const jsonClient = await connectRealClient(server.wsUrl);
		clients.push(jsonClient);
		expect(await jsonClient.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		jsonClient.send({ type: 'subscribe', topic, ref: 3 });
		expect(await jsonClient.waitFor((f) => f?.type === 'subscribed' && f.ref === 3, 2000)).not.toBeNull();

		publishSpy.mockClear();
		expect(platformMod.platform.publishWire(topic, 'tick', { n: 5 }, codec, { relay: false })).toBe(true);
		const withJsonTopics = publishSpy.mock.calls.map((c) => c[0]);
		expect(withJsonTopics).toContain(cached.json);
		expect(await jsonClient.waitFor((f) => f?.topic === topic && f?.data?.n === 5, 2000)).not.toBeNull();

		// Wait for binary deliveries to confirm end-to-end delivery.
		const deadline = Date.now() + 2000;
		while ((binFrames.length < 5 || epochBinFrames.length < 2) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(binFrames.map((f) => f.payload[0])).toEqual([1, 2, 3, 4, 5]);
		expect(epochBinFrames.map((f) => f.payload[0])).toEqual([4, 5]);
	});

	it('sendControl crosses ws.getUserData() at most once on delivery and on budget exhaustion', () => {
		const sock = makeFakeSocket();
		sock.resetGetUserDataCalls();
		expect(controlEgress.sendControl(sock.ws, '{"type":"ping"}')).toBe(controlEgress.CONTROL_DELIVERED);
		expect(sock.getUserDataCalls).toBe(1);

		// Exhaust budget with a large payload -> still at most 1 getUserData() call.
		sock.resetGetUserDataCalls();
		const huge = 'x'.repeat(5 * 1024 * 1024);
		expect(controlEgress.sendControl(sock.ws, huge)).toBe(controlEgress.CONTROL_GONE);
		expect(sock.getUserDataCalls).toBe(1);
	});

	it('direct send / walk paths reuse held userData via bumpOutUserData (1 getUserData() per socket)', () => {
		const topic = 'perf:userdata-reuse';
		const sock = makeFakeSocket({ caps: [], subs: [topic] });
		const wire = { capability: 'perf.wire:1', schemaVersion: 1, encode: () => Uint8Array.of(1) };

		sock.resetGetUserDataCalls();
		expect(platformMod.platform.sendWire(sock.ws, topic, 'ev', { ok: true }, wire)).toBe(1);
		expect(sock.getUserDataCalls).toBe(1);

		sock.resetGetUserDataCalls();
		expect(platformMod.platform.sendWireBatch(sock.ws, topic, 'ev', [{ data: { ok: true } }], wire)).toBe(1);
		expect(sock.getUserDataCalls).toBe(1);

		sock.resetGetUserDataCalls();
		const reqPromise = platformMod.platform.request(sock.ws, 'ask', { q: 1 }, { timeoutMs: 25 });
		expect(sock.getUserDataCalls).toBe(1);
		reqPromise.catch(() => {});

		// Mixed-epoch publishJsonFanout walk touches ws.getUserData() once per socket.
		const epochSock = makeFakeSocket({ caps: [REPLAY_GENERATION_CAP], subs: [topic] });
		state.wsConnections.add(sock.ws);
		state.wsConnections.add(epochSock.ws);
		state.capCounts.adjust(null, epochSock.ud[WS_CAPS]);
		try {
			sock.resetGetUserDataCalls();
			epochSock.resetGetUserDataCalls();
			const env = JSON.stringify({ topic, event: 'e', data: 1, seq: 1 });
			expect(platformMod.publishJsonFanout(topic, env, 42, false)).toBe(true);
			expect(sock.getUserDataCalls).toBe(1);
			expect(epochSock.getUserDataCalls).toBe(1);

			// signalRelayGaps walk touches ws.getUserData() once per socket.
			const resyncSock = makeFakeSocket({ caps: [lifecycle.RELAY_RESYNC_CAP], subs: [topic] });
			state.wsConnections.add(resyncSock.ws);
			state.maxSeenSeq.set(topic, 5);
			try {
				resyncSock.resetGetUserDataCalls();
				const outcomes = lifecycle.signalRelayGaps([{ topic, count: 1 }]);
				expect(outcomes.get(topic)?.signalled).toBe(1);
				expect(resyncSock.getUserDataCalls).toBe(1);
			} finally {
				state.wsConnections.delete(resyncSock.ws);
				state.maxSeenSeq.delete(topic);
			}
		} finally {
			state.capCounts.adjust(epochSock.ud[WS_CAPS], null);
			state.wsConnections.delete(sock.ws);
			state.wsConnections.delete(epochSock.ws);
		}
	});

	it('guarded assert sites still report invariant violations when triggered', () => {
		const topic = 'perf:bad-stats-shape';
		const beforeStats = platformMod.platform.assertions.get('topic.stats-shape') ?? 0;
		state.topicPublishStats.set(topic, /** @type {any} */ ({ m: 'bad', b: 0, d: 0 }));
		try {
			expect(() => egressBudget.chargePublishEgress(topic, null, 1, 0, 10, 10)).toThrow('topic.stats-shape');
			expect(platformMod.platform.assertions.get('topic.stats-shape')).toBe(beforeStats + 1);
		} finally {
			state.topicPublishStats.delete(topic);
		}

		const beforeRelayTopic = platformMod.platform.assertions.get('relay.batched-topic-type') ?? 0;
		expect(() => lifecycle.relayPublishBatched(/** @type {any} */ ([{ topic: 123, env: '{}', seq: null }]), false))
			.toThrow('relay.batched-topic-type');
		expect(platformMod.platform.assertions.get('relay.batched-topic-type')).toBe(beforeRelayTopic + 1);

		const beforeRelayEnv = platformMod.platform.assertions.get('relay.batched-env-type') ?? 0;
		expect(() => lifecycle.relayPublishBatched(/** @type {any} */ ([{ topic: 'ok', env: null, seq: null }]), false))
			.toThrow('relay.batched-env-type');
		expect(platformMod.platform.assertions.get('relay.batched-env-type')).toBe(beforeRelayEnv + 1);
	});
});

describeUWS('testing.js parity: cached cohort entries and empty JSON cohort skip', () => {
	let testServer;
	const clients = [];

	afterEach(async () => {
		for (const c of clients) c.close();
		clients.length = 0;
		await testServer?.close();
		testServer = null;
	});

	it('delivers binary frames and relay envelopes while skipping empty JSON cohorts, then delivers JSON when a JSON client joins', async () => {
		const relayed = [];
		const topic = 'testing:empty-json-cohort';
		const codec = {
			capability: CAP,
			schemaVersion: 1,
			shared: true,
			encode: (_event, data) => Uint8Array.of(data.n & 0xff)
		};

		let releaseResume;
		testServer = await createTestServer({
			__onPublish: (frame) => relayed.push(frame),
			handler: {
				async resume(_ws, ctx) {
					if (!ctx?.lastSeenSeqs || !Object.hasOwn(ctx.lastSeenSeqs, topic)) return;
					await new Promise((resolve) => { releaseResume = resolve; });
				}
			}
		});

		const binClient = await connectRealClient(testServer.wsUrl);
		clients.push(binClient);
		const binFrames = [];
		binClient.ws.on('message', (bytes, isBinary) => {
			if (!isBinary) return;
			const parsed = parseBinaryFrame(new Uint8Array(bytes));
			if (parsed) binFrames.push(parsed);
		});
		expect(await binClient.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		binClient.send({ type: 'hello', caps: [CAP] });
		binClient.send({ type: 'subscribe', topic, ref: 1 });
		expect(await binClient.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();

		// 1. First promotion publish with onPublish active (relayed === true -> env !== null, jsonRefs === 0).
		expect(testServer.platform.publishWire(topic, 'tick', { n: 11 }, codec)).toBe(true);
		expect(relayed).toHaveLength(1);
		expect(JSON.parse(relayed[0].envelope)).toMatchObject({ topic, event: 'tick', data: { n: 11 } });

		// 2. Active resume capture (resuming JSON client not yet subscribed to live cohort).
		const resumingClient = await connectRealClient(testServer.wsUrl);
		clients.push(resumingClient);
		expect(await resumingClient.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		resumingClient.send({ type: 'subscribe', topic, ref: 2, recover: { offset: 1 } });
		const waitResume = Date.now() + 2000;
		while (!releaseResume && Date.now() < waitResume) await new Promise((r) => setTimeout(r, 10));
		expect(typeof releaseResume).toBe('function');

		// Publish while resume buffer is open (env !== null, jsonRefs still 0).
		expect(testServer.platform.publishWire(topic, 'tick', { n: 12 }, codec)).toBe(true);
		releaseResume();
		expect(await resumingClient.waitFor((f) => f?.type === 'subscribed' && f.ref === 2, 2000)).not.toBeNull();
		expect(await resumingClient.waitFor((f) => f?.topic === topic && f?.data?.n === 12, 2000)).not.toBeNull();

		// 3. Now resumingClient is a live JSON cohort member (jsonRefs === 1): next shared publish delivers JSON to it and binary to binClient.
		expect(testServer.platform.publishWire(topic, 'tick', { n: 13 }, codec)).toBe(true);
		expect(await resumingClient.waitFor((f) => f?.topic === topic && f?.data?.n === 13, 2000)).not.toBeNull();

		const deadline = Date.now() + 2000;
		while (binFrames.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
		expect(binFrames.map((f) => f.payload[0])).toEqual([11, 12, 13]);
		// Binary client never received duplicate JSON envelopes.
		expect(binClient.frames.filter((f) => f?.topic === topic)).toHaveLength(0);
	});
});
