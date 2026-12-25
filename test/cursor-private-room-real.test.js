// Who sees the cursors of a room is decided on the topic itself. A connection
// the subscribe hook keeps out of a room gets neither its cursors nor a cursor
// of its own, by any frame a client can send. A hook that refuses only
// `__cursor:{topic}` is not asked that question by a snapshot request.

import { describe, it, expect, afterEach } from 'vitest';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { createCursor } from '../src/plugins/cursor/server.js';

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
const cursorFrames = (client) => client.frames.filter((raw) => raw.includes('"__cursor:room"')).join('\n');

/** The frames a client can send to reach the cursors of `room`. */
const ways = {
	'a wire subscribe of the cursor channel': [{ type: 'subscribe', topic: '__cursor:room', ref: 2 }],
	'a snapshot request': [{ type: 'cursor-snapshot', topic: 'room' }],
	'a snapshot request without the feed': [{ type: 'cursor-snapshot', topic: 'room', feed: false }]
};

describe.each(Object.keys(boot))('the cursors of a private room on %s', (surface) => {
	describe.skipIf(surface !== 'vite dev' && !hasUWS)('follow the subscribe hook\'s answer for the room', () => {
		let server;
		const clients = [];
		afterEach(async () => {
			for (const client of clients.splice(0)) client.close();
			await server?.close();
		});

		/** @param {(ws: any, topic: string) => unknown} decide the application's subscribe hook */
		async function room(decide) {
			const cursors = createCursor({ select: (user) => ({ id: user.id }), throttle: 0, topicThrottle: 0 });
			const asked = new Set();
			server = await boot[surface]({
				upgrade: ({ headers }) => ({ id: headers['x-who'], member: headers['x-who'] !== 'stranger' }),
				subscribe(ws, topic) { asked.add(topic); return decide(ws, topic); },
				message(ws, ctx) { cursors.hooks.message(ws, ctx); },
				close(ws, ctx) { cursors.hooks.close(ws, ctx); }
			});
			const join = async (who) => {
				const client = await connectRealClient(server.url, { headers: { 'x-who': who } });
				clients.push(client);
				client.send({ type: 'subscribe', topic: 'room', ref: 1 });
				await client.waitFor((f) => f?.ref === 1, 2000);
				return client;
			};
			const member = await join('member');
			member.send({ type: 'cursor-snapshot', topic: 'room' });
			await member.waitFor((f) => f?.topic === '__cursor:room', 2000);
			member.send({ type: 'cursor', topic: 'room', data: { x: 1, mark: 'member-position' } });
			return { member, stranger: await join('stranger'), asked };
		}

		/** What the stranger reads and whether its cursor reaches the member. */
		async function attempt({ member, stranger }, frames) {
			member.frames.length = 0;
			stranger.frames.length = 0;
			for (const frame of frames) stranger.send(frame);
			await sleep(150);
			stranger.send({ type: 'cursor', topic: 'room', data: { x: 2, mark: 'stranger-position' } });
			member.send({ type: 'cursor', topic: 'room', data: { x: 3, mark: 'member-position' } });
			await sleep(250);
			return { reads: cursorFrames(stranger).includes('member-position'), moves: cursorFrames(member).includes('stranger-position') };
		}

		it.each(Object.keys(ways))('a hook that refuses the room keeps a stranger out of %s', async (way) => {
			const rooms = await room((ws, topic) => (topic === 'room' && !ws.getUserData().member ? 'FORBIDDEN' : undefined));
			expect(await attempt(rooms, ways[way])).toEqual({ reads: false, moves: false });
		});

		it('a snapshot request asks the hook about the room and never about its cursor channel', async () => {
			const rooms = await room((ws, topic) => (topic.startsWith('__cursor:') && !ws.getUserData().member ? 'FORBIDDEN' : undefined));
			expect(await attempt(rooms, ways['a snapshot request'])).toEqual({ reads: true, moves: true });
			expect([...rooms.asked]).toEqual(['room']);
		});
	});
});
