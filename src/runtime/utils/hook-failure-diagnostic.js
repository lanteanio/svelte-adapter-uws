import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../error-registry.js';

const SHUTDOWN_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.WS_SHUTDOWN_HOOK_THREW);
const DEFERRED_UPGRADE = adapterErrorDefinition(ADAPTER_ERROR_IDS.UPGRADE_DEFERRED);

const POSTURE_OBSERVER = adapterErrorDefinition(ADAPTER_ERROR_IDS.POSTURE_OBSERVER);
const WAITING_ROOM_FALLBACK = adapterErrorDefinition(ADAPTER_ERROR_IDS.WAITING_ROOM_FALLBACK);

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
