// attach() asks the application's subscribe hook whether the connection may
// have the topic. A hook that itself calls attach() for the topic it is
// deciding must not be asked again by its own call without end. Over a real
// socket.

import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { createCursor } from '../src/plugins/cursor/server.js';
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

/** Start a server whose subscribe hook is `makeHook(cursor)` and connect one client. */
async function start(makeHook) {
	const cursor = createCursor({ throttle: 0, topicThrottle: 0 });
	const state = { runs: 0, reports: [], attached: [] };
	dispose = setOperationalEventSink((record) => { state.reports.push(record.event); });
	const hook = makeHook(cursor);
	server = await createTestServer({
		handler: {
			upgrade: () => ({ id: 'visitor' }),
			async subscribe(ws, topic, ctx) { state.runs++; return hook(ws, topic, ctx); },
			async message(ws, { data, platform }) {
				const request = JSON.parse(Buffer.from(data).toString());
				if (request.held) platform.send(ws, 'rpc', 'held', { ref: request.ref, held: ws.isSubscribed('__cursor:' + request.held) });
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
		subscribe: (topic) => ask({ type: 'subscribe', topic }, (f, id) => f.ref === id && (f.type === 'subscribed' || f.type === 'subscribe-denied')),
		held: async (topic) => (await ask({ held: topic }, (f, id) => f.event === 'held' && f.data?.ref === id)).data.held,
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
