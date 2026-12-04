import { describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('pressure accounting on the built worker', () => {
	it('weights one busy connection against its peers and caps its subscription contribution', async () => {
		const runtime = await startRealRuntime();
		const clients = [];
		try {
			const { counters, pressureSnapshot, wsConnections } = await import('./fixture/build/handler/state.js');
			const { startPressureSampling } = await import('./fixture/build/handler/pressure-metrics.js');
			startPressureSampling({
				memoryHeapUsedRatio: false, publishRatePerSec: false, subscriberRatio: false,
				psiCpuSome: false, psiMemoryFull: false, psiIoFull: false, cpuThrottledRatio: false,
				sampleIntervalMs: 200
			}, { psi: false, cpuThrottle: false });
			for (let index = 0; index < 4; index++) {
				const client = await connectRealClient(runtime.wsUrl);
				clients.push(client);
				client.send({ type: 'hello', caps: ['lease'] });
				expect(await client.waitFor((frame) => frame?.type === 'lease', 5000)).not.toBeNull();
			}
			expect(wsConnections.size).toBe(4);
			const [busy, peer] = clients;
			const initialGrant = await peer.waitFor((frame) => frame?.type === 'lease');
			busy.send({ type: 'request-n', n: 256, queued: 256 });
			await expect.poll(() => pressureSnapshot.value, { interval: 20 }).toBeGreaterThan(0);
			expect(pressureSnapshot.value).toBeLessThanOrEqual(0.25);

			const topics = Array.from({ length: 103 }, (_, index) => `board:row-${index}`);
			busy.send({ type: 'subscribe-batch', topics, ref: 1 });
			for (const topic of topics) {
				expect(await busy.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 1 && frame.topic === topic, 5000)).not.toBeNull();
			}
			expect(counters.totalSubscriptions).toBe(topics.length);
			expect(counters.excessSubscriptions).toBe(3);
			const since = peer.frames.length;
			peer.send({ type: 'request-n', n: 256 });
			await expect.poll(() => peer.frames.slice(since).map((text) => JSON.parse(text)).find((frame) => frame.type === 'lease')?.count)
				.toBe(initialGrant?.parsed.count);

			busy.close();
			await expect.poll(() => counters.excessSubscriptions).toBe(0);
			expect(counters.totalSubscriptions).toBe(0);
		} finally {
			for (const client of clients) client.close();
			await runtime.stop();
		}
	}, REAL_BOOT_BUDGET_MS);
});
