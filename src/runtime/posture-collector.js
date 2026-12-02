// The primary's bookkeeping for the cluster posture export, factored out of
// the is_primary branch of index.js so it is drivable in a unit test without
// spawning worker threads - the same division of labour as
// metrics-collector.js and worker-watchdog.js: this module decides, index.js
// does the I/O (the socket, the cadence timer).
//
// WHY THE PRIMARY OWNS THE SOCKET. The export is one filesystem path. Every
// worker evaluates the same build-time option, so with `workers` configured
// each in turn would unlink the previous owner's socket and bind its own:
// only the last to bind stays reachable, the earlier ones keep listening on
// orphaned inodes that no reader can find, and the first worker to shut down
// removes whichever socket is live at that moment. A consumer would then read
// one bind-order-chosen worker's posture and believe it was the server's,
// which is worse than reading none - a defense daemon can act on a quiet
// worker while a sibling is under siege.
//
// So under `workers` the socket is bound once, here, and each worker reports
// its own posture inward. What the consumer reads is the DEPLOYMENT.
//
// THE AGGREGATE IS THE WORST WORKER. A daemon protecting this deployment has
// to react to the thread under the most pressure; averaging would let one
// saturated worker disappear into a quiet fleet. The winning worker's reason
// and pressure numbers ride along with its level, so the line stays internally
// consistent - `reason` always explains the `posture` beside it, rather than
// being a maximum taken from somewhere else. The kernel readings (`psi`,
// `cpuThrottle`) are host-wide and identical across threads in one container
// anyway, so which worker they come from does not change them.
//
// A worker that exits is retired rather than remembered: a thread that died
// while in siege must not pin the deployment at siege for as long as the
// primary runs.

/** Worst-first, so a higher number wins the aggregate. */
const POSTURE_RANK = { normal: 0, elevated: 1, siege: 2 };

/**
 * @returns {{
 *   note(threadId: number, line: unknown): boolean,
 *   retire(threadId: number): void,
 *   reporting(): number,
 *   line(): Record<string, any> | null
 * }}
 */
export function createPostureAggregator() {
	/** @type {Map<number, Record<string, any>>} The last line each live worker reported. */
	const byWorker = new Map();

	/** The aggregate's identity - what a consumer would call a transition. */
	function shape() {
		const current = aggregate();
		// The separator is written as an escape, never as a literal byte. A raw NUL
		// in the source makes git classify this module as binary, which costs every
		// textual diff, blame and patch on it; the escape is the same delimiter at
		// runtime and cannot appear in a posture or a reason.
		return current === null ? null : current.posture + '\0' + String(current.reason);
	}

	function aggregate() {
		let best = null;
		let bestRank = -1;
		let bestThread = 0;
		for (const [thread, line] of byWorker) {
			const rank = POSTURE_RANK[line.posture] ?? 0;
			// Ties break on the lowest thread id so a fleet sitting at one level
			// reports the same numbers every tick instead of rotating between
			// workers with Map iteration order.
			if (rank > bestRank || (rank === bestRank && thread < bestThread)) {
				best = line;
				bestRank = rank;
				bestThread = thread;
			}
		}
		if (best === null) return null;
		return {
			v: 1,
			posture: best.posture,
			reason: best.reason,
			value: best.value,
			stale: best.stale === true,
			psi: best.psi ?? null,
			cpuThrottle: best.cpuThrottle ?? null,
			// How many workers this line summarizes. Without it a consumer
			// cannot tell a deployment-wide line from a single worker's, which
			// is exactly the confusion the primary-owned socket exists to end.
			workers: byWorker.size
		};
	}

	return {
		/**
		 * Record one worker's posture. Returns true when the DEPLOYMENT's
		 * posture or reason changed, which is what earns an immediate push
		 * rather than waiting out the rest of the cadence window.
		 */
		note(threadId, line) {
			// An IPC payload, so it is checked rather than trusted: a malformed
			// report must not be able to take the aggregate to a level nothing
			// is actually in.
			if (line === null || typeof line !== 'object') return false;
			const posture = /** @type {any} */ (line).posture;
			if (typeof posture !== 'string' || POSTURE_RANK[posture] === undefined) return false;
			const before = shape();
			byWorker.set(threadId, /** @type {any} */ (line));
			return shape() !== before;
		},
		/**
		 * Drop an exited worker. Returns nothing rather than a transition flag:
		 * the next cadence tick carries the corrected aggregate, and a push
		 * timed to a worker's exit would race the respawn that follows it.
		 */
		retire(threadId) {
			byWorker.delete(threadId);
		},
		reporting() {
			return byWorker.size;
		},
		/**
		 * The current deployment line, or null when no live worker has reported
		 * one. Null means the cadence stops, which is the export's documented
		 * liveness signal and is the honest answer while no worker is serving.
		 */
		line() {
			return aggregate();
		}
	};
}
