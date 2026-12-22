// A frame has seven bits for a codec's version. Any other version is refused
// where the codec is handed over, so a client never decodes a payload with a
// schema it was not written for. test/relay-codec-failure-real.test.js covers
// the version a codec takes on while it encodes a relayed frame.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP, WIRE_NO_SEQ_CAP, buildBinaryFrame, buildBinaryGenerationFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const REFUSED = [128, 200, 255, 256, -1, 1.5, NaN, '3', true];
const payload = Uint8Array.of(0x42);
const refusal = 'schemaVersion must be an integer from 0 through 127';
const stateful = ['publishWire', 'publishWireBatch', 'sendWire', 'sendWireBatch'];

it.each([[undefined, 0], [null, 0], [0, 0], [1, 1], [127, 127]])('a frame carries version %s as %i', (version, carried) => {
	for (const [seq, omit] of [[0, false], [0, true], [7, false], [7, true]]) {
		expect(parseBinaryFrame(buildBinaryFrame(version, 1, seq, payload, undefined, omit))).toMatchObject({ schemaVersion: carried, seq });
	}
	expect(parseBinaryFrame(buildBinaryGenerationFrame(version, 1, 7, 9, payload))).toMatchObject({ schemaVersion: carried, seq: 7, epoch: 9 });
});

it.each(REFUSED)('no frame is built for version %s', (version) => {
	expect(() => buildBinaryFrame(version, 1, 0, payload)).toThrow(refusal);
	expect(() => buildBinaryGenerationFrame(version, 1, 7, 9, payload)).toThrow(refusal);
});

describe.each(serverSurfaces)('codec versions on %s', (surface, boot) => {
	const sockets = new Set();
	let server, platform, client, ws;
	// The encoder may pick the version of the payload it is writing.
	const codec = { capability: 'version:1', schemaVersion: 1, encode(_event, data) { codec.schemaVersion = data; return Uint8Array.of(data); } };
	const calls = {
		registerWireCodec: (wire) => platform.registerWireCodec(wire),
		'registerWireCodec with a prefix': (wire) => platform.registerWireCodec('refused:', wire),
		deliverReceived: (wire) => platform.deliverReceived('room', 'x', 1, { wire }),
		publishWire: (wire) => platform.publishWire('room', 'x', 1, wire),
		publishWireBatch: (wire) => platform.publishWireBatch('room', 'x', [{ data: 1 }], wire),
		sendWire: (wire) => platform.sendWire(ws, 'room', 'x', 1, wire),
		sendWireBatch: (wire) => platform.sendWireBatch(ws, 'room', 'x', [{ data: 1 }], wire)
	};

	beforeAll(async () => {
		server = await boot({ open(socket) { sockets.add(socket); } });
		platform = server.platform;
		const open = surface === 'built production'
			? (await import(new URL('./fixture/' + variantOut('default') + '/handler/state.js', import.meta.url).href)).wsConnections
			: sockets;
		client = await connectRealClient(server.wsUrl);
		ws = await vi.waitUntil(() => [...open][0]);
		client.seen = [];
		client.ws.on('message', (raw, binary) => {
			const frame = binary ? parseBinaryFrame(raw) : JSON.parse(raw.toString());
			if (binary) client.seen.push(frame.payload[0] + '@' + frame.schemaVersion);
			else if (frame.event === 'x') client.seen.push(frame.data);
		});
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, WIRE_NO_SEQ_CAP, codec.capability, ...stateful.map((name) => 'state.' + name + ':1')] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		expect(await platform.subscribe(ws, 'room')).toBeNull();
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { client?.close(); await server?.stop(); });

	let marks = 0;
	async function received() {
		platform.send(ws, 'control', 'mark', ++marks);
		expect(await client.waitFor((frame) => frame?.event === 'mark' && frame.data === marks, 3000)).not.toBeNull();
		return client.seen.splice(0);
	}

	it.each(Object.keys(calls))('%s refuses a version outside 0 to 127 before it encodes', async (name) => {
		const encode = vi.fn(() => payload);
		for (const schemaVersion of REFUSED) expect(() => calls[name]({ capability: codec.capability, schemaVersion, encode })).toThrow(refusal);
		expect(encode).not.toHaveBeenCalled();
		expect(await received()).toEqual([]);
	});

	it.runIf(surface !== 'Vite dev')('each frame has the version its own encode left', async () => {
		for (const version of [1, 2, 1, 1]) platform.publishWire('room', 'x', version, codec);
		platform.publishWireBatch('room', 'x', [{ data: 3 }, { data: 4 }], codec);
		for (const version of [5, 6]) platform.sendWire(ws, 'room', 'x', version, codec);
		expect(await received()).toEqual(['1@1', '2@2', '1@1', '1@1', '3@3', '4@4', '5@5', '6@6']);
		expect(() => platform.publishWire('room', 'x', 128, codec)).toThrow(refusal);
		codec.schemaVersion = 1;
		expect(await received()).toEqual([]);
	});

	it.runIf(surface !== 'Vite dev').each(stateful)('%s takes the version of the connection state', async (name) => {
		const state = {};
		const wire = {
			capability: 'state.' + name + ':1', schemaVersion: 3, state: { onAttach: () => state },
			encode: () => payload
		};
		for (const [version, carried] of [[undefined, 3], [null, 3], [0, 0], [9, 9]]) {
			state.schemaVersion = version;
			calls[name](wire);
			expect(await received()).toEqual(['66@' + carried]);
		}
		// The encoder may have advanced its state, so the connection goes on in JSON.
		state.schemaVersion = 128;
		const publishes = name.startsWith('publish');
		if (publishes) calls[name](wire);
		else expect(() => calls[name](wire)).toThrow(refusal);
		state.schemaVersion = 3;
		calls[name](wire);
		expect(await received()).toEqual(publishes ? [1, 1] : [1]);
	});
});
