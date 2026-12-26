import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';

const presence = createPresence({ select: data => ({ id: data.identity }) });
const cursors = createCursor();
const checks = new WeakMap();
const pendingPresenceGrants = new WeakMap();
const presenceSnapshots = new WeakMap();
let stopping = false;

export function init() {
	stopping = false;
}

export function upgrade({ url }) {
	return { identity: new URL(url, 'http://fixture.invalid').searchParams.get('id') };
}

// The documented app wrapper owns admission and delegates the actual join.
export async function subscribe(ws, topic, ctx) {
	checks.set(ws, (checks.get(ws) ?? 0) + 1);
	if (topic.startsWith('refused-')) return false;
	if (topic.startsWith('presence-reconnect-')) {
		if (ctx.authorizationOnly) return;
		await new Promise(resolve => {
			pendingPresenceGrants.set(ws, resolve);
			ctx.platform.send(ws, 'probe', 'presence-base-pending', { topic });
		});
		// This application hook authorizes the base topic without joining presence.
		return;
	}
	if (topic.startsWith('late-')) {
		if (!ctx.authorizationOnly) return;
		ctx.platform.send(ws, 'probe', 'late-check', { topic });
		if (topic.startsWith('late-refused-')) return false;
		if (topic.startsWith('late-wait-')) await new Promise(resolve => { pendingPresenceGrants.set(ws, resolve); });
		return;
	}
	if (topic.startsWith('reconnect-')) await new Promise(resolve => setTimeout(resolve, 70));
	// The socket can close while the delayed grant is outstanding.
	if (!stopping && checks.has(ws)) return presence.hooks.subscribe(ws, topic, ctx);
}

export function message(ws, ctx) {
	const msg = ctx.msg ?? JSON.parse(Buffer.from(ctx.data).toString());
	if (msg.type === 'read-tap') {
		ctx.platform.send(ws, 'probe', 'cursor-tap', { held: ws.isSubscribed('__cursor:' + msg.topic) });
		return;
	}
	if (msg.type === 'enter' || msg.type === 'enter-raw') {
		if (msg.type === 'enter-raw') {
			ws.subscribe('__cursor:' + msg.topic);
			ws.subscribe('__presence:' + msg.topic);
		} else presence.join(ws, msg.topic, ctx.platform);
		Promise.resolve(msg.type === 'enter' && cursors.attach(ws, msg.topic, ctx.platform))
			.then(() => ctx.platform.send(ws, 'probe', 'entered', { topic: msg.topic }), () => {});
		return;
	}
	if (msg.type === 'take-out') {
		cursors.detach(ws, msg.topic, ctx.platform);
		presence.hooks.unsubscribe(ws, msg.topic, ctx);
		ctx.platform.send(ws, 'probe', 'taken-out', { topic: msg.topic });
		return;
	}
	if (msg.type === 'cursor') {
		cursors.hooks.message(ws, ctx);
		return;
	}
	if (msg.type === 'allow-presence-base') {
		const finish = pendingPresenceGrants.get(ws);
		pendingPresenceGrants.delete(ws);
		finish?.();
		return;
	}
	if (msg.type === 'read-presence-tap') {
		ctx.platform.send(ws, 'probe', 'presence-tap', {
			ref: msg.ref,
			base: ws.isSubscribed(msg.topic),
			tap: ws.isSubscribed('__presence:' + msg.topic),
			rosterSize: presence.count(msg.topic),
			snapshots: presenceSnapshots.get(ws) ?? 0
		});
		return;
	}
	if (msg.type === 'restart-fixture') {
		ws.end(1012, 'restart');
		return;
	}
	if (msg.type === 'presence-snapshot') {
		if (typeof msg.topic === 'string' && msg.topic.startsWith('presence-reconnect-')) {
			presenceSnapshots.set(ws, (presenceSnapshots.get(ws) ?? 0) + 1);
		}
		presence.hooks.message(ws, ctx);
	} else if (msg.type === 'cursor-snapshot') cursors.hooks.message(ws, ctx);
	else return;
	// Both hooks start their asynchronous observation from a synchronous message
	// callback. Report this turn separately from any deferred snapshot.
	setImmediate(() => ctx.platform.send(ws, 'probe', 'observation', {
		ref: msg.ref,
		checks: checks.get(ws) ?? 0,
		roster: presence.list(msg.topic).map(user => user.id).sort(),
		held: ws.isSubscribed(msg.topic),
		presenceTap: ws.isSubscribed('__presence:' + msg.topic),
		cursorTap: ws.isSubscribed('__cursor:' + msg.topic)
	}));
}

export function close(ws, ctx) {
	checks.delete(ws);
	pendingPresenceGrants.get(ws)?.();
	pendingPresenceGrants.delete(ws);
	// The test server can shut down before the last socket closes. Calling
	// the cleared tracker again would start a fresh heartbeat.
	if (stopping) return;
	presence.hooks.close(ws, ctx);
	cursors.hooks.close(ws, ctx);
}

export function shutdown() {
	stopping = true;
	presence.clear();
	cursors.clear();
}
