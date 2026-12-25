import { mock } from 'node:test';
import { runInThisContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFixedDelayQueue, createDeadlineQueue, createCoarseTimingWheel } from '../src/runtime/utils/timing-wheel.js';
import { deadlineNow, setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';
import { createScheduler, createSeededRng } from '../src/runtime/sim-core.js';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { guardCloseFrames } from '../src/runtime/utils/close-frame.js';

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	mock.timers.reset();
	resetRuntimeEnv();
});

const MODULES = { createFixedDelayQueue, createDeadlineQueue, createCoarseTimingWheel, throttle, debounce, createPresence, guardCloseFrames };

/** Every structure and every feature that uses one, as an application keeps them: made once, used by many tests. */
function everyDeadline(modules = MODULES) {
	/** @type {string[]} */
	const fired = [];
	const fixed = modules.createFixedDelayQueue(600, (key) => fired.push(key + ' fixed'));
	const variable = modules.createDeadlineQueue((key) => fired.push(key + ' variable'));
	const wheel = modules.createCoarseTimingWheel();
	const throttled = modules.throttle(600);
	const debounced = modules.debounce(600);
	const presence = modules.createPresence({ key: 'id', grace: 600, heartbeat: 0 });
	const platform = { publish: (topic, _event, data) => { if (data === 'late') fired.push(topic); }, send() {} };
	const rooms = new Set();
	return {
		/** One entry in each, due 600 ms later. */
		start(id) {
			fixed.schedule(id, null);
			variable.schedule(id, 600, null);
			wheel.schedule(600, () => fired.push(id + ' wheel'));
			throttled.publish(platform, id + ' throttle', 'e', 'first');
			throttled.publish(platform, id + ' throttle', 'e', 'late');
			debounced.publish(platform, id + ' debounce', 'e', 'late');
			const peer = { getUserData: () => ({ id }), subscribe() {}, unsubscribe() {}, getBufferedAmount: () => 0 };
			rooms.add(id + ' presence');
			presence.join(peer, id + ' presence', platform);
			presence.hooks.close(peer, { platform, code: 1006, leave: false });
			const socket = Object.create({
				end() {},
				close() { fired.push(id + ' close'); },
				getBufferedAmount: () => 65536,
				getTopics: () => [],
				unsubscribe() {}
			});
			modules.guardCloseFrames(socket, { maxBackpressure: 65536, closeDrainTimeoutMs: 600 });
			socket.end(1000, 'bye');
		},
		/** What has ended since the last call. */
		take() {
			for (const room of rooms) if (presence.count(room) === 0 && rooms.delete(room)) fired.push(room);
			return fired.splice(0).sort();
		}
	};
}
const nativeSetTimeout = setTimeout;
/** Collect on native timers until everything has ended. */
async function takeAll(deadlines) {
	const taken = deadlines.take();
	for (let i = 0; i < 200 && taken.length < 7; i++) {
		await new Promise((done) => nativeSetTimeout(done, 20));
		taken.push(...deadlines.take());
	}
	return taken.sort();
}
const all = (id) => ['close', 'debounce', 'fixed', 'presence', 'throttle', 'variable', 'wheel'].map((name) => id + ' ' + name);

/** Timers in the order of their time, with a number as the handle and no clock. */
function bareTimers() {
	const timers = new Map();
	let now = 0;
	let next = 1;
	return {
		set(cb, ms, ...args) {
			timers.set(next, { at: now + Math.max(1, ms), cb: () => cb(...args) });
			return next++;
		},
		clear: (id) => { timers.delete(id); },
		advance(ms) {
			const end = now + ms;
			for (;;) {
				const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
				if (due === undefined) break;
				timers.delete(due[0]);
				now = due[1].at;
				due[1].cb();
			}
			now = end;
		}
	};
}

/** mock.timers changes the globals of the process. This file runs in a context of its own, so they are carried over. */
function mockTimers(apis) {
	mock.timers.enable({ apis });
	const { setTimeout, clearTimeout, Date } = runInThisContext('globalThis');
	for (const [name, value] of Object.entries({ setTimeout, clearTimeout, ...(apis.includes('Date') && { Date }) })) vi.stubGlobal(name, value);
	return [(ms) => mock.timers.tick(ms), () => { vi.unstubAllGlobals(); mock.timers.reset(); }];
}

/** Each replaces the timers and answers how to advance and how to end them. */
const FAKES = {
	'fake timers of vitest'() {
		vi.useFakeTimers();
		return [(ms) => vi.advanceTimersByTime(ms), () => vi.useRealTimers()];
	},
	'fake timers of vitest, only setTimeout'() {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		return [(ms) => vi.advanceTimersByTime(ms), () => vi.useRealTimers()];
	},
	'fake timers of vitest that are cleared, not ended'() {
		vi.useFakeTimers();
		return [(ms) => vi.advanceTimersByTime(ms), () => vi.clearAllTimers()];
	},
	'mock.timers of node:test': () => mockTimers(['setTimeout', 'Date']),
	'mock.timers of node:test, only setTimeout': () => mockTimers(['setTimeout']),
	'replaced globals without a clock'() {
		const timers = bareTimers();
		vi.spyOn(globalThis, 'setTimeout').mockImplementation(/** @type {any} */ (timers.set));
		vi.spyOn(globalThis, 'clearTimeout').mockImplementation(/** @type {any} */ (timers.clear));
		return [timers.advance, () => vi.restoreAllMocks()];
	},
	'setRuntimeEnv() with timers only'() {
		const timers = bareTimers();
		setRuntimeEnv({ timers: { set: timers.set, clear: timers.clear } });
		return [timers.advance, resetRuntimeEnv];
	},
	'setRuntimeEnv() with a clock that stands still'() {
		const timers = bareTimers();
		setRuntimeEnv({ clock: { monotonic: () => 1000 }, timers: { set: timers.set, clear: timers.clear } });
		return [timers.advance, resetRuntimeEnv];
	},
	'the simulator'() {
		const scheduler = createScheduler();
		setRuntimeEnv(scheduler.buildEnv(createSeededRng(1)));
		return [(ms) => scheduler.advanceTo(scheduler.now() + ms), resetRuntimeEnv];
	}
};

/** 'b' starts 50 ms after 'a'; each has to end 600 ms after its own start. */
async function expectOnTime(deadlines, advance, id) {
	deadlines.take();
	deadlines.start(id + 'a');
	await advance(50);
	deadlines.start(id + 'b');
	await advance(549);
	expect(deadlines.take()).toEqual([]);
	await advance(1);
	expect(deadlines.take()).toEqual(all(id + 'a'));
	await advance(49);
	expect(deadlines.take()).toEqual([]);
	await advance(1);
	expect(deadlines.take()).toEqual(all(id + 'b'));
}

describe.each(Object.entries(FAKES))('deadlines on %s', (_name, install) => {
	it('end on time', async () => {
		const [advance] = install();
		await expectOnTime(everyDeadline(), advance, '');
	});

	it('are not lost with an entry that never ended', async () => {
		const deadlines = everyDeadline();
		for (const round of ['1', '2', '3']) {
			const [advance, end] = install();
			await expectOnTime(deadlines, advance, round);
			deadlines.start(round + ' left');
			await end();
		}
		vi.useRealTimers();
		deadlines.start('real');
		expect(await takeAll(deadlines)).toEqual(all('real'));
	});
});

it.each(['fake timers of vitest', 'setRuntimeEnv() with timers only'])('deadlines on native timers end while %s are in place', async (name) => {
	const deadlines = everyDeadline();
	deadlines.start('real');
	const [advance] = FAKES[name]();
	deadlines.start('fake');
	await advance(600);
	expect(deadlines.take()).toEqual(all('fake'));
	expect(await takeAll(deadlines)).toEqual(all('real'));
});

it.each(['fake timers of vitest', 'mock.timers of node:test', 'replaced globals without a clock'])('deadlines of modules that load on %s end on time, and on native timers later', async (name) => {
	const [advance, end] = FAKES[name]();
	const load = async (file) => import('../src/' + file + '.js?fakes=' + encodeURIComponent(name));
	vi.resetModules();
	const parts = await Promise.all(['runtime/utils/timing-wheel', 'plugins/throttle/server', 'plugins/presence/server', 'runtime/utils/close-frame'].map(load));
	const deadlines = everyDeadline(Object.assign({}, ...parts));
	await expectOnTime(deadlines, advance, '');
	await end();
	deadlines.start('real');
	expect(await takeAll(deadlines)).toEqual(all('real'));
});

it.each([
	'fake timers of vitest',
	'fake timers of vitest, only setTimeout',
	'mock.timers of node:test',
	'the simulator'
])('deadlineNow() advances with %s', async (name) => {
	const [advance] = FAKES[name]();
	const start = deadlineNow();
	await advance(5000);
	expect(Math.round(deadlineNow() - start)).toBe(5000);
});

it.each([-3_600_000, 3_600_000])('deadlines do not move with the wall clock (%d ms)', (step) => {
	vi.useFakeTimers();
	const deadlines = everyDeadline();
	deadlines.start('a');
	vi.advanceTimersByTime(300);
	vi.setSystemTime(Date.now() + step);
	vi.advanceTimersByTime(299);
	expect(deadlines.take()).toEqual([]);
	vi.advanceTimersByTime(1);
	expect(deadlines.take()).toEqual(all('a'));
});

it('deadlines on native timers do not read a clock that a test holds', async () => {
	setRuntimeEnv({ clock: { monotonic: () => 1000 } });
	vi.spyOn(performance, 'now').mockReturnValue(1000);
	const deadlines = everyDeadline();
	deadlines.start('a');
	await new Promise((done) => setTimeout(done, 400));
	expect(deadlines.take()).toEqual([]);
	expect(await takeAll(deadlines)).toEqual(all('a'));
});

const QUEUES = [
	['fixed', (fired) => {
		const queue = createFixedDelayQueue(100, (key, value) => fired.push(key + value));
		return { ...queue, size: () => queue.size };
	}],
	['variable', (fired) => {
		const queue = createDeadlineQueue((key, value) => fired.push(key + value));
		return { ...queue, size: () => queue.size, schedule: (key, value) => queue.schedule(key, 100, value) };
	}]
];

it.each(QUEUES)('the %s queue keeps one entry for a key when the timers change', async (_name, create) => {
	const fired = [];
	const queue = create(fired);
	for (const key of ['moves', 'cancelled', 'stays']) queue.schedule(key, 1);
	vi.useFakeTimers();
	queue.schedule('moves', 2);
	queue.schedule('fake', 2);
	expect(queue.size()).toBe(4);
	expect(queue.cancel('cancelled')).toBe(true);
	expect(queue.cancel('cancelled')).toBe(false);
	expect(['moves', 'cancelled', 'stays', 'fake'].map(queue.has)).toEqual([true, false, true, true]);
	vi.useRealTimers();
	queue.schedule('fake', 3);
	expect(queue.size()).toBe(3);
	await vi.waitFor(() => expect(fired).toEqual(['stays1', 'fake3']), { timeout: 5000 });
	expect(queue.cancel('moves')).toBe(true);
	queue.schedule('real', 1);
	vi.useFakeTimers();
	queue.schedule('fake', 1);
	queue.clear();
	expect(queue.size()).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
});

it.each(QUEUES)('the %s queue forgets an entry whose own timer has fired', (_name, create) => {
	vi.useFakeTimers();
	const fired = [];
	const queue = create(fired);
	queue.schedule('a', 1);
	vi.advanceTimersByTime(100);
	expect(fired).toEqual(['a1']);
	expect(queue.size()).toBe(0);
	expect(queue.has('a')).toBe(false);
	expect(queue.cancel('a')).toBe(false);
});

it.each([
	['fixed', (options) => createFixedDelayQueue(100, () => {}, options), (queue) => queue.schedule('a', null)],
	['variable', (options) => createDeadlineQueue(() => {}, options), (queue) => queue.schedule('a', 100, null)]
])('own timers of the %s queue keep the process alive only without unref', (_name, create, schedule) => {
	const timers = vi.spyOn(globalThis, 'setTimeout');
	for (const unref of [true, false]) {
		const queue = create({ unref });
		schedule(queue);
		expect(timers.mock.results.at(-1).value.hasRef()).toBe(!unref);
		queue.clear();
	}
});

it.each(QUEUES)('the %s queue holds many entries with one native timer', async (_name, create) => {
	const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
	const fired = [];
	const queue = create(fired);
	const before = timers();
	const start = performance.now();
	for (let i = 0; i < 1000; i++) queue.schedule(i, '');
	expect(timers() - before).toBe(1);
	await vi.waitFor(() => expect(fired).toHaveLength(1000), { timeout: 5000, interval: 1 });
	expect(performance.now() - start).toBeGreaterThanOrEqual(100);
	expect(fired).toEqual(Array.from({ length: 1000 }, (_, i) => String(i)));
	expect(timers() - before).toBeLessThanOrEqual(0);
});
