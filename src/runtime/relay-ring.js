// @ts-check
// SPSC shared-memory byte ring for the cross-worker relay hot path.
//
// The cluster relay is a star through the primary: a publishing worker hands
// its per-turn batch to the primary, and the primary re-sends every
// message to every other worker. Over `postMessage` each hop structured-clones
// the message - the primary pays one clone per message per receiving worker,
// so a hot topic on an N-worker box costs O(N) clones per publish plus the
// per-message queue machinery.
//
// This module replaces that hop with one SharedArrayBuffer ring per direction
// per worker (worker -> primary, primary -> worker). Each ring is a
// single-producer / single-consumer BYTE STREAM: the producer appends framed
// bytes, the consumer drains them, and `Atomics.waitAsync` wakes each side
// with no polling. Byte-stream semantics (not slot semantics) are what make
// the hard cases fall out for free:
//
//   - ORDER: one stream per direction, so relay order is exactly preserved -
//     there is never a second path a frame can race ahead on.
//   - BACKPRESSURE: a full ring spills into the producer's pending queue and
//     flushes as the consumer frees space (the consumer's readPos advance IS
//     the wake-up signal), minus postMessage's per-message allocation. That
//     spill is BOUNDED when a writer is given ceilings: a peer whose BACKLOG
//     passes the byte ceiling, or which stops draining for longer than the age
//     ceiling, is quarantined. Both ceilings describe the peer's own failure to
//     keep up - never the size of what it is being handed - and both are
//     decided before any byte is committed, so a refusal never leaves a partial
//     frame in the stream.
//   - OVERSIZED FRAMES: a frame larger than the ring streams through in
//     pieces; the reader's accumulator reassembles it. No fallback path, no
//     reordering window. A large frame is therefore not a peer fault and does
//     not quarantine anyone; bounding what a single frame may cost is the
//     SENDER's job, above this module.
//
// The relay envelope is JSON-serializable by construction (the envelope field
// IS a pre-serialized JSON string), so a message is encoded to bytes ONCE by
// the publisher; the primary forwards the framed bytes VERBATIM (memcpy, zero
// parse, zero clone) and only the receiving worker decodes.
//
// The wire format is process-internal (both ends are always the same build in
// the same process), so it carries no version negotiation.

import { clearTimer, microtask, monotonicNow, setTimer } from './runtime.js';

export const HEADER_BYTES = 256;
export const RING_HEADER_BYTES = HEADER_BYTES;
export const WRITE_IDX = 0; // Int32Array index of the write position (byte 0, producer cache-line pair [0..127])
export const WRITER_WAITING = 1; // Int32Array index of the writer-waiting flag (byte 4, producer cache-line pair [0..127])
export const READ_IDX = 32; // Int32Array index of the read position (byte 128, consumer cache-line pair [128..255])
export const READER_WAITING = 33; // Int32Array index of the reader-waiting flag (byte 132, consumer cache-line pair [128..255])

const HEADER_I32_LEN = HEADER_BYTES / 4;
const ENCODE_SCRATCH_INIT_BYTES = 4096;
const ENCODE_SCRATCH_MAX_BYTES = 65536;

const textEncoder = new TextEncoder();
// Every field is length-delimited, so a leading U+FEFF belongs to it.
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

let encodeScratch = new Uint8Array(ENCODE_SCRATCH_INIT_BYTES);
let encodeScratchView = Buffer.from(encodeScratch.buffer, 0, encodeScratch.byteLength);
let encodeScratchDv = new DataView(encodeScratch.buffer, 0, encodeScratch.byteLength);

/**
 * Acquire a reusable scratch view up to `ENCODE_SCRATCH_MAX_BYTES` (64 KiB),
 * falling back to a single pooled `Buffer.allocUnsafe` for rare oversized frames.
 * Callers must consume or copy the returned subarray before the next scratch encode.
 * @param {number} size
 */
function acquireEncodeScratch(size) {
	if (size <= ENCODE_SCRATCH_MAX_BYTES) {
		if (size > encodeScratch.byteLength) {
			const nextCap = Math.min(ENCODE_SCRATCH_MAX_BYTES, powerOfTwo(size));
			encodeScratch = new Uint8Array(nextCap);
			encodeScratchView = Buffer.from(encodeScratch.buffer, 0, nextCap);
			encodeScratchDv = new DataView(encodeScratch.buffer, 0, nextCap);
		}
		return { out: encodeScratch, view: encodeScratchView, dv: encodeScratchDv };
	}
	const view = Buffer.allocUnsafe(size);
	return {
		out: new Uint8Array(view.buffer, view.byteOffset, size),
		view,
		dv: new DataView(view.buffer, view.byteOffset, size)
	};
}

/** @param {Uint8Array} bytes @param {number} i */
function frameLength(bytes, i) {
	return (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
}

/** Round up to a power of two (ring math masks positions). */
function powerOfTwo(n) {
	let p = 1;
	while (p < n) p *= 2;
	return p;
}

/**
 * Allocate the SharedArrayBuffer for one ring direction.
 * @param {number} dataBytes requested capacity; rounded up to a power of two
 */
export function createRelayRingBuffer(dataBytes) {
	return new SharedArrayBuffer(HEADER_BYTES + powerOfTwo(Math.max(1024, dataBytes)));
}

/**
 * The producing side of one ring. Exactly one writer may exist per buffer.
 */
export class RingWriter {
	/**
	 * @param {SharedArrayBuffer} sab
	 * @param {{
	 *   maxPendingBytes?: number,
	 *   maxPendingAgeMs?: number,
	 *   now?: () => number,
	 *   setTimer?: (callback: () => void, delayMs: number) => any,
	 *   clearTimer?: (handle: any) => void,
	 *   onOverflow?: (event: { reason: 'bytes' | 'age', droppedBytes: number, pendingAgeMs: number, maxPendingBytes: number, maxPendingAgeMs: number }) => void
	 * }} [options]
	 */
	constructor(sab, options = {}) {
		this.i32 = new Int32Array(sab, 0, HEADER_I32_LEN);
		this.data = new Uint8Array(sab, HEADER_BYTES);
		this.cap = this.data.length;
		this.mask = this.cap - 1;
		/** Bytes accepted but not yet in the ring (consumer lagging). @type {Array<Uint8Array | undefined>} */
		this.pending = [];
		// Deque head: completed entries are cleared and advanced in O(1), then the
		// array is reset when empty. Array.shift() made a long spill drain O(n^2).
		this.pendingHead = 0;
		this.pendingOffset = 0; // consumed prefix of pending[0]
		this.pendingBytes = 0;
		this.pendingSince = 0;
		this.maxPendingBytes = options.maxPendingBytes ?? Infinity;
		this.maxPendingAgeMs = options.maxPendingAgeMs ?? Infinity;
		// The age ceiling is a steady-state STALL detector, and it is only
		// sound because a writer is never handed frames for a consumer that
		// has not attached yet. The primary gates its fan-out on the worker's
		// relay-attached signal, so a booting worker's ring stays empty
		// however long its module evaluation, init hook and warmup take, and
		// a backlog here always means a consumer that was reading and stopped.
		// Bounding that boot phase from inside this writer instead - a second,
		// longer deadline - was tried and is wrong: no deadline can be both
		// long enough for a legitimately slow boot and short enough to be
		// worth having, because the writer cannot see the difference between
		// a slow boot and a dead one. The primary can, so it decides.
		this._now = options.now ?? monotonicNow;
		this._setTimer = options.setTimer ?? setTimer;
		this._clearTimer = options.clearTimer ?? clearTimer;
		this.onOverflow = options.onOverflow ?? null;
		this.ageTimer = null;
		this.flushArmed = false;
		this.needsNotify = false;
		this.closed = false;
		/**
		 * The raw READ_IDX observed by the last _push that could not fit all
		 * its bytes. The flush wait MUST register against this observation:
		 * waiting on a fresher load would miss a consumer advance (and its
		 * one notify) landing between the failed push and the registration,
		 * leaving the flush parked forever while bytes queue behind it.
		 */
		this.readSnapshot = 0;
	}

	/**
	 * Append framed bytes to the stream. Never blocks and never reorders:
	 * whatever does not fit right now is queued (copied so scratch buffers are
	 * never aliased) and flushed as the consumer frees space. Call `notify()` or
	 * `flushNotify()` after a batch of writes to wake the reader.
	 * @param {Uint8Array} bytes
	 */
	write(bytes) {
		if (this.closed) return false;
		// The ceiling bounds the BACKLOG - what this peer has failed to drain -
		// and it is decided BEFORE anything is handed to the ring. Both halves of
		// that sentence were wrong, and each one alone was enough to quarantine a
		// healthy peer:
		//
		//   - It measured backlog PLUS the frame being handed over, so a peer one
		//     byte behind was blamed for a large publish it had not seen; and on
		//     an EMPTY ring the same test ran against the frame alone, so a peer
		//     with nothing queued at all was quarantined for being handed
		//     something big. Quarantine is a peer-fault action, and neither of
		//     those is a peer fault. A frame larger than the ring is what the
		//     byte-stream design exists to carry - it streams through in pieces.
		//   - The decision came AFTER `_push` had already committed part of the
		//     frame, so a refusal left a truncated prefix in the shared ring and
		//     every later frame on that peer misframed. Nothing surfaced it
		//     because the refusal also closed the writer for good.
		//
		// The backlog can therefore exceed the ceiling by at most ONE admitted
		// frame; bounding that frame is the sender's job, not this one's.
		if (this.pendingBytes > 0) {
			const crossed = this._ageCeilingCrossed();
			if (crossed !== null) {
				return this._overflow(crossed, bytes.length);
			}
			if (this.pendingBytes > this.maxPendingBytes) {
				return this._overflow('bytes', bytes.length);
			}
			// Something is already queued: copy and append behind it (order, scratch-safe).
			this._queue(bytes);
			this.pendingBytes += bytes.length;
			this._armFlush();
			return true;
		}
		const n = this._push(bytes, 0);
		if (n < bytes.length) {
			// Copy only the unpushed tail so scratch buffers are never aliased in pending.
			this._queue(bytes.subarray(n));
			this.pendingOffset = 0;
			this.pendingBytes = bytes.length - n;
			this.pendingSince = this._now();
			this._armAgeLimit();
			this._armFlush();
		}
		return true;
	}

	/**
	 * Own every queued byte, including Buffer inputs whose slice() aliases
	 * the source. Pack small writes into the last block so a burst needs
	 * one allocation and one eventual ring copy per block, not per frame.
	 * @param {Uint8Array} bytes
	 */
	_queue(bytes) {
		const last = this.pending.length - 1;
		const tail = this.pending[last];
		if (tail && tail.byteLength + bytes.byteLength <= tail.buffer.byteLength) {
			const extended = new Uint8Array(tail.buffer, 0, tail.byteLength + bytes.byteLength);
			extended.set(bytes, tail.byteLength);
			this.pending[last] = extended;
		} else if (bytes.length >= 4096) {
			this.pending.push(new Uint8Array(bytes));
		} else {
			const block = new Uint8Array(new ArrayBuffer(16384), 0, bytes.length);
			block.set(bytes);
			this.pending.push(block);
		}
	}

	/**
	 * Forward a nonempty run of complete, validated frames from RingReader.
	 * The sole writer can reserve space by observation: a concurrent reader
	 * can only increase the available space. On spill, keep the ordinary
	 * per-frame backlog limit and never commit part of a refused frame.
	 * @param {Uint8Array} frames
	 */
	writeFrames(frames) {
		if (this.closed) return false;
		if (this.pendingBytes === 0) {
			const used = (Atomics.load(this.i32, WRITE_IDX) - Atomics.load(this.i32, READ_IDX)) >>> 0;
			if (frames.length <= this.cap - used) return this.write(frames);
		}
		for (let i = 0; i < frames.length;) {
			const end = i + 4 + frameLength(frames, i);
			if (!this.write(frames.subarray(i, end))) return false;
			i = end;
		}
		return true;
	}

	/**
	 * Whether `write()` would admit a frame without overflowing/closing the ring.
	 * Read-only: never mutates backlog state or invokes `onOverflow`.
	 * @returns {boolean}
	 */
	canWrite() {
		if (this.closed) return false;
		if (this.pendingBytes > 0) {
			if (this._ageCeilingCrossed() !== null) return false;
			if (this.pendingBytes > this.maxPendingBytes) return false;
		}
		return true;
	}

	/**
	 * Wake the reader if parked (`READER_WAITING !== 0`). One notify covers every
	 * write since the last one. Seq-cst ordering against `_push`'s `WRITE_IDX`
	 * store and the reader's Dekker store/load prevents lost wakeups.
	 */
	notify() {
		this.needsNotify = false;
		if (Atomics.load(this.i32, READER_WAITING) !== 0) {
			return Atomics.notify(this.i32, WRITE_IDX, 1);
		}
		return 0;
	}

	/**
	 * Notify the reader only if bytes were pushed since the last notify.
	 * Useful for batched fan-out loops that touch a subset of peer rings.
	 */
	flushNotify() {
		if (!this.needsNotify) return 0;
		return this.notify();
	}

	/** Unblock any pending waits and refuse further writes. */
	close() {
		this.closed = true;
		this.needsNotify = false;
		this.pending.length = 0;
		this.pendingHead = 0;
		this.pendingOffset = 0;
		this.pendingBytes = 0;
		this.pendingSince = 0;
		if (this.ageTimer !== null) {
			this._clearTimer(this.ageTimer);
			this.ageTimer = null;
		}
		Atomics.store(this.i32, WRITER_WAITING, 0);
		// Unconditionally wake both indices so no parked waiter can hang on teardown.
		Atomics.notify(this.i32, WRITE_IDX);
		Atomics.notify(this.i32, READ_IDX);
	}

	_pendingAge() {
		return this.pendingBytes > 0 ? Math.max(0, this._now() - this.pendingSince) : 0;
	}

	/**
	 * Whether the current backlog has crossed the age ceiling.
	 *
	 * ONE decision for the three places that can observe a spill - an incoming
	 * write, the age timer, and the flush wake. They used to repeat the
	 * comparison, and repeating it is how the flush wake came to be missed
	 * when the rule changed: that wake is the direct consequence of the
	 * consumer's drain, so the site that most needed the current rule was the
	 * one still applying the old one.
	 *
	 * @returns {'age' | null}
	 */
	_ageCeilingCrossed() {
		if (this.pendingBytes === 0) return null;
		return this._pendingAge() >= this.maxPendingAgeMs ? 'age' : null;
	}

	_overflow(reason, incomingBytes) {
		const event = {
			reason,
			droppedBytes: this.pendingBytes + incomingBytes,
			pendingAgeMs: this._pendingAge(),
			maxPendingBytes: this.maxPendingBytes,
			maxPendingAgeMs: this.maxPendingAgeMs
		};
		this.close();
		try { this.onOverflow?.(event); } catch {}
		return false;
	}

	_armAgeLimit() {
		if (this.ageTimer !== null || this.closed || this.pendingBytes === 0 || !Number.isFinite(this.maxPendingAgeMs)) return;
		const remaining = Math.max(0, this.maxPendingAgeMs - this._pendingAge());
		this.ageTimer = this._setTimer(() => {
			this.ageTimer = null;
			if (this.closed || this.pendingBytes === 0) return;
			const crossed = this._ageCeilingCrossed();
			if (crossed !== null) this._overflow(crossed, 0);
			else this._armAgeLimit();
		}, remaining);
		if (this.ageTimer?.unref) this.ageTimer.unref();
	}

	/**
	 * Copy as much of `bytes` (from `offset`) into the ring as fits.
	 * @returns {number} how many bytes were consumed from `offset`
	 */
	_push(bytes, offset) {
		const write = Atomics.load(this.i32, WRITE_IDX) >>> 0;
		const readRaw = Atomics.load(this.i32, READ_IDX);
		const read = readRaw >>> 0;
		const free = this.cap - ((write - read) >>> 0);
		const remaining = bytes.length - offset;
		const n = Math.min(free, remaining);
		// Ring can't take everything: snapshot the read position this verdict
		// was computed from, for the flush wait to register against.
		if (n < remaining) this.readSnapshot = readRaw;
		if (n === 0) return 0;
		const at = write & this.mask;
		const firstPart = Math.min(n, this.cap - at);
		this.data.set(bytes.subarray(offset, offset + firstPart), at);
		if (n > firstPart) {
			this.data.set(bytes.subarray(offset + firstPart, offset + n), 0);
		}
		Atomics.store(this.i32, WRITE_IDX, (write + n) | 0);
		this.needsNotify = true;
		return n;
	}

	_flushPending() {
		const crossed = this._ageCeilingCrossed();
		if (crossed !== null) {
			this._overflow(crossed, 0);
			return;
		}
		let pushed = false;
		while (this.pendingBytes > 0) {
			const head = this.pending[this.pendingHead];
			if (head === undefined) break;
			const n = this._push(head, this.pendingOffset);
			if (n === 0) break;
			pushed = true;
			// The consumer freed space, so this peer is draining. The age ceiling
			// is a STALL detector, and without this it was stamped once when the
			// backlog opened and never touched again - so it measured "the backlog
			// has been non-empty since", and quarantined a peer that was draining
			// steadily while staying continuously behind. Re-stamping on real
			// progress makes it mean what its name says.
			this.pendingSince = this._now();
			this.pendingOffset += n;
			this.pendingBytes -= n;
			if (this.pendingOffset >= head.length) {
				this.pending[this.pendingHead] = undefined;
				this.pendingHead++;
				this.pendingOffset = 0;
			}
		}
		if (this.pendingBytes === 0) {
			this.pending.length = 0;
			this.pendingHead = 0;
			this.pendingSince = 0;
			if (this.ageTimer !== null) {
				this._clearTimer(this.ageTimer);
				this.ageTimer = null;
			}
		}
		if (pushed) this.notify();
		if (this.pendingBytes > 0) this._armFlush();
	}

	_armFlush() {
		if (this.flushArmed || this.closed) return;
		this.flushArmed = true;
		const resume = () => {
			Atomics.store(this.i32, WRITER_WAITING, 0);
			this.flushArmed = false;
			if (this.closed) return;
			this._flushPending();
		};
		// Dekker protocol: publish WRITER_WAITING = 1 BEFORE re-reading READ_IDX.
		// Seq-cst guarantees either we see the consumer's READ_IDX advance here,
		// or the consumer sees WRITER_WAITING === 1 after its READ_IDX store and
		// invokes Atomics.notify(READ_IDX).
		Atomics.store(this.i32, WRITER_WAITING, 1);
		const currentRead = Atomics.load(this.i32, READ_IDX);
		if (currentRead !== this.readSnapshot) {
			Atomics.store(this.i32, WRITER_WAITING, 0);
			microtask(resume);
			return;
		}
		const res = Atomics.waitAsync(this.i32, READ_IDX, currentRead);
		if (res.async) res.value.then(resume);
		else {
			Atomics.store(this.i32, WRITER_WAITING, 0);
			microtask(resume);
		}
	}
}

/**
 * The consuming side of one ring. Exactly one reader may exist per buffer.
 * With batchFrames, a forwarder receives runs of complete frames from one
 * refill. Otherwise emits each complete frame (INCLUDING its 4-byte length prefix, so a
 * forwarder can re-write it verbatim) to `onFrame` in stream order.
 * Note: `frame` passed to `onFrame` is a borrowed view valid for the synchronous
 * duration of the callback; callers retaining bytes asynchronously must copy.
 */
export class RingReader {
	/**
	 * @param {SharedArrayBuffer} sab
	 * @param {(frame: Uint8Array) => void} onFrame
	 * @param {{
	 *   maxFrameBytes?: number,
	 *   onOversized?: (event: { declaredBytes: number, maxFrameBytes: number }) => void,
	 *   batchFrames?: boolean,
	 *   onDrainStart?: () => void,
	 *   onDrainEnd?: () => void
	 * }} [options]
	 */
	constructor(sab, onFrame, options = {}) {
		this.i32 = new Int32Array(sab, 0, HEADER_I32_LEN);
		this.data = new Uint8Array(sab, HEADER_BYTES);
		this.cap = this.data.length;
		this.mask = this.cap - 1;
		this.onFrame = onFrame;
		this.batchFrames = options.batchFrames === true;
		/**
		 * Largest frame this reader will reassemble. The accumulator grows to hold
		 * a WHOLE frame before the consumer ever sees it - that is how a frame
		 * larger than the ring streams through - so a cap at the sender is only a
		 * policy until the reader also refuses to allocate for one. The boot
		 * driver sets this to a generous multiple of the sender's ENVELOPE
		 * ceiling, because a frame also carries the topic, event, payload and
		 * stream stamps (and the sender measured UTF-16 length, not encoded
		 * bytes); a frame past even that margin means a peer not applying the
		 * ceiling, or a corrupt stream, and neither is worth an unbounded
		 * allocation.
		 */
		this.maxFrameBytes = options.maxFrameBytes ?? Infinity;
		this.onOversized = options.onOversized ?? null;
		this.onDrainStart = options.onDrainStart ?? null;
		this.onDrainEnd = options.onDrainEnd ?? null;
		/** Direct-parse entry buffer (used by unit tests calling `_parse()`). @type {Uint8Array | null} */
		this.acc = null;
		/** 1..3 header bytes straddling a drain boundary. */
		this._hdrBuf = new Uint8Array(4);
		this._hdrLen = 0;
		/** Exact-sized reassembly buffer for one frame straddling ring refills. @type {Uint8Array | null} */
		this._partial = null;
		this._partialPos = 0;
		/** Reusable ring-drain scratch buffer (grown lazily up to `this.cap`). @type {Uint8Array | null} */
		this._drainBuf = null;
		this.closed = false;
		this.waiting = false;
	}

	/** Begin draining; returns immediately, wakes on producer notify. */
	start() {
		this._drain();
	}

	/** Unblock the pending wait and stop. */
	close() {
		this.closed = true;
		this.acc = null;
		this._partial = null;
		this._partialPos = 0;
		this._hdrLen = 0;
		this._drainBuf = null;
		Atomics.store(this.i32, READER_WAITING, 0);
		// Unconditionally wake both indices so no parked waiter can hang on teardown.
		Atomics.notify(this.i32, WRITE_IDX);
		Atomics.notify(this.i32, READ_IDX);
	}

	/**
	 * Copy `count` bytes starting at `ringRead` from the circular SAB into `buf`.
	 * @param {Uint8Array} buf
	 * @param {number} dstOffset
	 * @param {number} ringRead
	 * @param {number} count
	 */
	_copyFromRing(buf, dstOffset, ringRead, count) {
		const at = ringRead & this.mask;
		const firstPart = Math.min(count, this.cap - at);
		buf.set(this.data.subarray(at, at + firstPart), dstOffset);
		if (count > firstPart) {
			buf.set(this.data.subarray(0, count - firstPart), dstOffset + firstPart);
		}
	}

	/** @param {number} size */
	_ensureDrainBuf(size) {
		if (this._drainBuf === null || this._drainBuf.byteLength < size) {
			this._drainBuf = new Uint8Array(Math.min(this.cap, powerOfTwo(size)));
		}
		return this._drainBuf;
	}

	_drain() {
		if (this.closed) return;
		let writeRaw = 0;
		let drained = false;
		try {
			for (;;) {
				writeRaw = Atomics.load(this.i32, WRITE_IDX);
				const write = writeRaw >>> 0;
				const read = Atomics.load(this.i32, READ_IDX) >>> 0;
				const avail = (write - read) >>> 0;
				if (avail === 0) break;
				if (!drained) {
					drained = true;
					if (this.onDrainStart !== null) {
						try { this.onDrainStart(); } catch { /* never wedge the drain */ }
					}
					if (this.closed) return;
				}
				// Copy everything out and free the ring space immediately (the
				// producer's flush wait wakes on this advance), then parse frames
				// from the private copy - framing never holds ring space hostage.
				let completedPartial = null;
				let tailLen = 0;
				/** @type {Uint8Array | null} */
				let tailBuf = null;
				if (this._partial !== null) {
					// O(K) linear straddling reassembly: copy directly from the ring
					// into the single exact-sized frame buffer without re-allocating.
					const need = this._partial.length - this._partialPos;
					const take = Math.min(avail, need);
					this._copyFromRing(this._partial, this._partialPos, read, take);
					this._partialPos += take;
					if (this._partialPos === this._partial.length) {
						completedPartial = this._partial;
						this._partial = null;
						this._partialPos = 0;
					}
					tailLen = avail - take;
					if (tailLen > 0) {
						tailBuf = this._ensureDrainBuf(tailLen);
						this._copyFromRing(tailBuf, 0, (read + take) >>> 0, tailLen);
					}
				} else {
					tailLen = avail;
					tailBuf = this._ensureDrainBuf(avail);
					this._copyFromRing(tailBuf, 0, read, avail);
				}
				Atomics.store(this.i32, READ_IDX, (read + avail) | 0);
				if (Atomics.load(this.i32, WRITER_WAITING) !== 0) {
					Atomics.notify(this.i32, READ_IDX, 1);
				}
				if (completedPartial !== null) {
					try {
						this.onFrame(completedPartial);
					} catch {
						// A throwing consumer must not wedge the stream; the frame
						// boundary is intact, continue with the next frame.
					}
					if (this.closed) return;
				}
				if (tailLen > 0) {
					this._parseChunk(/** @type {Uint8Array} */ (tailBuf).subarray(0, tailLen));
					if (this.closed) return;
				}
			}
		} finally {
			if (drained && this.onDrainEnd !== null) {
				try { this.onDrainEnd(); } catch { /* never wedge the drain */ }
			}
		}
		if (!this.closed) this._armWait(writeRaw);
	}

	_parse() {
		const buf = this.acc;
		if (buf === null || buf.length === 0) {
			this.acc = null;
			return;
		}
		this.acc = null;
		this._parseChunk(buf);
	}

	/** @param {Uint8Array} chunk */
	_parseChunk(chunk) {
		let offset = 0;
		if (this._partial !== null) {
			const buf = this._partial;
			const need = buf.length - this._partialPos;
			const take = Math.min(need, chunk.length);
			buf.set(chunk.subarray(0, take), this._partialPos);
			this._partialPos += take;
			offset += take;
			if (this._partialPos < buf.length) return;
			this._partial = null;
			this._partialPos = 0;
			try {
				this.onFrame(buf);
			} catch {
				// Stream boundary intact; continue with the next frame.
			}
			if (this.closed) return;
		}
		if (this._hdrLen > 0 && offset < chunk.length) {
			const needHdr = 4 - this._hdrLen;
			const takeHdr = Math.min(needHdr, chunk.length - offset);
			for (let i = 0; i < takeHdr; i++) this._hdrBuf[this._hdrLen + i] = chunk[offset + i];
			this._hdrLen += takeHdr;
			offset += takeHdr;
			if (this._hdrLen < 4) return;
			this._hdrLen = 0;
			const len =
				(this._hdrBuf[0] | (this._hdrBuf[1] << 8) | (this._hdrBuf[2] << 16) | (this._hdrBuf[3] << 24)) >>> 0;
			if (len > this.maxFrameBytes) {
				try { this.onOversized?.({ declaredBytes: len, maxFrameBytes: this.maxFrameBytes }); } catch { /* never wedge the drain */ }
				this.close();
				return;
			}
			const buf = new Uint8Array(4 + len);
			buf[0] = this._hdrBuf[0];
			buf[1] = this._hdrBuf[1];
			buf[2] = this._hdrBuf[2];
			buf[3] = this._hdrBuf[3];
			const takeBody = Math.min(len, chunk.length - offset);
			if (takeBody > 0) buf.set(chunk.subarray(offset, offset + takeBody), 4);
			offset += takeBody;
			if (takeBody < len) {
				this._partial = buf;
				this._partialPos = 4 + takeBody;
				return;
			}
			try {
				this.onFrame(buf);
			} catch {
				// Stream boundary intact; continue with the next frame.
			}
			if (this.closed) return;
		}
		while (offset < chunk.length) {
			const rem = chunk.length - offset;
			if (rem < 4) {
				for (let i = 0; i < rem; i++) this._hdrBuf[i] = chunk[offset + i];
				this._hdrLen = rem;
				return;
			}
			// Unsigned. `|` yields a SIGNED 32-bit result, so a prefix with bit 31
			// set decoded NEGATIVE - and a negative length passes every guard
			// below: it is not greater than the ceiling, so the oversized refusal
			// is skipped; `rem - 4 < len` is false against a negative, so the
			// wait-for-more-bytes branch never fires; and `offset += 4 + len`
			// drives the parse offset deeply negative. Read as unsigned, the same
			// bytes are simply an enormous frame, which the ceiling refuses before
			// allocating.
			const len = frameLength(chunk, offset);
			if (len > this.maxFrameBytes) {
				// Decided from the length PREFIX, before allocating: the point is
				// not to allocate for it. Stopping the reader is the honest answer -
				// the stream cannot be resynchronised past a frame this side refuses
				// to hold, and continuing would mean reassembling it anyway just to
				// skip it.
				try { this.onOversized?.({ declaredBytes: len, maxFrameBytes: this.maxFrameBytes }); } catch { /* never wedge the drain */ }
				this.close();
				return;
			}
			if (rem - 4 < len) {
				const buf = new Uint8Array(4 + len);
				buf.set(chunk.subarray(offset, chunk.length), 0);
				this._partial = buf;
				this._partialPos = rem;
				return;
			}
			const start = offset;
			offset += 4 + len;
			// A forwarder can copy this whole run before the next refill.
			// Let the outer loop handle partial or oversized tails after the
			// complete prefix has reached every eligible peer.
			if (this.batchFrames) {
				while (offset + 4 <= chunk.length) {
					const next = frameLength(chunk, offset);
					if (next > this.maxFrameBytes || next > chunk.length - offset - 4) break;
					offset += 4 + next;
				}
			}
			const frame = chunk.subarray(start, offset);
			try {
				this.onFrame(frame);
			} catch {
				// A throwing consumer must not wedge the stream; the frame
				// boundary is intact, continue with the next frame.
			}
			if (this.closed) return;
		}
	}

	/**
	 * Park until the producer advances the write position past the value the
	 * empty verdict was computed from. Uses Dekker store-load ordering with
	 * `READER_WAITING` so producer `notify()` can skip `Atomics.notify` when the
	 * reader is actively draining without ever risking a lost wakeup.
	 * @param {number} expectedWrite raw WRITE_IDX observed when avail hit 0
	 */
	_armWait(expectedWrite) {
		if (this.waiting || this.closed) return;
		this.waiting = true;
		const resume = () => {
			Atomics.store(this.i32, READER_WAITING, 0);
			this.waiting = false;
			if (this.closed) return;
			this._drain();
		};
		// Dekker protocol: publish READER_WAITING = 1 BEFORE re-reading WRITE_IDX.
		Atomics.store(this.i32, READER_WAITING, 1);
		const currentWrite = Atomics.load(this.i32, WRITE_IDX);
		if (currentWrite !== expectedWrite) {
			Atomics.store(this.i32, READER_WAITING, 0);
			microtask(resume);
			return;
		}
		const res = Atomics.waitAsync(this.i32, WRITE_IDX, currentWrite);
		if (res.async) res.value.then(resume);
		else {
			Atomics.store(this.i32, READER_WAITING, 0);
			microtask(resume);
		}
	}
}

// --- Relay frame codec -------------------------------------------------------
//
// [u32le frameLen][u8 kind][body]; frameLen counts kind + body.
// kind 1 (publish):        [u8 flags][u16le topicLen][topic]
//                          [u32le envelopeLen][envelope]
//                          [f64le seq]?[u16le capLen][capability]?
//                          [u16le eventLen][event]?[u32le dataLen][dataJson]?
//                          [u32le origin][f64le ord][f64le birth]?[f64le generation]?
//   flags: bit0 compress, bit1 has seq, bit2 has capability, bit3 has event,
//          bit4 has data, bit5 has origin+ord+birth (one flag: the three are
//          stamped together by the sending worker or not at all), bit6 has generation,
//          bit7 has uint32 replay epoch.
//   ord/birth are f64 rather than u32: a long-lived high-rate topic can relay
//   past 2^32 frames, and birth is a fractional-ms clock reading.
// kind 2 (publish-batched): [u8 flags(bit0 compress)][u32le len][eventsJson]
//   (its per-event origin/ord/birth ride inside the JSON)
// kind 3 (publish-coalesced): [u8 flags(0)][u16le topicLen][topic]
//                          [u16le eventLen][event][u32le keyLen][key]
//                          [u32le dataLen][dataJson]
//   No seq and no stream stamps: a coalesced value is latest-wins and
//   unsequenced, so it takes no place in the topic's relay stream.

const KIND_PUBLISH = 1;
const KIND_PUBLISH_BATCHED = 2;
const KIND_PUBLISH_COALESCED = 3;
// Process-internal wire-publish variant: `data` already rides inside `envelope`'s
// `"data":` field, so the sender skips a second `JSON.stringify(data)` and duplicate
// UTF-8 payload bytes; the receiver extracts `JSON.parse(envelope).data` once.
const KIND_PUBLISH_WIRE = 4;
const TRACEPARENT_BYTES = 55;
export const MAX_RELAY_TRACE_BYTES = TRACEPARENT_BYTES + 512;

/** Keep non-string TextEncoder coercion at its original position. @param {any} value @returns {string | Uint8Array} */
function prepareRelayText(value) { return typeof value === 'string' ? value : textEncoder.encode(value); }
/** @param {string | Uint8Array} value */
function relayTextBytes(value) { return typeof value === 'string' ? Buffer.byteLength(value) : value.length; }
/** @param {Uint8Array} out @param {Buffer} view @param {number} offset @param {string | Uint8Array} value @param {number} bytes */
function writeRelayText(out, view, offset, value, bytes) {
	if (typeof value === 'string') view.write(value, offset, bytes, 'utf8');
	else out.set(value, offset);
}

/**
 * Shared publish frame writer. When `scratch` is true, encodes into the module's
 * reusable scratch buffer (valid until the next scratch encode); otherwise allocates
 * an exact, independent, transferable `Uint8Array`. When `dataInEnvelope` is true
 * and `data !== undefined`, uses `KIND_PUBLISH_WIRE` to avoid double JSON.
 */
function writePublishFrame(scratch, dataInEnvelope, topic, envelope, compress, seq, capability, event, data, origin, ord, birth, generation, epoch) {
	const topicB = prepareRelayText(topic), topicBytes = relayTextBytes(topicB);
	const envB = prepareRelayText(envelope), envBytes = relayTextBytes(envB);
	const hasSeq = typeof seq === 'number';
	const hasEpoch = typeof epoch === 'number' && Number.isInteger(epoch) && epoch >= 0 && epoch <= 0xffffffff;
	const capB = capability !== undefined ? prepareRelayText(capability) : null;
	const capBytes = capB === null ? 0 : relayTextBytes(capB);
	const eventB = event !== undefined ? prepareRelayText(event) : null;
	const eventBytes = eventB === null ? 0 : relayTextBytes(eventB);
	const hasData = data !== undefined;
	const useWireKind = dataInEnvelope && hasData;
	const dataB = hasData && !useWireKind ? prepareRelayText(JSON.stringify(data)) : null;
	const dataBytes = dataB === null ? 0 : relayTextBytes(dataB);
	const hasOrigin = typeof origin === 'number' && typeof ord === 'number' && typeof birth === 'number';
	const hasGeneration = hasOrigin && Number.isSafeInteger(generation) && generation > 0;
	if (generation !== undefined && !hasGeneration) throw new RangeError('Relay stream generation must be a positive safe integer with origin metadata');
	let len = 1 + 1 + 2 + topicBytes + 4 + envBytes;
	if (hasSeq) len += 8;
	if (capB !== null) len += 2 + capBytes;
	if (eventB !== null) len += 2 + eventBytes;
	if (dataB !== null) len += 4 + dataBytes;
	if (hasOrigin) len += 4 + 8 + 8;
	if (hasGeneration) len += 8;
	if (hasEpoch) len += 4;
	const total = 4 + len;
	let out;
	let view;
	let dv;
	if (scratch) {
		const acquired = acquireEncodeScratch(total);
		out = acquired.out;
		view = acquired.view;
		dv = acquired.dv;
	} else {
		out = new Uint8Array(total);
		view = Buffer.from(out.buffer, 0, total);
		dv = new DataView(out.buffer, 0, total);
	}
	dv.setUint32(0, len, true);
	out[4] = useWireKind ? KIND_PUBLISH_WIRE : KIND_PUBLISH;
	out[5] =
		(compress ? 1 : 0) |
		(hasSeq ? 2 : 0) |
		(capB !== null ? 4 : 0) |
		(eventB !== null ? 8 : 0) |
		(hasData ? 16 : 0) |
		(hasOrigin ? 32 : 0) |
		(hasGeneration ? 64 : 0) |
		(hasEpoch ? 128 : 0);
	let o = 6;
	dv.setUint16(o, topicBytes, true); o += 2;
	writeRelayText(out, view, o, topicB, topicBytes); o += topicBytes;
	dv.setUint32(o, envBytes, true); o += 4;
	writeRelayText(out, view, o, envB, envBytes); o += envBytes;
	if (hasSeq) { dv.setFloat64(o, /** @type {number} */ (seq), true); o += 8; }
	if (capB !== null) { dv.setUint16(o, capBytes, true); o += 2; writeRelayText(out, view, o, capB, capBytes); o += capBytes; }
	if (eventB !== null) { dv.setUint16(o, eventBytes, true); o += 2; writeRelayText(out, view, o, eventB, eventBytes); o += eventBytes; }
	if (dataB !== null) { dv.setUint32(o, dataBytes, true); o += 4; writeRelayText(out, view, o, dataB, dataBytes); o += dataBytes; }
	if (hasOrigin) {
		dv.setUint32(o, /** @type {number} */ (origin), true); o += 4;
		dv.setFloat64(o, /** @type {number} */ (ord), true); o += 8;
		dv.setFloat64(o, /** @type {number} */ (birth), true); o += 8;
	}
	if (hasGeneration) { dv.setFloat64(o, generation, true); o += 8; }
	if (hasEpoch) { dv.setUint32(o, /** @type {number} */ (epoch), true); o += 4; }
	return scratch ? out.subarray(0, total) : out;
}

/**
 * Encode one relayed publish. Field semantics identical to the postMessage
 * form batchRelay ships. `data` must be JSON-serializable (it is by
 * construction: the envelope carrying the same value is already a JSON
 * string); a value that cannot stringify makes this THROW, and the caller
 * falls back to the structured-clone path for that message.
 */
export function encodePublishFrame(topic, envelope, compress, seq, capability, event, data, origin, ord, birth, generation, epoch) {
	return writePublishFrame(false, false, topic, envelope, compress, seq, capability, event, data, origin, ord, birth, generation, epoch);
}

/**
 * Hot-path publish frame encoder using the reusable scratch buffer.
 * Returned view is valid only until the next scratch encode call.
 */
export function encodePublishFrameScratch(topic, envelope, compress, seq, capability, event, data, origin, ord, birth, generation, epoch, dataInEnvelope = false) {
	return writePublishFrame(true, dataInEnvelope, topic, envelope, compress, seq, capability, event, data, origin, ord, birth, generation, epoch);
}

/**
 * Shared batched publish frame writer.
 * @param {boolean} scratch
 * @param {any} events
 * @param {boolean} [compress]
 */
function writePublishBatchedFrame(scratch, events, compress) {
	const eventsJson = JSON.stringify(events) ?? '';
	const eventsBytes = Buffer.byteLength(eventsJson);
	const len = 1 + 1 + 4 + eventsBytes;
	const total = 4 + len;
	let out;
	let view;
	let dv;
	if (scratch) {
		const acquired = acquireEncodeScratch(total);
		out = acquired.out;
		view = acquired.view;
		dv = acquired.dv;
	} else {
		out = new Uint8Array(total);
		view = Buffer.from(out.buffer, 0, total);
		dv = new DataView(out.buffer, 0, total);
	}
	dv.setUint32(0, len, true);
	out[4] = KIND_PUBLISH_BATCHED;
	out[5] = compress ? 1 : 0;
	dv.setUint32(6, eventsBytes, true);
	view.write(eventsJson, 10, eventsBytes, 'utf8');
	return scratch ? out.subarray(0, total) : out;
}

/**
 * Encode one wire-level batched relay (`platform.publishBatched`). Throws if
 * `events` cannot stringify; the caller falls back to structured clone.
 */
export function encodePublishBatchedFrame(events, compress) {
	return writePublishBatchedFrame(false, events, compress);
}

/**
 * Hot-path batched publish encoder using the reusable scratch buffer.
 * Returned view is valid only until the next scratch encode call.
 */
export function encodePublishBatchedFrameScratch(events, compress) {
	return writePublishBatchedFrame(true, events, compress);
}

/**
 * Shared coalesced frame writer.
 * @param {boolean} scratch
 * @param {string} topic
 * @param {string} event
 * @param {string} key
 * @param {string} json
 */
function writePublishCoalescedFrame(scratch, topic, event, key, json) {
	const topicB = prepareRelayText(topic), topicBytes = relayTextBytes(topicB);
	const eventB = prepareRelayText(event), eventBytes = relayTextBytes(eventB);
	const keyB = prepareRelayText(key), keyBytes = relayTextBytes(keyB);
	const dataB = prepareRelayText(json), dataBytes = relayTextBytes(dataB);
	const len = 1 + 1 + 2 + topicBytes + 2 + eventBytes + 4 + keyBytes + 4 + dataBytes;
	const total = 4 + len;
	let out;
	let view;
	let dv;
	if (scratch) {
		const acquired = acquireEncodeScratch(total);
		out = acquired.out;
		view = acquired.view;
		dv = acquired.dv;
	} else {
		out = new Uint8Array(total);
		view = Buffer.from(out.buffer, 0, total);
		dv = new DataView(out.buffer, 0, total);
	}
	dv.setUint32(0, len, true);
	out[4] = KIND_PUBLISH_COALESCED;
	out[5] = 0;
	let o = 6;
	dv.setUint16(o, topicBytes, true); o += 2;
	writeRelayText(out, view, o, topicB, topicBytes); o += topicBytes;
	dv.setUint16(o, eventBytes, true); o += 2;
	writeRelayText(out, view, o, eventB, eventBytes); o += eventBytes;
	dv.setUint32(o, keyBytes, true); o += 4;
	writeRelayText(out, view, o, keyB, keyBytes); o += keyBytes;
	dv.setUint32(o, dataBytes, true); o += 4;
	writeRelayText(out, view, o, dataB, dataBytes);
	return scratch ? out.subarray(0, total) : out;
}

/**
 * Encode one relay-only coalesced value (`platform.relayCoalesced`). `json` is
 * the value already serialized by the sender, so this never throws on data.
 * @param {string} topic
 * @param {string} event
 * @param {string} key  the caller's coalesce key, '' when none
 * @param {string} json
 */
export function encodePublishCoalescedFrame(topic, event, key, json) {
	return writePublishCoalescedFrame(false, topic, event, key, json);
}

/**
 * Hot-path coalesced frame encoder using the reusable scratch buffer.
 * Returned view is valid only until the next scratch encode call.
 * @param {string} topic
 * @param {string} event
 * @param {string} key
 * @param {string} json
 */
export function encodePublishCoalescedFrameScratch(topic, event, key, json) {
	return writePublishCoalescedFrame(true, topic, event, key, json);
}

/**
 * All payload fields are length-delimited. Only traced publishes append a
 * normalized version-00 traceparent (55 ASCII bytes) and optional tracestate.
 * Reuse the encoder's scratch space unless the extra bytes require growth.
 * @param {Uint8Array} frame
 * @param {{ traceparent: string, tracestate?: string }} context
 */
export function appendRelayTrace(frame, context) {
	const carrier = context.traceparent + (context.tracestate ?? '');
	const size = frame.byteLength + carrier.length;
	const { out, view, dv } = acquireEncodeScratch(size);
	if (out.buffer !== frame.buffer || out.byteOffset !== frame.byteOffset) out.set(frame);
	view.write(carrier, frame.byteLength, carrier.length, 'ascii');
	dv.setUint32(0, size - 4, true);
	return out.subarray(0, size);
}

/** @param {Uint8Array} frame @param {number} offset @param {Record<string, any>} message */
function readRelayTrace(frame, offset, message) {
	const bytes = frame.byteLength - offset;
	if (bytes >= TRACEPARENT_BYTES && bytes <= MAX_RELAY_TRACE_BYTES) {
		const carrier = textDecoder.decode(frame.subarray(offset));
		const traceparent = carrier.slice(0, TRACEPARENT_BYTES);
		message.traceContext = bytes === TRACEPARENT_BYTES ? { traceparent } : { traceparent, tracestate: carrier.slice(TRACEPARENT_BYTES) };
	}
	return message;
}

/**
 * Decode a complete frame (as emitted by RingReader, length prefix included)
 * back into the exact message shape the postMessage relay path dispatches.
 * Returns null for an unrecognized kind (skip - the frame boundary is intact).
 */
export function decodeRelayFrame(frame) {
	const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	const kind = frame[4];
	if (kind === KIND_PUBLISH || kind === KIND_PUBLISH_WIRE) {
		const flags = frame[5];
		let o = 6;
		const topicLen = dv.getUint16(o, true); o += 2;
		const topic = textDecoder.decode(frame.subarray(o, o + topicLen)); o += topicLen;
		const envLen = dv.getUint32(o, true); o += 4;
		const envelope = textDecoder.decode(frame.subarray(o, o + envLen)); o += envLen;
		let seq;
		if (flags & 2) { seq = dv.getFloat64(o, true); o += 8; }
		let capability;
		if (flags & 4) {
			const n = dv.getUint16(o, true); o += 2;
			capability = textDecoder.decode(frame.subarray(o, o + n)); o += n;
		}
		let event;
		if (flags & 8) {
			const n = dv.getUint16(o, true); o += 2;
			event = textDecoder.decode(frame.subarray(o, o + n)); o += n;
		}
		let data;
		if (flags & 16) {
			if (kind === KIND_PUBLISH_WIRE) {
				data = JSON.parse(envelope).data;
			} else {
				const n = dv.getUint32(o, true); o += 4;
				data = JSON.parse(textDecoder.decode(frame.subarray(o, o + n))); o += n;
			}
		}
		let origin;
		let ord;
		let birth;
		if (flags & 32) {
			origin = dv.getUint32(o, true); o += 4;
			ord = dv.getFloat64(o, true); o += 8;
			birth = dv.getFloat64(o, true); o += 8;
		}
		let generation;
		if (flags & 64) { generation = dv.getFloat64(o, true); o += 8; }
		let epoch;
		if (flags & 128) { epoch = dv.getUint32(o, true); o += 4; }
		return readRelayTrace(frame, o, {
			type: 'publish',
			topic,
			envelope,
			compress: (flags & 1) !== 0,
			seq: flags & 2 ? seq : null,
			capability,
			event,
			data,
			origin,
			ord,
			birth,
			generation,
			epoch
		});
	}
	if (kind === KIND_PUBLISH_BATCHED) {
		const n = dv.getUint32(6, true);
		const events = JSON.parse(textDecoder.decode(frame.subarray(10, 10 + n)));
		return readRelayTrace(frame, 10 + n, { type: 'publish-batched', events, compress: (frame[5] & 1) !== 0 });
	}
	if (kind === KIND_PUBLISH_COALESCED) {
		let o = 6;
		const topicLen = dv.getUint16(o, true); o += 2;
		const topic = textDecoder.decode(frame.subarray(o, o + topicLen)); o += topicLen;
		const eventLen = dv.getUint16(o, true); o += 2;
		const event = textDecoder.decode(frame.subarray(o, o + eventLen)); o += eventLen;
		const keyLen = dv.getUint32(o, true); o += 4;
		const key = textDecoder.decode(frame.subarray(o, o + keyLen)); o += keyLen;
		const jsonLen = dv.getUint32(o, true); o += 4;
		const json = textDecoder.decode(frame.subarray(o, o + jsonLen));
		return readRelayTrace(frame, o + jsonLen, { type: 'publish-coalesced', topic, event, key, json });
	}
	return null;
}
