import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	ENVELOPE_CACHE_MAX,
	envelopePrefix,
	clearEnvelopePrefixCache,
	trimEnvelopePrefixCache,
	envelopePrefixCacheSize
} from '../src/runtime/handler/envelope-cache.js';
import { envelopePrefixCache } from '../src/runtime/handler/state.js';

describe('2-level envelopePrefixCache', () => {
	beforeEach(() => {
		clearEnvelopePrefixCache();
	});

	afterEach(() => {
		clearEnvelopePrefixCache();
	});

	it('uses a cap of at least 4096 and stores entries in Map<event, Map<topic, string>>', () => {
		expect(ENVELOPE_CACHE_MAX).toBeGreaterThanOrEqual(4096);
		expect(ENVELOPE_CACHE_MAX).toBe(4096);

		const p1 = envelopePrefix('cell:0:0', 'update');
		const p2 = envelopePrefix('cell:0:1', 'update');
		const p3 = envelopePrefix('cell:0:0', 'remove');

		expect(p1).toBe('{"topic":"cell:0:0","event":"update","data":');
		expect(p2).toBe('{"topic":"cell:0:1","event":"update","data":');
		expect(p3).toBe('{"topic":"cell:0:0","event":"remove","data":');

		// 2-level structure: outer keyed by event, inner Map keyed by topic.
		expect(envelopePrefixCache.size).toBe(2);
		expect(envelopePrefixCache.has('update')).toBe(true);
		expect(envelopePrefixCache.has('remove')).toBe(true);
		const updateBucket = /** @type {any} */ (envelopePrefixCache.get('update'));
		const removeBucket = /** @type {any} */ (envelopePrefixCache.get('remove'));
		expect(updateBucket).toBeInstanceOf(Map);
		expect(removeBucket).toBeInstanceOf(Map);
		expect(updateBucket.get('cell:0:0')).toBe(p1);
		expect(updateBucket.get('cell:0:1')).toBe(p2);
		expect(removeBucket.get('cell:0:0')).toBe(p3);
		expect(envelopePrefixCacheSize()).toBe(3);

		// Cache hit returns identical string reference without growing the cache.
		expect(envelopePrefix('cell:0:0', 'update')).toBe(p1);
		expect(envelopePrefixCacheSize()).toBe(3);
	});

	it('never collides across distinct (topic, event) pairs and rejects invalid names before mutating cache', () => {
		const a = envelopePrefix('foo', 'bar');
		const b = envelopePrefix('foob', 'ar');
		const c = envelopePrefix('a:b', 'c');
		const d = envelopePrefix('a', 'b:c');
		expect(a).not.toBe(b);
		expect(c).not.toBe(d);
		expect(envelopePrefixCacheSize()).toBe(4);

		// Invalid inputs (non-strings, NUL control byte, quotes, newlines) throw without polluting cache.
		expect(() => envelopePrefix(/** @type {any} */ (123), 'bar')).toThrow(TypeError);
		expect(() => envelopePrefix('foo', /** @type {any} */ (null))).toThrow(TypeError);
		expect(() => envelopePrefix('a\0b', 'c')).toThrow('invalid character');
		expect(() => envelopePrefix('a', 'b\0c')).toThrow('invalid character');
		expect(() => envelopePrefix('bad"topic', 'ev')).toThrow('invalid character');
		expect(() => envelopePrefix('topic', 'bad\nev')).toThrow('invalid character');
		expect(envelopePrefixCacheSize()).toBe(4);
		expect(envelopePrefixCache.size).toBe(4);
	});

	it('enforces ENVELOPE_CACHE_MAX across many topics under one event (FIFO)', () => {
		for (let i = 0; i < ENVELOPE_CACHE_MAX + 500; i++) {
			envelopePrefix('cell:' + i, 'update');
		}
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
		expect(envelopePrefixCache.size).toBe(1);
		const bucket = /** @type {any} */ (envelopePrefixCache.get('update'));
		expect(bucket.size).toBe(ENVELOPE_CACHE_MAX);
		// Oldest 500 topics evicted; newest 4096 retained.
		expect(bucket.has('cell:0')).toBe(false);
		expect(bucket.has('cell:499')).toBe(false);
		expect(bucket.has('cell:500')).toBe(true);
		expect(bucket.has('cell:' + (ENVELOPE_CACHE_MAX + 499))).toBe(true);
	});

	it('enforces ENVELOPE_CACHE_MAX across adversarial unique events and deletes empty outer buckets', () => {
		for (let i = 0; i < ENVELOPE_CACHE_MAX + 500; i++) {
			envelopePrefix('room', 'ev:' + i);
		}
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
		expect(envelopePrefixCache.size).toBe(ENVELOPE_CACHE_MAX);
		expect(envelopePrefixCache.has('ev:0')).toBe(false);
		expect(envelopePrefixCache.has('ev:499')).toBe(false);
		expect(envelopePrefixCache.has('ev:500')).toBe(true);
		expect(envelopePrefixCache.has('ev:' + (ENVELOPE_CACHE_MAX + 499))).toBe(true);
		for (const inner of /** @type {any} */ (envelopePrefixCache.values())) {
			expect(inner.size).toBeGreaterThan(0);
		}
	});

	it('handles evicting the oldest single-entry event bucket when inserting a new topic into that same event', () => {
		envelopePrefix('t0', 'oldest-ev');
		for (let i = 0; i < ENVELOPE_CACHE_MAX - 1; i++) {
			envelopePrefix('other:' + i, 'bulk-ev');
		}
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);

		// Inserting a second topic under 'oldest-ev' evicts ('t0', 'oldest-ev'), removes
		// the empty 'oldest-ev' outer bucket, and re-inserts 'oldest-ev' with 't1'.
		const p = envelopePrefix('t1', 'oldest-ev');
		expect(p).toBe('{"topic":"t1","event":"oldest-ev","data":');
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
		const bucket = /** @type {any} */ (envelopePrefixCache.get('oldest-ev'));
		expect(bucket).toBeInstanceOf(Map);
		expect(bucket.size).toBe(1);
		expect(bucket.has('t0')).toBe(false);
		expect(bucket.get('t1')).toBe(p);
		expect(envelopePrefix('t1', 'oldest-ev')).toBe(p);
	});

	it('trims by pair count at capacity and continues draining the oldest bucket after refill', () => {
		const half = ENVELOPE_CACHE_MAX / 2;
		envelopePrefix('a', 'remove');
		envelopePrefix('b', 'remove');
		for (let i = 0; i < ENVELOPE_CACHE_MAX - 3; i++) envelopePrefix('t' + i, 'update');
		trimEnvelopePrefixCache();
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX - 1);

		envelopePrefix('c', 'ack');
		trimEnvelopePrefixCache();
		expect(envelopePrefixCacheSize()).toBe(half);
		expect(envelopePrefixCache.has('remove')).toBe(false);
		expect(envelopePrefixCache.get('update')?.keys().next().value).toBe('t' + (half - 2));
		expect(envelopePrefixCache.get('ack')?.has('c')).toBe(true);

		for (let i = 0; i < half; i++) envelopePrefix('fresh:' + i, 'update');
		trimEnvelopePrefixCache();
		expect(envelopePrefixCacheSize()).toBe(half);
		expect(envelopePrefixCache.get('update')?.keys().next().value).toBe('fresh:1');
		expect(envelopePrefixCache.get('ack')?.has('c')).toBe(true);
	});

	it('keeps evicting across map resizes and discards an active walk on clear', () => {
		for (const clear of [clearEnvelopePrefixCache, () => envelopePrefixCache.clear()]) {
			for (let i = 0; i < ENVELOPE_CACHE_MAX * 3; i++) envelopePrefix('item:' + i, 'update');
			expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
			expect(envelopePrefixCache.get('update')?.keys().next().value).toBe('item:' + ENVELOPE_CACHE_MAX * 2);
			clear();
			for (let i = 0; i <= ENVELOPE_CACHE_MAX; i++) envelopePrefix('item:' + i, 'remove');
			expect(envelopePrefixCache.get('remove')?.size).toBe(ENVELOPE_CACHE_MAX);
			expect(envelopePrefixCache.get('remove')?.has('item:0')).toBe(false);
			clearEnvelopePrefixCache();
		}
	});

	it('resynchronizes tracked size after external clear or bucket deletion', () => {
		for (let i = 0; i < ENVELOPE_CACHE_MAX; i++) {
			envelopePrefix('room', 'ev:' + i);
		}
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);

		// A direct deletion bypasses the normal per-pair accounting.
		let removed = 0;
		for (const k of envelopePrefixCache.keys()) {
			if (removed++ >= ENVELOPE_CACHE_MAX / 2) break;
			envelopePrefixCache.delete(k);
		}
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX / 2);

		// Inserting another half fills back to ENVELOPE_CACHE_MAX without premature eviction.
		for (let i = 0; i < ENVELOPE_CACHE_MAX / 2; i++) {
			envelopePrefix('room', 'fresh:' + i);
		}
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
		expect(envelopePrefixCache.size).toBe(ENVELOPE_CACHE_MAX);

		// Direct .clear() on the underlying Map also resynchronizes cleanly.
		envelopePrefixCache.clear();
		expect(envelopePrefixCacheSize()).toBe(0);
		envelopePrefix('after-clear', 'ev');
		expect(envelopePrefixCacheSize()).toBe(1);
	});
});
