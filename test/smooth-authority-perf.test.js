import { describe, it, expect } from 'vitest';
import { createSmoothAuthority, SmoothDrainError } from '../src/plugins/smooth/server.js';
import { mockWs } from './_helpers.js';

function moveApply(s, c) {
	return { x: s.x + c.dx, y: s.y + c.dy };
}

describe('createSmoothAuthority - removeWs reverse index', () => {
	it('returns an empty array when the socket owns zero entities', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();
		const ws2 = mockWs();

		expect(a.removeWs(ws1)).toEqual([]);

		a.ensure('p1', ws1, { x: 0, y: 0 });
		expect(a.removeWs(ws2)).toEqual([]);
		expect(a.size).toBe(1);
		expect(a.get('p1')).toBeDefined();
	});

	it('handles single-entity sockets cleanly and is idempotent on repeat calls', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();
		const ws2 = mockWs();

		a.ensure('solo', ws1, { x: 1, y: 2 });
		a.ensure('other', ws2, { x: 3, y: 4 });
		// Re-ensuring the same key on the same socket must not duplicate it.
		a.ensure('solo', ws1, { x: 9, y: 9 });

		expect(a.removeWs(ws1)).toEqual(['solo']);
		expect(a.size).toBe(1);
		expect(a.get('solo')).toBeUndefined();
		expect(a.get('other')).toBeDefined();
		expect(a.removeWs(ws1)).toEqual([]);
	});

	it('promotes multi-entity sockets and removes all owned entities without affecting others', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();
		const ws2 = mockWs();

		a.ensure('a', ws1, { x: 0, y: 0 });
		a.ensure('b', ws1, { x: 1, y: 0 });
		a.ensure('c', ws1, { x: 2, y: 0 });
		a.ensure('d', ws2, { x: 3, y: 0 });

		expect(a.removeWs(ws1)).toEqual(['a', 'b', 'c']);
		expect(a.size).toBe(1);
		expect(a.get('a')).toBeUndefined();
		expect(a.get('b')).toBeUndefined();
		expect(a.get('c')).toBeUndefined();
		expect(a.get('d')).toBeDefined();
		expect(a.removeWs(ws1)).toEqual([]);
	});

	it('handles partial remove(key) shrinking a multi-entity socket back to 1 and 0', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();

		// Shrink 3 -> 2 -> 1 -> re-promote to 2 -> shrink to 0 via remove().
		a.ensure('k1', ws1, { x: 0, y: 0 });
		a.ensure('k2', ws1, { x: 0, y: 0 });
		a.ensure('k3', ws1, { x: 0, y: 0 });

		expect(a.remove('k2')).toBe(true);
		expect(a.remove('k1')).toBe(true);
		expect(a.size).toBe(1);

		// Re-promoting after demotion back to a single key works cleanly.
		a.ensure('k4', ws1, { x: 0, y: 0 });
		expect(a.remove('k3')).toBe(true);
		expect(a.remove('k4')).toBe(true);
		expect(a.size).toBe(0);
		expect(a.removeWs(ws1)).toEqual([]);

		// Re-binding a fresh key after shrinking to 0 still indexes cleanly.
		a.ensure('k5', ws1, { x: 0, y: 0 });
		expect(a.removeWs(ws1)).toEqual(['k5']);
		expect(a.size).toBe(0);
	});

	it('updates the reverse index when ensure() rebinds an entity to a new socket', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();
		const ws2 = mockWs();

		// Single-entity rebind.
		a.ensure('p1', ws1, { x: 1, y: 0 });
		a.ensure('p1', ws2, { x: 99, y: 0 });
		expect(a.removeWs(ws1)).toEqual([]);
		expect(a.get('p1')?.ws).toBe(ws2);
		expect(a.removeWs(ws2)).toEqual(['p1']);
		expect(a.size).toBe(0);

		// Multi-entity rebind: move one key out of a multi-entity socket into another.
		a.ensure('a', ws1, { x: 0, y: 0 });
		a.ensure('b', ws1, { x: 0, y: 0 });
		a.ensure('c', ws2, { x: 0, y: 0 });
		a.ensure('a', ws2, { x: 0, y: 0 });

		expect(a.removeWs(ws1)).toEqual(['b']);
		expect(a.size).toBe(2);
		expect(a.get('a')).toBeDefined();
		expect(a.get('c')).toBeDefined();
		expect(a.removeWs(ws2)).toEqual(['c', 'a']);
		expect(a.size).toBe(0);
	});

	it('supports null, undefined, and primitive sentinel owners', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const sym = Symbol('npc');

		a.ensure('null-1', null, { x: 0, y: 0 });
		a.ensure('null-2', null, { x: 0, y: 0 });
		a.ensure('undef-1', undefined, { x: 0, y: 0 });
		a.ensure('str-1', 'npc-group', { x: 0, y: 0 });
		a.ensure('zero-neg', -0, { x: 0, y: 0 });
		a.ensure('zero-pos', +0, { x: 0, y: 0 });
		a.ensure('bool-1', false, { x: 0, y: 0 });
		a.ensure('sym-1', sym, { x: 0, y: 0 });

		expect(a.removeWs(null)).toEqual(['null-1', 'null-2']);
		expect(a.removeWs(undefined)).toEqual(['undef-1']);
		expect(a.removeWs('npc-group')).toEqual(['str-1']);
		// -0 === +0 under strict equality, so removeWs(0) drops both.
		expect(a.removeWs(0)).toEqual(['zero-neg', 'zero-pos']);
		expect(a.removeWs(false)).toEqual(['bool-1']);
		expect(a.removeWs(sym)).toEqual(['sym-1']);
		expect(a.size).toBe(0);
	});

	it('never matches or indexes NaN owners (preserving strict equality semantics)', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws1 = mockWs();
		const ws2 = mockWs();

		a.ensure('nan-1', NaN, { x: 1, y: 0 });
		a.ensure('nan-2', Number.NaN, { x: 2, y: 0 });
		a.ensure('real', ws1, { x: 3, y: 0 });

		expect(a.removeWs(NaN)).toEqual([]);
		expect(a.size).toBe(3);
		expect(a.get('nan-1')).toBeDefined();
		expect(a.get('nan-2')).toBeDefined();

		// Rebinding from NaN to a real socket indexes it under the real socket.
		a.ensure('nan-1', ws1, { x: 0, y: 0 });
		expect(a.removeWs(ws1)).toEqual(['real', 'nan-1']);
		expect(a.size).toBe(1);

		// Rebinding from a real socket to NaN unlinks it from the old socket.
		a.ensure('moved-to-nan', ws2, { x: 0, y: 0 });
		a.ensure('moved-to-nan', NaN, { x: 0, y: 0 });
		expect(a.removeWs(ws2)).toEqual([]);
		expect(a.removeWs(NaN)).toEqual([]);
		expect(a.remove('moved-to-nan')).toBe(true);
		expect(a.remove('nan-2')).toBe(true);
		expect(a.size).toBe(0);
	});

	it('removes individual sockets cleanly across thousands of live entities', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const count = 2000;
		const sockets = [];
		for (let i = 0; i < count; i++) {
			const ws = mockWs();
			sockets.push(ws);
			a.ensure(`p${i}`, ws, { x: i, y: 0 });
		}
		expect(a.size).toBe(count);

		// Remove every even-indexed socket and verify odd-indexed sockets remain intact.
		for (let i = 0; i < count; i += 2) {
			expect(a.removeWs(sockets[i])).toEqual([`p${i}`]);
		}
		expect(a.size).toBe(count / 2);
		for (let i = 1; i < count; i += 2) {
			expect(a.get(`p${i}`)?.ws).toBe(sockets[i]);
		}
	});
});

describe('createSmoothAuthority - drain results and safety', () => {
	it('reuses only explicitly borrowed results and keeps the ordinary result detached', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const ws = mockWs();
		a.ensure('a', ws, { x: 0, y: 0 });
		const tick = (id, opts) => {
			a.enqueue('a', [{ id, cmd: { dx: 1, dy: 0 } }]);
			return a.drain(opts);
		};
		const first = tick(1, { reuse: true });
		const { updates, acks, events } = first;
		const update = updates[0];
		const ack = acks[0];
		const second = tick(2, { reuse: true });
		expect(second).toBe(first);
		expect(second.updates).toBe(updates);
		expect(second.acks).toBe(acks);
		expect(second.events).toBe(events);
		expect(second.updates[0]).toBe(update);
		expect(second.acks[0]).toBe(ack);
		expect(ack.id).toBe(2);
		expect(update.state.x).toBe(2);

		const saved = tick(3, { reuse: false });
		expect(saved).not.toBe(second);
		expect(saved.updates[0]).not.toBe(update);
		expect(saved.acks[0]).not.toBe(ack);
		expect(update.state).toBeUndefined();
		expect(update.ws).toBeNull();
		expect(ack.state).toBeUndefined();
		expect(ack.ws).toBeNull();
		const latest = tick(4, { reuse: true });
		expect(latest).toBe(first);
		const rebound = mockWs();
		a.ensure('a', rebound, { x: 0, y: 0 });
		expect(latest.updates[0].ws).toBe(ws);
		expect(latest.acks[0].ws).toBe(ws);
		const now = tick(1, { reuse: true });
		expect(now.updates[0].ws).toBe(rebound);
		expect(now.acks[0].ws).toBe(rebound);
		expect(a.removeWs(rebound)).toEqual(['a']);
		const empty = a.drain({ reuse: true });
		expect(empty).toBe(first);
		expect(empty).toEqual({ updates: [], acks: [], events: [], idle: true });
		expect(saved.acks[0].id).toBe(3);
		expect(saved.updates[0].state.x).toBe(3);
	});

	it('keeps failed tick output detached even when the caller opts into reuse', () => {
		const a = createSmoothAuthority({
			apply(s, cmd) {
				if (cmd === 'fail') throw new Error('test failure');
				return s + 1;
			}
		});
		const ws = mockWs();
		a.ensure('ok', ws, 0);
		a.ensure('bad', ws, 0);
		a.enqueue('ok', [{ id: 1, cmd: 'step' }]);
		a.enqueue('bad', [{ id: 1, cmd: 'fail' }]);
		let error;
		try { a.drain({ reuse: true }); } catch (e) { error = e; }
		expect(error).toBeInstanceOf(SmoothDrainError);
		a.remove('bad');
		a.enqueue('ok', [{ id: 2, cmd: 'step' }]);
		const next = a.drain({ reuse: true });
		expect(next.acks[0].id).toBe(2);
		expect(error.partial.acks[0].id).toBe(1);
		expect(error.partial.updates[0].state).toBe(1);
	});

	it('returns fresh result, array and entry objects that later ticks never change', () => {
		const a = createSmoothAuthority({
			apply(s, c, ctx) {
				if (c.fire) ctx.emitEvent('shot', { dx: c.dx });
				return { x: s.x + c.dx, y: s.y + c.dy };
			}
		});
		const wsA = mockWs();
		const wsB = mockWs();
		a.ensure('a', wsA, { x: 0, y: 0 });
		a.ensure('b', wsB, { x: 10, y: 0 });

		a.enqueue('a', [{ id: 1, cmd: { dx: 1, dy: 0, fire: true } }]);
		a.enqueue('b', [{ id: 1, cmd: { dx: 2, dy: 0 } }]);
		const r1 = a.drain();
		const updatesArr1 = r1.updates;
		const acksArr1 = r1.acks;
		const eventsArr1 = r1.events;
		const updSlotA = r1.updates[0];
		const updSlotB = r1.updates[1];
		const ackSlotA = r1.acks[0];
		const ackSlotB = r1.acks[1];

		expect(r1.updates).toEqual([
			{ key: 'a', state: { x: 1, y: 0 }, ws: wsA, commanded: true },
			{ key: 'b', state: { x: 12, y: 0 }, ws: wsB, commanded: true }
		]);
		expect(r1.acks).toEqual([
			{ key: 'a', ws: wsA, id: 1, state: { x: 1, y: 0 } },
			{ key: 'b', ws: wsB, id: 1, state: { x: 12, y: 0 } }
		]);
		expect(r1.events).toHaveLength(1);
		expect(r1.idle).toBe(false);

		// Tick 2: a caller that kept tick 1's result must find it unchanged.
		a.enqueue('a', [{ id: 2, cmd: { dx: 3, dy: 0 } }]);
		a.enqueue('b', [{ id: 2, cmd: { dx: 4, dy: 0, fire: true } }]);
		const r2 = a.drain();

		expect(r2).not.toBe(r1);
		expect(r2.updates).not.toBe(updatesArr1);
		expect(r2.acks).not.toBe(acksArr1);
		expect(r2.events).not.toBe(eventsArr1);
		expect(r2.updates[0]).not.toBe(updSlotA);
		expect(r2.acks[0]).not.toBe(ackSlotA);
		expect(updatesArr1).toEqual([
			{ key: 'a', state: { x: 1, y: 0 }, ws: wsA, commanded: true },
			{ key: 'b', state: { x: 12, y: 0 }, ws: wsB, commanded: true }
		]);
		expect(acksArr1).toEqual([
			{ key: 'a', ws: wsA, id: 1, state: { x: 1, y: 0 } },
			{ key: 'b', ws: wsB, id: 1, state: { x: 12, y: 0 } }
		]);
		expect(eventsArr1).toHaveLength(1);
		expect(updSlotB.state).toEqual({ x: 12, y: 0 });
		expect(ackSlotB.ws).toBe(wsB);

		expect(r2.updates).toEqual([
			{ key: 'a', state: { x: 4, y: 0 }, ws: wsA, commanded: true },
			{ key: 'b', state: { x: 16, y: 0 }, ws: wsB, commanded: true }
		]);
		expect(r2.acks).toEqual([
			{ key: 'a', ws: wsA, id: 2, state: { x: 4, y: 0 } },
			{ key: 'b', ws: wsB, id: 2, state: { x: 16, y: 0 } }
		]);
		expect(r2.events).toHaveLength(1);
		expect(r2.events[0]).toMatchObject({ type: 'shot', key: '2:0', ws: wsB, commanded: true });
	});

	it('reports quieter, idle and empty-authority ticks without changing earlier results', () => {
		const a = createSmoothAuthority({
			apply(s, c, ctx) {
				ctx.emitEvent('step', c.dx);
				return { x: s.x + c.dx, y: s.y };
			}
		});
		const wsA = mockWs();
		const wsB = mockWs();
		const wsC = mockWs();
		a.ensure('a', wsA, { x: 0, y: 0 });
		a.ensure('b', wsB, { x: 0, y: 0 });
		a.ensure('c', wsC, { x: 0, y: 0 });

		// Busy tick: 3 updates, 3 acks, 3 events.
		a.enqueue('a', [{ id: 1, cmd: { dx: 1 } }]);
		a.enqueue('b', [{ id: 1, cmd: { dx: 2 } }]);
		a.enqueue('c', [{ id: 1, cmd: { dx: 3 } }]);
		const t1 = a.drain();
		expect(t1.updates).toHaveLength(3);
		expect(t1.acks).toHaveLength(3);
		expect(t1.events).toHaveLength(3);

		// Quieter tick: only 'b' moves -> arrays shrink cleanly to length 1.
		a.enqueue('b', [{ id: 2, cmd: { dx: 5 } }]);
		const t2 = a.drain();
		expect(t2).not.toBe(t1);
		expect(t1.updates).toHaveLength(3);
		expect(t2.updates).toEqual([{ key: 'b', state: { x: 7, y: 0 }, ws: wsB, commanded: true }]);
		expect(t2.acks).toEqual([{ key: 'b', ws: wsB, id: 2, state: { x: 7, y: 0 } }]);
		expect(t2.events).toHaveLength(1);
		expect(t2.events[0].data).toBe(5);

		// Idle tick: arrays shrink to length 0.
		const t3 = a.drain();
		expect(t3).not.toBe(t1);
		expect(t3.updates).toEqual([]);
		expect(t3.acks).toEqual([]);
		expect(t3.events).toEqual([]);
		expect(t3.idle).toBe(true);

		// Non-empty tick followed by removing all entities before next drain().
		a.enqueue('a', [{ id: 2, cmd: { dx: 1 } }]);
		const t4 = a.drain();
		expect(t4.updates).toHaveLength(1);
		a.remove('a');
		a.remove('b');
		a.remove('c');
		const t5 = a.drain();
		expect(t5).not.toBe(t1);
		expect(t4.updates).toHaveLength(1);
		expect(t5).toEqual({ updates: [], acks: [], events: [], idle: true });
	});

	it('keeps returned entries intact while every drain clears the entity slots', () => {
		const a = createSmoothAuthority({
			apply: (s, c) => (c.move ? { x: s.x + 1, y: 0 } : s),
			onMissing: (s, last) => (last?.glide ? { x: s.x + 1, y: 0 } : s)
		});
		const wsA = mockWs();
		const wsB = mockWs();
		a.ensure('a', wsA, { x: 0, y: 0 });
		a.ensure('b', wsB, { x: 0, y: 0 });

		// Tick 1: 'a' moves (both ack and update emitted).
		a.enqueue('a', [{ id: 1, cmd: { move: true } }]);
		const t1 = a.drain();
		const ackA = t1.acks[0];
		const updA = t1.updates[0];
		expect(ackA).toEqual({ key: 'a', ws: wsA, id: 1, state: { x: 1, y: 0 } });
		expect(updA).toEqual({ key: 'a', state: { x: 1, y: 0 }, ws: wsA, commanded: true });
		const rec = a.get('a');
		const slotsCleared = () => {
			expect(rec._update.ws).toBeNull();
			expect(rec._update.state).toBeUndefined();
			expect(rec._ack.ws).toBeNull();
			expect(rec._ack.state).toBeUndefined();
		};
		slotsCleared();

		// Tick 2: 'a' is idle while 'b' moves; what tick 1 returned stays intact.
		a.enqueue('b', [{ id: 1, cmd: { move: true } }]);
		a.drain();
		slotsCleared();
		expect(ackA).toEqual({ key: 'a', ws: wsA, id: 1, state: { x: 1, y: 0 } });
		expect(updA).toEqual({ key: 'a', state: { x: 1, y: 0 }, ws: wsA, commanded: true });

		// Tick 3: 'a' commands with a no-op (ack emitted, update NOT emitted).
		a.enqueue('a', [{ id: 2, cmd: { move: false, glide: true } }]);
		const t3 = a.drain();
		expect(t3.acks).toEqual([{ key: 'a', ws: wsA, id: 2, state: { x: 1, y: 0 } }]);
		expect(t3.updates).toEqual([]);
		slotsCleared();

		// Tick 4: 'a' glides via onMissing (update emitted, ack NOT emitted).
		const t4 = a.drain();
		expect(t4.updates).toHaveLength(1);
		expect(t4.updates[0]).toMatchObject({ key: 'a', state: { x: 2, y: 0 }, ws: wsA });
		expect(t4.acks).toEqual([]);
		slotsCleared();
		expect(t3.acks[0].state).toEqual({ x: 1, y: 0 });
	});

	it('preserves live current-tick drain entries across post-drain remove, removeWs, and ensure rebind', () => {
		const a = createSmoothAuthority({ apply: moveApply });
		const wsA = mockWs();
		const wsA2 = mockWs();
		const wsB = mockWs();
		const wsC = mockWs();
		a.ensure('a', wsA, { x: 0, y: 0 });
		a.ensure('b', wsB, { x: 0, y: 0 });
		a.ensure('c', wsC, { x: 0, y: 0 });

		a.enqueue('a', [{ id: 1, cmd: { dx: 1, dy: 0 } }]);
		a.enqueue('b', [{ id: 1, cmd: { dx: 2, dy: 0 } }]);
		a.enqueue('c', [{ id: 1, cmd: { dx: 3, dy: 0 } }]);
		const tick = a.drain();
		const oldUpdA = tick.updates[0];
		const oldAckA = tick.acks[0];
		const oldUpdB = tick.updates[1];
		const oldAckB = tick.acks[1];
		const oldUpdC = tick.updates[2];
		const oldAckC = tick.acks[2];

		// Rebinding 'a' while the caller is still consuming `tick` detaches fresh
		// slots on the entity without mutating `tick`'s live entries.
		a.ensure('a', wsA2, { x: 99, y: 99 });
		expect(oldUpdA).toEqual({ key: 'a', state: { x: 1, y: 0 }, ws: wsA, commanded: true });
		expect(oldAckA).toEqual({ key: 'a', ws: wsA, id: 1, state: { x: 1, y: 0 } });
		const recA = a.get('a');
		expect(recA._update).not.toBe(oldUpdA);
		expect(recA._ack).not.toBe(oldAckA);
		expect(recA._update.ws).toBeNull();
		expect(recA._update.state).toBeUndefined();
		expect(recA._ack.ws).toBeNull();
		expect(recA._ack.state).toBeUndefined();

		// Removing 'b' via remove(key) and 'c' via removeWs(ws) while consuming `tick`
		// must leave `tick.updates` and `tick.acks` intact for downstream delivery.
		expect(a.remove('b')).toBe(true);
		expect(a.removeWs(wsC)).toEqual(['c']);
		expect(oldUpdB).toEqual({ key: 'b', state: { x: 2, y: 0 }, ws: wsB, commanded: true });
		expect(oldAckB).toEqual({ key: 'b', ws: wsB, id: 1, state: { x: 2, y: 0 } });
		expect(oldUpdC).toEqual({ key: 'c', state: { x: 3, y: 0 }, ws: wsC, commanded: true });
		expect(oldAckC).toEqual({ key: 'c', ws: wsC, id: 1, state: { x: 3, y: 0 } });

		// The next drain uses 'a's fresh detached slots and truncates removed entries cleanly.
		a.enqueue('a', [{ id: 1, cmd: { dx: 10, dy: 0 } }]);
		const next = a.drain();
		expect(next).not.toBe(tick);
		expect(next.updates).toEqual([{ key: 'a', state: { x: 11, y: 0 }, ws: wsA2, commanded: true }]);
		expect(next.acks).toEqual([{ key: 'a', ws: wsA2, id: 1, state: { x: 11, y: 0 } }]);
		expect(next.updates[0]).not.toBe(recA._update);
		expect(next.acks[0]).not.toBe(recA._ack);
		expect(next.updates[0]).not.toBe(oldUpdA);
		expect(next.acks[0]).not.toBe(oldAckA);
		// Old detached slots from before the rebind were never mutated by the subsequent tick.
		expect(oldUpdA).toEqual({ key: 'a', state: { x: 1, y: 0 }, ws: wsA, commanded: true });
		expect(oldAckA).toEqual({ key: 'a', ws: wsA, id: 1, state: { x: 1, y: 0 } });
	});

	it('detaches SmoothDrainError.partial so subsequent drains never mutate it', () => {
		const boom = new Error('boom');
		const a = createSmoothAuthority({
			apply(s, c, ctx) {
				ctx.emitEvent('evt', c.tag);
				if (c.fail) throw boom;
				return { x: s.x + c.dx, y: s.y };
			}
		});
		const wsOk = mockWs();
		const wsBad = mockWs();
		a.ensure('ok', wsOk, { x: 0, y: 0 });
		a.ensure('bad', wsBad, { x: 0, y: 0 });

		// Warm up reusable slots on 'ok' and 'bad' first.
		a.enqueue('ok', [{ id: 1, cmd: { dx: 1, tag: 'warm-ok' } }]);
		a.enqueue('bad', [{ id: 1, cmd: { dx: 1, tag: 'warm-bad' } }]);
		const warm = a.drain();
		const okAckSlot = warm.acks[0];
		const okUpdSlot = warm.updates[0];
		const badAckSlot = warm.acks[1];
		const badUpdSlot = warm.updates[1];

		// Failing tick: 'ok' commits, 'bad' throws.
		a.enqueue('ok', [{ id: 2, cmd: { dx: 5, tag: 'commit-ok' } }]);
		a.enqueue('bad', [{ id: 2, cmd: { dx: 5, tag: 'fail-bad', fail: true } }]);

		let caught;
		try {
			a.drain();
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(SmoothDrainError);
		expect(caught.cause).toBe(boom);

		// Snapshot partial values and object references right after catching.
		const partial = caught.partial;
		const partialUpdate0 = partial.updates[0];
		const partialAck0 = partial.acks[0];
		expect(partial.updates).toEqual([{ key: 'ok', state: { x: 6, y: 0 }, ws: wsOk, commanded: true }]);
		expect(partial.acks).toEqual([{ key: 'ok', ws: wsOk, id: 2, state: { x: 6, y: 0 } }]);
		expect(partial.events).toHaveLength(1);
		expect(partial.events[0]).toMatchObject({ type: 'evt', data: 'commit-ok', ws: wsOk, commanded: true });
		expect(partial.idle).toBe(false);

		// err.partial aliases neither the warm-up result nor the entity slots; the
		// warm-up result is untouched and the entity slots are cleared.
		expect(partialUpdate0).not.toBe(okUpdSlot);
		expect(partialAck0).not.toBe(okAckSlot);
		expect(okUpdSlot).toEqual({ key: 'ok', state: { x: 1, y: 0 }, ws: wsOk, commanded: true });
		expect(okAckSlot).toEqual({ key: 'ok', ws: wsOk, id: 1, state: { x: 1, y: 0 } });
		expect(badUpdSlot).toEqual({ key: 'bad', state: { x: 1, y: 0 }, ws: wsBad, commanded: true });
		expect(badAckSlot).toEqual({ key: 'bad', ws: wsBad, id: 1, state: { x: 1, y: 0 } });
		for (const key of ['ok', 'bad']) {
			const rec = a.get(key);
			expect(rec._update.ws).toBeNull();
			expect(rec._update.state).toBeUndefined();
			expect(rec._ack.ws).toBeNull();
			expect(rec._ack.state).toBeUndefined();
		}

		// Run subsequent successful drains and verify err.partial is completely untouched.
		a.remove('bad');
		a.enqueue('ok', [{ id: 3, cmd: { dx: 100, tag: 'after-error' } }]);
		const next = a.drain();
		expect(next.updates).toEqual([{ key: 'ok', state: { x: 106, y: 0 }, ws: wsOk, commanded: true }]);
		expect(next.acks).toEqual([{ key: 'ok', ws: wsOk, id: 3, state: { x: 106, y: 0 } }]);
		expect(next.events[0].data).toBe('after-error');

		// Detached partial arrays and entries remained completely immutable across subsequent ticks.
		expect(partial.updates).not.toBe(next.updates);
		expect(partial.acks).not.toBe(next.acks);
		expect(partial.events).not.toBe(next.events);
		expect(partial.updates[0]).toBe(partialUpdate0);
		expect(partial.acks[0]).toBe(partialAck0);
		expect(partial.updates).toEqual([{ key: 'ok', state: { x: 6, y: 0 }, ws: wsOk, commanded: true }]);
		expect(partial.acks).toEqual([{ key: 'ok', ws: wsOk, id: 2, state: { x: 6, y: 0 } }]);
		expect(partial.events).toHaveLength(1);
		expect(partial.events[0].data).toBe('commit-ok');
	});

	it.each([false, true])('isolates re-entrant drain() calls and event attribution with reuse=%s', (reuse) => {
		let innerResult;
		let authority;
		let triggered = false;
		authority = createSmoothAuthority({
			maxCommandsPerTick: 4,
			apply(s, c, ctx) {
				ctx.emitEvent('before', { who: ctx.key, tag: c.tag });
				if (c.reenter && !triggered) {
					triggered = true;
					// Enqueue a fresh command on 'a' (which already committed in the outer drain)
					// and drain re-entrantly mid-tick.
					authority.enqueue('a', [{ id: 2, cmd: { dx: 50, tag: 'inner-a' } }]);
					innerResult = authority.drain({ reuse });
				}
				ctx.emitEvent('after', { who: ctx.key, tag: c.tag });
				return { x: s.x + c.dx, y: s.y };
			}
		});
		const wsA = mockWs();
		const wsB = mockWs();
		authority.ensure('a', wsA, { x: 0, y: 0 });
		authority.ensure('b', wsB, { x: 0, y: 0 });

		authority.enqueue('a', [{ id: 1, cmd: { dx: 1, tag: 'outer-a' } }]);
		authority.enqueue('b', [{ id: 10, cmd: { dx: 2, tag: 'outer-b', reenter: true } }]);

		const outerResult = authority.drain({ reuse });

		// Inner and outer results must not share result objects, arrays, or slot entries.
		expect(innerResult).toBeDefined();
		expect(innerResult).not.toBe(outerResult);
		expect(innerResult.updates).not.toBe(outerResult.updates);
		expect(innerResult.acks).not.toBe(outerResult.acks);
		expect(innerResult.events).not.toBe(outerResult.events);

		// Inner drain captured only the inner work on 'a' (not outer 'a' or 'b').
		expect(innerResult.updates).toEqual([{ key: 'a', state: { x: 51, y: 0 }, ws: wsA, commanded: true }]);
		expect(innerResult.acks).toEqual([{ key: 'a', ws: wsA, id: 2, state: { x: 51, y: 0 } }]);
		expect(innerResult.events.map(e => [e.type, e.key, e.id, e.data, e.ws === wsA])).toEqual([
			['before', '2:0', 2, { who: 'a', tag: 'inner-a' }, true],
			['after', '2:1', 2, { who: 'a', tag: 'inner-a' }, true]
		]);

		// Outer drain kept 'a's outer committed output intact AND preserved 'b's ctx.key / currentId / eventOrdinal.
		expect(outerResult.updates).toEqual([
			{ key: 'a', state: { x: 1, y: 0 }, ws: wsA, commanded: true },
			{ key: 'b', state: { x: 2, y: 0 }, ws: wsB, commanded: true }
		]);
		expect(outerResult.acks).toEqual([
			{ key: 'a', ws: wsA, id: 1, state: { x: 1, y: 0 } },
			{ key: 'b', ws: wsB, id: 10, state: { x: 2, y: 0 } }
		]);
		expect(outerResult.events.map(e => [e.type, e.key, e.id, e.data, e.ws === wsA ? 'a' : 'b'])).toEqual([
			['before', '1:0', 1, { who: 'a', tag: 'outer-a' }, 'a'],
			['after', '1:1', 1, { who: 'a', tag: 'outer-a' }, 'a'],
			['before', '10:0', 10, { who: 'b', tag: 'outer-b' }, 'b'],
			['after', '10:1', 10, { who: 'b', tag: 'outer-b' }, 'b']
		]);

		// A subsequent top-level drain returns a fresh result and never mutates innerResult.
		authority.enqueue('a', [{ id: 3, cmd: { dx: 100, tag: 'next-a' } }]);
		const nextResult = authority.drain();
		expect(nextResult).not.toBe(outerResult);
		expect(nextResult.updates).toEqual([{ key: 'a', state: { x: 151, y: 0 }, ws: wsA, commanded: true }]);
		expect(innerResult.updates).toEqual([{ key: 'a', state: { x: 51, y: 0 }, ws: wsA, commanded: true }]);
		expect(innerResult.acks).toEqual([{ key: 'a', ws: wsA, id: 2, state: { x: 51, y: 0 } }]);
	});

	it('isolates re-entrant drain() triggered inside onMissing', () => {
		let inner;
		let reentered = false;
		let authority;
		authority = createSmoothAuthority({
			apply: moveApply,
			onMissing(s) {
				if (!reentered) {
					reentered = true;
					authority.enqueue('p1', [{ id: 2, cmd: { dx: 10, dy: 0 } }]);
					inner = authority.drain();
				}
				return { x: s.x + 1, y: s.y };
			}
		});
		const ws1 = mockWs();
		const wsNpc = mockWs();
		authority.ensure('p1', ws1, { x: 0, y: 0 });
		authority.ensure('npc', wsNpc, { x: 0, y: 0 }, { active: true });

		authority.enqueue('p1', [{ id: 1, cmd: { dx: 1, dy: 0 } }]);
		const outer = authority.drain();

		expect(inner).toBeDefined();
		expect(inner).not.toBe(outer);
		expect(inner.acks).toEqual([{ key: 'p1', ws: ws1, id: 2, state: { x: 11, y: 0 } }]);
		// Outer p1 ack stayed at id 1 / x 1 while inner p1 ack advanced to id 2 / x 11.
		expect(outer.acks).toEqual([{ key: 'p1', ws: ws1, id: 1, state: { x: 1, y: 0 } }]);
		expect(outer.updates[0]).toEqual({ key: 'p1', state: { x: 1, y: 0 }, ws: ws1, commanded: true });
	});

	it('handles re-entrant drain on empty authority, failing re-entrant drain, and mid-drain removal safely', () => {
		let authority;
		let emptyInner;
		let innerError;
		authority = createSmoothAuthority({
			maxCommandsPerTick: 4,
			apply(s, c, ctx) {
				if (c.removeA) {
					authority.remove('a');
				}
				if (c.removeSelfAndDrain) {
					authority.remove(ctx.key);
					emptyInner = authority.drain();
				}
				if (c.triggerInnerError) {
					authority.enqueue('c', [{ id: 1, cmd: { boom: true } }]);
					try {
						authority.drain();
					} catch (err) {
						innerError = err;
						// Drop the failing entity so outer drain does not re-execute its retained queue.
						authority.remove('c');
					}
				}
				if (c.boom) throw new Error('inner boom');
				return { x: s.x + (c.dx || 0), y: s.y };
			}
		});
		const wsA = mockWs();
		const wsB = mockWs();
		const wsC = mockWs();

		// Mid-drain removal of an already-processed entity must not blank its current-tick output.
		authority.ensure('a', wsA, { x: 0, y: 0 });
		authority.ensure('b', wsB, { x: 0, y: 0 });
		authority.ensure('c', wsC, { x: 0, y: 0 });
		authority.enqueue('a', [{ id: 1, cmd: { dx: 7 } }]);
		authority.enqueue('b', [{ id: 1, cmd: { dx: 3, removeA: true, triggerInnerError: true } }]);

		const tick1 = authority.drain();
		expect(innerError).toBeInstanceOf(SmoothDrainError);
		expect(innerError.key).toBe('c');
		expect(tick1.updates).toEqual([
			{ key: 'a', state: { x: 7, y: 0 }, ws: wsA, commanded: true },
			{ key: 'b', state: { x: 3, y: 0 }, ws: wsB, commanded: true }
		]);
		expect(tick1.acks).toEqual([
			{ key: 'a', ws: wsA, id: 1, state: { x: 7, y: 0 } },
			{ key: 'b', ws: wsB, id: 1, state: { x: 3, y: 0 } }
		]);
		expect(authority.get('a')).toBeUndefined();
		expect(authority.get('c')).toBeUndefined();

		// Re-entrant drain when entities.size reaches 0 mid-tick must not clobber outer scratch arrays.
		authority.enqueue('b', [{ id: 2, cmd: { dx: 4, removeSelfAndDrain: true } }]);
		const tick2 = authority.drain();
		expect(emptyInner).toEqual({ updates: [], acks: [], events: [], idle: true });
		expect(emptyInner).not.toBe(tick2);
		expect(tick2).not.toBe(tick1);
		expect(tick2.updates).toEqual([{ key: 'b', state: { x: 7, y: 0 }, ws: wsB, commanded: true }]);
		expect(tick2.acks).toEqual([{ key: 'b', ws: wsB, id: 2, state: { x: 7, y: 0 } }]);

		// After outer drain finishes, authority is empty and draining flag is cleanly reset.
		const tick3 = authority.drain();
		expect(tick3).not.toBe(tick1);
		expect(tick3).toEqual({ updates: [], acks: [], events: [], idle: true });
	});

	it.each([false, true])('cleans up slots, eventSink and draining flag on unexpected throws with reuse=%s', (reuse) => {
		const unexpected = new Error('unexpected mid-drain failure');
		const a = createSmoothAuthority({
			apply(s, c, ctx) {
				ctx.emitEvent('evt', c.tag);
				return { x: s.x + c.dx, y: s.y };
			}
		});
		const wsA = mockWs();
		const wsB = mockWs();
		const wsC = mockWs();
		a.ensure('a', wsA, { x: 0, y: 0 });
		a.ensure('b', wsB, { x: 0, y: 0 });
		a.ensure('c', wsC, { x: 0, y: 0 });

		// Warm up once; the result it returns must survive the failing drain untouched.
		const warm = a.drain();
		a.enqueue('c', [{ id: 1, cmd: { dx: 0, tag: 'c-warm' } }]);
		const borrowed = a.drain({ reuse: true });
		expect(borrowed.updates[0].ws).toBe(wsC);

		// Entity 'a' commits (populating scratchUpdates[0], scratchAcks[0], scratchEvents[0]
		// and eA._update / eA._ack). Entity 'b' emits into eventSink, then throws outside the
		// inner apply try/catch when drain reads `e.ws` to tag the event.
		a.enqueue('a', [{ id: 1, cmd: { dx: 5, tag: 'a-first' } }]);
		a.enqueue('b', [{ id: 1, cmd: { dx: 7, tag: 'b-dirty-event' } }]);
		const recA = a.get('a');
		const recB = a.get('b');
		Object.defineProperty(recB, 'ws', {
			configurable: true,
			enumerable: true,
			get() {
				throw unexpected;
			}
		});

		let caught;
		try {
			a.drain({ reuse });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBe(unexpected);
		expect(caught).not.toBeInstanceOf(SmoothDrainError);

		// Already-written entity slots and scratch buffers must be cleaned up by finally.
		expect(recA._update.ws).toBeNull();
		expect(recA._update.state).toBeUndefined();
		expect(recA._ack.ws).toBeNull();
		expect(recA._ack.state).toBeUndefined();
		expect(warm).toEqual({ updates: [], acks: [], events: [], idle: true });
		// The throw cut the tick short before 'c', whose previous slots
		// must no longer hold a stale socket or state either.
		const recC = a.get('c');
		expect(recC._update.ws).toBeNull();
		expect(recC._update.state).toBeUndefined();
		expect(recC._ack.ws).toBeNull();
		expect(recC._ack.state).toBeUndefined();

		// Restore 'b' and verify subsequent drains succeed cleanly with no leaked events
		// from eventSink and with scratch reuse active (draining reset to false).
		Object.defineProperty(recB, 'ws', {
			configurable: true,
			enumerable: true,
			writable: true,
			value: wsB
		});
		a.enqueue('c', [{ id: 2, cmd: { dx: 11, tag: 'c-clean' } }]);
		const after1 = a.drain();
		expect(after1).not.toBe(warm);
		expect(after1.updates).toEqual([{ key: 'c', state: { x: 11, y: 0 }, ws: wsC, commanded: true }]);
		expect(after1.acks).toEqual([{ key: 'c', ws: wsC, id: 2, state: { x: 11, y: 0 } }]);
		expect(after1.events.map(e => [e.type, e.data, e.ws === wsC])).toEqual([['evt', 'c-clean', true]]);

		const after2 = a.drain();
		expect(after2).not.toBe(after1);
		expect(after2).toEqual({ updates: [], acks: [], events: [], idle: true });
	});
});
