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

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as client from '../src/client.js';
import * as fixtureHandler from './fixture/src/hooks.ws.presence-grace.js';

const GRACE_MS = fixtureHandler.GRACE_MS;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const surfaces = [
	{
		name: 'built runtime',
		enabled: hasUWS,
		async start() {
			const server = await startRealRuntime({ variant: 'presencegrace' });
			return { wsUrl: server.wsUrl, stop: () => server.stop() };
		}
	},
	{
		name: 'createTestServer',
		enabled: hasUWS,
		async start() {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler: fixtureHandler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite dev',
		enabled: true,
		async start() {
			const dev = await bootViteDev({ handler: fixtureHandler, pluginOptions: { allowedOrigins: '*' } });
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

		async function peer(token, topics) {
			const p = await connectRealClient(server.wsUrl + '?token=' + token);
			peers.push(p);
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

		it('sends the leave once the window runs out without a reconnect', async () => {
			const watcher = await peer('watcher-c', ['room']);
			const bob = await peer('bob', ['room']);
			await expect.poll(() => joinsOf(watcher, 'bob'), { timeout: 3000 }).toBe(1);
			const droppedAt = Date.now();
			bob.close();
			await expect.poll(() => leavesOf(watcher, 'bob'), { timeout: GRACE_MS + 3000 }).toBe(1);
			expect(Date.now() - droppedAt, 'the leave waited for the window').toBeGreaterThanOrEqual(GRACE_MS - 50);
		}, 30_000);
	});
}
