// An application that rolls out a new version of a shared codec registers the
// topic prefix again. A client must only get the version it has asked for, on a
// topic that already has readers and on one nobody has joined yet.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HELLO_OK_CAP, parseBinaryFrame } from '../src/runtime/wire.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const version = (n) => ({ capability: 'ticks:' + n, schemaVersion: n, shared: true, encode: (_event, data) => Uint8Array.of(n, data) });
const [v1, v2] = [version(1), version(2)];

// Vite dev sends no binary frames.
describe.each(serverSurfaces.filter(([name]) => name !== 'Vite dev'))('a shared prefix registered for another codec on %s', (_name, boot) => {
	const clients = {};
	let server, ends = 0;
	beforeAll(async () => {
		server = await boot();
		for (const [name, caps] of Object.entries({ old: [v1.capability], recent: [v2.capability], json: [] })) {
			const client = clients[name] = await connectRealClient(server.wsUrl);
			client.send({ type: 'hello', caps: [HELLO_OK_CAP, ...caps] });
			expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
			client.ws.on('message', (raw, binary) => {
				if (binary) {
					const { schemaVersion, payload } = parseBinaryFrame(raw);
					return client.seen.push(['binary ' + schemaVersion, ...payload]);
				}
				const frame = JSON.parse(raw);
				if (frame.event === 'tick') client.seen.push(['json', frame.data]);
			});
		}
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { for (const client of Object.values(clients)) client.close(); await server?.stop(); });

	async function join(name, topic) {
		clients[name].send({ type: 'subscribe', topic, ref: 1 });
		expect(await clients[name].waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic, 3000)).not.toBeNull();
		clients[name].frames.length = 0;
	}

	/** What each client reads of one publish and a batch of two. */
	async function publish(topic, codec) {
		for (const client of Object.values(clients)) client.seen = [];
		server.platform.publishWire(topic, 'tick', 10, codec);
		server.platform.publishWireBatch(topic, 'tick', [{ data: 11 }, { data: 12 }], codec);
		// A topic of its own, so it follows all of them.
		const end = 'end ' + ++ends;
		for (const [name, client] of Object.entries(clients)) {
			client.send({ type: 'subscribe', topic: end, ref: 2 });
			expect(await client.waitFor((frame) => frame?.topic === end, 3000), name).not.toBeNull();
		}
		return Object.fromEntries(Object.entries(clients).map(([name, client]) => [name, client.seen]));
	}
	const json = [['json', 10], ['json', 11], ['json', 12]];
	const binary = (n) => [['binary ' + n, n, 10], ['binary ' + n, n, 11], ['binary ' + n, n, 12]];

	it('keeps a topic with readers on their codec and gives a new topic the new one', async () => {
		server.platform.registerWireCodec('ticks:', v1);
		await join('old', 'ticks:ACME');
		server.platform.registerWireCodec('ticks:', v2);
		server.platform.registerWireCodec('ticks:', v2);
		await join('recent', 'ticks:ACME');
		await join('json', 'ticks:ACME');
		expect(await publish('ticks:ACME', v2)).toEqual({ old: json, recent: json, json });
		expect(await publish('ticks:ACME', v1)).toEqual({ old: binary(1), recent: json, json });

		for (const client of Object.values(clients)) client.send({ type: 'unsubscribe', topic: 'ticks:ACME' });
		await expect.poll(() => server.platform.subscribers('ticks:ACME')).toBe(0);
		for (const topic of ['ticks:ACME', 'ticks:NEW']) {
			for (const name of Object.keys(clients)) await join(name, topic);
			expect(await publish(topic, v2), topic).toEqual({ old: json, recent: binary(2), json });
		}
	});
});
