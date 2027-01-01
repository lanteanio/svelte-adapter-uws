import { monotonicNow, setTimer, clearTimer } from '../runtime.js';
import { emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { createRelayCodecReporter } from './relay-codec-report.js';

const none = () => 0;

/**
 * Says in the log why clients get a 503 for a WebSocket connection: the first
 * refusal of a reason at once, the others of that minute in one more line with
 * their number. A flood of refusals costs two lines a minute for each reason.
 * Nothing about the client is in them.
 * @param {number} threadId
 * @returns {((reason: string) => void) & { dispose: () => void }}
 */
export function createRefusedUpgradeReport(threadId) {
	const report = createRelayCodecReporter({
		monotonicNow,
		setTimer,
		clearTimer,
		emit({ failure: reason, repeated }) {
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
	});
	function reportRefusedUpgrade(reason) {
		report('', reason, '', none);
	}
	reportRefusedUpgrade.dispose = report.dispose;
	return reportRefusedUpgrade;
}
