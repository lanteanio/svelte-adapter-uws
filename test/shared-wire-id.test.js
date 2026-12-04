// The server-wide wire-id table for shared binary fan-out: one id per shared topic,
// partitioned above the per-connection id space, refcounted by cohort membership.

import { describe, it, expect, afterEach } from 'vitest';
import {
	acquireSharedWireId, releaseSharedWireId, getSharedWireId, _resetSharedWireIds,
	SHARED_WIRE_ID_BASE, MAX_SHARED_TOPICS, SHARED_TOPIC_RECLAIM_SCAN,
	SHARED_TOPICS_FULL_REPORT_INTERVAL_MS, sharedTopicAvailable, createSharedTopicsFullReporter
} from '../src/runtime/handler/shared-wire-id.js';
import { ADAPTER_ERROR_IDS } from '../src/runtime/error-registry.js';
import { MAX_SUBSCRIPTIONS_PER_CONNECTION } from '../src/runtime/utils/caps.js';

describe('shared wire-id table', () => {
	afterEach(() => _resetSharedWireIds());

	it('partitions global ids far above the per-connection id space', () => {
		// The client keeps one id -> topic map per connection, so a global id must
		// never equal a per-connection id. Per-connection ids are monotonic and
		// unreclaimed (wire.js allocWireId), so the base sits at 2^32 - a per-connection
		// counter would exhaust the worker heap (2^32 live byName entries) long before
		// reaching it, and the base is far above the concurrent-subscription cap too.
		expect(SHARED_WIRE_ID_BASE).toBeGreaterThan(MAX_SUBSCRIPTIONS_PER_CONNECTION);
		expect(acquireSharedWireId('room')).toBe(SHARED_WIRE_ID_BASE);
	});

	it('assigns one stable id per topic and increments per distinct topic', () => {
		const a1 = acquireSharedWireId('a');
		const a2 = acquireSharedWireId('a'); // same topic -> same id, refs now 2
		const b1 = acquireSharedWireId('b');
		expect(a1).toBe(a2);
		expect(b1).toBe(a1 + 1);
		expect(getSharedWireId('a')).toBe(a1);
		expect(getSharedWireId('b')).toBe(b1);
	});

	it('getSharedWireId returns undefined for a topic with no live cohort', () => {
		expect(getSharedWireId('nope')).toBeUndefined();
	});

	it('reclaims the entry only when the last cohort reference is released', () => {
		acquireSharedWireId('a'); // refs 1
		acquireSharedWireId('a'); // refs 2
		releaseSharedWireId('a'); // refs 1
		expect(getSharedWireId('a')).toBe(SHARED_WIRE_ID_BASE);
		releaseSharedWireId('a'); // refs 0 -> reclaimed
		expect(getSharedWireId('a')).toBeUndefined();
	});

	it('retires a reclaimed id - a re-shared topic draws a fresh id, never reused', () => {
		const first = acquireSharedWireId('a');
		releaseSharedWireId('a'); // reclaimed
		const reshared = acquireSharedWireId('a');
		expect(reshared).toBeGreaterThan(first); // monotonic, no reuse
	});

	it('release is a safe no-op for an unknown topic', () => {
		expect(() => releaseSharedWireId('ghost')).not.toThrow();
		expect(getSharedWireId('ghost')).toBeUndefined();
	});

	it('reclaims an idle slot behind busy head entries within its bounded scan window', () => {
		const topics = new Map();
		const active = new Set();
		for (let i = 0; i < MAX_SHARED_TOPICS; i++) {
			const name = 't:' + i;
			topics.set(name, 'cap:1');
			if (i !== SHARED_TOPIC_RECLAIM_SCAN - 1) active.add(name);
		}
		const app = { numSubscribers: (t) => (active.has(t) ? 1 : 0) };
		const refs = (t) => (active.has(t) ? 1 : 0);

		expect(sharedTopicAvailable(topics, 'incoming', app, refs)).toBe(true);
		expect(topics.size).toBe(MAX_SHARED_TOPICS - 1);
		expect(topics.has('t:' + (SHARED_TOPIC_RECLAIM_SCAN - 1))).toBe(false);
		expect(topics.has('t:0')).toBe(true);
	});

	it('advances through an occupied window and reclaims an idle slot on the next admission', () => {
		const topics = new Map();
		for (let i = 0; i < MAX_SHARED_TOPICS; i++) topics.set('t:' + i, 'cap:1');
		const idle = 't:' + SHARED_TOPIC_RECLAIM_SCAN;
		const refs = (topic) => topic === idle ? 0 : 1;
		const app = { numSubscribers: () => 0 };

		expect(sharedTopicAvailable(topics, 'incoming', app, refs)).toBe(false);
		expect(topics.size).toBe(MAX_SHARED_TOPICS);
		expect(topics.keys().next().value).toBe(idle);

		expect(sharedTopicAvailable(topics, 'incoming', app, refs)).toBe(true);
		expect(topics.size).toBe(MAX_SHARED_TOPICS - 1);
		expect(topics.has('t:0')).toBe(true);
		expect(topics.has(idle)).toBe(false);
	});

	it('returns false without evicting when all scanned candidates are occupied', () => {
		const topics = new Map();
		for (let i = 0; i < MAX_SHARED_TOPICS; i++) topics.set('busy:' + i, 'cap:1');
		let nativeCalls = 0;
		const app = { numSubscribers: () => { nativeCalls++; return 1; } };
		const refs = () => 1;

		expect(sharedTopicAvailable(topics, 'overflow', app, refs)).toBe(false);
		expect(topics.size).toBe(MAX_SHARED_TOPICS);
		// Occupied binary cohort refs short-circuit in JS without crossing into app.numSubscribers.
		expect(nativeCalls).toBe(0);
	});

	it('throttles full-registry diagnostics once per monotonic window and reports suppressed repeats', () => {
		let clock = 0;
		const seen = [];
		const report = createSharedTopicsFullReporter({
			monotonicNow: () => clock,
			emit: (record) => seen.push(record)
		});

		expect(report(MAX_SHARED_TOPICS)).toBe(true);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			source: 'svelte-adapter-uws',
			component: 'runtime.wire',
			event: 'wire.shared-topics.full',
			severity: 'warn',
			dataClass: 'operational',
			attributes: {
				errorId: ADAPTER_ERROR_IDS.SHARED_TOPICS_FULL,
				limit: MAX_SHARED_TOPICS,
				active: MAX_SHARED_TOPICS,
				suppressed: 0
			}
		});

		clock = SHARED_TOPICS_FULL_REPORT_INTERVAL_MS - 1;
		expect(report(MAX_SHARED_TOPICS)).toBe(false);
		expect(report(MAX_SHARED_TOPICS)).toBe(false);
		expect(seen).toHaveLength(1);

		clock = SHARED_TOPICS_FULL_REPORT_INTERVAL_MS;
		expect(report(MAX_SHARED_TOPICS)).toBe(true);
		expect(seen).toHaveLength(2);
		expect(seen[1].attributes.suppressed).toBe(2);
	});

	it('contains clock and emit throws inside createSharedTopicsFullReporter', () => {
		const throwingClock = createSharedTopicsFullReporter({
			monotonicNow: () => { throw new Error('clock boom'); },
			emit: () => {}
		});
		expect(throwingClock(MAX_SHARED_TOPICS)).toBe(false);

		const throwingEmit = createSharedTopicsFullReporter({
			monotonicNow: () => 1000,
			emit: () => { throw new Error('emit boom'); }
		});
		expect(throwingEmit(MAX_SHARED_TOPICS)).toBe(false);
	});
});
