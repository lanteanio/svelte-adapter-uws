import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { allocWireId, parseBinaryFrame } from '../src/runtime/wire.js';
import { WS_TOPIC_IDS } from '../src/runtime/utils.js';
import { decodeValue } from '../src/runtime/wire-value.js';
import { encodeGameFanoutPayload, gameRoomUsesJson } from '../src/runtime/handler/game-ingress.js';

const suite = hasUWS ? describe : describe.skip;
for (const surface of ['production', 'testing']) {
	suite('compact game fallback on ' + surface, () => {
		let server;
		let platform;
		let connections;
		let serial = 0;
		let installedPolicy = false;
		let activePolicy = () => true;
		const clients = [];
		beforeAll(async () => {
			if (surface === 'production') {
				server = await startRealRuntime();
				const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
				({ platform } = await import(pathToFileURL(path.join(built, 'platform.js')).href));
				({ wsConnections: connections } = await import(pathToFileURL(path.join(built, 'state.js')).href));
			} else {
				const { createTestServer } = await import('../src/testing.js');
				connections = new Set();
				server = await createTestServer({
					authorizeWireSubscribe: false, handler: {
					upgrade: ({ headers }) => ({ token: headers['x-token'] }),
					open: ws => { connections.add(ws); },
					close: ws => { connections.delete(ws); }
				} });
				platform = server.platform;
			}
		}, 400000);
		afterAll(async () => {
			for (const client of clients) client.close();
			if (surface === 'production') await server?.stop();
			else await server?.close();
		});

		async function connect(topics, caps = ['game.fanout:1']) {
			const token = surface + '-' + ++serial;
			const client = await connectRealClient(server.wsUrl, { headers: { cookie: 'token=' + token, 'x-token': token } });
			clients.push(client);
			const compact = [];
			client.ws.on('message', (bytes, binary) => {
				if (!binary) return;
				const frame = parseBinaryFrame(new Uint8Array(bytes));
				if (frame && frame.schemaVersion === 1) compact.push({ topicId: frame.topicId, seq: frame.seq, value: decodeValue(frame.payload) });
			});
			expect(await client.waitFor(frame => frame?.type === 'welcome', 2000)).not.toBeNull();
			const socket = [...connections].find(ws => ws.getUserData().token === token);
			expect(socket).toBeDefined();
			client.send({ type: 'hello', caps });
			for (const [i, topic] of topics.entries()) {
				client.send({ type: 'subscribe', topic, ref: i + 1 });
				expect(await client.waitFor(frame => frame?.type === 'subscribed' && frame.ref === i + 1, 2000)).not.toBeNull();
			}
			return { client, socket, compact };
		}

		async function barrier(target) {
			const event = 'barrier-' + ++serial;
			platform.send(target.socket, 'control', event, null);
			expect(await target.client.waitFor(frame => frame?.event === event, 2000)).not.toBeNull();
		}

		it.each([false, true])('counts accepted and backpressured sends but excludes drops with compact=%s', async (compact) => {
			const room = 'game:count:' + ++serial;
			const caps = compact ? ['game.fanout:1'] : [];
			const peers = [await connect([room], caps), await connect([room], caps), await connect([room], caps)];
			const original = peers.map(peer => peer.socket.send);
			const attempts = [];
			try {
				for (const [status, peer] of peers.entries()) {
					peer.socket.send = function (payload, binary, compress) {
						if (Boolean(binary) !== compact) return original[status].call(this, payload, binary, compress);
						attempts.push(status);
						if (status !== 2) original[status].call(this, payload, binary, compress);
						return status;
					};
				}
				const result = platform.publishGame(null, room, 'move', {});
				expect(attempts.sort()).toEqual([0, 1, 2]);
				expect(result.delivered).toBe(2);
			} finally {
				for (const [i, peer] of peers.entries()) {
					peer.socket.send = original[i];
					peer.client.close();
				}
			}
		});

		it('validates binary sendWire names before attaching or encoding', async () => {
			const room = 'game:names:' + ++serial;
			const target = await connect([room]);
			let calls = 0;
			const wire = {
				capability: 'game.fanout:1', schemaVersion: 1,
				state: { onAttach() { calls++; return {}; } },
				encode(event, data) { calls++; return encodeGameFanoutPayload(event, data); }
			};
			try {
				for (const bad of ['"', '\\', '\n', '\ud800']) {
					expect(() => platform.sendWire(target.socket, room + bad, 'ok', {}, wire)).toThrow(/Topic\/event/);
					expect(() => platform.sendWire(target.socket, room, 'bad' + bad, {}, wire)).toThrow(/Topic\/event/);
					expect(() => platform.sendWireBatch(target.socket, room + bad, 'ok', [{ data: {} }], wire)).toThrow(/Topic\/event/);
					expect(() => platform.sendWireBatch(target.socket, room, 'bad' + bad, [{ data: {} }], wire)).toThrow(/Topic\/event/);
				}
				expect(calls).toBe(0);
				platform.sendWire(target.socket, room, 'ok', {}, wire);
				await barrier(target);
				expect(calls).toBe(2);
				expect(target.compact.map(frame => frame.value)).toEqual([['ok', {}]]);
			} finally { target.client.close(); }
		});

		it('shares frames only between peers with the same topic id', async () => {
			const room = 'game:ids:' + ++serial;
			const other = room + ':other';
			const third = room + ':third';
			const peers = [await connect([room]), await connect([other, room]), await connect([other, third, room]), await connect([room]), await connect([other, room])];
			platform.publishGame(null, other, 'seed', {});
			platform.publishGame(null, third, 'seed', {});
			const sent = peers.map(() => []);
			for (const [i, peer] of peers.entries()) {
				const send = peer.socket.send;
				peer.socket.send = function (payload, binary, compress) { if (binary) sent[i].push(payload); return send.call(this, payload, binary, compress); };
			}
			for (const step of [1, 2]) platform.publishGame(null, room, 'move', { step }, 7);
			for (const [index, peer] of peers.entries()) {
				await barrier(peer);
				const frames = peer.compact.filter(frame => frame.value[0] === 'move');
				expect(frames.map(frame => frame.topicId)).toEqual([[2, 4, 6, 2, 4][index], [2, 4, 6, 2, 4][index]]);
				expect(frames.map(frame => [frame.seq, frame.value])).toEqual([[1, ['move', { step: 1 }, 7]], [2, ['move', { step: 2 }, 7]]]);
				peer.client.close();
			}
			for (const step of [0, 1]) {
				expect(sent[0][step]).toBe(sent[3][step]);
				expect(sent[1][step]).toBe(sent[4][step]);
				expect(sent[0][step]).not.toBe(sent[1][step]);
				expect(sent[1][step]).not.toBe(sent[2][step]);
			}
		});

		it('releases fallback metadata on connection close', async () => {
			const room = 'game:cleanup:' + ++serial;
			const target = await connect([room]);
			const userData = target.socket.getUserData();
			const send = target.socket.send;
			target.socket.send = function (payload, binary, compress) { return binary ? 2 : send.call(this, payload, binary, compress); };
			try { platform.publishGame(null, room, 'drop', {}); }
			finally { target.socket.send = send; }
			expect(gameRoomUsesJson(userData, room)).toBe(true);
			target.client.close();
			await expect.poll(() => connections.has(target.socket)).toBe(false);
			expect(gameRoomUsesJson(userData, room)).toBe(false);
		});
		it('still attaches a compatible stateful codec after another room drops', async () => {
			const room = 'game:attach:' + ++serial;
			const other = room + ':other';
			const target = await connect([room, other]);
			const send = target.socket.send;
			target.socket.send = function (payload, binary, compress) {
				return binary ? 2 : send.call(this, payload, binary, compress);
			};
			try { platform.publishGame(null, room, 'dropped', { x: 1 }); }
			finally { target.socket.send = send; }
			let attached = 0;
			platform.sendWire(target.socket, other, 'compatible', { x: 2 }, {
				capability: 'game.fanout:1', schemaVersion: 1,
				state: { onAttach() { attached++; return {}; } },
				encode(event, data) { return encodeGameFanoutPayload(event, data); }
			});
			await barrier(target);
			expect(attached).toBe(1);
			expect(target.compact.map(frame => frame.value)).toEqual([['compatible',{ x: 2 }]]);
			target.client.close();
		});

		it.each([[false, 'announce'], [false, 'frame'], [true, 'announce'], [true, 'frame']])('keeps a dropped %s/%s room on JSON without degrading other rooms or connections', async (policy, drop) => {
			if (policy && !installedPolicy) { platform.authorizeDelivery((ws, delivery) => activePolicy(ws, delivery)); installedPolicy = true; }
			const room = 'game:' + ++serial;
			const otherRoom = room + ':other';
			const target = await connect([room, otherRoom]);
			const witness = await connect([room]);
			const send = target.socket.send;
			let dropped = 0;
			target.socket.send = function (payload, binary, compress) {
				if (dropped === 0 && (drop === 'frame' ? binary === true : !binary && JSON.parse(String(payload))?.type === 'wire-id')) {
					dropped++;
					return 2;
				}
				return send.call(this, payload, binary, compress);
			};
			try { platform.publishGame(null, room, 'first', { x: 1 }, 11); }
			finally { target.socket.send = send; }
			expect(dropped).toBe(1);
			platform.publishGame(null, room, 'second', { x: 2 }, 12);
			platform.publishGame(null, otherRoom, 'other', { x: 3 }, 13);
			platform.unsubscribe(target.socket, room);
			await platform.subscribe(target.socket, room);
			platform.publishGame(null, room, 'third', { x: 4 }, 14);
			const fresh = await connect([room]);
			platform.publishGame(null, room, 'fourth', { x: 5 }, 15);
			for (const peer of [target, witness, fresh]) await barrier(peer);
			const json = target.client.frames.flatMap(raw => { try { return [JSON.parse(raw)]; } catch { return []; } });
			expect(json.filter(frame => !frame.type && frame.topic === room).map(frame => [frame.event, frame.seq, frame.id])).toEqual([
				...(drop === 'announce' ? [['first', 1, 11]] : []), ['second', 2, 12], ['third', 3, 14], ['fourth', 4, 15]
			]);
			expect(target.compact.map(frame => frame.value)).toEqual([['other', { x: 3 }, 13]]);
			expect(witness.compact.map(frame => frame.value[0])).toEqual(['first', 'second', 'third', 'fourth']);
			expect(fresh.compact.map(frame => frame.value[0])).toEqual(['fourth']);
			for (const peer of [target, witness, fresh]) peer.client.close();
		});

		it('retires and falls back a held wire-id shared between a non-game codec and publishGame', async () => {
			if (!installedPolicy) { platform.authorizeDelivery((ws, delivery) => activePolicy(ws, delivery)); installedPolicy = true; }
			const room = 'game:shared-wid:' + ++serial;
			const otherRoom = room + ':other';
			const customCodec = {
				capability: 'custom.shared-wid:1',
				schemaVersion: 99,
				encode: () => Uint8Array.of(7)
			};
			const target = await connect([room, otherRoom], ['custom.shared-wid:1', 'game.fanout:1']);
			const userData = target.socket.getUserData();
			let release;
			const held = new Promise(done => { release = done; });
			activePolicy = (_ws, delivery) => (delivery.event === 'hold' ? held : true);
			const send = target.socket.send;
			let refusedAnnounce = 0;
			try {
				platform.publish(room, 'hold', 0);
				platform.publishWire(room, 'custom', { n: 1 }, customCodec);
				const pending = allocWireId(userData, WS_TOPIC_IDS, room);
				expect(pending.isNew).toBe(false);
				platform.publishGame(null, room, 'first', { x: 1 }, 21);
				platform.publishGame(null, otherRoom, 'other', { x: 2 }, 22);
				target.socket.send = function (payload, binary, compress) {
					if (refusedAnnounce === 0 && !binary && typeof payload === 'string' && payload.includes('"type":"wire-id"') && payload.includes(JSON.stringify(room))) {
						refusedAnnounce++;
						return 2;
					}
					return send.call(this, payload, binary, compress);
				};
				release(true);
				await barrier(target);
				expect(refusedAnnounce).toBe(1);
				expect(gameRoomUsesJson(userData, room)).toBe(true);
				expect(gameRoomUsesJson(userData, otherRoom)).toBe(false);
				expect(allocWireId(userData, WS_TOPIC_IDS, room)).toEqual({ id: pending.id + 4, isNew: true });
				platform.publishGame(null, room, 'second', { x: 3 }, 23);
				await barrier(target);
				const json = target.client.frames.flatMap(raw => { try { return [JSON.parse(raw)]; } catch { return []; } });
				expect(json.filter(frame => !frame.type && frame.topic === room && frame.event !== 'hold').map(frame => [frame.event, frame.seq, frame.id])).toEqual([
					['first', 3, 21], ['second', 4, 23]
				]);
				expect(target.compact.map(frame => frame.value)).toEqual([['other', { x: 2 }, 22]]);
			} finally {
				activePolicy = () => true;
				target.socket.send = send;
				target.client.close();
			}
		});
	});
}
