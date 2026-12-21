import { deliveryAuthorization } from './delivery-authorization.js';
import { setTimer } from '../runtime.js';
import { isNativeError } from 'node:util/types';
import { wsModule } from '../ws-handler-bridge.js';
import { WS_COALESCED, WS_PLATFORM, assert, drainCoalesced, drainCoalescedEntry, hasMatchingPrefixSubscribeGate, isSubscriptionSettled, runPrefixSubscribeGate, supersededCoalesced, topicEpochValue } from '../utils.js';
import { hasAuthorizingSubscribeHook, readSubscribeHooks } from '../utils/subscribe-policy.js';
import { ALLOW_NON_ASCII_TOPICS } from './config.js';
import { counters, wsConnections } from './state.js';
import { bumpOutUserData } from './pressure-metrics.js';
import { sendControl, sendControlBatch, CONTROL_DELIVERED } from './control-egress.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { privateValueMetadata } from '../utils/observability-privacy.js';
import { reportSubscribeHookError, reportSubscribeBatchHookError, reportSubscribeBatchResultError } from '../utils/hook-failure-diagnostic.js';

/**
 * True when `ref` is a usable handle for subscribe acks. Numeric refs
 * are the canonical client-side shape; strings are accepted so external
 * clients that ID their requests with UUIDs interop without translation.
 *
 * @param {unknown} ref
 * @returns {ref is number | string}
 */
export function hasRef(ref) {
	return typeof ref === 'number' || typeof ref === 'string';
}

/**
 * Run the user's subscribe hook (if any) and translate its return value
 * into either `null` (allow) or a string denial reason. The hook may
 * return `false` (deny with the default `'FORBIDDEN'`), a string (use
 * that string verbatim as the reason - the framework recognises
 * `'UNAUTHENTICATED' | 'FORBIDDEN' | 'INVALID_TOPIC' | 'RATE_LIMITED'`
 * but does not enforce the enum), or anything else (allow). Async hooks
 * are supported: the return value is awaited before its truthiness is
 * inspected, so `async () => false` denies just like `() => false`.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string} topic
 * @param {string} [wireTopic]
 * @param {true} [authorizationOnly]
 * @param {any} [hooks]
 * @returns {Promise<string | null>}
 */
export async function runSubscribeHook(ws, topic, wireTopic = topic, authorizationOnly, hooks = wsModule) {
	if (!hooks.subscribe) return null;
	try {
		const result = await hooks.subscribe.call(wsModule, ws, topic, { platform: ws.getUserData()[WS_PLATFORM], wireTopic, authorizationOnly });
		if (result === false) return 'FORBIDDEN';
		if (typeof result === 'string') return result;
		return null;
	} catch (err) {
		// Fail closed: a hook that throws (or rejects) denies access
		// rather than falling through to allow. Surfaces as a canonical
		// 'INTERNAL_ERROR' reason on the wire so the client can distinguish
		// it from 'FORBIDDEN' / 'UNAUTHENTICATED' / etc.
		reportSubscribeHookError(err);
		return 'INTERNAL_ERROR';
	}
}

/**
 * Run the user's `subscribeBatch` hook (if any) once for an entire
 * batch of pre-validated topics. Returns a normalized denial map -
 * each entry is either a string denial reason or absent (= allow).
 * Returns `null` when no batch hook is exported, signalling the caller
 * to fall back to the per-topic `subscribe` hook (or open access).
 *
 * The user hook returns a `Record<string, boolean | string>` where
 * `false` means FORBIDDEN, a string is the verbatim reason, and any
 * other value (or absent key) means allow. Returning `undefined` or
 * an empty object both mean "allow everything". Async hooks are
 * supported: the returned map is awaited before its entries are read.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string[]} topics
 * @param {string[]} [wireTopics]
 * @param {true} [authorizationOnly]
 * @param {any} [hooks]
 * @returns {Promise<Record<string, string> | null>}
 */
export async function runSubscribeBatchHook(ws, topics, wireTopics, authorizationOnly, hooks = wsModule) {
	if (!hooks.subscribeBatch) return null;
	let result;
	try {
		result = await hooks.subscribeBatch.call(wsModule, ws, topics, { platform: ws.getUserData()[WS_PLATFORM], wireTopics, authorizationOnly });
	} catch (err) {
		// Fail closed: deny every topic in the group with 'INTERNAL_ERROR'
		// so a throwing (or rejecting) hook cannot let unauthorized
		// subscribes through.
		reportSubscribeBatchHookError(err);
		// Null-prototype: the keys are client-supplied topic names, and
		// `failed['__proto__'] = '...'` on a normal object hits the inherited
		// setter and stores nothing. The lookup then reads Object.prototype
		// back, which happens to fail closed here, but it means a topic named
		// `__proto__` can never be ALLOWED even when the hook allows it, and
		// the denial reason serializes to `{}` on the wire.
		/** @type {Record<string, string>} */
		const failed = Object.create(null);
		for (let i = 0; i < topics.length; i++) failed[topics[i]] = 'INTERNAL_ERROR';
		return failed;
	}
	/** @type {Record<string, string>} */
	const denials = Object.create(null);
	if (!result || typeof result !== 'object') return denials;
	// Reading the hook RESULT can throw - a getter, a Proxy, a lazy ORM row - and
	// this sits between the pending-subscribe begin and settle. An escape would
	// leak the pending entry forever, so every later unsubscribe on that topic
	// would falsely report cancelling an in-flight grant, and the map would grow
	// unbounded. Fail closed on the whole batch instead.
	try {
		for (const [topic, val] of Object.entries(result)) {
			if (val === false) denials[topic] = 'FORBIDDEN';
			else if (typeof val === 'string') denials[topic] = val;
			// truthy / true / undefined -> allow (skip)
		}
	} catch (err) {
		reportSubscribeBatchResultError(err);
		/** @type {Record<string, string>} */
		const broken = Object.create(null);
		for (let i = 0; i < topics.length; i++) broken[topics[i]] = 'INTERNAL_ERROR';
		return broken;
	}
	return denials;
}

/**
 * Run any registered prefix subscribe gate first, then the user's subscribe-hook
 * chain for a single topic, mirroring the precedence the wire-level
 * subscribe-batch handler uses: if `subscribeBatch` is exported, treat the
 * single subscribe as a 1-element batch and route through it; otherwise fall
 * back to the per-topic `subscribe` hook. When a prefix gate rewrites the topic
 * to a logical topic, the application hook sees the rewritten topic while the
 * caller keeps wire membership bound to the original wire topic.
 *
 * Used by `platform.subscribe`, `platform.checkSubscribe`, and the wire-
 * level single-subscribe path so all three entry points share one decision
 * function. Fail-closed semantics inherited from the helpers above.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string} topic
 * @param {'wire' | 'wire-batch' | 'platform' | 'check' | 'observer'} [lane]
 * @param {any} [hooks] the frame's own reading, see readSubscribeHooks
 * @returns {Promise<string | null>}
 */
export async function runUserSubscribeGate(ws, topic, lane = 'wire', hooks = readSubscribeHooks(wsModule)) {
	let hookTopic = topic;
	if (hasMatchingPrefixSubscribeGate(topic)) {
		const allowNonAscii = lane === 'platform' || lane === 'check' ? true : ALLOW_NON_ASCII_TOPICS;
		const prefixResult = await runPrefixSubscribeGate(ws, topic, lane, reportSubscribeHookError, allowNonAscii);
		if (prefixResult.denial !== null) return prefixResult.denial;
		if (isSubscriptionSettled(ws)) return 'FORBIDDEN';
		hookTopic = prefixResult.topic;
	}
	const authorizationOnly = lane === 'observer' ? true : undefined;
	const batchDenials = await runSubscribeBatchHook(ws, [hookTopic], hookTopic === topic ? undefined : [topic], authorizationOnly, hooks);
	if (batchDenials !== null) {
		return batchDenials[hookTopic] ?? null;
	}
	return await runSubscribeHook(ws, hookTopic, topic, authorizationOnly, hooks);
}

/**
 * Whether the app exported an explicit subscribe-authorization hook
 * (`subscribe` or `subscribeBatch`). Read by the wire-subscribe authorization
 * gate: with `subscribeAuth.enabled` set, a client subscribe to a topic the
 * server did not pre-authorize is hard-denied ONLY when no app hook exists - an
 * app that ships its own gate keeps full control (its hook decides every
 * topic). Cheap boolean read of the statically-imported handler module.
 *
 * @param {any} [hooks]
 * @returns {boolean}
 */
export function hasUserSubscribeHook(hooks = wsModule) {
	// A plugin's side-effect hook does not count, and `subscribeBatch` takes
	// precedence over `subscribe` whenever present. See WS_HOOK_SIDE_EFFECT_ONLY.
	return hasAuthorizingSubscribeHook(hooks);
}

/**
 * Send a `subscribed` ack frame to the client when it provided a `ref`
 * with its subscribe op. No frame goes out for ref-less subscribes
 * (old clients) so backward compatibility is preserved.
 *
 * Carries the topic's current seq-space generation as `epoch` so a later
 * resume can tell whether the seq space it last saw still exists. The
 * value comes from the per-connection platform's `topicEpoch(topic)`: a
 * single worker returns the one per-process generation for every topic,
 * while a backend with its own per-topic seq authority (a shared store)
 * returns that topic's stored generation - so the same wire field carries
 * the right value per deployment with no wire change. The extra key is
 * additive: an old client ignores it and behaves exactly as before.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string} topic
 * @param {number | string | null} ref
 * @returns {0 | 1 | 2}
 */
function resolveSubscribedEpoch(ws, topic) {
	// epoch is an additive best-effort field. A throw in the live topicEpoch
	// delegate (a per-topic store authority can be wired here in a cluster)
	// must not block the ack or be charged to counters.closedWsAborts - that counter is
	// strictly for a closed-socket send failure. The fallback reads the same
	// per-topic authority the platform method wraps, so a relay-loss override
	// reaches the ack even on the defensive path.
	let epoch = topicEpochValue(topic);
	try {
		const p = ws.getUserData()[WS_PLATFORM];
		if (p && typeof p.topicEpoch === 'function') epoch = p.topicEpoch(topic);
	} catch { epoch = topicEpochValue(topic); }
	return epoch;
}

export function sendSubscribed(ws, topic, ref) {
	if (ref === null) return CONTROL_DELIVERED;
	const epoch = resolveSubscribedEpoch(ws, topic);
	return sendControl(ws, JSON.stringify({ type: 'subscribed', topic, ref, epoch }));
}

/**
 * Send a batch of `subscribed` ack frames, pre-building all frames outside
 * `ws.cork()` and grouping the pure transport writes into one cork callback
 * when more than one frame is ready and corking is safe.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string[]} topics
 * @param {number | string | null} ref
 * @returns {0 | 1 | 2}
 */
export function sendSubscribedBatch(ws, topics, ref) {
	if (ref === null || topics.length === 0) return CONTROL_DELIVERED;
	if (topics.length === 1) return sendSubscribed(ws, topics[0], ref);
	const frames = new Array(topics.length);
	for (let i = 0; i < topics.length; i++) {
		const topic = topics[i];
		const epoch = resolveSubscribedEpoch(ws, topic);
		frames[i] = JSON.stringify({ type: 'subscribed', topic, ref, epoch });
	}
	return sendControlBatch(ws, frames);
}

/**
 * Send a `subscribe-denied` ack frame. Same back-compat rule as
 * `sendSubscribed` - silent when the client did not supply a `ref`.
 * Non-string topics normalize to the empty string so untrusted nested
 * values never reach JSON serialization.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {unknown} topic
 * @param {number | string | null} ref
 * @param {string} reason
 * @returns {0 | 1 | 2}
 */
export function sendSubscribeDenied(ws, topic, ref, reason) {
	if (ref === null) return CONTROL_DELIVERED;
	const wireTopic = typeof topic === 'string' ? topic : '';
	return sendControl(ws, JSON.stringify({ type: 'subscribe-denied', topic: wireTopic, ref, reason }));
}

const coalescedContinuations = new WeakSet();

/** Report a dropped entry with private identifier fields and bounded application error text. */
function reportCoalescedFailure(userData, msg, key, err) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.websocket',
			event: 'ws.send-coalesced.unserializable',
			severity: 'error',
			dataClass: 'application',
			message: 'A queued sendCoalesced value could not be sent and was dropped.',
			attributes: {
				errorId: ADAPTER_ERROR_IDS.COALESCED_UNSERIALIZABLE,
				requestId: userData[WS_PLATFORM]?.requestId ?? null,
				key: privateValueMetadata(key, 'coalesced-key'),
				topic: privateValueMetadata(msg.topic, 'topic'),
				event: privateValueMetadata(msg.event, 'event'),
				error: diagnosticError(err)
			}
		});
	} catch { /* reporting must not escape drain */ }
}

/**
 * Drain any pending coalesce-by-key messages on a single connection.
 * Serializes lazily: only the surviving (latest) value per key pays
 * JSON.stringify cost.
 *
 * A value JSON cannot carry (a BigInt, a cycle, a throwing `toJSON`, a
 * function) is dropped here and the rest of the queue still goes out. When
 * the value is the one the caller of `sendCoalesced` just set, the flush is
 * running inside that call, so the caller gets the TypeError exactly as
 * `send` would give it. Any other failing entry was set while the socket was
 * backpressured and is being flushed from the drain callback, where a throw
 * would take the worker down, so it is reported instead.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {object} [callerEntry] the entry the calling `sendCoalesced` just set
 * @param {any} [callerUserData] that caller's `ws.getUserData()`
 * @param {string} [callerKey] the key it set `callerEntry` under
 */
export function flushCoalescedFor(ws, callerEntry, callerUserData, callerKey) {
	let userData = callerUserData;
	if (userData === undefined) {
		try { userData = ws.getUserData(); }
		catch { counters.closedWsAborts++; return; }
	}
	const pending = userData[WS_COALESCED];
	if (!pending) return;
	// Any flush ends the wait, an empty one too: the value that met pressure may
	// have been the last one, and the next sendCoalesced must flush at once.
	pending.awaitingDrain = false;
	if (pending.size === 0) return;
	assert(pending instanceof Map, 'coalesce.pending-type', null);
	let aborted = false;
	let pressured = false;
	let callerError = null;
	// One scope for every value this flush sends.
	let yielded;
	const fanout = deliveryAuthorization.begin();
	try {
		/** @param {any} msg @param {string} key */
		const send = (msg, key) => {
			if (aborted) return 2;
			assert(typeof msg.topic === 'string', 'coalesce.entry-topic-type', null);
			assert(typeof msg.event === 'string', 'coalesce.entry-event-type', null);
			let payload;
			let failure;
			try {
				const body = JSON.stringify(msg.data ?? null);
				if (typeof body === 'string') payload = msg.prefix + body + '}';
			}
			catch (err) { failure = err; }
			// A serializer may have queued a newer value for this key.
			const current = pending.get(key);
			if (current !== msg) {
				if (current !== undefined) {
					// Dropped on a later pass than the caller's own flush, so
					// it is always reported, never thrown.
					const err = supersededCoalesced(pending, key, msg, current);
					if (err !== null) reportCoalescedFailure(userData, current, key, err);
				}
				return 1;
			}
			if (payload === undefined) {
				const err = isNativeError(failure) ? failure : new TypeError('sendCoalesced data has no JSON form');
				if (msg === callerEntry) callerError = err;
				else reportCoalescedFailure(userData, msg, key, err);
				return 1;
			}
			let result;
			try { result = deliveryAuthorization.sendReplaceable(ws, payload); }
			catch {
				// Socket closed mid-drain. There will be no further `drain`
				// event to retry on, so dropping the rest of the buffer is the
				// only correct outcome - returning 0 (enqueued-under-backpressure,
				// which is drainCoalesced's "stop" signal) clears the current
				// entry and halts the loop; `pending.clear()` below wipes the rest.
				counters.closedWsAborts++;
				aborted = true;
				return 0;
			}
			// `result` is the raw uWS send status and MUST propagate to
			// drainCoalesced: 1=sent removes the entry and continues; 0=enqueued-
			// under-backpressure removes it and halts; 2=dropped (or refused while
			// the delivery policy holds frames or decides) retains the entry for the
			// next drain or idle flush. Without the explicit return every refused
			// value would be removed as if it had been sent.
			if (result !== 2) bumpOutUserData(userData, payload);
			if (result !== 1) pressured = true;
			return result;
		};
		// The caller set its entry just before this flush, so a queue of one
		// holds exactly that entry: the idle-socket case.
		yielded = callerKey !== undefined && pending.size === 1
			? drainCoalescedEntry(pending, callerKey, callerEntry, send)
			: drainCoalesced(pending, send);
		// Set before the scope closes: a delivery decision that refused the
		// value runs the idle handler from finish(), which flushes again.
		if (pressured && !aborted) pending.awaitingDrain = true;
	} finally {
		deliveryAuthorization.finish(fanout);
	}
	if (aborted) pending.clear();
	else if (yielded && !coalescedContinuations.has(pending)) {
		coalescedContinuations.add(pending);
		setTimer(() => {
			coalescedContinuations.delete(pending);
			if (!wsConnections.has(ws)) { pending.clear(); return; }
			try { flushCoalescedFor(ws); } catch { pending.clear(); }
		}, 0);
	}
	if (callerError !== null) throw callerError;
}
