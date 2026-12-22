// The per-topic epoch override: the durable half of the relay-gap resync
// signal. relay-receive-real.test.js proves the end-to-end behaviour (a
// confirmed loss mints a generation and the subscribe ack carries it); this
// file pins the override map's own contract, which the wire cannot show:
// the fallback identity, the recency-ordered bound, and the harness reset.

import { describe, it, expect, afterEach } from 'vitest';
import {
	advertiseReplayAuthority,
	processEpoch,
	releaseAdvertisedReplayAuthority,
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

	it('drops the 1,024 longest-undisturbed overrides at the cap', () => {
		for (let i = 0; i < 4096; i++) overrideTopicEpoch('cap-' + i, i);
		overrideTopicEpoch('cap-5', 555555);
		expect(topicEpochValue('cap-0'), 'a full map and a refresh drop nothing').toBe(0);
		overrideTopicEpoch('cap-one-more', 4096);
		expect(dropped('cap-0', 0)).toBe(true);
		expect(dropped('cap-1024', 1024), 'the refreshed override gave its turn to the next one').toBe(true);
		expect(topicEpochValue('cap-1025')).toBe(1025);
		expect(topicEpochValue('cap-5')).toBe(555555);
		expect(topicEpochValue('cap-one-more')).toBe(4096);
		// The next drop waits until the map is full again.
		for (let i = 0; i < 1023; i++) overrideTopicEpoch('refill-' + i, i);
		expect(topicEpochValue('cap-1025')).toBe(1025);
		overrideTopicEpoch('refill-1023', 1023);
		expect(dropped('cap-1025', 1025)).toBe(true);
	});

	it('keeps the epoch of a topic a connection holds until the connection lets go', () => {
		// In the bucket of room:1283, whose override is the first one dropped.
		const held = 'room:2400';
		const owner = {};
		const topics = new Set([held, 'overridden']);
		advertiseReplayAuthority(owner, () => topics);
		try {
			const before = topicEpochValue(held);
			overrideTopicEpoch('room:1283', 1);
			overrideTopicEpoch('overridden', 2);
			for (let round = 0; round < 3; round++) {
				for (let i = 0; i < 4096; i++) overrideTopicEpoch('churn-' + round + '-' + i, i);
				expect(topicEpochValue(held)).toBe(before);
				expect(topicEpochValue('overridden')).toBe(2);
			}
			expect(dropped('room:1283', 1)).toBe(true);
			topics.clear();
			for (let i = 0; i < 4097; i++) overrideTopicEpoch('later-' + i, i);
			expect(topicEpochValue(held)).not.toBe(before);
			expect(dropped('overridden', 2)).toBe(true);
		} finally {
			releaseAdvertisedReplayAuthority(owner);
		}
	});

	it('keeps the epoch of a live ring, and of the neighbours of an abandoned one', () => {
		const topic = 'room:2400';
		const before = topicEpochValue(topic);
		const abandoned = replayAuthority.record('room:1283', before, 1, before);
		replayAuthority.abandon('room:1283', abandoned, before);
		expect(topicEpochValue('room:1283')).not.toBe(before);
		expect(topicEpochValue(topic), 'abandoning a ring moves only its own topic').toBe(before);
		replayAuthority.record(topic, before, 1, before);
		for (let i = 0; i < 4096; i++) overrideTopicEpoch('churn-' + i, i);
		expect(topicEpochValue(topic)).toBe(before);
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
