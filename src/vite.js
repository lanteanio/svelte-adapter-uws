import { reportEmptyUpgradeAnswer, reportShutdownHookError, reportSubscribeHookError, reportResumeHookError } from './runtime/utils/hook-failure-diagnostic.js';
import { runSubscribeHook, runSubscribeBatchHook } from './runtime/utils/subscribe-hook-runner.js';
import { reportRecoverHookError } from './runtime/utils/recover-hook-diagnostic.js';
import { requestSendFailureDetail, requestTimeoutMs } from './runtime/utils/request-outcome.js';
import { createSkippedEvents } from './runtime/utils/skipped-events.js';
import { isGapNotice, mistakesGapNotice } from './runtime/utils/gap-notice.js';
import { responseConnectionHeaders, responseContentLength, isResponseHopHeader } from './runtime/utils/response-headers.js';
import { createDeliveryObserver } from './runtime/utils/delivery-observer.js';
import { commitOf } from './runtime/utils/publish-commit.js';
import { createPrepareSend, keepText } from './runtime/utils/prepared-send.js';
import { createDeliveryAuthorization, DEFAULT_DELIVERY_PENDING_BYTES } from './runtime/utils/delivery-authorization.js';
import { isNativeError, isProxy, isSet } from 'node:util/types';
import { assertPublishTopic, assertSubscriptionTopic, receivesTopic, subscribeRecorded, unsubscribeRecorded } from './runtime/utils/subscription-topics.js';
import { guardDevSocketReceiver, topicsAfterClose } from './runtime/utils/socket-receiver.js';
import { createUnaccountedSubscriptionRegistry, confirmServerGrant, recheckWireSubscriptions, addLogicalSubscription, addWireSubscription, removeLogicalSubscription, accountClosedLogicalSubscriptions } from './runtime/utils/ws-symbols.js';
import path from 'node:path';
import { snapshotHandlerFiles, changedStartupSource, observeStartupChanges, observeStartupFile, startupFileKey, startupRevision, watchHandlerFiles } from './vite-handler-watch.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';
import { STATUS_CODES, validateHeaderValue } from 'node:http';
import { devHostPolicy } from './vite-dev-host.js';
import { authRequestBody, refuseUnreadBody } from './vite-request-body.js';
import { serverModuleEntry, serverModuleOptions } from './server-module.js';
import { kitAliases, resolveAliasedModule } from './module-option.js';
import { EARLY_OFF, EARLY_ON } from './early-connection.js';
import { normalizeBodyLimits, requestBodyLimit } from './runtime/utils/body-limits.js';
import { assertMountPath, assertDistinctMounts } from './runtime/utils/mount-path.js';
import { canonicalizeAddress } from './runtime/utils/address.js';
import { validateSchemaVersion } from './runtime/wire.js';
import { bodylessCanClose, declaresBody } from './runtime/handler/http-helpers.js';
import { readResponseBytes, discardResponseBody } from './runtime/handler/response-body.js';
import { upgradeRefusalResponse, readUpgradeRefusal, discardUpgradeRefusal } from './runtime/handler/upgrade-refusal.js';
import { parseCookies, createCookies } from './runtime/cookies.js';
import { parse_as_bytes, parse_origin, esc, isValidWireTopic, createTopicHelperCache, resolveRequestId, completeEnvelope, collapseByCoalesceKey, CoalescedQueue, drainCoalesced, drainCoalescedEntry, supersededCoalesced, nextTopicSeq, stampSeq, resolveEntrySeq, NO_SAMPLER_PUBLISH_RATES, readCommitHook, readBatchCommitHook, runBatchEntryCommits, throwCommitErrors, settleBatchCommits, resolveSendSeq, resolveReceivedSeq, throwInvalidSeq, createHlc, processEpoch, topicEpochValue, mintTopicEpoch, overrideTopicEpoch, isAuthOriginAccepted, isOriginAllowed, canonicalizeAllowedOrigins, assert, WS_SUBSCRIPTIONS, WS_UPGRADE_GRANTS, WS_UPGRADE_STARTED, WS_PUBLISH_GRANT, WS_SESSION_ID, WS_PENDING_REQUESTS, WS_PENDING_RESUMES, WS_STATS, WS_PLATFORM, CARRY_REQUEST_ID, WS_CAPS, WS_ATTRIBUTION, WS_LEASE, WS_CONTROL_BUDGET, declareConnectionSlots, copyUpgradeUserData, MAX_SUBSCRIPTIONS_PER_CONNECTION, MAX_PENDING_SUBSCRIBES_PER_CONNECTION, MAX_PENDING_RESUMES_PER_CONNECTION, MAX_PENDING_REQUESTS_PER_CONNECTION, MAX_COALESCED_KEYS_PER_CONNECTION, PUBLISH_WARN_DEDUP_MAX } from './runtime/utils.js';
import { leaseGrantFrame, leaseReportedSaturation, controlFrameTooLargeFrame, isControlFramePrefix, DEFAULT_GRANT, WIRE_CLOCK_SYNC_TAG, buildClockSyncPong, parseClockSyncPing, HELLO_OK_CAP, WIRE_NO_SEQ_CAP, helloOkFrame } from './runtime/wire.js';
import { WIRE_REVISION, incompatibleHello } from './runtime/utils/wire-revision.js';
import { filterHelloCaps, allowHelloFrame } from './runtime/utils/hello-caps.js';
import { isReplayGenerationEpoch, readPublishEpoch, resolvePublishEpoch, resolveSendEpoch } from './runtime/replay-generation.js';
import { WS_REPLAY_AUTHORITY, replayAuthority, advertiseReplayAuthority, releaseAdvertisedReplayAuthority } from './runtime/utils/epoch.js';
import { containFilterRejection } from './runtime/utils/callback-result.js';
import { noteRefusedSubscribe, noticeOpenSubscribe, noticeUngrantedSubscribe, noticeUnheldSnapshot } from './runtime/utils/open-subscribe-notice.js';
import { noticeSubscribeLoop } from './runtime/utils/subscribe-loop-notice.js';
import { reportsClosed, requiresObserverMembership, isSubscriptionSettled, observableSubscriptions, subscribedTopics, isSettledSubscriptionRegistry, releaseDerivedSubscriptions, joinedDirectly, leftDirectly, leaveDirect, beginPendingSubscribe, runningServerGrants, pendingSubscribeTotal, beginSubscribeCheck, endSubscribeCheck, settlePendingSubscribe, settleHeldSubscribe, membershipUnconfirmed, joinedByServer, heldLandingWouldAck, heldSubscribeIsAuthorized, settleDeniedSubscribe, landPendingSubscribe, unwindRevokedMembership, tombstonePendingSubscribe, answerEarlyRequests, isPendingSubscribeCancelled, hasAnyPrefixSubscribeGate, hasMatchingPrefixSubscribeGate, runPrefixSubscribeGate, WS_REVOKED_UNSUBSCRIBE, WS_SYNC_TOPIC_EPOCH, WS_RELEASE_MEMBERSHIP, askHookAlone } from './runtime/utils/ws-symbols.js';
import { runUnsubscribeHook } from './runtime/utils/unsubscribe-hook.js';
import { closeResumeBuffer, openResumeBuffer, settleResumeBuffer } from './runtime/utils/resume-buffers.js';
import { authorizeResumeTopics, replayDeniedFrame, replayTruncatedFrame, resumedFrame, takeDeferredRecover, takeDeferredRecovers, returnDeferredRecover } from './runtime/utils/resume-authorization.js';
import { closeHooksSettled, createOpenContext, getMountedMessageHook, runOpenHook, runCloseHook } from './runtime/utils/hook-boundary.js';
import { closeFrameReason } from './runtime/utils/close-frame.js';
import { noteRevocationReason } from './runtime/utils/revocation-reason.js';
import { LEAVE_CLOSE_CODE } from './runtime/utils/close-contract.js';
import { readSubscribeHooks, hasAuthorizingSubscribeHook, wireSubscribeArmed, carriesPreParsedEnvelope, deniesWireSystemTopicSubscribe, deniesWireSubscribePreHook, deniesWireSubscribeLanding, wantsRecover, recoverIsRevoked, deniesRefLessRecover, deniesRefLessRecoverBatch, recoverRequiresRefFrame, canSubscribeImmediately, exceedsSubscriptionCap, exceedsPendingSubscribeCap, exceedsPendingResumeCap, deniesUngrantedObserve } from './runtime/utils/subscribe-policy.js';
import {
	assertOptionBoolean,
	assertWireSubscribeAuthorization,
	assertProtectiveNumber,
	assertSharedOptionValues,
	describeUnknownOptionKeys,
	DEFAULT_MAX_PAYLOAD_LENGTH
} from './config-guards.js';
import { assertBatchSequenceAuthority, assertBatchEntrySequenceAuthority, assertClusterSequenceAuthorityValues } from './runtime/handler/cluster-sequence-policy.js';
import { hasSendMethod, checkSendFilter, snapshotBatchEntries, snapshotBatchOptions } from './runtime/utils/publish-options.js';
import { assertStampableSeq, captureDeferredBodies, deferredBodies, snapshotPublicationEntries, prepareBatchPublications, completeSerializedEnvelope, finishGameEnvelope, envelopeData } from './runtime/utils/epoch.js';
import { containMessageWorkFailure, createMessageAdmission, runAdmittedMessageHook, runAdmittedMessageWork } from './runtime/utils/message-admission.js';
import { createByteBudget, controlFrameBytes, MAX_CONTROL_EGRESS_BYTES, CONTROL_EGRESS_WINDOW_MS, CONTROL_FLOOD_CLOSE_CODE } from './runtime/utils/byte-budget.js';
import { normalizeEgressOptions, createEgressAccount, envelopeWireBytes, markAdmitted, rememberPreparedBody, preparedBatchBody, admittedByBatch } from './runtime/utils/egress-account.js';
import { beginMetricRegistration, createMetricMirror, detachPluginMetricMirror, readMetricMirror, validateMetricsRegistry, createMetricRegistry, isBuiltInMetricsRegistry, hasBuiltInUserMetrics, readBuiltInCustomSamples, replaceBuiltInMetrics } from './runtime/utils/metrics.js';
import { mergeSamples } from './runtime/utils/metrics-merge.js';
import { privateValueMetadata } from './runtime/utils/observability-privacy.js';
import { installAttribution, createAttributionFailureReporter } from './runtime/utils/attribution.js';
import { isUpgradeResponse, snapshotUpgradeHeaders, warnSetCookieOnUpgradeOnce } from './runtime/utils/upgrade-headers.js';
import { webSocketHandshakeRefusal, isWebSocketUpgradeAttempt, readRawHandshake, WEBSOCKET_VERSION } from './runtime/utils/ws-handshake.js';
import { invalidRequestTarget, invalidHost } from './runtime/utils/request-target.js';
import { emitOperationalDiagnostic, viteHandlerFailureDiagnostic, viteHandlerRecoveredDiagnostic } from './runtime/utils/operational-diagnostic.js';
import { trace } from './runtime/tracing.js';
import { emitOperationalEvent, diagnosticError, printThrownErrors } from './runtime/diagnostic.js';
import { ADAPTER_ERROR_IDS, REQUEST_CLOSED_DETAIL, adapterConsoleLine, adapterErrorMessage } from './runtime/error-registry.js';

// Vite 5 keeps unfinished SSR imports in one process-wide map keyed by URL, and
// a module under a root is keyed by its root-relative URL, so two servers share
// a pending module whenever their graphs name the same URL: a replacement
// server for the same root, or a second root with the same layout. Each entry
// tracks an unfinished handler or HTTP dependency import and its server.
const legacyImports = new Set();
const lifecycleTimeout = 30000;
// The handler files auto-discovery looks for, in precedence order.
const HANDLER_CANDIDATES = ['src/hooks.ws.js', 'src/hooks.ws.ts', 'src/hooks.ws.mjs'];
// One Vite 6+ file event: its watcher callback runs inside it, so the hot
// update hooks and the update coordinator the event leads to see the same
// token. Vite calls the coordinator with nothing that names the event, and a
// transaction the replaced server started can reach the new server's
// coordinator through the object restart reassigns, where it must not settle
// the new server's own updates. Bounded with run(), never entered, and only
// on the path that has a coordinator; Vite 5 file events carry their file.
const legacyTransaction = new AsyncLocalStorage();
// The development handler instance whose init is running: init runs inside it,
// and so does everything init starts, its timers and callbacks included, so a
// platform write can be attributed to that init. Bounded with run(), never
// entered.
const initContext = new AsyncLocalStorage();
// The place in the coordinator chain an assigned coordinator runs at, so one
// that calls back into the adapter's continues below it, also when it hands
// on a wrapped or filtering update function. Bounded with run(), never
// entered. Both stores hold numbers only, so a store that outlives its
// server retains nothing of it.
const coordinatorScope = new AsyncLocalStorage();
// Process-wide dev-lifecycle owner coordinator. Shared across dual-module loads
// via Symbol.for so evaluation-time module code, init, shutdown, and platform
// lookups attribute every callback to the owning handler instance without
// strongly retaining any server, state, instance, or platform reference.
const DEV_LIFECYCLE_CONTEXT_KEY = Symbol.for('svelte-adapter-uws.dev-lifecycle-context');
const DEV_LIFECYCLE_OWNER = Symbol.for('svelte-adapter-uws.dev-lifecycle-owner');

function createDevLifecycleContext() {
	const existing = globalThis[DEV_LIFECYCLE_CONTEXT_KEY];
	if (existing) return existing;
	const als = new AsyncLocalStorage();
	let nextId = 0;
	const scopedOwner = () => als.getStore() ?? null;
	const ownerOf = (platform) => {
		if (!platform || typeof platform !== 'object') return null;
		try { return platform[DEV_LIFECYCLE_OWNER] ?? null; }
		catch { return null; }
	};
	const context = Object.freeze({
		ownerSymbol: DEV_LIFECYCLE_OWNER,
		createOwner() {
			return Object.freeze({ id: ++nextId });
		},
		run(owner, fn) {
			return als.run(owner ?? null, fn);
		},
		exit(fn) {
			return als.exit(fn);
		},
		scopedOwner,
		ownerOf,
		currentOwner(platform) {
			return scopedOwner() ?? ownerOf(platform);
		}
	});
	Object.defineProperty(globalThis, DEV_LIFECYCLE_CONTEXT_KEY, {
		value: context,
		configurable: true,
		writable: true,
		enumerable: false
	});
	return context;
}

const devLifecycle = createDevLifecycleContext();
let nextLegacyChain = 0;
let nextLegacyState = 0;
const legacyImportMessage = 'Waiting for an earlier Vite 5 WebSocket handler import to finish. If it never settles, fix its module-scope initialization and restart the dev process.';
// Subscription checks deny once a handler file is found or configured but no
// handler instance is live, and for everything a retired instance owned.
const retiredHandlers = Object.freeze({ subscribe: () => 'INTERNAL_ERROR' });
// Vite keys module files with forward slashes on Windows. A handler import
// that fails to resolve keeps the spelling it was given, so pass that form.
const viteFile = file => process.platform === 'win32' ? file.replaceAll('\\', '/') : file;

// The entry count of a value kept as a registry, or null for anything else.
function registrySize(value) {
	try {
		if (Array.isArray(value)) return value.length;
		if (value instanceof Set || value instanceof Map) return value.size;
		if (value !== null && typeof value === 'object') {
			const prototype = Object.getPrototypeOf(value);
			if (prototype === Object.prototype || prototype === null) return Reflect.ownKeys(value).length;
		}
	} catch { /* an exotic object is not a registry */ }
	return null;
}

// Vite's watcher retains the original graph even if a plugin replaces
// server.moduleGraph. When a plugin prevents extensions, the graph cannot
// shadow its class methods. Select the hook by receiver instead. Keep
// the shared accessor independent of any one server's lifetime.
const graphHooks = new WeakMap();
function inheritedGraphHooks(owner, name, descriptor) {
	const methods = new WeakMap();
	function get() {
		return methods.get(this) ?? (descriptor.get ? descriptor.get.call(this) : descriptor.value);
	}
	// Preserve ordinary assignment on the class and on extensible instances.
	function set(value) {
		if (this === owner) descriptor.value = value;
		else Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true });
	}
	Object.defineProperty(owner, name, {
		configurable: true, enumerable: descriptor.enumerable, get,
		set: descriptor.writable ? set : descriptor.set
	});
	const hooks = { methods, count: 0, restore() {
		if (Object.getOwnPropertyDescriptor(owner, name)?.get === get) Object.defineProperty(owner, name, descriptor);
	} };
	graphHooks.set(get, hooks);
	return hooks;
}

function watchGraphMethod(server, graph, name, original, replacement) {
	const own = Object.getOwnPropertyDescriptor(graph, name);
	if (own?.configurable && !Object.isExtensible(graph)) {
		// A plugin may expose a bound method as read-only, or copy a getter.
		// Put its exact descriptor back unless the plugin changed it again.
		Object.defineProperty(graph, name, { value: replacement, writable: own.writable ?? !!own.set });
		return () => {
			if (Object.getOwnPropertyDescriptor(graph, name)?.value === replacement) Object.defineProperty(graph, name, own);
		};
	}
	if (own || Object.isExtensible(graph)) {
		graph[name] = replacement;
		return () => { if (graph[name] === replacement) graph[name] = original; };
	}
	let owner = Object.getPrototypeOf(graph);
	while (!Object.hasOwn(owner, name)) owner = Object.getPrototypeOf(owner);
	const descriptor = Object.getOwnPropertyDescriptor(owner, name);
	// Vite 5 keeps the original receiver in its plugin container and file
	// watcher even when a plugin wraps the same graph in a transparent proxy.
	const native = !server.environments && isProxy(graph) && server.pluginContainer?.moduleGraph;
	const alias = native && native !== graph && native.urlToModuleMap === graph.urlToModuleMap;
	const hooks = graphHooks.get(descriptor.get) ?? inheritedGraphHooks(owner, name, descriptor);
	hooks.methods.set(graph, replacement);
	if (alias) hooks.methods.set(native, replacement);
	hooks.count++;
	return () => {
		if (alias && hooks.methods.get(native) === replacement) hooks.methods.delete(native);
		if (hooks.methods.delete(graph) && --hooks.count === 0) hooks.restore();
	};
}

// When a Vite 5 node was invalidated while its evaluation was still running.
// Invalidation clears the namespace and error either way; only this tells a
// module Vite still holds pending from one that had finished.
const invalidatedMidEvaluation = new WeakMap();
const watchedLegacyGraphs = new WeakSet();

// Records the invalidations above for one Vite 5 module graph. Every path
// Vite invalidates through, a file change, invalidateAll and the API, calls
// this method of the graph.
function watchLegacyInvalidation(server) {
	const graph = server.moduleGraph;
	if (!graph || typeof graph.invalidateModule !== 'function' || watchedLegacyGraphs.has(graph)) return;
	watchedLegacyGraphs.add(graph);
	const invalidateModule = graph.invalidateModule;
	const release = watchGraphMethod(server, graph, 'invalidateModule', invalidateModule, function (node, ...rest) {
		if (node?.ssrModule && !Object.isFrozen(node.ssrModule) && !node.ssrError) invalidatedMidEvaluation.set(node, Date.now());
		return invalidateModule.call(this, node, ...rest);
	});
	if (!Object.isExtensible(graph)) return () => { release(); watchedLegacyGraphs.delete(graph); };
}

// Vite 5 keys pending evaluations by their request URL but caches their
// result on the resolved graph node. An HTTP import can use a filesystem
// id while the handler uses the node's URL during the same SSR update.
// Use the canonical URL for a pending dependency, including an HTTP import
// that starts after invalidation but before the handler reload begins.
function watchLegacySsrUrls(server, state) {
	const load = server.ssrLoadModule;
	const graph = server.moduleGraph;
	const pendingRequests = server._pendingRequests;
	if (typeof load !== 'function' || typeof pendingRequests?.has !== 'function' ||
		typeof graph?.getModuleById !== 'function' || typeof graph.urlToModuleMap?.get !== 'function') return;
	// An invalidation takes the unfinished namespace away from a module that is
	// evaluating. One that it imports and that imports it back then fails, and
	// Vite 5 keeps that error on every module above until the next invalidation,
	// so a route would answer 500 for good.
	function ssrLoadModule(url, ...args) {
		// Only a rejected request needs another evaluation. Attach the
		// recovery to Vite's promise without awaiting each cache hit.
		const recover = async (error) => {
			for (let attempt = 1; ; attempt++) {
				if (!/not yet fully initialized due to circular dependency/.test(error?.message)) throw error;
				for (const node of graph.idToModuleMap.values()) {
					if (node.ssrError === error) node.ssrModule = node.ssrError = null;
				}
				if (state.closed || attempt === 3) throw error;
				try { return await loadCurrent.call(this, url, ...args); }
				catch (next) { error = next; }
			}
		};
		try { return Promise.resolve(loadCurrent.call(this, url, ...args)).catch(recover); }
		catch (error) { return recover(error); }
	}
	function loadCurrent(url, ...args) {
		if (state.closed || typeof url !== 'string' || !(state.currentLoad || state.legacyDirty || state.activeLoad)) {
			return load.call(this, url, ...args);
		}
		const id = viteFile(url);
		const node = graph.getModuleById(id) ?? graph.urlToModuleMap.get(id);
		const canonical = node?.url;
		if (!canonical || canonical === url) return load.call(this, url, ...args);
		if (state.currentLoad && (pendingRequests.has('ssr:' + canonical) ||
			(node.ssrModule && !Object.isFrozen(node.ssrModule) && !node.ssrError))) {
			return load.call(this, canonical, ...args);
		}
		const roots = [state.path, state.metrics].filter(Boolean).map(viteFile);
		if (!path.isAbsolute(id) || !node.lastInvalidationTimestamp || node.ssrModule || node.ssrError ||
			roots.includes(node.file) || !legacyGraphUrls(server, roots).has(canonical)) {
			return load.call(this, url, ...args);
		}
		// Vite's URL keys are process-wide. Do not join another server's
		// import, and make this import visible to a later handler reload.
		const ids = [canonical];
		const urls = legacyGraphUrls(server, ids);
		const foreign = [...legacyImports].filter(entry => entry.server !== server &&
			sharesUrl(urls, pendingLegacyUrls(entry)));
		const invalidatedAt = node.lastInvalidationTimestamp;
		if (foreign.length) {
			const waits = state.legacyHttpWaiters ??= new Set();
			const generation = state.generation + Number(state.legacyDirty);
			const waiter = { node, invalidatedAt, generation, urls, blockers: new Set(foreign) };
			waits.add(waiter);
			return settleLegacyHttpWait(waiter, waits).then(() => ssrLoadModule.call(this, url, ...args));
		}
		const loading = load.call(this, canonical, ...args);
		trackLegacyImport({ server, ids, loading, startedAt: Date.now(), joinable: () => node.lastInvalidationTimestamp === invalidatedAt });
		return loading.then(namespace => {
			// A foreign handler can reach the same URL after our check.
			// Only return a namespace the local graph actually installed.
			if (state.closed || graph.urlToModuleMap.get(canonical)?.ssrModule === namespace) return namespace;
			return ssrLoadModule.call(this, url, ...args);
		});
	}
	// Vite 5 normally forwards each lookup through two async methods, even
	// when the SSR graph already holds the exact URL. Return the graph node,
	// never its namespace: Vite still checks for invalidation after its await.
	// A plugin can replace a method on Vite's existing prototype before
	// setup. Check once that the class itself still declares all three
	// methods. If their source is unavailable, leave resolution to Vite.
	const prototype = isProxy(graph) ? null : Object.getPrototypeOf(graph);
	const ctor = prototype && Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
	const source = typeof ctor === 'function' && Function.prototype.toString.call(ctor);
	function method(name) {
		const fn = source && Object.getOwnPropertyDescriptor(prototype, name)?.value;
		if (typeof fn === 'function' && fn.name === name && source.includes(Function.prototype.toString.call(fn))) return fn;
	}
	const ensure = method('ensureEntryFromUrl');
	const resolveEntry = method('_ensureEntryFromUrl');
	const lookup = method('_getUnresolvedUrlToModule');
	let ensureEntryFromUrl = function (url, ssr, ...args) {
		if (ssr && typeof url === 'string' && !/[?&=]/.test(url) &&
			this._ensureEntryFromUrl === resolveEntry && this._getUnresolvedUrlToModule === lookup) {
			const entry = this._ssrUnresolvedUrlToModuleMap?.get(url);
			if (entry) return Promise.resolve(entry);
		}
		return ensure.call(this, url, ssr, ...args);
	};
	// Choose the resolver when it is read. A plugin that saves the previous
	// callable and delegates to it later must not call itself recursively.
	let layer, getEnsure;
	// Vite 5's ModuleGraph is a base class. A plugin subclass can redirect
	// even a warm URL through an inherited method at any of the three steps.
	if (ensure && resolveEntry && lookup && ctor.name === 'ModuleGraph' && Object.getPrototypeOf(prototype) === Object.prototype &&
		Object.isExtensible(graph) && !Object.hasOwn(graph, 'ensureEntryFromUrl') &&
		!Object.hasOwn(graph, '_ensureEntryFromUrl') && !Object.hasOwn(graph, '_getUnresolvedUrlToModule') &&
		typeof graph._ssrUnresolvedUrlToModuleMap?.get === 'function') {
		// Keep the shortcut off the graph's own descriptors. A plugin
		// can copy them to a subclass with a different resolver.
		layer = {
			__proto__: prototype,
			get ensureEntryFromUrl() {
				const current = super.ensureEntryFromUrl;
				return this === graph && current === ensure ? ensureEntryFromUrl : current;
			},
			set ensureEntryFromUrl(value) {
				Object.defineProperty(this, 'ensureEntryFromUrl', { value, writable: true, configurable: true, enumerable: true });
			}
		};
		Object.defineProperty(layer, 'ensureEntryFromUrl', { enumerable: false });
		getEnsure = Object.getOwnPropertyDescriptor(layer, 'ensureEntryFromUrl').get;
		Object.setPrototypeOf(graph, layer);
	}
	server.ssrLoadModule = ssrLoadModule;
	state.closeLegacyUrlWatch = () => {
		if (server.ssrLoadModule === ssrLoadModule) server.ssrLoadModule = load;
		if (!layer) return;
		// Restore the original chain if possible. Even if a plugin sealed
		// the graph or added its own methods, stop using the shortcut.
		const descriptor = Object.getOwnPropertyDescriptor(layer, 'ensureEntryFromUrl');
		if (descriptor?.get === getEnsure) {
			if (descriptor.configurable) delete layer.ensureEntryFromUrl;
			else ensureEntryFromUrl = ensure;
		}
		if (Object.getPrototypeOf(graph) === layer && Object.isExtensible(graph) && !Reflect.ownKeys(layer).length) {
			Object.setPrototypeOf(graph, Object.getPrototypeOf(layer));
		}
	};
}

// The keys a Vite 5 import of `ids` reaches in its server's module graph: the
// ids themselves and the URL of every module recorded below them. With
// `pendingSince`, the start of that import, only the modules Vite 5 may still
// hold as pending: a transform still in flight, an evaluation that has not
// frozen its namespace or failed, or one invalidated mid-evaluation.
// A settled module is no longer shared between servers,
// also once invalidated.
function legacyGraphUrls(server, ids, pendingSince = null) {
	const graph = server?.moduleGraph;
	const urls = new Set(ids);
	const queue = [];
	for (const id of ids) {
		for (const node of graph?.getModulesByFile?.(id) ?? []) queue.push(node);
		const node = graph?.urlToModuleMap?.get(id);
		if (node) queue.push(node);
	}
	const seen = new Set();
	while (queue.length) {
		const node = queue.pop();
		if (seen.has(node)) continue;
		seen.add(node);
		// A node invalidated while it was still evaluating, during this import,
		// has neither namespace nor error and is still pending in Vite.
		const invalidated = !node.ssrModule && !node.ssrError && invalidatedMidEvaluation.get(node) >= pendingSince;
		const pending = (node.ssrModule && !Object.isFrozen(node.ssrModule) && !node.ssrError) || invalidated ||
			server._pendingRequests?.has?.('ssr:' + node.url);
		if (node.url && (pendingSince === null || pending)) urls.add(node.url);
		for (const next of node.ssrImportedModules ?? node.importedModules ?? []) queue.push(next);
	}
	return urls;
}

// The same keys for a graph this server has not imported yet, read from the
// SSR transforms without evaluating anything: the static imports an
// evaluation loads first. A transform that fails ends its branch; the import
// reports it.
async function transformedGraphUrls(server, ids) {
	const urls = new Set();
	const queue = [...ids];
	for (let index = 0; index < queue.length; index++) {
		const url = queue[index];
		if (urls.has(url)) continue;
		urls.add(url);
		let result;
		try { result = await server.transformRequest(url, { ssr: true }); } catch { continue; }
		for (const dep of result?.deps ?? []) {
			if (typeof dep === 'string' && dep.startsWith('/') && !urls.has(dep)) queue.push(dep);
		}
		const node = server.moduleGraph?.urlToModuleMap?.get(url) ?? [...(server.moduleGraph?.getModulesByFile?.(url) ?? [])][0];
		if (node?.url) urls.add(node.url);
	}
	return urls;
}

// Whether an import of `ids` in `server` took a module another server was
// still evaluating: Vite 5 hands the pending one over, so this server's own
// node for that URL never evaluates. Walks the static imports the transforms
// recorded, which an evaluation loads before its body runs.
function joinedForeignModule(server, ids) {
	const graph = server?.moduleGraph;
	const queue = [];
	for (const id of ids) {
		for (const node of graph?.getModulesByFile?.(id) ?? []) queue.push(node);
		const node = graph?.urlToModuleMap?.get(id);
		if (node) queue.push(node);
	}
	const seen = new Set();
	while (queue.length) {
		const node = queue.pop();
		if (seen.has(node)) continue;
		seen.add(node);
		if (!node.ssrModule && !node.ssrError) return true;
		for (const dep of node.ssrTransformResult?.deps ?? []) {
			if (typeof dep !== 'string' || !dep.startsWith('/')) continue;
			const next = graph.urlToModuleMap?.get(dep);
			if (!next) return true;
			queue.push(next);
		}
	}
	return false;
}
let legacyImportsAdded = 0;

function trackLegacyImport(entry) {
	legacyImports.add(entry);
	legacyImportsAdded++;
	void entry.loading.catch(() => {}).finally(() => legacyImports.delete(entry));
}

const sharesUrl = (a, b) => { for (const url of a) if (b.has(url)) return true; return false; };
const pendingLegacyUrls = entry => legacyGraphUrls(entry.server, entry.ids, entry.startedAt);

async function settleLegacyHttpWait(waiter, waits) {
	try {
		let blockers;
		do {
			blockers = [...waiter.blockers];
			await Promise.allSettled(blockers.map(entry => entry.loading));
			// A handler for the same update can identify more overlapping
			// imports while this waiter is suspended.
		} while (blockers.length !== waiter.blockers.size);
	} finally {
		waits.delete(waiter);
	}
}

function holdMatchingLegacyHttpImports(state, ids, generation, unfinished) {
	if (!state.legacyHttpWaiters?.size || unfinished.some(entry => entry.server === state.server)) return false;
	const urls = legacyGraphUrls(state.server, ids);
	let shared = false;
	for (const waiter of state.legacyHttpWaiters) {
		if (waiter.generation !== generation || waiter.node.lastInvalidationTimestamp !== waiter.invalidatedAt ||
			!urls.has(waiter.node.url) || !unfinished.every(entry =>
				waiter.blockers.has(entry) || sharesUrl(waiter.urls, pendingLegacyUrls(entry)))) continue;
		for (const entry of unfinished) waiter.blockers.add(entry);
		shared = true;
	}
	return shared;
}

// The unfinished Vite 5 imports an import of `ids` in `server` would join:
// its own server's, and another server's that still holds a module pending
// under a URL this import loads. Its handler and metrics ids count as pending
// until that import settles, also after its server closed: a replacement for
// the same root imports the same file under the same key.
async function collidingLegacyImports(server, ids) {
	const colliding = [...legacyImports].filter(entry => entry.server === server && !entry.joinable?.());
	const collides = (own, entry) => sharesUrl(own, pendingLegacyUrls(entry));
	const others = () => [...legacyImports].filter(entry => entry.server !== server && !colliding.includes(entry));
	if (others().length === 0) return colliding;
	let own = legacyGraphUrls(server, ids);
	for (const entry of others()) if (collides(own, entry)) colliding.push(entry);
	if (others().length === 0) return colliding;
	own = new Set([...own, ...await transformedGraphUrls(server, ids)]);
	// Entries added while the transforms ran are judged too.
	for (const entry of others()) if (collides(own, entry)) colliding.push(entry);
	return colliding;
}

// On Windows one file can be spelled with any letter case and with 8.3 short
// directory names, and the dev root, the watcher and Vite's resolver can each
// pick a different spelling. The disk's own spelling; a deleted file keeps the
// spelling of its directory.
function diskSpelling(file) {
	try { return realpathSync.native(file); } catch {}
	try { return path.join(realpathSync.native(path.dirname(file)), path.basename(file)); } catch {}
	return file;
}

function watcherFile(server, file) {
	const cwd = server.watcher?.options?.cwd;
	return cwd && typeof file === 'string' && !path.isAbsolute(file) ? viteFile(path.resolve(cwd, file)) : file;
}

// Chokidar keeps watcher events relative to watch.cwd. Vite indexes physical
// files by absolute path in each graph, including every query variant of a
// file. Translate only the lookup so all watcher listeners keep their paths.
function connectWatcherGraphs(server, state) {
	if (!server.watcher?.options?.cwd) return;
	const graphs = server.environments
		? Object.values(server.environments).map(environment => environment.moduleGraph)
		: [server.moduleGraph];
	const restore = [];
	state.closeWatcherGraphs = () => { for (const disconnect of restore) disconnect(); };
	const root = server.config.root;
	const diskRoot = process.platform === 'win32' ? diskSpelling(root) : null;
	for (const graph of new Set(graphs)) {
		const lookup = graph.getModulesByFile;
		function getModulesByFile(file) {
			const direct = lookup.call(this, file);
			if (direct?.size) return direct;
			const absolute = watcherFile(server, file);
			if (absolute === file) return direct;
			const nodes = lookup.call(this, absolute);
			if (nodes?.size || !diskRoot) return nodes ?? direct;
			// The watcher cwd may spell the Windows root with another case or
			// 8.3 name. Try the spelling Vite imported, then the disk's own.
			const rooted = underRoot(root, diskRoot, absolute);
			const rootedNodes = rooted ? lookup.call(this, viteFile(rooted)) : undefined;
			if (rootedNodes?.size) return rootedNodes;
			const diskNodes = lookup.call(this, viteFile(diskSpelling(absolute)));
			return diskNodes?.size ? diskNodes : (diskNodes ?? rootedNodes ?? nodes ?? direct);
		}
		restore.push(watchGraphMethod(server, graph, 'getModulesByFile', lookup, getModulesByFile));
	}
}

// A test for paths naming `file`. The disk spellings are read only when the
// base names already match, and the one of `file` only once.
function pathMatcher(file) {
	const target = path.resolve(file);
	const base = path.basename(target).toLowerCase();
	let disk;
	return candidate => {
		const other = path.resolve(candidate);
		if (other === target) return true;
		if (process.platform !== 'win32' || path.basename(other).toLowerCase() !== base) return false;
		if (other.toLowerCase() === target.toLowerCase()) return true;
		disk ??= diskSpelling(target).toLowerCase();
		return diskSpelling(other).toLowerCase() === disk;
	};
}

const samePath = (a, b) => pathMatcher(b)(a);

// Two spellings of one existing directory, through letter case, 8.3 short
// names or a junction.
const sameDirectory = (a, b) => diskSpelling(a).toLowerCase() === diskSpelling(b).toLowerCase();

// `file` spelled as `root` plus the disk's spelling below `rootDisk`, or null
// for a file outside that root.
function underRoot(root, rootDisk, file) {
	const below = path.relative(rootDisk, diskSpelling(file));
	if (!below || path.isAbsolute(below) || below === '..' || below.startsWith('..' + path.sep)) return null;
	return path.join(root, below);
}

// The path the handler is imported with. On Windows it is the root as SvelteKit
// spells it plus the disk's spelling below that root, so the handler's graph
// node is the file the watcher reports and its imports resolve like the routes'.
// A handler outside the root keeps its configured path.
function handlerImport(state) {
	if (process.platform !== 'win32' || !state.discoveryRoot) return state.path;
	state.discoveryDisk ??= diskSpelling(state.discoveryRoot);
	return underRoot(state.discoveryRoot, state.discoveryDisk, state.path) ?? state.path;
}

// The handler's graph nodes under every spelling it may be keyed by: the
// configured one, the disk's, the one it is imported with, and Vite's own root
// spelling, which keeps 8.3 short names until Vite's startup path probe ends.
function handlerNodes(graph, state) {
	if (!state.path) return new Set();
	const keys = [state.path];
	if (process.platform === 'win32') {
		state.rootDisk ??= diskSpelling(state.root);
		keys.push(diskSpelling(state.path), handlerImport(state), underRoot(state.root, state.rootDisk, state.path) ?? state.path);
	}
	const nodes = new Set();
	for (const key of new Set(keys.map(viteFile))) for (const node of graph?.getModulesByFile?.(key) ?? []) nodes.add(node);
	return nodes;
}

/**
 * Options the dev plugin honors, mirroring `UWSPluginOptions` in vite.d.ts.
 *
 * Deliberately an explicit list rather than a derived one, for the same reason
 * the type is an explicit `Pick`: a flag added to the adapter's
 * `WebSocketOptions` is NOT honored here until it is wired in this file, so
 * accepting it silently would promise dev enforcement that does not exist. Keep
 * this set and the type in step - a key here that the type omits is a key an
 * app cannot pass without a type error, and the reverse is a silent drop.
 */
const KNOWN_PLUGIN_OPTION_KEYS = new Set([
	'path',
	'handler',
	'authPath',
	'allowedOrigins',
	'allowSystemTopicSubscribe',
	'allowNonAsciiTopics',
	'authPathRequireOrigin',
	'authorizeWireSubscribe',
	'maxPayloadLength',
	'messageAdmission',
	'egress',
	'devSkipOriginCheck',
	'timeoutMs',
	'dashboard'
]);

// One Kit build evaluates the config several times, also in the analysis and
// prerender workers, which inherit Node's environment data. So each set of
// typos is reported once per process. Share only a fingerprint. Different
// typos can have identical labels.
/** @param {import('./vite.d.ts').UWSPluginOptions} options */
function warnUnknownPluginOptions(options) {
	/** @type {string[]} */
	const keys = [];
	const labels = describeUnknownOptionKeys(options, KNOWN_PLUGIN_OPTION_KEYS, undefined, key => {
		keys.push(key);
		return describeValue(key);
	});
	if (!keys.length) return;
	const slot = 'svelte-adapter-uws.vite.unknownOptions';
	const id = createHash('sha256').update(JSON.stringify(keys.sort())).digest('hex');
	const reported = getEnvironmentData(slot) ?? new Set();
	if (reported.has(id)) return;
	setEnvironmentData(slot, reported.add(id));
	console.warn(
		`[adapter-uws] unknown uws() plugin option(s): ${labels.join(', ')} - ` +
		'not recognized by the dev plugin and ignored. Check the spelling against ' +
		'UWSPluginOptions in vite.d.ts. Note the dev plugin takes these FLAT, not under ' +
		'a `websocket` key as svelte.config.js does.'
	);
}

function viteDiagnosticEndpoint(server) {
	const configured = server?.config?.server ?? {};
	return {
		host: typeof configured.host === 'string' ? configured.host : null,
		port: Number.isInteger(configured.port) ? configured.port : null
	};
}

/**
 * A dev request's headers in the shape production reads them: one string per
 * name, repeated lines joined. With `server.https` set, Vite serves through
 * node's http2 compatibility layer, whose header object carries the
 * pseudo-headers (`:method`, `:path`, ...), which the Request constructor
 * refuses, and carries the authority as `:authority` with no `host`. The
 * pseudo-headers are dropped and `:authority` becomes `host`, as SvelteKit's
 * getRequest does for the app's own requests on the same server.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Record<string, string>}
 */
function http1Headers(req) {
	/** @type {Record<string, string>} */
	const headers = {};
	for (const [k, v] of Object.entries(req.headers)) {
		if (k.charCodeAt(0) === 58 /* : */) continue;
		if (typeof v === 'string') headers[k] = v;
		else if (Array.isArray(v)) headers[k] = v.join(', ');
	}
	const authority = req.headers[':authority'];
	if (typeof authority === 'string' && authority !== '') headers['host'] = authority;
	return headers;
}

/**
 * The length a bodiless 304 carries, read from the length its Response
 * declares the way production's `endBodyless` reads it (`parseInt`), or null
 * when that names no length: no number, a negative one, or one past a safe
 * integer.
 *
 * @param {string | null} declared
 * @returns {string | null}
 */
function notModifiedLength(declared) {
	if (!declared) return null;
	const length = parseInt(declared, 10);
	return Number.isSafeInteger(length) && length >= 0 ? String(length) : null;
}

/**
 * A refusal from the upgrade hook as the HTTP/1.1 answer production sends.
 * Header values are one byte per character, which latin1 writes.
 *
 * @param {import('./runtime/handler/upgrade-refusal.js').UpgradeRefusal} refusal
 */
function refusalBytes({ status, headers, body, declaredLength }) {
	const bodyless = status === 204 || status === 205 || status === 304;
	const length = status === 204 ? null
		: status === 304 ? notModifiedLength(declaredLength)
			: String(bodyless ? 0 : (body?.byteLength ?? 0));
	let head = 'HTTP/1.1 ' + status + ' ' + (STATUS_CODES[status] ?? '') + '\r\n';
	for (const [name, value] of headers) head += name + ': ' + value + '\r\n';
	if (length !== null) head += 'content-length: ' + length + '\r\n';
	const headBytes = Buffer.from(head + 'connection: close\r\n\r\n', 'latin1');
	return bodyless || !body ? headBytes : Buffer.concat([headBytes, body]);
}

/**
 * Application cookie serializer text as the bytes production puts on the
 * wire. uWS writes text as UTF-8; node's HTTP/1.1 and HTTP/2 writers take
 * one byte per character. Fetch Headers values already contain bytes and
 * do not use this conversion.
 *
 * @param {string} value
 */
function wireValue(value) {
	return /[^\x00-\x7f]/.test(value) ? Buffer.from(value, 'utf8').toString('latin1') : value;
}

/**
 * The path of a request target, without its query.
 *
 * @param {string} target
 */
function targetPath(target) {
	const queryAt = target.indexOf('?');
	return queryAt === -1 ? target : target.slice(0, queryAt);
}

function ignoreRequestError() {}
import { dispatchIngressFrame, bindIngress, ingressOkFrame, ingressBoundFrame, ingressRefusedFrame, WIRE_INGRESS_CAP } from './runtime/handler/ingress.js';
import { LIVENESS_CAP, LIVENESS_FRAME, isLivenessProbe } from './runtime/handler/liveness.js';
import { renderAppShell, createDashboardSnapshots, checkDashboardAccess } from './dev-dashboard.js';
import { registerGameIngress, relayClientGame, prepareGamePublish } from './runtime/handler/game-ingress.js';
import { describeValue } from './runtime/utils/option-values.js';
import { WS_CURSOR_MOVE_DISPATCH, dispatchCursorMoveToMessageHook, registerCursorMoveIngress } from './runtime/handler/cursor-ingress.js';
import { now, monotonicNow, processMonotonicNow, wallEpoch, randomFloat, randomU32, randomUuid, randomBytes } from './runtime/runtime.js';

/** The topics of a dev socket, and whether it ever held one. */
class SocketTopics extends Set {
	joined = false;
	add(topic) { this.joined = true; return super.add(topic); }
}

/**
 * Vite plugin that provides WebSocket support during development.
 *
 * Uses the same subscribe/unsubscribe/publish protocol as the production
 * uWS handler, so the client store works identically in dev and prod.
 *
 * @param {import('./vite.d.ts').UWSPluginOptions} [options]
 * @returns {import('vite').Plugin}
 */
export default function uws(options = {}) {
	// The dev plugin reads a FLAT option bag, so it has both of the failure
	// modes the adapter build guards against: a misshaped value on a
	// restrictive flag, and an unrecognized key dropped in silence. The second
	// bites harder here than in production - a typo'd `authorizeWireSubcribe`
	// leaves dev wide open while the developer's own manual testing shows the
	// app working, so the misconfiguration is discovered in production or not
	// at all.
	// Without a choice of its own the dev server takes the adapter's, once it
	// has read the config.
	let wirePolicy = options.authorizeWireSubscribe;
	assertWireSubscribeAuthorization({ authorizeWireSubscribe: wirePolicy }, 'authorizeWireSubscribe', 'the uws() dev plugin option authorizeWireSubscribe');
	assertOptionBoolean(options?.devSkipOriginCheck, 'the uws() dev plugin option devSkipOriginCheck',
		'This flag switches off the development Origin and Host checks.');
	// The dev plugin's numeric options are guarded on the same terms as the
	// adapter's: a string from process.env does not become a resource bound.
	assertProtectiveNumber(options, 'maxPayloadLength', 'the uws() dev plugin option maxPayloadLength', {
		allowZero: false,
		// ws stores the receiver limit in a signed 32-bit integer, exactly as uWS
		// does on the production surface. The bound belongs to the shared guard so
		// the three surfaces cannot drift: this one was previously a hand-rolled
		// copy sitting after the call, and testing.js had a third spelling.
		ceiling: 0x7fffffff,
		zeroMeans:
			'ws reads maxPayload 0 as UNLIMITED, the opposite of a zero-byte ceiling. ' +
			'Use a positive byte limit instead.'
	});
	// `timeoutMs: process.env.X` is a string when set, and every
	// comparison against a non-number is false, so a misshaped value would not
	// fall back to the default - it would disable the timeout. Other adapter
	// size and timeout options are not dev-plugin options; passing one to
	// `uws()` warns as unknown.
	assertProtectiveNumber(options, 'timeoutMs', 'the uws() dev plugin option timeoutMs');
	// The shared adapter-option values - `allowedOrigins` among them, which
	// the plugin honors, and `protection`, `compression`, the pressure
	// section, the observability intervals, and the admission ceilings, which
	// it does not. An adapter-only KEY falls through to the unknown-key
	// warning below like every other, but its VALUE is judged first, by the
	// same aggregate the production build runs: a value the build refuses
	// must refuse here too, not ride through `vite dev` as an ignorable
	// warning and fail the first production build.
	assertSharedOptionValues(options, (key) => `the uws() dev plugin option ${key}`);

	let wsPath = options.path ?? '/ws';
	let wsAuthPath = options.authPath ?? '/__ws/auth';
	// The dev dashboard is on by default (loopback-gated below); `false`
	// disables it, an object customizes the mount path. A misshaped value
	// throws rather than warning, because a typo'd shape here would silently
	// serve or silently drop a diagnostic surface.
	if (options.dashboard !== undefined && options.dashboard !== false && options.dashboard !== true &&
		(typeof options.dashboard !== 'object' || options.dashboard === null)) {
		throw new TypeError('the uws() dev plugin option dashboard must be false, true, or an object like { path: "/__uws/dashboard" }');
	}
	const dashboardOptions = typeof options.dashboard === 'object' && options.dashboard !== null ? options.dashboard : {};
	if (dashboardOptions.path !== undefined &&
		(typeof dashboardOptions.path !== 'string' || !dashboardOptions.path.startsWith('/') ||
			dashboardOptions.path === '/' || dashboardOptions.path.startsWith('//'))) {
		// A leading `//` is a protocol-relative URL, not a local path: the
		// page derives its stream and fetch URLs from this value, so `//host`
		// would point them off-machine.
		throw new TypeError('the uws() dev plugin option dashboard.path must be a local pathname starting with a single "/"');
	}
	if (dashboardOptions.path !== undefined) assertMountPath('the uws() dev plugin option dashboard.path', dashboardOptions.path, TypeError, { prefix: true });
	// A trailing slash is dropped, as for adminPath: the dashboard answers the
	// path and the paths under it, and the page builds its links on it.
	const dashboardPath = options.dashboard === false ? null : (dashboardOptions.path || '/__uws/dashboard').replace(/\/+$/, '');
	function useAdapterPaths(adapterOption) {
		const endpoint = (name, configured, fallback) => {
			const own = options[name];
			if (own != null && configured != null && own !== configured) {
				throw new Error(`[adapter-uws] uws({ ${name} }) disagrees with websocket.${name}. Name it once on the adapter to use the same path in development and production.`);
			}
			const value = own ?? configured ?? fallback;
			if (typeof value !== 'string' || !value.startsWith('/')) {
				throw new TypeError(`websocket.${name} must be a path string starting with '/'`);
			}
			assertMountPath(`websocket.${name}`, value, TypeError);
			return value;
		};
		wsPath = endpoint('path', adapterOption.path, '/ws');
		wsAuthPath = endpoint('authPath', adapterOption.authPath, '/__ws/auth');
		if (wsAuthPath === wsPath) throw new Error('websocket.authPath must differ from websocket.path');
		if (dashboardPath !== null &&
			(dashboardPath === wsPath.replace(/\/+$/, '') || dashboardPath === wsAuthPath.replace(/\/+$/, ''))) {
			throw new TypeError('the uws() dev plugin option dashboard.path collides with the WebSocket or auth path');
		}
		assertDevMounts([['websocket.path', wsPath], ['websocket.authPath', wsAuthPath]]);
	}
	// The dashboard answers its path and every path under it, so neither
	// endpoint may sit beneath it.
	/** @param {Array<[string, string]>} endpoints */
	function assertDevMounts(endpoints) {
		if (dashboardPath === null) return;
		assertDistinctMounts(endpoints, [['the uws() dev plugin option dashboard.path', dashboardPath]], TypeError);
	}
	for (const name of ['path', 'authPath']) {
		const value = options[name];
		if (value == null) continue;
		if (typeof value !== 'string' || !value.startsWith('/')) {
			throw new TypeError(`websocket.${name} must be a path string starting with '/'`);
		}
		assertMountPath(`websocket.${name}`, value, TypeError);
		if (dashboardPath !== null && dashboardPath === value.replace(/\/+$/, '')) {
			throw new TypeError('the uws() dev plugin option dashboard.path collides with the WebSocket or auth path');
		}
	}
	// The endpoints the plugin names itself; the adapter's are checked once read.
	assertDevMounts(/** @type {Array<[string, string]>} */ (['path', 'authPath']
		.filter((name) => options[name] != null)
		.map((name) => ['websocket.' + name, options[name]])));
	// One source of truth for both the actual ws receiver cap and the value app
	// code reads from platform. Production uses the same 1 MiB default.
	const MAX_PAYLOAD_LENGTH_V = options.maxPayloadLength ?? DEFAULT_MAX_PAYLOAD_LENGTH;
	const messageAdmission = createMessageAdmission(options.messageAdmission);
	// Publish-egress ceilings are DEV-LIVE, on the messageAdmission precedent:
	// a budget the app relies on must refuse in `vite dev` exactly as in
	// production, or the misconfiguration is discovered in production or not
	// at all. Reporting stays inert like dev pressure - no sampler window, no
	// metrics - but the throttled refusal event fires so a refused publish is
	// never a silent `false`. The tenant resolver late-binds to the handler
	// module (it loads after the plugin is constructed and hot-reloads), so
	// the account never memoizes in dev.
	const egressWarnAtV = new Map();
	/** Per-scope throttle for the eviction line, mirroring production's table. @type {Map<string, number>} */
	const egressEvictWarnAtV = new Map();
	const egressAccountV = createEgressAccount({
		options: normalizeEgressOptions(options.egress),
		tenantOf: (topic) => {
			const f = loadTimeExports.get(userHandlers)?.egressTenantOf;
			return typeof f === 'function' ? f(topic) : null;
		},
		clock: monotonicNow,
		memoize: false,
		onEvicted: (scope) => {
			// Dev registers no metrics, so this line is the WHOLE report here -
			// which is why the account needs the callback at all. Without it a
			// ledger at its bound quietly stopped enforcing for evicted keys and
			// no surface in a dev run said anything.
			const t = now();
			if (t - (egressEvictWarnAtV.get(scope) || 0) < 60_000) return;
			egressEvictWarnAtV.set(scope, t);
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
			const key = scope + '\0' + (topic === null ? '' : topic);
			const t = now();
			if (t - (egressWarnAtV.get(key) || 0) < 60_000) return;
			// FIFO-bounded like production's table (see egress-budget.js).
			if (egressWarnAtV.size >= PUBLISH_WARN_DEDUP_MAX && !egressWarnAtV.has(key)) {
				const oldest = egressWarnAtV.keys().next().value;
				if (oldest !== undefined) egressWarnAtV.delete(oldest);
			}
			egressWarnAtV.set(key, t);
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
	/** Resolve the tenant a dev publish is charged to, or null. */
	const egressTenantForV = (topic) =>
		egressAccountV.tenantEnabled ? egressAccountV.resolveTenant(topic) : null;
	/**
	 * Wire bytes for `recipients` copies of one envelope, measured exactly
	 * only while a BYTES ceiling is armed - the same cost and unit rule the
	 * production surface applies, so dev cannot report a unit production
	 * would not. See `envelopeWireBytes`.
	 *
	 * @param {string} envelope
	 * @param {number} recipients
	 * @returns {number}
	 */
	const chargeableBytesV = (envelope, recipients) =>
		envelopeWireBytes(envelope, recipients, egressAccountV.bytesEnabled);
	/**
	 * Local recipients of a topic on this dev server, for the egress admission.
	 * `excludeWs` withholds one connection, matched as either the uWS-shaped
	 * wrapper a handler receives or the underlying raw socket - the same pair
	 * `deliver` matches, so an admission counts exactly the recipients the
	 * delivery will charge.
	 *
	 * @param {string} topic
	 * @param {object} [excludeWs]
	 * @returns {number}
	 */
	const countEgressRecipientsV = (topic, excludeWs) => {
		let n = 0;
		for (const [ws, topics] of subscriptions) {
			if (excludeWs !== undefined && excludeWs !== null &&
				(ws === excludeWs || wsWrappers.get(ws) === excludeWs)) continue;
			if (topics.has(topic) && ws.readyState === 1) n++;
		}
		return n;
	};
	/**
	 * The whole-batch egress decision, mirroring the production helper: every
	 * topic admits its own share, every tenant admits ONCE against the pooled
	 * weight of the topics it owns here, and one refusal refuses the whole
	 * batch.
	 *
	 * @param {Array<{ topic: string }>} messages
	 * @returns {boolean}
	 */
	const admitBatchEgressV = (messages) => {
		/** @type {Map<string, number>} */
		const perTopic = new Map();
		for (let i = 0; i < messages.length; i++) {
			perTopic.set(messages[i].topic, (perTopic.get(messages[i].topic) || 0) + 1);
		}
		/** @type {Map<string, { m: number, d: number, topic: string }> | null} */
		const perTenant = egressAccountV.tenantEnabled ? new Map() : null;
		for (const [t, c] of perTopic) {
			const recipients = countEgressRecipientsV(t);
			const deliveries = c * recipients;
			if (!egressAccountV.admitTopic(t, c, deliveries)) return false;
			if (perTenant === null) continue;
			const ten = egressTenantForV(t);
			if (ten === null) continue;
			const agg = perTenant.get(ten);
			if (agg === undefined) perTenant.set(ten, { m: c, d: deliveries, topic: t });
			else { agg.m += c; agg.d += deliveries; }
		}
		if (perTenant !== null) {
			for (const [ten, agg] of perTenant) {
				if (!egressAccountV.admitTenant(ten, agg.topic, agg.m, agg.d)) return false;
			}
		}
		return true;
	};
	const rejectApplicationMessageV = (wrapped, rejection) => {
		const notice = messageAdmission.notice(wrapped, rejection);
		if (notice !== null) sendControlWrappedV(wrapped, notice);
	};
	const runIngressApplicationWorkV = (wrapped, context) =>
		dispatchIngressFrame(wrapped, wrapped.getUserData(), context.data, context.platform, sendControlWrappedV);
	const runGameApplicationWorkV = (wrapped, context) => {
		const msg = context.msg;
		const gud = wrapped.getUserData();
		const grantTopic = gud?.[WS_PUBLISH_GRANT];
		// The dev server is one process, so the lane is always cluster-safe here.
		return relayClientGame(wrapped, context.platform, true, grantTopic, msg, sendControlWrappedV);
	};
	// Mirror production: block client-initiated subscribes to `__`-prefixed
	// system topics by default. A registered plugin namespace may reach its hook,
	// but landing still requires tracked membership. Apps that need the broad
	// opt-out can pass `allowSystemTopicSubscribe: true` to the dev plugin.
	const ALLOW_SYSTEM_TOPIC_SUBSCRIBE_V = options.allowSystemTopicSubscribe === true;
	// Mirror production: wire topics default to printable ASCII only.
	const ALLOW_NON_ASCII_TOPICS_V = options.allowNonAsciiTopics === true;
	// Mirror production wire-subscribe authorization (see handler.js). `let` so
	// `platform.authorizeWireSubscribe()` can arm it at runtime the way the
	// framework does; seeded from the config option for the static path.
	let SUBSCRIBE_AUTHZ_V = false;
	let SUBSCRIBE_AUTHZ_STRICT_V = false;
	const resetWirePolicy = () => {
		SUBSCRIBE_AUTHZ_V = wirePolicy === true || wirePolicy === 'strict';
		SUBSCRIBE_AUTHZ_STRICT_V = wirePolicy === 'strict';
	};
	resetWirePolicy();
	// A plugin's side-effect hook does not count as the app taking over the topic
	// decision, and subscribeBatch takes precedence over subscribe whenever
	// present, matching production. See WS_HOOK_SIDE_EFFECT_ONLY.
	const hasUserSubscribeHookV = (handlers = userHandlers) => hasAuthorizingSubscribeHook(handlers);
	// Mirror production CSRF defense for the authenticate POST endpoint.
	// Same opt-out shape as the production handler: pass
	// `authPathRequireOrigin: false` to the dev plugin to accept native
	// (non-browser) clients without `x-requested-with` / `Sec-Fetch-Site`
	// / `Origin`. Beside `devSkipOriginCheck` it accepts any `Origin` too.
	const AUTH_PATH_REQUIRE_ORIGIN_V = options.authPathRequireOrigin !== false;
	const AUTH_PATH_SKIP_ORIGIN_V = !AUTH_PATH_REQUIRE_ORIGIN_V && options.devSkipOriginCheck === true;
	const ALLOWED_ORIGINS_V = canonicalizeAllowedOrigins(/** @type {'*' | 'same-origin' | string[]} */ (options.allowedOrigins ?? 'same-origin'));
	// The ORIGIN env pin, read the same way production reads it. Under
	// `same-origin` without a pin the check compares the request Origin against
	// the Host header, both of which a non-browser client supplies - so the pin
	// is what makes that mode mean anything. Dev honouring it too keeps the dev
	// server from being quietly more permissive than the deployment.
	/** @type {string | undefined} Resolved from the adapter before dev starts. */
	let PINNED_ORIGIN_V;
	/** The auth endpoint body cap, resolved with the origin pin. */
	let DEV_AUTH_BODY_LIMIT = 64 * 1024;

	/** @type {import('ws').WebSocketServer | undefined} */
	let wss;

	/**
	 * Validated 101 response headers waiting for their handshake, keyed on the
	 * upgrade request. The `upgrade` hook runs well before `ws` assembles the
	 * response, so the snapshot has to be parked somewhere the `headers` listener
	 * can find it; the request is the only object both halves hold. Weak, because
	 * an upgrade refused after the hook never reaches the handshake and its entry
	 * should go with the request rather than accumulate.
	 *
	 * @type {WeakMap<import('node:http').IncomingMessage, Record<string, string | string[]>>}
	 */
	const pendingUpgradeHeaders = new WeakMap();

	/** @type {Map<import('ws').WebSocket, Set<string>>} */
	const subscriptions = new Map();

	/** @type {Set<import('ws').WebSocket>} */
	const connections = new Set();
	const reportAttributionFailureV = createAttributionFailureReporter();

	/** @type {Map<import('ws').WebSocket, object>} */
	const wsWrappers = new Map();
	/** @type {WeakSet<import('ws').WebSocket>} */
	const locallyClosing = new WeakSet();
	/** Sockets this side ended without a code, which the close hook reads as 0. */
	const endedWithoutCode = new WeakSet();
	let closedWsAbortsV = 0;
	// Production's default bound and overflow rule (maxBackpressure 1 MiB, no close).
	const deliveryObserver = createDeliveryObserver();
	const deliveryAuthorization = createDeliveryAuthorization({
		maxPendingBytes: DEFAULT_DELIVERY_PENDING_BYTES,
		closeOnOverflow: false,
		onIdle: (wrapped) => {
			sendOwedLeaseV(wrapped);
			flushCoalescedV(wrapped);
			skippedEvents.resume(wrapped, wrapped.getUserData());
		},
		onDrop: (wrapped) => skippedEvents.lost(wrapped, wrapped.getUserData())
	});
	const skippedEvents = createSkippedEvents((wrapped, frame) => deliveryAuthorization.control(wrapped, frame));
	/**
	 * The raw socket of each connection whose last lease window was refused.
	 * @type {WeakMap<object, import('ws').WebSocket>}
	 */
	const owedLeasesV = new WeakMap();
	/** @type {WeakMap<object, CoalescedQueue>} */
	const coalescedV = new WeakMap();
	/** @type {WeakSet<object>} */
	const coalescedContinuationsV = new WeakSet();

	/**
	 * The dev transport's drain, run from the write callback of every frame the
	 * raw socket sends (an adapter send or a raw publish alike): hand on what
	 * the delivery policy held, and send a refused lease window and a coalesced
	 * queue that met pressure once the ws library's buffer is empty. Whichever
	 * frame is written last, its callback is the one that sees the empty buffer.
	 * @param {any} rawWs
	 */
	function afterWriteV(rawWs) {
		const wrapped = wsWrappers.get(rawWs);
		if (!wrapped || !deliveryAuthorization.drain(wrapped) || rawWs.bufferedAmount !== 0) return;
		sendOwedLeaseV(wrapped);
		const pending = coalescedV.get(wrapped);
		if (pending !== undefined && pending.awaitingDrain === true) flushCoalescedV(wrapped);
		skippedEvents.resume(wrapped, wrapped.getUserData());
	}

	/** @type {{ upgrade?: Function, open?: Function, message?: Function, close?: Function, drain?: Function, subscribe?: Function, subscribeBatch?: Function, unsubscribe?: Function, resume?: Function, authenticate?: Function, attribution?: Function, egressTenantOf?: Function }} */
	let userHandlers = {};
	// What production decides from the handler module once, when it evaluates
	// and before init runs: whether the authentication route exists, and which
	// tenant resolver the egress ceilings use. Every other hook is read live.
	/** @type {WeakMap<object, { authenticate: boolean, egressTenantOf: Function | null }>} */
	const loadTimeExports = new WeakMap();
	const hasAuthRoute = (handlers) => loadTimeExports.get(handlers)?.authenticate === true;
	const subscriptionOwners = new WeakMap();
	const platformOwners = new WeakMap();
	let sendToAsyncWarnedV = false;

	// Per-topic seq counter for the client-publish (`game`) lane. Dev skips
	// per-topic seq on the regular publish/cursor lanes (see publishBatched),
	// but the game lane's authoritative seq IS its contract - a client's
	// prediction-reconcile must behave the same in `vite dev` as in prod - so
	// the game envelope carries a stamped seq here too.
	/** @type {Map<string, number>} */
	const gameTopicSeqs = new Map();

	function sendAuthorizedV(ws, payload, binary = false, compress = false, topic = null, cache = null, audience = null) {
		try { return deliveryAuthorization.send(ws, payload, binary, compress, topic, cache, null, audience); }
		catch { closedWsAbortsV++; return 2; }
	}

	function controlAuthorizedV(ws, payload, binary = false) {
		try { return deliveryAuthorization.control(ws, payload, false, null, binary); }
		catch { closedWsAbortsV++; return 2; }
	}
	/**
	 * Record a close the adapter starts while the socket is still open. The
	 * ws transport can also call its own close method to acknowledge a peer.
	 * @param {import('ws').WebSocket} ws
	 * @param {number | undefined} code
	 * @param {string | Buffer | undefined} [reason]
	 */
	function endDevSocket(ws, code, reason) {
		if (ws.readyState === 1) {
			locallyClosing.add(ws);
			if (code === undefined) endedWithoutCode.add(ws);
		}
		ws.close(code, reason);
	}

	/**
	 * Wrap a ws WebSocket to mimic the uWS WebSocket API.
	 * @param {import('ws').WebSocket} rawWs
	 * @param {unknown} userData
	 */
	function wrapWebSocket(rawWs, userData) {
		const topics = subscriptions.get(rawWs) || new SocketTopics();
		// These methods of a closed native socket throw, in the close hook too.
		const assertOpen = () => {
			if (rawWs.readyState > 1) throw new Error('Cannot use a closed WebSocket');
		};
		return guardDevSocketReceiver({
			send(message, isBinary = false, _compress = false) {
				if (rawWs.readyState !== 1) throw new Error('Cannot send on a closed WebSocket');
				if (rawWs.bufferedAmount > DEFAULT_DELIVERY_PENDING_BYTES) {
					skippedEvents.lost(this, userData);
					return 2;
				}
				// As on uWS, the frame type follows isBinary (any truthy value is
				// binary), not the payload's type.
				rawWs.send(typeof message === 'string' ? message : Buffer.from(message), { binary: !!isBinary }, () => afterWriteV(rawWs));
				return rawWs.bufferedAmount > 0 ? 0 : 1;
			},
			// As on uWS: close() drops the connection with no close frame, so the
			// peer reads 1006, and end() sends one under the shared close rule.
			// Both close at once for the delivery policy, as the native socket's
			// close handler runs inside close() and end(); the ws library's own
			// close event arrives later.
			close() { deliveryAuthorization.closed(this); messageAdmission.close(this); rawWs.terminate(); },
			end(code, message) {
				// An invalid code or reason throws before the connection is marked
				// closed, as the native end() throws before it closes anything.
				const reason = closeFrameReason(code, message);
				noteRevocationReason(code, reason);
				deliveryAuthorization.closed(this);
				messageAdmission.close(this);
				const wireReason = typeof reason === 'string' || reason === undefined
					? reason
					: Buffer.from(reason.buffer, reason.byteOffset, reason.byteLength);
				endDevSocket(rawWs, code, wireReason);
			},
			subscribe(topic) {
				assertSubscriptionTopic(topic);
				assertOpen();
				topics.add(topic);
				joinedDirectly(this, userData, topic);
				return true;
			},
			unsubscribe(topic) {
				assertOpen();
				const left = topics.delete(topic);
				if (left && rawWs.readyState === 1) leftDirectly(this, userData, topic);
				return left;
			},
			publish(topic, message, isBinary = false, _compress = false) {
				assertPublishTopic(topic);
				assertOpen();
				// The native socket publishes only once it has subscribed to any
				// topic, whether it still holds one or not.
				if (!topics.joined) return false;
				const msg = typeof message === 'string' ? message : Buffer.from(message);
				const opts = { binary: !!isBinary };
				let sent = false;
				// A raw socket publish, like the native one, is outside the
				// delivery policy: only adapter platform methods pass it.
				for (const [ws, wsTopics] of subscriptions) {
					if (ws !== rawWs && wsTopics.has(topic) && ws.readyState === 1) {
						// The write callback hands on anything the policy held behind it.
						ws.send(msg, opts, () => afterWriteV(ws));
						sent = true;
					}
				}
				return sent;
			},
			isSubscribed(topic) {
				if (rawWs.readyState > 1) throw topicsAfterClose('isSubscribed');
				return topics.has(topic);
			},
			getTopics() {
				if (rawWs.readyState > 1) throw topicsAfterClose('getTopics');
				return [...topics];
			},
			getUserData() { return userData; },
			getBufferedAmount() {
				assertOpen();
				return rawWs.bufferedAmount || 0;
			},
			getRemoteAddress() {
				assertOpen();
				// uWS returns raw binary bytes (4 for IPv4, 16 for IPv6).
				const ip = rawWs._socket?.remoteAddress || '127.0.0.1';
				const v4 = ip.replace(/^::ffff:/, '');
				const parts = v4.split('.');
				if (parts.length === 4) return new Uint8Array(parts.map(Number)).buffer;
				// IPv6: expand :: into zeroes, pack 8 groups into 16 bytes
				const halves = v4.split('::');
				const left = halves[0] ? halves[0].split(':') : [];
				const right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
				const pad = Array(8 - left.length - right.length).fill('0');
				const groups = [...left, ...pad, ...right].map(g => parseInt(g, 16));
				const buf = new Uint8Array(16);
				for (let i = 0; i < 8; i++) {
					buf[i * 2] = (groups[i] >> 8) & 0xff;
					buf[i * 2 + 1] = groups[i] & 0xff;
				}
				return buf.buffer;
			},
			getRemoteAddressAsText() {
				assertOpen();
				return new TextEncoder().encode(rawWs._socket?.remoteAddress || '127.0.0.1').buffer;
			},
			cork(fn) { assertOpen(); fn(); return this; }
		});
	}

	/**
	 * The one delivery point for every dev lane: builds the envelope, charges
	 * egress once, and writes to each local subscriber.
	 *
	 * `excludeWs` is an ARGUMENT rather than something read from `options`,
	 * because which lanes exclude is a contract: the wire lanes do and
	 * `platform.publish` does not. Matched as either the uWS-shaped wrapper
	 * handlers receive or the underlying raw socket.
	 *
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} [data]
	 * @param {{ seq?: boolean | number | bigint | null, relay?: boolean, jitterMs?: number }} [options]
	 * @param {object | null} [excludeWs] - the connection this delivery skips
	 * @returns {boolean}
	 */
	function deliver(topic, event, data, options, excludeWs = null, dataJson = undefined) {
		if (typeof topic !== 'string' || typeof event !== 'string') throw new TypeError('Topic/event names must be strings.');
		const onCommit = readCommitHook(options, 'publish');
		if (deliveryAuthorization.deciding) {
			const captured = options == null ? {} : { seq: options.seq, epoch: resolvePublishEpoch(options.epoch), relay: options.relay, compress: options.compress, jitterMs: options.jitterMs, onCommit };
			assertStampableSeq(captured?.seq);
			if (captured.epoch != null) replayAuthority.forward?.(topic, event, data, captured.seq, captured.epoch, platform);
			rememberPreparedBody(captured, preparedBatchBody(options) ?? ('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + (dataJson ?? envelopeData(data))));
			if (admittedByBatch(options)) markAdmitted(captured);
			deliveryAuthorization.deferOperation(() => deliver(topic, event, data, captured, excludeWs, dataJson));
			return countEgressRecipientsV(topic, excludeWs) > 0;
		}
		let settlement = null;
		let accepted = false;
		const operation = deliveryAuthorization.begin();
		try {
			const epoch = resolvePublishEpoch(options != null ? options.epoch : undefined);
			const seq = options != null ? options.seq : undefined;
			assertStampableSeq(seq);
			if (epoch !== null) replayAuthority.forward?.(topic, event, data, seq, epoch, platform);
			// Mirror the production `{ jitterMs }` de-herd window stamp (platform.publish):
			// carry the window so each client rolls its own dispatch delay.
			const jitterMs = options?.jitterMs;
			const body = preparedBatchBody(options) ?? ('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + (dataJson !== undefined ? dataJson : envelopeData(data)));
			const envelope = completeSerializedEnvelope(body, null, jitterMs);
			// Dev-live egress enforcement, one charge point (the wire and batch
			// mirrors delegate here). Recipients are counted before the first
			// frame so the refusal is pre-hoc; dev stamps no seq, so building the
			// envelope ahead of the decision moves nothing authoritative.
			const recipients = egressAccountV.enabled || deliveryObserver.armed ? countEgressRecipientsV(topic, excludeWs) : 0;
			let egressTenant = null;
			if (egressAccountV.enabled) {
				egressTenant = egressTenantForV(topic);
				// The admitted marker names an event whose call already decided for the
				// whole batch (publishBatched's slow path below). It still charges -
				// every event is its own logical publish in the ledger - but
				// re-deciding here would deliver a prefix of an atomic batch: the
				// batch estimate bounds the per-event message and delivery sums, so
				// those survive a re-decision, while `over()` refuses bytes at
				// `usage.b >= ceiling`, which the batch admission passes at zero and
				// the per-event charges then cross mid-batch.
				if (!admittedByBatch(options) &&
					!egressAccountV.admit(topic, egressTenant, 1, recipients)) return false;
			}
			settlement = deliveryObserver.ask(topic, event, data, recipients);
			const local = settlement === false ? [] : subscriptions;
			if (egressAccountV.enabled) {
				const reached = settlement === false ? 0 : recipients;
				egressAccountV.charge(topic, egressTenant, 1, reached, chargeableBytesV(envelope, reached));
			}
			if (resumeBuffersV.size > 0 && settlement !== false) captureResumeFrameV(topic, envelope, null, null, excludeWs);
			let sent = false;
			const envelopeCache = deliveryAuthorization.cache();
			const notice = isGapNotice(topic, envelope);
			for (const [ws, topics] of local) {
				if (excludeWs !== null && (ws === excludeWs || wsWrappers.get(ws) === excludeWs)) continue;
				if (topics.has(topic) && ws.readyState === 1) {
					if (notice && mistakesGapNotice(/** @type {any} */ (ws).__userData)) sent = true;
					else if (sendAuthorizedV(wsWrappers.get(ws) || ws, envelope, false, false, null, envelopeCache, topic) !== 2) accepted = true;
					sent = true;
				}
			}
			if (onCommit !== undefined) onCommit(commitOf(false, envelope, topic, event, null, jitterMs, null));
			return sent;

		} finally {
			if (settlement) deliveryObserver.settle(topic, settlement, accepted);
			deliveryAuthorization.finish(operation);
		}
	}


	/**
	 * Publish to all subscribers of a topic - `platform.publish`.
	 *
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} [data]
	 * @param {{ seq?: boolean | number | bigint | null, relay?: boolean, compress?: boolean, jitterMs?: number, onCommit?: Function }} [options] -
	 *   the fields production's `publish` reads. `relay` is accepted for
	 *   API parity and ignored in dev (single-process); `seq` is refused on
	 *   the values production refuses and otherwise not stamped (documented
	 *   on `publishBatched`); `jitterMs` lands in the envelope as `j` here
	 *   exactly as it does in production.
	 *
	 *   `excludeWs` is NOT read here, because production's `publish` does not
	 *   read it either: that lane is one native fan-out, and excluding one
	 *   socket means a per-connection walk. Sender exclusion is declared and
	 *   implemented on the wire lanes, which own that walk - and a codec that
	 *   declines the frame publishes the envelope with the exclusion honoured,
	 *   which is the supported way to skip the sender on JSON bytes. Reading it
	 *   here would echo differently in dev than in production, silently, which
	 *   is the one thing a dev mirror must not do.
	 * @returns {boolean}
	 */
	function publish(topic, event, data, options) {
		return deliver(topic, event, data, options, null);
	}

	/**
	 * Dev-mode equivalent of `platform.deliverReceived`: delivers a received
	 * external-bus envelope locally exempt from egress admission and charge,
	 * preserving explicit `seq`, resume capture, and `authorizeDelivery`.
	 * It preserves `jitterMs` only for deliveries without a wire codec.
	 */
	function deliverReceived(topic, event, data, options) {
		if (typeof topic !== 'string' || typeof event !== 'string') throw new TypeError('Topic/event names must be strings.');
		const seqOption = options != null ? options.seq : undefined;
		const epochOption = resolvePublishEpoch(options != null ? options.epoch : undefined);
		const compressOption = options != null ? options.compress : undefined;
		const jitterOption = options != null ? options.jitterMs : undefined;
		const wireOption = options != null ? options.wire : undefined;
		if (wireOption !== undefined && wireOption !== null && (typeof wireOption !== 'object' || typeof wireOption.encode !== 'function' || typeof wireOption.capability !== 'string')) {
			throw new TypeError('deliverReceived options.wire must be a wire codec object with capability and encode');
		}
		validateSchemaVersion(wireOption?.schemaVersion);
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
			rememberPreparedBody(captured, preparedBatchBody(options) ?? ('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data)));
			deliveryAuthorization.deferOperation(() => deliverReceived(topic, event, data, captured));
			return countEgressRecipientsV(topic, null) > 0;
		}
		let settlement = null;
		let accepted = false;
		const operation = deliveryAuthorization.begin();
		try {
			if (deliveryObserver.armed) settlement = deliveryObserver.ask(topic, event, data, countEgressRecipientsV(topic));
			if (settlement === false) return false;
			const body = preparedBatchBody(options) ?? ('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data));
			const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
			const jitter = wireOption != null ? null : jitterOption;
			const envelope = completeSerializedEnvelope(body, seq, jitter, epoch);
			if (resumeBuffersV.size > 0) captureResumeFrameV(topic, envelope, seq, epoch);
			let sent = false;
			const envelopeCache = deliveryAuthorization.cache();
			const notice = isGapNotice(topic, envelope);
			for (const [ws, topics] of subscriptions) {
				if (topics.has(topic) && ws.readyState === 1) {
					if (notice && mistakesGapNotice(/** @type {any} */ (ws).__userData)) sent = true;
					else if (sendAuthorizedV(wsWrappers.get(ws) || ws, envelope, false, false, null, envelopeCache, topic) !== 2) accepted = true;
					sent = true;
				}
			}
			return sent;
		} finally {
			if (settlement) deliveryObserver.settle(topic, settlement, accepted);
			deliveryAuthorization.finish(operation);
		}
	}

	/**
	 * Dev-mode equivalent of `platform.deliverReceivedBatch`. Exempt from local
	 * egress limits, preserves explicit per-entry `seq`, `epoch`, `jitterMs`,
	 * `compress`, and `coalesceKey`, and delivers one batch frame per capable
	 * subscriber.
	 */
	const batchDelivery = deliveryAuthorization.batchDelivery({
		observer: deliveryObserver,
		recipients: (topic) => countEgressRecipientsV(topic),
		capture({ topic, seq, env, epoch }) {
			if (resumeBuffersV.size > 0) captureResumeFrameV(topic, env, seq, epoch);
		},
		*candidates() {
			for (const [ws, wrapped] of wsWrappers) if (ws.readyState === 1) yield wrapped;
		},
		send(ws, _userData, frame, _compress, cache, _countDirect, audience) {
			return sendAuthorizedV(ws, frame, false, false, null, cache, audience);
		}
	});
	const deliverReceivedBatch = batchDelivery.receive;

	/**
	 * Dev-mode equivalent of `platform.publishBatched`. Same wire shape
	 * as production - one `{type:'batch',events:[...]}` frame per
	 * cap-able subscriber, fall back to N individual frames per old
	 * client. Note: dev mode does not currently stamp per-topic seq on
	 * publish frames, so batch events emitted in dev carry no `seq`
	 * field. Tests that need to exercise the seq protocol should run
	 * against `createTestServer` (testing.js).
	 *
	 * @param {Array<{ topic: string, event: string, data?: unknown, options?: { seq?: boolean | number | bigint | null, relay?: boolean, compress?: boolean, jitterMs?: number, onCommit?: Function } }>} messages
	 * @param {{ compress?: boolean, onCommit?: Function }} [options]
	 */
	function publishBatched(messages, options) {
		const onCommit = readCommitHook(options, 'publishBatched');
		if (!Array.isArray(messages) || messages.length === 0) return;
		const compressOptIn = !!(options && options.compress === true);
		messages = collapseByCoalesceKey(messages);
		if (messages.length === 0) return;
		const snapshots = snapshotBatchOptions(messages, 'publishBatched');
		messages = snapshotPublicationEntries(messages);
		if (deliveryAuthorization.deciding) {
			const captured = messages.map((message, i) => ({ topic: message.topic, event: message.event, get data() { return message.data; }, options: snapshots[i] }));
			captureDeferredBodies(captured, ({ topic, event, data }) => '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data));
			const deferredOpts = onCommit === undefined ? { compress: compressOptIn } : { compress: compressOptIn, onCommit };
			deliveryAuthorization.deferOperation(() => publishBatched(captured, deferredOpts));
			return;
		}
		let events = null;
		const operation = deliveryAuthorization.begin();
		try {
			const firstTopic = messages[0].topic;
			let allSameTopic = true;
			for (let i = 1; i < messages.length; i++) {
				if (messages[i].topic !== firstTopic) { allSameTopic = false; break; }
			}
			if (egressAccountV.enabled && !admitBatchEgressV(messages)) return;
			// A serializer can change which recipients share the batch.
			const prepared = prepareBatchPublications(messages, (topic, event, data) => '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data));
			let allSeeAll = allSameTopic;
			if (!allSameTopic) {
				const batchTopics = new Set();
				for (let i = 0; i < messages.length; i++) batchTopics.add(messages[i].topic);
				allSeeAll = true;
				for (const [ws, topics] of subscriptions) {
					if (ws.readyState !== 1 || topics.size === 0) continue;
					let touchesAny = false;
					let touchesAll = true;
					for (const t of batchTopics) {
						if (topics.has(t)) touchesAny = true;
						else touchesAll = false;
					}
					if (touchesAny && !touchesAll) { allSeeAll = false; break; }
				}
			}
			if (!allSameTopic && !allSeeAll) {
				// Slow-path fallback: per-event publish() so the caller
				// pays no penalty on small / disjoint batch shapes (parity
				// with the production handler). The batch is still atomic:
				// admitting per event would deliver a prefix and refuse the
				// tail, and dev is where an operator validates the budget.
				/** @type {unknown[] | null} */
				let commitErrors = null;
				for (let i = 0; i < prepared.length; i++) {
					const m = prepared[i];
					const snap = snapshots[i];
					const perCommit = snap?.onCommit;
					// The snapshot, never the caller's object: the value vetted
					// above is the value delivered, whatever an accessor answers now.
					const per = snap ? { ...snap } : {};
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
					markAdmitted(per, m.body);
					publish(m.topic, m.event, m.data, per);
				}
				throwCommitErrors(commitErrors);
				return;
			}
			// Fast path: build envelopes and a shared batch frame.
			events = new Array(messages.length);
			for (let i = 0; i < messages.length; i++) {
				const m = prepared[i];
				events[i] = {
					topic: m.topic, event: m.event,
					env: completeSerializedEnvelope(m.body, null, snapshots[i]?.jitterMs)
				};
			}
			batchDelivery.ask(events);
			// Memberships can change while a payload is serialized.
			if (egressAccountV.enabled) {
				const shared = allSameTopic ? countEgressRecipientsV(firstTopic) : null;
				for (let i = 0; i < events.length; i++) {
					const recipients = events[i].settlement === false ? 0 : shared ?? countEgressRecipientsV(events[i].topic);
					egressAccountV.charge(events[i].topic, egressTenantForV(events[i].topic), 1, recipients,
						chargeableBytesV(events[i].env, recipients));
				}
			}
			// A caps-less resuming connection receives these as per-event JSON.
			if (resumeBuffersV.size > 0) {
				for (let i = 0; i < events.length; i++) if (events[i].settlement !== false) captureResumeFrameV(events[i].topic, events[i].env);
			}
			batchDelivery.publish(events);
			/** @type {unknown[] | null} */
			let commitErrors = null;
			for (let i = 0; i < events.length; i++) {
				const perCommit = snapshots[i]?.onCommit;
				if (onCommit === undefined && perCommit === undefined) continue;
				if (commitErrors === null) commitErrors = [];
				runBatchEntryCommits(
					perCommit,
					onCommit,
					perCommit !== undefined ? commitOf(false, events[i].env, events[i].topic, events[i].event, null, snapshots[i]?.jitterMs, null) : undefined,
					onCommit !== undefined ? { index: i, topic: events[i].topic, event: messages[i].event, data: messages[i].data, relayed: false, seq: null } : undefined,
					commitErrors
				);
			}
			throwCommitErrors(commitErrors);

		} finally {
			if (events !== null) batchDelivery.settle(events);
			deliveryAuthorization.finish(operation);
		}
	}

	/**
	 * Send to a single connection.
	 * @param {object} ws - Wrapped WebSocket
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} [data]
	 * @returns {number}
	 */
	function send(ws, topic, event, data, options, shared) {
		const target = wsWrappers.get(ws) || ws;
		if (!hasSendMethod(target, wsWrappers)) return 2;
		const seq = resolveSendSeq(options != null ? options.seq : undefined);
		const epochOption = resolveSendEpoch(options != null ? options.epoch : undefined);
		const epoch = seq !== null ? (epochOption ?? readPublishEpoch(this, topic, topicEpochValue)) : null;
		const payload = shared?.text ?? keepText(shared, completeSerializedEnvelope(preparedBatchBody(options) ??
			('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data)), seq, null, epoch), shared && deliveryAuthorization.cache());
		const result = sendAuthorizedV(target, payload, false, false, null, shared ? shared.cache : null) ?? 1;
		if (result !== 2) bumpOutV(target.getUserData?.(), payload);
		return result;
	}

	/**
	 * Send the newest coalesced value per key once the delivery policy has
	 * handed every frame it held for this connection to the socket. A value
	 * with no JSON form is dropped, as a deferred production flush drops it.
	 * @param {object} wrapped
	 */
	const COALESCED_DROPPED_MESSAGE = 'A queued sendCoalesced value could not be sent and was dropped.';

	/** Report a dropped entry as production's flush does (see subscribe-hooks.js). */
	function reportCoalescedFailureV(wrapped, msg, key, err) {
		try {
			let requestId = null;
			try { requestId = wrapped.getUserData()[WS_PLATFORM]?.requestId ?? null; } catch { /* closed */ }
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.websocket',
				event: 'ws.send-coalesced.unserializable',
				severity: 'error',
				dataClass: 'application',
				message: COALESCED_DROPPED_MESSAGE,
				attributes: {
					errorId: ADAPTER_ERROR_IDS.COALESCED_UNSERIALIZABLE,
					requestId,
					key: privateValueMetadata(key, 'coalesced-key'),
					topic: privateValueMetadata(msg.topic, 'topic'),
					event: privateValueMetadata(msg.event, 'event'),
					error: diagnosticError(err)
				}
			});
		} catch { /* reporting must not escape drain */ }
	}

	/**
	 * Drain one connection's pending sendCoalesced values exactly as
	 * production's flushCoalescedFor does: serialization waits for the flush, a
	 * value the caller just set and JSON cannot carry throws to that caller, one
	 * flushed later is dropped and reported, a value replaced from inside its own
	 * serialization is retried and dropped after the self-replacement bound, and
	 * a send that meets pressure leaves the queue waiting for the transport.
	 * @param {object} wrapped
	 * @param {object} [callerEntry]
	 * @param {unknown} [callerKey]
	 */
	function flushCoalescedV(wrapped, callerEntry, callerKey) {
		const pending = coalescedV.get(wrapped);
		if (pending === undefined) return;
		pending.startFlush();
		if (pending.size === 0) return;
		let aborted = false;
		let pressured = false;
		let callerError = null;
		let yielded;
		// One scope for every value this flush sends, as production.
		const fanout = deliveryAuthorization.begin();
		try {
			/** @param {any} msg @param {any} key */
			const send = (msg, key) => {
				if (aborted) return 2;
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
						if (err !== null) reportCoalescedFailureV(wrapped, current, key, err);
					}
					return 1;
				}
				if (payload === undefined) {
					const err = isNativeError(failure) ? failure : new TypeError('sendCoalesced data has no JSON form');
					if (msg === callerEntry) callerError = err;
					else reportCoalescedFailureV(wrapped, msg, key, err);
					return 1;
				}
				let result;
				try { result = deliveryAuthorization.sendReplaceable(wrapped, payload); }
				catch {
					closedWsAbortsV++;
					aborted = true;
					return 0;
				}
				if (result !== 2) bumpOutV(wrapped.getUserData(), payload);
				if (result !== 1) pressured = true;
				if (result === 2 && !deliveryAuthorization.armed) skippedEvents.kept(wrapped);
				return result;
			};
			yielded = callerKey !== undefined && pending.size === 1
				? drainCoalescedEntry(pending, callerKey, callerEntry, send)
				: drainCoalesced(pending, send);
			if (pressured && !aborted) pending.awaitingDrain = true;
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		if (aborted) pending.clear();
		else if (yielded && !coalescedContinuationsV.has(pending)) {
			coalescedContinuationsV.add(pending);
			setImmediate(() => {
				coalescedContinuationsV.delete(pending);
				try { flushCoalescedV(wrapped); } catch { pending.clear(); }
			});
		}
		if (callerError !== null) throw callerError;
	}

	/**
	 * Send to connections matching a filter (by userData).
	 * @param {(userData: any) => boolean} filter
	 * @param {string} topic
	 * @param {string} event
	 * @param {unknown} [data]
	 * @returns {number}
	 */
	function sendTo(filter, topic, event, data) {
		if (!checkSendFilter(filter, wsWrappers)) return 0;
		const envelope = '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data) + '}';
		// Filter pass first, sends after: the dev-live egress decision is
		// pre-hoc over the whole recipient set, as production.
		const targets = [];
		let asyncAnswers = 0;
		for (const [, wrapped] of wsWrappers) {
			const decision = filter(wrapped.getUserData());
			if (decision && typeof decision.then === 'function') {
				containFilterRejection(decision, 'sendTo filter', asyncAnswers++);
				if (!sendToAsyncWarnedV) {
					sendToAsyncWarnedV = true;
					console.error(
						'[adapter-uws] platform.sendTo filter returned a Promise; treating as fail-closed.\n' +
						'  Resolve filter inputs into userData from your `upgrade` hook so the\n' +
						'  filter can read them synchronously.\n' +
						'  See: https://svti.me/sendto-async'
					);
				}
				continue;
			}
			if (decision) targets.push(wrapped);
		}
		if (targets.length === 0) return 0;
		if (egressAccountV.enabled) {
			const egressTenant = egressTenantForV(topic);
			if (!egressAccountV.admit(topic, egressTenant, 1, targets.length)) return 0;
			egressAccountV.charge(topic, egressTenant, 1, targets.length, chargeableBytesV(envelope, targets.length));
		}
		let count = 0;
		const envelopeCache = deliveryAuthorization.cache();
		const fanout = deliveryAuthorization.begin();
		try {
			for (const wrapped of targets) {
				const result = sendAuthorizedV(wrapped, envelope, false, false, null, envelopeCache);
				if (result !== 2) bumpOutV(wrapped.getUserData(), envelope);
				count++;
			}
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		return count;
	}

	// Dev-mode parity for the per-connection traffic counters surfaced via
	// CloseContext. Cost is irrelevant in dev so the helpers run
	// unconditionally; the slot is always populated on open.
	function bumpInV(userData, payload) {
		const stats = userData?.[WS_STATS];
		if (!stats) return;
		stats.messagesIn++;
		stats.bytesIn += typeof payload === 'string' ? payload.length : payload.byteLength;
	}
	function bumpOutV(userData, payload) {
		const stats = userData?.[WS_STATS];
		if (!stats) return;
		stats.messagesOut++;
		stats.bytesOut += typeof payload === 'string' ? payload.length : payload.byteLength;
	}

	let nextRequestRefV = 1;

	// The documented dev default for `platform.request()`. Resolved HERE, at
	// plugin scope, because both call sites take their own `options` parameter -
	// which shadows the plugin bag of the same name, so `uws({ timeoutMs })` was
	// read as the per-call argument, found absent, and fell through to the
	// hardcoded default. Documented, type-exposed, allowlisted (so the new
	// unknown-key warning stayed quiet for it), and dead.
	const defaultRequestTimeoutMs =
		typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 5000;

	/**
	 * Send a server request with its delivery-policy address.
	 * @param {object} wrapped
	 * @param {string} event
	 * @param {unknown} data
	 * @param {{ timeoutMs?: number } | undefined} options
	 * @param {string | null} topic
	 * @returns {Promise<unknown>}
	 */
	function requestSocketV(wrapped, event, data, options, topic) {
		const userData = wrapped.getUserData();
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
		const ref = nextRequestRefV++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				if (pending.delete(ref)) reject(new Error(adapterErrorMessage(ADAPTER_ERROR_IDS.REQUEST_TIMEOUT)));
			}, requestTimeoutMs(options, defaultRequestTimeoutMs));
			// Buffered frames reached the transport; dropped or policy-held frames did not.
			const entry = { resolve, reject, timer, status: 2, held: false };
			pending.set(ref, entry);
			const payload = JSON.stringify({ type: 'request', ref, event, data: data ?? null });
			try { entry.status = deliveryAuthorization.send(wrapped, payload, false, false, topic, null, entry); }
			catch {
				closedWsAbortsV++;
				clearTimeout(timer);
				pending.delete(ref);
				reject(new Error(adapterErrorMessage(ADAPTER_ERROR_IDS.REQUEST_CLOSED, requestSendFailureDetail(wrapped))));
				return;
			}
			if (entry.status !== 2) bumpOutV(wrapped.getUserData(), payload);
		});
	}

	// Dev-mode hybrid logical clock, mirroring production via the one shared
	// factory. Same {wall, logical, nodeId} shape and non-decreasing wall +
	// logical tiebreaker rule, sourced from the same injectable runtime module
	// so dev and prod share one swappable clock and RNG a harness can seed.
	const devHlc = createHlc();

	// Dev-mode platform - same API shape as production. Every primitive on
	// the production base platform must exist here too, even when dev
	// degrades it to a no-op or zero-valued snapshot. Downstream wrappers
	// (extensions packages, app-level platform decorators) capture method
	// references via `platform.X.bind(platform)` at construction time, and
	// silently-undefined properties become "Cannot read properties of
	// undefined (reading 'bind')" on the first message. Missing surface in
	// dev defeats the dev/prod parity contract.
	// --- Resume-cutover live-frame barrier (dev twin of handler/resume-buffer.js) ---
	// Dev mode stamps no per-topic seq on ordinary publishes, so this holds the live
	// frames a topic misses during an async resume await and flushes them on cutover
	// WITHOUT seq dedup - it delivers the otherwise-lost frame (at-least-once in the
	// rare async-backend race). The in-memory replay plugin resumes synchronously, so
	// its buffer stays empty and this is a no-op.
	const resumeBuffersV = new Map();
	const MAX_RESUME_BUFFERED_FRAMES_V = 4096;
	function captureResumeFrameV(topic, env, seq = null, epoch = null, excludeWs = null) {
		const set = resumeBuffersV.get(topic);
		if (set === undefined) return;
		for (const b of set) {
			if (excludeWs !== null && (b.ws === excludeWs || wsWrappers.get(b.ws) === excludeWs)) continue;
			// A connection that holds the topic gets the live frame itself.
			const ud = b.ws.__userData;
			if (receivesTopic(ud?.[WS_SUBSCRIPTIONS], topic) || (mistakesGapNotice(ud) && isGapNotice(topic, env))) continue;
			if (b.frames.length >= MAX_RESUME_BUFFERED_FRAMES_V) { b.overflow = true; continue; }
			b.frames.push({ env, seq, epoch });
		}
	}
	function beginResumeCaptureV(topics, ws) {
		const entries = [];
		for (const topic of topics) {
			const buffer = openResumeBuffer(resumeBuffersV, topic, ws);
			entries.push({ topic, buffer });
		}
		return { ws, entries, failed: false };
	}
	function discardResumeCaptureV(handle) {
		for (const entry of handle.entries) closeResumeBuffer(resumeBuffersV, entry);
	}
	function flushResumeTopicV(handle, topic) {
		const entry = handle.entries.find((e) => e.topic === topic);
		if (entry === undefined) return;
		const ws = handle.ws;
		if (ws.readyState !== 1) { closeResumeBuffer(resumeBuffersV, entry); return; }
		// One scope for the whole flush, as production.
		const fanout = deliveryAuthorization.begin();
		try {
			if (handle.failed || entry.buffer.overflow) {
				// Signal truncation FIRST so the resync marker is not lost
				// behind the partial flush (mirror of production).
				controlAuthorizedV(wsWrappers.get(ws) || ws, replayTruncatedFrame(topic));
			}
			for (const f of entry.buffer.frames) {
				const frame = f.env;
				sendAuthorizedV(wsWrappers.get(ws) || ws, frame);
			}
		} finally {
			deliveryAuthorization.finish(fanout);
		}
		settleResumeBuffer(resumeBuffersV, handle, entry);
	}

	/** @type {string | null} */
	let processIdV = null;
	// A socket is judged by the hooks of the instance that accepted it. Other
	// sockets go through the receiver's platform epoch, which denies once its
	// instance retires.
	function subscriptionOwner(ws, receiver, fallback) {
		const owner = subscriptionOwners.get(ws);
		if (owner) return owner;
		// Request code often derives its own object from a platform clone.
		for (let target = receiver; target && typeof target === 'object'; target = Object.getPrototypeOf(target)) {
			const epoch = platformOwners.get(target);
			if (epoch) return epoch.handlers;
		}
		return fallback();
	}

	/** Mirror the counters of plugins too, but only while the platform is the current one. */
	function bindMetricsV(epoch, registry) {
		if (epoch === platformEpoch) beginMetricRegistration(registry, epoch.mirror).commit();
		epoch.metrics = registry;
	}

	function attachMetricsV(epoch, registry) {
		if (epoch.metrics === registry) return;
		if (epoch.metrics != null && epoch.metrics !== epoch.builtInMetrics) {
			throw new Error('Metrics registry is already configured');
		}
		if (epoch.builtInMetrics != null && hasBuiltInUserMetrics(epoch.builtInMetrics)) {
			throw new Error(
				'Cannot replace the built-in metrics registry after metrics were registered on platform.metrics. ' +
				'Call platform.setMetrics(registry) before registering instruments on platform.metrics, or configure websocket.metrics.'
			);
		}
		replaceBuiltInMetrics(epoch, epoch.builtInMetrics, () => {
			bindMetricsV(epoch, registry);
			epoch.builtInMetrics = null;
		});
	}

	function createPlatformEpoch() {
		const epoch = { handlers: retiredHandlers, platform: null, abandoned: false, metrics: null, builtInMetrics: null, configuredMetrics: null, mirror: createMetricMirror(), owner: null };
		const ensureBuiltInMetricsV = () => {
			if (epoch.metrics != null) return epoch.metrics;
			const reg = createMetricRegistry({ builtIn: true });
			bindMetricsV(epoch, reg);
			epoch.builtInMetrics = reg;
			return reg;
		};
		const getHandlers = () => epoch.handlers;
		// This lane never leaves the worker, so a refused input is not stamped either.
		function publishObservedGame(senderWs, topic, event, data, id, captured) {
			const recipients = deliveryObserver.armed ? countEgressRecipientsV(topic, senderWs) : 0;
			const settlement = deliveryObserver.ask(topic, event, data, recipients);
			let sent = { seq: null, delivered: 0 };
			if (settlement === false) return sent;
			try { return sent = publishGameToRoom(senderWs, topic, event, data, id, captured); }
			finally { deliveryObserver.settle(topic, settlement, sent.delivered > 0); }
		}

		// A queued game drains here after its public call captured the bytes.
		function publishGameToRoom(senderWs, topic, event, data, id, captured) {
			// Stamp the per-room game seq and fan the game envelope out to the
			// topic's local subscribers EXCLUDING the sender (echo suppression),
			// echoing the sender's client id. Sender match handles both a raw
			// socket (the wire handler passes the connection socket) and its
			// wrapper (server-side app code), as the wire lanes' exclusion does.
			// Dev-live egress: the sender's frozen attribution is the tenant,
			// as production; a refusal stamps and delivers nothing.
			let egressRecipients = 0;
			let egressTenant = null;
			if (egressAccountV.enabled) {
				egressRecipients = countEgressRecipientsV(topic, senderWs);
				if (egressAccountV.tenantEnabled) {
					let att = null;
					try { att = senderWs.getUserData()[WS_ATTRIBUTION] ?? null; } catch { att = null; }
					egressTenant = att !== null && typeof att.tenantId === 'string' ? att.tenantId : null;
				}
				if (!egressAccountV.admit(topic, egressTenant, 1, egressRecipients)) return { seq: null, delivered: 0 };
			}
			// Serialized before the stamp: a value with no JSON form must not
			// consume this room's seq.
			const prepared = captured ?? prepareGamePublish('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":', event, data, id, false);
			const seq = stampSeq(undefined, gameTopicSeqs, topic);
			const epoch = seq !== null ? (captured?.epoch ?? readPublishEpoch(platform, topic, topicEpochValue)) : null;
			const env = finishGameEnvelope(prepared.body, seq, prepared.idTail, epoch);
			if (egressAccountV.enabled) {
				egressAccountV.charge(topic, egressTenant, 1, egressRecipients, chargeableBytesV(env, egressRecipients));
			}
			if (resumeBuffersV.size > 0) captureResumeFrameV(topic, env, seq, epoch, senderWs);
			let delivered = 0;
			const fanout = deliveryAuthorization.begin();
			try {
				for (const [ws, topics] of subscriptions) {
					if (ws === senderWs || wsWrappers.get(ws) === senderWs) continue;
					if (!topics.has(topic) || ws.readyState !== 1) continue;
					const result = sendAuthorizedV(wsWrappers.get(ws) || ws, env, false, false, null, null, topic);
					if (result !== 2) {
						bumpOutV(/** @type {any} */ (ws).__userData, env);
						delivered++;
					}
				}
			} finally {
				deliveryAuthorization.finish(fanout);
			}
			return { seq, delivered };
		}

		const platform = {
			authorizeDelivery(callback, options) {
				if (epoch !== platformEpoch || epoch.abandoned) throw new Error('The development handler platform has retired');
				deliveryAuthorization.configure(callback, options);
			},
			observeDelivery(observer) {
				if (epoch !== platformEpoch || epoch.abandoned) throw new Error('The development handler platform has retired');
				return deliveryObserver.observe(observer);
			},
			// The observer lane's deny-unwind (authorizeDerivedSubscribe) runs the
			// app's unsubscribe hook through this slot - the shared primitive has
			// no reference to this server's hook container. See
			// WS_REVOKED_UNSUBSCRIBE.
			[WS_REVOKED_UNSUBSCRIBE](ws, topic, ud) {
				runUnsubscribeHook(subscriptionOwner(ws, this, getHandlers).unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
			},
			[WS_REPLAY_AUTHORITY]: replayAuthority,
			[WS_SYNC_TOPIC_EPOCH](topic, epoch) {
				if (isReplayGenerationEpoch(epoch) && topicEpochValue(topic) !== epoch) overrideTopicEpoch(topic, epoch);
			},
			publish,
			deliverReceived,
			deliverReceivedBatch,
			publishBatched,
			// Binary wire (publishWire/sendWire) is a production transport
			// optimization. Dev mode delegates to the JSON publish/send: a
			// binary-capable client receives JSON text frames, which its cursor
			// store consumes identically (the binary path is transparent and
			// optional). This mirrors dev's existing simpler-than-prod posture
			// (dev also skips per-topic seq stamping). The full binary `0x03` path
			// ships and is tested in production (src/runtime/handler.js) and the test
			// server (testing.js). Sender exclusion behaves identically in dev
			// because these lanes hand it to the delivery seam themselves - it is a
			// wire-lane option, and `platform.publish` does not read it here any
			// more than production's does. The codec's version is checked here as
			// well, so one that production refuses shows up in development.
			publishWire(topic, event, data, wire, options) {
				validateSchemaVersion(wire?.schemaVersion);
				const onCommit = readCommitHook(options, 'publishWire');
				const wireOpts = options == null
					? options
					: { seq: options.seq, epoch: resolvePublishEpoch(options.epoch), relay: options.relay, compress: options.compress, onCommit };
				const excludeWs = (options != null && options.excludeWs) || null;
				return deliver(topic, event, data, wireOpts, excludeWs);
			},
			prepareSend: createPrepareSend(() => ({ platform, send, sendWire: builtinSendWire })),
			sendWire(ws, topic, event, data, wire, options, shared) {
				validateSchemaVersion(wire?.schemaVersion);
				if (deliveryAuthorization.deciding) {
					const seq = resolveSendSeq(options?.seq);
					const epochOpt = resolveSendEpoch(options?.epoch);
					const captured = { seq: seq === null ? false : seq, epoch: seq !== null ? (epochOpt ?? readPublishEpoch(this, topic, topicEpochValue)) : null, compress: options?.compress };
					rememberPreparedBody(captured, '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data));
					deliveryAuthorization.deferOperation(() => platform.sendWire(ws, topic, event, data, wire, captured));
					return 0;
				}
				return send.call(this, ws, topic, event, data, options, shared);
			},
			// The batched wire forms delegate to N per-entry JSON deliveries - the
			// same degradation the production walk applies to a JSON-only
			// connection, so dev observes byte-identical envelopes. Per-entry
			// sender exclusion flows through publishWire's options.
			publishWireBatch(topic, event, entries, wire, options) {
				validateSchemaVersion(wire?.schemaVersion);
				// Same refusal as production and the harness, checked before the
				// entries: dev routes every entry through the delivery seam with one
				// shared options object, so a numeric seq would stamp them all
				// identically here as well - and an empty dev batch must refuse what
				// a full one refuses, or dev accepts a call production rejects.
				// Field reads rather than a spread, as production reads them: an
				// inherited or accessor-carried numeric seq must not slip a
				// refusal here that production applies.
				const opts = options == null
					? options
					: { seq: options.seq, epoch: resolvePublishEpoch(options.epoch), relay: options.relay, compress: options.compress, excludeWs: options.excludeWs };
				const onCommit = readBatchCommitHook(options);
				assertBatchSequenceAuthority(opts);
				// Refused before the gate, in production's order: an empty batch
				// publishes nothing, so charging it a decision would let a bytes
				// ceiling already at its limit emit a refusal production never
				// emits, and would seat a ledger key for a topic nothing sent on.
				if (!Array.isArray(entries) || entries.length === 0) return false;
				if (deliveryAuthorization.deciding) {
					const capturedEntries = entries.map((entry, i) => {
						const data = entry.data;
						const excludeWs = entry.excludeWs;
						const seq = resolveEntrySeq(entry.seq, i);
						if (typeof seq === 'number') assertBatchEntrySequenceAuthority(opts);
						else if (seq === true) assertClusterSequenceAuthorityValues(true, opts?.relay);
						return { data, excludeWs, seq };
					});
					captureDeferredBodies(capturedEntries, (entry) => envelopeData(entry.data));
					const deferredOpts = onCommit === undefined ? opts : { ...opts, onCommit };
					deliveryAuthorization.deferOperation(() => builtinPublishWireBatch.call(platform, topic, event, capturedEntries, wire, deferredOpts));
					return countEgressRecipientsV(topic, opts?.excludeWs) > 0;
				}
				const wireJson = deferredBodies(entries);
				// Same one-read rule as production: the first publish runs application
				// toJSON, and every read for a later entry happens after it. Dev that
				// re-read them would disagree with production about what was sent.
				// Per-entry seqs are validated with production's predicate - dev must
				// refuse the call production refuses - and then carried through to
				// the delivery seam, which stamps no seq in dev (the documented dev
				// posture; the seq protocol runs against createTestServer).
				const count = Array.isArray(entries) ? entries.length : 0;
				const datas = new Array(count);
				const excludes = new Array(count);
				let entrySeqs = null;
				let sawExplicitEntrySeq = false;
				for (let i = 0; i < count; i++) {
					const entry = entries[i];
					datas[i] = entry.data;
					excludes[i] = entry.excludeWs;
					// One table for the entry lane on every surface
					// (resolveEntrySeq): explicit number/bigint, counter true,
					// no-seq false/null, inherit undefined, refuse the rest. Dev
					// stamps no seq either way; the table exists here so dev
					// refuses exactly the call production refuses.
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
				// One admission for the whole batch, as production and the harness
				// take it: delegating straight to publish() would let every entry
				// decide for itself and deliver a prefix under a ceiling. Each
				// delegated entry still charges - the ledger sees one logical
				// publish per entry either way.
				let admitOpts = opts;
				if (egressAccountV.enabled) {
					// Per resolved entry, as production: the call-level exclusion is
					// each entry's default and its own overrides it, so the
					// admission counts what delivery will actually perform - a
					// one-shot discount would under-estimate where an entry
					// overrides to a socket without the topic, the direction that
					// admits past the ceiling.
					const shared = opts != null && opts.excludeWs !== undefined && opts.excludeWs !== null
						? opts.excludeWs : null;
					let deliveries = 0;
					for (let i = 0; i < count; i++) {
						deliveries += countEgressRecipientsV(topic, excludes[i] != null ? excludes[i] : shared);
					}
					if (!egressAccountV.admit(topic, egressTenantForV(topic), count, deliveries)) return false;
					admitOpts = markAdmitted({ ...(opts || {}) });
				}
				// Whole batch or nothing, as production: every entry serializes before
				// the first is sent, so a value with no JSON form refuses the call.
				const jsons = new Array(count);
				for (let i = 0; i < count; i++) jsons[i] = wireJson ? wireJson[i] : envelopeData(datas[i]);
				let ok = false;
				// What was delivered, reported as production reports it: inside the
				// delivery scope, before what a policy deferred runs.
				let committed = 0;
				let failed = false;
				let failure;
				// One scope for every entry, as production.
				const fanout = deliveryAuthorization.begin();
				try {
					try {
					for (let i = 0; i < count; i++) {
						const entrySeq = entrySeqs === null ? undefined : entrySeqs[i];
						let per = admitOpts;
						// An entry's own exclusion overrides the call-level one the
						// delegated options already carry; null is absent, as production.
						if (excludes[i] != null || entrySeq !== undefined) {
							per = { ...(admitOpts || {}) };
							if (excludes[i] != null) per.excludeWs = excludes[i];
							if (entrySeq !== undefined) per.seq = entrySeq;
						}
							ok = deliver(topic, event, datas[i], per, (per && per.excludeWs) || null, jsons[i]) || ok;
							committed = i + 1;
							}
					} catch (error) {
						failed = true;
						failure = error;
					}
					settleBatchCommits(onCommit, committed, datas, entrySeqs, failed, failure, false);
				} finally {
					deliveryAuthorization.finish(fanout);
				}
				return ok;
			},
			sendWireBatch(ws, topic, event, entries, wire) {
				validateSchemaVersion(wire?.schemaVersion);
				if (deliveryAuthorization.deciding) {
					if (!Array.isArray(entries) || entries.length === 0) return 1;
					const captured = entries.map((entry) => ({ data: entry.data }));
					captureDeferredBodies(captured, ({ data }) => '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data));
					deliveryAuthorization.deferOperation(() => platform.sendWireBatch(ws, topic, event, captured, wire));
					return 0;
				}
				const bodies = deferredBodies(entries);
				const count = entries.length;
				const datas = new Array(count);
				for (let i = 0; i < count; i++) datas[i] = entries[i].data;
				let result = 1;
				// One scope for every frame this call sends, as production.
				const fanout = deliveryAuthorization.begin();
				try {
					for (let i = 0; i < count; i++) {
						result = send(ws, topic, event, datas[i], bodies ? rememberPreparedBody({}, bodies[i]) : undefined);
					}
				} finally {
					deliveryAuthorization.finish(fanout);
				}
				return result;
			},
			// The wire-codec registry feeds the production cross-worker relay's binary
			// re-encode. Dev is single-process with no relay and delegates publishWire to
			// JSON, so registration has nothing to drive: a no-op keeps the dev/prod
			// surface in parity (see the contract above) without dead machinery.
			registerWireCodec(wireOrPrefix, maybeWire) {
				validateSchemaVersion((typeof wireOrPrefix === 'string' ? maybeWire : wireOrPrefix)?.schemaVersion);
			},
			batch(messages, options) {
				const { entries, onCommit } = snapshotBatchEntries(messages, options, undefined, wsWrappers);
				if (deliveryAuthorization.deciding) {
					const captured = entries.map(({ topic, event, message, options }) => ({ topic, event, data: message.data, options }));
					captureDeferredBodies(captured, ({ topic, event, data }) => '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":' + envelopeData(data));
					const deferredOpts = onCommit === undefined ? undefined : { onCommit };
					deliveryAuthorization.deferOperation(() => builtinBatch.call(platform, captured, deferredOpts));
					return captured.map((message) => countEgressRecipientsV(message.topic, null) > 0);
				}
				const results = [];
				const bodies = deferredBodies(messages);
				if (bodies) {
					for (let i = 0; i < entries.length; i++) rememberPreparedBody(entries[i].options ??= {}, bodies[i]);
				}
				const fanout = deliveryAuthorization.begin();
				try {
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
						// Each entry carries its own options, exactly as it does through
						// production's batch and the harness's: this method is a loop over
						// independent publishes, so an entry's `jitterMs` is as
						// needed here as it is when the caller publishes directly,
						// and a dev batch delivers the same frame as the same call under
						// `npm start`. Exclusion is not among them: production's batch
						// snapshots seq, relay, compress and jitterMs, and no exclusion,
						// so neither does this.
						results.push(publish(topic, event, data, snap));
					}
					throwCommitErrors(commitErrors);
				} finally {
					deliveryAuthorization.finish(fanout);
				}
				return results;
			},
			send,
			sendTo,
			sendCoalesced(ws, { key, topic, event, data }) {
				// The production queue, drain rules and pressure wait over the ws
				// library transport: a send that meets the delivery policy or the
				// transport's buffer leaves only the newest value per key queued
				// until the frame is written or the policy hands frames on.
				// Names are validated before queueing, as production does.
				const prefix = '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
				let pending = coalescedV.get(ws);
				if (pending === undefined) {
					pending = new CoalescedQueue();
					coalescedV.set(ws, pending);
				}
				if (pending.size >= MAX_COALESCED_KEYS_PER_CONNECTION && !pending.has(key)) {
					pending.dropOldest();
					skippedEvents.lost(ws, ws.getUserData());
				}
				const entry = { topic, event, data, prefix };
				pending.set(key, entry);
				if (pending.awaitingDrain !== true) flushCoalescedV(ws, entry, key);
			},
			relayCoalesced(topic, event, data, coalesceKey, options) {
				const onCommit = readCommitHook(options, 'relayCoalesced');
				// The dev server is one process: there is no sibling worker to relay
				// to, so this validates the names as production does and returns false.
				void data;
				esc(topic);
				esc(event);
				if (coalesceKey != null) void ('' + coalesceKey);
				if (onCommit !== undefined) {
					if (deliveryAuthorization.deciding) deliveryAuthorization.deferOperation(() => onCommit({ relayed: false }));
					else onCommit({ relayed: false });
				}
				return false;
			},
			adviseReconnect(options) {
				// Dev-mode parity with the production platform: advise connected dev
				// clients to reconnect on a jittered schedule, then (default) close them.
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
				let count = 0;
				let asyncAnswers = 0;
				for (const [, wrapped] of wsWrappers) {
					if (filter) {
						const decision = filter(wrapped.getUserData());
						if (decision && typeof decision.then === 'function') {
							containFilterRejection(decision, 'adviseReconnect filter', asyncAnswers++);
							continue;
						}
						if (!decision) continue;
					}
					const result = controlAuthorizedV(wrapped, frame);
					if (result !== 2) bumpOutV(wrapped.getUserData(), frame);
					if (doClose && typeof wrapped.end === 'function') { try { deliveryAuthorization.end(wrapped, 1001, 'Server draining'); } catch { /* already closed */ } }
					count++;
				}
				return count;
			},
			request(ws, event, data, options) {
				return requestSocketV(ws, event, data, options, null);
			},
			get connections() { return connections.size; },
			// The dev server is one process.
			get processId() {
				if (processIdV === null) processIdV = randomUuid();
				return processIdV;
			},
			// Explicit contexts remain available even without a tracing provider.
			get traceContext() { return trace.current(); },
			trace,
			/**
			 * Dev mirror of the production divergence-diagnostic lookup. Dev runs
			 * a single process and records no divergence diagnostics, so every id
			 * answers `undefined`, exactly as production answers an unknown or
			 * expired id.
			 * @param {string} _diagnosticId
			 */
			diagnostic(_diagnosticId) { return undefined; },
			get pressure() {
				// Zero-valued snapshot rather than null so downstream code that
				// destructures `pressure.active` / `.reason` / `.topPublishers`
				// does not crash on field access. No sampler, so the per-topic lookups
				// never have a window to answer from.
				return Object.defineProperties({
					// Permanently null: dev runs no pressure sampler, so these zeros are
					// placeholders and never become readings. An ops dashboard developed
					// against dev therefore sees the same "not sampled yet" state it must
					// handle in production before the first tick, instead of believing
					// this worker measured 0 MB of resident memory.
					sampledAt: null,
					stale: false,
					active: false,
					subscriberRatio: 0,
					publishRate: 0,
					memoryMB: 0,
					reason: 'NONE',
					value: 0,
					psi: null,
					cpuThrottle: null,
					get inflightRequests() { return inflightRequests; },
					baseReason: 'NONE',
					protection: 'normal',
					maxBufferedBytes: 0,
					backpressuredConnections: 0,
					droppedFrames: 0,
					droppedBytes: 0,
					// Shape parity only: dev ENFORCES the egress ceilings but reports
					// inertly (no sampler window), so these zeros are placeholders
					// like the sampled memory and publish rates.
					egress: { deliveries: 0, bytes: 0, refusedTopic: 0, refusedTenant: 0 },
					topPublishers: []
				}, NO_SAMPLER_PUBLISH_RATES);
			},
			get protection() {
				// Dev never engages upgrade admission control, so the protection
				// posture is always inert. A constant `'normal'` mirrors the
				// production getter's resolved value with no work.
				return 'normal';
			},
			get metrics() {
				// The configured/attached registry, or a lazily created built-in
				// registry so `platform.metrics` is never null on any surface.
				return ensureBuiltInMetricsV();
			},
			setMetrics(registry) {
				if (epoch !== platformEpoch || epoch.abandoned) throw new Error('The development handler platform has retired');
				validateMetricsRegistry(registry);
				attachMetricsV(epoch, registry);
			},
			/**
			 * Mirrors the production `metricsSnapshot()`, including custom
			 * instruments registered on the built-in registry.
			 *
			 * @returns {Promise<string>}
			 */
			metricsSnapshot() {
				const active = ensureBuiltInMetricsV();
				const samples = readMetricMirror(epoch.mirror);
				if (isBuiltInMetricsRegistry(active)) {
					const custom = readBuiltInCustomSamples(active);
					for (let i = 0; i < custom.length; i++) samples.push(custom[i]);
				}
				return Promise.resolve(mergeSamples(
					[{ worker: 0, samples }],
					{ expected: 1, degraded: false }
				));
			},
			onPressure(_cb) { return () => {}; },
			onPublishRate(_cb) { return () => {}; },
			async subscribe(ws, topic) {
				const handlers = subscriptionOwner(ws, this, getHandlers);
				// Server-side subscribe with the user's `hooks.ws.subscribe`
				// authorization hook. Same contract as production: returns null
				// on success, denial reason string on failure. Awaits the user
				// hook so async hooks (the idiomatic style for hooks that touch
				// a session store or DB) gate correctly.
				if (!isValidWireTopic(topic, true)) return 'INVALID_TOPIC';
				const ud = ws.getUserData();
				const subs = ud?.[WS_SUBSCRIPTIONS];
				if (!(subs instanceof Set)) return 'INVALID_TOPIC';
				if (isSettledSubscriptionRegistry(subs)) {
					closedWsAbortsV++;
					return null;
				}
				const held = subs.has(topic);
				if (held && !membershipUnconfirmed(ud, topic)) {
					confirmServerGrant(subs, topic);
					return null;
				}
				if (exceedsSubscriptionCap({ held, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) return 'RATE_LIMITED';
				// In-flight authorization is bounded before the hook await, the same
				// bound production applies: pending attempts are live hook work the
				// landed cap cannot see.
				const pending = pendingSubscribeTotal(ud);
				if (!canSubscribeImmediately(topic, handlers, held, pending)) {
					const counted = beginSubscribeCheck(ws, pending);
					if (counted === null) {
						noticeSubscribeLoop();
						return 'RATE_LIMITED';
					}
					// Enrolled, like the wire lanes and like production: a server-side
					// kick racing a server-side join must cancel it, not install the
					// grant a moment after `unsubscribe` answered "nothing to revoke".
					const tokenS = beginPendingSubscribe(ud, topic, held, true);
					let denial;
					try { denial = await runUserSubscribeGateV(ws, topic, handlers, 'platform'); }
					finally { endSubscribeCheck(counted); }
					// A closed socket is a counted abort on the programmatic path.
					if (isSettledSubscriptionRegistry(subs) || (denial !== null && isSubscriptionSettled(ws))) {
						settlePendingSubscribe(ud, topic, tokenS);
						closedWsAbortsV++;
						return null;
					}
					if (denial !== null) {
						// The hook denied, but it may have installed tracked membership
						// (a plugin join) before deciding, and a revocation may have tombstoned
						// this attempt mid-await. Settling blindly here left that membership
						// standing: the held branch below defers to a sibling attempt still in
						// flight, so when that sibling's hook denies too, every attempt leaves
						// through this exit and nothing remains to judge the membership.
						if (settleDeniedSubscribe(ud, topic, tokenS, subs.has(topic)) === 'deny-unwind') {
							unwindRevokedMembership(ws, topic);
							runUnsubscribeHook(subscriptionOwner(ws, this, getHandlers).unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
						}
						return denial;
					}
					// Post-await re-check: a concurrent subscribe may have raced
					// through and already added the topic during the gate await.
					if (subs.has(topic)) {
						// Held is not enough when this attempt was revoked mid-await and
						// its own hook installed the membership (a plugin join): read the
						// provenance, and unwind a grant no live authority backs.
						const heldVerdict = settleHeldSubscribe(ud, topic, tokenS);
						if (heldVerdict === 'ack') { confirmServerGrant(subs, topic); return null; }
						if (heldVerdict === 'deny-unwind') {
							unwindRevokedMembership(ws, topic);
							runUnsubscribeHook(subscriptionOwner(ws, this, getHandlers).unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
						}
						return 'FORBIDDEN';
					}
					if (exceedsSubscriptionCap({ held: subs.has(topic), size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
						// The hook admitted the topic and may have set up state for it (a
						// plugin join, whose tap can take the last slot), so it is told.
						if (settleDeniedSubscribe(ud, topic, tokenS, true) === 'deny-unwind') {
							runUnsubscribeHook(subscriptionOwner(ws, this, getHandlers).unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
						}
						return 'RATE_LIMITED';
					}
					if (!landPendingSubscribe(ws, ud, topic, tokenS)) return 'FORBIDDEN';
				}
				// The socket can close during the hook await. As in production, that
				// is a counted abort with the success-shaped null, not a rejection.
				try { subscribeRecorded(ws, subs, topic); } catch { closedWsAbortsV++; return null; }
				confirmServerGrant(subs, topic);
				addLogicalSubscription(subs, topic, true);
				return null;
			},
			// `opts`, not `options`: the plugin-wide `options` is in scope here, and
			// shadowing it invites a future config read from the caller's object.
			async checkSubscribe(ws, topic, opts) {
				const handlers = subscriptionOwner(ws, this, getHandlers);
				// Pure gate: consult the user's hook chain without subscribing.
				// Same precedence as production (subscribeBatch first, falls
				// back to subscribe). No state mutation, no cap check.
				// Observer-mode callers carry client-named snapshot topics, so their
				// alphabet must match this dev server's wire boundary.
				if (!isValidWireTopic(topic, opts && opts.requireGrant ? ALLOW_NON_ASCII_TOPICS_V : true)) {
					return 'INVALID_TOPIC';
				}
				// `requireGrant` is the observer-lane mode - "may this connection see
				// what it already holds?" - and it must not be the default, because the
				// ordinary use of this method gates BEFORE a grant exists. Same shared
				// predicate as the production runtime: without it, dev would hand out a
				// roster that production denies, and the developer's own manual testing
				// would show the permissive answer.
				const requireGrant = Boolean(opts && opts.requireGrant);
				let observerRequiresMembership = false;
				if (requireGrant) {
					observerRequiresMembership = requiresObserverMembership(handlers.subscribe, handlers.subscribeBatch);
					const granted = observableSubscriptions(ws, topic);
					if (granted === undefined) { closedWsAbortsV++; return 'FORBIDDEN'; }
					if (deniesUngrantedObserve(wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, ws.getUserData()), observerRequiresMembership, granted, topic, ws, opts)) {
						noticeUnheldSnapshot(ws, topic, SUBSCRIBE_AUTHZ_V);
						return 'FORBIDDEN';
					}
				}
				const counted = beginSubscribeCheck(ws);
				if (counted === null) {
					noticeSubscribeLoop();
					return 'RATE_LIMITED';
				}
				let denial;
				try { denial = await askHookAlone(ws, topic, () => runUserSubscribeGateV(ws, topic, handlers, requireGrant ? 'observer' : 'check')); }
				finally { endSubscribeCheck(counted); }
				if (denial !== null) return denial;
				if (requireGrant) {
					// Re-read after the async hook: a grant revoked inside that await must
					// not produce an allow answer after it is gone.
					const granted = observableSubscriptions(ws, topic);
					if (granted === undefined) { closedWsAbortsV++; return 'FORBIDDEN'; }
					if (deniesUngrantedObserve(wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, ws.getUserData()), observerRequiresMembership, granted, topic, ws, opts)) {
						return 'FORBIDDEN';
					}
				}
				return null;
			},
			authorizeWireSubscribe(mode = 'legacy') {
				if (epoch !== platformEpoch || epoch.abandoned) throw new Error('The development handler platform has retired');
				// Mirror production: arm wire-subscribe authorization at runtime.
				if (mode !== 'legacy' && mode !== 'strict') {
					throw new TypeError("authorizeWireSubscribe mode must be 'legacy' or 'strict'");
				}
				const tightened = !SUBSCRIBE_AUTHZ_V || (mode === 'strict' && !SUBSCRIBE_AUTHZ_STRICT_V);
				SUBSCRIBE_AUTHZ_V = true;
				if (mode === 'strict') SUBSCRIBE_AUTHZ_STRICT_V = true;
				if (tightened) {
					for (const raw of connections) {
						const wrapped = wsWrappers.get(raw);
						if (!wrapped) continue;
						recheckWireSubscriptions(wrapped, !SUBSCRIBE_AUTHZ_STRICT_V && hasUserSubscribeHookV(subscriptionOwner(wrapped, this, getHandlers)),
							(topic, ref) => sendDenied(raw, topic, ref, 'FORBIDDEN'));
					}
				}
				return SUBSCRIBE_AUTHZ_STRICT_V ? 'strict' : 'legacy';
			},
			unsubscribe(ws, topic) {
				const ud = ws.getUserData();
				const subs = ud?.[WS_SUBSCRIPTIONS];
				// BEFORE the membership early-return, as production
				// (handler/platform.js) and the in-process server (testing.js) both
				// do. Revoking a topic must release its taps and its write grant
				// whether or not the PRIMARY membership is still present, and an
				// observer socket holds only the derived tap: `cursor.snapshot` and
				// `presence.sync` subscribe `__cursor:{topic}` / `__presence:{topic}`
				// and never the base topic, so an observer's revoke takes the early
				// return and both statements have to run before it.
				//
				// Revoking read access revokes WRITE access with it. The client-driven
				// `game` lane carries no topic and publishes to whatever binding the
				// connection holds, so the revoke clears that binding and a kicked
				// client cannot keep publishing into the room.
				// Cancel any subscribe still parked in its authorization hook, exactly
				// as production and the in-process server do, so a parked subscribe
				// cannot land after the revoke and leave the socket subscribed to a
				// topic it was just removed from.
				const cancelledPendingV = ud ? tombstonePendingSubscribe(ud, topic) : false;
				if (ud && ud[WS_PUBLISH_GRANT] === topic) ud[WS_PUBLISH_GRANT] = undefined;
				// And the observer taps, so a revoked client stops receiving the
				// roster and every peer's cursor position, and stops PUBLISHING
				// cursor frames, because that lane authorizes an outgoing frame by
				// asking whether the socket still holds the tap.
				releaseDerivedSubscriptions(ws, topic);
				// Cancelling an in-flight subscribe IS a removal, so it answers
				// truthfully even when no established membership was present - the
				// same contract production reports.
				if (!(subs instanceof Set) || !subs.has(topic)) return leaveDirect(ws, subs, topic) || cancelledPendingV;
				try { unsubscribeRecorded(ws, subs, topic); } catch { closedWsAbortsV++; return false; }
				removeLogicalSubscription(subs, topic);
				runUnsubscribeHook(subscriptionOwner(ws, this, getHandlers).unsubscribe, ws, topic, { platform: ud[WS_PLATFORM] });
				return true;
			},
			// Client-publish authorization (the `game` lane), mirroring the
			// production platform. A connection is bound to exactly one topic it may
			// publish to via a topicless `game` frame; the wire handler derives the
			// topic from this binding, so a client can never publish to a room it was
			// not granted.
			grantPublish(ws, topic) {
				if (!isValidWireTopic(topic, true)) return false;
				if (reportsClosed(ws)) { closedWsAbortsV++; return false; }
				const ud = ws.getUserData();
				if (!ud) return false;
				ud[WS_PUBLISH_GRANT] = topic;
				return true;
			},
			revokePublish(ws) {
				const ud = ws.getUserData();
				if (!ud || ud[WS_PUBLISH_GRANT] === undefined) return false;
				ud[WS_PUBLISH_GRANT] = undefined;
				return true;
			},
			publishGrant(ws) {
				const ud = ws.getUserData();
				return ud?.[WS_PUBLISH_GRANT] ?? null;
			},
			publishGame(senderWs, topic, event, data, id) {
				if (deliveryAuthorization.deciding) {
					const captured = prepareGamePublish('{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":', event, data, id, false);
					captured.epoch = readPublishEpoch(this, topic, topicEpochValue);
					deliveryAuthorization.deferOperation(() => publishObservedGame(senderWs, topic, event, data, id, captured));
					return { seq: null, delivered: 0 };
				}
				return publishObservedGame(senderWs, topic, event, data, id, null);
			},
			get assertions() {
				// Dev never tracks invariant violations; production exposes a
				// live shared Map of category counts. Return a fresh empty Map
				// per read so downstream diagnostics that iterate or check size
				// see the documented "no violations" state.
				return new Map();
			},
			get closedWsAborts() {
				return closedWsAbortsV;
			},
			introspect() {
				// PII-free transport snapshot, mirroring the production platform over
				// the dev getters (which already return zero-valued / inert shapes).
				// topPublishers is omitted (topic names can embed ids); the dev
				// pressure getter carries no `value`, so it reads as 0.
				const p = platform.pressure;
				return {
					connections: platform.connections,
					closedWsAborts: platform.closedWsAborts,
					protection: platform.protection,
					maxPayloadLength: platform.maxPayloadLength,
					pressure: {
						sampledAt: p.sampledAt ?? null,
						stale: p.stale === true,
						active: p.active,
						reason: p.reason,
						inflightRequests: p.inflightRequests,
						baseReason: p.baseReason,
						protection: p.protection,
						value: p.value ?? 0,
						subscriberRatio: p.subscriberRatio,
						publishRate: p.publishRate,
						memoryMB: p.memoryMB,
						maxBufferedBytes: p.maxBufferedBytes ?? 0,
						backpressuredConnections: p.backpressuredConnections ?? 0,
						droppedFrames: p.droppedFrames ?? 0,
						droppedBytes: p.droppedBytes ?? 0,
						egress: {
							deliveries: p.egress?.deliveries ?? 0,
							bytes: p.egress?.bytes ?? 0,
							refusedTopic: p.egress?.refusedTopic ?? 0,
							refusedTenant: p.egress?.refusedTenant ?? 0
						}
					},
					assertions: Object.fromEntries(platform.assertions)
				};
			},
			subscribers(topic) {
				let count = 0;
				// In the close hook the leaving connection is still in this map, for
				// forEachSubscriber(), but production no longer counts it.
				for (const [ws, topics] of subscriptions) {
					if (topics.has(topic) && ws.readyState === 1) count++;
				}
				return count;
			},
			// The dev plugin runs no boot warmup (it has no readiness lifecycle), so
			// no request is ever synthetic here; the method mirrors production so an
			// app hook that calls it works identically in dev and prod.
			isWarmupRequest(_request) {
				return false;
			},
			// Dev has no readiness route: true while the handler is loaded and its
			// init has finished.
			get ready() {
				return handlersSettled && !handlerFailed;
			},
			// Mirror production's per-subscriber walk over the ws -> Set<topic>
			// map that also backs subscribers(). Passes (ws, userData) so dev
			// exercises the same culling / backpressure call shape as prod.
			// The registry keys are raw transport sockets; hooks receive their
			// cached adapter wrappers and the same user data they expose.
			forEachSubscriber(topic, fn) {
				for (const [ws, topics] of subscriptions) {
					// One that is ending is left out. In its close hook it is closed and
					// visited once more, as in production.
					if (!topics.has(topic) || ws.readyState === 2) continue;
					const wrapped = wsWrappers.get(ws);
					if (wrapped) fn(wrapped, wrapped.getUserData());
				}
			},
			// Broadcast-request to every local subscriber of `topic`, mirroring
			// production platform.requestTopic; partial success per subscriber.
			requestTopic(topic, event, data, options) {
				const targets = [];
				for (const [ws, topics] of subscriptions) {
					if (!topics.has(topic) || ws.readyState !== 1) continue;
					const wrapped = wsWrappers.get(ws);
					if (wrapped) targets.push(wrapped);
				}
				let requests;
				const fanout = deliveryAuthorization.begin();
				try {
					requests = targets.map((ws) =>
						requestSocketV(ws, event, data, options, topic)
							.then((reply) => ({ ok: true, reply }))
							.catch((err) => ({ ok: false, error: (err && err.message) ? err.message : String(err) })));
				} finally {
					deliveryAuthorization.finish(fanout);
				}
				return Promise.all(requests);
			},
			// The same value is installed as WebSocketServer.maxPayload below, so
			// application sizing logic observes the limit the dev server enforces.
			get maxPayloadLength() { return MAX_PAYLOAD_LENGTH_V; },
			// `ws` library exposes `bufferedAmount` as a property, not a method.
			// Wrap so the surface matches production exactly.
			bufferedAmount(ws) {
				try {
					const raw = /** @type {any} */ (ws);
					const held = deliveryAuthorization.pendingBytes(ws);
					if (typeof raw.getBufferedAmount === 'function') return raw.getBufferedAmount() + held;
					return (typeof raw.bufferedAmount === 'number' ? raw.bufferedAmount : 0) + held;
				} catch { return 0; }
			},
			topic: createTopicHelperCache((topic, event, data, options) => epoch.platform.publish(topic, event, data, options)),
			/**
			 * Current generation of a topic's seq space, mirroring production.
			 * Single dev process: every topic shares the one process generation,
			 * so a resume hook compares this to the client's presented epoch to
			 * gap-fill on a match or cold-rehydrate on a mismatch.
			 * @param {string} name
			 * @returns {number}
			 */
			topicEpoch(name) {
				return topicEpochValue(name);
			},
			/** Mirrors production bumpTopicEpoch: mint through the one shared epoch module. */
			bumpTopicEpoch(topic) { return mintTopicEpoch(topic); },

			// Clock and RNG, mirroring production. Both surfaces read through the
			// same injectable runtime module, so dev and prod share one swappable
			// source a controlled harness can seed.
			now: now,
			monotonic: monotonicNow,
			random: {
				float: randomFloat,
				u32: randomU32,
				uuid: randomUuid,
				bytes: randomBytes
			},
			// Causal stamp, mirroring production. Only read when an event needs a
			// causal stamp, so the per-publish hot path is untouched in dev too.
			hlc: devHlc
		};
		// Expose the owning dev-lifecycle token before builtinKeys is captured so
		// replacePlatform never copies a retired epoch's owner onto a new epoch,
		// while Object.create(platform) child platforms inherit this getter.
		Object.defineProperty(platform, DEV_LIFECYCLE_OWNER, {
			get() { return epoch.owner; },
			enumerable: false,
			configurable: false
		});
		// Captured at platform construction so deferred replay never re-enters a
		// caller-installed external-bus wrapper on this epoch's platform.
		const builtinSendWire = platform.sendWire;
		const builtinPublishWireBatch = platform.publishWireBatch;
		const builtinBatch = platform.batch;

		// The one platform object of this instance: init, the hooks' platforms
		// and globalThis.__uws_dev_platform all reach it. It records the key of
		// every property written while that instance's init context is current;
		// reads and calls pass through, only a write runs the trap.
		epoch.target = platform;
		epoch.platform = new Proxy(platform, {
			defineProperty(target, key, descriptor) {
				const defined = Reflect.defineProperty(target, key, descriptor);
				if (defined) {
					const init = initContext.getStore();
					if (init?.epoch === epoch) init.written.add(key);
				}
				return defined;
			}
		});
		// The built-in methods as created, to tell an application wrapper apart.
		// Read from descriptors, so no getter runs.
		epoch.pristine = new Map(Object.entries(Object.getOwnPropertyDescriptors(platform))
			.filter(([, descriptor]) => typeof descriptor.value === 'function')
			.map(([key, descriptor]) => [key, descriptor.value]));
		platformOwners.set(platform, epoch);
		platformOwners.set(epoch.platform, epoch);
		return epoch;
	}

	// Built-in methods an application replaced on a platform it retired.
	function wrappedBuiltins(epoch) {
		const wrapped = [];
		for (const [key, value] of epoch.pristine) {
			const descriptor = Reflect.getOwnPropertyDescriptor(epoch.platform, key);
			if (descriptor && 'value' in descriptor && descriptor.value !== value) wrapped.push(key);
		}
		return wrapped;
	}

	const warnedDroppedWrappers = new Set();
	// A wrapper installed behind a once-only module or global flag decorates the
	// first platform only; every later instance gets fresh built-ins. Say so
	// once per method when an instance retires without the wrapper its
	// predecessor carried.
	function warnDroppedWrappers(instance) {
		if (!instance?.wrappedBefore?.length || instance.epoch.abandoned) return;
		const kept = new Set(wrappedBuiltins(instance.epoch));
		for (const key of instance.wrappedBefore) {
			if (kept.has(key) || warnedDroppedWrappers.has(key)) continue;
			warnedDroppedWrappers.add(key);
			console.warn('[adapter-uws] Development platform method ' + key + ' was wrapped by an earlier handler instance but not by the one that just retired. Each instance starts with fresh built-in methods; if the wrapper should still apply, install it in every init, guarded by a WeakSet keyed by the platform rather than by a module or global flag.');
		}
	}

	// A handler reload can happen while HTTP responses are still streaming.
	let inflightRequests = 0;
	let platformEpoch = createPlatformEpoch();
	// Deny until configureServer knows whether a handler file exists.
	platformEpoch.handlers = retiredHandlers;
	let platform = platformEpoch.platform;
	const builtinKeys = new Set(Reflect.ownKeys(platform));

	function installEpoch(epoch) {
		const previous = platform;
		detachPluginMetricMirror(platformEpoch.metrics, platformEpoch.mirror);
		epoch.handlers = retiredHandlers;
		deliveryAuthorization.reset();
		deliveryObserver.reset();
		resetWirePolicy();
		platformEpoch = epoch;
		platform = epoch.platform;
		if (globalThis.__uws_dev_platform === previous) globalThis.__uws_dev_platform = platform;
	}

	function resetPlatform(instance) {
		if (instance.epoch !== platformEpoch) return false;
		// The abandoned platform keeps denying, also while a late shutdown runs.
		instance.epoch.abandoned = true;
		instance.epoch.handlers = retiredHandlers;
		installEpoch(createPlatformEpoch());
		return true;
	}

	// Each handler instance gets its own platform object. A retired instance's
	// platform is replaced with fresh built-ins, so wrappers installed on them
	// at any time never stack across reloads. Custom properties carry over as
	// shared state, except those the retiring instance's init wrote, itself or
	// through anything it started: the next init writes its own, so a registry
	// an init creates and appends to holds only the live instance's entries.
	function replacePlatform(instance) {
		if (instance.epoch !== platformEpoch) return;
		const epoch = createPlatformEpoch();
		const previous = instance.epoch.platform;
		epoch.carried = [];
		for (const key of Reflect.ownKeys(previous)) {
			if (builtinKeys.has(key) || instance.written?.has(key)) continue;
			const descriptor = Reflect.getOwnPropertyDescriptor(previous, key);
			Reflect.defineProperty(epoch.target, key, descriptor);
			const size = 'value' in descriptor ? registrySize(descriptor.value) : null;
			if (size !== null) epoch.carried.push({ key, value: descriptor.value, size });
		}
		installEpoch(epoch);
	}

	const warnedRegistries = new Set();
	// A registry that carried over and grew again before the next instance
	// finished initializing keeps entries from every instance so far when
	// handler code adds to it. Say so once per key; route code may be the one
	// adding, so the advice is conditional.
	function warnGrownRegistries(instance) {
		for (const { key, value, size } of instance.epoch.carried ?? []) {
			if (warnedRegistries.has(key)) continue;
			const descriptor = Reflect.getOwnPropertyDescriptor(instance.epoch.platform, key);
			if (!descriptor || descriptor.value !== value || !(registrySize(value) > size)) continue;
			warnedRegistries.add(key);
			console.warn('[adapter-uws] Development platform property ' + String(key) + ' carried over from a retired handler instance and grew again before the next instance finished initializing. A registry kept on the platform across reloads keeps the entries of every instance; if handler code adds to it, create it in init, whose writes stay with their instance, or empty it in shutdown.');
		}
	}


	// Expose platform globally so hooks/load functions can access it in dev
	globalThis.__uws_dev_platform = platform;

	/** @type {Promise<void>} */
	let handlerReady = Promise.resolve();
	let handlersSettled = true;
	const handlerWaiters = new Set();
	let lifecycleState;
	const environmentStates = new WeakMap();
	const connectionClosers = new WeakMap();
	let useEnvironmentRunner = false;
	const reloadModuleId = '\0svelte-adapter-uws:reload';
	const reloadEvent = 'svelte-adapter-uws:reload';

	/** @type {import('vite').ViteDevServer | null} */
	let viteServer = null;
	let loadDevModule;

	/** @type {string | null} Resolved absolute path of the WS handler file */
	let resolvedHandlerPath = null;

	/** True when a handler file was found but failed to load - reject upgrades */
	let handlerFailed = false;

	/** True once a handler module has loaded and applied at least once. A later
	 *  failure is then a reload of a working handler; until it flips, every
	 *  failed load attempt - including retries on module-graph changes - is
	 *  still the initial load, and no previous handler exists to keep serving. */
	let handlerEverLoaded = false;

	/**
	 * @param {unknown} ref
	 * @returns {ref is number | string}
	 */
	function hasRefValue(ref) {
		return typeof ref === 'number' || typeof ref === 'string';
	}

	/**
	 * Run the user's subscribe-hook chain for a single topic, mirroring
	 * production: subscribeBatch wins if exported, else fall back to
	 * subscribe. Used by platform.subscribe, platform.checkSubscribe, and
	 * the wire-level single-subscribe path.
	 *
	 * @param {object} wrapped
	 * @param {string} topic
	 * @returns {Promise<string | null>}
	 */
	async function runUserSubscribeGateV(wrapped, topic, handlers = userHandlers, lane = 'wire', hooks = readSubscribeHooks(handlers)) {
		let hookTopic = topic;
		if (hasMatchingPrefixSubscribeGate(topic)) {
			const allowNonAscii = lane === 'platform' || lane === 'check' ? true : ALLOW_NON_ASCII_TOPICS_V;
			const prefixResult = await runPrefixSubscribeGate(wrapped, topic, lane, reportSubscribeHookError, allowNonAscii);
			if (prefixResult.denial !== null) return prefixResult.denial;
			if (isSubscriptionSettled(wrapped)) return 'FORBIDDEN';
			hookTopic = prefixResult.topic;
		}
		const authorizationOnly = lane === 'observer' ? true : undefined;
		// See runUserSubscribeGate in the runtime: a turn of its own for the batch hook.
		if (hooks.subscribeBatch) await null;
		const batchDenials = await runSubscribeBatchHook(handlers, hooks, wrapped, [hookTopic], hookTopic === topic ? undefined : [topic], authorizationOnly);
		if (batchDenials !== null) {
			return batchDenials[hookTopic] ?? null;
		}
		return await runSubscribeHook(handlers, hooks, wrapped, hookTopic, topic, authorizationOnly);
	}

	const CONTROL_DELIVERED_V = 0;
	const CONTROL_REFUSED_V = 1;
	const CONTROL_GONE_V = 2;

	/**
	 * @param {import('ws').WebSocket} ws
	 * @param {string} topic
	 * @param {number | string | null} ref
	 * @returns {0 | 1 | 2}
	 */
	function sendSubscribedV(ws, topic, ref) {
		answerEarlyRequests(/** @type {any} */ (ws).__userData, topic);
		if (ref === null) return CONTROL_DELIVERED_V;
		// Mirror production: carry the topic's current generation on the ack so
		// a later resume can detect a reset seq space. The dev process shares
		// the one process-generation value across every topic via the dev
		// platform's topicEpoch.
		let epoch;
		try {
			epoch = typeof platform.topicEpoch === 'function' ? platform.topicEpoch(topic) : processEpoch();
		} catch {
			epoch = processEpoch();
		}
		return sendControlV(ws, JSON.stringify({ type: 'subscribed', topic, ref, epoch }));
	}

	/**
	 * @param {import('ws').WebSocket} ws
	 * @param {unknown} topic
	 * @param {number | string | null} ref
	 * @param {string} reason
	 * @returns {0 | 1 | 2}
	 */
	function sendDenied(ws, topic, ref, reason) {
		if (ref !== null && joinedByServer(/** @type {any} */ (ws).__userData, topic)) return sendSubscribedV(ws, topic, ref);
		const wrapped = wsWrappers.get(ws);
		if (wrapped) noteRefusedSubscribe(wrapped);
		if (ref === null) return CONTROL_DELIVERED_V;
		const wireTopic = typeof topic === 'string' ? topic : '';
		return sendControlV(ws, JSON.stringify({ type: 'subscribe-denied', topic: wireTopic, ref, reason }));
	}

	/**
	 * Send a control frame against this connection's egress budget, mirroring
	 * handler/control-egress.js.
	 *
	 * The control channel amplifies - a client names a topic in a few bytes and
	 * is answered with a whole frame - so it is bounded per connection here too,
	 * and a connection over the bound is cut with the same 4429. The ceiling and
	 * the code come from the shared module rather than being spelled again,
	 * because two spellings of one ceiling is how these surfaces drift.
	 *
	 * Only frames the server sends BECAUSE the client asked reach this. The dev
	 * plugin's application publishes and sends call `ws.send` directly and are
	 * never charged here, exactly as in production.
	 *
	 * @param {import('ws').WebSocket} ws
	 * @param {string | Uint8Array} payload
	 * @param {boolean} [binary]
	 * @returns {0 | 1 | 2}
	 */
	function sendControlV(ws, payload, binary = false) {
		const ud = /** @type {any} */ (ws).__userData;
		if (!chargeControlV(ud, payload, () => endDevSocket(ws, CONTROL_FLOOD_CLOSE_CODE, 'control frame budget exhausted'), binary)) return CONTROL_GONE_V;
		if (ws.readyState !== 1) return CONTROL_GONE_V;
		const result = controlAuthorizedV(wsWrappers.get(ws) || ws, payload, binary);
		if (result !== 2) {
			bumpOutV(ud, payload);
			return CONTROL_DELIVERED_V;
		}
		return ws.readyState !== 1 ? CONTROL_GONE_V : CONTROL_REFUSED_V;
	}

	/** As production's sendLeaseGrant: a refused window is sent again by sendOwedLeaseV. */
	function sendLeaseGrantV(ws, frame = leaseGrantFrame(DEFAULT_GRANT.requestCount, DEFAULT_GRANT.ttlMs)) {
		if (sendControlV(ws, frame) !== CONTROL_REFUSED_V) return;
		const wrapped = wsWrappers.get(ws);
		owedLeasesV.set(wrapped, ws);
		if (!deliveryAuthorization.armed) skippedEvents.kept(wrapped);
	}

	function sendOwedLeaseV(wrapped) {
		const ws = owedLeasesV.get(wrapped);
		if (ws === undefined) return;
		owedLeasesV.delete(wrapped);
		sendLeaseGrantV(ws);
	}

	/**
	 * The same budgeted control send for a caller that holds the connection
	 * WRAPPER rather than the raw socket - the ingress routes and the message
	 * admission refusal, which run against the uWS-shaped handle so they can be
	 * shared with the other surfaces.
	 * @param {any} wrapped
	 * @param {string} payload
	 */
	function sendControlWrappedV(wrapped, payload) {
		const ud = wrapped.getUserData();
		if (!chargeControlV(ud, payload, () => wrapped.end(CONTROL_FLOOD_CLOSE_CODE, 'control frame budget exhausted'))) return;
		try { if (controlAuthorizedV(wrapped, payload) !== 2) bumpOutV(ud, payload); } catch {}
	}

	/**
	 * Charge one control frame to the connection's window. False means the frame
	 * must not be sent: the connection was cut here, or had been cut already.
	 * @param {any} ud
	 * @param {string | Uint8Array} payload
	 * @param {() => void} cut
	 * @param {boolean} [binary]
	 */
	function chargeControlV(ud, payload, cut, binary = false) {
		if (!ud) return true;
		let budget = ud[WS_CONTROL_BUDGET];
		if (budget === null) return false;
		if (budget === undefined) {
			budget = createByteBudget(MAX_CONTROL_EGRESS_BYTES, CONTROL_EGRESS_WINDOW_MS, monotonicNow);
			ud[WS_CONTROL_BUDGET] = budget;
		}
		const frameBytes = binary ? /** @type {Uint8Array} */ (payload).byteLength : controlFrameBytes(/** @type {string} */ (payload));
		if (!budget(frameBytes)) {
			ud[WS_CONTROL_BUDGET] = null;
			try { cut(); } catch {}
			return false;
		}
		return true;
	}

	/**
	 * Extract handler functions from a loaded module.
	 * @param {Record<string, any>} mod
	 */
	function extractHandlers(mod) {
		// Same refusal as the production startup: a DEFINED non-function
		// egressTenantOf must not read as "no resolver", which would stand
		// every tenant ceiling down in silence while dev looks healthy.
		if (mod.egressTenantOf !== undefined && mod.egressTenantOf !== null && typeof mod.egressTenantOf !== 'function') {
			throw new TypeError(
				'the egressTenantOf export must be a function (topic) => tenantId | null; got ' + typeof mod.egressTenantOf
			);
		}
		if (!loadTimeExports.has(mod)) {
			loadTimeExports.set(mod, {
				authenticate: typeof mod.authenticate === 'function',
				egressTenantOf: typeof mod.egressTenantOf === 'function' ? mod.egressTenantOf : null
			});
		}
		return mod;
	}

	function setHandlerReady(ready) {
		handlerReady = ready;
		handlersSettled = false;
		void ready.then(() => { if (ready === handlerReady) handlersSettled = true; });
		for (const notify of handlerWaiters) notify();
		handlerWaiters.clear();
	}

	async function waitForHandlers() {
		while (!handlersSettled) {
			const ready = handlerReady;
			let notify;
			const changed = new Promise(resolve => { notify = resolve; });
			handlerWaiters.add(notify);
			try {
				// A superseded import can stay pending forever. Wake existing requests
				// when the generation changes instead of waiting for that import.
				await Promise.race([ready, changed]);
			} finally {
				handlerWaiters.delete(notify);
			}
			if (ready === handlerReady) break;
		}
		return { instance: lifecycleState?.active, handlers: userHandlers };
	}

	// Whether the instance a request started with still serves. A reload that
	// resolves to the module already loaded keeps the instance, so a request in
	// flight across it continues.
	function currentHandlers(state, snapshot) {
		return handlersSettled && lifecycleState === state && !state.closed &&
			state.active === snapshot.instance && userHandlers === snapshot.handlers;
	}

	// The same, for a request that already ran application code: a reload in
	// progress is waited for, so only an instance it actually replaced refuses.
	async function stillCurrent(state, snapshot) {
		if (!handlersSettled) await waitForHandlers();
		return currentHandlers(state, snapshot);
	}

	function advanceGeneration(state) {
		state.initRetry = null;
		return ++state.generation;
	}

	function isCurrent(state, generation) {
		return lifecycleState === state && !state.closed && state.generation === generation;
	}

	function enqueueLifecycle(state, operation) {
		state.queue = state.queue.then(operation, operation);
		return state.queue;
	}

	async function runLifecycleHook(instance, hook) {
		if (typeof instance.handlers[hook] !== 'function') return;
		const context = { platform: instance.platform };
		if (hook === 'shutdown' && typeof instance.handlers.dispose === 'function') context.deferDispose = true;
		const ready = () => hook === 'dispose' ? closeHooksSettled(instance.handlers) : Promise.resolve();
		const call = () => ready().then(() => instance.handlers[hook](context));
		const runHook = hook === 'init' ? () => initContext.run(instance, call) : call;
		const running = devLifecycle.run(instance.owner, runHook);
		if (hook === 'init') {
			instance.initializing = running;
			const settle = () => {
				instance.initSettled = true;
				warnGrownRegistries(instance);
			};
			void running.then(settle, settle);
		}
		let timer;
		try {
			await Promise.race([running, new Promise((resolve, reject) => {
				timer = setTimeout(() => {
					const reset = resetPlatform(instance);
					const advice = reset ? ' Dev platform state was reset. Restart the dev process if initialization relies on state outside the platform.' : '';
					if (hook !== 'init') {
						// The adapter deadline ends the wait. Only a rejection from the
						// application hook belongs to the shutdown-failure reporter.
						try {
							console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.WS_SHUTDOWN_HOOK_UNSETTLED,
								'30 seconds in the development server.' + advice));
						} catch { /* a console failure cannot keep the retired instance alive */ }
						resolve();
						return;
					}
					const error = new Error('WebSocket init hook did not finish within 30 seconds.' + advice);
					console.error('[adapter-uws] ' + error.message + ' Its cleanup will run if initialization finishes later.');
					reject(error);
				}, lifecycleTimeout);
				timer.unref?.();
			})]);
		} finally { clearTimeout(timer); }
	}

	async function shutdownInstance(instance, state) {
		if (!instance || instance.stopped) return;
		instance.stopped = true;
		const cleanup = async () => {
			if (!instance.epoch.abandoned) instance.epoch.handlers = instance.handlers;
			// The sockets of a retired instance are closed by now, so nothing runs
			// between its two teardown hooks here.
			for (const hook of ['shutdown', 'dispose']) {
				try { await runLifecycleHook(instance, hook); }
				catch (error) { instance.cleanupFailed = true; reportShutdownHookError(error); }
			}
			if (instance.epoch.handlers === instance.handlers) instance.epoch.handlers = retiredHandlers;
			replacePlatform(instance);
		};
		if (instance.initializing && !instance.initSettled) {
			// A timed-out init can still acquire resources when its await ends.
			// Queue cleanup on the lifecycle queue once that invocation settles so
			// it does not overlap another hook and a later reload waits for it.
			const runLate = () => {
				const pending = state ? enqueueLifecycle(state, cleanup) : cleanup();
				void pending.catch(() => {});
			};
			void instance.initializing.then(runLate, runLate);
			return;
		}
		await cleanup();
	}

	async function retireHandlers(state) {
		const previous = state.active;
		state.active = null;
		warnDroppedWrappers(previous);
		if (lifecycleState === state) {
			const sockets = [...connections];
			let timer;
			const closed = Promise.all(sockets.map(ws => new Promise(resolve => {
				if (ws.readyState === 3) { resolve(); return; }
				ws.once('close', resolve);
				endDevSocket(ws, 1012, 'Handler reloaded');
			})));
			try {
				await Promise.race([closed, new Promise(resolve => {
					timer = setTimeout(() => {
						for (const ws of sockets) {
							ws.terminate();
							connectionClosers.get(ws)?.(1006, Buffer.alloc(0));
						}
						resolve();
					}, 5000);
					timer.unref?.();
				})]);
			} finally { clearTimeout(timer); }
			userHandlers = {};
			reportAttributionFailureV.reset();
		}
		await shutdownInstance(previous, state);
	}

	function stopLifecycle(state) {
		if (!state) return Promise.resolve();
		if (state.stopping) return state.stopping;
		state.closed = true;
		releaseAdvertisedReplayAuthority(state);
		state.startupUpdate?.release();
		state.runnerLoads?.clear();
		state.supersededFetches?.clear();
		state.repairRunnerGraph = false;
		state.repairLegacyGraph = false;
		state.awaitingLegacyRepair = false;
		state.repairBroadcast = false;
		state.started = false;
		state.activeLoad = null;
		state.activeDeps = null;
		state.reconcilingSplits?.clear();
		if (state.legacyUpdateWaiters?.size) {
			for (const wake of state.legacyUpdateWaiters) wake();
			state.legacyUpdateWaiters.clear();
		}
		advanceGeneration(state);
		// A Vite hook that fails to come off must not keep the handler from
		// retiring, nor escape the server's close listener.
		for (const release of [state.disconnect, state.closeFetchWatch, state.closeEvaluatedWatch, state.closeTransformWatch, state.closeLegacyUrlWatch, state.closeLegacyInvalidation, state.closeWatcherGraphs, state.closeHandlerWatch, state.cancelListening]) {
			try { release?.(); }
			catch (error) { console.error('[adapter-uws] Detaching the development reload hooks failed:', error); }
		}
		if (lifecycleState === state) {
			handlerFailed = true;
			setHandlerReady(Promise.resolve());
		}
		state.stopping = enqueueLifecycle(state, () => retireHandlers(state));
		return state.stopping;
	}

	// A rejected configureServer can leave the caller without a server to
	// close. Keep the setup's own state even if a replacement starts first.
	function withStartupCleanup(configure) {
		return async function configureServer(server) {
			const startup = {};
			try { return await configure.call(this, server, startup); }
			catch (error) {
				await stopLifecycle(startup.state);
				throw error;
			}
		};
	}

	// Send our own graph-repair full-reload without re-marking unrelated
	// concurrent HTTP fetches in sendWithReload (which would livelock under
	// continuous HTTP traffic).
	function sendRepairReload(state) {
		const environment = state.server.environments.ssr;
		state.repairBroadcast = true;
		try { environment.hot.send({ type: 'full-reload' }); }
		finally { state.repairBroadcast = false; }
	}

	// Capture in-flight ModuleRunner fetches superseded by an invalidation.
	// Reloads that start before those fetches finish can join them through
	// concurrentModuleNodePromises and receive stale dependency namespaces;
	// rebuilding once after they settle converges HTTP and WebSocket onto one
	// fresh graph without matching only by entry namespace identity.
	// `only` picks fetches by their URL, all of them when it is left out.
	function markSupersededFetches(state, runner, only) {
		const fetches = runner?.concurrentModuleNodePromises;
		if (!(fetches instanceof Map) || fetches.size === 0) return false;
		const superseded = state.supersededFetches ??= new Set();
		let marked = false;
		for (const [url, promise] of fetches.entries()) {
			if (only && !only(url)) continue;
			marked = true;
			if (superseded.has(promise)) continue;
			superseded.add(promise);
			void promise.finally(() => {
				superseded.delete(promise);
				if (!useEnvironmentRunner && superseded.size === 0 && !state.closed &&
					!state.currentLoad && !state.awaitingLegacyRepair && state.repairLegacyGraph) {
					settleLegacyLoad(state, null, state.generation);
				}
			}).catch(() => {});
		}
		if (!marked) return false;
		if (useEnvironmentRunner) state.repairRunnerGraph = true;
		else state.repairLegacyGraph = true;
		return true;
	}

	function collectEvaluatedDeps(runner, state) {
		const evaluated = runner?.evaluatedModules;
		if (!evaluated) return null;
		const deps = new Map();
		const queue = [];
		const pushFor = (file, id) => {
			let found = false;
			if (id) {
				const byId = evaluated.getModuleById?.(viteFile(id));
				if (byId) { queue.push(byId); found = true; }
				const byUrl = evaluated.getModuleByUrl?.(viteFile(id));
				if (byUrl) { queue.push(byUrl); found = true; }
			}
			if (!found && file) {
				const keys = process.platform === 'win32'
					? new Set([viteFile(file), viteFile(diskSpelling(file))])
					: [viteFile(file)];
				for (const key of keys) {
					for (const node of evaluated.getModulesByFile?.(key) ?? []) queue.push(node);
				}
			}
		};
		if (state.path) pushFor(state.path, handlerImport(state) + state.handlerQuery);
		if (state.metrics) pushFor(state.metrics, state.metricsId);
		const seen = new Set();
		while (queue.length) {
			const node = queue.pop();
			if (!node || seen.has(node)) continue;
			seen.add(node);
			if (node.id) deps.set(node.id, node.exports);
			for (const importedId of node.imports ?? []) {
				const next = evaluated.getModuleById?.(importedId);
				if (next) queue.push(next);
			}
		}
		return deps.size ? deps : null;
	}

	function reconcileSplitNodes(state, nodes) {
		const ssrGraph = state.server.environments?.ssr?.moduleGraph ?? state.server.moduleGraph;
		if (!ssrGraph) { void reloadHandlers(state); return; }
		const splitMods = new Set();
		let canReuseShared = nodes.length > 0;
		for (const node of nodes) {
			const serverMod = node.id ? ssrGraph.getModuleById?.(node.id) : null;
			if (!serverMod?.transformResult) { canReuseShared = false; break; }
			splitMods.add(serverMod);
		}
		const importersToInvalidate = new Set();
		if (canReuseShared) {
			for (const node of nodes) {
				const serverMod = ssrGraph.getModuleById(node.id);
				for (const importer of serverMod.importers ?? []) importersToInvalidate.add(importer);
				for (const importerId of node.importers ?? []) {
					const importerMod = ssrGraph.getModuleById?.(importerId);
					if (importerMod) importersToInvalidate.add(importerMod);
				}
			}
			// Circular imports can lead ssrGraph.invalidateModule back into a
			// split module itself, clearing its cached transformResult; fall
			// back to a clean full rebuild when any cycle reaches splitMods.
			const visited = new Set();
			const stack = [...importersToInvalidate];
			while (stack.length) {
				const current = stack.pop();
				if (!current || visited.has(current)) continue;
				if (splitMods.has(current)) { canReuseShared = false; break; }
				visited.add(current);
				for (const importer of current.importers ?? []) stack.push(importer);
			}
		}
		if (canReuseShared) {
			const seen = new Set();
			for (const importer of importersToInvalidate) ssrGraph.invalidateModule(importer, seen);
			void reloadHandlers(state);
			return;
		}
		ssrGraph.invalidateAll();
		if (useEnvironmentRunner && state.runnerReloadConnected) sendRepairReload(state);
		else void reloadHandlers(state);
	}

	// Vite 6 drops a transform that starts in the millisecond its module was
	// invalidated in, and the runner evaluates a module whose transform was
	// dropped again on its next import. A framework that invalidates a module
	// and imports it right away would hold another instance than HTTP routes
	// do. Later majors never give two events one timestamp.
	function keepSsrTransforms(environment, state) {
		const { transformRequest, moduleGraph } = environment;
		async function transformAfterInvalidation(url, ...args) {
			const node = await moduleGraph.getModuleByUrl(url);
			while (node && Date.now() === node.lastInvalidationTimestamp) await new Promise(resolve => setTimeout(resolve, 1));
			return transformRequest.call(this, url, ...args);
		}
		environment.transformRequest = transformAfterInvalidation;
		state.closeTransformWatch = () => {
			if (environment.transformRequest === transformAfterInvalidation) environment.transformRequest = transformRequest;
		};
	}

	function waitLegacyUpdatesIdle(state) {
		if (useEnvironmentRunner || state.legacyUpdates <= 0) return Promise.resolve();
		const waiters = state.legacyUpdateWaiters ??= new Set();
		return new Promise(resolve => waiters.add(resolve));
	}

	// Observe evaluatedModules invalidations on Vite's SSR runner (both the
	// Kit 3 environment runner and the Kit 2 compatibility runner). A racing
	// HTTP import can settle with `invalidate: true` after the handler already
	// bound to an earlier evaluation of a shared dependency, leaving HTTP and
	// WebSocket on two namespaces until the handler rebinds to the live one.
	function watchEvaluatedModules(server, state) {
		const runner = useEnvironmentRunner ? server.environments?.ssr?.runner : server._ssrCompatModuleRunner;
		const evaluated = runner?.evaluatedModules;
		if (!evaluated || typeof evaluated.invalidateModule !== 'function' || state.watchedEvaluated === evaluated) return;
		state.closeEvaluatedWatch?.();
		const graph = server.environments?.ssr?.moduleGraph;
		const cachedModule = runner.cachedModule;
		const verifiedFiles = new WeakSet();
		function joinKnownModule(url, importer) {
			// Vite tracks pending metadata by the requested URL. A file path
			// used by HTTP and its SSR dependency URL can otherwise fetch and
			// invalidate the same module twice before either transform settles.
			if (typeof url === 'string' && !/[?#]/.test(url) && !url.startsWith('/@id/') && path.isAbsolute(url)) {
				const known = graph.urlToModuleMap?.get(url) ?? graph.getModuleById?.(url);
				const canonical = known?.url;
				const isWinDrive = process.platform === 'win32' && typeof canonical === 'string' && /^[a-zA-Z]:\/(?!\/)/.test(canonical);
				if (known?.file && known.id === known.file && path.isAbsolute(known.file) && !known.file.startsWith('/@') &&
					typeof canonical === 'string' && !canonical.startsWith('/@id/') && !/[?#]/.test(canonical) &&
					((canonical.startsWith('/') && !canonical.startsWith('//')) || isWinDrive)) {
					// A drive path with an importer reads like a bare specifier to Vite.
					const key = isWinDrive ? '/@fs/' + canonical : canonical;
					if (key !== url && !verifiedFiles.has(known)) {
						try { if (statSync(known.file).isFile()) verifiedFiles.add(known); } catch { /* leave virtual or missing modules to Vite */ }
					}
					if (verifiedFiles.has(known)) url = key;
				}
			}
			return cachedModule.call(this, url, importer);
		}
		if (graph && typeof cachedModule === 'function') runner.cachedModule = joinKnownModule;
		const environment = server.environments?.ssr;
		const fetchModule = environment?.fetchModule;
		const ownsNode = node => !state.closed && lifecycleState === state && state.server.config.server.hmr !== false && !!node?.id &&
			(state.activeLoad?.generation === state.generation ||
				(state.activeDepsGeneration === state.generation && state.activeDeps?.has(node.id)));
		// The handler binding each invalidating fetch started under. A fetch
		// that started before the handler bound its dependencies can settle
		// as a racing re-evaluation; one that started after it is a newer
		// evaluation someone imported on purpose, such as a plugin reloading
		// its own virtual module.
		const fetchBindings = new Map();
		async function joinIdenticalLeafFetch(url, ...args) {
			const binding = state.depsBinding;
			const result = await fetchModule.call(this, url, ...args);
			if (result?.invalidate !== true) return result;
			if (typeof result.id === 'string') fetchBindings.set(result.id, binding);
			if (!ownsNode(result)) return result;
			const graphNode = graph.getModuleById?.(result.id) ?? graph.urlToModuleMap?.get(result.url);
			const leaf = !!graphNode && (graphNode.importedModules?.size ?? 0) === 0 && (graphNode.dynamicImportedModules?.size ?? 0) === 0;
			const current = leaf && evaluated.getModuleById?.(result.id);
			const promise = current?.promise;
			if (!promise || current.meta?.code !== result.code) return result;
			let fulfilled = false;
			try { await promise; fulfilled = true; } catch { /* a rejected evaluation must run again */ }
			if (fulfilled && ownsNode(current) && current.promise === promise && current.meta?.code === result.code) {
				fetchBindings.delete(result.id);
				return { ...result, invalidate: false };
			}
			return result;
		}
		if (typeof fetchModule === 'function') environment.fetchModule = joinIdenticalLeafFetch;
		const originalInvalidate = evaluated.invalidateModule;
		function invalidateModule(node) {
			const previousExports = node?.exports;
			const fetchBinding = node?.id ? fetchBindings.get(node.id) : undefined;
			if (node?.id) fetchBindings.delete(node.id);
			if (node?.promise && !node.evaluated) outliveEvaluation(node);
			const result = originalInvalidate.call(this, node);
			if (state.closed || lifecycleState !== state || !node?.id) return result;
			const activeLoad = state.activeLoad;
			if (activeLoad && activeLoad.generation === state.generation) {
				if (activeLoad.seenInvalidations.has(node.id)) activeLoad.splitNodes.add(node);
				else activeLoad.seenInvalidations.add(node.id);
				return result;
			}
			if (previousExports !== undefined && state.activeDepsGeneration === state.generation &&
				state.activeDeps?.get(node.id) === previousExports && fetchBinding !== state.depsBinding) {
				const generation = state.generation;
				const splitKey = `${generation}:${node.id}`;
				const reconciling = state.reconcilingSplits ??= new Set();
				if (reconciling.has(splitKey)) return result;
				reconciling.add(splitKey);
				void devLifecycle.exit(() => (async () => {
					try {
						// Yield past cachedModule -> cachedRequest so Vite assigns
						// node.promise (or commits synchronous exports) before we wait.
						await new Promise(resolve => setImmediate(resolve));
						if (state.closed || lifecycleState !== state || state.generation !== generation) return;
						if (!useEnvironmentRunner) {
							if (state.legacyDirty) return;
							if (state.legacyUpdates > 0) await waitLegacyUpdatesIdle(state);
							if (state.closed || lifecycleState !== state || state.generation !== generation || state.legacyDirty) return;
						}
						if (node.promise) await Promise.resolve(node.promise).catch(() => {});
						if (state.closed || lifecycleState !== state || state.generation !== generation) return;
						if (!useEnvironmentRunner) {
							if (state.legacyDirty) return;
							if (state.legacyUpdates > 0) await waitLegacyUpdatesIdle(state);
							if (state.closed || lifecycleState !== state || state.generation !== generation || state.legacyDirty) return;
						}
						const liveNode = evaluated.getModuleById?.(node.id);
						if (!liveNode || liveNode.exports === undefined || liveNode.exports === previousExports) return;
						if (state.activeDepsGeneration === generation) state.activeDeps = null;
						reconcileSplitNodes(state, [node]);
					} finally {
						reconciling.delete(splitKey);
					}
				})());
			}
			return result;
		}
		evaluated.invalidateModule = invalidateModule;
		state.watchedEvaluated = evaluated;
		state.closeEvaluatedWatch = () => {
			if (environment?.fetchModule === joinIdenticalLeafFetch) environment.fetchModule = fetchModule;
			if (runner.cachedModule === joinKnownModule) runner.cachedModule = cachedModule;
			if (evaluated.invalidateModule === invalidateModule) evaluated.invalidateModule = originalInvalidate;
			if (state.watchedEvaluated === evaluated) state.watchedEvaluated = null;
		};
	}

	// Vite 8 marks a module as evaluated when any evaluation of it ends, also one
	// that an invalidation has replaced meanwhile. It then takes the new one for
	// finished and stops looking for circular imports, so modules that import
	// each other wait for each other for good, and with them every request that
	// needs one. Only the last evaluation to end marks the module here.
	const replacedEvaluations = new WeakMap();
	function outliveEvaluation(node) {
		const running = replacedEvaluations.get(node);
		if (running) { running.count++; return; }
		const replaced = { count: 1 };
		replacedEvaluations.set(node, replaced);
		let evaluated = false;
		Object.defineProperty(node, 'evaluated', {
			configurable: true,
			enumerable: true,
			get: () => evaluated,
			set(value) {
				if (value && replaced.count > 0) replaced.count--;
				else evaluated = value;
			}
		});
	}

	function settleLegacyLoad(state, loading, generation) {
		if (state.currentLoad === loading) state.currentLoad = null;
		if (state.closed) return;
		if (!isCurrent(state, generation)) state.repairLegacyGraph = true;
		if (!state.repairLegacyGraph || state.currentLoad || state.repairQueued ||
			state.awaitingLegacyRepair || state.supersededFetches?.size) return;
		state.repairQueued = true;
		queueMicrotask(() => {
			state.repairQueued = false;
			if (state.closed || state.currentLoad || !state.repairLegacyGraph ||
				state.awaitingLegacyRepair || state.supersededFetches?.size) return;
			state.repairLegacyGraph = false;
			// The compatibility loader can write stale exports after invalidation.
			// Let the current import settle, then rebuild one shared graph.
			state.server.moduleGraph.invalidateAll();
			void reloadHandlers(state);
		});
	}

	// Retry only on demand. reloadHandlers clears the pending retry and
	// publishes its readiness promise synchronously, so concurrent requests
	// wait for the same attempt. An edit or server close cancels the retry.
	function retryFailedInit(state) {
		const retry = state.initRetry;
		if (retry && handlersSettled && lifecycleState === state && !state.closed && monotonicNow() >= retry.at) {
			void reloadHandlers(state, undefined, retry.delay);
		}
	}

	function reloadHandlers(state, gate = Promise.resolve(), retryDelay = 0) {
		const generation = advanceGeneration(state);
		state.reconcilingSplits?.clear();
		const activeLoad = { generation, seenInvalidations: new Set(), splitNodes: new Set() };
		if (state.active || state.started) state.activeLoad = activeLoad;
		// Report a repeated failure on a retry only if it changed.
		const retry = state.retryOnCreate || retryDelay > 0;
		state.retryOnCreate = false;
		let initFailed = false;
		let retryable = false;
		const work = devLifecycle.exit(() => (async () => {
			await gate;
			await state.listening;
			if (state.startupUpdate) await state.startupUpdate.ready;
			if (!isCurrent(state, generation)) return;
			state.activeLoad = activeLoad;
			// Vite 5 and 6 do not cache a transform started in the millisecond its
			// module was invalidated in (`timestamp > mod.lastInvalidationTimestamp`),
			// which leaves `transformResult` null and splits the HTTP and WS graphs.
			// Later majors never give two events one timestamp.
			// Wait for `Date.now()` to advance past `invalidatedAt` before importing.
			const invalidatedAt = Date.now();
			do { await new Promise(resolve => setTimeout(resolve, 1)); }
			while (Date.now() <= invalidatedAt);
			if (!isCurrent(state, generation)) return;
			const handlerId = state.path && handlerImport(state) + state.handlerQuery;
			const legacyIds = state.vite5 ? [state.metricsId, handlerId].filter(Boolean).map(viteFile) : [];
			const unfinished = state.vite5
				? (await collidingLegacyImports(state.server, legacyIds)).filter(entry => legacyImports.has(entry))
				: [];
			if (!isCurrent(state, generation)) return;
			if (unfinished.length) {
				state.importPending = true;
				handlerFailed = true;
				console.error('[adapter-uws] A Vite 5 WebSocket handler import is still pending. ' + legacyImportMessage);
				const httpWaiting = holdMatchingLegacyHttpImports(state, legacyIds, generation, unfinished);
				await enqueueLifecycle(state, () => retireHandlers(state));
				void Promise.allSettled(unfinished.map(entry => entry.loading)).then(() => {
					// A local HTTP import that also waited for the other server
					// may already have installed our current dependency.
					if (httpWaiting) {
						if (isCurrent(state, generation)) void reloadHandlers(state);
						return;
					}
					// A late rejection can cache an error after HMR invalidation,
					// even when a newer save has already superseded this waiter.
					state.repairLegacyGraph = true;
					settleLegacyLoad(state, null, generation);
				});
				return;
			}
			state.importPending = false;
			// Another server's import that overlaps this one can still hand a
			// module over that it starts evaluating after the check above.
			const startedAt = Date.now();
			const othersBefore = state.vite5 && [...legacyImports].some(entry => entry.server !== state.server);
			const addedBefore = legacyImportsAdded;
			let metrics = null;
			let metricsNs = null;
			const evalOwner = devLifecycle.createOwner();
			// Track both imports as one graph operation. An unfinished registry
			// import can poison a later Vite 5 graph just like a handler import.
			const loading = devLifecycle.run(evalOwner, () => (async () => {
				if (state.metrics) {
					try {
						const ns = metricsNs = await state.load(state.metricsId);
						const picked = ns.default ?? ns.metrics ?? ns.registry ?? null;
						if (picked !== null && typeof picked !== 'object' && typeof picked !== 'function') {
							console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.METRICS_MODULE_SHAPE,
								` got ${typeof picked} from ${JSON.stringify(state.metricsName)}`));
						} else metrics = picked;
					} catch (error) { console.error('[adapter-uws] metrics module load error detail:', error); }
				}
				if (!isCurrent(state, generation)) return {};
				return handlerId ? state.load(state.handlerRequest || handlerId) : {};
			})());
			if (!useEnvironmentRunner) {
				state.currentLoad = loading;
				void loading.then(
					() => settleLegacyLoad(state, loading, generation),
					() => settleLegacyLoad(state, loading, generation)
				);
			}
			if (state.vite5) {
				trackLegacyImport({ server: state.server, ids: legacyIds, loading, startedAt });
			}
			let mod;
			let failure = null;
			try { mod = await loading; } catch (error) {
				failure = { error };
				(state.failedImports ??= []).push({ startedAt, endedAt: Date.now(), message: String(error?.message), code: error?.code });
				if (state.failedImports.length > 20) state.failedImports.shift();
			}
			if (state.activeLoad === activeLoad) state.activeLoad = null;
			if (!isCurrent(state, generation)) return;
			if (useEnvironmentRunner && (state.repairRunnerGraph || state.supersededFetches?.size)) {
				// An update invalidated an in-flight runner fetch (of the handler,
				// metrics, or a shared dependency). Wait for those fetches to
				// settle, then rebuild one shared graph once without running init
				// on a potentially joined stale dependency namespace.
				if (state.supersededFetches?.size) {
					await Promise.allSettled([...state.supersededFetches]);
					if (!isCurrent(state, generation)) return;
				}
				state.repairRunnerGraph = false;
				const environment = state.server.environments.ssr;
				environment.moduleGraph.invalidateAll();
				if (state.runnerReloadConnected) sendRepairReload(state);
				else void reloadHandlers(state);
				return;
			}
			if (!useEnvironmentRunner && (state.repairLegacyGraph || state.supersededFetches?.size)) {
				if (state.supersededFetches?.size) {
					state.awaitingLegacyRepair = true;
					try { await Promise.allSettled([...state.supersededFetches]); }
					finally { state.awaitingLegacyRepair = false; }
					if (!isCurrent(state, generation)) return;
				}
				state.repairLegacyGraph = false;
				state.server.moduleGraph.invalidateAll();
				void reloadHandlers(state);
				return;
			}
			const overlapped = othersBefore || legacyImportsAdded - addedBefore > 1;
			if (state.vite5 && overlapped && joinedForeignModule(state.server, legacyIds)) {
				// Wait for the other servers' imports, then import this graph again.
				const others = [...legacyImports].filter(entry => entry.server !== state.server);
				state.importPending = true;
				handlerFailed = true;
				console.error('[adapter-uws] A Vite 5 WebSocket handler import is still pending. ' + legacyImportMessage);
				await enqueueLifecycle(state, () => retireHandlers(state));
				void Promise.allSettled(others.map(entry => entry.loading)).then(() => {
					state.repairLegacyGraph = true;
					settleLegacyLoad(state, null, generation);
				});
				return;
			}
			if (failure) throw failure.error;
			const runner = useEnvironmentRunner ? state.server.environments?.ssr?.runner : state.server._ssrCompatModuleRunner;
			const deps = collectEvaluatedDeps(runner, state);
			if (activeLoad.splitNodes.size && deps) {
				const evaluated = runner?.evaluatedModules;
				const nodes = [...activeLoad.splitNodes].filter(node => {
					if (!deps.has(node.id)) return false;
					const liveExports = evaluated?.getModuleById?.(node.id)?.exports;
					if (liveExports !== undefined && (liveExports === mod || liveExports === metricsNs) && !(node.importers?.size)) {
						return false;
					}
					return true;
				});
				if (nodes.length) {
					await Promise.allSettled(nodes.map(node => node.promise).filter(Boolean));
					if (!isCurrent(state, generation)) return;
					reconcileSplitNodes(state, nodes);
					return;
				}
			}
			state.activeDeps = deps;
			state.activeDepsGeneration = generation;
			state.depsBinding = (state.depsBinding ?? 0) + 1;
			await enqueueLifecycle(state, async () => {
				if (!isCurrent(state, generation)) return;
				const handlers = extractHandlers(mod);
				if (state.active && handlers === state.active.handlers && metrics === state.active.epoch.configuredMetrics) {
					// The loaded handler kept its sockets through a failed reload and
					// now admits new ones again.
					if (handlerFailed) emitOperationalDiagnostic(viteHandlerRecoveredDiagnostic({
						...viteDiagnosticEndpoint(state.server), connectionsRestarted: false
					}));
					handlerFailed = false;
					return;
				}
				const recovered = handlerFailed;
				const connectionsRestarted = connections.size > 0;
				const previous = state.active;
				await retireHandlers(state);
				if (!isCurrent(state, generation)) return;
				platformEpoch.handlers = handlers;
				platformEpoch.configuredMetrics = metrics;
				if (metrics != null) attachMetricsV(platformEpoch, metrics);
				platformEpoch.owner = evalOwner;
				// Read after the old shutdown, which may restore what it wrapped.
				const wrappedBefore = previous && !previous.epoch.abandoned ? wrappedBuiltins(previous.epoch) : [];
				const instance = { handlers, stopped: false, epoch: platformEpoch, platform, owner: evalOwner, wrappedBefore, written: new Set() };
				state.active = instance;
				try { await runLifecycleHook(instance, 'init'); }
				catch (error) {
					state.active = null;
					initFailed = true;
					await shutdownInstance(instance, state);
					// Never repeat setup on demand after a lifecycle timeout or
					// failed cleanup. The app can still own external resources.
					retryable = !instance.epoch.abandoned && !instance.cleanupFailed;
					throw error;
				}
				if (!isCurrent(state, generation)) {
					state.active = null;
					await shutdownInstance(instance, state);
					return;
				}
				userHandlers = handlers;
				handlerEverLoaded = !!state.path;
				reportAttributionFailureV.reset();
				handlerFailed = false;
				// A handler file stays file-backed after it is deleted, even when a
				// reload processed before the deletion evaluated its cached source.
				state.fileBacked ||= !!state.path && existsSync(state.path);
				if (recovered) emitOperationalDiagnostic(viteHandlerRecoveredDiagnostic({
					...viteDiagnosticEndpoint(state.server), connectionsRestarted
				}));
				noticeOpenSubscribe({
					handlers,
					armed: SUBSCRIBE_AUTHZ_V,
					stated: wirePolicy !== undefined
				});
			});
		})().catch(async (error) => {
			if (!isCurrent(state, generation)) return;
			await enqueueLifecycle(state, async () => {
				if (!isCurrent(state, generation)) return;
				handlerFailed = true;
				state.failedImport = !initFailed;
				if (useEnvironmentRunner) state.failedRunnerFile = initFailed ? null : failedRunnerFile(error);
				// A failed edit leaves the loaded handler serving the connections
				// it accepted while new upgrades are refused. A deleted handler
				// file retires it.
				const missing = !initFailed && !!state.path && !existsSync(state.path);
				if (!state.active || (state.fileBacked && missing)) await retireHandlers(state);
				if (!isCurrent(state, generation)) return;
				if (retryable) {
					const delay = retryDelay === 0 ? 1000 : Math.min(retryDelay * 2, 30000);
					state.initRetry = { delay, at: monotonicNow() + delay };
				}
				const phase = handlerEverLoaded ? 'reload' : 'load';
				const failure = phase + ':' + retryable + ': ' + (error?.message ?? String(error));
				const repeated = retry && failure === state.lastFailure;
				state.lastFailure = failure;
				if (repeated) return;
				emitOperationalDiagnostic(viteHandlerFailureDiagnostic({
					phase, source: state.from ?? state.path, ...viteDiagnosticEndpoint(state.server), error, missing, initFailed, retryable
				}));
				console.error(`[adapter-uws] handler ${phase} error detail:`, error);
				if (error instanceof TypeError && /redefine property|read[- ]only|cannot delete property|only a getter|trap returned falsish/i.test(error.message)) {
					console.error('[adapter-uws] If this error comes from a locked platform property: custom platform properties written outside init carry over to the next development platform with their descriptors, so keep them configurable and writable, and give accessors a setter, when init sets them again. Restart the dev process to clear a locked property.');
				}
			});
		}));
		state.ready = work;
		if (lifecycleState === state) setHandlerReady(work);
		return work;
	}


	/**
	 * The adapter's `websocket.handler`, read from SvelteKit's resolved config.
	 *
	 * The plugin and the adapter are two halves of one package that both decide
	 * which module becomes the WS handler, and the plugin decides FIRST: it
	 * emits `ws-handler.js` into the SSR output and the adapter then takes that
	 * file as it stands. A handler named only on the adapter would therefore
	 * never be read, and the app would silently run whatever auto-discovery
	 * found instead - a different module, with a different set of authorization
	 * hooks. Reading the adapter's value here is what makes one value drive
	 * both surfaces.
	 *
	 * A null `handler` means the active config does not name one; resolution then
	 * falls back to auto-discovery, and the adapter still cross-checks what was
	 * bundled.
	 *
	 * Prefer the resolved SvelteKit plugin API over importing a config file. It
	 * carries the validated config SvelteKit is actually running, including the
	 * direct `sveltekit(config)` form (which intentionally ignores
	 * svelte.config.js), and avoids evaluating an app config a second time.
	 * Older SvelteKit releases without that API retain the file-import fallback.
	 *
	 * @param {string} root
	 * @param {{ plugins?: Array<any> } | null | undefined} resolved
	 * @returns {Promise<{ serverModules?: Record<string, string>, handler: string | null, metrics: string | null, path: string | null, authPath: string | null, authorizeWireSubscribe?: boolean | 'strict', envPrefix: string, bodyLimits: Array<any>, from: string | null, configName: string | null }>}
	 */
	async function adapterHandlerOption(root, resolved) {
		const ownsConfiguration = adapter => adapter?.name === 'adapter-uws' ||
			(adapter != null && Object.hasOwn(adapter, 'websocketPath') && Object.hasOwn(adapter, 'websocketAuthPath'));
		for (const plugin of resolved?.plugins ?? []) {
			const config = plugin?.api?.options;
			const adapter = config?.adapter ?? config?.kit?.adapter;
			if (!ownsConfiguration(adapter)) continue;
			const handler = adapter.websocketHandler;
			const metrics = adapter.websocketMetrics;
			return {
				handler: typeof handler === 'string' && handler ? handler : null,
				serverModules: adapter.serverModules,
				metrics: typeof metrics === 'string' && metrics ? metrics : null,
				path: adapter.websocketPath ?? null,
				authPath: adapter.websocketAuthPath ?? null,
				authorizeWireSubscribe: adapter.websocketAuthorizeWireSubscribe,
				earlyConnection: adapter.websocketEarlyConnection === true,
				envPrefix: typeof adapter.envPrefix === 'string' ? adapter.envPrefix : '',
				bodyLimits: normalizeBodyLimits(adapter.bodyLimits),
				from: 'websocket.handler in SvelteKit config',
				configName: 'SvelteKit config',
				kit: kitAliases(config.kit ?? config, !config.kit, root)
			};
		}

		for (const name of ['svelte.config.js', 'svelte.config.mjs', 'svelte.config.cjs']) {
			const full = path.resolve(root, name);
			if (!existsSync(full)) continue;
			try {
				// Compatibility path for old SvelteKit releases that do not expose
				// the validated config through their Vite plugin API. Current Kit's
				// loader cache-busts config imports, so modern releases must take the
				// API path above to avoid evaluating app config twice.
				const mod = await import(pathToFileURL(full).href);
				const adapter = mod?.default?.kit?.adapter;
				if (!ownsConfiguration(adapter)) return { handler: null, metrics: null, path: null, authPath: null, envPrefix: '', bodyLimits: [], from: null, configName: null, kit: null };
				const handler = adapter.websocketHandler;
				const metrics = adapter.websocketMetrics;
				return {
					handler: typeof handler === 'string' && handler ? handler : null,
					serverModules: adapter.serverModules,
					metrics: typeof metrics === 'string' && metrics ? metrics : null,
					path: adapter.websocketPath ?? null,
					authPath: adapter.websocketAuthPath ?? null,
					authorizeWireSubscribe: adapter.websocketAuthorizeWireSubscribe,
					earlyConnection: adapter.websocketEarlyConnection === true,
					envPrefix: typeof adapter.envPrefix === 'string' ? adapter.envPrefix : '',
					bodyLimits: normalizeBodyLimits(adapter.bodyLimits),
					from: `websocket.handler in ${name}`,
					configName: name,
					kit: kitAliases(mod.default.kit, false)
				};
			} catch (cause) {
				throw new Error(`[adapter-uws] Could not read ${name} to resolve adapter WebSocket configuration.`, { cause });
			}
		}
		return { handler: null, metrics: null, path: null, authPath: null, envPrefix: '', bodyLimits: [], from: null, configName: null, kit: null };
	}

	// An adapter module option resolves through SvelteKit's aliases, else from
	// the working directory as the adapter's own fallback resolves it.
	function moduleOptionPath(specifier, kit) {
		return resolveAliasedModule(specifier, kit) ?? path.resolve(specifier);
	}

	/**
	 * Resolve the WS handler module, for the dev server and the SSR build alike.
	 *
	 * Precedence: the plugin's own `handler`, then the adapter's
	 * `websocket.handler`, then auto-discovery of `src/hooks.ws.{js,ts,mjs}`.
	 * Two explicit values that disagree is a configuration error rather than a
	 * precedence question - there is no reading of the app's intent under which
	 * one of them is meant to lose silently.
	 *
	 * @param {string} root
	 * @param {{ plugins?: Array<any> } | null | undefined} resolved
	 * @param {Awaited<ReturnType<typeof adapterHandlerOption>>} [preReadAdapterOption]
	 * @param {boolean} [allowMissing] Development watches configured files that do not exist yet.
	 * @returns {Promise<{ path: string, from: string } | null>}
	 */
	async function discoverHandler(root, resolved, preReadAdapterOption, allowMissing = false) {
		// `preReadAdapterOption` exists so the SSR-build path can read the adapter
		// options ONCE and share the reading between the handler and the metrics
		// registry: on old Kit the fallback imports the app's svelte.config, and
		// two independent reads would evaluate it twice.
		const adapterOption = preReadAdapterOption ?? await adapterHandlerOption(root, resolved);
		const fromAdapter = adapterOption.handler;
		// `websocket.handler` belongs to the adapter, whose non-plugin fallback
		// resolves it with path.resolve() from the project process cwd. Vite's
		// `root` is the base only for the plugin-owned `uws({ handler })` option;
		// applying it to the adapter option makes dev/build name a different file
		// whenever an app uses an explicit Vite root.
		const adapterPath = fromAdapter ? moduleOptionPath(fromAdapter, adapterOption.kit) : null;

		if (options.handler) {
			const pluginPath = resolveAliasedModule(options.handler, adapterOption.kit) ?? path.resolve(root, options.handler);
			const pathsAgree = adapterPath === pluginPath || (
				process.platform === 'win32' &&
				adapterPath?.toLowerCase() === pluginPath.toLowerCase()
			);
			if (fromAdapter && !pathsAgree) {
				throw new Error(
					'[adapter-uws] the WebSocket handler is named twice, and the two disagree:\n' +
					`  vite.config.js    uws({ handler: ${JSON.stringify(options.handler)} })\n` +
					`  SvelteKit config  websocket.handler: ${JSON.stringify(fromAdapter)}\n` +
					'Remove one of them. The dev plugin honors the adapter\'s websocket.handler, ' +
					'so naming it once on the adapter covers dev and the build.'
				);
			}
			if (!allowMissing) assertHandlerExists(pluginPath, options.handler, 'uws({ handler }) in vite.config.js');
			return { path: pluginPath, from: 'uws({ handler }) in vite.config.js', specifier: options.handler };
		}

		if (fromAdapter) {
			if (!allowMissing) assertHandlerExists(adapterPath, fromAdapter, adapterOption.from ?? 'websocket.handler in SvelteKit config');
			return { path: adapterPath, from: adapterOption.from ?? 'websocket.handler in SvelteKit config', specifier: fromAdapter };
		}

		for (const candidate of HANDLER_CANDIDATES) {
			const full = path.resolve(root, candidate);
			if (existsSync(full)) return { path: full, from: `auto-discovered ${candidate}` };
		}
		return null;
	}

	/**
	 * A handler the app named as a FILE must exist. Auto-discovery may come up
	 * empty (that is its job), but a named path that does not resolve is a typo
	 * the app should hear about by name rather than as a bundler resolve error.
	 *
	 * Only file-shaped specifiers are checked. A handler may equally be a
	 * virtual module id served by another Vite plugin (`/virtual-ws-handler`,
	 * `virtual:ws`) or a bare package specifier, none of which exist on disk and
	 * all of which resolve perfectly well - checking those turns a working setup
	 * into a build failure.
	 *
	 * @param {string} full
	 * @param {string} named
	 * @param {string} where
	 */
	function assertHandlerExists(full, named, where) {
		// RELATIVE specifiers only - the documented form, and the one a typo
		// actually lands in. Everything else belongs to the resolver: an
		// extension test refused `$lib/server/ws.js` (a SvelteKit alias that both
		// the esbuild path and ssrLoadModule resolve), `my-pkg/ws.js` and
		// `@scope/pkg/ws.js`; adding absolute paths then refused Vite virtual
		// ids like `/virtual-ws-handler`, which `path.isAbsolute` calls absolute
		// on every platform and which exist only inside a plugin. Guessing wrong
		// here turns a working app into a build failure, so the guess is narrow.
		const fileShaped = named.startsWith('./') || named.startsWith('../');
		if (!fileShaped || existsSync(full)) return;
		throw new Error(
			`[adapter-uws] WebSocket handler ${JSON.stringify(named)} (${where}) does not exist.\n` +
			`  looked for: ${full}`
		);
	}

	// Vite caches a module transformed with an import it could not resolve, so
	// a retry would fail on the cached result. One shared graph is rebuilt, as
	// HTTP routes import from it too.
	function invalidateFailedGraph(server) {
		(server.environments?.ssr?.moduleGraph ?? server.moduleGraph).invalidateAll();
	}

	// Whether a created file is a reason to import a failed handler again. A file
	// that appeared while an import ran was made by the import itself, such as a
	// log, and would start the next one without end. The missing import can appear
	// then too, but an error about a missing module names it.
	function retriesFor(state, file) {
		if (!handlerFailed || !state.failedImport) return false;
		const failures = state.failedImports ?? [];
		const last = failures.at(-1);
		const missing = last && (/^(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_LOAD_URL)$/.test(last.code) ||
			/Failed to (?:resolve import|load url)|Cannot find (?:module|package)|Could not load /.test(last.message));
		if (missing && last.message.includes(path.basename(file, path.extname(file)))) return true;
		try {
			const { birthtimeMs, ctimeMs } = statSync(file);
			const created = Math.floor(birthtimeMs || ctimeMs);
			// The clock of a file system can be a few milliseconds off, and an import
			// can leave a write behind that ends just after it.
			return !failures.some(({ startedAt, endedAt }) => created >= startedAt - 10 && created <= endedAt + 50);
		} catch { return true; }
	}

	// File creation and deletion when server.hmr is false. Runs once Vite's
	// plugins have finished watchChange (onFileDelete for unlink, or after
	// pluginContainer.watchChange promises settle for add).
	async function handleNoHmrFileEvent(state, file, event, affectedBeforeDelete = false) {
		if (state.closed || lifecycleState !== state) return;
		if (event === 'update') return;
		if (isHandlerCandidate(state, file) && await rediscoverHandler(state, false)) return;
		if (state.closed || lifecycleState !== state) return;
		if (!(state.path || state.metrics)) return;
		const runner = useEnvironmentRunner ? state.server.environments?.ssr?.runner : state.server._ssrCompatModuleRunner;
		const own = (state.path && samePath(file, state.path)) || (state.metrics && samePath(file, state.metrics));
		if (event === 'create' && retriesFor(state, file) && !state.importPending && !own) {
			markSupersededFetches(state, runner);
			invalidateFailedGraph(state.server);
			state.retryOnCreate = true;
			void reloadHandlers(state);
			return;
		}
		if (!own) {
			if (event === 'delete' && (affectedBeforeDelete || affectsLegacyHandler(state.server, state, file))) {
				markSupersededFetches(state, runner);
				invalidateFailedGraph(state.server);
				void reloadHandlers(state);
			}
			return;
		}
		markSupersededFetches(state, runner);
		invalidateFailedGraph(state.server);
		void reloadHandlers(state);
	}

	// Coordinate update, delete, and create events when server.hmr is false
	// across both SvelteKit 2 legacy and SvelteKit 3 runner paths, always
	// running after slow async watchChange hooks settle.
	function connectNoHmrWatch(server, state) {
		if (state.noHmrConnected) return;
		state.noHmrConnected = true;
		const restore = [];
		const previousDisconnect = state.disconnect;
		state.disconnect = () => {
			state.noHmrConnected = false;
			for (const release of restore) release();
			previousDisconnect?.();
		};
		const graph = server.environments?.ssr?.moduleGraph ?? server.moduleGraph;
		const runnerFor = () => useEnvironmentRunner ? server.environments?.ssr?.runner : server._ssrCompatModuleRunner;

		if (typeof graph?.onFileChange === 'function') {
			const onFileChange = graph.onFileChange;
			function changed(file) {
				const pending = useEnvironmentRunner ? [...(state.runnerLoads ?? [])].filter(entry => entry.pending) : [];
				const affected = !state.closed && lifecycleState === state && (
					affectsLegacyHandler(server, state, file) ||
					pending.some(entry => affectsLegacyHandler(server, { ...state, path: entry.id, metrics: null }, file))
				);
				const result = onFileChange.call(this, file);
				if (affected) {
					markSupersededFetches(state, runnerFor());
					if (handlerFailed && state.failedImport) graph.invalidateAll();
					void reloadHandlers(state);
				}
				return result;
			}
			restore.push(watchGraphMethod(server, graph, 'onFileChange', onFileChange, changed));
		}

		if (typeof graph?.onFileDelete === 'function') {
			const onFileDelete = graph.onFileDelete;
			state.noHmrDeleteConnected = true;
			function deleted(file) {
				const resolved = watcherFile(server, file);
				const affected = !state.closed && lifecycleState === state && affectsLegacyHandler(server, state, resolved);
				const result = onFileDelete.call(this, file);
				if (!state.closed && lifecycleState === state) {
					void handleNoHmrFileEvent(state, resolved, 'delete', affected);
				}
				return result;
			}
			restore.push(watchGraphMethod(server, graph, 'onFileDelete', onFileDelete, deleted));
			restore.push(() => { state.noHmrDeleteConnected = false; });
		}

		const containers = server.environments
			? Object.values(server.environments).map(environment => environment?.pluginContainer).filter(c => typeof c?.watchChange === 'function')
			: (typeof server.pluginContainer?.watchChange === 'function' ? [server.pluginContainer] : []);
		if (containers.length) {
			state.noHmrCreateConnected = true;
			const pendingCreates = Object.create(null);
			for (const container of new Set(containers)) {
				const origWatchChange = container.watchChange;
				function observedWatchChange(id, change) {
					const result = origWatchChange.call(this, id, change);
					if (change?.event === 'create' && !state.closed && lifecycleState === state) {
						const key = watcherFile(server, id);
						let bucket = pendingCreates[key];
						if (!bucket) {
							bucket = pendingCreates[key] = { promises: [] };
							queueMicrotask(async () => {
								while (bucket.promises.length) {
									const batch = bucket.promises.splice(0, bucket.promises.length);
									await Promise.allSettled(batch);
								}
								if (pendingCreates[key] === bucket) delete pendingCreates[key];
								if (!state.closed && lifecycleState === state) {
									await handleNoHmrFileEvent(state, key, 'create');
								}
							});
						}
						bucket.promises.push(Promise.resolve(result));
					}
					return result;
				}
				container.watchChange = observedWatchChange;
				restore.push(() => { if (container.watchChange === observedWatchChange) container.watchChange = origWatchChange; });
			}
			restore.push(() => { state.noHmrCreateConnected = false; });
		}
	}

	// Vite exposes a transform failure's id directly. A computed import can
	// have no graph edge; for an ERR_LOAD_URL (Vite 6) or ERR_MODULE_NOT_FOUND
	// (Vite 7) the runner reports the missing file in its error message.
	// Accept only an absolute file spelling.
	function failedRunnerFile(error) {
		let id = error?.id;
		if (typeof id !== 'string' && typeof error?.message === 'string') {
			if (error.code === 'ERR_LOAD_URL') {
				id = /\(resolved id: (.+?)\)(?: in .+)?\. /.exec(error.message)?.[1];
			} else if (error.code === 'ERR_MODULE_NOT_FOUND') {
				const match = /^Cannot find module '(.+?)'(?: imported from '(.+?)')?/.exec(error.message);
				if (match) {
					const [, target, importer] = match;
					if (path.isAbsolute(target)) id = target;
					else if (importer && path.isAbsolute(importer) && (target.startsWith('./') || target.startsWith('../'))) {
						id = path.resolve(path.dirname(importer), target);
					}
				}
			}
		}
		return typeof id === 'string' && path.isAbsolute(id) ? id : null;
	}

	// The SvelteKit 3 SSR environment's handling of a hot update.
	async function runnerHotUpdate(environment, state, type, file, forwarded = false) {
		if (type !== 'update' && isHandlerCandidate(state, file)) {
			const changed = await rediscoverHandler(state, false);
			if (state.closed || lifecycleState !== state) return;
			if (changed) return [];
		}
		if (handlerFailed && state.failedImport && state.path) {
			// A failed transform has no HMR boundary. Retry only its own graph;
			// an unrelated route still follows Vite's normal incremental update.
			const generation = state.generation;
			const unresolved = [];
			if (state.failedRunnerFile) unresolved.push({ id: state.failedRunnerFile, importer: undefined });
			if (!affectsLegacyHandler(state.server, state, file, unresolved)) {
				const changed = pathMatcher(file);
				let relevant = false;
				for (const { id, importer } of unresolved) {
					// Before a missing file is created Vite can store its raw
					// specifier as the node ID. Resolve it from the real importer,
					// including extensionless requests and directory entries.
					let resolved;
					try { resolved = await environment.pluginContainer.resolveId(id, importer); } catch { continue; }
					const resolvedFile = resolved?.id?.split('?')[0];
					if (resolvedFile && path.isAbsolute(resolvedFile) && changed(resolvedFile)) {
						relevant = true;
						break;
					}
				}
				if (!relevant || !isCurrent(state, generation)) return;
			}
			markSupersededFetches(state, environment.runner);
			environment.moduleGraph.invalidateAll();
			environment.hot.send({ type: 'full-reload' });
			return [];
		}
		if (type === 'update') {
			// A dependency can change before Vite knows the runner's propagation
			// boundary. Only a related edit reserves a new generation, but the
			// resulting invalidation clears every pending import's cache.
			const pending = [...(state.runnerLoads ?? [])].filter(entry => entry.pending);
			// A replaced server's update cannot invalidate the owning graph.
			const affected = (forwarded && affectsLegacyHandler(state.server, state, file)) || pending.some(entry =>
				affectsLegacyHandler(state.server, { ...state, path: entry.id, metrics: null }, file));
			const initial = !state.active && ((state.path && samePath(file, state.path)) || (state.metrics && samePath(file, state.metrics)));
			const fetches = environment.runner?.concurrentModuleNodePromises;
			if (affected && !forwarded && (state.active || (!initial && !fetches?.size))) {
				// A load of the handler is in flight and the edit reaches its
				// graph. Vite has invalidated the edited module and its
				// importers, so a new reload re-evaluates only those; it imports
				// once the fetches started so far settle, so it cannot join a
				// stale one. Rebuilding the whole graph would give every other
				// module, and the state it holds, a new instance. A first load
				// with fetches in flight is rebuilt below, which repairs them.
				void reloadHandlers(state, Promise.allSettled(fetches instanceof Map ? [...fetches.values()] : []));
				return;
			}
			if (affected || initial) {
				markSupersededFetches(state, environment.runner);
				environment.moduleGraph.invalidateAll();
				environment.hot.send({ type: 'full-reload' });
				return [];
			}
			if (!state.active && fetches?.size) {
				// Only an HTTP request is importing the edited file so far. The first
				// load of the handler may still join that import, and is then rebuilt.
				const names = new Set([...environment.moduleGraph.getModulesByFile(file) ?? []].flatMap(node => [node.url, node.id]));
				markSupersededFetches(state, environment.runner, url => names.has(url));
			}
			return;
		}
		const discovered = state.path || (await state.discover())?.path;
		if (state.closed || lifecycleState !== state) return;
		if (!discovered || !samePath(file, discovered)) return;
		const firstHandler = !state.path;
		state.path = resolvedHandlerPath = discovered;
		if (firstHandler) {
			if (!state.active) platformEpoch.handlers = retiredHandlers;
			void reloadHandlers(state);
			return [];
		}
		markSupersededFetches(state, environment.runner);
		environment.moduleGraph.invalidateAll();
		environment.hot.send({ type: 'full-reload' });
		return [];
	}

	// A file auto-discovery would consider, while no handler is configured.
	function isHandlerCandidate(state, file) {
		return state.discovery && state.candidates.some(candidate => samePath(file, candidate));
	}

	// Discovery after a candidate file appeared or went away, with the build's
	// precedence: a renamed handler, or a higher-precedence one created beside
	// it, takes over, and with none left the server runs as a fresh start
	// without a handler would. Answers whether the handler changed.
	async function rediscoverHandler(state, created) {
		const found = await state.discover();
		if (state.closed || lifecycleState !== state) return false;
		const next = found?.path ?? null;
		if (next && state.path && samePath(next, state.path) && existsSync(state.path)) return false;
		if (!next && !state.path) return false;
		state.path = resolvedHandlerPath = next;
		state.from = found?.from;
		state.fileBacked = false;
		if (!next) {
			retireToNoHandler(state);
			return true;
		}
		if (!state.active) platformEpoch.handlers = retiredHandlers;
		// Vite 6+ reports a creation to the client hotUpdate next; this reload covers it.
		state.createdHandler = created && !state.vite5 && !useEnvironmentRunner;
		if (useEnvironmentRunner) {
			// The SvelteKit 3 runner keeps a module it evaluated, also one from a
			// file that was deleted and created again: rebuild its graph first.
			const environment = viteServer?.environments?.ssr;
			markSupersededFetches(state, environment?.runner);
			environment?.moduleGraph?.invalidateAll();
			if (state.runnerReloadConnected) {
				environment.hot.send({ type: 'full-reload' });
				return true;
			}
		} else if (viteServer) {
			// Vite does not invalidate a file that was deleted and created again
			// with HMR off, and with HMR on only after every hotUpdate hook.
			const graph = viteServer.environments?.ssr?.moduleGraph ?? viteServer.moduleGraph;
			markSupersededFetches(state, viteServer._ssrCompatModuleRunner);
			for (const node of handlerNodes(graph, state)) graph.invalidateModule(node);
		}
		void reloadHandlers(state);
		return true;
	}

	// The handler file is gone and discovery found no other: retire it, and
	// serve as a fresh start without a handler does.
	function retireToNoHandler(state) {
		advanceGeneration(state);
		state.importPending = false;
		state.activeLoad = null;
		state.activeDeps = null;
		const work = enqueueLifecycle(state, async () => {
			await retireHandlers(state);
			if (lifecycleState !== state || state.closed || state.path) return;
			handlerFailed = false;
			handlerEverLoaded = false;
			platformEpoch.handlers = {};
			noticeOpenSubscribe({
				handlers: platformEpoch.handlers,
				armed: SUBSCRIBE_AUTHZ_V,
				stated: wirePolicy !== undefined
			});
		});
		state.ready = work;
		if (lifecycleState === state) setHandlerReady(work);
		return work;
	}

	function affectsLegacyHandler(server, state, file, unresolved) {
		const changed = pathMatcher(watcherFile(server, file));
		if ((state.path && changed(state.path)) || (state.metrics && changed(state.metrics))) return true;
		const graph = server.environments?.ssr?.moduleGraph ?? server.moduleGraph;
		const pending = [...handlerNodes(graph, state)];
		if (state.metrics) pending.push(...handlerNodes(graph, { ...state, path: state.metrics }));
		const visited = new Set();
		while (pending.length > 0) {
			const mod = pending.pop();
			if (visited.has(mod)) continue;
			visited.add(mod);
			if (mod.file && (!unresolved || path.isAbsolute(mod.file)) && changed(mod.file)) return true;
			for (const dependency of mod.ssrImportedModules ?? mod.importedModules ?? []) {
				if (unresolved && mod.id && dependency.id && dependency.file && !path.isAbsolute(dependency.file)) {
					unresolved.push({ id: dependency.id, importer: mod.id });
				}
				pending.push(dependency);
			}
		}
		return false;
	}

	function trackStartupUpdate(state, file) {
		// Vite can await a plugin's watchChange before it invalidates a startup
		// save. A preloaded handler is stale until that update has finished.
		if (!state.startupUpdate) {
			const { promise: ready, resolve, reject } = Promise.withResolvers();
			const timer = setTimeout(() => {
				reject(new Error('The initial Vite file update did not finish within 30 seconds.'));
			}, lifecycleTimeout);
			timer.unref?.();
			void ready.catch(() => {});
			state.startupUpdate = { files: new Set(), ready, release() {
				clearTimeout(timer);
				state.startupUpdate = null;
				resolve();
			} };
		}
		state.startupUpdate.files.add(file);
	}

	function connectLegacyReload(server, state) {
		if (!server.environments) state.closeLegacyInvalidation = watchLegacyInvalidation(server);
		if (server.config.server.hmr === false) {
			connectNoHmrWatch(server, state);
			return;
		}
		if (server.environments) {
			// Vite 6+ invalidates the SSR graph after all hotUpdate hooks. Run
			// the import only when its environment update coordinator completes.
			const settings = server.config.server;
			// Coordinators other plugins assigned, oldest first. Each runs inside
			// the next, and the oldest around Vite's own update of every environment.
			const chain = settings.hotUpdateEnvironments ? [settings.hotUpdateEnvironments] : [];
			const chainId = ++nextLegacyChain;
			const runUpdates = (server, update) => Promise.all(Object.values(server.environments).map(environment => update(environment)));
			const runLevel = (level, server, update) => {
				if (level < 0) return runUpdates(server, update);
				return coordinatorScope.run({ chainId, level }, () => chain[level](server, update));
			};
			async function updateEnvironments(server, update) {
				// Called back by an assigned coordinator: continue below it.
				const scope = coordinatorScope.getStore();
				if (scope?.chainId === chainId) return runLevel(scope.level - 1, server, update);
				// Each update a transaction counted for this state settles once.
				const transaction = legacyTransaction.getStore();
				let counted;
				if (transaction) {
					counted = transaction.counts[state.id] > 0;
					if (counted) transaction.counts[state.id]--;
				} else {
					counted = state.unscopedUpdates > 0;
					if (counted) state.unscopedUpdates--;
				}
				try {
					await runLevel(chain.length - 1, server, update);
				} finally {
					const startup = state.startupUpdate;
					if (startup?.files.delete(transaction?.startupFile) && startup.files.size === 0) startup.release();
					if (counted) {
						state.legacyUpdates = Math.max(0, state.legacyUpdates - 1);
						if (state.legacyUpdates === 0 && state.legacyUpdateWaiters?.size) {
							for (const wake of state.legacyUpdateWaiters) wake();
							state.legacyUpdateWaiters.clear();
						}
					}
				}
				if (counted && !state.closed && state.legacyUpdates === 0 && state.legacyDirty) {
					state.legacyDirty = false;
					markSupersededFetches(state, server._ssrCompatModuleRunner);
					void reloadHandlers(state);
				}
			}
			// A plugin that later assigns its own coordinator, replacing or wrapping
			// this one, runs inside it rather than in its place, and one assigned
			// earlier keeps running inside that.
			let installed = false;
			try {
				Object.defineProperty(settings, 'hotUpdateEnvironments', {
					configurable: true, enumerable: true,
					get: () => updateEnvironments,
					set: (value) => { if (value !== updateEnvironments && typeof value === 'function') chain.push(value); }
				});
				installed = true;
			} catch { settings.hotUpdateEnvironments = updateEnvironments; }
			const releaseWatcher = scopeWatcherEvents(server, state);
			state.disconnect = () => {
				releaseWatcher();
				const latest = chain.at(-1);
				if (installed) {
					const descriptor = Object.getOwnPropertyDescriptor(settings, 'hotUpdateEnvironments');
					if (descriptor?.get?.() !== updateEnvironments) return;
					if (latest) Object.defineProperty(settings, 'hotUpdateEnvironments', { configurable: true, enumerable: true, writable: true, value: latest });
					else delete settings.hotUpdateEnvironments;
				} else if (settings.hotUpdateEnvironments === updateEnvironments) {
					if (latest) settings.hotUpdateEnvironments = latest;
					else delete settings.hotUpdateEnvironments;
				}
			};
			return;
		}

		// Vite 5 broadcasts from its aggregate hot channel after invalidating
		// the legacy graph. Individual plugin WebSocket messages are separate.
		const hot = server.hot ?? server.ws;
		if (!hot) return;
		const hotSend = hot.send;
		// A created or deleted handler file reloads only once Vite has invalidated
		// its graph node: a broadcast for another file can come first, and an
		// import then would return the cached module. Such an earlier reload
		// leaves the file event pending.
		const fileEventSettled = () => state.legacyFileEvent &&
			[...handlerNodes(server.moduleGraph, state)].every(node => !node.ssrModule && !node.ssrTransformResult);
		function sendWithReload(...args) {
			const result = hotSend.apply(this, args);
			if (state.closed || (args[0]?.type !== 'full-reload' && args[0]?.type !== 'update')) return result;
			const settled = fileEventSettled();
			if (state.legacyDirty || settled) {
				state.legacyDirty = false;
				if (settled) state.legacyFileEvent = false;
				void reloadHandlers(state);
			}
			return result;
		}
		hot.send = sendWithReload;
		const releaseWatcher = scopeWatcherEvents(server, state);
		state.disconnect = () => {
			releaseWatcher();
			if (hot.send === sendWithReload) hot.send = hotSend;
		};
	}

	// A module option that names a directory is the module Vite's resolver picks
	// for it, a package entry or an index file, as an import of it resolves.
	async function resolveModuleFile(server, file) {
		const original = { file, query: '' };
		if (!file || !existsSync(file) || !statSync(file).isDirectory()) return original;
		try {
			const container = server.environments?.ssr?.pluginContainer;
			const resolved = container
				? await container.resolveId(viteFile(file))
				: await server.pluginContainer?.resolveId(viteFile(file), undefined, { ssr: true });
			const id = typeof resolved?.id === 'string' ? resolved.id.split('?')[0] : null;
			return id && existsSync(id) && !statSync(id).isDirectory()
				? { file: path.resolve(id), query: resolved.id.slice(id.length) }
				: original;
		} catch { return original; }
	}

	// Follows each of Vite's watcher callbacks to its end. On Vite 6+ the
	// callback runs inside its own transaction token. On Vite 5 the event is
	// recorded with its file, and the callback's promise ends with the hot
	// update: a handler update that hooks filtered to no modules got no
	// broadcast, and no further invalidation, so the handler reloads then.
	// Vite 5 invalidates the edited module and its importers before the hooks
	// run.
	function scopeWatcherEvents(server, state) {
		const watcher = server.watcher;
		if (!watcher || typeof watcher.rawListeners !== 'function') return () => {};
		const originals = new Map();
		for (const event of ['change', 'add', 'unlink']) {
			const listeners = watcher.rawListeners(event);
			watcher.removeAllListeners(event);
			for (const listener of listeners) {
				// A once listener comes back wrapped; keep it a once listener.
				const once = typeof listener.listener === 'function';
				const callback = once ? listener.listener : listener;
				const scoped = function (...args) {
					if (!state.vite5) {
						// A fresh token, outside any coordinator scope: a file event can
						// come from a timer a coordinator started, which inherits it. A
						// token another event's work carries into this one, such as a
						// server a config change restarted, counts per state, so it
						// settles what it counted wherever it is read.
						const token = { counts: Object.create(null) };
						if (state.reconcilingStartup && event === 'change') {
							const file = watcherFile(server, args[0]);
							if ((state.path && samePath(file, state.path)) || (state.metrics && samePath(file, state.metrics))) {
								token.startupFile = file;
								trackStartupUpdate(state, file);
							}
						}
						return coordinatorScope.run(undefined, () => legacyTransaction.run(token, () => callback.apply(this, args)));
					}
					const fileEvent = { file: watcherFile(server, args[0]), dirty: false };
					state.fileEvents.add(fileEvent);
					const settle = () => {
						state.fileEvents.delete(fileEvent);
						// A broadcast already reloaded the handler and cleared the flag.
						if (!fileEvent.dirty || state.closed || lifecycleState !== state || !state.legacyDirty) return;
						state.legacyDirty = false;
						void reloadHandlers(state);
					};
					let result;
					try { result = callback.apply(this, args); }
					finally { if (!result || typeof result.then !== 'function') settle(); }
					if (result && typeof result.then === 'function') result.then(settle, settle);
					return result;
				};
				originals.set(scoped, listener);
				if (once) watcher.once(event, scoped); else watcher.on(event, scoped);
			}
		}
		return () => {
			for (const event of ['change', 'add', 'unlink']) {
				const listeners = watcher.rawListeners(event);
				if (!listeners.some(listener => originals.has(listener) || originals.has(listener.listener))) continue;
				watcher.removeAllListeners(event);
				for (const listener of listeners) {
					const original = originals.get(listener) ?? originals.get(listener.listener);
					if (original) {
						if (typeof original.listener === 'function') watcher.once(event, original.listener);
						else watcher.on(event, original);
					} else watcher.on(event, listener);
				}
			}
		};
	}

	async function connectRunnerReload(server, state) {
		const environment = server.environments.ssr;
		watchEvaluatedModules(server, state);
		if (process.platform === 'win32' && typeof environment.fetchModule === 'function' && !state.closeFetchWatch) {
			// On Windows, a relative computed dynamic import from a handler
			// imported by drive-letter path resolves to `C:/...` in ModuleRunner.
			// Vite 7's fetchModule treats any non-`.`/`/` specifier with an
			// importer as a bare package name; prefixing `/@fs/` routes it back
			// through Vite's SSR module transform like POSIX absolute paths.
			const fetchModule = environment.fetchModule;
			function fetchWindowsModule(id, importer, options) {
				if (importer && typeof id === 'string' && /^[a-zA-Z]:\/(?!\/)/.test(id)) id = '/@fs/' + id;
				return fetchModule.call(this, id, importer, options);
			}
			environment.fetchModule = fetchWindowsModule;
			state.closeFetchWatch = () => {
				if (environment.fetchModule === fetchWindowsModule) environment.fetchModule = fetchModule;
				state.closeFetchWatch = null;
			};
		}
		if (server.config.server.hmr === false) {
			connectNoHmrWatch(server, state);
			return;
		}
		const hot = environment.hot;
		if (!hot) return;
		const { onReload } = await environment.runner.import(reloadModuleId);
		if (state.closed) return;
		const pending = new Map();
		let token = 0;
		const disconnect = onReload((id) => {
			const entry = pending.get(id);
			if (!entry) return;
			clearTimeout(entry.timer);
			pending.delete(id);
			// A reload that outlasted its deadline left the handler failed; when
			// the runner does finish it, load the handler then, unless a newer
			// reload already took over.
			if (entry.late) {
				if (id === token && !state.closed) void reloadHandlers(state);
				return;
			}
			entry.resolve();
			// User init must not block the runner from processing the next edit.
		});
		if (!disconnect) return;
		const hotSend = hot.send;
		function sendWithReload(...args) {
			const payload = args[0];
			let entry;
			let id;
			// runnerHotUpdate promotes an edit concerning a failed import to
			// a full reload. Leave unrelated incremental broadcasts to Vite.
			const incremental = payload?.type === 'update' && !(handlerFailed && state.failedImport && state.path);
			if (!state.closed && (state.path || state.metrics) && (payload?.type === 'full-reload' || incremental)) {
				if (payload?.type === 'full-reload' && !state.repairBroadcast) {
					if (!payload.triggeredBy || affectsLegacyHandler(server, state, payload.triggeredBy)) {
						markSupersededFetches(state, environment.runner);
					} else {
						// The reload clears every evaluated module. Leave a fetch alone
						// whose module was never evaluated.
						const evaluated = environment.runner?.evaluatedModules;
						markSupersededFetches(state, environment.runner, url => evaluated?.getModuleByUrl?.(url) || evaluated?.getModuleById?.(url));
					}
				}
				id = ++token;
				for (const [key, earlier] of pending) if (earlier.late) pending.delete(key);
				entry = {};
				const ready = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
				// Reserve the new generation before the runner starts invalidating.
				entry.work = reloadHandlers(state, ready);
				entry.timer = setTimeout(() => {
					entry.late = true;
					entry.reject(new Error('The Vite SSR reload did not finish within 10 seconds; the WebSocket handler loads once it does, or restart the dev server if it never finishes.'));
				}, 10000);
				entry.timer.unref?.();
				pending.set(id, entry);
			}
			const result = hotSend.apply(this, args);
			if (entry) {
				// Custom events run after the preceding reload has cleared the runner
				// cache and reimported affected entrypoints.
				hotSend.call(this, { type: 'custom', event: reloadEvent, data: id });
			}
			return result;
		}
		hot.send = sendWithReload;
		state.runnerReloadConnected = true;
		state.disconnect = () => {
			state.runnerReloadConnected = false;
			disconnect();
			if (hot.send === sendWithReload) hot.send = hotSend;
			for (const entry of pending.values()) {
				clearTimeout(entry.timer);
				entry.resolve();
			}
			pending.clear();
		};
	}

	/** SSR-build state captured in `configResolved` and consumed in `buildStart`. */
	let ssrHandler = /** @type {{ path: string, from: string } | null} */ (null);
	// Whether pages of this build may open the connection from their HTML.
	let early = false;
	let ssrRoot = '';
	let configRoot;
	// The root handler discovery runs under. On Windows SvelteKit spells its
	// routes from the configured root while Vite 8 realpaths its own, which can
	// differ in letter case or 8.3 names; a handler spelled like the routes
	// shares their modules. A configured root naming another directory is not
	// taken over Vite's.
	const discoveryRootFor = viteRoot => process.platform === 'win32' && configRoot && sameDirectory(configRoot, viteRoot) ? configRoot : viteRoot;
	// Separate server entries participate in Vite's SSR graph. In particular,
	// routes that import the registry and platform.metrics share one instance.
	const ssrModules = new Map();

	const devSnapshots = new WeakMap();
	function observe(context, id, code) {
		const environment = context.environment;
		if (environment?.name !== 'ssr') return;
		const pending = devSnapshots.get(environment.getTopLevelConfig?.());
		if (!pending?.revisions) return;
		const selected = pending.selected;
		const key = selected && startupFileKey(id);
		const entry = selected?.get(key);
		if (selected && (!entry || entry.checking)) return;
		observeStartupFile(pending.revisions, pending.native, id, code);
		if (entry && code !== undefined) {
			entry.checking = true;
			return entry.finish();
		}
	}
	const startupObserver = {
		name: 'svelte-adapter-uws:startup-files',
		configureServer: { order: 'pre', handler(server) {
			const pending = devSnapshots.get(server.config);
			if (pending?.native && server.environments && server.httpServer) {
				pending.disconnect = observeStartupChanges(server.watcher, pending.native);
			}
		} },
		load: { order: 'pre', handler(id) { observe(this, id); } },
		transform: { order: 'pre', handler(code, id) { return observe(this, id, code); } }
	};
	// After validation: options that are refused have not been reported.
	warnUnknownPluginOptions(options);
	return {
		name: 'svelte-adapter-uws',
		config(config = {}) {
			configRoot = path.resolve(config.root || process.cwd());
			return {
				server: {
					fs: {
						// The cursor render worker loads as its own module-worker
						// entry (a `?worker_file` request). Vite's fs allow-list
						// check runs on that raw request WITHOUT the known-module
						// bypass regular page imports get, so when this package is
						// installed via a link (file:/workspace dev setups) the
						// worker chunk 403s in dev and cursors silently stay on
						// the last painted frame. Allowing the package's own
						// directory keeps the zero-config promise for linked
						// installs; for a regular node_modules install the path
						// is already allowed and this is a no-op.
						allow: [path.dirname(fileURLToPath(import.meta.url))]
					}
				}
			};
		},
		async configResolved(resolved) {
			if (resolved.command === 'serve' && resolved.server?.watch !== null) {
				const root = discoveryRootFor(resolved.root || process.cwd());
				const adapterOption = await adapterHandlerOption(root, resolved);
				const found = await discoverHandler(root, resolved, adapterOption, true);
				const files = [...HANDLER_CANDIDATES.map(candidate => path.resolve(root, candidate)), found?.path];
				if (adapterOption.metrics) files.push(moduleOptionPath(adapterOption.metrics, adapterOption.kit));
				const hasDirectory = files.some(file => file && existsSync(file) && statSync(file).isDirectory());
				const snapshots = snapshotHandlerFiles(files);
				devSnapshots.set(resolved, { snapshots, revisions: hasDirectory ? new Map() : null, native: hasDirectory ? new Map() : null });
				if (hasDirectory && Array.isArray(resolved.plugins) && !resolved.plugins.includes(startupObserver)) {
					resolved.plugins.unshift(startupObserver);
				}
			}
			// Capture the handler path once the resolved Vite config is
			// available. SvelteKit runs Vite 7's environment API with
			// separate `client` and `ssr` environments; `env.isSsrBuild`
			// in `config()` is `false` even during the SSR build, so we
			// detect the legacy SSR build or the shared server environment.
			// Kit 3 builds both environments from one resolved config.
			if (resolved.build?.ssr || (resolved.command === 'build' && resolved.environments?.ssr)) {
				ssrRoot = discoveryRootFor(resolved.root || process.cwd());
				const adapterOption = await adapterHandlerOption(ssrRoot, resolved);
				useAdapterPaths(adapterOption);
				ssrHandler = await discoverHandler(ssrRoot, resolved, adapterOption);
				early = adapterOption.earlyConnection === true;
				ssrModules.clear();
				for (const [name, option] of Object.entries({ 'metrics-registry': 'websocket.metrics', ...serverModuleOptions })) {
					const source = name === 'metrics-registry' ? adapterOption.metrics : adapterOption.serverModules?.[name];
					if (typeof source !== 'string' || !source) continue;
					const absolute = moduleOptionPath(source, adapterOption.kit);
					const from = `${option} in ${adapterOption.configName ?? 'SvelteKit config'}`;
					ssrModules.set(`\0adapter-uws:${name}-entry`, { name, source, absolute, from });
				}
			}
		},
		resolveId(id) {
			if (id === reloadModuleId) return id;
			if (ssrModules.has(id)) return id;
		},
		load(id) {
			if (id === reloadModuleId) {
				return `export function onReload(callback) {
	const hot = import.meta.hot;
	if (!hot) return;
	hot.on(${JSON.stringify(reloadEvent)}, callback);
	return () => hot.off(${JSON.stringify(reloadEvent)}, callback);
}`;
			}
			const entry = ssrModules.get(id);
			if (entry) return serverModuleEntry(entry.name, entry.absolute);
		},
		// Extend the module with the HTML template and the hooks, which
		// SvelteKit 2 and 3 generate for the server under different names.
		transform(code) {
			if (!early || !code.includes('app_template_contains_nonce') || !/^export (?:async )?function get_hooks\(/m.test(code)) return;
			const helper = fileURLToPath(new URL('./early-connection.js', import.meta.url)).replaceAll('\\', '/');
			return {
				code: `${code}
import { openEarly as __open_early } from ${JSON.stringify(helper)};
get_hooks = __open_early(typeof options === 'undefined' ? undefined : options, get_hooks, JSON.parse(${JSON.stringify(JSON.stringify({ early: EARLY_OFF, path: wsPath }))}));
`,
				map: null
			};
		},
		generateBundle(_options, bundle) {
			if (!early || (this.environment?.name && this.environment.name !== 'ssr')) return;
			// A handler with authenticate() serves clients that ask it before
			// they connect. They would close an early socket unused.
			if (bundle['ws-handler.js']?.exports?.includes('authenticate')) return;
			for (const chunk of Object.values(bundle)) {
				if (chunk.type === 'chunk' && chunk.code.includes(EARLY_OFF)) chunk.code = chunk.code.replaceAll(EARLY_OFF, EARLY_ON);
			}
		},
		buildStart() {
			// Inject the ws-handler entry directly into the active Rollup
			// pass. Runs after SvelteKit has set its own input config, so
			// our entry survives. Gated to the `ssr` environment so the
			// client build does not also try to emit a server-side file.
			//
			// `fileName: 'ws-handler.js'` forces the output to the top
			// level of the SSR output dir (overriding Vite's default of
			// putting emitFile-emitted chunks under `chunks/`). The
			// adapter's `index.js` checks `${tmp}/ws-handler.js` for the
			// Vite plugin path; matching the location keeps the second-
			// pass Rollup bundling fed correctly.
			//
			// The emitted chunk participates in Vite's chunking strategy,
			// so modules shared between hooks.ws and SvelteKit routes
			// (metrics registries, leader-election state, in-memory
			// caches) land in `chunks/` rather than getting duplicated
			// into the ws-handler bundle.
			if (this.environment?.name && this.environment.name !== 'ssr') return;
			for (const [id, { name, source, absolute, from }] of ssrModules) {
				if (name === 'metrics-registry' && !existsSync(absolute)) {
					throw new Error(
						`[adapter-uws] websocket.metrics names '${source}', which does not exist ` +
						`(resolved from the process working directory to ${absolute}; the option ` +
						'must name the registry file exactly, including its extension).'
					);
				}
				this.emitFile({ type: 'chunk', id, fileName: `${name}.js` });
				// Record which module was bundled so the adapter can verify it.
				this.emitFile({
					type: 'asset',
					fileName: `${name}.origin.json`,
					source: JSON.stringify({ source, absolute, from }) + '\n'
				});
			}
			if (!ssrHandler) return;
			this.emitFile({
				type: 'chunk',
				id: ssrHandler.path,
				fileName: 'ws-handler.js'
			});
			// Record WHICH module became the handler, beside the chunk itself.
			// The adapter reads this to name the module in its build log and to
			// refuse a build whose own `websocket.handler` disagrees with what
			// was actually bundled. Without it the adapter can see only that
			// some ws-handler.js exists, which is what let a substitution pass
			// silently while the build log positively reported success.
			this.emitFile({
				type: 'asset',
				fileName: 'ws-handler.origin.json',
				source: JSON.stringify({
					source: path.relative(ssrRoot, ssrHandler.path).split(path.sep).join('/'),
					// The absolute path is what the adapter COMPARES. `source` is
					// relative to the Vite root and the adapter resolves against
					// its own cwd, so in any project where the two differ - a
					// monorepo, or an explicit Vite `root` - comparing the
					// relative form would report a mismatch for the same file.
					absolute: ssrHandler.path,
					// The option as written, so the adapter can match an aliased
					// spelling this plugin resolved from the Vite root.
					configured: ssrHandler.specifier ?? null,
					from: ssrHandler.from
				}) + '\n'
			});
		},
		configureServer: withStartupCleanup(async function (server, startup) {
			printThrownErrors();
			const pendingSnapshot = devSnapshots.get(server.config);
			function releaseSnapshot() {
				if (devSnapshots.get(server.config) === pendingSnapshot) devSnapshots.delete(server.config);
				pendingSnapshot?.disconnect?.();
				pendingSnapshot?.native?.clear();
				pendingSnapshot?.revisions?.clear();
			}
			if (!pendingSnapshot?.revisions || !server.environments || !server.httpServer) releaseSnapshot();
			// A pipelined HTTP/1 response may still be waiting for its socket.
			// On disconnect only the active response gets a close event, so
			// release the whole pipeline through one listener on that socket.
			const pipelines = new WeakMap();
			const countRequest = (req, res) => {
				const socket = req.httpVersionMajor === 1 ? req.socket : null;
				let pending = socket && pipelines.get(socket);
				if (socket && !pending) {
					pending = new Set();
					pipelines.set(socket, pending);
					socket.once('close', () => {
						for (const complete of pending) complete();
					});
				}
				inflightRequests++;
				let finished = false;
				const done = () => {
					if (finished) return;
					finished = true;
					pending?.delete(done);
					res.off('finish', done);
					res.off('close', done);
					inflightRequests--;
				};
				pending?.add(done);
				res.once('finish', done);
				res.once('close', done);
			};
			// In middleware mode Vite does not own the HTTP server, so WS upgrade cannot be attached.
			if (!server.httpServer) {
				server.middlewares?.use?.((req, res, next) => {
					countRequest(req, res);
					next();
				});
				platformEpoch.handlers = {};
				server.config.logger.warn(
					'[svelte-adapter-uws] WebSocket support requires Vite to own the HTTP server. ' +
					'It is not available in middleware mode (server.httpServer is null). ' +
					'WebSocket features will be disabled in dev.'
				);
				return;
			}

			// One client, one address, spelled as production reports it. Node
			// prints an IPv4 client of a dual-stack listener as `::ffff:a.b.c.d`
			// where production reports `a.b.c.d`, so the peer address is
			// canonicalized once per connection, on the socket every reader takes
			// it from: SvelteKit's dev `getClientAddress()` answers
			// `req.socket.remoteAddress`, and so do the authenticate and upgrade
			// paths below. A TLS listener hands requests the socket of its
			// `secureConnection` event, not the raw one.
			const canonicalPeerAddress = (socket) => {
				const address = socket.remoteAddress;
				const canonical = canonicalizeAddress(address);
				if (canonical !== address) {
					Object.defineProperty(socket, 'remoteAddress', { configurable: true, enumerable: true, value: canonical });
				}
			};
			server.httpServer.on('connection', canonicalPeerAddress);
			server.httpServer.on('secureConnection', canonicalPeerAddress);

			const requestServer = server.httpServer;
			requestServer.prependListener?.('request', countRequest);

			/** @type {typeof import('ws').WebSocketServer} */
			let WebSocketServer;
			try {
				({ WebSocketServer } = await import('ws'));
			} catch {
				releaseSnapshot();
				platformEpoch.handlers = {};
				server.config.logger.warn(
					'[svelte-adapter-uws] The "ws" package is not installed. ' +
					'WebSocket features are disabled in dev. Install with: npm i -D ws'
				);
				return;
			}

			await stopLifecycle(lifecycleState);
			const state = {
				generation: 0, active: null, queue: Promise.resolve(), closed: false,
				legacyUpdates: 0, legacyDirty: false, vite5: !server.environments,
				importPending: false, fileEvents: new Set(), id: ++nextLegacyState,
				server, root: path.resolve(server.config.root)
			};
			startup.state = state;
			lifecycleState = state;
			connectWatcherGraphs(server, state);
			const initialFiles = pendingSnapshot?.snapshots ?? snapshotHandlerFiles(HANDLER_CANDIDATES.map(candidate => path.resolve(state.root, candidate)));
			const waiting = new Set();
			const handlerWatch = server.config.server?.watch === null ? null : watchHandlerFiles(server.watcher, initialFiles,
				file => waiting.size > 0 && waiting.has(startupFileKey(file)));
			function retireStartup() {
				releaseSnapshot();
				pendingSnapshot?.selected?.clear();
				waiting.clear();
				state.endStartup = undefined;
			}
			state.closeHandlerWatch = () => { retireStartup(); handlerWatch?.close(); };
			for (const environment of Object.values(server.environments ?? {})) environmentStates.set(environment, state);
			if (!server.environments) {
				// Inline plugins can be reused while Vite creates the replacement
				// server. Closing the old server must retire only its own handler.
				const close = server.close;
				server.close = async () => {
					try { await stopLifecycle(state); }
					finally { await close.call(server); }
				};
			}
			handlerFailed = false;
			handlerEverLoaded = false;
			setHandlerReady(Promise.resolve());
			server.httpServer.once('close', () => {
				requestServer.off?.('request', countRequest);
				stopLifecycle(state).catch(error => console.error('[adapter-uws] Retiring the WebSocket handler on server close failed:', error));
			});
			const root = state.discoveryRoot = discoveryRootFor(server.config.root);
			const adapterOption = await adapterHandlerOption(root, server.config);
			// A replacement server may have retired this setup during config
			// import or handler discovery. Never reinstall its released hooks.
			if (state.closed) return;
			useAdapterPaths(adapterOption);
			const ownPolicy = options.authorizeWireSubscribe;
			const builtPolicy = adapterOption.authorizeWireSubscribe;
			wirePolicy = ownPolicy ?? builtPolicy;
			resetWirePolicy();
			if (builtPolicy !== undefined && wirePolicy !== builtPolicy) {
				server.config.logger.warn(
					`[svelte-adapter-uws] uws({ authorizeWireSubscribe: ${JSON.stringify(ownPolicy)} }) replaces the adapter's ` +
					`websocket.authorizeWireSubscribe: ${JSON.stringify(builtPolicy)} on the dev server only. ` +
					'Remove the plugin option to develop with the policy the build enforces.'
				);
			} else if (builtPolicy === undefined && ownPolicy && adapterOption.configName !== null) {
				server.config.logger.warn(
					`[svelte-adapter-uws] uws({ authorizeWireSubscribe: ${JSON.stringify(ownPolicy)} }) applies to the dev server only. ` +
					'The adapter sets no websocket.authorizeWireSubscribe, so the build uses its default. ' +
					'Set the option on the adapter, the dev server reads it from there.'
				);
			}

			// Vite installs CORS before configureServer. Insert a refusal-only
			// guard ahead of it through Connect's stack to require origin-form
			// targets and apply the auth route's preflight policy. A target on
			// the auth path with a fragment is refused here too, as production
			// refuses it, ahead of Vite's own bare 400 for one. Other paths and
			// methods keep the existing middleware order. Either refusal waits
			// for a body still coming, as production's does. The
			// preflight is refused only while the handler exports an `authenticate`
			// function: production has no auth route without one, and the app
			// answers it.
			const refuseBeforeRouting = async (req, res, next) => {
				const rawTarget = req.originalUrl || req.url;
				const target = typeof rawTarget === 'string' ? rawTarget : '';
				const isOriginForm = target.charCodeAt(0) === 47;
				if (isOriginForm && target.split(/[?#]/)[0] !== wsAuthPath) return next();
				const invalid = !isOriginForm || invalidRequestTarget(target, undefined);
				if (!invalid && req.method !== 'OPTIONS') return next();
				if (!invalid) {
					req.on('error', ignoreRequestError);
					const authHandlers = await waitForHandlers();
					if (req.aborted || res.destroyed) return;
					if (!currentHandlers(state, authHandlers)) {
						res.statusCode = 503;
						req.resume();
						res.end('WebSocket handler reloading');
						return;
					}
					if (!hasAuthRoute(authHandlers.handlers)) return next();
				}
				refuseUnreadBody(req, res, (close) => {
					res.statusCode = invalid ? 400 : 405;
					if (!invalid) res.setHeader('allow', 'POST');
					res.setHeader('content-type', 'text/plain');
					if (close) res.setHeader('connection', 'close');
					res.end(invalid ? 'Bad Request' : 'Method Not Allowed');
				});
			};
			// Connect's empty mount does not match the asterisk form.
			server.middlewares.stack.unshift(
				{ route: '*', handle: refuseBeforeRouting },
				{ route: '', handle: refuseBeforeRouting }
			);

			// Warn if our WS path collides with the Vite HMR WebSocket path.
			const hmrConfig = server.config.server?.hmr;
			if (hmrConfig && typeof hmrConfig === 'object' && hmrConfig.path === wsPath) {
				server.config.logger.warn(
					`[svelte-adapter-uws] WebSocket path "${wsPath}" collides with the Vite HMR path. ` +
					'Set a different path via the websocket.path adapter option or server.hmr.path in vite.config.'
				);
			}

			// Register the client-relay (`game` lane) binary twin (ingress kind
			// `game:1`), matching production - so a dev client can run its input
			// path over `0x03` exactly as it will in prod.
			registerGameIngress();
			registerCursorMoveIngress();

			/** @type {WeakMap<object, string>} */
			const pendingUpgradeRequestIds = new WeakMap();

			wss = new WebSocketServer({
				noServer: true,
				maxPayload: MAX_PAYLOAD_LENGTH_V,
				// One frame per turn. A message that arrives in one read with the
				// subscribe before it must not overtake it, as on uWebSockets.js.
				allowSynchronousEvents: false,
				// Echo the client's offered subprotocol. The production upgrade
				// passes Sec-WebSocket-Protocol straight through, and a client
				// that offered one (the cursor render worker dials with the
				// cursor-lane token) hard-fails its handshake when the echo is
				// missing - so dev must answer the same way or worker-rendered
				// cursors only work in production builds. With no offered
				// protocols this returns false and the header is simply omitted
				// (normal clients unaffected).
				handleProtocols: (protocols) => {
					const first = protocols.values().next().value;
					return first === undefined ? false : first;
				}
			});

			// Custom 101 response headers, the same ones production writes through
			// `res.writeHeader`. `ws` builds the handshake response itself and emits
			// the assembled header lines for inspection before writing them, which
			// is the seam: the upgrade path parks the validated snapshot against the
			// request, and this listener appends it to the response about to go out.
			// Keyed on the request object so a concurrent upgrade cannot take another
			// connection's headers, and weak so an upgrade refused before
			// `handleUpgrade` leaves nothing behind.
			wss.on('headers', (headers, request) => {
				const pending = pendingUpgradeHeaders.get(request);
				if (!pending) return;
				pendingUpgradeHeaders.delete(request);
				for (const [name, value] of Object.entries(pending)) {
					// The array form is several headers of the same name, which is how
					// multiple Set-Cookie is expressed - not one comma-joined value.
					if (Array.isArray(value)) {
						for (let i = 0; i < value.length; i++) headers.push(name + ': ' + value[i]);
					} else {
						headers.push(name + ': ' + value);
					}
				}
			});
			viteServer = server;

			// Load the user's WebSocket handler via Vite's ssrLoadModule (handles
			// TS/aliases/etc.). Resolution goes through the SAME resolver the SSR
			// build uses, so the module dev runs is the module the build bundles.
			// Dev used to resolve independently - its own option, then
			// auto-discovery, never the adapter's `websocket.handler` - so an app
			// that named a handler on the adapter could develop against one set of
			// authorization hooks and ship another. A misconfiguration throws here
			// and aborts dev startup, which is the point: it is the same error the
			// build raises, surfaced at the earliest moment an app can see it.
			PINNED_ORIGIN_V = parse_origin(process.env[adapterOption.envPrefix + 'ORIGIN'] || undefined, adapterOption.envPrefix + 'ORIGIN');
			const checkDevHost = !PINNED_ORIGIN_V && ALLOWED_ORIGINS_V === 'same-origin' ? devHostPolicy(server.config) : null;
			// The auth endpoint's body cap, as production derives it: 64 KiB, or less
			// under BODY_SIZE_LIMIT or a bodyLimits rule matching the path. Only that
			// exact path reaches the hook, so the cap is fixed for the server.
			const bodySizeSetting = process.env[adapterOption.envPrefix + 'BODY_SIZE_LIMIT'];
			const bodySizeLimit = parse_as_bytes(bodySizeSetting ?? '512K');
			if (isNaN(bodySizeLimit)) {
				throw new Error(`Invalid ${adapterOption.envPrefix}BODY_SIZE_LIMIT: '${bodySizeSetting}'. Please provide a numeric value.`);
			}
			DEV_AUTH_BODY_LIMIT = requestBodyLimit(adapterOption.bodyLimits, 'POST', wsAuthPath, Math.min(bodySizeLimit, 64 * 1024));
			const resolvedHandler = await discoverHandler(root, server.config, adapterOption, true);
			if (state.closed) return;

			// Kit 3 serves routes through the runnable SSR environment. Its legacy
			// ssrLoadModule graph is separate, so using it would duplicate shared state.
			useEnvironmentRunner = (server.config.plugins ?? []).some(plugin =>
				plugin?.name === 'vite-plugin-sveltekit-setup' && plugin.api?.options?.paths
			);
			state.started = !!server.httpServer.listening;
			state.listening = server.httpServer.listening ? Promise.resolve() : new Promise(resolve => {
				const ready = () => {
					server.httpServer.off('listening', ready);
					state.cancelListening = null;
					state.started = true;
					resolve();
				};
				state.cancelListening = ready;
				server.httpServer.once('listening', ready);
			});
			let runnerReloadReady;
			state.load = loadDevModule = async (id) => {
				if (useEnvironmentRunner) {
					await (runnerReloadReady ??= devLifecycle.exit(() => connectRunnerReload(server, state)));
					const loads = state.runnerLoads ??= new Set();
					const entry = { id, pending: true };
					loads.add(entry);
					try {
						return await server.environments.ssr.runner.import(viteFile(id));
					} finally {
						entry.pending = false;
						devLifecycle.exit(() => state.endStartup?.(id));
						loads.delete(entry);
					}
				}
				const loading = server.ssrLoadModule(viteFile(id));
				devLifecycle.exit(() => watchEvaluatedModules(server, state));
				if (!state.endStartup) return loading;
				try { return await loading; }
				finally { devLifecycle.exit(() => state.endStartup?.(id)); }
			};

			if (state.vite5) watchLegacySsrUrls(server, state);
			else if (!this?.meta?.viteVersion) keepSsrTransforms(server.environments.ssr, state);
			if (!useEnvironmentRunner) connectLegacyReload(server, state);
			else if (server.config.server.hmr === false) connectNoHmrWatch(server, state);
			const handlerEntry = await resolveModuleFile(server, resolvedHandler?.path ?? null);
			if (state.closed) return;
			state.path = resolvedHandlerPath = handlerEntry.file;
			state.handlerQuery = handlerEntry.query;
			state.handlerRequest = handlerEntry.query ? resolvedHandler.path : null;
			state.from = resolvedHandler?.from;
			state.discover = () => discoverHandler(root, server.config, adapterOption, true);
			// Without a configured handler the file is found by discovery, which
			// runs again whenever one of its candidates appears or goes away.
			state.discovery = !options.handler && !adapterOption.handler;
			state.candidates = HANDLER_CANDIDATES.map(candidate => path.resolve(root, candidate));
			// Without a handler file or option subscription checks allow, as in
			// production without hooks; with one they deny until its instance is live.
			platformEpoch.handlers = state.path ? retiredHandlers : {};

			if (adapterOption.metrics) {
				const metricsPath = moduleOptionPath(adapterOption.metrics, adapterOption.kit);
				const metricsEntry = await resolveModuleFile(server, metricsPath);
				if (state.closed) return;
				state.metrics = metricsEntry.file;
				state.metricsId = metricsEntry.file + metricsEntry.query;
				state.metricsName = adapterOption.metrics;
			}
			const revisions = pendingSnapshot?.revisions;
			const currentSource = id => server.environments.ssr.pluginContainer.load(viteFile(id));
			const handlerId = state.path && handlerImport(state) + state.handlerQuery;
			const selected = new Map();
			const observations = new Map();
			function observeSelection(fileKey, observed) {
				if (observed && observations.get(fileKey) !== changedStartupSource) observations.set(fileKey, observed);
				return observations.get(fileKey);
			}
			function finishEntry(entry, observed) {
				if (selected.get(entry.key) !== entry) return;
				selected.delete(entry.key);
				const fileKey = startupFileKey(entry.file);
				const revision = observeSelection(fileKey, observed);
				if (![...selected.values()].some(other => startupFileKey(other.file) === fileKey)) {
					waiting.delete(fileKey);
					handlerWatch?.resume?.(entry.file, revision);
				}
				if (!selected.size) retireStartup();
			}
			for (const [file, id] of [[state.path, handlerId], [state.metrics, state.metricsId]]) {
				if (!file) continue;
				const key = startupFileKey(id);
				const seen = revisions?.get(key);
				const observed = await startupRevision(revisions, pendingSnapshot?.native, id, currentSource);
				handlerWatch?.add(file, observeSelection(startupFileKey(file), observed));
				if (!revisions || !server.environments || seen?.after) continue;
				// A configure post hook can start this import before its first
				// transform. Leave genuine watcher notifications untouched while
				// deferring synthetic reconciliation for this physical file.
				const entry = { key, file, checking: false, finish: () => devLifecycle.exit(async () => {
					const observed = await startupRevision(revisions, pendingSnapshot?.native, id, currentSource);
					finishEntry(entry, observed);
				}) };
				selected.set(key, entry);
				waiting.add(startupFileKey(file));
			}
			if (selected.size) {
				pendingSnapshot.selected = selected;
				for (const key of revisions.keys()) if (!selected.has(key)) revisions.delete(key);
				state.endStartup = id => {
					const entry = selected.get(startupFileKey(id === state.handlerRequest ? handlerId : id));
					if (entry && !entry.checking) finishEntry(entry);
				};
			} else retireStartup();
			if (state.path || state.metrics) reloadHandlers(state);
			else void state.listening.then(() => {
				if (state.closed || lifecycleState !== state || state.path || state.metrics) return;
				noticeOpenSubscribe({
					handlers: platformEpoch.handlers,
					armed: SUBSCRIBE_AUTHZ_V,
					stated: wirePolicy !== undefined
				});
			});
			// The watcher reports files present when its initial scan ends as
			// initial files, never as created ones. A handler file written
			// between the discovery above and that point is found here.
			if (!state.path) server.watcher?.once?.('ready', async () => {
				if (state.closed || lifecycleState !== state || state.path) return;
				const discovered = (await state.discover())?.path;
				if (state.closed || lifecycleState !== state || state.path || !discovered || !existsSync(discovered)) return;
				state.path = resolvedHandlerPath = discovered;
				if (!state.active) platformEpoch.handlers = retiredHandlers;
				void reloadHandlers(state);
			});

			// Mirror production: an attempted upgrade that arrives as a plain
			// request - a websocket Upgrade without `Connection: upgrade`, or a
			// key alone - never reaches the listener above, and is refused 400
			// here like the rest of the malformed set. Anything else on the path
			// goes on to the application.
			server.middlewares.use((req, res, next) => {
				const url = req.url || '';
				if (req.method !== 'GET' || !url.startsWith(wsPath)) return next();
				let pathname;
				try {
					pathname = new URL(url, 'http://localhost').pathname;
				} catch {
					// At a root mount every path reaches this middleware.
					return next();
				}
				if (pathname !== wsPath || !isWebSocketUpgradeAttempt(readRawHandshake(req.rawHeaders))) return next();
				res.statusCode = 400;
				res.setHeader('content-type', 'text/plain');
				res.end('Bad Request');
			});

			// /__ws/auth middleware: runs the user's `authenticate` hook as a normal
			// HTTP POST so session cookies are refreshed via a standard Set-Cookie
			// on a 200-series response. Mirrors the production handler in dev.
			server.middlewares.use(wsAuthPath, async (req, res, next) => {
				// Mirror production, which refuses a target with a raw byte or a `#`
				// on every route: node's parser has refused the raw bytes already,
				// and hands a `#` on, which this mount matches through. A target
				// that is not a path (`http://host/__ws/auth`) is refused too: uWS
				// answers it before any route, and connect keeps its scheme and host
				// in front of what remains after it strips the mount, so the URL
				// built below would read that scheme into its host
				// (`https://pinned.examplehttp//host`).
				// A refusal before the body is read is written once a body still
				// coming has been read and discarded, as production's is (see
				// refuseUnreadBody).
				/**
				 * @param {number} status
				 * @param {string} text
				 * @param {Record<string, string>} fields
				 */
				const refuseBeforeBody = (status, text, fields) => refuseUnreadBody(req, res, (close) => {
					res.statusCode = status;
					for (const name in fields) res.setHeader(name, fields[name]);
					if (close) res.setHeader('connection', 'close');
					res.end(text);
				});
				const authTarget = req.originalUrl || req.url || '';
				if (invalidRequestTarget(authTarget, undefined)) {
					refuseBeforeBody(400, 'Bad Request', { 'content-type': 'text/plain' });
					return;
				}
				// Connect matches a mount without regard to case and with anything
				// after a `/` or `.` (`/__WS/AUTH`, `/__ws/auth/x`, `/__ws/auth.json`),
				// and strips it from `req.url`. Production routes the exact path only
				// and hands every other spelling to the application.
				if (targetPath(authTarget) !== wsAuthPath) { next(); return; }
				req.on('error', ignoreRequestError);
				if (req.method === 'POST') retryFailedInit(state);
				const authHandlers = await waitForHandlers();
				if (req.aborted || res.destroyed) return;
				if (!currentHandlers(state, authHandlers) || handlerFailed) {
					refuseBeforeBody(handlerFailed && !state.importPending ? 500 : 503,
						state.importPending ? legacyImportMessage : handlerFailed ? 'WebSocket handler unavailable' : 'WebSocket handler reloading', {});
					return;
				}
				const userHandlers = authHandlers.handlers;
				if (!hasAuthRoute(userHandlers)) { next(); return; }
				if (req.method !== 'POST') {
					refuseBeforeBody(405, 'Method Not Allowed', { allow: 'POST', 'content-type': 'text/plain' });
					return;
				}

				const headers = http1Headers(req);

				if (!AUTH_PATH_SKIP_ORIGIN_V && !isAuthOriginAccepted(headers, {
					allowedOrigins: ALLOWED_ORIGINS_V,
					// Same ORIGIN-env pin as production. Without it the `same-origin`
					// mode compares the request Origin against the Host header, which
					// a non-browser client controls - two attacker-supplied values
					// compared against each other. Dev being MORE permissive than
					// production is the direction that misleads: the developer's own
					// testing passes and the deployment refuses.
					pinnedOrigin: PINNED_ORIGIN_V,
					// Under `server.https` Vite terminates TLS, as production does
					// under SSL_CERT, and a same-origin Origin is then `https://`.
					isTls: !!req.socket?.encrypted,
					hasUpgradeHook: false
				}, AUTH_PATH_REQUIRE_ORIGIN_V)) {
					refuseBeforeBody(403, 'Origin not allowed', { 'content-type': 'text/plain' });
					return;
				}

				// Without ORIGIN the Host value becomes the request URL's authority,
				// so one that is not an authority - `a/other?` - would put its own
				// path in front of the target. Production refuses it before reading
				// the body, and with ORIGIN set builds the URL on that and reads no
				// Host at all; node's parser hands such a value on.
				if (!PINNED_ORIGIN_V && invalidHost(headers['host'])) {
					refuseBeforeBody(400, 'Bad Request', { 'content-type': 'text/plain' });
					return;
				}

				if (!options.devSkipOriginCheck && checkDevHost && !checkDevHost(headers['host'])) {
					refuseBeforeBody(403, 'Host not allowed', { 'content-type': 'text/plain' });
					return;
				}

				const overHttp2 = req.httpVersionMajor >= 2;
				const AUTH_BODY_LIMIT = DEV_AUTH_BODY_LIMIT;
				// Closing the connection behind an answer is HTTP/1.1's to say;
				// over HTTP/2 the answer ends the stream and the rest is drained.
				/** @param {boolean} close */
				const closeBehind = (close) => {
					if (close && !overHttp2) res.setHeader('connection', 'close');
				};
				// The 413 for a body past the cap waits for the rest, read and
				// discarded, within the drain limit; past it, it closes the
				// connection, as production's does.
				/** @param {boolean} close */
				const answerOversized = (close) => {
					res.statusCode = 413;
					if (!overHttp2) res.statusMessage = 'Content Too Large';
					res.setHeader('content-type', 'text/plain');
					closeBehind(close);
					res.end('Content Too Large');
				};
				const declaredLength = parseInt(headers['content-length'], 10);
				if (declaredLength > AUTH_BODY_LIMIT) {
					refuseUnreadBody(req, res, answerOversized, AUTH_BODY_LIMIT);
					return;
				}
				// As production, a request that frames no body gets no reader.
				const carriesBody = overHttp2
					? !/** @type {import('node:http2').Http2ServerRequest} */ (req).stream?.endAfterHeaders
					: declaresBody(headers);
				const input = carriesBody
					? authRequestBody(req, AUTH_BODY_LIMIT, {
						// The budget is the transport's, as in production: the 413
						// goes out whatever the hook is doing, unless an answer
						// already has.
						refuse: (close) => { if (!res.headersSent && !res.destroyed) answerOversized(close); },
						close: () => { res.destroy(); }
					})
					: null;
				// Settle the body for the answer about to be written: false or
				// true for whether that answer closes the connection, null when
				// it must not be written.
				/**
				 * @param {boolean} canClose
				 * @returns {Promise<boolean | null>}
				 */
				const settleBody = async (canClose) => {
					const settled = input === null ? false : input.answer(canClose);
					const close = settled === false ? false : await settled;
					if (close === null || req.aborted || res.destroyed || res.headersSent) return null;
					const current = await stillCurrent(state, authHandlers);
					if (req.aborted || res.destroyed || res.headersSent) return null;
					if (!current) {
						res.statusCode = 503;
						closeBehind(true);
						res.end('WebSocket handler reloading');
						return null;
					}
					return close;
				};

				// A host that passed the check above can still be one the URL
				// parser refuses, as production answers it.
				const origin = PINNED_ORIGIN_V || ((req.socket?.encrypted ? 'https://' : 'http://') + headers['host']);
				// As production: the hook's `request.signal` aborts when the client
				// goes away before the answer is written, body or not, and the
				// disconnect cancels the read of a Response body the hook returned.
				const controller = new AbortController();
				/** @type {{ cancelResponse: (() => void) | null }} */
				const reading = { cancelResponse: null };
				let gone = false;
				res.once('close', () => {
					if (res.writableFinished) return;
					gone = true;
					reading.cancelResponse?.();
					controller.abort();
				});
				// The target as the client sent it, not the remainder connect leaves
				// in `req.url` (`/`). Production drops the `?` of an empty query.
				const url = authTarget.length > wsAuthPath.length + 1 ? authTarget : wsAuthPath;
				let request;
				try {
					request = new Request(origin + url, {
						method: 'POST',
						headers,
						body: input?.body,
						signal: controller.signal,
						// @ts-expect-error
						duplex: 'half'
					});
				} catch {
					const close = await settleBody(true);
					input?.release();
					if (close === null) return;
					res.statusCode = 400;
					res.setHeader('content-type', 'text/plain');
					closeBehind(close);
					res.end('Bad Request');
					return;
				}

				const cookies = createCookies(headers['cookie'], request.url);
				const clientIp = req.socket?.remoteAddress || '';
				const authRequestId = resolveRequestId(headers['x-request-id']) || randomUUID();
				// Its prototype is the accepting instance's platform, which is how
				// subscription checks through it find their owner.
				const authPlatform = Object.create(authHandlers.instance?.platform ?? platform);
				authPlatform.requestId = authRequestId;
				const event = {
					request,
					headers,
					cookies,
					url,
					remoteAddress: clientIp,
					getClientAddress: () => clientIp,
					platform: authPlatform
				};

				// Set once the hook's answer is going on `res`. Before that point a
				// body that fails, a status that is no final status node can write,
				// or a value node's HTTP/1.1 writer refuses answers the catch's 500
				// with nothing of the hook's on it. What node's HTTP/1.1 writer
				// refuses only as it writes, such as a `trailer` on a response it
				// does not chunk, leaves `res` holding the hook's answer, and the
				// catch closes the connection instead.
				let writing = false;
				try {
					// Every answer below goes through settleBody, which answers 503
					// instead when this handler retired while the hook ran.
					const result = await Promise.resolve(userHandlers.authenticate(event));
					// Returned after the client left: nothing reads the body.
					if (gone) { discardResponseBody(result); return; }

					if (result === false) {
						const outCookies = cookies._serialize().map(wireValue);
						if (!overHttp2) {
							for (const cookie of outCookies) validateHeaderValue('set-cookie', cookie);
						}
						const close = await settleBody(true);
						if (close === null) return;
						res.statusCode = 401;
						writing = true;
						res.setHeader('content-type', 'text/plain');
						if (outCookies.length > 0) res.setHeader('set-cookie', outCookies);
						closeBehind(close);
						res.end('Unauthorized');
						return;
					}

					if (result instanceof Response) {
						// A network-error Response (`Response.error()`) has status 0, and
						// a 1xx is no final status.
						if (!(Number.isInteger(result.status) && result.status >= 200 && result.status <= 999)) {
							discardResponseBody(result);
							throw new RangeError('the authenticate hook returned a Response with status ' + result.status);
						}
						// Read first, as production reads it.
						const buf = result.body ? await readResponseBytes(result.body, reading) : null;
						if (req.aborted || res.destroyed) return;
						/** @type {Array<[string, string]>} */
						const outHeaders = [];
						const nominated = responseConnectionHeaders(result.headers);
						for (const [hk, hv] of result.headers) {
							if (hk === 'set-cookie') continue;
							if (isResponseHopHeader(hk, nominated)) continue;
							if (hk === 'content-length') {
								// The body's own length is node's to write. A 304 has no
								// body and keeps the length the hook declares, when that
								// reads as one the way production's endBodyless reads it.
								const declared = result.status === 304 ? notModifiedLength(hv) : null;
								if (declared !== null) outHeaders.push([hk, declared]);
								continue;
							}
							outHeaders.push([hk, hv]);
						}
						const outCookies = [
							...(nominated?.has('set-cookie') ? [] : result.headers.getSetCookie()),
							...cookies._serialize().map(wireValue)
						];
						if (!overHttp2) {
							// What HTTP/1.1's setHeader would refuse partway through, which
							// is a control character. A Headers name is
							// already a token; over HTTP/2 node writes these values, as
							// production does.
							for (const [hk, hv] of outHeaders) validateHeaderValue(hk, hv);
							for (const cookie of outCookies) validateHeaderValue('set-cookie', cookie);
						}
						const close = await settleBody(buf !== null || bodylessCanClose(result.status, responseContentLength(result.headers)));
						if (close === null) return;
						// Over HTTP/2 the setter refuses 600-999 before storing it.
						res.statusCode = result.status;
						writing = true;
						for (const [hk, hv] of outHeaders) res.setHeader(hk, hv);
						if (outCookies.length > 0) res.setHeader('set-cookie', outCookies);
						closeBehind(close);
						if (buf !== null) res.end(buf);
						else res.end();
						return;
					}

					const outCookies = cookies._serialize().map(wireValue);
					if (!overHttp2) {
						for (const cookie of outCookies) validateHeaderValue('set-cookie', cookie);
					}
					// No answer leaves a body behind it, and a 204 cannot carry the
					// close, as production's cannot: it waits for the rest.
					if ((await settleBody(false)) === null) return;
					res.statusCode = 204;
					writing = true;
					if (outCookies.length > 0) res.setHeader('set-cookie', outCookies);
					res.end();
				} catch (err) {
					if (req.aborted || res.destroyed) return;
					// A body over its budget was answered 413 as it went over.
					if (input?.refused) return;
					// Same event and echo as the production endpoint: a
					// developer verifying correlation under `vite dev` must
					// see the id and the structured record, not dev-only
					// prose.
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.authenticate',
						event: 'runtime.authenticate.failed',
						severity: 'error',
						dataClass: 'application',
						message: 'The WebSocket authentication endpoint failed.',
						attributes: { requestId: authRequestId, error: diagnosticError(err) }
					});
					if (writing) {
						res.destroy();
						return;
					}
					const close = await settleBody(true);
					if (close === null) return;
					res.statusCode = 500;
					res.setHeader('content-type', 'text/plain');
					if (authRequestId) res.setHeader('x-request-id', authRequestId);
					closeBehind(close);
					res.end('Internal Server Error');
				} finally {
					input?.release();
				}
			});

			// The dev dashboard: the live page, its SSE stream, a JSON snapshot
			// for the reconnect gap, and the static downloadable report - all
			// rendered by one render path in dev-dashboard.js and all behind the
			// same loopback gate. The gate refuses before anything else because
			// the page aggregates diagnostics for every connection on this
			// server, and `vite dev --host` binds the listener wide.
			if (dashboardPath !== null) {
				const dashboardSnapshot = createDashboardSnapshots({
					now: () => now(),
					introspect: () => platform.introspect(),
					topicCounts: () => {
						const counts = new Map();
						for (const [, topics] of subscriptions) {
							for (const topic of topics) counts.set(topic, (counts.get(topic) ?? 0) + 1);
						}
						return counts;
					}
				});
				const MAX_DASHBOARD_STREAMS = 32;
				/** @typedef {{ res: import('node:http').ServerResponse, blocked: boolean }} DashboardStream */
				/** @type {Set<DashboardStream>} */
				const dashboardStreams = new Set();
				/** @type {ReturnType<typeof setInterval> | null} */
				let dashboardTimer = null;
				const stopDashboardTimer = () => {
					if (dashboardTimer !== null) {
						clearInterval(dashboardTimer);
						dashboardTimer = null;
					}
				};
				/** @param {DashboardStream} stream */
				const releaseDashboardStream = (stream) => {
					dashboardStreams.delete(stream);
					if (dashboardStreams.size === 0) stopDashboardTimer();
				};
				/** @param {DashboardStream} stream @param {string} frame */
				const writeDashboardFrame = (stream, frame) => {
					const { res } = stream;
					try {
						if (!res.write(frame)) {
							stream.blocked = true;
							res.once('drain', () => { stream.blocked = false; });
						}
					} catch {
						releaseDashboardStream(stream);
						res.destroy();
					}
				};
				const dashboardFrame = () => 'data: ' + JSON.stringify(dashboardSnapshot()) + '\n\n';
				const broadcastDashboard = () => {
					// Share one fresh snapshot among writable streams. A slow
					// observer skips updates until it drains, without a backlog.
					let frame;
					for (const stream of dashboardStreams) {
						const { res } = stream;
						if (res.destroyed || res.writableEnded) releaseDashboardStream(stream);
						else if (!stream.blocked && !res.writableNeedDrain) {
							frame ??= dashboardFrame();
							writeDashboardFrame(stream, frame);
						}
					}
				};
				server.httpServer?.once('close', () => {
					for (const { res } of dashboardStreams) {
						try { res.end(); } catch { /* already gone */ }
					}
					dashboardStreams.clear();
					stopDashboardTimer();
				});
				server.middlewares.use(dashboardPath, (req, res, next) => {
					// Connect hands this mount every spelling that matches it without
					// regard to case, and the path followed by a `.`, and strips the
					// mount from `req.url`. The dashboard answers its own path and the
					// paths under it as written, and leaves the rest to the application.
					const dashboardTarget = targetPath(req.originalUrl || req.url || '');
					if (dashboardTarget !== dashboardPath && !dashboardTarget.startsWith(dashboardPath + '/')) {
						next();
						return;
					}
					// Deliberately NOT gated on handlerReady. The dashboard reads
					// only `platform` and the live `subscriptions` map, both of
					// which exist before any user handler loads; awaiting the
					// handler would instead make the diagnostics page hang on a
					// slow or stuck handler import or init hook - exactly the
					// situation the page exists to help diagnose.
					const refuse = (status, message) => {
						// Drain the unread request body first: a refusal written
						// while the client is still sending never reaches it -
						// the server's response sits behind the unconsumed
						// stream and the client sees a reset instead of the
						// status.
						req.resume();
						res.statusCode = status;
						res.setHeader('content-type', 'text/plain');
						if (status === 405) res.setHeader('allow', 'GET');
						res.end(message);
					};
					const dashboardHeaders = http1Headers(req);
					const access = checkDashboardAccess({
						remoteAddress: req.socket?.remoteAddress,
						host: dashboardHeaders['host'] ?? null,
						origin: dashboardHeaders['origin'] ?? null,
						secFetchSite: dashboardHeaders['sec-fetch-site']
					});
					if (!access.allowed) {
						refuse(403, 'Forbidden: dev dashboard is loopback-only (' + access.reason + ')');
						return;
					}
					if (req.method !== 'GET') {
						refuse(405, 'Method Not Allowed');
						return;
					}
					const subPath = dashboardTarget.slice(dashboardPath.length);
					if (subPath === '/' || subPath === '') {
						res.statusCode = 200;
						res.setHeader('content-type', 'text/html; charset=utf-8');
						res.setHeader('cache-control', 'no-store');
						res.end(renderAppShell(dashboardSnapshot(), { live: true, basePath: dashboardPath }));
						return;
					}
					if (subPath === '/report') {
						// The same document as the live page minus the stream: a
						// self-contained file for bug reports. It carries this
						// dev session's topic names, so it is an attachment the
						// developer reviews, never something fetched by tooling.
						res.statusCode = 200;
						res.setHeader('content-type', 'text/html; charset=utf-8');
						res.setHeader('cache-control', 'no-store');
						res.setHeader('content-disposition', 'attachment; filename="uws-diagnostic-report.html"');
						res.end(renderAppShell(dashboardSnapshot(), { live: false, basePath: dashboardPath }));
						return;
					}
					if (subPath === '/snapshot') {
						res.statusCode = 200;
						res.setHeader('content-type', 'application/json');
						res.setHeader('cache-control', 'no-store');
						res.end(JSON.stringify(dashboardSnapshot()));
						return;
					}
					if (subPath === '/events') {
						if (dashboardStreams.size >= MAX_DASHBOARD_STREAMS) {
							refuse(503, 'Too many open dashboard event streams');
							return;
						}
						res.statusCode = 200;
						res.setHeader('content-type', 'text/event-stream');
						res.setHeader('cache-control', 'no-store');
						// The incoming request can finish long before its event stream.
						const stream = { res, blocked: false };
						const release = () => releaseDashboardStream(stream);
						res.once('close', release);
						res.once('error', release);
						dashboardStreams.add(stream);
						writeDashboardFrame(stream, 'retry: 2000\n\n' + dashboardFrame());
						if (dashboardTimer === null && dashboardStreams.size > 0) {
							dashboardTimer = setInterval(broadcastDashboard, 1000);
							// A watched dashboard must never hold the dev process open.
							if (typeof dashboardTimer.unref === 'function') dashboardTimer.unref();
						}
						return;
					}
					refuse(404, 'Not Found');
				});
			}

			server.httpServer?.on('upgrade', async (req, socket, head) => {
				const startedAt = processMonotonicNow();
				// Node releases its socket error listener before an upgrade await.
				socket.on('error', () => socket.destroy());
				try {
					const target = req.url || '';
					const rawPath = targetPath(target);
					let refusedTarget = invalidRequestTarget(target, undefined);
					if (!refusedTarget && rawPath !== wsPath) {
						// Route by the raw spelling. Keep refusing aliases that only
						// resolve onto our path; other upgrade routes remain their owner's.
						try {
							if (new URL(target, 'http://localhost').pathname !== wsPath) return;
						} catch { /* an unparseable target receives the same 400 */ }
						refusedTarget = true;
					}
					if (!refusedTarget && req.method !== 'GET') {
						socket.end('HTTP/1.1 405 Method Not Allowed\r\nAllow: GET\r\nConnection: close\r\n\r\n');
						return;
					}
					const handshakeRefusal = refusedTarget ? 400 : webSocketHandshakeRefusal(readRawHandshake(req.rawHeaders));
					if (handshakeRefusal !== null) {
						socket.end(handshakeRefusal === 400
							? 'HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: 11\r\nConnection: close\r\n\r\nBad Request'
							: 'HTTP/1.1 426 Upgrade Required\r\nUpgrade: websocket\r\nSec-WebSocket-Version: ' + WEBSOCKET_VERSION +
								'\r\nContent-Type: text/plain\r\nContent-Length: 16\r\nConnection: Upgrade, close\r\n\r\nUpgrade Required');
						return;
					}
					if (!options.devSkipOriginCheck && checkDevHost && !checkDevHost(req.headers.host)) {
						socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nHost not allowed');
						return;
					}
					// The missing-Origin branch delegates trust to an app upgrade hook.
					// Resolve the handler before reading that authority: configureServer
					// starts module loading without awaiting it, so an upgrade arriving in
					// that window used to observe an empty userHandlers object and get 403,
					// even though the same request is accepted once the hook has loaded (and
					// by production, whose handler is static before it begins listening).
					retryFailedInit(state);
					const upgradeHandlers = await waitForHandlers();
					if (!currentHandlers(state, upgradeHandlers)) {
						socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\nWebSocket handler reloading');
						return;
					}
					const userHandlers = upgradeHandlers.handlers;
					if (socket.destroyed) return;

					// Mirror production: enforce allowedOrigins on the dev WSS
					// upgrade. The dev plugin runs on a localhost port that is
					// reachable from any other process on the machine - a hostile
					// page in another browser tab can connect just like it can to
					// the production endpoint, so we apply the same gate. Apps
					// that need to accept dev connections from arbitrary origins
					// can set `allowedOrigins: '*'` or pass `devSkipOriginCheck:
					// true` to the plugin.
					if (!options.devSkipOriginCheck) {
						/** @type {Record<string, string>} */
						const upgHeaders = {};
						for (const [k, v] of Object.entries(req.headers)) {
							if (typeof v === 'string') upgHeaders[k] = v;
							else if (Array.isArray(v)) upgHeaders[k] = v.join(', ');
						}
						if (!isOriginAllowed(upgHeaders['origin'], upgHeaders, {
							allowedOrigins: ALLOWED_ORIGINS_V,
							// See the auth-path check above: production honours ORIGIN as
							// the authoritative host pin, and dev must not be looser.
							pinnedOrigin: PINNED_ORIGIN_V,
							isTls: !!req.socket?.encrypted,
							hasUpgradeHook: !!userHandlers.upgrade
						})) {
							socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nOrigin not allowed');
							socket.destroy();
							return;
						}
					}

					// If user has an upgrade handler, run it for auth
					let userData = {};
					let requireGrants = false;
					// If the handler file exists but failed to load, reject the
					// upgrade so a broken auth handler does not silently degrade
					// to open access.
					if (handlerFailed) {
						if (state.importPending) {
							socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n' + legacyImportMessage);
							return;
						}
						socket.write(
							'HTTP/1.1 500 Internal Server Error\r\n' +
							'Content-Type: text/plain\r\n\r\n' +
							'WebSocket handler failed to load - check the server console'
						);
						socket.destroy();
						return;
					}

					/** @type {Record<string, string>} */
					const upgradeHeaders = {};
					for (const [key, value] of Object.entries(req.headers)) {
						if (typeof value === 'string') upgradeHeaders[key] = value;
						else if (Array.isArray(value)) upgradeHeaders[key] = value.join(', ');
					}
					const wsRequestId = resolveRequestId(upgradeHeaders['x-request-id']) || randomUUID();

					if (userHandlers.upgrade) {
						try {
							const result = await Promise.resolve(
								userHandlers.upgrade({
									headers: upgradeHeaders,
									cookies: parseCookies(upgradeHeaders['cookie']),
									url: target,
									remoteAddress: req.socket?.remoteAddress || '',
									requestId: wsRequestId,
									traceContext: trace.current()
								})
							);
							if (socket.destroyed) { discardUpgradeRefusal(result); return; }
							const refusal = upgradeRefusalResponse(result);
							if (refusal !== null) {
								/** @type {{ cancelResponse?: (() => void) | null }} */
								const reading = {};
								const stop = () => reading.cancelResponse?.();
								socket.once('close', stop);
								const answer = await readUpgradeRefusal(refusal, reading).finally(() => socket.off('close', stop));
								if (!socket.destroyed) socket.end(refusalBytes(answer));
								return;
							}
							const wrapped = isUpgradeResponse(result);
							userData = wrapped ? result.userData : result;
							// Only an object accepts, as in production; see handler.js.
							if (!userData) {
								if (userData !== false) reportEmptyUpgradeAnswer(userHandlers.upgrade, userData);
								socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\n\r\nUnauthorized');
								socket.destroy();
								return;
							}
							if (wrapped) {
								// Validated exactly as production validates it, so a malformed
								// header name or value throws here rather than reaching the
								// handshake - an app cannot verify a broken upgrade in dev and
								// fail only in production. The snapshot is what gets written, so
								// what was checked is what goes out.
								const responseHeaders = snapshotUpgradeHeaders(result.headers);
								if (responseHeaders && Object.keys(responseHeaders).length > 0) {
									// The same advisory production gives, from the same shared
									// helper and once per process, so the dev warning cannot
									// drift from the production one.
									warnSetCookieOnUpgradeOnce(responseHeaders);
									pendingUpgradeHeaders.set(req, responseHeaders);
								}
							}
							userData = copyUpgradeUserData(userData);
							requireGrants = wirePolicy === undefined;
						} catch (err) {
							emitOperationalEvent({
								source: 'svelte-adapter-uws',
								component: 'runtime.websocket-upgrade',
								event: 'runtime.websocket-upgrade.failed',
								severity: 'error',
								dataClass: 'application',
								message: 'The WebSocket upgrade hook failed.',
								attributes: { requestId: wsRequestId, error: diagnosticError(err) }
							});
							socket.write(
								'HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\n' +
								(wsRequestId ? 'X-Request-ID: ' + wsRequestId + '\r\n' : '') +
								'\r\nInternal Server Error'
							);
							socket.destroy();
							return;
						}
					}

					const current = await stillCurrent(state, upgradeHandlers);
					if (socket.destroyed) return;
					if (!current) {
						socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\nWebSocket handler reloading');
						return;
					}
					wss.handleUpgrade(req, socket, head, (ws) => {
						// Ensure remoteAddress is always present in userData, matching
						// what the production handler injects. Plugins like ratelimit
						// depend on ws.getUserData().remoteAddress for per-IP keying.
						const remoteAddress = /** @type {any} */ (userData).remoteAddress
							|| req.socket?.remoteAddress
							|| '';
						const merged = { .../** @type {any} */ (userData), remoteAddress, [WS_UPGRADE_GRANTS]: requireGrants, [WS_UPGRADE_STARTED]: startedAt };
						pendingUpgradeRequestIds.set(ws, wsRequestId);
						/** @type {any} */ (ws).__userData = merged;
						wss.emit('connection', ws, req, upgradeHandlers.instance);
					});
				} catch {
					// No rejection may escape the HTTP server's event callback.
					socket.destroy();
				}
			});

			wss.on('connection', (ws, _request, accepting) => {
				const userHandlers = accepting?.handlers ?? platformEpoch.handlers;
				// `ws` emits a connection-level error before closing with 1009 when
				// maxPayload is exceeded. Consume that expected boundary event so an
				// oversized dev frame cannot become an uncaught process exception.
				ws.on('error', (err) => {
					if (err?.code !== 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
						console.error('[ws] dev connection error:', err);
					}
				});

				const userData = /** @type {any} */ (ws).__userData || {};
				const carriedFromUpgrade = pendingUpgradeRequestIds.get(ws);
				if (carriedFromUpgrade !== undefined) pendingUpgradeRequestIds.delete(ws);
				const carriedRequestId = carriedFromUpgrade !== undefined
					? carriedFromUpgrade
					: (Object.hasOwn(userData, CARRY_REQUEST_ID) ? userData[CARRY_REQUEST_ID] : undefined);
				assert(typeof carriedRequestId === 'string', 'ws.request-id-carry', null);
				/** @type {ReturnType<typeof wrapWebSocket>} */
				let wrapped;
				let openContext;
				// Same containment as the production handler: an internal setup
				// step that throws after the handshake completed closes only this
				// connection with 1011 and leaves no live entry behind. The close
				// listener is registered further down, so neither app hook runs.
				try {
					connections.add(ws);
					subscriptions.set(ws, new SocketTopics());
					// Same decision as the production handler and the test harness:
					// claim the slots as own properties before anything writes one,
					// so an accessor on the prototype chain cannot swallow the write.
					declareConnectionSlots(userData);
					userData[WS_SUBSCRIPTIONS] = createUnaccountedSubscriptionRegistry();
					// The accepting instance's platform as prototype names its owner.
					const wsPlatform = Object.create(accepting?.platform ?? platform);
					wsPlatform.requestId = typeof carriedRequestId === 'string' ? carriedRequestId : randomUUID();
					Object.defineProperty(wsPlatform, 'connectionTraceContext', { value: null });
					wsPlatform[WS_RELEASE_MEMBERSHIP] = (_wrapped, ud, topic) => {
						if (ws.readyState !== 1) return null;
						subscriptions.get(ws)?.delete(topic);
						return removeLogicalSubscription(ud[WS_SUBSCRIPTIONS], topic);
					};
					wsPlatform[WS_CURSOR_MOVE_DISPATCH] = (wrappedWs, msg, connPlatform) =>
						dispatchCursorMoveToMessageHook(getMountedMessageHook(wrappedWs), wrappedWs, msg, connPlatform);
					userData[WS_PLATFORM] = wsPlatform;
					if (carriedFromUpgrade === undefined && Object.hasOwn(userData, CARRY_REQUEST_ID)) {
						delete userData[CARRY_REQUEST_ID];
					}
					// Attribution parity with the production handler: resolved once,
					// before the app open hook, fail-closed. Dev must refuse exactly the
					// resolver production refuses, or the failure ships unseen.
					try {
						installAttribution(userHandlers.attribution, userData);
					} catch (err) {
						reportAttributionFailureV(wsPlatform.requestId, err);
						// The dev close listener is registered further down, so this early
						// exit must undo the connection-tracking inserts itself; the app
						// close hook stays silent, matching an open hook that never ran.
						connections.delete(ws);
						subscriptions.delete(ws);
						try { endDevSocket(ws, 1008, 'Attribution failed'); } catch { /* socket already gone */ }
						return;
					}
					const sessionId = randomUUID();
					userData[WS_SESSION_ID] = sessionId;
					userData[WS_STATS] = {
						openedAt: Date.now(),
						messagesIn: 0,
						messagesOut: 0,
						bytesIn: 0,
						bytesOut: 0
					};
					wrapped = wrapWebSocket(ws, userData);
					wsWrappers.set(ws, wrapped);
					subscriptionOwners.set(wrapped, userHandlers);
					openContext = createOpenContext(userHandlers, userData[WS_PLATFORM], wrapped);

					const welcome = '{"type":"welcome","wireRevision":' + WIRE_REVISION + ',"sessionId":"' + sessionId + '","maxPayloadLength":' + MAX_PAYLOAD_LENGTH_V + '}';
					if (sendControlV(ws, welcome) !== CONTROL_DELIVERED_V) throw new Error('Welcome frame refused');
				} catch (err) {
					connections.delete(ws);
					subscriptions.delete(ws);
					wsWrappers.delete(ws);
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.websocket-open',
						event: 'runtime.websocket-open.failed',
						severity: 'error',
						dataClass: 'application',
						message: 'Connection setup failed after the upgrade completed.',
						attributes: { requestId: userData[WS_PLATFORM]?.requestId ?? carriedRequestId, error: diagnosticError(err) }
					});
					try { endDevSocket(ws, 1011, 'Connection setup failed'); } catch { /* socket already gone */ }
					return;
				}

				// Call user open handler
				if (userHandlers.open) runOpenHook(userHandlers, wrapped, openContext);

				ws.on('message', async (raw, isBinary) => {
					try {
						// A frame that arrives while a reload decides this socket's owner
						// waits for it; a socket its instance retired runs no more hooks,
						// control frames included. Settled, nothing is awaited here. Every
						// retirement closes the sockets its instance accepted before another
						// instance can accept one, so an open socket belongs to the live one.
						if (!handlersSettled) await waitForHandlers();
						if (ws.readyState !== 1) return;
						// Convert to ArrayBuffer (matching uWS interface)
						const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(/** @type {any} */ (raw));
						const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
						bumpInV(userData, arrayBuffer);

						// Binary clock-sync ping (client->server 0x05, provisional liveness:1),
						// mirroring handler.js and testing.js.
						if (isBinary && buf.byteLength > 0 && buf[0] === WIRE_CLOCK_SYNC_TAG) {
							const ccaps = userData[WS_CAPS];
							if (ccaps !== undefined && ccaps.has(LIVENESS_CAP)) {
								const ping = parseClockSyncPing(buf);
								if (ping !== null) {
									const s = wallEpoch();
									if (typeof s === 'number' && Number.isFinite(s)) {
										sendControlV(ws, buildClockSyncPong(ping.c, s), true);
									}
								}
								return;
							}
						}

						// Binary ingress (client->server 0x03), mirroring the production
						// handler: an ingress-capable connection's id-addressed binary
						// frames decode and route here ahead of the JSON control block
						// and the app hook. Only an actual 0x03 frame pays the cap lookup.
						if (isBinary && buf[0] === 0x03) {
							const icaps = userData[WS_CAPS];
							if (icaps !== undefined && icaps.has(WIRE_INGRESS_CAP)) {
								await runAdmittedMessageWork(messageAdmission, wrapped, { data: buf, platform: userData[WS_PLATFORM] }, runIngressApplicationWorkV, rejectApplicationMessageV);
								return;
							}
						}

						// Oversized control-shaped frame: reject explicitly instead of a
						// silent fall-through. Mirrors handler.js + testing.js.
						if (!isBinary && buf.byteLength >= 8192 && isControlFramePrefix(buf)) {
							// Count the reject bytes into the connection's outbound total, matching
							// handler.js so the dev server and the real handler agree on a close
							// hook's byte accounting.
							const rejectFrame = controlFrameTooLargeFrame(buf.byteLength);
							sendControlV(ws, rejectFrame);
							return;
						}

						// Handle subscribe/unsubscribe/subscribe-batch from client store.
					// Byte-prefix check: compact control frames begin `{"type":` (8 bytes);
					// skip JSON.parse for non-control application messages.
					// 8192 bytes matches the production handler ceiling and is large
					// enough for a subscribe-batch with many topics.
					//
					// `msg` is hoisted to outer scope so it can be forwarded to the
					// user handler in the fall-through delegation below. When the
					// prefix matched and JSON.parse produced an object that did NOT
					// match any known control type, the parsed value reaches plugin-
					// layer dispatchers (e.g. svelte-realtime's `onJsonMessage`)
					// directly, so they don't re-run TextDecoder + JSON.parse on
					// every frame.
						/** @type {any} */
						let msg;
						if (!isBinary && buf.byteLength < 8192 && isControlFramePrefix(buf)) {
							try {
								msg = JSON.parse(buf.toString());
							} catch {
								// Malformed text reaches the application as raw bytes.
							}
							if (carriesPreParsedEnvelope(msg)) {
								if (msg.type === 'subscribe' && typeof msg.topic === 'string') {
									const ref = hasRefValue(msg.ref) ? msg.ref : null;
									// A recovery a whole-session resume frame deferred to this topic is taken
									// by this frame, so a refused subscribe leaves nothing behind, except that a
									// refusal asking for a retry hands it back below (returnDeferredRecover). It
									// rides as the `recover` the frame did not carry only when the frame has a
									// ref to hear the answer and no `recover` field.
									const _kept = takeDeferredRecover(wrapped.getUserData(), msg.topic);
									const _recover = msg.recover !== undefined ? msg.recover : (ref !== null ? _kept : undefined);
									// A recover subscribe without a ref is refused loudly and
									// FIRST, as production refuses it: every denial on this
									// path, the topic checks included, is silent without a
									// ref, and a history request must not die silently.
									if (deniesRefLessRecover({ hasResumeHook: userHandlers.resume, recover: msg.recover, ref })) {
										sendControlV(ws, recoverRequiresRefFrame(msg.topic));
										return;
									}
									if (!isValidWireTopic(msg.topic, ALLOW_NON_ASCII_TOPICS_V)) {
										sendDenied(ws, msg.topic, ref, 'INVALID_TOPIC');
										return;
									}
									if (deniesWireSystemTopicSubscribe({ allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE_V, topic: msg.topic })) {
										sendDenied(ws, msg.topic, ref, 'INVALID_TOPIC');
										return;
									}
									const pendingUdV = wrapped.getUserData();
									const subs = pendingUdV[WS_SUBSCRIPTIONS];
									// Mirror production: a missing or wrong-shape subs Set is
									// a framework invariant violation, not an
									// every-subscribe-bypasses-the-cap shrug. Asserting here
									// makes dev/test fail the same way the production
									// handler does, so a regression that breaks userData
									// initialization shows up in the CI lane that always
									// runs first.
									assert(subs instanceof Set, 'subs.shape', null);
									const isNew = !subs.has(msg.topic);
									if (exceedsSubscriptionCap({ held: !isNew, size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
										returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
										sendDenied(ws, msg.topic, ref, 'RATE_LIMITED');
										return;
									}
									// Wire-subscribe authorization (mirror): a client may only
									// (re)subscribe to a topic the server already authorized for
									// this connection, unless the app ships its own subscribe hook.
									// The plugin-owned carve-out belongs on BOTH spellings. It was
									// on the batch path only, so the same client, server and
									// topic got opposite answers depending on how many topics
									// happened to be pending when the client flushed -
									// src/client.js sends a single `subscribe` frame when exactly
									// one is queued, so a documented group join worked or failed
									// on microtask coalescing. Paired with the landing re-check
									// below, which is what keeps the exemption from BEING the
									// gate here.
									const hooks = readSubscribeHooks(userHandlers);
									let hasUserHook = hasUserSubscribeHookV(hooks);
									const topicUngranted = () => deniesWireSubscribePreHook({ armed: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, pendingUdV), hasUserHook: hasUserHook && !SUBSCRIBE_AUTHZ_STRICT_V, held: subs.has(msg.topic) && !membershipUnconfirmed(pendingUdV, msg.topic), topic: msg.topic });
									let refused = topicUngranted();
									// A platform.subscribe that still waits for its hook decides instead.
									const grant = refused ? runningServerGrants(wrapped, [msg.topic]) : undefined;
									if (grant !== undefined) {
										await grant;
										if (isSettledSubscriptionRegistry(subs) || ws.readyState !== 1) return;
										refused = topicUngranted();
									}
									if (refused) {
										sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
										noticeUngrantedSubscribe(SUBSCRIBE_AUTHZ_V);
										return;
									}
									// ENROL before the await, so a revocation landing while the
									// app's authorization hook is parked can SEE this subscribe
									// and cancel it. Dev had no pending-subscribe tracking at
									// all: a `platform.unsubscribe` inside that window was a
									// silent no-op and the parked subscribe re-installed the
									// membership afterwards - the "dev looser than production"
									// direction an app then develops against.
									// In-flight authorization is bounded before it begins, the
									// same bound production's wire lane applies: pending
									// attempts are live hook work the landed cap cannot see.
									if (exceedsPendingSubscribeCap({ pending: pendingSubscribeTotal(pendingUdV), max: MAX_PENDING_SUBSCRIBES_PER_CONNECTION })) {
										returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
										sendDenied(ws, msg.topic, ref, 'RATE_LIMITED');
										return;
									}
									const pendingTokenV = beginPendingSubscribe(pendingUdV, msg.topic, subs.has(msg.topic));
									const stopClosedSubscribe = () => {
										if (ws.readyState === 1 && !isSettledSubscriptionRegistry(subs)) return false;
										settlePendingSubscribe(pendingUdV, msg.topic, pendingTokenV);
										return true;
									};
									const denial = await runUserSubscribeGateV(wrapped, msg.topic, userHandlers, 'wire', hooks);
									if (stopClosedSubscribe()) return;
									if (denial !== null) {
										// The hook denied, but it may have installed tracked membership
										// (a plugin join) before deciding, and a revocation may have tombstoned
										// this attempt mid-await. Settling blindly here left that membership
										// standing: the held branch below defers to a sibling attempt still in
										// flight, so when that sibling's hook denies too, every attempt leaves
										// through this exit and nothing remains to judge the membership.
										if (settleDeniedSubscribe(pendingUdV, msg.topic, pendingTokenV, subs.has(msg.topic)) === 'deny-unwind') {
											unwindRevokedMembership(wrapped, msg.topic);
											runUnsubscribeHook(userHandlers.unsubscribe, wrapped, msg.topic, { platform: pendingUdV[WS_PLATFORM] });
										}
										returnDeferredRecover(msg.topic, _kept, denial);
										sendDenied(ws, msg.topic, ref, denial);
										return;
									}
									// A hook that is gone when its answer arrives no longer decides.
									hasUserHook = hasUserHook && hasUserSubscribeHookV(userHandlers);
									// Post-await re-check: a concurrent subscribe may have
									// raced through and added the topic during the gate await.
									// NOT when a gap-fill was requested - live membership
									// arriving during the await carries no HISTORY, so acking
									// here leaves a client that asked to recover believing
									// itself caught up. Mirrors production.
									const _wantsRecoverV = wantsRecover({ hasResumeHook: userHandlers.resume, recover: _recover });
									if (subs.has(msg.topic) && deniesWireSubscribeLanding({ armed: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, pendingUdV), hasUserHook: hasUserHook && !SUBSCRIBE_AUTHZ_STRICT_V, held: subs.has(msg.topic) && heldSubscribeIsAuthorized(pendingUdV, msg.topic, pendingTokenV), topic: msg.topic })) {
										if (settleDeniedSubscribe(pendingUdV, msg.topic, pendingTokenV, subs.has(msg.topic)) === 'deny-unwind') {
											unwindRevokedMembership(wrapped, msg.topic);
											runUnsubscribeHook(userHandlers.unsubscribe, wrapped, msg.topic, { platform: pendingUdV[WS_PLATFORM] });
										}
										sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
										return;
									}
									if (subs.has(msg.topic) && !_wantsRecoverV) {
										// Held is not enough: the membership may have been installed
										// mid-await by THIS attempt's own hook after a revocation
										// tombstoned it. settleHeldSubscribe reads the provenance -
										// ack a surviving attempt or a fresh post-revoke grant, deny
										// a revoked one, unwinding hook-installed membership when no
										// live authority backs it. Mirrors runtime/handler.js.
										const heldVerdictV = settleHeldSubscribe(pendingUdV, msg.topic, pendingTokenV);
										if (heldVerdictV === 'ack') {
											sendSubscribedV(ws, msg.topic, ref);
											return;
										}
										if (heldVerdictV === 'deny-unwind') {
											unwindRevokedMembership(wrapped, msg.topic);
											runUnsubscribeHook(userHandlers.unsubscribe, wrapped, msg.topic, { platform: pendingUdV[WS_PLATFORM] });
										}
										sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
										return;
									}
									// Landing re-check (mirror). The pre-gate above stands aside
									// for a plugin-owned topic so the plugin's own hook can run;
									// something must then confirm the hook ACTUALLY admitted this
									// socket, or the exemption is the entire gate. Scoped to a
									// topic the socket does NOT already hold, so the recover
									// fall-through above cannot be refused by it.
									if (deniesWireSubscribeLanding({ armed: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, pendingUdV), hasUserHook: hasUserHook && !SUBSCRIBE_AUTHZ_STRICT_V, held: subs.has(msg.topic), topic: msg.topic })) {
										landPendingSubscribe(wrapped, pendingUdV, msg.topic, pendingTokenV, false);
										sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
										return;
									}
									if (exceedsSubscriptionCap({ held: subs.has(msg.topic), size: subs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
										// The hook admitted the topic and may have set up state for it (a
										// plugin join, whose tap can take the last slot), so it is told.
										if (settleDeniedSubscribe(pendingUdV, msg.topic, pendingTokenV, true) === 'deny-unwind') {
											runUnsubscribeHook(userHandlers.unsubscribe, wrapped, msg.topic, { platform: pendingUdV[WS_PLATFORM] });
										}
										returnDeferredRecover(msg.topic, _kept, 'RATE_LIMITED');
										sendDenied(ws, msg.topic, ref, 'RATE_LIMITED');
										return;
									}
									// Resume-on-subscribe (mirror): gap-fill via the resume hook before
									// subscribing to live, so __replay frames precede the first live frame.
									let _cap = null;
									// Same guard as production: this serves the topic's replay
									// HISTORY, and the landing refuses the subscription only
									// afterwards - by which time the messages have gone out.
									const _recoverRevokedV = recoverIsRevoked({
										held: subs instanceof Set && subs.has(msg.topic) && heldLandingWouldAck(pendingUdV, msg.topic, pendingTokenV),
										wireAuthz: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, pendingUdV) && (SUBSCRIBE_AUTHZ_STRICT_V || !hasUserHook),
										cancelled: isPendingSubscribeCancelled(pendingUdV, msg.topic, pendingTokenV),
										topic: msg.topic
									});
									if (_recoverRevokedV && _wantsRecoverV) {
										if (settleDeniedSubscribe(pendingUdV, msg.topic, pendingTokenV, true) === 'deny-unwind') {
											unwindRevokedMembership(wrapped, msg.topic);
											runUnsubscribeHook(userHandlers.unsubscribe, wrapped, msg.topic, { platform: pendingUdV[WS_PLATFORM] });
										}
										sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
										return;
									}
									try {
										if (!_recoverRevokedV && _wantsRecoverV) {
											const _rEpochs = Number.isInteger(_recover.epoch) ? { [msg.topic]: _recover.epoch } : undefined;
											_cap = beginResumeCaptureV([msg.topic], ws);
											try {
												await userHandlers.resume(wrapped, { sessionId: pendingUdV[WS_SESSION_ID], lastSeenSeqs: { [msg.topic]: _recover.offset }, lastSeenEpochs: _rEpochs, platform: pendingUdV[WS_PLATFORM] });
											} catch (err) { _cap.failed = true; reportRecoverHookError(err); }
											if (stopClosedSubscribe()) return;
											hasUserHook = hasUserHook && hasUserSubscribeHookV(userHandlers);
											if (subs.has(msg.topic) && deniesWireSubscribeLanding({ armed: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, pendingUdV), hasUserHook: hasUserHook && !SUBSCRIBE_AUTHZ_STRICT_V, held: subs.has(msg.topic) && heldSubscribeIsAuthorized(pendingUdV, msg.topic, pendingTokenV), topic: msg.topic })) {
												if (settleDeniedSubscribe(pendingUdV, msg.topic, pendingTokenV, subs.has(msg.topic)) === 'deny-unwind') {
													unwindRevokedMembership(wrapped, msg.topic);
													runUnsubscribeHook(userHandlers.unsubscribe, wrapped, msg.topic, { platform: pendingUdV[WS_PLATFORM] });
												}
												sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
												return;
											}
											if (subs.has(msg.topic)) {
												const heldVerdictVR = settleHeldSubscribe(pendingUdV, msg.topic, pendingTokenV);
												if (heldVerdictVR === 'ack') {
													flushResumeTopicV(_cap, msg.topic);
													sendSubscribedV(ws, msg.topic, ref);
													return;
												}
												// Revoked mid-await; the replay went out, but a grant
												// installed by the revoked attempt's own hook must not stand.
												if (heldVerdictVR === 'deny-unwind') {
													unwindRevokedMembership(wrapped, msg.topic);
													runUnsubscribeHook(userHandlers.unsubscribe, wrapped, msg.topic, { platform: pendingUdV[WS_PLATFORM] });
												}
												sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
												return;
											}
										}
										// The resume hook can await while strict authorization arms.
										// Re-check a fresh landing after every user await, as production does.
										const allowed = !deniesWireSubscribeLanding({ armed: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, pendingUdV), hasUserHook: hasUserHook && !SUBSCRIBE_AUTHZ_STRICT_V, held: subs.has(msg.topic), topic: msg.topic });
										// Landing settle. A revocation that bumped this subscribe's
										// epoch while the hook was parked means the grant must be
										// discarded rather than installed, and the client's ref'd
										// frame answered truthfully - the same landing production
										// and the in-process server perform.
										if (!landPendingSubscribe(wrapped, pendingUdV, msg.topic, pendingTokenV, allowed)) {
											sendDenied(ws, msg.topic, ref, 'FORBIDDEN');
											return;
										}
										subscriptions.get(ws)?.add(msg.topic);
										addWireSubscription(subs, msg.topic, ref, SUBSCRIBE_AUTHZ_STRICT_V);
										if (_cap) flushResumeTopicV(_cap, msg.topic);
									} finally {
										if (_cap) discardResumeCaptureV(_cap);
									}
									sendSubscribedV(ws, msg.topic, ref);
									return;
								}
								if ((msg.type === 'unsubscribe' && typeof msg.topic === 'string') ||
									(msg.type === 'unsubscribe-batch' && Array.isArray(msg.topics))) {
									// A client-driven unsubscribe is a revocation too: it must
									// cancel this connection's own subscribe if one is still
									// parked in its authorization hook, or the parked frame
									// lands afterwards and re-installs the membership the
									// client just asked to drop. Production tombstones here for
									// exactly this TOCTOU.
									const isBatch = msg.type === 'unsubscribe-batch';
									const topics = isBatch ? msg.topics.slice(0, 256) : [msg.topic];
									const uudV = /** @type {any} */ (ws).__userData;
									const wsSubs = subscriptions.get(ws);
									const wireSubs = uudV?.[WS_SUBSCRIPTIONS];
									for (let i = 0; i < topics.length; i++) {
										if (isBatch && ws.readyState !== 1) break;
										const topic = topics[i];
										if (typeof topic !== 'string') continue;
										// A reader leaving the page does not take the connection out of a group
										// that server code joined.
										if (joinedByServer(uudV, topic)) continue;
										if (uudV) tombstonePendingSubscribe(uudV, topic);
										if (!wireSubs?.joinedByServerCode(topic)) wsSubs?.delete(topic);
										if (wireSubs) removeLogicalSubscription(wireSubs, topic, true);
										// Read access gone means write access gone, as production does.
										if (uudV && uudV[WS_PUBLISH_GRANT] === topic) uudV[WS_PUBLISH_GRANT] = undefined;
										releaseDerivedSubscriptions(wrapped, topic, true);
										runUnsubscribeHook(userHandlers.unsubscribe, wrapped, topic, { platform: wrapped.getUserData()[WS_PLATFORM] });
									}
									return;
								}
								if (msg.type === 'hello' && Array.isArray(msg.caps)) {
									if (incompatibleHello(msg)) {
										endDevSocket(ws, 1008, 'Incompatible wire revision');
										return;
									}
									const ud = /** @type {any} */ (ws).__userData;
									if (ud) {
										if (!allowHelloFrame(ud, monotonicNow())) return;
										const caps = filterHelloCaps(msg.caps, null, null, ud[WS_CAPS]);
										ud[WS_CAPS] = caps;
										// Opt-in arm for internal flow control, mirroring
										// the production handler. Only the first hello
										// allocates the slot and emits the first window;
										// absence of the cap keeps the immediate send
										// path byte-identical.
										/** @type {{ count: number, ttlMs: number } | undefined} */
										let leaseGrantV;
										if (caps.has('lease') && !ud[WS_LEASE]) {
											ud[WS_LEASE] = { granted: DEFAULT_GRANT.requestCount, saturation: 0 };
											leaseGrantV = { count: DEFAULT_GRANT.requestCount, ttlMs: DEFAULT_GRANT.ttlMs };
										}
										if (caps.has(HELLO_OK_CAP)) {
											const frame = helloOkFrame({
												t: wallEpoch(),
												lease: leaseGrantV,
												ingress: caps.has(WIRE_INGRESS_CAP),
												liveness: caps.has(LIVENESS_CAP),
												noSeq: caps.has(WIRE_NO_SEQ_CAP)
											});
											if (leaseGrantV !== undefined) sendLeaseGrantV(ws, frame);
											else sendControlV(ws, frame);
										} else {
											if (leaseGrantV !== undefined) {
												sendControlV(ws, '{"type":"lease-ok"}');
												sendLeaseGrantV(ws);
											}
											// Opt-in confirm for binary ingress (mirror of lease-ok).
											if (caps.has(WIRE_INGRESS_CAP)) {
												sendControlV(ws, ingressOkFrame());
											}
											// Liveness confirm, mirroring the production handler.
											if (caps.has(LIVENESS_CAP)) sendControlV(ws, LIVENESS_FRAME);
										}
									}
									return;
								}
								if (msg.type === 'subscribe-batch' && Array.isArray(msg.topics)) {
									// Sent by the client store on open/reconnect to resubscribe all
									// topics in one message instead of N individual subscribe frames.
									// Topics past the 256 cap are denied loudly, never silently
									// dropped (same rule as the production runtime).
									const subs = subscriptions.get(ws);
									const topics = msg.topics.slice(0, 256);
									const ref = hasRefValue(msg.ref) ? msg.ref : null;
									// Every topic this frame names takes what a resume frame deferred to it,
									// handed back only by a refusal asking for a retry; see the single lane.
									const _keptAll = takeDeferredRecovers(wrapped.getUserData(), msg.topics);
									// Refusals whose hand-back waits for the end of the frame.
									/** @type {Array<[string, unknown]>} */
									const _handBack = [];
									if (deniesRefLessRecoverBatch({ hasResumeHook: userHandlers.resume, recover: msg.recover, ref })) {
										sendControlV(ws, recoverRequiresRefFrame(null));
										return;
									}
									for (let i = 256; i < msg.topics.length; i++) {
										if (typeof msg.topics[i] === 'string') {
											if (_keptAll !== null) { if (msg.topics.indexOf(msg.topics[i]) < 256) _handBack.push([msg.topics[i], 'BATCH_OVERFLOW']); else returnDeferredRecover(msg.topics[i], _keptAll.get(msg.topics[i]), 'BATCH_OVERFLOW'); }
											if (sendDenied(ws, msg.topics[i], ref, 'BATCH_OVERFLOW') === CONTROL_GONE_V) return;
										}
									}
									const valid = [];
									for (const topic of topics) {
										if (!isValidWireTopic(topic, ALLOW_NON_ASCII_TOPICS_V)) {
											if (sendDenied(ws, typeof topic === 'string' ? topic : '', ref, 'INVALID_TOPIC') === CONTROL_GONE_V) return;
											continue;
										}
										if (deniesWireSystemTopicSubscribe({ allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE_V, topic })) {
											if (sendDenied(ws, topic, ref, 'INVALID_TOPIC') === CONTROL_GONE_V) return;
											continue;
										}
										valid.push(topic);
									}
									// Wire-subscribe authorization (mirror, batch): pre-deny every
									// valid topic the server has not already authorized when no app
									// hook is present; with a hook, that hook decides.
									// Hoisted once per frame, so every topic in one frame is judged
									// against one reading of the app's hooks.
									const batchUdV = /** @type {any} */ (ws).__userData;
									const hooks = readSubscribeHooks(userHandlers);
									let _hasUserHookV = hasUserSubscribeHookV(hooks);
									const _wireAuthzV = wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, batchUdV) && (SUBSCRIBE_AUTHZ_STRICT_V || !_hasUserHookV);
									// Fails CLOSED when the grant set is missing. Requiring a
									// truthy `_authzSubsV` made an absent or malformed slot
									// skip the gate entirely, so dev admitted what production
									// refuses - production asserts the Set and always computes
									// the decision. An armed gate with no grants denies
									// everything, which is the correct reading of "the server
									// has authorized nothing on this connection".
									const _authzSubsV = batchUdV?.[WS_SUBSCRIPTIONS];
									const ungranted = (/** @type {string} */ t) => deniesWireSubscribePreHook({ armed: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, batchUdV), hasUserHook: _hasUserHookV && !SUBSCRIBE_AUTHZ_STRICT_V, held: _authzSubsV instanceof Set && _authzSubsV.has(t) && !membershipUnconfirmed(wrapped.getUserData(), t), topic: t });
									const authzDeniedV = _wireAuthzV ? valid.map(ungranted) : null;
									const grants = authzDeniedV !== null ? runningServerGrants(wrapped, valid, authzDeniedV) : undefined;
									if (authzDeniedV !== null && grants !== undefined) {
										await grants;
										if (isSettledSubscriptionRegistry(batchUdV?.[WS_SUBSCRIPTIONS]) || ws.readyState !== 1) return;
										for (let i = 0; i < valid.length; i++) authzDeniedV[i] = ungranted(valid[i]);
									}
									// In-flight authorization capacity, mirroring production's
									// batch lane: topics beyond the pending-attempt budget take
									// no further part in the frame. Decided BEFORE the hook
									// input is derived below, or the refused topics would still
									// reach the hook and spend exactly the work this budget
									// bounds. A topic the grant gate already refused keeps its
									// FORBIDDEN verdict, because the client retries
									// RATE_LIMITED and only RATE_LIMITED. Skipped when no
									// userData exists - such a socket does not enrol below.
									if (batchUdV) {
										const _headroomV = MAX_PENDING_SUBSCRIBES_PER_CONNECTION - pendingSubscribeTotal(batchUdV);
										if (_headroomV < valid.length) {
											for (let i = Math.max(_headroomV, 0); i < valid.length; i++) {
												if (_keptAll !== null) { if (valid.indexOf(valid[i]) < Math.max(_headroomV, 0)) _handBack.push([valid[i], authzDeniedV?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED']); else returnDeferredRecover(valid[i], _keptAll.get(valid[i]), authzDeniedV?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED'); }
												if (sendDenied(ws, valid[i], ref, authzDeniedV?.[i] ? 'FORBIDDEN' : 'RATE_LIMITED') === CONTROL_GONE_V) return;
											}
											valid.length = Math.max(_headroomV, 0);
										}
									}
									// ENROL EVERY TOPIC IN THE BATCH, for the same reason the
									// single lane does - and this is the lane that matters most,
									// because `src/client.js` sends a single frame only when
									// exactly one topic is queued and a `subscribe-batch`
									// otherwise. Leaving it unenrolled meant a ban landing during
									// authorization was defeated in dev depending on nothing but
									// microtask coalescing. Note the landing's own grant re-check
									// is inert here whenever the app ships a subscribe hook,
									// since `_wireAuthzV` is false in exactly that configuration -
									// which is the configuration where a hook can park at all.
									const batchTokensV = batchUdV
										? valid.map((t) => beginPendingSubscribe(batchUdV, t, batchUdV?.[WS_SUBSCRIPTIONS] instanceof Set && batchUdV[WS_SUBSCRIPTIONS].has(t)))
										: null;
									// A topic the grant gate already denied must not reach the
									// prefix gate or hook, as on the single path. Calling the hook
									// first and reading the decision only at the landing lets a
									// plugin hook's side effects (roster join, observer tap) land
									// for a topic the caller is then told FORBIDDEN about.
									const prefixGateResults = hasAnyPrefixSubscribeGate()
										? await Promise.all(valid.map((t, i) =>
											(authzDeniedV !== null && authzDeniedV[i])
												? { denial: null, topic: t }
												: runPrefixSubscribeGate(wrapped, t, 'wire-batch', reportSubscribeHookError, ALLOW_NON_ASCII_TOPICS_V)))
										: null;
									const stopClosedBatch = (checkSocket = false) => {
										if (ws.readyState === 1 && !isSettledSubscriptionRegistry(batchUdV?.[WS_SUBSCRIPTIONS]) && (!checkSocket || !isSubscriptionSettled(wrapped))) return false;
										if (batchTokensV !== null) {
											for (let i = 0; i < valid.length; i++) settlePendingSubscribe(batchUdV, valid[i], batchTokensV[i], false);
										}
										return true;
									};
									if (prefixGateResults !== null && stopClosedBatch(true)) return;
									// Keep the hook's mutable input separate from the
									// landing queue whose topics/tokens still have to settle.
									const hookTopics = [];
									const hookWireTopics = prefixGateResults === null ? undefined : [];
									for (let i = 0; i < valid.length; i++) {
										if (authzDeniedV !== null && authzDeniedV[i]) continue;
										if (prefixGateResults !== null) {
											if (prefixGateResults[i].denial !== null) continue;
											hookTopics.push(prefixGateResults[i].topic);
											hookWireTopics?.push(valid[i]);
										} else {
											hookTopics.push(valid[i]);
										}
									}
									const batchDenials = hookTopics.length > 0
										? await runSubscribeBatchHook(userHandlers, hooks, wrapped, hookTopics, hookWireTopics)
										: null;
									if (stopClosedBatch()) return;
									const perTopicDenials = batchDenials === null && hooks.subscribe
										? await Promise.all(valid.map((t, i) =>
											(authzDeniedV !== null && authzDeniedV[i]) || (prefixGateResults !== null && prefixGateResults[i].denial !== null)
												? null
												: runSubscribeHook(userHandlers, hooks, wrapped, prefixGateResults !== null ? prefixGateResults[i].topic : t, t)))
										: null;
									if (perTopicDenials !== null && stopClosedBatch()) return;
									_hasUserHookV = _hasUserHookV && hasUserSubscribeHookV(userHandlers);
									const udSubs = /** @type {any} */ (ws).__userData?.[WS_SUBSCRIPTIONS];
									assert(udSubs instanceof Set, 'subs.shape-batch', null);
									// Resume-on-subscribe (mirror, batch): gap-fill every recover-tagged topic
									// that passed the auth gate in one resume-hook call, before the subscribe loop.
									let _recoverSeqs = null;
									let _recoverEpochs = null;
									let _capDenied = null;
									let _batchCap = null;
									const _explicitRecover = msg.recover && typeof msg.recover === 'object' ? msg.recover : null;
									const _kept = _explicitRecover === null && msg.recover === undefined && ref !== null ? _keptAll : null;
									if (_explicitRecover !== null || _kept !== null) {
										/** @type {Set<string> | null} */
										let _plannedNew = null;
										for (let i = 0; i < valid.length; i++) {
											const _t = valid[i];
											// Between the hook awaits and the landing, and it serves
											// a topic's replay history - so read the CURRENT grant
											// set rather than the pre-await snapshot, and the
											// revocation tombstone with it. This lane used to ask
											// only the grant gate, so with the gate off (the
											// default) a topic whose pending subscribe had been
											// cancelled mid-await still had its history served.
											const _heldV = udSubs instanceof Set && udSubs.has(_t);
											// Pre-hook decision first (a pre-denied topic is filtered out
											// of the hook pass, so nothing downstream would catch it),
											// and both halves of wireAuthz read exactly as the landing
											// reads them - otherwise the two sites disagree inside one
											// frame, which is how this repair failed the first time.
											const _hookTopic = prefixGateResults !== null ? prefixGateResults[i].topic : _t;
											const _denial = (authzDeniedV !== null && authzDeniedV[i] ? 'FORBIDDEN' : null)
												?? (prefixGateResults !== null ? prefixGateResults[i].denial : null)
												?? (recoverIsRevoked({ held: _heldV && (!wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, batchUdV) || (_hasUserHookV && !SUBSCRIBE_AUTHZ_STRICT_V) || heldSubscribeIsAuthorized(batchUdV, _t, batchTokensV?.[i])) && (batchTokensV === null || heldLandingWouldAck(batchUdV, _t, batchTokensV[i])), wireAuthz: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, batchUdV) && (SUBSCRIBE_AUTHZ_STRICT_V || !_hasUserHookV), cancelled: batchTokensV === null || isPendingSubscribeCancelled(batchUdV, _t, batchTokensV[i]), topic: _t }) ? 'FORBIDDEN' : null)
												?? (batchDenials !== null ? (batchDenials[_hookTopic] ?? null) : (perTopicDenials !== null ? perTopicDenials[i] : null));
											if (_denial !== null) continue;
											const _alreadyPlanned = !_heldV && _plannedNew !== null && _plannedNew.has(_t);
											if (!_alreadyPlanned) {
												if (exceedsSubscriptionCap({ held: _heldV, size: udSubs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION, adding: _plannedNew !== null ? _plannedNew.size : 0 })) {
													if (_capDenied === null) _capDenied = Object.create(null);
													_capDenied[_t] = 'RATE_LIMITED';
													continue;
												}
												if (!_heldV) {
													if (_plannedNew === null) _plannedNew = new Set();
													_plannedNew.add(_t);
												}
											}
											const _rec = _explicitRecover !== null ? _explicitRecover[_t] : _kept.get(_t);
											if (wantsRecover({ hasResumeHook: userHandlers.resume, recover: _rec })) {
												if (_recoverSeqs === null) _recoverSeqs = {};
												_recoverSeqs[_t] = _rec.offset;
												if (Number.isInteger(_rec.epoch)) { if (_recoverEpochs === null) _recoverEpochs = {}; _recoverEpochs[_t] = _rec.epoch; }
											}
										}
									}
									try {
										if (_recoverSeqs !== null && userHandlers.resume) {
											_batchCap = beginResumeCaptureV(Object.keys(_recoverSeqs), ws);
											try {
												await userHandlers.resume(wrapped, { sessionId: batchUdV[WS_SESSION_ID], lastSeenSeqs: _recoverSeqs, lastSeenEpochs: _recoverEpochs || undefined, platform: batchUdV[WS_PLATFORM] });
											} catch (err) { _batchCap.failed = true; reportRecoverHookError(err); }
											if (stopClosedBatch()) return;
											_hasUserHookV = _hasUserHookV && hasUserSubscribeHookV(userHandlers);
										}
										// One scope for every topic's resume flush in this batch.
										const fanout = deliveryAuthorization.begin();
										try {
											let controlGone = ws.readyState !== 1;
											for (let i = 0; i < valid.length; i++) {
												const topic = valid[i];
												// Re-evaluated HERE against the current grant set, not from the
												// reading taken before the awaits, so a revocation landing in
												// the await window cannot be defeated by a pre-await decision.
												// Mirrors the production landing in runtime/handler.js.
												//
												// Settle this topic's enrolment exactly once, and MEMBERSHIP
												// FIRST: the tombstone is consulted only after the topic has
												// failed to be an existing membership. Consulting it before
												// (which this lane used to do) cannot tell a revoke from a
												// revoke followed by a legitimate re-grant inside the same
												// await window, so it denied a topic the connection holds -
												// the same reasoning recoverIsRevoked is built on. It also
												// answered FORBIDDEN over the hook's own denial reason and
												// over RATE_LIMITED. Production and src/testing.js both
												// settle last; this lane was the only one that did not.
												const settleV = () => {
													if (batchTokensV !== null) settlePendingSubscribe(batchUdV, topic, batchTokensV[i]);
												};
												const settleHeldV = () => (batchTokensV === null
													? 'ack'
													: settleHeldSubscribe(batchUdV, topic, batchTokensV[i]));
												const settleDeniedV = (heldNow) => (batchTokensV === null
													? 'deny'
													: settleDeniedSubscribe(batchUdV, topic, batchTokensV[i], heldNow));
												// Read once and handed to both decisions below; nothing
												// between here and the subscribe mutates it for this topic.
												const held = udSubs.has(topic);
												const hookTopic = prefixGateResults !== null ? prefixGateResults[i].topic : topic;
												const denial = (authzDeniedV?.[i] ? 'FORBIDDEN' : null)
													?? (prefixGateResults !== null ? prefixGateResults[i].denial : null)
													?? (batchDenials !== null
														? (batchDenials[hookTopic] ?? null)
														: (perTopicDenials !== null ? perTopicDenials[i] : null))
													?? (deniesWireSubscribeLanding({ armed: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, batchUdV), hasUserHook: _hasUserHookV && !SUBSCRIBE_AUTHZ_STRICT_V, held: held && heldSubscribeIsAuthorized(batchUdV, topic, batchTokensV?.[i]), topic }) ? 'FORBIDDEN' : null)
													?? (_recoverSeqs !== null && _capDenied !== null ? (_capDenied[topic] ?? null) : null);
												if (denial !== null) {
													if (authzDeniedV?.[i]) noticeUngrantedSubscribe(SUBSCRIBE_AUTHZ_V);
													// The hook denied, but it may have installed tracked membership
													// (a plugin join) before deciding, and a revocation may have tombstoned
													// this attempt mid-await. Settling blindly here left that membership
													// standing: the held branch below defers to a sibling attempt still in
													// flight, so when that sibling's hook denies too, every attempt leaves
													// through this exit and nothing remains to judge the membership.
													// Refused for capacity after the hook admitted it: no membership,
													// but state the hook may have set up.
													const capped = !held && _capDenied !== null && _capDenied[topic] === denial;
													if (settleDeniedV(held || capped) === 'deny-unwind') {
														unwindRevokedMembership(wrapped, topic);
														runUnsubscribeHook(userHandlers.unsubscribe, wrapped, topic, { platform: batchUdV[WS_PLATFORM] });
													}
													if (_keptAll !== null) _handBack.push([topic, denial]);
													if (!controlGone && sendDenied(ws, topic, ref, denial) === CONTROL_GONE_V) controlGone = true;
													continue;
												}
												if (held) {
													// Same provenance read as the single lane: a revoked
													// attempt whose own hook installed the membership must
													// not ack it.
													const heldVerdictV = settleHeldV();
													if (heldVerdictV === 'ack') {
														if (_batchCap && !controlGone) flushResumeTopicV(_batchCap, topic);
														if (!controlGone && sendSubscribedV(ws, topic, ref) === CONTROL_GONE_V) controlGone = true;
														continue;
													}
													if (heldVerdictV === 'deny-unwind') {
														unwindRevokedMembership(wrapped, topic);
														runUnsubscribeHook(userHandlers.unsubscribe, wrapped, topic, { platform: batchUdV[WS_PLATFORM] });
													}
													if (!controlGone && sendDenied(ws, topic, ref, 'FORBIDDEN') === CONTROL_GONE_V) controlGone = true;
													continue;
												}
												if (controlGone || ws.readyState !== 1) {
													controlGone = true;
													settleV();
													continue;
												}
												if (exceedsSubscriptionCap({ held, size: udSubs.size, max: MAX_SUBSCRIPTIONS_PER_CONNECTION })) {
													if (settleDeniedV(true) === 'deny-unwind') {
														runUnsubscribeHook(userHandlers.unsubscribe, wrapped, topic, { platform: batchUdV[WS_PLATFORM] });
													}
													if (_keptAll !== null) _handBack.push([topic, 'RATE_LIMITED']);
													if (!controlGone && sendDenied(ws, topic, ref, 'RATE_LIMITED') === CONTROL_GONE_V) controlGone = true;
													continue;
												}
												// Revocation tombstone: a platform.unsubscribe that landed
												// during the hook or resume awaits cancelled this topic -
												// discard the grant and answer truthfully rather than acking.
												if (batchTokensV !== null && !landPendingSubscribe(wrapped, batchUdV, topic, batchTokensV[i])) {
													if (!controlGone && sendDenied(ws, topic, ref, 'FORBIDDEN') === CONTROL_GONE_V) controlGone = true;
													continue;
												}
												subs?.add(topic);
												addWireSubscription(udSubs, topic, ref, SUBSCRIBE_AUTHZ_STRICT_V);
												if (_batchCap) flushResumeTopicV(_batchCap, topic);
												if (!controlGone && sendSubscribedV(ws, topic, ref) === CONTROL_GONE_V) controlGone = true;
											}
										} finally {
											deliveryAuthorization.finish(fanout);
										}
									} finally {
										if (_batchCap) discardResumeCaptureV(_batchCap);
									}
									// The refusals collected above hand their offsets back now that the frame
									// is done, except for a topic this frame recovered through another entry
									// and now holds: its history went out, and the retry would replay it again.
									for (let h = 0; h < _handBack.length; h++) {
										const _hb = _handBack[h][0];
										if (_recoverSeqs !== null && Object.hasOwn(_recoverSeqs, _hb) && wrapped.getUserData()[WS_SUBSCRIPTIONS]?.has(_hb)) continue;
										returnDeferredRecover(_hb, _keptAll.get(_hb), _handBack[h][1]);
									}
									return;
								}
								if (msg.type === 'reply' && hasRefValue(msg.ref)) {
									const ud = /** @type {any} */ (ws).__userData || {};
									const pending = ud[WS_PENDING_REQUESTS];
									const entry = pending?.get(msg.ref);
									if (entry) {
										pending.delete(msg.ref);
										clearTimeout(entry.timer);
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
									// Dev running a looser rule than production is how an app
									// ends up developing against a gate that is not there.
									if (userHandlers.resume) {
										const resumeUdV = wrapped.getUserData();
										const resumePlatformV = resumeUdV[WS_PLATFORM];
										const authorizedV = authorizeResumeTopics({
											ud: resumeUdV,
											seqs: msg.lastSeenSeqs,
											epochs: lastSeenEpochs,
											allowNonAscii: ALLOW_NON_ASCII_TOPICS_V,
											allowSystem: ALLOW_SYSTEM_TOPIC_SUBSCRIBE_V,
											authorizationInForce: wireSubscribeArmed(SUBSCRIBE_AUTHZ_V, resumeUdV) || Boolean(userHandlers.subscribe) || Boolean(userHandlers.subscribeBatch)
										});
										for (let i = 0; i < authorizedV.refused.length; i++) {
											sendControlV(ws, replayDeniedFrame(authorizedV.refused[i][0], authorizedV.refused[i][1]));
											// Cut for blowing its control budget: nobody is left to answer.
											if (ws.readyState !== 1) return;
										}
										if (Object.keys(authorizedV.seqs).length > 0) {
											if (exceedsPendingResumeCap({ pending: resumeUdV[WS_PENDING_RESUMES] ?? 0, max: MAX_PENDING_RESUMES_PER_CONNECTION })) {
												try { wrapped.end(1013, 'Too many concurrent resumes'); } catch { /* socket already gone */ }
												return;
											}
											resumeUdV[WS_PENDING_RESUMES] = (resumeUdV[WS_PENDING_RESUMES] ?? 0) + 1;
											/** @type {string[]} */
											let unansweredV = [];
											try {
												// Mirror production: await the user hook so
												// per-topic replay completes before the
												// `resumed` ack tells the client to switch
												// to live mode.
												await userHandlers.resume(wrapped, {
													sessionId: msg.sessionId,
													lastSeenSeqs: authorizedV.seqs,
													lastSeenEpochs: authorizedV.epochs,
													platform: resumePlatformV
												});
											} catch (err) {
												reportResumeHookError(err);
												unansweredV = Object.keys(authorizedV.seqs);
											} finally {
												const prev = resumeUdV[WS_PENDING_RESUMES];
												resumeUdV[WS_PENDING_RESUMES] = typeof prev === 'number' && prev > 0 ? prev - 1 : 0;
											}
											if (ws.readyState !== 1) return;
											for (const topic of unansweredV) sendControlV(ws, replayTruncatedFrame(topic));
										}
									}
									sendControlV(ws, resumedFrame(msg.ref));
									return;
								}
								if (msg.type === 'request-n') {
									const ud = /** @type {any} */ (ws).__userData;
									const slot = ud && ud[WS_LEASE];
									if (slot) {
										slot.saturation = leaseReportedSaturation(msg.queued, slot.granted);
										sendLeaseGrantV(ws);
									}
									return;
								}
								if (msg.type === 'ingress-bind' && typeof msg.id === 'number' && typeof msg.kind === 'string') {
									// Client binds a client-allocated ingress id to a
									// decode+route destination (mirror of the production
									// handler). Unknown kind -> no bind, no ack, JSON fallback.
									const bindUd = /** @type {any} */ (ws).__userData;
									if (!bindUd?.[WS_CAPS]?.has(WIRE_INGRESS_CAP)) return;
									const bound = bindIngress(bindUd, wrapped, msg.id, msg.kind, msg.target);
									if (bound === true) {
										sendControlV(ws, ingressBoundFrame(msg.id));
									} else if (bound === null) {
										sendControlV(ws, ingressRefusedFrame(msg.id));
									}
									return;
								}
								if (msg.type === 'game') {
									// Client-driven relay publish (the game lane). The topic
									// is the connection's publish grant, never client-supplied.
									// Ungranted or an invalid event name -> game-denied; granted
									// -> stamp seq, fan out to the room excluding this sender.
									// `data` carries the raw frame so the byte-rate
									// buckets charge this lane like every other
									// application-work lane; the game work itself
									// reads only `msg`.
									await runAdmittedMessageWork(messageAdmission, wrapped, { msg, platform, data: raw }, runGameApplicationWorkV, rejectApplicationMessageV);
									return;
								}
								if (msg.type === 'liveness' && isLivenessProbe(buf, /** @type {any} */ (ws).__userData?.[WS_CAPS])) {
									let reply = LIVENESS_FRAME;
									if (typeof msg.c === 'number' && Number.isFinite(msg.c) && Object.keys(msg).length === 2) {
										const s = wallEpoch();
										if (typeof s === 'number' && Number.isFinite(s)) {
											reply = '{"type":"liveness","c":' + msg.c + ',"s":' + s + '}';
										}
									}
									sendControlV(ws, reply);
									return;
								}
							} else {
								msg = undefined;
							}
						}

						// Delegate to user handler. `msg` is the JSON-parsed envelope
						// when the prefix matched + parsed to an object + no control
						// type matched; otherwise undefined.
						// Settled, no turn is given up: an unsubscribe sent after this frame
						// would run before it, which it does not in production.
						if (!handlersSettled) await waitForHandlers();
						if (ws.readyState !== 1) return;
						await runAdmittedMessageHook(messageAdmission, getMountedMessageHook(wrapped), wrapped, { data: arrayBuffer, isBinary: !!isBinary, msg, platform: wrapped.getUserData()[WS_PLATFORM] }, rejectApplicationMessageV, true);
					} catch (error) {
						containMessageWorkFailure(wrapped, error);
					}
				});

				let closeHandled = false;
				const closeConnection = (code, reason) => {
					if (closeHandled) return;
					closeHandled = true;
					// Match the native close hook for peer codes rejected by its
					// parser. Locally initiated codes keep their normal handling.
					if (code >= 1012 && code <= 3999 && !locallyClosing.has(ws)) {
						code = 1006;
						reason = Buffer.from('Received invalid close payload');
					}
					if (endedWithoutCode.has(ws)) code = 0;
					deliveryAuthorization.closed(wsWrappers.get(ws));
					skippedEvents.closed(wsWrappers.get(ws));
					const reasonBuf = reason || Buffer.alloc(0);
					const reasonAB = reasonBuf.buffer.slice(reasonBuf.byteOffset, reasonBuf.byteOffset + reasonBuf.byteLength);
					const ud = /** @type {any} */ (ws).__userData || {};
					messageAdmission.close(wrapped);
					const subscriptionSlot = ud[WS_SUBSCRIPTIONS];
					const subs = isSet(subscriptionSlot) ? subscriptionSlot : new Set();
					const pending = ud[WS_PENDING_REQUESTS];
					if (pending && pending.size > 0) {
						for (const entry of pending.values()) {
							clearTimeout(entry.timer);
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
					const ctx = stats
						? {
							code,
							message: reasonAB,
							leave: code === LEAVE_CLOSE_CODE,
							platform: closePlatform,
							subscriptions: subs,
							id: ud[WS_SESSION_ID],
							duration: Date.now() - stats.openedAt,
							messagesIn: stats.messagesIn,
							messagesOut: stats.messagesOut,
							bytesIn: stats.bytesIn,
							bytesOut: stats.bytesOut
						}
						: { code, message: reasonAB, leave: code === LEAVE_CLOSE_CODE, platform: closePlatform, subscriptions: subs };
					// The socket keeps the hooks that accepted it after it closes, as a
					// production socket keeps the only hooks there are: a close hook that
					// awaits and then checks or unsubscribes is judged the same way, and a
					// closed socket receives nothing whatever a check answers.
					runCloseHook(userHandlers, wrapped, ctx);
					accountClosedLogicalSubscriptions(subs);
					if (ud[WS_LEASE]) Reflect.set(ud, WS_LEASE, undefined);
					connections.delete(ws);
					subscriptions.delete(ws);
					wsWrappers.delete(ws);
				};
				connectionClosers.set(ws, closeConnection);
				ws.on('close', closeConnection);
			});

			if (!state.closed) advertiseReplayAuthority(state, () => subscribedTopics(wsWrappers.values()));
			console.log(`[adapter-uws] Dev WebSocket endpoint at ${wsPath}`);
			if (wsPath !== '/ws') {
				console.log(`[adapter-uws] Client must match: connect({ path: '${wsPath}' })`);
			}
			// All configureServer hooks must register their watcher listeners before
			// a repaired startup event can suppress its delayed backend notification.
			return () => queueMicrotask(() => {
				if (state.closed || lifecycleState !== state || !handlerWatch) return;
				state.reconcilingStartup = true;
				try { handlerWatch.activate(); }
				finally { state.reconcilingStartup = false; }
			});
		}),
		async watchChange(id, change) {
			// On Vite 6+, watchChange runs on the client environment by default
			// (and on every environment when perEnvironmentWatchChangeDuringDev
			// is enabled); filter to client so create/delete work runs once.
			if (this.environment && this.environment.name !== 'client') return;
			// Kit 3 sees created and deleted handler files in its SSR hotUpdate.
			// The legacy hooks never discover a handler created after startup,
			// and Vite 5 runs handleHotUpdate only for edits.
			const state = lifecycleState;
			if (!state || state.closed || !viteServer) return;
			id = watcherFile(viteServer, id);
			const noHmr = viteServer.config.server.hmr === false;
			if (noHmr) {
				if (change?.event === 'delete' && state.noHmrDeleteConnected) return;
				if (change?.event === 'create' && state.noHmrCreateConnected) return;
				await handleNoHmrFileEvent(state, id, change?.event);
				return;
			}
			if (useEnvironmentRunner) return;
			if (change?.event !== 'create' && change?.event !== 'delete') return;
			if (isHandlerCandidate(state, id)) {
				await rediscoverHandler(state, change.event === 'create');
				return;
			}
			if (!state.path) return;
			// A handler that failed to load retries when any file appears: the
			// import it was missing has no graph node to report an update for.
			// Vite 6+ with HMR enabled runs this retry through its update coordinator.
			if (state.vite5 && change.event === 'create' && retriesFor(state, id) && !state.importPending && !samePath(id, state.path)) {
				markSupersededFetches(state, viteServer._ssrCompatModuleRunner);
				invalidateFailedGraph(viteServer);
				state.retryOnCreate = true;
				void reloadHandlers(state);
				return;
			}
			if (!state.vite5 || !samePath(id, state.path)) return;
			// Vite 5 invalidates the file's graph node after this hook and then
			// broadcasts; reload on that broadcast. With no node there is no
			// cached module to go stale, so reload now.
			if (handlerNodes(viteServer.moduleGraph, state).size) state.legacyFileEvent = true;
			else void reloadHandlers(state);
		},
		handleHotUpdate(context) {
			const state = lifecycleState;
			if (!state || state.closed || !(state.path || state.metrics) || useEnvironmentRunner) return;
			const file = watcherFile(viteServer, context.file);
			const affected = affectsLegacyHandler(viteServer, state, file);
			state.legacyDirty ||= affected;
			if (affected) for (const fileEvent of state.fileEvents) if (typeof fileEvent.file === 'string' && samePath(fileEvent.file, file)) fileEvent.dirty = true;
		},
		// The legacy path marks the transaction of the watcher event that led
		// here, which the update coordinator reads again.
		hotUpdate({ type, file }) {
			const state = lifecycleState;
			if (!state || state.closed) return;
			const origin = environmentStates.get(this.environment);
			if (origin) file = watcherFile(origin.server, file);
			if (!useEnvironmentRunner) {
				// A server being replaced reports file events until Vite closes it,
				// but its updates never reach this state's update coordinator.
				if (this.environment.name === 'client' && environmentStates.get(this.environment) === state) {
					state.legacyUpdates++;
					const transaction = legacyTransaction.getStore();
					if (transaction) transaction.counts[state.id] = (transaction.counts[state.id] ?? 0) + 1;
					else state.unscopedUpdates = (state.unscopedUpdates ?? 0) + 1;
					// The creation watchChange just discovered is already reloading.
					const ownFile = state.createdHandler && samePath(file, state.path);
					if (ownFile) state.createdHandler = false;
					if ((state.path || state.metrics) && !(ownFile && type === 'create')) {
						if (type === 'create' && state.path && retriesFor(state, file)) {
							invalidateFailedGraph(viteServer);
							state.retryOnCreate = true;
							state.legacyDirty = true;
						} else state.legacyDirty ||= affectsLegacyHandler(viteServer, state, file);
					}
				}
				return;
			}
			if (this.environment.name !== 'ssr') return;
			if (!origin) return;
			const forwarded = origin !== state;
			// During restart the old watcher can be the only one to report a
			// physical file. Its notification belongs to the current root, but
			// its retired SSR environment must never own invalidation or reload.
			if (forwarded && (!samePath(origin.root, state.root) || typeof file !== 'string' || !path.isAbsolute(file))) return;
			return runnerHotUpdate(state.server.environments.ssr, state, type, file, forwarded);
		},
		closeBundle() {
			if (this.environment) return stopLifecycle(environmentStates.get(this.environment));
		}
	};
}

/** @deprecated Use `uws()` instead. */
export const uwsDev = uws;
