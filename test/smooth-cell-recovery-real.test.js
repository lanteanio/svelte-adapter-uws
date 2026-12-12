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
			const wire = createCellWireCodec();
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
				// A numeric binding wins over an alias. An invalid binding
				// leaves a valid numeric key available for resolution.
				send(first, { ...remove(7), key: 'old-alias' }, { ...update(8, 8), key: 'new-alias' });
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
});
