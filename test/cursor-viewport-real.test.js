// Real-socket regression tests for cursor viewport reporting across slow
// async subscribe admission and reconnects.
//
// When a server's `subscribe` hook awaits async work before installing the
// `__cursor:` tap, early `cursor-viewport` frames are dropped by the server.
// Once the server finishes admission and emits the snapshot `catalog`, the
// client must re-send its current viewport without waiting for the user to
// scroll or resize again - both on initial connect and after a reconnect.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';
import * as client from '../src/client.js';
import { cursor, reportViewport } from '../src/plugins/cursor/client.js';
import { attachCursorWorker } from '../src/plugins/cursor/cursor-worker.js';
import { createCursor } from '../src/plugins/cursor/server.js';

const SUBSCRIBE_DELAY_MS = 120;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

(hasUWS ? describe : describe.skip)('cursor viewport reporting across slow subscribe and reconnect', () => {
	let server;
	let handler;
	let cursors;
	let droppedBeforeTap = 0;
	/** @type {any[]} */
	const openedSockets = [];
	const hadWindow = 'window' in globalThis;
	const prevWindow = globalThis.window;

	beforeAll(async () => {
		globalThis.window = /** @type {any} */ ({
			location: { protocol: 'http:', host: '127.0.0.1', origin: 'http://127.0.0.1' }
		});
		cursors = createCursor({ throttle: 0, topicThrottle: 0 });
		const { createTestServer } = await import('../src/testing.js');
		handler = {
			...cursors.hooks,
			open(ws) {
				openedSockets.push(ws);
			},
			async subscribe(ws, topic, ctx) {
				const pluginDecision = cursors.hooks.subscribe(ws, topic, ctx);
				if (pluginDecision !== undefined) return pluginDecision;
				await pause(SUBSCRIBE_DELAY_MS);
				return true;
			},
			message(ws, ctx) {
				let parsed = (ctx.msg && typeof ctx.msg === 'object' && !Array.isArray(ctx.msg)) ? ctx.msg : null;
				if (parsed === null && !ctx.isBinary && ctx.data) {
					try { parsed = JSON.parse(Buffer.from(ctx.data).toString()); } catch { /* ignore */ }
				}
				if (parsed && parsed.type === 'cursor-viewport' && typeof parsed.topic === 'string') {
					let subscribed = false;
					try { subscribed = ws.isSubscribed('__cursor:' + parsed.topic); } catch { /* closed */ }
					if (!subscribed) droppedBeforeTap++;
				}
				return cursors.hooks.message(ws, ctx);
			}
		};
		server = await createTestServer({ handler });
	});

	afterEach(async () => {
		await waitFor(() => server.platform.connections === 0, 'connections closed', 5000);
	});

	afterAll(async () => {
		if (!hadWindow) delete globalThis.window;
		else globalThis.window = prevWindow;
		await server?.close();
	});

	it('re-sends cursor(topic, { viewport }) after slow subscribe admission and after reconnect without viewport movement', async () => {
		const topic = 'viewport-auto';
		const rect = { x: 100, y: 200, w: 640, h: 480, zoom: 1 };
		droppedBeforeTap = 0;
		const openedBefore = openedSockets.length;
		const connection = client.connect({ url: server.wsUrl, reconnectInterval: 50 });
		const stopBase = client.on(topic).subscribe(() => {});
		const stop = cursor(topic, { viewport: () => rect }).subscribe(() => {});
		try {
			await waitFor(() => openedSockets.length > openedBefore, 'initial socket opened');
			const ws1 = openedSockets[openedSockets.length - 1];
			await waitFor(() => cursors.viewportFor(ws1, topic) !== null, 'initial viewport recorded');
			expect(droppedBeforeTap).toBeGreaterThanOrEqual(1);
			expect(cursors.viewportFor(ws1, topic)).toEqual(rect);

			// Force a disconnect and verify the reconnected socket recovers the
			// same viewport with zero further client viewport movement.
			const beforeReconnect = openedSockets.length;
			ws1.end(1012, 'restart');
			await waitFor(() => openedSockets.length > beforeReconnect, 'reconnected socket opened');
			const ws2 = openedSockets[openedSockets.length - 1];
			expect(ws2).not.toBe(ws1);
			await waitFor(() => cursors.viewportFor(ws2, topic) !== null, 'reconnected viewport recorded');
			expect(cursors.viewportFor(ws2, topic)).toEqual(rect);
		} finally {
			stop();
			stopBase();
			connection.close();
		}
	}, 15_000);

	it('re-sends standalone reportViewport() after slow subscribe admission and after reconnect without another call', async () => {
		const topic = 'viewport-manual';
		const rect = { x: 10, y: 20, w: 320, h: 240, zoom: 2 };
		droppedBeforeTap = 0;
		const openedBefore = openedSockets.length;
		const connection = client.connect({ url: server.wsUrl, reconnectInterval: 50 });
		const stopBase = client.on(topic).subscribe(() => {});
		const stop = cursor(topic).subscribe(() => {});
		try {
			await waitFor(() => openedSockets.length > openedBefore, 'manual socket opened');
			const ws1 = openedSockets[openedSockets.length - 1];
			// Report once right after open while the 120 ms subscribe hook is still running.
			reportViewport(topic, rect);
			await waitFor(() => cursors.viewportFor(ws1, topic) !== null, 'manual initial viewport recorded');
			expect(droppedBeforeTap).toBeGreaterThanOrEqual(1);
			expect(cursors.viewportFor(ws1, topic)).toEqual(rect);

			const beforeReconnect = openedSockets.length;
			ws1.end(1012, 'restart');
			await waitFor(() => openedSockets.length > beforeReconnect, 'manual reconnected socket opened');
			const ws2 = openedSockets[openedSockets.length - 1];
			expect(ws2).not.toBe(ws1);
			await waitFor(() => cursors.viewportFor(ws2, topic) !== null, 'manual reconnected viewport recorded');
			expect(cursors.viewportFor(ws2, topic)).toEqual(rect);
		} finally {
			stop();
			stopBase();
			connection.close();
		}
	}, 15_000);

	it('re-sends the canvas worker viewport after its own slow base admission and reconnect', async () => {
		const topic = 'viewport-worker';
		const rect = { x: 40, y: 80, w: 500, h: 400, zoom: 1.5 };
		droppedBeforeTap = 0;
		const openedBefore = openedSockets.length;
		const ctx = {
			fillStyle: '',
			globalCompositeOperation: 'source-over',
			clearRect() {},
			beginPath() {},
			arc() {},
			fill() {},
			drawImage() {}
		};
		const canvas = { width: 0, height: 0, getContext: (kind) => (kind === '2d' ? ctx : null) };
		const scope = { postMessage() {}, onmessage: null };
		const worker = attachCursorWorker(scope);
		try {
			worker.handleMessage({ type: 'init', topic, url: server.wsUrl, canvas, gpu: 'canvas2d', devicePixelRatio: 1, subscribeBase: true });
			worker.handleMessage({ type: 'viewport', rect });
			await waitFor(() => openedSockets.length > openedBefore, 'worker socket opened');
			const ws1 = openedSockets[openedSockets.length - 1];
			await waitFor(() => cursors.viewportFor(ws1, topic) !== null, 'worker initial viewport recorded');
			expect(droppedBeforeTap).toBeGreaterThanOrEqual(1);
			expect(cursors.viewportFor(ws1, topic)).toEqual(rect);
			expect(ws1.isSubscribed(topic)).toBe(true);
			const beforeReconnect = openedSockets.length;
			ws1.end(1012, 'restart');
			await waitFor(() => openedSockets.length > beforeReconnect, 'worker reconnected');
			const ws2 = openedSockets.at(-1);
			await waitFor(() => cursors.viewportFor(ws2, topic) !== null, 'worker reconnected viewport recorded');
			expect(ws2.isSubscribed(topic)).toBe(true);
			expect(cursors.viewportFor(ws2, topic)).toEqual(rect);
		} finally {
			worker.handleMessage({ type: 'destroy' });
		}
	}, 15_000);
});
