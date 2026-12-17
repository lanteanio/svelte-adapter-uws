import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	ENVELOPE_CACHE_MAX,
	ENVELOPE_CACHE_NAME_MAX,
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

	it('stores entries in Map<event, Map<topic, string>>', () => {
		expect(ENVELOPE_CACHE_MAX).toBeGreaterThanOrEqual(4096);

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

	it.each(['topic', 'event'])('never holds a pair whose %s makes the names longer than the bound', (axis) => {
		const name = (n) => 'r'.repeat(n);
		const pair = (n) => axis === 'topic' ? [name(n), 'reply'] : ['reply', name(n)];
		const over = pair(ENVELOPE_CACHE_NAME_MAX - 4);
		for (let i = 0; i < 3; i++) {
			expect(envelopePrefix(...over)).toBe('{"topic":"' + over[0] + '","event":"' + over[1] + '","data":');
		}
		expect(envelopePrefixCacheSize()).toBe(0);
		expect(() => envelopePrefix(...pair(ENVELOPE_CACHE_NAME_MAX).map((s, i) => i === 0 ? s + '"' : s))).toThrow('invalid character');
		envelopePrefix(...pair(ENVELOPE_CACHE_NAME_MAX - 5));
		expect(envelopePrefixCacheSize()).toBe(1);
	});

	it.each(['topic', 'event'])('admits a busy late %s while resisting a one-pass scan at capacity', (axis) => {
		const pair = i => axis === 'topic' ? ['cell:' + i, 'update'] : ['cell', 'ev:' + i];
		const has = ([topic, event]) => envelopePrefixCache.get(event)?.has(topic) ?? false;
		for (let i = 0; i < ENVELOPE_CACHE_MAX * 3; i++) {
			const [topic, event] = pair(i);
			expect(envelopePrefix(topic, event)).toBe('{"topic":"' + topic + '","event":"' + event + '","data":');
		}
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
		let retained = 0;
		for (let i = 0; i < ENVELOPE_CACHE_MAX; i++) if (has(pair(i))) retained++;
		expect(retained).toBeGreaterThan(ENVELOPE_CACHE_MAX / 2);
		expect(() => envelopePrefix('bad"topic', 'update')).toThrow('invalid character');
		const late = pair(ENVELOPE_CACHE_MAX * 4);
		for (let i = 0; i < 256; i++) envelopePrefix(...late);
		expect(has(late)).toBe(true);
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
		for (const bucket of envelopePrefixCache.values()) expect(bucket.size).toBeGreaterThan(0);
		trimEnvelopePrefixCache();
		expect(has(pair(0))).toBe(false);
		expect(has(pair(ENVELOPE_CACHE_MAX - 1))).toBe(true);
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX / 2);
		const [topic, event] = pair(ENVELOPE_CACHE_MAX);
		envelopePrefix(topic, event);
		expect(has([topic, event])).toBe(true);
		for (const bucket of envelopePrefixCache.values()) expect(bucket.size).toBeGreaterThan(0);
	});

	it('tracks one candidate through the next 128 misses at capacity', () => {
		for (let i = 0; i < ENVELOPE_CACHE_MAX; i++) envelopePrefix('user:' + i, 'ping');
		envelopePrefix('first', 'ping'); // periodic admission
		envelopePrefix('candidate', 'ping');
		envelopePrefix('other', 'ping');
		envelopePrefix('other', 'ping');
		const topics = envelopePrefixCache.get('ping');
		expect(topics.has('other')).toBe(false);
		for (let i = 0; i < 125; i++) envelopePrefix('scan:' + i, 'ping');
		expect(topics.has('candidate')).toBe(false);
		envelopePrefix('candidate', 'ping');
		expect(topics.has('candidate')).toBe(true);
		expect(topics.size).toBe(ENVELOPE_CACHE_MAX);
	});

	it('admits several rooms opened after a full set of cold topics', () => {
		for (let i = 0; i < ENVELOPE_CACHE_MAX; i++) envelopePrefix('user:' + i, 'ping');
		for (let i = 0; i < 16384; i++) envelopePrefix('room:' + (i % 128), 'tick');
		expect(envelopePrefixCache.get('tick')?.size).toBe(128);
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
	});

	it('replaces a single-entry event bucket with a new topic under the same event', () => {
		for (let i = 0; i < ENVELOPE_CACHE_MAX; i++) envelopePrefix('old', 'ev:' + i);
		for (let i = 0; i < 128; i++) envelopePrefix('new', 'ev:0');
		expect(envelopePrefixCache.get('ev:0')?.get('new')).toBe('{"topic":"new","event":"ev:0","data":');
		expect(envelopePrefixCache.get('ev:0')?.has('old')).toBe(false);
		expect(envelopePrefixCacheSize()).toBe(ENVELOPE_CACHE_MAX);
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
