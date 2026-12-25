// A user the server removes from a room with platform.unsubscribe keeps
// nothing of it, also when one of the user's subscribe frames was still in the
// application's subscribe hook: a hook that checks first and joins afterwards
// then joins after the removal.

import { describe, it, expect, afterEach } from 'vitest';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { createPresence } from '../src/plugins/presence/server.js';

const boot = {
	async 'test server'(handler) {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, close: () => server.close() };
	},
	async 'vite dev'(handler) {
		const vite = await bootViteDev({ handler, preserveHandler: true, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + vite.port + '/ws', close: vite.close };
	}
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe.each(Object.keys(boot))('a user removed from a room on %s', (surface) => {
	describe.skipIf(surface !== 'vite dev' && !hasUWS)('while a subscribe frame waits in the hook', () => {
		let server;
		const clients = [];
		afterEach(async () => {
			for (const client of clients.splice(0)) client.close();
			await server?.close();
		});

		it.each([
			['never asked for the list', false],
			['asked for the list once', true]
		])('is off the list and holds no channel, having %s', async (_name, askedForList) => {
			const presence = createPresence({ key: 'id', select: (user) => ({ id: user.id }), heartbeat: 600000, topicThrottle: 0 });
			const sockets = new Map();
			let platform;
			let parkNext = false;
			let release = null;
			server = await boot[surface]({
				upgrade: ({ headers }) => ({ id: headers['x-who'] }),
				open(ws, ctx) { platform = ctx.platform; sockets.set(ws.getUserData().id, ws); },
				// Check first, then join. The check is async, like a database read.
				async subscribe(ws, topic, ctx) {
					if (parkNext && topic === 'room' && !ctx.authorizationOnly && ws.getUserData().id === 'removed') {
						parkNext = false;
						await new Promise((go) => { release = go; });
					} else await Promise.resolve();
					return presence.hooks.subscribe(ws, topic, ctx);
				},
				unsubscribe: presence.hooks.unsubscribe,
				message(ws, ctx) { presence.hooks.message(ws, ctx); },
				close(ws, ctx) { presence.hooks.close(ws, ctx); }
			});
			const enter = async (who) => {
				const client = await connectRealClient(server.url, { headers: { 'x-who': who } });
				clients.push(client);
				client.send({ type: 'subscribe', topic: 'room', ref: 1 });
				expect(await client.waitFor((f) => f?.ref === 1 && f.type === 'subscribed', 2000)).not.toBeNull();
				return client;
			};
			await enter('member');
			const removed = await enter('removed');
			if (askedForList) {
				removed.send({ type: 'presence-snapshot', topic: 'room' });
				expect(await removed.waitFor((f) => f?.topic === '__presence:room', 2000)).not.toBeNull();
			}
			const ws = sockets.get('removed');
			const listed = () => presence.list('room').some((user) => user.id === 'removed');
			expect(listed()).toBe(true);

			parkNext = true;
			removed.send({ type: 'subscribe', topic: 'room', ref: 2 });
			for (let i = 0; i < 100 && release === null; i++) await sleep(10);
			expect(release).not.toBeNull();

			platform.unsubscribe(ws, 'room');
			release();
			expect(await removed.waitFor((f) => f?.ref === 2 && f.type === 'subscribe-denied', 2000)).not.toBeNull();
			await sleep(100);

			expect(listed()).toBe(false);
			expect(ws.isSubscribed('room')).toBe(false);
			expect(ws.isSubscribed('__presence:room')).toBe(false);
			removed.frames.length = 0;
			await enter('newcomer');
			await sleep(200);
			expect(removed.frames.filter((raw) => raw.includes('__presence:room'))).toEqual([]);
		});
	});
});
