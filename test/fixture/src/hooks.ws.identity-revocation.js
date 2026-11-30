import { createRevocation } from 'svelte-adapter-uws/plugins/revocation';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';

const room = 'fixture-room';
const presence = createPresence({ grace: 60_000, select: (data) => ({ id: data.identity }) });
const registry = createRevocation({
	key: data => data.identity,
	releaseHeld: identity => presence.releaseHeld(room, identity)
});

export function upgrade({ url }) {
	return { identity: new URL(url, 'http://fixture.invalid').searchParams.get('id') };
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
	const { action, identity, reason, nonce } = JSON.parse(Buffer.from(ctx.data).toString());
	let result;
	if (action === 'revoke') result = registry.revoke(identity, { reason, keep: ws });
	if (action === 'join') presence.join(ws, room, ctx.platform);
	if (action === 'count') result = presence.count(room);
	if (action === 'leave-test') {
		ws.end(1000, 'reload');
		return;
	}
	ctx.platform.send(ws, 'rpc', 'reply', { result, nonce });
}
