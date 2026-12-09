// Server-wide wire-id table for shared binary fan-out. A stateless codec marked
// `shared: true` (the mega-lobby world-snapshot tier) is fanned out via cohort uWS
// topics so one publish is two native app.publish calls instead of a per-connection
// walk - which only works if every binary subscriber's 0x03 frame is BYTE-IDENTICAL.
// The only per-connection-varying byte in a stateless frame is the topic-id varint,
// so a shared topic gets ONE id server-wide here, announced to each binary client on
// its cohort subscribe.
//
// Id-space partition: parity-partitioned across the entire safe integer space.
// The per-connection allocator (wire.js allocWireId) hands out positive EVEN
// ids (2, 4, 6...) and NEVER reclaims them (0 stays reserved for WebTransport
// datagram implicit room bindings). This table hands out positive ODD ids
// (1, 3, 5..., stride +2). A connection on both ordinary and shared topics
// keeps ONE id -> topic map; even and odd spaces are provably disjoint without
// paying a 5-byte varint header: the first 64 shared topics fit in 1 varint
// byte (1..127) and the first 8,192 fit in 2 bytes (1..16,383).

import { monotonicNow } from '../runtime.js';
import { emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';

// First server-wide shared id (odd parity: 1, 3, 5...). Per-connection ids use
// even parity (2, 4, 6...), so the two spaces are provably disjoint while
// keeping the first 64 shared topics in a single varint byte.
export const SHARED_WIRE_ID_BASE = 1;

/**
 * Create an isolated server-wide wire-id table: capability-agnostic topic -> id with
 * a cohort refcount. The real handler uses ONE process/worker-global instance (a
 * client only ever talks to its home worker); the in-process test harness creates one
 * PER server so two test servers never co-mingle ids or refcounts.
 * @returns {{ acquire(topic: string): number, release(topic: string): (number | undefined), get(topic: string): (number | undefined), refs(topic: string): number, acquireJson(topic: string): void, releaseJson(topic: string): void, jsonRefs(topic: string): number, cohortRefs(topic: string): number, reset(): void }}
 */
export function createSharedWireIdTable() {
	/** @type {Map<string, { id: number, refs: number }>} */
	const byTopic = new Map();
	/** @type {Map<string, number>} */
	const jsonByTopic = new Map();
	// Monotonic allocator. Never reuses a retired id within a process, so a client
	// still holding a stale announce can never have it re-point to a new topic.
	let nextId = SHARED_WIRE_ID_BASE;
	return {
		acquire(topic) {
			let entry = byTopic.get(topic);
			if (entry === undefined) { entry = { id: nextId, refs: 0 }; nextId += 2; byTopic.set(topic, entry); }
			entry.refs++;
			return entry.id;
		},
		release(topic) {
			const entry = byTopic.get(topic);
			if (entry === undefined) return undefined;
			if (--entry.refs <= 0) {
				byTopic.delete(topic);
				return entry.id;
			}
			return undefined;
		},
		get(topic) {
			const entry = byTopic.get(topic);
			return entry === undefined ? undefined : entry.id;
		},
		refs(topic) {
			const entry = byTopic.get(topic);
			return entry === undefined ? 0 : entry.refs;
		},
		acquireJson(topic) {
			jsonByTopic.set(topic, (jsonByTopic.get(topic) || 0) + 1);
		},
		releaseJson(topic) {
			const n = (jsonByTopic.get(topic) || 0) - 1;
			if (n > 0) jsonByTopic.set(topic, n);
			else jsonByTopic.delete(topic);
		},
		jsonRefs(topic) {
			return jsonByTopic.get(topic) || 0;
		},
		cohortRefs(topic) {
			return (byTopic.get(topic)?.refs || 0) + (jsonByTopic.get(topic) || 0);
		},
		reset() { byTopic.clear(); jsonByTopic.clear(); nextId = SHARED_WIRE_ID_BASE; }
	};
}

// At most this many logical topics per worker remember their cohort capability.
export const MAX_SHARED_TOPICS = 4096;

// Bounded scan window at saturation so a handful of busy topics at the head of
// the map cannot mask idle slots right behind them while keeping admission O(1).
export const SHARED_TOPIC_RECLAIM_SCAN = 16;

// Minimum monotonic interval between full-registry operational warnings.
export const SHARED_TOPICS_FULL_REPORT_INTERVAL_MS = 60_000;

/**
 * Check up to SHARED_TOPIC_RECLAIM_SCAN oldest entries per new subscribed topic
 * at saturation. Rotate occupied entries to the back and reclaim the first idle
 * entry (no native subscribers and no live binary or JSON cohort refs). An occupied slot
 * keeps its cached entry (capability + cohort strings) and current binary wire-id. If a window is occupied, the
 * next admission starts with the following window.
 * @param {Map<string, string | { capability: string, bin: string, binEpoch: string, json: string, jsonEpoch: string }>} topics
 * @param {string} topic
 * @param {{numSubscribers(topic: string): number}} app
 * @param {(topic: string) => number} refs
 */
export function sharedTopicAvailable(topics, topic, app, refs) {
	if (topics.size < MAX_SHARED_TOPICS || topics.has(topic)) return true;
	let scanned = 0;
	for (const [oldTopic, entry] of topics) {
		if (scanned++ >= SHARED_TOPIC_RECLAIM_SCAN) break;
		const occupied = refs(oldTopic) > 0 || app.numSubscribers(oldTopic) > 0;
		topics.delete(oldTopic);
		if (!occupied) return true;
		topics.set(oldTopic, entry);
	}
	return false;
}

/**
 * Create a bounded once-per-window reporter for shared-topic registry saturation.
 * Uses a monotonic clock so wall-clock jumps cannot silence or flood the warning.
 * @param {{ monotonicNow?: () => number, emit?: (record: any) => void }} [options]
 */
export function createSharedTopicsFullReporter({ monotonicNow: clock = monotonicNow, emit = emitOperationalEvent } = {}) {
	let lastEmittedAt = -Infinity;
	let suppressed = 0;
	const report = (active) => {
		try {
			const at = clock();
			if (at >= lastEmittedAt && at - lastEmittedAt < SHARED_TOPICS_FULL_REPORT_INTERVAL_MS) {
				suppressed++;
				return false;
			}
			const skipped = suppressed;
			lastEmittedAt = at;
			suppressed = 0;
			emit({
				source: 'svelte-adapter-uws',
				component: 'runtime.wire',
				event: 'wire.shared-topics.full',
				severity: 'warn',
				dataClass: 'operational',
				message: 'Shared binary topic registry is full; additional subscribed shared topics fall back to JSON.',
				attributes: {
					errorId: ADAPTER_ERROR_IDS.SHARED_TOPICS_FULL,
					limit: MAX_SHARED_TOPICS,
					active,
					suppressed: skipped
				}
			});
			return true;
		} catch {
			/* reporting must not escape the publish path */
			return false;
		}
	};
	report.reset = () => {
		lastEmittedAt = -Infinity;
		suppressed = 0;
	};
	return report;
}

const _defaultFullReporter = createSharedTopicsFullReporter();

/**
 * Emit the bounded full-registry operational warning for the worker singleton.
 * @param {number} active
 * @returns {boolean}
 */
export function reportSharedTopicsFull(active) {
	return _defaultFullReporter(active);
}

/** Test seam: reset the default full-registry throttle window. @internal */
export function _resetSharedTopicsFullReport() {
	_defaultFullReporter.reset();
}

// Process/worker-global default table for the real handler (one server per worker).
const _default = createSharedWireIdTable();

/**
 * Acquire (allocating on first use) the server-wide wire-id for a shared topic and
 * increment its cohort refcount. Call once per connection that joins the topic's
 * binary cohort; pair with releaseSharedWireId when it leaves (or on close).
 * @param {string} topic
 * @returns {number}
 */
export const acquireSharedWireId = _default.acquire;
/**
 * Release one cohort reference; reclaims the entry (retires the id) on the last one
 * and returns the retired numeric id, or undefined if refs remain or no entry existed.
 * Safe to call for a topic with no entry.
 * @param {string} topic
 * @returns {number | undefined}
 */
export const releaseSharedWireId = _default.release;
/**
 * The server-wide wire-id currently assigned to a shared topic, or undefined when it
 * has no live binary cohort (the publish then skips the binary fan-out).
 * @param {string} topic
 * @returns {number | undefined}
 */
export const getSharedWireId = _default.get;
/**
 * Live binary-cohort membership count for a shared topic on this worker (its
 * wire-id refcount), or 0 with no live cohort. The egress charge prices the
 * cohort split with this instead of a native subscriber read.
 * @param {string} topic
 * @returns {number}
 */
export const sharedWireIdRefs = _default.refs;
/**
 * Increment the live JSON-cohort membership count for a shared topic on this worker.
 * @param {string} topic
 */
export const acquireSharedJsonCohort = _default.acquireJson;
/**
 * Decrement the live JSON-cohort membership count for a shared topic on this worker.
 * @param {string} topic
 */
export const releaseSharedJsonCohort = _default.releaseJson;
/**
 * Live JSON-cohort membership count for a shared topic on this worker, or 0
 * when no subscriber on this topic is in a JSON cohort.
 * @param {string} topic
 * @returns {number}
 */
export const sharedJsonCohortRefs = _default.jsonRefs;
/**
 * Total live cohort membership count (binary + JSON) for a shared topic on this
 * worker. Keeps a topic occupied during saturation reclamation until every
 * cohort member finishes leaving.
 * @param {string} topic
 * @returns {number}
 */
export const sharedCohortRefs = _default.cohortRefs;
/** Test seam: clear the default table and reset its allocator. @internal */
export const _resetSharedWireIds = _default.reset;
