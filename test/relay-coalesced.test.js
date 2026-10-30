// platform.relayCoalesced outside a real cluster: single-process production,
// vite dev and createTestServer send nothing and return false, so their output
// is unchanged; createTestServer under the cluster simulator's relay hook
// carries the value
// to the other server, which re-coalesces it onto its own subscribers. The
// relay-ring codec round-trips the coalesced frame kind. The real two-worker
// runtime is covered by relay-coalesced-real.test.js.

import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { decodeRelayFrame, encodePublishCoalescedFrame } from '../src/runtime/relay-ring.js';
import { createClusterBus, createClusterRelay } from '../src/runtime/sim-cluster.js';
import { variantOut } from './fixture/variants.js';

const describeUWS = hasUWS ? describe : describe.skip;
let teardown = [];

afterEach(async () => {
	for (const fn of teardown.reverse()) {
		try { await fn(); } catch { /* already down */ }
	}
	teardown = [];
});

const NUL = String.fromCharCode(0);

/** The coalesced-topic shape: local sendCoalesced loop, then one relayCoalesced. */
function coalescedHandler() {
	return {
		message(ws, { data, platform }) {
			const msg = JSON.parse(Buffer.from(data).toString());
			if (msg.type !== 'coalesced-broadcast') return;
			const key = msg.topic + NUL + (msg.key == null ? '' : msg.key);
			platform.forEachSubscriber(msg.topic, (peer) => {
				platform.sendCoalesced(peer, { key, topic: msg.topic, event: 'coalesced', data: msg.payload });
			});
			const relayed = platform.relayCoalesced(msg.topic, 'coalesced', msg.payload, msg.key);
			platform.send(ws, 'probe', 'coalesced-ack', { nonce: msg.nonce, relayed });
		}
	};
}

async function client(url) {
	const ws = new WebSocket(url);
	const frames = [];
	ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())); } catch {} });
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	teardown.push(() => ws.terminate());
	const until = async (predicate, ms = 5000) => {
		const deadline = Date.now() + ms;
		while (Date.now() < deadline) {
			const hit = frames.find(predicate);
			if (hit !== undefined) return hit;
			await new Promise((r) => setTimeout(r, 5));
		}
		throw new Error('timed out');
	};
	let ref = 0;
	return {
		frames,
		until,
		send: (m) => ws.send(JSON.stringify(m)),
		async subscribe(topic) {
			const r = ++ref;
			ws.send(JSON.stringify({ type: 'subscribe', topic, ref: r }));
			await until((f) => f.type === 'subscribed' && f.topic === topic);
		}
	};
}

let nonce = 0;
async function coalesced(c, message) {
	const wanted = ++nonce;
	c.send({ type: 'coalesced-broadcast', nonce: wanted, ...message });
	return (await c.until((f) => f.event === 'coalesced-ack' && f.data?.nonce === wanted)).data;
}

const valuesOf = (c, topic) => c.frames.filter((f) => f.topic === topic && f.event === 'coalesced').map((f) => f.data);

describe('relay frame codec', () => {
	it('round-trips a coalesced frame, multibyte text included', () => {
		const frame = encodePublishCoalescedFrame('zimmer:übung', 'cursör', 'schlüssel', '{"x":1,"ä":"ö"}');
		expect(decodeRelayFrame(frame)).toEqual({
			type: 'publish-coalesced', topic: 'zimmer:übung', event: 'cursör', key: 'schlüssel', json: '{"x":1,"ä":"ö"}'
		});
		expect(decodeRelayFrame(encodePublishCoalescedFrame('t', 'e', '', 'null')))
			.toEqual({ type: 'publish-coalesced', topic: 't', event: 'e', key: '', json: 'null' });
	});
});

describeUWS('platform.relayCoalesced without a sibling', () => {
	it('createTestServer sends nothing beyond the local loop and returns false', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler: coalescedHandler() });
		teardown.push(() => server.close());
		const a = await client(server.wsUrl);
		await a.subscribe('room');
		const ack = await coalesced(a, { topic: 'room', key: 'k', payload: { n: 1 } });
		expect(ack.relayed).toBe(false);
		await new Promise((r) => setTimeout(r, 30));
		expect(valuesOf(a, 'room')).toEqual([{ n: 1 }]);
		expect(() => server.platform.relayCoalesced('bad"name', 'e', 1)).toThrow(/invalid character/);
		expect(() => server.platform.relayCoalesced(1, 'e', 1)).toThrow(TypeError);
		// Not serialized without a sibling: single-process pays nothing for it.
		expect(server.platform.relayCoalesced('room', 'e', { n: 1n })).toBe(false);
	});

	it('single-process production returns false and validates names', async () => {
		const runtime = await startRealRuntime({ variant: 'default' });
		teardown.push(() => runtime.stop());
		// The built platform module: the same instance the running runtime uses.
		const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
		const { platform } = await import(pathToFileURL(path.join(fixtureDir, variantOut('default'), 'handler', 'platform.js')).href);
		expect(typeof platform.relayCoalesced).toBe('function');
		expect(platform.relayCoalesced('room', 'e', { n: 1 }, 'k')).toBe(false);
		expect(platform.relayCoalesced('room', 'e', { n: 1n })).toBe(false);
		expect(() => platform.relayCoalesced('bad"name', 'e', 1)).toThrow(/invalid character/);
		expect(() => platform.relayCoalesced('room', 2, 1)).toThrow(TypeError);
	}, REAL_BOOT_BUDGET_MS);
});

describe('platform.relayCoalesced under vite dev', () => {
	it('sends nothing beyond the local loop, returns false and validates names', async () => {
		const { createServer } = await import('node:http');
		const mod = await import('../src/vite.js');
		const plugin = mod.default({ allowedOrigins: '*', handler: '/virtual-ws-handler' });
		const httpServer = createServer();
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		teardown.push(() => new Promise((resolve) => httpServer.close(() => resolve(undefined))));
		let devPlatform = null;
		const handler = coalescedHandler();
		const loaded = {
			message(ws, ctx) {
				devPlatform = ctx.platform;
				return handler.message(ws, ctx);
			}
		};
		await plugin.configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return { default: loaded, ...loaded }; }
		});
		const a = await client('ws://127.0.0.1:' + httpServer.address().port + '/ws');
		await a.subscribe('room');
		const ack = await coalesced(a, { topic: 'room', key: 'k', payload: { n: 1 } });
		expect(ack.relayed).toBe(false);
		await new Promise((r) => setTimeout(r, 30));
		expect(valuesOf(a, 'room')).toEqual([{ n: 1 }]);
		expect(() => devPlatform.relayCoalesced('bad"name', 'e', 1)).toThrow(/invalid character/);
		expect(() => devPlatform.relayCoalesced('room', 2, 1)).toThrow(TypeError);
		expect(devPlatform.relayCoalesced('room', 'e', { n: 1n })).toBe(false);
	});
});

describeUWS('platform.relayCoalesced under the cluster simulator relay', () => {
	it('re-coalesces onto the other server once, in order, with the origin key', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const bus = createClusterBus({ faultEngine: { plan: (payload) => [{ delayMs: 0, payload }] } });
		const servers = [];
		for (const workerId of [1, 2]) {
			const relay = createClusterRelay({ workerId, bus });
			const server = await createTestServer({ handler: coalescedHandler(), __onPublish: relay.onPublish });
			teardown.push(() => server.close());
			bus.register(workerId, (frame) => server.platform.__relayReceive(frame));
			servers.push(server);
		}
		const a = await client(servers[0].wsUrl);
		const b = await client(servers[1].wsUrl);
		await a.subscribe('room');
		await b.subscribe('room');
		for (let n = 1; n <= 3; n++) {
			const ack = await coalesced(a, { topic: 'room', key: 'k', payload: { n } });
			expect(ack.relayed).toBe(true);
		}
		await coalesced(a, { topic: 'room', payload: { keyless: true } });
		await b.until((f) => f.data?.keyless === true);
		expect(valuesOf(a, 'room')).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }, { keyless: true }]);
		expect(valuesOf(b, 'room')).toEqual(valuesOf(a, 'room'));
		expect(b.frames.find((f) => f.event === 'coalesced')).not.toHaveProperty('seq');
		expect(() => servers[0].platform.relayCoalesced('room', 'e', { n: 1n })).toThrow(TypeError);
	});

	it('re-coalesces through the receiving server\'s delivery policy, held until it decides', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const bus = createClusterBus({ faultEngine: { plan: (payload) => [{ delayMs: 0, payload }] } });
		const servers = [];
		const decided = [];
		for (const workerId of [1, 2]) {
			const relay = createClusterRelay({ workerId, bus });
			const server = await createTestServer({ handler: coalescedHandler(), __onPublish: relay.onPublish });
			teardown.push(() => server.close());
			bus.register(workerId, (frame) => server.platform.__relayReceive(frame));
			servers.push(server);
		}
		const b = await client(servers[1].wsUrl);
		await b.subscribe('room');
		// An asynchronous policy on the receiving server only: every relayed
		// value is decided there before it reaches the socket.
		servers[1].platform.authorizeDelivery((_ws, delivery) => {
			if (delivery.event !== 'coalesced') return true;
			decided.push(delivery.data);
			return new Promise((resolve) => setTimeout(() => resolve(true), 20));
		});
		const a = await client(servers[0].wsUrl);
		await coalesced(a, { topic: 'room', key: 'k', payload: { n: 1 } });
		await b.until((f) => f.event === 'coalesced');
		expect(decided).toEqual([{ n: 1 }]);
		expect(valuesOf(b, 'room')).toEqual([{ n: 1 }]);
	});
});
