import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { createFixedDelayQueue, createDeadlineQueue } from '../src/runtime/utils/timing-wheel.js';
import { onWritable, stopWaiting } from '../src/runtime/utils/writable-wait.js';
import { guardCloseFrames } from '../src/runtime/utils/close-frame.js';
import { activeTraceContext, runWithTraceContext } from '../src/runtime/tracing.js';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createCursor } from '../src/plugins/cursor/server.js';

const store = new AsyncLocalStorage();
const traceparent = (id) => `00-${String(id).repeat(32)}-${String(id).repeat(16)}-01`;
/** As a request of user `id` with a trace of its own. */
const as = (id, fn) => store.run({ user: id }, () => runWithTraceContext({ traceparent: traceparent(id) }, fn));
/** Whose request this runs in. The trace has to be of the same one. */
function whose() {
	const user = store.getStore()?.user;
	expect(activeTraceContext()?.traceparent).toBe(user === undefined ? undefined : traceparent(user));
	return user;
}

const peerOf = (id) => ({ getUserData: () => ({ id }), subscribe() {}, unsubscribe() {}, isSubscribed: () => true, getBufferedAmount: () => 0 });
const publisher = (publish) => ({ publish, send() {}, publishBatched: (events) => { for (const { event, data } of events) publish('', event, data); } });

/** Each starts one delay that calls `done` at its end. Made once, used by every request. */
const DELAYS = {
	'fixed queue'() {
		const queue = createFixedDelayQueue(60, (_key, done) => done());
		return (id, done) => queue.schedule(id, done);
	},
	'variable queue'() {
		const queue = createDeadlineQueue((_key, done) => done());
		return (id, done) => queue.schedule(id, 60, done);
	},
	throttle() {
		const limiter = throttle(60);
		return (id, done) => {
			const platform = publisher((_topic, _event, data) => { if (data === 'late') done(); });
			limiter.publish(platform, 'topic' + id, 'e', 'first');
			limiter.publish(platform, 'topic' + id, 'e', 'late');
		};
	},
	debounce() {
		const limiter = debounce(60);
		return (id, done) => limiter.publish(publisher(done), 'topic' + id, 'e', null);
	},
	'cursor throttle'() {
		const cursors = createCursor({ select: (user) => user, throttle: 60, topicThrottle: 0 });
		return (id, done) => {
			const peer = peerOf('u' + id);
			cursors.update(peer, 'room' + id, { x: 1 }, publisher(() => {}));
			cursors.update(peer, 'room' + id, { x: 2 }, publisher(done));
		};
	},
	'cursor at rest'() {
		const cursors = createCursor({ select: (user) => user, throttle: 0, topicThrottle: 0, minMove: 5 });
		return (id, done) => {
			const peer = peerOf('u' + id);
			cursors.update(peer, 'room' + id, { x: 10, y: 1 }, publisher(() => {}));
			cursors.update(peer, 'room' + id, { x: 11, y: 1 }, publisher(done));
		};
	},
	'deferred close'() {
		return (_id, done) => {
			const socket = Object.create({ end() {}, close: done, getBufferedAmount: () => 65536, getTopics: () => [], unsubscribe() {} });
			guardCloseFrames(socket, { maxBackpressure: 65536, closeDrainTimeoutMs: 60 });
			socket.end(1000, 'bye');
		};
	}
};

it.each(Object.entries(DELAYS))('%s ends in the context it was started in', async (_name, create) => {
	const start = create();
	const seen = {};
	const from = (id) => as(id, () => start(id, () => { seen[id] ??= whose(); }));
	from(1);
	from(2);
	start(3, () => { seen[3] ??= whose() ?? 'nobody'; });
	await sleep(30);
	// The timer runs already, and starts again for this one.
	from(4);
	await vi.waitFor(() => expect(seen).toEqual({ 1: 1, 2: 2, 3: 'nobody', 4: 4 }), { timeout: 5000 });
});

it.each([false, true])('publishes both presence leaves in the context that armed their flush (shared: %s)', async (shared) => {
	// With a shared flush the first grace deadline falls inside the second
	// join's throttle window. Schedule both timers in one turn, in due order.
	const presence = createPresence({ key: 'id', grace: 40, heartbeat: 0, topicThrottle: shared ? 80 : 0 });
	const seen = [];
	const observe = (id) => publisher((topic, event, data) => {
		if (event === 'diff') seen.push([
			topic, Object.keys(data.joins), Object.keys(data.leaves), id,
			store.getStore()?.user, activeTraceContext()?.traceparent
		]);
	});
	function join(id) {
		const peer = peerOf('u' + id);
		as(id, () => presence.join(peer, 'room' + id, observe(id)));
		// Give closing the connection its own request and trace, distinct from joining.
		const close = id + 2;
		return () => as(close, () => presence.hooks.close(peer, { platform: observe(close), code: 1006, leave: false }));
	}
	const waitForDiffs = (count) => vi.waitFor(() => expect(seen).toHaveLength(count), { timeout: 3000 });
	const closeFirst = join(1);
	await waitForDiffs(1);
	closeFirst();
	if (!shared) await waitForDiffs(2);
	const closeSecond = join(2);
	await waitForDiffs(3);
	closeSecond();
	await waitForDiffs(4);
	const owner = shared ? 2 : 3;
	const firstLeave = ['__presence:room1', [], ['u1'], owner, owner, traceparent(owner)];
	const secondJoin = ['__presence:room2', ['u2'], [], 2, 2, traceparent(2)];
	expect(seen).toEqual([
		['__presence:room1', ['u1'], [], 1, 1, traceparent(1)],
		...(shared ? [secondJoin, firstLeave] : [firstLeave, secondJoin]),
		['__presence:room2', [], ['u2'], 4, 4, traceparent(4)]
	]);
});

describe.each([
	['fixed', (onExpire) => createFixedDelayQueue(40, onExpire)],
	['variable', (onExpire) => {
		const queue = createDeadlineQueue(onExpire);
		return { ...queue, schedule: (key, value) => queue.schedule(key, 40, value) };
	}]
])('the %s queue', (_name, create) => {
	it('takes the context of a refresh, and of a key that is scheduled by a callback', async () => {
		const seen = [];
		const queue = create((key, value) => {
			seen.push(`${key} ${value} ${whose()}`);
			if (value === 'again') queue.schedule(key, 'own');
			if (value === 'other') as(5, () => queue.schedule(key, 'inner'));
		});
		as(1, () => queue.schedule('refreshed', 'old'));
		as(2, () => queue.schedule('refreshed', 'new'));
		as(3, () => queue.schedule('a', 'again'));
		as(4, () => queue.schedule('b', 'other'));
		await vi.waitFor(() => expect(seen).toEqual(['refreshed new 2', 'a again 3', 'b other 4', 'a own 3', 'b inner 5']), { timeout: 5000 });
	});

	it('leaves the context of a callback that throws', async () => {
		vi.useFakeTimers({ toFake: ['setInterval'] });
		const seen = [];
		const queue = create((key) => {
			seen.push(`${key} ${whose()}`);
			if (key === 'throws') throw new Error('from the callback');
		});
		const uncaught = [];
		const listeners = process.listeners('uncaughtException');
		process.removeAllListeners('uncaughtException');
		process.on('uncaughtException', (error) => uncaught.push(error.message));
		try {
			as(1, () => queue.schedule('throws', null));
			as(2, () => queue.schedule('next', null));
			queue.schedule('outside', null);
			// The last ones can be due a moment later than the first.
			for (let i = 0; i < 100 && seen.length < 3; i++) await sleep(20);
		} finally {
			process.removeAllListeners('uncaughtException');
			for (const listener of listeners) process.on('uncaughtException', listener);
			vi.useRealTimers();
		}
		expect(seen).toEqual(['throws 1', 'next 2', 'outside undefined']);
		expect(uncaught).toEqual(['from the callback']);
	});
});

it('throttle keeps the context of the publish that started the interval, debounce takes the last one', async () => {
	const seen = [];
	const platform = publisher((topic, _event, data) => seen.push(`${topic} ${data} ${whose()}`));
	const throttled = throttle(40);
	const debounced = debounce(40);
	for (const id of [1, 2]) as(id, () => {
		throttled.publish(platform, 'throttle', 'e', id);
		debounced.publish(platform, 'debounce', 'e', id);
	});
	await vi.waitFor(() => expect(seen).toEqual(['throttle 1 1', 'throttle 2 1', 'debounce 2 2']), { timeout: 5000 });
});

it('a value that throttle sends early keeps the context of the publish that evicted it', async () => {
	const seen = [];
	const limiter = throttle(40, { maxTopics: 1 });
	const platform = publisher((topic, _event, data) => {
		if (data === 'late') seen.push(`${topic} ${whose()}`);
		// Evicts more than one publish sends, so the rest waits.
		if (topic === 'many' && data === 'late') for (let i = 0; i < 200; i++) twice('m' + i);
	});
	const twice = (topic) => {
		limiter.publish(platform, topic, 'e', 'first');
		limiter.publish(platform, topic, 'e', 'late');
	};
	as(1, () => twice('many'));
	as(2, () => limiter.publish(platform, 'evicts', 'e', 'first'));
	const early = seen.length;
	as(3, () => limiter.publish(platform, 'evicts too', 'e', 'first'));
	expect(early).toBeLessThan(200);
	await vi.waitFor(() => expect(seen).toHaveLength(201), { timeout: 5000 });
	expect(new Set(seen.map((line) => line.split(' ')[1]))).toEqual(new Set(['2']));
});

/** Whether what `start` was given is freed while `busy()` keeps the shared timer going. */
async function isFreed(start, busy) {
	const held = (() => {
		const request = { body: new Array(1000) };
		store.run(request, start);
		return new WeakRef(request);
	})();
	for (let i = 0; i < 100; i++) {
		busy(i);
		await sleep(10);
		globalThis.gc();
		if (held.deref() === undefined) return true;
	}
	return false;
}

it('a shared timer does not hold the request that started it', async () => {
	const limiter = throttle(50);
	const platform = publisher(() => {});
	const publish = (i) => limiter.publish(platform, 'topic' + i, 'e', null);
	expect(await isFreed(() => publish('first'), publish)).toBe(true);

	const res = () => ({ onWritable() {}, pause() {}, resume() {} });
	const [first, second] = [res(), res()];
	expect(await isFreed(() => onWritable(first, () => true), (i) => { if (i === 0) { onWritable(second, () => true); stopWaiting(first); } })).toBe(true);
	stopWaiting(second);
});
