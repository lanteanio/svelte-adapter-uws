import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../error-registry.js';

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
			dataClass: 'pseudonymous',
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
			dataClass: 'pseudonymous',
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
			dataClass: 'pseudonymous',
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
			dataClass: 'pseudonymous',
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
			dataClass: 'pseudonymous',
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
			dataClass: 'pseudonymous',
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
			dataClass: 'pseudonymous',
			message: SUBSCRIBE_BATCH_RESULT.problemPrefix,
			attributes: { errorId: SUBSCRIBE_BATCH_RESULT.id, error: diagnosticError(error) }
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
			dataClass: 'pseudonymous',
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
			dataClass: 'pseudonymous',
			message: RESUME_HOOK_READ.problemPrefix,
			attributes: { errorId: RESUME_HOOK_READ.id, topic: topicMeta, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt resume watermark fallback */ }
}
