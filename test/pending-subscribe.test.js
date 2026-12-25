// pendingSubscribe: a subscribe that waits inside the runtime's pending lane,
// so an unsubscribe during the wait cancels it, and the lane's bookkeeping
// cannot be leaked or settled twice by the caller.

import { describe, it, expect } from 'vitest';
import { pendingSubscribe, trackedSubscribe, trackedUnsubscribe } from 'svelte-adapter-uws/subscriptions';
import { WS_PENDING_SUBSCRIBES, WS_PENDING_SUBSCRIBES_TOTAL, WS_PLATFORM, WS_REVOKED_UNSUBSCRIBE, beginPendingSubscribe, isPendingSubscribeCancelled, landPendingSubscribe, pendingSubscribeTotal, settleDeniedSubscribe, settleHeldSubscribe, settlePendingSubscribe, tombstonePendingSubscribe } from '../src/runtime/utils/ws-symbols.js';
import { MAX_SUBSCRIPTIONS_PER_CONNECTION } from '../src/runtime/utils/caps.js';
import { MAX_PENDING_SUBSCRIBES_PER_CONNECTION } from '../src/runtime/utils/caps.js';
import { mockWs } from './_helpers.js';
import { createCursor } from '../src/plugins/cursor/server.js';

const SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');

function socket() {
	const ud = { [SUBSCRIPTIONS]: new Set() };
	const ws = mockWs(ud);
	let closed = false;
	ws.getBufferedAmount = () => { if (closed) throw new Error('closed'); return 0; };
	ws.close = () => { closed = true; };
	return { ws, ud };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('pendingSubscribe', () => {
	it('answers what land granted and leaves no pending entry behind', async () => {
		const { ws, ud } = socket();
		expect(await pendingSubscribe(ws, 'room', async () => { await tick(); return true; })).toEqual({ allowed: true, live: true });
		expect(await pendingSubscribe(ws, 'room', () => false)).toEqual({ allowed: false, live: false });
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('retires captured callbacks when their attempt settles', async () => {
		const { ws, ud } = socket();
		let retired;
		await pendingSubscribe(ws, 'room', lane => { retired = lane; return false; });
		await pendingSubscribe(ws, 'room', lane => {
			expect(retired.cancelled()).toBe(true);
			expect(retired.install()).toBe(false);
			expect(ud[SUBSCRIPTIONS].has('room')).toBe(false);
			return lane.install();
		});
		expect(ud[SUBSCRIPTIONS].has('room')).toBe(true);
	});

	it('keeps the result of a withdrawn join distinct from a later successful join', async () => {
		const { ws, ud } = socket();
		let finish;
		const first = pendingSubscribe(ws, 'room', () => new Promise(resolve => { finish = resolve; }));
		trackedUnsubscribe(ws, 'room');
		expect(await pendingSubscribe(ws, 'room', lane => lane.install())).toEqual({ allowed: true, live: true });
		finish(true);
		expect(await first).toEqual({ allowed: true, live: false });
		expect(ud[SUBSCRIPTIONS].has('room')).toBe(true);
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('holds the entry open while land runs', async () => {
		const { ws, ud } = socket();
		let seen;
		await pendingSubscribe(ws, 'room', () => { seen = pendingSubscribeTotal(ud); return true; });
		expect(seen).toBe(1);
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('comes back not live when trackedUnsubscribe lands during the wait', async () => {
		const { ws, ud } = socket();
		const result = await pendingSubscribe(ws, 'room', async () => {
			await tick();
			trackedUnsubscribe(ws, 'room'); // a detach arriving mid-install
			await tick();
			return true;
		});
		expect(result).toEqual({ allowed: true, live: false });
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('comes back not live when the lane is tombstoned', async () => {
		const { ws, ud } = socket();
		const result = await pendingSubscribe(ws, 'room', async () => {
			await tick();
			tombstonePendingSubscribe(ud, 'room');
			return true;
		});
		expect(result.live).toBe(false);
	});

	it('cancels every attempt in flight for the topic, and only that topic', async () => {
		const { ws, ud } = socket();
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const a = pendingSubscribe(ws, 'room', async () => { await gate; return true; });
		const b = pendingSubscribe(ws, 'room', async () => { await gate; return true; });
		const other = pendingSubscribe(ws, 'lobby', async () => { await gate; return true; });
		await tick();
		expect(pendingSubscribeTotal(ud)).toBe(3);
		trackedUnsubscribe(ws, 'room');
		release();
		expect(await a).toEqual({ allowed: true, live: false });
		expect(await b).toEqual({ allowed: true, live: false });
		expect(await other).toEqual({ allowed: true, live: true });
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('does not run land on a socket that is already closed', async () => {
		const ws = { getUserData() { throw new Error('closed'); } };
		let ran = false;
		expect(await pendingSubscribe(ws, 'room', () => { ran = true; return true; })).toEqual({ allowed: false, live: false });
		expect(ran).toBe(false);
	});

	it('comes back not live when the socket closes during the wait', async () => {
		const { ws, ud } = socket();
		const result = await pendingSubscribe(ws, 'room', async () => { ws.close(); return true; });
		expect(result).toEqual({ allowed: true, live: false });
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('releases the entry and rethrows when land throws', async () => {
		const { ws, ud } = socket();
		const boom = new Error('authorization backend down');
		await expect(pendingSubscribe(ws, 'room', async () => { await tick(); throw boom; })).rejects.toBe(boom);
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('refuses an answer that is not a boolean, releasing the entry', async () => {
		const { ws, ud } = socket();
		for (const answer of [1, 'yes', undefined, null, {}]) {
			await expect(pendingSubscribe(ws, 'room', () => /** @type {any} */ (answer)), String(answer)).rejects.toThrow(/pendingSubscribe: land must answer true or false/);
		}
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('refuses a bad topic or a land that is not a function before opening anything', async () => {
		const { ws, ud } = socket();
		await expect(pendingSubscribe(ws, '', () => true)).rejects.toThrow(/topic must be a non-empty string/);
		await expect(pendingSubscribe(ws, /** @type {any} */ (5), () => true)).rejects.toThrow(TypeError);
		await expect(pendingSubscribe(ws, 'room', /** @type {any} */ (true))).rejects.toThrow(/land must be a function/);
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('lets a granted landing install membership that a later unsubscribe removes', async () => {
		const { ws, ud } = socket();
		const { allowed, live } = await pendingSubscribe(ws, 'room', async ({ install }) => install());
		expect(allowed && live).toBe(true);
		expect(ud[SUBSCRIPTIONS].has('room')).toBe(true);
		trackedUnsubscribe(ws, 'room');
		expect(ud[SUBSCRIPTIONS].has('room')).toBe(false);
	});


	it('records authority only for a granted landing, as a revoked sibling reads it', async () => {
		for (const [answer, verdict] of [[true, 'ack'], [false, 'deny-unwind']]) {
			const { ws, ud } = socket();
			const revoked = beginPendingSubscribe(ud, 'room', false); // an older attempt, still waiting
			tombstonePendingSubscribe(ud, 'room'); // revoked while it waited
			await pendingSubscribe(ws, 'room', () => answer); // a fresh attempt after the revocation
			// The revoked attempt lands and finds the topic held.
			expect(settleHeldSubscribe(ud, 'room', revoked), String(answer)).toBe(verdict);
		}
	});

	it('counts a topic already held as authority, so a denied sibling does not evict it', async () => {
		const { ws, ud } = socket();
		ud[SUBSCRIPTIONS].add('room');
		let sibling;
		await pendingSubscribe(ws, 'room', () => {
			sibling = beginPendingSubscribe(ud, 'room', true);
			return false;
		});
		expect(settleDeniedSubscribe(ud, 'room', sibling, true)).toBe('deny');
	});

	it.each([[true, 1], [false, 0]])('takes back what a hook asked by land set up when the topic goes meanwhile (runsHook: %s)', async (runsHook, times) => {
		const { ws, ud } = socket();
		const undone = [];
		ud[WS_PLATFORM] = { [WS_REVOKED_UNSUBSCRIBE]: (_ws, topic) => { undone.push(topic); } };
		// Without a removal the join of the hook stays, whatever the answer is.
		await pendingSubscribe(ws, 'room', () => false, { runsHook });
		await pendingSubscribe(ws, 'room', () => true, { runsHook });
		expect(undone).toEqual([]);
		for (const answer of [true, false]) {
			const result = await pendingSubscribe(ws, 'room', () => { trackedUnsubscribe(ws, 'room'); return answer; }, { runsHook });
			expect(result).toEqual({ allowed: answer, live: false });
			expect(undone.splice(0)).toHaveLength(times);
		}
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('shares its record with a plugin that carries an older copy of these helpers', () => {
		// What 0.6.0-next.99 does with the same Map.
		const older = {
			begin(ud, topic) {
				const pending = ud[WS_PENDING_SUBSCRIBES] ??= new Map();
				if (!pending.has(topic)) pending.set(topic, { epoch: 0, inflight: 0, granted: false });
				pending.get(topic).inflight++;
				ud[WS_PENDING_SUBSCRIBES_TOTAL] = (ud[WS_PENDING_SUBSCRIBES_TOTAL] ?? 0) + 1;
				return pending.get(topic).epoch;
			},
			revoke(ud, topic) { const entry = ud[WS_PENDING_SUBSCRIBES].get(topic); entry.epoch++; entry.granted = false; },
			settle(ud, topic, token) {
				const entry = ud[WS_PENDING_SUBSCRIBES].get(topic);
				if (--entry.inflight <= 0) ud[WS_PENDING_SUBSCRIBES].delete(topic);
				ud[WS_PENDING_SUBSCRIBES_TOTAL]--;
				return entry.epoch === token;
			}
		};
		const { ws, ud } = socket();
		const undone = [];
		ud[WS_PLATFORM] = { [WS_REVOKED_UNSUBSCRIBE]: (_ws, topic) => { undone.push(topic); } };
		const theirs = older.begin(ud, 'room');
		const first = beginPendingSubscribe(ud, 'room');
		older.revoke(ud, 'room');
		const second = beginPendingSubscribe(ud, 'room');
		expect([first, second].map((token) => isPendingSubscribeCancelled(ud, 'room', token))).toEqual([true, false]);
		expect(landPendingSubscribe(ws, ud, 'room', first)).toBe(false);
		tombstonePendingSubscribe(ud, 'room');
		expect(landPendingSubscribe(ws, ud, 'room', second)).toBe(false);
		expect(undone, 'their attempt has no hook to wait for').toEqual(['room']);
		expect(older.settle(ud, 'room', theirs)).toBe(false);
		expect([pendingSubscribeTotal(ud), ud[WS_PENDING_SUBSCRIBES].size]).toEqual([0, 0]);
		const fresh = beginPendingSubscribe(ud, 'room');
		expect(settlePendingSubscribe(ud, 'room', fresh, true)).toBe(true);
	});

	it('takes back what a hook set up when the adapter refuses the topic it admitted', () => {
		const { ws, ud } = socket();
		const undone = [];
		ud[WS_PLATFORM] = { [WS_REVOKED_UNSUBSCRIBE]: (_ws, topic) => { undone.push(topic); } };
		const first = beginPendingSubscribe(ud, 'room'), second = beginPendingSubscribe(ud, 'room');
		expect(landPendingSubscribe(ws, ud, 'room', first, false)).toBe(false);
		expect(undone, 'the second one can still be admitted').toEqual([]);
		expect(landPendingSubscribe(ws, ud, 'room', second, false)).toBe(false);
		expect(undone).toEqual(['room']);
	});

	it('does not run land on a socket whose surface already reports it closed', async () => {
		const { ws, ud } = socket();
		ws.close();
		let ran = false;
		expect(await pendingSubscribe(ws, 'room', () => { ran = true; return true; })).toEqual({ allowed: false, live: false });
		expect(ran).toBe(false);
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('refuses at the pending-subscribe cap without running land', async () => {
		const { ws, ud } = socket();
		for (let i = 0; i < MAX_PENDING_SUBSCRIBES_PER_CONNECTION; i++) beginPendingSubscribe(ud, 'other-' + i, false);
		let ran = false;
		expect(await pendingSubscribe(ws, 'room', () => { ran = true; return true; })).toEqual({ allowed: false, live: false });
		expect(ran).toBe(false);
		expect(pendingSubscribeTotal(ud)).toBe(MAX_PENDING_SUBSCRIBES_PER_CONNECTION);
	});

	it('releases membership a land installed directly when the landing was revoked meanwhile', async () => {
		const { ws, ud } = socket();
		const result = await pendingSubscribe(ws, 'room', async () => {
			const installed = trackedSubscribe(ws, 'room');
			await tick();
			tombstonePendingSubscribe(ud, 'room'); // a revocation that leaves the membership in place
			return installed;
		});
		expect(result).toEqual({ allowed: true, live: false });
		expect(ud[SUBSCRIPTIONS].has('room')).toBe(false);
		expect(ws._topics.has('room')).toBe(false);
	});

	it('keeps membership a granted, unrevoked landing installed', async () => {
		const { ws, ud } = socket();
		const result = await pendingSubscribe(ws, 'room', async ({ install }) => { await tick(); return install(); });
		expect(result).toEqual({ allowed: true, live: true });
		expect(ud[SUBSCRIPTIONS].has('room')).toBe(true);
	});

	it('leaves no cursor tap behind for a detach landing at any point of an attach', async () => {
		const platform = { checkSubscribe: async () => null, send() { return 1; }, publish() { return true; } };
		for (let delay = 0; delay <= 12; delay++) {
			const { ws, ud } = socket();
			const cursor = createCursor();
			const attached = cursor.attach(ws, 'room', platform).then(() => 'attached', () => 'refused');
			for (let i = 0; i < delay; i++) await Promise.resolve();
			cursor.detach(ws, 'room');
			const outcome = await attached;
			expect(['attached', 'refused'], 'delay ' + delay).toContain(outcome);
			expect(ud[SUBSCRIPTIONS].has('__cursor:room'), 'delay ' + delay + ' ' + outcome).toBe(false);
			expect(pendingSubscribeTotal(ud)).toBe(0);
		}
	});

	it('never installs for a cancelled attempt, even when a later step asks to', async () => {
		const { ws, ud } = socket();
		const result = await pendingSubscribe(ws, 'room', async ({ cancelled, install }) => {
			await tick();
			trackedUnsubscribe(ws, 'room');
			expect(cancelled()).toBe(true);
			return install();
		});
		expect(result).toEqual({ allowed: false, live: false });
		expect(ud[SUBSCRIPTIONS].has('room')).toBe(false);
	});

	it('installs no tap for detached attaches with a sibling in flight, and runs no app unsubscribe hook', async () => {
		const { ws, ud } = socket();
		let hookCalls = 0;
		ud[WS_PLATFORM] = { [WS_REVOKED_UNSUBSCRIBE]: () => { hookCalls++; } };
		const gates = [];
		const platform = { checkSubscribe: () => new Promise((resolve) => gates.push(resolve)), send() { return 1; }, publish() { return true; } };
		const cursor = createCursor();
		const outcome = (e) => e?.reason ?? e?.name;
		const a = cursor.attach(ws, 'room', platform).then(() => 'attached', outcome);
		const b = cursor.attach(ws, 'room', platform).then(() => 'attached', outcome);
		await tick();
		cursor.detach(ws, 'room');
		gates[0](null);
		await tick();
		await tick();
		expect(ud[SUBSCRIPTIONS].has('__cursor:room'), 'after the first landing').toBe(false);
		gates[1](null);
		expect(await a).toBe('FORBIDDEN');
		expect(await b).toBe('FORBIDDEN');
		expect(ud[SUBSCRIPTIONS].has('__cursor:room')).toBe(false);
		expect(hookCalls).toBe(0);
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('maps a cursor attach outcome to the reason, the cap or a closed socket', async () => {
		const reasonOf = (promise) => promise.then(() => null, (e) => e.reason ?? e.name);
		const denyWith = (answer) => ({ checkSubscribe: async () => answer, send() { return 1; }, publish() { return true; } });
		{
			const { ws } = socket();
			expect(await reasonOf(createCursor().attach(ws, 'room', denyWith('NOPE')))).toBe('NOPE');
		}
		{
			const { ws, ud } = socket();
			for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CONNECTION; i++) ud[SUBSCRIPTIONS].add('t' + i);
			expect(await reasonOf(createCursor().attach(ws, 'room', denyWith(null)))).toBe('RATE_LIMITED');
		}
		{
			const { ws } = socket();
			ws.close();
			expect(await reasonOf(createCursor().attach(ws, 'room', denyWith(null)))).toBe('WsClosedError');
		}
	});
});
