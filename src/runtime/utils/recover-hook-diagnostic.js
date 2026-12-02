import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../error-registry.js';

const RECOVER_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.RECOVER_HOOK);

/** @param {unknown} error */
export function reportRecoverHookError(error) {
	try {
		return emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: RECOVER_HOOK.component,
			event: RECOVER_HOOK.event,
			severity: RECOVER_HOOK.severity,
			dataClass: 'application',
			message: RECOVER_HOOK.problemPrefix,
			attributes: { errorId: RECOVER_HOOK.id, error: diagnosticError(error) }
		});
	} catch {
		return false;
	}
}
