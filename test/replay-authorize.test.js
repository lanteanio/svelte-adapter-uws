import { describe, expect, it } from 'vitest';
import { authorizeReplay, createReplay } from 'svelte-adapter-uws/plugins/replay';
import { trackedSubscribe, trackedUnsubscribe } from 'svelte-adapter-uws/subscriptions';
import {
	accountClosedLogicalSubscriptions,
	beginPendingSubscribe,
	settlePendingSubscribe
} from '../src/runtime/utils/ws-symbols.js';
import { mockPlatform, mockWs } from './_helpers.js';

const SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
const REMOVAL_LISTENERS = Symbol.for('adapter-uws.subscription-removal-listeners');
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

	it('denies and never invokes the store when the pending subscribe it waits for is cancelled or denied', async () => {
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

	it('sends every frame through send while the membership holds and releases its observer', async () => {
		const { ws, subscriptions } = socket(['room']);
		const platform = mockPlatform();
		const answers = [];
		expect(await authorizeReplay(ws, 'room', platform, 30, async (reqId, send) => {
			await Promise.resolve();
			answers.push(send('msg', { reqId, seq: 1, event: 'a', data: 1 }));
			answers.push(send('msg', { reqId, seq: 2, event: 'b', data: 2 }));
			answers.push(send('end', { reqId }));
		})).toBeNull();
		expect(answers).toEqual([true, true, true]);
		expect(platform.sent).toEqual([
			{ ws, topic: '__replay:room', event: 'msg', data: { reqId: 30, seq: 1, event: 'a', data: 1 } },
			{ ws, topic: '__replay:room', event: 'msg', data: { reqId: 30, seq: 2, event: 'b', data: 2 } },
			{ ws, topic: '__replay:room', event: 'end', data: { reqId: 30 } }
		]);
		expect(Object.hasOwn(subscriptions, REMOVAL_LISTENERS)).toBe(false);
	});

	it('refuses history when an unsubscribe lands while the store read is in flight', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const entered = deferred();
		const read = deferred();
		const answers = [];
		const pending = authorizeReplay(ws, 'room', platform, 31, async (reqId, send) => {
			entered.resolve();
			await read.promise;
			answers.push(send('msg', { reqId, seq: 1, event: 'secret', data: 'history' }));
			answers.push(send('end', { reqId }));
		});

		await entered.promise;
		trackedUnsubscribe(ws, 'room');
		read.resolve();

		expect(await pending).toBe('FORBIDDEN');
		expect(answers).toEqual([false, false]);
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:room',
			event: 'denied',
			data: { code: 'FORBIDDEN', reqId: 31 }
		}]);
	});

	it('stops at the first frame that finds the membership gone and denies once', async () => {
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const entered = deferred();
		const nextPage = deferred();
		const answers = [];
		const pending = authorizeReplay(ws, 'room', platform, 'paged', async (reqId, send) => {
			answers.push(send('msg', { reqId, seq: 1, event: 'first', data: null }));
			entered.resolve();
			await nextPage.promise;
			answers.push(send('msg', { reqId, seq: 2, event: 'second', data: null }));
			answers.push(send('msg', { reqId, seq: 3, event: 'third', data: null }));
			answers.push(send('end', { reqId }));
		});

		await entered.promise;
		trackedUnsubscribe(ws, 'room');
		nextPage.resolve();

		expect(await pending).toBe('FORBIDDEN');
		expect(answers).toEqual([true, false, false, false]);
		expect(platform.sent.map(({ topic, event, data }) => ({ topic, event, data }))).toEqual([
			{ topic: '__replay:room', event: 'msg', data: { reqId: 'paged', seq: 1, event: 'first', data: null } },
			{ topic: '__replay:room', event: 'denied', data: { code: 'FORBIDDEN', reqId: 'paged' } }
		]);
	});

	it('keeps refusing when the membership ends and a new one begins during the read', async () => {
		const { ws, subscriptions } = socket(['room']);
		const platform = mockPlatform();
		const entered = deferred();
		const read = deferred();
		const answers = [];
		const pending = authorizeReplay(ws, 'room', platform, 32, async (reqId, send) => {
			entered.resolve();
			await read.promise;
			answers.push(send('msg', { reqId, seq: 1, event: 'secret', data: 'history' }));
		});

		await entered.promise;
		trackedUnsubscribe(ws, 'room');
		trackedSubscribe(ws, 'room');
		expect(subscriptions.has('room')).toBe(true);
		read.resolve();

		expect(await pending).toBe('FORBIDDEN');
		expect(answers).toEqual([false]);
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:room',
			event: 'denied',
			data: { code: 'FORBIDDEN', reqId: 32 }
		}]);
	});

	it('sends no history to a socket that closed during the read and resolves the denial', async () => {
		const { ws, subscriptions } = socket(['room']);
		const platform = mockPlatform();
		const entered = deferred();
		const read = deferred();
		const answers = [];
		const pending = authorizeReplay(ws, 'room', platform, 33, async (reqId, send) => {
			entered.resolve();
			await read.promise;
			answers.push(send('msg', { reqId, seq: 1, event: 'secret', data: 'history' }));
			answers.push(send('end', { reqId }));
		});

		await entered.promise;
		ws.close();
		accountClosedLogicalSubscriptions(subscriptions);
		read.resolve();

		expect(await pending).toBe('FORBIDDEN');
		expect(answers).toEqual([false, false]);
		expect(platform.sent.filter(({ event }) => event !== 'denied')).toEqual([]);
	});

	it('refuses history once the socket reports itself closed, before its close accounting has run', async () => {
		// A server-initiated close leaves a window between the socket reporting
		// itself closed and the close callback settling its subscriptions; no
		// removal is announced in it, so only the per-frame membership read
		// sees it.
		const { ws } = socket(['room']);
		const platform = mockPlatform();
		const entered = deferred();
		const read = deferred();
		const answers = [];
		const pending = authorizeReplay(ws, 'room', platform, 37, async (reqId, send) => {
			entered.resolve();
			await read.promise;
			answers.push(send('msg', { reqId, seq: 1, event: 'secret', data: 'history' }));
		});

		await entered.promise;
		ws.close();
		read.resolve();

		expect(await pending).toBe('FORBIDDEN');
		expect(answers).toEqual([false]);
		expect(platform.sent.filter(({ event }) => event !== 'denied')).toEqual([]);
	});

	it('gives a revoked unregistered system topic the code admission gives it unheld', async () => {
		const { ws } = socket(['__internal']);
		const platform = mockPlatform();
		const entered = deferred();
		const read = deferred();
		const pending = authorizeReplay(ws, '__internal', platform, 34, async (reqId, send) => {
			entered.resolve();
			await read.promise;
			send('msg', { reqId, seq: 1, event: 'secret', data: 'history' });
		});

		await entered.promise;
		trackedUnsubscribe(ws, '__internal');
		read.resolve();

		expect(await pending).toBe('INVALID_TOPIC');
		expect(platform.sent).toEqual([{
			ws,
			topic: '__replay:__internal',
			event: 'denied',
			data: { code: 'INVALID_TOPIC', reqId: 34 }
		}]);
	});

	it('throws when send is called after the store operation settled, and releases its observer on a store error', async () => {
		const { ws, subscriptions } = socket(['room']);
		const platform = mockPlatform();
		let kept;
		expect(await authorizeReplay(ws, 'room', platform, 35, (_reqId, send) => { kept = send; })).toBeNull();
		expect(() => kept('msg', { seq: 1 })).toThrow(new Error('replay: send called after the replay callback settled'));
		expect(platform.sent).toEqual([]);

		await expect(authorizeReplay(ws, 'room', platform, 36, async () => {
			throw new Error('store down');
		})).rejects.toThrow('store down');
		expect(Object.hasOwn(subscriptions, REMOVAL_LISTENERS)).toBe(false);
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
