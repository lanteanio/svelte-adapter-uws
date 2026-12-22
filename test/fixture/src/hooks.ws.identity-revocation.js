import { createRevocation } from 'svelte-adapter-uws/plugins/revocation';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';

const room = 'fixture-room';
const presence = createPresence({ grace: 60_000, select: (data) => ({ id: data.identity }) });
const registry = createRevocation({
	key: data => data.identity,
	releaseHeld: identity => presence.releaseHeld(room, identity)
});

const endedSessions = new Set();
let waiting = [];

export async function upgrade({ url }) {
	const params = new URL(url, 'http://fixture.invalid').searchParams;
	if (endedSessions.has(params.get('session'))) return false;
	// The session was read, and the rest of the hook takes its time.
	if (params.has('slow')) await new Promise((resolve) => waiting.push(resolve));
	// Exercise a misconfigured application selector with otherwise normal client input.
	return { identity: params.has('selector-policy') ? 1 : params.get('id') };
}

export function open(ws, ctx) {
	if (!registry.hooks.open(ws)) return;
	ctx.platform.send(ws, 'rpc', 'ready', {});
}

export function close(ws, ctx) {
	presence.hooks.close(ws, ctx);
	registry.hooks.close(ws, ctx);
}

export function message(ws, ctx) {
	const { action, identity, reason, session, nonce } = JSON.parse(Buffer.from(ctx.data).toString());
	let result;
	if (session) endedSessions.add(session);
	if (action === 'waiting') result = waiting.length;
	if (action === 'finish') for (const resolve of waiting.splice(0)) resolve();
	if (action === 'revoke') result = registry.revoke(identity, { reason, keep: ws });
	if (action === 'join') presence.join(ws, room, ctx.platform);
	if (action === 'count') result = presence.count(room);
	if (action === 'leave-test') {
		ws.end(1000, 'reload');
		return;
	}
	ctx.platform.send(ws, 'rpc', 'reply', { result, nonce });
}
