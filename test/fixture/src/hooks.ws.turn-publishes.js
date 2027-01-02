// One message says what the hook does, step by step. For every client with a name
// the hook keeps what has to reach it, as the transport answers who is on a topic
// at that moment. The test compares that with what did arrive.

import { threadId } from 'node:worker_threads';

/** @type {Map<string, { ws: any, due: string[] }>} */
const clients = new Map();
const text = new TextDecoder(), bytes = new TextEncoder();
const numbers = new Map();
const wire = { capability: 'steps:1', schemaVersion: 1, shared: true, encode: (/** @type {string} */ _event, /** @type {any} */ data) => bytes.encode(String(data.n)) };

/** @param {string} topic */
function readers(topic) {
	return [...clients.values()].filter(({ ws }) => { try { return ws.isSubscribed(topic); } catch { return false; } });
}

/** @param {string} topic @param {any} n @returns {boolean} whether somebody has to get it */
function due(topic, n) {
	const seq = (numbers.get(topic) ?? 0) + 1;
	numbers.set(topic, seq);
	const list = readers(topic);
	for (const client of list) client.due.push(`${topic} ${n} #${seq}`);
	return list.length > 0;
}

/** What a step does. It answers false when the call did not answer what it has to. */
const steps = {
	pub: (platform, _target, topic, n) => due(topic, n) === platform.publish(topic, 'e', { n }),
	kilo: (platform, _target, topic, n) => due(topic, n) === platform.publish(topic, 'e', { n, p: 'k'.repeat(1000) }, { compress: false }),
	big: (platform, _target, topic, n) => due(topic, n) === platform.publish(topic, 'e', { n, p: 'b'.repeat(20000) }, { compress: false }),
	zip: (platform, _target, topic, n) => due(topic, n) === platform.publish(topic, 'e', { n, p: 'z'.repeat(1200) }),
	other: (platform, _target, topic, n) => due(topic, n) === platform.publish(topic, 'data: {\u00fc', { n, data: '"data":' }),
	binary: (platform, _target, topic, n) => due('shared-' + topic, n) === platform.publishWire('shared-' + topic, 'e', { n }, wire),
	batch(platform, _target, topic, n) {
		due(topic, n);
		due('t0', n + 'b');
		platform.publishBatched([{ topic, event: 'e', data: { n } }, { topic: 't0', event: 'e', data: { n: n + 'b' } }]);
		return true;
	},
	send(platform, target, _topic, n) { target.due.push('own ' + n); return platform.send(target.ws, 'own', 'e', { n }) !== 2; },
	raw(_platform, target, _topic, n) { target.due.push('raw ' + n); return target.ws.send(JSON.stringify({ topic: 'raw', event: 'e', data: { n } }), false) !== 2; },
	sub: (platform, target, topic) => platform.subscribe(target.ws, topic) !== undefined,
	unsub: (platform, target, topic) => { platform.unsubscribe(target.ws, topic); return true; },
	join: (_platform, target, topic) => target.ws.subscribe(topic) === true,
	leave(_platform, target, topic) { const on = target.ws.isSubscribed(topic); return target.ws.unsubscribe(topic) === on; },
	count: (platform, _target, topic) => platform.subscribers(topic) === readers(topic).length,
	buffered: (platform, target) => platform.bufferedAmount(target.ws) >= 0,
	end(_platform, target) { target.due.push('closed 4001'); target.ws.end(4001, 'bye'); return true; },
	close(_platform, target) { target.due.push('closed 1006'); target.ws.close(); return true; }
};

/** @param {any} ws @param {any} context */
export function message(ws, { data, platform }) {
	const order = JSON.parse(text.decode(data));
	if (order.name) {
		clients.set(order.name, { ws, due: [] });
		for (const topic of order.topics) platform.subscribe(ws, topic);
		return platform.send(ws, 'control', 'named', threadId);
	}
	const run = () => {
		const wrong = [];
		for (const [what, name, topic, n] of order.steps ?? []) {
			const target = clients.get(name);
			if (!target && what in { send: 1, raw: 1, sub: 1, unsub: 1, join: 1, leave: 1, buffered: 1, end: 1, close: 1 }) continue;
			if (!steps[what](platform, target, topic, n)) wrong.push([what, name, topic, n]);
		}
		if (wrong.length > 0) platform.send(ws, 'control', 'wrong', wrong);
		// What a test wants to do by itself runs in the same process.
		for (let n = 0, p = 'x'.repeat(order.size ?? 0); n < order.all; n++) platform.publish('t0', 'e', { n, p }, { seq: false, compress: false });
		if (order.load) load = setInterval(() => { for (let i = 0; i < 100; i++) platform.publish('load', 'e', { n: loaded++ }, { seq: false, relay: false }); }, 2);
		if (order.call) globalThis.__turnPublishes(ws, platform, clients);
		if (order.report) platform.send(ws, 'control', 'due', Object.fromEntries([...clients, ...gone].map(([key, client]) => [key, client.due])));
	};
	if (order.later) return Promise.resolve().then(run);
	run();
}

const gone = new Map();
/** @type {any} */
let load;
let loaded = 0;

/** @param {any} ws @param {any} context */
export function close(ws, { platform }) {
	for (const [name, client] of clients) {
		if (client.ws !== ws) continue;
		clients.delete(name);
		gone.set(name, client);
		// A close hook tells the others, in the middle of a step.
		steps.pub(platform, undefined, 't0', 'left ' + name);
	}
}

/** The last words of a server have to arrive as well. @param {any} context */
export function shutdown({ platform }) {
	clearInterval(load);
	for (let n = 0; n < 200; n++) platform.publish('bye', 'e', { n }, { seq: false, relay: false });
}
