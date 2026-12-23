import { onTestFinished } from 'vitest';

/** Collect what the client throws from a microtask, for the rest of the test. */
export function lateErrors() {
	const errors = [];
	const queue = globalThis.queueMicrotask;
	globalThis.queueMicrotask = (fn) => queue(() => {
		try { fn(); } catch (error) { errors.push(error); }
	});
	onTestFinished(() => { globalThis.queueMicrotask = queue; });
	return errors;
}
