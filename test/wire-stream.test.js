import { describe, it, expect, vi } from 'vitest';
import { ByteWriter } from '../src/runtime/wire.js';
import { BitWriter, BitReader, f64ToWords, wordsToF64, clz64, ctz64 } from '../src/runtime/wire-bits.js';
import {
	createStreamSlot,
	writeStreamValue,
	readStreamValue,
	writeSmoothValue,
	readSmoothValue
} from '../src/runtime/wire-stream.js';

/** Deterministic LCG so the property runs reproduce bit-for-bit. */
function lcg(seed) {
	let s = seed >>> 0;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

/** Round-trip a whole value series through one encode slot and one decode slot. */
function roundTrip(values) {
	const bw = new BitWriter();
	const es = createStreamSlot();
	for (const v of values) writeStreamValue(bw, es, v);
	const bytes = bw.finish();
	const br = new BitReader(bytes);
	const ds = createStreamSlot();
	const out = values.map(() => readStreamValue(br, ds));
	return { out, bytes };
}

describe('wire-bits', () => {
	it('copies overlapping packed bytes before overwriting their source', () => {
		const frame = new ByteWriter();
		const bits = new BitWriter();
		bits.bytes = frame._buf.subarray(0, 4);
		bits.writeBits(0x01020304, 32);
		frame.len = 1;
		bits.appendTo(frame);
		expect([...frame.take()]).toEqual([1, 1, 2, 3, 4]);
	});

	it('appends short tails without creating a view and pads only the final byte', () => {
		class MeasuredBytes extends Uint8Array {
			views = 0;
			subarray(start, end) {
				this.views++;
				return super.subarray(start, end);
			}
		}
		const bits = new BitWriter();
		const bytes = new MeasuredBytes(bits.bytes.length);
		bits.bytes = bytes;
		for (const count of [0, 1, 7, 8, 9, 127, 128, 129, 255]) {
			bits.reset();
			bytes.views = 0;
			const expected = new Uint8Array(Math.ceil(count / 8));
			for (let i = 0; i < count; i++) {
				const value = i % 3 === 0 ? 1 : 0;
				bits.writeBit(value);
				expected[i >> 3] |= value << (7 - (i & 7));
			}
			const frame = new ByteWriter(1);
			frame.u8(9);
			bits.appendTo(frame);
			expect([...frame.take()]).toEqual([9, ...expected]);
			if (count <= 128) expect(bytes.views).toBe(0);
		}
	});

	it('round-trips arbitrary bit fields MSB-first', () => {
		const bw = new BitWriter();
		bw.writeBit(1);
		bw.writeBits(0b101, 3);
		bw.writeBits(0xdeadbeef, 32); // top bit set: must not sign-extend
		bw.writeBits(0, 5);
		const br = new BitReader(bw.finish());
		expect(br.readBit()).toBe(1);
		expect(br.readBits(3)).toBe(0b101);
		expect(br.readBits(32)).toBe(0xdeadbeef);
		expect(br.readBits(5)).toBe(0);
	});

	it('packs every field width at every bit offset and retains prior results across resets', () => {
		const writer = new BitWriter();
		const random = lcg(91);
		for (let offset = 0; offset < 8; offset++) {
			writer.writeBits(0, offset);
			let bits = '0'.repeat(offset);
			for (let width = 0; width <= 32; width++) {
				const value = (random() * 2 ** 32) >>> 0;
				writer.writeBits(value, width);
				bits += value.toString(2).padStart(32, '0').slice(32 - width);
			}
			const expected = Uint8Array.from(bits.match(/.{1,8}/g), byte => parseInt(byte.padEnd(8, '0'), 2));
			const bytes = writer.finish();
			const reader = new BitReader(expected);
			expect(reader.readBits(offset)).toBe(0);
			let pos = offset;
			for (let width = 0; width <= 32; width++) {
				expect(reader.readBits(width)).toBe(width ? parseInt(bits.slice(pos, pos + width), 2) : 0);
				pos += width;
			}
			expect(() => reader.readBits(8)).toThrow(RangeError);
			writer.reset();
			writer.writeBits(0xffffffff, 32);
			expect(bytes).toEqual(expected);
			writer.reset();
		}
	});

	it('throws on a read past the end', () => {
		const bw = new BitWriter();
		bw.writeBits(0b1, 1);
		const br = new BitReader(bw.finish());
		br.readBit();
		expect(() => {
			for (let i = 0; i < 100; i++) br.readBit();
		}).toThrow(RangeError);
	});

	it('splits and reassembles a double losslessly', () => {
		for (const v of [0, 1, -1, 3.14159, 1e300, -1e-300, Number.MAX_VALUE, Number.MIN_VALUE, 2 ** 53]) {
			const { hi, lo } = f64ToWords(v);
			expect(wordsToF64(hi, lo)).toBe(v);
		}
	});

	it('snapshots both words before an output setter can reuse the float buffer', () => {
		const pair = {};
		f64ToWords(1.1, {
			set hi(word) { pair.hi = word; f64ToWords(1); },
			set lo(word) { pair.lo = word; }
		});
		expect(wordsToF64(pair.hi, pair.lo)).toBe(1.1);
	});

	it('counts leading and trailing zero bits of a 64-bit word', () => {
		expect(clz64(0, 0)).toBe(64);
		expect(ctz64(0, 0)).toBe(64);
		expect(clz64(0x80000000, 0)).toBe(0);
		expect(clz64(0, 1)).toBe(63);
		expect(ctz64(0, 1)).toBe(0);
		expect(ctz64(0x80000000, 0)).toBe(63);
		expect(ctz64(1, 0)).toBe(32);
	});
});

describe('wire-stream temporal codec', () => {
	it('round-trips a single value (full first sample)', () => {
		for (const v of [0, 42, -7, 3.5, 1e-9, 1e12]) {
			expect(roundTrip([v]).out).toEqual([v]);
		}
	});

	it('round-trips a constant integer series in near-zero bits', () => {
		const { out, bytes } = roundTrip([100, 100, 100, 100, 100, 100]);
		expect(out).toEqual([100, 100, 100, 100, 100, 100]);
		// 8 bytes for the first sample; the five repeats are ~1 bit each.
		expect(bytes.length).toBeLessThanOrEqual(10);
	});

	it('round-trips a linearly ramping integer series cheaply (dod = 0)', () => {
		const vals = [1000, 1001, 1002, 1003, 1004, 1005, 1006];
		const { out, bytes } = roundTrip(vals);
		expect(out).toEqual(vals);
		// Full sample + one 9-bit step + five 2-bit dod-zero steps ~= 11 bytes,
		// far under the 7 * 8 = 56 bytes a raw double series would cost.
		expect(bytes.length).toBeLessThanOrEqual(12);
		expect(bytes.length).toBeLessThan(vals.length * 8);
	});

	it('round-trips integers across every dod bucket and the escape', () => {
		const vals = [0, 1, 3, 70, 70 + 300, 70 + 300 + 5000, 70 + 300 + 5000 + 5_000_000, -2_000_000_000, 2_000_000_000];
		expect(roundTrip(vals).out).toEqual(vals);
	});

	it('round-trips negative and large safe integers', () => {
		const vals = [-1, -2, -1000, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0];
		expect(roundTrip(vals).out).toEqual(vals);
	});

	it('round-trips a smoothly ramping float series (XOR window)', () => {
		const vals = [];
		let x = 100.25;
		for (let i = 0; i < 32; i++) {
			vals.push(x);
			x += 0.5;
		}
		expect(roundTrip(vals).out).toEqual(vals);
	});

	it('round-trips repeated floats and float edge values', () => {
		const vals = [3.14, 3.14, 3.14, -2.5, -2.5, 1e300, -1e-300, Number.MAX_VALUE, Number.MIN_VALUE, 0.1, 0.2, 0.3];
		expect(roundTrip(vals).out).toEqual(vals);
	});

	it('round-trips series that mix ints and floats freely', () => {
		const vals = [10, 10.5, 11, 11, 0.001, 12, -3, -3.25, 2 ** 40, 2 ** 40 + 1, 0.5, 0.5];
		expect(roundTrip(vals).out).toEqual(vals);
	});

	it('keeps signed zero through mode changes and falls back to XOR for an unsafe difference', () => {
		const values = [1, -0, -0, 0.125, -0, 0, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER];
		expect(roundTrip(values).out).toEqual(values);
		const slot = Object.assign(createStreamSlot(), { has: true, prev: -1, prevDelta: Number.MAX_SAFE_INTEGER });
		const w = new BitWriter();
		writeStreamValue(w, slot, Number.MAX_SAFE_INTEGER);
		expect(new BitReader(w.finish()).readBit()).toBe(1);
		expect(slot.prevDelta).toBe(0);
	});

	it('accepts only finite initial samples without advancing the slot on failure', () => {
		for (const value of [Infinity, -Infinity, NaN]) {
			const slot = createStreamSlot();
			const bytes = new Uint8Array(8);
			new DataView(bytes.buffer).setFloat64(0, value);
			expect(() => readStreamValue(new BitReader(bytes), slot)).toThrow(RangeError);
			expect(() => writeStreamValue(new BitWriter(), slot, value)).toThrow(RangeError);
			expect(slot).toEqual(createStreamSlot());
		}
	});

	it('keeps the previous number and window until the complete sample is valid', () => {
		const slot = Object.assign(createStreamSlot(), { has: true, prev: 1 });
		function reject(bits) {
			const prior = { ...slot };
			const w = new BitWriter();
			for (const [value, width] of bits) w.writeBits(value, width);
			expect(() => readStreamValue(new BitReader(w.finish()), slot)).toThrow(RangeError);
			expect(slot).toEqual(prior);
		}
		reject([[6, 3], [0, 32], [0, 32]]); // window reuse before the first window
		reject([[7, 3], [63, 6], [1, 6], [0, 2]]); // a span ending after bit 64
		reject([[7, 3], [1, 6], [0, 6], [1, 1]]); // 1 XOR the high exponent bit is Infinity
		slot.hasWindow = true;
		slot.wLead = 2;
		slot.wLen = 3;
		reject([[7, 3], [0, 6], [63, 6], [1, 1]]); // short replacement window
		slot.prev = 0.5;
		reject([[0, 2]]);
		slot.prev = Number.MAX_SAFE_INTEGER;
		slot.prevDelta = 1;
		reject([[0, 2]]);
		slot.prev = -1;
		slot.prevDelta = Number.MAX_SAFE_INTEGER;
		reject([[2, 3], [1, 7]]);
	});

	it('round-trips 300 random mixed series exactly (property)', () => {
		const rnd = lcg(0x1234);
		for (let t = 0; t < 300; t++) {
			const n = 1 + Math.floor(rnd() * 20);
			const vals = [];
			for (let i = 0; i < n; i++) {
				const r = rnd();
				if (r < 0.4) vals.push(Math.floor((rnd() - 0.5) * 2_000_000)); // int
				else if (r < 0.7) vals.push((rnd() - 0.5) * 1e6); // float
				else if (vals.length) vals.push(vals[vals.length - 1]); // repeat
				else vals.push(0);
			}
			const { out } = roundTrip(vals);
			expect(out).toEqual(vals);
		}
	});

	it('a truncated stream throws (dropped frame), never a wrong value', () => {
		const bw = new BitWriter();
		const es = createStreamSlot();
		for (const v of [100, 101, 102, 103]) writeStreamValue(bw, es, v);
		const bytes = bw.finish();
		// Lop off the tail; decoding the full count must throw rather than fabricate.
		const cut = bytes.subarray(0, Math.max(1, bytes.length - 1));
		const br = new BitReader(cut);
		const ds = createStreamSlot();
		expect(() => {
			for (let i = 0; i < 4; i++) readStreamValue(br, ds);
		}).toThrow(RangeError);
	});
});

/** Round-trip a series through v2 (int dod + f32 Gorilla XOR + f64 fallback). */
function roundTripV2(values) {
	const bw = new BitWriter();
	const es = createStreamSlot();
	for (const v of values) writeSmoothValue(bw, es, v);
	const bytes = bw.finish();
	const br = new BitReader(bytes);
	const ds = createStreamSlot();
	const out = values.map(() => readSmoothValue(br, ds));
	return { out, bytes, encSlot: es, decSlot: ds };
}

describe('wire-stream v2 (f32 Gorilla XOR lane)', () => {
	it('encodes exact f32 repeats in 1 bit per sample', () => {
		const vals = Array(40).fill(Math.fround(12.375));
		const { out, bytes, encSlot, decSlot } = roundTripV2(vals);
		expect(out).toEqual(vals);
		expect(encSlot.mode).toBe('f32');
		expect(decSlot.mode).toBe('f32');
		// First sample = 1 + 32 = 33 bits; 39 repeats = 39 bits -> 72 bits = 9 bytes!
		expect(bytes.length).toBe(9);
	});

	it('shrinks drifting f32 physics streams significantly vs v1 f64 XOR', () => {
		const vals = [];
		let x = Math.fround(100.125);
		const step = Math.fround(0.0625);
		for (let i = 0; i < 64; i++) {
			vals.push(Math.fround(x + Math.fround((i % 7) * 0.015625)));
			x = Math.fround(x + step);
		}
		const v1 = roundTrip(vals);
		const v2 = roundTripV2(vals);
		expect(v2.out).toEqual(vals);
		expect(v2.encSlot.mode).toBe('f32');
		expect(v2.decSlot.mode).toBe('f32');
		expect(v2.bytes.length).toBeLessThan(v1.bytes.length);
	});

	it('handles f32 XOR window changes cleanly across wide dynamic ranges', () => {
		const vals = [
			Math.fround(0.25),
			Math.fround(0.2500001),
			Math.fround(1024.5),
			Math.fround(-4096.75),
			Math.fround(1e-20),
			Math.fround(1e20),
			Math.fround(-1e-20),
			Math.fround(0.5)
		];
		const { out, encSlot, decSlot } = roundTripV2(vals);
		expect(out).toEqual(vals);
		expect(encSlot.mode).toBe('f32');
		expect(decSlot.mode).toBe('f32');
	});

	it('switches seamlessly between int, f32, and f64 lanes in lockstep', () => {
		const vals = [
			100, 101, 102, 103, // int ramp
			Math.fround(103.5), Math.fround(103.5), Math.fround(104.25), // int -> f32
			0.1, 0.1, 0.2, 0.3, // f32 -> f64 (non-f32 exact doubles)
			Math.fround(3.5), Math.fround(3.5), // f64 -> f32
			1000, 1005, 1010, // f32 -> int
			1e300, -1e-300, Number.MAX_VALUE, Number.MIN_VALUE, // int -> f64
			Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, Number.MIN_SAFE_INTEGER // f64 -> int / huge safe ints
		];
		const { out, encSlot, decSlot } = roundTripV2(vals);
		expect(out).toEqual(vals);
		expect(encSlot.mode).toBe(decSlot.mode);
	});

	it('preserves negative zero and subnormals losslessly', () => {
		const f32Subnormal = Math.fround(2 ** -149);
		const negF32Subnormal = Math.fround(-(2 ** -149));
		const vals = [-0, -0, 0, -0, f32Subnormal, negF32Subnormal, Number.MIN_VALUE, -Number.MIN_VALUE, 0];
		const { out } = roundTripV2(vals);
		expect(out.length).toBe(vals.length);
		for (let i = 0; i < vals.length; i++) {
			expect(Object.is(out[i], vals[i])).toBe(true);
		}
	});

	it('encodes constant-velocity integer series in 1 bit per sample', () => {
		const vals = [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009];
		const { out, bytes, encSlot } = roundTripV2(vals);
		expect(out).toEqual(vals);
		expect(encSlot.mode).toBe('int');
		// First sample 33 bits + one 9-bit dod step (2+1+7=10 bits) + eight 1-bit dod=0 steps = 51 bits -> 7 bytes!
		expect(bytes.length).toBeLessThanOrEqual(8);
	});

	it('rejects non-finite inputs on encode and non-finite decoded f32/f64 bits on decode', () => {
		const bw = new BitWriter();
		const s = createStreamSlot();
		expect(() => writeSmoothValue(bw, s, NaN)).toThrow(RangeError);
		expect(() => writeSmoothValue(bw, s, Infinity)).toThrow(RangeError);
		expect(() => writeSmoothValue(bw, s, -Infinity)).toThrow(RangeError);

		// Crafted initial f32 NaN (0x7fc00000) and +Infinity (0x7f800000)
		for (const badBits of [0x7fc00000, 0x7f800000, 0xff800000]) {
			const badBw = new BitWriter();
			badBw.writeBit(0); // f32 initial tag
			badBw.writeBits(badBits, 32);
			const br = new BitReader(badBw.finish());
			expect(() => readSmoothValue(br, createStreamSlot())).toThrow(RangeError);
		}

		// Crafted f32 XOR producing NaN after valid initial f32 (0.5 = 0x3f000000; XOR 0x40c00000 -> 0x7fc00000)
		const badXorBw = new BitWriter();
		const enc = createStreamSlot();
		writeSmoothValue(badXorBw, enc, 0.5);
		// Stay in f32 non-zero XOR (`10`), new window (`1`), lead=1, len=9 (len-1=8), bits=0x40c00000 >>> 22 = 0x103
		badXorBw.writeBits(0b10, 2);
		badXorBw.writeBit(1);
		badXorBw.writeBits(1, 5);
		badXorBw.writeBits(8, 5);
		badXorBw.writeBits(0x103, 9);
		const brXor = new BitReader(badXorBw.finish());
		const dec = createStreamSlot();
		expect(readSmoothValue(brXor, dec)).toBe(0.5);
		expect(() => readSmoothValue(brXor, dec)).toThrow(RangeError);

		// Crafted invalid f32 XOR window (lead=30, len=5 -> lead + len = 35 > 32)
		const badWinBw = new BitWriter();
		const encWin = createStreamSlot();
		writeSmoothValue(badWinBw, encWin, 0.5);
		badWinBw.writeBits(0b10, 2);
		badWinBw.writeBit(1);
		badWinBw.writeBits(30, 5);
		badWinBw.writeBits(4, 5);
		badWinBw.writeBits(0x1f, 5);
		const brWin = new BitReader(badWinBw.finish());
		const decWin = createStreamSlot();
		expect(readSmoothValue(brWin, decWin)).toBe(0.5);
		expect(() => readSmoothValue(brWin, decWin)).toThrow(RangeError);

		// Atomic rollback: a failed new-window f32 read (non-finite or truncated)
		// must leave hasF32Window / f32Lead / f32Trail untouched.
		expect(dec.hasF32Window).toBe(false);
		expect(dec.f32Lead).toBe(0);
		expect(dec.f32Trail).toBe(0);

		const truncF32Bw = new BitWriter();
		const encTrunc = createStreamSlot();
		writeSmoothValue(truncF32Bw, encTrunc, 0.5);
		// New window: stay in f32 (10), new window (1), lead=2, len=16 (15), only 4 payload bits
		truncF32Bw.writeBits(0b10, 2);
		truncF32Bw.writeBit(1);
		truncF32Bw.writeBits(2, 5);
		truncF32Bw.writeBits(15, 5);
		truncF32Bw.writeBits(0b1010, 4);
		const brTrunc = new BitReader(truncF32Bw.finish());
		const decTrunc = createStreamSlot();
		expect(readSmoothValue(brTrunc, decTrunc)).toBe(0.5);
		expect(() => readSmoothValue(brTrunc, decTrunc)).toThrow(RangeError);
		expect(decTrunc.hasF32Window).toBe(false);
		expect(decTrunc.f32Lead).toBe(0);
		expect(decTrunc.f32Trail).toBe(0);
	});

	it('round-trips 300 random mixed int/f32/f64/repeat series losslessly (property)', () => {
		const rnd = lcg(0x9e3779b9);
		for (let t = 0; t < 300; t++) {
			const n = 1 + Math.floor(rnd() * 24);
			const vals = [];
			for (let i = 0; i < n; i++) {
				const r = rnd();
				if (r < 0.3) vals.push(Math.floor((rnd() - 0.5) * 2_000_000));
				else if (r < 0.6) vals.push(Math.fround((rnd() - 0.5) * 1e4));
				else if (r < 0.8) vals.push((rnd() - 0.5) * 1e6);
				else if (vals.length) vals.push(vals[vals.length - 1]);
				else vals.push(0);
			}
			const { out } = roundTripV2(vals);
			expect(out).toEqual(vals);
		}
	});

	it('throws RangeError on a truncated v2 stream', () => {
		const bw = new BitWriter();
		const es = createStreamSlot();
		for (const v of [Math.fround(1.25), Math.fround(2.5), Math.fround(3.75), 0.1]) {
			writeSmoothValue(bw, es, v);
		}
		const bytes = bw.finish();
		const cut = bytes.subarray(0, Math.max(1, bytes.length - 1));
		const br = new BitReader(cut);
		const ds = createStreamSlot();
		expect(() => {
			for (let i = 0; i < 4; i++) readSmoothValue(br, ds);
		}).toThrow(RangeError);
	});
});

it('splits every double into one reused pair', async () => {
	const outputs = new Set();
	vi.resetModules();
	vi.doMock('../src/runtime/wire-bits.js', async (load) => {
		const bits = await load();
		return { ...bits, f64ToWords(v, out) { outputs.add(out); return bits.f64ToWords(v, out); } };
	});
	try {
		const stream = await import('../src/runtime/wire-stream.js');
		for (const [write, read] of [
			[stream.writeStreamValue, stream.readStreamValue],
			[stream.writeSmoothValue, stream.readSmoothValue]
		]) {
			const values = [0.1, 0.2, -Math.PI, 1e300];
			const bw = new BitWriter();
			let slot = stream.createStreamSlot();
			for (const v of values) write(bw, slot, v);
			const br = new BitReader(bw.finish());
			slot = stream.createStreamSlot();
			expect(values.map(() => read(br, slot))).toEqual(values);
		}
	} finally {
		vi.doUnmock('../src/runtime/wire-bits.js');
		vi.resetModules();
	}
	expect(outputs.size).toBe(1);
	expect(outputs).not.toContain(undefined);
});
