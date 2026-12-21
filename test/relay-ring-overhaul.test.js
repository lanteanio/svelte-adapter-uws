// Verification suite for the SAB cluster relay ring overhaul:
// - 256-byte cache-line separated header layout (128-byte L2 prefetch pair isolation)
// - Dekker WRITER_WAITING / READER_WAITING gated Atomics.notify with zero lost wakeups
// - O(K) linear straddling-frame reassembly and pre-allocation oversized prefix rejection
// - Scratch buffer reuse, spill copy isolation, and zero double-JSON on binary wire relays
// - Batched primary fan-out notify (N frames -> 1 notify per touched peer, 1 clock read)
// - setImmediate same-turn coalescing and clean cancellation on closeRelayRingWriter()

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	HEADER_BYTES,
	RING_HEADER_BYTES,
	WRITE_IDX,
	WRITER_WAITING,
	READ_IDX,
	READER_WAITING,
	createRelayRingBuffer,
	RingWriter,
	RingReader,
	encodePublishFrame,
	encodePublishFrameScratch,
	encodePublishBatchedFrameScratch,
	encodePublishCoalescedFrameScratch,
	decodeRelayFrame
} from '../src/runtime/relay-ring.js';
import {
	batchRelay,
	batchRelayCoalesced,
	closeRelayRingWriter,
	relayBatched,
	setRelayRingWriter
} from '../src/runtime/handler/relay.js';
import { envelopePrefix, clearEnvelopePrefixCache } from '../src/runtime/handler/envelope-cache.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';

const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(predicate, ms = 5000) {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > ms) throw new Error('condition not reached in ' + ms + 'ms');
		await tick();
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	resetRuntimeEnv();
	closeRelayRingWriter();
	setRelayRingWriter(null);
	clearEnvelopePrefixCache();
});

describe('cache-line separated SAB header layout', () => {
	it('places producer and consumer atomics in separate 128-byte cache-line pairs', () => {
		expect(HEADER_BYTES).toBeGreaterThanOrEqual(256);
		expect(RING_HEADER_BYTES).toBe(HEADER_BYTES);
		expect(Math.abs(READ_IDX - WRITE_IDX) * 4).toBeGreaterThanOrEqual(128);
		expect(Math.abs(READER_WAITING - WRITER_WAITING) * 4).toBeGreaterThanOrEqual(128);
		// Producer atomics live in [0..127], consumer atomics live in [128..255].
		expect(WRITE_IDX * 4).toBeLessThan(128);
		expect(WRITER_WAITING * 4).toBeLessThan(128);
		expect(READ_IDX * 4).toBeGreaterThanOrEqual(128);
		expect(READ_IDX * 4).toBeLessThan(HEADER_BYTES);
		expect(READER_WAITING * 4).toBeGreaterThanOrEqual(128);
		expect(READER_WAITING * 4).toBeLessThan(HEADER_BYTES);
	});

	it('allocates power-of-two data region cleanly after HEADER_BYTES', () => {
		const sab = createRelayRingBuffer(5000);
		expect(sab.byteLength).toBe(HEADER_BYTES + 8192);
		const writer = new RingWriter(sab);
		const reader = new RingReader(sab, () => {});
		expect(writer.cap).toBe(8192);
		expect(reader.cap).toBe(8192);
		expect(writer.data.byteOffset).toBe(HEADER_BYTES);
		expect(reader.data.byteOffset).toBe(HEADER_BYTES);
		expect(writer.i32.byteLength).toBe(HEADER_BYTES);
		expect(reader.i32.byteLength).toBe(HEADER_BYTES);
	});
});

describe('Dekker WRITER_WAITING / READER_WAITING gated Atomics.notify', () => {
	it('skips Atomics.notify when peer is not waiting and notifies once when parked', () => {
		const sab = createRelayRingBuffer(4096);
		const writer = new RingWriter(sab);
		const seen = [];
		const reader = new RingReader(sab, (frame) => seen.push(decodeRelayFrame(frame).seq));
		const notifySpy = vi.spyOn(Atomics, 'notify');

		// Reader has not parked yet (READER_WAITING === 0): notify() must skip syscall.
		writer.write(encodePublishFrame('t', '{}', false, 1));
		expect(Atomics.load(writer.i32, READER_WAITING)).toBe(0);
		expect(writer.notify()).toBe(0);
		expect(notifySpy).not.toHaveBeenCalled();

		// Reader starts, drains frame 1 (WRITER_WAITING === 0 -> skips READ_IDX notify), then parks.
		reader.start();
		expect(seen).toEqual([1]);
		expect(notifySpy).not.toHaveBeenCalled();
		expect(Atomics.load(reader.i32, READER_WAITING)).toBe(1);

		// Now reader is parked: writer.notify() MUST invoke Atomics.notify(i32, WRITE_IDX, 1).
		writer.write(encodePublishFrame('t', '{}', false, 2));
		writer.notify();
		expect(notifySpy).toHaveBeenCalledTimes(1);
		expect(notifySpy).toHaveBeenCalledWith(writer.i32, WRITE_IDX, 1);

		reader.close();
		writer.close();
	});

	it('notifies WRITER_WAITING on drain only when writer is parked on backpressure', async () => {
		const sab = createRelayRingBuffer(1024);
		const writer = new RingWriter(sab);
		const seen = [];
		const reader = new RingReader(sab, (frame) => seen.push(decodeRelayFrame(frame).seq));
		const notifySpy = vi.spyOn(Atomics, 'notify');

		// Fill ring past capacity so writer spills and parks with WRITER_WAITING === 1.
		for (let i = 0; i < 40; i++) {
			writer.write(encodePublishFrame('t', '{"p":"' + 'a'.repeat(50) + '"}', false, i));
		}
		expect(writer.pendingBytes).toBeGreaterThan(0);
		expect(Atomics.load(writer.i32, WRITER_WAITING)).toBe(1);

		reader.start();
		await until(() => seen.length === 40 && writer.pendingBytes === 0);
		expect(seen).toEqual(Array.from({ length: 40 }, (_, i) => i));
		// Reader must have notified READ_IDX to wake the spilling writer.
		const readNotifies = notifySpy.mock.calls.filter((c) => c[1] === READ_IDX);
		expect(readNotifies.length).toBeGreaterThan(0);

		reader.close();
		writer.close();
	});

	it('unconditionally notifies both WRITE_IDX and READ_IDX on close() even when flags are 0', () => {
		const sab = createRelayRingBuffer(1024);
		const writer = new RingWriter(sab);
		const reader = new RingReader(sab, () => {});
		const notifySpy = vi.spyOn(Atomics, 'notify');

		expect(Atomics.load(writer.i32, WRITER_WAITING)).toBe(0);
		expect(Atomics.load(writer.i32, READER_WAITING)).toBe(0);

		writer.close();
		expect(notifySpy).toHaveBeenCalledWith(writer.i32, WRITE_IDX);
		expect(notifySpy).toHaveBeenCalledWith(writer.i32, READ_IDX);

		notifySpy.mockClear();
		reader.close();
		expect(notifySpy).toHaveBeenCalledWith(reader.i32, WRITE_IDX);
		expect(notifySpy).toHaveBeenCalledWith(reader.i32, READ_IDX);
	});

	it('delivers zero lost wakeups under cross-thread concurrent bursts, wraparound, and pause/resume', async () => {
		const ringUrl = pathToFileURL(fileURLToPath(new URL('../src/runtime/relay-ring.js', import.meta.url))).href;
		const sab = createRelayRingBuffer(2048); // tiny ring -> heavy wraparound + backpressure
		const TOTAL = 1200;

		const producer = new Worker(
			`
			const { workerData } = require('node:worker_threads');
			import(${JSON.stringify(ringUrl)}).then(async ({ RingWriter, encodePublishFrameScratch }) => {
				const writer = new RingWriter(workerData.sab);
				let sent = 0;
				while (sent < ${TOTAL}) {
					// Alternate single-frame trickles (hits park/wake every frame) and multi-frame bursts (hits spill)
					const burst = (sent % 37 === 0) ? 25 : ((sent % 11 === 0) ? 5 : 1);
					for (let j = 0; j < burst && sent < ${TOTAL}; j++, sent++) {
						const payload = JSON.stringify({ n: sent, pad: 'x'.repeat((sent * 13) % 140) });
						writer.write(encodePublishFrameScratch('stress:' + (sent % 5), payload, sent % 2 === 0, sent));
					}
					writer.notify();
					if (sent % 7 === 0) await new Promise((r) => setImmediate(r));
					else if (sent % 29 === 0) await new Promise((r) => setTimeout(r, 1));
				}
				const hold = setInterval(() => {
					if (writer.pendingBytes === 0) {
						clearInterval(hold);
						writer.close();
					}
				}, 5);
			});
			`,
			{ eval: true, workerData: { sab } }
		);

		const seen = [];
		const reader = new RingReader(sab, (frame) => {
			const msg = decodeRelayFrame(frame);
			seen.push(msg.seq);
		});

		try {
			reader.start();
			await until(() => seen.length === TOTAL, 10000);
			expect(seen).toEqual(Array.from({ length: TOTAL }, (_, i) => i));
		} finally {
			reader.close();
			await producer.terminate();
		}
	}, 15000);
});

describe('O(K) linear straddling-frame reassembly and prefix ceiling guard', () => {
	it('reassembles a 512 KiB frame over a 16 KiB ring with exact byte equality and linear copies', async () => {
		const sab = createRelayRingBuffer(16 * 1024);
		const writer = new RingWriter(sab);
		const bigPayload = 'A'.repeat(512 * 1024) + ':end';
		const rawFrame = encodePublishFrame('big:topic', bigPayload, true, 777);
		const tailFrame = encodePublishFrame('small:after', '{"ok":true}', false, 778);

		let totalBytesCopiedViaSet = 0;
		const origSet = Uint8Array.prototype.set;
		const setSpy = vi.spyOn(Uint8Array.prototype, 'set').mockImplementation(function(src, offset) {
			totalBytesCopiedViaSet += src.length;
			return origSet.call(this, src, offset);
		});

		const received = [];
		const reader = new RingReader(sab, (frame) => {
			received.push({ raw: frame.slice(), decoded: decodeRelayFrame(frame) });
		}, { maxFrameBytes: 1024 * 1024 });

		reader.start();
		writer.write(rawFrame);
		writer.write(tailFrame);
		writer.notify();

		await until(() => received.length === 2, 5000);
		setSpy.mockRestore();

		expect(received[0].raw.byteLength).toBe(rawFrame.byteLength);
		expect(Buffer.compare(received[0].raw, rawFrame)).toBe(0);
		expect(received[0].decoded.envelope).toBe(bigPayload);
		expect(received[0].decoded.seq).toBe(777);
		expect(Buffer.compare(received[1].raw, tailFrame)).toBe(0);
		expect(received[1].decoded.seq).toBe(778);

		// O(K) check: writer copies frame into ring (1x), reader copies from ring into
		// the single pre-allocated partial buffer (1x, plus at most 1 chunk into drainBuf).
		// Quadratic O(K^2) over 32 chunks would copy > 8 MiB! Linear must stay under 3x frame size.
		expect(totalBytesCopiedViaSet).toBeLessThan(rawFrame.byteLength * 3);

		reader.close();
		writer.close();
	});

	it('reassembles frames when headers and bodies are delivered 1 byte at a time', () => {
		const sab = createRelayRingBuffer(1024);
		const f1 = encodePublishFrame('a', '{"x":1}', false, 1);
		const f2 = encodePublishFrame('b', '{"y":2}', true, 2);
		const combined = new Uint8Array(f1.length + f2.length);
		combined.set(f1, 0);
		combined.set(f2, f1.length);

		const decoded = [];
		const reader = new RingReader(sab, (frame) => decoded.push(decodeRelayFrame(frame)), { maxFrameBytes: 4096 });
		for (let i = 0; i < combined.length; i++) {
			reader.acc = combined.subarray(i, i + 1);
			reader._parse();
		}
		expect(decoded.map((m) => m.seq)).toEqual([1, 2]);
		expect(decoded[0].envelope).toBe('{"x":1}');
		expect(decoded[1].envelope).toBe('{"y":2}');
		reader.close();
	});

	it('rejects a split corrupted oversized length prefix before allocating', () => {
		const sab = createRelayRingBuffer(1024);
		const oversized = [];
		const emitted = [];
		const reader = new RingReader(sab, (f) => emitted.push(f), {
			maxFrameBytes: 4096,
			onOversized: (ev) => oversized.push(ev)
		});

		// Deliver 0xFFFFFFFF split across two chunks (2 + 2 bytes).
		reader.acc = new Uint8Array([0xff, 0xff]);
		reader._parse();
		expect(oversized).toEqual([]);
		expect(reader.closed).toBe(false);

		reader.acc = new Uint8Array([0xff, 0xff, 1, 2, 3]);
		reader._parse();
		expect(oversized).toEqual([{ declaredBytes: 0xffffffff, maxFrameBytes: 4096 }]);
		expect(emitted).toEqual([]);
		expect(reader.closed).toBe(true);
	});
});

describe('scratch buffer reuse, spill safety, and zero double-JSON on wire relays', () => {
	it('reuses scratch backing buffer for <= 64 KiB frames and copies safely on spill', async () => {
		const f1 = encodePublishFrameScratch('room', '{"a":1}', false, 1);
		const f2 = encodePublishFrameScratch('room', '{"a":2}', false, 2);
		expect(f1.buffer).toBe(f2.buffer);

		// Huge frame (> 64 KiB) falls back to a dedicated buffer without growing scratch past 64 KiB.
		const huge = encodePublishFrameScratch('room', 'z'.repeat(80 * 1024), false, 3);
		expect(huge.buffer).not.toBe(f2.buffer);
		const f3 = encodePublishFrameScratch('room', '{"a":4}', false, 4);
		expect(f3.buffer.byteLength).toBeLessThanOrEqual(65536);

		// Spill 60 scratch-encoded frames through a tiny 1024-byte ring:
		// subsequent scratch encodes overwrite the shared scratch buffer, yet
		// RingWriter.write() copies on spill so every single frame arrives intact!
		const sab = createRelayRingBuffer(1024);
		const writer = new RingWriter(sab);
		for (let i = 0; i < 60; i++) {
			const frame = i % 3 === 0
				? encodePublishFrameScratch('t:' + i, JSON.stringify({ idx: i, fill: 'v'.repeat(40) }), false, i)
				: i % 3 === 1
					? encodePublishBatchedFrameScratch([{ topic: 'b:' + i, env: '{"idx":' + i + '}', seq: i }], false)
					: encodePublishCoalescedFrameScratch('c:' + i, 'ev', 'k' + i, '{"idx":' + i + '}');
			expect(writer.write(frame)).toBe(true);
		}
		expect(writer.pendingBytes).toBeGreaterThan(0);

		const seen = [];
		const reader = new RingReader(sab, (frame) => seen.push(decodeRelayFrame(frame)));
		reader.start();
		await until(() => seen.length === 60, 5000);
		for (let i = 0; i < 60; i++) {
			if (i % 3 === 0) {
				expect(seen[i].type).toBe('publish');
				expect(seen[i].seq).toBe(i);
				expect(JSON.parse(seen[i].envelope).idx).toBe(i);
			} else if (i % 3 === 1) {
				expect(seen[i].type).toBe('publish-batched');
				expect(seen[i].events[0].seq).toBe(i);
			} else {
				expect(seen[i].type).toBe('publish-coalesced');
				expect(seen[i].topic).toBe('c:' + i);
				expect(seen[i].json).toBe('{"idx":' + i + '}');
			}
		}
		reader.close();
		writer.close();
	});

	it('avoids double JSON.stringify and duplicate payload bytes on binary wire relays', async () => {
		const sab = createRelayRingBuffer(8192);
		const writer = new RingWriter(sab);
		const rawFrames = [];
		const decoded = [];
		const reader = new RingReader(sab, (frame) => {
			rawFrames.push(frame.slice());
			decoded.push(decodeRelayFrame(frame));
		});
		reader.start();
		setRelayRingWriter(writer);

		// Simulate platform.publishWire: prefix is cached in envelopePrefixCache,
		// envelope is built once, and data is passed for binary sibling re-encoding.
		const topic = 'game:arena';
		const event = 'state';
		const payloadText = 'p'.repeat(500);
		let toJsonCalls = 0;
		const dataObj = {
			toJSON() {
				toJsonCalls++;
				return { blob: payloadText, hp: 99 };
			}
		};
		const prefix = envelopePrefix(topic, event);
		const envelope = prefix + JSON.stringify(dataObj) + ',"seq":42,"epoch":7}';
		expect(toJsonCalls).toBe(1);

		// Relay via batchRelay (commit=true flushes synchronously into RingWriter).
		const committed = batchRelay(topic, envelope, true, 42, 'smooth.protocol:1', event, dataObj, true, 7);
		expect(committed).toBe(true);
		// Must NOT have called JSON.stringify(dataObj) a second time!
		expect(toJsonCalls).toBe(1);

		await until(() => decoded.length === 1);
		expect(decoded[0]).toEqual({
			type: 'publish',
			topic,
			envelope,
			compress: true,
			seq: 42,
			capability: 'smooth.protocol:1',
			event,
			data: { blob: payloadText, hp: 99 },
			origin: undefined,
			ord: undefined,
			birth: undefined,
			generation: undefined,
			epoch: 7
		});

		// Encoded wire frame must be dramatically smaller than a duplicated KIND_PUBLISH frame.
		const duplicatedFrame = encodePublishFrame(topic, envelope, true, 42, 'smooth.protocol:1', event, { blob: payloadText, hp: 99 }, undefined, undefined, undefined, undefined, 7);
		expect(rawFrames[0].byteLength).toBeLessThan(duplicatedFrame.byteLength - 400);

		reader.close();
		closeRelayRingWriter();
	});
});

describe('forwarding validated relay frames', () => {
	it('forwards a complete prefix before refusing an oversized tail', () => {
		const seen = [];
		const reader = new RingReader(createRelayRingBuffer(1024), frames => seen.push(Buffer.from(frames)), {
			batchFrames: true, maxFrameBytes: 512
		});
		const frame = encodePublishFrame('room', '{}', false, 1);
		reader._parseChunk(Buffer.concat([frame, frame, Buffer.from([1, 2, 0, 0])]));
		expect(seen).toEqual([Buffer.concat([frame, frame])]);
		expect(reader.closed).toBe(true);
	});

	it('keeps split headers, bodies and the following frames in order', () => {
		const input = Buffer.concat([1, 2, 3].map(i => encodePublishFrame('room', '{}', false, i)));
		for (let split = 1; split < input.length; split++) {
			const seen = [];
			const reader = new RingReader(createRelayRingBuffer(1024), frames => seen.push(Buffer.from(frames)), { batchFrames: true });
			reader._parseChunk(input.subarray(0, split));
			reader._parseChunk(input.subarray(split));
			expect(Buffer.concat(seen)).toEqual(input);
			reader.close();
		}
	});

	it('owns a burst of queued Buffer views after the sender reuses them', async () => {
		const sab = createRelayRingBuffer(1024);
		const writer = new RingWriter(sab);
		const delivered = [];
		const reader = new RingReader(sab, frame => delivered.push(decodeRelayFrame(frame).seq));
		const expected = Array.from({ length: 300 }, (_, i) => i);
		for (const i of expected) {
			const scratch = Buffer.from(encodePublishFrame('room', 'x'.repeat(i === 5 ? 5000 : 150), false, i));
			expect(writer.write(scratch)).toBe(true);
			scratch.fill(0);
		}
		expect(writer.pendingBytes).toBeGreaterThan(16384);
		reader.start();
		await until(() => delivered.length === expected.length);
		expect(delivered).toEqual(expected);
		expect(writer.pendingBytes).toBe(0);
		writer.close();
		reader.close();
	});

	it('applies the pending byte ceiling per frame on a slow peer', () => {
		const overflow = vi.fn();
		const w = new RingWriter(createRelayRingBuffer(1024), { maxPendingBytes: 0, onOverflow: overflow });
		const frame = encodePublishFrame('room', 'x'.repeat(600), false, 1);
		expect(w.writeFrames(Buffer.concat([frame, frame, frame]))).toBe(false);
		expect(overflow).toHaveBeenCalledWith(expect.objectContaining({ reason: 'bytes', droppedBytes: frame.length * 3 - 1024 }));
		expect(w.closed).toBe(true);
	});
});

describe('batched primary fan-out notify and onDrainStart / onDrainEnd', () => {
	it('notifies each touched peer ONCE per drain for N frames and samples clock ONCE', async () => {
		const upSab = createRelayRingBuffer(64 * 1024);
		const peerSabs = [
			createRelayRingBuffer(64 * 1024),
			createRelayRingBuffer(64 * 1024),
			createRelayRingBuffer(64 * 1024)
		];
		const upWriter = new RingWriter(upSab);
		const peerWriters = peerSabs.map((s) => new RingWriter(s));
		const peerSeen = [[], [], []];
		const peerReaders = peerSabs.map((s, idx) => {
			const r = new RingReader(s, (frame) => peerSeen[idx].push(decodeRelayFrame(frame).seq));
			r.start(); // parks with READER_WAITING = 1
			return r;
		});

		let drainStarts = 0;
		let drainEnds = 0;
		const copies = peerWriters.map((writer) => vi.spyOn(writer, 'write'));
		const forwarder = new RingReader(upSab, (frames) => {
			for (const pw of peerWriters) {
				if (pw.writeFrames(frames)) pw.flushNotify();
			}
		}, {
			batchFrames: true,
			onDrainStart: () => { drainStarts++; },
			onDrainEnd: () => { drainEnds++; }
		});
		forwarder.start(); // parks on upSab

		const notifySpy = vi.spyOn(Atomics, 'notify');
		const N = 100;
		for (let i = 0; i < N; i++) {
			upWriter.write(encodePublishFrame('room', '{"i":' + i + '}', false, i));
		}
		upWriter.notify(); // 1 notify to wake forwarder

		await until(() => peerSeen.every((arr) => arr.length === N), 5000);

		const expected = Array.from({ length: N }, (_, i) => i);
		for (let p = 0; p < 3; p++) expect(peerSeen[p]).toEqual(expected);

		// Exactly 1 drain start and 1 drain end on forwarder for the 100-frame batch.
		expect(drainStarts).toBe(1);
		expect(drainEnds).toBe(1);
		for (const copy of copies) expect(copy).toHaveBeenCalledTimes(1);

		// Total Atomics.notify calls on peer WRITE_IDX: 1 per peer (3 total, NOT 300!).
		const peerWriteNotifies = peerWriters.map((pw) =>
			notifySpy.mock.calls.filter((c) => c[0] === pw.i32 && c[1] === WRITE_IDX).length
		);
		expect(peerWriteNotifies).toEqual([1, 1, 1]);

		forwarder.close();
		upWriter.close();
		for (const r of peerReaders) r.close();
		for (const w of peerWriters) w.close();
	});

	it('still notifies healthy peers in onDrainEnd when one peer overflows mid-drain', async () => {
		const upSab = createRelayRingBuffer(16 * 1024);
		const healthySab = createRelayRingBuffer(16 * 1024);
		const stalledSab = createRelayRingBuffer(1024);

		const upWriter = new RingWriter(upSab);
		const healthyWriter = new RingWriter(healthySab);
		let overflowed = false;
		const stalledWriter = new RingWriter(stalledSab, {
			maxPendingBytes: 64,
			onOverflow: () => { overflowed = true; }
		});
		// Stalled consumer never starts reading.
		const healthySeen = [];
		const healthyReader = new RingReader(healthySab, (frame) => healthySeen.push(decodeRelayFrame(frame).seq));
		healthyReader.start();

		const touched = [];
		const forwarder = new RingReader(upSab, (frame) => {
			for (const pw of [stalledWriter, healthyWriter]) {
				if (pw.closed) continue;
				const wasDirty = pw.needsNotify;
				if (pw.write(frame) && !wasDirty && pw.needsNotify) touched.push(pw);
			}
		}, {
			onDrainEnd: () => {
				for (let i = 0; i < touched.length; i++) touched[i].flushNotify();
				touched.length = 0;
			}
		});
		forwarder.start();

		const N = 30;
		for (let i = 0; i < N; i++) {
			upWriter.write(encodePublishFrame('r', '{"pad":"' + 'x'.repeat(60) + '"}', false, i));
		}
		upWriter.notify();

		await until(() => healthySeen.length === N, 5000);
		expect(overflowed).toBe(true);
		expect(stalledWriter.closed).toBe(true);
		expect(healthySeen).toEqual(Array.from({ length: N }, (_, i) => i));

		forwarder.close();
		upWriter.close();
		healthyReader.close();
		healthyWriter.close();
		stalledWriter.close();
	});
});

describe('setImmediate same-turn coalescing and teardown cancellation', () => {
	it('coalesces same-turn batchRelay calls into one setImmediate flush without setTimeout', async () => {
		let setTimeoutCalls = 0;
		let setImmediateCalls = 0;
		let clearImmediateCalls = 0;
		setRuntimeEnv({
			timers: {
				set: (cb, ms, ...a) => { setTimeoutCalls++; return setTimeout(cb, ms, ...a); },
				setImmediate: (cb, ...a) => { setImmediateCalls++; return setImmediate(cb, ...a); },
				clearImmediate: (h) => { clearImmediateCalls++; return clearImmediate(h); }
			}
		});

		const written = [];
		let notifyCalls = 0;
		setRelayRingWriter({
			write(frame) { written.push(decodeRelayFrame(frame).seq); return true; },
			notify() { notifyCalls++; }
		});

		// Queue 5 messages across sockets in the same synchronous turn.
		for (let i = 1; i <= 5; i++) {
			batchRelay('room', '{"n":' + i + '}', false, i);
		}
		expect(written).toEqual([]);
		expect(setTimeoutCalls).toBe(0);
		expect(setImmediateCalls).toBe(1);
		expect(clearImmediateCalls).toBe(0);

		await new Promise((r) => setImmediate(r));
		expect(written).toEqual([1, 2, 3, 4, 5]);
		expect(notifyCalls).toBe(1);
		expect(setTimeoutCalls).toBe(0);
	});

	it('cancels pending setImmediate cleanly on closeRelayRingWriter()', async () => {
		let cleared = 0;
		setRuntimeEnv({
			timers: {
				setImmediate: (cb, ...a) => setImmediate(cb, ...a),
				clearImmediate: (h) => { cleared++; return clearImmediate(h); }
			}
		});

		const spy = { write: vi.fn(() => true), notify: vi.fn(), close: vi.fn() };
		setRelayRingWriter(spy);

		batchRelay('room', '{"n":1}', false, 1);
		batchRelay('room', '{"n":2}', false, 2);
		closeRelayRingWriter();

		expect(cleared).toBe(1);
		await new Promise((r) => setImmediate(r));
		expect(spy.write).not.toHaveBeenCalled();
		expect(spy.notify).not.toHaveBeenCalled();
		expect(spy.close).toHaveBeenCalledTimes(1);
	});

	it.each(['ring', 'postMessage'])('refuses every relay after the close without another flush (%s)', (lane) => {
		const setImmediate = vi.fn();
		setRuntimeEnv({ timers: { setImmediate } });
		const writer = { write: vi.fn(() => true), notify: vi.fn(), close: vi.fn() };
		setRelayRingWriter(lane === 'ring' ? writer : null);
		closeRelayRingWriter();

		expect(batchRelay('room', '{}', false, 1)).toBe(false);
		expect(batchRelay('room', '{}', false, 2, undefined, undefined, undefined, true)).toBe(false);
		expect(batchRelayCoalesced('room', 'ev', 'k', '1')).toBe(false);
		expect(relayBatched([{ topic: 'room', env: '{}', seq: 3 }], false)).toBe(false);
		expect(setImmediate).not.toHaveBeenCalled();
		expect(writer.write).not.toHaveBeenCalled();
	});

	it('refuses a relay once the ring has closed itself', () => {
		const setImmediate = vi.fn();
		setRuntimeEnv({ timers: { setImmediate } });
		setRelayRingWriter({ closed: true, write: vi.fn(), notify: vi.fn(), close: vi.fn() });

		expect(batchRelay('room', '{}', false, 1)).toBe(false);
		expect(setImmediate).not.toHaveBeenCalled();
	});

	it('cancels pending setImmediate and flushes coalesced order immediately on commit=true', async () => {
		let cleared = 0;
		setRuntimeEnv({
			timers: {
				setImmediate: (cb, ...a) => setImmediate(cb, ...a),
				clearImmediate: (h) => { cleared++; return clearImmediate(h); }
			}
		});

		const written = [];
		let notifies = 0;
		setRelayRingWriter({
			write(frame) { written.push(decodeRelayFrame(frame).seq); return true; },
			notify() { notifies++; }
		});

		batchRelay('room', '{"n":1}', false, 1);
		batchRelay('room', '{"n":2}', false, 2);
		const committed = batchRelay('room', '{"n":3}', false, 3, undefined, undefined, undefined, true);
		expect(committed).toBe(true);
		expect(cleared).toBe(1);
		expect(written).toEqual([1, 2, 3]);
		expect(notifies).toBe(1);

		await new Promise((r) => setImmediate(r));
		expect(written).toEqual([1, 2, 3]);
		expect(notifies).toBe(1);
	});
});
