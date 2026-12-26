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
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { WS_PENDING_SUBSCRIBES_TOTAL } from '../src/runtime/utils.js';
import { trackedUnsubscribe } from '../src/subscriptions.js';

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

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc');

describeUWS('cursor + presence tap channels over a real uWS server', () => {
	let server;
	let clients;

	afterEach(async () => {
		for (const c of clients || []) { try { c.ws.close(); } catch { /* ignore */ } }
		clients = [];
		await server?.close();
		server = null;
	});

	async function startServer(snapshotRateLimit, { allowNonAsciiTopics = false, wireTaps = false, authorize, received, cursorContext = (_, data) => ({ data }) } = {}) {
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
					received?.(m);
					if (m.type === 'sync') {
						setImmediate(() => platform.send(ws, '__sync', 'ack', m.id));
						return;
					}
					if (m.type === 'presence-join') { presence.join(ws, m.topic, platform); return; }
					if (m.type === 'presence-leave') { presence.hooks.unsubscribe(ws, m.topic, { platform }); return; }
					if (m.type === 'presence-snapshot') { presence.hooks.message(ws, { data, msg: m, platform }); return; }
					if (m.type === 'cursor' || m.type === 'cursor-snapshot' || m.type === 'cursor-viewport') {
						cursor.hooks.message(ws, { ...cursorContext(m, data), platform });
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

	it.each([
		['the parsed msg', msg => ({ msg, data: undefined })],
		['a parsed object in data', msg => ({ data: msg })],
		['an ArrayBuffer', (_, data) => ({ data })],
		['a Uint8Array', (_, data) => ({ data: new Uint8Array(data) })]
	])('routes every cursor frame an app forwards as %s', async (_form, cursorContext) => {
		const { cursor, sockets } = await startServer(false, { cursorContext });
		const mover = await client('mover'), watcher = await client('member');
		mover.send({ type: 'cursor', topic: 'private', data: { x: 1, y: 1 } });
		await mover.sync();
		expect(cursor.list('private'), 'a move without the tap').toEqual([]);
		for (const c of [mover, watcher]) {
			await subscribeBase(c, 'private');
			await cursorSnapshot(c, 'private');
		}
		mover.send({ type: 'cursor', topic: 'private', data: { x: 7, y: 8 } });
		await watcher.waitForFrame('__cursor:private', 'update', data => data.data.x === 7);
		watcher.send({ type: 'cursor-viewport', topic: 'private', rect: { x: 0, y: 0, w: 10, h: 10 } });
		await watcher.sync();
		expect(sockets.map(ws => cursor.viewportFor(ws, 'private')?.w)).toEqual([undefined, 10]);

		const stranger = await client('stranger');
		stranger.send({ type: 'cursor-snapshot', topic: 'private' });
		await stranger.sync();
		expect(stranger.frames).toEqual([]);
	});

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
	}, 20_000);

	it('serves the first snapshot at once when an earlier request came before the grant', async () => {
		// Nothing that waits for this cooldown arrives within the test.
		await startServer({ cooldownMs: 60_000 });
		const c = await client('viewer');
		// A page that does not say this is answered by itself after the subscribe.
		c.send({ type: 'hello', wireRevision: 1, caps: ['hello.ok:1'] });
		await c.sync();
		c.clear();
		requestBoth(c, 'room');
		await subscribeBase(c, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(1);
			expect(snapshots(c, 'bulk')).toHaveLength(1);
		}, WAIT_OPTS);
		for (let i = 0; i < 3; i++) {
			requestBoth(c, 'room');
			await c.sync();
		}
		expect(snapshots(c, 'state')).toHaveLength(1);
		expect(snapshots(c, 'bulk')).toHaveLength(1);
	});

	it('keeps the topic of a request that comes before the subscribe, not its message', async () => {
		const messages = [];
		await startServer(undefined, { received: (m) => { if (m.pad) messages.push(new WeakRef(m)); } });
		const c = await client('viewer');
		for (const type of ['presence-snapshot', 'cursor-snapshot']) c.send({ type, topic: 'room', pad: [[], []] });
		await c.sync();
		await vi.waitFor(() => {
			collectGarbage();
			expect(messages.map((ref) => ref.deref())).toEqual([undefined, undefined]);
		}, WAIT_OPTS);
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		await c.waitForFrame('__presence:room', 'state');
		await c.waitForFrame('__cursor:room', 'catalog');
	});

	it('serves requests that come before the subscribe within the same limit', async () => {
		let admit;
		const admitted = new Promise((resolve) => { admit = resolve; });
		await startServer({ burst: 4, refillPerSec: 0.001 }, { authorize: () => admitted });
		const c = await client('viewer');
		// So many run at once that the checks of the requests are refused before the limit counts them.
		const topics = Array.from({ length: 4096 }, (_, i) => 'room-' + i);
		for (let i = 0; i < topics.length; i += 256) c.send({ type: 'subscribe-batch', topics: topics.slice(i, i + 256), ref: 1 });
		for (const topic of topics.slice(0, 20)) requestBoth(c, topic);
		await c.sync();
		admit();
		await vi.waitFor(() => expect(c.frames.filter((raw) => raw.includes('"subscribed"'))).toHaveLength(topics.length), WAIT_OPTS);
		await c.sync();
		await c.sync();
		expect([snapshots(c, 'state').length, snapshots(c, 'catalog').length]).toEqual([4, 4]);
	});

	it.each([
		['closes', ({ c }) => c.ws.close()],
		['is removed by the app', ({ presence, cursor, ws }) => { presence.leave(ws, server.platform); cursor.remove(ws, server.platform); }],
		['is there when both plugins are cleared', ({ presence, cursor }) => { presence.clear(); cursor.clear(); }]
	])('sends nothing for a waiting request when its socket %s', async (_, end) => {
		const { presence, cursor, sockets } = await startServer({ cooldownMs: 300 });
		const c = await client('viewer');
		const witness = await client('witness');
		await subscribeBase(c, 'room');
		await subscribeBase(witness, 'room');
		requestBoth(c, 'room');
		await vi.waitFor(() => {
			expect(snapshots(c, 'state')).toHaveLength(1);
			expect(snapshots(c, 'bulk')).toHaveLength(1);
		}, WAIT_OPTS);
		const checked = [];
		const platform = Object.create(server.platform, {
			checkSubscribe: { value: (ws, ...rest) => { checked.push(ws); return server.platform.checkSubscribe(ws, ...rest); } }
		});
		for (const [plugin, type] of [[presence, 'presence-snapshot'], [cursor, 'cursor-snapshot']]) {
			plugin.hooks.message(sockets[0], { msg: { type, topic: 'room' }, platform });
		}
		end({ c, presence, cursor, ws: sockets[0] });
		if (c.ws.readyState === c.ws.OPEN) await c.sync();
		else await vi.waitFor(() => expect(c.ws.readyState).toBe(c.ws.CLOSED), WAIT_OPTS);
		// The witness asks later, so its second answer comes after the first deadline.
		for (const count of [1, 2]) {
			requestBoth(witness, 'room');
			await vi.waitFor(() => {
				expect(snapshots(witness, 'state')).toHaveLength(count);
				expect(snapshots(witness, 'bulk')).toHaveLength(count);
			}, WAIT_OPTS);
		}
		expect(checked).toEqual([]);
		expect(snapshots(c, 'state')).toHaveLength(1);
		expect(snapshots(c, 'bulk')).toHaveLength(1);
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
		// A waiting request holds the room and its tap.
		const cancels = [
			['cursor-snapshot', () => c.send({ type: 'unsubscribe', topic: 'room' })],
			['presence-snapshot', () => c.send({ type: 'unsubscribe', topic: 'room' })],
			['cursor-snapshot', () => server.platform.unsubscribe(sockets[0], 'room')],
			['presence-snapshot', () => server.platform.unsubscribe(sockets[0], 'room')],
			['cursor-snapshot', () => cursor.detach(sockets[0], 'room')],
			['cursor-snapshot', () => c.send({ type: 'unsubscribe', topic: '__cursor:room' })],
			['cursor-snapshot', () => c.send({ type: 'unsubscribe', topic: 'room' }), { feed: false }],
			['cursor-snapshot', () => server.platform.unsubscribe(sockets[0], '__cursor:__move:room'), { feed: false }],
			['presence-snapshot', () => c.send({ type: 'unsubscribe', topic: '__presence:room' })],
			// A plugin that takes the room away leaves the taps to their own plugins.
			['presence-snapshot', () => trackedUnsubscribe(sockets[0], 'room')],
			['cursor-snapshot', () => trackedUnsubscribe(sockets[0], 'room')],
			['cursor-snapshot', () => trackedUnsubscribe(sockets[0], 'room'), { feed: false }]
		];
		for (const [type, cancel, kind] of cancels) {
			await hold('kept');
			await hold('room');
			for (const topic of ['kept', 'room']) c.send({ type, topic, ...kind });
			await vi.waitFor(() => expect(waiting()).toBe(4), WAIT_OPTS);
			cancel();
			await vi.waitFor(() => expect(waiting()).toBe(2), WAIT_OPTS);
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

	it('keeps no tap for a room that is revoked while the snapshot check returns', async () => {
		const { presence, cursor, sockets } = await startServer(false);
		const viewer = await client('viewer');
		const mover = await client('mover');
		// Revoke this many microtasks after the check has answered; undefined: never.
		const positions = [undefined, ...Array.from({ length: 25 }, (_, i) => i)];
		for (const [plugin, prefix] of [[presence, '__presence:'], [cursor, '__cursor:']]) {
			for (const position of positions) {
				const room = prefix.slice(2, -1) + '-' + position;
				await server.platform.subscribe(sockets[0], room);
				const platform = Object.create(server.platform, {
					checkSubscribe: {
						async value(...args) {
							const denial = await server.platform.checkSubscribe(...args);
							if (position !== undefined) void (async () => {
								for (let i = 0; i < position; i++) await null;
								server.platform.unsubscribe(sockets[0], room);
								server.platform.send(sockets[0], 'mark', 'revoked', room);
							})();
							return denial;
						}
					}
				});
				const msg = { type: prefix.slice(2, -1) + '-snapshot', topic: room };
				plugin.hooks.message(sockets[0], { data: Buffer.from(JSON.stringify(msg)), msg, platform });
				await viewer.sync();
				expect(sockets[0].isSubscribed(prefix + room), prefix + position).toBe(position === undefined);
				await server.platform.subscribe(sockets[1], room);
				presence.join(sockets[1], room, server.platform);
				presence.flushDiffs();
				await cursor.attach(sockets[1], room, server.platform);
				cursor.update(sockets[1], room, { x: 1, y: 1 }, server.platform);
				await viewer.sync();
				const frames = viewer.frames.splice(0).map((raw) => JSON.parse(raw));
				const after = frames.slice(frames.findIndex((frame) => frame.topic === 'mark') + 1).filter((frame) => frame.topic === prefix + room);
				if (position === undefined) expect(after.map((frame) => frame.event)).toEqual(expect.arrayContaining(prefix === '__presence:' ? ['state', 'diff'] : ['bulk', 'update']));
				else expect(after, prefix + position).toEqual([]);
				mover.clear();
			}
		}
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

		it('a client that asked without the feed moves its cursor and gets only its own key', async () => {
			const { cursor, sockets } = await startServer(false);
			const [watcher, mover] = [await client('member'), await client('mover')];
			for (const each of [watcher, mover]) await subscribeBase(each, 'room');
			await cursorSnapshot(watcher, 'room');
			mover.send({ type: 'cursor-snapshot', topic: 'room', feed: false });
			mover.send({ type: 'cursor', topic: 'room', data: { x: 1, y: 2 } });
			await watcher.waitForFrame('__cursor:room', 'update');
			// The name it holds instead of the feed is no room to move in.
			mover.send({ type: 'cursor', topic: '__move:room', data: { x: 1, y: 2 } });
			await mover.sync();
			expect(cursor.list('__move:room')).toEqual([]);
			const [{ key }] = cursor.list('room');
			// Once as the answer, once with its first move.
			expect(mover.frames.map(raw => JSON.parse(raw))).toEqual([{ key, feed: false }, { key }].map(data => ({ topic: '__cursor:room', event: 'you', data })));

			// Every way out of the topic takes the cursor along.
			for (const leave of [
				() => server.platform.unsubscribe(sockets[1], 'room'),
				() => cursor.detach(sockets[1], 'room'),
				() => mover.send({ type: 'unsubscribe', topic: '__cursor:__move:room' }),
				() => mover.send({ type: 'unsubscribe', topic: 'room' })
			]) {
				await vi.waitFor(() => expect(cursor.list('room')).toHaveLength(1), WAIT_OPTS);
				leave();
				mover.send({ type: 'cursor', topic: 'room', data: { x: 3, y: 4 } });
				await mover.sync();
				expect(cursor.list('room')).toEqual([]);
				mover.send({ type: 'subscribe', topic: 'room', ref: 2 });
				await mover.sync();
				mover.send({ type: 'cursor-snapshot', topic: 'room', feed: false });
				await mover.sync();
				mover.send({ type: 'cursor', topic: 'room', data: { x: 1, y: 2 } });
			}
		});

		it.each([
			['serves both', true, () => {}],
			['drops the one whose name is revoked', false, ws => server.platform.unsubscribe(ws, '__cursor:__move:room')]
		])('a request with the feed and one without wait side by side for the snapshot limit: %s', async (_, moves, meanwhile) => {
			const { sockets } = await startServer({ cooldownMs: 600, burst: 10, refillPerSec: 1000 });
			const page = await client('member'), taps = ['__cursor:room', '__cursor:__move:room'];
			await subscribeBase(page, 'room');
			const ask = () => { for (const feed of [true, false]) page.send({ type: 'cursor-snapshot', topic: 'room', feed }); };
			const held = () => taps.map(tap => sockets[0].isSubscribed(tap));
			ask();
			await vi.waitFor(() => expect(held()).toEqual([true, true]), WAIT_OPTS);
			for (const topic of taps) page.send({ type: 'unsubscribe', topic });
			ask();
			await page.sync();
			expect(held()).toEqual([false, false]);
			meanwhile(sockets[0]);
			await vi.waitFor(() => expect(held()[0]).toBe(true), WAIT_OPTS);
			await page.sync();
			expect(held()).toEqual([true, moves]);
		});

		it('a client that may not observe a topic cannot move a cursor in it', async () => {
			const { cursor } = await startServer();
			const outsider = await client('outsider');
			for (const topic of ['private', '__move:private']) outsider.send({ type: 'cursor-snapshot', topic, feed: false });
			outsider.send({ type: 'subscribe', topic: '__cursor:__move:private', ref: 1 });
			await outsider.sync();
			outsider.send({ type: 'cursor', topic: 'private', data: { x: 1, y: 2 } });
			await outsider.sync();
			expect(cursor.list('private')).toEqual([]);
			expect(outsider.frames.map(raw => JSON.parse(raw).type)).toEqual(['subscribe-denied']);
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
