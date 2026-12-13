/**
 * Temporal codec for a fixed-cadence stream of numbers - one "slot" per value
 * series. Consecutive samples of a series (an entity's x, a cursor's y, a
 * telemetry gauge) are correlated, so each is encoded against the slot's
 * previous sample instead of in full:
 *
 *   - integers ride delta-of-delta: a value moving at a constant rate costs a
 *     single zero bit, and small changes ride 7 / 9 / 12-bit buckets before a
 *     32-bit escape.
 *   - other finite numbers ride XOR-against-previous: the XOR of two nearby
 *     doubles is mostly leading/trailing zeros, so only the meaningful middle
 *     bits travel, reusing the previous block's window when it fits.
 *
 * A per-value mode bit selects int vs float, so a series that mixes them (or
 * whose values wander in and out of the safe-integer range) stays correct with
 * no side channel. The first sample of a slot is written in full (64 bits).
 *
 * This is the general primitive behind the field-delta state wire; a codec
 * that carries fixed-cadence structured state (smooth entities today, cursors
 * / telemetry next) picks which fields changed and runs each numeric field's
 * value through a slot here. It knows nothing about entities or topics.
 *
 * Pure: no clocks, no timers, no runtime imports.
 *
 * @module svelte-adapter-uws/src/runtime/wire-stream
 */

import { f64ToWords, wordsToF64, clz64, ctz64 } from './wire-bits.js';

const f32Words = /* @__PURE__ */ (() => {
	const f32 = new Float32Array(1);
	const u32 = new Uint32Array(f32.buffer);
	return { f32, u32 };
})();

/** Reinterpret a float32 value as its IEEE-754 unsigned 32-bit pattern. */
function f32ToU32(v) {
	f32Words.f32[0] = v;
	return f32Words.u32[0] >>> 0;
}

/** Reassemble a float32 from its IEEE-754 unsigned 32-bit pattern. */
function u32ToF32(bits) {
	f32Words.u32[0] = bits >>> 0;
	return f32Words.f32[0];
}

/** Trailing zero bits of a non-zero 32-bit word (0..31). */
function ctz32(x) {
	return 31 - Math.clz32(x & -x);
}

/** Fresh per-series temporal state. Reset on reconnect / on the series ending. */
export function createStreamSlot() {
	return {
		has: false, // a previous sample exists
		prev: 0, // previous value
		prevDelta: 0, // previous first-difference (the dod chain)
		hasWindow: false, // a float64 XOR window is established
		wLead: 0, // window leading-zero count
		wLen: 64, // window meaningful-bit length
		/** @type {'int' | 'f32' | 'f64' | null} */
		mode: null, // Smooth number lane
		prevF32Bits: 0, // previous finite f32 bit pattern (u32)
		hasF32Window: false, // an f32 XOR window is established
		f32Lead: 0, // f32 window leading-zero count (0..31)
		f32Trail: 0 // f32 window trailing-zero count (0..31)
	};
}

// Destructure the words before performing any user-observable read or write.
const pair = { hi: 0, lo: 0 };

/** Write an XOR window as at most two fields, split at the word boundary. */
function writeSpan(bw, hi, lo, start, len) {
	const end = start + len;
	if (start < 32) {
		const stop = Math.min(end, 32);
		bw.writeBits(hi >>> (32 - stop), stop - start);
	}
	if (end > 32) bw.writeBits(lo >>> (64 - end), end - Math.max(start, 32));
}

/** Read a `len`-bit span at MSB index `start` back into two words. */
function readSpan(br, start, len) {
	const end = start + len;
	const stop = Math.min(end, 32);
	const hi = start < 32 ? br.readBits(stop - start) << (32 - stop) : 0;
	const lo = end > 32 ? br.readBits(end - Math.max(start, 32)) << (64 - end) : 0;
	return { hi: hi >>> 0, lo: lo >>> 0 };
}

/** Write `value` as a two's-complement field of `bits` bits (MSB first). */
function writeSigned(bw, value, bits) {
	bw.writeBits(value, bits);
}

/** Read a two's-complement field of `bits` bits. */
function readSigned(br, bits) {
	const shift = 32 - bits;
	return (br.readBits(bits) << shift) >> shift;
}

// Signed delta-of-delta buckets: prefix code + payload width. The escape width
// (32) bounds the int path; a dod outside it falls to the float path.
const DOD_MAX = 2147483648;

/**
 * Write one finite number into the stream against its slot. Advances the slot.
 * @param {import('./wire-bits.js').BitWriter} bw
 * @param {ReturnType<typeof createStreamSlot>} slot
 * @param {number} value - a finite number (the caller routes non-finite values
 *   to a literal path).
 */
export function writeStreamValue(bw, slot, value) {
	if (!slot.has) {
		const { hi, lo } = f64ToWords(value, pair);
		bw.writeBits(hi, 32);
		bw.writeBits(lo, 32);
		slot.has = true;
		slot.prev = value;
		slot.prevDelta = 0;
		slot.hasWindow = false;
		return;
	}
	// Int path when both ends are SAFE integers (so the delta arithmetic is
	// exact) and the double-difference lands in the escape range; otherwise the
	// XOR path (also exact - it round-trips the raw bits).
	if (Number.isSafeInteger(value) && Number.isSafeInteger(slot.prev)) {
		const delta = value - slot.prev;
		const dod = delta - slot.prevDelta;
		if (dod >= -DOD_MAX && dod < DOD_MAX) {
			bw.writeBit(0); // int mode
			if (dod === 0) {
				bw.writeBit(0);
			} else {
				bw.writeBit(1);
				if (dod >= -64 && dod <= 63) {
					bw.writeBit(0);
					writeSigned(bw, dod, 7);
				} else if (dod >= -256 && dod <= 255) {
					bw.writeBits(0b10, 2);
					writeSigned(bw, dod, 9);
				} else if (dod >= -2048 && dod <= 2047) {
					bw.writeBits(0b110, 3);
					writeSigned(bw, dod, 12);
				} else {
					bw.writeBits(0b111, 3);
					writeSigned(bw, dod, 32);
				}
			}
			slot.prev = value;
			slot.prevDelta = delta;
			return;
		}
	}
	// Float (XOR) path.
	bw.writeBit(1); // float mode
	const { hi, lo } = f64ToWords(value, pair);
	const { hi: prevHi, lo: prevLo } = f64ToWords(slot.prev, pair);
	const xhi = (hi ^ prevHi) >>> 0;
	const xlo = (lo ^ prevLo) >>> 0;
	if (xhi === 0 && xlo === 0) {
		bw.writeBit(0); // identical to prev
	} else {
		bw.writeBit(1);
		const lead = clz64(xhi, xlo);
		const trail = ctz64(xhi, xlo);
		const len = 64 - lead - trail;
		if (slot.hasWindow && lead >= slot.wLead && lead + len <= slot.wLead + slot.wLen) {
			bw.writeBit(0); // reuse the established window
			writeSpan(bw, xhi, xlo, slot.wLead, slot.wLen);
		} else {
			bw.writeBit(1); // new window
			bw.writeBits(lead, 6);
			bw.writeBits(len - 1, 6);
			writeSpan(bw, xhi, xlo, lead, len);
			slot.hasWindow = true;
			slot.wLead = lead;
			slot.wLen = len;
		}
	}
	slot.prev = value;
	slot.prevDelta = 0;
}

/**
 * Read one number written by {@link writeStreamValue}, advancing the slot the
 * same way. A truncated stream throws a RangeError (a dropped frame).
 * @param {import('./wire-bits.js').BitReader} br
 * @param {ReturnType<typeof createStreamSlot>} slot
 * @returns {number}
 */
export function readStreamValue(br, slot) {
	if (!slot.has) {
		const hi = br.readBits(32);
		const lo = br.readBits(32);
		const value = wordsToF64(hi, lo);
		slot.has = true;
		slot.prev = value;
		slot.prevDelta = 0;
		slot.hasWindow = false;
		return value;
	}
	if (br.readBit() === 0) {
		// Int mode.
		let dod = 0;
		if (br.readBit() === 1) {
			if (br.readBit() === 0) dod = readSigned(br, 7);
			else if (br.readBit() === 0) dod = readSigned(br, 9);
			else if (br.readBit() === 0) dod = readSigned(br, 12);
			else dod = readSigned(br, 32);
		}
		const delta = slot.prevDelta + dod;
		const value = slot.prev + delta;
		slot.prev = value;
		slot.prevDelta = delta;
		return value;
	}
	// Float mode.
	let value;
	const { hi: prevHi, lo: prevLo } = f64ToWords(slot.prev, pair);
	if (br.readBit() === 0) {
		value = slot.prev; // identical to prev
	} else {
		let lead;
		let len;
		if (br.readBit() === 0) {
			lead = slot.wLead;
			len = slot.wLen;
		} else {
			lead = br.readBits(6);
			len = br.readBits(6) + 1;
			slot.hasWindow = true;
			slot.wLead = lead;
			slot.wLen = len;
		}
		const x = readSpan(br, lead, len);
		value = wordsToF64((x.hi ^ prevHi) >>> 0, (x.lo ^ prevLo) >>> 0);
	}
	slot.prev = value;
	slot.prevDelta = 0;
	return value;
}

/** Write a non-zero signed delta-of-delta using the 7/9/12/32-bit buckets. */
function writeDodNonZero(bw, dod) {
	if (dod >= -64 && dod <= 63) {
		bw.writeBit(0);
		writeSigned(bw, dod, 7);
	} else if (dod >= -256 && dod <= 255) {
		bw.writeBits(0b10, 2);
		writeSigned(bw, dod, 9);
	} else if (dod >= -2048 && dod <= 2047) {
		bw.writeBits(0b110, 3);
		writeSigned(bw, dod, 12);
	} else {
		bw.writeBits(0b111, 3);
		writeSigned(bw, dod, 32);
	}
}

/** Read a non-zero signed delta-of-delta encoded by {@link writeDodNonZero}. */
function readDodNonZero(br) {
	if (br.readBit() === 0) return readSigned(br, 7);
	if (br.readBit() === 0) return readSigned(br, 9);
	if (br.readBit() === 0) return readSigned(br, 12);
	return readSigned(br, 32);
}

/** Write a non-zero 32-bit Gorilla XOR payload, reusing the slot's f32 window when it fits. */
function writeF32XorNonZero(bw, slot, xor) {
	const lead = Math.clz32(xor);
	const trail = ctz32(xor);
	const len = 32 - lead - trail;
	if (slot.hasF32Window && lead >= slot.f32Lead && trail >= slot.f32Trail) {
		bw.writeBit(0);
		const winLen = 32 - slot.f32Lead - slot.f32Trail;
		bw.writeBits(xor >>> slot.f32Trail, winLen);
	} else {
		bw.writeBit(1);
		bw.writeBits(lead, 5);
		bw.writeBits(len - 1, 5);
		bw.writeBits(xor >>> trail, len);
		slot.hasF32Window = true;
		slot.f32Lead = lead;
		slot.f32Trail = trail;
	}
}

/** Read a non-zero 32-bit Gorilla XOR payload and reconstruct the next finite float32. */
function readF32XorNonZero(br, slot) {
	let lead;
	let trail;
	let len;
	let newWindow = false;
	if (br.readBit() === 0) {
		if (!slot.hasF32Window) throw new RangeError('wire-stream: missing f32 XOR window');
		lead = slot.f32Lead;
		trail = slot.f32Trail;
		len = 32 - lead - trail;
	} else {
		lead = br.readBits(5);
		len = br.readBits(5) + 1;
		if (lead + len > 32) throw new RangeError('wire-stream: invalid f32 XOR window');
		trail = 32 - lead - len;
		newWindow = true;
	}
	const bits = br.readBits(len);
	const xor = (bits << trail) >>> 0;
	const curBits = (slot.prevF32Bits ^ xor) >>> 0;
	const value = u32ToF32(curBits);
	if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f32 value');
	if (newWindow) {
		slot.hasF32Window = true;
		slot.f32Lead = lead;
		slot.f32Trail = trail;
	}
	slot.prev = value;
	slot.prevDelta = 0;
	slot.prevF32Bits = curBits;
	slot.mode = 'f32';
	return value;
}

/** Write a non-zero 64-bit Gorilla XOR payload, reusing the slot's f64 window when it fits. */
function writeF64XorNonZero(bw, slot, xhi, xlo) {
	const lead = clz64(xhi, xlo);
	const trail = ctz64(xhi, xlo);
	const len = 64 - lead - trail;
	if (slot.hasWindow && lead >= slot.wLead && lead + len <= slot.wLead + slot.wLen) {
		bw.writeBit(0);
		writeSpan(bw, xhi, xlo, slot.wLead, slot.wLen);
	} else {
		bw.writeBit(1);
		bw.writeBits(lead, 6);
		bw.writeBits(len - 1, 6);
		writeSpan(bw, xhi, xlo, lead, len);
		slot.hasWindow = true;
		slot.wLead = lead;
		slot.wLen = len;
	}
}

/** Read a non-zero 64-bit Gorilla XOR payload and reconstruct the next finite float64. */
function readF64XorNonZero(br, slot) {
	const pv = f64ToWords(slot.prev);
	let lead;
	let len;
	let newWindow = false;
	if (br.readBit() === 0) {
		if (!slot.hasWindow) throw new RangeError('wire-stream: missing f64 XOR window');
		lead = slot.wLead;
		len = slot.wLen;
	} else {
		lead = br.readBits(6);
		len = br.readBits(6) + 1;
		if (lead + len > 64) throw new RangeError('wire-stream: invalid f64 XOR window');
		newWindow = true;
	}
	const x = readSpan(br, lead, len);
	const value = wordsToF64((x.hi ^ pv.hi) >>> 0, (x.lo ^ pv.lo) >>> 0);
	if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f64 value');
	if (newWindow) {
		slot.hasWindow = true;
		slot.wLead = lead;
		slot.wLen = len;
	}
	slot.prev = value;
	slot.prevDelta = 0;
	if (Number.isFinite(Math.fround(value))) slot.prevF32Bits = f32ToU32(value);
	slot.mode = 'f64';
	return value;
}

/** Apply a decoded integer delta-of-delta on the Smooth stream and advance the slot. */
function applyIntDod(slot, dod) {
	if (!Number.isSafeInteger(slot.prev)) {
		throw new RangeError('wire-stream: int lane requires safe integer baseline');
	}
	const delta = slot.prevDelta + dod;
	const value = slot.prev + delta;
	if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(value)) {
		throw new RangeError('wire-stream: integer stream overflow');
	}
	slot.prev = value;
	slot.prevDelta = delta;
	slot.prevF32Bits = f32ToU32(value);
	slot.mode = 'int';
	return value;
}

/** Read an integer delta-of-delta after a mode switch into `'int'`. */
function readIntSwitched(br, slot) {
	const dod = br.readBit() === 0 ? 0 : readDodNonZero(br);
	return applyIntDod(slot, dod);
}

/** Read an f32 value after a mode switch into `'f32'`. */
function readF32Switched(br, slot) {
	if (br.readBit() === 0) {
		const value = u32ToF32(slot.prevF32Bits);
		if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f32 value');
		slot.prev = value;
		slot.prevDelta = 0;
		slot.mode = 'f32';
		return value;
	}
	return readF32XorNonZero(br, slot);
}

/** Read an f64 value after a mode switch into `'f64'`. */
function readF64Switched(br, slot) {
	if (br.readBit() === 0) {
		const value = slot.prev;
		if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f64 value');
		slot.prevDelta = 0;
		slot.mode = 'f64';
		return value;
	}
	return readF64XorNonZero(br, slot);
}

/**
 * Write one finite number into the Smooth temporal stream against its slot.
 *
 * Uses a 3-lane mode-sticky encoding that stays 100% lossless for every finite
 * IEEE-754 JS number:
 *   - `'int'`: exact safe-integer delta-of-delta (1 bit when dod === 0).
 *   - `'f32'`: 32-bit Gorilla XOR for exact single-precision floats
 *     (`Math.fround(value) === value`), costing 1 bit on identical repeats and
 *     5+5-bit window headers on window changes.
 *   - `'f64'`: 64-bit Gorilla XOR fallback for full-precision doubles.
 *
 * @param {import('./wire-bits.js').BitWriter} bw
 * @param {ReturnType<typeof createStreamSlot>} slot
 * @param {number} value - finite JS number
 */
export function writeSmoothValue(bw, slot, value) {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new RangeError('wire-stream: value must be a finite number');
	}
	const isNegZero = Object.is(value, -0);
	const exactF32 = Math.fround(value) === value;
	if (!slot.has) {
		if (exactF32) {
			const bits = f32ToU32(value);
			bw.writeBit(0);
			bw.writeBits(bits, 32);
			slot.has = true;
			slot.prev = value;
			slot.prevDelta = 0;
			slot.prevF32Bits = bits;
			slot.hasWindow = false;
			slot.hasF32Window = false;
			slot.mode = Number.isSafeInteger(value) && !isNegZero ? 'int' : 'f32';
			return;
		}
		const w0 = f64ToWords(value);
		bw.writeBit(1);
		bw.writeBits(w0.hi, 32);
		bw.writeBits(w0.lo, 32);
		slot.has = true;
		slot.prev = value;
		slot.prevDelta = 0;
		slot.prevF32Bits = Number.isFinite(Math.fround(value)) ? f32ToU32(value) : 0;
		slot.hasWindow = false;
		slot.hasF32Window = false;
		slot.mode = Number.isSafeInteger(value) && !isNegZero ? 'int' : 'f64';
		return;
	}

	const curMode = slot.mode;
	// If currently in f32 and the value is bit-identical to prev, stay in f32
	// for 1 bit rather than paying a 3-bit mode switch into int.
	const stayF32Identical = curMode === 'f32' && exactF32 && Object.is(value, slot.prev);
	let useInt = false;
	let delta = 0;
	let dod = 0;
	if (!stayF32Identical && !isNegZero && Number.isSafeInteger(value) && Number.isSafeInteger(slot.prev) && !Object.is(slot.prev, -0)) {
		delta = value - slot.prev;
		if (Number.isSafeInteger(delta)) {
			dod = delta - slot.prevDelta;
			if (Number.isSafeInteger(dod) && dod >= -DOD_MAX && dod < DOD_MAX) {
				useInt = true;
			}
		}
	}

	if (useInt) {
		if (curMode === 'int') {
			if (dod === 0) {
				bw.writeBit(0);
			} else if (dod >= -64 && dod <= 63) {
				// Mode 10, short correction 0, seven signed bits.
				bw.writeBits(512 | (dod & 127), 10);
			} else {
				bw.writeBits(0b10, 2);
				writeDodNonZero(bw, dod);
			}
		} else {
			// From 'f32' or 'f64', prefix 110 selects 'int'.
			bw.writeBits(0b110, 3);
			if (dod === 0) {
				bw.writeBit(0);
			} else {
				bw.writeBit(1);
				writeDodNonZero(bw, dod);
			}
		}
		slot.prev = value;
		slot.prevDelta = delta;
		if (Number.isFinite(Math.fround(value))) slot.prevF32Bits = f32ToU32(value);
		slot.mode = 'int';
		return;
	}

	if (exactF32) {
		const curBits = f32ToU32(value);
		const xor = (curBits ^ slot.prevF32Bits) >>> 0;
		if (curMode === 'f32') {
			if (xor === 0) {
				bw.writeBit(0);
			} else {
				bw.writeBits(0b10, 2);
				writeF32XorNonZero(bw, slot, xor);
			}
		} else {
			// From 'int': 110 selects 'f32'; from 'f64': 111 selects 'f32'.
			bw.writeBits(curMode === 'int' ? 0b110 : 0b111, 3);
			if (xor === 0) {
				bw.writeBit(0);
			} else {
				bw.writeBit(1);
				writeF32XorNonZero(bw, slot, xor);
			}
		}
		slot.prev = value;
		slot.prevDelta = 0;
		slot.prevF32Bits = curBits;
		slot.mode = 'f32';
		return;
	}

	// Full-precision f64 fallback.
	const cur = f64ToWords(value);
	const pv = f64ToWords(slot.prev);
	const xhi = (cur.hi ^ pv.hi) >>> 0;
	const xlo = (cur.lo ^ pv.lo) >>> 0;
	if (curMode === 'f64') {
		if (xhi === 0 && xlo === 0) {
			bw.writeBit(0);
		} else {
			bw.writeBits(0b10, 2);
			writeF64XorNonZero(bw, slot, xhi, xlo);
		}
	} else {
		// From 'int' or 'f32', prefix 111 selects 'f64'.
		bw.writeBits(0b111, 3);
		if (xhi === 0 && xlo === 0) {
			bw.writeBit(0);
		} else {
			bw.writeBit(1);
			writeF64XorNonZero(bw, slot, xhi, xlo);
		}
	}
	slot.prev = value;
	slot.prevDelta = 0;
	if (Number.isFinite(Math.fround(value))) slot.prevF32Bits = f32ToU32(value);
	slot.mode = 'f64';
}

/**
 * Read one finite number written by {@link writeSmoothValue}, advancing the
 * slot in lockstep. Rejects truncated streams, invalid XOR windows, and
 * non-finite decoded floats with a `RangeError`.
 *
 * @param {import('./wire-bits.js').BitReader} br
 * @param {ReturnType<typeof createStreamSlot>} slot
 * @returns {number}
 */
export function readSmoothValue(br, slot) {
	if (!slot.has) {
		if (br.readBit() === 0) {
			const bits = br.readBits(32) >>> 0;
			const value = u32ToF32(bits);
			if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f32 value');
			slot.has = true;
			slot.prev = value;
			slot.prevDelta = 0;
			slot.prevF32Bits = bits;
			slot.hasWindow = false;
			slot.hasF32Window = false;
			slot.mode = Number.isSafeInteger(value) && !Object.is(value, -0) ? 'int' : 'f32';
			return value;
		}
		const hi = br.readBits(32);
		const lo = br.readBits(32);
		const value = wordsToF64(hi, lo);
		if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f64 value');
		slot.has = true;
		slot.prev = value;
		slot.prevDelta = 0;
		slot.prevF32Bits = Number.isFinite(Math.fround(value)) ? f32ToU32(value) : 0;
		slot.hasWindow = false;
		slot.hasF32Window = false;
		slot.mode = Number.isSafeInteger(value) && !Object.is(value, -0) ? 'int' : 'f64';
		return value;
	}

	const curMode = slot.mode;
	if (curMode === 'int') {
		// In the common integer lane a constant velocity takes one bit.
		// A small correction uses 100 followed by a signed seven-bit word.
		// Inspect both at once whenever ten bits are available.
		const at = br._byte;
		const bit = br._bit;
		const bytes = br._buf;
		if ((bytes.length - at) * 8 >= bit + 10) {
			const prefix = ((bytes[at] << 16 | bytes[at + 1] << 8 | (bytes[at + 2] ?? 0)) >>> (14 - bit)) & 1023;
			if (prefix < 640) {
				const advance = bit + (prefix < 512 ? 1 : 10);
				br._byte = at + (advance >>> 3);
				br._bit = advance & 7;
				return applyIntDod(slot, prefix < 512 ? 0 : (prefix << 25) >> 25);
			}
		}
		if (br.readBit() === 0) return applyIntDod(slot, 0);
		if (br.readBit() === 0) return applyIntDod(slot, readDodNonZero(br));
		if (br.readBit() === 0) return readF32Switched(br, slot);
		return readF64Switched(br, slot);
	}
	if (curMode === 'f32') {
		if (br.readBit() === 0) {
			const value = u32ToF32(slot.prevF32Bits);
			if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f32 value');
			slot.prev = value;
			slot.prevDelta = 0;
			return value;
		}
		if (br.readBit() === 0) return readF32XorNonZero(br, slot);
		if (br.readBit() === 0) return readIntSwitched(br, slot);
		return readF64Switched(br, slot);
	}
	if (curMode === 'f64') {
		if (br.readBit() === 0) {
			const value = slot.prev;
			if (!Number.isFinite(value)) throw new RangeError('wire-stream: non-finite f64 value');
			slot.prevDelta = 0;
			return value;
		}
		if (br.readBit() === 0) return readF64XorNonZero(br, slot);
		if (br.readBit() === 0) return readIntSwitched(br, slot);
		return readF32Switched(br, slot);
	}
	throw new RangeError('wire-stream: invalid Smooth slot mode');
}
