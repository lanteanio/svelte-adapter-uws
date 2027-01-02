import { runClosingHook, whenAborted } from '../utils/closing-hook.js';
import { reportInitHookError } from '../utils/hook-failure-diagnostic.js';
import { takeWaitingConnections } from '../utils/accept-queue.js';
import { createConnectionCeiling, peerKey } from '../utils/connection-ceiling.js';
import { createNamedConnections } from '../utils/named-connections.js';
import { countOpenFds, readFdLimits, LOW_FD_SOFT_LIMIT } from '../utils/fd-limit.js';
// Substituted by the adapter's build step; a free identifier until then.
/* global ENV_PREFIX */
/* global WS_ENABLED */
/* global WARMUP_PATHS */
/* global WS_OPTIONS */
import uWS from 'svelte-adapter-uws/internal/native';
import { workerData, threadId, parentPort } from 'node:worker_threads';
import { wsModule } from '../ws-handler-bridge.js';
import { WS_CAPS, WS_SUBSCRIPTIONS, assert, fatal, mintTopicEpoch } from '../utils.js';
import { receivesTopic } from '../utils/subscription-topics.js';
import { advertiseReplayAuthority, releaseAdvertisedReplayAuthority } from '../utils/epoch.js';
import { monotonicNow, processMonotonicNow, wallEpoch, setTimer, setImmediateTimer, setIntervalTimer, clearTimer, clearIntervalTimer } from '../runtime.js';
import { captureResumeFrame, counters, failedOpenPendingCloses, hasRetiredRelaySequence, maxSeenSeq, originStreams, recordOriginStream, recordSeen, relayAttach, requestSignals, resumeBuffers, streamTracking, subscribeAuth, topicSubscribers, wsConnections } from './state.js';
import { address_header, proxy_protocol, trusted_proxies, app, is_tls, _t_app, WS_COMPRESSION_ON, reconnect_dispersal_ms, ssl_cert, ssl_key, ssl_cipher_policy, ssl_watch, ssl_reload_debounce_ms, ssl_sni_hosts, boot_cert_fingerprint } from './config.js';
import { batchDelivery, deliveryObserver, platform, publishGapNotice, publishJsonFanout, relayPublishWire } from './platform.js';
import { isGapNotice } from '../utils/gap-notice.js';
import { relayWatch } from './relay.js';
import { isReplayGenerationEpoch } from '../replay-generation.js';
import { noticeOpenSubscribe } from '../utils/open-subscribe-notice.js';
import { deliveryAuthorization, turnPublishes } from './delivery-authorization.js';
import { receiveRelayed, workerRelay } from '../utils/worker-relay.js';
import { bumpOutUserData, stopPressureSampling } from './pressure-metrics.js';
import { applyServerNames, certExpiryAlert, createCertWatcher, createTlsDegradedLedger, readCertIdentity } from '../utils/tls-reload.js';
import { ADAPTER_ERROR_IDS, adapterConsoleLine } from '../error-registry.js';
import { seqBound } from './seq-bound.js';
import { mirrorRoutes } from './route-registry.js';
import { dirname } from 'node:path';
import { emitOperationalDiagnostic, listenFailureDiagnostic } from '../utils/operational-diagnostic.js';
import { emitLifecycleEvent, emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { runWarmup } from './warmup.js';
import { clearPendingClose, isClosePending } from '../utils/close-frame.js';
import { RELAY_RESYNC_CAP } from '../utils/skipped-events.js';

// Taken here, so that an app that wraps the platform for another bus does not
// change how the workers of one server talk.
if (parentPort) workerRelay.send = platform.relayCoalesced;

/** @type {Array<() => void>} */
let drainResolvers = [];
let pendingResponses = 0;

// SSR can keep working after a disconnect. A file transfer or an unread
// request body can also outlive its route without any SSR work to count.
function drained() {
	return counters.inFlightCount === 0 && pendingResponses === 0;
}

export function trackPendingResponse() {
	pendingResponses++;
	return responseDone;
}

function responseDone() {
	pendingResponses--;
	resolveDrain();
}

export function requestDone() {
	counters.inFlightCount--;
	resolveDrain();
}

function resolveDrain() {
	if (drainResolvers.length > 0 && drained()) {
		// A turn later: an answer written while its request was being read leaves only
		// when that callback returns, and the caller closes the sockets.
		for (const resolve of drainResolvers) setImmediateTimer(resolve);
		drainResolvers = [];
	}
}

// --- TLS certificate hot-reload (on by default; SSL_WATCH=0 opts out) ---
// Cert-identity state for this app ({ hosts, fingerprint }) and the directory
// watcher. The SNI overlay is LAZY: boot registers NOTHING - the boot cert is
// served by the SSLApp default context alone, byte-identical to SSL_WATCH=0 -
// and only a genuine cert change (fingerprint gate) activates the overlay.
// That laziness is needed: a uWS server name carries its OWN empty HTTP
// router which force-closes every request it cannot route, so a server name may
// only ever exist together with a full route mirror (mirrorRoutes below), and
// registering none at boot means the hot-reload default cannot regress plain
// serving. In SINGLE-PROCESS mode this module both watches the cert directory
// and reloads. In CLUSTER mode the cert-directory watch lives on the primary
// (index.js); reloadTls() on a worker is driven by the primary's
// {type:'tls-reload'} broadcast. Either way a renewed cert is served without
// re-binding the listen socket.
/** @type {{ hosts: string[], fingerprint: string | null } | null} */
let tlsState = null;
let certWatcher = null;
let tlsRetryTimer = null;

/** Null until the first renewal, so a server that has seen none pays nothing for it. @type {ReturnType<typeof createNamedConnections> | null} */
let namedConnections = null;
let namedSince = 0;
let tlsSwapTimer = null;

// uWS ends a connection that has not sent a request 10 s after it opened, give
// or take the 4 s step of its clock. After that time each connection from before
// the first renewal has its certificate, or is gone.
const UNNAMED_CONNECTION_MS = 16000;

// How long a renewal looks for a moment without an unanswered request. That is
// long for a page or an upload and nothing for a certificate that is renewed days
// before it expires. uWS gives a client that reads nothing the same 10 s.
const TLS_SWAP_WAIT_MS = 10000;
const TLS_SWAP_CHECK_MS = 50;

/** Whether a renewal that has to remove names waits, for `deadline` at most once the first one is long enough ago. */
function swapWaits(deadline) {
	const now = monotonicNow();
	return now - namedSince < UNNAMED_CONNECTION_MS || (namedConnections.answering > 0 && now < deadline);
}

/** Go on with a renewal as soon as it need not wait any longer. */
function swapLater(deadline) {
	tlsSwapTimer = setTimer(() => {
		if (swapWaits(deadline)) return swapLater(deadline);
		tlsSwapTimer = null;
		renewCertificate(true);
	}, TLS_SWAP_CHECK_MS);
}

/**
 * Whether the server names can be changed now. If names have to be removed, the
 * HTTP connections under them are closed by then.
 */
function readyToSwap(waited) {
	if (namedConnections === null) {
		namedConnections = createNamedConnections();
		namedSince = monotonicNow();
	}
	if (tlsState.hosts.length === 0) return true;
	if (!waited) {
		const deadline = monotonicNow() + TLS_SWAP_WAIT_MS;
		if (swapWaits(deadline)) {
			swapLater(deadline);
			return false;
		}
	}
	namedConnections.closeAll();
	return true;
}

function admitNamed(res) {
	return namedConnections.named(res);
}

/** Called ahead of every request while the certificate can be renewed. */
export function noteRequest(res) {
	namedConnections?.request(res);
	return true;
}

// Health of the RELOAD PATH itself, which is a different question from which
// certificate is being served. Keeping the previous certificate when a reload
// fails is the right availability call and also the quiet one: renewal is dead
// while every probe stays green, and the first visible symptom is every
// handshake failing at once when the served leaf expires. So a failure is
// recorded here, and while the path stays degraded the sentinel below
// re-reports it as that leaf's expiry approaches. Identity, timestamps and
// counts only - no key material, no certificate bytes.
const tlsHealth = {
	/** This process watches the cert directory itself (single-process only). */
	watching: false,
	/** null while renewals would be picked up, else WHY they would not be. */
	degraded: null,
	/** Successful in-place swaps on this worker, so a fleet can be compared. */
	generation: 0,
	failures: 0,
	/** Wall-clock epoch ms, so an operator can read them against a cert's dates. */
	lastReloadAt: null,
	lastFailureAt: null,
	lastFailure: null,
	/** Expiry of the certificate currently being served. */
	notAfter: null,
	notAfterText: null
};

// How often the degraded sentinel re-checks the served leaf. Hourly: the alert
// window is days wide and a broken renewal is fixed by a human, not by a retry,
// so a tighter cadence would only add log noise.
const TLS_DEGRADED_CHECK_MS = 3600000;
let tlsExpirySentinel = null;

/**
 * Snapshot of this worker's certificate-reload path, for diagnostics: whether
 * the watcher is live, whether renewals are being picked up at all, how many
 * swaps this worker has done (a fleet-wide generation skew means one worker
 * missed a renewal), and when the certificate it is serving expires.
 * @returns {{ watching: boolean, degraded: string | null, generation: number, failures: number, lastReloadAt: number | null, lastFailureAt: number | null, lastFailure: string | null, notAfter: number | null, notAfterText: string | null }}
 */
export function tlsReloadState() {
	return { ...tlsHealth };
}

/**
 * Refresh the served leaf's expiry from the certificate on disk. One extra read
 * of a file the process already opens, taken only at arm time and after a
 * genuine swap - nothing else in the reload path carries the expiry, and the
 * expiry is what makes a broken renewal path reportable at all.
 */
function recordServedCertExpiry() {
	try {
		const identity = readCertIdentity(ssl_cert, ssl_sni_hosts);
		tlsHealth.notAfter = identity.notAfter;
		tlsHealth.notAfterText = identity.notAfterText;
	} catch {
		// Unreadable right after a successful swap is a race with the next write:
		// keep the previous value rather than blanking the only expiry we have.
	}
}

/** Print the expiry alert immediately if the served cert is inside the window. */
function printTlsExpiryAlert() {
	const alert = certExpiryAlert(tlsHealth, wallEpoch());
	if (alert !== null) console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.TLS_DEGRADED_EXPIRY, alert));
}

function armTlsExpirySentinel() {
	if (tlsExpirySentinel !== null) return;
	tlsExpirySentinel = setIntervalTimer(() => {
		const line = certExpiryAlert(tlsHealth, wallEpoch());
		if (line !== null) console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.TLS_DEGRADED_EXPIRY, line));
	}, TLS_DEGRADED_CHECK_MS);
	if (tlsExpirySentinel && tlsExpirySentinel.unref) tlsExpirySentinel.unref();
}

function disarmTlsExpirySentinel() {
	if (tlsExpirySentinel !== null) {
		clearIntervalTimer(tlsExpirySentinel);
		tlsExpirySentinel = null;
	}
}

// Which degradations a successful reload can clear is policy, not wiring: a
// swap or validation failure is superseded by the next success, while a dead
// directory watch cannot be - the ledger keeps that reason (and the armed
// sentinel) through any later success, so the process never reports healthy
// while it is blind to the next renewal.
const tlsLedger = createTlsDegradedLedger({
	health: tlsHealth,
	onRecovered: (was, still) => {
		emitLifecycleEvent('tls.reload.recovered', 'Certificate reload recovered.',
			{ threadId, previousReason: was, remainingReason: still },
			() => {
				if (still === null) console.log(`[tls] certificate reload recovered (was: ${was})`);
				else console.log(`[tls] certificate reload recovered (was: ${was}); still degraded: ${still}`);
			});
	},
	armSentinel: armTlsExpirySentinel,
	disarmSentinel: disarmTlsExpirySentinel
});

/**
 * Mark the reload path as unable to pick up a renewal, and arm the sentinel that
 * re-reports it as the served certificate's expiry approaches. The immediate
 * failure line is the caller's; this adds what the caller cannot know - how long
 * the certificate it kept serving is still valid for.
 * @param {string} reason
 */
function tlsDegraded(reason) {
	tlsLedger.failed(reason);
	printTlsExpiryAlert();
}

/** The watch-death variant: sticky, surviving every later reload success. */
function tlsWatchDegraded(reason) {
	tlsLedger.watchFailed(reason);
	printTlsExpiryAlert();
}

/** Clear what a successful reload can clear; watch death stays. */
function tlsRecovered() {
	tlsLedger.recovered();
}

/**
 * Re-read the certificate on disk and - when it genuinely changed - swap the
 * SNI server name(s) in place so the renewed cert is served without re-binding
 * the listen socket, then replay the app's routes onto each host's fresh SNI
 * domain router (a swap replaces the router with an empty one that would
 * force-close every request). Fingerprint-gated: an unchanged cert (watcher
 * double-fire, unconditional cluster broadcast) is a no-op. Validates the cert
 * + key BEFORE touching the app, so a partial write keeps the previous
 * certificate (TLS never drops). No-op on a non-TLS server and when boot
 * disabled hot-reload (unreadable boot cert). A renewal that has to remove names
 * can wait for the connections under them; a call meanwhile changes nothing, the
 * files are read when the wait is over. Exported so the cluster
 * primary-broadcast handler (index.js) can drive a reload on this worker.
 */
export function reloadTls() {
	if (!is_tls || !ssl_watch || tlsState === null || tlsSwapTimer !== null) return;
	renewCertificate(false);
}

/** @param {boolean} waited whether the connections under the names had their time already */
function renewCertificate(waited) {
	let swappedHosts = null;
	try {
		const result = applyServerNames(app, { certPath: ssl_cert, keyPath: ssl_key, hosts: ssl_sni_hosts, hostsSetting: ENV_PREFIX + 'SSL_SNI_HOSTS', cipherPolicy: ssl_cipher_policy }, tlsState, () => readyToSwap(waited));
		if (result.waiting) return;
		if (!result.changed) {
			// The certificate being served is the one on disk, also after a
			// refused pair was taken back.
			tlsRecovered();
			return;
		}
		swappedHosts = result.hosts;
		// The swap just replaced each host's SNI domain router with a fresh empty
		// one; mirror the app's full route set onto them before any handshake
		// resolves to a routeless router. Synchronous, so no request interleaves.
		mirrorRoutes(app, result.hosts, admitNamed);
		tlsState = { hosts: result.hosts, fingerprint: result.fingerprint };
		tlsHealth.generation++;
		tlsHealth.lastReloadAt = wallEpoch();
		recordServedCertExpiry();
		emitLifecycleEvent('tls.reload.served', 'Renewed certificate now served.',
			{
				threadId, hosts: result.hosts, hostCount: result.hosts.length,
				expires: tlsHealth.notAfterText, generation: tlsHealth.generation
			},
			() => console.log(
				`[tls] renewed certificate now served (SNI: ${result.hosts.join(', ')}; expires ${tlsHealth.notAfterText ?? 'unknown'}; ` +
				`generation ${tlsHealth.generation})`
			));
		tlsRecovered();
	} catch (err) {
		const msg = err && err.message ? err.message : err;
		tlsHealth.failures++;
		tlsHealth.lastFailureAt = wallEpoch();
		tlsHealth.lastFailure = String(msg);
		if (swappedHosts !== null || (err && err.tlsAppTouched)) {
			// The app was already mutated (partial server-name swap, or a swap whose
			// route mirror failed) - SNI-matched clients may be unroutable on some
			// hosts. "Kept the previous cert" would be a lie here. Clear the
			// fingerprint so the next watcher/broadcast event bypasses the gate and
			// re-runs the full swap + mirror instead of no-opping until the next
			// genuine renewal months away.
			tlsState = { hosts: swappedHosts !== null ? swappedHosts : tlsState.hosts, fingerprint: null };
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.tls',
				event: 'tls.swap-failed',
				severity: 'error',
				dataClass: 'pseudonymous',
				message: 'A certificate swap failed mid-apply; some SNI hosts may be unroutable until the retry succeeds.',
				attributes: { error: diagnosticError(err) }
			});
			tlsDegraded('a certificate swap failed mid-apply');
			// Self-contained retry: the throw may have consumed the LAST fs event of
			// the renewal burst, so waiting for the next watcher/broadcast event could
			// mean waiting for the next renewal months away. One-shot, and each retry
			// re-arms only from its own failure path, so a persistent fault retries at
			// this cadence (loudly) instead of spinning.
			if (tlsRetryTimer === null) {
				tlsRetryTimer = setTimer(() => { tlsRetryTimer = null; reloadTls(); }, ssl_reload_debounce_ms > 0 ? ssl_reload_debounce_ms : 500);
			}
		} else {
			// Validation threw before the app was touched (half-written cert, key
			// mismatch): the previous cert is fully intact, and the change that
			// completes the renewal is seen by the watch or the check of the files.
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.tls',
				event: 'tls.reload-skipped',
				severity: 'warn',
				dataClass: 'pseudonymous',
				message: 'A certificate reload was skipped and the previous certificate was kept; the renewal on disk is not being served.',
				attributes: { error: diagnosticError(err) }
			});
			// Degraded rather than benign: the renewal on disk is NOT being served,
			// and every probe stays green while the certificate that IS being served
			// runs down. Cleared by the next reload that succeeds.
			tlsDegraded('the certificate on disk did not validate, so the previous one is still being served');
		}
	}
}

/**
 * Arm the TLS hot-reload: record the boot cert's fingerprint (the gate that
 * keeps the SNI overlay inactive until the cert on disk genuinely changes) and
 * - in single-process mode - start watching the cert directory. Registers NO
 * server names: boot-time serving is exactly the SSLApp default context, so
 * SSL_WATCH=1 (the default) serves byte-identically to SSL_WATCH=0 until the
 * first real renewal. Called from start() once the listen socket is bound. In
 * cluster mode a worker does not watch - the primary (index.js) owns the watch
 * and drives each worker's reloadTls() via a {type:'tls-reload'} broadcast. An
 * unreadable / unparseable boot cert disables hot-reload loudly (the server
 * itself keeps serving - uWS already loaded the cert into its boot context).
 */
function initTlsReload() {
	if (!is_tls || !ssl_watch) return;
	// Baseline = the fingerprint captured in the same tick the SSLApp loaded the
	// cert (config.js), NOT a fresh read: module eval runs for seconds on a real
	// app, and a renewal completing in that window must read as "changed" here,
	// not get recorded as already-served and gated off until the cert expires.
	// A null capture (unreadable at app creation) bypasses the gate on the first
	// event, which converges on the disk cert - safe in both directions.
	tlsState = { hosts: [], fingerprint: boot_cert_fingerprint };
	// The expiry of what this instance serves right now, so a later failure can
	// be reported with the one number that says how urgent it is.
	recordServedCertExpiry();
	// Only a single-process server watches its own cert directory. A cluster worker
	// (parentPort set) does not watch - the primary owns the watch and drives this
	// worker's reload via a {type:'tls-reload'} broadcast (index.js). Not watching
	// is therefore NOT degraded on a worker: the primary is the one whose watcher
	// has to be alive.
	if (!parentPort) {
		try {
			certWatcher = createCertWatcher({
				certPath: ssl_cert,
				keyPath: ssl_key,
				debounceMs: ssl_reload_debounce_ms,
				onChange: reloadTls,
				// A watch that dies AFTER starting arrives as an event, not a
				// throw, so the catch below never sees it. Same consequence as a
				// watch that never started - only the check of the files is left -
				// and sticky for the same reason, but reported under its own id
				// because the causes and the operator's next move differ. A
				// replaced directory is read once more after this report; the
				// watcher owns that timer and `stop()` clears it.
				onError: (err) => {
					tlsHealth.watching = false;
					emitOperationalEvent({
						source: 'svelte-adapter-uws',
						component: 'runtime.tls',
						event: 'tls.watch-lost',
						severity: 'error',
						dataClass: 'pseudonymous',
						message: 'The certificate directory watch stopped after running; a renewal is picked up by the check of the files every minute.',
						attributes: { error: diagnosticError(err) }
					});
					tlsWatchDegraded('the certificate directory watch stopped, so a renewal is noticed only by the check of the files every minute');
				}
			});
			certWatcher.start();
			tlsHealth.watching = true;
			const directory = dirname(ssl_cert);
			emitLifecycleEvent('tls.watch.started', 'Watching for certificate renewals.',
				{ threadId, directory },
				() => console.log(`[tls] watching ${directory} for certificate renewals`));
		} catch (err) {
			// The watcher is kept: it goes on checking the files.
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.tls',
				event: 'tls.watch-failed',
				severity: 'error',
				dataClass: 'pseudonymous',
				message: 'The certificate directory watch failed to start; a renewal is picked up by the check of the files every minute.',
				attributes: { error: diagnosticError(err) }
			});
			// Nothing will ever retry this. Sticky - the arm-time catch-up below may
			// still swap a renewal that was already on disk, and that success must
			// not read as recovery.
			tlsWatchDegraded('the certificate directory watch failed to start, so a renewal is noticed only by the check of the files every minute');
		}
	}
	// Arm-time catch-up: swap now if the cert on disk already differs from the
	// one the boot context serves (a renewal that landed during module eval, or
	// - single-process - an fs event that fired before the watcher existed).
	// Fingerprint-gated, so the common unchanged-cert boot costs one file read.
	reloadTls();
}

/** Stop the cert watcher, the expiry sentinel and any pending retry (idempotent; no-op when never started). */
export function stopTlsReload() {
	certWatcher?.stop();
	certWatcher = null;
	tlsHealth.watching = false;
	if (tlsRetryTimer !== null) {
		clearTimer(tlsRetryTimer);
		tlsRetryTimer = null;
	}
	if (tlsSwapTimer !== null) {
		clearTimer(tlsSwapTimer);
		tlsSwapTimer = null;
	}
	disarmTlsExpirySentinel();
}

/**
 * Abort the `request.signal` of every request still in flight. Shutdown calls
 * this when its drain budget runs out: those requests are about to be dropped,
 * and a handler that passed the signal on - to a fetch, a query, a stream - can
 * stop instead of running on against a connection that is going away.
 */
export function abortInFlightRequests() {
	requestSignals.abortAll(new DOMException('The server shut down before the request finished', 'AbortError'));
}

/**
 * Wait for application work and pending HTTP responses outside the admin route.
 * @returns {Promise<void>}
 */
export function drain() {
	if (drained()) return Promise.resolve();
	return new Promise((resolve) => { drainResolvers.push(resolve); });
}

let listenSocket = null;

/** How long a shutdown waits for the requests of the connections accepted last. */
const ACCEPTED_REQUEST_WAIT_MS = 20;

// --- Lifecycle state ---------------------------------------------------
// LIVE, READY and ACCEPTING are three different things, and every one of the
// shutdown/boot defects this state machine replaces came from collapsing two of
// them into one flag:
//
//   'starting'  the process is up and the listen socket may already be bound,
//               but the app's `init` hook has not finished. LIVE and ACCEPTING
//               (the kernel queues connections against the bound socket, which
//               is what makes a restart lossless) but NOT READY - the readiness
//               route answers 503 so a load balancer does not route here until
//               the app's own boot work has committed.
//   'ready'     `init` resolved. The only state in which readiness answers 200.
//   'draining'  graceful shutdown has begun. NOT READY, so the balancer
//               deregisters this instance - while the listen socket stays OPEN
//               and in-flight work continues, which is what the
//               SHUTDOWN_DELAY_MS window is for.
//   'closed'    the listen socket is closed; nothing new is accepted.
//
// Liveness (`healthCheckPath`) is none of these: it answers 200 for as long as
// the process runs, so a readiness 503 can never trip a liveness probe into
// restarting an instance that is deliberately draining.
/** @type {'starting' | 'ready' | 'draining' | 'closed'} */
let lifecycle_state = 'starting';

/**
 * The single writer of `lifecycle_state`, so the readiness flag on the shared
 * counters cannot drift away from it. That flag is a mirror and nothing else -
 * two places answering "is this instance taking traffic" with different values
 * is the exact collapse this state machine exists to end, and it happens the
 * moment one of them is written by hand at one transition only.
 * @param {'starting' | 'ready' | 'draining' | 'closed'} next
 */
function setLifecycleState(next) {
	lifecycle_state = next;
	counters.draining = next !== 'ready';
	counters.closeHttp = next === 'draining' || next === 'closed';
}
// Boot state, mirrored from the first tick: a diagnostics surface that reads the
// counter during startup has to see the same NOT-ready the readiness route does.
setLifecycleState('starting');

/**
 * This instance's lifecycle state. Exported for diagnostics and for the boot /
 * shutdown driver, which reports the transitions an operator has to reason
 * from. This is also the value the readiness route should REPORT when it answers
 * 503: `starting` and `draining` are both not-ready, but they mean opposite
 * things to an operator watching a rolling deploy.
 * @returns {'starting' | 'ready' | 'draining' | 'closed'}
 */
export function lifecycleState() {
	return lifecycle_state;
}

/**
 * The readiness gate the `/readyz` route reads: true whenever this instance
 * must NOT be sent new traffic. That covers `starting` (bound but the app's
 * `init` has not committed) as well as `draining` and `closed` - readiness is
 * the balancer's routing signal, and the instance is unfit for new work in all
 * three. Liveness and accepting-new-connections are deliberately NOT derived
 * from it (see the state machine above).
 * @returns {boolean}
 */
export function isDraining() {
	return lifecycle_state !== 'ready';
}

/**
 * Enter the draining state: readiness starts answering 503 so a fronting load
 * balancer stops routing NEW traffic here, while the listen socket stays open
 * and in-flight requests keep being served.
 *
 * Split from `shutdown()` on purpose. The SHUTDOWN_DELAY_MS wait exists so the
 * balancer can deregister this instance BEFORE its sockets close, and that only
 * works if the signal the balancer polls flips FIRST - flipping it together
 * with the socket close (which is what a single shutdown step does) means new
 * requests keep arriving for the whole propagation window and then meet a
 * closed socket.
 *
 * Idempotent: returns false when draining had already begun.
 * @returns {boolean}
 */
export function beginDrain() {
	if (lifecycle_state === 'draining' || lifecycle_state === 'closed') return false;
	setLifecycleState('draining');
	return true;
}

let upgradesRefused = false;

// The `shutdown` and `dispose` hooks undo what `init` set up, so they run only
// once it is through. An app without `init`, or never started, has both run.
let closingHooksDue = true;

/**
 * Whether WebSocket upgrades are refused because the app's `shutdown` hook has
 * started. Draining alone does not refuse them: until the balancer has noticed,
 * a client has nowhere else to go.
 */
export function refusesUpgrades() {
	return upgradesRefused;
}

/**
 * Start the uWS server. Returns a promise that resolves once the listen
 * socket is bound AND the user's `hooks.ws.init` hook (if any) has
 * completed. Awaiting `start()` gives callers a "server is fully ready"
 * signal that includes app-level boot work (cron registration, warmup
 * tasks, external pubsub bridges).
 *
 * Readiness follows that same boundary rather than the socket bind: the
 * instance stays `starting` (readiness 503) from the bind until the init hook
 * resolves, so a load balancer cannot route to a server whose DB pools, warmup
 * or cron registration are still in flight. The socket is deliberately bound
 * BEFORE init anyway - the kernel queues arriving connections instead of
 * refusing them, which is what makes a rolling restart lossless.
 *
 * Listen failure logs and exits the process (preserves prior behavior).
 * Init-hook failure rejects the promise - boot is loud or nothing; the
 * caller decides whether to abort or recover. A rejected init leaves the
 * instance `starting`, so readiness never turns green for it. Once the instance
 * is draining, a rejection is reported and only ends the wait for `init`.
 *
 * @param {string} host
 * @param {number} port
 * @param {{ listen?: boolean, serves?: boolean }} [opts] - `listen: false` fires
 *   the `init` hook without binding a listen socket, for workers that must boot
 *   fully but never own the socket: a compute worker (runs app boot work over
 *   the shared memory from primaryInit but never accepts connections) and an
 *   acceptor-mode io worker (the primary's acceptor owns the socket and routes
 *   connections to this child app by descriptor). Omitted / `listen: true` is
 *   the normal listen-and-init path. `serves` says whether this worker answers
 *   requests, which decides whether it warms; it defaults to `listen`, and an
 *   acceptor io worker passes `serves: true` with `listen: false`.
 * @returns {Promise<number | undefined>} the bound local port when listening, or undefined when `listen: false`
 */
export async function start(host, port, opts) {
	// A fresh boot of the same App must not inherit Connection: close
	// from its previous shutdown. An in-progress drain still wins.
	if (lifecycle_state === 'closed') setLifecycleState('starting');
	upgradesRefused = false;
	const doListen = !opts || opts.listen !== false;
	const serves = opts?.serves ?? doListen;
	/** @type {number | undefined} */
	let boundPort;
	if (serves) trackAppSockets();
	if (doListen) {
		await new Promise((resolve) => {
			app.listen(host, port, (socket) => {
				if (socket) {
					listenSocket = socket;
					const startup = (monotonicNow() - _t_app).toFixed(0);
					// Bound, not ready: readiness stays 503 until the init hook commits
					// below, and saying "ready" here is what let a balancer route into
					// an instance whose app boot work had not run.
					const scheme = is_tls ? 'https' : 'http';
					boundPort = uWS.us_socket_local_port(socket);
					emitLifecycleEvent('runtime.listen.bound', 'The server bound its listening socket.',
						{ threadId, scheme, host, port: boundPort, durationMs: Number(startup) },
						() => console.log(`[svelte-adapter-uws] Listening on ${scheme}://${host}:${boundPort} (bound in ${startup}ms)`));
					resolve();
				} else {
					emitOperationalDiagnostic(listenFailureDiagnostic(host, port));
					process.exit(1);
				}
			});
		});
	}

	// Make the served TLS host(s) hot-reloadable and (single-process) start
	// watching the cert directory, now that the listen socket is bound.
	advertiseReplayAuthority(platform, topicSubscribers.topics);
	initTlsReload();

	// Fire the user's `init` hook (if exported) once per worker, after the
	// listen socket is bound (when listening) and before this function resolves.
	// Async hooks are awaited so callers that `await start(...)` get a fully-ready
	// signal that includes app-level boot work. A throwing hook re-throws to the
	// caller - boot failure should be loud. `workerData.app` is the value the app
	// returned from primaryInit (the cross-worker shared memory), replayed
	// identically to every worker; null in single-process mode and when no
	// primaryInit is configured.
	if (WS_ENABLED && typeof wsModule.init === 'function') {
		closingHooksDue = false;
		try {
			await wsModule.init({ platform, workerData: workerData?.app ?? null });
			// Too late when `shutdown()` has already gone on without it.
			closingHooksDue = !upgradesRefused;
		} catch (error) {
			if (lifecycle_state === 'starting') throw error;
			reportInitHookError(threadId, error);
		}
	}
	// The instance was told to stop meanwhile: nothing to announce or to warm.
	if (lifecycle_state !== 'starting') return boundPort;
	if (WS_ENABLED) {
		const notices = workerData?.startupNotices;
		noticeOpenSubscribe({
			handlers: wsModule,
			armed: subscribeAuth.enabled,
			stated: WS_OPTIONS.wireSubscribeStated === true,
			shared: notices
		});
		if (!(WS_OPTIONS.upgradeAdmission?.maxConnections > 0) &&
			(!notices || Atomics.compareExchange(notices, 1, 0, 1) === 0)) {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.connection',
				event: 'runtime.connection.unbounded',
				severity: 'warn',
				dataClass: 'operational',
				message: 'WebSocket connections have no per-worker limit. Set websocket.upgradeAdmission.maxConnections to bound open sockets and pending upgrades.',
				attributes: {}
			});
		}
	}

	// Warm the SSR render path before readiness commits, so the first real
	// client a balancer routes in does not pay the cold-render penalty (a cold
	// render is ~20x a warm one). Every worker that serves traffic warms,
	// whether it owns the listen socket or is handed connections by the
	// acceptor; a compute worker never renders, so warming it would burn boot
	// time on a path it will not use. Never throws: warmup is an optimization,
	// not a correctness gate.
	if (serves && WARMUP_PATHS.length > 0) {
		await runWarmup({ paths: WARMUP_PATHS, platform });
	}

	// Readiness commits here, and only from `starting`: a shutdown that raced
	// the warmup already moved this instance on, and must not be pulled back
	// into rotation by its own boot finishing.
	if (lifecycle_state === 'starting') {
		setLifecycleState('ready');
		if (doListen) {
			const bootMs = (monotonicNow() - _t_app).toFixed(0);
			emitLifecycleEvent('runtime.ready', 'Ready for traffic.',
				{ threadId, durationMs: Number(bootMs) },
				() => console.log(`[svelte-adapter-uws] Ready for traffic (${bootMs}ms since boot)`));
		}
	}

	return boundPort;
}

/**
 * Stop the server gracefully.
 *
 * Order of operations:
 *   1. Enter the draining state (readiness 503) if the caller has not already
 *      done so before its load-balancer delay.
 *   2. Fire the user's `hooks.ws.shutdown` hook (if any, and not while `init`
 *      is unfinished: there is nothing complete to undo) so app-level code
 *      can flush cron state, last metrics, external bridge teardown, etc.
 *      Async hooks are awaited, but only until `ctx.signal` aborts - with no
 *      budget configured there is no signal and the await is unbounded. A hook that
 *      never settles (an await on a dependency that is already gone) used to
 *      hold the listen socket open, the drain race unarmed and the process
 *      alive until the supervisor's SIGKILL - the shutdown timeout bounded
 *      everything except the one step an application controls. Throws are
 *      logged and ignored (we cannot refuse to shut down).
 *   3. Take the connections the kernel still holds, then close the listen socket -
 *      stops accepting new connections. The requests of the last ones get a moment
 *      to arrive while step 4 runs.
 *   4. Gracefully `end()` every WebSocket with `code 1001 (Going Away)` so any
 *      buffered outbound frames flush before the socket closes and the client
 *      gets a clean close frame, then reconnects to the new instance. (Forceful
 *      `close()` would drop the send buffer and, taking no args, send no code.)
 *
 * In-flight HTTP requests continue until `drain()` resolves - the caller
 * (index.js) races `drain()` against the same budget.
 *
 * @param {{ reason?: string, signal?: AbortSignal | null, deadline?: number | null, dispose?: boolean }} [ctx]
 *   The shutdown budget, forwarded to the app's hook: `reason` is the signal or
 *   message that started it, `signal` aborts when the budget is spent, and
 *   `deadline` is the wall-clock epoch ms it expires at. Both are null when the
 *   caller set no budget - SHUTDOWN_TIMEOUT=0, or a test harness closing a
 *   server - and then the hook is awaited for as long as it takes, exactly as an
 *   unbounded await did. `dispose` says that the caller runs `dispose()` once the
 *   requests are drained; without it the hook does its whole teardown at once.
 * @returns {Promise<void>}
 */
export async function shutdown(ctx) {
	// Readiness first, and idempotent: the signal handler normally flips it
	// before its load-balancer delay, so this only fires for callers that close
	// the server directly.
	beginDrain();
	upgradesRefused = true;
	const signal = ctx?.signal ?? null;
	const hookContext = {
		platform,
		reason: ctx?.reason ?? null,
		signal,
		deadline: ctx?.deadline ?? null
	};
	// A hook that never settles (an await on a dependency that is already gone)
	// no longer holds the listen socket once the budget is spent.
	if (!closingHooksDue) {
		emitLifecycleEvent('runtime.init.unfinished', 'The server stops before init has finished. The shutdown and dispose hooks do not run.',
			{ threadId },
			() => console.log(`[svelte-adapter-uws] ${threadId ? `[worker ${threadId}] ` : ''}init has not finished, so the shutdown and dispose hooks do not run.`));
	} else if (WS_ENABLED) {
		await runClosingHook(wsModule, 'shutdown', ctx?.dispose && typeof wsModule.dispose === 'function'
			? { ...hookContext, deferDispose: true }
			: hookContext);
	}
	if (listenSocket) {
		trackAppSockets();
		await takeWaitingConnections(ctx, () => openedSocketCount);
	}
	if (listenSocket) {
		uWS.us_listen_socket_close(listenSocket);
		listenSocket = null;
	}
	// The requests of the last connections may still be on the way, and the drain that
	// follows cannot see them. The extra turn reads what came while the loop was busy.
	const requestsArrived = new Promise((resolve) => {
		setTimer(() => setImmediateTimer(resolve), ACCEPTED_REQUEST_WAIT_MS);
	});
	// Accepting stops here, not when readiness flipped - the two are separate
	// states and the window between them is the whole point of the drain delay.
	setLifecycleState('closed');
	releaseAdvertisedReplayAuthority(platform);
	stopPressureSampling();
	// Close the posture export socket (no-op when never configured) so the
	// socket file does not outlive the process and consumers see a clean EOF.
	counters.postureExporter?.close();
	counters.postureExporter = null;
	counters.postureExportHook = null;
	// Stop the per-worker consistency auditor timer (no-op when it was never
	// installed - the interval-0 / not-yet-started case).
	counters.consistencyAuditor?.stop();
	// Stop the optional resource-growth trend auditor timer (no-op when never
	// installed - the default interval-0 case).
	counters.resourceGrowthAuditor?.stop();
	// Stop the TLS cert watcher (no-op when never started).
	stopTlsReload();
	// Snapshot first: end() synchronously fires the close handler, which removes
	// the entry from wsConnections as we iterate. Use end() (graceful) not
	// close() (forceful) - end() flushes buffered outbound frames and sends a
	// clean 1001 close frame, while close() drops the send buffer and (taking no
	// args) sends no close code at all.
	// Advise clients to reconnect on a jittered schedule before closing, so a
	// draining node's clients disperse across the window instead of all
	// reconnecting in one backoff burst and stampeding the replacement. Gated:
	// 0 = legacy (no advisory). The advisory is a buffered send that the end()
	// loop below flushes before the 1001 close frame, so the close code AND reason
	// stay 'Server shutting down' (existing close-code assertions still hold).
	if (reconnect_dispersal_ms > 0) {
		platform.adviseReconnect({ windowMs: reconnect_dispersal_ms, close: false });
	}
	// What was published in this turn goes out before the close frames, put together
	// once for all readers instead of for each one that is ended.
	turnPublishes.flush();
	for (const ws of [...failedOpenPendingCloses]) {
		failedOpenPendingCloses.delete(ws);
		clearPendingClose(ws);
		try { Object.getPrototypeOf(ws).close.call(ws); } catch { /* already closed */ }
	}
	for (const ws of [...wsConnections]) {
		deliveryAuthorization.end(ws, 1001, 'Server shutting down');
	}
	// A connection whose delivery policy still holds frames ends once they are
	// out, each within the policy's timeoutMs; the caller force-closes the app
	// after this resolves, so it waits here (or until the budget is spent).
	const held = deliveryAuthorization.ended();
	await Promise.race([Promise.all([held, requestsArrived]), whenAborted(signal)]);
}

/**
 * Run the app's `dispose` hook: the part of its teardown that the `close` hooks
 * and the last requests must not miss. Runs after `shutdown()` and `drain()`.
 * @param {{ reason: string, signal: AbortSignal | null, deadline: number | null }} ctx
 */
export async function dispose(ctx) {
	if (WS_ENABLED && closingHooksDue) await runClosingHook(wsModule, 'dispose', { platform, ...ctx });
}

let appClosed = false;

/**
 * Forcefully close the uWS App - all sockets INCLUDING the listen socket. A
 * worker thread holds uWS's raw libuv socket-poll handles, which Node does not
 * track and therefore does not close during worker teardown; a bare
 * `process.exit()` (or `worker.terminate()`) in a worker that still holds those
 * handles aborts the whole process with `uv_loop_close() while having open
 * handles`. Closing the App drops the handles so the exit is clean. Idempotent.
 *
 * This is FORCEFUL (drops send buffers) - the graceful path (`shutdown()` above)
 * still runs first and sends every client a clean 1001; this only mops up
 * stragglers after the drain race, immediately before the worker exits. Production
 * starts one handler per worker. A test harness reusing the module across
 * boots uses closeAppSocketsAgain() for each boot.
 */
export function forceCloseApp() {
	if (appClosed) return;
	appClosed = true;
	releaseAdvertisedReplayAuthority(platform);
	for (const ws of wsConnections) clearPendingClose(ws);
	for (const ws of failedOpenPendingCloses) clearPendingClose(ws);
	failedOpenPendingCloses.clear();
	// Gone with the app: a shutdown that a second signal overtakes must not close it again.
	listenSocket = null;
	try {
		turnPublishes.flush();
		app.close();
	} catch {
		/* already closed / never listened - nothing to mop up */
	}
}

// Sockets this App still holds, for a worker that must not exit around a live
// one: its thread teardown would abort the whole process. uWS reports every
// HTTP socket it opens and closes through `filter`; a socket upgraded to a
// WebSocket leaves the HTTP context without a close there, so its WebSocket
// close is what counts it out. Off until the start or a worker turns it on.
let socketTracking = false;
let liveSocketCount = 0;
let openedSocketCount = 0;

/** @type {ReturnType<typeof createConnectionCeiling> | null} null without a limit to read */
let connectionCeiling = null;
/** The address of WebSockets that were counted by it. They have none left when they close. @type {Map<object, number | string>} */
const webSocketPeers = new Map();
/** @type {number | string | null} */
let upgradingPeer = null;
const REFUSAL_LOG_MS = 60000;
let refusalLoggedAt = -Infinity;

function createCeiling() {
	const shared = workerData?.connections;
	// Threads share one table, so the primary reads the limit for all of them.
	const limit = shared ? shared.limit : readFdLimits()?.soft ?? null;
	if (limit === null || !Number.isFinite(limit)) return null;
	return createConnectionCeiling({
		limit,
		// The reserve covers them where there are many. Counting is slow there.
		own: limit < LOW_FD_SOFT_LIMIT ? Math.max(0, (countOpenFds() ?? 0) - (shared ? Atomics.load(shared.total, 0) : 0)) : 0,
		workers: workerData?.ioWorkers,
		proxied: address_header !== '' || proxy_protocol || trusted_proxies !== null,
		total: shared?.total,
		mine: shared?.mine
	});
}

function reportRefusedConnection(scope) {
	const at = monotonicNow();
	if (at - refusalLoggedAt < REFUSAL_LOG_MS) return;
	refusalLoggedAt = at;
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.connection',
		event: 'runtime.connection.descriptors-low',
		severity: 'warn',
		dataClass: 'operational',
		message: 'New connections are closed because the process has nearly no file descriptors left.',
		attributes: { errorId: ADAPTER_ERROR_IDS.DESCRIPTORS_LOW, scope, ceiling: connectionCeiling?.ceiling ?? null, threadId }
	});
}

/** Count this App's sockets from now on. The count of open ones needs the call before the first opens. */
export function trackAppSockets() {
	if (socketTracking) return;
	socketTracking = true;
	connectionCeiling = createCeiling();
	app.filter((res, count) => {
		liveSocketCount += count;
		if (count < 0) {
			connectionCeiling?.closed(res);
			namedConnections?.closed();
			return;
		}
		openedSocketCount++;
		const refused = connectionCeiling !== null ? connectionCeiling.opened(res) : null;
		if (refused === null) {
			namedConnections?.opened(res);
			return;
		}
		reportRefusedConnection(refused);
		res.close();
	});
}

/** Called right before `res.upgrade`, which opens the WebSocket at once. */
export function noteUpgrading(res) {
	upgradingPeer = connectionCeiling?.counting ? peerKey(res.getRemoteAddress()) : null;
}

export function noteUpgraded(ws) {
	if (upgradingPeer === null) return;
	webSocketPeers.set(ws, upgradingPeer);
	upgradingPeer = null;
}

/** A WebSocket closed; its HTTP socket was counted in at open and never out. */
export function noteUpgradedSocketClosed(ws) {
	if (!socketTracking) return;
	liveSocketCount--;
	connectionCeiling?.closed(null);
	const peer = webSocketPeers.get(ws);
	if (peer === undefined) return;
	webSocketPeers.delete(ws);
	connectionCeiling?.left(peer);
}

/** @returns {number} sockets still open in this App, when tracking is on */
export function liveAppSockets() {
	return liveSocketCount;
}

/**
 * Close every socket the App holds now, again. A TLS socket still in its
 * handshake can sit outside the App's socket list - uSockets parks handshakes
 * beyond a per-turn budget on the loop and links a few back in each turn - so
 * the first close misses it and a leaving worker repeats this until none are
 * left.
 */
export function closeAppSocketsAgain() {
	for (const ws of failedOpenPendingCloses) clearPendingClose(ws);
	failedOpenPendingCloses.clear();
	try { app.close(); } catch { /* nothing left to close */ }
}

/**
 * Get the app descriptor for worker thread distribution.
 * The main thread's acceptor app uses this to route connections to this worker.
 * @returns {any}
 */
export function getDescriptor() {
	return app.getDescriptor();
}

/**
 * Publish a relayed message from another worker thread.
 * Called by the main thread's relay when another worker publishes.
 * @param {string} topic
 * @param {string} envelope - Pre-serialized JSON envelope
 * @param {boolean} [compress] - Compress intent carried from the originating
 *   worker; re-gated by this worker's WS_COMPRESSION_ON. Absent -> uncompressed.
 * @param {number | null} [seq] - The originator's stamped per-topic seq, carried
 *   as explicit metadata. Recorded as this worker's highest observed seq for the
 *   topic (ungated by whether this worker has a local subscriber), so every
 *   worker that receives the frame converges to the same value. The monotone-max
 *   guard in recordSeen handles frames that reorder across the postMessage
 *   boundary; a non-number (a {seq:false} publish) is ignored.
 * @param {string} [capability] - When the origin worker published through a wire
 *   codec registered in its codec registry, the codec's capability + raw payload
 *   ride along so this worker can re-encode binary locally for its binary-capable
 *   subscribers. A set `capability` is the sole signal that a re-encode was
 *   intended. Absent (plain publish, unregistered codec, declined wire frame) ->
 *   the JSON envelope is used, exactly as before.
 * @param {string} [event] - The publish event name, for the codec-aware re-encode.
 * @param {any} [data] - The raw publish payload, for the codec-aware re-encode. May
 *   be undefined for a codec whose frame carries no payload; carried alongside
 *   `capability` regardless.
 * @param {number} [origin] - The sending worker's thread id.
 * @param {number} [ord] - That worker's per-topic relay ordinal for this frame.
 * @param {number} [generation] - Unique per-worker stream identity, independent of clock precision.
 * @param {number} [birth] - When that worker opened this topic's relay stream.
 *   Origin, ordinal and physical birth travel together. Generation identifies
 *   reopened streams without changing physical time. Their place is in a dense
 *   per-origin stream, which is what makes a DROPPED frame observable: `seq`
 *   alone only reveals a lost tail, since a lost interior frame leaves the max
 *   untouched. Absent from a frame relayed by a worker predating this carry, in
 *   which case the topic is simply not contiguity-checked.
 */
export function relayPublish(topic, envelope, compress, seq, capability, event, data, origin, ord, birth, generation, epoch = null) {
	fatal(typeof topic === 'string', 'relay.topic-type', { topic: typeof topic });
	fatal(typeof envelope === 'string' && envelope.length > 0, 'relay.envelope-type', {
		envelopeType: typeof envelope,
		envelopeLen: typeof envelope === 'string' ? envelope.length : null
	});
	recordSeen(maxSeenSeq, topic, seq, seqBound);
	if (streamTracking.enabled) {
		recordOriginStream(originStreams, topic, origin, ord, birth, relayAttach.at, processMonotonicNow, signalRelayStreamReset, generation);
	}
	if (workerRelay.receivers.size > 0 && receiveRelayed(topic, null, event, data, envelope, platform)) {
		if (relayWatch.active) relayWatch.received(topic, envelope);
		return;
	}
	const validEpoch = typeof seq === 'number' && isReplayGenerationEpoch(epoch) ? epoch : null;
	const fanout = deliveryAuthorization.begin();
	try {
		if (capability === undefined ||
			!relayPublishWire(topic, event, data, capability, seq, compress, validEpoch)) {
			const settlement = deliveryObserver.armed ? deliveryObserver.askEnvelope(topic, envelope, topicSubscribers.count(topic)) : null;
			let result = false;
			try {
				if (settlement !== false) {
					if (resumeBuffers.size > 0) captureResumeFrame(topic, seq, envelope, compress === true, validEpoch);
					const compressed = WS_COMPRESSION_ON && compress === true;
					result = isGapNotice(topic, envelope) ? publishGapNotice(topic, envelope, compressed) : publishJsonFanout(topic, envelope, compressed);
				}
				counters.publishOutcomeHook?.(result);
			} finally {
				if (settlement) deliveryObserver.settle(topic, settlement, result);
			}
		}
	} finally {
		deliveryAuthorization.finish(fanout);
	}
	if (relayWatch.active) relayWatch.received(topic, envelope);
}

/**
 * Re-dispatch a relayed publishBatched call from another worker. The
 * detection (allSeeAll + everyoneCapable) is re-run against THIS
 * worker's local subscriber set: a worker with a different cap profile
 * or different subscription overlap may take the slow path even when
 * the originating worker took the fast path. Seqs were stamped by the
 * originator and ride along in each per-event envelope; we never
 * re-stamp and never re-relay.
 *
 * @param {Array<import('./relay.js').RelayBatchedEntry>} events
 *   The batched-lane entry contract, declared once at the sender boundary
 *   (relay.js) and asserted below. Each event also carries the sending worker's
 *   identity and that worker's per-topic relay ordinal + stream birth: the
 *   batch is one frame but N logical publishes, so losing it is a hole in each
 *   topic's stream (see relayPublish).
 * @param {boolean} [compress] - Batch-level compress intent from the originating
 *   worker; re-gated by this worker's WS_COMPRESSION_ON. Absent -> uncompressed.
 */
export function relayPublishBatched(events, compress) {
	if (!Array.isArray(events) || events.length === 0) return;
	if (typeof events[0].topic !== 'string') {
		assert(false, 'relay.batched-topic-type', {
			first: typeof events[0].topic
		});
	}
	if (typeof events[0].env !== 'string') {
		assert(false, 'relay.batched-env-type', {
			first: typeof events[0].env
		});
	}

	// Advance this worker's highest observed seq per topic from the carried
	// metadata, ungated by the fast/slow fan-out decision below and by whether
	// this worker has a local subscriber, so every worker that receives the
	// batch converges. recordSeen ignores a non-number seq ({seq:false} events).
	// The batch arrived as ONE frame but carries a publish per event, so each
	// event also advances its own topic's per-origin stream.
	for (let i = 0; i < events.length; i++) {
		recordSeen(maxSeenSeq, events[i].topic, events[i].seq, seqBound);
		if (streamTracking.enabled) {
			recordOriginStream(originStreams, events[i].topic, events[i].origin, events[i].ord, events[i].birth,
				relayAttach.at, processMonotonicNow, signalRelayStreamReset, events[i].generation);
		}
	}

	/** @type {any[]} */
	const local = events.map(({ topic, env }) => ({ topic, env, compress: compress === true }));
	const observed = deliveryObserver.armed;
	const operation = deliveryAuthorization.begin();
	try {
		if (observed) batchDelivery.ask(local);
		if (resumeBuffers.size > 0) {
			for (let i = 0; i < local.length; i++) {
				if (local[i].settlement === false) continue;
				const { topic, env, seq, epoch } = events[i];
				const ep = typeof seq === 'number' && isReplayGenerationEpoch(epoch) ? epoch : null;
				captureResumeFrame(topic, seq, env, WS_COMPRESSION_ON && compress === true, ep);
			}
		}
		batchDelivery.publish(local);
	} finally {
		if (observed) batchDelivery.settle(local);
		deliveryAuthorization.finish(operation);
	}
	if (relayWatch.active) for (const { topic, env } of events) relayWatch.received(topic, env);
}

/**
 * Re-coalesce a sibling worker's `platform.relayCoalesced` value onto this
 * worker's own subscribers of `topic`: one `sendCoalesced` per subscriber under
 * the key `topic + '\0' + key`, the key the origin's local fan-out used, so a
 * newer value for the same key replaces an older one still queued behind
 * backpressure here exactly as it does there. Unsequenced: no seq is recorded
 * and no stream ordinal is checked. The value is parsed once per frame and only
 * when this worker has a subscriber for the topic.
 * @param {string} topic
 * @param {string} event
 * @param {string} key  the origin's coalesce key, '' when it passed none
 * @param {string} json  the value, serialized once by the origin
 */
export function relayPublishCoalesced(topic, event, key, json) {
	// Hard tier, as relayPublish: a malformed frame from a sibling means the
	// relay's own serialization is broken, not that one value was bad.
	fatal(typeof topic === 'string', 'relay.topic-type', { topic: typeof topic });
	fatal(typeof event === 'string' && typeof key === 'string' && typeof json === 'string', 'relay.coalesced-frame-type', {
		event: typeof event, key: typeof key, json: typeof json
	});
	if (topicSubscribers.count(topic) !== 0) {
		const data = JSON.parse(json);
		if (workerRelay.receivers.size > 0 && receiveRelayed(topic, key, event, data, null, platform)) {
			if (relayWatch.active) relayWatch.received(topic, json, event);
			return;
		}
		const fullKey = topic + '\0' + key;
		const settlement = deliveryObserver.ask(topic, event, data, topicSubscribers.count(topic));
		let reached = false;
		const fanout = deliveryAuthorization.begin();
		try {
			if (settlement !== false) platform.forEachSubscriber(topic, (ws) => {
				platform.sendCoalesced(ws, { key: fullKey, topic, event, data });
				reached = true;
			});
		} finally {
			deliveryObserver.settle(topic, settlement, reached);
			deliveryAuthorization.finish(fanout);
		}
	}
	if (relayWatch.active) relayWatch.received(topic, json, event);
}

export { RELAY_RESYNC_CAP };

/** Invalidate forgotten continuity without claiming proven loss.
 * @param {string} topic @param {boolean} [previouslySequenced]
 */
export function signalRelayStreamReset(topic, previouslySequenced = false) {
	if (topic.charCodeAt(0) === 95 && topic.charCodeAt(1) === 95) return;
	if (!previouslySequenced && !maxSeenSeq.has(topic) && !hasRetiredRelaySequence(topic)) return;
	// Idle topics need no connection walk, but an old offset must still fail.
	if (topicSubscribers.count(topic) === 0) { mintTopicEpoch(topic); return; }
	signalRelayGaps([{ topic, count: 0, previouslySequenced }], true);
}


/**
 * Tell the affected subscribers that this worker lost relayed frames.
 *
 * The detector proves the loss (state.js `takeConfirmedGaps`) and the drain
 * reports it to the operator; the clients whose state the loss made wrong
 * hold a resume watermark that has already stepped past the hole, so even a
 * reconnect gap-fills from AFTER the frames they never held. The marker is
 * the only thing that can heal that: it tells exactly the clients that
 * subscribe an affected topic to drop the poisoned offset and re-snapshot.
 *
 * Scope, deliberately narrow:
 * - Only topics with a live sequence lane (`maxSeenSeq` entry). The marker's
 *   instruction is "stop trusting your offset", which is meaningless for a
 *   `{seq: false}` topic - those carry their documented exposure by choice,
 *   and each reserved plugin lane owns its own reconvergence (roster
 *   heartbeat, absolute cursor frames).
 * - Only reserved-namespace-free topics: a `__` lane's consumer is a plugin,
 *   not an application listener, and cannot act on the marker.
 * - Only connections that advertised `relay.resync:1` (see above).
 *
 * The walk runs once per confirmed-gap drain - a rare, already-off-hot-path
 * event - and touches each live connection once however many topics gapped.
 * Delivery mirrors the resume flush's escalation (resume-buffer.js): an
 * enqueued-behind-backpressure send (result 0) delivers in order and counts,
 * a drop past maxBackpressure (result 2) means the one frame that could tell
 * this client its state is wrong did not reach it - and staying connected is
 * the one outcome that leaves it silently wrong forever, so the connection is
 * closed 1013 and the disruption surfaces at the application instead of
 * nothing surfacing anywhere.
 *
 * The marker carries a `j` de-herd window sized to the topic's local
 * subscriber count (1 ms per subscriber, capped at 2 s): one gap tells a
 * whole room to re-snapshot, and the window is what keeps that from being a
 * stampede on a worker that is already behind.
 *
 * The marker alone cannot reach everyone the loss poisoned: a subscriber can
 * take the stepping sequences and disconnect inside the confirmation grace,
 * and a plain client never receives markers at all - both then re-present the
 * poisoned offset on a later resume. So each in-scope gapped topic ALSO gets
 * a freshly minted epoch: an offset presented with its pre-loss epoch now
 * fails the ordinary epoch compare and cold-rehydrates instead of gap-filling
 * past the hole, using machinery every client already implements. The mint is
 * WORKER-LOCAL on purpose: every worker's generation is its own random latch,
 * so a pre-loss offset can only ever gap-fill on the worker whose ack minted
 * its epoch - a resume landing on any sibling already answers mismatch -
 * and re-minting here closes exactly the one lane still open. (A client that
 * resumes without presenting epochs is treated as a match by contract; the
 * bundled client always presents them.)
 *
 * @param {{ topic: string, origin?: number, from?: number, to?: number, count: number, previouslySequenced?: boolean }[]} gaps
 *   One drain's confirmed gaps, exactly as `takeConfirmedGaps` returned them.
 * @param {boolean} [rehydrate] send an uncertainty reset instead of a proven-gap marker
 * @returns {Map<string, { signalled: number, closed: number, epoch: number }>}
 *   per-topic outcome, keyed by the gapped topic, for the drain's
 *   diagnostics: marker delivery counts plus the topic's minted epoch.
 *   Topics outside the scope above are absent.
 */
export function signalRelayGaps(gaps, rehydrate = false) {
	/** @type {Map<string, { lost: number, marker: string, signalled: number, closed: number, epoch: number }>} */
	const byTopic = new Map();
	for (const gap of gaps) {
		if (gap.topic.charCodeAt(0) === 95 && gap.topic.charCodeAt(1) === 95) continue;
		if (!gap.previouslySequenced && !maxSeenSeq.has(gap.topic) && !hasRetiredRelaySequence(gap.topic)) continue;
		const entry = byTopic.get(gap.topic);
		if (entry === undefined) byTopic.set(gap.topic, { lost: gap.count, marker: '', signalled: 0, closed: 0, epoch: 0 });
		else entry.lost += gap.count;
	}
	if (byTopic.size === 0) return byTopic;
	for (const [topic, entry] of byTopic) {
		const jitterMs = Math.min(2000, topicSubscribers.count(topic));
		entry.marker =
			'{"topic":' + JSON.stringify('__replay:' + topic) +
			(rehydrate ? ',"event":"rehydrate","data":{}' : ',"event":"gap","data":{"lost":' + entry.lost + '}') +
			(jitterMs > 0 ? ',"j":' + jitterMs : '') + '}';
		// The durable half: mint the topic's new generation and install it on
		// THIS worker - the only worker whose current answer a pre-loss offset
		// can still match. The mint precedes the walk so a subscriber
		// signalled below and one that resumes a moment later read one
		// consistent epoch distinct from the one it replaced.
		entry.epoch = mintTopicEpoch(topic);
	}
	const walk = wsConnections.walk();
	for (let record = walk.next(); record !== null; record = walk.next()) {
		const { ws } = record;
		if (isClosePending(ws)) continue;
		let ud = record.userData;
		if (!ud) try { ud = ws.getUserData(); } catch { continue; }
		if (!ud) continue;
		const caps = ud[WS_CAPS];
		if (caps === undefined || !caps.has(RELAY_RESYNC_CAP)) continue;
		const subs = ud[WS_SUBSCRIPTIONS];
		let gone = false;
		for (const [topic, entry] of byTopic) {
			if (gone || !receivesTopic(subs, topic)) continue;
			let result;
			// Payload-free adapter marker: the control lane, ordered behind held frames.
			try { result = deliveryAuthorization.control(ws, entry.marker); }
			catch { counters.closedWsAborts++; gone = true; continue; }
			if (result === 2) {
				try { deliveryAuthorization.endForRecovery(ws, 'Resync required'); entry.closed++; }
				catch { counters.closedWsAborts++; }
				gone = true;
				continue;
			}
			bumpOutUserData(ud, entry.marker);
			entry.signalled++;
		}
	}
	/** @type {Map<string, { signalled: number, closed: number, epoch: number }>} */
	const outcomes = new Map();
	for (const [topic, entry] of byTopic) outcomes.set(topic, { signalled: entry.signalled, closed: entry.closed, epoch: entry.epoch });
	return outcomes;
}
