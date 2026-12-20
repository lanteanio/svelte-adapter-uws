import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { createSharedWireIdTable, sharedTopicAvailable, MAX_SHARED_TOPICS } from '../src/runtime/handler/shared-wire-id.js';
import { deliverStatelessWireFanout } from '../src/runtime/handler/wire-fanout.js';
import { WS_CAPS, WS_SUBSCRIPTIONS } from '../src/runtime/utils.js';
import { observeSubscriptionRemovals } from '../src/subscriptions.js';
import { createCellWireCodec, CELL_CAPABILITY } from '../src/plugins/smooth/cell-codec.js';
import { decodeCell } from '../src/plugins/smooth/cell-decode.js';

const suite = hasUWS ? describe : describe.skip;

for (const surface of ['production', 'testing']) {
	suite('lazy stateless JSON envelope serialization on ' + surface, () => {
		let server;
		let platform;
		let connections;
		let serial = 0;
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
					authorizeWireSubscribe: false,
					handler: {
						upgrade: ({ headers }) => ({ token: headers['x-token'] }),
						open: (ws) => { connections.add(ws); },
						close: (ws) => { connections.delete(ws); }
					}
				});
				platform = server.platform;
			}
		}, 400000);

		afterAll(async () => {
			for (const client of clients) client.close();
			if (surface === 'production') await server?.stop();
			else await server?.close();
		});

		async function connect(topics, caps = []) {
			const token = surface + '-lazy-' + ++serial;
			const client = await connectRealClient(server.wsUrl, {
				headers: { cookie: 'token=' + token, 'x-token': token }
			});
			clients.push(client);
			const binaryFrames = [];
			client.ws.on('message', (bytes, binary) => {
				if (!binary) return;
				const parsed = parseBinaryFrame(new Uint8Array(bytes));
				if (parsed) binaryFrames.push(parsed);
			});
			expect(await client.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
			const socket = [...connections].find((ws) => ws.getUserData().token === token);
			expect(socket).toBeDefined();
			if (caps.length > 0) client.send({ type: 'hello', caps });
			for (const [i, topic] of topics.entries()) {
				client.send({ type: 'subscribe', topic, ref: i + 1 });
				expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === i + 1, 2000)).not.toBeNull();
			}
			return { client, socket, binaryFrames };
		}

		async function barrier(target) {
			const event = 'barrier-' + ++serial;
			platform.send(target.socket, 'control', event, null);
			expect(await target.client.waitFor((f) => f?.event === event, 2000)).not.toBeNull();
		}

		it.each([false, true])('skips outer JSON on the first shared cell delivery, batch %s', async (batch) => {
			const codec = createCellWireCodec();
			const topic = 'cell-first-' + ++serial;
			const bin = await connect([topic], [CELL_CAPABILITY]);
			const unrelated = await connect([topic + '-other']);
			let serialized = 0;
			const data = { key: 'p', t: 4, data: { x: 1, y: 2 } };
			Object.defineProperty(data, 'toJSON', { value() { serialized++; return data; } });
			try {
				if (batch) platform.publishWireBatch(topic, 'update', [{ data }, { data }], codec);
				else platform.publishWire(topic, 'update', data, codec);
				await barrier(bin);
				expect(bin.binaryFrames).toHaveLength(batch ? 2 : 1);
				expect(serialized).toBe(0);
			} finally {
				bin.client.close();
				unrelated.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it.each([false, true])('skips outer JSON on unwatched shared topics and after the last subscriber leaves, batch %s', async (batch) => {
			const codec = createCellWireCodec();
			const emptyTopic = 'cell-empty-' + ++serial;
			const leavingTopic = 'cell-leave-' + ++serial;
			const bin = await connect([leavingTopic], [CELL_CAPABILITY]);
			const unrelated = await connect([emptyTopic + '-other']);
			const makeCounted = () => {
				let outer = 0;
				const data = { key: 'p', t: 4, data: { x: 1, y: 2 } };
				Object.defineProperty(data, 'toJSON', { value() { outer++; return data; } });
				return { data, count: () => outer };
			};
			try {
				// Never-subscribed shared topic: two consecutive publishes stay at 0 outer serializations.
				for (let round = 0; round < 2; round++) {
					const probe = makeCounted();
					if (batch) {
						expect(platform.publishWireBatch(emptyTopic, 'update', [{ data: probe.data }, { data: probe.data }], codec)).toBe(false);
					} else {
						expect(platform.publishWire(emptyTopic, 'update', probe.data, codec)).toBe(false);
					}
					expect(probe.count()).toBe(0);
				}

				// Promote leavingTopic, unsubscribe the sole subscriber (keeping bin connected), and publish again.
				expect(platform.publishWire(leavingTopic, 'update', { key: 'warm', t: 1, data: { x: 0, y: 0 } }, codec)).toBe(true);
				await barrier(bin);
				expect(bin.binaryFrames).toHaveLength(1);
				bin.client.send({ type: 'unsubscribe', topic: leavingTopic });
				await expect.poll(() => {
					const subs = bin.socket.getUserData()[WS_SUBSCRIPTIONS];
					return !subs || !subs.has(leavingTopic);
				}, { timeout: 2000 }).toBe(true);

				const afterLeave = makeCounted();
				if (batch) {
					expect(platform.publishWireBatch(leavingTopic, 'update', [{ data: afterLeave.data }, { data: afterLeave.data }], codec)).toBe(false);
				} else {
					expect(platform.publishWire(leavingTopic, 'update', afterLeave.data, codec)).toBe(false);
				}
				expect(afterLeave.count()).toBe(0);
			} finally {
				bin.client.close();
				unrelated.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it.each([false, true])('skips outer JSON for excludeWs on a promoted binary-only shared topic despite unrelated JSON connections, batch %s', async (batch) => {
			const codec = createCellWireCodec();
			const topic = 'cell-exclude-' + ++serial;
			const b1 = await connect([topic], [CELL_CAPABILITY]);
			const b2 = await connect([topic], [CELL_CAPABILITY]);
			const unrelatedJson = await connect([topic + '-unrelated'], []);
			try {
				// Promote the shared topic to binary-only cohorts.
				platform.publishWire(topic, 'update', { key: 'seed', t: 1, data: { x: 0, y: 0 } }, codec);
				await barrier(b1);
				await barrier(b2);
				expect(b1.binaryFrames).toHaveLength(1);
				expect(b2.binaryFrames).toHaveLength(1);

				let outer = 0;
				const data = { key: 'p1', t: 2, data: { x: 5, y: 6, hp: 80 } };
				Object.defineProperty(data, 'toJSON', { value() { outer++; return data; } });
				if (batch) {
					platform.publishWireBatch(topic, 'update', [
						{ data, excludeWs: b1.socket },
						{ data, excludeWs: b1.socket }
					], codec);
					platform.publishWireBatch(topic, 'update', [{ data }], codec, { excludeWs: b1.socket });
				} else {
					platform.publishWire(topic, 'update', data, codec, { excludeWs: b1.socket });
				}
				expect(outer).toBe(0);
				await barrier(b1);
				await barrier(b2);
				expect(b1.binaryFrames).toHaveLength(1);
				expect(b2.binaryFrames).toHaveLength(batch ? 4 : 2);

				// Once a JSON reader subscribes to THIS topic, excludeWs falls back to serializing.
				const jsonMember = await connect([topic], []);
				try {
					let mixedOuter = 0;
					const mixedData = { key: 'p2', t: 3, data: { x: 7, y: 8, hp: 70 } };
					Object.defineProperty(mixedData, 'toJSON', { value() { mixedOuter++; return mixedData; } });
					if (batch) {
						platform.publishWireBatch(topic, 'update', [{ data: mixedData, excludeWs: b1.socket }], codec);
					} else {
						platform.publishWire(topic, 'update', mixedData, codec, { excludeWs: b1.socket });
					}
					expect(mixedOuter).toBe(1);
					expect(await jsonMember.client.waitFor((f) => f?.topic === topic && f.data?.key === 'p2', 2000)).not.toBeNull();
				} finally {
					jsonMember.client.close();
					await expect.poll(() => connections.has(jsonMember.socket)).toBe(false);
				}
			} finally {
				b1.client.close();
				b2.client.close();
				unrelatedJson.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it.each(['cold', 'promoted'])('checks only remaining shared cell readers when excluding a sender on a %s topic', async (mode) => {
			const codec = createCellWireCodec();
			const topic = 'cell-sender-' + ++serial;
			const reader = await connect([topic], [CELL_CAPABILITY]);
			const sender = await connect([topic], mode === 'cold' ? [CELL_CAPABILITY] : []);
			const other = await connect([topic + '-other']);
			try {
				if (mode === 'promoted') {
					platform.publishWire(topic, 'update', { key: 'seed', t: 1, data: { x: 0, y: 0 } }, codec);
					expect(await sender.client.waitFor(f => f?.data?.key === 'seed', 2000)).not.toBeNull();
				}
				const single = trackedUpdate('one', { x: 3, y: 4, hp: 80 }, 2);
				const pair = trackedUpdate('two', { x: 5, y: 6, hp: 75 }, 3);
				platform.publishWire(topic, 'update', single.payload, codec, { excludeWs: sender.socket });
				platform.publishWireBatch(topic, 'update', [
					{ data: pair.payload, excludeWs: null },
					{ data: pair.payload, excludeWs: sender.socket }
				], codec, { excludeWs: sender.socket });
				await barrier(reader);
				await barrier(sender);
				const keys = reader.binaryFrames.map(f => decodeCell(f.payload, f.schemaVersion).data.key);
				expect(keys).toEqual(mode === 'cold' ? ['one', 'two', 'two'] : ['seed', 'one', 'two', 'two']);
				expect(sender.binaryFrames).toHaveLength(0);
				expect(await sender.client.waitFor(f => f?.topic === topic && f.event === 'update' && f.data.key !== 'seed', 0)).toBeNull();
				expect([single.counts(), pair.counts()]).toEqual([{ outer: 0, inner: 1 }, { outer: 0, inner: 2 }]);
			} finally {
				reader.client.close();
				sender.client.close();
				other.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it.each(['cold', 'promoted'])('preflights a remaining JSON reader after an exclusion override on a %s topic', async (mode) => {
			const topic = 'fallback-sender-' + ++serial;
			const codec = { shared: true, capability: 'fallback:1', schemaVersion: 1, encode: () => Uint8Array.of(7) };
			const bin = await connect([topic], [codec.capability]);
			const json = await connect([topic]);
			try {
				if (mode === 'promoted') platform.publishWire(topic, 'tick', 1, codec);
				expect(() => platform.publishWire(topic, 'tick', 2n, codec, { excludeWs: bin.socket })).toThrow(TypeError);
				expect(() => platform.publishWireBatch(topic, 'tick', [
					{ data: 2 },
					{ data: 3n, excludeWs: bin.socket }
				], codec, { excludeWs: json.socket })).toThrow(TypeError);
				platform.publishWire(topic, 'tick', 4, codec, { excludeWs: bin.socket });
				expect(await json.client.waitFor(f => f?.topic === topic && f.data === 4, 2000))
					.toMatchObject({ parsed: { seq: mode === 'cold' ? 1 : 2 } });
				await barrier(bin);
				expect(bin.binaryFrames).toHaveLength(mode === 'cold' ? 0 : 1);
			} finally {
				bin.client.close();
				json.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it('requires JSON after a dropped per-socket wire id unless that reader is excluded', async () => {
			const topic = 'fallback-degraded-' + ++serial;
			const codec = { shared: true, capability: 'fallback:1', schemaVersion: 1, encode: () => Uint8Array.of(7) };
			const bin = await connect([topic], [codec.capability]);
			const peer = await connect([topic], [codec.capability]);
			const send = peer.socket.send;
			try {
				platform.publishWire(topic, 'tick', 1, codec);
				await barrier(peer);
				peer.socket.send = function (payload, binary, compress) {
					if (!binary && typeof payload === 'string' && payload.includes('"type":"wire-id"')) return 2;
					return send.call(this, payload, binary, compress);
				};
				platform.publishWire(topic, 'tick', 2, codec, { excludeWs: bin.socket });
				peer.socket.send = send;
				expect(await peer.client.waitFor(f => f?.topic === topic && f.data === 2, 2000))
					.toMatchObject({ parsed: { seq: 2 } });
				expect(() => platform.publishWire(topic, 'tick', 3n, codec, { excludeWs: bin.socket })).toThrow(TypeError);
				platform.publishWire(topic, 'tick', 4n, codec, { excludeWs: peer.socket });
				await barrier(bin);
				expect(bin.binaryFrames.map(f => f.seq)).toEqual([1, 3]);
			} finally {
				peer.socket.send = send;
				bin.client.close();
				peer.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it.each(['mixed', 'refused'])('preflights the first shared fallback with %s readers', async (mode) => {
			const topic = 'fallback-first-' + ++serial;
			const codec = { shared: true, capability: 'fallback:1', schemaVersion: 1, encode: () => Uint8Array.of(7) };
			const bin = await connect([topic], [codec.capability]);
			const peer = await connect([topic], mode === 'mixed' ? [] : [codec.capability]);
			const send = peer.socket.send;
			if (mode === 'refused') peer.socket.send = function (payload, binary, compress) {
				if (!binary && typeof payload === 'string' && payload.includes('"type":"wire-id"')) return 2;
				return send.call(this, payload, binary, compress);
			};
			try {
				expect(() => platform.publishWireBatch(topic, 'tick', [{ data: 1 }, { data: 2n }], codec)).toThrow(TypeError);
				expect(() => platform.publishWire(topic, 'tick', 2n, codec)).toThrow(TypeError);
				platform.publishWire(topic, 'tick', 1, codec);
				await barrier(bin);
				expect(bin.binaryFrames).toHaveLength(1);
				expect(bin.binaryFrames[0].seq).toBe(1);
				expect(await peer.client.waitFor(f => f?.topic === topic && f.event === 'tick', 2000)).toMatchObject({ parsed: { data: 1, seq: 1 } });
			} finally {
				peer.socket.send = send;
				bin.client.close();
				peer.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		function trackedUpdate(key, state, t) {
			let outerCalls = 0;
			let innerCalls = 0;
			const inner = { ...state };
			Object.defineProperty(inner, 'toJSON', {
				value() {
					innerCalls++;
					return state;
				}
			});
			const payload = { key, data: inner, t };
			Object.defineProperty(payload, 'toJSON', {
				value() {
					outerCalls++;
					return { key, data: inner, t };
				}
			});
			return { payload, counts: () => ({ outer: outerCalls, inner: innerCalls }) };
		}

		it('avoids double JSON.stringify on binary-only shared cell topics and resumes cleanly when a JSON peer joins', async () => {
			const cellCodec = createCellWireCodec();
			const topic = 'cell-arena-' + ++serial;
			const otherTopic = 'cell-unrelated-' + ++serial;
			let binPeer;
			let unrelatedJsonPeer;
			try {
				binPeer = await connect([topic], [CELL_CAPABILITY]);
				unrelatedJsonPeer = await connect([otherTopic], []);
				// First publish promotes the topic into shared cohorts.
				platform.publishWire(topic, 'update', { key: 'warmup', data: { x: 0, y: 0 }, t: 10 }, cellCodec);
				await barrier(binPeer);
				expect(binPeer.binaryFrames.length).toBe(1);

				// Custom state serializers still run once, without an outer JSON envelope.
				const rich = trackedUpdate('p1', { x: 12.5, y: 34.25, hp: 90, ammo: 18 }, 20);
				platform.publishWire(topic, 'update', rich.payload, cellCodec);
				expect(rich.counts()).toEqual({ outer: 0, inner: 1 });

				// Even a position can customize its serialized form.
				const xy = trackedUpdate('p1', { x: 13.5, y: 35.25 }, 30);
				platform.publishWire(topic, 'update', xy.payload, cellCodec);
				expect(xy.counts()).toEqual({ outer: 0, inner: 1 });

				let removeOuter = 0;
				const removeData = { key: 'p1', toJSON() { removeOuter++; return { key: 'p1' }; } };
				platform.publishWire(topic, 'remove', removeData, cellCodec);
				expect(removeOuter).toBe(0);

				await barrier(binPeer);
				expect(binPeer.binaryFrames.length).toBe(4);
				expect(decodeCell(binPeer.binaryFrames[1].payload, binPeer.binaryFrames[1].schemaVersion)).toEqual({
					event: 'update', data: { key: 'p1', data: { x: 12.5, y: 34.25, hp: 90, ammo: 18 } }, t: 20
				});
				expect(decodeCell(binPeer.binaryFrames[2].payload, binPeer.binaryFrames[2].schemaVersion)).toEqual({
					event: 'update', data: { key: 'p1', data: { x: 13.5, y: 35.25 } }, t: 30
				});
				expect(decodeCell(binPeer.binaryFrames[3].payload, binPeer.binaryFrames[3].schemaVersion)).toEqual({
					event: 'remove', data: { key: 'p1' }
				});

				// Stateless publishWireBatch on binary-only promoted shared topic also skips outer JSON.stringify.
				const batchItems = [
					trackedUpdate('b1', { x: 1, y: 2 }, 40),
					trackedUpdate('b2', { x: 3, y: 4, hp: 50 }, 41)
				];
				platform.publishWireBatch(topic, 'update', batchItems.map((b) => ({ data: b.payload })), cellCodec);
				expect(batchItems[0].counts()).toEqual({ outer: 0, inner: 1 });
				expect(batchItems[1].counts()).toEqual({ outer: 0, inner: 1 });

				// When a JSON-only peer joins THIS topic, outer envelope serialization resumes immediately.
				const jsonPeer = await connect([topic], []);
				try {
					const mixed = trackedUpdate('p2', { x: 5, y: 6, hp: 75 }, 50);
					platform.publishWire(topic, 'update', mixed.payload, cellCodec);
					expect(mixed.counts()).toEqual({ outer: 1, inner: 2 });
					await barrier(jsonPeer);
					await barrier(binPeer);
					const jsonFrames = jsonPeer.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
					const delivered = jsonFrames.find((f) => f.topic === topic && f.event === 'update' && f.data?.key === 'p2');
					expect(delivered).toBeDefined();
					expect(delivered.data.data).toEqual({ x: 5, y: 6, hp: 75 });
					const lastBin = binPeer.binaryFrames[binPeer.binaryFrames.length - 1];
					expect(lastBin.seq).toBe(delivered.seq);
				} finally {
					jsonPeer.client.close();
					await expect.poll(() => connections.has(jsonPeer.socket)).toBe(false);
				}

				// Once the JSON peer leaves, outer JSON.stringify drops back to 0.
				const seqBeforeAfterLeave = binPeer.binaryFrames[binPeer.binaryFrames.length - 1].seq;
				const afterLeave = trackedUpdate('p3', { x: 7, y: 8, hp: 60 }, 60);
				platform.publishWire(topic, 'update', afterLeave.payload, cellCodec);
				expect(afterLeave.counts()).toEqual({ outer: 0, inner: 1 });

				// Declined unserializable payload throws TypeError before stamping seq (no seq gap).
				await barrier(binPeer);
				const seqBeforeBad = binPeer.binaryFrames[binPeer.binaryFrames.length - 1].seq;
				expect(seqBeforeBad).toBe(seqBeforeAfterLeave + 1);
				expect(() => platform.publishWire(topic, 'update', { key: 'bad', data: { bad: 1n }, t: 70 }, cellCodec)).toThrow(TypeError);
				// Declined unserializable entry in stateless publishWireBatch also refuses the whole batch without stamping seq.
				expect(() => platform.publishWireBatch(topic, 'update', [
					{ data: { key: 'ok-entry', data: { x: 1, y: 2 }, t: 70 } },
					{ data: { key: 'bad-entry', data: { bad: 1n }, t: 70 } }
				], cellCodec)).toThrow(TypeError);
				platform.publishWire(topic, 'update', { key: 'good', data: { x: 9, y: 10 }, t: 71 }, cellCodec);
				await barrier(binPeer);
				expect(binPeer.binaryFrames[binPeer.binaryFrames.length - 1].seq).toBe(seqBeforeBad + 1);
			} finally {
				binPeer?.client.close();
				unrelatedJsonPeer?.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it('lazily builds fallback JSON only when a non-shared all-capable stateless walk encounters a dropped wire-id', async () => {
			const customCap = 'custom.lazy-walk:1';
			const customCodec = {
				capability: customCap,
				schemaVersion: 7,
				encode: () => Uint8Array.of(1, 2, 3)
			};
			const topic = 'lazy-walk-' + ++serial;
			const p1 = await connect([topic], [customCap]);
			const p2 = await connect([topic], [customCap]);
			try {
				let outerCalls = 0;
				const first = { n: 1, toJSON() { outerCalls++; return { n: 1 }; } };
				platform.publishWire(topic, 'tick', first, customCodec);
				expect(outerCalls).toBe(0);
				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.length).toBe(1);
				expect(p2.binaryFrames.length).toBe(1);

				// Force a wire-id announce refusal on a fresh topic for p2 so lazy getEnvelope materializes once.
				const topic2 = 'lazy-walk-fallback-' + ++serial;
				for (const peer of [p1, p2]) {
					peer.client.send({ type: 'subscribe', topic: topic2, ref: 99 });
					expect(await peer.client.waitFor((f) => f?.type === 'subscribed' && f.ref === 99, 2000)).not.toBeNull();
				}
				const origSend = p2.socket.send;
				p2.socket.send = function (payload, binary, compress) {
					if (!binary && typeof payload === 'string' && payload.includes('"type":"wire-id"')) return 2;
					return origSend.call(this, payload, binary, compress);
				};
				let fallbackOuter = 0;
				try {
					const second = { n: 2, toJSON() { fallbackOuter++; return { n: 2 }; } };
					platform.publishWire(topic2, 'tick', second, customCodec);
				} finally {
					p2.socket.send = origSend;
				}
				expect(fallbackOuter).toBe(1);
				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.length).toBe(2);
				const p2Json = p2.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
				const fallbackFrame = p2Json.find((f) => f.topic === topic2 && f.event === 'tick');
				expect(fallbackFrame).toBeDefined();
				expect(fallbackFrame.data).toEqual({ n: 2 });
				expect(fallbackFrame.seq).toBe(p1.binaryFrames[1].seq);
			} finally {
				p1.client.close();
				p2.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it('preserves whole-batch refusal on shared codecs with mixed excludeWs and handles epoch lazily', async () => {
			const sharedCap = 'custom.shared-mixed:1';
			const sharedCodec = {
				capability: sharedCap,
				schemaVersion: 8,
				shared: true,
				encode: () => Uint8Array.of(9, 8)
			};
			// Cold shared topic with mixed per-entry excludeWs: entry 1 runs on the
			// cold shared path (which requires a JSON envelope), so unserializable
			// data on entry 1 must fail the entire batch before entry 0 delivers.
			const coldTopic = 'shared-cold-mixed-' + ++serial;
			const p1 = await connect([coldTopic], [sharedCap]);
			const p2 = await connect([coldTopic], [sharedCap]);
			try {
				expect(() => platform.publishWireBatch(coldTopic, 'tick', [
					{ data: { n: 1 }, excludeWs: p1.socket },
					{ data: { bad: 1n } }
				], sharedCodec)).toThrow(TypeError);
				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.length).toBe(0);
				expect(p2.binaryFrames.length).toBe(0);

				// Promote topic, then verify numbered binary-only publish pays 0 outer JSON.stringify and delivers 0x04 epoch frames.
				platform.publishWire(coldTopic, 'tick', { n: 0 }, sharedCodec);
				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.length).toBe(1);
				expect(p1.binaryFrames[0].seq).toBe(1);
				expect(typeof p1.binaryFrames[0].epoch).toBe('number');

				let epochOuter = 0;
				const epochPayload = { n: 2 };
				Object.defineProperty(epochPayload, 'toJSON', { value() { epochOuter++; return { n: 2 }; } });
				platform.publishWire(coldTopic, 'tick', epochPayload, sharedCodec);
				expect(epochOuter).toBe(0);
				await barrier(p1);
				expect(p1.binaryFrames.length).toBe(2);
				expect(p1.binaryFrames[1].seq).toBe(2);
				expect(p1.binaryFrames[1].epoch).toBe(p1.binaryFrames[0].epoch);

				// Non-shared all-capable walk with dropped wire-id lazily builds epoch JSON fallback.
				const walkTopic = 'epoch-walk-' + ++serial;
				const walkCodec = { capability: sharedCap, schemaVersion: 8, encode: () => Uint8Array.of(5) };
				for (const peer of [p1, p2]) {
					peer.client.send({ type: 'subscribe', topic: walkTopic, ref: 77 });
					expect(await peer.client.waitFor((f) => f?.type === 'subscribed' && f.ref === 77, 2000)).not.toBeNull();
				}
				const origSend = p2.socket.send;
				p2.socket.send = function (payload, binary, compress) {
					if (!binary && typeof payload === 'string' && payload.includes('"type":"wire-id"')) return 2;
					return origSend.call(this, payload, binary, compress);
				};
				let walkOuter = 0;
				try {
					const walkData = { n: 3 };
					Object.defineProperty(walkData, 'toJSON', { value() { walkOuter++; return { n: 3 }; } });
					platform.publishWire(walkTopic, 'tick', walkData, walkCodec);
				} finally {
					p2.socket.send = origSend;
				}
				expect(walkOuter).toBe(1);
				await barrier(p1);
				await barrier(p2);
				const p2Json = p2.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
				const epochFallback = p2Json.find((f) => f.topic === walkTopic && f.event === 'tick');
				expect(epochFallback).toBeDefined();
				expect(epochFallback.data).toEqual({ n: 3 });
				expect(typeof epochFallback.epoch).toBe('number');
				expect(epochFallback.epoch).toBe(p1.binaryFrames[p1.binaryFrames.length - 1].epoch);
			} finally {
				p1.client.close();
				p2.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});
	});
}

suite('lazy stateless envelope under chaos and egress ceilings (testing)', () => {
	// The wire-state lifecycle checks drive the built module. Global setup builds
	// the default variant before the run, so this hook only confirms the build
	// once and imports it, outside every test's own budget.
	let builtWireState;
	beforeAll(async () => {
		expect(buildFixtureOnce('default')).toBe(true);
		builtWireState = await import(pathToFileURL(fileURLToPath(new URL('./fixture/build/handler/wire-state.js', import.meta.url))).href);
	}, 400000);

	it('delivers binary-only promoted shared frames under chaos mode and enforces armed egress ceilings without null-deref', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const s = await createTestServer({
			egress: { windowMs: 60000, topic: { bytes: 256 } }
		});
		const cellCodec = createCellWireCodec();
		const topic = 'chaos-egress-cell';
		const client = await connectRealClient(s.wsUrl);
		const binaryFrames = [];
		client.ws.on('message', (bytes, binary) => {
			if (!binary) return;
			const parsed = parseBinaryFrame(new Uint8Array(bytes));
			if (parsed) binaryFrames.push(parsed);
		});
		try {
			expect(await client.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
			client.send({ type: 'hello', caps: [CELL_CAPABILITY] });
			client.send({ type: 'subscribe', topic, ref: 1 });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();

			// Promote topic under normal mode, then enable chaos slow-drain and publish lazily.
			expect(s.platform.publishWire(topic, 'update', { key: 'k1', data: { x: 1, y: 2 }, t: 1 }, cellCodec)).toBe(true);
			s.platform.__chaos({ scenario: 'slow-drain', delayMs: 5 });
			let outerCalls = 0;
			const data = { key: 'k1', data: { x: 3, y: 4 }, t: 2 };
			Object.defineProperty(data, 'toJSON', { value() { outerCalls++; return { key: 'k1', data: { x: 3, y: 4 }, t: 2 }; } });
			expect(s.platform.publishWire(topic, 'update', data, cellCodec)).toBe(true);
			expect(outerCalls).toBe(0);
			await expect.poll(() => binaryFrames.length, { timeout: 2000 }).toBe(2);
			expect(decodeCell(binaryFrames[1].payload, binaryFrames[1].schemaVersion)).toEqual({
				event: 'update', data: { key: 'k1', data: { x: 3, y: 4 } }, t: 2
			});

			// Armed egress ceiling charges binary frame bytes (and refuses once exceeded without crashing on null env).
			s.platform.__chaos(null);
			let refused = false;
			for (let i = 0; i < 40; i++) {
				if (!s.platform.publishWire(topic, 'update', { key: 'k1', data: { x: i, y: i }, t: 10 + i }, cellCodec)) {
					refused = true;
					break;
				}
			}
			expect(refused).toBe(true);
		} finally {
			client.close();
			await s.close();
		}
	});

	it('delivers to live JSON cohort peers during close hooks and observeSubscriptionRemovals and keeps pre-stamp refusal after poisoning', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const cellCodec = createCellWireCodec();
		const sharedTopic = 'mixed-close-removal-cell';
		const walkCap = 'custom.poison-walk:1';
		const walkCodec = { capability: walkCap, schemaVersion: 9, encode: () => Uint8Array.of(1, 2) };
		const walkTopic = 'poison-walk-topic';
		let activePlatform = null;
		let triggerClosePublish = false;
		let closeBatchThrew = false;
		const socketsByToken = new Map();
		const s = await createTestServer({
			authorizeWireSubscribe: false,
			handler: {
				upgrade: ({ headers }) => ({ token: headers['x-token'] }),
				open(ws) { socketsByToken.set(ws.getUserData().token, ws); },
				close(ws) {
					const tok = ws.getUserData().token;
					socketsByToken.delete(tok);
					if (triggerClosePublish && tok === 'bin-close') {
						activePlatform.publishWire(sharedTopic, 'remove', { key: 'from-close' }, cellCodec);
						try {
							activePlatform.publishWireBatch(sharedTopic, 'update', [
								{ data: { key: 'ok', data: { x: 1, y: 2 }, t: 99 } },
								{ data: { key: 'bad', data: { bad: 1n }, t: 99 } }
							], cellCodec);
						} catch (err) {
							if (err instanceof TypeError) closeBatchThrew = true;
						}
					}
				}
			}
		});
		activePlatform = s.platform;

		const opened = [];
		async function joinPeer(token, topics, caps) {
			const c = await connectRealClient(s.wsUrl, { headers: { 'x-token': token } });
			opened.push(c);
			const binaryFrames = [];
			c.ws.on('message', (bytes, binary) => {
				if (!binary) return;
				const parsed = parseBinaryFrame(new Uint8Array(bytes));
				if (parsed) binaryFrames.push(parsed);
			});
			expect(await c.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
			if (caps.length > 0) c.send({ type: 'hello', caps });
			for (const [i, topic] of topics.entries()) {
				c.send({ type: 'subscribe', topic, ref: i + 1 });
				expect(await c.waitFor((f) => f?.type === 'subscribed' && f.ref === i + 1, 2000)).not.toBeNull();
			}
			return { client: c, socket: socketsByToken.get(token), binaryFrames };
		}

		let unobserve = null;
		try {
			const binUnsub = await joinPeer('bin-unsub', [sharedTopic], [CELL_CAPABILITY]);
			const binClose = await joinPeer('bin-close', [sharedTopic], [CELL_CAPABILITY]);
			const jsonPeer = await joinPeer('json-live', [sharedTopic], []);

			// Promote sharedTopic to shared cohorts (2 binary + 1 JSON).
			s.platform.publishWire(sharedTopic, 'update', { key: 'seed', data: { x: 1, y: 2 }, t: 1 }, cellCodec);
			expect(await jsonPeer.client.waitFor((f) => f?.topic === sharedTopic && f.data?.key === 'seed', 2000)).not.toBeNull();

			// 1. observeSubscriptionRemovals callback firing when binUnsub leaves must still deliver JSON to jsonPeer.
			unobserve = observeSubscriptionRemovals(binUnsub.socket, (topic) => {
				if (topic === sharedTopic) {
					s.platform.publishWire(sharedTopic, 'remove', { key: 'from-removal-observer' }, cellCodec);
				}
			});
			binUnsub.client.send({ type: 'unsubscribe', topic: sharedTopic });
			expect(await jsonPeer.client.waitFor((f) => f?.topic === sharedTopic && f.event === 'remove' && f.data?.key === 'from-removal-observer', 2000)).not.toBeNull();
			unobserve();
			unobserve = null;

			// 2. close hook firing when binClose disconnects must still deliver JSON to jsonPeer and keep batch refusal atomic.
			triggerClosePublish = true;
			binClose.client.close();
			expect(await jsonPeer.client.waitFor((f) => f?.topic === sharedTopic && f.event === 'remove' && f.data?.key === 'from-close', 2000)).not.toBeNull();
			expect(closeBatchThrew).toBe(true);
			const jsonAll = jsonPeer.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
			expect(jsonAll.some((f) => f.topic === sharedTopic && f.data?.key === 'ok')).toBe(false);
			binUnsub.client.close();
			jsonPeer.client.close();
			await expect.poll(() => socketsByToken.size).toBe(0);

			// 3. Poisoned socket on !shared all-capable walk disables lazy skip so unserializable data throws pre-stamp with zero partial delivery.
			const w1 = await joinPeer('walk-1', [walkTopic], [walkCap]);
			const w2 = await joinPeer('walk-2', [walkTopic], [walkCap]);
			const origSend = w2.socket.send;
			w2.socket.send = function (payload, binary, compress) {
				if (!binary && typeof payload === 'string' && payload.includes('"type":"wire-id"')) return 2;
				return origSend.call(this, payload, binary, compress);
			};
			try {
				s.platform.publishWire(walkTopic, 'tick', { n: 1 }, walkCodec);
			} finally {
				w2.socket.send = origSend;
			}
			await expect.poll(() => w1.binaryFrames.length).toBe(1);
			const seqBeforePoisonedBad = w1.binaryFrames[0].seq;
			// w2 is now poisoned: unserializable data must throw BEFORE stamping seq or sending to w1.
			expect(() => s.platform.publishWire(walkTopic, 'tick', { bad: 1n }, walkCodec)).toThrow(TypeError);
			s.platform.publishWire(walkTopic, 'tick', { n: 2 }, walkCodec);
			await expect.poll(() => w1.binaryFrames.length).toBe(2);
			expect(w1.binaryFrames[1].seq).toBe(seqBeforePoisonedBad + 1);

			// Once poisoned w2 disconnects, lazy skipping immediately resumes for w1 (0 outer JSON.stringify).
			w2.client.close();
			await expect.poll(() => socketsByToken.size).toBe(1);
			// Post-close sendWire against the closed w2 socket must NOT permanently poison walkCap.
			try { s.platform.sendWire(w2.socket, walkTopic, 'tick', { n: 99 }, walkCodec); } catch {}
			let outerCalls = 0;
			const clean = { n: 3 };
			Object.defineProperty(clean, 'toJSON', { value() { outerCalls++; return { n: 3 }; } });
			s.platform.publishWire(walkTopic, 'tick', clean, walkCodec);
			expect(outerCalls).toBe(0);
			await expect.poll(() => w1.binaryFrames.length).toBe(3);

			// 4. Close-path observeSubscriptionRemovals (topic === null) runs after capCounts dropped so non-capable peer still receives JSON.
			const jsonWalk = await joinPeer('walk-json', [walkTopic], []);
			const closeObserver = observeSubscriptionRemovals(w1.socket, (removed) => {
				if (removed === null) {
					s.platform.publishWire(walkTopic, 'tick', { n: 4 }, walkCodec);
				}
			});
			w1.client.close();
			expect(await jsonWalk.client.waitFor((f) => f?.topic === walkTopic && f.data?.n === 4, 2000)).not.toBeNull();
			closeObserver?.();
			jsonWalk.client.close();
		} finally {
			unobserve?.();
			for (const c of opened) c.close();
			await s.close();
		}
	});

	it('keeps saturated 4096 shared topics occupied for JSON cohort refs, skips recipients a missing JSON form cannot reach, and does not leak shared wire-ids on resume denial under slow drain', async () => {
		// 1. Saturated 4096 sharedTopics reclamation must treat jsonRefs > 0 as occupied.
		const table = createSharedWireIdTable();
		const topics = new Map();
		for (let i = 0; i < MAX_SHARED_TOPICS; i++) topics.set('t:' + i, CELL_CAPABILITY);
		table.acquireJson('t:0');
		const fakeApp = { numSubscribers: (t) => (t === 't:0' ? 0 : 1) };
		expect(sharedTopicAvailable(topics, 't:overflow', fakeApp, table.cohortRefs)).toBe(false);
		expect(topics.has('t:0')).toBe(true);
		expect(table.jsonRefs('t:0')).toBe(1);
		table.releaseJson('t:0');
		expect(table.jsonRefs('t:0')).toBe(0);

		// 2. deliverStatelessWireFanout asks getEnvelope() once per recipient that needs JSON while none is held, skips a recipient on null, and still delivers binary to healthy peers.
		const cap = 'test.nonjson-fallback:1';
		const sentFrames = [];
		const makeMockWs = (name) => ({
			name,
			getUserData: () => ({ [WS_SUBSCRIPTIONS]: new Set(['room']), [WS_CAPS]: new Set([cap]) }),
			send(payload, isBinary) { sentFrames.push({ name, isBinary, len: payload.byteLength ?? payload.length }); return 1; }
		});
		const wsFail1 = makeMockWs('fail1');
		const wsFail2 = makeMockWs('fail2');
		const wsGood = makeMockWs('good');
		let poisonedCount = 0;
		let getEnvelopeCalls = 0;
		const delivered = deliverStatelessWireFanout(
			{ capability: cap, schemaVersion: 1 },
			new Uint8Array([9, 8, 7]),
			{
				topic: 'room',
				envelope: null,
				getEnvelope: () => { getEnvelopeCalls++; return null; },
				epoch: null,
				epochEnvelope: null,
				seq: 5,
				excludeWs: null,
				connections: new Set([wsFail1, wsFail2, wsGood]),
				ensureId: (ws) => (ws === wsGood ? 7 : -1),
				isPoisoned: () => false,
				poison: () => { poisonedCount++; },
				compress: false,
				counters: { closedWsAborts: 0 },
				cache: null,
				epochCache: null
			}
		);
		expect(poisonedCount).toBe(2);
		expect(getEnvelopeCalls).toBe(2);
		expect(delivered).toBe(true);
		expect(sentFrames).toEqual([{ name: 'good', isBinary: true, len: expect.any(Number) }]);

		// 3. Direct wire-state lifecycle: post-close null sentinel, double detach, sync close inside onDetach, and re-entrant poison inside onDetach.
		const { ensureWireState, poisonWireState, detachWireStates, hasPoisonedWireCap } = builtWireState;
		const capSentinel = 'test.sentinel:1';
		const closedUd = {};
		detachWireStates({}, closedUd);
		detachWireStates({}, closedUd);
		poisonWireState({}, closedUd, capSentinel);
		expect(hasPoisonedWireCap(capSentinel)).toBe(false);
		let attachCalled = false;
		expect(ensureWireState({}, closedUd, { capability: capSentinel, state: { onAttach: () => { attachCalled = true; return {}; } } })).toBeNull();
		expect(attachCalled).toBe(false);

		const capSyncClose = 'test.sync-close-detach:1';
		const udSyncClose = {};
		let syncDetachCount = 0;
		const wsSyncClose = { getUserData: () => udSyncClose };
		ensureWireState(wsSyncClose, udSyncClose, {
			capability: capSyncClose,
			state: {
				onAttach: () => ({ live: true }),
				onDetach: (ws) => { syncDetachCount++; detachWireStates(ws, udSyncClose); }
			}
		});
		poisonWireState(wsSyncClose, udSyncClose, capSyncClose);
		expect(syncDetachCount).toBe(1);
		expect(hasPoisonedWireCap(capSyncClose)).toBe(false);

		const capReentrant = 'test.reentrant-poison:1';
		const udReentrant = {};
		const wsReentrant = { getUserData: () => udReentrant };
		ensureWireState(wsReentrant, udReentrant, {
			capability: capReentrant,
			state: {
				onAttach: () => ({ live: true }),
				onDetach: (ws) => { poisonWireState(ws, udReentrant, capReentrant); }
			}
		});
		poisonWireState(wsReentrant, udReentrant, capReentrant);
		expect(hasPoisonedWireCap(capReentrant)).toBe(true);
		detachWireStates(wsReentrant, udReentrant);
		expect(hasPoisonedWireCap(capReentrant)).toBe(false);

		// 4. Synchronous flushResumeTopicT + authorizeDelivery denial (with slow-drain armed at denial) must not invoke joinCohortT or leak sharedWireIds.refs.
		const { createTestServer } = await import('../src/testing.js');
		const topic = 'resume-deny-shared';
		const cellCodec = createCellWireCodec();
		const s = await createTestServer({
			authorizeWireSubscribe: false,
			handler: {
				upgrade: ({ headers }) => ({ token: headers['x-token'] }),
				resume: async (ws, topicsToResume) => {
					if (ws.getUserData().token === 'denied-resumer') {
						s.platform.publishWire(topic, 'update', { key: 'during-resume', data: { x: 1, y: 2 }, t: 2 }, cellCodec);
					}
					return topicsToResume;
				}
			}
		});
		s.platform.authorizeDelivery((ws) => {
			if (ws.getUserData().token === 'denied-resumer') {
				// Arm slow-drain right at denial: if joinCohortT wrongly ran after synchronous close, sendControlT would schedule a timer and return 1 instead of 2, leaking sharedWireIds.refs.
				s.platform.__chaos({ scenario: 'slow-drain', delayMs: 25 });
				return false;
			}
			return true;
		});
		const opened = [];
		const connectWithWireIds = async (token, caps, opts = {}) => {
			const c = await connectRealClient(s.wsUrl, { headers: { 'x-token': token } });
			opened.push(c);
			const wireIds = [];
			c.ws.on('message', (raw, isBinary) => {
				if (isBinary) return;
				try {
					const m = JSON.parse(raw.toString());
					if (m?.type === 'wire-id' && m.topic === topic) wireIds.push(m.id);
				} catch {}
			});
			if (caps.length > 0) c.send({ type: 'hello', caps });
			c.send({ type: 'subscribe', topic, ref: 1, ...(opts.recover ? { recover: opts.recover } : {}) });
			if (!opts.expectClose) {
				expect(await c.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();
			}
			return { client: c, wireIds };
		};
		try {
			const b1 = await connectWithWireIds('b1', [CELL_CAPABILITY]);
			s.platform.publishWire(topic, 'update', { key: 'seed', data: { x: 0, y: 0 }, t: 1 }, cellCodec);
			await expect.poll(() => b1.wireIds.length).toBe(1);
			const id1 = b1.wireIds[0];

			const denied = await connectWithWireIds('denied-resumer', [CELL_CAPABILITY], { recover: { offset: 0 }, expectClose: true });
			await expect.poll(() => denied.client.ws.readyState).toBe(3);
			s.platform.__chaos(null);
			expect(denied.wireIds).toEqual([]);

			// 5. Invalid topic/event throws BEFORE running wire.encode or stamping seq even when needEnvelope would be false (always-encoding codec on promoted shared topic and all-capable walk).
			// If denied-resumer leaked a shared wire-id ref, b1 leaving and b2 joining would reuse id1 instead of allocating a fresh id.
			b1.client.send({ type: 'unsubscribe', topic });
			b1.client.close();
			await new Promise((r) => setTimeout(r, 40));

			const b2 = await connectWithWireIds('b2', [CELL_CAPABILITY]);
			s.platform.publishWire(topic, 'update', { key: 'after', data: { x: 2, y: 3 }, t: 3 }, cellCodec);
			await expect.poll(() => b2.wireIds.length).toBe(1);
			expect(b2.wireIds[0]).toBeGreaterThan(id1);
			b2.client.close();
			await new Promise((r) => setTimeout(r, 30));

			// 6. Verify pre-encode topic/event validation under needEnvelope === false AND readPublishEpoch closing last capable socket on both excludeWs === null and excludeWs !== null.
			const epochCloseCap = 'test.epoch-close:1';
			const epochSockets = [];
			const s2 = await createTestServer({
				handler: { open: (ws) => { epochSockets.push(ws); } }
			});
			try {
				let encodeCalls = 0;
				const alwaysBinShared = {
					capability: epochCloseCap,
					schemaVersion: 1,
					shared: true,
					encode: () => { encodeCalls++; return Uint8Array.of(1, 2); }
				};
				const alwaysBinWalk = {
					capability: epochCloseCap,
					schemaVersion: 1,
					encode: () => { encodeCalls++; return Uint8Array.of(1, 2); }
				};
				const connectS2 = async (tName) => {
					const c = await connectRealClient(s2.wsUrl);
					opened.push(c);
					const bin = [];
					c.ws.on('message', (bytes, isBin) => {
						if (!isBin) return;
						const parsed = parseBinaryFrame(new Uint8Array(bytes));
						if (parsed) bin.push(parsed);
					});
					c.send({ type: 'hello', caps: [epochCloseCap] });
					c.send({ type: 'subscribe', topic: tName, ref: 1 });
					expect(await c.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();
					return { client: c, bin };
				};
				const pA = await connectS2('val-shared');
				s2.platform.publishWire('val-shared', 'ok', { n: 1 }, alwaysBinShared);
				await expect.poll(() => pA.bin.length).toBe(1);
				const seqBeforeInvalid = pA.bin[0].seq;
				const callsBeforeInvalid = encodeCalls;
				// Invalid event on promoted binary-only shared topic must throw BEFORE encode() and leave seq untouched.
				expect(() => s2.platform.publishWire('val-shared', 'bad\nevent', { n: 2 }, alwaysBinShared)).toThrow();
				expect(() => s2.platform.publishWire('val-shared', 123, { n: 2 }, alwaysBinShared)).toThrow(TypeError);
				expect(() => s2.platform.publishWire('bad"topic', 'ok', { n: 2 }, alwaysBinWalk)).toThrow();
				expect(encodeCalls).toBe(callsBeforeInvalid);
				s2.platform.publishWire('val-shared', 'ok', { n: 3 }, alwaysBinShared);
				await expect.poll(() => pA.bin.length).toBe(2);
				expect(pA.bin[1].seq).toBe(seqBeforeInvalid + 1);

				// Closing the last capable socket inside readPublishEpoch (excludeWs === null) exercises lazy JSON fast-path materialization without null-deref.
				const origTopicEpoch = s2.platform.topicEpoch;
				let closeInEpoch = false;
				s2.platform.topicEpoch = (t) => {
					if (closeInEpoch) {
						closeInEpoch = false;
						for (const sock of epochSockets) { try { sock.end(1000, 'bye'); } catch {} }
					}
					return origTopicEpoch.call(s2.platform, t);
				};
				closeInEpoch = true;
				expect(() => s2.platform.publishWire('val-shared', 'ok', { n: 4 }, alwaysBinShared)).not.toThrow();

				// Closing all capable sockets inside readPublishEpoch on a non-shared excludeWs !== null walk must not throw TypeError in chargeEgressT / chargeableBytes.
				epochSockets.length = 0;
				const pB = await connectS2('val-walk');
				const pC = await connectS2('val-walk');
				const wsB = epochSockets[0];
				closeInEpoch = true;
				expect(() => s2.platform.publishWire('val-walk', 'ok', { n: 5 }, alwaysBinWalk, { excludeWs: wsB })).not.toThrow();

				// 0 subscribers with excludeWs and no capable clients skips JSON serialization cleanly.
				let zeroCapJsonCalls = 0;
				const zeroCapPayload = { n: 6 };
				Object.defineProperty(zeroCapPayload, 'toJSON', { value() { zeroCapJsonCalls++; return { n: 6 }; } });
				const unadvertisedCodec = { capability: 'test.unadvertised-exclude:1', schemaVersion: 1, encode: () => Uint8Array.of(9) };
				expect(s2.platform.publishWire('empty-exclude-topic', 'ok', zeroCapPayload, unadvertisedCodec, { excludeWs: wsB })).toBe(false);
				expect(zeroCapJsonCalls).toBe(0);
				pB.client.close();
				pC.client.close();
				pA.client.close();
			} finally {
				await s2.close();
			}
		} finally {
			for (const c of opened) c.close();
			await s.close();
		}
	});
});
