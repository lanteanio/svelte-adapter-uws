// A server-initiated revocation reaching the bundled client: the server closes
// with 4403 and one reason token, and the client reports it on `revoked`,
// marks the failure TERMINAL and does not reconnect. A token the client does
// not know arrives as it was sent; a 4403 with free text is a plain refusal.
// Runs on the built runtime, createTestServer and Vite dev.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as client from '../src/client.js';
import * as fixtureHandler from './fixture/src/hooks.ws.revoke.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const surfaces = [
	{
		name: 'built runtime',
		enabled: hasUWS,
		async start() {
			const server = await startRealRuntime({ variant: 'revoke' });
			return { wsUrl: server.wsUrl, stop: () => server.stop() };
		}
	},
	{
		name: 'createTestServer',
		enabled: hasUWS,
		async start() {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler: fixtureHandler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite dev',
		enabled: true,
		async start() {
			const dev = await bootViteDev({ handler: fixtureHandler, pluginOptions: { allowedOrigins: '*' } });
			return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', stop: () => dev.close() };
		}
	}
];

/** Resolve once the store holds a value the predicate accepts. */
function until(store, predicate, ms = 5000) {
	return new Promise((resolve, reject) => {
		let stop = () => {};
		const timer = setTimeout(() => { stop(); reject(new Error('store deadline')); }, ms);
		stop = store.subscribe((value) => {
			if (!predicate(value)) return;
			clearTimeout(timer);
			queueMicrotask(() => stop());
			resolve(value);
		});
	});
}

for (const surface of surfaces) {
	(surface.enabled ? describe : describe.skip)('connection revocation on ' + surface.name, () => {
		let server;
		let watcher;
		let nonce = 0;
		beforeAll(async () => {
			server = await surface.start();
			watcher = await connectRealClient(server.wsUrl);
		}, 120_000);
		afterAll(async () => {
			watcher?.close();
			await server?.stop();
		});

		async function opens() {
			const id = ++nonce;
			watcher.send({ type: 'opens', nonce: id });
			const answer = await watcher.waitFor((f) => f?.topic === 'rpc' && f.data?.nonce === id, 3000);
			return answer.parsed.data.opens;
		}

		async function revokeWith(reason) {
			const connection = client.connect({ url: server.wsUrl, reconnectInterval: 50 });
			await until(connection.status, (s) => s === 'open');
			connection.send({ type: 'revoke', code: 4403, reason });
			await until(connection.status, (s) => s === 'failed');
			const openedBefore = await opens();
			// Long enough for several reconnect attempts at the 50 ms interval.
			await pause(500);
			const reconnected = (await opens()) !== openedBefore;
			let revoked;
			let failure;
			connection.revoked.subscribe((v) => { revoked = v; })();
			connection.failure.subscribe((v) => { failure = v; })();
			connection.close();
			return { revoked, failure, reconnected };
		}

		for (const token of ['session_revoked', 'user_banned', 'tenant_suspended', 'replaced', 'policy', 'device_lost']) {
			it('surfaces ' + token + ' and does not reconnect', async () => {
				const { revoked, failure, reconnected } = await revokeWith(token);
				expect(revoked).toEqual({ code: 4403, reason: token });
				expect(failure).toMatchObject({ kind: 'ws-close', class: 'TERMINAL', code: 4403 });
				expect(reconnected).toBe(false);
			}, 30_000);
		}

		it('treats a 4403 with free text as a plain refusal', async () => {
			const { revoked, failure, reconnected } = await revokeWith('Forbidden: no access');
			expect(revoked).toBeNull();
			expect(failure).toMatchObject({ class: 'TERMINAL', code: 4403 });
			expect(reconnected).toBe(false);
		}, 30_000);
	});
}
