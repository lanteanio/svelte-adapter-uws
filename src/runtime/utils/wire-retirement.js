import { MAX_ANNOUNCED_WIRE_IDS, wireIdBatchFrame, wireIdRetireFrame, wireIdAnnounce } from '../wire.js';
import { isClosePending } from './close-frame.js';

// Ids the server has forgotten while the client may still hold them, because
// the frame retiring them was refused or dropped. They wait for the next drain
// or announcement. An announcement always carries them, so a client can only
// learn a new id together with the retirements it still owes.
/** @type {WeakMap<any, { ids: number[], refusedAt: number }>} */
const pendingRetirements = new WeakMap();

function bufferedAmount(ws) {
	try { return typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0; }
	catch { return 0; }
}

function rememberRetirements(ws, ids) {
	if (!ids?.length || isClosePending(ws)) return;
	const waiting = pendingRetirements.get(ws);
	if (!waiting) {
		pendingRetirements.set(ws, { ids: ids.slice(), refusedAt: bufferedAmount(ws) });
		return;
	}
	for (const id of ids) waiting.ids.push(id);
	waiting.refusedAt = bufferedAmount(ws);
}

/**
 * Whether this connection owes the client so many retirements that it gets no
 * further binary ids until they are delivered.
 * @param {any} ws
 */
export function retirementsFull(ws) {
	const waiting = pendingRetirements.get(ws);
	return waiting !== undefined && waiting.ids.length >= MAX_ANNOUNCED_WIRE_IDS;
}

/**
 * @param {any} ws
 * @param {number[] | null} ids
 * @param {(ws: any, payload: string, receipt?: { immediate?: boolean, onDrop?: () => void }) => 0 | 1 | 2} sendControl
 * @param {Array<[string, number]>} [pairs]
 */
export function sendWireRetirement(ws, ids, sendControl, pairs) {
	const waiting = pendingRetirements.get(ws);
	if (waiting !== undefined && waiting.refusedAt > 0 && bufferedAmount(ws) >= waiting.refusedAt) {
		// The socket holds at least what made it refuse, so it would refuse
		// again and charge the connection's control budget for the attempt.
		if (!pairs && ids?.length) for (const id of ids) waiting.ids.push(id);
		return 1;
	}
	const pending = waiting?.ids;
	const retiring = pending ? (ids?.length ? pending.concat(ids) : pending) : ids;
	if (!retiring?.length) {
		if (!pairs) return 0;
		return sendControl(ws, pairs.length === 1
			? wireIdAnnounce(pairs[0][0], pairs[0][1])
			: wireIdBatchFrame(pairs), { immediate: true });
	}
	const payload = pairs ? wireIdBatchFrame(pairs, retiring) : wireIdRetireFrame(retiring);
	if (pending) pendingRetirements.delete(ws);
	let accepted = false;
	let dropped = false;
	function onDrop() {
		if (dropped) return;
		dropped = true;
		if (accepted) rememberRetirements(ws, retiring);
	}
	const status = sendControl(ws, payload, { onDrop, immediate: !!pairs });
	accepted = status === 0;
	if (status === 1) rememberRetirements(ws, pairs ? pending : retiring);
	else if (accepted && dropped) rememberRetirements(ws, retiring);
	return status;
}

/**
 * Send what an earlier refusal left waiting, when the socket has room again.
 * @param {any} ws
 * @param {(ws: any, payload: string, receipt?: any) => 0 | 1 | 2} sendControl
 */
export function flushWireRetirements(ws, sendControl) {
	if (pendingRetirements.has(ws)) sendWireRetirement(ws, null, sendControl);
}
