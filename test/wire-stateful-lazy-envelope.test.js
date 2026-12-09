import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { REPLAY_GENERATION_CAP } from '../src/runtime/replay-generation.js';
import { createSmoothWireCodec, SMOOTH_CAPABILITY } from '../src/plugins/smooth/server.js';
import { decodeSmooth, SmoothDecodeDict } from '../src/plugins/smooth/codec.js';

const suite = hasUWS ? describe : describe.skip;

function trackedPayload(obj) {
	let calls = 0;
	const value = { ...obj };
	Object.defineProperty(value, 'toJSON', {
		value() {
			calls++;
			return { ...obj };
		}
	});
	return { value, calls: () => calls };
}

for (const surface of ['production', 'testing']) {
	suite('lazy stateful JSON envelope serialization on ' + surface, () => {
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
			const token = surface + '-stateful-lazy-' + ++serial;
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

		it('skips envelopeData() on binary-only stateful publishWire and publishWireBatch and resumes when a JSON peer joins', async () => {
			const smoothCodec = createSmoothWireCodec({ timeSource: () => 5000 });
			const topic = 'stateful-lazy-smooth-' + ++serial;
			const p1 = await connect([topic], [SMOOTH_CAPABILITY]);
			const p2 = await connect([topic], [SMOOTH_CAPABILITY, REPLAY_GENERATION_CAP]);
			const dict1 = new SmoothDecodeDict();
			const dict2 = new SmoothDecodeDict();
			try {
				// 1. Binary-only stateful publishWire: 0 outer JSON.stringify calls.
				const single = trackedPayload({ key: 'k1', data: { x: 10, y: 20 } });
				platform.publishWire(topic, 'update', single.value, smoothCodec);
				expect(single.calls()).toBe(0);

				// 2. Binary-only stateful publishWireBatch (including per-entry excludeWs): 0 JSON.stringify calls.
				const b1 = trackedPayload({ key: 'k1', data: { x: 12, y: 24 } });
				const b2 = trackedPayload({ key: 'k2', data: { x: 30, y: 40 } });
				platform.publishWireBatch(topic, 'update', [
					{ data: b1.value, excludeWs: p1.socket },
					{ data: b2.value }
				], smoothCodec);
				expect(b1.calls()).toBe(0);
				expect(b2.calls()).toBe(0);

				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.length).toBe(2);
				expect(p2.binaryFrames.length).toBe(2);
				expect(p2.binaryFrames[0].epoch).toBeTypeOf('number');
				expect(p2.binaryFrames[1].epoch).toBe(p2.binaryFrames[0].epoch);

				const d1a = decodeSmooth(p1.binaryFrames[0].payload, dict1);
				const d1b = decodeSmooth(p1.binaryFrames[1].payload, dict1);
				expect(d1a?.event).toBe('update');
				expect(d1b?.event).toBe('update-batch');
				expect(d1b?.data?.updates).toHaveLength(1);
				expect(d1b?.data?.updates[0].key).toBe('k2');

				const d2a = decodeSmooth(p2.binaryFrames[0].payload, dict2);
				const d2b = decodeSmooth(p2.binaryFrames[1].payload, dict2);
				expect(d2a?.event).toBe('update');
				expect(d2b?.event).toBe('update-batch');
				expect(d2b?.data?.updates).toHaveLength(2);

				// 3. Upfront declined event (canEncode === false) takes JSON fast path (1 JSON.stringify).
				const declined = trackedPayload({ type: 'boom', dmg: 5 });
				platform.publishWire(topic, 'event', declined.value, smoothCodec);
				expect(declined.calls()).toBe(1);
				await barrier(p1);
				const p1Json = p1.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
				expect(p1Json.some((f) => f.topic === topic && f.event === 'event' && f.data?.type === 'boom')).toBe(true);

				// 4. Invalid topic/event throws BEFORE calling wire.encode or stamping seq even when lazy.
				let encodeCalled = false;
				const guardedCodec = {
					capability: SMOOTH_CAPABILITY,
					schemaVersion: 1,
					state: { onAttach: () => ({ ok: true }) },
					encode() { encodeCalled = true; return Uint8Array.of(1); }
				};
				const seqBeforeBad = p1.binaryFrames[p1.binaryFrames.length - 1].seq;
				expect(() => platform.publishWire(topic, 'bad\nevent', { a: 1 }, guardedCodec)).toThrow();
				expect(() => platform.publishWireBatch(topic, 'bad\nevent', [{ data: { a: 1 } }], guardedCodec)).toThrow();
				expect(encodeCalled).toBe(false);
				platform.publishWire(topic, 'update', { key: 'k3', data: { x: 1, y: 2 } }, smoothCodec);
				await barrier(p1);
				// Previous declined 'event' took seqBeforeBad + 1, so this publish is seqBeforeBad + 2.
				expect(p1.binaryFrames[p1.binaryFrames.length - 1].seq).toBe(seqBeforeBad + 2);

				// 5. When a JSON-only peer joins, JSON envelope serialization resumes (1 call per publish/entry).
				const jsonPeer = await connect([topic], []);
				try {
					const mixedSingle = trackedPayload({ key: 'k4', data: { x: 50, y: 60 } });
					platform.publishWire(topic, 'update', mixedSingle.value, smoothCodec);
					expect(mixedSingle.calls()).toBe(1);

					const mixedBatch1 = trackedPayload({ key: 'k5', data: { x: 70, y: 80 } });
					const mixedBatch2 = trackedPayload({ key: 'k6', data: { x: 90, y: 100 } });
					platform.publishWireBatch(topic, 'update', [
						{ data: mixedBatch1.value },
						{ data: mixedBatch2.value }
					], smoothCodec);
					expect(mixedBatch1.calls()).toBe(1);
					expect(mixedBatch2.calls()).toBe(1);

					await barrier(jsonPeer);
					const jsonFrames = jsonPeer.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
					expect(jsonFrames.some((f) => f.topic === topic && f.data?.key === 'k4')).toBe(true);
					expect(jsonFrames.some((f) => f.topic === topic && f.data?.key === 'k5')).toBe(true);
					expect(jsonFrames.some((f) => f.topic === topic && f.data?.key === 'k6')).toBe(true);
				} finally {
					jsonPeer.client.close();
					await expect.poll(() => connections.has(jsonPeer.socket)).toBe(false);
				}

				// 6. Once the JSON peer leaves, lazy skipping drops back to 0 calls.
				const afterLeave = trackedPayload({ key: 'k7', data: { x: 11, y: 22 } });
				platform.publishWire(topic, 'update', afterLeave.value, smoothCodec);
				expect(afterLeave.calls()).toBe(0);
				const afterLeaveBatch = trackedPayload({ key: 'k8', data: { x: 33, y: 44 } });
				platform.publishWireBatch(topic, 'update', [{ data: afterLeaveBatch.value }], smoothCodec);
				expect(afterLeaveBatch.calls()).toBe(0);
			} finally {
				p1.client.close();
				p2.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it('lazily materializes JSON at most once across multiple fallback sockets on decline, baseline state, and wire-id drop', async () => {
			const cap = 'stateful.lazy-fallback:1';
			const topic = 'stateful-fallback-' + ++serial;
			const p1 = await connect([topic], [cap]);
			const p2 = await connect([topic], [cap, REPLAY_GENERATION_CAP]);
			try {
				// 1. Stateful publishWire where wire.encode declines (returns null) for BOTH sockets:
				// envelopeData() must be called exactly ONCE and cached for the second socket.
				const decliningCodec = {
					capability: cap,
					schemaVersion: 3,
					state: { onAttach: () => ({ id: ++serial }) },
					encode: () => null
				};
				const singleDecline = trackedPayload({ n: 101 });
				platform.publishWire(topic, 'tick', singleDecline.value, decliningCodec);
				expect(singleDecline.calls()).toBe(1);
				await barrier(p1);
				await barrier(p2);
				const p1Json = p1.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
				const p2Json = p2.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
				const f1 = p1Json.find((f) => f.topic === topic && f.data?.n === 101);
				const f2 = p2Json.find((f) => f.topic === topic && f.data?.n === 101);
				expect(f1).toBeDefined();
				expect(f2).toBeDefined();
				expect(f2.seq).toBe(f1.seq);
				expect(typeof f2.epoch).toBe('number');

				// 2. Stateful publishWireBatch where batch declines and ONLY entry 1 declines per-entry
				// across BOTH sockets (with per-entry excludeWs): entry 0 & 2 pay 0 toJSON calls,
				// entry 1 pays exactly 1 toJSON call across both sockets.
				const capPartial = 'stateful.lazy-partial:1';
				const topicPartial = 'stateful-partial-' + ++serial;
				const q1 = await connect([topicPartial], [capPartial]);
				const q2 = await connect([topicPartial], [capPartial, REPLAY_GENERATION_CAP]);
				try {
					const partialCodec = {
						capability: capPartial,
						schemaVersion: 4,
						state: { onAttach: () => ({ ok: true }) },
						encode(ev, data) {
							if (ev.endsWith('-batch')) return null;
							if (data.decline) return null;
							return Uint8Array.of(data.n);
						}
					};
					// Disconnect p1/p2 temporarily? No - p1/p2 don't have capPartial so close p1/p2 first
					// or test with only q1/q2 connected so capCounts.count(capPartial) === wsConnections.size.
					p1.client.close();
					p2.client.close();
					await expect.poll(() => connections.size).toBe(2);

					const e0 = trackedPayload({ n: 1, decline: false });
					const e1 = trackedPayload({ n: 2, decline: true });
					const e2 = trackedPayload({ n: 3, decline: false });
					platform.publishWireBatch(topicPartial, 'tick', [
						{ data: e0.value, excludeWs: q1.socket },
						{ data: e1.value },
						{ data: e2.value }
					], partialCodec);
					expect(e0.calls()).toBe(0);
					expect(e1.calls()).toBe(1);
					expect(e2.calls()).toBe(0);

					await barrier(q1);
					await barrier(q2);
					// q1 got e2 binary + e1 JSON; q2 got e0 & e2 binary + e1 JSON with epoch.
					expect(q1.binaryFrames.map((f) => f.payload[0])).toEqual([3]);
					expect(q2.binaryFrames.map((f) => f.payload[0])).toEqual([1, 3]);
					const q1Json = q1.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
					const q2Json = q2.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
					const q1Fallback = q1Json.find((f) => f.topic === topicPartial && f.data?.n === 2);
					const q2Fallback = q2Json.find((f) => f.topic === topicPartial && f.data?.n === 2);
					expect(q1Fallback).toBeDefined();
					expect(q2Fallback).toBeDefined();
					expect(q2Fallback.seq).toBe(q1Fallback.seq);
					expect(typeof q2Fallback.epoch).toBe('number');

					// 3. Baseline state (onAttach returns null) exercises lazy sharedFrameById allocation
					// with 0 JSON.stringify calls on binary success!
					const capBaseline = 'stateful.lazy-baseline:1';
					const topicBase = 'stateful-base-' + ++serial;
					q1.client.close();
					q2.client.close();
					await expect.poll(() => connections.size).toBe(0);

					const b1 = await connect([topicBase], [capBaseline]);
					const b2 = await connect([topicBase], [capBaseline, REPLAY_GENERATION_CAP]);
					try {
						const baselineCodec = {
							capability: capBaseline,
							schemaVersion: 5,
							state: { onAttach: () => null },
							encode: (_ev, data) => Uint8Array.of(data.n)
						};
						const basePayload = trackedPayload({ n: 42 });
						platform.publishWire(topicBase, 'tick', basePayload.value, baselineCodec);
						expect(basePayload.calls()).toBe(0);
						await barrier(b1);
						await barrier(b2);
						expect(b1.binaryFrames.map((f) => f.payload[0])).toEqual([42]);
						expect(b2.binaryFrames.map((f) => f.payload[0])).toEqual([42]);
						expect(typeof b2.binaryFrames[0].epoch).toBe('number');

						// 4. Wire-id announce drop on a fresh topic lazily materializes JSON once and poisons socket.
						const topicDrop = 'stateful-drop-' + ++serial;
						for (const peer of [b1, b2]) {
							peer.client.send({ type: 'subscribe', topic: topicDrop, ref: 55 });
							expect(await peer.client.waitFor((f) => f?.type === 'subscribed' && f.ref === 55, 2000)).not.toBeNull();
						}
						const statefulCodec = {
							capability: capBaseline,
							schemaVersion: 5,
							state: { onAttach: () => ({ live: true }) },
							encode: (_ev, data) => Uint8Array.of(data.n)
						};
						// Use a separate fresh capability so onAttach runs cleanly on b1/b2.
						const capDrop = 'stateful.lazy-drop:1';
						b1.client.send({ type: 'hello', caps: [capBaseline, capDrop] });
						b2.client.send({ type: 'hello', caps: [capBaseline, capDrop, REPLAY_GENERATION_CAP] });
						await barrier(b1);
						await barrier(b2);
						statefulCodec.capability = capDrop;

						const origSend = b2.socket.send;
						b2.socket.send = function (payload, binary, compress) {
							if (!binary && typeof payload === 'string' && payload.includes('"type":"wire-id"')) return 2;
							return origSend.call(this, payload, binary, compress);
						};
						const dropPayload = trackedPayload({ n: 77 });
						try {
							platform.publishWire(topicDrop, 'tick', dropPayload.value, statefulCodec);
						} finally {
							b2.socket.send = origSend;
						}
						expect(dropPayload.calls()).toBe(1);
						await barrier(b1);
						await barrier(b2);
						const b2Json = b2.client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
						expect(b2Json.some((f) => f.topic === topicDrop && f.data?.n === 77)).toBe(true);

						// b2 is now poisoned for capDrop: unserializable payload must throw pre-stamp (no seq gap).
						const seqBeforeBad = b1.binaryFrames[b1.binaryFrames.length - 1].seq;
						expect(() => platform.publishWire(topicDrop, 'tick', { bad: 1n }, statefulCodec)).toThrow(TypeError);
						expect(() => platform.publishWireBatch(topicDrop, 'tick', [
							{ data: { n: 88 } },
							{ data: { bad: 1n } }
						], statefulCodec)).toThrow(TypeError);
						platform.publishWire(topicDrop, 'tick', { n: 89 }, statefulCodec);
						await barrier(b1);
						expect(b1.binaryFrames[b1.binaryFrames.length - 1].seq).toBe(seqBeforeBad + 1);
					} finally {
						b1.client.close();
						b2.client.close();
					}
				} finally {
					q1.client.close();
					q2.client.close();
				}
			} finally {
				p1.client.close();
				p2.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it('contains unserializable fallback throws mid-walk so healthy binary peers still receive frames', async () => {
			const cap = 'stateful.lazy-contain:1';
			const topic = 'stateful-contain-' + ++serial;
			const p1 = await connect([topic], [cap]);
			const p2 = await connect([topic], [cap]);
			try {
				let callIdx = 0;
				const flakyCodec = {
					capability: cap,
					schemaVersion: 1,
					state: { onAttach: () => ({ slot: ++callIdx }) },
					encode(ev, data, state) {
						if (ev.endsWith('-batch')) return null;
						// First socket declines (triggers lazy JSON fallback on unserializable data);
						// second socket encodes binary.
						if (state.slot === 1) return null;
						return Uint8Array.of(99);
					}
				};
				// Both publishWire and publishWireBatch must contain BigInt fallback failure without aborting p2.
				expect(() => platform.publishWire(topic, 'tick', { bad: 1n }, flakyCodec)).not.toThrow();
				expect(() => platform.publishWireBatch(topic, 'tick', [{ data: { bad: 1n } }], flakyCodec)).not.toThrow();
				await barrier(p1);
				await barrier(p2);
				expect(p2.binaryFrames.length).toBe(2);
				expect(p2.binaryFrames[0].payload[0]).toBe(99);
				expect(p2.binaryFrames[1].payload[0]).toBe(99);
			} finally {
				p1.client.close();
				p2.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});
	});
}

suite('lazy stateful envelope under resume, relay, egress ceilings, and topicEpoch socket close (testing)', () => {
	it('materializes JSON when resume or relay is active, charges egress bytes without null-deref, and survives topicEpoch socket close', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const cap = 'stateful.lazy-opts:1';
		const topic = 'stateful-opts-topic';
		const sockets = [];
		const relayFrames = [];
		const statefulCodec = {
			capability: cap,
			schemaVersion: 2,
			state: { onAttach: () => ({ ok: true }) },
			encode(ev, data) {
				if (ev.endsWith('-batch')) return Uint8Array.of(data.updates.length, 7);
				return Uint8Array.of(data.n & 0xff, 1, 2, 3);
			}
		};

		// 1. Relay active (__onPublish): materializes JSON envelope for relay.
		const sRelay = await createTestServer({
			__onPublish: (frame) => relayFrames.push(frame)
		});
		const cRelay = await connectRealClient(sRelay.wsUrl);
		try {
			expect(await cRelay.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
			cRelay.send({ type: 'hello', caps: [cap] });
			cRelay.send({ type: 'subscribe', topic, ref: 1 });
			expect(await cRelay.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();

			const r1 = trackedPayload({ n: 1 });
			sRelay.platform.publishWire(topic, 'tick', r1.value, statefulCodec);
			expect(r1.calls()).toBe(1);
			const r2 = trackedPayload({ n: 2 });
			sRelay.platform.publishWireBatch(topic, 'tick', [{ data: r2.value }], statefulCodec);
			expect(r2.calls()).toBe(1);
			expect(relayFrames).toHaveLength(2);
			expect(JSON.parse(relayFrames[0].envelope).data).toEqual({ n: 1 });
			expect(JSON.parse(relayFrames[1].envelope).data).toEqual({ n: 2 });
		} finally {
			cRelay.close();
			await sRelay.close();
		}

		// 2. Resume capture active: materializes JSON envelope for captureResumeFrame.
		let resumeSingleCalls = -1;
		let resumeBatchCalls = -1;
		const sResume = await createTestServer({
			handler: {
				resume: async (_ws, topicsToResume) => {
					const rs = trackedPayload({ n: 10 });
					sResume.platform.publishWire(topic, 'tick', rs.value, statefulCodec);
					resumeSingleCalls = rs.calls();
					const rb = trackedPayload({ n: 11 });
					sResume.platform.publishWireBatch(topic, 'tick', [{ data: rb.value }], statefulCodec);
					resumeBatchCalls = rb.calls();
					return topicsToResume;
				}
			}
		});
		const cResume = await connectRealClient(sResume.wsUrl);
		try {
			expect(await cResume.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
			cResume.send({ type: 'hello', caps: [cap] });
			cResume.send({ type: 'subscribe', topic, ref: 1, recover: { offset: 0 } });
			expect(await cResume.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();
			expect(resumeSingleCalls).toBe(1);
			expect(resumeBatchCalls).toBe(1);
			expect(await cResume.waitFor((f) => f?.topic === topic && f.data?.n === 10, 2000)).not.toBeNull();
			expect(await cResume.waitFor((f) => f?.topic === topic && f.data?.n === 11, 2000)).not.toBeNull();
		} finally {
			cResume.close();
			await sResume.close();
		}

		// 3. Armed egress byte ceiling + topicEpoch closing all sockets mid-call (no null-deref).
		const sEgress = await createTestServer({
			egress: { windowMs: 60000, topic: { bytes: 120 } },
			handler: { open: (ws) => { sockets.push(ws); } }
		});
		const cEgress = await connectRealClient(sEgress.wsUrl);
		try {
			expect(await cEgress.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
			cEgress.send({ type: 'hello', caps: [cap] });
			cEgress.send({ type: 'subscribe', topic, ref: 1 });
			expect(await cEgress.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 2000)).not.toBeNull();

			let refused = false;
			for (let i = 0; i < 40; i++) {
				const p = trackedPayload({ n: i });
				const ok = i % 2 === 0
					? sEgress.platform.publishWire(topic, 'tick', p.value, statefulCodec)
					: sEgress.platform.publishWireBatch(topic, 'tick', [{ data: p.value }], statefulCodec);
				expect(p.calls()).toBe(0);
				if (!ok) { refused = true; break; }
			}
			expect(refused).toBe(true);

			// Separate topic to verify topicEpoch closing the last capable socket mid-call.
			const epochTopic = 'stateful-epoch-close';
			cEgress.send({ type: 'subscribe', topic: epochTopic, ref: 2 });
			expect(await cEgress.waitFor((f) => f?.type === 'subscribed' && f.ref === 2, 2000)).not.toBeNull();
			const origTopicEpoch = sEgress.platform.topicEpoch;
			let closeInEpoch = true;
			sEgress.platform.topicEpoch = (t) => {
				if (closeInEpoch) {
					closeInEpoch = false;
					for (const sock of sockets) { try { sock.end(1000, 'bye'); } catch {} }
				}
				return origTopicEpoch.call(sEgress.platform, t);
			};
			expect(() => sEgress.platform.publishWire(epochTopic, 'tick', { n: 1 }, statefulCodec)).not.toThrow();
			expect(() => sEgress.platform.publishWireBatch(epochTopic, 'tick', [{ data: { n: 2 } }], statefulCodec)).not.toThrow();
		} finally {
			cEgress.close();
			await sEgress.close();
		}
	});
});
