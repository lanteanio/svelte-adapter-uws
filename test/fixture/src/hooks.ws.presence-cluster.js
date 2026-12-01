// Presence wired with a short heartbeat and a worker-thread probe, for the
// two-worker cluster isolation suite. Connections without an `id` query param
// omit the dedup key so each worker exercises its own `__conn:N` counter.
import { threadId } from 'node:worker_threads';
import { createPresence } from 'svelte-adapter-uws/plugins/presence';

const presence = createPresence({
	heartbeat: 150,
	topicThrottle: 0,
	binary: process.env.PRESENCE_BINARY !== '0',
	select: (userData) => (userData.id
		? { id: userData.id, name: userData.name }
		: { name: userData.name })
});

export function upgrade({ url }) {
	let id = null;
	let name = null;
	let observer = false;
	try {
		const params = new URL(String(url), 'http://fixture.invalid').searchParams;
		id = params.get('id');
		name = params.get('name');
		observer = params.get('observer') === '1';
	} catch { /* none */ }
	if (observer) return { observer: true };
	return id ? { id, name: name || id } : { name: name || 'anon' };
}

export function subscribe(ws, topic, ctx) {
	// Passive observers authorize presence-snapshot without joining the roster.
	if (ws.getUserData()?.observer) return;
	return presence.hooks.subscribe(ws, topic, ctx);
}

export const unsubscribe = presence.hooks.unsubscribe;

export function message(ws, ctx) {
	if (presence.hooks.message(ws, ctx)) return;
	let env = ctx.msg;
	if (!env) { try { env = JSON.parse(Buffer.from(ctx.data).toString()); } catch { return; } }
	if (env?.type === 'whoami') {
		ctx.platform.send(ws, 'probe', 'whoami', { nonce: env.nonce, threadId });
	}
}

export function close(ws, ctx) {
	presence.hooks.close(ws, ctx);
}
