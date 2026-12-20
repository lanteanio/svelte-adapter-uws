// When a wire publish builds its JSON envelope, and what a value with no JSON
// form does on each lane. A call serializes before the stamp whenever it needs
// the JSON form, so such a value refuses with nothing stamped or delivered.
// A stateful codec always needs it at the origin, because any connection's
// encode may decline to JSON during the walk. A stateless codec skips it only
// while every reader decodes binary. A connection that needs the JSON form only
// after the stamp is skipped and reported as wire.json-fallback.unserializable,
// never thrown at a caller whose frame has already gone out.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { createCursor, createCursorWireCodec } from '../src/plugins/cursor/server.js';
import { decodeCursor } from '../src/plugins/cursor/codec.js';
import { trackedSubscribe, trackedUnsubscribe, releaseSubscription } from '../src/subscriptions.js';
import { WS_TOPIC_IDS } from '../src/runtime/utils/ws-symbols.js';
import { flushWireRetirements, retirementsFull, sendWireRetirement } from '../src/runtime/utils/wire-retirement.js';
import { FRAME_ENCODER, parseBinaryFrame, MAX_ANNOUNCED_WIRE_IDS } from '../src/runtime/wire.js';
import { createSmoothWireCodec, SMOOTH_CAPABILITY } from '../src/plugins/smooth/server.js';
import { decodeSmooth, SmoothDecodeDict } from '../src/plugins/smooth/codec.js';
import { setOperationalEventSink } from '../src/observability.js';

const suite = hasUWS ? describe : describe.skip;
const UNSENT_EVENT = 'wire.json-fallback.unserializable';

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

function jsonFrames(client) {
	return client.frames.flatMap((raw) => { try { return [JSON.parse(raw)]; } catch { return []; } });
}

/** Data envelopes on one topic, leaving out control frames such as subscribed and wire-id. */
function dataFrames(client, topic) {
	return jsonFrames(client).filter((f) => f.topic === topic && typeof f.event === 'string');
}

/** Refuse wire-id announcements on one socket, as a full send buffer would. */
function dropAnnouncements(socket) {
	const origSend = socket.send;
	socket.send = function (payload, binary, compress) {
		if (!binary && typeof payload === 'string' && payload.includes('"type":"wire-id"')) return 2;
		return origSend.call(this, payload, binary, compress);
	};
	return () => { socket.send = origSend; };
}

for (const surface of ['production', 'testing']) {
	suite('wire publish JSON form on ' + surface, () => {
		let server;
		let platform;
		let relay;
		let connections;
		let serial = 0;
		const clients = [];
		/** @type {any[]} */
		let unsentRecords = [];

		beforeAll(async () => {
			if (surface === 'production') {
				server = await startRealRuntime();
				const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
				const platformModule = await import(pathToFileURL(path.join(built, 'platform.js')).href);
				platform = platformModule.platform;
				relay = platformModule.relayPublishWire;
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
				relay = (...args) => platform.relayPublishWire(...args);
			}
			setOperationalEventSink((record) => { if (record.event === UNSENT_EVENT) unsentRecords.push(record); });
		}, 400000);

		afterEach(() => { unsentRecords = []; });

		afterAll(async () => {
			setOperationalEventSink(null);
			for (const client of clients) client.close();
			if (surface === 'production') await server?.stop();
			else await server?.close();
		});

		async function connect(topics, caps = []) {
			const token = surface + '-json-form-' + ++serial;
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

		async function closeAll(...peers) {
			for (const peer of peers) peer.client.close();
			await expect.poll(() => connections.size).toBe(0);
		}

		if (surface === 'production') {
			it('frames targeted acknowledgements, batches, declined entries and stateless cursors in place', async () => {
				const { borrowFrameWriter } = await import('./fixture/build/wire.js');
				const topic = 'targeted-' + ++serial;
				const codec = createSmoothWireCodec();
				const cursor = createCursorWireCodec({ dictionary: false });
				const peer = await connect([topic], [codec.capability, cursor.capability, 'wire.noseq:1']);
				const headers = [];
				peer.client.ws.on('message', (bytes, binary) => {
					if (binary) headers.push([bytes[0], bytes[1]]);
				});
				const writer = borrowFrameWriter();
				const inPlace = vi.spyOn(writer, 'allocate');
				writer.release();
				try {
					const ack = { id: 8, state: { x: 1, y: 2 }, t: 15 };
					const updates = ['a', 'b'].map((key, x) => ({ key, data: { x, y: 5 } }));
					platform.sendWire(peer.socket, topic, 'ack', ack, codec, { seq: 301, epoch: 256 });
					platform.sendWireBatch(peer.socket, topic, 'update', updates.map(data => ({ data })), codec);
					// Smooth declines remove-batch and invalid individual keys.
					platform.sendWireBatch(peer.socket, topic, 'remove', ['a', null, 'b'].map(key => ({ data: { key } })), codec);
					platform.sendWire(peer.socket, topic + '-cursor', 'remove', { key: 'c' }, cursor);
					await barrier(peer);

					const short = [3, codec.schemaVersion | 0x80];
					expect(headers).toEqual([[4, codec.schemaVersion], short, short, short, [3, cursor.schemaVersion | 0x80]]);
					const [first, grouped, a, b, last] = peer.binaryFrames;
					expect(first).toMatchObject({ seq: 301, epoch: 256 });
					const dict = new SmoothDecodeDict();
					const decode = frame => decodeSmooth(frame.payload, dict, frame.schemaVersion);
					expect(decode(first)).toEqual({ event: 'ack', data: ack });
					expect(decode(grouped).data.updates).toEqual(updates);
					expect([decode(a), decode(b)]).toEqual(['a', 'b'].map(key => ({ event: 'remove', data: { key } })));
					expect(dataFrames(peer.client, topic).map(f => f.data)).toEqual([{ key: null }]);
					expect(decodeCursor(last.payload, null, last.schemaVersion)).toEqual({ event: 'remove', data: { key: 'c' } });
					expect(inPlace).toHaveBeenCalledTimes(5);
				} finally {
					inPlace.mockRestore();
					await closeAll(peer);
				}
			});

			it.each(['sendWire', 'sendWireBatch'])('%s releases a failed writer and respects replacement encoders', async lane => {
				const topic = 'targeted-codec-' + ++serial;
				const codec = createSmoothWireCodec();
				const peer = await connect([topic], [codec.capability]);
				const data = { key: 'a', data: { x: 1, y: 2 } };
				const send = () => platform[lane](peer.socket, topic, 'update', lane === 'sendWire' ? data : [{ data }], codec);
				const write = vi.spyOn(codec[FRAME_ENCODER], 'write')
					.mockImplementationOnce(() => { throw new Error('write failed'); })
					.mockImplementationOnce(() => Uint8Array.of(7));
				try {
					expect(send).toThrow('write failed');
					send();
					codec.encode = () => Uint8Array.of(9);
					send();
					await barrier(peer);
					expect(peer.binaryFrames.map(f => [...f.payload])).toEqual([[7], [9]]);
					expect(write).toHaveBeenCalledTimes(2);
				} finally {
					write.mockRestore();
					await closeAll(peer);
				}
			});

			it('gives a retaining socket wrapper independent bytes across nested and subsequent sends', async () => {
				const topic = 'targeted-retained-' + ++serial;
				const cursor = createCursorWireCodec({ dictionary: false });
				const peer = await connect([topic], [SMOOTH_CAPABILITY, cursor.capability]);
				const send = peer.socket.send;
				const retained = [];
				peer.socket.send = function (frame, binary, compress) {
					if (binary) retained.push(frame);
					return send.call(this, frame, binary, compress);
				};
				const codec = createSmoothWireCodec({ timeSource() {
					platform.sendWire(peer.socket, topic + '-cursor', 'remove', { key: 'nested' }, cursor);
					return 100;
				} });
				const write = vi.spyOn(cursor[FRAME_ENCODER], 'write');
				try {
					const entries = [{ data: { key: 'p', data: { x: 7, y: 1 } } }];
					platform.sendWireBatch(peer.socket, topic, 'update', entries, codec);
					for (const key of ['a', 'b']) platform.sendWire(peer.socket, topic + '-cursor', 'remove', { key }, cursor);
					await barrier(peer);
					expect(write).toHaveBeenCalledTimes(2);
					const frames = retained.map(parseBinaryFrame);
					expect(frames).toEqual(peer.binaryFrames);
					expect([frames[0], frames[2], frames[3]].map(f => decodeCursor(f.payload).data.key)).toEqual(['nested', 'a', 'b']);
					expect(decodeSmooth(frames[1].payload, new SmoothDecodeDict()).data.updates).toEqual([entries[0].data]);
				} finally {
					peer.socket.send = send;
					write.mockRestore();
					await closeAll(peer);
				}
			});

			it('keeps distinct targeted payloads when a delivery decision defers several sends', async () => {
				const { deliveryAuthorization } = await import('./fixture/build/handler/delivery-authorization.js');
				const topic = 'targeted-deferred-' + ++serial;
				const codec = createSmoothWireCodec();
				const peer = await connect([topic], [codec.capability]);
				const write = vi.spyOn(codec[FRAME_ENCODER], 'write');
				const statuses = [];
				try {
					platform.authorizeDelivery((_ws, delivery) => {
						if (delivery.event === 'start') {
							const entries = [];
							for (const x of [1, 2]) {
								statuses.push(platform.sendWire(peer.socket, topic, 'ack', { id: x, t: 10 + x, state: x }, codec));
								entries[0] = { data: { key: 'p', data: { x, y: 3 } } };
								statuses.push(platform.sendWireBatch(peer.socket, topic, 'update', entries, codec));
							}
							entries.length = 0;
						}
						return true;
					});
					platform.send(peer.socket, topic, 'start', null);
					await barrier(peer);
					expect(statuses).toEqual([0, 0, 0, 0]);
					expect(write).not.toHaveBeenCalled();
					const dict = new SmoothDecodeDict();
					const events = peer.binaryFrames.map(f => decodeSmooth(f.payload, dict));
					expect(events.map(e => e.event)).toEqual(['ack', 'update-batch', 'ack', 'update-batch']);
					expect(events.map(e => e.data.state ?? e.data.updates[0].data.x)).toEqual([1, 1, 2, 2]);
				} finally {
					write.mockRestore();
					deliveryAuthorization.reset();
					await closeAll(peer);
				}
			});

			it.each([
				['publishWire', 'codec'], ['publishWire', 'send getter'],
				['sendWire', 'codec'], ['sendWireBatch', 'codec']
			])('%s keeps borrowed frames local when the %s installs a policy', async (lane, source) => {
				const built = fileURLToPath(new URL('./fixture/build/', import.meta.url));
				const { borrowFrameWriter } = await import(pathToFileURL(path.join(built, 'wire.js')).href);
				const { deliveryAuthorization } = await import(pathToFileURL(path.join(built, 'handler/delivery-authorization.js')).href);
				const topic = 'policy-' + ++serial;
				const peer = await connect([topic], [SMOOTH_CAPABILITY]);
				let allow;
				const pending = new Promise(resolve => { allow = resolve; });
				let stamp = 0;
				const codec = createSmoothWireCodec({ timeSource() {
					if (++stamp === 2) {
						if (source === 'codec') platform.authorizeDelivery(() => pending);
						else {
							const send = peer.socket.send;
							Object.defineProperty(peer.socket, 'send', {
								configurable: true,
								get() {
									delete peer.socket.send;
									platform.authorizeDelivery(() => pending);
									return send;
								}
							});
						}
					}
					return stamp;
				} });
				const writer = borrowFrameWriter();
				const inPlace = vi.spyOn(writer, 'allocate');
				writer.release();
				try {
					for (const x of [1, 2, 3]) {
						const data = { key: 'p', data: { x, y: 1 } };
						if (lane === 'publishWire') platform.publishWire(topic, 'update', data, codec);
						else if (lane === 'sendWire') platform.sendWire(peer.socket, topic, 'update', data, codec);
						else platform.sendWireBatch(peer.socket, topic, 'update', [{ data }], codec);
					}
					expect(inPlace).toHaveBeenCalledTimes(source === 'codec' ? 1 : 2);
					expect(deliveryAuthorization.holding).toBe(1);
					const next = borrowFrameWriter();
					try { next.bytes(new Uint8Array(64)); } finally { next.release(); }
					allow(true);
					await barrier(peer);
					const dict = new SmoothDecodeDict();
					expect(peer.binaryFrames.map(f => {
						const data = decodeSmooth(f.payload, dict)?.data;
						return (lane === 'sendWireBatch' ? data?.updates[0] : data)?.data?.x;
					})).toEqual([1, 2, 3]);
				} finally {
					allow(true);
					inPlace.mockRestore();
					deliveryAuthorization.reset();
					await closeAll(peer);
				}
			});
		}

		it.each(surface === 'production' ? ['client', 'platform', 'held'] : ['client', 'platform'])(
			'retries a refused wire-id retirement on the %s path', async (pathKind) => {
				const topic = 'retire-' + ++serial;
				const codec = { shared: true, capability: 'shared.demo:1', schemaVersion: 1, encode: () => Uint8Array.of(1) };
				const other = topic + '-other';
				const peer = await connect([topic, other], [codec.capability, 'wire.id.batch:1']);
				let allow, auth;
				try {
					platform.publishWire(topic, 'update', {}, codec);
					await barrier(peer);
					expect(peer.binaryFrames).toHaveLength(1);
					const original = peer.socket.send;
					let refused = 0;
					peer.socket.send = function (payload, binary, compress) {
						if (!binary && typeof payload === 'string' && payload.includes('"wire-id-retire"')) {
							refused++;
							return 2;
						}
						return original.call(this, payload, binary, compress);
					};
					let code;
					peer.client.ws.once('close', value => { code = value; });
					if (pathKind === 'held') {
						const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
						({ deliveryAuthorization: auth } = await import(pathToFileURL(path.join(built, 'delivery-authorization.js')).href));
						const pending = new Promise(resolve => { allow = resolve; });
						platform.authorizeDelivery(() => pending);
						platform.send(peer.socket, 'probe', 'held', {});
						expect(auth.holding).toBe(1);
					}
					if (pathKind === 'client') peer.client.send({ type: 'unsubscribe-batch', topics: [topic] });
					else expect(platform.unsubscribe(peer.socket, topic)).toBe(true);
					if (allow) {
						expect(refused).toBe(0);
						allow(true);
					}
					await expect.poll(() => refused, { timeout: 3000 }).toBeGreaterThan(0);
					peer.socket.send = original;
					auth?.reset();
					await barrier(peer);
					expect(code).toBeUndefined();
					platform.publishWire(other, 'update', {}, codec);
					await barrier(peer);
					expect(peer.binaryFrames).toHaveLength(2);
					const previous = peer.binaryFrames[0].topicId;
					const retired = jsonFrames(peer.client).flatMap(f => f.type === 'wire-id-retire' ? f.ids : (f.r ?? []));
					expect(retired).toEqual([previous]);
					expect(code).toBeUndefined();
				} finally {
					allow?.(true);
					auth?.reset();
					await closeAll(peer);
				}
			}
		);

		it('keeps a client that stopped reading connected while it leaves topics, then retires its ids', async () => {
			const codec = { shared: true, capability: 'shared.demo:1', schemaVersion: 1, encode: () => Uint8Array.of(1) };
			const prefix = 'slow-' + ++serial + '-';
			const count = MAX_ANNOUNCED_WIRE_IDS + 88;
			const reader = await connect([prefix + 'late'], [codec.capability, 'wire.id.batch:1']);
			const peer = await connect([], [codec.capability, 'wire.id.batch:1']);
			let code;
			peer.client.ws.once('close', value => { code = value; });
			try {
				platform.publishWire(prefix + 'late', 'update', {}, codec);
				await barrier(reader);
				await barrier(peer);
				for (let i = 0; i < count; i++) {
					expect(await platform.subscribe(peer.socket, prefix + i)).toBeNull();
					platform.publishWire(prefix + i, 'update', {}, codec);
					if ((i & 63) === 63) await barrier(peer);
				}
				await barrier(peer);
				expect(peer.binaryFrames).toHaveLength(count);
				peer.client.ws._socket.pause();
				const filler = 'x'.repeat(65536);
				let status = 0;
				for (let i = 0; i < 4096 && status !== 2; i++) status = platform.send(peer.socket, 'filler', 'fill', filler);
				expect(status).toBe(2);
				for (let i = 0; i < count; i++) expect(platform.unsubscribe(peer.socket, prefix + i)).toBe(true);
				// A topic joined while the socket is full is read as JSON.
				expect(await platform.subscribe(peer.socket, prefix + 'late')).toBeNull();
				peer.client.ws._socket.resume();
				await expect.poll(() => peer.socket.getBufferedAmount(), { timeout: 10000 }).toBe(0);
				platform.publishWire(prefix + 'late', 'late', { x: 1 }, codec);
				expect(await peer.client.waitFor(f => f?.event === 'late', 5000)).not.toBeNull();
				const announced = new Set(peer.binaryFrames.map(f => f.topicId));
				for (const f of jsonFrames(peer.client)) {
					const ids = f.type === 'wire-id-retire' ? f.ids : f.type === 'wire-id-batch' ? f.r ?? [] : [];
					for (const id of ids) announced.delete(id);
				}
				expect(announced.size).toBe(0);
				expect(code).toBeUndefined();
			} finally {
				await closeAll(peer, reader);
			}
		}, 60000);

		it.each(['trackedUnsubscribe', 'releaseSubscription', 'cursor.detach'])(
			'trims and retires unused ids through %s', async method => {
				const cap = 'custom.ordered:1';
				const peer = await connect([], [cap, 'wire.id.batch:1']);
				const ws = peer.socket;
				const cursor = createCursor();
				const wire = { capability: cap, schemaVersion: 1, state: { onAttach: () => ({}) }, encode: () => Uint8Array.of(1) };
				try {
					await barrier(peer);
					for (let i = 0; i < MAX_ANNOUNCED_WIRE_IDS + 2; i++) {
						const room = 'space-' + i;
						const isCursor = method === 'cursor.detach';
						const topic = isCursor ? '__cursor:' + room : room;
						if (isCursor) await cursor.attach(ws, room, platform);
						else trackedSubscribe(ws, topic);
						platform.publishWire(topic, 'update', {}, wire);
						if (isCursor) cursor.detach(ws, room, platform);
						else if (method === 'trackedUnsubscribe') trackedUnsubscribe(ws, topic);
						else releaseSubscription(ws, topic);
						if ((i & 63) === 63) await barrier(peer);
					}
					await barrier(peer);
					expect(ws.getUserData()[WS_TOPIC_IDS].byName.size).toBe(MAX_ANNOUNCED_WIRE_IDS);
					const retired = jsonFrames(peer.client).filter(f => f.type === 'wire-id-retire').flatMap(f => f.ids);
					expect(retired).toEqual([2, 4]);
				} finally {
					cursor.destroy?.();
					await closeAll(peer);
				}
			}, 30000
		);

		it('frames compact acknowledgements and a JSON fallback in sequence with and without epochs', async () => {
			const topic = 'smooth-ack-' + ++serial;
			const peer = await connect([topic], [SMOOTH_CAPABILITY]);
			const wire = createSmoothWireCodec();
			let deep = 1;
			for (let i = 0; i < 66; i++) deep = [deep];
			const states = [null, 42, [1, 'ok'], deep, { x: 1, y: 2, hp: 100 }];
			const dict = new SmoothDecodeDict();
			try {
				for (const seq of [false, true]) {
					const start = peer.binaryFrames.length;
					const sent = states.map((state, index) => ({ id: start + index + 1, t: 10 + start + index, state }));
					for (const data of sent) platform.publishWire(topic, 'ack', data, wire, { seq });
					await barrier(peer);
					const received = peer.binaryFrames.slice(start);
					expect(received.map(frame => frame.epoch !== undefined)).toEqual(states.map(() => seq));
					expect(received.map(frame => decodeSmooth(frame.payload, dict, frame.schemaVersion)))
						.toEqual(sent.map(data => ({ event: 'ack', data })));
				}
			} finally {
				await closeAll(peer);
			}
		});

		it.each(['own', 'inherited'])('preserves frames retained by an %s send wrapper across stateful publishes', async (placement) => {
			const topic = 'retained-' + ++serial;
			const codec = createSmoothWireCodec({ timeSource: () => 5000 });
			const peer = await connect([topic], [SMOOTH_CAPABILITY]);
			const frames = [];
			const send = peer.socket.send;
			const prototype = Object.getPrototypeOf(peer.socket);
			const wrapper = function (payload, binary, compress) {
				if (binary) frames.push(payload);
				return send.call(this, payload, binary, compress);
			};
			if (placement === 'own') peer.socket.send = wrapper;
			else Object.setPrototypeOf(peer.socket, Object.assign(Object.create(prototype), { send: wrapper }));
			try {
				for (const x of [1, 2, 3]) {
					platform.publishWire(topic, 'update', { key: 'p', data: { x, y: 1 } }, codec);
				}
				await barrier(peer);
				const dict = new SmoothDecodeDict();
				const received = frames.map(frame => decodeSmooth(parseBinaryFrame(frame).payload, dict)?.data?.data?.x);
				expect(received).toEqual([1, 2, 3]);
			} finally {
				if (placement === 'own') peer.socket.send = send;
				else Object.setPrototypeOf(peer.socket, prototype);
				await closeAll(peer);
			}
		});

		it('keeps stateful frames held by a send wrapper across update batches', async () => {
			const topic = 'retained-updates-' + ++serial;
			const codec = createSmoothWireCodec({ timeSource: () => 5000 });
			const peer = await connect([topic], [SMOOTH_CAPABILITY]);
			const frames = [];
			const send = peer.socket.send;
			peer.socket.send = function (payload, binary, compress) {
				if (binary) frames.push(payload);
				return send.call(this, payload, binary, compress);
			};
			try {
				for (const x of [1, 2, 3]) {
					platform.publishWireBatch(topic, 'update', [
						{ data: { key: 'p', data: { x, y: 1 } } },
						{ data: { key: 'q', data: { x: 2, y: x } } }
					], codec, { seq: x === 1 ? false : true });
				}
				await barrier(peer);
				const dict = new SmoothDecodeDict();
				const updates = frames.map(frame => decodeSmooth(parseBinaryFrame(frame).payload, dict)?.data?.updates);
				expect(updates.map(rows => rows.map(row => row.data))).toEqual([1, 2, 3].map(x => [{ x, y: 1 }, { x: 2, y: x }]));
				expect(frames.map(frame => parseBinaryFrame(frame).seq)).toEqual([0, 2, 4]);
			} finally {
				peer.socket.send = send;
				await closeAll(peer);
			}
		});

		it('avoids JSON.stringify on scalar state while keeping exact fallback values', async () => {
			const topic = 'stateful-scalar-' + ++serial;
			const codec = {
				capability: 'scalar:1', schemaVersion: 1, state: { onAttach: () => ({}) },
				encode: () => Uint8Array.of(7)
			};
			const peer = await connect([topic], [codec.capability]);
			const original = JSON.stringify;
			let serializations = 0;
			const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
				if (value === 709 || value === 710 || value === 711) serializations++;
				return original(value, ...args);
			});
			try {
				platform.publishWire(topic, 'tick', 709, codec);
				platform.publishWireBatch(topic, 'tick', [{ data: 710 }, { data: 711 }], codec);
				expect(serializations).toBe(0);
				codec.encode = () => null;
				platform.publishWireBatch(topic, 'tick', [{ data: -0 }, { data: NaN }, { data: true }], codec);
				await barrier(peer);
				expect(peer.binaryFrames.map(f => f.seq)).toEqual([1, 3]);
				expect(dataFrames(peer.client, topic).map(f => [f.data, f.seq])).toEqual([[0, 4], [null, 5], [true, 6]]);
			} finally {
				spy.mockRestore();
				await closeAll(peer);
			}
		});

		it('serializes a stateful publish once before the stamp, whoever is connected', async () => {
			const smoothCodec = createSmoothWireCodec({ timeSource: () => 5000 });
			const topic = 'stateful-json-form-' + ++serial;
			const p1 = await connect([topic], [SMOOTH_CAPABILITY]);
			const p2 = await connect([topic], [SMOOTH_CAPABILITY]);
			const dict1 = new SmoothDecodeDict();
			const dict2 = new SmoothDecodeDict();
			try {
				// Every connection decodes the codec, and the value is still
				// serialized once: the stateful encode may decline at any of them.
				const single = trackedPayload({ key: 'k1', data: { x: 10, y: 20 } });
				platform.publishWire(topic, 'update', single.value, smoothCodec);
				expect(single.calls()).toBe(1);

				const b1 = trackedPayload({ key: 'k1', data: { x: 12, y: 24 } });
				const b2 = trackedPayload({ key: 'k2', data: { x: 30, y: 40 } });
				platform.publishWireBatch(topic, 'update', [
					{ data: b1.value, excludeWs: p1.socket },
					{ data: b2.value }
				], smoothCodec);
				expect(b1.calls()).toBe(1);
				expect(b2.calls()).toBe(1);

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

				// An event the codec declines up front takes the JSON fast path.
				const declined = trackedPayload({ type: 'boom', dmg: 5 });
				platform.publishWire(topic, 'event', declined.value, smoothCodec);
				expect(declined.calls()).toBe(1);
				await barrier(p1);
				expect(jsonFrames(p1.client).some((f) => f.topic === topic && f.event === 'event' && f.data?.type === 'boom')).toBe(true);

				// An invalid topic or event throws before the codec runs or a seq is taken.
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
				// The declined 'event' took seqBeforeBad + 1.
				expect(p1.binaryFrames[p1.binaryFrames.length - 1].seq).toBe(seqBeforeBad + 2);

				// A JSON-only peer changes nothing about how often the value is serialized.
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
					const frames = jsonFrames(jsonPeer.client);
					for (const key of ['k4', 'k5', 'k6']) expect(frames.some((f) => f.topic === topic && f.data?.key === key)).toBe(true);
				} finally {
					jsonPeer.client.close();
					await expect.poll(() => connections.has(jsonPeer.socket)).toBe(false);
				}
			} finally {
				await closeAll(p1, p2);
			}
		});

		it('refuses a value with no JSON form on the stateful lane before anything is stamped, with every connection binary-capable', async () => {
			const smoothCodec = createSmoothWireCodec({ timeSource: () => 5000 });
			const acceptAll = {
				capability: 'stateful.accept-all:1',
				schemaVersion: 1,
				state: { onAttach: () => ({}) },
				encode: () => Uint8Array.of(1)
			};
			const topic = 'stateful-refusal-' + ++serial;
			const p1 = await connect([topic], [SMOOTH_CAPABILITY, acceptAll.capability]);
			const circular = { x: 1 };
			circular.self = circular;
			try {
				expect(platform.publishWire(topic, 'update', { key: 'a', data: { x: 1, y: 2 } }, smoothCodec)).toBe(true);
				// The smooth codec cannot encode these either and would decline to
				// JSON for every connection; the call refuses before that walk runs.
				expect(() => platform.publishWire(topic, 'update', { key: 'a', data: circular }, smoothCodec)).toThrow(TypeError);
				expect(() => platform.publishWire(topic, 'update', { key: 'a', data: { n: 1n } }, smoothCodec)).toThrow(TypeError);
				expect(() => platform.publishWireBatch(topic, 'update', [
					{ data: { key: 'b', data: { x: 3, y: 4 } } },
					{ data: { key: 'c', data: circular } }
				], smoothCodec)).toThrow(TypeError);
				// A codec that would encode the value refuses it all the same.
				expect(() => platform.publishWire(topic, 'tick', { n: 1n }, acceptAll)).toThrow(TypeError);
				expect(() => platform.publishWireBatch(topic, 'tick', [{ data: { n: 1 } }, { data: { n: 2n } }], acceptAll)).toThrow(TypeError);
				expect(platform.publishWire(topic, 'update', { key: 'a', data: { x: 5, y: 6 } }, smoothCodec)).toBe(true);
				await barrier(p1);
				expect(p1.binaryFrames.map((f) => f.seq)).toEqual([1, 2]);
				expect(dataFrames(p1.client, topic)).toEqual([]);
				expect(unsentRecords).toEqual([]);
			} finally {
				await closeAll(p1);
			}
		});

		it('serializes once for every fallback socket on decline, baseline state and a dropped wire-id', async () => {
			const cap = 'stateful.fallback:1';
			const topic = 'stateful-fallback-' + ++serial;
			const p1 = await connect([topic], [cap]);
			const p2 = await connect([topic], [cap]);
			try {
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
				const f1 = jsonFrames(p1.client).find((f) => f.topic === topic && f.data?.n === 101);
				const f2 = jsonFrames(p2.client).find((f) => f.topic === topic && f.data?.n === 101);
				expect(f1).toBeDefined();
				expect(f2).toBeDefined();
				expect(f2.seq).toBe(f1.seq);
				expect(typeof f2.epoch).toBe('number');
			} finally {
				await closeAll(p1, p2);
			}

			// A batch the codec declines as a whole, and per entry for one entry only.
			const capPartial = 'stateful.partial:1';
			const topicPartial = 'stateful-partial-' + ++serial;
			const q1 = await connect([topicPartial], [capPartial]);
			const q2 = await connect([topicPartial], [capPartial]);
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
				const e0 = trackedPayload({ n: 1, decline: false });
				const e1 = trackedPayload({ n: 2, decline: true });
				const e2 = trackedPayload({ n: 3, decline: false });
				platform.publishWireBatch(topicPartial, 'tick', [
					{ data: e0.value, excludeWs: q1.socket },
					{ data: e1.value },
					{ data: e2.value }
				], partialCodec);
				expect([e0.calls(), e1.calls(), e2.calls()]).toEqual([1, 1, 1]);
				await barrier(q1);
				await barrier(q2);
				expect(q1.binaryFrames.map((f) => f.payload[0])).toEqual([3]);
				expect(q2.binaryFrames.map((f) => f.payload[0])).toEqual([1, 3]);
				const q1Fallback = jsonFrames(q1.client).find((f) => f.topic === topicPartial && f.data?.n === 2);
				const q2Fallback = jsonFrames(q2.client).find((f) => f.topic === topicPartial && f.data?.n === 2);
				expect(q1Fallback).toBeDefined();
				expect(q2Fallback).toBeDefined();
				expect(q2Fallback.seq).toBe(q1Fallback.seq);
				expect(typeof q2Fallback.epoch).toBe('number');
			} finally {
				await closeAll(q1, q2);
			}

			// A connection whose state factory returns null takes the baseline encode.
			const capBaseline = 'stateful.baseline:1';
			const topicBase = 'stateful-base-' + ++serial;
			const b1 = await connect([topicBase], [capBaseline]);
			const b2 = await connect([topicBase], [capBaseline]);
			try {
				const baselineCodec = {
					capability: capBaseline,
					schemaVersion: 5,
					state: { onAttach: () => null },
					encode: (_ev, data) => Uint8Array.of(data.n)
				};
				const basePayload = trackedPayload({ n: 42 });
				platform.publishWire(topicBase, 'tick', basePayload.value, baselineCodec);
				expect(basePayload.calls()).toBe(1);
				await barrier(b1);
				await barrier(b2);
				expect(b1.binaryFrames.map((f) => f.payload[0])).toEqual([42]);
				expect(b2.binaryFrames.map((f) => f.payload[0])).toEqual([42]);
				expect(typeof b2.binaryFrames[0].epoch).toBe('number');

				// A dropped wire-id announcement sends that socket the envelope
				// the call already built, and poisons it.
				const capDrop = 'stateful.drop:1';
				const topicDrop = 'stateful-drop-' + ++serial;
				for (const peer of [b1, b2]) {
					peer.client.send({ type: 'subscribe', topic: topicDrop, ref: 55 });
					expect(await peer.client.waitFor((f) => f?.type === 'subscribed' && f.ref === 55, 2000)).not.toBeNull();
				}
				b1.client.send({ type: 'hello', caps: [capBaseline, capDrop] });
				b2.client.send({ type: 'hello', caps: [capBaseline, capDrop] });
				await barrier(b1);
				await barrier(b2);
				const statefulCodec = {
					capability: capDrop,
					schemaVersion: 5,
					state: { onAttach: () => ({ live: true }) },
					encode: (_ev, data) => Uint8Array.of(data.n)
				};
				const restore = dropAnnouncements(b2.socket);
				const dropPayload = trackedPayload({ n: 77 });
				try {
					platform.publishWire(topicDrop, 'tick', dropPayload.value, statefulCodec);
				} finally {
					restore();
				}
				expect(dropPayload.calls()).toBe(1);
				await barrier(b1);
				await barrier(b2);
				expect(jsonFrames(b2.client).some((f) => f.topic === topicDrop && f.data?.n === 77)).toBe(true);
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
				await closeAll(b1, b2);
			}
		});

		it('skips the JSON form on a stateless wire only while every reader decodes binary, and refuses once a JSON reader is present', async () => {
			const cap = 'stateless.json-form:1';
			const walkCodec = { capability: cap, schemaVersion: 1, encode: () => Uint8Array.of(7) };
			const sharedCodec = { ...walkCodec, shared: true };
			const walkTopic = 'stateless-walk-' + ++serial;
			const sharedTopic = 'stateless-shared-' + ++serial;
			const p1 = await connect([walkTopic, sharedTopic], [cap]);
			let jsonPeer = null;
			try {
				// Every connection decodes the codec: the value never needs a JSON form.
				expect(platform.publishWire(walkTopic, 'tick', { n: 1n }, walkCodec)).toBe(true);
				expect(platform.publishWireBatch(walkTopic, 'tick', [{ data: { n: 2n } }], walkCodec)).toBe(true);
				// The first shared publish promotes the topic and still serializes.
				expect(platform.publishWire(sharedTopic, 'tick', { n: 1 }, sharedCodec)).toBe(true);
				expect(platform.publishWire(sharedTopic, 'tick', { n: 2n }, sharedCodec)).toBe(true);
				await barrier(p1);
				expect(p1.binaryFrames.map((f) => f.seq)).toEqual([1, 2, 1, 2]);

				// A JSON reader makes the same values refuse before they stamp.
				jsonPeer = await connect([walkTopic, sharedTopic], []);
				expect(() => platform.publishWire(walkTopic, 'tick', { n: 3n }, walkCodec)).toThrow(TypeError);
				expect(() => platform.publishWireBatch(walkTopic, 'tick', [{ data: { n: 3 } }, { data: { n: 4n } }], walkCodec)).toThrow(TypeError);
				expect(() => platform.publishWire(sharedTopic, 'tick', { n: 3n }, sharedCodec)).toThrow(TypeError);
				expect(() => platform.publishWireBatch(sharedTopic, 'tick', [{ data: { n: 3 } }, { data: { n: 4n } }], sharedCodec)).toThrow(TypeError);
				expect(platform.publishWire(walkTopic, 'tick', { n: 5 }, walkCodec)).toBe(true);
				expect(platform.publishWire(sharedTopic, 'tick', { n: 5 }, sharedCodec)).toBe(true);
				await barrier(p1);
				await barrier(jsonPeer);
				expect(p1.binaryFrames.map((f) => f.seq)).toEqual([1, 2, 1, 2, 3, 3]);
				const delivered = jsonFrames(jsonPeer.client).filter((f) => f.event === 'tick');
				expect(delivered.map((f) => [f.topic, f.seq, f.data.n])).toEqual([[walkTopic, 3, 5], [sharedTopic, 3, 5]]);
				expect(unsentRecords).toEqual([]);
			} finally {
				await closeAll(p1, ...(jsonPeer ? [jsonPeer] : []));
			}
		});

		it('skips and reports a connection that needs the JSON form only after the stamp', async () => {
			const cap = 'stateless.late-single:1';
			const codec = { capability: cap, schemaVersion: 1, encode: () => Uint8Array.of(7) };
			const topic = 'late-single-' + ++serial;
			const p1 = await connect([topic], [cap]);
			const p2 = await connect([topic], [cap]);
			try {
				// p2's first frame on the topic needs a wire id; its announcement is
				// refused, so it falls back to JSON after the seq was stamped.
				const restore = dropAnnouncements(p2.socket);
				let result;
				try {
					result = platform.publishWire(topic, 'tick', { n: 1n }, codec);
				} finally {
					restore();
				}
				expect(result).toBe(true);
				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.map((f) => f.seq)).toEqual([1]);
				expect(p2.binaryFrames).toEqual([]);
				expect(dataFrames(p2.client, topic)).toEqual([]);
				expect(unsentRecords).toHaveLength(1);
				expect(unsentRecords[0]).toMatchObject({
					component: 'runtime.wire',
					severity: 'error',
					dataClass: 'pseudonymous',
					attributes: { errorId: 'ADAPTER-ERR-WIRE-FALLBACK-UNSERIALIZABLE', capability: cap, connections: 1, repeated: 0 }
				});
				expect(unsentRecords[0].attributes.topic).toMatchObject({ kind: 'topic', ref: expect.stringMatching(/^topic:/) });
				expect(JSON.stringify(unsentRecords[0])).not.toContain(topic);

				// p2 now reads this capability as JSON, so the next such value
				// refuses before it stamps.
				expect(() => platform.publishWire(topic, 'tick', { n: 2n }, codec)).toThrow(TypeError);
				expect(platform.publishWire(topic, 'tick', { n: 3 }, codec)).toBe(true);
				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.map((f) => f.seq)).toEqual([1, 2]);
				expect(dataFrames(p2.client, topic).map((f) => [f.seq, f.data.n])).toEqual([[2, 3]]);
			} finally {
				await closeAll(p1, p2);
			}
		});

		it('keeps a stateless batch decision for its later entries and reports the connection one of them cannot reach', async () => {
			const cap = 'stateless.late-batch:1';
			const codec = { capability: cap, schemaVersion: 1, encode: (_ev, data) => Uint8Array.of(typeof data.n === 'bigint' ? 0 : data.n) };
			const topic = 'late-batch-' + ++serial;
			const p1 = await connect([topic], [cap]);
			const p2 = await connect([topic], [cap]);
			try {
				// Entry 0's walk loses p2's announcement and poisons it; entry 1
				// then needs a JSON form for p2 that it does not have.
				const restore = dropAnnouncements(p2.socket);
				let result;
				try {
					result = platform.publishWireBatch(topic, 'tick', [{ data: { n: 1 } }, { data: { n: 2n } }], codec);
				} finally {
					restore();
				}
				expect(result).toBe(true);
				await barrier(p1);
				await barrier(p2);
				expect(p1.binaryFrames.map((f) => [f.seq, f.payload[0]])).toEqual([[1, 1], [2, 0]]);
				expect(dataFrames(p2.client, topic).map((f) => [f.seq, f.data.n])).toEqual([[1, 1]]);
				expect(unsentRecords).toHaveLength(1);
				expect(unsentRecords[0].attributes).toMatchObject({ capability: cap, connections: 1 });
			} finally {
				await closeAll(p1, p2);
			}
		});

		it('contains a relayed stateful frame with no JSON form and reports the connection its codec declined', async () => {
			const cap = 'stateful.relay-late:1';
			let attached = 0;
			let declineSlot = 0;
			const codec = {
				capability: cap,
				schemaVersion: 1,
				state: { onAttach: () => ({ slot: ++attached }) },
				encode: (_ev, _data, state) => (state.slot === declineSlot ? null : Uint8Array.of(9))
			};
			platform.registerWireCodec(codec);
			const topic = 'relay-late-' + ++serial;
			const p1 = await connect([topic], [cap]);
			const p2 = await connect([topic], [cap]);
			try {
				// Attach both states with a frame that has a JSON form.
				relay(topic, 'tick', { n: 1 }, cap, 4, false);
				await barrier(p1);
				await barrier(p2);
				expect([p1.binaryFrames.length, p2.binaryFrames.length]).toEqual([1, 1]);
				declineSlot = 1;
				expect(() => relay(topic, 'tick', { n: 1n }, cap, 5, false)).not.toThrow();
				await barrier(p1);
				await barrier(p2);
				const frames = [p1.binaryFrames.map((f) => f.seq), p2.binaryFrames.map((f) => f.seq)].sort((a, b) => a.length - b.length);
				expect(frames).toEqual([[4], [4, 5]]);
				for (const peer of [p1, p2]) expect(dataFrames(peer.client, topic)).toEqual([]);
				expect(unsentRecords).toHaveLength(1);
				expect(unsentRecords[0].attributes).toMatchObject({ capability: cap, connections: 1 });
			} finally {
				await closeAll(p1, p2);
			}
		});

		it('never throws once the seq is stamped when the last capable connection leaves during the call', async () => {
			const cap = 'stateless.leave-mid-call:1';
			const sharedCodec = { capability: cap, schemaVersion: 1, shared: true, encode: () => Uint8Array.of(1) };
			const topic = 'leave-mid-call-' + ++serial;
			const p1 = await connect([topic], [cap]);
			expect(platform.publishWire(topic, 'tick', { n: 1 }, sharedCodec)).toBe(true);
			await barrier(p1);
			const ownTopicEpoch = Object.prototype.hasOwnProperty.call(platform, 'topicEpoch');
			const originalTopicEpoch = platform.topicEpoch;
			let closedDuringCall = false;
			platform.topicEpoch = function (t) {
				platform.topicEpoch = originalTopicEpoch;
				p1.socket.end(1000, 'bye');
				closedDuringCall = !connections.has(p1.socket);
				return originalTopicEpoch.call(this, t);
			};
			try {
				let result;
				expect(() => { result = platform.publishWire(topic, 'tick', { n: 2n }, sharedCodec); }).not.toThrow();
				expect(closedDuringCall).toBe(true);
				expect(result).toBe(false);
			} finally {
				if (ownTopicEpoch) platform.topicEpoch = originalTopicEpoch;
				else delete platform.topicEpoch;
				p1.client.close();
				await expect.poll(() => connections.size).toBe(0);
			}
		});

		it('keeps new shared readers on JSON if an announcement would wait behind another delivery', async () => {
			const first = 'held-' + ++serial;
			const next = first + '-next';
			const last = first + '-last';
			const codec = { shared: true, capability: 'shared.demo:1', schemaVersion: 1, encode: () => Uint8Array.of(1) };
			const peer = await connect([first, next, last], [codec.capability, 'wire.id.batch:1']);
			let release, auth;
			const pending = new Promise(resolve => { release = resolve; });
			const original = peer.socket.send;
			try {
				platform.publishWire(first, 'update', { n: 1 }, codec);
				await barrier(peer);
				expect(peer.binaryFrames).toHaveLength(1);
				const id = peer.binaryFrames[0].topicId;
				peer.socket.send = function (payload, binary, compress) {
					if (!binary && typeof payload === 'string' && payload.includes('"wire-id-')) return 2;
					return original.call(this, payload, binary, compress);
				};
				expect(platform.unsubscribe(peer.socket, first)).toBe(true);
				if (surface === 'production') {
					const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
					({ deliveryAuthorization: auth } = await import(pathToFileURL(path.join(built, 'delivery-authorization.js')).href));
				}
				platform.authorizeDelivery((_, delivery) => delivery.event === 'wait' ? pending : true);
				platform.send(peer.socket, 'probe', 'wait', {});
				platform.publishWire(next, 'update', { n: 2 }, codec);
				release(true);
				await barrier(peer);
				expect(dataFrames(peer.client, next).map(f => f.data)).toEqual([{ n: 2 }]);
				expect(peer.binaryFrames).toHaveLength(1);
				peer.socket.send = original;
				platform.publishWire(last, 'update', { n: 3 }, codec);
				await barrier(peer);
				expect(peer.binaryFrames).toHaveLength(2);
				const retried = jsonFrames(peer.client).find(f => f.type === 'wire-id-batch' && f.r?.includes(id));
				expect(retried?.m[0][1]).toBe(peer.binaryFrames[1].topicId);
			} finally {
				release(true);
				peer.socket.send = original;
				auth?.reset();
				await closeAll(peer);
			}
		});
	});
}

suite('stateful envelope under resume, relay and egress ceilings (testing)', () => {
	it('builds the envelope once when resume or relay is active and charges egress at its size', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const cap = 'stateful.opts:1';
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

		// Relay active (__onPublish): the relay carries the envelope.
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

		// Resume capture active: the resuming client receives the held envelopes.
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

		// An armed egress byte ceiling refuses once the envelope-sized charges
		// pass it, and closing every socket inside topicEpoch does not break a call.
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
				if (!ok) { refused = true; break; }
				expect(p.calls()).toBe(1);
			}
			expect(refused).toBe(true);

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

it('retains refused retirements without closing and excludes rolled-back batch retirements', () => {
	let buffered = 0;
	const ws = { end: vi.fn(), getBufferedAmount: () => buffered };
	const refuse = () => 1;
	sendWireRetirement(ws, [2], refuse);
	sendWireRetirement(ws, [4], refuse, [['room', 6]]);
	const payloads = [];
	sendWireRetirement(ws, [8], (_, frame) => { payloads.push(JSON.parse(frame)); return 0; });
	expect(payloads).toEqual([{ type: 'wire-id-retire', ids: [2, 8] }]);
	sendWireRetirement(ws, Array.from({ length: MAX_ANNOUNCED_WIRE_IDS }, (_, i) => 2 * i + 10), refuse);
	buffered = 100;
	sendWireRetirement(ws, [2048], refuse);
	expect(retirementsFull(ws)).toBe(true);
	// The socket is as full as when it refused, so nothing more is attempted.
	const attempt = vi.fn(() => 1);
	sendWireRetirement(ws, [2050], attempt);
	expect(sendWireRetirement(ws, null, attempt, [['room', 2052]])).toBe(1);
	flushWireRetirements(ws, attempt);
	expect(attempt).not.toHaveBeenCalled();
	buffered = 99;
	flushWireRetirements(ws, (_, frame) => { payloads.push(JSON.parse(frame)); return 0; });
	expect(payloads[1].ids).toEqual([...Array.from({ length: MAX_ANNOUNCED_WIRE_IDS }, (_, i) => 2 * i + 10), 2048, 2050]);
	expect(retirementsFull(ws)).toBe(false);
	expect(ws.end).not.toHaveBeenCalled();
});
