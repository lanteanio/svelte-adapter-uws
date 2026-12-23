// The expired-bucket sweep walks the whole map, so above 1,000 buckets it may
// run at most once per cleanup interval on the request path, and the cap
// pressure sweep at most once per second. The cooldown runs on the monotonic
// clock so backward wall-clock jumps cannot reset it into sweeping on every
// call. The buckets here stay live, so a sweep frees nothing and the map stays
// above the threshold the whole time. Every sweep reads the exact clock once
// and nothing else on these paths does (no bans, no exhausted buckets), except
// evictOne at the cap, which reads it once per eviction.

import { describe, it, expect, afterEach } from 'vitest';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';

/** @param {string} ip */
function mockWs(ip) {
	return { getUserData: () => ({ ip }) };
}

afterEach(() => resetRuntimeEnv());

function clock(start) {
	const c = { t: start, exactReads: 0, monotonicReads: 0 };
	setRuntimeEnv({
		clock: {
			now: () => c.t,
			monotonic: () => { c.monotonicReads++; return c.t; },
			wallEpoch: () => { c.exactReads++; return c.t; }
		}
	});
	return c;
}

function splitClock(wallStart, monoStart) {
	const c = { wall: wallStart, mono: monoStart, exactReads: 0, monotonicReads: 0 };
	setRuntimeEnv({
		clock: {
			now: () => c.wall,
			monotonic: () => { c.monotonicReads++; return c.mono; },
			wallEpoch: () => { c.exactReads++; return c.wall; }
		}
	});
	return c;
}

describe('ratelimit sweep cooldown with live buckets', () => {
	it('sweeps at most once per cleanup interval on consume', () => {
		const c = clock(10_000);
		const rl = createRateLimit({ points: 1_000_000, interval: 60_000 });
		const sockets = [];
		for (let i = 0; i < 2000; i++) sockets.push(mockWs('10.0.' + (i >> 8) + '.' + (i & 255)));
		for (const ws of sockets) rl.consume(ws);
		expect(c.exactReads, 'the first sweep above the threshold runs at once').toBe(1);

		c.exactReads = c.monotonicReads = 0;
		for (let i = 0; i < 5000; i++) {
			c.t++;
			expect(rl.consume(sockets[i % sockets.length]).allowed).toBe(true);
		}
		expect(c.exactReads, 'no sweep inside the interval').toBe(0);
		expect(c.monotonicReads, 'a consume inside the interval reads no second clock').toBe(0);

		c.t = 10_000 + 60_000;
		rl.consume(sockets[0]);
		rl.consume(sockets[1]);
		expect(c.exactReads, 'one sweep once the interval has passed').toBe(1);
	});

	it.each([[500, 1000], [120_000, 60_000]])('clamps a sweep interval of %i ms to %i ms', (interval, gap) => {
		const c = clock(10_000);
		const rl = createRateLimit({ points: 1_000_000, interval });
		const sockets = [];
		for (let i = 0; i < 2000; i++) sockets.push(mockWs('10.4.' + (i >> 8) + '.' + (i & 255)));
		for (const ws of sockets) rl.consume(ws);
		expect(c.exactReads).toBe(1);

		c.exactReads = 0;
		c.t = 10_000 + gap - 1;
		rl.consume(sockets[0]);
		expect(c.exactReads, 'no sweep before the clamped interval').toBe(0);
		c.t = 10_000 + gap;
		rl.consume(sockets[1]);
		expect(c.exactReads, 'one sweep at the clamped interval').toBe(1);
	});

	it('sweeps under cap pressure at most once per second', () => {
		const c = clock(10_000);
		const rl = createRateLimit({ points: 1_000_000, interval: 60_000, maxBuckets: 1500 });
		for (let i = 0; i < 1500; i++) rl.consume(mockWs('10.1.' + (i >> 8) + '.' + (i & 255)));
		expect(c.exactReads).toBe(1);

		c.exactReads = 0;
		c.t = 10_500;
		for (let i = 0; i < 100; i++) rl.consume(mockWs('10.2.0.' + i));
		expect(c.exactReads, 'one eviction per insert and no sweep').toBe(100);

		c.exactReads = 0;
		c.t = 11_000;
		rl.consume(mockWs('10.3.0.1'));
		expect(c.exactReads, 'one pressure sweep, then one eviction').toBe(2);
	});

	it('holds the sweep cooldown across backward wall-clock jumps', () => {
		const c = splitClock(10_000, 10_000);
		const rl = createRateLimit({ points: 1_000_000, interval: 60_000 });
		const sockets = [];
		for (let i = 0; i < 2000; i++) sockets.push(mockWs('10.5.' + (i >> 8) + '.' + (i & 255)));
		for (const ws of sockets) rl.consume(ws);
		expect(c.exactReads).toBe(1);

		c.exactReads = 0;
		for (let i = 0; i < 50; i++) {
			c.wall -= 100;
			c.mono += 1;
			expect(rl.consume(sockets[i % sockets.length]).allowed).toBe(true);
		}
		expect(c.exactReads, 'backward wall-clock reads must not trigger sweeps').toBe(0);

		c.wall -= 3_600_000;
		c.mono = 70_000;
		rl.consume(sockets[0]);
		expect(c.exactReads, 'the sweep still comes when the interval has passed').toBe(1);

		// Cap pressure path stays throttled under backward wall-clock steps too.
		const capped = createRateLimit({ points: 1_000_000, interval: 60_000, maxBuckets: 1500 });
		c.wall = 20_000;
		c.mono = 20_000;
		c.exactReads = 0;
		for (let i = 0; i < 1500; i++) capped.consume(mockWs('10.6.' + (i >> 8) + '.' + (i & 255)));
		expect(c.exactReads).toBe(1);

		c.exactReads = 0;
		for (let i = 0; i < 20; i++) {
			c.wall -= 50;
			c.mono += 10;
			capped.consume(mockWs('10.7.0.' + i));
		}
		expect(c.exactReads, 'one eviction per insert and no spurious pressure sweep').toBe(20);
	});

	it('does not sweep early after a forward wall-clock jump, and asks the monotonic clock once about it', () => {
		const c = splitClock(10_000, 10_000);
		const rl = createRateLimit({ points: 1_000_000, interval: 60_000 });
		const sockets = [];
		for (let i = 0; i < 2000; i++) sockets.push(mockWs('10.10.' + (i >> 8) + '.' + (i & 255)));
		for (const ws of sockets) rl.consume(ws);

		c.exactReads = c.monotonicReads = 0;
		c.wall += 59_999;
		rl.consume(sockets[0]);
		c.wall += 3_600_000;
		c.mono += 30_000;
		for (const ws of sockets) rl.consume(ws);
		expect([c.exactReads, c.monotonicReads]).toEqual([0, 1]);

		c.wall += 30_000;
		c.mono += 30_000;
		rl.consume(sockets[0]);
		expect(c.exactReads, 'the sweep comes when the interval has passed').toBe(1);
	});

	it('runs the first sweep at monotonicNow() === 0, reclaims expired buckets once monotonic cooldown elapses, and resets on clear()', () => {
		const c = splitClock(10_000, 0);
		const evicted = [];
		const rl = createRateLimit({
			points: 5,
			interval: 100,
			maxBuckets: 1002,
			onEvict: (e) => evicted.push(e)
		});

		for (let i = 0; i < 1001; i++) rl.consume(mockWs('10.8.' + (i >> 8) + '.' + (i & 255)));
		expect(c.exactReads, 'no sweep at or below threshold').toBe(0);

		rl.consume(mockWs('10.8.255.1'));
		expect(c.exactReads, 'first sweep runs even at monotonicNow() === 0').toBe(1);
		expect(evicted).toEqual([]);

		// Expire all buckets on the wall clock while staying inside the 1,000 ms monotonic cooldown.
		c.exactReads = 0;
		c.wall = 10_200;
		c.mono = 500;
		rl.consume(mockWs('10.8.0.0'));
		expect(c.exactReads, 'no sweep before monotonic cooldown elapses').toBe(0);

		// Once monotonic time crosses 1,000 ms, the sweep runs and frees the expired buckets before any eviction.
		c.mono = 1000;
		rl.consume(mockWs('10.8.255.2'));
		expect(c.exactReads, 'one sweep after monotonic cooldown elapses').toBe(1);
		expect(evicted, 'expired buckets were reclaimed instead of evicting').toEqual([]);

		// clear() resets lastCleanup to -Infinity so a fresh burst at the same monotonic timestamp sweeps immediately.
		c.exactReads = 0;
		rl.clear();
		for (let i = 0; i < 1002; i++) rl.consume(mockWs('10.9.' + (i >> 8) + '.' + (i & 255)));
		expect(c.exactReads, 'sweep runs immediately after clear()').toBe(1);
	});
});
