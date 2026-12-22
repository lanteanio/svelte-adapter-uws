import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../error-registry.js';
import { monotonicNow } from '../runtime.js';

const SHUTDOWN_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.WS_SHUTDOWN_HOOK_THREW);
const DEFERRED_UPGRADE = adapterErrorDefinition(ADAPTER_ERROR_IDS.UPGRADE_DEFERRED);

const POSTURE_OBSERVER = adapterErrorDefinition(ADAPTER_ERROR_IDS.POSTURE_OBSERVER);
const WAITING_ROOM_FALLBACK = adapterErrorDefinition(ADAPTER_ERROR_IDS.WAITING_ROOM_FALLBACK);
const SUBSCRIBE_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.SUBSCRIBE_HOOK);
const SUBSCRIBE_BATCH_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.SUBSCRIBE_BATCH_HOOK);
const SUBSCRIBE_BATCH_RESULT = adapterErrorDefinition(ADAPTER_ERROR_IDS.SUBSCRIBE_BATCH_RESULT);
const RESUME_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.RESUME_HOOK);
const RESUME_HOOK_READ = adapterErrorDefinition(ADAPTER_ERROR_IDS.RESUME_HOOK_READ);

/** @param {unknown} error */
export function reportShutdownHookError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: SHUTDOWN_HOOK.component,
			event: SHUTDOWN_HOOK.event,
			severity: SHUTDOWN_HOOK.severity,
			dataClass: 'application',
			message: SHUTDOWN_HOOK.problemPrefix,
			attributes: { errorId: SHUTDOWN_HOOK.id, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt shutdown */ }
}

/** @param {unknown} error */
export function reportDeferredUpgradeError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: DEFERRED_UPGRADE.component,
			event: DEFERRED_UPGRADE.event,
			severity: DEFERRED_UPGRADE.severity,
			dataClass: 'application',
			message: DEFERRED_UPGRADE.problemPrefix,
			attributes: { errorId: DEFERRED_UPGRADE.id, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt the admission queue */ }
}

/** @param {unknown} error */
export function reportPostureObserverError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: POSTURE_OBSERVER.component,
			event: POSTURE_OBSERVER.event,
			severity: POSTURE_OBSERVER.severity,
			dataClass: 'application',
			message: POSTURE_OBSERVER.problemPrefix,
			attributes: { errorId: POSTURE_OBSERVER.id, error: diagnosticError(error) }
		});
	} catch { /* the fallback continues if reporting is unavailable */ }
}

/** @param {unknown} error */
export function reportWaitingRoomRendererError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: WAITING_ROOM_FALLBACK.component,
			event: WAITING_ROOM_FALLBACK.event,
			severity: WAITING_ROOM_FALLBACK.severity,
			dataClass: 'application',
			message: WAITING_ROOM_FALLBACK.problemPrefix,
			attributes: { errorId: WAITING_ROOM_FALLBACK.id, error: diagnosticError(error) }
		});
	} catch { /* the fallback continues if reporting is unavailable */ }
}

/** @param {unknown} error */
export function reportSubscribeHookError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: SUBSCRIBE_HOOK.component,
			event: SUBSCRIBE_HOOK.event,
			severity: SUBSCRIBE_HOOK.severity,
			dataClass: 'application',
			message: SUBSCRIBE_HOOK.problemPrefix,
			attributes: { errorId: SUBSCRIBE_HOOK.id, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt subscribe denial */ }
}

/** @param {unknown} error */
export function reportSubscribeBatchHookError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: SUBSCRIBE_BATCH_HOOK.component,
			event: SUBSCRIBE_BATCH_HOOK.event,
			severity: SUBSCRIBE_BATCH_HOOK.severity,
			dataClass: 'application',
			message: SUBSCRIBE_BATCH_HOOK.problemPrefix,
			attributes: { errorId: SUBSCRIBE_BATCH_HOOK.id, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt subscribe denial */ }
}

/** @param {unknown} error */
export function reportSubscribeBatchResultError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: SUBSCRIBE_BATCH_RESULT.component,
			event: SUBSCRIBE_BATCH_RESULT.event,
			severity: SUBSCRIBE_BATCH_RESULT.severity,
			dataClass: 'application',
			message: SUBSCRIBE_BATCH_RESULT.problemPrefix,
			attributes: { errorId: SUBSCRIBE_BATCH_RESULT.id, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt subscribe denial */ }
}

/** @type {WeakMap<Function, number>} */
const unreadableReportedAt = new WeakMap();

/**
 * Report a subscription hook whose answer is neither a refusal nor an allow.
 * Any client can repeat the request behind it, so each hook gets one line a
 * minute.
 *
 * @param {'subscribe' | 'subscribeBatch'} name
 * @param {Function} hook
 * @param {string} detail names the type of the answer, never its content or the topic
 */
export function reportUnreadableSubscribeAnswer(name, hook, detail) {
	const definition = name === 'subscribe' ? SUBSCRIBE_HOOK : SUBSCRIBE_BATCH_RESULT;
	try {
		const now = monotonicNow();
		if (now - (unreadableReportedAt.get(hook) ?? -Infinity) < 60_000) return;
		unreadableReportedAt.set(hook, now);
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: definition.component,
			event: definition.event,
			severity: definition.severity,
			dataClass: 'operational',
			message: definition.problemPrefix + ' ' + detail,
			attributes: { errorId: definition.id }
		});
	} catch { /* reporting cannot interrupt subscribe denial */ }
}

/** @param {unknown} error */
export function reportResumeHookError(error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: RESUME_HOOK.component,
			event: RESUME_HOOK.event,
			severity: RESUME_HOOK.severity,
			dataClass: 'application',
			message: RESUME_HOOK.problemPrefix,
			attributes: { errorId: RESUME_HOOK.id, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt resume settlement */ }
}

/**
 * @param {unknown} topicMeta
 * @param {unknown} error
 */
export function reportResumeHookReadError(topicMeta, error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: RESUME_HOOK_READ.component,
			event: RESUME_HOOK_READ.event,
			severity: RESUME_HOOK_READ.severity,
			dataClass: 'application',
			message: RESUME_HOOK_READ.problemPrefix,
			attributes: { errorId: RESUME_HOOK_READ.id, topic: topicMeta, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt resume watermark fallback */ }
}
