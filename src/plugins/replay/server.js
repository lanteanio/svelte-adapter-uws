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
import { randomU32 } from '../../runtime/runtime.js';
import { createReplayDeliveries, explicitSeqValue, WS_REPLAY_DELIVERIES } from '../../runtime/utils/epoch.js';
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

/** @typedef {{ epoch: number, seq: number }} Delivery */
/** @typedef {ReturnType<typeof createReplayDeliveries>} History */

// Older platforms have no way to retire a token when its number leaves
// the queue. Decline their unverified epoch after a drop in that bucket.
const unverified = createReplayDeliveries(() => {});

/** @param {any} platform @returns {History} */
function historyFor(platform) {
	return platform?.[WS_REPLAY_DELIVERIES] ?? unverified;
}

// A synchronous platform callback can start a replacement buffer before
// returning. Reserve the proposed cursor across that callback without
// committing it on refusal. Only nested fan-out needs a stack allocation.
/** @typedef {Delivery & { topic: string, previous: Reservation | null, superseded: boolean }} Reservation */
/** @type {Reservation | null} */
let inFlight = null;
/** @param {TopicState} state */
function reserveDelivery(state) {
	// The outer ring already holds the in-flight number. A nested call
	// can revisit this same ring, so it needs an independent stack link.
	if (inFlight === null) return inFlight = state;
	return inFlight = { topic: state.topic, epoch: state.epoch, seq: state.seq, previous: inFlight, superseded: false };
}

/** @param {Reservation} current */
function releaseDelivery(current) {
	inFlight = current.previous;
	if (current.superseded) current.superseded = false;
}

/**
 * A nested send or rotation has taken over this topic. An outer send
 * finishing later must not restore its older generation.
 * @param {Reservation | null} pending @param {string} topic @param {number} epoch @param {History} history
 */
function supersedePending(pending, topic, epoch, history) {
	for (; pending !== null; pending = pending.previous) {
		if (pending.topic === topic && pending.epoch !== epoch) {
			pending.superseded = true;
			history.markDisplaced(topic);
		}
	}
}

/**
 * Keep a compact sequence record without retaining the ring or its payload.
 * @param {TopicState} state @param {number} seq
 */
function rememberDelivery(state, seq) {
	const current = state.delivery;
	if (current !== null && current.active && current.epoch === state.epoch) {
		if (seq > current.seq) current.seq = seq;
		return;
	}
	state.delivery = state.history.record(state.topic, state.epoch, seq);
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
 * @param {History} history
 */
function namesDeliveredSequence(topic, epoch, firstSeq, history) {
	for (let pending = inFlight; pending !== null; pending = pending.previous) {
		if (pending.topic === topic && pending.epoch === epoch && pending.seq >= firstSeq) return true;
	}
	const last = history.deliveries.get(topic);
	if (last !== undefined && last.epoch === epoch && last.seq >= firstSeq) return true;
	return false;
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
/** @typedef {ReplayRing & Reservation & { retired: boolean, emptyEpoch?: number, history: History, delivery: (Delivery & {active: boolean}) | null, older: TopicState | null, newer: TopicState | null, [CALLER_FLOOR]?: number }} TopicState */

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
 *   nothing is stored or sent, and no other topic is evicted.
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

	// A load can read an empty topic before this buffer has a platform.
	// Bind the first live frame to the subscriber's platform epoch and keep
	// the local token as an alias for that load's seq-0 cursor only. Every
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
	/** @type {number | undefined} Displacement count when this token was first shared. */
	let vacantSharedAt;
	let vacantHistory = unverified;
	/** @type {Map<string, { epoch: number | null, emptyEpoch?: number, history: History, revision: number }>} */
	const observedVacantTopics = new Map();

	function noteVacantObserved(topic, epoch, emptyEpoch = undefined, history = vacantHistory) {
		observedVacantTopics.set(topic, { epoch, emptyEpoch, history, revision: history.revision });
		if (observedVacantTopics.size > 4096) observedVacantTopics.delete(observedVacantTopics.keys().next().value);
	}

	// The alias never authorizes an offset in a numbered history.
	function staleCursor(topic, state, since, epoch, current) {
		if (epoch == null || epoch === current) return false;
		return since !== 0 || epoch !== (state ? state.emptyEpoch : observedVacantTopics.get(topic)?.emptyEpoch);
	}

	// A provider may publish through this same buffer while looking up an
	// epoch. A nested first write uses our vacant token without calling back.
	const resolvingEpochs = [];
	function vacantTopicEpoch(topic, platform = null, firstSeq = 1, remember = true, history = platform ? historyFor(platform) : vacantHistory) {
		let observed = observedVacantTopics.get(topic);
		let epoch = observed?.epoch;
		if (!platform && observed) {
			history = observed.history;
			if (history.displacedSince(topic, observed.revision)) epoch = null;
		}
		if (platform != null && !resolvingEpochs.includes(topic)) {
			resolvingEpochs.push(topic);
			try {
				epoch = platformTopicEpoch(platform, topic);
			} finally {
				resolvingEpochs.pop();
			}
			const nested = topics.get(topic);
			if (nested) return nested.epoch;
			observed = observedVacantTopics.get(topic);
			epoch ??= observed?.epoch;
		}
		epoch ??= null;
		// Replay and reset can advertise our own token on the platform.
		// Another buffer may then have numbered it, just as it could have
		// numbered a platform token. Recheck both before starting a ring.
		if (epoch !== null && (namesDeliveredSequence(topic, epoch, firstSeq, history) ||
			(history === unverified && history.displacedSince(topic, 0)))) epoch = null;
		if (epoch === null || epoch === vacantEpoch) {
			if (vacantSharedAt !== undefined && (
				namesDeliveredSequence(topic, vacantEpoch, firstSeq, vacantHistory) ||
				vacantHistory.displacedSince(topic, vacantSharedAt)
			)) {
				nextVacantEpoch(vacantEpoch);
			}
			epoch = null;
		}
		if (remember) noteVacantObserved(topic, epoch, epoch === null ? vacantEpoch : observed?.emptyEpoch, history);
		return epoch ?? vacantEpoch;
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
		if (observedVacantTopics.size > 0) observedVacantTopics.clear();
		vacantEpoch = freshEpoch(avoid);
		vacantSharedAt = undefined;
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
			const sync = platform?.[WS_SYNC_TOPIC_EPOCH];
			// A provider getter can replace the topic or rotate its epoch.
			const live = state ?? topics.get(topic);
			if (reservation?.superseded || (live && (live.retired || live.epoch !== epoch))) return;
			if (typeof sync === 'function') {
				// Mark sharing before the callback. A provider can publish through
				// another buffer while synchronizing, or throw after doing so.
				if (!live && epoch === vacantEpoch) {
					vacantHistory = historyFor(platform);
					vacantSharedAt ??= vacantHistory.revision;
				}
				if (live) {
					rememberDelivery(live, live.seq);
					const history = historyFor(platform);
					if (history !== live.history) history.record(topic, epoch, live.seq);
					supersedePending(inFlight, topic, epoch, live.history);
				}
				sync.call(platform, topic, epoch);
			}
		} catch { /* best effort */ }
	}

	// A bump callback can itself publish the first row of the next generation.
	function resetPlatformEpoch(platform, topic) {
		if (topics.has(topic)) return;
		try {
			// A new token is already waiting to be installed. Keep custom
			// notifications but skip a second mint on the built-in platform.
			const bump = platform?.bumpTopicEpoch;
			if (bump && bump !== historyFor(platform).bumpTopicEpoch) bump.call(platform, topic);
		} catch { /* the replay epoch still moved */ }
		if (!topics.has(topic)) syncPlatformEpoch(platform, topic, vacantEpoch);
	}

	function restarted(state, platform) {
		state.retired = true;
		nextVacantEpoch(state.epoch);
		resetPlatformEpoch(platform, state.topic);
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

	/**
	 * Touch a topic in the LRU order without creating it. Call this from read
	 * operations (seq, since, replay) so topics under active use are not evicted
	 * while cold topics with earlier creation times are still around.
	 * @param {string} topic
	 */
	function touchTopic(topic) {
		const state = topics.get(topic);
		if (state !== undefined && state !== newest) promoteTopic(state);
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
				if (topics.delete(evicted.topic)) restarted(evicted, platform);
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
			if (topics.delete(evicted.topic)) restarted(evicted, platform);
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

	function notePublished(platform, state, seq, reservation) {
		if (reservation.superseded) return;
		if (reservation.previous !== null) supersedePending(reservation.previous, state.topic, state.epoch, state.history);
		// A clear during fan-out cannot retract the frame. Record the
		// delivery but do not reinstall a generation that already ended.
		rememberDelivery(state, seq);
		if (state.retired) return;
		// Successful writes always have a ring. Synchronize directly without
		// the vacant-token bookkeeping. The provider getter can still retire,
		// replace or rotate the generation, so recheck it before calling.
		const epoch = state.epoch;
		try {
			const sync = platform[WS_SYNC_TOPIC_EPOCH];
			if (typeof sync === 'function' && !state.retired && !reservation.superseded && epoch === state.epoch) {
				const history = historyFor(platform);
				if (history !== state.history) history.record(state.topic, epoch, seq);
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
		// Even a first send can throw after reaching a peer. If the
		// provider cannot sync the rotation it still advertises this
		// token to other buffers, so fence it before rotating.
		state.history.markDisplaced(state.topic);
		if (!reservation.superseded) rememberDelivery(state, vacant ? state.seq : state.seq + 1);
		state.emptyEpoch = undefined;
		state.epoch = vacant && previous === vacantEpoch
			? nextVacantEpoch(previous)
			: freshEpoch(previous);
		if (vacant) noteVacantObserved(state.topic, state.epoch, undefined, state.history);
		if (!reservation.superseded) syncPlatformEpoch(platform, state.topic, state.epoch, vacant ? undefined : state, reservation);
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
	 * @param {boolean} wasObservedVacant
	 * @returns {ReplayPublishOutcome}
	 */
	function publishNew(platform, publishFn, topic, event, data, state, seq, wasObservedVacant) {
		const outermost = firstPending === noPending;
		const marked = outermost || (firstPending !== topic && !nestedPending?.has(topic));
		if (outermost) firstPending = topic;
		else if (marked) (nestedPending ??= new Set()).add(topic);
		const reservation = reserveDelivery(state);
		try {
			const result = publishFn.call(platform, topic, event, data, { seq, epoch: state.epoch });
			notePublished(platform, state, seq, reservation);
			return committed(seq, result);
		} catch (err) {
			const stillCurrent = topics.get(topic) === state;
			if (!stillCurrent && !reservation.superseded) rememberDelivery(state, state.seq);
			if (stillCurrent && state.seq === seq) {
				topics.delete(topic);
				unlinkTopic(state);
				if (wasObservedVacant) noteVacantObserved(topic, state.epoch === vacantEpoch ? null : state.epoch, state.emptyEpoch, state.history);
				invalidateUncertainCursor(platform, state, event, true, reservation);
			}
			return fanoutError(seq, stillCurrent && state.seq !== seq && state.buf[0].seq === seq, err);
		} finally {
			releaseDelivery(reservation);
			if (outermost) firstPending = noPending;
			else if (marked) nestedPending?.delete(topic);
			evictOverflow(platform, topic);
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
		let snapshot = data;
		if (data != null && typeof data === 'object') {
			try { snapshot = structuredClone(data); } catch { snapshot = JSON.parse(JSON.stringify(data)); }
		}
		// Reject an invalid sequence before a platform getter can run.
		const checked = newest !== null && newest.topic === topic ? newest : topics.get(topic);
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
			const history = historyFor(platform);
			const initialEpoch = vacantTopicEpoch(topic, platform, firstSeq, false, history);
			state = topics.get(topic);
			if (state === undefined) {
				buf[0] = { seq: firstSeq, topic, event, data: snapshot };
				const observed = observedVacantTopics.get(topic);
				state = { topic, retired: false, previous: null, superseded: false, history, delivery: null, emptyEpoch: observed?.emptyEpoch, older: null, newer: null, seq: firstSeq, epoch: initialEpoch, buf, start: 0, len: 1 };
				if (seq !== undefined) state[CALLER_FLOOR] = seq - 1;
				try {
					topics.set(topic, state);
				} catch (error) {
					return { outcome: 'storage-rejected', persisted: false, broadcasted: false, phase: 'storage', error };
				}
				if (observed) observedVacantTopics.delete(topic);
				if (initialEpoch === vacantEpoch && history !== unverified) {
					vacantSharedAt ??= history.revision;
					vacantHistory = history;
				}
				lastPlatform = platform;
				appendTopic(state);
				return publishNew(platform, publishFn, topic, event, data, state, firstSeq, !!observed);
			}
		}
		if (state !== checked || state.seq !== checkedSeq) prevFloor = floorForPublish(state, seq);
		if (lastPlatform !== platform) lastPlatform = platform;
		if (newest !== state) promoteTopic(state);
		// A partial ring always starts at zero. Once full, it stays full
		// and the next write replaces the oldest row. Keep its fields for
		// rollback and the attempted seq for reentrant delivery. On a
		// caller-numbered topic the overwritten seq becomes the new floor.
		const prevSeq = state.seq, prevStart = state.start, prevLen = state.len;
		let slot, overwritten, oldEvent, oldData, oldSeq;
		const next = seq !== undefined ? seq : prevSeq + 1;
		state.seq = next;
		if (prevLen < maxSize) {
			slot = prevLen;
			state.len = prevLen + 1;
			state.buf[slot] = { seq: next, topic, event, data: snapshot };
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
			overwritten.data = snapshot;
		}
		const reservation = reserveDelivery(state);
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
			if (!stillCurrent && !reservation.superseded) rememberDelivery(state, state.seq);
			if (stillCurrent && state.seq === next) {
				if (overwritten === undefined) state.buf[slot] = overwritten;
				else {
					overwritten.seq = oldSeq;
					overwritten.event = oldEvent;
					overwritten.data = oldData;
				}
				state.seq = prevSeq;
				if (prevFloor !== undefined) state[CALLER_FLOOR] = prevFloor;
				state.start = prevStart;
				state.len = prevLen;
				invalidateUncertainCursor(platform, state, event, false, reservation);
			}
			return fanoutError(next, stillCurrent && state.buf[slot]?.seq === next, err);
		} finally {
			releaseDelivery(reservation);
		}
		return committed(next, result);
	}

	/** @type {ReplayBuffer} */
	const buffer = {
		get features() { return features; },

		publish,

		seq(topic) {
			touchTopic(topic);
			const state = topics.get(topic);
			return state ? state.seq : 0;
		},

		currentEpoch(topic) {
			touchTopic(topic);
			const state = topics.get(topic);
			return state ? state.epoch : vacantTopicEpoch(topic);
		},

		cachedEpoch(topic) {
			const state = topics.get(topic);
			return state ? state.epoch : vacantTopicEpoch(topic);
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
			const current = state ? state.epoch : vacantTopicEpoch(topic);
			if (staleCursor(topic, state, since, epoch, current)) return null;
			if (!state) return [];
			return readSince(state, since);
		},

		read(topic, sinceSeq, epoch) {
			touchTopic(topic);
			const state = topics.get(topic);
			const seq = state ? state.seq : 0;
			const current = state ? state.epoch : vacantTopicEpoch(topic);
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
			if (staleCursor(topic, state, sinceSeq, epoch, current)) return { events: [], seq, epoch: current, complete: false };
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
			const effectiveEpoch = state ? state.epoch : vacantTopicEpoch(topic, platform);
			syncPlatformEpoch(platform, topic, effectiveEpoch, state);
			if (staleCursor(topic, state, sinceSeq, epoch, effectiveEpoch)) {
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
				state.retired = true;
				dropped.push(topic);
				droppedEpochs.add(state.epoch);
			}
			topics.clear();
			oldest = null;
			newest = null;
			if (dropped.length === 0) return;
			nextVacantEpoch(droppedEpochs);
			for (const topic of dropped) resetPlatformEpoch(lastPlatform, topic);
		},

		clearTopic(topic) {
			const state = topics.get(topic);
			if (state) {
				topics.delete(topic);
				unlinkTopic(state);
				restarted(state, lastPlatform);
			}
		}
	};

	return buffer;
}
