/**
 * MSB-first bit stream reader/writer over a byte buffer, plus the IEEE-754
 * double <-> 64-bit-word helpers a XOR-based float stream needs.
 *
 * The byte codecs (wire.js) are byte-aligned; a temporal value stream
 * (wire-stream.js) packs many sub-byte control codes and variable-width
 * payloads, so it needs a bit granularity the byte writer cannot express.
 * Bits are written most-significant first and read back in the same order, so
 * a value written as `writeBits(v, n)` reads back as `readBits(n)` unchanged.
 *
 * A 64-bit quantity is carried as a `{ hi, lo }` pair of unsigned 32-bit words
 * (JS bitwise ops are 32-bit, so a double's 64 bits never live in one integer).
 * `writeBits` takes a count up to 32; a 64-bit field is written as two halves.
 *
 * Pure: no clocks, no timers, no imports - it bundles for the browser and runs
 * under a deterministic harness unchanged.
 *
 * @module svelte-adapter-uws/src/runtime/wire-bits
 */

// Word order within the Float64Array view is platform-endian. Keep the
// scratch buffer and its probe together so an unused codec needs neither.
const floatWords = /* @__PURE__ */ (() => {
	const floats = new Float64Array(1);
	const words = new Uint32Array(floats.buffer);
	floats[0] = 2; // The high word is non-zero, and the low word is zero.
	const high = words[0] !== 0 ? 0 : 1;
	return { floats, words, high, low: high ^ 1 };
})();

/**
 * Split a JS number's IEEE-754 double encoding into two unsigned 32-bit words.
 * @param {number} v
 * @param {{ hi:number, lo:number }} [out] Optional reusable word pair.
 * @returns {{ hi: number, lo: number }} `hi` is the sign/exponent/high-mantissa
 *   word, `lo` the low-mantissa word - both `>>> 0` unsigned.
 */
export function f64ToWords(v, out = { hi: 0, lo: 0 }) {
	const { floats, words, high, low } = floatWords;
	floats[0] = v;
	// A setter on the output can start another conversion.
	const hi = words[high];
	const lo = words[low];
	out.hi = hi;
	out.lo = lo;
	return out;
}

/**
 * Reassemble a JS number from the two words {@link f64ToWords} produced.
 * @param {number} hi @param {number} lo
 * @returns {number}
 */
export function wordsToF64(hi, lo) {
	const { floats, words, high, low } = floatWords;
	words[high] = hi >>> 0;
	words[low] = lo >>> 0;
	return floats[0];
}

/**
 * Count leading zero bits of a 64-bit value given as two words (0..64).
 * @param {number} hi @param {number} lo
 */
export function clz64(hi, lo) {
	if (hi !== 0) return Math.clz32(hi);
	if (lo !== 0) return 32 + Math.clz32(lo);
	return 64;
}

/**
 * Count trailing zero bits of a 64-bit value given as two words (0..64).
 * @param {number} hi @param {number} lo
 */
export function ctz64(hi, lo) {
	if (lo !== 0) return ctz32(lo);
	if (hi !== 0) return 32 + ctz32(hi);
	return 64;
}

/** Trailing zeros of a non-zero 32-bit word. */
function ctz32(x) {
	// 31 - clz32(lowest set bit).
	return 31 - Math.clz32(x & -x);
}

/**
 * Accumulates bits most-significant first into a growing byte array.
 */
export class BitWriter {
	constructor() {
		this.bytes = new Uint8Array(32);
		this.reset();
	}

	reset() {
		this.len = 0;
		this.cur = 0;
		this.nbits = 0;
	}

	/** @param {number} byte */
	_push(byte) {
		if (this.len === this.bytes.length) {
			const next = new Uint8Array(this.len * 2);
			next.set(this.bytes);
			this.bytes = next;
		}
		this.bytes[this.len++] = byte;
	}

	/** Write one bit (its low bit is used). @param {number} b */
	writeBit(b) {
		this.cur = (this.cur << 1) | (b & 1);
		if (++this.nbits === 8) {
			this._push(this.cur);
			this.cur = 0;
			this.nbits = 0;
		}
	}

	/**
	 * Write the low 0..32 bits MSB first. Consume the leading fragment
	 * separately so a full word never needs a shift by 32.
	 * @param {number} value @param {number} count
	 */
	writeBits(value, count) {
		const free = 8 - this.nbits;
		if (count < free) {
			this.cur = (this.cur << count) | (value & ((1 << count) - 1));
			this.nbits += count;
			return;
		}
		count -= free;
		this._push((this.cur << free) | ((value >>> count) & ((1 << free) - 1)));
		while (count >= 8) {
			count -= 8;
			this._push(value >>> count);
		}
		this.cur = value & ((1 << count) - 1);
		this.nbits = count;
	}

	_flush() {
		if (this.nbits > 0) {
			this._push(this.cur << (8 - this.nbits));
			this.cur = 0;
			this.nbits = 0;
		}
	}

	/** Append without allocating an owned intermediate byte array.
	 * @param {import('./wire.js').ByteWriter} writer */
	appendTo(writer) {
		this._flush();
		// A short position delta costs less to copy than to wrap in a view.
		if (this.len <= 16 && this.bytes.buffer !== writer._ab) {
			writer._ensure(this.len);
			for (let i = 0; i < this.len; i++) writer._buf[writer.len++] = this.bytes[i];
		} else {
			writer.bytes(this.bytes.subarray(0, this.len));
		}
	}

	/** @returns {Uint8Array} An owned stream with the final byte zero-padded. */
	finish() {
		this._flush();
		return this.bytes.slice(0, this.len);
	}
}

/** Share a bit buffer only for the lifetime of a borrowed frame writer. */
export function bitWriterFor(scratch) {
	if (!scratch) return new BitWriter();
	const writer = scratch.bits ??= new BitWriter();
	writer.reset();
	return writer;
}

/**
 * Reads bits most-significant first from a byte buffer, symmetric to
 * {@link BitWriter}. A read past the end throws a RangeError (a dropped frame).
 */
export class BitReader {
	/** @param {Uint8Array} buf @param {number} [offset] */
	constructor(buf, offset = 0) {
		this._buf = buf;
		this._byte = offset;
		this._bit = 0; // 0..7, MSB first
	}

	/** Only zero padding may remain in the final, partially read byte. */
	get done() {
		if (!this._bit) return this._byte === this._buf.length;
		return this._byte + 1 === this._buf.length && (this._buf[this._byte] & ((1 << (8 - this._bit)) - 1)) === 0;
	}

	/** @returns {number} 0 or 1 */
	readBit() {
		if (this._byte >= this._buf.length) throw new RangeError();
		const b = (this._buf[this._byte] >>> (7 - this._bit)) & 1;
		if (++this._bit === 8) {
			this._bit = 0;
			this._byte++;
		}
		return b;
	}

	/**
	 * Read `count` bits (0 <= count <= 32) MSB first as an unsigned integer.
	 * @param {number} count @returns {number}
	 */
	readBits(count) {
		if (!count) return 0;
		const buf = this._buf;
		let at = this._byte;
		const first = 8 - this._bit;
		const end = this._bit + count;
		if (end > (buf.length - at) * 8) throw new RangeError();
		this._byte = at + (end >>> 3);
		this._bit = end & 7;
		if (count <= first) return (buf[at] >>> (first - count)) & ((1 << count) - 1);
		let value = buf[at++] & ((1 << first) - 1);
		count -= first;
		while (count >= 8) {
			value = (value << 8) | buf[at++];
			count -= 8;
		}
		if (count) value = (value << count) | (buf[at] >>> (8 - count));
		return value >>> 0;
	}
}
