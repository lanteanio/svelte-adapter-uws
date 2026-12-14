// Substituted by the adapter's build step; a free identifier until then.
/* global WS_OPTIONS */
import { hasSendMethod, checkSendFilter, snapshotBatchEntries } from '../utils/publish-options.js';
import { requestSendFailureDetail } from '../utils/request-outcome.js';
import { wsModule } from '../ws-handler-bridge.js';
import { runUnsubscribeHook } from '../utils/unsubscribe-hook.js';
import { metricsRegistry } from '../metrics-bridge.js';
import { metricsSnapshot } from './metrics-snapshot.js';
import { validateMetricsRegistry, createMetricRegistry, isBuiltInMetricsRegistry, hasBuiltInUserMetrics } from '../utils/metrics.js';
import { isClosePending } from '../utils/close-frame.js';
import { sendWireRetirement } from '../utils/wire-retirement.js';
import { isWarmupRequest } from './warmup-registry.js';
import { parentPort, workerData } from 'node:worker_threads';
import { isUint8Array } from 'node:util/types';
import { deliveryAuthorization, canCorkPreparedBatch, sendBorrowedFrame } from './delivery-authorization.js';
import { canSubscribeImmediately, exceedsSubscriptionCap, exceedsPendingSubscribeCap, deniesUngrantedObserve } from '../utils/subscribe-policy.js';
import { MAX_COALESCED_KEYS_PER_CONNECTION, MAX_PENDING_REQUESTS_PER_CONNECTION, MAX_PENDING_SUBSCRIBES_PER_CONNECTION, MAX_SUBSCRIPTIONS_PER_CONNECTION, WS_ATTRIBUTION, WS_CAPS, WS_COALESCED, WS_PENDING_REQUESTS, WS_PLATFORM, WS_PUBLISH_GRANT, WS_REVOKED_UNSUBSCRIBE, WS_COHORT_JOIN, WS_COHORT_LEAVE, WS_SYNC_TOPIC_EPOCH, WS_RELEASE_MEMBERSHIP, WS_SUBSCRIPTIONS, WS_TOPIC_IDS, assert, fatal, beginPendingSubscribe, pendingSubscribeTotal, settlePendingSubscribe, settleHeldSubscribe, membershipUnconfirmed, requiresObserverMembership, isSettledSubscriptionRegistry, isSubscriptionSettled, settleDeniedSubscribe, unwindRevokedMembership, collapseByCoalesceKey, CoalescedQueue, completeEnvelope, envelopeData, createScopedTopic, createTopicHelperCache, isValidWireTopic, mintTopicEpoch, overrideTopicEpoch, topicEpochValue, readAssertionCounts, resolveEntrySeq, readCommitHook, readBatchCommitHook, runBatchEntryCommits, throwCommitErrors, reportBatchCommits, settleBatchCommits, resolveSendSeq, resolveReceivedSeq, stampSeqValue, assertStampableSeq, throwInvalidSeq, tombstonePendingSubscribe, releaseDerivedSubscriptions, confirmServerGrant, recheckWireSubscriptions, addLogicalSubscription, removeLogicalSubscription, wrapBatchEnvelopes } from '../utils.js';
import { egressGate, resolvePublishTenant, admitPublishEgress, admitTopicEgress, admitTenantEgress, chargePublishEgress, chargeDirectEgress, excludedRecipient, binaryFrameChargeBytes, envelopeWireBytes, markAdmitted, rememberPreparedBody, preparedBatchBody, admittedByBatch } from './egress-budget.js';
import { BATCH_HOIST_CAP, FRAME_ENCODER, borrowFrameWriter, WIRE_ID_BATCH_CAP, WIRE_NO_SEQ_CAP, buildBinaryFrame, buildBinaryGenerationFrame, evictUnsubscribedTopicWireIds } from '../wire.js';
import { sendControl } from './control-egress.js';
import { isReplayGenerationEpoch, readPublishEpoch, resolvePublishEpoch, resolveSendEpoch } from '../replay-generation.js';
import { now, monotonicNow, clearTimer, setTimer, randomBytes, randomFloat, randomU32, randomUuid } from '../runtime.js';
import { createCoarseTimingWheel } from '../utils/timing-wheel.js';
import { capCounts, gameFanoutSockets, captureResumeFrame, counters, maxSeenSeq, divergenceDiagnostics, pressureListeners, pressureSnapshot, publishRateListeners, recordSeen, recordStampedSeen, resumeBuffers, sharedTopics, sharedTopicPrefixes, registerSharedCodecPrefixes, matchSharedTopicPrefix, subscribeAuth, topicSeqs, topicSubscribers, wsConnections } from './state.js';
import { captureDeferredBodies, deferredBodies, prepareBatchPublications, completeSerializedEnvelope, finishGameEnvelope, WS_REPLAY_AUTHORITY, replayAuthority, advertiseReplayAuthority } from '../utils/epoch.js';
import { app, wsDebug, WS_COMPRESSION_ON, ALLOW_NON_ASCII_TOPICS } from './config.js';
import { envelopePrefix } from './envelope-cache.js';
import { batchRelay, batchRelayCoalesced, relayBatched } from './relay.js';
import { readHlc } from './hlc.js';
import { BATCH_FRAME_WARN_BYTES, bumpOut, bumpOutUserData, warnLargeBatchFrame } from './pressure-metrics.js';
import { flushCoalescedFor, runUserSubscribeGate, hasUserSubscribeHook, sendSubscribeDenied } from './subscribe-hooks.js';
import { ensureWireId, ensureWireState, poisonWireState, wireStatePoisoned, hasPoisonedWireCap } from './wire-state.js';
import { GAME_FANOUT_CAP, GAME_FANOUT_SCHEMA_VERSION, gameRoomUsesJson, markGameRoomJson, gameDeliveryReceipt, hasGameFanoutRecipient, encodeGameCompact, prepareGamePublish, assertGameLaneClusterSafe } from './game-ingress.js';
import { assertClusterSequenceAuthority, assertClusterSequenceAuthorityValues, assertBatchSequenceAuthority, assertBatchEntrySequenceAuthority } from './cluster-sequence-policy.js';

// The relay receive half's token, passed as an argument to publishWire and
// compared by identity. Module-private on purpose: it is never exported, never
// placed on any object a caller can reach, and never used as a property key,
// so there is nothing to name and nothing to answer. What it gates is every
// origin-side guard at once - the cluster sequence-authority rule, the seq
// value check, the egress decision, the publish counter, the max-seen record,
// the stamp, and the relay decision - because a sibling worker already did all
// of them for this frame.
const RELAY_RECEIVE = Symbol('adapter-uws.relay-receive');

// The stateless publishWireBatch lane's token, passed in publishWire's relay
// token slot with the entry's prepared body and payload in the seq slot. Never
// exported or used as a key, so no other caller can hand publishWire bytes it
// did not serialize itself.
const BATCH_PREPARED = Symbol('adapter-uws.batch-prepared');
import { registerWireCodec as _registerWireCodec, getWireCodec } from './codec-registry.js';
import { createSharedTopicEntry, joinSharedCohort, leaveSharedCohort } from './cohort.js';
import { getSharedWireId, sharedWireIdRefs, sharedJsonCohortRefs, sharedCohortRefs, sharedTopicAvailable, reportSharedTopicsFull, MAX_SHARED_TOPICS } from './shared-wire-id.js';
import { deliverStatefulWireBatch, deliverStatelessWireFanout, encodeStatelessWirePayload, statefulEnvelopeLength, statefulEnvelopeReader, statefulWireData } from './wire-fanout.js';
import { runtimeVersionInfo } from '../version-info.js';
import { ADAPTER_ERROR_IDS, REQUEST_CLOSED_DETAIL, adapterConsoleLine, adapterErrorMessage } from '../error-registry.js';
import { seqBound } from './seq-bound.js';
import { versionByte } from '../utils/codec-version.js';
import { privateValueMetadata } from '../utils/observability-privacy.js';
import { resolveTraceContext, trace } from '../tracing.js';
import { emitOperationalEvent } from '../diagnostic.js';
import { createRelayCodecReporter } from '../utils/relay-codec-report.js';

// A relayed wire publish re-encodes on this worker for its own capable
// subscribers, and no application caller is on the stack to receive a codec
// exception: it would escape into the relay dispatch and take the worker down.
// The receive half therefore contains the codec: a throw or a non-Uint8Array
// result is recorded and answered with this marker, and the affected
// connections get this frame's JSON envelope. Only an encode against a
// connection's own codec state also poisons that connection's capability until
// reconnect, because that encode may have advanced the state for a frame the
// client never decodes. A stateless or baseline encode keeps no state to fall
// out of step, so the next frame is encoded again. Containment is decided
// before anything is sent, so no recipient receives the frame twice.
const RELAY_CODEC_FAILED = Symbol('adapter-uws.relay-codec-failed');

/**
 * Consult a stateful wire codec's optional pure O(1) `canEncode(event, data)`
 * predicate. Returning `true` means the codec guarantees `encode(event, data, state)`
 * returns `null` for every connection state, so the caller can bypass the
 * per-connection stateful walk. On the relay path (`isRelay`), exceptions are
 * contained and fail open (`false`) so a throwing predicate can never crash
 * cross-worker dispatch; on the origin path, exceptions propagate before any
 * seq/watermark/stats/resume mutation.
 *
 * @param {any} wire
 * @param {string} event
 * @param {unknown} data
 * @param {boolean} isRelay
 * @returns {boolean}
 */
function codecDeclinesWire(wire, event, data, isRelay) {
	if (typeof wire.canEncode !== 'function') return false;
	if (isRelay) {
		try { return wire.canEncode(event, data) === false; }
		catch { return false; }
	}
	return wire.canEncode(event, data) === false;
}

/**
 * Pure O(1)-per-entry batch counterpart to {@link codecDeclinesWire}: returns
 * `true` only when BOTH `<event>-batch` AND every individual entry `<event>`
 * decline, so a batch whose per-entry fallback would still binary-encode any
 * entry stays on the stateful path.
 *
 * @param {any} wire
 * @param {string} event
 * @param {unknown[]} datas
 * @param {boolean} [isRelay]
 * @returns {boolean}
 */
function codecDeclinesWireBatch(wire, event, datas, isRelay = false) {
	if (typeof wire.canEncode !== 'function') return false;
	if (!codecDeclinesWire(wire, event + '-batch', { updates: datas }, isRelay)) return false;
	for (let i = 0; i < datas.length; i++) {
		if (!codecDeclinesWire(wire, event, datas[i], isRelay)) return false;
	}
	return true;
}

/**
 * One relay-receive encode. An undefined state calls the stateless arity.
 * @param {any} wire @param {string} event @param {unknown} data @param {any} state
 * @param {{ failure: string | null, connections: number }} report
 */
function encodeRelayWirePayload(wire, event, data, state, report) {
	try {
		const payload = state === undefined ? wire.encode(event, data) : wire.encode(event, data, state);
		if (payload == null || isUint8Array(payload)) return payload;
		report.failure = 'invalid-payload';
	} catch {
		report.failure = 'encode-threw';
	}
	return RELAY_CODEC_FAILED;
}

/**
 * The stateless relay-receive encode. A failure is contained before anything
 * is sent: the frame takes the declined path (null), so every subscriber gets
 * its JSON envelope, and the next frame is encoded again. The count of capable
 * subscribers that received JSON instead is taken only on failure.
 * @param {any} wire @param {string} event @param {unknown} data @param {string} topic
 * @returns {Uint8Array | null | undefined}
 */
function relayStatelessWirePayload(wire, event, data, topic) {
	const report = { failure: null, connections: 0 };
	const payload = encodeRelayWirePayload(wire, event, data, undefined, report);
	if (payload !== RELAY_CODEC_FAILED) return payload;
	reportRelayCodecFailure(String(wire.capability), /** @type {string} */ (report.failure), topic, () => {
		let connections = 0;
		for (const ws of topicSubscribers.members(topic)) {
			let ud;
			try { ud = ws.getUserData(); } catch { continue; }
			if (ud[WS_SUBSCRIPTIONS]?.has(topic) && ud[WS_CAPS]?.has(wire.capability) && !wireStatePoisoned(ud, wire.capability)) connections++;
		}
		return connections;
	});
	return null;
}

/**
 * Reports relay codec failures, at most one event per codec and failure kind
 * per interval plus a counted summary (utils/relay-codec-report.js). The codec
 * error itself is never reported: its message can echo the payload.
 */
const reportRelayCodecFailure = createRelayCodecReporter({
	monotonicNow,
	setTimer,
	clearTimer,
	emit(attributes) {
		try {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.relay',
				event: 'relay.codec.failed',
				severity: 'error',
				dataClass: 'pseudonymous',
				message: 'A relayed wire codec failed to encode on this worker; the affected connections received that frame as JSON.',
				attributes: {
					errorId: ADAPTER_ERROR_IDS.RELAY_CODEC_FAILED,
					failure: attributes.failure,
					// The registered codec identifier, not application data.
					capability: attributes.capability,
					topic: attributes.topic === null ? null : privateValueMetadata(attributes.topic, 'topic'),
					connections: attributes.connections,
					repeated: attributes.repeated
				}
			});
		} catch { /* reporting must not escape the relay receive */ }
	}
});

/**
 * Reports connections a wire publish could not reach because its value has no
 * JSON form and they needed the JSON envelope only after the seq was stamped
 * (see publishWire). Bounded like the relay codec report: one event per codec
 * per interval, then a counted summary. The serialization error is not
 * reported: a throwing toJSON can echo the payload in its message.
 */
const reportUnsentJsonFallback = createRelayCodecReporter({
	monotonicNow,
	setTimer,
	clearTimer,
	emit(attributes) {
		try {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.wire',
				event: 'wire.json-fallback.unserializable',
				severity: 'error',
				dataClass: 'pseudonymous',
				message: 'A wire publish value had no JSON form when a connection needed its JSON envelope; that connection did not receive the frame.',
				attributes: {
					errorId: ADAPTER_ERROR_IDS.WIRE_FALLBACK_UNSERIALIZABLE,
					// The registered codec identifier, not application data.
					capability: attributes.capability,
					topic: attributes.topic === null ? null : privateValueMetadata(attributes.topic, 'topic'),
					connections: attributes.connections,
					repeated: attributes.repeated
				}
			});
		} catch { /* reporting must not escape a publish that already went out */ }
	}
});

// Lazily-built LRU cache of scoped topic helpers, bound to platform.publish once
// on first platform.topic() call (platform.publish exists by then). Reuses one
// helper object per topic name instead of allocating a fresh one each call.
/** @type {((name: string) => ReturnType<typeof createScopedTopic>) | null} */
let _topicHelperCache = null;

/**
 * platform.processId, read once: the primary's value on a worker, minted here
 * single-process.
 * @type {string | null}
 */
let processIdValue = null;

/**
 * Wire bytes for `recipients` copies of one JSON envelope. Measured exactly
 * only while a BYTES ceiling is armed: the exact measurement walks the
 * envelope, so paying it with nothing deciding on the result would tax every
 * publish on a server that configured no budget - or configured one that
 * counts messages rather than bytes. See `envelopeWireBytes`.
 *
 * @param {string} envelope
 * @param {number} recipients
 * @returns {number}
 */
function chargeableBytes(envelope, recipients) {
	return envelopeWireBytes(envelope, recipients, egressGate.bytesArmed);
}

/**
 * The whole-batch egress decision, taken before any entry is stamped or sent.
 *
 * Every topic in the batch admits its own share, and every tenant admits ONCE
 * against the pooled weight of the topics it owns here - asking per topic
 * against a window nothing has charged yet would let a batch spanning N topics
 * of one tenant pass N times against the same allowance. One refusal refuses
 * the whole batch: a batch that delivered a prefix and refused the tail would
 * be the mid-batch shedding this budget forbids.
 *
 * `sharedRecipients` is the recipient count every entry shares (the all-see-all
 * fast path dispatches on one topic); pass null to read each topic's own count.
 *
 * @param {Array<{ topic: string }>} messages
 * @param {number | null} sharedRecipients
 * @returns {boolean}
 */
function admitBatchEgress(messages, sharedRecipients) {
	/** @type {Map<string, number>} */
	const perTopic = new Map();
	for (let i = 0; i < messages.length; i++) {
		perTopic.set(messages[i].topic, (perTopic.get(messages[i].topic) || 0) + 1);
	}
	/** @type {Map<string, { m: number, d: number, topic: string }> | null} */
	const perTenant = egressGate.tenantArmed ? new Map() : null;
	for (const [t, c] of perTopic) {
		const recipients = sharedRecipients === null ? topicSubscribers.count(t) : sharedRecipients;
		const deliveries = c * recipients;
		if (!admitTopicEgress(t, c, deliveries)) return false;
		if (perTenant === null) continue;
		const ten = resolvePublishTenant(t);
		if (ten === null) continue;
		const agg = perTenant.get(ten);
		if (agg === undefined) perTenant.set(ten, { m: c, d: deliveries, topic: t });
		else { agg.m += c; agg.d += deliveries; }
	}
	if (perTenant !== null) {
		for (const [ten, agg] of perTenant) {
			if (!admitTenantEgress(ten, agg.topic, agg.m, agg.d)) return false;
		}
	}
	return true;
}

/**
 * @param {string} topic
 * @param {string} envelope
 * @param {boolean} compress
 * @param {ReturnType<typeof deliveryAuthorization.cache>} [cache]
 * @returns {boolean}
 */
export function publishJsonFanout(topic, envelope, compress, cache = null) {
	const targets = deliveryAuthorization.armed
		? topicSubscribers.candidates(app, topic)
		: wsConnections;
	return deliveryAuthorization.publish(
		app, targets, topic, envelope, false, compress, topic, cache
	);
}

const requestTimeoutWheel = createCoarseTimingWheel({ tickMs: 250, slots: 256, exactThresholdMs: 500 });

/**
 * Cancel a pending `requestSocket` timeout handle.
 * @param {any} handle
 */
export function cancelRequestTimer(handle) {
	requestTimeoutWheel.cancel(handle);
}

function requestSocket(ws, event, data, options, topic) {
	let userData;
	try { userData = ws.getUserData(); }
	catch {
		counters.closedWsAborts++;
		return Promise.reject(new Error(adapterErrorMessage(
			ADAPTER_ERROR_IDS.REQUEST_CLOSED,
			REQUEST_CLOSED_DETAIL.NEVER_SENT
		)));
	}
	let pending = userData[WS_PENDING_REQUESTS];
	if (!pending) {
		pending = new Map();
		userData[WS_PENDING_REQUESTS] = pending;
	}
	assert(pending instanceof Map, 'request.pending-type', null);
	if (pending.size >= MAX_PENDING_REQUESTS_PER_CONNECTION) {
		return Promise.reject(new Error(
			'pending requests exceeded ' + MAX_PENDING_REQUESTS_PER_CONNECTION +
			' on this connection'
		));
	}
	const ref = counters.nextRequestRef++;
	const timeoutMs = (options && options.timeoutMs) || 5000;
	return new Promise((resolve, reject) => {
		const timer = requestTimeoutWheel.schedule(timeoutMs, () => {
			if (pending.delete(ref)) reject(new Error(adapterErrorMessage(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT)));
		});
		const entry = { resolve, reject, timer, status: 2, held: false };
		pending.set(ref, entry);
		const payload = JSON.stringify({ type: 'request', ref, event, data: data ?? null });
		// The send outcome is recorded so the close sweep can say which
		// side of transmission the close landed on: 2 (DROPPED) means the
		// frame never reached the transport even though the call returned,
		// and a frame the delivery policy still holds (`held`, kept by the
		// policy's boundary until the frame is handed over) has not either.
		try { entry.status = deliveryAuthorization.send(ws, payload, false, false, topic, null, entry); }
		catch {
			counters.closedWsAborts++;
			cancelRequestTimer(timer);
			pending.delete(ref);
			reject(new Error(adapterErrorMessage(
				ADAPTER_ERROR_IDS.REQUEST_CLOSED,
				requestSendFailureDetail(ws)
			)));
			return;
		}
		if (entry.status !== 2) bumpOutUserData(userData, payload);
	});
}

/**
 * Establish membership before deciding whether a cold publish needs JSON.
 * A refused wire-id moves the subscriber to the JSON cohort. A full table
 * stays on the regular admission path so it only scans for a slot once.
 * @param {string} topic
 * @param {string} capability
 */
function promoteSharedTopic(topic, capability) {
	const entry = createSharedTopicEntry(topic, capability);
	sharedTopics.set(topic, entry);
	for (const ws of topicSubscribers.members(topic)) {
		if (isClosePending(ws)) continue;
		let ud;
		try { ud = ws.getUserData(); } catch { continue; }
		const subs = ud[WS_SUBSCRIPTIONS];
		if (!subs || !subs.has(topic)) continue;
		joinSharedCohort(ws, ud, topic, entry);
	}
	return entry;
}

function prepareSharedTopic(topic, capability, mayPromote = true) {
	const entry = sharedTopics.get(topic);
	if (entry !== undefined || sharedTopics.size >= MAX_SHARED_TOPICS || !mayPromote) return entry;
	if (app.numSubscribers(topic) === 0 || !sharedTopicAvailable(sharedTopics, topic, app, sharedCohortRefs)) return undefined;
	return promoteSharedTopic(topic, capability);
}

/**
 * Return the `sharedTopics` entry for `topic`, pre-registering it on the first
 * subscription when `topic` matches a registered `shared: true` prefix.
 *
 * Pre-registration only fires when this socket is the sole live subscriber
 * (`topicSubscribers.count(topic) === 1`), so an earlier non-cohorted
 * subscriber (subscribed before `registerWireCodec` ran, via another lane, or
 * during `MAX_SHARED_TOPICS` saturation) can never be stranded outside the
 * cohorts: leaving `sharedTopics` unset lets the first `publishWire` run its
 * retroactive migration walk across every current subscriber. Respects the
 * `MAX_SHARED_TOPICS` ceiling via `sharedTopicAvailable`.
 *
 * @param {string} topic
 * @returns {{ capability: string, bin: string, json: string } | undefined}
 */
export function resolveSharedTopicOnSubscribe(topic) {
	let entry = sharedTopics.get(topic);
	if (entry !== undefined) return entry;
	if (sharedTopicPrefixes.length === 0) return undefined;
	const capability = matchSharedTopicPrefix(sharedTopicPrefixes, topic);
	if (capability === null) return undefined;
	if (topicSubscribers.count(topic) !== 1) return undefined;
	if (!sharedTopicAvailable(sharedTopics, topic, app, sharedCohortRefs)) return undefined;
	entry = createSharedTopicEntry(topic, capability);
	sharedTopics.set(topic, entry);
	return entry;
}

/** @type {import('../../index.js').Platform} */
export const platform = {
	authorizeDelivery(callback, options) { deliveryAuthorization.configure(callback, options); },
	/**
	 * The active operation context, or the connection context outside an active
	 * child operation. AsyncLocalStorage keeps concurrent RPCs on one socket
	 * isolated; the per-connection fallback is inherited by Platform clones.
	 */
	get traceContext() {
		return resolveTraceContext(this);
	},

	// One frozen vendor-neutral tracing surface shared by every Platform clone.
	// Providers are configured at build time; without one its run() path is a
	// direct callback; explicit withContext() boundaries still apply.
	trace,

	// The observer lane's deny-unwind (authorizeDerivedSubscribe) runs the
	// app's unsubscribe hook through this slot - the shared primitive has no
	// module reference to wsModule. Symbol-keyed: invisible to Object.keys /
	// JSON / spread, unreachable from wire input. See WS_REVOKED_UNSUBSCRIBE.
	[WS_REVOKED_UNSUBSCRIBE](ws, topic, ud) {
		runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
	},
	// trackedSubscribe / trackedUnsubscribe join and leave this worker's shared
	// cohorts through these slots, so a plugin's server-side membership on a
	// shared topic is served the cohort-split publish. See WS_COHORT_JOIN.
	[WS_RELEASE_MEMBERSHIP](ws, ud, topic) {
		try { ws.unsubscribe(topic); } catch { return null; }
		return removeLogicalSubscription(ud[WS_SUBSCRIPTIONS], topic);
	},
	[WS_COHORT_JOIN](ws, ud, topic) {
		if (isClosePending(ws)) return;
		const entry = resolveSharedTopicOnSubscribe(topic);
		if (entry !== undefined) joinSharedCohort(ws, ud, topic, entry);
	},
	[WS_COHORT_LEAVE](ws, ud, topic) {
		const entry = sharedTopics.get(topic);
		if (entry !== undefined) leaveSharedCohort(ws, ud, topic, entry);
		const evictedTopicIds = evictUnsubscribedTopicWireIds(ud, WS_TOPIC_IDS, WS_SUBSCRIPTIONS);
		if (evictedTopicIds.length > 0 && !isClosePending(ws) && ud[WS_CAPS]?.has(WIRE_ID_BATCH_CAP)) {
			sendWireRetirement(ws, evictedTopicIds, sendControl);
		}
	},
	[WS_REPLAY_AUTHORITY]: replayAuthority,
	[WS_SYNC_TOPIC_EPOCH](topic, epoch) {
		if (isReplayGenerationEpoch(epoch) && topicEpochValue(topic) !== epoch) overrideTopicEpoch(topic, epoch);
	},
	/**
	 * Publish a message to all WebSocket clients subscribed to a topic.
	 * Auto-wraps in a { topic, event, data } envelope that the client store understands.
	 * No-op if no clients are subscribed - safe to call unconditionally.
	 */
	publish(topic, event, data, options) {
		if (typeof topic !== 'string' || typeof event !== 'string') throw new TypeError('Topic/event names must be strings.');
		// One read per option field, before anything judges them. The value the
		// authority check refuses and the value the stamp uses must be the SAME
		// read: an options object with a stateful `seq` accessor could otherwise
		// answer the check with `false` and hand the stamp a number - accepted,
		// stamped, and relayed, the exact combination the check exists to refuse.
		// The batch lane already follows this one-read rule; locals keep this
		// hottest lane allocation-free.
		const seqOption = options != null ? options.seq : undefined;
		const epochOption = resolvePublishEpoch(options != null ? options.epoch : undefined);
		const relayOption = options != null ? options.relay : undefined;
		const compressOption = options != null ? options.compress : undefined;
		const jitterOption = options != null ? options.jitterMs : undefined;
		const onCommit = readCommitHook(options, 'publish');
		assertClusterSequenceAuthorityValues(seqOption, relayOption);
		// The VALUE, ahead of the ceiling below. Stamping is the last step on
		// this lane, so a seq the wire cannot carry used to be answered with a
		// plain `false` while the budget was armed - indistinguishable from the
		// ordinary shed - and with the TypeError only once load dropped. A
		// programming error must not surface on a schedule set by traffic.
		assertStampableSeq(seqOption);
		if (deliveryAuthorization.deciding) {
			const capturedEpoch = seqOption !== false && seqOption !== null
				? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue))
				: null;
			const captured = { seq: seqOption, epoch: capturedEpoch, relay: relayOption, compress: compressOption, jitterMs: jitterOption, onCommit };
			rememberPreparedBody(captured, preparedBatchBody(options) ?? (envelopePrefix(topic, event) + envelopeData(data)));
			if (admittedByBatch(options)) markAdmitted(captured);
			deliveryAuthorization.deferOperation(() => builtinPublish.call(platform, topic, event, data, captured));
			return app.numSubscribers(topic) > 0 || !!(parentPort && relayOption !== false);
		}
		const operation = deliveryAuthorization.begin();
		try {
			// Egress recipients are the topic's local native subscribers, read once
			// per logical publish; the ceiling decision runs BEFORE the sequence is
			// stamped, so a refused publish leaves no client-visible seq gap and
			// nothing reaches the native layer or the relay.
			const recipients = topicSubscribers.count(topic);
			let egressTenant = null;
			if (egressGate.armed) {
				egressTenant = resolvePublishTenant(topic);
				// The admitted marker names an event whose batch already decided for
				// the whole call (publishBatched's slow path). It still charges
				// below - every event is its own logical publish in the ledger -
				// but re-deciding here would deliver a prefix of an atomic batch.
				if (!admittedByBatch(options) &&
					!admitPublishEgress(topic, egressTenant, 1, recipients)) return false;
			}
			// Serialize before stamping: a refused value must not consume a sequence
			// number or raise the recovery watermark for a frame that never existed.
			const preparedBody = preparedBatchBody(options);
			const authSnap = preparedBody === undefined ? deliveryAuthorization.snapshot(data) : null;
			const body = preparedBody ?? (envelopePrefix(topic, event) + envelopeData(data));
			counters.publishCountWindow++;
			const seq = stampSeqValue(seqOption, topicSeqs, topic, seqBound);
			if (seq !== null) {
				if (typeof seqOption === 'number' || typeof seqOption === 'bigint') recordSeen(maxSeenSeq, topic, seq, seqBound);
				else recordStampedSeen(maxSeenSeq, topic, seq, seqBound);
			}
			const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
			const relayed = !!(parentPort && relayOption !== false);
			const envelope = completeSerializedEnvelope(body, seq, jitterOption, epoch);
			fatal(envelope.length > 0, 'envelope.empty', null);
			chargePublishEgress(topic, egressTenant, 1, recipients, envelope.length, chargeableBytes(envelope, recipients));
			const compress = WS_COMPRESSION_ON && compressOption !== false;
			if (resumeBuffers.size > 0) captureResumeFrame(topic, seq, envelope, compress, epoch);
			const result = publishJsonFanout(topic, envelope, compress, deliveryAuthorization.cache(envelope, topic, event, authSnap));
			counters.publishOutcomeHook?.(result);
			let relayAdmitted = false;
			if (relayed) {
				relayAdmitted = batchRelay(topic, envelope, compress, seq, undefined, undefined, undefined, onCommit !== undefined, epoch);
			}
			if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
			if (wsDebug) {
				console.log('[ws] publish topicRef=%s eventRef=%s bytes=%d delivered=%s',
					privateValueMetadata(topic, 'topic').ref,
					privateValueMetadata(event, 'event').ref,
					envelope.length, result || relayed);
			}
			return result || relayed;

		} finally {
			deliveryAuthorization.finish(operation);
		}
	},

	/**
	 * Deliver a message received from an external cross-instance bus (Redis,
	 * Postgres, NATS, etc.) to local subscribers on this worker only.
	 *
	 * Exempt from local egress admission and egress charge (the origin instance
	 * already charged its own publish and/or bus-level egress), never re-relays
	 * to sibling workers, never bumps the worker publish-rate counter, and never
	 * draws the local in-memory seq counter. Preserves explicit external `seq`,
	 * optional binary `wire` codec delivery, resume-buffer capture, and
	 * `authorizeDelivery` policy enforcement. Plain JSON publishes can carry
	 * a `jitterMs` window.
	 */
	deliverReceived(topic, event, data, options) {
		if (typeof topic !== 'string' || typeof event !== 'string') throw new TypeError('Topic/event names must be strings.');
		const seqOption = options != null ? options.seq : undefined;
		const epochOption = resolvePublishEpoch(options != null ? options.epoch : undefined);
		const compressOption = options != null ? options.compress : undefined;
		const jitterOption = options != null ? options.jitterMs : undefined;
		const wireOption = options != null ? options.wire : undefined;
		if (wireOption !== undefined && wireOption !== null && (typeof wireOption !== 'object' || typeof wireOption.encode !== 'function' || typeof wireOption.capability !== 'string')) {
			throw new TypeError('deliverReceived options.wire must be a wire codec object with capability and encode');
		}
		const seq = resolveReceivedSeq(seqOption);
		if (deliveryAuthorization.deciding) {
			const capturedEpoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
			const captured = {
				seq: seq === null ? false : seq,
				epoch: capturedEpoch,
				compress: compressOption,
				jitterMs: jitterOption,
				wire: wireOption ?? undefined
			};
			rememberPreparedBody(captured, preparedBatchBody(options) ?? (envelopePrefix(topic, event) + envelopeData(data)));
			deliveryAuthorization.deferOperation(() => builtinDeliverReceived.call(platform, topic, event, data, captured));
			return app.numSubscribers(topic) > 0;
		}
		const operation = deliveryAuthorization.begin();
		try {
			const preparedBody = preparedBatchBody(options);
			const authSnap = preparedBody === undefined ? deliveryAuthorization.snapshot(data) : null;
			const body = preparedBody ?? (envelopePrefix(topic, event) + envelopeData(data));
			const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
			if (wireOption != null) {
				if (seq !== null) recordSeen(maxSeenSeq, topic, seq, seqBound);
				const wireOpts = { compress: compressOption === true, epoch };
				rememberPreparedBody(wireOpts, body);
				return builtinPublishWire.call(platform, topic, event, data, wireOption, wireOpts, RELAY_RECEIVE, seq);
			}
			if (seq !== null) recordSeen(maxSeenSeq, topic, seq, seqBound);
			const envelope = completeSerializedEnvelope(body, seq, jitterOption, epoch);
			fatal(envelope.length > 0, 'envelope.empty', null);
			const compress = WS_COMPRESSION_ON && compressOption !== false;
			if (resumeBuffers.size > 0) captureResumeFrame(topic, seq, envelope, compress, epoch);
			const result = publishJsonFanout(topic, envelope, compress, deliveryAuthorization.cache(envelope, topic, event, authSnap));
			counters.publishOutcomeHook?.(result);
			if (wsDebug) {
				console.log('[ws] deliverReceived topicRef=%s eventRef=%s bytes=%d delivered=%s',
					privateValueMetadata(topic, 'topic').ref,
					privateValueMetadata(event, 'event').ref,
					envelope.length, result);
			}
			return result;
		} finally {
			deliveryAuthorization.finish(operation);
		}
	},

	/**
	 * Deliver a batch of events received from an external bus to local
	 * subscribers in one batch frame per capable subscriber (split at 1 MiB
	 * boundaries), EXEMPT from local egress admission and charging. Never
	 * re-relays to sibling workers, never increments publish-rate stats, and
	 * never draws the local in-memory sequence counter.
	 *
	 * Preserves per-entry `seq` (`true` throws `TypeError`), `epoch`,
	 * `jitterMs`, `compress`, `coalesceKey`, resume-buffer capture, and
	 * `authorizeDelivery` enforcement. Compression defaults to `false` (matching
	 * `publishBatched`); a shared batch frame compresses only when every entry
	 * resolves `compress: true` (via its own `options.compress` or the call-level
	 * `options.compress`).
	 */
	deliverReceivedBatch(messages, options) {
		if (!Array.isArray(messages) || messages.length === 0) return;
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i];
			if (m == null || typeof m !== 'object' || typeof m.topic !== 'string' || typeof m.event !== 'string') {
				throw new TypeError('Topic/event names must be strings.');
			}
		}
		const defaultCompress = !!(options && options.compress === true);
		messages = collapseByCoalesceKey(messages);
		if (messages.length === 0) return;

		const msgTopics = new Array(messages.length);
		const msgEvents = new Array(messages.length);
		const msgSeqs = new Array(messages.length);
		const msgEpochs = new Array(messages.length);
		const msgJitters = new Array(messages.length);
		const msgCompress = new Array(messages.length);
		let allCompress = true;
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i];
			msgTopics[i] = m.topic;
			msgEvents[i] = m.event;
			const o = m.options;
			msgSeqs[i] = resolveReceivedSeq(o != null ? o.seq : undefined);
			msgEpochs[i] = resolvePublishEpoch(o != null ? o.epoch : undefined);
			msgJitters[i] = o != null ? o.jitterMs : undefined;
			const c = o != null && o.compress !== undefined ? o.compress === true : defaultCompress;
			msgCompress[i] = c;
			if (!c) allCompress = false;
		}

		if (deliveryAuthorization.deciding) {
			const captured = messages.map((message, i) => ({
				topic: msgTopics[i],
				event: msgEvents[i],
				data: message.data,
				options: {
					seq: msgSeqs[i] === null ? false : msgSeqs[i],
					epoch: msgSeqs[i] !== null ? (msgEpochs[i] ?? readPublishEpoch(this, msgTopics[i], topicEpochValue)) : null,
					jitterMs: msgJitters[i],
					compress: msgCompress[i]
				}
			}));
			captureDeferredBodies(captured, ({ topic, event, data }) => envelopePrefix(topic, event) + envelopeData(data));
			deliveryAuthorization.deferOperation(() => builtinDeliverReceivedBatch.call(platform, captured, { compress: defaultCompress }));
			return;
		}

		const operation = deliveryAuthorization.begin();
		try {
			const batchBodies = operation ? deferredBodies(messages) : undefined;
			const bodies = new Array(messages.length);
			for (let i = 0; i < messages.length; i++) {
				bodies[i] = batchBodies ? batchBodies[i] : envelopePrefix(msgTopics[i], msgEvents[i]) + envelopeData(messages[i].data);
			}

			const firstTopic = msgTopics[0];
			const firstEvent = msgEvents[0];
			let allSameTopic = true;
			let allSameEvent = true;
			for (let i = 1; i < messages.length; i++) {
				if (msgTopics[i] !== firstTopic) { allSameTopic = false; allSameEvent = false; break; }
				if (allSameEvent && msgEvents[i] !== firstEvent) allSameEvent = false;
			}

			let allSeeAll = true;
			let everyoneCapable = true;
			let anyHoistPeer = false;
			let allHoistPeers = allSameTopic;
			/** @type {Set<string> | null} */
			let batchTopics = null;
			if (!allSameTopic) {
				batchTopics = new Set();
				for (let i = 0; i < messages.length; i++) batchTopics.add(msgTopics[i]);
			}
			const connCount = wsConnections.size;
			const hoistPeers = allSameTopic ? capCounts.count(BATCH_HOIST_CAP) : 0;
			const singleTopicO1 = allSameTopic
				&& !deliveryAuthorization.armed
				&& (connCount === 0
					|| (capCounts.count('batch') >= connCount
						&& (hoistPeers === 0 || hoistPeers >= connCount)));
			if (singleTopicO1) {
				anyHoistPeer = connCount > 0 && hoistPeers >= connCount;
				allHoistPeers = true;
			} else {
				for (const ws of batchTopics ? topicSubscribers.any(batchTopics) : topicSubscribers.members(firstTopic)) {
					const ud = ws.getUserData();
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || subs.size === 0) continue;
					let touchesAny = false;
					if (allSameTopic) {
						touchesAny = subs.has(firstTopic);
					} else {
						let touchesAll = true;
						for (const t of /** @type {Set<string>} */ (batchTopics)) {
							if (subs.has(t)) touchesAny = true;
							else touchesAll = false;
						}
						if (touchesAny && !touchesAll) { allSeeAll = false; break; }
					}
					if (!touchesAny) continue;
					const caps = ud[WS_CAPS];
					if (!caps || !caps.has('batch')) { everyoneCapable = false; break; }
					if (allSameTopic) {
						if (caps.has(BATCH_HOIST_CAP)) anyHoistPeer = true;
						else allHoistPeers = false;
					}
				}
			}

			if ((!allSameTopic && !allSeeAll) || !everyoneCapable) {
				for (let i = 0; i < messages.length; i++) {
					const m = messages[i];
					const entryOpts = {
						seq: msgSeqs[i] === null ? false : msgSeqs[i],
						epoch: msgEpochs[i],
						jitterMs: msgJitters[i],
						compress: msgCompress[i]
					};
					rememberPreparedBody(entryOpts, bodies[i]);
					builtinDeliverReceived.call(this, msgTopics[i], msgEvents[i], m.data, entryOpts);
				}
				return;
			}

			/** @type {Array<{ topic: string, env: string, seq: number | null, epoch: number | null }>} */
			const events = new Array(messages.length);
			for (let i = 0; i < messages.length; i++) {
				const topic = msgTopics[i];
				const seq = msgSeqs[i];
				if (seq !== null) recordSeen(maxSeenSeq, topic, seq, seqBound);
				const epoch = seq !== null ? (msgEpochs[i] ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
				const env = completeSerializedEnvelope(bodies[i], seq, msgJitters[i], epoch);
				fatal(env.length > 0, 'envelope.empty', null);
				events[i] = { topic, env, seq, epoch };
			}

			if (resumeBuffers.size > 0) {
				for (let i = 0; i < events.length; i++) {
					captureResumeFrame(events[i].topic, events[i].seq, events[i].env, WS_COMPRESSION_ON && msgCompress[i], events[i].epoch);
				}
			}

			const fanoutTopic = firstTopic;
			const compressBatch = WS_COMPRESSION_ON && allCompress;
			const slice = new Array(events.length);
			for (let i = 0; i < events.length; i++) slice[i] = events[i].env;
			let result = false;
			const mixedHoist = allSameTopic && anyHoistPeer && !allHoistPeers;
			const hoistedEvent = allSameEvent ? firstEvent : null;
			if (mixedHoist) {
				const regular = wrapBatchEnvelopes(slice);
				const hoisted = wrapBatchEnvelopes(slice, firstTopic, hoistedEvent);
				const regularCache = regular.map(() => deliveryAuthorization.cache());
				const hoistedCache = hoisted.map(() => deliveryAuthorization.cache());
				let warnedLarge = false;
				for (const ws of wsConnections) {
					if (isClosePending(ws)) continue;
					let ud;
					try {
						if (!ws.isSubscribed(fanoutTopic)) continue;
						ud = ws.getUserData();
					} catch { continue; }
					const caps = ud[WS_CAPS];
					const wantsHoist = caps?.has(BATCH_HOIST_CAP);
					const frames = wantsHoist ? hoisted : regular;
					const caches = wantsHoist ? hoistedCache : regularCache;
					for (let i = 0; i < frames.length; i++) {
						const frame = frames[i];
						if (frame.length === 0) assert(false, 'envelope.batch-empty', { events: events.length });
						if (!warnedLarge && frame.length > BATCH_FRAME_WARN_BYTES) {
							warnedLarge = true;
							warnLargeBatchFrame(frame.length);
						}
						try {
							const res = deliveryAuthorization.send(ws, frame, false, compressBatch, null, caches[i]);
							if (res !== 2) {
								bumpOutUserData(ud, frame);
								result = true;
							}
						} catch { counters.closedWsAborts++; }
					}
				}
				counters.publishOutcomeHook?.(result);
			} else {
				const frames = wrapBatchEnvelopes(slice, allSameTopic && anyHoistPeer ? firstTopic : null, hoistedEvent);
				let warnedLarge = false;
				for (const frame of frames) {
					if (frame.length === 0) assert(false, 'envelope.batch-empty', { events: events.length });
					if (!warnedLarge && frame.length > BATCH_FRAME_WARN_BYTES) {
						warnedLarge = true;
						warnLargeBatchFrame(frame.length);
					}
					const targets = deliveryAuthorization.armed
						? topicSubscribers.candidates(app, fanoutTopic)
						: wsConnections;
					if (deliveryAuthorization.publish(app, targets, fanoutTopic, frame, false, compressBatch, fanoutTopic, null)) result = true;
				}
				counters.publishOutcomeHook?.(result);
			}
		} finally {
			deliveryAuthorization.finish(operation);
		}
	},

	/**
	 * Send a message to a single WebSocket connection.
	 * Wraps in the same { topic, event, data } envelope as publish().
	 *
	 * `options.seq` stamps an EXPLICIT sequence number onto the envelope - the
	 * gap-fill channel a resume hook replays history through, so the frames it
	 * sends carry the per-frame seqs the client keys its watermark off instead
	 * of an unmarked body. Number and bigint only, the same validation and
	 * safe-integer range the publish lanes' explicit authority takes
	 * ({@link explicitSeqValue}); `false`, `null` and absent mean no seq -
	 * today's frame, byte-identical. `true` throws: this lane has no counter
	 * to draw, and gap-fill replays history that is ALREADY accounted, which
	 * is why an explicitly-seq'd send stays side-effect-free - no counter
	 * advance, no max-seen record, no resume capture. The send lanes touch no
	 * shared state, and that invariant is load-bearing.
	 */
	send(ws, topic, event, data, options) {
		if (!wsConnections.has(ws) && !hasSendMethod(ws, wsConnections)) return 2;
		const seq = resolveSendSeq(options != null ? options.seq : undefined);
		const epochOption = resolveSendEpoch(options != null ? options.epoch : undefined);
		const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
		const payload = completeEnvelope(envelopePrefix(topic, event), data, seq, null, epoch);
		assert(payload.length > 0, 'envelope.send-empty', null);
		const compress = WS_COMPRESSION_ON && (!options || options.compress !== false);
		let result;
		try { result = deliveryAuthorization.send(ws, payload, false, compress); }
		catch { counters.closedWsAborts++; return 2; }
		if (result !== 2) bumpOut(ws, payload);
		return result;
	},

	/**
	 * Publish via a plugin-declared binary wire codec. Binary-capable
	 * subscribers (those that advertised `wire.capability`) receive a binary
	 * frame; everyone else receives the identical JSON envelope `publish()`
	 * would have sent. A connection whose stateful frame or wire-id announce
	 * was dropped by backpressure is degraded to the JSON envelope for this
	 * capability until reconnect (see poisonWireState). When no connected client advertises the capability - or
	 * the codec declines this frame (`encode` returns null) - this takes the
	 * exact single `app.publish` JSON fan-out with no per-subscriber walk, so a
	 * JSON-only deployment pays nothing for the binary machinery.
	 *
	 * The framework owns the `tag | schemaVersion | topicId | seq | [epoch] | payload`
	 * envelope; the plugin's `encode` produces only the payload. seq is stamped
	 * once and carried in both the JSON and binary forms so resume keeps working.
	 *
	 * The value is serialized before the stamp whenever this call needs its JSON
	 * form, so a value with no JSON form throws then with no seq, watermark or
	 * frame left behind. Only a stateless codec that encoded the value can skip
	 * it, and only when nothing relays the frame or holds it for a resuming
	 * client and either the topic has no local subscriber, the topic is a
	 * promoted shared topic with no JSON reader (and, when `excludeWs` is set,
	 * no connection degraded to JSON for this capability), or every live
	 * connection decodes this capability and none is degraded to JSON. A stateful
	 * codec always
	 * serializes first, since any connection's encode may decline to JSON during
	 * the walk. A connection that needs the JSON form only after the stamp is
	 * skipped when there is none, and reported as
	 * `wire.json-fallback.unserializable`.
	 *
	 * @param {string} topic
	 * @param {string} event
	 * @param {any} data
	 * @param {{ capability: string, schemaVersion: number, encode: (event: string, data: any) => (Uint8Array | null) }} wire
	 * @param {{ seq?: boolean, relay?: boolean, compress?: boolean, excludeWs?: import('uWebSockets.js').WebSocket<any> }} [options] -
	 *   `compress: true` opts this codec's frames (binary and JSON fallback) into
	 *   permessage-deflate when a compressor is configured; binary frames are
	 *   uncompressed by default (the cursor hot path leaves it off).
	 *   `excludeWs` withholds this publish from that one local socket on every
	 *   delivery path (binary frame, JSON fallback, JSON fast path) - the echo
	 *   suppression a publisher uses when its own client already holds the
	 *   state. Exclusion is local to this instance: the cross-worker relay
	 *   still fires exactly once, because the excluded socket cannot be
	 *   connected to any other instance.
	 * @param {symbol} [relayToken] INTERNAL. The relay receive half's token,
	 *   held by this module and passed by `relayPublishWire` only. Not part of
	 *   the declared surface, and nothing an options object can answer: it is
	 *   never a property key, so no accessor or proxy trap is ever asked for
	 *   it. A value that is not the token leaves the call on the ordinary
	 *   origin path. Code that has replaced this method on the platform object
	 *   sees it when the relay dispatches, which is a caller that already owns
	 *   the lane it would be forging.
	 * @param {number | null} [relaySeq] INTERNAL. The origin worker's stamped
	 *   seq, carried verbatim. Read only when the token matches.
	 * @returns {boolean}
	 */
	publishWire(topic, event, data, wire, options, relayToken, relaySeq) {
		// Relay re-encode path: a sibling worker relayed this wire publish, carrying
		// the codec's capability + raw payload, and this worker re-encodes binary
		// against its OWN local connection state (relayPublishWire below). The origin
		// worker already counted the publish, stamped the seq, and recorded it as seen
		// (relayPublish -> recordSeen), so this path skips ALL origin-side bookkeeping
		// - the publish-rate counter, the per-topic stats, and the max-seen set - and
		// stamps the carried origin seq verbatim. This matches the non-wire relay path
		// (relayPublish -> app.publish), which likewise never re-counts a relayed
		// frame; counting it on every receiving worker would inflate one logical
		// publisher into N and trip the runaway-publisher signal.
		// One read per option field (see platform.publish). Locals, no capture
		// object.
		const seqOption = options != null ? options.seq : undefined;
		const epochOption = resolvePublishEpoch(options != null ? options.epoch : undefined);
		const relayOption = options != null ? options.relay : undefined;
		const compressOption = options != null ? options.compress : undefined;
		const excludeOption = options != null ? options.excludeWs : undefined;
		const isRelay = relayToken === RELAY_RECEIVE;
		const onCommit = isRelay ? undefined : readCommitHook(options, 'publishWire');
		/** @type {{ body: string | null, encoded: boolean, payload: Uint8Array | null | undefined } | null} */
		const prepared = relayToken === BATCH_PREPARED ? relaySeq : null;
		if (!isRelay) assertClusterSequenceAuthorityValues(seqOption, relayOption);
		if (!isRelay) assertStampableSeq(seqOption);
		if (deliveryAuthorization.deciding) {
			const capturedEpoch = isRelay
				? epochOption
				: (seqOption !== false && seqOption !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null);
			const captured = { seq: seqOption, epoch: capturedEpoch, relay: relayOption, compress: compressOption, excludeWs: excludeOption, onCommit };
			rememberPreparedBody(captured, preparedBatchBody(options) ?? (prepared?.body ?? envelopePrefix(topic, event) + envelopeData(data)));
			if (admittedByBatch(options)) markAdmitted(captured);
			deliveryAuthorization.deferOperation(() => builtinPublishWire.call(platform, topic, event, data, wire, captured, relayToken, relaySeq));
			return app.numSubscribers(topic) > 0 || !!(parentPort && relayOption !== false && !isRelay);
		}
		// Connections this call left out because they needed a JSON form the
		// value does not have, learned only after the stamp (see lateEnvelope).
		let unsent = 0;
		const operation = deliveryAuthorization.begin();
		try {
			// Egress recipients and admission, origin-side only: a relayed frame was
			// charged once on the worker that published it, and refusing it here
			// would fork the cluster's delivery. The decision runs before the stamp,
			// exactly as in publish(); an excluded socket that holds the topic is
			// not a recipient.
			let recipients = 0;
			let egressTenant = null;
			if (!isRelay) {
				recipients = topicSubscribers.count(topic);
				if (excludeOption !== undefined && excludeOption !== null && excludedRecipient(excludeOption, topic)) recipients--;
				if (egressGate.armed) {
					egressTenant = resolvePublishTenant(topic);
					// The admitted marker names an entry whose batch already took the
					// decision for the whole call (publishWireBatch's stateless
					// lane). It still charges below - every entry is its own
					// logical publish in the ledger - but re-deciding here would
					// let a batch deliver a prefix and refuse the rest.
					if (!admittedByBatch(options) &&
						!admitPublishEgress(topic, egressTenant, 1, recipients)) return false;
				}
			}
			// Sender exclusion: when set, this one local socket must never receive
			// the frame. The single C++ app.publish fan-out cannot skip a socket,
			// so an excluding publish always takes the per-subscriber walk (the
			// walk already hands caps-less connections the identical JSON envelope).
			const excludeWs = excludeOption || null;
			// A relay re-entry never relays again, and the marker decides that
			// rather than a `relay: false` the internal caller has to remember to
			// pass beside it. Two settings that must agree are one that can be
			// forgotten, and forgetting this one sends the frame back around the
			// workers.
			const relayed = !isRelay && !!(parentPort && relayOption !== false);
			// External bus delivery or batch pre-pass can supply a prepared body without a local policy.
			const preparedBody = prepared !== null ? prepared.body
				: (operation || isRelay ? preparedBatchBody(options) : undefined);
			// Always validate topic and event before running the codec or stamping,
			// even when the JSON payload itself is skipped (O(1) prefix cache hit).
			const prefix = preparedBody == null ? envelopePrefix(topic, event) : '';
			// A stateless codec encodes once for every recipient, so it encodes
			// here, before anything is stamped, recorded or held for a resuming
			// client: a codec that throws leaves no seq, watermark or resume frame
			// behind, as the batch lane's prepared entries do. Only a frame the walk
			// will send binary needs it; the JSON fast path below never calls the codec.
			const statelessEncodes = !wire.state && (excludeWs !== null || capCounts.has(wire.capability));
			const payload = !statelessEncodes ? null : isRelay ? relayStatelessWirePayload(wire, event, data, topic) : prepared !== null && prepared.encoded ? prepared.payload : encodeStatelessWirePayload(wire, event, data);
			const statefulDeclined = Boolean(wire.state) && codecDeclinesWire(wire, event, data, isRelay);
			const shared = !wire.state && wire.shared && excludeWs === null;
			let sharedEntry;
			// Whether this call needs the JSON form, decided once and before the
			// stamp from what is known now. Only a stateless codec that encoded
			// the value can do without it: nothing relays the frame or holds it
			// for a resuming client, and the topic has no local subscriber, is a
			// promoted shared topic with no JSON reader (and no degraded peer
			// when excluding a socket), or every live connection decodes this
			// capability. A stateful codec's per-connection encode may decline to
			// JSON at any connection once the seq is stamped, so the origin always
			// serializes for it; the relay receive half has no caller to refuse
			// and keeps the skip. A batch entry was decided by its batch before
			// the batch stamped anything.
			let statefulJson = null;
			let needEnvelope = true;
			// Capture the authorization snapshot BEFORE statefulWireData(data) or
			// envelopeData(data) so a self-mutating toJSON/getter cannot diverge
			// between serialization and snapshot capture.
			let authSnap = (prepared === null && preparedBody == null) ? deliveryAuthorization.snapshot(data) : null;
			if (prepared !== null) {
				needEnvelope = false;
			} else if (preparedBody == null && !relayed && resumeBuffers.size === 0) {
				if (!wire.state) {
					if (payload != null) {
						if (shared) {
							sharedEntry = prepareSharedTopic(topic, wire.capability);
							if (sharedEntry !== undefined) {
								needEnvelope = sharedEntry.capability !== wire.capability || sharedJsonCohortRefs(topic) > 0;
							} else if (app.numSubscribers(topic) === 0) {
								needEnvelope = false;
							}
						} else if (app.numSubscribers(topic) === 0) {
							needEnvelope = false;
						} else {
							const promoted = wire.shared ? sharedTopics.get(topic) : undefined;
							if (promoted !== undefined && promoted.capability === wire.capability) {
								needEnvelope = hasPoisonedWireCap(wire.capability) || sharedJsonCohortRefs(topic) > 0;
							} else if (capCounts.has(wire.capability) && wsConnections.size > 0 && !hasPoisonedWireCap(wire.capability) && capCounts.count(wire.capability) >= wsConnections.size) {
								needEnvelope = false;
							}
						}
					}
				} else if (capCounts.has(wire.capability)) {
					if (!isRelay && !statefulDeclined && !egressGate.bytesArmed) {
						statefulJson = statefulWireData(data);
						needEnvelope = false;
					} else if (isRelay && !statefulDeclined && wsConnections.size > 0 && !hasPoisonedWireCap(wire.capability) && capCounts.count(wire.capability) >= wsConnections.size) {
						needEnvelope = false;
					}
				}
			}
			// Serialize before stamping when the JSON form is needed: a value
			// with no JSON form must not consume a seq, raise the recovery
			// watermark or count as a publish.
			const body = preparedBody != null ? preparedBody
				: (needEnvelope ? (prefix + envelopeData(data)) : null);
			if (!isRelay) counters.publishCountWindow++;
			// The coercion stays on the READ side: it is what decides the number
			// that reaches the wire, whatever the caller of the relay path passed.
			const seq = isRelay
				? (typeof relaySeq === 'number' ? relaySeq : null)
				: stampSeqValue(seqOption, topicSeqs, topic, seqBound);
			// Track the highest observed seq for this topic (see platform.publish). An
			// explicit numeric seq takes the monotone-max guard; the in-memory counter
			// skips the compare and keeps the membership report. Skipped on the relay
			// path: relayPublish already called recordSeen with the guard the
			// reorder-prone cross-worker receive path needs.
			if (!isRelay && seq !== null) {
				if (typeof seqOption === 'number' || typeof seqOption === 'bigint') recordSeen(maxSeenSeq, topic, seq, seqBound);
				else recordStampedSeen(maxSeenSeq, topic, seq, seqBound);
			}
			const epoch = seq !== null ? (epochOption ?? (isRelay ? null : readPublishEpoch(this, topic, topicEpochValue))) : null;
			let envelope = body !== null ? completeSerializedEnvelope(body, seq, null, epoch) : null;
			// A zero-length frame at a send site would broadcast garbage to every
			// subscriber - unrecoverable framing corruption. One length guard, identical
			// in cost to the assert it replaces.
			if (envelope !== null) fatal(envelope.length > 0, 'envelope.empty', null);
			// A connection that needs the JSON form after the stamp - its wire-id
			// announcement dropped, it joined a JSON reader set during the call,
			// or a relayed stateful encode declined - is served from here. A value
			// with no JSON form cannot serve it then: null comes back, the site
			// counts the connections it leaves out in `unsent`, and they are
			// reported once the call is done rather than thrown at a caller whose
			// publish has already gone out.
			let envelopeMissing = false;
			const lateEnvelope = () => {
				if (envelope === null && !envelopeMissing) {
					if (statefulJson === null) {
						// Post-walk serialization may observe data mutated during
						// wire.encode or cohort callbacks; drop the pre-walk
						// snapshot so authorizeDelivery parses the exact bytes sent.
						authSnap = null;
					}
					try {
						envelope = completeSerializedEnvelope(prefix + (statefulJson ?? envelopeData(data)), seq, null, epoch);
					} catch {
						envelopeMissing = true;
						return null;
					}
					fatal(envelope.length > 0, 'envelope.empty', null);
				}
				return envelope;
			};
			const fallbackEnvelope = () => {
				const env = lateEnvelope();
				if (env === null) unsent++;
				return env;
			};

			// Binary codec frames (and this call's JSON-fallback frames) compress only
			// when the codec/plugin opts in with `{ compress: true }` AND a compressor
			// is configured. One decision governs the whole call so a plugin's intent
			// (cursor: off, the 60 Hz hot path; presence: on, a low-frequency roster)
			// applies to its binary and JSON-fallback frames alike. Off by default
			// keeps the hot path uncompressed.
			const compressIntent = compressOption === true;
			const compress = WS_COMPRESSION_ON && compressIntent;

			// A connection still gap-filling this topic (resume cutover in flight) is not
			// yet subscribed to live, so hold the JSON envelope it would receive as a
			// caps-less subscriber; it flushes on subscribe. One guarded size check.
			if (resumeBuffers.size > 0) {
				const resumeEnvelope = fallbackEnvelope();
				if (resumeEnvelope !== null) captureResumeFrame(topic, seq, resumeEnvelope, compress, epoch, excludeWs);
			}

			const relayCap = relayed && !statefulDeclined && getWireCodec(wire.capability) ? wire.capability : undefined;
			const relayEvent = relayCap !== undefined ? event : undefined;
			const relayData = relayCap !== undefined ? data : undefined;

			// JSON fast path: no live connection wants binary for this codec, or a
			// stateful codec declined this event up front via its pure O(1) predicate.
			if (excludeWs === null && (statefulDeclined || !capCounts.has(wire.capability))) {
				const jsonEnv = lateEnvelope();
				if (jsonEnv === null) {
					// The last capable connection left after the decision; whoever
					// is still subscribed reads JSON and cannot have this frame.
					unsent += app.numSubscribers(topic);
					counters.publishOutcomeHook?.(false);
					if (onCommit !== undefined) onCommit({ relayed: false, seq });
					return false;
				}
				if (!isRelay) chargePublishEgress(topic, egressTenant, 1, recipients, jsonEnv.length, chargeableBytes(jsonEnv, recipients));
				const result = publishJsonFanout(topic, jsonEnv, compress, deliveryAuthorization.cache(jsonEnv, topic, event, authSnap));
				counters.publishOutcomeHook?.(result);
				let relayAdmitted = false;
				if (relayed) {
					relayAdmitted = batchRelay(topic, jsonEnv, compressIntent, seq, relayCap, relayEvent, relayData, onCommit !== undefined, epoch);
				}
				if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
				return result || relayed;
			}

			const seqOnWire = seq == null ? 0 : seq;

			// Stateful codec declined this event while excluding a local socket:
			// route straight to JSON delivery without calling ensureWireState or
			// wire.encode while preserving excludeWs.
			if (statefulDeclined) {
				if (!isRelay) chargePublishEgress(topic, egressTenant, 1, recipients, envelope.length, chargeableBytes(envelope, recipients));
				const delivered = deliverStatelessWireFanout(wire, null, {
					topic, envelope, epoch,
					seq: seqOnWire, excludeWs, connections: topicSubscribers.members(topic),
					ensureId: ensureWireId, isPoisoned: wireStatePoisoned,
					poison: poisonWireState, compress, counters,
					cache: envelope !== null ? deliveryAuthorization.cache(envelope, topic, event, authSnap) : deliveryAuthorization.cache()
				});
				let relayAdmitted = false;
				if (relayed) {
					relayAdmitted = batchRelay(topic, envelope, compressIntent, seq, undefined, undefined, undefined, onCommit !== undefined, epoch);
				}
				if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
				return delivered || relayed;
			}

			// Stateful codec (per-connection dictionary / apply-state)
			if (wire.state) {
				// Charge at the JSON envelope size even if all sends are binary.
				// Exact UTF-8 accounting uses the complete prebuilt envelope.
				if (!isRelay) {
					const size = statefulJson === null ? envelope.length : statefulEnvelopeLength(prefix, statefulJson, seq, epoch);
					const bytes = statefulJson === null ? chargeableBytes(envelope, recipients) : size * recipients;
					chargePublishEgress(topic, egressTenant, 1, recipients, size, bytes);
				}
				let sharedPayload;
				let sharedEncoded = false;
				/** @type {Map<number, Uint8Array> | null} */
				let sharedFrameById = null;
				const relayReport = isRelay ? { failure: null, connections: 0 } : null;
				let envelopeCache = null;
				let delivered = false;
				const sendJsonFallback = (ws) => {
					if (envelope === null && fallbackEnvelope() === null) return;
					const jsonCache = envelopeCache ??= deliveryAuthorization.cache(envelope, topic, event, authSnap);
					try { deliveryAuthorization.send(ws, envelope, false, compress, null, jsonCache); delivered = true; } catch { counters.closedWsAborts++; }
				};
				for (const ws of topicSubscribers.members(topic)) {
					if (ws === excludeWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					const caps = ud[WS_CAPS];
					if (!caps || !caps.has(wire.capability)) {
						sendJsonFallback(ws);
						continue;
					}
					const state = ensureWireState(ws, ud, wire);
					if (state == null) {
						if (wireStatePoisoned(ud, wire.capability)) {
							sendJsonFallback(ws);
							continue;
						}
						if (!sharedEncoded) {
							sharedPayload = relayReport !== null ? encodeRelayWirePayload(wire, event, data, null, relayReport) : wire.encode(event, data, null);
							sharedEncoded = true;
						}
						if (sharedPayload === RELAY_CODEC_FAILED) {
							/** @type {{ connections: number }} */ (relayReport).connections++;
							sendJsonFallback(ws);
							continue;
						}
						if (sharedPayload == null) { sendJsonFallback(ws); continue; }
						if (!isUint8Array(sharedPayload)) throw new TypeError('wire.encode must return Uint8Array or null');
						const id = ensureWireId(ws, ud, topic);
						if (id === -1) {
							poisonWireState(ws, ud, wire.capability);
							sendJsonFallback(ws);
							continue;
						}
						const noSeq = seqOnWire === 0 && caps.has(WIRE_NO_SEQ_CAP);
						const key = noSeq ? -id : id;
						sharedFrameById ??= new Map();
						let frame = sharedFrameById.get(key);
						if (!frame) {
							frame = epoch !== null
								? buildBinaryGenerationFrame(versionByte(wire.schemaVersion), id, seqOnWire, epoch, sharedPayload)
								: buildBinaryFrame(versionByte(wire.schemaVersion, noSeq), id, seqOnWire, sharedPayload);
							sharedFrameById.set(key, frame);
						}
						const abortsBefore = counters.closedWsAborts;
						try { deliveryAuthorization.send(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; }
						if (counters.closedWsAborts === abortsBefore) delivered = true;
					} else {
						// Native send consumes the frame synchronously. A shared, relayed,
						// deferred or application-owned send always gets independent bytes.
						const encoder = relayReport === null && !deliveryAuthorization.armed ? wire[FRAME_ENCODER] : null;
						const scratch = encoder && encoder.encode === wire.encode ? borrowFrameWriter() : null;
						try {
							const payload = scratch
								? encoder.write(event, data, state, scratch)
								: relayReport !== null ? encodeRelayWirePayload(wire, event, data, state, relayReport) : wire.encode(event, data, state);
							if (payload === RELAY_CODEC_FAILED) {
								poisonWireState(ws, ud, wire.capability);
								/** @type {{ connections: number }} */ (relayReport).connections++;
								sendJsonFallback(ws);
								continue;
							}
							if (payload == null) { sendJsonFallback(ws); continue; }
							if (!isUint8Array(payload)) throw new TypeError('wire.encode must return Uint8Array or null');
							const sv = versionByte(typeof state.schemaVersion === 'number' ? state.schemaVersion : wire.schemaVersion);
							const id = ensureWireId(ws, ud, topic);
							if (id === -1) {
								poisonWireState(ws, ud, wire.capability);
								sendJsonFallback(ws);
								continue;
							}
							// Encoding and wire-id announcement can call back into the app.
							// If a policy was installed meanwhile, give it an owned frame.
							const noSeq = seqOnWire === 0 && caps.has(WIRE_NO_SEQ_CAP);
							const io = scratch && !deliveryAuthorization.armed ? scratch : undefined;
							const frame = epoch !== null
								? buildBinaryGenerationFrame(sv, id, seqOnWire, epoch, payload, io)
								: buildBinaryFrame(versionByte(sv, noSeq), id, seqOnWire, payload, io);
							let result;
							try {
								result = io
									? sendBorrowedFrame(ws, frame, compress, topic)
									: deliveryAuthorization.send(ws, frame, true, compress, topic);
								delivered = true;
							} catch { counters.closedWsAborts++; continue; }
							if (result === 2) poisonWireState(ws, ud, wire.capability);
						} finally {
							if (scratch) scratch.release();
						}
					}
				}
				if (relayReport !== null && relayReport.failure !== null) {
					const affected = relayReport.connections;
					reportRelayCodecFailure(String(wire.capability), relayReport.failure, topic, () => affected);
				}

				let relayAdmitted = false;
				if (relayed) {
					relayAdmitted = batchRelay(topic, envelope, compressIntent, seq, relayCap, relayEvent, relayData, onCommit !== undefined, epoch);
				}
				if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
				return isRelay ? delivered : true;
			}

			// Stateless codec: encode once (above, before the stamp), send many. A
			// null payload (the codec declined this frame) falls through to the
			// single C++ app.publish fan-out, instruction-identical to
			// platform.publish. The codec payload is shared across recipients; only
			// the tiny per-connection frame header (topic-id + seq) differs,
			// memoized per distinct id so the common all-same-id case builds one
			// frame and reuses it for every binary send.
			let sharedAdmitted = false;
			if (shared && payload != null) {
				if (sharedEntry === undefined) sharedEntry = sharedTopics.get(topic);
				if (sharedEntry !== undefined) {
					// Only the announced codec can use this existing binary cohort.
					sharedAdmitted = sharedEntry.capability === wire.capability;
				} else if (app.numSubscribers(topic) > 0) {
					if (sharedTopicAvailable(sharedTopics, topic, app, sharedCohortRefs)) {
						sharedAdmitted = true;
					} else {
						reportSharedTopicsFull(sharedTopics.size);
					}
				}
			}
			if (payload == null || (shared && !sharedAdmitted)) {
				if (payload != null && shared && !relayed && envelope === null && app.numSubscribers(topic) === 0) {
					if (!isRelay) {
						const cohortNoSeq = seqOnWire === 0 && capCounts.count(WIRE_NO_SEQ_CAP) >= wsConnections.size;
						const frameBytes = binaryFrameChargeBytes(payload.length, seqOnWire, cohortNoSeq, undefined, epoch);
						chargePublishEgress(topic, egressTenant, 1, 0, frameBytes, 0);
					}
					counters.publishOutcomeHook?.(false);
					if (onCommit !== undefined) onCommit({ relayed: false, seq });
					return false;
				}
				// Held unless a batch entry skipped it and the route changed since.
				const jsonEnv = lateEnvelope();
				if (excludeWs === null && jsonEnv === null) {
					unsent += app.numSubscribers(topic);
					counters.publishOutcomeHook?.(false);
					if (onCommit !== undefined) onCommit({ relayed: false, seq });
					return false;
				}
				if (!isRelay && jsonEnv !== null) chargePublishEgress(topic, egressTenant, 1, recipients, jsonEnv.length, chargeableBytes(jsonEnv, recipients));
				if (excludeWs === null) {
					const result = publishJsonFanout(topic, envelope, compress);
					counters.publishOutcomeHook?.(result);
					let relayAdmitted = false;
					if (relayed) {
						if (payload != null) {
							relayAdmitted = batchRelay(topic, envelope, compressIntent, seq, relayCap, relayEvent, relayData, onCommit !== undefined, epoch);
						} else {
							relayAdmitted = batchRelay(topic, envelope, compressIntent, seq, undefined, undefined, undefined, onCommit !== undefined, epoch);
						}
					}
					if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
					return result || relayed;
				}
				const delivered = deliverStatelessWireFanout(wire, payload, {
					topic, envelope,
					getEnvelope: envelope !== null ? undefined : fallbackEnvelope,
					epoch,
					seq: seqOnWire, excludeWs, connections: topicSubscribers.members(topic),
					ensureId: ensureWireId, isPoisoned: wireStatePoisoned,
					poison: poisonWireState, compress, counters,
					cache: envelope !== null ? deliveryAuthorization.cache(envelope, topic, event, authSnap) : deliveryAuthorization.cache()
				});

				let relayAdmitted = false;
				if (relayed) {
					relayAdmitted = batchRelay(topic, envelope, compressIntent, seq, undefined, undefined, undefined, onCommit !== undefined, epoch);
				}
				if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
				return delivered || relayed;
			}

			if (shared) {
				if (sharedEntry === undefined) sharedEntry = promoteSharedTopic(topic, wire.capability);
				const hasJsonCohort = sharedJsonCohortRefs(topic) > 0;
				// A JSON reader that joined during the call finds no envelope when
				// the value has no JSON form; the JSON cohort publishes below are
				// skipped and its members counted.
				if (envelope === null && hasJsonCohort && lateEnvelope() === null) unsent += sharedJsonCohortRefs(topic);
				const { bin, json } = sharedEntry;
				// Every member of a binary cohort gets the same bytes, so a zero seq
				// is omitted only when every connection negotiated wire.noseq:1.
				const cohortNoSeq = seqOnWire === 0 && capCounts.count(WIRE_NO_SEQ_CAP) >= wsConnections.size;
				const cohortSchemaVersion = versionByte(wire.schemaVersion, cohortNoSeq);
				const id = getSharedWireId(topic);
				if (!isRelay) {
					const frameBytes = binaryFrameChargeBytes(payload.length, seqOnWire, cohortNoSeq, id, epoch);
					const binCount = Math.min(sharedWireIdRefs(topic), recipients);
					const jsonBytes = envelope !== null ? chargeableBytes(envelope, recipients - binCount) : 0;
					chargePublishEgress(topic, egressTenant, 1, recipients,
						envelope !== null ? envelope.length : frameBytes,
						frameBytes * binCount + jsonBytes);
				}
				let binaryResult = false;
				if (id !== undefined) {
					const binFrame = epoch !== null
						? buildBinaryGenerationFrame(versionByte(wire.schemaVersion), id, seqOnWire, epoch, payload)
						: buildBinaryFrame(cohortSchemaVersion, id, seqOnWire, payload);
					const binTargets = deliveryAuthorization.armed
						? topicSubscribers.candidates(app, bin, topic)
						: wsConnections;
					binaryResult = deliveryAuthorization.publish(app, binTargets, bin, binFrame, true, compress, topic, null);
					counters.publishOutcomeHook?.(binaryResult);
				}
				const jsonCache = hasJsonCohort && envelope !== null
					? deliveryAuthorization.cache(envelope, topic, event, authSnap)
					: null;
				const jsonTargets = deliveryAuthorization.armed
					? topicSubscribers.candidates(app, json, topic)
					: wsConnections;
				const jsonResult = hasJsonCohort && envelope !== null
					&& deliveryAuthorization.publish(app, jsonTargets, json, envelope, false, compress, topic, jsonCache);
				counters.publishOutcomeHook?.(jsonResult);

				let relayAdmitted = false;
				if (relayed) {
					relayAdmitted = batchRelay(topic, envelope, compressIntent, seq, relayCap, relayEvent, relayData, onCommit !== undefined, epoch);
				}
				if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
				return isRelay ? (binaryResult || jsonResult) : true;
			}

			if (!isRelay) {
				// One charge for the whole walk: the short layout only when every
				// connection negotiated it, else at most a byte over per recipient.
				const frameBytes = binaryFrameChargeBytes(payload.length, seqOnWire, seqOnWire === 0 && capCounts.count(WIRE_NO_SEQ_CAP) >= wsConnections.size, 1, epoch);
				const wireBytes = capCounts.has(wire.capability) || envelope === null
					? frameBytes * recipients
					: chargeableBytes(envelope, recipients);
				chargePublishEgress(topic, egressTenant, 1, recipients, envelope !== null ? envelope.length : frameBytes, wireBytes);
			}
			const delivered = deliverStatelessWireFanout(wire, payload, {
				topic, envelope,
				getEnvelope: envelope !== null ? undefined : fallbackEnvelope,
				epoch,
				seq: seqOnWire, excludeWs, connections: topicSubscribers.members(topic),
				ensureId: ensureWireId, isPoisoned: wireStatePoisoned,
				poison: poisonWireState, compress, counters,
				cache: envelope !== null ? deliveryAuthorization.cache(envelope, topic, event, authSnap) : deliveryAuthorization.cache()
			});

			let relayAdmitted = false;
			if (relayed) {
				relayAdmitted = batchRelay(topic, envelope, compressIntent, seq, relayCap, relayEvent, relayData, onCommit !== undefined, epoch);
			}
			if (onCommit !== undefined) onCommit({ relayed: relayAdmitted, seq });
			if (wsDebug) {
				console.log('[ws] publishWire topicRef=%s eventRef=%s payloadBytes=%d',
					privateValueMetadata(topic, 'topic').ref,
					privateValueMetadata(event, 'event').ref,
					payload.length);
			}
			return isRelay ? delivered : true;

		} finally {
			deliveryAuthorization.finish(operation);
			if (unsent > 0) {
				const missed = unsent;
				reportUnsentJsonFallback(String(wire.capability), 'no-json-form', topic, () => missed);
			}
		}
	},

	/**
	 * Multi-entry fan-out via a stateful plugin codec: one tick's same-event
	 * updates delivered as ONE binary frame per capable connection (the
	 * codec's `<event>-batch` form) and as the per-entry JSON envelopes -
	 * byte-identical to N publishWire calls - for everyone else. Each entry
	 * may carry its own `excludeWs` (per-entry author suppression); an entry
	 * is withheld from its excluded socket on every delivery path.
	 *
	 * Sequencing, accounting, and the cross-worker relay match N publishWire
	 * calls exactly: one seq per entry, one relay envelope per entry,
	 * per-entry publish stats. The binary batch frame's header seq slot
	 * carries the subset's LAST entry seq (batch consumers order by the
	 * codec's own stamp, not the header seq).
	 *
	 * An entry may carry its own explicit `seq` - the cluster-authoritative
	 * number a replay backend already allocated for that frame - exactly as
	 * the same value would ride `publishWire({ seq: N })`, and it takes the
	 * same rules: a NUMBER must be a positive integer or the batch refuses,
	 * and on a multi-worker runtime it additionally requires `relay: false`
	 * (with the batch options saying `{ seq: false }` - options renounce the
	 * counter, entries carry the authority). A non-number entry `seq` falls
	 * through to the shared options, exactly as it would on publishWire's own
	 * options object; entries without one draw from the shared options as
	 * before: the counter, or nothing under `{ seq: false }`. All numeric
	 * per-entry seqs are validated in the snapshot pass BEFORE anything is
	 * stamped, serialised, or fanned out - whole batch or nothing, so a
	 * mid-batch refusal cannot leave earlier entries already delivered. The
	 * same holds for a value with no JSON form where the call needs one and, on
	 * the stateless lane, for a codec that throws or returns a non-Uint8Array:
	 * every entry is encoded and serialized as its delivery requires before the
	 * first is stamped or sent. The stateful lane always serializes every
	 * entry; the stateless lane serializes an entry when publishWire would
	 * for the same value (see there). A batch-level numeric `options.seq`
	 * stays refused outright: one number cannot be one-seq-per-entry.
	 *
	 * Degradation mirrors publishWire per connection: a codec that cannot
	 * represent the batch (null) falls back to per-entry encodes; a per-entry
	 * null falls back to that entry's JSON envelope; a dropped frame or
	 * wire-id announce poisons the capability to JSON until reconnect. Not a
	 * relay input: the cross-worker receive path re-encodes per entry through
	 * publishWire, so batching stays a local egress optimization.
	 *
	 * A call-level `options.excludeWs` is the DEFAULT exclusion for every
	 * entry - the author of a tick's updates is one socket for the whole
	 * batch, which is the exclusion's whole use - and an entry carrying its
	 * own `excludeWs` overrides it for that entry, the same override shape the
	 * entry `seq` takes. Honoured identically on BOTH lanes: whether the codec
	 * has state decides framing, never who is excluded.
	 *
	 * @param {string} topic
	 * @param {string} event - the PER-ENTRY event name; the codec's batch
	 *   form is looked up as `<event>-batch` with `{ updates }` data.
	 * @param {Array<{ data: any, excludeWs?: import('uWebSockets.js').WebSocket<any> | null, seq?: boolean | number | bigint | null }>} entries
	 * @param {{ capability: string, schemaVersion: number, encode: Function, state?: any }} wire
	 * @param {{ seq?: boolean, relay?: boolean, compress?: boolean, excludeWs?: import('uWebSockets.js').WebSocket<any> }} [options]
	 * @returns {boolean}
	 */
	publishWireBatch(topic, event, entries, wire, options) {
		// The contract is checked before the data is: an invalid seq is invalid
		// whether or not this particular call happens to carry entries, so an
		// empty batch cannot silently accept options a full one refuses.
		// Field reads rather than a spread: a spread copies own enumerable
		// properties only, so a numeric seq carried on a prototype or by an
		// inherited accessor would vanish from the copy and slip past a
		// refusal every other read of the same object would have thrown on.
		// Each field is read once, here; the value refused and the value used
		// are the same read.
		const epochOption = resolvePublishEpoch(options != null ? options.epoch : undefined);
		const opts = options == null
			? options
			: { seq: options.seq, epoch: epochOption, relay: options.relay, compress: options.compress, excludeWs: options.excludeWs };
		const onCommit = readBatchCommitHook(options);
		assertBatchSequenceAuthority(opts);
		if (!Array.isArray(entries) || entries.length === 0) return false;
		if (deliveryAuthorization.deciding) {
			let capturedBatchEpoch = epochOption;
			const capturedEntries = entries.map((entry, i) => {
				const data = entry.data;
				const excludeWs = entry.excludeWs;
				const seq = resolveEntrySeq(entry.seq, i);
				if (typeof seq === 'number') assertBatchEntrySequenceAuthority(opts);
				else if (seq === true) assertClusterSequenceAuthorityValues(true, opts?.relay);
				if (capturedBatchEpoch === null && (seq !== undefined ? seq !== false : (opts?.seq !== false && opts?.seq !== null))) {
					capturedBatchEpoch = readPublishEpoch(this, topic, topicEpochValue);
				}
				return { data, excludeWs, seq };
			});
			captureDeferredBodies(capturedEntries, (entry) => envelopeData(entry.data));
			const baseOpts = capturedBatchEpoch !== null ? { ...(opts || {}), epoch: capturedBatchEpoch } : opts;
			const deferredOpts = onCommit === undefined ? baseOpts : { ...(baseOpts || {}), onCommit };
			deliveryAuthorization.deferOperation(() => builtinPublishWireBatch.call(platform, topic, event, capturedEntries, wire, deferredOpts));
			return app.numSubscribers(topic) > 0 || !!(parentPort && opts?.relay !== false);
		}
		const operation = deliveryAuthorization.begin();
		try {
			const wireJson = operation ? deferredBodies(entries) : undefined;
			// What this call pins, before any application code inside it can run:
			// the entry COUNT, the OPTIONS object, and every entry's `data` and
			// `excludeWs`. Not `wire` - the codec object is caller-supplied and its
			// `capability` and `encode` are read again during the walk, so a payload
			// that reassigns those changes which codec encodes. That is out of scope
			// here for the same reason a payload's own fields are: it is the
			// caller's object, and copying it per message is not a trade this path
			// makes. completeEnvelope calls JSON.stringify, so a payload's toJSON
			// executes while this call is still half-built; anything re-read after
			// that point could be a value the earlier reads never saw - a payload
			// swapped between the JSON envelope and the binary encode under one seq,
			// an exclusion cleared between counting it and honouring it, or an entry
			// count that changed mid-walk. The count and the options are pinned here;
			// the per-entry fields are pinned in a pass of their own, before any
			// envelope is built.
			//
			// Not defended, because it cannot be without deep-copying every payload
			// on a per-message path: mutating a payload object's own fields rather
			// than replacing the reference. Every path holds the same object.
			const count = entries.length;
			// A stateless codec gains nothing from a batched walk (encode-once
			// already amortizes it) - route through the per-entry path unchanged.
			if (!wire || !wire.state) {
				// Read every entry before publishing any of them: the first publish
				// runs application toJSON, and the reads for entry i+1 come after it.
				// Per-entry seqs are validated here too - a refusal must land before
				// the first publish fans out, or a mid-loop throw leaves earlier
				// entries already delivered for a batch that never went out whole.
				const datas = new Array(count);
				const excludes = new Array(count);
				let mayPromote = true;
				let entrySeqs = null;
				let sawExplicitEntrySeq = false;
				for (let i = 0; i < count; i++) {
					const entry = entries[i];
					datas[i] = entry.data;
					excludes[i] = entry.excludeWs;
					if (excludes[i]) mayPromote = false;
					// The entry lane speaks the same table as the options lane -
					// resolveEntrySeq is the ONE spelling of it for every surface:
					// number and bigint are the explicit authority, true is the
					// counter, false and null are no-seq - each an OVERRIDE of the
					// shared options for this entry - undefined inherits, and
					// anything else refuses the whole batch here, before the first
					// publish fans out.
					const resolved = resolveEntrySeq(entry.seq, i);
					if (resolved !== undefined) {
						if (typeof resolved === 'number') {
							if (!sawExplicitEntrySeq) {
								assertBatchEntrySequenceAuthority(opts);
								sawExplicitEntrySeq = true;
							}
						} else if (resolved === true) {
							// An entry drawing the per-worker counter takes the cluster's
							// counter refusal up front, whole-batch-or-nothing - the same
							// rule the shared options' counter form takes at the call gate.
							assertClusterSequenceAuthorityValues(true, opts != null ? opts.relay : undefined);
						}
						if (entrySeqs === null) entrySeqs = new Array(count);
						entrySeqs[i] = resolved;
					}
				}
				// One admission for the whole batch, before the first entry goes
				// out. Delegating per entry would let each admit on its own and
				// deliver a prefix of the batch under a ceiling, which is both the
				// mid-batch shedding this budget forbids and a partial delivery
				// reported to the caller as success. Recipients are read once here
				// for the decision; each delegated entry still CHARGES itself, so
				// the ledger sees one logical publish per entry either way.
				let admitOpts = opts;
				if (egressGate.armed) {
					const batchRecipients = topicSubscribers.count(topic);
					// Deliveries counted per RESOLVED entry - the same own-or-default
					// resolution delivery performs. A one-shot estimate discounting
					// the call-level exclusion for every entry would UNDER-estimate
					// where an entry overrides it to a socket without the topic,
					// which is the direction that admits past the ceiling.
					let deliveries = count * batchRecipients;
					if (batchRecipients > 0) {
						const shared = opts != null && opts.excludeWs !== undefined && opts.excludeWs !== null
							? opts.excludeWs : null;
						const sharedHolds = shared !== null && excludedRecipient(shared, topic);
						for (let i = 0; i < count; i++) {
							const own = excludes[i];
							if (own != null) { if (excludedRecipient(own, topic)) deliveries--; }
							else if (sharedHolds) deliveries--;
						}
					}
					if (!admitPublishEgress(topic, resolvePublishTenant(topic), count, deliveries)) return false;
					// The entries inherit the decision rather than re-taking it.
					admitOpts = markAdmitted({ ...(opts || {}) });
				}
				// Whole batch or nothing, as the stateful lane: every entry encodes where
				// its delivery will need the codec payload, and serializes where it will
				// need the JSON form, before the first one is stamped or sent - the same
				// decision publishWire takes for one value. A value with no JSON form
				// where one is needed, or a codec that throws or returns a
				// non-Uint8Array, refuses the call with nothing delivered. An entry
				// decided without its JSON form keeps that decision when its turn comes.
				const preparedPrefix = envelopePrefix(topic, event);
				const sharedPreparedExclude = opts != null && opts.excludeWs ? opts.excludeWs : null;
				const batchRelayed = !!(parentPort && (!opts || opts.relay !== false));
				const batchCanSkip = wireJson === undefined && !batchRelayed && resumeBuffers.size === 0;
				const prepared = new Array(count);
				for (let i = 0; i < count; i++) {
					const encodes = capCounts.has(wire.capability) || Boolean(excludes[i]) || sharedPreparedExclude !== null;
					const encodedPayload = encodes ? encodeStatelessWirePayload(wire, event, datas[i]) : undefined;
					const entryShared = wire.shared && !excludes[i] && sharedPreparedExclude === null;
					let skipBody = false;
					if (batchCanSkip && encodedPayload != null) {
						if (entryShared) {
							const entry = prepareSharedTopic(topic, wire.capability, mayPromote);
							if (entry !== undefined) {
								skipBody = entry.capability === wire.capability && sharedJsonCohortRefs(topic) === 0;
							} else {
								skipBody = app.numSubscribers(topic) === 0;
							}
						} else if (app.numSubscribers(topic) === 0) {
							skipBody = true;
						} else {
							const promoted = wire.shared ? sharedTopics.get(topic) : undefined;
							if (promoted !== undefined && promoted.capability === wire.capability) {
								skipBody = !hasPoisonedWireCap(wire.capability) && sharedJsonCohortRefs(topic) === 0;
							} else {
								skipBody = capCounts.has(wire.capability) && wsConnections.size > 0 && !hasPoisonedWireCap(wire.capability) && capCounts.count(wire.capability) >= wsConnections.size;
							}
						}
					}
					prepared[i] = {
						body: skipBody
							? null
							: preparedPrefix + (wireJson ? wireJson[i] : envelopeData(datas[i])),
						encoded: encodes,
						payload: encodedPayload
					};
				}
				let ok = false;
				// Entries whose publishWire returned: what this call delivered, and
				// so what onCommit reports, whatever stopped the loop.
				const entryRelayed = onCommit !== undefined ? new Array(count) : null;
				let committed = 0;
				let failed = false;
				let failure;
				try {
					for (let i = 0; i < count; i++) {
						const entrySeq = entrySeqs === null ? undefined : entrySeqs[i];
						let per = admitOpts;
						// An entry's own exclusion overrides the call-level one the
						// delegated options already carry; a null entry exclusion is
						// ABSENT (it inherits), matching the stateful lane.
						if (excludes[i] != null || entrySeq !== undefined || entryRelayed !== null) {
							per = { ...(admitOpts || {}) };
							if (excludes[i] != null) per.excludeWs = excludes[i];
							if (entrySeq !== undefined) per.seq = entrySeq;
							if (entryRelayed !== null) per.onCommit = (c) => { entryRelayed[i] = c.relayed; };
						}
						ok = builtinPublishWire.call(platform, topic, event, datas[i], wire, per, BATCH_PREPARED, prepared[i]) || ok;
						committed = i + 1;
					}
				} catch (error) {
					failed = true;
					failure = error;
				}
				settleBatchCommits(onCommit, committed, datas, entrySeqs, failed, failure, entryRelayed ?? false);
				return ok;
			}
			const compressIntent = !!(opts && opts.compress === true);
			const compress = WS_COMPRESSION_ON && compressIntent;
			const relayed = !!(parentPort && (!opts || opts.relay !== false));
			const relayCap = relayed && getWireCodec(wire.capability) ? wire.capability : undefined;
			// Whether anything DOWNSTREAM will read the payload array: the binary
			// walk and the relay, and nothing else. It no longer decides whether the
			// array exists - the snapshot pass below has to hold every payload
			// reference before the first envelope is built either way, so the JSON
			// fast path now allocates one array of length N where it previously
			// allocated none. This only decides whether the per-socket walk carries
			// payloads and whether the relay is handed them.
			const needsData = relayed || capCounts.has(wire.capability);

			// Per-entry seq, envelope, and stats - the exact bookkeeping N
			// publishWire calls would have produced.
			const seqs = new Array(count);
			// SNAPSHOT PASS. Every entry's fields are read before any envelope is
			// built, because completeEnvelope runs the payload's toJSON: with the
			// reads interleaved, entry 0's application code ran before entries
			// 1..N-1 had been read and could replace a later payload or a later
			// exclusion, so the batch delivered values the caller never committed.
			// Reading them all first is what the stateless branch above already
			// does, and it is why `datas` exists even when nothing downstream will
			// read it - N references have to be held before the first serialise.
			// Measured at 1, 8 and 64 entries against the interleaved shape:
			// within run noise (bench/micro-wire-batch-alias-ab.mjs, variant F).
			const datas = new Array(count);
			// Allocated on the first entry that actually carries an exclusion, so the
			// common unexcluded batch pays nothing for it. An entry with no exclusion
			// leaves a hole, which reads as undefined and matches no socket.
			let excludes = null;
			let anyExclude = false;
			// Per-entry explicit seqs, same lazy shape: allocated on the first entry
			// that carries one, validated HERE - before anything is stamped or
			// serialised - so an invalid seq refuses the whole batch with nothing
			// half-delivered, and a toJSON that rewrites a later entry's seq is
			// rewriting a field this call has already read.
			let entrySeqs = null;
			let sawExplicitEntrySeq = false;
			// The call-level exclusion is the DEFAULT for every entry; an entry
			// carrying its own overrides it - the same override shape the entry seq
			// takes. This lane used to consult only the entries, so adding `state`
			// to a codec (the documented way into batch framing) silently rerouted
			// a working call onto a lane that ignored its exclusion and the author
			// heard its own updates back.
			const sharedExclude = opts != null && opts.excludeWs !== undefined && opts.excludeWs !== null
				? opts.excludeWs : null;
			for (let i = 0; i < count; i++) {
				const entry = entries[i];
				datas[i] = entry.data;
				const exclude = entry.excludeWs !== undefined && entry.excludeWs !== null
					? entry.excludeWs : sharedExclude;
				if (exclude !== null) {
					if (excludes === null) excludes = new Array(count);
					excludes[i] = exclude;
					anyExclude = true;
				}
				// The entry lane speaks the same table as the options lane -
				// resolveEntrySeq is the ONE spelling of it for every surface:
				// number and bigint are the explicit authority, true is the
				// counter, false and null are no-seq - each an OVERRIDE of the
				// shared options for this entry - undefined inherits, and anything
				// else refuses the whole batch in this snapshot pass, before
				// anything is stamped or serialized.
				// Calling the shared resolver rather than inlining its table costs
				// nothing measurable, on the fast-out AND on the accepting arm
				// (bench/micro-wire-batch-alias-ab.mjs, G against H and I).
				const resolved = resolveEntrySeq(entry.seq, i);
				if (resolved !== undefined) {
					if (typeof resolved === 'number') {
						if (!sawExplicitEntrySeq) {
							assertBatchEntrySequenceAuthority(opts);
							sawExplicitEntrySeq = true;
						}
					} else if (resolved === true) {
						// An entry drawing the per-worker counter takes the cluster's
						// counter refusal up front, whole-batch-or-nothing - the same
						// rule the shared options' counter form takes at the call gate.
						assertClusterSequenceAuthorityValues(true, opts != null ? opts.relay : undefined);
					}
					if (entrySeqs === null) entrySeqs = new Array(count);
					entrySeqs[i] = resolved;
				}
			}
			// Egress admission for the WHOLE batch, decided after the snapshot pass
			// (a contract violation still refuses by throwing there) and before the
			// stamping loop, so a refused batch moves no watermark and builds no
			// envelope. Deliveries deduct each entry whose excluded socket actually
			// holds the topic; the deduction array is reused by the byte charge in
			// the stamping loop below.
			const recipients = topicSubscribers.count(topic);
			/** @type {Uint8Array | number[] | null} */
			let exDeduct = null;
			let deliveries = recipients * count;
			if (anyExclude) {
				exDeduct = new Array(count).fill(0);
				for (let i = 0; i < count; i++) {
					if (excludes !== null && excludes[i] !== undefined && excludedRecipient(excludes[i], topic)) {
						exDeduct[i] = 1;
						deliveries--;
					}
				}
			}
			let egressTenant = null;
			if (egressGate.armed) {
				egressTenant = resolvePublishTenant(topic);
				if (!admitPublishEgress(topic, egressTenant, count, deliveries)) return false;
			}
			// Nothing AUTHORITATIVE moves until every entry has serialised and
			// stamped. JSON.stringify runs a payload's toJSON, which can throw;
			// advancing the topic watermark or the counters per entry would leave
			// them raised for a batch that put nothing on any wire. Republishing
			// those same seqs after fixing the payload would then be discarded as
			// already-seen - a silent gap.
			let highestSeq = null;
			let batchEpoch = null;
			let batchMessages = 0;
			let batchBytes = 0;
			let batchWireBytes = 0;
			// Hoisted so the common no-entry-seq batch tests one boolean per entry.
			const hasEntrySeqs = entrySeqs !== null;
			// Every entry serializes before any is stamped: a later value with no
			// JSON form throws here, before the counter has advanced for the
			// entries ahead of it, so a refused batch leaves no seq gap. This lane
			// always needs the JSON form, whoever is connected: the stateful codec
			// may decline any entry for any connection during the walk, after the
			// stamp. Keep just the serialized values until a reader needs the
			// envelopes. Serialization reads the snapshot, never the caller:
			// application code has already run by the second iteration.
			const prefix = envelopePrefix(topic, event);
			const batchDeclined = codecDeclinesWireBatch(wire, event, datas, false);
			const effectiveRelayCap = batchDeclined ? undefined : relayCap;
			const needsEncodeData = !batchDeclined && needsData;
			const deferEnvelopes = !batchDeclined && !relayed && !egressGate.bytesArmed && resumeBuffers.size === 0 && needsEncodeData;
			const envs = new Array(count);
			for (let i = 0; i < count; i++) envs[i] = wireJson ? wireJson[i] : statefulWireData(datas[i]);
			for (let i = 0; i < count; i++) {
				// A resolved entry seq overrides the shared options for this entry:
				// an explicit value (already validated in the snapshot pass) is
				// stamped verbatim and does NOT advance the counter - the explicit
				// authority and the local counter are two tracks, exactly as they
				// are through publishWire - `true` draws this entry its own counter
				// value, and `false` (the resolution of both false and null) leaves
				// the entry seq-less under a batch that opts in.
				const resolvedEntry = hasEntrySeqs ? entrySeqs[i] : undefined;
				const seq = resolvedEntry === undefined
					? stampSeqValue(opts != null ? opts.seq : undefined, topicSeqs, topic, seqBound)
					: resolvedEntry === false
						? null
						: resolvedEntry === true
				? stampSeqValue(true, topicSeqs, topic, seqBound)
				: resolvedEntry;
				seqs[i] = seq == null ? 0 : seq;
				if (seq !== null && (highestSeq === null || seq > highestSeq)) highestSeq = seq;
				batchMessages++;
				if (seq !== null && batchEpoch === null) batchEpoch = epochOption ?? readPublishEpoch(this, topic, topicEpochValue);
				if (deferEnvelopes) {
					const size = statefulEnvelopeLength(prefix, envs[i], seq, batchEpoch);
					batchBytes += size;
					batchWireBytes += size * Math.max(0, recipients - (exDeduct === null ? 0 : exDeduct[i]));
					continue;
				}
				const envelope = completeSerializedEnvelope(prefix + envs[i], seq, null, seq !== null ? batchEpoch : null);
				fatal(envelope.length > 0, 'envelope.empty', null);
				batchBytes += envelope.length;
				// Per-entry wire bytes: the envelope's UTF-8 encoding times the
				// recipients this entry actually reaches (its exclusion deducted).
				// The stateful batch lane is charged at the envelope size for the
				// same reason publishWire's stateful walk is: the binary batch
				// frame is recipient-specific.
				batchWireBytes += chargeableBytes(envelope, recipients - (exDeduct === null ? 0 : exDeduct[i]));
				envs[i] = envelope;
			}
			// The max-seen record matches what N publishWire calls would have left
			// behind. Counter seqs are freshly stamped and monotonic, so the batch
			// max IS the last write a per-call loop would have made - one write.
			// Explicit entry seqs are cluster-authoritative and interleave across
			// workers, so each goes through the monotone-max guard; a mixed batch
			// applies them in entry order, as N calls would have.
			if (hasEntrySeqs) {
				for (let i = 0; i < count; i++) {
					if (seqs[i] === 0) continue;
					// Only a NUMBER resolution is the interleaving explicit
					// authority; an entry-level `true` drew the counter and is
					// recorded like every other counter stamp.
					if (typeof entrySeqs[i] === 'number') recordSeen(maxSeenSeq, topic, seqs[i], seqBound);
					else recordStampedSeen(maxSeenSeq, topic, seqs[i], seqBound);
				}
			} else if (highestSeq !== null) {
				recordStampedSeen(maxSeenSeq, topic, highestSeq, seqBound);
			}
			// Charged only now, after every entry has stamped and serialised: a
			// batch refused in the pre-pass, or aborted by a throwing toJSON, must
			// not create the topic's stats entry - publish() likewise charges only
			// after its envelope is built, and the runaway-publisher window should
			// not learn a topic no frame ever reached. One charge for the whole
			// batch: N logical publishes under one admission decision.
			chargePublishEgress(topic, egressTenant, batchMessages, deliveries, batchBytes, batchWireBytes);
			counters.publishCountWindow += count;

			// Resume cutover in flight: hold the per-entry JSON envelopes a caps-less
			// resuming subscriber would receive from this stateful batch.
			const envelopeAt = deferEnvelopes ? statefulEnvelopeReader(envs, prefix, seqs, batchEpoch) : undefined;
			if (resumeBuffers.size > 0) {
				for (let i = 0; i < count; i++) captureResumeFrame(topic, seqs[i] === 0 ? null : seqs[i], envelopeAt ? envelopeAt(i) : envs[i], compress, seqs[i] === 0 ? null : batchEpoch, excludes?.[i]);
			}
			// One parse cache per entry, allocated lazily on first JSON delivery so
			// binary-only batches allocate no caches and each JSON envelope parses once.
			const jsonCaches = deliveryAuthorization.armed ? new Array(count).fill(null) : null;
			const cacheAt = (index) => {
				if (jsonCaches === null) return null;
				return (jsonCaches[index] ??= deliveryAuthorization.cache());
			};
			const sendJsonEntries = (ws, excluded) => {
				for (let i = 0; i < count; i++) {
					if (excluded && excludes[i] === ws) continue;
					const env = envelopeAt ? envelopeAt(i) : envs[i];
					const cache = cacheAt(i);
					try { deliveryAuthorization.send(ws, env, false, compress, null, cache); } catch { counters.closedWsAborts++; return; }
				}
			};

			const sendJsonFor = (ws, excluded, includedCount) => {
				try {
					if (includedCount > 1 && canCorkPreparedBatch(ws)) {
						ws.cork(() => sendJsonEntries(ws, excluded));
					} else sendJsonEntries(ws, excluded);
				} catch { counters.closedWsAborts++; }
			};

			// JSON fast path: no live connection wants binary for this codec (or the
			// stateful codec declined the whole batch and every entry up front) and no
			// entry excludes a socket - N native fan-outs, byte-identical to N
			// publishWire calls.
			if (!anyExclude && (batchDeclined || !capCounts.has(wire.capability))) {
				for (let i = 0; i < count; i++) {
					const result = publishJsonFanout(topic, envelopeAt ? envelopeAt(i) : envs[i], compress);
					counters.publishOutcomeHook?.(result);
				}

			} else {
				for (const ws of topicSubscribers.members(topic)) {
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					let excluded = false;
					let includedCount = count;
					if (anyExclude) {
						includedCount = 0;
						for (let i = 0; i < count; i++) {
							if (excludes[i] !== ws) includedCount++;
						}
						if (includedCount === 0) continue;
						excluded = includedCount < count;
					}
					const caps = ud[WS_CAPS];
					if (batchDeclined || !caps || !caps.has(wire.capability) || !needsEncodeData) {
						sendJsonFor(ws, excluded, includedCount);
						continue;
					}
					const state = ensureWireState(ws, ud, wire);
					if (state == null) {
						sendJsonFor(ws, excluded, includedCount);
						continue;
					}
					deliverStatefulWireBatch({
						wire, event, datas, envelopes: envs, getEnvelope: envelopeAt, native: true,
						getCache: jsonCaches === null ? undefined : cacheAt,
						seqs, epoch: batchEpoch,
						excludes: excluded ? excludes : null,
						includedCount,
						state, ws, ud, topic, ensureId: ensureWireId,
						poison: poisonWireState, compress, counters
					});
				}

			}
			/** @type {boolean | boolean[]} */
			let entryRelayed = false;
			if (relayed) {
				if (onCommit !== undefined) entryRelayed = new Array(count);
				for (let i = 0; i < count; i++) {
					const ev = effectiveRelayCap !== undefined ? event : undefined;
					const committed = batchRelay(topic, envs[i], compressIntent, seqs[i] === 0 ? null : seqs[i], effectiveRelayCap,
						ev, effectiveRelayCap !== undefined ? datas[i] : undefined, onCommit !== undefined, seqs[i] === 0 ? null : batchEpoch);
					if (onCommit !== undefined) /** @type {boolean[]} */ (entryRelayed)[i] = committed;
				}
			}
			// Reported where the built-in relay commits: after the walk, so a
			// codec exception inside it propagates with neither.
			if (onCommit !== undefined) reportBatchCommits(onCommit, count, datas, entrySeqs, entryRelayed);
			return true;

		} finally {
			deliveryAuthorization.finish(operation);
		}
	},

	/**
	 * Register a plugin's wire codec under its capability so the cross-worker relay
	 * can re-derive it on a receiving worker and re-encode binary locally for that
	 * worker's binary-capable subscribers (see relayPublishWire). A plugin calls this
	 * the first time it publishes through a given platform - the platform is passed to
	 * the plugin per call, not at construction, so registration is lazy rather than at
	 * setup. Idempotent; the last registration for a capability wins. A no-op for a
	 * null codec or one with no string capability.
	 *
	 * Stateless `shared: true` codecs may also declare `sharedPrefix` /
	 * `sharedPrefixes` or pass `(prefix, wire)` so matching subscriptions join their
	 * binary/JSON cohort immediately in O(1) instead of waiting for the first
	 * `publishWire` to scan live connections.
	 *
	 * @param {string | { capability: string, schemaVersion: number, encode: Function, shared?: boolean, sharedPrefix?: string, sharedPrefixes?: readonly string[], state?: any } | null} wireOrPrefix
	 * @param {{ capability: string, schemaVersion: number, encode: Function, shared?: boolean, sharedPrefix?: string, sharedPrefixes?: readonly string[], state?: any } | null} [maybeWire]
	 */
	registerWireCodec(wireOrPrefix, maybeWire) {
		let prefix;
		let wire;
		if (typeof wireOrPrefix === 'string') {
			prefix = wireOrPrefix;
			wire = maybeWire;
		} else {
			wire = wireOrPrefix;
		}
		_registerWireCodec(wire);
		if (wire && typeof wire.capability === 'string') capCounts.markKnown(wire.capability);
		registerSharedCodecPrefixes(sharedTopicPrefixes, wire, prefix);
	},

	/**
	 * Single-target send via a plugin-declared binary wire codec. The target
	 * receives a binary frame when it advertised `wire.capability` and the
	 * codec can encode this frame; otherwise it receives the JSON envelope
	 * `send()` would have sent. By default no seq is stamped (matches
	 * `send()`) and the binary frame carries seq 0 ("no seq"); an explicit
	 * `options.seq` - number or bigint, the publish lanes' validation - rides
	 * BOTH forms, the gap-fill channel a resume hook replays history through.
	 * `true` throws (no counter lives on this lane), and an explicitly-seq'd
	 * send stays side-effect-free: no counter advance, no max-seen record, no
	 * resume capture. Used for snapshot/catalog frames and gap-fill replay.
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string} topic
	 * @param {string} event
	 * @param {any} data
	 * @param {{ capability: string, schemaVersion: number, encode: (event: string, data: any) => (Uint8Array | null) }} wire
	 * @param {{ compress?: boolean, seq?: number | bigint | false | null }} [options] - `{ compress: true }` opts this
	 *   low-frequency binary frame into permessage-deflate when a compressor is
	 *   configured (binary frames are uncompressed by default).
	 * @returns {number} uWS send status (0/1/2), or 2 on a freed handle
	 */
	sendWire(ws, topic, event, data, wire, options) {
		const seq = resolveSendSeq(options != null ? options.seq : undefined);
		const epochOption = resolveSendEpoch(options != null ? options.epoch : undefined);
		const prefix = envelopePrefix(topic, event);
		if (deliveryAuthorization.deciding) {
			const capturedEpoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
			const captured = { seq: seq === null ? false : seq, epoch: capturedEpoch, compress: options?.compress };
			let ud;
			try { ud = ws.getUserData(); } catch { counters.closedWsAborts++; return 2; }
			if (!ud[WS_CAPS]?.has(wire.capability) || wireStatePoisoned(ud, wire.capability)) {
				rememberPreparedBody(captured, prefix + envelopeData(data));
			}
			deliveryAuthorization.deferOperation(() => platform.sendWire(ws, topic, event, data, wire, captured));
			return 0;
		}
		const operation = deliveryAuthorization.begin();
		try {
			let ud;
			try { ud = ws.getUserData(); } catch { counters.closedWsAborts++; return 2; }
			const caps = ud[WS_CAPS];
			const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
			const compress = WS_COMPRESSION_ON && !!(options && options.compress === true);
			let payload = null;
			let schemaVersion = wire.schemaVersion;
			if (caps && caps.has(wire.capability) && !wireStatePoisoned(ud, wire.capability)) {
				if (wire.state) {
					const state = ensureWireState(ws, ud, wire);
					payload = wire.encode(event, data, state);
					if (state != null && typeof state.schemaVersion === 'number') schemaVersion = state.schemaVersion;
				} else {
					payload = wire.encode(event, data);
				}
			}
			if (payload == null) {
				const body = (operation ? preparedBatchBody(options) : undefined) ?? (prefix + envelopeData(data));
				const json = completeSerializedEnvelope(body, seq, null, epoch);
				let result;
				try { result = deliveryAuthorization.send(ws, json, false, compress); } catch { counters.closedWsAborts++; return 2; }
				if (result !== 2) bumpOutUserData(ud, json);
				return result;
			}
			if (!isUint8Array(payload)) throw new TypeError('wire.encode must return Uint8Array or null');
			const id = ensureWireId(ws, ud, topic);
			if (id === -1) {
				poisonWireState(ws, ud, wire.capability);
				const body = (operation ? preparedBatchBody(options) : undefined) ?? (prefix + envelopeData(data));
				const json = completeSerializedEnvelope(body, seq, null, epoch);
				let result;
				try { result = deliveryAuthorization.send(ws, json, false, compress); } catch { counters.closedWsAborts++; return 2; }
				if (result !== 2) bumpOutUserData(ud, json);
				return result;
			}
			const frame = epoch !== null && seq !== null
				? buildBinaryGenerationFrame(versionByte(schemaVersion), id, seq, epoch, payload)
				: buildBinaryFrame(versionByte(schemaVersion, caps.has(WIRE_NO_SEQ_CAP)), id, seq === null ? 0 : seq, payload);
			let result;
			try { result = deliveryAuthorization.send(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; return 2; }
			if (result !== 2) bumpOutUserData(ud, frame);
			if (result === 2 && wire.state) poisonWireState(ws, ud, wire.capability);
			return result;

		} finally {
			deliveryAuthorization.finish(operation);
		}
	},

	/**
	 * Multi-entry single-target send via a stateful plugin codec: one tick's
	 * same-event updates for ONE subscriber as a single binary frame (the
	 * codec's `<event>-batch` form), or the per-entry JSON envelopes when the
	 * connection has no capability / is poisoned. The per-subscriber twin of
	 * publishWireBatch, for the culled (per-viewer) delivery walks. No seq is
	 * stamped and no seq option exists here - one options value cannot be
	 * one-seq-per-entry, the batch lanes' standing category error; a gap-fill
	 * replaying seq'd history sends its discrete frames through `sendWire`.
	 * The binary batch frame carries seq 0.
	 *
	 * Degradation mirrors sendWire per entry: a declined batch falls back to
	 * per-entry encodes, a per-entry null to that entry's JSON envelope, and a
	 * dropped stateful frame poisons the capability to JSON until reconnect.
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string} topic
	 * @param {string} event - the PER-ENTRY event name
	 * @param {Array<{ data: any }>} entries
	 * @param {{ capability: string, schemaVersion: number, encode: Function, state?: any }} wire
	 * @param {{ compress?: boolean }} [options]
	 * @returns {number} uWS send status of the LAST frame sent (0/1/2), or 2 on a freed handle
	 */
	sendWireBatch(ws, topic, event, entries, wire, options) {
		if (!Array.isArray(entries) || entries.length === 0) return 1;
		const prefix = envelopePrefix(topic, event);
		if (deliveryAuthorization.deciding) {
			const captured = entries.map((entry) => ({ data: entry.data }));
			const capturedOptions = { compress: options?.compress };
			let ud;
			try { ud = ws.getUserData(); } catch { counters.closedWsAborts++; return 2; }
			if (!wire.state || !ud[WS_CAPS]?.has(wire.capability) || wireStatePoisoned(ud, wire.capability)) {
				captureDeferredBodies(captured, ({ data }) => prefix + envelopeData(data));
			}
			deliveryAuthorization.deferOperation(() => platform.sendWireBatch(ws, topic, event, captured, wire, capturedOptions));
			return 0;
		}
		// One scope for every frame this call sends: what a policy issues while
		// deciding one runs after the last.
		const fanout = deliveryAuthorization.begin();
		try {
			let ud;
			try { ud = ws.getUserData(); } catch { counters.closedWsAborts++; return 2; }
			const caps = ud[WS_CAPS];
			const compress = WS_COMPRESSION_ON && !!(options && options.compress === true);
			const bodies = fanout ? deferredBodies(entries) : undefined;
			const count = entries.length;
			// `source` is the pinned payload array once one exists, and null while it
			// does not - this walk then reads the caller's entry as it reaches it.
			// That is the documented contract, not a gap: pinning protects what has
			// already been BUILT, and a JSON-only send builds nothing that a later
			// entry's toJSON could go back and rewrite. It is also one socket, so no
			// two subscribers can be handed different bytes for the same entry.
			// Deciding it here is what keeps the JSON-only send allocating nothing,
			// which is what it allocated before the one-read rule landed.
			// `prior` is the status of the send this continues from, so a call whose
			// last frame was dropped, with nothing left to send, still reports it.
			const sendJsonFrom = (i, source, prior = 1) => {
				let result = prior;
				for (; i < count; i++) {
					const d = source === null ? entries[i].data : source[i];
					const json = (bodies ? bodies[i] : prefix + envelopeData(d)) + '}';
					try { result = deliveryAuthorization.send(ws, json, false, compress); } catch { counters.closedWsAborts++; return 2; }
					if (result !== 2) bumpOutUserData(ud, json);
				}
				return result;
			};
			if (!caps || !caps.has(wire.capability) || wireStatePoisoned(ud, wire.capability) || !wire.state) {
				return sendJsonFrom(0, null);
			}
			const state = ensureWireState(ws, ud, wire);
			if (state == null) return sendJsonFrom(0, null);
			// The batch encode is application code and is handed the whole array, so
			// from here the payloads must be pinned: a decline falls back to per-entry
			// encodes that have to see what the batch attempt saw. This is the ONE
			// array the binary path allocated before the one-read rule as well - it is
			// handed to the codec directly rather than copied into a second one.
			const datas = new Array(count);
			for (let i = 0; i < count; i++) datas[i] = entries[i].data;
			const schemaVersion = versionByte(typeof state.schemaVersion === 'number' ? state.schemaVersion : wire.schemaVersion, caps.has(WIRE_NO_SEQ_CAP));
			const payload = wire.encode(event + '-batch', { updates: datas }, state);
			if (payload == null) {
				// The codec declined the batch (older codec, unrepresentable entry):
				// the N sendWire bodies this call replaces.
				let result = 1;
				for (let i = 0; i < count; i++) {
					const p = wire.encode(event, datas[i], state);
					if (p == null) {
						const json = (bodies ? bodies[i] : prefix + envelopeData(datas[i])) + '}';
						try { result = deliveryAuthorization.send(ws, json, false, compress); } catch { counters.closedWsAborts++; return 2; }
						if (result !== 2) bumpOutUserData(ud, json);
						continue;
					}
					if (!isUint8Array(p)) throw new TypeError('sendWireBatch: wire.encode must return Uint8Array or null');
					const id = ensureWireId(ws, ud, topic);
					if (id === -1) {
						poisonWireState(ws, ud, wire.capability);
						return sendJsonFrom(i, datas);
					}
					const frame = buildBinaryFrame(schemaVersion, id, 0, p);
					try { result = deliveryAuthorization.send(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; return 2; }
					if (result !== 2) bumpOutUserData(ud, frame);
					if (result === 2) {
						poisonWireState(ws, ud, wire.capability);
						return sendJsonFrom(i + 1, datas, 2);
					}
				}
				return result;
			}
			if (!isUint8Array(payload)) throw new TypeError('sendWireBatch: wire.encode must return Uint8Array or null');
			const id = ensureWireId(ws, ud, topic);
			if (id === -1) {
				// Dropped wire-id announce; the batch encode already advanced this
				// connection's dictionaries - the desync poisoning exists for.
				poisonWireState(ws, ud, wire.capability);
				return sendJsonFrom(0, datas);
			}
			const frame = buildBinaryFrame(schemaVersion, id, 0, payload);
			let result;
			try { result = deliveryAuthorization.send(ws, frame, true, compress, topic); } catch { counters.closedWsAborts++; return 2; }
			if (result !== 2) bumpOutUserData(ud, frame);
			if (result === 2) poisonWireState(ws, ud, wire.capability);
			return result;
		} finally {
			deliveryAuthorization.finish(fanout);
		}
	},

	/**
	 * Send a message to a single connection with coalesce-by-key semantics.
	 *
	 * Each (ws, key) pair holds at most one pending message. If a newer
	 * sendCoalesced for the same key arrives before the previous one drains
	 * out to the wire, the older message is dropped in place: latest value
	 * wins, original insertion order is preserved.
	 *
	 * Use for latest-value streams where intermediate values are noise:
	 * price ticks, cursor positions, presence state, typing indicators,
	 * scroll/scrub positions. For at-least-once delivery use send() or
	 * publish() instead.
	 *
	 * Serialization is deferred to the actual flush, so a stream that
	 * overwrites the same key 1000 times before a single drain pays only
	 * one JSON.stringify, not 1000. A value JSON cannot carry throws from
	 * this call when it is flushed at once, as `send` would; one flushed
	 * later from a drain is dropped and reported instead.
	 *
	 * The flush attempts immediately and again on every uWS drain event.
	 * On BACKPRESSURE or DROPPED from ws.send, pumping stops and resumes
	 * on the next drain; until then a call only records its value, so
	 * overwrites behind backpressure are neither serialized nor sent.
	 */
	sendCoalesced(ws, { key, topic, event, data }) {
		const prefix = envelopePrefix(topic, event);
		let userData;
		try { userData = ws.getUserData(); }
		catch { counters.closedWsAborts++; return; }
		let pending = userData[WS_COALESCED];
		if (!pending) {
			pending = new CoalescedQueue();
			userData[WS_COALESCED] = pending;
		}
		assert(pending instanceof Map, 'coalesce.userdata-pending-type', null);
		// At cap with a brand-new key: drop the oldest insertion-order
		// entry. sendCoalesced is latest-value-wins by contract, so an
		// evicted oldest is simply a value the caller already replaced
		// with a fresher write under the same key (or, with unbounded
		// distinct keys, the caller is leaking and the oldest-pending
		// is the most stale value to lose).
		if (pending.size >= MAX_COALESCED_KEYS_PER_CONNECTION && !pending.has(key)) {
			const oldest = pending.keys().next().value;
			pending.delete(oldest);
		}
		const entry = { topic, event, data, prefix };
		pending.set(key, entry);
		// Behind backpressure only the newest value is kept; the drain sends it.
		if (pending.awaitingDrain !== true) flushCoalescedFor(ws, entry, userData, key);
	},

	/**
	 * The cluster half of a coalesced topic. Hands one latest-value message to
	 * every OTHER worker of this process, where it is re-coalesced onto that
	 * worker's subscribers of `topic` with `sendCoalesced` under the key
	 * `topic + '\0' + (coalesceKey ?? '')`. Nothing is delivered on this worker:
	 * the caller has already sent the value to its own subscribers with
	 * `sendCoalesced`, and a `publish` would deliver it to them a second time.
	 *
	 * Unsequenced and latest-wins, like `sendCoalesced`. Names are validated in
	 * every mode. Single-process there is no sibling to reach, so the call does
	 * nothing (the value is not even serialized) and returns false. Clustered,
	 * the value is serialized once here, one with no JSON form throwing a
	 * TypeError from this call, and it returns true once the value is queued for
	 * the relay.
	 */
	relayCoalesced(topic, event, data, coalesceKey, options) {
		const onCommit = readCommitHook(options, 'relayCoalesced');
		envelopePrefix(topic, event);
		const key = coalesceKey == null ? '' : '' + coalesceKey;
		if (!parentPort) {
			if (onCommit !== undefined) {
				if (deliveryAuthorization.deciding) deliveryAuthorization.deferOperation(() => onCommit({ relayed: false }));
				else onCommit({ relayed: false });
			}
			return false;
		}
		const json = envelopeData(data);
		if (deliveryAuthorization.deciding) {
			deliveryAuthorization.deferOperation(() => {
				const admitted = batchRelayCoalesced(topic, event, key, json, onCommit !== undefined);
				if (onCommit !== undefined) onCommit({ relayed: admitted });
			});
			return true;
		}
		const admitted = batchRelayCoalesced(topic, event, key, json, onCommit !== undefined);
		if (onCommit !== undefined) onCommit({ relayed: admitted });
		return true;
	},

	/**
	 * Send a message to connections matching a filter.
	 * The filter receives each connection's userData (from the upgrade handler)
	 * and must return synchronously. An async filter is treated as
	 * fail-closed (the message is NOT sent to that connection) and a
	 * one-time warning is logged. Filters that touch a database or session
	 * store should resolve that data eagerly into `userData` from the
	 * `upgrade` hook, not from inside the filter.
	 *
	 * Returns the number of connections the message was sent to.
	 */
	sendTo(filter, topic, event, data, options) {
		if (!checkSendFilter(filter, wsConnections)) return 0;
		const authSnap = deliveryAuthorization.snapshot(data);
		const envelope = envelopePrefix(topic, event) + envelopeData(data) + '}';
		// Opt-in compression (default off): sendTo frames target a filtered
		// recipient set and are often one-off, so the safe default is
		// uncompressed. Pass { compress: true } to deflate for a large fan-out.
		// No-op while websocket.compression is off (the default).
		const compress = WS_COMPRESSION_ON && !!(options && options.compress === true);
		// Filter pass first, sends after: the egress decision is pre-hoc over
		// the WHOLE recipient set (there is no mid-walk shedding), and only the
		// filter can name that set. Filters are documented synchronous and
		// side-effect-free reads of userData, so running them ahead of the
		// sends changes nothing a conforming filter can observe.
		const targets = [];
		for (const ws of wsConnections) {
			// uWS's close event fires synchronously and removes from
			// wsConnections before any user code runs, so under normal
			// flow every entry here is open. Defensive try/catch covers
			// pathological cases (e.g. user filter triggers a close via
			// side effect, or another worker raced through cleanup).
			let userData;
			try { userData = ws.getUserData(); }
			catch { counters.closedWsAborts++; continue; }
			const decision = filter(userData);
			if (decision && typeof decision.then === 'function') {
				if (!counters.sendToAsyncWarned) {
					counters.sendToAsyncWarned = true;
					console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.SENDTO_ASYNC_FILTER,
						'\n  Async filters cannot be used here because sendTo iterates every active\n' +
						'  connection synchronously. Resolve the relevant fields into userData from\n' +
						'  your `upgrade` hook so the filter can read them synchronously.'));
				}
				continue;
			}
			if (decision) targets.push(ws);
		}
		if (targets.length === 0) return 0;
		let egressTenant = null;
		if (egressGate.armed) {
			egressTenant = resolvePublishTenant(topic);
			// Refused: nothing is sent and the count says so.
			if (!admitPublishEgress(topic, egressTenant, 1, targets.length)) return 0;
		}
		let count = 0;
		const envelopeCache = deliveryAuthorization.cache(envelope, topic, event, authSnap);
		const fanout = deliveryAuthorization.begin();
		try {
			for (const ws of targets) {
				let result;
				try { result = deliveryAuthorization.send(ws, envelope, false, compress, null, envelopeCache); }
				catch { counters.closedWsAborts++; continue; }
				if (result !== 2) bumpOut(ws, envelope);
				count++;
			}
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		// One egress charge for the delivered set. This lane never feeds the
		// per-topic runaway stats - those keep meaning publish-family calls -
		// but its frames are egress like any other.
		if (count > 0) chargeDirectEgress(topic, egressTenant, count, chargeableBytes(envelope, count));
		return count;
	},

	/**
	 * Advise connected clients to reconnect on a jittered schedule, then (by
	 * default) drain them. A draining or restarting node sends the additive
	 * `{"type":"reconnect","windowMs":N,"afterMs"?:M}` control frame so each client
	 * rolls its own delay in [afterMs, afterMs + windowMs) instead of a whole fleet
	 * hammering the replacement in one backoff window. The frame is unknown-type-
	 * safe (an old client ignores it and falls back to normal backoff), so it is
	 * not capability-gated. Modeled on `sendTo`.
	 *
	 * @param {{ windowMs?: number, afterMs?: number, close?: boolean, filter?: (userData: any) => boolean, compress?: boolean }} [options]
	 * @returns {number} the number of connections advised
	 */
	adviseReconnect(options) {
		const windowMs = options && typeof options.windowMs === 'number' && options.windowMs > 0
			? Math.floor(options.windowMs) : 0;
		// A non-positive window means suppressed (legacy behavior): nothing to advise.
		if (windowMs <= 0) return 0;
		const afterMs = options && typeof options.afterMs === 'number' && options.afterMs > 0
			? Math.floor(options.afterMs) : 0;
		const doClose = !options || options.close !== false;
		const filter = options && typeof options.filter === 'function' ? options.filter : null;
		const frame = afterMs > 0
			? '{"type":"reconnect","afterMs":' + afterMs + ',"windowMs":' + windowMs + '}'
			: '{"type":"reconnect","windowMs":' + windowMs + '}';
		const compress = WS_COMPRESSION_ON && !!(options && options.compress === true);
		// Snapshot: with close:true, ws.end() fires the close handler synchronously
		// and removes the entry from wsConnections mid-iteration (unlike sendTo, which
		// never closes). Mirrors shutdown()'s snapshot. The filter pass runs over
		// the snapshot first so the advised set is settled before the first frame.
		const targets = [];
		for (const ws of [...wsConnections]) {
			let userData;
			try { userData = ws.getUserData(); }
			catch { counters.closedWsAborts++; continue; }
			if (filter) {
				const decision = filter(userData);
				// An async filter cannot be evaluated synchronously; fail-closed (do not
				// advise), matching sendTo.
				if (decision && typeof decision.then === 'function') continue;
				if (!decision) continue;
			}
			targets.push(ws);
		}
		let count = 0;
		for (const ws of targets) {
			try {
				// end() flushes accepted buffered outbound before the 1001 close
				// frame. A dropped advisory is not counted.
				const result = deliveryAuthorization.control(ws, frame, compress);
				if (result !== 2) bumpOut(ws, frame);
				if (doClose) deliveryAuthorization.end(ws, 1001, 'Server draining');
			} catch { counters.closedWsAborts++; continue; }
			count++;
		}
		// The advisory is operator-lane egress: it carries no topic and no
		// tenant, so it lands in the worker egress window but sits outside
		// every ceiling - a drain command must not be refusable by a budget.
		if (count > 0) chargeDirectEgress(null, null, count, chargeableBytes(frame, count));
		return count;
	},

	/**
	 * Number of active WebSocket connections.
	 */
	get connections() {
		return wsConnections.size;
	},

	/**
	 * A random id shared by every worker of this process and different in every
	 * other process and after a restart. Lets an external fan-out drop the
	 * messages its own process published, which the cluster relay already
	 * delivered to this process's workers.
	 */
	get processId() {
		if (processIdValue === null) {
			processIdValue = typeof workerData?.processId === 'string' ? workerData.processId : randomUuid();
		}
		return processIdValue;
	},

	/**
	 * Per-category counter of framework invariant violations. The
	 * returned value is the live `Map<string, number>` shared across
	 * the worker process - read-only, do not mutate. Categories follow
	 * a `<area>.<thing>` convention (e.g. `'envelope.malformed'`,
	 * `'ws.platform-missing'`, `'relay.topic-type'`).
	 *
	 * Most apps will see this map empty for the lifetime of the
	 * process; non-empty entries indicate a regression in the
	 * framework or a third-party plugin and should be reported as a
	 * GitHub issue with the category string. The structured
	 * `[lantean/diagnostic source=svelte-adapter-uws component=runtime.assertion event=invariant.violated severity=warn]` log lines accompanying each violation
	 * carry the context payload needed to reproduce.
	 *
	 * @returns {Map<string, number>}
	 */
	get assertions() {
		return readAssertionCounts();
	},

	/**
	 * Per-worker count of best-effort uWS operations that aborted
	 * because the underlying WebSocket had already closed.
	 *
	 * Ws-targeted platform methods (`subscribe`, `unsubscribe`, `send`,
	 * `sendCoalesced`, `sendTo`, `request`) and the wire-level
	 * subscribe / subscribe-batch handlers all swallow uWS's "Invalid
	 * access of closed uWS.WebSocket" exception so callers never need
	 * a per-site try/catch. Each swallow bumps this counter.
	 *
	 * A non-zero value is normal under churn (clients close mid-async-
	 * setup all the time). A rapidly-growing value under steady load
	 * indicates either pathological client behaviour or that the
	 * server's async setup path is too long for its connect rate -
	 * worth investigating but not, by itself, a bug.
	 *
	 * Monotonic, per-worker, reset only on process restart.
	 *
	 * @returns {number}
	 */
	get closedWsAborts() {
		return counters.closedWsAborts;
	},

	/**
	 * A PII-free snapshot of this worker's transport-layer health:
	 * connection count, backpressure posture, protection level, payload cap,
	 * and the framework-invariant counters. Counts and enums only - never a
	 * topic name, never a user id, never a socket handle. Counts, enums, and
	 * package versions only. Pure read (a fresh plain object each call), so it
	 * is safe to expose behind an auth-gated admin route or feed to a dashboard.
	 *
	 * The scalar pressure signals are reported but `topPublishers` is omitted:
	 * topic names can embed ids, and this snapshot is PII-free by
	 * construction. An app that wants per-topic detail reads `pressure`
	 * directly with its own authorization.
	 *
	 * svelte-realtime's `introspect()` composes this under a `transport` key
	 * when the adapter platform provides it, so an app-level admin route
	 * surfaces the dispatch snapshot and this transport snapshot from one call.
	 *
	 * @returns {{
	 *   connections: number,
	 *   closedWsAborts: number,
	 *   protection: 'normal' | 'elevated' | 'siege',
	 *   maxPayloadLength: number,
	 *   versions: { adapter: string | null, protocolRevision: number | null, realtime: string | null, extensions: string | null },
	 *   pressure: { sampledAt: number | null, stale: boolean, active: boolean, reason: string, inflightRequests: number, baseReason: string, protection: string, value: number, subscriberRatio: number, publishRate: number, memoryMB: number, maxBufferedBytes: number, backpressuredConnections: number, droppedFrames: number, droppedBytes: number, egress: { deliveries: number, bytes: number, refusedTopic: number, refusedTenant: number } },
	 *   assertions: Record<string, number>,
	 *   diagnostics: { retained: number, recent: Array<{ diagnosticId: string, kind: string, observedAt: number, complete: boolean, affectedStreamCount: number, evidenceTruncated: boolean }> }
	 * }}
	 */
	introspect() {
		const p = pressureSnapshot;
		return {
			connections: platform.connections,
			closedWsAborts: platform.closedWsAborts,
			protection: platform.protection,
			maxPayloadLength: platform.maxPayloadLength,
			versions: { ...runtimeVersionInfo },
			pressure: {
				// First, because it qualifies everything after it: null means the
				// sampler has not folded yet and the numbers below are placeholders.
				sampledAt: p.sampledAt,
				stale: p.stale === true,
				active: p.active,
				reason: p.reason,
				inflightRequests: p.inflightRequests,
				baseReason: p.baseReason,
				protection: p.protection,
				value: p.value,
				subscriberRatio: p.subscriberRatio,
				publishRate: p.publishRate,
				memoryMB: p.memoryMB,
				maxBufferedBytes: p.maxBufferedBytes,
				backpressuredConnections: p.backpressuredConnections,
				droppedFrames: p.droppedFrames,
				droppedBytes: p.droppedBytes,
				// Counts only, like everything else here: local deliveries,
				// serialized wire bytes, and ceiling refusals for the last
				// sample window. A fresh copy, so a caller cannot mutate the
				// sampler's live object through the snapshot.
				egress: {
					deliveries: p.egress.deliveries,
					bytes: p.egress.bytes,
					refusedTopic: p.egress.refusedTopic,
					refusedTenant: p.egress.refusedTenant
				}
			},
			assertions: Object.fromEntries(platform.assertions),
			// Metadata only. Keyed stream ids and sequence evidence require an
			// exact opaque id through `platform.diagnostic()`, which
			// svelte-realtime exposes only after its mandatory admin auth gate.
			diagnostics: {
				retained: divergenceDiagnostics.size,
				recent: divergenceDiagnostics.list()
			}
		};
	},

	/**
	 * Resolve one bounded state-divergence record by opaque id. Topic names are
	 * never present; affected streams are per-primary-lifetime HMAC ids. Do not
	 * expose this method on a public route. svelte-realtime's authenticated
	 * admin handler provides the supported HTTP surface.
	 *
	 * @param {string} diagnosticId
	 * @returns {any | null}
	 */
	diagnostic(diagnosticId) {
		return divergenceDiagnostics.get(diagnosticId);
	},

	/**
	 * Number of clients subscribed to a specific topic.
	 */
	subscribers(topic) {
		return app.numSubscribers(topic);
	},

	/**
	 * Whether `request` is a synthetic boot-warmup render rather than a real
	 * client request. Warmup renders the configured paths once during boot to
	 * warm the SSR path before readiness; those renders run the app's server
	 * hooks like any request, so a `hooks.server.js` handle that writes
	 * analytics, counts a visit, or touches a per-request resource can call
	 * this to skip that work for the warmup. The tag is by object identity
	 * (a WeakSet), never a header, so a real client cannot forge it.
	 *
	 * @param {Request} request
	 * @returns {boolean}
	 */
	isWarmupRequest(request) {
		return isWarmupRequest(request);
	},

	/**
	 * Invoke `fn(ws, userData)` once for every connection currently
	 * subscribed to `topic`, on THIS instance. Where `subscribers(topic)`
	 * returns a count, this yields the sockets themselves so a plugin can
	 * make a per-subscriber decision the shared `publish` fan-out cannot:
	 * send a culled / per-viewport slice, skip a back-pressured consumer,
	 * or vary the payload per recipient.
	 *
	 * Production cost is O(local subscribers to this topic). Reserve it
	 * for topics that genuinely need per-subscriber treatment (a high-fan-
	 * out cursor topic with viewport culling); the zero-config publish path
	 * never calls it. The walk is synchronous and matches the subscriber
	 * walk `publishBatched` already performs; pair it with `platform.send`
	 * (closed-WS safe) and `platform.bufferedAmount` inside `fn`.
	 *
	 * Cluster note: each instance holds only its own connections, so this
	 * walks the local subscriber set. A topic whose subscribers span
	 * instances is handled per-instance - the same locality the Redis-
	 * backed cursor / presence variants already rely on.
	 *
	 * @param {string} topic
	 * @param {(ws: import('uWebSockets.js').WebSocket<any>, userData: any) => void} fn
	 * @returns {void}
	 */
	forEachSubscriber(topic, fn) {
		for (const ws of topicSubscribers.members(topic)) {
			if (!wsConnections.has(ws)) continue;
			const ud = ws.getUserData();
			const subs = ud[WS_SUBSCRIPTIONS];
			if (subs && subs.has(topic)) fn(ws, ud);
		}
	},

	/**
	 * The configured maximum size, in bytes, of a single inbound WebSocket
	 * frame. Frames larger than this are rejected by uWS at the protocol
	 * level (the connection is closed). Read this from server-side code
	 * (RPC frameworks, upload primitives, chunked stream protocols) to
	 * size payloads against the actual cap rather than guessing or
	 * piggybacking the value on the wire.
	 *
	 * Configured via `websocket.maxPayloadLength` in svelte.config.js;
	 * defaults to 1 MB.
	 *
	 * @example
	 * ```js
	 * // svelte-realtime live.upload sizing chunks below the cap:
	 * const chunkSize = Math.floor(platform.maxPayloadLength * 0.9);
	 * ```
	 */
	get maxPayloadLength() {
		return WS_OPTIONS?.maxPayloadLength ?? (1024 * 1024);
	},

	/**
	 * Bytes currently queued on `ws` that uWS has accepted but not yet
	 * flushed to the OS socket buffer, plus frames an installed
	 * `authorizeDelivery` policy still holds for it. Returns 0 for closed
	 * connections.
	 *
	 * Use this for backpressure-aware sends (skip / coalesce / pace when
	 * the queue is large) and per-connection memory-pressure telemetry.
	 * Reads cleanly through `ws.getBufferedAmount()` - one C++ call,
	 * constant-time, safe to call on every send.
	 *
	 * @example
	 * ```js
	 * // Skip publish to slow consumer above 4 MB queued:
	 * if (platform.bufferedAmount(ws) > 4 * 1024 * 1024) return;
	 * platform.send(ws, topic, event, data);
	 * ```
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @returns {number}
	 */
	bufferedAmount(ws) {
		// Frames a delivery policy still holds count too: they are queued for
		// this connection exactly like the transport's own buffer.
		try { return ws.getBufferedAmount() + deliveryAuthorization.pendingBytes(ws); } catch { return 0; }
	},

	/**
	 * Subscribe a connection to a topic from server-side code, running the
	 * user's `hooks.ws.subscribe` authorization hook first.
	 *
	 * Use this from any server-side path that needs to subscribe a
	 * connection on the user's behalf - RPC handlers, framework
	 * integration layers, plugins - to inherit the centralized
	 * `hooks.ws.subscribe` authorization gate. Calling `ws.subscribe(topic)`
	 * directly bypasses the gate: the wire-level subscribe hook fires only
	 * for `{type:'subscribe'}` and `{type:'subscribe-batch'}` wire frames,
	 * not for direct uWS API calls. Always route server-initiated
	 * subscriptions through this method when centralized authorization
	 * matters (data-leak risk: the loader / RPC response runs before the
	 * client's eventual wire-level subscribe is denied).
	 *
	 * Returns `null` on success, or a denial reason string on failure
	 * (`'INVALID_TOPIC'`, `'RATE_LIMITED'`, `'FORBIDDEN'`, or any custom
	 * string returned from the user's subscribe hook). On denial, no
	 * subscription is created and internal subscription state is unchanged
	 * - the caller decides how to surface the denial to the client (e.g.
	 * an error reply on the RPC frame).
	 *
	 * Once a subscription is granted, repeating `subscribe(ws, topic)`
	 * returns `null` without double-charging `counters.totalSubscriptions`
	 * or triggering the hook again. Only new membership consumes the topic cap.
	 *
	 * Membership installed by an awaiting hook is unconfirmed until an
	 * authorized attempt completes. A call for that held topic must pass
	 * authorization again and can resolve a denial, including
	 * `'RATE_LIMITED'`; await and check its result. A successful call records
	 * a fresh grant that an older revoked attempt cannot remove.
	 *
	 * Updates `WS_SUBSCRIPTIONS` and `counters.totalSubscriptions` so observability
	 * (`platform.subscribers(topic)`, `platform.pressure`, the close-hook
	 * `subscriptions` set) stays consistent with client-initiated subscribe
	 * frames.
	 *
	 * Does NOT send a `{type:'subscribed', topic, ref}` ack frame - there
	 * is no client `ref` for a server-initiated subscribe. If the caller
	 * needs to inform the client of the subscription, that is an
	 * application-level concern (typically via the RPC response).
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string} topic
	 * @returns {string | null} denial reason string or `null` on success
	 */
	async subscribe(ws, topic) {
		// Server-side caller: trust the topic shape past the
		// always-illegal control / quote / backslash bytes. Apps using
		// non-ASCII topic names (`__signal:Jose`, presence rooms with
		// localized labels) must not be blocked at the platform layer.
		if (!isValidWireTopic(topic, true)) return 'INVALID_TOPIC';
		// `ws.getUserData()` throws on a freed native handle. RPC and
		// plugin code paths routinely `await` something else before
		// reaching here, so the WS may already be closed by the time
		// this runs. Treat as a silent no-op.
		let ud;
		try { ud = ws.getUserData(); }
		catch { counters.closedWsAborts++; return null; }
		const subs = ud[WS_SUBSCRIPTIONS];
		// The subscription slot is assigned a Set once at open and never reassigned;
		// a non-Set here is unrecoverable heap/dispatch corruption. One instanceof
		// guard, identical in cost to the assert it replaces. A freed handle is
		// caught above and returns early, so this only runs on a live connection.
		fatal(subs instanceof Set, 'subs.shape', null);
		if (isSettledSubscriptionRegistry(subs)) {
			counters.closedWsAborts++;
			return null;
		}
		const held = subs.has(topic);
		if (held && !membershipUnconfirmed(ud, topic)) {
			confirmServerGrant(subs, topic);
			return null;
		}
		if (exceedsSubscriptionCap({ held, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) return 'RATE_LIMITED';
		// In-flight authorization is bounded before the hook await, exactly as
		// the wire lanes bound it: a server-side subscribe loop against a slow
		// hook stacks the same concurrent work a hostile client would, and the
		// landed cap above cannot see attempts that never land.
		const pending = pendingSubscribeTotal(ud);
		if (exceedsPendingSubscribeCap({ pending, max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) return 'RATE_LIMITED';
		if (!canSubscribeImmediately(topic, wsModule, held, pending)) {
			// Track the in-flight subscribe so a revocation landing during the
			// hook await can cancel it: platform.unsubscribe tombstones the topic
			// in the pending set and the landing below discards the grant instead
			// of subscribing (revocation TOCTOU).
			const pendingToken = beginPendingSubscribe(ud, topic, held);
			const denial = await runUserSubscribeGate(ws, topic, 'platform');
			// A closed socket is a counted abort on the programmatic path.
			if (isSettledSubscriptionRegistry(subs) || (denial !== null && isSubscriptionSettled(ws))) {
				settlePendingSubscribe(ud, topic, pendingToken);
				counters.closedWsAborts++;
				return null;
			}
			if (denial !== null) {
				// The hook denied, but it may have installed tracked membership
				// (a plugin join) before deciding, and a revocation may have tombstoned
				// this attempt mid-await. Settling blindly here left that membership
				// standing: the held branch below defers to a sibling attempt still in
				// flight, so when that sibling's hook denies too, every attempt leaves
				// through this exit and nothing remains to judge the membership.
				if (settleDeniedSubscribe(ud, topic, pendingToken, subs.has(topic)) === 'deny-unwind') {
					unwindRevokedMembership(ws, topic);
					runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
				}
				return denial;
			}
			// Re-check after the await: a concurrent subscribe (wire frame
			// or another platform.subscribe call) may have raced through
			// while we awaited the user hook. Idempotent ack and skip the
			// counter bump in that case.
			const heldAfter = subs.has(topic);
			if (heldAfter) {
				// A revocation may have tombstoned this attempt mid-await while its
				// OWN hook installed the membership (a plugin join). Read the
				// provenance rather than acking blindly: ack a surviving attempt or
				// a fresh post-revoke grant, deny a revoked one - unwinding the
				// hook-installed membership when no live authority backs it.
				const heldVerdict = settleHeldSubscribe(ud, topic, pendingToken);
				if (heldVerdict === 'ack') { confirmServerGrant(subs, topic); return null; }
				if (heldVerdict === 'deny-unwind') {
					unwindRevokedMembership(ws, topic);
					runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
				}
				return 'FORBIDDEN';
			}
			if (isClosePending(ws)) { settlePendingSubscribe(ud, topic, pendingToken); return null; }
			if (exceedsSubscriptionCap({ held: heldAfter, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) { settlePendingSubscribe(ud, topic, pendingToken); return 'RATE_LIMITED'; }
			// Revocation tombstone: platform.unsubscribe ran while the hook
			// awaited, so the grant was revoked before it materialized - discard
			// it. No further await follows before ws.subscribe, so this single
			// check covers the whole window.
			if (!settlePendingSubscribe(ud, topic, pendingToken, true)) return 'FORBIDDEN';
		} else if (isClosePending(ws)) return null;
		// `ws.subscribe()` throws if the socket closed during the await
		// above. Under mass-connect / backpressure churn this is the
		// dominant abort mode (10-15% of connections close mid-setup).
		// Swallow, count, and return success-shaped null so callers can
		// fire-and-forget without per-site try/catch.
		try { ws.subscribe(topic); }
		catch { counters.closedWsAborts++; return null; }
		confirmServerGrant(subs, topic);
		addLogicalSubscription(subs, topic, true);
		// Programmatic join of an already-shared or prefix-registered shared topic cohorts the socket immediately.
		if ((sharedTopics.size > 0 || sharedTopicPrefixes.length > 0) && !isClosePending(ws)) {
			const sharedEntry = resolveSharedTopicOnSubscribe(topic);
			if (sharedEntry !== undefined) joinSharedCohort(ws, ud, topic, sharedEntry);
		}
		return null;
	},

	/**
	 * Consult the user's subscribe-hook chain for a single topic without
	 * actually subscribing the connection. Returns `null` to allow or a
	 * string denial reason to deny.
	 *
	 * Use this when the caller wants to make the subscribe decision in one
	 * step and perform the actual `ws.subscribe` later as part of a
	 * different orchestration (e.g. an RPC framework that runs a loader
	 * between authorization and the subscribe, and wants the loader to
	 * fail cleanly without leaving a half-subscribed connection or a
	 * spurious 'join' broadcast).
	 *
	 * Mirrors the wire-level `subscribe-batch` precedence: if the user has
	 * exported `subscribeBatch`, that hook is consulted first (with the
	 * single topic in a 1-element array); otherwise the per-topic
	 * `subscribe` hook is consulted. A user who exports only one of the
	 * two still gets a consistent gate across single and batch entry
	 * points.
	 *
	 * Pure - does not modify subscription state, does not call
	 * `ws.subscribe`, does not increment `counters.totalSubscriptions`. The cap
	 * (`MAX_SUBSCRIPTIONS_PER_CONNECTION`) is NOT consulted here because
	 * no subscription is being created; cap enforcement belongs on the
	 * actual subscribe action. If the caller plans to follow a `null`
	 * return with a `ws.subscribe`, route through `platform.subscribe`
	 * for atomic gate + subscribe + cap + state update instead.
	 *
	 * Async and fail-closed. A throwing (or rejecting) user hook denies
	 * with `'INTERNAL_ERROR'` rather than crashing the caller. Returns a
	 * `Promise` so async user hooks (typically those touching a database
	 * or session store) deny correctly when they return `false`.
	 *
	 * Pass `{ requireGrant: true }` for a client-named observer such as a
	 * presence or cursor snapshot. When wire authorization is armed or the app
	 * exports an authorization hook, the socket must already hold confirmed
	 * membership of the base topic. A wrapper around a plugin subscribe hook
	 * counts as an app hook. An unheld observer is refused before that hook
	 * runs. A held topic remains subject to the hook and a second membership
	 * check after it settles. A public deployment with neither authority may
	 * serve an unheld observer without invoking plugin join hooks.
	 * Observer mode uses the configured client wire-topic alphabet. Ordinary
	 * server checks may authorize a topic before establishing membership.
	 *
	 * @example
	 * ```js
	 * // Inside a stream-RPC handler that needs to gate before running
	 * // the loader, and subscribe only if the loader succeeds:
	 * const denial = await platform.checkSubscribe(ws, topic);
	 * if (denial) return reply({ id, ok: false, error: denial });
	 * const initial = await loader(args, ws);
	 * ws.subscribe(topic);
	 * onJoin(ws, topic);
	 * reply({ id, ok: true, data: initial, topic });
	 * ```
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string} topic
	 * @returns {Promise<string | null>} denial reason string or `null` on allow
	 */
	async checkSubscribe(ws, topic, options) {
		// Server-side caller: same trust as platform.subscribe (see
		// note there). Wire-side gating happens earlier in the message
		// handler with the configured alphabet. `requireGrant` is different:
		// presence/cursor use it for CLIENT-NAMED snapshot frames, so that mode
		// must accept exactly the same topic alphabet as the wire boundary.
		if (!isValidWireTopic(topic, options && options.requireGrant ? ALLOW_NON_ASCII_TOPICS : true)) {
			return 'INVALID_TOPIC';
		}
		// `requireGrant` is the OBSERVER-LANE mode, opted into by the caller.
		// It must not be the default: the ordinary use of this method is to
		// gate BEFORE establishing a grant (the stream-RPC example above
		// gates, runs a loader, then subscribes), and requiring the grant to
		// exist already would make every such call deny under a pure-grant
		// deployment. The snapshot lanes are the opposite shape - they answer
		// "may this connection see what it already holds?" - so they pass it.
		const requireGrant = Boolean(options && options.requireGrant);
		let observerRequiresMembership = false;
		if (requireGrant) {
			// Capture which app hook owns this decision. The policy and confirmed
			// membership are read again when the hook settles.
			observerRequiresMembership = requiresObserverMembership(wsModule.subscribe, wsModule.subscribeBatch);
			let granted;
			try { const ud = ws.getUserData(); granted = membershipUnconfirmed(ud, topic) ? null : ud[WS_SUBSCRIPTIONS]; }
			catch { counters.closedWsAborts++; return 'FORBIDDEN'; }
			if (deniesUngrantedObserve(subscribeAuth.enabled, observerRequiresMembership, granted, topic)) {
				return 'FORBIDDEN';
			}
		}
		const denial = await runUserSubscribeGate(ws, topic, requireGrant ? 'observer' : 'check');
		if (denial !== null) return denial;
		if (requireGrant) {
			// The hook can be async. A grant that existed before that await is not
			// authority to reveal state after platform.unsubscribe revoked it while
			// the hook was parked. Re-read the CURRENT Set at landing; a legitimate
			// revoke-then-regrant is visible because the topic is present again.
			let granted;
			try { const ud = ws.getUserData(); granted = membershipUnconfirmed(ud, topic) ? null : ud[WS_SUBSCRIPTIONS]; }
			catch { counters.closedWsAborts++; return 'FORBIDDEN'; }
			if (deniesUngrantedObserve(subscribeAuth.enabled, observerRequiresMembership, granted, topic)) {
				return 'FORBIDDEN';
			}
		}
		return null;
	},

	/**
	 * Turn on wire-subscribe authorization for this worker. Once enabled, a
	 * CLIENT-initiated `subscribe` / `subscribe-batch` frame is honored only
	 * for a topic the server already authorized for that connection via
	 * `platform.subscribe` (recorded in the connection's subscription set),
	 * unless the app exports its own `subscribe` / `subscribeBatch` hook - in
	 * which case that hook decides in the legacy mode. Pass `'strict'` to
	 * require the topic to be server-granted AND allowed by the app hook.
	 * Server-side
	 * `platform.subscribe` is the trusted grant-establishing path and is
	 * never gated by this; `platform.checkSubscribe` (the observer-lane
	 * gate) additionally requires the topic to be in the connection's
	 * grant set once armed, so the presence / cursor snapshot lanes hold
	 * the same grant model as the wire path.
	 *
	 * This is the programmatic equivalent of the `websocket.authorizeWireSubscribe`
	 * config flag, for a framework that owns subscription authorization and
	 * routes every legitimate subscribe through `platform.subscribe` (e.g.
	 * svelte-realtime, which resolves and gates each subscription in its stream
	 * RPC). Enabling it closes the bypass where a client sends a raw subscribe
	 * frame for a topic it was never granted - a private room, another tenant's
	 * channel - and receives that topic's fan-out, because the server-side
	 * guard ran only on the server-initiated subscribe, not the wire frame.
	 *
	 * Idempotent and worker-wide (the flag lives in this worker's shared handler
	 * state, so one call arms every connection owned by this worker). Call from
	 * per-worker startup - e.g. a framework `init({ platform })` hook - before
	 * connections arrive. A call in one worker does not mutate another worker's
	 * JavaScript realm.
	 *
	 * @param {'legacy' | 'strict'} [mode]
	 * @returns {'legacy' | 'strict'} the active (latched) policy
	 */
	authorizeWireSubscribe(mode = 'legacy') {
		if (mode !== 'legacy' && mode !== 'strict') {
			throw new TypeError("authorizeWireSubscribe mode must be 'legacy' or 'strict'");
		}
		const first = !subscribeAuth.enabled;
		subscribeAuth.enabled = true;
		if (mode === 'strict') subscribeAuth.strict = true;
		if (first) {
			for (const raw of wsConnections) {
				recheckWireSubscriptions(raw, !subscribeAuth.strict && hasUserSubscribeHook(),
					(socket, topic) => platform.unsubscribe(socket, topic),
					(topic, ref) => sendSubscribeDenied(raw, topic, ref, 'FORBIDDEN'));
			}
		}
		return subscribeAuth.strict ? 'strict' : 'legacy';
	},

	/**
	 * Grant a connection the right to publish to `topic` via the client-driven
	 * relay (`game`) lane - the trusted server-side dual of `platform.subscribe`.
	 * A client `game` frame carries NO topic; the server derives it from this
	 * binding, so a client can only publish to a room it was granted (typically
	 * at join, from the framework's authorization gate). This is the general
	 * publish-authorization primitive; a game session is its first consumer.
	 *
	 * Single-valued per connection (one room per socket, mirroring the native
	 * daemon's per-socket grant): a second call re-binds to the new topic. Pass a
	 * different topic to move the binding; call `revokePublish` to clear it.
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string} topic
	 * @returns {boolean} `true` on success, `false` if the socket had already closed
	 * @throws {Error} when sockets span more than one I/O worker and no single
	 *   authoritative game-lane home exists
	 */
	grantPublish(ws, topic) {
		// The per-room seq and sender-excluding walk are worker-local. Refuse the
		// first grant in a multi-I/O-worker topology instead of authorizing a lane
		// that would silently omit remote participants and fork its sequence.
		assertGameLaneClusterSafe();
		// The same name rule platform.subscribe applies: a room no client can
		// name is not granted.
		if (!isValidWireTopic(topic, true)) return false;
		let ud;
		try { ud = ws.getUserData(); } catch { counters.closedWsAborts++; return false; }
		ud[WS_PUBLISH_GRANT] = topic;
		return true;
	},

	/**
	 * Clear a connection's client-publish binding - the dual of `unsubscribe`.
	 * After this the connection's `game` frames are denied (`game-denied`
	 * `FORBIDDEN`) until re-granted. Idempotent.
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @returns {boolean} `true` if a binding was cleared, `false` if there was none
	 */
	revokePublish(ws) {
		let ud;
		try { ud = ws.getUserData(); } catch { return false; }
		if (ud[WS_PUBLISH_GRANT] === undefined) return false;
		ud[WS_PUBLISH_GRANT] = undefined;
		return true;
	},

	/**
	 * The topic a connection is currently bound to publish to via the `game`
	 * lane, or `null` when it holds no grant. Read-only introspection.
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @returns {string | null}
	 */
	publishGrant(ws) {
		let ud;
		try { ud = ws.getUserData(); } catch { return null; }
		return ud[WS_PUBLISH_GRANT] ?? null;
	},

	/**
	 * Relay a client-originated `game` frame to a topic's local subscribers,
	 * EXCLUDING the sender (echo suppression - the sender already holds its own
	 * input and predicts locally) and echoing the sender's client `id` for
	 * input ordering / prediction-reconcile on the other receivers. The server
	 * stamps a monotonic per-room seq (the session-home sequencer), so a globally
	 * ordered relay sequence is this home worker's counter.
	 *
	 * Trusted server path (explicit topic): the wire-level `game` handler resolves
	 * the topic from the sender's `WS_PUBLISH_GRANT` and gates on it before calling
	 * this. Fan-out takes the per-subscriber walk (uWS `app.publish` cannot skip a
	 * socket); this is the conformance ORACLE behavior, not the perf path - the
	 * native daemon does the same fan-out with `publish_wire`/`exclude_ws`. Local
	 * only: cross-worker / cross-edge home relay is a separate mechanism. Game
	 * frames are sent uncompressed (the 60 Hz input path, like the cursor lane).
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} senderWs  the publishing socket, excluded from the fan-out
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} data
	 * @param {number | string} [id]  the sender's client input id, echoed to the other receivers
	 * @returns {{ seq: number | null, delivered: number }}
	 * @throws {Error} when sockets span more than one I/O worker
	 */
	publishGame(senderWs, topic, event, data, id) {
		// Server-authored frames can bypass grantPublish, so guard this primitive
		// independently as well. One I/O worker plus any number of compute workers
		// is safe; more than one socket-owning worker needs an external authority.
		assertGameLaneClusterSafe();
		if (deliveryAuthorization.deciding) {
			const compact = capCounts.has(GAME_FANOUT_CAP) && hasGameFanoutRecipient(topicSubscribers.members(topic), senderWs, topic, wireStatePoisoned);
			const captured = prepareGamePublish(envelopePrefix(topic, event), event, data, id, compact);
			captured.epoch = readPublishEpoch(platform, topic, topicEpochValue);
			deliveryAuthorization.deferOperation(() => publishGameToRoom(senderWs, topic, event, data, id, captured));
			return { seq: null, delivered: 0 };
		}
		if (capCounts.has(GAME_FANOUT_CAP)) {
			return publishGameToRoom(senderWs, topic, event, data, id, null);
		}
		// Egress: the sender is subscribed to its own room in the ordinary case
		// and is excluded from the walk, so it is not a recipient. The game lane
		// is the one publish with a socket in hand - its tenant is the SENDER's
		// frozen attribution, never the topic resolver: the client relaying
		// through this lane is the party whose budget the fan-out spends.
		let recipients = topicSubscribers.count(topic);
		if (excludedRecipient(senderWs, topic)) recipients--;
		let egressTenant = null;
		if (egressGate.armed) {
			if (egressGate.account !== null && egressGate.account.tenantEnabled) {
				let att = null;
				try { att = senderWs.getUserData()[WS_ATTRIBUTION] ?? null; } catch { att = null; }
				egressTenant = att !== null && typeof att.tenantId === 'string' ? att.tenantId : null;
			}
			// A refusal delivers nothing and stamps nothing; { seq: null,
			// delivered: 0 } is this lane's refusal shape.
			if (!admitPublishEgress(topic, egressTenant, 1, recipients)) return { seq: null, delivered: 0 };
		}
		// Serialized before the stamp: a value with no JSON form must not
		// consume this room's seq.
		const authSnap = deliveryAuthorization.snapshot(data);
		const prepared = prepareGamePublish(envelopePrefix(topic, event), event, data, id, false);
		counters.publishCountWindow++;
		const seq = stampSeqValue(undefined, topicSeqs, topic, seqBound);
		if (seq !== null) recordStampedSeen(maxSeenSeq, topic, seq, seqBound);
		const epoch = seq !== null ? readPublishEpoch(platform, topic, topicEpochValue) : null;
		const envelope = finishGameEnvelope(prepared.body, seq, prepared.idTail, epoch);
		fatal(envelope.length > 0, 'envelope.empty', null);
		chargePublishEgress(topic, egressTenant, 1, recipients, envelope.length, chargeableBytes(envelope, recipients));
		// Resume cutover in flight: hold the JSON game envelope a caps-less resuming
		// subscriber would receive (compact-binary subscribers recover via their own
		// wire-id announce on join, not this buffer). One guarded size check.
		if (resumeBuffers.size > 0) {
			captureResumeFrame(topic, seq, envelope, false, epoch, senderWs);
		}

		let delivered = 0;
		const envelopeCache = deliveryAuthorization.cache(envelope, topic, event, authSnap);
		const fanout = deliveryAuthorization.begin();
		try {
			for (const ws of topicSubscribers.members(topic)) {
				if (ws === senderWs) continue;
				let ud;
				try { ud = ws.getUserData(); } catch { continue; }
				const subs = ud[WS_SUBSCRIPTIONS];
				if (!subs || !subs.has(topic)) continue;
				try { const result = deliveryAuthorization.send(ws, envelope, false, false, null, envelopeCache); if (result !== 2) { bumpOutUserData(ud, envelope); delivered++; } }
				catch { counters.closedWsAborts++; }
			}
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		return { seq, delivered };
	},

	/**
	 * Unsubscribe a connection from a topic from server-side code.
	 * Symmetric counterpart to `platform.subscribe()`.
	 *
	 * Idempotent: returns `false` if the connection was not subscribed to
	 * the topic, otherwise removes the subscription, decrements
	 * `counters.totalSubscriptions`, fires `hooks.ws.unsubscribe` (informational, not
	 * a gate - mirrors the wire-level unsubscribe path), and returns
	 * `true`.
	 *
	 * The decrement describes LIVE connections. Once this socket's close has
	 * been accounted, the memberships it held were released as a whole and the
	 * registry is settled, so a call landing after that still removes and still
	 * returns `true` but charges nothing - charging it again would put the
	 * counter below the truth. See `accountClosedLogicalSubscriptions`.
	 *
	 * A topic with a subscribe still IN FLIGHT (a wire subscribe parked in
	 * its authorization-hook await, or a `platform.subscribe` in the same
	 * window) is tombstoned in the connection's pending-subscribe set: the
	 * post-await landing checks the tombstone and discards the grant
	 * instead of subscribing, so a revocation can no longer be silently
	 * defeated by a subscribe that completes after it. Cancelling an
	 * in-flight subscribe counts as a removal (`true`) - the revoke was
	 * honored.
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string} topic
	 * @returns {boolean} `true` if a subscription was removed or an in-flight subscribe cancelled
	 */
	unsubscribe(ws, topic) {
		// Closed sockets get an early-out: there is no subscription
		// state to remove, no uWS bookkeeping to drop, no informational
		// hook to fire. The platform contract is "best effort; no throw
		// on closed WS" - mirrors subscribe / send.
		let ud;
		try { ud = ws.getUserData(); }
		catch { counters.closedWsAborts++; return false; }
		const subs = ud[WS_SUBSCRIPTIONS];
		assert(subs instanceof Set, 'subs.shape-unsubscribe', null);
		// Tombstone any in-flight subscribe for this topic FIRST, so a
		// racing post-await landing discards its grant even when an
		// established subscription is being removed below (a duplicate
		// in-flight subscribe must not re-materialize it).
		const cancelledPending = tombstonePendingSubscribe(ud, topic);
		// Release any observer tap derived from this topic (presence's roster
		// channel, cursor's position channel). Both plugins keep their tap alive
		// across a participant leave on purpose and drop it only on socket close,
		// so without this a kicked or banned client kept receiving the roster and
		// every peer's position - and kept publishing, since the cursor lane
		// authorizes a publish by asking whether the socket holds the tap. Done
		// BEFORE the early return below: revoking a topic must release its taps
		// whether or not the primary membership is still present.
		releaseDerivedSubscriptions(ws, topic);
		// Revoking a topic withdraws WRITE access to it as well as read access.
		// The client-driven `game` lane carries no topic - it publishes to
		// whatever `grantPublish` bound - so a kick that took the subscription
		// away left the sender still bound to the room and still able to publish
		// into it, silently, to everyone who remained. Read and write were
		// granted together and must be revoked together. Scoped to this topic:
		// a connection bound to some OTHER room keeps that binding.
		if (ud[WS_PUBLISH_GRANT] === topic) ud[WS_PUBLISH_GRANT] = undefined;
		if (!subs.has(topic)) return cancelledPending;
		try { ws.unsubscribe(topic); }
		catch { counters.closedWsAborts++; return false; }
		removeLogicalSubscription(subs, topic);
		platform[WS_COHORT_LEAVE](ws, ud, topic);
		runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
		return true;
	},

	/**
	 * Publish multiple messages, returning per-message delivery results.
	 *
	 * NOT wire-level batching: under the hood this is a `for` loop calling
	 * `publish()` once per message, so N submitted messages still produce
	 * N WebSocket frames per subscribed connection. The cross-worker
	 * relay coalesces per microtask (one postMessage no matter how many
	 * publish() calls the loop makes), but the client still pays N
	 * onmessage dispatches. For one-frame-per-subscriber wire batching,
	 * use `publishBatched()` - its declaration-owned block in
	 * `src/index.d.ts` is the canonical contract comparison.
	 *
	 * @param {{ topic: string, event: string, data?: unknown, options?: { relay?: boolean, seq?: boolean | number, compress?: boolean, jitterMs?: number } }[]} messages
	 * @returns {boolean[]} publish result for each message (false = no subscribers)
	 */
	batch(messages, options) {
		const { entries, onCommit } = snapshotBatchEntries(messages, options, assertClusterSequenceAuthority, wsConnections);
		const results = [];
		if (deliveryAuthorization.deciding) {
			const captured = entries.map(({ topic, event, message, options }) => {
				let snap = options;
				if ((snap == null || (snap.seq !== false && snap.seq !== null)) && snap?.epoch == null) {
					snap = { ...(snap || {}), epoch: readPublishEpoch(this, topic, topicEpochValue) };
				}
				return { topic, event, data: message.data, options: snap };
			});
			captureDeferredBodies(captured, ({ topic, event, data }) => envelopePrefix(topic, event) + envelopeData(data));
			const deferredOpts = onCommit === undefined ? undefined : { onCommit };
			deliveryAuthorization.deferOperation(() => builtinBatch.call(platform, captured, deferredOpts));
			return captured.map((message) => app.numSubscribers(message.topic) > 0 || !!(parentPort && message.options?.relay !== false));
		}
		const fanout = deliveryAuthorization.begin();
		try {
			const bodies = fanout ? deferredBodies(messages) : undefined;
			if (bodies) {
				for (let i = 0; i < entries.length; i++) rememberPreparedBody(entries[i].options ??= {}, bodies[i]);
			}
			/** @type {unknown[] | null} */
			let commitErrors = null;
			for (let i = 0; i < entries.length; i++) {
				const { topic, event, message } = entries[i];
				const data = message.data;
				let snap = entries[i].options;
				const perCommit = snap?.onCommit;
				if (onCommit !== undefined || perCommit !== undefined) {
					if (commitErrors === null) commitErrors = [];
					const errs = commitErrors;
					const combined = (commit) => {
						runBatchEntryCommits(
							perCommit,
							onCommit,
							commit,
							onCommit !== undefined ? { index: i, topic, event, data, relayed: commit.relayed, seq: commit.seq } : undefined,
							errs
						);
					};
					if (snap == null) snap = { onCommit: combined };
					else snap.onCommit = combined;
				}
				results.push(builtinPublish.call(platform, topic, event, data, snap));
			}
			throwCommitErrors(commitErrors);
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		return results;
	},

	publishBatched(messages, options) {
		const onCommit = readCommitHook(options, 'publishBatched');
		if (!Array.isArray(messages) || messages.length === 0) return;

		// Opt-in compression for the whole batch (default off). A batched frame
		// mixes event types, so the safe default is uncompressed; pass
		// { compress: true } to deflate. Applied uniformly to the fast (shared
		// frame) AND slow (per-event) paths so the two are consistent. No-op
		// while websocket.compression is off (the default).
		const compressOptIn = !!(options && options.compress === true);

		// Coalesce-by-key dedup runs first. Events that carry a
		// `coalesceKey` collapse so only the latest value per key
		// survives; events without a key pass through unchanged. This
		// is the same latest-value-wins primitive sendCoalesced offers
		// for streaming sends, lifted into the batched path so a single
		// publishBatched call carrying 100 cursor positions for the
		// same user delivers only the latest.
		messages = collapseByCoalesceKey(messages);
		if (messages.length === 0) return;
		// Validate the WHOLE batch before one event can mutate counters or reach a
		// subscriber. A mixed safe/unsafe batch must fail atomically rather than
		// partially publishing its prefix. One read per field, snapshotted: the
		// value judged here is the value the stamp and the relay decision use
		// below, so a stateful accessor cannot pass this atomic pre-pass and
		// then hand the fast path an authoritative number it would relay.
		const msgSeqs = new Array(messages.length);
		const msgEpochs = new Array(messages.length);
		const msgRelays = new Array(messages.length);
		const msgJitters = new Array(messages.length);
		let msgOnCommits = null;
		for (let i = 0; i < messages.length; i++) {
			const o = messages[i].options;
			const seqOption = o != null ? o.seq : undefined;
			const epochOption = resolvePublishEpoch(o != null ? o.epoch : undefined);
			const relayOption = o != null ? o.relay : undefined;
			const perCommit = readCommitHook(o, 'publishBatched');
			msgJitters[i] = o != null ? o.jitterMs : undefined;
			assertClusterSequenceAuthorityValues(seqOption, relayOption);
			assertStampableSeq(seqOption);
			msgSeqs[i] = seqOption;
			msgEpochs[i] = epochOption;
			msgRelays[i] = relayOption;
			if (perCommit !== undefined) {
				if (msgOnCommits === null) msgOnCommits = new Array(messages.length);
				msgOnCommits[i] = perCommit;
			}
		}

		// Pick the fanout strategy before allocating per-event envelopes.
		if (deliveryAuthorization.deciding) {
			const captured = messages.map((message, i) => ({ topic: message.topic, event: message.event, data: message.data,
				options: {
					seq: msgSeqs[i],
					epoch: msgSeqs[i] !== false && msgSeqs[i] !== null ? (msgEpochs[i] ?? readPublishEpoch(this, message.topic, topicEpochValue)) : null,
					relay: msgRelays[i],
					jitterMs: msgJitters[i],
					onCommit: msgOnCommits !== null ? msgOnCommits[i] : undefined
				} }));
			captureDeferredBodies(captured, ({ topic, event, data }) => envelopePrefix(topic, event) + envelopeData(data));
			const deferredOpts = onCommit === undefined ? { compress: compressOptIn } : { compress: compressOptIn, onCommit };
			deliveryAuthorization.deferOperation(() => builtinPublishBatched.call(platform, captured, deferredOpts));
			return;
		}
		const operation = deliveryAuthorization.begin();
		try {
			const firstTopic = messages[0].topic;
			const firstEvent = messages[0].event;
			let allSameTopic = true;
			let allSameEvent = typeof firstEvent === 'string';
			for (let i = 1; i < messages.length; i++) {
				if (messages[i].topic !== firstTopic) { allSameTopic = false; allSameEvent = false; break; }
				if (allSameEvent && messages[i].event !== firstEvent) allSameEvent = false;
			}

			let allSeeAll = true;
			let everyoneCapable = true;
			let anyHoistPeer = false;
			let allHoistPeers = allSameTopic;
			/** @type {Set<string> | null} */
			let batchTopics = null;
			if (!allSameTopic) {
				batchTopics = new Set();
				for (let i = 0; i < messages.length; i++) batchTopics.add(messages[i].topic);
			}
			// O(1) single-topic fast path: when every message targets one topic, no
			// delivery policy is armed, and every connected socket advertises `batch`
			// without a mixed `batch.hoist:1` split, the native
			// `app.publish(topic, batchFrame)` fan-out is guaranteed sound with zero
			// `wsConnections` walk or `ws.getUserData()` reads.
			const connCount = wsConnections.size;
			const hoistPeers = allSameTopic ? capCounts.count(BATCH_HOIST_CAP) : 0;
			const singleTopicO1 = allSameTopic
				&& !deliveryAuthorization.armed
				&& (connCount === 0
					|| (capCounts.count('batch') >= connCount
						&& (hoistPeers === 0 || hoistPeers >= connCount)));
			if (singleTopicO1) {
				anyHoistPeer = connCount > 0 && hoistPeers >= connCount;
				allHoistPeers = true;
			} else {
				for (const ws of batchTopics ? topicSubscribers.any(batchTopics) : topicSubscribers.members(firstTopic)) {
					const ud = ws.getUserData();
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || subs.size === 0) continue;
					let touchesAny = false;
					if (allSameTopic) {
						touchesAny = subs.has(firstTopic);
					} else {
						let touchesAll = true;
						for (const t of /** @type {Set<string>} */ (batchTopics)) {
							if (subs.has(t)) touchesAny = true;
							else touchesAll = false;
						}
						if (touchesAny && !touchesAll) { allSeeAll = false; break; }
					}
					if (!touchesAny) continue;
					const caps = ud[WS_CAPS];
					if (!caps || !caps.has('batch')) { everyoneCapable = false; break; }
					if (allSameTopic) {
						if (caps.has(BATCH_HOIST_CAP)) anyHoistPeer = true;
						else allHoistPeers = false;
					}
				}
			}

			if ((!allSameTopic && !allSeeAll) || !everyoneCapable) {
				if (egressGate.armed && !admitBatchEgress(messages, null)) return;
				const prepared = prepareBatchPublications(messages, (topic, event, data) => envelopePrefix(topic, event) + envelopeData(data), operation);
				/** @type {unknown[] | null} */
				let commitErrors = null;
				for (let i = 0; i < prepared.length; i++) {
					const m = prepared[i];
					const perCommit = msgOnCommits !== null ? msgOnCommits[i] : undefined;
					let entryCommit;
					if (onCommit !== undefined || perCommit !== undefined) {
						if (commitErrors === null) commitErrors = [];
						const errs = commitErrors;
						entryCommit = (commit) => {
							runBatchEntryCommits(
								perCommit,
								onCommit,
								commit,
								onCommit !== undefined ? { index: i, topic: m.topic, event: m.event, data: m.data, relayed: commit.relayed, seq: commit.seq } : undefined,
								errs
							);
						};
					}
					builtinPublish.call(platform, m.topic, m.event, m.data, markAdmitted({
						seq: msgSeqs[i],
						epoch: msgEpochs[i],
						relay: msgRelays[i],
						jitterMs: msgJitters[i],
						compress: compressOptIn,
						onCommit: entryCommit
					}, m.body));
				}
				throwCommitErrors(commitErrors);
				return;
			}

			const recipients = topicSubscribers.count(messages[0].topic);
			const gateArmed = egressGate.armed;
			let egressTenant = null;
			if (gateArmed) {
				if (allSameTopic) {
					egressTenant = resolvePublishTenant(firstTopic);
					if (!admitPublishEgress(firstTopic, egressTenant, messages.length, messages.length * recipients)) return;
				} else if (!admitBatchEgress(messages, recipients)) return;
			}
			const batchBodies = operation ? deferredBodies(messages) : undefined;
			/** @type {Array<{ topic: string, env: string, seq: number | null, epoch: number | null }>} */
			const events = new Array(messages.length);
			for (let i = 0; i < messages.length; i++) {
				const m = messages[i];
				const topic = m.topic;
				events[i] = { topic, env: batchBodies ? batchBodies[i] : envelopePrefix(topic, m.event) + envelopeData(m.data), seq: null, epoch: null };
			}
			for (let i = 0; i < events.length; i++) {
				const entry = events[i];
				counters.publishCountWindow++;
				const seq = stampSeqValue(msgSeqs[i], topicSeqs, entry.topic, seqBound);
				if (seq !== null) {
					if (typeof msgSeqs[i] === 'number' || typeof msgSeqs[i] === 'bigint') recordSeen(maxSeenSeq, entry.topic, seq, seqBound);
					else recordStampedSeen(maxSeenSeq, entry.topic, seq, seqBound);
				}
				const epoch = seq !== null ? (msgEpochs[i] ?? readPublishEpoch(this, entry.topic, topicEpochValue)) : null;
				const body = entry.env;
				const env = completeSerializedEnvelope(body, seq, msgJitters[i], epoch);
				entry.env = env;
				entry.seq = seq;
				entry.epoch = epoch;
				chargePublishEgress(entry.topic,
					gateArmed ? (allSameTopic ? egressTenant : resolvePublishTenant(entry.topic)) : null,
					1, recipients, env.length, chargeableBytes(env, recipients));
			}

			let relayedBatch = false;
			if (parentPort) {
				/** @type {Array<import('./relay.js').RelayBatchedEntry>} */
				const relayed = [];
				for (let i = 0; i < messages.length; i++) {
					if (msgRelays[i] !== false) {
						relayed.push({ topic: events[i].topic, env: events[i].env, seq: events[i].seq, epoch: events[i].epoch });
					}
				}
				if (relayed.length > 0) {
					relayedBatch = relayBatched(relayed, compressOptIn);
				}
			}

			if (resumeBuffers.size > 0) {
				for (let i = 0; i < events.length; i++) captureResumeFrame(events[i].topic, events[i].seq, events[i].env, compressOptIn, events[i].epoch);
			}

			const fanoutTopic = allSameTopic ? firstTopic : messages[0].topic;
			const compressBatch = WS_COMPRESSION_ON && compressOptIn;
			const slice = new Array(events.length);
			for (let i = 0; i < events.length; i++) slice[i] = events[i].env;
			let result = false;
			const mixedHoist = allSameTopic && anyHoistPeer && !allHoistPeers;
			const hoistedEvent = allSameEvent ? firstEvent : null;
			if (mixedHoist) {
				const regular = wrapBatchEnvelopes(slice);
				const hoisted = wrapBatchEnvelopes(slice, firstTopic, hoistedEvent);
				const regularCache = regular.map(() => deliveryAuthorization.cache());
				const hoistedCache = hoisted.map(() => deliveryAuthorization.cache());
				let warnedLarge = false;
				// This path mirrors native app.publish and includes direct
				// ws.subscribe calls outside the logical subscription registry.
				for (const ws of wsConnections) {
					if (isClosePending(ws)) continue;
					let ud;
					try {
						if (!ws.isSubscribed(fanoutTopic)) continue;
						ud = ws.getUserData();
					} catch { continue; }
					const caps = ud[WS_CAPS];
					const wantsHoist = caps?.has(BATCH_HOIST_CAP);
					const frames = wantsHoist ? hoisted : regular;
					const caches = wantsHoist ? hoistedCache : regularCache;
					for (let i = 0; i < frames.length; i++) {
						const frame = frames[i];
						if (frame.length === 0) assert(false, 'envelope.batch-empty', { events: events.length });
						if (!warnedLarge && frame.length > BATCH_FRAME_WARN_BYTES) {
							warnedLarge = true;
							warnLargeBatchFrame(frame.length);
						}
						try {
							const res = deliveryAuthorization.send(ws, frame, false, compressBatch, null, caches[i]);
							if (res !== 2) {
								bumpOutUserData(ud, frame);
								result = true;
							}
						} catch { counters.closedWsAborts++; }
					}
				}
				counters.publishOutcomeHook?.(result);
			} else {
				const frames = wrapBatchEnvelopes(slice, allSameTopic && anyHoistPeer ? firstTopic : null, hoistedEvent);
				let warnedLarge = false;
				for (const frame of frames) {
					if (frame.length === 0) assert(false, 'envelope.batch-empty', { events: events.length });
					if (!warnedLarge && frame.length > BATCH_FRAME_WARN_BYTES) {
						warnedLarge = true;
						warnLargeBatchFrame(frame.length);
					}
					const targets = deliveryAuthorization.armed
						? topicSubscribers.candidates(app, fanoutTopic)
						: wsConnections;
					if (deliveryAuthorization.publish(app, targets, fanoutTopic, frame, false, compressBatch, fanoutTopic, null)) result = true;
				}
				counters.publishOutcomeHook?.(result);
			}

			/** @type {unknown[] | null} */
			let commitErrors = null;
			if (onCommit !== undefined || msgOnCommits !== null) {
				commitErrors = [];
				for (let i = 0; i < events.length; i++) {
					const perCommit = msgOnCommits !== null ? msgOnCommits[i] : undefined;
					if (onCommit === undefined && perCommit === undefined) continue;
					const entryRelayed = relayedBatch && msgRelays[i] !== false;
					const seq = events[i].seq;
					runBatchEntryCommits(
						perCommit,
						onCommit,
						perCommit !== undefined ? { relayed: entryRelayed, seq } : undefined,
						onCommit !== undefined ? { index: i, topic: events[i].topic, event: messages[i].event, data: messages[i].data, relayed: entryRelayed, seq } : undefined,
						commitErrors
					);
				}
			}

			if (wsDebug) {
				console.log('[ws] publishBatched events=%d single-topic=%s fanoutTopicRef=%s delivered=%s',
					events.length, allSameTopic,
					fanoutTopic === null ? 'mixed' : privateValueMetadata(fanoutTopic, 'topic').ref,
					result);
			}
			throwCommitErrors(commitErrors);

		} finally {
			deliveryAuthorization.finish(operation);
		}
	},

	/**
	 * Send a request to a single connection and await its reply.
	 *
	 * The server picks a fresh `ref`, sends `{type:'request', ref, event, data}`,
	 * and the returned Promise resolves with whatever the client's
	 * `onRequest` handler returns (or rejects with the error string the
	 * client sent back if the handler threw). Rejects with `'request timed out'`
	 * after `timeoutMs` (default 5000), and with `'connection closed'`
	 * if the WebSocket closes before a reply arrives - the closed rejection
	 * appends which side of transmission the close landed on (never sent,
	 * send failed, or handed to the transport and unanswered), and only the
	 * last of those needs an idempotent retry.
	 *
	 * Pending requests live in `WS_PENDING_REQUESTS` on `ws.getUserData()`,
	 * so cleanup is automatic on close - no module-level leak risk.
	 */
	request(ws, event, data, options) {
		return requestSocket(ws, event, data, options, null);
	},

	/**
	 * Broadcast a request to EVERY connection subscribed to `topic` on this
	 * instance and collect their replies - the request/reply analog of
	 * `publish`. Each subscriber's client `onRequest` handler runs and its
	 * return value (or error) is gathered. Partial success is the contract: a
	 * subscriber that times out, errors, or whose socket closed lands in the
	 * result array as `{ ok: false, error }` and never fails the whole call.
	 *
	 * Returns one entry per subscribed socket, in iteration order -
	 * `{ ok: true, reply }` or `{ ok: false, error }`. `timeoutMs` (default
	 * 5000) bounds each request; since they run concurrently it is effectively
	 * the whole-fan-out budget.
	 *
	 * Single-instance: walks THIS worker's subscriber set. A topic whose
	 * subscribers span a cluster is handled per-instance (the cross-instance
	 * broadcast is the extensions layer's job) - the same locality
	 * `forEachSubscriber` and the Redis-backed primitives already rely on.
	 *
	 * @param {string} topic
	 * @param {string} event
	 * @param {any} data
	 * @param {{ timeoutMs?: number }} [options]
	 * @returns {Promise<Array<{ ok: true, reply: any } | { ok: false, error: string }>>}
	 */
	requestTopic(topic, event, data, options) {
		const timeoutMs = (options && options.timeoutMs) || 5000;
		const targets = [];
		for (const ws of topicSubscribers.members(topic)) {
			let ud;
			try { ud = ws.getUserData(); } catch { continue; }
			const subs = ud[WS_SUBSCRIPTIONS];
			if (subs && subs.has(topic)) targets.push(ws);
		}
		let requests;
		const fanout = deliveryAuthorization.begin();
		try {
			requests = targets.map((ws) =>
				requestSocket(ws, event, data, { timeoutMs }, topic)
					.then((reply) => ({ ok: true, reply }))
					.catch((err) => ({ ok: false, error: (err && err.message) ? err.message : String(err) })));
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		return Promise.all(requests);
	},

	/**
	 * Live snapshot of worker-local backpressure signals.
	 *
	 * `reason` is one of `'NONE'`, `'PUBLISH_RATE'`, `'SUBSCRIBERS'`,
	 * `'MEMORY'`, `'CAPACITY'`. Precedence is fixed
	 * (MEMORY > CAPACITY > PUBLISH_RATE > SUBSCRIBERS), so a worker under
	 * multiple stresses reports the most urgent one. `'CAPACITY'` appears only
	 * when the protection posture is engaged (`elevated`/`siege`).
	 *
	 * Sampled by a coarse 1 Hz timer. Reading the snapshot is a property
	 * access; no I/O or computation per read. Use `onPressure` for
	 * push-style reaction on transitions.
	 */
	get pressure() {
		return pressureSnapshot;
	},

	/**
	 * Live protection posture: `'normal'`, `'elevated'`, or `'siege'`. Resolves
	 * the operator's `protection` setting against the current pressure; a pinned
	 * value reads back as itself, and an absent setting reads `'normal'`.
	 * Reading is a property access. Governs only NEW-upgrade admission; existing
	 * connections are never affected at any level.
	 */
	get protection() {
		return counters.activePosture !== null ? counters.activePosture.level : 'normal';
	},

	/**
	 * The active metrics registry: either the registry configured via
	 * `websocket.metrics` / `platform.setMetrics()`, or the adapter's lazily
	 * created built-in Prometheus registry. The adapter populates it with
	 * admission/posture instruments; expose its Prometheus-text output from a
	 * scrape route, e.g. `new Response(platform.metrics.serialize())`.
	 */
	get metrics() {
		const active = counters.activeMetricsRegistry ?? metricsRegistry;
		if (active != null) return active;
		if (counters.ensureBuiltInMetrics !== null) return counters.ensureBuiltInMetrics();
		const builtIn = createMetricRegistry({ builtIn: true });
		counters.activeMetricsRegistry = builtIn;
		return builtIn;
	},

	/**
	 * Attach a live metrics registry at runtime (typically inside `init({ platform })`)
	 * so the adapter registers its own instruments - including pre-hook upgrade
	 * refusal counters (`upgrade_rejected_total{reason}`) - directly onto the
	 * application's single shared registry without setting `websocket.metrics` or
	 * bundling a duplicate copy of the metrics module.
	 *
	 * Idempotent when called again with the same registry reference; replaces an
	 * untouched built-in registry; throws if a different configured registry is
	 * already active or if custom metrics were already registered on the built-in
	 * registry.
	 *
	 * @param {any} registry
	 */
	setMetrics(registry) {
		validateMetricsRegistry(registry);
		const current = counters.activeMetricsRegistry ?? metricsRegistry;
		if (current === registry) return;
		if (current != null) {
			if (!isBuiltInMetricsRegistry(current)) {
				throw new Error('Metrics registry is already configured');
			}
			if (hasBuiltInUserMetrics(current)) {
				throw new Error(
					'Cannot replace the built-in metrics registry after metrics were registered on platform.metrics. ' +
					'Call platform.setMetrics(registry) before registering instruments on platform.metrics, or configure websocket.metrics.'
				);
			}
		}
		if (counters.setMetricsHandler !== null) {
			counters.setMetricsHandler(registry);
		}
		counters.activeMetricsRegistry = registry;
	},

	/**
	 * Cluster-wide metrics, merged. `platform.metrics.serialize()` renders only
	 * the worker that happened to serve the scrape - and since every worker
	 * shares one port, that is a different worker each time. This collects all
	 * of them through the primary and combines each metric by its declared law
	 * (counters and per-worker quantities add; process-wide readings and
	 * saturation take the worst; freshness takes the stalest).
	 *
	 * Lazily activates the built-in metrics registry when no custom registry
	 * has been configured, so the returned promise always resolves to a
	 * Prometheus text document. It does NOT need `serialize()` on a custom
	 * registry: the snapshot is built from the values the adapter wrote and any
	 * custom instruments registered on the built-in registry. One collection
	 * runs at a time across the cluster; a caller arriving while one is open
	 * joins it.
	 *
	 * @param {{ timeoutMs?: number }} [options]
	 * @returns {Promise<string>}
	 */
	metricsSnapshot(options) {
		return metricsSnapshot(options);
	},

	/**
	 * Register a callback fired on each pressure-state transition (when
	 * `reason` changes between samples). Fired at most once per sample
	 * tick. Returns an unsubscribe function.
	 *
	 * Callbacks are invoked synchronously inside the sampler. A throwing
	 * listener does not break the sampler or other listeners; the error
	 * is logged and the next listener still runs.
	 */
	onPressure(cb) {
		pressureListeners.add(cb);
		return () => pressureListeners.delete(cb);
	},

	/**
	 * Register a callback fired once per sample window with the list of
	 * topics whose publish rate has crossed `topicPublishRatePerSec` or
	 * `topicPublishBytesPerSec` for that window. Each entry is
	 * `{ topic, messagesPerSec, bytesPerSec }`. Use this to log,
	 * page on-call, or apply a per-topic backpressure response.
	 *
	 * Registering at least one callback suppresses the default
	 * throttled `console.warn` output - the user owns the surface.
	 * Returns an unsubscribe function.
	 *
	 * @param {(events: TopicPublishRate[]) => void} cb
	 */
	onPublishRate(cb) {
		publishRateListeners.add(cb);
		return () => publishRateListeners.delete(cb);
	},

	/**
	 * Get a scoped helper for a topic - less repetition when publishing
	 * multiple events to the same topic.
	 */
	topic(name) {
		if (!_topicHelperCache) _topicHelperCache = createTopicHelperCache(platform.publish);
		return _topicHelperCache(name);
	},

	/**
	 * Current generation of a topic's seq space. The value a reconnecting
	 * client presents on resume is compared against this to decide whether
	 * its old per-topic offset is still valid (gap-fill) or points into a
	 * seq space that has since reset (cold-rehydrate).
	 *
	 * In a single worker the seq counters live in process memory and all
	 * reset together on a restart, so every topic normally shares the one
	 * per-process generation. A topic whose relayed history this worker
	 * PROVED it lost carries a minted per-topic override instead (the relay
	 * gap drain installs it - worker-local, because only this worker's own
	 * answer is one a pre-loss offset can still match), so such an offset
	 * mismatches here and cold-rehydrates rather than gap-filling from
	 * beyond frames its holder never received. A backend with its own
	 * per-topic seq authority (a shared store) overrides this with a
	 * per-topic value of the same shape.
	 *
	 * @param {string} topic
	 * @returns {number}
	 */
	topicEpoch(topic) {
		return topicEpochValue(topic);
	},

	/**
	 * Mint this topic a fresh seq-space generation on THIS worker, so every
	 * offset a client recorded under the previous epoch mismatches at its
	 * next resume and cold-rehydrates instead of gap-filling. The escape
	 * hatch for changing a topic's seq AUTHORITY: the explicit lane is
	 * single-authority per topic, and moving a topic between authorities -
	 * counter to external allocator, one partition to another, a reset
	 * store - leaves client offsets pointing into a seq space that no longer
	 * continues them. Worker-local by the same design as the relay-loss mint
	 * this machinery serves: call it on each worker where the authority
	 * change lands (app code runs on every worker), and the equality-only
	 * epoch repudiates old offsets everywhere identically. The subscribe ack
	 * and every resume compare pick the new value up through the one read
	 * authority `topicEpoch` wraps.
	 *
	 * @param {string} topic
	 * @returns {number} the minted epoch, as topicEpoch(topic) now answers
	 */
	bumpTopicEpoch: mintTopicEpoch,

	// Clock and RNG exposed through the same injectable runtime module the
	// adapter itself reads, so plugins and app code share one swappable source
	// a controlled harness can seed. Plain references to the imported helpers;
	// per-connection/request platform clones inherit them via the prototype.
	now: now,
	monotonic: monotonicNow,
	random: {
		float: randomFloat,
		u32: randomU32,
		uuid: randomUuid,
		bytes: randomBytes
	},
	// Causal stamp for events that must order consistently across workers
	// (or across a coarse / briefly-backward wall clock). Reads the injectable
	// runtime clock for its wall component and keeps it non-decreasing with a
	// logical tiebreaker. Only called when an event needs a stamp, so the
	// per-publish hot path stays untouched.
	hlc: readHlc
};

// Captured at platform construction so internal delegation, deferred replay,
// relay, and deliverReceived invoke the built-in methods directly, never a
// caller-installed external-bus wrapper on `platform` (which would otherwise
// double-intercept batch/slow-path/deferred calls, loop back onto the bus, or
// receive private RELAY_RECEIVE / BATCH_PREPARED symbols).
const builtinPublish = platform.publish;
const builtinPublishWire = platform.publishWire;
const builtinPublishWireBatch = platform.publishWireBatch;
const builtinBatch = platform.batch;
const builtinPublishBatched = platform.publishBatched;
const builtinDeliverReceived = platform.deliverReceived;
const builtinDeliverReceivedBatch = platform.deliverReceivedBatch;

/** @type {any[]} */
const gameJsonTargets = [];
/** @type {any[]} */
const gameJsonSubs = [];
let gameWalkBusy = false;

// A queued game drains here after its public call captured the bytes.
function publishGameToRoom(senderWs, topic, event, data, id, captured) {
	// Egress: the sender is subscribed to its own room in the ordinary case
	// and is excluded from the walk, so it is not a recipient. The game lane
	// is the one publish with a socket in hand - its tenant is the SENDER's
	// frozen attribution, never the topic resolver: the client relaying
	// through this lane is the party whose budget the fan-out spends.
	let recipients = 0;
	let egressTenant = null;
	const gateArmed = egressGate.armed;
	if (gateArmed) {
		recipients = topicSubscribers.count(topic);
		if (excludedRecipient(senderWs, topic)) recipients--;
		if (egressGate.account !== null && egressGate.account.tenantEnabled) {
			let att = null;
			try { att = senderWs.getUserData()[WS_ATTRIBUTION] ?? null; } catch { att = null; }
			egressTenant = att !== null && typeof att.tenantId === 'string' ? att.tenantId : null;
		}
		// A refusal delivers nothing and stamps nothing; { seq: null,
		// delivered: 0 } is this lane's refusal shape.
		if (!admitPublishEgress(topic, egressTenant, 1, recipients)) return { seq: null, delivered: 0 };
	}
	// Serialized before the stamp: a value with no JSON form must not
	// consume this room's seq. When any socket on this worker negotiated
	// `game.fanout:1`, one pass checks whether this room needs compact encoding
	// before the stamp: if a compact recipient exists, stop early, encode once,
	// and deliver in a direct live walk; if none exists, reuse the collected
	// JSON targets so a JSON-only room never walks the membership twice.
	const authSnap = captured === null ? deliveryAuthorization.snapshot(data) : null;
	const prepared = captured ?? prepareGamePublish(envelopePrefix(topic, event), event, data, id, false);
	const members = topicSubscribers.members(topic);
	const indexedMembers = Array.isArray(members);
	if (!gateArmed) {
		if (indexedMembers) {
			const len = members.length;
			if (len === 0) recipients = 0;
			else if (len === 1) recipients = members[0] === senderWs ? 0 : 1;
			else if (len === 2) recipients = (members[0] === senderWs || members[1] === senderWs) ? 1 : 2;
			else recipients = len - (excludedRecipient(senderWs, topic) ? 1 : 0);
		} else {
			recipients = topicSubscribers.count(topic);
			if (excludedRecipient(senderWs, topic)) recipients--;
		}
	}
	/** @type {Uint8Array | null} */
	let sharedPayload = prepared.payload;
	/** @type {any[] | null} */
	let jsonTargets = null;
	/** @type {any[] | null} */
	let jsonSubs = null;
	let jsonTargetCount = 0;
	let usedScratch = false;
	try {
		if (captured === null && capCounts.has(GAME_FANOUT_CAP)) {
			if (gameFanoutSockets.size > 0 && gameFanoutSockets.size <= (recipients >> 1)) {
				if (hasGameFanoutRecipient(gameFanoutSockets, senderWs, topic, wireStatePoisoned)) {
					sharedPayload = encodeGameCompact(event, data, id);
				}
			} else {
				let hasCompact = false;
				const useScratch = !gameWalkBusy && !deliveryAuthorization.armed;
				const targets = useScratch ? gameJsonTargets : [];
				const targetSubs = useScratch ? gameJsonSubs : [];
				if (useScratch) {
					gameWalkBusy = true;
					usedScratch = true;
				}
				for (const ws of members) {
					if (ws === senderWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					const caps = ud[WS_CAPS];
					if (caps && caps.has(GAME_FANOUT_CAP) && !wireStatePoisoned(ud, GAME_FANOUT_CAP) && !gameRoomUsesJson(ud, topic)) {
						hasCompact = true;
						break;
					}
					targets[jsonTargetCount] = ws;
					targetSubs[jsonTargetCount] = subs;
					jsonTargetCount++;
				}
				if (hasCompact) {
					for (let i = 0; i < jsonTargetCount; i++) { targets[i] = null; targetSubs[i] = null; }
					if (usedScratch) {
						if (gameJsonTargets.length > 4096) { gameJsonTargets.length = 0; gameJsonSubs.length = 0; }
						gameWalkBusy = false;
						usedScratch = false;
					}
					jsonTargetCount = 0;
					sharedPayload = encodeGameCompact(event, data, id);
				} else {
					jsonTargets = targets;
					jsonSubs = targetSubs;
				}
			}
		}
		counters.publishCountWindow++;
		const seq = stampSeqValue(undefined, topicSeqs, topic, seqBound);
		if (seq !== null) recordStampedSeen(maxSeenSeq, topic, seq, seqBound);
		const epoch = seq !== null ? (captured?.epoch ?? readPublishEpoch(platform, topic, topicEpochValue)) : null;
		const envelope = finishGameEnvelope(prepared.body, seq, prepared.idTail, epoch);
		fatal(envelope.length > 0, 'envelope.empty', null);
		// The one egress charge for this logical publish. Compact-binary
		// recipients are charged the envelope size too: the binary form is
		// per-capability and assembled before the stamp only when a peer negotiated it.
		chargePublishEgress(topic, egressTenant, 1, recipients, envelope.length, chargeableBytes(envelope, recipients));
		if (resumeBuffers.size > 0) captureResumeFrame(topic, seq, envelope, false, epoch, senderWs);

		const seqOnWire = seq == null ? 0 : seq;
		/** @type {Map<number, Uint8Array> | null} */
		let sharedFrameById = null;
		let firstFrameId = -1;
		let firstFrame = null;
		let delivered = 0;
		const envelopeCache = deliveryAuthorization.cache(envelope, topic, event, authSnap);
		const fanout = deliveryAuthorization.begin();
		try {
			if (jsonTargets !== null) {
				for (let i = 0; i < jsonTargetCount; i++) {
					const ws = jsonTargets[i];
					const subs = jsonSubs[i];
					jsonTargets[i] = null;
					jsonSubs[i] = null;
					if (!wsConnections.has(ws) || !subs.has(topic)) continue;
					try {
						const result = deliveryAuthorization.send(ws, envelope, false, false, null, envelopeCache);
						if (result !== 2) { bumpOut(ws, envelope); delivered++; }
					}
					catch { counters.closedWsAborts++; }
				}
			} else if (sharedPayload === null && indexedMembers && !deliveryAuthorization.armed) {
				for (let i = 0, len = members.length; i < len; i++) {
					const ws = members[i];
					if (ws === senderWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					try {
						const result = deliveryAuthorization.armed
							? deliveryAuthorization.send(ws, envelope, false, false, null, envelopeCache)
							: ws.send(envelope, false, false);
						if (result !== 2) { bumpOutUserData(ud, envelope); delivered++; }
					}
					catch { counters.closedWsAborts++; }
				}
			} else if (sharedPayload === null) {
				for (const ws of members) {
					if (ws === senderWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					try { const result = deliveryAuthorization.send(ws, envelope, false, false, null, envelopeCache); if (result !== 2) { bumpOutUserData(ud, envelope); delivered++; } }
					catch { counters.closedWsAborts++; }
				}
			} else {
				for (const ws of members) {
					if (ws === senderWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					const caps = ud[WS_CAPS];
					if (caps && caps.has(GAME_FANOUT_CAP) && !wireStatePoisoned(ud, GAME_FANOUT_CAP) && !gameRoomUsesJson(ud, topic)) {
						const wid = ensureWireId(ws, ud, topic);
						if (wid === -1) {
							markGameRoomJson(ud, topic, seqOnWire);
							try { const result = deliveryAuthorization.send(ws, envelope, false, false, null, envelopeCache); if (result !== 2) { bumpOutUserData(ud, envelope); delivered++; } }
							catch { counters.closedWsAborts++; }
							continue;
						}
						let frame;
						if (firstFrame === null) {
							firstFrameId = wid;
							firstFrame = epoch !== null
								? buildBinaryGenerationFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, epoch, sharedPayload)
								: buildBinaryFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, sharedPayload);
							frame = firstFrame;
						} else if (wid === firstFrameId) frame = firstFrame;
						else {
							sharedFrameById ??= new Map();
							frame = sharedFrameById.get(wid);
							if (!frame) {
								frame = epoch !== null
									? buildBinaryGenerationFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, epoch, sharedPayload)
									: buildBinaryFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, sharedPayload);
								sharedFrameById.set(wid, frame);
							}
						}
						const receipt = deliveryAuthorization.armed ? gameDeliveryReceipt(ud, topic, seqOnWire, envelope) : null;
						try {
							const result = deliveryAuthorization.send(ws, frame, true, false, topic, null, receipt);
							if (result === 2) markGameRoomJson(ud, topic, seqOnWire);
							else { bumpOutUserData(ud, frame); delivered++; }
						}
						catch { counters.closedWsAborts++; }
						continue;
					}
					try { const result = deliveryAuthorization.send(ws, envelope, false, false, null, envelopeCache); if (result !== 2) { bumpOutUserData(ud, envelope); delivered++; } }
					catch { counters.closedWsAborts++; }
				}
			}
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		return { seq, delivered };
	} finally {
		if (usedScratch) {
			for (let i = 0; i < jsonTargetCount; i++) { gameJsonTargets[i] = null; gameJsonSubs[i] = null; }
			if (gameJsonTargets.length > 4096) { gameJsonTargets.length = 0; gameJsonSubs.length = 0; }
			gameWalkBusy = false;
		}
	}
}

/**
 * Codec-aware relay re-encode. A sibling worker relayed a wire publish, carrying
 * the codec's `capability` and `{ event, data }` alongside the JSON envelope. When
 * this worker has the codec registered AND a local connection advertises the
 * capability, re-encode binary locally by re-entering publishWire with the
 * relay-receive token and the origin's seq (no re-stamp; the token also
 * suppresses the re-relay loop) and the origin's compress
 * intent (re-gated by this worker's own compressor). publishWire then fans binary
 * out to this worker's capable subscribers (per-connection for a stateful codec,
 * once for a stateless one) and the JSON envelope to the rest.
 *
 * Returns false - the caller (relayPublish) then takes the single `app.publish`
 * JSON fan-out - when no codec is registered for the capability or no local
 * connection advertises it. The no-local-subscriber worker thus stays on the
 * cheaper envelope path (today's behavior) instead of entering the per-subscriber
 * walk just to hand everyone JSON.
 *
 * @param {string} topic
 * @param {string} event
 * @param {any} data
 * @param {string} capability
 * @param {number | null} seq - The origin worker's stamped per-topic seq, carried verbatim.
 * @param {boolean} [compress] - The origin's compress intent (re-gated locally).
 * @returns {boolean}
 */
export function relayPublishWire(topic, event, data, capability, seq, compress, epoch = null) {
	const codec = getWireCodec(capability);
	if (!codec) return false;
	if (!capCounts.has(capability)) return false;
	builtinPublishWire.call(platform, topic, event, data, codec, { compress, epoch }, RELAY_RECEIVE, seq);
	return true;
}

advertiseReplayAuthority(platform);
