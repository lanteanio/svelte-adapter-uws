// End-to-end verification of seq.epoch:1 replay generations on numbered live
// frames across the production uWebSockets.js runtime, createTestServer + the
// bundled browser client, the Vite dev middleware, and the in-memory simulator.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';
import { buildBinaryGenerationFrame, parseBinaryFrame, WIRE_BINARY_GENERATION_TAG, WIRE_BINARY_TAG } from '../src/runtime/wire.js';
import { dispatchIngressFrame } from '../src/runtime/handler/ingress.js';
import { WS_INGRESS_BINDINGS, WS_PLATFORM } from '../src/runtime/utils/ws-symbols.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { runSim } from '../src/sim.js';
import { createClusterBus } from '../src/runtime/sim-cluster.js';
import * as client from '../src/client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

/** Collect both JSON and raw binary frames from a real `ws` client. */
async function connectMixedClient(wsUrl, caps) {
	const c = await connectRealClient(wsUrl);
	const rawBinary = [];
	c.ws.on('message', (data, isBinary) => {
		if (isBinary) rawBinary.push(new Uint8Array(data));
	});
	c.rawBinary = rawBinary;
	c.waitForBinary = async (predicate, ms = 2000) => {
		const until = Date.now() + ms;
		while (true) {
			for (let i = 0; i < rawBinary.length; i++) {
				const parsed = parseBinaryFrame(rawBinary[i]);
				if (parsed && predicate(parsed, rawBinary[i])) {
					const hit = { parsed, raw: rawBinary[i] };
					rawBinary.splice(i, 1);
					return hit;
				}
			}
			if (Date.now() >= until) return null;
			await pause(5);
		}
	};
	if (caps !== null) c.send({ type: 'hello', caps });
	return c;
}

const suite = hasUWS ? describe : describe.skip;

suite('seq.epoch:1 on the production runtime', () => {
	let server;
	let platform;
	const clients = [];

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		const built = path.join(ROOT, 'test/fixture', variantOut('default'));
		({ platform } = await import(pathToFileURL(path.join(built, 'handler/platform.js')).href));
	}, 400000);

	afterAll(async () => {
		for (const c of clients) c.close();
		await server?.stop();
	});

	async function subscribeClient(caps, topic, ref) {
		const c = await connectMixedClient(server.wsUrl, caps);
		clients.push(c);
		c.send({ type: 'subscribe', topic, ref });
		const ack = await c.waitFor((f) => f?.type === 'subscribed' && f.ref === ref, 2000);
		expect(ack?.parsed.topic).toBe(topic);
		return { c, ack: ack.parsed };
	}

	it('carries epoch on JSON, batch, deliverReceived, and publishGame for seq.epoch:1 peers only', async () => {
		const topic = 'gen-prod-json';
		const { c: modern, ack: modernAck } = await subscribeClient(['batch', 'seq.epoch:1'], topic, 'm1');
		const { c: legacy } = await subscribeClient(['batch'], topic, 'l1');

		// Ordinary sequenced publish stamps topicEpoch for seq.epoch:1 only.
		platform.publish(topic, 'note', { v: 1 });
		const m1 = await modern.waitFor((f) => f?.topic === topic && f.data?.v === 1, 2000);
		const l1 = await legacy.waitFor((f) => f?.topic === topic && f.data?.v === 1, 2000);
		expect(m1.parsed.seq).toBeTypeOf('number');
		expect(m1.parsed.epoch).toBe(modernAck.epoch);
		expect(l1.parsed.seq).toBe(m1.parsed.seq);
		expect('epoch' in l1.parsed).toBe(false);

		// Explicit options.epoch === 0 (falsy boundary) must still be emitted on JSON and 0x04 binary.
		platform.publish(topic, 'note', { v: 20 }, { seq: 51, epoch: 0 });
		const mZero = await modern.waitFor((f) => f?.topic === topic && f.data?.v === 20, 2000);
		const lZero = await legacy.waitFor((f) => f?.topic === topic && f.data?.v === 20, 2000);
		expect(mZero.parsed.seq).toBe(51);
		expect(mZero.parsed.epoch).toBe(0);
		expect('epoch' in lZero.parsed).toBe(false);

		// Explicit options.epoch overrides topicEpoch for seq.epoch:1 only.
		platform.publish(topic, 'note', { v: 2 }, { seq: 50, epoch: 777 });
		const m2 = await modern.waitFor((f) => f?.topic === topic && f.data?.v === 2, 2000);
		const l2 = await legacy.waitFor((f) => f?.topic === topic && f.data?.v === 2, 2000);
		expect(m2.parsed.seq).toBe(50);
		expect(m2.parsed.epoch).toBe(777);
		expect(l2.parsed.seq).toBe(50);
		expect('epoch' in l2.parsed).toBe(false);

		// Unsequenced publish omits both seq and epoch on both peers.
		platform.publish(topic, 'note', { v: 3 }, { seq: false, epoch: 777 });
		const m3 = await modern.waitFor((f) => f?.topic === topic && f.data?.v === 3, 2000);
		const l3 = await legacy.waitFor((f) => f?.topic === topic && f.data?.v === 3, 2000);
		expect('seq' in m3.parsed).toBe(false);
		expect('epoch' in m3.parsed).toBe(false);
		expect('seq' in l3.parsed).toBe(false);
		expect('epoch' in l3.parsed).toBe(false);

		// publishBatched carries epoch inside batch.events for seq.epoch:1 only.
		platform.publishBatched([
			{ topic, event: 'note', data: { v: 4 }, options: { epoch: 888 } },
			{ topic, event: 'note', data: { v: 5 }, options: { seq: false } }
		]);
		const mb = await modern.waitFor((f) => f?.type === 'batch' && f.events?.some((e) => e.data?.v === 4), 2000);
		const lb = await legacy.waitFor((f) => f?.type === 'batch' && f.events?.some((e) => e.data?.v === 4), 2000);
		expect(mb.parsed.events[0].epoch).toBe(888);
		expect('epoch' in mb.parsed.events[1]).toBe(false);
		expect('epoch' in lb.parsed.events[0]).toBe(false);

		// deliverReceived carries explicit epoch for seq.epoch:1 only.
		platform.deliverReceived(topic, 'ext', { v: 6 }, { seq: 99, epoch: 999 });
		const mExt = await modern.waitFor((f) => f?.topic === topic && f.event === 'ext', 2000);
		const lExt = await legacy.waitFor((f) => f?.topic === topic && f.event === 'ext', 2000);
		expect(mExt.parsed.seq).toBe(99);
		expect(mExt.parsed.epoch).toBe(999);
		expect(lExt.parsed.seq).toBe(99);
		expect('epoch' in lExt.parsed).toBe(false);

		// publishGame stamps topicEpoch for seq.epoch:1 only.
		const gameRes = platform.publishGame(null, topic, 'move', { dx: 1 }, 'g1');
		const mGame = await modern.waitFor((f) => f?.topic === topic && f.event === 'move', 2000);
		const lGame = await legacy.waitFor((f) => f?.topic === topic && f.event === 'move', 2000);
		expect(mGame.parsed.seq).toBe(gameRes.seq);
		expect(mGame.parsed.epoch).toBe(platform.topicEpoch(topic));
		expect(lGame.parsed.seq).toBe(gameRes.seq);
		expect('epoch' in lGame.parsed).toBe(false);

		modern.close();
		legacy.close();
	});

	it('emits 0x04 binary frames for seq.epoch:1 peers, 0x03 for legacy and unsequenced, and migrates shared cohorts on re-hello', async () => {
		const sharedTopic = 'gen-prod-shared-bin';
		const sharedCodec = {
			capability: 'gen.shared:1',
			schemaVersion: 1,
			shared: true,
			encode(_event, data) { return new Uint8Array([data.b & 0xff]); }
		};

		const { c: modern } = await subscribeClient(['gen.shared:1', 'seq.epoch:1'], sharedTopic, 'sm1');
		const { c: legacy } = await subscribeClient(['gen.shared:1'], sharedTopic, 'sl1');
		const { c: jsonOnly } = await subscribeClient(['seq.epoch:1'], sharedTopic, 'sj1');

		platform.publishWire(sharedTopic, 'tick', { b: 0x2a }, sharedCodec, { epoch: 4242 });
		const mBin = await modern.waitForBinary((p) => p.payload[0] === 0x2a, 2000);
		const lBin = await legacy.waitForBinary((p) => p.payload[0] === 0x2a, 2000);
		const jMsg = await jsonOnly.waitFor((f) => f?.topic === sharedTopic && f.data?.b === 0x2a, 2000);

		expect(mBin.raw[0]).toBe(WIRE_BINARY_GENERATION_TAG);
		expect(mBin.parsed.epoch).toBe(4242);
		expect(mBin.parsed.seq).toBeGreaterThanOrEqual(1);
		expect(lBin.raw[0]).toBe(WIRE_BINARY_TAG);
		expect(lBin.parsed.epoch).toBeUndefined();
		expect(jMsg.parsed.epoch).toBe(4242);

		// 0x04 binary frame with epoch === 0 (falsy boundary).
		platform.publishWire(sharedTopic, 'tick', { b: 0x2b }, sharedCodec, { epoch: 0 });
		const mBinZero = await modern.waitForBinary((p) => p.payload[0] === 0x2b, 2000);
		expect(mBinZero.raw[0]).toBe(WIRE_BINARY_GENERATION_TAG);
		expect(mBinZero.parsed.epoch).toBe(0);

		// Unsequenced wire publish stays 0x03 for BOTH peers.
		platform.publishWire(sharedTopic, 'tick', { b: 0x3b }, sharedCodec, { seq: false, epoch: 4242 });
		const mUnseq = await modern.waitForBinary((p) => p.payload[0] === 0x3b, 2000);
		const lUnseq = await legacy.waitForBinary((p) => p.payload[0] === 0x3b, 2000);
		expect(mUnseq.raw[0]).toBe(WIRE_BINARY_TAG);
		expect(mUnseq.parsed.seq).toBe(0);
		expect(lUnseq.raw[0]).toBe(WIRE_BINARY_TAG);

		// Re-sending hello with seq.epoch:1 migrates legacy from the 0x03 cohort to 0x04.
		legacy.send({ type: 'hello', caps: ['gen.shared:1', 'seq.epoch:1'] });
		await pause(40);
		platform.publishWire(sharedTopic, 'tick', { b: 0x4c }, sharedCodec, { epoch: 5151 });
		const migrated = await legacy.waitForBinary((p) => p.payload[0] === 0x4c, 2000);
		expect(migrated.raw[0]).toBe(WIRE_BINARY_GENERATION_TAG);
		expect(migrated.parsed.epoch).toBe(5151);

		// Stateful wire codec also separates 0x04 vs 0x03 per socket capability.
		const statefulTopic = 'gen-prod-stateful-bin';
		const statefulCodec = {
			capability: 'gen.stateful:1',
			schemaVersion: 2,
			state: { onAttach() { return { count: 0 }; } },
			encode(_event, data, state) {
				state.count++;
				return new Uint8Array([data.b & 0xff, state.count & 0xff]);
			}
		};
		const { c: stMod } = await subscribeClient(['gen.stateful:1', 'seq.epoch:1'], statefulTopic, 'stm1');
		const { c: stLeg } = await subscribeClient(['gen.stateful:1'], statefulTopic, 'stl1');
		platform.publishWire(statefulTopic, 'u', { b: 0x77 }, statefulCodec, { epoch: 6161 });
		const stModBin = await stMod.waitForBinary((p) => p.payload[0] === 0x77, 2000);
		const stLegBin = await stLeg.waitForBinary((p) => p.payload[0] === 0x77, 2000);
		expect(stModBin.raw[0]).toBe(WIRE_BINARY_GENERATION_TAG);
		expect(stModBin.parsed.epoch).toBe(6161);
		expect(stLegBin.raw[0]).toBe(WIRE_BINARY_TAG);
		expect(stLegBin.parsed.epoch).toBeUndefined();

		modern.close();
		legacy.close();
		jsonOnly.close();
		stMod.close();
		stLeg.close();
	});

	it('captures call-time epoch for publishes deferred during authorizeDelivery and rejects invalid epoch options', async () => {
		const topic = 'gen-prod-deferred';
		const { c: modern } = await subscribeClient(['seq.epoch:1'], topic, 'def1');
		const initialEpoch = platform.topicEpoch(topic);

		let triggered = false;
		platform.authorizeDelivery((_ws, _ctx) => {
			if (!triggered) {
				triggered = true;
				platform.publish(topic, 'deferred', { ok: true });
				platform.bumpTopicEpoch(topic);
			}
			return true;
		});
		platform.publish(topic, 'trigger', { ok: true });
		const deferredFrame = await modern.waitFor((f) => f?.topic === topic && f.event === 'deferred', 2000);
		expect(deferredFrame.parsed.epoch).toBe(initialEpoch);
		expect(platform.topicEpoch(topic)).not.toBe(initialEpoch);

		// Invalid options.epoch throws TypeError on every publish/send lane.
		const wire = { capability: 'gen.bad:1', schemaVersion: 1, encode: () => new Uint8Array([1]) };
		for (const bad of [-1, 1.5, 0x100000000, Number.NaN, '123', true]) {
			expect(() => platform.publish(topic, 'e', 1, { epoch: bad })).toThrow(TypeError);
			expect(() => platform.deliverReceived(topic, 'e', 1, { seq: 1, epoch: bad })).toThrow(TypeError);
			expect(() => platform.publishWire(topic, 'e', 1, wire, { epoch: bad })).toThrow(TypeError);
			expect(() => platform.publishWireBatch(topic, 'e', [{ data: 1 }], wire, { epoch: bad })).toThrow(TypeError);
			expect(() => platform.batch([{ topic, event: 'e', data: 1, options: { epoch: bad } }])).toThrow(TypeError);
			expect(() => platform.publishBatched([{ topic, event: 'e', data: 1, options: { epoch: bad } }])).toThrow(TypeError);
		}

		// Ingress strictly refuses 0x04 frames.
		let routed = 0;
		const ud = {
			[WS_INGRESS_BINDINGS]: new Map([[1, {
				target: null,
				state: null,
				decode: (p) => p,
				route: () => { routed++; }
			}]])
		};
		dispatchIngressFrame({}, ud, buildBinaryGenerationFrame(1, 1, 1, 17, new Uint8Array([9])), platform);
		expect(routed).toBe(0);

		modern.close();
	});
});

suite('end-to-end replay generation pairing with the bundled browser client', () => {
	let test;
	let connection;
	let replay;
	let lastSocket = null;
	const resumes = [];

	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		replay = createReplay({ size: 50 });
		test = await createTestServer({
			handler: {
				open(ws) { lastSocket = ws; },
				resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
					for (const [topic, since] of Object.entries(lastSeenSeqs)) {
						const presented = lastSeenEpochs?.[topic];
						const current = platform.topicEpoch(topic);
						const reset = presented !== undefined && presented !== current;
						resumes.push({ topic, since, presented, current, reset });
						if (reset) {
							platform.send(ws, '__replay:' + topic, 'rehydrate', { epoch: current });
						} else {
							replay.replay(ws, topic, since, platform, undefined, presented);
						}
					}
				}
			}
		});
	});

	afterEach(() => {
		resumes.length = 0;
		connection?.close();
		connection = undefined;
		delete globalThis.window;
		delete globalThis.document;
	});

	afterAll(async () => {
		await test?.close();
	});

	it('resumes live frames from the replay buffer after an outage without full reload', async () => {
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });

		const topic = 'live-resume-ok';
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 40 });
		const received = [];
		const rehydrates = [];
		const stopLive = connection.on(topic).subscribe((e) => { if (e) received.push(e); });
		const stopReplay = connection.on('__replay:' + topic).subscribe((e) => {
			if (!e) return;
			if (e.event === 'msg') received.push({ topic, event: e.data.event, data: e.data.data, seq: e.data.seq, replayed: true });
			if (e.event === 'rehydrate') rehydrates.push(e.data);
		});
		await waitFor(() => test.platform.subscribers(topic) === 1, 'subscribed');

		// Live frames carry the replay buffer's generation epoch.
		replay.publish(test.platform, topic, 'msg', 'one');
		replay.publish(test.platform, topic, 'msg', 'two');
		await waitFor(() => received.length === 2, 'live-2');
		const gen = replay.currentEpoch(topic);
		expect(received[0].epoch).toBe(gen);
		expect(received[1].epoch).toBe(gen);
		expect(test.platform.topicEpoch(topic)).toBe(gen);

		// Simulate outage while events 3 and 4 publish into the buffer.
		win.dispatchEvent(new Event('pagehide'));
		await waitFor(() => test.platform.subscribers(topic) === 0, 'offline');
		replay.publish(test.platform, topic, 'msg', 'three');
		replay.publish(test.platform, topic, 'msg', 'four');

		// Reconnect: client presents (offset: 2, epoch: gen) and replays 3 & 4 from the buffer.
		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => received.length === 4, 'replayed-4');
		expect(rehydrates).toEqual([]);
		expect(resumes).toEqual([{ topic, since: 2, presented: gen, current: gen, reset: false }]);
		expect(received.map((e) => e.data)).toEqual(['one', 'two', 'three', 'four']);

		stopLive();
		stopReplay();
	}, 15000);

	it('rehydrates on reset and fences delayed old-generation frames without discarding a valid same-generation cursor', async () => {
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });

		const topic = 'live-reset-fence';
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 40 });
		const received = [];
		const rehydrates = [];
		const stopLive = connection.on(topic).subscribe((e) => { if (e) received.push(e); });
		const stopReplay = connection.on('__replay:' + topic).subscribe((e) => {
			if (!e) return;
			if (e.event === 'msg') received.push({ topic, event: e.data.event, data: e.data.data, seq: e.data.seq, replayed: true });
			if (e.event === 'rehydrate') rehydrates.push(e.data);
		});
		await waitFor(() => test.platform.subscribers(topic) === 1, 'subscribed');

		replay.publish(test.platform, topic, 'msg', 'old-1');
		replay.publish(test.platform, topic, 'msg', 'old-2');
		await waitFor(() => received.length === 2, 'old-live');
		const oldEpoch = replay.currentEpoch(topic);

		// Outage + server-side topic reset -> new generation.
		win.dispatchEvent(new Event('pagehide'));
		await waitFor(() => test.platform.subscribers(topic) === 0, 'offline');
		replay.clearTopic(topic);
		const newEpoch = replay.currentEpoch(topic);
		expect(newEpoch).not.toBe(oldEpoch);
		expect(test.platform.topicEpoch(topic)).toBe(newEpoch);

		// Reconnect: server sees oldEpoch !== newEpoch and sends rehydrate { epoch: newEpoch }.
		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => rehydrates.length === 1 && test.platform.subscribers(topic) === 1, 'rehydrated');
		expect(rehydrates[0].epoch).toBe(newEpoch);
		expect(resumes[0].reset).toBe(true);

		// Delayed frame from the ended generation (high seq 99, oldEpoch) arrives BEFORE any valid frame.
		// It must NOT seed a new-generation cursor at seq 99.
		test.platform.publish(topic, 'msg', 'delayed-before-valid', { seq: 99, epoch: oldEpoch });
		await waitFor(() => received.some((e) => e.data === 'delayed-before-valid'), 'delayed-1');

		// A delayed un-epoched frame arriving IMMEDIATELY after rehydrate (before any new-generation frame)
		// must ALSO be fenced so it cannot seed (seq: 120, epoch: newEpoch).
		lastSocket.send(JSON.stringify({ topic, event: 'msg', data: 'unepoched-before-valid', seq: 120 }));
		await waitFor(() => received.some((e) => e.data === 'unepoched-before-valid'), 'unepoched-before-valid');

		// Publish a genuine new-generation live frame (seq 1, newEpoch).
		replay.publish(test.platform, topic, 'msg', 'new-1');
		await waitFor(() => received.some((e) => e.data === 'new-1'), 'new-1');

		// Another delayed old-generation frame (seq 100, oldEpoch) arrives AFTER the valid cursor.
		// It must be fenced WITHOUT discarding the valid (seq: 1, epoch: newEpoch) cursor.
		test.platform.publish(topic, 'msg', 'delayed-after-valid', { seq: 100, epoch: oldEpoch });
		await waitFor(() => received.some((e) => e.data === 'delayed-after-valid'), 'delayed-2');

		// An un-epoched frame from an older rolling node must NOT overwrite an epoch-verified cursor.
		lastSocket.send(JSON.stringify({ topic, event: 'msg', data: 'legacy-unepoched', seq: 150 }));
		await waitFor(() => received.some((e) => e.data === 'legacy-unepoched'), 'legacy-unepoched');

		// Second outage: publish new-2 into buffer, reconnect -> must present (offset: 1, epoch: newEpoch)
		// and resume cleanly from the buffer (not offset 99/100/150, not rehydrate).
		resumes.length = 0;
		win.dispatchEvent(new Event('pagehide'));
		await waitFor(() => test.platform.subscribers(topic) === 0, 'offline-2');
		replay.publish(test.platform, topic, 'msg', 'new-2');

		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => received.some((e) => e.data === 'new-2' && e.replayed), 'resumed-new-2');
		expect(resumes).toEqual([{ topic, since: 1, presented: newEpoch, current: newEpoch, reset: false }]);
		expect(rehydrates.length).toBe(1);

		stopLive();
		stopReplay();
	}, 15000);

	it('fences a delayed old-generation frame after cold subscribed without hijacking the active epoch', async () => {
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });

		const topic = 'cold-sub-fence';
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 40 });
		const received = [];
		const stopLive = connection.on(topic).subscribe((e) => { if (e) received.push(e); });
		const stopReplay = connection.on('__replay:' + topic).subscribe((e) => {
			if (e?.event === 'msg') received.push({ topic, event: e.data.event, data: e.data.data, seq: e.data.seq, replayed: true });
		});
		await waitFor(() => test.platform.subscribers(topic) === 1, 'subscribed');

		const activeEpoch = test.platform.topicEpoch(topic);
		const foreignEpoch = (activeEpoch ^ 0x5555) >>> 0;

		// Delayed frame from a foreign/ended generation arrives immediately after cold subscribed.
		test.platform.publish(topic, 'msg', 'stale-cold', { seq: 99, epoch: foreignEpoch });
		await waitFor(() => received.some((e) => e.data === 'stale-cold'), 'stale-cold');

		// Genuine active-generation live frame arrives next and must NOT be fenced out.
		replay.publish(test.platform, topic, 'msg', 'active-1');
		await waitFor(() => received.some((e) => e.data === 'active-1'), 'active-1');
		expect(replay.currentEpoch(topic)).toBe(activeEpoch);

		// Outage + second message -> reconnect must resume from (offset: 1, epoch: activeEpoch).
		resumes.length = 0;
		win.dispatchEvent(new Event('pagehide'));
		await waitFor(() => test.platform.subscribers(topic) === 0, 'offline');
		replay.publish(test.platform, topic, 'msg', 'active-2');

		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => received.some((e) => e.data === 'active-2' && e.replayed), 'resumed-active-2');
		expect(resumes).toEqual([{ topic, since: 1, presented: activeEpoch, current: activeEpoch, reset: false }]);

		stopLive();
		stopReplay();
	}, 15000);

	it('does not mix a pending un-epoched high seq with a later epoched lower seq before subscribed ack', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let releaseSub = null;
		let subCount = 0;
		let reconnSock = null;
		const seenResumes = [];
		const delayedServer = await createTestServer({
			handler: {
				open(ws) { reconnSock = ws; },
				async subscribe(ws, topic, { platform }) {
					subCount++;
					if (subCount === 2) {
						// Delay the second subscribed ack so live frames arrive while recovery is pending.
						await new Promise((resolve) => { releaseSub = () => { resolve(); }; });
					}
					return true;
				},
				resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
					for (const [t, since] of Object.entries(lastSeenSeqs)) {
						seenResumes.push({ topic: t, since, epoch: lastSeenEpochs?.[t] });
					}
				}
			}
		});
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });
		let conn;
		try {
			const topic = 'pending-atomic-pair';
			const e1 = delayedServer.platform.topicEpoch(topic);
			conn = client.connect({ url: delayedServer.wsUrl, reconnectInterval: 40 });
			const got = [];
			const stop = conn.on(topic).subscribe((e) => { if (e) got.push(e); });
			await waitFor(() => delayedServer.platform.subscribers(topic) === 1, 'sub-1');

			// First frame is un-epoched (simulating rolling upgrade from an older server that never sent epoch yet).
			let srvSock = null;
			delayedServer.platform.forEachSubscriber(topic, (ws) => { srvSock = ws; });
			srvSock.send(JSON.stringify({ topic, event: 'm', data: 'legacy-1', seq: 5 }));
			await waitFor(() => got.some((e) => e.data === 'legacy-1'), 'legacy-1');

			// Outage + reconnect to a restarted server generation; subscribe hook holds the ack open.
			win.dispatchEvent(new Event('pagehide'));
			await waitFor(() => delayedServer.platform.subscribers(topic) === 0, 'offline-1');
			const e2 = delayedServer.platform.bumpTopicEpoch(topic);
			win.dispatchEvent(new Event('pageshow'));
			await waitFor(() => releaseSub !== null, 'holding-sub-2');

			// Deliver onto the reconnected socket:
			// 1. rehydrate { epoch: e2 }
			// 2. un-epoched high seq: 99
			// 3. genuine epoched lower seq: 1, epoch: e2
			// Then release subscribed { epoch: e2 }.
			reconnSock.send(JSON.stringify({ topic: '__replay:' + topic, event: 'rehydrate', data: { epoch: e2 } }));
			reconnSock.send(JSON.stringify({ topic, event: 'm', data: 'unepoched-99', seq: 99 }));
			reconnSock.send(JSON.stringify({ topic, event: 'm', data: 'epoched-1', seq: 1, epoch: e2 }));
			await waitFor(() => got.some((e) => e.data === 'epoched-1'), 'epoched-1');
			releaseSub();
			await waitFor(() => delayedServer.platform.subscribers(topic) === 1, 'sub-2-done');

			// Second reconnect must present (since: 1, epoch: e2), NEVER (since: 99, epoch: e2).
			seenResumes.length = 0;
			win.dispatchEvent(new Event('pagehide'));
			await waitFor(() => delayedServer.platform.subscribers(topic) === 0, 'offline-2');
			win.dispatchEvent(new Event('pageshow'));
			await waitFor(() => seenResumes.length === 1, 'second-resume');
			expect(seenResumes[0]).toEqual({ topic, since: 1, epoch: e2 });
			expect(e2).not.toBe(e1);
			stop();
		} finally {
			conn?.close();
			await delayedServer.close();
		}
	}, 15000);

	it('does not commit an un-epoched frame arriving between rehydrate and subscribed when no epoched frame intervened', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let releaseSub = null;
		let subCount = 0;
		let reconnSock = null;
		const seenResumes = [];
		const delayedServer = await createTestServer({
			handler: {
				open(ws) { reconnSock = ws; },
				async subscribe() {
					subCount++;
					if (subCount === 2) await new Promise((resolve) => { releaseSub = resolve; });
					return true;
				},
				resume(_ws, { lastSeenSeqs, lastSeenEpochs }) {
					for (const [t, since] of Object.entries(lastSeenSeqs)) {
						seenResumes.push({ topic: t, since, epoch: lastSeenEpochs?.[t] });
					}
				}
			}
		});
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });
		let conn;
		try {
			const topic = 'pending-rehydrate-unepoched';
			conn = client.connect({ url: delayedServer.wsUrl, reconnectInterval: 40 });
			const got = [];
			const stop = conn.on(topic).subscribe((e) => { if (e) got.push(e); });
			await waitFor(() => delayedServer.platform.subscribers(topic) === 1, 'sub-1');

			// Seed an un-epoched cursor from an older node.
			reconnSock.send(JSON.stringify({ topic, event: 'm', data: 'legacy-1', seq: 5 }));
			await waitFor(() => got.some((e) => e.data === 'legacy-1'), 'legacy-1');

			// Reconnect to a restarted server generation; hold subscribe ack open.
			win.dispatchEvent(new Event('pagehide'));
			await waitFor(() => delayedServer.platform.subscribers(topic) === 0, 'offline-1');
			const e2 = delayedServer.platform.bumpTopicEpoch(topic);
			win.dispatchEvent(new Event('pageshow'));
			await waitFor(() => releaseSub !== null, 'holding-sub-2');

			// Send rehydrate { epoch: e2 } + delayed un-epoched seq 99, with NO epoched frame before subscribed.
			reconnSock.send(JSON.stringify({ topic: '__replay:' + topic, event: 'rehydrate', data: { epoch: e2 } }));
			reconnSock.send(JSON.stringify({ topic, event: 'm', data: 'unepoched-99', seq: 99 }));
			await waitFor(() => got.some((e) => e.data === 'unepoched-99'), 'unepoched-99');
			releaseSub();
			await waitFor(() => delayedServer.platform.subscribers(topic) === 1, 'sub-2-done');

			// Next reconnect must NOT present offset 99 under e2 (no recover entry at all).
			seenResumes.length = 0;
			win.dispatchEvent(new Event('pagehide'));
			await waitFor(() => delayedServer.platform.subscribers(topic) === 0, 'offline-2');
			win.dispatchEvent(new Event('pageshow'));
			await waitFor(() => delayedServer.platform.subscribers(topic) === 1, 'sub-3-done');
			await pause(40);
			expect(seenResumes).toEqual([]);
			stop();
		} finally {
			conn?.close();
			await delayedServer.close();
		}
	}, 15000);

	it('keeps vacant replay.replay() aligned with cold subscribed and avoids _topicEpochs churn across 4200 healthy topics', async () => {
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });

		const topic = 'vacant-replay-align';
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 40 });
		const received = [];
		const stopLive = connection.on(topic).subscribe((e) => { if (e) received.push(e); });
		const stopReplay = connection.on('__replay:' + topic).subscribe((e) => {
			if (e?.event === 'msg') received.push({ topic, event: e.data.event, data: e.data.data, seq: e.data.seq, replayed: true });
		});
		await waitFor(() => test.platform.subscribers(topic) === 1, 'subscribed');

		const initialEpoch = test.platform.topicEpoch(topic);
		// Invoke replay.replay() while topic is still vacant (mirroring onReplay(topic, { since: 0 })).
		replay.replay(lastSocket, topic, 0, test.platform, 'req-vacant', initialEpoch);
		expect(test.platform.topicEpoch(topic)).toBe(initialEpoch);

		// First publish must keep initialEpoch so the cold-subscribed client accepts it.
		replay.publish(test.platform, topic, 'msg', 'first');
		await waitFor(() => received.some((e) => e.data === 'first'), 'first');
		expect(replay.currentEpoch(topic)).toBe(initialEpoch);

		// Churn 4200 healthy (non-reset) topics through a separate replay buffer on the same platform.
		const wideReplay = createReplay({ size: 2, maxTopics: 4500 });
		for (let i = 0; i < 4200; i++) wideReplay.publish(test.platform, 'healthy-topic-' + i, 'm', i);
		expect(test.platform.topicEpoch(topic)).toBe(initialEpoch);

		// Outage + publish second -> must still resume cleanly from buffer under initialEpoch.
		resumes.length = 0;
		win.dispatchEvent(new Event('pagehide'));
		await waitFor(() => test.platform.subscribers(topic) === 0, 'offline');
		replay.publish(test.platform, topic, 'msg', 'second');
		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => received.some((e) => e.data === 'second' && e.replayed), 'resumed-second');
		expect(resumes).toEqual([{ topic, since: 1, presented: initialEpoch, current: initialEpoch, reset: false }]);

		stopLive();
		stopReplay();
	}, 15000);
});

describe('seq.epoch:1 parity on Vite dev middleware and deterministic simulator', () => {
	let httpServer = null;
	const sockets = [];

	afterEach(async () => {
		for (const ws of sockets.splice(0)) { try { ws.terminate(); } catch { /* ignore */ } }
		if (httpServer) {
			await new Promise((resolve) => httpServer.close(resolve));
			httpServer = null;
		}
	});

	it('mirrors epoch stamping, createReplay sync, and validation in Vite dev', async () => {
		const mod = await import('../src/vite.js');
		const plugin = mod.default({ allowedOrigins: '*', handler: '/virtual-gen-handler' });
		httpServer = createServer();
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		const port = httpServer.address().port;

		const opened = [];
		let devPlatform = null;
		const loaded = {
			open(ws, ctx) {
				opened.push(ws);
				if (ctx?.platform) devPlatform = ctx.platform;
			}
		};
		await plugin.configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return { default: loaded, ...loaded }; }
		});

		const wsUrl = `ws://127.0.0.1:${port}/ws`;
		const modern = await connectMixedClient(wsUrl, ['gen.dev:1', 'seq.epoch:1']);
		const legacy = await connectMixedClient(wsUrl, ['gen.dev:1']);
		sockets.push(modern.ws, legacy.ws);

		modern.send({ type: 'subscribe', topic: 'dev-gen', ref: 1 });
		legacy.send({ type: 'subscribe', topic: 'dev-gen', ref: 2 });
		await modern.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000);
		await legacy.waitFor((f) => f?.type === 'subscribed' && f.ref === 2, 2000);

		const platform = devPlatform ?? opened[0][WS_PLATFORM];
		const replay = createReplay({ size: 10 });
		replay.publish(platform, 'dev-gen', 'note', 'x');
		expect(platform.topicEpoch('dev-gen')).toBe(replay.currentEpoch('dev-gen'));

		// deliverReceived stamps epoch for seq.epoch:1 only.
		platform.deliverReceived('dev-gen', 'ext', { v: 1 }, { seq: 11, epoch: 333 });
		const dm = await modern.waitFor((f) => f?.event === 'ext', 2000);
		const dl = await legacy.waitFor((f) => f?.event === 'ext', 2000);
		expect(dm.parsed.epoch).toBe(333);
		expect('epoch' in dl.parsed).toBe(false);

		// send and sendWire stamp epoch / 0x04 for seq.epoch:1 only.
		platform.send(opened[0], 'dev-gen', 'direct', { v: 2 }, { seq: 12, epoch: 444 });
		platform.send(opened[1], 'dev-gen', 'direct', { v: 2 }, { seq: 12, epoch: 444 });
		const sm = await modern.waitFor((f) => f?.event === 'direct', 2000);
		const sl = await legacy.waitFor((f) => f?.event === 'direct', 2000);
		expect(sm.parsed.epoch).toBe(444);
		expect('epoch' in sl.parsed).toBe(false);

		const wire = { capability: 'gen.dev:1', schemaVersion: 1, encode: (_e, d) => new Uint8Array([d.b]) };
		platform.sendWire(opened[0], 'dev-gen', 'bin', { b: 0x55 }, wire, { seq: 13, epoch: 555 });
		platform.sendWire(opened[1], 'dev-gen', 'bin', { b: 0x55 }, wire, { seq: 13, epoch: 555 });
		// Vite dev degrades wire sends to JSON envelopes while preserving seq + epoch negotiation.
		const bm = await modern.waitFor((f) => f?.event === 'bin' && f.data?.b === 0x55, 2000);
		const bl = await legacy.waitFor((f) => f?.event === 'bin' && f.data?.b === 0x55, 2000);
		expect(bm.parsed.seq).toBe(13);
		expect(bm.parsed.epoch).toBe(555);
		expect(bl.parsed.seq).toBe(13);
		expect('epoch' in bl.parsed).toBe(false);

		// Invalid options.epoch throws TypeError in dev too.
		expect(() => platform.publish('dev-gen', 'e', 1, { epoch: -5 })).toThrow(TypeError);
		expect(() => platform.deliverReceived('dev-gen', 'e', 1, { seq: 1, epoch: 0x100000000 })).toThrow(TypeError);
	});

	it('syncs replay generations and stamps epoch per capability in runSim()', async () => {
		let checked = false;
		const replay = createReplay({ size: 20 });
		await runSim({
			seed: 42,
			scenario: async (api) => {
				const modern = api.connect({ caps: ['seq.epoch:1'] });
				const legacy = api.connect({ caps: [] });
				modern.send({ type: 'hello', caps: ['seq.epoch:1'] });
				legacy.send({ type: 'hello', caps: [] });
				modern.send({ type: 'subscribe', topic: 'sim-gen', ref: 1 });
				legacy.send({ type: 'subscribe', topic: 'sim-gen', ref: 2 });
				await api.advance(100);

				const serverPlatform = api.server.platform;
				replay.publish(serverPlatform, 'sim-gen', 'item', { n: 1 });
				await api.advance(100);
				const epoch = replay.currentEpoch('sim-gen');
				expect(serverPlatform.topicEpoch('sim-gen')).toBe(epoch);
				const mFrames = modern.json().filter((f) => f.topic === 'sim-gen' && f.event === 'item');
				const lFrames = legacy.json().filter((f) => f.topic === 'sim-gen' && f.event === 'item');
				expect(mFrames[0].epoch).toBe(epoch);
				expect('epoch' in lFrames[0]).toBe(false);

				replay.publish(serverPlatform, 'sim-gen-2', 'item', { n: 2 });
				replay.clear();
				const clearedEpoch = replay.currentEpoch('sim-gen');
				expect(serverPlatform.topicEpoch('sim-gen')).toBe(clearedEpoch);
				expect(serverPlatform.topicEpoch('sim-gen-2')).toBe(clearedEpoch);
				expect(clearedEpoch).not.toBe(epoch);
				checked = true;
			}
		});
		expect(checked).toBe(true);
	});

	it('forwards seq and epoch across sibling workers in createClusterBus()', () => {
		const delivered = [];
		const bus = createClusterBus({
			faultEngine: { plan: (payload) => [{ delayMs: 0, payload }] }
		});
		bus.register(1, () => {});
		bus.register(2, (frame) => delivered.push(frame));
		bus.post(1, {
			type: 'publish-batch',
			messages: [{ topic: 'room', envelope: '{"topic":"room","event":"m","data":1,"seq":7}', compress: false, seq: 7, epoch: 0 }]
		});
		bus.post(1, {
			type: 'publish',
			topic: 'room',
			envelope: '{"topic":"room","event":"m","data":2,"seq":8}',
			compress: false,
			seq: 8,
			epoch: 4242
		});
		return new Promise((resolve) => setTimeout(resolve, 20)).then(() => {
			expect(delivered).toEqual([
				{ kind: 'publish', topic: 'room', envelope: '{"topic":"room","event":"m","data":1,"seq":7}', compress: false, seq: 7, epoch: 0 },
				{ kind: 'publish', topic: 'room', envelope: '{"topic":"room","event":"m","data":2,"seq":8}', compress: false, seq: 8, epoch: 4242 }
			]);
		});
	});
});
