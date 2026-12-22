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

import { describe, it, expect, afterEach, onTestFinished, vi } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { WS_PENDING_SUBSCRIBES_TOTAL } from '../src/runtime/utils.js';

let uWS;
try {
	uWS = (await import('uWebSockets.js')).default;
} catch {
	uWS = null;
}
const describeUWS = uWS ? describe : describe.skip;

const WAIT_OPTS = { timeout: 3500, interval: 10 };

async function connect(url) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const frames = []; // raw frame text
	let welcomed = false;
	let synced = 0;
	ws.on('message', (data) => {
		const raw = data.toString();
		const frame = JSON.parse(raw);
		if (frame.type === 'welcome') welcomed = true;
		else if (frame.topic === '__sync') synced = frame.data;
		else frames.push(raw);
	});
	ws.on('error', () => {});
	await vi.waitFor(() => expect(welcomed).toBe(true), WAIT_OPTS);
	return {
		ws,
		frames,
		send: (obj) => ws.send(JSON.stringify(obj)),
		clear: () => { frames.length = 0; },
		// Everything the server sent before this returns has arrived.
		sync: async () => {
			const id = synced + 1;
			ws.send(JSON.stringify({ type: 'sync', id }));
			await vi.waitFor(() => expect(synced).toBe(id), WAIT_OPTS);
		},
		waitForFrame: (topic, event, matches = () => true) => vi.waitFor(() => {
			expect(frames.some((raw) => {
				const frame = JSON.parse(raw);
				return frame.topic === topic && frame.event === event && matches(frame.data);
			})).toBe(true);
		}, WAIT_OPTS)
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

	async function startServer(snapshotRateLimit, { allowNonAsciiTopics = false, wireTaps = false, authorize } = {}) {
		const { createTestServer } = await import('../src/testing.js');
		const options = { snapshotRateLimit, select: (ud) => ({ id: ud.id, name: ud.name }) };
		const presence = createPresence(options);
		const cursor = createCursor({ ...options, throttle: 0, topicThrottle: 0 });
		onTestFinished(() => { presence.clear(); cursor.clear(); });
		const sockets = [];
		clients = [];

		server = await createTestServer({
			allowNonAsciiTopics,
			allowSystemTopicSubscribe: wireTaps,
			handler: {
				// Identity per connection from the ?id= query.
				upgrade({ url }) {
					const id = new URL('http://x' + url).searchParams.get('id') || 'anon';
					return { id, name: id };
				},
				open(ws) { sockets.push(ws); },
				// Authorization gate. Used by wire-subscribes AND by
				// platform.checkSubscribe (which the snapshot handshakes call), so
				// only the two publishers can subscribe to 'private'.
				subscribe(ws, topic, ctx) {
					if (wireTaps && topic.startsWith('__')) {
						return (topic.startsWith('__cursor:') ? cursor : presence).hooks.subscribe(ws, topic, ctx);
					}
					if (authorize) return authorize(topic);
					const { id } = ws.getUserData();
					return topic === 'private' && id !== 'member' && id !== 'mover' ? 'FORBIDDEN' : null;
				},
				message(ws, { data, platform }) {
					let m;
					try { m = JSON.parse(Buffer.from(data).toString('utf8')); } catch { return; }
					if (m.type === 'sync') {
						setImmediate(() => platform.send(ws, '__sync', 'ack', m.id));
						return;
					}
					if (m.type === 'presence-join') { presence.join(ws, m.topic, platform); return; }
					if (m.type === 'presence-leave') { presence.hooks.unsubscribe(ws, m.topic, { platform }); return; }
					if (m.type === 'presence-snapshot') { presence.hooks.message(ws, { data, msg: m, platform }); return; }
					if (m.type === 'cursor' || m.type === 'cursor-snapshot' || m.type === 'cursor-viewport') {
						cursor.hooks.message(ws, { data, platform });
						return;
					}
				},
				unsubscribe(ws, topic, ctx) { presence.hooks.unsubscribe(ws, topic, ctx); },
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
		})).toBe(true), WAIT_OPTS);
		// A delayed tap frame cannot disappear with the subscription reply.
		expect(c.frames.map(raw => JSON.parse(raw)))
			.toMatchObject([{ type: 'subscribed', topic, ref: 1 }]);
		c.clear();
	}

	async function cursorSnapshot(c, topic) {
		c.send({ type: 'cursor-snapshot', topic });
		await vi.waitFor(() => expect(c.frames.map(raw => JSON.parse(raw))).toMatchObject(
			['time', 'you', 'catalog', 'bulk'].map(event => ({ topic: '__cursor:' + topic, event }))
		), WAIT_OPTS);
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
			await vi.waitFor(() => expect(c.frames.filter(raw => JSON.parse(raw).type === 'subscribed')).toHaveLength(100), WAIT_OPTS);
			for (const topic of rooms) requestBoth(c, topic);
			await vi.waitFor(() => {
				for (const [event, prefix] of [['state', '__presence:'], ['bulk', '__cursor:']]) {
					expect(snapshots(c, event).map(row => row.topic).sort()).toEqual(rooms.map(topic => prefix + topic).sort());
				}
			}, WAIT_OPTS);
			c.ws.close();
		}
	});

	it('combines quick remounts into a fresh snapshot of each tap', async () => {
		await startServer({ cooldownMs: 500 });
		const c = await client('viewer');
		const member = await client('member');
		await subscribeBase(c, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(1);
			expect(snapshots(c, 'bulk')).toHaveLength(1);
		}, WAIT_OPTS);
		for (let i = 0; i < 4; i++) requestBoth(c, 'room');
		// Use a second client to mutate presence so c receives only a diff (not an
		// immediate join state), ensuring snapshots(c, 'state')[1] is the coalesced refresh.
		member.send({ type: 'presence-join', topic: 'room' });
		c.send({ type: 'cursor', topic: 'room', data: { x: 7, y: 3 } });
		await vi.waitFor(() => {
			expect(snapshots(c, 'state').at(1)?.data).toHaveProperty('member');
			expect(snapshots(c, 'bulk').at(1)?.data).toMatchObject([{ data: { x: 7, y: 3 } }]);
		}, WAIT_OPTS);
		await c.sync();
		expect(snapshots(c, 'state')).toHaveLength(2);
		expect(snapshots(c, 'bulk')).toHaveLength(2);
	});

	it('serves a new subscription after cancelling a queued refresh for the old one', async () => {
		await startServer({ cooldownMs: 800 });
		const c = await client('viewer');
		const member = await client('member');
		await subscribeBase(member, 'room');
		await cursorSnapshot(member, 'room');
		await subscribeBase(c, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(1);
			expect(snapshots(c, 'bulk')).toHaveLength(1);
		}, WAIT_OPTS);
		c.clear();
		requestBoth(c, 'room');
		c.send({ type: 'unsubscribe', topic: 'room' });
		await c.sync();
		c.clear();
		member.send({ type: 'presence-join', topic: 'room' });
		member.send({ type: 'cursor', topic: 'room', data: { x: 12, y: 8 } });
		await member.sync();
		await subscribeBase(c, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(1);
			expect(snapshots(c, 'bulk')).toHaveLength(1);
		}, WAIT_OPTS);
		expect(snapshots(c, 'state')[0].data).toHaveProperty('member');
		expect(snapshots(c, 'bulk')[0].data).toMatchObject([{ data: { x: 12, y: 8 } }]);
	});

	const taps = [['__presence:', 'state'], ['__cursor:', 'bulk']];
	const answer = (c, ref) => vi.waitFor(() => {
		const frame = c.frames.map(raw => JSON.parse(raw)).find(row => row.ref === ref);
		expect(frame).toBeDefined();
		return frame.reason ?? frame.type;
	}, WAIT_OPTS);

	it('answers a repeated wire subscribe to a tap once its cooldown is over', async () => {
		await startServer({ cooldownMs: 300 }, { wireTaps: true });
		const c = await client('viewer');
		await subscribeBase(c, 'room');
		for (const [prefix, event] of taps) {
			const topic = prefix + 'room';
			for (const ref of [1, 2, 3]) c.send({ type: 'subscribe', topic, ref: prefix + ref });
			expect(await answer(c, prefix + 1)).toBe('subscribed');
			// The newer request took the place of the one that was waiting.
			expect(await answer(c, prefix + 2)).toBe('RATE_LIMITED');
			expect(snapshots(c, event)).toHaveLength(1);
			expect(await answer(c, prefix + 3)).toBe('subscribed');
			expect(snapshots(c, event)).toHaveLength(2);
			c.send({ type: 'subscribe', topic: prefix + 'private', ref: prefix + 4 });
			expect(await answer(c, prefix + 4)).toBe('FORBIDDEN');
		}
	});

	it('drops a waiting snapshot when its room or its tap is unsubscribed', async () => {
		// One token and no second one within the test: a request for `room` waits
		// until something cancels it.
		const { cursor, presence, sockets } = await startServer({ cooldownMs: 0, burst: 1, refillPerSec: 0.001 }, { wireTaps: true });
		const c = await client('viewer');
		const hold = topic => server.platform.subscribe(sockets[0], topic);
		await hold('other');
		requestBoth(c, 'other');
		await vi.waitFor(() => {
			for (const [, event] of taps) expect(snapshots(c, event)).toHaveLength(1);
		}, WAIT_OPTS);
		const waiting = () => sockets[0].getUserData()[WS_PENDING_SUBSCRIBES_TOTAL];
		// A waiting cursor request holds the room and the tap, presence the room.
		const cancels = [
			['cursor-snapshot', 2, () => c.send({ type: 'unsubscribe', topic: 'room' })],
			['presence-snapshot', 1, () => c.send({ type: 'unsubscribe', topic: 'room' })],
			['cursor-snapshot', 2, () => server.platform.unsubscribe(sockets[0], 'room')],
			['presence-snapshot', 1, () => server.platform.unsubscribe(sockets[0], 'room')],
			['cursor-snapshot', 2, () => cursor.detach(sockets[0], 'room')],
			['cursor-snapshot', 2, () => c.send({ type: 'unsubscribe', topic: '__cursor:room' })],
			['presence-snapshot', 1, () => c.send({ type: 'unsubscribe', topic: '__presence:room' })]
		];
		for (const [type, enrolled, cancel] of cancels) {
			await hold('kept');
			await hold('room');
			c.send({ type, topic: 'kept' });
			c.send({ type, topic: 'room' });
			await vi.waitFor(() => expect(waiting()).toBe(2 * enrolled), WAIT_OPTS);
			cancel();
			await vi.waitFor(() => expect(waiting()).toBe(enrolled), WAIT_OPTS);
			// The other room is still waiting; end it for the next round.
			server.platform.unsubscribe(sockets[0], 'kept');
			await vi.waitFor(() => expect(waiting()).toBe(0), WAIT_OPTS);
		}
		for (const [prefix] of taps) {
			await hold('room');
			c.send({ type: 'subscribe', topic: prefix + 'room', ref: prefix });
			await vi.waitFor(() => expect(waiting()).toBeGreaterThan(0), WAIT_OPTS);
			c.send({ type: 'unsubscribe', topic: 'room' });
			expect(await answer(c, prefix)).toBe('FORBIDDEN');
			expect(sockets[0].isSubscribed(prefix + 'room')).toBe(false);
		}
		// Calls from the server do not wait.
		await hold('room');
		await presence.sync(sockets[0], 'room', server.platform);
		await cursor.snapshot(sockets[0], 'room', server.platform);
		await c.sync();
		for (const [, event] of taps) expect(snapshots(c, event)).toHaveLength(2);
	});

	it('keeps a joined socket on the roster tap while its own snapshot is decided', async () => {
		const gates = [];
		let decide = () => null;
		const { presence, sockets } = await startServer({ cooldownMs: 0 }, { authorize: () => decide() });
		const c = await client('viewer');
		await subscribeBase(c, 'room');
		decide = () => new Promise(resolve => gates.push(resolve));
		const ask = async () => {
			c.send({ type: 'presence-snapshot', topic: 'room' });
			await vi.waitFor(() => expect(gates).toHaveLength(1), WAIT_OPTS);
			return gates.pop();
		};
		const refuse = await ask();
		presence.join(sockets[0], 'room', server.platform);
		refuse('FORBIDDEN');
		await c.sync();
		expect(sockets[0].isSubscribed('__presence:room'), 'refused after the join').toBe(true);
		const allow = await ask();
		presence.hooks.unsubscribe(sockets[0], 'room', { platform: server.platform });
		c.clear();
		allow(null);
		await vi.waitFor(() => expect(snapshots(c, 'state')).toHaveLength(1), WAIT_OPTS);
		expect(sockets[0].isSubscribed('__presence:room'), 'allowed after the leave').toBe(true);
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
		}, WAIT_OPTS);
		await presence.sync(sockets[0], 'next', server.platform);
		await cursor.snapshot(sockets[0], 'next', server.platform);
		await vi.waitFor(() => {
			for (const [event, prefix] of [['state', '__presence:'], ['bulk', '__cursor:']]) {
				expect(snapshots(a, event).map(row => row.topic)).toEqual([prefix + 'first', prefix + 'next']);
				expect(snapshots(b, event).map(row => row.topic)).toEqual([prefix + 'next']);
			}
		}, WAIT_OPTS);
	});

	it('allows immediate repeat requests when the snapshot limit is disabled', async () => {
		await startServer(false);
		const c = await client('viewer');
		await subscribeBase(c, 'room');
		for (let i = 0; i < 3; i++) requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(3);
			expect(snapshots(c, 'bulk')).toHaveLength(3);
		}, WAIT_OPTS);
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
			}, WAIT_OPTS);
			expect(sockets[0].isSubscribed('__presence:' + topic)).toBe(true);
		});

		it('a co-resident sync-observer keeps receiving roster diffs after the participant role leaves', async () => {
			await startServer();
			const alice = await client('alice'); // dual-role: participant + observer of 'board'
			const bob = await client('bob');     // participant of 'board'

			await subscribeBase(alice, 'board');
			for (const type of ['presence-join', 'presence-snapshot']) {
				alice.clear();
				alice.send({ type, topic: 'board' });
				await alice.waitForFrame('__presence:board', 'state', data => data.alice?.id === 'alice');
			}

			bob.send({ type: 'presence-join', topic: 'board' });
			await alice.waitForFrame('__presence:board', 'diff', data => data.joins.bob?.id === 'bob');

			// Alice drops her PARTICIPANT role but stays an observer.
			alice.clear();
			alice.send({ type: 'presence-leave', topic: 'board' });
			await alice.waitForFrame('__presence:board', 'diff', data => data.leaves.alice?.id === 'alice');

			// Bob leaves -> the leave diff must still reach alice (the observer).
			// Pre-fix, alice's participant leave evicted her from __presence:board,
			// so she never saw bob's leave and her roster froze.
			bob.send({ type: 'presence-leave', topic: 'board' });
			await alice.waitForFrame('__presence:board', 'diff', data => data.leaves.bob?.id === 'bob');
		});

		it('a presence-snapshot for a topic the client cannot subscribe to delivers nothing', async () => {
			await startServer();
			const attacker = await client('attacker');
			const member = await client('member');

			// Denied: 'private' fails the authorization gate.
			attacker.clear();
			attacker.send({ type: 'presence-snapshot', topic: 'private' });
			await attacker.sync();
			expect(attacker.frames).toHaveLength(0); // no roster state

			// And a real participant on 'private' does not reach the attacker.
			await subscribeBase(member, 'private');
			member.send({ type: 'presence-join', topic: 'private' });
			await member.waitForFrame('__presence:private', 'diff', data => data.joins.member?.id === 'member');
			await attacker.sync();
			expect(attacker.frames).toHaveLength(0);

			// A confirmed member of the allowed topic receives its snapshot.
			await subscribeBase(attacker, 'public');
			attacker.send({ type: 'presence-snapshot', topic: 'public' });
			await attacker.waitForFrame('__presence:public', 'state');
			expect(attacker.frames).toHaveLength(1);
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
			await Promise.all([cursorSnapshot(a, 'room'), cursorSnapshot(b, 'room')]);

			a.clear();
			b.send({ type: 'cursor', topic: 'room', data: { x: 7, y: 9 } });
			await a.waitForFrame('__cursor:room', 'update', ({ data }) => data.x === 7 && data.y === 9);
		});

		it('a cursor-snapshot for a topic the client cannot subscribe to delivers nothing', async () => {
			await startServer();
			const attacker = await client('attacker');
			const mover = await client('mover');

			attacker.clear();
			attacker.send({ type: 'cursor-snapshot', topic: 'private' });
			await attacker.sync();
			expect(attacker.frames).toHaveLength(0); // no catalog / positions

			// A real mover on 'private' does not reach the attacker either.
			await subscribeBase(mover, 'private');
			await cursorSnapshot(mover, 'private');
			mover.send({ type: 'cursor', topic: 'private', data: { x: 1, y: 1 } });
			await mover.waitForFrame('__cursor:private', 'update', ({ data }) => data.x === 1 && data.y === 1);
			await attacker.sync();
			expect(attacker.frames).toHaveLength(0);

			// A confirmed member of the allowed topic receives its snapshot.
			await subscribeBase(attacker, 'public');
			await cursorSnapshot(attacker, 'public');
		});
	});
});
