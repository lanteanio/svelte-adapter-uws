// The plugin tap and namespace contracts on the BUILT uWS handler: presence and
// cursor tap subscribes answered with the observer decision, cursor attach and
// a detach that cancels a waiting attach, and a plugin-owned namespace whose
// marked hook keeps an armed grant gate armed. The fixture composes all three
// into one marked subscribe hook and serves system topics to the wire.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';

(hasUWS ? describe : describe.skip)('plugin taps on the built handler', () => {
	let server;
	let nonce = 0;
	beforeAll(async () => { server = await startRealRuntime({ variant: 'plugintaps' }); }, 400000);
	afterAll(async () => { await server?.stop(); });

	const clients = [];
	afterAll(() => { for (const client of clients) client.close(); });
	async function connect() {
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		return client;
	}
	async function rpc(client, type, topic) {
		const id = ++nonce;
		client.send({ type, topic, nonce: id });
		return (await client.waitFor(frame => frame?.topic === 'rpc' && frame.data?.nonce === id, 3000))?.parsed;
	}
	async function subscribe(client, topic) {
		client.send({ type: 'subscribe', topic, ref: topic });
		const answer = await client.waitFor(frame => (frame?.type === 'subscribed' || frame?.type === 'subscribe-denied') && frame.topic === topic, 3000);
		return answer && { type: answer.parsed.type, reason: answer.parsed.reason };
	}
	const moved = (client, topic, x, ms = 3000) => client.waitFor(frame => frame?.topic === '__cursor:' + topic && JSON.stringify(frame.data ?? null).includes('"x":' + x), ms);

	// Unarmed first: arming is worker-wide and one-way.
	it('answers presence tap subscribes with the observer decision', async () => {
		const member = await connect();
		const observer = await connect();
		expect((await rpc(member, 'presence-join', 'lobby')).event).toBe('joined');
		expect(await subscribe(observer, '__presence:lobby')).toEqual({ type: 'subscribed', reason: undefined });
		expect(await observer.waitFor(frame => frame?.topic === '__presence:lobby' && frame.event === 'state', 3000)).not.toBeNull();
		expect(await subscribe(observer, '__presence:private')).toEqual({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect(await subscribe(observer, '__presence:__presence:lobby')).toEqual({ type: 'subscribe-denied', reason: 'INVALID_TOPIC' });
	});

	it('attaches, cancels a waiting attach on detach, and answers cursor tap subscribes', async () => {
		const alice = await connect();
		const bob = await connect();
		const watcher = await connect();
		expect((await rpc(alice, 'join', 'room')).event).toBe('attached');
		expect(await subscribe(watcher, '__cursor:room')).toEqual({ type: 'subscribed', reason: undefined });
		alice.send({ type: 'cursor', topic: 'room', data: { x: 11, y: 1 } });
		expect(await moved(watcher, 'room', 11)).not.toBeNull();
		expect(await subscribe(watcher, '__cursor:private')).toEqual({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		const join = rpc(bob, 'join', 'slow');
		bob.send({ type: 'leave', topic: 'slow', nonce: 'early' });
		expect(await join).toMatchObject({ event: 'attach-failed', data: { name: 'SubscribeDeniedError', reason: 'FORBIDDEN' } });
		expect((await rpc(alice, 'join', 'slow')).event).toBe('attached');
		bob.send({ type: 'cursor', topic: 'slow', data: { x: 22, y: 2 } });
		expect((await rpc(bob, 'leave', 'nothing')).event).toBe('detached');
		alice.send({ type: 'cursor', topic: 'slow', data: { x: 23, y: 3 } });
		expect(await moved(alice, 'slow', 23), 'the positive control').not.toBeNull();
		expect(await moved(alice, 'slow', 22, 0), 'the cancelled socket wrote nothing').toBeNull();
		expect(await moved(bob, 'slow', 23, 200), 'the cancelled socket receives nothing').toBeNull();
	});

	it.each(['__presence:', '__cursor:'])('paces repeated wire subscribes to a %s tap and drops the waiting one on unsubscribe', async (prefix) => {
		const client = await connect();
		const topic = prefix + 'paced';
		for (const ref of ['a', 'b', 'c']) client.send({ type: 'subscribe', topic, ref });
		client.send({ type: 'unsubscribe', topic: 'paced' });
		client.send({ type: 'subscribe', topic, ref: 'd' });
		expect((await client.waitFor(frame => frame?.ref === 'd', 3000))?.parsed.type).toBe('subscribed');
		const answers = client.frames.map(raw => JSON.parse(raw)).filter(frame => frame.ref).map(frame => [frame.ref, frame.reason]);
		expect(Object.fromEntries(answers)).toEqual({ a: undefined, b: 'RATE_LIMITED', c: 'FORBIDDEN', d: undefined });
	});

	it('resolves platform.subscribe with null when the socket closes during the hook', async () => {
		const caller = await connect();
		caller.send({ type: 'server-subscribe', topic: 'slow' });
		await new Promise((resolve) => setTimeout(resolve, 50));
		caller.close();
		await new Promise((resolve) => setTimeout(resolve, 600));
		const reader = await connect();
		expect((await rpc(reader, 'subscribe-outcomes', null)).data.outcomes).toEqual([{ topic: 'slow', resolved: null }]);
	});

	it('defers only the registered namespace and keeps the armed gate armed for the marked hook', async () => {
		const client = await connect();
		expect(await subscribe(client, '__builtplug:member')).toEqual({ type: 'subscribed', reason: undefined });
		expect(await subscribe(client, '__builtplug:outsider')).toEqual({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect((await rpc(client, 'arm', null)).event).toBe('armed');
		const armed = await connect();
		expect(await subscribe(armed, 'room'), 'the marked hook does not disarm the gate').toMatchObject({ type: 'subscribe-denied' });
		expect(await subscribe(armed, '__builtplug:member')).toEqual({ type: 'subscribed', reason: undefined });
		expect(await subscribe(armed, '__elsewhere:topic')).toMatchObject({ type: 'subscribe-denied' });
	});
});
