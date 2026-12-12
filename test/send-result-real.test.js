import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.platform-contract.js';
import { platformContractHooks } from './fixture/src/platform-contract-hooks.js';

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('programmatic sends on ' + surface, () => {
		let server;
		beforeAll(async () => {
			if (surface === 'built') server = await startRealRuntime({ variant: 'platformcontract' });
			else if (surface === 'testing') {
				const { createTestServer } = await import('../src/testing.js');
				const { TEST_PLATFORM_CONTRACT } = await import('../src/platform-contract.js');
				const test = await createTestServer({ handler: platformContractHooks(TEST_PLATFORM_CONTRACT) });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
			} else {
				const dev = await bootViteDev({ handler });
				const origin = 'http://127.0.0.1:' + dev.port;
				server = { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });

		it('delivers an immediate publish on a new hookless membership', async () => {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			try {
				const topic = 'join.' + surface;
				client.send({ type: 'join-and-send', topic });
				const sent = await client.waitFor(frame => frame?.event === 'immediate' && frame.topic === topic);
				expect(sent?.parsed.data).toBe(topic);
				const result = await client.waitFor(frame => frame?.event === 'join-result');
				expect(result?.parsed.data).toEqual({ removed: true, reason: null, held: 0 });
			} finally { client.close(); }
		});
		it.each(['publish', 'sendTo', 'game', 'advisory'])('contains a socket closed while choosing %s recipients', async (lane) => {
			const subject = await connectRealClient(server.wsUrl, { headers: server.headers });
			const observer = await connectRealClient(server.wsUrl, { headers: server.headers });
			try {
				const members = await subject.waitFor(frame => frame?.event === 'members');
				const ref = surface + ':' + lane;
				observer.send({ type: 'reentrant-send', lane, id: members.parsed.data.id, ref });
				const report = await observer.waitFor(frame => frame?.event === 'reentrant-report' && frame.data.ref === ref);
				expect(report?.parsed.data.error).toBeNull();
				if (lane !== 'publish') expect(report?.parsed.data.aborts).toBe(1);
				const delivered = await observer.waitFor(frame => lane === 'advisory' ? frame?.type === 'reconnect' : frame?.event === 'close-during-send' && frame.data === ref);
				expect(delivered).not.toBeNull();
			} finally { subject.close(); observer.close(); }
		});
		it('reports a closed send as dropped and counts the contained abort', async () => {
			const subject = await connectRealClient(server.wsUrl, { headers: server.headers });
			const observer = await connectRealClient(server.wsUrl, { headers: server.headers });
			try {
				const members = await subject.waitFor(frame => frame?.event === 'members');
				expect(members).not.toBeNull();
				const id = members.parsed.data.id;
				const closed = once(subject.ws, 'close', { signal: AbortSignal.timeout(5000) });
				subject.close();
				await closed;
				let nonce = 0;
				await expect.poll(async () => {
					const ref = String(++nonce);
					observer.send({ type: 'closed-send-report', id, ref });
					const frame = await observer.waitFor(value => value?.event === 'closed-send' && value.data.ref === ref);
					return frame?.parsed.data.report;
				}).toEqual({ result: 2, aborts: 1 });
			} finally {
				subject.close();
				observer.close();
			}
		});
	});
}
