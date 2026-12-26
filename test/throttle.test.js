import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { mockPlatform } from './_helpers.js';

describe('throttle plugin', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('throttle - creation', () => {
		it('returns a limiter with the expected API', () => {
			const t = throttle(100);
			expect(t.interval).toBe(100);
			expect(typeof t.publish).toBe('function');
			expect(typeof t.flush).toBe('function');
			expect(typeof t.cancel).toBe('function');
		});

		it('throws on negative interval', () => {
			expect(() => throttle(-1)).toThrow('non-negative finite number');
		});

		it('throws on NaN', () => {
			expect(() => throttle(NaN)).toThrow('non-negative finite number');
		});

		it('throws on Infinity', () => {
			expect(() => throttle(Infinity)).toThrow('non-negative finite number');
		});

		it('throws on non-number', () => {
			expect(() => throttle('100')).toThrow('non-negative finite number');
		});

		it('accepts 0', () => {
			const t = throttle(0);
			expect(t.interval).toBe(0);
		});
	});

	describe('throttle - publish', () => {
		it('sends first call immediately (leading edge)', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });

			expect(platform.published).toHaveLength(1);
			expect(platform.published[0]).toEqual({
				topic: 'cursor',
				event: 'move',
				data: { x: 10 }
			});
		});

		it('defers second call within interval', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'cursor', 'move', { x: 20 });

			// Only the first should have been sent
			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].data).toEqual({ x: 10 });
		});

		it('sends latest value at interval end (trailing edge)', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'cursor', 'move', { x: 20 });
			t.publish(platform, 'cursor', 'move', { x: 30 });

			vi.advanceTimersByTime(100);

			// Leading (x:10) + trailing (x:30, latest wins)
			expect(platform.published).toHaveLength(2);
			expect(platform.published[1].data).toEqual({ x: 30 });
		});

		it('preserves the selected publish options on leading and trailing sends', () => {
			const calls = [];
			const platform = { publish: (...args) => { calls.push(args); return true; } };
			const t = throttle(100);
			const leading = { seq: false };
			const trailing = { seq: 42, relay: false };

			t.publish(platform, 'cursor', 'move', { x: 1 }, leading);
			t.publish(platform, 'cursor', 'move', { x: 2 }, trailing);
			vi.advanceTimersByTime(100);

			expect(calls).toEqual([
				['cursor', 'move', { x: 1 }, leading],
				['cursor', 'move', { x: 2 }, trailing]
			]);
		});

		it('sends a value stored while the leading send threw', () => {
			const t = throttle(100);
			const sent = [];
			const platform = {
				publish(topic, event, data) {
					sent.push(data);
					if (data !== 'leading') return;
					t.publish(platform, topic, event, 'stored');
					throw new Error('send failed');
				}
			};
			expect(() => t.publish(platform, 'cursor', 'move', 'leading')).toThrow('send failed');
			vi.advanceTimersByTime(100);
			expect(sent).toEqual(['leading', 'stored']);
		});

		it('discards intermediate values (latest wins)', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 1 });
			t.publish(platform, 'cursor', 'move', { x: 2 });
			t.publish(platform, 'cursor', 'move', { x: 3 });
			t.publish(platform, 'cursor', 'move', { x: 4 });

			vi.advanceTimersByTime(100);

			// Only x:1 (leading) and x:4 (trailing) should appear
			expect(platform.published).toHaveLength(2);
			expect(platform.published[0].data).toEqual({ x: 1 });
			expect(platform.published[1].data).toEqual({ x: 4 });
		});

		it('goes idle when no more calls after trailing send', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'cursor', 'move', { x: 20 });

			// Trailing fires at t=100
			vi.advanceTimersByTime(100);
			expect(platform.published).toHaveLength(2);

			// Idle check fires at t=200 - should not send anything
			vi.advanceTimersByTime(100);
			expect(platform.published).toHaveLength(2);
		});

		it('restarts leading edge after going idle', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			// First burst
			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'cursor', 'move', { x: 20 });
			vi.advanceTimersByTime(100); // trailing fires
			vi.advanceTimersByTime(100); // goes idle

			platform.reset();

			// Second burst - should get leading edge again
			t.publish(platform, 'cursor', 'move', { x: 100 });
			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].data).toEqual({ x: 100 });
		});

		it('handles multiple topics independently', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'chat', 'typing', { user: 'Alice' });

			// Both should fire immediately (different topics)
			expect(platform.published).toHaveLength(2);
			expect(platform.published[0].topic).toBe('cursor');
			expect(platform.published[1].topic).toBe('chat');

			// Deferred calls per topic
			t.publish(platform, 'cursor', 'move', { x: 20 });
			t.publish(platform, 'chat', 'typing', { user: 'Bob' });

			vi.advanceTimersByTime(100);

			// Each topic gets its trailing send
			expect(platform.published).toHaveLength(4);
		});

		it('continuous stream sends at interval rate', () => {
			const platform = mockPlatform();
			const t = throttle(50);

			// Simulate rapid publishes every 10ms for 200ms
			for (let i = 0; i < 20; i++) {
				t.publish(platform, 'cursor', 'move', { x: i });
				vi.advanceTimersByTime(10);
			}

			// Should have leading (x:0) + trailing sends at ~50ms intervals
			// Not 20 individual sends
			expect(platform.published.length).toBeLessThan(10);
			expect(platform.published.length).toBeGreaterThanOrEqual(3);

			// First should be x:0 (leading edge)
			expect(platform.published[0].data).toEqual({ x: 0 });
		});
	});

	describe('throttle - flush', () => {
		it('sends pending immediately', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'cursor', 'move', { x: 20 });

			t.flush();

			expect(platform.published).toHaveLength(2);
			expect(platform.published[1].data).toEqual({ x: 20 });
		});

		it('flush(topic) sends only that topic', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'chat', 'typing', { user: 'A' });
			t.publish(platform, 'cursor', 'move', { x: 20 });
			t.publish(platform, 'chat', 'typing', { user: 'B' });

			t.flush('cursor');

			// cursor: leading + flushed trailing
			const cursorMsgs = platform.published.filter(p => p.topic === 'cursor');
			expect(cursorMsgs).toHaveLength(2);
			expect(cursorMsgs[1].data).toEqual({ x: 20 });

			// chat pending should still be there
			vi.advanceTimersByTime(100);
			const chatMsgs = platform.published.filter(p => p.topic === 'chat');
			expect(chatMsgs).toHaveLength(2);
			expect(chatMsgs[1].data).toEqual({ user: 'B' });
		});

		it('flush with no pending is safe', () => {
			const t = throttle(100);
			expect(() => t.flush()).not.toThrow();
			expect(() => t.flush('nonexistent')).not.toThrow();
		});

		it('flush clears timers (no double send)', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'cursor', 'move', { x: 20 });

			t.flush();
			vi.advanceTimersByTime(200);

			// Should be exactly 2: leading + flushed. No timer-based send.
			expect(platform.published).toHaveLength(2);
		});
	});

	describe('throttle - cancel', () => {
		it('discards pending without sending', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'cursor', 'move', { x: 20 });

			t.cancel();
			vi.advanceTimersByTime(200);

			// Only the leading edge send
			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].data).toEqual({ x: 10 });
		});

		it('cancel(topic) discards only that topic', () => {
			const platform = mockPlatform();
			const t = throttle(100);

			t.publish(platform, 'cursor', 'move', { x: 10 });
			t.publish(platform, 'chat', 'typing', { user: 'A' });
			t.publish(platform, 'cursor', 'move', { x: 20 });
			t.publish(platform, 'chat', 'typing', { user: 'B' });

			t.cancel('cursor');
			vi.advanceTimersByTime(100);

			// cursor: only leading (x:10), trailing was cancelled
			const cursorMsgs = platform.published.filter(p => p.topic === 'cursor');
			expect(cursorMsgs).toHaveLength(1);

			// chat: leading + trailing (not cancelled)
			const chatMsgs = platform.published.filter(p => p.topic === 'chat');
			expect(chatMsgs).toHaveLength(2);
		});

		it('cancel with nothing pending is safe', () => {
			const t = throttle(100);
			expect(() => t.cancel()).not.toThrow();
			expect(() => t.cancel('nonexistent')).not.toThrow();
		});
	});

	// -----------------------------------------------------------------------
	// debounce
	// -----------------------------------------------------------------------

	describe('debounce - creation', () => {
		it('returns a limiter with the expected API', () => {
			const d = debounce(100);
			expect(d.interval).toBe(100);
			expect(typeof d.publish).toBe('function');
			expect(typeof d.flush).toBe('function');
			expect(typeof d.cancel).toBe('function');
		});

		it('throws on negative interval', () => {
			expect(() => debounce(-1)).toThrow('non-negative finite number');
		});

		it('throws on NaN', () => {
			expect(() => debounce(NaN)).toThrow('non-negative finite number');
		});

		it('throws on non-number', () => {
			expect(() => debounce('100')).toThrow('non-negative finite number');
		});
	});

	describe('debounce - publish', () => {
		it('does NOT send immediately', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'hello' });

			expect(platform.published).toHaveLength(0);
		});

		it('sends after interval of silence', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'hello' });
			vi.advanceTimersByTime(100);

			expect(platform.published).toHaveLength(1);
			expect(platform.published[0]).toEqual({
				topic: 'search',
				event: 'query',
				data: { q: 'hello' }
			});
		});

		it('preserves publish options through the debounce timer', () => {
			const calls = [];
			const platform = { publish: (...args) => { calls.push(args); return true; } };
			const d = debounce(100);
			const options = { seq: false, compress: true };

			d.publish(platform, 'search', 'query', { q: 'hello' }, options);
			vi.advanceTimersByTime(100);

			expect(calls).toEqual([['search', 'query', { q: 'hello' }, options]]);
		});

		it('resets timer on each new call', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'h' });
			vi.advanceTimersByTime(80);

			d.publish(platform, 'search', 'query', { q: 'he' });
			vi.advanceTimersByTime(80);

			// 160ms total, but only 80ms since last call - should not fire yet
			expect(platform.published).toHaveLength(0);

			vi.advanceTimersByTime(20);

			// Now 100ms since last call - fires
			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].data).toEqual({ q: 'he' });
		});

		it('multiple rapid calls result in one send (latest value)', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'h' });
			d.publish(platform, 'search', 'query', { q: 'he' });
			d.publish(platform, 'search', 'query', { q: 'hel' });
			d.publish(platform, 'search', 'query', { q: 'hell' });
			d.publish(platform, 'search', 'query', { q: 'hello' });

			vi.advanceTimersByTime(100);

			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].data).toEqual({ q: 'hello' });
		});

		it('handles multiple topics independently', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'a' });
			vi.advanceTimersByTime(50);

			d.publish(platform, 'filter', 'update', { category: 'books' });
			vi.advanceTimersByTime(50);

			// 100ms since 'search', should fire
			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].topic).toBe('search');

			vi.advanceTimersByTime(50);

			// 100ms since 'filter', should fire
			expect(platform.published).toHaveLength(2);
			expect(platform.published[1].topic).toBe('filter');
		});

		it('cleans up after firing', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'a' });
			vi.advanceTimersByTime(100);
			expect(platform.published).toHaveLength(1);

			// No extra sends after more time
			vi.advanceTimersByTime(500);
			expect(platform.published).toHaveLength(1);
		});
	});

	describe('debounce - flush', () => {
		it('sends pending immediately', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'hello' });
			d.flush();

			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].data).toEqual({ q: 'hello' });
		});

		it('flush clears timer (no double send)', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'hello' });
			d.flush();
			vi.advanceTimersByTime(200);

			expect(platform.published).toHaveLength(1);
		});
	});

	describe('debounce - cancel', () => {
		it('discards pending without sending', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'hello' });
			d.cancel();
			vi.advanceTimersByTime(200);

			expect(platform.published).toHaveLength(0);
		});

		it('cancel(topic) discards only that topic', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'search', 'query', { q: 'a' });
			d.publish(platform, 'filter', 'update', { c: 'books' });

			d.cancel('search');
			vi.advanceTimersByTime(100);

			// search was cancelled, filter should fire
			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].topic).toBe('filter');
		});

		it('cancel on a topic with no pending state is a no-op', () => {
			const d = debounce(100);
			expect(() => d.cancel('nonexistent')).not.toThrow();
		});

		it('cancelAll clears timers for all pending topics', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'a', 'e', 1);
			d.publish(platform, 'b', 'e', 2);
			d.cancel(); // cancel all
			vi.advanceTimersByTime(200);

			expect(platform.published).toHaveLength(0);
		});

		it('cancelAll on topic with no timer does not throw', () => {
			const d = debounce(100);
			d.publish(mockPlatform(), 'x', 'e', 1);
			d.flush('x'); // flushes and clears timer
			expect(() => d.cancel()).not.toThrow();
		});
	});

	describe('debounce - timer callback', () => {
		it('timer fires and publishes the latest value', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'topic', 'event', 'first');
			d.publish(platform, 'topic', 'event', 'second');
			vi.advanceTimersByTime(100);

			expect(platform.published).toHaveLength(1);
			expect(platform.published[0].data).toBe('second');
		});

		it('timer callback cleans up state', () => {
			const platform = mockPlatform();
			const d = debounce(100);

			d.publish(platform, 'topic', 'event', 'data');
			vi.advanceTimersByTime(100);

			// Publishing again should create fresh state
			d.publish(platform, 'topic', 'event', 'data2');
			vi.advanceTimersByTime(100);

			expect(platform.published).toHaveLength(2);
		});
	});

	describe('maxTopics cap', () => {
		it('throws on invalid maxTopics', () => {
			expect(() => throttle(100, { maxTopics: 0 })).toThrow('positive integer');
			expect(() => throttle(100, { maxTopics: -5 })).toThrow('positive integer');
			expect(() => debounce(100, { maxTopics: 0 })).toThrow('positive integer');
		});

		it('throttle: flushes pending value of oldest topic when at cap', () => {
			const platform = mockPlatform();
			const t = throttle(100, { maxTopics: 2 });

			// Fill the registry with 'a' and 'b'. Both publish leading-edge
			// immediately, then enter cooldown with no pending value.
			t.publish(platform, 'a', 'evt', 1);
			t.publish(platform, 'b', 'evt', 2);
			expect(platform.published).toHaveLength(2);

			// Add a trailing value to 'a' so eviction has something to flush.
			t.publish(platform, 'a', 'evt', 'a-trailing');
			expect(platform.published).toHaveLength(2);

			// New topic 'c' triggers eviction of oldest insertion-order entry
			// (which is 'a'). Eviction flushes 'a's pending trailing value
			// synchronously, then 'c' publishes leading-edge.
			t.publish(platform, 'c', 'evt', 'c-leading');

			// 4 publishes total: a-leading, b-leading, a-trailing (flushed
			// on evict), c-leading.
			expect(platform.published).toHaveLength(4);
			expect(platform.published[2]).toEqual({ topic: 'a', event: 'evt', data: 'a-trailing' });
			expect(platform.published[3]).toEqual({ topic: 'c', event: 'evt', data: 'c-leading' });
		});

		it('debounce: flushes pending value of oldest topic when at cap', () => {
			const platform = mockPlatform();
			const d = debounce(100, { maxTopics: 2 });

			// Each debounce.publish stashes a pending value (no leading edge).
			d.publish(platform, 'a', 'evt', 'a1');
			d.publish(platform, 'b', 'evt', 'b1');
			expect(platform.published).toHaveLength(0);

			// 'c' triggers eviction of 'a'; the eviction flushes 'a's pending
			// value synchronously, then 'c' is registered.
			d.publish(platform, 'c', 'evt', 'c1');
			expect(platform.published).toHaveLength(1);
			expect(platform.published[0]).toEqual({ topic: 'a', event: 'evt', data: 'a1' });

			// Letting timers run flushes b and c on schedule.
			vi.advanceTimersByTime(100);
			expect(platform.published).toHaveLength(3);
		});

		/** A platform whose publish hands every row to `onPublish` after recording it. */
		function callingBack(onPublish) {
			const published = [];
			return { published, publish(topic, _event, data) { published.push(topic + '=' + data); onPublish(topic, data); return true; } };
		}

		it('throttle: keeps one topic when the evicted value publishes its topic again', () => {
			const t = throttle(100, { maxTopics: 1 });
			const platform = callingBack((_topic, data) => { if (data === 2) t.publish(platform, 'a', 'evt', 3); });
			t.publish(platform, 'a', 'evt', 1);
			t.publish(platform, 'a', 'evt', 2);
			t.publish(platform, 'b', 'evt', 'b1');
			expect(platform.published).toEqual(['a=1', 'a=2', 'a=3', 'b=b1']);
			// 'a' is a new topic again, so its next value goes out at once.
			t.publish(platform, 'a', 'evt', 4);
			expect(platform.published.at(-1)).toBe('a=4');
			t.publish(platform, 'a', 'evt', 5);
			t.flush('a');
			expect(platform.published.at(-1)).toBe('a=5');
		});

		it('debounce: keeps one topic when the evicted value publishes its topic again', () => {
			const d = debounce(100, { maxTopics: 1 });
			const platform = callingBack((_topic, data) => { if (data === 1) d.publish(platform, 'a', 'evt', 2); });
			d.publish(platform, 'a', 'evt', 1);
			d.publish(platform, 'b', 'evt', 'b1');
			expect(platform.published).toEqual(['a=1', 'a=2']);
			d.flush('a');
			d.cancel('a');
			expect(platform.published).toEqual(['a=1', 'a=2']);
			vi.advanceTimersByTime(100);
			expect(platform.published).toEqual(['a=1', 'a=2', 'b=b1']);
		});

		it.each([['throttle', throttle], ['debounce', debounce]])('%s: ends and keeps the cap when every send publishes two topics again', (_name, limiter) => {
			const l = limiter(100, { maxTopics: 2 });
			let nested = 0;
			let calling = false;
			const platform = callingBack((topic) => {
				if (!calling || nested > 5000) return;
				nested++;
				l.publish(platform, topic, 'evt', 'again');
				l.publish(platform, 'x', 'evt', 'again');
			});
			for (const topic of ['a', 'b']) for (const data of [1, 2]) l.publish(platform, topic, 'evt', data);
			calling = true;
			l.publish(platform, 'c', 'evt', 'c1');
			calling = false;
			expect(nested).toBeLessThan(5000);
			platform.published.length = 0;
			// Two topics and the values that wait, each topic once.
			l.flush();
			expect(platform.published.length).toBeLessThanOrEqual(4);
			expect(new Set(platform.published).size).toBe(platform.published.length);
			// The limiter still works, and an eviction sends its value again.
			for (const topic of ['d', 'e']) for (const data of [1, 2]) l.publish(platform, topic, 'evt', data);
			l.publish(platform, 'f', 'evt', 1);
			expect(platform.published).toContain('d=2');
		});

		describe.each([['throttle', throttle], ['debounce', debounce]])('%s: evictions that go on', (_name, limiter) => {
			/** Every send of a room publishes one new topic, which publishes nothing further. */
			function rooms(count, options) {
				const l = limiter(100, options);
				let logging = false;
				const platform = callingBack((topic, data) => { if (logging && !topic.startsWith('log:')) l.publish(platform, 'log:' + topic, 'evt', data); });
				for (let i = 0; i < count; i++) for (const data of ['old', 'final']) l.publish(platform, 'r' + i, 'evt', data);
				platform.published.length = 0;
				logging = true;
				return { l, platform };
			}

			it('sends every final value once, within an interval', () => {
				const { l, platform } = rooms(1000, { maxTopics: 1000 });
				l.publish(platform, 'new', 'evt', 1);
				expect(platform.published.length).toBeLessThan(300);
				vi.advanceTimersByTime(100);
				const finals = platform.published.filter((row) => /^r\d+=/.test(row));
				expect(finals).toHaveLength(1000);
				expect(new Set(finals)).toEqual(new Set(Array.from({ length: 1000 }, (_, i) => 'r' + i + '=final')));
				vi.advanceTimersByTime(200);
				// One for each room, and one for 'new'.
				expect(platform.published.filter((row) => row.startsWith('log:'))).toHaveLength(1001);
				vi.advanceTimersByTime(200);
				expect(vi.getTimerCount()).toBe(0);
			});

			it('replaces, flushes and cancels a value that waits', () => {
				const l = limiter(100, { maxTopics: 3 });
				let on = false;
				const platform = callingBack((topic) => {
					if (!on || topic !== 'a') return;
					on = false;
					for (const other of ['x', 'y', 'z']) l.publish(platform, other, 'evt', 1);
					// 'b' and 'c' wait now.
					l.publish(platform, 'b', 'evt', 'newer');
					l.flush('c');
					l.cancel('b');
				});
				for (const topic of ['a', 'b', 'c']) for (const data of [1, 2]) l.publish(platform, topic, 'evt', data);
				platform.published.length = 0;
				on = true;
				l.publish(platform, 'd', 'evt', 1);
				vi.advanceTimersByTime(300);
				expect(platform.published).toContain('c=2');
				expect(platform.published).not.toContain('b=2');
			});
		});

		it('debounce: drops the oldest values and says so once when the ones that wait only grow', async () => {
			const { setOperationalEventSink } = await import('../src/runtime/diagnostic.js');
			const d = debounce(100, { maxTopics: 2 });
			const reports = [];
			let n = 0;
			let on = true;
			const platform = callingBack(() => { if (on) for (let i = 0; i < 3; i++) d.publish(platform, 't' + n++, 'evt', 1); });
			setOperationalEventSink((event) => { reports.push(event.attributes.path); d.publish(platform, 'log', 'evt', 1); });
			try {
				for (let i = 0; i < 3; i++) d.publish(platform, 's' + i, 'evt', 1);
				vi.advanceTimersByTime(400);
			} finally {
				setOperationalEventSink(null);
			}
			expect(n).toBeGreaterThan(20000);
			expect(reports).toEqual(['eviction']);
			on = false;
			platform.published.length = 0;
			d.flush();
			expect(platform.published.length).toBeLessThanOrEqual(10002);
			expect(platform.published.length).toBeGreaterThan(9000);
		});

		it('debounce: keeps the cap when the report of a failed eviction publishes', async () => {
			const { setOperationalEventSink } = await import('../src/runtime/diagnostic.js');
			const d = debounce(100, { maxTopics: 1 });
			const platform = mockPlatform();
			const reports = [];
			setOperationalEventSink((event) => { reports.push(event.attributes.path); d.publish(platform, 'log', 'evt', 'failed'); });
			try {
				d.publish({ publish() { throw new Error('no'); } }, 'a', 'evt', 1);
				d.publish(platform, 'b', 'evt', 'b1');
			} finally {
				setOperationalEventSink(null);
			}
			expect(reports).toEqual(['eviction']);
			expect(platform.published.map((p) => p.data)).toEqual(['failed']);
			d.flush();
			expect(platform.published.map((p) => p.data)).toEqual(['failed', 'b1']);
		});
	});

	describe('publishes made from a publish, and one that throws', () => {
		it('throttle: a publish to the same topic from inside its own send waits for the next tick', () => {
			const sent = [];
			const t = throttle(100);
			const platform = {
				publish(topic, event, data) {
					sent.push(data);
					if (data === 1 || data === 2) t.publish(platform, topic, event, data + 1);
					return true;
				}
			};

			t.publish(platform, 'room', 'tick', 1);
			expect(sent).toEqual([1]);
			vi.advanceTimersByTime(100);
			expect(sent).toEqual([1, 2]);
			vi.advanceTimersByTime(100);
			expect(sent).toEqual([1, 2, 3]);
			vi.advanceTimersByTime(200);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('throttle: flush(topic) throw does not wedge the topic', () => {
			let shouldThrow = false;
			const published = [];
			const platform = {
				publish(topic, event, data) {
					if (shouldThrow) throw new Error('flush-one-boom');
					published.push(data);
					return true;
				}
			};
			const t = throttle(100);

			t.publish(platform, 'room', 'evt', 1);
			t.publish(platform, 'room', 'evt', 2);
			shouldThrow = true;
			expect(() => t.flush('room')).toThrow('flush-one-boom');
			expect(vi.getTimerCount()).toBe(0);

			// Topic is clean and accepts a fresh leading-edge publish immediately.
			shouldThrow = false;
			t.publish(platform, 'room', 'evt', 3);
			expect(published).toEqual([1, 3]);
		});

		it('throttle: re-entrant publish to incoming topic during eviction does not leak timers or double-fire leading edge', () => {
			const published = [];
			const t = throttle(100, { maxTopics: 1 });
			const platform = {
				publish(topic, event, data) {
					published.push({ topic, data });
					if (topic === 'a' && data === 'a-trailing') {
						t.publish(platform, 'b', 'evt', 'b-reentrant');
					}
					return true;
				}
			};

			t.publish(platform, 'a', 'evt', 'a-leading');
			t.publish(platform, 'a', 'evt', 'a-trailing');
			// Incoming 'b' evicts 'a' (flushing 'a-trailing'), which re-entrantly
			// publishes 'b-reentrant' (leading edge for 'b'). Outer 'b-outer' must
			// coalesce onto 'b's existing state rather than overwriting and leaking its timer.
			t.publish(platform, 'b', 'evt', 'b-outer');

			expect(published).toEqual([
				{ topic: 'a', data: 'a-leading' },
				{ topic: 'a', data: 'a-trailing' },
				{ topic: 'b', data: 'b-reentrant' }
			]);
			expect(vi.getTimerCount()).toBe(1);

			t.cancel('b');
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(500);
			expect(published).toHaveLength(3);
		});

		it('debounce: re-entrant publish to incoming topic during eviction does not leak timers or publish after cancel', () => {
			const published = [];
			const d = debounce(100, { maxTopics: 1 });
			const platform = {
				publish(topic, event, data) {
					published.push({ topic, data });
					if (topic === 'a' && data === 'a1') {
						d.publish(platform, 'b', 'evt', 'b-reentrant');
					}
					return true;
				}
			};

			d.publish(platform, 'a', 'evt', 'a1');
			d.publish(platform, 'b', 'evt', 'b-outer');
			expect(published).toEqual([{ topic: 'a', data: 'a1' }]);
			expect(vi.getTimerCount()).toBe(1);

			// Cancel must clear the single live timer; no ghost publish may fire.
			d.cancel('b');
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(500);
			expect(published).toEqual([{ topic: 'a', data: 'a1' }]);

			// Without cancel, outer 'b-outer' replaces 'b-reentrant' cleanly.
			d.publish(platform, 'a', 'evt', 'a1');
			d.publish(platform, 'b', 'evt', 'b-outer');
			vi.advanceTimersByTime(100);
			expect(published).toEqual([
				{ topic: 'a', data: 'a1' },
				{ topic: 'a', data: 'a1' },
				{ topic: 'b', data: 'b-outer' }
			]);
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	describe('maxTopicLength cap', () => {
		it('throws on invalid maxTopicLength', () => {
			expect(() => throttle(100, { maxTopicLength: 0 })).toThrow('positive integer');
			expect(() => throttle(100, { maxTopicLength: -5 })).toThrow('positive integer');
			expect(() => debounce(100, { maxTopicLength: 1.5 })).toThrow('positive integer');
		});

		it('throttle: rejects topics longer than the default 256-char cap', () => {
			const platform = mockPlatform();
			const t = throttle(100);
			expect(() => t.publish(platform, 'a'.repeat(257), 'evt', 1))
				.toThrow('exceeds maxTopicLength 256');
		});

		it('debounce: rejects topics longer than the default 256-char cap', () => {
			const platform = mockPlatform();
			const d = debounce(100);
			expect(() => d.publish(platform, 'a'.repeat(257), 'evt', 1))
				.toThrow('exceeds maxTopicLength 256');
		});

		it('throttle: accepts topic exactly at the cap', () => {
			const platform = mockPlatform();
			const t = throttle(100);
			expect(() => t.publish(platform, 'a'.repeat(256), 'evt', 1)).not.toThrow();
			expect(platform.published).toHaveLength(1);
		});

		it('honors a custom maxTopicLength', () => {
			const platform = mockPlatform();
			const t = throttle(100, { maxTopicLength: 16 });
			expect(() => t.publish(platform, 'a'.repeat(16), 'evt', 1)).not.toThrow();
			expect(() => t.publish(platform, 'a'.repeat(17), 'evt', 1))
				.toThrow('exceeds maxTopicLength 16');
		});

		it('rejects empty topic', () => {
			const platform = mockPlatform();
			const t = throttle(100);
			expect(() => t.publish(platform, '', 'evt', 1))
				.toThrow('topic must be a non-empty string');
		});

		it('rejects non-string topic', () => {
			const platform = mockPlatform();
			const t = throttle(100);
			expect(() => t.publish(platform, 123, 'evt', 1))
				.toThrow('topic must be a non-empty string');
		});
	});
});
