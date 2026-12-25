import { describe, it, expect, vi, afterEach, onTestFinished } from 'vitest';
import {
	createFixedDelayQueue,
	createDeadlineQueue,
	createCoarseTimingWheel
} from '../src/runtime/utils/timing-wheel.js';
import { monotonicNow, setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { guardCloseFrames, clearPendingClose } from '../src/runtime/utils/close-frame.js';

// Entries share a timer only on native timers. Here a controlled clock stands in for them.
vi.mock('../src/runtime/runtime.js', async (load) => {
	const runtime = await load();
	return {
		...runtime,
		nativeTimers: { active: () => true, set: runtime.setTimer, clear: runtime.clearTimer, now: runtime.deadlineNow }
	};
});

afterEach(() => {
	vi.useRealTimers();
});

describe('createFixedDelayQueue', () => {
	it('uses a single underlying timer for thousands of scheduled keys and expires in FIFO order', () => {
		vi.useFakeTimers();
		const fired = [];
		const queue = createFixedDelayQueue(100, (key, val) => fired.push([key, val]));

		for (let i = 0; i < 2000; i++) queue.schedule('k' + i, i);
		expect(queue.size).toBe(2000);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(99);
		expect(fired.length).toBe(0);

		vi.advanceTimersByTime(1);
		expect(fired.length).toBe(2000);
		expect(fired[0]).toEqual(['k0', 0]);
		expect(fired[1999]).toEqual(['k1999', 1999]);
		expect(queue.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('refreshes existing keys in O(1) and disarms when cancelled empty', () => {
		vi.useFakeTimers();
		const fired = [];
		const queue = createFixedDelayQueue(50, (key, val) => fired.push([key, val]));

		queue.schedule('a', 1);
		vi.advanceTimersByTime(30);
		queue.schedule('b', 2);
		queue.schedule('a', 3); // refresh 'a' -> deadline 80ms, 'b' deadline 80ms
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(20); // t=50: old timer wakes, nothing due yet, re-arms for 30ms
		expect(fired).toEqual([]);
		expect(vi.getTimerCount()).toBe(1);

		expect(queue.cancel('b')).toBe(true);
		expect(queue.cancel('missing')).toBe(false);

		vi.advanceTimersByTime(29); // t=79
		expect(fired).toEqual([]);
		vi.advanceTimersByTime(1); // t=80
		expect(fired).toEqual([['a', 3]]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('takes entries out at any place of the line and keeps the others', () => {
		vi.useFakeTimers();
		const fired = [];
		const queue = createFixedDelayQueue(50, (key) => fired.push(key));

		for (const key of ['a', 'b', 'c', 'd', 'last']) queue.schedule(key, null);
		queue.cancel('last');
		queue.schedule('e', null);
		queue.cancel('b');
		queue.cancel('c');
		vi.advanceTimersByTime(50);
		expect(fired).toEqual(['a', 'd', 'e']);

		queue.schedule('only', null);
		queue.cancel('only');
		expect(vi.getTimerCount()).toBe(0);

		queue.schedule('cleared', null);
		queue.clear();
		expect(vi.getTimerCount()).toBe(0);
		queue.schedule('after', null);
		vi.advanceTimersByTime(50);
		expect(fired).toEqual(['a', 'd', 'e', 'after']);
	});

	it('does not infinitely loop when delayMs is 0 and onExpire re-schedules synchronously', () => {
		vi.useFakeTimers();
		let count = 0;
		const queue = createFixedDelayQueue(0, (key) => {
			count++;
			if (count < 3) queue.schedule(key, count);
		});

		queue.schedule('x', 0);
		vi.advanceTimersToNextTimer();
		expect(count).toBe(1);
		expect(queue.size).toBe(1);

		vi.advanceTimersToNextTimer();
		expect(count).toBe(2);
		vi.advanceTimersToNextTimer();
		expect(count).toBe(3);
		expect(queue.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('continues draining remaining entries and re-arming even when onExpire throws', () => {
		vi.useFakeTimers();
		const fired = [];
		const queue = createFixedDelayQueue(20, (key) => {
			fired.push(key);
			if (key === 'a') throw new Error('boom');
		});

		queue.schedule('a', null);
		queue.schedule('b', null);
		vi.advanceTimersByTime(10);
		queue.schedule('c', null);

		expect(() => vi.advanceTimersByTime(10)).toThrow('boom');
		expect(fired).toEqual(['a', 'b']);
		expect(queue.size).toBe(1);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(10);
		expect(fired).toEqual(['a', 'b', 'c']);
		expect(vi.getTimerCount()).toBe(0);
	});
});

it('drains a large batch without walking over the entries', () => {
	vi.useFakeTimers();
	let fired = 0;
	const queue = createFixedDelayQueue(100, () => { fired++; });
	for (let i = 0; i < 5000; i++) queue.schedule(i, null);
	vi.advanceTimersByTime(1);
	const tail = Symbol('tail');
	queue.schedule(tail, null);
	const spies = ['entries', 'values', Symbol.iterator].map((method) => vi.spyOn(Map.prototype, method));
	let passes;
	try {
		vi.advanceTimersByTime(99);
		passes = spies.flatMap((spy) => spy.mock.contexts).filter((map) => map.has(tail)).length;
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	expect(fired).toBe(5000);
	expect(passes).toBe(0);
	vi.advanceTimersByTime(1);
	expect(fired).toBe(5001);
});

describe('createDeadlineQueue', () => {
	it('fires variable out-of-order deadlines in exact ascending order with a single timer', () => {
		vi.useFakeTimers();
		const fired = [];
		const queue = createDeadlineQueue((key, val) => fired.push([key, val]));

		queue.schedule('d50', 50, 50);
		queue.schedule('d10', 10, 10);
		queue.schedule('d30', 30, 30);
		queue.schedule('d5', 5, 5);
		queue.schedule('d20', 20, 20);
		expect(vi.getTimerCount()).toBe(1);

		// Cancel middle entry and update d50 to earlier (15ms)
		expect(queue.cancel('d30')).toBe(true);
		queue.schedule('d50', 15, 15);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(5);
		expect(fired).toEqual([['d5', 5]]);
		vi.advanceTimersByTime(5);
		expect(fired).toEqual([['d5', 5], ['d10', 10]]);
		vi.advanceTimersByTime(5);
		expect(fired).toEqual([['d5', 5], ['d10', 10], ['d50', 15]]);
		vi.advanceTimersByTime(5);
		expect(fired).toEqual([['d5', 5], ['d10', 10], ['d50', 15], ['d20', 20]]);
		expect(queue.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('defers zero-delay re-scheduling inside onExpire to the next tick', () => {
		vi.useFakeTimers();
		let runs = 0;
		const queue = createDeadlineQueue((key) => {
			runs++;
			if (runs < 2) queue.schedule(key, 0, runs);
		});
		queue.schedule('k', 0, 0);
		vi.advanceTimersToNextTimer();
		expect(runs).toBe(1);
		vi.advanceTimersToNextTimer();
		expect(runs).toBe(2);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('createCoarseTimingWheel', () => {
	it('uses exact timers below exactThresholdMs and a single wheel timer for long timeouts', () => {
		vi.useFakeTimers();
		const wheel = createCoarseTimingWheel({ tickMs: 250, slots: 64, exactThresholdMs: 500 });
		const fired = [];

		// Short timeout: exact ms precision
		wheel.schedule(37, () => fired.push('short37'));
		vi.advanceTimersByTime(36);
		expect(fired).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(fired).toEqual(['short37']);
		expect(vi.getTimerCount()).toBe(0);

		// 1,500 long timeouts (500ms .. 20,000ms, spanning multiple revolutions of 64*250=16,000ms)
		const handles = [];
		let longFired = 0;
		for (let i = 0; i < 1500; i++) {
			const delay = 500 + (i % 40) * 500; // 500ms..20000ms
			handles.push(wheel.schedule(delay, () => { longFired++; }));
		}
		expect(wheel.size).toBe(1500);
		expect(vi.getTimerCount()).toBe(1);

		// Cancel 500 of them in O(1)
		for (let i = 0; i < 500; i++) expect(wheel.cancel(handles[i])).toBe(true);
		expect(wheel.size).toBe(1000);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(20500);
		expect(longFired).toBe(1000);
		expect(wheel.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('stops the wheel timer immediately when the last handle is cancelled', () => {
		vi.useFakeTimers();
		const wheel = createCoarseTimingWheel({ tickMs: 250, slots: 32, exactThresholdMs: 500 });
		let called = false;
		const h = wheel.schedule(5000, () => { called = true; });
		expect(vi.getTimerCount()).toBe(1);
		expect(wheel.cancel(h)).toBe(true);
		expect(wheel.cancel(h)).toBe(false);
		expect(wheel.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(10000);
		expect(called).toBe(false);
	});

	it('handles re-entrant schedule() during a multi-step stall without firing early', () => {
		let now = 0;
		/** @type {Array<() => void>} */
		const cbs = [];
		setRuntimeEnv({
			clock: { monotonic: () => now },
			timers: {
				set: (cb) => { cbs.push(cb); return cbs.length; },
				clear: () => {}
			}
		});
		try {
			const wheel = createCoarseTimingWheel({ tickMs: 250, slots: 16, exactThresholdMs: 500 });
			const fired = [];
			wheel.schedule(500, () => {
				fired.push(['A', now]);
				wheel.schedule(500, () => fired.push(['B', now]));
			});
			// Simulate a 1000ms stall before the first tick runs.
			now = 1000;
			cbs.shift()();
			expect(fired).toEqual([['A', 1000]]);
			expect(wheel.size).toBe(1);

			// Advance one tick (250ms) -> B is not due yet.
			now = 1250;
			cbs.shift()();
			expect(fired).toEqual([['A', 1000]]);

			// Advance second tick (500ms after scheduling B) -> B fires now.
			now = 1500;
			cbs.shift()();
			expect(fired).toEqual([['A', 1000], ['B', 1500]]);
			expect(wheel.size).toBe(0);
		} finally {
			resetRuntimeEnv();
		}
	});

	it('handles re-entrant clear() + schedule() and re-entrant cancel() within the same bucket', () => {
		vi.useFakeTimers();
		const wheel = createCoarseTimingWheel({ tickMs: 250, slots: 32, exactThresholdMs: 500 });
		const fired = [];

		// Scenario A: H1 calls clear() and schedules H3; H2 in same bucket must not fire.
		wheel.schedule(500, () => {
			fired.push('H1');
			wheel.clear();
			wheel.schedule(500, () => fired.push('H3'));
		});
		wheel.schedule(500, () => fired.push('H2'));

		vi.advanceTimersByTime(500);
		expect(fired).toEqual(['H1']);
		expect(wheel.size).toBe(1);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(500);
		expect(fired).toEqual(['H1', 'H3']);
		expect(wheel.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);

		// Scenario B: one timer cancels its sibling in the same bucket.
		let siblingHandle = null;
		wheel.schedule(500, () => {
			fired.push('canceller');
			expect(wheel.cancel(siblingHandle)).toBe(true);
		});
		siblingHandle = wheel.schedule(500, () => fired.push('cancelled'));

		vi.advanceTimersByTime(500);
		expect(fired).toEqual(['H1', 'H3', 'canceller']);
		expect(wheel.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('does not advance slots on premature sub-tick wakeups', () => {
		let now = 0;
		/** @type {Array<{ cb: () => void, ms: number }>} */
		const timers = [];
		setRuntimeEnv({
			clock: { monotonic: () => now },
			timers: {
				set: (cb, ms) => { const t = { cb, ms }; timers.push(t); return t; },
				clear: () => {}
			}
		});
		try {
			const wheel = createCoarseTimingWheel({ tickMs: 250, slots: 16, exactThresholdMs: 500 });
			let firedAt = -1;
			wheel.schedule(500, () => { firedAt = now; });

			// Premature wakeup 1ms early (249ms): must re-arm for 1ms without advancing cursor.
			now = 249;
			timers.shift().cb();
			expect(firedAt).toBe(-1);
			expect(timers[0].ms).toBe(1);

			// Real 250ms boundary: tick 1 completes, still 250ms left.
			now = 250;
			timers.shift().cb();
			expect(firedAt).toBe(-1);

			// Premature wakeup at 499ms: still must not fire early.
			now = 499;
			timers.shift().cb();
			expect(firedAt).toBe(-1);
			expect(timers[0].ms).toBe(1);

			// Exact 500ms boundary: fires now.
			now = 500;
			timers.shift().cb();
			expect(firedAt).toBe(500);
		} finally {
			resetRuntimeEnv();
		}
	});

});

it('does not expire at once when the delay is longer than a timer can hold', () => {
	const timers = [];
	let now = 0;
	onTestFinished(resetRuntimeEnv);
	setRuntimeEnv({ clock: { monotonic: () => now }, timers: { set: (cb, ms) => timers.push({ cb, ms }), clear() {} } });
	const fired = [];
	createFixedDelayQueue(3e9, (key) => fired.push(key)).schedule('fixed', null);
	createDeadlineQueue((key) => fired.push(key)).schedule('variable', 3e9, null);
	expect(timers.map(({ ms }) => ms)).toEqual([2147483647, 2147483647]);
	now = 2147483647;
	for (const { cb } of timers.splice(0)) cb();
	expect(fired).toEqual([]);
	expect(timers.map(({ ms }) => ms)).toEqual([852516353, 852516353]);
	now = 3e9;
	for (const { cb } of timers.splice(0)) cb();
	expect(fired).toEqual(['fixed', 'variable']);
});

it('leaves monotonicNow() alone when timers and Date are faked', () => {
	vi.useFakeTimers();
	const before = monotonicNow();
	vi.setSystemTime(Date.now() - 3_600_000);
	expect(monotonicNow()).toBeGreaterThanOrEqual(before);
});

describe('plugin O(1) timer scaling', () => {
	it('throttle and debounce keep a single timer across 500 concurrent topics', () => {
		vi.useFakeTimers();
		const published = [];
		const platform = { publish: (topic, event, data) => published.push([topic, event, data]) };

		const throttled = throttle(100);
		for (let i = 0; i < 500; i++) {
			throttled.publish(platform, 't:' + i, 'tick', 1);
			throttled.publish(platform, 't:' + i, 'tick', 2);
		}
		expect(published.length).toBe(500);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(100);
		expect(published.length).toBe(1000);
		expect(vi.getTimerCount()).toBe(1);
		throttled.cancel();
		expect(vi.getTimerCount()).toBe(0);

		const debounced = debounce(100);
		for (let i = 0; i < 500; i++) debounced.publish(platform, 'd:' + i, 'typing', i);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(100);
		expect(published.length).toBe(1500);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('presence grace holds share a single underlying timer across 300 departing users', () => {
		vi.useFakeTimers();
		const presence = createPresence({ key: 'id', grace: 2000, heartbeat: 0 });
		const platform = { publish() {}, send() {} };

		for (let i = 0; i < 300; i++) {
			const ws = {
				getUserData: () => ({ id: 'u' + i }),
				subscribe() {},
				unsubscribe() {},
				getBufferedAmount: () => 0
			};
			presence.join(ws, 'room', platform);
			presence.hooks.close(ws, { platform, code: 1006, leave: false });
		}
		// Flush batched diff timer if any; grace holds must share 1 timer.
		vi.advanceTimersByTime(50);
		expect(presence.count('room')).toBe(300);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(2000);
		expect(presence.count('room')).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('close-frame backpressure deadlines share a single timer across 200 closing sockets', () => {
		vi.useFakeTimers();
		let forcedCloses = 0;
		const proto = {
			end() {},
			close() { forcedCloses++; },
			getBufferedAmount() { return 65536; },
			getTopics() { return []; },
			unsubscribe() {}
		};
		const sockets = [];
		for (let i = 0; i < 200; i++) {
			const ws = Object.create(proto);
			guardCloseFrames(ws, { maxBackpressure: 65536, closeDrainTimeoutMs: 3000 });
			ws.end(1000, 'bye');
			sockets.push(ws);
		}
		expect(vi.getTimerCount()).toBe(1);

		// Cancel half before deadline, let the other half expire
		for (let i = 0; i < 100; i++) clearPendingClose(sockets[i]);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(3000);
		expect(forcedCloses).toBe(100);
		expect(vi.getTimerCount()).toBe(0);
	});
});
