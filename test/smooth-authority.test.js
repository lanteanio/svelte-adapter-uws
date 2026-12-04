import { describe, it, expect, vi } from 'vitest';
import { createSmoothAuthority, SmoothDrainError, features } from '../src/plugins/smooth/server.js';
import { createSharedRandom } from '../src/plugins/smooth/random.js';
import { beginMetricRegistration, mirrorRegistry, readMetricMirror, resetMetricMirror } from '../src/runtime/utils/metrics.js';
import { mergeSamples } from '../src/runtime/utils/metrics-merge.js';
import { mockWs } from './_helpers.js';

// The authority is pure with respect to time and transport: the caller owns
// the tick cadence, so a test drives ticks by calling drain() directly.

/** Positional apply shared by the suites that assert on state values. */
function moveApply(s, c) {
	return { x: s.x + c.dx, y: s.y + c.dy };
}

/** An apply that records every application: order, firstTime, and rng draw. */
function recordingApply() {
	const calls = [];
	const apply = (s, c, ctx) => {
		calls.push({ cmd: c, firstTime: ctx.firstTime, draw: ctx.rng.float() });
		return { x: s.x + c.dx, y: s.y + c.dy };
	};
	return { apply, calls };
}

it('keeps a failed drain cause and committed result out of generic error serialization', () => {
	const cause = Object.freeze(new Error('application failed'));
	const partial = { updates: [], acks: [], events: [], idle: false };
	const error = new SmoothDrainError(cause, partial);
	expect(error).toBeInstanceOf(Error);
	expect(error.name).toBe('SmoothDrainError');
	expect(error.code).toBe('SMOOTH_DRAIN_FAILED');
	expect(error.cause).toBe(cause);
	expect(error.partial).toBe(partial);
	expect(JSON.parse(JSON.stringify(error))).toEqual({ name: 'SmoothDrainError', code: 'SMOOTH_DRAIN_FAILED' });
});

describe('createSmoothAuthority - ensure', () => {
	it('creates an entity with its initial state and a zero watermark', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws = mockWs();
		const init = { x: 1, y: 2 };
		expect(a.ensure('k', ws, init)).toEqual({ state: init, lastAckedId: 0 });
		expect(a.size).toBe(1);
		expect(a.get('k').state).toBe(init);
	});

	it('re-ensure on the same socket is a no-op returning current state and watermark', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws = mockWs();
		a.ensure('k', ws, { x: 0, y: 0 });
		a.enqueue('k', [{ id: 1, cmd: { dx: 1, dy: 0 } }, { id: 2, cmd: { dx: 1, dy: 0 } }]);
		a.drain();
		// The entity advanced; re-ensure must not reset or replace anything.
		const r = a.ensure('k', ws, { x: 999, y: 999 });
		expect(r.state).toEqual({ x: 2, y: 0 });
		expect(r.lastAckedId).toBe(2);
		// Queued-but-undrained commands also survive a same-socket re-ensure.
		a.enqueue('k', [{ id: 3, cmd: { dx: 5, dy: 0 } }]);
		a.ensure('k', ws, { x: 999, y: 999 });
		const tick = a.drain();
		expect(tick.acks).toHaveLength(1);
		expect(tick.acks[0].id).toBe(3);
		expect(tick.acks[0].state).toEqual({ x: 7, y: 0 });
	});

	it('re-ensure on a NEW socket keeps the state but resets the command stream', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();
		const ws2 = mockWs();
		a.ensure('k', ws1, { x: 0, y: 0 });
		a.enqueue('k', [{ id: 1, cmd: { dx: 1, dy: 0 } }]);
		a.drain();
		a.enqueue('k', [{ id: 2, cmd: { dx: 1, dy: 0 } }]); // queued on the dying socket
		const r = a.ensure('k', ws2, { x: 999, y: 999 });
		// Authoritative state persists across the reconnect...
		expect(r.state).toEqual({ x: 1, y: 0 });
		// ...but the watermark resets (ids belong to the client stream) and
		// the stale queue is dropped.
		expect(r.lastAckedId).toBe(0);
		const tick = a.drain();
		expect(tick.acks).toEqual([]);
		expect(tick.updates).toEqual([]);
		// The fresh stream's ids are simply echoed.
		a.enqueue('k', [{ id: 1, cmd: { dx: 3, dy: 0 } }]);
		const tick2 = a.drain();
		expect(tick2.acks[0]).toMatchObject({ key: 'k', ws: ws2, id: 1, state: { x: 4, y: 0 } });
	});
});

describe('createSmoothAuthority - enqueue', () => {
	it('ignores unknown keys', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		expect(a.enqueue('ghost', [{ id: 1, cmd: {} }])).toBe(false);
		expect(a.drain().acks).toEqual([]);
	});

	it('rejects non-arrays and empty batches', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		expect(a.enqueue('k', [])).toBe(false);
		expect(a.enqueue('k', null)).toBe(false);
		expect(a.enqueue('k', { id: 1, cmd: {} })).toBe(false);
	});

	it('skips invalid ids and queues the rest', () => {
		const { apply, calls } = recordingApply();
		const a = createSmoothAuthority({ apply });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		expect(a.enqueue('k', [null, { id: 'x', cmd: {} }, { id: -1, cmd: {} }, { id: 1.5, cmd: {} }])).toBe(false);
		expect(a.enqueue('k', [{ id: 2.5, cmd: {} }, { id: 7, cmd: { dx: 1, dy: 1 } }])).toBe(true);
		const tick = a.drain();
		expect(calls).toHaveLength(1);
		expect(tick.acks[0].id).toBe(7);
	});

	it('drops oldest beyond queueCap', () => {
		const { apply, calls } = recordingApply();
		const a = createSmoothAuthority({ apply, queueCap: 2 });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		a.enqueue('k', [
			{ id: 1, cmd: { dx: 1, dy: 0, tag: 'one' } },
			{ id: 2, cmd: { dx: 1, dy: 0, tag: 'two' } },
			{ id: 3, cmd: { dx: 1, dy: 0, tag: 'three' } }
		]);
		const tick = a.drain();
		expect(calls.map((c) => c.cmd.tag)).toEqual(['two', 'three']);
		expect(tick.acks[0].id).toBe(3);
		expect(tick.acks[0].state).toEqual({ x: 2, y: 0 });
	});
});

describe('createSmoothAuthority - drain', () => {
	it('applies queued commands in order with firstTime always true', () => {
		const { apply, calls } = recordingApply();
		const a = createSmoothAuthority({ apply });
		const ws = mockWs();
		a.ensure('k', ws, { x: 0, y: 0 });
		a.enqueue('k', [{ id: 1, cmd: { dx: 1, dy: 0, n: 1 } }, { id: 2, cmd: { dx: 2, dy: 0, n: 2 } }]);
		a.enqueue('k', [{ id: 3, cmd: { dx: 3, dy: 0, n: 3 } }]);
		const tick = a.drain();
		expect(calls.map((c) => c.cmd.n)).toEqual([1, 2, 3]);
		expect(calls.every((c) => c.firstTime === true)).toBe(true);
		// One ack per entity per tick, carrying the LAST applied id and the
		// final state - the owner's copy of truth.
		expect(tick.acks).toEqual([{ key: 'k', ws, id: 3, state: { x: 6, y: 0 } }]);
		expect(tick.updates).toEqual([{ key: 'k', state: { x: 6, y: 0 }, ws, commanded: true }]);
		expect(tick.idle).toBe(false);
	});

	it('reseeds the rng per command id: draws match across authorities and the client generator', () => {
		const first = recordingApply();
		const a = createSmoothAuthority({ apply: first.apply });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		a.enqueue('k', [{ id: 42, cmd: { dx: 0, dy: 0 } }, { id: 43, cmd: { dx: 0, dy: 0 } }]);
		a.drain();

		const second = recordingApply();
		const b = createSmoothAuthority({ apply: second.apply });
		b.ensure('other', mockWs(), { x: 0, y: 0 });
		b.enqueue('other', [{ id: 42, cmd: { dx: 0, dy: 0 } }, { id: 43, cmd: { dx: 0, dy: 0 } }]);
		b.drain();

		expect(second.calls.map((c) => c.draw)).toEqual(first.calls.map((c) => c.draw));
		// The draw is the id-seeded stream every side shares.
		const ref = createSharedRandom();
		ref.reseed(42);
		expect(first.calls[0].draw).toBe(ref.float());
		ref.reseed(43);
		expect(first.calls[1].draw).toBe(ref.float());
	});

	it('updates contain only entities whose state reference changed', () => {
		// An apply that moves only when the command says so, by returning the
		// same reference for a no-op - the documented "unchanged" signal.
		const apply = (s, c) => (c.move ? { x: s.x + 1, y: 0 } : s);
		const a = createSmoothAuthority({ apply });
		const ws1 = mockWs();
		const ws2 = mockWs();
		a.ensure('mover', ws1, { x: 0, y: 0 });
		a.ensure('idler', ws2, { x: 0, y: 0 });
		a.enqueue('mover', [{ id: 1, cmd: { move: true } }]);
		a.enqueue('idler', [{ id: 1, cmd: { move: false } }]);
		const tick = a.drain();
		// Both owners get their acknowledgement, only the mover broadcasts.
		expect(tick.acks.map((x) => x.key)).toEqual(['mover', 'idler']);
		expect(tick.updates.map((x) => x.key)).toEqual(['mover']);
	});

	it('drains multiple entities in insertion order within one tick', () => {
		const { apply, calls } = recordingApply();
		const a = createSmoothAuthority({ apply });
		a.ensure('a', mockWs(), { x: 0, y: 0 });
		a.ensure('b', mockWs(), { x: 0, y: 0 });
		a.enqueue('b', [{ id: 1, cmd: { dx: 0, dy: 0, who: 'b' } }]);
		a.enqueue('a', [{ id: 1, cmd: { dx: 0, dy: 0, who: 'a' } }]);
		const tick = a.drain();
		// Entity order is creation order, not enqueue order.
		expect(calls.map((c) => c.cmd.who)).toEqual(['a', 'b']);
		expect(tick.acks.map((x) => x.key)).toEqual(['a', 'b']);
	});
});

describe('createSmoothAuthority - onMissing and idle', () => {
	it('without onMissing an entity rests after one command-less tick', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		a.enqueue('k', [{ id: 1, cmd: { dx: 1, dy: 0 } }]);
		expect(a.drain().idle).toBe(false); // just applied: may still have motion
		const tick = a.drain();
		expect(tick.updates).toEqual([]);
		expect(tick.acks).toEqual([]);
		expect(tick.idle).toBe(true);
	});

	it('onMissing advances command-less ACTIVE entities until they signal rest', () => {
		let mode = 'glide';
		const onMissingCalls = [];
		const a = createSmoothAuthority({
			apply: moveApply,
			onMissing: (state, lastCommand) => {
				onMissingCalls.push({ state, lastCommand });
				if (mode === 'glide') return { x: state.x + 1, y: state.y };
				if (mode === 'rest-same') return state;
				return undefined;
			}
		});
		const ws = mockWs();
		a.ensure('k', ws, { x: 0, y: 0 });
		const lastCmd = { dx: 5, dy: 0 };
		a.enqueue('k', [{ id: 1, cmd: lastCmd }]);
		a.drain(); // applies the command: state x 5, entity active

		// Command-less ticks glide through onMissing: still updating, not idle.
		let tick = a.drain();
		expect(onMissingCalls).toHaveLength(1);
		expect(onMissingCalls[0].lastCommand).toBe(lastCmd);
		expect(tick.updates).toEqual([{ key: 'k', state: { x: 6, y: 0 }, ws, commanded: false }]);
		expect(tick.acks).toEqual([]); // no command, nothing to acknowledge
		expect(tick.idle).toBe(false);
		tick = a.drain();
		expect(tick.updates[0].state).toEqual({ x: 7, y: 0 });

		// Returning the same reference signals rest: no update, idle once all rest.
		mode = 'rest-same';
		tick = a.drain();
		expect(tick.updates).toEqual([]);
		expect(tick.idle).toBe(true);

		// A resting entity stops costing ticks: onMissing is not called again.
		const callsAfterRest = onMissingCalls.length;
		tick = a.drain();
		expect(onMissingCalls.length).toBe(callsAfterRest);
		expect(tick.idle).toBe(true);

		// A new command re-activates the entity and the glide resumes.
		mode = 'glide';
		a.enqueue('k', [{ id: 2, cmd: { dx: 1, dy: 0 } }]);
		expect(a.drain().idle).toBe(false);
		expect(a.drain().updates[0].state).toEqual({ x: 9, y: 0 });
	});

	it('onMissing returning undefined also signals rest', () => {
		let calls = 0;
		const a = createSmoothAuthority({
			apply: moveApply,
			onMissing: () => {
				calls++;
				return undefined;
			}
		});
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		a.enqueue('k', [{ id: 1, cmd: { dx: 1, dy: 0 } }]);
		a.drain();
		const tick = a.drain();
		expect(calls).toBe(1);
		expect(tick.updates).toEqual([]);
		expect(tick.idle).toBe(true);
	});

	it('an empty authority is idle', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		expect(a.drain()).toEqual({ updates: [], acks: [], events: [], idle: true });
	});
});

describe('createSmoothAuthority - removal and catalog', () => {
	it('remove drops one entity and reports whether it existed', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		expect(a.remove('k')).toBe(true);
		expect(a.remove('k')).toBe(false);
		expect(a.size).toBe(0);
		expect(a.get('k')).toBeUndefined();
	});

	it('removeWs drops every entity owned by the closing connection', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();
		const ws2 = mockWs();
		a.ensure('a', ws1, { x: 0, y: 0 });
		a.ensure('b', ws1, { x: 0, y: 0 });
		a.ensure('c', ws2, { x: 0, y: 0 });
		expect(a.removeWs(ws1)).toEqual(['a', 'b']);
		expect(a.size).toBe(1);
		expect(a.get('c')).toBeDefined();
		expect(a.removeWs(ws1)).toEqual([]);
	});

	it('catalog lists every entity\'s authoritative state', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		a.ensure('a', mockWs(), { x: 1, y: 1 });
		a.ensure('b', mockWs(), { x: 2, y: 2 });
		a.enqueue('b', [{ id: 1, cmd: { dx: 1, dy: 0 } }]);
		a.drain();
		expect(a.catalog()).toEqual([
			{ key: 'a', state: { x: 1, y: 1 } },
			{ key: 'b', state: { x: 3, y: 2 } }
		]);
	});
});

describe('createSmoothAuthority - inject (ctx.applyTo / server-initiated commands)', () => {
	/** Apply that handles both client moves and server-injected damage. */
	const combatApply = (s, c) =>
		c.damage !== undefined ? { ...s, hp: s.hp - c.damage } : { ...s, x: s.x + (c.dx || 0), y: s.y + (c.dy || 0) };

	it('returns false for an unknown key', () => {
		const a = createSmoothAuthority({ apply: combatApply });
		expect(a.inject('nobody', { damage: 10 })).toBe(false);
	});

	it('applies a server command as a non-commanded update with NO ack (a still victim)', () => {
		const a = createSmoothAuthority({ apply: combatApply });
		const ws = mockWs();
		a.ensure('v', ws, { x: 0, y: 0, hp: 100 });
		expect(a.inject('v', { damage: 25 })).toBe(true);
		const tick = a.drain();
		expect(tick.acks).toEqual([]); // the victim never sent it -> no acknowledgement
		expect(tick.updates).toHaveLength(1);
		expect(tick.updates[0]).toMatchObject({ key: 'v', ws, commanded: false }); // owner receives it
		expect(tick.updates[0].state.hp).toBe(75);
		expect(a.get('v').state.hp).toBe(75);
	});

	it('carries the final state in the ack when the victim also commanded this tick, and includes the owner in the update', () => {
		const a = createSmoothAuthority({ apply: combatApply });
		const ws = mockWs();
		a.ensure('v', ws, { x: 0, y: 0, hp: 100 });
		a.enqueue('v', [{ id: 1, cmd: { dx: 10, dy: 0 } }]); // the victim moves
		a.inject('v', { damage: 30 }); // and is hit on the same tick
		const tick = a.drain();
		expect(tick.acks).toHaveLength(1);
		expect(tick.acks[0]).toMatchObject({ id: 1, state: { x: 10, y: 0, hp: 70 } }); // move + damage, no flicker
		expect(tick.updates).toHaveLength(1);
		expect(tick.updates[0].commanded).toBe(false); // owner included because it was injected into
		expect(tick.updates[0].state).toEqual({ x: 10, y: 0, hp: 70 });
	});

	it('routes events emitted inside a server command to the owner (commanded:false)', () => {
		const apply = (s, c, ctx) => {
			if (c.damage === undefined) return s;
			const hp = s.hp - c.damage;
			if (hp <= 0) ctx.emitEvent('death', { by: 'server' });
			return { ...s, hp };
		};
		const a = createSmoothAuthority({ apply });
		const ws = mockWs();
		a.ensure('v', ws, { hp: 10 });
		a.inject('v', { damage: 99 });
		const tick = a.drain();
		expect(tick.events).toHaveLength(1);
		expect(tick.events[0]).toMatchObject({ type: 'death', ws, commanded: false });
	});

	it('does not bump lastAckedId (the victim never sent the injected command)', () => {
		const a = createSmoothAuthority({ apply: combatApply });
		const ws = mockWs();
		a.ensure('v', ws, { hp: 100 });
		a.enqueue('v', [{ id: 7, cmd: { dx: 1, dy: 0 } }]);
		a.drain();
		a.inject('v', { damage: 5 });
		a.drain();
		expect(a.get('v').lastAckedId).toBe(7); // unchanged by the injection
	});

	it('drops the oldest injection past the queue cap', () => {
		const a = createSmoothAuthority({ apply: combatApply, queueCap: 2 });
		const ws = mockWs();
		a.ensure('v', ws, { hp: 100 });
		a.inject('v', { damage: 1 });
		a.inject('v', { damage: 2 });
		a.inject('v', { damage: 4 }); // evicts the damage:1
		const tick = a.drain();
		expect(tick.updates[0].state.hp).toBe(94); // 100 - 2 - 4
	});

	it('a tick with neither a command nor an injection is unchanged (OFF path)', () => {
		const a = createSmoothAuthority({ apply: combatApply });
		a.ensure('v', mockWs(), { x: 0, y: 0, hp: 100 });
		const tick = a.drain();
		expect(tick).toEqual({ updates: [], acks: [], events: [], idle: true });
	});
});

describe('createSmoothAuthority - ctx.key (attribution)', () => {
	/** Apply that records the key each application saw. */
	function keyedApply() {
		const seen = [];
		const apply = (s, c, ctx) => {
			seen.push({ key: ctx.key, n: c.n });
			return { x: s.x + 1 };
		};
		return { apply, seen };
	}

	it('names the entity whose command is being applied, per entity within one drain', () => {
		const { apply, seen } = keyedApply();
		const a = createSmoothAuthority({ apply });
		a.ensure('alice', mockWs(), { x: 0 });
		a.ensure('bob', mockWs(), { x: 0 });
		a.enqueue('alice', [{ id: 1, cmd: { n: 1 } }, { id: 2, cmd: { n: 2 } }]);
		a.enqueue('bob', [{ id: 1, cmd: { n: 3 } }]);
		a.drain();
		expect(seen).toEqual([
			{ key: 'alice', n: 1 },
			{ key: 'alice', n: 2 },
			{ key: 'bob', n: 3 }
		]);
	});

	it('server-injected commands see the victim key too', () => {
		const { apply, seen } = keyedApply();
		const a = createSmoothAuthority({ apply });
		a.ensure('victim', mockWs(), { x: 0 });
		a.inject('victim', { n: 9 });
		a.drain();
		expect(seen).toEqual([{ key: 'victim', n: 9 }]);
	});
});

describe('createSmoothAuthority - server entities (ensure active + set)', () => {
	const glide = (s) => ({ x: s.x + 1, y: s.y });

	it('ensure with { active: true } lets onMissing drive an entity that never saw a command', () => {
		const a = createSmoothAuthority({ apply: moveApply, onMissing: glide });
		a.ensure('npc', { server: true }, { x: 0, y: 0 }, { active: true });
		const tick = a.drain();
		expect(tick.updates).toHaveLength(1);
		expect(tick.updates[0]).toMatchObject({ key: 'npc', state: { x: 1, y: 0 }, commanded: false });
		expect(tick.acks).toHaveLength(0); // a server entity never acknowledges
		expect(tick.idle).toBe(false); // still gliding: the caller keeps ticking
	});

	it('the default ensure stays inactive (a joined-but-idle client costs no onMissing calls)', () => {
		const calls = [];
		const a = createSmoothAuthority({ apply: moveApply, onMissing: (s) => { calls.push(1); return { ...s }; } });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		expect(a.drain()).toEqual({ updates: [], acks: [], events: [], idle: true });
		expect(calls).toHaveLength(0);
	});

	it('set replaces the state, wakes onMissing, and leaves the next drain baseline clean', () => {
		const a = createSmoothAuthority({ apply: moveApply, onMissing: glide });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		// Post-drain server logic teleports the entity; the caller broadcasts it.
		expect(a.set('k', { x: 100, y: 0 })).toBe(true);
		expect(a.get('k').state).toEqual({ x: 100, y: 0 });
		// The next drain treats the set state as the baseline (no duplicate update
		// for the set itself) and onMissing continues FROM it (woken).
		const tick = a.drain();
		expect(tick.updates).toHaveLength(1);
		expect(tick.updates[0].state).toEqual({ x: 101, y: 0 });
	});

	it('set on a resting entity re-rests in one tick when onMissing holds position', () => {
		const a = createSmoothAuthority({ apply: moveApply, onMissing: (s) => s });
		a.ensure('k', mockWs(), { x: 0, y: 0 });
		a.set('k', { x: 5, y: 0 });
		const tick = a.drain(); // onMissing returns the same ref -> rest again
		expect(tick.updates).toHaveLength(0);
		expect(tick.idle).toBe(true);
	});

	it('set on an unknown key is ignored', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		expect(a.set('ghost', { x: 1 })).toBe(false);
	});

	it('set never touches the queue, watermark, or lastCommand', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws = mockWs();
		a.ensure('k', ws, { x: 0, y: 0 });
		a.enqueue('k', [{ id: 7, cmd: { dx: 1, dy: 0 } }]);
		a.drain();
		a.set('k', { x: 50, y: 0 });
		expect(a.get('k').lastAckedId).toBe(7);
		a.enqueue('k', [{ id: 8, cmd: { dx: 1, dy: 0 } }]);
		const tick = a.drain();
		expect(tick.acks[0]).toMatchObject({ id: 8, state: { x: 51, y: 0 } }); // applies on the SET state
	});
});

describe('Smooth drain failure policy', () => {
	it.each([{}, { maxCommandsPerTick: 2 }])('delivers later entities and attributes each failure with %j', options => {
		const ownerFailure = { kind: 'owner' };
		const missingFailure = undefined;
		const authority = createSmoothAuthority({
			...options,
			apply(state, cmd, ctx) {
				ctx.emitEvent('sample', cmd);
				if (cmd === 'bad') throw ownerFailure;
				return state + cmd;
			},
			onMissing(state) { if (state === -1) throw missingFailure; return state; }
		});
		authority.ensure('owner', {}, 0);
		authority.ensure('missing', {}, -1, { active: true });
		authority.ensure('injected', {}, 0);
		authority.ensure('healthy', {}, 0);
		authority.enqueue('owner', [{ id: 4, cmd: 1 }, { id: 7, cmd: 'bad' }]);
		authority.enqueue('injected', [{ id: 8, cmd: 3 }]);
		authority.inject('injected', 'bad');
		authority.enqueue('healthy', [{ id: 9, cmd: 2 }]);

		let error;
		try { authority.drain(); } catch (caught) { error = caught; }
		expect(error).toBeInstanceOf(SmoothDrainError);
		expect(error.key).toBe('owner');
		expect(error.commandId).toBe(7);
		expect(error.cause).toBe(ownerFailure);
		expect(error.failures).toEqual([
			{ key: 'owner', commandId: 7, cause: ownerFailure },
			{ key: 'missing', commandId: null, cause: missingFailure },
			{ key: 'injected', commandId: -1, cause: ownerFailure }
		]);
		expect(error.partial.acks.map(a => [a.key, a.id, a.state])).toEqual([['injected', 8, 3], ['healthy', 9, 2]]);
		expect(error.partial.updates.map(u => u.key)).toEqual(['injected', 'healthy']);
		expect(error.partial.events.map(e => e.id)).toEqual([8, 9]);
		expect(error.partial.idle).toBe(false);
		expect(JSON.parse(JSON.stringify(error))).toEqual({ name: 'SmoothDrainError', code: 'SMOOTH_DRAIN_FAILED' });
		for (const { key } of error.failures) expect(authority.remove(key)).toBe(true);
		expect(authority.drain()).toEqual({ acks: [], events: [], updates: [], idle: true });
	});

	it('refuses promised validation results and observes their rejection', async () => {
		const seen = [];
		const a = createSmoothAuthority({
			apply: (s, n) => s + n,
			validateCommand(value) {
				seen.push(value);
				return value === 1 ? Promise.reject(new Error('async validation')) : Promise.resolve(true);
			}
		});
		a.ensure('a', {}, 0);
		expect(a.enqueue('a', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }])).toBe(false);
		await new Promise(resolve => setImmediate(resolve));
		expect(seen).toEqual([1, 2]);
		expect(a.drain().acks).toEqual([]);
	});

	it('validates each eligible client payload once before evicting valid work', () => {
		const seen = [];
		const a = createSmoothAuthority({
			queueCap: 2,
			validateCommand(cmd) {
				seen.push(cmd);
				if (cmd === null) throw new TypeError('missing');
				return typeof cmd === 'number';
			},
			apply: (s, n) => s + n
		});
		a.ensure('a', {}, 0);
		expect(a.enqueue('a', [{ id: 1, cmd: 1 }])).toBe(true);
		expect(a.enqueue('a', [{ id: 2, cmd: null }, { id: 3, cmd: 'bad' }])).toBe(false);
		expect(a.enqueue('a', [{ id: 4, cmd: 'discarded prefix' }, { id: -1, cmd: 'bad id' }, { id: 5, cmd: 5 }])).toBe(true);
		a.inject('a', 2);
		expect(a.drain().acks[0]).toMatchObject({ id: 5, state: 8 });
		expect(seen).toEqual([1, null, 'bad', 5]);
		expect(() => createSmoothAuthority({ apply: s => s, validateCommand: 1 })).toThrow(/validateCommand/);
	});
});

/** Minimal Prometheus-compatible registry double for verifying smooth metrics. */
function makeMetricsSpy() {
	const registered = [];
	const increments = [];
	const totals = new Map();
	const registry = {
		counter(name, help, labels) {
			registered.push({ name, help, labels });
			return {
				inc(lbls = {}, value = 1) {
					increments.push({ name, labels: { ...lbls }, value });
					const key = `${name}:${JSON.stringify(lbls)}`;
					totals.set(key, (totals.get(key) ?? 0) + value);
				}
			};
		}
	};
	return {
		registry,
		registered,
		increments,
		total(queue) {
			return totals.get(`smooth_commands_evicted_total:${JSON.stringify({ queue })}`) ?? 0;
		}
	};
}

describe('queue eviction accounting and observability', () => {
	it('exposes features.evictionStats and validates metrics / onEvict options', () => {
		expect(features.evictionStats).toBe(true);
		expect(() => createSmoothAuthority({ apply: moveApply, metrics: 42 })).toThrow(/metrics/);
		expect(() => createSmoothAuthority({ apply: moveApply, metrics: {} })).toThrow(/metrics/);
		expect(() => createSmoothAuthority({ apply: moveApply, onEvict: 'nope' })).toThrow(/onEvict/);
		// Null metrics/onEvict are treated as unset (matching platform.metrics when disabled).
		const a = createSmoothAuthority({ apply: moveApply, metrics: null, onEvict: null });
		expect(a.stats().evicted).toEqual({ client: 0, server: 0, total: 0 });
	});

	it('counts client evictions on oversized batches, multi-call splice overflow, and invalid-tail oversized batches', () => {
		const metricsSpy = makeMetricsSpy();
		const evictions = [];
		const a = createSmoothAuthority({
			apply: (s, n) => s + n,
			queueCap: 3,
			metrics: metricsSpy.registry,
			onEvict: (key, count, reason) => evictions.push({ key, count, reason })
		});
		const ws = mockWs();
		a.ensure('p1', ws, 0);

		// Baseline: zero evictions, no metric increments, no callback invocations.
		expect(a.stats('p1')).toEqual({ client: 0, server: 0, total: 0 });
		expect(a.stats('missing')).toBe(undefined);
		expect(a.get('p1').clientEvicted).toBe(0);
		expect(a.get('p1').serverEvicted).toBe(0);
		expect(metricsSpy.registered).toEqual([{
			name: 'smooth_commands_evicted_total',
			help: 'Smooth authority queued commands evicted at queueCap by queue',
			labels: ['queue']
		}]);

		// Fill to queueCap without evicting.
		expect(a.enqueue('p1', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }, { id: 3, cmd: 1 }])).toBe(true);
		expect(evictions).toEqual([]);
		expect(a.stats('p1')).toEqual({ client: 0, server: 0, total: 0 });

		// Multi-call splice overflow: pushing 2 more into a full cap-3 queue evicts 2 oldest.
		expect(a.enqueue('p1', [{ id: 4, cmd: 1 }, { id: 5, cmd: 1 }])).toBe(true);
		expect(evictions).toEqual([{ key: 'p1', count: 2, reason: 'client' }]);
		expect(a.stats('p1')).toEqual({ client: 2, server: 0, total: 2 });

		// Oversized batch (length 5 > cap 3) on an already-full queue (3):
		// start = 2 dropped from batch prefix + overflow = 3 evicted from existing queue = 5.
		expect(a.enqueue('p1', [
			{ id: 6, cmd: 1 }, { id: 7, cmd: 1 }, { id: 8, cmd: 1 }, { id: 9, cmd: 1 }, { id: 10, cmd: 1 }
		])).toBe(true);
		expect(evictions).toEqual([
			{ key: 'p1', count: 2, reason: 'client' },
			{ key: 'p1', count: 5, reason: 'client' }
		]);
		expect(a.stats('p1')).toEqual({ client: 7, server: 0, total: 7 });

		// Oversized batch whose tail has 0 valid entries still accounts for truncated prefix (start = 2).
		expect(a.enqueue('p1', [
			{ id: 11, cmd: 1 }, { id: 12, cmd: 1 }, { id: -1, cmd: 1 }, { id: -2, cmd: 1 }, { id: -3, cmd: 1 }
		])).toBe(false);
		expect(a.stats('p1')).toEqual({ client: 9, server: 0, total: 9 });
		expect(a.get('p1').clientEvicted).toBe(9);
		expect(a.get('p1').serverEvicted).toBe(0);
		expect(metricsSpy.total('client')).toBe(9);
		expect(metricsSpy.total('server')).toBe(0);
		expect(a.stats()).toEqual({
			entities: 1,
			evicted: { client: 9, server: 0, total: 9 },
			onEvictErrorsTotal: 0,
			byEntity: { p1: { client: 9, server: 0, total: 9 } }
		});
	});

	it('counts client evictions during drain rollback when maxCommandsPerTick restores past queueCap', () => {
		const metricsSpy = makeMetricsSpy();
		const evictions = [];
		const boom = new Error('apply blew up');
		let authority;
		authority = createSmoothAuthority({
			queueCap: 3,
			maxCommandsPerTick: 2,
			metrics: metricsSpy.registry,
			onEvict(key, count, reason) {
				evictions.push({ key, count, reason });
				// Even if onEvict throws during rollback, SmoothDrainError must still surface intact.
				throw new Error('observer threw');
			},
			apply(state, cmd) {
				if (cmd === 'fail') {
					// Append 2 commands while the 2-item prefix is being drained so rollback
					// (prefix 2 + remaining 1 + new 2 = 5) overflows queueCap (3) by 2.
					authority.enqueue('p1', [{ id: 4, cmd: 1 }, { id: 5, cmd: 1 }]);
					throw boom;
				}
				return state + cmd;
			}
		});
		authority.ensure('p1', mockWs(), 0);
		authority.enqueue('p1', [{ id: 1, cmd: 1 }, { id: 2, cmd: 'fail' }, { id: 3, cmd: 1 }]);

		let caught = null;
		try { authority.drain(); } catch (err) { caught = err; }
		expect(caught).toBeInstanceOf(SmoothDrainError);
		expect(caught.cause).toBe(boom);
		expect(caught.key).toBe('p1');
		expect(caught.commandId).toBe(2);
		// Queue was truncated back to queueCap (3), with 2 client evictions recorded.
		expect(authority.get('p1').queue.map(c => c.id)).toEqual([3, 4, 5]);
		expect(evictions).toEqual([{ key: 'p1', count: 2, reason: 'client' }]);
		expect(authority.stats('p1')).toEqual({ client: 2, server: 0, total: 2 });
		expect(authority.stats().onEvictErrorsTotal).toBe(1);
		expect(metricsSpy.total('client')).toBe(2);
		expect(metricsSpy.total('server')).toBe(0);
	});

	it('counts server-injected evictions separately from client evictions per entity and in aggregate', () => {
		const metricsSpy = makeMetricsSpy();
		const evictions = [];
		const a = createSmoothAuthority({
			apply: (s, n) => s + n,
			queueCap: 2,
			metrics: metricsSpy.registry,
			onEvict: (key, count, reason) => evictions.push({ key, count, reason })
		});
		const wsA = mockWs();
		const wsB = mockWs();
		a.ensure('a', wsA, 0);
		a.ensure('b', wsB, 0);

		// Entity 'a': 1 client eviction, 2 server evictions.
		a.enqueue('a', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }, { id: 3, cmd: 1 }]);
		a.inject('a', 10);
		a.inject('a', 20);
		a.inject('a', 30);
		a.inject('a', 40);

		// Entity 'b': 0 client evictions, 1 server eviction.
		a.inject('b', 1);
		a.inject('b', 2);
		a.inject('b', 3);

		expect(a.stats('a')).toEqual({ client: 1, server: 2, total: 3 });
		expect(a.stats('b')).toEqual({ client: 0, server: 1, total: 1 });
		expect(a.get('a').clientEvicted).toBe(1);
		expect(a.get('a').serverEvicted).toBe(2);
		expect(a.get('b').clientEvicted).toBe(0);
		expect(a.get('b').serverEvicted).toBe(1);
		expect(a.stats()).toEqual({
			entities: 2,
			evicted: { client: 1, server: 3, total: 4 },
			onEvictErrorsTotal: 0,
			byEntity: {
				a: { client: 1, server: 2, total: 3 },
				b: { client: 0, server: 1, total: 1 }
			}
		});
		expect(metricsSpy.total('client')).toBe(1);
		expect(metricsSpy.total('server')).toBe(3);
		expect(evictions).toEqual([
			{ key: 'a', count: 1, reason: 'client' },
			{ key: 'a', count: 1, reason: 'server' },
			{ key: 'a', count: 1, reason: 'server' },
			{ key: 'b', count: 1, reason: 'server' }
		]);
		// Only the bounded 'queue' label is ever passed to the counter.
		for (const inc of metricsSpy.increments) {
			expect(Object.keys(inc.labels)).toEqual(['queue']);
			expect(['client', 'server']).toContain(inc.labels.queue);
		}
	});

	it('cleans up per-entity counts on remove / removeWs while preserving cumulative authority totals and __proto__ safety', () => {
		const a = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 1 });
		const ws1 = mockWs();
		const ws2 = mockWs();
		a.ensure('__proto__', ws1, 0);
		a.ensure('p2', ws2, 0);

		a.enqueue('__proto__', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }]);
		a.inject('p2', 1);
		a.inject('p2', 2);

		const snap = a.stats();
		expect(Object.prototype.hasOwnProperty.call(snap.byEntity, '__proto__')).toBe(true);
		expect(snap.byEntity['__proto__']).toEqual({ client: 1, server: 0, total: 1 });
		expect(Object.getPrototypeOf(snap.byEntity)).toBe(Object.prototype);

		// remove() drops per-entity state; re-ensuring starts fresh at 0.
		expect(a.remove('__proto__')).toBe(true);
		expect(a.stats('__proto__')).toBe(undefined);
		a.ensure('__proto__', ws1, 0);
		expect(a.stats('__proto__')).toEqual({ client: 0, server: 0, total: 0 });

		// removeWs() drops all entities owned by ws2.
		expect(a.removeWs(ws2)).toEqual(['p2']);
		expect(a.stats('p2')).toBe(undefined);
		expect(a.stats()).toEqual({
			entities: 1,
			evicted: { client: 1, server: 1, total: 2 },
			onEvictErrorsTotal: 0,
			byEntity: { ['__proto__']: { client: 0, server: 0, total: 0 } }
		});
	});

	it('contains throwing onEvict and broken metrics instruments without breaking queue state', () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const brokenMetrics = {
			counter() {
				return {
					inc() { throw new Error('metrics write failed'); }
				};
			}
		};
		const a = createSmoothAuthority({
			apply: (s, n) => s + n,
			queueCap: 1,
			metrics: brokenMetrics,
			onEvict() { throw new Error('hook crashed'); }
		});
		a.ensure('p', mockWs(), 0);
		expect(a.enqueue('p', [{ id: 1, cmd: 10 }, { id: 2, cmd: 20 }])).toBe(true);
		expect(a.inject('p', 5)).toBe(true);
		expect(a.inject('p', 7)).toBe(true);

		expect(a.stats('p')).toEqual({ client: 1, server: 1, total: 2 });
		expect(a.stats().onEvictErrorsTotal).toBe(2);
		// Simulation still drains cleanly with the newest commands intact.
		const tick = a.drain();
		expect(tick.acks).toHaveLength(1);
		expect(tick.acks[0]).toMatchObject({ key: 'p', id: 2, state: 27 });
		errSpy.mockRestore();
	});

	it('mirrors smooth_commands_evicted_total into the cluster metrics snapshot when given a mirrored registry', () => {
		resetMetricMirror();
		try {
			const reg = makeMetricsSpy().registry;
			mirrorRegistry(reg);
			const a = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 1, metrics: reg });
			a.ensure('p', mockWs(), 0);
			a.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }, { id: 3, cmd: 1 }]);
			a.inject('p', 1);
			a.inject('p', 2);

			const worker1 = readMetricMirror();
			const merged = mergeSamples([
				{ worker: 1, samples: worker1 },
				{ worker: 2, samples: worker1 }
			], { expected: 2, reporting: 2 });
			expect(merged).toContain('smooth_commands_evicted_total{queue="client"} 4');
			expect(merged).toContain('smooth_commands_evicted_total{queue="server"} 2');
		} finally {
			resetMetricMirror();
		}
	});

	it('caches smooth_commands_evicted_total per registry so multiple authorities can share a strict single-registration registry', () => {
		const seenNames = new Set();
		const totals = { client: 0, server: 0 };
		let registerCalls = 0;
		const strictRegistry = {
			counter(name, _help, labels) {
				if (seenNames.has(name)) throw new Error(`metric ${name} already registered`);
				seenNames.add(name);
				registerCalls++;
				expect(labels).toEqual(['queue']);
				return {
					inc(lbls = {}, value = 1) {
						totals[lbls.queue] = (totals[lbls.queue] ?? 0) + value;
					}
				};
			}
		};

		const a1 = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 1, metrics: strictRegistry });
		const a2 = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 1, metrics: strictRegistry });
		expect(registerCalls).toBe(1);

		a1.ensure('p1', mockWs(), 0);
		a2.ensure('p2', mockWs(), 0);
		a1.enqueue('p1', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }]);
		a2.inject('p2', 1);
		a2.inject('p2', 2);

		expect(totals).toEqual({ client: 1, server: 1 });
		expect(a1.stats().evicted).toEqual({ client: 1, server: 0, total: 1 });
		expect(a2.stats().evicted).toEqual({ client: 0, server: 1, total: 1 });

		// Also works cleanly across multiple authorities sharing a mirrored strict registry.
		resetMetricMirror();
		try {
			const strict2Seen = new Set();
			let reg2Calls = 0;
			const strict2 = {
				counter(name) {
					if (strict2Seen.has(name)) throw new Error(`duplicate ${name}`);
					strict2Seen.add(name);
					reg2Calls++;
					return { inc() {} };
				}
			};
			mirrorRegistry(strict2);
			const b1 = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 1, metrics: strict2 });
			const b2 = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 1, metrics: strict2 });
			expect(reg2Calls).toBe(1);
			b1.ensure('x', mockWs(), 0);
			b2.ensure('y', mockWs(), 0);
			b1.enqueue('x', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
			b2.enqueue('y', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
			const snap = readMetricMirror().find(s => s.name === 'smooth_commands_evicted_total' && s.labels.queue === 'client');
			expect(snap?.value).toBe(2);
		} finally {
			resetMetricMirror();
		}
	});

	it('keeps separately loaded runtime mirrors subscribed to the same registry', async () => {
		const secondRuntime = await import('../src/runtime/utils/metrics.js?second-runtime');
		const { registry } = makeMetricsSpy();
		const authority = createSmoothAuthority({ apply: (state, command) => state + command, queueCap: 1, metrics: registry });
		authority.ensure('p', mockWs(), 0);
		resetMetricMirror();
		secondRuntime.resetMetricMirror();
		try {
			mirrorRegistry(registry);
			authority.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
			secondRuntime.mirrorRegistry(registry);
			authority.enqueue('p', [{ id: 3, cmd: 1 }]);
			const counts = (read) => read().find(({ name }) => name === 'smooth_commands_evicted_total')?.value;
			expect(counts(readMetricMirror)).toBe(2);
			expect(counts(secondRuntime.readMetricMirror)).toBe(1);
		} finally {
			resetMetricMirror();
			secondRuntime.resetMetricMirror();
		}
	});

	it('mirrors plugin counters only after a registry attachment commits', () => {
		const { registry } = makeMetricsSpy();
		const authority = createSmoothAuthority({ apply: (state, command) => state + command, queueCap: 1, metrics: registry });
		authority.ensure('p', mockWs(), 0);
		resetMetricMirror();
		try {
			const aborted = beginMetricRegistration(registry);
			mirrorRegistry(registry, false);
			authority.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
			aborted.rollback();
			expect(readMetricMirror()).toEqual([]);

			const attached = beginMetricRegistration(registry);
			mirrorRegistry(registry, false);
			attached.commit();
			authority.enqueue('p', [{ id: 3, cmd: 1 }]);
			expect(readMetricMirror()).toContainEqual({
				name: 'smooth_commands_evicted_total', labels: { queue: 'client' }, value: 1
			});
		} finally {
			resetMetricMirror();
		}
	});

	it('degrades safely without throwing when metrics.counter() returns an object without inc()', () => {
		const evictions = [];
		const noIncReg = { counter: () => ({}) };
		const nullReg = { counter: () => null };
		for (const reg of [noIncReg, nullReg]) {
			const a = createSmoothAuthority({
				apply: (s, n) => s + n,
				queueCap: 1,
				metrics: reg,
				onEvict: (key, count, reason) => evictions.push({ key, count, reason })
			});
			a.ensure('p', mockWs(), 0);
			expect(a.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }])).toBe(true);
			expect(a.inject('p', 5)).toBe(true);
			expect(a.inject('p', 6)).toBe(true);
			expect(a.stats('p')).toEqual({ client: 1, server: 1, total: 2 });
		}
		expect(evictions).toHaveLength(4);
	});

	it('snapshots batch length and guards re-entrant removal or queue mutation inside validateCommand', () => {
		// Case 1: validateCommand removes the entity mid-enqueue.
		let auth1;
		const ev1 = [];
		auth1 = createSmoothAuthority({
			apply: (s, n) => s + n,
			queueCap: 2,
			onEvict: (key, count, reason) => ev1.push({ key, count, reason }),
			validateCommand(cmd) {
				if (cmd === 'kill') auth1.remove('p');
				return true;
			}
		});
		auth1.ensure('p', mockWs(), 0);
		expect(auth1.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }, { id: 3, cmd: 'kill' }])).toBe(false);
		expect(auth1.get('p')).toBe(undefined);
		expect(ev1).toEqual([]);
		expect(auth1.stats().evicted).toEqual({ client: 0, server: 0, total: 0 });

		// Case 2: validateCommand drains the existing queue mid-enqueue so actual spliced count is 0.
		let auth2;
		const ev2 = [];
		auth2 = createSmoothAuthority({
			apply: (s, n) => s + n,
			queueCap: 2,
			onEvict: (key, count, reason) => ev2.push({ key, count, reason }),
			validateCommand(cmd) {
				if (cmd === 'drain') auth2.drain();
				return true;
			}
		});
		auth2.ensure('p', mockWs(), 0);
		auth2.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
		expect(auth2.enqueue('p', [{ id: 3, cmd: 'drain' }, { id: 4, cmd: 5 }])).toBe(true);
		expect(ev2).toEqual([]);
		expect(auth2.stats('p')).toEqual({ client: 0, server: 0, total: 0 });

		// Case 3: hostile array getter pushes extra commands during enqueue; snapshotted len bounds work.
		const auth3 = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 4 });
		auth3.ensure('p', mockWs(), 0);
		const hostile = [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }];
		let getterCalls = 0;
		const first = { id: 1, cmd: 1 };
		Object.defineProperty(hostile, 0, {
			enumerable: true,
			configurable: true,
			get() {
				getterCalls++;
				hostile.push({ id: 99, cmd: 99 });
				return first;
			}
		});
		expect(auth3.enqueue('p', hostile)).toBe(true);
		expect(getterCalls).toBe(2);
		expect(auth3.get('p').queue.map(c => c.id)).toEqual([1, 2]);
		expect(auth3.stats('p')).toEqual({ client: 0, server: 0, total: 0 });
	});

	it('detaches under-budget bounded queues cleanly on both commit and rollback', () => {
		let auth;
		const evictions = [];
		let failOnce = true;
		auth = createSmoothAuthority({
			queueCap: 3,
			maxCommandsPerTick: 4,
			onEvict: (key, count, reason) => evictions.push({ key, count, reason }),
			apply(state, cmd, ctx) {
				ctx.emitEvent('step', cmd);
				if (cmd === 'append-ok') {
					auth.enqueue('p1', [{ id: 3, cmd: 10 }]);
					return state + 1;
				}
				if (cmd === 'append-fail' && failOnce) {
					failOnce = false;
					auth.enqueue('p1', [{ id: 10, cmd: 1 }, { id: 11, cmd: 1 }]);
					throw new Error('under-budget fail');
				}
				return state + (typeof cmd === 'number' ? cmd : 1);
			}
		});
		const ws = mockWs();
		auth.ensure('p1', ws, 0);
		// Under-budget queue (2 <= maxCommandsPerTick 4): synchronously enqueued
		// work during apply must wait for the next tick rather than draining now.
		auth.enqueue('p1', [{ id: 1, cmd: 2 }, { id: 2, cmd: 'append-ok' }]);
		const t1 = auth.drain();
		expect(t1.acks).toEqual([{ key: 'p1', ws, id: 2, state: 3 }]);
		expect(t1.events.map(e => [e.id, e.data, e.commanded])).toEqual([[1, 2, true], [2, 'append-ok', true]]);
		expect(t1.idle).toBe(false);
		expect(auth.get('p1').queue.map(c => c.id)).toEqual([3]);
		const t2 = auth.drain();
		expect(t2.acks).toEqual([{ key: 'p1', ws, id: 3, state: 13 }]);
		expect(t2.events.map(e => [e.id, e.data])).toEqual([[3, 10]]);

		// Under-budget rollback (2 <= maxCommandsPerTick 4) with synchronous enqueue:
		// prefix [4, 5] + appended [10, 11] = 4 > queueCap 3 -> 1 client eviction,
		// uncommitted event from id 4 discarded.
		auth.enqueue('p1', [{ id: 4, cmd: 5 }, { id: 5, cmd: 'append-fail' }]);
		let caught = null;
		try { auth.drain(); } catch (err) { caught = err; }
		expect(caught).toBeInstanceOf(SmoothDrainError);
		expect(caught.key).toBe('p1');
		expect(caught.commandId).toBe(5);
		expect(caught.partial.events).toEqual([]);
		expect(caught.partial.acks).toEqual([]);
		expect(auth.get('p1').queue.map(c => c.id)).toEqual([5, 10, 11]);
		expect(evictions).toEqual([{ key: 'p1', count: 1, reason: 'client' }]);
		// Subsequent drain succeeds cleanly with zero leaked state.
		const t3 = auth.drain();
		expect(t3.acks).toEqual([{ key: 'p1', ws, id: 11, state: 16 }]);
		expect(t3.events.map(e => e.id)).toEqual([5, 10, 11]);
	});

	it('isolates event batch commits across owner commit, injected failure, and later entities', () => {
		const boom = new Error('inject boom');
		const a = createSmoothAuthority({
			apply(state, cmd, ctx) {
				ctx.emitEvent('evt', cmd);
				if (cmd === 'boom') throw boom;
				return state + 1;
			}
		});
		const wsA = mockWs();
		const wsB = mockWs();
		a.ensure('a', wsA, 0);
		a.ensure('b', wsB, 0);
		a.enqueue('a', [{ id: 1, cmd: 'c1' }, { id: 2, cmd: 'c2' }]);
		a.inject('a', 'i1');
		a.inject('a', 'boom');
		a.enqueue('b', [{ id: 1, cmd: 'b1' }, { id: 2, cmd: 'b2' }]);

		let caught = null;
		try { a.drain(); } catch (err) { caught = err; }
		expect(caught).toBeInstanceOf(SmoothDrainError);
		expect(caught.failures).toEqual([{ key: 'a', commandId: -2, cause: boom }]);
		// Owner events from 'a' committed before injected phase failed; 'i1' and 'boom'
		// events were discarded; entity 'b' still ran and committed all its events in order.
		expect(caught.partial.events.map(e => [e.ws === wsA ? 'a' : 'b', e.id, e.data, e.commanded])).toEqual([
			['a', 1, 'c1', true],
			['a', 2, 'c2', true],
			['b', 1, 'b1', true],
			['b', 2, 'b2', true]
		]);
		expect(caught.partial.acks.map(x => [x.key, x.id, x.state])).toEqual([['a', 2, 2], ['b', 2, 2]]);
	});
});
