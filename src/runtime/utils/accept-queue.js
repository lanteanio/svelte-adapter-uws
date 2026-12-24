import { monotonicNow, setImmediateTimer, wallEpoch } from '../runtime.js';

/**
 * A server under so much load that it never gets a quiet moment stops listening after
 * this long, or after a quarter of the shutdown budget that is left. The rest belongs to
 * the open requests and the cleanup of the app.
 */
const TAKE_WAITING_MS = 2000;

/**
 * Take the connections the kernel holds for a listen socket. Closing the socket
 * resets them, and a proxy that has already sent a form on one must answer 502.
 *
 * A turn of the loop takes all there are and then does the work they bring, while
 * more arrive. After three turns in a row without a new one, little time passes
 * between the last look and the close.
 * @param {{ signal?: AbortSignal | null, deadline?: number | null }} [budget] the
 *   shutdown budget, as the `shutdown` hook gets it
 * @param {() => number} [accepted] how many connections were taken so far; without
 *   it every turn counts as one without a new connection
 * @returns {Promise<void>}
 */
export async function takeWaitingConnections(budget, accepted = () => 0) {
	const left = budget?.deadline == null ? Infinity : budget.deadline - wallEpoch();
	const end = monotonicNow() + Math.min(TAKE_WAITING_MS, left / 4);
	let before = accepted();
	let quiet = 0;
	do {
		await new Promise((resolve) => setImmediateTimer(resolve));
		const now = accepted();
		quiet = now === before ? quiet + 1 : 0;
		before = now;
	} while (quiet < 3 && !budget?.signal?.aborted && monotonicNow() < end);
}
