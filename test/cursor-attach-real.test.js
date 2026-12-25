// Cursor room membership from trusted server code (attach / detach) and from a
// client wire subscribe to the tap channel (hooks.subscribe), driven through
// real ws clients. Authorization always runs before the tap is subscribed, so
// a refused connection neither receives a room's cursors nor writes into it.

import { afterEach, describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { createCursor, SubscribeDeniedError, WsClosedError } from '../src/plugins/cursor/server.js';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cursorHandler({ wrap = true, maxTopics } = {}) {
	const cursor = createCursor({ throttle: 0, topicThrottle: 0, maxTopics, select: (userData) => ({ id: userData.id }) });
	let next = 0;
	// Every attach outcome, for a socket that cannot read its own reply.
	const outcomes = [];
	const handler = {
		outcomes,
		upgrade(ctx) { return { id: 'user-' + ++next, vip: String(ctx?.url ?? '').includes('vip=1') }; },
		message(ws, ctx) {
			const request = JSON.parse(Buffer.from(ctx.data).toString());
			if (request.type === 'join') {
				cursor.attach(ws, request.topic, ctx.platform).then(
					() => {
						outcomes.push({ topic: request.topic, ok: true });
						try { ctx.platform.send(ws, 'rpc', 'attached', { nonce: request.nonce }); } catch { /* closed */ }
					},
					(error) => {
						outcomes.push({ topic: request.topic, ok: false, name: error.name, reason: error.reason ?? null });
						try { ctx.platform.send(ws, 'rpc', 'attach-failed', { nonce: request.nonce, name: error.name, code: error.code ?? null, reason: error.reason ?? null, operation: error.operation ?? null }); } catch { /* closed */ }
					}
				);
				return;
			}
			if (request.type === 'server-subscribe') {
				ctx.platform.subscribe(ws, request.topic).then(
					(value) => outcomes.push({ topic: request.topic, resolved: value }),
					(error) => outcomes.push({ topic: request.topic, rejected: error.message })
				);
				return;
			}
			if (request.type === 'withdraw') {
				ctx.platform.unsubscribe(ws, request.topic);
				ctx.platform.send(ws, 'rpc', 'withdrawn', { nonce: request.nonce });
				return;
			}
			if (request.type === 'inspect-viewport') {
				ctx.platform.send(ws, 'rpc', 'viewport', {
					nonce: request.nonce, rect: cursor.viewportFor(ws, request.topic),
					reporters: cursor.stats().viewportsReported, held: ws.isSubscribed('__cursor:' + request.topic)
				});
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
	// 'private' admits only a vip socket; 'slow' authorizes after 300 ms.
	handler.subscribe = wrap
		? async (ws, topic, ctx) => {
			if (topic === 'private' && !ws.getUserData().vip) return 'FORBIDDEN';
			if (topic === 'slow') await sleep(300);
			return cursor.hooks.subscribe(ws, topic, ctx);
		}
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
		async function connect(query = '') {
			const client = await connectRealClient(server.wsUrl + query, { headers: server.headers });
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

		it('releases each spectator viewport as its tap is withdrawn on the same connection', async () => {
			server = await surface.start(cursorHandler({ maxTopics: 1 }));
			const client = await connect();
			const rect = { x: 1, y: 2, w: 3, h: 4, zoom: 1 };
			for (const [topic, action] of [['one', 'leave'], ['two', 'withdraw'], ['three', 'wire']]) {
				expect((await rpc(client, 'join', topic)).event).toBe('attached');
				client.send({ type: 'cursor-viewport', topic, rect });
				expect((await rpc(client, 'inspect-viewport', topic)).data).toMatchObject({ rect, reporters: 1, held: true });
				if (action === 'wire') client.send({ type: 'unsubscribe', topic: '__cursor:' + topic });
				else await rpc(client, action, topic);
				expect((await rpc(client, 'inspect-viewport', topic)).data).toMatchObject({ rect: null, reporters: 0, held: false });
			}
		});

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

		it('shows the only move of a visitor who came back while the request for the cursors still waited', async () => {
			server = await surface.start(cursorHandler());
			const watcher = await connect();
			const visitor = await connect();
			expect((await rpc(watcher, 'join', 'room')).event).toBe('attached');
			const enter = async () => {
				expect((await subscribe(visitor, 'room')).type).toBe('subscribed');
				visitor.send({ type: 'cursor-snapshot', topic: 'room' });
			};
			const leave = () => visitor.send({ type: 'unsubscribe', topic: 'room' });
			const move = (client, x) => client.send({ type: 'cursor', topic: 'room', data: { x, y: 0 } });
			await enter();
			expect(await visitor.waitFor(frame => frame?.topic === '__cursor:room' && frame.event === 'bulk', 3000)).not.toBeNull();
			move(visitor, 71);
			expect(await moved(watcher, 'room', 71)).not.toBeNull();

			leave();
			await enter();
			move(visitor, 72);
			move(visitor, 73);
			expect(await moved(watcher, 'room', 73), 'the last move counts once the request is served').not.toBeNull();
			expect(await moved(watcher, 'room', 72, 0), 'only the last one is kept').toBeNull();

			// Whoever leaves before that is not seen, nor is a connection that never asked.
			leave();
			await enter();
			move(visitor, 74);
			leave();
			move(await connect(), 75);
			await new Promise(resolve => setTimeout(resolve, 400));
			expect(await moved(watcher, 'room', 74, 0)).toBeNull();
			expect(await moved(watcher, 'room', 75, 0)).toBeNull();
		});

		it('refuses an unauthorized or invalid attach before subscribing anything', async () => {
			server = await surface.start(cursorHandler());
			const member = await connect('?vip=1');
			const mallory = await connect();
			expect((await rpc(member, 'join', 'private')).event, 'the vip member is admitted').toBe('attached');
			expect(await rpc(mallory, 'join', 'private')).toMatchObject({ event: 'attach-failed', data: { name: 'SubscribeDeniedError', code: 'SUBSCRIBE_DENIED', reason: 'FORBIDDEN', operation: 'cursor.attach' } });
			expect(await rpc(mallory, 'join', '__cursor:room')).toMatchObject({ event: 'attach-failed', data: { name: 'TypeError', code: null } });
			expect(await rpc(mallory, 'join', 'x'.repeat(257))).toMatchObject({ event: 'attach-failed', data: { name: 'TypeError' } });
			// The refused socket holds no tap: its frame for the room is dropped and
			// it receives none. Mallory's frame is handled before her later rpc
			// reply, and the member's own later move fences the member's socket.
			mallory.send({ type: 'cursor', topic: 'private', data: { x: 44, y: 4 } });
			expect((await rpc(mallory, 'leave', 'nothing')).event).toBe('detached');
			member.send({ type: 'cursor', topic: 'private', data: { x: 45, y: 5 } });
			expect(await moved(member, 'private', 45), 'the positive control').not.toBeNull();
			expect(await moved(member, 'private', 44, 0), 'the refused socket wrote nothing').toBeNull();
			expect(await moved(mallory, 'private', 45, 200), 'the refused socket receives nothing').toBeNull();
			expect(tapFrames(mallory, 'private')).toEqual([]);
		});

		it('cancels an attach still waiting on authorization when detach lands first', async () => {
			server = await surface.start(cursorHandler());
			const alice = await connect();
			const bob = await connect();
			const join = rpc(alice, 'join', 'slow');
			alice.send({ type: 'leave', topic: 'slow', nonce: 'early' });
			expect(await join).toMatchObject({ event: 'attach-failed', data: { name: 'SubscribeDeniedError', reason: 'FORBIDDEN' } });
			expect((await rpc(bob, 'join', 'slow')).event).toBe('attached');
			alice.send({ type: 'cursor', topic: 'slow', data: { x: 66, y: 6 } });
			expect((await rpc(alice, 'leave', 'nothing')).event).toBe('detached');
			bob.send({ type: 'cursor', topic: 'slow', data: { x: 67, y: 7 } });
			expect(await moved(bob, 'slow', 67), 'the positive control').not.toBeNull();
			expect(await moved(bob, 'slow', 66, 0), 'the cancelled socket wrote nothing').toBeNull();
			expect(await moved(alice, 'slow', 67, 200), 'the cancelled socket receives nothing').toBeNull();
			expect(tapFrames(alice, 'slow')).toEqual([]);
		});

		it('resolves platform.subscribe with null when the socket closes during the hook', async () => {
			const handler = cursorHandler();
			server = await surface.start(handler);
			const alice = await connect();
			alice.send({ type: 'server-subscribe', topic: 'slow' });
			await sleep(50);
			alice.close();
			await expect.poll(() => handler.outcomes.length, { timeout: 3000 }).toBe(1);
			expect(handler.outcomes[0]).toEqual({ topic: 'slow', resolved: null });
		});

		it('refuses an attach whose socket closed while it waited', async () => {
			const handler = cursorHandler();
			server = await surface.start(handler);
			const alice = await connect();
			alice.send({ type: 'join', topic: 'slow', nonce: 'gone' });
			await sleep(50);
			alice.close();
			await expect.poll(() => handler.outcomes.length, { timeout: 3000 }).toBe(1);
			expect(handler.outcomes[0]).toMatchObject({ topic: 'slow', ok: false, name: 'WsClosedError' });
		});

		it('answers a wire subscribe to the tap channel with the observer decision', async () => {
			server = await surface.start(cursorHandler(), { allowSystemTopicSubscribe: true });
			const alice = await connect();
			const watcher = await connect();
			expect((await rpc(alice, 'join', 'room')).event).toBe('attached');

			expect(await subscribe(watcher, 'room')).toEqual({ type: 'subscribed', reason: undefined });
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

describe('cursor attach error classes', () => {
	it('answer instanceof by their registered brand', () => {
		const denied = new SubscribeDeniedError('cursor.attach', 'room', 'FORBIDDEN');
		expect(denied).toBeInstanceOf(SubscribeDeniedError);
		expect(denied).toBeInstanceOf(Error);
		expect(denied).not.toBeInstanceOf(WsClosedError);
		expect(new WsClosedError('cursor.attach', 'room')).toBeInstanceOf(WsClosedError);
		// Another copy of the class, or another package's, carries the same brand.
		class ForeignDenied extends Error {
			constructor() { super('denied'); this.code = 'SUBSCRIBE_DENIED'; this[Symbol.for('lantean.error.subscribe-denied.v1')] = true; }
		}
		expect(new ForeignDenied()).toBeInstanceOf(SubscribeDeniedError);
		expect(Object.assign(new Error('x'), { code: 'SUBSCRIBE_DENIED' })).not.toBeInstanceOf(SubscribeDeniedError);
		// The brand alone, on something that is not an error, does not pass.
		expect({ [Symbol.for('lantean.error.subscribe-denied.v1')]: true }).not.toBeInstanceOf(SubscribeDeniedError);
		// An error from another realm carrying the brand does.
		const foreign = vm.runInNewContext('const e = new Error("other realm"); e[brand] = true; e', { brand: Symbol.for('lantean.error.ws-closed.v1') });
		expect(foreign instanceof Error).toBe(false);
		expect(foreign).toBeInstanceOf(WsClosedError);
		// Where Error.isError is missing (Node 22), a same-realm object spoofing
		// the Error tag is still refused, and the other-realm error still passes.
		const isError = Error.isError;
		try {
			Error.isError = undefined;
			const spoof = { [Symbol.for('lantean.error.ws-closed.v1')]: true, [Symbol.toStringTag]: 'Error' };
			expect(Object.prototype.toString.call(spoof)).toBe('[object Error]');
			expect(spoof).not.toBeInstanceOf(WsClosedError);
			expect(Object.assign(Object.create(null), { [Symbol.for('lantean.error.ws-closed.v1')]: true })).not.toBeInstanceOf(WsClosedError);
			// Forgeries that never reach this realm's Object.prototype.
			const brand = Symbol.for('lantean.error.ws-closed.v1');
			const tagged = (object) => Object.assign(object, { [brand]: true, [Symbol.toStringTag]: 'Error' });
			expect(tagged(Object.create(null))).not.toBeInstanceOf(WsClosedError);
			expect(tagged(Object.create(Object.create(null)))).not.toBeInstanceOf(WsClosedError);
			expect(tagged(Object.setPrototypeOf({}, null))).not.toBeInstanceOf(WsClosedError);
			const proxied = new Proxy(tagged({}), { getPrototypeOf: () => null });
			expect(Object.prototype.toString.call(proxied)).toBe('[object Error]');
			expect(proxied).not.toBeInstanceOf(WsClosedError);
			const otherRealmPlain = vm.runInNewContext('const o = {}; o[brand] = true; o[Symbol.toStringTag] = "Error"; o', { brand });
			expect(otherRealmPlain).not.toBeInstanceOf(WsClosedError);
			expect(foreign).toBeInstanceOf(WsClosedError);
			expect(new WsClosedError('cursor.attach', 'room')).toBeInstanceOf(WsClosedError);
		} finally {
			Error.isError = isError;
		}
		// A subclass keeps the ordinary prototype check.
		class Narrower extends SubscribeDeniedError {}
		expect(denied).not.toBeInstanceOf(Narrower);
		expect(new Narrower('op', 't', 'R')).toBeInstanceOf(Narrower);
		expect(new Narrower('op', 't', 'R')).toBeInstanceOf(SubscribeDeniedError);
	});

	it('omits raw topic strings from error messages while preserving the topic property', () => {
		const secretTopic = 'tenant:acme:user-secret-room';
		const closed = new WsClosedError('cursor.attach', secretTopic);
		expect(closed.topic).toBe(secretTopic);
		expect(closed.message).not.toContain(secretTopic);
		expect(closed.message).toContain('cursor.attach');

		const denied = new SubscribeDeniedError('cursor.attach', secretTopic, 'FORBIDDEN');
		expect(denied.topic).toBe(secretTopic);
		expect(denied.reason).toBe('FORBIDDEN');
		expect(denied.message).not.toContain(secretTopic);
		expect(denied.message).toContain('FORBIDDEN');
	});
});
