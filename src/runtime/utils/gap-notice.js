import { RELAY_RESYNC_CAP } from './skipped-events.js';
import { WS_CAPS } from './ws-symbols.js';

const EVENT = '"__realtime.gap"';

/**
 * Whether a JSON frame is a published gap notice (PROTOCOL.md section 4.1) and
 * not an application event of the same name, which has one of the other fields.
 * Every publish asks, so the first character of the event name decides for all others.
 * @param {string} topic @param {string} envelope
 */
export function isGapNotice(topic, envelope) {
	const at = topic.length + 20;
	if (envelope.charCodeAt(at + 1) !== 95 || !envelope.startsWith(EVENT, at)) return false;
	const frame = JSON.parse(envelope);
	return !('type' in frame || 'seq' in frame || 'epoch' in frame || 'id' in frame);
}

/**
 * A client that says what it can do and does not name these notices takes one
 * for an event of the app: a page of 0.5 shows it as the value of a store. A
 * client that never said anything gets it, it may read the notices by name.
 * @param {any} ud
 */
export function mistakesGapNotice(ud) {
	const caps = ud?.[WS_CAPS];
	return caps !== undefined && !caps.has(RELAY_RESYNC_CAP);
}
