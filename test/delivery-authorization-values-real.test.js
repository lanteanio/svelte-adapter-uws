import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as handler from './fixture/src/hooks.ws.delivery-reentrant.js';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const surfaces = [
	['production', hasUWS, async () => {
		const server = await startRealRuntime({ variant: 'deliveryreentrant' });
		return { url: server.wsUrl, stop: () => server.stop() };
	}],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, stop: () => server.close() };
	}],
	['Vite', true, async () => {
		const server = await bootViteDev({ handler });
		const origin = 'http://127.0.0.1:' + server.port;
		return { url: 'ws://127.0.0.1:' + server.port + '/ws', headers: { origin }, stop: () => server.close() };
	}]
];

const lanes = ['publish', 'publishWire', 'publishWireBatch', 'batch', 'publishBatched', 'publishGame', 'sendWire', 'sendWireBatch'];

for (const [surface, available, boot] of surfaces) {
	(available ? describe : describe.skip)('publication from a delivery policy on ' + surface, () => {
		let server;
		beforeAll(async () => { server = await boot(); }, 400000);
		afterAll(async () => { await server?.stop(); });

		for (const deferred of [false, true]) {
			it.each(lanes)('%s validates and captures the ' + (deferred ? 'deferred' : 'immediate') + ' call before delivering', async (lane) => {
				const client = await connectRealClient(server.url, { headers: server.headers });
				try {
					const topic = 'policy-value-' + lane + '-' + deferred;
					client.send({ type: 'subscribe', topic, ref: topic });
					expect(await client.waitFor(f => f?.type === 'subscribed' && f.ref === topic, 3000)).not.toBeNull();
					client.send({ type: 'check-policy-value', topic, lane, deferred });
					const report = await client.waitFor(f => f?.event === 'checked' && f.data.topic === topic, 3000);
					expect(report?.parsed.data).toEqual({
						topic, dataRejected: true, seqRejected: ['publishGame', 'sendWireBatch'].includes(lane) ? null : true,
						callsAtReturn: 1, totalCalls: 1
					});
					const targeted = lane === 'sendWire' || lane === 'sendWireBatch';
					// Ordinary Vite publications carry no sequence. The game lane
					// has its own room counter on every surface.
					const stamped = surface !== 'Vite' || lane === 'publishGame';
					const events = client.frames.map(raw => JSON.parse(raw)).filter(f => f.topic === topic && typeof f.event === 'string' && f.event !== 'trigger');
					expect(events.map(f => [f.event, f.data, f.seq])).toEqual([
						['accepted', { value: 'at-call' }, stamped && !targeted ? 1 : undefined],
						['next', null, stamped ? (targeted ? 1 : 2) : undefined]
					]);
				} finally { client.close(); }
			});
		}
	});
}
