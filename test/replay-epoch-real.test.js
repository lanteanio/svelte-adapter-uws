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
	let test, connection, initial;
	const replay = createReplay({ size: 50 });
	const resumes = [];
	beforeAll(async () => {
		initial = replay.read('before-start', 0);
		// The first read must survive more topics than fit in the override table.
		for (let i = 0; i < 4200; i++) replay.cachedEpoch('cold-' + i);
		const { createTestServer } = await import('../src/testing.js');
		test = await createTestServer({
			handler: {
				message(ws, { data, platform }) {
					const msg = JSON.parse(Buffer.from(data).toString());
					if (msg.type === 'stream-resume') {
						// A stream resume the way an RPC layer answers one: the
						// buffered run when it is a complete recovery of the
						// client's cursor, else the authoritative snapshot.
						const r = replay.read(msg.topic, msg.seq, msg.epoch);
						platform.send(ws, 'stream', 'resumed', r.complete
							? { events: r.events.map((m) => m.data), seq: r.seq, epoch: r.epoch }
							: { snapshot: 'from-source', seq: r.seq, epoch: r.epoch });
						return;
					}
					if (msg.type === 'replay') {
						replay.hooks.message(ws, { msg, platform });
						return;
					}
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

	it('replays the first row to a bundled client whose cursor predates server startup', async () => {
		replay.publish(test.platform, 'before-start', 'created', 'first');
		const { seen, stop } = await collect('before-start', { since: initial.seq, epoch: initial.epoch });
		try {
			await waitFor(() => seen.length !== 0, 'startup replay');
			expect(seen).toEqual(['first']);
		} finally {
			stop();
		}
	});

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
			expect(seen).toEqual(['x', 'y', 'z', 'truncated']);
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

	it('answers a stream resume with the run only when it is a complete recovery', async () => {
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 50 });
		const answers = [];
		connection.on('stream').subscribe((e) => { if (e) answers.push(e.data); });
		await waitFor(() => test.platform.subscribers('stream') === 1, 'subscribed');
		const ask = async (topic, seq, epoch) => {
			const before = answers.length;
			connection.send({ type: 'stream-resume', topic, seq, epoch });
			await waitFor(() => answers.length > before, 'stream answer');
			return answers[answers.length - 1];
		};
		const small = createReplay({ size: 3 });
		const original = replay.read;
		replay.read = small.read;
		try {
			for (const d of [1, 2, 3, 4, 5]) small.publish(test.platform, 'feed', 'e', d);
			const epoch = small.currentEpoch('feed');
			expect(await ask('feed', 2, epoch)).toEqual({ events: [3, 4, 5], seq: 5, epoch });
			expect(await ask('feed', 5, epoch)).toEqual({ events: [], seq: 5, epoch });
			// The buffer dropped seq 2: only a reload recovers a cursor at 1.
			expect(await ask('feed', 1, epoch)).toEqual({ snapshot: 'from-source', seq: 5, epoch });
			// The sequence restarted below the cursor: a plain since() answers an
			// empty run here, which a caller would take for "nothing missed".
			small.clearTopic('feed');
			small.publish(test.platform, 'feed', 'e', 'restarted');
			const next = small.currentEpoch('feed');
			expect(small.since('feed', 5)).toEqual([]);
			expect(await ask('feed', 5, epoch)).toEqual({ snapshot: 'from-source', seq: 1, epoch: next });
			expect(await ask('feed', 5)).toEqual({ snapshot: 'from-source', seq: 1, epoch: next });
		} finally {
			replay.read = original;
		}
	});

	it.each([
		['restarted while the page was away', 'resumed-topic', 0],
		['restarted, then outlived by thousands of other restarts', 'churned-topic', 4400]
	])('cold-rehydrates a resumed topic whose replay sequence %s', async (_label, topic, churn) => {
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
		// Each cold topic's first publish evicts the least recently used one,
		// which restarts it and bumps its epoch: past the per-worker table of
		// minted epochs, the bumped topic's own entry is dropped.
		for (let i = 0; i < churn; i++) {
			replay.publish(test.platform, 'cold-' + i, 'update', i);
			replay.seq(topic);
		}

		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => resumes.some((r) => r.topic === topic), 'resume');
		await waitFor(() => test.platform.subscribers(topic) === 1, 'resubscribed');
		await pause(50);
		expect(resumes.filter((r) => r.topic === topic)).toEqual([{ topic, since: 1, reset: true }]);
		expect(replayed).toEqual([]);
	}, 30000);
});
