// A stateful codec encodes for one connection at a time while the publish walks
// the room. When it fails for one of them, the others and the other workers must
// not notice.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { FRAME_ENCODER, HELLO_OK_CAP, parseBinaryFrame } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const failures = {
	'encode-threw': () => { throw new Error('private payload'); },
	'invalid-payload': () => ({ not: 'bytes' }),
	'invalid-version': (state) => { state.schemaVersion = 128; return Uint8Array.of(0); }
};

describe.each(serverSurfaces.filter(([name]) => name !== 'Vite dev'))('a codec that fails for one connection on %s', (surface, boot) => {
	const clients = [];
	const events = [];
	let sockets = new Set();
	let server, platform, setSink, serial = 0;

	beforeAll(async () => {
		server = await boot({ open(ws) { sockets.add(ws); } });
		platform = server.platform;
		const built = (file) => import(new URL('./fixture/' + variantOut('default') + '/' + file, import.meta.url).href);
		if (surface === 'built production') sockets = (await built('handler/state.js')).wsConnections;
		({ setOperationalEventSink: setSink } = surface === 'built production' ? await built('diagnostic.js') : await import('../src/runtime/diagnostic.js'));
		setSink((record) => { if (record.event === 'relay.codec.failed') events.push(record.attributes); });
	}, REAL_BOOT_BUDGET_MS);
	afterEach(() => { events.length = 0; for (const client of clients.splice(0)) client.close(); });
	afterAll(() => { setSink?.(null); return server?.stop(); });

	async function reader(topic, capability) {
		const before = new Set(sockets);
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		client.socket = await vi.waitUntil(() => [...sockets].find((ws) => !before.has(ws)));
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, capability] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		expect(await platform.subscribe(client.socket, topic)).toBeNull();
		client.seen = [];
		client.ws.on('message', (raw, binary) => {
			if (binary) return client.seen.push(...parseBinaryFrame(raw).payload);
			const msg = JSON.parse(raw.toString());
			if (msg.event === 'x') client.seen.push('json ' + msg.data);
		});
		client.received = async () => {
			platform.send(client.socket, 'control', 'mark', ++serial);
			expect(await client.waitFor((frame) => frame?.event === 'mark' && frame.data === serial, 3000)).not.toBeNull();
			return client.seen.splice(0);
		};
		return client;
	}

	const lanes = {
		publishWire: (topic, codec, value) => platform.publishWire(topic, 'x', value, codec),
		publishWireBatch: (topic, codec, value) => platform.publishWireBatch(topic, 'x', [{ data: value }, { data: value + 1 }], codec),
		'publishWireBatch entry by entry': (topic, codec, value) => platform.publishWireBatch(topic, 'x', [{ data: value }, { data: value + 1 }], codec)
	};

	describe.each(Object.keys(lanes))('%s', (lane) => {
		it.each(Object.keys(failures))('%s', async (failure) => {
			const id = ++serial;
			const topic = 'origin-failure-' + id;
			const capability = 'origin.failure-' + id + ':1';
			let failing = null;
			const encode = (event, data, state) => {
				const batch = event === 'x-batch';
				if (batch && lane.endsWith('entry')) return null;
				// A batch taken entry by entry fails at its second one.
				if (state.ws === failing && (batch || lane === 'publishWire' || data % 10 === 1)) return failures[failure](state);
				return Uint8Array.from(batch ? data.updates : [data]);
			};
			const codec = { capability, schemaVersion: 1, encode, state: { onAttach: (ws) => ({ ws }) } };
			const readers = [];
			for (let i = 0; i < 4; i++) readers.push(await reader(topic, capability));
			lanes[lane](topic, codec, 10);
			failing = readers[1].socket;
			expect(() => lanes[lane](topic, codec, 20)).not.toThrow();
			failing = null;
			lanes[lane](topic, codec, 30);
			const single = lane === 'publishWire';
			const all = single ? [10, 20, 30] : [10, 11, 20, 21, 30, 31];
			for (const [i, client] of readers.entries()) {
				const kept = single || !lane.endsWith('entry') ? 20 : 21;
				expect.soft(await client.received()).toEqual(i === 1 ? all.map((value) => value < kept ? value : 'json ' + value) : all);
			}
			expect(events).toEqual([expect.objectContaining({ failure, capability, connections: 1, repeated: 0 })]);
		});
	});

	it.runIf(surface === 'built production')('a bundled encoder that writes in place fails the same way', async () => {
		const topic = 'origin-in-place';
		const capability = 'origin.in-place:1';
		const readers = [await reader(topic, capability), await reader(topic, capability), await reader(topic, capability)];
		const encode = (_event, data) => Uint8Array.of(data);
		const codec = {
			capability, schemaVersion: 1, encode, state: { onAttach: (ws) => ({ ws }) },
			[FRAME_ENCODER]: { encode, write(_event, data, state, writer) {
				writer.u8(data);
				if (state.ws === readers[0].socket) throw new Error('private payload');
				return writer.take();
			} }
		};
		platform.publishWire(topic, 'x', 1, codec);
		expect(await readers[0].received()).toEqual(['json 1']);
		expect(await readers[1].received()).toEqual([1]);
		expect(await readers[2].received()).toEqual([1]);
	});
});

it.runIf(hasUWS)('the other workers still get the message', async () => {
	const { createTestServer } = await import('../src/testing.js');
	const relayed = [];
	const server = await createTestServer({ __onPublish: (frame) => relayed.push(JSON.parse(frame.envelope).data) });
	try {
		const client = await connectRealClient(server.wsUrl);
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, 'origin.relayed:1'] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		client.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed', 3000)).not.toBeNull();
		const codec = { capability: 'origin.relayed:1', schemaVersion: 1, encode: failures['encode-threw'], state: { onAttach: () => ({}) } };
		server.platform.publishWire('room', 'x', 1, codec);
		server.platform.publishWireBatch('room', 'x', [{ data: 2 }, { data: 3 }], codec);
		expect(relayed).toEqual([1, 2, 3]);
		client.close();
	} finally {
		await server.close();
	}
});
