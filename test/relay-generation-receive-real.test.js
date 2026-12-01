// Versioned-only receiver history keeps first-frame loss proofs exact.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const describeUWS = hasUWS ? describe : describe.skip;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
describeUWS('versioned relay generations (built runtime)', () => {
	let server, state, attachedAt, trackingWasEnabled;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default', env: { ORIGIN: undefined, TRUSTED_PROXIES: undefined, CLUSTER_WORKERS: undefined } });
		state = await import(pathToFileURL(path.join(fixtureDir, variantOut('default'), 'handler', 'state.js')).href);
		expect(state.originStreams.size, 'Versioned controls require a fresh receiver history').toBe(0);
		trackingWasEnabled = state.streamTracking.enabled;
		state.streamTracking.enabled = true;
		server.handler.markRelayAttached();
		attachedAt = state.relayAttach.at;
		expect(Number.isFinite(attachedAt)).toBe(true);
	}, 400000);
	afterAll(async () => { if (state) state.streamTracking.enabled = trackingWasEnabled; await server?.stop(); });

	it.each(['single', 'batch'])('carries separate generations through the real %s receive path', async lane => {
		const topic = 'relay-recv-generation:' + lane;
		const ws = new WebSocket(server.wsUrl);
		const frames = [];
		ws.on('message', data => { try { frames.push(JSON.parse(data.toString())); } catch {} });
		try {
			await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
			ws.send(JSON.stringify({ type: 'hello', caps: ['relay.resync:1'] }));
			ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
			await expect.poll(() => frames.some(frame => frame.type === 'subscribed' && frame.topic === topic)).toBe(true);
			// Generation counters are per worker, so distinct topics take distinct ids.
			const first = lane === 'single' ? 1 : 3;
			const deliver = (ord, generation) => {
				const seq = 1000 + ord * 7;
				const envelope = JSON.stringify({ topic, event: 'tick', data: { ord }, seq });
				if (lane === 'single') server.handler.relayPublish(topic, envelope, false, seq, undefined, undefined, undefined, 81, ord, attachedAt + 1000, generation);
				else server.handler.relayPublishBatched([{ topic, env: envelope, seq, origin: 81, ord, birth: attachedAt + 1000, generation }], false);
			};
			const gaps = () => state.takeConfirmedGaps(state.originStreams, Number.MAX_SAFE_INTEGER, state.GAP_CONFIRM_MS).filter(gap => gap.topic === topic);
			deliver(1, first); deliver(3, first);
			deliver(1, first + 1);
			deliver(99, first);
			expect(state.originStreams.get(topic).get(81).generation).toBe(first + 1);
			expect(gaps()).toEqual([]);
			deliver(3, first + 1);
			expect(gaps()).toEqual([{ topic, origin: 81, from: 2, to: 2, count: 1 }]);
			await expect.poll(() => frames.some(frame => frame.topic === '__replay:' + topic && frame.event === 'rehydrate')).toBe(true);
		} finally { ws.terminate(); }
	}, 30000);
});
