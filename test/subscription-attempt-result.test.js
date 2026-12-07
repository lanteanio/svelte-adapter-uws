import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	attemptTrackedSubscribe,
	trackedSubscribe
} from '../src/subscriptions.js';
import {
	WS_COHORT_JOIN,
	WS_PLATFORM,
	WS_SUBSCRIPTIONS,
	accountClosedLogicalSubscriptions,
	attemptTrackedSubscribe as runtimeAttemptTrackedSubscribe,
	setSubscriptionAccountingHook
} from '../src/runtime/utils/ws-symbols.js';
import { MAX_SUBSCRIPTIONS_PER_CONNECTION } from '../src/runtime/utils/caps.js';

function fakeWs(ud, overrides = {}) {
	const native = new Set();
	return {
		native,
		getUserData: () => ud,
		subscribe(topic) { native.add(topic); return true; },
		unsubscribe(topic) { native.delete(topic); return true; },
		getBufferedAmount: () => 0,
		...overrides
	};
}

describe('attemptTrackedSubscribe', () => {
	let total = 0;

	afterEach(() => {
		setSubscriptionAccountingHook(null);
		total = 0;
	});

	it('is the runtime helper exported by the public subscriptions entry', () => {
		expect(attemptTrackedSubscribe).toBe(runtimeAttemptTrackedSubscribe);
	});

	it('returns one successful atomic join and keeps duplicate joins idempotent', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		const cohortJoin = vi.fn();
		const ud = {
			[WS_SUBSCRIPTIONS]: subscriptions,
			[WS_PLATFORM]: { [WS_COHORT_JOIN]: cohortJoin }
		};
		const ws = fakeWs(ud);

		expect(attemptTrackedSubscribe(ws, 'room')).toEqual({ ok: true });
		expect(ws.native).toEqual(new Set(['room']));
		expect(subscriptions).toEqual(new Set(['room']));
		expect(cohortJoin).toHaveBeenCalledOnce();
		expect(cohortJoin).toHaveBeenCalledWith(ws, ud, 'room');
		expect(total).toBe(1);

		expect(attemptTrackedSubscribe(ws, 'room')).toEqual({ ok: true });
		expect(trackedSubscribe(ws, 'room')).toBe(true);
		expect(total).toBe(1);

		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(total).toBe(0);
		expect(attemptTrackedSubscribe(ws, 'after-close')).toEqual({ ok: false, reason: 'closed' });
		expect(ws.native.has('after-close')).toBe(false);
		expect(total).toBe(0);
	});

	it('distinguishes an invalid topic without touching membership or accounting', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set(['held']);
		const cohortJoin = vi.fn();
		const ws = fakeWs({
			[WS_SUBSCRIPTIONS]: subscriptions,
			[WS_PLATFORM]: { [WS_COHORT_JOIN]: cohortJoin }
		});
		const nativeSubscribe = vi.spyOn(ws, 'subscribe');

		for (const topic of ['', 'bad\u0000topic', 'bad"topic', 42, null]) {
			expect(attemptTrackedSubscribe(ws, /** @type {any} */ (topic))).toEqual({ ok: false, reason: 'invalid-topic' });
		}
		expect(trackedSubscribe(ws, '')).toBe(false);
		expect(nativeSubscribe).not.toHaveBeenCalled();
		expect(cohortJoin).not.toHaveBeenCalled();
		expect(subscriptions).toEqual(new Set(['held']));
		expect(total).toBe(0);
	});

	it('distinguishes a closed handle and a native subscribe that finds the socket closed', () => {
		const closedSubscribe = vi.fn();
		const closed = {
			getUserData() { throw new Error('freed'); },
			subscribe: closedSubscribe
		};
		expect(attemptTrackedSubscribe(closed, 'room')).toEqual({ ok: false, reason: 'closed' });
		expect(trackedSubscribe(closed, 'room')).toBe(false);
		expect(closedSubscribe).not.toHaveBeenCalled();

		const subscriptions = new Set();
		const nativeSubscribe = vi.fn(() => { throw new Error('closed'); });
		const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subscriptions }, {
			subscribe: nativeSubscribe,
			getBufferedAmount() { throw new Error('closed'); }
		});
		expect(attemptTrackedSubscribe(ws, 'room')).toEqual({ ok: false, reason: 'closed' });
		expect(nativeSubscribe).toHaveBeenCalledOnce();
		expect(subscriptions.size).toBe(0);

		const falseClosedSubscribe = vi.fn(() => false);
		const falseClosedWs = fakeWs({ [WS_SUBSCRIPTIONS]: new Set() }, {
			subscribe: falseClosedSubscribe,
			getBufferedAmount() { throw new Error('closed'); }
		});
		expect(attemptTrackedSubscribe(falseClosedWs, 'room')).toEqual({ ok: false, reason: 'closed' });
		expect(falseClosedSubscribe).toHaveBeenCalledOnce();
	});

	it('handles nullish userData and missing subscribe without leaking TypeError', () => {
		const nullUdWs = fakeWs(undefined);
		expect(attemptTrackedSubscribe(nullUdWs, 'room')).toEqual({ ok: true });
		expect(nullUdWs.native).toEqual(new Set(['room']));

		const missingSubscribeOpen = {
			getUserData: () => ({ [WS_SUBSCRIPTIONS]: new Set() }),
			getBufferedAmount: () => 0
		};
		expect(attemptTrackedSubscribe(/** @type {any} */ (missingSubscribeOpen), 'room')).toEqual({ ok: false, reason: 'native-error' });

		const missingSubscribeClosed = {
			getUserData: () => ({ [WS_SUBSCRIPTIONS]: new Set() }),
			getBufferedAmount() { throw new Error('closed'); }
		};
		expect(attemptTrackedSubscribe(/** @type {any} */ (missingSubscribeClosed), 'room')).toEqual({ ok: false, reason: 'closed' });
	});

	it('transitions cleanly across the cap boundary and classifies closed sockets at the cap as closed', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set(['held']);
		let fakeSize = MAX_SUBSCRIPTIONS_PER_CONNECTION - 1;
		Object.defineProperty(subscriptions, 'size', {
			get: () => fakeSize,
			configurable: true
		});
		const origAdd = subscriptions.add.bind(subscriptions);
		subscriptions.add = (topic) => {
			if (!subscriptions.has(topic)) fakeSize += 1;
			return origAdd(topic);
		};
		const cohortJoin = vi.fn();
		const ws = fakeWs({
			[WS_SUBSCRIPTIONS]: subscriptions,
			[WS_PLATFORM]: { [WS_COHORT_JOIN]: cohortJoin }
		});
		const nativeSubscribe = vi.spyOn(ws, 'subscribe');

		expect(attemptTrackedSubscribe(ws, 'at-boundary')).toEqual({ ok: true });
		expect(fakeSize).toBe(MAX_SUBSCRIPTIONS_PER_CONNECTION);
		expect(nativeSubscribe).toHaveBeenCalledTimes(1);
		expect(cohortJoin).toHaveBeenCalledTimes(1);
		expect(total).toBe(1);

		expect(attemptTrackedSubscribe(ws, 'new-topic')).toEqual({ ok: false, reason: 'subscription-cap' });
		expect(trackedSubscribe(ws, 'new-topic')).toBe(false);
		expect(nativeSubscribe).toHaveBeenCalledTimes(1);
		expect(cohortJoin).toHaveBeenCalledTimes(1);
		expect(subscriptions.has('new-topic')).toBe(false);
		expect(total).toBe(1);

		expect(attemptTrackedSubscribe(ws, 'held')).toEqual({ ok: true });
		expect(nativeSubscribe).toHaveBeenCalledTimes(2);
		expect(nativeSubscribe).toHaveBeenLastCalledWith('held');

		ws.getBufferedAmount = () => { throw new Error('closed'); };
		expect(attemptTrackedSubscribe(ws, 'after-close-at-cap')).toEqual({ ok: false, reason: 'closed' });
		expect(nativeSubscribe).toHaveBeenCalledTimes(2);
	});

	it('distinguishes a native failure on an open socket and leaves close accounting balanced', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		const cohortJoin = vi.fn();
		const nativeSubscribe = vi.fn(() => { throw new Error('native refusal'); });
		const ws = fakeWs({
			[WS_SUBSCRIPTIONS]: subscriptions,
			[WS_PLATFORM]: { [WS_COHORT_JOIN]: cohortJoin }
		}, { subscribe: nativeSubscribe });
		addHeldMembership(subscriptions);

		expect(attemptTrackedSubscribe(ws, 'new-topic')).toEqual({ ok: false, reason: 'native-error' });
		expect(trackedSubscribe(ws, 'new-topic')).toBe(false);
		expect(nativeSubscribe).toHaveBeenCalledTimes(2);
		expect(cohortJoin).not.toHaveBeenCalled();
		expect([...subscriptions]).toEqual(['held']);
		expect(total).toBe(1);

		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(total).toBe(0);
	});

	it('treats a native false refusal on an open socket as native-error without mutating membership', () => {
		setSubscriptionAccountingHook((delta) => { total += delta; });
		const subscriptions = new Set();
		const cohortJoin = vi.fn();
		const nativeSubscribe = vi.fn(() => false);
		const ws = fakeWs({
			[WS_SUBSCRIPTIONS]: subscriptions,
			[WS_PLATFORM]: { [WS_COHORT_JOIN]: cohortJoin }
		}, { subscribe: nativeSubscribe });
		addHeldMembership(subscriptions);

		expect(attemptTrackedSubscribe(ws, 'new-topic')).toEqual({ ok: false, reason: 'native-error' });
		expect(trackedSubscribe(ws, 'new-topic')).toBe(false);
		expect(nativeSubscribe).toHaveBeenCalledTimes(2);
		expect(cohortJoin).not.toHaveBeenCalled();
		expect([...subscriptions]).toEqual(['held']);
		expect(ws.native).toEqual(new Set());
		expect(total).toBe(1);

		expect(accountClosedLogicalSubscriptions(subscriptions)).toBe(1);
		expect(total).toBe(0);
	});
});

function addHeldMembership(subscriptions) {
	const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subscriptions });
	expect(attemptTrackedSubscribe(ws, 'held')).toEqual({ ok: true });
}
