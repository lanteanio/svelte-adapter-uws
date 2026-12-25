// Intentional departure and the presence reconnect grace window, on the built
// runtime, createTestServer and Vite dev.
//
// The bundled client's close({ leave: true }) closes with 4410 and the close
// hook sees ctx.leave === true; a plain close() and a dropped socket do not.
// Presence with `grace` holds a member whose connection dropped, gives it back
// silently to a connection with the same key, and sends its leave once the
// window runs out - or at once when the client said it left.
//
// The fixture handler (test/fixture/src/hooks.ws.presence-grace.js) publishes
// each close context on `audit`, so every assertion reads what a subscribed
// client received.

import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as client from '../src/client.js';
import { variantOut } from './fixture/variants.js';
import { brokenLater, runGatedOrder } from './helpers/gated-room-orders.js';
import * as fixtureHandler from './fixture/src/hooks.ws.presence-grace.js';

const GRACE_MS = fixtureHandler.GRACE_MS;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const surfaces = [
	{
		name: 'built runtime',
		enabled: hasUWS,
		async start() {
			return startRealRuntime({ variant: 'presencegrace' });
		}
	},
	{
		name: 'createTestServer',
		enabled: hasUWS,
		async start() {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ authorizeWireSubscribe: false, handler: fixtureHandler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite dev',
		enabled: true,
		async start() {
			const dev = await bootViteDev({ handler: fixtureHandler, pluginOptions: { authorizeWireSubscribe: false, allowedOrigins: '*' } });
			return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', stop: () => dev.close() };
		}
	}
];

/** Every presence diff on `room` this client received, oldest first. */
function roomDiffs(peer) {
	const out = [];
	for (const raw of peer.frames) {
		let frame;
		try { frame = JSON.parse(raw); } catch { continue; }
		if (frame?.topic === '__presence:room' && frame.event === 'diff') out.push(frame.data);
	}
	return out;
}
const joinsOf = (peer, key) => roomDiffs(peer).filter((d) => d.joins && key in d.joins).length;
const leavesOf = (peer, key) => roomDiffs(peer).filter((d) => d.leaves && key in d.leaves).length;

for (const surface of surfaces) {
	(surface.enabled ? describe : describe.skip)('intentional departure and presence grace on ' + surface.name, () => {
		let server;
		const peers = [];
		const connections = [];
		beforeAll(async () => { server = await surface.start(); }, 120_000);
		afterAll(async () => { await server?.stop(); });
		afterEach(() => {
			for (const peer of peers.splice(0)) peer.close();
			for (const c of connections.splice(0)) { try { c.close(); } catch { /* closed */ } }
		});

		async function peer(token, topics, caps = null) {
			const p = await connectRealClient(server.wsUrl + '?token=' + token);
			peers.push(p);
			if (caps) p.send({ type: 'hello', caps });
			for (const topic of topics) {
				p.send({ type: 'subscribe', topic, ref: topic });
				expect(await p.waitFor((f) => f?.type === 'subscribed' && f.topic === topic, 3000), token + ' subscribed ' + topic).not.toBeNull();
			}
			return p;
		}
		const audit = (watcher, token) => watcher.waitFor((f) => f?.topic === 'audit' && f.data?.token === token, 5000);

		it('reports close({ leave: true }) as leave and every other close as not', async () => {
			const watcher = await peer('watcher-a', ['audit']);

			for (const [token, leave] of [['leaver', true], ['closer', false]]) {
				const connection = client.connect({ url: server.wsUrl + '?token=' + token });
				connections.push(connection);
				await new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error(token + ' never opened')), 5000);
					const stop = connection.status.subscribe((s) => { if (s === 'open') { clearTimeout(timer); queueMicrotask(() => stop()); resolve(); } });
				});
				connection.close(leave ? { leave: true } : undefined);
				const seen = await audit(watcher, token);
				expect(seen?.parsed.data, token).toMatchObject({ leave });
				if (leave) expect(seen.parsed.data.code).toBe(4410);
			}

			const dropper = await peer('dropper', []);
			dropper.close(); // terminate: no close frame at all
			expect((await audit(watcher, 'dropper'))?.parsed.data).toMatchObject({ leave: false });
		}, 30_000);

		it('holds a dropped member for the grace window and gives it back to the same key', async () => {
			const watcher = await peer('watcher-b', ['room']);
			const alice = await peer('alice', ['room']);
			await expect.poll(() => joinsOf(watcher, 'alice'), { timeout: 3000 }).toBe(1);

			alice.close(); // dropped, no leave intent
			await pause(GRACE_MS / 2);
			expect(leavesOf(watcher, 'alice'), 'no leave inside the window').toBe(0);

			const back = await peer('alice', ['room']);
			await pause(GRACE_MS + 300);
			expect(leavesOf(watcher, 'alice'), 'the reconnect took the member back').toBe(0);
			expect(joinsOf(watcher, 'alice'), 'and peers saw no second join').toBe(1);

			// An intentional departure skips the window.
			back.ws.close(4410);
			await expect.poll(() => leavesOf(watcher, 'alice'), { timeout: GRACE_MS / 2 }).toBe(1);
		}, 30_000);

		it('does not hold a member the server closed on purpose', async () => {
			const watcher = await peer('watcher-d', ['room']);
			for (const [token, code] of [['kicked', 4403], ['refused', 1008], ['appcode', 4000]]) {
				const member = await peer(token, ['room']);
				await expect.poll(() => joinsOf(watcher, token), { timeout: 3000 }).toBe(1);
				member.send({ type: 'kick', code });
				await expect.poll(() => leavesOf(watcher, token), { timeout: GRACE_MS / 2 }).toBe(1);
			}
		}, 30_000);

		it('releases a held presence key before its window expires', async () => {
			const observer = await peer('release-observer', ['audit', 'release-room']);
			const target = await peer('release-target', ['release-room']);
			const tap = '__presence:release-room';
			expect(await observer.waitFor(f => f?.topic === tap && f.event === 'diff' && f.data.joins?.['release-target'])).not.toBeNull();
			target.close();
			expect(await audit(observer, 'release-target')).not.toBeNull();
			observer.send({ type: 'release-fixture-hold' });
			const result = await observer.waitFor(f => f?.topic === 'audit' && f.event === 'released');
			expect(result?.parsed.data).toEqual({ released: true, members: [{ id: 'release-observer' }], count: 1 });
			expect(await observer.waitFor(f => f?.topic === tap && f.event === 'diff' && f.data.leaves?.['release-target'])).not.toBeNull();
			const newcomer = await peer('snapshot-observer', ['release-room']);
			const snapshot = await newcomer.waitFor(f => f?.topic === tap && f.event === 'state');
			expect(snapshot?.parsed.data).toEqual({ 'release-observer': { id: 'release-observer' }, 'snapshot-observer': { id: 'snapshot-observer' } });
		}, 30_000);

		it('reports service and framework peer closes as abnormal and keeps the presence member', async () => {
			const surfaceId = surface.name.replaceAll(' ', '-');
			const watcher = await peer('watcher-peer-codes-' + surfaceId, ['room', 'audit']);
			for (const code of [1012, 1013, 1014, 3000, 3999]) {
				const token = surfaceId + '-peer-' + code;
				const member = await peer(token, ['room']);
				await expect.poll(() => joinsOf(watcher, token), { timeout: 3000 }).toBe(1);
				member.ws.close(code, 'Resync required');
				expect((await audit(watcher, token))?.parsed.data).toMatchObject({
					code: 1006, reason: 'Received invalid close payload', leave: false, recovery: false
				});
				const rejoined = await peer(token, ['room']);
				expect(joinsOf(watcher, token)).toBe(1);
				expect(leavesOf(watcher, token)).toBe(0);
				rejoined.ws.close(4410);
				await expect.poll(() => leavesOf(watcher, token)).toBe(1);
			}
		}, 30_000);

		it('preserves the code and reason of a deliberate application close', async () => {
			const surfaceId = surface.name.replaceAll(' ', '-');
			const watcher = await peer('watcher-app-codes-' + surfaceId, ['room', 'audit']);
			for (const code of [1013, 3000]) {
				const token = surfaceId + '-app-' + code;
				const member = await peer(token, ['room']);
				await expect.poll(() => joinsOf(watcher, token)).toBe(1);
				member.send({ type: 'kick', code, reason: 'Resume incomplete' });
				expect((await audit(watcher, token))?.parsed.data).toMatchObject({
					code, reason: 'Resume incomplete', leave: false, recovery: false
				});
				await expect.poll(() => leavesOf(watcher, token), { timeout: GRACE_MS / 2 }).toBe(1);
			}
		});

		if (surface.name === 'built runtime') {
			it.each(['resume', 'resync'])('holds the member across a native %s recovery close', async (kind) => {
				const token = 'member-' + kind;
				const watcher = await peer('watcher-' + kind, ['room', 'audit']);
				await peer(token, ['room'], ['relay.resync:1']);
				await expect.poll(() => joinsOf(watcher, token)).toBe(1);
				const built = new URL('./fixture/' + variantOut('presencegrace') + '/handler/', import.meta.url);
				const { wsConnections } = await import(new URL('state.js', built).href);
				const target = [...wsConnections].find(ws => ws.getUserData().token === token);
				expect(target).toBeDefined();
				const topic = kind === 'resume' ? 'grace-flush' : 'room';
				const frame = JSON.stringify({ topic, event: 'tick', data: null, seq: 1 });
				const publish = () => server.handler.relayPublish(topic, frame, false, 1);
				// Refuse just the named data/control frame on this live socket.
				// Both recovery decisions and the close callback run in the built handler.
				const send = target.send;
				const refused = [];
				target.send = function (payload, ...args) {
					const env = typeof payload === 'string' ? JSON.parse(payload) : null;
					if (env?.topic === '__replay:' + topic || (kind === 'resume' && env?.topic === topic && env.event === 'tick')) {
						refused.push(env.event);
						return 2;
					}
					return send.call(this, payload, ...args);
				};
				if (kind === 'resume') {
					const { beginResumeCapture, flushResumeTopic } = await import(new URL('resume-buffer.js', built).href);
					const capture = beginResumeCapture([topic], target);
					publish();
					expect(flushResumeTopic(capture, topic, 0)).toBe(true);
					expect(refused).toEqual(['tick', 'truncated']);
				} else {
					publish();
					const outcomes = server.handler.signalRelayGaps([{ topic, origin: 1, from: 2, to: 2, count: 1 }]);
					expect(outcomes.get(topic)).toMatchObject({ closed: 1, signalled: 0 });
					expect(refused).toEqual(['gap']);
				}
				expect((await audit(watcher, token))?.parsed.data).toMatchObject({ code: 1013, recovery: true });
				const back = await peer(token, ['room']);
				await pause(GRACE_MS + 100);
				expect(joinsOf(watcher, token)).toBe(1);
				expect(leavesOf(watcher, token)).toBe(0);
				back.ws.close(4410);
				await expect.poll(() => leavesOf(watcher, token), { timeout: GRACE_MS / 2 }).toBe(1);
			});
		}

		it('sends the leave once the window runs out without a reconnect', async () => {
			const watcher = await peer('watcher-c', ['room']);
			const bob = await peer('bob', ['room']);
			await expect.poll(() => joinsOf(watcher, 'bob'), { timeout: 3000 }).toBe(1);
			const droppedAt = performance.now();
			bob.close();
			await expect.poll(() => leavesOf(watcher, 'bob'), { timeout: GRACE_MS + 3000 }).toBe(1);
			expect(performance.now() - droppedAt, 'the leave waited for the window').toBeGreaterThanOrEqual(GRACE_MS - 50);
		}, 30_000);

		it.each([
			['subscribe', 1, ['full-a']],
			['subscribe-batch', 2, ['full-a', 'full-b']],
			['server-subscribe', 1, ['full-a']]
		])('takes a member back whose room the adapter refused for capacity (%s)', async (lane, slots, topics) => {
			const p = await peer('full-' + lane, []);
			p.send({ type: 'hold', count: 65_536 - slots });
			expect(await p.waitFor((f) => f?.event === 'held', 15_000)).not.toBeNull();
			p.send(lane === 'subscribe-batch' ? { type: lane, topics, ref: 1 } : { type: lane, topic: topics[0], ref: 1 });
			const expected = [];
			for (const topic of topics) {
				const answer = await p.waitFor((f) => (f?.type?.startsWith('subscribe') && f.topic === topic) || f?.event === 'server-subscribed', 3000);
				const refused = (answer?.parsed.reason ?? answer?.parsed.data) === 'RATE_LIMITED';
				expected.push({ members: refused ? 0 : 1, tap: !refused });
			}
			// Taking the first one back makes room for the second one of a batch.
			expect(expected.map((room) => room.members)).toEqual([0, 1].slice(0, topics.length));
			p.send({ type: 'roster', topics });
			expect((await p.waitFor((f) => f?.event === 'roster', 3000))?.parsed.data).toEqual(expected);
		}, 30_000);

		const single = { type: 'subscribe', topic: 'gated-room' };
		it.each([
			['subscribe', [single], [true], false],
			['subscribe with recover', [{ ...single, recover: { offset: 0 } }], [true], false],
			['subscribe-batch', [{ type: 'subscribe-batch', topics: ['gated-room'] }], [true], false],
			['server-subscribe', [{ type: 'server-subscribe', topic: 'gated-room' }], [true], false],
			['a second subscribe the hook refuses', [single, single], [true, false], false],
			['a second batch the hook refuses', [single, { type: 'subscribe-batch', topics: ['gated-room'] }], [true, false], false],
			['a second subscribe the hook admits', [single, single], [true, true], true]
		])('settles a member who unsubscribed while the hook was still checking (%s)', async (_, [first, second], admits, stays) => {
			const p = await peer('gated', []);
			const checking = async (n) => expect(await p.waitFor((f) => f?.event === 'checking' && f.data === n, 3000)).not.toBeNull();
			p.send({ ...first, ref: 1 });
			await checking(0);
			p.send({ type: 'unsubscribe', topic: 'gated-room' });
			if (second) {
				p.send({ ...second, ref: 2 });
				await checking(1);
			}
			for (const admit of admits) p.send({ type: 'gate', admit });
			const answered = (ref) => p.waitFor((f) => f?.event === 'server-subscribed' || (f?.type?.startsWith('subscribe') && f.ref === ref), 3000);
			const revoked = (await answered(1))?.parsed;
			expect(revoked?.reason ?? revoked?.data).toBe('FORBIDDEN');
			if (second) expect((await answered(2))?.parsed.type).toBe(stays ? 'subscribed' : 'subscribe-denied');
			p.send({ type: 'roster', topics: ['gated-room'] });
			expect((await p.waitFor((f) => f?.event === 'roster', 3000))?.parsed.data).toEqual([{ members: stays ? 1 : 0, tap: stays }]);
		}, 30_000);

		const standing = async (p, topic, id) => {
			p.send({ type: 'standing', topic, id });
			return (await p.waitFor((f) => f?.event === 'standing' && f.data.id === id, 3000))?.parsed.data;
		};
		it.each(['refuse', 'throw'])('takes a removed member back whose hook joins and then answers with a %s', async (after) => {
			const topic = 'gated-' + after;
			const p = await peer(topic, []);
			p.send({ type: 'subscribe', topic, ref: 1 });
			expect(await standing(p, topic, 'asked')).toMatchObject({ waiting: 1 });
			p.send({ type: 'remove', topic });
			p.send({ type: 'gate', admit: true, after });
			expect((await p.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 1, 3000))?.parsed.reason).toBe(after === 'throw' ? 'INTERNAL_ERROR' : 'FORBIDDEN');
			expect(await standing(p, topic, 'end')).toMatchObject({ waiting: 0, member: false, room: false, tap: false });
		}, 30_000);

		it.each(['subscribe', 'subscribe-batch'])('takes a removed member back who always has another %s waiting in the hook', async (type) => {
			const topic = 'gated-flood-' + type;
			const p = await peer(topic, []);
			const ask = async (waiting) => {
				p.send(type === 'subscribe' ? { type, topic, ref: 1 } : { type, topics: [topic], ref: 1 });
				expect(await standing(p, topic, 'asked ' + waiting)).toMatchObject({ waiting });
				p.frames.length = 0;
			};
			for (let n = 1; n <= 3; n++) await ask(n);
			p.send({ type: 'remove', topic });
			expect(await standing(p, topic, 'removed')).toMatchObject({ waiting: 3 });
			for (let n = 4; n <= 6; n++) await ask(n);
			// The hooks that ran during the removal join afterwards, one of them refuses.
			p.send({ type: 'gate', admit: true });
			p.send({ type: 'gate', admit: true, after: 'refuse' });
			p.send({ type: 'gate', admit: true });
			expect(await standing(p, topic, 'joined')).toMatchObject({ waiting: 3, member: true, room: false });
			for (let n = 0; n < 6; n++) {
				await ask(4);
				p.send({ type: 'gate', admit: false });
				expect(await standing(p, topic, 'refused ' + n)).toMatchObject({ waiting: 3, member: n < 5 });
			}
			expect(await standing(p, topic, 'refused')).toMatchObject({ waiting: 3, member: false, room: false, tap: false });
			for (let n = 0; n < 3; n++) p.send({ type: 'gate', admit: false });
			expect(await standing(p, topic, 'end')).toMatchObject({ waiting: 0, member: false, room: false, tap: false });
		}, 30_000);

		// The calls of the hook that wait are named in the order they came.
		async function room(topic) {
			const p = await peer(topic, []);
			let asked = 0;
			const look = async () => {
				const { calls, member, room, tap, cursors } = await standing(p, topic, 'look ' + asked++);
				return { calls, has: Object.entries({ member, room, tap, cursors }).filter(([, has]) => has).map(([name]) => name) };
			};
			return {
				p,
				/** What the connection has of the room. */
				has: async () => (await look()).has,
				/** Send a frame, and name the calls of the hook it starts. */
				async send(frame, order = {}) {
					const before = (await look()).calls.map((call) => call.id);
					p.send({ type: 'gate-order', ...order });
					await look();
					p.send({ type: frame.type, topic, ...frame });
					return (await look()).calls.map((call) => call.id).filter((id) => !before.includes(id));
				},
				/** Let a call go on, and name the ones it starts. */
				async answer(call, admit = true, after) {
					const before = (await look()).calls.map((waiting) => waiting.id);
					p.send({ type: 'gate', call, admit, after });
					return (await look()).calls.map((waiting) => waiting.id).filter((id) => !before.includes(id));
				},
				answered: async (ref) => (await p.waitFor((f) => f?.type?.startsWith('subscribe') && f.ref === ref && f.topic === topic, 3000))?.parsed.type
			};
		}
		const everything = ['member', 'room', 'tap'];

		it('keeps a member whose hook has joined while a later subscribe is refused', async () => {
			const { has, send, answer, answered } = await room('gated-refused-in-between');
			const [left] = await send({ type: 'subscribe', ref: 1 });
			await send({ type: 'unsubscribe' });
			const [back] = await send({ type: 'subscribe', ref: 2 }, { early: true });
			await answer(left);
			await send({ type: 'subscribe', ref: 3 }, { limited: true });
			expect(await answered(3)).toBe('subscribe-denied');
			await answer(back);
			expect(await answered(2)).toBe('subscribed');
			expect(await has()).toEqual(everything);
		}, 30_000);

		it('keeps a member whose batch still waits while another plugin checks a snapshot request', async () => {
			const { has, send, answer, answered } = await room('gated-batch-in-between');
			const [left] = await send({ type: 'subscribe', ref: 1 });
			await send({ type: 'unsubscribe' });
			const [back, other] = await send({ type: 'subscribe-batch', topics: ['gated-batch-in-between', 'gated-batch-other'], ref: 2 });
			await answer(left);
			await answer(back);
			await send({ type: 'plugin-snapshot' });
			await answer(other);
			expect(await answered(2)).toBe('subscribed');
			expect(await has()).toEqual(everything);
		}, 30_000);

		it('refuses a subscribe whose hook had joined before the member was taken back', async () => {
			const { has, send, answer, answered } = await room('gated-joined-before');
			const [first] = await send({ type: 'subscribe', ref: 1 });
			await send({ type: 'remove' });
			const [second] = await send({ type: 'subscribe', ref: 2 });
			await answer(first);
			const [third] = await send({ type: 'subscribe', ref: 3 }, { early: true });
			await answer(second, false);
			const [fourth] = await send({ type: 'subscribe', ref: 4 }, { early: true });
			await answer(third, false);
			expect(await has()).toEqual([]);
			await answer(fourth);
			expect(await answered(4)).toBe('subscribe-denied');
			expect(await has()).toEqual([]);
		}, 30_000);

		const forgetHookRuns = () => { const runs = globalThis[Symbol.for('adapter-uws.subscribe-hook-runs')]; if (runs) runs.storage = null; };
		it.each([
			['subscribe', 'the first attach of the process'], ['subscribe', 'a later one'],
			['subscribe-batch', 'a later one'], ['server-subscribe', 'a later one']
		])('gives a removed member no cursors when the hook of a %s attaches them afterwards (%s)', async (type, which) => {
			if (which !== 'a later one') forgetHookRuns();
			const topic = 'gated-removed-cursors-' + type + which.length;
			const { p, has, send, answer } = await room(topic);
			const [joined] = await send({ type: 'subscribe', ref: 1 });
			for (const check of await answer(joined)) await answer(check);
			expect(await has()).toEqual([...everything, 'cursors']);
			await send({ type: 'remove' });
			const [removed] = await send({ type, topics: [topic], ref: 2 });
			await send({ type: 'remove' });
			for (const check of await answer(removed)) await answer(check);
			expect((await p.waitFor((f) => f?.event === 'server-subscribed' || f?.ref === 2, 3000))?.parsed).toMatchObject(type === 'server-subscribe' ? { data: 'FORBIDDEN' } : { type: 'subscribe-denied', reason: 'FORBIDDEN' });
			expect(await has()).toEqual([]);
		}, 30_000);

		it.each(['the first attach of the process', 'a later one'])('gives a member who came back the cursors while the hook of the removed one runs (%s)', async (which) => {
			if (which !== 'a later one') forgetHookRuns();
			const { has, send, answer, answered } = await room('gated-back-cursors-' + which.length);
			const [removed] = await send({ type: 'subscribe', ref: 1 });
			await send({ type: 'remove' });
			const [back] = await send({ type: 'subscribe', ref: 2 });
			for (const check of await answer(back)) await answer(check);
			expect(await answered(2)).toBe('subscribed');
			expect(await has()).toEqual([...everything, 'cursors']);
			for (const check of await answer(removed)) await answer(check);
			expect(await has()).toEqual([...everything, 'cursors']);
		}, 30_000);

		it.each([['attach', 1], ['attach', 3], ['server-subscribe', 1], ['server-subscribe', 3]])('lets a page back in that every check admits while a check of server code ends in between (%s, page left %i times)', async (type, times) => {
			// The first attach of a process counts as the hook's own, see hookOpening().
			globalThis[Symbol.for('adapter-uws.subscribe-hook-runs')].storage ??= new AsyncLocalStorage();
			const { has, send, answer, answered } = await room('gated-in-between-' + type + times);
			let [page] = await send({ type: 'subscribe', ref: 0 });
			for (let n = 1; n <= times; n++) {
				await send({ type: 'unsubscribe' });
				const [server] = await send({ type, id: type + n });
				await answer(page);
				[page] = await send({ type: 'subscribe', ref: n });
				await answer(server, type === 'attach');
			}
			await answer(page);
			expect(await answered(times)).toBe('subscribed');
			await expect.poll(has).toEqual(type === 'attach' ? [...everything, 'cursors'] : everything);
		}, 30_000);

		it.each(['before', 'after'])('leaves a removed member the cursors that server code attaches %s the hook does', async (when) => {
			const { p, has, send, answer } = await room('gated-watching-cursors-' + when);
			const attach = async () => {
				const [check] = await send({ type: 'attach', id: when });
				await answer(check);
				expect((await p.waitFor((f) => f?.event === 'attached', 3000))?.parsed.data.refused).toBeNull();
			};
			const [removed] = await send({ type: 'subscribe', ref: 1 });
			await send({ type: 'remove' });
			if (when === 'before') await attach();
			const [back, check] = await send({ type: 'subscribe', ref: 2 }, { early: true });
			await answer(check ?? back);
			if (when === 'after') await attach();
			await answer(removed);
			await answer(back, false);
			expect(await has()).toEqual(['cursors']);
		}, 30_000);

		it('takes back what the check of an attach sets up after the member was removed', async () => {
			const { has, send, answer } = await room('gated-check-cursors-loose-direct');
			const [joined] = await send({ type: 'subscribe', ref: 1 });
			const [check] = await answer(joined);
			expect(await has()).toEqual(everything);
			await send({ type: 'remove' });
			await answer(check);
			expect(await has()).toEqual([]);
		}, 30_000);

		it('takes the cursors back whose room the adapter refused for capacity', async () => {
			const { p, has, send, answer, answered } = await room('gated-full-cursors');
			p.send({ type: 'hold', count: 65_536 - 2 });
			expect(await p.waitFor((f) => f?.event === 'held', 15_000)).not.toBeNull();
			const [joined] = await send({ type: 'subscribe', ref: 1 });
			for (const check of await answer(joined)) await answer(check);
			expect(await answered(1)).toBe('subscribe-denied');
			expect(await has()).toEqual([]);
		}, 30_000);

		it('keeps a room, its presence list and its channels together in every order', async () => {
			// GATED_ORDERS=from-to runs other orders than these.
			const [from, to] = (process.env.GATED_ORDERS ?? '1-60').split('-').map(Number);
			let p, rooms = [];
			for (let seed = from; seed <= to; seed++) {
				// A connection may join 100 presence rooms.
				if ((seed - from) % 40 === 0) p = await peer('gated-orders-' + seed, []);
				const { order, topics, waiting, broken } = await runGatedOrder(p, seed);
				expect.soft(waiting + broken.length, `seed ${seed} leaves ${broken.join(' and ')} after ${order}`).toBe(0);
				rooms.push(...topics);
				if (rooms.length < 80 && seed < to) continue;
				expect.soft(await brokenLater(p, rooms), 'what came later').toEqual([]);
				rooms = [];
			}
		}, 600_000);
	});
}
