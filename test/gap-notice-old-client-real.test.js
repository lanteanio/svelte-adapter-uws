// A page that was loaded before an upgrade to 0.6 takes a gap notice for an
// event of the app and shows it as data. Its client says in its `hello` what it
// can do and does not name the notices.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RELAY_RESYNC_CAP } from '../src/runtime/utils/skipped-events.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const GAP = '__realtime.gap', NOTICE = { source: 'bus', reason: 'reconnected' };

describe.each(serverSurfaces)('a gap notice on %s', (_surface, boot) => {
	const clients = [];
	let server, armed = false, decide = () => true;
	beforeAll(async () => { server = await boot(); }, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { for (const client of clients) client.close(); await server?.stop(); });

	/** @param {string[] | null} caps - of the hello, or null for a client without one */
	async function join(caps, topic) {
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		if (caps) client.send({ type: 'hello', caps });
		client.send({ type: 'subscribe', topic, ref: 1 });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic, 3000)).not.toBeNull();
		return client;
	}
	const eventsOf = (client, topic) => client.frames.map((raw) => JSON.parse(raw))
		.flatMap((frame) => frame.type === 'batch' ? frame.events.map((event) => ({ topic: frame.topic, event: frame.event, ...event })) : frame)
		.filter((frame) => frame.topic === topic && frame.event).map(({ event, data }) => [event, data]);
	const settled = async (client, topic) => {
		server.platform.publish(topic, 'end', 0, { seq: false });
		expect(await client.waitFor((frame) => frame?.topic === topic && frame.event === 'end', 3000)).not.toBeNull();
	};

	// The notice between two rows, on the topic and on another one.
	const batchOf = (topic) => [
		{ topic, event: 'row', data: 1 }, { topic: topic + ' b', event: GAP, data: NOTICE },
		{ topic, event: GAP, data: NOTICE }, { topic, event: 'row', data: 2 }
	].map((message) => ({ ...message, options: { seq: false } }));
	const batches = {
		'publishBatched()': (topic) => server.platform.publishBatched(batchOf(topic).filter((message) => message.topic === topic)),
		'publishBatched() of two topics': (topic) => server.platform.publishBatched(batchOf(topic)),
		'publishBatched() of the notice alone': (topic) => {
			const [first, , notice, last] = batchOf(topic);
			for (const messages of [[first], [notice], [last]]) server.platform.publishBatched(messages);
		},
		'batch()': (topic) => server.platform.batch(batchOf(topic)),
		'deliverReceivedBatch()': (topic) => server.platform.deliverReceivedBatch(batchOf(topic).filter((message) => message.topic === topic)),
		'deliverReceivedBatch() of two topics': (topic) => server.platform.deliverReceivedBatch(batchOf(topic))
	};
	const audiences = { 'alone on the topic': [], 'beside one that does': [['batch', 'batch.hoist:1', RELAY_RESYNC_CAP]], 'beside all kinds': [['batch', RELAY_RESYNC_CAP], [RELAY_RESYNC_CAP], null] };
	it.each(Object.keys(batches).flatMap((way) => Object.keys(audiences).map((who) => [way, who])))('leaves the notice out of %s for a client that does not know it, %s', async (way, who) => {
		const topic = way + ' ' + who, others = [];
		const old = await join(['batch'], topic);
		for (const caps of audiences[who]) others.push(await join(caps, topic));
		batches[way](topic);
		for (const client of [old, ...others]) await settled(client, topic);
		const rows = [['row', 1], ['row', 2]];
		expect(eventsOf(old, topic).filter(([event]) => event !== 'end')).toEqual(rows);
		for (const client of others) expect(eventsOf(client, topic).filter(([event]) => event !== 'end')).toEqual([rows[0], [GAP, NOTICE], rows[1]]);
	});

	const ways = {
		'publish()': (topic, options) => server.platform.publish(topic, GAP, NOTICE, { seq: false, ...options }),
		'publish() with a window': (topic) => server.platform.publish(topic, GAP, NOTICE, { seq: false, jitterMs: 5 }),
		'deliverReceived()': (topic) => server.platform.deliverReceived(topic, GAP, NOTICE, { seq: false })
	};
	for (const policy of ['', ' with a delivery policy']) {
		it.each(Object.keys(ways))('leaves out a client that does not know it (%s)' + policy, async (way) => {
			if (policy && !armed) server.platform.authorizeDelivery((ws, message) => decide(ws, message));
			armed ||= policy !== '';
			const topic = 'rows ' + way + policy;
			const [old, now, plain] = [await join(['batch'], topic), await join(['batch', RELAY_RESYNC_CAP], topic), await join(null, topic)];
			expect(ways[way](topic)).toBe(true);
			for (const client of [old, now, plain]) await settled(client, topic);
			expect(eventsOf(old, topic).filter(([event]) => event !== 'end')).toEqual([]);
			for (const client of [now, plain]) expect(eventsOf(client, topic).filter(([event]) => event !== 'end')).toEqual([[GAP, NOTICE]]);
		});
	}

	it('counts as sent when only such clients are there, and not when nobody is', async () => {
		await join(['batch'], 'old only');
		expect(server.platform.publish('old only', GAP, NOTICE, { seq: false, relay: false })).toBe(true);
		expect(server.platform.publish('nobody', GAP, NOTICE, { seq: false, relay: false })).toBe(false);
	});

	// Runs with the policy of the tests above.
	it('does not ask about a client that left the topic while the notice went out', async () => {
		await join(['batch'], 'left');
		const members = [await join([RELAY_RESYNC_CAP], 'left'), await join([RELAY_RESYNC_CAP], 'left')], sockets = [], asked = [];
		server.platform.forEachSubscriber('left', (ws) => { sockets.push(ws); });
		decide = (ws, { event }) => {
			if (event !== GAP) return true;
			asked.push(ws);
			for (const other of sockets) if (other !== ws) server.platform.unsubscribe(other, 'left');
			return true;
		};
		try {
			server.platform.publish('left', GAP, NOTICE, { seq: false });
			await expect.poll(() => members.flatMap((client) => eventsOf(client, 'left'))).toEqual([[GAP, NOTICE]]);
			expect(asked).toHaveLength(1);
		} finally { decide = () => true; }
	});

	it('leaves an event of the app with that name alone', async () => {
		const old = await join(['batch'], 'app');
		server.platform.deliverReceived('app', GAP, { mine: 1 }, { seq: 7 });
		server.platform.publish('app', '__realtime.gaps', 1, { seq: false });
		await settled(old, 'app');
		expect(eventsOf(old, 'app').slice(0, 2)).toEqual([[GAP, { mine: 1 }], ['__realtime.gaps', 1]]);
	});
});
