// Built-runtime verification of shared binary fan-out saturation, idle-topic
// skip, full-registry operational diagnostics, and cluster relay metadata.
// Boots the real built `test/fixture/build/handler.js` inside a Worker thread
// so parentPort relay frames and production `platform.publishWire` run live.

import { describe, it, expect, afterAll } from 'vitest';
import { Worker, MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUWS, freePort, EVAL_TIME_ENV, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { MAX_SHARED_TOPICS, SHARED_TOPICS_FULL_REPORT_INTERVAL_MS } from '../src/runtime/handler/shared-wire-id.js';
import { CONTROL_EGRESS_WINDOW_MS } from '../src/runtime/utils/byte-budget.js';
import { ADAPTER_ERROR_IDS } from '../src/runtime/error-registry.js';

const describeUWS = hasUWS ? describe : describe.skip;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const SHARED_FANOUT_TEST_BUDGET_MS = REAL_BOOT_BUDGET_MS + 30_000;

const CAP = 'real.shared:1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, timeout = 10_000, step = 15) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const v = pred();
		if (v) return v;
		if (Date.now() > deadline) throw new Error('until() timed out');
		await sleep(step);
	}
}

const WORKER_SCRIPT = `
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
	const { _resetSharedTopicsFullReport } = await mod('handler/shared-wire-id.js');
	const { setOperationalEventSink } = await mod('diagnostic.js');
	const { setRuntimeEnv, resetRuntimeEnv } = await mod('runtime.js');

	let mono = 1000;
	setRuntimeEnv({ clock: { monotonic: () => mono } });
	const diagnostics = [];
	setOperationalEventSink((record) => diagnostics.push(record));

	const codec = {
		capability: cap,
		schemaVersion: 1,
		shared: true,
		encode: (_event, data) => new Uint8Array([Number(data?.n ?? 0) & 0xff])
	};
	registerWireCodec(codec);

	await handler.start('127.0.0.1', port);

	const measureWalks = (fn) => {
		let walks = 0;
		const orig = wsConnections[Symbol.iterator].bind(wsConnections);
		wsConnections[Symbol.iterator] = function () {
			walks++;
			return orig();
		};
		try {
			fn();
		} finally {
			delete wsConnections[Symbol.iterator];
		}
		return walks;
	};

	control.on('message', async (req) => {
		try {
			if (req.cmd === 'publishIdle') {
				const walks = measureWalks(() => {
					for (let i = 0; i < req.count; i++) {
						platform.publishWire(req.prefix + i, 'snapshot', { n: i & 0xff }, codec, { seq: false });
					}
				});
				control.postMessage({
					id: req.id,
					ok: true,
					size: sharedTopics.size,
					walks,
					fullCount: diagnostics.filter((d) => d.event === 'wire.shared-topics.full').length
				});
				return;
			}
			if (req.cmd === 'churn') {
				const before = sharedTopics.size;
				for (const topic of req.topics) {
					platform.publishWire(topic, 'snapshot', { n: 1 }, codec, { seq: false, relay: false });
					if (!sharedTopics.has(topic) || sharedTopics.size > req.cap) throw Error('shared promotion failed for ' + topic);
				}
				control.postMessage({ id: req.id, ok: true, before, size: sharedTopics.size });
				return;
			}
			if (req.cmd === 'publishTopics') {
				const firstBefore = sharedTopics.keys().next().value;
				const walks = measureWalks(() => {
					for (const topic of req.topics) {
						platform.publishWire(topic, 'snapshot', { n: req.n ?? 7 }, codec, { seq: false });
					}
				});
				control.postMessage({
					id: req.id,
					ok: true,
					size: sharedTopics.size,
					walks,
					hasFirst: req.topics.length > 0 ? sharedTopics.has(req.topics[0]) : false,
					firstBefore,
					firstAfter: sharedTopics.keys().next().value
				});
				return;
			}
			if (req.cmd === 'reclaimUntil') {
				let tries = 0;
				while (!sharedTopics.has(req.topic) && tries < req.maxTries) {
					platform.publishWire(req.topic, 'snapshot', { n: req.n ?? 9 }, codec, { seq: false });
					tries++;
				}
				control.postMessage({
					id: req.id,
					ok: true,
					admitted: sharedTopics.has(req.topic),
					size: sharedTopics.size,
					tries
				});
				return;
			}
			if (req.cmd === 'advanceClock') {
				mono += req.ms;
				control.postMessage({ id: req.id, ok: true, mono });
				return;
			}
			if (req.cmd === 'diagnostics') {
				control.postMessage({
					id: req.id,
					ok: true,
					size: sharedTopics.size,
					full: diagnostics.filter((d) => d.event === 'wire.shared-topics.full')
				});
				return;
			}
			if (req.cmd === 'stop') {
				setOperationalEventSink(null);
				resetRuntimeEnv();
				_resetSharedTopicsFullReport();
				await handler.shutdown();
				handler.forceCloseApp();
				control.postMessage({ id: req.id, ok: true });
				control.close();
				return;
			}
			control.postMessage({ id: req.id, ok: false, error: 'unknown cmd: ' + req.cmd });
		} catch (err) {
			control.postMessage({ id: req.id, ok: false, error: err && err.stack ? err.stack : String(err) });
		}
	});

	control.postMessage({ type: 'ready' });
})().catch((err) => {
	workerData.control.postMessage({ type: 'boot-error', error: err && err.stack ? err.stack : String(err) });
});
`;

describeUWS('built-runtime shared binary fan-out saturation and relay', () => {
	let worker = null;
	let control = null;
	let client = null;

	afterAll(async () => {
		if (client) {
			try { client.terminate(); } catch { /* already closed */ }
			client = null;
		}
		if (control && worker) {
			try {
				await new Promise((resolve) => {
					const onMsg = (m) => {
						if (m.id === 'shutdown') { control.off('message', onMsg); resolve(); }
					};
					control.on('message', onMsg);
					control.postMessage({ id: 'shutdown', cmd: 'stop' });
					setTimeout(resolve, 5000);
				});
			} catch { /* worker already stopping */ }
			try { control.close(); } catch { /* closed */ }
			await new Promise((resolve) => {
				worker.once('exit', () => resolve());
				setTimeout(resolve, 5000);
			});
			worker = null;
			control = null;
		}
	}, 20_000);

	it('skips idle topics, caps active cohorts at 4096 with throttled warnings, and relays codec metadata', async () => {
		expect(buildFixtureOnce('default')).toBe(true);
		const port = await freePort();
		const buildDir = path.join(fixtureDir, 'build');
		const channel = new MessageChannel();
		control = channel.port1;

		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		const relayed = [];
		worker = new Worker(WORKER_SCRIPT, {
			eval: true,
			env,
			workerData: {
				totalWorkers: 2,
				role: 'io',
				workerIndex: 0,
				port,
				buildDir,
				cap: CAP,
				control: channel.port2
			},
			transferList: [channel.port2]
		});
		worker.on('message', (msg) => {
			if (msg && msg.type === 'publish-batch' && Array.isArray(msg.messages)) {
				for (const item of msg.messages) relayed.push(item);
			}
		});

		await new Promise((resolve, reject) => {
			const onBoot = (msg) => {
				if (msg?.type === 'ready') { control.off('message', onBoot); resolve(); }
				else if (msg?.type === 'boot-error') { control.off('message', onBoot); reject(new Error(msg.error)); }
			};
			control.on('message', onBoot);
			worker.once('error', reject);
		});

		let rpcId = 1;
		const rpc = (cmd, params = {}) => new Promise((resolve, reject) => {
			const id = rpcId++;
			const onReply = (msg) => {
				if (msg?.id !== id) return;
				control.off('message', onReply);
				if (msg.ok) resolve(msg);
				else reject(new Error(msg.error || 'rpc failed'));
			};
			control.on('message', onReply);
			control.postMessage({ id, cmd, ...params });
		});

		const { WebSocket } = await import('ws');
		client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const frames = { wireIds: [], json: [], binary: [], acks: [] };
		client.on('message', (data, isBinary) => {
			if (isBinary) { frames.binary.push(new Uint8Array(data)); return; }
			try {
				const obj = JSON.parse(data.toString());
				if (obj?.type === 'wire-id') frames.wireIds.push(obj);
				else if (obj?.type === 'subscribed' || obj?.type === 'subscribe-denied') frames.acks.push(obj);
				else if (obj?.topic !== undefined && obj?.event !== undefined) frames.json.push(obj);
			} catch { /* ignore */ }
		});
		await new Promise((resolve, reject) => {
			client.once('open', resolve);
			client.once('error', reject);
		});

		client.send(JSON.stringify({ type: 'hello', caps: [CAP] }));
		// Wait for a barrier subscribe ack so hello capability registration is settled.
		client.send(JSON.stringify({ type: 'subscribe', topic: 'active:0', ref: 1 }));
		await until(() => frames.acks.some((a) => a.type === 'subscribed' && a.ref === 1));

		// 1. Publishing 5,000 unsubscribed shared topics promotes 0 entries, walks 0
		// connections, emits 0 warnings, and still relays binary codec metadata.
		const idleRes = await rpc('publishIdle', { prefix: 'idle-real:', count: 5_000 });
		expect(idleRes.size).toBe(0);
		expect(idleRes.walks).toBe(0);
		expect(idleRes.fullCount).toBe(0);
		await until(() => relayed.some((m) => m.topic === 'idle-real:4999'));
		const idleRelayed = relayed.find((m) => m.topic === 'idle-real:0');
		expect(idleRelayed).toMatchObject({
			topic: 'idle-real:0',
			capability: CAP,
			event: 'snapshot',
			data: { n: 0 }
		});

		// Cycle through 50,000 distinct live memberships. Each subscribe ack
		// also fences the previous unsubscribe on this connection.
		let nextRef = 2;
		for (let i = 0; i < 50_000; i += 256) {
			// The worker uses a frozen clock. Spread the acknowledgements and
			// announcements over multiple control-frame budget windows.
			if (i % 8192 === 0) await rpc('advanceClock', { ms: CONTROL_EGRESS_WINDOW_MS });
			const topics = Array.from({ length: Math.min(256, 50_000 - i) }, (_, j) => 'churn:' + (i + j));
			frames.acks.length = 0;
			client.send(JSON.stringify({ type: 'subscribe-batch', topics, ref: nextRef++ }));
			await until(() => frames.acks.length >= topics.length, 10_000, 1);
			expect(frames.acks.every(ack => ack.type === 'subscribed')).toBe(true);
			const state = await rpc('churn', { topics, cap: MAX_SHARED_TOPICS });
			expect(state.before).toBe(0);
			expect(state.size).toBe(topics.length);
			await until(() => frames.binary.length >= topics.length, 10_000, 1);
			expect(frames.wireIds).toHaveLength(topics.length);
			frames.wireIds.length = frames.binary.length = 0;
			client.send(JSON.stringify({ type: 'unsubscribe-batch', topics }));
		}
		const fence = nextRef++;
		client.send(JSON.stringify({ type: 'subscribe', topic: 'sync:after-churn', ref: fence }));
		await until(() => frames.acks.some(ack => ack.ref === fence && ack.type === 'subscribed'));
		expect((await rpc('diagnostics')).size).toBe(0);

		// 2. Subscribe the real client to 4,096 active shared topics in 256-topic chunks.
		const activeTopics = ['active:0'];
		for (let i = 1; i < MAX_SHARED_TOPICS; i++) activeTopics.push('active:' + i);
		for (let i = 1; i < activeTopics.length; i += 256) {
			const chunk = activeTopics.slice(i, i + 256);
			const beforeAcks = frames.acks.length;
			client.send(JSON.stringify({ type: 'subscribe-batch', topics: chunk, ref: nextRef++ }));
			await until(() => frames.acks.length >= beforeAcks + chunk.length, 15_000);
		}

		// Promote all 4,096 active subscribed topics into sharedTopics in bounded chunks
		// so the client drains wire-id announces and binary frames without backpressure.
		for (let i = 0; i < activeTopics.length; i += 512) {
			const chunk = activeTopics.slice(i, i + 512);
			const res = await rpc('publishTopics', { topics: chunk, n: 5 });
			expect(res.size).toBe(Math.min(i + chunk.length, MAX_SHARED_TOPICS));
			await until(() => frames.binary.length >= i + chunk.length, 15_000);
		}

		// Existing publishes keep the cohort's position. Admission advances the scan.
		const beforeActivePublish = frames.binary.length;
		const activePublish = await rpc('publishTopics', { topics: ['active:0'], n: 37 });
		expect(activePublish).toMatchObject({
			size: MAX_SHARED_TOPICS, walks: 0, firstBefore: 'active:0', firstAfter: 'active:0'
		});
		await until(() => frames.binary.length === beforeActivePublish + 1);
		const activeWireId = frames.wireIds.find((frame) => frame.topic === 'active:0').id;
		expect(parseBinaryFrame(frames.binary.at(-1)).topicId).toBe(activeWireId);

		// 3. Subscribe and publish a 4,097th topic while all 4,096 are occupied.
		const overflowTopic = 'active:overflow';
		client.send(JSON.stringify({ type: 'subscribe', topic: overflowTopic, ref: nextRef++ }));
		await until(() => frames.acks.some((a) => a.type === 'subscribed' && a.topic === overflowTopic));

		relayed.length = 0;
		const over1 = await rpc('publishTopics', { topics: [overflowTopic], n: 42 });
		expect(over1.size).toBe(MAX_SHARED_TOPICS);
		expect(over1.hasFirst).toBe(false);
		expect(over1.walks).toBe(0);

		// Local client receives the JSON fallback envelope.
		await until(() => frames.json.some((f) => f.topic === overflowTopic && f.data?.n === 42));

		// Sibling workers still receive binary codec metadata over parentPort relay.
		await until(() => relayed.some((m) => m.topic === overflowTopic));
		const overRelayed = relayed.find((m) => m.topic === overflowTopic);
		expect(overRelayed).toMatchObject({
			topic: overflowTopic,
			capability: CAP,
			event: 'snapshot',
			data: { n: 42 }
		});

		// Full-registry diagnostic fires once, suppresses repeats inside 60 s,
		// and re-emits after 60 s with the suppressed repeat count.
		await rpc('publishTopics', { topics: [overflowTopic], n: 43 });
		let diag = await rpc('diagnostics');
		expect(diag.full).toHaveLength(1);
		expect(diag.full[0]).toMatchObject({
			source: 'svelte-adapter-uws',
			component: 'runtime.wire',
			event: 'wire.shared-topics.full',
			severity: 'warn',
			dataClass: 'operational',
			attributes: {
				errorId: ADAPTER_ERROR_IDS.SHARED_TOPICS_FULL,
				limit: MAX_SHARED_TOPICS,
				active: MAX_SHARED_TOPICS,
				suppressed: 0
			}
		});

		await rpc('advanceClock', { ms: SHARED_TOPICS_FULL_REPORT_INTERVAL_MS });
		await rpc('publishTopics', { topics: [overflowTopic], n: 44 });
		diag = await rpc('diagnostics');
		expect(diag.full).toHaveLength(2);
		expect(diag.full[1].attributes.suppressed).toBe(1);

		// 4. Unsubscribing one active topic lets the overflow topic reclaim its slot and upgrade to binary.
		client.send(JSON.stringify({ type: 'unsubscribe', topic: 'active:0' }));
		client.send(JSON.stringify({ type: 'subscribe', topic: 'sync:after-unsub', ref: nextRef++ }));
		await until(() => frames.acks.some((a) => a.type === 'subscribed' && a.topic === 'sync:after-unsub'));

		const reclaimed = await rpc('reclaimUntil', {
			topic: overflowTopic,
			n: 99,
			maxTries: MAX_SHARED_TOPICS
		});
		expect(reclaimed.admitted).toBe(true);
		expect(reclaimed.size).toBe(MAX_SHARED_TOPICS);

		await until(() => frames.wireIds.some((w) => w.topic === overflowTopic));
		const overflowWireId = frames.wireIds.find((w) => w.topic === overflowTopic).id;
		await until(() => frames.binary.some((buf) => parseBinaryFrame(buf).topicId === overflowWireId));

		// Close client cleanly before afterAll shuts down the worker App.
		client.terminate();
		client = null;
	}, SHARED_FANOUT_TEST_BUDGET_MS);
});
