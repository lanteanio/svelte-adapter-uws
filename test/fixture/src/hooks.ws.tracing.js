import { threadId } from 'node:worker_threads';

export { admin, authenticate } from './hooks.ws.hookcrash.js';
export function subscribe() { return true; }

const seen = [];
const deferredContext = { traceparent: '00-78166b3993464b47b8e4b730bf619f4c-9a9be04ce5c8224a-00' };
export function init({ platform }) {
	platform.authorizeDelivery((_ws, frame) => {
		if (frame.topic === 'traced') seen.push([frame.event, platform.trace.current()]);
		if (frame.event === 'trigger') {
			platform.trace.withContext(deferredContext, () => platform.publish('traced', 'deferred-single', 5, { seq: false }));
			platform.trace.withContext(deferredContext, () => platform.relayCoalesced('traced', 'deferred-coalesced', 7, 'later'));
			platform.trace.withContext(null, () => platform.publish('traced', 'deferred-latest', 6, { seq: false }));
		}
		return true;
	});
}

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'whoami') platform.send(ws, 'probe', 'whoami', { threadId, nonce: msg.nonce });
	if (msg.type === 'observed') platform.send(ws, 'probe', 'observed', seen.splice(0));
	if (msg.type === 'publish-traced') {
		const [a, b] = msg.contexts;
		platform.trace.withContext(a, () => platform.publish('traced', 'single', 'z'.repeat(930), { seq: false }));
		platform.trace.withContext(b, () => platform.relayCoalesced('traced', 'latest', 2, 'point'));
		platform.trace.withContext(null, () => platform.publish('traced', 'detached', 3, { seq: false }));
		platform.trace.withContext(a, () => platform.publishBatched([{ topic: 'traced', event: 'group', data: 4, options: { seq: false } }]));
		// Decided on this worker only, so what the policy publishes reaches the other one by relay.
		platform.trace.withContext(a, () => platform.send(ws, 'probe', 'trigger', null));
	}
	if (msg.type === 'rpc') {
		await Promise.resolve();
		platform.trace.run('rpc.test', {}, () => platform.send(ws, 'probe', 'rpc', msg.id));
	}
}
