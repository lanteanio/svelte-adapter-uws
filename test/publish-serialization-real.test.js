import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

for (const surface of ['production', 'testing']) {
	describeUWS(`${surface} publish serialization`, () => {
		let runtime;
		let platform;
		let seen;
		let ws;
		const frames = [];

		beforeAll(async () => {
			if (surface === 'production') {
				runtime = await startRealRuntime();
				({ platform } = await import('./fixture/build/handler/platform.js'));
				({ maxSeenSeq: seen } = await import('./fixture/build/handler/state.js'));
			} else {
				const { createTestServer } = await import('../src/testing.js');
				runtime = await createTestServer();
				platform = runtime.platform;
			}
			ws = new WebSocket(runtime.wsUrl);
			ws.on('message', data => {
				const frame = JSON.parse(data.toString());
				if (frame.type === 'batch') frames.push(...frame.events);
				else frames.push(frame);
			});
			await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
			ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
		}, 400000);

		afterAll(async () => {
			ws?.terminate();
			if (surface === 'production') await runtime?.stop();
			else await runtime?.close();
		});

		async function waitFor(predicate) {
			await expect.poll(() => frames.find(predicate), { timeout: 3000 }).toBeTruthy();
			return frames.find(predicate);
		}

		async function subscribe(topic) {
			ws.send(JSON.stringify({ type: 'subscribe', topic, ref: topic }));
			await waitFor(frame => frame.type === 'subscribed' && frame.ref === topic);
		}

		for (const [kind, bad] of [
			['bigint', () => 1n],
			['function', () => () => 1],
			['symbol', () => Symbol('value')],
			['cycle', () => { const value = {}; value.self = value; return value; }],
			['undefined-toJSON', () => ({ toJSON() {} })],
			['throwing-toJSON', () => ({ toJSON() { throw new TypeError('cannot serialize'); } })]
		]) {
			it(`does not stamp a refused ${kind} publication`, async () => {
				const topic = `serialization:${surface}:${kind}`;
				await subscribe(topic);
				platform.publish(topic, 'value', 'before');
				expect(() => platform.publish(topic, 'refused', bad())).toThrow(TypeError);
				platform.publish(topic, 'value', 'after');
				await waitFor(frame => frame.topic === topic && frame.data === 'after');
				expect(frames.filter(frame => frame.topic === topic && frame.event === 'value').map(frame => frame.seq)).toEqual([1, 2]);
				expect(frames.some(frame => frame.topic === topic && frame.event === 'refused')).toBe(false);
			});
		}

		it('serializes once and stamps reentrant publications in their delivery order', async () => {
			const topic = `serialization:${surface}:reentrant`;
			await subscribe(topic);
			let calls = 0;
			platform.publish(topic, 'value', {
				toJSON() {
					calls++;
					platform.publish(topic, 'value', 'nested');
					return 'outer';
				}
			});
			await waitFor(frame => frame.topic === topic && frame.data === 'outer');
			expect(calls).toBe(1);
			expect(frames.filter(frame => frame.topic === topic && frame.event === 'value').map(frame => [frame.data, frame.seq])).toEqual([['nested', 1], ['outer', 2]]);
		});

		it('does not stamp any entry of a batch whose later value is refused', async () => {
			const topic = `serialization:${surface}:batch`;
			await subscribe(topic);
			platform.publish(topic, 'value', 'before');
			expect(() => platform.publishBatched([
				{ topic, event: 'refused', data: 'first' },
				{ topic, event: 'refused', data: 1n }
			])).toThrow(TypeError);
			platform.publishBatched([
				{ topic, event: 'value', data: 'second' },
				{ topic, event: 'value', data: 'third' }
			]);
			await waitFor(frame => frame.topic === topic && frame.data === 'third');
			expect(frames.filter(frame => frame.topic === topic && frame.event === 'value').map(frame => frame.seq)).toEqual([1, 2, 3]);
			expect(frames.some(frame => frame.topic === topic && frame.event === 'refused')).toBe(false);
		});

		// The wire and game lanes stamp as publish does, so they must refuse the
		// same values before taking a seq. A codec that never encodes keeps every
		// frame on the JSON envelope the client reads here; `state` puts
		// publishWireBatch on its stamping lane, its absence on the per-entry one.
		const statelessWire = { capability: 'serialization.stateless:1', schemaVersion: 1, encode: () => null };
		const statefulWire = { capability: 'serialization.stateful:1', schemaVersion: 1, state: {}, encode: () => null };
		const seqsOf = (topic) => frames.filter(frame => frame.topic === topic && frame.event === 'value').map(frame => frame.seq);
		const refusedValues = [
			['bigint', () => 1n],
			['throwing-toJSON', () => ({ toJSON() { throw new TypeError('cannot serialize'); } })]
		];

		for (const [kind, bad] of refusedValues) {
			it(`does not stamp a refused ${kind} publishWire`, async () => {
				const topic = `serialization:${surface}:wire:${kind}`;
				await subscribe(topic);
				platform.publishWire(topic, 'value', 'before', statelessWire);
				expect(() => platform.publishWire(topic, 'refused', bad(), statelessWire)).toThrow(TypeError);
				platform.publishWire(topic, 'value', 'after', statelessWire);
				await waitFor(frame => frame.topic === topic && frame.data === 'after');
				expect(seqsOf(topic)).toEqual([1, 2]);
				expect(frames.some(frame => frame.topic === topic && frame.event === 'refused')).toBe(false);
			});

			it(`does not stamp a refused ${kind} game publication`, async () => {
				const topic = `serialization:${surface}:game:${kind}`;
				await subscribe(topic);
				platform.publishGame(null, topic, 'value', 'before');
				expect(() => platform.publishGame(null, topic, 'refused', bad())).toThrow(TypeError);
				platform.publishGame(null, topic, 'value', 'after');
				await waitFor(frame => frame.topic === topic && frame.data === 'after');
				expect(seqsOf(topic)).toEqual([1, 2]);
				expect(frames.some(frame => frame.topic === topic && frame.event === 'refused')).toBe(false);
			});
		}

		it('does not stamp any entry of a stateful wire batch whose later value is refused', async () => {
			const topic = `serialization:${surface}:wire-batch`;
			await subscribe(topic);
			platform.publishWire(topic, 'value', 'before', statefulWire);
			expect(() => platform.publishWireBatch(topic, 'refused', [{ data: 'first' }, { data: 1n }], statefulWire)).toThrow(TypeError);
			platform.publishWireBatch(topic, 'value', [{ data: 'second' }, { data: 'third' }], statefulWire);
			await waitFor(frame => frame.topic === topic && frame.data === 'third');
			expect(seqsOf(topic)).toEqual([1, 2, 3]);
			expect(frames.some(frame => frame.topic === topic && frame.event === 'refused')).toBe(false);
		});

		it('delivers and stamps no entry of a stateless wire batch whose later value is refused', async () => {
			const topic = `serialization:${surface}:wire-batch-stateless`;
			await subscribe(topic);
			platform.publishWire(topic, 'value', 'before', statelessWire);
			expect(() => platform.publishWireBatch(topic, 'refused', [{ data: 'first' }, { data: 1n }], statelessWire)).toThrow(TypeError);
			platform.publishWireBatch(topic, 'value', [{ data: 'second' }, { data: 'third' }], statelessWire);
			await waitFor(frame => frame.topic === topic && frame.data === 'third');
			expect(seqsOf(topic)).toEqual([1, 2, 3]);
			expect(frames.some(frame => frame.topic === topic && frame.event === 'refused')).toBe(false);
		});

		it('delivers no entry of a stateless wire batch whose codec fails on a later value', async () => {
			// A binary-capable subscriber makes the walk need the codec payload.
			const capability = `serialization.encode-${surface}:1`;
			const failing = {
				capability, schemaVersion: 1,
				encode: (_event, data) => {
					if (data === 'bad') throw new Error('cannot encode');
					return new Uint8Array([1]);
				}
			};
			const topic = `serialization:${surface}:wire-batch-encode`;
			const binary = new WebSocket(runtime.wsUrl);
			const received = [];
			binary.on('message', (data, isBinary) => received.push(isBinary ? 'binary' : JSON.parse(data.toString())));
			await new Promise((resolve, reject) => { binary.once('open', resolve); binary.once('error', reject); });
			try {
				binary.send(JSON.stringify({ type: 'hello', caps: [capability] }));
				binary.send(JSON.stringify({ type: 'subscribe', topic, ref: topic }));
				await expect.poll(() => received.some(f => f.type === 'subscribed'), { timeout: 3000 }).toBe(true);
				expect(() => platform.publishWireBatch(topic, 'refused', [{ data: 'good' }, { data: 'bad' }], failing)).toThrow('cannot encode');
				platform.publishWireBatch(topic, 'value', [{ data: 'after' }], failing);
				await expect.poll(() => received.filter(f => f === 'binary').length, { timeout: 3000 }).toBe(1);
				await new Promise((r) => setTimeout(r, 50));
				expect(received.filter(f => f === 'binary')).toHaveLength(1);
			} finally {
				binary.terminate();
			}
		});

		if (surface === 'production') {
			it('leaves every authoritative batch watermark unchanged when a later entry fails', async () => {
				const topic = 'serialization:authoritative-batch';
				await subscribe(topic);
				platform.publish(topic, 'value', 'before', { seq: 4, relay: false });
				expect(() => platform.publishBatched([
					{ topic, event: 'refused', data: 'first', options: { seq: 5, relay: false } },
					{ topic, event: 'refused', data: 1n, options: { seq: 6, relay: false } }
				])).toThrow(TypeError);
				expect(seen.get(topic)).toBe(4);
			});

			it('leaves the recovery watermark unchanged when an authoritative publishWire fails', async () => {
				const topic = 'serialization:authoritative-wire';
				await subscribe(topic);
				platform.publishWire(topic, 'value', 'before', statelessWire, { seq: 4, relay: false });
				expect(() => platform.publishWire(topic, 'refused', 1n, statelessWire, { seq: 5, relay: false })).toThrow(TypeError);
				expect(seen.get(topic)).toBe(4);
				platform.publishWire(topic, 'value', 'after', statelessWire, { seq: 5, relay: false });
				await waitFor(frame => frame.topic === topic && frame.data === 'after');
				expect(seen.get(topic)).toBe(5);
			});

			it('leaves the recovery watermark unchanged when an authoritative publish fails', async () => {
				const topic = 'serialization:authoritative';
				await subscribe(topic);
				platform.publish(topic, 'value', 'before', { seq: 4, relay: false });
				expect(() => platform.publish(topic, 'refused', 1n, { seq: 5, relay: false })).toThrow(TypeError);
				expect(seen.get(topic)).toBe(4);
				platform.publish(topic, 'value', 'after', { seq: 5, relay: false });
				await waitFor(frame => frame.topic === topic && frame.data === 'after');
				expect(seen.get(topic)).toBe(5);
			});
		}
	});
}

// vite dev stamps no seq on its publish lanes, but its game lane keeps a
// per-room counter, so a refused game value must not take a number there.
describe('dev game lane serialization', () => {
	let httpServer;
	let ws;

	afterAll(async () => {
		ws?.terminate();
		if (httpServer) await new Promise(resolve => httpServer.close(() => resolve(undefined)));
	});

	it('does not stamp a refused game publication', async () => {
		const { createServer } = await import('node:http');
		const { default: uws } = await import('../src/vite.js');
		let platform = null;
		const handler = { open(_ws, ctx) { platform = ctx.platform; } };
		httpServer = createServer();
		await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
		await uws({ allowedOrigins: '*', handler: '/virtual-ws-handler' }).configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return { default: handler, ...handler }; }
		});
		const frames = [];
		ws = new WebSocket('ws://127.0.0.1:' + httpServer.address().port + '/ws');
		ws.on('message', data => frames.push(JSON.parse(data.toString())));
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		const topic = 'serialization:dev:game';
		ws.send(JSON.stringify({ type: 'subscribe', topic, ref: topic }));
		await expect.poll(() => frames.some(frame => frame.type === 'subscribed' && frame.ref === topic), { timeout: 3000 }).toBe(true);
		expect(platform).not.toBeNull();
		platform.publishGame(null, topic, 'value', 'before');
		expect(() => platform.publishGame(null, topic, 'refused', 1n)).toThrow(TypeError);
		platform.publishGame(null, topic, 'value', 'after');
		await expect.poll(() => frames.some(frame => frame.topic === topic && frame.data === 'after'), { timeout: 3000 }).toBe(true);
		expect(frames.filter(frame => frame.topic === topic && frame.event === 'value').map(frame => frame.seq)).toEqual([1, 2]);
	});
});

// vite dev stamps no seq, but its wire batch must refuse the same call with
// nothing delivered, as production does.
describe('dev wire batch serialization', () => {
	let httpServer;
	let ws;

	afterAll(async () => {
		ws?.terminate();
		if (httpServer) await new Promise(resolve => httpServer.close(() => resolve(undefined)));
	});

	it('delivers no entry of a batch whose later value is refused', async () => {
		const { createServer } = await import('node:http');
		const { default: uws } = await import('../src/vite.js');
		let platform = null;
		const handler = { open(_ws, ctx) { platform = ctx.platform; } };
		httpServer = createServer();
		await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
		await uws({ allowedOrigins: '*', handler: '/virtual-ws-handler' }).configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return { default: handler, ...handler }; }
		});
		const frames = [];
		ws = new WebSocket('ws://127.0.0.1:' + httpServer.address().port + '/ws');
		ws.on('message', data => frames.push(JSON.parse(data.toString())));
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		const topic = 'serialization:dev:wire-batch';
		ws.send(JSON.stringify({ type: 'subscribe', topic, ref: topic }));
		await expect.poll(() => frames.some(frame => frame.type === 'subscribed' && frame.ref === topic), { timeout: 3000 }).toBe(true);
		const wire = { capability: 'serialization.dev:1', schemaVersion: 1, encode: () => null };
		// Dev hands every client the JSON envelope, so every wire call needs
		// the JSON form, whatever the codec would encode.
		const encoding = { capability: 'serialization.dev-encodes:1', schemaVersion: 1, encode: () => new Uint8Array([1]) };
		for (const codec of [wire, { ...wire, state: {} }, encoding, { ...encoding, shared: true }]) {
			expect(() => platform.publishWire(topic, 'refused', 1n, codec)).toThrow(TypeError);
			expect(() => platform.publishWireBatch(topic, 'refused', [{ data: 'first' }, { data: 1n }], codec)).toThrow(TypeError);
		}
		platform.publishWireBatch(topic, 'value', [{ data: 'after' }], wire);
		await expect.poll(() => frames.some(frame => frame.topic === topic && frame.data === 'after'), { timeout: 3000 }).toBe(true);
		expect(frames.some(frame => frame.topic === topic && frame.event === 'refused')).toBe(false);
	});
});
