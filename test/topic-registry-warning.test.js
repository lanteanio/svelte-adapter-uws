// The topic-registry cardinality warning names the busiest topics of the open
// publish window, so an operator can find the publisher that is minting topics.
// Driven against the BUILT modules (the instances a running server uses) with
// an operational-event sink capturing the record the warning emits.

import { afterEach, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildFixtureOnce } from './helpers/fixture-build.js';

const builtDir = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), 'build', 'handler');
const SINK = Symbol.for('lantean.operational-event-sink.v1');

afterEach(() => { delete globalThis[SINK]; });

it('reports the five busiest topics of the open window by message count', async () => {
	expect(buildFixtureOnce('default'), 'fixture build must succeed').toBe(true);
	const state = await import(pathToFileURL(path.join(builtDir, 'state.js')).href);
	const metrics = await import(pathToFileURL(path.join(builtDir, 'pressure-metrics.js')).href);
	const privacy = await import(pathToFileURL(path.join(builtDir, '..', 'utils', 'observability-privacy.js')).href);
	const records = [];
	globalThis[SINK] = (record) => { records.push(record); };
	state.topicPublishStats.clear();
	const counts = { quiet: 1, busiest: 90, third: 40, second: 70, fifth: 10, fourth: 20, sixth: 5 };
	for (const [topic, m] of Object.entries(counts)) state.topicPublishStats.set(topic, { m, b: m * 10 });
	try {
		metrics.maybeWarnTopicRegistry(1, 2);
	} finally {
		state.topicPublishStats.clear();
	}
	const warning = records.find((record) => record.event === 'pressure.topic-registry-high');
	expect(warning, 'the warning fired').toBeTruthy();
	expect(warning.attributes.topicCount).toBe(2);
	const ref = (topic) => privacy.privateValueMetadata(topic, 'topic').ref;
	expect(warning.attributes.topPublishers.map((entry) => entry.topic.ref)).toEqual(['busiest', 'second', 'third', 'fourth', 'fifth'].map(ref));
	// The raw names stay out of the record.
	expect(JSON.stringify(warning)).not.toContain('busiest');
	for (const entry of warning.attributes.topPublishers) {
		expect(entry.messagesPerSec).toBeGreaterThanOrEqual(0);
		expect(entry.bytesPerSec).toBeGreaterThanOrEqual(0);
	}
}, 180000);

it('divides by the open window\'s true age once the sampler has opened one', async () => {
	expect(buildFixtureOnce('default'), 'fixture build must succeed').toBe(true);
	const state = await import(pathToFileURL(path.join(builtDir, 'state.js')).href);
	// A module instance of its own: the warning latches once per instance.
	const metrics = await import(pathToFileURL(path.join(builtDir, 'pressure-metrics.js')).href + '?open-window');
	const privacy = await import(pathToFileURL(path.join(builtDir, '..', 'utils', 'observability-privacy.js')).href);
	const records = [];
	globalThis[SINK] = (record) => { records.push(record); };
	const openedBefore = performance.now();
	metrics.startPressureSampling({ sampleIntervalMs: 600000 });
	const openedAfter = performance.now();
	try {
		await new Promise((resolve) => setTimeout(resolve, 250));
		state.topicPublishStats.clear();
		state.topicPublishStats.set('hot', { m: 100, b: 2000 });
		state.topicPublishStats.set('cold', { m: 1, b: 20 });
		const firedBefore = performance.now();
		metrics.maybeWarnTopicRegistry(1, 2);
		const firedAfter = performance.now();
		const warning = records.find((record) => record.event === 'pressure.topic-registry-high');
		const [hot] = warning.attributes.topPublishers;
		expect(hot.topic.ref).toBe(privacy.privateValueMetadata('hot', 'topic').ref);
		// The window is between these two ages old when the warning reads it.
		const youngest = (firedBefore - openedAfter) / 1000;
		const oldest = (firedAfter - openedBefore) / 1000;
		expect(youngest).toBeGreaterThan(0.2);
		expect(hot.messagesPerSec).toBeGreaterThanOrEqual(100 / oldest);
		expect(hot.messagesPerSec).toBeLessThanOrEqual(100 / youngest);
		expect(hot.bytesPerSec).toBeCloseTo(hot.messagesPerSec * 20, 6);
	} finally {
		metrics.stopPressureSampling();
		state.topicPublishStats.clear();
	}
}, 180000);
