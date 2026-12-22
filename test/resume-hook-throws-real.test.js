// What a client is told about the events it missed when the application's
// `resume` hook throws, on every server surface.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.changing-subscribe-hooks.js';

const boot = {
	async built() {
		const runtime = await startRealRuntime({ variant: 'changingsubhooks' });
		return { url: runtime.wsUrl, close: () => runtime.stop() };
	},
	async 'test server'() {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, close: () => server.close() };
	},
	async 'vite dev'() {
		const vite = await bootViteDev({ handler, preserveHandler: true, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + vite.port + '/ws', close: vite.close };
	}
};

describe.each(Object.keys(boot))('a resume hook that throws on %s', (surface) => {
	describe.skipIf(surface !== 'vite dev' && !hasUWS)('makes the server', () => {
		let server;
		let client;
		beforeAll(async () => {
			server = await boot[surface]();
			client = await connectRealClient(server.url);
		}, 400000);
		afterAll(async () => { client?.close(); await server?.close(); });

		/**
		 * Send one frame to a server whose hook allows the topic 'true#1' and
		 * refuses 'false#1', and list what comes back about the topics.
		 */
		async function answers(frame, last, plan) {
			client.frames.length = 0;
			client.send({ answers: true, failResume: true, ...plan });
			expect(await client.waitFor((f) => f?.event === 'ready', 5000)).not.toBeNull();
			client.frames.length = 0;
			client.send(frame);
			expect(await client.waitFor(last, 5000)).not.toBeNull();
			return client.frames.map((raw) => JSON.parse(raw)).flatMap((f) => {
				if (f.event === 'recovered') return ['asked ' + f.data];
				if (f.event === 'truncated') return ['truncated ' + f.topic];
				if (f.type === 'subscribed') return ['subscribed ' + f.topic];
				if (f.type === 'subscribe-denied') return ['denied ' + f.topic];
				return f.type === 'resumed' ? ['resumed'] : [];
			});
		}

		it.each([['true#1', 'a new topic'], ['granted', 'a topic the connection already holds']])('mark %s as truncated before it is subscribed (%s)', async (topic) => {
			expect(await answers({ type: 'subscribe', topic, ref: 1, recover: { offset: 0 } }, (f) => f?.ref === 1))
				.toEqual(['asked ' + topic, 'truncated __replay:' + topic, 'subscribed ' + topic]);
		});

		it('mark the recovered topics of a batch, but not a refused one or one without an offset', async () => {
			const topics = ['true#2', 'false#2', 'granted', 'null#2'];
			const recover = { 'true#2': { offset: 0 }, 'false#2': { offset: 0 }, granted: { offset: 0 } };
			expect(await answers({ type: 'subscribe-batch', topics, ref: 2, recover }, (f) => f?.ref === 2 && f.topic === 'null#2')).toEqual([
				'asked true#2,granted',
				'truncated __replay:true#2', 'subscribed true#2',
				'denied false#2',
				'truncated __replay:granted', 'subscribed granted',
				'subscribed null#2'
			]);
		});

		it.each([['subscribe', 'true#3'], ['subscribe-batch', 'true#4']])('send no marker for a topic taken away during the recovery (%s)', async (type, topic) => {
			const frame = type === 'subscribe' ? { type, topic, ref: topic, recover: { offset: 0 } } : { type, topics: [topic], ref: topic, recover: { [topic]: { offset: 0 } } };
			expect(await answers(frame, (f) => f?.ref === topic, { revoke: topic })).toEqual(['asked ' + topic, 'denied ' + topic]);
		});

		it('mark each topic handed to the hook before it answers a resume frame', async () => {
			// 'true#5' is not held, so its offset waits for the next subscribe.
			expect(await answers({ type: 'resume', sessionId: 'old', lastSeenSeqs: { granted: 1, 'true#5': 1, 'true#1': 1 } }, (f) => f?.type === 'resumed')).toEqual([
				'asked granted,true#1', 'truncated __replay:granted', 'truncated __replay:true#1', 'resumed'
			]);
		});
	});
});
