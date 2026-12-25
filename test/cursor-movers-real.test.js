// The per-topic mover bound, driven through real ws clients on the built
// runtime, createTestServer and Vite dev: a tick delivers at most maxMovers
// cursors to each subscriber, and the movers past the limit are delivered on
// the following ticks with their latest position.
//
// The handler is test/fixture/src/hooks.ws.cursor-movers.js: topic `queue`
// runs maxMovers 1 on a slow tick, every other topic maxMovers 3.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as fixtureHandler from './fixture/src/hooks.ws.cursor-movers.js';

const surfaces = [
	{
		name: 'built runtime',
		enabled: hasUWS,
		async start() {
			const server = await startRealRuntime({ variant: 'cursormovers' });
			return { wsUrl: server.wsUrl, stop: () => server.stop() };
		}
	},
	{
		name: 'testing',
		enabled: hasUWS,
		async start() {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler: fixtureHandler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite',
		enabled: true,
		async start() {
			const dev = await bootViteDev({ handler: fixtureHandler });
			const origin = 'http://127.0.0.1:' + dev.port;
			return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
		}
	}
];

/**
 * Every position frame the client received on the room's tap, as the list of
 * entries each frame carried, in arrival order.
 * @param {{ frames: string[] }} client
 * @param {string} topic
 */
function positionFrames(client, topic) {
	const out = [];
	for (const raw of client.frames) {
		let frame;
		try { frame = JSON.parse(raw); } catch { continue; }
		if (frame?.topic !== '__cursor:' + topic) continue;
		if (frame.event === 'update') out.push([frame.data]);
		// An empty bulk is the snapshot attach sent before anyone moved.
		else if (frame.event === 'bulk' && frame.data.length > 0) out.push(frame.data);
	}
	return out;
}

for (const surface of surfaces) {
	(surface.enabled ? describe : describe.skip)('cursor maxMovers on ' + surface.name, () => {
		let server;
		const clients = [];
		beforeAll(async () => { server = await surface.start(); }, 120_000);
		afterAll(async () => { await server?.stop(); });
		afterEach(() => {
			for (const client of clients.splice(0)) client.close();
		});
		async function connect() {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			clients.push(client);
			return client;
		}
		let nonce = 0;
		async function rpc(client, request) {
			const id = ++nonce;
			client.send({ ...request, nonce: id });
			const answer = await client.waitFor(frame => frame?.topic === 'rpc' && frame.data?.nonce === id, 3000);
			return answer?.parsed;
		}
		async function join(client, topic) {
			expect((await rpc(client, { type: 'join', topic }))?.event).toBe('attached');
		}
		// Frames from one socket are handled in order, so a reply to a later
		// ping proves the move before it reached the plugin.
		async function moveAndFence(client, topic, x) {
			client.send({ type: 'cursor', topic, data: { x, y: 0 } });
			expect(await rpc(client, { type: 'ping' })).not.toBeUndefined();
		}

		it('delivers at most maxMovers cursors per tick and every mover on a later tick', async () => {
			const watcher = await connect();
			await join(watcher, 'room');
			const movers = [];
			for (let i = 0; i < 7; i++) {
				const mover = await connect();
				await join(mover, 'room');
				movers.push(mover);
			}
			const before = (await rpc(watcher, { type: 'stats', topic: 'room' })).data.stats.moversDeferred;
			// The first move on a fresh topic flushes on the next turn; once it is
			// out, the next six land inside one tick window.
			movers[0].send({ type: 'cursor', topic: 'room', data: { x: 1000, y: 0 } });
			expect(await watcher.waitFor(f => f?.topic === '__cursor:room' && JSON.stringify(f.data).includes('"x":1000'), 3000)).not.toBeNull();
			for (let i = 1; i < 7; i++) movers[i].send({ type: 'cursor', topic: 'room', data: { x: 1000 + i, y: 0 } });

			await expect.poll(() => positionFrames(watcher, 'room').flat().length, { timeout: 5000 }).toBe(7);
			const frames = positionFrames(watcher, 'room');
			const xs = frames.flat().map(entry => entry.data.x).sort((a, b) => a - b);
			expect(xs).toEqual([1000, 1001, 1002, 1003, 1004, 1005, 1006]);
			for (const frame of frames) expect(frame.length).toBeLessThanOrEqual(3);
			expect(frames.some(frame => frame.length === 3), 'the bound engaged').toBe(true);
			const after = (await rpc(watcher, { type: 'stats', topic: 'room' })).data.stats.moversDeferred;
			expect(after - before).toBeGreaterThanOrEqual(3);
		}, 30_000);

		it('keeps a pending mover in its place and sends only its latest position', async () => {
			const watcher = await connect();
			await join(watcher, 'queue');
			const [a, b, c] = [await connect(), await connect(), await connect()];
			for (const m of [a, b, c]) await join(m, 'queue');
			a.send({ type: 'cursor', topic: 'queue', data: { x: 1, y: 0 } });
			expect(await watcher.waitFor(f => f?.topic === '__cursor:queue' && JSON.stringify(f.data).includes('"x":1,'), 3000)).not.toBeNull();
			await moveAndFence(b, 'queue', 20);
			await moveAndFence(c, 'queue', 30);
			// b moves again while queued: it keeps its place ahead of c, and only
			// its newer position goes out.
			await moveAndFence(b, 'queue', 21);
			expect(positionFrames(watcher, 'queue').flat().length, 'all three moves landed inside one tick window').toBe(1);

			await expect.poll(() => positionFrames(watcher, 'queue').flat().length, { timeout: 5000 }).toBe(3);
			const xs = positionFrames(watcher, 'queue').map(frame => frame.map(entry => entry.data.x));
			expect(xs).toEqual([[1], [21], [30]]);
		}, 30_000);

		it('shows the last move of a visitor who came back while the request for the cursors waited', async () => {
			const watcher = await connect();
			await join(watcher, 'back');
			const visitor = await connect();
			const enter = async (ref) => {
				visitor.send({ type: 'subscribe', topic: 'back', ref });
				expect(await visitor.waitFor(f => f?.type === 'subscribed' && f.ref === ref, 3000)).not.toBeNull();
				visitor.send({ type: 'cursor-snapshot', topic: 'back' });
			};
			const move = (x) => visitor.send({ type: 'cursor', topic: 'back', data: { x, y: 0 } });
			await enter(1);
			expect(await visitor.waitFor(f => f?.topic === '__cursor:back' && f.event === 'bulk', 3000)).not.toBeNull();
			move(1);
			await expect.poll(() => positionFrames(watcher, 'back').flat().length, { timeout: 3000 }).toBe(1);

			visitor.send({ type: 'unsubscribe', topic: 'back' });
			await enter(2);
			move(2);
			await moveAndFence(visitor, 'back', 3);
			await expect.poll(() => positionFrames(watcher, 'back').flat().length, { timeout: 3000 }).toBe(2);
			expect(positionFrames(watcher, 'back').flat().map(entry => entry.data.x)).toEqual([1, 3]);
		}, 30_000);
	});
}

describe('cursor maxMovers option', () => {
	it('accepts Infinity and takes the default for null', () => {
		expect(() => createCursor({ maxMovers: Infinity })).not.toThrow();
		expect(() => createCursor({ maxMovers: null })).not.toThrow();
	});

	it('refuses a value that is not a positive integer', () => {
		for (const bad of [0, -1, 1.5, '64', NaN]) {
			expect(() => createCursor({ maxMovers: bad })).toThrow('cursor: maxMovers must be a positive integer or Infinity');
		}
	});
});
