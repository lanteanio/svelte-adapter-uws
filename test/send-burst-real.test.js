// Frames a plugin sends in a row go out under one cork, also when the send
// comes after an await, where uWebSockets.js no longer corks by itself.

import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { sendBurst } from '../src/runtime/utils/ws-symbols.js';

(hasUWS ? describe : describe.skip)('frames sent in a row', () => {
	let server, platform, sockets, authorization, client, ws;
	beforeAll(async () => {
		server = await startRealRuntime();
		const handler = (file) => import('./fixture/build/handler/' + file + '.js');
		({ platform } = await handler('platform'));
		({ wsConnections: sockets } = await handler('state'));
		({ deliveryAuthorization: authorization } = await handler('delivery-authorization'));
		client = await connectRealClient(server.wsUrl);
		await vi.waitFor(() => { [ws] = sockets; if (!ws) throw new Error('no socket yet'); });
	}, 400000);
	afterAll(async () => {
		client?.close();
		await server?.stop();
	});

	const topics = (topic) => client.frames.map((frame) => JSON.parse(frame)).filter((frame) => frame.topic === topic);
	/** Count the corks of `run`, which starts outside every socket callback. */
	async function corks(run) {
		await sleep(5);
		const cork = vi.spyOn(ws, 'cork');
		try {
			await run();
			return cork.mock.calls.length;
		} finally {
			cork.mockRestore();
		}
	}

	it('corks a replay with its end marker, in order', async () => {
		const replay = createReplay({ size: 100 });
		for (let i = 1; i <= 50; i++) replay.publish(platform, 'burst', 'said', i);
		expect(await corks(() => replay.replay(ws, 'burst', 0, platform))).toBe(1);
		await expect.poll(() => topics('__replay:burst').at(-1)?.event).toBe('end');
		expect(topics('__replay:burst').map(({ data }) => data?.data)).toEqual([...Array.from({ length: 50 }, (_, i) => i + 1), undefined]);
		expect(await corks(() => replay.replay(ws, 'burst', 50, platform)), 'a single frame needs none').toBe(0);
	});

	it('corks the cursor snapshot', async () => {
		const cursors = createCursor();
		expect(await corks(() => cursors.attach(ws, 'room', platform))).toBe(1);
		await expect.poll(() => topics('__cursor:room').map(({ event }) => event)).toEqual(['time', 'you', 'catalog', 'bulk']);
		cursors.clear();
	});

	it('corks the JSON frames of a wire batch the client cannot read as binary', async () => {
		const wire = { capability: 'none.v1', schemaVersion: 1, encode: () => null };
		const entries = [1, 2, 3].map((data) => ({ data }));
		expect(await corks(() => platform.sendWireBatch(ws, 'batch', 'n', entries, wire))).toBe(1);
		expect(await corks(() => platform.sendWireBatch(ws, 'batch', 'n', [{ data: 4 }], wire))).toBe(0);
		await expect.poll(() => topics('batch').map(({ data }) => data)).toEqual([1, 2, 3, 4]);
	});

	it('sends one by one while a delivery policy or a replaced send is in place', async () => {
		const burst = () => sendBurst(platform, ws, () => { for (const n of [1, 2, 3]) platform.send(ws, 'plain', 'n', n); });
		platform.authorizeDelivery(() => true);
		expect(await corks(burst)).toBe(0);
		authorization.reset();
		const send = ws.send;
		ws.send = (...args) => Reflect.apply(send, ws, args);
		expect(await corks(burst)).toBe(0);
		delete ws.send;
		await expect.poll(() => topics('plain').map(({ data }) => data)).toEqual([1, 2, 3, 1, 2, 3]);
	});

	it('passes on what the sender throws, and runs it once for a closed socket', async () => {
		const fail = vi.fn(() => { throw new Error('from the sender'); });
		expect(() => sendBurst(platform, ws, fail)).toThrow('from the sender');
		expect(fail).toHaveBeenCalledTimes(1);
		client.close();
		await expect.poll(() => sockets.size).toBe(0);
		const late = vi.fn(() => { platform.send(ws, 'plain', 'n', 4); });
		sendBurst(platform, ws, late);
		expect(late).toHaveBeenCalledTimes(1);
	});
});
