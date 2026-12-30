// Tests for createSmoothChannel zero-allocation imperative / pull render mode:
// mode validation, rAF/timer suppression, command flush pacing via sample(),
// reused frameView/frameLocal identities without mutating or cloning states,
// remote interpolation/freshness/SAMPLE_EMPTY/non-positional states, stall and
// overflow transitions, resume easing, dirty-gated rendering with forEachRemote,
// re-entrant/throwing visitor safety, destroy() lifecycle, and push-mode parity.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

let rafCalls = 0;
globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: 'localhost:5173' } });
globalThis.requestAnimationFrame = /** @type {any} */ ((cb) => {
	rafCalls++;
	return setTimeout(cb, 0);
});
globalThis.cancelAnimationFrame = /** @type {any} */ ((h) => clearTimeout(h));

const clientModule = await import('../src/client.js');
const { createSmoothChannel, SMOOTH_FRESHNESS } = await import('svelte-adapter-uws/plugins/smooth/client');

const drainMicrotasks = async () => {
	for (let i = 0; i < 6; i++) await Promise.resolve();
};

const applyMove = (s, c) => ({ x: s.x + (c.dx || 0), y: s.y + (c.dy || 0) });

let topicCounter = 0;
let fakeMono = 10000;
let fakeServerBase = 50000;

function makeTransport(overrides = {}) {
	const name = 'sp-' + topicCounter++;
	const t = {
		name,
		sent: [],
		syncs: 0,
		replyFactory: null,
		sendCommand(batch) {
			t.sent.push(batch);
		},
		sync() {
			t.syncs++;
			if (t.replyFactory) return Promise.resolve(t.replyFactory(t.syncs, name));
			return Promise.resolve({
				topic: name,
				t: fakeServerBase + (fakeMono - 10000),
				you: 'me',
				ack: 0,
				states: [
					{ key: 'me', state: { x: 0, y: 0 } },
					{ key: 'other', state: { x: 0, y: 0 } }
				],
				...overrides
			});
		}
	};
	return t;
}

const wire = (t) => '__smooth:' + t.name;

let connection;

beforeEach(async () => {
	resetRuntimeEnv();
	rafCalls = 0;
	fakeMono = 10000;
	fakeServerBase = 50000;
	setRuntimeEnv({
		clock: {
			now: () => fakeServerBase + (fakeMono - 10000),
			monotonic: () => fakeMono,
			wallEpoch: () => fakeServerBase + (fakeMono - 10000)
		}
	});
	MockWebSocket._last = null;
	connection = clientModule.connect({ url: 'ws://localhost:5173/ws' });
	await drainMicrotasks();
});

afterEach(() => {
	// Stop the activity timer before switching back to the real clock.
	connection?.close();
	resetRuntimeEnv();
	vi.restoreAllMocks();
});

describe('pull mode scheduling and onFrame guard', () => {
	it('never calls requestAnimationFrame and rejects onFrame()', async () => {
		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull'
		});
		try {
			await drainMicrotasks();
			expect(rafCalls).toBe(0);
			expect(() => ch.onFrame(() => {})).toThrow(/onFrame cannot be used in 'pull' mode/);
			expect(rafCalls).toBe(0);

			ch.command({ dx: 2, dy: 1 });
			ch.sample();
			ch.sample(() => {});
			expect(rafCalls).toBe(0);
		} finally {
			ch.destroy();
		}
	});

	it('allocates no fallback timer on command() and flushes via sample() honoring cmdRate', async () => {
		const scheduledTimers = [];
		setRuntimeEnv({
			clock: {
				now: () => fakeServerBase + (fakeMono - 10000),
				monotonic: () => fakeMono,
				wallEpoch: () => fakeServerBase + (fakeMono - 10000)
			},
			timers: {
				set(cb, ms, ...args) {
					scheduledTimers.push(ms);
					return setTimeout(cb, ms, ...args);
				}
			}
		});

		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			cmdRate: 20 // 50ms minimum flush interval
		});
		try {
			await drainMicrotasks();
			const timersBefore = scheduledTimers.length;

			const id1 = ch.command({ dx: 1 });
			const id2 = ch.command({ dx: 2 });
			expect(scheduledTimers.length).toBe(timersBefore);
			expect(t.sent).toHaveLength(0);

			// First sample flushes immediately (lastFlushMono starts at -Infinity).
			ch.sample(fakeMono);
			expect(t.sent).toHaveLength(1);
			expect(t.sent[0]).toEqual([
				{ id: id1, cmd: { dx: 1 } },
				{ id: id2, cmd: { dx: 2 } }
			]);
			expect(scheduledTimers.length).toBe(timersBefore);

			// Commands queued within the 50ms pacing window wait in outQueue.
			fakeMono += 20;
			const id3 = ch.command({ dx: 3 });
			ch.sample(fakeMono);
			expect(t.sent).toHaveLength(1);

			fakeMono += 20; // 40ms total since last flush: still under 50ms
			const id4 = ch.command({ dx: 4 });
			ch.sample(fakeMono);
			expect(t.sent).toHaveLength(1);
			expect(scheduledTimers.length).toBe(timersBefore);

			// Once 50ms have elapsed, sample() flushes the batched commands.
			fakeMono += 10; // 50ms elapsed
			ch.sample(fakeMono);
			expect(t.sent).toHaveLength(2);
			expect(t.sent[1]).toEqual([
				{ id: id3, cmd: { dx: 3 } },
				{ id: id4, cmd: { dx: 4 } }
			]);
			expect(scheduledTimers.length).toBe(timersBefore);
		} finally {
			ch.destroy();
		}
	});
});

describe('zero-allocation sample view and state preservation', () => {
	it('reuses frameView and frameView.local identities across frames without cloning or mutating states', async () => {
		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			interpolationMs: 50,
			smoothTimeMs: 100
		});
		try {
			await drainMicrotasks();

			// Establish a local command cadence so renderInto sweeps between ticks.
			ch.command({ dx: 10, dy: 0 });
			fakeMono += 16;
			ch.command({ dx: 10, dy: 0 });
			const predictedRef = ch.predicted;
			expect(predictedRef).toEqual({ x: 20, y: 0 });

			const remoteObj = { x: 100, y: 50, tag: 'npc' };
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: remoteObj },
				t: fakeServerBase + (fakeMono - 10000)
			});

			fakeMono += 8; // mid-sweep for local prediction
			const visited = [];
			const visitor = (key, x, y, state, freshness) => {
				visited.push({ key, x, y, state, freshness });
			};

			const v1 = ch.sample(visitor, fakeMono);
			expect(v1.local.state).toBe(predictedRef);
			expect(v1.local.positional).toBe(true);
			// Rendered x is mid-sweep while predictedRef.x remains untouched.
			expect(v1.local.x).toBeGreaterThan(10);
			expect(v1.local.x).toBeLessThan(20);
			expect(predictedRef.x).toBe(20);
			expect(v1.remoteCount).toBe(1);
			expect(v1.changed).toBe(true);

			expect(visited).toHaveLength(1);
			expect(visited[0].key).toBe('other');
			// Visitor receives the exact uncloned remote object without Symbol mutation.
			expect(visited[0].state).toEqual(remoteObj);
			expect(visited[0].state).not.toBeNull();
			expect(SMOOTH_FRESHNESS in visited[0].state).toBe(false);
			expect(visited[0].state.x).toBe(100);
			expect(visited[0].state.y).toBe(50);

			// Subsequent samples across all overload forms return exact same identities.
			fakeMono += 200;
			const v2 = ch.sample(fakeMono);
			const v3 = ch.sample(fakeMono + 16, visitor);
			const v4 = ch.sample();
			const v5 = ch.sample(undefined, visitor);
			const v6 = ch.sample(visitor);

			expect(v2).toBe(v1);
			expect(v3).toBe(v1);
			expect(v4).toBe(v1);
			expect(v5).toBe(v1);
			expect(v6).toBe(v1);
			expect(v2.local).toBe(v1.local);
			expect(v6.local).toBe(v1.local);
			expect(v2.local.x).toBe(20);
			expect(v2.local.y).toBe(0);
		} finally {
			ch.destroy();
		}
	});
});

describe('interpolation, freshness, empty rings, non-positional states, stall, overflow, and resume ease', () => {
	it('advances interpolation and reports live, coasting, and stale freshness', async () => {
		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			interpolationMs: 50,
			extrapolateMs: 100,
			snapGapMs: 500
		});
		try {
			await drainMicrotasks();

			fakeMono = 10050;
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 50, y: 0 } },
				t: 50050
			});
			fakeMono = 10100;
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 100, y: 0 } },
				t: 50100
			});

			const seen = [];
			const record = (key, x, y, _state, freshness) => {
				if (key === 'other') seen.push({ x, y, freshness });
			};

			// renderTime = 50125 - 50 = 50075 (straddling [50050, 50100]) -> live at x = 75
			ch.sample(record, 10125);
			expect(seen[0].x).toBeCloseTo(75, 5);
			expect(seen[0].y).toBe(0);
			expect(seen[0].freshness).toBe('live');

			// renderTime = 50200 - 50 = 50150 (50ms past newest sample 50100) -> coasting at x = 150
			ch.sample(record, 10200);
			expect(seen[1].x).toBeCloseTo(150, 5);
			expect(seen[1].freshness).toBe('coasting');

			// renderTime = 50280 - 50 = 50230 (130ms past newest, beyond extrapolateMs=100) -> stale, on its
			// way back from x = 200
			ch.sample(record, 10280);
			expect(seen[2].x).toBeCloseTo(180, 5);
			expect(seen[2].freshness).toBe('stale');

			// Back on its newest sample 150ms past the cap, the following sample reports changed: false.
			ch.sample(record, 10400);
			const settled = ch.sample(record, 10416);
			expect(settled.changed).toBe(false);
			expect(seen[4].x).toBe(100);
			expect(seen[4].freshness).toBe('stale');
		} finally {
			ch.destroy();
		}
	});

	it('handles SAMPLE_EMPTY positional entries and non-positional local and remote states', async () => {
		const t = makeTransport({
			states: [
				{ key: 'me', state: { hp: 100 } },
				// Numeric x without numeric y: merged keeps it, smoother builds no ring -> SAMPLE_EMPTY
				{ key: 'xOnly', state: { x: 42, label: 'partial' } },
				{ key: 'badY', state: { x: 43, y: 'oops' } },
				// Non-positional object state
				{ key: 'status', state: { hp: 75 } },
				// Primitive non-positional state
				{ key: 'flag', state: 'ready' }
			]
		});
		const ch = createSmoothChannel({
			apply: (s, c) => ({ hp: s.hp + (c.delta || 0) }),
			initial: { hp: 100 },
			transport: t,
			mode: 'pull'
		});
		try {
			await drainMicrotasks();

			const entries = new Map();
			const view = ch.sample((key, x, y, state, freshness) => {
				entries.set(key, { x, y, state, freshness });
			}, fakeMono);

			expect(view.local.positional).toBe(false);
			expect(Number.isNaN(view.local.x)).toBe(true);
			expect(Number.isNaN(view.local.y)).toBe(true);
			expect(view.local.state).toEqual({ hp: 100 });
			expect(view.remoteCount).toBe(4);

			// SAMPLE_EMPTY passes (key, state.x, numeric state.y or NaN, state, undefined)
			const xOnlyEntry = entries.get('xOnly');
			expect(xOnlyEntry.x).toBe(42);
			expect(Number.isNaN(xOnlyEntry.y)).toBe(true);
			expect(xOnlyEntry.state).toEqual({ x: 42, label: 'partial' });
			expect(xOnlyEntry.freshness).toBeUndefined();

			const badYEntry = entries.get('badY');
			expect(badYEntry.x).toBe(43);
			expect(Number.isNaN(badYEntry.y)).toBe(true);
			expect(badYEntry.state).toEqual({ x: 43, y: 'oops' });
			expect(badYEntry.freshness).toBeUndefined();
			// Non-positional states pass (key, NaN, NaN, state, undefined)
			const statusEntry = entries.get('status');
			expect(Number.isNaN(statusEntry.x)).toBe(true);
			expect(Number.isNaN(statusEntry.y)).toBe(true);
			expect(statusEntry.state).toEqual({ hp: 75 });
			expect(statusEntry.freshness).toBeUndefined();

			const flagEntry = entries.get('flag');
			expect(Number.isNaN(flagEntry.x)).toBe(true);
			expect(Number.isNaN(flagEntry.y)).toBe(true);
			expect(flagEntry.state).toBe('ready');
			expect(flagEntry.freshness).toBeUndefined();
		} finally {
			ch.destroy();
		}
	});

	it('drives stall and overflow transitions via sample()', async () => {
		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			stallMs: 100,
			windowMaxAgeMs: 200
		});
		try {
			await drainMicrotasks();
			const stalls = [];
			const overflows = [];
			ch.onStall((s) => stalls.push(s));
			ch.onOverflow((o) => overflows.push(o));

			// Initial sample settles the post-sync dirty flag.
			MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'other', data: { x: 9, y: 9 } } });
			ch.sample(() => {}, fakeMono);
			ch.sample(() => {}, fakeMono + 16);
			expect(ch.stalled).toBe(false);

			// Advance past stallMs with no remote frames -> transitions to stalled and marks changed.
			fakeMono += 150;
			const stalledView = ch.sample(fakeMono);
			expect(ch.stalled).toBe(true);
			expect(stalls).toEqual([true]);
			expect(stalledView.changed).toBe(true);

			// A fresh remote frame clears stall on the next sample.
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 1, y: 1 } },
				t: fakeServerBase + (fakeMono - 10000)
			});
			const resumedView = ch.sample(fakeMono);
			expect(ch.stalled).toBe(false);
			expect(stalls).toEqual([true, false]);
			expect(resumedView.changed).toBe(true);

			// Age-based overflow detection runs inside sample() and triggers recovery resync.
			const syncsBefore = t.syncs;
			ch.command({ dx: 5 });
			fakeMono += 250; // past windowMaxAgeMs=200
			ch.sample(fakeMono);
			expect(ch.overflowed).toBe(true);
			expect(overflows).toEqual([true]);

			await drainMicrotasks();
			expect(t.syncs).toBe(syncsBefore + 1);
			expect(ch.overflowed).toBe(false);
			expect(overflows).toEqual([true, false]);
		} finally {
			ch.destroy();
		}
	});

	it('applies resumeEaseMs smoothly across sample() frames after a short-gap resync', async () => {
		const t = makeTransport();
		let resyncTargetX = 0;
		t.replyFactory = (count, name) => ({
			topic: name,
			t: fakeServerBase + (fakeMono - 10000),
			you: 'me',
			ack: 0,
			states: [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'other', state: { x: count === 1 ? 0 : resyncTargetX, y: 0 } }
			]
		});

		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			interpolationMs: 50,
			resumeEaseMs: 100,
			snapGapMs: 500
		});
		try {
			await drainMicrotasks();

			// Establish honest motion speed (1 unit/ms) and a last-rendered position of x = 50.
			fakeMono = 10050;
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 50, y: 0 } },
				t: 50050
			});
			fakeMono = 10100;
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 100, y: 0 } },
				t: 50100
			});

			let lastX = NaN;
			const capture = (key, x) => {
				if (key === 'other') lastX = x;
			};

			// Render at fakeMono=10100 (renderTime=50050) -> x = 50 recorded as last rendered.
			ch.sample(capture, 10100);
			expect(lastX).toBeCloseTo(50, 5);

			// Short-gap fresh resync (20ms <= snapGapMs) repositions other to x = 110.
			fakeMono = 10120;
			resyncTargetX = 110;
			ch.resync();
			await drainMicrotasks();

			// First post-resync frame starts right at the previous rendered position (no pop).
			const f0 = ch.sample(capture, 10120);
			expect(f0.changed).toBe(true);
			expect(lastX).toBeCloseTo(50, 5);

			// Midpoint of the 100ms ease window slides halfway from 50 toward 110.
			const fMid = ch.sample(capture, 10170);
			expect(fMid.changed).toBe(true);
			expect(lastX).toBeCloseTo(80, 5);

			// Past the 100ms ease window lands cleanly on the new basis (110).
			const fEnd = ch.sample(capture, 10230);
			expect(fEnd.changed).toBe(true);
			expect(lastX).toBeCloseTo(110, 5);

			// Next frame with no further motion settles cleanly.
			const fSettled = ch.sample(capture, 10246);
			expect(fSettled.changed).toBe(false);
		} finally {
			ch.destroy();
		}
	});
});

describe('dirty-gated rendering with forEachRemote', () => {
	it('drives interpolation playback across frames via sample() -> changed -> forEachRemote() until settled', async () => {
		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			interpolationMs: 50,
			extrapolateMs: 50
		});
		try {
			await drainMicrotasks();

			fakeMono = 10000;
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 0, y: 0 } },
				t: 50000
			});
			fakeMono = 10080;
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 80, y: 0 } },
				t: 50080
			});

			const paintedXs = [];
			let skippedFrames = 0;

			// Step display frames every 16ms from t=10080 to t=10400 using dirty-gated pattern.
			for (let mono = 10080; mono <= 10400; mono += 16) {
				const frame = ch.sample(mono);
				if (!frame.changed) {
					skippedFrames++;
					continue;
				}
				ch.forEachRemote((key, x) => {
					if (key === 'other') paintedXs.push(x);
				});
			}

			// Multiple distinct interpolated frames were painted between packets.
			let advances = 0;
			for (let i = 1; i < paintedXs.length; i++) {
				if (paintedXs[i] > paintedXs[i - 1]) advances++;
			}
			expect(advances).toBeGreaterThanOrEqual(4);
			// Once the ring settled, subsequent frames reported changed: false and were skipped.
			expect(skippedFrames).toBeGreaterThanOrEqual(3);
		} finally {
			ch.destroy();
		}
	});

	it.each(['skipped', 'broken off by its visitor'])('goes on reporting changes after a frame that was %s', async (how) => {
		const t = makeTransport();
		const ch = createSmoothChannel({ apply: applyMove, initial: { x: 0, y: 0 }, transport: t, mode: 'pull', interpolationMs: 50, extrapolateMs: 50 });
		try {
			await drainMicrotasks();
			for (const [mono, x] of [[10000, 0], [10080, 80]]) {
				fakeMono = mono;
				MockWebSocket._last.emit({ topic: wire(t), event: 'update', data: { key: 'mover', data: { x, y: 0 } }, t: 40000 + mono });
			}
			// The renderer draws every third changed frame.
			let changed = 0, idle = 0, drawn = 0;
			for (let mono = 10080; mono <= 10600; mono += 16) {
				if (!ch.sample(mono).changed) { idle++; continue; }
				if (changed++ % 3 === 2) ch.forEachRemote((key, x) => { if (key === 'mover') drawn = x; });
				else if (how !== 'skipped') expect(() => ch.forEachRemote(() => { throw new Error('lost context'); })).toThrow('lost context');
			}
			expect(changed).toBeGreaterThan(6);
			expect(drawn).toBeGreaterThan(70);
			// It ends when everybody rests, also for a caller that never draws them.
			expect(idle).toBeGreaterThan(10);
		} finally {
			ch.destroy();
		}
	});

	it('forEachRemote initializes renderTime when called before the first sample() and ignores non-functions', async () => {
		const t = makeTransport({
			states: [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'other', state: { x: 12, y: 34 } }
			]
		});
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull'
		});
		try {
			await drainMicrotasks();
			expect(() => ch.forEachRemote(/** @type {any} */ (null))).not.toThrow();

			const seen = [];
			ch.forEachRemote((key, x, y, state, freshness) => {
				seen.push({ key, x, y, state, freshness });
			});
			expect(seen).toEqual([{
				key: 'other',
				x: 12,
				y: 34,
				state: { x: 12, y: 34 },
				freshness: 'live'
			}]);
		} finally {
			ch.destroy();
		}
	});

	it('forEachRemote refreshes activeRenderTime after a fresh resync onto a shifted server clock', async () => {
		const t = makeTransport();
		t.replyFactory = (count, name) => ({
			topic: name,
			t: count === 1 ? 50000 : 900000,
			you: 'me',
			ack: 0,
			states: [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'other', state: { x: count === 1 ? 10 : 0, y: 0 } }
			]
		});
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			interpolationMs: 50,
			extrapolateMs: 100,
			resumeEaseMs: 0
		});
		try {
			await drainMicrotasks();

			// Call forEachRemote before any sample(): initializes activeRenderTime on the 50000 axis.
			const beforeResync = [];
			ch.forEachRemote((key, x) => beforeResync.push({ key, x }));
			expect(beforeResync).toEqual([{ key: 'other', x: 10 }]);

			// Fresh resync onto a shifted server clock (900000) resets hasSampled.
			fakeMono = 10020;
			ch.resync();
			await drainMicrotasks();

			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 0, y: 0 } },
				t: 900000
			});
			fakeMono = 10120;
			MockWebSocket._last.emit({
				topic: wire(t),
				event: 'update',
				data: { key: 'other', data: { x: 100, y: 0 } },
				t: 900100
			});

			// At fakeMono=10100, estServerNow=900080, so fresh renderTime=900030 -> interpolated x=30.
			// Stale pre-resync renderTime (49950) would have clamped at oldest sample x=0.
			fakeMono = 10100;
			const afterResync = [];
			ch.forEachRemote((key, x) => afterResync.push({ key, x }));
			expect(afterResync).toHaveLength(1);
			expect(afterResync[0].key).toBe('other');
			expect(afterResync[0].x).toBeCloseTo(30, 5);
		} finally {
			ch.destroy();
		}
	});
});

describe('visitor safety, destroy(), and push-mode compatibility', () => {
	it('honors mono=0 and falls back to monotonicNow() for NaN and Infinity', async () => {
		const t = makeTransport({ t: undefined });
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			interpolationMs: 50
		});
		try {
			await drainMicrotasks();
			fakeMono = 10000;
			const visited = [];
			const visitor = (key) => visited.push(key);

			// Without a server clock seed, beginFrame(mono) returns mono - 50.
			expect(ch.sample(0, visitor).renderTime).toBe(-50);
			expect(ch.sample(visitor, 0).renderTime).toBe(-50);
			expect(ch.sample(NaN, visitor).renderTime).toBe(9950);
			expect(ch.sample(Infinity, visitor).renderTime).toBe(9950);
			expect(ch.sample(visitor, NaN).renderTime).toBe(9950);
			expect(ch.sample(visitor, Infinity).renderTime).toBe(9950);
			expect(visited).toEqual(['other', 'other', 'other', 'other', 'other', 'other']);
		} finally {
			ch.destroy();
		}
	});

	it('throws on re-entrant sample() inside a visitor or sendCommand while preserving outer iteration when caught', async () => {
		const t = makeTransport({
			states: [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'a', state: { x: 1, y: 2 } },
				{ key: 'b', state: { x: 3, y: 4 } }
			]
		});
		let sendCommandErr = null;
		let reenterInSend = false;
		const origSend = t.sendCommand;
		t.sendCommand = (batch) => {
			origSend(batch);
			if (reenterInSend) {
				try {
					ch.sample();
				} catch (err) {
					sendCommandErr = err;
				}
			}
		};

		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull',
			cmdRate: 0
		});
		try {
			await drainMicrotasks();

			// Re-entrant sample() inside a sample() visitor throws; catching leaves outer iteration intact.
			const visitedInSample = [];
			let visitorErr = null;
			ch.sample((key) => {
				visitedInSample.push(key);
				if (key === 'a') {
					try {
						ch.sample();
					} catch (err) {
						visitorErr = err;
					}
				}
			}, fakeMono);
			expect(visitorErr).toBeInstanceOf(Error);
			expect(visitorErr.message).toContain('re-entrantly');
			expect(visitedInSample).toEqual(['a', 'b']);

			// Re-entrant sample() inside forEachRemote() throws; catching leaves outer iteration intact.
			const visitedInForEach = [];
			let forEachErr = null;
			ch.forEachRemote((key) => {
				visitedInForEach.push(key);
				if (key === 'a') {
					try {
						ch.sample();
					} catch (err) {
						forEachErr = err;
					}
				}
			});
			expect(forEachErr).toBeInstanceOf(Error);
			expect(forEachErr.message).toContain('re-entrantly');
			expect(visitedInForEach).toEqual(['a', 'b']);

			// Re-entrant sample() inside sendCommand throws; catching lets outer sample() complete cleanly.
			reenterInSend = true;
			ch.command({ dx: 5, dy: 0 });
			const visitedAfterFlush = [];
			const view = ch.sample((key) => visitedAfterFlush.push(key), fakeMono + 16);
			expect(sendCommandErr).toBeInstanceOf(Error);
			expect(sendCommandErr.message).toContain('re-entrantly');
			expect(view.local.x).toBe(5);
			expect(visitedAfterFlush).toEqual(['a', 'b']);

			// Uncaught re-entrant error inside sendCommand does not leave stepping stuck true.
			t.sendCommand = () => { ch.sample(); };
			ch.command({ dx: 1, dy: 0 });
			expect(() => ch.sample(fakeMono + 32)).toThrow(/re-entrantly/);
			t.sendCommand = origSend;
			expect(ch.sample(fakeMono + 48).local.x).toBe(6);
		} finally {
			ch.destroy();
		}
	});

	it('bails out cleanly when destroy() is called inside sendCommand or stallCb during sample()', async () => {
		// Case 1: destroy() triggered inside sendCommand during sample()
		const t1 = makeTransport();
		const ch1 = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t1,
			mode: 'pull',
			stallMs: 50,
			windowMaxAgeMs: 100,
			cmdRate: 0
		});
		await drainMicrotasks();

		const stalls1 = [];
		const overflows1 = [];
		ch1.onStall((s) => stalls1.push(s));
		ch1.onOverflow((o) => overflows1.push(o));

		// Drive into stalled state first.
		MockWebSocket._last.emit({ topic: wire(t1), event: 'update', data: { key: 'other', data: { x: 9, y: 9 } } });
		fakeMono += 80;
		ch1.sample(fakeMono);
		expect(ch1.stalled).toBe(true);
		expect(stalls1).toEqual([true]);

		ch1.command({ dx: 2, dy: 0 });
		t1.sendCommand = () => ch1.destroy();
		const syncsBefore1 = t1.syncs;
		const visitor1 = vi.fn();

		fakeMono += 200; // also past windowMaxAgeMs
		const view1 = ch1.sample(visitor1, fakeMono);
		expect(view1.local.state).toBeNull();
		expect(view1.local.positional).toBe(false);
		expect(Number.isNaN(view1.local.x)).toBe(true);
		expect(Number.isNaN(view1.local.y)).toBe(true);
		expect(view1.changed).toBe(false);
		expect(view1.remoteCount).toBe(0);
		expect(view1.renderTime).toBe(0);
		// Must not flip ch1.stalled back to false after merged.clear() in destroy().
		expect(ch1.stalled).toBe(true);
		expect(stalls1).toEqual([true]);
		expect(overflows1).toEqual([]);
		expect(t1.syncs).toBe(syncsBefore1);
		expect(visitor1).not.toHaveBeenCalled();
		expect(ch1.stats().clockSynced).toBe(false);
		expect(ch1.stats().remoteCount).toBe(0);

		// Case 2: destroy() triggered inside stallCb during sample()
		fakeMono = 10000;
		const t2 = makeTransport();
		const ch2 = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t2,
			mode: 'pull',
			stallMs: 50,
			windowMaxAgeMs: 100,
			cmdRate: 0
		});
		await drainMicrotasks();

		const overflows2 = [];
		ch2.onOverflow((o) => overflows2.push(o));
		ch2.command({ dx: 3, dy: 0 });
		ch2.sample(fakeMono); // flushes command, leaves it un-acked
		const syncsBefore2 = t2.syncs;

		ch2.onStall((s) => {
			if (s) ch2.destroy();
		});
		const visitor2 = vi.fn();

		MockWebSocket._last.emit({ topic: wire(t2), event: 'update', data: { key: 'other', data: { x: 9, y: 9 } } });
		fakeMono += 200; // crosses both stallMs and windowMaxAgeMs
		const view2 = ch2.sample(visitor2, fakeMono);
		expect(view2.local.state).toBeNull();
		expect(view2.local.positional).toBe(false);
		expect(Number.isNaN(view2.local.x)).toBe(true);
		expect(view2.changed).toBe(false);
		expect(view2.remoteCount).toBe(0);
		expect(view2.renderTime).toBe(0);
		expect(ch2.stalled).toBe(true);
		expect(overflows2).toEqual([]);
		expect(t2.syncs).toBe(syncsBefore2);
		expect(visitor2).not.toHaveBeenCalled();
		expect(ch2.stats().clockSynced).toBe(false);
		expect(ch2.stats().remoteCount).toBe(0);

		// Case 3: destroy() triggered inside overflowCb during sample()
		fakeMono = 10000;
		const t3 = makeTransport();
		const ch3 = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t3,
			mode: 'pull',
			stallMs: 5000,
			windowMaxAgeMs: 100,
			cmdRate: 0
		});
		await drainMicrotasks();

		ch3.command({ dx: 1, dy: 0 });
		ch3.sample(fakeMono); // flush command, leave un-acked
		const syncsBefore3 = t3.syncs;
		ch3.onOverflow((o) => {
			if (o) ch3.destroy();
		});
		const visitor3 = vi.fn();

		fakeMono += 200; // past windowMaxAgeMs
		const view3 = ch3.sample(visitor3, fakeMono);
		expect(view3.local.state).toBeNull();
		expect(view3.changed).toBe(false);
		expect(view3.remoteCount).toBe(0);
		expect(view3.renderTime).toBe(0);
		expect(t3.syncs).toBe(syncsBefore3);
		expect(visitor3).not.toHaveBeenCalled();
		expect(ch3.stats().clockSynced).toBe(false);
	});
	it('restores visitor state when a visitor throws or re-enters forEachRemote', async () => {
		const t = makeTransport({
			states: [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'a', state: { x: 1, y: 2 } },
				{ key: 'b', state: { x: 3, y: 4 } }
			]
		});
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull'
		});
		try {
			await drainMicrotasks();

			// Throwing visitor propagates error and does not poison future visits.
			expect(() => ch.sample(() => {
				throw new Error('visitor boom');
			}, fakeMono)).toThrow('visitor boom');

			const afterThrow = [];
			ch.forEachRemote((key) => afterThrow.push(key));
			expect(afterThrow).toEqual(['a', 'b']);

			// Re-entrant visitor inside forEachRemote preserves the outer visitor for remaining entries.
			const log = [];
			ch.sample((outerKey) => {
				log.push('outer:' + outerKey);
				if (outerKey === 'a') {
					ch.forEachRemote((innerKey) => log.push('inner:' + innerKey));
				}
			}, fakeMono + 16);
			expect(log).toEqual(['outer:a', 'inner:a', 'inner:b', 'outer:b']);
		} finally {
			ch.destroy();
		}
	});

	it('destroy() clears frame state/callbacks and makes subsequent sample() and forEachRemote() safe no-ops', async () => {
		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 7, y: 8 },
			transport: t,
			mode: 'pull'
		});
		await drainMicrotasks();

		const viewBefore = ch.sample(fakeMono);
		expect(viewBefore.local.state).toEqual({ x: 0, y: 0 });
		expect(viewBefore.local.positional).toBe(true);
		expect(viewBefore.remoteCount).toBe(1);

		ch.destroy();
		// State reference is released immediately on destroy().
		expect(viewBefore.local.state).toBeNull();

		const visitor = vi.fn();
		const viewAfter = ch.sample(visitor, fakeMono + 16);
		expect(viewAfter).toBe(viewBefore);
		expect(viewAfter.local).toBe(viewBefore.local);
		expect(viewAfter.local.state).toBeNull();
		expect(viewAfter.local.positional).toBe(false);
		expect(Number.isNaN(viewAfter.local.x)).toBe(true);
		expect(Number.isNaN(viewAfter.local.y)).toBe(true);
		expect(viewAfter.changed).toBe(false);
		expect(viewAfter.remoteCount).toBe(0);
		expect(visitor).not.toHaveBeenCalled();

		ch.forEachRemote(visitor);
		expect(visitor).not.toHaveBeenCalled();
	});

	it('handles a visitor that calls destroy() mid-iteration cleanly', async () => {
		const t = makeTransport({
			states: [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'a', state: { x: 1, y: 2 } },
				{ key: 'b', state: { x: 3, y: 4 } }
			]
		});
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			mode: 'pull'
		});
		await drainMicrotasks();

		const seen = [];
		const view = ch.sample((key) => {
			seen.push(key);
			ch.destroy();
		}, fakeMono);
		expect(seen).toEqual(['a']);
		expect(view.local.state).toBeNull();
		expect(view.remoteCount).toBe(0);
	});

	it('reports each update to sample() and to the onFrame consumer, whoever asks first', async () => {
		const t = makeTransport({ states: [{ key: 'other', state: { hp: 75 } }] });
		const ch = createSmoothChannel({ apply: applyMove, initial: { x: 0, y: 0 }, transport: t, cmdRate: 0 });
		const original = globalThis.requestAnimationFrame;
		let frame;
		globalThis.requestAnimationFrame = cb => { frame = cb; return 1; };
		try {
			await drainMicrotasks();
			const seen = [];
			ch.onFrame((_local, remote) => {
				seen.push(remote.get('other').hp);
				expect(ch.sample().remoteCount).toBe(1);
			});
			const read = () => {
				const rows = [];
				const view = ch.sample((key, _x, _y, state) => rows.push([key, state.hp]), fakeMono);
				return [view.changed, rows];
			};
			const update = hp => MockWebSocket._last.emit({
				topic: wire(t), event: 'update', data: { key: 'other', data: { hp } }, t: fakeServerBase + 1
			});
			expect(read()).toEqual([true, [['other', 75]]]);
			expect(read()).toEqual([false, [['other', 75]]]);
			frame();
			expect(seen).toEqual([75]);
			const before = ch.sample().renderTime;
			update(10);
			ch.command({ dx: 4 });
			fakeMono += 50;
			expect(read()).toEqual([true, [['other', 10]]]);
			const view = ch.sample(fakeMono + 60_000);
			expect(t.sent).toHaveLength(0);
			expect(ch.stats().stalled).toBe(false);
			expect(ch.stats().overflowed).toBe(false);
			expect(view.renderTime).toBe(before);
			expect(view.local.state.x).toBe(4);
			expect(view.local.x).toBe(0);
			frame();
			expect(t.sent).toHaveLength(1);
			expect(ch.sample().renderTime).toBeGreaterThan(before);
			expect(seen).toEqual([75, 10]);
			update(20);
			frame();
			expect(seen).toEqual([75, 10, 20]);
			expect(read()).toEqual([false, [['other', 20]]]);
			update(30);
			ch.onFrame((_local, remote) => seen.push(remote.get('other').hp));
			frame();
			expect(read()).toEqual([true, [['other', 30]]]);
			expect(seen).toEqual([75, 10, 20, 30]);
		} finally {
			globalThis.requestAnimationFrame = original;
			ch.destroy();
		}
	});

	it('observes changes between positional and non-positional state before the next paint', async () => {
		const original = globalThis.requestAnimationFrame;
		let frame;
		globalThis.requestAnimationFrame = cb => { frame = cb; return 1; };
		const t = makeTransport({ states: [] });
		const ch = createSmoothChannel({ apply: (_, cmd) => cmd, initial: { x: 20 }, transport: t });
		try {
			await drainMicrotasks();
			ch.onFrame(() => {});
			expect(ch.sample().local).toMatchObject({ positional: true, x: 20, y: NaN });
			frame();
			ch.command({ hidden: true });
			expect(ch.sample().local).toMatchObject({ positional: false, x: NaN, y: NaN });
			frame();
			ch.command({ x: 9, y: 11 });
			expect(ch.sample().local).toMatchObject({ positional: true, x: 9, y: 11 });
		} finally {
			globalThis.requestAnimationFrame = original;
			ch.destroy();
		}
	});

	it('paints the same playback with and without sample() calls around each frame', async () => {
		const original = globalThis.requestAnimationFrame;
		let queue = [];
		globalThis.requestAnimationFrame = cb => queue.push(cb);
		const open = () => {
			const t = makeTransport();
			const painted = [];
			const ch = createSmoothChannel({ apply: applyMove, initial: { x: 0, y: 0 }, transport: t, cmdRate: 0 });
			return { t, ch, painted };
		};
		const [plain, sampled] = [open(), open()];
		try {
			await drainMicrotasks();
			for (const { ch, painted } of [plain, sampled]) {
				ch.onFrame((local, remote) => painted.push([fakeMono, local.x, remote.get('other').x]));
			}
			const frames = [];
			for (let i = 0; i < 60; i++) {
				fakeMono += 16;
				if (i < 20 && i % 3 === 0) {
					for (const { t, ch } of [plain, sampled]) {
						MockWebSocket._last.emit({
							topic: wire(t), event: 'update',
							data: { key: 'other', data: { x: i * 2, y: 0 } }, t: fakeServerBase + (fakeMono - 10000)
						});
						ch.command({ dx: 1 });
					}
				}
				const positions = [];
				const previous = plain.painted.at(-1);
				sampled.ch.sample((_key, x) => positions.push(x), fakeMono + 60_000);
				if (previous) expect(positions).toEqual([previous[2]]);
				expect(sampled.t.sent).toEqual(plain.t.sent);
				const run = queue;
				queue = [];
				for (const cb of run) cb();
				if (i % 2) {
					const view = sampled.ch.sample((_key, x) => positions.push(x));
					frames.push(view.changed);
					expect(view.local.x).toBe(plain.painted.at(-1)[1]);
					expect(positions[1]).toBe(plain.painted.at(-1)[2]);
				}
			}
			expect(plain.painted.length).toBeGreaterThan(20);
			expect(plain.painted.length).toBeLessThan(60);
			expect(sampled.painted).toEqual(plain.painted);
			expect(frames[0]).toBe(true);
			expect(frames.at(-1)).toBe(false);
		} finally {
			globalThis.requestAnimationFrame = original;
			plain.ch.destroy();
			sampled.ch.destroy();
		}
	});

	it('supports sample() and forEachRemote() on a default push-mode channel without onFrame and cancels pending flushTimer', async () => {
		const cleared = [];
		const scheduled = [];
		setRuntimeEnv({
			clock: {
				now: () => fakeServerBase + (fakeMono - 10000),
				monotonic: () => fakeMono,
				wallEpoch: () => fakeServerBase + (fakeMono - 10000)
			},
			timers: {
				set(cb, ms, ...args) {
					const handle = setTimeout(cb, ms, ...args);
					scheduled.push(handle);
					return handle;
				},
				clear(handle) {
					cleared.push(handle);
					return clearTimeout(handle);
				}
			}
		});

		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t
		});
		try {
			await drainMicrotasks();
			expect(rafCalls).toBe(0);

			// Push-mode headless command schedules a fallback flush timer.
			const id = ch.command({ dx: 3, dy: 4 });
			expect(scheduled.length).toBeGreaterThanOrEqual(1);
			const flushHandle = scheduled[scheduled.length - 1];

			// Calling sample() on the push-mode channel drains the queue and clears flushTimer.
			const remotes = [];
			const view = ch.sample((key, x, y) => remotes.push({ key, x, y }), fakeMono);
			expect(cleared).toContain(flushHandle);
			expect(t.sent).toEqual([[{ id, cmd: { dx: 3, dy: 4 } }]]);
			expect(view.local.positional).toBe(true);
			expect(view.local.x).toBe(3);
			expect(view.local.y).toBe(4);
			expect(remotes).toEqual([{ key: 'other', x: 0, y: 0 }]);
			expect(rafCalls).toBe(0);

			// forEachRemote also works on the push-mode channel.
			const secondPass = [];
			ch.forEachRemote((key) => secondPass.push(key));
			expect(secondPass).toEqual(['other']);
		} finally {
			ch.destroy();
		}
	});

	it('leaves push-mode flushTimer armed when sample() runs within minFlushMs and flushes when timer fires', async () => {
		const pendingTimers = new Map();
		const clearedHandles = [];
		let nextHandle = 1;
		setRuntimeEnv({
			clock: {
				now: () => fakeServerBase + (fakeMono - 10000),
				monotonic: () => fakeMono,
				wallEpoch: () => fakeServerBase + (fakeMono - 10000)
			},
			timers: {
				set(cb, ms) {
					const handle = nextHandle++;
					pendingTimers.set(handle, { cb, ms });
					return handle;
				},
				clear(handle) {
					clearedHandles.push(handle);
					pendingTimers.delete(handle);
				}
			}
		});

		const t = makeTransport();
		const ch = createSmoothChannel({
			apply: applyMove,
			initial: { x: 0, y: 0 },
			transport: t,
			cmdRate: 20 // 50ms minFlushMs
		});
		try {
			await drainMicrotasks();

			// The first batch flushes immediately on sample() and cancels its timer.
			const id1 = ch.command({ dx: 1, dy: 0 });
			ch.sample(fakeMono);
			expect(t.sent).toEqual([[{ id: id1, cmd: { dx: 1, dy: 0 } }]]);

			// The second batch, queued 20ms later (within 50ms minFlushMs), schedules a fallback flushTimer.
			fakeMono += 20;
			const id2 = ch.command({ dx: 2, dy: 0 });
			const armed = [...pendingTimers.keys()];
			expect(armed.length).toBeGreaterThanOrEqual(1);
			const timerHandle = armed[armed.length - 1];

			// sample() within minFlushMs does not flush and must NOT cancel the armed flushTimer.
			ch.sample(fakeMono);
			expect(t.sent).toHaveLength(1);
			expect(clearedHandles).not.toContain(timerHandle);
			expect(pendingTimers.has(timerHandle)).toBe(true);

			// Once minFlushMs has elapsed, firing the armed timer flushes batch 2.
			fakeMono += 40; // 60ms since last flush (>= 50ms)
			const entry = pendingTimers.get(timerHandle);
			pendingTimers.delete(timerHandle);
			entry.cb();
			expect(t.sent).toEqual([
				[{ id: id1, cmd: { dx: 1, dy: 0 } }],
				[{ id: id2, cmd: { dx: 2, dy: 0 } }]
			]);
		} finally {
			ch.destroy();
		}
	});
});

describe('automatic delay of a user who moves', () => {
	it('draws the others as late as for a user who only watches', async () => {
		const page = async (moves) => {
			const t = makeTransport();
			const ch = createSmoothChannel({ apply: applyMove, initial: { x: 0, y: 0 }, transport: t, mode: 'pull' });
			await drainMicrotasks();
			return { t, ch, moves, late: [], inbox: [] };
		};
		const pages = [await page(true), await page(false)];
		// Ticks of 16 ms, a broadcast on every third, up to 40 ms of jitter on
		// each frame, delivered in order. The other user runs 0.3 units per ms.
		let seed = 7;
		const jitter = () => (seed = (seed * 16807) % 2147483647) % 41;
		const start = fakeMono;
		for (let ms = 1; ms <= 8000; ms++) {
			fakeMono = start + ms;
			const now = fakeServerBase + ms;
			for (const p of pages) {
				const send = (event, data) => {
					const at = Math.max(ms + jitter(), p.inbox.at(-1)?.at ?? 0);
					p.inbox.push({ at, frame: { topic: wire(p.t), event, data, t: now } });
				};
				if (ms % 16 === 0) {
					if (ms % 48 === 0) send('update', { key: 'other', data: { x: ms * 0.3, y: 0 } });
					if (p.moves) send('ack', { id: p.ch.command({ dx: 1 }), state: p.ch.predicted, t: now });
				}
				while (p.inbox[0]?.at <= ms) MockWebSocket._last.emit(p.inbox.shift().frame);
				if (ms % 16 === 8) p.ch.sample((_key, x) => { if (ms > 5000) p.late.push(ms - x / 0.3); });
			}
		}
		const [mover, watcher] = pages.map((p) => p.late.reduce((a, b) => a + b) / p.late.length);
		for (const p of pages) p.ch.destroy();
		expect(watcher).toBeGreaterThan(90);
		expect(Math.abs(mover - watcher)).toBeLessThan(10);
	});
});
