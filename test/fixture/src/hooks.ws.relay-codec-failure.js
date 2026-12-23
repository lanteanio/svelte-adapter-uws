// Codecs that fail only when re-encoding a frame relayed from another worker
// (data.origin is the publishing thread), so the publishing worker never sees
// the failure. A stateful codec fails only for connections joined as unhealthy.
import { threadId } from 'node:worker_threads';
const codecs = new Map();
const seen = [];
let unwatch;
let restarts = 0;
export function init({ platform }) {
	for (const kind of ['stateless', 'stateful', 'baseline', 'shared']) for (const failure of ['throw', 'invalid', 'version']) {
		const capability = 'relay.' + kind + '.' + failure + ':1';
		const codec = {
			capability, schemaVersion: 1,
			encode(_event, data, state) {
				if (failure === 'version') (state ?? codec).schemaVersion = data.fault && data.origin !== threadId && !state?.healthy ? 128 : 1;
				else if (data.fault && data.origin !== threadId && !state?.healthy) {
					if (failure === 'throw') throw new Error('private payload must not be logged');
					return { invalid: true };
				}
				return new Uint8Array([data.marker]);
			}
		};
		if (kind === 'stateful') codec.state = { onAttach(ws) { return { healthy: ws.getUserData().healthy }; } };
		if (kind === 'baseline') codec.state = { onAttach() { return null; } };
		if (kind === 'shared') codec.shared = true;
		codecs.set(capability, codec);
		platform.registerWireCodec(codec);
	}
}
export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	const reply = (event, data = {}) => platform.send(ws, 'probe', event, { ...data, nonce: msg.nonce });
	if (msg.type === 'whoami') reply('whoami', { threadId });
	else if (msg.type === 'join') {
		ws.getUserData().healthy = msg.healthy;
		reply('joined', { denial: await platform.subscribe(ws, msg.topic) });
	} else if (msg.type === 'publish') {
		platform.publishWire(msg.topic, 'update', { marker: msg.marker, fault: msg.fault, origin: threadId, refusedBy: msg.refusedBy }, codecs.get(msg.capability), { seq: false });
		reply('published');
	} else if (msg.type === 'watch') {
		const watch = platform[Symbol.for('adapter-uws.platform.relay-watch')];
		watch(msg.topic, () => { throw new Error('a watcher that fails'); });
		// Built anew by each event it gets. Gives up if one event comes again and again.
		let stop;
		const restart = () => { if (++restarts < 1000) { stop(); stop = watch(msg.topic, restart); } };
		stop = watch(msg.topic, restart);
		unwatch = watch(msg.topic, (message) => { seen.push(message); });
		reply('watching');
	} else if (msg.type === 'unwatch') {
		unwatch();
		reply('unwatched');
	} else if (msg.type === 'seen') {
		reply('seen', { seen: seen.splice(0), restarts });
	} else if (msg.type === 'observe') {
		const log = [];
		platform.observeDelivery((delivery) => {
			log.push(delivery);
			if (delivery.data.refusedBy === threadId) return false;
			return (accepted) => { log.push(accepted); };
		});
		ws.getUserData().observed = log;
		reply('observing');
	} else if (msg.type === 'observed') {
		reply('observed', { log: ws.getUserData().observed.splice(0) });
	} else if (msg.type === 'tick') {
		// The interval drifts against the timers the server itself runs each second.
		const timer = setInterval(() => {
			platform.publish('ticks', 'update', { sent: Date.now() }, { seq: false });
			if (--msg.count === 0) clearInterval(timer);
		}, 730);
		reply('ticking');
	} else if (msg.type === 'mixed') {
		const { topic, refusedBy } = msg;
		const single = {
			publish: (marker) => platform.publish(topic, 'update', { marker, refusedBy }, { seq: false }),
			batch: (marker) => platform.batch([{ topic, event: 'update', data: { marker, refusedBy }, options: { seq: false } }]),
			relayCoalesced: (marker) => platform.relayCoalesced(topic, 'update', { marker, refusedBy }, String(marker))
		}[msg.call];
		single(1);
		platform.publishBatched([{ topic, event: 'update', data: { marker: 2, refusedBy }, options: { seq: false } }]);
		single(3);
		reply('mixed');
	}
}
