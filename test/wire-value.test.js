// Coverage for the generic compact JSON-value binary codec (src/runtime/wire-
// value.js). Two properties matter: an exact round trip across the JSON value
// space, and byte-for-byte agreement with a JSON.stringify/JSON.parse round
// trip (the contract that lets a 0x03 ingress frame stand in for a JSON frame
// without changing what the handler receives).

import { describe, it, expect } from 'vitest';
import { encodeValue, decodeValue, writeValue, readValue } from '../src/runtime/wire-value.js';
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
	});

	it('accepts 64 nested containers and rejects the next level', () => {
		let value = null;
		for (let i = 0; i < 64; i++) value = [value];
		expect(roundTrip(value)).toEqual(value);
		expect(() => encodeValue([value])).toThrow('nesting limit exceeded');
		const legal = encodeValue(value);
		const wrapped = Uint8Array.of(6, 1, ...legal);
		expect(() => decodeValue(wrapped)).toThrow('nesting limit exceeded');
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
	it('round-trips the JSON scalar space', () => {
		for (const v of [null, true, false, 0, 1, -1, 42, -42, 1000000, -1000000, 3.14, -2.5, 'hi', '']) {
			expect(roundTrip(v)).toEqual(v);
		}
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

	it.each([NaN, Infinity, -Infinity])('rejects non-finite floating values from the reader (%s)', (value) => {
		class NonFiniteReader extends ByteReader {
			f64() {
				super.f64();
				return value;
			}
		}
		const reader = new NonFiniteReader(encodeValue(0.5));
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

	it('throws on an unknown tag byte', () => {
		expect(() => decodeValue(new Uint8Array([99]))).toThrow(RangeError);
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
