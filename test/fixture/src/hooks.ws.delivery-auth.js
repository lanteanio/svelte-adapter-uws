import { createReplay } from 'svelte-adapter-uws/plugins/replay';

// Ids starting with `async-` are decided asynchronously, every other id
// synchronously. `hold` parks one id's next decisions until `revoke`,
// `release` or its optional timer. The `control` and `system` topics are
// always admitted; a binary frame must name an application topic.
const revoked = new Set();
const held = new Map();
const contexts = new Map();
const nested = new Set();
const replayEnds = [];
const closedIds = new Set();
const drainsAfterClose = [];
let binaryNest = null;
const replay = createReplay({ size: 1000 });
const APPLICATION_TOPICS = new Set(['scan']);
const encode = (prefix, data) => new TextEncoder().encode(prefix + data.nonce);
const bin = { capability: 'fixture.delivery-bin:1', schemaVersion: 1, encode: (_e, d) => encode('bin:', d) };
const shared = { capability: 'fixture.delivery-shared:1', schemaVersion: 1, shared: true, encode: (_e, d) => encode('shared:', d) };
const stateful = {
	capability: 'fixture.delivery-state:1',
	schemaVersion: 1,
	state: { onAttach: () => ({}) },
	encode: (_e, d) => encode('state:', d.updates ? d.updates[0] : d)
};
// No client advertises this one, so its batches take the JSON lane.
const solo = { ...stateful, capability: 'fixture.delivery-solo:1' };

export function upgrade({ cookies }) { return { id: cookies?.token || 'operator' }; }
export function subscribe(ws) { return !revoked.has(ws.getUserData().id); }
export function close(ws, { platform }) {
	const id = ws.getUserData().id;
	closedIds.add(id);
	// A leave notice, as an application publishes from its close hook.
	if (id.startsWith('leave-')) platform.publish('scan', 'left', { nonce: 'left-' + id });
}
export function drain(ws) {
	const id = ws.getUserData().id;
	if (closedIds.has(id)) drainsAfterClose.push(id);
}

function admitted(ws, delivery) {
	// An access list that knows only application events. The adapter's own gap
	// and truncation markers must never be shown to it; the replay plugin's
	// msg and end frames (end may carry truncated: true) are application data.
	if (delivery.kind === 'replay' && (delivery.event === 'gap' || delivery.event === 'truncated')) return false;
	if (delivery.topic === 'control' || delivery.topic === 'system') return true;
	if (delivery.binary && !APPLICATION_TOPICS.has(delivery.topic)) return false;
	return !revoked.has(ws.getUserData().id);
}

// A publish issued while deciding: it must reach every socket after the whole
// call being decided.
function nest(platform, name) {
	nested.add(name);
	platform.publish('scan', 'after-' + name, { nonce: 'after-' + name });
}

export function init({ platform }) {
	for (const codec of [bin, shared, stateful]) platform.registerWireCodec(codec);
	platform.authorizeDelivery((ws, delivery) => {
		if (delivery.binary && binaryNest !== null) {
			const name = binaryNest;
			binaryNest = null;
			nest(platform, name);
		}
		if (typeof delivery.event === 'string' && delivery.event.startsWith('nest-') && !nested.has(delivery.event)) {
			nest(platform, delivery.event);
		}
		if (typeof delivery.event === 'string' && delivery.event.startsWith('ctx-')) {
			let seen = contexts.get(delivery.event);
			if (!seen) contexts.set(delivery.event, seen = new Set());
			seen.add(delivery);
		}
		if (delivery.kind === 'replay' && delivery.event === 'end') replayEnds.push({ topic: delivery.topic, data: delivery.data });
		const id = ws.getUserData().id;
		const pause = held.get(id);
		if (pause) return pause.promise.then(() => admitted(ws, delivery));
		if (id.startsWith('async-')) return Promise.resolve().then(() => admitted(ws, delivery));
		return admitted(ws, delivery);
	}, { timeoutMs: 60000 });
}

function release(id) {
	held.get(id)?.resolve();
	held.delete(id);
}
// A test that has no socket left to ask through releases a hold directly.
globalThis[Symbol.for('fixture.delivery-auth.release')] = release;

function each(platform, target, fn) {
	platform.forEachSubscriber('scan', (socket) => { if (target === undefined || socket.getUserData().id === target) fn(socket); });
}

export function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type === 'raw-publish') {
		ws.publish('raw-topic', 'raw-publication');
	} else if (msg.type === 'revoke') {
		revoked.add(msg.id);
		release(msg.id);
		platform.send(ws, 'control', 'revoked', msg.id);
	} else if (msg.type === 'hold') {
		let resolve;
		const promise = new Promise(r => { resolve = r; });
		held.set(msg.id, { promise, resolve });
		if (msg.ms) setTimeout(() => release(msg.id), msg.ms);
		platform.send(ws, 'control', 'held', msg.id);
	} else if (msg.type === 'release') {
		release(msg.id);
		platform.send(ws, 'control', 'released', msg.id);
	} else if (msg.type === 'arm-binary-nest') {
		binaryNest = msg.nonce;
		platform.send(ws, 'control', 'armed', msg.nonce);
	} else if (msg.type === 'contexts') {
		platform.send(ws, 'control', 'contexts', { event: msg.event, distinct: contexts.get(msg.event)?.size ?? 0 });
	} else if (msg.type === 'replay-ends') {
		platform.send(ws, 'control', 'replay-ends', replayEnds.filter((end) => end.topic === msg.topic));
	} else if (msg.type === 'drains') {
		platform.send(ws, 'control', 'drains', drainsAfterClose);
	} else if (msg.type === 'burst') {
		for (let i = 0; i < msg.count; i++) platform.send(ws, 'scan', 'burst', { nonce: msg.nonce, i });
	} else if (msg.type === 'replay') {
		for (let i = 0; i < msg.count; i++) replay.publish(platform, 'feed-' + msg.nonce, 'row', { i });
		replay.replay(ws, 'feed-' + msg.nonce, 0, platform);
	} else if (msg.type === 'coalesce') {
		each(platform, msg.target, (socket) => {
			for (let i = 1; i <= msg.count; i++) platform.sendCoalesced(socket, { key: 'latest', topic: 'scan', event: 'coalesce', data: i });
		});
	} else if (msg.type === 'buffered') {
		each(platform, msg.target, (socket) => platform.send(ws, 'control', 'buffered', platform.bufferedAmount(socket)));
	} else if (msg.type === 'big') {
		each(platform, msg.target, (socket) => platform.send(socket, 'scan', 'big', 'x'.repeat(msg.size)));
	} else if (msg.type === 'pressure') {
		const p = platform.pressure;
		platform.send(ws, 'control', 'pressure', { maxBufferedBytes: p.maxBufferedBytes, droppedFrames: p.droppedFrames, n: msg.n });
	} else if (msg.type === 'advise') {
		platform.adviseReconnect({ windowMs: 50, close: true });
	} else if (msg.type === 'kick') {
		platform.send(ws, 'system', 'kicked', msg.nonce);
		ws.end(4001, 'kicked');
	} else if (msg.type === 'publish') {
		const event = { topic: 'scan', event: msg.nonce, data: { secret: msg.nonce, nonce: msg.nonce } };
		const second = { ...event, event: msg.nonce + '-second', data: { secret: msg.nonce, nonce: msg.nonce + '-second' } };
		if (msg.mode === 'batch') platform.publishBatched([event, { ...event, event: msg.nonce + '-second' }]);
		else if (msg.mode === 'batchCall') platform.batch([event, second]);
		else if (msg.mode === 'coalesced') each(platform, undefined, socket => platform.sendCoalesced(socket, { ...event, key: msg.nonce }));
		else if (msg.mode === 'replay') each(platform, undefined, socket => platform.send(socket, '__replay:scan', 'msg', event));
		else if (msg.mode === 'game') platform.publishGame(ws, 'scan', event.event, event.data);
		else if (msg.mode === 'sendTo') platform.sendTo(() => true, 'scan', event.event, event.data);
		else if (msg.mode === 'request') each(platform, undefined, socket => { platform.request(socket, msg.nonce, event.data).catch(() => {}); });
		else if (msg.mode === 'request-report') {
			each(platform, msg.target, socket => {
				platform.request(socket, msg.nonce, event.data).catch((err) => platform.send(ws, 'control', 'request-failed', err.message));
			});
		}
		else if (msg.mode === 'wire') platform.publishWire('scan', event.event, event.data, bin);
		else if (msg.mode === 'shared') platform.publishWire('scan', event.event, event.data, shared);
		else if (msg.mode === 'state') platform.publishWire('scan', event.event, event.data, stateful);
		else if (msg.mode === 'sendWire') each(platform, undefined, socket => platform.sendWire(socket, 'scan', event.event, event.data, bin));
		else if (msg.mode === 'wireBatch') platform.publishWireBatch('scan', event.event, [{ data: event.data }], stateful);
		else if (msg.mode === 'wireBatch2') platform.publishWireBatch('scan', event.event, [{ data: event.data }, { data: second.data }], solo);
		else if (msg.mode === 'wireBatch2Walk') platform.publishWireBatch('scan', event.event, [{ data: event.data }, { data: second.data }], stateful);
		else if (msg.mode === 'sendWireBatch') each(platform, undefined, socket => platform.sendWireBatch(socket, 'scan', event.event, [{ data: event.data }], stateful));
		else platform.publish(event.topic, event.event, event.data);
	}
}
