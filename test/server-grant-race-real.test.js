// A client that asks for a topic while platform.subscribe still waits for a
// subscribe hook of that topic gets the outcome of that call. Without a call in
// flight it is refused at once.

import { afterEach, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { afterServerGrant, isSubscriptionSettled, markSideEffectHooks } from '../src/subscriptions.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import * as grantHandler from './fixture/src/hooks.ws.grant.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const boot = {
	async 'built server'() {
		const runtime = await startRealRuntime({ variant: 'upgradegrant' });
		return { url: runtime.wsUrl, close: () => runtime.stop() };
	},
	async createTestServer(handler) {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, platform: server.platform, close: () => server.close() };
	},
	async 'vite dev'(handler) {
		let platform;
		const vite = await bootViteDev({ handler: { ...handler, init(ctx) { platform = ctx.platform; } }, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + vite.port + '/ws', get platform() { return platform; }, close: vite.close };
	}
};
const open = [];
afterEach(async () => { for (const one of open.splice(0).reverse()) await one.close(); });

async function connect(server) {
	const client = await connectRealClient(server.url);
	open.push(client);
	return client;
}
const answers = (client, topic) => client.frames.map((raw) => JSON.parse(raw)).filter((f) => f.topic === topic && f.type?.startsWith('subscribe')).map((f) => [f.ref, f.type, f.reason]);
const ask = (client, topic) => {
	client.send({ type: 'subscribe', topic, ref: 1 });
	client.send({ type: 'subscribe-batch', topics: [topic, 'other'], ref: 2 });
};
const probe = (client, event) => client.waitFor((f) => f?.topic === 'probe' && f.event === event, 5000);

describe.skipIf(!hasUWS).each(Object.keys(boot))('a client request during a server grant on %s', (surface) => {
	it('waits for the grant, and only for the topic that has one', async () => {
		const server = await boot[surface](grantHandler);
		open.push(server);
		const client = await connect(server);
		client.send({ type: 'start-delayed-grant', topic: 'delayed-room' });
		await probe(client, 'hook-entered');
		ask(client, 'delayed-room');
		client.send({ type: 'subscribe', topic: 'other', ref: 3 });
		await client.waitFor((f) => f?.ref === 3, 5000);
		expect(answers(client, 'other')).toEqual([[3, 'subscribe-denied', 'FORBIDDEN']]);
		expect(answers(client, 'delayed-room')).toEqual([]);
		client.send({ type: 'release-delayed' });
		await expect.poll(() => answers(client, 'delayed-room').length, { timeout: 5000 }).toBe(2);
		expect(answers(client, 'delayed-room')).toEqual([[1, 'subscribed', undefined], [2, 'subscribed', undefined]]);
		expect(answers(client, 'other').at(-1)).toEqual([2, 'subscribe-denied', 'FORBIDDEN']);
	}, 400000);

	it('waits for the other grant when a second one for the topic is refused', async () => {
		const server = await boot[surface](grantHandler);
		open.push(server);
		const client = await connect(server);
		client.send({ type: 'start-delayed-grant', topic: 'delayed-room' });
		await probe(client, 'hook-entered');
		ask(client, 'delayed-room');
		client.send({ type: 'refused-grant', topic: 'delayed-room' });
		expect((await probe(client, 'grant-refused')).parsed.data.denial).toBe('FORBIDDEN');
		client.send({ type: 'subscribe', topic: 'delayed-room', ref: 3 });
		client.send({ type: 'release-delayed' });
		await expect.poll(() => answers(client, 'delayed-room').length, { timeout: 5000 }).toBe(3);
		expect(answers(client, 'delayed-room').map((answer) => answer[1])).toEqual(['subscribed', 'subscribed', 'subscribed']);
	}, 400000);

	it('lets 16 requests wait at once, however many grants overlap', async () => {
		const server = await boot[surface](grantHandler);
		open.push(server);
		const client = await connect(server);
		client.send({ type: 'start-delayed-grant', topic: 'delayed-room' });
		await probe(client, 'hook-entered');
		const refused = () => client.frames.filter((raw) => JSON.parse(raw).event === 'grant-refused').length;
		for (let round = 1; round <= 3; round++) {
			for (let i = 0; i < 16; i++) client.send({ type: 'subscribe', topic: 'delayed-room', ref: round * 100 + i });
			client.send({ type: 'refused-grant', topic: 'delayed-room' });
			await expect.poll(refused, { timeout: 5000 }).toBe(round);
		}
		await expect.poll(() => answers(client, 'delayed-room').length, { timeout: 5000 }).toBe(32);
		client.send({ type: 'release-delayed' });
		await expect.poll(() => answers(client, 'delayed-room').length, { timeout: 5000 }).toBe(48);
		const types = answers(client, 'delayed-room').map((answer) => answer[1]);
		expect(types.slice(0, 32).every((type) => type === 'subscribe-denied')).toBe(true);
		expect(types.slice(32).every((type) => type === 'subscribed')).toBe(true);
	}, 400000);

	it.each([
		['presence', false], ['presence', true], ['cursor', false], ['cursor', true], ['cursor', false, false], ['cursor', true, false]
	])('drops a waiting %s snapshot request when the page leaves, asked again: %s, with the feed: %s', async (plugin, again, feed = true) => {
		const server = await boot[surface](grantHandler);
		open.push(server);
		const client = await connect(server);
		const ask = { type: plugin + '-snapshot', topic: 'delayed-room', feed };
		const tap = '__' + plugin + (feed ? ':' : ':__move:') + 'delayed-room';
		client.send({ type: 'start-delayed-grant', topic: 'delayed-room' });
		await probe(client, 'hook-entered');
		client.send(ask);
		client.send({ type: 'unsubscribe', topic: tap });
		if (again) client.send(ask);
		client.send({ type: 'release-delayed' });
		await probe(client, 'delayed-result');
		client.send({ type: 'holds', topic: tap });
		expect((await probe(client, 'holds')).parsed.data.held).toBe(again);
		// A cursor snapshot is several frames, each with an event of its own.
		const events = client.frames.map((raw) => JSON.parse(raw)).filter((f) => f.topic === '__' + plugin + ':delayed-room').map((f) => f.event);
		expect(events.length > 0).toBe(again);
		expect(new Set(events).size).toBe(events.length);
	}, 400000);

	it('is refused when the topic is revoked meanwhile, and a closed socket leaves nothing behind', async () => {
		const server = await boot[surface](grantHandler);
		open.push(server);
		const client = await connect(server);
		client.send({ type: 'start-delayed-grant', topic: 'delayed-room' });
		await probe(client, 'hook-entered');
		ask(client, 'delayed-room');
		client.send({ type: 'revoke-delayed', topic: 'delayed-room' });
		await expect.poll(() => answers(client, 'delayed-room').length, { timeout: 5000 }).toBe(2);
		expect(answers(client, 'delayed-room').map((answer) => answer[1])).toEqual(['subscribe-denied', 'subscribe-denied']);
		client.send({ type: 'cap-disarm' });
		expect((await probe(client, 'cap-disarmed')).parsed.data.held).toEqual([]);

		const leaving = await connect(server);
		leaving.send({ type: 'start-delayed-grant', topic: 'delayed-room' });
		await probe(leaving, 'hook-entered');
		ask(leaving, 'delayed-room');
		leaving.close();
		await pause(100);
		client.send({ type: 'release-delayed', topic: 'delayed-room' });
		await probe(client, 'delayed-released');
		await pause(50);
		if (server.platform) expect(server.platform.subscribers('delayed-room')).toBe(0);
	}, 400000);
});

describe.skipIf(!hasUWS).each(['createTestServer', 'vite dev'])('platform.subscribe in open on %s', (surface) => {
	async function start(ms, answer) {
		const presence = createPresence(), cursors = createCursor();
		const server = await boot[surface]({
			upgrade: () => ({ id: 1 }),
			async open(ws, { platform }) { await platform.subscribe(ws, 'team'); },
			...markSideEffectHooks({ async subscribe() { await pause(ms); return answer(); } }, ['subscribe']),
			message(ws, ctx) { presence.hooks.message(ws, ctx); cursors.hooks.message(ws, ctx); }
		});
		open.push(server, { close() { presence.clear(); cursors.clear(); } });
		return server;
	}

	it.each([0, 5, 40])('lets a client in that asks right away while the hook waits %i ms', async (ms) => {
		const server = await start(ms, () => undefined);
		await Promise.all(Array.from({ length: 10 }, async () => {
			const client = await connect(server);
			ask(client, 'team');
			await expect.poll(() => answers(client, 'team').map((answer) => answer[1]), { timeout: 5000 }).toEqual(['subscribed', 'subscribed']);
		}));
	});

	it('answers a snapshot request that only watches, and asks once', async () => {
		const client = await connect(await start(40, () => undefined));
		for (const type of ['presence-snapshot', 'cursor-snapshot']) client.send({ type, topic: 'team' });
		for (const topic of ['__presence:team', '__cursor:team']) expect(await client.waitFor((f) => f?.topic === topic, 5000), topic).not.toBeNull();
	});

	it('does not serve a client that left while it waited', async () => {
		const asked = [], served = [], settled = [];
		let socket, release;
		const server = await boot[surface]({
			upgrade: () => ({ id: 1 }),
			open(ws, { platform }) { socket = ws; void platform.subscribe(ws, 'team'); },
			...markSideEffectHooks({ subscribe: () => new Promise((resolve) => { release = resolve; }) }, ['subscribe']),
			message(ws, { data }) {
				const ask = Buffer.from(data).toString();
				asked.push(ask);
				void afterServerGrant(ws, 'team', () => { served.push(ask); return ask; }).then((answer) => settled.push(answer));
			}
		});
		open.push(server);
		(await connect(server)).send('stays');
		await expect.poll(() => asked.length, { timeout: 5000 }).toBe(1);
		expect(served).toEqual([]);
		release();
		await expect.poll(() => settled, { timeout: 5000 }).toEqual(['stays']);
		const leaving = await connect(server);
		leaving.send('leaves');
		await expect.poll(() => asked, { timeout: 5000 }).toEqual(['stays', 'leaves']);
		leaving.ws.close();
		// The wait ends with the socket. The hook has not answered.
		await expect.poll(() => settled, { timeout: 5000 }).toEqual(['stays', undefined]);
		expect(isSubscriptionSettled(socket)).toBe(true);
		expect(await afterServerGrant(socket, 'team', () => served.push('closed'))).toBeUndefined();
		expect(served).toEqual(['stays']);
	});

	it.each([['refuses', () => false], ['throws', () => { throw new Error('no store'); }]])('refuses the client when the hook %s', async (_name, answer) => {
		const server = await start(40, answer);
		const client = await connect(server);
		ask(client, 'team');
		await expect.poll(() => answers(client, 'team').map((one) => one[1]), { timeout: 5000 }).toEqual(['subscribe-denied', 'subscribe-denied']);
		expect(server.platform.subscribers('team')).toBe(0);
	});
});
