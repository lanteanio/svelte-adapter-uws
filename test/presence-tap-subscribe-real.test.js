// A wire subscribe to a presence tap channel, `__presence:{topic}`, reaches
// the presence subscribe hook when system topics are wire-subscribable and the
// grant gate is not armed. The hook installs the observer tap only after the
// observer authorization for `{topic}` allows it, and its answer is the
// subscribe decision: a refused check must not leave the native subscription
// to the tap channel standing once the hook returns.

import { afterEach, describe, expect, it } from 'vitest';
import { createPresence } from '../src/plugins/presence/server.js';
import { markSideEffectHooks } from '../src/subscriptions.js';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

function presenceHandler(observerCheck = true, snapshotRateLimit) {
	const presence = createPresence({ snapshotRateLimit, key: 'id', select: (userData) => ({ id: userData.id }) });
	let next = 0;
	return markSideEffectHooks({
		upgrade() { return { id: 'user-' + ++next }; },
		// This wrapper forwards authorization-only checks to the presence hook.
		subscribe(ws, topic, ctx) {
			if (topic === 'private') return 'FORBIDDEN';
			return presence.hooks.subscribe(ws, topic, ctx);
		},
		message(ws, { data, platform }) {
			const request = JSON.parse(Buffer.from(data).toString());
			if (request.type === 'presence-join') presence.join(ws, request.topic, platform);
			if (request.type === 'read-roster') platform.send(ws, 'probe', 'roster', {
				members: presence.list(request.topic),
				held: ws.isSubscribed(request.topic),
				tap: ws.isSubscribed('__presence:' + request.topic)
			});
		},
		close(ws, { platform }) { presence.leave(ws, platform); }
	}, ['subscribe'], { observerCheck });
}

const surfaces = [
	{
		name: 'testing',
		enabled: hasUWS,
		async start(handler) {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ authorizeWireSubscribe: false, allowSystemTopicSubscribe: true, handler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite',
		enabled: true,
		async start(handler) {
			const dev = await bootViteDev({ handler, pluginOptions: { authorizeWireSubscribe: false, allowSystemTopicSubscribe: true } });
			const origin = 'http://127.0.0.1:' + dev.port;
			return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
		}
	}
];

for (const surface of surfaces) {
	(surface.enabled ? describe : describe.skip)('presence tap subscribe on ' + surface.name, () => {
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
		async function subscribe(client, topic) {
			client.send({ type: 'subscribe', topic, ref: topic });
			const answer = await client.waitFor(frame => (frame?.type === 'subscribed' || frame?.type === 'subscribe-denied') && frame.topic === topic, 3000);
			return answer && { type: answer.parsed.type, reason: answer.parsed.reason };
		}

		it('refuses the tap for a topic the observer may not see and delivers no roster', async () => {
			server = await surface.start(presenceHandler());
			const member = await connect();
			const observer = await connect();
			member.send({ type: 'presence-join', topic: 'private' });

			expect(await subscribe(observer, '__presence:private')).toEqual({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
			const late = await connect();
			late.send({ type: 'presence-join', topic: 'private' });
			// A later join fans a diff out on the tap channel. Once the member has
			// it, the refused observer must hold no roster frame at all.
			expect(await member.waitFor(frame => frame?.topic === '__presence:private' && frame.event === 'diff', 3000)).not.toBeNull();
			expect(observer.frames.filter(raw => raw.includes('__presence:private') && !raw.includes('subscribe-denied'))).toEqual([]);
		});

		it('installs the tap for an allowed topic and keeps delivering its diffs', async () => {
			server = await surface.start(presenceHandler());
			const member = await connect();
			const observer = await connect();
			member.send({ type: 'presence-join', topic: 'lobby' });
			await member.waitFor(frame => frame?.topic === '__presence:lobby' && frame.event === 'state', 3000);

			expect(await subscribe(observer, '__presence:lobby')).toEqual({ type: 'subscribed', reason: undefined });
			const state = await observer.waitFor(frame => frame?.topic === '__presence:lobby' && frame.event === 'state', 3000);
			expect(state?.parsed.data).toEqual({ 'user-1': { id: 'user-1' } });
			const late = await connect();
			late.send({ type: 'presence-join', topic: 'lobby' });
			expect(await observer.waitFor(frame => frame?.topic === '__presence:lobby' && frame.event === 'diff', 3000)).not.toBeNull();
		});

		it('requires a confirmed base subscription for a legacy marked wrapper', async () => {
			server = await surface.start(presenceHandler(false));
			const observer = await connect();
			expect(await subscribe(observer, '__presence:lobby')).toEqual({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
			observer.send({ type: 'read-roster', topic: 'lobby' });
			const roster = await observer.waitFor(frame => frame?.event === 'roster', 3000);
			expect(roster?.parsed.data).toEqual({ members: [], held: false, tap: false });
			expect(await subscribe(observer, 'lobby')).toEqual({ type: 'subscribed', reason: undefined });
		});

		it.each(['lobby', '__presence:lobby'])('refuses a tap waiting for the snapshot limit once %s is unsubscribed', async (left) => {
			server = await surface.start(presenceHandler(true, { burst: 1, refillPerSec: 0.001 }));
			const observer = await connect();
			expect(await subscribe(observer, '__presence:first')).toEqual({ type: 'subscribed', reason: undefined });
			observer.send({ type: 'subscribe', topic: '__presence:lobby', ref: 'waiting' });
			observer.send({ type: 'read-roster', topic: 'lobby' });
			expect((await observer.waitFor(frame => frame?.event === 'roster', 3000))?.parsed.data.tap).toBe(false);
			expect(observer.frames.some(raw => raw.includes('waiting'))).toBe(false);
			observer.send({ type: 'unsubscribe', topic: left });
			const answer = await observer.waitFor(frame => frame?.ref === 'waiting', 3000);
			expect(answer?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
			expect(observer.frames.filter(raw => raw.includes('"state"'))).toHaveLength(1);
		});

		it('answers INVALID_TOPIC for a tap name that cannot frame a snapshot topic', async () => {
			server = await surface.start(presenceHandler());
			const observer = await connect();
			expect(await subscribe(observer, '__presence:__presence:lobby')).toEqual({ type: 'subscribe-denied', reason: 'INVALID_TOPIC' });
		});
	});
}
