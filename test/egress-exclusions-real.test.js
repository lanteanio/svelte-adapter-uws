// A publish that excludes a socket charges the readers that remain, whether that
// socket is live, closing or closed. Every lane that takes an exclusion runs on
// createTestServer, the built server and the in-memory transport.

import { describe, it, expect } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { createScheduler, createFaultEngine, createSeededRng } from '../src/runtime/sim-core.js';
import { createInMemoryApp, createInMemoryUwsHelpers } from '../src/runtime/sim-inmemory.js';
import { hasUWS, connectRealClient, startRealRuntime } from './helpers/real-runtime.js';
import { TOPICS, createHooks } from './fixture/src/hooks.ws.egress-exclusions.js';

const egress = { windowMs: 60000, topic: { deliveries: 5 } };
const fiveEach = Object.fromEntries(TOPICS.map((topic) => [topic, 5]));

function ticksPerTopic(frames) {
	const counts = {};
	for (const frame of frames) {
		if (frame?.event === 'tick') counts[frame.topic] = (counts[frame.topic] ?? 0) + 1;
	}
	return counts;
}

async function readerTicks(wsUrl) {
	const sender = await connectRealClient(wsUrl);
	expect(await sender.waitFor((frame) => frame?.ready, 5000)).not.toBeNull();
	const reader = await connectRealClient(wsUrl);
	try {
		expect(await reader.waitFor((frame) => frame?.ready, 5000)).not.toBeNull();
		sender.close();
		expect(await reader.waitFor((frame) => frame?.finished, 5000)).not.toBeNull();
		return ticksPerTopic(reader.frames.map((raw) => JSON.parse(raw)));
	} finally {
		reader.close();
	}
}

describe('delivery ceiling with an excluded socket', () => {
	it.runIf(hasUWS)('admits five deliveries per topic on createTestServer', async () => {
		const server = await createTestServer({ handler: createHooks(), egress });
		try {
			expect(await readerTicks(server.wsUrl)).toEqual(fiveEach);
		} finally {
			await server.close();
		}
	});

	it.runIf(hasUWS)('admits five deliveries per topic on the built server', async () => {
		const runtime = await startRealRuntime({ variant: 'egressexclusions' });
		try {
			expect(await readerTicks(runtime.wsUrl)).toEqual(fiveEach);
		} finally {
			await runtime.stop();
		}
	}, 120000);

	it('admits five deliveries per topic on the in-memory transport', async () => {
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: createFaultEngine({ rng: createSeededRng(1), faults: {} }) });
		const { open, close } = createHooks();
		const topic = 'closing.wire';
		const membership = (ws) => [app.numSubscribers(topic), ws.isSubscribed(topic)];
		let whileClosing;
		const server = await createTestServer({
			__app: app,
			__uws: createInMemoryUwsHelpers(app),
			egress,
			handler: {
				open,
				close(ws, context) {
					whileClosing ??= membership(ws);
					return close(ws, context);
				}
			}
		});
		try {
			const sender = app.connect();
			await scheduler.run();
			const reader = app.connect();
			await scheduler.run();
			expect(membership(sender.serverWs)).toEqual([2, true]);
			sender.close();
			await scheduler.run();
			await expect.poll(async () => {
				await scheduler.run();
				return reader.json().some((frame) => frame?.finished);
			}).toBe(true);
			expect(whileClosing).toEqual([1, false]);
			expect(ticksPerTopic(reader.json())).toEqual(fiveEach);
		} finally {
			await server.close();
		}
	});
});
