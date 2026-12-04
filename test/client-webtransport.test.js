import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectWebTransport } from 'svelte-adapter-uws/client/webtransport';
import { createStreamRecordReader, encodeStreamClose, encodeStreamMessage, MAX_STREAM_MESSAGE_BYTES, STREAM_ERROR } from '../src/client-stream-records.js';
import { openReliableStream } from '../src/client-webtransport-socket.js';

const vector = JSON.parse(readFileSync(new URL('../test-vectors/webtransport-stream.json', import.meta.url), 'utf8'));

function fromRecord(record) {
	const payload = Buffer.from(record.payloadHex, 'hex');
	return record.kind === 'text' ? payload.toString('utf8') : payload;
}

describe('reliable stream transcript', () => {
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

	constructor(url) {
		this.url = url;
		this.ready = new Promise((resolve) => { this.accept = resolve; });
		this.closed = new Promise((resolve) => { this.endSession = resolve; });
		this.openedStreams = 0;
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
		this.incomingBidi.close();
		this.incomingUni.close();
		this.endSession();
	}

	push(data) {
		this.input.enqueue(encodeStreamMessage(typeof data === 'object' && !ArrayBuffer.isView(data) ? JSON.stringify(data) : data).record);
	}

	welcome() { this.push({ type: 'welcome', sessionId: 'session' }); }
	stopped(code = STREAM_ERROR.NO_ERROR) { this.input.error(new TestStreamError('', { streamErrorCode: code })); }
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
		TestTransport.heldConnect = TestTransport.heldWrites = false;
		TestTransport.opened.length = 0;
		vi.unstubAllGlobals();
	});

	function setup() {
		vi.stubGlobal('WebTransport', TestTransport);
		vi.stubGlobal('WebTransportError', TestStreamError);
		vi.stubGlobal('WebSocket', undefined);
	}

	it('waits for CONNECT and welcome, then shares the bundled client and preserves binary messages', async () => {
		setup();
		TestTransport.heldConnect = true;
		connection = connectWebTransport({ url: HTTPS + '?ticket=a%20b' });
		const peer = TestTransport.opened[0];
		expect(peer.url).toBe(HTTPS + '?ticket=a%20b&lantean-cap=lantean.reliable%3A1');
		expect(peer.openedStreams).toBe(0);
		const seen = [];
		const off = connection.on('board').subscribe((event) => { if (event) seen.push(event); });
		try {
			peer.accept();
			await expect.poll(() => peer.openedStreams).toBe(1);
			expect(peer.sent).toEqual([]);
			peer.welcome();
			await expect.poll(() => peer.sent.some((frame) => frame.type?.startsWith('subscribe'))).toBe(true);
			const refused = [];
			peer.incomingBidi.enqueue({
				readable: new ReadableStream({ cancel: (error) => { refused.push(error.streamErrorCode); } }),
				writable: new WritableStream({ abort: (error) => { refused.push(error.streamErrorCode); } })
			});
			peer.incomingUni.enqueue(new ReadableStream({ cancel: (error) => { refused.push(error.streamErrorCode); } }));
			await expect.poll(() => refused).toEqual(Array(3).fill(STREAM_ERROR.STREAM_LIMIT));
			expect(peer.sent[0]).toMatchObject({ type: 'hello' });
			expect(peer.sent[0].caps).not.toContain('liveness:1');
			peer.push({ topic: 'board', event: 'moved', data: [1, 2], seq: 1 });
			await expect.poll(() => seen).toEqual([{ topic: 'board', event: 'moved', data: [1, 2], seq: 1 }]);
			connection.send(new Uint8Array([9, 0, 7]).subarray(1));
			await expect.poll(() => peer.sent.at(-1)).toEqual(new Uint8Array([0, 7]));
			peer.input.enqueue(encodeStreamClose(4403, 'session_revoked'));
			peer.input.close();
			await expect.poll(() => peer.closes).toEqual([[4403, 'session_revoked']]);
			expect(TestTransport.opened).toHaveLength(1);
		} finally { off(); }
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
			first.stopped(STREAM_ERROR.RECORD_TOO_LARGE);
			await expect.poll(() => truncations.slice().sort()).toEqual(['__replay:board', '__replay:ledger']);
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
		const socket = openReliableStream(HTTPS);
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
});
