// A client compares numbered frames with the epoch its subscribe ack carried
// and records no offset from another one. So a subscribed topic, or one with a
// live replay ring, must keep its epoch while other topics are restarted by the
// thousand. The topic unsubscribed below shows that the restarts reached its
// bucket.

import { expect, it } from 'vitest';
import { createReplay } from '../src/plugins/replay/server.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

// Each restarted topic shares its epoch bucket with the topic beside it.
const collisions = [['room:1283', 'room:2400'], ['room:1282', 'room:2401'], ['room:1281', 'room:2402']];

it.each(serverSurfaces)('keeps the epoch clients were given while other topics restart on %s', async (_surface, boot) => {
	const server = await boot();
	const client = await connectRealClient(server.wsUrl);
	try {
		const { platform } = server;
		const [subscribed, ring, free] = collisions.map(([, topic]) => topic);
		client.send({ type: 'subscribe', topic: subscribed, ref: 1 });
		const ack = await client.waitFor((frame) => frame?.type === 'subscribed', 2000);
		const replay = createReplay();
		replay.publish(platform, ring, 'row', 1);
		const { epoch } = replay.read(ring, 0);
		const unheld = platform.topicEpoch(free);

		for (const [restarted] of collisions) platform.bumpTopicEpoch(restarted);
		for (let i = 0; i < 4096; i++) platform.bumpTopicEpoch('churn:' + i);

		expect(platform.topicEpoch(subscribed)).toBe(ack.parsed.epoch);
		expect(platform.topicEpoch(ring)).toBe(epoch);
		expect(platform.topicEpoch(free)).not.toBe(unheld);
		replay.clear();
	} finally {
		client.close();
		await server.stop();
	}
}, REAL_BOOT_BUDGET_MS + 10_000);
