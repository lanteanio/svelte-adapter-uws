import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, registerWireCodec } from 'svelte-adapter-uws/client';
import { connectWebTransport } from 'svelte-adapter-uws/client/webtransport';
import { createStreamRecordReader, encodeStreamClose, encodeStreamMessage, MAX_PENDING_STREAM_RECORDS, MAX_STREAM_MESSAGE_BYTES, STREAM_ERROR, StreamRecordError } from '../src/client-stream-records.js';
import { openReliableStream } from '../src/client-webtransport-socket.js';

const vector = JSON.parse(readFileSync(new URL('../test-vectors/webtransport-stream.json', import.meta.url), 'utf8'));
const schema = JSON.parse(readFileSync(new URL('../protocol.schema.json', import.meta.url), 'utf8'))['x-webtransport'];
const { reliableStream, streamErrors } = schema;

function fromRecord(record) {
	const payload = Buffer.from(record.payloadHex, 'hex');
	return record.kind === 'text' ? payload.toString('utf8') : payload;
}

describe('reliable stream transcript', () => {
	it('uses the frozen schema limits and error registry', () => {
		expect(MAX_STREAM_MESSAGE_BYTES).toBe(reliableStream.maximumSenderMessageBytes);
		expect(MAX_STREAM_MESSAGE_BYTES).toBe(reliableStream.defaultReceiverMessageBytes);
		expect(MAX_PENDING_STREAM_RECORDS).toBe(reliableStream.minimumPendingRecords);
		expect(STREAM_ERROR).toEqual(streamErrors);
	});

	it.each(vector.validRecords)('accepts $reason', ({ recordHex, kind, reportsCode, decoded }) => {
		const message = vi.fn();
		const close = vi.fn();
		const reader = createStreamRecordReader(message, close);
		for (const byte of Buffer.from(recordHex, 'hex')) reader.read(Uint8Array.of(byte));
		reader.finish();
		if (kind === 'close') {
			expect(close.mock.calls).toEqual([[reportsCode, decoded?.reason ?? '']]);
			expect(message).not.toHaveBeenCalled();
			expect(Buffer.from(encodeStreamClose(decoded?.code, decoded?.reason)).toString('hex')).toBe(recordHex);
		} else {
			expect(message.mock.calls).toEqual([[new ArrayBuffer(0)]]);
			expect(close).not.toHaveBeenCalled();
		}
	});

	const invalid = [
		...vector.invalidPrefixes.map(({ hex, ...entry }) => ({ ...entry, recordHex: hex })),
		...vector.invalidRecords,
		{ recordHex: '81000061', check: 'non-canonical', reason: 'overlong length before valid text', error: 'PROTOCOL_ERROR' },
		{ recordHex: '030303e861', check: 'unknown-kind', reason: 'unknown kind before a valid close payload', error: 'PROTOCOL_ERROR' }
	];
	it.each(invalid)('refuses $reason with $error', ({ recordHex, check, error }) => {
		const reader = createStreamRecordReader(() => {}, () => {});
		let refusal;
		let atFin = false;
		try {
			for (const byte of Buffer.from(recordHex, 'hex')) reader.read(Uint8Array.of(byte));
			atFin = true;
			reader.finish();
		} catch (error) {
			refusal = error;
		}
		expect(atFin).toBe(check === 'fin-inside-record');
		expect(refusal).toBeInstanceOf(StreamRecordError);
		expect(refusal?.code).toBe(streamErrors[error]);
	});

	it('writes the frozen transcript and reads arbitrary fragmented records', () => {
		const wire = Buffer.from(vector.concatenatedHex, 'hex');
		const delivered = [];
		const closed = [];
		const reader = createStreamRecordReader((data) => {
			delivered.push(typeof data === 'string' ? data : Buffer.from(data));
		}, (code, reason) => closed.push([code, reason]));
		let cursor = 0;
		for (const length of vector.fragmentLengths) {
			reader.read(wire.subarray(cursor, cursor + length));
			cursor += length;
		}
		if (cursor < wire.byteLength) reader.read(wire.subarray(cursor));
		reader.finish();
		const records = vector.records.slice(0, -1);
		expect(delivered).toEqual(records.map(fromRecord));
		for (const record of records) {
			expect(Buffer.from(encodeStreamMessage(fromRecord(record)).record).toString('hex')).toBe(record.recordHex);
		}
		expect(closed).toHaveLength(1);
		expect(Buffer.from(encodeStreamClose(...closed[0])).toString('hex')).toBe(vector.records.at(-1).recordHex);
	});

	it('preserves UTF-8 bytes and clips the close reason on a code point boundary', () => {
		const messages = [];
		const closed = [];
		const reader = createStreamRecordReader((data) => messages.push(data), (code, reason) => closed.push([code, reason]));
		reader.read(encodeStreamMessage('\ufeffcaf\u00e9').record);
		reader.read(encodeStreamClose(4429, '\u00e9'.repeat(100)));
		reader.finish();
		expect(messages).toEqual(['\ufeffcaf\u00e9']);
		expect(closed).toEqual([[4429, '\u00e9'.repeat(61)]]);
	});
});

class TestStreamError extends Error {
	constructor(message, { streamErrorCode } = {}) {
		super(message);
		this.streamErrorCode = streamErrorCode ?? null;
	}
}

class DictionaryStreamError extends Error {
	constructor({ streamErrorCode } = {}) {
		super('');
		this.streamErrorCode = streamErrorCode ?? null;
	}
}

class TestTransport {
	static opened = [];
	static heldConnect = false;
	static heldWrites = false;
	/** The server hears of a stream only with its first data, as in Safari. */
	static announcedByData = false;

	constructor(url) {
		this.url = url;
		this.ready = new Promise((resolve) => { this.accept = resolve; });
		this.closed = new Promise((resolve) => { this.endSession = resolve; });
		this.openedStreams = 0;
		this.sessionCloses = 0;
		this.sent = [];
		this.closes = [];
		this.resets = [];
		this.stops = [];
		this.incomingBidirectionalStreams = new ReadableStream({ start: (controller) => { this.incomingBidi = controller; } });
		this.incomingUnidirectionalStreams = new ReadableStream({ start: (controller) => { this.incomingUni = controller; } });
		const read = createStreamRecordReader((data) => {
			this.sent.push(typeof data === 'string' ? JSON.parse(data) : new Uint8Array(data));
		}, (code, reason) => this.closes.push([code, reason]));
		const readable = new ReadableStream({
			start: (controller) => { this.input = controller; },
			cancel: (error) => { this.stops.push(error.streamErrorCode); }
		});
		const writable = new WritableStream({
			write: (bytes) => {
				read.read(bytes);
				if (TestTransport.announcedByData && !this.announced) {
					this.announced = true;
					this.welcome();
				}
				if (TestTransport.heldWrites) return new Promise((resolve) => { this.releaseWrite = resolve; });
			},
			abort: (error) => { this.resets.push(error.streamErrorCode); }
		});
		this.stream = { readable, writable };
		TestTransport.opened.push(this);
		if (!TestTransport.heldConnect) this.accept();
	}

	async createBidirectionalStream() {
		this.openedStreams++;
		return this.stream;
	}

	close() {
		this.sessionCloses++;
		this.incomingBidi.close();
		this.incomingUni.close();
		this.endSession();
	}

	push(data) {
		this.input.enqueue(encodeStreamMessage(typeof data === 'object' && !ArrayBuffer.isView(data) ? JSON.stringify(data) : data).record);
	}

	welcome() { this.push({ type: 'welcome', wireRevision: 1, sessionId: 'session' }); }
	resetByPeer(code) { this.input.error(new TestStreamError('', { streamErrorCode: code })); }
	loseSession() {
		this.endSession();
		this.input.error(new TestStreamError('Session ended'));
	}
}

describe('opt-in reliable connection', () => {
	let connection;
	const HTTPS = 'https://localhost/reliable';

	afterEach(() => {
		connection?.close();
		connection = undefined;
		for (const peer of TestTransport.opened) {
			try { peer.input.close(); } catch { /* already closed or reset */ }
		}
		TestTransport.heldConnect = TestTransport.heldWrites = TestTransport.announcedByData = false;
		TestTransport.opened.length = 0;
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	function setup() {
		vi.stubGlobal('WebTransport', TestTransport);
		vi.stubGlobal('WebTransportError', TestStreamError);
		vi.stubGlobal('WebSocket', undefined);
	}

	function observeStream() {
		const socket = openReliableStream(HTTPS, () => '{"type":"hello"}');
		socket.onopen = vi.fn();
		socket.onmessage = vi.fn();
		socket.onclose = vi.fn();
		return { socket, peer: TestTransport.opened[0] };
	}

	it('rejects late opt-in while a WebSocket is active and allows opt-in after close', () => {
		setup();
		const close = vi.fn();
		vi.stubGlobal('WebSocket', class {
			readyState = 0;
			close = close;
		});
		connection = connect({ url: 'wss://localhost/ws' });
		expect(() => connectWebTransport({ url: HTTPS })).toThrow(/close the existing WebSocket/i);
		expect(close).not.toHaveBeenCalled();
		expect(TestTransport.opened).toHaveLength(0);
		connection.close();
		connection = connectWebTransport({ url: HTTPS });
		expect(connectWebTransport({ url: HTTPS })).toBe(connection);
		expect(TestTransport.opened).toHaveLength(1);
	});

	it('brands the connection before synchronous URL provider reentry', async () => {
		setup();
		let nested;
		connection = connectWebTransport({
			resolveUrl() {
				nested = connectWebTransport({ url: HTTPS });
				return { status: 'ok', url: HTTPS };
			}
		});
		expect(nested).toBe(connection);
		expect(connection._url()).toBeNull();
		await expect.poll(() => TestTransport.opened.length).toBe(1);
		expect(TestTransport.opened[0].url).toBe(HTTPS + '?lantean-cap=lantean.reliable%3A1');
	});

	it('rejects WebSocket URLs returned by a reliable URL provider', async () => {
		setup();
		connection = connectWebTransport({ resolveUrl: () => 'wss://localhost/ws' });
		const failures = [];
		connection.failure.subscribe((value) => { if (value) failures.push(value); });
		await expect.poll(() => failures[0]?.diagnosticReason).toBe('invalid connection url');
		expect(TestTransport.opened).toHaveLength(0);
	});

	it('does not open or deliver application records before welcome', async () => {
		setup();
		const { socket, peer } = observeStream();
		peer.push({ topic: 'board', event: 'snapshot', data: [] });
		await new Promise(setImmediate);
		expect(socket.onopen).not.toHaveBeenCalled();
		expect(socket.onmessage).not.toHaveBeenCalled();
		expect(socket.readyState).toBe(0);
		peer.input.enqueue(encodeStreamClose(1008, 'policy'));
		peer.input.close();
		await expect.poll(() => socket.onclose.mock.calls).toEqual([[{ code: 1008, reason: 'policy' }]]);
		expect(peer.closes).toEqual([[1008, 'policy']]);
	});

	it('responds to a bare FIN with NO_ERROR and reports abnormal closure', async () => {
		setup();
		const { socket, peer } = observeStream();
		peer.welcome();
		await expect.poll(() => socket.readyState).toBe(1);
		peer.input.close();
		await expect.poll(() => peer.resets).toEqual([streamErrors.NO_ERROR]);
		expect(peer.stops).toEqual([]);
		expect(socket.onclose.mock.calls).toEqual([[{ code: reliableStream.closeRecord.laneEndedWithoutCloseReportsCode, reason: '' }]]);
	});

	it('reports abnormal closure if the session ends before a stream opens', async () => {
		setup();
		TestTransport.heldConnect = true;
		const { socket, peer } = observeStream();
		peer.loseSession();
		await expect.poll(() => socket.onclose.mock.calls).toEqual([[{ code: reliableStream.closeRecord.laneEndedWithoutCloseReportsCode, reason: '' }]]);
		peer.accept();
		await new Promise(setImmediate);
		expect(peer.openedStreams).toBe(0);
		expect(peer.resets).toEqual([]);
		expect(peer.stops).toEqual([]);
	});

	it('reports session loss in a partial record without resetting the stream', async () => {
		setup();
		const { socket, peer } = observeStream();
		peer.welcome();
		await expect.poll(() => socket.readyState).toBe(1);
		const record = encodeStreamMessage(JSON.stringify({ topic: 'board', event: 'snapshot', data: [] })).record;
		peer.input.enqueue(record.subarray(0, record.length - 1));
		await new Promise(setImmediate);
		peer.loseSession();
		await expect.poll(() => socket.onclose.mock.calls).toEqual([[{ code: reliableStream.closeRecord.laneEndedWithoutCloseReportsCode, reason: '' }]]);
		expect(socket.onmessage).toHaveBeenCalledOnce();
		expect(peer.resets).toEqual([]);
		expect(peer.stops).toEqual([]);
	});

	it('ignores data after a local close but reports the peer close it reads', async () => {
		setup();
		const { socket, peer } = observeStream();
		peer.welcome();
		await expect.poll(() => socket.readyState).toBe(1);
		socket.close(1000, 'leaving');
		await expect.poll(() => peer.closes).toEqual([[1000, 'leaving']]);
		peer.push({ topic: 'board', event: 'left', data: null });
		peer.input.enqueue(encodeStreamClose(1001, 'peer ended'));
		peer.input.close();
		await expect.poll(() => socket.onclose.mock.calls).toEqual([[{ code: 1001, reason: 'peer ended' }]]);
		expect(socket.onmessage).toHaveBeenCalledOnce();
	});

	it('keeps the session open only until the bounded wait for the peer expires', async () => {
		setup();
		vi.useFakeTimers();
		const { socket, peer } = observeStream();
		peer.welcome();
		await vi.advanceTimersByTimeAsync(0);
		expect(socket.readyState).toBe(1);
		socket.close(1000);
		await vi.advanceTimersByTimeAsync(4999);
		expect(peer.closes).toEqual([[1000, '']]);
		expect(peer.sessionCloses).toBe(0);
		expect(socket.onclose).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(peer.stops).toEqual([streamErrors.NO_ERROR]);
		expect(peer.resets).toEqual([]);
		expect(peer.sessionCloses).toBe(1);
		expect(socket.onclose.mock.calls).toEqual([[{ code: reliableStream.closeRecord.laneEndedWithoutCloseReportsCode, reason: '' }]]);
	});

	it('ends the lane with a close record when welcome does not come within ten seconds', async () => {
		setup();
		vi.useFakeTimers();
		const { socket, peer } = observeStream();
		peer.push({ topic: 'board', event: 'snapshot', data: [] });
		await vi.advanceTimersByTimeAsync(9999);
		expect(peer.closes).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(peer.closes).toEqual([[1002, 'welcome timeout']]);
		expect(peer.resets).toEqual([]);
		peer.welcome();
		await vi.advanceTimersByTimeAsync(0);
		expect(socket.onopen).not.toHaveBeenCalled();
		peer.input.enqueue(encodeStreamClose(1002));
		peer.input.close();
		await vi.advanceTimersByTimeAsync(0);
		expect(socket.onclose.mock.calls).toEqual([[{ code: 1002, reason: '' }]]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('dials again when a silent server ignores the close record too', async () => {
		setup();
		vi.useFakeTimers();
		connection = connectWebTransport({ url: HTTPS });
		await vi.advanceTimersByTimeAsync(10_000);
		const peer = TestTransport.opened[0];
		expect(peer.closes).toEqual([[1002, 'welcome timeout']]);
		await vi.advanceTimersByTimeAsync(5000);
		expect(peer.sessionCloses).toBe(1);
		await vi.advanceTimersByTimeAsync(5000);
		expect(TestTransport.opened).toHaveLength(2);
	});

	it('stays open long after a welcome that came late', async () => {
		setup();
		vi.useFakeTimers();
		const { socket, peer } = observeStream();
		await vi.advanceTimersByTimeAsync(9999);
		peer.welcome();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(socket.readyState).toBe(1);
		expect(peer.closes).toEqual([]);
	});

	it('opens when the server hears of the stream only with its first data', async () => {
		setup();
		TestTransport.announcedByData = true;
		connection = connectWebTransport({ url: HTTPS });
		const off = connection.on('board').subscribe(() => {});
		await expect.poll(() => TestTransport.opened[0].sent.map((frame) => frame.type)).toEqual(['hello', 'subscribe-batch']);
		off();
	});

	it('waits for CONNECT, says hello and waits for welcome, then shares the bundled client and preserves binary messages', async () => {
		setup();
		TestTransport.heldConnect = true;
		connection = connectWebTransport({ url: HTTPS + '?ticket=a%20b' });
		expect(connection._url()).toBeNull();
		const peer = TestTransport.opened[0];
		expect(peer.url).toBe(HTTPS + '?ticket=a%20b&lantean-cap=lantean.reliable%3A1');
		expect(peer.openedStreams).toBe(0);
		const seen = [];
		const off = connection.on('board').subscribe((event) => { if (event) seen.push(event); });
		try {
			peer.accept();
			await expect.poll(() => peer.sent.map((frame) => frame.type)).toEqual(['hello']);
			expect(peer.openedStreams).toBe(1);
			peer.welcome();
			await expect.poll(() => peer.sent.map((frame) => frame.type)).toEqual(['hello', 'subscribe-batch']);
			const refused = [];
			peer.incomingBidi.enqueue({
				readable: new ReadableStream({ cancel: (error) => { refused.push(error.streamErrorCode); } }),
				writable: new WritableStream({ abort: (error) => { refused.push(error.streamErrorCode); } })
			});
			peer.incomingUni.enqueue(new ReadableStream({ cancel: (error) => { refused.push(error.streamErrorCode); } }));
			await expect.poll(() => refused).toEqual(Array(3).fill(STREAM_ERROR.STREAM_LIMIT));
			expect(peer.sent[0]).toMatchObject({ type: 'hello' });
			// The WebSocket hello.
			expect(peer.sent[0].caps).toEqual(['batch', 'batch.hoist:1', 'lease', 'wire.ingress:1', 'game.fanout:1', 'relay.resync:1', 'liveness:1', 'hello.ok:1', 'wire.id.batch:1', 'wire.noseq:1']);
			peer.push({ topic: 'board', event: 'moved', data: [1, 2], seq: 1, epoch: 1 });
			await expect.poll(() => seen).toEqual([{ topic: 'board', event: 'moved', data: [1, 2], seq: 1, epoch: 1 }]);
			connection.send(new Uint8Array([9, 0, 7]).subarray(1));
			await expect.poll(() => peer.sent.at(-1)).toEqual(new Uint8Array([0, 7]));
			peer.input.enqueue(encodeStreamClose(4403, 'session_revoked'));
			peer.input.close();
			await expect.poll(() => peer.closes).toEqual([[4403, 'session_revoked']]);
			expect(TestTransport.opened).toHaveLength(1);
		} finally { off(); }
	});

	it('keeps a quiet lane whose server answers probes, and one where a large message arrives slowly', async () => {
		setup();
		vi.useFakeTimers();
		connection = connectWebTransport({ url: HTTPS, reconnectInterval: 5 });
		const events = [];
		const off = connection.on('board').subscribe((event) => { if (event) events.push(event); });
		const [peer] = TestTransport.opened;
		const pass = (ms) => vi.advanceTimersByTimeAsync(ms);
		peer.welcome();
		await pass(0);
		peer.push({ type: 'liveness' });
		let answered = 0;
		for (let second = 0; second < 400; second++) {
			await pass(1000);
			const probes = peer.sent.filter((frame) => frame.type === 'liveness').length;
			if (probes > answered) { answered = probes; peer.push({ type: 'liveness' }); }
		}
		expect(answered).toBeGreaterThan(5);
		const { record } = encodeStreamMessage(JSON.stringify({ topic: 'board', event: 'moved', data: 'x'.repeat(1200) }));
		for (let at = 0; at < record.length; at += 10) {
			peer.input.enqueue(record.slice(at, at + 10));
			await pass(1000);
		}
		expect(events).toHaveLength(1);
		await pass(50_000);
		expect(TestTransport.opened.length).toBeGreaterThan(1);
		off();
	});

	it('reports unanswered recoveries after a size reset and dials a fresh session', async () => {
		setup();
		connection = connectWebTransport({ url: HTTPS, reconnectInterval: 5 });
		const first = TestTransport.opened[0];
		const truncations = [];
		const off = connection.events.subscribe((event) => {
			if (event?.event === 'truncated') truncations.push(event.topic);
		});
		try {
			first.welcome();
			await expect.poll(() => first.sent.length).toBeGreaterThan(0);
			connection.send({ type: 'subscribe-batch', ref: 50, topics: ['board', 'history'], recover: { board: { offset: 7 }, history: { offset: 9 } } });
			connection.send({ type: 'subscribe', ref: 51, topic: 'board' });
			connection.send({ type: 'resume', sessionId: 'previous', lastSeenSeqs: { ledger: 3 } });
			await expect.poll(() => first.sent.some((frame) => frame.type === 'resume')).toBe(true);
			first.push({ type: 'subscribed', topic: 'board', ref: 50 });
			first.push({ type: 'subscribed', topic: 'history', ref: 50 });
			await new Promise(setImmediate);
			first.resetByPeer(streamErrors.RECORD_TOO_LARGE);
			await expect.poll(() => truncations.slice().sort()).toEqual(['__replay:board', '__replay:ledger']);
			expect(first.resets).toEqual([streamErrors.NO_ERROR]);
			expect(first.stops).toEqual([]);
			await expect.poll(() => TestTransport.opened.length).toBe(2);
			expect(first.openedStreams).toBe(1);
			const second = TestTransport.opened[1];
			second.welcome();
			await expect.poll(() => second.sent[0]?.type).toBe('hello');
		} finally { off(); }
	});

	it('resets deterministically when queued writes exceed the pending-byte budget', async () => {
		setup();
		vi.stubGlobal('WebTransportError', DictionaryStreamError);
		const socket = openReliableStream(HTTPS, () => '{"type":"hello"}');
		const closed = vi.fn();
		socket.onclose = closed;
		const peer = TestTransport.opened[0];
		peer.welcome();
		await expect.poll(() => socket.readyState).toBe(1);
		TestTransport.heldWrites = true;
		expect(socket.send(new Uint8Array(MAX_STREAM_MESSAGE_BYTES))).toBe(true);
		await expect.poll(() => peer.releaseWrite).toBeTypeOf('function');
		expect(socket.bufferedAmount).toBe(MAX_STREAM_MESSAGE_BYTES);
		expect(socket.send(new Uint8Array(1))).toBe(false);
		peer.releaseWrite();
		await expect.poll(() => peer.resets).toEqual([STREAM_ERROR.SLOW_CONSUMER]);
		expect(peer.stops).toEqual([STREAM_ERROR.SLOW_CONSUMER]);
		expect(closed).toHaveBeenCalledOnce();
	});

	it.each([false, true])('closes the stream session synchronously on freeze (open: %s)', async open => {
		setup();
		const doc = new EventTarget();
		vi.stubGlobal('document', doc);
		TestTransport.heldConnect = !open;
		connection = connectWebTransport({ url: HTTPS });
		const first = TestTransport.opened[0];
		if (open) {
			first.welcome();
			await expect.poll(() => first.sent[0]?.type).toBe('hello');
		}
		doc.dispatchEvent(new Event('freeze'));
		expect(first.sessionCloses).toBe(1);
		first.accept();
		doc.dispatchEvent(new Event('resume'));
		expect(TestTransport.opened).toHaveLength(2);
		await new Promise(setImmediate);
		expect(first.sessionCloses).toBe(1);
		expect(first.openedStreams).toBe(open ? 1 : 0);
	});

	it('lets hello drain before sending a valid record the size of the whole byte budget', async () => {
		setup();
		connection = connectWebTransport({ url: HTTPS });
		connection.sendQueued(new Uint8Array(MAX_STREAM_MESSAGE_BYTES));
		const first = TestTransport.opened[0];
		first.welcome();
		await expect.poll(() => first.sent[1]?.byteLength).toBe(MAX_STREAM_MESSAGE_BYTES);
		expect(first.stops).toEqual([]);
	});

	it('keeps only the unsent tail after the pending byte limit interrupts a queue flush', async () => {
		setup();
		connection = connectWebTransport({ url: HTTPS, reconnectInterval: 5 });
		const first = TestTransport.opened[0];
		const chunk = new Uint8Array(MAX_STREAM_MESSAGE_BYTES / 2 + 1);
		connection.sendQueued(chunk);
		connection.sendQueued(chunk);
		connection.sendQueued('tail');
		first.welcome();
		await expect.poll(() => first.stops).toEqual([STREAM_ERROR.SLOW_CONSUMER]);
		await expect.poll(() => TestTransport.opened.length).toBe(2);
		const second = TestTransport.opened[1];
		second.welcome();
		await expect.poll(() => second.sent.at(-1) === 'tail').toBe(true);
		expect(second.sent.map(frame => frame.type ?? frame.byteLength ?? frame)).toEqual(['hello', chunk.byteLength, 'tail']);
	});

	it.each([false, true])('discards an oversized queued record once (already open: %s)', async open => {
		setup();
		connection = connectWebTransport({ url: HTTPS, reconnectInterval: 5 });
		const first = TestTransport.opened[0];
		if (open) {
			first.welcome();
			await expect.poll(() => first.sent[0]?.type).toBe('hello');
		}
		connection.sendQueued(new Uint8Array(MAX_STREAM_MESSAGE_BYTES + 1));
		connection.sendQueued('tail');
		if (!open) first.welcome();
		await expect.poll(() => first.stops).toEqual([STREAM_ERROR.RECORD_TOO_LARGE]);
		await expect.poll(() => TestTransport.opened.length).toBe(2);
		const second = TestTransport.opened[1];
		second.welcome();
		await expect.poll(() => second.sent.at(-1)).toBe('tail');
		expect(second.stops).toEqual([]);
	});

	it('reports a rejected record to callers of the shared send API', async () => {
		setup();
		connection = connectWebTransport({ url: HTTPS, maxReconnectAttempts: 0 });
		const peer = TestTransport.opened[0];
		peer.welcome();
		await expect.poll(() => peer.sent[0]?.type).toBe('hello');
		expect(connection.sendSerialized('{"type":"application-note"}')).toBe(true);
		expect(connection.send(new Uint8Array(MAX_STREAM_MESSAGE_BYTES + 1))).toBe(false);
		await expect.poll(() => peer.resets).toEqual([STREAM_ERROR.RECORD_TOO_LARGE]);
		expect(connection.sendSerialized('{"type":"application-note"}')).toBe(false);
	});

	// Last, because the codecs stay registered.
	it('sends hello again when a codec was added before welcome', async () => {
		setup();
		connection = connectWebTransport({ url: HTTPS });
		const peer = TestTransport.opened[0];
		await expect.poll(() => peer.sent).toHaveLength(1);
		registerWireCodec('__late:', { capability: 'late.protocol:1', decode: () => null });
		peer.welcome();
		await expect.poll(() => peer.sent).toHaveLength(2);
		expect(peer.sent.map((frame) => frame.caps.includes('late.protocol:1'))).toEqual([false, true]);
		connection.close();
		connection = connectWebTransport({ url: HTTPS });
		await expect.poll(() => TestTransport.opened[1]?.sent.length).toBe(1);
		TestTransport.opened[1].welcome();
		registerWireCodec('__later:', { capability: 'later.protocol:1', decode: () => null });
		await expect.poll(() => TestTransport.opened[1].sent.length).toBe(2);
	});
});
