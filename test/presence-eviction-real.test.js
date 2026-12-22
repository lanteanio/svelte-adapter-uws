// Real-socket regression tests for presence `maxTopics` eviction cleanup.
//
// When `maxTopics` evicts the oldest topic, the tracker must clean up every
// participant's `wsTopics` entry, cancel grace holds, publish leave diffs for
// every evicted member immediately, and release non-observer wire
// subscriptions - so watchers see the eviction, evicted members can rejoin,
// and an evicted socket closing later never removes a newer connection with
// the same presence key on a fresh copy of that topic.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPresence } from '../src/plugins/presence/server.js';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function evictionHandler({ maxTopics = 2, grace = 0, snapshotRateLimit } = {}) {
	const presence = createPresence({
		key: 'id',
		heartbeat: 0,
		topicThrottle: 0,
		maxTopics,
		grace,
		snapshotRateLimit,
		select: (ud) => ({ id: ud.id, name: ud.name })
	});
	const auditWatchers = new Set();
	return {
		upgrade({ url }) {
			let id = null;
			let name = null;
			let observer = false;
			try {
				const params = new URL(String(url), 'http://fixture.invalid').searchParams;
				id = params.get('id');
				name = params.get('name');
				observer = params.get('observer') === '1';
			} catch { /* none */ }
			if (observer) return { observer: true };
			return { id: id || 'anon', name: name || id || 'anon' };
		},
		subscribe(ws, topic, ctx) {
			// Passive observers receive a base grant without joining the roster.
			if (ws.getUserData()?.observer) return;
			return presence.hooks.subscribe(ws, topic, ctx);
		},
		unsubscribe(ws, topic, ctx) {
			presence.hooks.unsubscribe(ws, topic, ctx);
			let ud = {};
			try { ud = ws.getUserData(); } catch { /* closed */ }
			for (const watcher of auditWatchers) {
				ctx.platform.send(watcher, 'probe', 'unsubscribed', { topic, id: ud.id, name: ud.name });
			}
		},
		message(ws, ctx) {
			if (presence.hooks.message(ws, ctx)) return;
			let env = ctx.msg;
			if (!env) { try { env = JSON.parse(Buffer.from(ctx.data).toString()); } catch { return; } }
			if (env?.type === 'watch-audit') {
				auditWatchers.add(ws);
				ctx.platform.send(ws, 'probe', 'audit-ready', { nonce: env.nonce });
				return;
			}
			if (env?.type === 'roster' && typeof env.topic === 'string') {
				ctx.platform.send(ws, 'probe', 'roster', {
					nonce: env.nonce,
					topic: env.topic,
					members: presence.list(env.topic),
					count: presence.count(env.topic)
				});
			}
		},
		close(ws, ctx) {
			auditWatchers.delete(ws);
			presence.hooks.close(ws, ctx);
			let ud = {};
			try { ud = ws.getUserData(); } catch { /* closed */ }
			for (const watcher of auditWatchers) {
				ctx.platform.send(watcher, 'probe', 'closed', { id: ud.id, name: ud.name });
			}
		}
	};
}

function presenceFrames(peer, topic) {
	const full = '__presence:' + topic;
	const out = [];
	for (const raw of peer.frames) {
		let frame;
		try { frame = JSON.parse(raw); } catch { continue; }
		if (frame?.topic === full) out.push(frame);
	}
	return out;
}

const stateFrames = (peer, topic) => presenceFrames(peer, topic).filter((f) => f.event === 'state');
const diffFrames = (peer, topic) => presenceFrames(peer, topic).filter((f) => f.event === 'diff').map((f) => f.data);
const joinsOf = (peer, topic, key) => diffFrames(peer, topic).filter((d) => d.joins && key in d.joins).length;
const leavesOf = (peer, topic, key) => diffFrames(peer, topic).filter((d) => d.leaves && key in d.leaves).length;

const surfaces = [
	{
		name: 'createTestServer',
		enabled: hasUWS,
		async start(handler) {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite dev',
		enabled: true,
		async start(handler) {
			const dev = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*' } });
			return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', stop: () => dev.close() };
		}
	}
];

for (const surface of surfaces) {
	(surface.enabled ? describe : describe.skip)('presence maxTopics eviction on ' + surface.name, () => {
		let server = null;
		const clients = [];
		let nonce = 1;

		afterEach(async () => {
			for (const client of clients.splice(0)) client.close();
			await server?.stop();
			server = null;
		});

		async function connect(id, name = id) {
			const client = await connectRealClient(server.wsUrl + '?id=' + encodeURIComponent(id) + '&name=' + encodeURIComponent(name));
			clients.push(client);
			return client;
		}

		async function connectObserver() {
			const client = await connectRealClient(server.wsUrl + '?observer=1');
			clients.push(client);
			return client;
		}

		async function subscribe(client, topic, ref = 'sub-' + nonce++) {
			client.send({ type: 'subscribe', topic, ref });
			const ack = await client.waitFor((f) => f?.type === 'subscribed' && f.topic === topic && f.ref === ref, 4000);
			expect(ack, 'subscribe ack for ' + topic).not.toBeNull();
		}

		async function observe(client, topic) {
			await subscribe(client, topic);
			const before = stateFrames(client, topic).length;
			client.send({ type: 'presence-snapshot', topic });
			await vi.waitFor(() => {
				expect(stateFrames(client, topic).length).toBeGreaterThan(before);
			}, { timeout: 4000 });
			return stateFrames(client, topic).at(-1).data;
		}

		async function watchAudit(client) {
			const n = nonce++;
			client.send({ type: 'watch-audit', nonce: n });
			expect(await client.waitFor((f) => f?.event === 'audit-ready' && f.data?.nonce === n, 4000)).not.toBeNull();
		}

		async function roster(client, topic) {
			const n = nonce++;
			client.send({ type: 'roster', topic, nonce: n });
			const reply = await client.waitFor((f) => f?.event === 'roster' && f.data?.nonce === n, 4000);
			expect(reply, 'roster reply for ' + topic).not.toBeNull();
			return reply.parsed.data;
		}

		it('publishes leave diffs immediately for live, multi-tab, and held members and unsubscribes non-observers', async () => {
			server = await surface.start(evictionHandler({ maxTopics: 2, grace: 60_000 }));
			const watcher = await connectObserver();
			await watchAudit(watcher);
			expect(await observe(watcher, 't1')).toEqual({});

			const alice1 = await connect('alice', 'Alice');
			const alice2 = await connect('alice', 'Alice');
			const bob = await connect('bob', 'Bob');
			const carol = await connect('carol', 'Carol');

			await subscribe(alice1, 't1');
			await subscribe(alice2, 't1');
			await subscribe(bob, 't1');
			await subscribe(carol, 't1');

			await vi.waitFor(() => {
				expect(joinsOf(watcher, 't1', 'alice')).toBe(1);
				expect(joinsOf(watcher, 't1', 'bob')).toBe(1);
				expect(joinsOf(watcher, 't1', 'carol')).toBe(1);
			}, { timeout: 4000 });

			// Drop carol under grace so she remains visible in the roster with no live socket.
			carol.close();
			expect(await watcher.waitFor((f) => f?.event === 'closed' && f.data?.name === 'Carol', 4000)).not.toBeNull();
			expect((await roster(watcher, 't1')).count).toBe(3);
			expect(leavesOf(watcher, 't1', 'carol')).toBe(0);

			// Joining t2 and t3 evicts t1.
			const other1 = await connect('other1');
			const other2 = await connect('other2');
			await subscribe(other1, 't2');
			await subscribe(other2, 't3');

			await vi.waitFor(() => {
				const leaveDiff = diffFrames(watcher, 't1').find((d) => d.leaves && Object.keys(d.leaves).length > 0);
				expect(leaveDiff).toBeDefined();
				expect(Object.keys(leaveDiff.leaves).sort()).toEqual(['alice', 'bob', 'carol']);
			}, { timeout: 4000 });

			// Evicted participant also received the eviction leave diff before unsubscribe.
			await vi.waitFor(() => {
				const leaveDiff = diffFrames(alice1, 't1').find((d) => d.leaves && Object.keys(d.leaves).length > 0);
				expect(leaveDiff).toBeDefined();
				expect(Object.keys(leaveDiff.leaves).sort()).toEqual(['alice', 'bob', 'carol']);
			}, { timeout: 4000 });

			expect(await roster(watcher, 't1')).toMatchObject({ count: 0, members: [] });

			// A fresh join on t1 reaches the sync-observer, not the unsubscribed participant.
			const dave = await connect('dave', 'Dave');
			await subscribe(dave, 't1');
			await vi.waitFor(() => {
				expect(joinsOf(watcher, 't1', 'dave')).toBe(1);
			}, { timeout: 4000 });
			await pause(40);
			expect(await roster(watcher, 't1')).toMatchObject({ count: 1, members: [{ id: 'dave', name: 'Dave' }] });
			expect(joinsOf(alice1, 't1', 'dave')).toBe(0);
		}, 30_000);

		it('allows a member of an evicted topic to rejoin it afterwards', async () => {
			server = await surface.start(evictionHandler({ maxTopics: 2 }));
			const watcher = await connectObserver();
			expect(await observe(watcher, 't1')).toEqual({});

			const alice = await connect('alice', 'Alice');
			await subscribe(alice, 't1');
			await vi.waitFor(() => expect(joinsOf(watcher, 't1', 'alice')).toBe(1), { timeout: 4000 });
			const statesBefore = stateFrames(alice, 't1').length;
			expect(statesBefore).toBeGreaterThanOrEqual(1);

			const other1 = await connect('other1');
			const other2 = await connect('other2');
			await subscribe(other1, 't2');
			await subscribe(other2, 't3');
			await vi.waitFor(() => expect(leavesOf(watcher, 't1', 'alice')).toBe(1), { timeout: 4000 });

			// The same connection rejoins t1 and is not blocked by stale wsTopics state.
			await subscribe(alice, 't1', 'rejoin-t1');
			await vi.waitFor(() => {
				expect(stateFrames(alice, 't1').length).toBeGreaterThan(statesBefore);
				expect(joinsOf(watcher, 't1', 'alice')).toBe(2);
			}, { timeout: 4000 });

			expect(stateFrames(alice, 't1').at(-1).data).toEqual({ alice: { id: 'alice', name: 'Alice' } });
			expect(await roster(watcher, 't1')).toMatchObject({
				count: 1,
				members: [{ id: 'alice', name: 'Alice' }]
			});
		}, 30_000);

		it('still answers a snapshot that a member waits for when its topic is evicted', async () => {
			server = await surface.start(evictionHandler({ snapshotRateLimit: { burst: 1, refillPerSec: 0.5 } }));
			const alice = await connect('alice');
			await subscribe(alice, 't1');
			// The first one takes the only token, so the second waits two seconds.
			alice.send({ type: 'presence-snapshot', topic: 'elsewhere' });
			alice.send({ type: 'presence-snapshot', topic: 't1' });
			expect((await roster(alice, 't1')).count).toBe(1);
			const before = stateFrames(alice, 't1').length;
			for (const topic of ['t2', 't3']) await subscribe(await connect('in-' + topic), topic);
			expect((await roster(alice, 't1')).count).toBe(0);
			expect(stateFrames(alice, 't1')).toHaveLength(before);
			await vi.waitFor(() => expect(stateFrames(alice, 't1')).toHaveLength(before + 1), { timeout: 6000 });
		}, 30_000);

		it('does not let an evicted connection remove a fresh member with the same key on leave or close', async () => {
			server = await surface.start(evictionHandler({ maxTopics: 2 }));
			const watcher = await connectObserver();
			await watchAudit(watcher);
			expect(await observe(watcher, 't1')).toEqual({});

			const alice1 = await connect('alice', 'Alice-1');
			await subscribe(alice1, 't1');
			await vi.waitFor(() => expect(joinsOf(watcher, 't1', 'alice')).toBe(1), { timeout: 4000 });

			const other1 = await connect('other1');
			const other2 = await connect('other2');
			await subscribe(other1, 't2');
			await subscribe(other2, 't3');
			await vi.waitFor(() => expect(leavesOf(watcher, 't1', 'alice')).toBe(1), { timeout: 4000 });

			// Connection 2 joins fresh t1 under the same presence key 'alice'.
			const alice2 = await connect('alice', 'Alice-2');
			await subscribe(alice2, 't1');
			await vi.waitFor(() => expect(joinsOf(watcher, 't1', 'alice')).toBe(2), { timeout: 4000 });

			// Evicted connection 1 unsubscribes, then closes: connection 2 must stay present across both.
			alice1.send({ type: 'unsubscribe', topic: 't1' });
			expect(await watcher.waitFor((f) => f?.event === 'unsubscribed' && f.data?.topic === 't1' && f.data?.name === 'Alice-1', 4000)).not.toBeNull();
			expect(await roster(watcher, 't1')).toMatchObject({
				count: 1,
				members: [{ id: 'alice', name: 'Alice-2' }]
			});
			expect(leavesOf(watcher, 't1', 'alice')).toBe(1);

			alice1.close();
			expect(await watcher.waitFor((f) => f?.event === 'closed' && f.data?.name === 'Alice-1', 4000)).not.toBeNull();
			await pause(50);

			expect(await roster(watcher, 't1')).toMatchObject({
				count: 1,
				members: [{ id: 'alice', name: 'Alice-2' }]
			});
			expect(leavesOf(watcher, 't1', 'alice')).toBe(1);

			// Control: closing connection 2 removes alice normally.
			alice2.close();
			await vi.waitFor(() => expect(leavesOf(watcher, 't1', 'alice')).toBe(2), { timeout: 4000 });
			expect(await roster(watcher, 't1')).toMatchObject({ count: 0, members: [] });
		}, 30_000);

		it('keeps surviving topics intact while ignoring stale leaves for the evicted topic on a multi-topic socket', async () => {
			server = await surface.start(evictionHandler({ maxTopics: 2 }));
			const watcher1 = await connectObserver();
			const watcher3 = await connectObserver();
			await watchAudit(watcher1);
			expect(await observe(watcher1, 't1')).toEqual({});
			expect(await observe(watcher3, 't3')).toEqual({});

			const alice1 = await connect('alice', 'Alice-1');
			await subscribe(alice1, 't1');
			await vi.waitFor(() => expect(joinsOf(watcher1, 't1', 'alice')).toBe(1), { timeout: 4000 });

			const other1 = await connect('other1');
			await subscribe(other1, 't2');

			// alice1 joins t3, evicting t1 while remaining active on t3.
			await subscribe(alice1, 't3');
			await vi.waitFor(() => {
				expect(leavesOf(watcher1, 't1', 'alice')).toBe(1);
				expect(joinsOf(watcher3, 't3', 'alice')).toBe(1);
			}, { timeout: 4000 });

			const alice2 = await connect('alice', 'Alice-2');
			await subscribe(alice2, 't1');
			await vi.waitFor(() => expect(joinsOf(watcher1, 't1', 'alice')).toBe(2), { timeout: 4000 });

			// Unsubscribing t1 and closing alice1 removes alice1 from t3 and must not touch alice2 on t1.
			alice1.send({ type: 'unsubscribe', topic: 't1' });
			expect(await watcher1.waitFor((f) => f?.event === 'unsubscribed' && f.data?.topic === 't1' && f.data?.name === 'Alice-1', 4000)).not.toBeNull();
			expect(await roster(watcher1, 't1')).toMatchObject({
				count: 1,
				members: [{ id: 'alice', name: 'Alice-2' }]
			});
			expect(leavesOf(watcher1, 't1', 'alice')).toBe(1);

			alice1.close();
			expect(await watcher1.waitFor((f) => f?.event === 'closed' && f.data?.name === 'Alice-1', 4000)).not.toBeNull();
			await vi.waitFor(() => expect(leavesOf(watcher3, 't3', 'alice')).toBe(1), { timeout: 4000 });
			await pause(50);

			expect(await roster(watcher1, 't1')).toMatchObject({
				count: 1,
				members: [{ id: 'alice', name: 'Alice-2' }]
			});
			expect(leavesOf(watcher1, 't1', 'alice')).toBe(1);
			expect(await roster(watcher3, 't3')).toMatchObject({ count: 0, members: [] });
		}, 30_000);
	});
}
