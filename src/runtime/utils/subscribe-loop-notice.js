import { emitOperationalEvent } from '../diagnostic.js';

// Once per worker. The dev plugin can load this module more than once, so the
// mark lives on globalThis.
const NOTICED = Symbol.for('adapter-uws.subscribe-loop-noticed');

/**
 * Say once why a connection uses up its checks. A subscribe hook that asks the
 * platform about the topic it is deciding runs itself, one run inside the other or, when it does not wait for
 * the answer, one after the other, until the limit ends it.
 */
export function noticeSubscribeLoop() {
	const globals = /** @type {any} */ (globalThis);
	if (globals[NOTICED]) return;
	globals[NOTICED] = true;
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.subscription',
		event: 'runtime.subscription.hook-loop',
		severity: 'warn',
		dataClass: 'operational',
		message: 'A connection has 4096 subscribe checks waiting for their hook, or started 16384 without a pause, so further ones are refused with RATE_LIMITED until none waits. A subscribe or subscribeBatch hook that calls platform.subscribe or platform.checkSubscribe for the topic it is deciding runs itself again. Return the decision from the hook instead.',
		attributes: {}
	});
}
