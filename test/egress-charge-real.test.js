// A publish is charged for the frames that go out: a ceiling of five deliveries
// admits five publishes to one reader, two to two readers and one to three, and
// a publish that reaches nobody is free. The readers here join through the page
// or with `ws.subscribe()`, and one of them can be excluded.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GAME_FANOUT_CAP } from '../src/runtime/handler/game-ingress.js';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const text = { capability: 'charge.text:1', schemaVersion: 1, encode: () => null };
const binary = { ...text, capability: 'charge.binary:1', encode: () => new Uint8Array([1]) };
const codecs = { text, binary, stateful: { ...binary, state: {} }, shared: { ...binary, capability: 'charge.shared:1', shared: true } };

/** Every lane publishes one event. Only the ones that take an exclusion get one. */
const lanes = {
	publish: (platform, topic) => platform.publish(topic, 'tick', 1),
	publishBatched: (platform, topic) => platform.publishBatched([{ topic, event: 'tick', data: 1 }]),
	publishGame: (platform, topic, excludeWs) => platform.publishGame(excludeWs, topic, 'tick', 1)
};
const excluding = new Set(['publishGame']);
for (const [name, codec] of Object.entries(codecs)) {
	lanes['publishWire ' + name] = (platform, topic, excludeWs) => platform.publishWire(topic, 'tick', 1, codec, { excludeWs });
	lanes['publishWireBatch ' + name] = (platform, topic, excludeWs) => platform.publishWireBatch(topic, 'tick', [{ data: 1 }], codec, { excludeWs });
	excluding.add('publishWire ' + name).add('publishWireBatch ' + name);
}

/** [joined through the page, joined with ws.subscribe, excluded] by client name. */
const rooms = [
	[['a'], [], null], [[], ['b'], null], [['a'], ['b'], null], [['a', 'c'], ['b'], null],
	[['a'], ['b'], 'a'], [['a'], ['b'], 'b'], [[], ['b'], 'b'], [['a'], ['b'], 'c']
];

describe.each(serverSurfaces)('egress charge on %s', (surface, boot) => {
	const sockets = new Set();
	const clients = {};
	let server, chargedBytes;

	beforeAll(async () => {
		server = await boot({ subscribe() {}, open(ws) { sockets.add(ws); } }, 'subhook', { windowMs: 600_000, topic: { deliveries: 5, bytes: 1e9 } });
		const built = surface === 'built production'
			&& await import(new URL('./fixture/' + variantOut('subhook') + '/handler/state.js', import.meta.url).href);
		const open = built ? built.wsConnections : sockets;
		chargedBytes = () => built ? built.counters.egressBytesWindow : server.platform.pressure.egress.bytes;
		// `c` reads binary, and compact games with it.
		for (const name of ['a', 'b', 'c']) {
			const before = new Set(open);
			const client = clients[name] = await connectRealClient(server.wsUrl);
			client.socket = await vi.waitUntil(() => [...open].find((ws) => !before.has(ws)));
			client.ws.on('message', (raw, isBinary) => {
				if (!isBinary && !raw.includes('"event":"tick"')) return;
				client.ticks++;
				client.bytes += raw.length;
			});
		}
		clients.c.send({ type: 'hello', caps: [HELLO_OK_CAP, GAME_FANOUT_CAP, ...Object.values(codecs).map((codec) => codec.capability)] });
		expect(await clients.c.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
	}, REAL_BOOT_BUDGET_MS);
	afterAll(() => server?.stop());

	async function join(topic, page, direct) {
		for (const name of page) {
			clients[name].send({ type: 'subscribe', topic, ref: 1 });
			expect(await clients[name].waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic, 3000)).not.toBeNull();
		}
		for (const name of direct) clients[name].socket.subscribe(topic);
		for (const client of Object.values(clients)) client.ticks = client.bytes = 0;
	}

	// The marker follows everything already sent, so all of it has arrived.
	async function arrived(topic) {
		for (const [name, client] of Object.entries(clients)) {
			server.platform.send(client.socket, 'control', 'end', topic);
			expect(await client.waitFor((frame) => frame?.event === 'end' && frame.data === topic, 3000), name).not.toBeNull();
		}
	}

	it.each(Object.keys(lanes))('%s', async (lane) => {
		for (const [page, direct, excluded] of rooms) {
			if (excluded && !excluding.has(lane)) continue;
			const topic = [lane, page, direct, excluded].join('|').replaceAll(' ', '-');
			await join(topic, page, direct);
			for (let i = 0; i < 8; i++) lanes[lane](server.platform, topic, excluded && clients[excluded].socket);
			await arrived(topic);
			const readers = [...page, ...direct].filter((name) => name !== excluded);
			const admitted = Math.floor(5 / readers.length);
			expect.soft(Object.fromEntries(Object.entries(clients).map(([name, { ticks }]) => [name, ticks])), topic)
				.toEqual({ a: 0, b: 0, c: 0, ...Object.fromEntries(readers.map((name) => [name, admitted])) });
		}
	});

	// Vite dev reports no figures and sends every codec as JSON. A stateful codec
	// is charged at the JSON size for every reader.
	it.runIf(surface !== 'Vite dev').each(['text', 'binary', 'shared'])('charges the bytes that a %s codec sends', async (name) => {
		for (const [page, direct, excluded] of [...rooms, [['c'], [], null]]) {
			const topic = ['bytes', name, page, direct, excluded].join('|');
			await join(topic, page, direct);
			const before = chargedBytes();
			server.platform.publishWire(topic, 'tick', '\u00fc'.repeat(200), codecs[name], { excludeWs: excluded && clients[excluded].socket });
			const charged = chargedBytes() - before;
			await arrived(topic);
			expect.soft(charged, topic).toBe(clients.a.bytes + clients.b.bytes + clients.c.bytes);
		}
	});
});
