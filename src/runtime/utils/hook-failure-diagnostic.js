import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../error-registry.js';
import { monotonicNow } from '../runtime.js';

const INIT_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.WS_INIT_HOOK_THREW);
const SHUTDOWN_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.WS_SHUTDOWN_HOOK_THREW);
const DEFERRED_UPGRADE = adapterErrorDefinition(ADAPTER_ERROR_IDS.UPGRADE_DEFERRED);

const POSTURE_OBSERVER = adapterErrorDefinition(ADAPTER_ERROR_IDS.POSTURE_OBSERVER);
const WAITING_ROOM_FALLBACK = adapterErrorDefinition(ADAPTER_ERROR_IDS.WAITING_ROOM_FALLBACK);
const SUBSCRIBE_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.SUBSCRIBE_HOOK);
const SUBSCRIBE_BATCH_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.SUBSCRIBE_BATCH_HOOK);
const SUBSCRIBE_BATCH_RESULT = adapterErrorDefinition(ADAPTER_ERROR_IDS.SUBSCRIBE_BATCH_RESULT);
const RESUME_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.RESUME_HOOK);
const RESUME_HOOK_READ = adapterErrorDefinition(ADAPTER_ERROR_IDS.RESUME_HOOK_READ);
const UPGRADE_HOOK = adapterErrorDefinition(ADAPTER_ERROR_IDS.UPGRADE_HOOK);

/**
 * Report an `init` that failed after the server was told to stop. Without this
 * the failure would leave no trace, so the console shows the message as well.
 * @param {number} threadId
 * @param {unknown} error
 */
export function reportInitHookError(threadId, error) {
	try {
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: INIT_HOOK.component,
			event: INIT_HOOK.event,
			severity: INIT_HOOK.severity,
			dataClass: 'application',
			message: INIT_HOOK.problemPrefix,
			attributes: { errorId: INIT_HOOK.id, threadId, error: diagnosticError(error) }
		});
	} catch { /* reporting cannot interrupt shutdown */ }
}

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

/** @type {WeakMap<Function, number>} */
const emptyUpgradeReportedAt = new WeakMap();

/**
 * Report an upgrade hook that answered with nothing: `null`, `undefined`, `0`,
 * `NaN` or `''`, bare or as the user data of `upgradeResponse()`. The upgrade
 * was refused with 401. Any client can repeat the request behind it, so each
 * hook gets one line a minute.
 *
 * @param {Function} hook
 * @param {unknown} answer one of the empty answers; they carry no application data
 */
export function reportEmptyUpgradeAnswer(hook, answer) {
	try {
		const now = monotonicNow();
		if (now - (emptyUpgradeReportedAt.get(hook) ?? -Infinity) < 60_000) return;
		emptyUpgradeReportedAt.set(hook, now);
		const kind = answer === null ? 'null'
			: answer === undefined ? 'undefined'
			: answer === '' ? 'an empty string'
			: 'the number ' + answer;
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: UPGRADE_HOOK.component,
			event: UPGRADE_HOOK.event,
			severity: UPGRADE_HOOK.severity,
			dataClass: 'operational',
			message: UPGRADE_HOOK.problemPrefix + ' It returned ' + kind + ', which names no user, so the connection was refused with 401. '
				+ 'Return an object to accept, {} for a visitor without user data, and false to refuse.',
			attributes: { errorId: UPGRADE_HOOK.id }
		});
	} catch { /* reporting cannot interrupt the refusal */ }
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
