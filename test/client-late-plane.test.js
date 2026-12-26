// A connection can exist before client-topics.js loads - a plugin reaches the
// singleton through the package-internal accessor, and a bundler is free to
// evaluate the topic plane's module later. The plane then attaches to an open
// connection. It must start from the state the connection's earlier frames
// established, exactly as a plane attached at creation would have kept it:
// binary topic-ids, the flow-control window, per-topic seqs and epochs, and
// the latest event.
//
// Each order runs in a fresh process, so module state starts clean, and both
// drive the same frames through a fake socket. The late order must report
// exactly what the early order reports.

import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));

const SCENARIO = String.raw`
const order = process.argv[1];
const src = process.argv[2];
const url = (file) => new URL(file, src).href;
const sockets = [];
globalThis.WebSocket = class FakeSocket {
	static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
	constructor(target) { this.url = target; this.readyState = 0; this.sent = []; sockets.push(this); }
	send(data) { this.sent.push(typeof data === 'string' ? data : Array.from(data)); }
	close() { this.readyState = 3; }
};
const listeners = { addEventListener() {}, removeEventListener() {} };
globalThis.window = { ...listeners, location: { protocol: 'http:', host: 'app.test', origin: 'http://app.test' } };
globalThis.document = { ...listeners, hidden: false };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const open = (sock) => { sock.readyState = 1; sock.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' }); };
const frame = (sock, value) => sock.onmessage({ data: JSON.stringify(value) });
const { buildBinaryGenerationFrame } = await import(url('runtime/wire.js'));
const { encodeValue } = await import(url('runtime/wire-value.js'));
const binary = (sock, id, seq, value) => {
	const bytes = buildBinaryGenerationFrame(1, id, seq, 7, encodeValue(value));
	sock.onmessage({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
};
const sent = (sock) => sock.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m));

if (order === 'early') await import(url('client.js'));
const { clientConnection } = await import(url('client-connection.js'));
clientConnection.get();
const sock = sockets[0];
open(sock);
// Frames that arrive before the plane exists in the late order.
frame(sock, { type: 'lease-ok' });
frame(sock, { type: 'lease', count: 2, ttlMs: 60000 });
frame(sock, { type: 'wire-id', topic: 'room', id: 4 });
binary(sock, 4, 1, ['message', 'early-binary']);
frame(sock, { topic: 'room', event: 'message', data: 'early-json', seq: 2, epoch: 7 });
frame(sock, { topic: 'room', event: 'message', data: 'missing-generation', seq: 55 });
frame(sock, { topic: 'room', event: 'message', data: 'different-generation', seq: 60, epoch: 8 });
frame(sock, { topic: '__replay:other', event: 'rehydrate', data: { epoch: 9 } });
// Every way a replay window drops an offset, and one that keeps it.
for (const [topic, seq, event, data] of [
	['a', 7, 'truncated', {}], ['b', 3, 'gap', {}], ['c', 2, 'denied', {}],
	['d', 4, 'end', { truncated: true }], ['e', 6, 'end', { truncated: false }]
]) {
	frame(sock, { topic, event: 'x', data: 0, seq, epoch: 3 });
	frame(sock, { topic: '__replay:' + topic, event, data });
}
frame(sock, { type: 'batch', events: [{ topic: 'other', event: 'item', data: 1, seq: 5, epoch: 9, t: 1234, j: 50 }] });
await tick();

const client = await import(url('client.js'));
const connection = client.connect();
let latest;
connection.events.subscribe((value) => { if (latest === undefined) latest = value; })();
const events = [];
client.on('room').subscribe((value) => { if (value) events.push(value.data); });
await tick();
for (const topic of ['t1', 't2', 't3']) { client.on(topic).subscribe(() => {}); await tick(); }
let degraded = null;
connection._onLeaseDegraded((value) => { degraded = value; })();
binary(sock, 4, 3, ['message', 'late-binary']);
frame(sock, { topic: 'room', event: 'message', data: 'late-json', seq: 4, epoch: 7 });
for (const topic of ['other', 'a', 'b', 'c', 'd', 'e']) client.on(topic).subscribe(() => {});
await tick();
const subscribes = sent(sock).filter((m) => m.type === 'subscribe' || m.type === 'subscribe-batch').map((m) => m.topic ?? m.topics);

// Reconnect: the resubscribe carries the recovery offsets the connection kept.
connection.simulateOffline();
connection.resumeOnline();
const next = sockets[1];
open(next);
const resubscribe = sent(next).filter((m) => m.type === 'subscribe-batch');

// Topic-ids belong to one socket: an id announced only on the previous one
// resolves nothing here until the server announces it again.
const beforeIds = events.length;
binary(next, 4, 10, ['message', 'stale-id']);
frame(next, { type: 'wire-id', topic: 'room', id: 4 });
binary(next, 4, 11, ['message', 'fresh-id']);
const afterReconnect = events.slice(beforeIds);
console.log(JSON.stringify({ latest, events: events.slice(0, beforeIds), subscribes, degraded, resubscribe, afterReconnect }));
process.exit(0);
`;

/** @param {'early' | 'late'} order */
function run(order) {
	const out = execFileSync(process.execPath, ['--input-type=module', '-e', SCENARIO, order, pathToFileURL(src).href], {
		encoding: 'utf8',
		timeout: 20000
	});
	return JSON.parse(out.trim().split('\n').pop());
}

describe('a topic plane that attaches to an open connection', () => {
	const early = run('early');
	const late = run('late');

	it('reports what a plane attached at creation reports', () => {
		expect(late).toEqual(early);
	});

	it('keeps the topic-ids, the window, the offsets, the epochs and the latest event', () => {
		// The binary frame after attach resolves through the topic-id the server
		// announced before it.
		expect(late.events).toEqual(['late-binary', 'late-json']);
		// The two-permit window granted before attach paces the subscribes.
		expect(late.subscribes).toEqual(['room', 't1']);
		expect(late.degraded).toBe(true);
		// Offsets include the frames before attach; the epoch came from a replay
		// rehydrate before attach.
		// A replay window that was truncated, gapped, denied or ended truncated
		// dropped its topic's offset; one that ended whole kept it.
		expect(late.resubscribe).toEqual([{
			type: 'subscribe-batch',
			topics: ['room', 't1', 't2', 't3', 'other', 'a', 'b', 'c', 'd', 'e'],
			ref: 3,
			recover: { room: { offset: 4, epoch: 7 }, other: { offset: 5, epoch: 9 }, e: { offset: 6, epoch: 3 } }
		}]);
		expect(late.latest).toEqual({ topic: 'other', event: 'item', data: 1, seq: 5, epoch: 9, t: 1234, j: 50 });
	});

	it('drops a binary frame whose topic-id only the previous socket announced', () => {
		for (const result of [early, late]) expect(result.afterReconnect).toEqual(['fresh-id']);
	});
});
