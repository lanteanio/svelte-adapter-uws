// The cursor render worker as a unit: a fake worker scope, a mock WebSocket,
// and fake timers driving the frame fallback (no requestAnimationFrame under
// node, so scheduleFrame rides the 16ms runtime timer).
//
// What is pinned here: the minimal protocol handshake (subprotocol, hello
// caps, snapshot-as-subscribe, NO wire subscribe), the binary and JSON ingest
// arms, the store-parity visibility rule, the viewport wire throttle, the
// roster/feed bridges, reconnect + zombie recycling, and the
// pause/reinit/destroy lifecycle that the transfer-once canvas constraint
// imposes.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { attachCursorWorker, CURSOR_SUBPROTOCOL } from '../src/plugins/cursor/cursor-worker.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';
import { CURSOR_LANE_SUBPROTOCOL } from '../src/runtime/utils.js';
import { buildBinaryFrame } from '../src/runtime/wire.js';
import { WIRE_REVISION } from '../src/runtime/utils/wire-revision.js';
import {
	encodeCursor,
	CursorEncodeDict,
	CURSOR_CAPABILITY,
	CURSOR_CAPABILITY_DICT,
	CURSOR_SCHEMA_VERSION,
	CURSOR_SCHEMA_VERSION_DICT
} from '../src/plugins/cursor/codec.js';

let sockets;

class MockWebSocket {
	constructor(url, protocols) {
		this.url = url;
		this.protocols = protocols;
		this.readyState = 0;
		this.sent = [];
		this.onopen = null;
		this.onmessage = null;
		this.onclose = null;
		this.onerror = null;
		sockets.push(this);
	}
	send(s) { this.sent.push(s); }
	close(code) {
		this.readyState = 3;
		if (this.onclose) this.onclose({ code });
	}
	open(welcome = true) {
		this.readyState = 1;
		if (this.onopen) this.onopen();
		if (welcome) this.message(JSON.stringify({ type: 'welcome', sessionId: 'cursor', wireRevision: WIRE_REVISION }));
	}
	message(data) { if (this.onmessage) this.onmessage({ data }); }
}

function mock2dCtx() {
	return {
		ops: [],
		fillStyles: [],
		set fillStyle(v) { this.fillStyles.push(v); },
		get fillStyle() { return this.fillStyles[this.fillStyles.length - 1]; },
		globalCompositeOperation: 'source-over',
		clearRect(...a) { this.ops.push(['clearRect', ...a]); },
		beginPath() {},
		arc(...a) { this.ops.push(['arc', ...a]); },
		fill() {},
		drawImage() {}
	};
}

function mockCanvas() {
	const ctx = mock2dCtx();
	return { width: 0, height: 0, ctx, getContext: (t) => (t === '2d' ? ctx : null) };
}

function makeScope() {
	return { posted: [], postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }, onmessage: null };
}

const sleepFrames = (n = 1) => vi.advanceTimersByTime(17 * n);
const sentJson = (sock) => sock.sent.map((s) => { try { return JSON.parse(s); } catch { return null; } });
const arcs = (canvas) => canvas.ctx.ops.filter((o) => o[0] === 'arc');

function toArrayBuffer(u8) {
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

let realWebSocket;

beforeEach(() => {
	vi.useFakeTimers();
	sockets = [];
	realWebSocket = globalThis.WebSocket;
	globalThis.WebSocket = MockWebSocket;
});

afterEach(() => {
	vi.useRealTimers();
	if (realWebSocket === undefined) delete globalThis.WebSocket;
	else globalThis.WebSocket = realWebSocket;
});

function boot(opts = {}) {
	const scope = makeScope();
	const canvas = mockCanvas();
	const ctrl = attachCursorWorker(scope);
	ctrl.handleMessage({
		type: 'init', mountId: 42,
		topic: 't',
		url: 'ws://test/ws',
		canvas,
		gpu: 'canvas2d',
		devicePixelRatio: 1,
		...opts
	});
	return { scope, canvas, ctrl, sock: () => sockets[sockets.length - 1] };
}

function openWithBoard(ctrl, sock) {
	sock.open();
	ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 100, h: 100, zoom: 1 } });
	sock.message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [{ key: 'a', user: { name: 'Ada' } }] }));
	sock.message(JSON.stringify({ topic: '__cursor:t', event: 'update', data: { key: 'a', data: { x: 5, y: 6 } } }));
}

describe('a canvas that arrives after init', () => {
	it.each(['before', 'after'])('is drawn with what the worker collected %s it knows the viewport', (order) => {
		const { ctrl, sock } = boot({ canvas: undefined });
		const canvas = mockCanvas();
		if (order === 'before') ctrl.handleMessage({ type: 'canvas', canvas });
		openWithBoard(ctrl, sock());
		sleepFrames(3);
		if (order === 'after') {
			expect(ctrl._renderer).toBe(null);
			ctrl.handleMessage({ type: 'canvas', canvas });
		}
		expect([canvas.width, canvas.height]).toEqual([100, 100]);
		sleepFrames();
		expect(arcs(canvas).at(-1).slice(1, 3)).toEqual([5, 6]);
	});
});

describe('handshake', () => {
	it('dials with the cursor lane subprotocol - the exact token the admission gate reads', () => {
		const { sock } = boot();
		expect(sock().protocols).toEqual([CURSOR_SUBPROTOCOL]);
		expect(CURSOR_SUBPROTOCOL).toBe(CURSOR_LANE_SUBPROTOCOL);
	});

	it('after a compatible welcome sends hello with the cursor and liveness caps, then the snapshot request', () => {
		const { ctrl, sock } = boot();
		sock().open(false);
		ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 10, h: 10, zoom: 1 } });
		expect(sock().sent).toEqual([]);
		sock().message(JSON.stringify({ type: 'welcome', sessionId: 'cursor', wireRevision: WIRE_REVISION }));
		const frames = sentJson(sock());
		expect(frames[0]).toEqual({ type: 'hello', wireRevision: WIRE_REVISION, caps: [CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT, 'liveness:1'] });
		expect(frames[1]).toEqual({ type: 'cursor-snapshot', topic: 't' });
		expect(frames[2].type).toBe('cursor-viewport');
		expect(sentJson(sock()).some((f) => f && (f.type === 'subscribe' || f.type === 'subscribe-batch'))).toBe(false);
	});

	it.each([
		['old welcome', JSON.stringify({ type: 'welcome', sessionId: 's' }), null],
		['new welcome', JSON.stringify({ type: 'welcome', sessionId: 's', wireRevision: WIRE_REVISION + 1 }), WIRE_REVISION + 1],
		['invalid version', JSON.stringify({ type: 'welcome', sessionId: 's', wireRevision: String(WIRE_REVISION) }), null]
	])('refuses a first frame with %s and backs off until a compatible welcome', (_label, data, serverRevision) => {
		const { scope, ctrl, sock } = boot({ subscribeBase: true });
		for (let i = 0; i < 2; i++) {
			const current = sock();
			current.open(false);
			current.message(data);
			current.message(JSON.stringify({ type: 'welcome', sessionId: 'late', wireRevision: WIRE_REVISION }));
			expect(current.sent).toEqual([]);
			expect(current.readyState).toBe(3);
			expect(ctrl._state.userMap.size).toBe(0);
			expect(scope.__cursorWorkerDebug.reconnectAttempts).toBe(i + 1);
			expect(scope.posted.at(-1).msg).toEqual({
				type: 'wire-mismatch', topic: 't', mountId: 42, wireMismatch: { clientRevision: WIRE_REVISION, serverRevision }
			});
			vi.advanceTimersByTime(15000);
			expect(sockets).toHaveLength(i + 2);
		}
		sock().open();
		expect(scope.__cursorWorkerDebug.reconnectAttempts).toBe(0);
		expect(sentJson(sock()).map((msg) => msg.type)).toEqual(['hello', 'subscribe']);
		expect(scope.posted.at(-1).msg).toEqual({ type: 'wire-mismatch', topic: 't', mountId: 42, wireMismatch: null, serverRevision: WIRE_REVISION });
	});

	it('serves a custom server that never sends a welcome', () => {
		const { ctrl, sock } = boot();
		const silent = sock();
		silent.open(false);
		expect(silent.sent).toEqual([]);
		vi.advanceTimersByTime(1000);
		expect(sentJson(silent).map((msg) => msg.type)).toEqual(['hello', 'cursor-snapshot']);
		silent.message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [{ key: 'a', user: {} }] }));
		expect(ctrl._state.userMap.size).toBe(1);
	});

	it('reads a first frame that is not a welcome, and nothing after a late incompatible one', () => {
		const first = boot();
		first.sock().open(false);
		first.sock().message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [{ key: 'a', user: {} }] }));
		expect(first.ctrl._state.userMap.size).toBe(1);
		const slow = boot();
		const late = slow.sock();
		late.open(false);
		vi.advanceTimersByTime(1000);
		late.message(JSON.stringify({ type: 'welcome', sessionId: 's' }));
		late.message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [{ key: 'a', user: {} }] }));
		expect(late.readyState).toBe(3);
		expect(slow.ctrl._state.userMap.size).toBe(0);
		expect(slow.scope.posted.at(-1).msg.wireMismatch).toEqual({ clientRevision: WIRE_REVISION, serverRevision: null });
	});

	it('waits for its own matching base acknowledgement and reauthorizes on reconnect', () => {
		const { ctrl, sock } = boot({ subscribeBase: true });
		const snapshot = { type: 'cursor-snapshot', topic: 't' };
		sock().open();
		expect(sentJson(sock())[1]).toEqual({ type: 'subscribe', topic: 't', ref: 1 });
		sock().message(JSON.stringify({ type: 'subscribed', topic: 'other', ref: 1 }));
		sock().message(JSON.stringify({ type: 'subscribed', topic: 't', ref: 2 }));
		expect(sentJson(sock())).not.toContainEqual(snapshot);
		const ack = JSON.stringify({ type: 'subscribed', topic: 't', ref: 1 });
		sock().message(ack);
		sock().message(ack);
		expect(sentJson(sock()).filter(frame => frame.type === 'cursor-snapshot')).toEqual([snapshot]);

		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [{ key: 'a', user: {} }] }));
		expect(ctrl._state.userMap.size).toBe(1);
		sock().close();
		vi.advanceTimersByTime(4000);
		sock().open();
		expect(sentJson(sock())[1]).toEqual({ type: 'subscribe', topic: 't', ref: 1 });
		sock().message(JSON.stringify({ type: 'subscribe-denied', topic: 't', ref: 1, reason: 'FORBIDDEN' }));
		expect(sentJson(sock())).not.toContainEqual(snapshot);
		expect(ctrl._state.userMap.size).toBe(0);
		ctrl.handleMessage({ type: 'pause' });
		expect(sock().readyState).toBe(3);
	});
});

describe('ingest', () => {
	it('applies JSON cursor events and renders only roster-known cursors (store-parity rule)', () => {
		const { ctrl, canvas, sock } = boot();
		openWithBoard(ctrl, sock());
		// A position whose user never arrived stays invisible.
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'update', data: { key: 'ghost', data: { x: 9, y: 9 } } }));
		sleepFrames(2);
		expect(ctrl._state.positionMap.size).toBe(2);
		expect(arcs(canvas)).toHaveLength(1);
		expect(arcs(canvas)[0].slice(1, 3)).toEqual([5, 6]);
	});

	it('decodes full-string binary frames after the wire-id announce', () => {
		const { ctrl, sock } = boot();
		sock().open();
		sock().message(JSON.stringify({ type: 'wire-id', topic: '__cursor:t', id: 7 }));
		const frame = buildBinaryFrame(CURSOR_SCHEMA_VERSION, 7, 0, encodeCursor('update', { key: 'a', data: { x: 1.5, y: 2.5 } }));
		sock().message(toArrayBuffer(frame));
		expect(ctrl._state.positionMap.get('a')).toEqual({ x: 1.5, y: 2.5 });
		expect(ctrl._wireIds.get(7)).toBe('__cursor:t');
	});

	it('decodes short-id dictionary frames against its per-connection dictionary', () => {
		const { ctrl, sock } = boot();
		sock().open();
		sock().message(JSON.stringify({ type: 'wire-id', topic: '__cursor:t', id: 1 }));
		const enc = new CursorEncodeDict();
		// First frame interns the key (KEY-ASSIGN), second references it.
		const f1 = buildBinaryFrame(CURSOR_SCHEMA_VERSION_DICT, 1, 0, encodeCursor('update', { key: 'mover', data: { x: 1, y: 1 } }, enc));
		const f2 = buildBinaryFrame(CURSOR_SCHEMA_VERSION_DICT, 1, 0, encodeCursor('update', { key: 'mover', data: { x: 2, y: 2 } }, enc));
		sock().message(toArrayBuffer(f1));
		sock().message(toArrayBuffer(f2));
		expect(ctrl._state.positionMap.get('mover')).toEqual({ x: 2, y: 2 });
	});

	it('drops binary frames for unknown topic ids and oversized frames of both kinds', () => {
		const { ctrl, sock } = boot();
		sock().open();
		const frame = buildBinaryFrame(CURSOR_SCHEMA_VERSION, 99, 0, encodeCursor('update', { key: 'a', data: { x: 1, y: 1 } }));
		sock().message(toArrayBuffer(frame)); // no wire-id for 99
		sock().message(new ArrayBuffer(1048577));
		sock().message('x'.repeat(1048577));
		sock().message('{not json');
		expect(ctrl._state.positionMap.size).toBe(0);
	});
});

describe('viewport wire', () => {
	it('sends the rect immediately, then time-gates with a trailing latest-wins send', () => {
		const { ctrl, sock } = boot();
		sock().open();
		ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 100, h: 100, zoom: 1 } });
		let vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(1);

		ctrl.handleMessage({ type: 'viewport', rect: { x: 10, y: 0, w: 100, h: 100, zoom: 1 } });
		ctrl.handleMessage({ type: 'viewport', rect: { x: 20, y: 0, w: 100, h: 100, zoom: 1 } });
		vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(1); // still gated

		vi.advanceTimersByTime(110);
		vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(2);
		expect(vp[1].rect.x).toBe(20); // latest rect won the trailing edge

		vi.advanceTimersByTime(200);
		ctrl.handleMessage({ type: 'viewport', rect: { x: 20, y: 0, w: 100, h: 100, zoom: 1 } });
		vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(2); // unchanged rect never re-sends
	});

	it('rejects malformed rects', () => {
		const { ctrl } = boot();
		ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: -5, h: 10 } });
		ctrl.handleMessage({ type: 'viewport', rect: { x: 'a', y: 0, w: 5, h: 10 } });
		expect(ctrl._rect).toBe(null);
	});

	it('viewport throttle uses monotonic time immune to backward wall-clock steps and sends immediately at mono=0', () => {
		let wall = 1_000_000;
		let mono = 0;
		setRuntimeEnv({ clock: { now: () => wall, monotonic: () => mono, wallEpoch: () => wall } });
		try {
			const { ctrl, sock } = boot();
			const s = sock();
			s.open();
			// First viewport sends immediately even when monotonic clock starts at 0.
			ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 100, h: 100, zoom: 1 } });
			const vpCount = () => sentJson(s).filter((m) => m.type === 'cursor-viewport').length;
			expect(vpCount()).toBe(1);

			// Backward wall-clock NTP step (-1 hour) must NOT stall subsequent throttled updates.
			wall -= 3_600_000;
			mono += 100;
			ctrl.handleMessage({ type: 'viewport', rect: { x: 10, y: 0, w: 100, h: 100, zoom: 1 } });
			expect(vpCount()).toBe(2);
		} finally {
			resetRuntimeEnv();
		}
	});

	it('resends the current viewport when catalog lands after slow subscribe admission and after reconnect', () => {
		const { ctrl, sock } = boot();
		const rect = { x: 15, y: 25, w: 300, h: 200, zoom: 1 };
		ctrl.handleMessage({ type: 'viewport', rect });
		sock().open();
		let vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(1);

		// Catalog lands within the 100 ms throttle window: worker must still
		// resend immediately because the earlier frame may have preceded tap install.
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [] }));
		vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(2);
		expect(vp[1].rect).toEqual(rect);

		// Ordinary updates do not trigger duplicate viewport frames.
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'update', data: { key: 'a', data: { x: 1, y: 2 } } }));
		vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(2);

		// Reconnect sends on open and again when the new socket's catalog arrives.
		sock().close();
		vi.advanceTimersByTime(4000);
		sock().open();
		expect(sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport')).toHaveLength(1);
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [] }));
		vp = sentJson(sock()).filter((f) => f && f.type === 'cursor-viewport');
		expect(vp).toHaveLength(2);
		expect(vp[1].rect).toEqual(rect);
	});
});

describe('roster and feed bridges', () => {
	it('posts roster deltas on catalog/join/remove', () => {
		const { scope, ctrl, sock } = boot();
		void ctrl;
		sock().open();
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'catalog', data: [{ key: 'a', user: { n: 1 } }] }));
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'join', data: { key: 'b', user: { n: 2 } } }));
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'remove', data: { key: 'a' } }));
		const rosters = scope.posted.filter((p) => p.msg.type === 'roster').map((p) => p.msg.users);
		expect(rosters).toHaveLength(3);
		expect(rosters[1]).toEqual([['a', { n: 1 }], ['b', { n: 2 }]]);
		expect(rosters[2]).toEqual([['b', { n: 2 }]]);
	});

	it('samples in-view positions at the feed rate with transferred buffers carrying BOARD coordinates', () => {
		const { scope, ctrl, sock } = boot({ feedRate: 10 });
		openWithBoard(ctrl, sock());
		ctrl.handleMessage({ type: 'viewport', rect: { x: 2, y: 2, w: 100, h: 100, zoom: 2 } });
		vi.advanceTimersByTime(100);
		const feeds = scope.posted.filter((p) => p.msg.type === 'feed');
		expect(feeds.length).toBeGreaterThanOrEqual(1);
		const f = feeds[feeds.length - 1];
		expect(f.msg.keys).toEqual(['a']);
		// Board coordinates, NOT the zoom-transformed view coordinates.
		expect(Array.from(f.msg.positions)).toEqual([5, 6]);
		expect(f.transfer).toContain(f.msg.positions.buffer);
		expect(f.transfer).toContain(f.msg.colors.buffer);
	});

	it('excludes hidden cursors from render AND feed', () => {
		const { scope, ctrl, canvas, sock } = boot({ feedRate: 10 });
		openWithBoard(ctrl, sock());
		ctrl.handleMessage({ type: 'config', colors: [], hidden: ['a'] });
		sleepFrames(2);
		expect(arcs(canvas)).toHaveLength(0);
		vi.advanceTimersByTime(100);
		const feeds = scope.posted.filter((p) => p.msg.type === 'feed');
		expect(feeds[feeds.length - 1].msg.keys).toEqual([]);
	});

	it('applies color overrides from config', () => {
		const { ctrl, canvas, sock } = boot();
		openWithBoard(ctrl, sock());
		ctrl.handleMessage({ type: 'config', colors: [['a', 0x11223344]], hidden: [] });
		sleepFrames(2);
		expect(canvas.ctx.fillStyles).toContain('rgba(17,34,51,' + (0x44 / 255) + ')');
	});
});

describe('connection lifecycle', () => {
	it('does not dial at once after a drain advisory longer than a timer', () => {
		const { ctrl, sock } = boot();
		openWithBoard(ctrl, sock());
		sock().message(JSON.stringify({ type: 'reconnect', afterMs: 1e12, windowMs: 1000 }));
		sock().close(1001);
		// A fake timer runs a longer delay at once, as browsers do.
		vi.advanceTimersByTime(60_000);
		expect(sockets).toHaveLength(1);
	});

	it('reconnects on close with backoff, resending hello + snapshot and resetting wire state', () => {
		const { ctrl, sock } = boot();
		sock().open();
		sock().message(JSON.stringify({ type: 'wire-id', topic: '__cursor:t', id: 4 }));
		expect(ctrl._wireIds.size).toBe(1);

		sock().close();
		expect(sockets).toHaveLength(1); // backoff pending, nothing yet
		vi.advanceTimersByTime(4000); // attempt 0: <= 3000 * 1.25
		expect(sockets).toHaveLength(2);
		expect(ctrl._wireIds.size).toBe(0); // per-connection state reset
		sockets[1].open();
		const frames = sentJson(sockets[1]);
		expect(frames[0].type).toBe('hello');
		expect(frames[1]).toEqual({ type: 'cursor-snapshot', topic: 't' });
	});

	it.each([4401, 4403, 1008])('stops the worker on terminal close %i even during a drain', (code) => {
		const { ctrl, sock } = boot();
		openWithBoard(ctrl, sock());
		sock().message(JSON.stringify({ type: 'reconnect', windowMs: 1000 }));
		sock().close(code);
		vi.advanceTimersByTime(60_000);
		expect(sockets).toHaveLength(1);
		expect(ctrl._state.positionMap.size).toBe(0);
		expect(ctrl._phase).toBe('paused');
	});

	it('honors a fresh drain window once, starting at close, and expires a stale one', () => {
		const { sock } = boot();
		sock().open();
		const advisory = JSON.stringify({ type: 'reconnect', afterMs: 8000, windowMs: 1000 });
		sock().message(advisory);
		vi.advanceTimersByTime(10_000);
		expect(sockets).toHaveLength(1);
		sock().close(1001);
		vi.advanceTimersByTime(7999);
		expect(sockets).toHaveLength(1);
		vi.advanceTimersByTime(1001);
		expect(sockets).toHaveLength(2);
		sock().open();
		sock().message(advisory);
		vi.advanceTimersByTime(15_000);
		sock().close(1001);
		vi.advanceTimersByTime(4000);
		expect(sockets).toHaveLength(3);
	});

	it('backs off after a throttled close', () => {
		const { sock } = boot();
		sock().open();
		sock().close(4429);
		vi.advanceTimersByTime(60_000);
		expect(sockets).toHaveLength(1);
		vi.advanceTimersByTime(140_000);
		expect(sockets).toHaveLength(2);
	});

	it.each([{ type: 'liveness' }, { type: 'hello-ok', liveness: true }])('probes only after confirmation, accepts any reply, and resets on reconnect (%j)', (confirmation) => {
		const { sock } = boot();
		const probes = () => sentJson(sock()).filter((f) => f.type === 'liveness').length;
		sock().open();
		vi.advanceTimersByTime(40_000);
		expect(probes()).toBe(0);
		sock().message(JSON.stringify(confirmation));
		vi.advanceTimersByTime(35_000);
		expect(probes()).toBe(1);
		sock().message(JSON.stringify({ topic: '__cursor:t', event: 'remove', data: { key: 'p' } }));
		vi.advanceTimersByTime(35_000);
		expect(probes()).toBe(2);
		vi.advanceTimersByTime(20_000);
		expect(sockets).toHaveLength(2);
		sock().open();
		vi.advanceTimersByTime(40_000);
		expect(probes()).toBe(0);
	});

	it('recycles a half-dead socket via the zombie check', () => {
		const { sock } = boot();
		sock().open();
		const first = sock();
		vi.advanceTimersByTime(200_000); // no inbound traffic for > 150s
		expect(first.readyState).toBe(3);
		expect(sockets.length).toBeGreaterThan(1); // reconnect already scheduled + fired
	});

	it('pause closes the socket, clears state, blanks the surface, and stops reconnecting', () => {
		const { ctrl, canvas, sock } = boot();
		openWithBoard(ctrl, sock());
		sleepFrames(2);
		expect(arcs(canvas)).toHaveLength(1);
		const before = sockets.length;

		canvas.ctx.ops.length = 0;
		ctrl.handleMessage({ type: 'pause' });
		expect(ctrl._phase).toBe('paused');
		expect(ctrl._state.positionMap.size).toBe(0);
		expect(canvas.ctx.ops.some((o) => o[0] === 'clearRect')).toBe(true);
		expect(arcs(canvas)).toHaveLength(0);
		vi.advanceTimersByTime(60_000);
		expect(sockets).toHaveLength(before); // no reconnect while paused
	});

	it('re-init after pause resumes on the kept canvas - including on a NEW topic, with config cleared', () => {
		const { ctrl, canvas, sock } = boot();
		openWithBoard(ctrl, sock());
		ctrl.handleMessage({ type: 'config', colors: [['a', 0x11223344]], hidden: [] });
		ctrl.handleMessage({ type: 'pause' });

		// No canvas on re-init: the surface was transferred once and is kept.
		ctrl.handleMessage({ type: 'init', topic: 'other', url: 'ws://test/ws', gpu: 'canvas2d', devicePixelRatio: 1 });
		const fresh = sockets[sockets.length - 1];
		fresh.open();
		expect(sentJson(fresh)[1]).toEqual({ type: 'cursor-snapshot', topic: 'other' });

		ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 100, h: 100, zoom: 1 } });
		fresh.message(JSON.stringify({ topic: '__cursor:other', event: 'catalog', data: [{ key: 'a', user: {} }] }));
		fresh.message(JSON.stringify({ topic: '__cursor:other', event: 'update', data: { key: 'a', data: { x: 1, y: 1 } } }));
		canvas.ctx.fillStyles.length = 0;
		sleepFrames(2);
		// Old topic's color override must not leak onto the new topic's keys.
		expect(canvas.ctx.fillStyles).not.toContain('rgba(17,34,51,' + (0x44 / 255) + ')');
		expect(arcs(canvas).length).toBeGreaterThan(0);
	});

	it('re-init on a NEW topic clears the old board viewport: nothing renders until the new rect arrives', () => {
		const { ctrl, canvas, sock } = boot();
		openWithBoard(ctrl, sock());
		expect(ctrl._rect).not.toBe(null);
		ctrl.handleMessage({ type: 'pause' });
		ctrl.handleMessage({ type: 'init', topic: 'elsewhere', url: 'ws://test/ws', gpu: 'canvas2d', devicePixelRatio: 1 });
		expect(ctrl._rect).toBe(null);

		const fresh = sockets[sockets.length - 1];
		fresh.open();
		fresh.message(JSON.stringify({ topic: '__cursor:elsewhere', event: 'catalog', data: [{ key: 'a', user: {} }] }));
		fresh.message(JSON.stringify({ topic: '__cursor:elsewhere', event: 'update', data: { key: 'a', data: { x: 1, y: 1 } } }));
		canvas.ctx.ops.length = 0;
		sleepFrames(2);
		expect(arcs(canvas)).toHaveLength(0); // no rect, no paint
		ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 50, h: 50, zoom: 1 } });
		sleepFrames(2);
		expect(arcs(canvas)).toHaveLength(1);
	});

	it('a device-pixel-ratio change rides the viewport message and rescales the renderer', () => {
		const { ctrl, canvas, sock } = boot();
		openWithBoard(ctrl, sock());
		sleepFrames(2);
		expect(arcs(canvas)[0].slice(1, 3)).toEqual([5, 6]); // dpr 1

		canvas.ctx.ops.length = 0;
		ctrl.handleMessage({ type: 'viewport', rect: { x: 0, y: 0, w: 100, h: 100, zoom: 1 }, dpr: 2 });
		sleepFrames(2);
		expect(canvas.width).toBe(200); // surface rescaled to device pixels
		expect(arcs(canvas)[0].slice(1, 3)).toEqual([10, 12]); // coords now at dpr 2
	});

	it('destroy is terminal: state gone, later messages ignored', () => {
		const { ctrl, sock } = boot();
		sock().open();
		ctrl.handleMessage({ type: 'destroy' });
		expect(ctrl._phase).toBe('destroyed');
		const count = sockets.length;
		ctrl.handleMessage({ type: 'init', topic: 't2', url: 'ws://test/ws' });
		expect(sockets).toHaveLength(count);
	});
});
