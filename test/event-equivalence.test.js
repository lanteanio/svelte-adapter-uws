import { on } from 'node:events';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { HELLO_OK_CAP, parseBinaryFrame } from '../src/runtime/wire.js';
import { createTestServer } from '../src/testing.js';
import { hasUWS } from './helpers/real-runtime.js';

const topics = ['a', 'b', 'c'];

// A decline leaves the per-connection frame number untouched. Declining just
// the group for "step" also exercises the individual binary fallback.
function encode(event, data, state) {
	if (event.startsWith('text') || event === 'step-batch') return null;
	return Buffer.from(JSON.stringify([event, data, state ? ++state.n : 0]));
}

const codecs = [
	{ capability: 'room.single:1', schemaVersion: 1, encode },
	{ capability: 'room.shared:1', schemaVersion: 2, encode, shared: true },
	{ capability: 'room.state:1', schemaVersion: 3, encode, state: { onAttach: () => ({ n: 0 }) } }
];
const binary = codecs.map(codec => codec.capability);
const caps = { json: null, batch: ['batch'], binary, both: ['batch', ...binary] };

function generate(seed) {
	let state = seed;
	const pick = list => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return list[Math.floor(state / 4294967296 * list.length)];
	};
	const value = () => pick([
		null, false, -0, NaN, pick([-42, 0.125, 70000]), new Date(state),
		'', '"\\\n', '\u00fc', 'x'.repeat(300), [state, undefined, { ok: true }],
		{ x: state, y: [null, 'a'], omitted: undefined }
	]);
	return Array.from({ length: 40 }, () => {
		const method = pick(['publish', 'batch', 'publishBatched', 'publishWire', 'publishWireBatch']);
		const wire = method.startsWith('publishWire') ? pick(codecs) : null;
		const topic = pick(topics);
		const event = pick(['move', method === 'publishWireBatch' ? 'step' : 'set', 'text', 'tick']);
		const count = method === 'publish' || method === 'publishWire' ? 1 : pick([1, 2, 3, 4]);
		const seq = pick([undefined, true, false, method === 'publishWireBatch' ? undefined : state + 1]);
		const exclude = !!wire && pick([false, false, true]);
		const entries = Array.from({ length: count }, (_, i) => ({
			topic: wire ? topic : pick(topics), event: wire ? event : pick(['add', 'set', '\u00fc']),
			data: value(), options: { seq: typeof seq === 'number' ? seq + i : seq }
		}));
		return { method, entries, wire, exclude };
	});
}

async function connect(server, prefix, kind, held, viaServer) {
	const ws = server.track(new WebSocket(server.wsUrl));
	const inbox = on(ws, 'message', { close: ['close'], signal: AbortSignal.timeout(10000) });
	const send = message => ws.send(JSON.stringify(message));
	async function read() {
		const next = await inbox.next();
		if (next.done) throw new Error(prefix + kind + ' closed early');
		const [raw, isBinary] = next.value;
		return isBinary ? parseBinaryFrame(raw) : JSON.parse(raw.toString());
	}
	expect((await read()).type).toBe('welcome');
	// Connections open one at a time so this is also the exclusion target.
	const socket = [...server.wsConnections].at(-1);
	if (caps[kind]) {
		send({ type: 'hello', caps: [...caps[kind], HELLO_OK_CAP] });
		expect((await read()).type).toBe('hello-ok');
	}
	for (const name of held) {
		const topic = prefix + name;
		if (viaServer) socket.subscribe(topic);
		else {
			send({ type: 'subscribe', topic, ref: 1 });
			expect(await read()).toMatchObject({ type: 'subscribed', topic });
		}
	}
	return { read, socket, kind, held, prefix, ids: new Map(), serial: 0, batches: 0, binary: 0 };
}

async function receive(client, seed, counts) {
	const { prefix, ids, kind } = client;
	const label = 'seed ' + seed + ' ' + prefix + kind;
	const seen = [];
	function add(topic, event, data, seq) {
		if (!topic?.startsWith(prefix)) throw new Error(label + ' unexpected topic ' + topic);
		seen.push({ topic: topic.slice(prefix.length), event, data, seq });
	}
	for (;;) {
		const frame = await client.read().catch(error => {
			throw new Error(label + ' waiting for the end marker', { cause: error });
		});
		if (frame.event === 'end' && frame.data === seed) return seen;
		if (frame.type === 'wire-id') ids.set(frame.id, frame.topic);
		else if (frame.type === 'batch') {
			if (!caps[kind]?.includes('batch')) throw new Error(label + ' unexpected batch');
			counts.batch++;
			client.batches++;
			for (const e of frame.events) add(e.topic, e.event, e.data, e.seq);
		} else if (frame.payload) {
			const form = ['single', 'shared', 'stateful'][frame.schemaVersion - 1];
			if (!form || !caps[kind]?.includes(binary[frame.schemaVersion - 1])) {
				throw new Error(label + ' unexpected binary schema ' + frame.schemaVersion);
			}
			const [event, data, serial] = JSON.parse(Buffer.from(frame.payload).toString());
			client.binary++;
			const topic = ids.get(frame.topicId);
			if (form === 'stateful') expect(serial, label).toBe(++client.serial);
			if (event.endsWith('-batch')) {
				expect(form, label).toBe('stateful');
				counts.binaryBatch++;
				// A stateful group carries the final sequence number.
				data.updates.forEach((value, i) => add(topic, event.slice(0, -6), value,
					frame.seq ? frame.seq - data.updates.length + 1 + i : undefined));
			} else {
				counts[form]++;
				if (form === 'stateful' && event === 'step') counts.groupFallback++;
				add(topic, event, data, frame.seq || undefined);
			}
		} else {
			counts.json++;
			if (frame.event === 'text' && caps[kind]?.includes(binary[0])) counts.declined++;
			add(frame.topic, frame.event, frame.data, frame.seq);
		}
	}
}

function publish(platform, room, calls, seed) {
	for (const { method, entries, wire, exclude } of calls) {
		const messages = entries.map(e => ({ ...e, topic: room.prefix + e.topic }));
		const { topic, event, data } = messages[0];
		const options = { ...messages[0].options };
		if (exclude && room.clients.length > 1) options.excludeWs = room.clients.at(-1).socket;
		if (method === 'publish') platform.publish(topic, event, data, options);
		else if (method === 'publishWire') platform.publishWire(topic, event, data, wire, options);
		else if (method === 'publishWireBatch') platform.publishWireBatch(topic, event, entries.map(e => ({ data: e.data })), wire, options);
		else platform[method](messages);
	}
	for (const topic of new Set(room.clients.map(c => c.held[0]))) {
		platform.publish(room.prefix + topic, 'end', seed, { seq: false });
	}
}

async function compare(platform, rooms, calls, seed, counts) {
	// The first room has a single plain JSON reader on every topic. Its
	// sequence numbers include even the events suppressed for one sender.
	const [plain, ...audiences] = rooms;
	publish(platform, plain, calls, seed);
	const expected = await receive(plain.clients[0], seed, counts);
	const sent = calls.flatMap(call => call.entries.map(({ topic, event, data }) => ({ topic, event, data })));
	expect(expected.map(({ topic, event, data }) => ({ topic, event, data })), 'seed ' + seed + ' ' + plain.prefix)
		.toEqual(JSON.parse(JSON.stringify(sent)));
	const exclude = calls.flatMap(call => call.entries.map(() => call.exclude));
	for (const room of audiences) {
		publish(platform, room, calls, seed);
		for (const [i, client] of room.clients.entries()) {
			const last = i === room.clients.length - 1;
			const want = expected.filter((e, j) => client.held.includes(e.topic) && !(last && exclude[j]));
			const seen = await receive(client, seed, counts);
			expect(seen, 'seed ' + seed + ' ' + room.prefix + i).toEqual(want);
		}
	}
}

it.skipIf(!hasUWS)('delivers the same events, data and sequences on every subscribed topic', async () => {
	const server = await createTestServer({ host: '127.0.0.1', authorizeWireSubscribe: false });
	async function room(prefix, kinds, join = 'all') {
		const clients = [];
		for (const [i, kind] of kinds.entries()) {
			const held = join === 'all' ? topics : [topics[i]];
			clients.push(await connect(server, prefix, kind, held, join === 'server'));
		}
		return { prefix, clients };
	}
	const counts = { json: 0, batch: 0, single: 0, shared: 0, stateful: 0, binaryBatch: 0, declined: 0, groupFallback: 0 };
	try {
		const splitBatch = ['batch', 'batch', 'batch'];
		const splitMixed = ['json', 'binary', 'both'];
		const all = [
			await room('plain-', ['json']),
			await room('batch-', ['batch', 'batch']),
			await room('binary-', ['binary', 'binary']),
			await room('both-', ['both', 'both']),
			await room('mixed-', ['json', 'batch', 'binary', 'both']),
			await room('page-', splitBatch, 'page'),
			await room('pageMix-', splitMixed, 'page')
		];
		// Direct ws.subscribe recipients use the three non-wire calls.
		const direct = [
			await room('plainSubset-', ['json']),
			await room('server-', splitBatch, 'server'),
			await room('serverMix-', splitMixed, 'server')
		];

		for (let seed = 1; seed <= 8; seed++) {
			const calls = generate(seed);
			await compare(server.platform, all, calls, seed, counts);
			await compare(server.platform, direct, calls.filter(call => !call.wire), seed, counts);
		}
		// Declined events are part of JSON. Group fallbacks are stateful singles.
		process.stdout.write('Delivery frames ' + JSON.stringify(counts) + '\n');
		for (const [name, count] of Object.entries(counts)) expect(count, 'seeds 1-8 ' + name).toBeGreaterThan(0);
		for (const room of [...all, ...direct]) {
			const batched = room.clients.every(c => caps[c.kind]?.includes('batch'));
			for (const [i, client] of room.clients.entries()) {
				const label = 'seeds 1-8 ' + room.prefix + i;
				if (all.includes(room) && caps[client.kind]?.includes(binary[0])) {
					expect(client.binary, label + ' binary').toBeGreaterThan(0);
				}
				if (batched) expect(client.batches, label + ' batch').toBeGreaterThan(0);
			}
		}
	} finally {
		await server.close();
	}
}, 15000);
