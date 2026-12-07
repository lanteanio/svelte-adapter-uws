import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { connectRealClient } from './helpers/real-runtime.js';
import {
	WS_COHORT_LEAVE,
	WS_PLATFORM,
	WS_PUBLISH_GRANT,
	WS_SUBSCRIPTIONS,
	accountClosedLogicalSubscriptions,
	addLogicalSubscription,
	beginPendingSubscribe,
	isSettledSubscriptionRegistry,
	isSubscriptionSettled,
	observeSubscriptionRemovals,
	registerDerivedTopicPrefix,
	releaseSubscription,
	removeLogicalSubscription,
	setSubscriptionAccountingHook,
	settleHeldSubscribe,
	tombstonePendingSubscribe,
	trackedSubscribe,
	trackedUnsubscribe,
	unwindRevokedMembership
} from '../src/runtime/utils/ws-symbols.js';
import * as publicSubscriptions from '../src/subscriptions.js';
import { checkTotalSubscriptions } from '../src/runtime/invariants.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

function fakeWs(ud) {
	const native = new Set();
	return {
		native,
		getUserData: () => ud,
		subscribe(topic) { native.add(topic); return true; },
		unsubscribe(topic) { native.delete(topic); return true; },
		isSubscribed: (topic) => native.has(topic),
		getTopics: () => [...native],
		getBufferedAmount: () => 0,
		getRemoteAddressAsText: () => new ArrayBuffer(0)
	};
}

describe('logical subscription accounting primitive', () => {
	let total = 0;

	afterEach(() => {
		setSubscriptionAccountingHook(null);
		total = 0;
	});

	// The sink is one Symbol.for slot on globalThis so every copy of the module
	// in a worker addresses the same counter. That also means an install
	// REPLACES whatever was there. Two handler copies in one worker each
	// register at module scope, the second takes every delta, and afterwards one
	// counter is frozen while the other is charged releases for memberships it
	// never added - which is what a total stuck under its summed bookkeeping,
	// and a total driven negative, look like from the outside. The install
	// reports the displacement so the condition has a name.
	it('reports a sink that displaces a different one, and stays quiet otherwise', () => {
		const first = (delta) => { total += delta; };
		const second = (delta) => { total += delta; };

		expect(setSubscriptionAccountingHook(first), 'installing into an empty slot is not a displacement').toBe(false);
		expect(setSubscriptionAccountingHook(first), 'reinstalling the same sink is idempotent').toBe(false);
		expect(setSubscriptionAccountingHook(second), 'a different sink took the slot and nothing said so').toBe(true);

		// Clearing is how a caller releases the slot, and the install that follows
		// it is a first install rather than a takeover.
		expect(setSubscriptionAccountingHook(null), 'clearing is not a displacement').toBe(false);
		expect(setSubscriptionAccountingHook(first), 'installing after a clear is not a displacement').toBe(false);
	});

	it('sends every delta to the sink that displaced the earlier one', () => {
		// The half that matters downstream: after a takeover the FIRST counter
		// stops moving entirely. A displaced counter that kept receiving deltas
		// would be harmless; one that goes silent is what strands a total.
		let displacedTotal = 0;
		let activeTotal = 0;
		setSubscriptionAccountingHook((delta) => { displacedTotal += delta; });
		setSubscriptionAccountingHook((delta) => { activeTotal += delta; });

		const subscriptions = new Set();
		addLogicalSubscription(subscriptions, 'room');
		addLogicalSubscription(subscriptions, 'other');
		removeLogicalSubscription(subscriptions, 'room');

		expect(displacedTotal, 'the displaced sink kept receiving deltas').toBe(0);
		expect(activeTotal).toBe(1);
	});

	it('charges mixed wire/platform/tracked adds and duplicate removals exactly once', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		const ud = { [WS_SUBSCRIPTIONS]: subscriptions };
		const ws = fakeWs(ud);

		// The production wire and platform landings use this primitive. A plugin
		// tracked join racing either lane sees the same Set and contributes zero.
		expect(addLogicalSubscription(subscriptions, 'room')).toBe(true);
		expect(addLogicalSubscription(subscriptions, 'room')).toBe(false);
		expect(trackedSubscribe(ws, 'room')).toBe(true);
		expect(total).toBe(1);
		expect(checkTotalSubscriptions({
			totalSubscriptions: total,
			connections: [{ subscribed: ['room'], bookkeeping: ['room'] }]
		})).toBeNull();

		expect(removeLogicalSubscription(subscriptions, 'room')).toBe(true);
		expect(removeLogicalSubscription(subscriptions, 'room')).toBe(false);
		expect(trackedUnsubscribe(ws, 'room')).toBe(true);
		expect(total).toBe(0);
		expect(total).toBeGreaterThanOrEqual(0);
	});

	it('balances a revoked async hook membership and its cursor/presence-style derived tap', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const prefix = '__rt941-derived:';
		registerDerivedTopicPrefix(prefix);
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		const ws = fakeWs(ud);
		const token = beginPendingSubscribe(ud, 'room', false);

		// A groups/presence/cursor hook can install membership while its outer
		// wire/platform authorization await is parked.
		expect(trackedSubscribe(ws, 'room')).toBe(true);
		expect(trackedSubscribe(ws, prefix + 'room')).toBe(true);
		expect(total).toBe(2);
		expect(tombstonePendingSubscribe(ud, 'room')).toBe(true);
		expect(settleHeldSubscribe(ud, 'room', token)).toBe('deny-unwind');
		unwindRevokedMembership(ws, 'room');

		expect(ud[WS_SUBSCRIPTIONS]).toEqual(new Set());
		expect(total).toBe(0);
		// Repeated cleanup is idempotent and cannot push accounting negative.
		unwindRevokedMembership(ws, 'room');
		expect(total).toBe(0);
	});

	it('charges every still-live membership once on close', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		addLogicalSubscription(subscriptions, 'wire');
		addLogicalSubscription(subscriptions, 'platform');
		addLogicalSubscription(subscriptions, 'tracked');
		expect(total).toBe(3);
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(3);
		expect(total).toBe(0);
	});

	it('settles the registry once, so a repeated close releases nothing', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		addLogicalSubscription(subscriptions, 'one');
		addLogicalSubscription(subscriptions, 'two');
		expect(total).toBe(2);

		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(2);
		expect(total).toBe(0);
		// The Set stays populated on purpose - it is the snapshot the app's close
		// hook was handed - so a second call must not read those two entries as
		// two more live memberships to release.
		expect(subscriptions.size).toBe(2);
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(0);
		expect(total).toBe(0);
	});

	it('charges neither a release nor a subscribe that lands after close', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		addLogicalSubscription(subscriptions, 'room');
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(total).toBe(0);

		// Both directions: a late leave must not push the counter below the truth,
		// and a late join must not raise it for a connection that is already gone.
		expect(removeLogicalSubscription(subscriptions, 'room')).toBe(true);
		expect(total).toBe(0);
		expect(addLogicalSubscription(subscriptions, 'room')).toBe(true);
		expect(total).toBe(0);
	});

	it('releases nothing, and does not throw, on a corrupted subscription slot', () => {
		// The close path calls this from a `finally`. A throw here would escape the
		// close callback and abandon the rest of the connection's teardown, so a
		// slot that is not a Set has to be answered rather than raised on - the
		// shape guards on the subscribe/unsubscribe paths are what report it.
		setSubscriptionAccountingHook((delta) => { total += delta; });
		for (const corrupt of [undefined, null, 'room', 7, { size: 3 }, ['room']]) {
			expect(() => accountClosedLogicalSubscriptions(/** @type {any} */ (corrupt))).not.toThrow();
			expect(accountClosedLogicalSubscriptions(/** @type {any} */ (corrupt))).toBe(0);
		}
		expect(total).toBe(0);
	});

	it('keeps charging a live registry that merely emptied itself', () => {
		// The tombstone must key on the close having run, NOT on the Set being
		// empty: a connection that unsubscribes from everything and then subscribes
		// again is still live, and every one of those deltas must still be charged.
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		addLogicalSubscription(subscriptions, 'room');
		expect(removeLogicalSubscription(subscriptions, 'room')).toBe(true);
		expect(subscriptions.size).toBe(0);
		expect(total).toBe(0);
		addLogicalSubscription(subscriptions, 'room');
		expect(total).toBe(1);
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(total).toBe(0);
	});

	it('keeps the existing auditor mismatch and negative diagnostics intact', () => {
		expect(checkTotalSubscriptions({
			totalSubscriptions: 2,
			connections: [{ subscribed: ['one'], bookkeeping: ['one'] }]
		})).toEqual({
			category: 'subs.total-mismatch',
			// `connections` rides along so a reader can tell a membership charged
			// twice from a closed connection still being summed; `settled` is absent
			// because this snapshot carries no count for it.
			context: { totalSubscriptions: 2, summed: 1, connections: 1 }
		});
		expect(checkTotalSubscriptions({ totalSubscriptions: -1, connections: [] })).toEqual({
			category: 'subs.total-negative',
			context: { totalSubscriptions: -1 }
		});
	});

	it('contains a throwing removal listener during close accounting, still releasing memberships and notifying siblings', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		const ud = { [WS_SUBSCRIPTIONS]: subscriptions };
		const ws = fakeWs(ud);

		expect(trackedSubscribe(ws, 'alpha')).toBe(true);
		expect(trackedSubscribe(ws, 'beta')).toBe(true);
		expect(total).toBe(2);
		expect(isSubscriptionSettled(ws)).toBe(false);

		const firstCalls = [];
		const siblingCalls = [];
		const stopFirst = observeSubscriptionRemovals(ws, (removed) => {
			firstCalls.push({ removed, totalAtCallback: total, settled: isSubscriptionSettled(ws) });
			throw new Error('close listener boom');
		});
		const stopSibling = observeSubscriptionRemovals(ws, (removed) => {
			siblingCalls.push({ removed, totalAtCallback: total, settled: isSubscriptionSettled(ws) });
		});
		expect(typeof stopFirst).toBe('function');
		expect(typeof stopSibling).toBe('function');

		let released = -1;
		expect(() => { released = accountClosedLogicalSubscriptions(subscriptions); }).not.toThrow();
		expect(released).toBe(2);
		expect(total).toBe(0);
		expect(isSubscriptionSettled(ws)).toBe(true);
		// Accounting ran and settled BEFORE either listener was invoked.
		expect(firstCalls).toEqual([{ removed: null, totalAtCallback: 0, settled: true }]);
		expect(siblingCalls).toEqual([{ removed: null, totalAtCallback: 0, settled: true }]);

		// Repeated close and late stop calls are clean no-ops.
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(0);
		expect(() => stopFirst()).not.toThrow();
		expect(() => stopSibling()).not.toThrow();
		expect(firstCalls).toHaveLength(1);
		expect(siblingCalls).toHaveLength(1);
	});

	it('contains a throwing removal listener during single-topic removal without aborting accounting, siblings, or cleanup', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const cohortLeaves = [];
		const subscriptions = new Set();
		const ud = {
			[WS_SUBSCRIPTIONS]: subscriptions,
			[WS_PLATFORM]: {
				[WS_COHORT_LEAVE]: (_ws, _ud, topic) => { cohortLeaves.push(topic); }
			}
		};
		const ws = fakeWs(ud);

		expect(addLogicalSubscription(subscriptions, 'one')).toBe(true);
		expect(trackedSubscribe(ws, 'two')).toBe(true);
		ud[WS_PUBLISH_GRANT] = 'two';
		expect(total).toBe(2);

		const siblingTopics = [];
		observeSubscriptionRemovals(ws, () => {
			throw new Error('single removal boom');
		});
		observeSubscriptionRemovals(ws, (topic) => {
			siblingTopics.push({ topic, totalAtCallback: total });
		});

		expect(() => removeLogicalSubscription(subscriptions, 'one')).not.toThrow();
		expect(total).toBe(1);
		expect(siblingTopics).toEqual([{ topic: 'one', totalAtCallback: 1 }]);

		expect(() => trackedUnsubscribe(ws, 'two')).not.toThrow();
		expect(total).toBe(0);
		expect(siblingTopics).toEqual([
			{ topic: 'one', totalAtCallback: 1 },
			{ topic: 'two', totalAtCallback: 0 }
		]);
		expect(ud[WS_PUBLISH_GRANT]).toBeUndefined();
		expect(cohortLeaves).toEqual(['two']);
	});

	it('validates listeners, settles closed handles, and keeps stop idempotent through the public subscriptions entry', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		const ud = { [WS_SUBSCRIPTIONS]: subscriptions };
		let closed = false;
		const ws = {
			...fakeWs(ud),
			getBufferedAmount() {
				if (closed) throw new Error('closed');
				return 0;
			}
		};

		expect(publicSubscriptions.observeSubscriptionRemovals).toBe(observeSubscriptionRemovals);
		expect(publicSubscriptions.isSubscriptionSettled).toBe(isSubscriptionSettled);

		for (const bad of [null, undefined, 'fn', 42, {}]) {
			expect(() => publicSubscriptions.observeSubscriptionRemovals(ws, /** @type {any} */ (bad))).toThrow(TypeError);
		}

		expect(publicSubscriptions.isSubscriptionSettled(null)).toBe(true);
		expect(publicSubscriptions.isSubscriptionSettled(undefined)).toBe(true);
		expect(publicSubscriptions.isSubscriptionSettled({})).toBe(true);
		expect(publicSubscriptions.isSubscriptionSettled({ getUserData() { throw new Error('freed'); } })).toBe(true);
		expect(publicSubscriptions.isSubscriptionSettled({ getUserData: () => ({}) })).toBe(false);
		expect(publicSubscriptions.isSubscriptionSettled(ws)).toBe(false);

		expect(publicSubscriptions.observeSubscriptionRemovals(null, () => {})).toBeNull();
		expect(publicSubscriptions.observeSubscriptionRemovals({}, () => {})).toBeNull();
		expect(publicSubscriptions.observeSubscriptionRemovals({ getUserData() { throw new Error('freed'); } }, () => {})).toBeNull();
		expect(publicSubscriptions.observeSubscriptionRemovals({ getUserData: () => ({}) }, () => {})).toBeNull();

		const seenA = [];
		const seenB = [];
		const stopA = publicSubscriptions.observeSubscriptionRemovals(ws, (topic) => { seenA.push(topic); });
		expect(typeof stopA).toBe('function');

		expect(trackedSubscribe(ws, 'a')).toBe(true);
		expect(trackedSubscribe(ws, 'b')).toBe(true);
		expect(trackedSubscribe(ws, 'c')).toBe(true);

		// Removing an unheld topic delivers nothing.
		expect(removeLogicalSubscription(subscriptions, 'absent')).toBe(false);
		expect(seenA).toEqual([]);

		expect(releaseSubscription(ws, 'a')).toBe(true);
		expect(seenA).toEqual(['a']);

		// Stopping A detaches the empty listener Set; attaching B installs a fresh
		// Set; repeating stopA must not clobber B.
		stopA();
		const stopB = publicSubscriptions.observeSubscriptionRemovals(ws, (topic) => { seenB.push(topic); });
		expect(typeof stopB).toBe('function');
		stopA();

		unwindRevokedMembership(ws, 'b');
		expect(seenA).toEqual(['a']);
		expect(seenB).toEqual(['b']);

		// Socket reporting closed refuses new observers and reads as settled.
		closed = true;
		expect(publicSubscriptions.isSubscriptionSettled(ws)).toBe(true);
		expect(publicSubscriptions.observeSubscriptionRemovals(ws, () => {})).toBeNull();

		closed = false;
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(total).toBe(0);
		expect(seenB).toEqual(['b', null]);
		expect(publicSubscriptions.isSubscriptionSettled(ws)).toBe(true);
		expect(publicSubscriptions.observeSubscriptionRemovals(ws, () => {})).toBeNull();
		expect(() => stopB()).not.toThrow();

		// Listener validation precedes socket inspection even on null or settled handles.
		expect(() => publicSubscriptions.observeSubscriptionRemovals(null, /** @type {any} */ ('bad'))).toThrow(TypeError);
		expect(() => publicSubscriptions.observeSubscriptionRemovals(ws, /** @type {any} */ (123))).toThrow(TypeError);

		// Tampered non-Set registry slots return null/false; throwing getters return null/true.
		for (const tampered of [{}, 'bad']) {
			const tamperedWs = fakeWs({ [WS_SUBSCRIPTIONS]: tampered });
			expect(publicSubscriptions.observeSubscriptionRemovals(tamperedWs, () => {})).toBeNull();
			expect(publicSubscriptions.isSubscriptionSettled(tamperedWs)).toBe(false);
		}
		const throwingGetterWs = Object.defineProperty({}, 'getUserData', {
			get() { throw new Error('getter boom'); }
		});
		const throwingSlotUd = Object.defineProperty({}, WS_SUBSCRIPTIONS, {
			get() { throw new Error('slot boom'); }
		});
		const throwingSlotWs = fakeWs(throwingSlotUd);
		expect(publicSubscriptions.observeSubscriptionRemovals(throwingGetterWs, () => {})).toBeNull();
		expect(publicSubscriptions.isSubscriptionSettled(throwingGetterWs)).toBe(true);
		expect(publicSubscriptions.observeSubscriptionRemovals(throwingSlotWs, () => {})).toBeNull();
		expect(publicSubscriptions.isSubscriptionSettled(throwingSlotWs)).toBe(true);
	});

	it('keeps duplicate and re-registered listener handles independent while a sibling keeps the Set alive', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subscriptions });
		expect(trackedSubscribe(ws, 't1')).toBe(true);
		expect(trackedSubscribe(ws, 't2')).toBe(true);
		expect(trackedSubscribe(ws, 't3')).toBe(true);

		const siblingSeen = [];
		const sharedSeen = [];
		const sharedListener = (topic) => { sharedSeen.push(topic); };

		// Sibling keeps the underlying listener Set alive across stop1 + re-register.
		const stopSibling = observeSubscriptionRemovals(ws, (topic) => { siblingSeen.push(topic); });
		const stop1 = observeSubscriptionRemovals(ws, sharedListener);
		stop1();
		const stop2 = observeSubscriptionRemovals(ws, sharedListener);
		// Repeating stop1 must be a one-shot no-op and must not detach stop2.
		stop1();

		expect(trackedUnsubscribe(ws, 't1')).toBe(true);
		expect(sharedSeen).toEqual(['t1']);
		expect(siblingSeen).toEqual(['t1']);

		// Two concurrent registrations of the same listener run independently.
		const stop3 = observeSubscriptionRemovals(ws, sharedListener);
		expect(trackedUnsubscribe(ws, 't2')).toBe(true);
		expect(sharedSeen).toEqual(['t1', 't2', 't2']);

		// Stopping one concurrent handle leaves the other active.
		stop2();
		expect(trackedUnsubscribe(ws, 't3')).toBe(true);
		expect(sharedSeen).toEqual(['t1', 't2', 't2', 't3']);

		stop3();
		stopSibling();
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(0);
		expect(total).toBe(0);
	});

	it('skips a sibling listener stopped reentrantly during single removal or close', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });

		// Single-topic removal reentrant stop.
		const subs1 = new Set();
		const ws1 = fakeWs({ [WS_SUBSCRIPTIONS]: subs1 });
		expect(trackedSubscribe(ws1, 'room')).toBe(true);
		const seen1 = [];
		let stopB1 = null;
		observeSubscriptionRemovals(ws1, (topic) => {
			seen1.push('A:' + topic);
			stopB1?.();
		});
		stopB1 = observeSubscriptionRemovals(ws1, (topic) => {
			seen1.push('B:' + topic);
		});
		expect(trackedUnsubscribe(ws1, 'room')).toBe(true);
		expect(seen1).toEqual(['A:room']);
		expect(accountClosedLogicalSubscriptions(subs1)).toBe(0);

		// Close reentrant stop.
		const subs2 = new Set();
		const ws2 = fakeWs({ [WS_SUBSCRIPTIONS]: subs2 });
		expect(trackedSubscribe(ws2, 'held')).toBe(true);
		const seen2 = [];
		let stopB2 = null;
		observeSubscriptionRemovals(ws2, (topic) => {
			seen2.push('A:' + String(topic));
			stopB2?.();
		});
		stopB2 = observeSubscriptionRemovals(ws2, (topic) => {
			seen2.push('B:' + String(topic));
		});
		expect(accountClosedLogicalSubscriptions(subs2)).toBe(1);
		expect(total).toBe(0);
		expect(seen2).toEqual(['A:null']);
	});

	it('defines the removal-listener slot past an Object.prototype accessor', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const sym = Symbol.for('adapter-uws.subscription-removal-listeners');
		const stolen = [];
		const decoy = new Set();
		Object.defineProperty(Object.prototype, sym, {
			get() { return decoy; },
			set(value) { stolen.push(value); },
			configurable: true
		});
		try {
			const subscriptions = new Set();
			const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subscriptions });
			const seen = [];
			const stop = observeSubscriptionRemovals(ws, (topic) => { seen.push(topic); });
			expect(typeof stop).toBe('function');
			expect(stolen).toEqual([]);
			expect(decoy.size).toBe(0);

			expect(trackedSubscribe(ws, 'room')).toBe(true);
			expect(trackedSubscribe(ws, 'held')).toBe(true);
			expect(trackedUnsubscribe(ws, 'room')).toBe(true);
			expect(seen).toEqual(['room']);
			expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
			expect(seen).toEqual(['room', null]);
			expect(total).toBe(0);
			stop();
		} finally {
			delete /** @type {any} */ (Object.prototype)[sym];
		}
	});
});

describe('production-built subscription accounting wiring', () => {
	const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
	let state;
	let productionPlatform;
	let productionSymbols;

	beforeAll(async () => {
		expect(buildFixtureOnce('default'), 'default fixture failed to build').toBe(true);
		// Importing the real generated handler installs the accounting hook. The
		// three modules below are the files the production build itself imports.
		await import(pathToFileURL(join(fixtureDir, 'build', 'handler.js')).href);
		state = await import(pathToFileURL(join(fixtureDir, 'build', 'handler', 'state.js')).href);
		({ platform: productionPlatform } = await import(pathToFileURL(join(fixtureDir, 'build', 'handler', 'platform.js')).href));
		productionSymbols = await import(pathToFileURL(join(fixtureDir, 'build', 'utils', 'ws-symbols.js')).href);
	}, 180000);

	it.each(['testing', 'vite'])('keeps real %s memberships out of the loaded production sink', async (surface) => {
		const baseline = state.counters.totalSubscriptions;
		let socket;
		let closed;
		const onClosed = new Promise(resolve => { closed = resolve; });
		const handler = { open(ws) { socket = ws; }, close() { closed(); } };
		let server;
		if (surface === 'testing') {
			const { createTestServer } = await import('../src/testing.js');
			const test = await createTestServer({ handler });
			server = { wsUrl: test.wsUrl, stop: () => test.close() };
		} else {
			const { default: createPlugin } = await import('../src/vite.js');
			const httpServer = createServer();
			await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
			await createPlugin({ allowedOrigins: '*', handler: '/accounting' }).configureServer({
				httpServer, middlewares: { stack: [], use() {} },
				config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
				async ssrLoadModule() { return handler; }
			});
			server = { wsUrl: 'ws://127.0.0.1:' + httpServer.address().port + '/ws', stop: () => new Promise(resolve => httpServer.close(resolve)) };
		}
		const client = await connectRealClient(server.wsUrl);
		try {
			expect(await client.waitFor(frame => frame.type === 'welcome')).not.toBeNull();
			expect(trackedSubscribe(socket, 'tracked-release')).toBe(true);
			expect(state.counters.totalSubscriptions).toBe(baseline);
			expect(releaseSubscription(socket, 'tracked-release')).toBe(true);
			expect(releaseSubscription(socket, 'tracked-release')).toBe(false);
			expect(state.counters.totalSubscriptions).toBe(baseline);
			const platform = socket.getUserData()[WS_PLATFORM];
			expect(await platform.subscribe(socket, 'platform-leave')).toBeNull();
			expect(state.counters.totalSubscriptions).toBe(baseline);
			trackedUnsubscribe(socket, 'platform-leave');
			expect(state.counters.totalSubscriptions).toBe(baseline);
			client.send({ type: 'subscribe-batch', topics: ['wire-one', 'wire-two'], ref: 1 });
			expect(await client.waitFor(frame => frame.type === 'subscribed' && frame.topic === 'wire-two')).not.toBeNull();
			expect(state.counters.totalSubscriptions).toBe(baseline);
			platform.unsubscribe(socket, 'wire-one');
			expect(releaseSubscription(socket, 'wire-two')).toBe(true);
			expect(state.counters.totalSubscriptions).toBe(baseline);
			expect(trackedSubscribe(socket, 'tracked-close')).toBe(true);
			expect(trackedSubscribe(socket, 'tracked-close')).toBe(true);
			expect(publicSubscriptions.attemptTrackedSubscribe(socket, 'tracked-fresh')).toEqual({ ok: true });
			expect(socket.getUserData()[WS_SUBSCRIPTIONS].has('tracked-fresh')).toBe(true);
			expect(publicSubscriptions.attemptTrackedSubscribe(socket, 'tracked-close')).toEqual({ ok: true });
			expect(publicSubscriptions.attemptTrackedSubscribe(socket, '')).toEqual({ ok: false, reason: 'invalid-topic' });
			const registry = socket.getUserData()[WS_SUBSCRIPTIONS];
			const realSizeDesc = Object.getOwnPropertyDescriptor(registry, 'size');
			Object.defineProperty(registry, 'size', { value: 65536, configurable: true });
			try {
				expect(publicSubscriptions.attemptTrackedSubscribe(socket, 'cap-refused')).toEqual({ ok: false, reason: 'subscription-cap' });
				expect(publicSubscriptions.attemptTrackedSubscribe(socket, 'tracked-fresh')).toEqual({ ok: true });
				expect(registry.has('cap-refused')).toBe(false);
			} finally {
				if (realSizeDesc) Object.defineProperty(registry, 'size', realSizeDesc);
				else delete registry.size;
			}
			expect(state.counters.totalSubscriptions).toBe(baseline);
			expect(isSettledSubscriptionRegistry(registry)).toBe(false);
			if (surface === 'vite') {
				socket.end(1000, 'closing');
				expect(publicSubscriptions.attemptTrackedSubscribe(socket, 'during-close')).toEqual({ ok: false, reason: 'closed' });
				Object.defineProperty(registry, 'size', { value: 65536, configurable: true });
				try {
					expect(publicSubscriptions.attemptTrackedSubscribe(socket, 'during-close-at-cap')).toEqual({ ok: false, reason: 'closed' });
				} finally {
					delete registry.size;
				}
			} else {
				client.close();
			}
			await onClosed;
			expect(state.counters.totalSubscriptions).toBe(baseline);
			expect(isSettledSubscriptionRegistry(registry)).toBe(true);
			expect(publicSubscriptions.attemptTrackedSubscribe(socket, 'after-close')).toEqual({ ok: false, reason: 'closed' });
			expect(state.counters.totalSubscriptions).toBe(baseline);
			if (surface === 'vite') {
				expect(releaseSubscription(socket, 'tracked-close')).toBe(false);
				expect(state.counters.totalSubscriptions).toBe(baseline);
			}
		} finally {
			client.close();
			await server.stop();
		}
	});

	it('keeps platform, wire-primitive, tracked, unsubscribe, and close deltas balanced', async () => {
		const baseline = state.counters.totalSubscriptions;
		const subscriptions = new Set();
		const ud = {
			[productionSymbols.WS_SUBSCRIPTIONS]: subscriptions,
			[productionSymbols.WS_PLATFORM]: productionPlatform
		};
		const ws = fakeWs(ud);

		expect(await productionPlatform.subscribe(ws, 'platform-room')).toBeNull();
		expect(await productionPlatform.subscribe(ws, 'platform-room')).toBeNull();
		expect(state.counters.totalSubscriptions).toBe(baseline + 1);

		expect(productionSymbols.addLogicalSubscription(subscriptions, 'wire-room')).toBe(true);
		expect(productionSymbols.trackedSubscribe(ws, 'wire-room')).toBe(true);
		expect(productionSymbols.trackedSubscribe(ws, 'tracked-room')).toBe(true);
		expect(productionSymbols.trackedSubscribe(ws, 'tracked-room')).toBe(true);
		expect(state.counters.totalSubscriptions).toBe(baseline + 3);

		expect(productionPlatform.unsubscribe(ws, 'platform-room')).toBe(true);
		expect(productionPlatform.unsubscribe(ws, 'platform-room')).toBe(false);
		expect(productionSymbols.removeLogicalSubscription(subscriptions, 'wire-room')).toBe(true);
		expect(productionSymbols.trackedUnsubscribe(ws, 'wire-room')).toBe(true);
		expect(state.counters.totalSubscriptions).toBe(baseline + 1);

		expect(productionSymbols.accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(state.counters.totalSubscriptions).toBe(baseline);
		expect(state.counters.totalSubscriptions).toBeGreaterThanOrEqual(0);
	});

	it('does not charge a membership twice when a release lands after close accounting', () => {
		// The close path charges every still-live membership once. A release that
		// lands after it - a plugin leave parked in an await, a revocation that
		// resumes once the socket is already gone - must find nothing left to
		// charge. Charging again drives the per-worker counter below the truth,
		// and once it is below the truth every later audit reports either a
		// negative total or a summed/total mismatch that no membership explains.
		const baseline = state.counters.totalSubscriptions;
		const subscriptions = new Set();
		const ud = {
			[productionSymbols.WS_SUBSCRIPTIONS]: subscriptions,
			[productionSymbols.WS_PLATFORM]: productionPlatform
		};
		const ws = fakeWs(ud);

		expect(productionSymbols.trackedSubscribe(ws, 'room')).toBe(true);
		expect(state.counters.totalSubscriptions).toBe(baseline + 1);

		expect(productionSymbols.accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(state.counters.totalSubscriptions).toBe(baseline);

		productionPlatform.unsubscribe(ws, 'room');
		expect(state.counters.totalSubscriptions).toBe(baseline);

		// Same question for the tracked plugin lane, which is the one presence and
		// cursor actually use.
		productionSymbols.trackedUnsubscribe(ws, 'room');
		expect(state.counters.totalSubscriptions).toBe(baseline);
	});

	it('settles across SEPARATE module copies, which is how production loads it', () => {
		// The real cross-bundle probe, not a simulation of one: the imports at the
		// top of this file are `src/runtime/utils/ws-symbols.js` and the ones under
		// `productionSymbols` are the BUILT copy the fixture bundled. Two distinct
		// module instances of the same file, which is exactly what the bundler
		// hands a plugin package and the runtime.
		//
		// Every copy mutates the SAME connection Set (WS_SUBSCRIPTIONS is a
		// Symbol.for), so a settle mark kept in one copy's module binding is
		// invisible to the others: the runtime's close settles in its copy, and a
		// plugin's late leave, reading a different copy, finds no mark and charges
		// the membership a second time. That is the original defect surviving in
		// the one configuration that matters.
		expect(productionSymbols.addLogicalSubscription).not.toBe(addLogicalSubscription);

		const baseline = state.counters.totalSubscriptions;
		const subscriptions = new Set();
		const ud = {
			[productionSymbols.WS_SUBSCRIPTIONS]: subscriptions,
			[productionSymbols.WS_PLATFORM]: productionPlatform
		};
		const ws = fakeWs(ud);

		// Runtime copy: subscribe, then close.
		expect(productionSymbols.trackedSubscribe(ws, 'room')).toBe(true);
		expect(state.counters.totalSubscriptions).toBe(baseline + 1);
		expect(productionSymbols.accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(state.counters.totalSubscriptions).toBe(baseline);

		// Plugin copy: the late leave. Both copies charge the same worker counter
		// through the global accounting hook, so this is a real charge if the
		// settle did not cross the boundary.
		expect(removeLogicalSubscription(subscriptions, 'room')).toBe(true);
		expect(state.counters.totalSubscriptions).toBe(baseline);

		// And the close itself is settled for both copies, so neither can release
		// the same registry twice.
		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(0);
		expect(state.counters.totalSubscriptions).toBe(baseline);
	});

	it('delivers removal and close notifications across separate module copies while guarding throws', () => {
		expect(productionSymbols.observeSubscriptionRemovals).not.toBe(publicSubscriptions.observeSubscriptionRemovals);

		const baseline = state.counters.totalSubscriptions;
		const subscriptions = new Set();
		const ud = {
			[productionSymbols.WS_SUBSCRIPTIONS]: subscriptions,
			[productionSymbols.WS_PLATFORM]: productionPlatform
		};
		const ws = fakeWs(ud);

		expect(productionSymbols.trackedSubscribe(ws, 'cross-one')).toBe(true);
		expect(productionSymbols.trackedSubscribe(ws, 'cross-two')).toBe(true);
		expect(state.counters.totalSubscriptions).toBe(baseline + 2);

		const seen = [];
		const stopThrowing = publicSubscriptions.observeSubscriptionRemovals(ws, () => {
			throw new Error('cross-bundle boom');
		});
		const stopObserver = publicSubscriptions.observeSubscriptionRemovals(ws, (removed) => {
			seen.push({ removed, settled: publicSubscriptions.isSubscriptionSettled(ws), total: state.counters.totalSubscriptions });
		});
		expect(typeof stopThrowing).toBe('function');
		expect(typeof stopObserver).toBe('function');

		expect(productionPlatform.unsubscribe(ws, 'cross-one')).toBe(true);
		expect(seen).toEqual([{ removed: 'cross-one', settled: false, total: baseline + 1 }]);

		expect(productionSymbols.accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(state.counters.totalSubscriptions).toBe(baseline);
		expect(seen).toEqual([
			{ removed: 'cross-one', settled: false, total: baseline + 1 },
			{ removed: null, settled: true, total: baseline }
		]);
		expect(publicSubscriptions.isSubscriptionSettled(ws)).toBe(true);
		expect(publicSubscriptions.observeSubscriptionRemovals(ws, () => {})).toBeNull();
		expect(() => stopThrowing()).not.toThrow();
		expect(() => stopObserver()).not.toThrow();
	});

	it('leaves the counter agreeing with the auditor predicate after closes with late releases', () => {
		// The two halves come from independent places on purpose: the expected
		// value is summed from the connections' own subscription Sets by the same
		// predicate the consistency auditor runs, and the actual is the worker
		// counter the accounting primitive maintains. A guard that read the
		// counter twice could not fail.
		const baseline = state.counters.totalSubscriptions;
		const open = (index) => {
			const subscriptions = new Set();
			const ud = {
				[productionSymbols.WS_SUBSCRIPTIONS]: subscriptions,
				[productionSymbols.WS_PLATFORM]: productionPlatform
			};
			const ws = fakeWs(ud);
			productionSymbols.trackedSubscribe(ws, 'room-' + index);
			productionSymbols.trackedSubscribe(ws, 'shared');
			return { ws, subscriptions, index };
		};
		const live = [open(0), open(1)];
		const gone = [open(2), open(3)];
		expect(state.counters.totalSubscriptions).toBe(baseline + 8);

		for (const conn of gone) {
			expect(productionSymbols.accountClosedLogicalSubscriptions(conn.subscriptions)).toBe(2);
			// The late plugin cleanup, on both lanes that reach the registry.
			productionPlatform.unsubscribe(conn.ws, 'shared');
			productionSymbols.trackedUnsubscribe(conn.ws, 'room-' + conn.index);
		}

		expect(checkTotalSubscriptions({
			totalSubscriptions: state.counters.totalSubscriptions - baseline,
			connections: live.map((conn) => ({
				subscribed: [...conn.subscriptions],
				bookkeeping: [...conn.subscriptions]
			}))
		})).toBeNull();

		// Hand the counter back. `counters` is the worker-wide singleton the real
		// consistency auditor reads on its timer, so a case that leaves charges
		// standing against connections the auditor cannot see makes it report a
		// mismatch from whatever test happens to be running when the timer fires.
		for (const conn of live) {
			expect(productionSymbols.accountClosedLogicalSubscriptions(conn.subscriptions)).toBe(2);
		}
		expect(state.counters.totalSubscriptions).toBe(baseline);
	});
});
