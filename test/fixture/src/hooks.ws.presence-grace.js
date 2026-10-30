// Presence with a reconnect grace window, plus a close audit lane.
//
// Every close publishes { token, code, leave } on the `audit` topic before the
// presence hook runs, so a suite can read the close context the runtime built
// from a client that subscribed to `audit`. Identity is the `token` query
// parameter, so each real client picks its own presence key. The heartbeat is
// off so every roster change reaches a peer as exactly one diff.
import { createPresence } from 'svelte-adapter-uws/plugins/presence';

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

export const subscribe = presence.hooks.subscribe;
export const unsubscribe = presence.hooks.unsubscribe;
export const message = presence.hooks.message;

export function close(ws, ctx) {
	let token = null;
	try { token = ws.getUserData().token ?? null; } catch { /* closed */ }
	ctx.platform.publish('audit', 'closed', { token, code: ctx.code, leave: ctx.leave }, { seq: false });
	presence.hooks.close(ws, ctx);
}
