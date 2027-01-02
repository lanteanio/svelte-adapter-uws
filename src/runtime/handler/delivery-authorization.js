/* global WS_OPTIONS */
import { createDeliveryAuthorization } from '../utils/delivery-authorization.js';
import { shouldCompressFrame } from '../utils/ws-compress.js';
import { recordBackpressureDrop } from '../utils/backpressure.js';
import { capCounts, counters, topicSubscribers } from './state.js';
import { openUserData, transportOf } from '../utils/socket-receiver.js';
import { turnLoad } from '../utils/socket-record.js';
import { createSkippedEvents } from '../utils/skipped-events.js';
import { BATCH, HOIST, PLAIN, createTurnPublishes } from '../utils/turn-publishes.js';
import { WS_CAPS } from '../utils/ws-symbols.js';
import { BATCH_HOIST_CAP } from '../wire.js';

// The worker's one delivery boundary. Its pending-byte bound defaults to the
// transport's own (maxBackpressure) and, like that bound, closes the connection
// on overflow when closeOnBackpressureLimit asks for it. A frame it drops past
// the bound is counted in the same pressure window as a transport drop.
const wsOptions = typeof WS_OPTIONS === 'undefined' ? null : WS_OPTIONS;

export const turnPublishes = createTurnPublishes({
	index: topicSubscribers,
	load: turnLoad,
	reads(ws) {
		const caps = ws[WS_CAPS];
		return !caps?.has('batch') ? PLAIN : caps.has(BATCH_HOIST_CAP) ? HOIST : BATCH;
	},
	batching: () => capCounts.count('batch') > 0,
	maxBackpressure: wsOptions?.maxBackpressure
});

export const deliveryAuthorization = createDeliveryAuthorization({
	maxPendingBytes: wsOptions?.maxBackpressure,
	closeOnOverflow: wsOptions?.closeOnBackpressureLimit === true,
	onDrop(ws, bytes) {
		recordBackpressureDrop(counters, { byteLength: bytes });
		skippedEvents.lost(ws, openUserData(ws));
	}
});

export const skippedEvents = createSkippedEvents((ws, frame) => deliveryAuthorization.control(ws, frame));

// Remember the transport method before the first socket reaches an app hook.
// Instrumentation can replace it on the prototype as well as on one socket.
let transportSend;
export function captureTransportSend(ws) {
	if (transportSend) return;
	const prototype = transportOf(ws);
	if (prototype) transportSend = Object.getOwnPropertyDescriptor(prototype, 'send')?.value;
}

// A cork groups writes on one native socket. Do not enter one around user
// codecs, delivery decisions or replaced transports, which can retain work or
// reenter the platform. Single-frame sends to different sockets cannot share it.
export function canCorkPreparedBatch(ws) {
	return transportSend !== undefined
		&& !Object.hasOwn(ws, 'send') && ws.send === transportSend
		&& !deliveryAuthorization.armed
		&& typeof ws.cork === 'function';
}

// Only the original synchronous transport call can consume a borrowed frame.
// Even reading the current method can invoke a getter that installs a policy.
export function sendBorrowedFrame(ws, frame, compress, topic) {
	const send = ws.send;
	const shouldCompress = shouldCompressFrame(compress, frame, true);
	if (deliveryAuthorization.armed) return deliveryAuthorization.send(ws, frame.slice(), true, shouldCompress, topic);
	deliveryAuthorization.checkSize(frame, topic);
	if (send === transportSend) return send.call(ws, frame, true, shouldCompress);
	return Reflect.apply(send, ws, [frame.slice(), true, shouldCompress]);
}
