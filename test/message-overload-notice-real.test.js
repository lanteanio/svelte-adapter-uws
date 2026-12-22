// A flood of refused messages is answered once, not frame by frame: the reply is
// about as large as the frame it refuses, and the server is overloaded already.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const messageAdmission = { perConnectionRate: 1, rateWindowMs: 60_000 };
const surfaces = [
	...(hasUWS ? [
		['built production', async () => {
			const server = await startRealRuntime({ variant: 'messagerate' });
			const { platform } = await import(new URL('./fixture/' + variantOut('messagerate') + '/handler/platform.js', import.meta.url).href);
			return { platform, wsUrl: server.wsUrl, stop: () => server.stop() };
		}],
		['createTestServer', async () => {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ messageAdmission, handler: { message() {} } });
			return { platform: server.platform, wsUrl: server.wsUrl, stop: () => server.close() };
		}]
	] : []),
	// Development counts no metrics.
	['Vite dev', async () => {
		const dev = await bootViteDev({ pluginOptions: { allowedOrigins: '*', messageAdmission }, handler: { message() {} } });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', stop: () => dev.close() };
	}]
];

describe.each(surfaces)('a refused message on %s', (_name, boot) => {
	let server;
	beforeAll(async () => { server = await boot(); }, REAL_BOOT_BUDGET_MS);
	afterAll(() => server?.stop());

	function refused() {
		const text = server.platform?.metrics.serialize();
		return Number(text?.match(/^ws_message_admission_rejected_total\{.*\} (\d+)$/m)?.[1] ?? 0);
	}

	it.each([2, 200])('gets one notice for %i messages in a row, and each one counts', async (sent) => {
		const client = await connectRealClient(server.wsUrl);
		try {
			const before = refused();
			for (let i = 0; i < sent; i++) client.send({ type: 'say', i });
			// A control frame is not refused, so its answer comes after all of them.
			client.send({ type: 'subscribe', topic: 'end', ref: 1 });
			expect(await client.waitFor((frame) => frame?.ref === 1, 5000)).not.toBeNull();
			const notices = client.frames.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === 'message-overloaded');
			expect(notices).toEqual([{ type: 'message-overloaded', reason: 'rate_limit', scope: 'connection', retryAfterMs: expect.any(Number) }]);
			expect(notices[0].retryAfterMs).toBeGreaterThan(50_000);
			if (server.platform) expect(refused() - before).toBe(sent - 1);
		} finally { client.close(); }
	});
});
