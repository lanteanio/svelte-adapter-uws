// Fixture handler for the armed wire-subscribe variant.
//
// The exported `subscribe` below wraps a real groups-plugin side-effect hook
// and preserves its marker. It therefore exercises a plugin-owned namespace
// without taking the topic decision back from the server-grant model or
// disarming the armed gate.

import { createCursor } from 'svelte-adapter-uws/plugins/cursor';
import { createGroup } from 'svelte-adapter-uws/plugins/groups';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { authorizeReplay } from 'svelte-adapter-uws/plugins/replay';
import { isSubscriptionSettled } from 'svelte-adapter-uws/subscriptions';

const group = createGroup('policy-lobby');
const snapshots = { presence: createPresence(), cursor: createCursor() };
const delayed = new WeakMap();
const delayedByTopic = new Map();
const replayStoreCalls = new Map();
const heldReplayReads = new Map();
const replayResults = new Map();
const heldReplaySockets = new Map();
const pluginSubscribe = group.hooks.subscribe;
const subscriptionsSlot = Symbol.for('adapter-uws.ws.subscriptions');

/**
 * Simulate a large membership without allocating one.
 *
 * `size` alone is not enough: a private cap that COUNTS by iterating the Set
 * would read the real (small) membership and evade the probe entirely, so the
 * iteration protocol is shadowed to agree with the reported size. Topics added
 * meanwhile raise the reported size: the runtime counts a membership only when
 * it does, and takes it off its total again when the connection closes.
 *
 * @param {Set<string>} subscriptions
 * @param {number} size
 */
function shadowSubscriptionSize(subscriptions, size) {
	const plain = Object.getPrototypeOf(subscriptions);
	const real = () => Reflect.get(plain, 'size', subscriptions);
	const more = size - real();
	Object.defineProperty(subscriptions, 'size', { configurable: true, get: () => real() + more });
	Object.defineProperty(subscriptions, Symbol.iterator, {
		configurable: true,
		value: function* shadowedIterator() {
			yield* plain[Symbol.iterator].call(subscriptions);
			for (let index = 0; index < more; index++) yield `__cap-probe-filler:${index}`;
		}
	});
}

/** @param {Set<string>} subscriptions */
function unshadowSubscriptionSize(subscriptions) {
	delete subscriptions.size;
	delete subscriptions[Symbol.iterator];
}

async function subscribe(ws, topic, { platform }) {
	platform.send(ws, 'probe', 'hook-entered', { topic });
	if (topic === 'delayed-room') {
		const gate = delayed.get(ws);
		return gate?.promise;
	}
	return pluginSubscribe(ws, topic, { platform });
}

// Preserve the plugin hook's side-effect-only marker. The instrumented hook
// must not turn into an app authorization hook and disarm the policy under test.
for (const symbol of Object.getOwnPropertySymbols(pluginSubscribe)) {
	Object.defineProperty(subscribe, symbol, Object.getOwnPropertyDescriptor(pluginSubscribe, symbol));
}

export { subscribe };
export const unsubscribe = group.hooks.unsubscribe;
export const close = group.hooks.close;

export function upgrade({ cookies }) {
	const token = cookies?.token;
	if (token === 'reject') return false;
	return token ? { token } : {};
}

// Echoes the topics the runtime actually handed the resume hook. Asserting on
// the ABSENCE of replay traffic would pass against a server with no resume hook
// at all, which is exactly what this fixture had; echoing the filtered list is
// what makes the grant filter observable.
export async function resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
	if (lastSeenSeqs?.['game-resume'] != null) {
		platform.publishGame(ws, 'game-resume', 'own-game', 1);
		platform.publishGame(null, 'game-resume', 'server-game', 2);
	}
	// Both maps are echoed. They arrive on the same frame keyed the same way, and
	// an app checking for an epoch mismatch reads the epoch map rather than the
	// seq map - so a filter applied to one and not the other hands the hook the
	// topics the gate refused, by the other hand.
	platform.send(ws, 'probe', 'resume-topics', {
		topics: Object.keys(lastSeenSeqs || {}),
		epochTopics: Object.keys(lastSeenEpochs || {})
	});
}

export async function message(ws, ctx) {
	const { data, platform } = ctx;
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'presence-snapshot' || msg.type === 'cursor-snapshot') {
		snapshots[msg.type.slice(0, -9)].hooks.message(ws, ctx);
	}
	if (msg.type === 'holds') platform.send(ws, 'probe', 'holds', { held: ws.isSubscribed(msg.topic) });
	// Server-initiated subscribe: the trusted path that mints a grant. A test
	// grants one connection a topic and then proves a DIFFERENT connection
	// cannot reach that topic by naming it in a wire frame.
	if (msg.type === 'grant') {
		const denial = await platform.subscribe(ws, msg.topic);
		platform.send(ws, 'probe', 'granted', { topic: msg.topic, denial: denial ?? null });
	}
	if (msg.type === 'epoch-probe') {
		platform.send(ws, msg.topic, 'numbered', 1, { seq: 7 });
		platform.send(ws, msg.topic, 'plain', 2, { seq: false, epoch: 123 });
	}
	if (msg.type === 'cap-probe') {
		const subscriptions = ws.getUserData()?.[subscriptionsSlot];
		if (!(subscriptions instanceof Set)) throw new Error('cap probe has no subscription Set');
		shadowSubscriptionSize(subscriptions, msg.size);
		let denial;
		try { denial = await platform.subscribe(ws, msg.topic); }
		finally { unshadowSubscriptionSize(subscriptions); }
		platform.send(ws, 'probe', 'cap-result', {
			topic: msg.topic,
			denial: denial ?? null,
			held: subscriptions.has(msg.topic)
		});
	}
	// Arm/disarm the shadow WITHOUT subscribing, so the caller can drive the
	// CLIENT-FACING wire lanes (a real `subscribe` frame and a real
	// `subscribe-batch` frame) at a chosen size. The platform lane above
	// covers 2 of the 5 canonical cap call sites; the other three are only
	// reachable from a client frame, so a private cap could hide there while
	// every probe stayed green.
	if (msg.type === 'cap-arm') {
		const subscriptions = ws.getUserData()?.[subscriptionsSlot];
		if (!(subscriptions instanceof Set)) throw new Error('cap probe has no subscription Set');
		shadowSubscriptionSize(subscriptions, msg.size);
		platform.send(ws, 'probe', 'cap-armed', { size: msg.size });
	}
	if (msg.type === 'cap-disarm') {
		const subscriptions = ws.getUserData()?.[subscriptionsSlot];
		if (subscriptions instanceof Set) unshadowSubscriptionSize(subscriptions);
		platform.send(ws, 'probe', 'cap-disarmed', { held: [...subscriptions] });
	}
	// The OBSERVER lane, exposed so a differential can compare it across the
	// three surfaces. It has no second line of defence - the gate IS the answer -
	// and its decision survived every source-level check the project had,
	// because nothing drove it from a client.
	if (msg.type === 'observe-check') {
		const denial = await platform.checkSubscribe(ws, msg.topic, { requireGrant: true });
		platform.send(ws, 'probe', 'observe-result', { topic: msg.topic, ref: msg.ref, denial: denial ?? null });
	}
	if (msg.type === 'replay') {
		await authorizeReplay(ws, msg.topic, platform, msg.reqId, async (reqId, send) => {
			replayStoreCalls.set(String(reqId), (replayStoreCalls.get(String(reqId)) ?? 0) + 1);
			await Promise.resolve();
			send('msg', { reqId, seq: 1, event: 'stored', data: { topic: msg.topic, since: msg.since } });
			send('end', { reqId });
		});
	}
	// An external store whose read stays open until `release-replay-read`, so
	// a test can end the membership while the read is in flight. Not awaited:
	// the release can arrive as a later message on this same connection.
	if (msg.type === 'replay-held') {
		const key = String(msg.reqId);
		heldReplaySockets.set(key, ws);
		void authorizeReplay(ws, msg.topic, platform, msg.reqId, async (reqId, send) => {
			const read = new Promise((resolve) => { heldReplayReads.set(key, resolve); });
			platform.send(ws, 'probe', 'replay-read-started', { reqId });
			await read;
			if (send('msg', { reqId, seq: 1, event: 'stored', data: { topic: msg.topic } })) send('end', { reqId });
		}).then(
			(result) => { replayResults.set(key, result); },
			(error) => { replayResults.set(key, 'threw: ' + error.message); }
		);
	}
	if (msg.type === 'release-replay-read') {
		const release = heldReplayReads.get(String(msg.reqId));
		heldReplayReads.delete(String(msg.reqId));
		heldReplaySockets.delete(String(msg.reqId));
		release?.();
		platform.send(ws, 'probe', 'replay-read-released', { reqId: msg.reqId, released: release !== undefined });
	}
	if (msg.type === 'replay-result') {
		const key = String(msg.reqId);
		platform.send(ws, 'probe', 'replay-result', {
			reqId: msg.reqId,
			queryId: msg.queryId,
			settled: replayResults.has(key),
			result: replayResults.get(key) ?? null
		});
	}
	// Whether the connection that opened a held replay has closed as far as
	// its subscription registry is concerned, so a test releases the read only
	// once the close has landed.
	if (msg.type === 'held-replay-settled') {
		const held = heldReplaySockets.get(String(msg.reqId));
		platform.send(ws, 'probe', 'held-replay-settled', {
			reqId: msg.reqId,
			queryId: msg.queryId,
			settled: held !== undefined && isSubscriptionSettled(held)
		});
	}
	if (msg.type === 'revoke') {
		const revoked = platform.unsubscribe(ws, msg.topic);
		platform.send(ws, 'probe', 'revoked', { topic: msg.topic, revoked });
	}
	if (msg.type === 'replay-store-count') {
		platform.send(ws, 'probe', 'replay-store-count', {
			reqId: msg.reqId,
			queryId: msg.queryId,
			count: replayStoreCalls.get(String(msg.reqId)) ?? 0
		});
	}
	if (msg.type === 'start-delayed-grant') {
		let release;
		const promise = new Promise((resolve) => { release = resolve; });
		const gate = { promise, release };
		delayed.set(ws, gate);
		delayedByTopic.set(msg.topic, gate);
		void platform.subscribe(ws, msg.topic).then((denial) => {
			platform.send(ws, 'probe', 'delayed-result', { topic: msg.topic, denial: denial ?? null });
		});
	}
	// A second grant of the same topic, refused by its hook at once.
	if (msg.type === 'refused-grant') {
		const first = delayed.get(ws);
		delayed.set(ws, { promise: Promise.resolve(false) });
		const denial = await platform.subscribe(ws, msg.topic);
		delayed.set(ws, first);
		platform.send(ws, 'probe', 'grant-refused', { topic: msg.topic, denial });
	}
	if (msg.type === 'release-delayed') {
		const gate = delayed.get(ws) ?? delayedByTopic.get(msg.topic);
		gate?.release();
		delayed.delete(ws);
		if (delayedByTopic.get(msg.topic) === gate) delayedByTopic.delete(msg.topic);
		platform.send(ws, 'probe', 'delayed-released', { topic: msg.topic });
	}
	if (msg.type === 'revoke-delayed') {
		const revoked = platform.unsubscribe(ws, msg.topic);
		const gate = delayed.get(ws);
		gate?.release();
		delayed.delete(ws);
		if (delayedByTopic.get(msg.topic) === gate) delayedByTopic.delete(msg.topic);
		platform.send(ws, 'probe', 'delayed-revoked', { topic: msg.topic, revoked });
	}
}
