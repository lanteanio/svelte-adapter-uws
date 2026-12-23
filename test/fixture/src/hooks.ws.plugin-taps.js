import { markSideEffectHooks, registerPluginOwnedPrefix, trackedSubscribe } from 'svelte-adapter-uws/subscriptions';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';

// Presence, cursor and a plugin-owned namespace composed into one exported
// subscribe hook, marked as a side effect so arming the grant gate stays
// meaningful. Served with allowSystemTopicSubscribe, so tap channels are
// wire-subscribable.
const presence = createPresence({ key: 'id', select: (userData) => ({ id: userData.id }) });
const cursor = createCursor({ throttle: 0, topicThrottle: 0, select: (userData) => ({ id: userData.id }) });
registerPluginOwnedPrefix('__builtplug:');

let next = 0;
// platform.subscribe outcomes, readable from another socket after the caller closed.
const subscribeOutcomes = [];
// Subscribes that wait for a `release`: topic -> resolve with true to go on, false to refuse.
const holds = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function upgrade() {
	return { id: 'user-' + ++next };
}

export const { subscribe } = markSideEffectHooks({
	async subscribe(ws, topic, ctx) {
		// The composed hook never admits what the grant gate decides: it only
		// denies, or answers for the plugins' own channels.
		if (topic === 'private') return 'FORBIDDEN';
		if (holds.get(topic) === null) {
			const answer = new Promise((resolve) => { holds.set(topic, resolve); });
			ctx.platform.send(ws, 'rpc', 'waiting', { topic });
			if (!await answer) return 'FORBIDDEN';
		}
		if (topic.startsWith('plain-')) return;
		if (topic === 'slow') await sleep(300);
		if (topic.startsWith('__builtplug:')) {
			if (!ctx.authorizationOnly && topic === '__builtplug:member') trackedSubscribe(ws, topic);
			return;
		}
		if (topic.startsWith('__cursor:')) return cursor.hooks.subscribe(ws, topic, ctx);
		return presence.hooks.subscribe(ws, topic, ctx);
	}
}, ['subscribe'], { observerCheck: true });

export function message(ws, ctx) {
	const request = JSON.parse(Buffer.from(ctx.data).toString());
	const reply = (event, data) => { try { ctx.platform.send(ws, 'rpc', event, { nonce: request.nonce, ...data }); } catch { /* closed */ } };
	if (request.type === 'server-subscribe') {
		ctx.platform.subscribe(ws, request.topic).then(
			(value) => subscribeOutcomes.push({ topic: request.topic, resolved: value }),
			(error) => subscribeOutcomes.push({ topic: request.topic, rejected: error.message })
		);
		return;
	}
	if (request.type === 'subscribe-outcomes') {
		reply('outcomes', { outcomes: subscribeOutcomes });
		return;
	}
	if (request.type === 'arm') {
		ctx.platform.authorizeWireSubscribe('legacy');
		reply('armed', {});
		return;
	}
	if (request.type === 'presence-join') {
		presence.join(ws, request.topic, ctx.platform);
		reply('joined', {});
		return;
	}
	if (request.type === 'presence-leave') presence.hooks.unsubscribe(ws, request.topic, ctx);
	if (request.type === 'hold') holds.set(request.topic, null);
	if (request.type === 'release') holds.get(request.topic)(request.answer);
	if (request.type === 'server-unsubscribe') ctx.platform.unsubscribe(ws, request.topic);
	if (request.type === 'read-roster') reply('roster', { members: presence.count(request.topic), held: ws.isSubscribed(request.topic), tap: ws.isSubscribed('__presence:' + request.topic) });
	if (request.type === 'join') {
		cursor.attach(ws, request.topic, ctx.platform).then(
			() => reply('attached', {}),
			(error) => reply('attach-failed', { name: error.name, reason: error.reason ?? null })
		);
		return;
	}
	if (request.type === 'leave') {
		cursor.detach(ws, request.topic, ctx.platform);
		reply('detached', {});
		return;
	}
	if (!cursor.hooks.message(ws, ctx)) presence.hooks.message(ws, ctx);
}

export function close(ws, ctx) {
	presence.leave(ws, ctx.platform);
	cursor.hooks.close(ws, ctx);
}
