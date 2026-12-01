import { createPresence } from 'svelte-adapter-uws/plugins/presence';
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';

const presence = createPresence({ select: data => ({ id: data.identity }) });
const cursors = createCursor();
const checks = new WeakMap();

export function upgrade({ url }) {
	return { identity: new URL(url, 'http://fixture.invalid').searchParams.get('id') };
}

// The documented app wrapper owns admission and delegates the actual join.
export function subscribe(ws, topic, ctx) {
	checks.set(ws, (checks.get(ws) ?? 0) + 1);
	return presence.hooks.subscribe(ws, topic, ctx);
}

export function message(ws, ctx) {
	const msg = ctx.parsed ?? JSON.parse(Buffer.from(ctx.data).toString());
	if (msg.type === 'presence-snapshot') presence.hooks.message(ws, ctx);
	else if (msg.type === 'cursor-snapshot') cursors.hooks.message(ws, ctx);
	else return;
	// Both hooks start their asynchronous observation from a synchronous message
	// callback. Our admission hook is synchronous; its promise continuations
	// settle before this next event-loop turn reports the live membership.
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
	presence.hooks.close(ws, ctx);
	cursors.hooks.close(ws, ctx);
}
