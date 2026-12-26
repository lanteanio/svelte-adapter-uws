import { RELAY_RESYNC_CAP } from './skipped-events.js';
import { WS_CAPS } from './ws-symbols.js';

export const GAP_EVENT = '__realtime.gap';

/**
 * Whether a JSON frame is a published gap notice (PROTOCOL.md section 4.1) and
 * not an application event of the same name, which has one of the other fields.
 * A publish that knows its event compares that first: a look into the frame
 * makes V8 join its parts early, which costs 7 % of a publish to one client.
 * @param {string} topic @param {string} envelope
 */
export function isGapNotice(topic, envelope) {
	if (!envelope.startsWith('"' + GAP_EVENT + '"', topic.length + 20)) return false;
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
