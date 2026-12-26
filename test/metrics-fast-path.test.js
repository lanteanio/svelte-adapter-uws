import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	createMetricMirror,
	mirrorRegistry,
	beginMetricRegistration,
	readMetricMirror,
	resetMetricMirror,
	containMetricInstrument,
	createPreAttachCounter
} from '../src/runtime/utils/metrics.js';
import { createTransportMetricHooks } from '../src/runtime/transport-metrics.js';

function fakeRegistry(hooks = {}) {
	return {
		counter: (name) => ({
			inc(labels, value) {
				hooks.onInc?.(name, labels, value);
			}
		}),
		gauge: (name) => ({
			set(value) {
				hooks.onSet?.(name, value);
			},
			remove() {
				hooks.onRemove?.(name);
			}
		}),
		histogram: (name) => ({
			observe(labels, value) {
				hooks.onObserve?.(name, labels, value);
			}
		})
	};
}

function recorder() {
	const calls = [];
	return {
		calls,
		counter: { inc(labels, value) { calls.push({ method: 'inc', labels, value }); } },
		histogram: { observe(labels, value) { calls.push({ method: 'observe', labels, value }); } }
	};
}

function tickingClock(step = 4) {
	let now = 0;
	return () => (now += step);
}

describe('labelKey canonical fast paths', () => {
	it('produces identical canonical keys for 0, 1, 2, and 3+ label keys without sorting on 0-2 keys', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c0 = reg.counter('c0', 'h');
		const c1 = reg.counter('c1', 'h', ['reason']);
		const c2 = reg.counter('c2', 'h', ['kind', 'outcome']);
		const c3 = reg.counter('c3', 'h', ['a', 'b', 'c']);

		const sortSpy = vi.spyOn(Array.prototype, 'sort');
		try {
			// 0-key variants all collapse into '' without sorting.
			c0.inc(undefined, 1);
			c0.inc(null, 2);
			c0.inc({}, 3);
			c0.inc(Object.freeze({}), 4);
			expect([...scope.mirror.get('c0').keys()]).toEqual(['']);
			expect(scope.mirror.get('c0').get('').value).toBe(10);

			// 1-key fast path without sorting.
			c1.inc({ reason: 'siege' }, 2);
			c1.inc(Object.freeze({ reason: 'siege' }), 3);
			const key1 = '6:reason=5:siege,';
			expect([...scope.mirror.get('c1').keys()]).toEqual([key1]);
			expect(scope.mirror.get('c1').get(key1).value).toBe(5);

			// 2-key fast path canonicalizes both key orders without sorting.
			c2.inc({ kind: 'text', outcome: 'ok' }, 1);
			c2.inc({ outcome: 'ok', kind: 'text' }, 2);
			c2.inc(Object.freeze({ outcome: 'ok', kind: 'text' }), 4);
			const key2 = '4:kind=4:text,7:outcome=2:ok,';
			expect([...scope.mirror.get('c2').keys()]).toEqual([key2]);
			expect(scope.mirror.get('c2').get(key2).value).toBe(7);

			expect(sortSpy).not.toHaveBeenCalled();

			// 3+ keys canonicalize via sort across all permutations.
			c3.inc({ c: '3', a: '1', b: '2' }, 1);
			c3.inc({ a: '1', b: '2', c: '3' }, 2);
			c3.inc({ b: '2', c: '3', a: '1' }, 4);
			const key3 = '1:a=1:1,1:b=1:2,1:c=1:3,';
			expect([...scope.mirror.get('c3').keys()]).toEqual([key3]);
			expect(scope.mirror.get('c3').get(key3).value).toBe(7);
		} finally {
			sortSpy.mockRestore();
		}
	});

	it('handles frozen primitive number/boolean values and null-prototype frozen label objects', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c = reg.counter('typed_labels', 'h', ['code', 'ok']);
		const nullProto = Object.freeze(Object.assign(Object.create(null), { ok: true, code: 200 }));
		const plain = Object.freeze({ code: 200, ok: true });

		c.inc(nullProto, 2);
		c.inc(plain, 3);
		const typedKey = '4:code=3:200,2:ok=4:true,';
		expect([...scope.mirror.get('typed_labels').keys()]).toEqual([typedKey]);
		expect(scope.mirror.get('typed_labels').get(typedKey).value).toBe(5);

		const keysSpy = vi.spyOn(Object, 'keys');
		try {
			c.inc(nullProto, 1);
			c.inc(plain, 1);
			expect(keysSpy).not.toHaveBeenCalled();
		} finally {
			keysSpy.mockRestore();
		}
		expect(scope.mirror.get('typed_labels').get(typedKey).value).toBe(7);
	});
});

describe('WeakMap and unlabelled series caching', () => {
	it('hits O(1) cache with zero Object.keys or sort calls for frozen labels and unlabelled instruments', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c = reg.counter('ws_messages_total', 'h', ['kind', 'outcome']);
		const u = reg.counter('upgrade_admitted_total', 'h');
		const g = reg.gauge('ws_connections', 'h');
		const h = reg.histogram('ws_message_duration_seconds', 'h', {
			labelNames: ['kind', 'outcome'],
			buckets: [0.001, 0.01, 0.1]
		});
		const uh = reg.histogram('unlabelled_hist', 'h', { buckets: [1, 10] });

		const labels = Object.freeze({ kind: 'text', outcome: 'ok' });

		// Cold warm-up populates caches.
		c.inc(labels, 1);
		u.inc(undefined, 1);
		g.set(5);
		h.observe(labels, 0.005);
		uh.observe(2);

		const keysSpy = vi.spyOn(Object, 'keys');
		const sortSpy = vi.spyOn(Array.prototype, 'sort');
		try {
			for (let i = 0; i < 50; i++) {
				c.inc(labels, 2);
				u.inc(undefined, 3);
				g.set(10 + i);
				h.observe(labels, 0.005);
				uh.observe(0.5);
			}
			expect(keysSpy).not.toHaveBeenCalled();
			expect(sortSpy).not.toHaveBeenCalled();
		} finally {
			keysSpy.mockRestore();
			sortSpy.mockRestore();
		}

		const samples = readMetricMirror(scope);
		expect(samples).toContainEqual({ name: 'ws_messages_total', labels: { kind: 'text', outcome: 'ok' }, value: 101 });
		expect(samples).toContainEqual({ name: 'upgrade_admitted_total', labels: {}, value: 151 });
		expect(samples).toContainEqual({ name: 'ws_connections', labels: {}, value: 59 });
		expect(samples).toContainEqual({
			name: 'ws_message_duration_seconds',
			labels: { kind: 'text', outcome: 'ok' },
			histogram: { buckets: [0.001, 0.01, 0.1], counts: [0, 51, 51], count: 51, sum: expect.closeTo(51 * 0.005, 10) }
		});
		expect(samples).toContainEqual({
			name: 'unlabelled_hist',
			labels: {},
			histogram: { buckets: [1, 10], counts: [50, 51], count: 51, sum: expect.closeTo(2 + 50 * 0.5, 10) }
		});
	});

	it('never caches mutable label objects mutated between calls, and snapshots recorded labels', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c = reg.counter('upgrade_rejected_total', 'h', ['reason']);
		const h = reg.histogram('upgrade_duration_seconds', 'h', {
			labelNames: ['outcome'],
			buckets: [0.01, 0.1]
		});

		const mutable = { reason: 'siege' };
		c.inc(mutable, 1);
		mutable.reason = 'bad_origin';
		c.inc(mutable, 2);
		mutable.reason = 'ip_rate_limit';
		c.inc(mutable, 4);

		// Once frozen, it safely caches under its final immutable state.
		Object.freeze(mutable);
		c.inc(mutable, 8);
		const keysSpy = vi.spyOn(Object, 'keys');
		try {
			c.inc(mutable, 1);
			expect(keysSpy).not.toHaveBeenCalled();
		} finally {
			keysSpy.mockRestore();
		}

		const histMutable = { outcome: 'admitted' };
		h.observe(histMutable, 0.005);
		histMutable.outcome = 'rejected';
		h.observe(histMutable, 0.05);

		const samples = readMetricMirror(scope);
		expect(samples).toContainEqual({ name: 'upgrade_rejected_total', labels: { reason: 'siege' }, value: 1 });
		expect(samples).toContainEqual({ name: 'upgrade_rejected_total', labels: { reason: 'bad_origin' }, value: 2 });
		expect(samples).toContainEqual({ name: 'upgrade_rejected_total', labels: { reason: 'ip_rate_limit' }, value: 13 });
		expect(samples).toContainEqual({
			name: 'upgrade_duration_seconds',
			labels: { outcome: 'admitted' },
			histogram: { buckets: [0.01, 0.1], counts: [1, 1], count: 1, sum: 0.005 }
		});
		expect(samples).toContainEqual({
			name: 'upgrade_duration_seconds',
			labels: { outcome: 'rejected' },
			histogram: { buckets: [0.01, 0.1], counts: [0, 1], count: 1, sum: 0.05 }
		});
	});

	it('never caches frozen objects with getters, stateful toString values, symbol keys, non-enumerable keys, null/undefined values, or custom prototypes', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c = reg.counter('tricky_counter', 'h', ['reason']);
		const h = reg.histogram('tricky_hist', 'h', { labelNames: ['reason'], buckets: [1] });

		// 1. Frozen object with getter whose value changes across calls.
		let getterState = 'alpha';
		const withGetter = Object.freeze({
			get reason() { return getterState; }
		});
		c.inc(withGetter, 1);
		h.observe(withGetter, 0.5);
		getterState = 'beta';
		c.inc(withGetter, 2);
		h.observe(withGetter, 0.5);

		const getterSamples = readMetricMirror(scope).filter((s) => s.name === 'tricky_counter');
		expect(getterSamples).toContainEqual({ name: 'tricky_counter', labels: { reason: 'alpha' }, value: 1 });
		expect(getterSamples).toContainEqual({ name: 'tricky_counter', labels: { reason: 'beta' }, value: 2 });
		const histGetterSamples = readMetricMirror(scope).filter((s) => s.name === 'tricky_hist');
		expect(histGetterSamples).toHaveLength(2);

		// 2. Frozen object with non-primitive value whose toString() is stateful.
		let strState = 'v1';
		const statefulVal = { toString() { return strState; } };
		const withStatefulObj = Object.freeze({ reason: statefulVal });
		const c2 = reg.counter('stateful_tostring', 'h', ['reason']);
		c2.inc(withStatefulObj, 1);
		strState = 'v2';
		c2.inc(withStatefulObj, 3);
		const series2 = scope.mirror.get('stateful_tostring');
		const v1Key = '6:reason=2:v1,';
		const v2Key = '6:reason=2:v2,';
		expect([...series2.keys()].sort()).toEqual([v1Key, v2Key]);
		expect(series2.get(v1Key).value).toBe(1);
		expect(series2.get(v2Key).value).toBe(3);

		// 3. Frozen objects with symbol key, custom prototype, non-enumerable key, null/undefined value, or boxed primitive.
		const uncacheable = [
			Object.freeze({ reason: 'sym', [Symbol('s')]: 'x' }),
			Object.freeze(Object.assign(Object.create({ inherited: '1' }), { reason: 'proto' })),
			Object.freeze(Object.defineProperty({ reason: 'non_enum' }, 'hidden', { value: '1', enumerable: false })),
			Object.freeze({ reason: null }),
			Object.freeze({ reason: undefined }),
			// eslint-disable-next-line no-new-wrappers
			Object.freeze({ reason: new String('boxed') })
		];
		const c3 = reg.counter('uncacheable', 'h', ['reason']);
		for (const labels of uncacheable) {
			c3.inc(labels, 1);
			const keysSpy = vi.spyOn(Object, 'keys');
			try {
				c3.inc(labels, 1);
				expect(keysSpy.mock.calls.length).toBeGreaterThan(0);
			} finally {
				keysSpy.mockRestore();
			}
		}
	});

	it('does not poison frozenLabelKeys or entryCache when a getter freezes its own label object during read', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c = reg.counter('self_freezing', 'h', ['reason']);

		const selfFreezing = {
			get reason() {
				Object.defineProperty(this, 'reason', {
					value: 'after_freeze',
					enumerable: true,
					writable: false,
					configurable: false
				});
				Object.freeze(this);
				return 'before_freeze';
			}
		};

		// First call reads 'before_freeze' while the object was mutable before read;
		// it must NOT cache 'before_freeze' in frozenLabelKeys or entryCache.
		c.inc(selfFreezing, 1);
		expect(Object.isFrozen(selfFreezing)).toBe(true);
		expect(selfFreezing.reason).toBe('after_freeze');

		// Second call observes the true post-freeze value 'after_freeze' as a separate series
		// and only now caches the immutable object.
		c.inc(selfFreezing, 2);
		const series = scope.mirror.get('self_freezing');
		expect(series.get('6:reason=13:before_freeze,')?.value).toBe(1);
		expect(series.get('6:reason=12:after_freeze,')?.value).toBe(2);

		const keysSpy = vi.spyOn(Object, 'keys');
		try {
			c.inc(selfFreezing, 3);
			expect(keysSpy).not.toHaveBeenCalled();
		} finally {
			keysSpy.mockRestore();
		}
		expect(series.get('6:reason=12:after_freeze,')?.value).toBe(5);
		expect(series.get('6:reason=13:before_freeze,')?.value).toBe(1);

		// A frozen accessor descriptor with undefined get/set must never be cached.
		const undefinedAccessor = Object.freeze(Object.defineProperty({}, 'reason', {
			get: undefined,
			set: undefined,
			enumerable: true,
			configurable: false
		}));
		const c2 = reg.counter('undefined_accessor', 'h', ['reason']);
		c2.inc(undefinedAccessor, 1);
		const keysSpy2 = vi.spyOn(Object, 'keys');
		try {
			c2.inc(undefinedAccessor, 1);
			expect(keysSpy2.mock.calls.length).toBeGreaterThan(0);
		} finally {
			keysSpy2.mockRestore();
		}
	});

	it('merges distinct frozen objects representing the same label set into one shared entry', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c = reg.counter('shared_series', 'h', ['a', 'b']);
		const l1 = Object.freeze({ a: '1', b: '2' });
		const l2 = Object.freeze({ b: '2', a: '1' });

		c.inc(l1, 2);
		c.inc(l2, 3);
		c.inc(l1, 5);
		c.inc(l2, 7);

		expect(scope.mirror.get('shared_series').size).toBe(1);
		expect(readMetricMirror(scope)).toContainEqual({
			name: 'shared_series',
			labels: { a: '1', b: '2' },
			value: 17
		});
	});
});

describe('mirror epoch invalidation', () => {
	beforeEach(() => resetMetricMirror());

	it('invalidates cached counter, gauge, and histogram entries across resetMetricMirror()', () => {
		const reg = mirrorRegistry(fakeRegistry());
		const c = reg.counter('upgrade_rejected_total', 'h', ['reason']);
		const u = reg.counter('upgrade_admitted_total', 'h');
		const g = reg.gauge('ws_connections', 'h');
		const h = reg.histogram('upgrade_duration_seconds', 'h', {
			labelNames: ['outcome'],
			buckets: [0.01, 0.1]
		});
		const cLabel = Object.freeze({ reason: 'siege' });
		const hLabel = Object.freeze({ outcome: 'admitted' });

		c.inc(cLabel, 5);
		u.inc(undefined, 7);
		g.set(42);
		h.observe(hLabel, 0.005);

		resetMetricMirror();
		expect(readMetricMirror()).toEqual([]);

		// Retained wrappers must re-populate fresh entries in the cleared mirror.
		c.inc(cLabel, 2);
		u.inc(undefined, 3);
		g.set(9);
		h.observe(hLabel, 0.05);

		const after = readMetricMirror();
		expect(after).toContainEqual({ name: 'upgrade_rejected_total', labels: { reason: 'siege' }, value: 2 });
		expect(after).toContainEqual({ name: 'upgrade_admitted_total', labels: {}, value: 3 });
		expect(after).toContainEqual({ name: 'ws_connections', labels: {}, value: 9 });
		expect(after).toContainEqual({
			name: 'upgrade_duration_seconds',
			labels: { outcome: 'admitted' },
			histogram: { buckets: [0.01, 0.1], counts: [0, 1], count: 1, sum: 0.05 }
		});
	});

	it('invalidates cached entries across beginMetricRegistration().rollback()', () => {
		const scope = createMetricMirror();
		const epochBefore = scope.epoch;
		const tx = beginMetricRegistration(fakeRegistry(), scope);
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const c = reg.counter('upgrade_rejected_total', 'h', ['reason']);
		const g = reg.gauge('ws_connections', 'h');
		const h = reg.histogram('upgrade_duration_seconds', 'h', {
			labelNames: ['outcome'],
			buckets: [0.1]
		});
		const cLabel = Object.freeze({ reason: 'siege' });
		const hLabel = Object.freeze({ outcome: 'admitted' });

		c.inc(cLabel, 10);
		g.set(20);
		h.observe(hLabel, 0.02);

		tx.rollback();
		expect(scope.epoch).toBeGreaterThan(epochBefore);
		expect(readMetricMirror(scope)).toEqual([]);

		// Writing again after rollback creates fresh entries instead of mutating orphaned ones.
		c.inc(cLabel, 1);
		g.set(2);
		h.observe(hLabel, 0.03);

		const after = readMetricMirror(scope);
		expect(after).toContainEqual({ name: 'upgrade_rejected_total', labels: { reason: 'siege' }, value: 1 });
		expect(after).toContainEqual({ name: 'ws_connections', labels: {}, value: 2 });
		expect(after).toContainEqual({
			name: 'upgrade_duration_seconds',
			labels: { outcome: 'admitted' },
			histogram: { buckets: [0.1], counts: [1], count: 1, sum: 0.03 }
		});
	});

	it('invalidates cached gauge entries on gauge.remove() and gauge.setOptional(null)', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const g1 = reg.gauge('heap_used_ratio', 'h');
		const g2 = reg.gauge('heap_used_ratio', 'h');

		g1.set(0.5);
		g2.set(0.6);
		expect(readMetricMirror(scope)).toContainEqual({ name: 'heap_used_ratio', labels: {}, value: 0.6 });

		const epochAfterSet = scope.epoch;
		g1.remove();
		expect(scope.epoch).toBeGreaterThan(epochAfterSet);
		expect(readMetricMirror(scope).filter((s) => s.name === 'heap_used_ratio')).toEqual([]);

		// Both g2 (sibling wrapper) and g1 must re-create fresh entries after remove().
		g2.set(0.75);
		expect(readMetricMirror(scope)).toContainEqual({ name: 'heap_used_ratio', labels: {}, value: 0.75 });

		const epochBeforeNull = scope.epoch;
		g1.setOptional(null, false);
		expect(scope.epoch).toBeGreaterThan(epochBeforeNull);
		expect(readMetricMirror(scope).filter((s) => s.name === 'heap_used_ratio')).toEqual([]);

		g1.setOptional(0.25, true);
		expect(readMetricMirror(scope)).toContainEqual({ name: 'heap_used_ratio', labels: {}, value: 0.25 });
		g1.setOptional(0.35, true);
		expect(readMetricMirror(scope)).toContainEqual({ name: 'heap_used_ratio', labels: {}, value: 0.35 });
	});

	it('does not bump epoch or thrash sibling caches when remove() or setOptional(null) runs on an already-empty gauge', () => {
		const scope = createMetricMirror();
		let delegateRemovals = 0;
		const reg = mirrorRegistry(fakeRegistry({
			onRemove() { delegateRemovals++; }
		}), false, scope);

		const g = reg.gauge('heap_used_ratio', 'h');
		const c = reg.counter('ws_messages_total', 'h', ['kind', 'outcome']);
		const h = reg.histogram('ws_message_duration_seconds', 'h', {
			labelNames: ['kind', 'outcome'],
			buckets: [0.001, 0.01]
		});
		const labels = Object.freeze({ kind: 'text', outcome: 'ok' });

		// Warm sibling counter and histogram caches.
		c.inc(labels, 1);
		h.observe(labels, 0.005);

		// Calling remove() / setOptional(null) when the gauge has never been set must not bump epoch.
		const epochInitial = scope.epoch;
		g.remove();
		g.setOptional(null, false);
		g.setOptional(null, false);
		expect(scope.epoch).toBe(epochInitial);
		expect(delegateRemovals).toBe(3);

		// Sibling caches stay warm with zero Object.keys calls.
		const keysSpy = vi.spyOn(Object, 'keys');
		try {
			c.inc(labels, 1);
			h.observe(labels, 0.005);
			expect(keysSpy).not.toHaveBeenCalled();
		} finally {
			keysSpy.mockRestore();
		}

		// Set then retract ONCE -> bumps epoch exactly once; repeated retractions do NOT bump epoch.
		g.setOptional(0.4, false);
		g.setOptional(null, false);
		const epochAfterFirstClear = scope.epoch;
		expect(epochAfterFirstClear).toBe(epochInitial + 1);

		// Re-warm sibling caches after that single legitimate invalidation.
		c.inc(labels, 1);
		h.observe(labels, 0.005);

		// Repeated 1 Hz setOptional(null) and remove() calls on now-empty gauge must leave epoch and sibling caches untouched.
		for (let i = 0; i < 10; i++) {
			g.setOptional(null, false);
			g.remove();
		}
		expect(scope.epoch).toBe(epochAfterFirstClear);
		expect(delegateRemovals).toBe(24);

		const keysSpy2 = vi.spyOn(Object, 'keys');
		try {
			c.inc(labels, 1);
			h.observe(labels, 0.005);
			expect(keysSpy2).not.toHaveBeenCalled();
		} finally {
			keysSpy2.mockRestore();
		}

		expect(readMetricMirror(scope)).toContainEqual({ name: 'ws_messages_total', labels: { kind: 'text', outcome: 'ok' }, value: 4 });
	});
});

describe('mirror update ordering and histogram guards', () => {
	it('updates mirror BEFORE invoking underlying delegate on both cold miss and warm cache hit', () => {
		const scope = createMetricMirror();
		const observedInDelegate = [];
		const kvKey = '1:k=1:v,';
		const reg = mirrorRegistry(fakeRegistry({
			onInc(name) {
				observedInDelegate.push({ kind: 'inc', val: scope.mirror.get(name)?.get(kvKey)?.value });
			},
			onSet(name) {
				observedInDelegate.push({ kind: 'set', val: scope.mirror.get(name)?.get('')?.value });
			},
			onObserve(name) {
				observedInDelegate.push({ kind: 'observe', count: scope.mirror.get(name)?.get(kvKey)?.histogram?.count });
			}
		}), false, scope);

		const label = Object.freeze({ k: 'v' });
		const c = reg.counter('ord_c', 'h', ['k']);
		const g = reg.gauge('ord_g', 'h');
		const h = reg.histogram('ord_h', 'h', { labelNames: ['k'], buckets: [1] });

		c.inc(label, 1);
		c.inc(label, 2);
		g.set(10);
		g.set(20);
		h.observe(label, 0.5);
		h.observe(label, 0.5);

		expect(observedInDelegate).toEqual([
			{ kind: 'inc', val: 1 },
			{ kind: 'inc', val: 3 },
			{ kind: 'set', val: 10 },
			{ kind: 'set', val: 20 },
			{ kind: 'observe', count: 1 },
			{ kind: 'observe', count: 2 }
		]);

		// Throwing underlying delegate still preserves mirror update on cache hits.
		const throwing = mirrorRegistry({
			counter: () => ({ inc() { throw new Error('broken'); } }),
			gauge: () => ({ set() { throw new Error('broken'); } }),
			histogram: () => ({ observe() { throw new Error('broken'); } })
		}, false, scope);
		const tc = containMetricInstrument(throwing.counter('throw_c', 'h', ['k']));
		tc.inc(label, 1);
		tc.inc(label, 4);
		expect(scope.mirror.get('throw_c').get(kvKey).value).toBe(5);
	});

	it('enforces finite and non-empty bucket guards before creating or updating histogram entries', () => {
		const scope = createMetricMirror();
		const delegateCalls = [];
		const reg = mirrorRegistry(fakeRegistry({
			onObserve(name, labels, value) { delegateCalls.push({ name, labels, value }); }
		}), false, scope);

		const label = Object.freeze({ kind: 'text' });
		const h = reg.histogram('guarded_h', 'h', { labelNames: ['kind'], buckets: [0.1, 1] });
		const emptyBuckets = reg.histogram('empty_h', 'h', { labelNames: ['kind'], buckets: [] });

		// Non-finite values on cold miss must NOT allocate any mirror series.
		h.observe(label, NaN);
		h.observe(label, Infinity);
		h.observe(label, -Infinity);
		h.observe(NaN);
		emptyBuckets.observe(label, 0.5);

		expect(scope.mirror.get('guarded_h')).toBeUndefined();
		expect(scope.mirror.get('empty_h')).toBeUndefined();
		expect(delegateCalls).toHaveLength(5);

		// Valid observation succeeds and warms cache; later non-finite values must not corrupt it.
		h.observe(label, 0.05);
		h.observe(label, NaN);
		h.observe(label, Infinity);
		h.observe(label, -Infinity);
		h.observe(label, 0.5);

		expect(readMetricMirror(scope)).toContainEqual({
			name: 'guarded_h',
			labels: { kind: 'text' },
			histogram: { buckets: [0.1, 1], counts: [1, 2], count: 2, sum: 0.55 }
		});
	});

	it('createPreAttachCounter works identically with frozen and mutable labels', () => {
		const buf = createPreAttachCounter();
		const frozen = Object.freeze({ kind: 'text', outcome: 'ok' });
		const mutable = { outcome: 'ok', kind: 'text' };
		buf.inc(frozen, 2);
		buf.inc(frozen, 3);
		buf.inc(mutable, 4);
		mutable.kind = 'binary';
		buf.inc(mutable, 1);

		const flushed = [];
		buf.flush({ inc(labels, value) { flushed.push({ labels, value }); } });
		expect(flushed).toEqual([
			{ labels: { kind: 'text', outcome: 'ok' }, value: 9 },
			{ labels: { kind: 'binary', outcome: 'ok' }, value: 1 }
		]);
	});
});

describe('the measured time of an answer that waits for its socket', () => {
	const run = (writes) => {
		const requests = recorder();
		const duration = recorder();
		let time = 0;
		const res = { tryEnd: () => [false, writes.length === 0] };
		createTransportMetricHooks({ httpRequests: requests.counter, httpDuration: duration.histogram }, () => time)
			.instrumentHttp((measured) => {
				while (writes.length > 0) {
					const [at, bytes, total] = writes.shift();
					time = at;
					measured.tryEnd(new Uint8Array(bytes), total);
				}
			}, 'get')(res, { getMethod: () => 'get' });
		expect(requests.calls.map((call) => call.labels.outcome)).toEqual(['ok']);
		return duration.calls.map((call) => call.value * 1000);
	};

	it('ends when a body is handed over whole, and with the last piece otherwise', () => {
		expect(run([[7, 100, 100], [9000, 60, 100]])).toEqual([7]);
		expect(run([[7, 40, 100], [9000, 60, 100]])).toEqual([9000]);
	});
});

describe('transportMeasuredMessage synchronous fast path', () => {
	it('returns synchronously without Promises/microtasks on sync handlers and records metrics immediately', () => {
		const messages = recorder();
		const duration = recorder();
		const hooks = createTransportMetricHooks({
			wsMessages: messages.counter,
			wsMessageDuration: duration.histogram
		}, tickingClock(5));

		const plainResult = { ok: true };
		const nonFnThen = { then: 'not-a-function' };
		const behavior = hooks.instrumentWebSocket({
			message(_ws, data) { return data; }
		});

		const r1 = behavior.message({}, undefined, false);
		expect(r1).toBeUndefined();
		expect(messages.calls).toHaveLength(1);
		expect(messages.calls[0].labels).toEqual({ kind: 'text', outcome: 'ok' });
		expect(Object.isFrozen(messages.calls[0].labels)).toBe(true);
		expect(duration.calls).toEqual([{
			method: 'observe',
			labels: { kind: 'text', outcome: 'ok' },
			value: 0.005
		}]);

		const r2 = behavior.message({}, plainResult, true);
		expect(r2).toBe(plainResult);
		expect(r2 instanceof Promise).toBe(false);
		expect(messages.calls[1].labels).toEqual({ kind: 'binary', outcome: 'ok' });
		expect(Object.isFrozen(messages.calls[1].labels)).toBe(true);

		const r3 = behavior.message({}, nonFnThen, false);
		expect(r3).toBe(nonFnThen);
		expect(messages.calls[2].labels).toBe(messages.calls[0].labels);
	});

	it('throws synchronously on sync throw and records error metric immediately', () => {
		const messages = recorder();
		const duration = recorder();
		const hooks = createTransportMetricHooks({
			wsMessages: messages.counter,
			wsMessageDuration: duration.histogram
		}, tickingClock(3));

		const boom = new Error('sync boom');
		const behavior = hooks.instrumentWebSocket({
			message() { throw boom; }
		});

		let caught;
		try {
			behavior.message({}, 'hi', false);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBe(boom);
		expect(messages.calls).toEqual([{
			method: 'inc',
			labels: { kind: 'text', outcome: 'error' },
			value: undefined
		}]);
		expect(Object.isFrozen(messages.calls[0].labels)).toBe(true);
		expect(duration.calls).toEqual([{
			method: 'observe',
			labels: { kind: 'text', outcome: 'error' },
			value: 0.003
		}]);

		expect(() => behavior.message({}, new Uint8Array(), true)).toThrow(boom);
		expect(messages.calls[1].labels).toEqual({ kind: 'binary', outcome: 'error' });
		expect(Object.isFrozen(messages.calls[1].labels)).toBe(true);
	});

	it('records native Promise resolve and reject after settlement while preserving value and error verbatim', async () => {
		const messages = recorder();
		const duration = recorder();
		const hooks = createTransportMetricHooks({
			wsMessages: messages.counter,
			wsMessageDuration: duration.histogram
		}, tickingClock(10));

		let resolvePending;
		let rejectPending;
		const okVal = { payload: 123 };
		const failErr = new Error('async fail');

		const behavior = hooks.instrumentWebSocket({
			message(_ws, data) {
				if (data === 'ok') return new Promise((resolve) => { resolvePending = resolve; });
				return new Promise((_resolve, reject) => { rejectPending = reject; });
			}
		});

		const p1 = behavior.message({}, 'ok', false);
		expect(p1 instanceof Promise).toBe(true);
		expect(messages.calls).toHaveLength(0);
		expect(duration.calls).toHaveLength(0);
		resolvePending(okVal);
		await expect(p1).resolves.toBe(okVal);
		expect(messages.calls).toHaveLength(1);
		expect(messages.calls[0].labels).toEqual({ kind: 'text', outcome: 'ok' });
		expect(duration.calls[0].value).toBe(0.01);

		const p2 = behavior.message({}, 'err', true);
		expect(p2 instanceof Promise).toBe(true);
		expect(messages.calls).toHaveLength(1);
		rejectPending(failErr);
		await expect(p2).rejects.toBe(failErr);
		expect(messages.calls).toHaveLength(2);
		expect(messages.calls[1].labels).toEqual({ kind: 'binary', outcome: 'error' });
		expect(duration.calls[1].value).toBe(0.01);
	});

	it('handles custom thenables (resolve, reject, sync throw in .then, double settlement, callable thenable, and Promise subclass)', async () => {
		const messages = recorder();
		const duration = recorder();
		const hooks = createTransportMetricHooks({
			wsMessages: messages.counter,
			wsMessageDuration: duration.histogram
		}, tickingClock(2));

		const behavior = hooks.instrumentWebSocket({
			message(_ws, thenable) { return thenable; }
		});

		// 1. Custom thenable resolve.
		const resolved = await behavior.message({}, {
			then(resolve) { resolve('custom-ok'); }
		}, false);
		expect(resolved).toBe('custom-ok');
		expect(messages.calls.at(-1).labels).toEqual({ kind: 'text', outcome: 'ok' });

		// 2. Custom thenable reject.
		const rejErr = new Error('custom-reject');
		await expect(behavior.message({}, {
			then(_resolve, reject) { reject(rejErr); }
		}, true)).rejects.toBe(rejErr);
		expect(messages.calls.at(-1).labels).toEqual({ kind: 'binary', outcome: 'error' });

		// 3. Custom thenable throwing synchronously inside .then().
		const syncThenErr = new Error('then-sync-throw');
		await expect(behavior.message({}, {
			then() { throw syncThenErr; }
		}, false)).rejects.toBe(syncThenErr);
		expect(messages.calls.at(-1).labels).toEqual({ kind: 'text', outcome: 'error' });

		// 4. Double-settling thenable (resolve + reject + throw) records EXACTLY once.
		const countBeforeDoubleOk = messages.calls.length;
		const doubleVal = await behavior.message({}, {
			then(resolve, reject) {
				resolve('winner');
				reject(new Error('ignored-reject'));
				resolve('ignored-second');
				throw new Error('ignored-throw');
			}
		}, false);
		expect(doubleVal).toBe('winner');
		expect(messages.calls.length).toBe(countBeforeDoubleOk + 1);
		expect(messages.calls.at(-1).labels).toEqual({ kind: 'text', outcome: 'ok' });

		// 5. Double-settling thenable (reject first + resolve + throw) records EXACTLY once.
		const countBeforeDoubleErr = messages.calls.length;
		const firstErr = new Error('first-rejection');
		await expect(behavior.message({}, {
			then(resolve, reject) {
				reject(firstErr);
				resolve('ignored-resolve');
				throw new Error('ignored-throw-2');
			}
		}, true)).rejects.toBe(firstErr);
		expect(messages.calls.length).toBe(countBeforeDoubleErr + 1);
		expect(messages.calls.at(-1).labels).toEqual({ kind: 'binary', outcome: 'error' });

		// 6. Callable thenable (function with .then property).
		const countBeforeCallable = messages.calls.length;
		const callable = Object.assign(() => {}, {
			then(resolve) { resolve('from-fn'); }
		});
		await expect(behavior.message({}, callable, false)).resolves.toBe('from-fn');
		expect(messages.calls.length).toBe(countBeforeCallable + 1);
		expect(messages.calls.at(-1).labels).toEqual({ kind: 'text', outcome: 'ok' });

		// 7. Promise subclass overriding .then with double-settlement still records once.
		class DoubleSubPromise extends Promise {
			then(onFulfilled, onRejected) {
				onFulfilled('sub-ok');
				onRejected(new Error('sub-ignored'));
				return this;
			}
		}
		const countBeforeSub = messages.calls.length;
		await expect(behavior.message({}, new DoubleSubPromise(() => {}), false)).resolves.toBe('sub-ok');
		expect(messages.calls.length).toBe(countBeforeSub + 1);
		expect(messages.calls.at(-1).labels).toEqual({ kind: 'text', outcome: 'ok' });
	});

	it('handles incompatible Promise.prototype receivers, Promise proxies, custom/throwing Symbol.species subclasses, and throwing constructor getters', async () => {
		const messages = recorder();
		const duration = recorder();
		const hooks = createTransportMetricHooks({
			wsMessages: messages.counter,
			wsMessageDuration: duration.histogram
		}, tickingClock(2));

		const behavior = hooks.instrumentWebSocket({
			message(_ws, value) { return value; }
		});

		// 1. Object.create(Promise.prototype): instanceof Promise && then === Promise.prototype.then,
		//    but lacks [[PromiseState]]; must reject cleanly and record error metric once.
		const fakeProto = Object.create(Promise.prototype);
		const pFake = behavior.message({}, fakeProto, false);
		expect(pFake instanceof Promise).toBe(true);
		await expect(pFake).rejects.toThrow(TypeError);
		expect(messages.calls).toHaveLength(1);
		expect(messages.calls[0].labels).toEqual({ kind: 'text', outcome: 'error' });
		expect(duration.calls).toHaveLength(1);
		expect(duration.calls[0].labels).toEqual({ kind: 'text', outcome: 'error' });

		// 2. Proxy around a native Promise: instanceof Promise && then === Promise.prototype.then,
		//    but Proxy lacks [[PromiseState]]; must reject cleanly and record error metric once.
		const proxied = new Proxy(Promise.resolve('x'), {});
		const pProxy = behavior.message({}, proxied, true);
		expect(pProxy instanceof Promise).toBe(true);
		await expect(pProxy).rejects.toThrow(TypeError);
		expect(messages.calls).toHaveLength(2);
		expect(messages.calls[1].labels).toEqual({ kind: 'binary', outcome: 'error' });
		expect(duration.calls).toHaveLength(2);

		// 3. Promise subclass with throwing [Symbol.species]: must reject with species error and record error metric once.
		const speciesErr = new Error('species boom');
		class ThrowingSpeciesPromise extends Promise {
			static get [Symbol.species]() { throw speciesErr; }
		}
		const pThrowingSpecies = behavior.message({}, ThrowingSpeciesPromise.resolve('val'), false);
		expect(pThrowingSpecies instanceof Promise).toBe(true);
		await expect(pThrowingSpecies).rejects.toBe(speciesErr);
		expect(messages.calls).toHaveLength(3);
		expect(messages.calls[2].labels).toEqual({ kind: 'text', outcome: 'error' });
		expect(duration.calls).toHaveLength(3);

		// 4. Promise subclass with custom working [Symbol.species]: resolves cleanly and records OK metric once.
		class CustomSpeciesPromise extends Promise {
			static get [Symbol.species]() { return Promise; }
		}
		const pCustomSpecies = behavior.message({}, CustomSpeciesPromise.resolve('species-ok'), true);
		await expect(pCustomSpecies).resolves.toBe('species-ok');
		expect(messages.calls).toHaveLength(4);
		expect(messages.calls[3].labels).toEqual({ kind: 'binary', outcome: 'ok' });
		expect(duration.calls).toHaveLength(4);

		// 5. Native Promise with a throwing constructor getter: must reject with getter error and record error metric once.
		const ctorErr = new Error('constructor getter boom');
		const pBadCtor = Promise.resolve('x');
		Object.defineProperty(pBadCtor, 'constructor', {
			get() { throw ctorErr; }
		});
		const pBadCtorRes = behavior.message({}, pBadCtor, false);
		expect(pBadCtorRes instanceof Promise).toBe(true);
		await expect(pBadCtorRes).rejects.toBe(ctorErr);
		expect(messages.calls).toHaveLength(5);
		expect(messages.calls[4].labels).toEqual({ kind: 'text', outcome: 'error' });
		expect(duration.calls).toHaveLength(5);
	});

	it('handles throwing getPrototypeOf traps and self-revoking thenable proxies without dropping metrics', async () => {
		const messages = recorder();
		const duration = recorder();
		const hooks = createTransportMetricHooks({
			wsMessages: messages.counter,
			wsMessageDuration: duration.histogram
		}, tickingClock(2));

		const behavior = hooks.instrumentWebSocket({
			message(_ws, value) { return value; }
		});

		// 1. Custom thenable Proxy whose getPrototypeOf trap throws must resolve cleanly without invoking getPrototypeOf.
		const throwingProtoThenable = new Proxy({
			then(resolve) { resolve('proto-ok'); }
		}, {
			getPrototypeOf() { throw new Error('getPrototypeOf boom'); }
		});
		await expect(behavior.message({}, throwingProtoThenable, false)).resolves.toBe('proto-ok');
		expect(messages.calls).toHaveLength(1);
		expect(messages.calls[0].labels).toEqual({ kind: 'text', outcome: 'ok' });
		expect(duration.calls).toHaveLength(1);

		// 2. Self-revoking custom thenable Proxy (revoked when .then is read) settles cleanly and records metric once.
		const revocableCustom = Proxy.revocable({
			then(resolve) { resolve('revoked-custom-ok'); }
		}, {
			get(target, prop, receiver) {
				const value = Reflect.get(target, prop, receiver);
				if (prop === 'then') revocableCustom.revoke();
				return value;
			}
		});
		await expect(behavior.message({}, revocableCustom.proxy, true)).resolves.toBe('revoked-custom-ok');
		expect(messages.calls).toHaveLength(2);
		expect(messages.calls[1].labels).toEqual({ kind: 'binary', outcome: 'ok' });
		expect(duration.calls).toHaveLength(2);

		// 3. Self-revoking Proxy exposing Promise.prototype.then rejects cleanly and records error metric once.
		const revocablePromise = Proxy.revocable(Promise.resolve('x'), {
			get(target, prop, receiver) {
				const value = Reflect.get(target, prop, receiver);
				if (prop === 'then') revocablePromise.revoke();
				return value;
			}
		});
		await expect(behavior.message({}, revocablePromise.proxy, false)).rejects.toThrow(TypeError);
		expect(messages.calls).toHaveLength(3);
		expect(messages.calls[2].labels).toEqual({ kind: 'text', outcome: 'error' });
		expect(duration.calls).toHaveLength(3);

		// 4. Promise Proxy whose getPrototypeOf trap throws rejects cleanly and records error metric once.
		const throwingProtoPromise = new Proxy(Promise.resolve('x'), {
			getPrototypeOf() { throw new Error('promise getPrototypeOf boom'); }
		});
		await expect(behavior.message({}, throwingProtoPromise, true)).rejects.toThrow(TypeError);
		expect(messages.calls).toHaveLength(4);
		expect(messages.calls[3].labels).toEqual({ kind: 'binary', outcome: 'error' });
		expect(duration.calls).toHaveLength(4);
	});

	it('reads .then exactly once inside try/catch and records error when .then getter throws', async () => {
		const messages = recorder();
		const hooks = createTransportMetricHooks({ wsMessages: messages.counter }, vi.fn());

		const getterErr = new Error('then getter exploded');
		const throwingThenable = {
			get then() { throw getterErr; }
		};
		const behavior = hooks.instrumentWebSocket({
			message(_ws, data) { return data; }
		});

		expect(() => behavior.message({}, throwingThenable, true)).toThrow(getterErr);
		expect(messages.calls).toEqual([{
			method: 'inc',
			labels: { kind: 'binary', outcome: 'error' },
			value: undefined
		}]);

		// Verify .then is read only once on a custom thenable.
		let customReads = 0;
		const oneReadCustom = {
			get then() {
				customReads++;
				return (resolve) => resolve('once');
			}
		};
		await expect(behavior.message({}, oneReadCustom, false)).resolves.toBe('once');
		expect(customReads).toBe(1);

		// Verify .then is read only once on a native Promise with an own .then getter.
		let promiseReads = 0;
		const p = Promise.resolve('native-once');
		Object.defineProperty(p, 'then', {
			get() {
				promiseReads++;
				if (promiseReads > 1) throw new Error('read .then twice');
				return Promise.prototype.then;
			}
		});
		await expect(behavior.message({}, p, false)).resolves.toBe('native-once');
		expect(promiseReads).toBe(1);
	});

	it('skips clock() completely when wsMessageDuration histogram is absent', async () => {
		const messages = recorder();
		const clock = vi.fn(() => 100);
		const hooks = createTransportMetricHooks({ wsMessages: messages.counter }, clock);

		const behavior = hooks.instrumentWebSocket({
			message(_ws, mode) {
				if (mode === 'sync-ok') return 'ok';
				if (mode === 'sync-throw') throw new Error('boom');
				if (mode === 'async-ok') return Promise.resolve('ok');
				if (mode === 'async-err') return Promise.reject(new Error('nope'));
				return { then(resolve) { resolve('thenable'); } };
			}
		});

		expect(behavior.message({}, 'sync-ok', false)).toBe('ok');
		expect(() => behavior.message({}, 'sync-throw', true)).toThrow('boom');
		await expect(behavior.message({}, 'async-ok', false)).resolves.toBe('ok');
		await expect(behavior.message({}, 'async-err', true)).rejects.toThrow('nope');
		await expect(behavior.message({}, 'thenable', false)).resolves.toBe('thenable');

		expect(clock).not.toHaveBeenCalled();
		expect(messages.calls).toHaveLength(5);
	});

	it('wires end-to-end with mirrorRegistry with zero Object.keys or sort calls on steady-state WS messages', () => {
		const scope = createMetricMirror();
		const reg = mirrorRegistry(fakeRegistry(), false, scope);
		const wsMessages = reg.counter('ws_messages_total', 'h', ['kind', 'outcome']);
		const wsMessageDuration = reg.histogram('ws_message_duration_seconds', 'h', {
			labelNames: ['kind', 'outcome'],
			buckets: [0.001, 0.01, 0.1]
		});
		const hooks = createTransportMetricHooks({ wsMessages, wsMessageDuration }, tickingClock(1));
		const behavior = hooks.instrumentWebSocket({
			message() {}
		});

		// Warm both text and binary series once.
		behavior.message({}, 'hello', false);
		behavior.message({}, new Uint8Array(4), true);

		const keysSpy = vi.spyOn(Object, 'keys');
		const sortSpy = vi.spyOn(Array.prototype, 'sort');
		try {
			for (let i = 0; i < 100; i++) {
				behavior.message({}, 'hello', false);
				behavior.message({}, new Uint8Array(4), true);
			}
			expect(keysSpy).not.toHaveBeenCalled();
			expect(sortSpy).not.toHaveBeenCalled();
		} finally {
			keysSpy.mockRestore();
			sortSpy.mockRestore();
		}

		const samples = readMetricMirror(scope);
		expect(samples).toContainEqual({ name: 'ws_messages_total', labels: { kind: 'text', outcome: 'ok' }, value: 101 });
		expect(samples).toContainEqual({ name: 'ws_messages_total', labels: { kind: 'binary', outcome: 'ok' }, value: 101 });
		expect(samples).toContainEqual({
			name: 'ws_message_duration_seconds',
			labels: { kind: 'text', outcome: 'ok' },
			histogram: { buckets: [0.001, 0.01, 0.1], counts: [101, 101, 101], count: 101, sum: expect.closeTo(101 * 0.001, 10) }
		});
		expect(samples).toContainEqual({
			name: 'ws_message_duration_seconds',
			labels: { kind: 'binary', outcome: 'ok' },
			histogram: { buckets: [0.001, 0.01, 0.1], counts: [101, 101, 101], count: 101, sum: expect.closeTo(101 * 0.001, 10) }
		});
	});
});
