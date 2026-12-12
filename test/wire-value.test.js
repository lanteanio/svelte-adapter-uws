// Coverage for the generic compact JSON-value binary codec (src/runtime/wire-
// value.js). Two properties matter: an exact round trip across the JSON value
// space, and byte-for-byte agreement with a JSON.stringify/JSON.parse round
// trip (the contract that lets a 0x03 ingress frame stand in for a JSON frame
// without changing what the handler receives).

import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import {
	encodeValue,
	decodeValue,
	writeValue,
	readValue,
	CompactValueLimitError,
	TAG_INT,
	TAG_FLOAT,
	TAG_STRING,
	TAG_ARRAY,
	TAG_BYTES,
	TAG_F32,
	INLINE_STR_BASE,
	INLINE_ARR_BASE,
	INLINE_INT_BIAS,
	MAX_VALUE_BYTES
} from '../src/runtime/wire-value.js';
import { ByteWriter, ByteReader } from '../src/runtime/wire.js';

/** Round trip a value through the codec. */
function roundTrip(v) {
	return decodeValue(encodeValue(v));
}

/** What the JSON transport would deliver for the same value. */
function jsonRoundTrip(v) {
	return JSON.parse(JSON.stringify(v));
}

describe('compact value decode limits', () => {
	it('checks container counts against their minimum encoded size', () => {
		for (const tag of [6, 7]) {
			// A count of two cannot fit one remaining byte, even with empty keys.
			expect(() => decodeValue(Uint8Array.of(tag, 2, 0))).toThrow('container count exceeds remaining input');
		}
		// INLINE_ARR(2) also checks remaining input before allocating.
		expect(() => decodeValue(Uint8Array.of(INLINE_ARR_BASE | 2, 0))).toThrow('container count exceeds remaining input');
	});

	it('accepts 64 nested containers and rejects the next level', () => {
		let value = null;
		for (let i = 0; i < 64; i++) value = [value];
		expect(roundTrip(value)).toEqual(value);
		expect(() => encodeValue([value])).toThrow('nesting limit exceeded');
		const legal = encodeValue(value);
		const wrappedLong = Uint8Array.of(6, 1, ...legal);
		expect(() => decodeValue(wrappedLong)).toThrow('nesting limit exceeded');
		const wrappedInline = Uint8Array.of(INLINE_ARR_BASE | 1, ...legal);
		expect(() => decodeValue(wrappedInline)).toThrow('nesting limit exceeded');
	});

	it('shares the node allowance across top-level values read from the same frame', () => {
		const writer = new ByteWriter(16);
		writeValue(writer, new Array(65534).fill(null));
		writeValue(writer, false);
		expect(() => writeValue(writer, true)).toThrow('node limit exceeded');
		writer.u8(2); // An additional scalar on an already full input frame.
		const reader = new ByteReader(writer.take());
		expect(readValue(reader)).toHaveLength(65534);
		expect(readValue(reader)).toBe(false);
		expect(() => readValue(reader)).toThrow('node limit exceeded');
	});

	it('reserves sibling slots before allocating nested containers', () => {
		const value = [[null, null], [null]];
		const bytes = encodeValue(value);
		const enough = new ByteReader(bytes);
		enough.valueNodes = 65536 - 6;
		expect(readValue(enough)).toEqual(value);
		expect(enough.valueNodes).toBe(65536);

		const limited = new ByteReader(bytes);
		limited.valueNodes = 65536 - 4;
		// The outer array reserves both siblings. The first nested array then
		// has room for only one child and refuses before reading either child.
		expect(() => readValue(limited)).toThrow('node limit exceeded');
		expect(limited.remaining).toBe(2 + encodeValue(value[1]).length);
	});
});

describe('wire-value round trips', () => {
	it('visits object values once and shortens the count prefix when keys are omitted', () => {
		let calls = 0;
		const child = { get value() { return ++calls === 1 ? 17 : undefined; } };
		for (let i = 0; i < 127; i++) child['unused' + i] = undefined;
		const bytes = encodeValue([child, 19]);
		expect(calls).toBe(1);
		expect(bytes).toEqual(encodeValue([{ value: 17 }, 19]));
		expect(decodeValue(bytes)).toEqual([{ value: 17 }, 19]);
	});

	it('uses the original array length when reading a value removes later items', () => {
		const values = [0, 1, 2];
		Object.defineProperty(values, 0, { get() { values.length = 1; return 7; } });
		expect(roundTrip([values, 4])).toEqual([[7, null, null], 4]);
	});

	it('round-trips the JSON scalar space', () => {
		for (const v of [null, true, false, 0, 1, -1, 42, -42, 1000000, -1000000, 3.14, -2.5, 'hi', '']) {
			expect(roundTrip(v)).toEqual(v);
		}
	});

	it('preserves a leading U+FEFF in compact strings, long strings and object keys', () => {
		const mark = String.fromCharCode(0xfeff);
		const value = { [mark + 'x']: mark + 'a', x: mark + 'a'.repeat(32) };
		expect(roundTrip(value)).toEqual(value);
	});

	it('round-trips integers past 2^31 exactly (division-based varint)', () => {
		for (const v of [2 ** 31, 2 ** 32, -(2 ** 32), 2 ** 45, -(2 ** 45), -(2 ** 52), 2 ** 52 - 1, 2 ** 52, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER]) {
			expect(roundTrip(v)).toBe(v);
		}
	});

	it('round-trips non-integer numbers at full double precision (f64, not f32)', () => {
		for (const v of [0.1, 0.2, 0.3, 1 / 3, Math.PI, -Math.E, 1.0000000001, 1e-300, 1e300]) {
			expect(roundTrip(v)).toBe(v);
		}
	});

	it('rejects a raw non-finite f64 literal', () => {
		expect(() => decodeValue(Uint8Array.of(TAG_FLOAT, 0x7f, 0xf8, 0, 0, 0, 0, 0, 0)))
			.toThrow('wire-value: non-finite float');
	});

	it.each([NaN, Infinity, -Infinity])('rejects non-finite f64 values from the reader (%s)', (value) => {
		class NonFiniteF64Reader extends ByteReader {
			f64() {
				super.f64();
				return value;
			}
		}
		const encoded = encodeValue(0.1);
		expect(encoded[0]).toBe(TAG_FLOAT);
		const reader = new NonFiniteF64Reader(encoded);
		expect(() => readValue(reader)).toThrow('wire-value: non-finite float');
	});

	it.each([NaN, Infinity, -Infinity])('rejects non-finite f32 values from the reader (%s)', (value) => {
		class NonFiniteF32Reader extends ByteReader {
			f32() {
				super.f32();
				return value;
			}
		}
		const encoded = encodeValue(0.5);
		expect(encoded[0]).toBe(TAG_F32);
		const reader = new NonFiniteF32Reader(encoded);
		expect(() => readValue(reader)).toThrow('wire-value: non-finite float');
	});

	it('round-trips unicode strings', () => {
		for (const v of ['ascii', 'grüße', 'straße', 'emoji 🎮🕹️', '日本語', '\u0000\u001f']) {
			expect(roundTrip(v)).toBe(v);
		}
	});

	it('round-trips arrays including nesting and mixed types', () => {
		const v = [1, 'a', true, null, [2, 3, ['deep']], { k: 4 }];
		expect(roundTrip(v)).toEqual(v);
	});

	it('round-trips plain objects including nesting', () => {
		const v = { a: 1, b: 'two', c: [3, 4], d: { e: true, f: null } };
		expect(roundTrip(v)).toEqual(v);
	});

	it('round-trips a game-shaped packed command (array of small numbers)', () => {
		const cmd = [0b101101, 12.5, -34.25, 7];
		expect(roundTrip(cmd)).toEqual(cmd);
	});

	it('writes multiple values into one buffer and reads them back in order', () => {
		const w = new ByteWriter(8);
		writeValue(w, 1);
		writeValue(w, 'two');
		writeValue(w, [3, 4]);
		const r = new ByteReader(w.take());
		expect(readValue(r)).toBe(1);
		expect(readValue(r)).toBe('two');
		expect(readValue(r)).toEqual([3, 4]);
	});
});

describe('wire-value matches JSON round-trip semantics', () => {
	it('coerces non-finite numbers to null, as JSON does', () => {
		for (const v of [NaN, Infinity, -Infinity]) {
			expect(roundTrip(v)).toBe(jsonRoundTrip(v)); // both null
			expect(roundTrip(v)).toBe(null);
		}
	});

	it('drops undefined / function / symbol object values, as JSON does', () => {
		const v = { a: 1, b: undefined, c: () => {}, d: Symbol('x'), e: 2 };
		expect(roundTrip(v)).toEqual(jsonRoundTrip(v)); // { a: 1, e: 2 }
		expect(roundTrip(v)).toEqual({ a: 1, e: 2 });
	});

	it('coerces undefined / function / symbol array elements to null, as JSON does', () => {
		const v = [1, undefined, () => {}, Symbol('x'), 2];
		expect(roundTrip(v)).toEqual(jsonRoundTrip(v)); // [1, null, null, null, 2]
		expect(roundTrip(v)).toEqual([1, null, null, null, 2]);
	});

	it('coerces non-finite numbers inside arrays and objects', () => {
		expect(roundTrip([NaN, Infinity])).toEqual([null, null]);
		expect(roundTrip({ a: NaN, b: 1 })).toEqual({ a: null, b: 1 });
	});
});

describe('wire-value robustness', () => {
	it('throws a RangeError on a truncated buffer (caller drops the frame)', () => {
		const full = encodeValue([1, 2, 3, 4, 5]);
		expect(() => decodeValue(full.subarray(0, 2))).toThrow(RangeError);
	});

	it('throws on every unassigned tag byte (0x0A..0x3F and 0x70..0x7F)', () => {
		for (let tag = 0x0a; tag <= 0x3f; tag++) {
			expect(() => decodeValue(new Uint8Array([tag]))).toThrow('wire-value: unknown tag ' + tag);
		}
		for (let tag = 0x70; tag <= 0x7f; tag++) {
			expect(() => decodeValue(new Uint8Array([tag]))).toThrow('wire-value: unknown tag ' + tag);
		}
	});

	it('rejects overflowing integer varints instead of decoding NaN or -Infinity', () => {
		const nanOverflow = Uint8Array.of(3, ...Array(200).fill(0x80), 1);
		const infOverflow = Uint8Array.of(3, ...Array(160).fill(0xff), 1);
		// 2^53 is the first unsigned integer outside Number.isSafeInteger.
		const pastSafeInt = Uint8Array.of(3, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10);
		expect(() => decodeValue(nanOverflow)).toThrow(RangeError);
		expect(() => decodeValue(infOverflow)).toThrow(RangeError);
		expect(() => decodeValue(pastSafeInt)).toThrow(RangeError);
	});

	it('encodes to an exact-length buffer', () => {
		const bytes = encodeValue(true);
		expect(bytes).toBeInstanceOf(Uint8Array);
		expect(bytes.length).toBe(1); // one tag byte, no body
	});
});

describe('wire-value __proto__ keys (JSON.parse parity)', () => {
	it('decodes an own __proto__ key as a data property, leaving the prototype untouched', () => {
		// JSON.parse defines '__proto__' as an inert own data property; the
		// binary codec must match, not invoke the inherited setter (which would
		// turn the key into a live, wire-controlled prototype).
		const jsonLane = JSON.parse('{"__proto__":{"polluted":"yes"},"a":1}');
		const out = roundTrip(jsonLane);
		expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
		expect(out.__proto__).toEqual({ polluted: 'yes' });
		expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
		expect(out.polluted).toBeUndefined();
	});

	it('stringifies identically to the JSON round trip of the same text', () => {
		const text = '{"__proto__":{"polluted":"yes"},"a":1}';
		const out = roundTrip(JSON.parse(text));
		expect(Object.keys(out)).toEqual(['__proto__', 'a']);
		expect(JSON.stringify(out)).toBe(JSON.stringify(JSON.parse(text)));
	});

	it('decodes a wire-level __proto__ key (hand-built bytes) without touching the prototype', () => {
		// An attacker can place a __proto__ key on the wire directly, without a
		// JSON-lane value ever existing; the decode must still produce an own
		// key over a clean prototype.
		const w = new ByteWriter(16);
		w.u8(7); // TAG_OBJECT
		w.varint(1); // one pair
		w.str('__proto__');
		w.u8(7); // TAG_OBJECT (the value)
		w.varint(1);
		w.str('polluted');
		w.u8(5); // TAG_STRING
		w.str('yes');
		const out = decodeValue(w.take());
		expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
		expect(out.__proto__).toEqual({ polluted: 'yes' });
		expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
		expect(out.polluted).toBeUndefined();
		expect({}.polluted).toBeUndefined(); // the global prototype is untouched
	});

	it('keeps the null-prototype literal {"__proto__":null} an own key, as JSON.parse does', () => {
		const jsonLane = JSON.parse('{"__proto__":null,"a":1}');
		const out = roundTrip(jsonLane);
		expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
		expect(out.__proto__).toBe(null);
		expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
		expect(out.hasOwnProperty('a')).toBe(true); // still callable, unlike a null-proto object
	});
});

describe('wire-value v2 compact tags', () => {
	it('encodes integers -32..95 as 1-byte INLINE_INT and maps -0 to 0 (0xA0)', () => {
		for (let n = -32; n <= 95; n++) {
			const encoded = encodeValue(n);
			expect(encoded.length).toBe(1);
			expect(encoded[0]).toBe(n + INLINE_INT_BIAS);
			expect(decodeValue(encoded)).toBe(n);
		}
		const negZero = encodeValue(-0);
		expect([...negZero]).toEqual([INLINE_INT_BIAS]);
		expect(Object.is(decodeValue(negZero), 0)).toBe(true);

		// Just outside the inline integer window falls back to TAG_INT.
		expect(encodeValue(-33)[0]).toBe(TAG_INT);
		expect(decodeValue(encodeValue(-33))).toBe(-33);
		expect(encodeValue(96)[0]).toBe(TAG_INT);
		expect(decodeValue(encodeValue(96))).toBe(96);
	});

	it('auto-selects TAG_F32 (5 bytes) for lossless float32 values and TAG_FLOAT (9 bytes) otherwise', () => {
		for (const v of [0.5, -2.5, 12.5, -34.25, 2 ** -149, 2 ** 52, -(2 ** 52) - 2 ** 30]) {
			const encoded = encodeValue(v);
			expect(encoded.length).toBe(5);
			expect(encoded[0]).toBe(TAG_F32);
			expect(decodeValue(encoded)).toBe(v);
		}
		for (const v of [0.1, 0.2, 0.3, Math.PI, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 1e-300, 1e300]) {
			const encoded = encodeValue(v);
			expect(encoded.length).toBe(9);
			expect(encoded[0]).toBe(TAG_FLOAT);
			expect(decodeValue(encoded)).toBe(v);
		}
		// Reject raw IEEE-754 f32 NaN, +Infinity, -Infinity on the wire.
		expect(() => decodeValue(Uint8Array.of(TAG_F32, 0x7f, 0xc0, 0x00, 0x00))).toThrow('wire-value: non-finite float');
		expect(() => decodeValue(Uint8Array.of(TAG_F32, 0x7f, 0x80, 0x00, 0x00))).toThrow('wire-value: non-finite float');
		expect(() => decodeValue(Uint8Array.of(TAG_F32, 0xff, 0x80, 0x00, 0x00))).toThrow('wire-value: non-finite float');
		// Truncated f32 throws RangeError.
		expect(() => decodeValue(Uint8Array.of(TAG_F32, 0x3f, 0x00))).toThrow(RangeError);
	});

	it('encodes 0..31 UTF-8 byte strings as INLINE_STR and longer UTF-8 byte strings as TAG_STRING', () => {
		const empty = encodeValue('');
		expect([...empty]).toEqual([INLINE_STR_BASE]);
		expect(decodeValue(empty)).toBe('');

		const maxAscii = 'a'.repeat(31);
		const enc31 = encodeValue(maxAscii);
		expect(enc31.length).toBe(32);
		expect(enc31[0]).toBe(INLINE_STR_BASE | 31);
		expect(decodeValue(enc31)).toBe(maxAscii);

		const overAscii = 'a'.repeat(32);
		const enc32 = encodeValue(overAscii);
		expect(enc32[0]).toBe(TAG_STRING);
		expect(enc32.length).toBe(34);
		expect(decodeValue(enc32)).toBe(overAscii);

		// Multibyte UTF-8: 10 '€' = 30 UTF-8 bytes (INLINE_STR), 11 '€' = 33 UTF-8 bytes (TAG_STRING despite .length === 11).
		const tenEuro = '€'.repeat(10);
		const encTen = encodeValue(tenEuro);
		expect(encTen[0]).toBe(INLINE_STR_BASE | 30);
		expect(encTen.length).toBe(31);
		expect(decodeValue(encTen)).toBe(tenEuro);

		const elevenEuro = '€'.repeat(11);
		expect(elevenEuro.length).toBe(11);
		const encEleven = encodeValue(elevenEuro);
		expect(encEleven[0]).toBe(TAG_STRING);
		expect(encEleven.length).toBe(35);
		expect(decodeValue(encEleven)).toBe(elevenEuro);

		// Truncated INLINE_STR throws RangeError.
		expect(() => decodeValue(Uint8Array.of(INLINE_STR_BASE | 4, 0x61, 0x62))).toThrow(RangeError);
	});

	it('encodes 0..15 element arrays as INLINE_ARR and >=16 element arrays as TAG_ARRAY', () => {
		const empty = encodeValue([]);
		expect([...empty]).toEqual([INLINE_ARR_BASE]);
		expect(decodeValue(empty)).toEqual([]);

		const arr15 = Array.from({ length: 15 }, (_, i) => i);
		const enc15 = encodeValue(arr15);
		expect(enc15[0]).toBe(INLINE_ARR_BASE | 15);
		expect(enc15.length).toBe(16);
		expect(decodeValue(enc15)).toEqual(arr15);

		const arr16 = Array.from({ length: 16 }, (_, i) => i);
		const enc16 = encodeValue(arr16);
		expect(enc16[0]).toBe(TAG_ARRAY);
		expect(enc16[1]).toBe(16);
		expect(enc16.length).toBe(18);
		expect(decodeValue(enc16)).toEqual(arr16);
	});

	it('encodes Uint8Array and Buffer via TAG_BYTES and decodes owned Uint8Array copies', () => {
		const slab = new Uint8Array([0x00, 0xde, 0xad, 0xbe, 0xef, 0x00]);
		const sub = slab.subarray(1, 5);
		const encoded = encodeValue(sub);
		expect(encoded[0]).toBe(TAG_BYTES);
		expect(encoded[1]).toBe(4);
		expect([...encoded.subarray(2)]).toEqual([0xde, 0xad, 0xbe, 0xef]);

		const decoded = decodeValue(encoded);
		expect(decoded).toBeInstanceOf(Uint8Array);
		expect([...decoded]).toEqual([0xde, 0xad, 0xbe, 0xef]);
		expect(decoded.buffer).not.toBe(encoded.buffer);
		expect(decoded.buffer.byteLength).toBe(4);
		encoded[2] = 0x00;
		expect(decoded[0]).toBe(0xde);

		// Empty Uint8Array and Node Buffer both round-trip cleanly as Uint8Array.
		const emptyEnc = encodeValue(new Uint8Array(0));
		expect([...emptyEnc]).toEqual([TAG_BYTES, 0]);
		const emptyDec = decodeValue(emptyEnc);
		expect(emptyDec).toBeInstanceOf(Uint8Array);
		expect(emptyDec.byteLength).toBe(0);
		expect(emptyDec.buffer).not.toBe(emptyEnc.buffer);

		const bufDec = decodeValue(encodeValue(Buffer.from([1, 2, 3])));
		expect(Buffer.isBuffer(bufDec)).toBe(false);
		expect(bufDec).toBeInstanceOf(Uint8Array);
		expect([...bufDec]).toEqual([1, 2, 3]);

		// Decoding TAG_BYTES from a Node Buffer returns an owned plain Uint8Array
		// (never an aliased Buffer view pinning Node's shared slab).
		const bufWire = Buffer.from([TAG_BYTES, 3, 0x10, 0x20, 0x30]);
		const fromBuf = decodeValue(bufWire);
		expect(Buffer.isBuffer(fromBuf)).toBe(false);
		expect(fromBuf).toBeInstanceOf(Uint8Array);
		expect([...fromBuf]).toEqual([0x10, 0x20, 0x30]);
		expect(fromBuf.buffer).not.toBe(bufWire.buffer);
		expect(fromBuf.buffer.byteLength).toBe(fromBuf.byteLength);
		bufWire[2] = 0xff;
		expect(fromBuf[0]).toBe(0x10);

		const emptyBufWire = Buffer.from([TAG_BYTES, 0]);
		const emptyFromBuf = decodeValue(emptyBufWire);
		expect(Buffer.isBuffer(emptyFromBuf)).toBe(false);
		expect(emptyFromBuf).toBeInstanceOf(Uint8Array);
		expect(emptyFromBuf.byteLength).toBe(0);
		expect(emptyFromBuf.buffer).not.toBe(emptyBufWire.buffer);
		expect(emptyFromBuf.buffer.byteLength).toBe(0);

		// Cross-realm Uint8Array encodes as TAG_BYTES; non-Uint8Array views keep JSON parity.
		const crossRealm = vm.runInNewContext('new Uint8Array([1, 2, 3])');
		expect(crossRealm instanceof Uint8Array).toBe(false);
		const crossEncoded = encodeValue(crossRealm);
		expect(crossEncoded[0]).toBe(TAG_BYTES);
		const crossDecoded = decodeValue(crossEncoded);
		expect(crossDecoded).toBeInstanceOf(Uint8Array);
		expect([...crossDecoded]).toEqual([1, 2, 3]);
		expect(roundTrip(new Int32Array([4, 5]))).toEqual(jsonRoundTrip(new Int32Array([4, 5])));

		// Nested inside objects and arrays.
		const nested = { kind: 'blob', bytes: new Uint8Array([9, 8, 7]), list: [new Uint8Array([1])] };
		expect(roundTrip(nested)).toEqual(nested);
	});

	it('enforces MAX_VALUE_BYTES (1 MiB) and remaining-bytes bounds on TAG_BYTES', () => {
		const exact = new Uint8Array(MAX_VALUE_BYTES);
		exact[0] = 0x42;
		exact[MAX_VALUE_BYTES - 1] = 0x99;
		const decoded = roundTrip(exact);
		expect(decoded.byteLength).toBe(MAX_VALUE_BYTES);
		expect(decoded[0]).toBe(0x42);
		expect(decoded[MAX_VALUE_BYTES - 1]).toBe(0x99);

		const over = new Uint8Array(MAX_VALUE_BYTES + 1);
		expect(() => encodeValue(over)).toThrow(CompactValueLimitError);
		expect(() => encodeValue(over)).toThrow('byte slice limit exceeded');

		// Decode rejects declared length > MAX_VALUE_BYTES even if input were large enough.
		const w = new ByteWriter(8);
		w.u8(TAG_BYTES);
		w.varint(MAX_VALUE_BYTES + 1);
		expect(() => decodeValue(w.take())).toThrow('byte slice limit exceeded');

		// Decode rejects declared length exceeding remaining bytes before allocating.
		expect(() => decodeValue(Uint8Array.of(TAG_BYTES, 10, 1, 2))).toThrow(RangeError);
	});

	it('remains 100% backward-compatible with v1 long-form wire bytes', () => {
		// v1 game-fanout-compact move-with-id vector: ['move', { dx: 1, dy: 0 }, 5]
		const v1Move = Uint8Array.from(Buffer.from('060305046d6f7665070202647803020264790300030a', 'hex'));
		expect(decodeValue(v1Move)).toEqual(['move', { dx: 1, dy: 0 }, 5]);
		// v1 webtransport-stream game.fanout:1 vector payload: ['move', { n: 5 }]
		const v1Wt = Uint8Array.from(Buffer.from('060205046d6f76650701016e030a', 'hex'));
		expect(decodeValue(v1Wt)).toEqual(['move', { n: 5 }]);
		// v1 long-form small negative integer (-1 -> TAG_INT, zigzag 1)
		expect(decodeValue(Uint8Array.of(TAG_INT, 1))).toBe(-1);
		// v1 long-form empty string and empty array
		expect(decodeValue(Uint8Array.of(TAG_STRING, 0))).toBe('');
		expect(decodeValue(Uint8Array.of(TAG_ARRAY, 0))).toEqual([]);
	});
});
