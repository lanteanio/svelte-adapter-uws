// One member whose selected data has no JSON form, over real sockets: only that
// member is refused, and the rest of the room keeps working.

import { expect, it, onTestFinished, vi } from 'vitest';
import { createPresence } from '../src/plugins/presence/server.js';
import { connectRealClient, hasUWS } from './helpers/real-runtime.js';

it.skipIf(!hasUWS)('refuses the member without a JSON form alone', async () => {
	const { createTestServer } = await import('../src/testing.js');
	const tracker = createPresence({ heartbeat: 60, select: ({ id }) => ({ id, dbId: id === 'eve' ? 77n : 1 }) });
	const server = await createTestServer({
		authorizeWireSubscribe: false,
		handler: { upgrade: ({ url }) => ({ id: new URL(url, 'http://x').searchParams.get('id') }), ...tracker.hooks }
	});
	onTestFinished(async () => { tracker.clear(); await server.close(); });
	const join = async (id) => {
		const peer = await connectRealClient(server.wsUrl + '?id=' + id);
		onTestFinished(() => peer.close());
		peer.send({ type: 'subscribe', topic: 'room', ref: 1 });
		peer.answer = (await peer.waitFor((m) => m?.type === 'subscribed' || m?.type === 'subscribe-denied', 3000))?.parsed;
		return peer;
	};
	const rosters = (peer, event) => peer.frames.map((raw) => JSON.parse(raw)).filter((m) => m.event === event).map((m) => Object.keys(m.data).sort());

	const bob = await join('bob');
	expect((await join('eve')).answer).toMatchObject({ type: 'subscribe-denied', reason: 'INTERNAL_ERROR' });
	const dan = await join('dan');
	expect(dan.answer.type).toBe('subscribed');
	await vi.waitFor(() => expect(rosters(dan, 'state')).toEqual([['bob', 'dan']]), 3000);
	expect(await bob.waitFor((m) => m?.event === 'diff' && 'dan' in m.data.joins, 3000)).not.toBeNull();
	const seen = rosters(bob, 'heartbeat').length;
	await vi.waitFor(() => expect(rosters(bob, 'heartbeat').length).toBeGreaterThan(seen + 2), 3000);
	expect(rosters(bob, 'heartbeat').at(-1)).toEqual(['bob', 'dan']);
});
