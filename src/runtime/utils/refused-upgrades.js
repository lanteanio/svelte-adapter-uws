import { setTimer } from '../runtime.js';
import { emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';

/** After the first refusal of a reason the others are only counted for this long. */
const INTERVAL_MS = 60_000;

/**
 * Says in the log why clients get a 503 for a WebSocket connection: the first
 * refusal of a reason at once, the others of that minute in one more line with
 * their number. A flood of refusals costs two lines a minute for each reason,
 * and a full server raises one number for each of them. Nothing about the
 * client is in the lines.
 * @param {number} threadId
 */
export function createRefusedUpgradeReport(threadId) {
	/** @param {string} reason */
	function counter(reason) {
		// The refusals after the first one, -1 when this minute had none.
		let others = -1;
		/** @param {number} repeated */
		function write(repeated) {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.websocket-upgrade',
				event: 'runtime.websocket-upgrade.capacity',
				severity: 'warn',
				dataClass: 'operational',
				message: 'New WebSocket connections are refused with 503.',
				attributes: { errorId: ADAPTER_ERROR_IDS.UPGRADE_CAPACITY, reason, repeated, threadId }
			});
		}
		function close() {
			const repeated = others;
			others = -1;
			if (repeated > 0) write(repeated);
		}
		function open() {
			write(0);
			setTimer(close, INTERVAL_MS).unref?.();
		}
		return () => { if (++others === 0) open(); };
	}
	return {
		connection_capacity: counter('connection_capacity'),
		over_capacity: counter('over_capacity'),
		deferred_overflow: counter('deferred_overflow'),
		cursor_lane: counter('cursor_lane'),
		siege: counter('siege'),
		shutdown: counter('shutdown')
	};
}
