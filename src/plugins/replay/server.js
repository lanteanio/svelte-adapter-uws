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
import { randomU32 } from '../../runtime/runtime.js';
import { explicitSeqValue } from '../../runtime/utils/epoch.js';
import {
	WS_SUBSCRIPTIONS,
	WS_SYNC_TOPIC_EPOCH,
	authorizeDerivedSubscribe,
	isPluginOwnedTopic,
	isSubscriptionSettled,
	membershipUnconfirmed,
	observeSubscriptionRemovals,
	waitForPendingSubscribe
} from '../../runtime/utils/ws-symbols.js';
import { describeKind } from '../_shared/value-kind.js';
import { readPluginOptions } from '../_shared/options.js';

/** The keys createReplay reads; anything else draws one unknown-key warning. */
const REPLAY_OPTION_KEYS = new Set(['size', 'maxTopics']);

// The highest seq a buffer delivered on each topic and the epoch it delivered
// it under, shared by every buffer in the process as the platform's topic
// epochs are. A buffer that starts a topic adopts the platform's epoch for it
// only when no buffer already delivered the seq it is about to issue under
// that epoch: such an epoch names a sequence, and reusing it lets a cursor read
// in the old sequence continue in the new one with matching numbers. Bounded
// like the platform's per-topic epoch overrides; an evicted topic reverts to
// adopting.
const MAX_DELIVERED_TOPICS = 4096;
/** @type {Map<string, { epoch: number, seq: number }>} */
const deliveredSeqs = new Map();

/** @param {string} topic @param {number} epoch @param {number} seq */
function noteDelivered(topic, epoch, seq) {
	const last = deliveredSeqs.get(topic);
	if (last !== undefined && last.epoch === epoch) {
		if (seq > last.seq) last.seq = seq;
		return;
	}
	deliveredSeqs.delete(topic);
	deliveredSeqs.set(topic, { epoch, seq });
	if (deliveredSeqs.size > MAX_DELIVERED_TOPICS) deliveredSeqs.delete(deliveredSeqs.keys().next().value);
}

/**
 * The platform's epoch for `topic` when the platform keeps one in step with
 * its buffers, else undefined.
 * @param {any} platform
 * @param {string} topic
 * @returns {number | undefined}
 */
function platformTopicEpoch(platform, topic) {
	if (platform == null || typeof platform[WS_SYNC_TOPIC_EPOCH] !== 'function' || typeof platform.topicEpoch !== 'function') return undefined;
	let epoch;
	try { epoch = platform.topicEpoch(topic); } catch { return undefined; }
	return Number.isInteger(epoch) && epoch >= 0 && epoch <= 0xffffffff ? epoch : undefined;
}

/**
 * Whether a buffer already delivered `firstSeq` or a later seq on `topic`
 * under `epoch`, so a sequence starting at `firstSeq` must not reuse it.
 * @param {string} topic
 * @param {number} epoch
 * @param {number} firstSeq
 */
function namesDeliveredSequence(topic, epoch, firstSeq) {
	const last = deliveredSeqs.get(topic);
	return last !== undefined && last.epoch === epoch && last.seq >= firstSeq;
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
 * Capabilities a consumer may need to detect in the buffers createReplay
 * returns, one `true` flag each. A flag is added with the behaviour it names and is never
 * removed or set false within a major version. Read it through a namespace
 * import, so an older adapter without the export reads as undefined instead
 * of failing to link: `replayModule.features?.callerSeq === true`.
 *
 * - `callerSeq`: `publish(..., { seq })` stores and stamps the caller's seq.
 *   A buffer without the flag ignores the fifth argument and numbers the
 *   topic from its own counter.
 * - `publishOutcome`: `publishOutcome(...)` reports commit and transport
 *   outcomes without changing the boolean `publish(...)` contract.
 */
export const features = /* @__PURE__ */ Object.freeze({ callerSeq: true, publishOutcome: true });

/**
 * @typedef {Object} ReplayOptions
 * @property {number} [size=1000] - Max messages per topic in the ring buffer
 * @property {number} [maxTopics=100] - Max number of topics to track (least recently used topic evicted on overflow)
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
 * @property {BufferedMessage[]} buf - Ring buffer storage
 * @property {number} start - Index of the oldest message
 * @property {number} len - Messages held
 */

// Counter topics retain the original ring layout. Only a caller-numbered
// generation owns this floor, including when its value is zero.
const CALLER_FLOOR = Symbol('replay.caller-floor');
/** @typedef {ReplayRing & { topic: string, older: TopicState | null, newer: TopicState | null, [CALLER_FLOOR]?: number }} TopicState */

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
 * partial transport delivery unknown. A false broadcast is the legacy no-local-
 * recipient answer, not a storage failure. Expected operational failures return
 * an outcome; caller-input refusals still throw. A local fallback that throws
 * is indeterminate, never a second fallback opportunity.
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
 * @property {(platform: import('../../index.js').Platform, topic: string, event: string, data?: unknown, options?: ReplayPublishOptions) => boolean} publish -
 *   Publish a message through the buffer. Stores it with a sequence number, then
 *   calls platform.publish() as normal. Returns the result of platform.publish().
 *   With `{ seq }` the caller's seq is stored and stamped; mixing numberings on
 *   a topic throws `REPLAY_SEQ_MODE`, a seq that does not increase throws
 *   `REPLAY_SEQ_NOT_INCREASING`, and malformed options or a seq that is not a
 *   positive safe integer throw a TypeError. When it throws, no seq is used up,
 *   nothing is stored or sent, and no other topic is evicted.
 * @property {(platform: import('../../index.js').Platform, topic: string, event: string, data?: unknown, options?: ReplayPublishOptions) => ReplayPublishOutcome} publishOutcome -
 *   Make the same single publish attempt and report its commit and transport
 *   outcome instead of throwing an expected platform fan-out failure. Does not
 *   change publish(), and never performs a fallback or a second fan-out.
 * @property {(topic: string) => number} seq -
 *   Get the current sequence number for a topic. Returns 0 if no messages have
 *   been published to this topic. Use this in your load() function to pass the
 *   current position to the client.
 * @property {(topic: string) => number} currentEpoch -
 *   Get the generation of a topic's sequence space. It changes whenever the
 *   topic's sequence restarts (the topic is evicted, cleared, or the process
 *   restarts), so a cursor that carries it next to its seq can tell a
 *   restarted sequence from the one it was read from.
 * @property {(topic: string) => number} cachedEpoch -
 *   Synchronous read of the same generation. Identical to currentEpoch here;
 *   backends whose generation lives in a remote store answer it from cache.
 * @property {(topic: string, since: number, epoch?: number) => BufferedMessage[] | null} since -
 *   Get all buffered messages for a topic after a given sequence number.
 *   Returns an empty array if the sequence is current or the topic has no buffer.
 *   With `epoch`, returns null when it is not the topic's current generation,
 *   on a caller-numbered topic too (where read() ignores the epoch).
 * @property {(topic: string, sinceSeq: number, epoch?: number) => ReplayRead} read -
 *   Read the run after a cursor together with the topic's current seq and
 *   generation, and whether that run is the complete recovery of the cursor.
 * @property {(ws: any, topic: string, sinceSeq: number, platform: import('../../index.js').Platform, reqId?: number | string, epoch?: number) => void} replay -
 *   Send buffered messages to a single connection. Call this from trusted
 *   server code (such as a `resume` hook) once access has already been
 *   established. Sends each missed message to `__replay:{topic}` with the
 *   sequence number embedded, then an end marker. An `epoch` that is not the
 *   topic's current generation sends a terminal rehydrate with the current epoch.
 * @property {(ws: any, topic: string, sinceSeq: number, platform: import('../../index.js').Platform, reqId?: number | string, epoch?: number) => Promise<string | null>} handleReplay -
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
 * import { replay } from '$lib/server/replay';
 *
 * // Authorizes each replay request (waiting for any in-flight subscribe on the
 * // same topic to settle) and replies with `__replay:{topic}` `denied` on refusal.
 * export const { message } = replay.hooks;
 * ```
 *
 * @example
 * ```js
 * // +page.server.js
 * import { replay } from '$lib/server/replay';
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
 * import { replay } from '$lib/server/replay';
 *
 * export const actions = {
 *   send: async ({ request, platform }) => {
 *     const data = Object.fromEntries(await request.formData());
 *     const msg = await db.createMessage(data);
 *     replay.publish(platform, 'chat', 'created', msg);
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

	// Generation tokens. A topic without state reports `vacantEpoch`, and the
	// state a publish creates inherits it, so a cursor read while the topic
	// was empty (seq 0) still matches once the first message lands. Every
	// time a topic's state is dropped its sequence restarts, so the vacant
	// token advances: the dropped topic, now vacant, no longer matches any
	// cursor taken from it. The advance also moves every other vacant topic,
	// which only turns their seq-0 cursors into a gap; a false gap costs a
	// reload, a missed one serves a foreign history. Tokens are a counter from
	// a counter passed through a permutation keyed per instance: the counter
	// never repeats within an instance (short of 2^32 restarts), the keyed
	// permutation keeps two tokens from revealing how many topics restarted
	// between them, and two instances, such as a process and its restart,
	// share a token only by a 2^-32 chance. Keys and start come from the
	// runtime RNG, so a seeded harness reproduces them.
	const roundKeys = [randomU32(), randomU32(), randomU32(), randomU32()];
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
	/** @type {Set<string>} vacant topics whose vacantEpoch was observed before first publish */
	const observedVacantTopics = new Set();

	function noteVacantObserved(topic) {
		observedVacantTopics.add(topic);
		if (observedVacantTopics.size > 4096) observedVacantTopics.delete(observedVacantTopics.values().next().value);
	}

	function nextVacantEpoch(avoid) {
		observedVacantTopics.clear();
		do {
			restarts = (restarts + 1) >>> 0;
			vacantEpoch = token(restarts);
		} while (avoid !== undefined && (typeof avoid === 'number' ? vacantEpoch === avoid : avoid.has(vacantEpoch)));
		return vacantEpoch;
	}

	// The platform the last publish went through, so a drop outside publish
	// (clear, clearTopic) can still repudiate the transport-level offsets
	// clients recorded for the topic. Unset until something was published,
	// and nothing can be dropped before that.
	/** @type {import('../../index.js').Platform | null} */
	let lastPlatform = null;

	/**
	 * Record that a topic's sequence restarted. Advances the vacant token past
	 * every token issued so far, and mints the topic a fresh transport epoch,
	 * so a resume hook comparing
	 * `platform.topicEpoch(topic)` cold-rehydrates instead of gap-filling
	 * against the new sequence.
	 * @param {string} topic
	 * @param {import('../../index.js').Platform | null} platform
	 */
	function syncPlatformEpoch(platform, topic, epoch) {
		if (platform != null && typeof platform[WS_SYNC_TOPIC_EPOCH] === 'function') {
			try { platform[WS_SYNC_TOPIC_EPOCH](topic, epoch); } catch { /* best effort */ }
		}
	}

	function restarted(topic, platform, previousEpoch) {
		nextVacantEpoch(previousEpoch);
		if (platform != null && typeof platform.bumpTopicEpoch === 'function') {
			try { platform.bumpTopicEpoch(topic); } catch { /* best effort: the replay epoch still moved */ }
		}
		syncPlatformEpoch(platform, topic, vacantEpoch);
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

	/** Refresh recency without rewriting a hash entry. @param {TopicState} state */
	function touchTopicState(state) {
		if (newest === state) return;
		unlinkTopic(state);
		appendTopic(state);
	}

	/**
	 * Touch a topic in the LRU order without creating it. Call this from read
	 * operations (seq, since, replay) so topics under active use are not evicted
	 * while cold topics with earlier creation times are still around.
	 * @param {string} topic
	 */
	function touchTopic(topic) {
		const state = topics.get(topic);
		if (state !== undefined) touchTopicState(state);
	}

	// Topics whose first publish is still inside platform.publish. They do not
	// count against maxTopics and are never picked for eviction until that
	// call ends, so a publish nested inside one that is about to fail neither
	// evicts a topic for it nor evicts it.
	// Store the outermost key directly. A set is only needed when the
	// platform synchronously publishes the first message of another topic.
	const noPending = Symbol();
	/** @type {string | typeof noPending} */
	let firstPending = noPending;
	/** @type {Set<string> | undefined} */
	let nestedPending;

	/**
	 * Evict least-recently-used topics until at most maxTopics remain, not
	 * counting topics whose first publish is still in flight, and never the
	 * topic the room is being made for (maxTopics is at least 1).
	 * @param {import('../../index.js').Platform | null} platform
	 * @param {string} self
	 */
	function evictOverflow(platform, self) {
		let excess = topics.size - maxTopics;
		if (excess <= 0) return;
		if (firstPending === noPending && excess === 1) {
			if (oldest !== null && oldest.topic !== self) {
				const evicted = oldest;
				unlinkTopic(evicted);
				if (topics.delete(evicted.topic)) restarted(evicted.topic, platform, evicted.epoch);
				return;
			}
		} else if (firstPending !== noPending) {
			if (topics.has(firstPending)) excess--;
			if (nestedPending) for (const name of nestedPending) if (topics.has(name)) excess--;
		}
		while (excess > 0) {
			let evicted = oldest;
			while (evicted !== null && (evicted.topic === self || evicted.topic === firstPending ||
				nestedPending?.has(evicted.topic))) evicted = evicted.newer;
			if (evicted === null) return;
			unlinkTopic(evicted);
			if (topics.delete(evicted.topic)) restarted(evicted.topic, platform, evicted.epoch);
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
		const keys = Reflect.ownKeys(bag);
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
				result.push(entry);
			}
		}
		return result;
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
	 * @param {{ seq: number, attempted: boolean, persisted: boolean } | undefined} observation
	 * @returns {boolean}
	 */
	function publishNew(platform, publishFn, topic, event, data, state, seq, observation, wasObservedVacant) {
		const outermost = firstPending === noPending;
		const marked = outermost || (firstPending !== topic && !nestedPending?.has(topic));
		if (outermost) firstPending = topic;
		else if (marked) (nestedPending ??= new Set()).add(topic);
		try {
			if (observation) observation.attempted = true;
			const result = publishFn.call(platform, topic, event, data, { seq, epoch: state.epoch });
			syncPlatformEpoch(platform, topic, state.epoch);
			noteDelivered(topic, state.epoch, seq);
			return result;
		} catch (err) {
			const stillCurrent = topics.get(topic) === state;
			let rolledBack = false;
			if (stillCurrent && state.seq === seq) {
				topics.delete(topic);
				unlinkTopic(state);
				if (wasObservedVacant) noteVacantObserved(topic);
				rolledBack = true;
			}
			if (observation) observation.persisted = stillCurrent && !rolledBack;
			throw err;
		} finally {
			if (outermost) firstPending = noPending;
			else if (marked) nestedPending?.delete(topic);
			evictOverflow(platform, topic);
		}
	}

	/**
	 * Internal publish path shared by publish() and publishOutcome().
	 * Observation stays private so buffer.publish keeps its exact five-argument contract.
	 * @param {import('../../index.js').Platform} platform
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} data
	 * @param {ReplayPublishOptions | null} [options]
	 * @param {{ seq: number, attempted: boolean, persisted: boolean }} [observation]
	 * @returns {boolean}
	 */
	function publishWithObservation(platform, topic, event, data, options, observation) {
		// The buffer's own refusals and the copy of the data come first and
		// change nothing. The copy runs before the topic is read, because it
		// can run application code (a getter, a toJSON) that publishes to
		// this buffer itself.
		const seq = options == null ? undefined : publishSeq(options);
		let snapshot = data;
		if (data != null && typeof data === 'object') {
			try { snapshot = structuredClone(data); } catch { snapshot = JSON.parse(JSON.stringify(data)); }
		}
		let state = topics.get(topic);
		let prevFloor = floorForPublish(state, seq);
		if (platform == null) {
			throw new TypeError('replay: platform must be an object with a publish() method');
		}
		// Resolve and validate platform.publish before mutating buffer state or
		// marking an operational attempt, so missing/invalid platforms and
		// throwing accessors always throw cleanly rather than turning into an
		// operational outcome. Re-read topic state in case the accessor mutated it.
		const publishFn = platform.publish;
		if (typeof publishFn !== 'function') {
			throw new TypeError('replay: platform.publish must be a function');
		}
		if (platform !== lastPlatform) {
			state = topics.get(topic);
			prevFloor = floorForPublish(state, seq);
			lastPlatform = platform;
		} else {
			state = topics.get(topic);
			prevFloor = floorForPublish(state, seq);
		}
		// Commit before calling the platform: a delivery policy can publish to
		// this buffer again from inside platform.publish, and that publish
		// must see this one's seq. The platform refuses (a name that is not a
		// string, data the envelope cannot carry) before it delivers anything,
		// so when it throws, only code it ran while serializing the data (a
		// toJSON or a getter) could have published in between; the undo below
		// runs only when nothing published to this topic meanwhile, and then
		// restores exactly what this call changed. The eviction that makes
		// room for a new topic waits until the platform call has ended, and
		// does not happen when the undo removed the topic again.
		if (state === undefined) {
			const firstSeq = seq ?? 1;
			const buf = new Array(maxSize);
			buf[0] = { seq: firstSeq, topic, event, data: snapshot };
			let initialEpoch = vacantEpoch;
			const wasObservedVacant = observedVacantTopics.delete(topic);
			if (!wasObservedVacant) {
				const platformEpoch = platformTopicEpoch(platform, topic);
				if (platformEpoch !== undefined) {
					if (!namesDeliveredSequence(topic, platformEpoch, firstSeq)) initialEpoch = platformEpoch;
					else if (initialEpoch === platformEpoch) initialEpoch = nextVacantEpoch(platformEpoch);
				}
			}
			// The first message inherits the vacant generation, or the platform's
			// topic epoch when no cursor was read while vacant and that epoch
			// names no sequence yet, keeping cold subscribed acks aligned with
			// the first live publish.
			state = { topic, older: null, newer: null, seq: firstSeq, epoch: initialEpoch, buf, start: 0, len: 1 };
			if (seq !== undefined) state[CALLER_FLOOR] = seq - 1;
			topics.set(topic, state);
			appendTopic(state);
			if (observation) observation.seq = firstSeq;
			return publishNew(platform, publishFn, topic, event, data, state, firstSeq, observation, wasObservedVacant);
		}
		touchTopicState(state);
		// Push into the ring. start + len stays below twice the size, so one
		// subtraction replaces the division a modulo would cost on every
		// publish. On a caller-numbered topic, overwriting the oldest message
		// raises the floor to its seq: seqs only grow within a generation,
		// and a cursor below it can no longer be continued from this buffer.
		// A counter-numbered topic keeps no floor, and does not read the
		// overwritten message, whose memory is usually cold by then.
		const prevSeq = state.seq, prevStart = state.start, prevLen = state.len;
		let slot = prevStart + prevLen;
		if (slot >= maxSize) slot -= maxSize;
		const overwritten = state.buf[slot];
		/** @type {BufferedMessage} */
		const msg = { seq: seq !== undefined ? seq : prevSeq + 1, topic, event, data: snapshot };
		state.seq = msg.seq;
		if (prevLen < maxSize) {
			state.len = prevLen + 1;
		} else {
			if (seq !== undefined) state[CALLER_FLOOR] = overwritten.seq;
			state.start = prevStart + 1 === maxSize ? 0 : prevStart + 1;
		}
		state.buf[slot] = msg;
		if (observation) observation.seq = msg.seq;
		try {
			if (observation) observation.attempted = true;
			// Stamp the buffer's own authoritative seq onto the broadcast frame
			// instead of letting platform.publish allocate an independent
			// in-memory counter. Without this the wire seq and the replay seq
			// are two spaces that diverge across a restart (or across cluster
			// instances once a shared backend is the authority), so a resuming
			// client gap-fills its live _lastSeq against the wrong offsets and
			// duplicates or drops events.
			const result = publishFn.call(platform, topic, event, data, { seq: msg.seq, epoch: state.epoch });
			syncPlatformEpoch(platform, topic, state.epoch);
			noteDelivered(topic, state.epoch, msg.seq);
			return result;
		} catch (err) {
			const stillCurrent = topics.get(topic) === state;
			let rolledBack = false;
			if (stillCurrent && state.seq === msg.seq) {
				state.buf[slot] = overwritten;
				state.seq = prevSeq;
				if (prevFloor !== undefined) state[CALLER_FLOOR] = prevFloor;
				state.start = prevStart;
				state.len = prevLen;
				rolledBack = true;
			}
			if (observation) observation.persisted = stillCurrent && !rolledBack;
			throw err;
		}
	}

	/** @type {ReplayBuffer} */
	const buffer = {
		publish(platform, topic, event, data, options) {
			return publishWithObservation(platform, topic, event, data, options);
		},

		publishOutcome(platform, topic, event, data, options) {
			const observation = { seq: 0, attempted: false, persisted: false };
			try {
				const broadcasted = publishWithObservation(platform, topic, event, data, options, observation);
				return { outcome: 'committed', persisted: true, broadcasted, phase: 'complete', seq: observation.seq };
			} catch (error) {
				// Input refusals and platform-accessor failures happen before this
				// publish owns a storage or transport attempt, so they keep throwing.
				if (!observation.attempted) throw error;
				if (observation.persisted) {
					return { outcome: 'fanout-failed', persisted: true, broadcasted: null, phase: 'fanout', seq: observation.seq, error };
				}
				// The in-memory row was rolled back (or cleared/evicted), and a
				// transport that threw may already have delivered a partial fan-out.
				// Never turn that into a storage rejection that a caller could safely
				// publish again.
				return { outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: observation.seq, error };
			}
		},

		seq(topic) {
			touchTopic(topic);
			const state = topics.get(topic);
			return state ? state.seq : 0;
		},

		currentEpoch(topic) {
			touchTopic(topic);
			const state = topics.get(topic);
			if (!state) noteVacantObserved(topic);
			return state ? state.epoch : vacantEpoch;
		},

		cachedEpoch(topic) {
			const state = topics.get(topic);
			if (!state) noteVacantObserved(topic);
			return state ? state.epoch : vacantEpoch;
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
			touchTopic(topic);
			const state = topics.get(topic);
			// A cursor from another generation points into a sequence that no
			// longer exists; any run returned against it would be a different
			// history with matching numbers. null is the gap answer. A caller-
			// numbered topic honours a given epoch too, unlike read(): the caller
			// asked for that generation, and a stale one costs a reload, never a
			// wrong run.
			if (!state) noteVacantObserved(topic);
			if (epoch !== undefined && epoch !== null && epoch !== (state ? state.epoch : vacantEpoch)) return null;
			if (!state) return [];
			return readSince(state, since);
		},

		read(topic, sinceSeq, epoch) {
			touchTopic(topic);
			const state = topics.get(topic);
			if (!state) noteVacantObserved(topic);
			const seq = state ? state.seq : 0;
			const current = state ? state.epoch : vacantEpoch;
			// Every early answer is incomplete: a malformed cursor, one from
			// another generation, or one past the counter cannot be continued,
			// and the caller recovers from the source of truth instead.
			if (!Number.isInteger(sinceSeq) || sinceSeq < 0 || sinceSeq > seq) return { events: [], seq, epoch: current, complete: false };
			// A caller-numbered topic's numbers are the application's, so a cursor
			// stays meaningful across buffer generations and the epoch is not
			// consulted: the run is complete when the buffer has lost nothing
			// above the cursor. Holes in the numbering are not losses.
			if (state !== undefined && state[CALLER_FLOOR] !== undefined) {
				return { events: readSince(state, sinceSeq), seq, epoch: current, complete: sinceSeq >= state[CALLER_FLOOR] };
			}
			if (epoch !== undefined && epoch !== null && epoch !== current) return { events: [], seq, epoch: current, complete: false };
			const events = state ? readSince(state, sinceSeq) : [];
			// A cursor without a generation cannot prove which sequence it was
			// read in, so its run is never complete. With one, the run is
			// complete when the buffer still holds the message after it.
			let complete = epoch !== undefined && epoch !== null;
			if (complete && sinceSeq < seq) complete = state.len > 0 && state.buf[state.start].seq <= sinceSeq + 1;
			return { events, seq, epoch: current, complete };
		},

		replay(ws, topic, sinceSeq, platform, reqId, epoch) {
			// Same input gate as `since`: a malformed sinceSeq would dump
			// the entire ring buffer to the caller. Send an empty `end`
			// marker so the protocol response shape is preserved.
			if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
				platform.send(ws, TOPIC_PREFIX + topic, 'end', reqId != null ? { reqId } : null);
				return;
			}
			touchTopic(topic);
			const state = topics.get(topic);
			let effectiveEpoch = state ? state.epoch : vacantEpoch;
			if (!state && !observedVacantTopics.has(topic)) {
				// A vacant topic whose platform epoch already names a delivered
				// sequence answers with the vacant generation instead, and pins it
				// so the subscribed acks and this buffer's first publish carry it.
				const platformEpoch = platformTopicEpoch(platform, topic);
				if (platformEpoch !== undefined) {
					if (!namesDeliveredSequence(topic, platformEpoch, 1)) effectiveEpoch = platformEpoch;
					else {
						if (vacantEpoch === platformEpoch) nextVacantEpoch(platformEpoch);
						effectiveEpoch = vacantEpoch;
						noteVacantObserved(topic);
					}
				}
			}
			if (state || observedVacantTopics.has(topic)) syncPlatformEpoch(platform, topic, effectiveEpoch);
			if (epoch !== undefined && epoch !== null && epoch !== effectiveEpoch) {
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
			const replayTopic = TOPIC_PREFIX + topic;
			for (let i = 0; i < missed.length; i++) {
				const msg = missed[i];
				platform.send(ws, replayTopic, 'msg', reqId != null
					? { reqId, seq: msg.seq, event: msg.event, data: msg.data }
					: { seq: msg.seq, event: msg.event, data: msg.data }
				);
			}
			// Detect whether the buffer covers sinceSeq completely.
			// If the oldest retained message has seq > sinceSeq + 1, the buffer
			// was overwritten before the client connected and some messages are lost.
			// Signal this via the end payload so callers can show a "missed events"
			// warning or trigger a full data reload instead of silently continuing.
			// On a caller-numbered topic seqs may skip, so the test is the floor
			// rather than the oldest seq being the next one, and a cursor past
			// the topic's seq is one this buffer cannot continue, as read() says.
			const oldestSeq = state.len > 0 ? state.buf[state.start].seq : null;
			const truncated = state[CALLER_FLOOR] !== undefined
				? sinceSeq < state[CALLER_FLOOR] || sinceSeq > state.seq
				: oldestSeq !== null && oldestSeq > sinceSeq + 1;
			if (reqId != null) {
				platform.send(ws, replayTopic, 'end', truncated ? { reqId, truncated: true } : { reqId });
			} else {
				platform.send(ws, replayTopic, 'end', truncated ? { truncated: true } : null);
			}
		},

		handleReplay(ws, topic, sinceSeq, platform, reqId, epoch) {
			return authorizeReplay(ws, topic, platform, reqId, (safeReqId) => {
				buffer.replay(ws, topic, sinceSeq, platform, safeReqId, epoch);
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
					void buffer.handleReplay(ws, env.topic, env.since, platform, env.reqId, env.epoch).catch(() => {});
					return true;
				}
			}
		},

		clear() {
			const dropped = [];
			const droppedEpochs = new Set();
			for (const [topic, state] of topics) {
				dropped.push(topic);
				droppedEpochs.add(state.epoch);
			}
			topics.clear();
			oldest = null;
			newest = null;
			if (dropped.length === 0) return;
			nextVacantEpoch(droppedEpochs);
			for (let i = 0; i < dropped.length; i++) {
				const topic = dropped[i];
				if (lastPlatform != null && typeof lastPlatform.bumpTopicEpoch === 'function') {
					try { lastPlatform.bumpTopicEpoch(topic); } catch { /* best effort */ }
				}
				syncPlatformEpoch(lastPlatform, topic, vacantEpoch);
			}
		},

		clearTopic(topic) {
			const state = topics.get(topic);
			if (state) {
				topics.delete(topic);
				unlinkTopic(state);
				restarted(topic, lastPlatform, state.epoch);
			}
		}
	};

	return buffer;
}
