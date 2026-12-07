import { describe, expect, it } from 'vitest';
import { MAX_QUEUED_REQUESTS } from '../src/runtime/wire.js';
import { connectRealClient, hasUWS, startRealRuntime, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('pressure accounting on the built worker', () => {
	it('accounts lease reports by live connection and caps its subscription contribution', async () => {
		const runtime = await startRealRuntime();
		const clients = [];
		try {
			const { counters, wsConnections } = await import('./fixture/build/handler/state.js');
			const { platform } = await import('./fixture/build/handler/platform.js');
			const { startPressureSampling, stopPressureSampling } = await import('./fixture/build/handler/pressure-metrics.js');
			stopPressureSampling();

			async function connectWithLease() {
				const client = await connectRealClient(runtime.wsUrl);
				clients.push(client);
				client.send({ type: 'hello', caps: ['lease'] });
				expect(await client.waitFor((frame) => frame?.type === 'lease', 5000)).not.toBeNull();
				return client;
			}

			async function reportBacklog(client, queued) {
				const since = client.frames.length;
				client.send({ type: 'request-n', n: queued, queued });
				await expect.poll(() => client.frames.slice(since).some((raw) => JSON.parse(raw).type === 'lease'))
					.toBe(true);
			}

			async function expectLeaseSample(expected) {
				const tick = counters.leaseSaturationTick;
				const previousHook = counters.metricsSampleHook;
				let sampledValue = null;
				try {
					// Read the first completed real sample without racing a second timer tick.
					counters.metricsSampleHook = (sample) => {
						sampledValue = platform.pressure.value;
						stopPressureSampling();
						previousHook?.(sample);
					};
					startPressureSampling({
						memoryHeapUsedRatio: false, publishRatePerSec: false, subscriberRatio: false,
						psiCpuSome: false, psiMemoryFull: false, psiIoFull: false, cpuThrottledRatio: false,
						sampleIntervalMs: 100
					}, { psi: false, cpuThrottle: false });
					await expect.poll(() => sampledValue).toBe(expected);
					expect(counters.leaseSaturationTick).toBe(tick + 1);
				} finally {
					stopPressureSampling();
					counters.metricsSampleHook = previousHook;
				}
			}

			const residentCount = 4;
			for (let index = 0; index < residentCount; index++) await connectWithLease();
			expect(wsConnections.size).toBe(residentCount);
			const [busy, peer] = clients;
			const initialGrant = await peer.waitFor((frame) => frame?.type === 'lease');
			const busyBacklog = 4;
			const busyContribution = busyBacklog / MAX_QUEUED_REQUESTS;
			const expectedPressure = busyContribution / residentCount;

			const firstTick = counters.leaseSaturationTick;
			await reportBacklog(busy, 2);
			expect(counters.leaseSaturationWindowSum).toBe(2 / MAX_QUEUED_REQUESTS);
			await reportBacklog(busy, busyBacklog);
			expect(counters.leaseSaturationTick).toBe(firstTick);
			expect(counters.leaseSaturationWindowSum).toBe(busyContribution);
			await expectLeaseSample(expectedPressure);

			const nextTick = counters.leaseSaturationTick;
			await reportBacklog(busy, busyBacklog);
			const visitor = await connectWithLease();
			// Report maximum saturation (queued = 256 -> reported = 1.0) and close
			// before the sample tick. With an eager latch this would have pinned
			// pressure to (1 + 4/256) / 5 = 0.203125; deducting at close before
			// samplePressure() ticks keeps the worker reading at expectedPressure.
			await reportBacklog(visitor, MAX_QUEUED_REQUESTS);
			expect(wsConnections.size).toBe(residentCount + 1);
			expect(counters.leaseSaturationWindowSum).toBe(busyContribution + 1);
			visitor.ws.close(1000);
			await expect.poll(() => wsConnections.size).toBe(residentCount);
			expect(counters.leaseSaturationTick).toBe(nextTick);
			expect(counters.leaseSaturationWindowSum).toBe(busyContribution);
			await expectLeaseSample(expectedPressure);

			// Solo visitor bypass check: close residents, let a lone visitor report
			// queued=256 and disconnect before the tick -> zero contribution, and a
			// solo reporter joined by 3 healthy peers before the tick folds at 0.25.
			for (const c of clients.splice(0)) c.close();
			await expect.poll(() => wsConnections.size).toBe(0);
			counters.leaseSaturationPeak = 0;
			counters.leaseSaturationWindowSum = 0;

			const soloVisitor = await connectWithLease();
			expect(wsConnections.size).toBe(1);
			await reportBacklog(soloVisitor, MAX_QUEUED_REQUESTS);
			expect(counters.leaseSaturationWindowSum).toBe(1);
			expect(counters.leaseSaturationPeak).toBe(0);
			soloVisitor.ws.close(1000);
			await expect.poll(() => wsConnections.size).toBe(0);
			expect(counters.leaseSaturationWindowSum).toBe(0);
			await expectLeaseSample(0);

			const earlyReporter = await connectWithLease();
			expect(wsConnections.size).toBe(1);
			await reportBacklog(earlyReporter, MAX_QUEUED_REQUESTS);
			expect(counters.leaseSaturationPeak).toBe(0);
			for (let index = 1; index < residentCount; index++) await connectWithLease();
			expect(wsConnections.size).toBe(residentCount);
			await expectLeaseSample(1 / residentCount);

			const topics = Array.from({ length: 103 }, (_, index) => `board:row-${index}`);
			const [subBusy, subPeer] = clients.slice(-2);
			subBusy.send({ type: 'subscribe-batch', topics, ref: 1 });
			for (const topic of topics) {
				expect(await subBusy.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 1 && frame.topic === topic, 5000)).not.toBeNull();
			}
			expect(counters.totalSubscriptions).toBe(topics.length);
			expect(counters.excessSubscriptions).toBe(3);
			const since = subPeer.frames.length;
			subPeer.send({ type: 'request-n', n: 256 });
			await expect.poll(() => subPeer.frames.slice(since).map((text) => JSON.parse(text)).find((frame) => frame.type === 'lease')?.count)
				.toBe(initialGrant?.parsed.count);

			subBusy.close();
			await expect.poll(() => counters.excessSubscriptions).toBe(0);
			expect(counters.totalSubscriptions).toBe(0);
		} finally {
			for (const client of clients) client.close();
			await runtime.stop();
		}
	}, REAL_BOOT_BUDGET_MS);
});
