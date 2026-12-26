import type { Platform } from './index.js';

/**
 * Accounted topic membership for code that joins or leaves a connection's
 * topics outside the wire protocol (presence, cursor, group lanes, plugins in
 * other packages). Use these instead of `ws.subscribe`, which receives the
 * same messages but counts toward no cap and grants nothing, and instead of a
 * hand-written registry update, which leaves the worker's subscription
 * accounting behind.
 */

/** The socket shape these helpers take: any connection the adapter handed you. */
export interface SubscribableConnection {
	getUserData(): unknown;
	subscribe(topic: string): unknown;
	unsubscribe(topic: string): unknown;
}

/**
 * Subscribe `ws` to `topic` natively and record it in the connection's
 * subscription registry, charging the worker's accounting once. Idempotent for
 * a topic the connection already holds.
 *
 * This records membership without minting an authorization grant. A denied wire
 * attempt already awaiting its hook can unwind membership installed here. When a
 * server grant must survive that denial, `await platform.subscribe(ws, topic)`:
 * once the application hook allows it, the grant it records survives.
 *
 * Under a prefix from {@link registerPluginOwnedPrefix}, pass the `platform` your
 * join was given. A join with the platform of the hook that decides the topic is
 * the page's: a refusal or the page's unsubscribe ends it. With any other
 * platform it is server code's, and the page's frames leave it alone. Without one
 * it is the page's only if the page's subscribe is waiting for its hook just then.
 *
 * @returns false when the socket is pending-close, already closed, or settled,
 *   when the connection is at the per-connection subscription cap for a new
 *   topic, when the topic name is refused by the server topic validator, or
 *   when the native subscribe returns false or throws; true otherwise.
 */
export function trackedSubscribe(ws: SubscribableConnection, topic: string, platform?: Platform): boolean;

/** Why an {@link attemptTrackedSubscribe} call was refused. */
export type SubscriptionAttemptRefusalReason =
	| 'invalid-topic'
	| 'closed'
	| 'subscription-cap'
	| 'native-error';

/**
 * The outcome of one actual tracked subscribe attempt. A successful result also
 * covers an idempotent attempt for a topic the connection already holds.
 */
export type SubscriptionAttemptResult =
	| { ok: true }
	| { ok: false; reason: SubscriptionAttemptRefusalReason };

/**
 * Attempt the same atomic native, registry, accounting and shared-cohort join as
 * {@link trackedSubscribe}, returning why it was refused instead of only false.
 * This is not a precheck: the returned outcome comes from the attempt itself.
 * `trackedSubscribe(ws, topic, platform)` is exactly `attemptTrackedSubscribe(ws,
 * topic, platform).ok`.
 *
 * Refusal reasons:
 * - `invalid-topic`: the server topic validator refused the name;
 * - `closed`: the socket is pending-close or already closed, or its subscription
 *   registry is settled, including a socket that reports closed when its native
 *   subscribe fails;
 * - `subscription-cap`: a new topic would exceed the per-connection cap;
 * - `native-error`: the native subscribe returned false or threw while the
 *   socket still reported itself open.
 *
 * A refusal does not add logical registry, accounting or shared-cohort
 * membership. Invalid names, settled registries and cap exhaustion are refused
 * before the native call. An already-held valid topic is `{ ok: true }`, even at
 * the subscription cap.
 */
export function attemptTrackedSubscribe(
	ws: SubscribableConnection & { getBufferedAmount?(): number },
	topic: string,
	platform?: Platform
): SubscriptionAttemptResult;

/**
 * Unsubscribe `ws` from `topic` natively and remove it from the registry,
 * releasing the accounting. Also cancels a subscribe for the same topic still
 * waiting on its authorization hook, so it cannot land afterwards.
 *
 * @returns false when the socket was already closed.
 */
export function trackedUnsubscribe(ws: SubscribableConnection, topic: string): boolean;

/** What {@link pendingSubscribe} hands `land`. */
export interface PendingSubscribeLane {
	/** True after revocation, socket close, or settlement of this attempt. */
	cancelled(): boolean;
	/**
	 * Subscribe the socket (`trackedSubscribe`) unless the attempt is
	 * cancelled, in one synchronous step. False when cancelled, on a
	 * pending-close, closed, or settled socket, at the subscription cap, when
	 * the topic name is refused by the server topic validator, or when the
	 * native subscribe returns false or throws.
	 */
	install(): boolean;
}

/** The answer of {@link pendingSubscribe}. */
export interface PendingSubscribeResult {
	/** What `land` answered; false when `land` did not run. */
	allowed: boolean;
	/**
	 * Whether the subscribe stands: false when it was not allowed, when an
	 * unsubscribe for the same topic (`trackedUnsubscribe`,
	 * `platform.unsubscribe` or the client's own) arrived while `land` ran, or
	 * when the socket's surface reports it closed. Membership installed through
	 * the lane's `install()` is then not in place; undo your own state.
	 */
	live: boolean;
	/**
	 * True with `inHook` when the subscribe whose hook made the call has been taken
	 * back. The adapter refuses it, so there is nothing left to open or to report.
	 */
	withdrawn?: boolean;
}

/**
 * Run a subscribe that must wait before it lands - an authorization check, a
 * shared-store install, the membership itself - so that an unsubscribe
 * arriving during the wait cancels it instead of being overtaken by it. Do all
 * of it inside `land`, and subscribe through the lane's `install()` as its
 * last step: a cancelled attempt then never installs, and a cancellation after
 * the install removes the membership itself. `land` resolves `true` when the
 * subscribe is granted and `false` when it is refused; any other answer is
 * refused.
 *
 * An allowed landing counts as authority for the topic, like a passed
 * subscribe hook: answer `true` only for a decision your own code made about
 * a topic it owns, never to wave through what the application's subscribe
 * hook would deny. The landing is judged as the runtime judges its own lanes,
 * so a refused or revoked landing never leaves unauthorized membership behind. The pending
 * entry is opened and closed by the runtime, so it cannot leak or be closed
 * twice. A socket whose surface already reports it closed, or a connection at
 * its pending-subscribe cap, does not run `land` and answers
 * `{ allowed: false, live: false }`. A throwing `land` counts as a refusal and
 * the promise rejects with its error.
 *
 * Set `inHook` in a function of your plugin that server code calls, and so can call in
 * its `subscribe` hook for the topic the hook decides. What it opens there
 * (`__cursor:room` for `room`) goes with that subscribe: nothing is opened once the
 * subscribe has been taken back, and `withdrawn` says so. Leave it out for a client's
 * request.
 *
 * Set `runsHook` when `land` asks the application's `subscribe` hook for `topic`
 * with `platform.checkSubscribe(ws, topic)`, without `requireGrant`. The hook then
 * does everything it does for a subscribe, such as joining a presence list. If the
 * topic is unsubscribed meanwhile, the `unsubscribe` hook runs again to undo that.
 *
 * @example
 * ```js
 * // join: authorize, record shared state and subscribe, all inside the lane
 * let recorded = false;
 * const { allowed, live } = await pendingSubscribe(ws, room, async ({ cancelled, install }) => {
 *   if (!(await authorize(ws, room)) || cancelled()) return false;
 *   await store.addMember(room, id);
 *   recorded = true;
 *   return install(); // false when cancelled meanwhile, or at the cap
 * });
 * if (recorded && !(allowed && live)) await store.removeMember(room, id);
 *
 * // leave: cancels a join still inside pendingSubscribe
 * trackedUnsubscribe(ws, room);
 * ```
 *
 * Rejects with a TypeError when `topic` is not a non-empty string, `land` is
 * not a function, or `land` answers anything but a boolean.
 */
export function pendingSubscribe(
	ws: SubscribableConnection & { getBufferedAmount?(): number },
	topic: string,
	land: (lane: PendingSubscribeLane) => boolean | Promise<boolean>,
	options?: { inHook?: boolean; runsHook?: boolean }
): Promise<PendingSubscribeResult>;

/**
 * Answer a client request that needs the topic, such as a snapshot request,
 * once a `platform.subscribe` that is still running for `(ws, topic)` has its
 * outcome. Without one, `serve` runs in the same turn.
 *
 * It grants nothing: `serve` has to check access itself, for example with
 * `platform.checkSubscribe(ws, topic, { requireGrant: true })`. `topic` is the
 * name the client sent, not one derived from it. Call it for message frames
 * only, never in a `subscribe` or `subscribeBatch` hook of the same topic: that
 * hook would wait for itself. Up to 16 requests wait for one topic. A further
 * one is served at once, before the grant.
 *
 * A page of 0.5 asks before it subscribes. When `serve` answers such a request with
 * `'FORBIDDEN'` and `tap` ends with `topic`, `serve` runs once more after the page's own
 * subscribe to `topic` has gone through, and never when that is refused. Until then
 * the adapter keeps `serve` and what it refers to, so give it the topic and not the
 * whole message.
 *
 * @param tap The topic that `serve` subscribes the socket to, when it is not
 *   `topic` itself. A page that unsubscribes from it during the wait has left,
 *   and its request is dropped.
 * @returns what `serve` returned, or `undefined` without a call of `serve` when
 *   the socket has closed or left `tap`, before or during the wait.
 */
export function afterServerGrant<T>(
	ws: SubscribableConnection & { getBufferedAmount?(): number },
	topic: string,
	serve: () => T | Promise<T>,
	tap?: string
): Promise<T | undefined>;

/**
 * Release a framework's admitted membership after its loader or setup fails.
 * Removes native and logical membership, registered derived subscriptions,
 * shared-codec cohorts and the topic's publish grant, with accounted cleanup.
 * Independently pending subscribe attempts remain eligible to complete their
 * own authorization. This does not revive an attempt already revoked.
 *
 * This removes the physical membership, not an ownership reference. The caller
 * must coordinate already-completed concurrent admissions and perform its own
 * application cleanup. No application unsubscribe hook runs. For an explicit
 * unsubscribe, kick or revocation that must cancel pending attempts, use
 * `platform.unsubscribe` or `trackedUnsubscribe` instead.
 *
 * @returns true when membership or a publish grant was removed; false when
 *   already released, missing, or closed. Safe to repeat.
 */
export function releaseSubscription(ws: SubscribableConnection, topic: string): boolean;

/**
 * Observe actual subscription removals for one connection.
 *
 * `listener` runs synchronously after logical membership and worker accounting
 * have been updated:
 * - with the removed `topic` string when a topic is removed via
 *   `platform.unsubscribe`, {@link trackedUnsubscribe},
 *   {@link releaseSubscription}, a wire `unsubscribe` frame, or a revoked
 *   subscribe unwind;
 * - once with `null` when the socket closes, after close accounting has settled
 *   the connection's subscription registry.
 *
 * Call the returned idempotent stop function to stop observing (safe to call
 * repeatedly and after socket close). Listeners must be synchronous. The
 * adapter does not observe returned promises. Synchronous throws are contained
 * and cannot disrupt accounting, close teardown, or sibling listeners.
 *
 * @returns An idempotent stop function, or `null` when the socket is closed,
 *   its subscription registry has settled, or it has no subscription registry.
 * @throws {TypeError} when `listener` is not a function.
 */
export function observeSubscriptionRemovals(
	ws: SubscribableConnection & { getBufferedAmount?(): number },
	listener: (topic: string | null) => void
): (() => void) | null;

/**
 * Whether `ws` is closed or its subscription registry has already settled on
 * close. Returns `true` when `ws` is nullish, lacks `getUserData`,
 * `getUserData()` throws, the socket reports itself closed, or its subscription
 * registry has settled; `false` otherwise.
 */
export function isSubscriptionSettled(
	ws: (SubscribableConnection & { getBufferedAmount?(): number }) | null | undefined
): boolean;

/**
 * Declare that wire subscribes to topics under `prefix` are decided by this
 * plugin's own subscribe hook rather than by the server-grant gate.
 * Process-wide and idempotent; call it once at import time with a literal.
 *
 * `prefix` must be 4-64 characters of the form `__<namespace>:`, where the
 * namespace matches `[A-Za-z][A-Za-z0-9_-]*`, so a claim stays inside the
 * reserved system-topic namespace and two distinct prefixes never overlap.
 *
 * The exemption only lets the plugin's hook run. That hook must subscribe the
 * socket with {@link trackedSubscribe} for each topic it admits: when the hook
 * lands, a topic under the prefix that the connection does not hold is refused
 * in every posture, gate armed or not. Observer, recover and resume lanes keep
 * their own grant checks.
 *
 * @throws {TypeError} when `prefix` is not a string.
 * @throws {Error} when `prefix` does not have the required form.
 */
export function registerPluginOwnedPrefix(prefix: string): void;

/** The subscribe lane that invoked a registered prefix subscribe gate. */
export type PrefixSubscribeGateLane = 'wire' | 'wire-batch' | 'platform' | 'check' | 'observer';

/** Context passed to a prefix subscribe gate alongside `(ws, topic)`. */
export interface PrefixSubscribeGateContext {
	/** The per-connection Platform instance, when attached to the socket. */
	readonly platform: unknown;
	/** The original wire topic being subscribed to (always equals the `topic` argument). */
	readonly wireTopic: string;
	/** The registered prefix that matched `wireTopic` (e.g. `'@t/'`). */
	readonly prefix: string;
	/** Which subscribe entry point invoked this guard. */
	readonly lane: PrefixSubscribeGateLane;
}

/**
 * Verdict returned (synchronously or via Promise) by a prefix subscribe gate.
 *
 * Fail-closed: `false`, `null`, `undefined`, empty/invalid strings, thrown
 * errors, rejected promises, and any unrecognized object deny the subscribe
 * BEFORE the application's `subscribe` / `subscribeBatch` hook runs.
 *
 * - `true` or `{ allow: true }`: allow the wire topic unchanged to proceed to
 *   the application hook.
 * - non-empty valid `string` or `{ allow: true, topic: string }`: allow and
 *   pass that rewritten logical topic to the application's `subscribe` /
 *   `subscribeBatch` hook while keeping the wire subscription, membership set,
 *   ack/denial, and recover/resume bound to the original `wireTopic`.
 *   The hook can read the original from `ctx.wireTopic` or the matching
 *   index in `ctx.wireTopics`. The `unsubscribe` hook receives the wire topic.
 * - `false` or `{ allow: false, reason?: string }`: deny with `reason`
 *   (default `'FORBIDDEN'`).
 */
export type PrefixSubscribeGateVerdict =
	| boolean
	| string
	| { allow: true; topic?: string }
	| { allow: false; reason?: string };

/** Guard callback registered with {@link registerPrefixSubscribeGate}. */
export type PrefixSubscribeGate = (
	ws: SubscribableConnection,
	topic: string,
	ctx: PrefixSubscribeGateContext
) => PrefixSubscribeGateVerdict | Promise<PrefixSubscribeGateVerdict>;

/**
 * Register a process-wide subscribe guard for a library-owned topic prefix so
 * the guard runs BEFORE the application's `subscribe` / `subscribeBatch` hook
 * on every subscribe path (wire `subscribe`, wire `subscribe-batch`,
 * `platform.subscribe`, and `platform.checkSubscribe`) across production,
 * `createTestServer`, and Vite dev - without requiring the application to
 * export wrapper hooks.
 *
 * `prefix` must be a reserved, non-overlapping library namespace:
 * - `@<namespace>/` (3-64 characters, namespace matching `[A-Za-z][A-Za-z0-9_-]*`, e.g. `'@t/'`)
 * - `__<namespace>:` (4-64 characters, namespace matching `[A-Za-z][A-Za-z0-9_-]*`)
 *
 * Does not bypass `authorizeWireSubscribe`, does not widen unclaimed `@`-prefixed
 * topics, and does not bypass the `__` system-topic guard (compose with
 * {@link registerPluginOwnedPrefix} when a `__name:` library also wants
 * system-topic exemption). Matching unheld topics are also gated on observer
 * (`checkSubscribe(..., { requireGrant: true })`) and standalone `resume` lanes.
 *
 * Idempotent for the identical `(prefix, guard)` pair; throws on a conflicting
 * guard for an already-claimed or overlapping prefix. Stored on `globalThis`
 * under a `Symbol.for` key so bundler-duplicated module copies share one registry.
 *
 * @throws {TypeError} when `prefix` is not a string or `guard` is not a function.
 * @throws {Error} when `prefix` does not have the required form or conflicts with an existing registration.
 */
export function registerPrefixSubscribeGate(prefix: string, guard: PrefixSubscribeGate): void;

/**
 * Whether `prefix` has a registered subscribe gate in this process (and, when
 * `guard` is supplied, whether that exact function is installed). Use at
 * startup to verify that a library's prefix guard is active.
 */
export function hasPrefixSubscribeGate(prefix: string, guard?: PrefixSubscribeGate): boolean;

/**
 * Frozen, sorted list of every topic prefix currently claimed via
 * {@link registerPrefixSubscribeGate}. Does not expose guard callbacks.
 */
export function getPrefixSubscribeGates(): readonly string[];

/**
 * Mark the named hooks on `hooks` as side effects rather than authorization
 * decisions, and return the same object. A marked `subscribe` or
 * `subscribeBatch` still runs on every subscribe, but exporting it does not
 * count as the application taking over authorization, so an armed
 * `authorizeWireSubscribe` gate keeps refusing ungranted topics. Names that
 * are missing or not functions are skipped.
 *
 * Mark only hooks that never admit a topic the grant gate should decide: a
 * marked hook may deny, or answer for its own plugin channels, as the bundled
 * presence and cursor hooks do. An application function that wraps a marked
 * hook is its own, unmarked decision unless it is marked too.
 *
 * Set `observerCheck: true` only when these hooks can answer an observer check
 * without a confirmed base membership. They must skip all subscription side
 * effects when the hook context carries `authorizationOnly: true`.
 */
export function markSideEffectHooks<Hooks extends object>(
	hooks: Hooks,
	names: readonly string[],
	options?: { observerCheck?: boolean }
): Hooks;
