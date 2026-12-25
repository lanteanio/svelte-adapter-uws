// A client that leaves and joins a presence room in turn, on every server
// surface: the join after the first waits, then lands, and a client that is
// gone by then stays out.

import { afterEach, describe, expect, it } from 'vitest';
import * as handler from './fixture/src/hooks.ws.presence.js';
import { hasUWS, connectRealClient, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const surfaces = {
	testing: async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ authorizeWireSubscribe: false, handler });
		return { url: server.wsUrl, stop: () => server.close() };
	},
	vite: async () => {
		const dev = await bootViteDev({ handler, pluginOptions: { authorizeWireSubscribe: false } });
		return { url: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
	},
	built: async () => {
		const server = await startRealRuntime({ variant: 'presence' });
		return { url: server.wsUrl, stop: () => server.stop() };
	}
};

for (const [name, start] of Object.entries(surfaces)) {
	describe.skipIf(name !== 'vite' && !hasUWS)('repeated presence joins on ' + name, () => {
		let server;
		const clients = [];
		afterEach(async () => {
			for (const client of clients.splice(0)) client.close();
			await server?.stop();
			server = null;
		});

		const connect = async (token) => {
			const client = await connectRealClient(server.url, { headers: { ...server.headers, cookie: 'token=' + token } });
			clients.push(client);
			return client;
		};
		const parsed = (client) => client.frames.map((raw) => JSON.parse(raw));
		const rosters = (client) => parsed(client).filter((frame) => frame.event === 'state');

		it('paces the joins of one client and keeps the room right', async () => {
			server = await start();
			const peer = await connect('peer');
			peer.send({ type: 'subscribe', topic: 'pace', ref: 1 });
			expect(await peer.waitFor((frame) => frame?.event === 'state', 3000)).not.toBeNull();

			const client = await connect('turner');
			const started = performance.now();
			for (let ref = 1; ref <= 200; ref++) {
				client.send({ type: 'subscribe', topic: 'pace', ref });
				client.send({ type: 'unsubscribe', topic: 'pace' });
			}
			client.send({ type: 'subscribe', topic: 'pace', ref: 201 });
			// The subscription itself never waits.
			expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 201, 5000)).not.toBeNull();
			const last = await client.waitFor(() => rosters(client).some((frame, i) => i > 0 && 'turner' in frame.data), 5000);
			expect(last).not.toBeNull();
			const cooldowns = Math.ceil((performance.now() - started) / 250);
			expect(rosters(client).length).toBeLessThanOrEqual(cooldowns + 1);
			expect(Object.keys(rosters(client).at(-1).data).sort()).toEqual(['peer', 'turner']);
			await expect.poll(() => parsed(peer).filter((frame) => frame.event === 'diff').map((frame) => 'turner' in frame.data.joins).at(-1)).toBe(true);

			// Gone before its turn comes: it stays out.
			client.send({ type: 'unsubscribe', topic: 'pace' });
			client.send({ type: 'subscribe', topic: 'pace', ref: 202 });
			expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 202, 5000)).not.toBeNull();
			client.send({ type: 'unsubscribe', topic: 'pace' });
			await new Promise((resolve) => setTimeout(resolve, 600));
			expect(Object.keys(parsed(peer).filter((frame) => frame.event === 'diff').at(-1).data.leaves)).toEqual(['turner']);
			const late = await connect('late');
			late.send({ type: 'subscribe', topic: 'pace', ref: 1 });
			expect(await late.waitFor((frame) => frame?.event === 'state', 3000)).not.toBeNull();
			expect(Object.keys(rosters(late)[0].data).sort()).toEqual(['late', 'peer']);
		}, 30000);

		it('sends one client that floods snapshot requests no more than its budget', async () => {
			server = await start();
			const client = await connect('flood');
			const started = performance.now();
			// More rooms than the budget, so that no room waits for its own cooldown.
			for (let i = 0; i < 12_000; i++) {
				client.send({ type: 'presence-snapshot', topic: 'flood-' + i % 1000 });
				if (i % 200 === 199) await new Promise((resolve) => setImmediate(resolve));
			}
			client.send({ type: 'subscribe', topic: 'flood-end', ref: 1 });
			expect(await client.waitFor((frame) => frame?.type === 'subscribed', 20_000)).not.toBeNull();
			const allowed = 240 + (performance.now() - started) / 1000 * 40;
			const served = rosters(client).length;
			expect(served).toBeGreaterThanOrEqual(240);
			expect(served).toBeLessThanOrEqual(Math.ceil(allowed) + 1);
		}, 40000);

		it.each(['the client', 'server code'])('shows what %s said about a visitor whose join was still waiting', async (who) => {
			server = await start();
			const topic = 'said-' + name + '-' + who.replace(' ', '-');
			const peer = await connect('peer');
			peer.send({ type: 'subscribe', topic, ref: 1 });
			expect(await peer.waitFor((frame) => frame?.event === 'state', 3000)).not.toBeNull();
			const client = await connect('back');
			const enter = async (status, ref) => {
				if (who === 'server code') return client.send({ type: 'let-in', topic, fields: { status } });
				client.send({ type: 'subscribe', topic, ref });
				expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === ref, 3000)).not.toBeNull();
				client.send({ type: 'presence-update', topic, fields: { status } });
			};
			const last = () => parsed(peer).filter((frame) => frame.event === 'diff').at(-1)?.data;
			await enter('first', 1);
			await expect.poll(() => JSON.stringify(last())).toContain('first');
			client.send({ type: 'unsubscribe', topic });
			await enter('second', 2);
			await expect.poll(() => last().joins.back).toEqual({ id: 'back', status: 'second' });
			const late = await connect('late');
			late.send({ type: 'subscribe', topic, ref: 1 });
			expect((await late.waitFor((frame) => frame?.event === 'state', 3000))?.parsed.data.back).toEqual({ id: 'back', status: 'second' });
		}, 30000);
	});
}
