// A page that keeps subscribing to a group gets one member list per cooldown,
// and what ends its subscription ends the wait.

import { afterEach, beforeEach, expect, it } from 'vitest';
import { createGroup } from '../src/plugins/groups/server.js';
import { createScheduler, createSeededRng } from '../src/runtime/sim-core.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { mockPlatform, mockWs } from './_helpers.js';

const TOPIC = '__group:lobby';
let clock;
beforeEach(() => {
	clock = createScheduler({ startEpoch: 0 });
	setRuntimeEnv(clock.buildEnv(createSeededRng(7)));
});
afterEach(() => { resetRuntimeEnv(); });

function setup(options) {
	const group = createGroup('lobby', options);
	const platform = mockPlatform();
	const ctx = { platform };
	return {
		group, platform,
		enter: (ws) => group.hooks.subscribe(ws, TOPIC, ctx),
		exit: (ws) => group.hooks.unsubscribe(ws, TOPIC, ctx),
		lists: (ws) => platform.sent.filter((frame) => frame.ws === ws && frame.event === 'members').length,
		news: () => platform.published.filter((frame) => frame.event === 'join' || frame.event === 'leave').length
	};
}

it('answers a member that repeats its subscribe with the latest list once per cooldown', async () => {
	const { platform, enter, lists } = setup();
	const ws = mockWs(), answers = [];
	expect(enter(ws)).toBeUndefined();
	expect(lists(ws)).toBe(1);
	for (let ms = 1; ms <= 1000; ms++) {
		Promise.resolve(enter(ws)).then((answer) => answers.push(answer));
		if (ms === 5) enter(mockWs());
		await clock.advanceTo(ms);
	}
	expect(lists(ws)).toBe(5);
	expect(platform.sent.filter((frame) => frame.ws === ws).at(-1).data).toHaveLength(2);
	// It never stops being a member, so no answer is a refusal.
	expect(answers.length).toBeGreaterThan(990);
	expect(new Set(answers)).toEqual(new Set([undefined]));
	expect(clock.uncaught).toEqual([]);
});

it('lets a page that left join again when the cooldown is over', async () => {
	const { group, enter, exit, lists, news } = setup();
	const ws = mockWs();
	enter(ws);
	exit(ws);
	const again = enter(ws);
	await clock.advanceTo(249);
	expect([group.count(), lists(ws), news()]).toEqual([0, 1, 2]);
	await clock.advanceTo(250);
	expect(await again).toBeUndefined();
	expect([group.count(), lists(ws), news()]).toEqual([1, 2, 3]);
	await clock.advanceTo(600);
	exit(ws);
	expect(enter(ws)).toBeUndefined();
	expect(lists(ws)).toBe(3);
});

it('refuses a waiting join whose page, server code or group ends it', async () => {
	for (const end of ['unsubscribe', 'leave', 'close hook', 'group closed']) {
		const { group, platform, enter, exit, lists } = setup();
		const ws = mockWs();
		enter(ws);
		exit(ws);
		const again = enter(ws);
		if (end === 'unsubscribe') exit(ws);
		else if (end === 'leave') group.leave(ws, platform);
		else if (end === 'close hook') group.hooks.close(ws, { platform });
		else group.close(platform);
		expect(await again, end).toBe('FORBIDDEN');
		await clock.advanceTo(clock.now() + 1000);
		expect([group.count(), lists(ws)], end).toEqual([0, 1]);
	}
});

it('keeps a refusal and the retry after it immediate', () => {
	let admit = false;
	const { enter, lists } = setup({ onJoin: () => admit });
	const ws = mockWs();
	for (let i = 0; i < 3; i++) expect(enter(ws)).toBe(false);
	admit = undefined;
	expect(enter(ws)).toBeUndefined();
	expect(lists(ws)).toBe(1);
});

it('takes back the join of a connection that may hold no further topic', () => {
	const { group, platform, enter } = setup({ onJoin: () => 'viewer' });
	enter(mockWs());
	platform.reset();
	const full = mockWs();
	full.subscribe = () => false;
	expect(enter(full)).toBe(false);
	expect(platform.published.map(({ event, data }) => [event, data])).toEqual([
		['join', { role: 'viewer', count: 2 }], ['leave', { role: 'viewer', count: 1 }]
	]);
	expect([group.count(), platform.sent]).toEqual([1, []]);
});

it('does not hold back other topics, other groups or a direct join', () => {
	const { group, platform, enter, exit, lists } = setup();
	const other = createGroup('other');
	const ws = mockWs();
	enter(ws);
	expect(group.hooks.subscribe(ws, 'news', { platform })).toBeUndefined();
	expect(other.hooks.subscribe(ws, '__group:other', { platform })).toBeUndefined();
	expect(other.count()).toBe(1);
	exit(ws);
	expect(group.join(ws, platform)).toBe(true);
	expect(lists(ws)).toBe(3);
});
