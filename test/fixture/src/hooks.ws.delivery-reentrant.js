import { checkPolicyPublication } from './lib/server/policy-publication-check.js';

// Policy-issued operations must retain the enclosing call's delivery order.
let armed = null;
let checkPolicyValue = null;
let held = null;
const sockets = new Map();
const encode = (event, data, state) => new TextEncoder().encode(JSON.stringify({
	event, nonce: (data.updates ? data.updates[0] : data).nonce, ordinal: state ? ++state.ordinal : null
}));
const stateless = { capability: 'ordering.stateless:1', schemaVersion: 1, encode };
const shared = { ...stateless, capability: 'ordering.shared:1', shared: true };
const stateful = {
	capability: 'ordering.stateful:1', schemaVersion: 1,
	state: { onAttach: () => ({ ordinal: 0 }) }, encode
};

export function upgrade({ cookies }) { return { id: cookies?.token || 'anonymous' }; }
export function open(ws) { sockets.set(ws.getUserData().id, ws); }
export function close(ws) { sockets.delete(ws.getUserData().id); }
export function subscribe() { return true; }

export function init({ platform }) {
	const capturedPublish = platform.publish;
	const capturedTopic = platform.topic('cached-helper');
	for (const codec of [stateless, shared, stateful]) platform.registerWireCodec(codec);
	platform.authorizeDelivery((ws, delivery) => {
		if (delivery.event === 'trigger' && checkPolicyValue !== null) {
			const check = checkPolicyValue;
			checkPolicyValue = null;
			check();
		}
		if (armed !== null && ws.getUserData().id === armed.id) {
			const next = armed;
			armed = null;
			const value = { nonce: next.nonce };
			let result;
			if (next.nestedMode === 'cached-publish') capturedPublish(next.topic, 'nested', value);
			else if (next.nestedMode === 'cached-topic') capturedTopic.publish('nested', value);
			else if (next.nestedMode === 'send-wire' || next.nestedMode === 'drop-send-wire') {
				result = platform.sendWire(sockets.get(next.target), next.topic, 'nested', value, stateful);
			} else if (next.nestedMode === 'send-wire-batch') {
				result = platform.sendWireBatch(sockets.get(next.target), next.topic, 'nested', [{ data: value }], stateful);
			} else if (next.nestedMode === 'game') result = platform.publishGame(ws, next.topic, 'nested', value);
			else if (next.nestedWire) platform.publishWire(next.topic, 'nested', value, stateful);
			else platform.publish(next.topic, 'nested', value);
			if (result !== undefined) platform.send(ws, 'control', 'queued-result', { nonce: next.nonce, result });
		}
		if (held !== null && ws.getUserData().id === held.id) return held.promise;
		return true;
	}, { maxPendingBytes: 128 });
}

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'check-policy-value') {
		let report;
		const check = () => { report = checkPolicyPublication(ws, platform, msg, stateless); };
		if (msg.deferred) {
			checkPolicyValue = check;
			try { platform.publish(msg.topic, 'trigger', null, { seq: false }); }
			finally { checkPolicyValue = null; }
		} else check();
		if (msg.lane === 'publishGame') platform.publishGame(null, msg.topic, 'next', null);
		else platform.publish(msg.topic, 'next', null, { seq: true });
		platform.send(ws, 'control', 'checked', { topic: msg.topic, ...report() });
		return;
	}
	if (msg.type === 'release-held') {
		const pending = held;
		held = null;
		pending?.release(true);
		platform.send(ws, 'control', 'released', { nonce: msg.nonce });
		return;
	}
	if (msg.type === 'send-after') {
		platform.sendWire(sockets.get(msg.target), msg.topic, 'after', { nonce: msg.nonce }, stateful);
		return;
	}
	if (msg.type !== 'publish-ordered') return;
	if (msg.nestedMode === 'drop-send-wire') {
		let release;
		const promise = new Promise(resolve => { release = resolve; });
		held = { id: msg.target, promise, release };
	}
	armed = { id: ws.getUserData().id, topic: msg.topic, nonce: msg.nonce, nestedWire: msg.nestedWire === true, nestedMode: msg.nestedMode, target: msg.target };
	const value = { nonce: msg.nonce };
	if (msg.mode === 'wire-json') platform.publishWire(msg.topic, 'outer', value, stateful);
	else if (msg.mode === 'wire-stateless') platform.publishWire(msg.topic, 'outer', value, stateless);
	else if (msg.mode === 'wire-shared') platform.publishWire(msg.topic, 'outer', value, shared);
	else if (msg.mode === 'wire-stateful') platform.publishWire(msg.topic, 'outer', value, stateful);
	else if (msg.mode === 'wire-batch') platform.publishWireBatch(msg.topic, 'outer', [{ data: value }], stateful);
	else if (msg.mode === 'batch') platform.publishBatched([{ topic: msg.topic, event: 'outer', data: value }]);
	else platform.publish(msg.topic, 'outer', value);
}
