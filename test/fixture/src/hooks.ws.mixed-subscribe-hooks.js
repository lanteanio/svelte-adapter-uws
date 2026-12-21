// Fixture handler for the mixed application/plugin subscribe-hook shape:
// exports upgrade, an unmarked application subscribe hook that denies every
// topic, and a marked side-effect-only plugin subscribeBatch hook. Because
// subscribeBatch takes dispatch precedence, the marked plugin batch hook must
// not disarm the implicit upgrade grant gate.

import { markSideEffectHooks } from 'svelte-adapter-uws/subscriptions';

export function upgrade() {
	return { id: 1 };
}

export function subscribe() {
	return 'FORBIDDEN';
}

const pluginHooks = markSideEffectHooks({
	subscribeBatch() {
		return {};
	}
}, ['subscribeBatch']);

export const subscribeBatch = pluginHooks.subscribeBatch;

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type !== 'grant') return;
	const denial = await platform.subscribe(ws, msg.topic);
	platform.send(ws, 'probe', 'granted', { topic: msg.topic, denial: denial ?? null });
}
