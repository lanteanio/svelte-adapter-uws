import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as handler from './fixture/src/hooks.ws.delivery-reentrant.js';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';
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

describe.each(serverSurfaces)('a JSON.rawJSON value under a delivery policy on %s', (_name, boot) => {
	const decided = [];
	let server, client;
	beforeAll(async () => {
		server = await boot();
		server.platform.authorizeDelivery((_ws, { topic, data }) => { decided.push([topic, data]); return true; });
		client = await connectRealClient(server.wsUrl);
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { client?.close(); await server?.stop(); });

	const codec = { capability: 'raw:1', schemaVersion: 1, encode: () => null };
	it.each([
		['publish', (platform, topic, data) => platform.publish(topic, 'order', data)],
		['publishWire', (platform, topic, data) => platform.publishWire(topic, 'order', data, codec)],
		['publishGame', (platform, topic, data) => platform.publishGame({}, topic, 'order', data)],
		['deliverReceived', (platform, topic, data) => platform.deliverReceived(topic, 'order', data)],
		['sendTo', (platform, topic, data) => platform.sendTo(() => true, topic, 'order', data)]
	])('%s shows the policy the value the client reads', async (topic, send) => {
		client.send({ type: 'subscribe', topic, ref: 1 });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic, 3000)).not.toBeNull();
		send(server.platform, topic, { id: JSON.rawJSON('12345678901234567890'), nested: { price: JSON.rawJSON('1.10') } });
		const frame = await client.waitFor((sent) => sent?.topic === topic && sent.event === 'order', 3000);
		expect(client.frames.find((raw) => raw.includes('"order"') && raw.includes(topic))).toContain('"data":{"id":12345678901234567890,"nested":{"price":1.10}}');
		expect(decided).toContainEqual([topic, frame.parsed.data]);
	});
});
