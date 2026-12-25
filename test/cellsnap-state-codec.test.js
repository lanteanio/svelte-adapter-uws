import { describe, it, expect, vi, afterEach } from 'vitest';
import { ByteWriter, parseBinaryFrame } from '../src/runtime/wire.js';
import {
	encodeCell,
	decodeCell,
	unwrapT16,
	createEntityIdRegistry,
	createCellWireCodec,
	CELL_CAPABILITY,
	CELL_SCHEMA_VERSION,
	OP_CELL_XY,
	OP_CELL_REMOVE,
	OP_CELL_BATCH,
	OP_CELL_BINARY,
	OP_CELL_VALUE,
	CELL_BATCH_MAX,
	CELL_MAX_BINARY_BYTES,
	CELL_FLAG_NUMERIC_ID,
	CELL_FLAG_FULL_T
} from '../src/plugins/smooth/cell-codec.js';
import {
	createCellWireCodec as serverCreateCellWireCodec,
	features
} from '../src/plugins/smooth/server.js';

/** Sample 10-byte binary state codec: { __bin: true, x: f32, y: f32, hp: u16 }. */
function encodeUnitBinary(state) {
	if (!state || typeof state !== 'object' || state.__bin !== true) return null;
	const buf = new ArrayBuffer(10);
	const view = new DataView(buf);
	view.setFloat32(0, state.x, false);
	view.setFloat32(4, state.y, false);
	view.setUint16(8, state.hp, false);
	return new Uint8Array(buf);
}

function decodeUnitBinary(bytes) {
	if (bytes.byteLength !== 10) throw new RangeError('bad unit binary payload');
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return {
		__bin: true,
		x: view.getFloat32(0, false),
		y: view.getFloat32(4, false),
		hp: view.getUint16(8, false)
	};
}

describe('cellsnap.protocol:1 constants & unwrapT16 wraparound', () => {
	it('decodes room clocks and recordings from functions and the default codec without a clock hint', async () => {
		const api = await import('svelte-adapter-uws/plugins/smooth');
		const now = 1700000038912;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		try {
			const row = { key: 'p', data: { x: 1, y: 2 } };
			for (const t of [0, 16383, 16384, 100000, now, Number.MAX_SAFE_INTEGER]) {
				clock.mockReturnValue(now);
				const frames = [api.encodeCell, api.createCellWireCodec().encode].flatMap(encode => [
					encode('update', { ...row, t }),
					encode('cell-batch', { entries: [row], t })
				]);
				clock.mockReturnValue(now + 120000);
				for (const frame of frames) expect(api.decodeCell(frame, 1)?.t).toBe(t);
			}
		} finally {
			clock.mockRestore();
		}
	});

	it('requires the matching room clock to decode a short live timestamp', () => {
		const frame = serverCreateCellWireCodec({ fullTimestamp: false }).encode('update', { key: 'p', data: true, t: 100000 });
		expect(frame[1] & CELL_FLAG_FULL_T).toBe(0);
		expect(decodeCell(frame, 1)).toBeNull();
		expect(decodeCell(frame, 1, { refEpochMs: 99980 })?.t).toBe(100000);
	});
	it('unwraps 16-bit relative timestamps across 65535 -> 0 and 0 -> 65535 for real 13-digit epoch ms', () => {
		// 1700000038911 % 65536 === 65535
		const edgeBefore = 1700000038911;
		const edgeAfter = 1700000038912; // % 65536 === 0
		expect(edgeBefore % 65536).toBe(65535);
		expect(edgeAfter % 65536).toBe(0);

		// Forward wraparound: ref is at 65535, packet stamped at 0 (+1 ms)
		expect(unwrapT16(0, edgeBefore)).toBe(edgeAfter);
		expect(unwrapT16(15, edgeBefore)).toBe(edgeBefore + 16);

		// Backward wraparound: ref is at 0, packet stamped at 65535 (-1 ms)
		expect(unwrapT16(65535, edgeAfter)).toBe(edgeBefore);
		expect(unwrapT16(65520, edgeAfter)).toBe(edgeAfter - 16);

		// Exact half-window boundaries (+32767 and -32768 ms)
		expect(unwrapT16((edgeBefore + 32767) % 65536, edgeBefore)).toBe(edgeBefore + 32767);
		expect(unwrapT16((edgeBefore - 32768) % 65536, edgeBefore)).toBe(edgeBefore - 32768);

		// Wire round-trip across wraparound uses 2-byte timestamp instead of 7-byte epoch varint
		const frame = encodeCell('update', { entityId: 7, data: { x: 1.5, y: -2.5 }, t: edgeAfter }, { fullTimestamp: false });
		expect(frame[0]).toBe(OP_CELL_XY);
		expect(frame[1]).toBe(CELL_FLAG_NUMERIC_ID);
		// 1(op) + 1(flags) + 2(t16) + 1(entityId=7) + 8(f32 x,y) = 13 bytes!
		expect(frame.byteLength).toBe(13);
		expect(decodeCell(frame, 1, { refEpochMs: edgeBefore })).toEqual({
			event: 'update',
			data: { key: '7', entityId: 7, data: { x: 1.5, y: -2.5 } },
			t: edgeAfter
		});
	});

	it('supports explicit fullTimestamp varint mode when requested', () => {
		const t = 1700000123456;
		const frame = encodeCell('update', { key: 'p1', data: { x: 2, y: 3 }, t, fullT: true });
		expect(frame[1] & CELL_FLAG_FULL_T).toBe(CELL_FLAG_FULL_T);
		// Decodes exact timestamp regardless of refEpochMs!
		expect(decodeCell(frame, 1, { refEpochMs: 0 })).toEqual({
			event: 'update',
			data: { key: 'p1', data: { x: 2, y: 3 } },
			t
		});
	});

	it('validates unwrapT16 and decodeCell bounds against negative, non-finite, and unsafe timestamps', () => {
		expect(() => unwrapT16(-1, 1000)).toThrow(RangeError);
		expect(() => unwrapT16(65536, 1000)).toThrow(RangeError);
		expect(() => unwrapT16(1.5, 1000)).toThrow(RangeError);
		expect(() => unwrapT16(NaN, 1000)).toThrow(RangeError);
		expect(() => unwrapT16(0, -1)).toThrow(RangeError);
		expect(() => unwrapT16(0, NaN)).toThrow(RangeError);
		expect(() => unwrapT16(0, Infinity)).toThrow(RangeError);
		// Unwrapping backward past epoch 0 throws RangeError
		expect(() => unwrapT16(65535, 0)).toThrow(RangeError);
		// Unwrapping forward past Number.MAX_SAFE_INTEGER throws RangeError
		const maxMod = Number.MAX_SAFE_INTEGER % 65536;
		expect(() => unwrapT16((maxMod + 1) % 65536, Number.MAX_SAFE_INTEGER)).toThrow(RangeError);

		// decodeCell rejects frames whose unwrapped t16 lands below 0 or past MAX_SAFE_INTEGER
		const live = createCellWireCodec({ fullTimestamp: false });
		const frameWrapNeg = live.encode('update', { key: 'k', data: { x: 1, y: 2 }, t: 65535 });
		expect(decodeCell(frameWrapNeg, 1, { refEpochMs: 5 })).toBeNull();

		const frameWrapOver = live.encode('update', { key: 'k', data: { x: 1, y: 2 }, t: 65536 + (maxMod + 1) % 65536 });
		expect(decodeCell(frameWrapOver, 1, { refEpochMs: Number.MAX_SAFE_INTEGER })).toBeNull();

		// Replacing a bad reference with the wall clock can silently change the time.
		for (const badRef of [-500, NaN, Infinity, -Infinity, 1e20]) {
			expect(decodeCell(frameWrapNeg, 1, { refEpochMs: badRef })).toBeNull();
		}
	});
});

describe('cellsnap.protocol:1 numeric entityId registry & single-entity ops', () => {
	it('assigns monotonic numeric entity ids safely including __proto__ keys without reuse on release', () => {
		const reg = createEntityIdRegistry();
		const idA = reg.getOrAssign('player:alpha');
		const idB = reg.getOrAssign('__proto__');
		expect(idA).toBe(0);
		expect(idB).toBe(1);
		expect(reg.getOrAssign('player:alpha')).toBe(0);
		expect(reg.getId('__proto__')).toBe(1);
		expect(reg.getKey(1)).toBe('__proto__');
		expect(reg.size).toBe(2);

		expect(reg.release('player:alpha')).toBe(true);
		expect(reg.release('player:alpha')).toBe(false);
		expect(reg.getId('player:alpha')).toBeUndefined();
		expect(reg.getKey(0)).toBeUndefined();
		expect(reg.size).toBe(1);

		// Monotonic: re-assigning does not reuse id 0
		expect(reg.getOrAssign('player:alpha')).toBe(2);

		reg.clear();
		expect(reg.size).toBe(0);
		expect(reg.getOrAssign('fresh')).toBe(0);

		// Churning many entities keeps O(active) Map size with monotonic non-reuse
		for (let i = 0; i < 2000; i++) {
			const k = 'churn:' + i;
			const id = reg.getOrAssign(k);
			expect(id).toBe(i + 1);
			expect(reg.release(k)).toBe(true);
		}
		expect(reg.size).toBe(1);
		expect(reg.getKey(1000)).toBeUndefined();
	});

	it('encodes non-XY states via OP_CELL_VALUE and raw binary via OP_CELL_BINARY with zero JSON', () => {
		const reg = createEntityIdRegistry();
		const id1 = reg.getOrAssign('hero:1');
		const id2 = reg.getOrAssign('ship:2');
		const t = 1700000005000;

		const stringifySpy = vi.spyOn(JSON, 'stringify');
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			const valState = { x: 12.5, y: 4.25, hp: 80, alive: true, buffs: ['haste', 3] };
			const fVal = encodeCell('update', { entityId: id1, data: valState, t }, { encodeBinary: encodeUnitBinary });
			expect(fVal[0]).toBe(OP_CELL_VALUE);

			const binState = { __bin: true, x: 9.5, y: -3.5, hp: 250 };
			const fBin = encodeCell('update', { entityId: id2, data: binState, t }, { encodeBinary: encodeUnitBinary });
			expect(fBin[0]).toBe(OP_CELL_BINARY);

			const fRem = encodeCell('remove', { entityId: id1 });
			expect(fRem[0]).toBe(OP_CELL_REMOVE);

			const decodeOpts = {
				refEpochMs: t - 50,
				decodeBinary: decodeUnitBinary,
				resolveEntityKey: (id) => reg.getKey(id)
			};
			expect(decodeCell(fVal, 1, decodeOpts)).toEqual({
				event: 'update',
				data: { key: 'hero:1', entityId: id1, data: valState },
				t
			});
			expect(decodeCell(fBin, 1, decodeOpts)).toEqual({
				event: 'update',
				data: { key: 'ship:2', entityId: id2, data: binState },
				t
			});
			expect(decodeCell(fRem, 1, decodeOpts)).toEqual({
				event: 'remove',
				data: { key: 'hero:1', entityId: id1 }
			});

			expect(stringifySpy).not.toHaveBeenCalled();
			expect(parseSpy).not.toHaveBeenCalled();
		} finally {
			stringifySpy.mockRestore();
			parseSpy.mockRestore();
		}
	});
});

describe('cellsnap.protocol:1 OP_CELL_BATCH (mixed entries, zero JSON, OOM hardening)', () => {
	it('packs mixed XY, VALUE, BINARY, and REMOVE entries with numeric ids & string keys in one frame with zero JSON', () => {
		const reg = createEntityIdRegistry();
		const idShip = reg.getOrAssign('ship:9');
		const idOld = reg.getOrAssign('old:3');
		const t = 1700000038912; // exact wraparound tick (t16 === 0)

		const stringifySpy = vi.spyOn(JSON, 'stringify');
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			const payload = encodeCell('cell-batch', {
				t,
				entries: [
					{ key: 'dot:1', data: { x: 1.5, y: 2.5 } },
					{ entityId: idShip, data: { __bin: true, x: 10.5, y: -20.25, hp: 500 } },
					{ key: 'npc:2', data: { x: 3, y: 4, hp: 40, mood: 'alert', tags: [1, 2] } },
					{ entityId: idOld, remove: true },
					{ key: 'gone:5', remove: true }
				]
			}, { encodeBinary: encodeUnitBinary });

			expect(payload).toBeInstanceOf(Uint8Array);
			expect(payload[0]).toBe(OP_CELL_BATCH);

			// Stateless: encoding again produces byte-identical frame for C++ TopicTree fanout
			const payload2 = encodeCell('cell-batch', {
				t,
				entries: [
					{ key: 'dot:1', data: { x: 1.5, y: 2.5 } },
					{ entityId: idShip, data: { __bin: true, x: 10.5, y: -20.25, hp: 500 } },
					{ key: 'npc:2', data: { x: 3, y: 4, hp: 40, mood: 'alert', tags: [1, 2] } },
					{ entityId: idOld, remove: true },
					{ key: 'gone:5', remove: true }
				]
			}, { encodeBinary: encodeUnitBinary });
			expect(Array.from(payload2)).toEqual(Array.from(payload));

			const decoded = decodeCell(payload, 1, {
				refEpochMs: t - 10,
				decodeBinary: decodeUnitBinary,
				resolveEntityKey: (id) => reg.getKey(id)
			});
			expect(decoded).toEqual({
				event: 'cell-batch',
				t,
				data: {
					entries: [
						{ event: 'update', key: 'dot:1', data: { x: 1.5, y: 2.5 } },
						{ event: 'update', key: 'ship:9', entityId: idShip, data: { __bin: true, x: 10.5, y: -20.25, hp: 500 } },
						{ event: 'update', key: 'npc:2', data: { x: 3, y: 4, hp: 40, mood: 'alert', tags: [1, 2] } },
						{ event: 'remove', key: 'old:3', entityId: idOld },
						{ event: 'remove', key: 'gone:5' }
					]
				}
			});

			expect(stringifySpy).not.toHaveBeenCalled();
			expect(parseSpy).not.toHaveBeenCalled();
		} finally {
			stringifySpy.mockRestore();
			parseSpy.mockRestore();
		}
	});

	it('keeps returned frames independent across nested and subsequent cell writes', () => {
		const t = 1700000010000;
		const entries = [
			{ key: 'first', data: { label: 'ready' } },
			{ key: 'second', data: { __bin: true, x: 1, y: 2, hp: 11 } }
		];
		let nested;
		const frame = encodeCell('cell-batch', { t, entries }, {
			encodeBinary(state) {
				if (state.__bin) nested = encodeCell('remove', { key: 'nested' });
				return encodeUnitBinary(state);
			}
		});
		const later = encodeCell('remove', { key: 'x'.repeat(100) });
		expect(frame.buffer.byteLength).toBe(frame.byteLength);
		expect(frame.buffer).not.toBe(later.buffer);
		expect(decodeCell(nested)).toEqual({ event: 'remove', data: { key: 'nested' } });
		expect(decodeCell(frame, 1, { refEpochMs: t, decodeBinary: decodeUnitBinary }).data.entries)
			.toEqual(entries.map(entry => ({ event: 'update', ...entry })));
	});

	it('rolls back only the partial value when a middle entry needs JSON', () => {
		const t = 1700000010000;
		let deep = 1;
		for (let i = 0; i < 70; i++) deep = [deep];
		const entries = [
			{ key: 'a', data: { before: 1 } },
			{ key: 'b', data: { prefix: 'z'.repeat(500), deep } },
			{ key: 'c', data: { after: 2 } }
		];
		const frame = encodeCell('cell-batch', { t, entries });
		expect(decodeCell(frame, 1, { refEpochMs: t }).data.entries)
			.toEqual(entries.map(entry => ({ event: 'update', ...entry })));
	});

	it('matches the UTF-8 writer for short ASCII, wide lengths and mixed keys', () => {
		for (const key of ['a'.repeat(127), 'a'.repeat(128), 'a'.repeat(126) + '\u00e9', '\ufeffkey', 'abc\ud83d\ude80']) {
			const expected = new ByteWriter();
			expected.u8(OP_CELL_REMOVE);
			expected.u8(0);
			expected.str(key);
			const frame = encodeCell('remove', { key });
			expect(frame).toEqual(expected.take());
			expect(decodeCell(frame).data.key).toBe(key);
		}
	});

	it('handles batches and binary states larger than the retained writer', () => {
		const t = 123;
		const entries = Array.from({ length: 6000 }, (_, i) => ({ entityId: i + 1, data: { x: i, y: -1 } }));
		const batch = encodeCell('cell-batch', { t, entries });
		const blob = new Uint8Array(CELL_MAX_BINARY_BYTES).fill(42);
		const frame = encodeCell('update', { key: 'blob', t, data: {} }, { encodeBinary: () => blob });
		blob.fill(0);
		const small = encodeCell('remove', { key: 'end' });
		expect(batch.length).toBeGreaterThan(65536);
		const received = decodeCell(batch).data.entries;
		expect(received).toHaveLength(entries.length);
		expect(received.at(-1)).toMatchObject(entries.at(-1));
		expect(decodeCell(frame, 1, { decodeBinary: bytes => [bytes.length, bytes[0], bytes.at(-1)] }).data.data)
			.toEqual([CELL_MAX_BINARY_BYTES, 42, 42]);
		expect(decodeCell(small).data.key).toBe('end');
	});

	it('also accepts split updates + removes arrays for OP_CELL_BATCH', () => {
		const t = 1700000010000;
		const payload = encodeCell('cell-batch', {
			t,
			updates: [{ entityId: 4, data: { x: 7, y: 8 } }],
			removes: [9, 'legacy:1']
		});
		expect(decodeCell(payload, 1, { refEpochMs: t })).toEqual({
			event: 'cell-batch',
			t,
			data: {
				entries: [
					{ event: 'update', key: '4', entityId: 4, data: { x: 7, y: 8 } },
					{ event: 'remove', key: '9', entityId: 9 },
					{ event: 'remove', key: 'legacy:1' }
				]
			}
		});
	});

	it('hardens against OOM counts, unknown flags, missing decodeBinary, oversized binary, and trailing bytes', () => {
		// Crafted OP_CELL_BATCH claiming CELL_BATCH_MAX + 1 entries with tiny payload
		const wOverCap = new ByteWriter(16);
		wOverCap.u8(OP_CELL_BATCH);
		wOverCap.u8(0);
		wOverCap.u8(0);
		wOverCap.u8(0);
		wOverCap.varint(CELL_BATCH_MAX + 1);
		expect(decodeCell(wOverCap.take(), 1, { refEpochMs: 1000 })).toBeNull();

		// Crafted OP_CELL_BATCH claiming count > remaining / 2 (OOM amplification attempt)
		const wAmplify = new ByteWriter(16);
		wAmplify.u8(OP_CELL_BATCH);
		wAmplify.u8(0);
		wAmplify.u8(0);
		wAmplify.u8(0);
		wAmplify.varint(5000);
		wAmplify.u8(0);
		expect(decodeCell(wAmplify.take(), 1, { refEpochMs: 1000 })).toBeNull();

		// Empty batch rejected on encode and decode
		expect(encodeCell('cell-batch', { t: 1000, entries: [] })).toBeNull();
		const wZero = new ByteWriter(8);
		wZero.u8(OP_CELL_BATCH);
		wZero.u8(0);
		wZero.u8(0);
		wZero.u8(0);
		wZero.varint(0);
		expect(decodeCell(wZero.take(), 1, { refEpochMs: 1000 })).toBeNull();

		// Unknown reserved flag bit rejected
		const valid = encodeCell('update', { key: 'a', data: { x: 1, y: 2 }, t: 1000 });
		const badFlag = new Uint8Array(valid);
		badFlag[1] |= 0x04;
		expect(decodeCell(badFlag, 1, { refEpochMs: 1000 })).toBeNull();

		// Trailing garbage rejected
		const withTrail = new Uint8Array(valid.byteLength + 1);
		withTrail.set(valid, 0);
		withTrail[valid.byteLength] = 0x99;
		expect(decodeCell(withTrail, 1, { refEpochMs: 1000 })).toBeNull();

		// Binary cell frame fails closed when decodeBinary is omitted
		const binFrame = encodeCell('update', { key: 'b', data: { __bin: true, x: 1, y: 2, hp: 5 }, t: 1000 }, { encodeBinary: encodeUnitBinary });
		expect(decodeCell(binFrame, 1, { refEpochMs: 1000 })).toBeNull();

		// Oversized binary state declines on encode
		expect(encodeCell('update', { key: 'b', data: { x: 1 }, t: 1000 }, {
			encodeBinary: () => new Uint8Array(CELL_MAX_BINARY_BYTES + 1)
		})).toBeNull();

	});

	it('tracks cumulative wire-value node budget across OP_CELL_BATCH and falls back to JSON cleanly past MAX_VALUE_NODES', () => {
		const t = 1700000020000;
		const bigA = Array(40000).fill(1);
		const bigB = Array(40000).fill(2);
		const payload = encodeCell('cell-batch', {
			t,
			entries: [
				{ key: 'a', data: bigA },
				{ key: 'b', data: bigB }
			]
		});
		expect(payload).toBeInstanceOf(Uint8Array);
		const decoded = decodeCell(payload, 1, { refEpochMs: t });
		expect(decoded).not.toBeNull();
		expect(decoded.event).toBe('cell-batch');
		expect(decoded.data.entries[0].data.length).toBe(40000);
		expect(decoded.data.entries[1].data.length).toBe(40000);
		expect(decoded.data.entries[0].data[0]).toBe(1);
		expect(decoded.data.entries[1].data[0]).toBe(2);
	});
});

let uWS;
try {
	uWS = (await import('uWebSockets.js')).default;
} catch {
	uWS = null;
}
const describeUWS = uWS ? describe : describe.skip;
const { createTestServer } = uWS ? await import('../src/testing.js') : {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, timeout = 3000, step = 20) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const v = pred();
		if (v) return v;
		if (Date.now() > deadline) throw new Error('until() timed out');
		await sleep(step);
	}
}

let server;
let clients;
const CELL_TOPIC = 'arena:cellv2:1,2';

async function connectClient(url, caps) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const frames = { json: [], binary: [] };
	ws.on('message', (data, isBinary) => {
		if (isBinary) { frames.binary.push(new Uint8Array(data)); return; }
		try {
			const obj = JSON.parse(data.toString());
			if (obj && obj.topic !== undefined && obj.event !== undefined) frames.json.push(obj);
		} catch { /* ignore */ }
	});
	await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
	if (caps) ws.send(JSON.stringify({ type: 'hello', caps }));
	ws.send(JSON.stringify({ type: 'subscribe', topic: CELL_TOPIC }));
	await sleep(60);
	clients.push(ws);
	return { ws, frames };
}

describeUWS('cellsnap.protocol:1 shared: true native cohort fan-out', () => {
	clients = [];
	afterEach(async () => {
		for (const ws of clients) { try { ws.close(); } catch { /* already closed */ } }
		clients = [];
		await server?.close();
		server = null;
	});

	it('fans a batched OP_CELL_BATCH out as one shared 0x03 frame to binary clients and JSON to legacy clients', async () => {
		server = await createTestServer({});
		const binA = await connectClient(server.wsUrl, [CELL_CAPABILITY]);
		const binB = await connectClient(server.wsUrl, [CELL_CAPABILITY]);
		const json = await connectClient(server.wsUrl, []);

		const codecV2 = createCellWireCodec({ encodeBinary: encodeUnitBinary });
		const t = Date.now();
		server.platform.publishWire(CELL_TOPIC, 'cell-batch', {
			t,
			entries: [
				{ entityId: 1, data: { x: 10.5, y: -4.25 } },
				{ entityId: 2, data: { __bin: true, x: 5.5, y: 6.5, hp: 99 } },
				{ entityId: 3, remove: true }
			]
		}, codecV2);

		await until(() => binA.frames.binary.length >= 1 && binB.frames.binary.length >= 1 && json.frames.json.length >= 1);

		// Both binary subscribers received byte-identical shared 0x03 frames
		expect(Array.from(binA.frames.binary[0])).toEqual(Array.from(binB.frames.binary[0]));
		const parsed = parseBinaryFrame(binA.frames.binary[0]);
		expect(parsed.schemaVersion).toBe(CELL_SCHEMA_VERSION);
		expect(decodeCell(parsed.payload, parsed.schemaVersion, { refEpochMs: t, decodeBinary: decodeUnitBinary })).toEqual({
			event: 'cell-batch',
			t,
			data: {
				entries: [
					{ event: 'update', key: '1', entityId: 1, data: { x: 10.5, y: -4.25 } },
					{ event: 'update', key: '2', entityId: 2, data: { __bin: true, x: 5.5, y: 6.5, hp: 99 } },
					{ event: 'remove', key: '3', entityId: 3 }
				]
			}
		});

		// JSON cohort received JSON envelope with matching seq
		expect(json.frames.binary.length).toBe(0);
		expect(json.frames.json[0].event).toBe('cell-batch');
		expect(json.frames.json[0].seq).toBe(parsed.seq);
	});
});

it('preserves serializers and boxed values in single and mixed cell updates', () => {
	const xy = Object.assign(Object.create({ toJSON: () => 'position' }), { x: 1, y: 2 });
	const data = { dt: new Date(1000), list: [{ a: 1, toJSON: key => 'item-' + key }], n: Object(7) };
	const values = [data, xy, { x: 3, y: 4 }, { toJSON: key => 'value-' + key }, Object.assign(Object(1), { x: 1, y: 2 })];
	const entries = values.map((value, i) => ({ key: String(i), data: value }));
	const expected = JSON.parse(JSON.stringify(entries));
	for (const [i, entry] of entries.entries()) {
		const frame = encodeCell('update', { ...entry, t: 17 });
		expect(decodeCell(frame).data).toEqual(expected[i]);
	}
	const frame = encodeCell('cell-batch', { t: 17, entries: [entries[0], { key: 'old', remove: true }, ...entries.slice(1)] });
	expect(decodeCell(frame).data.entries).toEqual([
		{ event: 'update', ...expected[0] }, { event: 'remove', key: 'old' },
		...expected.slice(1).map(entry => ({ event: 'update', ...entry }))
	]);
});

it('declines nested BigInt in single and batched cell states instead of silently sending null', () => {
	const entry = { key: 'p', data: { fields: [1, { value: 1n }] } };
	expect(encodeCell('update', { ...entry, t: 10 })).toBeNull();
	expect(encodeCell('cell-batch', { entries: [entry], t: 10 })).toBeNull();
});

it.each(['update', 'cell-batch'])('rejects trailing data before dispatching the final %s binary value', event => {
	const entry = { key: 'id', data: true };
	const data = event === 'update' ? { ...entry, t: 1 } : { t: 1, entries: [entry] };
	const frame = encodeCell(event, data, { encodeBinary: () => Uint8Array.of(1) });
	let reads = 0;
	const decodeBinary = bytes => { reads++; return bytes[0]; };
	expect(decodeCell(Uint8Array.of(...frame, 0), 1, { decodeBinary })).toBeNull();
	expect(reads).toBe(0);
	expect(decodeCell(frame, 1, { decodeBinary })).not.toBeNull();
	expect(reads).toBe(1);
});

it('can force a full stamp on one frame of a compact stream', () => {
	const t = 1700000123456;
	const frame = encodeCell('update', { key: 'p1', data: { x: 2, y: 3 }, t, fullT: true }, { fullTimestamp: false });
	expect(frame[1] & CELL_FLAG_FULL_T).toBe(CELL_FLAG_FULL_T);
	// Decodes exact timestamp regardless of refEpochMs!
	expect(decodeCell(frame, 1, { refEpochMs: 0 })).toEqual({
		event: 'update',
		data: { key: 'p1', data: { x: 2, y: 3 } },
		t
	});
});
