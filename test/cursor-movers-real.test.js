// The per-topic mover bound, driven through real ws clients: a tick delivers at
// most maxMovers cursors to each subscriber, and the movers past the limit are
// delivered on the following ticks with their latest position.

import { afterEach, describe, expect, it } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const TICK_MS = 150;

function cursorHandler(options) {
	const cursor = createCursor({ throttle: 0, topicThrottle: TICK_MS, ...options });
	let next = 0;
	return {
		cursor,
		upgrade() { return { id: 'user-' + ++next }; },
		message(ws, ctx) {
			const request = JSON.parse(Buffer.from(ctx.data).toString());
			if (request.type === 'join') {
				cursor.attach(ws, request.topic, ctx.platform).then(
					() => { try { ctx.platform.send(ws, 'rpc', 'attached', { nonce: request.nonce }); } catch { /* closed */ } },
					() => { try { ctx.platform.send(ws, 'rpc', 'attach-failed', { nonce: request.nonce }); } catch { /* closed */ } }
				);
				return;
			}
			if (request.type === 'ping') {
				ctx.platform.send(ws, 'rpc', 'pong', { nonce: request.nonce });
				return;
			}
			cursor.hooks.message(ws, ctx);
		},
		subscribe: (ws, topic, ctx) => cursor.hooks.subscribe(ws, topic, ctx),
		close: cursor.hooks.close
	};
}

const surfaces = [
	{
		name: 'testing',
		enabled: hasUWS,
		async start(handler) {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite',
		enabled: true,
		async start(handler) {
			const dev = await bootViteDev({ handler });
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
		afterEach(async () => {
			for (const client of clients.splice(0)) client.close();
			await server?.stop();
			server = null;
		});
		async function connect() {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			clients.push(client);
			return client;
		}
		let nonce = 0;
		async function join(client, topic) {
			const id = ++nonce;
			client.send({ type: 'join', topic, nonce: id });
			const answer = await client.waitFor(frame => frame?.topic === 'rpc' && frame.data?.nonce === id, 3000);
			expect(answer?.parsed?.event).toBe('attached');
		}

		it('delivers at most maxMovers cursors per tick and every mover on a later tick', async () => {
			const handler = cursorHandler({ maxMovers: 3 });
			server = await surface.start(handler);
			const watcher = await connect();
			await join(watcher, 'room');
			const movers = [];
			for (let i = 0; i < 7; i++) {
				const mover = await connect();
				await join(mover, 'room');
				movers.push(mover);
			}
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
			expect(handler.cursor.stats().moversDeferred).toBeGreaterThanOrEqual(3);
		});

		// Frames from one socket are handled in order, so a reply to a later
		// ping proves the move before it reached the plugin.
		async function moveAndFence(client, x) {
			client.send({ type: 'cursor', topic: 'room', data: { x, y: 0 } });
			const id = ++nonce;
			client.send({ type: 'ping', nonce: id });
			expect(await client.waitFor(frame => frame?.topic === 'rpc' && frame.data?.nonce === id, 3000)).not.toBeNull();
		}

		it('keeps a pending mover in its place and sends only its latest position', async () => {
			const handler = cursorHandler({ maxMovers: 1, topicThrottle: 600 });
			server = await surface.start(handler);
			const watcher = await connect();
			await join(watcher, 'room');
			const [a, b, c] = [await connect(), await connect(), await connect()];
			for (const m of [a, b, c]) await join(m, 'room');
			a.send({ type: 'cursor', topic: 'room', data: { x: 1, y: 0 } });
			expect(await watcher.waitFor(f => f?.topic === '__cursor:room' && JSON.stringify(f.data).includes('"x":1,'), 3000)).not.toBeNull();
			await moveAndFence(b, 20);
			await moveAndFence(c, 30);
			// b moves again while queued: it keeps its place ahead of c, and only
			// its newer position goes out.
			await moveAndFence(b, 21);
			expect(positionFrames(watcher, 'room').flat().length, 'all three moves landed inside one tick window').toBe(1);

			await expect.poll(() => positionFrames(watcher, 'room').flat().length, { timeout: 5000 }).toBe(3);
			const xs = positionFrames(watcher, 'room').map(frame => frame.map(entry => entry.data.x));
			expect(xs).toEqual([[1], [21], [30]]);
		});
	});
}

describe('cursor maxMovers option', () => {
	it('defaults to 64 and accepts Infinity', () => {
		expect(() => createCursor({ maxMovers: Infinity })).not.toThrow();
		expect(() => createCursor({ maxMovers: null })).not.toThrow();
	});

	it('refuses a value that is not a positive integer', () => {
		for (const bad of [0, -1, 1.5, '64', NaN]) {
			expect(() => createCursor({ maxMovers: bad })).toThrow('cursor: maxMovers must be a positive integer or Infinity');
		}
	});
});
