// A 0x03 frame omits its zero seq only toward a peer that negotiated
// wire.noseq:1 (PROTOCOL.md sections 5.1, 6.1 and 6.5). A peer without the
// token reads the seq varint unconditionally, the way every revision-1 parser
// before the short layout does, so it must keep getting the explicit 0x00.
// The frames here are read byte by byte instead of through parseBinaryFrame,
// which accepts both layouts and so could not tell them apart.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const NO_SEQ = 'wire.noseq:1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, what, ms = 3000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
		await sleep(10);
	}
}

/** @param {string} url @param {string[]} caps @param {string[]} topics */
async function connect(url, caps, topics = []) {
	const ws = new WebSocket(url);
	const json = [];
	const binary = [];
	ws.on('message', (data, isBinary) => {
		if (isBinary) binary.push(new Uint8Array(data));
		else { try { json.push(JSON.parse(data.toString())); } catch { /* not JSON */ } }
	});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	ws.send(JSON.stringify({ type: 'hello', caps }));
	let ref = 0;
	for (const topic of topics) ws.send(JSON.stringify({ type: 'subscribe', topic, ref: ++ref }));
	await until(() => json.filter((f) => f.type === 'subscribed').length === topics.length, 'the subscribe acks');
	return { ws, json, binary, close: () => ws.terminate() };
}

/**
 * The header of a 0x03 frame as a peer that predates the short layout reads
 * it, plus whether bit 7 was set. One-byte varints are all these tests use.
 * @param {Uint8Array} frame
 */
function header(frame) {
	return { tag: frame[0], versionByte: frame[1], topicId: frame[2], seqByte: frame[3], length: frame.length };
}

const stateless = (capability) => ({ capability, schemaVersion: 2, encode: () => Uint8Array.of(0xaa, 0xbb) });
const stateful = (capability) => ({ capability, schemaVersion: 3, state: { onAttach: () => ({}), onDetach() {} }, encode: () => Uint8Array.of(0xcc) });
// A stateful codec that keeps no state for a connection takes the walk's
// one shared encode instead of a per-connection one.
const statefulWithoutState = (capability) => ({ capability, schemaVersion: 4, state: { onAttach: () => null, onDetach() {} }, encode: () => Uint8Array.of(0xee) });
const shared = (capability) => ({ capability, schemaVersion: 1, shared: true, encode: () => Uint8Array.of(0xdd) });

describe('createTestServer negotiates the zero-seq layout per peer', () => {
	let server;
	const clients = [];
	afterEach(async () => {
		for (const c of clients.splice(0)) c.close();
		await server?.close();
		server = null;
	});

	it('answers wire.noseq:1 in hello-ok and stays silent without it', async () => {
		server = await createTestServer({});
		const modern = await connect(server.wsUrl, ['hello.ok:1', NO_SEQ]);
		const old = await connect(server.wsUrl, ['hello.ok:1']);
		clients.push(modern, old);
		await until(() => modern.json.some((f) => f.type === 'hello-ok') && old.json.some((f) => f.type === 'hello-ok'), 'both hello-ok frames');
		expect(modern.json.find((f) => f.type === 'hello-ok').noSeq).toBe(true);
		expect(old.json.find((f) => f.type === 'hello-ok')).not.toHaveProperty('noSeq');
	});

	it.each([
		['a stateless publishWire walk', stateless, (platform, ws, wire) => platform.publishWire('feed', 'e', { n: 1 }, wire, { seq: false })],
		['a stateful publishWire walk', stateful, (platform, ws, wire) => platform.publishWire('feed', 'e', { n: 1 }, wire, { seq: false })],
		['a stateful publishWire walk without per-connection state', statefulWithoutState, (platform, ws, wire) => platform.publishWire('feed', 'e', { n: 1 }, wire, { seq: false })],
		['sendWire', stateless, (platform, ws, wire) => { for (const target of ws) platform.sendWire(target, 'feed', 'e', { n: 1 }, wire); }],
		['sendWireBatch', stateful, (platform, ws, wire) => { for (const target of ws) platform.sendWireBatch(target, 'feed', 'e', [{ data: 1 }, { data: 2 }], wire); }]
	])('keeps the explicit zero seq on %s toward a peer without the token', async (_label, codec, send) => {
		const sockets = [];
		server = await createTestServer({ handler: { open(ws) { sockets.push(ws); } } });
		const cap = 'noseq.test:1';
		const wire = codec(cap);
		const modern = await connect(server.wsUrl, [cap, NO_SEQ], ['feed']);
		const old = await connect(server.wsUrl, [cap], ['feed']);
		clients.push(modern, old);
		send(server.platform, sockets, wire);
		await until(() => modern.binary.length >= 1 && old.binary.length >= 1, 'a frame on each socket');
		const short = header(modern.binary[0]);
		const full = header(old.binary[0]);
		expect(short.versionByte).toBe(wire.schemaVersion | 0x80);
		expect(full.versionByte).toBe(wire.schemaVersion);
		expect(full.topicId).toBe(short.topicId);
		// The old peer's seq slot is the explicit 0x00, and its payload starts after it.
		expect(full.seqByte).toBe(0);
		expect(full.length).toBe(short.length + 1);
	});

	it('omits the zero seq on a shared cohort only while every connection negotiated it', async () => {
		server = await createTestServer({});
		const cap = 'noseq.shared:1';
		const wire = shared(cap);
		const a = await connect(server.wsUrl, [cap, NO_SEQ], ['arena']);
		const b = await connect(server.wsUrl, [cap, NO_SEQ], ['arena']);
		clients.push(a, b);
		server.platform.publishWire('arena', 'snapshot', { n: 1 }, wire, { seq: false });
		await until(() => a.binary.length >= 1 && b.binary.length >= 1, 'the first cohort frame');
		expect(header(a.binary[0])).toMatchObject({ versionByte: 0x81, length: 4 });
		expect(b.binary[0]).toEqual(a.binary[0]);

		// A connection without the token joins the same binary cohort, so every
		// member now gets the frame it can read.
		const old = await connect(server.wsUrl, [cap], ['arena']);
		clients.push(old);
		server.platform.publishWire('arena', 'snapshot', { n: 2 }, wire, { seq: false });
		await until(() => a.binary.length >= 2 && old.binary.length >= 1, 'the second cohort frame');
		for (const frame of [a.binary[1], b.binary.at(-1), old.binary[0]]) {
			expect(header(frame)).toMatchObject({ versionByte: 0x01, seqByte: 0, length: 5 });
		}
	});
});

describe('vite dev answers wire.noseq:1 in hello-ok', () => {
	let dev;
	const clients = [];
	afterAll(async () => {
		for (const c of clients) c.close();
		await dev?.close();
	});

	it('only to the connection that advertised it', async () => {
		dev = await bootViteDev({ pluginOptions: { allowedOrigins: '*' } });
		const url = `ws://127.0.0.1:${dev.port}/ws`;
		const modern = await connect(url, ['hello.ok:1', 'wire.ingress:1', NO_SEQ]);
		const old = await connect(url, ['hello.ok:1', 'wire.ingress:1']);
		clients.push(modern, old);
		await until(() => modern.json.some((f) => f.type === 'hello-ok') && old.json.some((f) => f.type === 'hello-ok'), 'both hello-ok frames');
		expect(modern.json.find((f) => f.type === 'hello-ok')).toMatchObject({ ingress: true, noSeq: true });
		expect(old.json.find((f) => f.type === 'hello-ok')).not.toHaveProperty('noSeq');
	});
});

(hasUWS ? describe : describe.skip)('the built runtime negotiates the zero-seq layout per peer', () => {
	let runtime;
	const clients = [];
	beforeAll(async () => { runtime = await startRealRuntime({ variant: 'default' }); }, 400000);
	afterAll(async () => {
		for (const c of clients) c.close();
		await runtime?.stop();
	});

	it('answers wire.noseq:1 in hello-ok and keeps a shared cohort readable for every member', async () => {
		const cap = 'fixture.shared:1';
		const topic = 'noseq-arena';
		const a = await connect(runtime.wsUrl, ['hello.ok:1', cap, NO_SEQ], [topic]);
		const b = await connect(runtime.wsUrl, ['hello.ok:1', cap, NO_SEQ], [topic]);
		clients.push(a, b);
		expect(a.json.find((f) => f.type === 'hello-ok').noSeq).toBe(true);
		a.ws.send(JSON.stringify({ type: 'shared-publish', topic, n: 1, options: { seq: false } }));
		await until(() => a.binary.length >= 1 && b.binary.length >= 1, 'the first cohort frame');
		expect(header(a.binary[0])).toMatchObject({ versionByte: 0x81, length: 4 });

		const old = await connect(runtime.wsUrl, ['hello.ok:1', cap], [topic]);
		clients.push(old);
		expect(old.json.find((f) => f.type === 'hello-ok')).not.toHaveProperty('noSeq');
		a.ws.send(JSON.stringify({ type: 'shared-publish', topic, n: 2, options: { seq: false } }));
		await until(() => a.binary.length >= 2 && old.binary.length >= 1, 'the second cohort frame');
		for (const frame of [a.binary[1], old.binary[0]]) {
			expect(header(frame)).toMatchObject({ versionByte: 0x01, seqByte: 0, length: 5 });
		}
	});
});
