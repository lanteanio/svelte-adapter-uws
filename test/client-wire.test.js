// The browser client reads binary topic frames with src/client-wire.js instead
// of the shared frame and value modules, to keep the encoders out of a page.
// Both readers get the same bytes here: valid frames, frames with bytes
// changed or cut off, and the limits. They have to accept the same ones and
// read the same values from them.

import { describe, expect, it } from 'vitest';
import { readFrame, readPayload } from '../src/client-wire.js';
import { buildBinaryFrame, buildBinaryGenerationFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { decodeValueExact, encodeValue } from '../src/runtime/wire-value.js';

let state = 1;
function random() {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (n) => Math.floor(random() * n);
const pick = (list) => list[int(list.length)];

function text() {
	return Array.from({ length: int(5) ? int(9) : int(40) }, () => int(12) ? String.fromCharCode(97 + int(26)) : pick(['\u00e4', '\u4e2d', '\ud83d\ude00', '\ufeff', '\0', '\ufffd'])).join('');
}

function value(depth = 0) {
	return pick([
		() => int(200) - 60, () => Math.floor((random() - 0.5) * 2 ** int(56)), () => (random() - 0.5) * 2 ** int(54), () => Math.fround(random()),
		text, () => pick([null, true, false]), () => Uint8Array.from({ length: int(20) }, () => int(256)),
		...(depth > 4 ? [] : [
			() => Array.from({ length: int(18) }, () => value(depth + 1)),
			() => Array.from({ length: int(5) }, (_, id) => ({ id, name: text(), x: random() })),
			() => Object.fromEntries(Array.from({ length: int(6) }, () => [int(20) ? text() : '__proto__', value(depth + 1)]))
		])
	])();
}

/**
 * What both readers make of one payload: the value, or undefined for a refusal.
 * In a frame the payload starts behind the header, so it starts inside its buffer here too.
 */
function both(payload) {
	const frame = new Uint8Array(payload.length + 3);
	frame.set(payload, 3);
	const bytes = frame.subarray(3);
	let shared;
	try { shared = decodeValueExact(bytes); } catch { shared = undefined; }
	return [readPayload(bytes), shared];
}

const varint = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128); return [...out, n]; };

describe('the value reader of the browser client', () => {
	it.each([
		['the largest safe varint', [3, 255, 255, 255, 255, 255, 255, 255, 15], true],
		['a varint above it', [3, 255, 255, 255, 255, 255, 255, 255, 16], false],
		['a varint with a trailing zero byte', [3, 128, 0], false],
		['an endless varint', [3, ...Array(160).fill(128), 1], false],
		['an infinite float64', [4, 127, 240, 0, 0, 0, 0, 0, 0], false],
		['a float32 that is no number', [9, 127, 192, 0, 0], false],
		['a float cut short', [4, 1, 2], false],
		['a key list used twice', [0x62, 0x70, 2, 1, 97, 1, 98, 1, 2, 0x71, 0, 129, 130], true],
		['a key list nobody defined', [0x71, 0], false],
		['256 key lists', [6, ...varint(256), ...Array(256).fill([0x70, 0]).flat()], true],
		['257 key lists', [6, ...varint(257), ...Array(257).fill([0x70, 0]).flat()], false],
		['64 nested lists', [...Array(64).fill(0x61), 0], true],
		['65 nested lists', [...Array(65).fill(0x61), 0], false],
		['65536 values', [6, ...varint(65535), ...Array(65535).fill(0)], true],
		['65537 values', [6, ...varint(65536), ...Array(65536).fill(0)], false],
		['a count above the bytes left', [6, 9, 0], false],
		['ill-formed UTF-8', [0x42, 0xc3, 0x28], false],
		['a byte order mark', [0x43, 0xef, 0xbb, 0xbf], true],
		['bytes after the value', [0, 0], false],
		['an unknown tag', [0x20], false],
		['nothing', [], false]
	])('agrees on %s', (_, bytes, accepted) => {
		const [client, shared] = both(Uint8Array.from(bytes));
		expect(client !== undefined).toBe(accepted);
		expect(client).toStrictEqual(shared);
	});

	it('agrees on random values, and on the same bytes changed or cut off', () => {
		let accepted = 0, refused = 0;
		for (let i = 0; i < 4000; i++) {
			const bytes = new Uint8Array(encodeValue(value(), int(2) ? { shapeIntern: true } : undefined));
			const changed = bytes.slice();
			for (let n = 1 + int(3); n > 0; n--) changed[int(changed.length)] = int(256);
			for (const input of [bytes, changed, changed.subarray(0, int(changed.length))]) {
				const [client, shared] = both(input);
				expect(client, input.join()).toStrictEqual(shared);
				if (client === undefined) refused++;
				else accepted++;
			}
		}
		expect(accepted).toBeGreaterThan(4000);
		expect(refused).toBeGreaterThan(2000);
	});

	it('keeps a __proto__ key as an own property and copies byte values', () => {
		const bytes = new Uint8Array(encodeValue([JSON.parse('{"__proto__":{"x":1}}'), Uint8Array.of(1, 2)]));
		const [record, copy] = readPayload(bytes);
		bytes.fill(0);
		expect(Object.hasOwn(record, '__proto__')).toBe(true);
		expect(record.x).toBeUndefined();
		expect(copy).toEqual(Uint8Array.of(1, 2));
	});
});

describe('the frame reader of the browser client', () => {
	it.each([
		['seq 0 in a frame with an epoch', [4, 1, 5, 0, 7, 9]],
		['the flag for an omitted seq in a frame with an epoch', [4, 129, 5, 1, 7, 9]],
		['an epoch above 32 bits', [4, 1, 5, 1, 128, 128, 128, 128, 16, 9]],
		['another tag', [5, 1, 5, 1, 7, 9]]
	])('refuses %s, like the shared one', (_, bytes) => {
		expect(parseBinaryFrame(Uint8Array.from(bytes))).toBeNull();
		expect(readFrame(Uint8Array.from(bytes).buffer)).toBeNull();
	});

	it('agrees with the shared one on both frame tags', () => {
		let accepted = 0, refused = 0;
		for (let i = 0; i < 4000; i++) {
			const payload = Uint8Array.from({ length: int(6) }, () => int(256));
			const seq = int(3) ? 1 + int(2 ** int(53)) : 0;
			const frame = new Uint8Array(seq && int(2)
				? buildBinaryGenerationFrame(int(128), 1 + int(3e5), seq, int(2 ** 32), payload)
				: buildBinaryFrame(int(128), 1 + int(1e6), seq, payload, undefined, seq === 0 && int(2) === 1));
			if (int(3) === 0) frame[int(Math.min(frame.length, 14))] = int(256);
			const bytes = int(6) ? frame : frame.slice(0, int(10));
			const shared = parseBinaryFrame(bytes);
			const client = readFrame(bytes.buffer);
			expect(client && { ...client }, bytes.join()).toEqual(shared);
			if (client) accepted++;
			else refused++;
		}
		expect(accepted).toBeGreaterThan(2000);
		expect(refused).toBeGreaterThan(100);
	});
});
