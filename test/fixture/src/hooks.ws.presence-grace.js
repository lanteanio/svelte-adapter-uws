// Presence with a reconnect grace window, plus a close audit lane.
//
// Every close publishes { token, code, reason, leave, recovery } on the `audit` topic before the
// presence hook runs, so a suite can read the close context the runtime built
// from a client that subscribed to `audit`. Identity is the `token` query
// parameter, so each real client picks its own presence key. The heartbeat is
// off so every roster change reaches a peer as exactly one diff.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { pendingSubscribe, trackedSubscribe } from 'svelte-adapter-uws/subscriptions';

export const GRACE_MS = 1500;

const select = (userData) => ({ id: userData.token || 'anon' });
const presence = createPresence({ heartbeat: 0, grace: GRACE_MS, select });
const cursors = createCursor({ throttle: 0, topicThrottle: 0, select });

export function upgrade({ url }) {
	let token = null;
	try { token = new URL(String(url), 'http://fixture.invalid').searchParams.get('token'); } catch { /* none */ }
	return token ? { token } : {};
}

// The check of a `gated-` topic reports `checking` and waits for a `gate` message,
// which says whether a waiting check admits, the oldest one by default. Only then
// does it join, like an app hook that asks a database first. With `after` the hook
// refuses or throws once it has joined. A `gate-order` message is for the hooks that
// start after it: with `early` they join before they check, and with `limited` they
// refuse at once. The hook of a topic named `-cursors` also attaches the cursors,
// which runs it once more for the check of attach(). The hook of one named `-direct`
// calls presence.join() instead of the hook of the plugin.
/** @type {{ call: { id: number, topic: string, early: boolean, inside?: number, check: boolean }, go: (answer: { admit: boolean, after?: 'refuse' | 'throw' }) => void }[]} */
const gate = [];
let calls = 0;
let order = { early: false, limited: false };
/** The hook call whose attach() runs the hook once more. */
const inside = new AsyncLocalStorage();
export async function subscribe(ws, topic, ctx) {
	if (!topic.startsWith('gated-')) return presence.hooks.subscribe(ws, topic, ctx);
	const call = { id: ++calls, topic, early: order.early, inside: inside.getStore(), check: ctx.authorizationOnly === true };
	if (order.limited && !call.check && call.inside === undefined) return 'RATE_LIMITED';
	const setUp = async () => {
		const answer = topic.includes('-direct') && !call.check ? presence.join(ws, topic, ctx.platform) : await presence.hooks.subscribe(ws, topic, ctx);
		if (topic.includes('-cursors') && !call.check) {
			const attached = inside.run(call.id, () => cursors.attach(ws, topic, ctx.platform));
			if (topic.includes('-loose')) attached.catch(() => {});
			else await attached;
		}
		return answer;
	};
	ctx.platform.send(ws, 'audit', 'checking', gate.length);
	const ready = call.early ? setUp() : null;
	ready?.catch(() => {});
	const { admit, after } = await new Promise((resolve) => gate.push({ call, go: resolve }));
	if (after === 'fail') throw new Error('the check failed');
	if (!admit) return false;
	const answer = await (ready ?? setUp());
	if (after === 'throw') throw new Error('refused after the join');
	return after === 'refuse' ? false : answer;
}
export const unsubscribe = presence.hooks.unsubscribe;
export function resume() {}
// A client may ask to be closed with a code, standing in for a server-side
// kick or revocation the app would decide on.
export function message(ws, ctx) {
	if (presence.hooks.message(ws, ctx) || cursors.hooks.message(ws, ctx)) return;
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
		const at = env.call === undefined ? env.at ?? 0 : gate.findIndex((waiting) => waiting.call.id === env.call);
		if (at >= 0) gate.splice(at, 1)[0]?.go(env);
		return;
	}
	if (env?.type === 'gate-order') {
		order = { early: env.early === true, limited: env.limited === true };
		return;
	}
	if (env?.type === 'remove') {
		ctx.platform.unsubscribe(ws, env.topic);
		return;
	}
	if (env?.type === 'standing') {
		const standing = (topic) => ({
			topic, member: presence.count(topic) > 0, room: ws.isSubscribed(topic),
			tap: ws.isSubscribed('__presence:' + topic), cursors: ws.isSubscribed('__cursor:' + topic)
		});
		// The hooks that were let go finish first.
		setTimeout(() => ctx.platform.send(ws, 'audit', 'standing', {
			id: env.id, waiting: gate.length, calls: gate.map((waiting) => waiting.call),
			...(env.topics ? { rooms: env.topics.map(standing) } : standing(env.topic))
		}), 2);
		return;
	}
	// Server code lets a connection see the cursors of a room it is not in.
	if (env?.type === 'attach') {
		cursors.attach(ws, env.topic, ctx.platform).then(() => null, (error) => error.reason ?? error.name)
			.then((refused) => ctx.platform.send(ws, 'audit', 'attached', { id: env.id, refused }));
		return;
	}
	// A plugin of another package that checks a snapshot request in the room's own lane.
	if (env?.type === 'plugin-snapshot') {
		pendingSubscribe(ws, env.topic, async () => {
			const denied = await ctx.platform.checkSubscribe(ws, env.topic, { requireGrant: true });
			return !denied && ws.isSubscribed(env.topic);
		});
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
	cursors.hooks.close(ws, ctx);
}
