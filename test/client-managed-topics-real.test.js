// Topics that the server subscribes itself, read through the client/core entry
// against a real server: a page that only has such topics loads no code that
// sends subscribe frames, and no such frame may be missing for it.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';

let server, core, sockets, conn;
beforeEach(async () => {
	vi.resetModules();
	sockets = [];
	server = await createTestServer({
		handler: {
			open(ws, { platform }) { server.peer = { ws, platform }; },
			message(ws, { data, platform }) {
				const { join } = JSON.parse(Buffer.from(data).toString());
				if (join) platform.subscribe(ws, join);
			},
			subscribe: (_ws, topic) => topic === 'secret' ? 'FORBIDDEN' : undefined
		}
	});
	vi.stubGlobal('WebSocket', class extends WebSocket {
		constructor(url) {
			super(url);
			this.sent = [];
			sockets.push(this);
			const send = this.send.bind(this);
			this.send = (data) => { this.sent.push(JSON.parse(data)); return send(data); };
		}
	});
	core = await import('../src/client-core.js');
	core.connectCore({ url: server.wsUrl, reconnectInterval: 20 });
	conn = core.getSendConnection();
});
afterEach(async () => {
	conn.close();
	await server.close();
	vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const types = (socket) => socket.sent.map((frame) => frame.join ? 'join:' + frame.join : frame.type + (frame.topic ? ':' + frame.topic : ''));
const readers = (topic, count) => expect.poll(() => server.platform.subscribers(topic), { timeout: 5000 }).toBe(count);
const status = (value) => expect.poll(() => { let now; conn.status.subscribe((s) => { now = s; })(); return now; }, { timeout: 5000 }).toBe(value);

it('has every event of the topic and releases it with the last reader', async () => {
	expect(core.withManagedTopics(conn)).toBe(conn);
	const room = conn.onManaged('room'), seen = [], also = [], all = [];
	const stop = room.subscribe((event) => { if (event) seen.push(event.data); });
	const stopAlso = conn.onManaged('room').subscribe((event) => { if (event) also.push(event.data); });
	conn.events.subscribe((event) => { if (event) all.push(event.topic); });
	conn.sendQueued({ join: 'room' });
	await readers('room', 1);
	server.platform.publish('room', 'm', 1);
	server.platform.publishBatched([{ topic: 'room', event: 'm', data: 2 }, { topic: 'room', event: 'm', data: 3 }]);
	await expect.poll(() => seen).toEqual([1, 2, 3]);
	expect(also).toEqual([1, 2, 3]);
	expect(all).toEqual(['room', 'room', 'room']);
	stop();
	server.platform.publish('room', 'm', 4);
	await expect.poll(() => also.at(-1)).toBe(4);
	stopAlso();
	await readers('room', 0);
	expect(types(sockets[0])).toEqual(['hello', 'join:room', 'unsubscribe:room']);
});

it('asks for nothing after a reconnect, and goes on when the server subscribes again', async () => {
	core.withManagedTopics(conn);
	const seen = [];
	conn.onManaged('room').subscribe((event) => { if (event) seen.push(event.data); });
	conn.sendQueued({ join: 'room' });
	await readers('room', 1);
	server.peer.ws.close();
	await expect.poll(() => sockets.length, { timeout: 5000 }).toBe(2);
	await status('open');
	conn.send({ join: 'room' });
	await readers('room', 1);
	server.platform.publish('room', 'm', 'again');
	await expect.poll(() => seen).toEqual(['again']);
	expect(types(sockets[1])).toEqual(['hello', 'join:room']);
});

it('gets the topics that the page subscribes when the full client loads later', async () => {
	core.withManagedTopics(conn);
	const seen = [], warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const keep = (name) => (event) => { if (event) seen.push([name, event.data]); };
	conn.onManaged('room').subscribe(keep('managed'));
	conn.sendQueued({ join: 'room' });
	await readers('room', 1);

	const client = await import('../src/client.js');
	expect(client.connect()).toBe(conn);
	client.on('room').subscribe(keep('on'));
	client.on('own').subscribe(keep('own'));
	client.on('secret').subscribe(() => {});
	await readers('own', 1);
	server.platform.publish('room', 'm', 1);
	server.platform.publish('own', 'm', 2);
	await expect.poll(() => seen).toEqual([['managed', 1], ['on', 1], ['own', 2]]);
	// The refused one is reported as before, and the managed one was never asked for.
	let denied;
	conn.denials.subscribe((value) => { denied = value; });
	await expect.poll(() => denied?.topic).toBe('secret');
	expect(warn.mock.calls.flat().join()).toContain('client.subscription.denied');
	const asked = sockets[0].sent.filter((frame) => /^subscribe/.test(frame.type)).flatMap((frame) => frame.topics ?? frame.topic);
	expect(asked.sort()).toEqual(['own', 'secret']);

	// Only the topics that the page asked for come back by themselves.
	server.peer.ws.close();
	await expect.poll(() => sockets.length, { timeout: 5000 }).toBe(2);
	await readers('own', 1);
	expect(sockets[1].sent.flatMap((frame) => frame.topics ?? []).sort()).toEqual(['own', 'secret']);
});

it('answers requests of the server on a page that asks for the core connection too', async () => {
	const { onRequest } = core.getCoreConnection();
	await status('open');
	onRequest((event, data) => event === 'double' ? data * 2 : null);
	await expect(server.peer.platform.request(server.peer.ws, 'double', 21)).resolves.toBe(42);
});
