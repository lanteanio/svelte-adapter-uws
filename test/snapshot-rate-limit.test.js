import { expect, it, vi } from 'vitest';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createSnapshotRateLimit } from '../src/plugins/_shared/snapshot-rate-limit.js';
import { createScheduler, createSeededRng } from '../src/runtime/sim-core.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';

it('refills the default burst every 25 ms without shortening the same-topic cooldown', async () => {
	const clock = createScheduler({ startEpoch: 0 });
	setRuntimeEnv(clock.buildEnv(createSeededRng(7)));
	try {
		const limit = createSnapshotRateLimit('cursor');
		const socket = {};
		for (let i = 0; i < 240; i++) expect(limit.request(socket, 'room-' + i)).toBeNull();
		const ready = [];
		for (const topic of ['room-0', 'a', 'b']) {
			limit.request(socket, topic).then(refused => { if (!refused) ready.push([topic, clock.now()]); });
		}
		await clock.advanceTo(249);
		expect(ready).toEqual([['a', 25], ['b', 50]]);
		await clock.advanceTo(250);
		expect(ready.at(2)).toEqual(['room-0', 250]);
		expect(clock.uncaught).toEqual([]);
	} finally {
		resetRuntimeEnv();
	}
});

it('drops one cancelled topic without spending a token or moving the others', async () => {
	const clock = createScheduler({ startEpoch: 0 });
	setRuntimeEnv(clock.buildEnv(createSeededRng(7)));
	try {
		const limit = createSnapshotRateLimit('cursor', { cooldownMs: 0, burst: 1, refillPerSec: 10 });
		const socket = {};
		expect(limit.request(socket, 'open')).toBeNull();
		const settled = [];
		for (const topic of ['left', 'a', 'b']) limit.request(socket, topic).then(refused => settled.push([topic, refused, clock.now()]));
		limit.cancel(socket, 'left');
		limit.cancel(socket, 'never asked');
		await clock.advanceTo(200);
		expect(settled).toEqual([['left', 'FORBIDDEN', 0], ['a', null, 100], ['b', null, 200]]);
		// The last waiting topic takes its deadline with it.
		const last = limit.request(socket, 'last');
		limit.cancel(socket, 'last');
		expect(await last).toBe('FORBIDDEN');
		await clock.advanceTo(300);
		expect(limit.request(socket, 'next')).toBeNull();
	} finally {
		resetRuntimeEnv();
	}
});

it('counts a request once that is served after a refusal', () => {
	const limit = createSnapshotRateLimit('cursor', { burst: 1, refillPerSec: 0.001 });
	const socket = {};
	expect(limit.request(socket, 'room')).toBeNull();
	limit.unserved(socket, 'room');
	limit.refund(socket);
	expect(limit.request(socket, 'room')).toBeNull();
	expect(limit.request(socket, 'next')).toBeInstanceOf(Promise);
	limit.close(socket);
});

it('lets the waiting request go when the one before it got no snapshot', async () => {
	const clock = createScheduler({ startEpoch: 0 });
	setRuntimeEnv(clock.buildEnv(createSeededRng(7)));
	try {
		const limit = createSnapshotRateLimit('cursor', { burst: 2, refillPerSec: 10 });
		const socket = {};
		const ready = [];
		const ask = topic => {
			const wait = limit.request(socket, topic);
			if (!wait) return ready.push([topic, clock.now()]);
			wait.then(refused => { if (!refused) ready.push([topic, clock.now()]); });
		};
		ask('room');
		ask('room');
		limit.unserved(socket, 'room');
		await clock.advanceTo(20);
		expect(ready).toEqual([['room', 0], ['room', 0]]);
		// Both tokens are gone, so a third refusal waits for the refill.
		limit.unserved(socket, 'room');
		ask('room');
		await clock.advanceTo(99);
		expect(ready).toHaveLength(2);
		await clock.advanceTo(100);
		expect(ready.at(2)).toEqual(['room', 100]);
		limit.close(socket);
		limit.unserved(socket, 'room');
	} finally {
		resetRuntimeEnv();
	}
});

it('bounds waiting topics and releases only the closing socket until clear', async () => {
	const limit = createSnapshotRateLimit('presence', { burst: 1, refillPerSec: 0.01 });
	const a = {}, b = {};
	const queued = [];
	for (const socket of [a, b]) expect(limit.request(socket, 'first')).toBeNull();
	for (let i = 0; i < 512; i++) queued.push(limit.request(a, 'room-' + i));
	expect(queued.at(-1)).toBeInstanceOf(Promise);
	expect(limit.request(a, 'extra')).toBe('RATE_LIMITED');
	const other = limit.request(b, 'other');
	limit.close(a);
	expect((await Promise.all(queued)).every(value => value === 'FORBIDDEN')).toBe(true);
	expect(limit.request(a, 'first')).toBeNull();
	expect(limit.request(b, 'first')).toBeInstanceOf(Promise);
	limit.clear();
	await expect(other).resolves.toBe('FORBIDDEN');
});

// Timers of a busy server come late, so requests find others that are overdue. Nothing
// but the time that has passed may add to the budget then.
it('serves a flood that keeps the timers from firing no more than its budget', async () => {
	const limit = createSnapshotRateLimit('cursor', { cooldownMs: 0, burst: 5, refillPerSec: 100 });
	const socket = {};
	let served = 0;
	const started = performance.now();
	for (let i = 0; performance.now() - started < 300; i++) {
		const turn = limit.request(socket, 'room-' + i);
		if (turn === null) served++;
		else if (turn !== 'RATE_LIMITED') turn.then((refused) => { if (refused === null) served++; });
		if (i % 50 === 49) await null;
	}
	const allowed = 5 + (performance.now() - started) / 10;
	limit.close(socket);
	expect(served).toBeGreaterThan(20);
	expect(served).toBeLessThanOrEqual(Math.ceil(allowed));
});

it('fills the budget once for a clock that was set back, also with a request waiting', async () => {
	let time = 1_000_000;
	setRuntimeEnv({ clock: { monotonic: () => time }, timers: { set: () => ({}), clear() {} } });
	try {
		const limit = createSnapshotRateLimit('cursor', { cooldownMs: 0, burst: 3, refillPerSec: 1 });
		const socket = {};
		const ask = (count) => Array.from({ length: count }, (_, i) => limit.request(socket, time + '-' + i));
		expect(ask(3)).toEqual([null, null, null]);
		const waiting = limit.request(socket, 'waits');
		expect(waiting).toBeInstanceOf(Promise);
		time = 500;
		expect(ask(3)).toEqual([null, null, null]);
		expect(await waiting).toBeNull();
		time++;
		expect(ask(1)[0]).toBeInstanceOf(Promise);
	} finally {
		resetRuntimeEnv();
	}
});

it('checks snapshot settings when either tracker starts', () => {
	for (const create of [createCursor, createPresence]) {
		for (const snapshotRateLimit of ['false', [], { cooldownMs: -1 }, { cooldownMs: Infinity }, { burst: 1.5 }, { refillPerSec: 0 }]) {
			expect(() => create({ snapshotRateLimit })).toThrow(/snapshotRateLimit/);
		}
		expect(() => create({ snapshotRateLimit: null })).not.toThrow();
	}
});

it.each([
	['fake timers', () => { vi.useFakeTimers(); return ms => vi.advanceTimersByTimeAsync(ms); }],
	['timers without a clock', () => {
		const timers = [];
		setRuntimeEnv({ timers: { set: (cb, ms) => timers.push({ cb, ms }), clear() {} } });
		return async ms => { expect(timers.map(timer => timer.ms)).toEqual([ms]); timers.pop().cb(); };
	}]
])('answers a waiting request on %s, and the same socket at once after them', async (_name, install) => {
	try {
		const limit = createSnapshotRateLimit('cursor', { burst: 2 });
		const socket = {};
		expect(limit.request(socket, 'before')).not.toBeInstanceOf(Promise);
		const advance = install();
		expect(limit.request(socket, 'room')).not.toBeInstanceOf(Promise);
		let answered = false;
		limit.request(socket, 'room').then(() => { answered = true; });
		await advance(250);
		expect(answered).toBe(true);
		vi.useRealTimers();
		resetRuntimeEnv();
		expect(limit.request(socket, 'other')).not.toBeInstanceOf(Promise);
	} finally {
		vi.useRealTimers();
		resetRuntimeEnv();
	}
});

it('starts anew for a socket when fake timers bring another clock', () => {
	const limit = createSnapshotRateLimit('cursor', { burst: 1 });
	const socket = {};
	expect(limit.request(socket, 'room')).not.toBeInstanceOf(Promise);
	vi.useFakeTimers();
	try {
		expect(limit.request(socket, 'room')).not.toBeInstanceOf(Promise);
		expect(limit.request(socket, 'room')).toBeInstanceOf(Promise);
	} finally {
		vi.useRealTimers();
	}
});

it('answers a socket whose request waited when the fake timers ended', async () => {
	const limit = createSnapshotRateLimit('cursor', { burst: 2 });
	const socket = {};
	const answered = [];
	const ask = name => Promise.resolve(limit.request(socket, name)).then(() => { answered.push(name); });
	vi.useFakeTimers();
	try {
		ask('room');
		ask('room');
	} finally {
		vi.useRealTimers();
	}
	// The next clock is behind until the limit has seen it, or ahead of the wait.
	await new Promise(resolve => setTimeout(resolve, 10));
	ask('room');
	ask('room');
	await vi.waitFor(() => expect(answered).toEqual(['room', 'room', 'room', 'room']), { timeout: 5000 });
});
