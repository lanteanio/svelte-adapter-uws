import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	ByteWriter,
	WIRE_BINARY_TAG,
	WIRE_FLAG_NO_SEQ,
	buildBinaryFrame,
	parseBinaryFrame
} from '../src/runtime/wire.js';
import { CompactValueLimitError } from '../src/runtime/wire-value.js';
import {
	registerIngress,
	bindIngress,
	dispatchIngressFrame,
	_resetIngressRegistry
} from '../src/runtime/handler/ingress.js';
import {
	SMOOTH_COMMAND_CAPABILITY,
	SMOOTH_COMMAND_SCHEMA_VERSION,
	encodeSmoothCommandBatch,
	decodeSmoothCommandBatch,
	SMOOTH_COMMAND_V2_CAP,
	SMOOTH_COMMAND_V2_CAPABILITY,
	SMOOTH_COMMAND_V2_SCHEMA_VERSION,
	SMOOTH_COLLECTION_MAX,
	CMD_OP_BATCH,
	CMD_OP_CENTER,
	CMD_OP_CENTER_CLEAR,
	CMD_OP_ACTION,
	CMD_FLAG_ABSOLUTE,
	CMD_ACTION_FLAG_ID,
	CMD_ACTION_FLAG_XY,
	CMD_ACTION_FLAG_ANGLE,
	CMD_ACTION_FLAG_DATA
} from '../src/plugins/smooth/codec.js';
import {
	createCommandV2EncoderState,
	createCommandV2DecoderState,
	commitCommandV2EncoderState,
	resetCommandV2State,
	encodeSmoothCommandBatchV2,
	encodeSmoothCenterV2,
	encodeSmoothCenterClearV2,
	encodeSmoothActionV2,
	encodeSmoothCommandV2,
	prepareSmoothCommandV2,
	decodeSmoothCommandV2
} from '../src/plugins/smooth/command-codec.js';
import {
	createSmoothAuthority,
	smoothCommandV2IngressCodec,
	features
} from '../src/plugins/smooth/server.js';
import {
	createCommandBundler,
	SMOOTH_COMMAND_V2_CAP as CLIENT_V2_CAP,
	SMOOTH_COMMAND_V2_SCHEMA_VERSION as CLIENT_V2_SCHEMA_VERSION
} from '../src/plugins/smooth/client.js';
import { mockWs } from './_helpers.js';

/** Build a crafted f32 payload for decode-side non-finite float rejection tests. */
function f32Bytes(u32) {
	const buf = new Uint8Array(4);
	new DataView(buf.buffer).setUint32(0, u32, false);
	return buf;
}

describe('smooth.command:2 constants and backward compatibility', () => {
	it('sends what toJSON() returns in commands and actions', () => {
		const privateValue = { id: 7, passwordHash: 'hidden', toJSON() { return { id: this.id }; } };
		const fn = Object.assign(() => 1, { toJSON: () => 2 });
		const at = new Date('2026-01-02T03:04:05.000Z');
		class Self { constructor() { this.id = 8; } toJSON() { return this; } }
		const list = [1];
		list.toJSON = () => [2];
		for (const [value, sent] of [
			[privateValue, { id: 7 }], [{ at }, { at: at.toJSON() }], [{ fn }, { fn: 2 }], [new Self(), { id: 8 }], [{ list }, { list: [2] }],
			[[at, undefined, () => 1], [at.toJSON(), null, null]], [{ at, blob: Uint8Array.of(1, 2) }, { at: at.toJSON(), blob: Uint8Array.of(1, 2) }],
			[JSON.parse('{"__proto__":{"a":1}}', (key, v) => (key === 'a' ? at : v)), JSON.parse('{"__proto__":{"a":"2026-01-02T03:04:05.000Z"}}')]
		]) {
			expect(() => encodeSmoothCommandBatch([{ id: 1, cmd: value }])).toThrow(CompactValueLimitError);
			const batch = [{ id: 1, input: { dx: 1 } }, { id: 2, input: value }, { id: 3, input: { dx: 3 } }];
			expect(decodeSmoothCommandV2(encodeSmoothCommandBatchV2(batch))?.entries).toEqual([batch[0], { id: 2, input: sent }, batch[2]]);
			expect(decodeSmoothCommandV2(encodeSmoothActionV2({ data: value }))?.data).toEqual(sent);
		}
		// One such command must not take the others of its batch with it.
		const frames = [];
		const bundler = createCommandBundler({ maxBatch: 3, send(bytes) { frames.push(bytes); return true; } });
		bundler.push(1, { dx: 1 });
		bundler.push(2, { at });
		bundler.push(3, { dx: 3 });
		expect(frames.map((bytes) => decodeSmoothCommandV2(bytes)?.entries)).toEqual([[{ id: 1, input: { dx: 1 } }, { id: 2, input: { at: at.toJSON() } }, { id: 3, input: { dx: 3 } }]]);
		bundler.destroy();
		// The limits stay, also after a value had to be written in its plain form.
		let deep = { at };
		for (let i = 0; i < 70; i++) deep = { deep };
		expect(() => encodeSmoothActionV2({ data: { at, deep } })).toThrow(CompactValueLimitError);
		/** @type {any} */
		const cycle = { at };
		cycle.a = cycle;
		cycle.b = cycle;
		expect(() => encodeSmoothActionV2({ data: cycle })).toThrow(CompactValueLimitError);
		expect(() => encodeSmoothActionV2({ data: { at, list: new Array(2e8) } })).toThrow(CompactValueLimitError);
		// A value that is written twice counts once.
		const long = [...new Array(30_000).fill(1), at];
		expect(decodeSmoothCommandV2(encodeSmoothCommandBatchV2([{ id: 1, input: long }, { id: 2, input: long }]))?.entries?.[1].input).toHaveLength(30_001);
		const plain = { dx: 1, dy: -2 };
		expect(decodeSmoothCommandBatch(encodeSmoothCommandBatch([{ id: 1, cmd: plain }]))).toEqual([{ id: 1, cmd: plain }]);
		expect(decodeSmoothCommandV2(encodeSmoothCommandBatchV2([{ id: 1, input: plain }]))?.entries).toEqual([{ id: 1, input: plain }]);
	});

	it('asks toJSON() the way JSON.stringify does', () => {
		const sent = (data) => decodeSmoothCommandV2(encodeSmoothActionV2({ data }))?.data;
		const at = new Date('2026-01-02T03:04:05.000Z');
		const named = { toJSON: (key) => 'key ' + key };
		expect(sent({ named, list: [named] })).toEqual({ named: 'key named', list: ['key 0'] });
		expect(sent({ at, list: [1, , () => 1], none: { toJSON() {} }, call() {} })).toEqual({ at: at.toJSON(), list: [1, null, null] });
		expect(sent({ at, blob: { toJSON: () => Uint8Array.of(1, 2) }, file: Uint8Array.of(3) })).toEqual({ at: at.toJSON(), blob: Uint8Array.of(1, 2), file: Uint8Array.of(3) });
		if (typeof Buffer === 'function') expect(sent({ at, blob: Buffer.from([1, 2]) }).blob).toEqual(Uint8Array.of(1, 2));
		for (const [proto, toJSON, value, expected] of [
			[BigInt.prototype, function () { return String(this); }, { n: 9n }, { n: '9' }],
			[Array.prototype, function () { return this.slice(); }, { list: [1, [2]] }, { list: [1, [2]] }]
		]) {
			const saved = Object.getOwnPropertyDescriptor(proto, 'toJSON');
			Object.defineProperty(proto, 'toJSON', { configurable: true, value: toJSON });
			let got;
			try { got = sent(value); } finally {
				if (saved) Object.defineProperty(proto, 'toJSON', saved);
				else Reflect.deleteProperty(proto, 'toJSON');
			}
			expect(got).toEqual(expected);
		}
		class Backwards extends Array { *[Symbol.iterator]() { for (let i = this.length; i-- > 0;) yield this[i]; } }
		expect(sent({ at, list: Backwards.of(1, 2, 3) })).toEqual({ at: at.toJSON(), list: [1, 2, 3] });
		expect(sent({ again: { toJSON: () => ({ id: 1, toJSON() {} }) } })).toEqual({ again: { id: 1 } });
		expect(() => encodeSmoothActionV2({ data: { toJSON() { throw new TypeError('no'); } } })).toThrow(TypeError);
	});

	it('exports pinned constants and feature flags across codec, server, and client', () => {
		expect(SMOOTH_COMMAND_V2_CAP).toBe('smooth.command:2');
		expect(SMOOTH_COMMAND_V2_CAPABILITY).toBe('smooth.command:2');
		expect(CLIENT_V2_CAP).toBe('smooth.command:2');
		expect(SMOOTH_COMMAND_V2_SCHEMA_VERSION).toBe(2);
		expect(CLIENT_V2_SCHEMA_VERSION).toBe(2);
		expect(SMOOTH_COLLECTION_MAX).toBe(65536);
		expect(CMD_OP_BATCH).toBe(0x01);
		expect(CMD_OP_CENTER).toBe(0x02);
		expect(CMD_OP_CENTER_CLEAR).toBe(0x03);
		expect(CMD_OP_ACTION).toBe(0x04);
		expect(CMD_FLAG_ABSOLUTE).toBe(0x01);
		expect(CMD_ACTION_FLAG_ID).toBe(0x01);
		expect(CMD_ACTION_FLAG_XY).toBe(0x02);
		expect(CMD_ACTION_FLAG_ANGLE).toBe(0x04);
		expect(CMD_ACTION_FLAG_DATA).toBe(0x08);
		expect(features.commandV2).toBe(true);
	});

	it('keeps smooth.command:1 100% backward compatible and version-isolated from v2', () => {
		expect(SMOOTH_COMMAND_CAPABILITY).toBe('smooth.command:1');
		expect(SMOOTH_COMMAND_SCHEMA_VERSION).toBe(1);
		const v1Batch = [{ id: 10, cmd: [1, -2, 0.5] }, { id: 11, cmd: { active: true } }];
		const v1Bytes = encodeSmoothCommandBatch(v1Batch);
		expect(decodeSmoothCommandBatch(v1Bytes)).toEqual(v1Batch);
		expect(decodeSmoothCommandBatch(v1Bytes, SMOOTH_COMMAND_V2_SCHEMA_VERSION)).toBeNull();

		const v2Bytes = encodeSmoothCommandBatchV2([{ id: 10, input: [1, -2, 0.5] }]);
		expect(decodeSmoothCommandV2(v2Bytes, null, SMOOTH_COMMAND_SCHEMA_VERSION)).toBeNull();
		expect(decodeSmoothCommandV2(v2Bytes)).toEqual({
			op: 'batch',
			entries: [{ id: 10, input: [1, -2, 0.5] }],
			absolute: true
		});
	});
});

describe('smooth.command:2 stateful prevCmdId delta compression', () => {
	it('encodes consecutive ordered single-command frames with 1-byte delta=1 instead of full varints', () => {
		const enc = createCommandV2EncoderState();
		const dec = createCommandV2DecoderState();

		// Large command id (3-byte varint: 20000 >= 16384): first frame is absolute.
		const f1 = encodeSmoothCommandBatchV2([{ id: 20000, input: 1 }], enc);
		expect(f1[0]).toBe(CMD_OP_BATCH);
		expect(f1[1]).toBe(CMD_FLAG_ABSOLUTE);
		expect(enc).toEqual({ prevCmdId: 20000, initialized: true });
		expect(decodeSmoothCommandV2(f1, dec)).toEqual({
			op: 'batch',
			entries: [{ id: 20000, input: 1 }],
			absolute: true
		});
		expect(dec).toEqual({ prevCmdId: 20000, initialized: true });

		// Next consecutive frame: delta = 1 (1 byte) instead of 3-byte absolute varint.
		const f2 = encodeSmoothCommandBatchV2([{ id: 20001, input: 2 }], enc);
		expect(f2[0]).toBe(CMD_OP_BATCH);
		expect(f2[1]).toBe(0); // delta mode
		// [op=1][flags=0][count=1][delta=1][inline int 2] = 5 bytes vs 7 bytes absolute.
		expect(f2.byteLength).toBe(5);
		expect(f1.byteLength).toBe(7);
		expect(f2[3]).toBe(1);
		expect(decodeSmoothCommandV2(f2, dec)).toEqual({
			op: 'batch',
			entries: [{ id: 20001, input: 2 }],
			absolute: false
		});
		expect(dec.prevCmdId).toBe(20001);

		// Multi-command delta batch continues cleanly from 20001.
		const f3 = encodeSmoothCommandV2({
			op: 'batch',
			entries: [
				{ id: 20002, input: { dx: 1, dy: 0 } },
				{ id: 20003, input: { dx: 0, dy: -1 } },
				{ id: 20005, input: new Uint8Array([9, 8, 7]) }
			]
		}, enc);
		expect(f3[1]).toBe(0);
		expect(decodeSmoothCommandV2(f3, dec)).toEqual({
			op: 'batch',
			entries: [
				{ id: 20002, input: { dx: 1, dy: 0 } },
				{ id: 20003, input: { dx: 0, dy: -1 } },
				{ id: 20005, input: new Uint8Array([9, 8, 7]) }
			],
			absolute: false
		});
		expect(dec.prevCmdId).toBe(20005);
	});

	it('accepts { id, cmd } input entries in addition to { id, input }', () => {
		const enc = createCommandV2EncoderState();
		const dec = createCommandV2DecoderState();
		const bytes = encodeSmoothCommandBatchV2([{ id: 1, cmd: { a: 1 } }, { id: 2, cmd: { a: 2 } }], enc);
		expect(decodeSmoothCommandV2(bytes, dec)).toEqual({
			op: 'batch',
			entries: [{ id: 1, input: { a: 1 } }, { id: 2, input: { a: 2 } }],
			absolute: true
		});
	});

	it('commits encoder prevCmdId only on send (rollback when transport declines or encode throws)', () => {
		const enc = createCommandV2EncoderState();
		const dec = createCommandV2DecoderState();

		const p1 = prepareSmoothCommandV2({ op: 'batch', entries: [{ id: 100, input: 'a' }] }, enc);
		expect(enc).toEqual({ prevCmdId: 0, initialized: false }); // not committed yet
		expect(p1.nextPrevCmdId).toBe(100);
		p1.commit();
		expect(enc).toEqual({ prevCmdId: 100, initialized: true });
		expect(decodeSmoothCommandV2(p1.bytes, dec)?.entries).toEqual([{ id: 100, input: 'a' }]);

		// Simulate a declined transport send: prepare without committing.
		const p2 = prepareSmoothCommandV2({ op: 'batch', entries: [{ id: 101, input: 'b' }] }, enc);
		expect(p2.nextPrevCmdId).toBe(101);
		// Transport declined -> do NOT call p2.commit(); encoder state remains at 100.
		expect(enc).toEqual({ prevCmdId: 100, initialized: true });

		// Next batch encodes relative to committed 100 (delta = 2), staying in lockstep with decoder.
		const p3 = prepareSmoothCommandV2({ op: 'batch', entries: [{ id: 102, input: 'c' }] }, enc);
		p3.commit();
		expect(decodeSmoothCommandV2(p3.bytes, dec)).toEqual({
			op: 'batch',
			entries: [{ id: 102, input: 'c' }],
			absolute: false
		});
		expect(enc.prevCmdId).toBe(102);
		expect(dec.prevCmdId).toBe(102);

		// `{ commit: false }` leaves state untouched until explicit commitCommandV2EncoderState.
		const uncommitted = encodeSmoothCommandBatchV2([{ id: 103, input: 'd' }], enc, { commit: false });
		expect(enc.prevCmdId).toBe(102);
		commitCommandV2EncoderState(enc, 103);
		expect(enc.prevCmdId).toBe(103);
		expect(decodeSmoothCommandV2(uncommitted, dec)?.entries).toEqual([{ id: 103, input: 'd' }]);

		// An encoding failure (non-monotonic batch or CompactValueLimitError) leaves encoder state untouched.
		expect(() => encodeSmoothCommandBatchV2([
			{ id: 105, input: 'ok' },
			{ id: 104, input: 'backwards' }
		], enc)).toThrow(RangeError);
		expect(enc.prevCmdId).toBe(103);

		const huge = Array.from({ length: 70000 }, () => 0);
		expect(() => encodeSmoothCommandBatchV2([{ id: 105, input: huge }], enc)).toThrow(CompactValueLimitError);
		expect(enc.prevCmdId).toBe(103);
	});

	it('rolls back decoder state transactionally on truncated, malformed, or trailing-byte frames', () => {
		const enc = createCommandV2EncoderState();
		const dec = createCommandV2DecoderState();

		const f1 = encodeSmoothCommandBatchV2([{ id: 50, input: [1, 2] }], enc);
		expect(decodeSmoothCommandV2(f1, dec)?.entries).toEqual([{ id: 50, input: [1, 2] }]);
		expect(dec).toEqual({ prevCmdId: 50, initialized: true });

		const goodF2 = encodeSmoothCommandBatchV2([
			{ id: 51, input: 'first' },
			{ id: 52, input: 'second' },
			{ id: 53, input: 'third' }
		], enc, { commit: false });

		// Every truncation cut point must return null AND leave dec.prevCmdId === 50.
		for (let cut = 0; cut < goodF2.byteLength; cut++) {
			expect(decodeSmoothCommandV2(goodF2.subarray(0, cut), dec)).toBeNull();
			expect(dec).toEqual({ prevCmdId: 50, initialized: true });
		}

		// Trailing garbage byte must reject the whole frame AND leave dec.prevCmdId === 50.
		const trailing = new Uint8Array(goodF2.byteLength + 1);
		trailing.set(goodF2);
		trailing[trailing.byteLength - 1] = 0x42;
		expect(decodeSmoothCommandV2(trailing, dec)).toBeNull();
		expect(dec).toEqual({ prevCmdId: 50, initialized: true });

		// Corrupted value tag in entry 2 (reserved wire-value tag 0x3f) rolls back entry 0/1 progress.
		const w = new ByteWriter(32);
		w.u8(CMD_OP_BATCH);
		w.u8(0); // delta
		w.varint(2);
		w.varint(1); // id = 51
		w.u8(0x02); // TAG_TRUE
		w.varint(1); // id = 52
		w.u8(0x3f); // reserved/invalid wire-value tag
		expect(decodeSmoothCommandV2(w.take(), dec)).toBeNull();
		expect(dec).toEqual({ prevCmdId: 50, initialized: true });

		// The valid frame still decodes cleanly afterwards.
		expect(decodeSmoothCommandV2(goodF2, dec)?.entries).toEqual([
			{ id: 51, input: 'first' },
			{ id: 52, input: 'second' },
			{ id: 53, input: 'third' }
		]);
		expect(dec.prevCmdId).toBe(53);
	});

	it('handles CMD_FLAG_ABSOLUTE, non-monotone redundant resends, and state reset cleanly', () => {
		const enc = createCommandV2EncoderState();
		const dec = createCommandV2DecoderState();

		const f1 = encodeSmoothCommandBatchV2([{ id: 10, input: 'a' }, { id: 11, input: 'b' }], enc);
		expect(decodeSmoothCommandV2(f1, dec)?.absolute).toBe(true);
		expect(dec.prevCmdId).toBe(11);

		// Redundant resend starting at id 10 (<= prevCmdId 11) auto-switches to CMD_FLAG_ABSOLUTE.
		const f2 = encodeSmoothCommandBatchV2([
			{ id: 10, input: 'a' },
			{ id: 11, input: 'b' },
			{ id: 12, input: 'c' }
		], enc);
		expect(f2[1]).toBe(CMD_FLAG_ABSOLUTE);
		expect(decodeSmoothCommandV2(f2, dec)).toEqual({
			op: 'batch',
			entries: [
				{ id: 10, input: 'a' },
				{ id: 11, input: 'b' },
				{ id: 12, input: 'c' }
			],
			absolute: true
		});
		expect(enc.prevCmdId).toBe(12);
		expect(dec.prevCmdId).toBe(12);

		// Pure older resend [9, 10] with absolute never regresses prevCmdId below 12.
		const fOld = encodeSmoothCommandBatchV2([{ id: 9, input: 'old1' }, { id: 10, input: 'old2' }], enc);
		expect(fOld[1]).toBe(CMD_FLAG_ABSOLUTE);
		expect(decodeSmoothCommandV2(fOld, dec)?.entries).toEqual([
			{ id: 9, input: 'old1' },
			{ id: 10, input: 'old2' }
		]);
		expect(enc.prevCmdId).toBe(12);
		expect(dec.prevCmdId).toBe(12);

		// Explicit reset (reconnect) returns both states to uninitialized 0.
		resetCommandV2State(enc);
		resetCommandV2State(dec);
		expect(enc).toEqual({ prevCmdId: 0, initialized: false });
		expect(dec).toEqual({ prevCmdId: 0, initialized: false });

		const afterReset = encodeSmoothCommandBatchV2([{ id: 1, input: 'fresh' }], enc);
		expect(afterReset[1]).toBe(CMD_FLAG_ABSOLUTE);
		expect(decodeSmoothCommandV2(afterReset, dec)?.entries).toEqual([{ id: 1, input: 'fresh' }]);
	});
});

describe('smooth.command:2 binary sub-ops (OP_CENTER, OP_CENTER_CLEAR, OP_ACTION)', () => {
	it('encodes OP_CENTER as exact 9-byte payload / 12-byte 0x03 NO_SEQ frame and rejects non-finite floats', () => {
		const payload = encodeSmoothCenterV2(128.5, -42.25);
		expect(payload.byteLength).toBe(9);
		expect(payload[0]).toBe(CMD_OP_CENTER);

		const frame = buildBinaryFrame(SMOOTH_COMMAND_V2_SCHEMA_VERSION, 1, 0, payload, undefined, true);
		expect(frame.byteLength).toBe(12);
		expect(frame[0]).toBe(WIRE_BINARY_TAG);
		expect(frame[1]).toBe(SMOOTH_COMMAND_V2_SCHEMA_VERSION | WIRE_FLAG_NO_SEQ);

		const parsed = parseBinaryFrame(frame);
		expect(parsed).not.toBeNull();
		expect(parsed.schemaVersion).toBe(SMOOTH_COMMAND_V2_SCHEMA_VERSION);
		expect(parsed.seq).toBe(0);

		const dec = createCommandV2DecoderState();
		dec.prevCmdId = 77;
		dec.initialized = true;
		expect(decodeSmoothCommandV2(parsed.payload, dec, parsed.schemaVersion)).toEqual({
			op: 'center',
			x: 128.5,
			y: -42.25
		});
		// Non-batch ops never perturb prevCmdId.
		expect(dec).toEqual({ prevCmdId: 77, initialized: true });

		// Encode rejects NaN, +/-Infinity, f32 overflow, and non-numbers.
		for (const [x, y] of [[NaN, 0], [0, NaN], [Infinity, 1], [1, -Infinity], [1e39, 0], [0, -1e39], ['1', 2]]) {
			expect(() => encodeSmoothCenterV2(/** @type {any} */ (x), /** @type {any} */ (y))).toThrow(RangeError);
		}

		// Decode rejects crafted NaN/Infinity f32 payloads, truncation, and trailing bytes.
		const nanCenter = new Uint8Array([CMD_OP_CENTER, ...f32Bytes(0x7fc00000), ...f32Bytes(0)]);
		const infCenter = new Uint8Array([CMD_OP_CENTER, ...f32Bytes(0), ...f32Bytes(0x7f800000)]);
		const negInfCenter = new Uint8Array([CMD_OP_CENTER, ...f32Bytes(0xff800000), ...f32Bytes(0)]);
		expect(decodeSmoothCommandV2(nanCenter, dec)).toBeNull();
		expect(decodeSmoothCommandV2(infCenter, dec)).toBeNull();
		expect(decodeSmoothCommandV2(negInfCenter, dec)).toBeNull();
		expect(decodeSmoothCommandV2(payload.subarray(0, 8), dec)).toBeNull();
		expect(decodeSmoothCommandV2(new Uint8Array([...payload, 0]), dec)).toBeNull();
	});

	it('encodes OP_CENTER_CLEAR as exact 1-byte payload and rejects trailing bytes', () => {
		const payload = encodeSmoothCenterClearV2();
		expect(payload).toEqual(Uint8Array.of(CMD_OP_CENTER_CLEAR));
		expect(payload.byteLength).toBe(1);

		const viaUnified = encodeSmoothCommandV2({ op: 'center-clear' });
		expect(viaUnified).toEqual(payload);

		expect(decodeSmoothCommandV2(payload)).toEqual({ op: 'center-clear' });
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_CENTER_CLEAR, 0x00))).toBeNull();
	});

	it('round-trips OP_ACTION across all 16 flag combinations and rejects invalid flags / floats', () => {
		for (let mask = 0; mask <= 0x0f; mask++) {
			/** @type {any} */
			const msg = { op: 'action' };
			if (mask & CMD_ACTION_FLAG_ID) msg.id = 1000 + mask;
			if (mask & CMD_ACTION_FLAG_XY) {
				msg.x = 12.5 + mask;
				msg.y = -7.25 - mask;
			}
			if (mask & CMD_ACTION_FLAG_ANGLE) msg.angle = 0.5;
			if (mask & CMD_ACTION_FLAG_DATA) msg.data = { tool: 'brush', samples: [1, 2, mask] };

			const bytes = encodeSmoothCommandV2(msg);
			expect(bytes[0]).toBe(CMD_OP_ACTION);
			expect(bytes[1]).toBe(mask);
			expect(decodeSmoothCommandV2(bytes)).toEqual(msg);
		}

		// Empty action is exact 2 bytes [0x04, 0x00].
		expect(encodeSmoothActionV2()).toEqual(Uint8Array.of(CMD_OP_ACTION, 0));

		// Reject unknown flag bits on decode.
		for (const badFlags of [0x10, 0x20, 0x40, 0x80, 0xff]) {
			expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_ACTION, badFlags))).toBeNull();
		}

		// Reject non-finite floats and partial x/y on encode.
		expect(() => encodeSmoothActionV2({ x: 1 })).toThrow(RangeError);
		expect(() => encodeSmoothActionV2({ y: 2 })).toThrow(RangeError);
		expect(() => encodeSmoothActionV2({ x: NaN, y: 1 })).toThrow(RangeError);
		expect(() => encodeSmoothActionV2({ x: 1, y: Infinity })).toThrow(RangeError);
		expect(() => encodeSmoothActionV2({ angle: NaN })).toThrow(RangeError);
		expect(() => encodeSmoothActionV2({ angle: 1e39 })).toThrow(RangeError);
		expect(() => encodeSmoothActionV2({ id: -1 })).toThrow(RangeError);
		expect(() => encodeSmoothActionV2({ id: 1.5 })).toThrow(RangeError);

		// Reject non-finite floats and trailing bytes on decode.
		expect(decodeSmoothCommandV2(new Uint8Array([CMD_OP_ACTION, CMD_ACTION_FLAG_XY, ...f32Bytes(0x7fc00000), ...f32Bytes(0)]))).toBeNull();
		expect(decodeSmoothCommandV2(new Uint8Array([CMD_OP_ACTION, CMD_ACTION_FLAG_ANGLE, ...f32Bytes(0x7f800000)]))).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_ACTION, 0x00, 0x99))).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_ACTION))).toBeNull();
	});
});

describe('smooth.command:2 DoS / OOM hardening', () => {
	it('rejects count > remaining and count > max BEFORE allocation', () => {
		const dec = createCommandV2DecoderState();

		// Claim 4000 entries in a 5-byte payload: rejected before allocation.
		const overRemaining = new ByteWriter(16);
		overRemaining.u8(CMD_OP_BATCH);
		overRemaining.u8(CMD_FLAG_ABSOLUTE);
		overRemaining.varint(4000);
		overRemaining.u8(1);
		overRemaining.u8(0);
		expect(decodeSmoothCommandV2(overRemaining.take(), dec)).toBeNull();

		// Claim count > SMOOTH_COMMAND_MAX (4097) and > SMOOTH_COLLECTION_MAX (65537).
		for (const badCount of [4097, SMOOTH_COLLECTION_MAX + 1, 1_000_000]) {
			const w = new ByteWriter(16);
			w.u8(CMD_OP_BATCH);
			w.u8(CMD_FLAG_ABSOLUTE);
			w.varint(badCount);
			expect(decodeSmoothCommandV2(w.take(), dec)).toBeNull();
		}

		// Empty payload, unknown ops, unknown batch flags, missing or uninitialized state for delta frame.
		expect(decodeSmoothCommandV2(new Uint8Array(0), dec)).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(0x00), dec)).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(0x05), dec)).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(0xff), dec)).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_BATCH, 0x02, 0), dec)).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_BATCH, 0x80, 0), dec)).toBeNull();
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_BATCH, 0x00, 1, 1, 0x02), null)).toBeNull();
		const uninit = createCommandV2DecoderState();
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_BATCH, 0x00, 1, 1, 0x02), uninit)).toBeNull();
		expect(uninit).toEqual({ prevCmdId: 0, initialized: false });

		// A stale relative frame after resetCommandV2State is also rejected cleanly.
		const resetDec = createCommandV2DecoderState();
		const seed = encodeSmoothCommandBatchV2([{ id: 10, input: 1 }], createCommandV2EncoderState());
		expect(decodeSmoothCommandV2(seed, resetDec)?.entries).toEqual([{ id: 10, input: 1 }]);
		resetCommandV2State(resetDec);
		expect(decodeSmoothCommandV2(Uint8Array.of(CMD_OP_BATCH, 0x00, 1, 1, 0x02), resetDec)).toBeNull();
		expect(resetDec).toEqual({ prevCmdId: 0, initialized: false });

		// Delta overflow past MAX_SAFE_INTEGER returns null without advancing state.
		dec.prevCmdId = Number.MAX_SAFE_INTEGER - 2;
		dec.initialized = true;
		const overflow = new ByteWriter(16);
		overflow.u8(CMD_OP_BATCH);
		overflow.u8(0); // delta mode
		overflow.varint(1);
		overflow.varint(10); // MAX_SAFE_INTEGER - 2 + 10 > MAX_SAFE_INTEGER
		overflow.u8(0x02);
		expect(decodeSmoothCommandV2(overflow.take(), dec)).toBeNull();
		expect(dec.prevCmdId).toBe(Number.MAX_SAFE_INTEGER - 2);
	});
});

describe('createCommandBundler + server enqueue deduplication', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('sends nine commands in three frames with a confirmed base for each delta', () => {
		const frames = [];
		const dec = createCommandV2DecoderState();
		const bundler = createCommandBundler({
			maxBatch: 3,
			send(bytes, version) {
				expect(version).toBe(SMOOTH_COMMAND_V2_SCHEMA_VERSION);
				frames.push(bytes);
				return true;
			}
		});

		for (let i = 1; i <= 9; i++) {
			bundler.push(i, { dx: 1, dy: 0 });
			if (i % 3 === 0) expect(bundler.acknowledge(i)).toBe(true);
		}
		expect(bundler.pendingCount).toBe(0);
		expect(frames).toHaveLength(3); // 9 commands packed into 3 packets (3x reduction)
		expect(bundler.prevCmdId).toBe(9);
		expect(bundler.initialized).toBe(true);

		const decoded = frames.map((b) => decodeSmoothCommandV2(b, dec));
		expect(decoded[0].absolute).toBe(true);
		expect(decoded[1].absolute).toBe(false);
		expect(decoded[2].absolute).toBe(false);
		expect(decoded.flatMap((d) => d.entries.map((e) => e.id))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		bundler.destroy();
	});

	it.each([[20, 9], [80, 0]])('keeps command ids exact with %i ms round trips and 50 ms flushes', (roundTripMs, relativeFrames) => {
		vi.useFakeTimers();
		const dec = createCommandV2DecoderState();
		const received = [];
		const frames = [];
		const bundler = createCommandBundler({
			maxBatch: 3,
			send(payload, version) {
				const batch = decodeSmoothCommandV2(payload, dec, version);
				frames.push(batch.absolute);
				received.push(...batch.entries.map((entry) => entry.id));
				const last = batch.entries.at(-1).id;
				setTimeout(() => bundler.acknowledge(last), roundTripMs);
				return true;
			}
		});
		const ids = Array.from({ length: 30 }, (_, i) => 20000 + i);
		for (const id of ids) {
			bundler.push(id, id);
			if (bundler.pendingCount === 0) vi.advanceTimersByTime(50);
		}
		expect(received).toEqual(ids);
		expect(frames).toHaveLength(10);
		expect(frames.filter((absolute) => !absolute)).toHaveLength(relativeFrames);
		bundler.destroy();
		vi.runOnlyPendingTimers();
	});

	it('ignores stale confirmations, including after a declined send or a binding reset', () => {
		const frames = [];
		let accept = true;
		const bundler = createCommandBundler({
			maxBatch: 1,
			send(payload) {
				frames.push(payload[1]);
				return accept;
			}
		});
		bundler.push(1, 'a');
		bundler.push(2, 'b');
		expect(bundler.acknowledge(1)).toBe(false);
		expect(bundler.acknowledge(3)).toBe(false);
		expect(bundler.acknowledge(2)).toBe(true);
		expect(bundler.acknowledge(2)).toBe(false);
		accept = false;
		bundler.push(3, 'c');
		expect(bundler.acknowledge(2)).toBe(false);
		accept = true;
		bundler.push(4, 'd');
		bundler.reset();
		expect(bundler.acknowledge(4)).toBe(false);
		bundler.push(5, 'e');
		bundler.destroy();
		expect(bundler.acknowledge(5)).toBe(false);
		expect(frames).toEqual([1, 1, 0, 1, 1]);
	});

	it('flushes on flushIntervalMs timer when below maxBatch', () => {
		vi.useFakeTimers();
		const frames = [];
		const bundler = createCommandBundler({
			maxBatch: 8,
			flushIntervalMs: 50,
			send(bytes) {
				frames.push(bytes);
				return true;
			}
		});

		bundler.push(1, 'a');
		bundler.push(2, 'b');
		expect(frames).toHaveLength(0);
		expect(bundler.pendingCount).toBe(2);

		vi.advanceTimersByTime(50);
		expect(frames).toHaveLength(1);
		expect(bundler.pendingCount).toBe(0);
		expect(decodeSmoothCommandV2(frames[0], createCommandV2DecoderState())?.entries).toEqual([
			{ id: 1, input: 'a' },
			{ id: 2, input: 'b' }
		]);
		bundler.destroy();
	});

	it('keeps encoder prevCmdId uncommitted when send declines and self-heals on next flush', () => {
		let allowSend = true;
		const received = [];
		const bundler = createCommandBundler({
			maxBatch: 1,
			send(bytes) {
				if (!allowSend) return false;
				received.push(bytes);
				return true;
			}
		});

		bundler.push(10, 'ok1');
		expect(bundler.prevCmdId).toBe(10);

		allowSend = false;
		bundler.push(11, 'dropped');
		// prevCmdId did NOT advance because send returned false!
		expect(bundler.prevCmdId).toBe(10);

		allowSend = true;
		bundler.push(12, 'recovered');
		expect(bundler.prevCmdId).toBe(12);

		const dec = createCommandV2DecoderState();
		expect(decodeSmoothCommandV2(received[0], dec)).toEqual({
			op: 'batch',
			entries: [{ id: 10, input: 'ok1' }],
			absolute: true
		});
		// Next flush self-healed with CMD_FLAG_ABSOLUTE and decoded cleanly.
		const d2 = decodeSmoothCommandV2(received[1], dec);
		expect(d2).toEqual({
			op: 'batch',
			entries: [{ id: 12, input: 'recovered' }],
			absolute: true
		});

		// Confirmed delivery restores compact delta mode.
		expect(bundler.acknowledge(12)).toBe(true);
		bundler.push(13, 'delta');
		const d3 = decodeSmoothCommandV2(received[2], dec);
		expect(d3).toEqual({
			op: 'batch',
			entries: [{ id: 13, input: 'delta' }],
			absolute: false
		});
		bundler.destroy();
	});

	it('survives consecutive packet drops, duplicates, and out-of-order frames with redundantCommands: 2 and server enqueue dedup', () => {
		const rawPackets = [];
		const bundler = createCommandBundler({
			maxBatch: 1,
			redundantCommands: 2,
			send(bytes) {
				rawPackets.push(bytes);
				return true;
			}
		});

		for (let id = 1; id <= 8; id++) {
			bundler.push(id, { dx: id, dy: 0 });
		}
		expect(rawPackets).toHaveLength(8);

		// Simulate unreliable delivery:
		// - packet 0 ([1]) arrives
		// - packet 1 ([1,2]) arrives twice (duplicate)
		// - packet 2 ([1,2,3]) DROPPED
		// - packet 3 ([2,3,4]) DROPPED (2 consecutive drops!)
		// - packet 4 ([3,4,5]) arrives -> recovers BOTH 3 and 4!
		// - packet 6 ([5,6,7]) arrives BEFORE packet 5 ([4,5,6]) (out of order!)
		// - packet 5 ([4,5,6]) arrives late (all <= watermark 7 -> fully deduplicated!)
		// - packet 7 ([6,7,8]) arrives -> adds only 8!
		const delivered = [
			rawPackets[0],
			rawPackets[1],
			rawPackets[1], // duplicate
			// rawPackets[2] dropped
			// rawPackets[3] dropped
			rawPackets[4],
			rawPackets[6], // out of order before 5
			rawPackets[5], // stale late packet
			rawPackets[7]
		];

		const applied = [];
		const authority = createSmoothAuthority({
			apply(state, cmd) {
				applied.push(cmd.dx);
				return { x: state.x + cmd.dx, y: state.y };
			}
		});
		const ws = mockWs();
		authority.ensure('p1', ws, { x: 0, y: 0 });

		const dec = createCommandV2DecoderState();
		for (const pkt of delivered) {
			const msg = decodeSmoothCommandV2(pkt, dec);
			expect(msg).not.toBeNull();
			expect(msg.op).toBe('batch');
			expect(msg.absolute).toBe(true); // redundant ring frames are self-contained
			authority.enqueue('p1', msg.entries.map((e) => ({ id: e.id, cmd: e.input })));
		}

		const tick = authority.drain();
		// Every command executed at most once, zero duplicates, zero gaps across 2 consecutive drops!
		// Note: packet 6 arrived before packet 5 so 5,6,7 were accepted in order from packet 6 ([5,6,7]),
		// then late packet 5 ([4,5,6]) was completely deduplicated, then packet 7 added 8.
		expect(applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(tick.acks).toEqual([{ key: 'p1', ws, id: 8, state: { x: 36, y: 0 } }]);
		bundler.destroy();
	});

	it('resets enqueue deduplication watermark on socket reconnect (ensure with new ws)', () => {
		const applied = [];
		const authority = createSmoothAuthority({
			apply(state, cmd) {
				applied.push(cmd);
				return state + cmd;
			}
		});
		const ws1 = mockWs();
		const ws2 = mockWs();
		authority.ensure('p1', ws1, 0);
		expect(authority.enqueue('p1', [{ id: 1, cmd: 10 }, { id: 2, cmd: 20 }])).toBe(true);
		expect(authority.enqueue('p1', [{ id: 1, cmd: 10 }, { id: 2, cmd: 20 }])).toBe(false); // all deduped
		authority.drain();
		expect(applied).toEqual([10, 20]);

		// New socket starts a fresh command stream at id 1.
		authority.ensure('p1', ws2, 0);
		expect(authority.enqueue('p1', [{ id: 1, cmd: 5 }])).toBe(true);
		const tick2 = authority.drain();
		expect(applied).toEqual([10, 20, 5]);
		expect(tick2.acks[0]).toMatchObject({ id: 1, state: 35, ws: ws2 });
	});

	it('does not advance dedup watermark for commands rejected by validateCommand', () => {
		const seen = [];
		const authority = createSmoothAuthority({
			validateCommand(cmd) {
				seen.push(cmd);
				return cmd !== 'bad';
			},
			apply: (s, c) => s + c
		});
		authority.ensure('p1', mockWs(), 0);
		expect(authority.enqueue('p1', [{ id: 1, cmd: 10 }])).toBe(true);
		// Duplicate id 1 is skipped before validateCommand even runs.
		expect(authority.enqueue('p1', [{ id: 1, cmd: 10 }, { id: 2, cmd: 'bad' }])).toBe(false);
		expect(seen).toEqual([10, 'bad']);
		// Retrying id 2 with valid payload succeeds because rejected command did not bump watermark.
		expect(authority.enqueue('p1', [{ id: 2, cmd: 20 }])).toBe(true);
		expect(authority.drain().acks[0]).toMatchObject({ id: 2, state: 30 });
	});

	it('sends OP_CENTER, OP_CENTER_CLEAR, and OP_ACTION over the same binding without perturbing prevCmdId', () => {
		const sent = [];
		const bundler = createCommandBundler({
			maxBatch: 1,
			send(bytes, version) {
				sent.push({ bytes, version });
				return true;
			}
		});

		bundler.push(1, { dx: 1 });
		expect(bundler.acknowledge(1)).toBe(true);
		expect(bundler.sendCenter(10.5, -20.25)).toBe(true);
		expect(bundler.sendCenterClear()).toBe(true);
		expect(bundler.sendAction({ id: 7, x: 1, y: 2, angle: 0.25, data: 'select' })).toBe(true);
		bundler.push(2, { dx: 2 });

		const dec = createCommandV2DecoderState();
		const decoded = sent.map((s) => decodeSmoothCommandV2(s.bytes, dec, s.version));
		expect(decoded).toEqual([
			{ op: 'batch', entries: [{ id: 1, input: { dx: 1 } }], absolute: true },
			{ op: 'center', x: 10.5, y: -20.25 },
			{ op: 'center-clear' },
			{ op: 'action', id: 7, x: 1, y: 2, angle: 0.25, data: 'select' },
			{ op: 'batch', entries: [{ id: 2, input: { dx: 2 } }], absolute: false }
		]);
		bundler.destroy();
	});
});

describe('smoothCommandV2IngressCodec end-to-end with registerIngress', () => {
	beforeEach(() => {
		_resetIngressRegistry();
	});
	afterEach(() => {
		_resetIngressRegistry();
	});

	it('tracks per-binding stateful prevCmdId, routes all 4 sub-ops, and resets cleanly on rebind', () => {
		const authority = createSmoothAuthority({
			apply: (s, c) => ({ x: s.x + c.dx, y: s.y + c.dy })
		});
		const centers = [];
		let centerClears = 0;
		const actions = [];
		const wsA = mockWs();
		const wsB = mockWs();
		authority.ensure('alice', wsA, { x: 0, y: 0 });
		authority.ensure('bob', wsB, { x: 0, y: 0 });

		const codec = smoothCommandV2IngressCodec({
			authority,
			resolveKey: (_ws, target) => target.entity,
			onCenter: (_ws, target, msg) => centers.push({ entity: target.entity, x: msg.x, y: msg.y }),
			onCenterClear: (_ws, target) => {
				if (target.entity) centerClears++;
			},
			onAction: (_ws, target, msg) => actions.push({ entity: target.entity, ...msg })
		});

		expect(codec.kind).toBe(SMOOTH_COMMAND_V2_CAP);
		expect(codec.schemaVersion).toBe(SMOOTH_COMMAND_V2_SCHEMA_VERSION);
		expect(typeof codec.state.create).toBe('function');
		expect(typeof codec.state.onAttach).toBe('function');

		registerIngress(SMOOTH_COMMAND_V2_CAP, codec);

		const udA = wsA.getUserData();
		const udB = wsB.getUserData();
		expect(bindIngress(udA, wsA, 1, SMOOTH_COMMAND_V2_CAP, { entity: 'alice' })).toBe(true);
		expect(bindIngress(udB, wsB, 1, SMOOTH_COMMAND_V2_CAP, { entity: 'bob' })).toBe(true);

		const sendControl = () => {};
		const sendFor = (ws, ud, payload) => {
			const frame = buildBinaryFrame(SMOOTH_COMMAND_V2_SCHEMA_VERSION, 1, 0, payload);
			dispatchIngressFrame(ws, ud, frame, null, sendControl);
		};

		const encA = createCommandV2EncoderState();
		const encB = createCommandV2EncoderState();

		// Alice sends absolute batch [100], then delta batch [101] + center + clear + action.
		sendFor(wsA, udA, encodeSmoothCommandBatchV2([{ id: 100, input: { dx: 1, dy: 0 } }], encA));
		sendFor(wsB, udB, encodeSmoothCommandBatchV2([{ id: 5, input: { dx: 10, dy: 0 } }], encB));
		sendFor(wsA, udA, encodeSmoothCommandBatchV2([{ id: 101, input: { dx: 2, dy: 3 } }], encA));
		sendFor(wsB, udB, encodeSmoothCommandBatchV2([{ id: 6, input: { dx: 20, dy: 0 } }], encB));
		sendFor(wsA, udA, encodeSmoothCenterV2(50, 60));
		sendFor(wsA, udA, encodeSmoothCenterClearV2());
		sendFor(wsA, udA, encodeSmoothActionV2({ id: 9, angle: 1.5, data: { selected: true } }));

		const tick = authority.drain();
		expect(tick.acks.find((a) => a.key === 'alice')).toMatchObject({ id: 101, state: { x: 3, y: 3 } });
		expect(tick.acks.find((a) => a.key === 'bob')).toMatchObject({ id: 6, state: { x: 30, y: 0 } });
		expect(centers).toEqual([{ entity: 'alice', x: 50, y: 60 }]);
		expect(centerClears).toBe(1);
		expect(actions).toEqual([{ entity: 'alice', op: 'action', id: 9, angle: 1.5, data: { selected: true } }]);

		// Re-binding allocates a fresh decoder state (resetting prevCmdId to 0).
		expect(bindIngress(udA, wsA, 1, SMOOTH_COMMAND_V2_CAP, { entity: 'alice' })).toBe(true);
		resetCommandV2State(encA);
		sendFor(wsA, udA, encodeSmoothCommandBatchV2([{ id: 102, input: { dx: 4, dy: 0 } }], encA));
		const tick2 = authority.drain();
		expect(tick2.acks.find((a) => a.key === 'alice')).toMatchObject({ id: 102, state: { x: 7, y: 3 } });
	});
});

describe('smooth.command:2 re-entrant callbacks and command id limits', () => {
	it.each([0, 1])('bounds fresh commands queued by send with %i redundant command', (redundantCommands) => {
		const frames = [];
		const decoder = createCommandV2DecoderState();
		const bundler = createCommandBundler({
			maxBatch: 2,
			redundantCommands,
			send(bytes) {
				const frame = decodeSmoothCommandV2(bytes, decoder);
				frames.push(frame.entries.map((entry) => entry.id));
				if (frames.length === 1) {
					for (let id = 3; id <= 7; id++) bundler.push(id, id);
				}
				return true;
			}
		});
		bundler.push(1, 1);
		bundler.push(2, 2);
		expect(frames).toEqual(redundantCommands
			? [[1, 2], [2, 3, 4], [4, 5, 6], [6, 7]]
			: [[1, 2], [3, 4], [5, 6], [7]]);
		expect(bundler.pendingCount).toBe(0);
		expect(bundler.acknowledge(6)).toBe(false);
		expect(bundler.acknowledge(7)).toBe(true);
		bundler.destroy();
	});

	it('handles re-entrant reset(), destroy(), and push()+flush() inside createCommandBundler send()', () => {
		// Case 1: re-entrant reset() inside send() suppresses stale commit and history recording.
		const frames1 = [];
		let bundler1;
		let resetOnce = true;
		bundler1 = createCommandBundler({
			maxBatch: 1,
			redundantCommands: 2,
			send(bytes) {
				frames1.push(bytes);
				if (resetOnce) {
					resetOnce = false;
					bundler1.reset();
				}
				return true;
			}
		});
		bundler1.push(10, 'stale');
		expect(bundler1.prevCmdId).toBe(0);
		expect(bundler1.initialized).toBe(false);
		bundler1.push(1, 'fresh');
		const dec1 = createCommandV2DecoderState();
		expect(decodeSmoothCommandV2(frames1[1], dec1)).toEqual({
			op: 'batch',
			entries: [{ id: 1, input: 'fresh' }],
			absolute: true
		});
		bundler1.destroy();

		// Case 2: re-entrant destroy() inside send() skips all post-send mutations.
		let bundler2;
		bundler2 = createCommandBundler({
			maxBatch: 1,
			redundantCommands: 2,
			send() {
				bundler2.destroy();
				return true;
			}
		});
		bundler2.push(5, 'bye');
		expect(bundler2.prevCmdId).toBe(0);
		expect(bundler2.initialized).toBe(false);
		expect(bundler2.push(6, 'ignored')).toBe(false);

		// Case 3: re-entrant push()+flush() inside send() drains after outer commit, ahead of any acknowledgement.
		const frames3 = [];
		let bundler3;
		let reentered = false;
		bundler3 = createCommandBundler({
			maxBatch: 1,
			send(bytes) {
				frames3.push(bytes);
				if (!reentered) {
					reentered = true;
					bundler3.push(2, 'second'); // hits maxBatch=1 and calls flush() re-entrantly
				}
				return true;
			}
		});
		bundler3.push(1, 'first');
		expect(frames3).toHaveLength(2);
		expect(bundler3.prevCmdId).toBe(2);
		const dec3 = createCommandV2DecoderState();
		expect(decodeSmoothCommandV2(frames3[0], dec3)).toEqual({
			op: 'batch',
			entries: [{ id: 1, input: 'first' }],
			absolute: true
		});
		expect(decodeSmoothCommandV2(frames3[1], dec3)).toEqual({
			op: 'batch',
			entries: [{ id: 2, input: 'second' }],
			absolute: true
		});
		bundler3.destroy();

		// Case 4: re-entrant reset() + push(1) + flush() drains on fresh epoch without stale commit.
		const frames4 = [];
		let bundler4;
		let resetAndPush = true;
		bundler4 = createCommandBundler({
			maxBatch: 1,
			send(bytes) {
				frames4.push(bytes);
				if (resetAndPush) {
					resetAndPush = false;
					bundler4.reset();
					bundler4.push(1, 'after-reset');
				}
				return true;
			}
		});
		bundler4.push(50, 'before-reset');
		expect(frames4).toHaveLength(2);
		expect(bundler4.prevCmdId).toBe(1);
		const dec4 = createCommandV2DecoderState();
		expect(decodeSmoothCommandV2(frames4[1], dec4)).toEqual({
			op: 'batch',
			entries: [{ id: 1, input: 'after-reset' }],
			absolute: true
		});
		bundler4.destroy();
	});

	it('does not pollute redundant history on declined or throwing send()', () => {
		const accepted = [];
		let mode = 'ok';
		const bundler = createCommandBundler({
			maxBatch: 1,
			redundantCommands: 2,
			send(bytes) {
				if (mode === 'decline') return false;
				if (mode === 'throw') throw new Error('transport boom');
				accepted.push(bytes);
				return true;
			}
		});

		bundler.push(1, 'a');
		mode = 'decline';
		bundler.push(2, 'declined');
		expect(bundler.prevCmdId).toBe(1);

		mode = 'throw';
		expect(() => bundler.push(3, 'threw')).toThrow('transport boom');
		expect(bundler.prevCmdId).toBe(1);

		mode = 'ok';
		bundler.push(4, 'd');
		expect(bundler.prevCmdId).toBe(4);
		expect(accepted).toHaveLength(2);

		const dec = createCommandV2DecoderState();
		expect(decodeSmoothCommandV2(accepted[0], dec)?.entries).toEqual([{ id: 1, input: 'a' }]);
		// Redundant prefix contains ONLY id 1 (neither declined id 2 nor throwing id 3).
		expect(decodeSmoothCommandV2(accepted[1], dec)).toEqual({
			op: 'batch',
			entries: [{ id: 1, input: 'a' }, { id: 4, input: 'd' }],
			absolute: true
		});
		bundler.destroy();
	});

	it('deduplicates duplicate pending IDs and keeps history strictly ascending on out-of-order pushes', () => {
		const frames = [];
		const bundler = createCommandBundler({
			maxBatch: 3,
			redundantCommands: 3,
			send(bytes) {
				frames.push(bytes);
				return true;
			}
		});

		// Duplicate pending ID replaces in place; decreasing pending ID throws RangeError.
		bundler.push(10, 'old-10');
		bundler.push(10, 'new-10');
		expect(bundler.pendingCount).toBe(1);
		expect(() => bundler.push(9, 'backwards')).toThrow(RangeError);
		bundler.push(11, 'eleven');
		expect(bundler.flush()).toBe(true);

		// Out-of-order push after flush: id 5 <= history [10, 11] sets CMD_FLAG_ABSOLUTE and prunes history.
		bundler.push(5, 'five');
		expect(bundler.flush()).toBe(true);

		// Next push id 6 merges cleanly with pruned strictly-ascending history [5] without crashing.
		bundler.push(6, 'six');
		expect(bundler.flush()).toBe(true);

		const dec = createCommandV2DecoderState();
		expect(decodeSmoothCommandV2(frames[0], dec)).toEqual({
			op: 'batch',
			entries: [{ id: 10, input: 'new-10' }, { id: 11, input: 'eleven' }],
			absolute: true
		});
		expect(decodeSmoothCommandV2(frames[1], dec)).toEqual({
			op: 'batch',
			entries: [{ id: 5, input: 'five' }],
			absolute: true
		});
		expect(decodeSmoothCommandV2(frames[2], dec)).toEqual({
			op: 'batch',
			entries: [{ id: 5, input: 'five' }, { id: 6, input: 'six' }],
			absolute: true
		});
		bundler.destroy();
	});

	it('guards authority.enqueue() against re-entrant rebind, re-entrant enqueue, and non-safe integer IDs', () => {
		// Case 1: re-entrant ensure() with a new socket inside validateCommand drops stale outer batch.
		const wsOld = mockWs();
		const wsNew = mockWs();
		let auth1;
		auth1 = createSmoothAuthority({
			apply: (s, c) => s + c,
			validateCommand(cmd) {
				if (cmd === 2) auth1.ensure('p', wsNew, 0);
				return true;
			}
		});
		auth1.ensure('p', wsOld, 0);
		expect(auth1.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }, { id: 3, cmd: 3 }])).toBe(false);
		expect(auth1.drain().acks).toEqual([]);
		// New socket stream starts cleanly from id 1.
		expect(auth1.enqueue('p', [{ id: 1, cmd: 7 }])).toBe(true);
		expect(auth1.drain().acks[0]).toMatchObject({ id: 1, state: 7, ws: wsNew });

		// Case 2: re-entrant enqueue() inside validateCommand advancing lastAcceptedCmdId filters stale earlier entries.
		const applied = [];
		let auth2;
		auth2 = createSmoothAuthority({
			apply(s, c) {
				applied.push(c);
				return s + c;
			},
			validateCommand(cmd) {
				if (cmd === 5) auth2.enqueue('p', [{ id: 10, cmd: 10 }]);
				return true;
			}
		});
		auth2.ensure('p', mockWs(), 0);
		expect(auth2.enqueue('p', [{ id: 4, cmd: 4 }, { id: 5, cmd: 5 }, { id: 12, cmd: 12 }])).toBe(true);
		auth2.drain();
		// id 10 was enqueued re-entrantly; earlier accepted id 4 and current id 5 (<= 10) were filtered out, leaving [10, 12].
		expect(applied).toEqual([10, 12]);

		// Case 3: crafted non-safe integer IDs (1e30, 2**53) are rejected on both fast and validated paths and never wedge watermark.
		const authFast = createSmoothAuthority({ apply: (s, c) => s + c });
		authFast.ensure('p', mockWs(), 0);
		expect(authFast.enqueue('p', [{ id: 1e30, cmd: 99 }, { id: 2 ** 53, cmd: 99 }])).toBe(false);
		expect(authFast.enqueue('p', [{ id: 1, cmd: 5 }])).toBe(true);
		expect(authFast.drain().acks[0]).toMatchObject({ id: 1, state: 5 });

		const authValidated = createSmoothAuthority({ apply: (s, c) => s + c, validateCommand: () => true });
		authValidated.ensure('p', mockWs(), 0);
		expect(authValidated.enqueue('p', [{ id: 1e30, cmd: 99 }, { id: 2 ** 53, cmd: 99 }])).toBe(false);
		expect(authValidated.enqueue('p', [{ id: 1, cmd: 6 }])).toBe(true);
		expect(authValidated.drain().acks[0]).toMatchObject({ id: 1, state: 6 });
	});
});

describe('smooth.command:2 ingress ownership and command id rule', () => {
	function batchOf(ids) {
		return { op: 'batch', absolute: true, entries: ids.map((id) => ({ id, input: { dx: id } })) };
	}

	it('refuses a batch whose bind target names an entity the sending socket does not own', () => {
		const authority = createSmoothAuthority({ apply: (s, c) => ({ x: s.x + c.dx, y: s.y }) });
		const alice = mockWs();
		const bob = mockWs();
		authority.ensure('alice', alice, { x: 0, y: 0 });
		authority.ensure('bob', bob, { x: 0, y: 0 });
		const handler = smoothCommandV2IngressCodec({ authority });

		// Alice binds bob's key and tries to drive it, including with the largest safe id,
		// which would otherwise raise bob's id watermark and lock bob out.
		expect(handler.route(alice, { key: 'bob' }, batchOf([1, Number.MAX_SAFE_INTEGER]), null, 1, () => {})).toBe(false);
		expect(handler.route(alice, 'bob', batchOf([2]), null, 2, () => {})).toBe(false);
		expect(authority.get('bob').queue).toEqual([]);
		expect(authority.get('bob').lastAcceptedCmdId).toBe(-1);

		// Bob still drives his own entity, and alice still drives hers.
		expect(handler.route(bob, { key: 'bob' }, batchOf([1]), null, 3, () => {})).toBe(true);
		expect(handler.route(alice, 'alice', batchOf([1]), null, 4, () => {})).toBe(true);
		const tick = authority.drain();
		expect(tick.acks.map((a) => [a.key, a.id])).toEqual([['alice', 1], ['bob', 1]]);
	});

	it('enqueue without a socket keeps the trusted server-side behaviour', () => {
		const authority = createSmoothAuthority({ apply: (s, c) => ({ x: s.x + c.dx, y: s.y }) });
		authority.ensure('npc', null, { x: 0, y: 0 });
		expect(authority.enqueue('npc', [{ id: 1, cmd: { dx: 1 } }])).toBe(true);
		expect(authority.enqueue('npc', [{ id: 2, cmd: { dx: 1 } }], mockWs())).toBe(false);
	});

	it('drops a command id that is not above the last accepted id and resets on rebind', () => {
		const applied = [];
		const authority = createSmoothAuthority({ apply: (s, c) => { applied.push(c); return s + c; } });
		const ws1 = mockWs();
		const ws2 = mockWs();
		authority.ensure('p', ws1, 0);
		expect(authority.enqueue('p', [{ id: 5, cmd: 5 }])).toBe(true);
		expect(authority.enqueue('p', [{ id: 5, cmd: 50 }])).toBe(false);
		expect(authority.enqueue('p', [{ id: 4, cmd: 40 }])).toBe(false);
		expect(authority.enqueue('p', [{ id: 6, cmd: 6 }])).toBe(true);
		authority.drain();
		expect(applied).toEqual([5, 6]);
		// A rebind to another socket starts a fresh id stream.
		authority.ensure('p', ws2, 0);
		expect(authority.enqueue('p', [{ id: 1, cmd: 1 }])).toBe(true);
		authority.drain();
		expect(applied).toEqual([5, 6, 1]);
	});
});
