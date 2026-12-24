// An application hook can join the topic it decides about with ws.subscribe().
// That join is the page's: it goes when the page leaves, when the page left while
// the hook ran, and when the policy becomes strict. A join
// from any other time is the server's, and the page cannot end it.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as hooks from './fixture/src/hooks.ws.hook-join.js';
import * as batchHooks from './fixture/src/hooks.ws.hook-join-batch.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const setups = serverSurfaces.flatMap(([surface, boot]) => [[surface, 'subscribe', boot, hooks, 'hookjoin'], [surface, 'subscribeBatch', boot, batchHooks, 'hookjoinbatch']]);

describe.each(setups)('on %s a topic joined by %s', (_surface, _hook, boot, handler, variant) => {
	let server, platform, client;
	let ref = 0;

	beforeAll(async () => {
		server = await boot({ ...handler }, variant);
		platform = server.platform;
		client = await connectRealClient(server.wsUrl);
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => {
		client?.close();
		await server?.stop();
	});

	const answer = async (at) => (await client.waitFor((frame) => frame?.ref === at && (frame.type === 'subscribed' || frame.type === 'subscribe-denied'), 5000))?.parsed.type;
	async function ask(message) {
		client.send({ ...message, ref: ++ref });
		return answer(ref);
	}
	// The server reads frames in order, so what stands before this one is done.
	const settled = () => ask({ type: 'subscribe', topic: 'settled' });
	async function check(topic, options) {
		client.send({ check: topic, options });
		return (await client.waitFor((frame) => frame?.event === 'checked' && frame.data.topic === topic, 5000))?.parsed.data.denial;
	}
	const members = (...topics) => topics.map((topic) => platform.subscribers(topic));

	it('leaves with the page after a single, a batch and a recovering subscribe', async () => {
		expect(await ask({ type: 'subscribe', topic: 'one' })).toBe('subscribed');
		expect(await ask({ type: 'subscribe-batch', topics: ['two', 'three'] })).toBe('subscribed');
		expect(await ask({ type: 'subscribe', topic: 'recover', recover: { offset: 0 } })).toBe('subscribed');
		expect(members('one', 'two', 'three', 'recover')).toEqual([1, 1, 1, 1]);
		client.send({ type: 'unsubscribe', topic: 'one' });
		client.send({ type: 'unsubscribe-batch', topics: ['two', 'three', 'recover'] });
		await settled();
		expect(members('one', 'two', 'three', 'recover')).toEqual([0, 0, 0, 0]);
	});

	it('is gone when the page asks again and is refused', async () => {
		expect(await ask({ type: 'subscribe', topic: 'lost' })).toBe('subscribed');
		client.send({ type: 'unsubscribe', topic: 'lost' });
		client.send({ refuse: 'lost' });
		expect(await ask({ type: 'subscribe', topic: 'lost' })).toBe('subscribe-denied');
		platform.publish('lost', 'news', 1);
		platform.publish('settled', 'news', 2);
		expect(await client.waitFor((frame) => frame?.topic === 'settled' && frame.event === 'news', 5000)).not.toBeNull();
		expect(client.frames.map((frame) => JSON.parse(frame)).filter((frame) => frame.topic === 'lost' && frame.event)).toEqual([]);
	});

	it.each(['subscribe', 'subscribe-batch'])('does not outlive a page that left while the hook ran, %s', async (type) => {
		const topic = 'late-' + type;
		client.send(type === 'subscribe' ? { type, topic, ref: ++ref } : { type, topics: [topic], ref: ++ref });
		const asked = ref;
		client.send({ type: 'unsubscribe', topic });
		client.send({ go: true });
		expect(await answer(asked)).toBe('subscribe-denied');
		expect(members(topic)).toEqual([0]);
	});

	it('does not outlive a second subscribe that the hook refuses', async () => {
		const topic = 'late-twice';
		client.send({ type: 'subscribe', topic, ref: ++ref });
		client.send({ type: 'unsubscribe', topic });
		client.send({ type: 'subscribe', topic, ref: ++ref });
		client.send({ go: true });
		expect(await answer(ref - 1)).toBe('subscribe-denied');
		client.send({ refuse: topic });
		client.send({ go: true });
		expect(await answer(ref)).toBe('subscribe-denied');
		expect(members(topic)).toEqual([0]);
	});

	it('leaves with the page when the server only checked the topic', async () => {
		for (const topic of ['checked', 'observed']) expect(await ask({ type: 'subscribe', topic })).toBe('subscribed');
		expect([await check('checked'), await check('early'), await check('observed', { requireGrant: true })]).toEqual([null, null, null]);
		expect(await ask({ type: 'subscribe', topic: 'early' })).toBe('subscribed');
		client.send({ type: 'unsubscribe-batch', topics: ['checked', 'early', 'observed'] });
		client.send({ refuse: 'checked' });
		expect(await ask({ type: 'subscribe', topic: 'checked' })).toBe('subscribe-denied');
		expect(members('checked', 'early', 'observed')).toEqual([0, 0, 0]);
	});

	it('does not outlive a page that left during a check', async () => {
		const topic = 'late-check';
		client.send({ type: 'subscribe', topic, ref: ++ref });
		client.send({ go: true });
		expect(await answer(ref)).toBe('subscribed');
		const checked = check(topic);
		client.send({ type: 'unsubscribe', topic });
		client.send({ go: true });
		expect(await checked).toBeNull();
		expect(members(topic)).toEqual([0]);
	});

	it('stays when a message hook made it, or when the server joined before', async () => {
		client.send({ join: 'message' });
		client.send({ join: 'first' });
		expect(await ask({ type: 'subscribe', topic: 'first' })).toBe('subscribed');
		client.send({ type: 'unsubscribe-batch', topics: ['message', 'first'] });
		await settled();
		expect(members('message', 'first')).toEqual([1, 1]);
	});

	it('ends when the policy becomes strict, also while the hook still runs', async () => {
		platform.authorizeWireSubscribe('legacy');
		expect(await ask({ type: 'subscribe', topic: 'held' })).toBe('subscribed');
		client.send({ type: 'subscribe', topic: 'late-strict', ref: ++ref });
		const asked = ref;
		await settled();
		platform.authorizeWireSubscribe('strict');
		client.send({ go: true });
		expect(await answer(asked)).toBe('subscribe-denied');
		expect(members('held', 'late-strict', 'message', 'first')).toEqual([0, 0, 1, 1]);
	});
});
