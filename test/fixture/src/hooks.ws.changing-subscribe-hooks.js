// Subscription hooks whose exports change while a frame waits for an answer.
// Each client message picks the exported hook, the await during which the exports
// change ('gate', 'hook' or 'resume') and what is exported from then on.
// With `answers` the exported hook gives the topic 'x#1' the answer called 'x',
// or answers a whole batch with the one named in `batch`. With `failResume` the
// recovery throws, after it took the topic named in `revoke` away.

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

export const answers = {
	true: true, null: null, undefined, false: false, reason: 'NOT_YOURS',
	403: 403, 0: 0, NaN, bigint: 1n, symbol: Symbol('secret'), function: () => false, object: {}, allowed: { allowed: false },
	array: [], error: new Error('secret'), response: new Response(null, { status: 403 }), promise: Promise.resolve(false)
};
const answerTo = (topic) => answers[topic.split('#')[0]];
const batches = {
	false: () => false, true: () => true, string: () => 'NOT_YOURS', number: () => 403, error: () => answers.error,
	array: (topics) => topics.map(() => 'NOT_YOURS'), Map: (topics) => new Map(topics.map((topic) => [topic, 'NOT_YOURS'])),
	'emptied array': (topics) => { topics.length = 0; throw new Error('secret'); },
	undefined: () => undefined, null: () => null, '{}': () => ({}), 'Object.create(null)': () => Object.create(null),
	'by topic': (topics) => Object.fromEntries(topics.map((topic) => [topic, answerTo(topic)]))
};

export function upgrade() { return { id: 1 }; }

export function open(ws, { platform }) { return platform.subscribe(ws, 'granted'); }

export async function resume(ws, { lastSeenSeqs, platform }) {
	platform.send(ws, 'probe', 'recovered', Object.keys(lastSeenSeqs));
	if (plan.failResume) {
		if (plan.revoke) platform.unsubscribe(ws, plan.revoke);
		throw new Error('the store is away');
	}
	await during('resume');
}

export function message(ws, { data, platform }) {
	plan = JSON.parse(Buffer.from(data).toString());
	if (plan.publish) {
		for (const topic of plan.publish) platform.publish(topic, 'event', null, { seq: false });
		return;
	}
	if (plan.answers) {
		subscribe = plan.batch ? undefined : async (_ws, topic) => answerTo(topic);
		const answer = batches[plan.batch];
		subscribeBatch = plan.batch ? async (_ws, topics) => answer(topics) : undefined;
		platform.send(ws, 'probe', 'ready', null);
		return;
	}
	registerPrefixSubscribeGate(plan.gate, gate);
	subscribe = plan.hook === 'subscribe' ? () => during('hook') : undefined;
	subscribeBatch = plan.hook === 'subscribeBatch' ? () => during('hook').then(() => ({})) : undefined;
	platform.send(ws, 'probe', 'ready', null);
}
