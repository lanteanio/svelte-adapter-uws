import { esc } from '../utils.js';
import { envelopePrefixCache } from './state.js';

// Two-level cache for pre-built envelope prefixes: Map<event, Map<topic, string>>.
// Keying outer-by-event, inner-by-topic avoids allocating a combined
// `topic + '\0' + event` string on every cache hit. Total cached (event, topic)
// pairs across all inner maps are bounded by ENVELOPE_CACHE_MAX.
export const ENVELOPE_CACHE_MAX = 4096;

let totalSize = 0;
let lastOuterSize = 0;
function syncTotalSize() {
	totalSize = 0;
	for (const topics of envelopePrefixCache.values()) totalSize += topics.size;
	lastOuterSize = envelopePrefixCache.size;
}

/** The 60-second maintenance sweep frees half the pairs only at capacity. */
export function trimEnvelopePrefixCache() {
	if (envelopePrefixCacheSize() < ENVELOPE_CACHE_MAX) return;
	for (const [event, topics] of envelopePrefixCache) {
		for (const topic of topics.keys()) {
			topics.delete(topic);
			if (--totalSize === ENVELOPE_CACHE_MAX / 2) break;
		}
		if (topics.size === 0) envelopePrefixCache.delete(event);
		if (totalSize === ENVELOPE_CACHE_MAX / 2) break;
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
	let byTopic = envelopePrefixCache.get(event);
	const hit = byTopic?.get(topic);
	if (hit !== undefined) return hit;
	if (envelopePrefixCache.size !== lastOuterSize) syncTotalSize();
	// Let the periodic sweep make space. Replacing an entry on every
	// miss turns a scan larger than the cache into all writes and no hits.
	if (totalSize >= ENVELOPE_CACHE_MAX) return '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
	// Join once on admission so the hot table retains one flat string per
	// pair. Building a rope here retains its intermediate strings as well.
	const prefix = ['{"topic":', esc(topic), ',"event":', esc(event), ',"data":'].join('');
	if (byTopic === undefined) {
		byTopic = new Map();
		envelopePrefixCache.set(event, byTopic);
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
