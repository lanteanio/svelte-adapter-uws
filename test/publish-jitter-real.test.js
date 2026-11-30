import { describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.publish-jitter.js';

const surfaces = [
	['built runtime', hasUWS, async () => startRealRuntime({ variant: 'publishjitter' })],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { wsUrl: server.wsUrl, stop: () => server.close() };
	}],
	['Vite', true, async () => {
		const dev = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*' } });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', stop: () => dev.close() };
	}]
];

for (const [name, enabled, start] of surfaces) {
	(enabled ? describe : describe.skip)(name + ' publish jitter', () => {
		it('delivers every entry with a bounded JSON window on both batch paths', async () => {
			const server = await start();
			try {
				for (const caps of [['batch'], []]) {
					const peer = await connectRealClient(server.wsUrl);
					try {
						peer.send({ type: 'hello', caps });
						peer.send({ type: 'subscribe', topic: 'windows', ref: 'windows' });
						expect(await peer.waitFor(f => f?.type === 'subscribed' && f.topic === 'windows', 3000)).toBeTruthy();
						for (const lane of ['direct', 'batch', 'combined']) {
							peer.send({ type: 'windows', lane });
							const first = lane + '0';
							const last = lane + '6';
							expect(await peer.waitFor(f => f?.event === last || f?.events?.some(e => e.event === last), 3000)).toBeTruthy();
							const frames = peer.frames.map(raw => JSON.parse(raw));
							const delivered = frames.flatMap(f => f.type === 'batch' ? f.events : [f]).filter(f => f.topic === 'windows' && f.event?.startsWith(lane));
							expect(delivered.map(f => f.data)).toEqual([0, 1, 2, 3, 4, 5, 6]);
							expect(delivered.map(f => f.j)).toEqual([60000, 60000, 60000, 12.5, undefined, undefined, undefined]);
							if (lane === 'combined') expect(frames.some(f => f.type === 'batch' && f.events[0]?.event === first)).toBe(caps.includes('batch'));
						}
					} finally { peer.close(); }
				}
			} finally { await server.stop(); }
		}, 120000);
	});
}
