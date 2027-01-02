// The one way a server-generated frame reaches a client OUTSIDE a publish.
//
// Everything sent here shares a property that ordinary fan-out does not have:
// the client asked for it. A subscribe buys an ack, a bad frame buys a refusal,
// an oversized batch buys a denial per topic past the cap. That makes the whole
// channel an AMPLIFIER - a few inbound bytes name a topic and are answered with
// a whole frame - so it is bounded per connection, in bytes over time, and a
// connection that blows the bound is cut rather than served.
//
// MEASURED, on this runtime: one 8,121-byte `subscribe-batch` carrying 1,344
// two-to-four-character topic names from the test loop is answered with 1,344
// frames and 97,484 bytes, twelve
// times what it cost to ask. Another measured shape fills the 256-topic cap
// and pads the rest with empty strings, each answered with an overflow denial:
// with ref 1, 8,191 bytes in yields 2,496 frames and 177,042 payload bytes out
// (21.6x). A 128-character ASCII ref yields 2,453 frames and 490,383 payload
// bytes for the same inbound size (59.9x). These are examples, not upper bounds:
// every reply echoes the ref. Counts exclude welcome and transport framing.
//
// WHY THE EXISTING DEFENCES MISS IT. The control-frame limit (wire.js,
// 8 KiB) bounds one frame, which bounds the frame COUNT per inbound frame but
// not the rate. Inbound message admission would bound the rate, but every one
// of its limits is zero-by-default, so out of the box there is none. The
// publish-egress ceilings bound application publishes and never see an ack.
// And `maxBackpressure` bounds the queue in MEMORY, which is why this is a CPU
// and bandwidth problem rather than an out-of-memory one.
//
// WHY NOT SHED INSTEAD OF CUT. An ack the client never receives is a
// subscription it believes did not take - the exact failure the loud per-topic
// denial exists to prevent. Dropping acks silently would trade an amplifier for
// a correctness bug, so a connection over its budget is told and closed.

import { counters } from './state.js';
import { deliveryAuthorization, canCorkPreparedBatch } from './delivery-authorization.js';
import { monotonicNow } from '../runtime.js';
import { createByteBudget, controlFrameBytes, MAX_CONTROL_EGRESS_BYTES, CONTROL_EGRESS_WINDOW_MS, CONTROL_FLOOD_CLOSE_CODE } from '../utils/byte-budget.js';
import { WS_CONTROL_BUDGET, WS_PLATFORM } from '../utils/ws-symbols.js';
import { isClosePending } from '../utils/close-frame.js';
import { openUserData } from '../utils/socket-receiver.js';
import { bumpOutUserData } from './pressure-metrics.js';
import { emitOperationalEvent } from '../diagnostic.js';

/**
 * Charge control-frame bytes against an already-fetched userData object.
 * @param {any} userData
 * @param {number} bytes
 * @returns {boolean} false when this connection has exhausted its window
 */
function chargeControlEgressUserData(userData, bytes) {
	let budget = userData[WS_CONTROL_BUDGET];
	// A null slot is the cut signal, not an empty one: this connection has
	// already blown its budget and been told so. Refusing here rather than
	// building a fresh budget is what stops the window from resetting under a
	// connection that is on its way out.
	if (budget === null) return false;
	if (budget === undefined) {
		budget = createByteBudget(MAX_CONTROL_EGRESS_BYTES, CONTROL_EGRESS_WINDOW_MS, monotonicNow);
		userData[WS_CONTROL_BUDGET] = budget;
	}
	return budget(bytes);
}

/**
 * Charge control-frame bytes to a connection's budget.
 *
 * The window arithmetic is pure (utils/byte-budget.js); this owns only the
 * per-connection slot, which is declared at open with every other slot.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {number} bytes
 * @returns {boolean} false when this connection has exhausted its window
 */
export function chargeControlEgress(ws, bytes) {
	let userData;
	try { userData = ws.getUserData(); }
	catch {
		// No connection left to charge; the caller's own send fails anyway.
		return true;
	}
	return chargeControlEgressUserData(userData, bytes);
}

/** The control frame reached the socket - written, or queued behind backpressure. */
export const CONTROL_DELIVERED = 0;

/** The socket refused it past its backpressure limit; the connection is still open. */
export const CONTROL_REFUSED = 1;

/** There is no connection left to answer, or it was just cut. Nothing more may be sent on it. */
export const CONTROL_GONE = 2;

/**
 * Send a control frame against this connection's budget.
 *
 * Control frames are never compressed: they are short, and deflating them costs
 * more than it saves.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string | Uint8Array} payload
 * @param {any} [receipt]
 * @param {boolean} [binary]
 * @returns {0 | 1 | 2} CONTROL_DELIVERED, CONTROL_REFUSED or CONTROL_GONE
 */
export function sendControl(ws, payload, receipt = null, binary = false) {
	if (isClosePending(ws)) return CONTROL_GONE;
	let userData = null;
	try { userData = openUserData(ws) ?? ws.getUserData(); }
	catch {
		// No connection left to charge; the caller's own send fails anyway.
	}
	const frameBytes = binary ? /** @type {Uint8Array} */ (payload).byteLength : controlFrameBytes(/** @type {string} */ (payload));
	if (userData !== null && !chargeControlEgressUserData(userData, frameBytes)) {
		refuseControlFlood(ws, userData);
		return CONTROL_GONE;
	}
	let result;
	try { result = deliveryAuthorization.control(ws, payload, false, receipt, binary); }
	catch {
		counters.closedWsAborts++;
		return CONTROL_GONE;
	}
	// Only bytes that reached the wire are counted out, matching platform.send:
	// a frame refused past the backpressure limit never went anywhere.
	if (result === 2) return CONTROL_REFUSED;
	if (userData !== null) bumpOutUserData(userData, payload);
	return CONTROL_DELIVERED;
}

/**
 * Send a pre-serialized batch of text control frames, charging control-egress
 * budgets and handling flood cutoff strictly outside `ws.cork()` while grouping
 * the pure transport writes into one cork callback when safe.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {string[]} payloads
 * @returns {0 | 1 | 2} CONTROL_DELIVERED, CONTROL_REFUSED or CONTROL_GONE
 */
export function sendControlBatch(ws, payloads) {
	if (payloads.length === 0) return CONTROL_DELIVERED;
	if (payloads.length === 1 || !canCorkPreparedBatch(ws)) {
		let status = CONTROL_DELIVERED;
		for (let i = 0; i < payloads.length; i++) {
			const s = sendControl(ws, payloads[i]);
			if (s === CONTROL_GONE) return CONTROL_GONE;
			status = s;
		}
		return status;
	}
	if (isClosePending(ws)) return CONTROL_GONE;
	let userData = null;
	try { userData = openUserData(ws) ?? ws.getUserData(); }
	catch {
		// No connection left to charge; the send below fails and increments closedWsAborts.
	}
	let admitted = 0;
	let flooded = false;
	for (let i = 0; i < payloads.length; i++) {
		const frameBytes = controlFrameBytes(payloads[i]);
		if (userData !== null && !chargeControlEgressUserData(userData, frameBytes)) {
			flooded = true;
			break;
		}
		admitted++;
	}
	let status = CONTROL_DELIVERED;
	let gone = false;
	const writeAdmitted = () => {
		for (let i = 0; i < admitted; i++) {
			const payload = payloads[i];
			let result;
			try { result = deliveryAuthorization.control(ws, payload, false, null, false); }
			catch {
				counters.closedWsAborts++;
				gone = true;
				status = CONTROL_GONE;
				return;
			}
			if (result === 2) {
				status = CONTROL_REFUSED;
			} else {
				if (userData !== null) bumpOutUserData(userData, payload);
				status = CONTROL_DELIVERED;
			}
		}
	};
	if (admitted > 1) {
		try { ws.cork(writeAdmitted); }
		catch {
			counters.closedWsAborts++;
			return CONTROL_GONE;
		}
	} else if (admitted === 1) {
		writeAdmitted();
	}
	if (flooded && !gone) {
		refuseControlFlood(ws, userData);
		return CONTROL_GONE;
	}
	return status;
}

/**
 * Cut a connection that has blown its control-frame budget.
 *
 * NOTHING IS WRITTEN TO THE WIRE except the close. The protocol is frozen at
 * revision 1, and an explanatory `error` frame would mean a new `code` value
 * and a field the documented error shape does not carry - a wire change, not an
 * additive one. It is not needed either: 4429 is already the bundled client's
 * THROTTLE class, so the client reconnects on the accelerated curve without
 * being told anything more, and the party who needs the detail is the operator,
 * who gets it on the diagnostic channel with a cause and a next action.
 *
 * Guarded, because several senders can discover the same exhausted budget
 * inside one batch and the second must not close a closing connection or report
 * a second time.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 */
function refuseControlFlood(ws, userData) {
	try {
		const ud = userData ?? ws.getUserData();
		if (ud[WS_CONTROL_BUDGET] === null) return;
		// The slot doubles as the signal: a null budget means this connection has
		// already been cut, and nothing further is charged to it.
		ud[WS_CONTROL_BUDGET] = null;
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.control-egress',
			event: 'control-egress.exhausted',
			severity: 'warn',
			dataClass: 'pseudonymous',
			message: 'A connection exhausted its control-frame egress budget and was closed.',
			// The connection's upgrade request id is what an operator joins against
			// the access log to find the client; the event is pseudonymous because
			// that id is on it, and useless without it.
			attributes: { requestId: ud[WS_PLATFORM]?.requestId ?? null, limit: MAX_CONTROL_EGRESS_BYTES, windowMs: CONTROL_EGRESS_WINDOW_MS }
		});
		ws.end(CONTROL_FLOOD_CLOSE_CODE, 'control frame budget exhausted');
	} catch {
		counters.closedWsAborts++;
	}
}
