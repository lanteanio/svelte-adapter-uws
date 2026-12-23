import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { installAttribution } from '../src/runtime/utils/attribution.js';
import { mockWs, installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';
import { setRuntimeEnv } from '../src/runtime/runtime.js';

/**
 * A mock connection whose userData carries the attribution slot exactly as the
 * runtime stamps it at open - through installAttribution, not by poking the
 * symbol - so these cases read the same contract the handler writes.
 * @param {Record<string, unknown>} userData
 * @param {{ tenantId?: string, principalId?: string } | null} attr
 */
function attributedWs(userData, attr) {
	const ws = mockWs(userData);
	installAttribution(attr === null ? null : () => attr, ws.getUserData());
	return ws;
}

describe('ratelimit plugin', () => {
	let limiter;

	beforeEach(() => {
		vi.restoreAllMocks();
		// The limiter reads wall time through the injectable runtime clock; bind
		// it to the global Date.now() so the tests that pin time with
		// vi.spyOn(Date, 'now') move the limiter's clock too.
		installFakeRuntimeClock();
		limiter = createRateLimit({ points: 5, interval: 1000 });
	});

	afterEach(() => {
		releaseRuntimeClock();
	});

	describe('createRateLimit', () => {
		it('returns a rate limiter with the expected API', () => {
			expect(typeof limiter.consume).toBe('function');
			expect(typeof limiter.reset).toBe('function');
			expect(typeof limiter.ban).toBe('function');
			expect(typeof limiter.unban).toBe('function');
			expect(typeof limiter.clear).toBe('function');
		});

		it('throws on missing options', () => {
			expect(() => createRateLimit()).toThrow('options object is required');
		});

		it('throws on non-positive points', () => {
			expect(() => createRateLimit({ points: 0, interval: 1000 })).toThrow('positive integer');
			expect(() => createRateLimit({ points: -1, interval: 1000 })).toThrow('positive integer');
			expect(() => createRateLimit({ points: 1.5, interval: 1000 })).toThrow('positive integer');
		});

		it('throws on non-positive interval', () => {
			expect(() => createRateLimit({ points: 5, interval: 0 })).toThrow('positive number');
			expect(() => createRateLimit({ points: 5, interval: -100 })).toThrow('positive number');
		});

		it('throws on negative blockDuration', () => {
			expect(() => createRateLimit({ points: 5, interval: 1000, blockDuration: -1 })).toThrow('non-negative');
		});

		it('throws on invalid keyBy', () => {
			expect(() => createRateLimit({ points: 5, interval: 1000, keyBy: 'bad' })).toThrow('keyBy');
		});

		it('accepts valid options without throwing', () => {
			expect(() => createRateLimit({ points: 10, interval: 500 })).not.toThrow();
			expect(() => createRateLimit({ points: 1, interval: 100, blockDuration: 0, keyBy: 'connection' })).not.toThrow();
			expect(() => createRateLimit({ points: 1, interval: 100, keyBy: () => 'custom' })).not.toThrow();
		});

		it('throws on a non-function tenant resolver', () => {
			expect(() => createRateLimit({ points: 5, interval: 1000, tenant: 'bad' })).toThrow('tenant must be a function');
		});
	});

	describe('tenant scoping', () => {
		it('gives two tenants on the same key independent buckets', () => {
			const lim = createRateLimit({ points: 1, interval: 60000, tenant: (ws) => ws.getUserData().org });
			expect(lim.consume(mockWs({ ip: '9.9.9.9', org: 'a' })).allowed).toBe(true);
			// B is not exhausted by A's consume - separate bucket.
			expect(lim.consume(mockWs({ ip: '9.9.9.9', org: 'b' })).allowed).toBe(true);
			// Each tenant's own bucket (points:1) is now exhausted, independently.
			expect(lim.consume(mockWs({ ip: '9.9.9.9', org: 'a' })).allowed).toBe(false);
			expect(lim.consume(mockWs({ ip: '9.9.9.9', org: 'b' })).allowed).toBe(false);
		});

		it('clear(tenant) drops only that tenant', () => {
			const lim = createRateLimit({ points: 1, interval: 60000, tenant: (ws) => ws.getUserData().org });
			lim.consume(mockWs({ ip: '1.1.1.1', org: 'a' })); // A exhausted
			lim.consume(mockWs({ ip: '1.1.1.1', org: 'b' })); // B exhausted
			lim.clear('a');
			expect(lim.consume(mockWs({ ip: '1.1.1.1', org: 'a' })).allowed).toBe(true); // A cleared
			expect(lim.consume(mockWs({ ip: '1.1.1.1', org: 'b' })).allowed).toBe(false); // B untouched
		});

		it('reset(key, tenant) targets only the tenant-scoped bucket', () => {
			const lim = createRateLimit({ points: 1, interval: 60000, tenant: (ws) => ws.getUserData().org });
			lim.consume(mockWs({ ip: '2.2.2.2', org: 'a' }));
			lim.consume(mockWs({ ip: '2.2.2.2', org: 'b' }));
			lim.reset('2.2.2.2', 'a');
			expect(lim.consume(mockWs({ ip: '2.2.2.2', org: 'a' })).allowed).toBe(true); // A reset
			expect(lim.consume(mockWs({ ip: '2.2.2.2', org: 'b' })).allowed).toBe(false); // B untouched
		});

		it('no tenant resolver -> a shared bucket per key (byte-identical)', () => {
			const lim = createRateLimit({ points: 1, interval: 60000 });
			expect(lim.consume(mockWs({ ip: '3.3.3.3' })).allowed).toBe(true);
			expect(lim.consume(mockWs({ ip: '3.3.3.3' })).allowed).toBe(false); // same bucket, exhausted
		});

		it('rejects a tenant id containing the NUL delimiter (injection-safety)', () => {
			const lim = createRateLimit({ points: 5, interval: 1000, tenant: () => 'a\0b' });
			expect(() => lim.consume(mockWs({ ip: '1.2.3.4' }))).toThrow('NUL byte');
		});
	});

	describe('adapter attribution as the tenant source', () => {
		it('scopes buckets by the attribution tenantId when no tenant option is set', () => {
			const lim = createRateLimit({ points: 1, interval: 60000 });
			expect(lim.consume(attributedWs({ ip: '9.9.9.9' }, { tenantId: 'a' })).allowed).toBe(true);
			// Same IP, different attributed tenant: an independent bucket.
			expect(lim.consume(attributedWs({ ip: '9.9.9.9' }, { tenantId: 'b' })).allowed).toBe(true);
			expect(lim.consume(attributedWs({ ip: '9.9.9.9' }, { tenantId: 'a' })).allowed).toBe(false);
			expect(lim.consume(attributedWs({ ip: '9.9.9.9' }, { tenantId: 'b' })).allowed).toBe(false);
			// The attribution namespace is the same one the tenant option uses,
			// so tenant-scoped admin ops reach attribution-scoped buckets.
			lim.clear('a');
			expect(lim.consume(attributedWs({ ip: '9.9.9.9' }, { tenantId: 'a' })).allowed).toBe(true);
			expect(lim.consume(attributedWs({ ip: '9.9.9.9' }, { tenantId: 'b' })).allowed).toBe(false);
		});

		it('an explicit tenant option overrides the attribution slot', () => {
			const lim = createRateLimit({ points: 1, interval: 60000, tenant: (ws) => ws.getUserData().org });
			const wsA = attributedWs({ ip: '8.8.8.8', org: 'resolver-org' }, { tenantId: 'slot-org' });
			expect(lim.consume(wsA).allowed).toBe(true);
			// Exhausted under the RESOLVER's org: a connection attributed to the
			// slot org but resolving to the same resolver org shares the bucket...
			const wsB = attributedWs({ ip: '8.8.8.8', org: 'resolver-org' }, { tenantId: 'other-slot' });
			expect(lim.consume(wsB).allowed).toBe(false);
			// ...and the slot org's namespace was never touched.
			lim.clear('slot-org');
			expect(lim.consume(wsA).allowed).toBe(false);
		});

		it('neither option nor attribution stays byte-identical single-tenant', () => {
			const lim = createRateLimit({ points: 1, interval: 60000 });
			expect(lim.consume(attributedWs({ ip: '7.7.7.7' }, null)).allowed).toBe(true);
			// A second unattributed connection from the same IP hits the SAME
			// bucket under the SAME raw key an unscoped limiter would use:
			// reset() with no tenant frees it, proving no scoping was applied.
			expect(lim.consume(attributedWs({ ip: '7.7.7.7' }, null)).allowed).toBe(false);
			lim.reset('7.7.7.7');
			expect(lim.consume(attributedWs({ ip: '7.7.7.7' }, null)).allowed).toBe(true);
		});

		it('an attribution without a tenantId reads as unscoped', () => {
			const lim = createRateLimit({ points: 1, interval: 60000 });
			expect(lim.consume(attributedWs({ ip: '6.6.6.6' }, { principalId: 'p1' })).allowed).toBe(true);
			expect(lim.consume(attributedWs({ ip: '6.6.6.6' }, null)).allowed).toBe(false);
		});
	});

	describe('budget scoping', () => {
		it('throws on an unknown budget value', () => {
			expect(() => createRateLimit({ points: 5, interval: 1000, budget: 'global' }))
				.toThrow("budget must be 'principal' or 'tenant'");
		});

		it("budget:'tenant' shares one bucket across differently-keyed connections of one tenant and separates tenants", () => {
			const lim = createRateLimit({
				points: 2,
				interval: 60000,
				budget: 'tenant',
				tenant: (ws) => ws.getUserData().org
			});
			// Two DIFFERENT IPs, one tenant: both draw from the same allowance.
			expect(lim.consume(mockWs({ ip: '1.1.1.1', org: 'a' })).allowed).toBe(true);
			expect(lim.consume(mockWs({ ip: '2.2.2.2', org: 'a' })).allowed).toBe(true);
			expect(lim.consume(mockWs({ ip: '3.3.3.3', org: 'a' })).allowed).toBe(false);
			// A different tenant is untouched by tenant a's exhaustion.
			expect(lim.consume(mockWs({ ip: '1.1.1.1', org: 'b' })).allowed).toBe(true);
		});

		it("budget:'tenant' works from the adapter attribution when no tenant option is set", () => {
			const lim = createRateLimit({ points: 1, interval: 60000, budget: 'tenant' });
			expect(lim.consume(attributedWs({ ip: '1.1.1.1' }, { tenantId: 'a' })).allowed).toBe(true);
			expect(lim.consume(attributedWs({ ip: '2.2.2.2' }, { tenantId: 'a' })).allowed).toBe(false);
			expect(lim.consume(attributedWs({ ip: '1.1.1.1' }, { tenantId: 'b' })).allowed).toBe(true);
		});

		it("budget:'tenant' refuses a connection with no tenant id, naming what to add", () => {
			const lim = createRateLimit({ points: 5, interval: 1000, budget: 'tenant' });
			expect(() => lim.consume(attributedWs({ ip: '1.2.3.4' }, null)))
				.toThrow(/tenant.*option|attribution/);
			let message = '';
			try {
				lim.consume(attributedWs({ ip: '1.2.3.4' }, null));
			} catch (err) {
				message = /** @type {Error} */ (err).message;
			}
			expect(message).toContain('tenant');
			expect(message).toContain('attribution');
		});

		it("clear(tenant) drops the shared budget bucket under budget:'tenant'", () => {
			const lim = createRateLimit({
				points: 1,
				interval: 60000,
				budget: 'tenant',
				tenant: (ws) => ws.getUserData().org
			});
			lim.consume(mockWs({ ip: '1.1.1.1', org: 'a' }));
			expect(lim.consume(mockWs({ ip: '2.2.2.2', org: 'a' })).allowed).toBe(false);
			lim.clear('a');
			expect(lim.consume(mockWs({ ip: '2.2.2.2', org: 'a' })).allowed).toBe(true);
		});

		it("clear(tenant) under budget:'principal' never touches an unscoped bucket whose raw key equals the id", () => {
			// Raw keys are not derived from tenant ids, so a custom key can
			// legitimately EQUAL one. A tenant-aimed clear that deleted it
			// would lift that unrelated connection's ban - amnesty across the
			// namespace boundary.
			const lim = createRateLimit({
				points: 1,
				interval: 60000,
				blockDuration: 60000,
				keyBy: (ws) => ws.getUserData().key,
				tenant: (ws) => ws.getUserData().org ?? null
			});
			// Unscoped connection whose raw key is the string 'acme'; exhaust
			// it into its ban.
			expect(lim.consume(mockWs({ key: 'acme' })).allowed).toBe(true);
			expect(lim.consume(mockWs({ key: 'acme' })).allowed).toBe(false);
			// Tenant-aimed clear for tenant 'acme' must not lift that ban.
			lim.clear('acme');
			expect(lim.consume(mockWs({ key: 'acme' })).allowed).toBe(false);
		});

		it("admin ops under budget:'tenant' address the tenant's one bucket by the tenant argument", () => {
			const lim = createRateLimit({
				points: 2,
				interval: 60000,
				budget: 'tenant',
				tenant: (ws) => ws.getUserData().org
			});
			// Seed tenant a's shared bucket with one consume (1 point left),
			// then ban it: the key argument is not read in this mode; the
			// tenant IS the bucket.
			expect(lim.consume(mockWs({ ip: '1.1.1.1', org: 'a' })).allowed).toBe(true);
			lim.ban('ignored-key', 60000, 'a');
			expect(lim.consume(mockWs({ ip: '2.2.2.2', org: 'a' })).allowed).toBe(false);
			expect(lim.consume(mockWs({ ip: '1.1.1.1', org: 'b' })).allowed).toBe(true);
			// unban restores the non-banned state; the remaining allowance
			// (one point) is drawable again.
			lim.unban('ignored-key', 'a');
			expect(lim.consume(mockWs({ ip: '3.3.3.3', org: 'a' })).allowed).toBe(true);
			expect(lim.consume(mockWs({ ip: '3.3.3.3', org: 'a' })).allowed).toBe(false);
			// reset drops the tenant's shared bucket entirely: the full
			// allowance returns.
			lim.reset('ignored-key', 'a');
			expect(lim.consume(mockWs({ ip: '4.4.4.4', org: 'a' })).allowed).toBe(true);
		});

		it("admin ops under budget:'tenant' refuse a call with no tenant id, in admin wording", () => {
			const lim = createRateLimit({ points: 1, interval: 60000, budget: 'tenant' });
			for (const call of [() => lim.reset('k'), () => lim.ban('k', 1000), () => lim.unban('k')]) {
				let message = '';
				try { call(); } catch (err) { message = /** @type {Error} */ (err).message; }
				expect(message).toContain('tenantId argument');
				// The consume path's connection wording would misdirect an
				// admin caller toward the attribution hook.
				expect(message).not.toContain('this one has none');
			}
		});
	});

	describe('consume - basic token bucket', () => {
		it('first consume is allowed and decrements remaining', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			const result = limiter.consume(ws);

			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(4);
			expect(result.resetMs).toBeGreaterThan(0);
		});

		it('consuming all points succeeds', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			for (let i = 0; i < 5; i++) {
				expect(limiter.consume(ws).allowed).toBe(true);
			}
			expect(limiter.consume(ws).remaining).toBe(0);
		});

		it('exceeding points is rejected', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			for (let i = 0; i < 5; i++) limiter.consume(ws);

			const result = limiter.consume(ws);
			expect(result.allowed).toBe(false);
		});

		it('custom cost deducts multiple points', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			const result = limiter.consume(ws, 3);

			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(2);
		});

		it('cost exceeding remaining is rejected without deducting', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			limiter.consume(ws, 4); // 1 left

			const result = limiter.consume(ws, 2);
			expect(result.allowed).toBe(false);
		});

		it('throws on negative cost', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			expect(() => limiter.consume(ws, -1)).toThrow('non-negative finite number');
		});

		it('throws on NaN cost', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			expect(() => limiter.consume(ws, NaN)).toThrow('non-negative finite number');
		});

		it('throws on Infinity cost', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			expect(() => limiter.consume(ws, Infinity)).toThrow('non-negative finite number');
		});

		it('allows zero cost (no-op consume)', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			const result = limiter.consume(ws, 0);
			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(5);
		});
	});

	describe('consume - refill', () => {
		it('refills after interval passes', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);

			// Exhaust
			for (let i = 0; i < 5; i++) limiter.consume(ws);
			expect(limiter.consume(ws).allowed).toBe(false);

			// Advance past interval
			Date.now.mockReturnValue(now + 1001);
			const result = limiter.consume(ws);
			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(4);
		});

		it('partial interval does not refill', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);

			for (let i = 0; i < 5; i++) limiter.consume(ws);

			Date.now.mockReturnValue(now + 500);
			expect(limiter.consume(ws).allowed).toBe(false);
		});
	});

	describe('windows on a stored clock that steps every 999 ms', () => {
		let exact = 0;
		let exactReads = 0;
		beforeEach(() => {
			exactReads = 0;
			setRuntimeEnv({
				clock: {
					now: () => Math.floor(exact / 999) * 999,
					monotonic: () => exact,
					wallEpoch: () => { exactReads++; return exact; }
				}
			});
		});

		/** Send a message every `gap` ms and return the results. */
		function send(options, gap, ms) {
			const rl = createRateLimit(options);
			const ws = mockWs({ ip: '1.2.3.4' });
			const results = [];
			const start = 1_000_500;
			for (exact = start; exact < start + ms; exact += gap) results.push(rl.consume(ws));
			return results;
		}

		it.each([
			[{ points: 10, interval: 1000, blockDuration: 30_000 }, 8],
			[{ points: 5, interval: 500 }, 8],
			[{ points: 5, interval: 500, blockDuration: 30_000 }, 8],
			[{ points: 10, interval: 1500 }, 6]
		])('%o never refuses %i messages per second', (options, rate) => {
			expect(send(options, 1000 / rate, 60_000).filter((r) => !r.allowed)).toEqual([]);
		});

		it.each([
			[{ points: 10, interval: 1000 }, 300],
			[{ points: 5, interval: 500 }, 300],
			[{ points: 20, interval: 5000 }, 120]
		])('%o lets a flood have its points per interval, with resetMs inside the interval', (options, allowed) => {
			const results = send(options, 1, 30_000);
			expect(results.filter((r) => r.allowed)).toHaveLength(allowed);
			expect(results.filter((r) => !(r.resetMs > 0 && r.resetMs <= options.interval))).toEqual([]);
		});

		it('reads the exact clock when a window starts and for a refusal near its end, not otherwise', () => {
			const rl = createRateLimit({ points: 2, interval: 10_000 });
			const ws = mockWs({ ip: '1.2.3.4' });
			const reads = (at) => {
				exact = at;
				exactReads = 0;
				const { allowed, resetMs } = rl.consume(ws);
				return [allowed, resetMs, exactReads];
			};
			expect(reads(999_500)).toEqual([true, 10_000, 1]);
			expect(reads(1_000_100)).toEqual([true, 9_501, 0]);
			expect(reads(1_001_000)).toEqual([false, 8_502, 0]);
			expect(reads(1_009_400)).toEqual([false, 100, 1]);
			expect(reads(1_009_500)).toEqual([true, 10_000, 1]);
		});
	});

	describe('consume - auto-ban', () => {
		it('bans when points exhausted and blockDuration set', () => {
			const rl = createRateLimit({ points: 2, interval: 1000, blockDuration: 5000 });
			const ws = mockWs({ ip: '1.2.3.4' });
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);

			rl.consume(ws);
			rl.consume(ws);
			const result = rl.consume(ws);

			expect(result.allowed).toBe(false);
			expect(result.resetMs).toBe(5000);
		});

		it('ban expires after blockDuration', () => {
			const rl = createRateLimit({ points: 2, interval: 1000, blockDuration: 5000 });
			const ws = mockWs({ ip: '1.2.3.4' });
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);

			rl.consume(ws);
			rl.consume(ws);
			rl.consume(ws); // triggers ban

			Date.now.mockReturnValue(now + 5001);
			const result = rl.consume(ws);
			expect(result.allowed).toBe(true);
		});

		it('during ban, resetMs reflects ban expiry', () => {
			const rl = createRateLimit({ points: 1, interval: 1000, blockDuration: 3000 });
			const ws = mockWs({ ip: '1.2.3.4' });
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);

			rl.consume(ws);
			rl.consume(ws); // triggers ban

			Date.now.mockReturnValue(now + 1000);
			const result = rl.consume(ws);
			expect(result.allowed).toBe(false);
			expect(result.resetMs).toBe(2000);
		});
	});

	describe('ban timing on the exact clock', () => {
		// The production cached clock steps about once a second. Model it as
		// the exact time floored to the second, so a ban placed or checked
		// between steps shows whether it is timed on the step or on the
		// exact time.
		let exact = 0;
		let exactReads = 0;
		beforeEach(() => {
			exactReads = 0;
			setRuntimeEnv({
				clock: {
					now: () => Math.floor(exact / 1000) * 1000,
					monotonic: () => exact,
					wallEpoch: () => { exactReads++; return exact; }
				}
			});
		});

		it('refuses a call far from the end of a ban without reading the exact clock', () => {
			const rl = createRateLimit({ points: 1, interval: 100_000, blockDuration: 10_000 });
			const ws = mockWs({ ip: '1.2.3.4' });
			exact = 10_900;
			rl.consume(ws);
			rl.consume(ws); // banned until 20_900
			exactReads = 0;
			exact = 12_900; // cached 12_000
			const far = rl.consume(ws);
			expect(far).toEqual({ allowed: false, remaining: 0, resetMs: 8_900 });
			expect(exactReads, 'far from the end the cached clock decides').toBe(0);
			exact = 19_300; // cached 19_000: inside the last two seconds
			expect(rl.consume(ws).resetMs, 'exact near the end').toBe(1_600);
			expect(exactReads).toBe(1);
		});

		it('the cleanup sweep frees a bucket whose ban ended by the exact clock', () => {
			const evicted = [];
			const rl = createRateLimit({ points: 5, interval: 1000, maxBuckets: 1001, onEvict: (e) => evicted.push(e) });
			exact = 10_900;
			for (let i = 0; i < 1000; i++) rl.ban('long' + i, 1e9);
			rl.ban('short', 500); // ends at 11_400 exact
			exact = 11_500; // cached 11_000 still sees it in force
			rl.consume(mockWs({ ip: 'newcomer' }));
			expect(evicted, 'the sweep made room, so nothing was evicted').toEqual([]);
		});

		it('eviction treats a ban that ended by the exact clock as unbanned', () => {
			const evicted = [];
			const rl = createRateLimit({ points: 5, interval: 1000, maxBuckets: 2, onEvict: (e) => evicted.push(e) });
			exact = 10_900;
			rl.ban('ended', 500); // ends at 11_400 exact
			const busy = mockWs({ ip: 'busy' });
			for (let i = 0; i < 5; i++) rl.consume(busy);
			exact = 11_500; // cached 11_000 still sees the ban in force
			rl.consume(mockWs({ ip: 'newcomer' }));
			expect(evicted).toEqual([{ key: 'ended', banned: false }]);
		});

		it('a ban placed late in a cached second runs its full blockDuration', () => {
			const rl = createRateLimit({ points: 1, interval: 100_000, blockDuration: 1500 });
			const ws = mockWs({ ip: '1.2.3.4' });
			exact = 10_900;
			expect(rl.consume(ws).allowed).toBe(true);
			const banned = rl.consume(ws);
			expect(banned.allowed).toBe(false);
			expect(banned.resetMs).toBe(1500);

			// 1200 ms in: the cached clock reads 12_000, already past a ban
			// stamped from the step (10_000 + 1500), but the ban owes 300 ms more.
			exact = 12_100;
			const mid = rl.consume(ws);
			expect(mid.allowed).toBe(false);
			expect(mid.resetMs).toBe(300);

			exact = 12_399;
			expect(rl.consume(ws).allowed).toBe(false);
		});

		it('a ban ends at exactly blockDuration even while the cached clock lags', () => {
			const rl = createRateLimit({ points: 1, interval: 100, blockDuration: 1500 });
			const ws = mockWs({ ip: '1.2.3.4' });
			exact = 10_000;
			rl.consume(ws);
			expect(rl.consume(ws).allowed).toBe(false);

			// 1500 ms on, the cached clock still reads 11_000.
			exact = 11_500;
			const after = rl.consume(ws);
			expect(after.allowed).toBe(true);
		});

		it('a manual ban is timed on the exact clock too', () => {
			const rl = createRateLimit({ points: 5, interval: 100 });
			const ws = mockWs({ ip: '9.9.9.9' });
			exact = 20_700;
			rl.ban('9.9.9.9', 800);
			exact = 21_400;
			const mid = rl.consume(ws);
			expect(mid.allowed).toBe(false);
			expect(mid.resetMs).toBe(100);
			exact = 21_500;
			expect(rl.consume(ws).allowed).toBe(true);
		});
	});

	describe('keyBy modes', () => {
		it('ip mode: same IP shares bucket', () => {
			const ws1 = mockWs({ ip: '1.2.3.4' });
			const ws2 = mockWs({ ip: '1.2.3.4' });

			limiter.consume(ws1, 3);
			const result = limiter.consume(ws2, 1);
			expect(result.remaining).toBe(1);
		});

		it('ip mode: different IPs get separate buckets', () => {
			const ws1 = mockWs({ ip: '1.2.3.4' });
			const ws2 = mockWs({ ip: '5.6.7.8' });

			limiter.consume(ws1, 5);
			expect(limiter.consume(ws1).allowed).toBe(false);
			expect(limiter.consume(ws2).allowed).toBe(true);
		});

		it('ip mode: falls back to remoteAddress', () => {
			const ws1 = mockWs({ remoteAddress: '10.0.0.1' });
			const ws2 = mockWs({ remoteAddress: '10.0.0.1' });

			limiter.consume(ws1, 4);
			expect(limiter.consume(ws2).remaining).toBe(0);
		});

		it('connection mode: each ws gets its own bucket', () => {
			const rl = createRateLimit({ points: 3, interval: 1000, keyBy: 'connection' });
			const ws1 = mockWs({});
			const ws2 = mockWs({});

			rl.consume(ws1, 3);
			expect(rl.consume(ws1).allowed).toBe(false);
			expect(rl.consume(ws2).allowed).toBe(true);
		});

		it('custom function: uses return value as key', () => {
			const rl = createRateLimit({
				points: 3,
				interval: 1000,
				keyBy: (ws) => ws.getUserData().room
			});
			const ws1 = mockWs({ room: 'A' });
			const ws2 = mockWs({ room: 'A' });
			const ws3 = mockWs({ room: 'B' });

			rl.consume(ws1, 3);
			expect(rl.consume(ws2).allowed).toBe(false); // same room
			expect(rl.consume(ws3).allowed).toBe(true);  // different room
		});

		it('ip mode: unknown userData returns "unknown"', () => {
			const ws = { getUserData: () => null };
			const result = limiter.consume(ws);
			expect(result.allowed).toBe(true);
		});
	});

	describe('reset / ban / unban / clear', () => {
		it('reset clears a key bucket', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			for (let i = 0; i < 5; i++) limiter.consume(ws);
			expect(limiter.consume(ws).allowed).toBe(false);

			limiter.reset('1.2.3.4');
			const result = limiter.consume(ws);
			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(4); // 5 points, consumed 1
		});

		it('ban makes consume return false', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			limiter.ban('1.2.3.4', 5000);

			const result = limiter.consume(ws);
			expect(result.allowed).toBe(false);
			expect(result.resetMs).toBeGreaterThan(0);
		});

		it('ban defaults to blockDuration, then 60s', () => {
			const rl = createRateLimit({ points: 5, interval: 1000, blockDuration: 2000 });
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);

			rl.ban('key1');
			const ws = mockWs({ ip: 'key1' });
			const result = rl.consume(ws);
			expect(result.resetMs).toBe(2000);

			// Without blockDuration, defaults to 60s
			limiter.ban('key2');
			const ws2 = mockWs({ ip: 'key2' });
			const result2 = limiter.consume(ws2);
			expect(result2.resetMs).toBeLessThanOrEqual(60000);
		});

		it('unban allows consume again', () => {
			const ws = mockWs({ ip: '1.2.3.4' });
			// Consume once to create a bucket with tokens, then ban
			limiter.consume(ws); // 4 remaining
			limiter.ban('1.2.3.4', 60000);
			expect(limiter.consume(ws).allowed).toBe(false);

			limiter.unban('1.2.3.4');
			expect(limiter.consume(ws).allowed).toBe(true); // 3 remaining
		});

		it('operations on unknown keys are safe', () => {
			expect(() => limiter.reset('nope')).not.toThrow();
			expect(() => limiter.ban('nope')).not.toThrow();
			expect(() => limiter.unban('nope')).not.toThrow();
		});

		it('clear resets all state', () => {
			const ws1 = mockWs({ ip: '1.2.3.4' });
			const ws2 = mockWs({ ip: '5.6.7.8' });
			limiter.consume(ws1, 5);
			limiter.consume(ws2, 5);

			limiter.clear();

			const r1 = limiter.consume(ws1);
			expect(r1.allowed).toBe(true);
			expect(r1.remaining).toBe(4); // fresh bucket: 5 - 1
			expect(limiter.consume(ws2).allowed).toBe(true);
		});
	});

	describe('unban', () => {
		it('unbans a previously banned key', () => {
			const rl = createRateLimit({ points: 1, interval: 1000 });
			const ws = mockWs({ remoteAddress: '1.2.3.4' });
			rl.ban('1.2.3.4', 5000);
			expect(rl.consume(ws).allowed).toBe(false);
			rl.unban('1.2.3.4');
			rl.reset('1.2.3.4');
			expect(rl.consume(ws).allowed).toBe(true);
		});

		it('unban on non-existent key is a no-op', () => {
			expect(() => limiter.unban('never-seen')).not.toThrow();
		});
	});

	describe('keyBy ip fallback', () => {
		it('uses remoteAddress from userData', () => {
			const rl = createRateLimit({ points: 1, interval: 1000, keyBy: 'ip' });
			const ws = mockWs({ remoteAddress: '10.0.0.1' });
			rl.consume(ws);
			const r = rl.consume(ws);
			expect(r.allowed).toBe(false);
		});

		it('falls back to ip field', () => {
			const rl = createRateLimit({ points: 1, interval: 1000, keyBy: 'ip' });
			const ws = mockWs({ ip: '10.0.0.2' });
			rl.consume(ws);
			expect(rl.consume(ws).allowed).toBe(false);
		});

		it('falls back to address field', () => {
			const rl = createRateLimit({ points: 1, interval: 1000, keyBy: 'ip' });
			const ws = mockWs({ address: '10.0.0.3' });
			rl.consume(ws);
			expect(rl.consume(ws).allowed).toBe(false);
		});

		it('returns unknown when getUserData returns null', () => {
			const rl = createRateLimit({ points: 1, interval: 1000, keyBy: 'ip' });
			const ws = { getUserData: () => null };
			rl.consume(ws);
			expect(rl.consume(ws).allowed).toBe(false);
		});

		it('returns unknown when ws has no getUserData', () => {
			const rl = createRateLimit({ points: 1, interval: 1000, keyBy: 'ip' });
			const ws = {};
			rl.consume(ws);
			expect(rl.consume(ws).allowed).toBe(false);
		});
	});

	describe('keyBy connection', () => {
		it('assigns unique keys per connection', () => {
			const rl = createRateLimit({ points: 1, interval: 1000, keyBy: 'connection' });
			const ws1 = mockWs();
			const ws2 = mockWs();
			rl.consume(ws1);
			rl.consume(ws2);
			// Each ws gets its own bucket, so second consume on each should fail
			expect(rl.consume(ws1).allowed).toBe(false);
			expect(rl.consume(ws2).allowed).toBe(false);
		});

		it('reuses same key for same connection', () => {
			const rl = createRateLimit({ points: 2, interval: 1000, keyBy: 'connection' });
			const ws = mockWs();
			rl.consume(ws);
			const r = rl.consume(ws);
			expect(r.remaining).toBe(0);
		});
	});

	describe('lazy cleanup', () => {
		it('removes expired entries when map exceeds threshold', () => {
			const rl = createRateLimit({ points: 1, interval: 100, keyBy: (ws) => ws.getUserData().id });
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);

			// Create 1001 entries
			for (let i = 0; i < 1001; i++) {
				rl.consume(mockWs({ id: String(i) }));
			}

			// Advance past interval so all are expired
			Date.now.mockReturnValue(now + 200);

			// Next consume triggers cleanup
			rl.consume(mockWs({ id: 'trigger' }));

			// Verify by checking that old keys got fresh buckets
			const result = rl.consume(mockWs({ id: '0' }));
			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(0); // 1 point, just consumed
		});
	});

	describe('maxBuckets cap', () => {
		it('rejects invalid maxBuckets', () => {
			expect(() => createRateLimit({ points: 1, interval: 1000, maxBuckets: 0 }))
				.toThrow('maxBuckets must be a positive integer');
			expect(() => createRateLimit({ points: 1, interval: 1000, maxBuckets: -1 }))
				.toThrow('maxBuckets must be a positive integer');
			expect(() => createRateLimit({ points: 1, interval: 1000, maxBuckets: 1.5 }))
				.toThrow('maxBuckets must be a positive integer');
		});

		it('rejects invalid evictionSample', () => {
			expect(() => createRateLimit({ points: 1, interval: 1000, evictionSample: 0 }))
				.toThrow('evictionSample must be a positive integer');
			expect(() => createRateLimit({ points: 1, interval: 1000, evictionSample: 2.5 }))
				.toThrow('evictionSample must be a positive integer');
		});

		it('rejects a non-function onEvict', () => {
			expect(() => createRateLimit({ points: 1, interval: 1000, onEvict: 'nope' }))
				.toThrow('onEvict must be a function');
		});

		it('reports the evicted key, and ties fall to the earliest sampled entry', () => {
			// Tiny cap to make the saturation path testable in unit time.
			const evicted = [];
			const rl = createRateLimit({
				points: 1,
				interval: 60_000,
				maxBuckets: 2,
				onEvict: (e) => evicted.push(e)
			});

			// Pin Date.now so the lazy expired-entry sweep does not free
			// any slots: every bucket is unexpired.
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			rl.consume(mockWs({ ip: 'a' }));
			rl.consume(mockWs({ ip: 'b' }));
			// At cap, and both candidates are equally active, so the earliest
			// one sampled loses.
			rl.consume(mockWs({ ip: 'c' }));

			expect(evicted).toEqual([{ key: 'a', banned: false }]);

			// 'b' is untouched: still at its post-consume state (allowed: false,
			// because its single point was already drained).
			expect(rl.consume(mockWs({ ip: 'b' })).allowed).toBe(false);
		});

		it('evicts an unbanned bucket rather than a banned one, so key churn cannot clear a ban', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 2,
				interval: 1000,
				blockDuration: 30_000,
				maxBuckets: 2,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// 'a' exhausts its allowance and earns a 30 s ban.
			const wsA = mockWs({ ip: 'a' });
			rl.consume(wsA);
			rl.consume(wsA);
			expect(rl.consume(wsA).resetMs).toBe(30_000);

			// 'b' fills the map to the cap. It is deliberately made both busier than
			// the banned key and the only one still inside its window, so neither the
			// activity nor the expiry preference can be what saves 'a' here.
			const wsB = mockWs({ ip: 'b' });
			rl.consume(wsB);
			rl.consume(wsB);
			Date.now.mockReturnValue(2100);
			rl.consume(wsB);
			rl.consume(wsB);

			// A third identity forces an eviction.
			rl.consume(mockWs({ ip: 'c' }));

			expect(evicted).toEqual([{ key: 'b', banned: false }]);

			// 'a' is still serving its ban, with the time it had left.
			const aAgain = rl.consume(wsA);
			expect(aAgain.allowed).toBe(false);
			expect(aAgain.resetMs).toBe(28_900);
		});

		it('does not prefer a banned bucket even when it is the least active one', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 1,
				interval: 60_000,
				maxBuckets: 2,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// A ban placed on a key that has never sent a message: nothing in the map
			// is less active, so only its ban keeps it out of the victim pool.
			rl.ban('a', 30_000);
			rl.consume(mockWs({ ip: 'b' }));
			rl.consume(mockWs({ ip: 'c' }));

			expect(evicted).toEqual([{ key: 'b', banned: false }]);
			expect(rl.consume(mockWs({ ip: 'a' })).resetMs).toBe(30_000);
		});

		it('evicts the most recently placed ban only when every sampled candidate is banned, and flags it', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 1,
				interval: 60_000,
				maxBuckets: 2,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			rl.ban('a', 30_000);
			rl.ban('b', 60_000);
			rl.consume(mockWs({ ip: 'c' }));

			// Nothing unbanned to take, so the bound wins - and the lost enforcement
			// is reported rather than silent. The ban that goes is the one placed
			// last, so a key that keeps earning fresh bans can only ever evict its
			// own. Both were placed in the same millisecond here, which is exactly
			// the case a timestamp comparison could not have decided at all.
			expect(evicted).toEqual([{ key: 'b', banned: true }]);

			// The ban that was already in the map is untouched.
			expect(rl.consume(mockWs({ ip: 'a' })).resetMs).toBe(30_000);
		});

		it('does not let churning identities that get banned themselves clear an older ban', () => {
			// A cap below the default evictionSample of 16, so the sampling loop
			// wraps and every eviction sees the whole map: the exhaustive regime,
			// where sample-max and map-max are the same entry. The sampled regime
			// - a cap far above the sample, which is the shipped default shape -
			// is covered by the three tests below.
			const evicted = [];
			const rl = createRateLimit({
				points: 2,
				interval: 1000,
				blockDuration: 60_000,
				maxBuckets: 8,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// 'a' spends its allowance and earns a sixty-second ban.
			const wsA = mockWs({ ip: 'a' });
			for (let i = 0; i < 3; i++) rl.consume(wsA);
			expect(rl.consume(wsA).allowed).toBe(false);

			// Forty throwaway identities, each spending the three messages it takes
			// to auto-ban itself. That fills the map with bans, so every eviction
			// candidate is banned and the last-resort rule is the only thing between
			// 'a' and a fresh allowance. Picking the soonest-expiring ban there would
			// hand the flood precisely the oldest ban in the map, which is 'a'.
			for (let i = 0; i < 40; i++) {
				Date.now.mockReturnValue(1001 + i);
				const ws = mockWs({ ip: 'churn-' + i });
				for (let j = 0; j < 3; j++) rl.consume(ws);
			}

			expect(evicted.some((e) => e.key === 'a')).toBe(false);
			// The map really did saturate with bans, so the last-resort rule ran.
			expect(evicted.some((e) => e.banned)).toBe(true);

			// 'a' is still serving the ban it earned, with the time it had left.
			const after = rl.consume(wsA);
			expect(after.allowed).toBe(false);
			expect(after.resetMs).toBe(61_000 - 1040);
		});

		it('leaves a ban alone under churn that stays under the limit, at a cap far above the sample', () => {
			// maxBuckets four times the default evictionSample of 16: every
			// eviction now walks a WINDOW of the map, which is the regime the
			// shipped defaults (1_000_000 / 16) always run in.
			const evicted = [];
			const rl = createRateLimit({
				points: 2,
				interval: 1000,
				blockDuration: 60_000,
				maxBuckets: 64,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// 'a' is banned and then says nothing, so by 3500 it has drawn nothing
			// across both scored windows and its own window has elapsed: the ideal
			// victim on every count except the ban, and the first entry the cursor
			// walks. Only the ban keeps it out of the pool.
			rl.ban('a', 60_000);
			Date.now.mockReturnValue(3500);

			// Four hundred one-shot identities, none of which exhausts itself, so
			// every sample has unbanned entries to take.
			for (let i = 0; i < 400; i++) {
				Date.now.mockReturnValue(3500 + i);
				rl.consume(mockWs({ ip: 'churn-' + i }));
			}

			expect(evicted.some((e) => e.banned)).toBe(false);
			expect(evicted.some((e) => e.key === 'a')).toBe(false);
			const after = rl.consume(mockWs({ ip: 'a' }));
			expect(after.allowed).toBe(false);
			expect(after.resetMs).toBe(61_000 - 3899);
		});

		it('cannot clear the oldest ban in the map by churning bans, at a cap far above the sample', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 2,
				interval: 1000,
				blockDuration: 60_000,
				maxBuckets: 64,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// 'a' is banned before anything else, so it holds the oldest ban in
			// the map for the whole run.
			const wsA = mockWs({ ip: 'a' });
			for (let i = 0; i < 3; i++) rl.consume(wsA);
			expect(rl.consume(wsA).allowed).toBe(false);

			// Four hundred throwaway identities, each spending the three messages
			// it takes to auto-ban itself: the map saturates with bans, so the
			// last-resort rule runs on a sample of nothing but bans - and it can
			// never pick the one placed before all of them.
			for (let i = 0; i < 400; i++) {
				Date.now.mockReturnValue(1001 + i);
				const ws = mockWs({ ip: 'churn-' + i });
				for (let j = 0; j < 3; j++) rl.consume(ws);
			}

			// The last-resort rule really did run, many times over.
			expect(evicted.filter((e) => e.banned).length).toBeGreaterThan(100);
			expect(evicted.some((e) => e.key === 'a')).toBe(false);

			const after = rl.consume(wsA);
			expect(after.allowed).toBe(false);
			expect(after.resetMs).toBe(61_000 - 1400);
		});

		it('can still lose a ban placed after the map filled with bans - the documented residual', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 2,
				interval: 1000,
				blockDuration: 60_000,
				maxBuckets: 64,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// A map's worth of bans placed BEFORE the victim's, so the victim is
			// no longer the oldest ban and the sample-local rule is all that is
			// left. Under an exhaustive scan this could not happen (there is
			// always a newer ban in the map than 'a'), so it is also the proof
			// that eviction really samples rather than walking everything.
			for (let i = 0; i < 64; i++) {
				Date.now.mockReturnValue(1000 + i);
				const ws = mockWs({ ip: 'pre-' + i });
				for (let j = 0; j < 3; j++) rl.consume(ws);
			}

			Date.now.mockReturnValue(2000);
			const wsA = mockWs({ ip: 'a' });
			for (let i = 0; i < 3; i++) rl.consume(wsA);
			expect(rl.consume(wsA).allowed).toBe(false);

			for (let i = 0; i < 400; i++) {
				Date.now.mockReturnValue(2001 + i);
				const ws = mockWs({ ip: 'churn-' + i });
				for (let j = 0; j < 3; j++) rl.consume(ws);
			}

			// Enforcement was lost, and it was REPORTED - which is what onEvict
			// with banned:true exists for and what sizing maxBuckets above the
			// bans in flight prevents.
			expect(evicted).toContainEqual({ key: 'a', banned: true });
			const after = rl.consume(wsA);
			expect(after.allowed).toBe(true);
			expect(after.resetMs).toBe(1000);
		});

		it('holds ban() to the same cap as consume()', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 1,
				interval: 60_000,
				maxBuckets: 1,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			rl.ban('a', 30_000);
			rl.ban('b', 30_000);

			// The insert made room instead of growing the map past the cap, and the
			// ban it was asked to record is in place.
			expect(evicted).toEqual([{ key: 'a', banned: true }]);
			expect(rl.consume(mockWs({ ip: 'b' })).allowed).toBe(false);
		});

		it('evicts the least active bucket, not the oldest', () => {
			const rl = createRateLimit({ points: 10, interval: 60_000, maxBuckets: 2 });
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			const wsA = mockWs({ ip: 'a' });
			for (let i = 0; i < 5; i++) rl.consume(wsA);
			rl.consume(mockWs({ ip: 'b' }));

			// 'a' is the oldest entry but has seen five messages to 'b's one.
			rl.consume(mockWs({ ip: 'c' }));

			// 'a' kept its drawn-down window: 10 points, 5 consumed, 1 more now.
			expect(rl.consume(wsA).remaining).toBe(4);
			// 'b' was the victim, so it comes back as a fresh bucket.
			expect(rl.consume(mockWs({ ip: 'b' })).remaining).toBe(9);
		});

		it('breaks a tie towards the bucket whose window has already elapsed', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 10,
				interval: 1000,
				maxBuckets: 2,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// 'a' is inserted first and so is sampled first: only the tiebreak can
			// send this eviction to 'b'.
			const wsA = mockWs({ ip: 'a' });
			const wsB = mockWs({ ip: 'b' });
			rl.consume(wsA);
			rl.consume(wsB);
			rl.consume(wsB);

			// 'a' refills at 2000 and draws again, so it carries one point from the
			// window that just ended and one from the current one - the same two
			// that 'b' drew.
			Date.now.mockReturnValue(2000);
			rl.consume(wsA);

			// At 2600 'b' has been sitting on an elapsed window since 2000 while 'a'
			// runs to 3000. Equal activity, so the one that would have refilled on
			// its next message anyway is the one dropped.
			Date.now.mockReturnValue(2600);
			rl.consume(mockWs({ ip: 'c' }));
			expect(evicted).toEqual([{ key: 'b', banned: false }]);

			// 'a' is intact: still inside its window with one point spent.
			expect(rl.consume(wsA).remaining).toBe(8);
		});

		it('prefers the bucket idle longest, and dropping it costs its owner nothing', () => {
			const evicted = [];
			const capped = createRateLimit({
				points: 10,
				interval: 1000,
				maxBuckets: 2,
				onEvict: (e) => evicted.push(e)
			});
			// The same traffic against a limiter that never reaches its cap, as the
			// control for what eviction cost.
			const roomy = createRateLimit({ points: 10, interval: 1000, maxBuckets: 100 });
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			const wsIdle = mockWs({ ip: 'idle' });
			const wsLive = mockWs({ ip: 'live' });
			for (let i = 0; i < 8; i++) {
				capped.consume(wsIdle);
				roomy.consume(wsIdle);
			}

			// Three windows later 'idle' has said nothing since, so it has drawn
			// nothing in either of the two windows the score spans - it goes, even
			// though it was by far the busier of the two when it was awake. A
			// lifetime counter would have made it the harder one to evict the
			// longer it stayed silent.
			Date.now.mockReturnValue(5000);
			capped.consume(wsLive);
			roomy.consume(wsLive);
			capped.consume(mockWs({ ip: 'new' }));
			roomy.consume(mockWs({ ip: 'new' }));
			expect(evicted).toEqual([{ key: 'idle', banned: false }]);

			// And it cost 'idle' nothing at all: the limiter that kept the bucket
			// and the limiter that dropped it answer identically, because a bucket
			// whose window elapsed refills to full on the next message either way.
			expect(capped.consume(wsIdle)).toEqual(roomy.consume(wsIdle));
			expect(capped.consume(wsIdle)).toEqual(roomy.consume(wsIdle));
		});

		it('keeps a resident key through sustained identity churn', () => {
			const rl = createRateLimit({ points: 100, interval: 60_000, maxBuckets: 4 });
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			const resident = mockWs({ ip: 'resident' });
			for (let i = 0; i < 20; i++) rl.consume(resident);

			// Two hundred one-shot identities against a four-entry map: every one
			// of them forces an eviction, and none of them may cost the resident
			// client its window.
			for (let i = 0; i < 200; i++) rl.consume(mockWs({ ip: 'churn-' + i }));

			expect(rl.consume(resident).remaining).toBe(79);
		});

		it('keeps a resident key that messages more slowly than one window', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 10,
				interval: 1000,
				maxBuckets: 4,
				onEvict: (e) => evicted.push(e)
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			// A client sending a burst every couple of seconds against a one-second
			// window: its window is elapsed most of the time, and that alone must
			// not make it the preferred victim, or the anti-churn property would
			// hold for nobody but clients faster than the window.
			const resident = mockWs({ ip: 'resident' });
			for (let i = 0; i < 9; i++) rl.consume(resident);

			Date.now.mockReturnValue(2500);
			for (let i = 0; i < 30; i++) rl.consume(mockWs({ ip: 'churn-' + i }));
			expect(evicted.some((e) => e.key === 'resident')).toBe(false);

			// And again once its draw has aged into the previous window.
			Date.now.mockReturnValue(2900);
			rl.consume(resident);
			for (let i = 30; i < 60; i++) rl.consume(mockWs({ ip: 'churn-' + i }));
			expect(evicted.some((e) => e.key === 'resident')).toBe(false);

			// Its allowance was never handed back either: nine drawn before the
			// churn, one after the refill.
			expect(rl.consume(resident).remaining).toBe(8);
		});

		it('an onEvict listener that throws cannot change what the call charged', () => {
			const rl = createRateLimit({
				points: 5,
				interval: 60_000,
				maxBuckets: 2,
				onEvict: () => {
					throw new Error('listener blew up');
				}
			});
			vi.spyOn(Date, 'now').mockReturnValue(1000);

			rl.consume(mockWs({ ip: 'a' }));
			rl.consume(mockWs({ ip: 'b' }));

			// The insert that trips the cap. The listener throws through to the
			// caller, but only once the call has decided and taken its point - a
			// broken logger must not be a way to send a free message.
			const wsC = mockWs({ ip: 'c' });
			expect(() => rl.consume(wsC)).toThrow('listener blew up');
			expect(rl.consume(wsC).remaining).toBe(3);

			// The map is whole: exactly one entry went, and 'b' kept its state.
			expect(rl.consume(mockWs({ ip: 'b' })).remaining).toBe(3);
		});
	});

	describe('bucket names keep every kind of key apart', () => {
		const NUL = '\u0000';

		it('keeps a string key that spells a minted name out of the keyless bucket', () => {
			let next;
			const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => next });
			next = undefined;
			expect(rl.consume(mockWs()).allowed).toBe(true);
			for (const spelled of [NUL, NUL + 'no-key', NUL + NUL, NUL + 'conn:1', NUL + NUL + 'conn:1', NUL + NUL + NUL]) {
				next = spelled;
				expect(rl.consume(mockWs()).allowed, JSON.stringify(spelled)).toBe(true);
			}
			next = null;
			expect(rl.consume(mockWs()).allowed, 'null is still the keyless bucket').toBe(false);
		});

		it('keeps an unscoped key with a NUL out of a tenant-scoped bucket', () => {
			const rl = createRateLimit({
				points: 1,
				interval: 60_000,
				keyBy: (ws) => ws.getUserData().key,
				tenant: (ws) => ws.getUserData().tenant
			});
			expect(rl.consume(mockWs({ tenant: 'acme', key: 'victim' })).allowed).toBe(true);
			// An unattributed caller whose key reads like acme's 'victim' gets its own bucket.
			expect(rl.consume(mockWs({ tenant: null, key: 'acme' + NUL + 'victim' })).allowed).toBe(true);
			expect(rl.consume(mockWs({ tenant: null, key: 'acme' + NUL + 'victim' })).allowed).toBe(false);
			// So does one spelling the scoped name itself.
			expect(rl.consume(mockWs({ tenant: null, key: NUL + 'acme' + NUL + 'victim' })).allowed).toBe(true);
			// acme's victim still has its own bucket: reset it and it serves again.
			rl.reset('victim', 'acme');
			expect(rl.consume(mockWs({ tenant: 'acme', key: 'victim' })).allowed).toBe(true);
			expect(rl.consume(mockWs({ tenant: 'acme', key: 'victim' })).allowed).toBe(false);
		});

		it('keeps an ip-keyed address with a NUL out of a tenant-scoped bucket', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000, tenant: (ws) => ws.getUserData().tenant });
			expect(rl.consume(mockWs({ tenant: 'acme', remoteAddress: '10.0.0.1' })).allowed).toBe(true);
			expect(rl.consume(mockWs({ tenant: null, remoteAddress: 'acme' + NUL + '10.0.0.1' })).allowed).toBe(true);
		});

		it('keeps an ip-keyed address with a NUL out of an attributed tenant bucket', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000 });
			expect(rl.consume(attributedWs({ remoteAddress: '10.0.0.1' }, { tenantId: 'acme' })).allowed).toBe(true);
			// An upgrade hook may set remoteAddress itself; an unattributed one spelling acme's name stays apart.
			expect(rl.consume(attributedWs({ remoteAddress: 'acme' + NUL + '10.0.0.1' }, null)).allowed).toBe(true);
			expect(rl.consume(attributedWs({ remoteAddress: '10.0.0.1' }, { tenantId: 'acme' })).allowed).toBe(false);
		});

		it('still gives each connection its own bucket', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: 'connection' });
			const a = mockWs({});
			const b = mockWs({});
			expect(rl.consume(a).allowed).toBe(true);
			expect(rl.consume(a).allowed).toBe(false);
			expect(rl.consume(b).allowed).toBe(true);
		});

		it('reports bucket names to onEvict as stored', () => {
			const evicted = [];
			let next;
			let tenant = null;
			const rl = createRateLimit({ points: 5, interval: 60_000, keyBy: () => next, tenant: () => tenant, maxBuckets: 1, onEvict: (e) => evicted.push(e.key) });
			for (const [t, k] of [[null, undefined], [null, 'a' + NUL + 'b'], [null, NUL + 'x'], ['acme', 'u1'], ['acme', null], [null, 'last']]) {
				tenant = t;
				next = k;
				rl.consume(mockWs());
			}
			expect(evicted).toEqual([NUL, 'a' + NUL + 'b', NUL + NUL + NUL + 'x', NUL + 'acme' + NUL + 'u1', NUL + 'acme' + NUL + NUL]);
		});
	});

	describe('admin calls name a bucket the way consume does', () => {
		it('addresses the keyless bucket with null, and refuses undefined as a likely missing field', () => {
			let next;
			const rl = createRateLimit({ points: 3, interval: 60_000, keyBy: () => next });
			const keyless = () => rl.consume(mockWs()).allowed;
			expect(keyless()).toBe(true);
			expect(keyless()).toBe(true);
			rl.reset(null); // back to three
			expect(keyless()).toBe(true);
			rl.ban(null, 60_000); // two points left, refused by the ban alone
			expect(keyless()).toBe(false);
			rl.unban(null);
			expect(keyless()).toBe(true);
			for (const call of [() => rl.reset(undefined), () => rl.ban(undefined, 60_000), () => rl.unban(undefined)]) {
				expect(call).toThrow(/got no key \(undefined\), which is usually a missing field\. Pass null .*keyBy\(ws\) \?\? null/);
			}
			// The strings are ordinary keys, as in consume.
			rl.ban('null', 60_000);
			rl.ban('undefined', 60_000);
			expect(keyless()).toBe(true);
		});

		it('round-trips any keyBy result through ban, so a connection can be banned by its own key', () => {
			const NUL = String.fromCharCode(0);
			const keys = [undefined, 42, 7n, true, 'x', 'a' + NUL + 'b', NUL, NUL + 'x', NUL + NUL + 'conn:1'];
			for (const key of keys) {
				let next = key;
				const rl = createRateLimit({ points: 5, interval: 60_000, keyBy: () => next });
				expect(rl.consume(mockWs()).allowed).toBe(true);
				rl.ban(key ?? null, 60_000);
				expect(rl.consume(mockWs()).allowed, JSON.stringify(String(key))).toBe(false);
				// No other key reaches that bucket (null is undefined's bucket by design).
				for (const other of keys) {
					if (other === key) continue;
					next = other;
					expect(rl.consume(mockWs()).allowed, JSON.stringify(String(key)) + ' vs ' + JSON.stringify(String(other))).toBe(true);
				}
				next = key;
				rl.unban(key ?? null);
				expect(rl.consume(mockWs()).allowed, JSON.stringify(String(key))).toBe(true);
			}
		});

		it('keeps an admin key that spells a minted connection name away from that connection', () => {
			const NUL = String.fromCharCode(0);
			const evicted = [];
			const rl = createRateLimit({ points: 2, interval: 60_000, keyBy: 'connection', maxBuckets: 1, onEvict: (e) => evicted.push(e.key) });
			rl.ban(NUL + NUL + 'conn:1', 60_000);
			// Connection 1 is not banned: its first consume makes room by evicting the
			// only bucket, which the ban created under an escaped name.
			expect(rl.consume(mockWs({})).allowed).toBe(true);
			expect(evicted).toEqual([NUL + NUL + NUL + NUL + 'conn:1']);
		});

		it('round-trips a tenant-scoped connection through ban with its tenant id', () => {
			const NUL = String.fromCharCode(0);
			for (const key of [null, NUL + 'x', 'u1']) {
				const rl = createRateLimit({ points: 5, interval: 60_000, keyBy: () => key, tenant: (ws) => ws.getUserData().tenant });
				const acme = () => mockWs({ tenant: 'acme' });
				const unscoped = () => mockWs({ tenant: null });
				expect(rl.consume(acme()).allowed).toBe(true);
				rl.ban(key, 60_000, 'acme');
				expect(rl.consume(acme()).allowed, String(key)).toBe(false);
				expect(rl.consume(unscoped()).allowed, 'the unscoped bucket is apart').toBe(true);
				rl.unban(key, 'acme');
				expect(rl.consume(acme()).allowed, String(key)).toBe(true);
			}
		});

		it('keeps a NUL-leading address apart from a tenant-scoped one, on both scoping paths', () => {
			const NUL = String.fromCharCode(0);
			const spelled = NUL + 'acme' + NUL + '10.0.0.1';
			const attributed = createRateLimit({ points: 1, interval: 60_000 });
			expect(attributed.consume(attributedWs({ remoteAddress: '10.0.0.1' }, { tenantId: 'acme' })).allowed).toBe(true);
			expect(attributed.consume(attributedWs({ remoteAddress: spelled }, null)).allowed).toBe(true);
			const resolved = createRateLimit({ points: 1, interval: 60_000, tenant: (ws) => ws.getUserData().tenant });
			expect(resolved.consume(mockWs({ tenant: 'acme', remoteAddress: '10.0.0.1' })).allowed).toBe(true);
			expect(resolved.consume(mockWs({ tenant: null, remoteAddress: spelled })).allowed).toBe(true);
		});

		it('names connection and tenant-budget buckets as documented in onEvict', () => {
			const NUL = String.fromCharCode(0);
			const evicted = [];
			const byConn = createRateLimit({ points: 5, interval: 60_000, keyBy: 'connection', maxBuckets: 1, onEvict: (e) => evicted.push(e.key) });
			byConn.consume(mockWs({}));
			byConn.consume(mockWs({}));
			const byTenant = createRateLimit({ points: 5, interval: 60_000, budget: 'tenant', tenant: (ws) => ws.getUserData().tenant, maxBuckets: 1, onEvict: (e) => evicted.push(e.key) });
			byTenant.consume(mockWs({ tenant: 'acme' }));
			byTenant.consume(mockWs({ tenant: 'globex' }));
			expect(evicted).toEqual([NUL + NUL + 'conn:1', 'acme']);
		});

		it('clears one tenant without touching an unscoped key that spells its name, or a tenant whose id it prefixes', () => {
			const NUL = String.fromCharCode(0);
			const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: (ws) => ws.getUserData().key, tenant: (ws) => ws.getUserData().tenant });
			const ws = (tenant, key) => mockWs({ tenant, key });
			for (const [t, k] of [['acme', 'u1'], [null, 'acme' + NUL + 'u1'], ['acmeco', 'u1']]) {
				expect(rl.consume(ws(t, k)).allowed).toBe(true);
				expect(rl.consume(ws(t, k)).allowed).toBe(false);
			}
			rl.clear('acme');
			expect(rl.consume(ws('acme', 'u1')).allowed, 'cleared').toBe(true);
			expect(rl.consume(ws(null, 'acme' + NUL + 'u1')).allowed, 'the unscoped key stays charged').toBe(false);
			expect(rl.consume(ws('acmeco', 'u1')).allowed, 'the longer id stays charged').toBe(false);
		});

		it('keeps every open connection on its own bucket across clear()', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: 'connection' });
			const a = mockWs({});
			expect(rl.consume(a).allowed).toBe(true);
			rl.clear();
			const b = mockWs({});
			expect(rl.consume(b).allowed).toBe(true);
			// a was cleared, and b was not handed a's name.
			expect(rl.consume(a).allowed).toBe(true);
			expect(rl.consume(a).allowed).toBe(false);
			expect(rl.consume(b).allowed).toBe(false);
		});

		it('keys a number the way consume does', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000, keyBy: () => '42' });
			expect(rl.consume(mockWs()).allowed).toBe(true);
			expect(rl.consume(mockWs()).allowed).toBe(false);
			rl.reset(42);
			expect(rl.consume(mockWs()).allowed).toBe(true);
		});

		it('refuses an admin call that names no key', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000 });
			expect(() => rl.reset()).toThrow(/ratelimit: reset got no key \(undefined\)/);
			expect(() => rl.ban()).toThrow(/ratelimit: ban got no key/);
			expect(() => rl.unban()).toThrow(/ratelimit: unban got no key/);
			expect(() => rl.reset()).toThrow(TypeError);
		});

		it('refuses a falsy or numeric tenant answer on consume, and keeps every value out of the message', () => {
			for (const answer of [false, 0, 5, { email: 'secret@example.com' }]) {
				const rl = createRateLimit({ points: 1, interval: 60_000, tenant: () => /** @type {any} */ (answer) });
				let message = '';
				try { rl.consume(mockWs({ ip: '1.2.3.4' })); } catch (err) { message = err.message; }
				expect(message, String(answer)).toMatch(/the tenant id from the `tenant` option or the attribution must be a string without NUL, or none - got a value of type (boolean|number|object)$/);
				expect(message).not.toContain('secret');
			}
			const keyed = createRateLimit({ points: 1, interval: 60_000, keyBy: () => /** @type {any} */ ({ email: 'secret@example.com' }) });
			let message = '';
			try { keyed.consume(mockWs()); } catch (err) { message = err.message; }
			expect(message).toMatch(/got an object/);
			expect(message).not.toContain('secret');
		});

		it("keeps budget:'tenant' admin calls on the tenant id, with or without a key", () => {
			const rl = createRateLimit({ points: 1, interval: 60_000, budget: 'tenant', tenant: () => 't1' });
			expect(rl.consume(mockWs()).allowed).toBe(true);
			expect(rl.consume(mockWs()).allowed).toBe(false);
			rl.reset(undefined, 't1');
			expect(rl.consume(mockWs()).allowed).toBe(true);
			expect(() => rl.reset()).toThrow(/budget 'tenant' keeps one bucket per tenant/);
		});

		it('refuses an object key', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000 });
			expect(() => rl.reset({ user: 'u1' })).toThrow(/ratelimit: reset takes a key that is a string \(or a number\)/);
			expect(() => rl.ban(Symbol('k'), 1000)).toThrow(/ratelimit: ban takes a key that is a string/);
		});

		it('refuses a set tenant id that is not a string without NUL', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000, tenant: (ws) => ws.getUserData().tenant });
			for (const bad of [5, 0, false, NaN, {}, ['acme']]) {
				expect(() => rl.reset('k', /** @type {any} */ (bad)), String(bad)).toThrow(/ratelimit: the tenant id passed to reset must be a string without NUL, or none - got a value of type /);
				expect(() => rl.ban('k', 1000, /** @type {any} */ (bad))).toThrow(/the tenant id passed to ban must be a string/);
				expect(() => rl.unban('k', /** @type {any} */ (bad))).toThrow(/the tenant id passed to unban must be a string/);
				expect(() => rl.clear(/** @type {any} */ (bad))).toThrow(/ratelimit: the tenant id passed to clear must be a string/);
			}
			const NUL = String.fromCharCode(0);
			for (const call of [() => rl.reset('k', 'a' + NUL + 'b'), () => rl.ban('k', 1000, 'a' + NUL + 'b'), () => rl.unban('k', 'a' + NUL + 'b'), () => rl.clear('a' + NUL + 'b')]) {
				expect(call).toThrow('NUL byte');
			}
			// A resolver answering an array is refused, not read through its indexOf.
			const arrayed = createRateLimit({ points: 1, interval: 60_000, tenant: () => /** @type {any} */ (['a' + NUL + 'b']) });
			expect(() => arrayed.consume(mockWs({ ip: '1.2.3.4' }))).toThrow(TypeError);
		});

		it('keys an admin call with an empty tenant id as consume keyed an unscoped connection', () => {
			const rl = createRateLimit({ points: 2, interval: 60_000, tenant: (ws) => ws.getUserData().tenant });
			const ws = () => mockWs({ tenant: '', remoteAddress: '7.7.7.7' });
			expect(rl.consume(ws()).allowed).toBe(true);
			rl.ban('7.7.7.7', 60_000, '');
			expect(rl.consume(ws()).allowed).toBe(false);
			rl.unban('7.7.7.7', '');
			expect(rl.consume(ws()).allowed).toBe(true);
		});

		it('refuses clear with an empty or other falsy tenant id', () => {
			const rl = createRateLimit({ points: 1, interval: 60_000 });
			expect(() => rl.clear('')).toThrow(/ratelimit: clear needs a non-empty tenant id, or none to clear everything/);
			for (const bad of [0, false]) {
				expect(() => rl.clear(/** @type {any} */ (bad)), String(bad)).toThrow(TypeError);
			}
		});

		it("does not let clear('') lift every tenant's bans", () => {
			const rl = createRateLimit({ points: 5, interval: 60_000, tenant: (ws) => ws.getUserData().tenant });
			rl.ban('1.1.1.1', 60_000, 'acme');
			expect(() => rl.clear('')).toThrow(TypeError);
			expect(rl.consume(mockWs({ tenant: 'acme', remoteAddress: '1.1.1.1' })).allowed).toBe(false);
			rl.clear(null);
			expect(rl.consume(mockWs({ tenant: 'acme', remoteAddress: '1.1.1.1' })).allowed).toBe(true);
		});

		it('validates ban() duration without mutating state or echoing rejected values', () => {
			const evicted = [];
			const rl = createRateLimit({
				points: 5,
				interval: 60_000,
				blockDuration: 2_500,
				maxBuckets: 2,
				tenant: (ws) => ws.getUserData().tenant ?? null,
				onEvict: (e) => evicted.push(e)
			});
			const t0 = 10_000;
			vi.spyOn(Date, 'now').mockReturnValue(t0);

			// Valid positive finite numbers (fractional and integer) and undefined default.
			rl.ban('1.1.1.1', 0.5);
			expect(rl.consume(mockWs({ remoteAddress: '1.1.1.1' })).allowed).toBe(false);
			rl.ban('1.1.1.1', undefined);
			expect(rl.consume(mockWs({ remoteAddress: '1.1.1.1' })).resetMs).toBe(2_500);
			rl.ban('2.2.2.2', undefined, 'acme');
			expect(rl.consume(mockWs({ remoteAddress: '2.2.2.2', tenant: 'acme' })).resetMs).toBe(2_500);
			expect(evicted).toEqual([]);

			// Non-positive, non-finite, and timestamp-overflowing numbers throw RangeError.
			for (const bad of [0, -0, -1, -60_000, NaN, Infinity, -Infinity, Number.MAX_VALUE, Number.MAX_SAFE_INTEGER]) {
				expect(() => rl.ban('3.3.3.3', bad), String(bad)).toThrow(RangeError);
				expect(() => rl.ban('1.1.1.1', bad), 'existing ban ' + String(bad)).toThrow(RangeError);
				expect(() => rl.ban('2.2.2.2', bad, 'acme'), 'tenant ' + String(bad)).toThrow(RangeError);
			}

			// Non-numbers (including null, numeric strings, misordered tenant ids, objects) throw TypeError without leaking the value.
			const nonNumbers = [
				['60000', 'a string'],
				['secret-tenant-id', 'a string'],
				[null, 'null'],
				[{ secret: 'value' }, 'an object'],
				[['secret'], 'an object'],
				[true, 'a boolean'],
				[false, 'a boolean'],
				[60000n, 'a bigint'],
				[Symbol('secret-sym'), 'a symbol']
			];
			for (const [bad, kind] of nonNumbers) {
				let err;
				try { rl.ban('3.3.3.3', /** @type {any} */ (bad)); } catch (e) { err = e; }
				expect(err, String(bad)).toBeInstanceOf(TypeError);
				expect(err.message).toContain('ban duration');
				expect(err.message).toContain(kind);
				expect(err.message).not.toContain('secret');
				expect(err.message).not.toContain('60000');
			}

			// Failed bans neither evicted at maxBuckets nor cleared the existing bans.
			expect(evicted).toEqual([]);
			expect(rl.consume(mockWs({ remoteAddress: '1.1.1.1' })).allowed).toBe(false);
			expect(rl.consume(mockWs({ remoteAddress: '2.2.2.2', tenant: 'acme' })).allowed).toBe(false);

			// Valid positive finite duration on a tenant-scoped bucket still applies.
			rl.ban('2.2.2.2', 12_000, 'acme');
			expect(rl.consume(mockWs({ remoteAddress: '2.2.2.2', tenant: 'acme' })).resetMs).toBe(12_000);
		});

		it('supports default and explicit ban() durations under budget:tenant and rejects misordered args across admin methods', () => {
			const tenantLim = createRateLimit({
				points: 2,
				interval: 60_000,
				blockDuration: 4_000,
				budget: 'tenant',
				tenant: (ws) => ws.getUserData().tenant
			});
			const t0 = 20_000;
			vi.spyOn(Date, 'now').mockReturnValue(t0);

			// Passing tenant id in the duration slot throws TypeError instead of silently failing.
			expect(() => tenantLim.ban(null, /** @type {any} */ ('acme'))).toThrow(TypeError);
			expect(tenantLim.consume(mockWs({ tenant: 'acme' })).allowed).toBe(true);

			// Passing undefined duration before tenantId uses blockDuration.
			tenantLim.ban(null, undefined, 'acme');
			const banned = tenantLim.consume(mockWs({ tenant: 'acme' }));
			expect(banned.allowed).toBe(false);
			expect(banned.resetMs).toBe(4_000);

			// Extra arguments on reset/unban/ban/clear are refused before mutating state.
			const rl = createRateLimit({ points: 2, interval: 60_000, tenant: (ws) => ws.getUserData().tenant ?? null });
			rl.ban('1.2.3.4', 30_000);
			rl.ban('1.2.3.4', 30_000, 'acme');
			expect(() => /** @type {any} */ (rl.reset)('1.2.3.4', undefined, 'acme')).toThrow(TypeError);
			expect(() => /** @type {any} */ (rl.unban)('1.2.3.4', null, 'acme')).toThrow(TypeError);
			expect(() => /** @type {any} */ (rl.ban)('1.2.3.4', 5_000, 'acme', 'extra')).toThrow(TypeError);
			expect(() => /** @type {any} */ (rl.clear)('acme', 'extra')).toThrow(TypeError);
			// Both buckets remain banned after the refused calls.
			expect(rl.consume(mockWs({ remoteAddress: '1.2.3.4' })).allowed).toBe(false);
			expect(rl.consume(mockWs({ remoteAddress: '1.2.3.4', tenant: 'acme' })).allowed).toBe(false);
		});
	});

	describe('allowance after a ban', () => {
		const fresh = { allowed: true, remaining: 4, resetMs: 30_000 };

		it('gives an unseen key a full window once the ban ends or is lifted', () => {
			const rl = createRateLimit({ points: 5, interval: 30_000 });
			vi.spyOn(Date, 'now').mockReturnValue(10_000);
			rl.ban('ended', 379);
			rl.ban('lifted', 10_000);
			rl.unban('lifted');
			expect(rl.consume(mockWs({ remoteAddress: 'lifted' }))).toEqual(fresh);

			Date.now.mockReturnValue(10_378);
			expect(rl.consume(mockWs({ remoteAddress: 'ended' }))).toEqual({ allowed: false, remaining: 0, resetMs: 1 });
			Date.now.mockReturnValue(10_379);
			expect(rl.consume(mockWs({ remoteAddress: 'ended' }))).toEqual(fresh);
		});

		it('does not depend on whether a sweep removed the expired bucket', () => {
			const kept = createRateLimit({ points: 5, interval: 30_000 });
			const swept = createRateLimit({ points: 5, interval: 30_000 });
			const ws = mockWs({ remoteAddress: 'known' });
			vi.spyOn(Date, 'now').mockReturnValue(1_000);
			kept.consume(ws, 5);
			swept.consume(ws, 5);
			for (let i = 0; i < 1005; i++) swept.consume(mockWs({ remoteAddress: 'filler-' + i }));

			// Both windows are over; only the large map sweeps.
			Date.now.mockReturnValue(35_000);
			swept.consume(mockWs({ remoteAddress: 'trigger' }));
			kept.ban('known', 379);
			swept.ban('known', 379);
			Date.now.mockReturnValue(35_379);
			expect(kept.consume(ws)).toEqual(fresh);
			expect(swept.consume(ws)).toEqual(fresh);
		});

		it('keeps the points and the refill time of a running window', () => {
			const rl = createRateLimit({ points: 5, interval: 30_000 });
			const partial = mockWs({ remoteAddress: 'partial' });
			const empty = mockWs({ remoteAddress: 'empty' });
			vi.spyOn(Date, 'now').mockReturnValue(1_000);
			rl.consume(partial, 2);
			rl.consume(empty, 5);
			rl.ban('partial', 379);
			rl.ban('empty', 379);

			Date.now.mockReturnValue(2_000);
			expect(rl.consume(partial)).toEqual({ allowed: true, remaining: 2, resetMs: 29_000 });
			expect(rl.consume(empty)).toEqual({ allowed: false, remaining: 0, resetMs: 29_000 });
			Date.now.mockReturnValue(31_000);
			expect(rl.consume(empty)).toEqual(fresh);
		});
	});
});
