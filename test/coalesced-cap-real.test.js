import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { MAX_COALESCED_KEYS_PER_CONNECTION } from '../src/runtime/utils/caps.js';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { createCoalescedCapProbe } from './fixture/src/hooks.ws.coalesced-cap.js';

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS ? describe : describe.skip)('coalesced capacity on ' + surface, () => {
		let server;
		beforeAll(async () => {
			if (surface === 'built') server = await startRealRuntime({ variant: 'coalescedcap' });
			else if (surface === 'testing') {
				const test = await createTestServer({ handler: createCoalescedCapProbe() });
				server = { wsUrl: test.wsUrl, stop: test.close };
			} else {
				const dev = await bootViteDev({ handler: createCoalescedCapProbe(), pluginOptions: { allowedOrigins: '*' } });
				server = { wsUrl: `ws://127.0.0.1:${dev.port}/ws`, stop: dev.close };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });
		it('evicts an undefined oldest key at the configured cap and preserves a latest replacement', async () => {
			const client = await connectRealClient(server.wsUrl);
			try {
				client.send({ type: 'fill' });
				const report = await client.waitFor(frame => frame?.event === 'cap-report', 30000);
				expect(report).not.toBeNull();
				expect(report.parsed.data).toEqual({ updated: true, cap: MAX_COALESCED_KEYS_PER_CONNECTION });
				const events = client.frames.map(frame => JSON.parse(frame)).filter(frame => frame.topic === 'probe').map(frame => frame.event);
				expect(events).toEqual(['cap-hold', 'cap-report']);
			} finally { client.close(); }
		}, 40000);
	});
}
