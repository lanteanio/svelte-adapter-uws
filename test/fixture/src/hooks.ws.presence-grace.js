// Presence with a reconnect grace window, plus a close audit lane.
//
// Every close publishes { token, code, reason, leave, recovery } on the `audit` topic before the
// presence hook runs, so a suite can read the close context the runtime built
// from a client that subscribed to `audit`. Identity is the `token` query
// parameter, so each real client picks its own presence key. The heartbeat is
// off so every roster change reaches a peer as exactly one diff.
import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { trackedSubscribe } from 'svelte-adapter-uws/subscriptions';

export const GRACE_MS = 1500;

const presence = createPresence({
	heartbeat: 0,
	grace: GRACE_MS,
	select: (userData) => ({ id: userData.token || 'anon' })
});

export function upgrade({ url }) {
	let token = null;
	try { token = new URL(String(url), 'http://fixture.invalid').searchParams.get('token'); } catch { /* none */ }
	return token ? { token } : {};
}

// The check of a `gated-` topic reports `checking` and waits for a `gate` message,
// which says whether the oldest waiting check admits. Only then does it join,
// like an app hook that asks a database first.
/** @type {((admit: boolean) => void)[]} */
const gate = [];
export function subscribe(ws, topic, ctx) {
	if (!topic.startsWith('gated-')) return presence.hooks.subscribe(ws, topic, ctx);
	ctx.platform.send(ws, 'audit', 'checking', gate.length);
	return new Promise((resolve) => gate.push(resolve)).then((admit) => admit && presence.hooks.subscribe(ws, topic, ctx));
}
export const unsubscribe = presence.hooks.unsubscribe;
export function resume() {}
// A client may ask to be closed with a code, standing in for a server-side
// kick or revocation the app would decide on.
export function message(ws, ctx) {
	if (presence.hooks.message(ws, ctx)) return;
	let env = ctx.msg;
	if (!env) { try { env = JSON.parse(Buffer.from(ctx.data).toString()); } catch { return; } }
	if (env?.type === 'release-fixture-hold' && ws.getUserData().token === 'release-observer') {
		const released = presence.releaseHeld('release-room', 'release-target');
		ctx.platform.send(ws, 'audit', 'released', {
			released, members: presence.list('release-room'), count: presence.count('release-room')
		});
		return;
	}
	// Hold topics until the connection has only a few subscription slots left.
	if (env?.type === 'hold') {
		for (let i = 0; i < env.count; i++) trackedSubscribe(ws, 'held-' + i);
		ctx.platform.send(ws, 'audit', 'held', null);
		return;
	}
	if (env?.type === 'gate') {
		gate.shift()?.(env.admit);
		return;
	}
	if (env?.type === 'server-subscribe') {
		ctx.platform.subscribe(ws, env.topic).then((denied) => ctx.platform.send(ws, 'audit', 'server-subscribed', denied));
		return;
	}
	if (env?.type === 'roster') {
		ctx.platform.send(ws, 'audit', 'roster', env.topics.map((topic) => ({
			members: presence.count(topic), tap: ws.isSubscribed('__presence:' + topic)
		})));
		return;
	}
	if (env && env.type === 'kick' && Number.isInteger(env.code)) ws.end(env.code, env.reason || 'kicked');
}

export function close(ws, ctx) {
	let token = null;
	try { token = ws.getUserData().token ?? null; } catch { /* closed */ }
	ctx.platform.publish('audit', 'closed', {
		token,
		code: ctx.code,
		reason: Buffer.from(ctx.message).toString(),
		leave: ctx.leave,
		recovery: ctx.recovery === true
	}, { seq: false });
	presence.hooks.close(ws, ctx);
}
