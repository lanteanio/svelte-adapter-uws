// A delivery policy can take its recipient off a topic while it decides, or be
// slow enough for the application to do so. What the recipient has left is not
// delivered any more, and nobody else notices.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const topics = ['one', 'two', 'three'];
const batch = topics.map((topic, data) => ({ topic, event: 'x', data }));
const codec = { capability: 'left:1', schemaVersion: 1, encode: (_event, data) => Uint8Array.of(data) };
const shared = { ...codec, shared: true };
const stateful = { ...codec, capability: 'left.state:1', state: { onAttach: () => ({}) } };
const publishes = [
	['publish', (platform, topic) => platform.publish(topic, 'x', 1)],
	['deliverReceived', (platform, topic) => platform.deliverReceived(topic, 'x', 1)],
	['publishWire', (platform, topic) => platform.publishWire(topic, 'x', 1, codec)],
	['publishWire on a shared topic', (platform, topic) => platform.publishWire(topic, 'x', 1, shared)],
	['publishWire that skips a socket', (platform, topic) => platform.publishWire(topic, 'x', 1, codec, { excludeWs: {} })],
	['publishWireBatch', (platform, topic) => platform.publishWireBatch(topic, 'x', [{ data: 1 }], codec)],
	['publishWireBatch without a reader of the codec', (platform, topic) => platform.publishWireBatch(topic, 'x', [{ data: 1 }], { ...codec, capability: 'none:1' })],
	['publishGame', (platform, topic) => platform.publishGame({}, topic, 'x', 1)]
];

describe.each(serverSurfaces)('deliveries after a leave on %s', (surface, boot) => {
	const sockets = new Set();
	const clients = [];
	let server, platform, open, relay, policy, mark = 0;

	beforeAll(async () => {
		server = await boot({ open(ws) { sockets.add(ws); } });
		platform = server.platform;
		const built = (file) => import(new URL('./fixture/' + variantOut('default') + '/handler/' + file, import.meta.url).href);
		open = surface === 'built production' ? (await built('state.js')).wsConnections : sockets;
		// As another worker hands on a batch it has published.
		const events = batch.map((item) => ({ topic: item.topic, env: JSON.stringify(item), seq: null, compress: false }));
		relay = surface === 'built production'
			? (await built('lifecycle.js')).relayPublishBatched.bind(null, events, false)
			: () => platform.__relayReceive({ kind: 'publishBatched', events, compress: false });
		platform.authorizeDelivery((ws, delivery) => delivery.topic === 'control' || policy(ws, delivery), { maxPendingBytes: 64 * 1024 * 1024 });
	}, REAL_BOOT_BUDGET_MS);
	afterEach(() => { for (const client of clients.splice(0)) client.close(); });
	afterAll(() => server?.stop());

	async function reader(joins, caps = ['batch']) {
		const before = new Set(open);
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		client.socket = await vi.waitUntil(() => [...open].find((ws) => !before.has(ws)));
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, ...caps] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		for (const topic of joins) expect(await platform.subscribe(client.socket, topic)).toBeNull();
		client.seen = [];
		client.ws.on('message', (raw, binary) => {
			if (binary) return client.seen.push('binary');
			const msg = JSON.parse(raw.toString());
			if (msg.type === 'batch') client.seen.push(msg.events.map((item) => item.topic ?? msg.topic));
			else if (msg.event === 'x') client.seen.push(msg.topic);
		});
		client.received = async () => {
			platform.send(client.socket, 'control', 'mark', ++mark);
			expect(await client.waitFor((frame) => frame?.event === 'mark' && frame.data === mark, 3000)).not.toBeNull();
			return client.seen.splice(0);
		};
		return client;
	}

	const leaves = [
		['platform.unsubscribe', (ws, topic) => platform.unsubscribe(ws, topic)],
		['ws.unsubscribe', (ws, topic) => ws.unsubscribe(topic)]
	];

	describe.each(leaves)('%s', (_name, leave) => {
		const lanes = ['publishBatched', 'deliverReceivedBatch', ...(surface === 'Vite dev' ? [] : ['a relayed batch'])];
		describe.each(lanes)('and %s', (method) => {
			it.each([['inside the policy', false], ['while the policy decides', true]])('%s', async (_when, slow) => {
				const leaving = await reader(topics);
				const staying = await reader(topics);
				const asked = [];
				let done = false;
				policy = (ws, { topic }) => {
					if (ws === staying.socket) return true;
					asked.push(topic);
					// As an application that checks the membership would answer.
					if (!ws.isSubscribed(topic)) return false;
					if (done) return true;
					done = true;
					if (!slow) { leave(ws, 'two'); return true; }
					return new Promise((resolve) => setTimeout(() => { leave(ws, 'two'); resolve(true); }, 10));
				};
				if (method in platform) platform[method](batch);
				else relay();
				platform.publish('three', 'x', 'later');
				expect((await leaving.received()).flat()).toEqual(['one', 'three', 'three']);
				expect(await staying.received()).toEqual([topics, 'three']);
				expect(asked).not.toContain('two');
			});
		});
	});

	describe.each(leaves)('%s', (_name, leave) => {
		it.each(publishes)('and %s', async (name, publish) => {
			const room = 'room-' + name;
			const leaving = await reader([room, 'after'], [codec.capability]);
			const staying = await reader([room, 'after'], [codec.capability]);
			const answer = Promise.withResolvers();
			let asked = 0;
			policy = (ws, { topic }) => {
				if (ws !== leaving.socket || topic !== room) return true;
				asked++;
				return answer.promise;
			};
			publish(platform, room);
			publish(platform, room);
			platform.publish('after', 'x', 1);
			leave(leaving.socket, room);
			answer.resolve(true);
			expect(await leaving.received()).toEqual(['after']);
			expect(asked).toBe(1);
			expect(await staying.received()).toHaveLength(3);
		});
	});

	it.each([['JSON', 'other:1'], ['binary', codec.capability]])('still delivers a held %s frame of a shared codec to its only reader once that is back', async (_form, capability) => {
		const room = 'back-' + _form;
		const client = await reader([room], [capability]);
		await reader(['elsewhere'], [codec.capability]);
		policy = () => true;
		platform.publishWire(room, 'x', 1, shared);
		await client.received();
		const answer = Promise.withResolvers();
		const asked = [];
		policy = (ws, { topic }) => {
			if (ws !== client.socket) return true;
			asked.push(topic);
			return answer.promise;
		};
		platform.publishWire(room, 'x', 2, shared);
		platform.unsubscribe(client.socket, room);
		expect(await platform.subscribe(client.socket, room)).toBeNull();
		answer.resolve(true);
		expect(asked).toEqual([room]);
		expect(await client.received()).toEqual([capability === codec.capability && surface !== 'Vite dev' ? 'binary' : room]);
	});

	it('still delivers what was addressed to the connection or continues its codec state', async () => {
		const client = await reader(['room', 'after'], [stateful.capability]);
		const answer = Promise.withResolvers();
		policy = (_ws, { topic }) => topic === 'room' ? answer.promise : true;
		platform.send(client.socket, 'room', 'x', 1);
		platform.publishWire('room', 'x', 1, stateful);
		platform.publish('after', 'x', 1);
		platform.unsubscribe(client.socket, 'room');
		answer.resolve(true);
		expect(await client.received()).toEqual(surface === 'Vite dev' ? ['room', 'after'] : ['room', 'binary', 'after']);
	});

	it('delivers nothing of a batch whose topics are all gone, and what follows it', async () => {
		const client = await reader([...topics, 'after']);
		const answer = Promise.withResolvers();
		policy = (_ws, { topic }) => topic === 'one' ? answer.promise : true;
		platform.publishBatched(batch);
		platform.publish('after', 'x', 1);
		for (const topic of topics) platform.unsubscribe(client.socket, topic);
		answer.resolve(true);
		expect(await client.received()).toEqual(['after']);
		expect(platform.bufferedAmount(client.socket)).toBe(0);
	});

	it.each([['reads at once', false], ['reads later', true]])('leaves a topic out of the later frames of a split batch for a client that %s', async (_when, slow) => {
		const client = await reader(topics);
		const big = 'x'.repeat(700_000);
		policy = (ws, { topic }) => {
			if (topic === 'one') platform.unsubscribe(ws, 'three');
			return ws.isSubscribed(topic);
		};
		if (slow) client.ws.pause();
		// More than the kernel takes from a paused client, so the rest is held.
		platform.publishBatched(topics.map((topic, i) => ({ topic, event: 'x', data: slow && !i ? big.repeat(30) : big })));
		if (slow) setTimeout(() => client.ws.resume(), 50);
		expect((await client.received()).flat()).toEqual(['one', 'two']);
	});

	it('still closes a connection whose policy takes it off the topic and refuses', async () => {
		const client = await reader(topics);
		const closed = new Promise((resolve) => client.ws.on('close', resolve));
		policy = (ws, { topic }) => { platform.unsubscribe(ws, topic); return false; };
		platform.publishBatched(batch);
		expect(await closed).toBe(1013);
		expect(client.seen).toEqual([]);
	});
});

it('keeps the compression of each event of a grouped frame that is taken apart', () => {
	const left = new Set();
	const sent = [];
	const ws = {
		getBufferedAmount: () => 0,
		isSubscribed: (topic) => !left.has(topic),
		send(payload, _binary, compress) { sent.push([JSON.parse(payload).topic, compress]); return 1; }
	};
	const gate = createDeliveryAuthorization();
	gate.configure((_ws, { topic }) => { if (topic === 'one') left.add('two'); return true; });
	const audience = topics.map((topic) => ({
		topic, compress: topic !== 'three', env: JSON.stringify({ topic, event: 'x', data: 'x'.repeat(4096) })
	}));
	const frame = '{"type":"batch","events":[' + audience.map((item) => item.env).join() + ']}';
	expect(gate.send(ws, frame, false, false, null, gate.cache(), null, audience)).toBe(0);
	expect(sent).toEqual([['one', true], ['three', false]]);
	expect(gate.holding).toBe(0);
});
