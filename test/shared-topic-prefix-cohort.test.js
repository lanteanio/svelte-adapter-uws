// Prefix-registered shared-topic cohort enrollment.
//
// When a stateless `shared: true` wire codec declares `sharedPrefix` /
// `sharedPrefixes` or is registered via `platform.registerWireCodec(prefix, wire)`,
// subscribing to a matching topic joins its binary/JSON cohort immediately in O(1)
// so the VERY FIRST `publishWire` to a newly activated topic performs ZERO
// `wsConnections` walks. Existing saturation bounds (`MAX_SHARED_TOPICS = 4096`,
// `wire.shared-topics.full`), post-subscribe registration fallback, and `hello`
// cohort upgrades remain intact across both `createTestServer` and the real built
// production runtime.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { Worker, MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sharedIds from '../src/runtime/handler/shared-wire-id.js';
import {
	MAX_SHARED_TOPIC_PREFIXES,
	registerSharedTopicPrefix,
	registerSharedCodecPrefixes,
	matchSharedTopicPrefix
} from '../src/runtime/handler/state.js';
import {
	createCellWireCodec,
	decodeCell,
	CELL_CAPABILITY,
	CELL_SCHEMA_VERSION,
	CELL_TOPIC_PREFIX
} from '../src/plugins/smooth/server.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../src/runtime/error-registry.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';
import { trackedSubscribe } from '../src/runtime/utils.js';
import { hasUWS, freePort, EVAL_TIME_ENV, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

const describeUWS = hasUWS ? describe : describe.skip;
const { createTestServer } = hasUWS ? await import('../src/testing.js') : {};
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const REAL_TEST_BUDGET_MS = REAL_BOOT_BUDGET_MS + 30_000;

const enc = new TextEncoder();
const dec = new TextDecoder();
const CAP = 'test.prefix.shared:1';

function makeSharedCodec(extra = {}) {
	return {
		capability: CAP,
		schemaVersion: 1,
		shared: true,
		encode: (event, data) => enc.encode(JSON.stringify({ event, data })),
		...extra
	};
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what = 'condition', timeout = 5000, step = 15) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const v = pred();
		if (v) return v;
		if (Date.now() > deadline) throw new Error(`until() timed out waiting for ${what}`);
		await sleep(step);
	}
}

async function connectClient(url, { caps = [CAP], topics = [] } = {}) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const frames = { wireIds: [], json: [], binary: [], acks: [], probes: [] };
	ws.on('message', (data, isBinary) => {
		if (isBinary) { frames.binary.push(new Uint8Array(data)); return; }
		try {
			const obj = JSON.parse(data.toString());
			if (obj?.type === 'wire-id') frames.wireIds.push(obj);
			else if (obj?.type === 'subscribed' || obj?.type === 'subscribe-denied') frames.acks.push(obj);
			else if (obj?.topic === 'probe') frames.probes.push(obj);
			else if (obj?.topic !== undefined && obj?.event !== undefined) frames.json.push(obj);
		} catch { /* ignore */ }
	});
	await new Promise((resolve, reject) => {
		ws.once('open', resolve);
		ws.once('error', reject);
	});
	if (caps !== null) ws.send(JSON.stringify({ type: 'hello', caps }));
	let ref = 1;
	for (const topic of topics) {
		const myRef = ref++;
		ws.send(JSON.stringify({ type: 'subscribe', topic, ref: myRef }));
		await until(
			() => frames.acks.some((a) => a.type === 'subscribed' && a.ref === myRef),
			`subscribed ack for ${topic}`
		);
	}
	return {
		ws,
		frames,
		send(obj) { ws.send(JSON.stringify(obj)); },
		close() { try { ws.close(); } catch { /* closed */ } }
	};
}

describe('shared-topic prefix registry helpers', () => {
	it('matches longest registered prefix first, updates duplicates in place, and enforces MAX_SHARED_TOPIC_PREFIXES', () => {
		const list = [];
		expect(matchSharedTopicPrefix(list, 'cell:1')).toBeNull();

		expect(registerSharedTopicPrefix(list, 'cell:', 'cap.general:1')).toBe(true);
		expect(registerSharedTopicPrefix(list, 'cell:vip:', 'cap.vip:1')).toBe(true);
		expect(matchSharedTopicPrefix(list, 'cell:vip:42')).toBe('cap.vip:1');
		expect(matchSharedTopicPrefix(list, 'cell:42')).toBe('cap.general:1');
		expect(matchSharedTopicPrefix(list, 'other:42')).toBeNull();

		// Duplicate prefix updates capability without growing the array.
		expect(registerSharedTopicPrefix(list, 'cell:', 'cap.general:2')).toBe(true);
		expect(list).toHaveLength(2);
		expect(matchSharedTopicPrefix(list, 'cell:42')).toBe('cap.general:2');

		// Bounded at MAX_SHARED_TOPIC_PREFIXES.
		for (let i = 0; i < MAX_SHARED_TOPIC_PREFIXES + 10; i++) {
			registerSharedTopicPrefix(list, `p${i}:`, `cap:${i}`);
		}
		expect(list).toHaveLength(MAX_SHARED_TOPIC_PREFIXES);
	});

	it('extracts prefixes only for stateless shared:true codecs', () => {
		const list = [];
		registerSharedCodecPrefixes(list, { capability: 'c:1', shared: false, sharedPrefix: 'a:' }, 'b:');
		registerSharedCodecPrefixes(list, { capability: 'c:2', shared: true, state: { onAttach: () => ({}) }, sharedPrefix: 'c:' }, 'd:');
		expect(list).toHaveLength(0);

		registerSharedCodecPrefixes(
			list,
			{ capability: 'c:3', shared: true, sharedPrefix: 'x:', sharedPrefixes: ['y:', 'z:'] },
			'w:'
		);
		expect(matchSharedTopicPrefix(list, 'w:1')).toBe('c:3');
		expect(matchSharedTopicPrefix(list, 'x:1')).toBe('c:3');
		expect(matchSharedTopicPrefix(list, 'y:1')).toBe('c:3');
		expect(matchSharedTopicPrefix(list, 'z:1')).toBe('c:3');
	});

	it('smooth server createCellWireCodec attaches CELL_TOPIC_PREFIX as sharedPrefix', () => {
		const codec = createCellWireCodec();
		expect(codec).toBeTruthy();
		expect(codec.capability).toBe(CELL_CAPABILITY);
		expect(codec.schemaVersion).toBe(CELL_SCHEMA_VERSION);
		expect(codec.shared).toBe(true);
		expect(codec.sharedPrefix).toBe(CELL_TOPIC_PREFIX);
		expect(createCellWireCodec({ binary: false })).toBeNull();
	});
});

describeUWS('prefix-registered sharedTopics cohort enrollment (createTestServer)', () => {
	let server = null;
	const clients = [];

	afterEach(async () => {
		setOperationalEventSink(null);
		resetRuntimeEnv();
		for (const c of clients) c.close();
		clients.length = 0;
		await server?.close();
		server = null;
	});

	it('enrolls subscribers immediately on platform.subscribe and trackedSubscribe so first publishWire walks 0 connections', async () => {
		const cellCodec = createCellWireCodec();
		server = await createTestServer({
			handler: {
				async message(ws, { data, platform }) {
					const msg = JSON.parse(Buffer.from(data).toString());
					if (msg.type === 'sub-platform') {
						await platform.subscribe(ws, msg.topic);
						platform.send(ws, 'probe', 'done', { nonce: msg.nonce });
					} else if (msg.type === 'sub-tracked') {
						trackedSubscribe(ws, msg.topic);
						platform.send(ws, 'probe', 'done', { nonce: msg.nonce });
					}
				}
			}
		});
		server.platform.registerWireCodec(cellCodec);

		const binA = await connectClient(server.wsUrl, { caps: [CELL_CAPABILITY] });
		const binB = await connectClient(server.wsUrl, { caps: [CELL_CAPABILITY] });
		const jsonPeer = await connectClient(server.wsUrl, { caps: [] });
		clients.push(binA, binB, jsonPeer);

		const cellTopic = `${CELL_TOPIC_PREFIX}arena#3,4`;
		binA.send({ type: 'sub-platform', topic: cellTopic, nonce: 1 });
		await until(() => binA.frames.probes.some((p) => p.data.nonce === 1), 'binA subscribe');
		binB.send({ type: 'sub-tracked', topic: cellTopic, nonce: 2 });
		await until(() => binB.frames.probes.some((p) => p.data.nonce === 2), 'binB tracked subscribe');
		jsonPeer.send({ type: 'sub-platform', topic: cellTopic, nonce: 3 });
		await until(() => jsonPeer.frames.probes.some((p) => p.data.nonce === 3), 'jsonPeer subscribe');

		// Binary peers already hold the server-wide odd wire-id BEFORE the first publish!
		expect(binA.frames.wireIds).toHaveLength(1);
		expect(binA.frames.wireIds[0].topic).toBe(cellTopic);
		expect(binA.frames.wireIds[0].id % 2).toBe(1);
		expect(binB.frames.wireIds).toHaveLength(1);
		expect(binB.frames.wireIds[0].id).toBe(binA.frames.wireIds[0].id);
		expect(jsonPeer.frames.wireIds).toHaveLength(0);

		let walks = 0;
		const rawIter = server.wsConnections[Symbol.iterator].bind(server.wsConnections);
		const walkSpy = vi.spyOn(server.wsConnections, Symbol.iterator).mockImplementation(() => {
			walks++;
			return rawIter();
		});
		try {
			server.platform.publishWire(cellTopic, 'update', { key: 'ship:1', data: { x: 4, y: 8 }, t: 100 }, cellCodec);
		} finally {
			walkSpy.mockRestore();
		}

		expect(walks, 'first publishWire on prefix-registered shared topic must not walk wsConnections').toBe(0);

		await until(() => binA.frames.binary.length === 1 && binB.frames.binary.length === 1 && jsonPeer.frames.json.length === 1, 'first cell fan-out');
		const frameA = parseBinaryFrame(binA.frames.binary[0]);
		expect(frameA.topicId).toBe(binA.frames.wireIds[0].id);
		expect(decodeCell(frameA.payload, frameA.schemaVersion)).toEqual({
			event: 'update',
			data: { key: 'ship:1', data: { x: 4, y: 8 } },
			t: 100
		});

		const frameB = parseBinaryFrame(binB.frames.binary[0]);
		expect(frameB.topicId).toBe(binB.frames.wireIds[0].id);
		expect(typeof frameB.epoch).toBe('number');
		expect(frameB.seq).toBe(frameA.seq);

		expect(jsonPeer.frames.binary).toHaveLength(0);
		expect(jsonPeer.frames.json[0].seq).toBe(frameA.seq);
		expect(jsonPeer.frames.json[0].data).toEqual({ key: 'ship:1', data: { x: 4, y: 8 }, t: 100 });
	});

	it('supports two-argument registerWireCodec(prefix, wire) on wire subscribe with zero walks on first publishWire', async () => {
		server = await createTestServer({});
		const codec = makeSharedCodec();
		server.platform.registerWireCodec('grid:', codec);

		const a = await connectClient(server.wsUrl, { caps: [CAP], topics: ['grid:0:0'] });
		const b = await connectClient(server.wsUrl, { caps: [CAP], topics: ['grid:0:0'] });
		clients.push(a, b);

		expect(a.frames.wireIds).toHaveLength(1);
		expect(b.frames.wireIds).toHaveLength(1);
		expect(b.frames.wireIds[0].id).toBe(a.frames.wireIds[0].id);

		let walks = 0;
		const rawIter = server.wsConnections[Symbol.iterator].bind(server.wsConnections);
		const walkSpy = vi.spyOn(server.wsConnections, Symbol.iterator).mockImplementation(() => {
			walks++;
			return rawIter();
		});
		try {
			server.platform.publishWire('grid:0:0', 'snap', { tick: 1 }, codec);
		} finally {
			walkSpy.mockRestore();
		}

		expect(walks).toBe(0);
		await until(() => a.frames.binary.length === 1 && b.frames.binary.length === 1, 'grid binary frames');
		expect(JSON.parse(dec.decode(parseBinaryFrame(a.frames.binary[0]).payload))).toEqual({ event: 'snap', data: { tick: 1 } });
		expect(JSON.parse(dec.decode(parseBinaryFrame(b.frames.binary[0]).payload))).toEqual({ event: 'snap', data: { tick: 1 } });
	});

	it('keeps a promoted binary cohort bound to its registered capability', async () => {
		server = await createTestServer({});
		const topic = 'bound:cell';
		const codec = makeSharedCodec({ sharedPrefix: 'bound:' });
		const other = makeSharedCodec({ capability: 'other.shared:1', encode: () => Uint8Array.of(9) });
		server.platform.registerWireCodec(codec);
		const member = await connectClient(server.wsUrl, { topics: [topic] });
		const outsider = await connectClient(server.wsUrl, { caps: [other.capability], topics: ['other:room'] });
		clients.push(member, outsider);
		expect(member.frames.wireIds).toHaveLength(1);
		// With no JSON cohort, a mismatched publish still needs a JSON preflight.
		expect(() => server.platform.publishWire(topic, 'tick', 1n, other)).toThrow(TypeError);
		expect(() => server.platform.publishWireBatch(topic, 'tick', [{ data: 0 }, { data: 1n }], other)).toThrow(TypeError);
		server.platform.publishWire(topic, 'tick', 1, other);
		server.platform.publishWireBatch(topic, 'tick', [{ data: 2 }], other);
		server.platform.publishWire(topic, 'tick', 3, codec);
		await until(() => member.frames.binary.length + member.frames.json.length >= 3, 'all three deliveries');
		expect(member.frames.json.map(({ data, seq }) => [data, seq])).toEqual([[1, 1], [2, 2]]);
		expect(member.frames.binary).toHaveLength(1);
		const frame = parseBinaryFrame(member.frames.binary[0]);
		expect(frame.topicId).toBe(member.frames.wireIds[0].id);
		expect(frame.seq).toBe(3);
	});

	it('preserves post-subscribe registration fallback without stranding an earlier subscriber', async () => {
		server = await createTestServer({});
		const codec = makeSharedCodec();

		// Client A subscribes BEFORE registerWireCodec is called.
		const early = await connectClient(server.wsUrl, { caps: [CAP], topics: ['late:room'] });
		clients.push(early);
		expect(early.frames.wireIds).toHaveLength(0);

		// Register prefix AFTER Client A subscribed.
		server.platform.registerWireCodec('late:', codec);

		// Client B subscribes to the SAME topic after registration, before first publish.
		// Because early is already subscribed (subscriberCount > 1), pre-promotion must defer
		// to the first publishWire walk so early is never stranded out of the cohorts.
		const second = await connectClient(server.wsUrl, { caps: [CAP], topics: ['late:room'] });
		clients.push(second);
		expect(second.frames.wireIds).toHaveLength(0);

		server.platform.publishWire('late:room', 'snap', { v: 1 }, codec);
		await until(() => early.frames.binary.length === 1 && second.frames.binary.length === 1, 'both peers receive retroactive cohort frame');
		expect(early.frames.wireIds).toHaveLength(1);
		expect(second.frames.wireIds).toHaveLength(1);
		expect(early.frames.wireIds[0].id).toBe(second.frames.wireIds[0].id);

		// A fresh topic subscribed AFTER registration takes the O(1) path with 0 walks!
		const fresh = await connectClient(server.wsUrl, { caps: [CAP], topics: ['late:fresh'] });
		clients.push(fresh);
		expect(fresh.frames.wireIds).toHaveLength(1);

		let walks = 0;
		const rawIter = server.wsConnections[Symbol.iterator].bind(server.wsConnections);
		const walkSpy = vi.spyOn(server.wsConnections, Symbol.iterator).mockImplementation(() => {
			walks++;
			return rawIter();
		});
		try {
			server.platform.publishWire('late:fresh', 'snap', { v: 2 }, codec);
		} finally {
			walkSpy.mockRestore();
		}
		expect(walks).toBe(0);
		await until(() => fresh.frames.binary.length === 1, 'fresh topic binary frame');
	});

	it('upgrades a client that subscribed to a prefix-matched topic before sending hello', async () => {
		server = await createTestServer({});
		const codec = makeSharedCodec();
		server.platform.registerWireCodec('prehello:', codec);

		// Subscribe BEFORE sending hello -> joins JSON cohort, topic is already in sharedTopics.
		const peer = await connectClient(server.wsUrl, { caps: null, topics: ['prehello:1'] });
		clients.push(peer);
		expect(peer.frames.wireIds).toHaveLength(0);

		// Sending hello upgrades the socket into the binary cohort immediately.
		peer.send({ type: 'hello', caps: [CAP] });
		await until(() => peer.frames.wireIds.length === 1, 'wire-id announce on hello upgrade');

		let walks = 0;
		const rawIter = server.wsConnections[Symbol.iterator].bind(server.wsConnections);
		const walkSpy = vi.spyOn(server.wsConnections, Symbol.iterator).mockImplementation(() => {
			walks++;
			return rawIter();
		});
		try {
			server.platform.publishWire('prehello:1', 'snap', { ok: true }, codec);
		} finally {
			walkSpy.mockRestore();
		}

		expect(walks).toBe(0);
		await until(() => peer.frames.binary.length === 1, 'binary frame after hello upgrade');
		await sleep(40);
		expect(peer.frames.json, 'no duplicate JSON frame beside binary').toHaveLength(0);
	});

	it('respects MAX_SHARED_TOPICS = 4096 on prefix-matched subscribes and falls back to JSON with wire.shared-topics.full', async () => {
		let mono = 1000;
		setRuntimeEnv({ clock: { monotonic: () => mono } });
		const events = [];
		setOperationalEventSink((record) => events.push(record));

		server = await createTestServer({});
		const codec = makeSharedCodec({ sharedPrefix: 'cap:' });
		server.platform.registerWireCodec(codec);

		const peer = await connectClient(server.wsUrl, { caps: [CAP] });
		clients.push(peer);

		const cap = sharedIds.MAX_SHARED_TOPICS;
		const available = sharedIds.sharedTopicAvailable;
		let registry;
		const spy = vi.spyOn(sharedIds, 'sharedTopicAvailable').mockImplementationOnce((topics, ...args) => {
			registry = topics;
			return available(topics, ...args);
		});
		let nextRef = 1;
		try {
			peer.send({ type: 'subscribe', topic: 'cap:0', ref: nextRef++ });
			await until(() => peer.frames.acks.some((a) => a.type === 'subscribed' && a.topic === 'cap:0'), 'cap:0 ack');
		} finally {
			spy.mockRestore();
		}
		expect(registry.size).toBe(1);

		const rest = [];
		for (let i = 1; i < cap; i++) rest.push('cap:' + i);
		for (let i = 0; i < rest.length; i += 256) {
			const chunk = rest.slice(i, i + 256);
			const before = peer.frames.acks.length;
			peer.send({ type: 'subscribe-batch', topics: chunk, ref: nextRef++ });
			await until(() => peer.frames.acks.length >= before + chunk.length, 'batch subscribe acks', 15_000);
		}
		expect(registry.size).toBe(cap);

		// 4,097th topic must NOT exceed MAX_SHARED_TOPICS and must NOT emit full warning until publish.
		peer.send({ type: 'subscribe', topic: 'cap:overflow', ref: nextRef++ });
		await until(() => peer.frames.acks.some((a) => a.type === 'subscribed' && a.topic === 'cap:overflow'), 'overflow ack');
		expect(registry.size).toBe(cap);
		expect(registry.has('cap:overflow')).toBe(false);
		expect(events.filter((e) => e.event === 'wire.shared-topics.full')).toHaveLength(0);

		// Publishing to cap:overflow emits wire.shared-topics.full and falls back cleanly to JSON.
		server.platform.publishWire('cap:overflow', 'snap', { n: 77 }, codec, { seq: false, relay: false });
		await until(() => peer.frames.json.some((f) => f.topic === 'cap:overflow' && f.data?.n === 77), 'JSON fallback on overflow');
		const fullEvents = events.filter((e) => e.event === 'wire.shared-topics.full');
		expect(fullEvents).toHaveLength(1);
		expect(fullEvents[0].attributes).toMatchObject({
			errorId: ADAPTER_ERROR_IDS.SHARED_TOPICS_FULL,
			limit: cap,
			active: cap
		});
	}, 20_000);
});

const REAL_WORKER_SCRIPT = `
const { workerData } = require('node:worker_threads');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
	const { buildDir, port, control, cellCodecUrl } = workerData;
	const mod = (rel) => import(pathToFileURL(path.join(buildDir, rel)).href);
	const handler = await mod('handler.js');
	const { platform } = await mod('handler/platform.js');
	const { sharedTopics, wsConnections } = await mod('handler/state.js');
	const { createCellWireCodec, CELL_TOPIC_PREFIX } = await import(cellCodecUrl);

	const cellCodec = createCellWireCodec();
	platform.registerWireCodec(cellCodec);
	platform.registerWireCodec('wirecell:', cellCodec);

	await handler.start('127.0.0.1', port);

	control.on('message', async (req) => {
		try {
			if (req.cmd === 'subscribeAll') {
				for (const ws of wsConnections) {
					await platform.subscribe(ws, req.topic);
				}
				control.postMessage({
					id: req.id,
					ok: true,
					inSharedTopics: sharedTopics.has(req.topic),
					sharedSize: sharedTopics.size,
					connections: wsConnections.size,
					prefix: CELL_TOPIC_PREFIX
				});
				return;
			}
			if (req.cmd === 'registerPrefix') {
				platform.registerWireCodec(req.prefix, cellCodec);
				control.postMessage({ id: req.id, ok: true });
				return;
			}
			if (req.cmd === 'publishCell') {
				let walks = 0;
				const origIter = wsConnections[Symbol.iterator].bind(wsConnections);
				wsConnections[Symbol.iterator] = function () {
					walks++;
					return origIter();
				};
				try {
					const codec = req.other ? { ...cellCodec, capability: req.other, encode: () => Uint8Array.of(42) } : cellCodec;
					platform.publishWire(req.topic, 'update', req.data, codec, { seq: false });
				} finally {
					delete wsConnections[Symbol.iterator];
				}
				control.postMessage({
					id: req.id,
					ok: true,
					walks,
					inSharedTopics: sharedTopics.has(req.topic)
				});
				return;
			}
			if (req.cmd === 'hasShared') {
				control.postMessage({
					id: req.id,
					ok: true,
					present: req.topics.map((t) => sharedTopics.has(t))
				});
				return;
			}
			if (req.cmd === 'stop') {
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

describeUWS('built-runtime prefix-registered sharedTopics cohort enrollment', () => {
	let worker = null;
	let control = null;
	const clients = [];

	afterEach(async () => {
		for (const c of clients) c.close();
		clients.length = 0;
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
			} catch { /* stopping */ }
			try { control.close(); } catch { /* closed */ }
			await new Promise((resolve) => {
				worker.once('exit', () => resolve());
				setTimeout(resolve, 5000);
			});
			worker = null;
			control = null;
		}
	}, 20_000);

	async function startWorker() {
		expect(buildFixtureOnce('default')).toBe(true);
		const port = await freePort();
		const buildDir = path.join(fixtureDir, 'build');
		const cellCodecUrl = new URL('../src/plugins/smooth/server.js', import.meta.url).href;
		const channel = new MessageChannel();
		control = channel.port1;

		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		worker = new Worker(REAL_WORKER_SCRIPT, {
			eval: true,
			env,
			workerData: { port, buildDir, cellCodecUrl, control: channel.port2 },
			transferList: [channel.port2]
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

		return { rpc, wsUrl: `ws://127.0.0.1:${port}/ws` };
	}

	it('pre-registers __smoothcell: topics on platform.subscribe so the first publishWire walks 0 connections in production', async () => {
		const { rpc, wsUrl } = await startWorker();
		const c1 = await connectClient(wsUrl, { caps: [CELL_CAPABILITY], topics: ['barrier:1'] });
		const c2 = await connectClient(wsUrl, { caps: [CELL_CAPABILITY], topics: ['barrier:2'] });
		const c3 = await connectClient(wsUrl, { caps: [], topics: ['barrier:3'] });
		clients.push(c1, c2, c3);

		const cellTopic = `${CELL_TOPIC_PREFIX}world#7,-2`;
		const subRes = await rpc('subscribeAll', { topic: cellTopic });
		expect(subRes.connections).toBe(3);
		expect(subRes.inSharedTopics).toBe(true);

		await until(() => c1.frames.wireIds.length === 1 && c2.frames.wireIds.length === 1, 'wire-id announces on subscribe');
		expect(c1.frames.wireIds[0].id).toBe(c2.frames.wireIds[0].id);
		expect(c3.frames.wireIds).toHaveLength(0);

		const pubRes = await rpc('publishCell', {
			topic: cellTopic,
			data: { key: 'hero:1', data: { x: 10.5, y: -4.25 }, t: 55 }
		});
		expect(pubRes.walks, 'first publishWire in built production handler must perform 0 walks').toBe(0);
		expect(pubRes.inSharedTopics).toBe(true);

		await until(() => c1.frames.binary.length === 1 && c2.frames.binary.length === 1 && c3.frames.json.length === 1, 'production cell fan-out');
		const decoded = decodeCell(parseBinaryFrame(c1.frames.binary[0]).payload, CELL_SCHEMA_VERSION);
		expect(decoded).toEqual({
			event: 'update',
			data: { key: 'hero:1', data: { x: 10.5, y: -4.25 } },
			t: 55
		});
		expect(c3.frames.json[0].data).toEqual({ key: 'hero:1', data: { x: 10.5, y: -4.25 }, t: 55 });

		// Production wire `subscribe` on a prefix-registered shared topic enrolls immediately (0 walks on first publish).
		const wireSingle = 'wirecell:single';
		c1.send({ type: 'subscribe', topic: wireSingle, ref: 101 });
		c2.send({ type: 'subscribe', topic: wireSingle, ref: 101 });
		c3.send({ type: 'subscribe', topic: wireSingle, ref: 101 });
		await until(
			() => c1.frames.acks.some((a) => a.ref === 101 && a.type === 'subscribed')
				&& c2.frames.acks.some((a) => a.ref === 101 && a.type === 'subscribed')
				&& c3.frames.acks.some((a) => a.ref === 101 && a.type === 'subscribed'),
			'production wire subscribe acks'
		);
		expect((await rpc('hasShared', { topics: [wireSingle] })).present).toEqual([true]);
		await until(
			() => c1.frames.wireIds.some((w) => w.topic === wireSingle)
				&& c2.frames.wireIds.some((w) => w.topic === wireSingle),
			'wire-id announces on production wire subscribe'
		);
		const singlePub = await rpc('publishCell', {
			topic: wireSingle,
			data: { key: 'hero:2', data: { x: 1, y: 2 }, t: 56 }
		});
		expect(singlePub.walks, 'first publishWire after production wire subscribe must perform 0 walks').toBe(0);
		await until(() => c1.frames.binary.length === 2 && c2.frames.binary.length === 2 && c3.frames.json.length === 2, 'production wire subscribe fan-out');

		// Production wire `subscribe-batch` on prefix-registered shared topics enrolls immediately (0 walks on first publish).
		const batchTopics = ['wirecell:b1', 'wirecell:b2'];
		const beforeAcks1 = c1.frames.acks.length;
		const beforeAcks2 = c2.frames.acks.length;
		const beforeAcks3 = c3.frames.acks.length;
		c1.send({ type: 'subscribe-batch', topics: batchTopics, ref: 102 });
		c2.send({ type: 'subscribe-batch', topics: batchTopics, ref: 102 });
		c3.send({ type: 'subscribe-batch', topics: batchTopics, ref: 102 });
		await until(
			() => c1.frames.acks.length >= beforeAcks1 + 2
				&& c2.frames.acks.length >= beforeAcks2 + 2
				&& c3.frames.acks.length >= beforeAcks3 + 2,
			'production wire subscribe-batch acks'
		);
		expect((await rpc('hasShared', { topics: batchTopics })).present).toEqual([true, true]);
		await until(
			() => batchTopics.every((t) => c1.frames.wireIds.some((w) => w.topic === t) && c2.frames.wireIds.some((w) => w.topic === t)),
			'wire-id announces on production wire subscribe-batch'
		);
		for (let i = 0; i < batchTopics.length; i++) {
			const batchPub = await rpc('publishCell', {
				topic: batchTopics[i],
				data: { key: `hero:b${i}`, data: { x: i + 3, y: i + 4 }, t: 57 + i }
			});
			expect(batchPub.walks, `first publishWire after production wire subscribe-batch (${batchTopics[i]}) must perform 0 walks`).toBe(0);
		}
		await until(() => c1.frames.binary.length === 4 && c2.frames.binary.length === 4 && c3.frames.json.length === 4, 'production wire subscribe-batch fan-out');
	}, REAL_TEST_BUDGET_MS);

	it('keeps early subscribers on late registration and binds the binary cohort to its announced codec', async () => {
		const { rpc, wsUrl } = await startWorker();
		const c1 = await connectClient(wsUrl, { caps: [CELL_CAPABILITY] });
		const c2 = await connectClient(wsUrl, { caps: [CELL_CAPABILITY] });
		const c3 = await connectClient(wsUrl, { caps: [CAP], topics: ['other:room'] });
		clients.push(c1, c2, c3);

		// Register after the first subscription. A later subscriber cannot
		// activate the cohort until the existing member has joined too.
		const late = 'latecell:room';
		c1.send({ type: 'subscribe', topic: late, ref: 103 });
		await until(() => c1.frames.acks.some(a => a.ref === 103 && a.type === 'subscribed'), 'early subscription');
		await rpc('registerPrefix', { prefix: 'latecell:' });
		c2.send({ type: 'subscribe', topic: late, ref: 104 });
		await until(() => c2.frames.acks.some(a => a.ref === 104 && a.type === 'subscribed'), 'late subscription');
		expect((await rpc('hasShared', { topics: [late] })).present).toEqual([false]);
		const data = { key: 'p', data: { x: 4, y: 8 }, t: 100 };
		const promoted = await rpc('publishCell', { topic: late, data });
		expect(promoted.walks).toBe(0);
		expect(promoted.inSharedTopics).toBe(true);
		await until(() => c1.frames.binary.length === 1 && c2.frames.binary.length === 1, 'both subscribers receive the first frame');
		for (const c of [c1, c2]) {
			const frame = parseBinaryFrame(c.frames.binary[0]);
			expect(frame.topicId).toBe(c.frames.wireIds.find(w => w.topic === late).id);
			expect(decodeCell(frame.payload, frame.schemaVersion)).toEqual({ event: 'update', data: { key: 'p', data: data.data }, t: 100 });
		}

		// Another capability exists elsewhere on the worker, but the topic
		// has no subscribers who negotiated that codec.
		await rpc('publishCell', { topic: late, data, other: CAP });
		await rpc('publishCell', { topic: late, data });
		await until(() => [c1, c2].every(c => c.frames.binary.length + c.frames.json.length >= 3), 'both publishes');
		for (const c of [c1, c2]) {
			expect(c.frames.json).toEqual([{ topic: late, event: 'update', data }]);
			expect(c.frames.binary).toHaveLength(2);
		}
	}, REAL_TEST_BUDGET_MS);
});
