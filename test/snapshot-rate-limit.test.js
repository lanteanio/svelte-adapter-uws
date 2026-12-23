import { expect, it } from 'vitest';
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
		for (let i = 0; i < 240; i++) expect(limit.request(socket, 'room-' + i)).toBeUndefined();
		const ready = [];
		for (const topic of ['room-0', 'a', 'b']) {
			limit.request(socket, topic).then(ok => { if (ok) ready.push([topic, clock.now()]); });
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
			wait.then(ok => { if (ok) ready.push([topic, clock.now()]); });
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
	for (const socket of [a, b]) expect(limit.request(socket, 'first')).toBeUndefined();
	for (let i = 0; i < 512; i++) queued.push(limit.request(a, 'room-' + i));
	expect(queued.at(-1)).toBeInstanceOf(Promise);
	expect(limit.request(a, 'extra')).toBe(false);
	const other = limit.request(b, 'other');
	limit.close(a);
	expect((await Promise.all(queued)).every(value => value === false)).toBe(true);
	expect(limit.request(a, 'first')).toBeUndefined();
	expect(limit.request(b, 'first')).toBeInstanceOf(Promise);
	limit.clear();
	await expect(other).resolves.toBe(false);
});

it('checks snapshot settings when either tracker starts', () => {
	for (const create of [createCursor, createPresence]) {
		for (const snapshotRateLimit of ['false', [], { cooldownMs: -1 }, { cooldownMs: Infinity }, { burst: 1.5 }, { refillPerSec: 0 }]) {
			expect(() => create({ snapshotRateLimit })).toThrow(/snapshotRateLimit/);
		}
		expect(() => create({ snapshotRateLimit: null })).not.toThrow();
	}
});
