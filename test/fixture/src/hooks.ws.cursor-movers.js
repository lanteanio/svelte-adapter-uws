// Two cursor trackers with a small per-tick mover bound, for the maxMovers
// suite. Topic `queue` uses maxMovers 1 on a slow tick, every other topic
// maxMovers 3. Clients join with {type:'join', topic, nonce}, fence their own
// frames with {type:'ping', nonce} and read the tracker counters with
// {type:'stats', topic, nonce}; replies arrive on the `rpc` topic.
import { createCursor } from 'svelte-adapter-uws/plugins/cursor';

export const TICK_MS = 150;
export const QUEUE_TICK_MS = 600;

const wide = createCursor({ throttle: 0, topicThrottle: TICK_MS, maxMovers: 3 });
const narrow = createCursor({ throttle: 0, topicThrottle: QUEUE_TICK_MS, maxMovers: 1 });
const pick = (topic) => (String(topic).replace(/^__cursor:/, '') === 'queue' ? narrow : wide);

let next = 0;

export function upgrade() {
	return { id: 'user-' + ++next };
}

export function message(ws, ctx) {
	let request;
	try { request = JSON.parse(Buffer.from(ctx.data).toString()); } catch { return; }
	const reply = (event, data) => { try { ctx.platform.send(ws, 'rpc', event, data); } catch { /* closed */ } };
	if (request.type === 'join') {
		pick(request.topic).attach(ws, request.topic, ctx.platform).then(
			() => reply('attached', { nonce: request.nonce }),
			() => reply('attach-failed', { nonce: request.nonce })
		);
		return;
	}
	if (request.type === 'ping') return reply('pong', { nonce: request.nonce });
	if (request.type === 'stats') return reply('stats', { nonce: request.nonce, stats: pick(request.topic).stats() });
	pick(request.topic).hooks.message(ws, ctx);
}

export function subscribe(ws, topic, ctx) {
	return pick(topic).hooks.subscribe(ws, topic, ctx);
}

export function close(ws, ctx) {
	wide.hooks.close(ws, ctx);
	narrow.hooks.close(ws, ctx);
}
