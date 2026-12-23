// pressure.publishRateFor reports one topic's rate from the last completed
// sample window, so per-topic shedding no longer has to fall back on the whole
// worker's rate. Driven with real publishes and real deliveries: 100 topics at
// 10 messages per second each read about 10/s apiece - not the worker's
// 1000/s - so a per-topic threshold of 100 rejects none of them.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.platform-contract.js';
import { platformContractHooks } from './fixture/src/platform-contract-hooks.js';
import { buildPublishRateTable, topPublishRates, EXACT_ZERO_PUBLISH_RATE, PUBLISH_RATE_TABLE_CAP } from '../src/runtime/utils/pressure.js';

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('publishRateFor on ' + surface, () => {
		let server;
		beforeAll(async () => {
			if (surface === 'built') server = await startRealRuntime({ variant: 'platformcontract' });
			else if (surface === 'testing') {
				const { createTestServer } = await import('../src/testing.js');
				const { TEST_PLATFORM_CONTRACT } = await import('../src/platform-contract.js');
				const test = await createTestServer({ handler: platformContractHooks(TEST_PLATFORM_CONTRACT) });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
			} else {
				const dev = await bootViteDev({ handler });
				const origin = 'http://127.0.0.1:' + dev.port;
				server = { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });

		it('answers per topic from the completed window, then exact zero once the topics go quiet', async () => {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			try {
				const sampled = surface === 'built';
				client.send({ type: 'rate-probe', ref: surface, topics: 100, perTick: 1, durationMs: sampled ? 2600 : 300, quietMs: sampled ? 2300 : 0 });
				const report = (await client.waitFor(frame => frame?.event === 'rate-report' && frame.data.ref === surface, 10000))?.parsed.data;
				expect(report, 'the probe answered').toBeTruthy();
				expect(report.initialRate, 'nothing to answer from before the first window').toBeNull();
				expect(report.invalid).toBe('TypeError');
				expect(report.enumerable).toBe(false);
				expect(report.invalidLimits).toEqual([]);
				// Real deliveries: the probing socket holds all 100 topics.
				const delivered = client.frames.filter(raw => raw.includes('"topic":"rate:')).length;
				expect(delivered).toBeGreaterThan(100);
				if (!sampled) {
					expect(report.rates.every(rate => rate === null)).toBe(true);
					expect(report.cold).toBeNull();
					expect(report.top).toBeNull();
					return;
				}
				expect(report.sampled).toBe(true);
				// Each timer callback publishes exactly once to every topic in
				// the same turn. Check the actual completed window, including
				// when the scheduler delayed a callback on a busy machine.
				expect(report.rates).toHaveLength(100);
				expect(report.publishRate).toBeGreaterThanOrEqual(100);
				expect(report.publishRate % 100).toBe(0);
				expect(delivered).toBeGreaterThanOrEqual(report.publishRate);
				for (const rate of report.rates) {
					expect(rate.exact).toBe(true);
					expect(rate.messagesPerSec).toBe(report.publishRate / report.rates.length);
					expect(rate.deliveriesPerSec).toBe(rate.messagesPerSec);
					expect(rate.bytesPerSec).toBeGreaterThan(0);
				}
				expect(report.rates.filter(rate => rate.messagesPerSec >= 100), 'a per-topic threshold of 100 rejects none').toEqual([]);
				expect(report.topPublishers).toBe(5);
				const { exact, ...each } = report.rates[0];
				expect(report.top.topics).toHaveLength(20);
				expect(report.top.topics[0]).toEqual({ topic: 'rate:0', ...each });
				// The envelopes of rate:20 and later are longer than that of rate:0.
				expect(report.top.omittedMax).toEqual({ ...each, bytesPerSec: Math.max(...report.rates.slice(20).map(rate => rate.bytesPerSec)) });
				expect(report.every.topics).toHaveLength(100);
				expect(report.every.omittedMax, 'nothing is left out').toEqual({ messagesPerSec: 0, bytesPerSec: 0, deliveriesPerSec: 0 });
				expect(report.cold, 'a topic absent from a window that omitted none').toEqual({ messagesPerSec: 0, bytesPerSec: 0, deliveriesPerSec: 0, exact: true });
				expect(report.frozen).toBe(true);
				const quiet = (await client.waitFor(frame => frame?.event === 'rate-quiet' && frame.data.ref === surface, 10000))?.parsed.data;
				expect(quiet?.rate, 'the answer moves with the window').toEqual({ messagesPerSec: 0, bytesPerSec: 0, deliveriesPerSec: 0, exact: true });
			} finally {
				client.close();
			}
		}, 30000);
	});
}

describe('the per-window rate table', () => {
	const rate = (topic, messagesPerSec, bytesPerSec, deliveriesPerSec) => ({ topic, messagesPerSec, bytesPerSec, deliveriesPerSec });

	it('keeps exact records up to its cap and bounds every omitted topic from above', () => {
		const rates = Array.from({ length: PUBLISH_RATE_TABLE_CAP + 3 }, (_, i) => rate('t' + i, PUBLISH_RATE_TABLE_CAP + 3 - i, 10, 1));
		// The omitted tail: per-dimension maxima need not come from one topic.
		rates[PUBLISH_RATE_TABLE_CAP] = rate('t-a', 3, 999, 1);
		rates[PUBLISH_RATE_TABLE_CAP + 1] = rate('t-b', 2, 5, 77);
		rates[PUBLISH_RATE_TABLE_CAP + 2] = rate('t-c', 1, 5, 1);
		const { rates: table, fallback } = buildPublishRateTable(rates);
		expect(table.size).toBe(PUBLISH_RATE_TABLE_CAP);
		expect(table.get('t0')).toEqual({ messagesPerSec: PUBLISH_RATE_TABLE_CAP + 3, bytesPerSec: 10, deliveriesPerSec: 1, exact: true });
		expect(table.has('t-a')).toBe(false);
		expect(fallback).toEqual({ messagesPerSec: 3, bytesPerSec: 999, deliveriesPerSec: 77, exact: false });
		for (const omitted of rates.slice(PUBLISH_RATE_TABLE_CAP)) {
			expect(fallback.messagesPerSec).toBeGreaterThanOrEqual(omitted.messagesPerSec);
			expect(fallback.bytesPerSec).toBeGreaterThanOrEqual(omitted.bytesPerSec);
			expect(fallback.deliveriesPerSec).toBeGreaterThanOrEqual(omitted.deliveriesPerSec);
		}
		expect(Object.isFrozen(fallback) && Object.isFrozen(table.get('t0'))).toBe(true);
	});

	it('ranks as many topics as asked for and bounds each figure of the rest', () => {
		const window = buildPublishRateTable([rate('a', 9, 10, 1), rate('b', 8, 10, 1), rate('c', 7, 90, 1), rate('d', 6, 20, 50), rate('e', 5, 95, 2)], 4);
		expect(topPublishRates(window, 2)).toEqual({
			topics: [rate('a', 9, 10, 1), rate('b', 8, 10, 1)],
			omittedMax: { messagesPerSec: 7, bytesPerSec: 95, deliveriesPerSec: 50 }
		});
		// 'e' is beyond the table, so it is never listed and always bounded.
		const all = topPublishRates(window, 1000);
		expect(all.topics.map(entry => entry.topic)).toEqual(['a', 'b', 'c', 'd']);
		expect(all.omittedMax).toEqual({ messagesPerSec: 5, bytesPerSec: 95, deliveriesPerSec: 2 });
		expect(topPublishRates(buildPublishRateTable([]), 5)).toEqual({ topics: [], omittedMax: { messagesPerSec: 0, bytesPerSec: 0, deliveriesPerSec: 0 } });
	});

	it('answers exact zero for an absent topic only when nothing was omitted', () => {
		const { rates: table, fallback } = buildPublishRateTable([rate('a', 5, 50, 5)], 4);
		expect(table.get('a')).toEqual({ messagesPerSec: 5, bytesPerSec: 50, deliveriesPerSec: 5, exact: true });
		expect(fallback).toBe(EXACT_ZERO_PUBLISH_RATE);
		expect(buildPublishRateTable([], 4).fallback).toBe(EXACT_ZERO_PUBLISH_RATE);
		expect(buildPublishRateTable([rate('a', 5, 50, 5), rate('b', 4, 40, 4)], 1).fallback).toEqual({ messagesPerSec: 4, bytesPerSec: 40, deliveriesPerSec: 4, exact: false });
	});
});
