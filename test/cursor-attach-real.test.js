// Cursor room membership from trusted server code (attach / detach) and from a
// client wire subscribe to the tap channel (hooks.subscribe), driven through
// real ws clients. Authorization always runs before the tap is subscribed, so
// a refused connection neither receives a room's cursors nor writes into it.

import { afterEach, describe, expect, it } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

function cursorHandler({ wrap = true } = {}) {
	const cursor = createCursor({ throttle: 0, topicThrottle: 0, select: (userData) => ({ id: userData.id }) });
	let next = 0;
	const handler = {
		upgrade() { return { id: 'user-' + ++next }; },
		message(ws, ctx) {
			const request = JSON.parse(Buffer.from(ctx.data).toString());
			if (request.type === 'join') {
				cursor.attach(ws, request.topic, ctx.platform).then(
					() => ctx.platform.send(ws, 'rpc', 'attached', { nonce: request.nonce }),
					(error) => ctx.platform.send(ws, 'rpc', 'attach-failed', { nonce: request.nonce, name: error.name, code: error.code ?? null, reason: error.reason ?? null, operation: error.operation ?? null })
				);
				return;
			}
			if (request.type === 'leave') {
				cursor.detach(ws, request.topic, ctx.platform);
				ctx.platform.send(ws, 'rpc', 'detached', { nonce: request.nonce });
				return;
			}
			cursor.hooks.message(ws, ctx);
		},
		close: cursor.hooks.close
	};
	// The application gate wraps the plugin hook and returns its result.
	handler.subscribe = wrap
		? (ws, topic, ctx) => (topic === 'private' ? 'FORBIDDEN' : cursor.hooks.subscribe(ws, topic, ctx))
		: cursor.hooks.subscribe;
	return handler;
}

const surfaces = [
	{
		name: 'testing',
		enabled: hasUWS,
		async start(handler, options) {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ ...options, handler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite',
		enabled: true,
		async start(handler, options) {
			const dev = await bootViteDev({ handler, pluginOptions: options });
			const origin = 'http://127.0.0.1:' + dev.port;
			return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
		}
	}
];

for (const surface of surfaces) {
	(surface.enabled ? describe : describe.skip)('cursor attach, detach and tap subscribe on ' + surface.name, () => {
		let server;
		const clients = [];
		afterEach(async () => {
			for (const client of clients.splice(0)) client.close();
			await server?.stop();
			server = null;
		});
		async function connect() {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			clients.push(client);
			return client;
		}
		let nonce = 0;
		async function rpc(client, type, topic) {
			const id = ++nonce;
			client.send({ type, topic, nonce: id });
			const answer = await client.waitFor(frame => frame?.topic === 'rpc' && frame.data?.nonce === id, 3000);
			return answer?.parsed;
		}
		async function subscribe(client, topic) {
			client.send({ type: 'subscribe', topic, ref: topic });
			const answer = await client.waitFor(frame => (frame?.type === 'subscribed' || frame?.type === 'subscribe-denied') && frame.topic === topic, 3000);
			return answer && { type: answer.parsed.type, reason: answer.parsed.reason };
		}
		const tapFrames = (client, topic) => client.frames.filter(raw => raw.includes('"__cursor:' + topic + '"') && !raw.includes('subscribe'));
		const moved = (client, topic, x, ms = 3000) => client.waitFor(frame => frame?.topic === '__cursor:' + topic && JSON.stringify(frame.data ?? null).includes('"x":' + x), ms);

		it('attaches an authorized room, delivers its snapshot and peers, and detach ends both', async () => {
			server = await surface.start(cursorHandler());
			const alice = await connect();
			const bob = await connect();
			expect((await rpc(alice, 'join', 'room')).event).toBe('attached');
			for (const event of ['time', 'you', 'catalog', 'bulk']) {
				expect(await alice.waitFor(frame => frame?.topic === '__cursor:room' && frame.event === event, 3000), event).not.toBeNull();
			}
			expect((await rpc(bob, 'join', 'room')).event).toBe('attached');
			bob.send({ type: 'cursor', topic: 'room', data: { x: 11, y: 1 } });
			expect(await moved(alice, 'room', 11), 'an attached peer receives moves').not.toBeNull();

			expect((await rpc(alice, 'leave', 'room')).event).toBe('detached');
			alice.send({ type: 'cursor', topic: 'room', data: { x: 22, y: 2 } });
			// Alice's frames are handled in order, so this reply means her move was
			// already handled; Bob's own later move then fences his socket.
			expect((await rpc(alice, 'leave', 'room')).event).toBe('detached');
			bob.send({ type: 'cursor', topic: 'room', data: { x: 33, y: 3 } });
			expect(await moved(bob, 'room', 33), 'bob still sees his room').not.toBeNull();
			expect(await moved(alice, 'room', 33, 200), 'a detached socket receives nothing more').toBeNull();
			expect(await moved(bob, 'room', 22, 0), 'a detached socket writes nothing').toBeNull();
		});

		it('refuses an unauthorized or invalid attach before subscribing anything', async () => {
			server = await surface.start(cursorHandler());
			const mallory = await connect();
			expect(await rpc(mallory, 'join', 'private')).toMatchObject({ event: 'attach-failed', data: { name: 'SubscribeDeniedError', code: 'SUBSCRIBE_DENIED', reason: 'FORBIDDEN', operation: 'cursor.attach' } });
			expect(await rpc(mallory, 'join', '__cursor:room')).toMatchObject({ event: 'attach-failed', data: { name: 'TypeError', code: null } });
			expect(await rpc(mallory, 'join', 'x'.repeat(257))).toMatchObject({ event: 'attach-failed', data: { name: 'TypeError' } });
			// The refused socket holds no tap, so its frames for the room are dropped.
			mallory.send({ type: 'cursor', topic: 'private', data: { x: 44, y: 4 } });
			expect(tapFrames(mallory, 'private')).toEqual([]);
		});

		it('answers a wire subscribe to the tap channel with the observer decision', async () => {
			server = await surface.start(cursorHandler(), { allowSystemTopicSubscribe: true });
			const alice = await connect();
			const watcher = await connect();
			expect((await rpc(alice, 'join', 'room')).event).toBe('attached');

			expect(await subscribe(watcher, '__cursor:room')).toEqual({ type: 'subscribed', reason: undefined });
			expect(await watcher.waitFor(frame => frame?.topic === '__cursor:room' && frame.event === 'catalog', 3000)).not.toBeNull();
			alice.send({ type: 'cursor', topic: 'room', data: { x: 55, y: 5 } });
			expect(await moved(watcher, 'room', 55)).not.toBeNull();

			expect(await subscribe(watcher, '__cursor:private')).toEqual({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
			expect(await subscribe(watcher, '__cursor:__cursor:room')).toEqual({ type: 'subscribe-denied', reason: 'INVALID_TOPIC' });
			expect(tapFrames(watcher, 'private')).toEqual([]);
		});

		it('keeps an armed grant gate armed when the hook is exported as-is', async () => {
			server = await surface.start(cursorHandler({ wrap: false }), { authorizeWireSubscribe: true });
			const client = await connect();
			expect(await subscribe(client, 'room')).toEqual({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
			expect((await rpc(client, 'join', 'room')).event, 'attach is the trusted server path').toBe('attached');
		});
	});
}
