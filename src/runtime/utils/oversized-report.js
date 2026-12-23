import { monotonicNow, setTimer, clearTimer } from '../runtime.js';
import { emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { privateValueMetadata } from './observability-privacy.js';
import { createRelayCodecReporter } from './relay-codec-report.js';

/** The bundled browser client drops a larger message unread (PROTOCOL.md section 1.3). */
export const CLIENT_MESSAGE_LIMIT = 1048576;
// A third of the limit: a character takes three bytes at most, so only a longer
// text or array needs measuring.
const MEASURE_ABOVE = 349525;

const TOPIC_HEAD = /^\{"topic":("(?:[^"\\]|\\.)*")/;

/** An envelope names its topic first, so the rest of the text stays unread. */
function topicOf(payload) {
	const head = typeof payload === 'string' && TOPIC_HEAD.exec(payload.slice(0, 4096));
	return head ? JSON.parse(head[1]) : null;
}

/**
 * A size check for the frames one server hands to its clients: a frame above the
 * limit is reported, at most one a minute with a counted summary, and still sent.
 * @returns {((payload: any, topic: string | null) => void) & { dispose: () => void }}
 */
export function createOversizedCheck() {
	const report = createRelayCodecReporter({
		monotonicNow,
		setTimer,
		clearTimer,
		emit({ topic, connections: bytes, repeated }) {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.wire',
				event: 'wire.message.oversized',
				severity: 'warn',
				dataClass: 'pseudonymous',
				message: 'A message is larger than the browser client reads; it was sent, and that client drops it.',
				attributes: {
					errorId: ADAPTER_ERROR_IDS.WIRE_MESSAGE_OVERSIZED,
					topic: topic === null ? null : privateValueMetadata(topic, 'topic'),
					bytes,
					limit: CLIENT_MESSAGE_LIMIT,
					repeated
				}
			});
		}
	});
	function measure(payload, topic) {
		const bytes = Buffer.byteLength(payload);
		if (bytes > CLIENT_MESSAGE_LIMIT) report('', '', topic ?? topicOf(payload), () => bytes);
	}
	function checkSize(payload, topic) {
		if (payload.length > MEASURE_ABOVE) measure(payload, topic);
	}
	checkSize.dispose = report.dispose;
	return checkSize;
}
