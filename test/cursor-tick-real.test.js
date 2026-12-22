// What the per-topic tick delivers when serializing a position runs another
// update or fails, seen by a real ws client.

import { once } from 'node:events';
import { WebSocket } from 'ws';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { hasUWS } from './helpers/real-runtime.js';

/** A tracker, two movers in `room`, and the x values a third client receives. */
async function room(options) {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer({
		authorizeWireSubscribe: false,
		handler: { open(ws) { ws.subscribe('__cursor:room'); } }
	});
	onTestFinished(() => server.close());
	const cursor = createCursor({ throttle: 0, topicThrottle: 15, binary: false, ...options });
	onTestFinished(() => cursor.clear());
	const clients = [];
	for (let i = 0; i < 3; i++) {
		const client = new WebSocket(server.wsUrl);
		onTestFinished(() => client.terminate());
		await once(client, 'open');
		clients.push(client);
	}
	const seen = [];
	clients[2].on('message', (raw) => {
		const frame = JSON.parse(raw.toString());
		if (frame.event === 'update') seen.push(frame.data.data.x);
		if (frame.event === 'bulk') seen.push(...frame.data.map((entry) => entry.data.x));
	});
	const [a, b] = server.wsConnections;
	return { seen, a, b, move: (ws, data) => cursor.update(ws, 'room', data, server.platform) };
}

(hasUWS ? describe : describe.skip)('cursor tick over real sockets', () => {
	it.each([1, 64])('delivers an update made while a position is serialized (maxMovers: %i)', async (maxMovers) => {
		const { seen, a, b, move } = await room({ maxMovers });
		const first = { x: 1, y: 0 };
		move(a, first);
		move(b, { x: 2, y: 0 });
		let nested = false;
		first.toJSON = () => {
			if (!nested) { nested = true; move(a, { x: 3, y: 0 }); }
			return { x: 1, y: 0 };
		};
		await expect.poll(() => seen).toEqual([1, 2, 3]);
	});

	it.each([1, 64])('sends a position again after its tick failed (maxMovers: %i)', async (maxMovers) => {
		const { seen, a, b, move } = await room({ maxMovers, minMove: 5 });
		move(a, { x: 0, y: 0 });
		await expect.poll(() => seen).toEqual([0]);
		const failing = { x: 10, y: 0 };
		move(a, failing);
		let attempts = 0;
		failing.toJSON = () => { attempts++; throw new Error('publish failed'); };
		await expect.poll(() => attempts).toBe(1);
		move(a, { x: 10, y: 0 });
		await expect.poll(() => seen).toEqual([0, 10]);
		// Delivered now, so repeating it is jitter again.
		move(a, { x: 10, y: 0 });
		move(b, { x: 50, y: 0 });
		await expect.poll(() => seen).toEqual([0, 10, 50]);
	});

	it.each([0, 15])('sends an unchanged position again after a frame without one (topicThrottle: %i)', async (topicThrottle) => {
		const { seen, a, b, move } = await room({ topicThrottle, minMove: 5 });
		move(a, { x: 0, y: 0 });
		await expect.poll(() => seen).toEqual([0]);
		move(a, { selection: 'line 4' });
		await expect.poll(() => seen).toEqual([0, undefined]);
		move(a, { x: 0, y: 0 });
		await expect.poll(() => seen).toEqual([0, undefined, 0]);
		// Observers have it now, so the next repeat is jitter.
		move(a, { x: 0, y: 0 });
		move(b, { x: 50, y: 0 });
		await expect.poll(() => seen).toEqual([0, undefined, 0, 50]);
	});
});
