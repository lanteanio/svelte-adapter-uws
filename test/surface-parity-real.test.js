// The same hooks give the same answers on the built server, createTestServer
// and the dev server.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectRealClient } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';
import * as hooks from './fixture/src/hooks.ws.surface-parity.js';

/** Send several frames in one write. */
function burst(client, ...frames) {
	const socket = client.ws._socket;
	socket.cork();
	for (const frame of frames) client.send(frame);
	socket.uncork();
}

// Counts on over all surfaces: createTestServer and the dev server share one
// hooks module, which records closed connections by name.
let connections = 0;

describe.each(serverSurfaces)('%s', (surface, boot) => {
	let server;
	beforeAll(async () => { server = await boot({ ...hooks }, 'surfaceparity'); }, 400_000);
	afterAll(async () => { await server?.stop(); });

	async function connect(...topics) {
		const name = 'c' + ++connections;
		const client = await connectRealClient(server.wsUrl + '?name=' + name);
		const reply = (cmd) => client.waitFor((frame) => frame?.cmd === cmd, 4000);
		const ask = async (cmd, fields) => {
			client.frames.length = 0;
			client.send({ cmd, ...fields });
			return (await reply(cmd))?.parsed.result;
		};
		for (const topic of topics) {
			client.send({ type: 'subscribe', topic, ref: 1 });
			await client.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic, 4000);
		}
		return { name, client, ask, reply };
	}
	const closedAs = (observer, name) => expect.poll(() => observer.ask('closed', { name }), { timeout: 5000 });

	it('counts only the connections that stay, and still visits the leaving one', async () => {
		const observer = await connect();
		const first = await connect('room'), second = await connect('room');
		first.client.ws.close();
		await closedAs(observer, first.name).toMatchObject({ code: 1005, count: 1, visited: [first.name, second.name], topics: ['room'] });
		second.client.ws.close();
		await closedAs(observer, second.name).toMatchObject({ code: 1005, count: 0, visited: [second.name], topics: ['room'] });
		observer.client.ws.close();
	});

	it('publishes from a socket only once it has subscribed to a topic', async () => {
		const receiver = await connect('room'), sender = await connect();
		receiver.client.frames.length = 0;
		expect(await sender.ask('publish', { topic: 'room' })).toBe(false);
		expect(await sender.ask('join', { topic: 'other' })).toBe(true);
		expect(await sender.ask('publish', { topic: 'empty' })).toBe(false);
		expect(await sender.ask('publish', { topic: 'room' })).toBe(true);
		expect(await sender.ask('leave', { topic: 'other' })).toEqual([true, false]);
		expect(await sender.ask('publish', { topic: 'room' })).toBe(true);
		expect(await receiver.reply('published')).not.toBeNull();
		await receiver.client.waitFor(() => receiver.client.frames.filter((frame) => frame.includes('"published"')).length === 2, 4000);
		receiver.client.send({ cmd: 'cork' });
		await receiver.reply('cork');
		expect(receiver.client.frames.filter((frame) => frame.includes('"published"'))).toHaveLength(2);
		// A subscription the client asked for counts as one, alone or in a batch.
		expect(await receiver.ask('publish', { topic: 'room' })).toBe(false);
		sender.client.send({ type: 'subscribe', topic: 'room', ref: 2 });
		await sender.client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 2, 4000);
		expect(await receiver.ask('publish', { topic: 'room' })).toBe(true);
		const batch = await connect();
		batch.client.send({ type: 'subscribe-batch', topics: ['x', 'y'], ref: 3 });
		await batch.client.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === 'y', 4000);
		expect(await batch.ask('publish', { topic: 'room' })).toBe(true);
		for (const { client } of [receiver, sender, batch]) client.ws.close();
	});

	it('handles frames of one write in order', async () => {
		const observer = await connect();
		const answered = await connect();
		burst(answered.client, { type: 'subscribe', topic: 'burst', ref: 1 }, { cmd: 'answer', topic: 'burst' });
		expect((await answered.reply('answer'))?.parsed.result).toEqual([true, 1]);
		expect(await answered.client.waitFor((frame) => frame?.event === 'answer', 4000)).not.toBeNull();
		answered.client.ws.close();

		const left = await connect();
		burst(left.client, { type: 'subscribe', topic: 'burst', ref: 1 }, { type: 'unsubscribe', topic: 'burst' }, { cmd: 'cork' });
		expect(await left.reply('cork')).not.toBeNull();
		expect(left.client.frames.join('')).toContain('"subscribed"');
		expect(left.client.frames.join('')).not.toContain('subscribe-denied');
		left.client.ws.close();
		await closedAs(observer, left.name).toMatchObject({ log: ['subscribe burst', 'unsubscribe burst', 'cork'], topics: [] });

		const failed = await connect();
		burst(failed.client, { type: 'subscribe', topic: 'burst', ref: 1 }, { cmd: 'fail' }, { cmd: 'cork' });
		await closedAs(observer, failed.name).toMatchObject({ log: ['subscribe burst', 'fail'], topics: ['burst'] });

		// The ws library reads a close frame together with the message before it.
		if (surface !== 'Vite dev') {
			const gone = await connect();
			const socket = gone.client.ws._socket;
			socket.cork();
			gone.client.send({ type: 'subscribe', topic: 'burst', ref: 1 });
			gone.client.ws.close();
			socket.uncork();
			await closedAs(observer, gone.name).toMatchObject({ topics: ['burst'] });
		}
		observer.client.ws.close();
	});

	it('gives the upgrade hook a trace context of null and fills in the client address', async () => {
		const visitor = await connect();
		expect(await visitor.ask('user')).toEqual({ traceContext: null, remoteAddress: expect.stringMatching(/^(127\.0\.0\.1|::1)$/) });
		visitor.client.ws.close();
	});

	it('prints a thrown error only outside production', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { client } = await connect();
			client.send({ cmd: 'fail' });
			await expect.poll(() => error.mock.calls.some(([line]) => String(line).includes('ADAPTER-ERR-MESSAGE-HOOK'))).toBe(true);
			const expected = surface === 'built production' ? [] : ['failed on purpose'];
			// createTestServer has no authentication endpoint.
			if (surface !== 'createTestServer') {
				const answer = await fetch(server.wsUrl.replace('ws:', 'http:').replace(/\/ws$/, '/__ws/auth'), { method: 'POST', headers: { 'x-requested-with': 'XMLHttpRequest' } });
				expect(answer.status).toBe(500);
				if (surface === 'Vite dev') expected.push('authentication failed on purpose');
			}
			await new Promise((resolve) => setImmediate(resolve));
			const thrown = error.mock.calls.map((call) => call.at(-1)).filter((value) => value instanceof Error);
			expect(thrown.map(({ message }) => message)).toEqual(expected);
			for (const { stack } of thrown) expect(stack).toContain('hooks.ws.surface-parity.js');
			if (surface === 'built production') expect(JSON.stringify(error.mock.calls)).not.toContain('"failed on purpose');
		} finally { error.mockRestore(); }
	});

	it('returns the socket from cork and reports a bare end as code 0', async () => {
		const observer = await connect(), ended = await connect();
		expect(await ended.ask('cork')).toBe(true);
		ended.client.send({ cmd: 'end' });
		await closedAs(observer, ended.name).toMatchObject({ code: 0 });
		observer.client.ws.close();
	});

	it('throws from the methods of a closed socket, and answers false from platform.unsubscribe', async () => {
		const observer = await connect(), gone = await connect('room');
		gone.client.ws.close();
		await closedAs(observer, gone.name).toMatchObject({ topics: ['room'] });
		expect(await observer.ask('raw', { name: gone.name })).toEqual({
			unsubscribe: 'throws', isSubscribed: 'throws', getTopics: 'throws', cork: 'throws', publish: 'throws',
			getRemoteAddress: 'throws', getRemoteAddressAsText: 'throws', getUserData: null
		});
		expect(await observer.ask('revoke', { name: gone.name })).toBe(false);
		observer.client.ws.close();
	});
});
