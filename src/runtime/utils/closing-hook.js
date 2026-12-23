import { monotonicNow, setImmediateTimer } from '../runtime.js';
import { ADAPTER_ERROR_IDS, adapterConsoleLine } from '../error-registry.js';
import { reportShutdownHookError } from './hook-failure-diagnostic.js';
import { closeHooksSettled } from './hook-boundary.js';

/**
 * Resolve when `signal` aborts, never otherwise. The shutdown budget is one
 * AbortSignal shared by every phase, and a phase bounds itself by racing this
 * against its own work rather than arming a timer of its own: per-phase timers
 * would make the real bound the SUM of the phases, not the budget.
 * A missing signal means the caller set no budget, so nothing ever aborts.
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<void>}
 */
export function whenAborted(signal) {
	if (!signal) return new Promise(() => {});
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		signal.addEventListener('abort', () => resolve(), { once: true });
	});
}

/**
 * Wait for application work until the shutdown budget is spent, and say so then.
 * The work goes on - user code cannot be interrupted - but nothing waits for it
 * any more.
 * @param {Promise<any>} work - never rejects
 * @param {AbortSignal | null} signal
 * @param {string} where - names the step in the line, empty for `shutdown`
 */
async function waitWithinBudget(work, signal, where) {
	const started = monotonicNow();
	// One turn of the loop, so that work which starts after the budget was spent
	// and is done at once does not count as unsettled.
	const spent = whenAborted(signal).then(() => new Promise((resolve) => setImmediateTimer(() => resolve(false))));
	if (await Promise.race([work.then(() => true), spent])) return;
	console.error(adapterConsoleLine(
		ADAPTER_ERROR_IDS.WS_SHUTDOWN_HOOK_UNSETTLED,
		`${(monotonicNow() - started).toFixed(0)}ms${where} and the shutdown budget is spent; ` +
		'closing anyway - whatever the hook was flushing did NOT finish.'
	));
}

/**
 * Run the app's `shutdown` or `dispose` hook, if it has one, and wait until it
 * settles or the budget is spent. `dispose` starts once the promises of the
 * `close` hooks have settled too. Never throws: a server cannot refuse to stop.
 * @param {Record<string, any>} handlers
 * @param {'shutdown' | 'dispose'} name
 * @param {{ signal: AbortSignal | null, [key: string]: any }} context - its
 *   `signal` is how a hook can give up cleanly
 */
export async function runClosingHook(handlers, name, context) {
	if (typeof handlers[name] !== 'function') return;
	if (name === 'dispose') await waitWithinBudget(closeHooksSettled(handlers), context.signal, ' in a `close` hook');
	// The failure handler is attached before the wait: once that is over, a late
	// rejection would surface as an unhandled one in the middle of the exit.
	const hook = (async () => handlers[name](context))().catch(reportShutdownHookError);
	await waitWithinBudget(hook, context.signal, name === 'dispose' ? ' in `dispose`' : '');
}
