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
	let server, armed = false;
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
	const eventsOf = (client, topic) => client.frames.map((raw) => JSON.parse(raw)).filter((frame) => frame.topic === topic && frame.event).map(({ event, data }) => [event, data]);
	const settled = async (client, topic) => {
		server.platform.publish(topic, 'end', 0, { seq: false });
		expect(await client.waitFor((frame) => frame?.topic === topic && frame.event === 'end', 3000)).not.toBeNull();
	};

	const ways = {
		'publish()': (topic, options) => server.platform.publish(topic, GAP, NOTICE, { seq: false, ...options }),
		'publish() with a window': (topic) => server.platform.publish(topic, GAP, NOTICE, { seq: false, jitterMs: 5 }),
		'deliverReceived()': (topic) => server.platform.deliverReceived(topic, GAP, NOTICE, { seq: false })
	};
	for (const policy of ['', ' with a delivery policy']) {
		it.each(Object.keys(ways))('leaves out a client that does not know it (%s)' + policy, async (way) => {
			if (policy && !armed) server.platform.authorizeDelivery(() => true);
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

	it('leaves an event of the app with that name alone', async () => {
		const old = await join(['batch'], 'app');
		server.platform.deliverReceived('app', GAP, { mine: 1 }, { seq: 7 });
		server.platform.publish('app', '__realtime.gaps', 1, { seq: false });
		await settled(old, 'app');
		expect(eventsOf(old, 'app').slice(0, 2)).toEqual([[GAP, { mine: 1 }], ['__realtime.gaps', 1]]);
	});
});
