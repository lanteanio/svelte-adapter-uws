import { esc } from '../utils.js';
import { envelopePrefixCache } from './state.js';

// Two-level cache for pre-built envelope prefixes: Map<event, Map<topic, string>>.
// Keying outer-by-event, inner-by-topic avoids allocating a combined
// `topic + '\0' + event` string on every cache hit. Total cached (event, topic)
// pairs across all inner maps are bounded by ENVELOPE_CACHE_MAX.
export const ENVELOPE_CACHE_MAX = 4096;

// Total cached (event, topic) entries across all inner topic maps, plus the
// last observed outer map size so external trims (handler's 60s maintenance
// sweep or test resets calling `envelopePrefixCache.clear()`) resynchronize
// `totalSize` lazily on the next miss without adding any cost to cache hits.
let totalSize = 0;
let lastOuterSize = 0;

/**
 * Recompute total cached entries across all inner topic maps when external
 * code mutated `envelopePrefixCache` directly (e.g. `.clear()` or periodic trim).
 */
function syncTotalSize() {
	totalSize = 0;
	for (const [ev, inner] of /** @type {Map<string, any>} */ (envelopePrefixCache)) {
		if (inner instanceof Map && inner.size > 0) {
			totalSize += inner.size;
		} else {
			envelopePrefixCache.delete(ev);
		}
	}
	lastOuterSize = envelopePrefixCache.size;
}

/**
 * Build or retrieve the JSON envelope prefix for a topic+event pair.
 * @param {string} topic
 * @param {string} event
 * @returns {string} e.g. '{"topic":"chat","event":"created","data":'
 */
export function envelopePrefix(topic, event) {
	// Check before key coercion, including when a string equivalent is cached.
	if (typeof topic !== 'string' || typeof event !== 'string') throw new TypeError('Topic/event names must be strings.');
	/** @type {Map<string, string> | undefined} */
	let byTopic = /** @type {any} */ (envelopePrefixCache.get(event));
	if (byTopic !== undefined) {
		const hit = byTopic.get(topic);
		if (hit !== undefined) return hit;
	}
	const prefix = '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
	if (envelopePrefixCache.size !== lastOuterSize) syncTotalSize();
	while (totalSize >= ENVELOPE_CACHE_MAX) {
		const oldestEventEntry = envelopePrefixCache.entries().next();
		if (oldestEventEntry.done) {
			totalSize = 0;
			break;
		}
		const [oldestEvent, oldestTopics] = /** @type {[string, Map<string, string>]} */ (/** @type {unknown} */ (oldestEventEntry.value));
		const oldestTopicKey = oldestTopics.keys().next();
		if (oldestTopicKey.done) {
			envelopePrefixCache.delete(oldestEvent);
			continue;
		}
		oldestTopics.delete(oldestTopicKey.value);
		totalSize--;
		if (oldestTopics.size === 0) {
			envelopePrefixCache.delete(oldestEvent);
		}
	}
	// Re-fetch after eviction in case `event` was the oldest single-entry bucket
	// and was removed above.
	byTopic = /** @type {any} */ (envelopePrefixCache.get(event));
	if (byTopic === undefined) {
		byTopic = new Map();
		envelopePrefixCache.set(event, /** @type {any} */ (byTopic));
	}
	byTopic.set(topic, prefix);
	totalSize++;
	lastOuterSize = envelopePrefixCache.size;
	return prefix;
}

/**
 * Clear all cached envelope prefixes and reset tracked entry counts.
 */
export function clearEnvelopePrefixCache() {
	envelopePrefixCache.clear();
	totalSize = 0;
	lastOuterSize = 0;
}

/**
 * Current number of cached (event, topic) prefix entries across all event buckets.
 * @returns {number}
 */
export function envelopePrefixCacheSize() {
	if (envelopePrefixCache.size !== lastOuterSize) syncTotalSize();
	return totalSize;
}
