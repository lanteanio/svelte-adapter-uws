// A second join of a topic within the cooldown of snapshotRateLimit waits, and
// everything that ends the subscription ends the wait.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPresence } from '../src/plugins/presence/server.js';
import { createScheduler, createSeededRng } from '../src/runtime/sim-core.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { declareConnectionSlots, releaseSubscription, trackedSubscribe, WS_SUBSCRIPTIONS } from '../src/runtime/utils/ws-symbols.js';
import { mockPlatform, mockWs } from './_helpers.js';

let clock;
beforeEach(() => {
	clock = createScheduler({ startEpoch: 0 });
	setRuntimeEnv(clock.buildEnv(createSeededRng(7)));
});
afterEach(() => {
	resetRuntimeEnv();
	setOperationalEventSink(null);
});

function setup(options) {
	const presence = createPresence({ heartbeat: 0, select: (user) => ({ id: user.id }), ...options });
	const platform = mockPlatform();
	const ctx = { platform };
	return {
		presence, platform, ctx,
		enter: (ws, topic = 'room') => presence.hooks.subscribe(ws, topic, ctx),
		exit: (ws, topic = 'room') => presence.hooks.unsubscribe(ws, topic, ctx),
		rosters: (ws) => platform.sent.filter((frame) => frame.ws === ws && frame.event === 'state').length,
		diffs: () => platform.published.filter((frame) => frame.event === 'diff').length
	};
}

it('joins at once the first time and after the cooldown, and in between when it is over', async () => {
	const { presence, enter, exit, rosters } = setup();
	const ws = mockWs({ id: 'a' });
	enter(ws);
	expect([presence.count('room'), rosters(ws)]).toEqual([1, 1]);
	exit(ws);
	expect(enter(ws)).toBeUndefined();
	expect([presence.count('room'), rosters(ws)]).toEqual([0, 1]);
	await clock.advanceTo(249);
	expect(presence.count('room')).toBe(0);
	await clock.advanceTo(250);
	expect([presence.count('room'), rosters(ws)]).toEqual([1, 2]);
	await clock.advanceTo(600);
	exit(ws);
	enter(ws);
	expect([presence.count('room'), rosters(ws)]).toEqual([1, 3]);
	expect(clock.uncaught).toEqual([]);
});

it('sends four rosters and publishes four changes a second to a client that leaves and joins in turn', async () => {
	const { enter, exit, rosters, diffs } = setup();
	const peer = mockWs({ id: 'peer' });
	enter(peer);
	const ws = mockWs({ id: 'a' });
	for (let ms = 1; ms <= 2000; ms++) {
		enter(ws);
		if (ms % 5 === 0) exit(ws);
		await clock.advanceTo(ms);
	}
	expect(rosters(ws)).toBeGreaterThan(2);
	expect(rosters(ws)).toBeLessThanOrEqual(9);
	expect(diffs()).toBeLessThanOrEqual(18);
});

it('tells nobody about a join whose client leaves before the cooldown is over', async () => {
	const { presence, enter, exit, rosters, diffs } = setup();
	const ws = mockWs({ id: 'a' });
	enter(ws);
	exit(ws);
	await clock.advanceTo(100);
	const before = diffs();
	enter(ws);
	exit(ws);
	await clock.advanceTo(1000);
	expect([presence.count('room'), rosters(ws), diffs()]).toEqual([0, 1, before]);
});

it('forgets a waiting join when the connection closes, leaves or the tracker is cleared', async () => {
	for (const end of ['close', 'leave', 'clear']) {
		const { presence, ctx, enter, exit } = setup();
		const ws = mockWs({ id: 'a' });
		enter(ws);
		exit(ws);
		enter(ws);
		if (end === 'close') presence.hooks.close(ws, { ...ctx, code: 1006 });
		else if (end === 'leave') presence.leave(ws, ctx.platform);
		else presence.clear();
		await clock.advanceTo(clock.now() + 1000);
		expect(presence.count('room'), end).toBe(0);
	}
});

it('forgets a waiting join when server code takes the topic away without the unsubscribe hook', async () => {
	const { presence, enter, exit, rosters } = setup();
	const userData = { id: 'a' };
	declareConnectionSlots(userData);
	userData[WS_SUBSCRIPTIONS] = new Set();
	const ws = mockWs(userData);
	enter(ws);
	exit(ws);
	enter(ws);
	trackedSubscribe(ws, 'room');
	expect(releaseSubscription(ws, 'room')).toBe(true);
	await clock.advanceTo(1000);
	expect([presence.count('room'), rosters(ws)]).toEqual([0, 1]);
});

it('joins every topic that a connection may hold at once, whatever the burst', () => {
	const { presence, enter } = setup({ maxTopicsPerConnection: 300, snapshotRateLimit: { burst: 1 } });
	const ws = mockWs({ id: 'a' });
	for (let i = 0; i < 300; i++) enter(ws, 'room-' + i);
	expect(presence.count('room-299')).toBe(1);
});

it('a repeated subscribe of a member does nothing and costs nothing', async () => {
	const { enter, exit, rosters } = setup();
	const ws = mockWs({ id: 'a' });
	for (let i = 0; i < 500; i++) enter(ws);
	expect(rosters(ws)).toBe(1);
	await clock.advanceTo(250);
	exit(ws);
	enter(ws);
	expect(rosters(ws)).toBe(2);
});

it('paces the roster of a member that keeps dropping its tap', async () => {
	const { enter, rosters } = setup();
	const ws = mockWs({ id: 'a' });
	for (let i = 0; i < 50; i++) {
		enter(ws);
		ws.unsubscribe('__presence:room');
	}
	expect(rosters(ws)).toBe(1);
	await clock.advanceTo(250);
	expect(rosters(ws)).toBe(2);
});

it('snapshotRateLimit: false and presence.join() keep every join immediate', () => {
	const open = setup({ snapshotRateLimit: false });
	const direct = setup();
	const ws = mockWs({ id: 'a' });
	for (let i = 0; i < 20; i++) {
		open.enter(ws);
		open.exit(ws);
		direct.presence.join(ws, 'room', direct.platform);
		direct.exit(ws);
	}
	expect([open.rosters(ws), direct.rosters(ws)]).toEqual([20, 20]);
});

it('reports a select that fails while a join waits, and other joins go on', async () => {
	const events = [];
	setOperationalEventSink((record) => { events.push(record); });
	const { presence, enter, exit } = setup({ select: (user) => { if (user.broken) throw new Error('no profile'); return { id: user.id }; } });
	const user = { id: 'a' };
	const ws = mockWs(user);
	enter(ws);
	exit(ws);
	enter(ws);
	user.broken = true;
	await clock.advanceTo(250);
	await vi.waitFor(() => expect(events.map((event) => event.attributes.error.message)).toEqual(['no profile']));
	expect(clock.uncaught).toEqual([]);
	user.broken = false;
	await clock.advanceTo(500);
	enter(ws);
	expect(presence.count('room')).toBe(1);
});
