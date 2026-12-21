import { afterEach, expect, it } from 'vitest';
import * as runtime from '../src/runtime/utils/ws-symbols.js';
// A plugin can bundle its own copy of the subscription helpers.
import * as plugin from '../src/runtime/utils/ws-symbols.js?plugin-copy';

afterEach(() => { runtime.setSubscriptionAccountingHook(null); });

function socket() {
	const subs = new Set();
	const userData = { [runtime.WS_SUBSCRIPTIONS]: subs };
	return { subs, ws: { getUserData: () => userData, subscribe: () => true, unsubscribe: () => true, getBufferedAmount: () => 0 } };
}

it('keeps the shape that published copies of the helpers read', () => {
	const { subs } = socket();
	runtime.addWireSubscription(subs, 'a', 1, false);
	expect(subs[Symbol.for('adapter-uws.early-wire-subscriptions')])
		.toEqual({ t0: 'a', r0: 1, t1: undefined, r1: undefined, map: null });
});

it.each([1, 2, 4])('shares %i early subscriptions with a second copy of the helpers', (count) => {
	expect(plugin.trackedSubscribe).not.toBe(runtime.trackedSubscribe);
	const changes = [];
	runtime.setSubscriptionAccountingHook((delta) => changes.push(delta));
	const { ws, subs } = socket();
	const topics = ['granted', 'left', 'c', 'd'].slice(0, count);
	topics.forEach((topic, ref) => runtime.addWireSubscription(subs, topic, ref, false));
	const removed = [];
	runtime.observeSubscriptionRemovals(ws, (topic) => removed.push(topic));

	expect(plugin.trackedSubscribe(ws, 'granted')).toBe(true);
	if (count > 1) plugin.trackedUnsubscribe(ws, 'left');
	const denied = [];
	runtime.recheckWireSubscriptions(ws, false, runtime.trackedUnsubscribe, (topic, ref) => denied.push([topic, ref]));

	expect([...subs]).toEqual(['granted']);
	expect(denied).toEqual([['c', 2], ['d', 3]].slice(0, Math.max(0, count - 2)));
	expect(removed).toEqual(topics.slice(1));
	expect(changes.reduce((sum, delta) => sum + delta, 0)).toBe(1);
});
