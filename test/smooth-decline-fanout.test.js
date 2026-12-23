import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import {
	canEncodeSmooth,
	encodeSmooth,
	decodeSmooth,
	SmoothEncodeDict,
	SmoothDecodeDict,
	SMOOTH_CAPABILITY,
	SMOOTH_SCHEMA_VERSION
} from '../src/plugins/smooth/codec.js';
import { createSmoothWireCodec, canEncodeSmooth as serverCanEncodeSmooth } from '../src/plugins/smooth/server.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { WS_CAPS, WS_SUBSCRIPTIONS } from '../src/runtime/utils.js';

const describeUWS = hasUWS ? describe : describe.skip;

describe('canEncodeSmooth pure O(1) predicate', () => {
	it('is re-exported from smooth server and attached to createSmoothWireCodec()', () => {
		expect(serverCanEncodeSmooth).toBe(canEncodeSmooth);
		const codec = createSmoothWireCodec();
		expect(codec).not.toBeNull();
		expect(codec.canEncode).toBe(canEncodeSmooth);
		expect(createSmoothWireCodec({ binary: false })).toBeNull();
	});

	it('matches every encodeSmooth event kind and payload shape 1:1', () => {
		expect(canEncodeSmooth('update', { key: 'p1', data: { x: 1, y: 2 } })).toBe(true);
		expect(canEncodeSmooth('update', { key: 'p1', data: { x: 1, y: 2, hp: 50 } })).toBe(true);
		expect(canEncodeSmooth('update', { key: 'p1', data: [1, 2, 3] })).toBe(true);
		expect(canEncodeSmooth('update', { key: 'p1', data: null })).toBe(true);
		expect(canEncodeSmooth('update', { key: 'p1', data: 0 })).toBe(true);
		expect(canEncodeSmooth('update', { key: 'p1', data: '' })).toBe(true);
		expect(canEncodeSmooth('update', { key: 'p1', data: false })).toBe(true);
		expect(canEncodeSmooth('update', null)).toBe(false);
		expect(canEncodeSmooth('update', undefined)).toBe(false);
		expect(canEncodeSmooth('update', { key: 123, data: { x: 1, y: 2 } })).toBe(false);
		expect(canEncodeSmooth('update', { key: 'p1' })).toBe(false);
		expect(canEncodeSmooth('update', { key: 'p1', data: undefined })).toBe(false);

		expect(canEncodeSmooth('update-batch', { updates: [{ key: 'p1', data: { x: 1, y: 2 } }] })).toBe(true);
		expect(canEncodeSmooth('update-batch', null)).toBe(false);
		expect(canEncodeSmooth('update-batch', {})).toBe(false);
		expect(canEncodeSmooth('update-batch', { updates: 'not-an-array' })).toBe(false);
		expect(canEncodeSmooth('update-batch', { updates: [] })).toBe(false);
		expect(canEncodeSmooth('update-batch', { updates: new Array(65537) })).toBe(false);

		expect(canEncodeSmooth('ack', { id: 0, t: 0, state: { x: 1, y: 2 } })).toBe(true);
		expect(canEncodeSmooth('ack', { id: 7, t: 1000.9, state: undefined })).toBe(true);
		expect(canEncodeSmooth('ack', { id: 7, t: 1000, state: { hp: 100 } })).toBe(true);
		expect(canEncodeSmooth('ack', null)).toBe(false);
		expect(canEncodeSmooth('ack', { id: -1, t: 1000, state: null })).toBe(false);
		expect(canEncodeSmooth('ack', { id: 1.5, t: 1000, state: null })).toBe(false);
		expect(canEncodeSmooth('ack', { id: 1, state: { x: 1, y: 2 } })).toBe(false);
		expect(canEncodeSmooth('ack', { id: 1, t: -1, state: null })).toBe(false);
		expect(canEncodeSmooth('ack', { id: 1, t: Number.NaN, state: null })).toBe(false);
		expect(canEncodeSmooth('ack', { id: 1, t: Number.POSITIVE_INFINITY, state: null })).toBe(false);
		expect(canEncodeSmooth('ack', { id: 1, t: Number.MAX_SAFE_INTEGER + 10, state: null })).toBe(false);

		expect(canEncodeSmooth('remove', { key: 'p1' })).toBe(true);
		expect(canEncodeSmooth('remove', null)).toBe(false);
		expect(canEncodeSmooth('remove', {})).toBe(false);
		expect(canEncodeSmooth('remove', { key: 42 })).toBe(false);

		for (const declined of ['event', 'event-batch', 'sync', 'time', 'join', 'leave', 'custom', '']) {
			expect(canEncodeSmooth(declined, { key: 'p1', data: { x: 1, y: 2 } }), declined).toBe(false);
		}
	});

	it('never throws on hostile getters and satisfies soundness against encodeSmooth', () => {
		const hostile = {
			get key() { throw new Error('boom'); },
			get updates() { throw new Error('boom'); },
			get id() { throw new Error('boom'); }
		};
		for (const ev of ['update', 'update-batch', 'ack', 'remove', 'event']) {
			expect(canEncodeSmooth(ev, hostile)).toBe(false);
		}

		const cases = [
			['update', null],
			['update', {}],
			['update', { key: 'a', data: undefined }],
			['update', { key: 'a', data: { x: 1, y: 2 } }],
			['update', { key: 'a', data: { x: 1, y: 2, hp: 10 } }],
			['update', { key: 'a', data: [1, 2] }],
			['update', { key: 'a', data: null }],
			['update-batch', null],
			['update-batch', { updates: [] }],
			['update-batch', { updates: [{ key: 'a', data: { x: 1, y: 2 } }] }],
			['ack', null],
			['ack', { id: 1 }],
			['ack', { id: -1, t: 10 }],
			['ack', { id: 1, t: 10, state: { x: 1, y: 2 } }],
			['ack', { id: 1, t: 10 }],
			['remove', null],
			['remove', { key: 9 }],
			['remove', { key: 'a' }],
			['event', { type: 'shot', key: '1:0', data: { dmg: 5 } }],
			['sync', { entities: [] }],
			['time', { t: 1234 }],
			['custom', { ok: true }]
		];
		for (const [ev, data] of cases) {
			if (canEncodeSmooth(ev, data) === false) {
				const dict = new SmoothEncodeDict(() => 1000);
				expect(encodeSmooth(ev, data, dict), `${ev} should return null when declined`).toBeNull();
			}
		}
	});
});

function createInstrumentedSmoothCodec(base = createSmoothWireCodec({ timeSource: () => 5000 })) {
	const counts = { canEncode: 0, onAttach: 0, onDetach: 0, encode: 0 };
	const codec = {
		capability: base.capability,
		schemaVersion: base.schemaVersion,
		canEncode(event, data) {
			counts.canEncode++;
			return base.canEncode(event, data);
		},
		encode(event, data, state) {
			counts.encode++;
			return base.encode(event, data, state);
		},
		state: {
			onAttach(ws) {
				counts.onAttach++;
				return base.state.onAttach(ws);
			},
			onDetach(ws, state) {
				counts.onDetach++;
				return base.state.onDetach(ws, state);
			}
		}
	};
	return { codec, counts };
}

function makeFakeSubscribedWs(topic, caps = [SMOOTH_CAPABILITY], registry = null) {
	const subs = registry ? registry() : new Set();
	subs.add(topic);
	const ud = {
		[WS_SUBSCRIPTIONS]: subs,
		[WS_CAPS]: new Set(caps)
	};
	const stats = { getUserDataCalls: 0, sendCalls: 0, sent: [] };
	const ws = {
		getUserData() {
			stats.getUserDataCalls++;
			return ud;
		},
		isSubscribed(t) {
			return ud[WS_SUBSCRIPTIONS].has(t);
		},
		send(payload, binary) {
			stats.sendCalls++;
			stats.sent.push({ payload, binary });
			return 1;
		}
	};
	return { ws, ud, stats };
}

describeUWS('stateful codec decline fast-path on production platform.js', () => {
	let server;
	let platform;
	let state;
	let config;
	let serial = 0;
	const clients = [];

	beforeAll(async () => {
		server = await startRealRuntime();
		const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
		({ platform } = await import(pathToFileURL(path.join(built, 'platform.js')).href));
		state = await import(pathToFileURL(path.join(built, 'state.js')).href);
		config = await import(pathToFileURL(path.join(built, 'config.js')).href);
	}, 400000);

	afterAll(async () => {
		for (const client of clients) client.close();
		await server?.stop();
	});

	async function connect(topics, caps = []) {
		const token = 'prod-decline-' + ++serial;
		const client = await connectRealClient(server.wsUrl, {
			headers: { cookie: 'token=' + token }
		});
		clients.push(client);
		const binaryFrames = [];
		client.ws.on('message', (bytes, binary) => {
			if (!binary) return;
			const parsed = parseBinaryFrame(new Uint8Array(bytes));
			if (parsed) binaryFrames.push(parsed);
		});
		expect(await client.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		const socket = [...state.wsConnections].find((ws) => ws.getUserData().token === token);
		expect(socket).toBeDefined();
		if (caps.length > 0) client.send({ type: 'hello', caps });
		for (const [i, topic] of topics.entries()) {
			client.send({ type: 'subscribe', topic, ref: i + 1 });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === i + 1, 2000)).not.toBeNull();
		}
		return { client, socket, binaryFrames };
	}

	async function barrier(target) {
		const ev = 'barrier-' + ++serial;
		platform.send(target.socket, 'control', ev, null);
		expect(await target.client.waitFor((f) => f?.event === ev, 2000)).not.toBeNull();
	}

	it('bypasses wsConnections walk, ensureWireState, and wire.encode in O(1) for declined publishWire & publishWireBatch (scale 10 vs 200)', async () => {
		const topic = 'smooth-decline-scale-' + ++serial;
		const realPeer = await connect([topic], [SMOOTH_CAPABILITY]);
		const fakes = [];

		function measureAt(extraSockets) {
			while (fakes.length < extraSockets) {
				const f = makeFakeSubscribedWs(topic, [SMOOTH_CAPABILITY], () => state.topicSubscribers.createRegistry());
				fakes.push(f);
				state.wsConnections.add(f.ws);
				state.topicSubscribers.attach(f.ws, f.ud[WS_SUBSCRIPTIONS]);
				state.capCounts.adjust(null, f.ud[WS_CAPS]);
			}
			const { codec, counts } = createInstrumentedSmoothCodec();
			let appPublishCalls = 0;
			const origPublish = config.app.publish.bind(config.app);
			config.app.publish = function (...args) {
				appPublishCalls++;
				return origPublish(...args);
			};
			const udBefore = fakes.reduce((sum, f) => sum + f.stats.getUserDataCalls, 0);
			const sendBefore = fakes.reduce((sum, f) => sum + f.stats.sendCalls, 0);
			try {
				platform.publishWire(topic, 'event', { type: 'shot', n: extraSockets }, codec);
				platform.publishWireBatch(topic, 'event', [
					{ data: { type: 'hit', i: 1 } },
					{ data: { type: 'hit', i: 2 } }
				], codec);
			} finally {
				config.app.publish = origPublish;
			}
			const udDelta = fakes.reduce((sum, f) => sum + f.stats.getUserDataCalls, 0) - udBefore;
			const sendDelta = fakes.reduce((sum, f) => sum + f.stats.sendCalls, 0) - sendBefore;
			return { appPublishCalls, udDelta, sendDelta, counts };
		}

		try {
			const small = measureAt(10);
			const large = measureAt(200);
			// 1 native publishWire + 2 native publishWireBatch entries = 3 app.publish calls at both N=10 and N=200.
			expect(small.appPublishCalls).toBe(3);
			expect(large.appPublishCalls).toBe(3);
			expect(small.udDelta).toBe(0);
			expect(large.udDelta).toBe(0);
			expect(small.sendDelta).toBe(0);
			expect(large.sendDelta).toBe(0);
			expect(small.counts.onAttach).toBe(0);
			expect(large.counts.onAttach).toBe(0);
			expect(small.counts.encode).toBe(0);
			expect(large.counts.encode).toBe(0);
			expect(small.counts.canEncode).toBeGreaterThan(0);

			await barrier(realPeer);
			const jsonFrames = realPeer.client.frames.flatMap((raw) => {
				try { return [JSON.parse(raw)]; } catch { return []; }
			}).filter((f) => f.topic === topic && f.event === 'event');
			expect(jsonFrames).toHaveLength(6);
			expect(jsonFrames[0].data).toEqual({ type: 'shot', n: 10 });
			expect(jsonFrames[3].data).toEqual({ type: 'shot', n: 200 });
			expect(jsonFrames[5].seq).toBe(jsonFrames[0].seq + 5);
			expect(realPeer.binaryFrames).toHaveLength(0);
		} finally {
			for (const f of fakes) {
				state.topicSubscribers.detach(f.ws);
				state.wsConnections.delete(f.ws);
				state.capCounts.adjust(f.ud[WS_CAPS], null);
			}
			realPeer.client.close();
			await expect.poll(() => state.wsConnections.has(realPeer.socket)).toBe(false);
		}
	});

	it('honors excludeWs, epoch, and resume buffers without calling onAttach or encode', async () => {
		const topic = 'smooth-decline-exclude-' + ++serial;
		const peerA = await connect([topic], [SMOOTH_CAPABILITY]);
		const peerB = await connect([topic], [SMOOTH_CAPABILITY]);
		const resumeBuf = { ws: {}, frames: [], overflow: false };
		const bufSet = new Set([resumeBuf]);
		state.resumeBuffers.set(topic, bufSet);
		try {
			const { codec, counts } = createInstrumentedSmoothCodec();

			// 1. Declined publishWire without excludeWs
			platform.publishWire(topic, 'sync', { step: 1 }, codec, { epoch: 42 });
			// 2. Declined publishWire with excludeWs = peerA
			platform.publishWire(topic, 'event', { step: 2 }, codec, { excludeWs: peerA.socket, epoch: 42 });
			// 3. Declined publishWireBatch with per-entry excludeWs
			platform.publishWireBatch(topic, 'event', [
				{ data: { step: 3 }, excludeWs: peerB.socket },
				{ data: { step: 4 }, excludeWs: peerA.socket }
			], codec, { epoch: 42 });

			expect(counts.onAttach).toBe(0);
			expect(counts.encode).toBe(0);

			// Resume buffer captured all 4 frames with seq & epoch
			expect(resumeBuf.frames).toHaveLength(4);
			expect(resumeBuf.frames.map((f) => f.epoch)).toEqual([42, 42, 42, 42]);
			expect(resumeBuf.frames[3].seq).toBe(resumeBuf.frames[0].seq + 3);

			await barrier(peerA);
			await barrier(peerB);
			const firstMessages = peerA.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.filter((f) => f.topic === topic && (f.event === 'sync' || f.event === 'event'));
			const secondMessages = peerB.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.filter((f) => f.topic === topic && (f.event === 'sync' || f.event === 'event'));

			expect(firstMessages.map((m) => m.data.step)).toEqual([1, 3]);
			expect(firstMessages.every((m) => m.epoch === 42)).toBe(true);
			expect(secondMessages.map((m) => m.data.step)).toEqual([1, 2, 4]);
			expect(secondMessages.every((m) => m.epoch === 42)).toBe(true);
			expect(peerA.binaryFrames).toHaveLength(0);
			expect(peerB.binaryFrames).toHaveLength(0);
		} finally {
			state.resumeBuffers.delete(topic);
			peerA.client.close();
			peerB.client.close();
			await expect.poll(() => !state.wsConnections.has(peerA.socket) && !state.wsConnections.has(peerB.socket)).toBe(true);
		}
	});

	it('origin canEncode throw leaves seq, watermark, stats, resume buffer, and onCommit untouched; relay throw is contained', async () => {
		const topic = 'smooth-decline-throw-' + ++serial;
		const peer = await connect([topic], [SMOOTH_CAPABILITY]);
		const resumeBuf = { ws: {}, frames: [], overflow: false };
		state.resumeBuffers.set(topic, new Set([resumeBuf]));
		try {
			const goodCodec = createSmoothWireCodec({ timeSource: () => 2000 });
			// Prime topic so stats/seq/watermark already exist.
			platform.publishWire(topic, 'event', { init: true }, goodCodec);
			const seqBefore = state.topicSeqs.get(topic);
			const watermarkBefore = state.maxSeenSeq.get(topic);
			const statsBefore = { ...state.topicPublishStats.get(topic) };
			const publishedBefore = state.counters.publishCountWindow;
			const resumeBefore = resumeBuf.frames.length;

			const throwingCodec = {
				capability: SMOOTH_CAPABILITY,
				schemaVersion: SMOOTH_SCHEMA_VERSION,
				canEncode() { throw new Error('predicate exploded'); },
				encode: () => null,
				state: goodCodec.state
			};
			let committed = 0;
			expect(() => platform.publishWire(topic, 'event', { bad: 1 }, throwingCodec, { onCommit: () => { committed++; } }))
				.toThrow('predicate exploded');
			expect(() => platform.publishWireBatch(topic, 'event', [{ data: { bad: 1 } }, { data: { bad: 2 } }], throwingCodec, { onCommit: () => { committed++; } }))
				.toThrow('predicate exploded');

			expect(committed).toBe(0);
			expect(state.topicSeqs.get(topic)).toBe(seqBefore);
			expect(state.maxSeenSeq.get(topic)).toBe(watermarkBefore);
			expect(state.topicPublishStats.get(topic)).toEqual(statsBefore);
			expect(state.counters.publishCountWindow).toBe(publishedBefore);
			expect(resumeBuf.frames.length).toBe(resumeBefore);

			// Relay path (`deliverReceived`): throwing canEncode is contained and falls back safely.
			expect(() => platform.deliverReceived(topic, 'event', { relayed: 'after-throw' }, { seq: seqBefore + 10, wire: throwingCodec }))
				.not.toThrow();

			// Relay path (`deliverReceived`): declined event takes native JSON path with 0 onAttach / 0 encode.
			const { codec: spiedCodec, counts } = createInstrumentedSmoothCodec();
			expect(platform.deliverReceived(topic, 'event', { relayed: 'declined-fast' }, { seq: seqBefore + 11, wire: spiedCodec }))
				.toBe(true);
			expect(counts.onAttach).toBe(0);
			expect(counts.encode).toBe(0);

			await barrier(peer);
			const received = peer.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.filter((f) => f.topic === topic && f.event === 'event');
			expect(received.some((f) => f.data?.relayed === 'after-throw' && f.seq === seqBefore + 10)).toBe(true);
			expect(received.some((f) => f.data?.relayed === 'declined-fast' && f.seq === seqBefore + 11)).toBe(true);
		} finally {
			state.resumeBuffers.delete(topic);
			peer.client.close();
			await expect.poll(() => !state.wsConnections.has(peer.socket)).toBe(true);
		}
	});

	it('still encodes accepted smooth events (update, update-batch, ack, remove) and handles partial-decline / non-boolean canEncode cleanly', async () => {
		const topic = 'smooth-decline-accepted-' + ++serial;
		const peer = await connect([topic], [SMOOTH_CAPABILITY]);
		try {
			const codec = createSmoothWireCodec({ timeSource: () => 9000 });
			platform.publishWire(topic, 'update', { key: 'a', data: { x: 1, y: 2 } }, codec);
			platform.publishWireBatch(topic, 'update', [
				{ data: { key: 'a', data: { x: 3, y: 4 } } },
				{ data: { key: 'b', data: { x: 5, y: 6, hp: 99 } } }
			], codec);
			platform.publishWire(topic, 'ack', { id: 1, t: 9000, state: { x: 3, y: 4 } }, codec);
			platform.publishWire(topic, 'remove', { key: 'b' }, codec);
			// Declined event interleaved mid-stream must not disturb binary dictionary state
			platform.publishWire(topic, 'event', { type: 'ping' }, codec);
			platform.publishWire(topic, 'update', { key: 'a', data: { x: 7, y: 8 } }, codec);

			await barrier(peer);
			const dec = new SmoothDecodeDict();
			const decoded = peer.binaryFrames.map((f) => decodeSmooth(f.payload, dec, f.schemaVersion));
			expect(decoded).toHaveLength(5);
			expect(decoded[0]).toEqual({ event: 'update', data: { key: 'a', data: { x: 1, y: 2 } }, t: 9000 });
			expect(decoded[1].event).toBe('update-batch');
			expect(decoded[1].data.updates).toEqual([
				{ key: 'a', data: { x: 3, y: 4 } },
				{ key: 'b', data: { x: 5, y: 6, hp: 99 } }
			]);
			expect(decoded[2]).toEqual({ event: 'ack', data: { id: 1, t: 9000, state: { x: 3, y: 4 } } });
			expect(decoded[3]).toEqual({ event: 'remove', data: { key: 'b' } });
			expect(decoded[4]).toEqual({ event: 'update', data: { key: 'a', data: { x: 7, y: 8 } }, t: 9000 });

			const pingMsg = peer.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.find((f) => f.topic === topic && f.event === 'event');
			expect(pingMsg?.data).toEqual({ type: 'ping' });

			// Non-boolean `undefined` return from canEncode fails open (encodes binary).
			const undefinedPredCap = 'custom.undef-pred:1';
			const p2 = await connect([topic], [undefinedPredCap]);
			try {
				let encodeCalls = 0;
				const undefCodec = {
					capability: undefinedPredCap,
					schemaVersion: 1,
					canEncode: () => undefined,
					encode: () => { encodeCalls++; return Uint8Array.of(9, 8); },
					state: { onAttach: () => ({ ok: true }), onDetach() {} }
				};
				platform.publishWire(topic, 'tick', { n: 1 }, undefCodec);
				expect(encodeCalls).toBe(1);
				await barrier(p2);
				expect(p2.binaryFrames).toHaveLength(1);

				// Partial decline in publishWireBatch: batch returns false, entry 0 false, entry 1 true -> stays stateful.
				let batchEncodes = 0;
				const partialCodec = {
					capability: undefinedPredCap,
					schemaVersion: 1,
					canEncode(ev, d) {
						if (ev === 'mixed-batch') return false;
						return Boolean(d && d.bin === true);
					},
					encode(ev, d) {
						batchEncodes++;
						if (ev === 'mixed-batch') return null;
						return d && d.bin === true ? Uint8Array.of(7) : null;
					},
					state: { onAttach: () => ({ ok: true }), onDetach() {} }
				};
				platform.publishWireBatch(topic, 'mixed', [
					{ data: { bin: false, id: 'j' } },
					{ data: { bin: true, id: 'b' } }
				], partialCodec);
				expect(batchEncodes).toBeGreaterThan(0);
				await barrier(p2);
				expect(p2.binaryFrames).toHaveLength(2);
				const jsonMixed = p2.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
					.find((f) => f.topic === topic && f.event === 'mixed');
				expect(jsonMixed?.data).toEqual({ bin: false, id: 'j' });
			} finally {
				p2.client.close();
				await expect.poll(() => !state.wsConnections.has(p2.socket)).toBe(true);
			}
		} finally {
			peer.client.close();
			await expect.poll(() => !state.wsConnections.has(peer.socket)).toBe(true);
		}
	});
});

describeUWS('stateful codec decline fast-path on testing.js (createTestServer)', () => {
	let server;
	let serial = 0;
	const relayed = [];
	const clients = [];

	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			authorizeWireSubscribe: false,
			__onPublish(msg) {
				relayed.push(msg);
			},
			handler: {
				upgrade: ({ headers }) => ({ token: headers['x-token'] })
			}
		});
	});

	afterAll(async () => {
		for (const client of clients) client.close();
		await server?.close();
	});

	async function connect(topics, caps = []) {
		const token = 'test-decline-' + ++serial;
		const client = await connectRealClient(server.wsUrl, {
			headers: { 'x-token': token }
		});
		clients.push(client);
		const binaryFrames = [];
		client.ws.on('message', (bytes, binary) => {
			if (!binary) return;
			const parsed = parseBinaryFrame(new Uint8Array(bytes));
			if (parsed) binaryFrames.push(parsed);
		});
		expect(await client.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		const socket = [...server.wsConnections].find((ws) => ws.getUserData().token === token);
		expect(socket).toBeDefined();
		if (caps.length > 0) client.send({ type: 'hello', caps });
		for (const [i, topic] of topics.entries()) {
			client.send({ type: 'subscribe', topic, ref: i + 1 });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === i + 1, 2000)).not.toBeNull();
		}
		return { client, socket, binaryFrames };
	}

	async function barrier(target) {
		const ev = 'barrier-' + ++serial;
		server.platform.send(target.socket, 'control', ev, null);
		expect(await target.client.waitFor((f) => f?.event === ev, 2000)).not.toBeNull();
	}

	it('skips onAttach & encode, delivers JSON natively, omits relay codec metadata for declined events, and preserves excludeWs & epoch', async () => {
		const topic = 'test-smooth-decline-' + ++serial;
		const p1 = await connect([topic], [SMOOTH_CAPABILITY]);
		const p2 = await connect([topic], [SMOOTH_CAPABILITY]);
		try {
			const { codec, counts } = createInstrumentedSmoothCodec();
			server.platform.registerWireCodec(codec);
			relayed.length = 0;

			// Declined publishWire (no exclude)
			server.platform.publishWire(topic, 'event', { kind: 'chat', text: 'hi' }, codec, { epoch: 7 });
			expect(counts.onAttach).toBe(0);
			expect(counts.encode).toBe(0);
			expect(relayed).toHaveLength(1);
			expect(relayed[0].capability).toBeUndefined();
			expect(relayed[0].event).toBeUndefined();
			expect(relayed[0].data).toBeUndefined();

			// Declined publishWire (with excludeWs)
			server.platform.publishWire(topic, 'event', { kind: 'chat', text: 'only-p2' }, codec, { excludeWs: p1.socket, epoch: 7 });
			expect(counts.onAttach).toBe(0);
			expect(counts.encode).toBe(0);
			expect(relayed).toHaveLength(2);
			expect(relayed[1].capability).toBeUndefined();
			expect(relayed[1].event).toBeUndefined();
			expect(relayed[1].data).toBeUndefined();

			// Declined publishWireBatch (no exclude + with exclude)
			server.platform.publishWireBatch(topic, 'event', [
				{ data: { kind: 'b', i: 1 } },
				{ data: { kind: 'b', i: 2 } }
			], codec, { epoch: 7 });
			server.platform.publishWireBatch(topic, 'event', [
				{ data: { kind: 'b', i: 3 }, excludeWs: p2.socket },
				{ data: { kind: 'b', i: 4 }, excludeWs: p1.socket }
			], codec, { epoch: 7 });
			expect(counts.onAttach).toBe(0);
			expect(counts.encode).toBe(0);

			// Accepted publishWire carries codec metadata on relay and encodes binary
			server.platform.publishWire(topic, 'update', { key: 'e1', data: { x: 10, y: 20 } }, codec);
			expect(counts.onAttach).toBe(2);
			expect(counts.encode).toBe(2);
			const lastRelay = relayed[relayed.length - 1];
			expect(lastRelay.capability).toBe(SMOOTH_CAPABILITY);
			expect(lastRelay.event).toBe('update');
			expect(lastRelay.data).toEqual({ key: 'e1', data: { x: 10, y: 20 } });

			await barrier(p1);
			await barrier(p2);
			const p1Json = p1.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.filter((f) => f.topic === topic && f.event === 'event');
			const p2Json = p2.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.filter((f) => f.topic === topic && f.event === 'event');
			expect(p1Json.map((m) => m.data.text ?? m.data.i)).toEqual(['hi', 1, 2, 3]);
			expect(p1Json.every((m) => m.epoch === 7)).toBe(true);
			expect(p2Json.map((m) => m.data.text ?? m.data.i)).toEqual(['hi', 'only-p2', 1, 2, 4]);
			expect(p2Json.every((m) => m.epoch === 7)).toBe(true);
			expect(p1.binaryFrames).toHaveLength(1);
			expect(p2.binaryFrames).toHaveLength(1);
		} finally {
			p1.client.close();
			p2.client.close();
			await expect.poll(() => !server.wsConnections.has(p1.socket) && !server.wsConnections.has(p2.socket)).toBe(true);
		}
	});

	it('origin canEncode throw leaves seq untouched and relay throw is contained on testing.js', async () => {
		const topic = 'test-smooth-throw-' + ++serial;
		const peer = await connect([topic], [SMOOTH_CAPABILITY]);
		try {
			const base = createSmoothWireCodec({ timeSource: () => 3000 });
			server.platform.publishWire(topic, 'event', { step: 0 }, base);
			await barrier(peer);
			const firstMsg = peer.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.find((f) => f.topic === topic && f.data?.step === 0);
			const seqBefore = firstMsg.seq;

			const throwingCodec = {
				capability: SMOOTH_CAPABILITY,
				schemaVersion: SMOOTH_SCHEMA_VERSION,
				canEncode() { throw new Error('test origin boom'); },
				encode: () => null,
				state: base.state
			};
			expect(() => server.platform.publishWire(topic, 'event', { step: 1 }, throwingCodec)).toThrow('test origin boom');
			expect(() => server.platform.publishWireBatch(topic, 'event', [{ data: { step: 2 } }], throwingCodec)).toThrow('test origin boom');

			// Next real publish gets seqBefore + 1 (no seq gap from thrown calls)
			server.platform.publishWire(topic, 'event', { step: 3 }, base);

			// Relay throw via deliverReceived & relayPublishWire is contained
			server.platform.registerWireCodec(throwingCodec);
			expect(() => server.platform.deliverReceived(topic, 'event', { step: 4 }, { seq: seqBefore + 20, wire: throwingCodec })).not.toThrow();
			expect(() => server.platform.relayPublishWire(topic, 'event', { step: 5 }, SMOOTH_CAPABILITY, seqBefore + 21, false)).not.toThrow();

			await barrier(peer);
			const msgs = peer.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } })
				.filter((f) => f.topic === topic && f.event === 'event');
			expect(msgs.find((m) => m.data.step === 3)?.seq).toBe(seqBefore + 1);
			expect(msgs.find((m) => m.data.step === 4)?.seq).toBe(seqBefore + 20);
			expect(msgs.find((m) => m.data.step === 5)?.seq).toBe(seqBefore + 21);
		} finally {
			peer.client.close();
			await expect.poll(() => !server.wsConnections.has(peer.socket)).toBe(true);
		}
	});
});
