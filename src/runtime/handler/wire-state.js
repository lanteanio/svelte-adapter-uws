import { WS_TOPIC_IDS, WS_WIRE_STATE } from '../utils.js';
import { gameAnnouncementReceipt } from './game-ingress.js';
import { allocWireId, retireWireId, wireIdAnnounce } from '../wire.js';
import { wsDebug } from './config.js';
import { sendControl, CONTROL_DELIVERED } from './control-egress.js';
import { demoteSharedCohorts } from './cohort.js';
import { flushWireRetirements, retirementsFull } from '../utils/wire-retirement.js';
import { detachName } from '../utils/topic.js';

/** Live count of poisoned connections per capability on this worker. @type {Map<string, number>} */
const poisonedCapCounts = new Map();

/**
 * True when at least one live connection on this worker has been poisoned for
 * `capability` (degraded to JSON until reconnect).
 * @param {string} capability
 * @returns {boolean}
 */
export function hasPoisonedWireCap(capability) {
	return (poisonedCapCounts.get(capability) || 0) > 0;
}

/**
 * Resolve (allocating on first use) the per-connection binary topic-id for a
 * topic. On a fresh assignment, announce the `name -> id` mapping to the
 * client in a `{type:'wire-id'}` control frame so an inbound `0x03` frame's
 * numeric id resolves back to the topic name. The announce rides the same
 * socket immediately before the first binary frame for the topic, so ordering
 * guarantees the client records the mapping first - no ack/frame race.
 * Per-connection and reset on reconnect (a reconnect is a new connection with
 * fresh userData).
 *
 * The announce is a control frame the client's subscribe bought, so it goes
 * out through the budgeted control sender like every other one.
 *
 * Returns -1 when the connection still waits on a full list of retirements, or
 * when the announce did not reach the socket - refused past the
 * backpressure limit, or the connection gone or just cut: the client never
 * learns the mapping. Retiring it lets another capability announce a fresh id
 * before sending binary on the same topic. Callers
 * must send the JSON envelope for the current frame and poison the capability
 * (see poisonWireState). A frame queued behind backpressure still delivers in
 * order and is success here.
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 * @param {string} topic
 * @returns {number} the topic id, or -1 when the announce was not delivered
 */
export function ensureWireId(ws, ud, topic) {
	const { id, isNew } = allocWireId(ud, WS_TOPIC_IDS, topic);
	if (!isNew) return id;
	detachName(topic);
	flushWireRetirements(ws, sendControl);
	if (retirementsFull(ws) || sendControl(ws, wireIdAnnounce(topic, id), gameAnnouncementReceipt(ud, topic, id)) !== CONTROL_DELIVERED) {
		retireWireId(ud, WS_TOPIC_IDS, topic, id);
		return -1;
	}
	return id;
}

/**
 * Resolve (allocating on first use) the per-connection state object for a
 * stateful wire codec, stored under the codec's capability in the
 * `WS_WIRE_STATE` slot. The codec's `wire.state.onAttach(ws)` factory runs once
 * per (connection, capability) - the decision it makes (e.g. which schema
 * version this connection negotiated, read from its `WS_CAPS`) is then fixed for
 * the life of the connection. A factory that throws or returns null degrades
 * that connection to JSON for the frame rather than crashing the publish.
 * Returns null for a stateless codec (no `wire.state`), on attach failure, or
 * for a poisoned capability (see poisonWireState) - a poisoned entry holds a
 * null state and is never re-attached for the life of the connection.
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 * @param {{ capability: string, state?: { onAttach: (ws: any) => any, onDetach?: (ws: any, state: any) => void } }} wire
 * @returns {any}
 */
export function ensureWireState(ws, ud, wire) {
	if (!wire.state) return null;
	let m = ud[WS_WIRE_STATE];
	if (m === null) return null;
	if (!m) {
		m = new Map();
		// A connection whose user data the application froze reads JSON. A throw
		// from here would take the publish from everybody else.
		if (!Reflect.set(ud, WS_WIRE_STATE, m)) return null;
	}
	let entry = m.get(wire.capability);
	if (entry === undefined) {
		let state = null;
		try {
			state = wire.state.onAttach(ws);
		} catch (err) {
			if (wsDebug) console.error('[ws] wire.state.onAttach threw for', wire.capability, err);
			state = null;
		}
		if (ud[WS_WIRE_STATE] !== m || m.get(wire.capability)?.poisoned === true) return null;
		entry = { state, detach: wire.state.onDetach };
		m.set(wire.capability, entry);
	}
	return entry.state;
}

/**
 * True when this connection's wire for a capability was degraded to JSON by
 * poisonWireState. Checked wherever a binary form would otherwise be chosen
 * for the capability; reads a symbol slot plus one Map entry, so the check is
 * free for connections that were never poisoned.
 * @param {any} ud - ws.getUserData()
 * @param {string} capability
 * @returns {boolean}
 */
export function wireStatePoisoned(ud, capability) {
	const m = ud[WS_WIRE_STATE];
	if (!m) return false;
	const entry = m.get(capability);
	return entry !== undefined && entry.poisoned === true;
}

/**
 * Permanently degrade this connection's wire for one capability to JSON
 * (until reconnect). uWS silently drops a frame past maxBackpressure (send
 * returns 2), and a stateful codec mutates its per-connection encoder state
 * DURING encode (interns dictionary keys, advances delta baselines) - so a
 * dropped frame leaves the client decoder desynced forever: later refs to a
 * never-announced key decode to null (the entity freezes on that connection)
 * and later delta stamps skew. JSON is the recovery tier because dictionary
 * state cannot be resynchronized in-band; the shared envelope carries full
 * keys and absolute values, so the connection stays correct, just
 * unoptimized. Reconnect restores binary: a reconnect is a new connection
 * with fresh userData, a fresh dictionary, and a fresh announce.
 *
 * Disposes the codec's state via its onDetach (exactly once - the sentinel
 * left behind carries no detach, so the close-time sweep skips it), then
 * installs a poisoned entry so ensureWireState returns null and every
 * publish/send path routes the capability to the JSON envelope. Shared topics
 * the connection already reads in binary move to JSON first.
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 * @param {string} capability
 */
export function poisonWireState(ws, ud, capability) {
	let m = ud[WS_WIRE_STATE];
	if (m === null) return;
	if (!m) {
		m = new Map();
		if (!Reflect.set(ud, WS_WIRE_STATE, m)) return;
	}
	const entry = m.get(capability);
	if (entry !== undefined && entry.poisoned === true) return;
	const detach = entry && typeof entry.detach === 'function' ? entry.detach : null;
	const prevState = entry ? entry.state : undefined;
	// Commit the poisoned sentinel and increment before running onDetach so a
	// synchronous ws.close() or re-entrant poison inside onDetach decrements
	// cleanly without double-detaching or leaking poisonedCapCounts.
	m.set(capability, { state: null, detach: undefined, poisoned: true });
	poisonedCapCounts.set(capability, (poisonedCapCounts.get(capability) || 0) + 1);
	demoteSharedCohorts(ws, ud, capability);
	if (detach !== null) {
		try { detach(ws, prevState); } catch (err) {
			if (wsDebug) console.error('[ws] wire.state.onDetach threw', err);
		}
	}
	if (wsDebug) console.log('[ws] wire degraded to JSON for %s (frame dropped by backpressure)', capability);
}

/**
 * Dispose every per-connection wire-codec state on close. Mirrors the
 * `capCounts.adjust(..., null)` release: a codec that holds resources (or just
 * wants its dictionary freed promptly) gets its `onDetach(ws, state)` called
 * exactly once. Safe to call when no stateful codec ever ran.
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 */
export function detachWireStates(ws, ud) {
	const m = ud[WS_WIRE_STATE];
	// An object that the application froze costs no cleanup. Reflect.set would say
	// so without a throw, but takes several times as long for every connection.
	try { ud[WS_WIRE_STATE] = null; } catch { /* frozen */ }
	if (!m) return;
	for (const [capability, entry] of m) {
		if (entry && entry.poisoned === true) {
			const n = (poisonedCapCounts.get(capability) || 0) - 1;
			if (n > 0) poisonedCapCounts.set(capability, n);
			else poisonedCapCounts.delete(capability);
		}
		if (entry && typeof entry.detach === 'function') {
			try { entry.detach(ws, entry.state); } catch (err) {
				if (wsDebug) console.error('[ws] wire.state.onDetach threw', err);
			}
		}
	}
	m.clear();
}
