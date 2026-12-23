import { monotonicNow, setTimer, clearTimer } from '../runtime.js';
import { isClosePending } from './close-frame.js';
import { receivedTopics, receivesTopic } from './subscription-topics.js';
import { WS_CAPS, WS_STATS, WS_SUBSCRIPTIONS } from './ws-symbols.js';

/**
 * The `hello` capability token that opts a connection into notices it did not
 * ask for: the `__replay:{topic}` `gap` markers of a relay loss and the
 * `__realtime.gap` notices below (PROTOCOL.md sections 4.1, 5.1 and 8.1).
 */
export const RELAY_RESYNC_CAP = 'relay.resync:1';

// A reload fills a slow line again. So a client that keeps losing events is told
// less and less often.
const PAUSE_MS = 10_000;
const LONGEST_PAUSE_MS = 300_000;
const NOTICES_AT_ONCE = 500;
const LONGEST_SPREAD_MS = 2000;

/**
 * Tell a connection that lost events to a full send buffer which topics it has
 * to load again. The transport reports only the first of several small events it
 * skips in one turn, so a loss stands for every topic the connection is on.
 *
 * @param {(ws: any, frame: string) => number} send - answers 2 when the socket refuses the frame
 */
export function createSkippedEvents(send) {
	/** @type {WeakMap<object, { lostAt: number, nextAt: number, pause: number, topics: string[] | null, spread: number, timer: any }>} */
	const connections = new WeakMap();
	// How many connections wait for their notices: a burst can overflow all of them.
	let waiting = 0;
	/** The connection whose loss was noted last and could still turn out to be none. @type {any} */
	let latest = null;

	/** @param {any} ws @param {any} ud */
	function resume(ws, ud) {
		const state = connections.get(ws);
		if (state === undefined || isClosePending(ws)) return;
		clearTimer(state.timer);
		state.timer = null;
		const subscriptions = ud[WS_SUBSCRIPTIONS];
		if (state.topics === null) {
			if (state.lostAt === -1) return;
			const now = monotonicNow();
			if (now < state.nextAt) {
				state.timer = setTimer(resume, state.nextAt - now, ws, ud);
				return;
			}
			state.pause = state.lostAt < state.nextAt ? Math.min(state.pause * 2, LONGEST_PAUSE_MS) : PAUSE_MS;
			state.nextAt = now + state.pause;
			state.topics = [...receivedTopics(subscriptions)].filter((topic) => !topic.startsWith('__'));
			state.spread = Math.min(waiting, LONGEST_SPREAD_MS);
			state.lostAt = -1;
			waiting--;
			// This loss is counted off. A notice that is refused below is not another.
			if (latest === ws) latest = null;
		}
		for (let sent = 0; state.topics.length > 0; state.topics.pop()) {
			const topic = /** @type {string} */ (state.topics.at(-1));
			if (!receivesTopic(subscriptions, topic)) continue;
			if (sent++ === NOTICES_AT_ONCE) {
				state.timer = setTimer(resume, 0, ws, ud);
				return;
			}
			const frame = '{"topic":' + JSON.stringify(topic) + ',"event":"__realtime.gap","data":{"source":"send-buffer","reason":"overflow"},"j":' + state.spread + '}';
			let status;
			try { status = send(ws, frame); } catch { return; }
			// Goes on with this topic at the next drain.
			if (status === 2) return kept(ws);
			const stats = ud[WS_STATS];
			if (stats) {
				stats.messagesOut++;
				stats.bytesOut += frame.length;
			}
		}
		state.topics = null;
		if (state.lostAt !== -1) resume(ws, ud);
	}

	/**
	 * The frame the socket has just refused is sent again later, so nothing is lost.
	 * @param {any} ws
	 */
	function kept(ws) {
		if (latest !== ws) return;
		latest = null;
		/** @type {any} */ (connections.get(ws)).lostAt = -1;
		waiting--;
	}

	return {
		/**
		 * An event was skipped for this connection. The transport calls this in
		 * the middle of its own fan-out: nothing here may touch the socket.
		 * @param {any} ws
		 * @param {any} ud - null once the connection has closed
		 */
		lost(ws, ud) {
			const state = connections.get(ws);
			if (state !== undefined && state.lostAt !== -1) {
				if (latest === ws) latest = null;
				return;
			}
			if (!ud?.[WS_CAPS]?.has(RELAY_RESYNC_CAP)) return;
			const lostAt = monotonicNow();
			if (state === undefined) connections.set(ws, { lostAt, nextAt: 0, pause: 0, topics: null, spread: 0, timer: null });
			else state.lostAt = lostAt;
			waiting++;
			latest = ws;
		},
		kept,
		/** Send what the connection has to be told, once it takes frames again. */
		resume,
		/** @param {any} ws */
		closed(ws) {
			const state = connections.get(ws);
			if (state === undefined) return;
			clearTimer(state.timer);
			connections.delete(ws);
			if (state.lostAt !== -1) waiting--;
			if (latest === ws) latest = null;
		}
	};
}
