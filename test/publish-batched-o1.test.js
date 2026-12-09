// O(1) fast-path verification for `platform.publishBatched` across both the
// in-process test harness (`src/testing.js`) and the real built production
// runtime (`handler/platform.js`).
//
// When every entry targets one topic, no delivery policy is armed, and every
// connected socket advertises `batch` without a mixed `seq.epoch:1` split on
// sequenced entries, `publishBatched` dispatches a single native `app.publish`
// with ZERO `wsConnections` iteration and ZERO `ws.getUserData()` reads.
// Whenever a socket lacks `batch`, mixed `seq.epoch:1` peers subscribe to a
// sequenced batch, a delivery policy is armed, or multiple topics are batched,
// the existing fallback paths preserve exact delivery semantics.

import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { Worker, MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasUWS, freePort, EVAL_TIME_ENV, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { REPLAY_GENERATION_CAP } from '../src/runtime/replay-generation.js';

const describeUWS = hasUWS ? describe : describe.skip;
const { createTestServer } = hasUWS ? await import('../src/testing.js') : {};
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const REAL_TEST_BUDGET_MS = REAL_BOOT_BUDGET_MS + 30_000;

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

async function connectClient(url, { caps = ['batch'], topics = [] } = {}) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const frames = { messages: [], acks: [], closed: false };
	ws.on('message', (data) => {
		const text = data.toString();
		let parsed = null;
		try { parsed = JSON.parse(text); } catch { /* ignore */ }
		if (parsed && (parsed.type === 'subscribed' || parsed.type === 'subscribe-denied')) {
			frames.acks.push(parsed);
		} else if (parsed && (parsed.type === 'batch' || (parsed.topic !== undefined && parsed.event !== undefined))) {
			frames.messages.push(parsed);
		}
	});
	ws.on('close', () => { frames.closed = true; });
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
		close() { try { ws.close(); } catch { /* closed */ } }
	};
}

function measureWalksAndUserData(wsConnections, fn) {
	let walks = 0;
	let userDataReads = 0;
	const udSpies = [];
	for (const sock of wsConnections) {
		const orig = sock.getUserData;
		if (typeof orig === 'function') {
			udSpies.push(vi.spyOn(sock, 'getUserData').mockImplementation(function () {
				userDataReads++;
				return orig.call(this);
			}));
		}
	}
	const rawIter = wsConnections[Symbol.iterator].bind(wsConnections);
	const iterSpy = vi.spyOn(wsConnections, Symbol.iterator).mockImplementation(() => {
		walks++;
		return rawIter();
	});
	try {
		fn();
	} finally {
		for (const spy of udSpies) spy.mockRestore();
		iterSpy.mockRestore();
	}
	return { walks, userDataReads };
}

describeUWS('platform.publishBatched O(1) single-topic fast path (createTestServer)', () => {
	let server = null;
	const clients = [];

	afterEach(async () => {
		for (const c of clients) c.close();
		clients.length = 0;
		await server?.close();
		server = null;
	});

	it('skips wsConnections walk and ws.getUserData() across N batch-capable sockets on a single topic', async () => {
		server = await createTestServer({});
		const roomClients = [];
		for (let i = 0; i < 10; i++) {
			const c = await connectClient(server.wsUrl, { caps: ['batch'], topics: ['room:fast'] });
			clients.push(c);
			roomClients.push(c);
		}
		const bystander = await connectClient(server.wsUrl, { caps: ['batch'], topics: ['room:other'] });
		clients.push(bystander);

		const { walks, userDataReads } = measureWalksAndUserData(server.wsConnections, () => {
			server.platform.publishBatched([
				{ topic: 'room:fast', event: 'tick', data: { i: 1 } },
				{ topic: 'room:fast', event: 'tick', data: { i: 2 } },
				{ topic: 'room:fast', event: 'tick', data: { i: 3 } }
			]);
		});

		expect(walks, 'single-topic all-batch publishBatched must not iterate wsConnections').toBe(0);
		expect(userDataReads, 'single-topic all-batch publishBatched must not call ws.getUserData()').toBe(0);

		for (const c of roomClients) {
			await until(() => c.frames.messages.length === 1, 'batch frame on room client');
			const msg = c.frames.messages[0];
			expect(msg.type).toBe('batch');
			expect(msg.events.map((e) => [e.event, e.data.i, e.seq])).toEqual([
				['tick', 1, 1],
				['tick', 2, 2],
				['tick', 3, 3]
			]);
			expect(msg.events.every((e) => e.epoch === undefined)).toBe(true);
		}
		await sleep(40);
		expect(bystander.frames.messages).toHaveLength(0);
	});

	it('takes the O(1) fast path with zero walks when all sockets advertise batch + seq.epoch:1', async () => {
		server = await createTestServer({});
		const a = await connectClient(server.wsUrl, { caps: ['batch', REPLAY_GENERATION_CAP], topics: ['room:epoch'] });
		const b = await connectClient(server.wsUrl, { caps: ['batch', REPLAY_GENERATION_CAP], topics: ['room:epoch'] });
		clients.push(a, b);

		const { walks, userDataReads } = measureWalksAndUserData(server.wsConnections, () => {
			server.platform.publishBatched([
				{ topic: 'room:epoch', event: 'tick', data: { i: 1 } },
				{ topic: 'room:epoch', event: 'tick', data: { i: 2 }, options: { seq: false } }
			]);
		});

		expect(walks).toBe(0);
		expect(userDataReads).toBe(0);

		for (const c of [a, b]) {
			await until(() => c.frames.messages.length === 1, 'epoch batch frame');
			const msg = c.frames.messages[0];
			expect(msg.type).toBe('batch');
			expect(msg.events).toHaveLength(2);
			expect(msg.events[0].seq).toBe(1);
			expect(typeof msg.events[0].epoch).toBe('number');
			expect(msg.events[1].seq).toBeUndefined();
			expect(msg.events[1].epoch).toBeUndefined();
		}
	});

	it('takes the O(1) fast path when wsConnections is empty while still stamping seq, relaying, and firing onCommit', async () => {
		const relayed = [];
		const commits = [];
		server = await createTestServer({ __onPublish: (frame) => relayed.push(frame) });

		const { walks } = measureWalksAndUserData(server.wsConnections, () => {
			server.platform.publishBatched([
				{ topic: 'room:empty', event: 'a', data: 1 },
				{ topic: 'room:empty', event: 'b', data: 2 }
			], { onCommit: (entry) => commits.push(entry) });
		});

		expect(walks).toBe(0);
		expect(relayed).toHaveLength(1);
		expect(relayed[0].kind).toBe('publishBatched');
		expect(relayed[0].events.map((e) => e.seq)).toEqual([1, 2]);
		expect(commits.map((c) => [c.index, c.seq, c.relayed])).toEqual([
			[0, 1, true],
			[1, 2, true]
		]);
	});

	it('falls back when 1 socket lacks batch: degrades to per-event publish if subscribed, keeps batch frame if unrelated', async () => {
		server = await createTestServer({});
		const batchPeer = await connectClient(server.wsUrl, { caps: ['batch'], topics: ['room:mixed', 'room:clean'] });
		// Connected without hello -> lacks 'batch' capability.
		const legacyPeer = await connectClient(server.wsUrl, { caps: null, topics: ['room:mixed'] });
		clients.push(batchPeer, legacyPeer);

		// 1. Publishing to room:mixed includes legacyPeer -> must fall back to per-event envelopes.
		const mixedMeasure = measureWalksAndUserData(server.wsConnections, () => {
			server.platform.publishBatched([
				{ topic: 'room:mixed', event: 'tick', data: { i: 1 } },
				{ topic: 'room:mixed', event: 'tick', data: { i: 2 } }
			]);
		});
		expect(mixedMeasure.walks).toBeGreaterThan(0);

		await until(() => batchPeer.frames.messages.length === 2 && legacyPeer.frames.messages.length === 2, 'per-event fallback frames');
		expect(batchPeer.frames.messages.every((m) => m.type !== 'batch')).toBe(true);
		expect(legacyPeer.frames.messages.every((m) => m.type !== 'batch')).toBe(true);

		// 2. Publishing to room:clean (which legacyPeer does NOT hold) walks to verify, then still emits a single batch frame.
		const beforeClean = batchPeer.frames.messages.length;
		const cleanMeasure = measureWalksAndUserData(server.wsConnections, () => {
			server.platform.publishBatched([
				{ topic: 'room:clean', event: 'tick', data: { i: 10 } },
				{ topic: 'room:clean', event: 'tick', data: { i: 11 } }
			]);
		});
		expect(cleanMeasure.walks).toBeGreaterThan(0);

		await until(() => batchPeer.frames.messages.length === beforeClean + 1, 'batch frame on room:clean');
		expect(batchPeer.frames.messages[beforeClean].type).toBe('batch');
		expect(batchPeer.frames.messages[beforeClean].events.map((e) => e.data.i)).toEqual([10, 11]);
	});

	it('falls back safely when mixed seq.epoch:1 and legacy peers share a sequenced batch, and stays O(1) when all entries have seq:false', async () => {
		server = await createTestServer({});
		const epochPeer = await connectClient(server.wsUrl, { caps: ['batch', REPLAY_GENERATION_CAP], topics: ['room:mix-epoch'] });
		const legacyPeer = await connectClient(server.wsUrl, { caps: ['batch'], topics: ['room:mix-epoch'] });
		clients.push(epochPeer, legacyPeer);

		// Sequenced batch with mixed peers -> must deliver epoch only to epochPeer and legacy frame to legacyPeer.
		const seqMeasure = measureWalksAndUserData(server.wsConnections, () => {
			server.platform.publishBatched([
				{ topic: 'room:mix-epoch', event: 'tick', data: { i: 1 } },
				{ topic: 'room:mix-epoch', event: 'tick', data: { i: 2 } }
			]);
		});
		expect(seqMeasure.walks).toBeGreaterThan(0);

		await until(() => epochPeer.frames.messages.length === 1 && legacyPeer.frames.messages.length === 1, 'mixed epoch batch frames');
		expect(epochPeer.frames.messages[0].type).toBe('batch');
		expect(epochPeer.frames.messages[0].events.every((e) => typeof e.epoch === 'number')).toBe(true);
		expect(legacyPeer.frames.messages[0].type).toBe('batch');
		expect(legacyPeer.frames.messages[0].events.every((e) => e.epoch === undefined)).toBe(true);

		// Unsequenced batch ({ seq: false } on every entry) carries no epoch -> takes the O(1) fast path with 0 walks!
		const unseqMeasure = measureWalksAndUserData(server.wsConnections, () => {
			server.platform.publishBatched([
				{ topic: 'room:mix-epoch', event: 'tick', data: { i: 3 }, options: { seq: false } },
				{ topic: 'room:mix-epoch', event: 'tick', data: { i: 4 }, options: { seq: false } }
			]);
		});
		expect(unseqMeasure.walks).toBe(0);
		expect(unseqMeasure.userDataReads).toBe(0);

		await until(() => epochPeer.frames.messages.length === 2 && legacyPeer.frames.messages.length === 2, 'unsequenced batch frames');
		expect(epochPeer.frames.messages[1].events.map((e) => e.data.i)).toEqual([3, 4]);
		expect(legacyPeer.frames.messages[1].events.map((e) => e.data.i)).toEqual([3, 4]);
	});

	it('preserves authorizeDelivery policy enforcement when delivery authorization is armed', async () => {
		const seen = [];
		server = await createTestServer({
			handler: {
				upgrade(req) {
					const role = new URL(req.url, 'http://localhost').searchParams.get('role') || 'guest';
					return { role };
				}
			}
		});
		server.platform.authorizeDelivery((ws, delivery) => {
			const role = ws.getUserData().role;
			seen.push({ role, topic: delivery.topic, event: delivery.event });
			return role === 'allowed';
		});

		const allowed = await connectClient(`${server.wsUrl}?role=allowed`, { caps: ['batch'], topics: ['room:policy'] });
		const denied = await connectClient(`${server.wsUrl}?role=denied`, { caps: ['batch'], topics: ['room:policy'] });
		clients.push(allowed, denied);

		server.platform.publishBatched([
			{ topic: 'room:policy', event: 'secret', data: { ok: true } },
			{ topic: 'room:policy', event: 'secret', data: { ok: false } }
		]);

		await until(() => allowed.frames.messages.length === 1 && denied.frames.closed, 'policy allow + deny enforcement');
		expect(allowed.frames.messages[0].type).toBe('batch');
		expect(allowed.frames.messages[0].events).toHaveLength(2);
		expect(denied.frames.messages).toHaveLength(0);
		expect(seen.some((s) => s.role === 'allowed' && s.topic === 'room:policy')).toBe(true);
		expect(seen.some((s) => s.role === 'denied' && s.topic === 'room:policy')).toBe(true);
	});
});

const REAL_WORKER_SCRIPT = `
const { workerData } = require('node:worker_threads');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
	const { buildDir, port, control } = workerData;
	const mod = (rel) => import(pathToFileURL(path.join(buildDir, rel)).href);
	const handler = await mod('handler.js');
	const { platform } = await mod('handler/platform.js');
	const { wsConnections } = await mod('handler/state.js');

	await handler.start('127.0.0.1', port);

	control.on('message', async (req) => {
		try {
			if (req.cmd === 'publishBatched') {
				let walks = 0;
				let userDataReads = 0;
				const patched = [];
				for (const ws of wsConnections) {
					const orig = ws.getUserData;
					if (typeof orig === 'function') {
						ws.getUserData = function () {
							userDataReads++;
							return orig.call(this);
						};
						patched.push({ ws, orig });
					}
				}
				const origIter = wsConnections[Symbol.iterator].bind(wsConnections);
				wsConnections[Symbol.iterator] = function () {
					walks++;
					return origIter();
				};
				try {
					platform.publishBatched(req.messages, req.options);
				} finally {
					for (const p of patched) p.ws.getUserData = p.orig;
					delete wsConnections[Symbol.iterator];
				}
				control.postMessage({ id: req.id, ok: true, walks, userDataReads, connections: wsConnections.size });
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

describeUWS('built-runtime platform.publishBatched O(1) fast path', () => {
	let worker = null;
	let control = null;
	const clients = [];

	afterAll(async () => {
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

	it('performs zero wsConnections walks in the built production handler when all sockets advertise batch', async () => {
		expect(buildFixtureOnce('default')).toBe(true);
		const port = await freePort();
		const buildDir = path.join(fixtureDir, 'build');
		const channel = new MessageChannel();
		control = channel.port1;

		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		worker = new Worker(REAL_WORKER_SCRIPT, {
			eval: true,
			env,
			workerData: { port, buildDir, control: channel.port2 },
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

		const wsUrl = `ws://127.0.0.1:${port}/ws`;
		const c1 = await connectClient(wsUrl, { caps: ['batch'], topics: ['prod:fast'] });
		const c2 = await connectClient(wsUrl, { caps: ['batch'], topics: ['prod:fast'] });
		const c3 = await connectClient(wsUrl, { caps: ['batch'], topics: ['prod:other'] });
		clients.push(c1, c2, c3);

		const fastRes = await rpc('publishBatched', {
			messages: [
				{ topic: 'prod:fast', event: 'tick', data: { n: 1 } },
				{ topic: 'prod:fast', event: 'tick', data: { n: 2 } }
			]
		});
		expect(fastRes.connections).toBe(3);
		expect(fastRes.walks).toBe(0);
		expect(fastRes.userDataReads).toBe(0);

		await until(() => c1.frames.messages.length === 1 && c2.frames.messages.length === 1, 'built runtime batch frames');
		expect(c1.frames.messages[0].type).toBe('batch');
		expect(c1.frames.messages[0].events.map((e) => e.data.n)).toEqual([1, 2]);
		expect(c2.frames.messages[0].events.map((e) => e.data.n)).toEqual([1, 2]);
		expect(c3.frames.messages).toHaveLength(0);

		// Connecting one legacy peer without 'batch' must trigger fallback cleanly.
		const legacy = await connectClient(wsUrl, { caps: null, topics: ['prod:fast'] });
		clients.push(legacy);

		const fallbackRes = await rpc('publishBatched', {
			messages: [
				{ topic: 'prod:fast', event: 'tick', data: { n: 3 } },
				{ topic: 'prod:fast', event: 'tick', data: { n: 4 } }
			]
		});
		expect(fallbackRes.walks).toBeGreaterThan(0);

		await until(() => legacy.frames.messages.length === 2, 'legacy per-event fallback frames');
		expect(legacy.frames.messages.every((m) => m.type !== 'batch')).toBe(true);
		expect(legacy.frames.messages.map((m) => m.data.n)).toEqual([3, 4]);
	}, REAL_TEST_BUDGET_MS);
});
