import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../error-registry.js';

/**
 * Own the promise of an application callback nothing waits for. An unhandled
 * rejection ends the process, and with it every connection. A synchronous
 * throw is the caller's to handle, as before.
 * @param {unknown} result what the callback returned
 * @param {string | ((error: unknown) => void)} failed the callback's name for the log, or what to do instead of logging
 */
export function containRejection(result, failed) {
	if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return;
	try { if (typeof (/** @type {any} */ (result).then) !== 'function') return; } catch { return; }
	Promise.resolve(result).catch(typeof failed === 'function' ? failed : (error) => {
		const rejected = adapterErrorDefinition(ADAPTER_ERROR_IDS.CALLBACK_REJECTED);
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: rejected.component,
			event: rejected.event,
			severity: rejected.severity,
			dataClass: 'application',
			message: rejected.problemPrefix,
			attributes: { errorId: rejected.id, callback: failed, error: diagnosticError(error) }
		});
	}).catch(() => {});
}

/**
 * For a filter asked once per connection: contain every promise an async one
 * returns, report the first of a call only.
 * @param {unknown} result
 * @param {string} name
 * @param {number} earlier how many promises this call has contained before
 */
export function containFilterRejection(result, name, earlier) {
	containRejection(result, earlier > 0 ? () => {} : name);
}
