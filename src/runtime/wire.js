/**
 * Binary wire primitives for the `0x03` topic-PAYLOAD frame.
 *
 * The leading-byte demux on a WebSocket connection is:
 *   - `0x01` upload chunk  (svelte-realtime layer, client -> server, never inbound here)
 *   - `0x02` upload cancel (svelte-realtime layer, client -> server)
 *   - `0x03` binary topic frame (this module, server -> client)
 *
 * The `0x03` frame envelope, owned by the framework (not the plugin codec):
 *
 *   [0x03][schemaVersion:u8][topicId:varint][seq:varint][codec payload...]
 *   [0x03][schemaVersion|0x80:u8][topicId:varint][codec payload...]  (seq === 0, `wire.noseq:1`)
 *
 * `topicId` is the short id assigned by the server and advertised to the
 * client out-of-band (see the `wire-id` control frame): positive even integers
 * (`2, 4, 6...`) for per-connection allocations and positive odd integers
 * (`1, 3, 5...`) for server-wide shared cohorts. `seq` is the per-topic
 * monotonic sequence (0 means "no seq", matching the seq-less single-target
 * send and ingress paths). Toward a peer that negotiated `wire.noseq:1` a
 * sender sets bit 7 (`WIRE_FLAG_NO_SEQ = 0x80`) on `schemaVersion` and omits a
 * zero `seq` varint; every other peer gets the explicit `seq = 0` it parses.
 * Decoders accept both. The codec payload is opaque to the framework - a
 * plugin's `wire.encode` produced it and that plugin's `wire.decode` consumes
 * it.
 *
 * Integers use unsigned LEB128 varints. Division/multiplication (not bit
 * shifts) carry values past 2^31 so a long-lived per-topic `seq` never wraps
 * or corrupts. Floats use big-endian IEEE-754 single precision, matching the
 * big-endian convention of the upload frame builders.
 *
 * @module svelte-adapter-uws/src/runtime/wire
 */

/** Leading byte of a binary topic-PAYLOAD frame. */
export const WIRE_BINARY_TAG = 0x03;

/** Leading byte of a generation-stamped binary topic-PAYLOAD frame. */
export const WIRE_BINARY_GENERATION_TAG = 0x04;

/** Leading byte of a binary clock-sync ping/pong frame (provisional `liveness:1`). */
export const WIRE_CLOCK_SYNC_TAG = 0x05;

/** Bit 7 of `schemaVersion` on `0x03` frames: omits the `seq` varint (decodes as `seq = 0`). */
export const WIRE_FLAG_NO_SEQ = 0x80;

/**
 * Capability token for the bit-7 `0x03` layout (`PROTOCOL.md` sections 5.1 and
 * 6.1). A peer without it reads the `seq` varint unconditionally, so it is only
 * ever sent the explicit `seq = 0`.
 */
export const WIRE_NO_SEQ_CAP = 'wire.noseq:1';

/** Lower 7-bit mask extracting the plugin codec `schemaVersion` (`0..127`). */
export const WIRE_SCHEMA_VERSION_MASK = 0x7f;

/**
 * The version a frame carries for a codec; a codec without one uses zero. A
 * version beyond seven bits would reach the decoder as another one.
 * @param {any} version
 * @returns {number}
 */
export function validateSchemaVersion(version) {
	const carried = version & WIRE_SCHEMA_VERSION_MASK;
	if (carried !== (version ?? 0)) throw new RangeError('schemaVersion must be an integer from 0 through 127');
	return carried;
}

const ENC = /* @__PURE__ */ new TextEncoder();
// A leading U+FEFF is part of a length-delimited string, including a key.
const DEC = /* @__PURE__ */ new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Node and Bun read a slice of any byte array without a view of it, faster than
// a TextDecoder. The method is not documented, so it has to prove itself first.
const utf8Slice = /* @__PURE__ */ (() => {
	try {
		const slice = globalThis.Buffer.prototype.utf8Slice;
		return slice.call(Uint8Array.of(0, 0xef, 0xbb, 0xbf, 0xff, 0), 1, 5) === '\ufeff\ufffd' ? slice : null;
	} catch { return null; }
})();

// Up to this length building an ASCII string byte by byte is faster.
const ASCII_LOOP_BYTES = utf8Slice ? 12 : 16;

/** @param {Uint8Array} buf @param {number} start @param {number} end */
function decodeText(buf, start, end) {
	if (utf8Slice) {
		// Ill-formed bytes always turn into U+FFFD. Text without it is right.
		const text = utf8Slice.call(buf, start, end);
		if (!text.includes('\ufffd')) return text;
	}
	try { return DEC.decode(buf.subarray(start, end)); }
	catch { throw new RangeError(); }
}

const FRAME_IO = /* @__PURE__ */ Object.freeze({
	allocate: (length) => new Uint8Array(length),
	copy: (target, source, offset) => target.set(source, offset)
});

let activeFrameIO = FRAME_IO;

/**
 * Replace the default binary-frame allocation boundary in a controlled test or
 * simulation. Calls that pass an explicit `io` object remain unaffected. The
 * production runtime keeps the frozen native boundary and refuses replacement.
 *
 * @param {{ allocate: (length: number) => Uint8Array, copy: (target: Uint8Array, source: Uint8Array, offset: number) => void }} io
 */
export function setBinaryFrameIO(io) {
	if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'production') {
		throw new Error('wire: setBinaryFrameIO refused in production');
	}
	if (!io || typeof io.allocate !== 'function' || typeof io.copy !== 'function') {
		throw new TypeError('wire: binary frame I/O requires allocate and copy functions');
	}
	activeFrameIO = io;
}

/** Restore the native binary-frame allocation boundary. */
export function resetBinaryFrameIO() {
	activeFrameIO = FRAME_IO;
}

/**
 * Growable byte buffer with varint / float32 / length-prefixed-string writers.
 * Backed by an ArrayBuffer that doubles on demand; `take()` returns an
 * exact-length copy safe to retain, share, or hand to `ws.send`.
 */
export class ByteWriter {
	/**
	 * @param {number} [initial]
	 * @param {boolean} [framed]
	 */
	constructor(initial = 64, framed = false) {
		this._ab = new ArrayBuffer(initial);
		this._buf = new Uint8Array(this._ab);
		this._view = new DataView(this._ab);
		this.len = 0;
		this.valueNodes = 0;
		/** @type {import('./wire-bits.js').BitWriter | null} */
		this.bits = null;
		this._framed = framed;
	}

	/** @param {number} need - additional bytes required */
	_ensure(need) {
		const want = this.len + need;
		if (want <= this._buf.length) return;
		let cap = Math.max(1, this._buf.length * 2);
		while (cap < want) cap *= 2;
		const ab = new ArrayBuffer(cap);
		const buf = new Uint8Array(ab);
		buf.set(this._buf.subarray(0, this.len));
		this._ab = ab;
		this._buf = buf;
		this._view = new DataView(ab);
	}

	/** Write one byte. @param {number} n */
	u8(n) {
		this._ensure(1);
		this._buf[this.len++] = n & 0xff;
	}

	/** Write an unsigned LEB128 varint. @param {number} value - non-negative safe integer (< 2^53) */
	varint(value) {
		if (!Number.isSafeInteger(value) || value < 0) {
			throw new RangeError('wire: invalid varint value');
		}
		if (value <= 0x7f) {
			this._ensure(1);
			this._buf[this.len++] = value;
			return;
		}
		this._ensure(8);
		const buf = this._buf;
		let at = this.len;
		if (value <= 0x7fffffff) {
			let v = value | 0;
			while (v > 0x7f) {
				buf[at++] = (v & 0x7f) | 0x80;
				v >>>= 7;
			}
			buf[at++] = v;
			this.len = at;
			return;
		}
		// Math (not >>>) so values above 2^31 stay correct - `seq` can exceed
		// 32 bits on a long-lived high-throughput topic.
		while (value > 0x7f) {
			buf[at++] = (value % 128) | 0x80;
			value = Math.floor(value / 128);
		}
		buf[at++] = value;
		this.len = at;
	}

	/** Write a big-endian float32. @param {number} n */
	f32(n) {
		this._ensure(4);
		this._view.setFloat32(this.len, n, false);
		this.len += 4;
	}

	/** Write a big-endian float64. @param {number} n */
	f64(n) {
		this._ensure(8);
		this._view.setFloat64(this.len, n, false);
		this.len += 8;
	}

	/** Write a length-prefixed (varint byte length) UTF-8 string. @param {string} s */
	str(s) {
		const n = s.length;
		const start = this.len;
		if (n <= 127) {
			this._ensure(1 + n);
			const buf = this._buf;
			let at = start + 1;
			let ascii = true;
			for (let i = 0; i < n; i++) {
				const c = s.charCodeAt(i);
				if (c > 0x7f) { ascii = false; break; }
				buf[at++] = c;
			}
			if (ascii) {
				buf[start] = n;
				this.len = at;
				return;
			}
		}
		this._ensure(5 + n * 3);
		// UTF-8 needs at most three bytes per UTF-16 code unit. Short keys
		// fit a one-byte length. Only wider lengths need to move the text.
		const { written } = ENC.encodeInto(s, this._buf.subarray(start + 1));
		if (written > 127) {
			this._buf.copyWithin(start + lengthOfVarint(written), start + 1, start + 1 + written);
		}
		this.len = writeVarint(this._buf, start, written) + written;
	}

	/** Append raw bytes. @param {Uint8Array} bytes */
	bytes(bytes) {
		this._ensure(bytes.length);
		this._buf.set(bytes, this.len);
		this.len += bytes.length;
	}

	/** @returns {Uint8Array} exact-length copy (or borrowed subarray when framed) */
	take() {
		return this._framed
			? this._buf.subarray(FRAME_HEADROOM, this.len)
			: this._buf.slice(0, this.len);
	}

	/** Frame IO hook for borrowed framed writers. @param {number} length */
	allocate(length) {
		return this._buf.subarray(this.len - length, this.len);
	}

	/** Frame IO hook verifying in-place payload framing. @param {Uint8Array} target @param {Uint8Array} source @param {number} offset */
	copy(target, source, offset) {
		if (source.buffer !== target.buffer || source.byteOffset !== target.byteOffset + offset) {
			throw new Error('wire: expected an in-place frame payload');
		}
	}

	/** Release a borrowed framed writer back to the synchronous send slot. */
	release() {
		if (!this._framed || this !== reusableWriter) return;
		// An occasional large frame must not permanently raise the worker's
		// resident scratch capacity.
		if (this._buf.length > 65536 || (this.bits !== null && this.bits.bytes.length > 65536)) reusableWriter = undefined;
		writerBusy = false;
	}
}

/**
 * Write two big-endian float32 coordinates with one capacity check.
 * @param {ByteWriter} w @param {number} x @param {number} y
 */
export function writeXYPair(w, x, y) {
	w._ensure(8);
	w._view.setFloat32(w.len, x);
	w._view.setFloat32(w.len + 4, y);
	w.len += 8;
}

/**
 * Sequential reader over a byte payload (typically a zero-copy subarray of an
 * inbound frame). Symmetric to {@link ByteWriter}. A read past the end or of
 * ill-formed UTF-8 throws a RangeError, which callers turn into a dropped frame.
 */
export class ByteReader {
	/** @param {Uint8Array} buf */
	constructor(buf) {
		this._buf = buf;
		this._floats = null;
		this.pos = 0;
		// Slots reserved by the compact JSON-value decoder across this frame.
		this.valueNodes = 0;
		/** @type {string[][] | null} */
		this._shapes = null;
		// Letters of all names that shapes gave to their objects.
		this.shapeNames = 0;
	}

	get remaining() {
		return this._buf.byteLength - this.pos;
	}

	get done() {
		return this.pos >= this._buf.length;
	}

	/** @returns {number} */
	u8() {
		if (this.pos >= this._buf.length) throw new RangeError();
		return this._buf[this.pos++];
	}

	/** @returns {number} */
	varint() {
		// Fast path: single-byte varint (the common case for lengths/counts).
		const first = this._buf[this.pos];
		if (first === undefined) throw new RangeError();
		if (first < 0x80) { this.pos++; return first; }
		return this._longVarint(first);
	}

	/** @param {number} first first byte with the continuation bit set */
	_longVarint(first) {
		let result = first & 0x7f;
		let mul = 128;
		this.pos++;
		// Safe unsigned integers (< 2^53) fit in at most 8 canonical LEB128
		// bytes: 7*7 = 49 payload bits in bytes 0..6, plus 4 bits (<= 0x0f) in
		// byte 7. Reject longer encodings, values above MAX_SAFE_INTEGER, and
		// non-canonical overlong forms (trailing 0x00 byte) before multiplication
		// can overflow to Infinity / NaN.
		for (let byteIndex = 1; byteIndex < 8; byteIndex++) {
			const b = this._buf[this.pos++];
			if (b === undefined) throw new RangeError();
			if ((b & 0x80) === 0) {
				if (b === 0 || (byteIndex === 7 && b > 0x0f)) {
					throw new RangeError();
				}
				return result + b * mul;
			}
			if (byteIndex === 7) throw new RangeError();
			result += (b & 0x7f) * mul;
			mul *= 128;
		}
		throw new RangeError();
	}

	// Most frames carry only bytes, varints and a separate numeric bit stream.
	// Limit the view to the payload so float reads also check its bounds.
	get _view() {
		const buf = this._buf;
		return this._floats ??= new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	/** @returns {number} big-endian float32 */
	f32() {
		const v = this._view.getFloat32(this.pos);
		this.pos += 4;
		return v;
	}

	/** @returns {number} big-endian float64 */
	f64() {
		const v = this._view.getFloat64(this.pos);
		this.pos += 8;
		return v;
	}

	/** @param {number} len @returns {number} */
	_takeRange(len) {
		if (!Number.isSafeInteger(len) || len < 0 || len > this.remaining) throw new RangeError();
		const start = this.pos;
		this.pos = start + len;
		return start;
	}

	/**
	 * Read an exact-length UTF-8 string without a length prefix.
	 * @param {number} len
	 * @returns {string}
	 */
	utf8(len) {
		const start = this._takeRange(len);
		const buf = this._buf;
		const end = start + len;
		// Avoid a temporary byte view and a decoder call for short ASCII
		// field names. Decode the whole slice if any byte has its high bit set.
		if (len <= ASCII_LOOP_BYTES) {
			let key = '';
			let i = start;
			for (; i + 4 <= end; i += 4) {
				const a = buf[i], b = buf[i + 1], c = buf[i + 2], d = buf[i + 3];
				if ((a | b | c | d) >= 128) break;
				key += String.fromCharCode(a, b, c, d);
			}
			while (i < end && buf[i] < 128) key += String.fromCharCode(buf[i++]);
			if (i === end) return key;
		}
		return decodeText(buf, start, end);
	}

	/** @returns {string} length-prefixed UTF-8 string */
	str() {
		return this.utf8(this.varint());
	}

	/**
	 * Read an exact-length owned byte slice without a length prefix.
	 * Copies into a fresh plain `Uint8Array` so callers never retain a view over
	 * an incoming frame slab (including Node `Buffer`, whose `.slice()` aliases).
	 * @param {number} len
	 * @returns {Uint8Array}
	 */
	bytes(len) {
		const start = this._takeRange(len);
		return new Uint8Array(this._buf.subarray(start, start + len));
	}

	/** @returns {Uint8Array} a zero-copy view of the bytes from the cursor to the
	 * end - a codec whose tail is a differently-framed region (e.g. a bit stream)
	 * reads the byte-aligned head, then hands the remainder off. */
	rest() {
		return this._buf.subarray(this.pos);
	}
}

// The handler and its server plugins can be built as separate module graphs.
// A codec pairs its public encoder with a private writer here. Replacing the
// encoder (for example with an application wrapper) opts out again.
export const FRAME_ENCODER = /* @__PURE__ */ Symbol.for('svelte-adapter-uws.frame-encoder.v1');

// Two fixed bytes, two safe-integer varints and an optional u32 epoch.
const FRAME_HEADROOM = 2 + 8 + 8 + 5;
/** @type {ByteWriter | undefined} */
let reusableWriter;
let writerBusy = false;
/** @type {ByteWriter[]} */
const scratchPool = [];

/** Only the synchronous, single-recipient native send can borrow this buffer. */
export function borrowFrameWriter() {
	if (writerBusy || activeFrameIO !== FRAME_IO) return null;
	reusableWriter ??= new ByteWriter(128, true);
	writerBusy = true;
	reusableWriter.len = FRAME_HEADROOM;
	reusableWriter.valueNodes = 0;
	return reusableWriter;
}

/**
 * Acquire a reusable non-framed ByteWriter for synchronous encoding paths.
 * Safe under re-entrancy (a nested caller gets a separate writer) and always
 * returns an owned copy from `take()`. Pair with `releaseScratchWriter` in a
 * `finally` block.
 * @param {number} [initial]
 * @returns {ByteWriter}
 */
export function acquireScratchWriter(initial = 128) {
	const w = scratchPool.length > 0 ? /** @type {ByteWriter} */ (scratchPool.pop()) : new ByteWriter(initial, false);
	w.len = 0;
	w.valueNodes = 0;
	return w;
}

/**
 * Return a non-framed scratch ByteWriter to the bounded pool, discarding
 * oversized backing buffers so a rare spike does not raise resident memory.
 * @param {ByteWriter} w
 */
export function releaseScratchWriter(w) {
	if (w._framed || scratchPool.length >= 2 || scratchPool[0] === w) return;
	if (w._buf.length > 65536 || (w.bits !== null && w.bits.bytes.length > 65536)) return;
	w.len = 0;
	w.valueNodes = 0;
	scratchPool.push(w);
}

function lengthOfVarint(value) {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('wire: invalid varint value');
	if (value <= 0x7f) return 1;
	let length = 1;
	if (value <= 0x7fffffff) {
		let v = value | 0;
		while (v > 0x7f) {
			v >>>= 7;
			length++;
		}
		return length;
	}
	while (value > 0x7f) {
		value = Math.floor(value / 128);
		length++;
	}
	return length;
}

function writeVarint(frame, at, value) {
	if (value <= 0x7f) {
		frame[at++] = value;
		return at;
	}
	if (value <= 0x7fffffff) {
		let v = value | 0;
		while (v > 0x7f) {
			frame[at++] = (v & 0x7f) | 0x80;
			v >>>= 7;
		}
		frame[at++] = v;
		return at;
	}
	while (value > 0x7f) {
		frame[at++] = (value % 128) | 0x80;
		value = Math.floor(value / 128);
	}
	frame[at++] = value;
	return at;
}

/**
 * Build a complete `0x03` topic-PAYLOAD frame from a codec payload.
 *
 * @param {number} schemaVersion - 7-bit plugin codec schema version (`0..127`).
 * @param {number} topicId - per-connection (even) or shared-cohort (odd) short topic id
 * @param {number} seq - per-topic monotonic seq, or 0 for "no seq"
 * @param {Uint8Array} payload - bytes returned by the plugin's `wire.encode`
 * @param {{ allocate: (length: number) => Uint8Array, copy: (target: Uint8Array, source: Uint8Array, offset: number) => void }} [io]
 *   Injectable counting boundary for deterministic I/O-budget tests. Production
 *   omits it and takes the monomorphic native allocation/copy implementation.
 * @param {boolean} [omitZeroSeq] - only for a peer that negotiated
 *   `wire.noseq:1`. Otherwise a zero `seq` is written out.
 * @returns {Uint8Array}
 */
export function buildBinaryFrame(schemaVersion, topicId, seq, payload, io = activeFrameIO, omitZeroSeq = false) {
	// Exact sizing avoids ByteWriter's grow-buffer allocation plus take() copy.
	// One outbound frame is one allocation and one bulk copy of the codec payload;
	// the small header fields are written directly into the destination.
	const version = validateSchemaVersion(schemaVersion);
	const noSeq = seq === 0 && omitZeroSeq;
	const headerLength = 2 + lengthOfVarint(topicId) + (noSeq ? 0 : lengthOfVarint(seq));
	const frame = io.allocate(headerLength + payload.length);
	let at = 0;
	frame[at++] = WIRE_BINARY_TAG;
	frame[at++] = noSeq ? version | WIRE_FLAG_NO_SEQ : version;
	at = writeVarint(frame, at, topicId);
	if (!noSeq) at = writeVarint(frame, at, seq);
	io.copy(frame, payload, at);
	return frame;
}

/**
 * Build a complete `0x04` generation-stamped topic-PAYLOAD frame.
 * Layout: `[0x04][schemaVersion:u8][topicId:varint][seq:varint][epoch:varint][payload...]`.
 * Keeps the exact single allocation and single bulk copy budget of `buildBinaryFrame`.
 *
 * @param {number} schemaVersion - 7-bit plugin codec schema version (bit 7 is forbidden on `0x04`)
 * @param {number} topicId - per-connection or shared short topic id
 * @param {number} seq - positive per-topic monotonic seq
 * @param {number} epoch - unsigned 32-bit topic generation
 * @param {Uint8Array} payload - bytes returned by the plugin's `wire.encode`
 * @param {{ allocate: (length: number) => Uint8Array, copy: (target: Uint8Array, source: Uint8Array, offset: number) => void }} [io]
 * @returns {Uint8Array}
 */
export function buildBinaryGenerationFrame(schemaVersion, topicId, seq, epoch, payload, io = activeFrameIO) {
	const version = validateSchemaVersion(schemaVersion);
	const headerLength = 2 + lengthOfVarint(topicId) + lengthOfVarint(seq) + lengthOfVarint(epoch);
	const frame = io.allocate(headerLength + payload.length);
	let at = 0;
	frame[at++] = WIRE_BINARY_GENERATION_TAG;
	frame[at++] = version;
	at = writeVarint(frame, at, topicId);
	at = writeVarint(frame, at, seq);
	at = writeVarint(frame, at, epoch);
	io.copy(frame, payload, at);
	return frame;
}

/**
 * Parse the framework header of a `0x03` or `0x04` frame and return the header
 * fields plus a zero-copy view of the codec payload.
 *
 * @param {Uint8Array} bytes - the full inbound binary frame
 * @returns {{ schemaVersion: number, topicId: number, seq: number, epoch?: number, payload: Uint8Array } | null}
 *   null when the frame is not a valid `0x03`/`0x04` frame or is truncated.
 */
export function parseBinaryFrame(bytes) {
	if (bytes.length < 2) return null;
	const tag = bytes[0];
	if (tag !== WIRE_BINARY_TAG && tag !== WIRE_BINARY_GENERATION_TAG) return null;
	try {
		const r = new ByteReader(bytes);
		r.u8(); // tag, already checked
		const svByte = r.u8();
		const noSeq = (svByte & WIRE_FLAG_NO_SEQ) !== 0;
		const schemaVersion = svByte & WIRE_SCHEMA_VERSION_MASK;
		if (tag === WIRE_BINARY_GENERATION_TAG) {
			if (noSeq) return null;
			const topicId = r.varint();
			const seq = r.varint();
			const epoch = r.varint();
			if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
				return null;
			}
			return { schemaVersion, topicId, seq, epoch, payload: bytes.subarray(r.pos) };
		}
		const topicId = r.varint();
		const seq = noSeq ? 0 : r.varint();
		return { schemaVersion, topicId, seq, payload: bytes.subarray(r.pos) };
	} catch {
		return null;
	}
}

/**
 * Build a 9-byte binary clock-sync ping frame (`[0x05][c:f64 BE]`).
 * Pure: zero `node:` imports.
 *
 * @param {number} clientMonoMs - finite client monotonic millisecond timestamp
 * @returns {Uint8Array}
 */
export function buildClockSyncPing(clientMonoMs) {
	if (typeof clientMonoMs !== 'number' || !Number.isFinite(clientMonoMs)) {
		throw new RangeError('wire: clock-sync timestamp must be finite');
	}
	const frame = new Uint8Array(9);
	frame[0] = WIRE_CLOCK_SYNC_TAG;
	new DataView(frame.buffer, frame.byteOffset, 9).setFloat64(1, clientMonoMs, false);
	return frame;
}

/**
 * Build a 17-byte binary clock-sync pong frame (`[0x05][c:f64 BE][s:f64 BE]`).
 * Pure: zero `node:` imports.
 *
 * @param {number} clientMonoMs - finite echoed client monotonic millisecond timestamp
 * @param {number} serverWallMs - finite server wall-clock epoch millisecond timestamp
 * @returns {Uint8Array}
 */
export function buildClockSyncPong(clientMonoMs, serverWallMs) {
	if (typeof clientMonoMs !== 'number' || !Number.isFinite(clientMonoMs) ||
		typeof serverWallMs !== 'number' || !Number.isFinite(serverWallMs)) {
		throw new RangeError('wire: clock-sync timestamp must be finite');
	}
	const frame = new Uint8Array(17);
	frame[0] = WIRE_CLOCK_SYNC_TAG;
	const view = new DataView(frame.buffer, frame.byteOffset, 17);
	view.setFloat64(1, clientMonoMs, false);
	view.setFloat64(9, serverWallMs, false);
	return frame;
}

/**
 * Parse a 9-byte binary clock-sync ping frame (`[0x05][c:f64 BE]`).
 * Returns `null` for wrong tag, wrong length, or non-finite `c`.
 *
 * @param {Uint8Array} bytes
 * @returns {{ c: number } | null}
 */
export function parseClockSyncPing(bytes) {
	if (!bytes || bytes.byteLength !== 9 || bytes[0] !== WIRE_CLOCK_SYNC_TAG) return null;
	const c = new DataView(bytes.buffer, bytes.byteOffset, 9).getFloat64(1, false);
	return Number.isFinite(c) ? { c } : null;
}

/**
 * Parse a 17-byte binary clock-sync pong frame (`[0x05][c:f64 BE][s:f64 BE]`).
 * Returns `null` for wrong tag, wrong length, or non-finite `c` / `s`.
 *
 * @param {Uint8Array} bytes
 * @returns {{ c: number, s: number } | null}
 */
export function parseClockSyncPong(bytes) {
	if (!bytes || bytes.byteLength !== 17 || bytes[0] !== WIRE_CLOCK_SYNC_TAG) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, 17);
	const c = view.getFloat64(1, false);
	const s = view.getFloat64(9, false);
	return Number.isFinite(c) && Number.isFinite(s) ? { c, s } : null;
}

/**
 * Allocate (or return the existing) per-connection binary topic-id for a
 * topic, managing the `WS_TOPIC_IDS` slot `{ byName, next }` on the userData
 * object. Shared across the prod / test / dev platform implementations so the
 * id space is identical in all three.
 *
 * Per-connection ids are positive even integers (`2, 4, 6...`, never `0` which
 * stays reserved for WebTransport datagram implicit room bindings), keeping
 * them provably disjoint from server-wide shared-cohort odd ids (`1, 3, 5...`).
 *
 * @param {any} ud - ws.getUserData()
 * @param {symbol} slotKey - the WS_TOPIC_IDS symbol
 * @param {string} topic
 * @returns {{ id: number, isNew: boolean }} isNew is true on first allocation
 */
export function allocWireId(ud, slotKey, topic) {
	let slot = ud[slotKey];
	if (!slot) {
		slot = { byName: new Map(), next: 2 };
		// User data the application froze takes no table: no id, as for an
		// announcement that did not go out.
		if (!Reflect.set(ud, slotKey, slot)) return { id: -1, isNew: false };
	}
	const existing = slot.byName.get(topic);
	// A room that lost a compact game frame keeps its JSON fallback on the
	// same topic entry. Its numeric binding is still available to other codecs.
	if (typeof existing === 'number') return { id: existing, isNew: false };
	if (existing?.id != null) return { id: existing.id, isNew: false };
	const id = slot.next;
	slot.next += 2;
	if (existing) existing.id = id;
	else slot.byName.set(topic, id);
	return { id, isNew: true };
}

/**
 * Retire an unannounced topic mapping without reusing its numeric id.
 * The table is shared by every codec capability on the connection, so another
 * capability must allocate and announce a fresh id before sending binary.
 * @param {any} ud
 * @param {symbol} slotKey
 * @param {string} topic
 */
export function retireWireId(ud, slotKey, topic, expectedId = undefined) {
	const topics = ud[slotKey]?.byName;
	const entry = topics?.get(topic);
	// A refused older announcement cannot retire a replacement binding.
	if (expectedId !== undefined && (entry?.id ?? entry) !== expectedId) return;
	if (entry?.gameJson) entry.id = null;
	else topics?.delete(topic);
}

/** Capability token gating coalesced `hello-ok` replies (`PROTOCOL.md` section 3.1). */
export const HELLO_OK_CAP = 'hello.ok:1';

/** Capability token gating `wire-id-batch` and `wire-id-retire` frames (`PROTOCOL.md` section 3.4). */
export const WIRE_ID_BATCH_CAP = 'wire.id.batch:1';

/** Capability token gating top-level `topic`/`event` hoisting on `batch` frames (`PROTOCOL.md` section 3.3). */
export const BATCH_HOIST_CAP = 'batch.hoist:1';

/** Per-connection LRU cap for announced shared wire-ids and retained per-connection wire-ids. */
export const MAX_ANNOUNCED_WIRE_IDS = 512;

/** Maximum topic bindings emitted per `wire-id-batch` control frame. */
export const WIRE_ID_BATCH_CHUNK_SIZE = 128;

/**
 * Evict oldest unsubscribed per-connection entries from `WS_TOPIC_IDS` when the
 * map exceeds `maxEntries`, returning the retired numeric IDs. Entries held in
 * `ud[subSlotKey]` or pinned in `gameJson` fallback mode are preserved.
 *
 * @param {any} ud - ws.getUserData()
 * @param {symbol} slotKey - the WS_TOPIC_IDS symbol
 * @param {symbol} subSlotKey - the WS_SUBSCRIPTIONS symbol
 * @param {number} [maxEntries]
 * @returns {number[]}
 */
const EMPTY_RETIRED_IDS = /* @__PURE__ */ Object.freeze([]);

export function evictUnsubscribedTopicWireIds(ud, slotKey, subSlotKey, maxEntries = MAX_ANNOUNCED_WIRE_IDS) {
	const byName = ud[slotKey]?.byName;
	if (!byName || byName.size <= maxEntries) return EMPTY_RETIRED_IDS;
	const subs = ud[subSlotKey];
	/** @type {number[] | null} */
	let retired = null;
	for (const [topic, entry] of byName) {
		if (byName.size <= maxEntries) break;
		if (subs && (subs.has(topic) || subs.direct?.has(topic))) continue;
		if (typeof entry === 'number') {
			byName.delete(topic);
			(retired ??= []).push(entry);
		} else if (entry && !entry.gameJson) {
			byName.delete(topic);
			if (typeof entry.id === 'number') (retired ??= []).push(entry.id);
		}
	}
	return retired ?? EMPTY_RETIRED_IDS;
}

/**
 * Build the `{type:'wire-id'}` control frame announcing which numeric topic-id
 * maps to which topic name, so an inbound `0x03` frame resolves to a topic.
 * When a non-empty `cap` token is supplied, it is included on the frame so
 * receivers can route directly by capability without topic-prefix inference.
 * @param {string} topic
 * @param {number} id
 * @param {string} [cap]
 * @returns {string}
 */
export function wireIdAnnounce(topic, id, cap) {
	const capField = typeof cap === 'string' && cap.length > 0 ? ',"cap":' + JSON.stringify(cap) : '';
	return '{"type":"wire-id","topic":' + JSON.stringify(topic) + ',"id":' + id + capField + '}';
}

/**
 * Compute the longest common UTF-16 prefix of an array of `[topic, id]` pairs,
 * avoiding splitting a UTF-16 surrogate pair. For fewer than 2 entries returns
 * `""` so single-entry batches do not duplicate the full topic name in `p`.
 * @param {Array<[string, number]>} entries
 * @returns {string}
 */
function commonTopicPrefix(entries) {
	if (entries.length < 2) return '';
	let prefix = entries[0][0];
	for (let i = 1; i < entries.length && prefix.length > 0; i++) {
		const topic = entries[i][0];
		const limit = Math.min(prefix.length, topic.length);
		let j = 0;
		while (j < limit && prefix.charCodeAt(j) === topic.charCodeAt(j)) j++;
		if (j < prefix.length) prefix = prefix.slice(0, j);
	}
	if (prefix.length > 0) {
		const last = prefix.charCodeAt(prefix.length - 1);
		if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
	}
	return prefix;
}

/**
 * Build a prefix-compressed `wire-id-batch` control frame for `wire.id.batch:1`
 * peers: `{"type":"wire-id-batch","p":"<prefix>","m":[["<suffix>",<id>],...],"r"?:[<id>,...],"cap"?:"<cap>"}`.
 *
 * @param {Array<[string, number]>} entries - `[topic, id]` assignments
 * @param {number[] | null} [retiredIds] - optional retired numeric IDs to evict on the client
 * @param {string} [cap] - optional explicit capability token for all bindings in `entries`
 * @returns {string}
 */
export function wireIdBatchFrame(entries, retiredIds = null, cap = undefined) {
	const prefix = commonTopicPrefix(entries);
	const prefixLen = prefix.length;
	const mapped = new Array(entries.length);
	for (let i = 0; i < entries.length; i++) {
		const suffix = prefixLen > 0 ? entries[i][0].slice(prefixLen) : entries[i][0];
		mapped[i] = '[' + JSON.stringify(suffix) + ',' + entries[i][1] + ']';
	}
	let frame = '{"type":"wire-id-batch","p":' + JSON.stringify(prefix) + ',"m":[' + mapped.join(',') + ']';
	if (retiredIds !== null && retiredIds.length > 0) {
		frame += ',"r":[' + retiredIds.join(',') + ']';
	}
	if (typeof cap === 'string' && cap.length > 0) {
		frame += ',"cap":' + JSON.stringify(cap);
	}
	return frame + '}';
}

/**
 * Build a `wire-id-retire` control frame for `wire.id.batch:1` peers:
 * `{"type":"wire-id-retire","ids":[<id>,...]}`.
 *
 * @param {number[]} ids
 * @returns {string}
 */
export function wireIdRetireFrame(ids) {
	return '{"type":"wire-id-retire","ids":[' + ids.join(',') + ']}';
}

/**
 * A count as the lease frames may carry it: a whole number from 0 through
 * `Number.MAX_SAFE_INTEGER`, and 0 for anything that is not a finite number.
 * @param {unknown} n
 * @returns {number}
 */
function leaseCount(n) {
	return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(/** @type {number} */ (n)), 0), Number.MAX_SAFE_INTEGER) : 0;
}

/**
 * Build the coalesced `hello-ok` control frame for `hello.ok:1` peers,
 * collapsing post-hello `lease-ok`, initial `lease`, `ingress-ok`, and initial
 * `liveness` confirmations into one frame carrying the server wall-epoch
 * millisecond anchor `t` and `unsubscribeBatch: true`. `noSeq: true` answers a
 * `wire.noseq:1` hello: the server accepts bit-7 `0x03` ingress frames, so the
 * client may omit their zero `seq`.
 *
 * @param {{ t: number, lease?: { count: number, ttlMs: number } | null, ingress?: boolean, liveness?: boolean, noSeq?: boolean }} opts
 * @returns {string}
 */
export function helloOkFrame(opts) {
	let frame = '{"type":"hello-ok","t":' + (Number.isFinite(opts.t) ? opts.t : 0) + ',"unsubscribeBatch":true';
	if (opts.lease != null) {
		frame += ',"lease":{"count":' + leaseCount(opts.lease.count) + ',"ttlMs":' + leaseCount(opts.lease.ttlMs) + '}';
	}
	if (opts.ingress === true) frame += ',"ingress":true';
	if (opts.liveness === true) frame += ',"liveness":true';
	if (opts.noSeq === true) frame += ',"noSeq":true';
	return frame + '}';
}

/**
 * Wrap pre-built per-event JSON envelopes into a hoisted `batch` frame for
 * `batch.hoist:1` peers, lifting the shared `topic` (and optional shared
 * `event`) to top-level fields and omitting them from each element of `events`.
 *
 * @param {string[]} eventEnvelopes
 * @param {string} topic
 * @param {string | null} [event]
 * @returns {string}
 */
export function wrapHoistedBatchEnvelope(eventEnvelopes, topic, event = null) {
	const { header, items } = hoistedBatchParts(eventEnvelopes, topic, event);
	return header + items.join(',') + ']}';
}

/** Keep the exact header and stripped items available for byte-bounded framing. */
export function hoistedBatchParts(eventEnvelopes, topic, event = null) {
	const topicJson = JSON.stringify(topic);
	const eventJson = event !== null ? JSON.stringify(event) : null;
	const stripPrefix = eventJson !== null
		? '{"topic":' + topicJson + ',"event":' + eventJson + ','
		: '{"topic":' + topicJson + ',';
	const header = eventJson !== null
		? '{"type":"batch","topic":' + topicJson + ',"event":' + eventJson + ',"events":['
		: '{"type":"batch","topic":' + topicJson + ',"events":[';
	const stripLen = stripPrefix.length;
	const items = new Array(eventEnvelopes.length);
	let units = header.length + 2 + items.length;
	for (let i = 0; i < eventEnvelopes.length; i++) {
		const env = eventEnvelopes[i];
		const item = env.startsWith(stripPrefix) ? '{' + env.slice(stripLen) : env;
		items[i] = item;
		units += item.length;
	}
	return { header, items, units };
}

/**
 * Per-entry-point live capability accounting: how many connections have
 * advertised each capability token. Lets the binary publish path skip the
 * per-subscriber walk entirely when no connected client wants binary for a
 * codec (a JSON-only deployment pays nothing). Tracks unknown-capability
 * cardinality so `hello.caps` filtering can bound untrusted capability keys
 * without penalizing known or server-registered codecs.
 *
 * @param {ReadonlySet<string>} [knownCapabilities]
 * @returns {{ has(cap: string): boolean, count(cap: string): number, readonly unknownSize: number, markKnown(cap: string): void, adjust(prev: Set<string>|null|undefined, next: Set<string>|null|undefined): void }}
 */
export function createCapCounts(knownCapabilities) {
	/** @type {Map<string, number>} */
	const counts = new Map();
	/** @type {Set<string>} */
	const known = new Set(knownCapabilities || []);
	let unknownCount = 0;
	return {
		has(cap) {
			return (counts.get(cap) || 0) > 0;
		},
		count(cap) {
			return counts.get(cap) || 0;
		},
		get unknownSize() {
			return unknownCount;
		},
		markKnown(cap) {
			if (typeof cap !== 'string' || known.has(cap)) return;
			known.add(cap);
			if ((counts.get(cap) || 0) > 0 && unknownCount > 0) unknownCount--;
		},
		adjust(prev, next) {
			if (prev) {
				for (const c of prev) {
					const cur = counts.get(c) || 0;
					if (cur <= 1) {
						if (cur === 1 && !known.has(c) && unknownCount > 0) unknownCount--;
						counts.delete(c);
					} else {
						counts.set(c, cur - 1);
					}
				}
			}
			if (next) {
				for (const c of next) {
					const cur = counts.get(c) || 0;
					if (cur === 0 && !known.has(c)) unknownCount++;
					counts.set(c, cur + 1);
				}
			}
		}
	};
}

// - Per-connection send-gate state machine ---------------------------------
//
// An internal adapter-to-adapter flow-control loop. A connection that opts in
// (by advertising the matching capability token) is handed a window: a count
// of permitted flow-controlled frames and an absolute deadline. The deadline
// is fixed at the moment the window is granted (the clock reading taken then,
// plus a duration), and is compared against a monotonic clock on every check - it
// is never a decremented countdown, so a stalled event loop can never silently
// extend a window. When the window is spent or expired, further requests queue
// up to a bound; past the bound they are refused. A re-grant resets the window
// and drains the queue in FIFO order.
//
// The neutral public method names keep the on-wire / app-facing vocabulary out
// of every call site; only a 0..1 scalar, booleans, and counts leave the
// object. The window's internal accounting never crosses to a hook or frame
// the app can read.

/**
 * Default zero-config window sizing. Internal tuning knob only; never user
 * exposed. Generous for a healthy single connection; narrowed by the server
 * as its admission posture tightens.
 * @type {{ requestCount: number, ttlMs: number }}
 */
export const DEFAULT_GRANT = { requestCount: 256, ttlMs: 10000 };

/** Hard ceiling on queued-but-not-yet-permitted requests before refusal. */
export const MAX_QUEUED_REQUESTS = 256;

/**
 * Build a per-connection send-gate state machine.
 *
 * @param {{ requestCount: number, ttlMs: number, maxQueue?: number, now?: () => number }} opts
 *   `requestCount` / `ttlMs` size the window applied by `grant()`; `maxQueue`
 *   bounds the queue depth (default {@link MAX_QUEUED_REQUESTS}); `now` is an
 *   injectable monotonic clock reader (default `performance.now` when available).
 * @returns {{
 *   grant(count?: number, ttlMs?: number): void,
 *   live(): boolean,
 *   expiresAt(): number,
 *   tryAcquire(): boolean,
 *   available(): number,
 *   granted(): number,
 *   queued(): number,
 *   enqueue(item: any): boolean,
 *   requestN(count: number, ttlMs?: number): any[],
 *   pressureValue(): number
 * }}
 */
export function createLeaseState(opts) {
	const now = opts?.now ?? (typeof globalThis.performance?.now === 'function'
		? () => globalThis.performance.now() // determinism-allow: standalone browser-safe default, hosts inject their runtime clock
		: Date.now); // determinism-allow: the same default where performance is missing
	const maxQueue = opts && typeof opts.maxQueue === 'number' ? opts.maxQueue : MAX_QUEUED_REQUESTS;
	const defaultCount = opts && typeof opts.requestCount === 'number' ? opts.requestCount : 0;
	const defaultTtl = opts && typeof opts.ttlMs === 'number' ? opts.ttlMs : 0;

	// Absolute deadline: the clock value read at grant time plus the duration.
	// Compared against now() on every check; never decremented.
	let _expiresAt = 0;
	// Remaining permits in the current window.
	let _available = 0;
	// Size of the current window, kept so the saturation scalar has a
	// denominator.
	let _granted = 0;
	/** @type {any[]} */
	const _queue = [];

	function fresh() {
		return _available > 0 && now() < _expiresAt;
	}

	return {
		// Apply a fresh window: fix the absolute deadline and reset the
		// permit counters. Defaults to the configured size when called with
		// no arguments. Does NOT drain the queue - drains happen via
		// requestN, which models the re-grant + drain on the inbound path.
		grant(count, ttlMs) {
			const c = typeof count === 'number' ? count : defaultCount;
			const t = typeof ttlMs === 'number' ? ttlMs : defaultTtl;
			_expiresAt = now() + t;
			_available = c;
			_granted = c;
		},

		// True while the current window is valid: permits remain and the
		// absolute deadline has not been reached.
		live() {
			return fresh();
		},

		// The current window's absolute deadline. 0 before the first grant.
		expiresAt() {
			return _expiresAt;
		},

		// Admission for one flow-controlled request. Consumes a permit and
		// returns true when the window is valid; returns false (without
		// consuming) when spent or expired.
		tryAcquire() {
			if (!fresh()) return false;
			_available--;
			return true;
		},

		// Remaining permits in the current window.
		available() {
			return _available;
		},

		// Size of the current window.
		granted() {
			return _granted;
		},

		// Number of items waiting for a future window.
		queued() {
			return _queue.length;
		},

		// Push one item onto the bounded queue. Returns false (and keeps the
		// queue unchanged) when the bound is reached, so the caller can turn
		// the refusal into a degraded signal rather than an unbounded buffer.
		enqueue(item) {
			if (_queue.length >= maxQueue) return false;
			_queue.push(item);
			return true;
		},

		// Apply a re-grant of `count` permits (and `ttlMs`, defaulting to the
		// configured duration) and drain as many queued items as the window
		// covers, in FIFO order. Returns the drained items so the caller can
		// run them after the window state is settled.
		requestN(count, ttlMs) {
			const t = typeof ttlMs === 'number' ? ttlMs : defaultTtl;
			_expiresAt = now() + t;
			_available = count;
			_granted = count;
			const drained = [];
			while (_available > 0 && _queue.length > 0) {
				drained.push(_queue.shift());
				_available--;
			}
			return drained;
		},

		// Saturation in 0..1. 0 == idle (full window unspent), 1 == exhausted
		// (no permits left or window dead). Higher means more saturated.
		pressureValue() {
			return leasePressureValue({ granted: _granted, available: fresh() ? _available : 0, fallback: 0 });
		}
	};
}

/**
 * Map a window's remaining/total permits to a 0..1 saturation scalar, the
 * same shape the worker pressure snapshot folds in. Direction: idle (full
 * window) reads near 0, exhausted (no permits or dead window) reads near 1, so
 * a higher value always means more saturation.
 *
 * A connection that never opted in has no window (`granted <= 0`); there is no
 * ratio to compute, so the supplied `fallback` (the worker's existing
 * threshold-derived scalar, 0 when healthy) is returned instead of dividing by
 * zero.
 *
 * @param {{ granted: number, available: number, fallback?: number }} w
 * @returns {number}
 */
export function leasePressureValue(w) {
	const granted = leaseCount(w.granted);
	if (granted <= 0) {
		const fb = typeof w.fallback === 'number' ? w.fallback : 0;
		return fb < 0 ? 0 : fb > 1 ? 1 : fb;
	}
	const outstanding = granted - (w.available > 0 ? w.available : 0);
	const r = outstanding / granted;
	return r < 0 ? 0 : r > 1 ? 1 : r;
}

/**
 * Normalize a client-reported permit-starved backlog (`request-n`'s optional
 * `queued` field) to the 0..1 saturation scalar the worker pressure fold
 * consumes. The server's own mirror of the gate never consumes a permit, so
 * this report is the only truthful saturation reading the replenish path has:
 * a healthy low-water replenish carries no backlog and reads 0, while a
 * connection whose previous window was spent with sends still waiting reads
 * the waiting fraction of the reference queue bound.
 *
 * The report is advisory input off the wire: the field is an integer by
 * schema, so everything non-numeric, non-integer, or non-positive collapses
 * to 0, and the scalar caps at 1 no matter what the peer claims. When
 * `granted` is supplied, a connection with no granted window (`<= 0`) cannot
 * assert saturation and also collapses to 0. 0 is also what an old client that
 * never sends the field produces, so the pre-field wire behaves exactly as
 * before.
 *
 * @param {unknown} raw
 * @param {number} [granted]
 * @returns {number}
 */
export function leaseReportedSaturation(raw, granted) {
	if (granted !== undefined && (typeof granted !== 'number' || !Number.isFinite(granted) || granted <= 0)) return 0;
	if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return 0;
	return raw >= MAX_QUEUED_REQUESTS ? 1 : raw / MAX_QUEUED_REQUESTS;
}

/**
 * Bound per-connection reported send-gate saturation into a worker-wide 0..1
 * scalar by averaging the deduplicated per-window sum over the live connection
 * count. On a single-connection worker (`liveConnections === 1`) a starved
 * connection still reads up to 1.0; on an N-connection worker one lying peer
 * asserting an arbitrary `queued` depth contributes at most `1 / N`, so it
 * cannot unilaterally pin `platform.pressure.value` to 1.0.
 *
 * Pure: no I/O, no globals.
 *
 * @param {number} windowSum - sum of per-connection max saturations (each in 0..1) in the current sample window
 * @param {number} liveConnections - live connections on this worker
 * @returns {number}
 */
export function leaseWorkerSaturation(windowSum, liveConnections) {
	if (typeof windowSum !== 'number' || !Number.isFinite(windowSum) || windowSum <= 0) return 0;
	const denom = typeof liveConnections === 'number' && Number.isFinite(liveConnections) && liveConnections > 0
		? liveConnections
		: 0;
	if (denom <= 0) return 0;
	const r = windowSum / denom;
	return r >= 1 ? 1 : r;
}

/** Heap ratio above which the send-gate window starts to narrow. See leaseGrantSize. */
const HEAP_KNEE = 0.7;

/**
 * Size the next send-gate window from the worker's current posture. Heap
 * headroom and subscriber load narrow the window so a tightening worker hands
 * out smaller windows; an idle worker hands out the full base size. Always
 * floors so a connection makes forward progress.
 *
 * Pure so the sizing direction (shrinks under load, floors) is testable without
 * reaching into process state. The caller supplies the live readings.
 *
 * WHICH PRODUCER EACH GATE IS TUNED AGAINST. Purity makes the direction
 * testable and the CALIBRATION untestable here: every unit case supplies its
 * own reading, so both gates below stay true wherever the producer's real
 * output sits. Naming the producers is what gives the next basis change
 * somewhere to look, because the numbers only mean anything against them:
 *
 *   heapRatio > 0.7  <- handler/pressure-metrics.js sets counters.lastHeapUsedRatio
 *                       from memoryWall.ratio(), i.e. distance to the nearest
 *                       memory wall. It was V8 arena fullness until 0.6.0-next.93,
 *                       which idles at 0.6-0.9 where the wall basis idles at a
 *                       few percent - the same gate, a 4-20x different window.
 *
 * THE HEAP KNEE SITS BELOW THE MEMORY THRESHOLD ON PURPOSE. Against the wall
 * basis 0.7 means 70% of the way to an out-of-memory kill, and a window that
 * starts narrowing there is backpressure applied before the alarm, not after.
 * The window ramps down linearly from the full base at the knee - never a step
 * - to half of it at the MEMORY reason's default threshold (0.85) and to the
 * scale floor as the ratio nears 1. Between the knee and that threshold the
 * pressure surface still reads NONE while windows are already smaller; the
 * window is a pure function of `heap_used_ratio` and of subscriptions per
 * connection, both exported, so the band is readable from them.
 *   subscriberRatio > 25 <- counters.totalSubscriptions over the live connection
 *                       count, the same producer the sampler's own subscriberRatio
 *                       threshold reads.
 *
 * Both pairs are pinned in test/pressure-sampler-isolation.test.js, which drives
 * the SHIPPED sizer against the SHIPPED threshold rather than restating either,
 * and which also fails when a reading joins the object below without a
 * calibration of its own. The subscriber pair's shared basis - one counter,
 * one LIVE connection-count denominator, for this gate and the sampler both -
 * is pinned on a real worker in test/pressure-calibration-real.test.js.
 * A change to a producer's basis or to a threshold below must move with them.
 *
 * @param {{ heapRatio: number, subscriberRatio: number, base?: number, floor?: number }} w
 *   `heapRatio` is the used fraction of the effective memory ceiling (0..1,
 *   the MEMORY signal's nearest-wall basis); `subscriberRatio` is total
 *   subscriptions per connection; `base` is the full window (default
 *   {@link DEFAULT_GRANT}.requestCount); `floor` is the smallest window handed
 *   out (default 8).
 * @returns {number}
 */
export function leaseGrantSize(w) {
	const base = typeof w.base === 'number' ? w.base : DEFAULT_GRANT.requestCount;
	const floor = typeof w.floor === 'number' ? w.floor : 8;
	const heapRatio = typeof w.heapRatio === 'number' && w.heapRatio > 0 ? w.heapRatio : 0;
	const subRatio = typeof w.subscriberRatio === 'number' && w.subscriberRatio > 0 ? w.subscriberRatio : 0;
	let scale = 1;
	if (heapRatio > HEAP_KNEE) scale *= (1 - heapRatio) / (1 - HEAP_KNEE);
	if (subRatio > 25) scale *= 25 / subRatio;
	if (scale < 0.05) scale = 0.05;
	else if (scale > 1) scale = 1;
	return Math.max(floor, Math.round(base * scale));
}

/**
 * Fold the worker's 0..1 saturation scalar from its raw readings. Each active
 * threshold contributes its sample's distance toward the threshold (worst-of),
 * clamped to 0..1; a fully healthy worker reads 0. The worst client-reported
 * send-gate backlog observed since the last sample is folded in worst-of too,
 * so a starved opted-in connection lifts the worker value even while the
 * global counters look calm.
 *
 * Pure so the value direction (rises under any breach, the gate peak lifts it,
 * idle reads 0) is testable without a live worker. The caller supplies the
 * readings, the configured thresholds, and the current gate peak.
 *
 * @param {{ heapUsedRatio: number, publishRate: number, subscriberRatio: number, psiCpuSome10?: number, psiMemoryFull10?: number, psiIoFull10?: number, cpuThrottledRatio?: number }} sample
 * @param {{ memoryHeapUsedRatio: number | false, publishRatePerSec: number | false, subscriberRatio: number | false, psiCpuSome?: number | false, psiMemoryFull?: number | false, psiIoFull?: number | false, cpuThrottledRatio?: number | false }} thresholds
 * @param {number} leaseSaturationPeak - worst gate reading since the last sample
 * @returns {number}
 */
export function samplePressureValue(sample, thresholds, leaseSaturationPeak) {
	let value = leaseSaturationPeak > 0 ? leaseSaturationPeak : 0;
	if (thresholds.memoryHeapUsedRatio !== false && thresholds.memoryHeapUsedRatio > 0) {
		const r = sample.heapUsedRatio / thresholds.memoryHeapUsedRatio;
		if (r > value) value = r;
	}
	if (thresholds.publishRatePerSec !== false && thresholds.publishRatePerSec > 0) {
		const r = sample.publishRate / thresholds.publishRatePerSec;
		if (r > value) value = r;
	}
	if (thresholds.subscriberRatio !== false && thresholds.subscriberRatio > 0) {
		const r = sample.subscriberRatio / thresholds.subscriberRatio;
		if (r > value) value = r;
	}
	// Kernel-sourced signals fold in worst-of like the process-local ones.
	// Their sample fields are simply absent on hosts without the source, so
	// the non-Linux path is byte-identical.
	if (thresholds.psiCpuSome !== undefined && thresholds.psiCpuSome !== false && thresholds.psiCpuSome > 0 && sample.psiCpuSome10 !== undefined) {
		const r = sample.psiCpuSome10 / thresholds.psiCpuSome;
		if (r > value) value = r;
	}
	if (thresholds.psiMemoryFull !== undefined && thresholds.psiMemoryFull !== false && thresholds.psiMemoryFull > 0 && sample.psiMemoryFull10 !== undefined) {
		const r = sample.psiMemoryFull10 / thresholds.psiMemoryFull;
		if (r > value) value = r;
	}
	if (thresholds.psiIoFull !== undefined && thresholds.psiIoFull !== false && thresholds.psiIoFull > 0 && sample.psiIoFull10 !== undefined) {
		const r = sample.psiIoFull10 / thresholds.psiIoFull;
		if (r > value) value = r;
	}
	if (thresholds.cpuThrottledRatio !== undefined && thresholds.cpuThrottledRatio !== false && thresholds.cpuThrottledRatio > 0 && sample.cpuThrottledRatio !== undefined) {
		const r = sample.cpuThrottledRatio / thresholds.cpuThrottledRatio;
		if (r > value) value = r;
	}
	if (value < 0) value = 0; else if (value > 1) value = 1;
	return value;
}

// - Send-gate control frames -----------------------------------------------
// JSON control frames carrying no data body, JSON transport
// only. Routed through the existing JSON-control demux (prefix `{"type":`) on
// both ends; no new demux branch. ASCII-safe numeric serialization.

/**
 * Build the server-to-client window-grant control frame.
 * @param {number} count
 * @param {number} ttlMs
 * @returns {string}
 */
export function leaseGrantFrame(count, ttlMs) {
	return '{"type":"lease","count":' + leaseCount(count) + ',"ttlMs":' + leaseCount(ttlMs) + '}';
}

/**
 * Build the client-to-server window-replenish control frame. `queued` is the
 * sender's permit-starved backlog at request time (the optional additive field
 * of PROTOCOL.md section 3.6); it is omitted at 0 so a client with no backlog
 * emits the historical byte shape.
 * @param {number} n
 * @param {number} [queued]
 * @returns {string}
 */
export function requestNFrame(n, queued) {
	const q = leaseCount(queued);
	return '{"type":"request-n","n":' + (leaseCount(n) || 1) + (q > 0 ? ',"queued":' + q : '') + '}';
}

/**
 * The maximum byte length of a client-to-server control frame. A text frame at
 * or above this size is never parsed as a control frame (the demux stops at the
 * ceiling to keep the hot path from JSON-parsing large user payloads).
 * @type {number}
 */
export const CONTROL_FRAME_LIMIT = 8192;

/**
 * True when `bytes` begins with the 8-byte compact control-frame prefix
 * `{"type":` (ASCII 7b 22 74 79 70 65 22 3a).
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isControlFramePrefix(bytes) {
	return bytes.byteLength >= 8
		&& bytes[0] === 0x7b
		&& bytes[1] === 0x22
		&& bytes[2] === 0x74
		&& bytes[3] === 0x79
		&& bytes[4] === 0x70
		&& bytes[5] === 0x65
		&& bytes[6] === 0x22
		&& bytes[7] === 0x3a;
}

/**
 * Build the server-to-client frame rejecting an oversized control-shaped
 * frame: a text frame that begins `{"type":` but is at or above
 * CONTROL_FRAME_LIMIT, so it can never be acted on as a control frame. The
 * server sends this instead of letting the frame fall through silently, so the
 * client learns its control frame overflowed. `limit` is the ceiling in
 * bytes; `size` is the offending frame's byte length - the frame was rejected
 * without being parsed, so no `ref` or `type` can be echoed, and the size is
 * what lets a developer identify which frame overflowed. Built per rejection;
 * the path is exceptional, never hot.
 * @param {number} size
 * @returns {string}
 */
export function controlFrameTooLargeFrame(size) {
	return '{"type":"error","code":"CONTROL_FRAME_TOO_LARGE","limit":' + CONTROL_FRAME_LIMIT +
		',"size":' + size + '}';
}
