// Tests for per-wireId codec/parseTopic caching, lazy registry invalidation,
// smooth cell topic parsing, and skipping unused eventsStore / eventStores
// work on the client hot path.

import { describe, it, expect, beforeEach } from 'vitest';
import { buildBinaryFrame, buildBinaryGenerationFrame } from '../src/runtime/wire.js';
import { encodeValue } from '../src/runtime/wire-value.js';
import { encodeCell, CELL_SCHEMA_VERSION, CELL_TOPIC_PREFIX } from '../src/plugins/smooth/cell-codec.js';

class MockWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor(url) {
		this.url = url;
		this.readyState = MockWebSocket.CONNECTING;
		this._sent = [];
		this.binaryType = 'blob';
		MockWebSocket._last = this;
		queueMicrotask(() => {
			if (this.readyState === MockWebSocket.CONNECTING) {
				this.readyState = MockWebSocket.OPEN;
				this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
			}
		});
	}
	send(data) { this._sent.push(data); }
	close(code = 1000, reason = '') {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.({ code, reason });
	}
	deliver(data) { this.onmessage?.({ data }); }
}

globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
globalThis.window = /** @type {any} */ ({
	location: { protocol: 'http:', host: 'localhost:5173' },
	addEventListener() {},
	removeEventListener() {}
});
globalThis.document = /** @type {any} */ ({
	hidden: false,
	addEventListener() {},
	removeEventListener() {}
});

const clientModule = await import('../src/client.js');
const { wireCodecs } = await import('../src/client-connection.js');
const { createSmoothChannel } = await import('../src/plugins/smooth/client.js');

const flush = () => new Promise((r) => setTimeout(r, 0));

function binaryBuffer(schemaVersion, topicId, seq, payload) {
	const frame = buildBinaryFrame(schemaVersion, topicId, seq, payload);
	return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
}

function binaryGenBuffer(schemaVersion, topicId, seq, epoch, payload) {
	const frame = buildBinaryGenerationFrame(schemaVersion, topicId, seq, epoch, payload);
	return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
}

describe('per-wireId codec match and parseTopic cache', () => {
	beforeEach(() => {
		try { clientModule.connect().close(); } catch { /* none */ }
		MockWebSocket._last = null;
	});

	it('invokes parseTopic once on wire-id announce and zero times across subsequent 0x03 frames', async () => {
		let parseCalls = 0;
		const parsedSeen = [];
		const prefix = '__cached_once:';
		clientModule.registerWireCodec(prefix, {
			capability: 'cached.once:1',
			sink: true,
			parseTopic(topic) {
				parseCalls++;
				return { room: topic.slice(prefix.length), tag: parseCalls };
			},
			decode(payload, _state, _schemaVersion, seq, topic, parsedTopic) {
				parsedSeen.push({ seq, topic, parsedTopic, len: payload.length });
			}
		});

		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		mock.deliver(JSON.stringify({ type: 'wire-id', topic: '__cached_once:arena', id: 11 }));
		expect(parseCalls).toBe(1);

		for (let seq = 1; seq <= 5; seq++) {
			mock.deliver(binaryBuffer(1, 11, seq, new Uint8Array([seq])));
		}

		expect(parseCalls).toBe(1);
		expect(parsedSeen).toHaveLength(5);
		for (let i = 0; i < 5; i++) {
			expect(parsedSeen[i]).toEqual({
				seq: i + 1,
				topic: '__cached_once:arena',
				parsedTopic: { room: 'arena', tag: 1 },
				len: 1
			});
			// Every frame receives the exact cached reference.
			expect(parsedSeen[i].parsedTopic).toBe(parsedSeen[0].parsedTopic);
		}
	});

	it('invalidates cached wireId entry lazily on late registerWireCodec and invokes new parseTopic once', async () => {
		const conn = clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		const topic = '__late_codec:doc-1';
		const fallbackSeen = [];
		const unsub = conn.on(topic).subscribe((v) => { if (v) fallbackSeen.push(v); });

		// Announced before any codec matches this prefix: routes via compact game fan-out.
		mock.deliver(JSON.stringify({ type: 'wire-id', topic, id: 21 }));
		mock.deliver(binaryGenBuffer(1, 21, 1, 7, encodeValue(['update', { n: 1 }])));
		expect(fallbackSeen).toEqual([{ topic, event: 'update', data: { n: 1 }, seq: 1, epoch: 7 }]);

		// Register a matching codec after the wire-id was already cached.
		let lateParseCalls = 0;
		const lateDecoded = [];
		clientModule.registerWireCodec('__late_codec:', {
			capability: 'late.codec:1',
			sink: true,
			parseTopic(t) {
				lateParseCalls++;
				return { id: t.slice('__late_codec:'.length) };
			},
			decode(payload, _state, _schemaVersion, seq, t, parsedTopic) {
				lateDecoded.push({ seq, topic: t, parsedTopic, byte: payload[0] });
			}
		});

		// Invalidation is lazy: parseTopic runs on the next inbound frame, not during registration.
		expect(lateParseCalls).toBe(0);

		mock.deliver(binaryBuffer(1, 21, 2, new Uint8Array([0x2a])));
		mock.deliver(binaryBuffer(1, 21, 3, new Uint8Array([0x2b])));
		mock.deliver(binaryBuffer(1, 21, 4, new Uint8Array([0x2c])));

		expect(lateParseCalls).toBe(1);
		expect(lateDecoded).toEqual([
			{ seq: 2, topic, parsedTopic: { id: 'doc-1' }, byte: 0x2a },
			{ seq: 3, topic, parsedTopic: { id: 'doc-1' }, byte: 0x2b },
			{ seq: 4, topic, parsedTopic: { id: 'doc-1' }, byte: 0x2c }
		]);
		// No longer falls back to game fan-out.
		expect(fallbackSeen).toHaveLength(1);

		// Registering a more specific longer prefix supersedes the shorter one lazily too.
		let specificParseCalls = 0;
		const specificDecoded = [];
		clientModule.registerWireCodec('__late_codec:doc-', {
			capability: 'late.codec.specific:1',
			sink: true,
			parseTopic(t) {
				specificParseCalls++;
				return { specific: t.slice('__late_codec:doc-'.length) };
			},
			decode(payload, _state, _schemaVersion, seq, _t, parsedTopic) {
				specificDecoded.push({ seq, parsedTopic, byte: payload[0] });
			}
		});

		mock.deliver(binaryBuffer(1, 21, 5, new Uint8Array([0x3a])));
		mock.deliver(binaryBuffer(1, 21, 6, new Uint8Array([0x3b])));
		expect(specificParseCalls).toBe(1);
		expect(lateParseCalls).toBe(1);
		expect(specificDecoded).toEqual([
			{ seq: 5, parsedTopic: { specific: '1' }, byte: 0x3a },
			{ seq: 6, parsedTopic: { specific: '1' }, byte: 0x3b }
		]);

		unsub();
	});

	it('caches null for malformed topics without re-parsing and routes smooth cell topics containing "#"', async () => {
		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		// Smooth channel in cells mode with '#' inside its room name.
		const channel = createSmoothChannel({
			apply: (state) => state,
			initial: { x: 0, y: 0 },
			mode: 'pull',
			transport: {
				sendCommand() {},
				async sync() {
					return {
						topic: 'world#north',
						cells: true,
						t: 1000,
						you: 'local-1',
						ack: 0,
						states: []
					};
				}
			}
		});

		await flush();

		const cellTopic = `${CELL_TOPIC_PREFIX}world#north#3,-7`;
		mock.deliver(JSON.stringify({ type: 'wire-id', topic: cellTopic, id: 31 }));

		const payload = encodeCell('update', { key: 'remote-1', t: 1050, data: { x: 42, y: 84 } });
		mock.deliver(binaryBuffer(CELL_SCHEMA_VERSION, 31, 1, payload));

		const visited = [];
		channel.sample();
		channel.forEachRemote((key, x, y, state) => {
			visited.push({ key, x, y, state });
		});
		expect(visited).toHaveLength(1);
		expect(visited[0].key).toBe('remote-1');
		expect(visited[0].state).toEqual({ x: 42, y: 84 });

		// Wrap the registered cell codec's parseTopic to verify a malformed topic
		// caches `null` and is NOT re-parsed on subsequent frames (and never throws).
		const cellCodec = wireCodecs.get(CELL_TOPIC_PREFIX);
		expect(cellCodec).toBeTruthy();
		expect(typeof cellCodec.parseTopic).toBe('function');

		let parseCellCalls = 0;
		const origParse = cellCodec.parseTopic;
		const wrappedCodec = {
			...cellCodec,
			parseTopic(topic) {
				parseCellCalls++;
				return origParse(topic);
			}
		};
		clientModule.registerWireCodec(CELL_TOPIC_PREFIX, wrappedCodec);

		const malformedTopic = `${CELL_TOPIC_PREFIX}no-hash-separator`;
		mock.deliver(JSON.stringify({ type: 'wire-id', topic: malformedTopic, id: 32 }));
		expect(parseCellCalls).toBe(1);
		expect(origParse(malformedTopic)).toBeNull();

		// Multiple frames for the malformed topic must neither throw nor re-parse.
		expect(() => {
			mock.deliver(binaryBuffer(CELL_SCHEMA_VERSION, 32, 1, payload));
			mock.deliver(binaryBuffer(CELL_SCHEMA_VERSION, 32, 2, payload));
			mock.deliver(binaryBuffer(CELL_SCHEMA_VERSION, 32, 3, payload));
		}).not.toThrow();
		expect(parseCellCalls).toBe(1);

		// Direct 5-arg call (parsedCell === undefined) still parses topic and delivers.
		const directPayload = encodeCell('update', { key: 'remote-2', t: 1100, data: { x: 10, y: 20 } });
		cellCodec.decode(directPayload, null, CELL_SCHEMA_VERSION, 2, cellTopic);

		const visitedAfterDirect = [];
		channel.sample();
		channel.forEachRemote((key, _x, _y, state) => {
			visitedAfterDirect.push({ key, state });
		});
		expect(visitedAfterDirect.find((e) => e.key === 'remote-2')).toEqual({
			key: 'remote-2',
			state: { x: 10, y: 20 }
		});

		// Restore original codec entry cleanly.
		clientModule.registerWireCodec(CELL_TOPIC_PREFIX, cellCodec);
		channel.destroy();
	});

	it('isolates throwing parseTopic on wire-id re-announce and lazy refresh without re-throwing per frame', async () => {
		const oldDecoded = [];
		clientModule.registerWireCodec('__throw_old:', {
			capability: 'throw.old:1',
			sink: true,
			decode(payload, _state, _schemaVersion, seq, topic) {
				oldDecoded.push({ seq, topic, byte: payload[0] });
			}
		});

		let announceParseCalls = 0;
		const announceDecoded = [];
		clientModule.registerWireCodec('__throw_parse:', {
			capability: 'throw.parse:1',
			sink: true,
			parseTopic() {
				announceParseCalls++;
				throw new Error('bad topic metadata');
			},
			decode(payload, _state, _schemaVersion, seq, topic, parsedTopic) {
				announceDecoded.push({ seq, topic, parsedTopic, byte: payload[0] });
			}
		});

		clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		// Announce id 41 on the old topic, then re-announce id 41 on a topic whose parseTopic throws.
		mock.deliver(JSON.stringify({ type: 'wire-id', topic: '__throw_old:room-1', id: 41 }));
		mock.deliver(binaryBuffer(1, 41, 1, new Uint8Array([0x01])));
		expect(oldDecoded).toEqual([{ seq: 1, topic: '__throw_old:room-1', byte: 0x01 }]);

		mock.deliver(JSON.stringify({ type: 'wire-id', topic: '__throw_parse:bad', id: 41 }));
		expect(announceParseCalls).toBe(1);

		// Subsequent frames must route to the new topic (replacing the stale mapping),
		// pass parsedTopic === undefined, and never re-call the throwing parseTopic.
		mock.deliver(binaryBuffer(1, 41, 2, new Uint8Array([0x02])));
		mock.deliver(binaryBuffer(1, 41, 3, new Uint8Array([0x03])));
		expect(oldDecoded).toHaveLength(1);
		expect(announceParseCalls).toBe(1);
		expect(announceDecoded).toEqual([
			{ seq: 2, topic: '__throw_parse:bad', parsedTopic: undefined, byte: 0x02 },
			{ seq: 3, topic: '__throw_parse:bad', parsedTopic: undefined, byte: 0x03 }
		]);

		// Lazy refresh path: wire-id announced before codec exists, then codec with throwing parseTopic registered.
		mock.deliver(JSON.stringify({ type: 'wire-id', topic: '__throw_late:bad', id: 42 }));

		let lazyParseCalls = 0;
		const lazyDecoded = [];
		clientModule.registerWireCodec('__throw_late:', {
			capability: 'throw.late:1',
			sink: true,
			parseTopic() {
				lazyParseCalls++;
				throw new Error('bad lazy topic');
			},
			decode(payload, _state, _schemaVersion, seq, topic, parsedTopic) {
				lazyDecoded.push({ seq, topic, parsedTopic, byte: payload[0] });
			}
		});

		expect(lazyParseCalls).toBe(0);
		mock.deliver(binaryBuffer(1, 42, 1, new Uint8Array([0x10])));
		mock.deliver(binaryBuffer(1, 42, 2, new Uint8Array([0x11])));
		mock.deliver(binaryBuffer(1, 42, 3, new Uint8Array([0x12])));

		expect(lazyParseCalls).toBe(1);
		expect(lazyDecoded).toEqual([
			{ seq: 1, topic: '__throw_late:bad', parsedTopic: undefined, byte: 0x10 },
			{ seq: 2, topic: '__throw_late:bad', parsedTopic: undefined, byte: 0x11 },
			{ seq: 3, topic: '__throw_late:bad', parsedTopic: undefined, byte: 0x12 }
		]);
	});
});

describe('eventsStore lazy subscription and eventStores fast path', () => {
	beforeEach(() => {
		try { clientModule.connect().close(); } catch { /* none */ }
		MockWebSocket._last = null;
	});

	it('delivers latestEvent synchronously to late subscribers, stops while unsubscribed, and resumes with newest', async () => {
		const conn = clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		// Dispatch with 0 subscribers to connection.events.
		mock.deliver(JSON.stringify({ topic: 'feed', event: 'msg', data: 'first', seq: 1 }));
		mock.deliver(JSON.stringify({ topic: 'feed', event: 'msg', data: 'second', seq: 2 }));

		// First subscriber arrives late and receives the latest event synchronously.
		const seenA = [];
		const unsubA = conn.events.subscribe((v) => seenA.push(v));
		expect(seenA).toEqual([{ topic: 'feed', event: 'msg', data: 'second', seq: 2 }]);

		// Live events flow while subscribed.
		mock.deliver(JSON.stringify({ topic: 'feed', event: 'msg', data: 'third', seq: 3 }));
		expect(seenA).toEqual([
			{ topic: 'feed', event: 'msg', data: 'second', seq: 2 },
			{ topic: 'feed', event: 'msg', data: 'third', seq: 3 }
		]);

		// Unsubscribe stops store updates.
		unsubA();
		mock.deliver(JSON.stringify({ topic: 'feed', event: 'msg', data: 'while-idle-1', seq: 4 }));
		mock.deliver(JSON.stringify({ topic: 'feed', event: 'msg', data: 'while-idle-2', seq: 5 }));
		expect(seenA).toHaveLength(2);

		// Re-subscribing receives the newest event synchronously (not stale 'third' or null).
		const seenB = [];
		const unsubB = conn.events.subscribe((v) => seenB.push(v));
		expect(seenB).toEqual([{ topic: 'feed', event: 'msg', data: 'while-idle-2', seq: 5 }]);

		mock.deliver(JSON.stringify({ topic: 'feed', event: 'msg', data: 'after-resub', seq: 6 }));
		expect(seenB).toEqual([
			{ topic: 'feed', event: 'msg', data: 'while-idle-2', seq: 5 },
			{ topic: 'feed', event: 'msg', data: 'after-resub', seq: 6 }
		]);

		unsubB();
	});

	it('delivers on(topic, event) when subscribed and cleanly skips when released back to zero', async () => {
		const conn = clientModule.connect({ path: '/ws' });
		await flush();
		const mock = MockWebSocket._last;

		// Dispatch with eventStores.size === 0 (no event-filtered stores registered).
		const topicSeen = [];
		const unsubTopic = conn.on('orders').subscribe((v) => { if (v) topicSeen.push(v); });
		mock.deliver(JSON.stringify({ topic: 'orders', event: 'created', data: { id: 1 } }));
		expect(topicSeen).toEqual([{ topic: 'orders', event: 'created', data: { id: 1 } }]);

		// Subscribe to filtered topic+event store -> eventStores.size > 0.
		const createdSeen = [];
		const unsubEvent = clientModule.on('orders', 'created').subscribe((v) => { if (v) createdSeen.push(v); });
		mock.deliver(JSON.stringify({ topic: 'orders', event: 'updated', data: { id: 1 } }));
		mock.deliver(JSON.stringify({ topic: 'orders', event: 'created', data: { id: 2 } }));
		expect(createdSeen).toEqual([{ data: { id: 2 } }]);

		// Source-gap notice flag is preserved on filtered event stores too.
		const gapSeen = [];
		const unsubGap = clientModule.on('orders', '__realtime.gap').subscribe((v) => { if (v) gapSeen.push(v); });
		mock.deliver(JSON.stringify({ topic: 'orders', event: '__realtime.gap', data: { source: 'db' } }));
		expect(gapSeen).toEqual([{ data: { source: 'db' }, sourceGap: true }]);

		// Release all filtered event stores and topic store so eventStores returns to size 0.
		unsubEvent();
		unsubGap();
		unsubTopic();

		// Subsequent dispatches must not throw or deliver to released filtered stores.
		expect(() => {
			mock.deliver(JSON.stringify({ topic: 'orders', event: 'created', data: { id: 3 } }));
		}).not.toThrow();
		expect(createdSeen).toEqual([{ data: { id: 2 } }]);
	});
});
