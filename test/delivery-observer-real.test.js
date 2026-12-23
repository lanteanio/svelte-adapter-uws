// platform.observeDelivery is asked once about each event before this worker
// sends it to the subscribers of the topic, and told once what became of it.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const codec = { capability: 'observe:1', schemaVersion: 1, encode: (_event, data) => Uint8Array.of(data) };
const unread = { ...codec, capability: 'observe.unread:1' };
const shared = { ...codec, shared: true };
const stateful = {
	...codec, capability: 'observe.state:1', state: { onAttach: () => ({}) },
	encode: (event, data) => (event === 'x-batch' ? null : Uint8Array.of(data))
};
const caps = [HELLO_OK_CAP, 'batch', codec.capability, stateful.capability];

// Each publishes 7 as event x. `skipped` lanes leave the first reader out.
const publishes = [
	['publish', (p, topic) => p.publish(topic, 'x', 7)],
	['batch', (p, topic) => p.batch([{ topic, event: 'x', data: 7 }])],
	['publishBatched', (p, topic) => p.publishBatched([{ topic, event: 'x', data: 7 }])],
	['deliverReceived', (p, topic) => p.deliverReceived(topic, 'x', 7)],
	['deliverReceived with a codec', (p, topic) => p.deliverReceived(topic, 'x', 7, { wire: codec })],
	['deliverReceivedBatch', (p, topic) => p.deliverReceivedBatch([{ topic, event: 'x', data: 7 }])],
	['publishWire', (p, topic) => p.publishWire(topic, 'x', 7, codec)],
	['publishWire without a reader of the codec', (p, topic) => p.publishWire(topic, 'x', 7, unread)],
	['publishWire of a codec that declines', (p, topic) => p.publishWire(topic, 'x', 7, { ...codec, encode: () => null })],
	['publishWire on a shared topic', (p, topic) => p.publishWire(topic, 'x', 7, shared)],
	['publishWire with a stateful codec', (p, topic) => p.publishWire(topic, 'x', 7, stateful)],
	['publishWire that skips a socket', (p, topic, ws) => p.publishWire(topic, 'x', 7, codec, { excludeWs: ws }), 'skipped'],
	['publishWireBatch', (p, topic) => p.publishWireBatch(topic, 'x', [{ data: 7 }], codec)],
	['publishWireBatch with a stateful codec', (p, topic) => p.publishWireBatch(topic, 'x', [{ data: 7 }], stateful)],
	['publishWireBatch without a reader of the codec', (p, topic) => p.publishWireBatch(topic, 'x', [{ data: 7 }], { ...stateful, capability: 'observe.unread:1' })],
	['publishWireBatch that skips a socket', (p, topic, ws) => p.publishWireBatch(topic, 'x', [{ data: 7, excludeWs: ws }], stateful), 'skipped'],
	['publishGame', (p, topic, ws) => p.publishGame(ws, topic, 'x', 7), 'skipped']
];

describe.each(serverSurfaces)('platform.observeDelivery on %s', (surface, boot) => {
	const sockets = new Set();
	const clients = [];
	const relays = [];
	let server, platform, open, stop, resuming, state, mark = 0, rooms = 0;

	beforeAll(async () => {
		server = await boot({ open(ws) { sockets.add(ws); }, resume: () => resuming?.() });
		platform = server.platform;
		const built = (file) => import(new URL('./fixture/' + variantOut('default') + '/handler/' + file, import.meta.url).href);
		if (surface === 'built production') state = await built('state.js');
		open = state?.wsConnections ?? sockets;
		if (surface === 'Vite dev') return;
		platform.registerWireCodec(codec);
		// What another worker has published, as the relay hands it to this one.
		const received = surface === 'built production'
			? await built('lifecycle.js')
			: {
				relayPublish: (topic, envelope, compress, seq, capability, event, data) => platform.__relayReceive({ topic, envelope, compress, seq, capability, event, data }),
				relayPublishBatched: (events) => platform.__relayReceive({ kind: 'publishBatched', events }),
				relayPublishCoalesced: (topic, event, key, json) => platform.__relayReceive({ kind: 'coalesced', topic, event, key, json })
			};
		const env = (topic) => JSON.stringify({ topic, event: 'x', data: 7 });
		relays.push(
			['a relayed event', (_p, topic) => received.relayPublish(topic, env(topic), false, null)],
			['a relayed event with a codec', (_p, topic) => received.relayPublish(topic, env(topic), false, null, codec.capability, 'x', 7)],
			['a relayed batch', (_p, topic) => received.relayPublishBatched([{ topic, env: env(topic), seq: null }], false)],
			['a relayed coalesced value', (_p, topic) => received.relayPublishCoalesced(topic, 'x', '', '7')]
		);
	}, REAL_BOOT_BUDGET_MS);
	afterEach(() => {
		stop?.();
		stop = undefined;
		vi.restoreAllMocks();
		for (const client of clients.splice(0)) client.close();
	});
	afterAll(() => server?.stop());

	async function reader(...topics) {
		const before = new Set(open);
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		client.socket = await vi.waitUntil(() => [...open].find((ws) => !before.has(ws)));
		client.send({ type: 'hello', caps });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		for (const topic of topics) expect(await platform.subscribe(client.socket, topic)).toBeNull();
		client.seen = [];
		client.ws.on('message', (raw, binary) => {
			if (binary) return client.seen.push(raw.at(-1));
			const msg = JSON.parse(raw.toString());
			for (const item of msg.type === 'batch' ? msg.events : [msg]) if ((item.event ?? msg.event) === 'x') client.seen.push(item.data);
		});
		client.received = async () => {
			platform.send(client.socket, 'control', 'mark', ++mark);
			expect(await client.waitFor((frame) => frame?.event === 'mark' && frame.data === mark, 3000)).not.toBeNull();
			return client.seen.splice(0);
		};
		return client;
	}
	const room = () => 'room-' + ++rooms;

	// `answer` decides; the outcome of what it lets through lands in `log`.
	function observe(answer = () => true) {
		const log = [];
		stop = platform.observeDelivery((delivery) => {
			log.push(delivery);
			if (answer(delivery) === false) return false;
			return (accepted) => { log.push(accepted); };
		});
		return log;
	}

	it('asks about every kind of publish, refuses it and reports it once', async () => {
		for (const [name, publish, skipped] of [...publishes, ...relays]) {
			const topic = room();
			const first = await reader(topic);
			const second = await reader(topic);
			const delivery = { topic, event: 'x', data: 7, recipients: skipped ? 1 : 2 };

			const log = observe();
			publish(platform, topic, first.socket);
			expect(log, name).toEqual([delivery, true]);
			expect(await first.received(), name).toEqual(skipped ? [] : [7]);
			expect(await second.received(), name).toEqual([7]);
			stop();

			const refused = observe(() => false);
			publish(platform, topic, first.socket);
			expect(refused, name).toEqual([delivery]);
			expect(await first.received(), name).toEqual([]);
			expect(await second.received(), name).toEqual([]);
			stop();

			// Everybody leaves while it decides.
			const left = observe(() => { for (const { socket } of [first, second]) platform.unsubscribe(socket, topic); });
			publish(platform, topic, first.socket);
			expect(left, name).toEqual([delivery, false]);
			// Nobody is there any more.
			publish(platform, topic, first.socket);
			expect(left, name).toHaveLength(2);
			expect(await second.received(), name).toEqual([]);
			stop();
			for (const client of clients.splice(0)) client.close();
		}
	}, 60000);

	it('does not keep a refused event for a client that is resuming', async () => {
		const topic = room();
		const other = await reader(topic);
		const entered = Promise.withResolvers();
		const resumed = Promise.withResolvers();
		resuming = () => { entered.resolve(); return resumed.promise; };
		// The built server has a handler of its own, so the frames it holds are read directly.
		const held = { ws: {}, frames: [] };
		let client;
		if (state) state.resumeBuffers.set(topic, new Set([held]));
		else {
			client = await reader();
			await platform.checkSubscribe(client.socket, topic, { grant: true });
			client.send({ type: 'subscribe', topic, ref: 1, recover: { offset: 0 } });
			await entered.promise;
		}
		observe(({ data }) => data !== 7);
		for (const [, publish] of [...publishes, ...relays]) publish(platform, topic, {});
		platform.publish(topic, 'x', 8);
		resumed.resolve();
		resuming = undefined;
		if (state) {
			state.resumeBuffers.delete(topic);
			expect(held.frames).toHaveLength(1);
		} else expect(await client.waitFor((frame) => frame?.event === 'x', 3000)).not.toBeNull();
		if (client) expect(await client.received()).toEqual([8]);
		expect(await other.received()).toEqual([8]);
	});

	it('decides about each event of a batch', async () => {
		const topics = [room(), room(), room()];
		const all = await reader(...topics);
		const one = await reader(topics[0]);
		const messages = topics.map((topic, data) => ({ topic, event: 'x', data }));
		const batches = [
			() => platform.publishBatched(messages),
			() => platform.publishBatched(messages, { onCommit() {} }),
			() => platform.deliverReceivedBatch(messages)
		];
		for (const publish of batches) {
			const log = observe(({ data }) => data !== 1);
			publish();
			expect(log.filter((entry) => typeof entry === 'object').map(({ data, recipients }) => [data, recipients])).toEqual([[0, 2], [1, 1], [2, 1]]);
			expect(log.filter((entry) => typeof entry === 'boolean')).toEqual([true, true]);
			expect(await all.received()).toEqual([0, 2]);
			expect(await one.received()).toEqual([0]);
			stop();
		}
		// A getter may hand out one object over and over.
		const reused = {};
		const log = observe();
		platform.publishBatched([1, 2].map((n) => ({ topic: topics[1], event: 'x', get data() { return Object.assign(reused, { n }); } })));
		expect(log.slice(0, 2).map(({ data }) => data)).toEqual([{ n: 1 }, { n: 2 }]);
		expect(await all.received()).toEqual([{ n: 1 }, { n: 2 }]);
		stop();
		for (const wire of [codec, stateful, unread]) {
			const log = observe(({ data }) => data !== 1);
			platform.publishWireBatch(topics[0], 'x', [{ data: 0 }, { data: 1 }, { data: 2, excludeWs: one.socket }], wire);
			expect(log.filter((entry) => typeof entry === 'object').map(({ data, recipients }) => [data, recipients])).toEqual([[0, 2], [1, 2], [2, 1]]);
			expect(log.filter((entry) => typeof entry === 'boolean')).toEqual([true, true]);
			expect(await all.received()).toEqual([0, 2]);
			expect(await one.received()).toEqual([0]);
			stop();
		}
	});

	it('cancels what was not sent because the publish threw', async () => {
		const topic = room();
		const client = await reader(topic);
		const failing = { ...codec, encode() { throw new Error('encode'); } };
		const log = observe();
		expect(() => platform.publish(topic, 'x', 1n)).toThrow(TypeError);
		if (surface !== 'Vite dev') expect(() => platform.publishWire(topic, 'x', 7, failing)).toThrow('encode');
		expect(log.filter((entry) => typeof entry === 'boolean').every((accepted) => !accepted)).toBe(true);
		expect(log.filter((entry) => typeof entry === 'boolean')).toHaveLength(log.length / 2);
		expect(await client.received()).toEqual([]);
	});

	it.skipIf(surface === 'Vite dev')('cancels a frame that the transport drops for everybody', async () => {
		const topic = room();
		const client = await reader(topic);
		client.ws.pause();
		const filler = 'x'.repeat(256 * 1024);
		for (let i = 0; i < 1000 && platform.send(client.socket, 'control', 'fill', filler) !== 2; i++);
		expect(platform.send(client.socket, 'control', 'fill', filler)).toBe(2);
		for (const wire of [codec, stateful, { ...codec, encode: () => null }]) {
			const log = observe();
			platform.publishWire(topic, 'x', 7, wire, { excludeWs: {} });
			expect(log).toEqual([{ topic, event: 'x', data: 7, recipients: 1 }, false]);
			stop();
		}
		const log = observe();
		platform.publishWireBatch(topic, 'x', [{ data: 7, excludeWs: {} }], stateful);
		platform.publishGame({}, topic, 'x', 7);
		expect(log.filter((entry) => typeof entry === 'boolean')).toEqual([false, false]);
		client.ws.terminate();
	});

	it('refuses an event when the observer throws or is async, and says so', async () => {
		const topic = room();
		const client = await reader(topic);
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		for (const observer of [() => { throw new Error('observer'); }, async () => { throw new Error('late'); }, () => 1]) {
			stop = platform.observeDelivery(observer);
			platform.publish(topic, 'x', 7);
			expect(await client.received()).toEqual([]);
			stop();
		}
		// A settlement that fails, at once or later, changes nothing for the event.
		for (const settlement of [async () => { throw new Error('late settlement'); }, () => { throw new Error('settlement'); }]) {
			stop = platform.observeDelivery(() => settlement);
			platform.publish(topic, 'x', 8);
			expect(await client.received()).toEqual([8]);
			stop();
		}
		const reported = errors.mock.calls.flat().map(String).filter((line) => line.includes('ws.delivery-observer.failed'));
		// Once per phase and ten seconds.
		expect(reported).toHaveLength(2);
		expect(reported[1]).toContain('late settlement');
	});

	it('takes one observer at a time and settles what a removed one has allowed', async () => {
		const topic = room();
		const client = await reader(topic);
		expect(() => platform.observeDelivery()).toThrow(TypeError);
		const outcomes = [];
		const first = platform.observeDelivery(() => {
			first();
			return (accepted) => { outcomes.push(accepted); };
		});
		expect(() => platform.observeDelivery(() => {})).toThrow('already installed');
		platform.publish(topic, 'x', 1);
		platform.publish(topic, 'x', 2);
		expect(outcomes).toEqual([true]);
		const log = observe();
		// The function of the first one does not remove the second.
		first();
		platform.publish(topic, 'x', 3);
		expect(log).toHaveLength(2);
		expect(await client.received()).toEqual([1, 2, 3]);
	});

	it('lets the observer publish, ahead of the event it decides about and in sequence', async () => {
		const topic = room();
		const client = await reader(topic);
		const log = observe(({ data }) => { if (data === 7) platform.publish(topic, 'x', 6); });
		const from = client.frames.length;
		platform.publish(topic, 'x', 7);
		expect(log.map((entry) => entry.data ?? entry)).toEqual([7, 6, true, true]);
		expect(await client.received()).toEqual([6, 7]);
		const seqs = client.frames.slice(from).map((frame) => JSON.parse(frame)).filter((frame) => frame.topic === topic).map((frame) => frame.seq);
		if (surface !== 'Vite dev') expect(seqs[1]).toBe(seqs[0] + 1);
	});

	it('asks when a delivery policy hands on what was published while it decided', async () => {
		const topic = room();
		const client = await reader(topic);
		let answer = Promise.withResolvers();
		platform.authorizeDelivery((_ws, delivery) => {
			if (delivery.data === 1) { platform.publish(topic, 'x', 2); return answer.promise; }
			return true;
		});
		const log = observe();
		platform.publish(topic, 'x', 1);
		// Held for the policy counts as handed over; each is settled within its call.
		expect(log.map((entry) => entry.data ?? entry)).toEqual([1, true, 2, true]);
		answer.resolve(true);
		expect(await client.received()).toEqual([1, 2]);
	});
});
