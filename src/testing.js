import { registerAdmissionMetrics, createMetricRegistry, isBuiltInMetricsRegistry, hasBuiltInUserMetrics, withAdapterMetricsRegistration, readBuiltInCustomSamples, replayBuiltInAdapterMetrics } from './runtime/utils/metrics.js';
import { reportShutdownHookError, reportSubscribeHookError, reportSubscribeBatchHookError, reportSubscribeBatchResultError, reportResumeHookError, reportResumeHookReadError } from './runtime/utils/hook-failure-diagnostic.js';
import { reportRecoverHookError } from './runtime/utils/recover-hook-diagnostic.js';
import { requestSendFailureDetail } from './runtime/utils/request-outcome.js';
import { responseConnectionHeaders, responseContentLength, isResponseHopHeader, responseHeaderBytes } from './runtime/utils/response-headers.js';
import { createDeliveryAuthorization, DEFAULT_DELIVERY_PENDING_BYTES } from './runtime/utils/delivery-authorization.js';
import { isSet, isUint8Array, isNativeError } from 'node:util/types';
import { activeTraceContext, trace } from './runtime/tracing.js';
import { createUnaccountedSubscriptionRegistry, confirmServerGrant, recheckWireSubscriptions, addLogicalSubscription, addWireSubscription, removeLogicalSubscription, accountClosedLogicalSubscriptions } from './runtime/utils/ws-symbols.js';
import { hasSendMethod, checkSendFilter, snapshotBatchEntries, snapshotBatchOptions } from './runtime/utils/publish-options.js';
import { captureDeferredBodies, deferredBodies, prepareBatchPublications, completeSerializedEnvelope, finishGameEnvelope, envelopeData, createHlc } from './runtime/utils/epoch.js';
import { now, monotonicNow, wallEpoch, setTimer, clearTimer, setImmediateTimer, microtask, randomFloat, randomU32, randomUuid, randomBytes } from './runtime/runtime.js';
import { assertMountPath, assertDistinctMounts } from './runtime/utils/mount-path.js';
import { parseCookies } from './runtime/cookies.js';
import { collectRequestHeaders, framingRefusal, isFramingHeader } from './runtime/utils/request-headers.js';
import { stampSeq, stampSeqValue, resolveEntrySeq, readCommitHook, readBatchCommitHook, runBatchEntryCommits, throwCommitErrors, reportBatchCommits, settleBatchCommits, resolveSendSeq, resolveReceivedSeq, assertStampableSeq, throwInvalidSeq, processEpoch, topicEpochValue, mintTopicEpoch, overrideTopicEpoch, completeEnvelope, wrapBatchEnvelope, wrapBatchEnvelopes, collapseByCoalesceKey, CoalescedQueue, drainCoalesced, drainCoalescedEntry, supersededCoalesced, esc, isValidWireTopic, createScopedTopic, createTopicHelperCache, resolveRequestId, createChaosState, createUpgradeAdmission, negotiateRejection, buildAccessibleCapacityRefusalPage, isCursorLaneUpgrade, resolveWaitingRoom, createWaitingRoomRequest, sendWaitingRoomPage, jitterRetryAfter, REFUSAL_RETRY_AFTER_SECONDS, createPollCounter, containMetricInstrument, mirrorRegistry, beginMetricRegistration, createMetricMirror, detachPluginMetricMirror, readMetricMirror, validateMetricsRegistry, createPreAttachCounter, applyCapacityReason, NO_SAMPLER_PUBLISH_RATE, createPosture, recordAdmissionRefusal, readAssertionCounts, assert, fatal, WS_SUBSCRIPTIONS, WS_PUBLISH_GRANT, WS_COALESCED, WS_SESSION_ID, WS_PENDING_REQUESTS, WS_PENDING_RESUMES, WS_STATS, WS_PLATFORM, WS_REQUEST_ID_KEY, CARRY_REQUEST_ID, WS_CONNECTION_PERMIT, WS_CAPS, WS_ATTRIBUTION, WS_TOPIC_IDS, WS_WIRE_STATE, WS_LEASE, WS_SHARED_COHORTS, WS_ANNOUNCED_SHARED_IDS, WS_CONTROL_BUDGET, declareConnectionSlots, copyUpgradeUserData, MAX_SUBSCRIPTIONS_PER_CONNECTION, MAX_PENDING_SUBSCRIBES_PER_CONNECTION, MAX_PENDING_RESUMES_PER_CONNECTION, MAX_PENDING_REQUESTS_PER_CONNECTION, MAX_COALESCED_KEYS_PER_CONNECTION, TOPIC_SEQS_WARN_THRESHOLD, PUBLISH_WARN_DEDUP_MAX } from './runtime/utils.js';
import { createSeqBound } from './runtime/utils/seq-bound.js';
import { createByteBudget, controlFrameBytes, MAX_CONTROL_EGRESS_BYTES, CONTROL_EGRESS_WINDOW_MS, CONTROL_FLOOD_CLOSE_CODE } from './runtime/utils/byte-budget.js';
import { mergeSamples } from './runtime/utils/metrics-merge.js';
import { buildBinaryFrame, buildBinaryGenerationFrame, allocWireId, retireWireId, wireIdAnnounce, createCapCounts, createLeaseState, leaseGrantFrame, leaseReportedSaturation, controlFrameTooLargeFrame, isControlFramePrefix, DEFAULT_GRANT, WIRE_CLOCK_SYNC_TAG, buildClockSyncPong, parseClockSyncPing, HELLO_OK_CAP, WIRE_ID_BATCH_CAP, BATCH_HOIST_CAP, WIRE_NO_SEQ_CAP, MAX_ANNOUNCED_WIRE_IDS, WIRE_ID_BATCH_CHUNK_SIZE, helloOkFrame, evictUnsubscribedTopicWireIds } from './runtime/wire.js';
import { WIRE_REVISION, incompatibleHello } from './runtime/utils/wire-revision.js';
import { KNOWN_CAPABILITIES, filterHelloCaps, allowHelloFrame } from './runtime/utils/hello-caps.js';
import { clonePlatform } from './runtime/utils/platform-clone.js';
import { isReplayGenerationEpoch, readPublishEpoch, resolvePublishEpoch, resolveSendEpoch } from './runtime/replay-generation.js';
import { WS_REPLAY_AUTHORITY, replayAuthority, advertiseReplayAuthority, releaseAdvertisedReplayAuthority } from './runtime/utils/epoch.js';
import { createSharedWireIdTable, createSharedTopicsFullReporter, sharedTopicAvailable, MAX_SHARED_TOPICS } from './runtime/handler/shared-wire-id.js';
import { registerSharedCodecPrefixes, matchSharedTopicPrefix } from './runtime/handler/state.js';
import { trackHttp, onHttpAborted, FORBIDDEN_METHODS, send400, send405, endText, endBodyless, sendHandshakeRefusal, assertResponseStatus, refuseRequest, scanFraming, sendFramingRefusal } from './runtime/handler/http-helpers.js';
import { readResponseBytes, discardResponseBody } from './runtime/handler/response-body.js';
import { upgradeRefusalResponse, readUpgradeRefusal, writeUpgradeRefusal, discardUpgradeRefusal } from './runtime/handler/upgrade-refusal.js';
import { webSocketHandshakeRefusal, isWebSocketUpgradeAttempt, readUwsHandshake } from './runtime/utils/ws-handshake.js';
import { invalidRequestTarget, invalidHost } from './runtime/utils/request-target.js';
import { canonicalizeAddress } from './runtime/utils/address.js';
import { versionByte } from './runtime/utils/codec-version.js';
import { deliverStatefulWireBatch, deliverStatelessWireFanout, encodeStatelessWirePayload, statefulEnvelopeLength, statefulEnvelopeReader, statefulWireData } from './runtime/handler/wire-fanout.js';
import { isUpgradeResponse, snapshotUpgradeHeaders, warnSetCookieOnUpgradeOnce } from './runtime/utils/upgrade-headers.js';
import { carriesPreParsedEnvelope, deniesWireSystemTopicSubscribe, deniesWireSubscribePreHook, deniesWireSubscribeLanding, wantsRecover, recoverIsRevoked, deniesRefLessRecover, deniesRefLessRecoverBatch, recoverRequiresRefFrame, canSubscribeImmediately, exceedsSubscriptionCap, exceedsPendingSubscribeCap, exceedsPendingResumeCap, deniesUngrantedObserve } from './runtime/utils/subscribe-policy.js';
import { noticeOpenSubscribe } from './runtime/utils/open-subscribe-notice.js';
import { beginPendingSubscribe, pendingSubscribeTotal, settlePendingSubscribe, settleHeldSubscribe, membershipUnconfirmed, heldLandingWouldAck, heldSubscribeIsAuthorized, settleDeniedSubscribe, unwindRevokedMembership, tombstonePendingSubscribe, isPendingSubscribeCancelled, releaseDerivedSubscriptions, hasAnyPrefixSubscribeGate, hasMatchingPrefixSubscribeGate, runPrefixSubscribeGate, isAuthorizationHook, requiresObserverMembership, isSubscriptionSettled, isSettledSubscriptionRegistry, WS_REVOKED_UNSUBSCRIBE, WS_COHORT_JOIN, WS_COHORT_LEAVE, WS_SYNC_TOPIC_EPOCH, WS_RELEASE_MEMBERSHIP } from './runtime/utils/ws-symbols.js';
import { dispatchIngressFrame, bindIngress, ingressOkFrame, ingressBoundFrame, ingressRefusedFrame, WIRE_INGRESS_CAP } from './runtime/handler/ingress.js';
import { LIVENESS_CAP, LIVENESS_FRAME, isLivenessProbe } from './runtime/handler/liveness.js';
import { registerGameIngress, relayClientGame, GAME_FANOUT_CAP, GAME_FANOUT_SCHEMA_VERSION, gameRoomUsesJson, markGameRoomJson, gameAnnouncementReceipt, gameDeliveryReceipt, hasGameFanoutRecipient, encodeGameCompact, prepareGamePublish } from './runtime/handler/game-ingress.js';
import { WS_CURSOR_MOVE_DISPATCH, dispatchCursorMoveToMessageHook, registerCursorMoveIngress } from './runtime/handler/cursor-ingress.js';
import { containMessageWorkFailure, createMessageAdmission, messageOverloadedFrame, runAdmittedMessageHook, runAdmittedMessageWork } from './runtime/utils/message-admission.js';
import { runUnsubscribeHook } from './runtime/utils/unsubscribe-hook.js';
import { authorizeResumeTopics, replayDeniedFrame, resumedFrame, takeDeferredRecover, takeDeferredRecovers, returnDeferredRecover } from './runtime/utils/resume-authorization.js';
import { createOpenContext, getMountedMessageHook, runOpenHook, runDrainHook, runCloseHook } from './runtime/utils/hook-boundary.js';
import { guardSocketTopics, subscribeToCohort } from './runtime/utils/subscription-topics.js';
import { flushWireRetirements, retirementsFull, sendWireRetirement } from './runtime/utils/wire-retirement.js';
import { DEFAULT_CLOSE_DRAIN_TIMEOUT_MS, guardCloseFrames, endWithCloseGuard, closeFrameReason, isClosePending, flushPendingClose, clearPendingClose, getCloseDeadlineIntent, isDeferredRecoveryClose } from './runtime/utils/close-frame.js';
import { LEAVE_CLOSE_CODE } from './runtime/utils/close-contract.js';
import { createConnectionPermitCarrier } from './runtime/utils/connection-permit.js';
import { installAttribution, createAttributionFailureReporter } from './runtime/utils/attribution.js';
import { normalizeEgressOptions, createEgressAccount, excludedRecipient, binaryFrameChargeBytes, envelopeWireBytes, markAdmitted, rememberPreparedBody, preparedBatchBody, admittedByBatch } from './runtime/utils/egress-account.js';
import { readTestServerOptions, testServerListenError, warnUnknownTestServerOptions } from './internal/test-server-options.js';
import { privateValueMetadata } from './runtime/utils/observability-privacy.js';
import {
	assertWireSubscribeAuthorization,
	assertProtectiveNumber,
	assertSharedOptionValues,
	DEFAULT_MAX_PAYLOAD_LENGTH,
	MAX_TIMER_INTERVAL_MS
} from './config-guards.js';
import { assertBatchSequenceAuthority, assertBatchEntrySequenceAuthority, assertClusterSequenceAuthorityValues } from './runtime/handler/cluster-sequence-policy.js';

// The relay receive half's token, mirroring handler/platform.js: module-private,
// never exported, never a property key, and compared by identity.
const RELAY_RECEIVE_T = Symbol('adapter-uws.relay-receive');
// The stateless publishWireBatch lane's prepared-entry token, as production.
const BATCH_PREPARED_T = Symbol('adapter-uws.batch-prepared');
import { runtimeVersionInfo } from './runtime/version-info.js';
import { ADAPTER_ERROR_IDS, REQUEST_CLOSED_DETAIL, adapterConsoleLine, adapterErrorMessage } from './runtime/error-registry.js';
import { emitOperationalEvent, formatDiagnostic, diagnosticError } from './runtime/diagnostic.js';
import { createRelayCodecReporter } from './runtime/utils/relay-codec-report.js';
import { createDivergenceDiagnosticStore } from './runtime/divergence-diagnostics.js';

/**
 * The production runtime refuses a request whose Transfer-Encoding names
 * anything but chunked, in front of every route, and ends the connection with
 * the 400. This harness answers the same way on the routes it mirrors, because
 * an app that verifies its own handling against this server must not be shown
 * a request the real one would never have delivered.
 *
 * One lookup, the same one production can afford; the doors here that build a
 * whole header set ask the whole rule of it, as they do there.
 *
 * @param {(res: any, req: any) => void} handler
 */
const checkHttpFraming = (handler) => (res, req) => {
	if (framingRefusal(req.getHeader('transfer-encoding') || undefined, undefined) !== null) {
		sendFramingRefusal(res, req.getMethod() === 'head');
		return;
	}
	// And the target, as production reads it on every route.
	if (invalidRequestTarget(req.getUrl(), req.getQuery())) {
		const headOnly = req.getMethod() === 'head';
		refuseRequest(res, req, (close) => send400(res, headOnly, close));
		return;
	}
	handler(res, req);
};

// Curated re-exports for downstream test code (extensions, app-side
// integration tests, custom transport bridges that need to assert on
// the wire shape). Five wire-protocol helpers, three behavior helpers,
// and all nine userData slot constants. Production-internal helpers
// (mime lookup, byte parsing, sampler internals, etc.) deliberately
// stay unexported so the surface stays semver-stable for tests without
// blocking future refactors of the production hot paths.
export {
	esc,
	completeEnvelope,
	wrapBatchEnvelope,
	isValidWireTopic,
	createScopedTopic,
	collapseByCoalesceKey,
	resolveRequestId,
	createChaosState,
	WS_SUBSCRIPTIONS,
	WS_COALESCED,
	WS_SESSION_ID,
	WS_PENDING_REQUESTS,
	WS_STATS,
	WS_PLATFORM,
	WS_CAPS,
	WS_ATTRIBUTION,
	WS_REQUEST_ID_KEY
};

/**
 * Build a JSON envelope string matching the production wire format.
 * @param {string} topic
 * @param {string} event
 * @param {unknown} [data]
 * @param {number | null} [seq]
 * @returns {string}
 */
function envelope(topic, event, data, seq) {
	return completeSerializedEnvelope(envelopeBody(topic, event, data), seq);
}

/** @param {string} topic @param {string} event @param {unknown} data */
function envelopeBody(topic, event, data) {
	return envelopePrefixT(topic, event) + envelopeData(data);
}

/** @param {string} topic @param {string} event */
function envelopePrefixT(topic, event) {
	return '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
}

/**
 * Pure O(1) stateful wire pre-filter helper (mirrors runtime/handler/platform.js).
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
 * Batch counterpart to {@link codecDeclinesWire} (mirrors runtime/handler/platform.js).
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

/** Default shutdown budget in seconds, the same value the server entry defaults to. */
const DEFAULT_SHUTDOWN_TIMEOUT_S = 30;

// Outbound text lanes through the delivery boundary (see gateSendT).
const OUTBOUND_APPLICATION = 0;
const OUTBOUND_CONTROL = 1;
const OUTBOUND_REPLACEABLE = 2;

/**
 * The shutdown budget `close()` gives the app's `shutdown` hook, in ms.
 *
 * Read from `SHUTDOWN_TIMEOUT` at every call rather than once at import, so a
 * test can set the budget it wants to exercise immediately before closing.
 * `0` is the no-budget spelling, exactly as it is in production: nothing aborts
 * and the hook is awaited for as long as it takes. A value the runtime itself
 * would reject (not a number, or negative) falls back to the default rather than
 * silently disarming the budget.
 *
 * @returns {number} milliseconds, or 0 for no budget
 */
function shutdownBudgetMs() {
	const raw = process.env.SHUTDOWN_TIMEOUT;
	if (raw === undefined || raw === '') return DEFAULT_SHUTDOWN_TIMEOUT_S * 1000;
	const seconds = Number.parseInt(raw, 10);
	if (!Number.isFinite(seconds) || seconds < 0) return DEFAULT_SHUTDOWN_TIMEOUT_S * 1000;
	return seconds * 1000;
}

/**
 * A promise that settles when `signal` aborts, and never when there is none.
 *
 * The never-settling half is deliberate: it is one side of a `Promise.race`, so
 * "no budget" has to mean "this side never wins" rather than "this side wins
 * immediately".
 *
 * @param {AbortSignal | null} signal
 * @returns {Promise<void>}
 */
function whenAbortedT(signal) {
	if (!signal) return new Promise(() => {});
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		signal.addEventListener('abort', () => resolve(), { once: true });
	});
}

/**
 * `false` disables the liveness route, and `null` and `''` read the same
 * way, as the adapter reads them.
 * @param {unknown} value
 */
function probeMounted(value) {
	return value !== false && value !== null && value !== '';
}

/**
 * Refuse the mounts the adapter build refuses: a path no client can request
 * as spelled, or two mounts claiming the same requests.
 *
 * @param {unknown} wsPath
 * @param {unknown} adminPath
 * @param {unknown} healthCheckPath
 * @param {unknown} readinessCheckPath
 * @param {any} upgradeAdmission
 * @param {any} options
 * @param {string[]} warnings
 */
function assertTestServerMounts(wsPath, adminPath, healthCheckPath, readinessCheckPath, upgradeAdmission, options, warnings) {
	const wsOption = 'the createTestServer option wsPath';
	assertMountPath(wsOption, wsPath, TypeError);
	/** @type {Array<[string, string]>} */
	const exact = [];
	for (const [option, value] of [['healthCheckPath', healthCheckPath], ['readinessCheckPath', readinessCheckPath]]) {
		if (option === 'healthCheckPath' ? !probeMounted(value) : option === 'readinessCheckPath' && value === false) continue;
		assertMountPath('the createTestServer option ' + option, value, TypeError);
		exact.push(['the createTestServer option ' + option, /** @type {string} */ (value)]);
	}
	const room = upgradeAdmission?.waitingRoom;
	if (upgradeAdmission && (upgradeAdmission.maxConcurrent > 0 || upgradeAdmission.maxConnections > 0 || upgradeAdmission.perTickBudget > 0) && room !== false) {
		const cfg = room && typeof room === 'object' ? room : {};
		for (const [key, fallback] of [['path', '/__waiting-room'], ['admitCheckPath', '/__admit-check']]) {
			const option = 'the createTestServer option upgradeAdmission.waitingRoom.' + key;
			const value = cfg[key] ?? fallback;
			assertMountPath(option, value, TypeError);
			exact.push([option, value]);
		}
	}
	if (adminPath !== false) assertMountPath('the createTestServer option adminPath', adminPath, TypeError, { prefix: true });
	/** @type {Array<[string, string]>} */
	const prefixes = adminPath !== false ? [['the createTestServer option adminPath', /** @type {string} */ (adminPath)]] : [];
	assertDistinctMounts([[wsOption, /** @type {string} */ (wsPath)], ...exact], prefixes, TypeError);

	// A forwarded production path is checked against its own auth route,
	// probes and admin prefix. Only wsPath is mounted by this server.
	if (options.path != null || options.authPath != null) {
		const path = options.path ?? '/ws';
		const auth = options.authPath ?? '/__ws/auth';
		const pathOption = 'the createTestServer option path';
		const authOption = 'the createTestServer option authPath';
		try {
			assertMountPath(pathOption, path, TypeError);
			assertMountPath(authOption, auth, TypeError);
			assertDistinctMounts([[pathOption, path], [authOption, auth], ...exact], prefixes, TypeError);
		} catch (error) {
			warnings.push(error.message);
		}
	}
}

/**
 * Create a lightweight test server backed by a real uWebSockets.js instance.
 *
 * Starts on a random port and provides a Platform-compatible API for
 * publishing, sending, and asserting on WebSocket behavior.
 *
 * @param {import('./testing.js').TestServerOptions} [input]
 * @returns {Promise<import('./testing.js').TestServer>}
 */
export async function createTestServer(input = {}) {
	const { options, warnings, port, host, handler, primaryInit, init, egressTenantOf } = readTestServerOptions(input);
	// A permissive test double for a restrictive production deployment creates a
	// false-green authorization test. Apply the same value guard as the adapter
	// and Vite surfaces before the option is normalized with `=== true`.
	assertWireSubscribeAuthorization(
		options,
		'authorizeWireSubscribe',
		'the createTestServer option authorizeWireSubscribe'
	);
	// Same judgment of the shared option values as the adapter build and the
	// dev plugin: a misspelled `protection` pin below would otherwise build
	// the machine UNPINNED, so a test written against a pinned 'siege' would
	// quietly run against 'auto' resolution - and a value the build refuses
	// on an option this harness does not honor must still refuse here, so a
	// test suite can never certify a config the production build rejects.
	assertSharedOptionValues(options, (key) => `the createTestServer option ${key}`);
	const maxBackpressure = options.maxBackpressure ?? DEFAULT_DELIVERY_PENDING_BYTES;
	const closeOnBackpressureLimit = options.closeOnBackpressureLimit === true;
	const closeDrainTimeoutMs = options.closeDrainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_TIMEOUT_MS;
	// A connection whose delivery policy held frames resumes its coalesced keys
	// once they have all reached the transport, as in production. The bound and
	// overflow rule mirror production's defaults (maxBackpressure 1 MiB, no close).
	const deliveryAuthorization = createDeliveryAuthorization({
		maxPendingBytes: maxBackpressure,
		closeOnOverflow: closeOnBackpressureLimit,
		onIdle: (ws) => {
			flushWireRetirements(ws, sendControlStatusT);
			flushCoalescedForT(ws);
		}
	});
	const closeGuardConfigT = Object.freeze({
		maxBackpressure,
		closeDrainTimeoutMs,
		isRecoveryClose: (ws) => deliveryAuthorization.isRecoveryClose(ws),
		onDeferClose: (ws) => deliveryAuthorization.cancelPending(ws)
	});
	const divergenceDiagnosticsT = createDivergenceDiagnosticStore();
	const { wsPath = '/ws', upgradeAdmission, messageAdmission: messageAdmissionOptions, protection, metrics, adminPath = '/__realtime', readinessCheckPath = '/readyz', healthCheckPath = '/healthz' } = options;
	assertTestServerMounts(wsPath, adminPath, healthCheckPath, readinessCheckPath, upgradeAdmission, options, warnings);
	const http = { inflightRequests: 0 };
	const guardFramingMirror = (handler) => trackHttp(http, checkHttpFraming(handler));
	// Read with `??`, not as a destructuring default. Every other surface folds
	// `null` into the default - assertProtectiveNumber returns early for it as an
	// absent value, and the adapter and Vite both use `??`. A destructuring
	// default replaces only `undefined`, so this surface alone reported `null`
	// from platform.maxPayloadLength and handed `null` to the receiver.
	const maxPayloadLength = options.maxPayloadLength ?? DEFAULT_MAX_PAYLOAD_LENGTH;
	// One constant drives BOTH the enforced uWS receiver cap and the reported
	// platform.maxPayloadLength. The harness once enforced 64 KiB while
	// reporting 1 MiB - the exact report-versus-enforce split the production
	// and Vite surfaces were fixed for, certified by its own tests. Chunking
	// code sized off the report must survive against the real socket.
	// The receiver stores its limit as a signed 32-bit integer, so a value
	// above it (or a fractional one) is silently truncated by the native
	// layer while the reported number keeps the caller's figure - the same
	// report-versus-enforce split in the other direction. One guard, shared
	// with the production and Vite surfaces, so the bound cannot drift.
	assertProtectiveNumber(options, 'maxPayloadLength', 'the createTestServer option maxPayloadLength', {
		allowZero: false,
		ceiling: 0x7fffffff,
		zeroMeans:
			'the receiver reads a zero maximum payload as a refusal of all traffic, not as a ' +
			'disabled limit. Raise the limit instead.'
	});
	// Validated via assertSharedOptionValues above before native route registration.
	const idleTimeout = options.idleTimeout ?? 120;
	// Mirrors websocket.maxTopicSeqEntries: the ceiling on this harness's
	// per-topic seq registry, defaulting to the same cardinality warn
	// threshold as production. Zero stays legal - it genuinely disables the
	// bound (the pre-existing unbounded behavior) rather than inverting it.
	const maxTopicSeqEntries = options.maxTopicSeqEntries ?? TOPIC_SEQS_WARN_THRESHOLD;
	assertProtectiveNumber(options, 'maxTopicSeqEntries', 'the createTestServer option maxTopicSeqEntries');

	// Lifecycle state, mirroring the production state machine
	// (runtime/handler/lifecycle.js) rather than a boolean: `starting` while the
	// socket is bound but the app's `init` has not committed, `ready` once it
	// has, `draining` from the start of the returned `close()`, `closed` once the
	// listen socket is gone. Readiness is 200 in exactly one of them and answers
	// 503 with the state's NAME in the other three - a two-valued flag reported
	// `draining` to an operator whose instance was still booting, which during a
	// rolling deploy reads as a stuck or reversed rollout.
	//
	// A test can drive it directly with `platform.__setDraining(true)` to assert
	// the route without tearing the server down.
	/** @type {'starting' | 'ready' | 'draining' | 'closed'} */
	let lifecycleT = 'starting';
	// Mirror production: block client-initiated subscribes to `__`-prefixed
	// system topics by default. A registered plugin namespace may reach its hook,
	// but landing still requires tracked membership. Tests that intentionally
	// exercise arbitrary system channels can opt in broadly with
	// `allowSystemTopicSubscribe: true`.
	const ALLOW_SYSTEM_TOPIC_SUBSCRIBE_T = options.allowSystemTopicSubscribe === true;
	// Mirror production: wire topics default to printable ASCII only.
	const ALLOW_NON_ASCII_TOPICS_T = options.allowNonAsciiTopics === true;
	// Mirror production wire-subscribe authorization. `let` so the platform
	// method `authorizeWireSubscribe()` can arm it at runtime, exactly like the
	// framework does in production. Seeded from the config option for the
	// static-config path.
	let SUBSCRIBE_AUTHZ_T = options.authorizeWireSubscribe === true || options.authorizeWireSubscribe === 'strict';
	let SUBSCRIBE_AUTHZ_STRICT_T = options.authorizeWireSubscribe === 'strict';
	// A plugin's side-effect hook does not count as the app taking over the topic
	// decision, matching production - otherwise exporting presence's subscribe
	// hook disarms the grant gate. See WS_HOOK_SIDE_EFFECT_ONLY.
	const hasUserSubscribeHookT = () =>
		isAuthorizationHook(handler.subscribe) || isAuthorizationHook(handler.subscribeBatch);

	// Same wiring shape as the production handler: a per-instance
	// admission state instantiated once, consulted at the top of the
	// upgrade hook (`tryAcquire` -> 503), and paced via `admit()` around
	// the actual `res.upgrade()` call. The pacing queue is finite even when
	// perTickBudget is the only enabled admission control.
	const admission = createUpgradeAdmission(upgradeAdmission);
	const connectionPermitCarrier = createConnectionPermitCarrier();
	/** @type {{ requestId: string, permit: boolean } | null} */
	let pendingUpgradeCarry = null;
	/** @type {WeakMap<object, { requestId: string, permit: boolean }>} */
	const deferredUpgradeCarry = new WeakMap();
	const FAILED_OPEN_CLOSE_ATTEMPTS = 3;
	const failedOpenCloseRetryMs = Math.min(closeDrainTimeoutMs, Math.floor(MAX_TIMER_INTERVAL_MS / (FAILED_OPEN_CLOSE_ATTEMPTS + 1)));
	const failedOpenConnections = new WeakSet();
	/** @type {Map<object, { attempts: number, retryReady: boolean, deferred: boolean, retryTimer: any, expiryTimer: any }>} */
	const failedOpenTeardown = new Map();
	const reportAttributionFailureT = createAttributionFailureReporter({ monotonicNow });
	function releaseFailedOpenTeardown(ws, state = failedOpenTeardown.get(ws)) {
		if (state === undefined || failedOpenTeardown.get(ws) !== state) return;
		if (state.retryTimer !== null) clearTimer(state.retryTimer);
		if (state.expiryTimer !== null) clearTimer(state.expiryTimer);
		failedOpenTeardown.delete(ws);
	}
	function trackFailedOpenTeardown(ws, deferred = false) {
		const existing = failedOpenTeardown.get(ws);
		if (existing !== undefined) return existing;
		/** @type {{ attempts: number, retryReady: boolean, deferred: boolean, retryTimer: any, expiryTimer: any }} */
		const state = {
			attempts: 0,
			retryReady: true,
			deferred,
			retryTimer: null,
			expiryTimer: null
		};
		failedOpenTeardown.set(ws, state);
		state.expiryTimer = setTimer(
			() => releaseFailedOpenTeardown(ws, state),
			failedOpenCloseRetryMs * (FAILED_OPEN_CLOSE_ATTEMPTS + 1)
		);
		return state;
	}
	function scheduleFailedOpenCloseRetry(ws, state, automatic, retryOnThrow = false) {
		if (failedOpenTeardown.get(ws) !== state) return;
		if (state.attempts >= FAILED_OPEN_CLOSE_ATTEMPTS) {
			releaseFailedOpenTeardown(ws, state);
			return;
		}
		state.retryReady = false;
		if (state.retryTimer !== null) clearTimer(state.retryTimer);
		state.retryTimer = setTimer(() => {
			state.retryTimer = null;
			if (failedOpenTeardown.get(ws) !== state) return;
			if (automatic) attemptFailedOpenClose(ws, state, retryOnThrow);
			else state.retryReady = true;
		}, failedOpenCloseRetryMs);
	}
	function attemptFailedOpenClose(ws, state, retryOnThrow) {
		if (failedOpenTeardown.get(ws) !== state) return;
		if (state.attempts >= FAILED_OPEN_CLOSE_ATTEMPTS) {
			releaseFailedOpenTeardown(ws, state);
			return;
		}
		state.attempts++;
		state.retryReady = false;
		if (state.retryTimer !== null) {
			clearTimer(state.retryTimer);
			state.retryTimer = null;
		}
		clearPendingClose(ws);
		try {
			Object.getPrototypeOf(ws).close.call(ws);
		} catch {
			scheduleFailedOpenCloseRetry(ws, state, retryOnThrow);
			return;
		}
		releaseFailedOpenTeardown(ws, state);
	}
	// A native open with admission enabled already owns its upgrade permit.
	// Early setup may fail before its private marker can be read or restored.
	function failOpen(ws, err, requestId, releasePermit) {
		failedOpenConnections.add(ws);
		wsConnections.delete(ws);
		if (releasePermit) {
			admission.releaseConnection();
			gConnectionHeadroomT?.set(admission.connectionHeadroom);
		}
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.websocket-open',
			event: 'runtime.websocket-open.failed',
			severity: 'error',
			dataClass: 'application',
			message: 'Connection setup failed after the upgrade completed.',
			attributes: { requestId, error: diagnosticError(err) }
		});
		// The instance also carries application data. Dispatch through the trusted
		// guard directly rather than invoking an application-shadowed ws.end. State
		// exists before dispatch because native end can report close and then throw.
		const state = trackFailedOpenTeardown(ws);
		try {
			endWithCloseGuard(ws, 1011, 'Connection setup failed');
			if (failedOpenTeardown.get(ws) !== state) return;
			if (isClosePending(ws)) state.deferred = true;
			else releaseFailedOpenTeardown(ws, state);
		} catch {
			if (failedOpenTeardown.get(ws) !== state) return;
			clearPendingClose(ws);
			scheduleFailedOpenCloseRetry(ws, state, true, true);
		}
	}
	function closeFailedOpenConnections(attempted) {
		for (const [ws, state] of [...failedOpenTeardown]) {
			if (attempted.has(ws)) continue;
			if (state.attempts === 0 && state.deferred && state.retryReady && !isClosePending(ws)) {
				state.deferred = false;
				scheduleFailedOpenCloseRetry(ws, state, false);
			}
			if (!state.retryReady) continue;
			attempted.add(ws);
			attemptFailedOpenClose(ws, state, false);
		}
	}
	const ADMISSION_PER_TICK_BUDGET = upgradeAdmission?.perTickBudget || 0;
	const messageAdmission = createMessageAdmission(messageAdmissionOptions);
	// Publish-egress ledger and ceilings, mirroring the production wiring: the
	// section rides `options.egress` (already judged by the shared guard
	// above), the tenant resolver is the handler module's `egressTenantOf`
	// export, and a defined non-function export refuses at create exactly as
	// production refuses at startup. Per server, so test servers stay
	// isolated. The live totals below are cumulative (this harness runs no
	// pressure sampler), exposed through the fabricated pressure snapshot.
	const egressLiveT = { deliveries: 0, bytes: 0, refusedTopic: 0, refusedTenant: 0 };
	/** @type {Map<string, number>} */
	const egressWarnAtT = new Map();
	/** Per-scope throttle for the eviction line, mirroring production's table. @type {Map<string, number>} */
	const egressEvictWarnAtT = new Map();
	const egressAccountT = createEgressAccount({
		options: normalizeEgressOptions(options.egress),
		tenantOf: egressTenantOf ?? null,
		clock: monotonicNow,
		onEvicted: (scope) => {
			mEgressEvictedT?.inc({ scope });
			// Same pairing as production: the counter is the measure, the
			// throttled line is what a reader gets without a scrape.
			const t = monotonicNow();
			if (t - (egressEvictWarnAtT.get(scope) || 0) < 60_000) return;
			egressEvictWarnAtT.set(scope, t);
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.egress',
				event: 'egress.window-evicted',
				severity: 'warn',
				dataClass: 'pseudonymous',
				message: 'The egress ledger dropped a usage window that was still counting, so that key is unmetered for the rest of it.',
				attributes: { scope, help: 'https://svti.me/egress' }
			});
		},
		onRefused: (scope, topic, dimension, limit) => {
			if (scope === 'tenant') egressLiveT.refusedTenant++;
			else egressLiveT.refusedTopic++;
			mEgressRefusedT?.inc({ scope });
			// One line per (scope, topic) per minute, the production throttle.
			const key = scope + '\0' + (topic === null ? '' : topic);
			const t = now();
			if (t - (egressWarnAtT.get(key) || 0) < 60_000) return;
			// FIFO-bounded like production's table: a refusal key per topic
			// would otherwise grow without limit under high cardinality.
			if (egressWarnAtT.size >= PUBLISH_WARN_DEDUP_MAX && !egressWarnAtT.has(key)) {
				const oldest = egressWarnAtT.keys().next().value;
				if (oldest !== undefined) egressWarnAtT.delete(oldest);
			}
			egressWarnAtT.set(key, t);
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.egress',
				event: 'egress.publish-refused',
				severity: 'warn',
				dataClass: 'pseudonymous',
				message: 'A publish crossed a configured egress ceiling and was refused.',
				attributes: {
					scope,
					dimension,
					limit,
					topic: topic === null ? null : privateValueMetadata(topic, 'topic'),
					help: 'https://svti.me/egress'
				}
			});
		},
		onResolverInvalid: (raw) => {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.egress',
				event: 'egress.tenant-resolver-invalid',
				severity: 'error',
				dataClass: 'pseudonymous',
				message: 'The egress tenant resolver returned an unusable id; publishes are charged unattributed.',
				attributes: { valueType: raw === null ? 'null' : typeof raw, help: 'https://svti.me/egress' }
			});
		}
	});
	/**
	 * The one charge point for this harness's fan-out mirrors: live totals plus
	 * the ceiling account, the same law production's chargePublishEgress
	 * applies (this harness keeps no runaway-publisher stats).
	 * @param {string | null} topic
	 * @param {string | null} tenantId
	 * @param {number} messages
	 * @param {number} deliveries
	 * @param {number} wireBytes
	 */
	const chargeEgressT = (topic, tenantId, messages, deliveries, wireBytes) => {
		egressLiveT.deliveries += deliveries;
		egressLiveT.bytes += wireBytes;
		if (egressAccountT.enabled) egressAccountT.charge(topic, tenantId, messages, deliveries, wireBytes);
	};
	/** Resolve the tenant a server-side publish is charged to, or null. */
	const egressTenantForT = (topic) =>
		egressAccountT.tenantEnabled ? egressAccountT.resolveTenant(topic) : null;
	/**
	 * Wire bytes for `recipients` copies of one envelope, measured exactly
	 * only while a BYTES ceiling is armed - the same cost rule the production
	 * surface applies, so the harness cannot report a unit production would
	 * not. See `envelopeWireBytes`.
	 *
	 * @param {string} envelope
	 * @param {number} recipients
	 * @returns {number}
	 */
	const chargeableBytes = (envelope, recipients) =>
		envelopeWireBytes(envelope, recipients, egressAccountT.bytesEnabled);
	/**
	 * The whole-batch egress decision, mirroring the production helper of the
	 * same shape: every topic admits its own share, every tenant admits ONCE
	 * against the pooled weight of the topics it owns here, and one refusal
	 * refuses the whole batch. `sharedRecipients` is the count every entry
	 * shares on the all-see-all path; null reads each topic's own count.
	 *
	 * @param {Array<{ topic: string }>} messages
	 * @param {number | null} sharedRecipients
	 * @returns {boolean}
	 */
	const admitBatchEgressT = (messages, sharedRecipients) => {
		/** @type {Map<string, number>} */
		const perTopic = new Map();
		for (let i = 0; i < messages.length; i++) {
			perTopic.set(messages[i].topic, (perTopic.get(messages[i].topic) || 0) + 1);
		}
		/** @type {Map<string, { m: number, d: number, topic: string }> | null} */
		const perTenant = egressAccountT.tenantEnabled ? new Map() : null;
		for (const [t, c] of perTopic) {
			const recipients = sharedRecipients === null ? app.numSubscribers(t) : sharedRecipients;
			const deliveries = c * recipients;
			if (!egressAccountT.admitTopic(t, c, deliveries)) return false;
			if (perTenant === null) continue;
			const ten = egressTenantForT(t);
			if (ten === null) continue;
			const agg = perTenant.get(ten);
			if (agg === undefined) perTenant.set(ten, { m: c, d: deliveries, topic: t });
			else { agg.m += c; agg.d += deliveries; }
		}
		if (perTenant !== null) {
			for (const [ten, agg] of perTenant) {
				if (!egressAccountT.admitTenant(ten, agg.topic, agg.m, agg.d)) return false;
			}
		}
		return true;
	};
	const rejectApplicationMessageT = (ws, rejection) => {
		mMessageAdmissionRejectedT?.inc({ reason: rejection.reason, scope: rejection.scope });
		sendControlT(ws, messageOverloadedFrame(rejection));
	};
	const runIngressApplicationWorkT = (ws, context) =>
		dispatchIngressFrame(ws, ws.getUserData(), context.data, context.platform, sendControlT);
	const runGameApplicationWorkT = (ws, context) => {
		const msg = context.msg;
		const gud = ws.getUserData();
		const grantTopic = gud[WS_PUBLISH_GRANT];
		// The test server is one process, so the lane is always cluster-safe here.
		return relayClientGame(ws, context.platform, true, grantTopic, msg, sendControlT);
	};

	// Content-negotiated rejection for over-capacity upgrades. Mirrors the
	// production handler exactly: resolved once (or null when off); null keeps
	// today's bare 503. On by default whenever the gate can reject.
	const WAITING_ROOM = resolveWaitingRoom(upgradeAdmission);

	// Admission counters, mirroring the production handler at the upgrade
	// branches this harness mirrors (same names, same reasons). Queue gauges are
	// event-driven here; the other sampled gauges and per-IP/origin reasons are
	// production-only because the harness runs no pressure sampler or limiters.
	// Every instrument is created through the MIRROR, not the supplied
	// registry directly - the same thing the production handler does. Supports
	// both upfront `createTestServer({ metrics })` and runtime attachment via
	// `platform.setMetrics(registry)` (including replaying pre-attach counters).
	const metricMirrorT = createMetricMirror();
	let activeMetricsT = null;
	let builtInMetricsT = null;
	const preAttachUpgradeAdmittedT = createPreAttachCounter();
	const preAttachUpgradeRejectedT = createPreAttachCounter();
	const preAttachUpgradeDeferredRejectedT = createPreAttachCounter();
	const preAttachMessageAdmissionRejectedT = createPreAttachCounter();
	const preAttachEgressRefusedT = createPreAttachCounter();
	const preAttachEgressEvictedT = createPreAttachCounter();

	let mUpgradeAdmittedT = metrics == null ? preAttachUpgradeAdmittedT : undefined;
	let mUpgradeRejectedT = metrics == null ? preAttachUpgradeRejectedT : undefined;
	let mUpgradeDeferredRejectedT = metrics == null ? preAttachUpgradeDeferredRejectedT : undefined;
	let mMessageAdmissionRejectedT = metrics == null ? preAttachMessageAdmissionRejectedT : undefined;
	let mEgressRefusedT = metrics == null ? preAttachEgressRefusedT : undefined;
	let mEgressEvictedT = metrics == null ? preAttachEgressEvictedT : undefined;
	let gConnectionHeadroomT;
	let gUpgradeDeferredDepthT;
	let gUpgradeDeferredOldestAgeT;

	function bindMetricsT(registry) {
		const prevActive = activeMetricsT;
		let attachAdmissionMetrics;
		let METRICS_T = null;
		const prev = {
			mUpgradeAdmittedT,
			mUpgradeRejectedT,
			mUpgradeDeferredRejectedT,
			mMessageAdmissionRejectedT,
			mEgressRefusedT,
			mEgressEvictedT,
			gConnectionHeadroomT,
			gUpgradeDeferredDepthT,
			gUpgradeDeferredOldestAgeT
		};
		const mirrorTx = beginMetricRegistration(registry, metricMirrorT);
		try {
			METRICS_T = mirrorRegistry(registry, false, metricMirrorT);
			if (METRICS_T == null) {
				mirrorTx.rollback();
				return;
			}
			withAdapterMetricsRegistration(registry, () => {
				mUpgradeAdmittedT = containMetricInstrument(METRICS_T?.counter('upgrade_admitted_total', 'WebSocket upgrades accepted'));
				attachAdmissionMetrics = registerAdmissionMetrics(METRICS_T, admission);
				mUpgradeRejectedT = containMetricInstrument(METRICS_T?.counter('upgrade_rejected_total', 'WebSocket upgrades rejected before open', ['reason']));
				mUpgradeDeferredRejectedT = containMetricInstrument(METRICS_T?.counter(
					'upgrade_deferred_rejected_total',
					'Upgrade callbacks shed because the bounded deferral queue was full'
				));
				mMessageAdmissionRejectedT = containMetricInstrument(METRICS_T?.counter(
					'ws_message_admission_rejected_total',
					'Application WebSocket messages shed by established-message admission',
					['reason', 'scope']
				));
				mEgressRefusedT = containMetricInstrument(METRICS_T?.counter(
					'egress_refused_total',
					'Publishes refused by a configured egress ceiling; nothing was delivered or relayed for them',
					['scope']
				));
				mEgressEvictedT = containMetricInstrument(METRICS_T?.counter(
					'egress_window_evicted_total',
					'Live usage windows evicted at the ledger cap; each one stops enforcing its ceiling for the rest of its window',
					['scope']
				));
				gConnectionHeadroomT = admission.maxConnections > 0
					? containMetricInstrument(METRICS_T?.gauge(
						'ws_connection_headroom',
						'Remaining reserved-or-live WebSocket connection permits'
					))
					: undefined;
				gUpgradeDeferredDepthT = containMetricInstrument(METRICS_T?.gauge(
					'upgrade_deferred_depth', 'Upgrade callbacks waiting in the bounded pacing queue'
				));
				gUpgradeDeferredOldestAgeT = containMetricInstrument(METRICS_T?.gauge(
					'upgrade_deferred_oldest_age_seconds',
					'Age of the oldest callback in the bounded upgrade pacing queue'
				));
			});
		} catch (err) {
			mUpgradeAdmittedT = prev.mUpgradeAdmittedT;
			mUpgradeRejectedT = prev.mUpgradeRejectedT;
			mUpgradeDeferredRejectedT = prev.mUpgradeDeferredRejectedT;
			mMessageAdmissionRejectedT = prev.mMessageAdmissionRejectedT;
			mEgressRefusedT = prev.mEgressRefusedT;
			mEgressEvictedT = prev.mEgressEvictedT;
			gConnectionHeadroomT = prev.gConnectionHeadroomT;
			gUpgradeDeferredDepthT = prev.gUpgradeDeferredDepthT;
			gUpgradeDeferredOldestAgeT = prev.gUpgradeDeferredOldestAgeT;
			mirrorTx.rollback();
			throw err;
		}
		mirrorTx.commit();
		preAttachUpgradeAdmittedT.flush(mUpgradeAdmittedT);
		preAttachUpgradeRejectedT.flush(mUpgradeRejectedT);
		preAttachUpgradeDeferredRejectedT.flush(mUpgradeDeferredRejectedT);
		preAttachMessageAdmissionRejectedT.flush(mMessageAdmissionRejectedT);
		preAttachEgressRefusedT.flush(mEgressRefusedT);
		preAttachEgressEvictedT.flush(mEgressEvictedT);
		const replacingBuiltIn = prevActive != null && isBuiltInMetricsRegistry(prevActive) && prevActive !== registry;
		if (replacingBuiltIn) {
			replayBuiltInAdapterMetrics(prevActive, METRICS_T, registry);
		}
		attachAdmissionMetrics(replacingBuiltIn);
		gConnectionHeadroomT?.set(admission.connectionHeadroom);
		if (gUpgradeDeferredDepthT !== undefined || gUpgradeDeferredOldestAgeT !== undefined) {
			admission.setDeferredObserver((depth, oldestAgeMs) => {
				gUpgradeDeferredDepthT?.set(depth);
				gUpgradeDeferredOldestAgeT?.set(oldestAgeMs / 1000);
			});
		}
		activeMetricsT = registry;
	}

	function ensureBuiltInMetricsT() {
		if (activeMetricsT != null) return activeMetricsT;
		if (lifecycleT === 'closed') {
			return builtInMetricsT ?? (builtInMetricsT = createMetricRegistry({ builtIn: true }));
		}
		const reg = createMetricRegistry({ builtIn: true });
		builtInMetricsT = reg;
		bindMetricsT(reg);
		return activeMetricsT ?? reg;
	}

	// Graduated protection posture, mirroring the production handler. Absent or
	// `'normal'` leaves the posture inert so the reject path, pressure reason,
	// and poll response stay byte-identical to a server that never sets it.
	// `'auto'` resolves from pressure; `'elevated'`/`'siege'` pin the level.
	const PROTECTION_T = protection || 'normal';
	const activePostureT = (PROTECTION_T === 'normal' || PROTECTION_T === 'auto')
		? (PROTECTION_T === 'auto'
			? createPosture({
				admission,
				getThresholds: () => ({ memoryHeapUsedRatio: 0.85, sampleIntervalMs: 1000 })
			})
			: null)
		: createPosture({
			admission,
			getThresholds: () => ({ memoryHeapUsedRatio: 0.85, sampleIntervalMs: 1000 }),
			pin: PROTECTION_T
		});
	// Test-only override: `platform.__setProtection(level)` moves the live level
	// on a running server (the mutation path; `get protection()` stays
	// read-only). Takes precedence over the posture's own level so a test can
	// drive a transition under an already-open connection. `null` clears it.
	/** @type {'normal' | 'elevated' | 'siege' | null} */
	let forcedLevelT = null;
	const postureLevelT = () => {
		if (forcedLevelT !== null) return forcedLevelT;
		return activePostureT !== null ? activePostureT.level : 'normal';
	};

	/** @param {unknown} ref @returns {ref is number | string} */
	function hasRefT(ref) { return typeof ref === 'number' || typeof ref === 'string'; }
	/** @param {any} ws @param {string} topic @param {string} [wireTopic] @param {true} [authorizationOnly] @returns {Promise<string | null>} */
	async function runSubscribeHookT(ws, topic, wireTopic = topic, authorizationOnly) {
		if (!handler.subscribe) return null;
		try {
			const result = await handler.subscribe(ws, topic, { platform: ws.getUserData()[WS_PLATFORM], wireTopic, authorizationOnly });
			if (result === false) return 'FORBIDDEN';
			if (typeof result === 'string') return result;
			return null;
		} catch (err) {
			reportSubscribeHookError(err);
			return 'INTERNAL_ERROR';
		}
	}
	/** @param {any} ws @param {string[]} topics @param {string[]} [wireTopics] @param {true} [authorizationOnly] @returns {Promise<Record<string, string> | null>} */
	async function runSubscribeBatchHookT(ws, topics, wireTopics, authorizationOnly) {
		if (!handler.subscribeBatch) return null;
		let result;
		try {
			result = await handler.subscribeBatch(ws, topics, { platform: ws.getUserData()[WS_PLATFORM], wireTopics, authorizationOnly });
		} catch (err) {
			reportSubscribeBatchHookError(err);
			/** @type {Record<string, string>} */
			const failed = Object.create(null);
			for (let i = 0; i < topics.length; i++) failed[topics[i]] = 'INTERNAL_ERROR';
			return failed;
		}
		// Null-prototype for the same reason as production: an empty `{}` reads back
		// every Object.prototype member name as truthy, so a topic named `toString`
		// or `constructor` would be DENIED here while production allows it, and a
		// `__proto__` key would reach the inherited setter and store nothing.
		/** @type {Record<string, string>} */
		const denials = Object.create(null);
		if (!result || typeof result !== 'object') return denials;
		// Reading the hook RESULT can throw - a getter, a Proxy, a lazy row -
		// and this sits between the pending-subscribe begin and settle. An escape
		// would leak the pending entry forever, so every later unsubscribe on that
		// topic would falsely report cancelling an in-flight grant and the map would
		// grow unbounded. Fail closed on the whole batch instead.
		try {
			for (const [topic, val] of Object.entries(result)) {
				if (val === false) denials[topic] = 'FORBIDDEN';
				else if (typeof val === 'string') denials[topic] = val;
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
	/** @param {any} ws @param {string} topic @param {'wire' | 'wire-batch' | 'platform' | 'check' | 'observer'} [lane] @returns {Promise<string | null>} */
	async function runUserSubscribeGateT(ws, topic, lane = 'wire') {
		let hookTopic = topic;
		if (hasMatchingPrefixSubscribeGate(topic)) {
			const allowNonAscii = lane === 'platform' || lane === 'check' ? true : ALLOW_NON_ASCII_TOPICS_T;
			const prefixResult = await runPrefixSubscribeGate(ws, topic, lane, reportSubscribeHookError, allowNonAscii);
			if (prefixResult.denial !== null) return prefixResult.denial;
			if (isSubscriptionSettled(ws)) return 'FORBIDDEN';
			hookTopic = prefixResult.topic;
		}
		const authorizationOnly = lane === 'observer' ? true : undefined;
		const batchDenials = await runSubscribeBatchHookT(ws, [hookTopic], hookTopic === topic ? undefined : [topic], authorizationOnly);
		if (batchDenials !== null) {
			return batchDenials[hookTopic] ?? null;
		}
		return await runSubscribeHookT(ws, hookTopic, topic, authorizationOnly);
	}
	const CONTROL_DELIVERED_T = 0;
	const CONTROL_REFUSED_T = 1;
	const CONTROL_GONE_T = 2;

	/**
	 * Classify a budgeted control send into production's delivered / refused /
	 * gone outcomes so batch ack/denial loops stop as soon as the connection
	 * closes or blows its control budget, without dropping backpressure-refused
	 * sends on a still-open socket.
	 * @param {any} ws
	 * @param {string} payload
	 * @param {any} [receipt]
	 * @returns {0 | 1 | 2}
	 */
	function sendControlStatusT(ws, payload, receipt = null) {
		const abortsBefore = closedWsAbortsT;
		const result = sendControlT(ws, payload, receipt);
		if (result !== 2) return CONTROL_DELIVERED_T;
		if (closedWsAbortsT !== abortsBefore || !wsConnections.has(ws) || isClosePending(ws)) return CONTROL_GONE_T;
		try {
			if (ws.getUserData()[WS_CONTROL_BUDGET] === null) return CONTROL_GONE_T;
		} catch {
			return CONTROL_GONE_T;
		}
		return CONTROL_REFUSED_T;
	}

	/** @param {any} ws @param {string} topic @param {number | string | null} ref */
	function sendSubscribedT(ws, topic, ref) {
		if (ref === null) return CONTROL_DELIVERED_T;
		// Mirror the production handler: carry the topic's current generation
		// on the ack, read from the per-connection platform's topicEpoch so a
		// test that overrides it (modeling a per-topic store authority) is
		// exercised. Single worker returns the one process-generation value.
		// A throw in the topicEpoch delegate falls back to PROCESS_EPOCH and
		// still sends the ack; it is not a closed-socket abort.
		let epoch = processEpoch();
		try {
			const p = ws.getUserData()[WS_PLATFORM];
			if (p && typeof p.topicEpoch === 'function') epoch = p.topicEpoch(topic);
		} catch { epoch = processEpoch(); }
		const payload = JSON.stringify({ type: 'subscribed', topic, ref, epoch });
		return sendControlStatusT(ws, payload);
	}
	/** @param {any} ws @param {unknown} topic @param {number | string | null} ref @param {string} reason */
	function sendDeniedT(ws, topic, ref, reason) {
		if (ref === null) return CONTROL_DELIVERED_T;
		const wireTopic = typeof topic === 'string' ? topic : '';
		const payload = JSON.stringify({ type: 'subscribe-denied', topic: wireTopic, ref, reason });
		return sendControlStatusT(ws, payload);
	}

	warnUnknownTestServerOptions(options, handler, warnings);

	// The simulator injects an in-memory app + a uWS helper bundle via the
	// internal __app / __uws options so the same dispatch runs over the virtual
	// clock. The default path constructs a real uWebSockets.js server exactly as
	// before, so existing createTestServer callers are unaffected.
	const uWS = options.__uws || (await import('./internal/native.js')).default;

	const app = options.__app || uWS.App();

	// Register the client-relay (`game` lane) binary twin (ingress kind `game:1`),
	// matching production. Idempotent + per-server so it survives a test that
	// clears the global ingress registry (_resetIngressRegistry).
	registerGameIngress();
	registerCursorMoveIngress();

	// Sim-only relay observer. The multi-worker simulator injects this to capture
	// each originating publish (its already-built envelope + stamped seq) for the
	// cross-worker relay model, exactly where production's handler.js hands the
	// envelope to batchRelay. Null on every normal createTestServer path, so the
	// default dispatch pays nothing.
	const onPublishT = typeof options.__onPublish === 'function' ? options.__onPublish : null;

	/** @type {Set<import('uWebSockets.js').WebSocket<any>>} */
	const wsConnections = new Set();
	// Client sockets registered via track(): close() terminates and JOINS
	// them before the listen socket goes away, so no client-side dial or
	// close handshake outlives this server into the next test's listen.
	const trackedClients = new Set();

	/** @type {Map<string, number>} */
	const topicSeqs = new Map();
	// The production seq-bound twin over this harness's one registry
	// (topicSeqs doubles as the maxSeenSeq twin in a single process). Same
	// protection rule: never evict under a live subscriber or an open resume
	// buffer; a probe that throws protects rather than authorizes.
	const seqBoundT = createSeqBound({
		seqMap: topicSeqs,
		seenMap: topicSeqs,
		capacity: maxTopicSeqEntries,
		floorCap: maxTopicSeqEntries === 0 ? 0 : Math.max(1024, Math.floor(maxTopicSeqEntries / 4)),
		isProtected(topic) {
			try {
				if (resumeBuffersT.size > 0 && resumeBuffersT.has(topic)) return true;
				return app.numSubscribers(topic) > 0;
			} catch {
				return true;
			}
		},
		onOverCap() {}
	});

	/** @type {Array<(value: any) => void>} */
	let connectionWaiters = [];

	/** @type {Array<{ resolve: (value: any) => void, timer: ReturnType<typeof setTimeout> }>} */
	let messageWaiters = [];

	const closeHookRegisteredT = !!handler.close;
	let sendToAsyncWarnedT = false;
	// Mirrors prod's `closedWsAborts`. createTestServer uses real uWS,
	// so a closed-WS race (subscribe gate awaits something, client
	// closes during the await, post-await ws.subscribe throws) is
	// exercisable here exactly like in production. Hardening below
	// catches the uWS exception, bumps this counter, and returns the
	// platform's success-shaped no-op sentinel.
	let closedWsAbortsT = 0;
	function bumpInT(ws, message) {
		if (!closeHookRegisteredT) return;
		let stats;
		try { stats = ws.getUserData()[WS_STATS]; } catch { return; }
		if (!stats) return;
		stats.messagesIn++;
		stats.bytesIn += typeof message === 'string' ? message.length : message.byteLength;
	}
	function bumpOutT(ws, payload) {
		if (!closeHookRegisteredT) return;
		let stats;
		try { stats = ws.getUserData()[WS_STATS]; } catch { return; }
		if (!stats) return;
		stats.messagesOut++;
		stats.bytesOut += payload.length;
	}

	const coalescedContinuationsT = new WeakSet();

	/** Report a dropped entry with private identifier fields and bounded application error text. */
	function reportCoalescedFailureT(userData, msg, key, err) {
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
	 * Drain one connection's pending sendCoalesced values, as production's
	 * flushCoalescedFor does: through the outbound chokepoint, stopping on
	 * backpressure, and with a value JSON cannot carry thrown to the caller
	 * that set it or, flushed later from a drain, dropped and reported.
	 * @param {any} ws
	 * @param {object} [callerEntry]
	 * @param {any} [callerKey]
	 */
	function flushCoalescedForT(ws, callerEntry, callerKey) {
		let userData;
		try { userData = ws.getUserData(); }
		catch { closedWsAbortsT++; return; }
		const pending = userData[WS_COALESCED];
		if (!pending) return;
		// Any flush ends the wait, an empty one too (see production).
		pending.awaitingDrain = false;
		if (pending.size === 0) return;
		let callerError = null;
		let pressured = false;
		let yielded;
		// One scope for every value this flush sends, as production.
		const fanout = deliveryAuthorization.begin();
		try {
			/** @param {any} msg @param {any} key */
			const send = (msg, key) => {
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
						const err = supersededCoalesced(pending, key, msg, current);
						if (err !== null) reportCoalescedFailureT(userData, current, key, err);
					}
					return 1;
				}
				if (payload === undefined) {
					const err = isNativeError(failure) ? failure : new TypeError('sendCoalesced data has no JSON form');
					if (msg === callerEntry) callerError = err;
					else reportCoalescedFailureT(userData, msg, key, err);
					return 1;
				}
				const result = sendOutboundT(ws, payload, true, OUTBOUND_REPLACEABLE);
				if (result !== 1) pressured = true;
				return result;
			};
			// As production: a queue of one right after the caller's set holds
			// only the caller's entry.
			yielded = callerKey !== undefined && pending.size === 1
				? drainCoalescedEntry(pending, callerKey, callerEntry, send)
				: drainCoalesced(pending, send);
			// As production. A chaos drop answers 0 with nothing buffered, so no
			// drain event would follow: under a chaos scenario every call flushes.
			if (pressured && chaos.scenario === null) pending.awaitingDrain = true;
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		if (yielded && !coalescedContinuationsT.has(pending)) {
			coalescedContinuationsT.add(pending);
			setTimer(() => {
				coalescedContinuationsT.delete(pending);
				if (!wsConnections.has(ws)) { pending.clear(); return; }
				try { flushCoalescedForT(ws); } catch { pending.clear(); }
			}, 0);
		}
		if (callerError !== null) throw callerError;
	}

	// Chaos / fault-injection harness. Inactive by default - all platform
	// methods take their fast path. Tests opt in via platform.__chaos({...})
	// to drop or delay outbound frames; sendOutboundT is the single
	// chokepoint every server-to-client frame in this harness flows through.
	const chaos = createChaosState();

	/**
	 * Single outbound chokepoint. Consults the chaos state, then either
	 * drops the frame, defers it via setTimeout, or sends it immediately.
	 * Returns the same number ws.send returns on the immediate path
	 * (uWS: 0 BACKPRESSURE, 1 SUCCESS, 2 DROPPED). Returns 0 on drop and
	 * 1 on slow-drain (the dispatch is queued; tests assert via timing).
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string | Uint8Array} payload
	 * @param {boolean} [countStats] - false for topic broadcasts
	 */
	function sendOutboundT(ws, payload, countStats = true, kind = OUTBOUND_APPLICATION, cache = null, receipt = null, binary = false) {
		if (chaos.shouldDropOutbound()) {
			if (!receipt) return 0;
			receipt.onDrop?.();
			return 2;
		}
		const delay = chaos.getDelayMs();
		if (delay > 0) {
			if (receipt?.immediate) return 2;
			setTimer(() => {
				let result;
				try { result = gateSendT(ws, payload, kind, cache, receipt, binary); }
				catch { closedWsAbortsT++; return; }
				if (result === 2 && receipt?.status !== 2) receipt?.onDrop?.();
				else if (countStats && result !== 2) bumpOutT(ws, payload);
			}, delay);
			return 1;
		}
		let result;
		try { result = gateSendT(ws, payload, kind, cache, receipt, binary); }
		catch { closedWsAbortsT++; return 2; }
		if (countStats && result !== 2) bumpOutT(ws, payload);
		return result;
	}

	// The delivery boundary's three text lanes: an application frame the
	// policy checks, a control frame it only orders, and a latest-value frame
	// it refuses while it holds earlier frames.
	function gateSendT(ws, payload, kind, cache, receipt = null, binary = false) {
		if (kind === OUTBOUND_CONTROL) return deliveryAuthorization.control(ws, payload, false, receipt, binary);
		if (kind === OUTBOUND_REPLACEABLE) return deliveryAuthorization.sendReplaceable(ws, payload);
		return deliveryAuthorization.send(ws, payload, false, false, null, cache);
	}

	/**
	 * As production's sendLeaseGrant: a window refused past the backpressure
	 * limit is re-sent on drain. sendControlT also answers 2 for a connection it
	 * cut over its control budget or that is gone, which production reports as
	 * CONTROL_GONE and never re-grants, so those are told apart here.
	 */
	function sendLeaseGrantT(ws, slot) {
		const result = sendControlT(ws, leaseGrantFrame(DEFAULT_GRANT.requestCount, DEFAULT_GRANT.ttlMs));
		let gone = !wsConnections.has(ws) || isClosePending(ws);
		if (!gone) {
			try { gone = ws.getUserData()[WS_CONTROL_BUDGET] === null; } catch { gone = true; }
		}
		slot.regrant = result === 2 && !gone && chaos.scenario === null;
	}

	/**
	 * Send a control frame against this connection's egress budget, mirroring
	 * handler/control-egress.js.
	 *
	 * The control channel amplifies - a client names a topic in a few bytes and
	 * is answered with a whole frame - so it is bounded per connection and a
	 * connection over the bound is cut with the same 4429 production uses. The
	 * ceiling and the code come from the shared module rather than being spelled
	 * again here, because two spellings of one ceiling is how these surfaces
	 * drift.
	 *
	 * Only frames the server sends BECAUSE the client asked reach this: acks,
	 * denials, protocol errors, the open and capability frames. Application
	 * publishes and sends go through `sendOutboundT` directly and are never
	 * charged here, exactly as in production.
	 *
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {string | Uint8Array} payload
	 * @param {any} [receipt]
	 * @param {boolean} [binary]
	 */
	function sendControlT(ws, payload, receipt = null, binary = false) {
		if (isClosePending(ws)) return 2;
		let ud;
		try { ud = ws.getUserData(); }
		catch { return sendOutboundT(ws, payload, true, OUTBOUND_CONTROL, null, receipt, binary); }
		let budget = ud[WS_CONTROL_BUDGET];
		if (budget === null) return 2;
		if (budget === undefined) {
			budget = createByteBudget(MAX_CONTROL_EGRESS_BYTES, CONTROL_EGRESS_WINDOW_MS, monotonicNow);
			ud[WS_CONTROL_BUDGET] = budget;
		}
		const frameBytes = binary ? /** @type {Uint8Array} */ (payload).byteLength : controlFrameBytes(/** @type {string} */ (payload));
		if (!budget(frameBytes)) {
			ud[WS_CONTROL_BUDGET] = null;
			try { ws.end(CONTROL_FLOOD_CLOSE_CODE, 'control frame budget exhausted'); }
			catch { closedWsAbortsT++; }
			return 2;
		}
		return sendOutboundT(ws, payload, true, OUTBOUND_CONTROL, null, receipt, binary);
	}

	/**
	 * Binary-frame variant of sendOutboundT (isBinary=true). Routes through the
	 * same chaos chokepoint so drop/slow-drain scenarios apply to `0x03` frames.
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {Uint8Array} frame
	 * @param {boolean} [countStats] - false for topic broadcasts
	 * @param {string | null} [topic] - the frame's application topic
	 */
	function sendOutboundBinaryT(ws, frame, countStats = true, topic = null, receipt = null) {
		if (chaos.shouldDropOutbound()) { receipt?.onDrop(); return 0; }
		const delay = chaos.getDelayMs();
		if (delay > 0) {
			setTimer(() => {
				const binary = !receipt?.useGameEnvelope();
				const payload = binary ? frame : receipt.gameEnvelope;
				let result;
				try { result = deliveryAuthorization.send(ws, payload, binary, false, binary ? topic : null, null, binary ? receipt : null); }
				catch { closedWsAbortsT++; return; }
				if (result === 2 && receipt?.status !== 2) receipt?.onDrop?.();
				else if (countStats && result !== 2) bumpOutT(ws, payload);
			}, delay);
			return 1;
		}
		let result;
		try { result = deliveryAuthorization.send(ws, frame, true, false, topic, null, receipt); }
		catch { closedWsAbortsT++; return 2; }
		if (result === 2 && receipt?.status !== 2) receipt?.onDrop?.();
		else if (countStats && result !== 2) bumpOutT(ws, frame);
		return result;
	}

	// Topic fan-out is excluded from per-connection close counters, as in
	// production. Keep the typed send paths and their fault-injection behavior.
	function sendWireFanoutT(ws, value, binary = false, topic = null, cache = null) {
		return binary ? sendOutboundBinaryT(ws, value, false, topic) : sendOutboundT(ws, value, false, OUTBOUND_APPLICATION, cache);
	}

	// Binary wire (0x03) capability accounting + topic-id assignment, mirroring
	// production handler.js so the cap-gated binary publish path is exercised
	// by createTestServer-based suites. Shared primitives live in ./src/runtime/wire.js.
	const capCountsT = createCapCounts(KNOWN_CAPABILITIES);
	const gameFanoutSocketsT = new Set();

	// Per-server wire-codec registry (capability -> codec), the in-process mirror of
	// production handler/codec-registry.js. The codec-aware relay re-encode
	// (relayPublishWire) re-derives a codec here from the capability a relay frame
	// carried. Local to this server so test servers stay isolated.
	const byCapabilityT = new Map();

	/**
	 * Per-connection topic-id resolution + lazy `wire-id` announce. Binary
	 * frames and the announce flow through sendOutboundT so chaos scenarios
	 * apply to them too. Mirrors handler.js: returns -1 when the announce was
	 * dropped by backpressure (send result 2) - the client never learns the
	 * mapping, so callers send the JSON envelope for the current frame and
	 * poison the capability. A result of 0 (enqueued) is NOT a drop here; 2
	 * (backpressure, control budget cut, or chaos drop) signals failure.
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {any} ud
	 * @param {string} topic
	 * @returns {number} the topic id, or -1 when the announce was dropped
	 */
	function ensureWireIdT(ws, ud, topic) {
		const { id, isNew } = allocWireId(ud, WS_TOPIC_IDS, topic);
		if (isNew) {
			flushWireRetirements(ws, sendControlStatusT);
			if (retirementsFull(ws)) {
				retireWireId(ud, WS_TOPIC_IDS, topic, id);
				return -1;
			}
			// The announce is a control frame the client's subscribe or first
			// binary publish bought, so it is charged to the connection's control
			// budget like every other one - and a connection the budget cut is a
			// dropped announce too (sendControlT answers 2 for both).
			const result = sendControlT(ws, wireIdAnnounce(topic, id), gameAnnouncementReceipt(ud, topic, id));
			if (result === 2) {
				retireWireId(ud, WS_TOPIC_IDS, topic, id);
				return -1;
			}
		}
		return id;
	}

	/**
	 * Per-connection wire-codec state resolution, mirroring handler.js so the
	 * stateful binary path (e.g. the cursor short-id dictionary) is exercised by
	 * createTestServer-based suites. Returns null for a stateless codec, on
	 * attach failure, or for a poisoned capability (see poisonWireStateT).
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {any} ud
	 * @param {{ capability: string, state?: { onAttach: (ws: any) => any, onDetach?: (ws: any, state: any) => void } }} wire
	 * @returns {any}
	 */
	function ensureWireStateT(ws, ud, wire) {
		if (!wire.state) return null;
		let m = ud[WS_WIRE_STATE];
		if (m === null) return null;
		if (!m) { m = new Map(); ud[WS_WIRE_STATE] = m; }
		let entry = m.get(wire.capability);
		if (entry === undefined) {
			let state = null;
			try { state = wire.state.onAttach(ws); } catch { state = null; }
			if (ud[WS_WIRE_STATE] !== m || m.get(wire.capability)?.poisoned === true) return null;
			entry = { state, detach: wire.state.onDetach };
			m.set(wire.capability, entry);
		}
		return entry.state;
	}

	/**
	 * True when this connection's wire for a capability was degraded to JSON
	 * by poisonWireStateT. Mirrors handler.js.
	 * @param {any} ud
	 * @param {string} capability
	 * @returns {boolean}
	 */
	function wireStatePoisonedT(ud, capability) {
		const m = ud[WS_WIRE_STATE];
		if (!m) return false;
		const entry = m.get(capability);
		return entry !== undefined && entry.poisoned === true;
	}

	/** Per-server live count of poisoned connections per capability. @type {Map<string, number>} */
	const poisonedCapCountsT = new Map();
	function hasPoisonedWireCapT(capability) {
		return (poisonedCapCountsT.get(capability) || 0) > 0;
	}

	/**
	 * Permanently degrade this connection's wire for one capability to JSON
	 * (until reconnect), mirroring handler.js. A stateful codec mutates its
	 * per-connection encoder state DURING encode, so a frame dropped by
	 * backpressure (send result 2) leaves the client decoder desynced with no
	 * in-band resync - JSON is the recovery tier because the shared envelope
	 * carries full keys and absolute values. Disposes the codec's state via
	 * its onDetach exactly once (the sentinel carries no detach, so the
	 * close-time sweep skips it), then installs a poisoned entry so
	 * ensureWireStateT returns null and every publish/send path routes the
	 * capability to the JSON envelope.
	 * @param {import('uWebSockets.js').WebSocket<any>} ws
	 * @param {any} ud
	 * @param {string} capability
	 */
	function poisonWireStateT(ws, ud, capability) {
		let m = ud[WS_WIRE_STATE];
		if (m === null) return;
		if (!m) { m = new Map(); ud[WS_WIRE_STATE] = m; }
		const entry = m.get(capability);
		if (entry !== undefined && entry.poisoned === true) return;
		const detach = entry && typeof entry.detach === 'function' ? entry.detach : null;
		const prevState = entry ? entry.state : undefined;
		m.set(capability, { state: null, detach: undefined, poisoned: true });
		poisonedCapCountsT.set(capability, (poisonedCapCountsT.get(capability) || 0) + 1);
		if (detach !== null) {
			try { detach(ws, prevState); } catch {}
		}
	}

	/** @param {import('uWebSockets.js').WebSocket<any>} ws @param {any} ud */
	function detachWireStatesT(ws, ud) {
		const m = ud[WS_WIRE_STATE];
		ud[WS_WIRE_STATE] = null;
		if (!m) return;
		for (const [capability, entry] of m) {
			if (entry && entry.poisoned === true) {
				const n = (poisonedCapCountsT.get(capability) || 0) - 1;
				if (n > 0) poisonedCapCountsT.set(capability, n);
				else poisonedCapCountsT.delete(capability);
			}
			if (entry && typeof entry.detach === 'function') {
				try { entry.detach(ws, entry.state); } catch {}
			}
		}
		m.clear();
	}

	// Per-server shared-fan-out topic registry (mirror of handler/state.js
	// sharedTopics): a topic enters on its first shared publish with subscribers,
	// or immediately on subscribe when its prefix was registered for a shared codec.
	const sharedTopicsT = new Map();
	const sharedTopicPrefixesT = [];
	const reportSharedTopicsFullT = createSharedTopicsFullReporter({ monotonicNow });

	// Relay-receive codec containment, mirroring handler/platform.js: a codec
	// that throws or returns a non-Uint8Array while re-encoding a relayed frame
	// sends the affected connections this frame's JSON envelope instead of
	// throwing into the relay receive; only a per-connection stateful encode
	// also poisons that connection's capability.
	const RELAY_CODEC_FAILED_T = Symbol('adapter-uws.relay-codec-failed');
	function encodeRelayWirePayloadT(wire, event, data, state, report) {
		try {
			const payload = state === undefined ? wire.encode(event, data) : wire.encode(event, data, state);
			if (payload == null || isUint8Array(payload)) return payload;
			report.failure = 'invalid-payload';
		} catch {
			report.failure = 'encode-threw';
		}
		return RELAY_CODEC_FAILED_T;
	}
	// As production: one report per codec and failure kind per interval, then
	// a counted summary.
	const reportRelayCodecFailureOnceT = createRelayCodecReporter({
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
						capability: attributes.capability,
						topic: attributes.topic === null ? null : privateValueMetadata(attributes.topic, 'topic'),
						connections: attributes.connections,
						repeated: attributes.repeated
					}
				});
			} catch { /* reporting must not escape the relay receive */ }
		}
	});
	// As production: connections a wire publish left out because they needed a
	// JSON form the value does not have, learned only after the stamp.
	const reportUnsentJsonFallbackT = createRelayCodecReporter({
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
						capability: attributes.capability,
						topic: attributes.topic === null ? null : privateValueMetadata(attributes.topic, 'topic'),
						connections: attributes.connections,
						repeated: attributes.repeated
					}
				});
			} catch { /* reporting must not escape a publish that already went out */ }
		}
	});
	/** @param {any} wire @param {string} topic @param {{ failure: string | null, connections: number | null }} report */
	function reportRelayCodecFailureT(wire, topic, report) {
		reportRelayCodecFailureOnceT(String(wire.capability), /** @type {string} */ (report.failure), topic, () => {
			if (report.connections !== null) return report.connections;
			let connections = 0;
			for (const ws of wsConnections) {
				let ud;
				try { ud = ws.getUserData(); } catch { continue; }
				if (ud[WS_SUBSCRIPTIONS]?.has(topic) && ud[WS_CAPS]?.has(wire.capability) && !wireStatePoisonedT(ud, wire.capability)) connections++;
			}
			return connections;
		});
	}
	// Per-server wire-id table (NOT the module singleton), so two test servers in one
	// process never co-mingle shared ids or refcounts. Production uses one table per
	// worker (one server per worker), which the module default models.
	const sharedWireIds = createSharedWireIdTable();

	// Cohort membership for shared binary fan-out (mirror of handler/cohort.js).
	// `topic\0bin` / `topic\0json` are distinct exact-string topics on the app.
	function cohortTopicsT(topic) {
		return {
			bin: topic + '\0bin',
			json: topic + '\0json'
		};
	}
	function createSharedTopicEntryT(topic, capability) {
		return {
			capability,
			bin: topic + '\0bin',
			json: topic + '\0json'
		};
	}
	/**
	 * Establish membership before deciding whether a cold publish needs JSON.
	 * A refused wire-id moves the subscriber to the JSON cohort. A full table
	 * stays on the regular admission path so it only scans for a slot once.
	 * @param {string} topic
	 * @param {string} capability
	 */
	function promoteSharedTopicT(topic, capability) {
		const entry = createSharedTopicEntryT(topic, capability);
		sharedTopicsT.set(topic, entry);
		for (const ws of wsConnections) {
			if (isClosePending(ws)) continue;
			let ud;
			try { ud = ws.getUserData(); } catch { continue; }
			const subs = ud[WS_SUBSCRIPTIONS];
			if (!subs || !subs.has(topic)) continue;
			joinCohortT(ws, ud, topic, entry);
		}
		return entry;
	}

	function prepareSharedTopicT(topic, capability, mayPromote = true) {
		const entry = sharedTopicsT.get(topic);
		if (entry !== undefined || sharedTopicsT.size >= MAX_SHARED_TOPICS || !mayPromote) return entry;
		if (app.numSubscribers(topic) === 0 || !sharedTopicAvailable(sharedTopicsT, topic, app, sharedWireIds.cohortRefs)) return undefined;
		return promoteSharedTopicT(topic, capability);
	}

	function resolveSharedTopicOnSubscribeT(topic) {
		let entry = sharedTopicsT.get(topic);
		if (entry !== undefined) return entry;
		if (sharedTopicPrefixesT.length === 0) return undefined;
		const capability = matchSharedTopicPrefix(sharedTopicPrefixesT, topic);
		if (capability === null) return undefined;
		// Only pre-promote when this socket is the sole subscriber so no earlier
		// un-cohorted subscriber (subscribed before registerWireCodec or while
		// saturated) can be stranded outside the cohorts.
		if (app.numSubscribers(topic) !== 1) return undefined;
		if (!sharedTopicAvailable(sharedTopicsT, topic, app, sharedWireIds.cohortRefs)) return undefined;
		entry = createSharedTopicEntryT(topic, capability);
		sharedTopicsT.set(topic, entry);
		return entry;
	}
	const jsonCohortMembersT = new WeakMap();
	function joinJsonCohortRefT(ud, topic) {
		let set = jsonCohortMembersT.get(ud);
		if (!set) { set = new Set(); jsonCohortMembersT.set(ud, set); }
		if (set.has(topic)) return;
		set.add(topic);
		sharedWireIds.acquireJson(topic);
	}
	function leaveJsonCohortRefT(ud, topic) {
		const set = jsonCohortMembersT.get(ud);
		if (set && set.delete(topic)) sharedWireIds.releaseJson(topic);
	}
	function pruneSharedTopicT(topic) {
		if (sharedWireIds.cohortRefs(topic) === 0 && app.numSubscribers(topic) === 0) {
			sharedTopicsT.delete(topic);
		}
	}
	function releaseSharedJsonCohortsT(ud) {
		const set = jsonCohortMembersT.get(ud);
		if (!set) return;
		for (const topic of set) {
			sharedWireIds.releaseJson(topic);
			pruneSharedTopicT(topic);
		}
		set.clear();
		jsonCohortMembersT.delete(ud);
	}
	function planAnnouncedEvictionsT(announced, cohorts, newEntries, excludeTopics) {
		const topics = [];
		const ids = [];
		if (!announced) return { topics, ids };
		let excess = announced.size + newEntries - MAX_ANNOUNCED_WIRE_IDS;
		if (excess <= 0) return { topics, ids };
		for (const [oldTopic, oldId] of announced) {
			if (excess <= 0) break;
			if (cohorts && cohorts.has(oldTopic)) continue;
			if (excludeTopics && excludeTopics.has(oldTopic)) continue;
			topics.push(oldTopic);
			ids.push(oldId);
			excess--;
		}
		return { topics, ids };
	}
	function commitBinaryCohortT(ws, ud, topic, id, names) {
		let announced = ud[WS_ANNOUNCED_SHARED_IDS];
		if (!announced) { announced = new Map(); ud[WS_ANNOUNCED_SHARED_IDS] = announced; }
		announced.delete(topic);
		announced.set(topic, id);
		let cohorts = ud[WS_SHARED_COHORTS];
		if (!cohorts) { cohorts = new Set(); ud[WS_SHARED_COHORTS] = cohorts; }
		cohorts.add(topic);
		leaveJsonCohortRefT(ud, topic);
		try { ws.unsubscribe(names.json); } catch { closedWsAbortsT++; }
		try { subscribeToCohort(ws, names.bin); } catch { closedWsAbortsT++; }
	}
	function joinCohortT(ws, ud, topic, entryOrCap) {
		if (isClosePending(ws)) return;
		const subs = ud[WS_SUBSCRIPTIONS];
		if (subs && isSettledSubscriptionRegistry(subs)) return;
		const caps = ud[WS_CAPS];
		const isEntry = typeof entryOrCap === 'object' && entryOrCap !== null;
		const capability = isEntry ? entryOrCap.capability : entryOrCap;
		const names = isEntry ? entryOrCap : cohortTopicsT(topic);
		const { bin, json } = names;
		if (caps && caps.has(capability) && !wireStatePoisonedT(ud, capability)) {
			const held = ud[WS_SHARED_COHORTS];
			if (held && held.has(topic)) {
				const announced = ud[WS_ANNOUNCED_SHARED_IDS];
				if (announced && announced.has(topic)) {
					const curId = announced.get(topic);
					announced.delete(topic);
					announced.set(topic, curId);
				}
				try { subscribeToCohort(ws, bin); } catch { closedWsAbortsT++; }
				return;
			}
			const id = sharedWireIds.acquire(topic);
			const announced = ud[WS_ANNOUNCED_SHARED_IDS];
			if (announced !== undefined && announced.get(topic) === id) {
				commitBinaryCohortT(ws, ud, topic, id, names);
				return;
			}
			const staleId = announced !== undefined ? announced.get(topic) : undefined;
			const evict = planAnnouncedEvictionsT(announced, held, staleId === undefined ? 1 : 0, new Set([topic]));
			const wantsBatch = caps.has(WIRE_ID_BATCH_CAP);
			let retireIds = null;
			if (wantsBatch) {
				if (staleId !== undefined) (retireIds ??= []).push(staleId);
				if (evict.ids.length > 0) {
					if (retireIds === null) retireIds = evict.ids;
					else for (let i = 0; i < evict.ids.length; i++) retireIds.push(evict.ids[i]);
				}
			}
			const status = wantsBatch
				? sendWireRetirement(ws, retireIds, sendControlStatusT, [[topic, id]])
				: sendControlStatusT(ws, wireIdAnnounce(topic, id), { immediate: true });
			if (status !== CONTROL_DELIVERED_T) {
				sharedWireIds.release(topic);
				if (ud[WS_CONTROL_BUDGET] !== null && !isClosePending(ws) && !(subs && isSettledSubscriptionRegistry(subs))) {
					try { if (subscribeToCohort(ws, json)) joinJsonCohortRefT(ud, topic); } catch { closedWsAbortsT++; }
				}
				pruneSharedTopicT(topic);
				return;
			}
			if (announced !== undefined) {
				for (let i = 0; i < evict.topics.length; i++) announced.delete(evict.topics[i]);
			}
			commitBinaryCohortT(ws, ud, topic, id, names);
		} else {
			const held = ud[WS_SHARED_COHORTS];
			if (held && held.delete(topic)) {
				const retiredId = sharedWireIds.release(topic);
				try { ws.unsubscribe(bin); } catch { closedWsAbortsT++; }
				if (retiredId !== undefined) {
					const announced = ud[WS_ANNOUNCED_SHARED_IDS];
					if (announced && announced.get(topic) === retiredId) announced.delete(topic);
					if (!isClosePending(ws) && caps && caps.has(WIRE_ID_BATCH_CAP)) {
						sendWireRetirement(ws, [retiredId], sendControlStatusT);
					}
				}
				if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
					pruneSharedTopicT(topic);
					return;
				}
			}
			try { if (subscribeToCohort(ws, json)) joinJsonCohortRefT(ud, topic); } catch { closedWsAbortsT++; }
		}
	}
	function joinCohortsBatchT(ws, ud, items) {
		if (items.length === 0 || isClosePending(ws)) return;
		const subs = ud[WS_SUBSCRIPTIONS];
		if (subs && isSettledSubscriptionRegistry(subs)) return;
		const caps = ud[WS_CAPS];
		if (!caps || !caps.has(WIRE_ID_BATCH_CAP)) {
			for (let i = 0; i < items.length; i++) {
				joinCohortT(ws, ud, items[i].topic, items[i].entry);
			}
			return;
		}
		const seen = new Set();
		const pending = [];
		const announced = ud[WS_ANNOUNCED_SHARED_IDS];
		const held = ud[WS_SHARED_COHORTS];
		const releasePending = (fromIndex) => {
			for (let j = fromIndex; j < pending.length; j++) {
				sharedWireIds.release(pending[j].topic);
				pruneSharedTopicT(pending[j].topic);
			}
		};
		for (let i = 0; i < items.length; i++) {
			if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
				releasePending(0);
				return;
			}
			const { topic, entry } = items[i];
			if (seen.has(topic)) continue;
			seen.add(topic);
			if (!caps.has(entry.capability) || wireStatePoisonedT(ud, entry.capability) || (held && held.has(topic))) {
				joinCohortT(ws, ud, topic, entry);
				if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
					releasePending(0);
					return;
				}
				continue;
			}
			const liveId = sharedWireIds.get(topic);
			if (liveId !== undefined && announced !== undefined && announced.get(topic) === liveId) {
				const id = sharedWireIds.acquire(topic);
				commitBinaryCohortT(ws, ud, topic, id, entry);
				continue;
			}
			const id = sharedWireIds.acquire(topic);
			const staleId = announced !== undefined ? announced.get(topic) : undefined;
			pending.push({ topic, id, entry, staleId });
		}
		if (pending.length === 0) return;
		const pendingTopics = new Set(pending.map((p) => p.topic));
		for (let start = 0; start < pending.length; start += WIRE_ID_BATCH_CHUNK_SIZE) {
			if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
				releasePending(start);
				return;
			}
			const end = Math.min(start + WIRE_ID_BATCH_CHUNK_SIZE, pending.length);
			const count = end - start;
			const pairs = new Array(count);
			const retireIds = [];
			let newTopics = 0;
			for (let i = 0; i < count; i++) {
				const item = pending[start + i];
				pairs[i] = [item.topic, item.id];
				if (item.staleId !== undefined) retireIds.push(item.staleId);
				else newTopics++;
			}
			const currentAnnounced = ud[WS_ANNOUNCED_SHARED_IDS];
			const evict = planAnnouncedEvictionsT(currentAnnounced, ud[WS_SHARED_COHORTS], newTopics, pendingTopics);
			for (let i = 0; i < evict.ids.length; i++) retireIds.push(evict.ids[i]);
			const status = sendWireRetirement(ws, retireIds, sendControlStatusT, pairs);
			if (status === CONTROL_DELIVERED_T) {
				if (currentAnnounced !== undefined) {
					for (let i = 0; i < evict.topics.length; i++) currentAnnounced.delete(evict.topics[i]);
				}
				for (let i = start; i < end; i++) {
					const item = pending[i];
					commitBinaryCohortT(ws, ud, item.topic, item.id, item.entry);
				}
			} else {
				const gone = ud[WS_CONTROL_BUDGET] === null || isClosePending(ws) || Boolean(subs && isSettledSubscriptionRegistry(subs));
				for (let i = start; i < end; i++) {
					const item = pending[i];
					sharedWireIds.release(item.topic);
					if (!gone) {
						try { if (subscribeToCohort(ws, item.entry.json)) joinJsonCohortRefT(ud, item.topic); } catch { closedWsAbortsT++; }
					}
					pruneSharedTopicT(item.topic);
				}
				if (gone) {
					for (let i = end; i < pending.length; i++) {
						sharedWireIds.release(pending[i].topic);
						pruneSharedTopicT(pending[i].topic);
					}
					return;
				}
			}
		}
	}
	function leaveCohortT(ws, ud, topic, entry, deferRetire = false) {
		const { bin, json } = entry ?? cohortTopicsT(topic);
		try { ws.unsubscribe(bin); } catch { closedWsAbortsT++; }
		try { ws.unsubscribe(json); } catch { closedWsAbortsT++; }
		let retiredId;
		const cohorts = ud[WS_SHARED_COHORTS];
		if (cohorts && cohorts.delete(topic)) retiredId = sharedWireIds.release(topic);
		leaveJsonCohortRefT(ud, topic);
		pruneSharedTopicT(topic);
		if (retiredId !== undefined) {
			const announced = ud[WS_ANNOUNCED_SHARED_IDS];
			if (announced && announced.get(topic) === retiredId) announced.delete(topic);
			const subs = ud[WS_SUBSCRIPTIONS];
			if (!deferRetire && !isClosePending(ws) && !(subs && isSettledSubscriptionRegistry(subs)) && ud[WS_CAPS]?.has(WIRE_ID_BATCH_CAP)) {
				sendWireRetirement(ws, [retiredId], sendControlStatusT);
			}
		}
		return retiredId;
	}

	// Per-test-server LRU cache of scoped topic helpers (module-global would bind
	// helpers to the wrong publish across concurrent test servers).
	/** @type {((name: string) => ReturnType<typeof createScopedTopic>) | null} */
	let _topicHelperCache = null;
	// --- Resume-cutover live-frame barrier (harness twin of handler/resume-buffer.js) ---
	// The test server is single-process and configures no compressor, so buffered
	// frames flush uncompressed. See src/runtime/handler/resume-buffer.js for the
	// design; this mirror runs over the createTestEnv-local topicSeqs + sendOutboundT.
	const resumeBuffersT = new Map();
	const MAX_RESUME_BUFFERED_FRAMES_T = 4096;
	function captureResumeFrameT(topic, seq, env, epoch = null, excludeWs = null) {
		const set = resumeBuffersT.get(topic);
		if (set === undefined) return;
		for (const b of set) {
			if (excludeWs !== null && b.ws === excludeWs) continue;
			if (b.frames.length >= MAX_RESUME_BUFFERED_FRAMES_T) { b.overflow = true; continue; }
			b.frames.push({ seq, epoch, env });
		}
	}
	function beginResumeCaptureT(topics, ws) {
		const entries = [];
		for (const topic of topics) {
			const buffer = { ws, frames: [], overflow: false };
			let set = resumeBuffersT.get(topic);
			if (set === undefined) { set = new Set(); resumeBuffersT.set(topic, set); }
			set.add(buffer);
			// Fallback floor: topicSeqs is this single-process harness twin of production maxSeenSeq (equivalent with no cross-worker relay).
			const before = topicSeqs.get(topic);
			entries.push({ topic, buffer, before: typeof before === 'number' ? before : 0 });
		}
		return { ws, entries };
	}
	function unregisterResumeT(entry) {
		const set = resumeBuffersT.get(entry.topic);
		if (set === undefined) return;
		set.delete(entry.buffer);
		if (set.size === 0) resumeBuffersT.delete(entry.topic);
	}
	function discardResumeCaptureT(handle) {
		for (const entry of handle.entries) unregisterResumeT(entry);
	}
	function flushResumeTopicT(handle, topic, coveredSeq) {
		const entry = handle.entries.find((e) => e.topic === topic);
		if (entry === undefined) return false;
		// One scope for the whole flush, as production.
		const fanout = deliveryAuthorization.begin();
		try {
			if (entry.buffer.overflow) {
				// Overflow: signal truncation FIRST so the resync marker is not lost
				// behind the partial flush (mirror of handler/resume-buffer.js).
				sendOutboundT(handle.ws, '{"topic":' + JSON.stringify('__replay:' + topic) + ',"event":"truncated","data":null}', true, OUTBOUND_CONTROL);
			}
			const floor = typeof coveredSeq === 'number' ? coveredSeq : entry.before;
			for (const f of entry.buffer.frames) {
				if (f.seq !== null && f.seq !== undefined && f.seq <= floor) continue;
				sendOutboundT(handle.ws, f.env);
			}
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		unregisterResumeT(entry);
		// Drop the entry from the handle too, so a repeat flush for this topic is a
		// no-op and the batch final-sweep discard only touches un-flushed topics.
		const ei = handle.entries.indexOf(entry);
		if (ei !== -1) handle.entries.splice(ei, 1);
		if (isClosePending(handle.ws) || !wsConnections.has(handle.ws)) return true;
		let subs;
		try { subs = handle.ws.getUserData?.()?.[WS_SUBSCRIPTIONS]; } catch { return true; }
		return !subs || isSettledSubscriptionRegistry(subs);
	}
	function coveredSeqForT(covered, topic) {
		if (covered == null) return undefined;
		if (typeof covered === 'number') return covered;
		if (typeof covered === 'object') {
			// Guarded for the same reason as production's coveredSeqFor: this reads
			// the app's `resume` hook result between beginPendingSubscribe and
			// settlePendingSubscribe on the batch path, so a throwing getter would
			// abort the loop and leak a pending entry for every remaining topic.
			try {
				const v = covered[topic];
				return typeof v === 'number' ? v : undefined;
			} catch (err) {
				reportResumeHookReadError(privateValueMetadata(topic, 'topic'), err);
				return undefined;
			}
		}
		return undefined;
	}

	let testHlc;
	// One id per test server, which stands for one process. The cluster
	// simulator passes its simulated process's id to every worker it builds,
	// respawns included; otherwise it is minted on first read.
	/** @type {string | null} */
	let processIdT = typeof options.__processId === 'string' ? options.__processId : null;
	function publishJsonFanoutT(topic, frame, useWireSender = false) {
		if (chaos.scenario === null) return deliveryAuthorization.publish(app, wsConnections, topic, frame, false, false);
		const cache = deliveryAuthorization.cache();
		let delivered = false;
		for (const ws of wsConnections) {
			if (isClosePending(ws)) continue;
			try {
				if (!ws.isSubscribed(topic)) continue;
			} catch { continue; }
			if (useWireSender) sendWireFanoutT(ws, frame, false, topic, cache);
			else sendOutboundT(ws, frame, false, OUTBOUND_APPLICATION, cache);
			delivered = true;
		}
		return delivered;
	}

	// A queued game drains here after its public call captured the bytes.
	function publishGameToRoom(senderWs, topic, event, data, id, captured) {
		// Stamp the per-room seq (the session-home sequencer) and fan the
		// game envelope out to the topic's local subscribers EXCLUDING the
		// sender (echo suppression), echoing the sender's client id. Routes
		// through sendOutboundT so chaos scenarios apply, matching the
		// production per-subscriber walk (uncompressed 60 Hz input path).
		// Egress: the sender's frozen attribution is the tenant (never the
		// topic resolver), and a refusal stamps and delivers nothing - as
		// production.
		let recipients = app.numSubscribers(topic);
		if (excludedRecipient(senderWs, topic)) recipients--;
		let egressTenant = null;
		if (egressAccountT.enabled) {
			if (egressAccountT.tenantEnabled) {
				let att = null;
				try { att = senderWs.getUserData()[WS_ATTRIBUTION] ?? null; } catch { att = null; }
				egressTenant = att !== null && typeof att.tenantId === 'string' ? att.tenantId : null;
			}
			if (!egressAccountT.admit(topic, egressTenant, 1, recipients)) return { seq: null, delivered: 0 };
		}
		const prepared = captured ?? prepareGamePublish('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":', event, data, id, false);
		/** @type {Uint8Array | null} */
		let sharedPayload = prepared.payload;
		/** @type {any[] | null} */
		let jsonTargets = null;
		/** @type {any[] | null} */
		let jsonSubs = null;
		let jsonTargetCount = 0;
		if (captured === null && capCountsT.has(GAME_FANOUT_CAP)) {
			if (gameFanoutSocketsT.size > 0 && gameFanoutSocketsT.size <= (wsConnections.size >> 1)) {
				if (hasGameFanoutRecipient(gameFanoutSocketsT, senderWs, topic, wireStatePoisonedT)) {
					sharedPayload = encodeGameCompact(event, data, id);
				}
			} else {
				let hasCompact = false;
				const targets = [];
				const targetSubs = [];
				for (const ws of wsConnections) {
					if (ws === senderWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					const caps = ud[WS_CAPS];
					if (caps && caps.has(GAME_FANOUT_CAP) && !wireStatePoisonedT(ud, GAME_FANOUT_CAP) && !gameRoomUsesJson(ud, topic)) {
						hasCompact = true;
						break;
					}
					targets[jsonTargetCount] = ws;
					targetSubs[jsonTargetCount] = subs;
					jsonTargetCount++;
				}
				if (hasCompact) {
					jsonTargetCount = 0;
					sharedPayload = encodeGameCompact(event, data, id);
				} else {
					jsonTargets = targets;
					jsonSubs = targetSubs;
				}
			}
		}
		const seq = stampSeq(undefined, topicSeqs, topic);
		const epoch = seq !== null ? (captured?.epoch ?? readPublishEpoch(platform, topic, topicEpochValue)) : null;
		const env = finishGameEnvelope(prepared.body, seq, prepared.idTail, epoch);
		chargeEgressT(topic, egressTenant, 1, recipients, chargeableBytes(env, recipients));
		if (resumeBuffersT.size > 0) captureResumeFrameT(topic, seq, env, epoch, senderWs);

		const seqOnWire = seq == null ? 0 : seq;
		/** @type {Map<number, Uint8Array> | null} */
		let sharedFrameById = null;
		let firstFrameId = -1;
		let firstFrame = null;
		let delivered = 0;
		const envCache = deliveryAuthorization.cache();
		const fanout = deliveryAuthorization.begin();
		try {
			if (jsonTargets !== null) {
				for (let i = 0; i < jsonTargetCount; i++) {
					const ws = jsonTargets[i];
					const subs = jsonSubs[i];
					if (!wsConnections.has(ws) || !subs.has(topic)) continue;
					if (sendOutboundT(ws, env, true, OUTBOUND_APPLICATION, envCache) !== 2) delivered++;
				}
			} else if (sharedPayload === null) {
				for (const ws of wsConnections) {
					if (ws === senderWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					if (sendOutboundT(ws, env, true, OUTBOUND_APPLICATION, envCache) !== 2) delivered++;
				}
			} else {
				for (const ws of wsConnections) {
					if (ws === senderWs) continue;
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					const caps = ud[WS_CAPS];
					const jsonFrame = env;
					const jsonCache = envCache;
					if (caps && caps.has(GAME_FANOUT_CAP) && !wireStatePoisonedT(ud, GAME_FANOUT_CAP) && !gameRoomUsesJson(ud, topic)) {
						const wid = ensureWireIdT(ws, ud, topic);
						if (wid === -1) {
							markGameRoomJson(ud, topic, seqOnWire);
							if (sendOutboundT(ws, jsonFrame, true, OUTBOUND_APPLICATION, jsonCache) !== 2) delivered++;
							continue;
						}
						let frame;
						if (firstFrame === null) {
							firstFrameId = wid;
							firstFrame = epoch === null ? buildBinaryFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, /** @type {Uint8Array} */ (sharedPayload)) : buildBinaryGenerationFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, epoch, /** @type {Uint8Array} */ (sharedPayload));
							frame = firstFrame;
						} else if (wid === firstFrameId) frame = firstFrame;
						else {
							sharedFrameById ??= new Map();
							frame = sharedFrameById.get(wid);
							if (!frame) {
								frame = epoch === null ? buildBinaryFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, /** @type {Uint8Array} */ (sharedPayload)) : buildBinaryGenerationFrame(GAME_FANOUT_SCHEMA_VERSION, wid, seqOnWire, epoch, /** @type {Uint8Array} */ (sharedPayload));
								sharedFrameById.set(wid, frame);
							}
						}
						if (sendOutboundBinaryT(ws, frame, true, topic, gameDeliveryReceipt(ud, topic, seqOnWire, jsonFrame)) !== 2) delivered++;
						continue;
					}
					if (sendOutboundT(ws, jsonFrame, true, OUTBOUND_APPLICATION, jsonCache) !== 2) delivered++;
				}
			}
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		return { seq, delivered };
	}

	function requestSocketT(ws, event, data, options, topic) {
		let userData;
		try { userData = ws.getUserData(); }
		catch {
			closedWsAbortsT++;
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
		if (pending.size >= MAX_PENDING_REQUESTS_PER_CONNECTION) {
			return Promise.reject(new Error(
				'pending requests exceeded ' + MAX_PENDING_REQUESTS_PER_CONNECTION +
				' on this connection'
			));
		}
		const ref = nextRequestRefT++;
		const timeoutMs = (options && options.timeoutMs) || 5000;
		return new Promise((resolve, reject) => {
			const timer = setTimer(() => {
				if (pending.delete(ref)) reject(new Error(adapterErrorMessage(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT)));
			}, timeoutMs);
			const entry = { resolve, reject, timer, status: 2, held: false };
			pending.set(ref, entry);
			const payload = JSON.stringify({ type: 'request', ref, event, data: data ?? null });
			// A thrown send rejects immediately. A dropped request waits for its
			// timeout. The delivery boundary updates the entry when a held request
			// reaches the transport so close can report the correct outcome.
			try { entry.status = deliveryAuthorization.send(ws, payload, false, false, topic, null, entry); }
			catch {
				closedWsAbortsT++;
				clearTimer(timer);
				pending.delete(ref);
				reject(new Error(adapterErrorMessage(
					ADAPTER_ERROR_IDS.REQUEST_CLOSED,
					requestSendFailureDetail(ws)
				)));
				return;
			}
			if (entry.status !== 2) bumpOutT(ws, payload);
		});
	}

	const platform = {
		now,
		monotonic: monotonicNow,
		random: { float: randomFloat, u32: randomU32, uuid: randomUuid, bytes: randomBytes },
		hlc() {
			// Allocate the node identity on first use so unused clocks consume no RNG.
			testHlc ??= createHlc();
			return testHlc();
		},
		isWarmupRequest() { return false; },
		authorizeDelivery(callback, options) { deliveryAuthorization.configure(callback, options); },
		get traceContext() { return activeTraceContext(); },
		trace,
		// The observer lane's deny-unwind (authorizeDerivedSubscribe) runs the
		// app's unsubscribe hook through this slot - the shared primitive has no
		// reference to this server's hook container. Per-platform rather than
		// process-global: several test servers coexist in one process, and a
		// global slot would run server A's unsubscribe hook for server B's
		// connections. See WS_REVOKED_UNSUBSCRIBE.
		[WS_REVOKED_UNSUBSCRIBE](ws, topic, ud) {
			runUnsubscribeHook(handler.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
		},
		// trackedSubscribe / trackedUnsubscribe join and leave THIS server's shared
		// cohorts through these slots, as production does through its own. See
		// WS_COHORT_JOIN.
		[WS_RELEASE_MEMBERSHIP](ws, ud, topic) {
			try { ws.unsubscribe(topic); } catch { return null; }
			return removeLogicalSubscription(ud[WS_SUBSCRIPTIONS], topic);
		},
		[WS_COHORT_JOIN](ws, ud, topic) {
			if (isClosePending(ws)) return;
			const entry = resolveSharedTopicOnSubscribeT(topic);
			if (entry !== undefined) joinCohortT(ws, ud, topic, entry);
		},
		[WS_COHORT_LEAVE](ws, ud, topic) {
			const entry = sharedTopicsT.get(topic);
			if (entry !== undefined) leaveCohortT(ws, ud, topic, entry);
			const evictedTopicIds = evictUnsubscribedTopicWireIds(ud, WS_TOPIC_IDS, WS_SUBSCRIPTIONS);
			if (evictedTopicIds.length > 0 && !isClosePending(ws) && ud[WS_CAPS]?.has(WIRE_ID_BATCH_CAP)) {
				sendWireRetirement(ws, evictedTopicIds, sendControlStatusT);
			}
		},
		[WS_REPLAY_AUTHORITY]: replayAuthority,
		[WS_SYNC_TOPIC_EPOCH](topic, epoch) {
			if (isReplayGenerationEpoch(epoch) && topicEpochValue(topic) !== epoch) overrideTopicEpoch(topic, epoch);
		},
		[WS_CURSOR_MOVE_DISPATCH](ws, msg, connPlatform) {
			return dispatchCursorMoveToMessageHook(getMountedMessageHook(ws), ws, msg, connPlatform);
		},
		publish(topic, event, data, options) {
			if (typeof topic !== 'string' || typeof event !== 'string') throw new TypeError('Topic/event names must be strings.');
			// Snapshot every option field once before validation and payload
			// serialization, matching production's platform.publish so an options
			// getter or payload toJSON() cannot alter seq, relay, compress, or
			// jitterMs mid-call.
			const seqOption = options != null ? options.seq : undefined;
			const epochOption = resolvePublishEpoch(options != null ? options.epoch : undefined);
			const relayOption = options != null ? options.relay : undefined;
			const compressOption = options != null ? options.compress : undefined;
			const jitterOption = options != null ? options.jitterMs : undefined;
			const onCommit = readCommitHook(options, 'publish');
			assertStampableSeq(seqOption);
			if (deliveryAuthorization.deciding) {
				const capturedEpoch = seqOption !== false && seqOption !== null
					? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue))
					: null;
				const captured = { seq: seqOption, epoch: capturedEpoch, relay: relayOption, compress: compressOption, jitterMs: jitterOption, onCommit };
				rememberPreparedBody(captured, preparedBatchBody(options) ?? (envelopeBody(topic, event, data)));
				if (admittedByBatch(options)) markAdmitted(captured);
				deliveryAuthorization.deferOperation(() => builtinPublish.call(platform, topic, event, data, captured));
				return app.numSubscribers(topic) > 0;
			}
			const operation = deliveryAuthorization.begin();
			try {
				const recipients = app.numSubscribers(topic);
				let egressTenant = null;
				if (egressAccountT.enabled) {
					egressTenant = egressTenantForT(topic);
					if (!admittedByBatch(options) &&
						!egressAccountT.admit(topic, egressTenant, 1, recipients)) return false;
				}
				const body = preparedBatchBody(options) ?? envelopeBody(topic, event, data);
				const seq = stampSeqValue(seqOption, topicSeqs, topic, seqBoundT);
				const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
				const msg = completeSerializedEnvelope(body, seq, jitterOption, epoch);
				chargeEgressT(topic, egressTenant, 1, recipients, chargeableBytes(msg, recipients));
				const relayed = Boolean(onPublishT && relayOption !== false);
				if (relayed) {
					onPublishT({ kind: 'publish', topic, envelope: msg, seq, epoch, compress: !!compressOption });
				}
				if (resumeBuffersT.size > 0) captureResumeFrameT(topic, seq, msg, epoch);
				const delivered = publishJsonFanoutT(topic, msg);
				if (onCommit !== undefined) onCommit({ relayed, seq });
				return delivered;

			} finally {
				deliveryAuthorization.finish(operation);
			}
		},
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
				rememberPreparedBody(captured, preparedBatchBody(options) ?? envelopeBody(topic, event, data));
				deliveryAuthorization.deferOperation(() => builtinDeliverReceived.call(platform, topic, event, data, captured));
				return app.numSubscribers(topic) > 0;
			}
			const operation = deliveryAuthorization.begin();
			try {
				const body = preparedBatchBody(options) ?? envelopeBody(topic, event, data);
				const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
				if (wireOption != null) {
					const wireOpts = { compress: compressOption === true, epoch };
					rememberPreparedBody(wireOpts, body);
					return builtinPublishWire.call(platform, topic, event, data, wireOption, wireOpts, RELAY_RECEIVE_T, seq);
				}
				const msg = completeSerializedEnvelope(body, seq, jitterOption, epoch);
				if (resumeBuffersT.size > 0) captureResumeFrameT(topic, seq, msg, epoch);
				return publishJsonFanoutT(topic, msg);
			} finally {
				deliveryAuthorization.finish(operation);
			}
		},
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
			for (let i = 0; i < messages.length; i++) {
				const m = messages[i];
				msgTopics[i] = m.topic;
				msgEvents[i] = m.event;
				const o = m.options;
				msgSeqs[i] = resolveReceivedSeq(o != null ? o.seq : undefined);
				msgEpochs[i] = resolvePublishEpoch(o != null ? o.epoch : undefined);
				msgJitters[i] = o != null ? o.jitterMs : undefined;
				msgCompress[i] = o != null && o.compress !== undefined ? o.compress === true : defaultCompress;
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
				captureDeferredBodies(captured, ({ topic, event, data }) => envelopeBody(topic, event, data));
				deliveryAuthorization.deferOperation(() => builtinDeliverReceivedBatch.call(platform, captured, { compress: defaultCompress }));
				return;
			}

			const operation = deliveryAuthorization.begin();
			try {
				const batchBodies = deferredBodies(messages);
				const bodies = new Array(messages.length);
				for (let i = 0; i < messages.length; i++) {
					bodies[i] = batchBodies ? batchBodies[i] : envelopeBody(msgTopics[i], msgEvents[i], messages[i].data);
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
				let batchTopics = null;
				if (!allSameTopic) {
					batchTopics = new Set();
					for (let i = 0; i < messages.length; i++) batchTopics.add(msgTopics[i]);
				}
				const connCount = wsConnections.size;
				const hoistPeers = allSameTopic ? capCountsT.count(BATCH_HOIST_CAP) : 0;
				const singleTopicO1 = allSameTopic
					&& !deliveryAuthorization.armed
					&& (connCount === 0
						|| (capCountsT.count('batch') >= connCount
							&& (hoistPeers === 0 || hoistPeers >= connCount)));
				if (singleTopicO1) {
					anyHoistPeer = connCount > 0 && hoistPeers >= connCount;
					allHoistPeers = true;
				} else {
					for (const ws of wsConnections) {
						const ud = ws.getUserData();
						const subs = ud[WS_SUBSCRIPTIONS];
						if (!subs || subs.size === 0) continue;
						let touchesAny = false;
						if (allSameTopic) {
							touchesAny = subs.has(firstTopic);
						} else {
							let touchesAll = true;
							for (const t of batchTopics) {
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
				const events = new Array(messages.length);
				for (let i = 0; i < messages.length; i++) {
					const topic = msgTopics[i];
					const seq = msgSeqs[i];
					const epoch = seq !== null ? (msgEpochs[i] ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
					const env = completeSerializedEnvelope(bodies[i], seq, msgJitters[i], epoch);
					events[i] = { topic, env, seq, epoch };
					if (resumeBuffersT.size > 0) captureResumeFrameT(topic, seq, env, epoch);
				}
				const mixedHoist = allSameTopic && anyHoistPeer && !allHoistPeers;
				const targetSlice = events.map((entry) => entry.env);
				const hoistedEvent = allSameEvent ? firstEvent : null;
				if (chaos.scenario !== null || mixedHoist) {
					let batchEnv = null;
					let hoistedEnv = null;
					let batchCache = null;
					let hoistedCache = null;
					for (const ws of wsConnections) {
						if (isClosePending(ws)) continue;
						let ud;
						try { ud = ws.getUserData(); } catch { continue; }
						const subs = ud[WS_SUBSCRIPTIONS];
						if (!subs || subs.size === 0) continue;
						let receives = false;
						if (allSameTopic) {
							receives = subs.has(firstTopic);
						} else {
							for (const t of batchTopics) {
								if (subs.has(t)) { receives = true; break; }
							}
						}
						if (!receives) continue;
						const caps = ud[WS_CAPS];
						const wantsHoist = allSameTopic && Boolean(caps && caps.has(BATCH_HOIST_CAP));
						let frame;
						let cache;
						if (wantsHoist) {
							if (hoistedEnv === null) {
								hoistedEnv = wrapBatchEnvelopes(targetSlice, firstTopic, hoistedEvent);
								hoistedCache = hoistedEnv.map(() => deliveryAuthorization.cache());
							}
							frame = hoistedEnv;
							cache = hoistedCache;
						} else {
							if (batchEnv === null) {
								batchEnv = wrapBatchEnvelopes(targetSlice);
								batchCache = batchEnv.map(() => deliveryAuthorization.cache());
							}
							frame = batchEnv;
							cache = batchCache;
						}
						for (let i = 0; i < frame.length; i++) {
							sendOutboundT(ws, frame[i], false, OUTBOUND_APPLICATION, cache[i]);
						}
					}
				} else {
					const fanoutTopic = firstTopic;
					const sharedBatchEnv = (allSameTopic && anyHoistPeer)
						? wrapBatchEnvelopes(targetSlice, firstTopic, hoistedEvent)
						: wrapBatchEnvelopes(targetSlice);
					for (const payload of sharedBatchEnv) {
						deliveryAuthorization.publish(app, wsConnections, fanoutTopic, payload, false, false);
					}
				}
			} finally {
				deliveryAuthorization.finish(operation);
			}
		},
		send(ws, topic, event, data, options) {
			if (!wsConnections.has(ws) && !hasSendMethod(ws, wsConnections)) return 2;
			const seq = resolveSendSeq(options != null ? options.seq : undefined);
			const epochOption = resolveSendEpoch(options != null ? options.epoch : undefined);
			const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
			const payload = completeSerializedEnvelope(envelopeBody(topic, event, data), seq, null, epoch);
			return sendOutboundT(ws, payload);
		},
		publishWire(topic, event, data, wire, options, relayToken, relaySeq) {
			// Snapshot every wire publish option once before validation and
			// serialization, matching production's platform.publishWire.
			const seqOption = options != null ? options.seq : undefined;
			const epochOption = resolvePublishEpoch(options != null ? options.epoch : undefined);
			const relayOption = options != null ? options.relay : undefined;
			const compressOption = options != null ? options.compress : undefined;
			const excludeOption = options != null ? options.excludeWs : undefined;
			const isRelay = relayToken === RELAY_RECEIVE_T;
			const onCommit = isRelay ? undefined : readCommitHook(options, 'publishWire');
			const prepared = relayToken === BATCH_PREPARED_T ? relaySeq : null;
			if (!isRelay) assertStampableSeq(seqOption);
			if (deliveryAuthorization.deciding) {
				const capturedEpoch = isRelay
					? epochOption
					: (seqOption !== false && seqOption !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null);
				const captured = { seq: seqOption, epoch: capturedEpoch, relay: relayOption, compress: compressOption, excludeWs: excludeOption, onCommit };
				rememberPreparedBody(captured, preparedBatchBody(options) ?? ((prepared !== null ? prepared.body : undefined) ?? envelopeBody(topic, event, data)));
				if (admittedByBatch(options)) markAdmitted(captured);
				deliveryAuthorization.deferOperation(() => builtinPublishWire.call(platform, topic, event, data, wire, captured, relayToken, relaySeq));
				return app.numSubscribers(topic) > 0;
			}
			// Connections left out for a JSON form learned only after the stamp.
			let unsent = 0;
			const operation = deliveryAuthorization.begin();
			try {
				// Sender exclusion, mirroring handler.js: the single C++ app.publish
				// fan-out cannot skip a socket, so an excluding publish always takes
				// the per-subscriber walk.
				const excludeWs = excludeOption || null;
				// Egress admission, origin-side only (a relayed frame was charged on
				// the worker that published it), before the stamp - as production.
				let recipients = 0;
				let egressTenant = null;
				if (!isRelay) {
					recipients = app.numSubscribers(topic);
					if (excludeWs !== null && excludedRecipient(excludeWs, topic)) recipients--;
					if (egressAccountT.enabled) {
						egressTenant = egressTenantForT(topic);
						// An entry whose batch already decided for the whole call
						// charges but does not re-decide; see production.
						if (!admittedByBatch(options) &&
							!egressAccountT.admit(topic, egressTenant, 1, recipients)) return false;
					}
				}
				const relayed = Boolean(onPublishT && !isRelay && relayOption !== false);
				const preparedBody = prepared !== null ? prepared.body : preparedBatchBody(options);
				// Always validate topic and event before running the codec or stamping, even when JSON data serialization is skipped.
				const prefix = preparedBody == null ? '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' : '';
				// A stateless codec encodes before the stamp and the resume capture,
				// as production: a throwing codec leaves nothing behind.
				const statelessEncodes = !wire.state && (excludeWs !== null || capCountsT.has(wire.capability));
				let payload = null;
				if (statelessEncodes) {
					if (isRelay) {
						const relayReport = { failure: null, connections: null };
						payload = encodeRelayWirePayloadT(wire, event, data, undefined, relayReport);
						if (payload === RELAY_CODEC_FAILED_T) {
							reportRelayCodecFailureT(wire, topic, relayReport);
							payload = null;
						}
					} else {
						payload = prepared !== null && prepared.encoded ? prepared.payload : encodeStatelessWirePayload(wire, event, data);
					}
				}
				const statefulDeclined = Boolean(wire.state) && codecDeclinesWire(wire, event, data, isRelay);
				const shared = !wire.state && wire.shared && excludeWs === null;
				let sharedEntry;
				// Whether this call needs the JSON form, decided once before the
				// stamp exactly as production decides it: a stateful codec at the
				// origin always does, and a batch entry keeps its batch's decision.
				let statefulJson = null;
				let needEnvelope = true;
				if (prepared !== null) {
					needEnvelope = false;
				} else if (preparedBody == null && !relayed && resumeBuffersT.size === 0) {
					if (!wire.state) {
						if (payload != null) {
							if (shared) {
								sharedEntry = prepareSharedTopicT(topic, wire.capability);
								if (sharedEntry !== undefined) {
									needEnvelope = sharedEntry.capability !== wire.capability || sharedWireIds.jsonRefs(topic) > 0;
								} else if (app.numSubscribers(topic) === 0) {
									needEnvelope = false;
								}
							} else if (app.numSubscribers(topic) === 0) {
								needEnvelope = false;
							} else {
								const promoted = wire.shared ? sharedTopicsT.get(topic) : undefined;
								if (promoted !== undefined && promoted.capability === wire.capability) {
									needEnvelope = hasPoisonedWireCapT(wire.capability) || sharedWireIds.jsonRefs(topic) > 0;
								} else if (capCountsT.has(wire.capability) && wsConnections.size > 0 && !hasPoisonedWireCapT(wire.capability) && capCountsT.count(wire.capability) >= wsConnections.size) {
									needEnvelope = false;
								}
							}
						}
					} else if (capCountsT.has(wire.capability)) {
						if (!isRelay && !statefulDeclined && !egressAccountT.bytesEnabled) {
							statefulJson = statefulWireData(data);
							needEnvelope = false;
						} else if (isRelay && !statefulDeclined && wsConnections.size > 0 && !hasPoisonedWireCapT(wire.capability) && capCountsT.count(wire.capability) >= wsConnections.size) {
							needEnvelope = false;
						}
					}
				}
				// Serialized before the stamp when the JSON form is needed, as production.
				const body = preparedBody != null ? preparedBody : (needEnvelope ? (prefix + envelopeData(data)) : null);
				const seq = isRelay
					? (typeof relaySeq === 'number' ? relaySeq : null)
					: stampSeqValue(seqOption, topicSeqs, topic, seqBoundT);
				const epoch = seq !== null ? (epochOption ?? (isRelay ? null : readPublishEpoch(this, topic, topicEpochValue))) : null;
				let env = body !== null ? completeSerializedEnvelope(body, seq, null, epoch) : null;
				// A connection that needs the JSON form after the stamp is served
				// here; null means the value has none, and the site counts the
				// connections it leaves out for the report, as production does.
				let envMissing = false;
				const lateEnv = () => {
					if (env === null && !envMissing) {
						try { env = completeSerializedEnvelope(prefix + (statefulJson ?? envelopeData(data)), seq, null, epoch); }
						catch { envMissing = true; }
					}
					return env;
				};
				const fallbackEnv = () => {
					const value = lateEnv();
					if (value === null) unsent++;
					return value;
				};
				const relayCap = (onPublishT && !statefulDeclined && byCapabilityT.has(wire.capability)) ? wire.capability : undefined;
				const emitRelayT = () => {
					if (relayed) {
						onPublishT({
							kind: 'publish', topic, envelope: env, seq, epoch, compress: false,
							capability: relayCap,
							event: relayCap !== undefined ? event : undefined,
							data: relayCap !== undefined ? data : undefined
						});
					}
				};
				if (resumeBuffersT.size > 0) {
					const resumeEnv = fallbackEnv();
					if (resumeEnv !== null) captureResumeFrameT(topic, seq, resumeEnv, epoch, excludeWs);
				}
				// JSON fast path: no capable client, or a stateful codec declined this event up front.
				if (excludeWs === null && (statefulDeclined || !capCountsT.has(wire.capability))) {
					const jsonEnv = lateEnv();
					if (jsonEnv === null) {
						unsent += app.numSubscribers(topic);
						if (onCommit !== undefined) onCommit({ relayed: false, seq });
						return false;
					}
					if (!isRelay) chargeEgressT(topic, egressTenant, 1, recipients, chargeableBytes(jsonEnv, recipients));
					const delivered = publishJsonFanoutT(topic, jsonEnv, true);
					emitRelayT();
					if (onCommit !== undefined) onCommit({ relayed, seq });
					return delivered;

				}
				const seqOnWire = seq == null ? 0 : seq;
				if (statefulDeclined) {
					if (!isRelay) chargeEgressT(topic, egressTenant, 1, recipients, chargeableBytes(env, recipients));
					const delivered = deliverStatelessWireFanout(wire, null, {
						topic, envelope: env, epoch,
						seq: seqOnWire, excludeWs, connections: wsConnections,
						ensureId: ensureWireIdT, isPoisoned: wireStatePoisonedT,
						poison: poisonWireStateT, send: sendWireFanoutT,
						cache: deliveryAuthorization.cache()
					});
					emitRelayT();
					if (onCommit !== undefined) onCommit({ relayed, seq });
					return delivered;
				}
				if (wire.state) {
					if (!isRelay) {
						const bytes = statefulJson === null
							? chargeableBytes(env, recipients)
							: statefulEnvelopeLength(prefix, statefulJson, seq, epoch) * recipients;
						chargeEgressT(topic, egressTenant, 1, recipients, bytes);
					}
					let sharedPayload;
					let sharedEncoded = false;
					/** @type {Map<number, Uint8Array> | null} */
					let sharedFrameById = null;
					let envCache = null;
					let delivered = false;
					const relayReport = isRelay ? { failure: null, connections: 0 } : null;
					const sendJsonFallbackT = (ws) => {
						if (env === null && fallbackEnv() === null) return;
						sendWireFanoutT(ws, env, false, topic, envCache ??= deliveryAuthorization.cache());
						delivered = true;
					};
					for (const ws of wsConnections) {
						if (ws === excludeWs) continue;
						let ud;
						try { ud = ws.getUserData(); } catch { continue; }
						const subs = ud[WS_SUBSCRIPTIONS];
						if (!subs || !subs.has(topic)) continue;
						const caps = ud[WS_CAPS];
						if (!caps || !caps.has(wire.capability)) { sendJsonFallbackT(ws); continue; }
						const state = ensureWireStateT(ws, ud, wire);
						if (state == null) {
							if (wireStatePoisonedT(ud, wire.capability)) { sendJsonFallbackT(ws); continue; }
							if (!sharedEncoded) {
								sharedPayload = relayReport !== null ? encodeRelayWirePayloadT(wire, event, data, null, relayReport) : wire.encode(event, data, null);
								sharedEncoded = true;
							}
							if (sharedPayload === RELAY_CODEC_FAILED_T) {
								relayReport.connections++;
								sendJsonFallbackT(ws);
								continue;
							}
							if (sharedPayload == null) { sendJsonFallbackT(ws); continue; }
							if (!isUint8Array(sharedPayload)) throw new TypeError('wire.encode must return Uint8Array or null');
							const id = ensureWireIdT(ws, ud, topic);
							if (id === -1) {
								poisonWireStateT(ws, ud, wire.capability);
								sendJsonFallbackT(ws);
								continue;
							}
							// The short layout for a wire.noseq:1 peer is memoized under the
							// negated id, which no assigned id (always positive) can be.
							const noSeq = seqOnWire === 0 && caps.has(WIRE_NO_SEQ_CAP);
							const key = noSeq ? -id : id;
							sharedFrameById ??= new Map();
							let frame = sharedFrameById.get(key);
							if (!frame) { frame = epoch !== null && seqOnWire > 0 ? buildBinaryGenerationFrame(versionByte(wire.schemaVersion), id, seqOnWire, epoch, sharedPayload) : buildBinaryFrame(versionByte(wire.schemaVersion, noSeq), id, seqOnWire, sharedPayload); sharedFrameById.set(key, frame); }
							sendWireFanoutT(ws, frame, true, topic);
						} else {
							const payload = relayReport !== null ? encodeRelayWirePayloadT(wire, event, data, state, relayReport) : wire.encode(event, data, state);
							if (payload === RELAY_CODEC_FAILED_T) {
								poisonWireStateT(ws, ud, wire.capability);
								relayReport.connections++;
								sendJsonFallbackT(ws);
								continue;
							}
							if (payload == null) { sendJsonFallbackT(ws); continue; }
							if (!isUint8Array(payload)) throw new TypeError('wire.encode must return Uint8Array or null');
							const sv = versionByte(typeof state.schemaVersion === 'number' ? state.schemaVersion : wire.schemaVersion);
							const id = ensureWireIdT(ws, ud, topic);
							if (id === -1) {
								poisonWireStateT(ws, ud, wire.capability);
								sendJsonFallbackT(ws);
								continue;
							}
							const frame = epoch !== null && seqOnWire > 0
								? buildBinaryGenerationFrame(sv, id, seqOnWire, epoch, payload)
								: buildBinaryFrame(versionByte(sv, caps.has(WIRE_NO_SEQ_CAP)), id, seqOnWire, payload);
							const result = sendWireFanoutT(ws, frame, true, topic);
							if (result === 2) poisonWireStateT(ws, ud, wire.capability);
						}
						delivered = true;
					}
					if (relayReport !== null && relayReport.failure !== null) reportRelayCodecFailureT(wire, topic, relayReport);

					emitRelayT();
					if (onCommit !== undefined) onCommit({ relayed, seq });
					return delivered;
				}
				let sharedAdmitted = false;
				if (shared && payload != null) {
					if (sharedEntry === undefined) sharedEntry = sharedTopicsT.get(topic);
					if (sharedEntry !== undefined) {
						// Only the announced codec can use this existing binary cohort.
						sharedAdmitted = sharedEntry.capability === wire.capability;
					} else if (app.numSubscribers(topic) > 0) {
						if (sharedTopicAvailable(sharedTopicsT, topic, app, sharedWireIds.cohortRefs)) {
							sharedAdmitted = true;
						} else {
							reportSharedTopicsFullT(sharedTopicsT.size);
						}
					}
				}
				if (payload == null || (shared && !sharedAdmitted)) {
					if (payload != null && shared && !relayed && env === null && app.numSubscribers(topic) === 0) {
						if (!isRelay) chargeEgressT(topic, egressTenant, 1, 0, 0);
						if (onCommit !== undefined) onCommit({ relayed: false, seq });
						return false;
					}
					// Held unless a batch entry skipped it and the route changed since.
					const jsonEnv = lateEnv();
					if (excludeWs === null && jsonEnv === null) {
						unsent += app.numSubscribers(topic);
						if (onCommit !== undefined) onCommit({ relayed: false, seq });
						return false;
					}
					if (!isRelay && jsonEnv !== null) chargeEgressT(topic, egressTenant, 1, recipients, chargeableBytes(jsonEnv, recipients));
					if (excludeWs === null) {
						const delivered = publishJsonFanoutT(topic, env, true);
						emitRelayT();
						if (onCommit !== undefined) onCommit({ relayed, seq });
						return delivered;
					}
					const delivered = deliverStatelessWireFanout(wire, payload, {
						topic, envelope: env,
						getEnvelope: env !== null ? undefined : fallbackEnv,
						epoch,
						seq: seqOnWire, excludeWs, connections: wsConnections,
						ensureId: ensureWireIdT, isPoisoned: wireStatePoisonedT,
						poison: poisonWireStateT, send: sendWireFanoutT,
						cache: deliveryAuthorization.cache()
					});
					emitRelayT();
					if (onCommit !== undefined) onCommit({ relayed, seq });
					return delivered;

				}
				if (shared) {
					if (sharedEntry === undefined) sharedEntry = promoteSharedTopicT(topic, wire.capability);
					const hasJsonCohort = sharedWireIds.jsonRefs(topic) > 0;
					// A JSON reader that joined during the call finds no envelope
					// when the value has no JSON form, as production.
					if (env === null && hasJsonCohort && lateEnv() === null) unsent += sharedWireIds.jsonRefs(topic);
					const { bin, json } = sharedEntry;
					// Every member of a binary cohort gets the same bytes, so a zero seq
					// is omitted only when every connection negotiated wire.noseq:1.
					const cohortNoSeq = seqOnWire === 0 && capCountsT.count(WIRE_NO_SEQ_CAP) >= wsConnections.size;
					const cohortSchemaVersion = versionByte(wire.schemaVersion, cohortNoSeq);
					const id = sharedWireIds.get(topic);
					if (!isRelay) {
						const binCount = Math.min(sharedWireIds.refs(topic), recipients);
						const jsonCount = recipients - binCount;
						chargeEgressT(topic, egressTenant, 1, recipients,
							binaryFrameChargeBytes(payload.length, seqOnWire, cohortNoSeq, id, epoch) * binCount +
							(jsonCount > 0 && env !== null ? chargeableBytes(env, jsonCount) : 0));
					}
					const useEpochFrame = epoch !== null && seqOnWire > 0;
					const binFrame = id !== undefined
						? (useEpochFrame ? buildBinaryGenerationFrame(versionByte(wire.schemaVersion), id, seqOnWire, epoch, payload) : buildBinaryFrame(cohortSchemaVersion, id, seqOnWire, payload))
						: null;
					const publishJson = hasJsonCohort && env !== null;
					let delivered = false;
					if (chaos.scenario === null) {
						if (binFrame) delivered = deliveryAuthorization.publish(app, wsConnections, bin, binFrame, true, false, topic) || delivered;
						if (publishJson) delivered = deliveryAuthorization.publish(app, wsConnections, json, env, false, false) || delivered;
					} else {
						const cohortCache = deliveryAuthorization.cache();
						for (const ws of wsConnections) {
							if (binFrame && ws.isSubscribed(bin)) { sendWireFanoutT(ws, binFrame, true, topic); delivered = true; }
							else if (publishJson && ws.isSubscribed(json)) { sendWireFanoutT(ws, env, false, topic, cohortCache); delivered = true; }
						}
					}

					emitRelayT();
					if (onCommit !== undefined) onCommit({ relayed, seq });
					return isRelay ? delivered : true;
				}
				if (!isRelay) {
					// One charge for the whole walk: the short layout only when every
					// connection negotiated it, else at most a byte over per recipient.
					const wireBytes = capCountsT.has(wire.capability) || env === null
						? binaryFrameChargeBytes(payload.length, seqOnWire, seqOnWire === 0 && capCountsT.count(WIRE_NO_SEQ_CAP) >= wsConnections.size, undefined, epoch) * recipients
						: chargeableBytes(env, recipients);
					chargeEgressT(topic, egressTenant, 1, recipients, wireBytes);
				}
				const delivered = deliverStatelessWireFanout(wire, payload, {
					topic, envelope: env,
					getEnvelope: env !== null ? undefined : fallbackEnv,
					epoch,
					seq: seqOnWire, excludeWs, connections: wsConnections,
					ensureId: ensureWireIdT, isPoisoned: wireStatePoisonedT,
					poison: poisonWireStateT, send: sendWireFanoutT,
					cache: deliveryAuthorization.cache()
				});
				emitRelayT();
				if (onCommit !== undefined) onCommit({ relayed, seq });
				return delivered;

			} finally {
				deliveryAuthorization.finish(operation);
				if (unsent > 0) {
					const missed = unsent;
					reportUnsentJsonFallbackT(String(wire.capability), 'no-json-form', topic, () => missed);
				}
			}
		},
		publishWireBatch(topic, event, entries, wire, options) {
			// A permissive test double for a restrictive production rule creates a
			// false-green test, so the batch-seq refusal is applied here too: without
			// it, a harness batch stamps every entry with one caller-supplied seq and
			// the suite certifies a wire shape production refuses.
			// Checked before the entries are, exactly as production does: an empty
			// harness batch must refuse the options a full one refuses, or a suite
			// certifies a call shape production rejects. Field reads rather than a
			// spread, as production reads them: an inherited or accessor-carried
			// numeric seq must not slip a refusal here that production applies.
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
				return app.numSubscribers(topic) > 0;
			}
			const wireJson = deferredBodies(entries);
			const operation = deliveryAuthorization.begin();
			try {
				// Same one-read rule as production (see platform.js publishWireBatch):
				// a payload's toJSON runs during envelope building, so anything read
				// out of the caller's entries afterwards could differ from what the
				// earlier reads saw. A harness that re-read them would disagree with
				// production about which bytes a subscriber gets.
				const count = entries.length;
				if (!wire || !wire.state) {
					const statelessDatas = new Array(count);
					const statelessExcludes = new Array(count);
					let mayPromote = true;
					// Per-entry seqs validated before the first publish fans out,
					// as production does: whole batch or nothing.
					let statelessSeqs = null;
					let statelessSawExplicit = false;
					for (let i = 0; i < count; i++) {
						const entry = entries[i];
						statelessDatas[i] = entry.data;
						statelessExcludes[i] = entry.excludeWs;
						if (statelessExcludes[i]) mayPromote = false;
						// One table for the entry lane on every surface
						// (resolveEntrySeq): explicit number/bigint, counter true,
						// no-seq false/null, inherit undefined, refuse the rest.
						const resolved = resolveEntrySeq(entry.seq, i);
						if (resolved !== undefined) {
							if (typeof resolved === 'number') {
								if (!statelessSawExplicit) {
									assertBatchEntrySequenceAuthority(opts);
									statelessSawExplicit = true;
								}
							} else if (resolved === true) {
								// An entry drawing the per-worker counter takes the cluster's
								// counter refusal up front, whole-batch-or-nothing - the same
								// rule the shared options' counter form takes at the call gate.
								assertClusterSequenceAuthorityValues(true, opts != null ? opts.relay : undefined);
							}
							if (statelessSeqs === null) statelessSeqs = new Array(count);
							statelessSeqs[i] = resolved;
						}
					}
					// One admission for the whole batch, mirroring production:
					// delegating per entry would let each entry admit on its own
					// and deliver a prefix of the batch under a ceiling. Each
					// delegated entry still charges itself.
					let statelessOpts = opts;
					if (egressAccountT.enabled) {
						const batchRecipients = app.numSubscribers(topic);
						// Per resolved entry, as production: an entry overriding the
						// call-level exclusion to a socket without the topic delivers
						// the full recipient count, and a one-shot discount would
						// under-estimate - the direction that admits past the ceiling.
						let deliveries = count * batchRecipients;
						if (batchRecipients > 0) {
							const shared = opts != null && opts.excludeWs !== undefined && opts.excludeWs !== null
								? opts.excludeWs : null;
							const sharedHolds = shared !== null && excludedRecipient(shared, topic);
							for (let i = 0; i < count; i++) {
								const own = statelessExcludes[i];
								if (own != null) { if (excludedRecipient(own, topic)) deliveries--; }
								else if (sharedHolds) deliveries--;
							}
						}
						if (!egressAccountT.admit(topic, egressTenantForT(topic), count, deliveries)) return false;
						statelessOpts = markAdmitted({ ...(opts || {}) });
					}
					const datas = statelessDatas;
					const excludes = statelessExcludes;
					// Whole batch or nothing, as the stateful lane: every entry encodes where
					// its delivery will need the codec payload, and serializes where it will
					// need the JSON form, before the first one is stamped or sent - the
					// decision production takes. A value with no JSON form where one is
					// needed, or a codec that throws or returns a non-Uint8Array, refuses the
					// call with nothing delivered.
					const preparedPrefix = '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
					const sharedPreparedExclude = opts != null && opts.excludeWs ? opts.excludeWs : null;
					const batchRelayed = Boolean(onPublishT && (!opts || opts.relay !== false));
					const batchCanSkip = wireJson === undefined && !batchRelayed && resumeBuffersT.size === 0;
					const prepared = new Array(count);
					for (let i = 0; i < count; i++) {
						const encodes = capCountsT.has(wire.capability) || Boolean(excludes[i]) || sharedPreparedExclude !== null;
						const encodedPayload = encodes ? encodeStatelessWirePayload(wire, event, datas[i]) : undefined;
						const entryShared = wire.shared && !excludes[i] && sharedPreparedExclude === null;
						let skipBody = false;
						if (batchCanSkip && encodedPayload != null) {
							if (entryShared) {
								const entry = prepareSharedTopicT(topic, wire.capability, mayPromote);
								if (entry !== undefined) {
									skipBody = entry.capability === wire.capability && sharedWireIds.jsonRefs(topic) === 0;
								} else {
									skipBody = app.numSubscribers(topic) === 0;
								}
							} else if (app.numSubscribers(topic) === 0) {
								skipBody = true;
							} else {
								const promoted = wire.shared ? sharedTopicsT.get(topic) : undefined;
								if (promoted !== undefined && promoted.capability === wire.capability) {
									skipBody = !hasPoisonedWireCapT(wire.capability) && sharedWireIds.jsonRefs(topic) === 0;
								} else {
									skipBody = capCountsT.has(wire.capability) && wsConnections.size > 0 && !hasPoisonedWireCapT(wire.capability) && capCountsT.count(wire.capability) >= wsConnections.size;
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
					const entryRelayed = onCommit !== undefined ? new Array(count) : null;
					let ok = false;
					// What was delivered, reported as production reports it.
					let committed = 0;
					let failed = false;
					let failure;
					try {
						for (let i = 0; i < count; i++) {
							const entrySeq = statelessSeqs === null ? undefined : statelessSeqs[i];
							let per = statelessOpts;
							// An entry's own exclusion overrides the call-level one the
							// delegated options already carry; null is absent, as production.
							if (statelessExcludes[i] != null || entrySeq !== undefined || entryRelayed !== null) {
								per = { ...(statelessOpts || {}) };
								if (statelessExcludes[i] != null) per.excludeWs = statelessExcludes[i];
								if (entrySeq !== undefined) per.seq = entrySeq;
								if (entryRelayed !== null) per.onCommit = (c) => { entryRelayed[i] = c.relayed; };
							}
							ok = builtinPublishWire.call(platform, topic, event, statelessDatas[i], wire, per, BATCH_PREPARED_T, prepared[i]) || ok;
							committed = i + 1;
						}
					} catch (error) {
						failed = true;
						failure = error;
					}
					settleBatchCommits(onCommit, committed, statelessDatas, statelessSeqs, failed, failure, entryRelayed ?? false);
					return ok;

				}
				const seqs = new Array(count);
				// Snapshot pass, as production has it: envelope building runs the
				// payload's toJSON, so the reads for entries 1..N-1 must happen
				// before the first one is built or entry 0's application code can
				// replace a later payload or exclusion.
				const datas = new Array(count);
				let excludes = null;
				let anyExclude = false;
				// Per-entry explicit seqs, validated in the snapshot pass before
				// anything is stamped or serialised - as production has it.
				let entrySeqs = null;
				let sawExplicitEntrySeq = false;
				// The call-level exclusion defaults every entry; an entry's own
				// overrides it - as production's stateful lane decides it.
				const sharedExclude = opts != null && opts.excludeWs !== undefined && opts.excludeWs !== null ? opts.excludeWs : null;
				for (let i = 0; i < count; i++) {
					const entry = entries[i];
					datas[i] = entry.data;
					const exclude = entry.excludeWs !== undefined && entry.excludeWs !== null
						? entry.excludeWs : sharedExclude;
					if (exclude !== undefined && exclude !== null) {
						if (excludes === null) excludes = new Array(count);
						excludes[i] = exclude;
						anyExclude = true;
					}
					// One table for the entry lane on every surface
					// (resolveEntrySeq): explicit number/bigint, counter true,
					// no-seq false/null, inherit undefined, refuse the rest.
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
				// Egress admission for the whole batch before the stamping loop, as
				// production: deliveries deduct each entry whose excluded socket
				// holds the topic, and one refusal refuses the batch with nothing
				// stamped or delivered.
				const recipients = app.numSubscribers(topic);
				/** @type {number[] | null} */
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
				if (egressAccountT.enabled) {
					egressTenant = egressTenantForT(topic);
					if (!egressAccountT.admit(topic, egressTenant, count, deliveries)) return false;
				}
				let batchWireBytes = 0;
				const hasEntrySeqs = entrySeqs !== null;
				const prefix = '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
				const batchDeclined = codecDeclinesWireBatch(wire, event, datas, false);
				const batchRelayedT = Boolean(onPublishT && !(opts && opts.relay === false));
				// Every entry serializes before any is stamped, whoever is connected, as
				// production: a later value with no JSON form refuses the batch with no
				// seq taken.
				const deferEnvelopes = !batchDeclined && !batchRelayedT && !egressAccountT.bytesEnabled && resumeBuffersT.size === 0 && capCountsT.has(wire.capability);
				const envs = new Array(count);
				for (let i = 0; i < count; i++) envs[i] = wireJson ? wireJson[i] : statefulWireData(datas[i]);
				let batchEpoch = null;
				for (let i = 0; i < count; i++) {
					// A resolved entry seq overrides the shared options: an explicit
					// value is stamped verbatim without advancing the counter, true
					// draws this entry its own counter value, false leaves it
					// seq-less - exactly as through publishWire and as production.
					const resolvedEntry = hasEntrySeqs ? entrySeqs[i] : undefined;
					const seq = resolvedEntry === undefined
						? stampSeq(opts, topicSeqs, topic)
						: resolvedEntry === false
							? null
							: resolvedEntry === true
					? stampSeq({ seq: true }, topicSeqs, topic)
					: resolvedEntry;
					seqs[i] = seq == null ? 0 : seq;
					if (seq !== null && batchEpoch === null) batchEpoch = epochOption ?? readPublishEpoch(this, topic, topicEpochValue);
					if (deferEnvelopes) {
						const size = statefulEnvelopeLength(prefix, envs[i], seq, batchEpoch);
						batchWireBytes += size * Math.max(0, recipients - (exDeduct === null ? 0 : exDeduct[i]));
						continue;
					}
					envs[i] = completeSerializedEnvelope(prefix + envs[i], seq, null, seq === null ? null : batchEpoch);
					batchWireBytes += chargeableBytes(envs[i], recipients - (exDeduct === null ? 0 : exDeduct[i]));
				}
				// One charge for the whole admitted batch: N logical publishes under
				// one decision, envelope-priced (the stateful batch frame is
				// recipient-specific) - as production.
				chargeEgressT(topic, egressTenant, count, deliveries, batchWireBytes);
				const envelopeAt = deferEnvelopes ? statefulEnvelopeReader(envs, prefix, seqs, batchEpoch) : undefined;
				if (resumeBuffersT.size > 0) {
					for (let i = 0; i < count; i++) captureResumeFrameT(topic, seqs[i] === 0 ? null : seqs[i], envelopeAt ? envelopeAt(i) : envs[i], seqs[i] === 0 ? null : batchEpoch, excludes?.[i]);
				}
				const jsonCachesT = deliveryAuthorization.armed ? new Array(count).fill(null) : null;
				const cacheAtT = (index) => {
					if (jsonCachesT === null) return null;
					return (jsonCachesT[index] ??= deliveryAuthorization.cache());
				};
				const sendJsonForT = (ws, idxList) => {
					const len = idxList === null ? count : idxList.length;
					for (let i = 0; i < len; i++) {
						const orig = idxList === null ? i : idxList[i];
						sendWireFanoutT(ws, envelopeAt ? envelopeAt(orig) : envs[orig], false, topic, cacheAtT(orig));
					}
				};
				const reportCommitsT = () => {
					if (batchRelayedT) {
						for (let i = 0; i < count; i++) {
							onPublishT({ kind: 'publish', topic, envelope: envs[i], seq: seqs[i] === 0 ? null : seqs[i], epoch: seqs[i] === 0 ? null : batchEpoch, compress: false });
						}
					}
					if (onCommit !== undefined) reportBatchCommits(onCommit, count, datas, entrySeqs, batchRelayedT);
				};
				if (!anyExclude && (batchDeclined || !capCountsT.has(wire.capability))) {
					let delivered = false;
					for (let i = 0; i < count; i++) {
						delivered = publishJsonFanoutT(topic, envelopeAt ? envelopeAt(i) : envs[i], true) || delivered;
					}
					reportCommitsT();
					return chaos.scenario === null ? true : delivered;
				}
				let delivered = false;
				for (const ws of wsConnections) {
					let ud;
					try { ud = ws.getUserData(); } catch { continue; }
					const subs = ud[WS_SUBSCRIPTIONS];
					if (!subs || !subs.has(topic)) continue;
					let dataList = datas;
					let seqList = seqs;
					let idxList = null;
					if (anyExclude) {
						dataList = [];
						seqList = [];
						idxList = [];
						for (let i = 0; i < count; i++) {
							if (excludes[i] === ws) continue;
							if (!batchDeclined) dataList.push(datas[i]);
							seqList.push(seqs[i]);
							idxList.push(i);
						}
						if (idxList.length === 0) continue;
					}
					const caps = ud[WS_CAPS];
					if (batchDeclined || !caps || !caps.has(wire.capability)) { sendJsonForT(ws, idxList); delivered = true; continue; }
					const state = ensureWireStateT(ws, ud, wire);
					if (state == null) { sendJsonForT(ws, idxList); delivered = true; continue; }
					deliverStatefulWireBatch({
						wire, event, datas: dataList, envelopes: envs,
						getEnvelope: idxList === null ? envelopeAt : (i) => envelopeAt ? envelopeAt(idxList[i]) : envs[idxList[i]],
						getCache: jsonCachesT === null ? undefined : idxList === null ? cacheAtT : (i) => cacheAtT(idxList[i]),
						seqs: seqList, epoch: batchEpoch,
						state, ws, ud, topic, ensureId: ensureWireIdT,
						poison: poisonWireStateT, send: sendWireFanoutT
					});
					delivered = true;
				}
				reportCommitsT();
				return delivered;

			} finally {
				deliveryAuthorization.finish(operation);
			}
		},
		registerWireCodec(wireOrPrefix, maybeWire) {
			let prefix;
			let wire;
			if (typeof wireOrPrefix === 'string') {
				prefix = wireOrPrefix;
				wire = maybeWire;
			} else {
				wire = wireOrPrefix;
			}
			if (wire && typeof wire.capability === 'string') {
				byCapabilityT.set(wire.capability, wire);
				capCountsT.markKnown(wire.capability);
			}
			registerSharedCodecPrefixes(sharedTopicPrefixesT, wire, prefix);
		},
		relayPublishWire(topic, event, data, capability, seq, compress, epoch = null) {
			const codec = byCapabilityT.get(capability);
			if (!codec) return false;
			if (!capCountsT.has(capability)) return false;
			builtinPublishWire.call(platform, topic, event, data, codec, { compress, epoch }, RELAY_RECEIVE_T, seq);
			return true;
		},
		sendWire(ws, topic, event, data, wire, options) {
			const seq = resolveSendSeq(options != null ? options.seq : undefined);
			const epochOption = resolveSendEpoch(options != null ? options.epoch : undefined);
			const prefix = envelopePrefixT(topic, event);
			if (deliveryAuthorization.deciding) {
				const capturedEpoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
				const captured = { seq: seq === null ? false : seq, epoch: capturedEpoch, compress: options?.compress };
				let ud;
				try { ud = ws.getUserData(); } catch { closedWsAbortsT++; return 2; }
				if (!ud[WS_CAPS]?.has(wire.capability) || wireStatePoisonedT(ud, wire.capability)) {
					rememberPreparedBody(captured, prefix + envelopeData(data));
				}
				deliveryAuthorization.deferOperation(() => platform.sendWire(ws, topic, event, data, wire, captured));
				return 0;
			}
			const operation = deliveryAuthorization.begin();
			try {
				let ud;
				try { ud = ws.getUserData(); } catch { closedWsAbortsT++; return 2; }
				const caps = ud[WS_CAPS];
				const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
				let payload = null;
				let schemaVersion = wire.schemaVersion;
				if (caps && caps.has(wire.capability) && !wireStatePoisonedT(ud, wire.capability)) {
					if (wire.state) {
						const state = ensureWireStateT(ws, ud, wire);
						payload = wire.encode(event, data, state);
						if (state != null && typeof state.schemaVersion === 'number') schemaVersion = state.schemaVersion;
					} else {
						payload = wire.encode(event, data);
					}
				}
				if (payload == null) {
					return sendOutboundT(ws, completeSerializedEnvelope(preparedBatchBody(options) ?? (prefix + envelopeData(data)), seq, null, epoch));
				}
				if (!isUint8Array(payload)) throw new TypeError('wire.encode must return Uint8Array or null');
				const id = ensureWireIdT(ws, ud, topic);
				if (id === -1) {
					poisonWireStateT(ws, ud, wire.capability);
					return sendOutboundT(ws, completeSerializedEnvelope(preparedBatchBody(options) ?? (prefix + envelopeData(data)), seq, null, epoch));
				}
				const frame = epoch !== null && seq !== null
					? buildBinaryGenerationFrame(versionByte(schemaVersion), id, seq, epoch, payload)
					: buildBinaryFrame(versionByte(schemaVersion, caps.has(WIRE_NO_SEQ_CAP)), id, seq === null ? 0 : seq, payload);
				const result = sendOutboundBinaryT(ws, frame, true, topic);
				if (result === 2 && wire.state) poisonWireStateT(ws, ud, wire.capability);
				return result;

			} finally {
				deliveryAuthorization.finish(operation);
			}
		},
		sendWireBatch(ws, topic, event, entries, wire, options) {
			// Mirror of handler/platform.js sendWireBatch: one binary frame for a
			// capable subscriber (the codec's `<event>-batch` form), per-entry JSON
			// envelopes otherwise, poison-on-drop.
			void options;
			if (!Array.isArray(entries) || entries.length === 0) return 1;
			const prefix = envelopePrefixT(topic, event);
			if (deliveryAuthorization.deciding) {
				const captured = entries.map((entry) => ({ data: entry.data }));
				let ud;
				try { ud = ws.getUserData(); } catch { closedWsAbortsT++; return 2; }
				if (!wire.state || !ud[WS_CAPS]?.has(wire.capability) || wireStatePoisonedT(ud, wire.capability)) {
					captureDeferredBodies(captured, ({ data }) => prefix + envelopeData(data));
				}
				deliveryAuthorization.deferOperation(() => platform.sendWireBatch(ws, topic, event, captured, wire, options));
				return 0;
			}
			// One scope for every frame this call sends, as production.
			const fanout = deliveryAuthorization.begin();
			try {
				let ud;
				try { ud = ws.getUserData(); } catch { closedWsAbortsT++; return 2; }
				const caps = ud[WS_CAPS];
				// Mirroring production: `source` is the pinned payload array once one
				// exists and null while it does not, so a JSON-only send reads the
				// caller's entry as it reaches it and allocates nothing. Pinning
				// protects what has already been BUILT, and a JSON-only send to one
				// socket builds nothing a later entry's toJSON could rewrite.
				const bodies = deferredBodies(entries);
				const count = entries.length;
				const sendJsonFromT = (i, source, prior = 1) => {
					let result = prior;
					for (; i < count; i++) {
						result = sendOutboundT(ws, bodies ? bodies[i] + '}' : prefix + envelopeData(source === null ? entries[i].data : source[i]) + '}');
					}
					return result;
				};
				if (!caps || !caps.has(wire.capability) || wireStatePoisonedT(ud, wire.capability) || !wire.state) {
					return sendJsonFromT(0, null);
				}
				const state = ensureWireStateT(ws, ud, wire);
				if (state == null) return sendJsonFromT(0, null);
				// From here the payloads are pinned: the batch encode is application
				// code handed the whole array, and a decline falls back to per-entry
				// encodes that must see what the batch attempt saw. Handed to the codec
				// directly rather than copied into a second array.
				const datas = new Array(count);
				for (let i = 0; i < count; i++) datas[i] = entries[i].data;
				const schemaVersion = versionByte(typeof state.schemaVersion === 'number' ? state.schemaVersion : wire.schemaVersion, caps.has(WIRE_NO_SEQ_CAP));
				const payload = wire.encode(event + '-batch', { updates: datas }, state);
				if (payload == null) {
					let result = 1;
					for (let i = 0; i < count; i++) {
						const p = wire.encode(event, datas[i], state);
						if (p == null) { result = sendOutboundT(ws, bodies ? bodies[i] + '}' : prefix + envelopeData(datas[i]) + '}'); continue; }
						if (!isUint8Array(p)) throw new TypeError('sendWireBatch: wire.encode must return Uint8Array or null');
						const id = ensureWireIdT(ws, ud, topic);
						if (id === -1) { poisonWireStateT(ws, ud, wire.capability); return sendJsonFromT(i, datas); }
						result = sendOutboundBinaryT(ws, buildBinaryFrame(schemaVersion, id, 0, p), true, topic);
						if (result === 2) { poisonWireStateT(ws, ud, wire.capability); return sendJsonFromT(i + 1, datas, 2); }
					}
					return result;
				}
				if (!isUint8Array(payload)) throw new TypeError('sendWireBatch: wire.encode must return Uint8Array or null');
				const id = ensureWireIdT(ws, ud, topic);
				if (id === -1) {
					poisonWireStateT(ws, ud, wire.capability);
					return sendJsonFromT(0, datas);
				}
				const result = sendOutboundBinaryT(ws, buildBinaryFrame(schemaVersion, id, 0, payload), true, topic);
				if (result === 2) poisonWireStateT(ws, ud, wire.capability);
				return result;
			} finally {
				deliveryAuthorization.finish(fanout);
			}
		},
		sendCoalesced(ws, { key, topic, event, data }) {
			// Production's primitive on real uWS backpressure: one pending value
			// per key, latest wins, flushed now and again on every drain.
			const prefix = '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
			let userData;
			try { userData = ws.getUserData(); }
			catch { closedWsAbortsT++; return; }
			let pending = userData[WS_COALESCED];
			if (!pending) {
				pending = new CoalescedQueue();
				userData[WS_COALESCED] = pending;
			}
			if (pending.size >= MAX_COALESCED_KEYS_PER_CONNECTION && !pending.has(key)) {
				const oldest = pending.keys().next().value;
				pending.delete(oldest);
			}
			const entry = { topic, event, data, prefix };
			pending.set(key, entry);
			if (pending.awaitingDrain !== true) flushCoalescedForT(ws, entry, key);
		},
		relayCoalesced(topic, event, data, coalesceKey, options) {
			const onCommit = readCommitHook(options, 'relayCoalesced');
			// As production: names are validated in every mode, and with no
			// sibling to reach (no simulated cluster) the call does nothing.
			esc(topic);
			esc(event);
			const key = coalesceKey == null ? '' : '' + coalesceKey;
			if (!onPublishT) {
				if (onCommit !== undefined) {
					if (deliveryAuthorization.deciding) deliveryAuthorization.deferOperation(() => onCommit({ relayed: false }));
					else onCommit({ relayed: false });
				}
				return false;
			}
			const json = envelopeData(data);
			if (deliveryAuthorization.deciding) {
				deliveryAuthorization.deferOperation(() => {
					onPublishT({ kind: 'coalesced', topic, event, key, json });
					if (onCommit !== undefined) onCommit({ relayed: true });
				});
				return true;
			}
			onPublishT({ kind: 'coalesced', topic, event, key, json });
			if (onCommit !== undefined) onCommit({ relayed: true });
			return true;
		},
		sendTo(filter, topic, event, data, options) {
			if (!checkSendFilter(filter, wsConnections)) return 0;
			void options; // Platform-shape parity; the test server configures no compressor.
			const msg = envelope(topic, event, data);
			// Filter pass first, sends after: the egress decision is pre-hoc
			// over the whole recipient set - as production.
			const targets = [];
			for (const ws of wsConnections) {
				let userData;
				try { userData = ws.getUserData(); }
				catch { closedWsAbortsT++; continue; }
				const decision = filter(userData);
				if (decision && typeof decision.then === 'function') {
					if (!sendToAsyncWarnedT) {
						sendToAsyncWarnedT = true;
						console.error(
							'[adapter-uws/testing] platform.sendTo filter returned a Promise; treating as fail-closed.\n' +
							'  Resolve filter inputs into userData from your `upgrade` hook so the\n' +
							'  filter can read them synchronously.\n' +
							'  See: https://svti.me/sendto-async'
						);
					}
					continue;
				}
				if (decision) targets.push(ws);
			}
			if (targets.length === 0) return 0;
			let egressTenant = null;
			if (egressAccountT.enabled) {
				egressTenant = egressTenantForT(topic);
				if (!egressAccountT.admit(topic, egressTenant, 1, targets.length)) return 0;
			}
			let count = 0;
			const msgCache = deliveryAuthorization.cache();
			const fanout = deliveryAuthorization.begin();
			try {
				for (const ws of targets) {
					sendOutboundT(ws, msg, true, OUTBOUND_APPLICATION, msgCache);
					count++;
				}
			} finally {
				deliveryAuthorization.finish(fanout);
			}
			chargeEgressT(topic, egressTenant, 1, count, chargeableBytes(msg, count));
			return count;
		},
		adviseReconnect(options) {
			const windowMs = options && typeof options.windowMs === 'number' && options.windowMs > 0
				? Math.floor(options.windowMs) : 0;
			if (windowMs <= 0) return 0;
			const afterMs = options && typeof options.afterMs === 'number' && options.afterMs > 0
				? Math.floor(options.afterMs) : 0;
			const doClose = !options || options.close !== false;
			const filter = options && typeof options.filter === 'function' ? options.filter : null;
			const frame = afterMs > 0
				? '{"type":"reconnect","afterMs":' + afterMs + ',"windowMs":' + windowMs + '}'
				: '{"type":"reconnect","windowMs":' + windowMs + '}';
			// Filter pass over the snapshot first, sends after - as production.
			const targets = [];
			for (const ws of [...wsConnections]) {
				let userData;
				try { userData = ws.getUserData(); }
				catch { closedWsAbortsT++; continue; }
				if (filter) {
					const decision = filter(userData);
					if (decision && typeof decision.then === 'function') continue;
					if (!decision) continue;
				}
				targets.push(ws);
			}
			let count = 0;
			for (const ws of targets) {
				sendOutboundT(ws, frame, true, OUTBOUND_CONTROL);
				if (doClose && typeof ws.end === 'function') { try { deliveryAuthorization.end(ws, 1001, 'Server draining'); } catch { closedWsAbortsT++; } }
				count++;
			}
			// Operator-lane egress: no topic, no tenant, outside every ceiling.
			if (count > 0) chargeEgressT(null, null, 1, count, chargeableBytes(frame, count));
			return count;
		},
		get connections() { return wsConnections.size; },
		get processId() {
			if (processIdT === null) processIdT = randomUuid();
			return processIdT;
		},
		get assertions() { return readAssertionCounts(); },
		get closedWsAborts() { return closedWsAbortsT; },
		// PII-free transport-layer snapshot, mirroring the production platform.
		// Scalar pressure signals and package versions only (topPublishers is
		// omitted; topic names can embed ids). svelte-realtime's introspect()
		// composes this under a `transport` key when present.
		introspect() {
			const p = platform.pressure;
			return {
				connections: platform.connections,
				closedWsAborts: platform.closedWsAborts,
				protection: platform.protection,
				maxPayloadLength: platform.maxPayloadLength,
				versions: { ...runtimeVersionInfo },
				pressure: {
					sampledAt: p.sampledAt ?? null,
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
					egress: {
						deliveries: p.egress.deliveries,
						bytes: p.egress.bytes,
						refusedTopic: p.egress.refusedTopic,
						refusedTenant: p.egress.refusedTenant
					}
				},
				assertions: Object.fromEntries(platform.assertions),
				diagnostics: {
					retained: divergenceDiagnosticsT.size,
					recent: divergenceDiagnosticsT.list()
				}
			};
		},
		diagnostic(diagnosticId) { return divergenceDiagnosticsT.get(diagnosticId); },
		subscribers(topic) { return app.numSubscribers(topic); },
		// Mirror production handler.js: walk the local subscriber set so
		// per-subscriber culling / backpressure paths are exercised by
		// createTestServer-based suites.
		forEachSubscriber(topic, fn) {
			for (const ws of wsConnections) {
				const ud = ws.getUserData();
				const subs = ud[WS_SUBSCRIPTIONS];
				if (subs && subs.has(topic)) fn(ws, ud);
			}
		},
		// Mirror production: report the ENFORCED numeric cap and a constant-time
		// bufferedAmount so test code can exercise the same backpressure-
		// aware branches it uses in production.
		get maxPayloadLength() { return maxPayloadLength; },
		bufferedAmount(ws) {
			try { return ws.getBufferedAmount() + deliveryAuthorization.pendingBytes(ws); } catch { return 0; }
		},
		async subscribe(ws, topic) {
			// Same contract as production platform.subscribe: runs the
			// user's hook chain before the actual ws.subscribe so
			// server-side test code that subscribes a connection on the
			// user's behalf inherits the centralized auth gate. Returns
			// null on success, denial reason string on failure. Awaits the
			// user hook so async hooks gate correctly.
			// Server-side caller: trust non-ASCII topics (matches platform.subscribe in production).
			if (!isValidWireTopic(topic, true)) return 'INVALID_TOPIC';
			let ud;
			try { ud = ws.getUserData(); }
			catch { closedWsAbortsT++; return null; }
			const subs = ud[WS_SUBSCRIPTIONS];
			if (!(subs instanceof Set)) return 'INVALID_TOPIC';
			if (isSettledSubscriptionRegistry(subs)) {
				closedWsAbortsT++;
				return null;
			}
			const held = subs.has(topic);
			if (held && !membershipUnconfirmed(ud, topic)) {
				confirmServerGrant(subs, topic);
				return null;
			}
			if (exceedsSubscriptionCap({ held, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) return 'RATE_LIMITED';
			// Track this subscribe across its authorization await. A revocation
			// landing in that gap cannot remove a subscription that does not exist
			// yet, so unsubscribe tombstones the in-flight attempt and the landing
			// below discards the grant instead of installing it. Same primitive as
			// the production runtime - without it an app's ban logic verified
			// against this server passes while the equivalent production path is
			// the one that was fixed.
			// In-flight authorization is bounded before the hook await, the same
			// bound production applies: pending attempts are live hook work the
			// landed cap cannot see.
			const pending = pendingSubscribeTotal(ud);
			if (exceedsPendingSubscribeCap({ pending, max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) return 'RATE_LIMITED';
			if (!canSubscribeImmediately(topic, handler, held, pending)) {
				const token = beginPendingSubscribe(ud, topic, held);
				const denial = await runUserSubscribeGateT(ws, topic, 'platform');
				// A closed socket is a counted abort on the programmatic path.
				if (isSettledSubscriptionRegistry(subs) || (denial !== null && isSubscriptionSettled(ws))) {
					settlePendingSubscribe(ud, topic, token);
					closedWsAbortsT++;
					return null;
				}
				if (denial !== null) {
					// The hook denied, but it may have installed tracked membership
					// (a plugin join) before deciding, and a revocation may have tombstoned
					// this attempt mid-await. Settling blindly here left that membership
					// standing: the held branch below defers to a sibling attempt still in
					// flight, so when that sibling's hook denies too, every attempt leaves
					// through this exit and nothing remains to judge the membership.
					if (settleDeniedSubscribe(ud, topic, token, subs.has(topic)) === 'deny-unwind') {
						unwindRevokedMembership(ws, topic);
						runUnsubscribeHook(handler.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
					}
					return denial;
				}
				if (subs.has(topic)) {
					// Held is not enough when this attempt was revoked mid-await and
					// its own hook installed the membership (a plugin join): read the
					// provenance, and unwind a grant no live authority backs.
					const heldVerdict = settleHeldSubscribe(ud, topic, token);
					if (heldVerdict === 'ack') { confirmServerGrant(subs, topic); return null; }
					if (heldVerdict === 'deny-unwind') {
						unwindRevokedMembership(ws, topic);
						runUnsubscribeHook(handler.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
					}
					return 'FORBIDDEN';
				}
				if (isClosePending(ws)) { settlePendingSubscribe(ud, topic, token); return null; }
				if (exceedsSubscriptionCap({ held: subs.has(topic), size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) { settlePendingSubscribe(ud, topic, token); return 'RATE_LIMITED'; }
				// Revoked while parked: discard the grant rather than installing it.
				if (!settlePendingSubscribe(ud, topic, token, true)) return 'FORBIDDEN';
			} else if (isClosePending(ws)) return null;
			try { ws.subscribe(topic); }
			catch { closedWsAbortsT++; return null; }
			confirmServerGrant(subs, topic);
			addLogicalSubscription(subs, topic, true);
			if (!isClosePending(ws)) {
				const sharedEntry = resolveSharedTopicOnSubscribeT(topic);
				if (sharedEntry !== undefined) joinCohortT(ws, ud, topic, sharedEntry);
			}
			return null;
		},
		// `opts`, not `options`: the enclosing createTestServer(options) is in scope
		// here, and shadowing it invites a future config read from the caller's
		// object instead.
		async checkSubscribe(ws, topic, opts) {
			// Ordinary callers are trusted server code. Observer-mode callers are
			// fed client-named snapshot topics, so mirror the configured wire
			// alphabet rather than silently accepting a larger topic space.
			if (!isValidWireTopic(topic, opts && opts.requireGrant ? ALLOW_NON_ASCII_TOPICS_T : true)) {
				return 'INVALID_TOPIC';
			}
			// `requireGrant` is the observer-lane mode - "may this connection see
			// what it already holds?" - and it must not be the default, because the
			// ordinary use of this method gates BEFORE a grant exists. Same shared
			// predicate and same precedence as the production runtime: an app
			// asserting its own tenancy boundary against this server must not get
			// the opposite answer from the one production would give.
			const requireGrant = Boolean(opts && opts.requireGrant);
			let observerRequiresMembership = false;
			if (requireGrant) {
				observerRequiresMembership = requiresObserverMembership(handler.subscribe, handler.subscribeBatch);
				let granted;
				try { const ud = ws.getUserData(); granted = membershipUnconfirmed(ud, topic) ? null : ud[WS_SUBSCRIPTIONS]; }
				catch { closedWsAbortsT++; return 'FORBIDDEN'; }
				if (deniesUngrantedObserve(SUBSCRIBE_AUTHZ_T, observerRequiresMembership, granted, topic)) {
					return 'FORBIDDEN';
				}
			}
			const denial = await runUserSubscribeGateT(ws, topic, requireGrant ? 'observer' : 'check');
			if (denial !== null) return denial;
			if (requireGrant) {
				// Re-read after the async hook: a grant revoked inside that await must
				// not produce an allow answer after it is gone.
				let granted;
				try { const ud = ws.getUserData(); granted = membershipUnconfirmed(ud, topic) ? null : ud[WS_SUBSCRIPTIONS]; }
				catch { closedWsAbortsT++; return 'FORBIDDEN'; }
				if (deniesUngrantedObserve(SUBSCRIBE_AUTHZ_T, observerRequiresMembership, granted, topic)) {
					return 'FORBIDDEN';
				}
			}
			return null;
		},
		authorizeWireSubscribe(mode = 'legacy') {
			// Mirror production: arm wire-subscribe authorization at runtime.
			if (mode !== 'legacy' && mode !== 'strict') {
				throw new TypeError("authorizeWireSubscribe mode must be 'legacy' or 'strict'");
			}
			const first = !SUBSCRIBE_AUTHZ_T;
			SUBSCRIBE_AUTHZ_T = true;
			if (mode === 'strict') SUBSCRIBE_AUTHZ_STRICT_T = true;
			if (first) {
				for (const raw of wsConnections) {
					recheckWireSubscriptions(raw, !SUBSCRIBE_AUTHZ_STRICT_T && hasUserSubscribeHookT(),
						(socket, topic) => platform.unsubscribe(socket, topic),
						(topic, ref) => sendDeniedT(raw, topic, ref, 'FORBIDDEN'));
				}
			}
			return SUBSCRIBE_AUTHZ_STRICT_T ? 'strict' : 'legacy';
		},
		unsubscribe(ws, topic) {
			let ud;
			try { ud = ws.getUserData(); }
			catch { closedWsAbortsT++; return false; }
			const subs = ud[WS_SUBSCRIPTIONS];
			// Cancel any subscribe for this topic parked in its authorization await.
			// Taken BEFORE the membership early-return below, because the racing
			// case is precisely "not a member yet" - returning false there without
			// tombstoning is the silent no-op that lets a revoked connection end up
			// subscribed anyway. `true` here is the truthful answer for a revoke
			// that cancelled an in-flight grant.
			const cancelledInFlight = tombstonePendingSubscribe(ud, topic);
			// Release any observer tap derived from this topic, as production does:
			// presence and cursor keep their tap alive across a participant leave
			// and drop it only on socket close, so a revocation that left it in
			// place kept delivering the roster and every peer's cursor position to
			// a client that had just been kicked. Also before the early return -
			// revoking a topic must release its taps whether or not the primary
			// membership is still present.
			releaseDerivedSubscriptions(ws, topic);
			// Withdraw WRITE access with read access, as production does: the
			// `game` lane carries no topic and publishes to whatever binding the
			// connection holds, so a kick that left the binding behind kept the
			// kicked sender publishing into the room.
			if (ud[WS_PUBLISH_GRANT] === topic) ud[WS_PUBLISH_GRANT] = undefined;
			if (!(subs instanceof Set) || !subs.has(topic)) return cancelledInFlight;
			try { ws.unsubscribe(topic); }
			catch { closedWsAbortsT++; return false; }
			removeLogicalSubscription(subs, topic);
			platform[WS_COHORT_LEAVE](ws, ud, topic);
			runUnsubscribeHook(handler.unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
			return true;
		},
		// Client-publish authorization (the `game` lane), mirroring the
		// production platform. grantPublish binds a connection to exactly one
		// topic it may publish to via a topicless `game` frame; the wire handler
		// derives the topic from this binding, so a client can never publish to a
		// room it was not granted. See src/runtime/handler/platform.js for the
		// production contract.
		grantPublish(ws, topic) {
			if (!isValidWireTopic(topic, true)) return false;
			let ud;
			try { ud = ws.getUserData(); } catch { closedWsAbortsT++; return false; }
			ud[WS_PUBLISH_GRANT] = topic;
			return true;
		},
		revokePublish(ws) {
			let ud;
			try { ud = ws.getUserData(); } catch { return false; }
			if (ud[WS_PUBLISH_GRANT] === undefined) return false;
			ud[WS_PUBLISH_GRANT] = undefined;
			return true;
		},
		publishGrant(ws) {
			let ud;
			try { ud = ws.getUserData(); } catch { return null; }
			return ud[WS_PUBLISH_GRANT] ?? null;
		},
		publishGame(senderWs, topic, event, data, id) {
			if (deliveryAuthorization.deciding) {
				const compact = capCountsT.has(GAME_FANOUT_CAP) && hasGameFanoutRecipient(gameFanoutSocketsT.size > 0 ? gameFanoutSocketsT : wsConnections, senderWs, topic, wireStatePoisonedT);
				const captured = prepareGamePublish('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":', event, data, id, compact);
				captured.epoch = readPublishEpoch(this, topic, topicEpochValue);
				deliveryAuthorization.deferOperation(() => publishGameToRoom(senderWs, topic, event, data, id, captured));
				return { seq: null, delivered: 0 };
			}
			return publishGameToRoom(senderWs, topic, event, data, id, null);
		},
		batch(messages, options) {
			const { entries, onCommit } = snapshotBatchEntries(messages, options, undefined, wsConnections);
			if (deliveryAuthorization.deciding) {
				const captured = entries.map(({ topic, event, message, options }) => {
					let snap = options;
					if ((snap == null || (snap.seq !== false && snap.seq !== null)) && snap?.epoch == null) {
						snap = { ...(snap || {}), epoch: readPublishEpoch(this, topic, topicEpochValue) };
					}
					return { topic, event, data: message.data, options: snap };
				});
				captureDeferredBodies(captured, ({ topic, event, data }) => envelopeBody(topic, event, data));
				const deferredOpts = onCommit === undefined ? undefined : { onCommit };
				deliveryAuthorization.deferOperation(() => builtinBatch.call(platform, captured, deferredOpts));
				return captured.map((message) => app.numSubscribers(message.topic) > 0);
			}
			const bodies = deferredBodies(messages);
			if (bodies) {
				for (let i = 0; i < entries.length; i++) rememberPreparedBody(entries[i].options ??= {}, bodies[i]);
			}
			const fanout = deliveryAuthorization.begin();
			try {
				/** @type {unknown[] | null} */
				let commitErrors = null;
				const results = entries.map(({ topic, event, message }, i) => {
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
					return builtinPublish.call(platform, topic, event, data, snap);
				});
				throwCommitErrors(commitErrors);
				return results;
			} finally {
				deliveryAuthorization.finish(fanout);
			}
		},
		publishBatched(messages, options) {
			const onCommit = readCommitHook(options, 'publishBatched');
			if (!Array.isArray(messages) || messages.length === 0) return;
			const compressOptIn = !!(options && options.compress === true);
			messages = collapseByCoalesceKey(messages);
			if (messages.length === 0) return;
			const snapshots = snapshotBatchOptions(messages, 'publishBatched');
			if (deliveryAuthorization.deciding) {
				const captured = messages.map((message, i) => {
					let snap = snapshots[i];
					if ((snap == null || (snap.seq !== false && snap.seq !== null)) && snap?.epoch == null) {
						snap = { ...(snap || {}), epoch: readPublishEpoch(this, message.topic, topicEpochValue) };
					}
					return { topic: message.topic, event: message.event, data: message.data, options: snap };
				});
				captureDeferredBodies(captured, ({ topic, event, data }) => envelopeBody(topic, event, data));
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
				let batchTopics = null;
				if (!allSameTopic) {
					batchTopics = new Set();
					for (let i = 0; i < messages.length; i++) batchTopics.add(messages[i].topic);
				}
				const connCount = wsConnections.size;
				const hoistPeers = allSameTopic ? capCountsT.count(BATCH_HOIST_CAP) : 0;
				const singleTopicO1 = allSameTopic
					&& !deliveryAuthorization.armed
					&& (connCount === 0
						|| (capCountsT.count('batch') >= connCount
							&& (hoistPeers === 0 || hoistPeers >= connCount)));
				if (singleTopicO1) {
					anyHoistPeer = connCount > 0 && hoistPeers >= connCount;
					allHoistPeers = true;
				} else {
					for (const ws of wsConnections) {
						const ud = ws.getUserData();
						const subs = ud[WS_SUBSCRIPTIONS];
						if (!subs || subs.size === 0) continue;
						let touchesAny = false;
						if (allSameTopic) {
							touchesAny = subs.has(firstTopic);
						} else {
							let touchesAll = true;
							for (const t of batchTopics) {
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
					if (egressAccountT.enabled && !admitBatchEgressT(messages, null)) return;
					const prepared = prepareBatchPublications(messages, envelopeBody);
					/** @type {unknown[] | null} */
					let commitErrors = null;
					for (let i = 0; i < prepared.length; i++) {
						const m = prepared[i];
						const snap = snapshots[i];
						const perCommit = snap?.onCommit;
						const per = markAdmitted(snap ? { ...snap } : {}, m.body);
						if (onCommit !== undefined || perCommit !== undefined) {
							if (commitErrors === null) commitErrors = [];
							const errs = commitErrors;
							per.onCommit = (commit) => {
								runBatchEntryCommits(
									perCommit,
									onCommit,
									commit,
									onCommit !== undefined ? { index: i, topic: m.topic, event: m.event, data: m.data, relayed: commit.relayed, seq: commit.seq } : undefined,
									errs
								);
							};
						}
						builtinPublish.call(platform, m.topic, m.event, m.data, per);
					}
					throwCommitErrors(commitErrors);
					return;
				}
				const recipients = app.numSubscribers(messages[0].topic);
				const gateArmed = egressAccountT.enabled;
				let egressTenant = null;
				if (gateArmed) {
					if (allSameTopic) {
						egressTenant = egressTenantForT(firstTopic);
						if (!egressAccountT.admit(firstTopic, egressTenant, messages.length, messages.length * recipients)) return;
					} else if (!admitBatchEgressT(messages, recipients)) return;
				}
				const batchBodies = deferredBodies(messages);
				const events = new Array(messages.length);
				for (let i = 0; i < messages.length; i++) {
					const m = messages[i];
					const topic = m.topic;
					events[i] = { topic, env: batchBodies ? batchBodies[i] : envelopeBody(topic, m.event, m.data), seq: null, epoch: null };
				}
				for (let i = 0; i < events.length; i++) {
					const entry = events[i];
					const seq = stampSeq(snapshots[i], topicSeqs, entry.topic);
					const epoch = seq !== null ? (snapshots[i]?.epoch ?? readPublishEpoch(this, entry.topic, topicEpochValue)) : null;
					const body = entry.env;
					const env = completeSerializedEnvelope(body, seq, snapshots[i]?.jitterMs, epoch);
					entry.env = env;
					entry.seq = seq;
					entry.epoch = epoch;
					chargeEgressT(entry.topic,
						gateArmed ? (allSameTopic ? egressTenant : egressTenantForT(entry.topic)) : null,
						1, recipients, chargeableBytes(env, recipients));
					if (resumeBuffersT.size > 0) captureResumeFrameT(entry.topic, seq, env, epoch);
				}
				let relayedBatch = false;
				if (onPublishT) {
					const relayed = [];
					for (let i = 0; i < events.length; i++) {
						const o = snapshots[i];
						if (!o || o.relay !== false) relayed.push({ topic: events[i].topic, env: events[i].env, seq: events[i].seq, epoch: events[i].epoch });
					}
					if (relayed.length > 0) {
						onPublishT({ kind: 'publishBatched', events: relayed, compress: false });
						relayedBatch = true;
					}
				}
				const mixedHoist = allSameTopic && anyHoistPeer && !allHoistPeers;
				const targetSlice = events.map((entry) => entry.env);
				const hoistedEvent = allSameEvent ? firstEvent : null;
				if (chaos.scenario !== null || mixedHoist) {
					let batchEnv = null;
					let hoistedEnv = null;
					let batchCache = null;
					let hoistedCache = null;
					for (const ws of wsConnections) {
						if (isClosePending(ws)) continue;
						let ud;
						try { ud = ws.getUserData(); } catch { continue; }
						const subs = ud[WS_SUBSCRIPTIONS];
						if (!subs || subs.size === 0) continue;
						let receives = false;
						if (allSameTopic) {
							receives = subs.has(firstTopic);
						} else {
							for (const t of batchTopics) {
								if (subs.has(t)) { receives = true; break; }
							}
						}
						if (!receives) continue;
						const caps = ud[WS_CAPS];
						const wantsHoist = allSameTopic && Boolean(caps && caps.has(BATCH_HOIST_CAP));
						let frame;
						let cache;
						if (wantsHoist) {
							if (hoistedEnv === null) {
								hoistedEnv = wrapBatchEnvelopes(targetSlice, firstTopic, hoistedEvent);
								hoistedCache = hoistedEnv.map(() => deliveryAuthorization.cache());
							}
							frame = hoistedEnv;
							cache = hoistedCache;
						} else {
							if (batchEnv === null) {
								batchEnv = wrapBatchEnvelopes(targetSlice);
								batchCache = batchEnv.map(() => deliveryAuthorization.cache());
							}
							frame = batchEnv;
							cache = batchCache;
						}
						for (let i = 0; i < frame.length; i++) {
							sendOutboundT(ws, frame[i], false, OUTBOUND_APPLICATION, cache[i]);
						}
					}
				} else {
					const fanoutTopic = firstTopic;
					const sharedBatchEnv = (allSameTopic && anyHoistPeer)
						? wrapBatchEnvelopes(targetSlice, firstTopic, hoistedEvent)
						: wrapBatchEnvelopes(targetSlice);
					for (const payload of sharedBatchEnv) {
						deliveryAuthorization.publish(app, wsConnections, fanoutTopic, payload, false, false);
					}
				}
				/** @type {unknown[] | null} */
				let commitErrors = null;
				for (let i = 0; i < events.length; i++) {
					const o = snapshots[i];
					const perCommit = o?.onCommit;
					if (onCommit === undefined && perCommit === undefined) continue;
					if (commitErrors === null) commitErrors = [];
					const entryRelayed = relayedBatch && (!o || o.relay !== false);
					const seq = events[i].seq;
					runBatchEntryCommits(
						perCommit,
						onCommit,
						perCommit !== undefined ? { relayed: entryRelayed, seq } : undefined,
						onCommit !== undefined ? { index: i, topic: events[i].topic, event: messages[i].event, data: messages[i].data, relayed: entryRelayed, seq } : undefined,
						commitErrors
					);
				}
				throwCommitErrors(commitErrors);

			} finally {
				deliveryAuthorization.finish(operation);
			}
		},
		request(ws, event, data, options) {
			return requestSocketT(ws, event, data, options, null);
		},
		// Broadcast-request to every local subscriber of `topic`; partial success
		// (a timed-out / errored / closed socket -> { ok:false, error }). Mirrors
		// the production platform.requestTopic.
		requestTopic(topic, event, data, options) {
			const timeoutMs = (options && options.timeoutMs) || 5000;
			const targets = [];
			for (const ws of wsConnections) {
				let ud;
				try { ud = ws.getUserData(); } catch { continue; }
				const subs = ud[WS_SUBSCRIPTIONS];
				if (subs && subs.has(topic)) targets.push(ws);
			}
			let requests;
			const fanout = deliveryAuthorization.begin();
			try {
				requests = targets.map((ws) =>
					requestSocketT(ws, event, data, { timeoutMs }, topic)
						.then((reply) => ({ ok: true, reply }))
						.catch((err) => ({ ok: false, error: (err && err.message) ? err.message : String(err) })));
			} finally {
				deliveryAuthorization.finish(fanout);
			}
			return Promise.all(requests);
		},
		topic(name) {
			if (!_topicHelperCache) _topicHelperCache = createTopicHelperCache(platform.publish);
			return _topicHelperCache(name);
		},
		/**
		 * Current generation of a topic's seq space, mirroring the production
		 * platform. Single worker: every topic shares the one process
		 * generation, so a resume hook comparing this to the client's
		 * presented epoch gap-fills on a match and cold-rehydrates on a
		 * mismatch (a value the live process never issued, e.g. after a
		 * restart).
		 * @param {string} topic
		 * @returns {number}
		 */
		topicEpoch(topic) {
			return topicEpochValue(topic);
		},
		/** Mirrors production bumpTopicEpoch: mint through the one shared epoch module. */
		bumpTopicEpoch: mintTopicEpoch,
		/**
		 * Live protection posture: `'normal'`, `'elevated'`, or `'siege'`.
		 * Mirrors the production platform getter; read-only.
		 */
		get protection() {
			return postureLevelT();
		},
		/**
		 * The metrics registry this server was handed, or `null`. Mirrors the
		 * production getter, which returns the registry the build resolved.
		 *
		 * The harness always accepted a registry as an INPUT and registered its
		 * own instruments against it; what it did not do was hand it back. So an
		 * app route doing the documented thing - a `/metrics` endpoint reading
		 * `platform.metrics` - found the member absent here and had to be tested
		 * against a different surface than the one it runs on, which is the one
		 * place that route cannot be exercised.
		 */
		get metrics() {
			return ensureBuiltInMetricsT();
		},
		/**
		 * Attach a live metrics registry at runtime, mirroring the production
		 * platform's `setMetrics(registry)`. Replays any pre-attach admission
		 * counters recorded before attachment. Idempotent for the same registry;
		 * replaces an untouched built-in registry; throws if a different
		 * configured registry is already active or if custom metrics were
		 * already registered on the built-in registry.
		 * @param {any} registry
		 */
		setMetrics(registry) {
			validateMetricsRegistry(registry);
			if (activeMetricsT === registry) return;
			if (activeMetricsT != null && !isBuiltInMetricsRegistry(activeMetricsT)) {
				throw new Error('Metrics registry is already configured');
			}
			if (lifecycleT === 'closed') throw new Error('Test server is closed');
			if (activeMetricsT != null && hasBuiltInUserMetrics(activeMetricsT)) {
				throw new Error(
					'Cannot replace the built-in metrics registry after metrics were registered on platform.metrics. ' +
					'Call platform.setMetrics(registry) before registering instruments on platform.metrics, or pass { metrics } to createTestServer().'
				);
			}
			bindMetricsT(registry);
		},
		/**
		 * The merged metrics document, as production's single-process path
		 * produces it. Uses the built-in registry lazily when none was supplied.
		 *
		 * @returns {Promise<string>}
		 */
		metricsSnapshot() {
			const active = ensureBuiltInMetricsT();
			const samples = readMetricMirror(metricMirrorT);
			if (isBuiltInMetricsRegistry(active)) {
				const custom = readBuiltInCustomSamples(active);
				for (let i = 0; i < custom.length; i++) samples.push(custom[i]);
			}
			return Promise.resolve(mergeSamples(
				[{ worker: 0, samples }],
				{ expected: 1, degraded: false }
			));
		},
		/**
		 * Minimal pressure snapshot mirroring production's shape. This
		 * harness has no live sampler, so the base reason is always `'NONE'`
		 * (an idle worker); the protection posture layers `'CAPACITY'` on
		 * top exactly as the production sampler does. Enough for tests that
		 * assert on `pressure.reason` under a pinned posture.
		 */
		get pressure() {
			const reason = applyCapacityReason('NONE', postureLevelT());
			// No sampler, so publishRateFor never has a window to answer from.
			return Object.defineProperty({
				// The harness never runs the sampler. Its sampled numbers stay
				// at their initial values even while the HTTP count changes.
				sampledAt: null,
				stale: false,
				active: reason !== 'NONE',
				value: 0,
				subscriberRatio: 0,
				publishRate: 0,
				memoryMB: 0,
				reason,
				psi: null,
				cpuThrottle: null,
				get inflightRequests() { return http.inflightRequests; },
				baseReason: 'NONE',
				get protection() { return postureLevelT(); },
				maxBufferedBytes: 0,
				backpressuredConnections: 0,
				droppedFrames: 0,
				droppedBytes: 0,
				// LIVE CUMULATIVE totals since server start, not a sampled
				// window: this harness runs no sampler, and event-driven exact
				// totals are what a test asserting on the charge math needs.
				// Production's slice is per sample window; sampledAt above is
				// the field that says which reading you are holding.
				egress: {
					deliveries: egressLiveT.deliveries,
					bytes: egressLiveT.bytes,
					refusedTopic: egressLiveT.refusedTopic,
					refusedTenant: egressLiveT.refusedTenant
				},
				topPublishers: []
			}, 'publishRateFor', NO_SAMPLER_PUBLISH_RATE);
		},
		/**
		 * Test-only seam: move the live protection level on a running
		 * server (parallel to `__chaos`). `get protection()` stays
		 * read-only; this is the mutation path used to drive a transition
		 * under an already-open connection. Pass `null` to clear the
		 * override and fall back to the posture's own level.
		 *
		 * @param {'normal' | 'elevated' | 'siege' | null} level
		 */
		__setProtection(level) {
			forcedLevelT = (level === 'normal' || level === 'elevated' || level === 'siege')
				? level
				: null;
		},
		/**
		 * Test-only seam: advance the automatic protection posture by one
		 * pressure sample so live integration tests can drive escalation and
		 * recovery deterministically without a wall-clock sampler timer.
		 *
		 * @param {{ active?: boolean }} [snapshot]
		 * @returns {{ level: 'normal' | 'elevated' | 'siege', rejectedPerSecond: number }}
		 */
		__tickProtection(snapshot = { active: false }) {
			activePostureT?.tick({ active: snapshot?.active === true });
			return activePostureT !== null
				? { level: activePostureT.level, rejectedPerSecond: activePostureT.rejectedPerSecond }
				: { level: 'normal', rejectedPerSecond: 0 };
		},
		/**
		 * Test-only seam: move the lifecycle state the readiness route reports on,
		 * without tearing the server down (the returned `close()` also moves it).
		 *
		 * Boolean, because that is the transition a readiness test drives: `true`
		 * is `draining`, `false` puts the instance back in rotation as `ready`.
		 * The `starting` state is not reachable through this seam - it is the boot
		 * window, and the only honest way to observe it is from an `init` hook
		 * while the server is genuinely in it.
		 * @param {boolean} value
		 */
		__setDraining(value) {
			if (lifecycleT === 'closed') return;
			lifecycleT = value === true ? 'draining' : 'ready';
		},
		/**
		 * Activate or clear a chaos / fault-injection scenario. See
		 * `createChaosState` in `src/runtime/utils.js` for the supported shapes.
		 * Pass `null` to reset; the harness returns to its zero-overhead
		 * fast paths.
		 *
		 * Continuous scenarios (`drop-outbound`, `slow-drain`, `ipc-reorder`)
		 * are stored on the chaos state and consulted on every outbound
		 * frame. The `worker-flap` scenario is a one-shot trigger handled
		 * here directly: it closes every currently-live WS connection with
		 * the configured code/reason and returns; it does NOT change the
		 * continuous chaos state, so an active drop-outbound or
		 * ipc-reorder survives a flap.
		 */
		__chaos(cfg) {
			if (cfg && cfg.scenario === 'worker-flap') {
				const code = typeof cfg.code === 'number' ? cfg.code : 1012;
				const reason = typeof cfg.reason === 'string' ? cfg.reason : 'worker restart';
				// Checked once, here, so a code the wire cannot carry is the
				// caller's TypeError rather than a throw swallowed per socket
				// below, which would leave every connection open.
				closeFrameReason(code, reason);
				// Snapshot first - end() removes the entry from
				// wsConnections via the close handler, which would mutate
				// the Set we are iterating. We use ws.end(code, reason)
				// rather than ws.close() so the client receives a clean
				// close frame with the configured code; ws.close() drops
				// the underlying socket and the client sees 1006 instead.
				const targets = Array.from(wsConnections);
				for (const ws of targets) {
					try { deliveryAuthorization.end(ws, code, reason); } catch {}
				}
				return;
			}
			chaos.set(cfg);
		},
		/**
		 * Sim-only: inject a relayed frame from another worker, mirroring the
		 * production handler's relayPublish / relayPublishBatched. The originating
		 * worker already stamped the per-topic seq into each envelope, so this
		 * re-publishes the pre-built envelope(s) via the app's fan-out with NO
		 * re-stamp and NO re-relay (it never re-enters platform.publish, so the
		 * cross-worker delivery cannot loop). The publishBatched path re-runs the
		 * allSeeAll / everyoneCapable detection against THIS server's own
		 * subscriber + capability set, so a worker with a different cap profile can
		 * take the slow path even when the originator took the fast path. The in-memory
		 * app models no compressor, so a carried `compress` intent is intentionally a
		 * no-op here (it is threaded through the relay only for IPC-frame-shape parity).
		 *
		 * @param {{ kind?: string, topic?: string, envelope?: string, compress?: boolean,
		 *   seq?: number | null, capability?: string, event?: string, data?: any,
		 *   events?: Array<{ topic: string, env: string }> }} frame
		 */
		__relayReceive(frame) {
			if (!frame) return;
			// One scope for the whole relayed receive, as production.
			const fanout = deliveryAuthorization.begin();
			try {
				if (frame.kind === 'publishBatched') {
					const events = frame.events;
					if (!Array.isArray(events) || events.length === 0) return;
					if (typeof events[0].topic !== 'string' || typeof events[0].env !== 'string') return;
					const firstTopic = events[0].topic;
					let allSameTopic = true;
					for (let i = 1; i < events.length; i++) {
						if (events[i].topic !== firstTopic) { allSameTopic = false; break; }
					}
					let allSeeAll = true;
					let everyoneCapable = true;
					let anyHoistPeer = false;
					let allHoistPeers = allSameTopic;
					let batchTopics = null;
					if (!allSameTopic) {
						batchTopics = new Set();
						for (let i = 0; i < events.length; i++) batchTopics.add(events[i].topic);
					}
					for (const ws of wsConnections) {
						let ud;
						try { ud = ws.getUserData(); } catch { continue; }
						const subs = ud[WS_SUBSCRIPTIONS];
						if (!subs || subs.size === 0) continue;
						let touchesAny = false;
						if (allSameTopic) {
							touchesAny = subs.has(firstTopic);
						} else {
							let touchesAll = true;
							for (const t of batchTopics) {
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
					const epochAt = (i) => (typeof events[i].seq === 'number' && isReplayGenerationEpoch(events[i].epoch) ? events[i].epoch : null);
					if ((!allSameTopic && !allSeeAll) || !everyoneCapable) {
						if (resumeBuffersT.size > 0) for (let i = 0; i < events.length; i++) captureResumeFrameT(events[i].topic, events[i].seq, events[i].env, epochAt(i));
						for (let i = 0; i < events.length; i++) publishJsonFanoutT(events[i].topic, events[i].env);
						return;
					}
					if (resumeBuffersT.size > 0) for (let i = 0; i < events.length; i++) captureResumeFrameT(events[i].topic, events[i].seq, events[i].env, epochAt(i));
					const fanoutTopic = allSameTopic ? firstTopic : events[0].topic;
					const mixedHoistR = allSameTopic && anyHoistPeer && !allHoistPeers;
					if (mixedHoistR) {
						const targetSlice = events.map((entry) => entry.env);
						let batchEnv = null;
						let hoistedEnv = null;
						let batchCache = null;
						let hoistedCache = null;
						for (const ws of wsConnections) {
							if (isClosePending(ws)) continue;
							let ud;
							try { ud = ws.getUserData(); } catch { continue; }
							const subs = ud[WS_SUBSCRIPTIONS];
							if (!subs || !subs.has(fanoutTopic)) continue;
							const caps = ud[WS_CAPS];
							const wantsHoist = allSameTopic && Boolean(caps && caps.has(BATCH_HOIST_CAP));
							let frame;
							let cache;
							if (wantsHoist) {
								if (hoistedEnv === null) {
									hoistedEnv = wrapBatchEnvelopes(targetSlice, firstTopic, null);
									hoistedCache = hoistedEnv.map(() => deliveryAuthorization.cache());
								}
								frame = hoistedEnv;
								cache = hoistedCache;
							} else {
								if (batchEnv === null) {
									batchEnv = wrapBatchEnvelopes(targetSlice);
									batchCache = batchEnv.map(() => deliveryAuthorization.cache());
								}
								frame = batchEnv;
								cache = batchCache;
							}
							for (let i = 0; i < frame.length; i++) {
								sendOutboundT(ws, frame[i], false, OUTBOUND_APPLICATION, cache[i]);
							}
						}
						return;
					}
					const relaySlice = events.map((entry) => entry.env);
					const sharedBatchEnv = (allSameTopic && anyHoistPeer)
						? wrapBatchEnvelopes(relaySlice, firstTopic, null)
						: wrapBatchEnvelopes(relaySlice);
					for (const payload of sharedBatchEnv) {
						deliveryAuthorization.publish(app, wsConnections, fanoutTopic, payload, false, false);
					}
					return;
				}
				if (frame.kind === 'coalesced') {
					if (typeof frame.topic !== 'string' || typeof frame.json !== 'string') return;
					let data;
					let parsed = false;
					const fullKey = frame.topic + '\0' + frame.key;
					platform.forEachSubscriber(frame.topic, (ws) => {
						if (!parsed) { data = JSON.parse(frame.json); parsed = true; }
						platform.sendCoalesced(ws, { key: fullKey, topic: frame.topic, event: frame.event, data });
					});
					return;
				}
				if (typeof frame.topic === 'string' && typeof frame.envelope === 'string' && frame.envelope.length > 0) {
					const validEpoch = typeof frame.seq === 'number' && isReplayGenerationEpoch(frame.epoch) ? frame.epoch : null;
					if (frame.capability !== undefined &&
						platform.relayPublishWire(frame.topic, frame.event, frame.data, frame.capability, frame.seq, frame.compress, validEpoch)) {
						return;
					}
					if (resumeBuffersT.size > 0) captureResumeFrameT(frame.topic, frame.seq, frame.envelope, validEpoch);
					publishJsonFanoutT(frame.topic, frame.envelope);
				}
			} finally {
				deliveryAuthorization.finish(fanout);
			}
		}
	};
	// Captured at platform construction so internal delegation, deferred replay,
	// deliverReceived, and relay invoke the built-in methods directly, never a
	// caller-installed external-bus wrapper on `platform` (parity with handler/platform.js).
	const builtinPublish = platform.publish;
	const builtinPublishWire = platform.publishWire;
	const builtinPublishWireBatch = platform.publishWireBatch;
	const builtinBatch = platform.batch;
	const builtinPublishBatched = platform.publishBatched;
	const builtinDeliverReceived = platform.deliverReceived;
	const builtinDeliverReceivedBatch = platform.deliverReceivedBatch;
	let nextRequestRefT = 1;

	// Accepted upgrades collect all headers further down. Only a refusal
	// needs this extra walk, and browser navigation has no upgrade metric.
	function refuseWebSocketFraming(res, req, upgradeAttempt) {
		if (scanFraming(req) === null) return false;
		if (upgradeAttempt) mUpgradeRejectedT?.inc({ reason: 'ambiguous_framing' });
		sendFramingRefusal(res);
		return true;
	}

	app.ws(wsPath, {
		maxPayloadLength,
		idleTimeout,
		maxBackpressure,
		closeOnBackpressureLimit,
		sendPingsAutomatically: true,

		upgrade(res, req, context) {
			// Ahead of every capacity answer below, as production does it: the
			// handshake takes an options object rather than a handler, so the
			// route wrapper never sees it, and the capacity refusals keep their
			// connections.
			if (framingRefusal(req.getHeader('transfer-encoding') || undefined, undefined) !== null) {
				mUpgradeRejectedT?.inc({ reason: 'ambiguous_framing' });
				sendFramingRefusal(res);
				return;
			}

			// Mirrors production: the handshake itself, its target included, also
			// ahead of every capacity answer.
			const handshakeRefusal = invalidRequestTarget(req.getUrl(), req.getQuery())
				? 400
				: webSocketHandshakeRefusal(readUwsHandshake(req));
			if (handshakeRefusal !== null) {
				if (refuseWebSocketFraming(res, req, true)) return;
				mUpgradeRejectedT?.inc({ reason: 'malformed_handshake' });
				sendHandshakeRefusal(res, handshakeRefusal);
				return;
			}

			// Cursor-only upgrade lane (the worker's second WebSocket).
			// Mirrors the production handler: route through the reserved
			// cursor sub-budget only when a lane is configured.
			const cursorLaneEnabled = admission.cursorMaxConcurrent > 0;
			const isCursor = cursorLaneEnabled && isCursorLaneUpgrade(req.getHeader('sec-websocket-protocol'));

			// A validated WebSocket handshake always receives a retry response.
			// Browser navigation is handled by the separate HTTP route. Every
			// refused lane uses the posture-widened Retry-After, room or no room.
			const refusalRetryAfter = () => {
				const lvl = postureLevelT();
				const spread = lvl === 'siege' ? 1.5 : lvl === 'elevated' ? 1.0 : 0.5;
				return WAITING_ROOM !== null
					? WAITING_ROOM.jitteredRetryAfter(spread)
					: jitterRetryAfter(REFUSAL_RETRY_AFTER_SECONDS, spread);
			};
			const serveUpgradeRefusal = () => {
				const retryAfter = refusalRetryAfter();
				res.cork(() => {
					res.writeStatus('503 Service Unavailable');
					res.writeHeader('content-type', 'text/plain');
					res.writeHeader('retry-after', String(retryAfter));
					res.end('Server is at upgrade capacity, please retry');
				});
			};
			const refuseDrainingUpgrade = (onRefuse) => {
				if (lifecycleT !== 'draining' && lifecycleT !== 'closed') return false;
				const reason = recordAdmissionRefusal(activePostureT, 'over_capacity');
				mUpgradeRejectedT?.inc({ reason });
				onRefuse();
				try { serveUpgradeRefusal(); } catch { /* socket already closed or aborted during drain */ }
				return true;
			};

			// Siege refuses every NEW upgrade at static-serve cost even while the
			// gate has free slots - no slot is acquired, so an existing connection
			// is never touched.
			if (postureLevelT() === 'siege') {
				if (refuseWebSocketFraming(res, req, true)) return;
				const reason = recordAdmissionRefusal(activePostureT, 'siege');
				mUpgradeRejectedT?.inc({ reason });
				serveUpgradeRefusal();
				return;
			}

			// Pre-upgrade soft filter: cap concurrent in-flight upgrades.
			// Crossed requests get a fast 503 before any per-request work,
			// matching handler.js's wiring exactly. A cursor-lane upgrade is
			// admitted through its reserved sub-budget so it cannot starve
			// main-WS admission; a saturated cursor lane still counts as an
			// over-capacity reject.
			const handshakeAcquired = isCursor ? admission.tryAcquireCursor() : admission.tryAcquire();
			if (!handshakeAcquired) {
				if (refuseWebSocketFraming(res, req, true)) return;
				const reason = recordAdmissionRefusal(activePostureT, isCursor ? 'cursor_lane' : 'over_capacity');
				if (!isCursor) admission.noteCapacityRejection();
				mUpgradeRejectedT?.inc({ reason });
				serveUpgradeRefusal();
				return;
			}
			let inFlightReleased = false;
			let connectionPermitHeld = false;
			let connectionPermitTransferred = false;
			function releaseConnectionPermit() {
				if (!connectionPermitHeld || connectionPermitTransferred) return;
				connectionPermitHeld = false;
				admission.releaseConnection();
				gConnectionHeadroomT?.set(admission.connectionHeadroom);
			}
			function releaseInFlight() {
				if (!inFlightReleased) {
					inFlightReleased = true;
					if (isCursor) admission.releaseCursorInFlight();
					else admission.release();
				}
				releaseConnectionPermit();
			}
			function rejectDeferredOverflow() {
				const reason = recordAdmissionRefusal(activePostureT, 'deferred_overflow');
				mUpgradeRejectedT?.inc({ reason });
				mUpgradeDeferredRejectedT?.inc();
				releaseInFlight();
				serveUpgradeRefusal();
			}

			if (!admission.tryAcquireConnection()) {
				if (refuseWebSocketFraming(res, req, true)) {
					releaseInFlight();
					return;
				}
				const reason = recordAdmissionRefusal(activePostureT, 'connection_capacity');
				mUpgradeRejectedT?.inc({ reason });
				releaseInFlight();
				serveUpgradeRefusal();
				return;
			}
			connectionPermitHeld = admission.maxConnections > 0;
			gConnectionHeadroomT?.set(admission.connectionHeadroom);

			// Repeated header lines are merged per header class, and a repeated
			// framing / identity header refuses the upgrade - the production
			// wiring exactly, since an app verifying its handshake against this
			// mirror must not see an ambiguity the real server rejects.
			/** @type {Record<string, string>} */
			const headers = {};
			const ambiguousUpgradeHeader = collectRequestHeaders(req, headers);
			if (ambiguousUpgradeHeader !== null) {
				const framingUpgrade = isFramingHeader(ambiguousUpgradeHeader);
				// A literal per branch; see the production door for why.
				if (framingUpgrade) mUpgradeRejectedT?.inc({ reason: 'ambiguous_framing' });
				else mUpgradeRejectedT?.inc({ reason: 'duplicate_header' });
				if (framingUpgrade) sendFramingRefusal(res);
				else send400(res);
				releaseInFlight();
				return;
			}
			const secKey = req.getHeader('sec-websocket-key');
			const secProtocol = req.getHeader('sec-websocket-protocol');
			const secExtensions = req.getHeader('sec-websocket-extensions');

			const upgradeWithConnectionPermit = (userData, carry) => {
				let permitTransferred = false;
				if (connectionPermitHeld) {
					carry.permit = true;
					connectionPermitTransferred = true;
					permitTransferred = true;
				}
				const prevCarry = pendingUpgradeCarry;
				pendingUpgradeCarry = carry;
				let threw = false;
				try {
					res.upgrade(userData, secKey, secProtocol, secExtensions, context);
				} catch (err) {
					threw = true;
					throw err;
				} finally {
					const unconsumed = pendingUpgradeCarry === carry;
					pendingUpgradeCarry = prevCarry;
					if (unconsumed) {
						if (threw) {
							if (permitTransferred) {
								connectionPermitTransferred = false;
								releaseConnectionPermit();
							}
						} else if (userData && typeof userData === 'object') {
							deferredUpgradeCarry.set(userData, carry);
						}
					}
				}
			};
			const query = req.getQuery();
			const url = query ? req.getUrl() + '?' + query : req.getUrl();
			// The spelling production reports: a dotted quad for an IPv4 client of the
			// wildcard (dual-stack) listener, RFC 5952 text for IPv6.
			const clientIp = canonicalizeAddress(new TextDecoder().decode(res.getRemoteAddressAsText()));

			const wsRequestId = resolveRequestId(headers['x-request-id']) || randomUuid();

			if (!handler.upgrade) {
				let fastPathAborted = false;
				if (ADMISSION_PER_TICK_BUDGET > 0) {
					res.onAborted(() => { fastPathAborted = true; releaseInFlight(); });
				}
				const pacingOutcome = admission.admit(() => {
					if (fastPathAborted) return;
					if (refuseDrainingUpgrade(releaseInFlight)) return;
					try {
						res.cork(() => {
							upgradeWithConnectionPermit({ remoteAddress: clientIp }, { requestId: wsRequestId, permit: false });
						});
						mUpgradeAdmittedT?.inc();
					} finally {
						// Also releases both permits if the native upgrade throws.
						releaseInFlight();
					}
				});
				if (pacingOutcome === null) rejectDeferredOverflow();
				return;
			}

			let aborted = false;
			let responseStarted = false;
			/** @type {{ cancelResponse?: (() => void) | null }} */
			const refusalRead = {};
			res.onAborted(() => { aborted = true; refusalRead.cancelResponse?.(); releaseInFlight(); });

			const cookies = parseCookies(headers['cookie']);
			// A synchronous throw must take the same path as an async rejection:
			// without the wrap it would escape the upgrade callback before the
			// catch below exists, serving no response and leaking the in-flight
			// slot (releaseInFlight would never run).
			let upgradeHookResult;
			try {
				upgradeHookResult = handler.upgrade({ headers, cookies, url, remoteAddress: clientIp, requestId: wsRequestId });
			} catch (err) {
				upgradeHookResult = Promise.reject(err);
			}
			// Completed outside every uWS callback unless the hook answered within
			// this upgrade's own turn, as production does; see handler.js.
			let upgradeTurnOpen = true;
			Promise.resolve(upgradeHookResult)
				.then((result) => upgradeTurnOpen
					? result
					: new Promise((resolve) => setImmediateTimer(resolve, result)))
				.then((result) => {
					if (aborted) { discardUpgradeRefusal(result); releaseInFlight(); return; }
					const refusal = upgradeRefusalResponse(result);
					if (refusal !== null) {
						return readUpgradeRefusal(refusal, refusalRead).then((answer) => {
							if (!aborted) {
								mUpgradeRejectedT?.inc({ reason: 'auth_rejected' });
								responseStarted = true;
								writeUpgradeRefusal(res, answer);
							}
							releaseInFlight();
						});
					}
					if (result === false) {
						mUpgradeRejectedT?.inc({ reason: 'auth_rejected' });
						responseStarted = true;
						res.cork(() => {
							res.writeStatus('401 Unauthorized');
							res.writeHeader('content-type', 'text/plain');
							res.end('Unauthorized');
						});
						releaseInFlight();
						return;
					}
					let userData;
					let responseHeaders = null;
					if (isUpgradeResponse(result)) {
						userData = result.userData || {};
						responseHeaders = result.headers;
						// The app can edit a helper result after constructing it.
						// Validate the snapshot that admission will write. A failure
						// follows the same hook-error path as production (500).
						responseHeaders = snapshotUpgradeHeaders(responseHeaders);
						// Same one-shot Cloudflare advisory production gives, so an app
						// developing against this server is not told a different story.
						if (responseHeaders) warnSetCookieOnUpgradeOnce(responseHeaders);
					} else {
						userData = result || {};
					}
					userData = copyUpgradeUserData(userData);
					if (!userData.remoteAddress) userData.remoteAddress = clientIp;
					const pacingOutcome = admission.admit(() => {
						if (aborted) { releaseInFlight(); return; }
						if (refuseDrainingUpgrade(releaseInFlight)) return;
						try {
							responseStarted = true;
							res.cork(() => {
								if (responseHeaders) {
									// Status line first: uWS emits an implicit "200 OK" on
									// the first writeHeader, and a 200 makes spec-compliant
									// WebSocket clients reject the handshake. Mirrors the
									// production handler.js fix.
									res.writeStatus('101 Switching Protocols');
									for (const [hk, hv] of Object.entries(responseHeaders)) {
										if (Array.isArray(hv)) {
											// Index the trusted snapshot; never invoke an
											// app-controlled Symbol.iterator at the wire sink.
											for (let i = 0; i < hv.length; i++) res.writeHeader(hk, hv[i]);
										} else {
											res.writeHeader(hk, hv);
										}
									}
								}
								upgradeWithConnectionPermit(userData, { requestId: wsRequestId, permit: false });
							});
							mUpgradeAdmittedT?.inc();
						} finally {
							// The deferred drain catches native throws outside this
							// promise chain, so release locally as well.
							releaseInFlight();
						}
					});
					// No request reads are needed after the native tick ends.
					if (pacingOutcome === null) {
						responseStarted = true;
						rejectDeferredOverflow();
					}
				})
				.catch((err) => {
					// Say WHY, as the production handler does. This path now also
					// carries the upgrade-response header validation failures, whose
					// whole point is naming the offending header - discarding that on
					// the surface an app uses to debug its handshake leaves it with a
					// bare 500 and nothing to go on.
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.websocket-upgrade',
						event: 'runtime.websocket-upgrade.failed',
						severity: 'error',
						dataClass: 'application',
						message: 'The WebSocket upgrade hook failed.',
						attributes: { requestId: wsRequestId, error: diagnosticError(err) }
					});
					releaseInFlight();
					if (!aborted && !responseStarted) {
						mUpgradeRejectedT?.inc({ reason: 'hook_error' });
						res.cork(() => {
							res.writeStatus('500 Internal Server Error');
							res.writeHeader('content-type', 'text/plain');
							res.writeHeader('x-request-id', wsRequestId);
							res.end('Internal Server Error');
						});
					}
				});
			microtask(() => { upgradeTurnOpen = false; });
		},

		open(ws) {
			let carry = pendingUpgradeCarry;
			pendingUpgradeCarry = null;
			if (failedOpenConnections.has(ws)) return;
			let userData;
			let openContext;
			try {
				guardCloseFrames(ws, closeGuardConfigT);
				guardSocketTopics(ws);
				userData = ws.getUserData();
				if (carry === null && userData && typeof userData === 'object') {
					carry = deferredUpgradeCarry.get(userData) ?? null;
					if (carry !== null) deferredUpgradeCarry.delete(userData);
				}
				declareConnectionSlots(userData);
			} catch (err) {
				failOpen(ws, err, undefined, admission.maxConnections > 0);
				return;
			}
			if (admission.maxConnections > 0) {
				let permitRestored = false;
				if (carry?.permit === true) {
					userData[WS_CONNECTION_PERMIT] = true;
					permitRestored = true;
				} else {
					permitRestored = connectionPermitCarrier.restore(userData);
				}
				fatal(permitRestored, 'ws.connection-permit-carrier', null);
				if (!permitRestored) return;
			}
			const carriedRequestId = carry !== null
				? carry.requestId
				: (Object.hasOwn(userData, CARRY_REQUEST_ID) ? userData[CARRY_REQUEST_ID] : undefined);
			assert(typeof carriedRequestId === 'string', 'ws.request-id-carry', null);
			// Same containment as the production handler: an internal setup step
			// that throws after the handshake completed closes only this
			// connection with 1011, releases its live entry and permit, and runs
			// neither app hook for it.
			try {
				userData[WS_SUBSCRIPTIONS] = createUnaccountedSubscriptionRegistry();
				// Promote the upgrade-time requestId into a monomorphic per-connection
				// platform clone without touching userData with carry symbols.
				const wsPlatform = clonePlatform(
					platform,
					typeof carriedRequestId === 'string' ? carriedRequestId : randomUuid()
				);
				userData[WS_PLATFORM] = wsPlatform;
				if (carry === null && Object.hasOwn(userData, CARRY_REQUEST_ID)) {
					delete userData[CARRY_REQUEST_ID];
				}
				// Attribution parity with the production handler: resolved once, before
				// the app open hook, fail-closed. A test server that admitted what
				// production refuses would certify a resolver production closes on.
				try {
					installAttribution(handler.attribution, userData);
				} catch (err) {
					reportAttributionFailureT(wsPlatform.requestId, err);
					try { ws.end(1008, 'Attribution failed'); } catch { /* native side already gone */ }
					return;
				}
				const sessionId = randomUuid();
				userData[WS_SESSION_ID] = sessionId;
				if (closeHookRegisteredT) {
					userData[WS_STATS] = {
						openedAt: monotonicNow(),
						messagesIn: 0,
						messagesOut: 0,
						bytesIn: 0,
						bytesOut: 0
					};
				}
				openContext = createOpenContext(handler, userData[WS_PLATFORM], ws);
				const welcome = '{"type":"welcome","wireRevision":' + WIRE_REVISION + ',"sessionId":"' + sessionId + '","maxPayloadLength":' + maxPayloadLength + '}';
				if (sendControlT(ws, welcome) === 2) throw new Error('Welcome frame refused');
				wsConnections.add(ws);
			} catch (err) {
				const releasePermit = userData[WS_CONNECTION_PERMIT] === true;
				if (releasePermit) userData[WS_CONNECTION_PERMIT] = undefined;
				failOpen(ws, err, userData[WS_PLATFORM]?.requestId ?? carriedRequestId, releasePermit);
				return;
			}
			if (handler.open) runOpenHook(handler, ws, openContext);
			for (const resolve of connectionWaiters) resolve(undefined);
			connectionWaiters = [];
		},

		async message(ws, message, isBinary) {
			try {
				if (isClosePending(ws) || failedOpenConnections.has(ws)) return;
				bumpInT(ws, message);
				const binaryBytes = isBinary ? new Uint8Array(message) : null;
				// Binary clock-sync ping (client->server 0x05, provisional liveness:1),
				// mirroring handler.js.
				if (binaryBytes !== null && binaryBytes.byteLength > 0 && binaryBytes[0] === WIRE_CLOCK_SYNC_TAG) {
					const cud = ws.getUserData();
					const ccaps = cud[WS_CAPS];
					if (ccaps !== undefined && ccaps.has(LIVENESS_CAP)) {
						const ping = parseClockSyncPing(binaryBytes);
						if (ping !== null) {
							const s = wallEpoch();
							if (typeof s === 'number' && Number.isFinite(s)) {
								sendControlT(ws, buildClockSyncPong(ping.c, s), null, true);
							}
						}
						return;
					}
				}
				// Binary ingress (client->server 0x03), mirroring the production
				// handler: an ingress-capable connection's id-addressed binary frames
				// decode and route here ahead of the JSON control block and the app
				// hook. Only an actual 0x03 frame pays the cap lookup.
				if (binaryBytes !== null && binaryBytes[0] === 0x03) {
					const iud = ws.getUserData();
					const icaps = iud[WS_CAPS];
					if (icaps !== undefined && icaps.has(WIRE_INGRESS_CAP)) {
						await runAdmittedMessageWork(messageAdmission, ws, { data: message, platform: iud[WS_PLATFORM] }, runIngressApplicationWorkT, rejectApplicationMessageT);
						return;
					}
				}
				// Oversized control-shaped frame: reject explicitly instead of a
				// silent fall-through. Mirrors handler.js + vite.js.
				const bytes = !isBinary ? new Uint8Array(message) : null;
				if (bytes !== null && bytes.byteLength >= 8192 && isControlFramePrefix(bytes)) {
					// Count the reject bytes into the connection's outbound total, matching
					// handler.js so the mock and the real handler agree on a close hook's
					// byte accounting.
					sendControlT(ws, controlFrameTooLargeFrame(message.byteLength));
					return;
				}
				// Handle subscribe/unsubscribe from client store.
				//
				// `msg` is hoisted to outer scope so it can be forwarded to the
				// user handler in the fall-through delegation below. When the
				// prefix matched and JSON.parse produced an object that did NOT
				// match any known control type, the parsed value reaches plugin-
				// layer dispatchers (e.g. svelte-realtime's `onJsonMessage`)
				// directly, so they don't re-run TextDecoder + JSON.parse on
				// every frame. Mirrors handler.js + vite.js.
				/** @type {any} */
				let msg;
				if (bytes !== null && bytes.byteLength < 8192) {
					if (isControlFramePrefix(bytes)) {
						try {
							msg = JSON.parse(Buffer.from(message).toString());
						} catch {
							// Malformed text reaches the application as raw bytes.
						}
						if (carriesPreParsedEnvelope(msg)) {
							if (msg.type === 'subscribe' && typeof msg.topic === 'string') {
								const ref = hasRefT(msg.ref) ? msg.ref : null;
								// A recovery a whole-session resume frame deferred to this topic is taken
								// by this frame, so a refused subscribe leaves nothing behind, except that a
								// refusal asking for a retry hands it back below (returnDeferredRecover). It
								// rides as the `recover` the frame did not carry only when the frame has a
								// ref to hear the answer and no `recover` field.
								const _kept = takeDeferredRecover(ws.getUserData(), msg.topic);
								const _recover = msg.recover !== undefined ? msg.recover : (ref !== null ? _kept : undefined);
								// A recover subscribe without a ref is refused loudly and
								// FIRST, as production refuses it: every denial on this
								// path, the topic checks included, is silent without a
								// ref, and a history request must not die silently.
								if (deniesRefLessRecover({ hasResumeHook: handler.resume, recover: msg.recover, ref })) {
									sendControlT(ws, recoverRequiresRefFrame(msg.topic));
									return;
								}
								if (!isValidWireTopic(msg.topic, ALLOW_NON_ASCII_TOPICS_T)) {
									sendDeniedT(ws, msg.topic, ref, 'INVALID_TOPIC');
									return;
								}
								if (deniesWireSystemTopicSubscribe({ allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE_T, topic: msg.topic })) {
									sendDeniedT(ws, msg.topic, ref, 'INVALID_TOPIC');
									return;
								}
								const subs = ws.getUserData()[WS_SUBSCRIPTIONS];
								// Mirror production: a missing or wrong-shape subs Set is
								// a framework invariant violation. Asserting here makes
								// the test harness fail the same way the production
								// handler does instead of silently bypassing the cap.
								assert(subs instanceof Set, 'subs.shape', null);
								const isNew = !subs.has(msg.topic);
								if (exceedsSubscriptionCap({ held: !isNew, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
									returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
									sendDeniedT(ws, msg.topic, ref, 'RATE_LIMITED');
									return;
								}
								// Wire-subscribe authorization (mirror): a client may only
								// (re)subscribe to a topic the server already authorized for
								// this connection, unless the app ships its own subscribe hook.
								// The plugin-owned carve-out belongs on BOTH spellings. It was
								// on the batch path only, so the same client, server and topic
								// got opposite answers depending on how many topics happened to
								// be pending when the client flushed - src/client.js sends a
								// single `subscribe` frame when exactly one is queued, so a
								// documented group join worked or failed on microtask
								// coalescing. Safe here for the same reason as production: the
								// landing re-check below re-tests real membership.
								if (deniesWireSubscribePreHook({ armed: SUBSCRIBE_AUTHZ_T, hasUserHook: hasUserSubscribeHookT() && !SUBSCRIBE_AUTHZ_STRICT_T, held: subs.has(msg.topic) && !membershipUnconfirmed(ws.getUserData(), msg.topic), topic: msg.topic })) {
									sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
									return;
								}
								// Track the in-flight subscribe, exactly as production does: a
								// revocation (platform.unsubscribe) landing during the hook
								// await cannot remove a subscription that does not exist yet,
								// so it tombstones this topic in the connection's
								// pending-subscribe set and the landing below discards the
								// grant. platform.unsubscribe already tombstones here, so
								// without this the tombstone was a guaranteed no-op for every
								// client-driven subscribe - the attacker-controlled path.
								const pendingUd = ws.getUserData();
								// In-flight authorization is bounded before it begins, the
								// same bound production's wire lane applies: pending attempts
								// are live hook work the landed cap cannot see.
								if (exceedsPendingSubscribeCap({ pending: pendingSubscribeTotal(pendingUd), max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) {
									returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
									sendDeniedT(ws, msg.topic, ref, 'RATE_LIMITED');
									return;
								}
								const pendingToken = beginPendingSubscribe(pendingUd, msg.topic, subs.has(msg.topic));
								const stopClosedSubscribe = () => {
									if (wsConnections.has(ws) && !isClosePending(ws) && !isSettledSubscriptionRegistry(subs)) return false;
									settlePendingSubscribe(pendingUd, msg.topic, pendingToken);
									return true;
								};
								const denial = await runUserSubscribeGateT(ws, msg.topic, 'wire');
								if (stopClosedSubscribe()) return;
								if (denial !== null) {
									// The hook denied, but it may have installed tracked membership
									// (a plugin join) before deciding, and a revocation may have tombstoned
									// this attempt mid-await. Settling blindly here left that membership
									// standing: the held branch below defers to a sibling attempt still in
									// flight, so when that sibling's hook denies too, every attempt leaves
									// through this exit and nothing remains to judge the membership.
									if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, subs.has(msg.topic)) === 'deny-unwind') {
										unwindRevokedMembership(ws, msg.topic);
										runUnsubscribeHook(handler.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
									}
									returnDeferredRecover(msg.topic, _kept, denial);
									sendDeniedT(ws, msg.topic, ref, denial);
									return;
								}
								// Mirrors production: a client that asked to recover from an
								// offset is not caught up merely because something else
								// installed live membership during the await, since a
								// re-grant carries no HISTORY. Fall through to the recover
								// lane, which acks through its own already-subscribed branch.
								const _wantsRecoverT = wantsRecover({ hasResumeHook: handler.resume, recover: _recover });
								if (subs.has(msg.topic) && deniesWireSubscribeLanding({ armed: SUBSCRIBE_AUTHZ_T, hasUserHook: hasUserSubscribeHookT() && !SUBSCRIBE_AUTHZ_STRICT_T, held: subs.has(msg.topic) && heldSubscribeIsAuthorized(pendingUd, msg.topic, pendingToken), topic: msg.topic })) {
									if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, subs.has(msg.topic)) === 'deny-unwind') {
										unwindRevokedMembership(ws, msg.topic);
										runUnsubscribeHook(handler.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
									}
									sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
									return;
								}
								if (subs.has(msg.topic) && !_wantsRecoverT) {
									// Held is not enough: the membership may have been installed
									// mid-await by THIS attempt's own hook after a revocation
									// tombstoned it. settleHeldSubscribe reads the provenance -
									// ack a surviving attempt or a fresh post-revoke grant, deny
									// a revoked one, unwinding hook-installed membership when no
									// live authority backs it. Mirrors runtime/handler.js.
									const heldVerdict = settleHeldSubscribe(pendingUd, msg.topic, pendingToken);
									if (heldVerdict === 'ack') {
										sendSubscribedT(ws, msg.topic, ref);
										return;
									}
									if (heldVerdict === 'deny-unwind') {
										unwindRevokedMembership(ws, msg.topic);
										runUnsubscribeHook(handler.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
									}
									sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
									return;
								}
								if (exceedsSubscriptionCap({ held: subs.has(msg.topic), size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
									settlePendingSubscribe(pendingUd, msg.topic, pendingToken);
									returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
									sendDeniedT(ws, msg.topic, ref, 'RATE_LIMITED');
									return;
								}
								// Resume-on-subscribe (mirror): gap-fill via the resume hook before
								// subscribing to live, so __replay frames precede the first live frame.
								//
								// GUARDED, as production is: this call serves the topic's
								// replay HISTORY, and the tombstone below refuses the
								// subscription only afterwards - by which time the messages
								// have gone out. Membership first, epoch only when the socket
								// does not hold the topic, so a revoke-then-re-grant inside
								// one await window is still served.
								const _recoverRevokedT = recoverIsRevoked({
									held: subs instanceof Set && subs.has(msg.topic) && heldLandingWouldAck(pendingUd, msg.topic, pendingToken),
									wireAuthz: SUBSCRIBE_AUTHZ_T && (SUBSCRIBE_AUTHZ_STRICT_T || !hasUserSubscribeHookT()),
									cancelled: isPendingSubscribeCancelled(pendingUd, msg.topic, pendingToken),
									topic: msg.topic
								});
								let _cap = null;
								let _covered;
								if (_recoverRevokedT && _wantsRecoverT) {
									if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, subs.has(msg.topic)) === 'deny-unwind') {
										unwindRevokedMembership(ws, msg.topic);
										runUnsubscribeHook(handler.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
									}
									sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
									return;
								}
								try {
									if (!_recoverRevokedT && _wantsRecoverT) {
										const _rEpochs = Number.isInteger(_recover.epoch) ? { [msg.topic]: _recover.epoch } : undefined;
										_cap = beginResumeCaptureT([msg.topic], ws);
										try {
											_covered = await handler.resume(ws, { sessionId: pendingUd[WS_SESSION_ID], lastSeenSeqs: { [msg.topic]: _recover.offset }, lastSeenEpochs: _rEpochs, platform: pendingUd[WS_PLATFORM] });
										} catch (err) { reportRecoverHookError(err); }
										if (stopClosedSubscribe()) return;
										if (subs.has(msg.topic) && deniesWireSubscribeLanding({ armed: SUBSCRIBE_AUTHZ_T, hasUserHook: hasUserSubscribeHookT() && !SUBSCRIBE_AUTHZ_STRICT_T, held: subs.has(msg.topic) && heldSubscribeIsAuthorized(pendingUd, msg.topic, pendingToken), topic: msg.topic })) {
											if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, subs.has(msg.topic)) === 'deny-unwind') {
												unwindRevokedMembership(ws, msg.topic);
												runUnsubscribeHook(handler.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
											}
											sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
											return;
										}
										if (subs.has(msg.topic)) {
											const heldVerdictR = settleHeldSubscribe(pendingUd, msg.topic, pendingToken);
											if (heldVerdictR === 'ack') { sendSubscribedT(ws, msg.topic, ref); return; }
											// Revoked mid-await; the replay went out, but a grant
											// installed by the revoked attempt's own hook must not stand.
											if (heldVerdictR === 'deny-unwind') {
												unwindRevokedMembership(ws, msg.topic);
												runUnsubscribeHook(handler.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
											}
											sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
											return;
										}
									}
									// Revocation tombstone: a platform.unsubscribe that landed during
									// the gate / resume awaits cancelled this pending subscribe -
									// discard the grant rather than subscribing, and answer the
									// client's ref'd frame with a denial so its awaited subscribe
									// resolves truthfully.
									// Re-check the server-grant gate against the CURRENT grant set,
									// not the reading taken before the awaits: the tombstone above
									// fires only for revocation paths that bump the epoch. Mirrors
									// the production landing in runtime/handler.js. Not applied to
									// the platform.subscribe helper above, which is the trusted
									// server-side path that MINTS grants - a grant check there would
									// refuse every server-initiated subscribe.
									if (deniesWireSubscribeLanding({ armed: SUBSCRIBE_AUTHZ_T, hasUserHook: hasUserSubscribeHookT() && !SUBSCRIBE_AUTHZ_STRICT_T, held: subs.has(msg.topic), topic: msg.topic })) {
										settlePendingSubscribe(pendingUd, msg.topic, pendingToken);
										sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
										return;
									}
									if (!settlePendingSubscribe(pendingUd, msg.topic, pendingToken, true)) {
										sendDeniedT(ws, msg.topic, ref, 'FORBIDDEN');
										return;
									}
									try { ws.subscribe(msg.topic); }
									catch { closedWsAbortsT++; return; }
									addWireSubscription(subs, msg.topic, ref, SUBSCRIBE_AUTHZ_T);
									if (_cap && flushResumeTopicT(_cap, msg.topic, coveredSeqForT(_covered, msg.topic))) return;
									if (isClosePending(ws) || isSettledSubscriptionRegistry(subs)) return;
								} finally {
									if (_cap) discardResumeCaptureT(_cap);
								}
								if (!isClosePending(ws) && !isSettledSubscriptionRegistry(subs) && subs.has(msg.topic)) {
									const sharedEntry = resolveSharedTopicOnSubscribeT(msg.topic);
									if (sharedEntry !== undefined) joinCohortT(ws, pendingUd, msg.topic, sharedEntry);
								}
								sendSubscribedT(ws, msg.topic, ref);
								return;
							}
							if ((msg.type === 'unsubscribe' && typeof msg.topic === 'string') ||
								(msg.type === 'unsubscribe-batch' && Array.isArray(msg.topics))) {
								const isBatch = msg.type === 'unsubscribe-batch';
								const topics = isBatch ? msg.topics : [msg.topic];
								const limit = isBatch ? Math.min(topics.length, 256) : 1;
								const udWireUnsub = ws.getUserData();
								const wireSubs = udWireUnsub[WS_SUBSCRIPTIONS];
								let retiredIds = null;
								for (let i = 0; i < limit; i++) {
									if (isBatch && (isClosePending(ws) || (wireSubs && isSettledSubscriptionRegistry(wireSubs)))) break;
									const topic = topics[i];
									if (typeof topic !== 'string') continue;
									// Same TOCTOU as platform.unsubscribe: a subscribe for this topic may
									// still be parked in the app's authorization hook, so the membership
									// does not exist yet and removing it is a no-op.
									tombstonePendingSubscribe(udWireUnsub, topic);
									// The observer taps are authority derived from the base topic: a
									// client-driven revocation must release them just like
									// platform.unsubscribe does, or leaving `room` removes the base
									// membership while `__cursor:room` / `__presence:room` keeps
									// delivering private fan-out (and cursor keeps accepting writes).
									releaseDerivedSubscriptions(ws, topic);
									if (isBatch) {
										try { ws.unsubscribe(topic); }
										catch { closedWsAbortsT++; break; }
									} else {
										ws.unsubscribe(topic);
									}
									if (wireSubs) removeLogicalSubscription(wireSubs, topic);
									// Read access gone means write access gone, as production and the
									// platform.unsubscribe above both do.
									if (udWireUnsub[WS_PUBLISH_GRANT] === topic) udWireUnsub[WS_PUBLISH_GRANT] = undefined;
									const sharedEntry = sharedTopicsT.get(topic);
									if (sharedEntry !== undefined) {
										const retired = leaveCohortT(ws, udWireUnsub, topic, sharedEntry, true);
										if (retired !== undefined) (retiredIds ??= []).push(retired);
									}
									runUnsubscribeHook(handler.unsubscribe, ws, topic, { platform: udWireUnsub[WS_PLATFORM] });
								}
								const evictedTopicIds = evictUnsubscribedTopicWireIds(udWireUnsub, WS_TOPIC_IDS, WS_SUBSCRIPTIONS);
								if (evictedTopicIds.length > 0) {
									if (retiredIds === null) retiredIds = evictedTopicIds;
									else for (let i = 0; i < evictedTopicIds.length; i++) retiredIds.push(evictedTopicIds[i]);
								}
								if (retiredIds !== null && retiredIds.length > 0 && !isClosePending(ws) && !(wireSubs && isSettledSubscriptionRegistry(wireSubs)) && udWireUnsub[WS_CAPS]?.has(WIRE_ID_BATCH_CAP)) {
									sendWireRetirement(ws, retiredIds, sendControlStatusT);
								}
								return;
							}
							if (msg.type === 'hello' && Array.isArray(msg.caps)) {
								if (incompatibleHello(msg)) {
									ws.end(1008, 'Incompatible wire revision');
									return;
								}
								const helloUd = ws.getUserData();
								if (!allowHelloFrame(helloUd, monotonicNow())) return;
								const caps = filterHelloCaps(msg.caps, capCountsT, (c) => byCapabilityT.has(c), helloUd[WS_CAPS]);
								capCountsT.adjust(helloUd[WS_CAPS], caps);
								if (caps.has(GAME_FANOUT_CAP)) gameFanoutSocketsT.add(ws);
								else gameFanoutSocketsT.delete(ws);
								helloUd[WS_CAPS] = caps;
								if (sharedTopicsT.size > 0) {
									const subs = helloUd[WS_SUBSCRIPTIONS];
									if (subs) {
										if (caps.has(WIRE_ID_BATCH_CAP)) {
											const joins = [];
											for (const topic of subs) {
												const sharedEntry = sharedTopicsT.get(topic);
												if (sharedEntry !== undefined) joins.push({ topic, entry: sharedEntry });
											}
											if (joins.length > 0) joinCohortsBatchT(ws, helloUd, joins);
										} else {
											for (const topic of subs) {
												const sharedEntry = sharedTopicsT.get(topic);
												if (sharedEntry !== undefined) joinCohortT(ws, helloUd, topic, sharedEntry);
											}
										}
									}
								}
								if (isClosePending(ws) || !wsConnections.has(ws)) return;
								// Opt-in arm for internal flow control, mirroring the
								// production handler. Only the first hello allocates
								// the slot and emits the first window; absence of the
								// cap keeps the immediate send path byte-identical.
								// Grant-and-observe like production: hand out a window,
								// never consume a permit here (the client paces itself);
								// the saturation reading comes from the client's reported
								// backlog on request-n. The harness pins the static
								// default window so the wire transcript is stable;
								// production sizes it from live worker posture.
								let leaseGrantT = null;
								let leaseSlotT = null;
								if (caps.has('lease') && !helloUd[WS_LEASE]) {
									const window = createLeaseState({ now: monotonicNow, requestCount: DEFAULT_GRANT.requestCount, ttlMs: DEFAULT_GRANT.ttlMs });
									window.grant();
									const slot = { gate: window, saturation: 0, regrant: false };
									helloUd[WS_LEASE] = slot;
									leaseGrantT = { count: DEFAULT_GRANT.requestCount, ttlMs: DEFAULT_GRANT.ttlMs };
									leaseSlotT = slot;
								}
								if (caps.has(HELLO_OK_CAP)) {
									const res = sendControlT(ws, helloOkFrame({
										t: wallEpoch(),
										lease: leaseGrantT,
										ingress: caps.has(WIRE_INGRESS_CAP),
										liveness: caps.has(LIVENESS_CAP),
										noSeq: caps.has(WIRE_NO_SEQ_CAP)
									}));
									if (leaseSlotT !== null) {
										let gone = !wsConnections.has(ws) || isClosePending(ws);
										if (!gone) {
											try { gone = ws.getUserData()[WS_CONTROL_BUDGET] === null; } catch { gone = true; }
										}
										leaseSlotT.regrant = res === 2 && !gone && chaos.scenario === null;
									}
								} else {
									if (leaseSlotT !== null) {
										sendControlT(ws, '{"type":"lease-ok"}');
										sendLeaseGrantT(ws, leaseSlotT);
									}
									// Opt-in confirm for binary ingress (mirror of lease-ok).
									if (caps.has(WIRE_INGRESS_CAP)) {
										sendControlT(ws, ingressOkFrame());
									}
									// Liveness confirm, mirroring the production handler.
									if (caps.has(LIVENESS_CAP)) sendControlT(ws, LIVENESS_FRAME);
								}
								return;
							}
							if (msg.type === 'subscribe-batch' && Array.isArray(msg.topics)) {
								const ref = hasRefT(msg.ref) ? msg.ref : null;
								const batchUd = ws.getUserData();
								const udSubs = batchUd[WS_SUBSCRIPTIONS];
								assert(udSubs instanceof Set, 'subs.shape-batch', null);
								// Every topic this frame names takes what a resume frame deferred to it,
								// handed back only by a refusal asking for a retry; see the single lane.
								const _keptAll = takeDeferredRecovers(batchUd, msg.topics);
								// Refusals whose hand-back waits for the end of the frame.
								/** @type {Array<[string, unknown]>} */
								const _handBack = [];
								if (deniesRefLessRecoverBatch({ hasResumeHook: handler.resume, recover: msg.recover, ref })) {
									sendControlT(ws, recoverRequiresRefFrame(null));
									return;
								}
								// Topics past the 256 cap are denied loudly, never silently
								// dropped (same rule as the production runtime).
								for (let i = 256; i < msg.topics.length; i++) {
									if (typeof msg.topics[i] === 'string') {
										if (_keptAll !== null) { if (msg.topics.indexOf(msg.topics[i]) < 256) _handBack.push([msg.topics[i], 'BATCH_OVERFLOW']); else returnDeferredRecover(msg.topics[i], _keptAll.get(msg.topics[i]), 'BATCH_OVERFLOW'); }
										if (sendDeniedT(ws, msg.topics[i], ref, 'BATCH_OVERFLOW') === CONTROL_GONE_T) return;
									}
								}
								const valid = [];
								for (const topic of msg.topics.slice(0, 256)) {
									if (!isValidWireTopic(topic, ALLOW_NON_ASCII_TOPICS_T)) {
										if (sendDeniedT(ws, typeof topic === 'string' ? topic : '', ref, 'INVALID_TOPIC') === CONTROL_GONE_T) return;
										continue;
									}
									if (deniesWireSystemTopicSubscribe({ allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE_T, topic })) {
										if (sendDeniedT(ws, topic, ref, 'INVALID_TOPIC') === CONTROL_GONE_T) return;
										continue;
									}
									valid.push(topic);
								}
								// Wire-subscribe authorization (mirror, batch): pre-deny every valid
								// topic the server has not already authorized when no app hook is
								// present; with a hook, that hook decides.
								// Hoisted once per frame, so every topic in one frame is judged
								// against one reading of the app's hooks. The caller owns this
								// handler object and may mutate it, which is exactly why the
								// reading is taken once here rather than per topic.
								const _hasUserHookT = hasUserSubscribeHookT();
								const _wireAuthzT = SUBSCRIBE_AUTHZ_T && (SUBSCRIBE_AUTHZ_STRICT_T || !_hasUserHookT);
								const authzDeniedT = _wireAuthzT
									? valid.map((t) => deniesWireSubscribePreHook({ armed: SUBSCRIBE_AUTHZ_T, hasUserHook: _hasUserHookT && !SUBSCRIBE_AUTHZ_STRICT_T, held: udSubs.has(t) && !membershipUnconfirmed(batchUd, t), topic: t }))
									: null;
								// Track every topic in this batch as in-flight, for the same reason
								// the single path does: platform.unsubscribe cannot remove a
								// membership that does not exist yet, so it tombstones the topic
								// and the landing below discards the grant.
								//
								// This has to match the single path or the mismatch is worse than
								// either gap alone: with only the single path tracked, a client
								// sending BOTH frames for one topic made platform.unsubscribe
								// answer `true` - "I cancelled the in-flight grant" - while this
								// path went on to ack the topic and install the membership.
								// In-flight authorization capacity, mirroring production's
								// batch lane: topics beyond the pending-attempt budget are
								// answered RATE_LIMITED and take no further part in the frame.
								// A topic the grant gate already refused keeps its FORBIDDEN
								// verdict here: that answer is about the topic and costs no
								// hook work, while the client retries RATE_LIMITED and only
								// RATE_LIMITED, so the retryable reason must never stand in
								// for a permanent one.
								{
									const _headroom = MAX_PENDING_SUBSCRIBES_PER_CONNECTION - pendingSubscribeTotal(batchUd);
									if (_headroom < valid.length) {
										for (let i = Math.max(_headroom, 0); i < valid.length; i++) {
											if (_keptAll !== null) { if (valid.indexOf(valid[i]) < Math.max(_headroom, 0)) _handBack.push([valid[i], authzDeniedT?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED']); else returnDeferredRecover(valid[i], _keptAll.get(valid[i]), authzDeniedT?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED'); }
											if (sendDeniedT(ws, valid[i], ref, authzDeniedT?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED') === CONTROL_GONE_T) return;
										}
										valid.length = Math.max(_headroom, 0);
									}
								}
								const batchTokens = valid.map((t) => beginPendingSubscribe(batchUd, t, udSubs.has(t)));
								// A topic the grant gate already denied must not reach the hook,
								// exactly as on the single path. Running the hook first and
								// reading the decision only at the landing lets a plugin hook's
								// side effects (roster join, observer tap) land for a topic the
								// caller is then told FORBIDDEN about.
								const prefixGateResults = hasAnyPrefixSubscribeGate()
									? await Promise.all(valid.map((t, i) =>
										(authzDeniedT !== null && authzDeniedT[i])
											? { denial: null, topic: t }
											: runPrefixSubscribeGate(ws, t, 'wire-batch', reportSubscribeHookError, ALLOW_NON_ASCII_TOPICS_T)))
									: null;
								const stopClosedBatch = (checkSocket = false) => {
									if (wsConnections.has(ws) && !isClosePending(ws) && !isSettledSubscriptionRegistry(udSubs) && (!checkSocket || !isSubscriptionSettled(ws))) return false;
									for (let i = 0; i < valid.length; i++) settlePendingSubscribe(batchUd, valid[i], batchTokens[i], false);
									return true;
								};
								if (prefixGateResults !== null && stopClosedBatch(true)) return;
								// Keep the hook's mutable input separate from the landing
								// queue whose topics/tokens still have to settle.
								const hookTopics = [];
								const hookWireTopics = prefixGateResults === null ? undefined : [];
								for (let i = 0; i < valid.length; i++) {
									if (authzDeniedT !== null && authzDeniedT[i]) continue;
									if (prefixGateResults !== null) {
										if (prefixGateResults[i].denial !== null) continue;
										hookTopics.push(prefixGateResults[i].topic);
										hookWireTopics?.push(valid[i]);
									} else {
										hookTopics.push(valid[i]);
									}
								}
								const batchDenials = hookTopics.length > 0
									? await runSubscribeBatchHookT(ws, hookTopics, hookWireTopics)
									: null;
								if (stopClosedBatch()) return;
								const perTopicDenials = batchDenials === null && handler.subscribe
									? await Promise.all(valid.map((t, i) =>
										(authzDeniedT !== null && authzDeniedT[i]) || (prefixGateResults !== null && prefixGateResults[i].denial !== null)
											? null
											: runSubscribeHookT(ws, prefixGateResults !== null ? prefixGateResults[i].topic : t, t)))
									: null;
								if (perTopicDenials !== null && stopClosedBatch()) return;
								// Resume-on-subscribe (mirror, batch): gap-fill every recover-tagged topic
								// that passed the auth gate in one resume-hook call, before the subscribe loop.
								let _recoverSeqs = null;
								let _recoverEpochs = null;
								let _capDenied = null;
								let _batchCap = null;
								let _batchCovered;
								const _explicitRecover = msg.recover && typeof msg.recover === 'object' ? msg.recover : null;
								const _kept = _explicitRecover === null && msg.recover === undefined && ref !== null ? _keptAll : null;
								if (_explicitRecover !== null || _kept !== null) {
									/** @type {Set<string> | null} */
									let _plannedNew = null;
									for (let i = 0; i < valid.length; i++) {
										const _t = valid[i];
										// Between the hook awaits and the landing, so neither the
										// landing re-check nor its tombstone covers it - and it
										// serves a topic's replay history. Re-read the CURRENT
										// grant set and the revocation tombstone rather than the
										// pre-await snapshot.
										// MEMBERSHIP FIRST, matching production: the epoch only ever
										// rises, so consulting it unconditionally refuses a topic
										// that was revoked and then legitimately RE-GRANTED inside
										// one await window. Reading it only when the socket does
										// not hold the topic makes the re-grant visible, because a
										// re-grant is what puts the topic back in the registry.
										const _batchSubsT = udSubs;
										const _heldT = _batchSubsT instanceof Set && _batchSubsT.has(_t);
										// Pre-hook decision first (a pre-denied topic is filtered out of the
										// hook pass, so nothing downstream would catch it), and both halves
										// of wireAuthz read exactly as the landing reads them.
										const _hookTopic = prefixGateResults !== null ? prefixGateResults[i].topic : _t;
										const _denial = (authzDeniedT !== null && authzDeniedT[i] ? 'FORBIDDEN' : null)
											?? (prefixGateResults !== null ? prefixGateResults[i].denial : null)
											?? (recoverIsRevoked({ held: _heldT && (!SUBSCRIBE_AUTHZ_T || (_hasUserHookT && !SUBSCRIBE_AUTHZ_STRICT_T) || heldSubscribeIsAuthorized(batchUd, _t, batchTokens[i])) && heldLandingWouldAck(batchUd, _t, batchTokens[i]), wireAuthz: SUBSCRIBE_AUTHZ_T && (SUBSCRIBE_AUTHZ_STRICT_T || !_hasUserHookT), cancelled: isPendingSubscribeCancelled(batchUd, _t, batchTokens[i]), topic: _t }) ? 'FORBIDDEN' : null)
											?? (batchDenials !== null ? (batchDenials[_hookTopic] ?? null) : (perTopicDenials !== null ? perTopicDenials[i] : null));
										if (_denial !== null) continue;
										const _alreadyPlanned = !_heldT && _plannedNew !== null && _plannedNew.has(_t);
										if (!_alreadyPlanned) {
											if (exceedsSubscriptionCap({ held: _heldT, size: _batchSubsT.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION, adding: _plannedNew !== null ? _plannedNew.size : 0 })) {
												if (_capDenied === null) _capDenied = Object.create(null);
												_capDenied[_t] = 'RATE_LIMITED';
												continue;
											}
											if (!_heldT) {
												if (_plannedNew === null) _plannedNew = new Set();
												_plannedNew.add(_t);
											}
										}
										const _rec = _explicitRecover !== null ? _explicitRecover[_t] : _kept.get(_t);
										if (wantsRecover({ hasResumeHook: handler.resume, recover: _rec })) {
											if (_recoverSeqs === null) _recoverSeqs = {};
											_recoverSeqs[_t] = _rec.offset;
											if (Number.isInteger(_rec.epoch)) { if (_recoverEpochs === null) _recoverEpochs = {}; _recoverEpochs[_t] = _rec.epoch; }
										}
									}
								}
								try {
									if (_recoverSeqs !== null && handler.resume) {
										_batchCap = beginResumeCaptureT(Object.keys(_recoverSeqs), ws);
										try {
											_batchCovered = await handler.resume(ws, { sessionId: batchUd[WS_SESSION_ID], lastSeenSeqs: _recoverSeqs, lastSeenEpochs: _recoverEpochs || undefined, platform: batchUd[WS_PLATFORM] });
										} catch (err) { reportRecoverHookError(err); }
										if (stopClosedBatch()) return;
									}
									// One scope for every topic's resume flush in this batch.
									const fanout = deliveryAuthorization.begin();
									try {
										let controlGone = false;
										const canBatchWireIdsT = Boolean(batchUd[WS_CAPS]?.has(WIRE_ID_BATCH_CAP));
										let pendingCohortJoinsT = null;
										let deferredSubscribedAcksT = null;
										const deferAcksForWireBatchT = canBatchWireIdsT && _batchCap === null;
										for (let i = 0; i < valid.length; i++) {
											const topic = valid[i];
											// Re-evaluated HERE against the current grant set, not from the
											// reading taken before the awaits: the tombstone below fires only
											// for revocation paths that bump the epoch, so a revocation that
											// merely drops the membership would otherwise let a pre-await
											// decision install a grant the server no longer authorizes.
											// Mirrors the production landing in runtime/handler.js.
											// Read once and handed to both decisions below; nothing between
											// here and the subscribe mutates the set for this topic.
											const held = udSubs.has(topic);
											const hookTopic = prefixGateResults !== null ? prefixGateResults[i].topic : topic;
											const denial = (authzDeniedT?.[i] ? 'FORBIDDEN' : null)
												?? (prefixGateResults !== null ? prefixGateResults[i].denial : null)
												?? (deniesWireSubscribeLanding({ armed: SUBSCRIBE_AUTHZ_T, hasUserHook: _hasUserHookT && !SUBSCRIBE_AUTHZ_STRICT_T, held: held && heldSubscribeIsAuthorized(batchUd, topic, batchTokens[i]), topic }) ? 'FORBIDDEN' : null)
												?? (batchDenials !== null
													? (batchDenials[hookTopic] ?? null)
													: (perTopicDenials !== null ? perTopicDenials[i] : null))
												?? (_recoverSeqs !== null && _capDenied !== null ? (_capDenied[topic] ?? null) : null);
											if (denial !== null) {
												// The hook denied, but it may have installed tracked membership
												// (a plugin join) before deciding, and a revocation may have tombstoned
												// this attempt mid-await. Settling blindly here left that membership
												// standing: the held branch below defers to a sibling attempt still in
												// flight, so when that sibling's hook denies too, every attempt leaves
												// through this exit and nothing remains to judge the membership.
												if (settleDeniedSubscribe(batchUd, topic, batchTokens[i], held) === 'deny-unwind') {
													unwindRevokedMembership(ws, topic);
													runUnsubscribeHook(handler.unsubscribe, ws, topic, { platform: batchUd[WS_PLATFORM] });
												}
												if (_keptAll !== null) _handBack.push([topic, denial]);
												if (!controlGone && sendDeniedT(ws, topic, ref, denial) === CONTROL_GONE_T) controlGone = true;
												continue;
											}
											if (held) {
												// Same provenance read as the single lane: a revoked
												// attempt whose own hook installed the membership must
												// not ack it.
												const heldVerdict = settleHeldSubscribe(batchUd, topic, batchTokens[i]);
												if (heldVerdict === 'ack') {
													if (!controlGone && sendSubscribedT(ws, topic, ref) === CONTROL_GONE_T) controlGone = true;
													continue;
												}
												if (heldVerdict === 'deny-unwind') {
													unwindRevokedMembership(ws, topic);
													runUnsubscribeHook(handler.unsubscribe, ws, topic, { platform: batchUd[WS_PLATFORM] });
												}
												if (!controlGone && sendDeniedT(ws, topic, ref, 'FORBIDDEN') === CONTROL_GONE_T) controlGone = true;
												continue;
											}
											if (controlGone || isClosePending(ws)) {
												settlePendingSubscribe(batchUd, topic, batchTokens[i]);
												continue;
											}
											if (exceedsSubscriptionCap({ held, size: udSubs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
												settlePendingSubscribe(batchUd, topic, batchTokens[i]);
												if (_keptAll !== null) _handBack.push([topic, 'RATE_LIMITED']);
												if (!controlGone && sendDeniedT(ws, topic, ref, 'RATE_LIMITED') === CONTROL_GONE_T) controlGone = true;
												continue;
											}
											// Revocation tombstone: a platform.unsubscribe that landed during
											// the hook or resume awaits cancelled this topic - discard the
											// grant and answer the client truthfully rather than acking it.
											if (!settlePendingSubscribe(batchUd, topic, batchTokens[i], true)) {
												if (!controlGone && sendDeniedT(ws, topic, ref, 'FORBIDDEN') === CONTROL_GONE_T) controlGone = true;
												continue;
											}
											try { ws.subscribe(topic); }
											catch { closedWsAbortsT++; controlGone = true; continue; }
											addWireSubscription(udSubs, topic, ref, SUBSCRIBE_AUTHZ_T);
											if (_batchCap) {
												// Batch: honor only a per-topic map watermark; a bare number is ambiguous
												// across topics (it would apply one floor to all and could wrongly skip a
												// lagging topic), so ignore it here - the pre-window floor covers that topic.
												const _cov = (_batchCovered !== null && typeof _batchCovered === 'object') ? coveredSeqForT(_batchCovered, topic) : undefined;
												if (flushResumeTopicT(_batchCap, topic, _cov)) break;
											}
											if (isClosePending(ws) || isSettledSubscriptionRegistry(udSubs)) break;
											if (udSubs.has(topic)) {
												const sharedEntry = resolveSharedTopicOnSubscribeT(topic);
												if (sharedEntry !== undefined) {
													if (canBatchWireIdsT) {
														(pendingCohortJoinsT ??= []).push({ topic, entry: sharedEntry });
													} else {
														joinCohortT(ws, batchUd, topic, sharedEntry);
													}
												}
											}
											if (deferAcksForWireBatchT) {
												(deferredSubscribedAcksT ??= []).push(topic);
											} else if (!controlGone && sendSubscribedT(ws, topic, ref) === CONTROL_GONE_T) {
												controlGone = true;
											}
										}
										if (pendingCohortJoinsT !== null && !controlGone && !isClosePending(ws) && !isSettledSubscriptionRegistry(udSubs)) {
											joinCohortsBatchT(ws, batchUd, pendingCohortJoinsT);
										}
										if (deferredSubscribedAcksT !== null) {
											for (let j = 0; j < deferredSubscribedAcksT.length; j++) {
												if (!controlGone && sendSubscribedT(ws, deferredSubscribedAcksT[j], ref) === CONTROL_GONE_T) controlGone = true;
											}
										}
									} finally {
										deliveryAuthorization.finish(fanout);
									}
								} finally {
									if (_batchCap) discardResumeCaptureT(_batchCap);
								}
								// The refusals collected above hand their offsets back now that the frame
								// is done, except for a topic this frame recovered through another entry
								// and now holds: its history went out, and the retry would replay it again.
								for (let h = 0; h < _handBack.length; h++) {
									const _hb = _handBack[h][0];
									if (_recoverSeqs !== null && Object.hasOwn(_recoverSeqs, _hb) && udSubs.has(_hb)) continue;
									returnDeferredRecover(_hb, _keptAll.get(_hb), _handBack[h][1]);
								}
								return;
							}
							if (msg.type === 'reply' && hasRefT(msg.ref)) {
								const pending = ws.getUserData()[WS_PENDING_REQUESTS];
								const entry = pending?.get(msg.ref);
								if (entry) {
									pending.delete(msg.ref);
									clearTimer(entry.timer);
									if (typeof msg.error === 'string') entry.reject(new Error(msg.error));
									else entry.resolve(msg.data);
								}
								return;
							}
							if (msg.type === 'resume' && typeof msg.sessionId === 'string' &&
								msg.lastSeenSeqs && typeof msg.lastSeenSeqs === 'object') {
								// Mirror production: forward the per-topic epochs the
								// client presented (parallel to lastSeenSeqs) so
								// the hook can compare each to platform.topicEpoch and
								// choose gap-fill or cold-rehydrate. Absent for an old
								// client; the hook then treats every topic as a match.
								const lastSeenEpochs = (msg.lastSeenEpochs && typeof msg.lastSeenEpochs === 'object')
									? msg.lastSeenEpochs
									: undefined;
								// Mirror production: the keys are authorized synchronously
								// before the hook sees them, and each refused key is told.
								// This is a published test double, and a double that hands
								// the app's replay backend topics production refuses passes
								// exactly the case it exists to catch.
								if (handler.resume) {
									const resumeUdT = ws.getUserData();
									const resumePlatformT = resumeUdT[WS_PLATFORM];
									const authorizedT = authorizeResumeTopics({
										ud: resumeUdT,
										seqs: msg.lastSeenSeqs,
										epochs: lastSeenEpochs,
										allowNonAscii: ALLOW_NON_ASCII_TOPICS_T,
										allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE_T,
										authorizationInForce: SUBSCRIBE_AUTHZ_T || Boolean(handler.subscribe) || Boolean(handler.subscribeBatch)
									});
									for (let i = 0; i < authorizedT.refused.length; i++) {
										const abortsBefore = closedWsAbortsT;
										// Cut for blowing its control budget, or already closed: as in
										// production, nobody is left to answer.
										if (sendControlT(ws, replayDeniedFrame(authorizedT.refused[i][0], authorizedT.refused[i][1])) === 2 &&
											(resumeUdT[WS_CONTROL_BUDGET] === null || closedWsAbortsT !== abortsBefore)) return;
									}
									if (Object.keys(authorizedT.seqs).length > 0) {
										if (exceedsPendingResumeCap({ pending: resumeUdT[WS_PENDING_RESUMES] ?? 0, max: MAX_PENDING_RESUMES_PER_CONNECTION })) {
											try { ws.end(1013, 'Too many concurrent resumes'); } catch { closedWsAbortsT++; }
											return;
										}
										resumeUdT[WS_PENDING_RESUMES] = (resumeUdT[WS_PENDING_RESUMES] ?? 0) + 1;
										try {
											// Mirror production: await the user hook so
											// per-topic replay completes before the
											// `resumed` ack tells the client to switch
											// to live mode.
											await handler.resume(ws, {
												sessionId: msg.sessionId,
												lastSeenSeqs: authorizedT.seqs,
												lastSeenEpochs: authorizedT.epochs,
												platform: resumePlatformT
											});
										} catch (err) {
											reportResumeHookError(err);
										} finally {
											const prev = resumeUdT[WS_PENDING_RESUMES];
											resumeUdT[WS_PENDING_RESUMES] = typeof prev === 'number' && prev > 0 ? prev - 1 : 0;
										}
										if (!wsConnections.has(ws) || isClosePending(ws) || isSettledSubscriptionRegistry(resumeUdT[WS_SUBSCRIPTIONS])) return;
									}
								}
								sendControlT(ws, resumedFrame(msg.ref));
								return;
							}
							if (msg.type === 'request-n') {
								const slot = ws.getUserData()[WS_LEASE];
								if (slot) {
									// The frame's reported backlog is the saturation reading
									// (mirror of the production handler): the mirror gate
									// never consumes a permit, so reading it here would
									// always say 0.
									slot.saturation = leaseReportedSaturation(msg.queued, slot.gate.granted());
									slot.gate.requestN(DEFAULT_GRANT.requestCount, DEFAULT_GRANT.ttlMs);
									sendLeaseGrantT(ws, slot);
								}
								return;
							}
							if (msg.type === 'ingress-bind' && typeof msg.id === 'number' && typeof msg.kind === 'string') {
								// Client binds a client-allocated ingress id to a
								// decode+route destination (mirror of the production
								// handler). Unknown kind -> no bind, no ack, JSON fallback.
								const bindUd = ws.getUserData();
								if (!bindUd?.[WS_CAPS]?.has(WIRE_INGRESS_CAP)) return;
								const bound = bindIngress(bindUd, ws, msg.id, msg.kind, msg.target);
								if (bound === true) {
									sendControlT(ws, ingressBoundFrame(msg.id));
								} else if (bound === null) {
									sendControlT(ws, ingressRefusedFrame(msg.id));
								}
								return;
							}
							if (msg.type === 'game') {
								// Client-driven relay publish (the game lane). The topic is
								// the connection's publish grant, never client-supplied.
								// Ungranted or an invalid event name -> game-denied; granted ->
								// stamp seq, fan out to the room excluding this sender, echo id.
								// `data` carries the raw frame so the byte-rate buckets
								// charge this lane like every other application-work
								// lane; the game work itself reads only `msg`.
								await runAdmittedMessageWork(messageAdmission, ws, { msg, platform, data: message }, runGameApplicationWorkT, rejectApplicationMessageT);
								return;
							}
							if (msg.type === 'liveness' && isLivenessProbe(message, ws.getUserData()[WS_CAPS])) {
								let reply = LIVENESS_FRAME;
								if (typeof msg.c === 'number' && Number.isFinite(msg.c) && Object.keys(msg).length === 2) {
									const s = wallEpoch();
									if (typeof s === 'number' && Number.isFinite(s)) {
										reply = '{"type":"liveness","c":' + msg.c + ',"s":' + s + '}';
									}
								}
								sendControlT(ws, reply);
								return;
							}
						} else {
							msg = undefined;
						}
					}
				}

				for (const waiter of messageWaiters) {
					clearTimer(waiter.timer);
					waiter.resolve({ data: Buffer.from(message).toString(), isBinary });
				}
				messageWaiters = [];

				// `msg` is the JSON-parsed envelope when the prefix matched + parsed
				// to an object + no control type matched; otherwise undefined.
				await runAdmittedMessageHook(messageAdmission, getMountedMessageHook(ws), ws, { data: message, isBinary, msg, platform: ws.getUserData()[WS_PLATFORM] }, rejectApplicationMessageT, true);
			} catch (error) {
				containMessageWorkFailure(ws, error);
			}
		},

		drain(ws) {
			// A backpressure-deferred close drains ahead of every other lane so no
			// further application or control frames are queued before the close frame.
			if (flushPendingClose(ws) || failedOpenConnections.has(ws)) return;
			// As production: a drain whose held frame was refused closed the
			// connection, and nothing more runs for it.
			if (!deliveryAuthorization.drain(ws)) return;
			// As production: a lease window refused past the backpressure limit
			// goes out first, then any sendCoalesced traffic held back by
			// backpressure, then the app drain hook inside its boundary.
			const lease = ws.getUserData()[WS_LEASE];
			if (lease && lease.regrant) {
				lease.gate.requestN(DEFAULT_GRANT.requestCount, DEFAULT_GRANT.ttlMs);
				sendLeaseGrantT(ws, lease);
			}
			flushWireRetirements(ws, sendControlStatusT);
			flushCoalescedForT(ws);
			if (handler.drain) runDrainHook(handler, ws, { platform: ws.getUserData()[WS_PLATFORM] });
		},

		close(ws, code, message) {
			clearPendingClose(ws);
			deliveryAuthorization.closed(ws);
			messageAdmission.close(ws);
			const failedOpen = failedOpenConnections.has(ws);
			releaseFailedOpenTeardown(ws);
			if (failedOpen) return;
			const ud = ws.getUserData() || {};
			const subscriptionSlot = ud[WS_SUBSCRIPTIONS];
			const subs = isSet(subscriptionSlot) ? subscriptionSlot : new Set();
			const pending = ud[WS_PENDING_REQUESTS];
			if (pending && pending.size > 0) {
				for (const entry of pending.values()) {
					clearTimer(entry.timer);
					try {
						entry.reject(new Error(adapterErrorMessage(
							ADAPTER_ERROR_IDS.REQUEST_CLOSED,
							!entry.held && entry.status !== 2
								? REQUEST_CLOSED_DETAIL.UNANSWERED
								: REQUEST_CLOSED_DETAIL.NEVER_SENT
						)));
					} catch {}
				}
				pending.clear();
			}
			const stats = ud[WS_STATS];
			const closePlatform = ud[WS_PLATFORM];
			const intent = getCloseDeadlineIntent(ws);
			const closeCode = intent?.code ?? code;
			const closeMessage = intent?.message ?? message;
			const ctx = stats
				? {
					code: closeCode,
					message: closeMessage,
					leave: closeCode === LEAVE_CLOSE_CODE,
					platform: closePlatform,
					subscriptions: subs,
					id: ud[WS_SESSION_ID],
					duration: monotonicNow() - stats.openedAt,
					messagesIn: stats.messagesIn,
					messagesOut: stats.messagesOut,
					bytesIn: stats.bytesIn,
					bytesOut: stats.bytesOut
				}
				: { code: closeCode, message: closeMessage, leave: closeCode === LEAVE_CLOSE_CODE, platform: closePlatform, subscriptions: subs };
			if (deliveryAuthorization.isRecoveryClose(ws) || isDeferredRecoveryClose(ws)) ctx.recovery = true;
			// Mirror production handler.js: the per-connection cleanup (cap
			// counts, wire-codec state, the connection set) sits in a finally,
			// so it runs whatever happens above it - otherwise a leaked cap count
			// would wedge a codec's JSON fast path on and a stateful codec's
			// per-connection state would never be freed. The close hook's own
			// throw is caught by its boundary before it gets here.
			try {
				// Mirror production: the app close hook stays silent for a
				// connection refused at open (a failed attribution) - its open
				// hook never ran, and a counter paired across open/close must
				// not go negative. The session id's absence marks exactly
				// those connections; the finally cleanup still runs.
				if (ud[WS_SESSION_ID] !== undefined) runCloseHook(handler, ws, ctx);
			} finally {
				wsConnections.delete(ws);
				gameFanoutSocketsT.delete(ws);
				capCountsT.adjust(ud[WS_CAPS], null);
				accountClosedLogicalSubscriptions(subs);
				if (ud[WS_CONNECTION_PERMIT]) {
					ud[WS_CONNECTION_PERMIT] = undefined;
					admission.releaseConnection();
					gConnectionHeadroomT?.set(admission.connectionHeadroom);
				}
				detachWireStatesT(ws, ud);
				ud[WS_TOPIC_IDS] = undefined;
				// Emptied once released: the simulator's socket still answers
				// getUserData after close, so a late tracked leave would otherwise
				// find the topic here and release its reference a second time.
				const sc = ud[WS_SHARED_COHORTS];
				if (sc) {
					for (const t of sc) {
						sharedWireIds.release(t);
						pruneSharedTopicT(t);
					}
					sc.clear();
				}
				if (ud[WS_ANNOUNCED_SHARED_IDS]) {
					ud[WS_ANNOUNCED_SHARED_IDS].clear();
					ud[WS_ANNOUNCED_SHARED_IDS] = undefined;
				}
				releaseSharedJsonCohortsT(ud);
				if (ud[WS_LEASE]) ud[WS_LEASE] = undefined;
			}
		}
	});

	// app.ws handles real handshakes; uWS yields every request on this path
	// whose key is not 24 characters long past it. Mirrors the production
	// handler: an attempted upgrade among those is refused 400, always, and a
	// browser NAVIGATION gets the holding page or the accessible 503 at
	// capacity when a ceiling (perTickBudget included) is enabled. Without one
	// it yields on, as it did before this route existed.
	const admissionCeiling = admission.maxConcurrent > 0 || admission.maxConnections > 0 || ADMISSION_PER_TICK_BUDGET > 0;
	// Mirrors the production handler: the navigation refusal backs off
	// exactly like the upgrade refusal, one number per condition.
	const navigationRetryAfter = () => {
		const lvl = postureLevelT();
		const spread = lvl === 'siege' ? 1.5 : lvl === 'elevated' ? 1.0 : 0.5;
		return WAITING_ROOM !== null
			? WAITING_ROOM.jitteredRetryAfter(spread)
			: jitterRetryAfter(REFUSAL_RETRY_AFTER_SECONDS, spread);
	};
	app.get(wsPath, guardFramingMirror((res, req) => {
		if (isWebSocketUpgradeAttempt(readUwsHandshake(req))) {
			if (refuseWebSocketFraming(res, req, true)) return;
			mUpgradeRejectedT?.inc({ reason: 'malformed_handshake' });
			sendHandshakeRefusal(res, 400);
			return;
		}
		if (!admissionCeiling) {
			req.setYield(true);
			return;
		}
		res.onAborted(() => {});
		const atCapacity = postureLevelT() === 'siege' || !admission.hasCapacity();
		if (!atCapacity) {
			if (refuseWebSocketFraming(res, req, false)) return;
			res.cork(() => {
				res.writeStatus('426 Upgrade Required');
				res.writeHeader('upgrade', 'websocket');
				res.writeHeader('connection', 'Upgrade');
				res.writeHeader('content-type', 'text/plain');
				res.end('WebSocket upgrade required');
			});
			return;
		}
		const html = negotiateRejection(req.getHeader('accept'), req.getHeader('upgrade')) === 'html';
		if (html && WAITING_ROOM !== null) {
			sendWaitingRoomPage(res, WAITING_ROOM.renderResponse(
				undefined,
				createWaitingRoomRequest(req)
			));
			return;
		}
		if (refuseWebSocketFraming(res, req, false)) return;
		if (html) {
			sendWaitingRoomPage(res, {
				body: buildAccessibleCapacityRefusalPage(),
				lang: 'en',
				dir: 'ltr',
				headers: [['retry-after', String(navigationRetryAfter())]],
				varyAcceptLanguage: false
			}, '503 Service Unavailable');
			return;
		}
		const retryAfter = navigationRetryAfter();
		res.cork(() => {
			res.writeStatus('503 Service Unavailable');
			res.writeHeader('content-type', 'text/plain');
			res.writeHeader('retry-after', String(retryAfter));
			res.end('Server is at upgrade capacity, please retry');
		});
	}));

	// Waiting-room poll + holding page. Mirrors the production handler routes:
	// read-only, registered whenever the waiting room is enabled, and the poll
	// probes capacity via `admission.hasCapacity()` without consuming a slot.
	if (WAITING_ROOM !== null) {
		// The same pure window math the production handler uses, so stale
		// windows decay identically in both.
		const pollCounter = createPollCounter(WAITING_ROOM.pollIntervalMs);
		const currentQueueDepth = () => pollCounter.depth(now());

		app.get(WAITING_ROOM.admitCheckPath, guardFramingMirror((res) => {
			res.onAborted(() => {});
			pollCounter.record(now());
			// Siege always reports busy, even with free slots; normal/elevated
			// keep `hasCapacity()` as the source of truth. Mirrors production.
			if (postureLevelT() !== 'siege' && admission.hasCapacity()) {
				res.cork(() => {
					res.writeStatus('200 OK');
					res.writeHeader('content-type', 'application/json');
					res.writeHeader('cache-control', 'no-store');
					res.end('{"admit":true}');
				});
				return;
			}
			const queueDepth = currentQueueDepth();
			const estimatedSeconds = WAITING_ROOM.estimateSeconds(queueDepth);
			const pollAfterMs = postureLevelT() === 'siege'
				? WAITING_ROOM.pollIntervalMs * 2
				: WAITING_ROOM.pollIntervalMs;
			res.cork(() => {
				res.writeStatus('202 Accepted');
				res.writeHeader('content-type', 'application/json');
				res.writeHeader('cache-control', 'no-store');
				res.end(
					'{"admit":false,"queueDepth":' + queueDepth +
					',"estimatedSeconds":' + estimatedSeconds +
					',"pollAfterMs":' + pollAfterMs + '}'
				);
			});
		}));

		app.get(WAITING_ROOM.path, guardFramingMirror((res, req) => {
			res.onAborted(() => {});
			const page = WAITING_ROOM.renderResponse(
				currentQueueDepth(),
				createWaitingRoomRequest(req)
			);
			sendWaitingRoomPage(res, page);
		}));
	}

	// Reserved admin / observability route, mirroring handler.js: when the app's
	// WS handler exports `admin(request)`, mount it at /__realtime/* and bridge
	// the uWS request to the Web Request/Response contract the handler speaks.
	// All authorization lives in the app handler; this is pure plumbing. The
	// mirror buffers the request body fully before constructing the Request
	// (production streams it); both deliver the same Request to the handler.
	if (adminPath !== false && typeof handler.admin === 'function') {
		app.any(adminPath + '/*', guardFramingMirror((res, req) => {
			const method = req.getMethod().toUpperCase();
			const pathname = req.getUrl();
			const query = req.getQuery();
			// Same refusal as the production admin route: this lane builds a
			// Request too, so a method the fetch specification forbids would throw
			// out of it, and the answer the RFC requires is 405 with Allow, not
			// the 400 the construction guard below would give.
			if (FORBIDDEN_METHODS.has(method.toLowerCase())) return send405(res);
			// HEAD reaches this `any` mount too and takes headers without payload,
			// as the production admin lane does.
			const headOnly = method === 'HEAD';
			// Repeated header lines are merged per header class, mirroring the
			// production admin route. An ambiguous framing / identity header is
			// refused below, as soon as the error writer exists.
			/** @type {Record<string, string>} */
			const adminHeaders = {};
			const ambiguousAdminHeader = collectRequestHeaders(req, adminHeaders);
			const adminUrl = query ? `${pathname}?${query}` : pathname;

			let adminAborted = false;
			// Mirrors production: the handler's request.signal aborts when the client
			// goes away before the body has arrived - this lane buffers a body in
			// full before the handler runs, so that is a request without one.
			let adminBodyReceived = false;
			/** @type {AbortController | null} */
			let adminController = null;
			// As production, a disconnect also stops the read of the handler's
			// Response body.
			/** @type {{ cancelResponse: (() => void) | null }} */
			const adminReading = { cancelResponse: null };
			onHttpAborted(res, () => {
				adminAborted = true;
				adminReading.cancelResponse?.();
				if (!adminBodyReceived) adminController?.abort();
			});

			const failAdmin = (status, closeConnection = false) => {
				if (adminAborted) return;
				res.cork(() => {
					res.writeStatus(String(status));
					res.writeHeader('content-type', 'application/json');
					res.writeHeader('cache-control', 'no-store');
					res.writeHeader('x-content-type-options', 'nosniff');
					endText(res, status === 400 ? '{"error":"bad request"}' : '{"error":"internal error"}', headOnly, closeConnection);
				});
			};

			if (ambiguousAdminHeader !== null) {
				// Pending until the check phase, as deferFramingRefusal keeps it in
				// production; the abort flag above guards the late write.
				if (isFramingHeader(ambiguousAdminHeader)) setImmediateTimer(() => failAdmin(400, true));
				else failAdmin(400);
				return;
			}
			// The Host value is the URL's authority, so one carrying a path or a
			// query would pick the pathname checked below. Refused as production
			// refuses it; uWS has already refused a request with no Host at all.
			if (invalidHost(adminHeaders.host)) {
				failAdmin(400);
				return;
			}

			// The route matched the RAW path and building a Request normalizes
			// dot segments, so `${adminPath}/../reflect` matches this route and
			// would hand `handler.admin` a request whose pathname is `/reflect`
			// - outside the prefix that was routed and outside the namespace the
			// handler dispatches on. Refused here, as production does, and
			// before any body is read.
			let adminParsed;
			try {
				adminParsed = new URL('http://' + adminHeaders.host + adminUrl);
			} catch { failAdmin(400); return; }
			if (adminParsed.pathname !== adminPath &&
				!adminParsed.pathname.startsWith(adminPath + '/')) {
				failAdmin(400);
				return;
			}

			const writeAdmin = (response) => {
				Promise.resolve(response.body ? readResponseBytes(response.body, adminReading) : null)
					.then((body) => {
						if (adminAborted) return;
						res.cork(() => {
							res.writeStatus(String(response.status));
							let hasCTO = false;
							const nominated = responseConnectionHeaders(response.headers);
							for (const [k, v] of response.headers) {
								if (k === 'content-length' || k === 'set-cookie' || k === 'date' || isResponseHopHeader(k, nominated)) continue;
								if (k === 'x-content-type-options') hasCTO = true;
								res.writeHeader(k, responseHeaderBytes(v));
							}
							if (!hasCTO) res.writeHeader('x-content-type-options', 'nosniff');
							for (const c of nominated?.has('set-cookie') ? [] : response.headers.getSetCookie()) res.writeHeader('set-cookie', responseHeaderBytes(c));
							if (body && body.byteLength) {
								if (headOnly) res.endWithoutBody(body.byteLength);
								else res.end(body);
							} else {
								endBodyless(res, response.status, responseContentLength(response.headers), headOnly);
							}
						});
					})
					.catch(() => failAdmin(500));
			};

			const runAdmin = (body) => {
				let request;
				try {
					adminController = new AbortController();
					request = new Request(adminParsed, { method, headers: adminHeaders, body, signal: adminController.signal });
				} catch { failAdmin(400); return; }
				Promise.resolve()
					.then(() => handler.admin(request))
					.then((response) => {
						if (adminAborted) { discardResponseBody(response); return; }
						if (!(response instanceof Response)) { failAdmin(500); return; }
						try { assertResponseStatus(response.status); }
						catch (error) { discardResponseBody(response); throw error; }
						writeAdmin(response);
					})
					.catch(() => failAdmin(500));
			};

			if (method === 'GET' || method === 'HEAD') { runAdmin(undefined); return; }
			/** @type {Buffer[]} */
			const adminChunks = [];
			res.onData((chunk, isLast) => {
				adminChunks.push(Buffer.from(new Uint8Array(chunk)));
				if (isLast) {
					adminBodyReceived = true;
					runAdmin(adminChunks.length ? Buffer.concat(adminChunks) : undefined);
				}
			});
		}));
	}

	// Liveness route, mirroring handler.js: always 200 while the process is up,
	// INCLUDING during a drain (a liveness probe must never restart a draining
	// instance mid-shutdown), so it does NOT consult the lifecycle state.
	// GET and HEAD, as production registers them: a HEAD-probing balancer reads
	// the same status with no body.
	if (probeMounted(healthCheckPath)) {
		const liveness = (res, req) => {
			const headOnly = req.getMethod() === 'head';
			res.onAborted(() => {});
			res.cork(() => {
				res.writeStatus('200 OK');
				if (headOnly) res.endWithoutBody(2);
				else res.end('OK');
			});
		};
		app.get(healthCheckPath, guardFramingMirror(liveness));
		app.head(healthCheckPath, guardFramingMirror(liveness));
	}

	// Readiness route, mirroring handler.js: 200 'ready' in the one ready state,
	// 503 in every other one with the state's name as the body - `starting`
	// during boot, `draining` from the start of close(), `closed` afterwards.
	if (readinessCheckPath !== false) {
		const readiness = (res, req) => {
			const headOnly = req.getMethod() === 'head';
			res.onAborted(() => {});
			if (lifecycleT !== 'ready') {
				const state = lifecycleT;
				res.cork(() => {
					res.writeStatus('503 Service Unavailable');
					if (headOnly) res.endWithoutBody(state.length);
					else res.end(state);
				});
			} else {
				res.cork(() => {
					res.writeStatus('200 OK');
					if (headOnly) res.endWithoutBody(5);
					else res.end('ready');
				});
			}
		};
		app.get(readinessCheckPath, guardFramingMirror(readiness));
		app.head(readinessCheckPath, guardFramingMirror(readiness));
	}

	// Catch-all mirrors production's framing and request-target validation
	// (such as OPTIONS *) on paths the test harness does not mount.
	app.any('/*', guardFramingMirror((res, req) => {
		const headOnly = req.getMethod() === 'head';
		res.onAborted(() => {});
		res.cork(() => {
			res.writeStatus('404 Not Found');
			if (headOnly) res.endWithoutBody(0);
			else res.end('');
		});
	}));

	const address = host === undefined ? 'localhost' : (host.includes(':') ? '[' + host + ']' : host);
	const endpoint = host === undefined ? '*' : address;
	return new Promise((resolve, reject) => {
		const onListen = async (listenSocket, cause) => {
			if (!listenSocket) return reject(testServerListenError(endpoint, port, cause));
			const boundPort = uWS.us_socket_local_port(listenSocket);

			// Fire the user's `init` hook once the test server is listening,
			// before resolving createTestServer(). Mirrors production
			// handler.js semantics: throwing init rejects the createTestServer
			// promise so test setup failure is loud. An optional test `primaryInit`
			// runs once first (mirroring the production primary-thread hook) and its
			// result is surfaced as `workerData` - null when unset, matching
			// single-process mode which has no primary thread.
			try {
				advertiseReplayAuthority(platform);
				if (metrics != null) bindMetricsT(metrics);
				if (typeof init === 'function') {
					const testWorkerData = typeof primaryInit === 'function'
						? ((await primaryInit({ env: process.env })) ?? null)
						: null;
					await Reflect.apply(init, handler, [{ platform, workerData: testWorkerData }]);
				}
				noticeOpenSubscribe({
					handlers: handler,
					armed: SUBSCRIBE_AUTHZ_T,
					stated: options.authorizeWireSubscribe !== undefined
				});
			} catch (err) {
				lifecycleT = 'closed';
				releaseAdvertisedReplayAuthority(platform);
				detachPluginMetricMirror(activeMetricsT, metricMirrorT);
				try { uWS.us_listen_socket_close(listenSocket); } catch {}
				return reject(err);
			}

			// Readiness commits HERE, not at the bind, exactly as production does:
			// the socket is open while `init` runs so arriving connections queue
			// rather than being refused, and /readyz answers 503 `starting` for that
			// whole window. An app whose init hook probes its own readiness sees the
			// same answer it would get from a real instance.
			lifecycleT = 'ready';

			async function shutdown() {
				// A closed server never reports again: cancel the relay codec
				// and unsent JSON fallback summaries still pending.
				reportRelayCodecFailureOnceT.dispose();
				reportUnsentJsonFallbackT.dispose();
				// Enter the draining state at the start of graceful shutdown,
				// mirroring production's `beginDrain()` - the readiness route now
				// reports 503 `draining` while we drain.
				lifecycleT = 'draining';
				// Failed opens never joined wsConnections. Cancel their deferred close
				// and terminate them explicitly when no earlier attempt is inside its
				// retry deadline. Their weak marker suppresses every application hook,
				// while strong retry state expires independently of callback arrival.
				const failedOpenAttempts = new WeakSet();
				closeFailedOpenConnections(failedOpenAttempts);
				// Fire `shutdown` hook before kicking connections so the
				// hook sees a healthy platform. Throws are logged-and-
				// ignored (best-effort, mirrors production).
				//
				// THE HOOK GETS PRODUCTION'S CONTEXT AND PRODUCTION'S BUDGET.
				// Handing it `{ platform }` alone and awaiting it forever made
				// this server disagree with the deployment it stands in for on
				// both halves of the contract an app writes its hook against: the
				// hook could not read `reason` / `signal` / `deadline`, so a flush
				// that gives up cleanly when the budget is spent had no way to be
				// exercised, and a hook that never settles passed here while
				// production cut it off at SHUTDOWN_TIMEOUT and logged that its
				// work did NOT finish. Same env knob, same default, same 0-means-
				// unbounded spelling, read at close() so a test can set it per
				// case. The one difference from production: ENV_PREFIX is not
				// applied here, the harness reads the bare name.
				const budgetMs = shutdownBudgetMs();
				const expiry = new AbortController();
				const budgetTimer = budgetMs > 0 ? setTimer(() => expiry.abort(), budgetMs) : null;
				// Null with no budget, which is how a hook reads "nothing will cut
				// me off" rather than having to guess from a far-future number.
				const signal = budgetMs > 0 ? expiry.signal : null;
				const deadline = budgetMs > 0 ? wallEpoch() + budgetMs : null;
				if (typeof handler.shutdown === 'function') {
					const started = monotonicNow();
					try {
						// The rejection handler is attached BEFORE the race: once
						// the race is lost nothing awaits the hook any more, and a
						// late rejection would surface as an unhandled rejection in
						// the middle of teardown.
						const hook = Promise.resolve(
							handler.shutdown({ platform, reason: 'shutdown', signal, deadline })
						).then(() => true, (err) => { reportShutdownHookError(err); return true; });
						// The hook keeps running after the budget expires - user
						// code cannot be interrupted - but it no longer holds the
						// close path.
						const settled = await Promise.race([hook, whenAbortedT(signal).then(() => false)]);
						if (!settled) {
							console.error(adapterConsoleLine(
								ADAPTER_ERROR_IDS.WS_SHUTDOWN_HOOK_UNSETTLED,
								`${(monotonicNow() - started).toFixed(0)}ms and the shutdown budget is spent; ` +
								'closing anyway - whatever the hook was flushing did NOT finish.'
							));
						}
					} catch (err) {
						// A hook that threw synchronously, before it ever returned a
						// promise. Log-and-continue: shutdown is best-effort.
						reportShutdownHookError(err);
					} finally {
						if (budgetTimer !== null) clearTimer(budgetTimer);
					}
				} else if (budgetTimer !== null) {
					clearTimer(budgetTimer);
				}
				// Advise clients to reconnect on a jittered schedule before closing
				// (opt-in via createTestServer({ reconnectDispersalMs }); 0 = no-op),
				// mirroring production shutdown() so the dispersal path is testable.
				if (options.reconnectDispersalMs > 0) {
					platform.adviseReconnect({ windowMs: options.reconnectDispersalMs, close: false });
				}
				// Terminate and JOIN every tracked client socket first: a
				// client dial or close handshake still in flight when the
				// next test binds is exactly the cross-test contention that
				// makes parallel suites flaky. Joining is bounded - a socket
				// that never reports terminal cannot wedge teardown.
				await Promise.allSettled([...trackedClients].map((sock) => new Promise((resolve) => {
					if (sock.readyState === 3 /* CLOSED */) return resolve(undefined);
					let guard = null;
					const done = () => {
						if (guard !== null) { clearTimer(guard); guard = null; }
						resolve(undefined);
					};
					guard = setTimer(done, 1000);
					try {
						sock.once('close', done);
						sock.once('error', done);
					} catch { return done(); }
					try {
						if (typeof sock.terminate === 'function') sock.terminate();
						else sock.close();
					} catch { done(); }
				})));
				trackedClients.clear();
				// Mirror production graceful shutdown: end() (graceful) flushes
				// buffered frames + sends a clean 1001 close frame; close() drops
				// them and sends no code. Snapshot first - end() fires the close
				// handler, which mutates wsConnections mid-iteration. Some tests
				// inject a lightweight fake ws implementing only close(), so fall
				// back to it when end() is absent.
				for (const ws of [...wsConnections]) {
					if (typeof ws.end === 'function') deliveryAuthorization.end(ws, 1001, 'Test server closing');
					else ws.close(1001, 'Test server closing');
				}
				// As production shutdown: a connection whose delivery policy still
				// holds frames ends once they are out, each within timeoutMs, and
				// never past the shutdown budget.
				const heldEnds = deliveryAuthorization.ended();
				if (heldEnds !== null) {
					let budgetLeft = null;
					const spent = deadline === null ? null : new Promise((resolve) => {
						budgetLeft = setTimer(resolve, Math.max(0, deadline - wallEpoch()));
					});
					await (spent === null ? heldEnds : Promise.race([heldEnds, spent]));
					if (budgetLeft !== null) clearTimer(budgetLeft);
					// The budget is spent: a connection still waiting for held frames
					// is closed outright, as production force-closes its app.
					for (const ws of [...wsConnections]) {
						if (typeof ws.end === 'function') { try { ws.close(); } catch { /* already gone */ } }
					}
				}
				// Join the close callbacks those kicks fire, so a resolved
				// close() means the sockets are gone, not merely told to go.
				// Bounded: injected fake sockets without a close handler
				// never empty the set and must not hang teardown.
				const kickDeadline = monotonicNow() + 1000;
				while (wsConnections.size > 0 && monotonicNow() < kickDeadline) {
					await new Promise((r) => setTimer(r, 5));
				}
				for (const ws of [...wsConnections]) {
					clearPendingClose(ws);
					try { ws.close(); } catch { /* already closed */ }
				}
				wsConnections.clear();
				gameFanoutSocketsT.clear();
				try {
					closeFailedOpenConnections(failedOpenAttempts);
					uWS.us_listen_socket_close(listenSocket);
					// Accepting stops HERE, not when readiness flipped: the window
					// between the two is what the drain delay exists for, and
					// production moves the same state at the same point.
					lifecycleT = 'closed';
					detachPluginMetricMirror(activeMetricsT, metricMirrorT);
				} finally {
					releaseAdvertisedReplayAuthority(platform);
				}
			}

			// Publish the shared result before shutdown can synchronously re-enter
			// close(). Draining alone is not a guard: tests can toggle it directly.
			// Once closed, a later close() still retries any failed-open sockets
			// whose close threw or waited out a drain grace window, without
			// re-entering draining or running the shutdown hook again.
			let closing;
			function close() {
				if (closing) {
					if (lifecycleT === 'closed') closeFailedOpenConnections(new WeakSet());
					return closing;
				}
				const { promise, resolve, reject } = Promise.withResolvers();
				closing = promise;
				shutdown().then(resolve, reject);
				return promise;
			}

			resolve({
				url: `http://${address}:${boundPort}`,
				wsUrl: `ws://${address}:${boundPort}${wsPath}`,
				port: boundPort,
				platform,
				wsConnections,
				close,
				/**
				 * Register a client socket (any `ws`-shaped object) this server
				 * owns for teardown: close() will terminate it and await its
				 * terminal event before releasing the port. Returns the socket
				 * for inline use: `const ws = server.track(new WebSocket(url))`.
				 */
				track(sock) {
					trackedClients.add(sock);
					return sock;
				},
				waitForConnection(timeout = 5000) {
					return new Promise((resolve, reject) => {
						const timer = setTimer(
							() => reject(new Error('waitForConnection timed out')),
							timeout
						);
						connectionWaiters.push(() => { clearTimer(timer); resolve(undefined); });
					});
				},
				waitForMessage(timeout = 5000) {
					return new Promise((resolve, reject) => {
						const timer = setTimer(
							() => {
								messageWaiters = messageWaiters.filter(w => w.timer !== timer);
								reject(new Error('waitForMessage timed out'));
							},
							timeout
						);
						messageWaiters.push({ resolve(v) { clearTimer(timer); resolve(v); }, timer });
					});
				}
			});
		};
		try {
			if (host === undefined) app.listen(port, onListen);
			else app.listen(host, port, onListen);
		} catch (error) {
			reject(testServerListenError(endpoint, port, error));
		}
	});
}
