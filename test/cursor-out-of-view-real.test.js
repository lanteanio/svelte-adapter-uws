// What a viewer with a visible part, or with a full buffer, has on screen after
// others moved out of its sight, over live sockets.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { get } from 'svelte/store';
import WebSocket from 'ws';
import { hasUWS } from './helpers/real-runtime.js';
import * as client from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { createCursor } from '../src/plugins/cursor/server.js';

(hasUWS ? describe : describe.skip)('cursors outside the visible part of a viewer', () => {
	const hadWindow = 'window' in globalThis;
	const prevWindow = globalThis.window;
	let rooms = 0;
	let room;
	let server;
	let cursors;
	let peers;
	let cleanup;

	beforeAll(() => { globalThis.window ??= /** @type {any} */ ({ location: { protocol: 'http:', host: '127.0.0.1' } }); });
	afterAll(() => { if (!hadWindow) delete globalThis.window; else globalThis.window = prevWindow; });

	async function start(options) {
		cursors = createCursor({ throttle: 0, ...options });
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ handler: {
			...cursors.hooks,
			open(ws) { peers.push(ws); }
		} });
	}

	beforeEach(() => { room = 'board-' + rooms++; peers = []; cleanup = []; });
	afterEach(async () => {
		for (const stop of cleanup) stop();
		await server.close();
	});

	/** A plain JSON socket in the room. `frames` are the position frames it got, `at` its picture. */
	async function join() {
		const socket = new WebSocket(server.wsUrl);
		cleanup.push(() => socket.terminate());
		const person = {
			socket, frames: [], at: new Map(), snapshot: null, key: null,
			move: (x, y = 400) => socket.send(JSON.stringify({ type: 'cursor', topic: room, data: { x, y } })),
			look: (x) => socket.send(JSON.stringify({ type: 'cursor-viewport', topic: room, rect: { x, y: 0, w: 1000, h: 800, zoom: 1 } }))
		};
		let ready = false;
		socket.on('message', (raw, binary) => {
			if (binary) return;
			const { event, data } = JSON.parse(raw);
			if (event === 'you') person.key = data.key;
			else if (event === 'remove') person.at.delete(data.key);
			else if (event === 'update' || event === 'bulk') {
				const list = event === 'update' ? [data] : data;
				if (ready) person.frames.push(list.map((e) => e.data.x));
				else if (event === 'bulk') person.snapshot = list;
				for (const e of list) person.at.set(e.key, e.data.x);
				ready = true;
			}
		});
		await new Promise((resolve) => socket.once('open', resolve));
		socket.send(JSON.stringify({ type: 'cursor-snapshot', topic: room }));
		await expect.poll(() => ready).toBe(true);
		return person;
	}

	/** The page of a viewer who scrolls. */
	async function openPage() {
		const rect = { x: 0, y: 0, w: 1000, h: 800, zoom: 1 };
		const connection = client.connect({ url: server.wsUrl });
		const store = cursor(room, { viewport: () => rect });
		const stop = store.subscribe(() => {});
		cleanup.push(() => { stop(); connection.close(); });
		await expect.poll(() => cursors.viewportFor(peers.at(-1), room)?.x).toBe(0);
		return { rect, at: (key) => get(store).get(key)?.data.x };
	}
	const viewportOf = (x) => expect.poll(() => peers.some((ws) => cursors.viewportFor(ws, room)?.x === x)).toBe(true);
	/** Another person's round trip: what was sent before it has gone out. */
	async function settle(witness, mover, x) {
		mover.move(x);
		await expect.poll(() => witness.at.get(mover.key)).toBe(x);
	}

	it('sends the first position out of sight once, and nothing of the way beyond it', async () => {
		await start({ viewport: true });
		const [mover, viewer, all] = [await join(), await join(), await join()];
		viewer.look(0);
		await viewportOf(0);
		await settle(all, mover, 500);
		expect(viewer.frames).toEqual([[500]]);
		for (const x of [5000, 5100, 6000, 7000]) await settle(all, mover, x);
		expect(viewer.frames).toEqual([[500], [5000]]);
		// Back in: at once, and out again: once.
		for (const x of [600, 4000, 4100]) await settle(all, mover, x);
		expect(viewer.frames).toEqual([[500], [5000], [600], [4000]]);
	});

	it('sends nothing of the way beyond while others open the page either', async () => {
		await start({ viewport: true, topicThrottle: 200 });
		const [mover, viewer, all] = [await join(), await join(), await join()];
		viewer.look(0);
		await viewportOf(0);
		await settle(all, mover, 500);
		await settle(all, mover, 5000);
		// Queue the move when the snapshot starts. The timer cannot run
		// between its time frame and the positions collected in the same turn.
		let nextMove = null;
		const dirtyAtSnapshot = [];
		server.platform.authorizeDelivery((_ws, { event }) => {
			if (event === 'time' && nextMove !== null) {
				cursors.update(peers[0], room, { x: nextMove, y: 400 }, server.platform);
				nextMove = null;
			}
			if (event === 'bulk') dirtyAtSnapshot.push(cursors.stats().dirtyTopicsCurrent);
			return true;
		});
		for (const x of [6000, 7000]) {
			nextMove = x;
			const before = await join();
			// A later update can already have changed the live map by now.
			expect(before.snapshot).toEqual([{ key: mover.key, data: { x: x - 1000, y: 400 } }]);
			await expect.poll(() => before.at.get(mover.key)).toBe(x);
			expect(before.frames).toEqual([[x]]);
			await expect.poll(() => all.at.get(mover.key)).toBe(x);
			const after = await join();
			expect(after.snapshot).toEqual([{ key: mover.key, data: { x, y: 400 } }]);
			expect(after.at.get(mover.key)).toBe(x);
		}
		expect(dirtyAtSnapshot).toEqual([1, 0, 1, 0]);
		// The witness cannot tell us whether this socket has read all its frames.
		const pong = once(viewer.socket, 'pong', { signal: AbortSignal.timeout(2000) });
		viewer.socket.ping('after-flush');
		const [echo] = await pong;
		expect(echo.toString()).toBe('after-flush');
		expect(viewer.frames).toEqual([[500], [5000]]);
	});

	it('shows a page that scrolls everybody who rests there, and nobody who has gone on', async () => {
		await start({ viewport: true });
		const [resting, passing, leaving, all] = [await join(), await join(), await join(), await join()];
		await settle(all, passing, 3000);
		await settle(all, leaving, 5100);
		await settle(all, resting, 500);
		const page = await openPage();
		await expect.poll(() => page.at(passing.key)).toBe(3000);
		await settle(all, resting, 5000);
		await settle(all, resting, 5200);
		await settle(all, passing, 7000);
		await settle(all, leaving, 5300);
		leaving.socket.close();
		await expect.poll(() => all.at.has(leaving.key)).toBe(false);
		// Nobody moves from here on.
		page.rect.x = 4600;
		await viewportOf(4600);
		const since = performance.now();
		await expect.poll(() => page.at(resting.key), { interval: 5 }).toBe(5200);
		expect(performance.now() - since).toBeLessThan(200);
		page.rect.x = 2600;
		await viewportOf(2600);
		await expect.poll(() => page.at(passing.key)).toBe(7000);
		expect(page.at(leaving.key)).toBeUndefined();
	}, 15_000);

	it('answers a visible part that changes all the time at most ten times a second', async () => {
		await start({ viewport: true });
		const [viewer, all, ...movers] = [await join(), await join(), await join(), await join()];
		viewer.look(0);
		await viewportOf(0);
		// Out of its sight all the time, so all it gets are answers.
		let x = 50_000;
		const begin = performance.now();
		while (performance.now() - begin < 1000) {
			viewer.look(x % 7);
			for (const mover of movers) mover.move(++x);
			await new Promise((resolve) => setTimeout(resolve, 4));
		}
		const spent = performance.now() - begin;
		// The first frames: the cursors were nowhere before, so they are held back too.
		expect(viewer.frames.length).toBeGreaterThan(5);
		expect(viewer.frames.length).toBeLessThanOrEqual(Math.ceil(spent / 100) + 1);
		await settle(all, movers[0], 60_000);
		await settle(all, movers[1], 60_001);
		viewer.look(8);
		await expect.poll(() => movers.map((mover) => viewer.at.get(mover.key))).toEqual([60_000, 60_001]);
	}, 15_000);

	it('starts anew when the last viewer with a visible part has left', async () => {
		await start({ viewport: true });
		const [mover, first, second, all] = [await join(), await join(), await join(), await join()];
		first.look(0);
		await viewportOf(0);
		await settle(all, mover, 9000);
		first.socket.close();
		await expect.poll(() => cursors.stats().viewportsReported).toBe(0);
		await settle(all, mover, 300);
		second.look(0);
		await viewportOf(0);
		// second has it at 300, which nobody noted. It must not stay there.
		await settle(all, mover, 9500);
		expect(second.at.get(mover.key)).toBe(9500);
	});

	it('sends a viewer a move that came with a full buffer while its answer went out', async () => {
		await start({ topicThrottle: 0, viewport: { enabled: true, padding: 0 }, backpressure: { enabled: true, maxBufferedBytes: 4096 } });
		const [first, second, viewer] = [await join(), await join(), await join()];
		const { platform } = server;
		const move = (i, x) => cursors.update(peers[i], room, { x, y: 400 }, platform);
		viewer.look(0);
		await viewportOf(0);
		move(0, 5000);
		move(1, 5100);
		let answers = 0;
		const junk = 'x'.repeat(1 << 17);
		platform.authorizeDelivery((ws, { event }) => {
			if (ws !== peers[2] || (event !== 'bulk' && event !== 'update') || ++answers > 1) return true;
			for (let i = 0; i < 400 && platform.bufferedAmount(ws) <= 4096; i++) ws.send(JSON.stringify({ junk }), false, false);
			move(1, 5300);
			return true;
		});
		viewer.look(4600);
		await expect.poll(() => viewer.at.get(first.key)).toBe(5000);
		expect(cursors.stats().bpSkips).toBe(1);
		await expect.poll(() => viewer.at.get(second.key)).toBe(5300);
	}, 15_000);

	it('asks the visible part and the buffer limit for a move that a delivery callback makes', async () => {
		await start({ topicThrottle: 0, viewport: { enabled: true, padding: 0 }, backpressure: { enabled: true, maxBufferedBytes: 64 } });
		const [mover, away, slow, all] = [await join(), await join(), await join(), await join()];
		away.look(4000);
		await viewportOf(4000);
		const { platform } = server;
		const held = Promise.withResolvers();
		let moves = 1;
		platform.authorizeDelivery((ws, { event }) => {
			if (event === 'hold') return held.promise;
			if (ws === peers[0] && event === 'update' && moves < 4) cursors.update(peers[0], room, { x: ++moves, y: 1 }, platform);
			return true;
		});
		platform.send(peers[2], 'hold', 'hold', 'a'.repeat(200));
		cursors.update(peers[0], room, { x: 1, y: 1 }, platform);
		await expect.poll(() => all.frames).toEqual([[1], [2], [3], [4]]);
		expect(cursors.stats()).toMatchObject({ bpSkips: 4, culledEntriesDropped: 4 });
		held.resolve(true);
		await expect.poll(() => slow.frames).toEqual([[4]]);
		expect(away.frames).toEqual([]);
	});

	it('sends a viewer what it missed while its buffer was full, also when nobody moves any more', async () => {
		await start({ backpressure: { enabled: true, maxBufferedBytes: 1024 } });
		const [mover, slow, all] = [await join(), await join(), await join()];
		await settle(all, mover, 1);
		await expect.poll(() => slow.at.get(mover.key)).toBe(1);
		// The connection underneath: the oldest supported ws has no pause() of its own.
		slow.socket._socket.pause();
		const slowPeer = peers[1];
		const junk = 'x'.repeat(1 << 20);
		for (let i = 0; i < 64 && server.platform.bufferedAmount(slowPeer) <= 1024; i++) server.platform.send(slowPeer, 'junk', 'junk', junk);
		expect(server.platform.bufferedAmount(slowPeer)).toBeGreaterThan(1024);
		await settle(all, mover, 2);
		await settle(all, mover, 3);
		expect(cursors.stats().bpSkips).toBe(2);
		slow.socket._socket.resume();
		await expect.poll(() => server.platform.bufferedAmount(slowPeer), { interval: 1 }).toBeLessThanOrEqual(1024);
		const since = performance.now();
		await expect.poll(() => slow.at.get(mover.key), { interval: 5 }).toBe(3);
		expect(performance.now() - since).toBeLessThan(200);
		expect(slow.frames).toEqual([[1], [3]]);
	}, 15_000);
});
