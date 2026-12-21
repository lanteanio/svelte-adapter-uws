import { describe, it, expect } from 'vitest';
import { createServerClock } from '../src/plugins/smooth/clock.js';

// The estimator is pure (every time reading is an argument), so these tests
// script monotonic time directly - no fake timers, no runtime clock.

describe('createServerClock', () => {
	it('returns null before any sample', () => {
		const c = createServerClock();
		expect(c.estServerNow(1000)).toBe(null);
		expect(c.offset()).toBe(null);
	});

	it('estimates from one-way samples and snaps on the first', () => {
		const c = createServerClock();
		// Server is 1,000,000ms ahead of the client monotonic axis; this
		// frame took 100ms downstream, so the candidate underestimates.
		c.sample(1_000_100, 200);
		expect(c.estServerNow(200)).toBe(200 + (1_000_100 - 200));
		expect(c.offset()).toBe(999_900);
	});

	it('the windowed max approaches the true offset from below', () => {
		const c = createServerClock();
		// True offset 1,000,000; downstream delays 120 / 40 / 80ms.
		c.sample(1_000_000 + 0 - 120, 0);
		c.sample(1_000_000 + 100 - 40, 100);
		c.sample(1_000_000 + 200 - 80, 200);
		c.estServerNow(200);
		// The fastest frame (40ms) dominates: offset = trueOffset - 40,
		// reached through the slew from the first sample's snap.
		const applied = c.offset();
		expect(applied).toBeGreaterThan(1_000_000 - 121);
		expect(applied).toBeLessThanOrEqual(1_000_000 - 40);
	});

	it('slews toward a better sample instead of jumping', () => {
		const c = createServerClock();
		c.sample(1_000_000, 0);
		expect(c.estServerNow(0)).toBe(1_000_000);
		// A faster frame raises the target by 100ms; one frame later only
		// ~16ms * 0.05 of it may be applied.
		c.sample(1_000_116, 16);
		const est = c.estServerNow(16);
		expect(est).toBeGreaterThan(1_000_016);
		expect(est).toBeLessThan(1_000_016 + 2);
	});

	it('snaps when the divergence exceeds the snap threshold', () => {
		const c = createServerClock();
		c.sample(1_000_000, 0);
		c.estServerNow(0);
		c.sample(1_005_000, 10); // 5s better: not a slew case
		expect(c.estServerNow(10)).toBe(10 + (1_005_000 - 10));
	});

	it('a round-trip seed bounds the estimate from above', () => {
		const c = createServerClock();
		// Request at 0, reply at 100 carrying serverT 2000: the true offset
		// cannot exceed 2000 - 0 (the send leg).
		c.seed(2000, 0, 100);
		// A queued slow frame whose stamp races ahead of its arrival would
		// otherwise claim a huge offset; the upper bound clips it.
		c.sample(50_000, 200);
		c.estServerNow(200);
		expect(c.offset()).toBe(2000);
	});

	it('the upper bound expires so drift cannot pin a stale ceiling', () => {
		const c = createServerClock({ upperTtlMs: 1000 });
		c.seed(2000, 0, 100);
		c.sample(50_000, 1200); // past the ttl: upper released
		c.estServerNow(1200);
		expect(c.offset()).toBe(50_000 - 1200);
	});

	it('old buckets rotate out so the estimate tracks drift', () => {
		const c = createServerClock({ bucketMs: 100, buckets: 2, slewRate: 1000 });
		c.sample(1_000_000, 0); // offset 1,000,000
		c.estServerNow(0);
		expect(c.offset()).toBe(1_000_000);
		// The client clock now runs fast relative to the server: every later
		// candidate is lower. Once the original bucket rotates out, the
		// estimate follows the newer (lower) maximum down.
		c.sample(999_500 + 250, 250);
		c.sample(999_500 + 400, 400);
		c.estServerNow(400);
		expect(c.offset()).toBe(999_500);
	});

	it('ignores malformed samples', () => {
		const c = createServerClock();
		c.sample(NaN, 0);
		c.sample(1000, Infinity);
		c.seed(1000, 200, 100); // reply before request
		expect(c.estServerNow(10)).toBe(null);
	});

	it('reset forgets everything', () => {
		const c = createServerClock();
		c.seed(2000, 0, 100);
		c.estServerNow(100);
		c.reset();
		expect(c.estServerNow(200)).toBe(null);
		expect(c.offset()).toBe(null);
		expect(c.uncertainty(200)).toBe(Infinity);
	});

	it('keeps the tightest upper bound inside a bucket against noisy congestion spikes', () => {
		const c = createServerClock({ bucketMs: 1000, buckets: 4, slewRate: 1000 });
		// True offset 10_000. First probe: tight RTT = 10ms (send=100, server=10_105, recv=110)
		// -> lower = 9_995, upper = 10_005.
		c.seed(10_105, 100, 110);
		expect(c.uncertainty(110)).toBe(10);
		// Second probe in the same bucket hits an upstream congestion spike (RTT = 400ms):
		// send=200, server=10_550, recv=600 -> upperCand = 10_350 (much looser!).
		c.seed(10_550, 200, 600);
		// The tighter 10_005 upper bound must be preserved rather than overwritten.
		expect(c.uncertainty(600)).toBe(10);
		// A queued slow frame claiming offset 10_200 is still clamped at 10_005.
		c.sample(10_200 + 650, 650);
		c.estServerNow(650);
		expect(c.offset()).toBe(10_005);
	});

	it('rotates stale upper buckets out symmetrically so upward offset drift is tracked', () => {
		const c = createServerClock({ bucketMs: 100, buckets: 2, slewRate: 1000, upperTtlMs: 300_000 });
		// Initial offset = 10_000 (RTT = 10ms -> lower = 9_995, upper = 10_005).
		c.seed(10_005, 0, 10);
		c.estServerNow(10);
		expect(c.offset()).toBe(9_995);

		// Client clock now runs slow relative to server: true offset rises to 10_200.
		// Advance past 2 buckets (>= 200ms) so the initial bucket's tight 10_005 ceiling rotates out.
		c.seed(10_200 + 250, 245, 255); // upper = 10_205, lower = 10_195
		c.seed(10_200 + 400, 395, 405); // upper = 10_205, lower = 10_195
		c.estServerNow(405);
		expect(c.offset()).toBe(10_195);
		expect(c.uncertainty(405)).toBe(10);
	});

	it('clears all buckets cleanly on a huge monotonic jump', () => {
		const c = createServerClock({ bucketMs: 100, buckets: 4, slewRate: 1000 });
		c.seed(5_000, 0, 10);
		expect(c.uncertainty(10)).toBe(10);
		// Jump forward by 100,000 buckets (10,000 seconds) - must not hang or retain old bounds.
		c.seed(10_005_000, 10_000_000, 10_000_020);
		c.estServerNow(10_000_020);
		expect(c.offset()).toBe(4_980);
		expect(c.uncertainty(10_000_020)).toBe(20);
	});

	it('replaces an expired upper bound inside the same bucket even if looser', () => {
		const c = createServerClock({ bucketMs: 30_000, buckets: 4, upperTtlMs: 500, slewRate: 1000 });
		c.seed(2_000, 0, 10); // upper = 2000 at mono=10
		expect(c.uncertainty(10)).toBe(10);
		// Past upperTtlMs inside the same 30s bucket: old upper is expired.
		expect(c.uncertainty(600)).toBe(Infinity);
		// A new looser seed (upper = 2_500) replaces the expired upper entry.
		c.seed(3_200, 700, 720); // upper = 2_500, lower = 2_480
		expect(c.uncertainty(720)).toBe(20);
		c.estServerNow(720);
		expect(c.offset()).toBe(2_480);
	});

	it('uncertainty returns Infinity when unseeded/unbounded and clamps negative spans to 0', () => {
		const c = createServerClock({ upperTtlMs: 1000 });
		expect(c.uncertainty(0)).toBe(Infinity);
		expect(c.uncertainty(NaN)).toBe(Infinity);
		// One-way sample only: unbounded above.
		c.sample(10_000, 100);
		expect(c.uncertainty(100)).toBe(Infinity);
		// Seed with upper below an already-recorded optimistic lower -> clamped to 0.
		c.seed(9_000, 150, 170); // upper = 8_850, lower stays 9_900 -> max(0, -1050) = 0
		expect(c.uncertainty(170)).toBe(0);
		// Past upperTtlMs -> unbounded again.
		expect(c.uncertainty(1_200)).toBe(Infinity);
	});

	it('peek mode reads the estimate without initializing or advancing slew state', () => {
		const peeked = createServerClock();
		const plain = createServerClock();
		expect(peeked.estServerNow(1000, true)).toBe(null);
		expect(peeked.offset()).toBe(null);

		// Seed with a 200ms RTT window (lower = 40000, upper = 40200).
		peeked.seed(50_000, 9_800, 10_000);
		plain.seed(50_000, 9_800, 10_000);

		// Peeking before first commit returns the estimate without latching applied.
		expect(peeked.estServerNow(10_000, true)).toBe(50_000);
		expect(peeked.offset()).toBe(null);

		// A 100ms newer stamp arrives before first commit.
		peeked.sample(50_110, 10_010);
		plain.sample(50_110, 10_010);

		// First committing read initializes identically from the newer target.
		expect(Object.is(peeked.estServerNow(10_050), plain.estServerNow(10_050))).toBe(true);
		expect(Object.is(peeked.offset(), plain.offset())).toBe(true);
		expect(peeked.offset()).toBe(40_100);

		// After commit, peeking at future instants returns the slewed value
		// without mutating applied or lastSlewMono.
		peeked.sample(50_210, 10_060); // target = 40_150 (within upper = 40_200)
		plain.sample(50_210, 10_060);
		const preview = peeked.estServerNow(10_200, true);
		expect(preview).toBe(10_200 + 40_100 + 150 * 0.05);
		expect(Object.is(peeked.offset(), plain.offset())).toBe(true);
		expect(peeked.offset()).toBe(40_100);

		expect(Object.is(peeked.estServerNow(10_070), plain.estServerNow(10_070))).toBe(true);
		expect(Object.is(peeked.offset(), plain.offset())).toBe(true);
		expect(peeked.offset()).toBe(40_100 + 20 * 0.05);
	});
});
