// A replay cursor read in one generation of a topic's sequence, presented
// after that sequence restarted and caught up past it. Real server, the
// bundled client: what the application sees is read off the client's stores.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';
import * as client from '../src/client.js';
import { onReplay } from '../src/plugins/replay/client.js';
import { createReplay } from '../src/plugins/replay/server.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

(hasUWS ? describe : describe.skip)('replay generations over a real server', () => {
	let test, connection;
	const replay = createReplay({ size: 50 });
	const resumes = [];
	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		test = await createTestServer({
			handler: {
				message(ws, { data, platform }) {
					const msg = JSON.parse(Buffer.from(data).toString());
					if (msg.type !== 'replay' || !ws.isSubscribed(msg.topic)) return;
					replay.replay(ws, msg.topic, msg.since, platform, msg.reqId, msg.epoch);
				},
				resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
					for (const [topic, since] of Object.entries(lastSeenSeqs)) {
						const presented = lastSeenEpochs?.[topic];
						const reset = presented !== undefined && presented !== platform.topicEpoch(topic);
						resumes.push({ topic, since, reset });
						if (!reset) replay.replay(ws, topic, since, platform);
					}
				}
			}
		});
	});
	afterEach(() => {
		connection?.close();
		connection = undefined;
		delete globalThis.window;
		delete globalThis.document;
	});
	afterAll(async () => { await test?.close(); });

	/** Publish three messages, take a cursor after the first, restart, publish three more. */
	function restartPast(topic, restart) {
		for (const d of ['a', 'b', 'c']) replay.publish(test.platform, topic, 'created', d);
		const cursor = { since: 1, epoch: replay.currentEpoch(topic) };
		restart();
		for (const d of ['x', 'y', 'z']) replay.publish(test.platform, topic, 'created', d);
		return cursor;
	}

	async function collect(topic, options) {
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 50 });
		const seen = [];
		const stop = onReplay(topic, options).subscribe((e) => { if (e) seen.push(e.event === 'truncated' ? 'truncated' : e.data); });
		await waitFor(() => test.platform.subscribers(topic) === 1, 'subscribed');
		return { seen, stop };
	}

	it('reports a cleared topic as truncated instead of replaying its new sequence', async () => {
		const cursor = restartPast('chat-cleared', () => replay.clearTopic('chat-cleared'));
		const { seen, stop } = await collect('chat-cleared', cursor);
		await waitFor(() => seen.includes('truncated'), 'truncated');
		replay.publish(test.platform, 'chat-cleared', 'created', 'live');
		await waitFor(() => seen.includes('live'), 'live');
		stop();
		expect(seen).toEqual(['truncated', 'live']);
	});

	it('reports an evicted topic as truncated', async () => {
		const small = createReplay({ size: 50, maxTopics: 1 });
		const original = replay.replay;
		replay.replay = small.replay;
		try {
			for (const d of ['a', 'b', 'c']) small.publish(test.platform, 'chat-evicted', 'created', d);
			const cursor = { since: 1, epoch: small.currentEpoch('chat-evicted') };
			small.publish(test.platform, 'other', 'created', 'evicts');
			for (const d of ['x', 'y', 'z']) small.publish(test.platform, 'chat-evicted', 'created', d);
			const { seen, stop } = await collect('chat-evicted', cursor);
			await waitFor(() => seen.includes('truncated'), 'truncated');
			await pause(50);
			stop();
			expect(seen).toEqual(['truncated']);
		} finally {
			replay.replay = original;
		}
	});

	it('replays a cursor from the current generation in full', async () => {
		for (const d of ['a', 'b', 'c']) replay.publish(test.platform, 'chat-current', 'created', d);
		const { seen, stop } = await collect('chat-current', { since: 1, epoch: replay.currentEpoch('chat-current') });
		await waitFor(() => seen.length === 2, 'replayed');
		await pause(50);
		stop();
		expect(seen).toEqual(['b', 'c']);
	});

	it('cold-rehydrates a resumed topic whose replay sequence restarted while the page was away', async () => {
		const topic = 'resumed-topic';
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 50 });
		const live = [];
		const replayed = [];
		connection.on(topic).subscribe((e) => { if (e) live.push(e.data); });
		connection.on('__replay:' + topic).subscribe((e) => { if (e?.event === 'msg') replayed.push(e.data.data); });
		await waitFor(() => test.platform.subscribers(topic) === 1, 'subscribed');
		replay.publish(test.platform, topic, 'update', 'before');
		await waitFor(() => live.includes('before'), 'live before');

		win.dispatchEvent(new Event('pagehide'));
		await waitFor(() => test.platform.subscribers(topic) === 0, 'closed');
		replay.clearTopic(topic);
		replay.publish(test.platform, topic, 'update', 'restarted-1');
		replay.publish(test.platform, topic, 'update', 'restarted-2');

		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => resumes.some((r) => r.topic === topic), 'resume');
		await waitFor(() => test.platform.subscribers(topic) === 1, 'resubscribed');
		await pause(50);
		expect(resumes.filter((r) => r.topic === topic)).toEqual([{ topic, since: 1, reset: true }]);
		expect(replayed).toEqual([]);
	}, 30000);
});
