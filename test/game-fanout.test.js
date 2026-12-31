// Conformance test for the compact game-lane FAN-OUT (PROTOCOL.md section 6.7,
// the `game.fanout:1` capability; the egress mirror of the `game:1` ingress twin
// in relay-oracle.test.js). The JSON `game` fan-out is the ORACLE: a subscriber
// that negotiated `game.fanout:1` receives the value-codec `0x04` frame, and it
// MUST decode to the identical `{event, data, id?}` a JSON subscriber of the same
// room receives, with the identical room seq. The sender is excluded on both
// forms. test-vectors/game-fanout-compact.json is the byte-level target for the
// frozen payload and the deterministic WebTransport (id 0) frame.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createTestServer } from '../src/testing.js';
import { buildBinaryFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { encodeValue, decodeValue } from '../src/runtime/wire-value.js';
import { decodeGameFrame, GAME_INGRESS_SCHEMA_VERSION, GAME_FANOUT_SCHEMA_VERSION } from '../src/runtime/handler/game-ingress.js';

const vectors = JSON.parse(readFileSync(new URL('../test-vectors/game-fanout-compact.json', import.meta.url), 'utf8'));
const caseById = Object.fromEntries(vectors.cases.map((c) => [c.id, c]));

const TOPIC = 'arena:1';

it('drops a game frame carrying a non-finite f64 literal', () => {
	// Inline pair ["x", data] with a raw double as the data field.
	const frame = (high) => Uint8Array.of(0x62, 0x41, 0x78, 4, high, 0xf0, 0, 0, 0, 0, 0, 0);
	expect(decodeGameFrame(frame(0x3f))).toEqual({ event: 'x', data: 1, id: undefined });
	expect(decodeGameFrame(frame(0x7f))).toBe(null);
});

function relayHandler() {
	return {
		message(ws, { msg, platform }) {
			if (!msg || typeof msg !== 'object') return;
			if (msg.type === 'arm' && typeof msg.room === 'string') {
				platform.grantPublish(ws, msg.room);
				platform.send(ws, '__sync', 'armed', msg.room);
			} else if (msg.type === 'disarm') {
				platform.revokePublish(ws);
			} else if (msg.type === 'sync') {
				setImmediate(() => platform.send(ws, '__sync', 'ack', msg.id));
			}
		}
	};
}

const WAIT_TIMEOUT_MS = 3500;

// Collect BOTH text and binary frames (the oracle test discards binary; the
// egress twin is exactly the binary a subscriber receives).
let server;
let clients = [];

async function connectClient(url) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const messages = [];
	const binary = [];
	const syncEvents = [];
	ws.on('message', (data, isBinary) => {
		if (isBinary) {
			binary.push(new Uint8Array(data));
		} else {
			const frame = JSON.parse(data.toString());
			if (frame.topic === '__sync') syncEvents.push(frame);
			else messages.push(frame);
		}
	});
	const client = {
		ws,
		messages,
		binary,
		syncEvents,
		syncSeq: 0,
		waitFor: (pred, label) => vi.waitFor(() => { if (!pred()) throw new Error('no ' + label); }, { timeout: WAIT_TIMEOUT_MS, interval: 5 })
	};
	clients.push(client);
	await new Promise((resolve, reject) => {
		ws.once('open', resolve);
		ws.once('error', reject);
	});
	ws.on('error', () => {});
	await client.waitFor(() => client.messages.some((m) => m.type === 'welcome'), 'welcome');
	return client;
}

const send = (client, frame) => client.ws.send(JSON.stringify(frame));
const subscribe = async (client, topic, ref) => {
	send(client, { type: 'subscribe', topic, ref });
	await client.waitFor(
		() => client.messages.some((m) => m.type === 'subscribed' && m.topic === topic && m.ref === ref),
		`subscribed(${topic}, ref=${ref})`
	);
};
const arm = async (client, room) => {
	const before = client.syncEvents.length;
	send(client, { type: 'arm', room });
	await client.waitFor(
		() => client.syncEvents.slice(before).some((m) => m.event === 'armed' && m.data === room),
		`armed(${room})`
	);
};
const bindIngress = async (client, id, kind) => {
	send(client, { type: 'ingress-bind', id, kind });
	await client.waitFor(
		() => client.messages.some((m) => m.type === 'ingress-bound' && m.id === id),
		`ingress-bound(id=${id})`
	);
};
// Same-socket round-trip barrier: everything the server sent to this client
// before this returns has already arrived on the wire.
const sync = async (client) => {
	const id = ++client.syncSeq;
	send(client, { type: 'sync', id });
	await client.waitFor(
		() => client.syncEvents.some((m) => m.event === 'ack' && m.data === id),
		`sync(${id})`
	);
};
const gamePayload = (event, data, id) => encodeValue(id === undefined ? [event, data] : [event, data, id]);
const sendBinaryGame = (client, ingressId, ingressSeq, event, data, id) =>
	client.ws.send(Buffer.from(buildBinaryFrame(GAME_INGRESS_SCHEMA_VERSION, ingressId, ingressSeq, gamePayload(event, data, id))));
const dataEvents = (client) => client.messages.filter((m) => !m.type && typeof m.topic === 'string' && typeof m.event === 'string');
const wireIds = (client) => client.messages.filter((m) => m && m.type === 'wire-id');
// A subscriber's received 0x04 fan-out frames, decoded to { topicId, seq, value }.
const fanoutFrames = (client) => client.binary
	.map((b) => parseBinaryFrame(b))
	.filter((p) => p !== null)
	.map((p) => ({ topicId: p.topicId, seq: p.seq, epoch: p.epoch, schemaVersion: p.schemaVersion, payload: p.payload, value: decodeValue(p.payload) }));

async function closeAll() {
	for (const c of clients) { try { c.ws.close(); } catch {} }
	clients = [];
	await server?.close();
	server = undefined;
}

afterEach(closeAll);

describe('compact game fan-out (game.fanout:1)', () => {
	it('delivers an application value outside the compact depth budget as JSON to a negotiated subscriber', async () => {
		server = await createTestServer({ handler: relayHandler() });
		const sender = await connectClient(server.wsUrl);
		const receiver = await connectClient(server.wsUrl);
		send(receiver, { type: 'hello', caps: ['game.fanout:1'] });
		await Promise.all([
			subscribe(receiver, TOPIC, 1),
			arm(sender, TOPIC)
		]);
		let data = 'leaf';
		for (let i = 0; i < 64; i++) data = [data];
		send(sender, { type: 'game', event: 'state', data });
		await receiver.waitFor(() => dataEvents(receiver).length >= 1, 'JSON fallback game frame');
		await sync(receiver);
		expect(dataEvents(receiver).map(message => message.data)).toEqual([data]);
		expect(fanoutFrames(receiver)).toHaveLength(0);
		send(sender, { type: 'game', event: 'state', data: 'next' });
		await receiver.waitFor(() => fanoutFrames(receiver).length >= 1, 'compact game frame');
		expect(fanoutFrames(receiver).map(frame => frame.value)).toEqual([['state', 'next']]);
	});

	it('a game.fanout subscriber decodes to the identical event the JSON subscriber receives, sender excluded', async () => {
		server = await createTestServer({ handler: relayHandler() });

		// A is the sender (also a subscriber, to prove exclusion). B is a plain
		// JSON subscriber (no game.fanout). C negotiates game.fanout:1 - it gets
		// the compact 0x04 frame where B gets the JSON envelope.
		const A = await connectClient(server.wsUrl);
		const B = await connectClient(server.wsUrl);
		const C = await connectClient(server.wsUrl);

		send(A, { type: 'hello', caps: ['wire.ingress:1'] });
		send(C, { type: 'hello', caps: ['game.fanout:1'] });
		await Promise.all([
			A.waitFor(() => A.messages.some((m) => m.type === 'ingress-ok'), 'A ingress-ok'),
			subscribe(A, TOPIC, 1),
			subscribe(B, TOPIC, 1),
			subscribe(C, TOPIC, 1),
			arm(A, TOPIC)
		]);
		expect(A.messages.some((m) => m.type === 'ingress-ok')).toBe(true);
		await bindIngress(A, 1, 'game:1');

		// Case move-with-id: A relays move {dx:1,dy:0} id 5 -> room seq 1.
		sendBinaryGame(A, 1, 1, 'move', { dx: 1, dy: 0 }, 5);
		await Promise.all([
			B.waitFor(() => dataEvents(B).length >= 1, 'B move-with-id'),
			C.waitFor(() => fanoutFrames(C).length >= 1, 'C move-with-id')
		]);
		await Promise.all([sync(A), sync(B)]);

		const oracle1 = { topic: TOPIC, event: 'move', data: { dx: 1, dy: 0 }, seq: 1, epoch: server.platform.topicEpoch(TOPIC), id: 5 };
		expect(dataEvents(B)).toEqual([oracle1]);          // JSON subscriber: the oracle envelope
		expect(dataEvents(A)).toEqual([]);                  // sender excluded (JSON)
		expect(B.binary.length).toBe(0);                    // JSON subscriber got NO binary
		expect(A.binary.length).toBe(0);                    // sender excluded (binary too)

		// C received a wire-id announce for the topic, then the compact frame.
		const cWireId = wireIds(C).find((m) => m.topic === TOPIC);
		expect(cWireId).toBeTruthy();
		const cFrames = fanoutFrames(C);
		expect(cFrames.length).toBe(1);
		const f1 = cFrames[0];
		expect(f1.topicId).toBe(cWireId.id);                // header topicId resolves to the announced topic
		expect(f1.schemaVersion).toBe(GAME_FANOUT_SCHEMA_VERSION);
		expect(f1.seq).toBe(1);                             // the room seq the JSON envelope carries
		expect(f1.value).toEqual(['move', { dx: 1, dy: 0 }, 5]); // decodes to [event, data, id]
		// The decoded frame reconstructs the oracle envelope (id preserved on the wire).
		expect({ topic: TOPIC, event: f1.value[0], data: f1.value[1], seq: f1.seq, epoch: f1.epoch, id: f1.value[2] }).toEqual(oracle1);
		// Frozen payload bytes match the committed vector.
		expect(Buffer.from(f1.payload).toString('hex')).toBe(caseById['move-with-id'].payloadHex);

		// Case move-no-id: room seq 2, no id in the payload (2-element array).
		sendBinaryGame(A, 1, 2, 'move', { dx: 0, dy: 1 }, undefined);
		await Promise.all([
			B.waitFor(() => dataEvents(B).length >= 2, 'B move-no-id'),
			C.waitFor(() => fanoutFrames(C).length >= 2, 'C move-no-id')
		]);
		await Promise.all([sync(A), sync(B), sync(C)]);
		expect(dataEvents(A)).toEqual([]);
		expect(dataEvents(C)).toEqual([]);                  // compact subscriber: no JSON copy
		expect(A.binary.length).toBe(0);
		expect(B.binary.length).toBe(0);
		expect(dataEvents(B)[1]).toEqual({ topic: TOPIC, event: 'move', data: { dx: 0, dy: 1 }, seq: 2, epoch: server.platform.topicEpoch(TOPIC) });
		const f2 = fanoutFrames(C)[1];
		expect(f2.seq).toBe(2);
		expect(f2.epoch).toBe(server.platform.topicEpoch(TOPIC));
		expect(f2.value).toEqual(['move', { dx: 0, dy: 1 }]);      // no id -> 2-element
		expect(Buffer.from(f2.payload).toString('hex')).toBe(caseById['move-no-id'].payloadHex);
	});

	it('the frozen vector payload + the WebTransport (id 0) frame round-trip', () => {
		// The payload is byte-identical on both carriages; the WT datagram frame is
		// fully deterministic (id 0 = the session's bound room, PROTOCOL.md 14.6).
		for (const id of ['move-with-id', 'move-no-id']) {
			const c = caseById[id];
			const expectArr = c.inputId === undefined ? [c.event, c.data] : [c.event, c.data, c.inputId];
			// payloadHex decodes to the case's [event, data, id?].
			expect(decodeValue(Uint8Array.from(Buffer.from(c.payloadHex, 'hex')))).toEqual(expectArr);
			// wtFrameHex is [0x03][schemaVersion][0][seq][payload], id 0.
			const parsed = parseBinaryFrame(Uint8Array.from(Buffer.from(c.wtFrameHex, 'hex')));
			expect(parsed).toBeTruthy();
			expect(parsed.schemaVersion).toBe(1);
			expect(parsed.topicId).toBe(0);
			expect(parsed.seq).toBe(c.seq);
			expect(decodeValue(parsed.payload)).toEqual(expectArr);
			// The WT frame is exactly buildBinaryFrame(1, 0, seq, payload).
			const rebuilt = buildBinaryFrame(GAME_FANOUT_SCHEMA_VERSION, 0, c.seq, encodeValue(expectArr));
			expect(Buffer.from(rebuilt).toString('hex')).toBe(c.wtFrameHex);
		}
	});

	it('a subscriber that did NOT negotiate game.fanout receives only JSON (no binary)', async () => {
		server = await createTestServer({ handler: relayHandler() });
		const A = await connectClient(server.wsUrl);
		const B = await connectClient(server.wsUrl);

		send(A, { type: 'hello', caps: ['wire.ingress:1'] });
		send(B, { type: 'hello', caps: ['batch'] });        // negotiates something, but NOT game.fanout
		await Promise.all([
			A.waitFor(() => A.messages.some((m) => m.type === 'ingress-ok'), 'A ingress-ok'),
			subscribe(A, TOPIC, 1),
			subscribe(B, TOPIC, 1),
			arm(A, TOPIC)
		]);
		await bindIngress(A, 1, 'game:1');

		sendBinaryGame(A, 1, 1, 'move', { dx: 1, dy: 0 }, 7);
		await B.waitFor(() => dataEvents(B).length >= 1, 'B JSON move');
		await sync(B);
		expect(dataEvents(B)).toEqual([{ topic: TOPIC, event: 'move', data: { dx: 1, dy: 0 }, seq: 1, epoch: server.platform.topicEpoch(TOPIC), id: 7 }]);
		expect(B.binary.length).toBe(0);                    // byte-identical to today: JSON only
	});

	it('walks connections once per publishGame even when another room holds game.fanout:1', async () => {
		const sockets = [];
		server = await createTestServer({
			handler: {
				open(ws) { sockets.push(ws); }
			}
		});
		const peer = await connectClient(server.wsUrl);
		await subscribe(peer, TOPIC, 2);
		const bystander = await connectClient(server.wsUrl);
		send(bystander, { type: 'hello', caps: ['game.fanout:1'] });
		await subscribe(bystander, 'other:room', 1);

		const peerWs = sockets[0];
		const origPeerGetUserData = peerWs.getUserData;
		let peerReads = 0;
		peerWs.getUserData = function () {
			peerReads++;
			return origPeerGetUserData.call(this);
		};
		let compactReads = 0;
		const payload = { get internal() { return ++compactReads; }, toJSON() { return { dx: 1 }; } };
		try {
			const res = server.platform.publishGame(null, TOPIC, 'move', payload, 3);
			expect(res).toEqual({ seq: 1, delivered: 1 });
		} finally {
			peerWs.getUserData = origPeerGetUserData;
		}
		await peer.waitFor(() => dataEvents(peer).length >= 1, 'peer move seq 1');
		expect(peerReads).toBe(1);
		expect(compactReads).toBe(0);
		expect(dataEvents(peer)).toEqual([{ topic: TOPIC, event: 'move', data: { dx: 1 }, seq: 1, epoch: server.platform.topicEpoch(TOPIC), id: 3 }]);

		// When more than half of all sockets hold game.fanout:1 (in another room),
		// publishGameToRoom falls back to a single connection walk across all sockets.
		const bystander2 = await connectClient(server.wsUrl);
		send(bystander2, { type: 'hello', caps: ['game.fanout:1'] });
		await subscribe(bystander2, 'other:room', 3);
		const bystanderWs = sockets[1];
		const origBystanderGetUserData = bystanderWs.getUserData;
		let bystanderReads = 0;
		peerReads = 0;
		peerWs.getUserData = function () {
			peerReads++;
			return origPeerGetUserData.call(this);
		};
		bystanderWs.getUserData = function () {
			bystanderReads++;
			return origBystanderGetUserData.call(this);
		};
		try {
			const res2 = server.platform.publishGame(null, TOPIC, 'move', payload, 4);
			expect(res2).toEqual({ seq: 2, delivered: 1 });
		} finally {
			peerWs.getUserData = origPeerGetUserData;
			bystanderWs.getUserData = origBystanderGetUserData;
		}
		await peer.waitFor(() => dataEvents(peer).length >= 2, 'peer move seq 2');
		expect(peerReads).toBe(1);
		expect(bystanderReads).toBe(1);
		expect(compactReads).toBe(0);
	});

	it('delivers the JSON form when a value has its own serializer', async () => {
		server = await createTestServer({ handler: relayHandler() });
		const jsonPeer = await connectClient(server.wsUrl);
		const compactPeer = await connectClient(server.wsUrl);
		send(compactPeer, { type: 'hello', caps: ['game.fanout:1'] });
		await Promise.all([
			subscribe(jsonPeer, TOPIC, 1),
			subscribe(compactPeer, TOPIC, 2)
		]);
		class User {
			constructor() { this.id = 7; this.passwordHash = 'hidden'; }
			toJSON() { return { id: this.id }; }
		}
		const list = [new User()];
		list.toJSON = () => [{ id: 8 }];
		const fn = () => null;
		fn.toJSON = () => ({ id: 9 });
		let serializerReads = 0;
		const changing = { passwordHash: 'hidden', get toJSON() {
			return ++serializerReads === 1 ? () => ({ id: 10 }) : undefined;
		} };
		const cases = [
			new User(), { user: new User() }, [new User()],
			{ at: new Date('2026-01-02T03:04:05.000Z') },
			{ url: new URL('https://example.test/a') }, list, fn, changing
		];
		const originalBigIntSerializer = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
		let bigIntSerializerReads = 0;
		try {
			Object.defineProperty(BigInt.prototype, 'toJSON', {
				get() { return ++bigIntSerializerReads === 1 ? function () { return String(this); } : undefined; }, configurable: true
			});
			cases.push({ value: 9n });
			const expected = cases.map((value, i) => i === 7 ? { id: 10 } : i === 8 ? { value: '9' } : JSON.parse(JSON.stringify(value)));
			for (let i = 0; i < cases.length; i++) {
				expect(server.platform.publishGame(null, TOPIC, 'move', cases[i], i)).toEqual({ seq: i + 1, delivered: 2 });
			}
			await Promise.all([
				jsonPeer.waitFor(() => dataEvents(jsonPeer).length === cases.length, 'JSON forms'),
				compactPeer.waitFor(() => dataEvents(compactPeer).length === cases.length, 'compact peer JSON fallback')
			]);
			await Promise.all([sync(jsonPeer), sync(compactPeer)]);
			expect(dataEvents(jsonPeer).map((m) => m.data)).toEqual(expected);
			expect(dataEvents(compactPeer).map((m) => m.data)).toEqual(expected);
			expect(compactPeer.binary).toHaveLength(0);
			expect(JSON.stringify(compactPeer.messages)).not.toContain('passwordHash');
			expect(serializerReads).toBe(1);
			expect(bigIntSerializerReads).toBe(1);
		} finally {
			if (originalBigIntSerializer) Object.defineProperty(BigInt.prototype, 'toJSON', originalBigIntSerializer);
			else delete BigInt.prototype.toJSON;
		}
	});

	it('preserves room seq and delivers nothing when compact encoding throws after JSON succeeds', async () => {
		server = await createTestServer({ handler: relayHandler() });
		const jsonPeer = await connectClient(server.wsUrl);
		const compactPeer = await connectClient(server.wsUrl);
		send(compactPeer, { type: 'hello', caps: ['game.fanout:1'] });
		await Promise.all([
			subscribe(jsonPeer, TOPIC, 1),
			subscribe(compactPeer, TOPIC, 2)
		]);

		let reads = 0;
		const bad = { get boom() {
			if (++reads === 2) throw new TypeError('getter failed');
			return true;
		} };
		expect(() => server.platform.publishGame(null, TOPIC, 'move', bad, 1)).toThrow(TypeError);
		expect(reads).toBe(2);
		const next = server.platform.publishGame(null, TOPIC, 'move', { ok: true }, 2);
		expect(next).toEqual({ seq: 1, delivered: 2 });
		await Promise.all([
			jsonPeer.waitFor(() => dataEvents(jsonPeer).length >= 1, 'jsonPeer move'),
			compactPeer.waitFor(() => fanoutFrames(compactPeer).length >= 1, 'compactPeer move')
		]);
		await Promise.all([sync(jsonPeer), sync(compactPeer)]);
		expect(dataEvents(jsonPeer)).toEqual([{ topic: TOPIC, event: 'move', data: { ok: true }, seq: 1, epoch: server.platform.topicEpoch(TOPIC), id: 2 }]);
		expect(fanoutFrames(compactPeer).map((f) => [f.seq, f.value])).toEqual([[1, ['move', { ok: true }, 2]]]);
	});
});
