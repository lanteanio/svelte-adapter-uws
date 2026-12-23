// A client that connects while the server stops: accepted until the app's
// shutdown hook starts, refused from then on. The same steps run against the
// built server and createTestServer.
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const boots = {
	async built(hooks) {
		const server = await startRealRuntime();
		globalThis.__stopHooks = hooks;
		return {
			url: server.wsUrl,
			drain: () => server.handler.beginDrain(),
			shutdown: () => server.handler.shutdown(),
			async stop() {
				await server.stop();
				delete globalThis.__stopHooks;
			}
		};
	},
	async createTestServer(hooks) {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler: hooks });
		return {
			url: server.wsUrl,
			drain: () => server.platform.__setDraining(true),
			shutdown: () => server.close(),
			stop: () => server.close()
		};
	}
};

/** The status, body and retry hint a new client gets. */
async function connect(url, query = '') {
	const ws = new WebSocket(url + query, { origin: url.replace('ws:', 'http:').replace(/\/ws$/, '') });
	ws.on('error', () => {});
	const [first, response] = await Promise.race([
		once(ws, 'open').then(() => []),
		once(ws, 'unexpected-response')
	]);
	if (first === undefined) return { status: 101, ws };
	let body = '';
	for await (const chunk of response) body += chunk;
	return { status: response.statusCode, body, retryAfter: Number(response.headers['retry-after']) };
}

(hasUWS ? describe : describe.skip).each(Object.keys(boots))('upgrades while the server stops (%s)', (surface) => {
	let server;
	afterEach(async () => { await server?.stop(); server = undefined; });

	it('accepts until the shutdown hook starts, then answers 503 without calling a hook', async () => {
		const seen = [];
		const held = Promise.withResolvers();
		const holding = Promise.withResolvers();
		const stopping = Promise.withResolvers();
		const finish = Promise.withResolvers();
		server = await boots[surface]({
			upgrade({ url }) {
				seen.push('upgrade ' + url);
				if (!url.includes('hold')) return {};
				holding.resolve();
				return held.promise;
			},
			shutdown() { stopping.resolve(); return finish.promise; }
		});

		server.drain();
		const during = await connect(server.url, '?delay');
		expect(during.status).toBe(101);
		const waiting = connect(server.url, '?hold');
		await holding.promise;

		const closed = once(during.ws, 'close');
		const down = server.shutdown();
		await stopping.promise;
		const before = [...seen];
		const refused = await connect(server.url, '?late');
		held.resolve({});
		for (const answer of [refused, await waiting]) {
			expect(answer.status).toBe(503);
			expect(answer.body).toBe('Server is shutting down, please retry');
			expect(answer.retryAfter).toBeGreaterThanOrEqual(2);
			expect(answer.retryAfter).toBeLessThanOrEqual(3);
		}
		expect(seen).toEqual(before);
		expect(during.ws.readyState).toBe(WebSocket.OPEN);

		finish.resolve();
		await closed;
		await down;
	}, 400000);
});
