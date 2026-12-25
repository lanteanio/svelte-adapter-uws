// An application may arm client subscribe authorization in legacy mode, where its
// own hook decides, and make it strict later. Strict asks for a server grant for
// every topic, so what a client joined on the word of the hook alone ends then.
// What server code joined does not, whoever came first.

import { afterEach, describe, expect, it } from 'vitest';
import { createGroup } from '../src/plugins/groups/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';
import * as parkingHooks from './fixture/src/hooks.ws.subscription-state.js';

const teardown = [];
afterEach(async () => { for (const stop of teardown.splice(0).reverse()) await stop(); });

const parsed = (client) => client.frames.map((frame) => JSON.parse(frame));
const denials = (client) => parsed(client).filter((frame) => frame.type === 'subscribe-denied').map(({ topic, ref, reason }) => [topic, ref, reason]);

async function subscribe(client, ref, ...topics) {
	client.send(topics.length === 1 ? { type: 'subscribe', topic: topics[0], ref } : { type: 'subscribe-batch', topics, ref });
	for (const topic of topics) {
		expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic && frame.ref === ref, 5000), topic).not.toBeNull();
	}
}

it.each(serverSurfaces)('ends hook-only subscriptions when legacy becomes strict on %s', async (surface, boot) => {
	let sockets = new Set();
	const server = await boot({ subscribe() {}, open(ws) { sockets.add(ws); } }, 'subhook');
	teardown.push(() => server.stop());
	const { platform } = server;
	if (surface === 'built production') {
		sockets = (await import(new URL('./fixture/' + variantOut('subhook') + '/handler/state.js', import.meta.url).href)).wsConnections;
	}
	const client = await connectRealClient(server.wsUrl);
	teardown.push(() => client.close());
	await expect.poll(() => sockets.size).toBe(1);
	const [ws] = sockets;

	await subscribe(client, 1, 'before');
	await subscribe(client, 2, 'taken');
	expect(platform.authorizeWireSubscribe()).toBe('legacy');
	await subscribe(client, 3, 'between');
	await subscribe(client, 4, 'many:1', 'many:2');
	await subscribe(client, 5, 'left');
	client.send({ type: 'unsubscribe', topic: 'left' });
	await expect.poll(() => platform.subscribers('left')).toBe(0);
	for (const topic of ['taken', 'left', 'server']) expect(await platform.subscribe(ws, topic)).toBeNull();
	ws.subscribe('own:first');
	await subscribe(client, 6, 'own:first', 'own:second', 'own:left');
	ws.subscribe('own:second');
	ws.subscribe('own:left');
	client.send({ type: 'unsubscribe', topic: 'own:left' });
	await subscribe(client, 7, 'own:left');
	const own = ['own:first', 'own:second', 'own:left'];
	expect(platform.authorizeWireSubscribe('legacy')).toBe('legacy');
	expect(platform.subscribers('before')).toBe(1);
	expect(denials(client)).toEqual([]);

	expect(platform.authorizeWireSubscribe('strict')).toBe('strict');
	expect(platform.authorizeWireSubscribe('strict')).toBe('strict');
	for (const topic of ['before', 'between', 'many:1', 'many:2', ...own, 'taken', 'left', 'server']) platform.publish(topic, 'news', 1);
	expect(await client.waitFor((frame) => frame?.topic === 'server' && frame.event === 'news', 5000)).not.toBeNull();
	expect(parsed(client).filter((frame) => frame.event === 'news').map((frame) => frame.topic)).toEqual([...own, 'taken', 'left', 'server']);
	expect(denials(client)).toEqual([
		['before', 1, 'FORBIDDEN'], ['between', 3, 'FORBIDDEN'], ['many:1', 4, 'FORBIDDEN'], ['many:2', 4, 'FORBIDDEN'],
		['own:first', 6, 'FORBIDDEN'], ['own:second', 6, 'FORBIDDEN'], ['own:left', 7, 'FORBIDDEN']
	]);

	client.send({ type: 'subscribe', topic: 'before', ref: 8 });
	await expect.poll(() => denials(client).at(-1)).toEqual(['before', 8, 'FORBIDDEN']);
	client.send({ type: 'subscribe', topic: 'server', ref: 9 });
	expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 9, 5000)).not.toBeNull();
	expect(platform.unsubscribe(ws, 'own:first')).toBe(true);
	ws.unsubscribe('own:second');
	expect(own.map((topic) => platform.subscribers(topic))).toEqual([0, 0, 1]);
}, REAL_BOOT_BUDGET_MS);

it.each(serverSurfaces)('lets a server grant finish that waits for its hook on %s', async (surface, boot) => {
	let sockets = new Set();
	const server = await boot({ ...parkingHooks, open(ws) { sockets.add(ws); } }, 'subscriptionstate');
	teardown.push(() => server.stop());
	const { platform } = server;
	if (surface === 'built production') {
		sockets = (await import(new URL('./fixture/' + variantOut('subscriptionstate') + '/handler/state.js', import.meta.url).href)).wsConnections;
	}
	const client = await connectRealClient(server.wsUrl);
	teardown.push(() => client.close());
	await expect.poll(() => sockets.size).toBe(1);
	const [ws] = sockets;
	platform.authorizeWireSubscribe('legacy');
	const answers = {};
	let attempt = 0;
	for (const topic of ['granted', 'refused']) {
		const grant = platform.subscribe(ws, topic).then((denial) => { answers[topic] = denial; });
		const server = attempt++, page = attempt++;
		client.send({ type: 'subscribe', topic, ref: page });
		expect(await client.waitFor((frame) => frame?.event === 'parked' && frame.data.index === page, 5000)).not.toBeNull();
		client.send({ type: 'finish', index: page });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === page, 5000)).not.toBeNull();
		answers[topic + ' waits'] = { grant, server };
	}

	platform.authorizeWireSubscribe('strict');
	expect(['granted', 'refused'].map((topic) => platform.subscribers(topic))).toEqual([0, 0]);
	// The page asks again before the grant is there. That request waits for it.
	client.send({ type: 'subscribe', topic: 'granted', ref: 'again' });
	for (const [topic, denial] of [['granted'], ['refused', 'FORBIDDEN']]) {
		const { grant, server } = answers[topic + ' waits'];
		client.send({ type: 'finish', index: server, denial });
		await grant;
	}
	expect([answers.granted, answers.refused]).toEqual([null, 'FORBIDDEN']);
	expect(['granted', 'refused'].map((topic) => platform.subscribers(topic))).toEqual([1, 0]);
	expect(await client.waitFor((frame) => frame?.event === 'parked' && frame.data.index === attempt, 5000)).not.toBeNull();
	client.send({ type: 'finish', index: attempt });
	expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 'again', 5000)).not.toBeNull();
	expect(denials(client).filter(([, ref]) => ref === 'again')).toEqual([]);
}, REAL_BOOT_BUDGET_MS);

describe.runIf(hasUWS)('a later strict call and the plugins', () => {
	it('takes the page off the roster of a topic it loses and leaves its group alone', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const presence = createPresence({ heartbeat: 0 });
		const group = createGroup('lobby');
		let socket;
		// The policy of the configuration, under which clients join before `init` ends.
		const server = await createTestServer({
			authorizeWireSubscribe: true,
			handler: {
				upgrade: () => ({ id: 'ada' }),
				open(ws) { socket = ws; },
				subscribe(ws, topic, context) {
					return topic === '__group:lobby' ? group.hooks.subscribe(ws, topic, context) : presence.hooks.subscribe(ws, topic, context);
				},
				unsubscribe: presence.hooks.unsubscribe,
				close: presence.hooks.close
			}
		});
		teardown.push(() => server.close(), () => presence.clear(), () => group.close(server.platform));
		const client = await connectRealClient(server.wsUrl);
		teardown.push(() => client.close());
		await subscribe(client, 1, 'room');
		await subscribe(client, 2, 'granted');
		await subscribe(client, 3, '__group:lobby');
		expect(await server.platform.subscribe(socket, 'granted')).toBeNull();
		await expect.poll(() => [presence.count('room'), presence.count('granted'), group.count()]).toEqual([1, 1, 1]);

		server.platform.authorizeWireSubscribe('strict');
		await expect.poll(() => presence.count('room')).toBe(0);
		expect(['room', '__presence:room', 'granted', '__presence:granted', '__group:lobby'].map((topic) => server.platform.subscribers(topic)))
			.toEqual([0, 0, 1, 1, 1]);
		expect([presence.count('granted'), group.count()]).toEqual([1, 1]);
		await expect.poll(() => denials(client)).toEqual([['room', 1, 'FORBIDDEN']]);
	});
});
