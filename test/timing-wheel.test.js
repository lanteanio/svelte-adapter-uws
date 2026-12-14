import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	createFixedDelayQueue,
	createDeadlineQueue,
	createCoarseTimingWheel
} from '../src/runtime/utils/timing-wheel.js';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { guardCloseFrames, clearPendingClose } from '../src/runtime/utils/close-frame.js';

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
