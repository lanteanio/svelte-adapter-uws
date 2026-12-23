// onReplay() across lost connections, with the real client, the real plugin
// and createTestServer: every gap is filled or reported, not only the first.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';
import { createReplay } from '../src/plugins/replay/server.js';

describe.runIf(hasUWS)('onReplay() after a lost connection', () => {
	let client, onReplay, server, connection, replay, requests, stops;

	/**
	 * @param {{ size?: number, maxTopics?: number, resume?: boolean, message?: Function, subscribe?: Function }} [options]
	 */
	async function start({ size = 100, maxTopics, resume = false, message, subscribe } = {}) {
		vi.resetModules();
		replay = createReplay({ size, maxTopics }); requests = []; stops = [];
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			handler: {
				...(subscribe && { subscribe }),
				message(ws, context) {
					if (context.msg?.type === 'replay') requests.push(context.msg);
					if (message?.(ws, context, requests.length) !== true) replay.hooks.message(ws, context);
				},
				...(resume && {
					resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
						for (const [topic, seq] of Object.entries(lastSeenSeqs)) replay.replay(ws, topic, seq, platform, undefined, lastSeenEpochs?.[topic]);
					}
				})
			}
		});
		client = await import('../src/client.js');
		({ onReplay } = await import('../src/plugins/replay/client.js'));
		connection = client.connect({ url: server.wsUrl, reconnectInterval: 20 });
		await client.ready();
	}
	afterEach(async () => {
		for (const stop of stops) stop();
		connection.close();
		await server.close();
	});

	let next;
	const publish = (count = 1) => { while (count--) replay.publish(server.platform, 'chat', 'said', ++next); };
	const cursor = () => ({ since: replay.seq('chat'), epoch: replay.currentEpoch('chat') });
	const collect = store => store.scan([], (list, { event, data }) => [...list, event === 'said' ? data : event]);
	function read(store) {
		const reader = { value: undefined, stop: () => {} };
		reader.stop = store.subscribe(value => { reader.value = value; });
		stops.push(() => reader.stop());
		return reader;
	}
	/** Close every socket and run `meanwhile` before a client can be back. */
	function outage(meanwhile) {
		for (const ws of server.wsConnections) ws.close();
		expect(server.wsConnections.size).toBe(0);
		meanwhile();
	}
	/** Wait until the store is back and shows `expected`. */
	async function back(reader, expected) {
		await expect.poll(() => server.platform.subscribers('chat')).toBe(1);
		await expect.poll(() => reader.value).toEqual(expected);
	}
	const upTo = last => Array.from({ length: last }, (_, i) => i + 1);

	it.each([false, true])('fills three outages in order, once each, with one request per connection (resume hook: %s)', async resume => {
		next = 0;
		await start({ resume });
		publish(2);
		const reader = read(collect(onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') })));
		await back(reader, upTo(2));
		for (const round of [1, 2, 3]) {
			publish();
			await expect.poll(() => reader.value).toEqual(upTo(next));
			outage(() => publish(3));
			await back(reader, upTo(next));
			expect(requests).toHaveLength(1 + round);
		}
		publish();
		await expect.poll(() => reader.value).toEqual(upTo(15));
	});

	// A replay is cut off while a plain reader is already further, so the resume
	// hook answers from that reader's offset, without a reqId. First for a store
	// that has seen no answer yet, then for one that is read again.
	it.each(['with', 'without'])('fills its own gap when another reader is ahead and the server answers %s a reqId', async form => {
		next = 0;
		let silent = true;
		await start({
			resume: true,
			message(ws, { msg, platform }) {
				if (msg?.type !== 'replay') return;
				if (!silent && form === 'without') replay.replay(ws, msg.topic, msg.since, platform);
				return silent || form === 'without';
			}
		});
		publish(4);
		const plain = read(client.on('chat'));
		const list = collect(onReplay('chat', { since: 2, epoch: replay.currentEpoch('chat') }));
		let reader = read(list);
		await expect.poll(() => requests.length).toBe(1);
		publish();
		await expect.poll(() => plain.value?.data).toBe(5);
		silent = false;
		outage(() => publish());
		await back(reader, [3, 4, 5, 6]);

		reader.stop();
		publish(2);
		await expect.poll(() => plain.value?.data).toBe(8);
		silent = true;
		reader = read(list);
		await expect.poll(() => requests.length).toBe(3);
		silent = false;
		outage(() => publish());
		await back(reader, [3, 4, 5, 6, 7, 8, 9]);
		expect(requests.map(request => request.since)).toEqual([2, 2, 6, 6]);
	});

	it('reports a gap the buffer no longer covers', async () => {
		next = 0;
		await start({ size: 2 });
		publish();
		const reader = read(collect(onReplay('chat', cursor())));
		await expect.poll(() => requests.length).toBe(1);
		outage(() => publish(4));
		await back(reader, [4, 5, 'truncated']);
	});

	it('goes on after the buffer dropped the topic past maxTopics, and reports only what was missed', async () => {
		next = 0;
		await start({ maxTopics: 1 });
		const drop = () => replay.publish(server.platform, 'other', 'said', 0);
		publish(2);
		const reader = read(collect(onReplay('chat', cursor())));
		await expect.poll(() => requests.length).toBe(1);
		for (const round of [1, 2]) {
			drop();
			publish();
			await expect.poll(() => reader.value).toEqual(round === 1 ? [3] : [3, 4]);
			// Nothing was missed: the buffer holds no message, only the last number.
			outage(drop);
			await expect.poll(() => requests.length).toBe(1 + round);
		}
		await back(reader, [3, 4]);
		publish();
		await expect.poll(() => reader.value).toEqual([3, 4, 5]);
		outage(() => { publish(); drop(); });
		await back(reader, [3, 4, 5, 'truncated']);
		publish();
		await expect.poll(() => reader.value).toEqual([3, 4, 5, 'truncated', 7]);
	});

	it.each([true, false])('reports a new generation, again while nothing arrived in it (epoch given: %s)', async given => {
		next = 0;
		await start();
		publish(3);
		const { since, epoch } = cursor();
		const reader = read(collect(onReplay('chat', given ? { since, epoch } : { since })));
		// The first of these can still come with the replay, the second is live.
		for (const seen of [[4], [4, 5]]) {
			publish();
			await expect.poll(() => reader.value).toEqual(seen);
		}
		outage(() => { replay.clearTopic('chat'); publish(); });
		await back(reader, [4, 5, 'truncated']);
		outage(() => publish());
		await back(reader, [4, 5, 'truncated', 'truncated']);
		publish();
		await expect.poll(() => reader.value).toEqual([4, 5, 'truncated', 'truncated', 8]);
		outage(() => publish());
		await back(reader, [4, 5, 'truncated', 'truncated', 8, 9]);
	});

	it('continues where it was when it is released and read again', async () => {
		next = 0;
		await start();
		publish(3);
		const list = collect(onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') }));
		const first = read(list);
		await expect.poll(() => first.value).toEqual(upTo(3));
		first.stop();
		await expect.poll(() => server.platform.subscribers('chat')).toBe(0);
		publish(2);
		const second = read(list);
		await expect.poll(() => second.value).toEqual(upTo(5));
		expect(requests.map(request => request.since)).toEqual([0, 3]);
	});

	it.each([false, true])('gives a new list on a store everything from since (another reader holds it: %s)', async held => {
		next = 0;
		await start();
		publish(3);
		const chat = onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') });
		if (held) read(chat);
		const first = read(collect(chat));
		await expect.poll(() => first.value).toEqual(upTo(3));
		first.stop();
		publish();
		const second = read(collect(chat));
		await expect.poll(() => second.value).toEqual(upTo(4));
		publish();
		await expect.poll(() => second.value).toEqual(upTo(5));
	});

	it('gives a component that builds its own list everything on each mount', async () => {
		next = 0;
		await start();
		publish(3);
		const chat = onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') });
		for (const mount of [1, 2]) {
			const list = [];
			const stop = chat.subscribe(event => { if (event) list.push(event.data); });
			await expect.poll(() => list).toEqual(upTo(next));
			stop();
			if (mount === 1) publish();
		}
	});

	it('reports a gap when the connection is lost in the middle of the trimmed replay', async () => {
		next = 0;
		await start({ size: 3, message(ws, { msg, platform }, count) {
			if (count !== 2 || msg?.type !== 'replay') return false;
			platform.send(ws, '__replay:chat', 'msg', { reqId: msg.reqId, seq: 7, event: 'said', data: 7 });
			ws.end(1012);
			return true;
		} });
		publish();
		const reader = read(collect(onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') })));
		await back(reader, [1]);
		outage(() => publish(8));
		await expect.poll(() => reader.value).toEqual([1, 7, 8, 9, 'truncated']);
		expect(requests.map(request => request.since)).toEqual([0, 1, 1]);
	});

	// platform.publish() numbers its messages apart from the buffer: the last of
	// three takes the number of a missed message, twenty end ahead of all of them.
	it.each([3, 20])('reports the gap when %i messages came from platform.publish() last', async count => {
		next = 0;
		await start();
		publish(2);
		const reader = read(collect(onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') })));
		await back(reader, [1, 2]);
		for (let i = 0; i < count; i++) server.platform.publish('chat', 'typing', {});
		await expect.poll(() => reader.value.length).toBe(2 + count);
		outage(() => publish(3));
		await expect.poll(() => requests.length).toBe(2);
		await expect.poll(() => reader.value).toContain('truncated');
	});

	/** Answers like a database: it reads first and sends when `release` is called. */
	function readsFirst() {
		const store = { waiting: 0, release: () => {} };
		store.message = (ws, { msg, platform }) => {
			if (msg?.type !== 'replay') return false;
			const rows = replay.since('chat', msg.since);
			store.waiting++;
			store.release = () => {
				for (const { seq, event, data } of rows) platform.send(ws, '__replay:chat', 'msg', { reqId: msg.reqId, seq, event, data });
				platform.send(ws, '__replay:chat', 'end', { reqId: msg.reqId });
			};
			return true;
		};
		return store;
	}

	it.each([true, false])('delivers what is published while the replay runs once and in order (epoch given: %s)', async given => {
		next = 0;
		const store = readsFirst();
		await start({ message: store.message });
		publish(2);
		const { epoch } = cursor();
		const reader = read(collect(onReplay('chat', given ? { since: 0, epoch } : { since: 0 })));
		await expect.poll(() => store.waiting).toBe(1);
		publish(2);
		store.release();
		publish();
		await expect.poll(() => reader.value).toEqual(upTo(5));
		outage(() => publish(2));
		await expect.poll(() => store.waiting).toBe(2);
		await expect.poll(() => server.platform.subscribers('chat')).toBe(1);
		publish(2);
		store.release();
		await expect.poll(() => reader.value).toEqual(upTo(9));
		expect(requests.map(request => request.since)).toEqual([0, 5]);
	});

	it('reports a topic that starts over while the replay runs', async () => {
		next = 0;
		const store = readsFirst();
		await start({ message: store.message });
		publish(2);
		const plain = read(client.on('chat'));
		const reader = read(collect(onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') })));
		await expect.poll(() => store.waiting).toBe(1);
		publish();
		replay.clearTopic('chat');
		publish();
		await expect.poll(() => plain.value?.data).toBe(4);
		store.release();
		await expect.poll(() => reader.value).toEqual([1, 2, 3, 'truncated']);
		publish();
		await expect.poll(() => reader.value).toEqual([1, 2, 3, 'truncated', 5]);
	});

	it.each([[1000, false], [1001, true]])('keeps 1000 messages while the replay runs (%i published, reported: %s)', async (count, reported) => {
		next = 0;
		const store = readsFirst();
		await start({ size: 2000, message: store.message });
		const plain = read(client.on('chat'));
		const reader = read(collect(onReplay('chat', { since: 0, epoch: replay.currentEpoch('chat') })));
		await expect.poll(() => store.waiting).toBe(1);
		publish(count);
		await expect.poll(() => plain.value?.data).toBe(count);
		store.release();
		await expect.poll(() => reader.value.length).toBe(1000 + Number(reported));
		expect(reader.value.at(-1)).toBe(reported ? 'truncated' : 1000);
		publish();
		await expect.poll(() => reader.value.at(-1)).toBe(count + 1);
	});

	it('reports a subscription the server refuses after the outage', async () => {
		next = 0;
		let allowed = true;
		// The first replay is never answered, so the store waits for the ack.
		await start({ resume: true, message: (ws, context, count) => count === 1, subscribe: () => allowed });
		const plain = read(client.on('chat'));
		const reader = read(onReplay('chat', cursor()));
		await expect.poll(() => requests.length).toBe(1);
		publish();
		await expect.poll(() => plain.value?.data).toBe(1);
		allowed = false;
		outage(() => publish());
		await expect.poll(() => reader.value?.event).toBe('denied');
	});
});
