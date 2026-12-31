// What viewers on other workers have on screen when a cursor tracker sends less
// to some of them: visible parts and full buffers are known on one worker only.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { get } from 'svelte/store';
import WebSocket from 'ws';
import * as client from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';

beforeAll(() => { if (hasUWS) expect(buildFixtureOnce('cursorcluster')).toBe(true); }, 400_000);

(hasUWS ? describe : describe.skip).each([2, 4])('culled cursors with %i workers', (workers) => {
	let child, url;
	let rooms = 0;
	const sockets = [];

	beforeAll(async () => {
		const port = await freePort();
		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		Object.assign(env, { HOST: '127.0.0.1', PORT: String(port), CLUSTER_MODE: 'acceptor', CLUSTER_WORKERS: String(workers) });
		const entry = fileURLToPath(new URL('./fixture/build-cursor-cluster/index.js', import.meta.url));
		child = spawn(process.execPath, [entry], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
		await vi.waitFor(() => {
			if (child.exitCode !== null) throw new Error('cluster exited: ' + output);
			expect(output).toContain('Acceptor listening');
			expect(new Set([...output.matchAll(/Worker thread (\d+) registered/g)].map((match) => match[1])).size).toBe(workers);
		}, { timeout: 30_000 });
		url = `ws://127.0.0.1:${port}/ws`;
	}, 40_000);
	afterEach(() => { for (const socket of sockets.splice(0)) socket.terminate(); });
	afterAll(async () => {
		if (child.exitCode !== null) return;
		child.kill('SIGKILL');
		await once(child, 'exit');
	});

	/**
	 * A plain JSON socket in the room. `frames` are the position frames it got, `at` its
	 * picture. In a room of the tracker `tap` only the application subscribes it.
	 */
	async function enter(room) {
		const socket = new WebSocket(url);
		sockets.push(socket);
		const answers = [];
		const person = {
			socket, frames: [], watched: [], at: new Map(), key: null, thread: 0, rect: null,
			send: (frame) => socket.send(JSON.stringify({ ...frame, topic: room })),
			/** Ask the server, after everything sent so far. */
			ask(type) { person.send({ type }); return new Promise((resolve) => answers.push(resolve)); },
			move: (x, y = 400) => person.send({ type: 'cursor', data: { x, y } }),
			look(x) { person.rect = x; person.send({ type: 'cursor-viewport', rect: { x, y: 0, w: 1000, h: 800, zoom: 1 } }); }
		};
		let catalog = false;
		socket.on('message', (raw) => {
			if (raw.length > 100_000) return;
			const { topic, event, data } = JSON.parse(raw);
			if (topic === 'rpc') answers.shift()(data);
			else if (topic === 'watched') { if (event === 'update') person.watched.push(data.data.x); }
			else if (event === 'you') person.key = data.key;
			else if (event === 'catalog') catalog = true;
			else if (event === 'remove') person.at.delete(data.key);
			else if (event === 'update' || event === 'bulk') {
				const list = [data].flat();
				if (list.length > 0) person.frames.push(list.map((e) => e.data.x));
				for (const e of list) person.at.set(e.key, e.data.x);
			}
		});
		await once(socket, 'open');
		person.thread = await person.ask('where');
		if (room.startsWith('tap')) {
			person.send({ type: 'tap' });
			await person.ask('stats');
		} else {
			person.send({ type: 'cursor-snapshot' });
			await expect.poll(() => catalog).toBe(true);
		}
		return person;
	}

	/** `count` people on each worker, as one list per worker. */
	async function crowd(room, count) {
		const by = new Map();
		for (let i = 0; i < 100 && (by.size < workers || [...by.values()].some((l) => l.length < count)); i++) {
			const person = await enter(room);
			by.set(person.thread, [...by.get(person.thread) ?? [], person]);
		}
		expect(by.size).toBe(workers);
		return [...by.values()].map((list) => {
			for (const { socket } of list.splice(count)) socket.terminate();
			return list;
		});
	}
	const roomFor = (tracker) => `${tracker}-${workers}-${rooms++}`;

	async function fillPausedViewer(far, witness) {
		far.socket._socket.pause();
		// The kernel can take a whole fill after the send returns. Give it
		// several turns to drain while the viewer is already paused.
		for (let i = 0; i < 20; i++) {
			far.send({ type: 'fill' });
			await witness.ask('stats');
		}
	}

	it('sends the viewers on every worker the same', async () => {
		const [[viewer, all, mover], ...others] = await crowd(roomFor('view'), 3);
		const viewers = [viewer, ...others.map(([person]) => person)];
		const witnesses = [all, ...others.map(([, person]) => person)];
		for (const person of viewers) {
			person.look(0);
			await person.ask('stats');
		}
		// 9000: from the start out of sight. 5000 and 4000: the first position there.
		for (const x of [9000, 9100, 500, 5000, 5100, 6000, 600, 4000, 4100]) {
			mover.move(x);
			for (const person of witnesses) await expect.poll(() => person.at.get(mover.key)).toBe(x);
		}
		for (const person of viewers) {
			await person.ask('stats');
			expect(person.frames).toEqual([[500], [5000], [600], [4000]]);
			person.look(3900);
			await expect.poll(() => person.at.get(mover.key), { timeout: 2000 }).toBe(4100);
		}
		mover.socket.terminate();
		for (const person of viewers) {
			await expect.poll(() => person.at.size).toBe(0);
			// What moved before is not sent again to somebody who scrolls back.
			person.look(0);
			await new Promise((resolve) => setTimeout(resolve, 150));
			await person.ask('stats');
			expect(person.at.size).toBe(0);
		}
	}, 30_000);

	it('shows server code that watches the room every move of another worker', async () => {
		const [[mover, mate], [watcher]] = await crowd(roomFor('view'), 2);
		watcher.look(0);
		watcher.send({ type: 'watch' });
		await watcher.ask('stats');
		mover.move(9000); // as an ordinary publish
		await expect.poll(() => watcher.watched).toEqual([9000]);
		mate.look(0);
		await mate.ask('stats');
		mover.move(9100);
		await expect.poll(() => watcher.watched).toEqual([9000, 9100]);
		expect(watcher.frames).toEqual([]);
	});

	it('shows a page that scrolls the people of every worker', async () => {
		const room = roomFor('view');
		const movers = (await crowd(room, 2)).map(([mover]) => mover);
		vi.stubGlobal('window', { location: { protocol: 'http:', host: '127.0.0.1' } });
		const rect = { x: 0, y: 0, w: 1000, h: 800, zoom: 1 };
		const connection = client.connect({ url });
		const store = cursor(room, { viewport: () => rect });
		const stop = store.subscribe(() => {});
		try {
			await expect.poll(() => store.self && get(store.self)).toBeTypeOf('string');
			const shown = () => movers.map(({ key }) => get(store).get(key)?.data.x);
			movers.forEach((mover, i) => mover.move(100 + i));
			await expect.poll(shown).toEqual(movers.map((_, i) => 100 + i));
			// Long enough for the page to have reported what it shows.
			await new Promise((resolve) => setTimeout(resolve, 200));
			movers.forEach((mover, i) => mover.move(5000 + i));
			await expect.poll(shown).toEqual(movers.map((_, i) => 5000 + i));
			movers.forEach((mover, i) => mover.move(7000 + i));
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(shown()).toEqual(movers.map((_, i) => 5000 + i));
			rect.x = 6500;
			await expect.poll(shown).toEqual(movers.map((_, i) => 7000 + i));
		} finally {
			stop();
			connection.close();
			vi.unstubAllGlobals();
		}
	}, 30_000);

	it.each(['slow', 'both'])('sends a viewer on another worker what it missed while its buffer was full (%s)', async (tracker) => {
		const [[mover, near], [far, witness]] = await crowd(roomFor(tracker), 2);
		const people = [near, far, witness];
		mover.move(1);
		for (const person of people) await expect.poll(() => person.at.get(mover.key)).toBe(1);
		await fillPausedViewer(far, witness);
		// The witness shares its worker with just the paused viewer.
		const { queued, limit, bpSkips } = await witness.ask('pressure');
		expect(queued).toHaveLength(1);
		expect(queued[0]).toBeGreaterThan(limit);
		for (const x of [2, 3]) {
			mover.move(x);
			await expect.poll(() => witness.at.get(mover.key)).toBe(x);
		}
		expect((await witness.ask('stats')).bpSkips).toBe(bpSkips + 2);
		far.socket._socket.resume();
		await expect.poll(() => far.at.get(mover.key), { timeout: 5000 }).toBe(3);
		expect(far.frames).toEqual([[1], [3]]);
		// Waiting for the witness between moves also separates the local flushes.
		await expect.poll(() => near.frames).toEqual([[1], [2], [3]]);
		expect(near.at.get(mover.key)).toBe(3);
	}, 30_000);

	it('sends a slow viewer everybody who moved, also when its worker knows of the subscription only', async () => {
		const [movers, [far, witness]] = await crowd(roomFor('tap'), 2);
		for (const mover of movers) {
			mover.move(1);
			await expect.poll(() => mover.key && far.at.get(mover.key)).toBe(1);
		}
		await fillPausedViewer(far, witness);
		for (const mover of movers) for (const x of [2, 3]) {
			mover.move(x);
			await expect.poll(() => witness.at.get(mover.key)).toBe(x);
		}
		far.socket._socket.resume();
		for (const { key } of movers) await expect.poll(() => far.at.get(key), { timeout: 5000 }).toBe(3);
		expect((await witness.ask('stats')).bpSkips).toBeGreaterThan(0);
	}, 30_000);

	it.each(['view', 'slow', 'both', 'plain'])('leaves everybody with the true picture (%s)', async (tracker) => {
		const groups = await crowd(roomFor(tracker), 4);
		const people = groups.flat();
		const movers = groups.map(([person]) => person);
		const lookers = groups.flatMap(([, ...list]) => list.slice(0, 2));
		const truth = new Map();
		const any = (n) => Math.floor(Math.random() * n);
		for (const person of lookers) if (tracker !== 'plain') person.look(any(5000));
		for (let round = 0; round < 6; round++) {
			const slow = lookers.filter(() => any(3) === 0);
			for (const person of slow) {
				person.send({ type: 'fill' });
				person.socket._socket.pause();
			}
			for (let step = 0; step < 30; step++) {
				const mover = movers[any(movers.length)];
				const x = truth.has(mover.key) && any(4) ? truth.get(mover.key) + any(400) - 200 : any(6000);
				truth.set(mover.key, x);
				mover.move(x);
				const looker = lookers[any(lookers.length)];
				if (looker.rect !== null && any(3) === 0 && !slow.includes(looker)) looker.look(looker.rect + any(1500) - 750);
				if (any(3) === 0) await new Promise((resolve) => setTimeout(resolve, any(30)));
			}
			for (const person of slow) person.socket._socket.resume();
			for (const person of people) {
				const inSight = (x) => person.rect === null || (x >= person.rect && x <= person.rect + 1000);
				const rows = (map) => [...map].filter(([, x]) => inSight(x)).map(([key, x]) => key + ' ' + x).sort();
				await expect.poll(() => rows(person.at), { timeout: 5000 }).toEqual(rows(truth));
			}
		}
	}, 60_000);
});
