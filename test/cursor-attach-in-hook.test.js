// attach() asks the application's subscribe hook whether the connection may
// have the topic. A hook that itself calls attach() for the topic it is
// deciding must not be asked again by its own call without end. Over a real
// socket.

import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { pendingSubscribe, registerPrefixSubscribeGate } from '../src/subscriptions.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

let server, socket, dispose;
afterEach(async () => {
	socket?.close();
	await server?.close();
	dispose?.();
	server = socket = dispose = undefined;
});

/** Start a server whose subscribe hook is `makeHook(cursor)`, or `more.subscribeBatch(cursor)`, and connect one client. */
async function start(makeHook, more = {}) {
	const cursor = createCursor({ throttle: 0, topicThrottle: 0 });
	const state = { runs: 0, reports: [], attached: [] };
	dispose = setOperationalEventSink((record) => { state.reports.push(record.event); });
	const hook = makeHook(cursor);
	server = await createTestServer({
		handler: {
			upgrade: () => ({ id: 'visitor' }),
			...(more.subscribeBatch && { subscribeBatch: more.subscribeBatch(cursor) }),
			async subscribe(ws, topic, ctx) { state.runs++; return hook(ws, topic, ctx); },
			async message(ws, { data, platform }) {
				const request = JSON.parse(Buffer.from(data).toString());
				if (request.held) platform.send(ws, 'rpc', 'held', { ref: request.ref, held: ws.isSubscribed('__cursor:' + request.held) });
				if (request.admit) platform.send(ws, 'rpc', 'admitted', { ref: request.ref, ...await pendingSubscribe(ws, request.admit, ({ install }) => install()) });
				if (request.join) {
					const outcome = await cursor.attach(ws, request.join, platform).then(() => 'ok', (error) => error.reason ?? error.name);
					platform.send(ws, 'rpc', 'joined', { ref: request.ref, outcome });
				}
			}
		}
	});
	socket = new WebSocket(server.wsUrl);
	const frames = [];
	socket.addEventListener('message', ({ data }) => { if (typeof data === 'string') { try { frames.push(JSON.parse(data)); } catch { /* not JSON */ } } });
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	let ref = 0;
	const ask = async (request, match) => {
		const id = ++ref;
		socket.send(JSON.stringify({ ...request, ref: id }));
		await until(() => frames.some((f) => match(f, id)), 'the answer to ' + JSON.stringify(request));
		return frames.find((f) => match(f, id));
	};
	return {
		state,
		frames,
		send: (frame) => socket.send(JSON.stringify(frame)),
		subscribe: (topic) => ask({ type: 'subscribe', topic }, (f, id) => f.ref === id && (f.type === 'subscribed' || f.type === 'subscribe-denied')),
		held: async (topic) => (await ask({ held: topic }, (f, id) => f.event === 'held' && f.data?.ref === id)).data.held,
		admit: async (topic) => (await ask({ admit: topic }, (f, id) => f.event === 'admitted' && f.data?.ref === id)).data.live,
		join: async (topic) => (await ask({ join: topic }, (f, id) => f.event === 'joined' && f.data?.ref === id)).data.outcome
	};
}

describe('attach() called from the subscribe hook of its own topic', () => {
	it('subscribes the topic and its cursors, runs the hook twice and reports nothing', async () => {
		const client = await start((cursor) => async (ws, topic, { platform }) => { if (topic === 'board') await cursor.attach(ws, topic, platform); });
		expect(await client.subscribe('board')).toMatchObject({ type: 'subscribed', topic: 'board' });
		expect(await client.held('board')).toBe(true);
		// Once for the frame, once for the check of attach().
		expect(client.state.runs).toBe(2);
		expect(client.state.reports).toEqual([]);
	});

	it('leaves no cursors when the hook refuses the topic after its attach', async () => {
		const client = await start((cursor) => async (ws, topic, { platform }) => { await cursor.attach(ws, topic, platform); return false; });
		expect((await client.subscribe('board')).type).toBe('subscribe-denied');
		expect(await client.held('board')).toBe(false);
		expect(client.state.runs).toBe(2);
	});

	it.each([[true, null], [false, 'FORBIDDEN']])('ends when the hook does not wait for its attach and answers %s', async (answer, refused) => {
		const outcomes = [];
		const client = await start((cursor) => (ws, topic, { platform }) => {
			sleep(5).then(() => cursor.attach(ws, topic, platform)).then(() => outcomes.push(null), (error) => outcomes.push(error.reason));
			return answer;
		});
		await client.subscribe('board');
		await until(() => outcomes.length === 2, 'both attaches');
		await sleep(60);
		expect(outcomes).toEqual([refused, refused]);
		expect(client.state.runs).toBe(2);
		expect(await client.held('board')).toBe(answer);
	});
});

describe('attach() in a hook whose topic is taken away meanwhile', () => {
	// The hook waits before its attach, then its attach waits for the check.
	it.each(['before', 'during'])('ends quietly %s its attach, and the other topics of the batch stay', async (when) => {
		const gates = [];
		const runs = [];
		const client = await start(() => () => {}, {
			subscribeBatch: (cursor) => async (ws, topics, { platform }) => {
				runs.push(topics);
				await new Promise((resolve) => gates.push(resolve));
				await Promise.all(topics.map((topic) => cursor.attach(ws, topic, platform)));
			}
		});
		const go = async (count) => { await until(() => gates.length === count, count + ' hooks'); for (const open of gates.splice(0)) open(); };
		client.send({ type: 'subscribe-batch', topics: ['left', 'kept'], ref: 1 });
		if (when === 'during') await go(1);
		await until(() => gates.length > 0, 'the hook');
		client.send({ type: 'unsubscribe', topic: 'left' });
		expect(await client.held('left')).toBe(false);
		if (when === 'before') await go(1);
		// The check of the attach that is still wanted, and of the other one if it had begun.
		await go(when === 'before' ? 1 : 2);
		const answer = (topic) => client.frames.find((f) => f.ref === 1 && f.topic === topic);
		await until(() => answer('left') && answer('kept'), 'the answers');
		expect(answer('left')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect(answer('kept')).toMatchObject({ type: 'subscribed' });
		expect([await client.held('left'), await client.held('kept')]).toEqual([false, true]);
		expect(client.state.reports).toEqual([]);
		expect(runs).toHaveLength(when === 'before' ? 2 : 3);
	});

	it('attaches nothing under either name of a topic that a gate renames', async () => {
		registerPrefixSubscribeGate('@attach-in-hook/', (_ws, topic) => ({ allow: true, topic: 'inner:' + topic.slice(16) }));
		const gates = [];
		const names = ['inner:board', '@attach-in-hook/board'];
		const client = await start((cursor) => async (ws, topic, { platform }) => {
			await new Promise((resolve) => gates.push(resolve));
			await Promise.all(names.map((name) => cursor.attach(ws, name, platform)));
		});
		client.send({ type: 'subscribe', topic: names[1], ref: 1 });
		await until(() => gates.length === 1, 'the hook');
		client.send({ type: 'unsubscribe', topic: names[1] });
		expect(await client.held(names[0])).toBe(false);
		gates[0]();
		await until(() => client.frames.some((f) => f.ref === 1), 'the answer');
		expect(client.frames.find((f) => f.ref === 1)).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect([await client.held(names[0]), await client.held(names[1]), client.state.runs]).toEqual([false, false, 1]);
	});

	it('follows the runs of hooks only once an attach may come from one', async () => {
		const runs = globalThis[Symbol.for('adapter-uws.subscribe-hook-runs')];
		runs.storage = null;
		const client = await start((cursor) => async (ws, topic, { platform }) => { if (topic === 'inside') await cursor.attach(ws, topic, platform); });
		await client.subscribe('board');
		expect(await client.join('board')).toBe('ok');
		expect(runs.storage).toBeNull();
		await client.subscribe('inside');
		expect(runs.storage).not.toBeNull();
	});

	it('attaches in a room that the server has granted again while the hook of the subscribe before still runs', async () => {
		// The first attach of the process that comes while a hook runs.
		globalThis[Symbol.for('adapter-uws.subscribe-hook-runs')].storage = null;
		const gates = [];
		const client = await start(() => async () => { if (client.state.runs === 1) await new Promise((resolve) => gates.push(resolve)); });
		client.send({ type: 'subscribe', topic: 'board', ref: 1 });
		await until(() => gates.length === 1, 'the hook');
		client.send({ type: 'unsubscribe', topic: 'board' });
		expect(await client.admit('board')).toBe(true);
		expect(await client.join('board')).toBe('ok');
		gates[0]();
		// The connection holds the room by now, so the old request is told so.
		await until(() => client.frames.some((f) => f.ref === 1), 'the answer');
		expect(client.frames.find((f) => f.ref === 1)).toMatchObject({ type: 'subscribed' });
		expect(await client.held('board')).toBe(true);
	});
});

describe('attach() from a message', () => {
	it('waits for its own answer while another attach for the topic is being checked', async () => {
		const client = await start((cursor) => async (ws, topic, { platform }) => {
			await cursor.attach(ws, topic, platform);
			await sleep(50);
			return false;
		});
		expect(await Promise.all([client.join('private'), client.join('private')])).toEqual(['FORBIDDEN', 'FORBIDDEN']);
		expect(await client.held('private')).toBe(false);
	});

	it('still refuses a topic the hook refuses, and joins one it allows', async () => {
		const client = await start(() => async (_ws, topic) => topic !== 'private');
		expect(await client.join('private')).toBe('FORBIDDEN');
		expect(await client.held('private')).toBe(false);
		expect(await client.join('board')).toBe('ok');
		expect(await client.held('board')).toBe(true);
	});
});
