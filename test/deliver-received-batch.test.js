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
		await new Promise((r) => setTimeout(r, 40));
		expect(c1.rawFrames.length).toBe(beforeErrors);
	});

	it('falls back per-entry for non-batch or partial-topic subscribers and honors authorizeDelivery', async () => {
		const server = await createTestServer({
			egress: { windowMs: 60000, topic: { messages: 1 } },
			handler: {}
		});
		cleanups.push(() => server.close());

		const legacy = await connectRaw(server.wsUrl, []);
		const batched = await connectRaw(server.wsUrl, ['batch', 'batch.hoist:1']);
		cleanups.push(() => legacy.ws.terminate(), () => batched.ws.terminate());

		legacy.send({ type: 'subscribe', topic: 'room:a', ref: 1 });
		batched.send({ type: 'subscribe', topic: 'room:a', ref: 2 });
		await legacy.waitFor((f) => f.type === 'subscribed' && f.ref === 1);
		await batched.waitFor((f) => f.type === 'subscribed' && f.ref === 2);

		// Exhaust egress first.
		expect(server.platform.publish('room:a', 'burn', 1)).toBe(true);
		expect(server.platform.publish('room:a', 'burn', 2)).toBe(false);
		await expect.poll(() => legacy.parsed.filter((f) => f.event === 'burn').length).toBe(1);

		const legacyBefore = legacy.rawFrames.length;
		const batchedBefore = batched.rawFrames.length;
		server.platform.deliverReceivedBatch([
			{ topic: 'room:a', event: 'ev', data: 1, options: { seq: 10, epoch: 5, compress: true } },
			{ topic: 'room:a', event: 'ev', data: 2, options: { seq: 11, epoch: 5, compress: false } }
		]);
		await expect.poll(() => legacy.rawFrames.length - legacyBefore).toBe(2);
		await expect.poll(() => batched.rawFrames.length - batchedBefore).toBe(2);
		expect(legacy.parsed.slice(legacyBefore)).toEqual([
			{ topic: 'room:a', event: 'ev', data: 1, seq: 10, epoch: 5 },
			{ topic: 'room:a', event: 'ev', data: 2, seq: 11, epoch: 5 }
		]);

		// Disconnect legacy client so hoisted batch frame engages on batched client.
		legacy.ws.terminate();
		await expect.poll(() => server.platform.connections).toBe(1);
		const hoistBefore = batched.rawFrames.length;
		server.platform.deliverReceivedBatch([
			{ topic: 'room:a', event: 'ev', data: 3, options: { seq: 12, epoch: 5 } },
			{ topic: 'room:a', event: 'ev', data: 4, options: { seq: 13, epoch: 5 } }
		]);
		await expect.poll(() => batched.rawFrames.length - hoistBefore).toBe(1);
		expect(batched.parsed[hoistBefore]).toMatchObject({
			type: 'batch',
			topic: 'room:a',
			event: 'ev'
		});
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
		await new Promise((r) => setTimeout(r, 80));
		expect(devPlatform).not.toBeNull();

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

		// Fallback per-entry path (!allSameTopic && !allSeeAll) must still preserve `this` so topicEpoch override applies.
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
			expect(client.parsed[c1Before]).toEqual({ topic: 'dev:room', event: 'mut', data: 123, seq: 60, epoch: 77 });
			expect(c2.parsed[c2Before]).toEqual({ topic: 'dev:other', event: 'b', data: 2, seq: 61, epoch: 77 });
		} finally {
			devPlatform.topicEpoch = origTopicEpoch;
		}
	});

	describeUWS('built production runtime deliverReceivedBatch', () => {
		it('delivers one batch frame without incrementing publishCountWindow, records maxSeenSeq, and respects per-entry compress', async () => {
			const runtime = await startRealRuntime({ variant: 'default' });
			cleanups.push(() => runtime.stop());

			const builtDir = path.resolve(process.cwd(), 'test/fixture', variantOut('default'));
			const { platform } = await import(pathToFileURL(path.join(builtDir, 'handler/platform.js')).href);
			const { counters, maxSeenSeq } = await import(pathToFileURL(path.join(builtDir, 'handler/state.js')).href);
			const { app, WS_COMPRESSION_ON } = await import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href);

			const client = await connectRaw(runtime.wsUrl, ['batch']);
			cleanups.push(() => client.ws.terminate());
			const topic = 'prod-drb-' + Date.now();
			client.send({ type: 'subscribe', topic, ref: 1 });
			await client.waitFor((f) => f.type === 'subscribed' && f.ref === 1);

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
				// Both entries opt into compress: true -> shared batch frame compresses when WS_COMPRESSION_ON (and above the text floor).
				platform.deliverReceivedBatch([
					{ topic, event: 'x', data: { n: 1, pad }, options: { seq: 300, epoch: 12, jitterMs: 15, compress: true } },
					{ topic, event: 'y', data: { n: 2, pad }, options: { seq: 301, epoch: 12, compress: true } }
				]);
				// Mixed compress: true and false -> shared batch frame stays uncompressed so opt-out is honored.
				platform.deliverReceivedBatch([
					{ topic, event: 'z', data: { n: 3, pad }, options: { seq: 302, epoch: 12, compress: true } },
					{ topic, event: 'w', data: { n: 4, pad }, options: { seq: 303, epoch: 12, compress: false } }
				]);
			} finally {
				app.publish = origPublish;
			}
			await expect.poll(() => client.rawFrames.length - framesBefore).toBe(2);
			expect(counters.publishCountWindow).toBe(countBefore);
			expect(maxSeenSeq.get(topic)).toBe(303);
			expect(compressFlags).toEqual([WS_COMPRESSION_ON, false]);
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
		}, 400000);
	});
});
