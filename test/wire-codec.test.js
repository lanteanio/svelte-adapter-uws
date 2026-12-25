// Unit tests for the binary wire foundation: the framework frame envelope
// (src/runtime/wire.js) and the cursor payload codec (plugins/cursor/codec.js).
// Pure - no server, no sockets.

import { describe, it, expect, vi } from 'vitest';
import {
	ByteWriter,
	borrowFrameWriter,
	ByteReader,
	buildBinaryFrame,
	buildBinaryGenerationFrame,
	parseBinaryFrame,
	allocWireId,
	retireWireId,
	wireIdAnnounce,
	createCapCounts,
	WIRE_BINARY_TAG,
	WIRE_BINARY_GENERATION_TAG,
	WIRE_FLAG_NO_SEQ,
	WIRE_SCHEMA_VERSION_MASK
} from '../src/runtime/wire.js';
import {
	encodeCursor,
	decodeCursor,
	CursorEncodeDict,
	CursorDecodeDict,
	CURSOR_CAPABILITY,
	CURSOR_SCHEMA_VERSION,
	CURSOR_SCHEMA_VERSION_DICT
} from '../src/plugins/cursor/codec.js';
import { encodePresence, decodePresence } from '../src/plugins/presence/codec.js';
import {
	encodeSmooth, decodeSmooth, SmoothEncodeDict, SmoothDecodeDict, SMOOTH_SCHEMA_VERSION,
	encodeSmoothCommandBatch, decodeSmoothCommandBatch
} from '../src/plugins/smooth/codec.js';
import { encodeSmoothCommandV2, decodeSmoothCommandV2 } from '../src/plugins/smooth/command-codec.js';
import { encodeCell } from '../src/plugins/smooth/cell-codec.js';
import { decodeCell } from '../src/plugins/smooth/cell-decode.js';
import { encodeValue } from '../src/runtime/wire-value.js';
import { decodeGameFrame } from '../src/runtime/handler/game-ingress.js';

describe('ill-formed UTF-8 in a plugin frame', () => {
	const cursorState = new CursorDecodeDict();
	const smoothState = new SmoothDecodeDict();
	const state = { name: 'caf\u00e9' };
	it.each([
		['cursor join', encodeCursor('join', { key: 'k', user: state }), (p) => decodeCursor(p)],
		['cursor key', encodeCursor('update', { key: 'caf\u00e9', data: { x: 1, y: 2 } }, new CursorEncodeDict()), (p) => decodeCursor(p, cursorState, CURSOR_SCHEMA_VERSION_DICT)],
		['presence', encodePresence('state', { k: state }), (p) => decodePresence(p)],
		['presence update', encodePresence('diff', { joins: {}, leaves: {}, updates: { k: state } }), (p) => decodePresence(p)],
		['smooth update', encodeSmooth('update', { key: 'k', data: state }, new SmoothEncodeDict(() => 5)), (p) => decodeSmooth(p, smoothState, SMOOTH_SCHEMA_VERSION)],
		['smooth command', encodeSmoothCommandBatch([{ id: 1, cmd: state }]), (p) => decodeSmoothCommandBatch(p)],
		['smooth action', encodeSmoothCommandV2({ op: 'action', data: state }), (p) => decodeSmoothCommandV2(p)],
		['cell', encodeCell('update', { key: 'k', data: state, t: 5 }, { fullTimestamp: true }), (p) => decodeCell(p)],
		['game', encodeValue(['move', state]), (p) => decodeGameFrame(p)]
	])('drops the %s frame and reads the well-formed one after it', (_name, good, decode) => {
		const bad = good.slice();
		const at = bad.indexOf(0xc3);
		expect(bad[at + 1]).toBe(0xa9);
		bad[at + 1] = 0x28;
		expect(decode(bad)).toBeNull();
		expect(JSON.stringify(decode(good))).toContain('caf\u00e9');
	});
});

describe('short text reads', () => {
	it('keeps the entire UTF-8 field across four-byte groups and stops at its boundary', () => {
		const encoder = new TextEncoder();
		for (let length = 0; length <= 13; length++) {
			for (const suffix of ['', '\u00e9', '\u6c34', '\u{1f642}']) {
				const text = 'K'.repeat(length) + suffix + '!';
				const bytes = encoder.encode(text);
				const reader = new ByteReader(Uint8Array.of(7, bytes.length, ...bytes, 31).subarray(1));
				expect(reader.str()).toBe(text);
				expect(reader.u8()).toBe(31);
				expect(reader.done).toBe(true);
			}
		}
	});
});

describe('in-place frame assembly', () => {
	it('prepends every header layout without overwriting borrowed bytes during reentry', () => {
		const max = Number.MAX_SAFE_INTEGER;
		for (const [omitZeroSeq, topic, seq, epoch] of [
			[false, 2, 0], [true, 2, 0], [false, max, max], [false, max, max, 0xffffffff]
		]) {
			const writer = borrowFrameWriter();
			try {
				writer.str('x'.repeat(256));
				const payload = writer.take();
				const frame = epoch === undefined
					? buildBinaryFrame(1, topic, seq, payload, writer, omitZeroSeq)
					: buildBinaryGenerationFrame(1, topic, seq, epoch, payload, writer);
				expect(frame.buffer).toBe(payload.buffer);
				expect(borrowFrameWriter()).toBeNull();
				const parsed = parseBinaryFrame(frame);
				expect(parsed.topicId).toBe(topic);
				expect(parsed.seq).toBe(seq);
				expect(parsed.epoch).toBe(epoch);
				expect(new ByteReader(parsed.payload).str()).toBe('x'.repeat(256));
			} finally {
				writer.release();
			}
		}
	});
});

describe('ByteWriter / ByteReader', () => {
	it('round-trips unsigned varints across byte boundaries', () => {
		const values = [0, 1, 127, 128, 255, 256, 16383, 16384, 2 ** 21, 2 ** 32, 5_000_000_000, Number.MAX_SAFE_INTEGER];
		const w = new ByteWriter();
		for (const v of values) w.varint(v);
		const r = new ByteReader(w.take());
		for (const v of values) expect(r.varint()).toBe(v);
	});

	it('preserves UTF-8 at length-prefix boundaries and while growing', () => {
		const w = new ByteWriter(0);
		const inputs = [0, 1, 127, 128, 16383, 16384].map(n => 'a'.repeat(n));
		inputs.push('\u20ac'.repeat(43), '\ud83d\ude80'.repeat(4096));
		for (const value of inputs) w.str(value);
		const reader = new ByteReader(w.take());
		for (const value of inputs) expect(reader.str()).toBe(value);
		expect(reader.remaining).toBe(0);
	});

	it('matches UTF-8 decoding across the short ASCII path and multibyte fallback', () => {
		const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
		for (let n = 0; n <= 14; n++) {
			const ascii = new Uint8Array(n).fill(0x61);
			for (const suffix of [[], [0], [127], [0xc3, 0xa9], [0xef, 0xbb, 0xbf]]) {
				const bytes = Uint8Array.of(...ascii, ...suffix);
				const r = new ByteReader(Uint8Array.of(0xff, ...bytes, 0x42));
				r.u8();
				expect(r.utf8(bytes.length)).toBe(decoder.decode(bytes));
				expect(r.u8()).toBe(0x42);
			}
		}
	});

	it.each([
		['the slice method of Buffer', (utf8Slice) => ({ prototype: { utf8Slice } })],
		['TextDecoder without a Buffer', () => undefined],
		['TextDecoder where a page has a stub for Buffer', () => ({ isBuffer: () => false })],
		['TextDecoder where the slice method strips a U+FEFF', (slice) => ({ prototype: { utf8Slice(...args) { return slice.apply(this, args).replace(/^\ufeff/, ''); } } })]
	])('refuses ill-formed UTF-8 at any length and keeps a leading U+FEFF, with %s', async (_name, shape) => {
		const slice = vi.fn(Buffer.prototype.utf8Slice);
		const buffer = shape(slice);
		vi.stubGlobal('Buffer', buffer);
		vi.resetModules();
		const { ByteReader, ByteWriter } = await import('../src/runtime/wire.js').finally(() => vi.unstubAllGlobals());
		slice.mockClear();
		const illFormed = [[0xff], [0x80], [0xc2], [0xc0, 0x80], [0xc3, 0x28], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]];
		for (const n of [0, 3, 11, 12, 13, 16, 17, 40]) {
			const ascii = new Array(n).fill(0x61);
			for (const bad of illFormed) {
				const bytes = Uint8Array.of(...ascii, ...bad, 0x61);
				expect(() => new ByteReader(bytes).utf8(bytes.length - 1), n + ' + ' + bad).toThrow(RangeError);
			}
			const text = '\ufeff' + 'a'.repeat(n);
			const w = new ByteWriter();
			w.str(text);
			w.str(text + '\ufffd');
			const r = new ByteReader(w.take());
			expect([r.str(), r.str(), r.done]).toEqual([text, text + '\ufffd', true]);
		}
		expect(slice.mock.calls.length > 0).toBe(buffer?.prototype?.utf8Slice === slice);
	});

	it('round-trips float32 (big-endian) and length-prefixed strings', () => {
		const w = new ByteWriter();
		w.f32(523.5);
		w.str('a1b2c3d4e5f6a7b8:42');
		w.str('');
		w.str('unicode éñ☃');
		const r = new ByteReader(w.take());
		expect(r.f32()).toBeCloseTo(523.5, 5);
		expect(r.str()).toBe('a1b2c3d4e5f6a7b8:42');
		expect(r.str()).toBe('');
		expect(r.str()).toBe('unicode éñ☃');
	});

	it.each(['f32', 'f64'])('bounds %s reads to the payload and advances only on success', type => {
		const w = new ByteWriter();
		w.u8(0xff);
		w[type](123.5);
		w[type](-2.25);
		const bytes = w.take();
		const r = new ByteReader(bytes.subarray(1, -1));
		expect(r[type]()).toBe(123.5);
		const pos = r.pos;
		expect(() => r[type]()).toThrow(RangeError);
		expect(r.pos).toBe(pos);
		expect(r.u8()).toBe(bytes[1 + pos]);
	});

	it('reads any number of floats between other values, up to the exact end of a payload in the middle of a buffer', () => {
		const w = new ByteWriter();
		w.u8(0xff);
		const written = [];
		for (let i = 0; i < 12; i++) {
			const type = i % 3 ? 'f64' : 'f32';
			const value = (i - 5) * 1.5;
			w.u8(i);
			w[type](value);
			written.push([type, value]);
		}
		w.u8(0xff);
		const r = new ByteReader(w.take().subarray(1, -1));
		for (let i = 0; i < 12; i++) {
			expect(r.u8()).toBe(i);
			expect(r[written[i][0]]()).toBe(written[i][1]);
		}
		expect(r.done).toBe(true);
		for (const type of ['f32', 'f64']) expect(() => r[type]()).toThrow(RangeError);
		expect(r.done).toBe(true);
	});

	it('throws RangeError on read past end', () => {
		const r = new ByteReader(new Uint8Array([1]));
		r.u8();
		expect(() => r.u8()).toThrow(RangeError);
	});

	it('reads exact-length UTF-8 strings via utf8(len) and rejects invalid lengths', () => {
		const raw = new TextEncoder().encode('hello€🎮');
		const r = new ByteReader(raw);
		expect(r.utf8(0)).toBe('');
		expect(r.utf8(5)).toBe('hello');
		expect(r.utf8(3)).toBe('€');
		expect(r.utf8(4)).toBe('🎮');
		expect(r.done).toBe(true);
		expect(() => r.utf8(1)).toThrow(RangeError);
		expect(() => new ByteReader(raw).utf8(-1)).toThrow(RangeError);
		expect(() => new ByteReader(raw).utf8(1.5)).toThrow(RangeError);
		expect(() => new ByteReader(raw).utf8(raw.length + 1)).toThrow(RangeError);
	});

	it('reads owned byte slices via bytes(len) without pinning the input buffer', () => {
		const slab = new Uint8Array([0xaa, 0x01, 0x02, 0x03, 0xbb]);
		const view = slab.subarray(1, 4);
		const r = new ByteReader(view);
		const empty = r.bytes(0);
		expect(empty).toBeInstanceOf(Uint8Array);
		expect(empty.byteLength).toBe(0);
		expect(empty.buffer).not.toBe(slab.buffer);

		const slice = r.bytes(3);
		expect([...slice]).toEqual([0x01, 0x02, 0x03]);
		expect(slice.buffer).not.toBe(slab.buffer);
		expect(slice.buffer.byteLength).toBe(3);
		slab[1] = 0xff;
		expect(slice[0]).toBe(0x01);

		expect(r.done).toBe(true);
		expect(() => r.bytes(1)).toThrow(RangeError);
		expect(() => new ByteReader(view).bytes(-1)).toThrow(RangeError);
		expect(() => new ByteReader(view).bytes(4)).toThrow(RangeError);
	});

	it('returns owned plain Uint8Array copies when reading bytes(len) from a Node Buffer', () => {
		const input = Buffer.from([0x11, 0x22, 0x33]);
		const r = new ByteReader(input);

		const empty = r.bytes(0);
		expect(Buffer.isBuffer(empty)).toBe(false);
		expect(empty).toBeInstanceOf(Uint8Array);
		expect(empty.byteLength).toBe(0);
		expect(empty.buffer).not.toBe(input.buffer);
		expect(empty.buffer.byteLength).toBe(0);

		const out = r.bytes(3);
		expect(Buffer.isBuffer(out)).toBe(false);
		expect(out).toBeInstanceOf(Uint8Array);
		expect([...out]).toEqual([0x11, 0x22, 0x33]);
		expect(out.buffer).not.toBe(input.buffer);
		expect(out.buffer.byteLength).toBe(out.byteLength);
		input[0] = 0xff;
		expect(out[0]).toBe(0x11);
		expect(r.done).toBe(true);
	});
});

describe('buildBinaryFrame / parseBinaryFrame', () => {
	it('round-trips the 0x03 header (schemaVersion, topicId, seq) and payload', () => {
		const payload = new Uint8Array([9, 8, 7]);
		const frame = buildBinaryFrame(1, 7, 123, payload);
		expect(frame[0]).toBe(WIRE_BINARY_TAG);
		const parsed = parseBinaryFrame(frame);
		expect(parsed).not.toBeNull();
		expect(parsed.schemaVersion).toBe(1);
		expect(parsed.topicId).toBe(7);
		expect(parsed.seq).toBe(123);
		expect([...parsed.payload]).toEqual([9, 8, 7]);
	});

	it('carries a seq past 2^32 without corruption (long-lived topic)', () => {
		const parsed = parseBinaryFrame(buildBinaryFrame(2, 300, 5_000_000_000, new Uint8Array([1])));
		expect(parsed.topicId).toBe(300);
		expect(parsed.seq).toBe(5_000_000_000);
		expect(parsed.schemaVersion).toBe(2);
	});

	it('carries the largest seq the publish lanes admit, byte for byte', () => {
		// The publish lanes refuse anything past MAX_SAFE_INTEGER, so this is
		// the widest value the varint is ever handed - an 8-byte encoding, two
		// bytes wider than the 2^32 case above, and the boundary that makes
		// that refusal a contract rather than a convention. The writer shifts
		// by dividing (128 is a power of two) and the reader accumulates by
		// multiplying, so both stay exact up here; a shift-based implementation
		// of either would silently truncate at 32 bits.
		const parsed = parseBinaryFrame(buildBinaryFrame(1, 9, Number.MAX_SAFE_INTEGER, new Uint8Array([4])));
		expect(parsed.seq).toBe(Number.MAX_SAFE_INTEGER);
		expect(parsed.topicId).toBe(9);
		expect([...parsed.payload]).toEqual([4]);
	});

	it('returns null for a non-0x03/0x04 leading byte or a truncated frame', () => {
		expect(parseBinaryFrame(new Uint8Array([0x01, 0x02, 0x03]))).toBeNull();
		expect(parseBinaryFrame(new Uint8Array([WIRE_BINARY_TAG]))).toBeNull();
		expect(parseBinaryFrame(new Uint8Array([WIRE_BINARY_GENERATION_TAG]))).toBeNull();
		expect(parseBinaryFrame(new Uint8Array([]))).toBeNull();
	});

	it('round-trips the 0x04 generation-stamped header across wide ids, seqs, and uint32 epochs', () => {
		const payload = new Uint8Array([1, 2, 3, 4]);
		const frame = buildBinaryGenerationFrame(2, 4294967297, Number.MAX_SAFE_INTEGER, 0xffffffff, payload);
		expect(frame[0]).toBe(WIRE_BINARY_GENERATION_TAG);
		const parsed = parseBinaryFrame(frame);
		expect(parsed).not.toBeNull();
		expect(parsed.schemaVersion).toBe(2);
		expect(parsed.topicId).toBe(4294967297);
		expect(parsed.seq).toBe(Number.MAX_SAFE_INTEGER);
		expect(parsed.epoch).toBe(0xffffffff);
		expect([...parsed.payload]).toEqual([1, 2, 3, 4]);
	});

	it('writes a zero seq out unless the caller omits it for a wire.noseq:1 peer', () => {
		// A peer that did not negotiate the short layout reads the seq varint
		// unconditionally, so the default is the full header.
		const payload = new Uint8Array([0xaa, 0xbb, 0xcc]);
		const legacy = buildBinaryFrame(1, 1, 0, payload);
		expect(Buffer.from(legacy).toString('hex')).toBe('03010100aabbcc');
		expect(parseBinaryFrame(legacy)).toMatchObject({ schemaVersion: 1, topicId: 1, seq: 0 });
		// Only a zero seq is ever omitted; a stamped seq is written and the bit clear.
		const stamped = buildBinaryFrame(1, 1, 5, payload, undefined, true);
		expect(Buffer.from(stamped).toString('hex')).toBe('03010105aabbcc');
	});

	it('omits the seq varint via WIRE_FLAG_NO_SEQ (0x80) when seq === 0 on 0x03 frames', () => {
		const payload = new Uint8Array([0xaa, 0xbb, 0xcc]);
		const frame = buildBinaryFrame(1, 1, 0, payload, undefined, true);
		expect(Buffer.from(frame).toString('hex')).toBe('038101aabbcc');
		expect(frame[0]).toBe(WIRE_BINARY_TAG);
		expect(frame[1]).toBe(1 | WIRE_FLAG_NO_SEQ);
		expect(frame[1] & WIRE_SCHEMA_VERSION_MASK).toBe(1);
		const parsed = parseBinaryFrame(frame);
		expect(parsed).not.toBeNull();
		expect(parsed.schemaVersion).toBe(1);
		expect(parsed.topicId).toBe(1);
		expect(parsed.seq).toBe(0);
		expect([...parsed.payload]).toEqual([0xaa, 0xbb, 0xcc]);
	});

	it('decodes legacy bit-7-clear 0x03 frames with explicit seq = 0x00 for backward compatibility', () => {
		const legacy = Buffer.from('03010100aabbcc', 'hex');
		const parsed = parseBinaryFrame(legacy);
		expect(parsed).not.toBeNull();
		expect(parsed.schemaVersion).toBe(1);
		expect(parsed.topicId).toBe(1);
		expect(parsed.seq).toBe(0);
		expect([...parsed.payload]).toEqual([0xaa, 0xbb, 0xcc]);
	});

	it('rejects 0x04 frames with bit 7 set, seq === 0, epoch > uint32, or truncated epoch', () => {
		const bit7OnGen = Buffer.from('0481010111aabbcc', 'hex');
		expect(parseBinaryFrame(bit7OnGen)).toBeNull();
		const badSeq = buildBinaryGenerationFrame(1, 7, 0, 17, new Uint8Array([9]));
		expect(parseBinaryFrame(badSeq)).toBeNull();
		const badEpoch = buildBinaryGenerationFrame(1, 7, 1, 0x100000000, new Uint8Array([9]));
		expect(parseBinaryFrame(badEpoch)).toBeNull();
		const truncated = new Uint8Array([WIRE_BINARY_GENERATION_TAG, 1, 7, 1]);
		expect(parseBinaryFrame(truncated)).toBeNull();
	});
});

describe('wire id + cap-count helpers', () => {
	it('allocWireId assigns monotonic positive even per-connection ids and reuses them', () => {
		const ud = {};
		const SLOT = Symbol('topic-ids');
		expect(allocWireId(ud, SLOT, 'a')).toEqual({ id: 2, isNew: true });
		expect(allocWireId(ud, SLOT, 'b')).toEqual({ id: 4, isNew: true });
		expect(allocWireId(ud, SLOT, 'c')).toEqual({ id: 6, isNew: true });
		expect(allocWireId(ud, SLOT, 'a')).toEqual({ id: 2, isNew: false });
	});

	it('retired ids are never reused and leave other topics and connections alone', () => {
		const slot = Symbol('topic-ids');
		const first = {};
		const second = {};
		retireWireId(first, slot, 'a');
		expect(allocWireId(first, slot, 'a').id).toBe(2);
		expect(allocWireId(first, slot, 'b').id).toBe(4);
		expect(allocWireId(second, slot, 'a').id).toBe(2);
		retireWireId(first, slot, 'a');
		retireWireId(first, slot, 'a');
		expect(allocWireId(first, slot, 'a')).toEqual({ id: 6, isNew: true });
		expect(allocWireId(first, slot, 'b')).toEqual({ id: 4, isNew: false });
		expect(allocWireId(second, slot, 'a')).toEqual({ id: 2, isNew: false });
	});

	it('wireIdAnnounce builds a parseable control frame', () => {
		expect(JSON.parse(wireIdAnnounce('__cursor:board', 5))).toEqual({
			type: 'wire-id', topic: '__cursor:board', id: 5
		});
	});

	it('createCapCounts tracks live advertisements and clears at zero', () => {
		const cc = createCapCounts();
		expect(cc.has('x')).toBe(false);
		cc.adjust(undefined, new Set(['x', 'y']));
		cc.adjust(undefined, new Set(['x']));
		expect(cc.has('x')).toBe(true);
		expect(cc.count('x')).toBe(2);
		expect(cc.has('y')).toBe(true);
		expect(cc.count('y')).toBe(1);
		cc.adjust(new Set(['x']), null); // one x leaves
		expect(cc.has('x')).toBe(true);  // one x remains
		expect(cc.count('x')).toBe(1);
		cc.adjust(new Set(['x', 'y']), null);
		expect(cc.has('x')).toBe(false);
		expect(cc.count('x')).toBe(0);
		expect(cc.has('y')).toBe(false);
	});
});

describe('cursor codec', () => {
	const frame = (event, data) => decodeCursor(encodeCursor(event, data));

	it('round-trips update with fractional float positions (the demo shape)', () => {
		// x = clientX - getBoundingClientRect().left -> fractional double.
		const out = frame('update', { key: '42', data: { x: 523.5, y: 128.0078125 } });
		expect(out.event).toBe('update');
		expect(out.data.key).toBe('42');
		expect(out.data.data.x).toBeCloseTo(523.5, 3);
		expect(out.data.data.y).toBeCloseTo(128.0078125, 3);
	});

	it('round-trips a 221-entry bulk and is >=60% smaller than JSON', () => {
		const entries = [];
		for (let i = 0; i < 221; i++) entries.push({ key: String(i), data: { x: Math.random() * 1920, y: Math.random() * 1080 } });
		const payload = encodeCursor('bulk', entries);
		const frameBytes = buildBinaryFrame(CURSOR_SCHEMA_VERSION, 1, 9999, payload).length;
		const jsonBytes = JSON.stringify({ topic: '__cursor:board', event: 'bulk', data: entries, seq: 9999 }).length;
		expect(frameBytes).toBeLessThan(jsonBytes * 0.4); // >=60% reduction (measured ~83%)

		const out = decodeCursor(payload);
		expect(out.event).toBe('bulk');
		expect(out.data).toHaveLength(221);
		expect(out.data[5].key).toBe('5');
		expect(out.data[5].data.x).toBeCloseTo(entries[5].data.x, 2);
	});

	it('round-trips remove, join, and catalog (arbitrary user JSON)', () => {
		expect(frame('remove', { key: 'a1b2c3d4:7' })).toEqual({ event: 'remove', data: { key: 'a1b2c3d4:7' } });
		expect(frame('join', { key: '9', user: { id: 9, name: 'Kevin', color: '#f0f' } }))
			.toEqual({ event: 'join', data: { key: '9', user: { id: 9, name: 'Kevin', color: '#f0f' } } });
		expect(frame('catalog', [{ key: '1', user: { name: 'A' } }, { key: '2', user: null }]))
			.toEqual({ event: 'catalog', data: [{ key: '1', user: { name: 'A' } }, { key: '2', user: null }] });
	});

	it('declines (returns null -> JSON fallback) for non-{x,y} or extra-field data', () => {
		expect(encodeCursor('update', { key: '1', data: { x: 1, y: 2, pressure: 0.5 } })).toBeNull();
		expect(encodeCursor('update', { key: '1', data: { label: 'hi' } })).toBeNull();
		expect(encodeCursor('update', { key: '1', data: { x: 1, y: Infinity } })).toBeNull();
		expect(encodeCursor('update', { key: 42, data: { x: 1, y: 2 } })).toBeNull(); // non-string key
		expect(encodeCursor('bulk', [{ key: '1', data: { x: 1, y: 2 } }, { key: '2', data: { z: 3 } }])).toBeNull();
	});

	it('decodes an unknown opcode or truncated payload to null (no throw)', () => {
		expect(decodeCursor(new Uint8Array([0x7f]))).toBeNull(); // unknown op
		const good = encodeCursor('update', { key: 'abc', data: { x: 1, y: 2 } });
		expect(decodeCursor(good.subarray(0, good.length - 3))).toBeNull(); // truncated
	});

	it('exposes the capability token and schema version of record', () => {
		expect(CURSOR_CAPABILITY).toBe('cursor.protocol:2');
		expect(CURSOR_SCHEMA_VERSION).toBe(1);
	});
});
