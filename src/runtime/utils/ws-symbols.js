// Symbol-keyed slots for adapter-internal scratch state on the
// per-connection userData object.
//
// The adapter needs to track per-connection state (the topic Set used
// to populate CloseContext.subscriptions, the coalesce-by-key buffer
// used by sendCoalesced) somewhere accessible from the WebSocket
// message handler. Stashing it on userData keeps the access pattern
// fast - the WS message handler already has userData in hand via
// ws.getUserData() and a property lookup is cheaper than a WeakMap.
//
// Using Symbol-keyed properties (rather than dunder strings like
// '__subscriptions') prevents collisions with arbitrary user upgrade
// hook returns: a user that does `return { __subscriptions: ... }`
// from upgrade() can no longer clobber the adapter's tracking, and
// Object.keys and JSON.stringify skip these slots. Object spread copies
// enumerable symbols, so upgrade returns must discard old connection slots.
//
// The symbols use Symbol.for(...) so handler.js, vite.js, and testing.js
// (and downstream consumers like svelte-adapter-uws-extensions/redis/registry)
// all resolve to the SAME global symbol regardless of whether utils.js
// was bundled into a build artifact or loaded from node_modules at runtime.
// Plain `Symbol(description)` would create a new unique value per file
// instance, and a bundler that duplicates utils.js (vite's SSR output
// bundles handler.js + utils.js into build/) would produce two distinct
// symbols for the same conceptual slot - the handler would stamp under
// one symbol and a runtime-loaded extension (e.g. the cluster registry)
// would read under the other, silently dropping every cross-module lookup.
// The trade-off is that user code that calls Symbol.for('adapter-uws.ws.*')
// can now reach these slots; that is a deliberate accept since the
// alternative was a silent cluster-routing break in production.

import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediateTimer } from '../runtime.js';
import { MAX_PENDING_SUBSCRIBES_PER_CONNECTION, MAX_SUBSCRIPTIONS_PER_CONNECTION, LEASE_SUB_CONTRIBUTION_CAP } from './caps.js';
import { CLOSE_PENDING_SUBSCRIBE, isClosePending } from './close-frame.js';
// Cyclic with subscribe-policy.js, which imports isPluginOwnedTopic from here.
// Safe and deliberate: neither module touches the other's bindings at module
// eval, only inside function bodies, so the live bindings are resolved by the
// time either can run. The alternative is the plugin subscribe lane keeping its
// own copy of the cap decision, which is the divergence this seam exists to end.
import { ADD_VALIDATED_TOPIC, LogicalSubscriptionSet, subscribeRecorded, unsubscribeRecorded, isValidSubscriptionTopic, receivedTopics, receivesTopic } from './subscription-topics.js';
import { detachName, isValidWireTopic } from './topic.js';
import { deniesWireSubscribeLanding, exceedsSubscriptionCap, exceedsPendingSubscribeCap } from './subscribe-policy.js';

export const WS_SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
export const WS_UPGRADE_GRANTS = Symbol.for('adapter-uws.ws.upgradeGrants');
/** When the connection's upgrade request arrived, before any application hook ran. Read through `upgradeStartedAt`. */
export const WS_UPGRADE_STARTED = Symbol.for('adapter-uws.ws.upgrade-started');

/**
 * Per-connection `Map<topic, { epoch: number, inflight: number }>` tracking
 * subscribes currently IN FLIGHT: a wire `subscribe` frame parked in its
 * (possibly async) authorization-hook await, or a `platform.subscribe` in the
 * same window. A revocation (`platform.unsubscribe`) landing mid-await cannot
 * remove a subscription that does not exist yet, so it bumps the topic's
 * REVOCATION EPOCH instead; a landing whose captured epoch no longer matches
 * discards its grant rather than subscribing (revocation TOCTOU).
 *
 * A monotonic epoch rather than a plain tombstone flag, because a flag has one
 * slot per topic and a client can send the same `subscribe` frame twice: with
 * a flag, the second frame's arrival RE-ARMS the marker, so the first
 * (already-revoked) subscribe lands to find itself apparently un-revoked and
 * installs the grant, while the second is denied. The epoch is per-attempt and
 * only ever increases, so neither confusion is possible.
 *
 * The attempts that run the subscribe hook are numbered as well, because what their
 * hooks set up is undone for all of them at once (see {@link settleDeniedSubscribe}).
 * `epoch`, `inflight` and `granted` are shared with other copies of this module, which
 * may be older: those know nothing of the other fields of an entry.
 *
 * Lives on userData, so a closed connection's entries are GC'd with it - no
 * close-path cleanup. Allocated lazily, and an entry is dropped once its last
 * in-flight attempt settles, so it holds nothing for an idle connection.
 */
export const WS_PENDING_SUBSCRIBES = Symbol.for('adapter-uws.ws.pending-subscribes');

/**
 * Per-connection count of subscribe attempts currently in flight - the sum of
 * every entry's `inflight` in {@link WS_PENDING_SUBSCRIBES}. Maintained at the
 * begin/settle choke points in this module ONLY, so it cannot drift from the
 * map: every path that changes an entry's `inflight` lives here. Read by the
 * pending-attempt admission check (`exceedsPendingSubscribeCap`) in the wire
 * and platform subscribe lanes: each pending attempt is a live authorization
 * hook invocation, and without a bound one connection turns a slow hook into
 * unbounded concurrent application work the landed-subscription cap never
 * sees.
 */
export const WS_PENDING_SUBSCRIBES_TOTAL = Symbol.for('adapter-uws.ws.pending-subscribes-total');

/**
 * Per-connection count of server-side checks and subscribes. The low bits count those
 * whose hook has not answered yet, the bits above them those started since none waited
 * or, past the limit, since the last turn of the event loop. Zero while none waits.
 */
const WS_PENDING_CHECKS = Symbol.for('adapter-uws.ws.pending-checks');

const CHECK_STARTED = 2 ** 13;
const CHECKS_RUNNING = CHECK_STARTED - 1;
// Set from the moment a limit is reached until no check waits.
const CHECKS_REFUSED = 2 ** 29;
const MAX_CHECKS_STARTED = 4 * MAX_PENDING_SUBSCRIBES_PER_CONNECTION;

// A closed socket has no user data. Checks for all of them share one count.
const CLOSED_CHECKS = { [WS_PENDING_CHECKS]: 0 };

/** Per-connection listeners of {@link onPendingSubscribeRevoked}: owner -> listener. */
const WS_REVOKED_PENDING = Symbol.for('adapter-uws.ws.revoked-pending');

/**
 * Per-connection count of `resume` hook invocations currently in flight.
 * Bounded by `MAX_PENDING_RESUMES_PER_CONNECTION` so a connection flooding
 * `resume` frames against a slow replay store cannot pile up unbounded
 * concurrent application work.
 */
export const WS_PENDING_RESUMES = Symbol.for('adapter-uws.ws.pending-resumes');

/**
 * Per-connection recoveries a whole-session `resume` frame named for topics the
 * connection did not hold yet, while an authorization was in force: topic ->
 * `{ offset, epoch }`. The next subscribe frame naming the topic takes its entry,
 * and uses it as the `recover` it did not carry only when it has a ref and no
 * `recover` field, so the history is served by the lane that authorizes and
 * installs the membership. A refusal asking for a retry (RATE_LIMITED,
 * BATCH_OVERFLOW) hands the entry back. Replaced by each resume frame, whose
 * 8 KiB ceiling bounds it; absent until a resume keeps something, and left in
 * place, possibly empty, until the next one.
 */
export const WS_RESUME_OFFSETS = Symbol.for('adapter-uws.ws.resume-offsets');

/**
 * The connection's current in-flight subscribe attempt count.
 *
 * @param {any} ud - the connection's userData
 * @returns {number}
 */
export function pendingSubscribeTotal(ud) {
	return ud[WS_PENDING_SUBSCRIBES_TOTAL] ?? 0;
}

/**
 * Count a `platform.checkSubscribe` or `platform.subscribe` in before it runs the
 * application's hook. A hook that asks about its own topic runs itself, and
 * nothing else ends that. One that asks twice would start a new round after each
 * answer, twice as many with every level, so once the limit is reached all are
 * refused until those that run have answered. One that does not wait for its answer
 * leaves one or two waiting at any time and never lets the event loop turn, so those
 * started in one turn are limited as well.
 *
 * @param {any} ws
 * @param {number} [pending] - subscribes of the connection in flight, held to the same limit
 * @returns {any} what to hand to {@link endSubscribeCheck}, or null when refused
 */
export function beginSubscribeCheck(ws, pending = 0) {
	let ud;
	try { ud = ws.getUserData() ?? CLOSED_CHECKS; } catch { ud = CLOSED_CHECKS; }
	const count = ud[WS_PENDING_CHECKS] ?? 0;
	const running = count & CHECKS_RUNNING;
	if (!(count < MAX_CHECKS_STARTED * CHECK_STARTED) ||
		exceedsPendingSubscribeCap({ pending: Math.max(running, pending), max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) {
		// Without one that runs, nothing would end the refusal.
		if (running > 0) ud[WS_PENDING_CHECKS] = count | CHECKS_REFUSED;
		return null;
	}
	if (count - running === MAX_PENDING_SUBSCRIBES_PER_CONNECTION * CHECK_STARTED) setImmediateTimer(forgetStartedChecks, ud);
	ud[WS_PENDING_CHECKS] = count + CHECK_STARTED + 1;
	return ud;
}

/** @param {any} counted */
function forgetStartedChecks(counted) {
	if (counted[WS_PENDING_CHECKS] < CHECKS_REFUSED) counted[WS_PENDING_CHECKS] &= CHECKS_RUNNING;
}

/** @param {any} counted - what {@link beginSubscribeCheck} returned */
export function endSubscribeCheck(counted) {
	const count = counted[WS_PENDING_CHECKS] - 1;
	counted[WS_PENDING_CHECKS] = (count & CHECKS_RUNNING) === 0 ? 0 : count;
}

/**
 * A hook may install membership before its authorization settles. Until a
 * successful attempt confirms it, that membership is not a server grant.
 * @param {any} ud
 * @param {string} topic
 * @returns {boolean}
 */
export function membershipUnconfirmed(ud, topic) {
	if (ud[WS_PENDING_SUBSCRIBES_TOTAL] === 0) return false;
	const entry = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	return entry !== undefined && !entry.granted;
}

/**
 * Whether the topic was given up while an attempt for it was in flight, one
 * that still is.
 * @param {any} ws
 * @param {string} topic
 * @returns {boolean}
 */
export function leftWhilePending(ws, topic) {
	try { return ws.getUserData()[WS_PENDING_SUBSCRIBES]?.get(topic)?.epoch > 0; } catch { return true; }
}

/** The topic that {@link watchTopicGivenUp} waits for. @type {{ ud: any, topic: string, left: boolean } | null} */
let watched = null;

/**
 * Watch whether a connection gives up a topic from now on, one at a time. An
 * unsubscribe counts for a topic it does not hold as well: a page can be left
 * before its subscribe was sent.
 * @param {any} ws
 * @param {string} topic
 * @returns {(() => boolean) | null} ends the watch and answers, or null for a closed socket
 */
export function watchTopicGivenUp(ws, topic) {
	/** @type {{ ud: any, topic: string, left: boolean }} */
	let watch;
	const stop = observeSubscriptionRemovals(ws, (removed) => { if (removed === topic) watch.left = true; });
	if (stop === null) return null;
	watched = watch = { ud: ws.getUserData(), topic, left: false };
	return () => {
		stop();
		watched = null;
		return watch.left;
	};
}

/**
 * Read the held landing's verdict without settling the attempt. Recovery must
 * establish this authority before handing message history to the resume hook.
 * @param {any} ud
 * @param {string} topic
 * @param {number} token
 * @returns {boolean}
 */
export function heldLandingWouldAck(ud, topic, token) {
	const entry = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	return !entry || !isRevoked(entry, token) || entry.granted === true;
}

/**
 * The wire grant gate accepts a completed grant, or a plugin-owned topic held
 * when the current attempt's landing remains valid. Membership does not identify
 * which attempt installed it. An ordinary hook install cannot mint a server grant.
 * @param {any} ud
 * @param {string} topic
 * @param {number} token
 * @returns {boolean}
 */
export function heldSubscribeIsAuthorized(ud, topic, token) {
	return !membershipUnconfirmed(ud, topic)
		|| (isPluginOwnedTopic(topic) && heldLandingWouldAck(ud, topic, token));
}

// Requests that may wait at once for the server grants of one topic, however many
// of those overlap. This bounds what a client can park behind them.
const MAX_GRANT_WAITERS = 16;

/**
 * Open an in-flight subscribe for `topic`, returning the token the landing
 * must present to {@link settlePendingSubscribe}: the number of the attempt.
 *
 * `held` seeds the entry's authority flag: a topic ALREADY held when the
 * first attempt enrols is backed by a completed authorized path, so a later
 * denial must answer the frame without evicting it. Only the FIRST enrolment
 * seeds it - a topic that became held after the entry opened was installed
 * inside the await window (a plugin join from a hook), which is precisely the
 * membership {@link settleDeniedSubscribe} exists to unwind, so a later
 * attempt arriving while that is standing must not mistake it for authority.
 *
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @param {boolean} [held] - whether the connection already holds `topic`
 * @param {boolean} [server] - whether this is a `platform.subscribe`, which a
 * client request for the topic may wait for (see {@link runningServerGrants})
 * @returns {number} token to hand back on landing
 */
export function beginPendingSubscribe(ud, topic, held = false, server = false) {
	const entry = enterPending(ud, topic, held);
	if (server) entry.server = true;
	entry.hooks++;
	noteRevocation(entry);
	return ++entry.newest;
}

/**
 * {@link beginPendingSubscribe} for an attempt that does not run the subscribe hook
 * for the topic: the check of a derived topic, or a caller of {@link pendingSubscribe}.
 * It leaves nothing that the unsubscribe hook could undo and says nothing about the
 * hooks that run, so it has no number. Its token is the revocation epoch, below zero.
 * @param {any} ud
 * @param {string} topic
 * @returns {number}
 */
function beginPendingCheck(ud, topic) {
	const subs = ud[WS_SUBSCRIPTIONS];
	return -1 - enterPending(ud, topic, subs instanceof Set && subs.has(topic)).epoch;
}

/** @param {any} ud @param {string} topic @param {boolean} held */
function enterPending(ud, topic, held) {
	let pending = ud[WS_PENDING_SUBSCRIBES];
	if (!pending) pending = ud[WS_PENDING_SUBSCRIBES] = new Map();
	let entry = pending.get(topic);
	if (!entry) {
		entry = {
			epoch: 0, inflight: 0, granted: held === true, server: false,
			// Of the numbered attempts: how many run, the newest number, the number up to
			// which they are revoked, and the epoch when that was last brought up to date.
			hooks: 0, newest: 0, revoked: 0, seen: 0,
			// See settleDeniedSubscribe.
			undo: -1, older: 0, extended: false,
			// See hookOpening.
			followed: hookRuns.storage !== null, taps: null
		};
		pending.set(topic, entry);
	} else if (entry.hooks === undefined) {
		// An older copy of this module has opened it.
		Object.assign(entry, { hooks: 0, newest: 0, revoked: 0, seen: entry.epoch, undo: -1, older: 0, extended: false, followed: true, taps: null });
	}
	entry.inflight++;
	ud[WS_PENDING_SUBSCRIBES_TOTAL] = (ud[WS_PENDING_SUBSCRIBES_TOTAL] ?? 0) + 1;
	return entry;
}

/** A revocation counts the epoch up and ends every attempt that began before it. @param {any} entry */
function noteRevocation(entry) {
	if (entry.seen === entry.epoch) return;
	entry.seen = entry.epoch;
	entry.revoked = entry.newest;
}

/** Whether an attempt in flight is over: revoked, or its hook's work is undone. @param {any} entry @param {number} token */
function isRevoked(entry, token) {
	if (token < 0) return token !== -1 - entry.epoch;
	noteRevocation(entry);
	return token <= entry.revoked;
}

/** Live authority backs the topic, so whatever a hook has set up for it stays. @param {any} entry */
function grantPending(entry) {
	entry.granted = true;
	entry.undo = -1;
	entry.taps = null;
}

/** Take an attempt out of flight. @param {any} ud @param {string} topic @param {any} entry @param {number} token */
function leavePending(ud, topic, entry, token) {
	if (token > 0) {
		entry.hooks--;
		if (token <= entry.undo) entry.older--;
	}
	if (--entry.inflight <= 0) ud[WS_PENDING_SUBSCRIBES].delete(topic);
	ud[WS_PENDING_SUBSCRIBES_TOTAL] = (ud[WS_PENDING_SUBSCRIBES_TOTAL] ?? 1) - 1;
	if (entry.inflight <= 0 || entry.granted === true) flushPendingSubscribeWaiters(entry);
}

/**
 * Notify and detach any waiter parked on a pending-subscribe entry once its
 * current outcome is established (a grant landed, or all in-flight attempts
 * finished). Because Promise continuations always run in a following microtask,
 * callers waking from {@link waitForPendingSubscribe} observe the synchronous
 * subscribe / unwind steps that immediately follow settlement.
 *
 * @param {{ settled?: { promise: Promise<void>, resolve: () => void, stop: (() => void) | null } }} entry
 */
function flushPendingSubscribeWaiters(entry) {
	const settled = entry.settled;
	if (!settled) return;
	entry.settled = undefined;
	if (settled.stop) {
		const stop = settled.stop;
		settled.stop = null;
		stop();
	}
	settled.resolve();
}

/**
 * Wait until any currently in-flight subscribe attempt for `(ws, topic)` has
 * settled (either granted or finished unwinding), or until the socket closes.
 * Resolves immediately when no subscribe is in flight for `topic`, when the
 * entry already carries confirmed authority, or when the socket is closed.
 *
 * Uses a single shared Promise per pending entry so repeated callers waiting on
 * the same in-flight subscribe stay O(1) in memory. Does NOT enrol a pending
 * attempt, grant membership, or authorize access: callers must still verify
 * authorization after awaiting.
 *
 * @param {any} ws
 * @param {string} topic
 * @returns {Promise<void>}
 */
export function waitForPendingSubscribe(ws, topic) {
	if (typeof topic !== 'string' || topic.length === 0) return Promise.resolve();
	let ud;
	try { ud = ws?.getUserData?.(); } catch { return Promise.resolve(); }
	if (!ud || reportsClosed(ws)) return Promise.resolve();
	const entry = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	if (!entry || entry.inflight <= 0 || entry.granted === true) return Promise.resolve();
	if (entry.settled) return entry.settled.promise;
	if (isSubscriptionSettled(ws)) return Promise.resolve();
	/** @type {() => void} */
	let resolve;
	const promise = new Promise((r) => { resolve = r; });
	const settled = { promise, resolve: /** @type {() => void} */ (resolve), stop: /** @type {(() => void) | null} */ (null), requests: 0 };
	entry.settled = settled;
	settled.stop = observeSubscriptionRemovals(ws, (removed) => {
		if (removed === null && entry.settled === settled) flushPendingSubscribeWaiters(entry);
	});
	return promise;
}

/**
 * What a refusal for lack of a grant has to wait for before it stands: the
 * server grants still running for these topics. `undefined` when there are none.
 * Ends with the socket. The caller judges the topics again afterwards.
 * @param {any} ws @param {string[]} topics @param {boolean[]} [refused] which of them, all by default
 * @returns {Promise<unknown> | undefined}
 */
export function runningServerGrants(ws, topics, refused) {
	const pending = ws.getUserData()[WS_PENDING_SUBSCRIBES];
	if (pending === undefined || pending.size === 0) return undefined;
	const running = [];
	for (let i = 0; i < topics.length; i++) {
		const entry = refused === undefined || refused[i] ? pending.get(topics[i]) : undefined;
		if (!entry?.server || entry.settled?.requests >= MAX_GRANT_WAITERS) continue;
		running.push(waitForPendingSubscribe(ws, topics[i]));
		// Counted on the wait itself, so the count ends with it.
		if (entry.settled) entry.settled.requests++;
	}
	return running.length > 0 ? Promise.all(running) : undefined;
}

/**
 * Serve a client's snapshot request, after a server grant that is still running
 * for the topic. For message frames only: a subscribe hook that waited for the
 * grant it decides would never end.
 *
 * With `tap`, a request that `serve` refuses with FORBIDDEN is served again, once,
 * when the connection's own subscribe to the topic goes through: a page of 0.5 asks
 * first and subscribes afterwards.
 * @template T
 * @param {any} ws @param {string} topic @param {() => T | Promise<T>} serve
 * @param {string} [tap] - the topic `serve` subscribes the socket to; an unsubscribe of it ends the wait too
 * @returns {Promise<T | undefined>} undefined, without a call of `serve`, once the socket has closed or left `tap`
 */
export async function afterServerGrant(ws, topic, serve, tap) {
	if (isSubscriptionSettled(ws)) return undefined;
	const grant = runningServerGrants(ws, [topic]);
	if (grant !== undefined) {
		// An unsubscribe cancels the subscribes in flight, so the wait is one.
		if (tap === undefined) await grant;
		else if (!(await pendingSubscribe(ws, tap, () => grant.then(() => true))).live) return undefined;
		if (isSubscriptionSettled(ws)) return undefined;
	}
	const ud = ws.getUserData();
	// A client of 0.6 says so in its first frame and asks again by itself.
	if (!tap?.endsWith(topic) || ud[WS_CAPS]?.has('hello.ok:1') || !(ud[WS_SUBSCRIPTIONS] instanceof Set)) return serve();
	return serveEarly(ud, tap, tap.slice(0, tap.length - topic.length), serve);
}

// Shared by the application and runtime copies: the snapshot requests of a connection
// that run or were refused before its subscribe, by the topic they subscribe to.
// `prefixes` holds what these topics put in front of the page's topic.
const EARLY_REQUESTS = /* @__PURE__ */ Symbol.for('adapter-uws.early-snapshot-requests');

/**
 * @param {any} ud @param {string} tap @param {string} prefix @param {() => any} serve
 */
async function serveEarly(ud, tap, prefix, serve) {
	const early = ud[WS_SUBSCRIPTIONS][EARLY_REQUESTS] ??= Object.assign(new Map(), { prefixes: new Set() });
	if (early.size >= MAX_PENDING_SUBSCRIBES_PER_CONNECTION && !early.has(tap)) return serve();
	const request = { serve, running: true, landed: false };
	early.prefixes.add(prefix);
	early.set(tap, request);
	let answer;
	try {
		answer = await serve();
	} catch (err) {
		if (early.get(tap) === request) early.delete(tap);
		throw err;
	}
	request.running = false;
	// Gone when the page has left the tap, replaced when it asked anew.
	if (early.get(tap) !== request || (answer === 'FORBIDDEN' && !request.landed)) return answer;
	early.delete(tap);
	return answer === 'FORBIDDEN' ? serve() : answer;
}

/**
 * The connection's subscribe to `topic` is confirmed: serve the snapshot requests
 * that came before it. The next turn does, because the caller is in the middle of
 * its answers.
 * @param {any} ud @param {string} topic
 */
export function answerEarlyRequests(ud, topic) {
	const early = ud[WS_SUBSCRIPTIONS]?.[EARLY_REQUESTS];
	if (early === undefined || early.size === 0) return;
	for (const prefix of early.prefixes) {
		const request = early.get(prefix + topic);
		if (request === undefined) continue;
		if (request.running) request.landed = true;
		else {
			early.delete(prefix + topic);
			Promise.resolve().then(request.serve).catch(() => {});
		}
	}
}

/**
 * Close the in-flight subscribe opened with `token`. Returns `true` when the
 * grant may be installed, `false` when a revocation landed mid-await and the
 * grant must be discarded.
 *
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @param {number} token - the value {@link beginPendingSubscribe} returned
 * @param {boolean} [granted] - pass true on a landing that INSTALLS or
 * confirms fresh membership: it records this attempt as post-revocation
 * authority, so a revoked sibling landing afterwards still reads the grant
 * as current (see {@link settleHeldSubscribe})
 * @returns {boolean}
 */
export function settlePendingSubscribe(ud, topic, token, granted = false) {
	const entry = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	if (!entry) return false;
	const live = !isRevoked(entry, token);
	if (granted && live) grantPending(entry);
	leavePending(ud, topic, entry, token);
	return live;
}

/**
 * Settle an in-flight subscribe whose landing found the topic ALREADY held,
 * answering whether the held membership may be acked.
 *
 * The plain settle cannot answer this branch: it reports only 'was this
 * attempt revoked', but a held membership has a provenance the landing must
 * respect. platform.unsubscribe removes the membership when it tombstones,
 * so a topic held at the landing was installed DURING the await window, by
 * one of two authors:
 *
 * - a fresh post-revoke attempt (a wire/batch subscribe or a
 *   platform.subscribe) whose own authorization completed - current
 *   authority. That attempt marks the topic granted on its way out (the
 *   'granted' flag on the entry, reset by every tombstone), and this
 *   landing must ack; or
 * - the revoked attempt's OWN hook - a plugin join installing tracked
 *   membership in the middle of the authorization the tombstone cancelled.
 *   The tombstone was meant to defeat exactly this, so the membership must
 *   not stand.
 *
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @param {number} token - the value {@link beginPendingSubscribe} returned
 * @returns {'ack' | 'deny' | 'deny-unwind'}
 *   'ack' - the attempt survived, or a fresh grant was minted after the
 *   revocation, or server code joined; the membership is current authority.
 *   'deny' - the attempt was revoked, but another in-flight attempt still
 *   owns the membership's fate (its own landing re-validates); answer the
 *   denial but leave the membership alone.
 *   'deny-unwind' - the attempt was revoked and no live authority backs
 *   the membership; run the full revocation unwind (derived taps, publish
 *   grant, membership, the app's unsubscribe hook - platform.unsubscribe
 *   does all of it) before answering the denial.
 */
export function settleHeldSubscribe(ud, topic, token) {
	const entry = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	// Unreachable from a lane that enrolled: the entry lives until the last
	// in-flight attempt settles, and this settle is such an attempt. Held
	// membership with no record is current authority, not a revocation.
	if (!entry) return 'ack';
	if (!isRevoked(entry, token)) {
		// A live attempt confirmed this membership; record it so a revoked
		// sibling landing afterwards still reads it as current authority.
		grantPending(entry);
	} else if (entry.granted !== true && !joinedByServer(ud, topic)) return settleDeniedSubscribe(ud, topic, token, true);
	leavePending(ud, topic, entry, token);
	return 'ack';
}

/**
 * Settle an in-flight subscribe whose own authorization DENIED it, answering
 * whether a membership the connection currently holds, or the state that a hook
 * has set up without one (a plugin join), must be unwound.
 *
 * The denial exit needs its own reading for the same reason the held-ack branch
 * does, and missing it left the tombstone defeatable. {@link settleHeldSubscribe}
 * defers to a sibling attempt ('deny' rather than 'deny-unwind') on the grounds
 * that the sibling's landing re-validates the membership - which is true only of
 * the sibling's SUCCESS path. A sibling whose hook denies returns from here, and
 * if this exit settles blindly, the LAST attempt leaves the tree: a membership
 * installed mid-window by a revoked attempt's own hook stands with every attempt
 * answered with a denial and nothing left in flight to judge it.
 *
 * Unlike the held-ack branch this never acks and never marks the entry granted -
 * a denied attempt is not authority for anything. The reading is 'does any live
 * authority back this membership', NOT 'was I revoked': the attempt whose hook
 * denies is typically a FRESH post-revocation attempt, which nothing has revoked,
 * while the membership standing was installed by the revoked one. Testing only that
 * would leave the membership behind with every frame answered by a denial.
 *
 * A topic the connection already held when the first attempt enrolled carries
 * that authority on the entry (see {@link beginPendingSubscribe}), so an app
 * hook denying a re-subscribe answers the frame without evicting the standing
 * subscription.
 *
 * The unwind takes away what every hook has set up for the topic. So it waits for the
 * hooks that run when something is left behind: one of those attempts may be admitted,
 * and then all of it belongs to that one. When none was, it waits once more, for the
 * attempts that began meanwhile. Later ones do not count, or a client that keeps
 * sending could put the unwind off forever. They are revoked with it instead, so that
 * none is admitted without what its hook has set up. An attempt that is revoked in
 * between starts this again: the unsubscribe hook has run then, so only what came after
 * it is left.
 *
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @param {number} token - the value {@link beginPendingSubscribe} returned
 * @param {boolean} held - whether something may have to be undone: the
 * connection holds the topic, or the hook admitted it and may have set up state.
 * An attempt that was revoked meanwhile always counts, whatever its hook answered
 * @returns {'deny' | 'deny-unwind'}
 *   'deny' - answer the denial and undo nothing: either there is nothing to
 *   undo, live authority or server code backs the topic, or the unwind still waits.
 *   'deny-unwind' - no live authority backs the topic and an attempt left
 *   something behind; unwind before answering the denial.
 */
export function settleDeniedSubscribe(ud, topic, token, held) {
	const entry = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	if (!entry) return 'deny';
	leavePending(ud, topic, entry, token);
	if (entry.granted === true) return 'deny';
	if ((token > 0 && isRevoked(entry, token)) || (held && entry.undo < 0)) {
		entry.undo = entry.newest;
		entry.older = entry.hooks;
		entry.extended = false;
	}
	if (entry.undo < 0 || entry.older > 0 || joinedByServer(ud, topic)) return 'deny';
	if (entry.hooks > 0 && !entry.extended) {
		// None of them was admitted. One that began meanwhile may be, so wait once more.
		entry.extended = true;
		entry.undo = entry.newest;
		entry.older = entry.hooks;
		return 'deny';
	}
	entry.undo = -1;
	entry.revoked = entry.newest;
	const { taps } = entry;
	if (taps !== null) {
		entry.taps = null;
		for (const [tap, ws] of taps) releaseMemberTap(ws, tap);
	}
	return 'deny-unwind';
}

/**
 * Settle an attempt the hook admitted, on a topic the connection does not hold.
 * Answers whether the membership may be installed.
 *
 * When the topic was unsubscribed while the hook ran, the hook can have set up
 * its state (a plugin join) after the unsubscribe hook. That hook then runs here
 * once more.
 *
 * @param {any} ws
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @param {number} token - the value {@link beginPendingSubscribe} returned
 * @param {boolean} [allowed] - the adapter's own verdict on the topic
 * @returns {boolean}
 */
export function landPendingSubscribe(ws, ud, topic, token, allowed = true) {
	const entry = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	if (allowed && entry && !isRevoked(entry, token)) {
		grantPending(entry);
		leavePending(ud, topic, entry, token);
		return true;
	}
	const verdict = settleDeniedSubscribe(ud, topic, token, !allowed);
	endHookJoin(ws, ud, topic);
	if (verdict === 'deny-unwind') ud[WS_PLATFORM]?.[WS_REVOKED_UNSUBSCRIBE]?.(ws, topic, ud);
	return false;
}

/**
 * The page left the topic or the policy changed while the hook ran: a
 * `ws.subscribe()` of that hook ends with it. The last subscribe in flight
 * decides. When the hook itself refuses, its join stays, as it chose.
 * @param {any} ws
 * @param {any} ud
 * @param {string} topic
 */
function endHookJoin(ws, ud, topic) {
	const subs = ud[WS_SUBSCRIPTIONS];
	if (subs?.direct?.has(topic) && !subs.has(topic) && !subs.joinedByServerCode(topic) && !ud[WS_PENDING_SUBSCRIBES]?.has(topic)) trackedUnsubscribe(ws, topic);
}

/**
 * Undo a membership a REVOKED subscribe attempt installed from its own hook -
 * the 'deny-unwind' half of {@link settleHeldSubscribe} and
 * {@link settleDeniedSubscribe}.
 *
 * NOT platform.unsubscribe, on purpose. The tracked primitive removes the
 * logical Set entry and charges the shared accounting hook exactly once,
 * without re-entering the app-facing unsubscribe hook. This keeps a
 * hook-installed membership balanced when an async authorization attempt is
 * revoked and unwound before its wire/platform landing.
 *
 * Covers everything the revoked attempt could have installed: derived
 * observer taps first (mirroring platform.unsubscribe's order), then the
 * base membership with its publish grant and cohort. What it deliberately
 * does NOT do is run the app's unsubscribe hook: the caller does that with
 * its own surface's hook reference, because plugin state (a group roster)
 * only unwinds through it.
 *
 * @param {any} ws
 * @param {string} topic
 */
export function unwindRevokedMembership(ws, topic) {
	// Only hook state was left behind. The connection's observer taps and its
	// publish grant for the topic, if any, do not come from the refused attempt.
	const ud = ws.getUserData();
	if (!ud[WS_SUBSCRIPTIONS]?.has(topic)) return endHookJoin(ws, ud, topic);
	releaseDerivedSubscriptions(ws, topic);
	trackedUnsubscribe(ws, topic);
}

/**
 * Whether the in-flight subscribe opened with `token` has been cancelled by a
 * revocation - WITHOUT closing it.
 *
 * {@link settlePendingSubscribe} both answers and closes, which is what the
 * landing wants. A lane that runs BETWEEN the hook await and the landing needs
 * the same answer while leaving the in-flight entry open for the landing to
 * settle: the batch resume/recover call is such a lane, and it hands the app's
 * resume hook a topic's replay history, so acting on a grant that has already
 * been revoked serves message history the connection is no longer entitled to.
 *
 * Absent state answers "cancelled", matching what `settlePendingSubscribe`
 * would have returned for it - unknown is not permission.
 *
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @param {number} token - the value {@link beginPendingSubscribe} returned
 * @returns {boolean}
 */
export function isPendingSubscribeCancelled(ud, topic, token) {
	const pending = ud[WS_PENDING_SUBSCRIBES];
	if (!pending) return true;
	const entry = pending.get(topic);
	return !entry || isRevoked(entry, token);
}

/**
 * Platform slot carrying the surface's app unsubscribe-hook runner, for the
 * one deny-unwind exit that lives OUTSIDE the surfaces: the observer lane in
 * {@link authorizeDerivedSubscribe}. The wire and platform lanes follow
 * {@link unwindRevokedMembership} with the app's unsubscribe hook through
 * their own module-scoped hook reference; this module has no such reference
 * (importing one would be a cycle, and the hook container is surface state).
 * Each surface assigns the runner on its BASE platform object, so the
 * per-connection clone stamped into `ud[WS_PLATFORM]` reaches it through the
 * prototype chain. A slot per platform rather than per process, because the
 * in-process test surface hosts several servers in one process - a global
 * slot would run server A's unsubscribe hook for server B's connections.
 *
 * Signature: `(ws, topic, ud)`. `ud` is the caller's already-captured
 * userData, so the runner never re-enters `ws.getUserData()` on a handle
 * that may have been freed during the authorization await.
 */
export const WS_REVOKED_UNSUBSCRIBE = Symbol.for('adapter-uws.platform.revoked-unsubscribe');

/**
 * Run an observer lane's authorization await under the SAME revocation guard
 * the wire-subscribe path uses, and report whether the tap may be installed.
 *
 * An observer lane (a cursor snapshot handshake, a presence sync) authorizes
 * against the REAL topic and then subscribes the socket to a derived one
 * (`__cursor:{topic}`). Awaiting in between opens the identical window the
 * wire path closes with a tombstone - but a revocation can only cancel an
 * in-flight subscribe it can SEE, and `tombstonePendingSubscribe` bumps the
 * epoch only while `inflight > 0`. A lane that awaited without enrolling was
 * therefore invisible to revocation: `platform.unsubscribe` returned, released
 * the derived taps, and the parked lane then re-installed one afterwards. The
 * revoked client kept receiving the topic's fan-out, and for cursor kept
 * publishing into it, because that lane authorizes an outgoing frame by asking
 * whether the socket still holds the tap.
 *
 * Enrolling on the BASE topic is what makes this work: that is the name
 * `platform.unsubscribe` tombstones, not the derived one.
 *
 * This lane is an enroller like the surface lanes, so it carries the same
 * provenance obligations. The enrolment seeds the entry's authority from the
 * CURRENT membership - a topic already held when this call CREATES the entry
 * is backed by a completed authorized path, and a later denial (this lane's
 * or a wire sibling's) must answer without evicting it; enrolling without the
 * seed minted an authority-less entry for a legitimately held topic, and the
 * next denied re-subscribe unwound a membership nobody had revoked. And the
 * denial exit reads {@link settleDeniedSubscribe} like every surface lane's:
 * the `authorize` callback runs the app's subscribe-hook chain, which may
 * have installed tracked membership before refusing - settling blindly here
 * left that membership standing, the observer request answered "not allowed"
 * with the socket still subscribed to the base topic. The ALLOW exit reads
 * {@link settleHeldSubscribe} when the topic is held at its landing, for the
 * mirror-image escape: a revoked-mid-await observer still refuses its tap,
 * but it can be the last attempt left to judge a membership a revoked wire
 * sibling installed and deferred - current authority acks the tap, anything
 * else is unwound with the membership.
 *
 * @param {any} ws
 * @param {string} topic - the REAL topic, the one authorization is about
 * @param {() => Promise<any>} authorize - resolves to a denial, or falsy to
 * allow. Must consult the app's authorization chain (the bundled callers
 * pass `platform.checkSubscribe`): a completed allow for
 * a held topic marks its membership as live authority for sibling landings,
 * which is only sound when the allow really is the app's decision.
 * @param {object} [options]
 * @param {boolean} [options.runsHook] - see {@link pendingSubscribe}
 * @param {string} [options.tap] - the derived topic, when an unsubscribe of it alone has
 * to cancel the attempt too; a caller inside {@link pendingSubscribe} has that
 * @param {() => boolean} [options.install] - installs the tap in the step that confirms
 * the grant, so no revocation can fall in between; answers whether it could
 * @param {boolean} [options.inHook] - with `tap`, see {@link pendingSubscribe}
 * @returns {Promise<boolean>} true when the caller may install its tap, or `install` did
 */
export async function authorizeDerivedSubscribe(ws, topic, authorize, { runsHook, tap, install, inHook } = {}) {
	let ud;
	try { ud = ws.getUserData(); } catch { return false; }
	const subs = ud[WS_SUBSCRIPTIONS];
	if (isSettledSubscriptionRegistry(subs) || reportsClosed(ws)) return false;
	// Bounded like every other lane that parks in authorization. This one is
	// client-triggered too (a presence sync or cursor snapshot frame runs the
	// app's authorization chain through it), so leaving it unbounded would
	// keep the whole budget bypassable - and because it shares the counter,
	// an unbounded derived lane would also starve the connection's own wire
	// subscribes. Refusing the tap is the established failure here: every
	// other refusal on this path returns false too.
	if (exceedsPendingSubscribeCap({ pending: pendingSubscribeTotal(ud), max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) return false;
	const opening = inHook ? hookOpening(ws, ud, tap) : null;
	if (openingRevoked(opening)) return false;
	const token = beginPendingCheck(ud, topic);
	const tapToken = tap === undefined ? 0 : beginPendingCheck(ud, tap);
	const hookToken = runsHook ? beginPendingSubscribe(ud, topic, subs instanceof Set && subs.has(topic)) : 0;
	let denied = true;
	try {
		denied = Boolean(await authorize());
	} catch {
		denied = true;
	}
	if (runsHook) endAskedHook(ws, ud, topic, hookToken);
	// Settled without a verdict on a tap that is held: it is not this attempt's.
	const wanted = tap === undefined || settlePendingSubscribe(ud, tap, tapToken);
	if (!closeEnrolment(ws, ud, topic, token, !denied, false) || !wanted || openingRevoked(opening)) return false;
	if (install !== undefined && !install()) return false;
	if (tap !== undefined && opening === null) keepTap(ud, tap);
	return true;
}

/**
 * The subscribe hook that a check has asked in full has answered. What it set up after
 * the topic was taken away is undone, like that of a subscribe.
 * @param {any} ws
 * @param {any} ud
 * @param {string} topic
 * @param {number} token
 */
function endAskedHook(ws, ud, topic, token) {
	if (isSettledSubscriptionRegistry(ud[WS_SUBSCRIPTIONS]) || reportsClosed(ws)) settlePendingSubscribe(ud, topic, token);
	else if (settleDeniedSubscribe(ud, topic, token, false) === 'deny-unwind') {
		unwindRevokedMembership(ws, topic);
		ud[WS_PLATFORM]?.[WS_REVOKED_UNSUBSCRIBE]?.(ws, topic, ud);
	}
}

/**
 * Close a pending-subscribe enrolment once its authorization answered, with
 * the provenance reads every lane that parks in authorization owes, and
 * answer whether the landing may stand. Shared by the derived-topic lane and
 * {@link pendingSubscribe}, so the two cannot drift.
 *
 * A denial reads {@link settleDeniedSubscribe}: when the topic is held, this
 * is the last attempt in flight and no live authority backs the membership, a
 * revoked attempt's hook installed it, so it is unwound.
 *
 * @param {any} ws
 * @param {any} ud
 * @param {string} topic
 * @param {number} token
 * @param {boolean} allowed
 * @param {boolean} granted - what an allowed landing that holds no membership
 *   records (see {@link settlePendingSubscribe})
 * @returns {boolean}
 */
function closeEnrolment(ws, ud, topic, token, allowed, granted) {
	const subs = ud[WS_SUBSCRIPTIONS];
	const closed = isSettledSubscriptionRegistry(subs) || reportsClosed(ws);
	if (!closed) {
		if (!allowed) {
			if (settleDeniedSubscribe(ud, topic, token, subs instanceof Set && subs.has(topic)) === 'deny-unwind') {
				unwindRevokedMembership(ws, topic);
				ud[WS_PLATFORM]?.[WS_REVOKED_UNSUBSCRIBE]?.(ws, topic, ud);
			}
			return false;
		}
		// Allow path. A topic HELD at this landing closes the enrolment through
		// the held-provenance read instead of the plain settle, for the same
		// reason the surface lanes' held branches do: the plain settle answers
		// only 'was this attempt revoked', and a revoked answer must still decide
		// what happens to the standing membership. settleHeldSubscribe's 'deny'
		// deferral hands that decision to the LAST in-flight attempt - which can
		// be this lane, when a revoked wire sibling's hook installed the
		// membership and its landing deferred here. Settling plain at this exit
		// refused the tap and walked away: revocation honored on paper, socket
		// still subscribed to the base topic until disconnect. An 'ack' means
		// current authority backs the membership (it predates every attempt, or
		// a re-grant landed after the revocation), so the tap may install.
		if (subs instanceof Set && subs.has(topic)) {
			const verdict = settleHeldSubscribe(ud, topic, token);
			if (verdict === 'ack') return true;
			if (verdict === 'deny-unwind') {
				unwindRevokedMembership(ws, topic);
				ud[WS_PLATFORM]?.[WS_REVOKED_UNSUBSCRIBE]?.(ws, topic, ud);
			}
			return false;
		}
	}
	// settlePendingSubscribe closes the enrolment AND reports whether this
	// subscribe survived: false means a revocation bumped the epoch while the
	// authorization was parked. When the socket closed mid-await, settling with
	// granted=false clears pending state without mutating membership or running
	// hooks on a closed handle.
	const survived = settlePendingSubscribe(ud, topic, token, !closed && granted);
	return !closed && survived;
}


/**
 * Revocation side of {@link beginPendingSubscribe}: bump `topic`'s revocation
 * epoch so every subscribe currently in flight for it discards its grant on
 * landing. Returns `true` when at least one in-flight subscribe was actually
 * cancelled - the truthful "a subscription was removed" answer for a revoke
 * that raced the grant.
 *
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @returns {boolean}
 */
export function tombstonePendingSubscribe(ud, topic) {
	if (watched !== null && watched.topic === topic && watched.ud === ud) watched.left = true;
	ud[WS_SUBSCRIPTIONS]?.[EARLY_REQUESTS]?.delete(topic);
	const pending = ud[WS_PENDING_SUBSCRIBES];
	if (!pending) return false;
	const entry = pending.get(topic);
	if (!entry || entry.inflight <= 0) return false;
	entry.epoch++;
	// A tombstone invalidates every grant recorded before it: only an
	// attempt that completes AFTER this revocation re-marks the entry.
	entry.granted = false;
	const listeners = ud[WS_REVOKED_PENDING];
	if (listeners) for (const listener of listeners.values()) listener(topic);
	return true;
}

/**
 * Call `listener(topic)` each time a subscribe still in flight on this
 * connection is revoked, so a queue holding that subscribe back can drop it at
 * once. The attempt is revoked with or without a listener. One listener per
 * `owner`, for the life of the connection.
 * @param {any} ws
 * @param {object} owner
 * @param {(topic: string) => void} listener - synchronous, must not throw
 */
export function onPendingSubscribeRevoked(ws, owner, listener) {
	let ud;
	try { ud = ws.getUserData(); } catch { return; }
	(ud[WS_REVOKED_PENDING] ??= new Map()).set(owner, listener);
}

// The connection's client-publish binding: the single topic this connection is
// authorized to publish to via the client-driven `game` lane (the dual of the
// cached subscribe set above). Absent (undefined) until a trusted server-side
// `platform.grantPublish(ws, topic)` binds it; cleared by `revokePublish`. A
// client `game` frame carries NO topic and publishes to this binding, so a
// client can never publish to a room it was not granted. Single-valued (one
// session per connection), mirroring the native daemon's per-socket grant.
export const WS_PUBLISH_GRANT = Symbol.for('adapter-uws.ws.publish-grant');

/**
 * Platform slots carrying the surface's shared-fan-out cohort join and leave,
 * for {@link trackedSubscribe} / {@link trackedUnsubscribe}. A tracked
 * subscribe to an already-shared topic must join the matching cohort, and a
 * tracked unsubscribe must leave it and release the wire-id reference, or a
 * plugin that establishes membership server-side misses every cohort-split
 * publish. The cohort registry is surface state, so this module reaches it the
 * way it reaches {@link WS_REVOKED_UNSUBSCRIBE}: each surface assigns both on
 * its BASE platform object, and the per-connection clone in `ud[WS_PLATFORM]`
 * reaches them through the prototype chain. Per platform rather than per
 * process, because one process can host several servers - the test surface
 * does, and so does any process that imports more than one built runtime - and
 * a process-wide slot joins server A's sockets to server B's cohorts. Keyed by
 * `Symbol.for`, so the separate copy of this module a plugin bundle carries
 * reads the same slot.
 *
 * Signature: `(ws, ud, topic)`, run after the registry update, with the
 * caller's already-captured userData. A surface with no shared fan-out assigns
 * neither, and the tracked helpers then change membership only.
 */
export const WS_COHORT_JOIN = Symbol.for('adapter-uws.platform.cohort-join');
export const WS_COHORT_LEAVE = Symbol.for('adapter-uws.platform.cohort-leave');

// Platform slot letting the bundled replay plugin align a topic's transport
// epoch with its buffer generation so subscribed acks, live frames, and
// replay.read() agree on one generation token.
export const WS_SYNC_TOPIC_EPOCH = Symbol.for('adapter-uws.platform.sync-topic-epoch');

// Platform slot `(ws, send)`: runs `send`, which writes several frames to `ws`
// synchronously, so that they leave in as few socket writes as possible. A
// surface without it gets its frames one by one.
export const WS_SEND_BURST = Symbol.for('adapter-uws.platform.send-burst');

/** @param {any} platform @param {any} ws @param {() => void} send */
export function sendBurst(platform, ws, send) {
	const burst = platform?.[WS_SEND_BURST];
	if (typeof burst === 'function') burst(ws, send);
	else send();
}

// Each surface owns its membership accounting. Returns null for a closed
// handle, otherwise whether native/logical membership was removed.
export const WS_RELEASE_MEMBERSHIP = Symbol.for('adapter-uws.platform.release-membership');

// Logical-subscription accounting has a duplicated-bundle constraint: the
// bundler gives a plugin package and the runtime SEPARATE instances of this
// module, while every copy mutates the same connection Set. One slot on
// globalThis is one slot however many copies exist, so every add/remove
// charges the production worker's single counter.
const SUBSCRIPTION_ACCOUNTING_HOOK = Symbol.for('adapter-uws.subscription-accounting-hook');

/**
 * Development and test sockets do not belong to a production worker's sink.
 * Remember their registries across bundled copies of the tracked helpers.
 * @returns {Set<string>}
 */
export function createUnaccountedSubscriptionRegistry() {
	const subscriptions = new LogicalSubscriptionSet();
	subscriptionRegistryStates().set(subscriptions, REGISTRY_UNACCOUNTED);
	return subscriptions;
}

/**
 * Install the worker-local logical-subscription delta sink. The production
 * handler supplies the counter update; focused tests can supply a number.
 * The delta always carries the topic it describes, so the sink can keep a
 * per-topic subscriber count beside the worker total - the count the egress
 * charge reads instead of a native subscriber lookup (the native read is not
 * merely slower; on an app whose WebSocket route was never registered it
 * aborts the process, and imported-runtime harnesses hold exactly such an
 * app).
 * The slot is one `Symbol.for` on globalThis, so every copy of this module in
 * the worker addresses the same sink - which is the point, and also the hazard:
 * an install REPLACES whatever was there, and nothing about that is visible.
 * Two copies of the handler in one worker each register their own counter at
 * module scope, the second silently takes every delta, and from then on one
 * counter is frozen while the other receives releases for memberships it never
 * charged. That reads downstream as a subscription total drifting under its
 * summed bookkeeping on one side and going negative on the other, with nothing
 * naming the cause. So the install says whether it displaced a DIFFERENT sink,
 * and the caller decides what that is worth reporting.
 *
 * @param {((delta: number, topic: string) => void) | null} onChange
 * @returns {boolean} true when this replaced a different, already-installed sink
 */
export function setSubscriptionAccountingHook(onChange) {
	const next = typeof onChange === 'function' ? onChange : null;
	const previous = /** @type {any} */ (globalThis)[SUBSCRIPTION_ACCOUNTING_HOOK];
	// Only a function displacing a DIFFERENT function is a takeover. Clearing to
	// null is how a test releases the slot, and re-installing the same function
	// is idempotent.
	const displaced = typeof previous === 'function' && next !== null && previous !== next;
	// Defined, not assigned, so an accessor on the key cannot take the hook and
	// leave every subscribe unaccounted while the installer reports success.
	defineSlot(globalThis, SUBSCRIPTION_ACCOUNTING_HOOK, next);
	return displaced;
}

/** @param {number} delta @param {string} topic @param {number} [excessDelta=0] */
function accountSubscriptionDelta(delta, topic, excessDelta = 0) {
	const hook = /** @type {any} */ (globalThis)[SUBSCRIPTION_ACCOUNTING_HOOK];
	if (typeof hook === 'function') hook(delta, topic, excessDelta);
}

// Registries the close path has already settled. The close path charges every
// still-live membership at once and deliberately leaves the Set POPULATED,
// because that Set is the snapshot handed to the app's close hook - so after it
// runs, "the topic is present" no longer answers "the connection still holds a
// charged membership". A release landing after that point (a plugin leave parked
// in an await, a revocation resuming on a socket that is already gone) would
// otherwise find the topic present, remove it, and charge a membership the close
// already released, pushing the per-worker counter below the truth. Once it is
// below the truth it stays there, and every later audit reports a negative total
// or a summed/total gap that no live membership explains.
//
// The registry of a live connection notes it itself, where every copy of this
// module can read it. A plain Set and the registries of the dev server and the
// test server have an entry in a WeakMap keyed on the registry: one is created
// fresh per connection at open and is never reused for another connection, so a
// settled registry is settled for good and nothing accumulates.
//
// Held on globalThis under a `Symbol.for` key, for the same duplicated-bundle
// reason as the accounting hook above - and it is needed here rather than
// defensive. The bundler gives a plugin package and the runtime SEPARATE copies
// of this module while every copy mutates the SAME connection Set, so a mark
// kept in one copy's module binding is invisible to the others. The runtime's
// close would settle the registry in its own copy and a plugin's late
// trackedUnsubscribe, reading a different copy, would find no mark and charge
// the membership a second time - exactly the double charge this exists to
// prevent, surviving in the one configuration that matters.
// The same lookup also excludes nonproduction registries from the worker sink.
// An absent entry means an accounted live registry; unaccounted registries still
// transition to settled on close so late release calls see a closed connection.
const REGISTRY_STATES = Symbol.for('adapter-uws.subscription-registry-states');
const REGISTRY_UNACCOUNTED = 1;
const REGISTRY_SETTLED = 2;

/** @type {WeakMap<Set<string>, number> | undefined} */
let cachedRegistryStates;

/** @returns {WeakMap<Set<string>, number>} */
function subscriptionRegistryStates() {
	if (cachedRegistryStates !== undefined) return cachedRegistryStates;
	let states = /** @type {any} */ (globalThis)[REGISTRY_STATES];
	if (!states) {
		states = new WeakMap();
		// Defined, not assigned: an accessor here would hand every caller a fresh
		// WeakMap, so no registry would ever read as settled and the close path
		// plus a late unsubscribe would charge the same membership twice.
		defineSlot(globalThis, REGISTRY_STATES, states);
	}
	cachedRegistryStates = states;
	return states;
}

/** @param {Set<string>} subscriptions @returns {number | undefined} */
function registryState(subscriptions) {
	if (/** @type {any} */ (subscriptions).settled === true) return REGISTRY_SETTLED;
	return subscriptionRegistryStates().get(subscriptions);
}

// The runtime and bundled plugins can load distinct copies of this module.
// Store listeners on the shared connection registry itself.
const REMOVAL_LISTENERS = Symbol.for('adapter-uws.subscription-removal-listeners');

/**
 * Attach a removal listener to `subscriptions` and return an idempotent stop
 * function. Kept separate so the public `ws`-taking wrapper never lets the
 * subscription Set escape to a generic helper.
 * @param {Set<string>} subscriptions
 * @param {(topic: string | null) => void} listener
 * @returns {() => void}
 */
function attachSubscriptionRemovalListener(subscriptions, listener) {
	let listeners = Object.hasOwn(subscriptions, REMOVAL_LISTENERS) ? subscriptions[REMOVAL_LISTENERS] : undefined;
	if (!(listeners instanceof Set)) defineSlot(subscriptions, REMOVAL_LISTENERS, listeners = new Set());
	const entry = (topic) => listener(topic);
	listeners.add(entry);
	let stopped = false;
	return () => {
		if (stopped) return;
		stopped = true;
		listeners.delete(entry);
		if (!listeners.size && Object.hasOwn(subscriptions, REMOVAL_LISTENERS) && subscriptions[REMOVAL_LISTENERS] === listeners) {
			subscriptions[REMOVAL_LISTENERS] = undefined;
		}
	};
}

/**
 * Whether `ws` has closed or its subscription registry has already settled on
 * close. Returns `true` when `ws` is nullish, lacks `getUserData`, reading
 * `getUserData()` or the subscription slot throws, the socket reports itself
 * closed, or its subscription registry has settled; otherwise `false`.
 * @param {any} ws
 * @returns {boolean}
 */
export function isSubscriptionSettled(ws) {
	let subs;
	try {
		if (!ws || typeof ws.getUserData !== 'function') return true;
		subs = ws.getUserData()?.[WS_SUBSCRIPTIONS];
	} catch {
		return true;
	}
	return reportsClosed(ws) || isSettledSubscriptionRegistry(subs);
}

/**
 * The subscriptions an observer check of `topic` may rely on: `null` while the
 * topic is unconfirmed, `undefined` once the socket has closed. A closed socket
 * still answers `getUserData()`, so reading it alone would not tell.
 * @param {any} ws
 * @param {string} topic
 * @returns {Set<string> | null | undefined}
 */
export function observableSubscriptions(ws, topic) {
	if (isSubscriptionSettled(ws)) return undefined;
	const ud = ws.getUserData();
	return membershipUnconfirmed(ud, topic) ? null : ud[WS_SUBSCRIPTIONS];
}

/**
 * Every topic the given sockets receive, for a server without a topic index.
 * @param {Iterable<any>} sockets
 * @returns {Set<string>}
 */
export function subscribedTopics(sockets) {
	const topics = new Set();
	for (const ws of sockets) {
		for (const topic of receivedTopics(ws.getUserData()[WS_SUBSCRIPTIONS] ?? [])) topics.add(topic);
	}
	return topics;
}

/**
 * Observe actual subscription removals for one connection. `listener` runs
 * after logical membership and accounting are updated: with the removed
 * `topic` string on `platform.unsubscribe`, `trackedUnsubscribe`,
 * `releaseSubscription`, wire unsubscribe, or revoked subscribe unwind, and
 * once with `null` on socket close after close accounting has settled.
 * Returns an idempotent stop function, or `null` when the socket is closed,
 * settled, or has no subscription registry. Listeners must be synchronous.
 * The adapter does not observe returned promises. Synchronous throws are
 * contained and cannot disrupt accounting, close teardown, or sibling listeners.
 * @param {any} ws
 * @param {(topic: string | null) => void} listener
 * @returns {(() => void) | null}
 */
export function observeSubscriptionRemovals(ws, listener) {
	if (typeof listener !== 'function') {
		throw new TypeError('observeSubscriptionRemovals: listener must be a function');
	}
	let subs;
	try { subs = ws?.getUserData?.()?.[WS_SUBSCRIPTIONS]; } catch { return null; }
	if (!(subs instanceof Set) || isSettledSubscriptionRegistry(subs) || reportsClosed(ws)) return null;
	return attachSubscriptionRemovalListener(subs, listener);
}

// Shared by the application and runtime copies: the memberships that rest on a
// client request alone, each with the ref of that request. They are kept until
// the policy is strict, because arming it can still end them. A server grant for
// an already held topic takes ownership of that membership.
// Up to two simultaneous topics live inline in a single per-socket record to
// avoid Map traffic on single-topic and roaming churn; a third promotes to Map.
// Published copies read this shape: give a different one a new symbol name.
const EARLY_WIRE = /* @__PURE__ */ Symbol.for('adapter-uws.early-wire-subscriptions');

export function addWireSubscription(subs, topic, ref, strict) {
	if (!addLogicalSubscription(subs, topic, true) || strict) return;
	const early = subs[EARLY_WIRE];
	if (early === undefined) {
		subs[EARLY_WIRE] = { t0: topic, r0: ref, t1: undefined, r1: undefined, map: null };
	} else if (early.map !== null) {
		early.map.set(topic, ref);
	} else if (early.t0 === topic) {
		early.r0 = ref;
	} else if (early.t1 === topic) {
		early.r1 = ref;
	} else if (early.t0 === undefined) {
		early.t0 = topic;
		early.r0 = ref;
	} else if (early.t1 === undefined) {
		early.t1 = topic;
		early.r1 = ref;
	} else {
		const map = new Map();
		map.set(early.t0, early.r0);
		map.set(early.t1, early.r1);
		map.set(topic, ref);
		early.t0 = early.r0 = early.t1 = early.r1 = undefined;
		early.map = map;
	}
}

// Who owns a membership under a plugin-owned prefix (a broadcast group): server
// code, when the topic is in this set, or the page's own subscription. The page's
// frames end or lose only what is not in the set. A join says whose it is by the
// platform it was given: the hook that decides a group topic gets a marked one.
const SERVER_JOINS = /* @__PURE__ */ Symbol.for('adapter-uws.server-joined-plugin-topics');
const PAGE_JOINS = /* @__PURE__ */ Symbol.for('adapter-uws.platform.page-joins');

/**
 * The platform for a subscribe hook call: the connection's own, or one derived
 * from it that marks the joins for the plugin-owned topics being decided.
 * @param {any} ws
 * @param {any} platform
 * @param {string | string[]} topics
 * @returns {any}
 */
export function subscribeHookPlatform(ws, platform, topics) {
	if (_pluginOwnedPrefixes.size === 0) return platform;
	const owned = typeof topics === 'string' ? isPluginOwnedTopic(topics) && [topics] : topics.filter(isPluginOwnedTopic);
	if (!owned || owned.length === 0) return platform;
	const marked = Object.create(platform);
	marked[PAGE_JOINS] = { subs: ws.getUserData()[WS_SUBSCRIPTIONS], topics: owned };
	return marked;
}

/**
 * Whether a join of `topic` with this platform is the page's.
 * @param {any} ws
 * @param {any} platform
 * @param {string} topic
 * @returns {boolean}
 */
export function joinsForPage(ws, platform, topic) {
	const mark = platform?.[PAGE_JOINS];
	return mark !== undefined && mark.topics.includes(topic) && mark.subs === ws.getUserData()[WS_SUBSCRIPTIONS];
}

/**
 * Whether server code put this connection into a plugin-owned topic. A client
 * frame neither ends such a membership nor is refused for it.
 * @param {any} ud
 * @param {any} topic
 * @returns {boolean}
 */
export function joinedByServer(ud, topic) {
	const subs = ud?.[WS_SUBSCRIPTIONS];
	return subs?.[SERVER_JOINS]?.has(topic) === true && subs.has(topic);
}

/** Record that server code granted `topic` on this registry. */
export function confirmServerGrant(subs, topic) {
	if (isPluginOwnedTopic(topic)) (subs[SERVER_JOINS] ??= new Set()).add(topic);
	forgetEarlyWire(subs, topic);
}

function forgetEarlyWire(subs, topic) {
	const early = subs[EARLY_WIRE];
	if (early === undefined) return;
	if (early.map !== null) {
		early.map.delete(topic);
	} else if (early.t0 === topic) {
		early.t0 = undefined;
		early.r0 = undefined;
	} else if (early.t1 === topic) {
		early.t1 = undefined;
		early.r1 = undefined;
	}
}

// End the recorded memberships the policy no longer allows. What an application
// hook still decides stays recorded, for a later change to strict.
// Re-entrant grants remove their own pending entry before the loop reaches it.
export function recheckWireSubscriptions(ws, hasUserHook, deny) {
	let ud;
	try { ud = ws.getUserData(); } catch { return; }
	const subs = ud[WS_SUBSCRIPTIONS];
	const early = subs?.[EARLY_WIRE];
	if (!early) return;
	const denied = [];
	const checkOne = (topic, ref) => {
		if (isSettledSubscriptionRegistry(subs)) return false;
		if (!subs.has(topic) || !deniesWireSubscribeLanding({ armed: true, hasUserHook, held: false, topic })) return true;
		// A platform.subscribe() that waits for its hook can still make this a
		// server grant. Anything else in flight for the topic is over.
		const pending = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
		if (pending?.server) pending.granted = false;
		else tombstonePendingSubscribe(ud, topic);
		releaseDerivedSubscriptions(ws, topic, true);
		if (ud[WS_PUBLISH_GRANT] === topic) ud[WS_PUBLISH_GRANT] = undefined;
		try { if (leaveAsPage(ws, subs, topic)) ud[WS_PLATFORM]?.[WS_COHORT_LEAVE]?.(ws, ud, topic); }
		catch { return false; }
		ud[WS_PLATFORM]?.[WS_REVOKED_UNSUBSCRIBE]?.(ws, topic, ud);
		denied.push(topic, ref);
		return true;
	};
	if (early.map !== null) {
		for (const [topic, ref] of early.map) {
			if (!checkOne(topic, ref)) break;
		}
	} else {
		if (early.t0 !== undefined && !checkOne(early.t0, early.r0)) {
			subs[EARLY_WIRE] = undefined;
			return;
		}
		if (early.map !== null) {
			for (const [topic, ref] of early.map) {
				if (!checkOne(topic, ref)) break;
			}
		} else if (early.t1 !== undefined) {
			checkOne(early.t1, early.r1);
		}
	}
	if (!hasUserHook) subs[EARLY_WIRE] = undefined;
	if (denied.length === 0 || isSettledSubscriptionRegistry(subs)) return;
	sendBurst(ud[WS_PLATFORM], ws, () => {
		for (let i = 0; i < denied.length; i += 2) deny(denied[i], denied[i + 1]);
	});
}

/**
 * Add one logical topic exactly once and charge accounting only on growth.
 * A registry the close path already settled still grows, but is not charged -
 * its memberships were released as a whole and there is no live connection for
 * the counter to describe.
 * @param {Set<string>} subscriptions
 * @param {string} topic
 * @param {boolean} [validated]
 * @returns {boolean} true only when the Set grew
 */
export function addLogicalSubscription(subscriptions, topic, validated = false) {
	let added;
	if (validated && typeof /** @type {any} */ (subscriptions)[ADD_VALIDATED_TOPIC] === 'function') {
		added = /** @type {any} */ (subscriptions)[ADD_VALIDATED_TOPIC](topic);
	} else {
		const size = subscriptions.size;
		subscriptions.add(topic);
		added = subscriptions.size !== size;
	}
	if (!added) return false;
	if (registryState(subscriptions) === undefined) {
		accountSubscriptionDelta(1, topic, subscriptions.size > LEASE_SUB_CONTRIBUTION_CAP ? 1 : 0);
	}
	return true;
}

/**
 * Remove one logical topic exactly once and charge accounting only on removal.
 * A removal against a registry the close path already settled is not charged;
 * see {@link accountClosedLogicalSubscriptions}.
 * @param {Set<string>} subscriptions
 * @param {string} topic
 * @param {boolean} [page] keep a join that server code made by itself with `ws.subscribe()`
 * @returns {boolean} true only when the Set shrank
 */
export function removeLogicalSubscription(subscriptions, topic, page = false) {
	const kept = page && /** @type {any} */ (subscriptions).joinedByServerCode?.(topic);
	if (!(kept ? /** @type {any} */ (subscriptions).deleteLogical(topic) : subscriptions.delete(topic))) return false;
	subscriptions[SERVER_JOINS]?.delete(topic);
	forgetEarlyWire(subscriptions, topic);
	if (registryState(subscriptions) === undefined) {
		accountSubscriptionDelta(-1, topic, subscriptions.size >= LEASE_SUB_CONTRIBUTION_CAP ? -1 : 0);
	}
	const listeners = /** @type {any} */ (subscriptions)[REMOVAL_LISTENERS];
	if (listeners !== undefined && Object.hasOwn(subscriptions, REMOVAL_LISTENERS) && listeners instanceof Set && listeners.size) {
		for (const listener of [...listeners]) {
			if (!listeners.has(listener)) continue;
			try { listener(topic); } catch { /* listener failure must not abort unsubscribe cleanup or siblings */ }
		}
	}
	return true;
}

/**
 * Whether the close path has already settled this registry - its memberships
 * released as a whole, so the cap-accountant counter no longer describes them.
 *
 * A live connection's registry is never settled. A settled one that is STILL
 * enumerable in the live connection set is a connection whose teardown released
 * its memberships but left it behind, and its topics keep contributing to any
 * summed-bookkeeping total while the counter has already given them up. That is
 * indistinguishable from a double-charged membership by the sum alone, which is
 * why the auditor reports the count separately.
 *
 * @param {unknown} subscriptions
 * @returns {boolean}
 */
export function isSettledSubscriptionRegistry(subscriptions) {
	return subscriptions instanceof Set && registryState(subscriptions) === REGISTRY_SETTLED;
}

/**
 * Charge the still-live logical memberships released by one socket close.
 * The Set is intentionally left intact because it is the documented snapshot
 * passed to the app's close hook; the runtime calls this exactly once after
 * that hook returns.
 *
 * Settles the registry, so a release that lands afterwards charges nothing and
 * a second call releases nothing. Both are ordinary under async plugin cleanup,
 * and both used to charge memberships this call had already released.
 * @param {Set<string>} subscriptions
 * @returns {number} number of memberships released by THIS call
 */
export function accountClosedLogicalSubscriptions(subscriptions) {
	// A non-Set slot is unrecoverable corruption that the shape guards report on
	// their own paths. This one must not turn it into a THROW: the close path
	// calls this from a `finally`, so a raised TypeError would escape the close
	// callback entirely and abandon the rest of the connection's teardown -
	// releasing neither its capability counts nor its wire state. There is also
	// nothing here to release, so releasing nothing is the honest answer.
	if (!(subscriptions instanceof Set)) return 0;
	const state = registryState(subscriptions);
	if (state === REGISTRY_SETTLED) return 0;
	const count = subscriptions.size;
	// An entry of a WeakMap costs more than everything else here, and every
	// connection ends once. The set of a live connection notes it itself.
	if (state === undefined && typeof /** @type {any} */ (subscriptions).settle === 'function') /** @type {any} */ (subscriptions).settle();
	else subscriptionRegistryStates().set(subscriptions, REGISTRY_SETTLED);
	/** @type {any} */ (subscriptions)[EARLY_REQUESTS]?.clear();
	// Released per topic rather than as one summed delta, so the sink's
	// per-topic subscriber counts settle with the total. One cold call per
	// held membership, on the close path only. Run before removal listeners so
	// listeners observe settled accounting and cannot abort the release loop.
	if (state !== REGISTRY_UNACCOUNTED) {
		let remaining = count;
		for (const topic of subscriptions) {
			remaining--;
			accountSubscriptionDelta(-1, topic, remaining >= LEASE_SUB_CONTRIBUTION_CAP ? -1 : 0);
		}
	}
	const listeners = Object.hasOwn(subscriptions, REMOVAL_LISTENERS) ? subscriptions[REMOVAL_LISTENERS] : undefined;
	if (listeners instanceof Set) {
		subscriptions[REMOVAL_LISTENERS] = undefined;
		for (const listener of [...listeners]) {
			if (!listeners.has(listener)) continue;
			try { listener(null); } catch { /* listener failure must not abort close teardown or siblings */ }
		}
	}
	return count;
}

/**
 * Whether the subscribe hook is deciding the topic right now, for a waiting
 * subscribe or for {@link askHookAlone}. A join made meanwhile is the hook's,
 * which decides for the page.
 * @param {any} ud
 * @param {string} topic
 * @returns {boolean}
 */
function hookDecides(ud, topic) {
	return ud[WS_PENDING_SUBSCRIBES]?.has(topic) === true || ud[WS_SUBSCRIPTIONS]?.hookAsked?.(topic) === true;
}

/**
 * Run the subscribe hook for a topic no subscribe of the connection waits for.
 * Every other run of the hook stands between beginPendingSubscribe and its settle.
 * When the page leaves the topic while the hook runs, a join of the hook ends too.
 * @param {any} ws
 * @param {string} topic
 * @param {() => Promise<string | null>} ask
 * @returns {Promise<string | null>}
 */
export async function askHookAlone(ws, topic, ask) {
	let ud;
	try { ud = ws.getUserData(); } catch { /* closed: the hook answers without a connection */ }
	const subs = ud?.[WS_SUBSCRIPTIONS];
	if (!subs?.startHook) return ask();
	const held = subs.has(topic);
	subs.startHook(topic);
	try { return await ask(); }
	finally {
		subs.endHook(topic);
		if (held) endHookJoin(ws, ud, topic);
	}
}

/**
 * A socket joined a topic with `ws.subscribe()`. Every publish has to reach it,
 * and a codec publish cannot read who is on a native topic, so note the join.
 * @param {any} ws
 * @param {any} ud
 * @param {string} topic
 */
export function joinedDirectly(ws, ud, topic) {
	const subs = ud?.[WS_SUBSCRIPTIONS];
	if (!subs || subs.recording === topic) return;
	const byHook = hookDecides(ud, topic);
	// The page has the topic already, or server code does: a hook adds nothing.
	if (byHook ? receivesTopic(subs, topic) : subs.direct !== undefined && subs.joinedByServerCode(topic)) return;
	detachName(topic);
	if (!subs.addDirect(topic, byHook)) return;
	ud[WS_PLATFORM]?.[WS_COHORT_JOIN]?.(ws, ud, topic);
}

/**
 * A socket left a topic with `ws.unsubscribe()`, however it had joined: withdraw
 * what the adapter still holds for it, as `platform.unsubscribe` does. A call
 * for a topic the socket did not hold changes nothing, so it leaves a subscribe
 * that still waits for its hook alone. A close that waits for the send buffer
 * takes the socket off its topics but keeps them for the close hook.
 * @param {any} ws
 * @param {any} ud
 * @param {string} topic
 */
export function leftDirectly(ws, ud, topic) {
	const subs = ud[WS_SUBSCRIPTIONS];
	if (!subs || subs.recording === topic || !receivesTopic(subs, topic) || isClosePending(ws)) return;
	tombstonePendingSubscribe(ud, topic);
	forgetMembership(ws, ud, topic);
	releaseDerivedSubscriptions(ws, topic);
}

/**
 * Take a socket off a topic it joined with `ws.subscribe()` alone. No subscribe
 * hook ran for that join, so no unsubscribe hook runs either.
 * @param {any} ws
 * @param {any} subs
 * @param {string} topic
 * @returns {boolean} whether the socket was on it
 */
export function leaveDirect(ws, subs, topic) {
	if (!subs?.direct?.has(topic)) return false;
	try { return ws.unsubscribe(topic) !== false; } catch { return false; }
}

/**
 * End what a page holds of a topic. A join that server code made by itself with
 * `ws.subscribe()` is not the page's to end, so the socket stays on the topic.
 * @param {any} ws
 * @param {any} subs
 * @param {string} topic
 * @returns {boolean} whether the socket left the topic, which its cohorts follow
 */
export function leaveAsPage(ws, subs, topic) {
	const left = subs?.direct === undefined || !subs.joinedByServerCode(topic);
	if (left) unsubscribeRecorded(ws, subs, topic);
	if (subs) removeLogicalSubscription(subs, topic, !left);
	return left;
}

/**
 * Subscribe a socket the way the wire-level subscribe path does: the uWS
 * native call PLUS the connection's subscription registry and its exactly-once
 * accounting delta. A raw `ws.subscribe` receives the same messages, but it
 * counts toward no cap, grants nothing and is missing from the close hook, so
 * plugins establishing server-side membership (a snapshot handshake, a presence
 * join) must use this instead.
 *
 * Returns false when the socket is already closed (uWS throws on access) or
 * settled, when the connection's subscription registry is already at
 * `MAX_SUBSCRIPTIONS_PER_CONNECTION` for a new topic - the same cap the
 * wire-level and `platform.subscribe` paths enforce, so a plugin lane
 * (a snapshot handshake, a presence join) cannot grow a connection past
 * it - when the topic name is refused by the server topic validator, or when
 * the native subscribe returns false or throws. An already-present valid topic
 * stays idempotent: no growth, no refusal.
 *
 * @param {any} ws
 * @param {string} topic
 * @param {any} [platform] the one the join was given; without it, a membership
 *   under a plugin-owned prefix is the page's only if one of its subscribes for
 *   the topic is waiting for a hook
 * @returns {boolean}
 */
export function trackedSubscribe(ws, topic, platform) {
	return attemptTrackedSubscribe(ws, topic, platform).ok;
}

/**
 * The tracked subscribe attempt with its machine-readable refusal reason.
 * This is the same synchronous native, registry, accounting and cohort
 * operation behind {@link trackedSubscribe}, not a separate eligibility probe.
 * An already-held topic remains a successful, idempotent attempt.
 *
 * @param {any} ws
 * @param {string} topic
 * @param {any} [platform] the one the join was given; without it, a membership
 *   under a plugin-owned prefix is the page's only if one of its subscribes for
 *   the topic is waiting for a hook
 * @returns {{ ok: true } | { ok: false, reason: 'invalid-topic' | 'closed' | 'subscription-cap' | 'native-error' }}
 */
export function attemptTrackedSubscribe(ws, topic, platform) {
	detachName(topic);
	if (!isValidSubscriptionTopic(topic)) return { ok: false, reason: 'invalid-topic' };
	let ud;
	try { ud = ws.getUserData(); } catch { return { ok: false, reason: 'closed' }; }
	const subs = ud?.[WS_SUBSCRIPTIONS];
	if (isSettledSubscriptionRegistry(subs)) return { ok: false, reason: 'closed' };
	if (subs instanceof Set && exceedsSubscriptionCap({ held: subs.has(topic), size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
		return { ok: false, reason: reportsClosed(ws) ? 'closed' : 'subscription-cap' };
	}
	let subscribed;
	try { subscribed = subscribeRecorded(ws, subs, topic); } catch {
		return { ok: false, reason: reportsClosed(ws) ? 'closed' : 'native-error' };
	}
	if (subscribed === false) {
		return { ok: false, reason: reportsClosed(ws) ? 'closed' : 'native-error' };
	}
	try {
		if (subs instanceof Set) {
			// Without a platform the join is the page's only while the hook decides
			// the topic: no other time can that hook have made it.
			if (platform === undefined ? hookDecides(ud, topic) : joinsForPage(ws, platform, topic)) forgetEarlyWire(subs, topic);
			else confirmServerGrant(subs, topic);
			addLogicalSubscription(subs, topic);
		}
		// Join the shared fan-out cohort if the topic is already shared.
		ud?.[WS_PLATFORM]?.[WS_COHORT_JOIN]?.(ws, ud, topic);
	} catch { /* socket died between the calls; close cleanup owns the registry */ }
	return { ok: true };
}

/**
 * Unsubscribe counterpart of {@link trackedSubscribe}: native unsubscribe
 * plus registry removal.
 *
 * @param {any} ws
 * @param {string} topic
 * @returns {boolean} false when the socket was already closed
 */
export function trackedUnsubscribe(ws, topic) {
	let ok = true;
	// Tombstone any in-flight subscribe for this topic FIRST, exactly as
	// platform.unsubscribe does. A plugin leave / evict path is a revocation
	// too: a subscribe still parked in its authorization await would otherwise
	// land afterwards and re-install the membership this call just removed,
	// leaving the socket subscribed to a topic it was evicted from. A no-op
	// (returning false) when nothing is in flight, which is the ordinary case.
	let ud;
	try {
		ud = ws.getUserData();
		tombstonePendingSubscribe(ud, topic);
	} catch { /* socket already closed - nothing in flight to cancel */ }
	try { unsubscribeRecorded(ws, ud?.[WS_SUBSCRIPTIONS], topic); } catch { ok = false; }
	try { forgetMembership(ws, ud, topic); }
	catch { /* socket died; close cleanup owns the registry */ }
	return ok;
}

/**
 * Create the records of the shared ids a connection holds. This comes before an
 * id is acquired: one the connection has no record of would never be released.
 * @param {any} ud
 * @returns {boolean} false on user data the application froze: that connection reads JSON
 */
export function openSharedRecords(ud) {
	return (ud[WS_ANNOUNCED_SHARED_IDS] !== undefined || Reflect.set(ud, WS_ANNOUNCED_SHARED_IDS, new Map()))
		&& (ud[WS_SHARED_COHORTS] !== undefined || Reflect.set(ud, WS_SHARED_COHORTS, new Set()));
}

/** What a topic leaves behind once its native membership is gone. @param {any} ws @param {any} ud @param {string} topic */
function forgetMembership(ws, ud, topic) {
	const subs = ud[WS_SUBSCRIPTIONS];
	if (subs instanceof Set) removeLogicalSubscription(subs, topic);
	// Withdraw WRITE access with read access, as platform.unsubscribe does.
	// The client-driven `game` lane carries no topic and publishes to
	// whatever binding it holds, so a plugin evict that took the
	// subscription away otherwise left the sender still bound to the room
	// and still publishing into it - silently, to everyone who remained.
	if (ud[WS_PUBLISH_GRANT] === topic) ud[WS_PUBLISH_GRANT] = undefined;
	// Leave the shared fan-out cohort (drop both cohort subs + release the wire-id
	// ref) if the topic is shared, so the socket stops receiving cohort publishes.
	ud[WS_PLATFORM]?.[WS_COHORT_LEAVE]?.(ws, ud, topic);
}

/**
 * Whether a socket is pending-close or reports itself closed. The close guard
 * marks its blocked subscribe so duplicated runtime bundles recognize it. Every
 * surface that can close throws from getBufferedAmount once it has, while
 * getUserData keeps answering; a surface without the method never reports a close.
 * @param {any} ws
 * @returns {boolean}
 */
export function reportsClosed(ws) {
	if (!ws) return false;
	try {
		if (isClosePending(ws) || ws.subscribe?.[CLOSE_PENDING_SUBSCRIBE] === true) return true;
		if (typeof ws.getBufferedAmount !== 'function') return false;
		ws.getBufferedAmount();
		return false;
	} catch {
		return true;
	}
}

/**
 * Run a subscribe that must wait before it lands - an authorization check, a
 * shared-store install, the membership itself - inside the runtime's
 * pending-subscribe lane, so an unsubscribe that arrives during the wait
 * cancels it. `land` does all of it and answers whether the subscribe is
 * granted. It receives `cancelled()`, which reports whether a
 * {@link trackedUnsubscribe}, a `platform.unsubscribe` or a client unsubscribe
 * for the same topic has landed since the lane opened, and `install()`, which
 * subscribes the socket through {@link trackedSubscribe} only while the attempt
 * is not cancelled, in one synchronous step - returning false when cancelled,
 * when the socket is closed or settled, at the subscription cap, or when the
 * topic name is refused by the server topic validator - so a cancelled attempt
 * never installs, and a cancellation after the install removes the membership
 * itself. `live` comes back false for a cancelled attempt, or when the
 * socket's surface reports it closed.
 *
 * The landing is judged like every other lane's: a denial, or a revoked
 * landing, unwinds a membership no live authority backs. The pending entry is
 * opened and closed here, so no caller can leak it or close it twice; a
 * throwing `land` counts as a denial and the throw propagates. A socket that
 * already reports itself closed, or a connection at its pending-subscribe
 * cap, does not run `land` and answers `{ allowed: false, live: false }`.
 *
 * With `inHook` the call can come from the subscribe hook that decides the topic which
 * `topic` is derived from (`__cursor:room` for `room`). What it opens goes with that
 * subscribe. `withdrawn` comes back true when that subscribe has been revoked: there is
 * nothing to open then and nobody to tell, because the adapter refuses it itself.
 *
 * With `runsHook`, `land` asks the subscribe hook for the topic with
 * `platform.checkSubscribe` and without `requireGrant`, so the hook does everything it
 * does for a subscribe. When the topic is unsubscribed meanwhile, the unsubscribe hook
 * undoes that.
 *
 * @param {any} ws
 * @param {string} topic
 * @param {(lane: { cancelled(): boolean, install(): boolean }) => boolean | Promise<boolean>} land
 * @param {{ inHook?: boolean, runsHook?: boolean }} [options]
 * @returns {Promise<{ allowed: boolean, live: boolean, withdrawn?: boolean }>}
 */
export async function pendingSubscribe(ws, topic, land, { inHook, runsHook } = {}) {
	if (typeof topic !== 'string' || topic.length === 0) throw new TypeError('pendingSubscribe: topic must be a non-empty string');
	if (typeof land !== 'function') throw new TypeError('pendingSubscribe: land must be a function answering whether the subscribe is granted');
	let ud;
	try { ud = ws.getUserData(); } catch { return { allowed: false, live: false }; }
	if (reportsClosed(ws) || isSettledSubscriptionRegistry(ud[WS_SUBSCRIPTIONS])) return { allowed: false, live: false };
	if (exceedsPendingSubscribeCap({ pending: pendingSubscribeTotal(ud), max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) return { allowed: false, live: false };
	const subs = ud[WS_SUBSCRIPTIONS];
	const opening = inHook ? hookOpening(ws, ud, topic) : null;
	if (openingRevoked(opening)) return { allowed: false, live: false, withdrawn: opening.certain };
	const token = beginPendingCheck(ud, topic);
	const hookToken = runsHook ? beginPendingSubscribe(ud, topic, subs instanceof Set && subs.has(topic)) : 0;
	let open = true;
	const cancelled = () => !open || isPendingSubscribeCancelled(ud, topic, token) || openingRevoked(opening) ||
		isSettledSubscriptionRegistry(subs) || reportsClosed(ws);
	const lane = Object.freeze({
		cancelled,
		install: () => !cancelled() && trackedSubscribe(ws, topic)
	});
	let answer;
	try {
		answer = await land(lane);
		if (typeof answer !== 'boolean') {
			throw new TypeError(`pendingSubscribe: land must answer true or false, got ${answer === null ? 'null' : typeof answer}`);
		}
	} catch (err) {
		open = false;
		if (runsHook) endAskedHook(ws, ud, topic, hookToken);
		closeEnrolment(ws, ud, topic, token, false, false);
		throw err;
	}
	if (runsHook) endAskedHook(ws, ud, topic, hookToken);
	// A new admission can already own this topic. Settle its membership using
	// the shared provenance, but report whether this specific attempt survived.
	const withdrawn = openingRevoked(opening);
	const revoked = withdrawn || isPendingSubscribeCancelled(ud, topic, token);
	open = false;
	const held = closeEnrolment(ws, ud, topic, token, answer, true);
	const live = held && !revoked && !isSettledSubscriptionRegistry(subs) && !reportsClosed(ws);
	if (live && opening === null) keepTap(ud, topic);
	return withdrawn ? { allowed: answer, live, withdrawn: opening.certain } : { allowed: answer, live };
}

/**
 * Remove admitted membership without cancelling independent subscribe awaits.
 * Framework rollback owns its application cleanup and does not run the app's
 * unsubscribe hook. Explicit revocation still uses trackedUnsubscribe or
 * platform.unsubscribe, which advance the pending attempt's epoch.
 * @param {any} ws
 * @param {string} topic
 * @returns {boolean} whether any membership or publish grant was removed
 */
export function releaseSubscription(ws, topic) {
	let ud;
	try { ud = ws.getUserData(); } catch { return false; }
	const subs = ud[WS_SUBSCRIPTIONS];
	if (!(subs instanceof Set) || isSettledSubscriptionRegistry(subs)) return false;
	let removed = releaseMembership(ws, ud, topic);
	for (const prefix of _derivedTopicPrefixes) {
		if (topic.startsWith(prefix)) continue;
		if (releaseMembership(ws, ud, prefix + topic)) removed = true;
	}
	return removed;
}

/**
 * Subscribe a member of a plugin to its tap. The client may have a subscribe of
 * its own for the tap waiting for a hook: when that is refused, the member keeps
 * the tap. Undo it with {@link releaseMemberTap}.
 * @param {any} ws
 * @param {string} tap
 * @returns {boolean}
 */
export function subscribeMemberTap(ws, tap) {
	if (!trackedSubscribe(ws, tap)) return false;
	const waiting = ws.getUserData()[WS_PENDING_SUBSCRIBES]?.get(tap);
	if (waiting) waiting.granted = true;
	return true;
}

/**
 * Take the tap from a former member. Unlike {@link trackedUnsubscribe} it is no
 * revocation: a subscribe of the client's own that still waits can land.
 * @param {any} ws
 * @param {string} tap
 */
export function releaseMemberTap(ws, tap) {
	try { releaseMembership(ws, ws.getUserData(), tap); } catch { /* socket closed */ }
}

/** @param {any} ws @param {any} ud @param {string} topic */
function releaseMembership(ws, ud, topic) {
	// Withdraw completed authority without changing the epoch that an
	// independently pending authorization must present when it lands.
	const pending = ud[WS_PENDING_SUBSCRIBES]?.get(topic);
	if (pending) pending.granted = false;
	const release = ud[WS_PLATFORM]?.[WS_RELEASE_MEMBERSHIP];
	let removed;
	if (typeof release === 'function') {
		removed = release(ws, ud, topic);
		if (removed === null) return false;
	} else {
		try { unsubscribeRecorded(ws, ud[WS_SUBSCRIPTIONS], topic); } catch { return false; }
		removed = removeLogicalSubscription(ud[WS_SUBSCRIPTIONS], topic);
	}
	if (ud[WS_PUBLISH_GRANT] === topic) {
		ud[WS_PUBLISH_GRANT] = undefined;
		removed = true;
	}
	ud[WS_PLATFORM]?.[WS_COHORT_LEAVE]?.(ws, ud, topic);
	return removed;
}

/**
 * Topic prefixes under which a plugin establishes a DERIVED subscription on a
 * connection's behalf: presence's `__presence:<topic>` roster tap and cursor's
 * `__cursor:<topic>` position tap.
 *
 * Revoking a topic has to release these too. Both plugins deliberately keep the
 * tap alive across a participant leave (an observer's roster would otherwise
 * freeze) and release it only on socket close, so a `platform.unsubscribe` for
 * a kick, ban or lease expiry removed the grant while the client kept receiving
 * the full roster and every peer's cursor position on the tap channel - and
 * kept publishing, since the cursor lane authorizes a publish by asking whether
 * the socket is subscribed to the tap. That is precisely the access the
 * revocation was meant to withdraw.
 *
 * A prefix registry rather than a callback registry: prefixes are idempotent to
 * register and hold no reference to a tracker instance, so repeated plugin
 * construction (every test that builds one) cannot accumulate stale closures.
 * The plugins cannot be imported from here - they import the runtime - so each
 * registers its own prefix.
 *
 * Held on `globalThis` under a `Symbol.for` key rather than in a module-level
 * binding, because the bundler can and does give the plugin package and the
 * runtime SEPARATE instances of this module. With a plain module binding the
 * plugin registered its prefix into one Set while platform.unsubscribe read a
 * different, empty one - so the release silently did nothing in a real build
 * while passing in-process. Same reason the WS_* slot keys below are
 * `Symbol.for` rather than local symbols.
 *
 * @type {Set<string>}
 */
const DERIVED_PREFIXES_KEY = Symbol.for('adapter-uws.derived-topic-prefixes');
const _derivedTopicPrefixes = globalThis[DERIVED_PREFIXES_KEY] ?? defineGlobalSet(DERIVED_PREFIXES_KEY);

/**
 * Topic prefixes a PLUGIN owns and decides for itself.
 *
 * The server-grant gate refuses any topic the server did not pre-authorize,
 * which is right for application topics and wrong for a plugin's own channel: a
 * group is joined by the client subscribing to `__group:<name>`, and the only
 * thing that ever authorizes that is the group's own subscribe hook - which the
 * gate would refuse before ever running. Marking that hook a side effect (so it
 * stops disarming the gate for every OTHER topic) therefore left the group
 * permanently unjoinable, trading a security hole for a broken plugin.
 *
 * Declaring the prefix says: the gate does not decide this one, the plugin's
 * hook does. That is not a hole - the hook still runs and its `false` still
 * refuses (a full or closed group is still refused) - it is the plugin taking
 * responsibility for its own namespace, scoped to that namespace instead of to
 * the whole connection. The system-topic guard consults the same registry, so
 * a registered namespace can reach its hook without the broad
 * `allowSystemTopicSubscribe` opt-out. That is safe because both the subscribe
 * landing and recover lane require the hook to have established tracked
 * membership; an unhandled topic under the prefix is still refused.
 *
 * Same globalThis + `Symbol.for` storage as the derived prefixes above, for the
 * same bundler-duplication reason.
 *
 * @type {Set<string>}
 */
const OWNED_PREFIXES_KEY = Symbol.for('adapter-uws.plugin-owned-topic-prefixes');
const _pluginOwnedPrefixes = globalThis[OWNED_PREFIXES_KEY] ?? defineGlobalSet(OWNED_PREFIXES_KEY);

/**
 * Longest a plugin-owned prefix may be, and the shortest namespace that counts.
 *
 * `__x:` is the minimum: two underscores, at least one namespace character, and
 * the `:` terminator.
 */
const MIN_OWNED_PREFIX_LENGTH = 4;
const MAX_OWNED_PREFIX_LENGTH = 64;

/**
 * Declare that topics under `prefix` are decided by a plugin's own subscribe
 * hook rather than by the server-grant gate. Idempotent.
 *
 * VALIDATED, because this is a scoped deferral in both wire gates and an
 * unenforced comment is not a control. A prefix must be `__`-namespaced and
 * `:`-terminated, which confines it to the reserved system-topic namespace
 * and stops it from swallowing more than its own: `''` and `'__'` would have
 * made every internal topic plugin-owned, and an ordinary prefix like `'room:'`
 * would have handed the exemption to a whole class of APP topics - a client
 * refused by the gate still landing on the roster of a private room, holding a
 * live observer tap, because a plugin claimed the namespace.
 *
 * Throws rather than returning false: a plugin calls this at import time with a
 * literal, so a bad prefix is a programming error that must be loud, not a
 * silently inert registration that leaves the plugin believing it is exempt.
 *
 * THE CONTRACT a registering plugin must keep: its subscribe hook has to
 * SUBSCRIBE the socket (via `trackedSubscribe`) for the topics it admits. The
 * exemption only stands the pre-gate aside so the hook can run; the landing
 * re-check then re-tests real membership, and a hook that authorized without
 * subscribing is refused there. That re-check deliberately carries NO
 * plugin-owned allowance of its own - it requires membership in every posture.
 * The recover lane makes the same check before serving history, and the
 * observer/resume gates carry no namespace deferral at all. Refusing a hook
 * that does not subscribe is the safe end of that trade.
 *
 * @param {string} prefix
 * @returns {void}
 */
export function registerPluginOwnedPrefix(prefix) {
	if (typeof prefix !== 'string') {
		throw new TypeError(`registerPluginOwnedPrefix: prefix must be a string, got ${typeof prefix}`);
	}
	if (prefix.length < MIN_OWNED_PREFIX_LENGTH || prefix.length > MAX_OWNED_PREFIX_LENGTH) {
		throw new Error(
			`registerPluginOwnedPrefix: "${prefix}" must be ${MIN_OWNED_PREFIX_LENGTH}-${MAX_OWNED_PREFIX_LENGTH} characters`
		);
	}
	if (!prefix.startsWith('__') || !prefix.endsWith(':')) {
		throw new Error(
			`registerPluginOwnedPrefix: "${prefix}" must start with "__" and end with ":" - ` +
			'the exemption is only safe inside the system-topic namespace the wire gate already refuses'
		);
	}
	// The namespace between `__` and `:` carries the plugin's name, so it must
	// be a plain identifier. Anything else is either a second namespace or an
	// attempt to widen the claim.
	const namespace = prefix.slice(2, -1);
	if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(namespace)) {
		throw new Error(
			`registerPluginOwnedPrefix: "${prefix}" namespace must match [A-Za-z][A-Za-z0-9_-]*`
		);
	}
	// No overlap check is needed, and that is a property of the format rather
	// than an omission: every accepted prefix is `__<namespace>:` where the
	// namespace itself contains no `:`, so two DISTINCT valid prefixes can never
	// be prefixes of one another - `__gro:` and `__group:` diverge at the
	// terminator. One plugin therefore cannot claim another's topics without
	// registering its exact string, which is the idempotent case.
	_pluginOwnedPrefixes.add(prefix);
}

/**
 * Whether `topic` belongs to a plugin that decides its own subscribes.
 *
 * @param {string} topic
 * @returns {boolean}
 */
export function isPluginOwnedTopic(topic) {
	if (_pluginOwnedPrefixes.size === 0 || typeof topic !== 'string') return false;
	for (const prefix of _pluginOwnedPrefixes) {
		if (topic.startsWith(prefix)) return true;
	}
	return false;
}

/**
 * Process-wide registry of library-owned prefix subscribe gates.
 *
 * A library that namespaces wire topics (for example `@t/<tenant>/<topic>`)
 * registers a guard here once at setup so its prefix gate runs BEFORE the
 * application's `subscribe` / `subscribeBatch` hook on every subscribe lane
 * across production, testing and Vite dev - without requiring the application
 * to export wrapper hooks. The guard may deny (fail-closed) or allow and
 * optionally rewrite the topic handed to the application hook to its logical
 * topic while the wire subscription stays bound to the original wire topic.
 *
 * Stored on `globalThis` under a `Symbol.for` key so a library bundle carrying
 * its own copy of this module addresses the same Map as the runtime.
 *
 * @type {Map<string, Function>}
 */
const PREFIX_SUBSCRIBE_GATES_KEY = Symbol.for('adapter-uws.prefix-subscribe-gates');
const _prefixSubscribeGates = globalThis[PREFIX_SUBSCRIBE_GATES_KEY] ?? defineGlobalMap(PREFIX_SUBSCRIBE_GATES_KEY);

const MIN_AT_PREFIX_LENGTH = 3;

/**
 * Validate a library-claimed subscribe-gate prefix.
 *
 * Confined strictly to two reserved, non-overlapping namespaces:
 * - `@<namespace>/` (3-64 chars, e.g. `@t/`): library wire namespaces
 * - `__<namespace>:` (4-64 chars, e.g. `__group:`): system-topic namespaces
 *   (still subject to the system-topic guard unless also registered via
 *   {@link registerPluginOwnedPrefix} or `allowSystemTopicSubscribe`)
 *
 * Neither delimiter (`/` or `:`) is legal inside `<namespace>`, so two distinct
 * valid prefixes can never be prefixes of one another.
 *
 * @param {unknown} prefix
 */
function validatePrefixSubscribeGatePrefix(prefix) {
	if (typeof prefix !== 'string') {
		throw new TypeError(`registerPrefixSubscribeGate: prefix must be a string, got ${typeof prefix}`);
	}
	if (prefix.length > MAX_OWNED_PREFIX_LENGTH) {
		throw new Error(
			`registerPrefixSubscribeGate: "${prefix}" must be at most ${MAX_OWNED_PREFIX_LENGTH} characters`
		);
	}
	if (prefix.startsWith('@') && prefix.endsWith('/')) {
		if (prefix.length < MIN_AT_PREFIX_LENGTH) {
			throw new Error(
				`registerPrefixSubscribeGate: "${prefix}" must be ${MIN_AT_PREFIX_LENGTH}-${MAX_OWNED_PREFIX_LENGTH} characters`
			);
		}
		const namespace = prefix.slice(1, -1);
		if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(namespace)) {
			throw new Error(
				`registerPrefixSubscribeGate: "${prefix}" namespace must match [A-Za-z][A-Za-z0-9_-]*`
			);
		}
		return;
	}
	if (prefix.startsWith('__') && prefix.endsWith(':')) {
		if (prefix.length < MIN_OWNED_PREFIX_LENGTH) {
			throw new Error(
				`registerPrefixSubscribeGate: "${prefix}" must be ${MIN_OWNED_PREFIX_LENGTH}-${MAX_OWNED_PREFIX_LENGTH} characters`
			);
		}
		const namespace = prefix.slice(2, -1);
		if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(namespace)) {
			throw new Error(
				`registerPrefixSubscribeGate: "${prefix}" namespace must match [A-Za-z][A-Za-z0-9_-]*`
			);
		}
		return;
	}
	throw new Error(
		`registerPrefixSubscribeGate: "${prefix}" must have the form "@<namespace>/" or "__<namespace>:"`
	);
}

/**
 * Register a process-wide subscribe guard for a library-owned topic prefix.
 * Runs BEFORE the application's `subscribe` / `subscribeBatch` hook on every
 * subscribe path (wire `subscribe`, wire `subscribe-batch`, `platform.subscribe`,
 * and `platform.checkSubscribe`), and arms ungranted observer and standalone
 * resume checks for matching topics even on servers without an app subscribe hook.
 *
 * Does NOT bypass `authorizeWireSubscribe`, does NOT widen unclaimed `@`-prefixed
 * topics, and does NOT disarm the system-topic guard for `__name:` prefixes.
 *
 * Idempotent when re-registered with the identical `(prefix, guard)` pair;
 * throws on a conflicting guard for an already-claimed or overlapping prefix.
 *
 * @param {string} prefix
 * @param {(ws: any, topic: string, ctx: { platform: any, wireTopic: string, prefix: string, lane: 'wire' | 'wire-batch' | 'platform' | 'check' | 'observer' }) => any} guard
 * @returns {void}
 */
export function registerPrefixSubscribeGate(prefix, guard) {
	validatePrefixSubscribeGatePrefix(prefix);
	if (typeof guard !== 'function') {
		throw new TypeError(`registerPrefixSubscribeGate: guard must be a function, got ${typeof guard}`);
	}
	const existing = _prefixSubscribeGates.get(prefix);
	if (existing !== undefined) {
		if (existing === guard) return;
		throw new Error(`registerPrefixSubscribeGate: prefix "${prefix}" already has a different subscribe gate registered`);
	}
	for (const claimed of _prefixSubscribeGates.keys()) {
		if (prefix.startsWith(claimed) || claimed.startsWith(prefix)) {
			throw new Error(`registerPrefixSubscribeGate: prefix "${prefix}" overlaps existing prefix "${claimed}"`);
		}
	}
	_prefixSubscribeGates.set(prefix, guard);
}

/**
 * Whether `prefix` has a registered prefix subscribe gate (and, when `guard`
 * is supplied, whether that exact function is the installed guard).
 *
 * @param {string} prefix
 * @param {Function} [guard]
 * @returns {boolean}
 */
export function hasPrefixSubscribeGate(prefix, guard) {
	if (typeof prefix !== 'string' || prefix.length === 0) return false;
	const existing = _prefixSubscribeGates.get(prefix);
	if (existing === undefined) return false;
	return guard === undefined ? true : existing === guard;
}

/**
 * Snapshot of every registered subscribe-gate prefix, sorted and frozen.
 * Never exposes the guard callbacks themselves.
 *
 * @returns {readonly string[]}
 */
export function getPrefixSubscribeGates() {
	return Object.freeze([..._prefixSubscribeGates.keys()].sort());
}

/**
 * Whether any prefix subscribe gate is registered in this process.
 * Zero-cost fast-path guard for subscribe-batch.
 * @returns {boolean}
 */
export function hasAnyPrefixSubscribeGate() {
	return _prefixSubscribeGates.size > 0;
}

/**
 * Whether `topic` is governed by a registered prefix subscribe gate.
 *
 * @param {string} topic
 * @returns {boolean}
 */
export function hasMatchingPrefixSubscribeGate(topic) {
	if (_prefixSubscribeGates.size === 0 || typeof topic !== 'string') return false;
	for (const prefix of _prefixSubscribeGates.keys()) {
		if (topic.startsWith(prefix)) return true;
	}
	return false;
}

/**
 * Look up the matching prefix subscribe gate for `topic`, if any.
 *
 * @param {string} topic
 * @returns {{ prefix: string, guard: Function } | null}
 */
export function matchPrefixSubscribeGate(topic) {
	if (_prefixSubscribeGates.size === 0 || typeof topic !== 'string') return null;
	for (const [prefix, guard] of _prefixSubscribeGates) {
		if (topic.startsWith(prefix)) return { prefix, guard };
	}
	return null;
}

/**
 * Validate a logical topic rewritten by a prefix subscribe gate. A rewrite
 * back to the original `wireTopic` is unchanged; any other topic must satisfy
 * the surface's wire-topic alphabet and may NEVER smuggle into internal/plugin
 * `__` namespaces or chain into another registered prefix subscribe gate.
 *
 * @param {unknown} rewritten
 * @param {string} wireTopic
 * @param {boolean} allowNonAscii
 * @returns {rewritten is string}
 */
function isValidRewrittenTopic(rewritten, wireTopic, allowNonAscii) {
	if (typeof rewritten !== 'string') return false;
	if (rewritten === wireTopic) return true;
	if (!isValidWireTopic(rewritten, allowNonAscii)) return false;
	if (rewritten.charCodeAt(0) === 95 && rewritten.charCodeAt(1) === 95) return false;
	if (hasMatchingPrefixSubscribeGate(rewritten)) return false;
	return true;
}

/**
 * Run the matching prefix subscribe gate (if any) for `wireTopic` before the
 * application's subscribe hook. Fail-closed on throw, rejection, `false`,
 * `null`, `undefined`, or any unrecognized or invalid return value.
 *
 * Returns `{ denial: null, topic }` when allowed (`topic` is either the
 * original `wireTopic` or the guard's validated rewritten logical topic to pass
 * to the app hook while keeping wire membership on `wireTopic`), or
 * `{ denial: string, topic: wireTopic }` when denied.
 *
 * @param {any} ws
 * @param {string} wireTopic
 * @param {'wire' | 'wire-batch' | 'platform' | 'check' | 'observer'} [lane]
 * @param {(err: unknown) => void} [onError]
 * @param {boolean} [allowNonAscii]
 * @returns {Promise<{ denial: string | null, topic: string }>}
 */
export async function runPrefixSubscribeGate(ws, wireTopic, lane = 'wire', onError, allowNonAscii = true) {
	const match = matchPrefixSubscribeGate(wireTopic);
	if (match === null) return { denial: null, topic: wireTopic };
	let platform;
	try { platform = ws?.getUserData?.()?.[WS_PLATFORM]; } catch { platform = undefined; }
	try {
		const verdict = await match.guard(ws, wireTopic, {
			platform,
			wireTopic,
			prefix: match.prefix,
			lane
		});
		if (verdict === true) return { denial: null, topic: wireTopic };
		if (verdict === false) return { denial: 'FORBIDDEN', topic: wireTopic };
		if (typeof verdict === 'string') {
			if (isValidRewrittenTopic(verdict, wireTopic, allowNonAscii)) return { denial: null, topic: verdict };
			return { denial: 'FORBIDDEN', topic: wireTopic };
		}
		if (verdict !== null && typeof verdict === 'object') {
			const allow = verdict.allow;
			if (allow === true) {
				const rewritten = verdict.topic;
				if (rewritten === undefined) return { denial: null, topic: wireTopic };
				if (isValidRewrittenTopic(rewritten, wireTopic, allowNonAscii)) {
					return { denial: null, topic: rewritten };
				}
				return { denial: 'FORBIDDEN', topic: wireTopic };
			}
			if (allow === false) {
				const reason = verdict.reason;
				return {
					denial: typeof reason === 'string' && reason.length > 0 ? reason : 'FORBIDDEN',
					topic: wireTopic
				};
			}
		}
		return { denial: 'FORBIDDEN', topic: wireTopic };
	} catch (err) {
		if (typeof onError === 'function') {
			try { onError(err); } catch { /* reporting must not escape */ }
		}
		return { denial: 'INTERNAL_ERROR', topic: wireTopic };
	}
}

/**
 * Declare that `prefix` + a topic name is a derived subscription which must be
 * released when that topic is revoked. Idempotent.
 *
 * @param {string} prefix
 * @returns {void}
 */
export function registerDerivedTopicPrefix(prefix) {
	if (typeof prefix === 'string' && prefix.length > 0) _derivedTopicPrefixes.add(prefix);
}

/**
 * Drop every derived subscription this connection holds for `topic`. No-op when
 * no plugin registered a prefix, which is the default deployment.
 *
 * @param {any} ws
 * @param {string} topic
 * @param {boolean} [page] the page leaves. While server code keeps the topic with `ws.subscribe()`,
 *   the derived topics it joined that way stay as well
 * @returns {void}
 */
export function releaseDerivedSubscriptions(ws, topic, page = false) {
	if (_derivedTopicPrefixes.size === 0) return;
	const ud = page ? ws.getUserData() : undefined;
	const subs = ud?.[WS_SUBSCRIPTIONS];
	const kept = subs?.joinedByServerCode(topic) ? subs : undefined;
	for (const prefix of _derivedTopicPrefixes) {
		// Skip a topic that IS the derived one, so revoking `__cursor:room`
		// directly cannot recurse into `__cursor:__cursor:room`.
		if (topic.startsWith(prefix)) continue;
		const tap = prefix + topic;
		if (kept?.joinedByServerCode(tap)) {
			tombstonePendingSubscribe(ud, tap);
			removeLogicalSubscription(kept, tap, true);
		} else trackedUnsubscribe(ws, tap);
	}
}

const HOOK_RUNS_KEY = Symbol.for('adapter-uws.subscribe-hook-runs');

/**
 * A subscribe whose hook runs around the code: its pending entry and its number.
 * `certain` is false when that is only assumed.
 * @typedef {{ entry: any, token: number, certain: boolean }} HookedSubscribe
 */

/**
 * The run of a subscribe hook around the running code. A derived topic that the
 * hook opens for the topic it decides goes with that subscribe, and one that other
 * code opens does not: server code that takes a player out of a room and lets him
 * watch its cursors a moment later means to. `storage` is null, and a hook runs
 * without it, until {@link hookOpening} has a reason to tell the two apart.
 * A run names the connection by its Map of pending subscribes, so that what a hook
 * leaves behind, such as a database connection, does not keep a visitor's user data.
 * @type {{ storage: AsyncLocalStorage<{ pending: Map<string, any>, subscribes: Map<string, HookedSubscribe> }> | null }}
 */
export const hookRuns = globalThis[HOOK_RUNS_KEY] ?? defineHookRuns();

function defineHookRuns() {
	const runs = { storage: null };
	defineSlot(globalThis, HOOK_RUNS_KEY, runs);
	return runs;
}

/**
 * Call a subscribe hook inside {@link hookRuns}. It is given the parts of the call: a
 * closure would cost every subscribe an allocation, also those that nobody follows.
 * @param {any} receiver
 * @param {Function} hook
 * @param {any} ws
 * @param {string | string[]} asked - the topic or the topics, as the hook sees them
 * @param {{ wireTopic?: string, wireTopics?: string[] }} ctx - with the names under which
 * their subscribes wait
 * @returns {any}
 */
export function followHook(receiver, hook, ws, asked, ctx) {
	const pending = ws.getUserData()[WS_PENDING_SUBSCRIBES];
	// A check that server code makes, on a connection that has subscribed nothing yet.
	if (pending === undefined) return hook.call(receiver, ws, asked, ctx);
	const [topics, wireTopics] = typeof asked === 'string' ? [[asked], [ctx.wireTopic]] : [asked, ctx.wireTopics ?? asked];
	const outer = hookRuns.storage.getStore();
	const subscribes = new Map(outer?.pending === pending ? outer.subscribes : undefined);
	for (let i = 0; i < topics.length; i++) {
		const entry = pending.get(wireTopics[i]);
		// A hook that a check runs inside another run of it decides nothing new.
		if (entry === undefined || subscribes.has(topics[i])) continue;
		const subscribe = { entry, token: entry.newest, certain: true };
		subscribes.set(topics[i], subscribe).set(wireTopics[i], subscribe);
	}
	return hookRuns.storage.run({ pending, subscribes }, () => hook.call(receiver, ws, asked, ctx));
}

/**
 * The subscribe whose hook is opening the derived topic `tap` at the moment, or null.
 * An undo of that subscribe closes the tap again, unless other code keeps it. Called
 * for server code only. The first call that comes while a subscribe of the connection
 * waits, and so can come from its hook, has the runs of all hooks followed from then on.
 * @param {any} ws
 * @param {any} ud
 * @param {string} tap
 * @returns {HookedSubscribe | null}
 */
function hookOpening(ws, ud, tap) {
	if (pendingSubscribeTotal(ud) > 0) hookRuns.storage ??= new AsyncLocalStorage();
	const pending = ud[WS_PENDING_SUBSCRIBES];
	if (hookRuns.storage === null || pending === undefined) return null;
	const run = hookRuns.storage.getStore();
	for (const prefix of _derivedTopicPrefixes) {
		if (!tap.startsWith(prefix)) continue;
		const topic = tap.slice(prefix.length);
		let opening = run?.pending === pending ? run.subscribes.get(topic) : undefined;
		if (opening === undefined) {
			// A hook that began before runs were followed can be any of those in flight.
			// Taken for the newest, it gets the tap unless all of them are revoked, and
			// the undo takes the tap again if none of them is admitted. Once the topic is
			// granted, the tap does not depend on any of them.
			const entry = pending.get(topic);
			if (entry === undefined || entry.followed || !entry.hooks || entry.granted) continue;
			opening = { entry, token: entry.newest, certain: false };
		}
		if (!opening.entry.granted && !ud[WS_SUBSCRIPTIONS]?.has(tap)) (opening.entry.taps ??= new Map()).set(tap, ws);
		return opening;
	}
	return null;
}

/** @param {HookedSubscribe | null} opening */
function openingRevoked(opening) {
	return opening !== null && isRevoked(opening.entry, opening.token);
}

/** Other code than the hook of its topic has opened `tap`, so no undo takes it. @param {any} ud @param {string} tap */
function keepTap(ud, tap) {
	if (hookRuns.storage === null) return;
	for (const prefix of _derivedTopicPrefixes) {
		if (tap.startsWith(prefix)) ud[WS_PENDING_SUBSCRIBES]?.get(tap.slice(prefix.length))?.taps?.delete(tap);
	}
}

/**
 * Marks a `subscribe` / `subscribeBatch` hook as a SIDE EFFECT rather than an
 * authorization decision.
 *
 * The server-grant gate steps aside whenever the app exports a subscribe hook,
 * on the documented reasoning that an app which took over the topic decision
 * owns it. A PLUGIN hook is not that. Presence's subscribe joins a roster and
 * returns undefined on every path, so it never denies anything - yet exporting
 * it, which is the documented wiring (`export const { subscribe, ... } =
 * presence.hooks`), satisfied the same test and disarmed the very gate the
 * plugin's own observer lane relies on. The result was that arming the gate and
 * following the presence README gave no enforcement at all.
 *
 * A marked hook still RUNS, exactly as before; it just does not count as the app
 * taking over authorization. An app that WRAPS a plugin hook in its own function
 * is deliberately not marked - the wrapper is app code that may decide, so the
 * gate steps aside as documented.
 */
export const WS_HOOK_SIDE_EFFECT_ONLY = Symbol.for('adapter-uws.hook.side-effect-only');
const WS_HOOK_OBSERVER_CHECK = Symbol.for('adapter-uws.hook.observer-check');

/**
 * Whether `fn` is a hook that can make an authorization DECISION, as opposed to
 * a plugin side effect that merely observes the subscribe.
 *
 * @param {unknown} fn
 * @returns {boolean}
 */
export function isAuthorizationHook(fn) {
	return typeof fn === 'function' && /** @type {any} */ (fn)[WS_HOOK_SIDE_EFFECT_ONLY] !== true;
}

/** Does an exported hook need confirmed membership before an observer check? */
export function requiresObserverMembership(...hooks) {
	return hooks.some((fn) => typeof fn === 'function' &&
		(isAuthorizationHook(fn) || fn[WS_HOOK_OBSERVER_CHECK] !== true));
}

/**
 * Mark every named hook on `hooks` as a side effect rather than a decision.
 * Used by the plugins on their own exported subscribe hooks.
 *
 * @param {Record<string, any>} hooks
 * @param {string[]} names
 * @param {{ observerCheck?: boolean }} [options]
 * @returns {Record<string, any>} the same object, for chaining
 */
export function markSideEffectHooks(hooks, names, options) {
	for (const name of names) {
		const hook = hooks?.[name];
		if (typeof hook !== 'function') continue;
		defineSlot(hook, WS_HOOK_SIDE_EFFECT_ONLY, true);
		if (options?.observerCheck === true) defineSlot(hook, WS_HOOK_OBSERVER_CHECK, true);
	}
	return hooks;
}

/**
 * The connection's server-resolved attribution: a frozen
 * `{ tenantId?, principalId?, entitlement? }` object, or absent for an
 * unattributed connection. Written exactly once at open, from the handler
 * module's `attribution(user)` export, after each present field passed the
 * shared id rule (`[a-zA-Z0-9_-]`, at most 64 chars - which also excludes
 * the NUL byte every downstream key delimiter relies on). Never derived
 * from the wire: the resolver sees only `ws.getUserData()`, the same
 * server-trusted identity the upgrade hook established.
 *
 * Read by the bundled limiter surfaces (the ratelimit plugin's tenant
 * fallback) and by the public `attribution(ws)` accessor. Absent rather
 * than `null` when unattributed, so the common single-tenant connection
 * never grows the slot.
 */
export const WS_ATTRIBUTION = Symbol.for('adapter-uws.ws.attribution');

/**
 * The rate limit plugin's bucket name for the connection's address, as
 * `{ address, key }`. Kept because parsing an IPv6 address costs far more than
 * the rest of a `consume`. Undefined until a limiter with `keyBy: 'ip'` asks.
 */
export const WS_ADDRESS_KEY = Symbol.for('adapter-uws.ws.address-key');

export const WS_COALESCED = Symbol.for('adapter-uws.ws.coalesced');
export const WS_SESSION_ID = Symbol.for('adapter-uws.ws.session-id');
export const WS_PENDING_REQUESTS = Symbol.for('adapter-uws.ws.pending-requests');
export const WS_STATS = Symbol.for('adapter-uws.ws.stats');
export const WS_PLATFORM = Symbol.for('adapter-uws.ws.platform');
/**
 * Set of capabilities the connected client has advertised via a
 * `{type:'hello', caps: [...]}` frame. Read by `platform.publishBatched`
 * to decide whether to emit a wire-level batch envelope or fall back
 * to N individual frames for that connection. Empty / undefined is
 * the safe default - assume the client has no opt-in features.
 */
export const WS_CAPS = Symbol.for('adapter-uws.ws.caps');

/**
 * Per-connection hello-frame rate/lifetime budget slot. Prevents repeated
 * `hello` renegotiations from thrashing process-global `capCounts`.
 */
export const WS_HELLO_RATE = Symbol.for('adapter-uws.ws.hello-rate');

/**
 * Per-connection binary wire-id allocation for `0x03` topic frames.
 * The slot has `byName`, `next`, and an optional `hasGameDrop` flag. Each
 * `byName` value is a numeric wire id or `{ id, gameJson: true, firstDrop }`
 * for a room that switched to JSON after a dropped frame. That entry's
 * `id` is null when no wire id remains assigned. `firstDrop` records the
 * earliest refused sequence, or zero when the wire-id announcement failed.
 * `hasGameDrop` indicates that at least one room has such an entry.
 * The slot is allocated lazily on the first binary
 * publish to a connection. The id replaces the topic string on the wire;
 * the server announces each `name -> id` assignment to the client in a
 * `{type:'wire-id'}` control frame the first time it emits a binary frame for
 * that topic. Per-connection and reset on reconnect - no cross-reconnect id
 * stability and no server-side schema registry.
 */
export const WS_TOPIC_IDS = Symbol.for('adapter-uws.ws.topic-ids');

/**
 * Per-connection per-codec wire state for stateful binary codecs:
 * `Map<capability, { state, detach }>`. A codec that declares a `wire.state`
 * factory (e.g. the cursor short-id dictionary, or a future apply-in-place
 * CRDT codec) gets one `state` object per connection, created lazily by
 * `wire.state.onAttach(ws)` on the first binary frame to that connection and
 * disposed by `wire.state.onDetach(ws, state)` on close. JSON-only and
 * stateless-codec connections never allocate this slot. The decision a codec
 * makes in `onAttach` (e.g. which schema version this connection negotiated)
 * is fixed for the life of the connection - reset on reconnect, not re-hello.
 */
export const WS_WIRE_STATE = Symbol.for('adapter-uws.ws.wire-state');

/**
 * Per-connection `Set<topic>` of the SHARED-codec topics for which this connection
 * holds a binary-cohort wire-id reference (shared binary fan-out). A topic marked
 * `shared: true` fans out via cohort uWS topics (`topic\0bin` / `topic\0json`) so
 * one publish is two native fan-outs instead of a per-connection walk; the cohort
 * subscriptions are kept OUT of WS_SUBSCRIPTIONS (they are a transport detail, not
 * logical topics, and would otherwise double-count the cap accountant and leak into
 * the close hook's `subscriptions`). This slot tracks exactly the topics whose
 * server-wide wire-id ref must be released when the connection leaves the topic or
 * closes - the JSON cohort holds no ref, so only binary-cohort membership is here.
 * Allocated lazily on the first binary-cohort join; absent for every connection that
 * never joins a shared topic's binary cohort.
 */
export const WS_SHARED_COHORTS = Symbol.for('adapter-uws.ws.shared-cohorts');

/**
 * Per-connection LRU `Map<topic, id>` (capped at 512 unsubscribed entries) of
 * server-wide shared wire-ids already announced to this socket. On re-entry to
 * a topic whose shared wire-id is still live (`announced.get(topic) === id`),
 * the server touches the LRU entry and skips re-announcing completely. Stale or
 * LRU-evicted unsubscribed IDs are retired via `wire-id-batch.r` /
 * `wire-id-retire` for `wire.id.batch:1` peers. Allocated lazily on the first
 * binary cohort join and cleared on close.
 */
export const WS_ANNOUNCED_SHARED_IDS = Symbol.for('adapter-uws.ws.announced-shared-ids');

/**
 * Per-connection inbound binary-ingress bindings for `0x03` client->server
 * frames: `Map<ingressId, { kind, target, decode, route, state }>`. A client
 * that advertised `wire.ingress:1` announces `id -> destination` bindings via
 * `{type:'ingress-bind'}` control frames; each populates one entry here so an
 * inbound `0x03` ingress frame's numeric id resolves to the registered decoder
 * and route. Separate from `WS_TOPIC_IDS` (the egress s->c id space) so the two
 * directions never collide and neither needs a numeric partition. Allocated
 * lazily on the first successful bind; absent for every connection that never
 * opts into ingress. Per-connection and reset on reconnect (fresh userData), so
 * the client re-announces from a fresh id space, exactly like the egress reset.
 */
export const WS_INGRESS_BINDINGS = Symbol.for('adapter-uws.ws.ingress-bindings');

/**
 * Per-connection send-gate state for connections that have opted into
 * internal flow control (by advertising the matching capability token):
 * `granted` is the last window size sent to the client, which owns the
 * deadline and queue. `saturation` is the connection's latest 0..1 reading -
 * the clamped backlog the client reported on its last `request-n`, folded
 * into the worker peak the 1 Hz sampler consumes. Allocated lazily,
 * only when a connection advertises the capability - a connection that never
 * advertises it never gets this slot and runs exactly the immediate send path.
 */
export const WS_LEASE = Symbol.for('adapter-uws.ws.lease');

/**
 * This connection's control-frame egress budget, as the closure that charges
 * it. Holds the window's start and its running total and nothing else, so the
 * slot is the whole accountant.
 *
 * Declared like every other slot rather than created on first use: the first
 * charge is the `welcome` frame sent at open, so a lazily created budget would
 * be lazy in shape and never in effect.
 */
export const WS_CONTROL_BUDGET = Symbol.for('adapter-uws.ws.control-budget');

/**
 * Every slot the runtime writes onto a connection's userData object.
 *
 * The list exists because those writes are plain assignments, and a plain
 * assignment is a `[[Set]]`: it walks the prototype chain, and an accessor
 * installed for that key anywhere on the chain takes the value and creates NO
 * own property. The userData object uWS hands to `open` inherits from
 * `uWS.WebSocket.prototype`, whose chain reaches `Object.prototype`, so an
 * application that puts an accessor on one of these keys silences the write.
 *
 * Silencing is worse than losing one value. Every site here is a lazy init or
 * a transition behind a falsy guard, so the guard never closes and the lane
 * redoes its work on every pass: `sendCoalesced` allocates a fresh pending Map
 * per message and coalesces nothing, the subscription Set is rebuilt empty,
 * the wire-id space restarts. The keys are reachable by construction - they
 * are `Symbol.for`, which the module comment above accepts so that duplicated
 * module instances resolve one slot - so this is not a hypothetical reached
 * only by hostile code.
 *
 * Declaring each slot as an own property once, at open, is what closes it: a
 * `[[Set]]` that finds an own data property writes it in place and never
 * consults the chain, so every later assignment in the runtime stays a plain
 * assignment and pays nothing. The declaration cannot ride the upgrade object
 * instead - uWS copies that object into its own with `[[Set]]`, so a slot
 * declared there is intercepted on the way across and arrives absent.
 *
 * The constructor gives its argument back, so its fields are declared on that.
 * V8 adds fields along the shapes of the connections before this one. With
 * `Object.defineProperty` each slot took about thirteen times as long.
 */
class ConnectionSlots extends /** @type {any} */ (function (/** @type {any} */ userData) { return userData; }) {
	[WS_SUBSCRIPTIONS] = undefined;
	[WS_UPGRADE_GRANTS] = undefined;
	[WS_UPGRADE_STARTED] = undefined;
	[WS_PENDING_SUBSCRIBES] = undefined;
	[WS_PENDING_SUBSCRIBES_TOTAL] = undefined;
	[WS_PENDING_CHECKS] = undefined;
	[WS_REVOKED_PENDING] = undefined;
	[WS_PENDING_RESUMES] = undefined;
	[WS_RESUME_OFFSETS] = undefined;
	[WS_PUBLISH_GRANT] = undefined;
	[WS_ATTRIBUTION] = undefined;
	[WS_ADDRESS_KEY] = undefined;
	[WS_COALESCED] = undefined;
	[WS_SESSION_ID] = undefined;
	[WS_PENDING_REQUESTS] = undefined;
	[WS_STATS] = undefined;
	[WS_PLATFORM] = undefined;
	[WS_CAPS] = undefined;
	[WS_TOPIC_IDS] = undefined;
	[WS_WIRE_STATE] = undefined;
	[WS_SHARED_COHORTS] = undefined;
	[WS_ANNOUNCED_SHARED_IDS] = undefined;
	[WS_INGRESS_BINDINGS] = undefined;
	[WS_LEASE] = undefined;
	[WS_CONTROL_BUDGET] = undefined;
	[WS_HELLO_RATE] = undefined;
}

export const CONNECTION_SLOTS = Object.freeze(Object.getOwnPropertySymbols(new ConnectionSlots({})));

const connectionSlotSet = new Set(CONNECTION_SLOTS);

/**
 * Top-level upgrade data keys dropped before reading their values so
 * application or client-influenced upgrade objects cannot alter the socket
 * prototype or shadow native uWebSockets.js `WebSocket` methods when uWS
 * copies top-level keys onto the socket instance.
 */
export const RESERVED_UPGRADE_DATA_KEYS = Object.freeze([
	'__proto__',
	'send',
	'getBufferedAmount',
	'end',
	'close',
	'ping',
	'subscribe',
	'unsubscribe',
	'isSubscribed',
	'getTopics',
	'publish',
	'cork',
	'getRemoteAddress',
	'getRemoteAddressAsText',
	'getRemotePort',
	'getUserData',
	'sendFirstFragment',
	'sendFragment',
	'sendLastFragment'
]);

const reservedUpgradeDataKeySet = new Set(RESERVED_UPGRADE_DATA_KEYS);

/**
 * Copy application-owned upgrade data without carrying another connection's
 * adapter state or shadowing native socket methods. Skip reserved keys before
 * reading their values, and leave the source object untouched. Application
 * string and Symbol keys remain enumerable.
 *
 * @param {object | null | undefined} source
 * @returns {Record<string | symbol, any>}
 */
export function copyUpgradeUserData(source) {
	const copy = {};
	const obj = source ?? {};
	for (const key of Reflect.ownKeys(obj)) {
		// uWS assigns each top-level key onto the native WebSocket instance.
		if (
			reservedUpgradeDataKeySet.has(key) ||
			connectionSlotSet.has(key) ||
			!Object.prototype.propertyIsEnumerable.call(obj, key)
		) continue;
		defineSlot(copy, key, obj[key]);
	}
	return copy;
}

/**
 * Write a slot onto an object the application can reach, without consulting
 * the prototype chain. For the one-off targets - `globalThis`, a hook function
 * the app supplied - where there is no open-time declaration to hang the value
 * on and the write happens once per process or once per registration.
 *
 * Own, writable, enumerable and configurable: the same shape a plain
 * assignment would have produced, so nothing downstream that copies, spreads
 * or enumerates the target sees a different object than before.
 *
 * @param {object | Function} target
 * @param {string | symbol} key
 * @param {unknown} value
 */
export function defineSlot(target, key, value) {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * Declare every per-connection slot as an own property of `userData`, so the
 * runtime's own writes land on it rather than on an inherited accessor.
 *
 * Called once at open, before the first slot write. A slot that is ALREADY an
 * own property is left exactly as it is: on a re-entrant open the platform
 * slot still holds the live connection's platform, which is the evidence
 * `ws.platform-double-init` reads to refuse the duplicate. Overwriting it with
 * `undefined` here would answer that guard's question before it asked.
 *
 * @param {any} userData - `ws.getUserData()`
 */
export function declareConnectionSlots(userData) {
	if (Object.getOwnPropertySymbols(userData).length === 0) {
		new ConnectionSlots(userData);
		return;
	}
	for (const key of CONNECTION_SLOTS) if (!Object.hasOwn(userData, key)) defineSlot(userData, key, undefined);
}

/**
 * Create one of the module-eval-time global registries and publish it under its
 * `Symbol.for` key without a `[[Set]]`.
 *
 * These registries exist so that two copies of this module - the bundled one
 * and the one loaded from node_modules - share a single set. An accessor on
 * the key would swallow the publication, and each copy would then read back
 * `undefined` and build its own set, which is exactly the divergence the
 * global key is here to prevent.
 *
 * @param {symbol} key
 * @returns {Set<string>}
 */
function defineGlobalSet(key) {
	const set = new Set();
	defineSlot(globalThis, key, set);
	return set;
}

/**
 * Create a module-eval-time global Map registry published under a `Symbol.for`
 * key without consulting the prototype chain.
 *
 * @param {symbol} key
 * @returns {Map<string, any>}
 */
function defineGlobalMap(key) {
	const map = new Map();
	defineSlot(globalThis, key, map);
	return map;
}
