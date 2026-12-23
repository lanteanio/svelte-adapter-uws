// The adapter keeps its records of a connection on the user data. A hook that
// freezes it is told so and loses that connection. The others are not affected,
// and nothing the connection held stays behind, whenever the lock came.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import * as handler from './fixture/src/hooks.ws.locked-user-data.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const shared = { capability: 'locked.shared:1', schemaVersion: 1, shared: true, encode: () => Uint8Array.of(1) };
const stateful = { capability: 'locked.state:1', schemaVersion: 1, encode: () => Uint8Array.of(2), state: { onAttach: () => ({}) } };

describe.each(serverSurfaces)('locked user data on %s', (surface, boot) => {
	let server, held, reader, count = 0;
	beforeAll(async () => {
		server = await boot(handler, 'lockeduserdata');
		if (surface === 'built production') {
			const built = (file) => import(new URL('./fixture/' + variantOut('lockeduserdata') + '/handler/' + file, import.meta.url).href);
			const [{ capCounts, counters }, { sharedCohortRefs }] = [await built('state.js'), await built('shared-wire-id.js')];
			held = () => [capCounts.count(shared.capability), counters.totalSubscriptions, sharedCohortRefs('room')];
		}
		reader = await join('', []);
		// The first reader of the codec turns the room into a shared one.
		const first = await join('');
		await publishes();
		first.close();
		await vi.waitUntil(() => server.platform.connections === 1);
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { reader?.close(); await server?.stop(); });

	async function join(query, caps = [shared.capability, stateful.capability]) {
		const client = await connectRealClient(server.wsUrl + '?' + encodeURIComponent(query));
		client.closed = new Promise((resolve) => client.ws.once('close', (code, reason) => resolve([code, String(reason)])));
		if (query.startsWith('open')) return client;
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, ...caps] });
		client.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed', 3000)).not.toBeNull();
		return client;
	}

	/** The connection that never locked anything still gets every kind of publish. */
	async function publishes() {
		const data = ++count;
		server.platform.publishWire('room', 'state', data, stateful);
		server.platform.publishWire('room', 'shared', data, shared);
		server.platform.publish('room', 'plain', data);
		for (const event of ['state', 'shared', 'plain']) {
			expect(await reader.waitFor((frame) => frame?.event === event && frame.data === data, 3000), event).not.toBeNull();
		}
	}

	const cases = ['freeze', 'seal', 'preventExtensions'].flatMap((how) => ['open', 'message', 'later', 'close'].map((when) => [when, how]));
	it.each(cases)('in %s with Object.%s', async (when, how) => {
		const before = held?.();
		const client = await join(when + ' ' + how);
		await publishes();
		if (when !== 'open') {
			// Still waiting for its hook when the lock comes.
			client.send({ type: 'subscribe', topic: 'slow', ref: 2 });
			client.ws.send('lock');
		}
		if (when === 'open' || when === 'message') {
			expect(await client.closed).toEqual([1011, when === 'open' ? 'Open handler error' : 'Message handler error']);
		} else {
			if (when === 'later') expect(await client.waitFor((_frame, raw) => raw === 'locked' || String(raw).includes('locked'), 3000)).not.toBeNull();
			await publishes();
			client.close();
			await client.closed;
		}
		await expect.poll(() => server.platform.connections).toBe(1);
		await publishes();
		// Starts after the waiting one, so that has come back by then as well.
		reader.send({ type: 'subscribe', topic: 'slow ' + how + when, ref: 3 });
		expect(await reader.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === 'slow ' + how + when, 3000)).not.toBeNull();
		reader.send({ type: 'unsubscribe', topic: 'slow ' + how + when });
		await expect.poll(() => server.platform.subscribers('slow ' + how + when)).toBe(0);
		if (held) expect(held()).toEqual(before);
	});
});
