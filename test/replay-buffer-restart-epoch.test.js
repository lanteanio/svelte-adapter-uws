// A replay buffer that replaces another on the same platform restarts the
// topic's numbering at 1, so it must not reuse the epoch the earlier buffer
// numbered under: a cursor read in the old sequence would otherwise match the
// new one and gap-fill from the wrong history. A topic no buffer numbered yet
// keeps sharing the platform's epoch, so a subscriber that arrived before the
// first publish stays resumable.

import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import * as client from '../src/client.js';
import { createTestServer } from '../src/testing.js';
import { WS_REPLAY_AUTHORITY } from '../src/runtime/utils/epoch.js';
import { WS_SYNC_TOPIC_EPOCH } from '../src/runtime/utils/ws-symbols.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let n = 0;
const topicName = (label) => 'restart-' + label + '-' + process.pid + '-' + ++n;

async function until(predicate, what, ms = 3000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function connect(url, topic) {
	const ws = new WebSocket(url);
	const frames = [];
	ws.on('message', (data, binary) => { if (!binary) frames.push(JSON.parse(data.toString())); });
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
	await until(() => frames.some((f) => f.type === 'subscribed'), 'the subscribed ack');
	return { ws, frames, ack: frames.find((f) => f.type === 'subscribed') };
}

/** The data events a client received, without its acks. */
const rows = (client) => client.frames.filter((f) => f.event === 'row');

/** Number `count` publishes on `topic` through `buffer`. */
function publish(buffer, platform, topic, count, from = 1) {
	for (let i = from; i < from + count; i++) buffer.publish(platform, topic, 'row', { i });
}

describe('a replacement replay buffer on createTestServer', () => {
	let server;
	const sockets = [];
	const clients = [];
	afterEach(async () => {
		for (const c of clients.splice(0)) c.ws.terminate();
		sockets.length = 0;
		await server?.close();
		server = null;
	});

	it.each(['currentEpoch', 'cachedEpoch', 'read', 'since'])('rechecks a locally observed vacant epoch after %s', async (observe) => {
		server = await createTestServer({});
		const { platform } = server;
		const ws = { send() { return 1; }, getUserData() { return {}; } };
		for (const reset of ['new', 'earlier publisher', 'clear', 'clearTopic', 'evict']) {
			for (const nested of [false, true]) {
				const topic = topicName(observe + '-' + reset);
				const observer = createReplay({ maxTopics: 1 });
				const publisher = createReplay();
				if (reset === 'earlier publisher') publish(createReplay(), platform, topic, 1);
				else if (reset !== 'new') {
					publish(observer, platform, topic, 1);
					if (reset === 'evict') publish(observer, platform, topic + '-other', 1);
					else observer[reset](topic);
				}
				observer[observe](topic, 0);
				if (reset === 'new' || reset === 'earlier publisher') observer.replay(ws, topic, 0, platform);
				const stamp = platform.topicEpoch(topic);
				const wrapped = Object.create(platform);
				wrapped.publish = (...args) => {
					const result = platform.publish(...args);
					if (nested) publish(observer, platform, topic, 1, 202);
					return result;
				};
				publish(publisher, wrapped, topic, 1, 101);
				if (!nested) publish(observer, platform, topic, 1, 202);
				expect(publisher.currentEpoch(topic)).toBe(stamp);
				expect(observer.read(topic, 1, stamp), reset).toMatchObject({ complete: false, events: [], seq: 1 });
				expect(platform.topicEpoch(topic)).toBe(observer.currentEpoch(topic));
			}
		}
	});

	it('fences a local replay token even after its publisher leaves the exact queue', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('advertised-then-displaced');
		const observer = createReplay();
		const ws = { send() { return 1; }, getUserData() { return {}; } };
		publish(createReplay(), platform, topic, 1);
		observer.replay(ws, topic, 0, platform);
		const stamp = observer.currentEpoch(topic);
		const publisher = createReplay({ size: 1, maxTopics: 4101 });
		publish(publisher, platform, topic, 1, 101);
		expect(publisher.currentEpoch(topic)).toBe(stamp);
		for (let i = 0; i < 4100; i++) publisher.publish(platform, topic + '-' + i, 'row', i);
		publish(observer, platform, topic, 1, 202);
		expect(observer.read(topic, 1, stamp)).toMatchObject({ complete: false, events: [], seq: 1 });
		expect(platform.topicEpoch(topic)).toBe(observer.currentEpoch(topic));
	});

	it('rejects a cursor from a failed first send even when the provider cannot sync a new epoch', () => {
		const topic = topicName('cold-rollback');
		const first = createReplay();
		const second = createReplay();
		let sent;
		const platform = {
			topicEpoch: () => 42,
			[WS_SYNC_TOPIC_EPOCH]() { throw new Error('sync unavailable'); },
			publish(_topic, _event, data, stamp) {
				if (data !== 'uncertain') return true;
				sent = stamp;
				throw new Error('uncertain');
			}
		};
		expect(first.publish(platform, topic, 'row', 'uncertain')).toMatchObject({ outcome: 'indeterminate', persisted: false });
		expect(sent).toEqual({ seq: 1, epoch: 42 });
		publish(second, platform, topic, 2);
		expect(second.read(topic, 1, 42)).toMatchObject({ complete: false, events: [], seq: 2 });
	});

	it.each([false, true])('fences a generation while another buffer takes over, existing topic %s', async (existing) => {
		server = await createTestServer({});
		const topic = topicName('handoff');
		const first = createReplay();
		const second = createReplay();
		if (existing) publish(first, server.platform, topic, 1);
		const wrapped = Object.create(server.platform);
		wrapped.publish = (...args) => {
			const result = server.platform.publish(...args);
			publish(second, server.platform, topic, 1, 101);
			return result;
		};
		const firstSeq = existing ? 2 : 1;
		expect(first.publish(wrapped, topic, 'row', { i: firstSeq })).toMatchObject({ outcome: 'committed', seq: firstSeq });
		const oldEpoch = first.currentEpoch(topic);
		const newEpoch = second.currentEpoch(topic);
		expect(newEpoch).not.toBe(oldEpoch);
		expect(server.platform.topicEpoch(topic)).toBe(newEpoch);
		publish(second, server.platform, topic, firstSeq, 102);
		expect(second.read(topic, firstSeq, oldEpoch)).toMatchObject({ complete: false, events: [] });
		expect(second.read(topic, firstSeq, newEpoch)).toMatchObject({ complete: true, seq: firstSeq + 1 });
	});

	it('fences the outer stamp when a nested failure rotates its ring and platform sync fails', () => {
		const topic = topicName('handoff-rollback');
		const first = createReplay();
		const second = createReplay();
		const platform = {
			topicEpoch: () => 42,
			[WS_SYNC_TOPIC_EPOCH]() { throw new Error('sync unavailable'); },
			publish(name, event, data) {
				if (data === 'nested') throw new Error('uncertain');
				if (data === 'outer') {
					first.publish(platform, name, event, 'nested');
					second.publish(platform, name, event, 'replacement');
				}
				return true;
			}
		};
		expect(first.publish(platform, topic, 'row', 'outer')).toMatchObject({ outcome: 'committed', seq: 1 });
		expect(first.seq(topic)).toBe(1);
		expect(second.read(topic, 1, 42)).toMatchObject({ complete: false, events: [], seq: 1 });
	});

	it('protects another buffer that starts during platform serialization', async () => {
		server = await createTestServer({});
		const topic = topicName('handoff-serializer');
		const first = createReplay();
		const second = createReplay();
		let reads = 0;
		const data = {
			get value() {
				// First read snapshots the payload. The second runs during fan-out.
				if (++reads === 2) publish(second, server.platform, topic, 1, 101);
				return 'first';
			}
		};
		expect(first.publish(server.platform, topic, 'row', data)).toMatchObject({ outcome: 'committed', seq: 1 });
		expect(second.seq(topic)).toBe(1);
		expect(second.read(topic, 1, first.currentEpoch(topic))).toMatchObject({ complete: false, events: [] });
		expect(server.platform.topicEpoch(topic)).toBe(second.currentEpoch(topic));
	});

	it('keeps the nested replacement active when an outer fan-out then throws', async () => {
		server = await createTestServer({});
		const topic = topicName('handoff-throw');
		const first = createReplay();
		const second = createReplay();
		const wrapped = Object.create(server.platform);
		wrapped.publish = (...args) => {
			server.platform.publish(...args);
			publish(second, server.platform, topic, 1, 101);
			throw new Error('fan-out failed');
		};
		const priorEpoch = server.platform.topicEpoch(topic);
		expect(first.publish(wrapped, topic, 'row', { i: 1 })).toMatchObject({ outcome: 'indeterminate', persisted: false });
		expect(second.currentEpoch(topic)).not.toBe(priorEpoch);
		expect(server.platform.topicEpoch(topic)).toBe(second.currentEpoch(topic));
		expect(second.read(topic, 1, priorEpoch)).toMatchObject({ complete: false, events: [] });
		expect(first.read(topic, 0).seq).toBe(0);
	});

	it.each([false, true])('fences delivery cleared during fan-out even when the wrapper throws: %s', async (fail) => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('clear-during-delivery');
		const first = createReplay();
		const second = createReplay();
		publish(first, platform, topic, 1);
		first.clearTopic(topic);
		const vacant = first.currentEpoch(topic);
		const wrapped = Object.create(platform);
		let stamp;
		wrapped.publish = (...args) => {
			const result = platform.publish(...args);
			stamp = args[3];
			second.clearTopic(topic);
			if (fail) throw new Error('fan-out failed');
			return result;
		};
		second.publish(wrapped, topic, 'row', 'second');
		expect(stamp).toEqual({ seq: 1, epoch: vacant });
		expect(first.read(topic, 0, stamp.epoch).complete).toBe(false);
		publish(first, platform, topic, 2);
		expect(first.read(topic, 1, stamp.epoch)).toMatchObject({ complete: false, events: [], seq: 2 });
	});

	it('reserves the rows retained under a new epoch after a failed delivery', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('retained');
		const first = createReplay();
		const replacement = createReplay();
		publish(first, platform, topic, 1);
		const wrapped = Object.create(platform);
		wrapped.publish = () => { throw new Error('fan-out failed'); };
		expect(first.publish(wrapped, topic, 'row', 'uncertain').outcome).toBe('indeterminate');
		const retained = first.currentEpoch(topic);
		expect(platform.topicEpoch(topic)).toBe(retained);
		publish(replacement, platform, topic, 2);
		publish(first, platform, topic, 1);
		expect(replacement.read(topic, 1, retained)).toMatchObject({ complete: false, events: [] });
	});

	it('registers a history when a partial publisher hands it to the full platform', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('partial');
		const first = createReplay();
		const next = createReplay();
		publish(first, { publish: platform.publish.bind(platform) }, topic, 1);
		publish(first, platform, topic, 1);
		const epoch = first.currentEpoch(topic);
		expect(platform.topicEpoch(topic)).toBe(epoch);
		publish(next, platform, topic, 3);
		expect(next.read(topic, 2, epoch)).toMatchObject({ complete: false, events: [] });
	});

	it('preserves a nested rollback when an outer cleared ring also throws', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('nested-retained');
		const outer = createReplay();
		const inner = createReplay();
		const replacement = createReplay();
		publish(inner, platform, topic, 1);
		const fail = Object.create(platform);
		fail.publish = () => { outer.clearTopic(topic); throw new Error('inner'); };
		const wrapped = Object.create(platform);
		wrapped.publish = () => {
			inner.publish(fail, topic, 'row', 'uncertain');
			throw new Error('outer');
		};
		expect(outer.publish(wrapped, topic, 'row', 'outer').outcome).toBe('indeterminate');
		const retained = inner.currentEpoch(topic);
		expect(platform.topicEpoch(topic)).toBe(retained);
		publish(replacement, platform, topic, 2);
		expect(replacement.read(topic, 1, retained)).toMatchObject({ complete: false, events: [] });
	});

	it('keeps fresh subscriptions and rejects used cursors after two million generation changes', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('long-lived');
		const first = createReplay();
		publish(first, platform, topic, 1);
		const original = first.currentEpoch(topic);
		const churn = createReplay({ size: 1, maxTopics: 100 });
		const names = Array.from({ length: 150 }, (_, i) => topic + '-busy-' + i);
		const local = Object.create(platform);
		// Avoid two million socket fan-outs. Evictions, numbering and the
		// platform epoch authority all use the real implementation.
		local.publish = () => true;
		const beforeChurn = platform[WS_REPLAY_AUTHORITY].deliveries.size;
		let sent = 0;
		for (let i = 0; i < 2_000_300; i++) {
			if (churn.publish(local, names[i % names.length], 'row', i).seq === 1) sent++;
		}
		expect(sent).toBe(2_000_300);
		expect(platform[WS_REPLAY_AUTHORITY].deliveries.size - beforeChurn).toBeLessThanOrEqual(105);

		const fresh = topic + '-fresh';
		const client = await connect(server.wsUrl, fresh);
		clients.push(client);
		const next = createReplay();
		publish(next, platform, fresh, 1);
		await until(() => rows(client).length === 1, 'first numbered frame');
		expect(rows(client)[0]).toMatchObject({ seq: 1, epoch: client.ack.epoch });
		publish(next, platform, topic, 2);
		expect(next.read(topic, 1, original)).toMatchObject({ complete: false, events: [] });

		const uncertain = topic + '-uncertain';
		const wrapped = Object.create(platform);
		let stamp;
		wrapped.publish = (...args) => {
			platform.publish(...args);
			stamp = args[3];
			expect(next.publish(platform, uncertain, 'row', 1n).outcome).toBe('indeterminate');
			throw new Error('fan-out failed');
		};
		const result = next.publish(wrapped, uncertain, 'row', 'uncertain');
		expect(result.error.message).toBe('fan-out failed');
		publish(next, platform, uncertain, 2);
		expect(next.read(uncertain, 1, stamp.epoch)).toMatchObject({ complete: false, events: [], seq: 2 });
	}, 120000);

	it.each([4095, 4096, 8191, 8192, 16384])('rejects the old cursor after %i unrelated topics', async (count) => {
		server = await createTestServer({});
		const topic = topicName('churn');
		const first = createReplay();
		publish(first, server.platform, topic, 1);
		const oldEpoch = first.currentEpoch(topic);
		const other = createReplay({ size: 1, maxTopics: count });
		for (let i = 0; i < count; i++) other.publish(server.platform, topic + ':' + i, 'row', i);

		const second = createReplay();
		publish(second, server.platform, topic, 2);
		expect(second.read(topic, 1, oldEpoch)).toMatchObject({ complete: false, events: [] });
		expect(second.currentEpoch(topic)).not.toBe(oldEpoch);
		expect(server.platform.topicEpoch(topic)).toBe(second.currentEpoch(topic));
		expect(second.read(topic, 1, second.currentEpoch(topic))).toMatchObject({ complete: true, seq: 2 });
	});

	it('numbers the topic under a new epoch even after it passes the old cursor', async () => {
		server = await createTestServer({ handler: { open(ws) { sockets.push(ws); } } });
		const topic = topicName('caught-up');
		const client = await connect(server.wsUrl, topic);
		clients.push(client);
		const first = createReplay({ size: 10 });
		publish(first, server.platform, topic, 3);
		const oldEpoch = first.currentEpoch(topic);
		await until(() => rows(client).length === 3, 'the first three frames');
		expect(rows(client).map((f) => [f.seq, f.epoch])).toEqual([[1, oldEpoch], [2, oldEpoch], [3, oldEpoch]]);

		const second = createReplay({ size: 10 });
		publish(second, server.platform, topic, 4);
		const newEpoch = second.currentEpoch(topic);
		expect(newEpoch).not.toBe(oldEpoch);
		expect(server.platform.topicEpoch(topic)).toBe(newEpoch);
		await until(() => rows(client).length === 7, 'the next four frames');
		expect(rows(client).slice(3).every((f) => f.epoch === newEpoch)).toBe(true);

		// The old cursor (3, oldEpoch) is past nothing in the new sequence it can trust.
		expect(second.read(topic, 3, oldEpoch).complete).toBe(false);
		expect(second.since(topic, 3, oldEpoch)).toBeNull();
		second.replay(sockets[0], topic, 3, server.platform, 'r1', oldEpoch);
		await until(() => client.frames.some((f) => f.topic === '__replay:' + topic && f.data?.reqId === 'r1'), 'the replay answer');
		const answer = client.frames.filter((f) => f.topic === '__replay:' + topic);
		expect(answer).toEqual([{ topic: '__replay:' + topic, event: 'rehydrate', data: { reqId: 'r1', epoch: newEpoch } }]);
	});

	it('rehydrates an old cursor before the replacement published, and pins the new epoch', async () => {
		server = await createTestServer({ handler: { open(ws) { sockets.push(ws); } } });
		const topic = topicName('vacant');
		const client = await connect(server.wsUrl, topic);
		clients.push(client);
		const first = createReplay({ size: 10 });
		publish(first, server.platform, topic, 3);
		const oldEpoch = first.currentEpoch(topic);

		const second = createReplay({ size: 10 });
		second.replay(sockets[0], topic, 3, server.platform, 'r2', oldEpoch);
		await until(() => client.frames.some((f) => f.topic === '__replay:' + topic), 'the replay answer');
		const answer = client.frames.find((f) => f.topic === '__replay:' + topic);
		// A subscriber arriving now and the first publish agree on the new epoch.
		const late = await connect(server.wsUrl, topic);
		clients.push(late);
		expect(late.ack.epoch).not.toBe(oldEpoch);
		expect(answer).toMatchObject({ event: 'rehydrate', data: { reqId: 'r2', epoch: late.ack.epoch } });
		publish(second, server.platform, topic, 1);
		expect(second.currentEpoch(topic)).toBe(late.ack.epoch);
	});

	it('keeps a cold rehydrate epoch across reads, a refused publish and the first delivery', async () => {
		server = await createTestServer({ handler: { open(ws) { sockets.push(ws); } } });
		const topic = topicName('cold-read');
		const client = await connect(server.wsUrl, topic);
		clients.push(client);
		const buffer = createReplay({ size: 10 });
		const { epoch } = client.ack;
		buffer.replay(sockets[0], topic, 0, server.platform, 'cold', (epoch + 1) >>> 0);
		await until(() => client.frames.some(f => f.event === 'rehydrate'), 'the cold replay answer');
		expect(client.frames.find(f => f.event === 'rehydrate').data).toEqual({ reqId: 'cold', epoch });
		expect(buffer.read(topic, 0, epoch)).toEqual({ seq: 0, events: [], complete: true, epoch });
		expect(buffer.currentEpoch(topic)).toBe(epoch);
		expect(buffer.cachedEpoch(topic)).toBe(epoch);
		expect(buffer.since(topic, 0, epoch)).toEqual([]);
		expect(buffer.publish(server.platform, topic, null, 0)).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.any(TypeError)
		});
		expect(buffer.cachedEpoch(topic)).toBe(epoch);
		publish(buffer, server.platform, topic, 1);
		await until(() => rows(client).length === 1, 'the first delivery');
		expect(rows(client)[0]).toMatchObject({ seq: 1, epoch });
		expect(buffer.read(topic, 0, epoch)).toMatchObject({ seq: 1, complete: true, epoch });
	});

	it('does not reuse a cold epoch that another buffer numbered after the replay', async () => {
		server = await createTestServer({ handler: { open(ws) { sockets.push(ws); } } });
		const topic = topicName('cold-overlap');
		const client = await connect(server.wsUrl, topic);
		clients.push(client);
		const buffer = createReplay({ size: 10 });
		buffer.replay(sockets[0], topic, 0, server.platform, 'overlap', client.ack.epoch);
		publish(createReplay({ size: 10 }), server.platform, topic, 1);
		publish(buffer, server.platform, topic, 1);
		expect(buffer.currentEpoch(topic)).not.toBe(client.ack.epoch);
		expect(buffer.since(topic, 0, client.ack.epoch)).toBeNull();
	});

	it('keeps sharing the platform epoch on a topic no buffer numbered yet', async () => {
		server = await createTestServer({});
		const topic = topicName('cold');
		const client = await connect(server.wsUrl, topic);
		clients.push(client);
		const buffer = createReplay({ size: 10 });
		publish(buffer, server.platform, topic, 1);
		expect(buffer.currentEpoch(topic)).toBe(client.ack.epoch);
		await until(() => rows(client).length > 0, 'the first frame');
		expect(rows(client)[0]).toMatchObject({ seq: 1, epoch: client.ack.epoch });
	});

	it.each([false, true])('preserves a load cursor at zero when first bound to a platform, replay before publish %s', async (early) => {
		server = await createTestServer({});
		const topic = topicName('ssr');
		const { platform } = server;
		const replay = createReplay();
		const initial = platform.topicEpoch(topic);
		const cursor = replay.read(topic, 0);
		const frames = [];
		const provider = Object.create(platform);
		provider.send = (_ws, _topic, event, data) => frames.push({ event, data });
		if (early) {
			replay.replay({}, topic, 0, provider, undefined, cursor.epoch);
			expect(frames.splice(0)).toEqual([{ event: 'end', data: null }]);
		}
		publish(replay, platform, topic, 2);
		expect(cursor.epoch).toBe(initial);
		expect(replay.currentEpoch(topic)).toBe(initial);
		expect(replay.read(topic, 0, cursor.epoch)).toMatchObject({ seq: 2, complete: true, epoch: initial });
		expect(replay.since(topic, 0, cursor.epoch).map(e => e.seq)).toEqual([1, 2]);
		replay.replay({}, topic, 0, provider, undefined, cursor.epoch);
		expect(frames.map(f => f.event)).toEqual(['msg', 'msg', 'end']);
		expect(replay.read(topic, 1, cursor.epoch)).toMatchObject({ seq: 2, complete: true, epoch: initial });
		expect(replay.read(topic, 1, (initial + 1) >>> 0).complete).toBe(false);
		replay.clearTopic(topic);
		publish(replay, platform, topic, 2);
		expect(replay.read(topic, 0, cursor.epoch).complete).toBe(false);
	});

	it('does not reissue a vacant token advertised by replay() after another buffer consumes and clears it', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('replay-advertised-vacant');
		const ws = { send() { return 1; }, getUserData() { return {}; } };
		const buf1 = createReplay();
		const buf2 = createReplay();
		const buf3 = createReplay();
		const buf4 = createReplay();
		publish(buf1, platform, topic, 1);
		buf2.replay(ws, topic, 0, platform);
		const v2 = platform.topicEpoch(topic);
		publish(buf3, platform, topic, 1);
		expect(buf3.currentEpoch(topic)).toBe(v2);
		buf3.clearTopic(topic);
		publish(buf4, platform, topic, 1);
		publish(buf2, platform, topic, 1);
		expect(buf2.currentEpoch(topic)).not.toBe(v2);
		expect(buf2.read(topic, 1, v2)).toMatchObject({ complete: false, events: [], seq: 1 });
	});

	it('keeps the fence when a partial publisher becomes lastPlatform before clearTopic', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const topic = topicName('partial-last-platform');
		const buf1 = createReplay();
		const buf2 = createReplay();
		publish(buf1, platform, topic, 1);
		const oldEpoch = buf1.currentEpoch(topic);
		publish(buf1, { publish: platform.publish.bind(platform) }, topic, 1);
		buf1.clearTopic(topic);
		publish(buf2, platform, topic, 2);
		expect(buf2.currentEpoch(topic)).not.toBe(oldEpoch);
		expect(buf2.read(topic, 1, oldEpoch)).toMatchObject({ complete: false, events: [], seq: 2 });
	});

	it('falls back to sync when bumpTopicEpoch throws and survives a throwing sync accessor', () => {
		const topicA = topicName('bump-throw-a');
		const topicB = topicName('bump-throw-b');
		let epoch = 777;
		const provider = {
			publish() { return true; },
			topicEpoch() { return epoch; },
			bumpTopicEpoch() { throw new Error('bump failed'); },
			[WS_SYNC_TOPIC_EPOCH](_t, next) { epoch = next; }
		};
		const buf = createReplay();
		buf.publish(provider, topicA, 'row', 1);
		expect(epoch).toBe(777);
		buf.clearTopic(topicA);
		expect(epoch).not.toBe(777);

		let failSync = false;
		const throwingSync = {
			publish() { return true; },
			send() { return 1; },
			topicEpoch() { return 888; },
			get [WS_SYNC_TOPIC_EPOCH]() {
				if (failSync) throw new Error('sync getter threw');
				return () => {};
			}
		};
		const buf2 = createReplay();
		buf2.publish(throwingSync, topicA, 'row', 1);
		buf2.publish(throwingSync, topicB, 'row', 1);
		failSync = true;
		expect(() => buf2.clear()).not.toThrow();
		expect(buf2.seq(topicA)).toBe(0);
		expect(buf2.seq(topicB)).toBe(0);
		expect(() => buf2.replay({}, topicA, 0, throwingSync)).not.toThrow();
	});

	it('keeps 20,000 live rings and 2,000 cold subscribers aligned across 100,000 first publishes', async () => {
		server = await createTestServer({});
		const { platform } = server;
		const local = Object.create(platform);
		local.publish = () => true;

		const live = createReplay({ size: 1, maxTopics: 50000 });
		live.publish(local, 'live-anchor', 'row', 1);
		const anchorEpoch = live.currentEpoch('live-anchor');
		expect(platform.topicEpoch('live-anchor')).toBe(anchorEpoch);
		for (let i = 0; i < 20000; i++) live.publish(local, 'live-x-' + i, 'row', 1);
		expect(platform.topicEpoch('live-anchor')).toBe(anchorEpoch);
		let liveMatched = 0;
		for (let i = 0; i < 20000; i++) {
			if (platform.topicEpoch('live-x-' + i) === live.currentEpoch('live-x-' + i)) liveMatched++;
		}
		expect(liveMatched).toBe(20000);
		live.clear();

		for (const reader of ['since', 'read', 'currentEpoch', 'cachedEpoch', 'none']) {
			const buf = createReplay();
			const topic = topicName('probe-' + reader);
			const ack = platform.topicEpoch(topic);
			const readEpoch = reader === 'since' ? (buf.since(topic, 0), buf.currentEpoch(topic))
				: reader === 'read' ? buf.read(topic, 0).epoch
				: reader === 'none' ? undefined
				: buf[reader](topic);
			buf.publish(local, topic, 'row', 1);
			const frame = buf.currentEpoch(topic);
			expect(frame, reader).toBe(ack);
			if (readEpoch !== undefined) {
				expect(readEpoch, reader).toBe(frame);
				expect(buf.read(topic, 0, readEpoch).complete, reader).toBe(true);
			}
			buf.clear();
		}

		const coldBefore = platform[WS_REPLAY_AUTHORITY].deliveries.size;
		const cold = createReplay({ size: 1, maxTopics: 200000 });
		const coldAcks = Array.from({ length: 2000 }, (_, i) => ['cold-sub-' + i, platform.topicEpoch('cold-sub-' + i)]);
		for (let i = 0; i < 100000; i++) cold.publish(local, 'churn-y-' + i, 'row', 1);
		let coldMatched = 0;
		for (const [topic, ack] of coldAcks) {
			cold.publish(local, topic, 'row', 1);
			if (cold.currentEpoch(topic) === ack) coldMatched++;
		}
		expect(coldMatched).toBe(2000);
		cold.clear();
		expect(platform[WS_REPLAY_AUTHORITY].deliveries.size).toBeLessThanOrEqual(coldBefore);
	}, 60000);

	it('retires epochs of a garbage-collected replay buffer without clear()', () => {
		const script = [
			`import { createTestServer } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/testing.js')).href)};`,
			`import { createReplay } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/plugins/replay/server.js')).href)};`,
			`import { WS_REPLAY_AUTHORITY } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/runtime/utils/epoch.js')).href)};`,
			'const server = await createTestServer({});',
			'const { platform } = server;',
			'const auth = platform[WS_REPLAY_AUTHORITY];',
			'function seed() {',
			'  const b = createReplay(); b.publish(platform, "gc-full", "row", 1);',
			'  const { publish } = createReplay(); publish(platform, "gc-destr", "row", 1);',
			'  return [b.currentEpoch("gc-full"), platform.topicEpoch("gc-destr")];',
			'}',
			'const [oldFull, oldDestructured] = seed();',
			'const beforeSize = auth.deliveries.size;',
			'for (let i = 0; i < 12 && auth.deliveries.size > 0; i++) {',
			'  globalThis.gc();',
			'  await new Promise((r) => setTimeout(r, 25));',
			'}',
			'const afterSize = auth.deliveries.size;',
			'const nextFull = platform.topicEpoch("gc-full");',
			'const nextDestr = platform.topicEpoch("gc-destr");',
			'const replacement = createReplay();',
			'replacement.publish(platform, "gc-full", "row", 2);',
			'replacement.publish(platform, "gc-destr", "row", 2);',
			'const result = {',
			'  beforeSize,',
			'  afterSize,',
			'  fullMoved: nextFull !== oldFull,',
			'  destrMoved: nextDestr !== oldDestructured,',
			'  fullRejected: replacement.read("gc-full", 1, oldFull).complete === false,',
			'  destrRejected: replacement.read("gc-destr", 1, oldDestructured).complete === false',
			'};',
			'await server.close();',
			'console.log(JSON.stringify(result));'
		].join('\n');
		const proc = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
			cwd: ROOT,
			encoding: 'utf8',
			timeout: 30000
		});
		expect(proc.status, proc.stderr).toBe(0);
		const lines = proc.stdout.trim().split(/\r?\n/);
		const result = JSON.parse(lines.at(-1));
		expect(result).toEqual({
			beforeSize: 2,
			afterSize: 0,
			fullMoved: true,
			destrMoved: true,
			fullRejected: true,
			destrRejected: true
		});
	}, 30000);

	it('recovers missed messages with the bundled client across readers, order and buffer warmth on createTestServer and Vite dev', async () => {
		const resumeCalls = [];
		const buffers = new Map();
		const activeBuffer = (topic) => buffers.get(topic);
		const makeResume = () => (ws, { lastSeenSeqs, lastSeenEpochs, platform }) => {
			for (const [topic, since] of Object.entries(lastSeenSeqs || {})) {
				const buf = activeBuffer(topic);
				if (!buf) continue;
				resumeCalls.push({ topic, since, epoch: lastSeenEpochs?.[topic] });
				buf.replay(ws, topic, since, platform, undefined, lastSeenEpochs?.[topic]);
			}
		};

		const runMatrix = async (wsUrl, getPlatform, getSockets, readers, warmValues) => {
			const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
			globalThis.window = win;
			globalThis.document = Object.assign(new EventTarget(), { hidden: false });
			const conn = client.connect({ url: wsUrl, reconnectInterval: 40 });
			const cases = [];
			try {
				await until(() => getSockets().length >= 1, 'bundled client connected');
				const platform = getPlatform();
				const ws = getSockets()[0];
				for (const warm of warmValues) {
					for (const reader of readers) {
						for (const before of [true, false]) {
							const topic = topicName(`matrix-${warm ? 'w' : 'f'}-${reader}-${before ? 'b' : 'a'}`);
							const buf = createReplay({ size: 20 });
							buffers.set(topic, buf);
							if (warm) buf.publish(platform, topic + '-warm', 'seed', 0);
							const invokeReader = () => {
								if (reader === 'none') return undefined;
								if (reader === 'seq') { buf.seq(topic); return undefined; }
								if (reader === 'since') { buf.since(topic, 0); return buf.currentEpoch(topic); }
								if (reader === 'read') return buf.read(topic, 0).epoch;
								if (reader === 'replay') { buf.replay(ws, topic, 0, platform); return buf.currentEpoch(topic); }
								return buf[reader](topic);
							};
							let readEpoch;
							if (before) readEpoch = invokeReader();
							const live = [];
							const replayed = [];
							conn.on(topic).subscribe((e) => { if (e) live.push(e); });
							conn.on('__replay:' + topic).subscribe((e) => { if (e) replayed.push(e); });
							await until(() => platform.subscribers(topic) === 1, 'subscribed to ' + topic);
							if (!before) readEpoch = invokeReader();
							const expectedEpoch = platform.topicEpoch(topic);
							if (readEpoch !== undefined) expect(readEpoch, topic).toBe(expectedEpoch);
							buf.publish(platform, topic, 'row', 'a');
							buf.publish(platform, topic, 'row', 'b');
							await until(() => live.length === 2, 'two live rows on ' + topic);
							expect(live.map((e) => [e.seq, e.epoch]), topic).toEqual([[1, expectedEpoch], [2, expectedEpoch]]);
							cases.push({ topic, buf, replayed, expectedEpoch });
						}
					}
				}
				const countBefore = resumeCalls.length;
				win.dispatchEvent(new Event('pagehide'));
				await until(() => getPlatform().subscribers(cases[0].topic) === 0, 'all unsubscribed on pagehide');
				const livePlatform = getPlatform();
				for (const c of cases) {
					c.buf.publish(livePlatform, c.topic, 'row', 'c');
					c.buf.publish(livePlatform, c.topic, 'row', 'd');
				}
				win.dispatchEvent(new Event('pageshow'));
				for (const c of cases) {
					await until(() => c.replayed.some((e) => e.event === 'end' && c.replayed.some((m) => m.event === 'msg')), 'replay on ' + c.topic);
					const msgs = c.replayed.filter((e) => e.event === 'msg').map((e) => e.data.data);
					expect(msgs, c.topic).toEqual(['c', 'd']);
				}
				expect(resumeCalls.length - countBefore).toBe(cases.length);
				for (const c of cases) {
					expect(resumeCalls.some((r) => r.topic === c.topic && r.since === 2 && r.epoch === c.expectedEpoch), c.topic).toBe(true);
				}

				// Stale epoch after clearTopic still rehydrates.
				const sample = cases[0];
				win.dispatchEvent(new Event('pagehide'));
				await until(() => getPlatform().subscribers(sample.topic) === 0, 'unsubscribed before reset');
				sample.buf.clearTopic(sample.topic);
				const resetEpoch = sample.buf.currentEpoch(sample.topic);
				win.dispatchEvent(new Event('pageshow'));
				await until(() => sample.replayed.some((e) => e.event === 'rehydrate'), 'rehydrate after clearTopic');
				expect(sample.replayed.find((e) => e.event === 'rehydrate').data.epoch).toBe(resetEpoch);
			} finally {
				conn.close();
				delete globalThis.window;
				delete globalThis.document;
			}
		};

		// 1. createTestServer: full 7 readers x 2 orders x 2 warmth states = 28 cases
		server = await createTestServer({
			handler: {
				open(ws) { sockets.push(ws); },
				resume: makeResume()
			}
		});
		await runMatrix(
			server.wsUrl,
			() => server.platform,
			() => sockets,
			['none', 'seq', 'since', 'read', 'currentEpoch', 'cachedEpoch', 'replay'],
			[false, true]
		);
		await server.close();
		server = null;

		// 2. Vite dev middleware: empty-topic readers agree with subscribe acks and first publish
		const mod = await import('../src/vite.js');
		const plugin = mod.default({ allowedOrigins: '*', handler: '/virtual-empty-read-handler' });
		const httpServer = createServer();
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		let devPlatform = null;
		const loaded = {
			open(_ws, ctx) {
				if (ctx?.platform) devPlatform = ctx.platform;
			}
		};
		try {
			await plugin.configureServer({
				httpServer,
				middlewares: { stack: [], use() {} },
				config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
				async ssrLoadModule() { return { default: loaded, ...loaded }; }
			});
			const devWsUrl = `ws://127.0.0.1:${httpServer.address().port}/ws`;
			for (const reader of ['since', 'read', 'currentEpoch', 'cachedEpoch']) {
				for (const before of [true, false]) {
					const topic = topicName(`vite-${reader}-${before ? 'b' : 'a'}`);
					const buf = createReplay({ size: 10 });
					const invokeReader = () => {
						if (reader === 'since') { buf.since(topic, 0); return buf.currentEpoch(topic); }
						if (reader === 'read') return buf.read(topic, 0).epoch;
						return buf[reader](topic);
					};
					let readEpoch;
					if (before) readEpoch = invokeReader();
					const peer = await connect(devWsUrl, topic);
					try {
						if (!before) readEpoch = invokeReader();
						expect(readEpoch, topic).toBe(peer.ack.epoch);
						buf.publish(devPlatform, topic, 'row', 'a');
						expect(buf.currentEpoch(topic), topic).toBe(peer.ack.epoch);
						expect(devPlatform.topicEpoch(topic), topic).toBe(peer.ack.epoch);
						expect(buf.read(topic, 0, readEpoch), topic).toMatchObject({ seq: 1, complete: true, epoch: peer.ack.epoch });
					} finally {
						peer.ws.terminate();
					}
					buf.clear();
				}
			}
		} finally {
			await new Promise((resolve) => httpServer.close(resolve));
		}
	}, 60000);
});

(hasUWS ? describe : describe.skip)('a replacement replay buffer on the built runtime', () => {
	let runtime;
	let platform;
	beforeAll(async () => {
		runtime = await startRealRuntime({ variant: 'default' });
		({ platform } = await import(pathToFileURL(path.join(ROOT, 'test/fixture', variantOut('default'), 'handler/platform.js')).href));
	}, 400000);
	afterAll(async () => { await runtime?.stop(); });

	it('numbers the topic under a new epoch and keeps a never-numbered topic on the platform epoch', () => {
		const topic = topicName('prod');
		const first = createReplay({ size: 10 });
		publish(first, platform, topic, 3);
		const oldEpoch = first.currentEpoch(topic);
		const second = createReplay({ size: 10 });
		publish(second, platform, topic, 4);
		expect(second.currentEpoch(topic)).not.toBe(oldEpoch);
		expect(platform.topicEpoch(topic)).toBe(second.currentEpoch(topic));
		expect(second.read(topic, 3, oldEpoch).complete).toBe(false);

		const cold = topicName('prod-cold');
		const coldEpoch = platform.topicEpoch(cold);
		const third = createReplay({ size: 10 });
		publish(third, platform, cold, 1);
		expect(third.currentEpoch(cold)).toBe(coldEpoch);
	});

	it('isolates in-flight reservations across unrelated platforms and releases failed first-publish records after rotation', async () => {
		const { WS_REPLAY_AUTHORITY } = await import('../src/runtime/utils/epoch.js');
		const server = await createTestServer({ handler: {} });
		try {
			// 1. Nested publish on an unrelated plain platform must NOT supersede an outer server reservation.
			const topic = topicName('scope-isolate');
			const outer = createReplay({ size: 10 });
			const nested = createReplay({ size: 10 });
			const plainPlatform = { publish() { return true; } };
			const wrappedServer = Object.create(server.platform);
			wrappedServer.publish = function (t, e, d, opts) {
				nested.publish(plainPlatform, t, 'inner', { x: 1 });
				return server.platform.publish(t, e, d, opts);
			};
			const outcome = outer.publish(wrappedServer, topic, 'outer', { x: 2 });
			expect(outcome.outcome).toBe('committed');
			const outerEpoch = outer.currentEpoch(topic);
			const replacement = createReplay({ size: 10 });
			replacement.publish(server.platform, topic, 'after', { x: 3 });
			expect(replacement.currentEpoch(topic)).not.toBe(outerEpoch);

			// 2. Failed first publish rotates the platform epoch and leaves no dead ended delivery entry.
			const failTopic = topicName('fail-first-release');
			const failingBuf = createReplay({ size: 10 });
			const throwingPlatform = Object.create(server.platform);
			throwingPlatform.publish = function () { throw new Error('boom'); };
			const failed = failingBuf.publish(throwingPlatform, failTopic, 'ev', { n: 1 });
			expect(failed.outcome).toBe('indeterminate');
			const authority = server.platform[WS_REPLAY_AUTHORITY];
			expect(authority.deliveries.has(failTopic)).toBe(false);
		} finally {
			await server.close();
		}
	});
});
