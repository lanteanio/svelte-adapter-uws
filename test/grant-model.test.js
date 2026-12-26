// Regression tests for the grant-model fixes: the trackedSubscribe
// subscription cap, wsOpts serialization, the checkSubscribe grant conjunct,
// and the unsubscribe revocation tombstone.
//
// The production dispatch (src/runtime/handler.js, handler/platform.js) is
// built against rollup-injected globals (WS_HANDLER / MANIFEST / ...) and so
// cannot be imported at runtime in vitest - the same restriction
// fatal-sites.test.js works under. Every DECISION those modules make is
// therefore extracted into an importable pure seam in
// src/runtime/utils/ws-symbols.js and driven behaviourally here: the
// pending-subscribe epoch primitives, the observer-lane predicate, and the
// trackedSubscribe cap (also exercised end to end through the real plugins in
// presence.test.js / cursor.test.js). Only the CALL of those seams is pinned
// by source-level guards - a string assertion cannot tell whether a code path
// runs, so it must never be the only thing standing behind a security fix.

import { describe, it, expect, afterEach, vi } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';
import { expectStatement, expectStatementBlock } from './helpers/source-pins.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
	WS_SUBSCRIPTIONS,
	WS_PENDING_SUBSCRIBES,
	MAX_SUBSCRIPTIONS_PER_CONNECTION,
	trackedSubscribe,
	trackedUnsubscribe,
	askHookAlone,
	joinedByServer,
	registerPluginOwnedPrefix,
	beginPendingSubscribe,
	settlePendingSubscribe,
	tombstonePendingSubscribe,
	markSideEffectHooks
} from '../src/runtime/utils.js';
// The observer gate lives in the canonical policy module, whose exclusive
// export ownership the surface-policy oracle enforces.
import { deniesUngrantedObserve } from '../src/runtime/utils/subscribe-policy.js';
import { LogicalSubscriptionSet } from '../src/runtime/utils/subscription-topics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const handlerSrc = readFileSync(path.join(ROOT, 'src/runtime/handler.js'), 'utf8');
const platformSrc = readFileSync(path.join(ROOT, 'src/runtime/handler/platform.js'), 'utf8');
const indexSrc = readFileSync(path.join(ROOT, 'src/index.js'), 'utf8');

/** Minimal ws stand-in: live socket with a plain userData object. */
function fakeWs(userData = {}) {
	const native = new Set();
	return {
		getUserData: () => userData,
		subscribe: (t) => { native.add(t); return true; },
		unsubscribe: (t) => { native.delete(t); return true; },
		_native: native
	};
}

describe('revocation survives a duplicate subscribe frame', () => {
	// A per-topic flag has ONE slot, so a second subscribe frame arriving
	// after a revocation re-arms it: the already-revoked attempt then lands,
	// finds itself apparently un-revoked, and installs the grant, while the
	// innocent second attempt is denied. Both halves are wrong and the client
	// drives it by sending the same frame twice while the auth hook is parked.
	it('denies the revoked attempt and allows the later one', () => {
		const ud = {};
		const revoked = beginPendingSubscribe(ud, 'private-room');
		expect(tombstonePendingSubscribe(ud, 'private-room')).toBe(true);
		const fresh = beginPendingSubscribe(ud, 'private-room');

		expect(settlePendingSubscribe(ud, 'private-room', revoked)).toBe(false);
		expect(settlePendingSubscribe(ud, 'private-room', fresh)).toBe(true);
	});

	it('cancels every attempt in flight at the moment of revocation', () => {
		const ud = {};
		const a = beginPendingSubscribe(ud, 'room');
		const b = beginPendingSubscribe(ud, 'room');
		expect(tombstonePendingSubscribe(ud, 'room')).toBe(true);

		expect(settlePendingSubscribe(ud, 'room', a)).toBe(false);
		expect(settlePendingSubscribe(ud, 'room', b)).toBe(false);
	});

	it('repeated frames cannot keep a revocation permanently armed', () => {
		const ud = {};
		beginPendingSubscribe(ud, 'room');
		tombstonePendingSubscribe(ud, 'room');
		// Spam more frames; each gets its own token and is unaffected by the
		// revocation that preceded it.
		for (let i = 0; i < 50; i++) {
			const t = beginPendingSubscribe(ud, 'room');
			expect(settlePendingSubscribe(ud, 'room', t)).toBe(true);
		}
	});

	it('drops per-topic state once the last attempt settles', () => {
		const ud = {};
		const t = beginPendingSubscribe(ud, 'room');
		settlePendingSubscribe(ud, 'room', t);
		expect(ud[WS_PENDING_SUBSCRIBES].size).toBe(0);
	});
});

describe('a plugin leave path revokes an in-flight subscribe', () => {
	// trackedUnsubscribe is the plugin leave / evict primitive - presence leave,
	// groups leave, a cursor viewport change. It is a revocation exactly as
	// platform.unsubscribe is, so it has to cancel a subscribe still parked in
	// its authorization await. Without that, the parked attempt lands afterwards
	// and re-installs the membership the evict just removed, leaving the socket
	// subscribed to a topic it was thrown out of.

	it('tombstones an in-flight subscribe for the topic it removes', () => {
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		const ws = fakeWs(ud);
		const token = beginPendingSubscribe(ud, 'room');

		trackedUnsubscribe(ws, 'room');

		expect(
			settlePendingSubscribe(ud, 'room', token),
			'the parked subscribe must not be allowed to install its grant'
		).toBe(false);
	});

	it('leaves a subscribe to an unrelated topic alone', () => {
		// Scoped per (connection, topic): a leave on one topic must not cancel an
		// unrelated subscribe that happens to be in flight on the same socket.
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		const ws = fakeWs(ud);
		const token = beginPendingSubscribe(ud, 'other-room');

		trackedUnsubscribe(ws, 'room');

		expect(
			settlePendingSubscribe(ud, 'other-room', token),
			'a leave on one topic must not cancel a subscribe to another'
		).toBe(true);
	});

	it('still removes an established membership when nothing is in flight', () => {
		// The ordinary case, unchanged: the tombstone is a no-op and the leave
		// still drops both native and registry membership.
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		const ws = fakeWs(ud);
		trackedSubscribe(ws, 'room');
		expect(ud[WS_SUBSCRIPTIONS].has('room')).toBe(true);

		expect(trackedUnsubscribe(ws, 'room')).toBe(true);
		expect(ud[WS_SUBSCRIPTIONS].has('room'), 'registry membership must be dropped').toBe(false);
		expect(ws._native.has('room'), 'native membership must be dropped').toBe(false);
	});
});

describe('pending-subscribe primitives (revocation TOCTOU)', () => {
	it('begin opens an attempt; settling it installs the grant (normal path)', () => {
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		const token = beginPendingSubscribe(ud, 'room');
		expect(ud[WS_PENDING_SUBSCRIBES].get('room').inflight).toBe(1);
		// Landing: settle returns true -> not revoked -> grant installs.
		expect(settlePendingSubscribe(ud, 'room', token)).toBe(true);
	});

	it('tombstone cancels an in-flight subscribe; settling then reports revoked', () => {
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		const token = beginPendingSubscribe(ud, 'room');
		// platform.unsubscribe lands mid-await.
		expect(tombstonePendingSubscribe(ud, 'room')).toBe(true);
		// Landing: settle returns false -> revoked -> grant must be discarded.
		expect(settlePendingSubscribe(ud, 'room', token)).toBe(false);
	});

	it('tombstone is a truthful no-op when nothing is pending', () => {
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		expect(tombstonePendingSubscribe(ud, 'never-subscribed')).toBe(false);
		expect(ud[WS_PENDING_SUBSCRIBES]).toBeUndefined(); // no lazy allocation on the revoke side
	});

	it('tombstone after a completed landing is a no-op (no stale cancellation)', () => {
		const ud = { [WS_SUBSCRIPTIONS]: new Set() };
		const token = beginPendingSubscribe(ud, 'room');
		settlePendingSubscribe(ud, 'room', token); // landed normally
		expect(tombstonePendingSubscribe(ud, 'room')).toBe(false);
	});

	it('tracks topics independently per connection and per topic', () => {
		const udA = {};
		const udB = {};
		beginPendingSubscribe(udA, 'room');
		beginPendingSubscribe(udA, 'other');
		beginPendingSubscribe(udB, 'room');
		expect(tombstonePendingSubscribe(udA, 'room')).toBe(true);
		// udA's other topic and udB's same-named topic are untouched.
		expect(udA[WS_PENDING_SUBSCRIBES].has('other')).toBe(true);
		expect(udB[WS_PENDING_SUBSCRIBES].has('room')).toBe(true);
	});
});

describe('who owns a plugin join made without a platform', () => {
	it('is the page while a check runs the hook, the server otherwise', async () => {
		registerPluginOwnedPrefix('__owned:');
		const ud = { [WS_SUBSCRIPTIONS]: new LogicalSubscriptionSet() };
		const ws = fakeWs(ud);
		await askHookAlone(ws, '__owned:page', async () => {
			await null;
			for (const topic of ['__owned:page', '__owned:other']) trackedSubscribe(ws, topic);
			return null;
		});
		trackedSubscribe(ws, '__owned:server');
		expect(['page', 'other', 'server'].map((name) => joinedByServer(ud, '__owned:' + name))).toEqual([false, true, true]);
	});

	it('leaves no trace of overlapping checks, also when one throws', async () => {
		const subs = new LogicalSubscriptionSet();
		const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subs });
		const running = Promise.withResolvers();
		const slow = askHookAlone(ws, 'room', () => running.promise);
		await expect(askHookAlone(ws, 'room', async () => { throw new Error('hook'); })).rejects.toThrow('hook');
		expect(subs.hookAsked('room')).toBe(true);
		running.resolve(null);
		expect(await slow).toBeNull();
		expect(subs.hookAsked('room')).toBe(false);
	});

	it('frees what it noted once no check runs any more', async () => {
		const made = [];
		vi.stubGlobal('Map', class extends Map {
			constructor() { super(); made.push(new WeakRef(this)); }
		});
		const subs = new LogicalSubscriptionSet();
		try {
			for (const topic of ['room', 'other']) subs.startHook(topic);
			for (const topic of ['room', 'other']) subs.endHook(topic);
		} finally { vi.unstubAllGlobals(); }
		expect(made).toHaveLength(1);
		await new Promise((resolve) => setImmediate(resolve));
		globalThis.gc();
		expect(made[0].deref()).toBeUndefined();
		expect(subs.hookAsked('room')).toBe(false);
	});
});

describe('trackedSubscribe subscription cap', () => {
	it('refuses a NEW topic when the registry is at MAX_SUBSCRIPTIONS_PER_CONNECTION', () => {
		const subs = new Set();
		for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CONNECTION; i++) subs.add('filler:' + i);
		const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subs });
		expect(trackedSubscribe(ws, '__presence:room')).toBe(false);
		expect(ws._native.has('__presence:room')).toBe(false); // native membership not created either
		expect(subs.size).toBe(MAX_SUBSCRIPTIONS_PER_CONNECTION);
	});

	it('stays idempotent at the cap for an already-present topic', () => {
		const subs = new Set();
		for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CONNECTION - 1; i++) subs.add('filler:' + i);
		subs.add('__cursor:board');
		const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subs });
		expect(trackedSubscribe(ws, '__cursor:board')).toBe(true);
	});

	it('subscribes and registers below the cap', () => {
		const subs = new Set(['existing']);
		const ws = fakeWs({ [WS_SUBSCRIPTIONS]: subs });
		expect(trackedSubscribe(ws, '__presence:room')).toBe(true);
		expect(ws._native.has('__presence:room')).toBe(true);
		expect(subs.has('__presence:room')).toBe(true);
	});

	it('still subscribes when the connection has no registry slot (plugin mock path unchanged)', () => {
		const ws = fakeWs({});
		expect(trackedSubscribe(ws, '__presence:room')).toBe(true);
		expect(ws._native.has('__presence:room')).toBe(true);
	});
});

describe('observer-lane gate (deniesUngrantedObserve)', () => {
	// The real decision behind platform.checkSubscribe({ requireGrant: true }),
	// extracted as a pure predicate precisely so it can be driven directly -
	// the module that calls it is built against rollup-injected globals and
	// cannot be imported here, and a source-string assertion would pass even
	// if the call were dead.
	const granted = new Set(['granted-topic']);

	it('denies a topic the connection was never granted', () => {
		expect(deniesUngrantedObserve(true, false, granted, 'other-tenant')).toBe(true);
	});

	it('allows a topic the connection already holds', () => {
		expect(deniesUngrantedObserve(true, false, granted, 'granted-topic')).toBe(false);
	});

	it('does nothing when wire-subscribe authorization is not armed', () => {
		// The adapter's standalone contract: any client may subscribe to any
		// topic, so the observer lanes must not start denying.
		expect(deniesUngrantedObserve(false, false, granted, 'other-tenant')).toBe(false);
	});

	it.each([false, true])('requires confirmed membership before an app observer hook (armed %s)', armed => {
		expect(deniesUngrantedObserve(armed, true, granted, 'other-tenant')).toBe(true);
		expect(deniesUngrantedObserve(armed, true, granted, 'granted-topic')).toBe(false);
	});

	it('fails closed when the grant registry is missing or the wrong shape', () => {
		expect(deniesUngrantedObserve(true, false, undefined, 'any')).toBe(true);
		expect(deniesUngrantedObserve(true, false, {}, 'any')).toBe(true);
		expect(deniesUngrantedObserve(true, false, ['any'], 'any')).toBe(true);
	});
});

describe('grant-model wiring - source guards', () => {
	// The production modules cannot be imported in vitest (rollup-injected
	// globals), so these pin the wiring that makes each fix live: a future
	// refactor that drops the conjunct / tombstone / serialization breaks one
	// of these instead of silently reopening the hole.

	it('platform.subscribe tracks the in-flight subscribe and discards a revoked grant', () => {
		expectStatement(platformSrc, 'const pendingToken = beginPendingSubscribe(ud, topic, held, true);', 'platform.subscribe opens the in-flight record');
		expect(/!landPendingSubscribe\(ws, ud, topic, pendingToken\)\) return 'FORBIDDEN'/.test(platformSrc)).toBe(true);
		// The held-at-landing branch reads the membership's provenance: a revoked
		// attempt whose own hook installed it must not ack it.
		expectStatement(platformSrc, 'const heldVerdict = settleHeldSubscribe(ud, topic, pendingToken);', 'platform.subscribe reads the membership provenance at landing');
	});

	it('platform.unsubscribe tombstones the pending subscribe and returns it truthfully', () => {
		expectStatement(platformSrc, 'const cancelledPending = tombstonePendingSubscribe(ud, topic);', 'platform.unsubscribe tombstones the pending subscribe');
		expect(platformSrc).toContain('if (!subs.has(topic)) return leaveDirect(ws, subs, topic) || cancelledPending;');
	});

	it('the wire subscribe landing checks the revocation tombstone before ws.subscribe', () => {
		expectStatement(handlerSrc, 'const pendingToken = beginPendingSubscribe(pendingUd, msg.topic, subs.has(msg.topic));', 'the wire subscribe opens the in-flight record');
		expect(handlerSrc).toContain('if (!landPendingSubscribe(ws, pendingUd, msg.topic, pendingToken, allowed)) {');
		// Both landings: the subscribe lane and the recover lane each read the
		// provenance, and neutralizing either one alone has to fail this.
		expectStatement(handlerSrc, 'const heldVerdict = settleHeldSubscribe(pendingUd, msg.topic, pendingToken);', 'the wire subscribe landing reads the membership provenance');
		expectStatement(handlerSrc, 'const heldVerdictR = settleHeldSubscribe(pendingUd, msg.topic, pendingToken);', 'the recover landing reads the membership provenance');
	});

	it('checkSubscribe passes requireGrant only from the observer lanes', () => {
		// The plugins opt in; nothing else does. If a future caller starts
		// passing it, that caller is asking for the stricter gate on purpose.
		const presenceSrc = readFileSync(path.join(ROOT, 'src/plugins/presence/server.js'), 'utf8');
		const cursorSrc = readFileSync(path.join(ROOT, 'src/plugins/cursor/server.js'), 'utf8');
		// The call is the callback handed to the revocation guard, so its own line
		// says nothing about whether it runs: `() => true ||` on the line above,
		// or `const allowed = true;` with the guard voided, leaves it byte-identical.
		// The block pins the line that owns the call and the line that consumes
		// the verdict together with it.
		// Both plugins hand the check's reason back to their subscribe hooks,
		// which answer a wire subscribe to the tap channel with it.
		const presenceTap = [
			'const allowed = await authorizeDerivedSubscribe(ws, topic, async () => {',
			"if (limited && snapshots && (reason = await snapshots.request(ws, topic)) !== null) return reason;",
			'passed = limited;',
			'reason = await platform.checkSubscribe(ws, topic, check);',
			'return reason;',
			'}, { tap: presenceTopic, inHook: !limited, install: () => {'
		];
		expectStatement(presenceSrc, 'const check = { requireGrant: true, tap: presenceTopic };', 'the observer check asks for the stricter gate and names only its own channel');
		expectStatement(presenceSrc, 'if (!allowed && passed) snapshots?.unserved(ws, topic);', 'a refused request starts no cooldown');
		expectStatement(presenceSrc, "if (!allowed) return typeof reason === 'string' ? reason : 'FORBIDDEN';", 'presence acts on the answer');
		expectStatementBlock(presenceSrc, presenceTap, 'presence asks for the stricter gate and acts on its answer');
		// Cursor shares one admission between the observer lane and the trusted
		// attach, so the grant requirement is the argument: only the observer
		// passes it.
		const cursorTap = [
			'const { allowed, live, withdrawn } = await pendingSubscribe(ws, tap, async ({ cancelled, install }) => {',
			'const authorized = await authorizeDerivedSubscribe(ws, topic, async () => {',
			"if (limited && snapshots && (reason = await snapshots.request(ws, request)) !== null) return reason;",
			'passed = limited;',
			'reason = await platform.checkSubscribe(ws, topic, check);',
			'return reason;',
			'}, { runsHook: check === undefined });',
			'if (!authorized || cancelled()) return false;',
			'if (install()) {'
		];
		expectStatementBlock(cursorSrc, cursorTap, 'cursor installs only after authorization while the pending tap is live');
		expectStatement(cursorSrc, 'if ((allowed && live) || withdrawn) return null;', 'only a live allowed enrollment succeeds, or one that nobody waits for');
		expectStatement(cursorSrc, 'const request = tap.slice(TOPIC_PREFIX.length);', 'the two kinds of cursor request have their own limit');
		expectStatement(cursorSrc, 'if (passed) snapshots?.unserved(ws, request);', 'a refused request starts no cooldown');
		expectStatement(cursorSrc, "if (!allowed && typeof reason === 'string') return reason;", 'cursor preserves the refusal');
		expectStatement(cursorSrc, "return closed() ? 'WS_CLOSED' : 'FORBIDDEN';", 'cancelled enrollment refuses the tap');
		expectStatement(cursorSrc, 'const observerCheck = (topic) => ({ requireGrant: true, tap: TOPIC_PREFIX + topic });', 'the observer check asks for the stricter gate and never names the move topic');
		expectStatement(cursorSrc, 'const refused = await admitTap(ws, room, platform, observerCheck(room), limited, feed ? TOPIC_PREFIX : MOVE_PREFIX);', 'the observer lane passes it');
		expectStatement(cursorSrc, 'refused = await attachChecks.run(attach, () => admitTap(ws, topic, platform, undefined));', 'attach runs the ordinary server check');
		expect(platformSrc).toContain('const requireGrant = Boolean(options && options.requireGrant)');
	});

	it('authorizeWireSubscribe is serialized into wsOpts and unknown keys warn at build time', () => {
		// The strict tri-state serializes verbatim: 'strict' survives as the
		// string, true stays boolean, anything else is false. A bare
		// `=== true` would silently downgrade a documented 'strict' build.
		expect(indexSrc).toContain("authorizeWireSubscribe: websocket?.authorizeWireSubscribe === 'strict'");
		expect(indexSrc).toContain('const wsOpts = serializeWsOptions(websocket, adminPath);');
		expect(indexSrc).toContain('unknown websocket option(s)');
	});

	it('trackedSubscribe enforces MAX_SUBSCRIPTIONS_PER_CONNECTION', async () => {
		// Driven, not grepped. This used to assert the source contained the exact
		// string `subs.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) return false`,
		// which pinned a SPELLING rather than the behaviour: routing the lane
		// through the shared policy turned it red while the cap still worked, and
		// equally an inline rewrite that dropped the cap entirely could have kept
		// it green. The registry's `size` is stubbed on a real Set rather than
		// allocating entries up to the cap, whatever caps.js sets it to.
		const { trackedSubscribe, WS_SUBSCRIPTIONS } = await import('../src/runtime/utils/ws-symbols.js');
		const { MAX_SUBSCRIPTIONS_PER_CONNECTION } = await import('../src/runtime/utils/caps.js');

		const makeWs = (size, topics = []) => {
			const subs = new Set(topics);
			Object.defineProperty(subs, 'size', { value: size, configurable: true });
			const subscribed = [];
			return {
				subscribed,
				getUserData: () => ({ [WS_SUBSCRIPTIONS]: subs }),
				subscribe: (t) => subscribed.push(t)
			};
		};

		const atCap = makeWs(MAX_SUBSCRIPTIONS_PER_CONNECTION);
		expect(trackedSubscribe(atCap, 'new-topic'), 'a new topic at the cap is refused').toBe(false);
		expect(atCap.subscribed, 'a refused topic must not reach ws.subscribe').toEqual([]);

		// Idempotent for a topic already held: no growth, so no refusal.
		const atCapHolding = makeWs(MAX_SUBSCRIPTIONS_PER_CONNECTION, ['held-topic']);
		expect(trackedSubscribe(atCapHolding, 'held-topic'), 'an already-held topic stays idempotent at the cap').toBe(true);

		// And the control: below the cap a new topic is admitted, so the refusal
		// above is the cap talking and not a blanket false.
		const belowCap = makeWs(MAX_SUBSCRIPTIONS_PER_CONNECTION - 1);
		expect(trackedSubscribe(belowCap, 'new-topic'), 'below the cap a new topic is admitted').toBe(true);
		expect(belowCap.subscribed).toEqual(['new-topic']);
	});
});

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('the grant conjunct, driven behaviourally on the published test server', () => {
	// The conjunct had no behavioural coverage on either mirror: neutering it in
	// src/testing.js or src/vite.js left the whole suite green, with only a
	// source-string assertion on PRODUCTION's platform.js standing behind it -
	// which this file's own header says must never be the only guard. The
	// distinction matters because `svelte-adapter-uws/testing` is a published
	// export, so an app verifying its own tenancy boundary against it must not
	// get the opposite answer from the one production would give.

	/** @type {any} */
	let server = null;
	/** @type {any} */
	let client = null;

	afterEach(async () => {
		try { client?.terminate(); } catch { /* already gone */ }
		client = null;
		await server?.close();
		server = null;
	});

	/**
	 * Boot an armed server (wire-subscribe authorization on) and return the
	 * server-side socket for a connected client.
	 * @param {any} [handler]
	 * @param {any} [serverOptions]
	 * @returns {Promise<any>}
	 */
	async function bootArmed(handler = {}, serverOptions = {}) {
		const { createTestServer } = await import('../src/testing.js');
		/** @type {any} */
		let capturedWs = null;
		const appOpen = handler.open;
		server = await createTestServer({
			...serverOptions,
			authorizeWireSubscribe: true,
			handler: {
				...handler,
				open(ws) {
					capturedWs = ws;
					appOpen?.(ws);
				}
			}
		});
		const wsMod = await import('ws');
		const WebSocket = wsMod.WebSocket ?? wsMod.default;
		client = new WebSocket(server.wsUrl);
		await new Promise((resolve, reject) => {
			client.on('open', resolve);
			client.on('error', reject);
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(capturedWs, 'the connection should have reached the open hook').not.toBeNull();
		return capturedWs;
	}

	it('refuses an observer lane for a topic the connection was never granted', async () => {
		const ws = await bootArmed();
		expect(
			await server.platform.checkSubscribe(ws, 'room', { requireGrant: true }),
			'an ungranted topic must be refused under a pure-grant deployment'
		).toBe('FORBIDDEN');

		// Once the grant exists the same call is allowed, so the refusal is the
		// grant set talking and not a blanket denial.
		expect(await server.platform.subscribe(ws, 'room')).toBeNull();
		expect(await server.platform.checkSubscribe(ws, 'room', { requireGrant: true })).toBeNull();
	});

	it('applies the conjunct only under requireGrant', async () => {
		// The ordinary use of checkSubscribe gates BEFORE a grant exists, so the
		// stricter mode must stay opt-in or every normal caller would break.
		const ws = await bootArmed();
		expect(await server.platform.checkSubscribe(ws, 'room')).toBeNull();
	});

	it('applies the wire alphabet only to observer mode', async () => {
		const ws = await bootArmed();
		const hostile = 'room-' + String.fromCharCode(0x202e) + 'private';

		// Ordinary checkSubscribe is a trusted server API and retains its looser
		// contract. Observer mode is fed a client-named snapshot topic and must
		// match the default wire alphabet instead.
		expect(await server.platform.checkSubscribe(ws, hostile)).toBeNull();
		expect(await server.platform.checkSubscribe(ws, hostile, { requireGrant: true })).toBe('INVALID_TOPIC');
	});

	it('honours allowNonAsciiTopics in observer mode', async () => {
		const ws = await bootArmed({}, { allowNonAsciiTopics: true });
		const localized = 'sala-' + String.fromCharCode(0xe1);
		expect(await server.platform.subscribe(ws, localized)).toBeNull();
		expect(await server.platform.checkSubscribe(ws, localized, { requireGrant: true })).toBeNull();
	});

	it('requires existing membership even with a permissive app observer hook', async () => {
		const ws = await bootArmed({ subscribe: () => null });
		expect(await server.platform.checkSubscribe(ws, 'never-granted', { requireGrant: true })).toBe('FORBIDDEN');
	});

	it('calls the observer hook only while a previously provisional grant is confirmed', async () => {
		const { trackedSubscribe } = await import('../src/runtime/utils.js');
		let calls = 0;
		let entered, finish;
		const started = new Promise(resolve => { entered = resolve; });
		const parked = new Promise(resolve => { finish = resolve; });
		const ws = await bootArmed({
			async subscribe(socket, topic) {
				if (++calls === 1) {
					entered(trackedSubscribe(socket, topic));
					await parked;
				}
			}
		});
		const topic = 'pending-observer';
		const admission = server.platform.subscribe(ws, topic);
		try {
			expect(await started).toBe(true);
			expect(ws.isSubscribed(topic)).toBe(true);
			expect(await server.platform.checkSubscribe(ws, topic, { requireGrant: true })).toBe('FORBIDDEN');
			expect(calls).toBe(1);
		} finally { finish(); }
		expect(await admission).toBeNull();
		expect(await server.platform.checkSubscribe(ws, topic, { requireGrant: true })).toBeNull();
		expect(calls).toBe(2);
		expect(server.platform.unsubscribe(ws, topic)).toBe(true);
		expect(await server.platform.checkSubscribe(ws, topic, { requireGrant: true })).toBe('FORBIDDEN');
		expect(calls).toBe(2);
	});

	it('rechecks an observer grant after an async side-effect hook lands', async () => {
		let observerPhase = false;
		let releaseHook;
		let hookStarted;
		const started = new Promise((resolve) => { hookStarted = resolve; });
		const parked = new Promise((resolve) => { releaseHook = resolve; });
		const handler = markSideEffectHooks({
			async subscribe() {
				if (!observerPhase) return;
				hookStarted();
				await parked;
			}
		}, ['subscribe']);
		const ws = await bootArmed(handler);
		// Seed the authoritative grant set directly so setup does not itself run
		// the hook we are about to park. This is the same Set platform.subscribe
		// populates after a successful server-side grant.
		ws.getUserData()[WS_SUBSCRIPTIONS].add('room');
		observerPhase = true;

		const checking = server.platform.checkSubscribe(ws, 'room', { requireGrant: true });
		await started;
		expect(server.platform.unsubscribe(ws, 'room')).toBe(true);
		releaseHook();

		// Pre-fix result was null: requireGrant was read only before the await,
		// so a revoke inside the authorization window returned an allow decision
		// after the connection no longer held the topic.
		expect(await checking).toBe('FORBIDDEN');
	});

	it('admits an observer grant legitimately restored before the async hook lands', async () => {
		let observerPhase = false;
		let releaseHook;
		let hookStarted;
		const started = new Promise((resolve) => { hookStarted = resolve; });
		const parked = new Promise((resolve) => { releaseHook = resolve; });
		const handler = markSideEffectHooks({
			async subscribe() {
				if (!observerPhase) return;
				hookStarted();
				await parked;
			}
		}, ['subscribe']);
		const ws = await bootArmed(handler);
		const grants = ws.getUserData()[WS_SUBSCRIPTIONS];
		grants.add('room');
		observerPhase = true;

		const checking = server.platform.checkSubscribe(ws, 'room', { requireGrant: true });
		await started;
		expect(server.platform.unsubscribe(ws, 'room')).toBe(true);
		grants.add('room');
		releaseHook();

		// The landing uses current authority, not an irreversible cancellation
		// epoch: revoke followed by a legitimate re-grant is allowed.
		expect(await checking).toBeNull();
	});

	it('does not deny a topic whose name is an Object.prototype member', async () => {
		// The batch denial map is keyed by attacker-chosen topic names. Built as a
		// plain {}, an EMPTY map reads back every Object.prototype member as truthy,
		// so a client subscribing to `constructor` / `toString` / `valueOf` was
		// DENIED on the mirrors while production - which builds it null-prototype -
		// allowed it. Restrictive rather than permissive, so no escalation, but a
		// double that refuses what production allows is still lying to the app.
		//
		// Driven over the WIRE. The bug is in what the server does with a
		// client-chosen topic name, so an assertion comparing {} against
		// Object.create(null) inside the test process only restates JavaScript: it
		// passes no matter what the mirrors actually do, which is weaker than the
		// source-string pin this file already disqualifies.
		const { createTestServer } = await import('../src/testing.js');
		// The app hook ALLOWS everything, so any denial can only come from the map.
		server = await createTestServer({ handler: { subscribeBatch: () => ({}) } });
		const wsMod = await import('ws');
		const WebSocket = wsMod.WebSocket ?? wsMod.default;
		client = new WebSocket(server.wsUrl);
		await new Promise((resolve, reject) => {
			client.on('open', resolve);
			client.on('error', reject);
		});
		/** @type {any[]} */
		const frames = [];
		client.on('message', (raw) => {
			try { frames.push(JSON.parse(String(raw))); } catch { /* non-JSON */ }
		});

		const names = ['constructor', 'toString', 'valueOf', 'ordinary-topic'];
		names.forEach((topic, i) =>
			client.send(JSON.stringify({ type: 'subscribe', topic, ref: i + 1 }))
		);
		await new Promise((r) => setTimeout(r, 120));

		for (let i = 0; i < names.length; i++) {
			const answer = frames.find((f) => f && f.ref === i + 1);
			expect(answer?.type, names[i] + ' must be allowed, as production allows it').toBe(
				'subscribed'
			);
		}
		expect(server.platform.subscribers('constructor')).toBe(1);
	});

	it('does not apply the conjunct when wire-subscribe authorization is unarmed', async () => {
		const { createTestServer } = await import('../src/testing.js');
		/** @type {any} */
		let capturedWs = null;
		server = await createTestServer({ handler: { open(ws) { capturedWs = ws; } } });
		const wsMod = await import('ws');
		const WebSocket = wsMod.WebSocket ?? wsMod.default;
		client = new WebSocket(server.wsUrl);
		await new Promise((resolve, reject) => {
			client.on('open', resolve);
			client.on('error', reject);
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(await server.platform.checkSubscribe(capturedWs, 'room', { requireGrant: true })).toBeNull();
	});
});
