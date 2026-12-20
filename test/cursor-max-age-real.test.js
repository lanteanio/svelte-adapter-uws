// A remote cursor the maxAge sweep expired comes back when its user moves
// again. The user is still connected, so the server sends no second `join`:
// the sweep must drop only the stale position and leave the roster alone.
//
// Both renderers run against a real server socket with a mover on another
// socket: the plain cursor() store on the bundled client, and the canvas
// render worker. The client runtime's wall clock is injected, so "held still
// past maxAge" is exact for the sweep and the position stamps; the same clock
// feeds the connections' liveness and throttle stamps, and the jumps here stay
// far below their thresholds. Sockets and timers are real.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS } from './helpers/real-runtime.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';
import * as client from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { attachCursorWorker } from '../src/plugins/cursor/cursor-worker.js';
import { createCursor } from '../src/plugins/cursor/server.js';

const MAX_AGE = 2000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

(hasUWS ? describe : describe.skip)('a cursor swept by maxAge', () => {
	let server;
	let clock = 1_000_000;
	const sockets = [];
	beforeAll(async () => {
		const cursors = createCursor({ throttle: 0, topicThrottle: 0, select: (userData) => ({ id: userData.id }) });
		let next = 0;
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			authorizeWireSubscribe: false,
			handler: { ...cursors.hooks, upgrade: () => ({ id: 'user-' + ++next }) }
		});
		setRuntimeEnv({ clock: { now: () => clock, monotonic: () => clock } });
	});
	afterEach(() => {
		for (const socket of sockets.splice(0)) socket.terminate();
	});
	afterAll(async () => {
		resetRuntimeEnv();
		await server?.close();
	});

	/** A second user on its own socket: joins the topic, then moves on demand. */
	async function mover(topic) {
		const ws = new WebSocket(server.wsUrl);
		sockets.push(ws);
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		ws.send(JSON.stringify({ type: 'cursor-snapshot', topic }));
		await waitFor(() => server.platform.subscribers('__cursor:' + topic) >= 2, 'mover subscribed');
		return (x) => ws.send(JSON.stringify({ type: 'cursor', topic, data: { x, y: 0 } }));
	}

	/** Hold still past maxAge, as far as the sweep can tell. */
	function holdStill() {
		clock += MAX_AGE * 2;
	}

	it('renders again on the plain store', async () => {
		const connection = client.connect({ url: server.wsUrl, reconnectInterval: 50 });
		/** @type {Map<string, any>} */
		let seen = new Map();
		const stop = cursor('store-room', { maxAge: MAX_AGE }).subscribe((value) => { seen = value; });
		try {
			await waitFor(() => server.platform.subscribers('__cursor:store-room') === 1, 'store subscribed');
			const move = await mover('store-room');
			const xs = () => [...seen.values()].map((entry) => entry.data.x);

			move(1);
			await waitFor(() => xs().includes(1), 'first move');
			expect([...seen.values()][0].user).toEqual({ id: expect.stringMatching(/^user-/) });

			holdStill();
			// The sweep runs every max(maxAge / 2, 1000) ms on real timers.
			await waitFor(() => seen.size === 0, 'swept', MAX_AGE * 2);

			move(2);
			await waitFor(() => xs().includes(2), 'moved again');
			for (const x of [3, 4, 5]) {
				move(x);
				await waitFor(() => xs().includes(x), 'still moving ' + x);
			}
			expect(seen.size).toBe(1);
		} finally {
			stop();
			connection.close();
		}
	}, 20_000);

	it('renders again through the canvas worker', async () => {
		// The renderer clears the canvas once per render and draws one arc per
		// visible cursor, so `frames` holds the cursor count of every render.
		const ctx = {
			/** @type {number[]} */
			frames: [],
			fillStyle: '',
			globalCompositeOperation: 'source-over',
			clearRect() { this.frames.push(0); },
			beginPath() {},
			arc() { this.frames[this.frames.length - 1]++; },
			fill() {},
			drawImage() {}
		};
		const canvas = { width: 0, height: 0, getContext: (kind) => (kind === '2d' ? ctx : null) };
		const scope = { postMessage() {}, onmessage: null };
		const worker = attachCursorWorker(scope);
		worker.handleMessage({ type: 'init', topic: 'worker-room', url: server.wsUrl, canvas, gpu: 'canvas2d', devicePixelRatio: 1, maxAge: MAX_AGE });
		worker.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 100, h: 100, zoom: 1 } });
		/** Wait for a render after the first `from` that draws a cursor. */
		const drawnAfter = (from, label) => waitFor(() => ctx.frames.slice(from).some((n) => n > 0), label);
		try {
			await waitFor(() => server.platform.subscribers('__cursor:worker-room') === 1, 'worker subscribed');
			const move = await mover('worker-room');

			let from = ctx.frames.length;
			move(10);
			await drawnAfter(from, 'first move drawn');
			// Nothing marks the board dirty while the mover holds still, so the
			// next render is the one the sweep asks for.
			await pause(50);
			from = ctx.frames.length;
			holdStill();
			await waitFor(() => ctx.frames.length > from, 'the sweep repaints', MAX_AGE * 2);
			expect(worker._state.positionMap.size).toBe(0);
			expect(ctx.frames.slice(from)).toEqual(ctx.frames.slice(from).map(() => 0));

			from = ctx.frames.length;
			move(20);
			await drawnAfter(from, 'drawn again');
			expect([...worker._state.positionMap.values()].map((p) => p.x)).toEqual([20]);
		} finally {
			worker.handleMessage({ type: 'destroy' });
		}
	}, 20_000);
});
