// Regression tests for binary wire bounds, collection count caps, concurrent
// resume limits, and subscribe-batch control-egress early exits.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import WebSocket from 'ws';
import {
	ByteWriter,
	ByteReader,
	buildBinaryFrame,
	buildBinaryGenerationFrame,
	parseBinaryFrame,
	WIRE_BINARY_TAG,
	WIRE_BINARY_GENERATION_TAG
} from '../src/runtime/wire.js';
import { BitWriter } from '../src/runtime/wire-bits.js';
import { createStreamSlot, writeStreamValue } from '../src/runtime/wire-stream.js';
import {
	encodeCursor,
	decodeCursor,
	CursorEncodeDict,
	CursorStreamEncodeDict,
	CursorDecodeDict,
	CURSOR_SCHEMA_VERSION,
	CURSOR_SCHEMA_VERSION_DICT,
	CURSOR_SCHEMA_VERSION_STREAM
} from '../src/plugins/cursor/codec.js';
import {
	encodeSmooth,
	decodeSmooth,
	SmoothEncodeDict,
	SmoothDecodeDict
} from '../src/plugins/smooth/codec.js';
import {
	encodePresence,
	decodePresence,
	PRESENCE_SCHEMA_VERSION
} from '../src/plugins/presence/codec.js';
import {
	MAX_PENDING_RESUMES_PER_CONNECTION,
	MAX_PENDING_SUBSCRIBES_PER_CONNECTION
} from '../src/runtime/utils/caps.js';
import {
	CONNECTION_SLOTS,
	WS_CONTROL_BUDGET,
	WS_PENDING_RESUMES,
	WS_PENDING_SUBSCRIBES,
	WS_SUBSCRIPTIONS,
	beginPendingSubscribe,
	pendingSubscribeTotal
} from '../src/runtime/utils/ws-symbols.js';
import { exceedsPendingResumeCap } from '../src/runtime/utils/subscribe-policy.js';
import { createByteBudget, CONTROL_FLOOD_CLOSE_CODE } from '../src/runtime/utils/byte-budget.js';
import { createTestServer } from '../src/testing.js';
import uwsVitePlugin from '../src/vite.js';
import { hasUWS } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(predicate, timeoutMs = 10_000, stepMs = 15) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

describe('varint canonical bounds and overflow protection', () => {
	it('decodes canonical single-byte, multi-byte, and MAX_SAFE_INTEGER varints', () => {
		expect(new ByteReader(Uint8Array.of(0x00)).varint()).toBe(0);
		expect(new ByteReader(Uint8Array.of(0x7f)).varint()).toBe(127);
		expect(new ByteReader(Uint8Array.of(0x80, 0x01)).varint()).toBe(128);
		expect(
			new ByteReader(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f)).varint()
		).toBe(Number.MAX_SAFE_INTEGER);

		const w = new ByteWriter();
		w.varint(Number.MAX_SAFE_INTEGER);
		const bytes = w.take();
		expect([...bytes]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f]);
		expect(new ByteReader(bytes).varint()).toBe(Number.MAX_SAFE_INTEGER);
	});

	it('rejects 147+ continuation bytes ending in 0x00 instead of overflowing mul to NaN', () => {
		const nanBypass = new Uint8Array(148);
		nanBypass.fill(0x80, 0, 147);
		nanBypass[147] = 0x00;
		expect(() => new ByteReader(nanBypass).varint()).toThrow(RangeError);

		// Also reject longer continuation chains terminating in 0x01.
		const longChain = new Uint8Array(201);
		longChain.fill(0x80, 0, 200);
		longChain[200] = 0x01;
		expect(() => new ByteReader(longChain).varint()).toThrow(RangeError);
	});

	it('rejects 9-byte varints and 8-byte varints exceeding MAX_SAFE_INTEGER', () => {
		// 9-byte encoding (8th byte has continuation bit set).
		const nineBytes = Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01);
		expect(() => new ByteReader(nineBytes).varint()).toThrow(RangeError);

		// 2^53: 8th byte is 0x10 (> 0x0f).
		const twoPow53 = Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10);
		expect(() => new ByteReader(twoPow53).varint()).toThrow(RangeError);

		// 8th byte 0x7f.
		const highEighth = Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f);
		expect(() => new ByteReader(highEighth).varint()).toThrow(RangeError);
	});

	it('rejects non-canonical overlong varint encodings', () => {
		const overlongs = [
			Uint8Array.of(0x80, 0x00),
			Uint8Array.of(0x81, 0x00),
			Uint8Array.of(0x80, 0x80, 0x00),
			Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00)
		];
		for (const buf of overlongs) {
			expect(() => new ByteReader(buf).varint()).toThrow(RangeError);
		}
	});

	it('parseBinaryFrame drops frames with overlong or overflowing varint headers', () => {
		const overlongTopic = Uint8Array.of(WIRE_BINARY_TAG, 1, 0x81, 0x00, 0x01, 0xaa);
		expect(parseBinaryFrame(overlongTopic)).toBeNull();

		const overflowSeq = Uint8Array.of(
			WIRE_BINARY_TAG, 1, 0x01,
			0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10,
			0xaa
		);
		expect(parseBinaryFrame(overflowSeq)).toBeNull();

		const overlongEpoch = Uint8Array.of(
			WIRE_BINARY_GENERATION_TAG, 1, 0x01, 0x01, 0x81, 0x00, 0xaa
		);
		expect(parseBinaryFrame(overlongEpoch)).toBeNull();

		// Valid canonical frames continue to parse.
		expect(parseBinaryFrame(buildBinaryFrame(1, 7, 123, Uint8Array.of(1)))).not.toBeNull();
		expect(parseBinaryFrame(buildBinaryGenerationFrame(1, 7, 123, 5, Uint8Array.of(1)))).not.toBeNull();
	});

	it('ByteWriter.varint rejects negative, non-integer, non-finite, and unsafe values', () => {
		const bad = [-1, -100, 0.5, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 2 ** 60];
		for (const v of bad) {
			const w = new ByteWriter();
			expect(() => w.varint(v), String(v)).toThrow(RangeError);
		}
	});
});

describe('codec collection count bounds', () => {
	it('cursor codec rejects streamed OP_BULK counts above 65,536 even under 1 MiB payloads', () => {
		// Every entry names the same cursor, so the frame stays valid at any count.
		const streamedBulk = (count) => {
			const w = new ByteWriter(count * 2);
			w.u8(2); // OP_BULK
			w.varint(1000); // delta stamp
			w.varint(count);
			w.varint(0); // assign id 0
			w.varint(0);
			w.str('k');
			for (let i = 1; i < count; i++) w.varint(2); // reference id 0
			const bw = new BitWriter();
			const x = createStreamSlot();
			const y = createStreamSlot();
			for (let i = 0; i < count; i++) {
				writeStreamValue(bw, x, 1);
				writeStreamValue(bw, y, 2);
			}
			w.bytes(bw.finish());
			return w.take();
		};
		const atCap = decodeCursor(streamedBulk(65536), new CursorDecodeDict(), CURSOR_SCHEMA_VERSION_STREAM);
		expect(atCap?.data).toHaveLength(65536);
		expect(atCap.data[65535]).toEqual({ key: 'k', data: { x: 1, y: 2 } });

		const dict = new CursorDecodeDict();
		const frame = streamedBulk(65537);
		expect(frame.length).toBeLessThan(1 << 20);
		expect(decodeCursor(frame, dict, CURSOR_SCHEMA_VERSION_STREAM)).toBeNull();
		expect(dict.byId.size).toBe(0);
		expect(dict.lastT).toBe(-1);
	});

	it('cursor codec rejects raw OP_BULK and OP_CATALOG counts above 65,536', () => {
		const raw = (op, count, writeEntry) => {
			const w = new ByteWriter(count * 10);
			w.u8(op);
			w.varint(count);
			for (let i = 0; i < count; i++) writeEntry(w);
			return w.take();
		};
		const bulkEntry = (w) => {
			w.str('');
			w.f32(1);
			w.f32(2);
		};
		const catalogEntry = (w) => {
			w.str('');
			w.str('0');
		};
		expect(decodeCursor(raw(2, 65536, bulkEntry), undefined, CURSOR_SCHEMA_VERSION)?.data).toHaveLength(65536);
		expect(decodeCursor(raw(5, 65536, catalogEntry), undefined, CURSOR_SCHEMA_VERSION)?.data).toHaveLength(65536);
		expect(decodeCursor(raw(2, 65537, bulkEntry), undefined, CURSOR_SCHEMA_VERSION)).toBeNull();
		expect(decodeCursor(raw(5, 65537, catalogEntry), undefined, CURSOR_SCHEMA_VERSION)).toBeNull();
	});

	it('encodeCursor returns null and leaves encoder dicts unmutated when bulk or catalog exceeds 65,536 entries', () => {
		const oversizedBulk = new Array(65537);
		oversizedBulk.fill({ key: 'k0', data: { x: 1, y: 2 } });
		const oversizedCatalog = new Array(65537);
		oversizedCatalog.fill({ key: 'k0', user: { name: 'a' } });

		const streamEnc = new CursorStreamEncodeDict(() => 1000);
		expect(encodeCursor('bulk', oversizedBulk, streamEnc)).toBeNull();
		expect(streamEnc.byKey.size).toBe(0);
		expect(streamEnc.nextId).toBe(0);
		expect(streamEnc.lastT).toBe(-1);
		expect(streamEnc.slots.size).toBe(0);

		const dictEnc = new CursorEncodeDict();
		expect(encodeCursor('catalog', oversizedCatalog, dictEnc)).toBeNull();
		expect(dictEnc.byKey.size).toBe(0);
		expect(dictEnc.nextId).toBe(0);

		// Plain (non-dict) v1 encoder also falls back to JSON past 65,536.
		expect(encodeCursor('bulk', oversizedBulk)).toBeNull();
		expect(encodeCursor('catalog', oversizedCatalog)).toBeNull();

		// Subsequent normal frames still decode cleanly against a fresh decoder dict
		// (no dictionary or stamp desync after fallback).
		const streamDec = new CursorDecodeDict();
		const nextFrame = encodeCursor('update', { key: 'k1', data: { x: 10, y: 20 } }, streamEnc);
		expect(nextFrame).not.toBeNull();
		expect(decodeCursor(nextFrame, streamDec, CURSOR_SCHEMA_VERSION_STREAM)).toEqual({
			event: 'update',
			data: { key: 'k1', data: { x: 10, y: 20 } },
			t: 1000
		});
	});

	it('smooth codec rejects OP_UPDATE_BATCH counts exceeding remaining bytes / 2 before allocation', () => {
		const dec = new SmoothDecodeDict();
		const readByte = vi.spyOn(ByteReader.prototype, 'u8');
		try {
			// Claim 65,536 entries (within UPDATE_BATCH_MAX) in a 5-byte payload.
			const w = new ByteWriter(16);
			w.u8(7); // OP_UPDATE_BATCH
			w.varint(0); // stamp
			w.varint(65536);
			expect(decodeSmooth(w.take(), dec)).toBeNull();

			// Claim 10 entries with only 19 trailing bytes (needs >= 20).
			const w2 = new ByteWriter(32);
			w2.u8(7); // OP_UPDATE_BATCH
			w2.varint(0);
			w2.varint(10);
			w2.bytes(new Uint8Array(19));
			expect(decodeSmooth(w2.take(), dec)).toBeNull();
			// Only the two opcodes were read: no entry was.
			expect(readByte).toHaveBeenCalledTimes(2);
		} finally {
			readByte.mockRestore();
		}
		expect(dec.lastT).toBe(-1);

		// Valid batch still round-trips cleanly.
		const enc = new SmoothEncodeDict(() => 1000);
		const dec2 = new SmoothDecodeDict();
		const valid = encodeSmooth('update-batch', { updates: [{ key: 'e1', data: { x: 1, y: 2 } }] }, enc);
		expect(valid).not.toBeNull();
		expect(decodeSmooth(valid, dec2)).toEqual({
			event: 'update-batch',
			data: { updates: [{ key: 'e1', data: { x: 1, y: 2 } }] },
			t: 1000
		});
	});

	it('smooth codec rejects OP_UPDATE_BATCH counts above 65,536', () => {
		// Every entry removes the same key, so the frame stays valid at any count.
		const removals = (count) => {
			const w = new ByteWriter(count * 5);
			w.u8(7); // OP_UPDATE_BATCH
			w.varint(0); // stamp
			w.varint(count);
			const entry = Uint8Array.of(4, 0, 0, 1, 0x6b); // OP_REMOVE, assign id 0, 'k'
			for (let i = 0; i < count; i++) w.bytes(entry);
			return w.take();
		};
		expect(decodeSmooth(removals(65536), new SmoothDecodeDict())?.data.updates).toHaveLength(65536);
		expect(decodeSmooth(removals(65537), new SmoothDecodeDict())).toBeNull();
	});

	it('smooth codec rejects an empty OP_UPDATE_BATCH without advancing the stamp', () => {
		const dec = new SmoothDecodeDict();
		expect(decodeSmooth(Uint8Array.of(7, 0x87, 0x05, 0), dec)).toBeNull(); // stamp 647, count 0
		expect(dec.lastT).toBe(-1);
	});

	it('presence codec rejects roster counts exceeding remaining bytes / 3 before looping', () => {
		const readString = vi.spyOn(ByteReader.prototype, 'str');
		try {
			// OP_STATE claiming 50,000 entries with 0 remaining bytes.
			const ws = new ByteWriter(16);
			ws.u8(1); // OP_STATE
			ws.varint(50000);
			expect(decodePresence(ws.take(), null, PRESENCE_SCHEMA_VERSION)).toBeNull();

			// OP_HEARTBEAT claiming 10 entries with only 29 trailing bytes (needs >= 30).
			const wh = new ByteWriter(64);
			wh.u8(3); // OP_HEARTBEAT
			wh.varint(10);
			wh.bytes(new Uint8Array(29));
			expect(decodePresence(wh.take(), null, PRESENCE_SCHEMA_VERSION)).toBeNull();

			// OP_DIFF with valid empty joins and oversized leaves count.
			const wd = new ByteWriter(16);
			wd.u8(2); // OP_DIFF
			wd.varint(0); // joins = 0
			wd.varint(1000); // leaves = 1000 with 0 bytes left
			expect(decodePresence(wd.take(), null, PRESENCE_SCHEMA_VERSION)).toBeNull();
			expect(readString).not.toHaveBeenCalled();
		} finally {
			readString.mockRestore();
		}

		// Minimal 3-byte-per-entry valid roster ({ '': 0 }) still round-trips.
		const minimal = encodePresence('state', { '': 0 });
		expect(minimal).not.toBeNull();
		expect(decodePresence(minimal, null, PRESENCE_SCHEMA_VERSION)).toEqual({
			event: 'state',
			data: { '': 0 }
		});
	});
});

describe('pending resume cap policy and connection slot registration', () => {
	it('exceedsPendingResumeCap admits below cap, refuses at cap, and fails closed on invalid inputs', () => {
		expect(MAX_PENDING_RESUMES_PER_CONNECTION).toBe(256);
		expect(exceedsPendingResumeCap({ pending: 0, max: 256 })).toBe(false);
		expect(exceedsPendingResumeCap({ pending: 255, max: 256 })).toBe(false);
		expect(exceedsPendingResumeCap({ pending: 256, max: 256 })).toBe(true);
		expect(exceedsPendingResumeCap({ pending: 300, max: 256 })).toBe(true);
		expect(exceedsPendingResumeCap({ pending: 0, max: undefined })).toBe(true);
		expect(exceedsPendingResumeCap({ pending: 0, max: NaN })).toBe(true);
		expect(exceedsPendingResumeCap({ pending: undefined, max: 256 })).toBe(true);
		expect(exceedsPendingResumeCap({ pending: NaN, max: 256 })).toBe(true);
		expect(exceedsPendingResumeCap({ pending: -1, max: 256 })).toBe(true);
	});

	it('registers WS_PENDING_RESUMES in CONNECTION_SLOTS', () => {
		expect(CONNECTION_SLOTS).toContain(WS_PENDING_RESUMES);
	});
});

describeUWS('concurrent resume cap and subscribe-batch CONTROL_GONE exit (createTestServer)', () => {
	/** @type {Array<{ close(): Promise<void> | void }>} */
	const servers = [];
	/** @type {WebSocket[]} */
	const clients = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const ws of clients.splice(0)) {
			try { ws.terminate(); } catch { /* gone */ }
		}
		await sleep(20);
		for (const s of servers.splice(0)) {
			try { await s.close(); } catch { /* closed */ }
		}
		await sleep(20);
	});

	async function openClient(url) {
		const ws = new WebSocket(url);
		clients.push(ws);
		const state = { frames: [], closeCode: null, closeReason: '' };
		ws.on('message', (data, isBinary) => {
			if (isBinary) return;
			try { state.frames.push(JSON.parse(data.toString())); } catch { /* ignore */ }
		});
		ws.on('close', (code, reason) => {
			state.closeCode = code;
			state.closeReason = reason.toString();
		});
		await new Promise((resolve, reject) => {
			ws.on('open', resolve);
			ws.on('error', reject);
		});
		return { ws, state };
	}

	it('closes with 1013 Too many concurrent resumes past 256 in-flight resumes without invoking the 257th hook', async () => {
		/** @type {Array<() => void>} */
		const resolvers = [];
		let hookCalls = 0;

		const server = await createTestServer({
			handler: {
				resume() {
					hookCalls++;
					return new Promise((resolve) => { resolvers.push(resolve); });
				}
			}
		});
		servers.push(server);

		const { ws, state } = await openClient(server.wsUrl);
		const resumeMsg = JSON.stringify({ type: 'resume', sessionId: 'sess-1', lastSeenSeqs: { room: 1 } });

		for (let i = 0; i < MAX_PENDING_RESUMES_PER_CONNECTION; i++) {
			ws.send(resumeMsg);
		}
		expect(await waitUntil(() => hookCalls === MAX_PENDING_RESUMES_PER_CONNECTION)).toBe(true);
		expect(state.closeCode).toBeNull();

		// 257th concurrent resume exceeds the cap -> close 1013, hook not called.
		ws.send(resumeMsg);
		expect(await waitUntil(() => state.closeCode !== null)).toBe(true);
		expect(state.closeCode).toBe(1013);
		expect(state.closeReason).toBe('Too many concurrent resumes');
		expect(hookCalls).toBe(MAX_PENDING_RESUMES_PER_CONNECTION);

		// Clean up parked promises.
		for (const r of resolvers) r();
	});

	it('frees resume slots on completion and synchronous throw so subsequent resumes succeed', async () => {
		/** @type {Array<() => void>} */
		const resolvers = [];
		let mode = 'park';
		let hookCalls = 0;

		const server = await createTestServer({
			handler: {
				resume() {
					hookCalls++;
					if (mode === 'throw') throw new Error('sync resume failure');
					return new Promise((resolve) => { resolvers.push(resolve); });
				}
			}
		});
		servers.push(server);

		const { ws, state } = await openClient(server.wsUrl);
		const resumeMsg = JSON.stringify({ type: 'resume', sessionId: 'sess-2', lastSeenSeqs: { room: 1 } });

		// Fill all 256 slots.
		for (let i = 0; i < MAX_PENDING_RESUMES_PER_CONNECTION; i++) ws.send(resumeMsg);
		expect(await waitUntil(() => hookCalls === MAX_PENDING_RESUMES_PER_CONNECTION)).toBe(true);

		// Release 1 slot -> 257th resume is admitted and connection stays open.
		resolvers.shift()();
		expect(await waitUntil(() => state.frames.filter((f) => f.type === 'resumed').length === 1)).toBe(true);

		ws.send(resumeMsg);
		expect(await waitUntil(() => hookCalls === MAX_PENDING_RESUMES_PER_CONNECTION + 1)).toBe(true);
		expect(state.closeCode).toBeNull();

		// Release all remaining parked resumes.
		while (resolvers.length > 0) resolvers.shift()();
		expect(await waitUntil(() => state.frames.filter((f) => f.type === 'resumed').length === MAX_PENDING_RESUMES_PER_CONNECTION + 1)).toBe(true);

		// Synchronous throws must decrement in finally: >256 sequential throwing resumes stay open.
		vi.spyOn(console, 'error').mockImplementation(() => {});
		mode = 'throw';
		for (let i = 0; i < MAX_PENDING_RESUMES_PER_CONNECTION + 5; i++) {
			ws.send(resumeMsg);
		}
		const target = MAX_PENDING_RESUMES_PER_CONNECTION * 2 + 6;
		expect(await waitUntil(() => hookCalls === target)).toBe(true);
		expect(state.closeCode).toBeNull();
		const serverWs = [...server.wsConnections][0];
		expect(serverWs.getUserData()[WS_PENDING_RESUMES]).toBe(0);
	});

	it('exits subscribe-batch overflow denial loop on CONTROL_GONE without running hooks or leaking pending tokens', async () => {
		let subscribeBatchCalls = 0;
		let subscribeCalls = 0;
		let resumeCalls = 0;

		const server = await createTestServer({
			handler: {
				subscribeBatch() { subscribeBatchCalls++; return {}; },
				subscribe() { subscribeCalls++; return true; },
				resume() { resumeCalls++; }
			}
		});
		servers.push(server);

		const { ws, state } = await openClient(server.wsUrl);
		expect(await waitUntil(() => server.wsConnections.size === 1)).toBe(true);
		const serverWs = [...server.wsConnections][0];
		const ud = serverWs.getUserData();
		// Allow ~2 denial frames before cutting the connection with 4429.
		ud[WS_CONTROL_BUDGET] = createByteBudget(200, 60_000, () => 0);

		const topics = Array.from({ length: 300 }, (_, i) => `t${i}`);
		ws.send(JSON.stringify({ type: 'subscribe-batch', topics, ref: 'r1', recover: { t0: { offset: 0 } } }));

		expect(await waitUntil(() => state.closeCode !== null)).toBe(true);
		expect(state.closeCode).toBe(CONTROL_FLOOD_CLOSE_CODE);
		expect(subscribeBatchCalls).toBe(0);
		expect(subscribeCalls).toBe(0);
		expect(resumeCalls).toBe(0);
		expect(state.frames.filter((f) => f.type === 'subscribe-denied').length).toBeLessThan(10);
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('exits subscribe-batch Pass-1 invalid-topic and headroom denial loops on CONTROL_GONE before hooks', async () => {
		let subscribeBatchCalls = 0;

		const server = await createTestServer({
			handler: {
				subscribeBatch() { subscribeBatchCalls++; return {}; }
			}
		});
		servers.push(server);

		// Pass-1 invalid-topic loop early exit.
		const c1 = await openClient(server.wsUrl);
		expect(await waitUntil(() => server.wsConnections.size === 1)).toBe(true);
		const ud1 = [...server.wsConnections][0].getUserData();
		ud1[WS_CONTROL_BUDGET] = createByteBudget(180, 60_000, () => 0);
		const invalidThenValid = [...Array(20).fill(''), 'good-1', 'good-2'];
		c1.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: invalidThenValid, ref: 'p1' }));
		expect(await waitUntil(() => c1.state.closeCode !== null)).toBe(true);
		expect(c1.state.closeCode).toBe(CONTROL_FLOOD_CLOSE_CODE);
		expect(subscribeBatchCalls).toBe(0);
		expect(c1.state.frames.filter((f) => f.type === 'subscribe-denied').length).toBeLessThan(10);
		expect(pendingSubscribeTotal(ud1)).toBe(0);

		// Headroom denial loop early exit.
		const c2 = await openClient(server.wsUrl);
		expect(await waitUntil(() => server.wsConnections.size === 1)).toBe(true);
		const ud2 = [...server.wsConnections][0].getUserData();
		for (let i = 0; i < MAX_PENDING_SUBSCRIBES_PER_CONNECTION - 2; i++) {
			beginPendingSubscribe(ud2, `pre-${i}`);
		}
		const beforeTotal = pendingSubscribeTotal(ud2);
		ud2[WS_CONTROL_BUDGET] = createByteBudget(180, 60_000, () => 0);
		const batch = Array.from({ length: 20 }, (_, i) => `hr-${i}`);
		c2.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: batch, ref: 'hr' }));
		expect(await waitUntil(() => c2.state.closeCode !== null)).toBe(true);
		expect(c2.state.closeCode).toBe(CONTROL_FLOOD_CLOSE_CODE);
		expect(subscribeBatchCalls).toBe(0);
		expect(pendingSubscribeTotal(ud2)).toBe(beforeTotal);
	});

	it('stops sending on CONTROL_GONE in subscribe-batch landing loop while settling every pending subscribe', async () => {
		/** @type {((val: Record<string, boolean>) => void) | null} */
		let releaseBatch = null;
		const server = await createTestServer({
			handler: {
				subscribeBatch() {
					return new Promise((resolve) => { releaseBatch = resolve; });
				}
			}
		});
		servers.push(server);

		const { ws, state } = await openClient(server.wsUrl);
		expect(await waitUntil(() => server.wsConnections.size === 1)).toBe(true);
		const ud = [...server.wsConnections][0].getUserData();

		const topics = Array.from({ length: 40 }, (_, i) => `land-${i}`);
		ws.send(JSON.stringify({ type: 'subscribe-batch', topics, ref: 'land' }));
		expect(await waitUntil(() => releaseBatch !== null)).toBe(true);
		expect(pendingSubscribeTotal(ud)).toBe(40);

		// Constrain the budget while the batch is parked so the landing loop hits
		// CONTROL_GONE after only a couple of frames.
		ud[WS_CONTROL_BUDGET] = createByteBudget(200, 60_000, () => 0);
		/** @type {Record<string, boolean>} */
		const verdict = {};
		for (let i = 0; i < 20; i++) verdict[topics[i]] = false; // denied
		releaseBatch(verdict);

		expect(await waitUntil(() => state.closeCode !== null)).toBe(true);
		expect(state.closeCode).toBe(CONTROL_FLOOD_CLOSE_CODE);
		expect(await waitUntil(() => pendingSubscribeTotal(ud) === 0)).toBe(true);
		expect(ud[WS_PENDING_SUBSCRIBES].size).toBe(0);
		const ackOrDenyCount = state.frames.filter(
			(f) => f.type === 'subscribed' || f.type === 'subscribe-denied'
		).length;
		expect(ackOrDenyCount).toBeLessThan(10);
	});

	it.each([true, false])('settles every pending batch topic after teardown or a failed subscribe (closed during hook: %s)', async (closed) => {
		/** @type {((val: Record<string, boolean>) => void) | null} */
		let releaseBatch = null;
		const server = await createTestServer({
			handler: {
				subscribeBatch() {
					return new Promise((resolve) => { releaseBatch = resolve; });
				}
			}
		});
		servers.push(server);

		const { ws } = await openClient(server.wsUrl);
		expect(await waitUntil(() => server.wsConnections.size === 1)).toBe(true);
		const socket = [...server.wsConnections][0];
		const ud = socket.getUserData();

		const topics = Array.from({ length: 40 }, (_, i) => `closed-${i}`);
		ws.send(JSON.stringify({ type: 'subscribe-batch', topics, ref: 'cl' }));
		expect(await waitUntil(() => releaseBatch !== null)).toBe(true);
		expect(pendingSubscribeTotal(ud)).toBe(40);

		// A closed socket is detected before landing. If the socket still
		// looks open but subscribe throws, only the first call reaches it.
		const subscribe = vi.fn(() => { throw new Error('subscribe unavailable'); });
		socket.subscribe = subscribe;
		if (closed) {
			ws.terminate();
			expect(await waitUntil(() => server.wsConnections.size === 0)).toBe(true);
		}

		const abortsBefore = server.platform.closedWsAborts;
		releaseBatch({});
		await new Promise((resolve) => setImmediate(resolve));
		expect(await waitUntil(() => pendingSubscribeTotal(ud) === 0)).toBe(true);
		expect(ud[WS_PENDING_SUBSCRIBES].size).toBe(0);
		expect(ud[WS_SUBSCRIPTIONS].size).toBe(0);
		expect(subscribe).toHaveBeenCalledTimes(closed ? 0 : 1);
		expect(server.platform.closedWsAborts - abortsBefore).toBe(closed ? 0 : 1);
		if (!closed) ws.terminate();
	});
});

describe('concurrent resume cap and subscribe-batch CONTROL_GONE exit (vite dev plugin)', () => {
	/** @type {import('node:http').Server[]} */
	const httpServers = [];
	/** @type {WebSocket[]} */
	const clients = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const ws of clients.splice(0)) {
			try { ws.terminate(); } catch { /* gone */ }
		}
		await sleep(20);
		for (const s of httpServers.splice(0)) {
			await new Promise((resolve) => s.close(() => resolve(undefined)));
		}
		await sleep(20);
	});

	async function startDev(handler) {
		const httpServer = createServer((_req, res) => { res.statusCode = 404; res.end(); });
		httpServers.push(httpServer);
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		const port = /** @type {any} */ (httpServer.address()).port;
		const plugin = uwsVitePlugin({ allowedOrigins: '*', handler: '/virtual-dos-bounds-handler' });
		await plugin.configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), server: {}, logger: { warn() {}, info() {}, error() {} } },
			async ssrLoadModule() { return { default: handler, ...handler }; }
		});
		return `ws://127.0.0.1:${port}/ws`;
	}

	async function openDevClient(url) {
		const ws = new WebSocket(url);
		clients.push(ws);
		const state = { frames: [], closeCode: null, closeReason: '' };
		ws.on('message', (data, isBinary) => {
			if (isBinary) return;
			try { state.frames.push(JSON.parse(data.toString())); } catch { /* ignore */ }
		});
		ws.on('close', (code, reason) => {
			state.closeCode = code;
			state.closeReason = reason.toString();
		});
		await new Promise((resolve, reject) => {
			ws.on('open', resolve);
			ws.on('error', reject);
		});
		return { ws, state };
	}

	it('closes with 1013 Too many concurrent resumes past 256 in-flight resumes on dev surface', async () => {
		/** @type {Array<() => void>} */
		const resolvers = [];
		let hookCalls = 0;
		const url = await startDev({
			resume() {
				hookCalls++;
				return new Promise((resolve) => { resolvers.push(resolve); });
			}
		});

		const { ws, state } = await openDevClient(url);
		const resumeMsg = JSON.stringify({ type: 'resume', sessionId: 'dev-1', lastSeenSeqs: { room: 1 } });

		for (let i = 0; i < MAX_PENDING_RESUMES_PER_CONNECTION; i++) ws.send(resumeMsg);
		expect(await waitUntil(() => hookCalls === MAX_PENDING_RESUMES_PER_CONNECTION)).toBe(true);
		expect(state.closeCode).toBeNull();

		ws.send(resumeMsg);
		expect(await waitUntil(() => state.closeCode !== null)).toBe(true);
		expect(state.closeCode).toBe(1013);
		expect(state.closeReason).toBe('Too many concurrent resumes');
		expect(hookCalls).toBe(MAX_PENDING_RESUMES_PER_CONNECTION);

		for (const r of resolvers) r();
	});

	it('frees resume slots on completion and synchronous throw on dev surface', async () => {
		/** @type {Array<() => void>} */
		const resolvers = [];
		let capturedUd = null;
		let mode = 'park';
		let hookCalls = 0;
		const url = await startDev({
			open(ws) { capturedUd = ws.getUserData(); },
			resume() {
				hookCalls++;
				if (mode === 'throw') throw new Error('sync dev resume failure');
				return new Promise((resolve) => { resolvers.push(resolve); });
			}
		});

		const { ws, state } = await openDevClient(url);
		expect(await waitUntil(() => capturedUd !== null)).toBe(true);
		const resumeMsg = JSON.stringify({ type: 'resume', sessionId: 'dev-2', lastSeenSeqs: { room: 1 } });

		for (let i = 0; i < MAX_PENDING_RESUMES_PER_CONNECTION; i++) ws.send(resumeMsg);
		expect(await waitUntil(() => hookCalls === MAX_PENDING_RESUMES_PER_CONNECTION)).toBe(true);

		resolvers.shift()();
		expect(await waitUntil(() => state.frames.filter((f) => f.type === 'resumed').length === 1)).toBe(true);

		ws.send(resumeMsg);
		expect(await waitUntil(() => hookCalls === MAX_PENDING_RESUMES_PER_CONNECTION + 1)).toBe(true);
		expect(state.closeCode).toBeNull();

		while (resolvers.length > 0) resolvers.shift()();
		expect(await waitUntil(() => state.frames.filter((f) => f.type === 'resumed').length === MAX_PENDING_RESUMES_PER_CONNECTION + 1)).toBe(true);

		vi.spyOn(console, 'error').mockImplementation(() => {});
		mode = 'throw';
		for (let i = 0; i < MAX_PENDING_RESUMES_PER_CONNECTION + 5; i++) ws.send(resumeMsg);
		expect(await waitUntil(() => hookCalls === MAX_PENDING_RESUMES_PER_CONNECTION * 2 + 6)).toBe(true);
		expect(state.closeCode).toBeNull();
		expect(capturedUd[WS_PENDING_RESUMES]).toBe(0);
	});

	it('exits subscribe-batch on CONTROL_GONE and settles all pending subscribes on dev surface', async () => {
		let capturedUd = null;
		let subscribeBatchCalls = 0;
		/** @type {((val: Record<string, boolean>) => void) | null} */
		let releaseLanding = null;
		let parkNext = false;

		const url = await startDev({
			open(ws) { capturedUd = ws.getUserData(); },
			subscribeBatch() {
				subscribeBatchCalls++;
				if (parkNext) return new Promise((resolve) => { releaseLanding = resolve; });
				return {};
			}
		});

		// 1. Overflow denial loop hits CONTROL_GONE -> hooks never called.
		const c1 = await openDevClient(url);
		expect(await waitUntil(() => capturedUd !== null)).toBe(true);
		const ud1 = capturedUd;
		ud1[WS_CONTROL_BUDGET] = createByteBudget(200, 60_000, () => 0);
		const overflowTopics = Array.from({ length: 300 }, (_, i) => `d${i}`);
		c1.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: overflowTopics, ref: 'ov' }));
		expect(await waitUntil(() => c1.state.closeCode !== null)).toBe(true);
		expect(c1.state.closeCode).toBe(CONTROL_FLOOD_CLOSE_CODE);
		expect(subscribeBatchCalls).toBe(0);
		expect(pendingSubscribeTotal(ud1)).toBe(0);

		// 2. Landing loop hits CONTROL_GONE -> stops sending and settles all pending subscribes.
		capturedUd = null;
		parkNext = true;
		const c2 = await openDevClient(url);
		expect(await waitUntil(() => capturedUd !== null)).toBe(true);
		const ud2 = capturedUd;
		const landTopics = Array.from({ length: 30 }, (_, i) => `dl-${i}`);
		c2.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: landTopics, ref: 'dl' }));
		expect(await waitUntil(() => releaseLanding !== null)).toBe(true);
		expect(pendingSubscribeTotal(ud2)).toBe(30);

		ud2[WS_CONTROL_BUDGET] = createByteBudget(200, 60_000, () => 0);
		releaseLanding({});
		expect(await waitUntil(() => c2.state.closeCode !== null)).toBe(true);
		expect(c2.state.closeCode).toBe(CONTROL_FLOOD_CLOSE_CODE);
		expect(await waitUntil(() => pendingSubscribeTotal(ud2) === 0)).toBe(true);
		expect(ud2[WS_PENDING_SUBSCRIBES].size).toBe(0);
	});

	it('skips subscribing remaining topics and settles all pending tokens when dev socket closes during await', async () => {
		let capturedUd = null;
		/** @type {((val: Record<string, boolean>) => void) | null} */
		let releaseLanding = null;
		let closedOnServer = false;

		const url = await startDev({
			open(ws) { capturedUd = ws.getUserData(); },
			close() { closedOnServer = true; },
			subscribeBatch() {
				return new Promise((resolve) => { releaseLanding = resolve; });
			}
		});

		const { ws } = await openDevClient(url);
		expect(await waitUntil(() => capturedUd !== null)).toBe(true);
		const ud = capturedUd;

		// Ref-less batch: sendSubscribedV would be a no-op, so readyState !== 1 must gate subscriptions directly.
		const topics = Array.from({ length: 30 }, (_, i) => `dev-closed-${i}`);
		ws.send(JSON.stringify({ type: 'subscribe-batch', topics }));
		expect(await waitUntil(() => releaseLanding !== null)).toBe(true);
		expect(pendingSubscribeTotal(ud)).toBe(30);

		ws.terminate();
		expect(await waitUntil(() => closedOnServer)).toBe(true);

		releaseLanding({});
		expect(await waitUntil(() => pendingSubscribeTotal(ud) === 0)).toBe(true);
		expect(ud[WS_PENDING_SUBSCRIBES].size).toBe(0);
		expect(ud[WS_SUBSCRIPTIONS].size).toBe(0);
	});
});

describe('production handler parity checks (src/runtime/handler.js)', () => {
	const handlerSrc = readFileSync(new URL('../src/runtime/handler.js', import.meta.url), 'utf8');
	const subscribeHooksSrc = readFileSync(new URL('../src/runtime/handler/subscribe-hooks.js', import.meta.url), 'utf8');

	it('propagates sendControl status from sendSubscribed and sendSubscribeDenied', () => {
		expect(subscribeHooksSrc).toContain('if (ref === null) return CONTROL_DELIVERED;');
		expect(subscribeHooksSrc).toContain('return sendControl(ws, subscribedFrame(topic, JSON.stringify(ref), resolveSubscribedEpoch(userData, topic)));');
		expect(subscribeHooksSrc).toContain("return sendControl(ws, JSON.stringify({ type: 'subscribe-denied', topic: wireTopic, ref, reason }));");
	});

	it('enforces the concurrent resume cap with close 1013 and finally decrement in handler.js', () => {
		expect(handlerSrc).toContain('exceedsPendingResumeCap({ pending: resumeUd[WS_PENDING_RESUMES] ?? 0, max: MAX_PENDING_RESUMES_PER_CONNECTION })');
		expect(handlerSrc).toContain("ws.end(1013, 'Too many concurrent resumes')");
		expect(handlerSrc).toContain('resumeUd[WS_PENDING_RESUMES] = (resumeUd[WS_PENDING_RESUMES] ?? 0) + 1;');
		expect(handlerSrc).toContain('resumeUd[WS_PENDING_RESUMES] = typeof prev === \'number\' && prev > 0 ? prev - 1 : 0;');
	});

	it('exits subscribe-batch denial and landing loops on CONTROL_GONE in handler.js', () => {
		expect(handlerSrc).toContain("if (sendSubscribeDenied(ws, msg.topics[i], ref, 'BATCH_OVERFLOW') === CONTROL_GONE) return;");
		expect(handlerSrc).toContain("if (sendSubscribeDenied(ws, typeof topic === 'string' ? topic : '', ref, 'INVALID_TOPIC') === CONTROL_GONE) return;");
		expect(handlerSrc).toContain("if (sendSubscribeDenied(ws, topic, ref, 'INVALID_TOPIC') === CONTROL_GONE) return;");
		expect(handlerSrc).toContain("if (sendSubscribeDenied(ws, valid[i], ref, authzDenied?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED') === CONTROL_GONE) return;");
		expect(handlerSrc).toContain('let controlGone = false;');
		expect(handlerSrc).toContain('if (controlGone || isClosePending(ws)) {');
		expect(handlerSrc).toContain('catch { counters.closedWsAborts++; controlGone = true; continue; }');
		expect(handlerSrc).toContain('if (!controlGone && sendSubscribed(ws, topic, ref) === CONTROL_GONE) controlGone = true;');
	});
});
