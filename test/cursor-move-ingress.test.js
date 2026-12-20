// End-to-end and unit coverage for compact binary cursor `move()` uplink
// (`cursor.move:1` over `wire.ingress:1` `0x03`) while preserving exact IEEE
// 754 float64 coordinates, sender echo, application `message` hook
// authorization / routing, confirmed tap membership, multi-tracker isolation,
// bounded per-connection bindings, reconnect re-binding, and JSON fallback.

import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { once } from 'node:events';
import { Duplex } from 'node:stream';
import {
	CURSOR_MOVE_INGRESS_KIND,
	CURSOR_MOVE_SCHEMA_VERSION,
	isPlainXY,
	encodeCursorMove,
	decodeCursorMove
} from '../src/plugins/cursor/codec.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import {
	WS_CURSOR_MOVE_DISPATCH,
	isValidCursorMoveTarget,
	createCursorMoveMessageContext,
	decodeCursorMovePayload,
	registerCursorMoveIngress
} from '../src/runtime/handler/cursor-ingress.js';
import {
	bindIngress,
	dispatchIngressFrame,
	_resetIngressRegistry
} from '../src/runtime/handler/ingress.js';
import { buildBinaryFrame, parseBinaryFrame, WIRE_FLAG_NO_SEQ } from '../src/runtime/wire.js';
import { withIngress } from '../src/client-ingress.js';
import { createTestServer } from '../src/testing.js';
import { createInMemoryApp, createInMemoryUwsHelpers } from '../src/sim.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { mockWs } from './_helpers.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(pred, timeout = 3000, step = 10) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = pred();
		if (value) return value;
		if (Date.now() > deadline) throw new Error('waitUntil timed out');
		await sleep(step);
	}
}

/**
 * Create a createTestServer backed by the real in-memory uWS double so the
 * full `src/testing.js` dispatch, ingress registry, `cursor-ingress`, and
 * `cursors.hooks.message` run end-to-end without opening TCP sockets.
 */
async function createInMemoryTestServer(handler, options = {}) {
	const scheduler = {
		_scheduleTimer(fn, delayMs = 0) {
			return setTimeout(fn, delayMs);
		}
	};
	const faultEngine = {
		plan(payload) {
			return [{ delayMs: 0, payload }];
		}
	};
	const app = createInMemoryApp({ scheduler, faultEngine });
	const uws = createInMemoryUwsHelpers(app);
	const server = await createTestServer({ authorizeWireSubscribe: false, ...options, handler, __app: app, __uws: uws });
	return { server, app };
}

/**
 * Raw protocol client driving an InMemoryApp connection with exact frame
 * recording (both text and binary).
 */
async function openInMemoryRawClient(app, { caps = ['wire.ingress:1'], query = '' } = {}) {
	const facade = app.connect({ query });
	const frames = [];
	const waiters = [];
	facade.onMessage(({ payload, isBinary }) => {
		const frame = isBinary
			? { binary: true, bytes: payload instanceof Uint8Array ? payload : new Uint8Array(payload), parsed: null }
			: {
				binary: false,
				raw: typeof payload === 'string' ? payload : Buffer.from(payload).toString(),
				parsed: (() => {
					try {
						return JSON.parse(typeof payload === 'string' ? payload : Buffer.from(payload).toString());
					} catch {
						return null;
					}
				})()
			};
		frames.push(frame);
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (waiters[i].pred(frame)) {
				waiters[i].resolve(frame);
				waiters.splice(i, 1);
			}
		}
	});
	await waitUntil(() => facade.state === 'open');
	if (caps) facade.send({ type: 'hello', caps });
	return {
		facade,
		frames,
		sendJson: (obj) => facade.send(obj),
		sendBinary: (bytes) => facade.sendRaw(bytes, true),
		waitFor(pred, timeout = 3000) {
			const existing = frames.find(pred);
			if (existing) return Promise.resolve(existing);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('waitFor timed out')), timeout);
				waiters.push({ pred, resolve: (f) => { clearTimeout(timer); resolve(f); } });
			});
		},
		close: () => facade.close()
	};
}

/**
 * Linked in-memory Duplex stream pair for driving real `ws` clients against
 * `src/vite.js`'s real `WebSocketServer({ noServer: true })` with zero TCP.
 */
function createDuplexPair() {
	let aClosed = false;
	let bClosed = false;
	const a = new Duplex({
		read() {},
		write(chunk, _enc, cb) {
			if (!bClosed) b.push(Buffer.from(chunk));
			cb();
		},
		final(cb) {
			if (!bClosed) { bClosed = true; b.push(null); }
			cb();
		}
	});
	const b = new Duplex({
		read() {},
		write(chunk, _enc, cb) {
			if (!aClosed) a.push(Buffer.from(chunk));
			cb();
		},
		final(cb) {
			if (!aClosed) { aClosed = true; a.push(null); }
			cb();
		}
	});
	a.remoteAddress = '127.0.0.1';
	b.remoteAddress = '127.0.0.1';
	a.setTimeout = () => a;
	b.setTimeout = () => b;
	a.setNoDelay = () => a;
	b.setNoDelay = () => b;
	a.setKeepAlive = () => a;
	b.setKeepAlive = () => b;
	return [a, b];
}

describe('cursor.move:1 float64 codec & wire byte budget', () => {
	it('pins kind and schema version constants', () => {
		expect(CURSOR_MOVE_INGRESS_KIND).toBe('cursor.move:1');
		expect(CURSOR_MOVE_SCHEMA_VERSION).toBe(1);
	});

	it('round-trips exact IEEE 754 float64 values bit-for-bit without float32 narrowing', () => {
		const cases = [
			{ x: 156.25, y: 82.5 },
			{ x: 0.1 + 0.2, y: Math.PI },
			{ x: 123456789.98765432, y: -987654321.1234567 },
			{ x: Number.MAX_SAFE_INTEGER, y: Number.MIN_SAFE_INTEGER },
			{ x: Number.MAX_VALUE, y: Number.MIN_VALUE },
			{ x: -Number.MAX_VALUE, y: -Number.MIN_VALUE },
			{ x: 0, y: -0 },
			Object.assign(Object.create(null), { x: 42.12345678901234, y: -7.89012345678901 })
		];
		for (const sample of cases) {
			expect(isPlainXY(sample)).toBe(true);
			const payload = encodeCursorMove(sample);
			expect(payload).toBeInstanceOf(Uint8Array);
			expect(payload.byteLength).toBe(16);
			const decoded = decodeCursorMove(payload, CURSOR_MOVE_SCHEMA_VERSION);
			const runtimeDecoded = decodeCursorMovePayload(payload, CURSOR_MOVE_SCHEMA_VERSION);
			expect(decoded).not.toBeNull();
			expect(runtimeDecoded).not.toBeNull();
			expect(Object.is(decoded.x, sample.x)).toBe(true);
			expect(Object.is(decoded.y, sample.y)).toBe(true);
			expect(Object.is(runtimeDecoded.x, sample.x)).toBe(true);
			expect(Object.is(runtimeDecoded.y, sample.y)).toBe(true);
		}
		// Prove values that float32 narrows are preserved verbatim.
		const highPrecision = { x: 123456789.98765432, y: 0.1 + 0.2 };
		expect(Math.fround(highPrecision.x)).not.toBe(highPrecision.x);
		expect(Math.fround(highPrecision.y)).not.toBe(highPrecision.y);
		const rt = decodeCursorMove(encodeCursorMove(highPrecision));
		expect(rt.x).toBe(highPrecision.x);
		expect(rt.y).toBe(highPrecision.y);
	});

	it('achieves exact 19-byte seq-omitted (and 20-byte explicit-seq) wire frame vs 93-102 bytes JSON for a UUID room', () => {
		const uuidRoom = '550e8400-e29b-41d4-a716-446655440000';
		const coords = { x: 156.25, y: 82.5 };
		const jsonBytes = Buffer.byteLength(JSON.stringify({ type: 'cursor', topic: uuidRoom, data: coords }));
		const payload = encodeCursorMove(coords);
		const noSeqFrame = buildBinaryFrame(CURSOR_MOVE_SCHEMA_VERSION | WIRE_FLAG_NO_SEQ, 1, 0, payload);
		const wireFrame = buildBinaryFrame(CURSOR_MOVE_SCHEMA_VERSION, 1, 1, payload);

		expect(jsonBytes).toBe(93);
		expect(noSeqFrame.byteLength).toBe(19);
		expect(noSeqFrame[0]).toBe(0x03);
		expect(noSeqFrame[1]).toBe(CURSOR_MOVE_SCHEMA_VERSION | WIRE_FLAG_NO_SEQ);
		expect(wireFrame.byteLength).toBe(20);
		expect(wireFrame[0]).toBe(0x03);
		expect(wireFrame[1]).toBe(CURSOR_MOVE_SCHEMA_VERSION);
		expect(noSeqFrame.byteLength / jsonBytes).toBeLessThan(0.25);

		const longerCoords = { x: 156.251234, y: 82.512345 };
		const longerJsonBytes = Buffer.byteLength(JSON.stringify({ type: 'cursor', topic: uuidRoom, data: longerCoords }));
		const longerWireFrame = buildBinaryFrame(CURSOR_MOVE_SCHEMA_VERSION | WIRE_FLAG_NO_SEQ, 1, 0, encodeCursorMove(longerCoords));
		expect(longerJsonBytes).toBe(102);
		expect(longerWireFrame.byteLength).toBe(19);

		const parsedNoSeq = parseBinaryFrame(noSeqFrame);
		expect(parsedNoSeq).not.toBeNull();
		expect(parsedNoSeq.seq).toBe(0);
		expect(decodeCursorMove(parsedNoSeq.payload, parsedNoSeq.schemaVersion)).toEqual(coords);

		const parsed = parseBinaryFrame(wireFrame);
		expect(parsed).not.toBeNull();
		expect(decodeCursorMove(parsed.payload, parsed.schemaVersion)).toEqual(coords);
	});

	it('rejects extra fields, non-enumerable x/y tricks, non-finite numbers, non-objects, non-plain prototypes, and toJSON objects', () => {
		class Point {
			constructor(x, y) { this.x = x; this.y = y; }
		}
		const withHiddenToJSON = { x: 1, y: 2 };
		Object.defineProperty(withHiddenToJSON, 'toJSON', {
			value: () => ({ x: 9, y: 9, extra: true }),
			enumerable: false
		});
		const withEnumToJSON = { x: 1, y: 2, toJSON: () => ({ x: 9, y: 9 }) };
		const hiddenXWithExtra = { y: 2, tool: 'pen' };
		Object.defineProperty(hiddenXWithExtra, 'x', { value: 1, enumerable: false });
		const hiddenYWithExtra = { x: 1, tool: 'pen' };
		Object.defineProperty(hiddenYWithExtra, 'y', { value: 2, enumerable: false });
		const bothHiddenWithTwoExtras = { a: 1, b: 2 };
		Object.defineProperty(bothHiddenWithTwoExtras, 'x', { value: 1, enumerable: false });
		Object.defineProperty(bothHiddenWithTwoExtras, 'y', { value: 2, enumerable: false });

		const rejected = [
			null,
			undefined,
			42,
			'cursor',
			true,
			[1, 2],
			{},
			{ x: 1 },
			{ y: 2 },
			{ x: 1, y: 2, tool: 'pen' },
			{ x: 1, y: 2, name: 'Ada' },
			{ x: 1, y: 2, extra: undefined },
			{ x: NaN, y: 2 },
			{ x: 1, y: Infinity },
			{ x: -Infinity, y: 2 },
			{ x: '1', y: 2 },
			{ x: 1, y: null },
			new Point(1, 2),
			withHiddenToJSON,
			withEnumToJSON,
			hiddenXWithExtra,
			hiddenYWithExtra,
			bothHiddenWithTwoExtras
		];
		for (const sample of rejected) {
			expect(isPlainXY(sample)).toBe(false);
			expect(encodeCursorMove(sample)).toBeNull();
		}
		// Reversed key order and null-prototype plain { y, x } remain accepted.
		const nullProto = Object.assign(Object.create(null), { y: 82.5, x: 156.25 });
		expect(isPlainXY({ y: 82.5, x: 156.25 })).toBe(true);
		expect(isPlainXY(nullProto)).toBe(true);
		expect(decodeCursorMove(encodeCursorMove(nullProto))).toEqual({ x: 156.25, y: 82.5 });
	});

	it('decodes pooled slab slices with non-zero byteOffset and multi-byte LEB128 varints accurately', () => {
		const coords = { x: -314.1592653589793, y: 271.8281828459045 };
		const payload = encodeCursorMove(coords);

		// Pooled Uint8Array slab with non-zero byteOffset and sentinel bytes before & after.
		const slab = new Uint8Array(64).fill(0xaa);
		const payloadOffset = 13;
		slab.set(payload, payloadOffset);
		const slicedPayload = slab.subarray(payloadOffset, payloadOffset + 16);
		expect(slicedPayload.byteOffset).toBe(payloadOffset);
		expect(decodeCursorMove(slicedPayload, 1)).toEqual(coords);
		expect(decodeCursorMovePayload(slicedPayload, 1)).toEqual(coords);

		// Pooled Node Buffer with non-zero byteOffset wrapping a multi-byte LEB128 seq frame.
		const frame128 = buildBinaryFrame(1, 1, 128, payload);
		expect(frame128.byteLength).toBe(21);
		const frame16384 = buildBinaryFrame(1, 128, 16384, payload);
		expect(frame16384.byteLength).toBe(23);

		for (const frame of [frame128, frame16384]) {
			const bufSlab = Buffer.alloc(frame.byteLength + 24, 0xff);
			const off = 11;
			bufSlab.set(frame, off);
			const viewBuf = bufSlab.subarray(off, off + frame.byteLength);
			expect(viewBuf.byteOffset).toBe(off);
			const parsed = parseBinaryFrame(viewBuf);
			expect(parsed).not.toBeNull();
			expect(parsed.payload.byteOffset).toBeGreaterThan(off);
			expect(decodeCursorMove(parsed.payload, parsed.schemaVersion)).toEqual(coords);
			expect(decodeCursorMovePayload(parsed.payload, parsed.schemaVersion)).toEqual(coords);
		}
	});

	it('drops malformed, wrong-version, wrong-length, or non-finite decoded payloads', () => {
		const valid = encodeCursorMove({ x: 10, y: 20 });
		expect(decodeCursorMove(valid, 0)).toBeNull();
		for (const decode of [decodeCursorMove, decodeCursorMovePayload]) {
			expect(decode(valid, 2)).toBeNull();
			expect(decode(valid.subarray(0, 15), 1)).toBeNull();
			expect(decode(new Uint8Array(17), 1)).toBeNull();
			expect(decode(new Uint8Array(0), 1)).toBeNull();
		}

		for (const bad of [[NaN, 1], [1, Infinity], [-Infinity, 0]]) {
			const buf = new Uint8Array(16);
			const view = new DataView(buf.buffer);
			view.setFloat64(0, bad[0], false);
			view.setFloat64(8, bad[1], false);
			expect(decodeCursorMove(buf, 1)).toBeNull();
			expect(decodeCursorMovePayload(buf, 1)).toBeNull();
		}
	});
});

describe('cursor.move:1 server ingress bridge (unit)', () => {
	afterEach(() => {
		_resetIngressRegistry();
	});

	it('validates target shape strictly and refuses system, non-plain, or malformed topics', () => {
		class Target {
			constructor(topic) { this.topic = topic; }
		}
		const nullProtoTarget = Object.assign(Object.create(null), { topic: 'board' });
		expect(isValidCursorMoveTarget({ topic: 'board' })).toBe(true);
		expect(isValidCursorMoveTarget(nullProtoTarget)).toBe(true);
		expect(isValidCursorMoveTarget({ topic: '550e8400-e29b-41d4-a716-446655440000' })).toBe(true);
		expect(isValidCursorMoveTarget({ topic: 'room:über' })).toBe(true);

		for (const bad of [
			null,
			undefined,
			'board',
			['board'],
			new Target('board'),
			{},
			{ topic: '' },
			{ topic: 'x'.repeat(257) },
			{ topic: '__cursor:board' },
			{ topic: '__internal' },
			{ topic: 'bad"quote' },
			{ topic: 'bad\\slash' },
			{ topic: 'bad\nline' },
			{ topic: 'board', extra: 1 }
		]) {
			expect(isValidCursorMoveTarget(bad)).toBe(false);
		}
	});

	it('keeps ctx.data lazy for cursors.hooks.message while materializing exact JSON and supporting strict-mode writes', () => {
		const msg = { type: 'cursor', topic: 'board', data: { x: 156.25, y: 82.5 } };
		const ctx = createCursorMoveMessageContext(msg, { publish() {}, send() {} });
		let getterCalls = 0;
		const desc = Object.getOwnPropertyDescriptor(ctx, 'data');
		Object.defineProperty(ctx, 'data', {
			enumerable: true,
			configurable: true,
			get() {
				getterCalls++;
				return desc.get.call(this);
			},
			set: desc.set
		});

		const cursors = createCursor({ throttle: 0, topicThrottle: 0 });
		const ws = mockWs({ id: 'u-1' });
		ws.isSubscribed = (t) => t === '__cursor:board';

		expect(cursors.hooks.message(ws, ctx)).toBe(true);
		expect(getterCalls).toBe(0);
		expect(cursors.list('board')[0].data).toEqual({ x: 156.25, y: 82.5 });

		// Custom hooks reading ctx.data materialize exact UTF-8 JSON ArrayBuffer once.
		const raw = ctx.data;
		expect(raw).toBeInstanceOf(ArrayBuffer);
		expect(JSON.parse(Buffer.from(raw).toString())).toEqual(msg);
		expect(ctx.data).toBe(raw);
		expect(getterCalls).toBe(2);

		// Strict-mode assignment matches plain-property JSON hook context parity.
		const replacement = new Uint8Array([1, 2, 3]).buffer;
		ctx.data = replacement;
		expect(ctx.data).toBe(replacement);
		ctx.data = null;
		expect(ctx.data).toBeNull();
	});

	it('registers cursor.move:1 and dispatches only through the per-platform slot', () => {
		registerCursorMoveIngress();
		const ud = {};
		const ws = mockWs(ud);
		expect(bindIngress(ud, ws, 1, CURSOR_MOVE_INGRESS_KIND, { topic: '__bad' })).toBeNull();
		expect(bindIngress(ud, ws, 1, CURSOR_MOVE_INGRESS_KIND, { topic: 'room' })).toBe(true);

		const seenA = [];
		const seenB = [];
		const platformA = { [WS_CURSOR_MOVE_DISPATCH]: (_ws, msg) => seenA.push(msg) };
		const platformB = { [WS_CURSOR_MOVE_DISPATCH]: (_ws, msg) => seenB.push(msg) };

		const frame = buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 12.5, y: -3.75 }));
		dispatchIngressFrame(ws, ud, frame, platformA);
		dispatchIngressFrame(ws, ud, frame, platformB);

		expect(seenA).toEqual([{ type: 'cursor', topic: 'room', data: { x: 12.5, y: -3.75 } }]);
		expect(seenB).toEqual([{ type: 'cursor', topic: 'room', data: { x: 12.5, y: -3.75 } }]);
	});
});

describe('cursor.move:1 end-to-end through createTestServer dispatch', () => {
	const servers = [];
	const clients = [];

	afterEach(async () => {
		for (const c of clients.splice(0)) c.close();
		for (const s of servers.splice(0)) await s.close();
	});

	async function startServer(handler, options = {}) {
		const { server, app } = await createInMemoryTestServer(handler, options);
		servers.push(server);
		return { server, app };
	}

	async function connectRaw(app, opts) {
		const c = await openInMemoryRawClient(app, opts);
		clients.push(c);
		return c;
	}

	it('preserves confirmed membership, detach revocation, app auth hook, and custom ctx.data hook', async () => {
		const cursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false, select: (u) => ({ id: u.id }) });
		const observedViaData = [];
		let nextUser = 0;

		const { app } = await startServer({
			upgrade(ctx) {
				const allowed = String(ctx?.url ?? '').includes('allow=1');
				return { id: 'u-' + ++nextUser, canMove: allowed };
			},
			message(ws, ctx) {
				// Custom app hook reads raw ctx.data BEFORE delegating to plugin.
				const parsed = JSON.parse(Buffer.from(ctx.data).toString());
				observedViaData.push({ id: ws.getUserData().id, parsed });
				if (parsed.type === 'detach') {
					cursors.detach(ws, parsed.topic);
					ctx.platform.send(ws, 'rpc', 'detached', { topic: parsed.topic });
					return;
				}
				if (parsed.type === 'cursor' && !ws.getUserData().canMove) return;
				if (cursors.hooks.message(ws, ctx)) return;
			},
			close: cursors.hooks.close
		});

		const room = '550e8400-e29b-41d4-a716-446655440000';
		const allowed = await connectRaw(app, { query: 'allow=1' });
		const blocked = await connectRaw(app, { query: 'allow=0' });
		await allowed.waitFor((f) => f.parsed?.type === 'ingress-ok');
		await blocked.waitFor((f) => f.parsed?.type === 'ingress-ok');

		// Bind cursor.move:1 on both sockets.
		allowed.sendJson({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: room } });
		blocked.sendJson({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: room } });
		await allowed.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);
		await blocked.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);

		// 1. Before snapshot (unsubscribed): confirmed membership check drops binary move.
		allowed.sendBinary(buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 1, y: 2 })));
		await waitUntil(() => observedViaData.some((e) => e.parsed.type === 'cursor' && e.parsed.data.x === 1));
		expect(cursors.list(room)).toEqual([]);

		// 2. Establish confirmed tap membership via cursor-snapshot on both sockets.
		allowed.sendJson({ type: 'cursor-snapshot', topic: room });
		blocked.sendJson({ type: 'cursor-snapshot', topic: room });
		await allowed.waitFor((f) => f.parsed?.topic === '__cursor:' + room && f.parsed.event === 'catalog');
		await blocked.waitFor((f) => f.parsed?.topic === '__cursor:' + room && f.parsed.event === 'catalog');

		// 3. Unauthorized user blocked by app message hook even with valid binary bind + tap!
		blocked.sendBinary(buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 99, y: 99 })));
		await waitUntil(() => observedViaData.some((e) => e.parsed.type === 'cursor' && e.parsed.data.x === 99));
		expect(cursors.list(room)).toEqual([]);

		// 4. Authorized user sends exact high-precision Float64 binary move -> accepted + echoed to sender.
		const exact = { x: 156.25123456789, y: 82.59876543211 };
		const frame = buildBinaryFrame(1, 1, 2, encodeCursorMove(exact));
		expect(frame.byteLength).toBe(20);
		allowed.sendBinary(frame);

		const echoed = await allowed.waitFor((f) => f.parsed?.topic === '__cursor:' + room && f.parsed.event === 'update');
		expect(echoed.parsed.data.data).toEqual(exact);
		expect(cursors.list(room)[0].data).toEqual(exact);

		// 5. After detach, binary move on the SAME already-bound ingress id is dropped!
		allowed.sendJson({ type: 'detach', topic: room });
		await allowed.waitFor((f) => f.parsed?.topic === 'rpc' && f.parsed.event === 'detached');
		allowed.sendBinary(buildBinaryFrame(1, 1, 3, encodeCursorMove({ x: 777, y: 888 })));
		await waitUntil(() => observedViaData.some((e) => e.parsed.type === 'cursor' && e.parsed.data.x === 777));
		expect(cursors.list(room)[0].data).toEqual(exact);
	});

	it('keeps multiple cursor trackers on one server unambiguous and multiple servers isolated', async () => {
		const boardCursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false });
		const docCursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false });
		const otherServerCursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false });

		const { app: appA } = await startServer({
			message(ws, ctx) {
				const topic = ctx.msg?.topic;
				if (typeof topic === 'string' && topic.startsWith('board:')) {
					if (boardCursors.hooks.message(ws, ctx)) return;
				}
				if (typeof topic === 'string' && topic.startsWith('doc:')) {
					if (docCursors.hooks.message(ws, ctx)) return;
				}
			},
			close(ws, ctx) {
				boardCursors.hooks.close(ws, ctx);
				docCursors.hooks.close(ws, ctx);
			}
		});
		const { app: appB } = await startServer({
			message(ws, ctx) {
				if (otherServerCursors.hooks.message(ws, ctx)) return;
			},
			close: otherServerCursors.hooks.close
		});

		const clientA = await connectRaw(appA);
		const clientB = await connectRaw(appB);
		await clientA.waitFor((f) => f.parsed?.type === 'ingress-ok');
		await clientB.waitFor((f) => f.parsed?.type === 'ingress-ok');

		clientA.sendJson({ type: 'cursor-snapshot', topic: 'board:1' });
		clientA.sendJson({ type: 'cursor-snapshot', topic: 'doc:1' });
		clientB.sendJson({ type: 'cursor-snapshot', topic: 'board:1' });
		await clientA.waitFor((f) => f.parsed?.topic === '__cursor:board:1' && f.parsed.event === 'catalog');
		await clientA.waitFor((f) => f.parsed?.topic === '__cursor:doc:1' && f.parsed.event === 'catalog');
		await clientB.waitFor((f) => f.parsed?.topic === '__cursor:board:1' && f.parsed.event === 'catalog');

		clientA.sendJson({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: 'board:1' } });
		clientA.sendJson({ type: 'ingress-bind', id: 2, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: 'doc:1' } });
		clientB.sendJson({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: 'board:1' } });
		await clientA.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);
		await clientA.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 2);
		await clientB.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);

		clientA.sendBinary(buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 10, y: 20 })));
		clientA.sendBinary(buildBinaryFrame(1, 2, 1, encodeCursorMove({ x: 30, y: 40 })));
		clientB.sendBinary(buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 50, y: 60 })));

		await waitUntil(() =>
			boardCursors.list('board:1').length === 1 &&
			docCursors.list('doc:1').length === 1 &&
			otherServerCursors.list('board:1').length === 1
		);

		expect(boardCursors.list('board:1')[0].data).toEqual({ x: 10, y: 20 });
		expect(boardCursors.list('doc:1')).toEqual([]);
		expect(docCursors.list('doc:1')[0].data).toEqual({ x: 30, y: 40 });
		expect(docCursors.list('board:1')).toEqual([]);
		expect(otherServerCursors.list('board:1')[0].data).toEqual({ x: 50, y: 60 });
	});

	it('refuses invalid cursor.move:1 bind targets with ingress-refused', async () => {
		const { app } = await startServer({ message() {} });
		const client = await connectRaw(app);
		await client.waitFor((f) => f.parsed?.type === 'ingress-ok');

		client.sendJson({ type: 'ingress-bind', id: 7, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: '__cursor:board' } });
		const refused = await client.waitFor((f) => f.parsed?.type === 'ingress-refused' && f.parsed.id === 7);
		expect(refused.parsed).toEqual({ type: 'ingress-refused', id: 7 });
	});

	it('contains a throwing app message hook on binary cursor move identically to JSON (closes with 1011)', async () => {
		const { app } = await startServer({
			message(_ws, ctx) {
				if (ctx.msg?.type === 'cursor') throw new Error('boom');
			}
		});
		const client = await connectRaw(app);
		await client.waitFor((f) => f.parsed?.type === 'ingress-ok');
		client.sendJson({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: 'board' } });
		await client.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);

		client.sendBinary(buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 5, y: 6 })));
		await waitUntil(() => client.facade.state === 'closed');
		expect(client.facade.closeInfo?.code).toBe(1011);
	});

	it('charges established-message admission once per binary move without double-charging', async () => {
		const cursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false });
		const { app } = await startServer(
			{
				message(ws, ctx) {
					if (cursors.hooks.message(ws, ctx)) return;
				},
				close: cursors.hooks.close
			},
			{
				messageAdmission: { perConnectionRate: 2, rateWindowMs: 60_000 }
			}
		);

		const client = await connectRaw(app);
		await client.waitFor((f) => f.parsed?.type === 'ingress-ok');
		client.sendJson({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: 'board' } });
		await client.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);

		// 1st admitted application message: cursor-snapshot (JSON).
		client.sendJson({ type: 'cursor-snapshot', topic: 'board' });
		await client.waitFor((f) => f.parsed?.topic === '__cursor:board' && f.parsed.event === 'catalog');

		// 2nd admitted application message: binary cursor move (must succeed - proves no double charge!).
		client.sendBinary(buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 11, y: 22 })));
		await waitUntil(() => cursors.list('board').length === 1);
		expect(cursors.list('board')[0].data).toEqual({ x: 11, y: 22 });

		// 3rd application message exceeds rate=2 and emits message-overloaded.
		client.sendBinary(buildBinaryFrame(1, 1, 2, encodeCursorMove({ x: 33, y: 44 })));
		const overloaded = await client.waitFor((f) => f.parsed?.type === 'message-overloaded');
		expect(overloaded.parsed.reason).toBe('rate_limit');
		expect(cursors.list('board')[0].data).toEqual({ x: 11, y: 22 });
	});

	it('leaves unnegotiated 0x03 frames and non-0x03 binary frames untouched, delivers multi-byte LEB128 seq, and allows strict-mode ctx.data writes', async () => {
		const cursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false, select: (u) => ({ id: u.id }) });
		const rawBinarySeen = [];
		const overwrittenData = [];
		let n = 0;

		const { app } = await startServer({
			upgrade: () => ({ id: 'bin-' + ++n }),
			message(ws, ctx) {
				if (ctx.isBinary) {
					const bytes = Array.from(new Uint8Array(ctx.data));
					rawBinarySeen.push({ id: ws.getUserData().id, bytes });
					return;
				}
				if (ctx.msg?.type === 'cursor') {
					// Strict-mode app hook overwriting ctx.data must work identically to JSON.
					const marker = new Uint8Array([9, 8, 7]).buffer;
					ctx.data = marker;
					overwrittenData.push(ctx.data === marker);
				}
				if (cursors.hooks.message(ws, ctx)) return;
			},
			close: cursors.hooks.close
		});

		// 1. Socket WITHOUT wire.ingress:1: a 20-byte 0x03 frame reaches app message hook untouched.
		const unnegotiated = await connectRaw(app, { caps: [] });
		const custom03 = buildBinaryFrame(1, 1, 1, encodeCursorMove({ x: 7, y: 8 }));
		expect(custom03.byteLength).toBe(20);
		unnegotiated.sendBinary(custom03);
		await waitUntil(() => rawBinarySeen.length === 1);
		expect(rawBinarySeen[0].bytes).toEqual(Array.from(custom03));

		// 2. Socket WITH wire.ingress:1: non-0x03 binary frames (0x00, 0x01, 0x02) reach app hook untouched.
		const negotiated = await connectRaw(app, { caps: ['wire.ingress:1'] });
		await negotiated.waitFor((f) => f.parsed?.type === 'ingress-ok');
		negotiated.sendJson({ type: 'cursor-snapshot', topic: 'board' });
		await negotiated.waitFor((f) => f.parsed?.topic === '__cursor:board' && f.parsed.event === 'catalog');
		negotiated.sendJson({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: 'board' } });
		await negotiated.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);

		for (const tag of [0x00, 0x01, 0x02]) {
			negotiated.sendBinary(new Uint8Array([tag, 0x11, 0x22, 0x33]));
		}
		await waitUntil(() => rawBinarySeen.length === 4);
		expect(rawBinarySeen.slice(1).map((e) => e.bytes)).toEqual([
			[0x00, 0x11, 0x22, 0x33],
			[0x01, 0x11, 0x22, 0x33],
			[0x02, 0x11, 0x22, 0x33]
		]);

		// 3. Multi-byte LEB128 seq >= 128 (21-byte wire frame) + strict-mode ctx.data assignment.
		const frame128 = buildBinaryFrame(1, 1, 128, encodeCursorMove({ x: 512.25, y: -64.75 }));
		expect(frame128.byteLength).toBe(21);
		negotiated.sendBinary(frame128);
		await waitUntil(() => cursors.list('board').length === 1);
		expect(cursors.list('board')[0].data).toEqual({ x: 512.25, y: -64.75 });
		expect(overwrittenData).toEqual([true]);
	});
});

describe('cursor.move:1 parity on Vite dev server (in-memory RFC6455 transport)', () => {
	let dev = null;

	afterEach(async () => {
		try {
			await dev?.close();
		} finally {
			dev = null;
			_resetIngressRegistry();
		}
	});

	it('negotiates cursor.move:1 and routes binary moves through userHandlers.message', async () => {
		// Earlier createTestServer cases register this kind in the same process.
		_resetIngressRegistry();
		const cursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false, select: (u) => ({ id: u.id }) });
		let n = 0;
		dev = await bootViteDev({
			pluginOptions: { authorizeWireSubscribe: false },
			handler: {
				upgrade: () => ({ id: 'dev-' + ++n }),
				message(ws, ctx) {
					if (cursors.hooks.message(ws, ctx)) return;
				},
				close: cursors.hooks.close
			}
		});

		// Connect a real `ws` client to Vite's real http.Server + WebSocketServer
		// over an in-memory Duplex stream pair (real RFC 6455 framing, zero TCP).
		const { WebSocket } = await import('ws');
		const [clientEnd, serverEnd] = createDuplexPair();
		dev.httpServer.emit('connection', serverEnd);

		const origin = 'http://127.0.0.1:' + dev.port;
		const ws = new WebSocket('ws://127.0.0.1:' + dev.port + '/ws', {
			headers: { origin },
			createConnection: () => clientEnd
		});
		const frames = [];
		const waiters = [];
		ws.on('message', (raw, isBinary) => {
			const frame = isBinary
				? { binary: true, bytes: new Uint8Array(raw), parsed: null }
				: { binary: false, parsed: (() => { try { return JSON.parse(raw.toString()); } catch { return null; } })() };
			frames.push(frame);
			for (let i = waiters.length - 1; i >= 0; i--) {
				if (waiters[i].pred(frame)) { waiters[i].resolve(frame); waiters.splice(i, 1); }
			}
		});
		const waitFor = (pred, timeout = 3000) => {
			const hit = frames.find(pred);
			if (hit) return Promise.resolve(hit);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('vite waitFor timed out')), timeout);
				waiters.push({ pred, resolve: (f) => { clearTimeout(timer); resolve(f); } });
			});
		};

		try {
			await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
			ws.send(JSON.stringify({ type: 'hello', caps: ['wire.ingress:1'] }));
			await waitFor((f) => f.parsed?.type === 'ingress-ok');

			ws.send(JSON.stringify({ type: 'cursor-snapshot', topic: 'dev-room' }));
			await waitFor((f) => f.parsed?.topic === '__cursor:dev-room' && f.parsed.event === 'catalog');

			ws.send(JSON.stringify({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: 'dev-room' } }));
			await waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);

			const exact = { x: 42.123456789, y: -99.987654321 };
			const frame = buildBinaryFrame(1, 1, 1, encodeCursorMove(exact));
			expect(frame.byteLength).toBe(20);
			ws.send(frame);

			const echoed = await waitFor((f) => f.parsed?.topic === '__cursor:dev-room' && f.parsed.event === 'update');
			expect(echoed.parsed.data.data).toEqual(exact);
			expect(cursors.list('dev-room')[0].data).toEqual(exact);

			// Pooled Buffer with non-zero byteOffset & sentinel bytes + multi-byte LEB128 seq >= 128.
			const exactPooled = { x: -777.0625, y: 1024.3125 };
			const frame128 = buildBinaryFrame(1, 1, 128, encodeCursorMove(exactPooled));
			expect(frame128.byteLength).toBe(21);
			const slab = Buffer.alloc(frame128.byteLength + 16, 0xaa);
			slab.set(frame128, 7);
			const pooled = slab.subarray(7, 7 + frame128.byteLength);
			expect(pooled.byteOffset).toBe(7);
			ws.send(pooled);

			const echoedPooled = await waitFor(
				(f) => f.parsed?.topic === '__cursor:dev-room' && f.parsed.event === 'update' && f.parsed.data?.data?.x === exactPooled.x
			);
			expect(echoedPooled.parsed.data.data).toEqual(exactPooled);
			expect(cursors.list('dev-room')[0].data).toEqual(exactPooled);
		} finally {
			ws.close();
		}
	});
});

describe('cursor client move() end-to-end against createTestServer (binary uplink, echo, fallback, reconnect)', () => {
	const RealWebSocket = globalThis.WebSocket;
	const origWindow = globalThis.window;
	const origDocument = globalThis.document;
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;

	let server;
	let activeConn;

	afterEach(async () => {
		try { activeConn?.close(); } catch { /* already closed */ }
		activeConn = null;
		globalThis.WebSocket = RealWebSocket;
		globalThis.window = origWindow;
		globalThis.document = origDocument;
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancelRaf;
		await server?.close();
		server = null;
	});

	function installBridgedClientWebSocket(app) {
		const recorded = [];
		const sockets = [];
		class BridgedWebSocket {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;

			constructor(url) {
				this.url = url;
				this.readyState = BridgedWebSocket.CONNECTING;
				this.bufferedAmount = 0;
				this.binaryType = 'blob';
				sockets.push(this);
				const query = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
				const facade = app.connect({ query });
				this._facade = facade;
				facade.onMessage(({ payload, isBinary }) => {
					if (this.readyState !== BridgedWebSocket.OPEN) return;
					if (isBinary) {
						const u8 = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
						const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
						this.onmessage?.({ data: ab });
					} else {
						const text = typeof payload === 'string' ? payload : Buffer.from(payload).toString();
						this.onmessage?.({ data: text });
					}
				});
				const pollState = () => {
					if (this.readyState === BridgedWebSocket.CLOSED) return;
					if (this.readyState === BridgedWebSocket.CONNECTING) {
						if (facade.state === 'open') {
							this.readyState = BridgedWebSocket.OPEN;
							this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
						} else if (facade.state === 'rejected' || facade.state === 'closed') {
							this.readyState = BridgedWebSocket.CLOSED;
							this.onclose?.({ code: facade.closeInfo?.code ?? 1006, reason: facade.closeInfo?.reason ?? '' });
							return;
						}
					} else if (facade.state === 'closed') {
						this.readyState = BridgedWebSocket.CLOSED;
						this.onclose?.({ code: facade.closeInfo?.code ?? 1006, reason: facade.closeInfo?.reason ?? '' });
						return;
					}
					setTimeout(pollState, 5);
				};
				queueMicrotask(pollState);
			}
			send(data) {
				if (this.readyState !== BridgedWebSocket.OPEN) return;
				if (typeof data === 'string') {
					recorded.push({ binary: false, text: data, bytes: Buffer.byteLength(data) });
					this._facade.sendRaw(data, false);
				} else {
					const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data).slice();
					recorded.push({ binary: true, data: bytes, bytes: bytes.byteLength });
					this._facade.sendRaw(bytes, true);
				}
			}
			close(code = 1000, reason = '') {
				if (this.readyState === BridgedWebSocket.CLOSED) return;
				this.readyState = BridgedWebSocket.CLOSED;
				this._facade.close(code, reason);
				this.onclose?.({ code, reason });
			}
		}

		globalThis.WebSocket = /** @type {any} */ (BridgedWebSocket);
		globalThis.window = /** @type {any} */ ({
			location: { protocol: 'http:', host: '127.0.0.1' },
			addEventListener() {},
			removeEventListener() {}
		});
		globalThis.document = /** @type {any} */ ({
			hidden: false,
			addEventListener() {},
			removeEventListener() {}
		});
		globalThis.requestAnimationFrame = /** @type {any} */ ((cb) => setTimeout(cb, 0));
		globalThis.cancelAnimationFrame = /** @type {any} */ ((id) => clearTimeout(id));
		return { recorded, sockets };
	}

	it('sends 19-byte binary frames for plain {x,y}, preserves sender echo & exact float64, falls back for extra fields, and re-binds on reconnect', async () => {
		const cursors = createCursor({ throttle: 0, topicThrottle: 0, binary: false, select: (u) => ({ id: u.id }) });
		const serverSockets = new Set();
		let n = 0;
		const made = await createInMemoryTestServer({
			upgrade: () => ({ id: 'client-' + ++n }),
			open(ws) { serverSockets.add(ws); },
			message(ws, ctx) {
				if (cursors.hooks.message(ws, ctx)) return;
			},
			close(ws, ctx) {
				serverSockets.delete(ws);
				cursors.hooks.close(ws, ctx);
			}
		});
		server = made.server;

		const { recorded, sockets } = installBridgedClientWebSocket(made.app);
		const { connect } = await import('../src/client.js');
		const { cursor, move } = await import('../src/plugins/cursor/client.js');

		const room = '550e8400-e29b-41d4-a716-446655440000';
		activeConn = connect({ url: 'ws://127.0.0.1/ws', reconnectInterval: 25, maxReconnectInterval: 50 });

		let latestMap = new Map();
		const unsub = cursor(room).subscribe((m) => { latestMap = m; });
		try {
			await waitUntil(() => recorded.some((f) => !f.binary && f.text.includes('"cursor-snapshot"')));
			await sleep(25);

			// First move initiates cursor.move:1 binding and delivers cleanly.
			move(room, { x: 10, y: 20 });
			await waitUntil(() => [...latestMap.values()].some((v) => v.data.x === 10 && v.data.y === 20));
			await waitUntil(() => recorded.some((f) => !f.binary && f.text.includes('"cursor.move:1"')));
			await sleep(25);

			// Plain { x, y } move rides a 19-byte 0x03 seq-omitted binary frame, preserving exact float64 and sender echo!
			const beforeBinary = recorded.length;
			const exact = { x: 156.25123456789, y: 82.59876543211 };
			move(room, exact);
			await waitUntil(() => [...latestMap.values()].some((v) => v.data.x === exact.x && v.data.y === exact.y));

			const binarySent = recorded.slice(beforeBinary).filter((f) => f.binary);
			expect(binarySent.length).toBeGreaterThanOrEqual(1);
			expect(binarySent[0].bytes).toBe(19);
			expect(binarySent[0].data[0]).toBe(0x03);
			expect(binarySent[0].data[1]).toBe(CURSOR_MOVE_SCHEMA_VERSION | WIRE_FLAG_NO_SEQ);
			expect(latestMap.size).toBe(1);
			expect([...latestMap.values()][0].data).toEqual(exact);

			// Extra fields transparently fall back to JSON and arrive intact.
			const beforeRich = recorded.length;
			const rich = { x: 200, y: 300, tool: 'pen', name: 'Ada' };
			move(room, rich);
			await waitUntil(() => [...latestMap.values()].some((v) => v.data.tool === 'pen'));

			const richFrames = recorded.slice(beforeRich);
			expect(richFrames.some((f) => f.binary)).toBe(false);
			expect(richFrames.some((f) => !f.binary && f.text.includes('"tool":"pen"'))).toBe(true);
			expect([...latestMap.values()][0].data).toEqual(rich);

			// Non-enumerable x paired with enumerable extra field must fall back to JSON (no silent data loss).
			const beforeHiddenX = recorded.length;
			const hiddenX = { y: 320, tool: 'brush' };
			Object.defineProperty(hiddenX, 'x', { value: 210, enumerable: false });
			move(room, hiddenX);
			await waitUntil(() => [...latestMap.values()].some((v) => v.data.tool === 'brush'));
			const hiddenXFrames = recorded.slice(beforeHiddenX);
			expect(hiddenXFrames.some((f) => f.binary)).toBe(false);
			expect([...latestMap.values()][0].data).toEqual({ y: 320, tool: 'brush' });

			// Force server-side drop -> client auto-reconnects and re-establishes binary uplink!
			const socketsBeforeDrop = sockets.length;
			for (const ws of [...serverSockets]) ws.end(1012, 'restart');
			await waitUntil(() => sockets.length > socketsBeforeDrop);
			await waitUntil(() => recorded.filter((f) => !f.binary && f.text.includes('"cursor.move:1"')).length >= 2);
			await sleep(30);

			const beforePostReconnect = recorded.length;
			const postCoords = { x: 333.125, y: 444.875 };
			move(room, postCoords);
			await waitUntil(() => [...latestMap.values()].some((v) => v.data.x === 333.125 && v.data.y === 444.875));

			const postBinary = recorded.slice(beforePostReconnect).filter((f) => f.binary);
			expect(postBinary.length).toBeGreaterThanOrEqual(1);
			expect(postBinary[0].bytes).toBe(19);
			expect(postBinary[0].data[0]).toBe(0x03);
			expect(postBinary[0].data[1]).toBe(CURSOR_MOVE_SCHEMA_VERSION | WIRE_FLAG_NO_SEQ);
		} finally {
			unsub();
		}
	});
});

describe('cursor client move() fallback, bounded binding cap, and backpressure (mock socket)', () => {
	const RealWebSocket = globalThis.WebSocket;
	const origWindow = globalThis.window;
	const origDocument = globalThis.document;
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;

	let activeConn;

	class MockIngressSocket {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
		static last = null;
		static all = [];

		constructor(url) {
			this.url = url;
			this.readyState = MockIngressSocket.CONNECTING;
			this.bufferedAmount = 0;
			this.sent = [];
			MockIngressSocket.last = this;
			MockIngressSocket.all.push(this);
			queueMicrotask(() => {
				if (this.readyState === MockIngressSocket.CONNECTING) {
					this.readyState = MockIngressSocket.OPEN;
					this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
				}
			});
		}
		send(data) { this.sent.push(data); }
		receive(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
		close(code = 1000, reason = '') {
			this.readyState = MockIngressSocket.CLOSED;
			this.onclose?.({ code, reason });
		}
	}

	function setupMockEnv() {
		MockIngressSocket.last = null;
		MockIngressSocket.all = [];
		const rafQueue = [];
		globalThis.WebSocket = /** @type {any} */ (MockIngressSocket);
		globalThis.window = /** @type {any} */ ({
			location: { protocol: 'http:', host: 'app.test' },
			addEventListener() {},
			removeEventListener() {}
		});
		globalThis.document = /** @type {any} */ ({
			hidden: false,
			addEventListener() {},
			removeEventListener() {}
		});
		globalThis.requestAnimationFrame = /** @type {any} */ ((cb) => {
			rafQueue.push(cb);
			return rafQueue.length;
		});
		globalThis.cancelAnimationFrame = /** @type {any} */ (() => {});
		return {
			flushRaf() {
				const batch = rafQueue.splice(0);
				for (const cb of batch) cb();
			}
		};
	}

	afterEach(() => {
		try { activeConn?.close(); } catch { /* already closed */ }
		activeConn = null;
		globalThis.WebSocket = RealWebSocket;
		globalThis.window = origWindow;
		globalThis.document = origDocument;
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancelRaf;
	});

	it('falls back transparently to JSON on older / unnegotiated servers and after ingress-refused', async () => {
		const { flushRaf } = setupMockEnv();
		const { connect } = await import('../src/client.js');
		const { move } = await import('../src/plugins/cursor/client.js');

		activeConn = connect({ url: 'ws://app.test/ws' });
		await sleep(10);
		const sock = MockIngressSocket.last;

		// Older server never sends ingress-ok -> zero ingress-bind frames, pure JSON moves.
		move('old-room', { x: 12.5, y: 34.5 });
		flushRaf();
		const jsonMoves = sock.sent
			.filter((f) => typeof f === 'string')
			.map((s) => JSON.parse(s))
			.filter((m) => m.type === 'cursor');
		expect(jsonMoves).toEqual([{ type: 'cursor', topic: 'old-room', data: { x: 12.5, y: 34.5 } }]);
		expect(sock.sent.some((f) => typeof f !== 'string')).toBe(false);

		// Server sends ingress-ok, then refuses the binding -> still falls back cleanly to JSON.
		sock.receive({ type: 'ingress-ok' });
		const bindFrame = sock.sent
			.filter((f) => typeof f === 'string')
			.map((s) => JSON.parse(s))
			.find((m) => m.type === 'ingress-bind' && m.kind === CURSOR_MOVE_INGRESS_KIND);
		expect(bindFrame).toBeTruthy();

		sock.receive({ type: 'ingress-refused', id: bindFrame.id });
		const before = sock.sent.length;
		move('old-room', { x: 56.5, y: 78.5 });
		flushRaf();
		const after = sock.sent.slice(before);
		expect(after).toHaveLength(1);
		expect(JSON.parse(after[0])).toEqual({ type: 'cursor', topic: 'old-room', data: { x: 56.5, y: 78.5 } });
	});

	it('recycles settled cursor bindings after 16 rooms and starts fresh on a new connection', async () => {
		const { flushRaf } = setupMockEnv();
		const { connect } = await import('../src/client.js');
		const { move } = await import('../src/plugins/cursor/client.js');

		activeConn = connect({ url: 'ws://app.test/ws' });
		await sleep(10);
		const sock1 = MockIngressSocket.last;
		sock1.receive({ type: 'ingress-ok' });

		// Move across 20 distinct topics on one connection.
		for (let i = 0; i < 20; i++) {
			move('cap-room-' + i, { x: i, y: i * 2 });
		}
		const binds = sock1.sent
			.filter((f) => typeof f === 'string')
			.map((s) => JSON.parse(s))
			.filter((m) => m.type === 'ingress-bind' && m.kind === CURSOR_MOVE_INGRESS_KIND);
		expect(binds).toHaveLength(16);

		// Ack all 16 bindings.
		for (const b of binds) sock1.receive({ type: 'ingress-bound', id: b.id });

		const beforeFlush = sock1.sent.length;
		flushRaf();
		const flushed = sock1.sent.slice(beforeFlush);
		const binCount = flushed.filter((f) => f instanceof Uint8Array).length;
		const jsonTopics = flushed
			.filter((f) => typeof f === 'string')
			.map((s) => JSON.parse(s))
			.filter((m) => m.type === 'cursor')
			.map((m) => m.topic);

		expect(binCount).toBe(16);
		expect(jsonTopics).toEqual(['cap-room-16', 'cap-room-17', 'cap-room-18', 'cap-room-19']);
		expect(flushed).toHaveLength(20);

		const beforeReplace = sock1.sent.length;
		move('cap-room-19', { x: 99, y: 100 });
		sock1.receive({ type: 'ingress-ok' });
		flushRaf();
		const replacement = sock1.sent.slice(beforeReplace).map((frame) => JSON.parse(frame));
		expect(replacement.filter((msg) => msg.type === 'ingress-bind')).toEqual([
			{ ...binds[0], target: { topic: 'cap-room-19' } }
		]);
		expect(replacement.filter((msg) => msg.type === 'cursor')).toEqual([
			{ type: 'cursor', topic: 'cap-room-19', data: { x: 99, y: 100 } }
		]);

		sock1.receive({ type: 'ingress-bound', id: binds[0].id });
		const afterReplace = sock1.sent.length;
		move('cap-room-19', { x: 55, y: 66 });
		flushRaf();
		const recycledMove = sock1.sent.slice(afterReplace);
		expect(recycledMove).toHaveLength(1);
		expect(parseBinaryFrame(recycledMove[0])).toMatchObject({ topicId: binds[0].id, seq: 0 });

		// Closing and opening a brand-new connection gets a fresh bounded table (no leaked bindings).
		activeConn.close();
		activeConn = connect({ url: 'ws://app.test/ws' });
		await sleep(10);
		const sock2 = MockIngressSocket.last;
		expect(sock2).not.toBe(sock1);
		sock2.receive({ type: 'ingress-ok' });

		// No stale bindings from sock1 were re-announced onto sock2.
		const staleBinds = sock2.sent
			.filter((f) => typeof f === 'string')
			.map((s) => JSON.parse(s))
			.filter((m) => m.type === 'ingress-bind' && m.kind === CURSOR_MOVE_INGRESS_KIND);
		expect(staleBinds).toHaveLength(0);

		// Moving on a previously-overflow topic now binds cleanly on sock2!
		move('cap-room-19', { x: 99, y: 100 });
		const freshBind = sock2.sent
			.filter((f) => typeof f === 'string')
			.map((s) => JSON.parse(s))
			.find((m) => m.type === 'ingress-bind' && m.kind === CURSOR_MOVE_INGRESS_KIND);
		expect(freshBind?.target).toEqual({ topic: 'cap-room-19' });
		sock2.receive({ type: 'ingress-bound', id: freshBind.id });
		const before2 = sock2.sent.length;
		flushRaf();
		expect(sock2.sent.slice(before2).filter((f) => f instanceof Uint8Array)).toHaveLength(1);
	});

	it('respects ingress volatile backpressure without amplifying with JSON and resumes cleanly once drained', async () => {
		const { flushRaf } = setupMockEnv();
		const { connect } = await import('../src/client.js');
		const { move } = await import('../src/plugins/cursor/client.js');

		activeConn = connect({ url: 'ws://app.test/ws' });
		await sleep(10);
		const sock = MockIngressSocket.last;
		sock.receive({ type: 'ingress-ok' });

		move('bp-room', { x: 1, y: 2 });
		const bind = sock.sent
			.filter((f) => typeof f === 'string')
			.map((s) => JSON.parse(s))
			.find((m) => m.type === 'ingress-bind' && m.kind === CURSOR_MOVE_INGRESS_KIND);
		sock.receive({ type: 'ingress-bound', id: bind.id });
		flushRaf();

		// Above 4 MiB socket backpressure threshold: volatile drop, no JSON fallback amplification.
		sock.bufferedAmount = 5 * 1024 * 1024;
		const beforeDrop = sock.sent.length;
		move('bp-room', { x: 3, y: 4 });
		flushRaf();
		expect(sock.sent.slice(beforeDrop)).toHaveLength(0);

		// Once socket drains below threshold: binary move sends immediately.
		sock.bufferedAmount = 0;
		const beforeResume = sock.sent.length;
		move('bp-room', { x: 5, y: 6 });
		flushRaf();
		const resumed = sock.sent.slice(beforeResume);
		expect(resumed).toHaveLength(1);
		expect(resumed[0]).toBeInstanceOf(Uint8Array);
		// The legacy ingress-ok confirms ingress but not wire.noseq:1, so the
		// frame keeps its explicit zero seq.
		expect(resumed[0].byteLength).toBe(20);
	});

	it.each([
		['a hello-ok that answers wire.noseq:1', { noSeq: true }, 19, CURSOR_MOVE_SCHEMA_VERSION | WIRE_FLAG_NO_SEQ],
		['a hello-ok without noSeq, as a server that predates the short layout sends', {}, 20, CURSOR_MOVE_SCHEMA_VERSION]
	])('omits the zero seq on ingress only after %s', async (_label, fields, bytes, versionByte) => {
		const { flushRaf } = setupMockEnv();
		const { connect } = await import('../src/client.js');
		const { move } = await import('../src/plugins/cursor/client.js');

		activeConn = connect({ url: 'ws://app.test/ws' });
		await sleep(10);
		const sock = MockIngressSocket.last;
		const hello = JSON.parse(sock.sent.find((f) => typeof f === 'string' && f.includes('"hello"')));
		expect(hello.caps).toContain('wire.noseq:1');
		sock.receive({ type: 'hello-ok', t: 1, unsubscribeBatch: true, ingress: true, ...fields });

		move('noseq-room', { x: 1, y: 2 });
		const bind = sock.sent
			.filter((f) => typeof f === 'string')
			.map((m) => JSON.parse(m))
			.find((m) => m.type === 'ingress-bind' && m.kind === CURSOR_MOVE_INGRESS_KIND);
		sock.receive({ type: 'ingress-bound', id: bind.id });
		flushRaf();
		const before = sock.sent.length;
		move('noseq-room', { x: 3, y: 4 });
		flushRaf();
		const [frame] = sock.sent.slice(before);
		expect(frame).toBeInstanceOf(Uint8Array);
		expect(frame.byteLength).toBe(bytes);
		expect(frame[1]).toBe(versionByte);
		expect(parseBinaryFrame(frame)).toMatchObject({ topicId: bind.id, seq: 0 });
	});
});

it('waits for the current ingress announcement to settle before replacing its destination', () => {
	const announcements = [];
	const socket = { readyState: 1, send: (frame) => announcements.push(JSON.parse(frame)) };
	const ingress = withIngress({ _ingress: (create) => create(() => socket, false, true) });
	const first = { topic: 'board-one' };
	const second = { topic: 'board-two' };
	const binding = ingress.bind(CURSOR_MOVE_INGRESS_KIND, first, true);
	const [initial] = announcements;

	expect(initial.target).toEqual(first);
	expect(binding.replace(second)).toBe(false);
	expect(announcements).toEqual([initial]);
	expect(binding.live()).toBe(false);
	ingress.settle(initial.id, true);
	expect(binding.live()).toBe(true);

	expect(binding.replace(second)).toBe(true);
	expect(announcements).toEqual([initial, { ...initial, target: second }]);
	expect(binding.live()).toBe(false);
	ingress.settle(initial.id, true);
	expect(binding.live()).toBe(true);
});

(hasUWS ? describe : describe.skip)('cursor.move:1 through the built native handler', () => {
	let runtime;
	beforeAll(async () => {
		// The in-memory and Vite handlers above register into this same process.
		_resetIngressRegistry();
		runtime = await startRealRuntime({ variant: 'default' });
	}, 60000);
	afterAll(async () => {
		try {
			await runtime?.stop();
		} finally {
			_resetIngressRegistry();
		}
	});

	it('preserves exact coordinates and sender echo after replacing a negotiated cursor move binding', async () => {
		const peer = await connectRealClient(runtime.wsUrl);
		try {
			const topic = 'native-move';
			const tap = '__cursor:' + topic;
			const id = 1;
			peer.send({ type: 'hello', caps: ['wire.ingress:1'] });
			expect(await peer.waitFor((frame) => frame?.type === 'ingress-ok', 4000)).not.toBeNull();
			peer.send({ type: 'subscribe', topic, ref: 1 });
			expect(await peer.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic && frame.ref === 1, 4000)).not.toBeNull();
			peer.send({ type: 'cursor-snapshot', topic });
			const own = await peer.waitFor((frame) => frame?.topic === tap && frame.event === 'you', 4000);
			expect(own).not.toBeNull();

			peer.send({ type: 'ingress-bind', id, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic } });
			expect(await peer.waitFor((frame) => frame?.type === 'ingress-bound' && frame.id === id, 4000)).not.toBeNull();
			const position = { x: 0.1 + 0.2, y: Math.PI };
			peer.ws.send(buildBinaryFrame(CURSOR_MOVE_SCHEMA_VERSION, id, 1, encodeCursorMove(position)));
			const echo = await peer.waitFor((frame) => frame?.topic === tap && frame.event === 'update', 4000);
			expect(echo?.parsed.data).toEqual({ key: own.parsed.data.key, data: position });

			const secondTopic = 'native-move-second-room';
			const secondTap = '__cursor:' + secondTopic;
			peer.send({ type: 'subscribe', topic: secondTopic, ref: 2 });
			expect(await peer.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === secondTopic && frame.ref === 2, 4000)).not.toBeNull();
			peer.send({ type: 'cursor-snapshot', topic: secondTopic });
			const secondOwn = await peer.waitFor((frame) => frame?.topic === secondTap && frame.event === 'you', 4000);
			expect(secondOwn).not.toBeNull();
			const beforeRebind = peer.frames.length;
			peer.send({ type: 'ingress-bind', id, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: secondTopic } });
			await waitUntil(() => peer.frames.slice(beforeRebind).includes(JSON.stringify({ type: 'ingress-bound', id })), 4000);

			const secondPosition = { x: 0.3 + 0.4, y: Math.E };
			peer.ws.send(buildBinaryFrame(CURSOR_MOVE_SCHEMA_VERSION, id, 2, encodeCursorMove(secondPosition)));
			const secondEcho = await peer.waitFor((frame) => frame?.topic === secondTap && frame.event === 'update', 4000);
			expect(secondEcho?.parsed.data).toEqual({ key: secondOwn.parsed.data.key, data: secondPosition });

			peer.send({ type: 'ingress-bind', id: 2, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic: '' } });
			const refused = await peer.waitFor((frame) => frame?.type === 'ingress-refused' && frame.id === 2, 4000);
			expect(refused?.parsed).toEqual({ type: 'ingress-refused', id: 2 });
		} finally {
			peer.close();
		}
	}, 15000);
});

(hasUWS ? it : it.skip)('contains a throwing cursor message hook in the built native handler', async () => {
	const topic = 'native-cursor-hook-failure';
	_resetIngressRegistry();
	let runtime;
	let peer;
	try {
		runtime = await startRealRuntime({ variant: 'hookcrash', env: { CURSOR_MOVE_HOOK_CRASH_TOPIC: topic } });
		peer = await connectRealClient(runtime.wsUrl);
		peer.send({ type: 'hello', caps: ['wire.ingress:1'] });
		expect(await peer.waitFor((frame) => frame?.type === 'ingress-ok', 4000)).not.toBeNull();
		peer.send({ type: 'ingress-bind', id: 1, kind: CURSOR_MOVE_INGRESS_KIND, target: { topic } });
		expect(await peer.waitFor((frame) => frame?.type === 'ingress-bound' && frame.id === 1, 4000)).not.toBeNull();
		const closed = once(peer.ws, 'close');
		peer.ws.send(buildBinaryFrame(CURSOR_MOVE_SCHEMA_VERSION, 1, 1, encodeCursorMove({ x: 1, y: 2 })));
		const [code] = await closed;
		expect(code).toBe(1011);
	} finally {
		peer?.close();
		try {
			await runtime?.stop();
		} finally {
			_resetIngressRegistry();
		}
	}
}, 60000);
