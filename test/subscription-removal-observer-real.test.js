// Real-socket coverage for observeSubscriptionRemovals and isSubscriptionSettled
// exported from svelte-adapter-uws/subscriptions across the testing, Vite, and
// built production surfaces.

import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GAME_FANOUT_CAP } from '../src/runtime/handler/game-ingress.js';
import {
	isSubscriptionSettled,
	observeSubscriptionRemovals,
	registerPrefixSubscribeGate,
	releaseSubscription,
	trackedSubscribe,
	trackedUnsubscribe
} from 'svelte-adapter-uws/subscriptions';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const WS_PLATFORM = Symbol.for('adapter-uws.ws.platform');
const WS_SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
const describeUWS = hasUWS ? describe : describe.skip;

async function waitUntil(predicate, label, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function bootSurface(surface) {
	let onOpen = null;
	const handler = {
		open(ws) { onOpen?.(ws); },
		close() {}
	};
	if (surface === 'testing') {
		const { createTestServer } = await import('../src/testing.js');
		const test = await createTestServer({ handler });
		return {
			wsUrl: test.wsUrl,
			state: null,
			async openSocket() {
				const opened = new Promise((resolve) => { onOpen = resolve; });
				const client = await connectRealClient(test.wsUrl);
				expect(await client.waitFor((frame) => frame?.type === 'welcome', 3000)).not.toBeNull();
				const ws = await opened;
				onOpen = null;
				return { client, ws, platform: ws.getUserData()[WS_PLATFORM] };
			},
			stop: () => test.close()
		};
	}
	if (surface === 'vite') {
		const { default: createPlugin } = await import('../src/vite.js');
		const httpServer = createServer();
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		await createPlugin({ allowedOrigins: '*', handler: '/removal-observer' }).configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return handler; }
		});
		const wsUrl = 'ws://127.0.0.1:' + httpServer.address().port + '/ws';
		return {
			wsUrl,
			state: null,
			async openSocket() {
				const opened = new Promise((resolve) => { onOpen = resolve; });
				const client = await connectRealClient(wsUrl);
				expect(await client.waitFor((frame) => frame?.type === 'welcome', 3000)).not.toBeNull();
				const ws = await opened;
				onOpen = null;
				return { client, ws, platform: ws.getUserData()[WS_PLATFORM] };
			},
			stop: () => new Promise((resolve) => httpServer.close(resolve))
		};
	}
	const runtime = await startRealRuntime({ variant: 'default' });
	const state = await import('./fixture/build/handler/state.js');
	return {
		wsUrl: runtime.wsUrl,
		state,
		async openSocket() {
			const before = new Set(state.wsConnections);
			const client = await connectRealClient(runtime.wsUrl);
			expect(await client.waitFor((frame) => frame?.type === 'welcome', 3000)).not.toBeNull();
			await waitUntil(() => [...state.wsConnections].some((ws) => !before.has(ws)), 'built connection');
			const ws = [...state.wsConnections].find((candidate) => !before.has(candidate));
			return { client, ws, platform: ws.getUserData()[WS_PLATFORM] };
		},
		stop: () => runtime.stop()
	};
}

for (const surface of ['testing', 'vite', 'built']) {
	describeUWS(`observeSubscriptionRemovals over real sockets on ${surface}`, () => {
		let server;
		const clients = [];

		beforeAll(async () => {
			server = await bootSurface(surface);
		}, 400000);

		afterAll(async () => {
			for (const client of clients) client.close();
			await server?.stop();
		});

		function summedSubscriptions() {
			if (!server.state) return 0;
			let total = 0;
			for (const ws of server.state.wsConnections) total += ws.getUserData()[WS_SUBSCRIPTIONS]?.size ?? 0;
			return total;
		}

		it('counts closed platform subscriptions and preserves live authorization denials', async () => {
			const { client, ws, platform } = await server.openSocket();
			clients.push(client);
			const prefix = '@closed-platform-' + surface + '/';
			const waitingTopic = prefix + 'pending';
			const lateTopic = prefix + 'late';
			let entered = false;
			let finish;
			const blocked = new Promise((resolve) => { finish = resolve; });
			registerPrefixSubscribeGate(prefix, async (_socket, topic) => {
				if (topic === waitingTopic) {
					entered = true;
					await blocked;
				}
				return topic === lateTopic;
			});
			const before = platform.closedWsAborts;
			expect(await platform.checkSubscribe(ws, lateTopic)).toBeNull();
			expect(await platform.subscribe(ws, 'close-contract:held')).toBeNull();
			expect(await platform.subscribe(ws, prefix + 'denied')).toBe('FORBIDDEN');
			expect(await platform.checkSubscribe(ws, prefix + 'denied')).toBe('FORBIDDEN');
			expect(platform.closedWsAborts).toBe(before);
			let closed = false;
			observeSubscriptionRemovals(ws, (topic) => { if (topic === null) closed = true; });
			const pending = platform.subscribe(ws, waitingTopic);
			try {
				await waitUntil(() => entered, 'prefix authorization');
				client.close();
				await waitUntil(() => closed, 'subscription close accounting');
			} finally {
				finish();
			}
			expect(await pending).toBeNull();
			expect(platform.closedWsAborts).toBe(before + 1);
			expect(await platform.subscribe(ws, 'close-contract:held')).toBeNull();
			expect(await platform.subscribe(ws, 'close-contract:late')).toBeNull();
			expect(platform.closedWsAborts).toBe(before + 3);
			expect(await platform.checkSubscribe(ws, lateTopic)).toBe('FORBIDDEN');
		});

		it.runIf(surface !== 'vite')('removes a live game fanout member on ordinary peer close', async () => {
			const { client, ws } = await server.openSocket();
			clients.push(client);
			let members = server.state?.gameFanoutSockets;
			expect(members?.has(ws) ?? false).toBe(false);

			// The testing mirror keeps its Set private. Observe only this socket's
			// insertion after connection setup, and restore the probe before close.
			const add = Set.prototype.add;
			const probe = members ? null : vi.spyOn(Set.prototype, 'add').mockImplementation(function (value) {
				if (value === ws) members = this;
				return add.call(this, value);
			});
			try {
				client.send({ type: 'hello', caps: [GAME_FANOUT_CAP] });
				await waitUntil(() => members?.has(ws), 'live game fanout membership');
			} finally {
				probe?.mockRestore();
			}

			const closed = once(client.ws, 'close');
			client.ws.close(1000);
			const [code] = await closed;
			expect(code).toBe(1000);
			await waitUntil(() => isSubscriptionSettled(ws), 'server close cleanup');
			expect(members.has(ws)).toBe(false);
		});

		it('delivers single topic removals, honors stop(), settles on close, and isolates throwing listeners', async () => {
			const baseTotal = server.state ? server.state.counters.totalSubscriptions : 0;
			const { client, ws, platform } = await server.openSocket();
			clients.push(client);

			expect(isSubscriptionSettled(ws)).toBe(false);

			const observed = [];
			const stoppable = [];
			const stopObserved = observeSubscriptionRemovals(ws, (removed) => {
				observed.push(removed);
			});
			const stopExtra = observeSubscriptionRemovals(ws, (removed) => {
				stoppable.push(removed);
			});
			expect(typeof stopObserved).toBe('function');
			expect(typeof stopExtra).toBe('function');

			// Subscribe through every path we will remove through.
			expect(await platform.subscribe(ws, 'obs:platform')).toBeNull();
			expect(trackedSubscribe(ws, 'obs:tracked')).toBe(true);
			expect(trackedSubscribe(ws, 'obs:release')).toBe(true);
			expect(trackedSubscribe(ws, 'obs:after-stop')).toBe(true);
			client.send({ type: 'subscribe', topic: 'obs:wire', ref: 1 });
			expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame?.topic === 'obs:wire', 3000)).not.toBeNull();

			if (server.state) {
				expect(server.state.counters.totalSubscriptions).toBe(baseTotal + 5);
				expect(server.state.counters.totalSubscriptions).toBe(summedSubscriptions());
			}

			// 1. platform.unsubscribe
			expect(platform.unsubscribe(ws, 'obs:platform')).toBe(true);
			expect(observed).toEqual(['obs:platform']);
			expect(stoppable).toEqual(['obs:platform']);

			// Calling stop() stops further notifications and is safe to repeat.
			stopExtra();
			stopExtra();

			// 2. trackedUnsubscribe
			expect(trackedUnsubscribe(ws, 'obs:tracked')).toBe(true);
			expect(observed).toEqual(['obs:platform', 'obs:tracked']);
			expect(stoppable).toEqual(['obs:platform']);

			// 3. releaseSubscription
			expect(releaseSubscription(ws, 'obs:release')).toBe(true);
			expect(observed).toEqual(['obs:platform', 'obs:tracked', 'obs:release']);

			// 4. wire unsubscribe
			client.send({ type: 'unsubscribe', topic: 'obs:wire' });
			await waitUntil(() => observed.includes('obs:wire'), 'wire unsubscribe removal');
			expect(observed).toEqual(['obs:platform', 'obs:tracked', 'obs:release', 'obs:wire']);

			// Leave one membership open plus one added before close, and attach a
			// throwing listener ahead of a sibling listener.
			expect(trackedSubscribe(ws, 'obs:close-held')).toBe(true);
			if (server.state) {
				expect(server.state.counters.totalSubscriptions).toBe(baseTotal + 2);
			}

			const throwingCalls = [];
			const siblingCalls = [];
			const stopThrowing = observeSubscriptionRemovals(ws, (removed) => {
				throwingCalls.push(removed);
				throw new Error('real-socket listener boom');
			});
			const stopSibling = observeSubscriptionRemovals(ws, (removed) => {
				siblingCalls.push({
					removed,
					settled: isSubscriptionSettled(ws),
					reobserve: observeSubscriptionRemovals(ws, () => {}),
					total: server.state ? server.state.counters.totalSubscriptions : null
				});
			});
			expect(typeof stopThrowing).toBe('function');
			expect(typeof stopSibling).toBe('function');

			// Single removal while throwing listener is attached still notifies sibling.
			expect(trackedUnsubscribe(ws, 'obs:after-stop')).toBe(true);
			expect(throwingCalls).toEqual(['obs:after-stop']);
			expect(siblingCalls).toEqual([{
				removed: 'obs:after-stop',
				settled: false,
				reobserve: expect.any(Function),
				total: server.state ? baseTotal + 1 : null
			}]);
			// Clean up the probe observer created inside siblingCalls.
			siblingCalls[0].reobserve();

			// Close the socket: close accounting must settle BEFORE listeners run,
			// the throwing listener must not prevent accounting release or sibling
			// notification, and null is delivered once.
			client.close();
			await waitUntil(
				() => siblingCalls.length === 2 && (!server.state || !server.state.wsConnections.has(ws)),
				'close removal notification'
			);

			expect(throwingCalls).toEqual(['obs:after-stop', null]);
			expect(siblingCalls[1]).toEqual({
				removed: null,
				settled: true,
				reobserve: null,
				total: server.state ? baseTotal : null
			});
			expect(observed).toEqual(['obs:platform', 'obs:tracked', 'obs:release', 'obs:wire', 'obs:after-stop', null]);
			expect(stoppable).toEqual(['obs:platform']);

			expect(isSubscriptionSettled(ws)).toBe(true);
			expect(observeSubscriptionRemovals(ws, () => {})).toBeNull();
			expect(() => stopObserved()).not.toThrow();
			expect(() => stopExtra()).not.toThrow();
			expect(() => stopThrowing()).not.toThrow();
			expect(() => stopSibling()).not.toThrow();

			if (server.state) {
				expect(server.state.counters.totalSubscriptions).toBe(baseTotal);
				expect(server.state.counters.totalSubscriptions).toBe(summedSubscriptions());
				expect(server.state.counters.totalSubscriptions).toBeGreaterThanOrEqual(0);
			}
		});
	});
}
