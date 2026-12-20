import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const { createTestServer } = hasUWS ? await import('../src/testing.js') : {};
const topics = ['user:1', 'user:2', 'user:3'];
const events = topics.map((topic, index) => ({ topic, event: 'update', data: index }));
const caps = ['batch'];

function positions() {
	const point = {};
	return [1, 2].map(x => ({
		topic: topics[0], event: 'update',
		get data() { point.x = x; return point; }
	}));
}

describe.runIf(hasUWS).each(['production', 'createTestServer'])('%s topic delivery', (surface) => {
	let origin, runtime, platform, sockets, received;
	const clients = [];
	beforeAll(async () => {
		origin = await createTestServer({ __onPublish(frame) { received = frame; } });
		if (surface === 'production') {
			runtime = await startRealRuntime({ variant: 'revoke' });
			const dir = path.resolve('test/fixture', variantOut('revoke'), 'handler');
			sockets = (await import(pathToFileURL(path.join(dir, 'state.js')).href)).wsConnections;
			platform = (await import(pathToFileURL(path.join(dir, 'platform.js')).href)).platform;
		} else {
			runtime = await createTestServer();
			sockets = runtime.wsConnections;
			platform = runtime.platform;
		}
	}, REAL_BOOT_BUDGET_MS);

	afterEach(async () => {
		for (const client of clients.splice(0)) client.close();
		await expect.poll(() => sockets.size).toBe(0);
	});
	afterAll(async () => {
		await origin?.close();
		if (surface === 'production') await runtime?.stop();
		else await runtime?.close();
	});

	async function connect(joins, capabilities = []) {
		const previous = new Set(sockets);
		const client = await connectRealClient(runtime.wsUrl);
		clients.push(client);
		if (capabilities.length) client.send({ type: 'hello', caps: capabilities });
		joins.forEach((topic, ref) => client.send({ type: 'subscribe', topic, ref: ref + 1 }));
		expect(await client.waitFor(f => f?.type === 'subscribed' && f.ref === joins.length, 5000)).not.toBeNull();
		client.socket = [...sockets].find(socket => !previous.has(socket));
		return client;
	}

	function relay(messages) {
		received = null;
		origin.platform.publishBatched(messages);
		expect(received?.kind).toBe('publishBatched');
		if (surface === 'production') runtime.handler.relayPublishBatched(received.events, received.compress);
		else platform.__relayReceive(received);
	}

	// A direct send on the same connection bounds the complete set of frames.
	async function deliveries(peer) {
		platform.send(peer.socket, 'control', 'end', null);
		expect(await peer.waitFor(f => f?.event === 'end', 5000)).not.toBeNull();
		return peer.frames.map(raw => JSON.parse(raw)).filter(f => f.type === 'batch' || f.event === 'update');
	}

	it('uses memberships after serialization and prepares each event once', async () => {
		const peer = await connect(topics, caps);
		let calls = 0;
		const commits = [];
		const data = { toJSON() {
			calls++;
			peer.socket.unsubscribe(topics[0]);
			return 0;
		} };
		platform.publishBatched([{ ...events[0], data }, ...events.slice(1)], { onCommit: entry => commits.push(entry.topic) });
		expect(calls).toBe(1);
		expect(commits).toEqual(topics);
		expect(await deliveries(peer)).toMatchObject(events.slice(1));
	});

	it('keeps destinations and commit arguments stable across application callbacks', async () => {
		const first = await connect([topics[0]], caps);
		const other = await connect([topics[1]], caps);
		const later = { ...events[0], data: 2 };
		const commits = [];
		const data = { toJSON() {
			Object.assign(later, { topic: topics[1], event: 'changed', data: 3 });
			return 0;
		} };
		const input = [{ ...events[0], data }, later];
		platform.publishBatched(input, { onCommit(entry) {
			input.length = 0;
			commits.push(entry);
		} });
		const second = { ...events[0], data: 2 };
		expect(commits[1]).toMatchObject(second);
		expect(await deliveries(first)).toMatchObject([{ type: 'batch', events: [events[0], second] }]);
		expect(await deliveries(other)).toEqual([]);
	});

	it('serializes each getter before the next one reuses its object', async () => {
		const peer = await connect([topics[0]], caps);
		platform.publishBatched(positions());
		expect(await deliveries(peer)).toMatchObject([{ events: [{ data: { x: 1 } }, { data: { x: 2 } }] }]);
	});

	it('commits individual publications in order on a mixed audience', async () => {
		const peer = await connect(topics, caps);
		await connect([topics[0]], caps);
		platform.publishBatched(events, { onCommit({ index }) {
			if (index === 0) peer.socket.unsubscribe(topics[1]);
		} });
		expect(await deliveries(peer)).toMatchObject([events[0], events[2]]);
	});

	describe.each(['local', 'relayed'])('%s', route => {
		const publish = messages => route === 'local' ? platform.publishBatched(messages) : relay(messages);

		it('delivers each event only to its own subscribers', async () => {
			const peers = [];
			for (const topic of topics) {
				const peer = await connect(['control'], caps);
				peer.socket.subscribe(topic);
				peers.push(peer);
			}
			publish(events);
			for (const [i, peer] of peers.entries()) expect(await deliveries(peer)).toMatchObject([events[i]]);
		});

		it('splits the events when a direct subscriber holds only the first topic', async () => {
			const all = await connect(topics, caps);
			const one = await connect(['control'], caps);
			one.socket.subscribe(topics[0]);
			publish(events);
			expect(await deliveries(one)).toMatchObject([events[0]]);
			expect(await deliveries(all)).toMatchObject(events);
		});

		it('distinguishes different members with equal topic counts', async () => {
			const first = await connect(topics, caps);
			const other = await connect(['control'], caps);
			for (const topic of topics.slice(1)) {
				first.socket.unsubscribe(topic);
				other.socket.subscribe(topic);
			}
			publish(events);
			expect(await deliveries(first)).toMatchObject([events[0]]);
			expect(await deliveries(other)).toMatchObject(events.slice(1));
		});

		it('sends individual events to a client without a hello', async () => {
			const plain = await connect(['control']);
			plain.socket.subscribe(topics[0]);
			publish([events[0]]);
			expect(await deliveries(plain)).toMatchObject([events[0]]);
		});

		it('keeps a shared frame for live members when the walk includes a closed socket', async () => {
			const stale = await connect(topics, caps);
			stale.close();
			await expect.poll(() => sockets.has(stale.socket)).toBe(false);
			expect(() => stale.socket.isSubscribed(topics[0])).toThrow();
			const healthy = await connect(['control'], caps);
			for (const topic of topics) healthy.socket.subscribe(topic);
			sockets.add(stale.socket);
			try {
				publish(events);
			} finally {
				sockets.delete(stale.socket);
			}
			expect(await deliveries(healthy)).toMatchObject([{ type: 'batch', events }]);
		});

		it('uses one frame when the same clients hold every topic', async () => {
			const direct = await connect(['control'], caps);
			const tracked = await connect(topics, caps);
			const both = await connect([topics[0]], caps);
			for (const topic of topics.slice(1)) both.socket.subscribe(topic);
			for (const topic of topics) direct.socket.subscribe(topic);
			publish(events);
			for (const peer of [direct, tracked, both]) expect(await deliveries(peer)).toMatchObject([{ type: 'batch', events }]);
		});

		it('hoists a topic only for peers that negotiated it', async () => {
			const plain = await connect(['control'], caps);
			const hoist = await connect([topics[0]], ['batch', 'batch.hoist:1']);
			plain.socket.subscribe(topics[0]);
			publish([events[0]]);
			expect(await deliveries(plain)).toMatchObject([{ type: 'batch', events: [events[0]] }]);
			const frames = await deliveries(hoist);
			expect(frames).toMatchObject([{ type: 'batch', topic: topics[0], events: [{ data: 0 }] }]);
			expect(frames[0].events[0]).not.toHaveProperty('topic');
		});
	});

	it('uses the next recipient\'s current memberships after a delivery policy runs', async () => {
		const first = await connect(topics, caps);
		const other = await connect(topics, caps);
		const unrelated = await connect(['control'], caps);
		let changed = false;
		platform.authorizeDelivery(ws => {
			if (ws === first.socket && !changed) {
				changed = true;
				other.socket.unsubscribe(topics[0]);
				platform.publishBatched(positions());
			}
			return true;
		});
		const reads = vi.spyOn(unrelated.socket, 'getUserData');
		try {
			platform.publishBatched(events);
			relay([events[0]]);
			if (surface === 'production') expect(reads).not.toHaveBeenCalled();
		} finally {
			reads.mockRestore();
		}
		expect(changed).toBe(true);
		expect(await deliveries(first)).toMatchObject([
			{ type: 'batch', events },
			{ events: [{ data: { x: 1 } }, { data: { x: 2 } }] },
			{ events: [events[0]] }
		]);
		expect(await deliveries(other)).toMatchObject(events.slice(1));
		expect(await deliveries(unrelated)).toEqual([]);
	});
});

describe.runIf(hasUWS)('test server publication accounting', () => {
	it.each([1, 2])('uses actual per-topic recipients at a delivery limit of %i', async limit => {
		const relayed = [];
		const commits = [];
		const server = await createTestServer({
			egress: { windowMs: 60000, topic: { deliveries: limit } },
			__onPublish(frame) { relayed.push(frame); }
		});
		const clients = [];
		try {
			for (const joins of [topics, [topics[1]]]) {
				const previous = new Set(server.wsConnections);
				const client = await connectRealClient(server.wsUrl);
				clients.push(client);
				client.send({ type: 'hello', caps });
				client.send({ type: 'subscribe', topic: 'control', ref: 1 });
				expect(await client.waitFor(f => f?.type === 'subscribed', 5000)).not.toBeNull();
				const socket = [...server.wsConnections].find(ws => !previous.has(ws));
				for (const topic of joins) socket.subscribe(topic);
			}
			server.platform.publishBatched(events, { onCommit(entry) { commits.push(entry.topic); } });
			expect(server.platform.pressure.egress.deliveries).toBe(limit === 1 ? 0 : 4);
			expect(commits).toEqual(limit === 1 ? [] : topics);
			expect(relayed.map(f => [f.kind, f.topic])).toEqual(limit === 1 ? [] : topics.map(t => ['publish', t]));
		} finally {
			for (const client of clients) client.close();
			await server.close();
		}
	});
});
