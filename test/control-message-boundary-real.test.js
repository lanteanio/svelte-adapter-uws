import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.control-boundary.js';

const surfaces = [
	['production', hasUWS, async () => {
		const server = await startRealRuntime({ variant: 'controlboundary' });
		return { url: server.wsUrl, stop: () => server.stop() };
	}],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, stop: () => server.close() };
	}],
	['Vite', true, async () => {
		const server = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + server.port + '/ws', stop: () => server.close() };
	}]
];

for (const [name, enabled, start] of surfaces) {
	describe.runIf(enabled)('control message error handling on ' + name, () => {
		let server;
		beforeAll(async () => { server = await start(); }, 120_000);
		afterAll(async () => { await server?.stop(); });

		it('closes the failed completion once and preserves raw and parsed application delivery', async () => {
			let failing;
			let healthy;
			try {
				failing = await connectRealClient(server.url);
				healthy = await connectRealClient(server.url);
				failing.send({ type: 'arm-reply' });
				expect(await failing.waitFor(frame => frame?.event === 'armed')).toBeTruthy();
				let closeCount = 0;
				const closed = new Promise(resolve => failing.ws.on('close', (code, reason) => {
					closeCount++;
					if (closeCount === 1) resolve([code, reason.toString()]);
				}));
				failing.send({ type: 'reply', ref: 1, data: 'ok' });
				await expect(closed).resolves.toEqual([1011, 'Message handling error']);
				expect(closeCount).toBe(1);
				expect(failing.frames.some(raw => JSON.parse(raw)?.event === 'application')).toBe(false);

				const bigPad = 'x'.repeat(9000);
				for (const [raw, parsed] of [
					['{"type":', null],
					['[{"y":0}]', null],
					['{"sync":1}', null],
					[`{"sync":"${bigPad}"}`, null],
					[`{"types":"${bigPad}"}`, null],
					['{"type":"application"}', 'application']
				]) {
					healthy.send(raw);
					const application = await healthy.waitFor(f => f?.event === 'application' && f.data.raw === raw);
					expect(application?.parsed.data.parsed).toBe(parsed);
				}
			} finally {
				failing?.close();
				healthy?.close();
			}
		});

		it('denies a deeply nested non-string subscribe-batch entry without closing the socket', async () => {
			const client = await connectRealClient(server.url);
			let closed = false;
			client.ws.once('close', () => { closed = true; });
			try {
				const depth = 4060;
				const frame = '{"type":"subscribe-batch","ref":7,"topics":[' + '['.repeat(depth) + ']'.repeat(depth) + ',"ok"]}';
				expect(Buffer.byteLength(frame)).toBeLessThan(8192);
				client.send(frame);

				const denied = await client.waitFor(f => f?.type === 'subscribe-denied' && f.ref === 7);
				expect(denied?.parsed).toEqual({ type: 'subscribe-denied', topic: '', ref: 7, reason: 'INVALID_TOPIC' });

				const subscribed = await client.waitFor(f => f?.type === 'subscribed' && f.ref === 7 && f.topic === 'ok');
				expect(subscribed?.parsed.topic).toBe('ok');
				expect(closed).toBe(false);

				client.send('{"type":"application","nonce":"after-nested"}');
				const application = await client.waitFor(f => f?.event === 'application' && f.data.raw === '{"type":"application","nonce":"after-nested"}');
				expect(application?.parsed.data.parsed).toBe('application');
			} finally {
				client.close();
			}
		});
	});
}
