// Subscription hooks whose exports change while a frame waits for an answer.
// Each client message picks the exported hook, the await during which the exports
// change ('gate', 'hook' or 'resume') and what is exported from then on.

import { markSideEffectHooks, registerPrefixSubscribeGate } from 'svelte-adapter-uws/subscriptions';

const plugin = markSideEffectHooks({ subscribeBatch: () => ({}) }, ['subscribeBatch']).subscribeBatch;
let plan = {};

export let subscribe;
export let subscribeBatch;

async function during(stage) {
	const { stage: changeIn, next } = plan;
	await new Promise((resolve) => setTimeout(resolve, 5));
	if (changeIn !== stage) return;
	if (next === 'none') subscribe = subscribeBatch = undefined;
	else if (next === 'plugin batch') subscribeBatch = plugin;
	else subscribe = () => 'FORBIDDEN';
}

const gate = () => during('gate').then(() => true);

export function upgrade() { return { id: 1 }; }

export function open(ws, { platform }) { return platform.subscribe(ws, 'granted'); }

export async function resume(ws, { lastSeenSeqs, platform }) {
	platform.send(ws, 'probe', 'recovered', Object.keys(lastSeenSeqs));
	await during('resume');
}

export function message(ws, { data, platform }) {
	plan = JSON.parse(Buffer.from(data).toString());
	registerPrefixSubscribeGate(plan.gate, gate);
	subscribe = plan.hook === 'subscribe' ? () => during('hook') : undefined;
	subscribeBatch = plan.hook === 'subscribeBatch' ? () => during('hook').then(() => ({})) : undefined;
	platform.send(ws, 'probe', 'ready', null);
}
