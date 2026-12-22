// A stateful codec that fails for a connection leaves it on JSON for that
// capability until it reconnects. Shared topics it already read in binary have
// to follow, in order and for that one connection only.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP, WIRE_ID_BATCH_CAP, parseBinaryFrame } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const encode = (_event, data) => Uint8Array.of(data);
const shared = { capability: 'retire:1', schemaVersion: 1, shared: true, encode };
const other = { ...shared, capability: 'other:1' };

describe.each(serverSurfaces.filter(([name]) => name !== 'Vite dev'))('shared topics of a retired codec on %s', (surface, boot) => {
	const sockets = new Set();
	let server, platform, open, mark = 0;

	beforeAll(async () => {
		server = await boot({ open(ws) { sockets.add(ws); } });
		platform = server.platform;
		open = surface === 'built production'
			? (await import(new URL('./fixture/' + variantOut('default') + '/handler/state.js', import.meta.url).href)).wsConnections
			: sockets;
	}, REAL_BOOT_BUDGET_MS);
	afterAll(() => server?.stop());

	async function reader(topics, caps) {
		const before = new Set(open);
		const client = await connectRealClient(server.wsUrl);
		client.socket = await vi.waitUntil(() => [...open].find((ws) => !before.has(ws)));
		const ids = new Map();
		client.seen = [];
		client.ws.on('message', (raw, binary) => {
			if (binary) {
				const frame = parseBinaryFrame(raw);
				return client.seen.push([ids.get(frame.topicId), frame.payload[0], 'binary']);
			}
			const msg = JSON.parse(raw.toString());
			if (msg.type === 'wire-id') ids.set(msg.id, msg.topic);
			else if (msg.event === 'x') client.seen.push([msg.topic, msg.data, 'json']);
		});
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, shared.capability, other.capability, ...caps] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		for (const topic of topics) expect(await platform.subscribe(client.socket, topic)).toBeNull();
		client.received = async () => {
			platform.send(client.socket, 'control', 'mark', ++mark);
			expect(await client.waitFor((frame) => frame?.event === 'mark' && frame.data === mark, 3000)).not.toBeNull();
			return client.seen.splice(0);
		};
		return client;
	}

	it('moves them to JSON before the state is detached', async () => {
		const [one, two, kept] = ['one', 'two', 'kept'].map((name) => 'retire-' + name);
		const failing = await reader([one, two, kept], []);
		const healthy = await reader([one, two, kept], []);
		let detached = 0;
		const stateful = {
			capability: shared.capability, schemaVersion: 1, encode,
			state: {
				onAttach: () => ({ schemaVersion: 128 }),
				onDetach() { detached++; platform.publishWire(one, 'x', 2, shared); }
			}
		};
		platform.publishWire(one, 'x', 1, shared);
		platform.publishWire(two, 'x', 1, shared);
		platform.publishWire(kept, 'x', 1, other);
		expect(() => platform.sendWire(failing.socket, 'elsewhere', 'x', 0, stateful)).toThrow(/schemaVersion/);
		platform.publishWire(one, 'x', 3, shared);
		platform.publishWireBatch(two, 'x', [{ data: 2 }, { data: 3 }], shared);
		platform.publishWire(kept, 'x', 2, other);

		expect(await failing.received()).toEqual([
			[one, 1, 'binary'], [two, 1, 'binary'], [kept, 1, 'binary'],
			[one, 2, 'json'], [one, 3, 'json'], [two, 2, 'json'], [two, 3, 'json'], [kept, 2, 'binary']
		]);
		expect((await healthy.received()).every(([, , form]) => form === 'binary')).toBe(true);
		expect(detached).toBe(1);
		failing.close();
		const again = await reader([one], []);
		platform.publishWire(one, 'x', 4, shared);
		expect(await again.received()).toEqual([[one, 4, 'binary']]);
	});

	it('retires the shared id with its last reader', async () => {
		const topic = 'retire-last';
		const client = await reader([topic], [WIRE_ID_BATCH_CAP]);
		platform.publishWire(topic, 'x', 1, shared);
		const stateful = { capability: shared.capability, encode, state: { onAttach: () => ({ schemaVersion: 128 }) } };
		expect(() => platform.sendWire(client.socket, topic, 'x', 0, stateful)).toThrow(/schemaVersion/);
		platform.publishWire(topic, 'x', 2, shared);
		expect(await client.received()).toEqual([[topic, 1, 'binary'], [topic, 2, 'json']]);
		const ids = client.frames.filter((raw) => raw.startsWith('{')).map((raw) => JSON.parse(raw)).filter((frame) => frame.type?.startsWith('wire-id'));
		expect(ids.map((frame) => frame.type)).toEqual(['wire-id', 'wire-id-retire']);
	});
});
