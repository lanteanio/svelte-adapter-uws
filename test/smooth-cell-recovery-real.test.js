import { describe, expect, it, vi } from 'vitest';
import { connect } from '../src/client.js';
import { createTestServer } from '../src/testing.js';
import { createSmoothChannel } from '../src/plugins/smooth/client.js';
import { createCellWireCodec } from '../src/plugins/smooth/cell-codec.js';
import { hasUWS } from './helpers/real-runtime.js';

const suite = hasUWS ? describe : describe.skip;
const first = '__smoothcell:room#0,0';
const second = '__smoothcell:room#1,0';
const update = (entityId, x) => ({ entityId, data: { x, y: 0 } });
const remove = entityId => ({ entityId, remove: true });

suite('Smooth cell recovery over a live socket', () => {
	it.each(['binary', 'JSON', 'fallback'])('applies the first %s removal after sync and protects moved rows', async (lane) => {
		const peers = [];
		let binary = 0;
		let json = 0;
		vi.stubGlobal('WebSocket', class extends WebSocket {
			constructor(url) {
				super(url);
				this.addEventListener('message', ({ data }) => {
					if (typeof data === 'string') {
						if (JSON.parse(data).event === 'cell-batch') json++;
					} else if (new Uint8Array(data)[0] === 3) binary++;
				});
			}
		});
		const server = await createTestServer({ handler: {
			message(ws) { peers.push(ws); }
		} });
		const { platform } = server;
		let connection, channel;
		try {
			const wire = createCellWireCodec({ numericIds: true, fullTimestamp: false });
			const fallback = { ...wire, encode: () => null };
			platform.registerWireCodec(wire);
			connection = connect({ url: server.wsUrl, reconnectInterval: 50 });
			const names = new Map([[7, 'recovered'], [8, 'moving']]);
			channel = createSmoothChannel({
				mode: 'pull', initial: { x: 0, y: 0 }, apply: state => state,
				resolveEntityKey: id => names.get(id),
				transport: {
					sendCommand() {},
					async sync() {
						connection.send({ ready: true });
						return {
							topic: 'room', cells: 1, you: 'viewer', t: Date.now(),
							states: [{ key: 'recovered', entityId: 7, state: { x: 6, y: 0 } }]
						};
					}
				}
			});
			function sample() {
				const rows = {};
				channel.sample((key, _x, _y, state) => { rows[key] = state.x; });
				return rows;
			}
			function send(topic, ...entries) {
				const data = { t: Date.now(), entries };
				if (lane === 'JSON') platform.publish(topic, 'cell-batch', data, { seq: false });
				else platform.publishWire(topic, 'cell-batch', data, lane === 'binary' ? wire : fallback, { seq: false });
			}
			for (let i = 0; i < 2; i++) {
				await expect.poll(() => peers.length).toBe(i + 1);
				await expect.poll(sample).toEqual({ recovered: 6 });
				for (const topic of [first, second]) expect(await platform.subscribe(peers[i], topic)).toBeNull();
				// The binary lane sends the ids, JSON carries the keys. An
				// invalid id leaves a valid numeric key to resolve.
				send(first, { ...remove(7), key: 'recovered' }, { ...update(8, 8), key: 'moving' });
				await expect.poll(sample).toEqual({ moving: 8 });
				send(second, update(8, 9));
				send(first, remove(8), update(7, 10));
				await expect.poll(sample).toEqual({ moving: 9, recovered: 10 });
				send(second, { ...remove(-1), key: 8 });
				await expect.poll(sample).toEqual({ recovered: 10 });
				expect(binary).toBe(lane === 'binary' ? (i + 1) * 4 : 0);
				expect(json).toBe(lane === 'binary' ? 0 : (i + 1) * 4);
				if (i === 0) peers[i].end(1012, 'restart');
			}
		} finally {
			channel?.destroy();
			connection?.close();
			vi.unstubAllGlobals();
			await server.close();
		}
	}, 15000);

	it.each(['binary', 'JSON'])('keeps the key of a %s row that also holds an application id', async (lane) => {
		let peer;
		const server = await createTestServer({ handler: { message(ws) { peer = ws; } } });
		let connection, channel;
		try {
			connection = connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
			channel = createSmoothChannel({
				mode: 'pull', initial: { x: 0, y: 0 }, apply: state => state,
				transport: {
					sendCommand() {},
					async sync() {
						connection.send({ ready: true });
						return { topic: 'room', cells: 1, you: 'me', states: [{ key: 'me', state: { x: 0, y: 0 } }] };
					}
				}
			});
			await expect.poll(() => peer).toBeTruthy();
			await expect.poll(() => channel.self).toBe('me');
			expect(await server.platform.subscribe(peer, first)).toBeNull();
			const wire = createCellWireCodec();
			const own = { key: 'me', entityId: 3, data: { x: 9, y: 9 } };
			const bob = { key: 'bob', entityId: 7, data: { x: 1, y: 2 } };
			const rows = () => {
				const out = {};
				channel.sample((key, _x, _y, state) => { out[key] = state; });
				return out;
			};
			// A room clock that starts at zero, far from this machine's time.
			const send = (event, data) => lane === 'JSON'
				? server.platform.publish(first, event, data, { seq: false })
				: server.platform.publishWire(first, event, data, wire, { seq: false });
			send('cell-batch', { t: 100000, entries: [own, bob] });
			await expect.poll(rows).toEqual({ bob: bob.data });
			send('update', { ...bob, t: 100016, data: { x: 3, y: 4 } });
			await expect.poll(rows).toEqual({ bob: { x: 3, y: 4 } });
			send('remove', { key: 'bob', entityId: 7 });
			await expect.poll(rows).toEqual({});
		} finally {
			channel?.destroy();
			connection?.close();
			await server.close();
		}
	}, 15000);
});
