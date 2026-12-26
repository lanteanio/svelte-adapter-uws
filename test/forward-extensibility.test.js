// Forward-extensibility reservations:
// - optional `wire-id.cap` capability-based binary dispatch
// - optional `welcome.maxPayloadLength` and `welcome.caps`
// - relaxed `liveness:1` with additive fields
// - optional `resume`/`resumed.ref` correlation and WebTransport recovery ledger

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { buildBinaryFrame, buildBinaryGenerationFrame, wireIdAnnounce } from '../src/runtime/wire.js';
import { WIRE_REVISION } from '../src/runtime/utils/wire-revision.js';
import { encodeValue } from '../src/runtime/wire-value.js';
import { isLivenessProbe, LIVENESS_CAP } from '../src/runtime/handler/liveness.js';
import { resumedFrame } from '../src/runtime/utils/resume-authorization.js';
import { attachCursorWorker } from '../src/plugins/cursor/cursor-worker.js';
import { encodeCursor, CURSOR_SCHEMA_VERSION } from '../src/plugins/cursor/codec.js';
import {
	createStreamRecordReader,
	encodeStreamMessage,
	MAX_EXPRESSIBLE_STREAM_MESSAGE_BYTES,
	MAX_STREAM_MESSAGE_BYTES,
	MIN_STREAM_MESSAGE_BYTES,
	STREAM_ERROR,
	StreamRecordError
} from '../src/client-stream-records.js';
import { createRecoveryLedger, openReliableStream } from '../src/client-webtransport-socket.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

function binaryBuffer(schemaVersion, topicId, seq, payload) {
	const frame = buildBinaryFrame(schemaVersion, topicId, seq, payload);
	return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
}

describe('wireIdAnnounce optional cap', () => {
	it('omits cap for 2-arg and empty/undefined cap calls, emits cap when non-empty string', () => {
		expect(wireIdAnnounce('room:1', 7)).toBe('{"type":"wire-id","topic":"room:1","id":7}');
		expect(wireIdAnnounce('room:1', 7, undefined)).toBe('{"type":"wire-id","topic":"room:1","id":7}');
		expect(wireIdAnnounce('room:1', 7, '')).toBe('{"type":"wire-id","topic":"room:1","id":7}');
		expect(wireIdAnnounce('room:1', 7, 'game.fanout:1')).toBe('{"type":"wire-id","topic":"room:1","id":7,"cap":"game.fanout:1"}');
		expect(JSON.parse(wireIdAnnounce('room:1', 4294967297, 'custom.codec:2'))).toEqual({
			type: 'wire-id',
			topic: 'room:1',
			id: 4294967297,
			cap: 'custom.codec:2'
		});
	});
});

describe('resumedFrame and isLivenessProbe unit helpers', () => {
	it('resumedFrame echoes valid string or safe-integer ref and omits otherwise', () => {
		expect(resumedFrame()).toBe('{"type":"resumed"}');
		expect(resumedFrame(undefined)).toBe('{"type":"resumed"}');
		expect(resumedFrame(0)).toBe('{"type":"resumed","ref":0}');
		expect(resumedFrame(-1)).toBe('{"type":"resumed","ref":-1}');
		expect(resumedFrame(42)).toBe('{"type":"resumed","ref":42}');
		expect(resumedFrame('')).toBe('{"type":"resumed","ref":""}');
		expect(resumedFrame('corr-7')).toBe('{"type":"resumed","ref":"corr-7"}');
		expect(resumedFrame(null)).toBe('{"type":"resumed"}');
		expect(resumedFrame(true)).toBe('{"type":"resumed"}');
		expect(resumedFrame(1.5)).toBe('{"type":"resumed"}');
		expect(resumedFrame(Number.NaN)).toBe('{"type":"resumed"}');
		expect(resumedFrame(Number.MAX_SAFE_INTEGER + 1)).toBe('{"type":"resumed"}');
		expect(resumedFrame({})).toBe('{"type":"resumed"}');
	});

	it('isLivenessProbe accepts any control-prefixed frame size when liveness:1 is negotiated', () => {
		const negotiated = new Set([LIVENESS_CAP]);
		const other = new Set(['batch']);
		expect(isLivenessProbe({ byteLength: 19 }, negotiated)).toBe(true);
		expect(isLivenessProbe({ byteLength: 64 }, negotiated)).toBe(true);
		expect(isLivenessProbe({ byteLength: 19 }, other)).toBe(false);
		expect(isLivenessProbe({ byteLength: 19 }, undefined)).toBe(false);
	});
});

describe('client wire-id.cap dispatch and welcome metadata', () => {
	let prevWebSocket;
	let prevWindow;
	let prevDocument;

	class MockWebSocket {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
		static instances = [];
		constructor(url) {
			this.url = url;
			this.readyState = MockWebSocket.CONNECTING;
			this.binaryType = 'blob';
			this.sent = [];
			MockWebSocket.instances.push(this);
			queueMicrotask(() => {
				if (this.readyState === MockWebSocket.CONNECTING) {
					this.readyState = MockWebSocket.OPEN;
					this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
				}
			});
		}
		send(data) { this.sent.push(data); }
		close(code = 1000, reason = '') {
			this.readyState = MockWebSocket.CLOSED;
			this.onclose?.({ code, reason });
		}
		deliver(data) { this.onmessage?.({ data }); }
	}

	const flush = () => new Promise((r) => setTimeout(r, 0));

	beforeEach(() => {
		prevWebSocket = globalThis.WebSocket;
		prevWindow = globalThis.window;
		prevDocument = globalThis.document;
		MockWebSocket.instances = [];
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
	});

	afterEach(async () => {
		const clientModule = await import('../src/client.js');
		try { clientModule.connect().close(); } catch { /* none */ }
		if (prevWebSocket === undefined) delete globalThis.WebSocket;
		else globalThis.WebSocket = prevWebSocket;
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
		if (prevDocument === undefined) delete globalThis.document;
		else globalThis.document = prevDocument;
	});

	it('routes explicit wire-id.cap by capability, drops unknown caps, and routes game.fanout:1 directly', async () => {
		const clientModule = await import('../src/client.js');
		const codecSeen = [];
		let parseCalls = 0;

		clientModule.registerWireCodec('__fe_explicit:', {
			capability: 'fe.explicit:1',
			capabilities: ['fe.explicit:1', 'fe.explicit:2'],
			parseTopic(topic) {
				parseCalls++;
				return { parsed: topic };
			},
			decode(payload, _state, schemaVersion, seq, topic, parsedTopic) {
				codecSeen.push({ schemaVersion, seq, topic, parsedTopic, byte: payload[0] });
				return { event: 'decoded', data: payload[0] };
			}
		});

		const conn = clientModule.connect({ url: 'ws://localhost:5173/ws' });
		await flush();
		const sock = MockWebSocket.instances.at(-1);

		const gameEvents = [];
		const explicitEvents = [];
		const unknownEvents = [];
		const unsub1 = conn.on('__fe_explicit:room-game').subscribe((e) => { if (e) gameEvents.push(e); });
		const unsub2 = conn.on('plain-topic-explicit').subscribe((e) => { if (e) explicitEvents.push(e); });
		const unsub3 = conn.on('plain-topic-unknown').subscribe((e) => { if (e) unknownEvents.push(e); });

		// 1. Explicit cap 'game.fanout:1' bypasses prefix codec and decodes as compact game fan-out.
		sock.deliver(wireIdAnnounce('__fe_explicit:room-game', 101, 'game.fanout:1'));
		const gameFrame = buildBinaryGenerationFrame(1, 101, 1, 1, encodeValue(['move', { x: 3 }]));
		sock.deliver(gameFrame.buffer.slice(gameFrame.byteOffset, gameFrame.byteOffset + gameFrame.byteLength));
		expect(gameEvents).toEqual([{ topic: '__fe_explicit:room-game', event: 'move', data: { x: 3 }, seq: 1, epoch: 1 }]);
		expect(codecSeen).toHaveLength(0);

		// 2. Explicit cap matching secondary capabilities token routes to codec even without matching prefix.
		sock.deliver(wireIdAnnounce('plain-topic-explicit', 102, 'fe.explicit:2'));
		sock.deliver(binaryBuffer(2, 102, 5, new Uint8Array([99])));
		expect(parseCalls).toBe(1);
		expect(codecSeen).toEqual([{ schemaVersion: 2, seq: 5, topic: 'plain-topic-explicit', parsedTopic: { parsed: 'plain-topic-explicit' }, byte: 99 }]);
		expect(explicitEvents).toEqual([{ topic: 'plain-topic-explicit', event: 'decoded', data: 99, seq: 5 }]);

		// 3. Unknown explicit cap MUST drop frames and NEVER fall back to game.fanout:1.
		sock.deliver(wireIdAnnounce('plain-topic-unknown', 103, 'fe.unregistered:9'));
		sock.deliver(binaryBuffer(0, 103, 1, encodeValue(['should-drop', { bad: true }])));
		expect(unknownEvents).toEqual([]);

		// 4. Late registration of the previously-unknown cap invalidates cache and decodes subsequent frames.
		clientModule.registerWireCodec('__fe_late:', {
			capability: 'fe.unregistered:9',
			decode(payload) {
				return { event: 'late-ok', data: payload[0] };
			}
		});
		sock.deliver(binaryBuffer(1, 103, 2, new Uint8Array([77])));
		expect(unknownEvents).toEqual([{ topic: 'plain-topic-unknown', event: 'late-ok', data: 77, seq: 2 }]);

		// 5. Multi-prefix tie-break for wireCodecForCap: prefers longest matching prefix, falls back to first match.
		const multiEvents = [];
		clientModule.registerWireCodec('__fe_multi:', {
			capability: 'fe.multi:1',
			decode(payload) { return { event: 'short-prefix', data: payload[0] }; }
		});
		clientModule.registerWireCodec('__fe_multi:sub:', {
			capability: 'fe.multi:1',
			decode(payload) { return { event: 'long-prefix', data: payload[0] }; }
		});
		const unsub4 = conn.on('__fe_multi:sub:item').subscribe((e) => { if (e) multiEvents.push(e); });
		const unsub5 = conn.on('__fe_multi:other').subscribe((e) => { if (e) multiEvents.push(e); });
		const unsub6 = conn.on('unrelated-multi').subscribe((e) => { if (e) multiEvents.push(e); });

		sock.deliver(wireIdAnnounce('__fe_multi:sub:item', 104, 'fe.multi:1'));
		sock.deliver(wireIdAnnounce('__fe_multi:other', 105, 'fe.multi:1'));
		sock.deliver(wireIdAnnounce('unrelated-multi', 106, 'fe.multi:1'));
		sock.deliver(binaryBuffer(1, 104, 1, new Uint8Array([1])));
		sock.deliver(binaryBuffer(1, 105, 1, new Uint8Array([2])));
		sock.deliver(binaryBuffer(1, 106, 1, new Uint8Array([3])));
		expect(multiEvents).toEqual([
			{ topic: '__fe_multi:sub:item', event: 'long-prefix', data: 1, seq: 1 },
			{ topic: '__fe_multi:other', event: 'short-prefix', data: 2, seq: 1 },
			{ topic: 'unrelated-multi', event: 'short-prefix', data: 3, seq: 1 }
		]);

		unsub1();
		unsub2();
		unsub3();
		unsub4();
		unsub5();
		unsub6();
	});

	it('exposes welcome.maxPayloadLength and welcome.serverCaps, resets on disconnect, and keeps 1 MiB inbound DoS cap', async () => {
		const clientModule = await import('../src/client.js');
		const conn = clientModule.connect({ url: 'ws://localhost:5173/ws', reconnectInterval: 20 });
		await flush();
		const sock1 = MockWebSocket.instances.at(-1);

		expect(conn.maxPayloadLength).toBeNull();
		expect(conn.serverCaps).toBeNull();

		sock1.deliver(JSON.stringify({
			type: 'welcome',
			sessionId: 'sess-1',
			maxPayloadLength: 4_194_304,
			caps: ['liveness:1', '', 123, 'custom.cap:1']
		}));
		expect(conn.maxPayloadLength).toBe(4_194_304);
		expect(conn.serverCaps).toEqual(['liveness:1', 'custom.cap:1']);
		expect(Object.isFrozen(conn.serverCaps)).toBe(true);

		// Browser 1 MiB inbound DoS guard MUST NOT be raised by welcome.maxPayloadLength.
		const received = [];
		const unsub = conn.on('big-topic').subscribe((e) => { if (e) received.push(e); });
		const oversizedText = JSON.stringify({ topic: 'big-topic', event: 'blob', data: 'a'.repeat(1_048_600) });
		sock1.deliver(oversizedText);
		expect(received).toEqual([]);

		// Invalid welcome fields normalize to null.
		sock1.deliver(JSON.stringify({ type: 'welcome', sessionId: 'sess-1b', maxPayloadLength: 0, caps: 'bad' }));
		expect(conn.maxPayloadLength).toBeNull();
		expect(conn.serverCaps).toBeNull();

		// Re-populate then verify reset on simulateOffline / close.
		sock1.deliver(JSON.stringify({ type: 'welcome', sessionId: 'sess-1c', maxPayloadLength: 65536, caps: ['a:1'] }));
		expect(conn.maxPayloadLength).toBe(65536);
		expect(conn.serverCaps).toEqual(['a:1']);

		// An application message of that type has no session id and changes nothing.
		sock1.deliver(JSON.stringify({ type: 'welcome', name: 'Ada' }));
		expect(conn.maxPayloadLength).toBe(65536);
		expect(conn.serverCaps).toEqual(['a:1']);

		conn.simulateOffline();
		expect(conn.maxPayloadLength).toBeNull();
		expect(conn.serverCaps).toBeNull();

		conn.resumeOnline();
		await flush();
		const sock2 = MockWebSocket.instances.at(-1);
		expect(sock2).not.toBe(sock1);
		expect(conn.maxPayloadLength).toBeNull();
		expect(conn.serverCaps).toBeNull();

		sock2.deliver(JSON.stringify({ type: 'welcome', sessionId: 'sess-2', maxPayloadLength: 131072, caps: [] }));
		expect(conn.maxPayloadLength).toBe(131072);
		expect(conn.serverCaps).toEqual([]);

		sock2.close(1006, 'drop');
		expect(conn.maxPayloadLength).toBeNull();
		expect(conn.serverCaps).toBeNull();

		unsub();
	});
});

describe('cursor-worker ignores non-cursor wire-id.cap', () => {
	let prevWebSocket;
	let sockets;

	class WorkerMockSocket {
		constructor(url, protocols) {
			this.url = url;
			this.protocols = protocols;
			this.readyState = 0;
			this.sent = [];
			this.onopen = null;
			this.onmessage = null;
			this.onclose = null;
			this.onerror = null;
			sockets.push(this);
		}
		send(s) { this.sent.push(s); }
		close() { this.readyState = 3; this.onclose?.({}); }
		open() {
			this.readyState = 1;
			this.onopen?.();
			this.message(JSON.stringify({ type: 'welcome', sessionId: 'cursor', wireRevision: WIRE_REVISION }));
		}
		message(data) { this.onmessage?.({ data }); }
	}

	beforeEach(() => {
		vi.useFakeTimers();
		sockets = [];
		prevWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = /** @type {any} */ (WorkerMockSocket);
	});

	afterEach(() => {
		vi.useRealTimers();
		if (prevWebSocket === undefined) delete globalThis.WebSocket;
		else globalThis.WebSocket = prevWebSocket;
	});

	it('drops non-cursor cap wire-ids and still decodes cursor.protocol:* bindings', () => {
		const scope = { posted: [], postMessage(msg) { this.posted.push(msg); }, onmessage: null };
		const ctx = {
			clearRect() {}, beginPath() {}, arc() {}, fill() {}, drawImage() {},
			fillStyle: '', globalCompositeOperation: 'source-over'
		};
		const canvas = { width: 0, height: 0, getContext: (t) => (t === '2d' ? ctx : null) };
		const ctrl = attachCursorWorker(scope);
		ctrl.handleMessage({
			type: 'init',
			topic: 'board',
			url: 'ws://test/ws',
			canvas,
			gpu: 'canvas2d',
			devicePixelRatio: 1
		});
		const sock = sockets.at(-1);
		sock.open();
		sock.message(JSON.stringify({ topic: '__cursor:board', event: 'catalog', data: [{ key: 'u1', user: { name: 'Ada' } }] }));

		// Non-cursor cap for the same topic name must NOT be mapped.
		sock.message(wireIdAnnounce('__cursor:board', 5, 'game.fanout:1'));
		expect(ctrl._wireIds.has(5)).toBe(false);
		const updatePayload = encodeCursor('update', { key: 'u1', data: { x: 10, y: 20 } }, null, CURSOR_SCHEMA_VERSION);
		sock.message(binaryBuffer(CURSOR_SCHEMA_VERSION, 5, 0, updatePayload));
		expect(ctrl._state.positionMap.get('u1')).toBeUndefined();

		// Cursor cap IS mapped and decoded.
		sock.message(wireIdAnnounce('__cursor:board', 6, 'cursor.protocol:2'));
		expect(ctrl._wireIds.get(6)).toBe('__cursor:board');
		sock.message(binaryBuffer(CURSOR_SCHEMA_VERSION, 6, 0, updatePayload));
		expect(ctrl._state.positionMap.get('u1')).toEqual({ x: 10, y: 20 });

		// Re-announcing an existing id with a non-cursor cap deletes the stale mapping.
		sock.message(wireIdAnnounce('__cursor:board', 6, 'smooth.protocol:1'));
		expect(ctrl._wireIds.has(6)).toBe(false);

		ctrl.handleMessage({ type: 'destroy' });
	});
});

describe('WebTransport recovery ledger and welcome.maxPayloadLength clamping', () => {
	it('correlates keyed resume(ref)/resumed(ref) separately from unkeyed and handles legacy fallback conservatively', () => {
		const ledger = createRecoveryLedger();

		// Keyed out-of-order answers settle only the matching ref.
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { a: 1 }, ref: 1 });
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { b: 2 }, ref: 'r-2' });
		ledger.received({ type: 'resumed', ref: 'r-2' });
		expect([...ledger.unanswered()]).toEqual(['a']);
		ledger.received({ type: 'resumed', ref: 1 });
		expect([...ledger.unanswered()]).toEqual([]);

		// Mixed unkeyed + keyed: unkeyed resumed settles unkeyed first, leaving keyed intact.
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { u: 3 } });
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { k: 4 }, ref: 10 });
		ledger.received({ type: 'resumed' });
		expect([...ledger.unanswered()]).toEqual(['k']);

		// Conservative 1-entry legacy fallback: unkeyed resumed settles sole keyed resume.
		ledger.received({ type: 'resumed' });
		expect([...ledger.unanswered()]).toEqual([]);

		// Conservative multi-entry legacy fallback: 1 unkeyed resumed for 2 keyed resumes keeps BOTH unanswered;
		// the 2nd unkeyed resumed clears both.
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { m1: 1 }, ref: 21 });
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { m2: 2 }, ref: 22 });
		ledger.received({ type: 'resumed' });
		expect([...ledger.unanswered()].sort()).toEqual(['m1', 'm2']);
		ledger.received({ type: 'resumed' });
		expect([...ledger.unanswered()]).toEqual([]);

		// Duplicate in-flight ref: first resumed('dup') settles only the first entry, leaving the second unanswered.
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { d1: 1 }, ref: 'dup' });
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { d2: 2 }, ref: 'dup' });
		ledger.received({ type: 'resumed', ref: 'dup' });
		expect([...ledger.unanswered()]).toEqual(['d2']);

		// Spurious resumed('unknown') leaves outstanding keyed entry untouched.
		ledger.received({ type: 'resumed', ref: 'unknown' });
		expect([...ledger.unanswered()]).toEqual(['d2']);

		ledger.received({ type: 'resumed', ref: 'dup' });
		expect([...ledger.unanswered()]).toEqual([]);

		// Extra unkeyed resumed on an empty ledger is a harmless no-op.
		ledger.received({ type: 'resumed' });
		expect([...ledger.unanswered()]).toEqual([]);
		ledger.sent({ type: 'resume', sessionId: 's', lastSeenSeqs: { after: 1 } });
		expect([...ledger.unanswered()]).toEqual(['after']);
		ledger.received({ type: 'resumed' });
		expect([...ledger.unanswered()]).toEqual([]);
	});

	it('clamps outbound sendMessageLimit from welcome.maxPayloadLength, scales pendingByteLimit, and preserves 1 MiB inbound cap', async () => {
		class FakeStreamError extends Error {
			constructor(message, { streamErrorCode } = {}) {
				super(message);
				this.streamErrorCode = streamErrorCode ?? null;
			}
		}

		class FakeTransport {
			static last = null;
			constructor() {
				this.ready = Promise.resolve();
				this.closed = new Promise((r) => { this.endSession = r; });
				this.sent = [];
				this.resets = [];
				this.incomingBidirectionalStreams = new ReadableStream({ start: (c) => { this.inBidi = c; } });
				this.incomingUnidirectionalStreams = new ReadableStream({ start: (c) => { this.inUni = c; } });
				const readable = new ReadableStream({ start: (c) => { this.input = c; } });
				const writable = new WritableStream({
					write: (bytes) => { this.sent.push(bytes); },
					abort: (err) => { this.resets.push(err.streamErrorCode); }
				});
				this.stream = { readable, writable };
				FakeTransport.last = this;
			}
			async createBidirectionalStream() { return this.stream; }
			close() {
				try { this.inBidi.close(); } catch {}
				try { this.inUni.close(); } catch {}
				this.endSession();
			}
			push(frame, maxBytes = MAX_EXPRESSIBLE_STREAM_MESSAGE_BYTES) {
				const raw = typeof frame === 'string' || ArrayBuffer.isView(frame) ? frame : JSON.stringify(frame);
				this.input.enqueue(encodeStreamMessage(raw, maxBytes).record);
			}
		}

		const prevWT = globalThis.WebTransport;
		const prevErr = globalThis.WebTransportError;
		globalThis.WebTransport = /** @type {any} */ (FakeTransport);
		globalThis.WebTransportError = /** @type {any} */ (FakeStreamError);

		try {
			// 1. Lowered limit below floor clamps to 125 bytes.
			const s1 = openReliableStream('https://example.test/ws', () => '{"type":"hello"}');
			let opened1 = false;
			s1.onopen = () => { opened1 = true; };
			await pause(10);
			const t1 = FakeTransport.last;
			t1.push({ type: 'welcome', sessionId: 'wt-1', maxPayloadLength: 10 });
			await waitFor(() => opened1, 's1 open');
			expect(s1.send(new Uint8Array(MIN_STREAM_MESSAGE_BYTES))).toBe(true);
			expect(s1.send(new Uint8Array(MIN_STREAM_MESSAGE_BYTES + 1))).toBe(false);
			await pause(10);
			expect(t1.resets).toContain(STREAM_ERROR.RECORD_TOO_LARGE);

			// 2. Raised limit scales outbound sendMessageLimit & pendingByteLimit while keeping inbound capped at 1 MiB.
			const s2 = openReliableStream('https://example.test/ws', () => '{"type":"hello"}');
			let opened2 = false;
			s2.onopen = () => { opened2 = true; };
			await pause(10);
			const t2 = FakeTransport.last;
			t2.push({ type: 'welcome', sessionId: 'wt-2', maxPayloadLength: 2_000_000 });
			await waitFor(() => opened2, 's2 open');
			expect(s2.send(new Uint8Array(1_500_000))).toBe(true);
			expect(t2.resets).toEqual([]);

			// Inbound > 1 MiB STILL fails with RECORD_TOO_LARGE (browser DoS cap unchanged).
			t2.push(new Uint8Array(MAX_STREAM_MESSAGE_BYTES + 1), 2_000_000);
			await waitFor(() => t2.resets.includes(STREAM_ERROR.RECORD_TOO_LARGE), 's2 inbound cap');

			// 3. Keyed resume correlation on openReliableStream during RECORD_TOO_LARGE reset.
			const s3 = openReliableStream('https://example.test/ws', () => '{"type":"hello"}');
			let opened3 = false;
			const delivered3 = [];
			s3.onopen = () => { opened3 = true; };
			s3.onmessage = (ev) => delivered3.push(JSON.parse(ev.data));
			await pause(10);
			const t3 = FakeTransport.last;
			t3.push({ type: 'welcome', sessionId: 'wt-3' });
			await waitFor(() => opened3, 's3 open');
			s3.send(JSON.stringify({ type: 'resume', sessionId: 'prev', lastSeenSeqs: { keep: 1 }, ref: 1 }));
			s3.send(JSON.stringify({ type: 'resume', sessionId: 'prev', lastSeenSeqs: { done: 2 }, ref: 2 }));
			t3.push({ type: 'resumed', ref: 2 });
			await waitFor(() => delivered3.some((m) => m.type === 'resumed' && m.ref === 2), 'resumed ref 2');
			// Trigger RECORD_TOO_LARGE reset via oversized outbound send.
			expect(s3.send(new Uint8Array(MAX_STREAM_MESSAGE_BYTES + 1))).toBe(false);
			await waitFor(() => delivered3.some((m) => m.topic === '__replay:keep' && m.event === 'truncated'), 'keep truncated');
			expect(delivered3.some((m) => m.topic === '__replay:done' && m.event === 'truncated')).toBe(false);

			// 4. Stream record encoder respects explicit maxBytes up to MAX_EXPRESSIBLE_STREAM_MESSAGE_BYTES.
			expect(() => encodeStreamMessage(new Uint8Array(200), 199)).toThrow(StreamRecordError);
			const reader = createStreamRecordReader(() => {}, () => {});
			const over1MiB = encodeStreamMessage(new Uint8Array(MAX_STREAM_MESSAGE_BYTES + 1), MAX_STREAM_MESSAGE_BYTES + 1).record;
			expect(() => reader.read(over1MiB)).toThrow(StreamRecordError);
			expect(MAX_EXPRESSIBLE_STREAM_MESSAGE_BYTES).toBe(34_359_738_367);
		} finally {
			if (prevWT === undefined) delete globalThis.WebTransport;
			else globalThis.WebTransport = prevWT;
			if (prevErr === undefined) delete globalThis.WebTransportError;
			else globalThis.WebTransportError = prevErr;
		}
	});
});

async function rawWsClient(wsUrl, wsOptions) {
	const ws = new WebSocket(wsUrl, wsOptions);
	const frames = [];
	ws.on('message', (raw) => {
		try { frames.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
	});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return {
		frames,
		send: (msg) => ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)),
		close: () => new Promise((resolve) => {
			if (ws.readyState === WebSocket.CLOSED) return resolve(undefined);
			ws.once('close', resolve);
			ws.terminate();
		})
	};
}

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('three-surface forward-extensibility parity on ' + surface, () => {
		let server;
		let expectedMaxPayload;
		const handler = {
			resume() {}
		};

		beforeAll(async () => {
			if (surface === 'built') {
				server = await startRealRuntime();
				expectedMaxPayload = 1048576;
			} else if (surface === 'vite') {
				expectedMaxPayload = 262144;
				const dev = await bootViteDev({ handler, pluginOptions: { maxPayloadLength: expectedMaxPayload } });
				server = {
					wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws',
					wsOptions: { origin: 'http://127.0.0.1:' + dev.port },
					stop: () => dev.close()
				};
			} else {
				expectedMaxPayload = 524288;
				const { createTestServer } = await import('../src/testing.js');
				const test = await createTestServer({ handler, maxPayloadLength: expectedMaxPayload });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
			}
		}, 400000);

		afterAll(async () => { await server?.stop(); });

		it('emits welcome.maxPayloadLength, echoes resume.ref on resumed, and answers additive liveness', async () => {
			const c = await rawWsClient(server.wsUrl, server.wsOptions);
			try {
				await waitFor(() => c.frames.some((f) => f.type === 'welcome'), 'welcome');
				const welcome = c.frames.find((f) => f.type === 'welcome');
				expect(welcome.maxPayloadLength).toBe(expectedMaxPayload);

				// Unkeyed resume -> unkeyed resumed (no ref property).
				c.send({ type: 'resume', sessionId: welcome.sessionId, lastSeenSeqs: {} });
				await waitFor(() => c.frames.some((f) => f.type === 'resumed'), 'unkeyed resumed');
				const unkeyed = c.frames.find((f) => f.type === 'resumed');
				expect(unkeyed).toEqual({ type: 'resumed' });
				expect('ref' in unkeyed).toBe(false);

				// Integer-keyed resume -> echoed integer ref.
				c.send({ type: 'resume', sessionId: welcome.sessionId, lastSeenSeqs: {}, ref: 7 });
				await waitFor(() => c.frames.some((f) => f.type === 'resumed' && f.ref === 7), 'int ref resumed');

				// String-keyed resume -> echoed string ref.
				c.send({ type: 'resume', sessionId: welcome.sessionId, lastSeenSeqs: {}, ref: 'corr-1' });
				await waitFor(() => c.frames.some((f) => f.type === 'resumed' && f.ref === 'corr-1'), 'string ref resumed');

				// Invalid ref -> omitted on resumed.
				const beforeInvalid = c.frames.filter((f) => f.type === 'resumed').length;
				c.send({ type: 'resume', sessionId: welcome.sessionId, lastSeenSeqs: {}, ref: true });
				await waitFor(() => c.frames.filter((f) => f.type === 'resumed').length === beforeInvalid + 1, 'invalid ref resumed');
				expect(c.frames.filter((f) => f.type === 'resumed').at(-1)).toEqual({ type: 'resumed' });

				// Additive liveness probe accepted after hello with liveness:1.
				c.send({ type: 'hello', caps: ['liveness:1'] });
				await waitFor(() => c.frames.filter((f) => f.type === 'liveness').length === 1, 'liveness confirm');
				c.send({ type: 'liveness', t: 1720094400000, extra: 'ok' });
				await waitFor(() => c.frames.filter((f) => f.type === 'liveness').length === 2, 'additive liveness reply');
				expect(c.frames.filter((f) => f.type === 'liveness').at(-1)).toEqual({ type: 'liveness' });
			} finally {
				await c.close();
			}
		});
	});
}
