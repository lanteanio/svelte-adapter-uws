// The per-topic epoch override: the durable half of the relay-gap resync
// signal. relay-receive-real.test.js proves the end-to-end behaviour (a
// confirmed loss mints a generation and the subscribe ack carries it); this
// file pins the override map's own contract, which the wire cannot show:
// the fallback identity, the recency-ordered bound, and the harness reset.

import { describe, it, expect, afterEach } from 'vitest';
import {
	processEpoch,
	topicEpochValue,
	overrideTopicEpoch,
	replayAuthority,
	resetTopicEpochs
} from '../src/runtime/utils/epoch.js';

afterEach(() => resetTopicEpochs());

/**
 * A topic whose override was dropped answers neither the override nor the
 * process generation its earlier acks carried.
 * @param {string} topic @param {number} override
 */
function dropped(topic, override) {
	const v = topicEpochValue(topic);
	return v !== override && v !== processEpoch();
}

describe('topic epoch overrides', () => {
	it('falls back to the process generation until a topic is overridden', () => {
		expect(topicEpochValue('quiet-topic')).toBe(processEpoch());
		overrideTopicEpoch('loud-topic', 12345);
		expect(topicEpochValue('loud-topic')).toBe(12345);
		expect(topicEpochValue('quiet-topic'), 'an override never leaks onto other topics').toBe(processEpoch());
	});

	it('replaces an override in place', () => {
		overrideTopicEpoch('t', 1);
		overrideTopicEpoch('t', 2);
		expect(topicEpochValue('t')).toBe(2);
	});

	it('advances a shared bucket only when a released replay generation spills', () => {
		const topic = 'room:1283';
		const neighbor = 'room:2400';
		const before = topicEpochValue(topic);
		const delivery = replayAuthority.record(topic, before, 1, before);
		replayAuthority.release(topic, delivery, before);
		const retired = topicEpochValue(topic);
		expect(retired).not.toBe(before);
		expect(topicEpochValue(neighbor)).toBe(before);
		for (let i = 1; i < 4096; i++) overrideTopicEpoch('fresh-' + i, i);
		expect(topicEpochValue(topic)).toBe(retired);
		expect(topicEpochValue(neighbor)).toBe(before);
		overrideTopicEpoch('spill', 4096);
		expect(dropped(topic, retired)).toBe(true);
		expect(topicEpochValue(neighbor)).not.toBe(before);
	});

	it('bounds the map by evicting the longest-undisturbed override', () => {
		// Fill to the cap, refresh a MIDDLE entry, add one more, then keep
		// inserting until the evictions would reach the refreshed entry's
		// ORIGINAL position. A single over-cap insert cannot tell a proper
		// recency refresh from an implementation whose refresh spuriously
		// evicts (or never moves the entry): their end states coincide. Five
		// more inserts separate them - a correct refresh moved cap-5 to the
		// newest end, so the evictions march past its old neighbourhood and
		// take cap-6, while either broken shape loses cap-5 at its original
		// turn.
		for (let i = 0; i < 4096; i++) overrideTopicEpoch('cap-' + i, i);
		overrideTopicEpoch('cap-5', 555555);
		overrideTopicEpoch('cap-one-more', 4096);
		expect(dropped('cap-0', 0), 'the longest-undisturbed override is the one evicted').toBe(true);
		// cap-1 present pins the EXACT cap: one entry under it, the fill loop
		// itself would already have evicted cap-0 and this insert would take
		// cap-1; one entry over it, nothing would be evicted at all.
		expect(topicEpochValue('cap-1'), 'exactly one eviction for exactly one over-cap insert').toBe(1);
		for (let i = 0; i < 5; i++) overrideTopicEpoch('cap-extra-' + i, 5000 + i);
		expect(topicEpochValue('cap-5'), 'the refreshed override outlives its original eviction turn').toBe(555555);
		expect(dropped('cap-6', 6), 'the evictions marched past the refreshed entry to its neighbour').toBe(true);
		expect(topicEpochValue('cap-one-more')).toBe(4096);
		expect(topicEpochValue('cap-4095'), 'entries inside the cap are untouched').toBe(4095);
	});

	it('never lets a dropped override fall back to an earlier generation, however many follow', () => {
		const ack = processEpoch();
		overrideTopicEpoch('lost-relay', 77);
		overrideTopicEpoch('restarted', 88);
		for (let round = 0; round < 3; round++) {
			for (let i = 0; i < 5000; i++) overrideTopicEpoch('churn-' + round + '-' + i, i);
			expect(dropped('lost-relay', 77), 'relay-loss override after churn round ' + round).toBe(true);
			expect(dropped('restarted', 88), 'bumped topic after churn round ' + round).toBe(true);
		}
		// Re-dropping a topic that was overridden again moves it on, never back.
		const first = topicEpochValue('restarted');
		overrideTopicEpoch('restarted', 99);
		for (let i = 0; i < 5000; i++) overrideTopicEpoch('again-' + i, i);
		const second = topicEpochValue('restarted');
		expect([ack, 88, 99, first].includes(second)).toBe(false);
	});

	it('clears every override on reset', () => {
		overrideTopicEpoch('a', 7);
		overrideTopicEpoch('b', 8);
		resetTopicEpochs();
		expect(topicEpochValue('a')).toBe(processEpoch());
		expect(topicEpochValue('b')).toBe(processEpoch());
	});

	it('forgets the overrides dropped at the cap on reset', () => {
		overrideTopicEpoch('dropped', 7);
		for (let i = 0; i < 4096; i++) overrideTopicEpoch('fill-' + i, i);
		expect(dropped('dropped', 7)).toBe(true);
		resetTopicEpochs();
		for (const topic of ['dropped', 'fill-0', 'fill-4095']) expect(topicEpochValue(topic)).toBe(processEpoch());
	});
});
