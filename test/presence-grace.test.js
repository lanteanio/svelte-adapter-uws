import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPresence } from '../src/plugins/presence/server.js';
import { mockWs, mockPlatform } from './_helpers.js';

const GRACE = 500;

/** Every diff published so far. */
const diffs = (p) => p.published.filter((x) => x.event === 'diff').map((x) => x.data);
const leavesOf = (p, key) => diffs(p).filter((d) => key in d.leaves).length;
const joinsOf = (p, key) => diffs(p).filter((d) => key in d.joins).length;

function setup(options = {}) {
	const presence = createPresence({ heartbeat: 0, grace: GRACE, select: (u) => ({ id: u.id, name: u.name }), ...options });
	const platform = mockPlatform();
	const join = (id, name = 'n') => {
		const ws = mockWs({ id, name });
		presence.hooks.subscribe(ws, 'room', { platform });
		return ws;
	};
	const drop = (ws, code = 1006) => presence.hooks.close(ws, { platform, code, leave: code === 4410 });
	return { presence, platform, join, drop };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('presence grace option', () => {
	it('accepts non-negative numbers up to the timer ceiling and refuses the rest', () => {
		for (const ok of [0, 0.5, 1500, 0x7fffffff, null]) expect(() => createPresence({ grace: ok })).not.toThrow();
		for (const bad of [-1, NaN, Infinity, '500', true]) {
			expect(() => createPresence({ grace: bad })).toThrow('presence: grace must be a non-negative number');
		}
		expect(() => createPresence({ grace: 0x7fffffff + 1 })).toThrow(/presence: grace must be no greater than 2147483647/);
	});
});

describe('presence grace window', () => {
	it('holds a dropped member, and its leave goes out when the window ends', () => {
		const { presence, platform, join, drop } = setup();
		const a = join('u1');
		vi.advanceTimersByTime(20);
		drop(a);
		vi.advanceTimersByTime(GRACE - 10);
		expect(leavesOf(platform, 'u1')).toBe(0);
		expect(presence.count('room')).toBe(1);
		vi.advanceTimersByTime(100);
		expect(leavesOf(platform, 'u1')).toBe(1);
		expect(presence.count('room')).toBe(0);
	});

	it('releases only the named hold and immediately frees its capacity', () => {
		const { presence, platform, join, drop } = setup({ maxConnections: 3 });
		const oldest = join('oldest');
		const target = join('target');
		const live = join('live');
		vi.advanceTimersByTime(20);
		drop(oldest);
		drop(target);
		expect(presence.releaseHeld('room', 'live')).toBe(false);
		expect(presence.releaseHeld('other', 'target')).toBe(false);
		expect(presence.releaseHeld('room', 'target')).toBe(true);
		expect(leavesOf(platform, 'target')).toBe(1);
		expect(presence.releaseHeld('room', 'target')).toBe(false);
		join('new');
		expect(presence.list('room').map(member => member.id).sort()).toEqual(['live', 'new', 'oldest']);
		expect(presence.count('room')).toBe(3);
		expect(leavesOf(platform, 'oldest')).toBe(0);
		vi.advanceTimersByTime(GRACE * 2);
		expect(leavesOf(platform, 'target')).toBe(1);
		drop(live);
		join('live');
		expect(presence.releaseHeld('room', 'live')).toBe(false);
	});

	it('supersedes only the buffered diff for this key and preserves the same key in another room', () => {
		const { presence, platform, join, drop } = setup();
		const target = join('target');
		presence.join(target, 'other', platform);
		join('pending');
		drop(target);
		expect(presence.releaseHeld('room', 'target')).toBe(true);
		expect(diffs(platform)).toEqual([{ joins: {}, leaves: { target: { id: 'target', name: 'n' } } }]);
		expect(presence.count('other')).toBe(1);
		vi.advanceTimersByTime(20);
		expect(joinsOf(platform, 'pending')).toBe(1);
		expect(platform.published.filter(frame => frame.topic === '__presence:room' && frame.data.joins?.target)).toHaveLength(0);
	});

	it('reports the local release even if publication fails', () => {
		const { presence, platform, join, drop } = setup();
		drop(join('target'));
		const publish = vi.spyOn(platform, 'publish').mockImplementation(() => { throw new Error('transport unavailable'); });
		expect(presence.releaseHeld('room', 'target')).toBe(true);
		expect(publish).toHaveBeenCalledTimes(1);
		expect(presence.count('room')).toBe(0);
		expect(presence.releaseHeld('room', 'target')).toBe(false);
		vi.advanceTimersByTime(GRACE * 2);
		expect(publish).toHaveBeenCalledTimes(1);
	});

	it('gives a held member back silently to the same key', () => {
		const { platform, join, drop } = setup();
		const a = join('u1');
		vi.advanceTimersByTime(20);
		drop(a);
		vi.advanceTimersByTime(GRACE / 2);
		join('u1');
		vi.advanceTimersByTime(GRACE * 2);
		expect(joinsOf(platform, 'u1')).toBe(1);
		expect(leavesOf(platform, 'u1')).toBe(0);
	});

	it('sends exactly one join with the new data when the member returns changed', () => {
		const { presence, platform, join, drop } = setup();
		const a = join('u1', 'old');
		vi.advanceTimersByTime(20);
		platform.reset();
		drop(a);
		join('u1', 'new');
		vi.advanceTimersByTime(GRACE * 2);
		expect(diffs(platform)).toEqual([{ joins: { u1: { id: 'u1', name: 'new' } }, leaves: {} }]);
		expect(presence.list('room')).toEqual([{ id: 'u1', name: 'new' }]);
	});

	it('restarts the window on a second drop after a return', () => {
		const { platform, join, drop } = setup();
		const a = join('u1');
		vi.advanceTimersByTime(20);
		drop(a);
		vi.advanceTimersByTime(GRACE - 100);
		const b = join('u1');
		drop(b);
		vi.advanceTimersByTime(GRACE - 10);
		expect(leavesOf(platform, 'u1'), 'the first window does not fire for the second drop').toBe(0);
		vi.advanceTimersByTime(40); // the window, then the 16 ms diff flush
		expect(leavesOf(platform, 'u1')).toBe(1);
	});

	for (const [label, act] of [
		['the client said it left (4410)', (ctx) => ctx.drop(ctx.ws, 4410)],
		['a policy refusal (1008)', (ctx) => ctx.drop(ctx.ws, 1008)],
		['an auth kick (4401)', (ctx) => ctx.drop(ctx.ws, 4401)],
		['a revocation (4403)', (ctx) => ctx.drop(ctx.ws, 4403)],
		['an app-range code (4000)', (ctx) => ctx.drop(ctx.ws, 4000)],
		['a delivery refusal (1013)', (ctx) => ctx.drop(ctx.ws, 1013)],
		['a close context without a code', (ctx) => ctx.presence.hooks.close(ctx.ws, { platform: ctx.platform })],
		['an unsubscribe', (ctx) => ctx.presence.hooks.unsubscribe(ctx.ws, 'room', { platform: ctx.platform })],
		['an explicit leave()', (ctx) => ctx.presence.leave(ctx.ws, ctx.platform)]
	]) {
		it('leaves at once after ' + label, () => {
			const ctx = setup();
			ctx.ws = ctx.join('u1');
			vi.advanceTimersByTime(20);
			act(ctx);
			vi.advanceTimersByTime(20);
			expect(leavesOf(ctx.platform, 'u1')).toBe(1);
			expect(ctx.presence.count('room')).toBe(0);
		});
	}

	for (const code of [1000, 1001, 1005, 1006, 1011, 1012, 1014]) {
		it('holds after close code ' + code, () => {
			const { presence, platform, join, drop } = setup();
			const a = join('u1');
			vi.advanceTimersByTime(20);
			drop(a, code);
			vi.advanceTimersByTime(20);
			expect(leavesOf(platform, 'u1')).toBe(0);
			expect(presence.count('room')).toBe(1);
		});
	}

	it('never holds a member without its own key field', () => {
		const ctx = setup({ select: (u) => ({ name: u.id }) });
		const a = ctx.join('u1');
		vi.advanceTimersByTime(20);
		ctx.drop(a);
		vi.advanceTimersByTime(20);
		expect(diffs(ctx.platform).filter((d) => Object.keys(d.leaves).length > 0)).toHaveLength(1);
		expect(ctx.presence.count('room')).toBe(0);
	});

	it('cancels held timers on clear()', () => {
		const { presence, platform, join, drop } = setup();
		const a = join('u1');
		vi.advanceTimersByTime(20);
		drop(a);
		platform.reset();
		presence.clear();
		vi.advanceTimersByTime(GRACE * 3);
		expect(diffs(platform)).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('presence grace and the connection cap', () => {
	it('counts held members against maxConnections under connect-and-drop churn', () => {
		const { presence, platform, join, drop } = setup({ maxConnections: 10, grace: 60_000 });
		for (let i = 0; i < 1000; i++) drop(join('k' + i));
		vi.advanceTimersByTime(20);
		expect(presence.count('room')).toBeLessThanOrEqual(10);
		// The newest holds survive; the oldest sent their leaves early.
		expect(presence.list('room').map((u) => u.id)).toContain('k999');
		expect(leavesOf(platform, 'k0')).toBe(1);
	});

	it('evicts the oldest hold before any live connection', () => {
		const { presence, platform, join, drop } = setup({ maxConnections: 3, grace: 60_000 });
		const live = [join('live1'), join('live2')];
		drop(join('held'));
		join('newcomer');
		vi.advanceTimersByTime(20);
		expect(leavesOf(platform, 'held')).toBe(1);
		expect(leavesOf(platform, 'live1') + leavesOf(platform, 'live2')).toBe(0);
		expect(presence.count('room')).toBe(3);
		expect(live).toHaveLength(2);
	});

	it('gives a held slot to a new connection before touching a live one', () => {
		const { presence, platform, join, drop } = setup({ maxConnections: 2, grace: 60_000 });
		const a = join('a');
		join('b');
		// Two live connections fill the cap; a's drop frees one slot, which
		// the hold may use.
		drop(a);
		vi.advanceTimersByTime(20);
		expect(presence.count('room')).toBe(2);
		expect(leavesOf(platform, 'a')).toBe(0);
		// A third connection needs a's held slot: the hold goes, the live one stays.
		join('c');
		vi.advanceTimersByTime(20);
		expect(leavesOf(platform, 'a')).toBe(1);
		expect(leavesOf(platform, 'b')).toBe(0);
	});

	it('holds a multi-topic connection within the cap, sending the oldest hold early', () => {
		const { presence, platform } = setup({ maxConnections: 5, grace: 60_000 });
		const ws = mockWs({ id: 'u1', name: 'n' });
		const topics = ['t1', 't2', 't3', 't4', 't5', 't6'];
		for (const topic of topics) presence.hooks.subscribe(ws, topic, { platform });
		vi.advanceTimersByTime(20);
		presence.hooks.close(ws, { platform, code: 1006, leave: false });
		vi.advanceTimersByTime(20);
		const left = topics.filter((topic) => platform.published.some((e) => e.event === 'diff' && e.topic === '__presence:' + topic && 'u1' in e.data.leaves));
		expect(left, 'only the oldest hold gave way').toEqual(['t1']);
		expect(topics.map((topic) => presence.count(topic))).toEqual([0, 1, 1, 1, 1, 1]);
	});
});
