// Exercise roster repair while the observer keeps the same real socket.
// The test controls only the membership timers and which server publication
// reaches the native transport. Position frames use the real delivery path.
import { afterEach, describe, expect, it } from 'vitest';
import * as client from '../src/client.js';
import * as serverRuntime from '../src/runtime/runtime.js';
import * as browserRuntime from '../src/client-runtime.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { attachCursorWorker } from '../src/plugins/cursor/cursor-worker.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { ROSTER_INTERVAL } from '../src/plugins/cursor/roster.js';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';

async function waitFor(test, label) {
	const until = Date.now() + 4000;
	while (!test()) {
		if (Date.now() >= until) throw new Error(label);
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

(hasUWS ? describe : describe.skip)('cursor membership on a live socket', () => {
	let server, tracker, connection, stop, renew, sweep, worker;
	let clock, lost, opens, latest, pendingRenew, rosterRegistrations, rosterClears;
	const peers = [];

	afterEach(async () => {
		stop?.();
		connection?.close();
		worker?.handleMessage({ type: 'destroy' });
		for (const peer of peers.splice(0)) peer.close();
		tracker?.clear();
		await server?.close();
		serverRuntime.resetRuntimeEnv();
		browserRuntime.resetRuntimeEnv();
		stop = connection = worker = pendingRenew = null;
	});

	async function start(options = {}, missed = null, useWorker = false) {
		clock = 1_000_000;
		lost = 0;
		opens = 0;
		latest = new Map();
		pendingRenew = null;
		rosterRegistrations = 0;
		rosterClears = 0;
		renew = () => {
			if (pendingRenew === null) throw new Error('no ROSTER_INTERVAL timer is currently scheduled');
			const scheduled = pendingRenew;
			pendingRenew = null;
			clearTimeout(scheduled.timer);
			scheduled.cb();
		};
		serverRuntime.setRuntimeEnv({ timers: {
			set(cb, ms, ...args) {
				const timer = setTimeout(cb, ms, ...args);
				if (ms === ROSTER_INTERVAL) {
					rosterRegistrations++;
					pendingRenew = { timer, cb: () => cb(...args) };
				}
				return timer;
			},
			clear(timer) {
				if (pendingRenew !== null && pendingRenew.timer === timer) {
					rosterClears++;
					pendingRenew = null;
				}
				return clearTimeout(timer);
			}
		} });
		browserRuntime.setRuntimeEnv({ clock: { now: () => clock, monotonic: () => clock }, timers: {
			setInterval(cb, ms, ...args) {
				if (ms === ROSTER_INTERVAL) sweep = cb;
				return setInterval(cb, ms, ...args);
			}
		} });
		tracker = createCursor({
			throttle: 0, topicThrottle: 0, select: user => ({ name: user.name }), ...options
		});
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			authorizeWireSubscribe: false, handler: {
			...tracker.hooks,
			upgrade() { return { name: 'member-' + ++opens }; }
		} });
		if (missed) {
			const wire = server.platform.publishWire.bind(server.platform);
			server.platform.publishWire = (topic, event, ...args) => {
				if ([].concat(missed).includes(event)) { lost++; return false; }
				return wire(topic, event, ...args);
			};
		}
		if (useWorker) {
			const ctx = { clearRect() {}, beginPath() {}, arc() {}, fill() {}, drawImage() {} };
			const canvas = { width: 0, height: 0, getContext: () => ctx };
			worker = attachCursorWorker({ postMessage(message) {
				if (message.type === 'roster') latest = new Map(message.users);
			} });
			worker.handleMessage({ type: 'init', topic: 'board', url: server.wsUrl, canvas, gpu: 'canvas2d', devicePixelRatio: 1 });
		} else {
			connection = client.connect({ url: server.wsUrl });
			stop = cursor('board').subscribe(value => { latest = value; });
		}
		await waitFor(() => server.platform.subscribers('__cursor:board') === 1, 'observer subscribed');
	}

	async function peer() {
		const ws = await connectRealClient(server.wsUrl);
		peers.push(ws);
		await join(ws, 'board');
		return ws;
	}

	async function join(ws, topic) {
		ws.send({ type: 'cursor-snapshot', topic });
		await waitFor(() => ws.frames.some(raw => raw.includes('"catalog"') && raw.includes('"__cursor:' + topic + '"')), 'catalog for ' + topic);
	}

	async function move(ws, topic, x) {
		ws.send({ type: 'cursor', topic, data: { x, y: 1 } });
		await waitFor(() => tracker.list(topic).some(entry => entry.data.x === x), 'server accepted move ' + x);
	}

	async function visible(x) {
		await waitFor(() => [...latest.values()].some(entry => entry.data.x === x), 'visible position ' + x);
		return [...latest.keys()][0];
	}

	it('recovers a lost join without reconnecting or requiring a second move', async () => {
		await start({}, 'join');
		const mover = await peer();
		const updates = [];
		const unlisten = client.on('__cursor:board', 'update').subscribe(value => { if (value) updates.push(value); });
		try {
			await move(mover, 'board', 1);
			await waitFor(() => updates.length > 0, 'observer received the position without the join');
			expect(latest.size).toBe(0);
			expect(lost).toBe(1);
			renew();
			await visible(1);
			expect([...latest.values()][0].user.name).toBe('member-2');
			expect(opens).toBe(2);
		} finally { unlisten(); }
	});

	it('reclaims worker and main-thread metadata when the last removal is lost', async () => {
		await start({}, 'remove', true);
		const mover = await peer();
		await move(mover, 'board', 2);
		await waitFor(() => latest.size === 1 && worker._state.positionMap.size === 1, 'worker has the user and position');
		clock += ROSTER_INTERVAL * 2;
		renew();
		await waitFor(() => worker._state.rosterSeen.values().next().value === clock, 'worker received renewal');
		expect([...worker._state.timestamps.values()]).toEqual([1_000_000]);
		mover.close();
		await waitFor(() => lost === 1, 'real disconnect dropped its remove');
		clock += ROSTER_INTERVAL * 4;
		sweep();
		expect(latest.size).toBe(0);
		expect(worker._state.userMap.size).toBe(0);
		expect(worker._state.positionMap.size).toBe(0);
		expect(worker._state.timestamps.size).toBe(0);
		expect(worker._state.rosterSeen.size).toBe(0);
		expect(opens).toBe(2);
	});

	it('restores a live member after a full renewal outage and renders its next move', async () => {
		const missed = ['roster'];
		await start({}, missed, true);
		const mover = await peer();
		await move(mover, 'board', 5);
		await waitFor(() => latest.size === 1 && worker._state.positionMap.size === 1, 'worker received position');
		for (let i = 0; i < 4; i++) {
			clock += ROSTER_INTERVAL;
			renew();
		}
		expect(lost).toBe(4);
		sweep();
		expect(latest.size).toBe(0);
		expect(worker._state.positionMap.size).toBe(0);
		missed.length = 0;
		renew();
		await waitFor(() => latest.size === 1, 'confirmation restored worker and main-thread membership');
		expect(worker._state.positionMap.size).toBe(0);
		await move(mover, 'board', 6);
		await waitFor(() => [...worker._state.positionMap.values()][0]?.x === 6, 'next move restored position');
		expect(opens).toBe(2);
	});

	it('reclaims a position when both membership frames are lost before the first renewal', async () => {
		await start({}, ['join', 'remove'], true);
		const mover = await peer();
		await move(mover, 'board', 5);
		await waitFor(() => worker._state.positionMap.size === 1, 'position arrived without its join');
		expect(worker._state.userMap.size).toBe(0);
		mover.close();
		await waitFor(() => lost === 2, 'the removal was also lost');
		clock += ROSTER_INTERVAL * 4;
		sweep();
		expect(worker._state.positionMap.size).toBe(0);
		expect(worker._state.timestamps.size).toBe(0);
		expect(latest.size).toBe(0);
	});

	it('removes an evicted connection and assigns it a new key if it moves again', async () => {
		await start({ maxConnections: 1 });
		const first = await peer();
		await move(first, 'board', 1);
		const oldKey = await visible(1);
		const second = await peer();
		await move(second, 'board', 2);
		await visible(2);
		expect(latest.size).toBe(1);
		expect(latest.has(oldKey)).toBe(false);
		await move(first, 'board', 3);
		expect(await visible(3)).not.toBe(oldKey);
		expect(latest.size).toBe(1);
	});

	it('clears an evicted room and rejoins an existing mover when it returns', async () => {
		await start({ maxTopics: 1 });
		const mover = await peer();
		await move(mover, 'board', 1);
		const key = await visible(1);
		await join(mover, 'other');
		await move(mover, 'other', 2);
		await waitFor(() => latest.size === 0, 'board eviction reached observer');
		await move(mover, 'board', 3);
		expect(await visible(3)).toBe(key);
		expect(latest.size).toBe(1);
	});

	it('clears a live observer and never gives the previous identity to a new mover', async () => {
		await start();
		const first = await peer();
		await move(first, 'board', 1);
		const oldKey = await visible(1);
		tracker.clear();
		await waitFor(() => latest.size === 0, 'clear reached observer');
		const second = await peer();
		await move(second, 'board', 2);
		expect(await visible(2)).not.toBe(oldKey);
		expect([...latest.values()][0].user.name).toBe('member-3');
		expect(latest.size).toBe(1);
	});

	it('re-arms ROSTER_INTERVAL across repeated renewals and stops scheduling once the last member leaves', async () => {
		await start({}, null, true);
		expect(rosterRegistrations).toBe(0);
		expect(() => renew()).toThrow(/ROSTER_INTERVAL/);

		const mover = await peer();
		await move(mover, 'board', 1);
		await waitFor(() => latest.size === 1 && worker._state.positionMap.size === 1, 'initial move visible');
		expect(rosterRegistrations).toBe(1);
		expect(pendingRenew).not.toBeNull();

		// 1st, 2nd, and 3rd renewals must each consume the armed timer and register a fresh one.
		for (let round = 1; round <= 3; round++) {
			clock += ROSTER_INTERVAL;
			renew();
			expect(rosterRegistrations).toBe(round + 1);
			expect(pendingRenew).not.toBeNull();
			await waitFor(() => worker._state.rosterSeen.values().next().value === clock, 'renewal ' + round + ' landed');
		}

		// Once the last member departs, the armed renewal timer is cleared and none is re-armed.
		mover.close();
		await waitFor(() => tracker.list('board').length === 0, 'last member left');
		expect(pendingRenew).toBeNull();
		expect(rosterClears).toBe(1);
		expect(rosterRegistrations).toBe(4);
		expect(() => renew()).toThrow(/ROSTER_INTERVAL/);
	});
});
