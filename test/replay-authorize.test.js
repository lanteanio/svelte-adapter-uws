import { describe, expect, it } from 'vitest';
import { authorizeReplay, createReplay } from 'svelte-adapter-uws/plugins/replay';
import { trackedUnsubscribe } from 'svelte-adapter-uws/subscriptions';
import {
	accountClosedLogicalSubscriptions,
	beginPendingSubscribe,
	settlePendingSubscribe
} from '../src/runtime/utils/ws-symbols.js';
import { mockPlatform, mockWs } from './_helpers.js';

const SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function socket(topics = []) {
	const subscriptions = new Set(topics);
	const ws = mockWs({ [SUBSCRIPTIONS]: subscriptions });
	let closed = false;
	ws.getBufferedAmount = () => {
		if (closed) throw new Error('closed');
		return 0;
	};
	ws.close = () => { closed = true; };
	return { ws, subscriptions };
}

describe('authorizeReplay', () => {
	it('waits for an existing topic subscription before authorizing and invoking the store', async () => {
		const { ws, subscriptions } = socket();
		const token = beginPendingSubscribe(ws.getUserData(), 'room', false);
		const platform = mockPlatform();
		const order = [];
		platform.checkSubscribe = async (_ws, topic, options) => {
			order.push(['authorize', topic, options]);
			return null;
		};
		const pending = authorizeReplay(ws, 'room', platform, 9, (reqId) => {
			order.push(['store', reqId]);
		});

		await tick();
		expect(order).toEqual([]);
		subscriptions.add('room');
		settlePendingSubscribe(ws.getUserData(), 'room', token, true);

		expect(await pending).toBeNull();
		expect(order).toEqual([
			['authorize', 'room', { requireGrant: true }],
			['store', 9]
		]);
		expect(platform.sent).toEqual([]);
	});

	it('accepts the four-argument shorthand without an explicit reqId', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		let seen = 'unset';
		expect(await authorizeReplay(ws, 'room', platform, (reqId) => { seen = reqId; })).toBeNull();
		expect(seen).toBeUndefined();
	});

	it('throws TypeError when the callback argument is not a function', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		await expect(authorizeReplay(ws, 'room', platform, 1, /** @type {any} */ (null)))
			.rejects.toThrow(new TypeError('replay: callback must be a function'));
		await expect(authorizeReplay(ws, 'room', platform, /** @type {any} */ ('not-a-fn')))
			.rejects.toThrow(new TypeError('replay: callback must be a function'));
	});

	it('refuses invalid topic names without invoking the store or checkSubscribe', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		let storeCalls = 0;

		expect(await authorizeReplay(ws, '', platform, 1, () => { storeCalls++; })).toBe('INVALID_TOPIC');
		expect(await authorizeReplay(ws, '__replay:room', platform, 2, () => { storeCalls++; })).toBe('INVALID_TOPIC');
		expect(await authorizeReplay(ws, '__internal', platform, 3, () => { storeCalls++; })).toBe('INVALID_TOPIC');
		expect(storeCalls).toBe(0);
		expect(platform.checkSubscribeCalls).toEqual([]);
		expect(platform.sent).toEqual([
			{ ws, topic: '__replay:__replay:room', event: 'denied', data: { code: 'INVALID_TOPIC', reqId: 2 } },
			{ ws, topic: '__replay:__internal', event: 'denied', data: { code: 'INVALID_TOPIC', reqId: 3 } }
		]);
	});

	it('denies fail-closed when checkSubscribe throws and never invokes the store', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		let storeCalls = 0;
		platform.checkSubscribe = async () => { throw new Error('auth backend down'); };

		expect(await authorizeReplay(ws, 'room', platform, 5, () => { storeCalls++; })).toBe('FORBIDDEN');
		expect(storeCalls).toBe(0);
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:room',
			event: 'denied',
			data: { code: 'FORBIDDEN', reqId: 5 }
		}]);
	});

	it('does not invoke the store before a late authorization allow', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const authorization = deferred();
		const order = [];
		platform.checkSubscribe = () => {
			order.push('authorize');
			return authorization.promise;
		};
		const pending = authorizeReplay(ws, 'room', platform, 'request', () => {
			order.push('store');
		});

		await tick();
		expect(order).toEqual(['authorize']);
		authorization.resolve(null);
		expect(await pending).toBeNull();
		expect(order).toEqual(['authorize', 'store']);
	});

	it('preserves a late authorization denial and never invokes the store', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const authorization = deferred();
		let storeCalls = 0;
		platform.checkSubscribe = () => authorization.promise;
		const pending = authorizeReplay(ws, 'room', platform, 'request', () => { storeCalls++; });

		await tick();
		authorization.resolve('MEMBERSHIP_REQUIRED');
		expect(await pending).toBe('MEMBERSHIP_REQUIRED');
		expect(storeCalls).toBe(0);
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:room',
			event: 'denied',
			data: { code: 'MEMBERSHIP_REQUIRED', reqId: 'request' }
		}]);
	});

	it('denies and never invokes the store when a pending subscribe is cancelled or denied in phase 1', async () => {
		const { ws, subscriptions } = socket();
		const ud = ws.getUserData();
		const token = beginPendingSubscribe(ud, 'room', false);
		// Simulate an unconfirmed mid-await membership install that is unwound on revoke.
		subscriptions.add('room');
		const platform = mockPlatform();
		let storeCalls = 0;

		const pending = authorizeReplay(ws, 'room', platform, 10, () => { storeCalls++; });
		await tick();
		trackedUnsubscribe(ws, 'room');
		settlePendingSubscribe(ud, 'room', token, false);

		expect(await pending).toBe('FORBIDDEN');
		expect(storeCalls).toBe(0);
		expect(platform.checkSubscribeCalls).toEqual([]);
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:room',
			event: 'denied',
			data: { code: 'FORBIDDEN', reqId: 10 }
		}]);

		// Denial of a pending subscribe without prior membership also denies cleanly.
		const token2 = beginPendingSubscribe(ud, 'room2', false);
		const pending2 = authorizeReplay(ws, 'room2', platform, 11, () => { storeCalls++; });
		await tick();
		settlePendingSubscribe(ud, 'room2', token2, false);
		expect(await pending2).toBe('FORBIDDEN');
		expect(storeCalls).toBe(0);
	});

	it('cancels store admission when membership is withdrawn while authorization waits', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const authorization = deferred();
		let storeCalls = 0;
		platform.checkSubscribe = () => authorization.promise;
		const pending = authorizeReplay(ws, 'room', platform, 4, () => { storeCalls++; });

		await tick();
		trackedUnsubscribe(ws, 'room');
		authorization.resolve(null);

		expect(await pending).toBe('FORBIDDEN');
		expect(storeCalls).toBe(0);
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:room',
			event: 'denied',
			data: { code: 'FORBIDDEN', reqId: 4 }
		}]);
	});

	it('wakes on socket close while waiting for an existing subscription and never invokes the store', async () => {
		const { ws, subscriptions } = socket();
		const userData = ws.getUserData();
		const token = beginPendingSubscribe(userData, 'room', false);
		const platform = mockPlatform();
		let storeCalls = 0;
		const pending = authorizeReplay(ws, 'room', platform, 6, () => { storeCalls++; });

		await tick();
		expect(platform.checkSubscribeCalls).toEqual([]);
		ws.close();
		accountClosedLogicalSubscriptions(subscriptions);

		expect(await pending).toBe('FORBIDDEN');
		expect(storeCalls).toBe(0);
		expect(platform.checkSubscribeCalls).toEqual([]);
		settlePendingSubscribe(userData, 'room', token);
	});

	it('does not invoke the store after socket close during authorization', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const authorization = deferred();
		let storeCalls = 0;
		platform.checkSubscribe = () => authorization.promise;
		const pending = authorizeReplay(ws, 'room', platform, 7, () => { storeCalls++; });

		await tick();
		ws.close();
		authorization.resolve(null);

		expect(await pending).toBe('FORBIDDEN');
		expect(storeCalls).toBe(0);
	});

	it('propagates store errors without sending a denied frame and releases the inflight slot', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const boom = new Error('postgres connection lost');

		await expect(authorizeReplay(ws, 'room', platform, 12, async () => {
			throw boom;
		})).rejects.toThrow(boom);
		expect(platform.sent).toEqual([]);

		// Confirm the inflight slot was released by running 64 more concurrent replays.
		const gates = Array.from({ length: 64 }, () => deferred());
		const inflight = gates.map((g, i) => authorizeReplay(ws, 'room', platform, i, () => g.promise));
		for (const g of gates) g.resolve(undefined);
		expect(await Promise.all(inflight)).toEqual(Array(64).fill(null));
	});

	it('enforces the 64-slot per-connection inflight cap and recovers after completion or rejection', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const gates = Array.from({ length: 64 }, () => deferred());
		let storeCalls = 0;

		const inflight = gates.map((gate, index) => authorizeReplay(ws, 'room', platform, index, async () => {
			storeCalls++;
			await gate.promise;
		}));

		// Wait until all 64 enter the store callback.
		await tick();
		await tick();
		expect(storeCalls).toBe(64);

		// 65th concurrent request is rejected with RATE_LIMITED without calling the store.
		const overflow = await authorizeReplay(ws, 'room', platform, 'overflow', () => {
			storeCalls++;
		});
		expect(overflow).toBe('RATE_LIMITED');
		expect(storeCalls).toBe(64);
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:room',
			event: 'denied',
			data: { code: 'RATE_LIMITED', reqId: 'overflow' }
		}]);

		// Reject one and resolve the rest: slots release cleanly.
		gates[0].reject(new Error('transient store failure'));
		for (let i = 1; i < gates.length; i++) gates[i].resolve(undefined);
		const settled = await Promise.allSettled(inflight);
		expect(settled[0].status).toBe('rejected');
		expect(settled.slice(1).every((r) => r.status === 'fulfilled' && r.value === null)).toBe(true);

		expect(await authorizeReplay(ws, 'room', platform, 'recovered', () => { storeCalls++; })).toBeNull();
		expect(storeCalls).toBe(65);
	});

	it('passes only the bounded request id to an admitted external store', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		let received;
		const oversized = 'x'.repeat(257);
		expect(await authorizeReplay(ws, 'room', platform, oversized, (reqId) => { received = reqId; })).toBeNull();
		expect(received).toBeUndefined();
	});

	it('matches createReplay().handleReplay() admission outcomes side by side', async () => {
		const replay = createReplay();
		const cases = [
			{ topics: [], topic: 'secret', check: async () => null, expected: 'FORBIDDEN' },
			{ topics: ['room'], topic: 'room', check: async () => 'TENANT_DENIED', expected: 'TENANT_DENIED' },
			{ topics: ['room'], topic: '__replay:room', check: async () => null, expected: 'INVALID_TOPIC' },
			{ topics: ['room'], topic: '__internal', check: async () => null, expected: 'INVALID_TOPIC' },
			{ topics: ['room'], topic: 'room', check: async () => null, expected: null }
		];

		for (const c of cases) {
			const s1 = socket(c.topics);
			const s2 = socket(c.topics);
			const p1 = mockPlatform();
			const p2 = mockPlatform();
			p1.checkSubscribe = c.check;
			p2.checkSubscribe = c.check;

			const r1 = await replay.handleReplay(s1.ws, c.topic, 0, p1, 'cmp');
			let storeRan = false;
			const r2 = await authorizeReplay(s2.ws, c.topic, p2, 'cmp', () => { storeRan = true; });
			expect(r2).toBe(r1);
			expect(r2).toBe(c.expected);
			expect(storeRan).toBe(c.expected === null);
			if (c.expected !== null) {
				expect(p2.sent.map(({ topic, event, data }) => ({ topic, event, data })))
					.toEqual(p1.sent.map(({ topic, event, data }) => ({ topic, event, data })));
			}
		}
	});
});
