// Client-side tests for createSmoothChannel: option validation, the
// sync-on-open lifecycle (topic binding, self identity, basis adoption),
// command prediction + frame-batched flushing, ack/update/remove ingest with
// own-key suppression, overflow recovery, and teardown. The transport is
// injected (scripted sync replies, recorded command batches); inbound frames
// are driven through the singleton connection's mocked socket, the same
// harness shape as cursor-handle.test.js.

import { describe, it, expect, afterAll, beforeEach, afterEach, vi, onTestFinished } from 'vitest';
import { lateErrors } from './helpers/late-errors.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';

class MockWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor(url) {
		this.url = url;
		this.readyState = MockWebSocket.CONNECTING;
		this._sent = [];
		this.binaryType = 'blob';
		MockWebSocket._last = this;
		queueMicrotask(() => {
			if (this.readyState === MockWebSocket.CONNECTING) {
				this.readyState = MockWebSocket.OPEN;
				this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
			}
		});
	}
	send(data) {
		this._sent.push(data);
	}
	close(code = 1000, reason = '') {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.({ code, reason });
	}
	emit(obj) {
		this.onmessage?.({ data: JSON.stringify(obj) });
	}
}

globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: 'localhost:5173' } });
globalThis.requestAnimationFrame = /** @type {any} */ ((cb) => setTimeout(cb, 0));
globalThis.cancelAnimationFrame = /** @type {any} */ ((h) => clearTimeout(h));

const clientModule = await import('../src/client.js');
const connection = await import('../src/client-connection.js');
afterAll(() => connection.singleton?.close());
const { createSmoothChannel, createSharedRandom: clientCreateSharedRandom, SMOOTH_FRESHNESS } = await import('../src/plugins/smooth/client.js');
const { SmoothEncodeDict, encodeSmooth, SMOOTH_SCHEMA_VERSION } = await import('../src/plugins/smooth/codec.js');
const { buildBinaryFrame } = await import('../src/runtime/wire.js');
const { createSharedRandom: randomCreateSharedRandom } = await import('../src/plugins/smooth/random.js');

const flush = (ms = 15) => new Promise((r) => setTimeout(r, ms));

describe('createSharedRandom export', () => {
	it('the smooth client entry re-exports the same generator as the random subpath', () => {
		expect(clientCreateSharedRandom).toBe(randomCreateSharedRandom);
	});
});

const applyMove = (s, c) => ({ x: s.x + (c.dx || 0), y: s.y + (c.dy || 0) });

/** Fire a 'shot' event on a firing command; move regardless. */
const fireApply = (s, c, ctx) => {
	if (c.fire) ctx.emitEvent('shot', { x: s.x, y: s.y, dir: c.dir });
	return { x: s.x + (c.dx || 0), y: s.y + (c.dy || 0) };
};

let topicCounter = 0;

/** A scripted transport: canned sync replies, recorded command batches. */
function makeTransport(overrides = {}) {
	const name = 'st-' + topicCounter++;
	const t = {
		name,
		sent: [],
		shots: [],
		syncs: 0,
		sendCommand(batch) {
			t.sent.push(batch);
		},
		sendShoot(payload) {
			t.shots.push(payload);
		},
		sync() {
			t.syncs++;
			return Promise.resolve({
				topic: name,
				t: Date.now(),
				you: 'me',
				ack: 0,
				states: [
					{ key: 'me', state: { x: 0, y: 0 } },
					{ key: 'other', state: { x: 5, y: 5 } }
				],
				...overrides
			});
		}
	};
	return t;
}

function makeChannel(transport, extra = {}) {
	return createSmoothChannel({
		apply: applyMove,
		initial: { x: 0, y: 0 },
		transport,
		...extra
	});
}

const wire = (t) => '__smooth:' + t.name;

beforeEach(async () => {
	try {
		clientModule.connect().close();
	} catch {
		/* no singleton yet */
	}
	MockWebSocket._last = null;
	clientModule.connect({ url: 'ws://localhost:5173/ws' });
	await flush(2);
});

describe('option validation', () => {
	const transport = { sendCommand() {}, sync: async () => null };
	it('rejects missing apply, initial, and transport', () => {
		expect(() => createSmoothChannel()).toThrow('options object');
		expect(() => createSmoothChannel({ initial: {}, transport })).toThrow('apply');
		expect(() => createSmoothChannel({ apply: applyMove, transport })).toThrow('initial');
		expect(() => createSmoothChannel({ apply: applyMove, initial: {} })).toThrow('transport');
	});
	it('rejects malformed knobs eagerly', () => {
		const base = { apply: applyMove, initial: {}, transport };
		expect(() => createSmoothChannel({ ...base, computeError: 5 })).toThrow('computeError');
		expect(() => createSmoothChannel({ ...base, smoothTimeMs: -1 })).toThrow('smoothTimeMs');
		expect(() => createSmoothChannel({ ...base, windowCap: 0 })).toThrow('windowCap');
		expect(() => createSmoothChannel({ ...base, interpolationMs: 'fast' })).toThrow('interpolationMs');
		expect(() => createSmoothChannel({ ...base, cmdRate: -2 })).toThrow('cmdRate');
	});
});

describe('sync lifecycle', () => {
	it('syncs on open, adopts the identity and basis, and binds the wire topic', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		expect(t.syncs).toBe(1);
		expect(ch.self).toBe('me');
		expect(ch.topic).toBe(wire(t));
		expect(ch.predicted).toEqual({ x: 0, y: 0 });
		// now() reads the sync round trip's seed even with no render loop
		// (a headless channel still stamps with the synced clock).
		const est = ch.now();
		expect(Math.abs(est - Date.now())).toBeLessThan(1000);
		expect(ch.stats().clockSynced).toBe(true);
		ch.destroy();
	});

	it('completes the sync handler when the server replies with cells mode', async () => {
		// The cells branch assigned to an undeclared name, which is a
		// ReferenceError in a module - and the sync chain ends in an empty catch
		// commented "a failed sync (offline, server restarting)", so the whole
		// handler aborted SILENTLY and the failure was misattributed to the
		// network. Everything after that line never ran: the cell sink was never
		// registered, the clock never seeded, the catalog never applied. Cells
		// mode was entirely non-functional on the client.
		//
		// `self` is assigned BEFORE that line and the clock is seeded AFTER it,
		// so the pair distinguishes "the handler ran" from "the handler started".
		const t = makeTransport({ cells: 1 });
		const ch = makeChannel(t);
		await flush();

		expect(t.syncs).toBe(1);
		expect(ch.self).toBe('me');
		const est = ch.now();
		expect(Math.abs(est - Date.now()), 'sync aborted before seeding the clock').toBeLessThan(1000);
		expect(ch.stats().clockSynced).toBe(true);
		expect(ch.topic).toBe(wire(t));
		ch.destroy();
	});

	it('applies every entry when a group exceeds the compact cell limit and arrives as JSON', async () => {
		const t = makeTransport({ cells: 1 });
		const ch = makeChannel(t, { mode: 'pull' });
		try {
			await flush();
			const rows = new Map();
			const sample = () => {
				rows.clear();
				ch.sample((key, _x, _y, state) => rows.set(key, state));
				return rows;
			};
			expect(sample().has('other')).toBe(true);
			MockWebSocket._last.emit({
				topic: '__smoothcell:' + t.name + '#0,0', event: 'cell-batch',
				data: {
					t: Date.now(),
					updates: [{ key: 'p', data: { hp: 8 } }],
					removes: [...Array(65535).fill('inactive'), 'other']
				}
			});
			expect(sample()).toEqual(new Map([['p', { hp: 8 }]]));
		} finally {
			ch.destroy();
		}
	});

	it('feeds the announced identity to apply as ctx.key (null before the reply)', async () => {
		const keys = [];
		const t = makeTransport();
		const ch = makeChannel(t, {
			apply: (s, c, ctx) => {
				keys.push(ctx.key);
				return { x: s.x + (c.dx || 0), y: s.y };
			}
		});
		// Before the sync reply the identity is unknown.
		ch.command({ dx: 1 });
		expect(keys).toEqual([null]);
		await flush();
		// The queued input replays against the newly learned basis and key.
		expect(keys).toEqual([null, 'me']);
		ch.command({ dx: 1 });
		expect(keys).toEqual([null, 'me', 'me']);
		ch.destroy();
	});

	it('adopts the server ack watermark so older acks are ignored', async () => {
		const t = makeTransport({ ack: 7 });
		const ch = makeChannel(t);
		await flush();
		MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id: 5, state: { x: 99, y: 0 }, t: Date.now() } });
		expect(ch.predicted).toEqual({ x: 0, y: 0 });
		ch.destroy();
	});

	it('resync() re-requests the catalog', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		ch.resync();
		await flush();
		expect(t.syncs).toBe(2);
		ch.destroy();
	});
});

describe('commands during sync', () => {
	function heldTransport() {
		const t = makeTransport();
		const replies = [];
		t.sync = () => {
			const pending = Promise.withResolvers();
			replies.push(pending);
			return pending.promise;
		};
		return { t, replies, reply: { topic: t.name, you: 'me', states: [{ key: 'me', state: { x: 10, y: 0 } }] } };
	}

	it('holds the headless flush and rebases queued inputs without repeating local events', async () => {
		const { t, replies, reply } = heldTransport();
		const ch = makeChannel(t, { apply: fireApply });
		try {
			const events = [];
			ch.onEvent(e => events.push(e.key));
			ch.command({ dx: 1, fire: true });
			ch.command({ dx: 2 });
			await flush(45);
			expect(ch.predicted.x).toBe(3);
			expect(t.sent).toEqual([]);
			replies[0].resolve({ ...reply, ack: 50 });
			await vi.waitFor(() => expect(t.sent).toHaveLength(1));
			expect(ch.predicted.x).toBe(13);
			expect(events).toEqual(['1:0']);
			expect(t.sent).toEqual([[{ id: 1, cmd: { dx: 1, fire: true } }, { id: 2, cmd: { dx: 2 } }]]);
			MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id: 2, state: { x: 12, y: 0 } } });
			expect(ch.predicted.x).toBe(12);
		} finally { ch.destroy(); }
	});

	it('sends a held command even if local replay against the catalog throws', async () => {
		const { t, replies, reply } = heldTransport();
		const ch = makeChannel(t, {
			mode: 'pull',
			apply(state, cmd, ctx) {
				if (!ctx.firstTime) throw new Error('cannot replay');
				return applyMove(state, cmd);
			}
		});
		try {
			ch.command({ dx: 1 });
			await flush();
			replies[0].resolve(reply);
			await flush();
			ch.sample();
			expect(t.sent).toEqual([[{ id: 1, cmd: { dx: 1 } }]]);
			expect(ch.predicted.x).toBe(10);
		} finally { ch.destroy(); }
	});

	it('requires the current socket reply even if an old resync settles after reconnect', async () => {
		const { t, replies, reply } = heldTransport();
		const ch = makeChannel(t, { mode: 'pull', cmdRate: 0 });
		try {
			await flush();
			replies[0].resolve(reply);
			await flush();
			ch.command({ dx: 1 });
			ch.sample();
			expect(t.sent).toHaveLength(1);
			ch.resync();
			ch.command({ dx: 2 });
			ch.sample();
			await flush();
			expect(t.sent).toHaveLength(1);
			clientModule.connect().close();
			clientModule.connect({ url: 'ws://localhost:5173/ws' });
			await flush();
			expect(replies).toHaveLength(3);
			replies[1].resolve({ ...reply, you: 'old' });
			await flush();
			ch.command({ dx: 3 });
			ch.sample();
			expect(ch.self).toBe('me');
			expect(t.sent).toHaveLength(1);
			replies[2].resolve(reply);
			await flush();
			ch.sample();
			expect(t.sent[1]).toEqual([{ id: 2, cmd: { dx: 2 } }, { id: 3, cmd: { dx: 3 } }]);
			expect(ch.predicted.x).toBe(15);
		} finally { ch.destroy(); }
	});

	it('retains the newest 256 inputs across a failed sync and retries in issue order', async () => {
		const { t, replies, reply } = heldTransport();
		let mono = 100;
		setRuntimeEnv({ clock: { monotonic: () => mono } });
		const ch = makeChannel(t, { mode: 'pull', cmdRate: 0 });
		try {
			await flush();
			for (let i = 1; i <= 300; i++) ch.command({ dx: i });
			replies[0].reject(new Error('offline'));
			await flush();
			ch.sample();
			expect(t.sent).toEqual([]);
			expect(replies).toHaveLength(1);
			mono += 1250;
			ch.sample();
			await flush();
			replies[1].resolve(reply);
			await flush();
			ch.sample();
			expect(t.sent).toEqual([Array.from({ length: 256 }, (_, i) => ({ id: i + 45, cmd: { dx: i + 45 } }))]);
		} finally {
			ch.destroy();
			resetRuntimeEnv();
		}
	});
});

describe('a failed sync', () => {
	/** A channel whose first `failures.length` syncs fail that way, on fake time. */
	async function failing(failures, options, start = () => {}) {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
		setRuntimeEnv({ clock: { now: () => Date.now(), monotonic: () => Date.now() }, rng: { float: () => 0.5 } });
		vi.stubGlobal('requestAnimationFrame', (callback) => setTimeout(callback, 10));
		onTestFinished(() => { vi.unstubAllGlobals(); resetRuntimeEnv(); vi.useRealTimers(); });
		const t = makeTransport();
		const answer = t.sync;
		const began = Date.now();
		const attempts = [];
		t.sync = () => {
			attempts.push(Date.now() - began);
			const failure = failures[attempts.length - 1];
			if (failure === undefined) return answer();
			return failure === null ? Promise.resolve(null) : Promise.reject(Object.assign(new Error(failure), { code: failure }));
		};
		const ch = makeChannel(t, options);
		onTestFinished(() => ch.destroy());
		start(ch);
		await vi.advanceTimersByTimeAsync(0);
		return { t, ch, attempts };
	}
	const consumers = {
		frames: [{}, (ch) => ch.onFrame(() => {})],
		none: [{}],
		pull: [{ mode: 'pull' }, (ch) => {
			const frames = setInterval(() => ch.sample(), 10);
			onTestFinished(() => clearInterval(frames));
		}]
	};

	it.each(['frames', 'none', 'pull'])('is repeated with growing pauses until a viewer has the room (consumer: %s)', async (consumer) => {
		const { ch, attempts } = await failing(['RATE_LIMITED', 'UNAVAILABLE', null, 'TIMEOUT', 'TIMEOUT', 'TIMEOUT'], ...consumers[consumer]);
		await vi.advanceTimersByTimeAsync(80_000);
		const pauses = attempts.slice(1).map((at, i) => Math.floor((at - attempts[i]) / 100) / 10);
		expect(pauses).toEqual([1, 2.2, 4.8, 10.6, 15, 15]);
		expect(ch.self).toBe('me');
		expect(ch.stats().remoteCount).toBe(1);
	});

	it.each(['FORBIDDEN', 'UNAUTHENTICATED', 'OUTDATED'])('is not repeated after %s, also with input waiting', async (code) => {
		const { t, ch, attempts } = await failing([code], ...consumers.frames);
		for (let i = 0; i < 300; i++) {
			ch.command({ dx: 1 });
			await vi.advanceTimersByTimeAsync(100);
		}
		expect(ch.overflowed).toBe(true);
		expect(attempts).toHaveLength(1);
		ch.resync();
		await vi.advanceTimersByTimeAsync(100);
		expect(attempts).toHaveLength(2);
		expect(t.sent.flat()).toHaveLength(256);
	});

	it('says why the server refused it, until one works', async () => {
		const seen = [];
		const { ch } = await failing(['ROOM_FULL', 'ROOM_FULL', 'TIMEOUT', 'RATE_LIMITED'], {}, (channel) => channel.onRefused((r) => seen.push(r)));
		expect(ch.refused).toEqual({ code: 'ROOM_FULL', message: 'ROOM_FULL' });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(seen.map((r) => r && r.code)).toEqual(['ROOM_FULL', 'RATE_LIMITED', null]);
		expect(ch.refused).toBe(null);
		expect(ch.self).toBe('me');
	});

	it.each(['FORBIDDEN', 'ROOM_FULL'])('can be asked for again from the callback after %s', async (code) => {
		const { ch, attempts } = await failing([code], {}, (channel) => channel.onRefused((r) => { if (r) channel.resync(); }));
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toHaveLength(2);
		expect(ch.refused).toBe(null);
		expect(ch.self).toBe('me');
		await vi.advanceTimersByTimeAsync(20_000);
		expect(attempts).toHaveLength(2);
	});

	it.each(['TIMEOUT', 'DISCONNECTED', 'CONNECTION_CLOSED', undefined])('is no refusal without an answer (%s)', async (code) => {
		const { t, ch } = await failing([null], ...consumers.none);
		expect(ch.refused).toBe(null);
		t.sync = () => Promise.reject(Object.assign(new Error('gone'), { code }));
		ch.resync();
		await vi.advanceTimersByTimeAsync(100);
		expect(ch.refused).toBe(null);
	});

	it('is refused as outdated again after every reconnect', async () => {
		const { ch, attempts } = await failing(['OUTDATED', 'OUTDATED', 'OUTDATED'], ...consumers.none);
		for (let n = 1; n <= 3; n++) {
			expect(attempts).toHaveLength(n);
			expect(ch.refused.code).toBe('OUTDATED');
			await vi.advanceTimersByTimeAsync(20_000);
			expect(attempts).toHaveLength(n);
			MockWebSocket._last.close(1006);
			await vi.advanceTimersByTimeAsync(5000);
		}
		expect(ch.refused).toBe(null);
	});

	it('is not repeated once the channel is destroyed', async () => {
		const { ch, attempts } = await failing(['UNAVAILABLE'], ...consumers.none);
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		ch.destroy();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(attempts).toHaveLength(1);
	});
});

describe('frame-arrival stall', () => {
	it('reports stalled after stallMs of no remote frames and clears when they resume', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { stallMs: 50 });
		await flush(); // sync established 'other' and stamped the last-frame time
		const stalls = [];
		ch.onStall((s) => stalls.push(s));
		ch.onFrame(() => {});
		// Nobody has moved yet, so there is nothing to miss.
		await flush(120);
		expect(stalls).toEqual([]);
		// No inbound frame for well over stallMs in the middle of a move.
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 5.5, y: 5 } } });
		await flush(120);
		expect(stalls[0]).toBe(true);
		expect(ch.stalled).toBe(true);
		expect(ch.stats().stalled).toBe(true);
		// A fresh remote frame resumes the world; assert before it could re-stall
		// (the flush window here is far shorter than stallMs).
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 6, y: 6 } } });
		await flush(15);
		expect(ch.stalled).toBe(false);
		expect(stalls).toContain(false);
		ch.destroy();
	});

	it('reports the silence of states without a position', async () => {
		const t = makeTransport({ states: [{ key: 'other', state: { score: 0 } }] });
		const ch = makeChannel(t, { stallMs: 50 });
		await flush();
		ch.onFrame(() => {});
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { score: 1 } } });
		await vi.waitFor(() => expect(ch.stalled).toBe(true));
		ch.destroy();
	});

	it('does not stall a channel with no remote entities', async () => {
		const t = makeTransport({ states: [{ key: 'me', state: { x: 0, y: 0 } }] });
		const ch = makeChannel(t, { stallMs: 20 });
		await flush();
		const stalls = [];
		ch.onStall((s) => stalls.push(s));
		ch.onFrame(() => {});
		await flush(60);
		expect(stalls).toEqual([]); // nothing to stall on
		ch.destroy();
	});
});

describe('interpolation playback between wire frames', () => {
	it('remote motion renders on frames between packets, not only on arrival', async () => {
		// Advance both clocks and the display together. A delayed host timer
		// can otherwise skip the entire movement between two callbacks.
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		setRuntimeEnv({ clock: { now: () => Date.now(), monotonic: () => Date.now() } });
		vi.stubGlobal('requestAnimationFrame', callback => setTimeout(callback, 16));
		const xs = [];
		let ch;
		try {
			const t = makeTransport();
			ch = makeChannel(t);
			await vi.advanceTimersByTimeAsync(15);
			ch.onFrame((_local, r) => {
				const o = r.get('other');
				if (o && typeof o.x === 'number') xs.push(o.x);
			});
			// Two stamped samples 80ms apart, then wire silence: everything the
			// loop paints after the second arrival is pure interpolation playback.
			const base = Date.now();
			MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 0, y: 0 } }, t: base });
			MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 100, y: 0 } }, t: base + 80 });
			await vi.advanceTimersByTimeAsync(250);
		} finally {
			ch?.destroy();
			vi.unstubAllGlobals();
			resetRuntimeEnv();
			vi.useRealTimers();
		}
		// The two arrival-dirty renders alone can advance the position at most
		// once; playback must sweep it forward across many display frames.
		let advances = 0;
		for (let i = 1; i < xs.length; i++) if (xs[i] > xs[i - 1]) advances++;
		expect(advances, 'motion must advance on frames no packet landed in').toBeGreaterThanOrEqual(3);
		expect([...new Set(xs)].length).toBeGreaterThanOrEqual(4);
	});

	it('the loop goes quiet again once every ring settles', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { extrapolateMs: 50 });
		await flush();
		const xs = [];
		ch.onFrame((_local, r) => { xs.push(r.get('other')?.x); });
		const base = Date.now();
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 0, y: 0 } }, t: base });
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 100, y: 0 } }, t: base + 80 });
		// Give the sweep time to play out and the ring to settle fully. The
		// quiet window below must stay clear of the 1000ms stall transition,
		// which sets dirty and legitimately repaints once.
		await flush(500);
		const settled = xs.length;
		await flush(120);
		ch.destroy();
		// The motion flag bridges playback; it must not pin the loop awake.
		expect(xs.length).toBe(settled);
		expect(xs.at(-1)).toBe(100);
	});
});

describe('batched update ingest', () => {
	it('splits an update-batch envelope into per-entity updates sharing the stamp', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		let remote = null;
		ch.onFrame((_local, r) => { remote = r; });
		MockWebSocket._last.emit({
			topic: wire(t),
			event: 'update-batch',
			data: { updates: [
				{ key: 'other', data: { x: 6, y: 6 } },
				{ key: 'third', data: { x: 9, y: 9 } },
				{ key: 'me', data: { x: 40, y: 40 } } // own key: rebase path, never a ghost twin
			] },
			t: Date.now()
		});
		await flush(20);
		expect(remote.has('other')).toBe(true);
		expect(remote.has('third')).toBe(true);
		expect(remote.has('me')).toBe(false);
		ch.destroy();
	});

	it('ignores a malformed batch envelope and its malformed entries', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		let remote = null;
		ch.onFrame((_local, r) => { remote = r; });
		// Malformed containers are dropped whole; malformed entries inside a
		// valid container are skipped while valid siblings still land.
		MockWebSocket._last.emit({ topic: wire(t), event: 'update-batch', data: { updates: 'nope' } });
		MockWebSocket._last.emit({ topic: wire(t), event: 'update-batch', data: null });
		MockWebSocket._last.emit({ topic: wire(t), event: 'update-batch', data: { updates: [null, { key: 42 }, { key: 'kept', data: { x: 1, y: 1 } }] } });
		await flush(20);
		expect(remote.has('kept')).toBe(true);
		expect(remote.has('42')).toBe(false);
		expect(remote.has(42)).toBe(false);
		ch.destroy();
	});
});

describe('batched cell ingest', () => {
	it('takes the time once for a batch and keeps the owner and cell rules for each entry', async () => {
		let reads = 0;
		const start = performance.now();
		setRuntimeEnv({ clock: { now: () => Date.now(), monotonic: () => { reads++; return performance.now() - start; } } });
		onTestFinished(() => resetRuntimeEnv());
		const t = makeTransport({ cells: 1 });
		const ch = makeChannel(t, { mode: 'pull' });
		onTestFinished(() => ch.destroy());
		await flush();
		const seen = () => { const rows = {}; ch.sample((key, _x, _y, state) => { rows[key] = state.x; }); return rows; };
		const send = (cell, entries) => {
			reads = 0;
			MockWebSocket._last.emit({ topic: '__smoothcell:' + t.name + '#' + cell, event: 'cell-batch', data: { t: Date.now(), entries } });
			return reads;
		};
		const update = (key, x) => ({ key, data: { x, y: 0 } });
		const one = send('0,0', [update('a', 1)]);
		expect(send('0,0', [update('a', 2), update('b', 3), update('me', 9), ...Array.from({ length: 30 }, (_, i) => update('c' + i, i))])).toBe(one);
		expect(seen()).toMatchObject({ a: 2, b: 3, c29: 29 });
		expect(seen()).not.toHaveProperty('me');
		// b has moved on to another cell, so its old one can no longer remove it.
		// 'other' is known from the sync alone and has no cell yet.
		send('1,0', [update('b', 4)]);
		send('0,0', ['a', 'b', 'other'].map((key) => ({ key, event: 'remove' })));
		expect(seen()).toMatchObject({ b: 4 });
		expect(seen()).not.toHaveProperty('a');
		expect(seen()).not.toHaveProperty('other');
	});
});

describe('remote freshness tag', () => {
	it('tags each remote frame state with a freshness label', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 5, y: 5 } }, t: Date.now() });
		let remote = null;
		ch.onFrame((_local, r) => { remote = r; });
		await flush(20);
		const other = remote.get('other');
		expect(other[SMOOTH_FRESHNESS]).toBeDefined();
		expect(['live', 'coasting', 'stale']).toContain(other[SMOOTH_FRESHNESS]);
		ch.destroy();
	});
});

describe('suspend-survived light resume', () => {
	let realDoc;
	let visHandlers;
	beforeEach(() => {
		realDoc = globalThis.document;
		visHandlers = [];
		globalThis.document = /** @type {any} */ ({
			hidden: false,
			visibilityState: 'visible',
			addEventListener(type, fn) {
				if (type === 'visibilitychange') visHandlers.push(fn);
			},
			removeEventListener(type, fn) {
				visHandlers = visHandlers.filter((h) => h !== fn);
			}
		});
		clientModule.connect().close();
		clientModule.connect({ url: 'ws://localhost:5173/ws', reconnectInterval: 5 });
	});
	afterEach(() => {
		if (realDoc === undefined) delete globalThis.document;
		else globalThis.document = realDoc;
	});
	const fireVisibility = (hidden) => {
		globalThis.document.hidden = hidden;
		globalThis.document.visibilityState = hidden ? 'hidden' : 'visible';
		for (const h of visHandlers.slice()) h();
	};

	it.each(['same socket', 'rapid refocus', 'new socket'])('restores a suspended roster with %s', async scenario => {
		let syncCount = 0;
		const name = 'soft-' + topicCounter++;
		const t = {
			name,
			sent: [],
			sendCommand() {},
			sync() {
				syncCount++;
				// Only the first reply is stamped and holds 'gone'. A fresh resync
				// forgets the clock and the rings; a soft one keeps both, and either
				// drops who is not in the reply.
				const states = [{ key: 'me', state: { x: 0, y: 0 } }, { key: 'other', state: { x: 5, y: 5 } }];
				if (syncCount === 1) states.push({ key: 'gone', state: { x: 7, y: 7 } });
				return Promise.resolve({ topic: name, ...(syncCount === 1 && { t: Date.now() + 60_000 }), you: 'me', ack: 0, states });
			}
		};
		const ch = makeChannel(t, { mode: 'pull' });
		const statuses = [];
		const stop = clientModule.status.subscribe(s => statuses.push(s));
		try {
			await vi.waitFor(() => expect(ch.sample().remoteCount).toBe(2));
			expect(syncCount).toBe(1);
			fireVisibility(true);
			expect(statuses.at(-1)).toBe('suspended');
			if (scenario === 'new socket') {
				MockWebSocket._last.close(1006);
				await vi.waitFor(() => expect(statuses.at(-1)).toBe('suspended'));
				expect(statuses).toContain('disconnected');
			} else if (scenario === 'rapid refocus') {
				// Hide again before the first resume can finish.
				fireVisibility(false);
				fireVisibility(true);
			}
			fireVisibility(false);
			await vi.waitFor(() => expect(syncCount).toBe(2));
			await vi.waitFor(() => expect(ch.sample().remoteCount).toBe(1));
			ch.forEachRemote(key => expect(key).toBe('other'));
			if (scenario === 'new socket') expect(ch.clockOffset).toBeNull();
			else expect(ch.clockOffset).toBeGreaterThan(50_000);
		} finally {
			stop();
			ch.destroy();
		}
	});
});

describe('commands', () => {
	it('predicts immediately and flushes one frame-batched send', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		const id1 = ch.command({ dx: 2 });
		const id2 = ch.command({ dx: 3 });
		expect(ch.predicted).toEqual({ x: 5, y: 0 });
		expect(ch.windowSize).toBe(2);
		await flush(40);
		expect(t.sent.length).toBe(1);
		expect(t.sent[0]).toEqual([
			{ id: id1, cmd: { dx: 2 } },
			{ id: id2, cmd: { dx: 3 } }
		]);
		ch.destroy();
	});

	it('sends a command whose local apply fails and discards its optimistic event', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply(state, cmd, ctx) {
			if (cmd.fire) {
				ctx.emitEvent('shot', {});
				throw Error('local apply fixture');
			}
			return applyMove(state, cmd);
		} });
		const events = [];
		try {
			await flush();
			ch.onEvent(event => events.push(event));
			ch.onOverflow(() => { throw Error('overflow observer fixture'); });
			expect(ch.command({ fire: true })).toBe(1);
			expect(ch.windowSize).toBe(0);
			expect(ch.predicted).toEqual({ x: 0, y: 0 });
			expect(events).toEqual([]);
			await flush(40);
			expect(t.sent.flat()).toEqual([{ id: 1, cmd: { fire: true } }]);
			expect(ch.command({ dx: 2 })).toBe(2);
			expect(ch.predicted).toEqual({ x: 2, y: 0 });
		} finally { ch.destroy(); }
	});

	it('restores authoritative state when replay throws and processes the next command', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply(state, cmd, ctx) {
			if (!ctx.firstTime) throw Error('replay fixture');
			return applyMove(state, cmd);
		} });
		try {
			await flush();
			ch.command({ dx: 1 });
			ch.command({ dx: 2 });
			MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id: 1, state: { x: 8, y: 0 } } });
			expect(ch.predicted).toEqual({ x: 8, y: 0 });
			expect(ch.windowSize).toBe(0);
			await flush();
			expect(t.syncs).toBeGreaterThan(1);
			expect(ch.command({ dx: 3 })).toBe(3);
			expect(ch.predicted).toEqual({ x: 3, y: 0 });
		} finally { ch.destroy(); }
	});

	it('flushes without a frame consumer (headless commanding)', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		ch.command({ dx: 1 });
		await flush(60);
		expect(t.sent.length).toBe(1);
		ch.destroy();
	});
});

describe('inbound ingest', () => {
	it('acknowledgements drain the window and rebase the prediction', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		const id = ch.command({ dx: 2 });
		MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id, state: { x: 2, y: 0 }, t: Date.now() } });
		expect(ch.windowSize).toBe(0);
		expect(ch.predicted).toEqual({ x: 2, y: 0 });
		// A duplicate acknowledgement changes nothing.
		MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id, state: { x: 77, y: 0 }, t: Date.now() } });
		expect(ch.predicted).toEqual({ x: 2, y: 0 });
		ch.destroy();
	});

	it('a divergent acknowledgement snaps the simulation to the authority', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		const id = ch.command({ dx: 2 });
		MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id, state: { x: 50, y: 0 }, t: Date.now() } });
		expect(ch.predicted).toEqual({ x: 50, y: 0 });
		ch.destroy();
	});

	it('keeps the own key out of the remote set and surfaces remote entities per frame', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		const frames = [];
		ch.onFrame((local, remote) => frames.push({ local, remote }));
		// A pending command makes the acknowledgement the carrier: the
		// own-key frame is dropped outright.
		ch.command({ dx: 1 });
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'me', data: { x: 40, y: 40 } } });
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 6, y: 6 } } });
		await flush(40);
		expect(frames.length).toBeGreaterThan(0);
		const last = frames[frames.length - 1];
		expect(last.remote.has('me')).toBe(false);
		expect(last.remote.has('other')).toBe(true);
		// The echoed own-key frame never perturbs an in-flight prediction.
		expect(ch.predicted).toEqual({ x: 1, y: 0 });
		ch.destroy();
	});

	it('remove drops a remote entity', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		const frames = [];
		ch.onFrame((local, remote) => frames.push(remote));
		MockWebSocket._last.emit({ topic: wire(t), event: 'remove', data: { key: 'other' } });
		await flush(40);
		expect(frames[frames.length - 1].has('other')).toBe(false);
		ch.destroy();
	});
});

describe('discrete events (onEvent)', () => {
	it('continues commanding after an optimistic event callback throws', async () => {
		const channel = makeChannel(makeTransport(), { apply: fireApply });
		await flush();
		try {
			channel.onEvent(() => { throw Error('display fixture'); });
			expect(channel.command({ fire: true, dir: 'N', dx: 1 })).toBe(1);
			const ids = [];
			channel.onEvent(event => ids.push(event.id));
			expect(channel.command({ fire: true, dir: 'E', dx: 1 })).toBe(2);
			expect(ids).toEqual([2]);
		} finally { channel.destroy(); }
	});
	it('delivers an apply event optimistically when the command is issued (origin local)', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		const events = [];
		ch.onEvent((e) => events.push(e));
		const id = ch.command({ fire: true, dir: 'N', dx: 1 });
		// Synchronous: the optimistic copy is delivered inside command(), the
		// same frame it was issued - no flush, no render loop required.
		expect(events).toEqual([{ type: 'shot', key: '1:0', data: { x: 0, y: 0, dir: 'N' }, id: 1, origin: 'local' }]);
		expect(id).toBe(1);
		ch.destroy();
	});

	it('assigns a fresh ordinal per emit within one command', async () => {
		const apply = (s, c, ctx) => {
			ctx.emitEvent('a', { n: 1 });
			ctx.emitEvent('b', { n: 2 });
			return s;
		};
		const t = makeTransport();
		const ch = makeChannel(t, { apply });
		await flush();
		const keys = [];
		ch.onEvent((e) => keys.push(e.key));
		ch.command({});
		expect(keys).toEqual(['1:0', '1:1']);
		ch.destroy();
	});

	it('a command with no consumer does not throw and does not accumulate events', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		// Two firing commands before any consumer attaches: their events drain
		// and are dropped (no consumer), they must NOT leak into the next drain.
		ch.command({ fire: true });
		ch.command({ fire: true });
		const events = [];
		ch.onEvent((e) => events.push(e));
		ch.command({ fire: true }); // id 3
		expect(events).toEqual([{ type: 'shot', key: '3:0', data: { x: 0, y: 0, dir: undefined }, id: 3, origin: 'local' }]);
		ch.destroy();
	});

	it('delivers the authority broadcast from the wire (origin server)', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		const events = [];
		ch.onEvent((e) => events.push(e));
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: { type: 'boom', key: '9:0', data: { r: 3 }, id: 9 } });
		expect(events).toEqual([{ type: 'boom', key: '9:0', data: { r: 3 }, id: 9, origin: 'server' }]);
		ch.destroy();
	});

	it('ignores a malformed event frame (no key, no type, non-object)', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		const events = [];
		ch.onEvent((e) => events.push(e));
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: { type: 'boom' } }); // no key
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: { key: '1:0' } }); // no type
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: null });
		expect(events).toEqual([]);
		ch.destroy();
	});

	it('delivers both copies of one event - it does not suppress by key (the consumer correlates)', async () => {
		// A `toAuthor` event reaches the owner both ways: the optimistic local
		// copy and the authoritative confirmation, sharing the correlation key.
		// The channel delivers both, distinguished by origin; suppression is the
		// authority's author-exclusion decision, not the client's.
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		const events = [];
		ch.onEvent((e) => events.push(e));
		ch.command({ fire: true, dir: 'E' }); // local '1:0'
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: { type: 'shot', key: '1:0', data: { x: 0, y: 0, dir: 'E' }, id: 1 } });
		expect(events.map((e) => e.origin)).toEqual(['local', 'server']);
		expect(events[0].key).toBe(events[1].key);
		ch.destroy();
	});

	it('destroy() detaches the consumer: a later broadcast is not delivered', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		const events = [];
		ch.onEvent((e) => events.push(e));
		ch.destroy();
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: { type: 'boom', key: '1:0', data: {}, id: 1 } });
		expect(events).toEqual([]);
	});

	it('a command issued from inside the handler keeps the transport batch in id order', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		const events = [];
		let reentered = false;
		ch.onEvent((e) => {
			events.push(e);
			if (e.origin === 'local' && !reentered) {
				reentered = true;
				ch.command({ fire: true }); // re-entrant command from the handler
			}
		});
		const id1 = ch.command({ fire: true });
		expect(id1).toBe(1);
		// Both commands' optimistic events were delivered, each with its own id.
		expect(events.map((e) => e.id)).toEqual([1, 2]);
		await flush(40);
		// The transport batch is in ascending id order despite the re-entrancy -
		// the outer command queued before the handler's nested command ran.
		const batch = t.sent.flat();
		expect(batch.map((c) => c.id)).toEqual([1, 2]);
		ch.destroy();
	});

	it('ignores a server event frame with a non-numeric id (the typed contract is id:number)', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply });
		await flush();
		const events = [];
		ch.onEvent((e) => events.push(e));
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: { type: 'boom', key: '9:0', data: {}, id: '9' } });
		MockWebSocket._last.emit({ topic: wire(t), event: 'event', data: { type: 'boom', key: '9:0', data: {} } }); // id absent
		expect(events).toEqual([]);
		ch.destroy();
	});

	it('an overflowed command runs no apply and delivers no local event', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { apply: fireApply, windowCap: 2 });
		await flush();
		const events = [];
		ch.onEvent((e) => events.push(e));
		ch.command({ fire: true }); // id 1, predicted
		ch.command({ fire: true }); // id 2, predicted
		expect(events).toHaveLength(2);
		ch.command({ fire: true }); // id 3: window cap hit, prediction killed, no apply
		expect(ch.overflowed).toBe(true);
		expect(events).toHaveLength(2); // no origin:'local' event for the killed command
		ch.destroy();
	});

	it('drops a one-shot event that landed before the tap bound (no stale replay on bind)', async () => {
		// A deferred sync so an event frame can land on the wire topic AFTER the
		// socket opens but BEFORE the sync reply binds the inbound tap.
		let resolveSync;
		const name = 'st-prebind-' + topicCounter++;
		const t = {
			name,
			sent: [],
			syncs: 0,
			sendCommand(batch) {
				t.sent.push(batch);
			},
			sync() {
				t.syncs++;
				return new Promise((res) => {
					resolveSync = res;
				});
			}
		};
		const ch = makeChannel(t, { apply: fireApply });
		const events = [];
		ch.onEvent((e) => events.push(e));
		await flush(5); // socket open, sync() called and pending - tap not yet bound
		MockWebSocket._last.emit({ topic: '__smooth:' + name, event: 'event', data: { type: 'early', key: '1:0', data: {}, id: 1 } });
		resolveSync({ topic: name, t: Date.now(), you: 'me', ack: 0, states: [] });
		await flush(5); // sync resolves, binds the tap, replays the store's current value
		expect(events).toEqual([]); // the pre-bind event is not re-fired on bind
		// A fresh event after the tap is live IS delivered.
		MockWebSocket._last.emit({ topic: '__smooth:' + name, event: 'event', data: { type: 'live', key: '2:0', data: {}, id: 2 } });
		expect(events).toEqual([{ type: 'live', key: '2:0', data: {}, id: 2, origin: 'server' }]);
		ch.destroy();
	});
});

describe('overflow recovery', () => {
	it('kills prediction at the window cap, reports it, resyncs, and re-engages on the next ack', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { windowCap: 2 });
		await flush();
		const seen = [];
		ch.onOverflow((o) => seen.push(o));
		ch.command({ dx: 1 });
		ch.command({ dx: 1 });
		const id3 = ch.command({ dx: 1 });
		expect(ch.overflowed).toBe(true);
		expect(seen).toEqual([true]);
		await flush();
		// The recovery sync rebased and re-engaged.
		expect(t.syncs).toBe(2);
		expect(ch.overflowed).toBe(false);
		expect(seen).toEqual([true, false]);
		// Prediction resumes for new commands.
		ch.command({ dx: 4 });
		expect(ch.predicted).toEqual({ x: 4, y: 0 });
		expect(id3).toBeGreaterThan(0);
		ch.destroy();
	});
});

describe('binary stamp ingestion', () => {
	it('a stamped binary update reaches the clock estimator through the dispatch path', async () => {
		// No sync-time stamp: the binary update's in-frame stamp is the
		// channel's ONLY server-time sample, so the estimated server clock
		// jumping to it proves the stamp survived decode -> dispatch -> tap.
		const t = makeTransport({ t: undefined });
		const ch = makeChannel(t);
		await flush();
		expect(ch.clockOffset).toBe(null);

		// The connection learns the wire topic id, then receives a real
		// binary frame encoded with a server clock far from the local one.
		MockWebSocket._last.emit({ type: 'wire-id', topic: wire(t), id: 7 });
		const FUTURE = Date.now() + 100000;
		const enc = new SmoothEncodeDict(() => FUTURE);
		const payload = encodeSmooth('update', { key: 'other', data: { x: 1, y: 2 } }, enc);
		const frame = buildBinaryFrame(SMOOTH_SCHEMA_VERSION, 7, 1, payload);
		const buf = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
		MockWebSocket._last.onmessage?.({ data: buf });

		const est = ch.now();
		expect(est).toBeGreaterThan(Date.now() + 50000);
		ch.destroy();
	});
});

describe('now()', () => {
	it.each([
		['holds while the estimate falls a little', 60, 50_060],
		['follows a server clock that was set back', 5000, 50_000]
	])('%s', async (_name, ahead, expected) => {
		setRuntimeEnv({ clock: { monotonic: () => 100 } });
		onTestFinished(() => resetRuntimeEnv());
		const reply = { t: undefined };
		const t = makeTransport(reply);
		const ch = makeChannel(t);
		onTestFinished(() => ch.destroy());
		await flush();
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 6, y: 5 } }, t: 50_000 + ahead });
		expect(ch.now()).toBe(50_000 + ahead);
		// The round trip proves the earlier stamp was ahead of the server's clock.
		reply.t = 50_000;
		ch.resync();
		await flush();
		expect(t.syncs).toBe(2);
		expect(ch.now()).toBe(expected);
	});
});

describe('own-entity continuation', () => {
	it('adopts an own-key update as authoritative when no command is pending, drops it while commands are in flight', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		// Idle: server-side motion for the local entity rebases it.
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'me', data: { x: 9, y: 9 } } });
		expect(ch.predicted).toEqual({ x: 9, y: 9 });
		// In flight: the acknowledgement is the carrier; the frame is dropped.
		ch.command({ dx: 1 });
		MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'me', data: { x: 50, y: 50 } } });
		expect(ch.predicted).toEqual({ x: 10, y: 9 });
		ch.destroy();
	});
});

describe('foreign watermark isolation', () => {
	it('a fresh view on a surviving server entity clamps the sync watermark and reconciles its own stream', async () => {
		// The server entity outlived a previous view: its watermark is far
		// above this fresh predictor's id space.
		const t = makeTransport({ ack: 50000 });
		const ch = makeChannel(t);
		await flush();
		const id = ch.command({ dx: 2 });
		expect(id).toBe(1);
		MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id, state: { x: 2, y: 0 }, t: Date.now() } });
		expect(ch.windowSize).toBe(0);
		expect(ch.predicted).toEqual({ x: 2, y: 0 });
		ch.destroy();
	});

	it('an ack for an id this view never issued is ignored', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		ch.command({ dx: 2 });
		MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id: 50000, state: { x: 0, y: 0 }, t: Date.now() } });
		expect(ch.windowSize).toBe(1);
		expect(ch.predicted).toEqual({ x: 2, y: 0 });
		ch.destroy();
	});
});

describe('one frame callback for all channels', () => {
	/** Frames that the test runs by hand. */
	function frames() {
		const waiting = [];
		return {
			request: (run) => { waiting.push(run); },
			get waiting() { return waiting.length; },
			next() {
				const runs = waiting.splice(0);
				for (const run of runs) run();
				return runs.length;
			}
		};
	}
	/** Channels that note their name for every painted frame. A command makes the next frame a changed one. */
	function painted(names, options) {
		const drawn = [];
		const channels = names.map((name) => {
			const ch = makeChannel(makeTransport(), options);
			onTestFinished(() => ch.destroy());
			ch.onFrame(() => { drawn.push(name); });
			return ch;
		});
		return { channels, step(page) { drawn.length = 0; for (const ch of channels) ch.command({ dx: 1 }); expect(page.next()).toBe(1); return drawn; } };
	}

	it('runs them in order, and ends with the last channel', () => {
		const page = frames();
		vi.stubGlobal('requestAnimationFrame', page.request);
		onTestFinished(() => vi.unstubAllGlobals());
		const { channels, step } = painted(['a', 'b', 'c']);
		expect(step(page)).toEqual(['a', 'b', 'c']);
		channels[1].destroy();
		expect(step(page)).toEqual(['a', 'c']);
		expect(page.waiting).toBe(1);
		channels[0].destroy();
		channels[2].destroy();
		page.next();
		expect(page.waiting).toBe(0);
		expect(painted(['d']).step(page)).toEqual(['d']);
	});

	it('goes on past a channel that throws, and reports its error', async () => {
		const page = frames();
		vi.stubGlobal('requestAnimationFrame', page.request);
		onTestFinished(() => vi.unstubAllGlobals());
		const errors = lateErrors();
		const { channels, step } = painted(['a', 'b', 'c']);
		channels[0].onFrame(() => { throw new Error('paint failed'); });
		expect(step(page)).toEqual(['b', 'c']);
		expect(step(page)).toEqual(['b', 'c']);
		await flush(2);
		expect(errors.map((error) => error.message)).toEqual(['paint failed', 'paint failed']);
	});

	it('uses requestFrame of the page instead of a frame of its own', () => {
		const page = frames();
		const own = vi.fn();
		vi.stubGlobal('requestAnimationFrame', own);
		onTestFinished(() => vi.unstubAllGlobals());
		const { channels, step } = painted(['a', 'b'], { requestFrame: page.request });
		expect(step(page)).toEqual(['a', 'b']);
		for (const ch of channels) ch.destroy();
		page.next();
		expect(page.waiting).toBe(0);
		expect(own).not.toHaveBeenCalled();
		expect(() => makeChannel(makeTransport(), { requestFrame: 16 })).toThrow('requestFrame must be a function');
	});

	it('runs once per frame when requestFrame calls back twice', () => {
		const page = frames();
		const timers = [];
		// The animation frame, and a slower timer for a hidden tab.
		const { step } = painted(['a', 'b'], { requestFrame: (run) => { page.request(run); timers.push(run); } });
		for (let i = 0; i < 5; i++) {
			expect(step(page)).toEqual(['a', 'b']);
			timers.shift()();
			expect(page.waiting).toBe(1);
		}
	});

	it('starts when requestFrame works again after it threw', () => {
		const page = frames();
		let ready = false;
		const requestFrame = (run) => {
			if (!ready) throw new Error('not ready');
			page.request(run);
		};
		const ch = makeChannel(makeTransport(), { requestFrame });
		onTestFinished(() => ch.destroy());
		const cb = vi.fn();
		expect(() => ch.onFrame(cb)).toThrow('not ready');
		ready = true;
		ch.onFrame(cb);
		expect(painted(['b'], { requestFrame }).step(page)).toEqual(['b']);
		expect(cb).toHaveBeenCalledTimes(1);
	});
});

describe('teardown', () => {
	it('destroy stops the loop and the flush pump', async () => {
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		ch.command({ dx: 1 });
		ch.destroy();
		await flush(60);
		expect(t.sent.length).toBe(0);
		ch.destroy(); // idempotent
	});
});

describe('shoot (lag-compensated fire-and-forget)', () => {
	// Check the stamp at the instant of the send. The host can deschedule
	// this worker between recording the payload and reading it back.
	beforeEach(() => {
		setRuntimeEnv({ clock: { monotonic: () => 100 } });
	});
	afterEach(() => {
		resetRuntimeEnv();
	});

	it('sends a shot through the transport, bypassing the prediction ring and the command batch', async () => {
		const t = makeTransport({ lc: 1 });
		const ch = makeChannel(t);
		await flush();
		const windowBefore = ch.windowSize;
		ch.shoot({ fire: true, dir: 0 });
		await flush();
		expect(t.shots).toHaveLength(1);
		expect(t.shots[0].cmd).toEqual({ fire: true, dir: 0 });
		// No prediction entry, and the shot rides its own send, not the command batch.
		expect(ch.windowSize).toBe(windowBefore);
		expect(t.sent).toHaveLength(0);
	});

	it('stamps a renderTime when the topic advertised lag compensation', async () => {
		const t = makeTransport({ lc: 1 });
		const ch = makeChannel(t);
		await flush();
		ch.shoot({ fire: true });
		expect(t.shots).toHaveLength(1);
		expect(typeof t.shots[0].rt).toBe('number');
		expect(Number.isFinite(t.shots[0].rt)).toBe(true);
		// The stamp is render-time: the synced clock minus the interpolation delay.
		expect(t.shots[0].rt).toBe(ch.now() - ch.delay);
	});

	it('omits the renderTime when lag compensation was not advertised (byte-identical off)', async () => {
		const t = makeTransport(); // no lc in the sync reply
		const ch = makeChannel(t);
		await flush();
		ch.shoot({ fire: true });
		expect(t.shots).toHaveLength(1);
		expect(t.shots[0]).toEqual({ cmd: { fire: true } });
		expect('rt' in t.shots[0]).toBe(false);
	});

	it('is inert when the transport predates the shoot path', async () => {
		const t = makeTransport({ lc: 1 });
		delete t.sendShoot;
		const ch = makeChannel(t);
		await flush();
		expect(() => ch.shoot({ fire: true })).not.toThrow();
	});

	it('echoes the latest server stamp (ackT) so the server can measure the round trip', async () => {
		const t = makeTransport({ lc: 1 });
		const ch = makeChannel(t);
		await flush();
		ch.shoot({ fire: true });
		expect(t.shots).toHaveLength(1);
		// A server-authored absolute stamp, not a client-derived latency.
		expect(typeof t.shots[0].ackT).toBe('number');
		expect(Number.isFinite(t.shots[0].ackT)).toBe(true);
	});

	it('carries an app-supplied render instant in place of the computed stamp', async () => {
		// The seam a rewind ceiling needs: an app that deliberately held a send
		// (a latency slider, a replay) supplies the instant it actually drew
		// the world at, so the hold appears in the server's rewind age instead
		// of vanishing into a stamp computed at the delayed call time.
		const t = makeTransport({ lc: 1 });
		const ch = makeChannel(t);
		await flush();
		const held = ch.now() - ch.delay - 750;
		ch.shoot({ fire: true }, { rt: held });
		ch.shoot({ fire: true });
		expect(t.shots).toHaveLength(2);
		expect(t.shots[0].rt).toBe(held);
		// The round-trip echo is independent of the supplied instant: the
		// supplied and unsupplied shots on the same channel echo the same
		// server-authored stamp.
		expect(typeof t.shots[0].ackT).toBe('number');
		expect(t.shots[0].ackT).toBe(t.shots[1].ackT);
	});

	it('falls back to the computed stamp for a non-finite supplied instant', async () => {
		const t = makeTransport({ lc: 1 });
		const ch = makeChannel(t);
		await flush();
		for (const bad of [Number.NaN, Infinity, 'now', null]) {
			ch.shoot({ fire: true }, { rt: /** @type {any} */ (bad) });
		}
		expect(t.shots).toHaveLength(4);
		for (const shot of t.shots) {
			expect(Number.isFinite(shot.rt)).toBe(true);
			expect(shot.rt).toBe(ch.now() - ch.delay);
		}
	});

	it('ignores a supplied instant when lag compensation was not advertised', async () => {
		// The stampless frame stays byte-identical: the seam must not let an
		// app smuggle a stamp onto a topic whose server never asked for one.
		const t = makeTransport();
		const ch = makeChannel(t);
		await flush();
		ch.shoot({ fire: true }, { rt: 12345 });
		expect(t.shots).toHaveLength(1);
		expect(t.shots[0]).toEqual({ cmd: { fire: true } });
		// toEqual ignores undefined-valued properties, so pin byte-identity
		// with the key test: not even { rt: undefined } may appear.
		expect('rt' in t.shots[0]).toBe(false);
	});

	it('suppresses a supplied instant during cold start, like the computed one', async () => {
		// No synced clock means no server axis the app could have derived its
		// instant from - the honest resolve-at-present shot goes out unchanged.
		const t = makeTransport({ lc: 1, t: undefined });
		const ch = makeChannel(t);
		await flush();
		ch.shoot({ fire: true }, { rt: 12345 });
		expect(t.shots).toHaveLength(1);
		expect(t.shots[0]).toEqual({ cmd: { fire: true } });
		// The key test, not just toEqual: `{ rt: undefined }` must not appear.
		expect('rt' in t.shots[0]).toBe(false);
	});

	it('suppresses the stamp before the clock has synced (cold start)', async () => {
		// lc is advertised but the sync reply carries no server time, so the clock
		// never seeds: a render-time built from the raw local wall clock would be
		// arbitrarily skewed, so the shot must go out stampless (resolve at present).
		const t = makeTransport({ lc: 1, t: undefined });
		const ch = makeChannel(t);
		await flush();
		ch.shoot({ fire: true });
		expect(t.shots).toHaveLength(1);
		expect(t.shots[0]).toEqual({ cmd: { fire: true } });
		expect('rt' in t.shots[0]).toBe(false);
		expect('ackT' in t.shots[0]).toBe(false);
	});
});

describe('stats() telemetry snapshot', () => {
	it('reflects identity, topic, the reconciliation window, and remote count', async () => {
		const t = makeTransport();
		const ch = makeChannel(t, { smoothTimeMs: 100 });
		await flush();

		// After sync: identity + topic bound, clock synced, the 'other' entity merged.
		let s = ch.stats();
		expect(s.self).toBe('me');
		expect(s.topic).toBe(wire(t));
		expect(s.clockSynced).toBe(true);
		expect(s.remoteCount).toBeGreaterThanOrEqual(1);
		expect(s.unacked).toBe(0);
		expect(s.windowCap).toBe(256);
		expect(s.overflowed).toBe(false);
		expect(s.correcting).toBe(false);
		expect(s.lastDivergence).toBe(0);

		// Issue commands: the un-acked reconciliation window grows.
		ch.command({ dx: 2 });
		ch.command({ dx: 3 });
		expect(ch.stats().unacked).toBe(2);

		// A diverging ack (server contradicts the prediction): window drains, the
		// last divergence and the active correction surface.
		MockWebSocket._last.emit({ topic: wire(t), event: 'ack', data: { id: 2, state: { x: 0, y: 0 }, t: Date.now() } });
		s = ch.stats();
		expect(s.unacked).toBe(0);
		expect(s.lastDivergence).toBeGreaterThan(0);
		expect(s.correcting).toBe(true);
		ch.destroy();
	});
});
