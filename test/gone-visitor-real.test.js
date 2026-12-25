// A subscribe hook that waits before it lets a visitor into a group or a
// presence room. A visitor who leaves during that wait never came, so nobody in
// the room hears of them.

import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createGroup } from '../src/plugins/groups/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createTestServer } from '../src/testing.js';
import { bootViteDev } from './helpers/vite-dev.js';

/** @param {(handler: any) => Promise<{ url: string, headers?: any, stop(): Promise<void> }>} start */
async function checkGoneVisitor(start) {
	let asked = 0;
	const group = createGroup('lobby', { onJoin: () => { asked++; } });
	const presence = createPresence({ heartbeat: 0, select: ({ id }) => ({ id }) });
	const closed = [];
	let waiting = 0, gate = null;
	const server = await start({
		upgrade: ({ url }) => ({ id: new URL(url, 'http://localhost').searchParams.get('id') }),
		async subscribe(ws, topic, ctx) {
			waiting++;
			await gate;
			return (topic === '__group:lobby' ? group : presence).hooks.subscribe(ws, topic, ctx);
		},
		unsubscribe(ws, topic, ctx) { group.hooks.unsubscribe(ws, topic, ctx); presence.hooks.unsubscribe(ws, topic, ctx); },
		close(ws, ctx) { group.hooks.close(ws, ctx); presence.hooks.close(ws, ctx); closed.push(ws.getUserData().id); }
	});
	const sockets = [];
	const visit = async (id) => {
		const socket = new WebSocket(server.url + '?id=' + id, { headers: server.headers }), frames = [];
		sockets.push(socket);
		socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
		await new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
		for (const topic of ['__group:lobby', 'room']) socket.send(JSON.stringify({ type: 'subscribe', topic, ref: topic }));
		return { socket, frames, news: () => frames.filter((frame) => ['join', 'leave', 'diff'].includes(frame.event)).map((frame) => [frame.event, frame.data]) };
	};
	const until = (read) => expect.poll(read, { timeout: 5000, interval: 5 });
	try {
		const member = await visit('member');
		await until(() => member.frames.filter((frame) => frame.type === 'subscribed').length).toBe(2);
		await until(() => member.news().length).toBe(1);
		member.frames.length = 0;

		const held = Promise.withResolvers();
		gate = held.promise;
		waiting = 0;
		const gone = await visit('gone');
		await until(() => waiting).toBe(2);
		gone.socket.terminate();
		await until(() => closed).toEqual(['gone']);
		held.resolve();
		gate = null;

		// The next visitor's news come after anything the first one caused.
		await visit('next');
		await until(() => member.news().length).toBe(2);
		expect(member.news()).toEqual(expect.arrayContaining([
			['join', { role: 'member', count: 2 }],
			['diff', expect.objectContaining({ joins: { next: { id: 'next' } } })]
		]));
		expect([group.count(), presence.count('room'), asked]).toEqual([2, 2, 2]);
	} finally {
		for (const socket of sockets) socket.terminate();
		await server.stop();
	}
}

it('says nothing of a visitor who left before createTestServer let them in', () => checkGoneVisitor(async (handler) => {
	const server = await createTestServer({ authorizeWireSubscribe: false, handler });
	return { url: server.wsUrl, stop: () => server.close() };
}), 30000);

it('says nothing of a visitor who left before Vite let them in', () => checkGoneVisitor(async (handler) => {
	const dev = await bootViteDev({ handler, pluginOptions: { authorizeWireSubscribe: false } });
	return { url: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
}), 30000);
