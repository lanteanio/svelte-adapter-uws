import path from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';
import uws from '../src/vite.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const describeUWS = hasUWS ? describe : describe.skip;

async function connectRaw(url, caps = ['batch']) {
	const ws = new WebSocket(url);
	/** @type {string[]} */
	const rawFrames = [];
	/** @type {any[]} */
	const parsed = [];
	ws.on('message', (data) => {
		const text = data.toString();
		rawFrames.push(text);
		parsed.push(JSON.parse(text));
	});
	await new Promise((resolve, reject) => {
		ws.once('open', resolve);
		ws.once('error', reject);
	});
	if (caps.length > 0) ws.send(JSON.stringify({ type: 'hello', caps }));
	return {
		ws,
		rawFrames,
		parsed,
		send(obj) { ws.send(JSON.stringify(obj)); },
		async waitFor(pred, ms = 3000) {
			const end = Date.now() + ms;
			while (Date.now() < end) {
				const found = parsed.find(pred);
				if (found) return found;
				await new Promise((r) => setTimeout(r, 10));
			}
			throw new Error('Timed out waiting for frame; got ' + JSON.stringify(parsed));
		}
	};
}

describe('platform.deliverReceivedBatch', () => {
	/** @type {Array<() => Promise<void> | void>} */
	const cleanups = [];
	afterEach(async () => {
		while (cleanups.length > 0) {
			try { await cleanups.pop()(); } catch {}
		}
	});

	it('delivers in one frame per subscriber while local egress limits are exhausted, never relays, and honors per-entry options', async () => {
		const relayed = [];
		const server = await createTestServer({
			egress: { windowMs: 60000, topic: { messages: 3 } },
			__onPublish(frame) { relayed.push(frame); },
			handler: {}
		});
		cleanups.push(() => server.close());

		const c1 = await connectRaw(server.wsUrl, ['batch']);
		cleanups.push(() => c1.ws.terminate());
		c1.send({ type: 'subscribe', topic: 'room:1', ref: 1 });
		await c1.waitFor((f) => f.type === 'subscribed' && f.ref === 1);

		// Exhaust the local topic egress budget (3 messages) via normal publish().
		expect(server.platform.publish('room:1', 'seed', 1)).toBe(true);
		expect(server.platform.publish('room:1', 'seed', 2)).toBe(true);
		expect(server.platform.publish('room:1', 'seed', 3)).toBe(true);
		expect(server.platform.publish('room:1', 'blocked', 4)).toBe(false);
		await expect.poll(() => c1.parsed.filter((f) => f.event === 'seed').length).toBe(3);

		const relayedBefore = relayed.length;
		expect(relayedBefore).toBe(3);
		const framesBefore = c1.rawFrames.length;

		// 8 batches of 2 messages (16 total): every batch arrives as ONE frame despite exhausted egress!
		for (let b = 0; b < 8; b++) {
			const baseSeq = 100 + b * 2;
			server.platform.deliverReceivedBatch([
				{ topic: 'room:1', event: 'tick', data: { b, n: 1 }, options: { seq: baseSeq, epoch: 42, jitterMs: 25 } },
				{ topic: 'room:1', event: 'tick', data: { b, n: 2 }, options: { seq: baseSeq + 1, epoch: 42, jitterMs: 50, compress: true } }
			]);
		}

		await expect.poll(() => c1.rawFrames.length - framesBefore).toBe(8);
		// Never re-relayed!
		expect(relayed.length).toBe(relayedBefore);

		const batchFrames = c1.parsed.slice(framesBefore);
		expect(batchFrames.length).toBe(8);
		for (let b = 0; b < 8; b++) {
			expect(batchFrames[b].type).toBe('batch');
			expect(batchFrames[b].events).toEqual([
				{ topic: 'room:1', event: 'tick', data: { b, n: 1 }, seq: 100 + b * 2, epoch: 42, j: 25 },
				{ topic: 'room:1', event: 'tick', data: { b, n: 2 }, seq: 101 + b * 2, epoch: 42, j: 50 }
			]);
		}

		// CoalesceKey collapses duplicates keeping latest, and seq: true / invalid topic throw atomically with zero partial delivery.
		const beforeCoalesce = c1.rawFrames.length;
		server.platform.deliverReceivedBatch([
			{ topic: 'room:1', event: 'pos', data: { x: 1 }, coalesceKey: 'u1', options: { seq: false } },
			{ topic: 'room:1', event: 'pos', data: { x: 2 }, coalesceKey: 'u1', options: { seq: false } },
			{ topic: 'room:1', event: 'pos', data: { x: 9 }, options: { seq: 200, epoch: 77 } }
		]);
		await expect.poll(() => c1.rawFrames.length - beforeCoalesce).toBe(1);
		expect(c1.parsed[beforeCoalesce]).toEqual({
			type: 'batch',
			events: [
				{ topic: 'room:1', event: 'pos', data: { x: 2 } },
				{ topic: 'room:1', event: 'pos', data: { x: 9 }, seq: 200, epoch: 77 }
			]
		});

		const beforeErrors = c1.rawFrames.length;
		expect(() => server.platform.deliverReceivedBatch([
			{ topic: 'room:1', event: 'ok', data: 1, options: { seq: 201 } },
			{ topic: 'room:1', event: 'bad', data: 2, options: { seq: /** @type {any} */ (true) } }
		])).toThrow(TypeError);
		expect(() => server.platform.deliverReceivedBatch([
			{ topic: 'room:1', event: 'ok', data: 1 },
			{ topic: 'bad"topic', event: 'ok', data: 2 }
		])).toThrow();
		server.platform.deliverReceived('room:1', 'end', null);
		await c1.waitFor(f => f.event === 'end');
		expect(c1.parsed.slice(beforeErrors)).toEqual([{ topic: 'room:1', event: 'end', data: null }]);
	});

	async function subscribe(wsUrl, caps, ...topics) {
		const client = await connectRaw(wsUrl, caps);
		cleanups.push(() => client.ws.terminate());
		for (const [i, topic] of topics.entries()) {
			client.send({ type: 'subscribe', topic, ref: i + 1 });
			await client.waitFor((f) => f.type === 'subscribed' && f.ref === i + 1);
		}
		return client;
	}

	async function checkMixedSubscribers(platform, wsUrl) {
		const full = await subscribe(wsUrl, ['batch'], 'room:a', 'room:b');
		const partial = await subscribe(wsUrl, ['batch', 'batch.hoist:1'], 'room:a');
		const legacy = await subscribe(wsUrl, [], 'room:a');
		const clients = [full, partial, legacy];
		const start = clients.map(c => c.parsed.length);
		let reads = 0;
		let encodes = 0;
		const last = {
			topic: 'room:a',
			event: 'tick',
			get data() {
				if (++reads !== 1) throw new Error('second payload read');
				return { toJSON() { encodes++; return 2; } };
			},
			options: { seq: 11n, epoch: 5, jitterMs: 21, compress: false }
		};
		platform.deliverReceivedBatch([
			{ topic: 'room:a', event: 'tick', data: 1, options: { seq: 10, epoch: 5, jitterMs: 7 } },
			last
		], { compress: true });
		expect([reads, encodes]).toEqual([1, 1]);

		// A serializer can mutate a later entry or even remove it from the caller's array.
		const tail = { topic: 'room:a', event: 'tail', data: 5, options: { seq: 13, epoch: 5 } };
		const messages = [
			{ topic: 'room:a', event: 'tick', data: { toJSON() {
				tail.topic = 'room:b';
				tail.event = 'changed';
				tail.data = 0;
				tail.options.seq = 99;
				messages.pop();
				return 3;
			} }, options: { seq: 12, epoch: 5 } },
			{ topic: 'room:b', event: 'private', data: 4, options: { seq: false } },
			tail
		];
		platform.deliverReceivedBatch(messages);
		platform.deliverReceived('room:a', 'end', null);
		await Promise.all(clients.map(c => c.waitFor(f => f.event === 'end')));

		const first = { topic: 'room:a', event: 'tick', data: 1, seq: 10, epoch: 5, j: 7 };
		const second = { topic: 'room:a', event: 'tick', data: 2, seq: 11, epoch: 5, j: 21 };
		const third = { topic: 'room:a', event: 'tick', data: 3, seq: 12, epoch: 5 };
		const fifth = { topic: 'room:a', event: 'tail', data: 5, seq: 13, epoch: 5 };
		expect(full.parsed.slice(start[0], -1)).toEqual([
			{ type: 'batch', events: [first, second] },
			{ type: 'batch', events: [third, { topic: 'room:b', event: 'private', data: 4 }, fifth] }
		]);
		expect(partial.parsed.slice(start[1], -1)).toEqual([
			{ type: 'batch', topic: 'room:a', event: 'tick', events: [
				{ data: 1, seq: 10, epoch: 5, j: 7 },
				{ data: 2, seq: 11, epoch: 5, j: 21 }
			] },
			{ type: 'batch', topic: 'room:a', events: [
				{ event: 'tick', data: 3, seq: 12, epoch: 5 },
				{ event: 'tail', data: 5, seq: 13, epoch: 5 }
			] }
		]);
		expect(legacy.parsed.slice(start[2], -1)).toEqual([first, second, third, fifth]);
	}

	it('keeps capable peers batched alongside legacy and partial subscribers under exhausted egress', async () => {
		const server = await createTestServer({
			egress: { windowMs: 60000, topic: { messages: 1 } },
			handler: {}
		});
		cleanups.push(() => server.close());
		const seed = await subscribe(server.wsUrl, ['batch'], 'room:a');
		server.platform.deliverReceivedBatch([{ topic: 'room:a', event: 'received', data: 0 }]);
		expect(await seed.waitFor(f => f.type === 'batch')).toEqual({
			type: 'batch', events: [{ topic: 'room:a', event: 'received', data: 0 }]
		});
		expect(server.platform.publish('room:a', 'burn', 1)).toBe(true);
		expect(server.platform.publish('room:a', 'burn', 2)).toBe(false);
		await seed.waitFor(f => f.event === 'burn');
		await checkMixedSubscribers(server.platform, server.wsUrl);
	});

	it('rejects a failed serialization before any peer receives a prefix', async () => {
		const server = await createTestServer({ handler: {} });
		cleanups.push(() => server.close());
		const legacy = await subscribe(server.wsUrl, [], 'room:a');
		const capable = await subscribe(server.wsUrl, ['batch'], 'room:a');
		const before = [legacy.parsed.length, capable.parsed.length];
		expect(() => server.platform.deliverReceivedBatch([
			{ topic: 'room:a', event: 'first', data: 1 },
			{ topic: 'room:a', event: 'bad', get data() { throw new Error('cannot read payload'); } }
		])).toThrow('cannot read payload');
		expect(() => server.platform.deliverReceivedBatch([
			{ topic: 'room:a', event: 'first', data: 1 },
			{ topic: 'room:a', event: 'bad', data: 2n }
		])).toThrow(TypeError);
		server.platform.deliverReceived('room:a', 'end', null);
		for (const [i, peer] of [legacy, capable].entries()) {
			await peer.waitFor(f => f.event === 'end');
			expect(peer.parsed.slice(before[i])).toEqual([{ topic: 'room:a', event: 'end', data: null }]);
		}
	});

	it('authorizes only the visible entries and withholds the entire denied frame', async () => {
		const server = await createTestServer({ handler: {} });
		cleanups.push(() => server.close());
		const seen = [];
		server.platform.authorizeDelivery((_ws, delivery) => {
			seen.push(delivery.data);
			return delivery.event !== 'denied';
		});
		const allowed = await subscribe(server.wsUrl, ['batch'], 'room:a');
		const denied = await subscribe(server.wsUrl, ['batch'], 'room:a', 'room:b');
		const closeCode = new Promise(resolve => denied.ws.once('close', resolve));
		const start = denied.parsed.length;
		server.platform.deliverReceivedBatch([
			{ topic: 'room:a', event: 'tick', data: 1 },
			{ topic: 'room:b', event: 'denied', data: 2 }
		]);
		expect(await closeCode).toBe(1013);
		expect(denied.parsed.slice(start)).toEqual([]);
		expect(await allowed.waitFor(f => f.type === 'batch')).toEqual({
			type: 'batch', events: [{ topic: 'room:a', event: 'tick', data: 1 }]
		});
		expect(seen.sort()).toEqual([1, 1, 2]);
	});

	it('checks legacy membership again after each delivery decision', async () => {
		const server = await createTestServer({ handler: {} });
		cleanups.push(() => server.close());
		server.platform.authorizeDelivery((ws, delivery) => {
			if (delivery.event === 'first') ws.unsubscribe('room:b');
			return true;
		});
		const peer = await subscribe(server.wsUrl, [], 'room:a', 'room:b');
		const start = peer.parsed.length;
		server.platform.deliverReceivedBatch([
			{ topic: 'room:a', event: 'first', data: 1 },
			{ topic: 'room:b', event: 'later', data: 2 },
			{ topic: 'room:a', event: 'end', data: 3 }
		]);
		await peer.waitFor(f => f.event === 'end');
		expect(peer.parsed.slice(start)).toEqual([
			{ topic: 'room:a', event: 'first', data: 1 },
			{ topic: 'room:a', event: 'end', data: 3 }
		]);
	});

	it('serializes each payload getter before the next getter reuses its object', async () => {
		const server = await createTestServer({ handler: {} });
		cleanups.push(() => server.close());
		const peer = await subscribe(server.wsUrl, ['batch'], 'one');
		const shared = { n: 0 };
		const reads = [];
		server.platform.deliverReceivedBatch([1, 2].map(n => ({
			topic: 'one',
			event: 'value',
			get data() { reads.push(n); shared.n = n; return shared; }
		})));
		expect(reads).toEqual([1, 2]);
		expect(await peer.waitFor(f => f.type === 'batch')).toEqual({
			type: 'batch',
			events: [
				{ topic: 'one', event: 'value', data: { n: 1 } },
				{ topic: 'one', event: 'value', data: { n: 2 } }
			]
		});
	});

	async function checkSplitMembership(platform, wsUrl) {
		const legacy = await subscribe(wsUrl, [], 'split:a');
		const peer = await subscribe(wsUrl, ['batch'], 'split:a', 'split:b');
		const start = peer.parsed.length;
		const decisions = [];
		platform.authorizeDelivery((ws, delivery) => {
			if (delivery.event === 'first' && ws.isSubscribed('split:b')) ws.unsubscribe('split:b');
			decisions.push(delivery.event);
			return true;
		}, { maxPendingBytes: 4 * 1024 * 1024 });
		const data = 'x'.repeat(540000);
		platform.deliverReceivedBatch([
			{ topic: 'split:a', event: 'first', data },
			// One whole frame disappears and the last frame loses only its first entry.
			{ topic: 'split:b', event: 'removed', data },
			{ topic: 'split:b', event: 'later', data },
			{ topic: 'split:a', event: 'tail', data: 3, options: { seq: 10, epoch: 5 } }
		]);
		platform.deliverReceived('split:a', 'end', null);
		await Promise.all([peer, legacy].map(c => c.waitFor(f => f.event === 'end')));
		const frames = peer.parsed.slice(start, -1);
		expect(frames.map(f => f.events?.map(e => e.event))).toEqual([['first'], ['tail']]);
		expect(frames[0].events[0].data.length).toBe(540000);
		expect(frames[1].events[0]).toEqual({ topic: 'split:a', event: 'tail', data: 3, seq: 10, epoch: 5 });
		expect(decisions).not.toContain('removed');
		expect(decisions).not.toContain('later');
	}

	it('rechecks memberships between split frames while preserving the subscribed tail', async () => {
		const server = await createTestServer({ handler: {} });
		cleanups.push(() => server.close());
		await checkSplitMembership(server.platform, server.wsUrl);
	});

	it('captures a received event once while a subscriber is resuming', async () => {
		const server = await createTestServer({
			handler: {
				resume() {
					server.platform.deliverReceivedBatch([
						{ topic: 'room:a', event: 'tick', data: 7, options: { seq: 44, epoch: 5, jitterMs: 8 } },
						{ topic: 'room:b', event: 'tick', data: 8, options: { seq: 45, epoch: 7 } }
					]);
				}
			}
		});
		cleanups.push(() => server.close());
		const peer = await subscribe(server.wsUrl, ['batch']);
		peer.send({ type: 'subscribe', topic: 'room:a', ref: 1, recover: { offset: 43 } });
		await peer.waitFor(f => f.type === 'subscribed' && f.ref === 1);
		expect(peer.parsed.filter(f => f.event === 'tick' || f.type === 'batch')).toEqual([
			{ topic: 'room:a', event: 'tick', data: 7, seq: 44, epoch: 5, j: 8 }
		]);
	});

	it('queues the serialized bytes and receiver epoch while a delivery policy is deciding', async () => {
		const server = await createTestServer({ handler: {} });
		cleanups.push(() => server.close());
		const { platform } = server;
		let nested = false;
		let reads = 0;
		let encodes = 0;
		platform.authorizeDelivery((_ws, delivery) => {
			if (delivery.event === 'outer' && !nested) {
				nested = true;
				const payload = { n: 1, toJSON() { encodes++; return this.n; } };
				const receiver = { topicEpoch() { return this.generation; }, generation: 42 };
				platform.deliverReceivedBatch.call(receiver, [
					{ topic: 'room:a', event: 'old', coalesceKey: 'key', get data() { throw new Error('superseded'); } },
					{ topic: 'room:a', event: 'inner', coalesceKey: 'key', get data() { reads++; return payload; }, options: { seq: 23 } }
				]);
				receiver.generation++;
				payload.n++;
			}
			return true;
		});
		const legacy = await subscribe(server.wsUrl, [], 'room:a');
		const capable = await subscribe(server.wsUrl, ['batch'], 'room:a');
		const start = [legacy.parsed.length, capable.parsed.length];
		platform.deliverReceived('room:a', 'outer', 0);
		await legacy.waitFor(f => f.event === 'inner');
		await capable.waitFor(f => f.type === 'batch');
		const outer = { topic: 'room:a', event: 'outer', data: 0 };
		const inner = { topic: 'room:a', event: 'inner', data: 1, seq: 23, epoch: 42 };
		expect(legacy.parsed.slice(start[0])).toEqual([outer, inner]);
		expect(capable.parsed.slice(start[1])).toEqual([outer, { type: 'batch', events: [inner] }]);
		expect([reads, encodes]).toEqual([1, 1]);
	});

	it('works on Vite dev server preserving per-entry seq, epoch, jitterMs, and single batch frame', async () => {
		const httpServer = createServer();
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise((resolve) => httpServer.close(resolve)));

		let devPlatform = null;
		const plugin = uws({ allowedOrigins: '*', handler: '/virtual-drb' });
		await plugin.configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {}, plugins: [] },
			async ssrLoadModule() {
				return {
					init({ platform }) { devPlatform = platform; },
					message() {}
				};
			}
		});
		await expect.poll(() => devPlatform).not.toBeNull();

		const wsUrl = `ws://127.0.0.1:${/** @type {any} */ (httpServer.address()).port}/ws`;
		const client = await connectRaw(wsUrl, ['batch']);
		cleanups.push(() => client.ws.terminate());
		client.send({ type: 'subscribe', topic: 'dev:room', ref: 1 });
		await client.waitFor((f) => f.type === 'subscribed' && f.ref === 1);

		const before = client.rawFrames.length;
		devPlatform.deliverReceivedBatch([
			{ topic: 'dev:room', event: 'a', data: 1, options: { seq: 50, epoch: 9, jitterMs: 10 } },
			{ topic: 'dev:room', event: 'b', data: 2, options: { seq: 51, epoch: 9 } }
		]);
		await expect.poll(() => client.rawFrames.length - before).toBe(1);
		expect(client.parsed[before]).toEqual({
			type: 'batch',
			events: [
				{ topic: 'dev:room', event: 'a', data: 1, seq: 50, epoch: 9, j: 10 },
				{ topic: 'dev:room', event: 'b', data: 2, seq: 51, epoch: 9 }
			]
		});

		// Each filtered batch uses the receiver's epoch for its own topic.
		const c2 = await connectRaw(wsUrl, ['batch']);
		cleanups.push(() => c2.ws.terminate());
		c2.send({ type: 'subscribe', topic: 'dev:other', ref: 2 });
		await c2.waitFor((f) => f.type === 'subscribed' && f.ref === 2);

		const origTopicEpoch = devPlatform.topicEpoch;
		devPlatform.topicEpoch = () => 77;
		try {
			const c1Before = client.rawFrames.length;
			const c2Before = c2.rawFrames.length;
			const mutatingMsg = {
				topic: 'dev:room',
				event: 'mut',
				data: { toJSON() { mutatingMsg.topic = 'dev:other'; return 123; } },
				options: { seq: 60 }
			};
			devPlatform.deliverReceivedBatch([
				mutatingMsg,
				{ topic: 'dev:other', event: 'b', data: 2, options: { seq: 61 } }
			]);
			await expect.poll(() => client.rawFrames.length - c1Before).toBe(1);
			await expect.poll(() => c2.rawFrames.length - c2Before).toBe(1);
			expect(client.parsed[c1Before]).toEqual({ type: 'batch', events: [{ topic: 'dev:room', event: 'mut', data: 123, seq: 60, epoch: 77 }] });
			expect(c2.parsed[c2Before]).toEqual({ type: 'batch', events: [{ topic: 'dev:other', event: 'b', data: 2, seq: 61, epoch: 77 }] });
		} finally {
			devPlatform.topicEpoch = origTopicEpoch;
		}
		await checkMixedSubscribers(devPlatform, wsUrl);
		await checkSplitMembership(devPlatform, wsUrl);
	});

	describeUWS('built production runtime deliverReceivedBatch', () => {
		it('delivers one batch frame without incrementing publishCountWindow, records maxSeenSeq, and respects per-entry compress', async () => {
			const runtime = await startRealRuntime({ variant: 'receivedbatch' });
			cleanups.push(() => runtime.stop());

			const builtDir = path.resolve(process.cwd(), 'test/fixture', variantOut('receivedbatch'));
			const { platform } = await import(pathToFileURL(path.join(builtDir, 'handler/platform.js')).href);
			const { counters, maxSeenSeq } = await import(pathToFileURL(path.join(builtDir, 'handler/state.js')).href);
			const { app } = await import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href);

			const client = await connectRaw(runtime.wsUrl, ['batch']);
			cleanups.push(() => client.ws.terminate());
			const topic = 'prod-drb-' + Date.now();
			client.send({ type: 'subscribe', topic, ref: 1 });
			await client.waitFor((f) => f.type === 'subscribed' && f.ref === 1);

			expect(client.ws.extensions).toContain('permessage-deflate');
			expect(platform.publish(topic, 'seed', 1)).toBe(true);
			expect(platform.publish(topic, 'blocked', 2)).toBe(false);
			await client.waitFor(f => f.event === 'seed');
			const countBefore = counters.publishCountWindow;
			const framesBefore = client.rawFrames.length;
			/** @type {boolean[]} */
			const compressFlags = [];
			const origPublish = app.publish.bind(app);
			app.publish = (t, msg, bin, compress) => {
				if (t === topic) compressFlags.push(Boolean(compress));
				return origPublish(t, msg, bin, compress);
			};

			const pad = 'p'.repeat(140);
			try {
				// Both entries opt in, and the frame exceeds the compression floor.
				platform.deliverReceivedBatch([
					{ topic, event: 'x', data: { n: 1, pad }, options: { seq: 300, epoch: 12, jitterMs: 15, compress: true } },
					{ topic, event: 'y', data: { n: 2, pad }, options: { seq: 301, epoch: 12, compress: true } }
				]);
				// An explicit opt-out overrides the batch default.
				platform.deliverReceivedBatch([
					{ topic, event: 'z', data: { n: 3, pad }, options: { seq: 302, epoch: 12 } },
					{ topic, event: 'w', data: { n: 4, pad }, options: { seq: 303, epoch: 12, compress: false } }
				], { compress: true });
			} finally {
				app.publish = origPublish;
			}
			expect(counters.publishCountWindow).toBe(countBefore);
			await expect.poll(() => client.rawFrames.length - framesBefore).toBe(2);
			expect(maxSeenSeq.get(topic)).toBe(303);
			expect(compressFlags).toEqual([true, false]);
			expect(client.parsed[framesBefore]).toEqual({
				type: 'batch',
				events: [
					{ topic, event: 'x', data: { n: 1, pad }, seq: 300, epoch: 12, j: 15 },
					{ topic, event: 'y', data: { n: 2, pad }, seq: 301, epoch: 12 }
				]
			});
			expect(client.parsed[framesBefore + 1]).toEqual({
				type: 'batch',
				events: [
					{ topic, event: 'z', data: { n: 3, pad }, seq: 302, epoch: 12 },
					{ topic, event: 'w', data: { n: 4, pad }, seq: 303, epoch: 12 }
				]
			});
			await checkMixedSubscribers(platform, runtime.wsUrl);
			await checkSplitMembership(platform, runtime.wsUrl);
		}, 400000);
	});
});
