// A transient presence field over real sockets: the heartbeat repeats it, and it
// ends with the connection that set it.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect } from '../src/client.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { presence } from '../src/plugins/presence/client.js';
import { decodePresence, PRESENCE_CAPABILITY } from '../src/plugins/presence/codec.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { connectRealClient, hasUWS } from './helpers/real-runtime.js';

const HEARTBEAT = 60;
const GRACE = 400;

(hasUWS ? describe : describe.skip).each([true, false])('transient presence fields (binary: %s)', (binary) => {
	const cleanups = [];
	afterEach(async () => { for (const end of cleanups.splice(0).reverse()) await end(); });

	async function room() {
		const { createTestServer } = await import('../src/testing.js');
		const tracker = createPresence({
			select: ({ id }) => ({ id }), transient: ['typing'], clientUpdateFields: ['typing'],
			heartbeat: HEARTBEAT, grace: GRACE, binary
		});
		const server = await createTestServer({
			authorizeWireSubscribe: false,
			handler: { upgrade: ({ url }) => ({ id: new URL(url, 'http://x').searchParams.get('id') }), ...tracker.hooks }
		});
		cleanups.push(async () => { tracker.clear(); await server.close(); });
		const open = async (id) => {
			const peer = await connectRealClient(server.wsUrl + '?id=' + id);
			cleanups.push(() => peer.close());
			peer.rosters = [];
			peer.ws.on('message', (bytes, isBinary) => {
				const frame = isBinary && parseBinaryFrame(new Uint8Array(bytes));
				const message = frame ? decodePresence(frame.payload, null, frame.schemaVersion) : isBinary ? null : JSON.parse(bytes);
				if (message?.event === 'heartbeat' || message?.event === 'state') peer.rosters.push({ event: message.event, binary: !!isBinary, bob: message.data.bob });
			});
			if (binary) peer.send({ type: 'hello', caps: [PRESENCE_CAPABILITY] });
			peer.send({ type: 'subscribe', topic: 'doc', ref: 1 });
			expect(await peer.waitFor((m) => m?.type === 'subscribed', 3000)).not.toBeNull();
			peer.type = (typing) => peer.send({ type: 'presence-update', topic: 'doc', fields: { typing } });
			return peer;
		};
		const connection = connect({ url: server.wsUrl + '?id=ann', maxReconnectAttempts: 0 });
		cleanups.push(() => connection.close());
		cleanups.push(connection.on('doc').subscribe(() => {}));
		const seen = [];
		cleanups.push(presence('doc').subscribe((users) => seen.push(users.find((u) => u.id === 'bob'))));
		const sees = (bob) => vi.waitFor(() => expect(seen.at(-1)).toEqual(bob), 3000);
		return { open, seen, sees, tracker };
	}
	const heartbeats = (peer, count) => {
		const from = peer.rosters.length;
		return vi.waitFor(() => {
			const beats = peer.rosters.slice(from).filter((r) => r.event === 'heartbeat');
			expect(beats.length).toBeGreaterThanOrEqual(count);
			return beats;
		}, 3000);
	};

	it('stay over heartbeats and end with the tab that set them last', async () => {
		const { open, seen, sees, tracker } = await room();
		const first = await open('bob');
		const second = await open('bob');
		await sees({ id: 'bob' });
		first.type(true);
		await sees({ id: 'bob', typing: true });
		const from = seen.length;
		for (const beat of await heartbeats(second, 4)) expect(beat).toEqual({ event: 'heartbeat', binary, bob: { id: 'bob', typing: true } });
		expect(seen.slice(from).every((bob) => bob.typing === true)).toBe(true);

		const late = await open('eve');
		await vi.waitFor(() => expect(late.rosters[0]).toMatchObject({ event: 'state', bob: { id: 'bob' } }));
		expect(late.rosters[0].bob).not.toHaveProperty('typing');
		expect(tracker.list('doc').find((u) => u.id === 'bob')).toEqual({ id: 'bob' });

		first.close();
		await vi.waitFor(() => expect(seen.at(-1).typing ?? null).toBeNull(), 3000);
		expect((await heartbeats(second, 2)).at(-1).bob).toEqual({ id: 'bob' });
	});

	it('stay with a held member and are gone when it returns', async () => {
		const { open, sees } = await room();
		const watcher = await open('eve');
		const bob = await open('bob');
		bob.type(true);
		await sees({ id: 'bob', typing: true });
		bob.close();
		expect((await heartbeats(watcher, 2)).at(-1).bob).toEqual({ id: 'bob', typing: true });
		await open('bob');
		expect((await heartbeats(watcher, 2)).at(-1).bob).toEqual({ id: 'bob' });
		await sees({ id: 'bob' });
	});
});
