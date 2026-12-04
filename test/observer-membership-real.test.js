import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import * as handler from './fixture/src/hooks.ws.observer-membership.js';
import * as client from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';

const surfaces = [
	['built runtime', hasUWS, async () => {
		const server = await startRealRuntime({ variant: 'observermembership' });
		return { url: server.wsUrl, stop: () => server.stop() };
	}],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, stop: () => server.close() };
	}],
	['Vite', true, async () => {
		const { bootViteDev } = await import('./helpers/vite-dev.js');
		const server = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + server.port + '/ws', stop: () => server.close() };
	}]
];

for (const [name, enabled, start] of surfaces) {
	describe.runIf(enabled)('observer membership on ' + name, () => {
		let server;
		beforeAll(async () => { server = await start(); }, 120_000);
		afterAll(async () => { await server?.stop(); });

		it('keeps an unheld snapshot out of the roster and serves an admitted participant', async () => {
			const topic = 'observer-' + name.replaceAll(' ', '-');
			const member = await connectRealClient(server.url + '?id=member');
			const observer = await connectRealClient(server.url + '?id=observer');
			let ref = 0;
			const observe = async (type) => {
				const id = ++ref;
				observer.send({ type, topic, ref: id });
				const answer = await observer.waitFor(f => f?.event === 'observation' && f.data?.ref === id, 4000);
				return answer?.parsed.data;
			};
			const join = async (client) => {
				client.send({ type: 'subscribe', topic, ref: ++ref });
				expect(await client.waitFor(f => f?.type === 'subscribed' && f.topic === topic, 4000)).toBeTruthy();
			};
			try {
				await join(member);
				for (const type of ['presence-snapshot', 'cursor-snapshot']) {
					expect(await observe(type)).toMatchObject({
						checks: 0, roster: ['member'], held: false, presenceTap: false, cursorTap: false
					});
				}
				expect(member.frames.some(raw => {
					try { return Object.hasOwn(JSON.parse(raw).data?.joins ?? {}, 'observer'); }
					catch { return false; }
				})).toBe(false);
				await join(observer);
				expect(await observe('presence-snapshot')).toMatchObject({ roster: ['member', 'observer'], held: true, presenceTap: true });
				expect(await observe('cursor-snapshot')).toMatchObject({ roster: ['member', 'observer'], held: true, cursorTap: true });
			} finally {
				member.close();
				observer.close();
			}
		});

		it('refreshes the cursor tap after an asynchronous base grant on open and reconnect', async () => {
			const originalWindow = globalThis.window;
			globalThis.window = /** @type {any} */ ({ location: new URL(server.url.replace('ws:', 'http:')) });
			const topic = 'reconnect-' + name.replaceAll(' ', '-');
			const connection = client.connect({ url: server.url + '?id=cursor-client', reconnectInterval: 50 });
			let opens = 0;
			let tap = false;
			const stopStatus = connection.status.subscribe((value) => {
				if (value !== 'open') return;
				opens++;
				tap = false;
			});
			const stopProbe = client.on('probe').subscribe(frame => {
				if (frame?.event === 'cursor-tap') tap = frame.data.held;
			});
			const stopBase = client.on(topic).subscribe(() => {});
			const stopCursor = cursor(topic).subscribe(() => {});
			const waitForTap = (afterOpen) => expect.poll(() => {
				if (opens <= afterOpen) return false;
				connection.send({ type: 'read-tap', topic });
				return tap;
			}, { timeout: 5000 }).toBe(true);
			try {
				await waitForTap(0);
				const previous = opens;
				connection.send({ type: 'restart-fixture' });
				await waitForTap(previous);
			} finally {
				stopCursor();
				stopBase();
				stopProbe();
				stopStatus();
				connection.close();
				if (originalWindow === undefined) delete globalThis.window;
				else globalThis.window = originalWindow;
			}
		}, 15_000);
	});
}
