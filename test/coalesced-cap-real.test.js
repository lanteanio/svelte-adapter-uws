import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { MAX_COALESCED_KEYS_PER_CONNECTION } from '../src/runtime/utils/caps.js';
import { RELAY_RESYNC_CAP } from '../src/runtime/utils/skipped-events.js';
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
				client.send({ type: 'hello', caps: [RELAY_RESYNC_CAP] });
				client.send({ type: 'subscribe', topic: 'rows', ref: 1 });
				expect(await client.waitFor(frame => frame?.type === 'subscribed', 3000)).not.toBeNull();
				client.send({ type: 'fill' });
				// The hold and every key but the evicted one, and the notice, which may overtake the last of them.
				const last = client.frames.length + 1 + MAX_COALESCED_KEYS_PER_CONNECTION + 1;
				await expect.poll(() => client.frames.length, { timeout: 30000 }).toBe(last);
				const frames = client.frames.map(raw => JSON.parse(raw)).filter(frame => frame.event?.startsWith('cap-'));
				expect(frames.slice(0, 3).map(frame => frame.event)).toEqual(['cap-hold', 'cap-report', 'cap-tail']);
				expect(frames[1].data).toEqual({ updated: true, cap: MAX_COALESCED_KEYS_PER_CONNECTION });
				expect(frames.some(frame => frame.event === 'cap-evicted')).toBe(false);
				expect(frames).toHaveLength(1 + MAX_COALESCED_KEYS_PER_CONNECTION);
				// Nothing replaces the evicted value, so the client is told to load again.
				expect(client.frames.filter(raw => raw.includes('__realtime.gap')).map(raw => JSON.parse(raw).topic)).toEqual(['rows']);
			} finally { client.close(); }
		}, 40000);
	});
}
