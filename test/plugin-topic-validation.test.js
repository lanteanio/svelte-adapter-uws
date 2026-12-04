import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardSocketSubscribe, guardSocketTopics, isValidSubscriptionTopic, LogicalSubscriptionSet, subscribeToCohort } from '../src/runtime/utils/subscription-topics.js';
import {
	accountClosedLogicalSubscriptions,
	registerDerivedTopicPrefix,
	registerPluginOwnedPrefix,
	trackedSubscribe,
	WS_COHORT_JOIN,
	WS_PLATFORM,
	WS_SUBSCRIPTIONS
} from '../src/runtime/utils/ws-symbols.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { mockWs, mockPlatform, installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

const unsafeTopics = ['say "hi"', 'path\\name', ...Array.from({ length: 32 }, (_, n) => `room${String.fromCharCode(n)}`)];
let trackers;
beforeEach(() => {
	vi.useFakeTimers();
	installFakeRuntimeClock();
	trackers = [];
});
afterEach(() => {
	for (const tracker of trackers) tracker.clear();
	releaseRuntimeClock();
	vi.useRealTimers();
});
const presence = () => {
	const p = createPresence({ heartbeat: 100, topicThrottle: 10, select: (ud) => ({ id: ud.id }) });
	trackers.push(p);
	return p;
};
const cursor = () => {
	const c = createCursor({ throttle: 0, topicThrottle: 10, select: (ud) => ({ id: ud.id }) });
	trackers.push(c);
	return c;
};

describe('plugin topic validation before side effects', () => {
	it.each(unsafeTopics)('refuses unsafe topic %j before retaining state', async (topic) => {
		const p = presence();
		const c = cursor();
		const ws = mockWs({ id: 'one' });
		const platform = mockPlatform();
		expect(() => p.join(ws, topic, platform)).toThrow(TypeError);
		expect(p.count(topic)).toBe(0);
		expect(() => c.update(ws, topic, { x: 1, y: 2 }, platform)).toThrow(TypeError);
		expect(c.list(topic)).toEqual([]);
		await expect(p.sync(ws, topic, platform)).resolves.toBeUndefined();
		await expect(c.snapshot(ws, topic, platform)).resolves.toBeUndefined();
		expect(ws._topics.size).toBe(0);
		expect(platform.checkSubscribeCalls).toEqual([]);
		expect(platform.sent).toEqual([]);
		expect(platform.published).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
	it('keeps printable names and Unicode topics available', async () => {
		const p = presence();
		const c = cursor();
		const platform = mockPlatform();
		for (const topic of ['a space', 'caf\u00e9', '\u{1f30d}']) {
			const ws = mockWs({ id: topic });
			p.join(ws, topic, platform);
			c.update(ws, topic, { x: 1, y: 2 }, platform);
			await p.sync(ws, topic, platform);
			await c.snapshot(ws, topic, platform);
			expect(p.count(topic)).toBe(1);
			expect(c.list(topic)).toHaveLength(1);
			expect(ws._topics.has('__presence:' + topic)).toBe(true);
			expect(ws._topics.has('__cursor:' + topic)).toBe(true);
		}
	});
});

describe('plugin periodic publication isolation', () => {
	it('continues presence diffs and heartbeats after one topic throws', () => {
		const p = presence();
		const platform = mockPlatform();
		const publish = platform.publish;
		platform.publish = (topic, event, data) => {
			if (topic === '__presence:broken') throw new Error('transport unavailable');
			return publish(topic, event, data);
		};
		p.join(mockWs({ id: 'broken' }), 'broken', platform);
		p.join(mockWs({ id: 'healthy' }), 'healthy', platform);
		expect(() => vi.advanceTimersByTime(10)).not.toThrow();
		expect(platform.published.filter((e) => e.event === 'diff').map((e) => e.topic)).toEqual(['__presence:healthy']);
		expect(() => vi.advanceTimersByTime(190)).not.toThrow();
		expect(platform.published.filter((e) => e.event === 'heartbeat').map((e) => e.topic)).toEqual(['__presence:healthy', '__presence:healthy']);
		p.join(mockWs({ id: 'later' }), 'later', platform);
		expect(() => vi.advanceTimersByTime(10)).not.toThrow();
		expect(platform.published.at(-1)).toMatchObject({ topic: '__presence:later', event: 'diff' });
	});
	it('continues the cursor tick and re-arms after one topic throws', () => {
		const c = cursor();
		const platform = mockPlatform();
		const publish = platform.publish;
		platform.publish = (topic, event, data) => {
			if (topic === '__cursor:broken' && event === 'update') throw new Error('transport unavailable');
			return publish(topic, event, data);
		};
		const broken = mockWs({ id: 'broken' });
		const healthy = mockWs({ id: 'healthy' });
		c.update(broken, 'broken', { x: 1, y: 2 }, platform);
		c.update(healthy, 'healthy', { x: 1, y: 2 }, platform);
		expect(() => vi.advanceTimersByTime(1)).not.toThrow();
		expect(platform.published.filter((e) => e.event === 'update').map((e) => e.topic)).toEqual(['__cursor:healthy']);
		c.update(broken, 'broken', { x: 2, y: 3 }, platform);
		c.update(healthy, 'healthy', { x: 2, y: 3 }, platform);
		expect(() => vi.advanceTimersByTime(10)).not.toThrow();
		expect(platform.published.filter((e) => e.event === 'update' && e.topic === '__cursor:healthy').map((e) => e.data.data)).toEqual([{ x: 1, y: 2 }, { x: 2, y: 3 }]);
	});
});

describe('server-named subscription topics', () => {
	it.each(['prototype', 'own'])('validates %s raw publishing before calling the transport', (kind) => {
		const transport = { subscribe: vi.fn(), publish: vi.fn(() => true) };
		const socket = kind === 'prototype' ? Object.create(transport) : { ...transport };
		guardSocketTopics(socket);
		const publish = socket.publish;
		guardSocketTopics(socket);
		expect(socket.publish).toBe(publish);
		for (const topic of ['', 'bad\nname', 'bad\u0000name', 'x'.repeat(257)]) {
			expect(() => socket.publish(topic, 'message')).toThrow('Invalid WebSocket publish topic');
		}
		expect(transport.publish).not.toHaveBeenCalled();
		const bytes = new Uint8Array([1, 2, 3]);
		expect(socket.publish('caf\u00e9', bytes, true, false)).toBe(true);
		expect(transport.publish).toHaveBeenCalledExactlyOnceWith('caf\u00e9', bytes, true, false);
		expect(transport.publish.mock.contexts[0]).toBe(socket);
	});

	it('refuses invalid names before native or logical membership changes', () => {
		const transport = { subscribe: vi.fn(() => true) };
		const socket = Object.create(transport);
		guardSocketSubscribe(socket);
		const memberships = new LogicalSubscriptionSet();
		for (const name of ['', ...unsafeTopics, 'x'.repeat(257), 'invalid\ud800']) {
			expect(() => socket.subscribe(name)).toThrow(TypeError);
			expect(() => memberships.add(name)).toThrow(TypeError);
			expect(trackedSubscribe(socket, name)).toBe(false);
		}
		expect(transport.subscribe).not.toHaveBeenCalled();
		expect(memberships.size).toBe(0);
		expect(socket.subscribe('r\u00f8om')).toBe(true);
		expect(transport.subscribe).toHaveBeenCalledExactlyOnceWith('r\u00f8om');
		expect(memberships.add('r\u00f8om').add('r\u00f8om')).toBe(memberships);
		expect([...memberships]).toEqual(['r\u00f8om']);
	});

	it('rejects an empty tracked topic on an unguarded socket before reading user data or subscribing', () => {
		const memberships = new LogicalSubscriptionSet();
		const joinCohort = vi.fn();
		const socket = {
			getUserData: vi.fn(() => ({ [WS_SUBSCRIPTIONS]: memberships, [WS_PLATFORM]: { [WS_COHORT_JOIN]: joinCohort } })),
			subscribe: vi.fn(() => true)
		};
		expect(trackedSubscribe(socket, '')).toBe(false);
		expect(socket.getUserData).not.toHaveBeenCalled();
		expect(socket.subscribe).not.toHaveBeenCalled();
		expect(joinCohort).not.toHaveBeenCalled();
		expect(memberships.size).toBe(0);
		expect(trackedSubscribe(socket, 'lobby')).toBe(true);
		expect(socket.subscribe).toHaveBeenCalledExactlyOnceWith('lobby');
		expect(joinCohort).toHaveBeenCalledExactlyOnceWith(socket, socket.getUserData.mock.results[0].value, 'lobby');
		expect([...memberships]).toEqual(['lobby']);
	});

	it('applies the 256-unit cap to the base topic after registered plugin prefixes', async () => {
		const maxBase = 'r'.repeat(256);
		const overBase = 'r'.repeat(257);
		const customPrefix = '__custom_long_test:';
		const badPrefix = '__bad\u0000prefix:';
		const ownedSet = globalThis[Symbol.for('adapter-uws.plugin-owned-topic-prefixes')];
		const derivedSet = globalThis[Symbol.for('adapter-uws.derived-topic-prefixes')];
		registerPluginOwnedPrefix(customPrefix);
		registerDerivedTopicPrefix(badPrefix);
		try {
			const p = presence();
			const c = cursor();
			const platform = mockPlatform();
			const memberships = new LogicalSubscriptionSet();
			const ws = mockWs({ id: 'max', [WS_SUBSCRIPTIONS]: memberships });
			guardSocketSubscribe(ws);

			// Presence join and sync accept a full 256-unit base topic.
			p.join(ws, maxBase, platform);
			expect(p.count(maxBase)).toBe(1);
			expect(ws._topics.has('__presence:' + maxBase)).toBe(true);
			expect(memberships.has('__presence:' + maxBase)).toBe(true);
			const observerMemberships = new LogicalSubscriptionSet();
			const observerWs = mockWs({ id: 'observer', [WS_SUBSCRIPTIONS]: observerMemberships });
			guardSocketSubscribe(observerWs);
			await expect(p.sync(observerWs, maxBase, platform)).resolves.toBeUndefined();
			expect(observerWs._topics.has('__presence:' + maxBase)).toBe(true);
			expect(observerMemberships.has('__presence:' + maxBase)).toBe(true);

			// Cursor attach accepts a full 256-unit base topic rather than answering RATE_LIMITED.
			await expect(c.attach(ws, maxBase, platform)).resolves.toBeUndefined();
			expect(ws._topics.has('__cursor:' + maxBase)).toBe(true);
			expect(memberships.has('__cursor:' + maxBase)).toBe(true);
			expect(platform.sent.some((m) => m.topic === '__cursor:' + maxBase)).toBe(true);

			// Direct ws.subscribe, trackedSubscribe, and LogicalSubscriptionSet share the rule.
			const customTopic = customPrefix + maxBase;
			expect(trackedSubscribe(ws, customTopic)).toBe(true);
			expect(ws._topics.has(customTopic)).toBe(true);
			expect(memberships.has(customTopic)).toBe(true);
			expect(ws.subscribe('__presence:' + maxBase)).toBe(true);
			expect(memberships.add('__cursor:' + maxBase)).toBe(memberships);

			// Refuses 257-unit base topics, unregistered long prefixes, nested prefixes,
			// invalid characters inside derived topics, and malformed registered prefixes.
			const refused = [
				'__presence:' + overBase,
				'__cursor:' + overBase,
				customPrefix + overBase,
				'__unregistered:' + maxBase,
				'__presence:__presence:' + maxBase,
				'__presence:__presence:' + 'r'.repeat(245),
				'__presence:__cursor:' + 'r'.repeat(247),
				'__presence:' + customPrefix + 'r'.repeat(237),
				customPrefix + '__presence:' + 'r'.repeat(245),
				'__presence:' + 'r'.repeat(250) + '\u0000',
				'__cursor:' + 'r'.repeat(250) + '"',
				customPrefix + 'r'.repeat(250) + '\\',
				'__presence:' + 'r'.repeat(250) + '\ud800',
				'__presence:room\u0000json',
				badPrefix + maxBase
			];
			for (const bad of refused) {
				expect(isValidSubscriptionTopic(bad)).toBe(false);
				expect(() => ws.subscribe(bad)).toThrow(TypeError);
				expect(() => memberships.add(bad)).toThrow(TypeError);
				expect(trackedSubscribe(ws, bad)).toBe(false);
			}
			// Honors allowNonAscii=false on derived base topics as well.
			expect(isValidSubscriptionTopic('__presence:' + 'caf\u00e9' + 'r'.repeat(252), false)).toBe(false);
			expect(isValidSubscriptionTopic('__presence:' + 'caf\u00e9' + 'r'.repeat(252), true)).toBe(true);
		} finally {
			ownedSet?.delete(customPrefix);
			derivedSet?.delete(badPrefix);
		}
	});

	it('guards own-method subscribe sockets idempotently while preserving raw cohort joins', () => {
		const topics = new Set();
		const rawSubscribe = vi.fn((topic) => {
			topics.add(topic);
			return true;
		});
		const socket = { subscribe: rawSubscribe };
		guardSocketSubscribe(socket);
		guardSocketSubscribe(socket);
		expect(() => socket.subscribe('room\u0000json')).toThrow(TypeError);
		expect(rawSubscribe).not.toHaveBeenCalled();
		expect(topics.size).toBe(0);
		expect(socket.subscribe('room')).toBe(true);
		expect(subscribeToCohort(socket, 'room\u0000json')).toBe(true);
		expect(rawSubscribe).toHaveBeenCalledTimes(2);
		expect([...topics]).toEqual(['room', 'room\u0000json']);
	});

	it('stays safe when guardSocketSubscribe runs again after instrumentation wraps subscribe', () => {
		for (const kind of ['prototype', 'own']) {
			const rawTopics = [];
			const rawSubscribe = vi.fn((topic) => {
				rawTopics.push(topic);
				return true;
			});
			const socket = kind === 'prototype'
				? Object.create({ subscribe: rawSubscribe })
				: { subscribe: rawSubscribe };
			guardSocketSubscribe(socket);

			const wrappedCalls = [];
			const previous = socket.subscribe;
			socket.subscribe = function (topic) {
				wrappedCalls.push(topic);
				return previous.call(this, topic);
			};

			// Re-guarding after instrumentation must not capture the wrapper or recurse.
			guardSocketSubscribe(socket);
			expect(socket.subscribe('room')).toBe(true);
			expect(() => socket.subscribe('room\u0000json')).toThrow(TypeError);
			expect(subscribeToCohort(socket, 'room\u0000bin')).toBe(true);
			expect(wrappedCalls).toEqual(['room', 'room\u0000json']);
			expect(rawTopics).toEqual(['room', 'room\u0000bin']);
		}
	});

	it('returns false from trackedSubscribe on a settled subscription registry without side effects', () => {
		const subs = new LogicalSubscriptionSet(['existing']);
		accountClosedLogicalSubscriptions(subs);
		const rawSubscribe = vi.fn(() => true);
		const cohortJoin = vi.fn();
		const ws = {
			getUserData: () => ({
				[WS_SUBSCRIPTIONS]: subs,
				[WS_PLATFORM]: { [WS_COHORT_JOIN]: cohortJoin }
			}),
			subscribe: rawSubscribe
		};
		expect(trackedSubscribe(ws, 'later')).toBe(false);
		expect(rawSubscribe).not.toHaveBeenCalled();
		expect(cohortJoin).not.toHaveBeenCalled();
		expect([...subs]).toEqual(['existing']);
	});
});
