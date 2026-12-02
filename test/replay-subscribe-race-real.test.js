// Replay requests arriving immediately behind an in-flight subscribe:
// async subscribe hooks, plugin-owned topics under wire-subscribe authz,
// bundled onReplay(), raw back-to-back subscribe + replay, and unheld
// observers that must stay fail-closed with zero history leaked.

import { afterEach, describe, expect, it } from 'vitest';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import * as client from '../src/client.js';
import { onReplay } from '../src/plugins/replay/client.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { createGroup } from '../src/plugins/groups/server.js';
import {
	markSideEffectHooks,
	registerPluginOwnedPrefix,
	trackedSubscribe
} from '../src/subscriptions.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

registerPluginOwnedPrefix('__rplug:');

(hasUWS ? describe : describe.skip)('replay right behind an in-flight subscribe over real sockets', () => {
	let server = null;
	let connection = null;
	const rawClients = [];
	const unsubscribers = [];

	afterEach(async () => {
		for (const unsub of unsubscribers.splice(0)) unsub();
		connection?.close();
		connection = null;
		for (const raw of rawClients.splice(0)) raw.close();
		await server?.close();
		server = null;
	});

	async function connectRaw() {
		const raw = await connectRealClient(server.wsUrl);
		rawClients.push(raw);
		return raw;
	}

	it('serves onReplay right behind an async subscribe hook without dropping or wedging', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const replay = createReplay({ size: 50 });
		server = await createTestServer({
			handler: {
				async subscribe(_ws, topic) {
					await pause(35);
					if (topic === 'vip') return 'FORBIDDEN';
				},
				message(ws, ctx) {
					replay.hooks.message(ws, ctx);
				}
			}
		});

		replay.publish(server.platform, 'chat', 'created', 'a');
		const cursor = { since: replay.seq('chat'), epoch: replay.currentEpoch('chat') };
		replay.publish(server.platform, 'chat', 'created', 'b');
		replay.publish(server.platform, 'chat', 'created', 'c');

		connection = client.connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
		const seen = [];
		let replayEnded = false;
		unsubscribers.push(
			connection.on('__replay:chat').subscribe((e) => {
				if (e?.event === 'end') replayEnded = true;
			})
		);
		unsubscribers.push(
			onReplay('chat', cursor).subscribe((e) => {
				if (e) seen.push(e);
			})
		);

		await waitFor(() => replayEnded && seen.length === 2, 'replayed messages');
		expect(seen.map((e) => e.data)).toEqual(['b', 'c']);
		expect(seen.some((e) => e.event === 'denied')).toBe(false);

		replay.publish(server.platform, 'chat', 'created', 'd');
		await waitFor(() => seen.length === 3, 'live message');
		expect(seen.map((e) => e.data)).toEqual(['b', 'c', 'd']);
	});

	it('denies onReplay fail-closed when an async subscribe hook refuses the topic', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const replay = createReplay({ size: 50 });
		server = await createTestServer({
			handler: {
				async subscribe(_ws, topic) {
					await pause(30);
					if (topic === 'vip') return 'FORBIDDEN';
				},
				message(ws, ctx) {
					replay.hooks.message(ws, ctx);
				}
			}
		});

		replay.publish(server.platform, 'vip', 'secret', 'classified-1');
		replay.publish(server.platform, 'vip', 'secret', 'classified-2');

		connection = client.connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
		const seen = [];
		unsubscribers.push(
			onReplay('vip', { since: 0, epoch: replay.currentEpoch('vip') }).subscribe((e) => {
				if (e) seen.push(e);
			})
		);

		await waitFor(() => seen.some((e) => e.event === 'denied'), 'denied event');
		replay.publish(server.platform, 'vip', 'secret', 'classified-3');
		await pause(60);
		expect(seen).toEqual([{ topic: 'vip', event: 'denied', data: { code: 'FORBIDDEN' } }]);
	});

	it('serves an admitted plugin-owned topic behind an async subscribe while denying outsiders and unheld observers', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const replay = createReplay({ size: 50 });
		const pluginHooks = markSideEffectHooks({
			async subscribe(ws, topic) {
				await pause(35);
				if (topic === '__rplug:member') trackedSubscribe(ws, topic);
			}
		}, ['subscribe']);

		server = await createTestServer({
			authorizeWireSubscribe: true,
			handler: {
				...pluginHooks,
				message(ws, ctx) {
					replay.hooks.message(ws, ctx);
				}
			}
		});

		replay.publish(server.platform, '__rplug:member', 'post', 'm1');
		replay.publish(server.platform, '__rplug:member', 'post', 'm2');
		replay.publish(server.platform, '__rplug:outsider', 'post', 'o1');
		replay.publish(server.platform, 'private:room', 'post', 'p1');

		// 1. Raw client sending subscribe + replay back-to-back for admitted plugin-owned topic.
		const memberRaw = await connectRaw();
		memberRaw.send({ type: 'subscribe', topic: '__rplug:member', ref: 1 });
		memberRaw.send({ type: 'replay', topic: '__rplug:member', since: 0, reqId: 11 });

		const subAck = await memberRaw.waitFor((f) => f?.type === 'subscribed' && f.topic === '__rplug:member', 3000);
		expect(subAck).not.toBeNull();
		const endFrame = await memberRaw.waitFor(
			(f) => f?.topic === '__replay:__rplug:member' && f.event === 'end' && f.data?.reqId === 11,
			3000
		);
		expect(endFrame).not.toBeNull();
		const memberParsed = memberRaw.frames.map((raw) => JSON.parse(raw));
		const replayed = memberParsed.filter((f) => f.topic === '__replay:__rplug:member' && f.event === 'msg');
		expect(replayed.map((f) => ({ reqId: f.data.reqId, data: f.data.data }))).toEqual([
			{ reqId: 11, data: 'm1' },
			{ reqId: 11, data: 'm2' }
		]);
		expect(memberParsed.some((f) => f.topic === '__replay:__rplug:member' && f.event === 'denied')).toBe(false);

		// 2. Bundled onReplay() right behind a wire subscribe for the same plugin-owned topic.
		connection = client.connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
		await client.ready();
		const seen = [];
		let pluginReplayEnded = false;
		unsubscribers.push(
			connection.on('__replay:__rplug:member').subscribe((e) => {
				if (e?.event === 'end') pluginReplayEnded = true;
			})
		);
		connection.send({ type: 'subscribe', topic: '__rplug:member', ref: 2 });
		unsubscribers.push(
			onReplay('__rplug:member', { since: 0, epoch: replay.currentEpoch('__rplug:member') }).subscribe((e) => {
				if (e) seen.push(e);
			})
		);
		await waitFor(() => pluginReplayEnded && seen.length === 2, 'plugin-owned onReplay');
		expect(seen.map((e) => e.data)).toEqual(['m1', 'm2']);
		replay.publish(server.platform, '__rplug:member', 'post', 'm3');
		await waitFor(() => seen.length === 3, 'plugin-owned live');
		expect(seen.map((e) => e.data)).toEqual(['m1', 'm2', 'm3']);

		// 3. Denied plugin-owned topic (subscribe + replay back-to-back) fails closed.
		const outsiderRaw = await connectRaw();
		outsiderRaw.send({ type: 'subscribe', topic: '__rplug:outsider', ref: 3 });
		outsiderRaw.send({ type: 'replay', topic: '__rplug:outsider', since: 0, reqId: 12 });
		const outsiderDenied = await outsiderRaw.waitFor(
			(f) => f?.topic === '__replay:__rplug:outsider' && f.event === 'denied' && f.data?.reqId === 12,
			3000
		);
		expect(outsiderDenied?.parsed.data).toEqual({ code: 'FORBIDDEN', reqId: 12 });
		const outsiderFrames = outsiderRaw.frames.map((raw) => JSON.parse(raw));
		expect(outsiderFrames.filter((f) => f.topic === '__replay:__rplug:outsider' && f.event === 'msg')).toEqual([]);

		// 4. Unheld observer (no subscribe landed) stays denied for both plugin-owned and private topics.
		const observerRaw = await connectRaw();
		observerRaw.send({ type: 'replay', topic: '__rplug:member', since: 0, reqId: 13 });
		observerRaw.send({ type: 'replay', topic: 'private:room', since: 0, reqId: 14 });
		const obsPlugDenied = await observerRaw.waitFor(
			(f) => f?.topic === '__replay:__rplug:member' && f.event === 'denied' && f.data?.reqId === 13,
			3000
		);
		const obsPrivDenied = await observerRaw.waitFor(
			(f) => f?.topic === '__replay:private:room' && f.event === 'denied' && f.data?.reqId === 14,
			3000
		);
		expect(obsPlugDenied?.parsed.data).toEqual({ code: 'FORBIDDEN', reqId: 13 });
		expect(obsPrivDenied?.parsed.data).toEqual({ code: 'FORBIDDEN', reqId: 14 });
		const obsFrames = observerRaw.frames.map((raw) => JSON.parse(raw));
		expect(obsFrames.filter((f) => f.event === 'msg')).toEqual([]);
	});

	it('keeps an unheld plugin-owned group denied even when authorizeWireSubscribe is off without joining', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const replay = createReplay({ size: 50 });
		const group = createGroup('secret-room');
		server = await createTestServer({
			handler: {
				...group.hooks,
				message(ws, ctx) {
					replay.hooks.message(ws, ctx);
				}
			}
		});

		replay.publish(server.platform, '__group:secret-room', 'chat', 'internal-1');

		const observerRaw = await connectRaw();
		observerRaw.send({ type: 'replay', topic: '__group:secret-room', since: 0, reqId: 21 });
		const denied = await observerRaw.waitFor(
			(f) => f?.topic === '__replay:__group:secret-room' && f.event === 'denied' && f.data?.reqId === 21,
			3000
		);
		expect(denied?.parsed.data).toEqual({ code: 'FORBIDDEN', reqId: 21 });
		expect(group.count()).toBe(0);
		expect(observerRaw.frames.map((raw) => JSON.parse(raw)).filter((f) => f.event === 'msg')).toEqual([]);
	});
});
