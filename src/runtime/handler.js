import { reportRecoverHookError } from './utils/recover-hook-diagnostic.js';
import { reportEmptyUpgradeAnswer, reportResumeHookError, reportSubscribeHookError } from './utils/hook-failure-diagnostic.js';
import { runSubscribeHook, runSubscribeBatchHook } from './utils/subscribe-hook-runner.js';
import 'SHIMS';
import { responseConnectionHeaders, responseContentLength, isResponseHopHeader, responseHeaderBytes } from './utils/response-headers.js';
import { isSet } from 'node:util/types';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import uWS from 'svelte-adapter-uws/internal/native';
import { prerendered, base } from 'MANIFEST';
import { env } from 'ENV';
// The bridge evaluates the user handler only after SvelteKit initialization.
import { server } from './_init.js';
import { wsModule } from './ws-handler-bridge.js';
import { metricsRegistry } from './metrics-bridge.js';
import { waitingRoomRenderer } from './waiting-room-renderer-bridge.js';
import { loadHtmlParser } from './utils/html-parser.js';
import { PRESSURE_REASON_CODES } from './observability-manifest.js';
import { ADAPTER_ERROR_IDS, REQUEST_CLOSED_DETAIL, adapterConsoleLine, adapterErrorMessage, adapterErrorDefinition } from './error-registry.js';
import { emitLifecycleEvent, emitOperationalEvent, formatDiagnostic, diagnosticError } from './diagnostic.js';
import { createRefusedUpgradeReport } from './utils/refused-upgrades.js';
import { privateValueMetadata } from './utils/observability-privacy.js';
import { probeOsPressureSources, emitPressureMetricTelemetry } from './utils/os-pressure.js';
import { parseCookies, createCookies } from './cookies.js';
import { mimeLookup, parse_as_bytes, parse_origin, writeChunkWithBackpressure, drainCoalesced, computePressureReason, computeTopPublishers, nextTopicSeq, createHlc, processEpoch, completeEnvelope, wrapBatchEnvelope, collapseByCoalesceKey, esc, isValidWireTopic, createScopedTopic, isOriginAllowed, isAuthOriginAccepted, canonicalizeAllowedOrigins, describeUnsafeSameOriginConfig, addressScope, createUpgradeAdmission, negotiateRejection, buildAccessibleCapacityRefusalPage, isCursorLaneUpgrade, hasWaitingRoom, resolveWaitingRoom, createWaitingRoomRequest, sendWaitingRoomPage, jitterRetryAfter, REFUSAL_RETRY_AFTER_SECONDS, SHUTDOWN_REFUSAL, createPollCounter, containMetricInstrument, mirrorRegistry, beginMetricRegistration, createPreAttachCounter, readFdLimits, countOpenFds, applyCapacityReason, createPosture, recordAdmissionRefusal, resolveRequestId, assert, fatal, readAssertionCounts, wireAssertionMetrics, beginPendingSubscribe, runningServerGrants, settlePendingSubscribe, settleHeldSubscribe, membershipUnconfirmed, heldLandingWouldAck, heldSubscribeIsAuthorized, joinedByServer, settleDeniedSubscribe, unwindRevokedMembership, tombstonePendingSubscribe, isPendingSubscribeCancelled, releaseDerivedSubscriptions, pendingSubscribeTotal, hasAnyPrefixSubscribeGate, runPrefixSubscribeGate, setSubscriptionAccountingHook, addWireSubscription, leaveAsPage, accountClosedLogicalSubscriptions, isSettledSubscriptionRegistry, isSubscriptionSettled, WS_SUBSCRIPTIONS, WS_PUBLISH_GRANT, WS_COALESCED, WS_SESSION_ID, WS_PENDING_REQUESTS, WS_PENDING_RESUMES, WS_STATS, WS_PLATFORM, CARRY_REQUEST_ID, CARRY_TRACE_CONTEXT, WS_CAPS, WS_TOPIC_IDS, WS_WIRE_STATE, WS_LEASE, WS_SHARED_COHORTS, WS_ANNOUNCED_SHARED_IDS, declareConnectionSlots, copyUpgradeUserData, MAX_SUBSCRIPTIONS_PER_CONNECTION, MAX_PENDING_SUBSCRIBES_PER_CONNECTION, MAX_PENDING_RESUMES_PER_CONNECTION, MAX_PENDING_REQUESTS_PER_CONNECTION, MAX_COALESCED_KEYS_PER_CONNECTION, TOPIC_SEQS_WARN_THRESHOLD, PUBLISH_WARN_DEDUP_MAX, WS_UPGRADE_GRANTS, WS_UPGRADE_STARTED, landPendingSubscribe } from './utils.js';
import { buildBinaryFrame, allocWireId, wireIdAnnounce, createCapCounts, leasePressureValue, leaseGrantSize, leaseReportedSaturation, samplePressureValue, leaseGrantFrame, controlFrameTooLargeFrame, isControlFramePrefix, DEFAULT_GRANT, WIRE_CLOCK_SYNC_TAG, buildClockSyncPong, parseClockSyncPing, HELLO_OK_CAP, WIRE_ID_BATCH_CAP, WIRE_NO_SEQ_CAP, helloOkFrame, evictUnsubscribedTopicWireIds } from './wire.js';
import { WIRE_REVISION, incompatibleHello } from './utils/wire-revision.js';
import { filterHelloCaps, allowHelloFrame } from './utils/hello-caps.js';
import { getWireCodec } from './handler/codec-registry.js';
import { dispatchIngressFrame, bindIngress, ingressOkFrame, ingressBoundFrame, ingressRefusedFrame, WIRE_INGRESS_CAP } from './handler/ingress.js';
import { registerGameIngress, gameLaneClusterSafe, relayClientGame, GAME_FANOUT_CAP } from './handler/game-ingress.js';
import { WS_CURSOR_MOVE_DISPATCH, dispatchCursorMoveToMessageHook, registerCursorMoveIngress } from './handler/cursor-ingress.js';
import { seqBound } from './handler/seq-bound.js';
import { now, monotonicNow, processMonotonicNow, wallEpoch, randomUuid, randomFloat, randomU32, randomBytes, setTimer, setIntervalTimer, clearTimer, clearIntervalTimer, setImmediateTimer, microtask } from './runtime.js';
import { statePool, staticCache, prerenderedDirStyle, wsConnections, topicSubscribers, failedOpenPendingCloses, topicPublishStats, pressureSnapshot, pressureListeners, publishRateListeners, lastPublishWarnAt, capCounts, gameFanoutSockets, decodeCache, counters, maxSeenSeq, divergenceDiagnostics, sharedTopics, sharedTopicPrefixes, subscribeAuth, originStreams, streamTracking, takeConfirmedGaps, GAP_CONFIRM_MS } from './handler/state.js';
import { computeStateHash, partitionActiveTopics } from './invariants.js';
import { DIVERGENCE_TOPIC_LIMIT, summarizeTopicSequences } from './divergence-diagnostics.js';
import { createConsistencyAuditor } from './auditor.js';
import { buildConnectionAuditSnapshot } from './audit-snapshot.js';
import { structuralResourceProbes, createResourceGrowthAuditor } from './leak-probes.js';
import { trackHttp, closeLoopHold, onHttpAborted, endBody, METHODS, send400, send413, send500, endText, endBodyless, bodylessCanClose, sendHandshakeRefusal, assertResponseStatus, declaresBody, refuseRequest, refuseHeaders, scanFraming, sendFramingRefusal, settleEscapedRequest } from './handler/http-helpers.js';
import { webSocketHandshakeRefusal, isWebSocketUpgradeAttempt, readUwsHandshake, readUwsUpgradeRequest } from './utils/ws-handshake.js';
import { invalidRequestTarget } from './utils/request-target.js';
import { acquireState, releaseState, openRequestSignal, closeRequestSignal } from './handler/state-pool.js';
import { envelopePrefix, envelopePrefixCacheSize, trimEnvelopePrefixCache } from './handler/envelope-cache.js';
import { batchRelay } from './handler/relay.js';
import { readHlc } from './handler/hlc.js';
import { textDecoder, ssl_cert, ssl_key, ssl_watch, is_tls, origin, xff_depth, address_header, protocol_header, host_header, port_header, body_size_limit, bodyLimitFor, resolveClientIp, resolveTransportAddress, isTrustedProxyPeer, _t_app, app, wsDebug, closeHookRegistered, get_origin, WS_COMPRESSION_ON, ADMIN_PATH } from './handler/config.js';
import { cacheDir, clientDir, prerenderedDir, _t_static, serveStatic, DECODE_CACHE_MAX, tryPrerendered } from './handler/static-assets.js';
import { registerAdmissionMetrics, createMetricRegistry, isBuiltInMetricsRegistry, withAdapterMetricsRegistration, replayBuiltInAdapterMetrics } from './utils/metrics.js';
import { bumpInUserData, bumpOut, maybeWarnTopicRegistry, BATCH_FRAME_WARN_BYTES, warnLargeBatchFrame, grantSizeFor, resolvePressureThresholds, setOsPressureSources, startPressureSampling, stopPressureSampling } from './handler/pressure-metrics.js';
import { hasRef, runUserSubscribeGate, hasUserSubscribeHook, sendSubscribed, sendSubscribedBatch, sendSubscribeDenied, flushCoalescedFor } from './handler/subscribe-hooks.js';
import { captureTransportSend, deliveryAuthorization, skippedEvents, turnPublishes } from './handler/delivery-authorization.js';
import { runUnsubscribeHook } from './utils/unsubscribe-hook.js';
import { knownWsExports, attestMessageHook, createOpenContext, getMountedMessageHook, runOpenHook, runDrainHook, runCloseHook } from './utils/hook-boundary.js';
import { subscribeRecorded, receivedTopics } from './utils/subscription-topics.js';
import { markSocketClosed, openUserData } from './utils/socket-receiver.js';
import { guardSocket } from './utils/socket-guard.js';
import { flushWireRetirements, sendWireRetirement } from './utils/wire-retirement.js';
import { DEFAULT_CLOSE_DRAIN_TIMEOUT_MS, beginOpen, corkUpgrade, endWithCloseGuard, isClosePending, flushPendingClose, clearPendingClose, getCloseDeadlineIntent, isDeferredRecoveryClose } from './utils/close-frame.js';
import { LEAVE_CLOSE_CODE } from './utils/close-contract.js';
import { sendControl, CONTROL_DELIVERED, CONTROL_REFUSED, CONTROL_GONE } from './handler/control-egress.js';
import { authorizeResumeTopics, replayDeniedFrame, replayTruncatedFrame, resumedFrame, takeDeferredRecover, takeDeferredRecovers, returnDeferredRecover } from './utils/resume-authorization.js';
import { LIVENESS_CAP, LIVENESS_FRAME, isLivenessProbe } from './handler/liveness.js';
import { ensureWireId, ensureWireState, wireStatePoisoned, poisonWireState, detachWireStates } from './handler/wire-state.js';
import { joinSharedCohort, joinSharedCohortsBatch, leaveSharedCohort, pruneSharedTopic, releaseSharedJsonCohorts } from './handler/cohort.js';
import { beginResumeCapture, discardResumeCapture, flushResumeTopic, coveredSeqFor } from './handler/resume-buffer.js';
import { signalRelayGaps, signalRelayStreamReset } from './handler/lifecycle.js';
import { releaseSharedWireId } from './handler/shared-wire-id.js';
import { readSubscribeHooks, wireSubscribeArmed, carriesPreParsedEnvelope, deniesWireSystemTopicSubscribe, deniesWireSubscribePreHook, deniesWireSubscribeLanding, wantsRecover, recoverIsRevoked, deniesRefLessRecover, deniesRefLessRecoverBatch, recoverRequiresRefFrame, exceedsSubscriptionCap, exceedsPendingSubscribeCap, exceedsPendingResumeCap } from './utils/subscribe-policy.js';
import { startPostureExport } from './utils/posture-export.js';
import { noticeUngrantedSubscribe } from './utils/open-subscribe-notice.js';
import { hasMultipleWorkers } from './handler/cluster-sequence-policy.js';
import { isUpgradeResponse, snapshotUpgradeHeaders, warnSetCookieOnUpgradeOnce } from './utils/upgrade-headers.js';
import { collectRequestHeaders, createRequest, declareSingleValuedProxyHeaders, framingRefusal, isFramingHeader } from './utils/request-headers.js';
import { createSlidingWindowLimiter, MAX_RATE_KEY_LEN } from './utils/rate-limiter.js';
import { createLoopHold, LOOP_HOLD_CLOSE_REASON, LOOP_HOLD_MS, PING_BYTES } from './utils/loop-hold.js';
import { CONTROL_FLOOD_CLOSE_CODE } from './utils/byte-budget.js';
import { containMessageWorkFailure, createMessageAdmission, runAdmittedMessageHook, runAdmittedMessageWork } from './utils/message-admission.js';
import { installAttribution, createAttributionFailureReporter } from './utils/attribution.js';
import { configureEgress } from './handler/egress-budget.js';
import { recordBackpressureDrop } from './utils/backpressure.js';
import {
	createTransportMetricHooks,
	HTTP_DURATION_BUCKETS,
	UPGRADE_DURATION_BUCKETS,
	WS_MESSAGE_DURATION_BUCKETS,
	WS_CONNECTION_DURATION_BUCKETS
} from './transport-metrics.js';
import { activeTraceContext, recordTraceException, traceHttp, traceOperation, tracingEnabled } from './tracing.js';
import { incomingTraceContext } from './handler/trace-parent.js';

function traceUpgradeRejection(req, headers, reason, peer) {
	if (!tracingEnabled) return;
	// `req` is optional: a caller that has already left the uWS tick passes null
	// rather than a handle whose every read throws. A null `headers` short-
	// circuits before this, and the fallback below is only reached when headers
	// is undefined - so the optional calls are what stop that combination
	// becoming a TypeError instead of a missing trace parent.
	const parent = headers === null
		? null
		: incomingTraceContext(headers ?? {
			traceparent: req?.getHeader('traceparent'),
			tracestate: req?.getHeader('tracestate')
		}, peer);
	traceOperation('adapter.websocket.admission', {
		kind: 'server',
		parent,
		attributes: {
			'network.protocol.name': 'websocket',
			'admission.outcome': 'rejected',
			'admission.reason': reason
		}
	}, () => undefined);
}

// WS_DEBUG upgrade outcomes: one line per upgrade, carrying the request id and
// the client address class only - never headers, cookies or userData. Callers
// test `wsDebug` first, so a server without it pays one branch per outcome.
// A refusal written before the headers are read reports the id the client
// sent (null without one) and the class of the transport peer; from the origin
// check on, the class of the client address the proxy settings resolve. Every
// line names which one it carries in `addressSource` ('transport' or
// 'resolved'), since behind a proxy the two differ for the same client.

/** The carried upgrade facts the admitted line reports from `open`. */
const CARRY_UPGRADE_DEBUG = Symbol('adapter-uws.carry.upgrade-debug');

/** @param {any} req */
function debugRequestId(req) {
	return resolveRequestId(req.getHeader('x-request-id')) || null;
}

/**
 * @typedef {{ address: string, addressSource: 'transport' | 'resolved' }} DebugAddress
 */

/**
 * @param {any} res
 * @returns {DebugAddress}
 */
function debugPeerScope(res) {
	return { address: addressScope(textDecoder.decode(res.getRemoteAddressAsText())), addressSource: 'transport' };
}

/**
 * @param {string} clientIp - the address the proxy settings resolved
 * @returns {DebugAddress}
 */
function debugClientScope(clientIp) {
	return { address: addressScope(clientIp), addressSource: 'resolved' };
}

/**
 * @param {string | null} requestId
 * @param {DebugAddress} scope
 * @param {number} status
 * @param {string} reason - the gate that refused it, as the rejection metric names it
 */
function debugUpgradeRefused(requestId, scope, status, reason) {
	console.log(formatDiagnostic({
		source: 'svelte-adapter-uws',
		component: 'runtime.websocket-upgrade',
		event: 'runtime.websocket-upgrade.refused',
		severity: 'debug',
		dataClass: 'pseudonymous',
		message: 'A WebSocket upgrade was refused.',
		attributes: { requestId, address: scope.address, addressSource: scope.addressSource, status, reason }
	}));
}

/**
 * @param {string} requestId
 * @param {DebugAddress} scope
 * @param {'hook' | 'deferred'} stage - what the upgrade was waiting on
 */
function debugUpgradeAborted(requestId, scope, stage) {
	console.log(formatDiagnostic({
		source: 'svelte-adapter-uws',
		component: 'runtime.websocket-upgrade',
		event: 'runtime.websocket-upgrade.aborted',
		severity: 'debug',
		dataClass: 'pseudonymous',
		message: 'The client went away before its WebSocket upgrade completed.',
		attributes: { requestId, address: scope.address, addressSource: scope.addressSource, stage }
	}));
}

/**
 * @param {string} requestId
 * @param {string} sessionId
 * @param {{ scope: DebugAddress, deferred: boolean } | undefined} carried
 */
function debugUpgradeAdmitted(requestId, sessionId, carried) {
	console.log(formatDiagnostic({
		source: 'svelte-adapter-uws',
		component: 'runtime.websocket-upgrade',
		event: 'runtime.websocket-upgrade.admitted',
		severity: 'debug',
		dataClass: 'pseudonymous',
		message: 'A WebSocket upgrade was admitted.',
		attributes: {
			requestId,
			sessionRef: privateValueMetadata(sessionId, 'session').ref,
			address: carried?.scope.address ?? 'unknown',
			addressSource: carried?.scope.addressSource ?? 'resolved',
			deferred: carried?.deferred === true
		}
	}));
}

// Every logical membership mutation (wire, platform, or tracked plugin lane)
// routes through add/removeLogicalSubscription. Keep the counter non-negative
// even if a pre-existing mismatch is encountered; the assertion makes that
// corruption visible while the clamp prevents it from poisoning pressure and
// every subsequent close. Subscribers per topic are counted by the subscriber
// index (state.topicSubscribers), which changes with the memberships themselves.
function adjustTotalSubscriptions(delta, _topic, excessDelta = 0) {
	const next = counters.totalSubscriptions + delta;
	if (next < 0) {
		assert(false, 'subs.total-negative', { totalSubscriptions: next });
		counters.totalSubscriptions = 0;
	} else {
		counters.totalSubscriptions = next;
	}
	if (excessDelta !== 0) {
		const nextExcess = counters.excessSubscriptions + excessDelta;
		counters.excessSubscriptions = nextExcess < 0 ? 0 : nextExcess;
	}
}
// A second handler copy in one worker takes the shared sink from the first.
// Both keep their own counter and their own auditor, so the displaced one stops
// receiving deltas while the new one receives releases for memberships it never
// charged - the reported shapes being a total stuck under its summed
// bookkeeping, and a total driven negative by unmatched releases. Neither says
// why on its own, and the topology that causes it is invisible from either side.
//
// Reported, not asserted. A soft assertion throws under NODE_ENV=test, and
// loading two independently built runtimes into one test process is an ordinary
// thing for this suite to do - the condition is about a deployment carrying two
// copies, not about a harness that deliberately holds two.
if (setSubscriptionAccountingHook(adjustTotalSubscriptions)) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.subscription-accounting',
		event: 'runtime.subscription-accounting.sink-displaced',
		severity: 'warn',
		dataClass: 'operational',
		message: 'A second adapter runtime in this worker took over the subscription accounting sink. One subscription total is now frozen and the other is charged releases it never matched.',
		attributes: {}
	});
}
import { platform, resolveSharedTopicOnSubscribe, cancelRequestTimer } from './handler/platform.js';
import { readBody, handleSSR, answerBody } from './handler/ssr.js';
import { readResponseBytes, discardResponseBody } from './handler/response-body.js';
import { upgradeRefusalResponse, readUpgradeRefusal, writeUpgradeRefusal, discardUpgradeRefusal } from './handler/upgrade-refusal.js';
import { requestDone, trackPendingResponse, isDraining, refusesUpgrades, lifecycleState, noteUpgrading, noteUpgraded, noteUpgradedSocketClosed, noteRequest } from './handler/lifecycle.js';
// The lifecycle module's whole public surface, re-exported here because
// handler.js is the module the built runtime imports: a caller reaching into
// handler/lifecycle.js directly depends on the file split rather than on the
// contract. `beginDrain`, `lifecycleState` and `tlsReloadState` were reachable
// only that way - the boot driver dynamic-imports the submodule for the first
// (src/runtime/index.js), which is the shape this list exists to end.
export { drain, start, shutdown, dispose, getDescriptor, relayPublish, relayPublishBatched, relayPublishCoalesced, forceCloseApp, trackAppSockets, liveAppSockets, closeAppSocketsAgain, reloadTls, beginDrain, lifecycleState, tlsReloadState, signalRelayGaps, RELAY_RESYNC_CAP } from './handler/lifecycle.js';
export { setRelayRingWriter, setRelayFrameCeiling } from './handler/relay.js';
export { trace } from './tracing.js';
export { collectLocalMetrics, resolveMetricsSnapshot } from './handler/metrics-snapshot.js';
export { markRelayAttached } from './handler/state.js';
export { warmSSR, runWarmup } from './handler/warmup.js';
export { isWarmupRequest } from './handler/warmup-registry.js';

// The relay frame-ceiling refusal fires in the boot driver's injected sink
// (runtime/index.js wires setRelayFrameCeiling), which has no reach into the
// registry built below - so the counter is bound here when instruments
// register and the driver increments through this one function. Before the
// registry exists (or without a `metrics` option) it is a no-op, matching
// every other instrument in this file.
let relayFrameRefusedInc = null;
/** @param {'publish' | 'batched' | 'coalesced'} lane */
export function noteRelayFrameRefused(lane) {
	relayFrameRefusedInc?.(lane);
}
import { handleRequest } from './handler/request.js';
import { handleAdminRequest, markAdminRouteMounted } from './handler/admin.js';
import { registerRoute, yieldsToApp } from './handler/route-registry.js';
import { guardRoute } from './utils/named-connections.js';

// EVERY route registration on `app` goes through this helper, never through
// `app.get(...)` directly: it records the registration so the TLS hot-reload
// can replay the full route set onto each SNI domain router it creates
// (route-registry.js) - a uWS server name carries its own empty router that
// force-closes anything it cannot route, so an unrecorded route would vanish
// for every SNI-matched connection after the first cert renewal.
let transportMetricHooks = null;
/** @type {Array<{ method: string, framed: Function, bind: (wrapped: Function) => void }>} */
const lateHttpRoutes = [];
/** @type {{ raw: any, bind: (measured: any) => void } | null} */
let lateWsBehavior = null;

/**
 * Upgrade routes registered before `platform.setMetrics(registry)` ran so
 * HTTP and WebSocket transport RED metrics work identically for runtime-bound
 * registries as for build-time `websocket.metrics`.
 * @param {any} hooks
 */
function attachLateTransportMetrics(hooks, keepForReplace = false) {
	if (hooks === null) return;
	for (let i = 0; i < lateHttpRoutes.length; i++) {
		const entry = lateHttpRoutes[i];
		entry.bind(hooks.instrumentHttp(entry.framed, entry.method));
	}
	if (!keepForReplace) lateHttpRoutes.length = 0;
	if (lateWsBehavior !== null) {
		lateWsBehavior.bind(hooks.instrumentWebSocket(lateWsBehavior.raw));
		if (!keepForReplace) lateWsBehavior = null;
	}
}

/**
 * Register transport RED instruments on `METRICS`. In HTTP-only deployments
 * (`includeWs === false`) only the HTTP request counter and duration histogram
 * are registered so unused WebSocket families are not emitted.
 * @param {any} METRICS
 * @param {boolean} includeWs
 */
function createAdapterTransportMetricHooks(METRICS, includeWs) {
	const mHttpRequests = containMetricInstrument(METRICS?.counter(
		'http_requests_total', 'Completed HTTP requests by bounded method and outcome', ['method', 'outcome']
	));
	const hHttpDuration = containMetricInstrument(METRICS?.histogram?.(
		'http_request_duration_seconds', 'HTTP request completion duration in seconds', {
			labelNames: ['method', 'outcome'],
			buckets: [...HTTP_DURATION_BUCKETS]
		}
	));
	const hUpgradeDuration = includeWs
		? containMetricInstrument(METRICS?.histogram?.(
			'upgrade_duration_seconds', 'WebSocket upgrade decision duration in seconds', {
				labelNames: ['outcome'],
				buckets: [...UPGRADE_DURATION_BUCKETS]
			}
		))
		: undefined;
	const mWsMessages = includeWs
		? containMetricInstrument(METRICS?.counter(
			'ws_messages_total', 'Completed inbound WebSocket messages by kind and outcome', ['kind', 'outcome']
		))
		: undefined;
	const hWsMessageDuration = includeWs
		? containMetricInstrument(METRICS?.histogram?.(
			'ws_message_duration_seconds', 'Inbound WebSocket message handling duration in seconds', {
				labelNames: ['kind', 'outcome'],
				buckets: [...WS_MESSAGE_DURATION_BUCKETS]
			}
		))
		: undefined;
	const hWsConnectionDuration = includeWs
		? containMetricInstrument(METRICS?.histogram?.(
			'ws_connection_duration_seconds', 'WebSocket connection lifetime in seconds', {
				labelNames: ['outcome'],
				buckets: [...WS_CONNECTION_DURATION_BUCKETS]
			}
		))
		: undefined;
	const mPublishOutcomes = includeWs
		? containMetricInstrument(METRICS?.counter(
			'ws_publish_outcomes_total', 'Publish calls by aggregate delivery outcome', ['outcome']
		))
		: undefined;
	return createTransportMetricHooks({
		httpRequests: mHttpRequests,
		httpDuration: hHttpDuration,
		upgradeDuration: hUpgradeDuration,
		wsMessages: mWsMessages,
		wsMessageDuration: hWsMessageDuration,
		wsConnectionDuration: hWsConnectionDuration,
		publishOutcomes: mPublishOutcomes
	}, monotonicNow);
}

// Default runtime metrics binder for HTTP-only deployments (`WS_ENABLED === false`).
// Overridden inside `if (WS_ENABLED)` with the full WebSocket + HTTP binder.
counters.activeMetricsRegistry = null;
counters.metricsSampleHook = null;
counters.publishOutcomeHook = null;
counters.egressRefusedHook = null;
counters.egressEvictedHook = null;
relayFrameRefusedInc = null;
counters.setMetricsHandler = (registry, isBuiltIn = false) => {
	const prevActive = counters.activeMetricsRegistry;
	const mirrorTx = beginMetricRegistration(registry);
	let METRICS = null;
	let nextTransportHooks = null;
	try {
		METRICS = mirrorRegistry(registry, false);
		if (METRICS == null) {
			mirrorTx.rollback();
			return;
		}
		withAdapterMetricsRegistration(registry, () => {
			nextTransportHooks = createAdapterTransportMetricHooks(METRICS, false);
			wireAssertionMetrics(METRICS);
		});
	} catch (err) {
		mirrorTx.rollback();
		throw err;
	}
	mirrorTx.commit();
	if (prevActive != null && isBuiltInMetricsRegistry(prevActive) && prevActive !== registry) {
		replayBuiltInAdapterMetrics(prevActive, METRICS);
	}
	transportMetricHooks = nextTransportHooks;
	attachLateTransportMetrics(nextTransportHooks, isBuiltIn);
	counters.activeMetricsRegistry = registry;
};
counters.ensureBuiltInMetrics = () => {
	const existing = counters.activeMetricsRegistry ?? metricsRegistry;
	if (existing != null) return existing;
	const builtIn = createMetricRegistry({ builtIn: true });
	counters.setMetricsHandler(builtIn, true);
	return counters.activeMetricsRegistry ?? builtIn;
};

/**
 * Refuse a request whose Transfer-Encoding names anything but chunked, before
 * the handler behind it runs.
 *
 * Wrapped around every HTTP route rather than written into one of them: the
 * lanes that answer before acting on a header set - a built asset, a
 * prerendered page, the health and readiness probes, the waiting room's pages,
 * the non-upgrade answer on the WebSocket path - would each have to remember,
 * and the one that forgot would be the one a fronting proxy polls. What the
 * refusal protects is the CONNECTION, so it does not matter which lane would
 * have answered.
 *
 * One lookup, which is what it can afford: see `handleRequest` for the reach
 * that buys and what it cannot see, and bench/39-request-framing-guard-ab.mjs
 * for what the alternatives cost. Every lane that goes on to build a header set
 * asks the whole rule of it there, and sees the rest.
 *
 * @param {(res: any, req: any) => void} handler
 */
const guardFraming = (handler, checkTarget) => (res, req) => {
	if (framingRefusal(req.getHeader('transfer-encoding') || undefined, undefined) !== null) {
		sendFramingRefusal(res, req.getMethod() === 'head');
		return;
	}
	// A target with a byte outside visible ASCII or a fragment, which RFC 9112
	// does not allow. The catch-all asks the same question itself, where it
	// reads the path anyway.
	if (checkTarget && invalidRequestTarget(req.getUrl(), req.getQuery())) {
		const headOnly = req.getMethod() === 'head';
		refuseRequest(res, req, (close) => send400(res, headOnly, close));
		return;
	}
	handler(res, req);
};

/** @param {import('uWebSockets.js').HttpResponse} res */
const endPage = (res) => (/** @type {string} */ body) => endBody(res, Buffer.from(body));

const route = (method, ...args) => {
	// Ahead of the metric wrapper, so a refusal is counted like any other
	// answer rather than vanishing from the request totals.
	const last = args.length - 1;
	if (method !== 'ws' && typeof args[last] === 'function') {
		const handler = args[last];
		const framed = trackHttp(counters, guardFraming(handler, args[0] !== '/*'),
			handler === handleAdminRequest ? null : trackPendingResponse);
		if (transportMetricHooks !== null) {
			args[last] = transportMetricHooks.instrumentHttp(framed, method);
		} else {
			let active = framed;
			lateHttpRoutes.push({ method, framed, bind(wrapped) { active = wrapped; } });
			args[last] = (res, req) => active(res, req);
		}
	} else if (method === 'ws' && args[last] !== null && typeof args[last] === 'object') {
		if (transportMetricHooks !== null) {
			args[last] = transportMetricHooks.instrumentWebSocket(args[last]);
		} else {
			const rawBehavior = args[last];
			let activeBehavior = rawBehavior;
			lateWsBehavior = { raw: rawBehavior, bind(measured) { activeBehavior = measured; } };
			const delegated = { ...rawBehavior };
			if (typeof rawBehavior.upgrade === 'function') {
				delegated.upgrade = (res, req, context) => activeBehavior.upgrade(res, req, context);
			}
			if (typeof rawBehavior.open === 'function') {
				delegated.open = (ws) => activeBehavior.open(ws);
			}
			if (typeof rawBehavior.message === 'function') {
				delegated.message = (ws, data, isBinary) => activeBehavior.message(ws, data, isBinary);
			}
			if (typeof rawBehavior.close === 'function') {
				delegated.close = (ws, code, message) => activeBehavior.close(ws, code, message);
			}
			args[last] = delegated;
		}
	}
	if (ssl_watch) args[last] = guardRoute(args[last], noteRequest);
	registerRoute(app, method, ...args);
};

// Tell the shared header collector which names THIS deployment reads as a
// single value, before anything listens. Repeated lines of a header the
// collector does not know about are comma-joined, which is right for a chain
// and wrong for these: `get_origin` refuses a joined protocol, host or port
// (every request would answer 400), and the client-IP resolver takes a joined
// address header's LEADING bytes, which are the client's rather than the
// proxy's. The names are operator-chosen, so only this layer knows them.
// Declared here rather than at each collection site because handler/request.js
// and handler/admin.js share this module's process state, so one declaration
// covers every entry point including the ones added later.
declareSingleValuedProxyHeaders([protocol_header, host_header, port_header, address_header]);

/* global ENV_PREFIX */
/* global PRECOMPRESS */
/* global WS_ENABLED */
/* global WS_PATH */
/* global WS_OPTIONS */
/* global WS_AUTH_PATH */
/* global HEALTH_CHECK_PATH */
/* global READINESS_CHECK_PATH */
/* global STATIC_HEADERS */
/* global STATIC_CACHE_CONTROL */


// - Error response helpers ---------------------------------------------------


// - State object pool --------------------------------------------------------
// Avoids allocating { aborted: false } per SSR request. Objects survive to
// V8's old generation quickly and stay there, eliminating young-gen GC churn.


// Capacity caps (`MAX_SUBSCRIPTIONS_PER_CONNECTION`,
// `MAX_PENDING_REQUESTS_PER_CONNECTION`, `MAX_COALESCED_KEYS_PER_CONNECTION`,
// `TOPIC_SEQS_WARN_THRESHOLD`, `PUBLISH_WARN_DEDUP_MAX`) live in utils.js
// so handler.js, vite.js, and testing.js all enforce identical limits.


// - In-memory static file cache ---------------------------------------------

/**
 * @typedef {{
 *   buffer: Buffer | null,
 *   contentType: string,
 *   etag: string,
 *   headers: [string, string][],
 *   brBuffer?: Buffer,
 *   gzBuffer?: Buffer,
 *   zstBuffer?: Buffer
 * }} StaticEntry
 */


cacheDir(path.join(clientDir, base), base, true, STATIC_HEADERS, STATIC_CACHE_CONTROL);
cacheDir(path.join(prerenderedDir, base), base, false, STATIC_HEADERS, STATIC_CACHE_CONTROL);
const indexMs = (monotonicNow() - _t_static).toFixed(1);
emitLifecycleEvent('runtime.static.indexed', 'Static files indexed.',
	{ threadId, durationMs: Number(indexMs), entries: staticCache.size },
	() => console.log(`[svelte-adapter-uws] Static files indexed in ${indexMs}ms (${staticCache.size} entries)`));

// - TLS config (must be before origin warning) ------------------------------


if ((ssl_cert || ssl_key) && !is_tls) {
	throw new Error(adapterErrorMessage(ADAPTER_ERROR_IDS.TLS_INCOMPLETE,
		`${ENV_PREFIX}SSL_CERT and ${ENV_PREFIX}SSL_KEY must be set.\n` +
		`  ${ENV_PREFIX}SSL_CERT: ${ssl_cert ? 'set' : 'missing'}\n` +
		`  ${ENV_PREFIX}SSL_KEY: ${ssl_key ? 'set' : 'missing'}`
	));
}

// - SvelteKit Server --------------------------------------------------------


if (isNaN(xff_depth) || xff_depth < 1) {
	throw new Error(
		`Invalid ${ENV_PREFIX}XFF_DEPTH: '${env('XFF_DEPTH', '1')}'. Must be a positive integer.`
	);
}

if (isNaN(body_size_limit)) {
	throw new Error(
		`Invalid ${ENV_PREFIX}BODY_SIZE_LIMIT: '${env('BODY_SIZE_LIMIT')}'. Please provide a numeric value.`
	);
}

if (!origin && !host_header && !protocol_header && !is_tls) {
	console.warn(
		'[svelte-adapter-uws] Warning: No ' + ENV_PREFIX + 'ORIGIN, ' + ENV_PREFIX + 'HOST_HEADER, or ' + ENV_PREFIX + 'PROTOCOL_HEADER configured. ' +
		'The server will use http:// with the request Host header. ' +
		'For production, configure one of:\n' +
		'  ' + ENV_PREFIX + 'ORIGIN=https://example.com (behind a TLS proxy, with ' + ENV_PREFIX + 'ADDRESS_HEADER=x-forwarded-for and ' + ENV_PREFIX + 'TRUSTED_PROXIES=<proxy-ip>)\n' +
		'  ' + ENV_PREFIX + 'SSL_CERT + ' + ENV_PREFIX + 'SSL_KEY for native TLS (no proxy needed)\n' +
		'  ' + ENV_PREFIX + 'PROTOCOL_HEADER=x-forwarded-proto + ' + ENV_PREFIX + 'HOST_HEADER=x-forwarded-host (only for apps serving several host names behind a proxy that refuses every other host name; see docs/proxies.md)\n' +
		'  See: https://svti.me/adapter-origin'
	);
}


// The shared server is initialized before the WebSocket handler is evaluated.

// - uWS App -----------------------------------------------------------------


// - Cross-worker pub/sub relay (batched) ------------------------------------
// Batch relay sends within a single event-loop turn. A SvelteKit action that
// publishes N events sends one batch across the thread boundary instead of N.
// No-op in single-process mode (parentPort is null).
//
// Why `setImmediate` and not `queueMicrotask`: uWS dispatches each WS message
// as its own JS task, and N-API drains microtasks at the C++/JS boundary
// between tasks. A microtask-deferred flush fires BEFORE the next socket's
// handler runs, so cross-socket coalescing is impossible at the microtask
// level - N publishes from N socket handlers in the same iteration produce N
// batches instead of one. `setImmediate` lands in libuv's check phase, right
// after the poll phase has dispatched every ready socket message, and does
// not add the 1 ms minimum of a timer. The immediate stays referenced so a
// batch queued by a timer or immediate callback keeps an otherwise idle
// worker awake until the flush runs.


// - Platform (exposed to SvelteKit via event.platform) ----------------------


// - Pressure tracking -------------------------------------------------------
// Coarse 1 Hz sampler exposed as `platform.pressure` (snapshot) and
// `platform.onPressure(cb)` (transition callback). State lives at module
// scope so platform.publish() and the subscribe/unsubscribe handlers can
// bump counters with one integer add - no allocations on the hot path.


/**
 * @typedef {{ topic: string, messagesPerSec: number, bytesPerSec: number }} TopicPublishRate
 */

/**
 * @typedef {{
 *   sampledAt: number | null,
 *   active: boolean,
 *   value: number,
 *   subscriberRatio: number,
 *   publishRate: number,
 *   memoryMB: number,
 *   reason: 'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI' | 'CAPACITY',
 *   inflightRequests: number,
 *   baseReason: 'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI',
 *   protection: 'normal' | 'elevated' | 'siege',
 *   topPublishers: TopicPublishRate[]
 * }} PressureSnapshot
 */


// - Origin construction -----------------------------------------------------


// - SSR request deduplication -----------------------------------------------
// When multiple concurrent uncredentialed GET requests arrive for the same URL
// of a page that answers publicly, only one is dispatched to SvelteKit. The rest
// await the result and write their response from the shared bytes and headers
// (see handler/ssr.js). This eliminates redundant SSR work during traffic spikes
// on public (non-personalized) pages.

// - Body reading ------------------------------------------------------------


// - Static file serving -----------------------------------------------------


// - Prerendered page check --------------------------------------------------


// - SSR handler -------------------------------------------------------------


// - Response writer (with backpressure) -------------------------------------


/**
 * Hand a lease window to the client. A grant refused past the backpressure
 * limit is not lost: the slot is marked and sendOwed sends a fresh one. Without
 * that, a client whose replenish was answered while the server was
 * backed up keeps its queued sends until it queues enough more to ask again.
 * @param {any} ws
 * @param {{ regrant: boolean }} slot
 * @param {{ count: number, ttlMs: number }} grant
 */
function sendLeaseGrant(ws, slot, grant) {
	slot.regrant = sendControl(ws, leaseGrantFrame(grant.count, grant.ttlMs)) === CONTROL_REFUSED;
	if (slot.regrant && !deliveryAuthorization.armed) skippedEvents.kept(ws);
}

// - Main request handler ----------------------------------------------------


// - WebSocket support -------------------------------------------------------

// WS_ENABLED is set by the adapter at build time - no inference from exports needed
if (WS_ENABLED) {
	/**
	 * What a connection is owed once it takes frames again. A refused window
	 * goes ahead of the coalesced values: the client may be holding sends for it.
	 */
	function sendOwed(ws, ud) {
		const lease = ud[WS_LEASE];
		if (lease && lease.regrant) {
			const g = grantSizeFor(ws);
			lease.granted = g.count;
			sendLeaseGrant(ws, lease, g);
		}
		flushWireRetirements(ws, sendControl);
		flushCoalescedFor(ws);
		skippedEvents.resume(ws, ud);
	}
	/** Everything a drained connection sends, one turn after its drain event. */
	function resumeAfterDrain(ws) {
		if (!wsConnections.has(ws)) return;
		// A frame the delivery policy refused while draining closes the
		// connection; nothing more runs for it, as no drain follows a close.
		if (!deliveryAuthorization.drain(ws)) return;
		const drainUd = ws.getUserData();
		assert(drainUd[WS_PLATFORM], 'ws.platform-missing-in-drain', null);
		sendOwed(ws, drainUd);
		// A value's serializer can close the connection.
		if (wsModule.drain && wsConnections.has(ws)) runDrainHook(wsModule, ws, { platform: drainUd[WS_PLATFORM] });
	}
	// Frames the delivery policy held can all reach the transport without
	// backpressure, and then no drain event follows.
	deliveryAuthorization.setIdleHandler((ws) => sendOwed(ws, ws.getUserData()));
	// Register the client-relay (`game` lane) binary twin so a `wire.ingress:1`
	// client can bind an id to kind `game:1` and publish game frames as `0x03`
	// (the compact counterpart of the JSON `game` demux guard below).
	registerGameIngress();
	// Register the cursor-move binary twin so a `wire.ingress:1` client can bind
	// an id to kind `cursor.move:1` and send plain `{ x, y }` moves as `0x03`,
	// decoded back into the logical `{ type: 'cursor', topic, data }` envelope
	// routed through the app's `message` hook.
	platform[WS_CURSOR_MOVE_DISPATCH] = (ws, msg, connPlatform) =>
		dispatchCursorMoveToMessageHook(getMountedMessageHook(ws), ws, msg, connPlatform);
	registerCursorMoveIngress();
	// Warn about unrecognized exports - catches typos like "mesage" or "opn"
	for (const name of Object.keys(wsModule)) {
		if (!knownWsExports.has(name)) {
			console.warn(
				`[svelte-adapter-uws] Warning: WebSocket handler exports unknown "${name}". ` +
				`Did you mean one of: ${[...knownWsExports].join(', ')}?\n` +
				'  See: https://svti.me/ws-hooks'
			);
		}
	}

	const wsOptions = WS_OPTIONS;
	const allowedOrigins = canonicalizeAllowedOrigins(wsOptions.allowedOrigins || 'same-origin');

	// Refuse to start when the same-origin policy has no fronting trust to
	// pin against (no ORIGIN env, no HOST_HEADER env, no native TLS, no
	// upgrade hook). In that configuration the same-origin check compares
	// two attacker-controlled headers (Origin vs Host) and trivially passes
	// for any non-browser scripted client, leaving the WebSocket fully open
	// on a public-internet listener. Apps that have audited this and want
	// the previous warn-only behavior can opt out via
	// `websocket.unsafeSameOriginWithoutHostPin: true`.
	const _unsafeOriginErr = describeUnsafeSameOriginConfig({
		allowedOrigins,
		hasOriginEnv: !!origin,
		hasHostHeader: !!host_header,
		isTls: is_tls,
		hasUpgradeHook: !!wsModule.upgrade,
		optOut: wsOptions.unsafeSameOriginWithoutHostPin === true,
		envPrefix: ENV_PREFIX
	});
	if (_unsafeOriginErr) throw new Error(_unsafeOriginErr);

	// CSRF defense for the authenticate POST endpoint: by default
	// `Sec-Fetch-Site: cross-site` and any disallowed `Origin` header are
	// rejected unconditionally. When `Origin` is absent and `Sec-Fetch-Site`
	// is not `cross-site`, `Sec-Fetch-Site: same-origin` or (when
	// `Sec-Fetch-Site` is also absent) `x-requested-with: XMLHttpRequest` is
	// accepted. Apps that need to accept this endpoint from native
	// (non-browser) clients without these headers can set
	// `websocket.authPathRequireOrigin: false` in svelte.config.js; a request
	// that names an `Origin` still has to pass `allowedOrigins`.
	const AUTH_PATH_REQUIRE_ORIGIN = wsOptions.authPathRequireOrigin !== false;

	// Wire-level subscribes to `__`-prefixed system topics are blocked by
	// default. Framework internals (`__signal:userId`, `__rpc`, plugin
	// channels like `__presence:*` / `__group:*` / `__replay:*`) reach
	// clients via per-connection `platform.send` or via server-initiated
	// `platform.publish` - never via a client `subscribe` frame. Allowing
	// clients to subscribe to these topics let any authenticated user
	// intercept other users' signals, presence rosters, and group
	// broadcasts. A registered plugin namespace may reach its own subscribe
	// hook, but landing still requires tracked membership. Apps that
	// intentionally route public topics through the `__` prefix can opt in
	// broadly via `websocket.allowSystemTopicSubscribe`.
	const ALLOW_SYSTEM_TOPIC_SUBSCRIBE = wsOptions.allowSystemTopicSubscribe === true;

	// Wire topics default to printable ASCII only - the loop in
	// `isValidWireTopic` rejects characters outside 0x20-0x7E (plus the
	// always-illegal `"` 0x22 and `\\` 0x5C). This closes a class of
	// look-alike attacks (Unicode line separators U+2028/9, RTL override
	// U+202E, BOM U+FEFF) and keeps the wire trivially log-safe. Apps
	// that legitimately use non-ASCII topic names can opt in.
	const ALLOW_NON_ASCII_TOPICS = wsOptions.allowNonAsciiTopics === true;

	if (wsOptions.authorizeWireSubscribe === true || wsOptions.authorizeWireSubscribe === 'strict') {
		subscribeAuth.enabled = true;
		if (wsOptions.authorizeWireSubscribe === 'strict') subscribeAuth.strict = true;
	}

	// Keys that suggest sensitive or personally-identifying data being
	// stored in userData. userData is accessible to every server-side
	// handler via ws.getUserData() and ships out via platform.publish
	// fanout when callers stuff it into a publish payload, so storing
	// raw credentials or PII there is a trap.
	const SENSITIVE_KEY_PATTERNS = [
		'token', 'secret', 'password', 'key', 'session', 'credential',
		'email', 'phone', 'ssn', 'dob', 'iban', 'creditcard', 'cc', 'pin'
	];
	/** @type {Set<string>} warned key names - suppress duplicate warnings across connections */
	const warnedUserDataKeys = new Set();

	// Per-IP upgrade rate limiter (configurable, 0 = disabled)
	const UPGRADE_MAX_PER_WINDOW = wsOptions.upgradeRateLimit ?? 10;
	const UPGRADE_WINDOW_MS = (wsOptions.upgradeRateLimitWindow ?? 10) * 1000;
	// Maximum number of IP entries to retain in the rate map under sustained DDoS.
	// Enforced at insertion time by EVICTING the least active of a bounded
	// sample, so the map can never outgrow the cap between sweeps and a new
	// client is never refused because other identities filled it; the 60s sweep
	// still purges expired entries.
	const MAX_RATE_ENTRIES = 10000;
	// How many entries each rotating insertion-time eviction sample inspects.
	const RATE_MAP_EVICTION_SAMPLE = 16;

	// Per-IP rate limit for the auth preflight, the door `connect({ auth: true })`
	// clients POST before upgrading. Without it the app's authenticate() hook -
	// typically a credential check against a database - was reachable at raw
	// server capacity from a single address, while the upgrade door beside it was
	// metered. The Origin gate does not bound rate: a non-browser client sends
	// whatever Origin it likes.
	//
	// The default deliberately EXCEEDS the upgrade limit rather than matching it.
	// Every reconnect that preflights also upgrades, so a deploy's reconnect wave
	// hits this door at least as hard as the upgrade door, and a NAT'd office
	// behind one address multiplies both. Sizing it 1:1 would make the preflight
	// the binding constraint on a legitimate reconnect storm, refusing traffic the
	// upgrade limit would have admitted. `0` disables it, matching
	// `upgradeRateLimit`.
	//
	// Declared here rather than beside the route so the periodic sweep below can
	// reach it; the route itself is registered only when an authenticate hook
	// exists.
	const authRateLimiter = createSlidingWindowLimiter({
		maxPerWindow: wsOptions.authPathRateLimit ?? 30,
		windowMs: (wsOptions.authPathRateLimitWindow ?? 10) * 1000,
		maxEntries: MAX_RATE_ENTRIES,
		evictionSample: RATE_MAP_EVICTION_SAMPLE,
		maxKeyLen: MAX_RATE_KEY_LEN,
		onEvict: () => mUpgradeRateEvicted?.inc({ door: 'auth' })
	});
	// The upgrade door runs the SAME limiter as the preflight door above rather
	// than an inlined copy of it. The two copies were behaviourally identical
	// when written, which is exactly why keeping them was a bad bet: every later
	// correction - the IPv6 /64 key fold most recently - has to be made twice or
	// the doors silently diverge, and the one that gets missed is a hole nobody
	// is looking at.
	const upgradeRateLimiter = createSlidingWindowLimiter({
		maxPerWindow: UPGRADE_MAX_PER_WINDOW,
		windowMs: UPGRADE_WINDOW_MS,
		maxEntries: MAX_RATE_ENTRIES,
		evictionSample: RATE_MAP_EVICTION_SAMPLE,
		maxKeyLen: MAX_RATE_KEY_LEN,
		onEvict: () => mUpgradeRateEvicted?.inc({ door: 'upgrade' })
	});
	// One-shot guard for the proxy-collapse advisory below. A per-IP upgrade or
	// connection limit silently degrades to a single GLOBAL cap when the server
	// sits behind an address-rewriting proxy (docker userland-proxy, an L4 load
	// balancer, a non-XFF proxy) and ADDRESS_HEADER is unset: every client then
	// shares one gateway address, so either limit has one key for the whole site.
	let warnedProxyCollapse = false;

	// Upgrade admission control opts in through WebSocketOptions. Concurrency,
	// connection, cursor-lane, and per-tick pacing limits are independent; the
	// pacing queue is bounded by maxDeferred. State + queue live inside the
	// factory closure.
	const admission = createUpgradeAdmission(wsOptions.upgradeAdmission);
	const refusedUpgrades = createRefusedUpgradeReport(threadId);
	const { tryAcquireAddress, firstMessage } = admission;
	const needsConnectionPermit = admission.maxConnections > 0 || tryAcquireAddress !== null;
	/** @type {{ requestId: string, traceContext: unknown, upgradeDebug: unknown, startedAt: number, requireGrants: boolean, permit: boolean | string } | null} */
	let pendingUpgradeCarry = null;
	const failedOpenConnections = new WeakSet();
	const reportAttributionFailure = createAttributionFailureReporter();
	function failOpen(ws, err, requestId, attributionFailed = false) {
		failedOpenConnections.add(ws);
		wsConnections.delete(ws);
		topicSubscribers.detach(ws);
		const releasePermit = admission.takeConnectionPermit(ws);
		if (releasePermit) {
			admission.releaseConnection(releasePermit);
			gConnectionHeadroom?.set(admission.connectionHeadroom);
		}
		if (attributionFailed) reportAttributionFailure(requestId, err);
		else emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.websocket-open',
			event: 'runtime.websocket-open.failed',
			severity: 'error',
			dataClass: 'application',
			message: 'Connection setup failed after the upgrade completed.',
			attributes: { requestId, error: diagnosticError(err) }
		});
		// The instance also carries application data. Dispatch through the trusted
		// guard directly rather than invoking an application-shadowed ws.end.
		try {
			if (attributionFailed) endWithCloseGuard(ws, 1008, 'Attribution failed');
			else endWithCloseGuard(ws, 1011, 'Connection setup failed');
			// Keep this entry through the drain until close runs, even on a
			// transport that reports the close after end() returns. Healthy
			// sockets pay no membership lookup while this set is empty.
			if (isClosePending(ws)) failedOpenPendingCloses.add(ws);
		} catch {
			clearPendingClose(ws);
			failedOpenPendingCloses.delete(ws);
			try { Object.getPrototypeOf(ws).close.call(ws); } catch { /* transport already closed */ }
		}
	}
	const closeGuardConfig = Object.freeze({
		maxBackpressure: wsOptions.maxBackpressure,
		closeDrainTimeoutMs: wsOptions.closeDrainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_TIMEOUT_MS,
		isTls: is_tls,
		isRecoveryClose: (ws) => deliveryAuthorization.isRecoveryClose(ws),
		onDeferClose: (ws) => { topicSubscribers.mute(ws); deliveryAuthorization.cancelPending(ws); }
	});
	const ADMISSION_PER_TICK_BUDGET = wsOptions.upgradeAdmission?.perTickBudget ?? 0;
	const messageAdmission = createMessageAdmission(wsOptions.messageAdmission);
	const loopHold = createLoopHold();
	const refuseLoopHold = (/** @type {import('uWebSockets.js').WebSocket<any>} */ ws) => {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.websocket',
			event: 'ws.loop-held',
			severity: 'warn',
			dataClass: 'pseudonymous',
			message: 'A connection sent faster than its frames could be handled, kept everything else waiting and was closed.',
			attributes: { errorId: ADAPTER_ERROR_IDS.LOOP_HELD, requestId: ws.getUserData()[WS_PLATFORM]?.requestId ?? null, limitMs: LOOP_HOLD_MS }
		});
		ws.end(CONTROL_FLOOD_CLOSE_CODE, LOOP_HOLD_CLOSE_REASON);
	};
	// uWebSockets.js answers a ping by itself, but its cost counts like any frame's.
	const countTransportFrame = (/** @type {import('uWebSockets.js').WebSocket<any>} */ ws, /** @type {ArrayBuffer} */ message) => {
		if (!isClosePending(ws) && loopHold.holds(ws, message.byteLength + PING_BYTES)) refuseLoopHold(ws);
	};
	// Publish-egress ledger and ceilings: the account is configured from the
	// serialized option section, and the tenant resolver comes from the handler
	// module (the one carrier that reaches the runtime as a function). A
	// defined non-function export refuses at startup rather than silently
	// standing every tenant ceiling down.
	configureEgress(wsOptions.egress, wsModule.egressTenantOf);
	const rejectApplicationMessage = (ws, rejection) => {
		mMessageAdmissionRejected?.inc({ reason: rejection.reason, scope: rejection.scope });
		const notice = messageAdmission.notice(ws, rejection);
		if (notice !== null) sendControl(ws, notice);
	};
	const runIngressApplicationWork = (ws, context) =>
		dispatchIngressFrame(ws, context.ud, context.data, context.platform, sendControl);
	const runGameApplicationWork = (ws, context) => {
		const msg = context.msg;
		const gud = ws.getUserData();
		const grantTopic = gud[WS_PUBLISH_GRANT];
		const clusterSafe = gameLaneClusterSafe(workerData);
		return relayClientGame(ws, context.platform, clusterSafe, grantTopic, msg, sendControl);
	};

	// Content-negotiated rejection for over-capacity upgrades. Resolved once
	// here (or null when off); when null the gate emits today's bare 503.
	// On by default whenever any ceiling or bounded pacing can reject; the
	// escape is `waitingRoom: false`.
	if (hasWaitingRoom(wsOptions.upgradeAdmission)) await loadHtmlParser();
	const WAITING_ROOM = resolveWaitingRoom(wsOptions.upgradeAdmission, waitingRoomRenderer);

	// Admission observability. Opt-in via either the static `websocket.metrics`
	// module path OR runtime registration via `platform.setMetrics(registry)`
	// (typically called inside `init({ platform })` so the application's single
	// shared registry receives adapter counters without bundling a second copy).
	// Registrations go through a mirroring wrapper: every value the runtime
	// writes is recorded under the adapter's own declared name, which is what
	// `platform.metricsSnapshot()` merges across worker threads. `platform.metrics`
	// still exposes the real registry, so an app's own scrape route is unaffected.
	const RESOURCE_GROWTH_AUDIT_INTERVAL_MS = wsOptions.resourceGrowthAuditIntervalMs ?? 0;
	const postureLevel = () => (counters.activePosture !== null ? counters.activePosture.level : 'normal');
	/** @type {(() => number) | null} */
	let queueDepthProbe = null;
	let relaySpillPendingAgePeak = 0;
	let fdSampleTick = 4;
	let osPressureSources = null;

	// Pre-attach buffers capture any boot-window upgrade decisions that land
	// before `init({ platform })` calls `platform.setMetrics(registry)`, and
	// replay them verbatim onto the real counters the moment it attaches.
	const preAttachUpgradeAdmitted = createPreAttachCounter();
	const preAttachUpgradeRejected = createPreAttachCounter();
	const preAttachUpgradeDeferredRejected = createPreAttachCounter();
	const preAttachUpgradeRateEvicted = createPreAttachCounter();

	const initialMirroredMetrics = metricsRegistry != null ? mirrorRegistry(metricsRegistry) : null;
	let mUpgradeAdmitted = initialMirroredMetrics == null ? preAttachUpgradeAdmitted : undefined;
	let mUpgradeRejected = initialMirroredMetrics == null ? preAttachUpgradeRejected : undefined;
	let mUpgradeDeferredRejected = initialMirroredMetrics == null ? preAttachUpgradeDeferredRejected : undefined;
	let mUpgradeRateEvicted = initialMirroredMetrics == null ? preAttachUpgradeRateEvicted : undefined;
	let mPostureTransitions;
	let gConnectionHeadroom;
	let mMessageAdmissionRejected;
	let mStateDivergence;
	let mRelayGap;
	let mRelaySpillQuarantines;
	let mRelaySpillDroppedBytes;
	let gRelaySpillPendingAge;
	let mRelayFrameOversized;
	let mResourceGrowth = RESOURCE_GROWTH_AUDIT_INTERVAL_MS > 0
		? containMetricInstrument(initialMirroredMetrics?.counter(
			'framework_resource_growth_suspected_total',
			'Sustained resource-growth suspicions raised by the optional auditor',
			['resource']
		))
		: undefined;

	/**
	 * Atomically bind every adapter metric instrument onto `registry`. Every
	 * factory call runs first; if any throws, all closure bindings and mirror
	 * registrations roll back so pre-attach counts and runtime state remain
	 * intact and retryable.
	 * @param {any} registry
	 * @param {any} [preMirrored]
	 */
	function bindMetricsRegistry(registry, preMirrored, isBuiltIn = false) {
		const prevActive = counters.activeMetricsRegistry;
		const prev = {
			mUpgradeAdmitted,
			mUpgradeRejected,
			mUpgradeDeferredRejected,
			mUpgradeRateEvicted,
			mPostureTransitions,
			gConnectionHeadroom,
			mMessageAdmissionRejected,
			mStateDivergence,
			mRelayGap,
			mRelaySpillQuarantines,
			mRelaySpillDroppedBytes,
			gRelaySpillPendingAge,
			mRelayFrameOversized,
			mResourceGrowth
		};
		const mirrorTx = preMirrored === undefined ? beginMetricRegistration(registry) : null;
		let METRICS = null;
		try {
			METRICS = preMirrored !== undefined ? preMirrored : mirrorRegistry(registry, false);
			if (METRICS == null) {
				mirrorTx?.rollback();
				return;
			}
			let attachAdmissionMetrics;
			let gPostureState;
			let gUpgradeDeferredDepth;
			let gUpgradeDeferredOldestAge;
			let gQueueDepth;
			let gBackpressureMaxBytes;
			let gBackpressureConnections;
			let mDroppedFrames;
			let mDroppedBytes;
			let gConnections;
			let gSubscriptions;
			let mPublishes;
			let nextTransportHooks;
			let gPressureSaturation;
			let gPressureReason;
			let mPressureReasonTransitions;
			let gResidentBytes;
			let gHeapUsedRatio;
			let gSampleTimestamp;
			let nextOsPressureSources;
			let gPsiCpuSome;
			let gPsiMemoryFull;
			let gPsiIoFull;
			let gCpuThrottled;
			let FD_SOFT_LIMIT;
			let gOpenFds;
			let gFdSoftLimit;
			let mRelayFrameRefused;
			let mEgressRefused;
			let mEgressEvicted;

			withAdapterMetricsRegistration(registry, () => {
				mUpgradeAdmitted = containMetricInstrument(METRICS?.counter(
					'upgrade_admitted_total', 'WebSocket upgrades accepted'
				));
				mUpgradeRejected = containMetricInstrument(METRICS?.counter(
					'upgrade_rejected_total', 'WebSocket upgrades rejected before open', ['reason']
				));
				mUpgradeDeferredRejected = containMetricInstrument(METRICS?.counter(
					'upgrade_deferred_rejected_total',
					'Upgrade callbacks shed because the bounded deferral queue was full'
				));
				mUpgradeRateEvicted = containMetricInstrument(METRICS?.counter(
					'upgrade_rate_map_evicted_total', 'Rate-limit entries evicted at the map cap', ['door']
				));
				mPostureTransitions = containMetricInstrument(METRICS?.counter(
					'protection_posture_transitions_total', 'Protection posture level changes', ['from', 'to']
				));
				gPostureState = containMetricInstrument(METRICS?.gauge(
					'protection_posture_state', 'Current protection posture (0 normal, 1 elevated, 2 siege)'
				));
				attachAdmissionMetrics = registerAdmissionMetrics(METRICS, admission);
				gUpgradeDeferredDepth = containMetricInstrument(METRICS?.gauge(
					'upgrade_deferred_depth', 'Upgrade callbacks waiting in the bounded pacing queue'
				));
				gUpgradeDeferredOldestAge = containMetricInstrument(METRICS?.gauge(
					'upgrade_deferred_oldest_age_seconds',
					'Age of the oldest callback in the bounded upgrade pacing queue'
				));
				gConnectionHeadroom = admission.maxConnections > 0
					? containMetricInstrument(METRICS?.gauge(
						'ws_connection_headroom',
						'Remaining reserved-or-live WebSocket connection permits'
					))
					: undefined;
				gQueueDepth = containMetricInstrument(METRICS?.gauge(
					'waiting_room_queue_depth', 'Recent waiting-room poll requests, including repeated polls'
				));
				gBackpressureMaxBytes = containMetricInstrument(METRICS?.gauge(
					'ws_backpressure_max_bytes', 'Worst per-connection outbound buffered bytes over the sampled set'
				));
				gBackpressureConnections = containMetricInstrument(METRICS?.gauge(
					'ws_backpressure_connections', 'Sampled connections holding a backpressured outbound queue'
				));
				mDroppedFrames = containMetricInstrument(METRICS?.counter(
					'ws_dropped_frames_total', 'Outbound WebSocket frames dropped under backpressure', []
				));
				mDroppedBytes = containMetricInstrument(METRICS?.counter(
					'ws_dropped_bytes_total', 'Outbound WebSocket payload bytes dropped under backpressure', []
				));
				gConnections = containMetricInstrument(METRICS?.gauge(
					'ws_connections', 'Live WebSocket connections'
				));
				gSubscriptions = containMetricInstrument(METRICS?.gauge(
					'ws_subscriptions', 'Live topic subscriptions; divide by ws_connections for the subscriber ratio'
				));
				mPublishes = containMetricInstrument(METRICS?.counter(
					'ws_publishes_total', 'Publish calls made, never per-recipient deliveries', []
				));
				nextTransportHooks = createAdapterTransportMetricHooks(METRICS, true);
				mMessageAdmissionRejected = containMetricInstrument(METRICS?.counter(
					'ws_message_admission_rejected_total', 'Application WebSocket messages shed by established-message admission', ['reason', 'scope']
				));
				gPressureSaturation = containMetricInstrument(METRICS?.gauge(
					'pressure_saturation', 'Worker saturation, 0 healthy to 1 at the configured thresholds'
				));
				gPressureReason = containMetricInstrument(METRICS?.gauge(
					'pressure_reason', 'Pressure reason as a severity-ordered code (0 none to 6 memory)'
				));
				mPressureReasonTransitions = containMetricInstrument(METRICS?.counter(
					'pressure_reason_transitions_total', 'Pressure reason changes, including incidents and recoveries', ['from', 'to']
				));
				gResidentBytes = containMetricInstrument(METRICS?.gauge(
					'resident_memory_bytes', 'Resident set size of the process'
				));
				gHeapUsedRatio = containMetricInstrument(METRICS?.gauge(
					'heap_used_ratio', 'Used fraction of the nearest memory wall (heap vs the V8 limit, resident set vs the cgroup memory limit, worst-of)'
				));
				gSampleTimestamp = containMetricInstrument(METRICS?.gauge(
					'pressure_sample_timestamp_seconds', 'Unix time of the most recent pressure sample; alert on its age'
				));
				nextOsPressureSources = probeOsPressureSources();
				gPsiCpuSome = nextOsPressureSources?.psi !== false
					? containMetricInstrument(METRICS?.gauge(
						'psi_cpu_some_avg10', 'Kernel pressure-stall CPU some avg10'
					))
					: undefined;
				gPsiMemoryFull = nextOsPressureSources?.psi !== false
					? containMetricInstrument(METRICS?.gauge(
						'psi_memory_full_avg10', 'Kernel pressure-stall memory full avg10'
					))
					: undefined;
				gPsiIoFull = nextOsPressureSources?.psi !== false
					? containMetricInstrument(METRICS?.gauge(
						'psi_io_full_avg10', 'Kernel pressure-stall IO full avg10'
					))
					: undefined;
				gCpuThrottled = nextOsPressureSources?.cpuThrottle !== false
					? containMetricInstrument(METRICS?.gauge(
						'cpu_throttled_ratio', 'Fraction of the window the cgroup CPU quota held the process suspended'
					))
					: undefined;
				FD_SOFT_LIMIT = readFdLimits()?.soft ?? null;
				gOpenFds = countOpenFds() !== null
					? containMetricInstrument(METRICS?.gauge(
						'open_fds', 'File descriptors currently open by the process'
					))
					: undefined;
				gFdSoftLimit = FD_SOFT_LIMIT !== null && Number.isFinite(FD_SOFT_LIMIT)
					? containMetricInstrument(METRICS?.gauge(
						'fd_soft_limit', 'Soft file-descriptor limit; new sockets fail with EMFILE at this count'
					))
					: undefined;
				mStateDivergence = containMetricInstrument(METRICS?.counter(
					'state_divergence_total', 'Cross-worker state hash divergence detections', ['role']
				));
				mRelayGap = containMetricInstrument(METRICS?.counter(
					'relay_gap_frames_total', 'Relayed frames proven lost to this worker', []
				));
				mRelaySpillQuarantines = containMetricInstrument(METRICS?.counter(
					'relay_spill_quarantines_total', 'Workers quarantined after a relay spill ceiling', ['reason']
				));
				mRelaySpillDroppedBytes = containMetricInstrument(METRICS?.counter(
					'relay_spill_dropped_bytes_total', 'Pending relay bytes discarded when a lagging worker was quarantined', []
				));
				gRelaySpillPendingAge = containMetricInstrument(METRICS?.gauge(
					'relay_spill_pending_age_seconds', 'Worst oldest-pending age observed at relay spill quarantine', []
				));
				mRelayFrameRefused = containMetricInstrument(METRICS?.counter(
					'relay_frame_refused_total', 'Publishes refused by the sender-side relay frame ceiling or the fixed 65535-byte UTF-8 name limit; publish/batched lanes retain local delivery, coalesced performs none and refused values reach no sibling workers', ['lane']
				));
				mEgressRefused = containMetricInstrument(METRICS?.counter(
					'egress_refused_total', 'Publishes refused by a local egress ceiling. No local delivery or worker relay. A Redis bus can still relay them', ['scope']
				));
				mEgressEvicted = containMetricInstrument(METRICS?.counter(
					'egress_window_evicted_total', 'Live usage windows evicted at the ledger cap; each one stops enforcing its ceiling for the rest of its window', ['scope']
				));
				mRelayFrameOversized = containMetricInstrument(METRICS?.counter(
					'relay_frame_oversized_total', 'Relay frames refused at the reassembly ceiling; the sending worker relay stream was stopped', []
				));
				if (RESOURCE_GROWTH_AUDIT_INTERVAL_MS > 0 && (mResourceGrowth === undefined || (prevActive != null && isBuiltInMetricsRegistry(prevActive)))) {
					mResourceGrowth = containMetricInstrument(METRICS?.counter(
						'framework_resource_growth_suspected_total',
						'Sustained resource-growth suspicions raised by the optional auditor',
						['resource']
					));
				}
				// Route the framework's own invariant violations (assert/fatal) into the
				// same registry, labelled by category and severity. Executed last so a
				// throwing registration leaves `boundCounter` untouched and rolls back.
				wireAssertionMetrics(METRICS);
			});

			// Commit phase: every instrument registered cleanly. Replay pre-attach
			// boot-window counts, wire live hooks, sync OS pressure probes, and bind
			// late transport routes.
			preAttachUpgradeAdmitted.flush(mUpgradeAdmitted);
			preAttachUpgradeRejected.flush(mUpgradeRejected);
			preAttachUpgradeDeferredRejected.flush(mUpgradeDeferredRejected);
			preAttachUpgradeRateEvicted.flush(mUpgradeRateEvicted);
			const replacingBuiltIn = prevActive != null && isBuiltInMetricsRegistry(prevActive) && prevActive !== registry;
			if (replacingBuiltIn) {
				replayBuiltInAdapterMetrics(prevActive, METRICS, registry);
			}
			attachAdmissionMetrics(replacingBuiltIn);
			if (gUpgradeDeferredDepth !== undefined || gUpgradeDeferredOldestAge !== undefined) {
				admission.setDeferredObserver((depth, oldestAgeMs) => {
					gUpgradeDeferredDepth?.set(depth);
					gUpgradeDeferredOldestAge?.set(oldestAgeMs / 1000);
				});
			}
			gConnectionHeadroom?.set(admission.connectionHeadroom);
			transportMetricHooks = nextTransportHooks;
			attachLateTransportMetrics(nextTransportHooks, isBuiltIn);
			counters.publishOutcomeHook = nextTransportHooks?.publishOutcome ?? null;
			osPressureSources = nextOsPressureSources;
			setOsPressureSources(nextOsPressureSources);
			gFdSoftLimit?.set(FD_SOFT_LIMIT);
			relayFrameRefusedInc = (lane) => mRelayFrameRefused?.inc({ lane: lane === 'batched' || lane === 'coalesced' ? lane : 'publish' });
			counters.egressRefusedHook = mEgressRefused === undefined
				? null
				: (scope) => mEgressRefused?.inc({ scope: scope === 'tenant' ? 'tenant' : 'topic' });
			counters.egressEvictedHook = mEgressEvicted === undefined
				? null
				: (scope) => mEgressEvicted?.inc({ scope: scope === 'tenant' ? 'tenant' : 'topic' });
			if (mResourceGrowth !== prev.mResourceGrowth) {
				counters.resourceGrowthAuditor?.setMetrics(mResourceGrowth);
			}
			// Gauge sampling rides the existing 1 Hz pressure timer - no new timer.
			counters.metricsSampleHook = (telemetry) => {
				const lvl = postureLevel();
				gPostureState?.set(lvl === 'siege' ? 2 : lvl === 'elevated' ? 1 : 0);
				gUpgradeDeferredDepth?.set(admission.deferredDepth);
				gUpgradeDeferredOldestAge?.set(admission.deferredOldestAgeMs / 1000);
				gQueueDepth?.set(queueDepthProbe !== null ? queueDepthProbe() : 0);
				// Read the snapshot the sampler just folded (this hook runs later in the
				// same tick), so these track the current window's backpressure figures.
				gBackpressureMaxBytes?.set(pressureSnapshot.maxBufferedBytes);
				gBackpressureConnections?.set(pressureSnapshot.backpressuredConnections);
				// Healthy workers publish an explicit zero, so absent-vs-zero stays
				// queryable and the completeness gate can be satisfied by a worker that
				// has never seen a quarantine. The IPC handler raises the peak the
				// moment a spill happens; this rewrite never lowers it.
				gRelaySpillPendingAge?.set(relaySpillPendingAgePeak);
				if (counters.lastDroppedFrames > 0) mDroppedFrames?.inc({}, counters.lastDroppedFrames);
				if (counters.lastDroppedBytes > 0) mDroppedBytes?.inc({}, counters.lastDroppedBytes);
				gConnections?.set(counters.lastConnections);
				gSubscriptions?.set(counters.totalSubscriptions);
				gPressureSaturation?.set(pressureSnapshot.value);
				// Unknown reasons floor to 0 rather than throwing: the vocabulary is
				// source-declared, so an unmapped value means the two lists drifted.
				gPressureReason?.set(PRESSURE_REASON_CODES[pressureSnapshot.reason] ?? 0);
				gResidentBytes?.set(counters.lastResidentBytes);
				gHeapUsedRatio?.setOptional(counters.lastMeasuredHeapUsedRatio, counters.memoryWallPermanent);
				if (counters.lastSampleWallMs > 0) gSampleTimestamp?.set(counters.lastSampleWallMs / 1000);
				if (counters.lastPublishCount > 0) mPublishes?.inc({}, counters.lastPublishCount);
				emitPressureMetricTelemetry(telemetry, {
					reasonTransitions: mPressureReasonTransitions,
					psiCpuSome: gPsiCpuSome,
					psiMemoryFull: gPsiMemoryFull,
					psiIoFull: gPsiIoFull,
					cpuThrottled: gCpuThrottled
				});
				if (gOpenFds !== undefined && ++fdSampleTick >= 5) {
					fdSampleTick = 0;
					// An unreadable directory invalidates the previous sample, including
					// when the process has no descriptor left to open the directory.
					gOpenFds.set(countOpenFds() ?? NaN);
				}
			};
			counters.activeMetricsRegistry = registry;
		} catch (err) {
			mUpgradeAdmitted = prev.mUpgradeAdmitted;
			mUpgradeRejected = prev.mUpgradeRejected;
			mUpgradeDeferredRejected = prev.mUpgradeDeferredRejected;
			mUpgradeRateEvicted = prev.mUpgradeRateEvicted;
			mPostureTransitions = prev.mPostureTransitions;
			gConnectionHeadroom = prev.gConnectionHeadroom;
			mMessageAdmissionRejected = prev.mMessageAdmissionRejected;
			mStateDivergence = prev.mStateDivergence;
			mRelayGap = prev.mRelayGap;
			mRelaySpillQuarantines = prev.mRelaySpillQuarantines;
			mRelaySpillDroppedBytes = prev.mRelaySpillDroppedBytes;
			gRelaySpillPendingAge = prev.gRelaySpillPendingAge;
			mRelayFrameOversized = prev.mRelayFrameOversized;
			mResourceGrowth = prev.mResourceGrowth;
			mirrorTx?.rollback();
			throw err;
		}
		mirrorTx?.commit();
	}

	if (initialMirroredMetrics != null) {
		bindMetricsRegistry(metricsRegistry, initialMirroredMetrics);
	}
	counters.setMetricsHandler = (registry, isBuiltIn = false) => bindMetricsRegistry(registry, undefined, isBuiltIn);
	counters.ensureBuiltInMetrics = () => {
		const existing = counters.activeMetricsRegistry ?? metricsRegistry;
		if (existing != null) return existing;
		const builtIn = createMetricRegistry({ builtIn: true });
		bindMetricsRegistry(builtIn, undefined, true);
		return counters.activeMetricsRegistry ?? builtIn;
	};

	if (parentPort) {
		parentPort.on('message', (msg) => {
			if (!msg) return;
			if (msg.type === 'relay-frame-oversized') {
				mRelayFrameOversized?.inc();
				return;
			}
			if (msg.type !== 'relay-spill-overflow') return;
			const reason = msg.reason === 'age' ? 'age' : 'bytes';
			const droppedBytes = Number.isFinite(msg.droppedBytes) ? Math.max(0, msg.droppedBytes) : 0;
			const pendingAgeMs = Number.isFinite(msg.pendingAgeMs) ? Math.max(0, msg.pendingAgeMs) : 0;
			mRelaySpillQuarantines?.inc({ reason });
			mRelaySpillDroppedBytes?.inc({}, droppedBytes);
			relaySpillPendingAgePeak = Math.max(relaySpillPendingAgePeak, pendingAgeMs / 1000);
			gRelaySpillPendingAge?.set(relaySpillPendingAgePeak);
		});
	}

	// - Cross-worker state-hash reporter (clustered mode only) ------------
	// On a slow, seam-jittered interval each worker folds its delivered-seq map
	// into one structure-only integer hash and reports it to the primary, which
	// compares the live workers' hashes per primary-assigned epoch. Only the
	// integer hash + this worker's thread id cross the boundary - no topic
	// strings, no payloads (the structure-only contract). Gated on parentPort
	// (multi-worker only) AND a positive interval (off by default), so a
	// single-process or unconfigured deployment never schedules the timer and
	// pays nothing. The timer is unref'd so it never holds the loop open.
	const STATE_HASH_INTERVAL_MS = wsOptions.stateHashIntervalMs ?? 0;
	if (parentPort && STATE_HASH_INTERVAL_MS > 0) {
		// The same interval also drives the relay-contiguity check below, so the
		// tracker only runs when something will read it.
		streamTracking.enabled = true;
		// Reporter-side activity tracking: diffed per tick against the previous
		// snapshot, so the publish and relay hot paths pay nothing for the split.
		// These two maps mirror maxSeenSeq entry-for-entry (topic strings shared
		// by reference) and are bounded by exactly its cardinality - which is
		// bounded with the seq registries: the partition prunes entries whose
		// topic left the live map, so the registry cap is these mirrors' cap too.
		let reporterTick = 0;
		/** @type {Map<string, number>} */
		const reporterPrevSeqs = new Map();
		/** @type {Map<string, number>} */
		const reporterLastChanged = new Map();
		// The registry bound may forget a subscriber-free topic to stay inside
		// its ceiling, and a sibling that still holds it then reports a
		// different hash. That is only safe while the forgotten topic is
		// QUIET: the quiet lane logs a disagreement, the active lane can
		// restart a worker over one. So the reporter lends the bound its
		// activity window, and eviction never takes a topic whose seq moved
		// inside it. Single-process workers never install this - they have no
		// sibling to disagree with.
		seqBound.useQuietProbe((topic) => {
			const changedAt = reporterLastChanged.get(topic);
			return changedAt !== undefined && reporterTick - changedAt > 1;
		});
		const reportStateHash = () => {
			reporterTick++;
			// The comparison is split: ACTIVE topics (seq moved within the last
			// tick window) carry the restart-authorized vote, because an active
			// divergence either self-heals on the next publish or is real; QUIET
			// topics ride a separate log-only hash, because a respawned worker
			// legitimately holds none of its siblings' quiet history and a
			// maximum over a topic nobody publishes can never re-converge - the
			// exact shape that once made the repair switch a kill loop on an
			// idle cluster.
			const { active, quiet } = partitionActiveTopics(maxSeenSeq, reporterPrevSeqs, reporterLastChanged, reporterTick);
			const hash = computeStateHash({ topicSeqs: active });
			const quietHash = computeStateHash({ topicSeqs: quiet });
			parentPort.postMessage({ type: 'state-hash', hash, quietHash, threadId, intervalMs: STATE_HASH_INTERVAL_MS });

			// A maximum only ever reveals a lost TAIL. A lost INTERIOR frame moves no
			// maximum - a worker that got [2,3] of a stream and one that got [1,2,3]
			// both report 3 - so it is caught by contiguity instead, and reported
			// rather than voted on: this worker found the hole in a stream that is
			// dense by construction, so it already knows it lost the frames and no
			// comparison could tell it more. Each hole is drained once, so this is
			// silent until something is actually lost.
			// The event's identity comes from the registry entry rather than
			// inline literals, so the entry and the emission cannot drift
			// apart - the registry is the only place the component, event,
			// severity, and problem sentence are stated.
			const RELAY_GAP = adapterErrorDefinition(ADAPTER_ERROR_IDS.RELAY_GAP);
			const confirmedGaps = takeConfirmedGaps(originStreams, processMonotonicNow(), GAP_CONFIRM_MS, signalRelayStreamReset);
			// The operator hears below; this is the affected CLIENTS hearing.
			// Opted-in subscribers of each gapped sequence-lane topic get the
			// `gap` marker so they can drop the resume offset that has already
			// stepped past the hole (lifecycle.js signalRelayGaps).
			const gapSignals = signalRelayGaps(confirmedGaps);
			for (const gap of confirmedGaps) {
				const signal = gapSignals.get(gap.topic);
				emitOperationalEvent({
					source: 'svelte-adapter-uws',
					component: RELAY_GAP.component,
					event: RELAY_GAP.event,
					severity: RELAY_GAP.severity,
					dataClass: 'pseudonymous',
					message: RELAY_GAP.problemPrefix,
					attributes: {
						count: gap.count,
						topic: privateValueMetadata(gap.topic, 'topic'),
						originWorker: gap.origin,
						fromOrdinal: gap.from,
						toOrdinal: gap.to,
						signalledClients: signal === undefined ? 0 : signal.signalled,
						closedClients: signal === undefined ? 0 : signal.closed
					}
				});
				mRelayGap?.inc({}, gap.count);
				parentPort.postMessage({ type: 'relay-gap', threadId, count: gap.count });
			}
		};
		// Spread the FIRST report by a per-worker jitter (drawn from the
		// injectable RNG so a seeded harness reproduces it) to avoid a thundering
		// herd, then report on a FIXED period. A fixed period keeps every worker
		// on the same cadence, so the primary - which sizes its epoch bucket to
		// comfortably exceed the period - reliably collects one report from each
		// worker. Jittering the period itself would let workers drift out of any
		// shared bucket and a real divergence could go undetected.
		const firstReportDelay = randomFloat() * STATE_HASH_INTERVAL_MS;
		const stateHashKickoff = setTimer(() => {
			reportStateHash();
			const stateHashTimer = setIntervalTimer(reportStateHash, STATE_HASH_INTERVAL_MS);
			if (stateHashTimer.unref) stateHashTimer.unref();
		}, firstReportDelay);
		if (stateHashKickoff.unref) stateHashKickoff.unref();

		// The primary cannot increment a registry counter across the thread
		// boundary, so on a detected divergence it posts a notice back and the
		// worker bumps its own counter here. Epoch-deduped at the primary (it
		// judges each bucket once), so this is one increment per divergent epoch
		// per role. An additional listener on parentPort - index.js owns the
		// publish/heartbeat/shutdown cases; this only handles the divergence
		// notice, so the two never conflict.
		parentPort.on('message', (msg) => {
			if (msg && msg.type === 'state-divergence') {
				mStateDivergence?.inc({ role: msg.role === 'minority' ? 'minority' : 'majority' });
				// The aggregate detector deliberately carries no topic names. Only
				// after it fires does the primary request this bounded, keyed
				// high-water snapshot. The shared random key lives in workerData and
				// never appears in a message, log, metric, or admin response.
				if (
					typeof msg.diagnosticId === 'string' && msg.diagnosticId.length <= 128 &&
					workerData?.divergenceDiagnosticKey
				) {
					parentPort.postMessage({
						type: 'state-divergence-detail',
						diagnosticId: msg.diagnosticId,
						threadId,
						summary: summarizeTopicSequences(
							maxSeenSeq,
							workerData.divergenceDiagnosticKey,
							// Honor the primary's requested bound, capped by this
							// worker's own limit so a compromised primary message
							// cannot inflate the snapshot.
							Number.isInteger(msg.topicLimit) && msg.topicLimit > 0
								? Math.min(msg.topicLimit, DIVERGENCE_TOPIC_LIMIT)
								: DIVERGENCE_TOPIC_LIMIT
						)
					});
				}
			} else if (msg && msg.type === 'state-divergence-diagnostic') {
				divergenceDiagnostics.set(msg.diagnostic);
			}
		});
	}

	// - Per-worker consistency auditor ------------------------------------
	// A background check that runs the shared invariant predicates against a
	// BOUNDED, structure-only snapshot of live connection state on a slow,
	// seam-jittered, unref'd timer. It NEVER runs on the hot path: publish /
	// send / subscribe / close pay nothing; the only cost is the bookkeeping
	// they already do. Unlike the state-hash reporter above this is NOT gated on
	// parentPort - it is a per-worker safety net that must run single-process AND
	// clustered alike. Default on (5000ms); set `consistencyAuditIntervalMs: 0`
	// to disable entirely (no timer scheduled, zero cost). A violation logs +
	// increments the assertion counter (the soft tier); only a `subs.shape`
	// corruption that PERSISTS across two consecutive audits of the same window
	// escalates to the hard tier (a deferred worker restart), so a healthy or
	// transient state is never killed.
	const CONSISTENCY_AUDIT_INTERVAL_MS = wsOptions.consistencyAuditIntervalMs ?? 5000;
	if (CONSISTENCY_AUDIT_INTERVAL_MS > 0) {
		// Build a bounded snapshot over the round-robin window the factory requests.
		// The builder iterates the connection Set ONCE with a skip-counter and only
		// allocates the window, so the cost is fixed per tick regardless of how many
		// connections the worker holds. `counters.totalSubscriptions` is read at call
		// time (not captured), so the cap accountant reflects the live value.
		const buildAuditSnapshot = ({ offset, limit }) => buildConnectionAuditSnapshot({
			connections: wsConnections,
			subscriptionsKey: WS_SUBSCRIPTIONS,
			sessionIdKey: WS_SESSION_ID,
			totalSubscriptions: counters.totalSubscriptions,
			offset,
			limit,
			isSettled: isSettledSubscriptionRegistry
		});
		// Soft by default; only `subs.shape` (a per-connection subscription slot
		// that is not a Set) escalates, and only when it persists across two audits.
		const auditor = createConsistencyAuditor({
			snapshot: buildAuditSnapshot,
			assert,
			fatal,
			hardCategories: ['subs.shape'],
			intervalMs: CONSISTENCY_AUDIT_INTERVAL_MS
		});
		counters.consistencyAuditor = auditor;
		auditor.start();
	}

	// - Optional resource-growth trend auditor ----------------------------
	// Distinct from the consistency auditor above (which checks point-in-time
	// invariants): this one trends the SIZE of the live bookkeeping collections
	// across samples and flags a series that grows monotonically - the signature
	// of a close / unsubscribe / eviction path that stopped shedding. It reads
	// ONLY Map/Set `.size` (never a monotonic-by-design counter), rides its own
	// slow, seam-jittered, unref'd timer, and is OBSERVE-ONLY: a suspected trend
	// increments a metric and logs at most one throttled warning, and NEVER
	// asserts or terminates. Off by default (interval 0), because a trend signal
	// is inherently probabilistic and the always-on structural guard is the
	// deterministic simulator, not production.
	if (RESOURCE_GROWTH_AUDIT_INTERVAL_MS > 0) {
		let growthWarned = false;
		const growthAuditor = createResourceGrowthAuditor({
			// Self-healing / bounded collections only, so a rising trend really is a
			// leak: wsConnections shrinks as clients disconnect, topicPublishStats is
			// cleared every pressure tick, and lastPublishWarnAt and decodeCache evict
			// their oldest entries. Envelope prefixes are bounded by pair count
			// and drain the oldest event first. staticCache plateaus at the
			// finite asset set. The per-topic registries topicSeqs and sharedTopics
			// grow with topic cardinality BY DESIGN, so probing them here would
			// self-fire a false leak: topicSeqs is held to its configured ceiling by
			// the seq bound (handler/seq-bound.js), which can only evict a topic no
			// client is on. The shared cohort registry has its own hard entry cap.
			probes: structuralResourceProbes({
				wsConnections,
				topicPublishStats,
				lastPublishWarnAt,
				decodeCache,
				envelopePrefixCache: envelopePrefixCacheSize,
				staticCache
			}),
			intervalMs: RESOURCE_GROWTH_AUDIT_INTERVAL_MS,
			metrics: mResourceGrowth,
			onGrowth(report) {
				// One throttled warning for the whole worker lifetime - the metric
				// carries the ongoing signal; the log is a one-time nudge.
				if (growthWarned) return;
				growthWarned = true;
				console.warn(adapterConsoleLine(ADAPTER_ERROR_IDS.RESOURCE_GROWTH,
					`'${report.name}' size trending upward (delta ${report.delta} over ${report.n} samples); investigate a close/unsubscribe/eviction path that stopped shedding.`));
			}
		});
		counters.resourceGrowthAuditor = growthAuditor;
		growthAuditor.start();
	}

	// Graduated protection posture over the 1 Hz pressure signal. Opt-in via
	// the `protection` option; absent or `'normal'` leaves `counters.activePosture` null,
	// so the reject path, the pressure snapshot, and the poll response stay
	// byte-identical to a deployment that never sets it. `'auto'` resolves the
	// level from pressure; `'elevated'`/`'siege'` pin it for incident response.
	// The posture is module-ticked from `samplePressure` (no new timer) but
	// instantiated here because it reads the closure-local admission gate.
	const PROTECTION_MODE = wsOptions.protection || 'normal';
	counters.activePosture = (PROTECTION_MODE === 'normal')
		? null
		: createPosture({
			admission,
			getThresholds: () => resolvePressureThresholds(wsOptions.pressure),
			pin: PROTECTION_MODE === 'auto' ? undefined : PROTECTION_MODE,
			// One log line per level change - the operator's incident
			// timeline. Dwell-gated by the machine, so it can never flood.
			// No client identity in the line: rate and reason only.
			onTransition: (from, to) => {
				mPostureTransitions?.inc({ from, to });
				console.warn(adapterConsoleLine(
					ADAPTER_ERROR_IDS.POSTURE_TRANSITION,
					`${from} -> ${to} rejected/s=${counters.activePosture !== null ? counters.activePosture.rejectedPerSecond : 0} ` +
					`pressure=${counters.lastBasePressureReason}`
				));
				// Push the transition to export subscribers immediately - a
				// defense daemon reacting to a posture change must not wait
				// out the rest of the sample window.
				if (counters.postureExportHook !== null) counters.postureExportHook();
			}
		});

	// Posture push-export (opt-in): a local stream socket where an external
	// process (an edge-defense daemon, a watchdog) follows the live posture as
	// newline-delimited JSON - pushed on connect, on every transition, and on
	// every 1 Hz sample (the cadence doubles as a liveness signal). Local-only
	// and payload-free: posture, reason, and kernel pressure numbers.
	const POSTURE_EXPORT = wsOptions.postureExport;
	if (POSTURE_EXPORT !== undefined && POSTURE_EXPORT !== false) {
		const exportPath = typeof POSTURE_EXPORT === 'string' ? POSTURE_EXPORT : POSTURE_EXPORT?.path;
		if (typeof exportPath !== 'string' || exportPath.length === 0) {
			throw new Error("websocket.postureExport must be a socket path string or { path } (or omitted)");
		}
		const postureLine = () => ({
			v: 1,
			posture: postureLevel(),
			reason: pressureSnapshot.reason,
			value: pressureSnapshot.value,
			stale: pressureSnapshot.stale === true,
			psi: pressureSnapshot.psi ?? null,
			cpuThrottle: pressureSnapshot.cpuThrottle ?? null
		});
		if (parentPort && hasMultipleWorkers()) {
			// One path, N workers: whoever binds last owns it and everyone
			// else is listening on an orphaned inode, so a consumer would read
			// one bind-order-chosen thread's posture and believe it was the
			// server's. The primary binds instead (see posture-collector.js)
			// and this worker reports inward on the same two occasions it
			// would have pushed locally - every transition and every sample.
			// The path travels with the first report rather than through the
			// environment, so the option stays the only place it is configured.
			counters.postureExporter = null;
			counters.postureExportHook = () => {
				try {
					parentPort.postMessage({ type: 'posture', threadId, path: exportPath, line: postureLine() });
				} catch { /* the primary is gone; the cadence stopping IS the signal */ }
			};
			// One report before the first sample, so a consumer that connects
			// during boot is not answered with silence for up to a second.
			counters.postureExportHook();
		} else {
			const exporter = startPostureExport(exportPath, postureLine);
			counters.postureExporter = exporter;
			counters.postureExportHook = () => exporter.broadcast();
		}
	} else {
		counters.postureExporter = null;
		counters.postureExportHook = null;
	}

	// Single 60-second interval for all periodic cache maintenance.
	// Keeps timer overhead to one wakeup per minute regardless of how many
	// caches exist. Add future periodic tasks here rather than creating
	// additional intervals.
	setIntervalTimer(() => {
		// 1. Purge rate-limit entries whose entire two-window history has expired.
		//    Two windows must elapse with no activity before an entry is stale -
		//    after one window the previous slot still contributes to the estimate.
		//    The insertion-time cap is what actually bounds each map; this only
		//    reclaims idle entries so a quiet server does not hold identities
		//    indefinitely.
		//
		// Read once for every task below. A block-scoped copy of this left the
		// second sweep reading an undeclared name - a ReferenceError on the first
		// tick that took the whole worker down 60 s after boot, and with it every
		// task further down this callback.
		const t = now();
		upgradeRateLimiter.sweep(t);
		authRateLimiter.sweep(t);
		// 2. Free half of each full cache. Decode entries expire in insertion
		//    order. Envelope prefixes drain topics from the oldest event first.
		if (decodeCache.size >= DECODE_CACHE_MAX) {
			let i = 0;
			for (const k of decodeCache.keys()) {
				if (i++ >= DECODE_CACHE_MAX / 2) break;
				decodeCache.delete(k);
			}
		}
		trimEnvelopePrefixCache();
	}, 60000).unref();

	// - Authenticate endpoint (pre-upgrade HTTP hook) ---------------------
	// Optional `authenticate` export in hooks.ws.ts runs as a normal HTTP POST
	// so session cookies can be refreshed via a standard Set-Cookie on a 200
	// response. This works behind Cloudflare Tunnel and other strict edge
	// proxies that silently drop WebSocket connections whose 101 response
	// carries Set-Cookie. The client store POSTs here before opening the WS
	// when `connect({ auth: true })` is used.
	if (typeof wsModule.authenticate === 'function') {
		const authPath = WS_AUTH_PATH;
		// Body size cap for the authenticate endpoint. Most requests have no
		// body at all - the hook reads cookies from the Cookie header. Cap at
		// a small value to make malicious payloads cheap to reject.
		const AUTH_BODY_LIMIT = 64 * 1024;


		route('post', authPath, (res, req) => {
			// Repeated header lines are merged per header class. A repeated
			// framing / identity header is refused outright: this door reads the
			// Origin and hands the whole header set to a credential check, and
			// neither can be given one of two possible readings.
			/** @type {Record<string, string>} */
			const authHeaders = {};
			const ambiguousAuthHeader = collectRequestHeaders(req, authHeaders);
			if (ambiguousAuthHeader !== null) {
				if (isFramingHeader(ambiguousAuthHeader)) sendFramingRefusal(res);
				else refuseRequest(res, req, (close) => send400(res, false, close));
				return;
			}
			const method = 'POST';
			const url = req.getUrl() + (req.getQuery() ? '?' + req.getQuery() : '');
			const authAddr = resolveTransportAddress(res);
			const directPeerTrusted = isTrustedProxyPeer(authAddr.direct, authAddr.effective);
			const clientIp = resolveClientIp(authAddr.effective, authHeaders, authAddr.direct);

			// A refusal before the body is read is written once a body still
			// coming has been read and discarded, within the drain limit.
			if (!isAuthOriginAccepted(authHeaders, {
				allowedOrigins,
				hostHeader: host_header,
				protocolHeader: protocol_header,
				portHeader: port_header,
				directPeerTrusted,
				// Same ORIGIN-env pin as the upgrade-side check below.
				pinnedOrigin: origin,
				isTls: is_tls,
				hasUpgradeHook: false
			}, AUTH_PATH_REQUIRE_ORIGIN)) {
				refuseHeaders(res, authHeaders, (close) => res.cork(() => {
					res.writeStatus('403 Forbidden');
					res.writeHeader('content-type', 'text/plain');
					res.end('Origin not allowed', close);
				}));
				return;
			}

			// Meter accepted origins before any body is read or app hook runs.
			// The origin predicate is a cheap header-only gate; charging rejected
			// origins first lets hostile traffic behind a shared NAT consume the
			// legitimate clients' whole authentication budget.
			if (authRateLimiter.exceeded(clientIp, now())) {
				mUpgradeRejected?.inc({ reason: 'auth_rate_limit' });
				// About one limiter window, jittered so the clients behind one
				// address do not all come back in the same second.
				const retryAfter = jitterRetryAfter(Math.ceil(wsOptions.authPathRateLimitWindow ?? 10), 0.5);
				refuseHeaders(res, authHeaders, (close) => res.cork(() => {
					res.writeStatus('429 Too Many Requests');
					res.writeHeader('retry-after', String(retryAfter));
					res.writeHeader('content-type', 'text/plain');
					res.end('Too many authentication requests', close);
				}));
				return;
			}

			// `get_origin` derives the base origin from the Host (and the
			// configured PROTOCOL / HOST / PORT headers) when ORIGIN is unset -
			// the zero-config default. It THROWS on a value it cannot make an
			// origin out of, and nothing that wraps this route answers in its
			// place: an unguarded throw escapes the uWS callback as a synchronous
			// exception, so no response is ever written and the request hangs
			// until the client gives up.
			// The reachable trigger is any Host value that is not an authority,
			// or a configured proxy header's value that is not a host, port or
			// scheme; a Host-less request cannot reach here, because uWS answers
			// that itself.
			// Resolved BEFORE the state object and the body reader exist, so
			// refusing costs nothing to unwind. The admin route carries the same
			// guard for the same reason.
			let base_origin;
			try {
				base_origin = origin || get_origin(authHeaders, directPeerTrusted);
			} catch {
				refuseHeaders(res, authHeaders, (close) => send400(res, false, close));
				return;
			}

			const authBodyLimit = bodyLimitFor(method, url, AUTH_BODY_LIMIT);
			const contentLength = parseInt(authHeaders['content-length'], 10);
			if (!isNaN(contentLength) && contentLength > authBodyLimit) {
				refuseHeaders(res, authHeaders, (close) => send413(res, close), authBodyLimit);
				return;
			}

			// The hook's `request.signal` aborts when the client goes away before
			// the answer is written, body or not: the client's own preflight is a
			// bodyless POST, and a hook waiting on a slow credential backend can
			// stop with it. Shutdown aborts it too. A disconnect also cancels the
			// read of a Response body the hook returned.
			const state = acquireState();
			const controller = openRequestSignal();
			onHttpAborted(res, () => {
				state.aborted = true;
				state.body?.fail();
				state.cancelResponse?.();
				controller.abort();
			});

			const body = declaresBody(authHeaders) ? readBody(res, authBodyLimit, state, contentLength) : undefined;

			// A base origin that satisfied the protocol and port checks can still
			// build a URL the WHATWG parser refuses, and a header value the
			// Headers constructor rejects throws here too. Same guard the admin
			// route already carries. The installed body reader is settled before
			// the answer and the pooled state handed back after it - the response
			// is ended first, so uWS will not call onAborted against a state
			// object that now belongs to another request.
			let request;
			let cookies;
			try {
				request = createRequest(base_origin + url, {
					method,
					headers: authHeaders,
					body,
					// @ts-expect-error
					duplex: 'half'
				}, controller);
				// Inside the same guard: createCookies throws when handed no
				// usable URL, and an unguarded throw here is a hung request
				// plus a leaked pooled state. Request.url is absolute by spec
				// today; the guard is what keeps that a 400 if this ever moves.
				cookies = createCookies(authHeaders['cookie'], request.url);
			} catch {
				closeRequestSignal(controller);
				const close = answerBody(state);
				if (close === false) {
					send400(res, false, false);
					releaseState(state);
				} else {
					void close.then((closing) => {
						if (closing !== null && !state.aborted) send400(res, false, closing);
						releaseState(state);
					});
				}
				return;
			}

			const authRequestId = resolveRequestId(authHeaders['x-request-id']) || randomUuid();
			const authPlatform = Object.create(platform);
			authPlatform.requestId = authRequestId;

			const event = {
				request,
				headers: authHeaders,
				cookies,
				url,
				remoteAddress: clientIp,
				getClientAddress: () => clientIp,
				platform: authPlatform
			};

			const done = () => { closeRequestSignal(controller); releaseState(state); };
			const escaped = (error) => settleEscapedRequest(res, state, 'authenticate.request-escaped', error, done);
			const answer = (span = null) => Promise.resolve()
				.then(() => wsModule.authenticate(event))
				.then(async (result) => {
					if (state.aborted) { discardResponseBody(result); return; }

					if (result === false) {
						let close = answerBody(state);
						if (close !== false) {
							close = await close;
							if (close === null || state.aborted) return;
						}
						state.responseStarted = true;
						res.cork(() => {
							res.writeStatus('401 Unauthorized');
							res.writeHeader('content-type', 'text/plain');
							for (const sc of cookies._serialize()) {
								res.writeHeader('set-cookie', sc);
							}
							res.end('Unauthorized', close);
						});
						return;
					}

					if (result instanceof Response) {
						try { assertResponseStatus(result.status); }
						catch (error) { discardResponseBody(result); throw error; }
						// User returned a full Response - honour it, but merge any
						// cookies set via cookies.set() so both APIs work together.
						const buf = result.body ? await readResponseBytes(result.body, state) : null;
						if (state.aborted) return;
						let close = state.body ? state.body.answer(buf !== null || bodylessCanClose(result.status, responseContentLength(result.headers))) : false;
						if (close !== false) {
							close = await close;
							if (close === null || state.aborted) return;
						}
						state.responseStarted = true;
						res.cork(() => {
							res.writeStatus(String(result.status));
							const nominated = responseConnectionHeaders(result.headers);
							for (const [hk, hv] of result.headers) {
								if (hk === 'set-cookie' || hk === 'content-length' || hk === 'date' || isResponseHopHeader(hk, nominated)) continue;
								res.writeHeader(hk, responseHeaderBytes(hv));
							}
							for (const c of nominated?.has('set-cookie') ? [] : result.headers.getSetCookie()) res.writeHeader('set-cookie', responseHeaderBytes(c));
							for (const c of cookies._serialize()) res.writeHeader('set-cookie', c);
							if (buf) {
								if (close) res.end(buf, true);
								else endBody(res, buf);
							}
							// Bodyless: what a 204 or 304 may say about its length is
							// endBodyless's rule; `end()` would write a zero.
							else endBodyless(res, result.status, responseContentLength(result.headers), false, close);
						});
						return;
					}

					// Implicit success: 204 No Content with any Set-Cookie headers.
					// No length reported: RFC 9110 8.6 forbids Content-Length on a
					// 204, and uWS then writes neither framing header - nor can it
					// then close the connection (see endBodyless), so it waits for
					// the rest of the body instead.
					const done = answerBody(state, false);
					if (done !== false && ((await done) === null || state.aborted)) return;
					state.responseStarted = true;
					res.cork(() => {
						res.writeStatus('204 No Content');
						for (const c of cookies._serialize()) res.writeHeader('set-cookie', c);
						res.endWithoutBody();
					});
				})
				.catch(async (err) => {
					recordTraceException(span, err);
					// A body over its budget was answered 413 by the transport,
					// which marked the request aborted.
					if (state.aborted) return;
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.authenticate',
						event: 'runtime.authenticate.failed',
						severity: 'error',
						dataClass: 'application',
						message: 'The WebSocket authentication endpoint failed.',
						attributes: { requestId: authRequestId, error: diagnosticError(err) }
					});
					if (state.aborted || state.responseStarted) return;
					let close = answerBody(state);
					if (close !== false) {
						close = await close;
						if (close === null || state.aborted || state.responseStarted) return;
					}
					state.responseStarted = true;
					send500(res, authRequestId, false, close);
				});
			if (tracingEnabled) {
				traceHttp('adapter.http.websocket-authenticate', res, {
					kind: 'server',
					parent: incomingTraceContext(authHeaders, directPeerTrusted),
					attributes: {
						'http.request.method': method,
						'network.protocol.name': 'http'
					}
				}, (span) => answer(span).then(done, escaped));
			} else {
				answer(null).then(done, escaped);
			}
		});

		// Reject non-POST verbs on the auth path so GET/HEAD do not fall through
		// to the SSR catch-all (which would try to render a SvelteKit route).
		// HEAD lands here too, and takes the headers without the payload. uWS
		// routes the request line as sent, so a `post` in lower case is one of
		// these. Nothing reads a body sent along; the refusal waits for it to be
		// discarded, within the drain limit.
		route('any', authPath, (res, req) => {
			const headOnly = req.getMethod() === 'head';
			refuseRequest(res, req, (close) => res.cork(() => {
				res.writeStatus('405 Method Not Allowed');
				res.writeHeader('allow', 'POST');
				res.writeHeader('content-type', 'text/plain');
				endText(res, 'Method Not Allowed', headOnly, close);
			}));
		});

		emitLifecycleEvent('runtime.websocket.auth-registered', 'WebSocket auth endpoint registered.',
			{ threadId, path: authPath },
			() => console.log(`[svelte-adapter-uws] WebSocket auth endpoint registered at ${authPath}`));
	}

	// - Waiting-room poll + holding page ----------------------------------
	// Registered whenever the waiting room is enabled (a sibling of the
	// authenticate block, not nested inside it, so the poll endpoint exists
	// regardless of whether an authenticate hook is present). Both routes are
	// read-only: the poll probes capacity via `admission.hasCapacity()` and
	// never calls `tryAcquire()`, so polling can never consume a gate slot.
	if (WAITING_ROOM !== null) {
		// Rolling poll counter behind the queue-depth estimate. The pure
		// window math lives in utils.js so the sampler's timer-driven reads
		// decay identically to the poll endpoint's own reads.
		const pollCounter = createPollCounter(WAITING_ROOM.pollIntervalMs);
		const currentQueueDepth = () => pollCounter.depth(now());
		queueDepthProbe = currentQueueDepth;

		route('get', WAITING_ROOM.admitCheckPath, (res) => {
			res.onAborted(() => {});
			pollCounter.record(now());
			// Siege never admits a reload into a full gate: it always reports
			// busy, even while the live gate has free slots. At normal/elevated
			// `hasCapacity()` stays the source of truth, so the poll only ever
			// ADDS the siege always-202 gate - it never admits a client the
			// real gate would reject.
			if (postureLevel() !== 'siege' && admission.hasCapacity()) {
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
			// Widen the poll cadence under siege so a packed room thins its own
			// retry rate; normal/elevated keep today's interval.
			const pollAfterMs = postureLevel() === 'siege'
				? WAITING_ROOM.pollIntervalMs * 2
				: WAITING_ROOM.pollIntervalMs;
			// 202 (not 503) so the poll itself is never treated as a failed or
			// rate-limited upgrade, holds no socket, and is distinguishable in
			// logs.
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
		});

		// Direct navigation to the configured path renders the same page the
		// gate serves on rejection, seeded from the live poll counter.
		route('get', WAITING_ROOM.path, (res, req) => {
			res.onAborted(() => {});
			const page = WAITING_ROOM.renderResponse(
				currentQueueDepth(),
				createWaitingRoomRequest(req)
			);
			sendWaitingRoomPage(res, page, undefined, endPage(res));
		});
	}

	// The upgrade callback below and the GET on the same path answer a
	// malformed handshake, a navigation and every capacity refusal before the
	// header set is collected, and those answers keep the connection. Each
	// refusal walks the header lines first, and a framing with two readings
	// gets the closing framing refusal instead: the bytes behind such a request
	// are the ones its readers disagree about. Only a refusal pays the walk; an
	// accepted handshake is read once, by the collection further down, and the
	// GET's yield and holding page read none.
	//
	// A handshake refused this way is counted and traced as a rejected upgrade.
	// A navigation is no upgrade, so its refusal is not.
	const navigationRefusedForFraming = (res, req) => {
		if (scanFraming(req) === null) return false;
		sendFramingRefusal(res);
		return true;
	};
	const refusedForFraming = (res, req) => {
		if (scanFraming(req) === null) return false;
		mUpgradeRejected?.inc({ reason: 'ambiguous_framing' });
		traceUpgradeRejection(req, undefined, 'ambiguous_framing', res);
		if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 400, 'ambiguous_framing');
		sendFramingRefusal(res);
		return true;
	};

	route('ws', WS_PATH, {
		// Handle HTTP -> WebSocket upgrade with user-provided auth
		upgrade: (res, req, context) => {
			// A refused handshake can be followed by the next one in the same read.
			if (closeLoopHold(res)) return;
			const startedAt = processMonotonicNow();
			// AHEAD of every capacity answer below. The handshake does not go
			// through the route wrapper - uWS takes an options object here, not
			// a handler - and the close flag of a refusal written inside this read
			// is reset by a request parsed behind it, so an ambiguous handshake
			// arriving while the gate is full would be answered 503 on a
			// connection whose remaining bytes are the ones in dispute.
			//
			// One lookup, the same one every route pays; the whole rule is
			// asked further down, where the header set is built, and by every
			// refusal on the way there (refusedForFraming).
			if (framingRefusal(req.getHeader('transfer-encoding') || undefined, undefined) !== null) {
				mUpgradeRejected?.inc({ reason: 'ambiguous_framing' });
				traceUpgradeRejection(req, undefined, 'ambiguous_framing', res);
				if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 400, 'ambiguous_framing');
				sendFramingRefusal(res);
				return;
			}

			// Single-pass WS upgrade capture: when not under siege, collect both
			// RFC 6455 handshake line counts and the normalized header map (plus
			// framing/duplicate checks) in ONE `req.forEach` walk. Under siege,
			// skip the header map allocation so 503 rejections stay allocation-free.
			const upgradeUrl = req.getUrl();
			const upgradeQuery = req.getQuery();
			const postureNow = postureLevel();
			/** @type {Record<string, string> | null} */
			let headers = null;
			/** @type {string | null} */
			let ambiguousUpgradeHeader = null;
			/** @type {import('./utils/ws-handshake.js').HandshakeLines | null} */
			let handshake = null;
			let handshakeRefusal = invalidRequestTarget(upgradeUrl, upgradeQuery) ? 400 : null;
			if (handshakeRefusal === null) {
				if (postureNow === 'siege') {
					handshake = readUwsHandshake(req);
				} else {
					headers = {};
					const parsed = readUwsUpgradeRequest(req, headers);
					handshake = parsed.handshake;
					ambiguousUpgradeHeader = parsed.ambiguousHeader;
				}
				handshakeRefusal = webSocketHandshakeRefusal(handshake);
			}
			const hasFramingAmbiguity = () => ambiguousUpgradeHeader !== null && isFramingHeader(ambiguousUpgradeHeader);
			const rejectFramingEarly = () => {
				if (headers !== null) {
					if (!hasFramingAmbiguity()) return false;
					mUpgradeRejected?.inc({ reason: 'ambiguous_framing' });
					traceUpgradeRejection(req, undefined, 'ambiguous_framing', res);
					if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 400, 'ambiguous_framing');
					sendFramingRefusal(res);
					return true;
				}
				return refusedForFraming(res, req);
			};

			if (handshakeRefusal !== null) {
				if (rejectFramingEarly()) return;
				mUpgradeRejected?.inc({ reason: 'malformed_handshake' });
				traceUpgradeRejection(req, undefined, 'malformed_handshake', res);
				if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), handshakeRefusal, 'malformed_handshake');
				sendHandshakeRefusal(res, handshakeRefusal);
				return;
			}

			// Cursor-only upgrade lane (the worker's second WebSocket). Read the
			// requested subprotocol and route the upgrade through the reserved
			// cursor sub-budget only when a lane is configured; an unconfigured
			// deployment never reads the header for lane purposes and never
			// branches on the lane, so the main path is unchanged.
			const cursorLaneEnabled = admission.cursorMaxConcurrent > 0;
			const secProtocolRaw = headers !== null
				? (headers['sec-websocket-protocol'] || '')
				: (cursorLaneEnabled ? req.getHeader('sec-websocket-protocol') : '');
			const isCursor = cursorLaneEnabled && isCursorLaneUpgrade(secProtocolRaw);

			// A validated WebSocket handshake always receives a retry response.
			// Browser navigation is handled by the separate HTTP route. Every
			// refused lane uses the posture-widened Retry-After, room or no room.
			const refusalRetryAfter = () => {
				const lvl = postureLevel();
				const spread = lvl === 'siege' ? 1.5 : lvl === 'elevated' ? 1.0 : 0.5;
				return WAITING_ROOM !== null
					? WAITING_ROOM.jitteredRetryAfter(spread)
					: jitterRetryAfter(REFUSAL_RETRY_AFTER_SECONDS, spread);
			};
			// A refused upgrade closes its connection, which would keep a descriptor.
			const serveUpgradeRefusal = (text = 'Server is at upgrade capacity, please retry') => {
				const retryAfter = refusalRetryAfter();
				res.cork(() => {
					res.writeStatus('503 Service Unavailable');
					res.writeHeader('content-type', 'text/plain');
					res.writeHeader('retry-after', String(retryAfter));
					res.end(text, true);
				});
			};

			// The app's shutdown hook is taking apart what a new connection would use.
			if (refusesUpgrades()) {
				if (rejectFramingEarly()) return;
				mUpgradeRejected?.inc({ reason: 'shutdown' });
				traceUpgradeRejection(req, undefined, 'shutdown', res);
				refusedUpgrades.shutdown();
				if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 503, 'shutdown');
				serveUpgradeRefusal(SHUTDOWN_REFUSAL);
				return;
			}

			// Siege refuses every NEW upgrade at static-serve cost, even
			// while the gate has free slots - no slot is acquired, so an
			// existing connection is never touched.
			if (postureLevel() === 'siege') {
				if (rejectFramingEarly()) return;
				const reason = recordAdmissionRefusal(counters.activePosture, 'siege');
				mUpgradeRejected?.inc({ reason });
				traceUpgradeRejection(req, undefined, 'siege', res);
				refusedUpgrades.siege();
				if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 503, 'siege');
				serveUpgradeRefusal();
				return;
			}

			// Pre-upgrade soft filter: cap on concurrent upgrades currently
			// being processed. A cursor-lane upgrade is admitted through its
			// reserved sub-budget so it can never starve main-WS admission; a
			// saturated cursor lane is real capacity pressure, so it counts as
			// an over-capacity reject too.
			const handshakeAcquired = isCursor ? admission.tryAcquireCursor() : admission.tryAcquire();
			if (!handshakeAcquired) {
				if (rejectFramingEarly()) return;
				// Count the over-capacity reject (and only this one) so the
				// posture's rolling reject rate reflects true gate pressure.
				const reason = recordAdmissionRefusal(counters.activePosture, isCursor ? 'cursor_lane' : 'over_capacity');
				if (!isCursor) admission.noteCapacityRejection();
				mUpgradeRejected?.inc({ reason });
				traceUpgradeRejection(req, undefined, isCursor ? 'cursor_lane' : 'over_capacity', res);
				if (isCursor) refusedUpgrades.cursor_lane();
				else refusedUpgrades.over_capacity();
				if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 503, isCursor ? 'cursor_lane' : 'over_capacity');
				serveUpgradeRefusal();
				return;
			}
			let inFlightReleased = false;
			/** @type {boolean | string} */
			let connectionPermitHeld = false;
			let connectionPermitTransferred = false;
			function releaseConnectionPermit() {
				if (!connectionPermitHeld || connectionPermitTransferred) return;
				admission.releaseConnection(connectionPermitHeld);
				connectionPermitHeld = false;
				gConnectionHeadroom?.set(admission.connectionHeadroom);
			}
			function releaseInFlight() {
				if (!inFlightReleased) {
					inFlightReleased = true;
					if (isCursor) admission.releaseCursorInFlight();
					else admission.release();
				}
				releaseConnectionPermit();
			}
			function rejectDeferredOverflow(hdrs, requestId, clientIp) {
				const reason = recordAdmissionRefusal(counters.activePosture, 'deferred_overflow');
				mUpgradeRejected?.inc({ reason });
				mUpgradeDeferredRejected?.inc();
				traceUpgradeRejection(null, hdrs, 'deferred_overflow', directPeerTrusted);
				refusedUpgrades.deferred_overflow();
				if (wsDebug) debugUpgradeRefused(requestId, debugClientScope(clientIp), 503, 'deferred_overflow');
				releaseInFlight();
				serveUpgradeRefusal();
			}
			// An upgrade that was waiting for its hook or its turn when the shutdown hook started.
			function rejectForShutdown(hdrs, requestId, clientIp) {
				mUpgradeRejected?.inc({ reason: 'shutdown' });
				traceUpgradeRejection(null, hdrs, 'shutdown', directPeerTrusted);
				refusedUpgrades.shutdown();
				if (wsDebug) debugUpgradeRefused(requestId, debugClientScope(clientIp), 503, 'shutdown');
				releaseInFlight();
				serveUpgradeRefusal(SHUTDOWN_REFUSAL);
			}

			if (!admission.tryAcquireConnection()) {
				if (rejectFramingEarly()) {
					releaseInFlight();
					return;
				}
				const reason = recordAdmissionRefusal(counters.activePosture, 'connection_capacity');
				mUpgradeRejected?.inc({ reason });
				traceUpgradeRejection(req, undefined, 'connection_capacity', res);
				refusedUpgrades.connection_capacity();
				if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 503, 'connection_capacity');
				releaseInFlight();
				serveUpgradeRefusal();
				return;
			}
			connectionPermitHeld = admission.maxConnections > 0;
			gConnectionHeadroom?.set(admission.connectionHeadroom);

			if (ambiguousUpgradeHeader !== null) {
				// Two ways to arrive: the same header twice, or one header whose
				// value frames the body two ways. A handshake carries no body at
				// all, so the second says the sender and this server disagree
				// about where the request even ends, and the connection is not
				// one to keep reading.
				// A literal per branch, not one variable read twice: the label
				// contract is checked by reading these call sites, and a name it
				// cannot fold to a string leaves this door unchecked.
				if (isFramingHeader(ambiguousUpgradeHeader)) {
					mUpgradeRejected?.inc({ reason: 'ambiguous_framing' });
					traceUpgradeRejection(req, null, 'ambiguous_framing', res);
					if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 400, 'ambiguous_framing');
					sendFramingRefusal(res);
				} else {
					mUpgradeRejected?.inc({ reason: 'duplicate_header' });
					traceUpgradeRejection(req, null, 'duplicate_header', res);
					if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 400, 'duplicate_header');
					send400(res, false, false);
				}
				releaseInFlight();
				return;
			}

			// Decode the client IP once. resolveTransportAddress applies the
			// opt-in PROXY-protocol substitution, then resolveClientIp applies
			// the configured proxy header (ADDRESS_HEADER / XFF_DEPTH) - both
			// gated on TRUSTED_PROXIES when set - so rate limiting keys on the
			// real client address, not the proxy address, and an untrusted
			// peer cannot spoof its rate-limit identity.
			const upgradeAddr = resolveTransportAddress(res);
			const directPeerTrusted = isTrustedProxyPeer(upgradeAddr.direct, upgradeAddr.effective);
			const clientIp = resolveClientIp(upgradeAddr.effective, headers, upgradeAddr.direct);

			// Origin validation - reject cross-origin WebSocket connections.
			// Requests without an Origin header are also rejected unless the
			// user supplied an upgrade hook that can authenticate non-browser
			// clients itself. This stands before the limit per address, as at the
			// auth preflight: a page of another site cannot choose its Origin, and
			// its refused attempts must not spend the limit of everybody behind
			// its visitor's address.
			if (!isOriginAllowed(headers['origin'], headers, {
				allowedOrigins,
				hostHeader: host_header,
				protocolHeader: protocol_header,
				portHeader: port_header,
				directPeerTrusted,
				// The ORIGIN env (already parsed + URL-normalized for SSR) is
				// the authoritative same-origin pin when set - the startup
				// guard above counts it as a pin, so the check must compare
				// against it rather than the attacker-controlled Host header.
				pinnedOrigin: origin,
				isTls: is_tls,
				hasUpgradeHook: !!wsModule.upgrade
			})) {
				mUpgradeRejected?.inc({ reason: 'bad_origin' });
				traceUpgradeRejection(req, headers, 'bad_origin', directPeerTrusted);
				if (wsDebug) debugUpgradeRefused(resolveRequestId(headers['x-request-id']) || null, debugClientScope(clientIp), 403, 'bad_origin');
				res.cork(() => {
					res.writeStatus('403 Forbidden');
					res.writeHeader('content-type', 'text/plain');
					res.end('Origin not allowed', true);
				});
				releaseInFlight();
				return;
			}

			// Rate limit upgrade requests per IP using a sliding window (0 =
			// disabled), which stops a client doubling its effective rate by
			// placing requests either side of a fixed-window boundary.
			//
			// This runs the SAME limiter as the auth preflight door rather than an
			// inlined copy of it. The two copies were behaviourally identical when
			// written, which is precisely why keeping both was a bad bet: every
			// later correction - the IPv6 /64 key fold most recently - has to be
			// made twice, and the copy that gets missed is a hole nobody is
			// looking at. The eviction policy, the key bound and the window
			// arithmetic all live in rate-limiter.js now.
			const overRate = UPGRADE_MAX_PER_WINDOW > 0 && upgradeRateLimiter.exceeded(clientIp, now());
			if (overRate || tryAcquireAddress !== null) {
				const key = overRate ? null : tryAcquireAddress(clientIp);
				if (key === null) {
					// Per-IP rate-limit reject. Reported on its own counter, never
					// the over-capacity one, so an attack-driven 429 storm can
					// never escalate the protection posture toward siege.
					if (counters.activePosture !== null) counters.activePosture.recordRateLimitReject();
					mUpgradeRejected?.inc({ reason: 'ip_rate_limit' });
					traceUpgradeRejection(req, headers, 'ip_rate_limit', directPeerTrusted);
					if (wsDebug) debugUpgradeRefused(resolveRequestId(headers['x-request-id']) || null, debugClientScope(clientIp), 429, 'ip_rate_limit');
					res.cork(() => {
						res.writeStatus('429 Too Many Requests');
						res.writeHeader('content-type', 'text/plain');
						res.end('Too many upgrade requests', true);
					});
					// Proxy-collapse advisory: this rejection was keyed on a
					// loopback/private address while no ADDRESS_HEADER is configured,
					// which is the signature of an address-rewriting proxy collapsing
					// every client onto one bucket (so the per-IP cap is really a
					// global one). Warn once, naming the limit that refused - this is
					// the exact "intermittent 429 on /ws under trivial traffic"
					// symptom that is otherwise hard to attribute. A directly
					// internet-facing server sees real public client IPs here and
					// never trips this.
					if (!warnedProxyCollapse && !address_header) {
						const scope = addressScope(clientIp);
						if (scope === 'loopback' || scope === 'private') {
							warnedProxyCollapse = true;
							const limit = overRate ? 'upgradeRateLimit' : 'upgradeAdmission.maxConnectionsPerIp';
							console.warn(
								`[ws] Rejected a WebSocket upgrade (429) keyed on a ${scope} client address ` +
								`(${clientIp}) while ${ENV_PREFIX}ADDRESS_HEADER is unset. If this server runs behind a ` +
								'reverse proxy, load balancer, or docker userland-proxy that rewrites the ' +
								'source address, every client shares one address and the per-IP `' + limit +
								'` becomes a single GLOBAL cap (also true for the ' +
								'plugins/ratelimit per-message limiter, which keys on the same address). ' +
								'Restore real client IPs with one of:\n' +
								`  ${ENV_PREFIX}ADDRESS_HEADER=x-forwarded-for ${ENV_PREFIX}TRUSTED_PROXIES=<proxy-ip> (+ ${ENV_PREFIX}XFF_DEPTH for the trusted-proxy hop count)\n` +
								'  docker `userland-proxy: false` so iptables DNAT preserves the source IP\n' +
								'  websocket.' + limit + ': 0 to disable the per-IP limit if you throttle upstream\n' +
								'  See: https://svti.me/upgrade-ratelimit-proxy'
							);
						}
					}
					releaseInFlight();
					return;
				}
				connectionPermitHeld = key;
			}

			const secKey = /** @type {import('./utils/ws-handshake.js').HandshakeLines} */ (handshake).key;
			const secProtocol = secProtocolRaw;
			const secExtensions = /** @type {Record<string, string>} */ (headers)['sec-websocket-extensions'] || '';
			const upgradeWithConnectionPermit = (userData, carry) => {
				let permitTransferred = false;
				if (connectionPermitHeld) {
					carry.permit = connectionPermitHeld;
					connectionPermitTransferred = true;
					permitTransferred = true;
				}
				const prevCarry = pendingUpgradeCarry;
				pendingUpgradeCarry = carry;
				try {
					noteUpgrading(res);
					res.upgrade(userData, secKey, secProtocol, secExtensions, context);
				} finally {
					const unconsumed = pendingUpgradeCarry === carry;
					pendingUpgradeCarry = prevCarry;
					if (permitTransferred && unconsumed) {
						connectionPermitTransferred = false;
						releaseConnectionPermit();
					}
				}
			};

			// Per-connection requestId stamped at upgrade time. Honours an
			// X-Request-ID upgrade header if present, else generates a fresh
			// UUID. The synchronous upgrade passes it to open without
			// adding temporary fields to the application's user data.
			const wsRequestId = resolveRequestId(headers['x-request-id']) || randomUuid();
			const wsTraceParent = tracingEnabled ? incomingTraceContext(headers, directPeerTrusted) : null;

			// No user upgrade handler - accept synchronously (no microtask yield,
			// no cookie parsing). Inject remoteAddress so plugins/ratelimit can
			// key on the real client IP via ws.getUserData().remoteAddress.
			if (!wsModule.upgrade) {
				// Track aborted so a deferred upgrade does not call res.upgrade()
				// on a connection the client already closed. Only relevant when
				// the per-tick budget pushes the call onto setImmediate.
				let fastPathAborted = false;
				if (ADMISSION_PER_TICK_BUDGET > 0) {
					res.onAborted(() => {
						fastPathAborted = true;
						if (wsDebug) debugUpgradeAborted(wsRequestId, debugClientScope(clientIp), 'deferred');
						releaseInFlight();
					});
				}
				const pacingOutcome = admission.admit((deferred) => {
					if (fastPathAborted) return;
					if (refusesUpgrades()) return rejectForShutdown(headers, wsRequestId, clientIp);
					try {
						const acceptUpgrade = () => {
							const connectionTraceContext = activeTraceContext() ?? wsTraceParent;
							const fastUserData = { remoteAddress: clientIp };
							const carry = {
								requestId: wsRequestId,
								traceContext: connectionTraceContext,
								upgradeDebug: wsDebug ? { scope: debugClientScope(clientIp), deferred } : undefined,
								startedAt,
								requireGrants: false,
								permit: false
							};
							corkUpgrade(res, deferred, () => {
								upgradeWithConnectionPermit(fastUserData, carry);
							});
						};
						if (tracingEnabled) {
							traceOperation('adapter.websocket.upgrade', {
								kind: 'server',
								parent: wsTraceParent,
								attributes: { 'network.protocol.name': 'websocket' }
							}, acceptUpgrade);
						} else {
							acceptUpgrade();
						}
						mUpgradeAdmitted?.inc();
					} finally {
						// Also releases both permits if the native upgrade throws.
						releaseInFlight();
					}
				});
				if (pacingOutcome === null) rejectDeferredOverflow(headers, wsRequestId, clientIp);
				return;
			}

			// - User upgrade handler path (may be async) --
			const url = upgradeQuery ? upgradeUrl + '?' + upgradeQuery : upgradeUrl;

			let aborted = false;
			let responseStarted = false;
			/** @type {'hook' | 'deferred'} */
			let hookStage = 'hook';
			/** @type {{ cancelResponse?: (() => void) | null }} */
			const refusalRead = {};
			res.onAborted(() => {
				aborted = true;
				refusalRead.cancelResponse?.();
				if (wsDebug) debugUpgradeAborted(wsRequestId, debugClientScope(clientIp), hookStage);
				releaseInFlight();
			});

			const cookies = parseCookies(headers['cookie']);

			let timedOut = false;
			let timer;
			if (wsOptions.upgradeTimeout > 0) {
				timer = setTimer(() => {
					timedOut = true;
					refusalRead.cancelResponse?.();
					if (!aborted && !responseStarted) {
						responseStarted = true;
						mUpgradeRejected?.inc({ reason: 'auth_timeout' });
						traceUpgradeRejection(req, headers, 'auth_timeout', directPeerTrusted);
						if (wsDebug) debugUpgradeRefused(wsRequestId, debugClientScope(clientIp), 504, 'auth_timeout');
						res.cork(() => {
							res.writeStatus('504 Gateway Timeout');
							res.writeHeader('content-type', 'text/plain');
							res.end('Upgrade timed out', true);
						});
					}
					releaseInFlight();
				}, wsOptions.upgradeTimeout * 1000);
			}

			// A synchronous throw must take the same path as an async rejection:
			// without the wrap it would escape the upgrade callback before the
			// catch below exists, serving no response and leaking the in-flight
			// slot (releaseInFlight would never run).
			let upgradeHookResult;
			let connectionTraceContext = wsTraceParent;
			const callUpgradeHook = () => {
				connectionTraceContext = activeTraceContext() ?? wsTraceParent;
				// Read live hooks here. An upgrade can arrive before init finishes,
				// and init itself can install the hook.
				return wsModule.upgrade({
					headers,
					cookies,
					url,
					remoteAddress: clientIp,
					requestId: wsRequestId,
					traceContext: connectionTraceContext
				});
			};
			try {
				upgradeHookResult = tracingEnabled
					? traceOperation('adapter.websocket.upgrade', {
						kind: 'server',
						parent: wsTraceParent,
						attributes: { 'network.protocol.name': 'websocket' }
					}, callUpgradeHook)
					: callUpgradeHook();
			} catch (err) {
				upgradeHookResult = Promise.reject(err);
			}
			// uWS credits an upgrade completed while it is parsing a request to
			// the socket it is parsing: the flag is per context, not per socket.
			// A hook settled from inside ANOTHER connection's callback (a shared
			// lookup that request resolved, a second upgrade releasing the first)
			// would hand that parser this socket and leave its cork held across
			// the loop turn, which terminates the process. An answer that arrives
			// within this upgrade's own callback turn completes here as before;
			// any later one waits for the check phase, outside every uWS callback.
			let upgradeTurnOpen = true;
			let answeredInTurn = true;
			Promise.resolve(upgradeHookResult)
				.then((result) => (answeredInTurn = upgradeTurnOpen)
					? result
					: new Promise((resolve) => setImmediateTimer(resolve, result)))
				.then((result) => {
					if (aborted || timedOut || responseStarted) {
						clearTimer(timer);
						discardUpgradeRefusal(result);
						return;
					}
					const refusal = upgradeRefusalResponse(result);
					if (refusal !== null) {
						// The upgrade timeout still covers the body.
						return readUpgradeRefusal(refusal, refusalRead).then((answer) => {
							clearTimer(timer);
							if (aborted || timedOut || responseStarted) return;
							mUpgradeRejected?.inc({ reason: 'auth_rejected' });
							traceUpgradeRejection(req, headers, 'auth_rejected', directPeerTrusted);
							if (wsDebug) debugUpgradeRefused(wsRequestId, debugClientScope(clientIp), answer.status, 'auth_rejected');
							responseStarted = true;
							writeUpgradeRefusal(res, answer);
							releaseInFlight();
						});
					}
					clearTimer(timer);
					// Unpack upgradeResponse() wrapper if present
					let responseHeaders = null;
					let userData = result;
					if (isUpgradeResponse(result)) {
						userData = result.userData;
						responseHeaders = result.headers;
					}
					// Only an object accepts. `false` refuses, and so does the answer of a
					// lookup that found nobody: null, undefined, 0, NaN or ''.
					if (!userData) {
						if (userData !== false) reportEmptyUpgradeAnswer(wsModule.upgrade, userData);
						mUpgradeRejected?.inc({ reason: 'auth_rejected' });
						traceUpgradeRejection(req, headers, 'auth_rejected', directPeerTrusted);
						if (wsDebug) debugUpgradeRefused(wsRequestId, debugClientScope(clientIp), 401, 'auth_rejected');
						responseStarted = true;
						res.cork(() => {
							res.writeStatus('401 Unauthorized');
							res.writeHeader('content-type', 'text/plain');
							res.end('Unauthorized', true);
						});
						releaseInFlight();
						return;
					}
					// Warn once per unique key name about potentially sensitive data in userData.
					// userData is readable by every server-side handler via ws.getUserData().
					if (userData && typeof userData === 'object') {
						for (const key of Object.keys(userData)) {
							if (!warnedUserDataKeys.has(key)) {
								const lower = key.toLowerCase();
								if (SENSITIVE_KEY_PATTERNS.some((s) => lower.includes(s))) {
									warnedUserDataKeys.add(key);
									console.warn(
										'[ws] userData key "' + key + '" may contain sensitive data. ' +
										'userData is accessible to all server-side handlers via ws.getUserData(). ' +
										'Store sensitive data outside userData and reference it by a non-sensitive ID.\n' +
										'  See: https://svti.me/userdata-sensitive'
									);
								}
							}
						}
					}
					const ud = copyUpgradeUserData(userData);
					if (!ud.remoteAddress) ud.remoteAddress = clientIp;
					// Headers actually written to the 101. This is a SNAPSHOT, not the
					// app's object, and the snapshot is what gets validated and what
					// gets written. The object belongs to the app and stays mutable,
					// while admission.admit() below may defer the write to a later
					// macrotask - so validating the live object and writing it later
					// leaves a window in which another connection's upgrade hook can
					// rewrite a shared or module-level headers object between the
					// check and the write, and the poisoned value would go out
					// unvalidated. Validate what will be written; write what was
					// validated.
					const safeHeaders = snapshotUpgradeHeaders(responseHeaders);
					if (safeHeaders) warnSetCookieOnUpgradeOnce(safeHeaders);
					const pacingOutcome = admission.admit((deferred) => {
						// Recheck after possible setImmediate defer: the client
						// may have hung up between admission and execution.
						if (aborted || timedOut || responseStarted) { releaseInFlight(); return; }
						responseStarted = true;
						if (refusesUpgrades()) return rejectForShutdown(headers, wsRequestId, clientIp);
						try {
							corkUpgrade(res, deferred || !answeredInTurn, () => {
								if (safeHeaders) {
									// Write the switching-protocols status line BEFORE any
									// header. uWS emits an implicit "200 OK" on the first
									// writeHeader, and a 200 makes spec-compliant WebSocket
									// clients reject the handshake ("Unexpected server
									// response: 200"). res.upgrade() below tolerates the
									// pre-written 101 and appends Sec-WebSocket-Accept to it.
									res.writeStatus('101 Switching Protocols');
									for (const [hk, hv] of Object.entries(safeHeaders)) {
										if (Array.isArray(hv)) {
											// Index the trusted snapshot; never invoke an
											// app-controlled Symbol.iterator at the wire sink.
											for (let i = 0; i < hv.length; i++) res.writeHeader(hk, hv[i]);
										} else {
											res.writeHeader(hk, hv);
										}
									}
								}
								const carry = {
									requestId: wsRequestId,
									traceContext: connectionTraceContext,
									upgradeDebug: wsDebug ? { scope: debugClientScope(clientIp), deferred } : undefined,
									startedAt,
									requireGrants: !wsOptions.wireSubscribeStated,
									permit: false
								};
								upgradeWithConnectionPermit(ud, carry);
							});
							mUpgradeAdmitted?.inc();
						} finally {
							// The deferred drain catches native throws outside this
							// promise chain, so release locally as well.
							releaseInFlight();
						}
					});
					// This path runs after the native request handle has expired.
					if (pacingOutcome === null) {
						responseStarted = true;
						rejectDeferredOverflow(headers, wsRequestId, clientIp);
					}
					else if (pacingOutcome === false) hookStage = 'deferred';
				})
				.catch((err) => {
					clearTimer(timer);
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.websocket-upgrade',
						event: 'runtime.websocket-upgrade.failed',
						severity: 'error',
						dataClass: 'application',
						message: 'The WebSocket upgrade hook failed.',
						attributes: { requestId: wsRequestId, error: diagnosticError(err) }
					});
					if (!aborted && !timedOut && !responseStarted) {
						responseStarted = true;
						mUpgradeRejected?.inc({ reason: 'hook_error' });
						traceUpgradeRejection(req, headers, 'hook_error', directPeerTrusted);
						if (wsDebug) debugUpgradeRefused(wsRequestId, debugClientScope(clientIp), 500, 'hook_error');
						res.cork(() => {
							res.writeStatus('500 Internal Server Error');
							res.writeHeader('content-type', 'text/plain');
							res.writeHeader('x-request-id', wsRequestId);
							res.end('Internal Server Error', true);
						});
					}
					releaseInFlight();
				});
			// Queued after the reaction above, so a hook that answered
			// synchronously, or with an already settled promise, still finds the
			// turn open.
			microtask(() => { upgradeTurnOpen = false; });
		},

		open: (ws) => {
			const carry = pendingUpgradeCarry;
			pendingUpgradeCarry = null;
			noteUpgraded(ws);
			if (failedOpenConnections.has(ws)) return;
			if (needsConnectionPermit) {
				const permitRestored = admission.attachConnectionPermit(ws, carry?.permit);
				fatal(permitRestored, 'ws.connection-permit-carrier', null);
				if (!permitRestored) return;
			}
			beginOpen(ws);
			let userData;
			let openContext;
			try {
				guardSocket(ws, closeGuardConfig, turnPublishes);
				captureTransportSend(ws);
				userData = ws.getUserData();
				declareConnectionSlots(userData);
				userData[WS_UPGRADE_GRANTS] = carry?.requireGrants === true;
				userData[WS_UPGRADE_STARTED] = carry?.startedAt;
			} catch (err) {
				failOpen(ws, err, undefined);
				return;
			}
			// A platform slot already set on a fresh open is unrecoverable structural
			// corruption: a re-entrant or duplicate open on the same handle. Continuing
			// would overwrite live per-connection state, so escalate to the hard tier.
			fatal(!userData[WS_PLATFORM], 'ws.platform-double-init', null);
			const carriedRequestId = carry !== null
				? carry.requestId
				: (Object.hasOwn(userData, CARRY_REQUEST_ID) ? userData[CARRY_REQUEST_ID] : undefined);
			// Only a uWS that broke synchronous upgrade->open handoff would lose it;
			// say so rather than let the minted id hide it. Outside the setup
			// containment below, so a violation is not reported as a setup failure.
			assert(typeof carriedRequestId === 'string', 'ws.request-id-carry', null);
			try {
				const subscriptions = topicSubscribers.createRegistry();
				userData[WS_SUBSCRIPTIONS] = subscriptions;
				// Keep the upgrade trace on this connection alone.
				const carriedTraceContext = carry !== null
					? (carry.traceContext ?? null)
					: (Object.hasOwn(userData, CARRY_TRACE_CONTEXT) ? (userData[CARRY_TRACE_CONTEXT] ?? null) : null);
				const wsPlatform = Object.create(platform);
				wsPlatform.requestId = typeof carriedRequestId === 'string' ? carriedRequestId : randomUuid();
				if (carriedTraceContext !== null) Object.defineProperty(wsPlatform, 'connectionTraceContext', { value: carriedTraceContext });
				userData[WS_PLATFORM] = wsPlatform;
				const upgradeDebug = wsDebug
					? (carry !== null ? carry.upgradeDebug : (Object.hasOwn(userData, CARRY_UPGRADE_DEBUG) ? userData[CARRY_UPGRADE_DEBUG] : undefined))
					: undefined;
				if (carry === null) {
					if (Object.hasOwn(userData, CARRY_REQUEST_ID)) delete userData[CARRY_REQUEST_ID];
					if (Object.hasOwn(userData, CARRY_TRACE_CONTEXT)) delete userData[CARRY_TRACE_CONTEXT];
					if (wsDebug && Object.hasOwn(userData, CARRY_UPGRADE_DEBUG)) delete userData[CARRY_UPGRADE_DEBUG];
				}
				assert(userData[CARRY_REQUEST_ID] === undefined, 'ws.request-id-leak', null);
				// Server-trusted attribution, resolved exactly once per connection and
				// BEFORE the app open hook, so open/message hooks and every bundled
				// limiter read one settled answer. The platform supplies the request
				// id for a refusal before the session is established. Fail-closed
				// and loud: an invalid id or a throwing resolver refuses the connection,
				// because admitting it unattributed would silently stand down every
				// tenant-scoped limit downstream.
				try {
					installAttribution(wsModule.attribution, userData);
				} catch (err) {
					failOpen(ws, err, wsPlatform.requestId, true);
					return;
				}
				// Stamp a fresh session id and announce it. The client stores it
				// in sessionStorage and presents it back via { type: 'resume' }
				// after a reconnect so the user's resume hook can fill the gap.
				const sessionId = randomUuid();
				userData[WS_SESSION_ID] = sessionId;
				// Per-connection traffic stats are only allocated when the user
				// has a `close` hook to receive them - keeps userData lean for
				// stats-uninterested apps.
				if (closeHookRegistered) {
					userData[WS_STATS] = {
						openedAt: monotonicNow(),
						messagesIn: 0,
						messagesOut: 0,
						bytesIn: 0,
						bytesOut: 0
					};
				}
				if (wsModule.open) openContext = createOpenContext(wsModule, userData[WS_PLATFORM], ws);
				else attestMessageHook(wsModule, ws);
				const welcome = '{"type":"welcome","wireRevision":' + WIRE_REVISION + ',"sessionId":"' + sessionId + '","maxPayloadLength":' + (wsOptions.maxPayloadLength ?? 1048576) + '}';
				if (sendControl(ws, welcome) !== CONTROL_DELIVERED) throw new Error('Welcome frame refused');
				wsConnections.add(ws);
				topicSubscribers.attach(ws, subscriptions);
				if (wsDebug) {
					debugUpgradeAdmitted(wsPlatform.requestId, sessionId, upgradeDebug);
					console.log('[ws] open connections=%d sessionRef=%s', wsConnections.size, privateValueMetadata(sessionId, 'session').ref);
				}
			} catch (err) {
				// Setup has no application-owned memberships yet. Release admission
				// before diagnostics or close, and keep the app close hook paired
				// only with connections whose app open hook could run.
				failOpen(ws, err, userData[WS_PLATFORM]?.requestId ?? carriedRequestId);
				return;
			}
			firstMessage?.schedule(ws, null);
			if (wsModule.open) runOpenHook(wsModule, ws, openContext);
		},

		message: (ws, message, isBinary) => {
			try {
				if (isClosePending(ws) || (failedOpenPendingCloses.size !== 0 && failedOpenPendingCloses.has(ws))) return;
				if (loopHold.holds(ws, message.byteLength)) {
					refuseLoopHold(ws);
					return;
				}
				if (firstMessage?.size) firstMessage.cancel(ws);
				// A message on a connection with no platform slot means open never ran or
				// the slot was clobbered - unrecoverable. One truthiness check (the property
				// read happens regardless), so the hot path is unchanged.
				const ud = ws.getUserData();
				const connPlatform = ud[WS_PLATFORM];
				fatal(connPlatform, 'ws.platform-missing-in-message', null);
				bumpInUserData(ud, message);
				const msgBytes = new Uint8Array(message);
				// Binary clock-sync ping (client->server 0x05, provisional liveness:1):
				// answered immediately as a budgeted control frame outside message
				// admission and flow control. Unnegotiated connections pass 0x05
				// untouched to the application hook; malformed 0x05 on a negotiated
				// connection is silently dropped.
				if (isBinary && msgBytes.byteLength > 0 && msgBytes[0] === WIRE_CLOCK_SYNC_TAG) {
					const ccaps = ud[WS_CAPS];
					if (ccaps !== undefined && ccaps.has(LIVENESS_CAP)) {
						const ping = parseClockSyncPing(msgBytes);
						if (ping !== null) {
							const s = wallEpoch();
							if (typeof s === 'number' && Number.isFinite(s)) {
								sendControl(ws, buildClockSyncPong(ping.c, s), null, true);
							}
						}
						return;
					}
				}
				// Binary ingress (client->server 0x03): a connection that advertised
				// `wire.ingress:1` sends id-addressed binary frames the demux decodes
				// and routes here, ahead of the JSON control block and the app hook.
				// Only an actual 0x03 frame pays the capability lookup; every other
				// binary frame (realtime's outbound-only 0x01/0x02 and the 0x00 binary
				// RPC) reads one leading byte and falls through unchanged.
				if (isBinary && msgBytes[0] === 0x03 /* WIRE_BINARY_TAG, ingress direction */) {
					const icaps = ud[WS_CAPS];
					if (icaps !== undefined && icaps.has(WIRE_INGRESS_CAP)) {
						return runAdmittedMessageWork(messageAdmission, ws, { data: msgBytes, platform: connPlatform, ud }, runIngressApplicationWork, rejectApplicationMessage);
					}
				}
				// Oversized control-shaped frame: a text frame beginning `{"type":`
				// at or above the 8192-byte control ceiling never reaches the
				// control demux below, so it would otherwise fall through to the
				// app hook with msg undefined - a control frame lost with no
				// signal. Reject it explicitly (without parsing the oversized
				// payload) so the client learns its frame overflowed. Data
				// envelopes (`{"topic":`) and application JSON frames whose
				// first key is not `"type"` (such as `{"sync":` or `{"types":`)
				// are not control-shaped and fall through unchanged.
				if (!isBinary && msgBytes.byteLength >= 8192 && isControlFramePrefix(msgBytes)) {
					// Charged and counted like every other control-demux send
					// (welcome, lease-ok, resumed, ingress-ok, subscribe-denied). An
					// error frame is outbound traffic like any other: a close hook's
					// byte accounting must not silently drop it, and a client that
					// provokes refusals is spending the same channel as one that
					// provokes acks.
					sendControl(ws, controlFrameTooLargeFrame(message.byteLength));
					return;
				}
				// Built-in: handle subscribe/unsubscribe from the client store.
				// Control messages are compact JSON text beginning `{"type":`
				// (8 bytes). Only JSON.parse when the prefix matches - skips
				// parsing for non-control application frames.
				// The 8192-byte ceiling is generous enough for subscribe-batch with
				// many topics (N * 256-char names) while keeping the JSON.parse
				// guard against truly large user messages.
				// `msg` is hoisted to outer scope so it can be forwarded to the user
				// handler in the fall-through delegation below. When the prefix
				// matched and JSON.parse produced an object that did NOT match any
				// known control type, the parsed value reaches plugin-layer
				// dispatchers (e.g. svelte-realtime's `onJsonMessage`) directly, so
				// they don't re-run TextDecoder + JSON.parse on every frame.
				/** @type {any} */
				let msg;
				if (!isBinary && msgBytes.byteLength < 8192 && isControlFramePrefix(msgBytes)) {
					/** @type {any} */
					let parsed;
					try {
						parsed = JSON.parse(textDecoder.decode(msgBytes));
					} catch {
						parsed = undefined;
					}
					if (!carriesPreParsedEnvelope(parsed)) {
						// Not the declared envelope (the parse failed, or produced
						// null, a primitive or an array). Forward raw bytes only.
						// The shape question is the shared policy's, not this
						// surface's, because all three surfaces have to answer it
						// the same way and this one used to answer it differently.
						return runAdmittedMessageHook(messageAdmission, getMountedMessageHook(ws), ws, { data: msgBytes, isBinary, msg, platform: connPlatform }, rejectApplicationMessage, true);
					}
					msg = parsed;
					if (msg.type === 'subscribe' && typeof msg.topic === 'string') {
						return (async () => {
							try {
						const ref = hasRef(msg.ref) ? msg.ref : null;
						// A recovery a whole-session resume frame deferred to this topic is taken
						// by this frame, so a refused subscribe leaves nothing behind, except that a
						// refusal asking for a retry hands it back below (returnDeferredRecover). It
						// rides as the `recover` the frame did not carry only when the frame has a
						// ref to hear the answer and no `recover` field.
						const _kept = takeDeferredRecover(ud, msg.topic);
						const _recover = msg.recover !== undefined ? msg.recover : (ref !== null ? _kept : undefined);
						// History asked for with no way to answer: EVERY gate and
						// denial on this path - the topic checks included - is silent
						// without a ref, so a recover subscribe that carries none
						// would install nothing and say nothing whatever refused it,
						// and the client replays its offset into a silent gap.
						// Refused first, before anything can swallow it, with the
						// uncorrelatable-error shape.
						if (deniesRefLessRecover({ hasResumeHook: wsModule.resume, recover: msg.recover, ref })) {
							sendControl(ws, recoverRequiresRefFrame(msg.topic));
							return;
						}
						if (!isValidWireTopic(msg.topic, ALLOW_NON_ASCII_TOPICS)) {
							sendSubscribeDenied(ws, msg.topic, ref, 'INVALID_TOPIC');
							return;
						}
						if (deniesWireSystemTopicSubscribe({ allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE, topic: msg.topic })) {
							sendSubscribeDenied(ws, msg.topic, ref, 'INVALID_TOPIC');
							return;
						}
						const subs = ud[WS_SUBSCRIPTIONS];
						// The subscription slot is assigned a Set once at open and never
						// reassigned; a non-Set here is unrecoverable heap/dispatch corruption.
						// One instanceof guard, identical in cost to the assert it replaces.
						fatal(subs instanceof Set, 'subs.shape', null);
						const isNew = !subs.has(msg.topic);
						if (exceedsSubscriptionCap({ held: !isNew, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
							returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
							sendSubscribeDenied(ws, msg.topic, ref, 'RATE_LIMITED');
							return;
						}
						// Wire-subscribe authorization: a client may (re)subscribe only to a
						// topic the server already authorized for this connection (already in
						// `subs` via a prior `platform.subscribe`). A topic the server never
						// granted is hard-denied here UNLESS the app ships its own subscribe
						// hook, which then decides via `runUserSubscribeGate` below. `isNew`
						// is exactly "not already server-authorized on this connection".
						const hooks = readSubscribeHooks(wsModule);
						let hasUserHook = hasUserSubscribeHook(hooks);
						const topicUngranted = () => deniesWireSubscribePreHook({ armed: wireSubscribeArmed(subscribeAuth.enabled, ud), hasUserHook: hasUserHook && !subscribeAuth.strict, held: subs.has(msg.topic) && !membershipUnconfirmed(ud, msg.topic), topic: msg.topic });
						let refused = topicUngranted();
						// A platform.subscribe that still waits for its hook decides instead.
						const grant = refused ? runningServerGrants(ws, [msg.topic]) : undefined;
						if (grant !== undefined) {
							await grant;
							if (isSettledSubscriptionRegistry(subs) || !wsConnections.has(ws)) return;
							refused = topicUngranted();
						}
						if (refused) {
							sendSubscribeDenied(ws, msg.topic, ref, 'FORBIDDEN');
							noticeUngrantedSubscribe(subscribeAuth.enabled, workerData?.startupNotices);
							return;
						}
						const pendingUd = ud;
						// In-flight authorization is bounded BEFORE it begins: every
						// pending attempt is a live hook invocation (typically a DB or
						// session-store query), and the landed cap above cannot see
						// attempts that never land - repeated frames stack that work
						// whether their topics are distinct or not. Checked after the
						// cheap denials so a capped connection still gets its
						// INVALID_TOPIC / FORBIDDEN answers for frames that cost no
						// hook work.
						if (exceedsPendingSubscribeCap({ pending: pendingSubscribeTotal(pendingUd), max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) {
							returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
							sendSubscribeDenied(ws, msg.topic, ref, 'RATE_LIMITED');
							return;
						}
						// Track the in-flight subscribe: a revocation
						// (platform.unsubscribe) landing during the hook await
						// cannot remove a subscription that does not exist yet,
						// so it tombstones this topic in the connection's
						// pending-subscribe set; the landing below checks the
						// tombstone and discards the grant (revocation TOCTOU).
						const pendingToken = beginPendingSubscribe(pendingUd, msg.topic, subs.has(msg.topic));
						const abortPending = () => { settlePendingSubscribe(pendingUd, msg.topic, pendingToken); };
						const denial = await runUserSubscribeGate(ws, msg.topic, 'wire', hooks);
						if (isSettledSubscriptionRegistry(subs) || !wsConnections.has(ws)) {
							abortPending();
							return;
						}
						if (denial !== null) {
							// The hook denied, but it may have installed tracked membership
							// (a plugin join) before deciding, and a revocation may have
							// tombstoned this attempt mid-await. Settling blindly here left
							// that membership standing: the held branch below defers to a
							// sibling attempt still in flight, so when that sibling's hook
							// denies too, every attempt leaves through this exit and nothing
							// remains to judge the membership.
							if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, subs.has(msg.topic)) === 'deny-unwind') {
								unwindRevokedMembership(ws, msg.topic);
								runUnsubscribeHook(wsModule.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
							}
							returnDeferredRecover(msg.topic, _kept, denial);
							sendSubscribeDenied(ws, msg.topic, ref, denial);
							return;
						}
						// A hook that is gone when its answer arrives no longer decides, so
						// the topic needs a server grant from here on.
						hasUserHook = hasUserHook && hasUserSubscribeHook();
						// Post-await re-check: a concurrent subscribe (single or batch)
						// may have raced through and already added the topic while
						// the user hook awaited. Idempotent ack and skip the
						// logical accounting add to avoid double-counting.
						// NOT when a gap-fill was requested. Live membership arriving during
						// the await - a re-grant, a concurrent subscribe - carries no
						// HISTORY, so acking here left a client that asked to recover from
						// an offset subscribed and believing itself caught up, with the tail
						// between its last-seen seq and now silently missing. Fall through to
						// the recover lane instead; it acks through its own
						// already-subscribed branch once the gap is filled.
						const _wantsRecover = wantsRecover({ hasResumeHook: wsModule.resume, recover: _recover });
						if (subs.has(msg.topic) && deniesWireSubscribeLanding({ armed: wireSubscribeArmed(subscribeAuth.enabled, ud), hasUserHook: hasUserHook && !subscribeAuth.strict, held: subs.has(msg.topic) && heldSubscribeIsAuthorized(pendingUd, msg.topic, pendingToken), topic: msg.topic })) {
							if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, subs.has(msg.topic)) === 'deny-unwind') {
								unwindRevokedMembership(ws, msg.topic);
								runUnsubscribeHook(wsModule.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
							}
							sendSubscribeDenied(ws, msg.topic, ref, 'FORBIDDEN');
							return;
						}
						const heldNow = subs.has(msg.topic);
						if (heldNow && !_wantsRecover) {
							// Held is not enough: the membership may have been installed
							// mid-await by THIS attempt's own hook after a revocation
							// tombstoned it. settleHeldSubscribe reads the provenance -
							// ack a surviving attempt or a fresh post-revoke grant, deny
							// a revoked one, unwinding hook-installed membership when no
							// live authority backs it.
							const heldVerdict = settleHeldSubscribe(pendingUd, msg.topic, pendingToken);
							if (heldVerdict === 'ack') {
								sendSubscribed(ws, msg.topic, ref);
								return;
							}
							if (heldVerdict === 'deny-unwind') {
								unwindRevokedMembership(ws, msg.topic);
								runUnsubscribeHook(wsModule.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
							}
							sendSubscribeDenied(ws, msg.topic, ref, 'FORBIDDEN');
							return;
						}
						// Scoped to a topic the socket does NOT already hold. The recover
						// fall-through above can now reach this line with the topic
						// already a membership, and refusing that would answer
						// RATE_LIMITED to a connection that is not growing at all.
						if (exceedsSubscriptionCap({ held: heldNow, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
							// The hook admitted the topic and may have set up state for it (a
							// plugin join, whose tap can take the last slot), so it is told.
							if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, true) === 'deny-unwind') {
								runUnsubscribeHook(wsModule.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
							}
							returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
							sendSubscribeDenied(ws, msg.topic, ref, 'RATE_LIMITED');
							return;
						}
						// Resume-on-subscribe: when the client attached a recovery offset,
						// gap-fill the missed tail (epoch-checked) through the same resume hook
						// the `resume` frame uses, BEFORE subscribing to live - so the __replay
						// frames precede the first live frame. No-ops when no replay backend is
						// mounted (like `resume`).
						// A recovery barrier spans the resume await: a live-frame buffer for
						// this topic opens BEFORE the hook runs, every fan-out site holds
						// frames in it during the await, and the held frames flush in order
						// once live membership is installed - so a publish landing inside an
						// async resume window (past the backend read, before ws.subscribe) is
						// delivered rather than silently lost. A synchronous in-memory resume
						// never yields, so the buffer stays empty and this is a no-op.
						let _cap = null;
						let _covered;
						let _recoverRevoked = false;
						if (_wantsRecover) {
							// A revocation can land while the authorization hook is parked, and
							// this call serves the topic's REPLAY HISTORY. The tombstone below
							// refuses the subscription, but it runs afterwards - by then the
							// history has gone out. Checked here for the same reason the batch
							// lane is. Under the grant model the current grant set is
							// authoritative (a revoke followed by a re-grant is a topic the
							// connection legitimately holds again); with the gate off the
							// revocation epoch is the only signal there is.
							// MEMBERSHIP FIRST - see the batch lane for why. The epoch is
							// consulted only when the socket does not hold the topic, so a
							// revoke followed by a re-grant inside one await window is served
							// rather than acked-and-silently-dropped.
							_recoverRevoked = recoverIsRevoked({
								held: subs instanceof Set && heldNow && heldLandingWouldAck(pendingUd, msg.topic, pendingToken),
								wireAuthz: wireSubscribeArmed(subscribeAuth.enabled, ud) && (subscribeAuth.strict || !hasUserHook),
								cancelled: isPendingSubscribeCancelled(pendingUd, msg.topic, pendingToken),
								topic: msg.topic
							});
							if (_recoverRevoked) {
								if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, true) === 'deny-unwind') {
									unwindRevokedMembership(ws, msg.topic);
									runUnsubscribeHook(wsModule.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
								}
								sendSubscribeDenied(ws, msg.topic, ref, 'FORBIDDEN');
								return;
							}
						}
						try {
							if (_wantsRecover && !_recoverRevoked) {
								const _rEpochs = Number.isInteger(_recover.epoch) ? { [msg.topic]: _recover.epoch } : undefined;
								_cap = beginResumeCapture([msg.topic], ws);
								try {
									_covered = await wsModule.resume(ws, { sessionId: pendingUd[WS_SESSION_ID], lastSeenSeqs: { [msg.topic]: _recover.offset }, lastSeenEpochs: _rEpochs, platform: pendingUd[WS_PLATFORM] });
								} catch (err) { _cap.failed = true; reportRecoverHookError(err); }
								if (isSettledSubscriptionRegistry(subs) || !wsConnections.has(ws)) {
									abortPending();
									return;
								}
								hasUserHook = hasUserHook && hasUserSubscribeHook();
								// Re-check after the await: a concurrent subscribe may have added
								// it. The buffer then holds only the frames from before that.
								if (subs.has(msg.topic) && deniesWireSubscribeLanding({ armed: wireSubscribeArmed(subscribeAuth.enabled, ud), hasUserHook: hasUserHook && !subscribeAuth.strict, held: subs.has(msg.topic) && heldSubscribeIsAuthorized(pendingUd, msg.topic, pendingToken), topic: msg.topic })) {
									if (settleDeniedSubscribe(pendingUd, msg.topic, pendingToken, subs.has(msg.topic)) === 'deny-unwind') {
										unwindRevokedMembership(ws, msg.topic);
										runUnsubscribeHook(wsModule.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
									}
									sendSubscribeDenied(ws, msg.topic, ref, 'FORBIDDEN');
									return;
								}
								if (subs.has(msg.topic)) {
									const heldVerdictR = settleHeldSubscribe(pendingUd, msg.topic, pendingToken);
									if (heldVerdictR === 'ack') {
										if (flushResumeTopic(_cap, msg.topic, coveredSeqFor(_covered, msg.topic))) return;
										sendSubscribed(ws, msg.topic, ref);
										return;
									}
									// Revoked mid-await; the replay went out, but a grant
									// installed by the revoked attempt's own hook must not stand.
									if (heldVerdictR === 'deny-unwind') {
										unwindRevokedMembership(ws, msg.topic);
										runUnsubscribeHook(wsModule.unsubscribe, ws, msg.topic, { platform: pendingUd[WS_PLATFORM] });
									}
									sendSubscribeDenied(ws, msg.topic, ref, 'FORBIDDEN');
									return;
								}
							}
							// Revocation tombstone: a platform.unsubscribe that landed
							// during the gate / resume awaits cancelled this pending
							// subscribe - discard the grant instead of subscribing, and
							// answer the client's ref'd frame with a denial (not the ack)
							// so its awaited subscribe resolves truthfully.
							// Gate re-check BEFORE the grant is marked: stamping this attempt as
							// post-revocation authority and then refusing the install left a
							// revoked sibling's landing reading that mark as current. The batch
							// and dev lanes already check first; this makes the single lane agree.
							if (isClosePending(ws) || isSettledSubscriptionRegistry(subs) || !wsConnections.has(ws)) {
								abortPending();
								return;
							}
							const allowed = !deniesWireSubscribeLanding({ armed: wireSubscribeArmed(subscribeAuth.enabled, ud), hasUserHook: hasUserHook && !subscribeAuth.strict, held: _wantsRecover ? subs.has(msg.topic) : heldNow, topic: msg.topic });
							if (!landPendingSubscribe(ws, pendingUd, msg.topic, pendingToken, allowed)) {
								sendSubscribeDenied(ws, msg.topic, ref, 'FORBIDDEN');
								return;
							}
							try { subscribeRecorded(ws, subs, msg.topic); }
							catch { counters.closedWsAborts++; return; }
							addWireSubscription(subs, msg.topic, ref, subscribeAuth.strict);
							// Live membership is installed: flush any frames held during the resume
							// window to this connection, in order, skipping what the resume already
							// covered, before the ack.
							// A flush that could not tell the client its window is incomplete
							// closes the connection, and uWS runs the close handler inside that
							// call - so everything below is bookkeeping for a connection that is
							// already gone. The cohort join would take a shared wire-id reference
							// and hand it straight back when its announce throws, and the ack
							// would charge a closed-socket abort for a client that is not waiting
							// for one. Both are individually guarded, so this is not a crash;
							// stopping here is simply the honest answer, and it keeps the
							// closed-socket counter reading real closes rather than our own.
							if (_cap && flushResumeTopic(_cap, msg.topic, coveredSeqFor(_covered, msg.topic))) return;
							if (isClosePending(ws) || isSettledSubscriptionRegistry(subs)) return;
						} finally {
							if (_cap) discardResumeCapture(_cap);
						}
						// A topic already promoted to shared fan-out (or matching a registered
						// shared-topic prefix) cohorts this new joiner into the right cohort
						// (announcing the server-wide id now) so the next cohort-split publish
						// reaches it without scanning live connections. No-op for an ordinary topic.
						if ((sharedTopics.size > 0 || sharedTopicPrefixes.length > 0) && !isClosePending(ws) && !isSettledSubscriptionRegistry(subs) && subs.has(msg.topic)) {
							const sharedEntry = resolveSharedTopicOnSubscribe(msg.topic);
							if (sharedEntry !== undefined) joinSharedCohort(ws, pendingUd, msg.topic, sharedEntry);
						}
						if (wsDebug) console.log(formatDiagnostic({
							source: 'svelte-adapter-uws',
							component: 'runtime.subscription',
							event: 'runtime.subscription.accepted',
							severity: 'debug',
							message: 'A client topic subscription was installed.',
							attributes: { topicRef: privateValueMetadata(msg.topic, 'topic').ref }
						}));
						sendSubscribed(ws, msg.topic, ref);
							} catch (error) {
								containMessageWorkFailure(ws, error);
							}
						})();
					}
					if ((msg.type === 'unsubscribe' && typeof msg.topic === 'string') ||
						(msg.type === 'unsubscribe-batch' && Array.isArray(msg.topics))) {
						const isBatch = msg.type === 'unsubscribe-batch';
						const topics = isBatch ? msg.topics : null;
						const limit = isBatch ? Math.min(topics.length, 256) : 1;
						const udSubs = ud[WS_SUBSCRIPTIONS];
						assert(udSubs instanceof Set, 'subs.shape-unsubscribe', null);
						/** @type {number[] | null} */
						let retiredIds = null;
						for (let i = 0; i < limit; i++) {
							if (isBatch && (isClosePending(ws) || isSettledSubscriptionRegistry(udSubs))) break;
							const topic = isBatch ? topics[i] : msg.topic;
							if (typeof topic !== 'string') continue;
							// A client unsubscribing while its OWN subscribe for the same topic is
							// still parked in an async authorization hook is the same TOCTOU
							// platform.unsubscribe has: the membership does not exist yet, so
							// removing it is a no-op and the parked subscribe installs it after the
							// app's unsubscribe hook has already run. Tombstone it so the landing
							// discards the grant.
							// A reader leaving the page does not take the connection out of a group
							// that server code joined.
							if (joinedByServer(ud, topic)) continue;
							tombstonePendingSubscribe(ud, topic);
							// The observer taps are authority derived from the base topic. A
							// client-driven revocation must release them just like
							// platform.unsubscribe does; otherwise leaving `room` removes the
							// base membership while `__cursor:room` / `__presence:room` keeps
							// delivering private fan-out (and cursor keeps accepting writes).
							releaseDerivedSubscriptions(ws, topic, true);
							let left;
							try { left = leaveAsPage(ws, udSubs, topic); }
							catch (error) {
								if (!isBatch) throw error;
								counters.closedWsAborts++;
								break;
							}
							// Read and write are granted together and are dropped together,
							// on this path as on platform.unsubscribe and the plugin evict
							// primitive. The client-driven `game` lane carries no topic, so
							// a binding left behind here keeps publishing into a room the
							// sender just left.
							if (ud[WS_PUBLISH_GRANT] === topic) ud[WS_PUBLISH_GRANT] = undefined;
							// Drop the cohort memberships + release the shared wire-id ref for a
							// shared topic, so an unsubscribed client stops receiving its
							// cohort-split publishes. No-op for an ordinary topic.
							const sharedEntry = left ? sharedTopics.get(topic) : undefined;
							if (sharedEntry !== undefined) {
								const retired = leaveSharedCohort(ws, ud, topic, sharedEntry, true);
								if (retired !== undefined) (retiredIds ??= []).push(retired);
							}
							if (wsDebug) console.log(formatDiagnostic({
								source: 'svelte-adapter-uws',
								component: 'runtime.subscription',
								event: 'runtime.subscription.removed',
								severity: 'debug',
								message: 'A client topic subscription was removed.',
								attributes: { topicRef: privateValueMetadata(topic, 'topic').ref }
							}));
							runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: connPlatform });
						}
						const evicted = evictUnsubscribedTopicWireIds(ud, WS_TOPIC_IDS, WS_SUBSCRIPTIONS);
						if (evicted.length > 0) {
							if (retiredIds === null) retiredIds = evicted;
							else for (let i = 0; i < evicted.length; i++) retiredIds.push(evicted[i]);
						}
						if (retiredIds !== null && retiredIds.length > 0 && !isClosePending(ws) && !isSettledSubscriptionRegistry(udSubs) && ud[WS_CAPS]?.has(WIRE_ID_BATCH_CAP)) {
							sendWireRetirement(ws, retiredIds, sendControl);
						}
						return;
					}
					if (msg.type === 'subscribe-batch' && Array.isArray(msg.topics)) {
						return (async () => {
							try {
						// Sent by the client store on reconnect to resubscribe all topics
						// in a single message instead of N individual subscribe messages.
						// Cap at 256 topics. Topics past the cap are denied LOUDLY
						// (BATCH_OVERFLOW), never silently dropped: without the denial a
						// client that overflowed the cap would wait forever on acks that
						// never come, with no signal which topics were never subscribed.
						const topics = msg.topics.slice(0, 256);
						const ref = hasRef(msg.ref) ? msg.ref : null;
						const userData = ud;
						assert(userData[WS_SUBSCRIPTIONS] instanceof Set, 'subs.shape-batch', null);
						// Every topic this frame names takes what a resume frame deferred to it,
						// handed back only by a refusal asking for a retry; see the single lane.
						const _keptAll = takeDeferredRecovers(userData, msg.topics);
						// Refusals whose hand-back waits for the end of the frame.
						/** @type {Array<[string, unknown]>} */
						const _handBack = [];
						// One ref covers the whole batch, so a missing one orphans
						// every history request the frame's recover map names -
						// refused whole, before any entry is inspected, like the
						// batch's other contract refusals.
						if (deniesRefLessRecoverBatch({ hasResumeHook: wsModule.resume, recover: msg.recover, ref })) {
							sendControl(ws, recoverRequiresRefFrame(null));
							return;
						}
						for (let i = 256; i < msg.topics.length; i++) {
							if (typeof msg.topics[i] === 'string') {
								if (_keptAll !== null) { if (msg.topics.indexOf(msg.topics[i]) < 256) _handBack.push([msg.topics[i], 'BATCH_OVERFLOW']); else returnDeferredRecover(msg.topics[i], _keptAll.get(msg.topics[i]), 'BATCH_OVERFLOW'); }
								if (sendSubscribeDenied(ws, msg.topics[i], ref, 'BATCH_OVERFLOW') === CONTROL_GONE) return;
							}
						}

						// Pass 1: validate topics. INVALID_TOPIC denials emit immediately;
						// the batch hook (if any) only sees validated topics.
						const valid = [];
						for (const topic of topics) {
							if (!isValidWireTopic(topic, ALLOW_NON_ASCII_TOPICS)) {
								if (sendSubscribeDenied(ws, typeof topic === 'string' ? topic : '', ref, 'INVALID_TOPIC') === CONTROL_GONE) return;
								continue;
							}
							if (deniesWireSystemTopicSubscribe({ allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE, topic })) {
								if (sendSubscribeDenied(ws, topic, ref, 'INVALID_TOPIC') === CONTROL_GONE) return;
								continue;
							}
							valid.push(topic);
						}

						// Wire-subscribe authorization (batch): when on and no app hook is
						// exported, every valid topic the server has NOT already authorized
						// for this connection is denied FORBIDDEN before the hook pass. With
						// an app hook present, authorization is deferred to it (below), same
						// as the single-subscribe path. `authzDenied` short-circuits the
						// hook calls for the pre-denied topics.
						// Hoisted once per frame rather than read per topic, so every topic
						// in one frame is judged against one reading of the app's hooks, and
						// checked again after each await as on the single path.
						// NOT hoisted: the ARM flag. `subscribeAuth.enabled` is
						// runtime-mutable and is read fresh at each decision below.
						const hooks = readSubscribeHooks(wsModule);
						let _hasUserHook = hasUserSubscribeHook(hooks);
						const _wireAuthz = wireSubscribeArmed(subscribeAuth.enabled, ud) && (subscribeAuth.strict || !_hasUserHook);
						const ungranted = (/** @type {string} */ t) => deniesWireSubscribePreHook({ armed: wireSubscribeArmed(subscribeAuth.enabled, ud), hasUserHook: _hasUserHook && !subscribeAuth.strict, held: userData[WS_SUBSCRIPTIONS].has(t) && !membershipUnconfirmed(userData, t), topic: t });
						const authzDenied = _wireAuthz ? valid.map(ungranted) : null;
						const grants = authzDenied !== null ? runningServerGrants(ws, valid, authzDenied) : undefined;
						if (authzDenied !== null && grants !== undefined) {
							await grants;
							if (isSettledSubscriptionRegistry(userData[WS_SUBSCRIPTIONS]) || !wsConnections.has(ws)) return;
							for (let i = 0; i < valid.length; i++) authzDenied[i] = ungranted(valid[i]);
						}

						// In-flight authorization capacity: topics beyond the connection's
						// pending-attempt budget take no further part in the frame - they
						// never enrol, never reach a hook, and never appear in the landing
						// loop. The budget counts what is in flight NOW plus what this frame
						// admits ahead of them, so one oversized frame cannot vault it, and
						// truncating `valid` in place keeps every downstream pass over this
						// frame index-aligned.
						//
						// A topic the grant gate already refused is answered FORBIDDEN even
						// here, because that verdict is about the topic and costs no hook
						// work, while RATE_LIMITED says "ask again". The client retries
						// RATE_LIMITED and only RATE_LIMITED, so handing it that reason for
						// a topic it will never be allowed would arm an endless retry - the
						// same reason the single lane answers its cheap denials first.
						{
							const _headroom = MAX_PENDING_SUBSCRIBES_PER_CONNECTION - pendingSubscribeTotal(userData);
							if (_headroom < valid.length) {
								for (let i = Math.max(_headroom, 0); i < valid.length; i++) {
									if (_keptAll !== null) { if (valid.indexOf(valid[i]) < Math.max(_headroom, 0)) _handBack.push([valid[i], authzDenied?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED']); else returnDeferredRecover(valid[i], _keptAll.get(valid[i]), authzDenied?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED'); }
									if (sendSubscribeDenied(ws, valid[i], ref, authzDenied?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED') === CONTROL_GONE) return;
								}
								valid.length = Math.max(_headroom, 0);
							}
						}

						// Pass 2: gather denial decisions. If a batch hook is exported,
						// call it once (typically backed by a single DB auth query) and
						// use its decisions. Otherwise fall back to the per-topic
						// `subscribe` hook for parity with single-subscribe behaviour.
						// Both paths are awaited so async hooks (the idiomatic style for
						// hooks that touch a session store or DB) gate correctly.
						// Track every topic in this batch as in-flight, exactly as the
						// single-subscribe path does: platform.unsubscribe cannot remove a
						// membership that does not exist yet, so it tombstones the topic and
						// the landing below discards the grant. Without it a revocation
						// arriving during the hook await is lost for batch frames, and once
						// only the single path tracked, a client with the same topic in
						// flight on BOTH made platform.unsubscribe answer `true` while this
						// path installed the membership anyway.
						const batchUd = userData;
						const batchTokens = valid.map((t) => beginPendingSubscribe(batchUd, t, batchUd[WS_SUBSCRIPTIONS].has(t)));
						const abortBatchPending = (start = 0) => {
							for (let j = start; j < valid.length; j++) settlePendingSubscribe(batchUd, valid[j], batchTokens[j], false);
						};
						// A topic the grant gate already denied must not reach the hook at
						// all. The single-subscribe path denies before its hook runs; this
						// path used to compute `authzDenied` and then call the hooks over
						// every valid topic anyway, consulting the decision only at the
						// landing. Hooks are not pure - a plugin's subscribe hook joins a
						// roster and establishes its observer tap - so for a denied topic
						// those side effects had already happened by the time the client
						// was told FORBIDDEN: the caller was added to a private topic's
						// roster, broadcast to its real members, handed the full roster,
						// and left holding a live tap. The single-frame asymmetry between
						// the two paths was the whole bug.
						const prefixGateResults = hasAnyPrefixSubscribeGate()
							? await Promise.all(valid.map((t, i) =>
								(authzDenied !== null && authzDenied[i])
									? { denial: null, topic: t }
									: runPrefixSubscribeGate(ws, t, 'wire-batch', reportSubscribeHookError, ALLOW_NON_ASCII_TOPICS)))
							: null;
						if (prefixGateResults !== null && (isSettledSubscriptionRegistry(batchUd[WS_SUBSCRIPTIONS]) || !wsConnections.has(ws) || isSubscriptionSettled(ws))) {
							abortBatchPending();
							return;
						}
						// Never hand the hook the landing queue itself. Hooks receive
						// ordinary mutable arrays; an in-place filter/sort must not
						// remove or reorder topics after their pending tokens have
						// already been enrolled, otherwise refs go unanswered and the
						// pending entries never settle.
						const hookTopics = [];
						const hookWireTopics = prefixGateResults === null ? undefined : [];
						for (let i = 0; i < valid.length; i++) {
							if (authzDenied !== null && authzDenied[i]) continue;
							if (prefixGateResults !== null) {
								if (prefixGateResults[i].denial !== null) continue;
								hookTopics.push(prefixGateResults[i].topic);
								hookWireTopics?.push(valid[i]);
							} else {
								hookTopics.push(valid[i]);
							}
						}
						const batchDenials = hookTopics.length > 0
							? await runSubscribeBatchHook(wsModule, hooks, ws, hookTopics, hookWireTopics)
							: null;
						if (hookTopics.length > 0 && (isSettledSubscriptionRegistry(batchUd[WS_SUBSCRIPTIONS]) || !wsConnections.has(ws))) {
							abortBatchPending();
							return;
						}
						// When falling back to per-topic, run the hooks in parallel so
						// a slow async hook on N topics is one round-trip not N.
						const perTopicDenials = batchDenials === null && hooks.subscribe
							? await Promise.all(valid.map((t, i) =>
								(authzDenied !== null && authzDenied[i]) || (prefixGateResults !== null && prefixGateResults[i].denial !== null)
									? null
									: runSubscribeHook(wsModule, hooks, ws, prefixGateResults !== null ? prefixGateResults[i].topic : t, t)))
							: null;
						if (isSettledSubscriptionRegistry(batchUd[WS_SUBSCRIPTIONS]) || !wsConnections.has(ws)) {
							abortBatchPending();
							return;
						}
						_hasUserHook = _hasUserHook && hasUserSubscribeHook();

						// Resume-on-subscribe (batch): gap-fill every recover-tagged topic that
						// passed the auth gate in one resume-hook call, before the subscribe loop
						// (so __replay frames precede the first live frame for each recovered topic).
						let _recoverSeqs = null;
						let _recoverEpochs = null;
						let _capDenied = null;
						// Recovery barrier for the batch cutover: one live-frame buffer per
						// recovered topic, opened before the shared resume await and flushed
						// per topic after that topic subscribes (see the single-subscribe
						// path). Empty behind a synchronous resume.
						let _batchCap = null;
						let _batchCovered;
						const _explicitRecover = msg.recover && typeof msg.recover === 'object' ? msg.recover : null;
						const _kept = _explicitRecover === null && msg.recover === undefined && ref !== null ? _keptAll : null;
						if (_explicitRecover !== null || _kept !== null) {
							/** @type {Set<string> | null} */
							let _plannedNew = null;
							for (let i = 0; i < valid.length; i++) {
								const _t = valid[i];
								// This lane sits BETWEEN the hook awaits and the landing, so
								// neither the landing's re-check nor its tombstone covers it -
								// and it is the largest client-named lane there is, handing the
								// app's resume hook a topic's replay history rather than a
								// roster. It therefore re-reads the CURRENT grant set and the
								// revocation instead of trusting the `authzDenied` snapshot
								// taken before the awaits: a revocation that landed while a
								// hook was parked would otherwise still get the history
								// flushed, and the landing would deny the subscription only
								// afterwards - refusing the membership having already served
								// the messages.
								//
								// Under the grant model the CURRENT grant set is the
								// authority, and the revocation epoch is deliberately NOT
								// consulted as well: the epoch only ever rises, so a revoke
								// followed by a re-grant inside the same await window could
								// never clear it, and the gap-fill was refused forever while
								// the landing below acked the subscription - a positive ack
								// and a silently dropped replay. With the gate off there is
								// no grant set to read, so there the epoch is the only signal.
								// MEMBERSHIP FIRST, in every configuration. Reading the epoch
								// only when the socket does NOT hold the topic is what makes a
								// re-grant visible: a re-grant is what puts the topic
								// back in the registry. Check the same membership in
								// open, application-authorized and grant-based configurations.
								const _batchSubs = userData[WS_SUBSCRIPTIONS];
								const _batchHeld = _batchSubs instanceof Set && _batchSubs.has(_t);
								const _revoked = recoverIsRevoked({
									held: _batchHeld && heldLandingWouldAck(batchUd, _t, batchTokens[i]) && (!wireSubscribeArmed(subscribeAuth.enabled, ud) || (_hasUserHook && !subscribeAuth.strict) || heldSubscribeIsAuthorized(batchUd, _t, batchTokens[i])),
									// Read FRESH, not from the pre-await `_wireAuthz` snapshot.
									// `subscribeAuth.enabled` is runtime-mutable via
									// platform.authorizeWireSubscribe() and latches false->true, so a
									// gate armed while this batch was parked in its hook left the
									// snapshot reading "off" - and this call serves REPLAY HISTORY.
									// The landing 40 lines below already reads it fresh, so the stale
									// snapshot disclosed a topic's history and then denied the
									// subscription in the same frame.
									// BOTH halves must read the way the LANDING reads them, or the two
									// sites disagree inside one frame - which is how the first version
									// of this repair still served history and then denied. `armed` is
									// fresh at both; `hasUserHook` is one value for the whole frame at
									// both, because an app hook appearing or vanishing mid-await must
									// not split one batch across two authorization models.
									wireAuthz: wireSubscribeArmed(subscribeAuth.enabled, ud) && (subscribeAuth.strict || !_hasUserHook),
									cancelled: isPendingSubscribeCancelled(batchUd, _t, batchTokens[i]),
									topic: _t
								});
								// The pre-hook decision comes FIRST, as it did before this lane was
								// rewritten. A topic denied there is filtered out of `hookTopics`, so
								// `batchDenials[_t]` is undefined for it and nothing downstream would
								// catch it: dropping this clause let a pre-denied topic reach the
								// resume hook and have its history served, before the landing denied
								// the subscription it never got.
								const _hookTopic = prefixGateResults !== null ? prefixGateResults[i].topic : _t;
								const _denial = (authzDenied !== null && authzDenied[i] ? 'FORBIDDEN' : null)
									?? (prefixGateResults !== null ? prefixGateResults[i].denial : null)
									?? (_revoked ? 'FORBIDDEN' : null)
									?? (batchDenials !== null ? (batchDenials[_hookTopic] ?? null) : (perTopicDenials !== null ? perTopicDenials[i] : null));
								if (_denial !== null) continue;
								const _alreadyPlanned = !_batchHeld && _plannedNew !== null && _plannedNew.has(_t);
								if (!_alreadyPlanned) {
									if (exceedsSubscriptionCap({ held: _batchHeld, size: _batchSubs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION, adding: _plannedNew !== null ? _plannedNew.size : 0 })) {
										if (_capDenied === null) _capDenied = Object.create(null);
										_capDenied[_t] = 'RATE_LIMITED';
										continue;
									}
									if (!_batchHeld) {
										if (_plannedNew === null) _plannedNew = new Set();
										_plannedNew.add(_t);
									}
								}
								const _rec = _explicitRecover !== null ? _explicitRecover[_t] : _kept.get(_t);
								if (wantsRecover({ hasResumeHook: wsModule.resume, recover: _rec })) {
									if (_recoverSeqs === null) _recoverSeqs = {};
									_recoverSeqs[_t] = _rec.offset;
									if (Number.isInteger(_rec.epoch)) { if (_recoverEpochs === null) _recoverEpochs = {}; _recoverEpochs[_t] = _rec.epoch; }
								}
							}
						}
						let subscribed = 0;
						try {
							if (_recoverSeqs !== null && wsModule.resume) {
								_batchCap = beginResumeCapture(Object.keys(_recoverSeqs), ws);
								try {
									_batchCovered = await wsModule.resume(ws, { sessionId: userData[WS_SESSION_ID], lastSeenSeqs: _recoverSeqs, lastSeenEpochs: _recoverEpochs || undefined, platform: userData[WS_PLATFORM] });
								} catch (err) { _batchCap.failed = true; reportRecoverHookError(err); }
								// Honor only a per-topic map: a bare number would apply one floor to
								// every topic and could skip a lagging one.
								if (typeof _batchCovered !== 'object') _batchCovered = undefined;
								if (isSettledSubscriptionRegistry(batchUd[WS_SUBSCRIPTIONS]) || !wsConnections.has(ws)) {
									abortBatchPending();
									return;
								}
								_hasUserHook = _hasUserHook && hasUserSubscribeHook();
							}
							// One scope for every topic's resume flush in this batch.
							const fanout = deliveryAuthorization.begin();
							try {
								let controlGone = false;
								const canBatchWireIds = Boolean(userData[WS_CAPS]?.has(WIRE_ID_BATCH_CAP));
								/** @type {Array<{ topic: string, entry: any }> | null} */
								let pendingCohortJoins = null;
								/** @type {string[] | null} */
								let deferredSubscribedAcks = null;
								const deferAcksForWireBatch = canBatchWireIds && _batchCap === null;
								for (let i = 0; i < valid.length; i++) {
									const topic = valid[i];
									const subs = userData[WS_SUBSCRIPTIONS];
									if (isSettledSubscriptionRegistry(subs) || !wsConnections.has(ws)) {
										abortBatchPending(i);
										break;
									}
									// The server-grant gate is re-evaluated HERE, against the current
									// grant set, rather than trusting the `authzDenied` reading taken
									// before the awaits. The tombstone below only fires for revocation
									// paths that bump the epoch, so a revocation that merely drops the
									// membership would otherwise let a decision made before the await
									// install a grant the server no longer authorizes. Under the pure
									// grant model this can only deny a topic whose grant disappeared
									// mid-await: an unauthorized one is already false here and reaches
									// the same denial, and an authorized one takes the idempotent-ack
									// branch below.
									// Read once and handed to both decisions below. Nothing between
									// here and the subscribe mutates `subs` for this topic, and the
									// inline spelling this replaces asked the same Set twice.
									const held = subs.has(topic);
									const hookTopic = prefixGateResults !== null ? prefixGateResults[i].topic : topic;
									const denial = (authzDenied?.[i] ? 'FORBIDDEN' : null)
										?? (prefixGateResults !== null ? prefixGateResults[i].denial : null)
										?? (batchDenials !== null
											? (batchDenials[hookTopic] ?? null)
											: (perTopicDenials !== null ? perTopicDenials[i] : null))
										?? (deniesWireSubscribeLanding({ armed: wireSubscribeArmed(subscribeAuth.enabled, ud), hasUserHook: _hasUserHook && !subscribeAuth.strict, held: held && heldSubscribeIsAuthorized(batchUd, topic, batchTokens[i]), topic }) ? 'FORBIDDEN' : null)
										?? (_recoverSeqs !== null && _capDenied !== null ? (_capDenied[topic] ?? null) : null);
									if (denial !== null) {
										if (authzDenied?.[i]) noticeUngrantedSubscribe(subscribeAuth.enabled, workerData?.startupNotices);
										// The hook denied, but it may have installed tracked membership
										// (a plugin join) before deciding, and a revocation may have tombstoned
										// this attempt mid-await. Settling blindly here left that membership
										// standing: the held branch below defers to a sibling attempt still in
										// flight, so when that sibling's hook denies too, every attempt leaves
										// through this exit and nothing remains to judge the membership.
										// Refused for capacity after the hook admitted it: no membership,
										// but state the hook may have set up.
										const capped = !held && _capDenied !== null && _capDenied[topic] === denial;
										if (settleDeniedSubscribe(batchUd, topic, batchTokens[i], held || capped) === 'deny-unwind') {
											unwindRevokedMembership(ws, topic);
											runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: batchUd[WS_PLATFORM] });
										}
										if (_keptAll !== null) _handBack.push([topic, denial]);
										if (!controlGone && sendSubscribeDenied(ws, topic, ref, denial) === CONTROL_GONE) controlGone = true;
										continue;
									}
									// Post-await re-check: idempotent ack on race with another
									// concurrent subscribe.
									if (held) {
										// Same provenance read as the single lane: a revoked
										// attempt whose own hook installed the membership must
										// not ack it.
										const heldVerdict = settleHeldSubscribe(batchUd, topic, batchTokens[i]);
										if (heldVerdict === 'ack') {
											if (_batchCap && !controlGone && flushResumeTopic(_batchCap, topic, coveredSeqFor(_batchCovered, topic))) {
												abortBatchPending(i + 1);
												break;
											}
											if (!controlGone && sendSubscribed(ws, topic, ref) === CONTROL_GONE) controlGone = true;
											continue;
										}
										if (heldVerdict === 'deny-unwind') {
											unwindRevokedMembership(ws, topic);
											runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: batchUd[WS_PLATFORM] });
										}
										if (!controlGone && sendSubscribeDenied(ws, topic, ref, 'FORBIDDEN') === CONTROL_GONE) controlGone = true;
										continue;
									}
									if (controlGone || isClosePending(ws)) {
										settlePendingSubscribe(batchUd, topic, batchTokens[i]);
										continue;
									}
									if (exceedsSubscriptionCap({ held, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
										if (settleDeniedSubscribe(batchUd, topic, batchTokens[i], true) === 'deny-unwind') {
											runUnsubscribeHook(wsModule.unsubscribe, ws, topic, { platform: batchUd[WS_PLATFORM] });
										}
										if (_keptAll !== null) _handBack.push([topic, 'RATE_LIMITED']);
										if (!controlGone && sendSubscribeDenied(ws, topic, ref, 'RATE_LIMITED') === CONTROL_GONE) controlGone = true;
										continue;
									}
									// Revocation tombstone: a platform.unsubscribe that landed during
									// the hook or resume awaits cancelled this topic - discard the
									// grant and answer the client truthfully rather than acking it.
									if (!landPendingSubscribe(ws, batchUd, topic, batchTokens[i])) {
										if (!controlGone && sendSubscribeDenied(ws, topic, ref, 'FORBIDDEN') === CONTROL_GONE) controlGone = true;
										continue;
									}
									try { subscribeRecorded(ws, subs, topic); }
									catch { counters.closedWsAborts++; controlGone = true; continue; }
									addWireSubscription(subs, topic, ref, subscribeAuth.strict);
									subscribed++;
									// Flush frames held for this topic during the resume window, in
									// order, before it starts receiving live frames.
									if (_batchCap) {
										// A close here ends the connection, so the topics after this one
										// have nobody to ack and nothing to flush to. Stop the loop; the
										// sweep below still closes their buffers, and it reads no socket.
										if (flushResumeTopic(_batchCap, topic, coveredSeqFor(_batchCovered, topic))) {
											abortBatchPending(i + 1);
											break;
										}
									}
									if (isClosePending(ws) || isSettledSubscriptionRegistry(subs) || !wsConnections.has(ws)) {
										abortBatchPending(i + 1);
										break;
									}
									if (subs.has(topic)) {
										const sharedEntry = resolveSharedTopicOnSubscribe(topic);
										if (sharedEntry !== undefined) {
											if (canBatchWireIds) {
												(pendingCohortJoins ??= []).push({ topic, entry: sharedEntry });
											} else {
												joinSharedCohort(ws, userData, topic, sharedEntry);
											}
										}
									}
									if (deferAcksForWireBatch) {
										(deferredSubscribedAcks ??= []).push(topic);
									} else if (!controlGone && sendSubscribed(ws, topic, ref) === CONTROL_GONE) {
										controlGone = true;
									}
								}
								if (pendingCohortJoins !== null && !controlGone && !isClosePending(ws) && !isSettledSubscriptionRegistry(userData[WS_SUBSCRIPTIONS]) && wsConnections.has(ws)) {
									joinSharedCohortsBatch(ws, userData, pendingCohortJoins);
								}
								if (deferredSubscribedAcks !== null && !controlGone) {
									if (sendSubscribedBatch(ws, deferredSubscribedAcks, ref) === CONTROL_GONE) controlGone = true;
								}
							} finally {
								deliveryAuthorization.finish(fanout);
							}
						} finally {
							// Close any buffers not flushed above (a recovered topic that was
							// denied, rate-limited, raced, or failed to subscribe, or when an
							// exception interrupted the batch) so none stays registered capturing frames.
							if (_batchCap) discardResumeCapture(_batchCap);
						}
						// The refusals collected above hand their offsets back now that the frame
						// is done, except for a topic this frame recovered through another entry
						// and now holds: its history went out, and the retry would replay it again.
						for (let h = 0; h < _handBack.length; h++) {
							const _hb = _handBack[h][0];
							if (_recoverSeqs !== null && Object.hasOwn(_recoverSeqs, _hb) && userData[WS_SUBSCRIPTIONS]?.has(_hb)) continue;
							returnDeferredRecover(_hb, _keptAll.get(_hb), _handBack[h][1]);
						}
						if (wsDebug) console.log('[ws] subscribe-batch count=%d', subscribed);
							} catch (error) {
								containMessageWorkFailure(ws, error);
							}
						})();
					}
					if (msg.type === 'reply' && hasRef(msg.ref)) {
						// Reply to a server-initiated request. Look up the pending
						// promise on this connection's userData, clear its timeout,
						// and resolve / reject accordingly. Refs scoped per-WS so a
						// stray reply from one connection cannot affect another.
						const pending = ud[WS_PENDING_REQUESTS];
						const entry = pending?.get(msg.ref);
						if (entry) {
							if (typeof entry.resolve !== 'function') assert(false, 'request.entry-resolve-shape', { ref: msg.ref });
							if (typeof entry.reject !== 'function') assert(false, 'request.entry-reject-shape', { ref: msg.ref });
							pending.delete(msg.ref);
							cancelRequestTimer(entry.timer);
							if (typeof msg.error === 'string') entry.reject(new Error(msg.error));
							else entry.resolve(msg.data);
						}
						return;
					}
					if (msg.type === 'hello' && Array.isArray(msg.caps)) {
						if (incompatibleHello(msg)) {
							ws.end(1008, 'Incompatible wire revision');
							return;
						}
						if (!allowHelloFrame(ud, monotonicNow())) return;
						// Capability negotiation. Old clients never send 'hello',
						// so the absence of the WS_CAPS slot is the safe-default
						// "no opt-in features" signal that publishBatched relies
						// on to fall back to N individual frames per connection.
						const caps = filterHelloCaps(msg.caps, capCounts, (c) => getWireCodec(c) !== null, ud[WS_CAPS]);
						// Maintain the live per-capability connection counts so the
						// binary publish fast path knows whether any client wants
						// binary. A re-sent hello replaces the prior set; diff it.
						capCounts.adjust(ud[WS_CAPS], caps);
						if (caps.has(GAME_FANOUT_CAP)) gameFanoutSockets.add(ws);
						else gameFanoutSockets.delete(ws);
						ud[WS_CAPS] = caps;
						if (sharedTopics.size > 0) {
							const subs = ud[WS_SUBSCRIPTIONS];
							if (subs) {
								if (caps.has(WIRE_ID_BATCH_CAP)) {
									const joins = [];
									for (const topic of receivedTopics(subs)) {
										const sharedEntry = sharedTopics.get(topic);
										if (sharedEntry !== undefined) joins.push({ topic, entry: sharedEntry });
									}
									if (joins.length > 0) joinSharedCohortsBatch(ws, ud, joins);
								} else {
									for (const topic of receivedTopics(subs)) {
										const sharedEntry = sharedTopics.get(topic);
										if (sharedEntry !== undefined) joinSharedCohort(ws, ud, topic, sharedEntry);
									}
								}
							}
						}
						if (isClosePending(ws) || !wsConnections.has(ws)) return;
						// Opt-in arm for internal flow control. Presence of the cap
						// turns the connection window-managed; absence keeps the
						// immediate send path byte-identical. Only the first hello
						// allocates the slot and emits the first window so a
						// re-sent hello (lazy-plugin re-advertise) does not reset it.
						let leaseGrant = null;
						let leaseSlot = null;
						if (caps.has('lease') && !ud[WS_LEASE]) {
							// Only the client queues sends or checks the deadline. The
							// server needs the last grant for backlog reporting.
							const g = grantSizeFor(ws);
							const slot = { granted: g.count, saturation: 0, saturationTick: -1, regrant: false };
							ud[WS_LEASE] = slot;
							leaseGrant = g;
							leaseSlot = slot;
						}
						if (caps.has(HELLO_OK_CAP)) {
							const sent = sendControl(ws, helloOkFrame({
								t: wallEpoch(),
								lease: leaseGrant,
								ingress: caps.has(WIRE_INGRESS_CAP),
								liveness: caps.has(LIVENESS_CAP),
								noSeq: caps.has(WIRE_NO_SEQ_CAP)
							}));
							if (leaseSlot !== null) leaseSlot.regrant = sent === CONTROL_REFUSED;
						} else {
							if (leaseSlot !== null && leaseGrant !== null) {
								// Echo that the capability is honoured, then hand out
								// the first window. Additive: old clients never sent the
								// cap so never receive these.
								sendControl(ws, '{"type":"lease-ok"}');
								sendLeaseGrant(ws, leaseSlot, leaseGrant);
							}
							// Opt-in confirm for binary ingress. When the client advertised
							// the ingress cap, echo `ingress-ok` (mirror of lease-ok) so it
							// knows this server understands ingress and may announce
							// bindings. Old clients never send the cap, so never receive it.
							if (caps.has(WIRE_INGRESS_CAP)) {
								sendControl(ws, ingressOkFrame());
							}
							// Liveness confirm: the echo tells the client this server answers
							// its probes. Old clients never send the token, so never receive it.
							if (caps.has(LIVENESS_CAP)) sendControl(ws, LIVENESS_FRAME);
						}
						if (wsDebug) console.log('[ws] hello caps=%o', [...caps]);
						return;
					}
					if (msg.type === 'resume' && typeof msg.sessionId === 'string' &&
						msg.lastSeenSeqs && typeof msg.lastSeenSeqs === 'object') {
						return (async () => {
							try {
						// Client presents the previous session id plus per-topic
						// lastSeenSeqs so the user's resume hook can fill the gap
						// (typically by calling replay.replay(ws, topic, sinceSeq, platform)
						// for each topic). The hook is optional - if unset, we still
						// ack so the client can switch to live mode.
						assert(connPlatform, 'ws.platform-missing-in-resume', null);
						// Per-topic generation the client last saw, parallel to
						// lastSeenSeqs and keyed the same. Additive: an old client
						// omits it, and the hook then treats every topic as a match
						// (gap-fill as before). Forwarded for the authorized topics so
						// the hook compares each topic's presented epoch to the live one
						// (`platform.topicEpoch(topic)`) and chooses gap-fill on a
						// match or cold-rehydrate on a mismatch - never serving a
						// seq space that has since reset as if it were contiguous.
						const lastSeenEpochs = (msg.lastSeenEpochs && typeof msg.lastSeenEpochs === 'object')
							? msg.lastSeenEpochs
							: undefined;
						/** @type {string[]} */
						let unanswered = [];
						if (wsModule.resume) {
							// The resume lane is CLIENT-NAMED and serves message history,
							// so each key is decided before the hook sees it
							// (utils/resume-authorization.js): served when the connection
							// holds it or no authorization is in force, deferred to the
							// topic's next subscribe otherwise, refused when its name is not
							// one. Synchronous, with nothing awaited before the hook runs,
							// so the membership it reads is the membership the hook is
							// called under. Each refused key is told, so the client
							// re-snapshots it instead of trusting the ack.
							const resumeUd = ud;
							const resumePlatform = connPlatform;
							const authorized = authorizeResumeTopics({
								ud: resumeUd,
								seqs: msg.lastSeenSeqs,
								epochs: lastSeenEpochs,
								allowNonAscii: ALLOW_NON_ASCII_TOPICS,
								allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE,
								authorizationInForce: wireSubscribeArmed(subscribeAuth.enabled, ud) || Boolean(wsModule.subscribe) || Boolean(wsModule.subscribeBatch)
							});
							for (let i = 0; i < authorized.refused.length; i++) {
								if (sendControl(ws, replayDeniedFrame(authorized.refused[i][0], authorized.refused[i][1])) === CONTROL_GONE) return;
							}
							if (Object.keys(authorized.seqs).length > 0) {
								if (exceedsPendingResumeCap({ pending: resumeUd[WS_PENDING_RESUMES] ?? 0, max: MAX_PENDING_RESUMES_PER_CONNECTION })) {
									try { ws.end(1013, 'Too many concurrent resumes'); } catch { counters.closedWsAborts++; }
									return;
								}
								resumeUd[WS_PENDING_RESUMES] = (resumeUd[WS_PENDING_RESUMES] ?? 0) + 1;
								try {
									// Await the hook so per-topic replay flushes
									// __replay frames before the `resumed` ack
									// tells the client to switch to live mode -
									// otherwise live publishes can arrive ahead of
									// gap-fill frames and produce out-of-order
									// events.
									await wsModule.resume(ws, {
										sessionId: msg.sessionId,
										lastSeenSeqs: authorized.seqs,
										lastSeenEpochs: authorized.epochs,
										platform: resumePlatform
									});
								} catch (err) {
									reportResumeHookError(err);
									unanswered = Object.keys(authorized.seqs);
								} finally {
									const prev = resumeUd[WS_PENDING_RESUMES];
									resumeUd[WS_PENDING_RESUMES] = typeof prev === 'number' && prev > 0 ? prev - 1 : 0;
								}
							}
						}
						// No recovery barrier here: this frame installs no live membership (it
						// never calls ws.subscribe). A key kept above is recovered, if at all, by the
						// next subscribe frame naming the topic, which runs the barrier. A key served here is
						// one the connection already receives live, or any topic on an open
						// server, so its gap-fill can interleave with live frames; the client
						// orders them by seq. Recovering with `recover` on the subscribe avoids
						// that, which is why the bundled client does.
						if (isSettledSubscriptionRegistry(ud[WS_SUBSCRIPTIONS]) || !wsConnections.has(ws)) return;
						for (const topic of unanswered) {
							if (sendControl(ws, replayTruncatedFrame(topic)) === CONTROL_GONE) return;
						}
						sendControl(ws, resumedFrame(msg.ref));
						if (wsDebug) console.log('[ws] resume sessionRef=%s', privateValueMetadata(msg.sessionId, 'session').ref);
							} catch (error) {
								containMessageWorkFailure(ws, error);
							}
						})();
					}
					if (msg.type === 'request-n') {
						// Window-replenish request from an opted-in connection.
						// Re-grant from the current worker posture and hand the
						// client a fresh window. Connections that never opted in
						// have no slot; the request is a no-op for them.
						const slot = ud[WS_LEASE];
						if (slot) {
							// Saturation comes from the frame's reported backlog, clamped to
							// 0..1 when this connection holds a granted window and deduplicated
							// per connection per pressure tick. samplePressure() folds
							// counters.leaseSaturationWindowSum against live wsConnections.size
							// on the tick so open-report-close churn deducts cleanly before
							// sampling and cannot latch a stale peak.
							const reported = leaseReportedSaturation(msg.queued, slot.granted);
							const tick = counters.leaseSaturationTick;
							if (slot.saturationTick !== tick) {
								slot.saturationTick = tick;
								slot.saturation = reported;
								counters.leaseSaturationWindowSum += reported;
							} else if (reported > slot.saturation) {
								counters.leaseSaturationWindowSum += reported - slot.saturation;
								slot.saturation = reported;
							}
							const g = grantSizeFor(ws);
							slot.granted = g.count;
							sendLeaseGrant(ws, slot, g);
						}
						return;
					}
					if (msg.type === 'ingress-bind' && typeof msg.id === 'number' && typeof msg.kind === 'string') {
						// Client binds a client-allocated ingress id to a decode+route
						// destination (mirror of the server's `wire-id` announce, reversed).
						// Resolve the kind to a registered handler; on success store the
						// binding and ack with `ingress-bound` so the client promotes this
						// id to binary. An unknown kind gets no binding and no ack - the
						// client keeps that destination on its JSON fallback, never a
						// silent drop.
						if (!ud?.[WS_CAPS]?.has(WIRE_INGRESS_CAP)) return;
						const bound = bindIngress(ud, ws, msg.id, msg.kind, msg.target);
						if (bound === true) {
							sendControl(ws, ingressBoundFrame(msg.id));
						} else if (bound === null) {
							sendControl(ws, ingressRefusedFrame(msg.id));
						} else if (wsDebug) {
							console.log('[ws] ingress-bind for unregistered kind=%s (kept on JSON fallback)', msg.kind);
						}
						return;
					}
					if (msg.type === 'game') {
						// Client-driven relay publish (the game lane). The connection must
						// hold a publish grant (bound server-side via platform.grantPublish);
						// the topic IS that grant, never client-supplied, so a client can
						// never publish to a room it did not join. Ungranted (or a malformed
						// event) -> game-denied. Granted -> stamp the per-room seq, fan out to
						// the room excluding this sender, and echo the client id.
						// `data` carries the raw frame so the byte-rate buckets charge
						// this lane like every other application-work lane; the game
						// work itself reads only `msg`.
						return runAdmittedMessageWork(messageAdmission, ws, { msg, platform, data: message }, runGameApplicationWork, rejectApplicationMessage);
					}
					if (msg.type === 'liveness' && isLivenessProbe(message, ud[WS_CAPS])) {
						// Answer a liveness probe in kind, last in the chain so no other
						// control frame pays for the check. Without the negotiated token
						// the frame is application data and falls through to the message hook.
						let reply = LIVENESS_FRAME;
						if (typeof msg.c === 'number' && Number.isFinite(msg.c) && Object.keys(msg).length === 2) {
							const s = wallEpoch();
							if (typeof s === 'number' && Number.isFinite(s)) {
								reply = '{"type":"liveness","c":' + msg.c + ',"s":' + s + '}';
							}
						}
						sendControl(ws, reply);
						return;
					}
				}
				// Delegate everything else to the user's handler (if provided).
				// `msg` is the JSON-parsed envelope when the prefix matched + parsed
				// to an object + no control type matched; otherwise undefined.
				return runAdmittedMessageHook(messageAdmission, getMountedMessageHook(ws), ws, { data: msgBytes, isBinary, msg, platform: connPlatform }, rejectApplicationMessage, true);
			} catch (error) {
				containMessageWorkFailure(ws, error);
			}
		},

		// uWS calls this while it walks the subscribers of a publish. A call into
		// uWS from here (send, end, close, publish, subscribe, unsubscribe) changes
		// the list under that walk: it can crash the process or mix up what the
		// other subscribers get. Only touch our own records.
		dropped: (ws, message) => {
			// uWS owns `message` and guarantees it only for this callback. Retain
			// the exact event and byte count, never the transient ArrayBuffer.
			recordBackpressureDrop(counters, turnPublishes.dropped(message));
			skippedEvents.lost(ws, openUserData(ws));
		},

		ping: countTransportFrame,
		pong: countTransportFrame,

		drain: (ws) => {
			// A backpressure-deferred close drains ahead of every other lane so no
			// further application or control frames are queued before the close frame.
			if (flushPendingClose(ws) || (failedOpenPendingCloses.size !== 0 && failedOpenPendingCloses.has(ws))) return;
			// A large frame that is sent inside this callback and written only in
			// part gets no further drain event, so the sends wait for the next turn.
			setImmediateTimer(resumeAfterDrain, ws);
		},

		close: (ws, code, message) => {
			markSocketClosed(ws);
			firstMessage?.cancel(ws);
			clearPendingClose(ws);
			failedOpenPendingCloses.delete(ws);
			noteUpgradedSocketClosed(ws);
			deliveryAuthorization.closed(ws);
			skippedEvents.closed(ws);
			messageAdmission.close(ws);
			loopHold.closed(ws);
			if (failedOpenConnections.has(ws)) return;
			const userData = ws.getUserData();
			assert(userData[WS_PLATFORM], 'ws.platform-missing-in-close', null);
			const subscriptionSlot = userData[WS_SUBSCRIPTIONS];
			const subscriptions = isSet(subscriptionSlot) ? subscriptionSlot : new Set();
			// Reject any in-flight server-initiated requests so callers stop
			// awaiting promises that can never resolve. Clearing the timer
			// avoids the close-then-timer race that would otherwise reject
			// twice (delete from the map first so the timer's check is a no-op).
			const pending = userData[WS_PENDING_REQUESTS];
			if (pending && pending.size > 0) {
				for (const entry of pending.values()) {
					cancelRequestTimer(entry.timer);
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
			// Build the per-connection stats meta when a close hook exists.
			// Counters were populated by the bumpIn / bumpOut helpers across
			// the connection's lifetime; this is the single read site.
			const stats = userData[WS_STATS];
			const closePlatform = userData[WS_PLATFORM];
			const intent = getCloseDeadlineIntent(ws);
			const closeCode = intent?.code ?? code;
			const closeMessage = intent?.message ?? message;
			const ctx = stats
				? {
					code: closeCode,
					message: closeMessage,
					leave: closeCode === LEAVE_CLOSE_CODE,
					platform: closePlatform,
					subscriptions,
					id: userData[WS_SESSION_ID],
					duration: monotonicNow() - stats.openedAt,
					messagesIn: stats.messagesIn,
					messagesOut: stats.messagesOut,
					bytesIn: stats.bytesIn,
					bytesOut: stats.bytesOut
				}
				: { code: closeCode, message: closeMessage, leave: closeCode === LEAVE_CLOSE_CODE, platform: closePlatform, subscriptions };
			if (deliveryAuthorization.isRecoveryClose(ws) || isDeferredRecoveryClose(ws)) ctx.recovery = true;
			counters.closeHooks++;
			try {
				// Only a connection that reached session setup can have run open.
				if (userData[WS_SESSION_ID] !== undefined) runCloseHook(wsModule, ws, ctx);
			} finally {
				counters.closeHooks--;
				// Leave the live set FIRST, before any other release. Everything
				// below is teardown that reads userData and touches no connection
				// set, but it is unguarded: one throw anywhere in it used to skip
				// the removal and stand the connection in `wsConnections` forever.
				// A stranded entry is not a leak that stays still - every publish
				// walk keeps visiting a dead socket, and its topics keep counting
				// toward the auditor's summed bookkeeping while the accountant has
				// already released them, which reports as a subscription-ledger
				// mismatch that no membership explains. Removal owes nothing to the
				// steps below, so it goes where nothing can skip it.
				wsConnections.delete(ws);
				topicSubscribers.detach(ws);
				// Free the per-connection send-gate slot and deduct any open-window
				// reported saturation right beside leaving wsConnections so
				// leaseSaturationWindowSum <= wsConnections.size holds even if a
				// later teardown helper throws.
				const leaseSlot = userData[WS_LEASE];
				if (leaseSlot) {
					if (leaseSlot.saturationTick === counters.leaseSaturationTick && leaseSlot.saturation > 0) {
						counters.leaseSaturationWindowSum = Math.max(0, counters.leaseSaturationWindowSum - leaseSlot.saturation);
						leaseSlot.saturation = 0;
					}
					Reflect.set(userData, WS_LEASE, undefined);
				}
				gameFanoutSockets.delete(ws);
				// Release this connection's advertised capabilities from the
				// live counts before headroom gauges or removal observers run
				// so capCounts never overshoots wsConnections.size.
				capCounts.adjust(userData[WS_CAPS], null);
				const permit = admission.takeConnectionPermit(ws);
				if (permit) {
					admission.releaseConnection(permit);
					gConnectionHeadroom?.set(admission.connectionHeadroom);
				}
				accountClosedLogicalSubscriptions(subscriptions);
				// Dispose any per-connection wire-codec state (e.g. the cursor
				// short-id dictionary) so a long-lived server frees it promptly.
				detachWireStates(ws, userData);
				if (userData[WS_TOPIC_IDS] !== undefined) Reflect.set(userData, WS_TOPIC_IDS, undefined);
				// Release each shared-topic wire-id and JSON-cohort reference this
				// connection held so the server-wide table reclaims a topic on its
				// last cohort leave. uWS drops the cohort subscriptions natively on close.
				// Emptied once released, so nothing that still holds the userData can
				// release a reference twice.
				const sharedCohorts = userData[WS_SHARED_COHORTS];
				if (sharedCohorts) {
					for (const t of sharedCohorts) {
						releaseSharedWireId(t);
						pruneSharedTopic(t);
					}
					sharedCohorts.clear();
				}
				if (userData[WS_ANNOUNCED_SHARED_IDS]) {
					userData[WS_ANNOUNCED_SHARED_IDS].clear();
					Reflect.set(userData, WS_ANNOUNCED_SHARED_IDS, undefined);
				}
				releaseSharedJsonCohorts(userData);
				if (wsDebug) console.log('[ws] close code=%d connections=%d', code, wsConnections.size);
			}
		},

		maxPayloadLength: wsOptions.maxPayloadLength,
		idleTimeout: wsOptions.idleTimeout,
		maxBackpressure: wsOptions.maxBackpressure,
		closeOnBackpressureLimit: wsOptions.closeOnBackpressureLimit,
		sendPingsAutomatically: wsOptions.sendPingsAutomatically,
		compression: typeof wsOptions.compression === 'number'
			? wsOptions.compression
			: wsOptions.compression
				? uWS.SHARED_COMPRESSOR
				: uWS.DISABLED
	});

	// app.ws handles real handshakes, and this GET, registered after it, sees
	// what uWS yields past it: the ws() handler takes a request only when its
	// Sec-WebSocket-Key is 24 characters long and yields every other request on
	// this path.
	//
	// An ATTEMPTED upgrade among those - an empty or truncated key, or a
	// websocket Upgrade with none - is a handshake no one could complete, and
	// is refused 400 as the upgrade handler refuses the rest of the malformed
	// set. That holds with or without a ceiling, so the route is always
	// registered.
	//
	// A plain GET is a browser NAVIGATION. With an admission ceiling enabled
	// (every one resolveWaitingRoom() honors, perTickBudget included) it gets
	// the holding page or the accessible 503 at capacity and Upgrade Required
	// otherwise, since serveUpgradeRefusal never sees it. Without one it, and an
	// upgrade to another protocol, yields on to the application exactly as
	// before this route existed.
	//
	// Every refusal here keeps its connection, so each one walks the header
	// lines for a framing with two readings first (see refusedForFraming). The
	// holding page is an answer, not a refusal, and leaves framing to the
	// parser as the waiting room's own routes do.
	const admissionCeiling = admission.maxConcurrent > 0 || admission.maxConnections > 0 || ADMISSION_PER_TICK_BUDGET > 0;
	// The navigation refusal backs off exactly like the upgrade refusal:
	// same posture-widened jittered Retry-After, room-configured base
	// where a room exists, the shared default where none does. One
	// condition, one number, whichever route observed it.
	const navigationRetryAfter = () => {
		const lvl = postureLevel();
		const spread = lvl === 'siege' ? 1.5 : lvl === 'elevated' ? 1.0 : 0.5;
		return WAITING_ROOM !== null
			? WAITING_ROOM.jitteredRetryAfter(spread)
			: jitterRetryAfter(REFUSAL_RETRY_AFTER_SECONDS, spread);
	};
	route('get', WS_PATH, (res, req) => {
		if (isWebSocketUpgradeAttempt(readUwsHandshake(req))) {
			if (refusedForFraming(res, req)) return;
			mUpgradeRejected?.inc({ reason: 'malformed_handshake' });
			traceUpgradeRejection(req, undefined, 'malformed_handshake', res);
			if (wsDebug) debugUpgradeRefused(debugRequestId(req), debugPeerScope(res), 400, 'malformed_handshake');
			send400(res);
			return;
		}
		if (!admissionCeiling) {
			req.setYield(true);
			return;
		}
		// A framing refusal below installs its own abort callback over this one.
		res.onAborted(() => {});
		const siege = postureLevel() === 'siege';
		if (!siege && admission.hasCapacity()) {
			if (navigationRefusedForFraming(res, req)) return;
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
			// Same page the refusal path serves: no seeded count, the first
			// poll fills it in.
			sendWaitingRoomPage(res, WAITING_ROOM.renderResponse(
				undefined,
				createWaitingRoomRequest(req)
			), undefined, endPage(res));
			return;
		}
		// Both capacity refusals below, the accessible page and the plain one.
		if (navigationRefusedForFraming(res, req)) return;
		if (siege) refusedUpgrades.siege();
		else if (admission.connectionHeadroom === 0) refusedUpgrades.connection_capacity();
		else if (admission.maxConcurrent > 0 && admission.inFlight >= admission.maxConcurrent) refusedUpgrades.over_capacity();
		else refusedUpgrades.deferred_overflow();
		if (html) {
			sendWaitingRoomPage(res, {
				body: buildAccessibleCapacityRefusalPage(),
				lang: 'en',
				dir: 'ltr',
				headers: [['retry-after', String(navigationRetryAfter())]],
				varyAcceptLanguage: false
			}, '503 Service Unavailable', endPage(res));
			return;
		}
		const retryAfter = navigationRetryAfter();
		res.cork(() => {
			res.writeStatus('503 Service Unavailable');
			res.writeHeader('content-type', 'text/plain');
			res.writeHeader('retry-after', String(retryAfter));
			res.end('Server is at upgrade capacity, please retry');
		});
	});
	// Without a ceiling the path's pages are the application's, and so are
	// their data requests and any spelling that resolves onto the path.
	if (!admissionCeiling) yieldsToApp(WS_PATH);

	emitLifecycleEvent('runtime.websocket.registered', 'WebSocket endpoint registered.',
		{ threadId, path: WS_PATH },
		() => console.log(`[svelte-adapter-uws] WebSocket endpoint registered at ${WS_PATH}`));
	if (WS_PATH !== '/ws') {
		emitLifecycleEvent('runtime.websocket.client-path', 'The client must use the configured WebSocket path.',
			{ threadId, path: WS_PATH },
			() => console.log(`[svelte-adapter-uws] Client must match: connect({ path: '${WS_PATH}' })`));
	}

	startPressureSampling(wsOptions.pressure, osPressureSources ?? undefined);
}

// Health check endpoint (before catch-all so it never hits SSR). This is a
// LIVENESS probe: it reports 200 whenever the process is up, INCLUDING during a
// graceful drain - so a k8s liveness probe never restarts a pod mid-shutdown.
//
// Registered for HEAD as well as GET: HAProxy's `httpchk` and most uptime
// monitors probe with HEAD by default, and a HEAD that fell through to the
// catch-all was answered by the app's own 404.
if (HEALTH_CHECK_PATH) {
	const liveness = (res, req) => {
		const headOnly = req.getMethod() === 'head';
		res.cork(() => {
			res.writeStatus('200 OK');
			res.writeHeader('cache-control', 'no-store');
			if (headOnly) res.endWithoutBody(2);
			else res.end('OK');
		});
	};
	route('get', HEALTH_CHECK_PATH, liveness);
	route('head', HEALTH_CHECK_PATH, liveness);
}

// Readiness endpoint (before catch-all so it never hits SSR). This is a
// READINESS probe, distinct from liveness: it reports 200 when ready and 503
// whenever this instance must not be sent new traffic, so a fronting load
// balancer stops routing NEW traffic while in-flight requests finish. Keep it
// separate from `healthCheckPath` so a single endpoint is never used for both
// purposes (a readiness 503 must NOT trip a liveness probe into a restart).
//
// THE BODY IS THE LIFECYCLE STATE, not a fixed word. Not-ready covers `starting`
// (bound, but the app's init has not committed) as well as `draining` and
// `closed`, and those mean opposite things to an operator: during a rolling
// deploy every freshly started instance would otherwise report that it is
// draining, which reads as a stuck or reversed rollout. The routing decision is
// the same for all of them - which is why it stays isDraining() - but the word
// an operator reads has to say which one it is.
//
// HEAD answers the same status as GET with the body's length and no body, so a
// HEAD-probing balancer reads the same routing decision.
if (READINESS_CHECK_PATH) {
	const readiness = (res, req) => {
		const headOnly = req.getMethod() === 'head';
		if (isDraining()) {
			const state = lifecycleState();
			res.cork(() => {
				res.writeStatus('503 Service Unavailable');
				res.writeHeader('cache-control', 'no-store');
				if (headOnly) res.endWithoutBody(state.length);
				else res.end(state);
			});
		} else {
			res.cork(() => {
				res.writeStatus('200 OK');
				res.writeHeader('cache-control', 'no-store');
				if (headOnly) res.endWithoutBody(5);
				else res.end('ready');
			});
		}
	};
	route('get', READINESS_CHECK_PATH, readiness);
	route('head', READINESS_CHECK_PATH, readiness);
}

// Reserved admin / observability route. When the app's WebSocket handler
// exports an `admin(request)` function (svelte-realtime's auth-gated
// introspection handler), mount it at the configured prefix
// (`websocket.adminPath`, default `/__realtime`) before the catch-all so admin
// traffic never hits SSR. `websocket.adminPath: false` disables the auto-mount
// for apps that mount it themselves (e.g. a SvelteKit `+server.js` route with
// their own middleware). All authorization lives in the app handler; the
// adapter is pure request/response plumbing.
if (WS_ENABLED && ADMIN_PATH !== false && typeof wsModule.admin === 'function') {
	route('any', ADMIN_PATH + '/*', handleAdminRequest);
	markAdminRouteMounted();
	emitLifecycleEvent('runtime.admin.registered', 'Admin route registered.',
		{ threadId, path: ADMIN_PATH },
		() => console.log(`[svelte-adapter-uws] Admin route registered at ${ADMIN_PATH}/*`));
	// The adapter cannot see whether the app's admin() handler gates its own
	// requests, so it says so once at boot. An operator who HAS gated it sets
	// `adminAuthAcknowledged: true` to silence the line - a warning that
	// cannot be turned off after the operator has acted on it is how a log
	// learns to be ignored, which costs more than it buys.
	if (!(WS_OPTIONS && WS_OPTIONS.adminAuthAcknowledged)) {
		console.warn(
			`[svelte-adapter-uws] Warning: Admin route ${ADMIN_PATH}/* is mounted with NO adapter-level ` +
			'authentication. It is publicly reachable unless the app\'s admin() ' +
			'handler gates it (e.g. by validating a session cookie or bearer token). ' +
			'Set websocket.adminAuthAcknowledged: true once it is gated to silence this.'
		);
	}
}

// Register HTTP handler (after WS so the WS route takes priority)
route('any', '/*', handleRequest);

// - In-flight request tracking -------------------------------------------


// - Exports -----------------------------------------------------------------
