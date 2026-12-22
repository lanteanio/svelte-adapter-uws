import { detachName, esc } from '../utils.js';
import { envelopePrefixCache } from './state.js';

// Two-level cache for pre-built envelope prefixes: Map<event, Map<topic, string>>.
// Keying outer-by-event, inner-by-topic avoids allocating a combined
// `topic + '\0' + event` string on every cache hit. Total cached (event, topic)
// pairs across all inner maps are bounded by ENVELOPE_CACHE_MAX.
export const ENVELOPE_CACHE_MAX = 8192;
// Longest topic plus event, in UTF-16 units, that a pair may have to be held.
export const ENVELOPE_CACHE_NAME_MAX = 512;

let totalSize = 0;
let lastOuterSize = 0;
let fullMisses = 0;
let candidateLife = 0;
let candidateTopic = '';
let candidateEvent = '';
let lastEvent;
let eventTail;

function resetAdmission() {
	fullMisses = candidateLife = 0;
	candidateTopic = candidateEvent = '';
	lastEvent = eventTail = undefined;
}

function syncTotalSize() {
	totalSize = 0;
	resetAdmission();
	for (const topics of envelopePrefixCache.values()) totalSize += topics.size;
	lastOuterSize = envelopePrefixCache.size;
}

/** The 60-second maintenance sweep frees half the pairs only at capacity. */
export function trimEnvelopePrefixCache() {
	if (envelopePrefixCacheSize() < ENVELOPE_CACHE_MAX) return;
	resetAdmission();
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
	const quotedTopic = esc(topic);
	if (event !== lastEvent) {
		eventTail = ',"event":' + esc(event) + ',"data":';
		lastEvent = event;
	}
	// A client can choose a name, for example an RPC id echoed as the event.
	// Build long names on every call so the pair bound also bounds memory.
	if (topic.length + event.length > ENVELOPE_CACHE_NAME_MAX) return '{"topic":' + quotedTopic + eventTail;
	// Give a miss 128 further misses to repeat. A longer rotation also
	// gets a slot occasionally without replacing the cache on every scan.
	if (totalSize >= ENVELOPE_CACHE_MAX) {
		const repeated = candidateLife > 0 && topic === candidateTopic && event === candidateEvent;
		if (!repeated && fullMisses++ % ENVELOPE_CACHE_MAX !== 0) {
			if (!candidateLife) {
				candidateTopic = topic;
				candidateEvent = event;
				candidateLife = 128;
			} else candidateLife--;
			return '{"topic":' + quotedTopic + eventTail;
		}
		candidateLife = 0;
	}
	// Join once on admission so the hot table retains one flat string per
	// pair. Building a rope here retains its intermediate strings as well.
	const prefix = ['{"topic":', quotedTopic, eventTail].join('');
	if (totalSize >= ENVELOPE_CACHE_MAX) {
		// Validate the new pair above before dropping a good one.
		const oldest = envelopePrefixCache.keys().next().value;
		const topics = envelopePrefixCache.get(oldest);
		topics.delete(topics.keys().next().value);
		if (topics.size === 0) {
			envelopePrefixCache.delete(oldest);
			if (oldest === event) byTopic = undefined;
		}
		totalSize--;
	}
	detachName(topic);
	if (byTopic === undefined) {
		detachName(event);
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
	resetAdmission();
}

/**
 * Current number of cached (event, topic) prefix entries across all event buckets.
 * @returns {number}
 */
export function envelopePrefixCacheSize() {
	if (envelopePrefixCache.size !== lastOuterSize) syncTotalSize();
	return totalSize;
}
