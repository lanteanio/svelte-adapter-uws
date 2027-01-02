/**
 * Replay plugin for svelte-adapter-uws.
 *
 * Bridges the gap between SSR data loading and WebSocket client connect.
 * Messages published through the replay buffer are stored with a sequence
 * number so clients connecting after SSR can request a replay of anything
 * they missed.
 *
 * Zero impact on the adapter core - this is a standalone module that
 * wraps the existing platform.publish() and platform.send() APIs.
 *
 * MULTI-TENANT NOTE
 * The replay buffer is keyed by the topic name verbatim. In a single-
 * process multi-tenant deployment, two tenants publishing to the same
 * topic name share the SAME replay buffer; tenant A's reconnects can
 * pick up tenant B's messages. Apps must namespace topic names with
 * tenant scope. Same recommendation for the `presence`, `groups`, and
 * `cursor` plugins.
 *
 * CLUSTER NOTE
 * The buffer is per-worker memory, so `createReplay` refuses to run in a
 * multi-worker runtime; the shared-backend replay in
 * svelte-adapter-uws-extensions is the clustered form.
 *
 * @module svelte-adapter-uws/plugins/replay
 */

import { workerData } from 'node:worker_threads';
import { isProxy } from 'node:util/types';
import { monotonicNow, randomU32 } from '../../runtime/runtime.js';
import { emitOperationalEvent } from '../../runtime/diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../../runtime/error-registry.js';
import { detachName } from '../../runtime/utils/topic.js';
import { createReplayAuthority, envelopeData, explicitSeqValue, replayServers, reserveStartupEpoch, WS_REPLAY_AUTHORITY } from '../../runtime/utils/epoch.js';
import {
	WS_SUBSCRIPTIONS,
	WS_SYNC_TOPIC_EPOCH,
	authorizeDerivedSubscribe,
	isPluginOwnedTopic,
	isSubscriptionSettled,
	membershipUnconfirmed,
	observeSubscriptionRemovals,
	sendBurst,
	waitForPendingSubscribe
} from '../../runtime/utils/ws-symbols.js';
import { describeKind } from '../_shared/value-kind.js';
import { readPluginOptions } from '../_shared/options.js';

/** The keys createReplay reads; anything else draws one unknown-key warning. */
const REPLAY_OPTION_KEYS = new Set(['size', 'maxTopics']);

/** How long the number and the epoch of a topic outlive its messages, and for how many topics. */
const DROPPED_TOPIC_MS = 86_400_000;
const MAX_DROPPED_TOPICS = 10_000;

/** The span in which dropped topics that get messages again are counted for the warning. */
const RETURN_WINDOW_MS = 3_600_000;

/** @typedef {{ epoch: number, seq: number }} Delivery */
/** @typedef {ReturnType<typeof createReplayAuthority>} Authority */

// Shared by every copy of this module, as two of them can serve one topic.
// Custom platforms without a replay authority keep their delivery records in
// `fallback`. A plain publisher may use a cursor read while a worker is
// running. `standalone` retires that number separately, without advancing the
// worker's epoch.
const fallbackAuthority = /* @__PURE__ */ (() => replayServers.fallback ??= createReplayAuthority(null))();
const standaloneAuthority = /* @__PURE__ */ (() => replayServers.standalone ??= createReplayAuthority(null, true))();

/** @returns {Authority | null} */
function globalAuthority() {
	const advertised = /** @type {any} */ (globalThis)[WS_REPLAY_AUTHORITY];
	return advertised && typeof advertised.delivered === 'function' ? advertised : null;
}

/** @param {any} platform @param {boolean} [knownSync] @returns {Authority | null} */
function authorityFor(platform, knownSync = false) {
	if (platform == null) return null;
	try {
		const own = platform[WS_REPLAY_AUTHORITY];
		if (own && typeof own.delivered === 'function') return own;
		if ((knownSync || typeof platform[WS_SYNC_TOPIC_EPOCH] === 'function') && typeof platform.topicEpoch === 'function') {
			return fallbackAuthority;
		}
	} catch { /* throwing platform accessor */ }
	return null;
}

/**
 * The epoch `authority` currently advertises for `topic`. Built-in authorities
 * answer from their own source without consulting a foreign or partial platform;
 * custom platforms without a source fail closed to `failClosedEpoch` when the
 * platform cannot be queried.
 * @param {Authority} authority
 * @param {string} topic
 * @param {any} platform
 * @param {number | undefined} [failClosedEpoch]
 * @returns {number | undefined}
 */
function answeredFor(authority, topic, platform, failClosedEpoch = undefined) {
	if (typeof authority.topicEpoch === 'function') {
		try {
			const epoch = authority.topicEpoch(topic);
			if (Number.isInteger(epoch) && epoch >= 0 && epoch <= 0xffffffff) return epoch;
		} catch { /* fall back to failClosedEpoch */ }
		return failClosedEpoch;
	}
	if (platform != null && authorityFor(platform) === authority) {
		const epoch = platformTopicEpoch(platform, topic);
		if (epoch !== undefined) return epoch;
	}
	return failClosedEpoch;
}

/**
 * Release the platform epochs of rings belonging to a replay buffer that was
 * garbage-collected without calling `clear()`.
 * @type {FinalizationRegistry<Map<string, TopicState>>}
 */
const abandonedBuffers = /* @__PURE__ */ new FinalizationRegistry((heldTopics) => {
	try {
		for (const [topic, state] of heldTopics) {
			const delivery = state.delivery;
			if (delivery === null || state.authority === null) continue;
			state.delivery = null;
			try { state.authority.abandon(topic, delivery, state.epoch); } catch { /* best effort */ }
		}
	} finally {
		heldTopics.clear();
	}
});

// A synchronous platform callback can start a replacement buffer before
// returning. Reserve the proposed cursor across that callback without
// committing it on refusal. Only nested fan-out needs a stack allocation.
/** @typedef {Delivery & { topic: string, authority: Authority | null, platform: any, previous: Reservation | null, superseded: boolean, ring?: ReplayRing, event?: string, data?: unknown }} Reservation */
// `replayServers.inFlight` is the innermost one, whichever copy made it.
/** @param {TopicState} state @param {any} platform @param {string} event @param {unknown} data */
function reserveDelivery(state, platform, event, data) {
	// The outer ring already holds the in-flight number. A nested call
	// can revisit this same ring, so it needs an independent stack link.
	if (replayServers.inFlight === null) {
		state.platform = platform;
		return replayServers.inFlight = state;
	}
	return replayServers.inFlight = {
		ring: state,
		event,
		data,
		topic: state.topic,
		epoch: state.epoch,
		seq: state.seq,
		authority: state.authority,
		platform,
		previous: replayServers.inFlight,
		superseded: false
	};
}

/** @param {Reservation} current */
function releaseDelivery(current) {
	replayServers.inFlight = current.previous;
	current.previous = null;
	current.platform = null;
	if (current.superseded) current.superseded = false;
}

/**
 * Whether an in-flight reservation shares an epoch scope with `(authority, platform)`.
 * Built-in servers each own a distinct authority; custom platforms using the
 * shared fallback authority coordinate within that fallback authority, and
 * plain platforms without an authority coordinate only by object identity.
 * @param {Reservation} pending
 * @param {Authority | null} authority
 * @param {any} platform
 */
function sameReservationScope(pending, authority, platform) {
	if (authority !== null && pending.authority === authority) return true;
	return platform != null && pending.platform === platform;
}

/**
 * A nested send or rotation has taken over this topic. An outer send
 * finishing later must not restore its older generation.
 * @param {Reservation | null} pending @param {string} topic @param {number} epoch @param {Authority | null} authority @param {any} platform
 */
function supersedePending(pending, topic, epoch, authority, platform) {
	for (; pending !== null; pending = pending.previous) {
		if (pending.topic === topic && pending.epoch !== epoch && sameReservationScope(pending, authority, platform)) {
			pending.superseded = true;
		}
	}
}

/**
 * Keep a compact sequence record without retaining the ring or its payload.
 * @param {TopicState} state @param {number} seq @param {any} [platform] @param {boolean} [skipLookup]
 */
function rememberDelivery(state, seq, platform, skipLookup = false) {
	const authority = state.authority;
	if (authority === null) return;
	const epoch = state.epoch;
	const current = state.delivery;
	if (current !== null && current.active && current.epoch === epoch) {
		if (seq > current.seq) current.seq = seq;
		return;
	}
	const keepEnded = skipLookup && typeof authority.topicEpoch !== 'function';
	const answered = !keepEnded && authority.deliveries.has(state.topic)
		? answeredFor(authority, state.topic, platform)
		: undefined;
	// A re-entrant platform.topicEpoch getter can record, rotate or retire this ring.
	if (state.epoch !== epoch || state.authority !== authority) return;
	const after = state.delivery;
	if (after !== null && after.active && after.epoch === epoch) {
		if (seq > after.seq) after.seq = seq;
		return;
	}
	const recorded = authority.record(state.topic, epoch, seq, answered, keepEnded);
	if (state.retired) {
		authority.release(state.topic, recorded, answeredFor(authority, state.topic, platform, recorded.epoch));
		return;
	}
	state.delivery = recorded;
}

/**
 * Release a ring's delivery record once the ring has retired or moved authority.
 * @param {TopicState} state @param {any} [platform]
 */
function releaseStateDelivery(state, platform) {
	const delivery = state.delivery;
	const authority = state.authority;
	if (delivery === null || authority === null) return;
	state.delivery = null;
	authority.release(state.topic, delivery, answeredFor(authority, state.topic, platform, delivery.epoch));
}

/**
 * The platform's epoch for `topic` when the platform keeps one in step with
 * its buffers, else undefined.
 * @param {any} platform
 * @param {string} topic
 * @returns {number | undefined}
 */
function platformTopicEpoch(platform, topic) {
	if (platform == null) return undefined;
	try {
		if (typeof platform[WS_SYNC_TOPIC_EPOCH] !== 'function' || typeof platform.topicEpoch !== 'function') return undefined;
		const epoch = platform.topicEpoch(topic);
		return Number.isInteger(epoch) && epoch >= 0 && epoch <= 0xffffffff ? epoch : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether a buffer already delivered `firstSeq` or a later seq on `topic`
 * under `epoch`, so a sequence starting at `firstSeq` must not reuse it.
 * @param {string} topic
 * @param {number} epoch
 * @param {number} firstSeq
 * @param {Authority | null} authority
 * @param {any} [platform]
 * @param {TopicState} [forwarded] A ring whose own row in flight does not count.
 */
function namesDeliveredSequence(topic, epoch, firstSeq, authority, platform = null, forwarded = undefined) {
	for (let pending = replayServers.inFlight; pending !== null; pending = pending.previous) {
		if (pending.topic === topic && pending.epoch === epoch && pending.seq >= firstSeq && sameReservationScope(pending, authority, platform) &&
			(forwarded === undefined || (pending !== forwarded && pending.ring !== forwarded))) return true;
	}
	return authority !== null && authority.delivered(topic, epoch, firstSeq);
}

/** The answer of `copyPlain` for a value it leaves to the JSON text. */
const NOT_PLAIN = Symbol('not plain');

/**
 * Copy plain data in its JSON form without writing the text: strings, numbers,
 * booleans, null, arrays, dates and objects without a class. Everything else,
 * and data nested deeper than `depth`, is NOT_PLAIN.
 *
 * @param {any} value
 * @param {number} depth
 * @returns {any} undefined where an object leaves the field out
 */
function copyPlain(value, depth) {
	if (typeof value === 'string' || typeof value === 'boolean' || value == null) return value;
	if (typeof value === 'number') return Number.isFinite(value) ? value + 0 : null;
	if (typeof value !== 'object' || depth === 0) return NOT_PLAIN;
	const proto = Object.getPrototypeOf(value);
	if (proto === Date.prototype) return copyPlain(value.toJSON(), depth - 1);
	if (value.toJSON !== undefined) return NOT_PLAIN;
	if (Array.isArray(value)) {
		const list = [];
		for (let i = 0; i < value.length; i++) {
			const item = copyPlain(value[i], depth - 1);
			if (item === NOT_PLAIN) return NOT_PLAIN;
			list.push(item === undefined ? null : item);
		}
		return list;
	}
	if (proto !== Object.prototype) return NOT_PLAIN;
	/** @type {Record<string, any>} */
	const copy = {};
	for (const key of Object.keys(value)) {
		const field = key === '__proto__' ? NOT_PLAIN : copyPlain(value[key], depth - 1);
		if (field === NOT_PLAIN) return NOT_PLAIN;
		if (field !== undefined) copy[key] = field;
	}
	return copy;
}

/**
 * What a row keeps of the published data: its JSON form, taken now, so later
 * changes to the object cannot reach it and a recovering client gets what the
 * live frame carried. A structured clone would drop the object's class and with
 * it a `toJSON` that hides fields.
 *
 * @param {unknown} data
 * @returns {unknown}
 */
function captureData(data) {
	try {
		const copy = copyPlain(data, 32);
		return copy === NOT_PLAIN ? JSON.parse(envelopeData(data)) : copy ?? null;
	} catch (error) {
		// No JSON form. Data that cannot be copied at all is refused here. The rest
		// goes on to the platform, whose own error decides the outcome; if the row
		// stays all the same, it holds null rather than fields nobody was sent.
		if (typeof data === 'object') {
			try { structuredClone(data); } catch { throw error; }
		}
		return null;
	}
}

const TOPIC_PREFIX = '__replay:';

/** Bounded concurrent in-flight replay requests per connection to prevent waiter exhaustion. */
const MAX_INFLIGHT_REPLAYS_PER_CONNECTION = 64;

/** Maximum length in UTF-16 code units for a wire-echoed replay reqId string. */
const MAX_REQ_ID_LENGTH = 256;

/**
 * Per-connection count of currently suspended/in-flight handleReplay calls.
 * @type {WeakMap<object, number>}
 */
const inflightReplays = new WeakMap();

/** Shared decoder for raw ArrayBuffer fallback in hooks.message. */
const FALLBACK_DECODER = new TextDecoder();

/**
 * Whether `ws` holds confirmed logical membership in `topic` (not an
 * unconfirmed mid-await install and not a closed or settled socket).
 * @param {any} ws
 * @param {string} topic
 * @returns {boolean}
 */
function hasConfirmedMembership(ws, topic) {
	if (isSubscriptionSettled(ws)) return false;
	let ud;
	try { ud = ws?.getUserData?.(); } catch { return false; }
	if (!ud) return false;
	const subs = ud[WS_SUBSCRIPTIONS];
	return subs instanceof Set && subs.has(topic) && !membershipUnconfirmed(ud, topic);
}

/**
 * The reason a replay of `topic` is refused when the connection does not hold
 * confirmed membership in it.
 * @param {string} topic
 * @returns {'INVALID_TOPIC' | 'FORBIDDEN'}
 */
function unheldReplayReason(topic) {
	const isDoubleUnderscore = topic.charCodeAt(0) === 95 && topic.charCodeAt(1) === 95;
	return (!isPluginOwnedTopic(topic) && isDoubleUnderscore) ? 'INVALID_TOPIC' : 'FORBIDDEN';
}

/**
 * Keep only bounded wire-valid request correlation ids (short string or finite number).
 * @param {unknown} reqId
 * @returns {number | string | undefined}
 */
function sanitizeReqId(reqId) {
	if (typeof reqId === 'string') return reqId.length <= MAX_REQ_ID_LENGTH ? reqId : undefined;
	return (typeof reqId === 'number' && Number.isFinite(reqId)) ? reqId : undefined;
}

/**
 * Send the terminal `__replay:{topic}` `denied` event, echoing `reqId` only
 * when the request supplied one.
 * @param {any} ws
 * @param {string} topic
 * @param {import('../../index.js').Platform} platform
 * @param {string} code
 * @param {number | string | undefined} reqId
 */
function sendReplayDenied(ws, topic, platform, code, reqId) {
	const payload = reqId !== undefined ? { code, reqId } : { code };
	try { platform.send(ws, TOPIC_PREFIX + topic, 'denied', payload); } catch { /* closed socket */ }
}

/**
 * Authorize a client-initiated replay request for `topic`, fail-closed.
 * Waits for any in-flight subscribe on `(ws, topic)` to settle so a replay
 * sent immediately behind a subscribe observes the landed grant without
 * granting anything on its own.
 * @param {any} ws
 * @param {string} topic
 * @param {import('../../index.js').Platform} platform
 * @returns {Promise<string | null>}
 */
async function checkReplayAdmission(ws, topic, platform) {
	if (typeof topic !== 'string' || topic.length === 0 || topic.startsWith(TOPIC_PREFIX)) {
		return 'INVALID_TOPIC';
	}
	if (!platform || typeof platform.checkSubscribe !== 'function') return 'FORBIDDEN';
	await waitForPendingSubscribe(ws, topic);
	const unheldReason = unheldReplayReason(topic);
	if (!hasConfirmedMembership(ws, topic)) return unheldReason;

	let reason = null;
	const allowed = await authorizeDerivedSubscribe(ws, topic, async () =>
		(reason = await platform.checkSubscribe(ws, topic, { requireGrant: true }))
	);
	if (!allowed) return typeof reason === 'string' ? reason : 'FORBIDDEN';
	if (!hasConfirmedMembership(ws, topic)) return unheldReason;
	return null;
}

/**
 * @typedef {(event: string, data?: unknown) => boolean} ReplaySend
 * @typedef {(reqId: number | string | undefined, send: ReplaySend) => void | Promise<void>} ReplayAdmittedHandler
 */

/**
 * Admit a client-initiated replay, then let an external store serve it.
 * The callback runs only after the same admission decision as handleReplay;
 * it receives the bounded request id to echo on the store's own responses,
 * and a `send` that delivers a `__replay:{topic}` frame only while the
 * membership admission saw still stands. Resolves to the denial reason when
 * `send` refused a frame for that.
 * Accepts `(ws, topic, platform, reqId, callback)` or `(ws, topic, platform, callback)`.
 * @param {any} ws
 * @param {string} topic
 * @param {import('../../index.js').Platform} platform
 * @param {number | string | undefined | ReplayAdmittedHandler} reqIdOrCallback
 * @param {ReplayAdmittedHandler} [maybeCallback]
 * @returns {Promise<string | null>}
 */
export async function authorizeReplay(ws, topic, platform, reqIdOrCallback, maybeCallback) {
	let reqId;
	let replay;
	if (typeof reqIdOrCallback === 'function' && maybeCallback === undefined) {
		reqId = undefined;
		replay = reqIdOrCallback;
	} else {
		reqId = reqIdOrCallback;
		replay = maybeCallback;
	}
	if (typeof replay !== 'function') throw new TypeError('replay: callback must be a function');
	if (typeof topic !== 'string' || topic.length === 0) return 'INVALID_TOPIC';
	if (!platform || typeof platform.send !== 'function') return 'FORBIDDEN';
	const safeReqId = sanitizeReqId(reqId);
	if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) {
		sendReplayDenied(ws, topic, platform, 'FORBIDDEN', safeReqId);
		return 'FORBIDDEN';
	}
	const active = inflightReplays.get(ws) ?? 0;
	if (active >= MAX_INFLIGHT_REPLAYS_PER_CONNECTION) {
		sendReplayDenied(ws, topic, platform, 'RATE_LIMITED', safeReqId);
		return 'RATE_LIMITED';
	}
	inflightReplays.set(ws, active + 1);
	try {
		let denial;
		try {
			denial = await checkReplayAdmission(ws, topic, platform);
		} catch {
			denial = 'FORBIDDEN';
		}
		if (denial !== null) {
			sendReplayDenied(ws, topic, platform, denial, safeReqId);
			return denial;
		}
		// The store's own read can outlast the membership admission saw: an
		// unsubscribe, a revocation or a close can land while it is in flight,
		// a window the in-memory buffer never opens because it sends in the
		// same turn. `send` re-checks confirmed membership before every frame,
		// and refuses for good once that membership has ended, even if a new
		// one began after it: the revoked request gets its terminal `denied`
		// once, and nothing more of its history.
		let ended = false;
		let settled = false;
		/** @type {string | null} */
		let refused = null;
		const stopObserving = observeSubscriptionRemovals(ws, (removed) => {
			if (removed === null || removed === topic) ended = true;
		});
		if (stopObserving === null) ended = true;
		/** @type {ReplaySend} */
		const send = (event, data) => {
			if (settled) throw new Error('replay: send called after the replay callback settled');
			if (refused !== null) return false;
			if (ended || !hasConfirmedMembership(ws, topic)) {
				refused = unheldReplayReason(topic);
				sendReplayDenied(ws, topic, platform, refused, safeReqId);
				return false;
			}
			platform.send(ws, TOPIC_PREFIX + topic, event, data);
			return true;
		};
		try {
			await replay(safeReqId, send);
		} finally {
			settled = true;
			stopObserving?.();
		}
		return refused;
	} finally {
		const next = (inflightReplays.get(ws) ?? 1) - 1;
		if (next <= 0) inflightReplays.delete(ws);
		else inflightReplays.set(ws, next);
	}
}

/** platform.publish options a replay publish refuses by name; any other unknown key stays unnamed. */
const PLATFORM_PUBLISH_KEYS = new Set(['relay', 'compress', 'jitterMs']);

/**
 * Capabilities of buffers returned by createReplay. Check the installed
 * buffer's features when the application can supply its own provider.
 *
 * - `callerSeq`: `publish(..., { seq })` stores and stamps the caller's seq.
 *   A buffer without the flag ignores the fifth argument and numbers the
 *   topic from its own counter.
 */
export const features = /* @__PURE__ */ Object.freeze({ callerSeq: true });

/**
 * @typedef {Object} ReplayOptions
 * @property {number} [size=1000] - Max messages per topic in the ring buffer
 * @property {number} [maxTopics=100] - Max number of topics that keep their messages (the least recently used one loses them on overflow)
 */

/**
 * @typedef {Object} BufferedMessage
 * @property {number} seq - Sequence number
 * @property {string} topic - Topic name
 * @property {string} event - Event name
 * @property {unknown} data - Event payload
 */

/**
 * @typedef {Object} ReplayRing
 * @property {number} seq - The topic's current sequence number
 * @property {number} epoch - The generation of that sequence
 * @property {BufferedMessage[] | null} buf - Ring buffer storage, null while the topic is dropped
 * @property {number} start - Index of the oldest message
 * @property {number} len - Messages held
 */

// Counter topics retain the original ring layout. Only a caller-numbered
// generation owns this floor, including when its value is zero.
const CALLER_FLOOR = Symbol('replay.caller-floor');
/** @typedef {ReplayRing & Reservation & { retired: boolean, authority: Authority | null, delivery: import('../../runtime/utils/epoch.js').ReplayDelivery | null, older: TopicState | null, newer: TopicState | null, forgetAt: number, [CALLER_FLOOR]?: number }} TopicState */

/**
 * @typedef {Object} ReplayRead
 * @property {BufferedMessage[]} events - Buffered messages after the cursor, oldest first
 * @property {number} seq - The topic's current sequence number
 * @property {number} epoch - The topic's current generation
 * @property {boolean} complete - True only when `events` is every message after the cursor
 */

/**
 * @typedef {Object} ReplayPublishOptions
 * @property {number | bigint} [seq] - The application's own sequence number,
 *   stored and stamped instead of the buffer's counter. Strictly increasing per
 *   topic name, above every seq already issued for it; holes allowed. The
 *   first publish of a buffer generation decides whether a topic is numbered
 *   by the caller or by the buffer.
 */

/**
 * The result of one publish attempt. `broadcasted` is null when a throw leaves
 * partial delivery unknown. A false broadcast is a completed platform call.
 * Invalid options, sequences, platform access and copy failures throw before
 * the attempt. A platform throw, including a serialization failure, goes in
 * the outcome's error field. Never repeat an uncertain delivery.
 *
 * @typedef {Object} ReplayPublishOutcome
 * @property {'committed' | 'storage-rejected' | 'degraded' | 'fanout-failed' | 'retention-failed' | 'indeterminate'} outcome
 * @property {boolean | null} persisted - Whether storage committed; null when a lost acknowledgement leaves it unknown
 * @property {boolean | null} broadcasted - The legacy boolean fan-out answer, or null for ambiguous/partial transport
 * @property {'storage' | 'retention' | 'fanout' | 'complete'} phase - The phase that produced this outcome
 * @property {number} [seq] - The attempted or committed replay sequence, when known
 * @property {unknown} [error] - The operational error, when this is not a plain commit
 */

/**
 * @typedef {Object} ReplayBuffer
 * @property {typeof features} features - Capabilities of this buffer.
 * @property {(platform: import('../../index.js').Platform, topic: string, event: string, data?: unknown, options?: ReplayPublishOptions) => ReplayPublishOutcome} publish -
 *   Publish a message through the buffer. Stores it with a sequence number, then
 *   reports the storage and delivery results of one platform.publish() call.
 *   With `{ seq }` the caller's seq is stored and stamped; mixing numberings on
 *   a topic throws `REPLAY_SEQ_MODE`, a seq that does not increase throws
 *   `REPLAY_SEQ_NOT_INCREASING`, and malformed options or a seq that is not a
 *   positive safe integer throw a TypeError. When it throws, no seq is used up,
 *   nothing is stored or sent, and no other topic is dropped.
 * @property {(topic: string) => number} seq -
 *   Get the current sequence number for a topic. Returns 0 if no messages have
 *   been published to this topic. Use this in your load() function to pass the
 *   current position to the client.
 * @property {(topic: string) => number} currentEpoch -
 *   Get the generation of a topic's sequence space. It changes whenever the
 *   topic's sequence restarts (the topic is cleared or forgotten, or the process
 *   restarts), so a cursor that carries it next to its seq can tell a
 *   restarted sequence from the one it was read from.
 * @property {(topic: string) => number} cachedEpoch -
 *   Synchronous read of the same generation. Identical to currentEpoch here;
 *   backends whose generation lives in a remote store answer it from cache.
 * @property {(topic: string, since: number, epoch?: number) => BufferedMessage[] | null} since -
 *   Get all buffered messages for a topic after a given sequence number.
 *   Returns an empty array if the sequence is current or the topic has no buffer.
 *   With `epoch`, returns null when it is not the topic's current generation,
 *   on a caller-numbered topic too (where read() ignores the epoch), and when
 *   the buffer has lost a message after the cursor.
 * @property {(topic: string, sinceSeq: number, epoch?: number) => ReplayRead} read -
 *   Read the run after a cursor together with the topic's current seq and
 *   generation, and whether that run is the complete recovery of the cursor.
 * @property {(ws: any, topic: string, sinceSeq: number, platform: import('../../index.js').Platform, reqId?: number | string, epoch?: number, event?: string) => void} replay -
 *   Send buffered messages to a single connection. Call this from trusted
 *   server code (such as a `resume` hook) once access has already been
 *   established. Sends each missed message to `__replay:{topic}` with the
 *   sequence number embedded, then an end marker. An `epoch` that is not the
 *   topic's current generation sends a terminal rehydrate with the current epoch.
 *   With `event`, the end marker is truncated unless the buffer still holds a
 *   message of that name at `sinceSeq`.
 * @property {(ws: any, topic: string, sinceSeq: number, platform: import('../../index.js').Platform, reqId?: number | string, epoch?: number, event?: string) => Promise<string | null>} handleReplay -
 *   Authorize a client-initiated replay request fail-closed and serve the
 *   buffered history. Waits for any in-flight subscribe on `(ws, topic)` to
 *   settle, requires confirmed membership on `(ws, topic)` before and after
 *   authorization, and verifies access through `platform.checkSubscribe(ws, topic,
 *   { requireGrant: true })`. On refusal, sends a terminal
 *   `__replay:{topic}` `denied` event carrying `{ code, reqId? }` and returns
 *   the denial code string; on allow, serves the replay and returns `null`.
 * @property {{ message: (ws: any, ctx: { data?: any, msg?: any, platform: import('../../index.js').Platform }) => true | undefined }} hooks -
 *   Ready-made WebSocket message hook that intercepts `{ type: 'replay' }`
 *   frames and dispatches them through `handleReplay`. Returns `true` when it
 *   owns the frame so it can be chained in a shared `message` handler.
 * @property {() => void} clear -
 *   Clear all buffers and reset all sequence numbers. A caller-numbered
 *   topic does not restart its numbering: its next seq must still be above
 *   every seq already issued for that topic name.
 * @property {(topic: string) => void} clearTopic -
 *   Clear the buffer and reset the sequence number for a single topic. A
 *   caller-numbered topic does not restart its numbering: its next seq must
 *   still be above every seq already issued for that topic name.
 */

/**
 * Create a replay buffer.
 *
 * @param {ReplayOptions} [options]
 * @returns {ReplayBuffer}
 *
 * @example
 * ```js
 * // src/lib/server/replay.js - shared instance
 * import { createReplay } from 'svelte-adapter-uws/plugins/replay';
 * export const replay = createReplay({ size: 500 });
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js
 * import { replay } from '#lib/server/replay.js';
 *
 * // Authorizes each replay request (waiting for any in-flight subscribe on the
 * // same topic to settle) and replies with `__replay:{topic}` `denied` on refusal.
 * export const { message } = replay.hooks;
 * ```
 *
 * @example
 * ```js
 * // +page.server.js
 * import { replay } from '#lib/server/replay.js';
 *
 * export async function load({ platform }) {
 *   const messages = await db.getRecentMessages();
 *   return { messages, seq: replay.seq('chat') };
 * }
 * ```
 *
 * @example
 * ```js
 * // +page.server.js (form action that publishes)
 * import { replay } from '#lib/server/replay.js';
 *
 * export const actions = {
 *   send: async ({ request, platform }) => {
 *     const data = Object.fromEntries(await request.formData());
 *     const msg = await db.createMessage(data);
 *     const result = replay.publish(platform, 'chat', 'created', msg);
 *     if (result.outcome !== 'committed') throw result.error;
 *   }
 * };
 * ```
 */
export function createReplay(options = {}) {
	// null means "not set" for every option, as in the adapter's own config.
	options = readPluginOptions(options, {
		factory: 'createReplay',
		types: 'ReplayOptions in svelte-adapter-uws/plugins/replay',
		known: REPLAY_OPTION_KEYS
	});
	// The buffer and its sequence counter live in this worker's memory. In a
	// multi-worker runtime every worker would hold a divergent history and a
	// divergent counter for the same topic, so a resuming client gap-fills
	// against whichever worker answers - refusing at creation turns that
	// silent divergence into a startup error with the fix in hand.
	if (Number.isInteger(workerData?.totalWorkers) && workerData.totalWorkers > 1) {
		throw new Error(
			'replay: the in-memory replay buffer is per-worker, so a multi-worker ' +
			'runtime serves divergent histories for the same topic. Use the ' +
			'shared-backend replay from svelte-adapter-uws-extensions, or run a ' +
			'single worker.'
		);
	}
	if (options.size !== undefined) {
		if (typeof options.size !== 'number' || options.size < 1 || !Number.isInteger(options.size)) {
			throw new Error(`replay: size must be a positive integer, got ${describeKind(options.size)}`);
		}
	}
	if (options.maxTopics !== undefined) {
		if (typeof options.maxTopics !== 'number' || options.maxTopics < 1 || !Number.isInteger(options.maxTopics)) {
			throw new Error(`replay: maxTopics must be a positive integer, got ${describeKind(options.maxTopics)}`);
		}
	}

	const maxSize = options.size || 1000;
	const maxTopics = options.maxTopics || 100;

	/**
	 * Per-topic state: sequence counter + ring buffer + the generation of
	 * that sequence. A caller-numbered generation keeps a private floor.
	 * That floor is the highest seq the buffer cannot vouch for: on a
	 * caller-numbered topic, the seq before the generation's first message,
	 * raised to every seq the ring overwrites. Counter-numbered topics keep
	 * only the ring itself.
	 * @type {Map<string, TopicState>}
	 */
	const topics = new Map();

	// When a topic has no ring in this buffer, every reader, replay() and the
	// first publish resolve the platform's own epoch (explicit, last used, or
	// the process-advertised authority) so subscribe acks, reads and the first
	// numbered frame agree on one value. A buffer without a coordinating
	// platform - or one whose platform epoch was already numbered by another
	// live ring - falls back to its own keyed Feistel counter token. Keys and
	// start come from the runtime RNG, so a seeded harness reproduces them.
	const roundKeys = [randomU32(), randomU32(), randomU32(), randomU32()];
	abandonedBuffers.register(roundKeys, topics);
	let restarts = randomU32();
	/**
	 * Four-round Feistel permutation of a 32-bit counter: a bijection, so
	 * distinct counters give distinct tokens.
	 * @param {number} n
	 * @returns {number}
	 */
	function token(n) {
		let l = n >>> 16, r = n & 0xffff;
		for (let i = 0; i < 4; i++) {
			const k = roundKeys[i];
			const f = (Math.imul(r ^ k, 0x45d9f3b) >>> 16) ^ (k >>> 16);
			const next = l ^ (f & 0xffff);
			l = r;
			r = next;
		}
		return ((l << 16) | r) >>> 0;
	}
	let vacantEpoch = token(restarts);
	/** @type {import('../../runtime/utils/epoch.js').StartupEpoch | null} */
	let startup = null;
	/** @type {Authority | null} */
	let observedAuthority = null;

	// A provider may publish through this same buffer while looking up an
	// epoch. A nested first write uses our vacant token without calling back.
	const resolvingEpochs = [];

	/**
	 * Resolve the epoch and authority for a topic with no ring in this buffer.
	 * @param {string} topic
	 * @param {any} [platform]
	 * @param {number} [firstSeq]
	 * @param {TopicState} [forwarded] The ring awaiting its first forwarded frame.
	 * @returns {{ epoch: number, authority: Authority | null }}
	 */
	function resolveVacant(topic, platform = null, firstSeq = 1, forwarded = undefined) {
		/** @type {Authority | null} */
		let authority;
		/** @type {Authority | null} */
		let observed = null;
		/** @type {number | undefined} */
		let epoch;
		// A server that has closed no longer speaks for the topic if another runs.
		const source = platform ?? (authorityFor(lastPlatform)?.closed && globalAuthority() !== null ? null : lastPlatform);
		if (source != null) {
			authority = authorityFor(source);
			// A later publisher that hides its server numbers under the epoch of this one.
			if (typeof authority?.topicEpoch === 'function') observedAuthority = authority;
			if (!resolvingEpochs.includes(topic)) {
				resolvingEpochs.push(topic);
				try {
					epoch = platformTopicEpoch(source, topic);
				} finally {
					resolvingEpochs.pop();
				}
				const nested = topics.get(topic);
				if (nested && nested !== forwarded) return { epoch: nested.epoch, authority: nested.authority };
				// An unknown publisher keeps a cursor returned before its
				// first write. Only a forwarded write joins the worker.
				if (epoch === undefined) {
					observed = authority ?? observedAuthority ?? startup?.authority ?? null;
					if (platform === null) authority = observed;
					if (observed !== null) epoch = answeredFor(observed, topic, null);
				}
			}
		} else {
			// A server can close and reopen in the same worker. Ask the same
			// authority again so a bump while closed still wins.
			authority = globalAuthority() ?? observedAuthority ?? startup?.authority ?? null;
			if (authority !== null && typeof authority.topicEpoch === 'function') {
				observedAuthority = authority;
				epoch = answeredFor(authority, topic, null);
			}
		}
		if (epoch !== undefined && namesDeliveredSequence(topic, epoch, firstSeq, authority ?? observed, source)) {
			epoch = undefined;
		}
		// A publisher that hides its server may have numbered rows under the epoch
		// it borrowed, so every first row asks for those as well.
		if (epoch !== undefined) {
			if (namesDeliveredSequence(topic, epoch, firstSeq, standaloneAuthority, null, forwarded)) epoch = undefined;
			else if (authority === null && (source == null || observed !== null)) authority = standaloneAuthority;
		}
		// A standalone publisher can take our token implicitly or return
		// it from topicEpoch(). Neither permits a later server to reuse it.
		if (source != null && startup?.authority === null && (epoch === undefined || epoch === startup.epoch)) {
			startup.active = false;
			startup = null;
		}
		if (epoch === undefined) {
			// Once advertised, this token belongs to the platform. Another
			// buffer can consume and retire it before our first publish.
			if (startup?.authority) nextVacantEpoch(vacantEpoch);
			// Recheck our own vacant token too: replay() can advertise it to
			// another buffer, which may have numbered this topic under it.
			if (namesDeliveredSequence(topic, vacantEpoch, firstSeq, authority ?? observed, source)) {
				nextVacantEpoch(vacantEpoch);
			}
			return { epoch: vacantEpoch, authority };
		}
		return { epoch, authority };
	}

	// Only reads that return a generation can give the caller a cursor.
	// since() checks a supplied generation without reserving one of its own.
	function readVacantEpoch(topic) {
		let { epoch, authority } = resolveVacant(topic);
		if (authority?.tell?.(topic)) ({ epoch, authority } = resolveVacant(topic));
		if (lastPlatform === null && authority === null) {
			startup ??= { epoch, active: true, authority: null };
			reserveStartupEpoch(topic, startup);
		}
		return epoch;
	}

	function freshEpoch(avoid) {
		let next;
		do {
			restarts = (restarts + 1) >>> 0;
			next = token(restarts);
		} while (avoid !== undefined && (typeof avoid === 'number' ? next === avoid : avoid.has(next)));
		return next;
	}

	function nextVacantEpoch(avoid) {
		if (startup !== null) {
			observedAuthority ??= startup.authority;
			startup.active = false;
			startup = null;
		}
		vacantEpoch = freshEpoch(avoid);
		return vacantEpoch;
	}

	// The platform the last publish went through, so a drop outside publish
	// (clear, clearTopic) can still repudiate the transport-level offsets
	// clients recorded for the topic. Unset until something was published,
	// and nothing can be dropped before that.
	/** @type {import('../../index.js').Platform | null} */
	let lastPlatform = null;

	function syncPlatformEpoch(platform, topic, epoch, state = undefined, reservation = undefined) {
		try {
			// A provider getter can replace the topic or rotate its epoch.
			const direct = platform?.[WS_SYNC_TOPIC_EPOCH];
			const live = state ?? topics.get(topic);
			// A wrapper cannot set it, the server its frames reached can.
			const sync = direct ?? live?.authority?.sync;
			if (reservation?.superseded || (live && (live.retired || live.epoch !== epoch))) return false;
			if (typeof sync === 'function') {
				if (live) {
					const skipLookup = resolvingEpochs.includes(topic);
					rememberDelivery(live, live.seq, platform, skipLookup);
					if (live.retired || reservation?.superseded || live.epoch !== epoch) return false;
					const authority = authorityFor(platform, typeof direct === 'function');
					if (authority !== null && authority !== live.authority) {
						const keepEnded = skipLookup && typeof authority.topicEpoch !== 'function';
						const answered = !keepEnded && authority.deliveries.has(topic) ? answeredFor(authority, topic, platform) : undefined;
						if (live.retired || reservation?.superseded || live.epoch !== epoch) return false;
						const oldAuthority = live.authority;
						const oldDelivery = live.delivery;
						live.authority = authority;
						live.delivery = authority.record(topic, epoch, live.seq, answered, keepEnded);
						if (oldDelivery !== null && oldAuthority !== null) {
							oldAuthority.release(topic, oldDelivery, answeredFor(oldAuthority, topic, platform, oldDelivery.epoch));
						}
						if (live.retired || reservation?.superseded || live.epoch !== epoch) return false;
					}
					supersedePending(replayServers.inFlight, topic, epoch, live.authority ?? authority, platform);
				}
				sync.call(platform, topic, epoch);
				return true;
			}
		} catch { /* best effort */ }
		return false;
	}

	// A bump callback can itself publish the first row of the next generation.
	function resetPlatformEpoch(platform, topic, state) {
		if (!topics.has(topic)) {
			const current = platformTopicEpoch(platform, topic);
			if (current === undefined || current === state.epoch) {
				try {
					const bump = platform?.bumpTopicEpoch;
					if (typeof bump === 'function') bump.call(platform, topic);
				} catch { /* fall through to sync fallback */ }
				// If the platform has no bumpTopicEpoch, or its bump threw or did
				// not move topicEpoch off the retired generation, advance it via
				// the sync slot so cold subscribers and replacement buffers stop
				// observing the retired value.
				if (!topics.has(topic) && current !== undefined && platformTopicEpoch(platform, topic) === state.epoch) {
					try {
						const sync = platform?.[WS_SYNC_TOPIC_EPOCH];
						if (typeof sync === 'function') sync.call(platform, topic, vacantEpoch);
					} catch { /* the replay epoch still moved */ }
				}
			}
		}
		releaseStateDelivery(state, platform);
	}

	function restarted(state, platform) {
		state.retired = true;
		nextVacantEpoch(state.epoch);
		resetPlatformEpoch(platform, state.topic, state);
	}

	/** @type {TopicState | null} */
	let oldest = null;
	/** @type {TopicState | null} */
	let newest = null;

	/** @param {TopicState} state */
	function appendTopic(state) {
		state.older = newest;
		if (newest !== null) newest.newer = state;
		else oldest = state;
		newest = state;
	}

	/** @param {TopicState} state */
	function unlinkTopic(state) {
		const { older, newer } = state;
		if (older !== null) older.newer = newer;
		else oldest = newer;
		if (newer !== null) newer.older = older;
		else newest = older;
		state.older = null;
		state.newer = null;
	}

	/** Promote a non-head topic without rewriting a hash entry. @param {TopicState} state */
	function promoteTopic(state) {
		unlinkTopic(state);
		appendTopic(state);
	}

	// The topics of the map that lost their messages to maxTopics, linked in the
	// order they were dropped. Such a state goes on without a ring: the next
	// message takes the next number in the same epoch, so a reader that has seen
	// everything misses nothing.
	/** @type {TopicState | null} */
	let firstDropped = null;
	/** @type {TopicState | null} */
	let lastDropped = null;
	let droppedCount = 0;

	/** @param {TopicState} state */
	function unlinkDropped(state) {
		const { older, newer } = state;
		if (older !== null) older.newer = newer;
		else firstDropped = newer;
		if (newer !== null) newer.older = older;
		else lastDropped = older;
		state.older = state.newer = null;
		droppedCount--;
	}

	/** The state of a topic, unless the time of a dropped one is over. @param {string} topic */
	function findTopic(topic) {
		const state = topics.get(topic);
		if (state === undefined || state.buf !== null || state.forgetAt > monotonicNow()) return state;
		forgetTopic(state, lastPlatform);
		return topics.get(topic);
	}

	/**
	 * Find a topic for a read and touch it in the LRU order, so topics under
	 * active use are not dropped while cold topics with earlier creation times
	 * are still around. A read does not bring a dropped topic back.
	 * @param {string} topic
	 */
	function touchTopic(topic) {
		const state = findTopic(topic);
		if (state !== undefined && state !== newest && state.buf !== null) promoteTopic(state);
		return state;
	}

	/** End a topic's sequence: the next one starts in another epoch. @param {TopicState} state @param {any} platform */
	function forgetTopic(state, platform) {
		topics.delete(state.topic);
		if (state.buf === null) unlinkDropped(state);
		else unlinkTopic(state);
		restarted(state, platform);
	}

	/**
	 * Drop the messages of a topic and keep its number, its epoch and the name
	 * of its last event. The delivery record stays too, so the platform keeps
	 * the epoch and no other buffer numbers a message under it.
	 * @param {TopicState} state @param {any} platform
	 */
	function dropTopic(state, platform) {
		unlinkTopic(state);
		if (state.len > 0) state.event = state.buf[(state.start + state.len - 1) % maxSize].event;
		state.buf = null;
		state.start = state.len = 0;
		if (state[CALLER_FLOOR] !== undefined) state[CALLER_FLOOR] = state.seq;
		const at = monotonicNow();
		state.forgetAt = at + DROPPED_TOPIC_MS;
		state.older = lastDropped;
		if (lastDropped !== null) lastDropped.newer = state;
		else firstDropped = state;
		lastDropped = state;
		droppedCount++;
		while (firstDropped !== null && (firstDropped.forgetAt <= at || droppedCount > MAX_DROPPED_TOPICS)) forgetTopic(firstDropped, platform);
	}

	// Dropped topics that got a message again within the window. A late message
	// or two on a finished topic say nothing about maxTopics.
	const manyReturns = Math.min(Math.max(maxTopics, 10), 100);
	let returns = 0;
	let returnsUntil = -Infinity;
	function countReturn() {
		if (replayServers.droppedReported) return;
		const at = monotonicNow();
		if (at >= returnsUntil) {
			returnsUntil = at + RETURN_WINDOW_MS;
			returns = 0;
		}
		if (++returns < manyReturns) return;
		replayServers.droppedReported = true;
		const warning = adapterErrorDefinition(ADAPTER_ERROR_IDS.REPLAY_DROPPED_TOPICS);
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: warning.component,
			event: warning.event,
			severity: warning.severity,
			dataClass: 'operational',
			message: warning.problemPrefix,
			attributes: { errorId: warning.id, maxTopics }
		});
	}

	// Topics whose first publish, or the first after a drop, is still inside
	// platform.publish. They do not count against maxTopics and are never picked
	// for dropping until that call ends, so a publish nested inside one that is
	// about to fail neither drops a topic for it nor drops it.
	// Store the outermost key directly. A set is only needed when the
	// platform synchronously publishes the first message of another topic.
	const noPending = Symbol();
	/** @type {string | typeof noPending} */
	let firstPending = noPending;
	/** @type {Set<string> | undefined} */
	let nestedPending;

	/** @param {string} topic @returns {boolean} whether this call has to end it */
	function holdPending(topic) {
		if (firstPending === noPending) firstPending = topic;
		else if (firstPending === topic || nestedPending?.has(topic)) return false;
		else (nestedPending ??= new Set()).add(topic);
		return true;
	}

	/** @param {string} topic @param {boolean} held @param {any} platform */
	function endPending(topic, held, platform) {
		if (held) {
			if (firstPending === topic) firstPending = noPending;
			else nestedPending?.delete(topic);
		}
		evictOverflow(platform, topic);
	}

	/**
	 * Drop least-recently-used topics until at most maxTopics remain in use, not
	 * counting topics whose first publish is still in flight, and never the
	 * topic the room is being made for (maxTopics is at least 1).
	 * @param {import('../../index.js').Platform | null} platform
	 * @param {string} self
	 */
	function evictOverflow(platform, self) {
		let excess = topics.size - droppedCount - maxTopics;
		if (excess <= 0) return;
		if (firstPending === noPending && excess === 1) {
			if (oldest !== null && oldest.topic !== self) return dropTopic(oldest, platform);
		} else if (firstPending !== noPending) {
			if (topics.has(firstPending)) excess--;
			if (nestedPending) for (const name of nestedPending) if (topics.has(name)) excess--;
		}
		while (excess > 0) {
			let evicted = oldest;
			while (evicted !== null && (evicted.topic === self || evicted.topic === firstPending ||
				nestedPending?.has(evicted.topic))) evicted = evicted.newer;
			if (evicted === null) return;
			dropTopic(evicted, platform);
			excess--;
		}
	}

	/**
	 * Read the caller seq from publish options: a plain object whose only own key
	 * is `seq`, holding a positive safe integer, number or bigint, with the
	 * platform's explicit-seq refusal for a magnitude the wire cannot carry.
	 * An absent or undefined `seq` numbers the topic from the counter; an
	 * inherited one is never read, so a polluted prototype cannot switch a
	 * plain `{}` to caller numbering.
	 * @param {unknown} options
	 * @returns {number | undefined}
	 */
	function publishSeq(options) {
		// A plain object only: a Map, an array or a class whose seq is a
		// prototype accessor would hide its seq from the own-key read below and
		// number the topic from the counter without a word.
		const proto = typeof options === 'object' && options !== null ? Object.getPrototypeOf(options) : undefined;
		if (proto !== Object.prototype && proto !== null) {
			throw new TypeError('replay: publish options must be a plain object such as { seq }, or omitted; received ' + describeKind(options));
		}
		const bag = /** @type {Record<PropertyKey, unknown>} */ (options);
		// Plain options normally have one string key. V8 can enumerate these
		// directly, including non-enumerable properties. Keep Reflect's order
		// for symbols and invoke a proxy's ownKeys trap exactly once.
		const keys = isProxy(bag) || Object.getOwnPropertySymbols(bag).length > 0
			? Reflect.ownKeys(bag)
			: Object.getOwnPropertyNames(bag);
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			if (key === 'seq') continue;
			// Options spread from request data would carry request-chosen key
			// names, so only the platform's own publish options, the likely
			// mix-up, are named.
			const shown = typeof key === 'string' && PLATFORM_PUBLISH_KEYS.has(key) ? ' "' + key + '" (a platform.publish option)' : '';
			throw new TypeError('replay: publish options accept only seq; received an unknown option' + shown);
		}
		const value = Object.hasOwn(bag, 'seq') ? bag.seq : undefined;
		if (value === undefined) return undefined;
		if ((typeof value === 'number' && Number.isInteger(value) && value >= 1) ||
			(typeof value === 'bigint' && value >= 1n)) {
			return explicitSeqValue(value);
		}
		throw new TypeError(
			'replay: publish seq must be a positive integer number or bigint (the caller\'s own sequence), ' +
			'or omitted to number the topic from the buffer\'s counter; received ' + describeKind(value)
		);
	}

	/**
	 * The refusal for a publish in the other numbering than the topic's. The
	 * message names seqs only, never the topic or the payload.
	 * @param {TopicState} state
	 * @param {number | undefined} given
	 */
	function modeRefusal(state, given) {
		const err = new Error(state[CALLER_FLOOR] !== undefined
			? `replay: this topic is numbered by the caller (current seq ${state.seq}), so a publish without a seq is refused; ` +
				`pass a { seq } above ${state.seq}, or publish counter-numbered events under another topic name`
			: `replay: this topic is numbered by the buffer's counter (current seq ${state.seq}), so caller seq ${given} is refused; ` +
				'publish without { seq }, or publish your own numbering under another topic name');
		/** @type {any} */ (err).code = 'REPLAY_SEQ_MODE';
		return err;
	}

	/**
	 * The refusal for a caller seq at or below the topic's current seq.
	 * @param {TopicState} state
	 * @param {number} given
	 */
	function notIncreasing(state, given) {
		const err = new RangeError(
			`replay: seq ${given} is not above this topic's current seq ${state.seq}; ` +
			'a caller seq must increase strictly, so nothing was stored or sent'
		);
		/** @type {any} */ (err).code = 'REPLAY_SEQ_NOT_INCREASING';
		return err;
	}

	/** Check a publish against the current generation before touching the ring.
	 * @param {TopicState | undefined} state
	 * @param {number | undefined} seq
	 */
	function floorForPublish(state, seq) {
		if (state === undefined) return undefined;
		const floor = state[CALLER_FLOOR];
		if ((floor !== undefined) !== (seq !== undefined)) throw modeRefusal(state, seq);
		if (seq !== undefined && seq <= state.seq) throw notIncreasing(state, seq);
		return floor;
	}

	/**
	 * Read messages from the buffer after a given sequence number.
	 * @param {TopicState} state
	 * @param {number} since
	 * @returns {BufferedMessage[]}
	 */
	function readSince(state, since) {
		if (state.len === 0 || since >= state.seq) return [];

		const result = [];
		for (let i = 0; i < state.len; i++) {
			const entry = state.buf[(state.start + i) % maxSize];
			if (entry.seq > since) {
				result.push({ seq: entry.seq, topic: entry.topic, event: entry.event, data: entry.data });
			}
		}
		return result;
	}

	/**
	 * Whether the buffer still holds every message after `cursor`. A number the
	 * caller left out is not a loss, so its topics go by their floor. A dropped
	 * topic holds nothing and covers its last seq only.
	 * @param {TopicState} state @param {number} cursor
	 */
	function covers(state, cursor) {
		const floor = state[CALLER_FLOOR];
		if (floor !== undefined) return cursor >= floor;
		return cursor + 1 >= (state.len > 0 ? state.buf[state.start].seq : state.seq + 1);
	}

	function notePublished(platform, state, seq, reservation) {
		if (!reservation.superseded && reservation.previous !== null) {
			supersedePending(reservation.previous, state.topic, state.epoch, state.authority ?? authorityFor(platform), platform);
		}
		const skipLookup = resolvingEpochs.includes(state.topic);
		// A clear during fan-out cannot retract the frame. Record the
		// delivery and release it right away if the ring already retired,
		// so a platform that moved off the epoch keeps no stale record
		// while one that stayed on it still fences the delivered seq.
		rememberDelivery(state, seq, platform, skipLookup);
		if (state.retired) {
			releaseStateDelivery(state, platform);
			return;
		}
		// A later writer owns the platform's epoch now. This frame may have
		// reached a reader all the same, so its record stays in case the platform
		// could not be moved off the epoch.
		if (reservation.superseded) return;
		// Successful writes always have a ring. Synchronize directly without
		// the vacant-token bookkeeping. The provider getter can still retire,
		// replace or rotate the generation, so recheck it before calling.
		const epoch = state.epoch;
		try {
			const sync = platform[WS_SYNC_TOPIC_EPOCH];
			if (state.retired || reservation.superseded || epoch !== state.epoch) return;
			// A wrapper cannot set it, the server its frames reached can.
			if (sync === undefined) state.authority?.sync?.(state.topic, epoch);
			if (typeof sync === 'function') {
				const authority = authorityFor(platform, true);
				if (authority !== null && authority !== state.authority) {
					const keepEnded = skipLookup && typeof authority.topicEpoch !== 'function';
					const answered = !keepEnded && authority.deliveries.has(state.topic) ? answeredFor(authority, state.topic, platform) : undefined;
					if (state.retired || reservation.superseded || epoch !== state.epoch) return;
					const oldAuthority = state.authority;
					const oldDelivery = state.delivery;
					state.authority = authority;
					state.delivery = authority.record(state.topic, epoch, seq, answered, keepEnded);
					if (oldDelivery !== null && oldAuthority !== null) {
						oldAuthority.release(state.topic, oldDelivery, answeredFor(oldAuthority, state.topic, platform, oldDelivery.epoch));
					}
					if (state.retired || reservation.superseded || epoch !== state.epoch) return;
				}
				sync.call(platform, state.topic, epoch);
			}
		} catch { /* best effort */ }
	}

	/** @param {number} seq @param {boolean} broadcasted @returns {ReplayPublishOutcome} */
	function committed(seq, broadcasted) {
		return { outcome: 'committed', persisted: true, broadcasted, phase: 'complete', seq };
	}

	/** @param {number} seq @param {boolean} retained @param {unknown} error @returns {ReplayPublishOutcome} */
	function fanoutError(seq, retained, error) {
		// Undoing a local write cannot retract bytes already sent by a platform.
		return retained
			? { outcome: 'fanout-failed', persisted: true, broadcasted: null, phase: 'fanout', seq, error }
			: { outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq, error };
	}

	// A publish can throw after sending the frame. The next counter write can
	// reuse its number, so it must have a different generation. Keep earlier
	// rows and the counter. Caller-assigned ids already name stable events.
	function invalidateUncertainCursor(platform, state, event, vacant, reservation) {
		if (state[CALLER_FLOOR] !== undefined ||
			typeof state.topic !== 'string' || typeof event !== 'string') return;
		const previous = state.epoch;
		// The next ring of any topic would start on our own vacant epoch. A row
		// may be out under it, even when another writer has overtaken this one.
		if (previous === vacantEpoch) nextVacantEpoch(previous);
		if (vacant) {
			rememberDelivery(state, state.seq, platform);
			if (!reservation.superseded) {
				state.epoch = freshEpoch(previous);
				syncPlatformEpoch(platform, state.topic, state.epoch, undefined, reservation);
			}
			releaseStateDelivery(state, platform);
			return;
		}
		const oldAuthority = state.authority;
		const oldDelivery = state.delivery;
		rememberDelivery(state, state.seq + 1, platform);
		const capturedOld = state.delivery ?? oldDelivery;
		const capturedAuthority = state.authority ?? oldAuthority;
		state.epoch = freshEpoch(previous);
		state.delivery = null;
		if (!reservation.superseded) syncPlatformEpoch(platform, state.topic, state.epoch, state, reservation);
		if (capturedOld !== null && capturedAuthority !== null) {
			capturedAuthority.release(state.topic, capturedOld, answeredFor(capturedAuthority, state.topic, platform, capturedOld.epoch));
		}
		// The new epoch is our own, not borrowed from a server. A record of it
		// would only take the place of one that keeps a borrowed epoch from being reused.
		if (state.authority === standaloneAuthority) state.authority = null;
	}

	/**
	 * The platform call for a topic the publish just created: the topic is
	 * marked in flight, removed again when the platform throws and nothing
	 * else published to it meanwhile, and room is made for it once the call
	 * has ended (also when a publish nested in a failed call kept it).
	 * @param {import('../../index.js').Platform} platform
	 * @param {Function} publishFn
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} data
	 * @param {TopicState} state
	 * @param {number} seq
	 * @returns {ReplayPublishOutcome}
	 */
	function publishNew(platform, publishFn, topic, event, data, state, seq) {
		const held = holdPending(topic);
		const reservation = reserveDelivery(state, platform, event, data);
		const unbound = () => state.authority === null || state.authority === standaloneAuthority;
		const previous = replayServers.forward;
		try {
			// A plain object and a forwarding wrapper have the same shape.
			// Bind only when our own frame reaches a server, before its
			// first frame is stamped, and to the first server it reaches.
			// Nested sends restore the outer handoff.
			if (unbound()) {
				const first = { event, data, seq, epoch: state.epoch };
				const forward = (name, kind, payload, number, proposed, source) => {
					if (name !== topic || state.retired || reservation.superseded) return;
					// The wrapper can publish to this ring again before it
					// forwards the first row. Both stamps share one epoch.
					const nested = replayServers.inFlight?.ring === state ? replayServers.inFlight : null;
					const row = nested ?? first;
					if (number !== row.seq || proposed !== row.epoch || kind !== row.event || !Object.is(payload, row.data)) return;
					if (!unbound()) return state.epoch;
					const { epoch, authority } = resolveVacant(topic, source, seq, state);
					if (state.retired || reservation.superseded || authority === null) return;
					observedAuthority = state.authority = reservation.authority = authority;
					// The first row may be out under our own vacant epoch already.
					if (state.epoch === vacantEpoch && epoch !== vacantEpoch) nextVacantEpoch(vacantEpoch);
					state.epoch = reservation.epoch = epoch;
					if (nested !== null) {
						nested.authority = authority;
						nested.epoch = epoch;
					}
					platform = source;
					return epoch;
				};
				replayServers.forward = forward;
			}
			const result = publishFn.call(platform, topic, event, data, { seq, epoch: state.epoch });
			notePublished(platform, state, seq, reservation);
			return committed(seq, result);
		} catch (err) {
			const stillCurrent = topics.get(topic) === state;
			if (!stillCurrent && !reservation.superseded) {
				rememberDelivery(state, state.seq, platform);
				releaseStateDelivery(state, platform);
			}
			if (stillCurrent && state.seq === seq) {
				topics.delete(topic);
				unlinkTopic(state);
				try {
					invalidateUncertainCursor(platform, state, event, true, reservation);
				} finally {
					state.retired = true;
				}
				if (state.delivery !== null) releaseStateDelivery(state, platform);
			}
			return fanoutError(seq, stillCurrent && state.seq !== seq && state.buf[0].seq === seq, err);
		} finally {
			replayServers.forward = previous;
			releaseDelivery(reservation);
			endPending(topic, held, platform);
		}
	}

	/**
	 * @param {import('../../index.js').Platform} platform
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} data
	 * @param {ReplayPublishOptions | null} [options]
	 * @returns {ReplayPublishOutcome}
	 */
	function publish(platform, topic, event, data, options) {
		// The buffer's own refusals and the copy of the data come first and
		// change nothing. The copy runs before the topic is read, because it
		// can run application code (a getter, a toJSON) that publishes to
		// this buffer itself.
		const seq = options == null ? undefined : publishSeq(options);
		const captured = captureData(data);
		// Reject an invalid sequence before a platform getter can run.
		const checked = newest !== null && newest.topic === topic ? newest : findTopic(topic);
		let prevFloor = floorForPublish(checked, seq);
		const checkedSeq = checked?.seq;
		if (platform == null) {
			throw new TypeError('replay: platform must be an object with a publish() method');
		}
		const publishFn = platform.publish;
		if (typeof publishFn !== 'function') {
			throw new TypeError('replay: platform.publish must be a function');
		}
		// Both platform lookups may publish, clear or replace this topic.
		let state = checked && !checked.retired ? checked : topics.get(topic);
		if (state === undefined) {
			const firstSeq = seq ?? 1;
			let buf;
			try {
				buf = new Array(maxSize);
			} catch (error) {
				return { outcome: 'storage-rejected', persisted: false, broadcasted: false, phase: 'storage', error };
			}
			const { epoch: initialEpoch, authority } = resolveVacant(topic, platform, firstSeq);
			state = topics.get(topic);
			if (state === undefined) {
				detachName(topic);
				detachName(event);
				buf[0] = { seq: firstSeq, topic, event, data: captured };
				state = { topic, event, retired: false, previous: null, superseded: false, authority, platform: null, delivery: null, older: null, newer: null, forgetAt: Infinity, seq: firstSeq, epoch: initialEpoch, buf, start: 0, len: 1 };
				if (seq !== undefined) state[CALLER_FLOOR] = seq - 1;
				try {
					topics.set(topic, state);
				} catch (error) {
					return { outcome: 'storage-rejected', persisted: false, broadcasted: false, phase: 'storage', error };
				}
				lastPlatform = platform;
				appendTopic(state);
				return publishNew(platform, publishFn, topic, event, data, state, firstSeq);
			}
		}
		if (state !== checked || state.seq !== checkedSeq) prevFloor = floorForPublish(state, seq);
		if (lastPlatform !== platform) lastPlatform = platform;
		let returned = false, held = false, keptEvent;
		if (newest !== state) {
			if (state.buf !== null) promoteTopic(state);
			else {
				// The topic was dropped: it gets a ring again and counts again.
				try {
					state.buf = new Array(maxSize);
				} catch (error) {
					return { outcome: 'storage-rejected', persisted: false, broadcasted: false, phase: 'storage', error };
				}
				unlinkDropped(state);
				appendTopic(state);
				held = holdPending(topic);
				keptEvent = state.event;
				returned = true;
			}
		}
		// A partial ring always starts at zero. Once full, it stays full
		// and the next write replaces the oldest row. Keep its fields for
		// rollback and the attempted seq for reentrant delivery. On a
		// caller-numbered topic the overwritten seq becomes the new floor.
		const prevSeq = state.seq, prevStart = state.start, prevLen = state.len;
		let slot, overwritten, oldEvent, oldData, oldSeq;
		const next = seq !== undefined ? seq : prevSeq + 1;
		state.seq = next;
		// A repeated event is stored as the string that is kept already.
		if (event === state.event) event = state.event;
		else detachName(state.event = event);
		if (prevLen < maxSize) {
			slot = prevLen;
			state.len = prevLen + 1;
			state.buf[slot] = { seq: next, topic: state.topic, event, data: captured };
		} else {
			slot = prevStart;
			overwritten = state.buf[slot];
			oldEvent = overwritten.event;
			oldData = overwritten.data;
			oldSeq = overwritten.seq;
			if (seq !== undefined) state[CALLER_FLOOR] = oldSeq;
			state.start = prevStart + 1 === maxSize ? 0 : prevStart + 1;
			overwritten.seq = next;
			overwritten.event = event;
			overwritten.data = captured;
		}
		const reservation = reserveDelivery(state, platform, event, data);
		let result;
		try {
			// Stamp the buffer's own authoritative seq onto the broadcast frame
			// instead of letting platform.publish allocate an independent
			// in-memory counter. Without this the wire seq and the replay seq
			// are two spaces that diverge across a restart (or across cluster
			// instances once a shared backend is the authority), so a resuming
			// client gap-fills its live _lastSeq against the wrong offsets and
			// duplicates or drops events.
			result = publishFn.call(platform, topic, event, data, { seq: next, epoch: state.epoch });
			notePublished(platform, state, next, reservation);
		} catch (err) {
			const stillCurrent = topics.get(topic) === state;
			if (!stillCurrent && !reservation.superseded) {
				rememberDelivery(state, state.seq, platform);
				releaseStateDelivery(state, platform);
			}
			if (stillCurrent && state.seq === next) {
				state.seq = prevSeq;
				if (state.buf === null) {
					// A publish nested in the call dropped the topic with all it held.
					// The kept name is the one of this message, so a client that names
					// the message before it loads again.
					if (prevFloor !== undefined) state[CALLER_FLOOR] = prevSeq;
				} else {
					if (overwritten === undefined) state.buf[slot] = overwritten;
					else {
						overwritten.seq = oldSeq;
						overwritten.event = oldEvent;
						overwritten.data = oldData;
					}
					if (prevFloor !== undefined) state[CALLER_FLOOR] = prevFloor;
					state.start = prevStart;
					state.len = prevLen;
				}
				invalidateUncertainCursor(platform, state, event, false, reservation);
			}
			return fanoutError(next, stillCurrent && state.buf?.[slot]?.seq === next, err);
		} finally {
			releaseDelivery(reservation);
			if (returned) {
				if (state.len === 0 && state.buf !== null && topics.get(topic) === state) {
					// The platform threw, so the topic holds nothing again.
					state.event = keptEvent;
					dropTopic(state, platform);
				}
				endPending(topic, held, platform);
				countReturn();
			}
		}
		return committed(next, result);
	}

	/** @type {ReplayBuffer} */
	const buffer = {
		get features() { return features; },

		publish,

		seq(topic) {
			const state = touchTopic(topic);
			return state ? state.seq : 0;
		},

		currentEpoch(topic) {
			const state = touchTopic(topic);
			return state ? state.epoch : readVacantEpoch(topic);
		},

		cachedEpoch(topic) {
			const state = findTopic(topic);
			return state ? state.epoch : readVacantEpoch(topic);
		},

		since(topic, since, epoch) {
			// Reject malformed since values defensively. The plugin is a
			// building block; the host app is supposed to authorize the
			// caller before invoking this (see plugin README). But a
			// negative / NaN / non-integer `since` would currently make
			// readSince return the entire buffer (`entry.seq > -1` is
			// always true for the in-memory backend), so an authorized
			// "resume from N" would degrade to "dump everything" when the
			// caller is buggy. Treat invalid as "no data."
			if (!Number.isInteger(since) || since < 0) return [];
			const state = touchTopic(topic);
			// A cursor from another generation points into a sequence that no
			// longer exists; any run returned against it would be a different
			// history with matching numbers. null is the gap answer. A caller-
			// numbered topic honours a given epoch too, unlike read(): the caller
			// asked for that generation, and a stale one costs a reload, never a
			// wrong run.
			const current = state ? state.epoch : resolveVacant(topic).epoch;
			if (epoch != null && epoch !== current) return null;
			if (!state) return [];
			if (epoch != null && !covers(state, since)) return null;
			return readSince(state, since);
		},

		read(topic, sinceSeq, epoch) {
			const state = touchTopic(topic);
			const seq = state ? state.seq : 0;
			const current = state ? state.epoch : readVacantEpoch(topic);
			// Every early answer is incomplete: a malformed cursor, one from
			// another generation, or one past the counter cannot be continued,
			// and the caller recovers from the source of truth instead.
			if (!Number.isInteger(sinceSeq) || sinceSeq < 0 || sinceSeq > seq) return { events: [], seq, epoch: current, complete: false };
			// A caller-numbered topic's numbers are the application's, so a cursor
			// stays meaningful across buffer generations and the epoch is not
			// consulted: the run is complete when the buffer has lost nothing
			// above the cursor. Holes in the numbering are not losses.
			if (state !== undefined && state[CALLER_FLOOR] !== undefined) {
				return { events: readSince(state, sinceSeq), seq, epoch: current, complete: covers(state, sinceSeq) };
			}
			if (epoch != null && epoch !== current) return { events: [], seq, epoch: current, complete: false };
			const events = state ? readSince(state, sinceSeq) : [];
			// A cursor without a generation cannot prove which sequence it was
			// read in, so its run is never complete. With one, the run is
			// complete when the buffer still holds the message after it.
			const complete = epoch != null && (state === undefined || covers(state, sinceSeq));
			return { events, seq, epoch: current, complete };
		},

		replay(ws, topic, sinceSeq, platform, reqId, epoch, event) {
			// Same input gate as `since`: a malformed sinceSeq would dump
			// the entire ring buffer to the caller. Send an empty `end`
			// marker so the protocol response shape is preserved.
			if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
				platform.send(ws, TOPIC_PREFIX + topic, 'end', reqId != null ? { reqId } : null);
				return;
			}
			if (authorityFor(platform) !== null) {
				lastPlatform = platform;
			}
			const state = touchTopic(topic);
			if (!state && sinceSeq > 0) authorityFor(platform)?.untell?.(topic);
			const effectiveEpoch = state ? state.epoch : resolveVacant(topic, platform).epoch;
			const synced = syncPlatformEpoch(platform, topic, effectiveEpoch, state);
			// Once our local vacant token has been advertised onto the platform,
			// rotate our private fallback token so another buffer consuming and
			// retiring that platform epoch cannot let us reissue it later.
			if (!state && synced && effectiveEpoch === vacantEpoch) nextVacantEpoch(vacantEpoch);
			if (epoch != null && epoch !== effectiveEpoch) {
				// The client's cursor belongs to a sequence that restarted since
				// it was read. Replaying the new sequence from that offset would
				// splice a foreign history onto its view, so report the gap.
				platform.send(ws, TOPIC_PREFIX + topic, 'rehydrate', reqId != null ? { reqId, epoch: effectiveEpoch } : { epoch: effectiveEpoch });
				return;
			}
			if (!state) {
				// No buffer for this topic - just send end marker
				platform.send(ws, TOPIC_PREFIX + topic, 'end', reqId != null ? { reqId } : null);
				return;
			}
			const missed = readSince(state, sinceSeq);
			// platform.publish() on this topic numbers its messages on its own, and
			// a client that saw one can hold a number that is not this buffer's. The
			// message before the missed ones has to be the one the client names. Of a
			// dropped topic the state itself names the last one.
			const last = state.len - missed.length - 1;
			const seen = state.len === 0 ? state : last < 0 ? undefined : state.buf[(state.start + last) % maxSize];
			const foreign = typeof event === 'string' && (seen?.seq !== sinceSeq || seen.event !== event);
			const replayTopic = TOPIC_PREFIX + topic;
			// When the buffer has lost messages the client missed, the end payload says
			// so, and callers can show a warning or load the data again.
			// A cursor past the topic's seq is one this buffer cannot continue, as read() says.
			const truncated = foreign || sinceSeq > state.seq || !covers(state, sinceSeq);
			const send = () => {
				for (let i = 0; i < missed.length; i++) {
					const msg = missed[i];
					platform.send(ws, replayTopic, 'msg', reqId != null
						? { reqId, seq: msg.seq, event: msg.event, data: msg.data }
						: { seq: msg.seq, event: msg.event, data: msg.data }
					);
				}
				if (reqId != null) {
					platform.send(ws, replayTopic, 'end', truncated ? { reqId, truncated: true } : { reqId });
				} else {
					platform.send(ws, replayTopic, 'end', truncated ? { truncated: true } : null);
				}
			};
			if (missed.length === 0) send();
			else sendBurst(platform, ws, send);
		},

		handleReplay(ws, topic, sinceSeq, platform, reqId, epoch, event) {
			return authorizeReplay(ws, topic, platform, reqId, (safeReqId) => {
				buffer.replay(ws, topic, sinceSeq, platform, safeReqId, epoch, event);
			});
		},

		hooks: {
			message(ws, ctx) {
				const { msg, platform } = ctx;
				let env = (msg && typeof msg === 'object' && !Array.isArray(msg)) ? msg : null;
				if (!env) {
					const data = ctx.data;
					if (data && typeof data === 'object' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
						env = data;
					} else {
						try { env = JSON.parse(FALLBACK_DECODER.decode(data)); } catch { return; }
						if (!env || typeof env !== 'object' || Array.isArray(env)) return;
					}
				}
				if (env.type === 'replay' && typeof env.topic === 'string') {
					void buffer.handleReplay(ws, env.topic, env.since, platform, env.reqId, env.epoch, env.event).catch(() => {});
					return true;
				}
			}
		},

		clear() {
			const cleared = [];
			const clearedEpochs = new Set();
			for (const [, state] of topics) {
				state.retired = true;
				cleared.push(state);
				clearedEpochs.add(state.epoch);
			}
			topics.clear();
			oldest = newest = firstDropped = lastDropped = null;
			droppedCount = 0;
			if (cleared.length === 0) return;
			nextVacantEpoch(clearedEpochs);
			for (const state of cleared) resetPlatformEpoch(lastPlatform, state.topic, state);
		},

		clearTopic(topic) {
			const state = topics.get(topic);
			if (state) forgetTopic(state, lastPlatform);
		}
	};

	return buffer;
}
