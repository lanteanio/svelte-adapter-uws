// A replay buffer that replaces another on the same platform restarts the
// topic's numbering at 1, so it must not reuse the epoch the earlier buffer
// numbered under: a cursor read in the old sequence would otherwise match the
// new one and gap-fill from the wrong history. A topic no buffer numbered yet
// keeps sharing the platform's epoch, so a subscriber that arrived before the
// first publish stays resumable.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';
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
		let sent = 0;
		for (let i = 0; i < 2_000_300; i++) {
			if (churn.publish(local, names[i % names.length], 'row', i).seq === 1) sent++;
		}
		expect(sent).toBe(2_000_300);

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
		expect(replay.currentEpoch(topic)).toBe(initial);
		expect(replay.read(topic, 0, cursor.epoch)).toMatchObject({ seq: 2, complete: true, epoch: initial });
		expect(replay.since(topic, 0, cursor.epoch).map(e => e.seq)).toEqual([1, 2]);
		replay.replay({}, topic, 0, provider, undefined, cursor.epoch);
		expect(frames.map(f => f.event)).toEqual(['msg', 'msg', 'end']);
		expect(replay.read(topic, 1, cursor.epoch).complete).toBe(false);
		replay.clearTopic(topic);
		publish(replay, platform, topic, 2);
		expect(replay.read(topic, 0, cursor.epoch).complete).toBe(false);
	});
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
});
