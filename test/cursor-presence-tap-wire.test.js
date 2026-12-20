// Real-wire integration tests for the cursor + presence tap channels.
//
// Unlike the mock-ws unit suites, these run a REAL uWebSockets.js server
// (createTestServer) with REAL `ws` clients, so they exercise the actual
// ws.subscribe / platform.publish delivery path - the thing a mock cannot
// model and the reason the cursor "silent no-op" and presence "dual-role
// roster freeze" bugs were invisible to the unit tests. They also verify the
// snapshot-handshake authorization end to end: a client cannot receive a tap
// channel for a topic it is not allowed to subscribe to.
//
// Wiring mirrors a zero-config app: handler.subscribe is the authorization
// gate (so platform.checkSubscribe runs it), and handler.message routes the
// snapshot / join / leave / move frames to the plugins.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createPresence } from '../src/plugins/presence/server.js';

let uWS;
try {
	uWS = (await import('uWebSockets.js')).default;
} catch {
	uWS = null;
}
const describeUWS = uWS ? describe : describe.skip;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(url) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const frames = []; // raw frame text
	ws.on('message', (data) => { frames.push(data.toString()); });
	await new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	return {
		ws,
		frames,
		send: (obj) => ws.send(JSON.stringify(obj)),
		clear: () => { frames.length = 0; },
		has: (substr) => frames.some((f) => f.includes(substr))
	};
}

describeUWS('cursor + presence tap channels over a real uWS server', () => {
	let server;
	let clients;

	afterEach(async () => {
		for (const c of clients || []) { try { c.ws.close(); } catch { /* ignore */ } }
		clients = [];
		await server?.close();
		server = null;
	});

	async function startServer(snapshotRateLimit, { allowNonAsciiTopics = false } = {}) {
		const { createTestServer } = await import('../src/testing.js');
		const options = { snapshotRateLimit, select: (ud) => ({ id: ud.id, name: ud.name }) };
		const presence = createPresence(options);
		const cursor = createCursor({ ...options, throttle: 0, topicThrottle: 0 });
		const sockets = [];
		clients = [];

		server = await createTestServer({
			allowNonAsciiTopics,
			handler: {
				// Identity per connection from the ?id= query.
				upgrade({ url }) {
					const id = new URL('http://x' + url).searchParams.get('id') || 'anon';
					return { id, name: id };
				},
				open(ws) { sockets.push(ws); },
				// Authorization gate. Used by wire-subscribes AND by
				// platform.checkSubscribe (which the snapshot handshakes call), so
				// the topic 'private' is unreachable via either path.
				subscribe(_ws, topic) {
					return topic === 'private' ? 'FORBIDDEN' : null;
				},
				message(ws, { data, platform }) {
					let m;
					try { m = JSON.parse(Buffer.from(data).toString('utf8')); } catch { return; }
					if (m.type === 'presence-join') { presence.join(ws, m.topic, platform); return; }
					if (m.type === 'presence-leave') { presence.hooks.unsubscribe(ws, m.topic, { platform }); return; }
					if (m.type === 'presence-snapshot') { presence.hooks.message(ws, { data, msg: m, platform }); return; }
					if (m.type === 'cursor' || m.type === 'cursor-snapshot' || m.type === 'cursor-viewport') {
						cursor.hooks.message(ws, { data, platform });
						return;
					}
				},
				close(ws, { platform }) {
					presence.leave(ws, platform);
					cursor.hooks.close(ws, { platform });
				}
			}
		});
		return { presence, cursor, sockets };
	}

	async function client(id) {
		const c = await connect(server.wsUrl + '?id=' + id);
		clients.push(c);
		return c;
	}

	async function subscribeBase(c, topic) {
		c.send({ type: 'subscribe', topic, ref: 1 });
		await vi.waitFor(() => expect(c.frames.some(raw => {
			const frame = JSON.parse(raw);
			return frame.type === 'subscribed' && frame.topic === topic && frame.ref === 1;
		})).toBe(true));
		c.clear();
	}

	function snapshots(c, event) {
		return c.frames.map(raw => JSON.parse(raw)).filter(frame => frame.event === event);
	}

	function requestBoth(c, topic) {
		c.send({ type: 'presence-snapshot', topic });
		c.send({ type: 'cursor-snapshot', topic });
	}

	it('serves every room on both sockets when a 100-room gallery reconnects', async () => {
		await startServer();
		const rooms = Array.from({ length: 100 }, (_, i) => 'room-' + i);
		for (let attempt = 0; attempt < 2; attempt++) {
			const c = await client('viewer');
			for (const [ref, topic] of rooms.entries()) c.send({ type: 'subscribe', topic, ref: ref + 1 });
			await vi.waitFor(() => expect(c.frames.filter(raw => JSON.parse(raw).type === 'subscribed')).toHaveLength(100));
			for (const topic of rooms) requestBoth(c, topic);
			await vi.waitFor(() => {
				for (const [event, prefix] of [['state', '__presence:'], ['bulk', '__cursor:']]) {
					expect(snapshots(c, event).map(row => row.topic).sort()).toEqual(rooms.map(topic => prefix + topic).sort());
				}
			});
			c.ws.close();
		}
	});

	it('combines quick remounts into a fresh snapshot of each tap', async () => {
		await startServer({ cooldownMs: 300 });
		const c = await client('viewer');
		await subscribeBase(c, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => expect(snapshots(c, 'bulk')).toHaveLength(1));
		expect(snapshots(c, 'state')).toHaveLength(1);
		for (let i = 0; i < 4; i++) requestBoth(c, 'room');
		c.send({ type: 'presence-join', topic: 'room' });
		c.send({ type: 'cursor', topic: 'room', data: { x: 7, y: 3 } });
		await vi.waitFor(() => {
			expect(snapshots(c, 'state').at(1)?.data).toHaveProperty('viewer');
			expect(snapshots(c, 'bulk').at(1)?.data).toMatchObject([{ data: { x: 7, y: 3 } }]);
		});
	});

	it('serves a new subscription after cancelling a queued refresh for the old one', async () => {
		await startServer({ cooldownMs: 400 });
		const c = await client('viewer');
		await subscribeBase(c, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => expect(snapshots(c, 'bulk')).toHaveLength(1));
		requestBoth(c, 'room');
		c.send({ type: 'unsubscribe', topic: 'room' });
		await subscribeBase(c, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(1);
			expect(snapshots(c, 'bulk')).toHaveLength(1);
		});
	});

	it('shares the burst across topics but leaves another socket and server calls independent', async () => {
		const { presence, cursor, sockets } = await startServer({ cooldownMs: 0, burst: 1, refillPerSec: 0.01 });
		const a = await client('a');
		const b = await client('b');
		await subscribeBase(a, 'first');
		await subscribeBase(a, 'next');
		await subscribeBase(b, 'next');
		requestBoth(a, 'first');
		requestBoth(a, 'next');
		requestBoth(b, 'next');
		await vi.waitFor(() => {
			expect(snapshots(a, 'bulk')).toHaveLength(1);
			expect(snapshots(b, 'bulk')).toHaveLength(1);
		});
		await presence.sync(sockets[0], 'next', server.platform);
		await cursor.snapshot(sockets[0], 'next', server.platform);
		await vi.waitFor(() => {
			for (const [event, prefix] of [['state', '__presence:'], ['bulk', '__cursor:']]) {
				expect(snapshots(a, event).map(row => row.topic)).toEqual([prefix + 'first', prefix + 'next']);
				expect(snapshots(b, event).map(row => row.topic)).toEqual([prefix + 'next']);
			}
		});
	});

	it('allows immediate repeat requests when the snapshot limit is disabled', async () => {
		await startServer(false);
		const c = await client('viewer');
		await subscribeBase(c, 'room');
		for (let i = 0; i < 3; i++) requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(3);
			expect(snapshots(c, 'bulk')).toHaveLength(3);
		});
	});

	describe('presence', () => {
		it.each([
			['ASCII', 'a'.repeat(256), false],
			['Unicode', '\u{1f30e}'.repeat(128), true]
		])('keeps the snapshot burst for a valid 256-unit %s topic', async (_, topic, allowNonAsciiTopics) => {
			// One token, with the next refill well outside the test window.
			const { presence, sockets } = await startServer({ burst: 1, refillPerSec: 0.01 }, { allowNonAsciiTopics });
			const c = await client('viewer');
			await subscribeBase(c, topic);
			// Cover lengths 257 through 512 on the same socket, independently
			// of the server's separate limit on incoming message frequency.
			for (let length = 257; length <= 512; length++) {
				const msg = { type: 'presence-snapshot', topic: topic.padEnd(length, 'x') };
				presence.hooks.message(sockets[0], { msg, platform: server.platform });
			}
			for (const invalid of [null, '', '__presence:room', 'a"b', 'a\\b', 'a\nb', '\ud800', topic + 'x']) {
				c.send({ type: 'presence-snapshot', topic: invalid });
			}
			c.send({ type: 'presence-snapshot', topic });
			await vi.waitFor(() => {
				expect(snapshots(c, 'state').map(row => row.topic)).toEqual(['__presence:' + topic]);
			});
			expect(sockets[0].isSubscribed('__presence:' + topic)).toBe(true);
		});

		it('a co-resident sync-observer keeps receiving roster diffs after the participant role leaves', async () => {
			await startServer();
			const alice = await client('alice'); // dual-role: participant + observer of 'board'
			const bob = await client('bob');     // participant of 'board'

			await subscribeBase(alice, 'board');
			alice.send({ type: 'presence-join', topic: 'board' });     // participant
			alice.send({ type: 'presence-snapshot', topic: 'board' }); // observer
			await wait(60);

			bob.send({ type: 'presence-join', topic: 'board' });
			await wait(60);
			expect(alice.has('bob')).toBe(true); // observer saw bob join

			// Alice drops her PARTICIPANT role but stays an observer.
			alice.clear();
			alice.send({ type: 'presence-leave', topic: 'board' });
			await wait(60);

			// Bob leaves -> the leave diff must still reach alice (the observer).
			// Pre-fix, alice's participant leave evicted her from __presence:board,
			// so she never saw bob's leave and her roster froze.
			bob.send({ type: 'presence-leave', topic: 'board' });
			await wait(80);
			expect(alice.has('bob')).toBe(true); // bob's leave reached the observer
		});

		it('a presence-snapshot for a topic the client cannot subscribe to delivers nothing', async () => {
			await startServer();
			const attacker = await client('attacker');
			const member = await client('member');

			// Denied: 'private' fails the authorization gate.
			attacker.clear();
			attacker.send({ type: 'presence-snapshot', topic: 'private' });
			await wait(60);
			expect(attacker.frames).toHaveLength(0); // no roster state

			// And a real participant on 'private' does not reach the attacker.
			member.send({ type: 'presence-join', topic: 'private' });
			await wait(60);
			expect(attacker.frames).toHaveLength(0);

			// A confirmed member of the allowed topic receives its snapshot.
			await subscribeBase(attacker, 'public');
			attacker.send({ type: 'presence-snapshot', topic: 'public' });
			await wait(60);
			expect(attacker.frames.length).toBeGreaterThan(0);
		});
	});

	describe('cursor', () => {
		it('a base member can attach the cursor tap and receive another client cursor', async () => {
			await startServer();
			const a = await client('a');
			const b = await client('b');

			// Both establish cursor membership via the snapshot handshake (the fix:
			// the plugin owns the subscription; the client never wire-subscribes a
			// __ topic). Pre-fix, neither was ever subscribed and cursor sync was a
			// silent no-op. A move requires a prior authorized snapshot (the move
			// path keeps its isSubscribed gate), so b snapshots before it moves.
			await Promise.all([subscribeBase(a, 'room'), subscribeBase(b, 'room')]);
			a.send({ type: 'cursor-snapshot', topic: 'room' });
			b.send({ type: 'cursor-snapshot', topic: 'room' });
			await wait(60);

			a.clear();
			b.send({ type: 'cursor', topic: 'room', data: { x: 7, y: 9 } });
			await wait(80);
			expect(a.frames.length).toBeGreaterThan(0); // a received b's cursor over the wire
		});

		it('a cursor-snapshot for a topic the client cannot subscribe to delivers nothing', async () => {
			await startServer();
			const attacker = await client('attacker');
			const mover = await client('mover');

			attacker.clear();
			attacker.send({ type: 'cursor-snapshot', topic: 'private' });
			await wait(60);
			expect(attacker.frames).toHaveLength(0); // no catalog / positions

			// A real mover on 'private' does not reach the attacker either.
			mover.send({ type: 'cursor', topic: 'private', data: { x: 1, y: 1 } });
			await wait(60);
			expect(attacker.frames).toHaveLength(0);

			// A confirmed member of the allowed topic receives its snapshot.
			await subscribeBase(attacker, 'public');
			attacker.send({ type: 'cursor-snapshot', topic: 'public' });
			await wait(60);
			expect(attacker.frames.length).toBeGreaterThan(0);
		});
	});
});
