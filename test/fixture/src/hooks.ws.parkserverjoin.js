import { trackedSubscribe } from 'svelte-adapter-uws/subscriptions';

const states = new WeakMap();

export function open(ws) {
	states.set(ws, { release: null, serverGrant: false, unsubscribes: 0 });
}

export function subscribe(ws, topic, { platform }) {
	const state = states.get(ws);
	if (state.serverGrant) return;
	if (state.release) throw new Error('subscription already waiting');
	return new Promise((resolve) => {
		state.release = () => resolve('FORBIDDEN');
		platform.send(ws, 'probe', 'parked', { topic });
	});
}

export function unsubscribe(ws) {
	states.get(ws).unsubscribes++;
}

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	const state = states.get(ws);
	if (msg.type === 'join') {
		let allowed;
		if (msg.method === 'platform') {
			state.serverGrant = true;
			try { allowed = await platform.subscribe(ws, msg.topic) === null; }
			finally { state.serverGrant = false; }
		} else {
			allowed = trackedSubscribe(ws, msg.topic);
		}
		platform.send(ws, 'probe', 'joined', { allowed, count: platform.subscribers(msg.topic) });
	}
	if (msg.type === 'release') {
		const release = state.release;
		state.release = null;
		release?.();
	}
	if (msg.type === 'inspect') {
		platform.publish(msg.topic, 'after-denial', { nonce: msg.nonce });
		platform.send(ws, 'probe', 'inspected', {
			nonce: msg.nonce,
			count: platform.subscribers(msg.topic),
			unsubscribes: state.unsubscribes
		});
	}
}
