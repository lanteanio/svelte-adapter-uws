// A prepared send answers and sends what send() and sendWire() do, and makes
// what its recipients have in common once.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const bytes = (data) => Uint8Array.from(JSON.stringify(data), (c) => c.charCodeAt(0));
const stateless = { capability: 'prepared:1', schemaVersion: 1, encode: vi.fn((_event, data) => (data.skip ? null : bytes(data))) };
const stateful = {
	capability: 'prepared.state:1', schemaVersion: 1, state: { onAttach: () => ({ sent: 0 }) },
	encode: (_event, data, state) => bytes({ ...data, nth: state ? ++state.sent : null })
};

describe.each(serverSurfaces)('platform.prepareSend on %s', (surface, boot) => {
	const sockets = new Set();
	const clients = [];
	let server, platform, open, mark = 0;

	beforeAll(async () => {
		server = await boot({ open(ws) { sockets.add(ws); } });
		platform = server.platform;
		open = surface === 'built production'
			? (await import(new URL('./fixture/' + variantOut('default') + '/handler/state.js', import.meta.url).href)).wsConnections
			: sockets;
	}, REAL_BOOT_BUDGET_MS);
	afterEach(() => { for (const client of clients.splice(0)) client.close(); });
	afterAll(() => server?.stop());

	async function connect(...caps) {
		const before = new Set(open);
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		client.socket = await vi.waitUntil(() => [...open].find((ws) => !before.has(ws)));
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, ...caps] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		client.seen = [];
		client.ws.on('message', (raw, binary) => { client.seen.push(binary ? raw.toString('hex') : raw.toString()); });
		client.received = async () => {
			platform.send(client.socket, 'control', 'mark', ++mark);
			expect(await client.waitFor((frame) => frame?.event === 'mark' && frame.data === mark, 3000)).not.toBeNull();
			return client.seen.splice(0).filter((frame) => !frame.includes('"control"'));
		};
		return client;
	}
	/** A value that counts how often it is serialized. */
	const counted = (value) => {
		const data = { ...value };
		const toJSON = vi.fn(() => value);
		Object.defineProperty(data, 'toJSON', { value: toJSON });
		return { data, toJSON };
	};

	const lanes = [
		['a JSON message', undefined],
		['a codec without state', stateless],
		['a codec with state', stateful]
	];
	it.each(lanes)('sends %s as the ordinary calls do, serialized once', async (_name, wire) => {
		const group = [await connect(), await connect(), await connect(stateless.capability), await connect(stateless.capability, 'wire.noseq:1'), await connect(stateful.capability), await connect(stateful.capability)];
		for (const options of [undefined, { seq: 7 }, { seq: 8, epoch: 5, compress: true }]) {
			// Twice, so the topic is known to each connection when the comparison starts.
			const ordinary = [];
			for (let i = 0; i < 2; i++) for (const { socket } of group) {
				const status = wire ? platform.sendWire(socket, 'prepared', 'x', { id: 1 }, wire, options) : platform.send(socket, 'prepared', 'x', { id: 1 }, options);
				if (i === 1) ordinary.push(status);
			}
			const expected = [];
			for (const client of group) expected.push((await client.received()).at(-1).replace(/6e7468223a\w+$/, ''));

			const { data, toJSON } = counted({ id: 1 });
			stateless.encode.mockClear();
			const send = platform.prepareSend('prepared', 'x', data, wire, options);
			expect(toJSON).not.toHaveBeenCalled();
			expect(group.map(({ socket }) => send(socket))).toEqual(ordinary);
			for (const [i, client] of group.entries()) {
				const frames = await client.received();
				expect(frames).toHaveLength(1);
				expect(frames[0].replace(/6e7468223a\w+$/, '')).toBe(expected[i]);
			}
			// Once for the text, and once for each encode call that reads the value.
			const encodes = surface === 'Vite dev' || !wire ? 0 : wire === stateless ? 1 : 2;
			if (wire === stateless) expect(stateless.encode).toHaveBeenCalledTimes(encodes);
			expect(toJSON).toHaveBeenCalledTimes(1 + (wire === stateless ? encodes : 0));
		}
	});

	it('keeps the message when the codec fills one buffer again and again', async () => {
		const buffer = Buffer.alloc(8);
		const reusing = { ...stateless, encode: (_event, data) => buffer.subarray(0, buffer.write(data)) };
		const group = [await connect(stateless.capability), await connect(stateless.capability)];
		// The topics get other numbers on the second connection, so no frame can be shared.
		platform.sendWire(group[1].socket, 'reused.other', 'x', 'other', reusing);
		const sends = ['first', 'secon'].map((text) => platform.prepareSend('reused.' + text, 'x', text, reusing));
		for (const { socket } of group) for (const send of sends) send(socket);
		for (const [i, client] of group.entries()) {
			const frames = (await client.received()).slice(-4).filter((frame) => !frame.startsWith('{"type"'));
			if (surface === 'Vite dev') expect(frames.map((frame) => JSON.parse(frame).data).slice(-2)).toEqual(['first', 'secon']);
			else expect(frames.slice(-2).map((frame) => Buffer.from(frame, 'hex').subarray(-5).toString()), String(i)).toEqual(['first', 'secon']);
		}
	});

	it('makes nothing for connections that are skipped, and each flush anew', async () => {
		const client = await connect(stateless.capability);
		const { data, toJSON } = counted({ id: 2 });
		stateless.encode.mockClear();
		platform.prepareSend('prepared', 'x', data, stateless);
		expect(toJSON).not.toHaveBeenCalled();
		expect(stateless.encode).not.toHaveBeenCalled();
		// The caller reuses one array for every flush.
		const positions = [];
		for (const n of [1, 2]) {
			positions[0] = n;
			expect(platform.prepareSend('prepared', 'x', positions)(client.socket)).toBe(1);
		}
		expect((await client.received()).map((frame) => JSON.parse(frame).data)).toEqual([[1], [2]]);
	});

	it('answers for a closed connection, a refused option and a value without a JSON form as they do', async () => {
		const client = await connect();
		expect(() => platform.prepareSend('prepared', 'x', 1, null, { seq: true })).toThrow(TypeError);
		expect(() => platform.prepareSend('prepared', 'x', 1, { ...stateless, schemaVersion: 128 })).toThrow();
		const broken = platform.prepareSend('prepared', 'x', 1n);
		expect(() => broken(client.socket)).toThrow(TypeError);
		const declined = platform.prepareSend('prepared', 'x', { skip: 1 }, stateless);
		expect(declined(client.socket)).toBe(1);
		expect((await client.received()).map((frame) => JSON.parse(frame).data)).toEqual([{ skip: 1 }]);
		client.close();
		await vi.waitUntil(() => { try { client.socket.getBufferedAmount(); return false; } catch { return true; } });
		for (const wire of [undefined, stateless]) expect(platform.prepareSend('prepared', 'x', 1, wire)(client.socket)).toBe(2);
	});

	it.skipIf(surface === 'Vite dev')('reports a frame that a slow client drops, and still reaches the others', async () => {
		const slow = await connect(stateless.capability);
		const other = await connect(stateless.capability);
		slow.ws.pause();
		const filler = 'x'.repeat(256 * 1024);
		for (let i = 0; i < 1000 && platform.send(slow.socket, 'control', 'fill', filler) !== 2; i++);
		for (const wire of [undefined, stateless]) {
			const send = platform.prepareSend('prepared', 'x', { id: 4 }, wire);
			expect([send(slow.socket), send(other.socket)]).toEqual([2, 1]);
		}
		expect((await other.received()).filter((frame) => !frame.startsWith('{"type"'))).toHaveLength(2);
		slow.ws.terminate();
	});

	// A policy stays for the rest of the server's life, so this runs last.
	it('asks a delivery policy for each connection, also when it sends the rest itself', async () => {
		const group = [await connect(), await connect(stateless.capability), await connect()];
		const asked = [];
		let send = platform.prepareSend('prepared', 'x', { id: 3 }, stateless);
		platform.authorizeDelivery((ws, { topic, data }) => {
			if (topic !== 'prepared') return true;
			asked.push(data);
			// Reentrant: the first decision sends to the last connection.
			if (asked.length === 1) send(group[2].socket);
			return ws !== group[1].socket;
		});
		send(group[0].socket);
		send(group[1].socket);
		expect(asked).toHaveLength(3);
		for (const client of [group[0], group[2]]) expect((await client.received()).map((frame) => JSON.parse(frame).data)).toEqual([{ id: 3 }]);
		await vi.waitUntil(() => group[1].ws.readyState === 3);
		expect(group[1].seen.filter((frame) => !frame.startsWith('{"type"'))).toEqual([]);
	});
});
