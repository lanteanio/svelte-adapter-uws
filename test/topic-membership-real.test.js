// A connection joins a topic through the page, the platform, a plugin helper or
// `ws.subscribe()`, and leaves through any of them. Every publish has to follow
// the membership that is left, on every server an application runs on.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HELLO_OK_CAP, parseBinaryFrame } from '../src/runtime/wire.js';
import { WS_CAPS, WS_SUBSCRIPTIONS } from '../src/runtime/utils.js';
import { connect as openPage } from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { pendingSubscribe, releaseSubscription, trackedSubscribe } from '../src/subscriptions.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const plain = {
	capability: 'room.events:1', schemaVersion: 1,
	encode: (event, data) => Buffer.from(JSON.stringify([event, data]))
};
const shared = { ...plain, shared: true };
const stateful = { ...plain, capability: 'room.state:1', state: { onAttach: () => ({}) } };
const built = (file) => import(new URL('./fixture/' + variantOut('subhook') + '/handler/' + file, import.meta.url).href);

describe.each(serverSurfaces)('topic membership on %s', (surface, boot) => {
	const released = [];
	const closed = [];
	const clients = [];
	let sockets = new Set();
	let server, platform, ref = 0;

	beforeAll(async () => {
		server = await boot({
			subscribe() {},
			open(ws) { sockets.add(ws); },
			unsubscribe(_ws, topic) { released.push(topic); },
			close(ws, { subscriptions }) { sockets.delete(ws); closed.push([...subscriptions]); }
		}, 'subhook');
		platform = server.platform;
		if (surface === 'built production') sockets = (await built('state.js')).wsConnections;
	}, REAL_BOOT_BUDGET_MS);
	afterEach(async () => {
		for (const client of clients.splice(0)) client.close();
		await expect.poll(() => sockets.size).toBe(0);
		released.length = closed.length = 0;
	});
	afterAll(() => server?.stop());

	async function connect(name, binary = false) {
		const before = new Set(sockets);
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		const opened = () => [...sockets].find((ws) => !before.has(ws));
		await expect.poll(opened).toBeDefined();
		const ids = new Map();
		Object.assign(client, { name, socket: opened(), seen: [] });
		client.ws.on('message', (raw, isBinary) => {
			if (isBinary) {
				const frame = parseBinaryFrame(raw);
				return client.seen.push([ids.get(frame.topicId), ...JSON.parse(Buffer.from(frame.payload).toString()), 'binary']);
			}
			const msg = JSON.parse(raw.toString());
			if (msg.type === 'wire-id') ids.set(msg.id, msg.topic);
			else if (msg.type === 'request') client.send({ type: 'reply', ref: msg.ref, data: name });
			else if (msg.event && msg.event !== 'end') client.seen.push([msg.topic, msg.event, msg.data, 'json']);
		});
		if (binary) await hello(client, true);
		return client;
	}

	async function hello(client, binary) {
		client.frames.length = 0;
		client.send({ type: 'hello', caps: binary ? [HELLO_OK_CAP, plain.capability, stateful.capability] : [HELLO_OK_CAP] });
		expect(await client.waitFor((f) => f?.type === 'hello-ok', 3000)).not.toBeNull();
	}

	async function join(client, topic) {
		const id = ++ref;
		client.send({ type: 'subscribe', topic, ref: id });
		expect((await client.waitFor((f) => f?.ref === id, 3000))?.parsed).toMatchObject({ type: 'subscribed', topic });
	}

	// The marker follows everything already sent, so an absent frame is absent.
	async function received(client) {
		const id = ++ref;
		platform.send(client.socket, 'control', 'end', id);
		expect(await client.waitFor((f) => f?.event === 'end' && f.data === id, 3000)).not.toBeNull();
		return client.seen.splice(0);
	}

	it('platform.unsubscribe ends every kind of join', async () => {
		const client = await connect('reader');
		const ws = client.socket;
		const topics = ['direct', 'tracked', 'platform', 'page'];
		ws.subscribe('direct');
		trackedSubscribe(ws, 'tracked');
		expect(await platform.subscribe(ws, 'platform')).toBeNull();
		await join(client, 'page');
		expect([...ws.getUserData()[WS_SUBSCRIPTIONS]]).toEqual(topics.slice(1));
		for (const topic of topics) {
			platform.publish(topic, 'before', 1);
			expect.soft(platform.unsubscribe(ws, topic), topic).toBe(true);
			expect.soft(platform.unsubscribe(ws, topic), topic).toBe(false);
			platform.publish(topic, 'after', 2);
		}
		expect(await received(client)).toEqual(topics.map((topic) => [topic, 'before', 1, 'json']));
		ws.subscribe('direct');
		await join(client, 'page');
		client.close();
		await expect.poll(() => sockets.size).toBe(0);
		if (surface !== 'built production') {
			expect(released).toEqual(topics.slice(1));
			expect(closed).toEqual([['page']]);
		}
	});

	// One leaves and one joins, so the number of members cannot give it away.
	it.each([['JSON', false], ['binary', true]])('every way to deliver reaches the current members (%s)', async (_form, binary) => {
		const topic = 'players-' + _form;
		const kept = await connect('kept');
		const removed = await connect('removed', binary);
		const added = await connect('added', binary);
		const elsewhere = await connect('elsewhere', true);
		await join(elsewhere, 'other');
		await join(kept, topic);
		await join(removed, topic);
		removed.socket.unsubscribe(topic);
		added.socket.subscribe(topic);

		platform.publish(topic, 'plain', 1);
		platform.publishWire(topic, 'wire', 2, plain);
		platform.publishWireBatch(topic, 'pair', [{ data: 3 }, { data: 4 }], plain);
		platform.publishGame(null, topic, 'game', 5);
		platform.deliverReceived(topic, 'remote', 6, { wire: plain, seq: 100 });
		platform.publishWire(topic, 'stateful', 7, stateful);
		platform.publishWire(topic, 'except', 8, plain, { excludeWs: kept.socket });
		const walked = [];
		platform.forEachSubscriber(topic, (ws) => walked.push(clients.find((c) => c.socket === ws)?.name));
		const replies = await platform.requestTopic(topic, 'ask', 9, { timeoutMs: 2000 });

		const events = ['plain', 'wire', 'pair', 'pair', 'game', 'remote', 'stateful', 'except'];
		const form = (event) => binary && surface !== 'Vite dev' && event !== 'plain' && event !== 'game' ? 'binary' : 'json';
		expect.soft(await received(added)).toEqual(events.map((event, i) => [topic, event, i + 1, form(event)]));
		expect.soft(await received(kept)).toEqual(events.slice(0, -1).map((event, i) => [topic, event, i + 1, 'json']));
		expect.soft(await received(removed)).toEqual([]);
		expect.soft(await received(elsewhere)).toEqual([]);
		expect.soft(walked.sort()).toEqual(['added', 'kept']);
		expect.soft(platform.subscribers(topic)).toBe(2);
		expect(replies.map((r) => r.reply).sort()).toEqual(['added', 'kept']);
	});

	it('a shared codec follows joins, leaves and later hellos', async () => {
		const topic = 'shared';
		const [a, b, c] = [await connect('a'), await connect('b', true), await connect('c', true)];
		await join(a, topic);
		await join(b, topic);
		c.socket.subscribe(topic);
		async function check(n, forms) {
			platform.publishWire(topic, 'delta', n, shared);
			for (const [i, client] of [a, b, c].entries()) {
				const form = forms[i] === 'binary' && surface === 'Vite dev' ? 'json' : forms[i];
				expect.soft(await received(client), client.name + ' at ' + n).toEqual(form ? [[topic, 'delta', n, form]] : []);
			}
		}
		await check(1, ['json', 'binary', 'binary']);
		b.socket.unsubscribe(topic);
		await hello(c, false);
		await check(2, ['json', null, 'json']);
		a.socket.unsubscribe(topic);
		b.socket.subscribe(topic);
		await hello(c, true);
		await check(3, [null, 'binary', 'binary']);
		expect(platform.unsubscribe(c.socket, topic)).toBe(true);
		await hello(c, true);
		await join(b, topic);
		await check(4, [null, 'binary', null]);
	});

	it.each(['page', 'server'])('a page that leaves keeps the joins of the server, joined first by the %s', async (first) => {
		const topics = ['own', 'own-batch', 'own-shared'].map((topic) => topic + '-' + first);
		const [tap, alone] = ['__cursor:' + topics[0], 'theirs-' + first];
		const client = await connect('page', true);
		const ws = client.socket;
		const joins = [() => { for (const topic of [...topics, tap]) ws.subscribe(topic); }, async () => { for (const topic of [...topics, alone]) await join(client, topic); }];
		// A derived topic without its topic ends with the page.
		ws.subscribe('__cursor:' + alone);
		for (const step of first === 'page' ? joins.reverse() : joins) await step();
		async function check(n) {
			const form = surface === 'Vite dev' ? 'json' : 'binary';
			for (const topic of [topics[0], topics[1], tap]) platform.publish(topic, 'news', n);
			platform.publishWire(topics[2], 'delta', n, shared);
			expect.soft(await received(client)).toEqual([[topics[0], 'news', n, 'json'], [topics[1], 'news', n, 'json'], [tap, 'news', n, 'json'], [topics[2], 'delta', n, form]]);
			expect.soft([...topics, tap].map((topic) => platform.subscribers(topic))).toEqual([1, 1, 1, 1]);
		}
		await check(1);
		client.send({ type: 'unsubscribe', topic: topics[0] });
		client.send({ type: 'unsubscribe-batch', topics: [...topics.slice(1), alone] });
		await expect.poll(() => ws.getUserData()[WS_SUBSCRIPTIONS].size).toBe(0);
		await check(2);
		if (surface !== 'built production') expect(released).toEqual([...topics, alone]);
		expect(platform.subscribers('__cursor:' + alone)).toBe(0);
		// Page and server can both join again, and the server can end all of it.
		await join(client, topics[0]);
		ws.subscribe(topics[0]);
		await check(3);
		expect([platform.unsubscribe(ws, topics[0]), platform.unsubscribe(ws, topics[0]), ws.unsubscribe(topics[1])]).toEqual([true, false, true]);
		expect(topics.map((topic) => platform.subscribers(topic))).toEqual([0, 0, 1]);
		client.close();
		await expect.poll(() => sockets.size).toBe(0);
		if (surface !== 'built production') expect(closed).toEqual([[]]);
	});

	it('a page joined with ws.subscribe alone shows the cursors of the others', async () => {
		const tracker = createCursor({ throttle: 0, topicThrottle: 0 });
		const mover = await connect('mover');
		const page = openPage({ url: server.wsUrl });
		let shown = new Map();
		const stop = cursor('canvas').subscribe((value) => { shown = value; });
		try {
			await expect.poll(() => sockets.size).toBe(2);
			const ws = [...sockets].find((socket) => socket !== mover.socket);
			await expect.poll(() => ws.getUserData()[WS_CAPS]?.size).toBeGreaterThan(0);
			ws.subscribe('__cursor:canvas');
			for (const x of [1, 2]) {
				tracker.update(mover.socket, 'canvas', { x, y: 0 }, platform);
				await expect.poll(() => [...shown.values()].map((entry) => entry.data?.x)).toEqual([x]);
			}
		} finally {
			stop();
			page.close();
			tracker.clear();
		}
	});

	it('ws.unsubscribe withdraws the grants, and the topic can be joined again', async () => {
		const topic = 'arena';
		const player = await connect('player');
		const ws = player.socket;
		const mayObserve = () => platform.checkSubscribe(ws, topic, { requireGrant: true });
		ws.subscribe(topic);
		expect(await mayObserve()).toBe('FORBIDDEN');
		for (const rejoin of [() => join(player, topic), () => platform.subscribe(ws, topic)]) {
			await rejoin();
			expect(await mayObserve()).toBeNull();
			platform.grantPublish(ws, topic);
			platform.publish(topic, 'in', 1);
			ws.unsubscribe(topic);
			platform.publish(topic, 'out', 2);
			expect.soft(await mayObserve()).toBe('FORBIDDEN');
			expect.soft(platform.publishGrant(ws)).toBeNull();
			expect.soft(await received(player)).toEqual([[topic, 'in', 1, 'json']]);
		}
	});

	it('forEachSubscriber passes over a connection that is ending', async () => {
		const [leaving, staying] = [await connect('leaving'), await connect('staying')];
		for (const { socket } of [leaving, staying]) socket.subscribe('walk');
		leaving.socket.end(4000);
		const walked = [];
		platform.forEachSubscriber('walk', (ws) => walked.push(ws));
		expect(walked).toEqual([staying.socket]);
	});

	it('ws.unsubscribe cancels a waiting subscribe only when it ended a membership', async () => {
		const { socket: ws } = await connect('waiting');
		for (const [topic, held] of [['new', false], ['held', true]]) {
			if (held) trackedSubscribe(ws, topic);
			const gate = Promise.withResolvers();
			const attempt = pendingSubscribe(ws, topic, async (lane) => { await gate.promise; return lane.install(); });
			ws.unsubscribe(topic);
			gate.resolve();
			expect(await attempt, topic).toEqual({ allowed: !held, live: !held });
			expect(ws.isSubscribed(topic)).toBe(!held);
		}
	});

	it('a release through an application wrapper around ws.unsubscribe stays a release', async () => {
		const { socket: ws } = await connect('wrapped');
		const calls = [];
		const { unsubscribe } = ws;
		ws.unsubscribe = (topic) => { calls.push(topic); return unsubscribe.call(ws, topic); };
		trackedSubscribe(ws, 'room');
		const gate = Promise.withResolvers();
		const attempt = pendingSubscribe(ws, 'room', async (lane) => { await gate.promise; return lane.install(); });
		expect(releaseSubscription(ws, 'room')).toBe(true);
		if (surface !== 'Vite dev') expect(calls).toContain('room');
		gate.resolve();
		expect(await attempt).toEqual({ allowed: true, live: true });
	});

	it.runIf(surface === 'built production')('relayed coalesced values and gap markers follow the membership', async () => {
		const lifecycle = await built('lifecycle.js');
		const topic = 'relayed';
		const client = await connect('peer');
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, lifecycle.RELAY_RESYNC_CAP] });
		expect(await client.waitFor((f) => f?.type === 'hello-ok', 3000)).not.toBeNull();
		client.socket.subscribe(topic);
		platform.publish(topic, 'seed', 0);
		const relay = () => {
			lifecycle.relayPublishCoalesced(topic, 'tick', 'k', '{"n":1}');
			lifecycle.signalRelayGaps([{ topic, count: 3 }]);
		};
		relay();
		expect(await received(client)).toEqual([[topic, 'seed', 0, 'json'], [topic, 'tick', { n: 1 }, 'json'], ['__replay:' + topic, 'gap', { lost: 3 }, 'json']]);
		client.socket.unsubscribe(topic);
		relay();
		expect(await received(client)).toEqual([]);
	});
});
