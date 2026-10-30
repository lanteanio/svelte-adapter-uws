/**
 * Accounted topic membership for code that joins or leaves a connection's
 * topics outside the wire protocol (presence, cursor, group lanes, plugins in
 * other packages). Use these instead of `ws.subscribe` / `ws.unsubscribe` or a
 * hand-written registry update, which leave the worker's subscription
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
 * @returns false when the socket is already closed, or when the connection is
 *   at the per-connection subscription cap for a new topic; true otherwise.
 */
export function trackedSubscribe(ws: SubscribableConnection, topic: string): boolean;

/**
 * Unsubscribe `ws` from `topic` natively and remove it from the registry,
 * releasing the accounting. Also cancels a subscribe for the same topic still
 * waiting on its authorization hook, so it cannot land afterwards.
 *
 * @returns false when the socket was already closed.
 */
export function trackedUnsubscribe(ws: SubscribableConnection, topic: string): boolean;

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
 */
export function markSideEffectHooks<Hooks extends object>(hooks: Hooks, names: readonly string[]): Hooks;
