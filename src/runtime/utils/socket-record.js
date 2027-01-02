/** Base for a class that puts its private fields onto an object that already exists. */
export class Stamp {
	/** @param {any} target */
	constructor(target) { return target; }
}

/** What the runtime keeps for one socket, apart from the slots that other packages read too. */
class SocketRecord {
	/** The user data of an opened socket, null once it has closed. @type {any} */
	userData = undefined;
	/** How its close waits for the send buffer. @type {import('./close-frame.js').CloseGuardConfig | undefined} */
	closeConfig = undefined;
	/** The message hook the connection was opened with. @type {Function | undefined} */
	messageHook = undefined;
	/** The registry of its topics in the index of subscribers. @type {any} */
	registry = null;
	/** The collection of open sockets it is in, and where. @type {object | null} */
	holder = null;
	/** The socket itself, once it is in one. @type {any} */
	ws = null;
	at = 0;
	turn = 0;
	/** How much was published to it in turn `loadTurn` of the event loop, see turn-publishes.js. */
	load = 0;
	loadTurn = 0;
}

/** The load of a socket for which messages wait. */
const HELD = 0x2000_0000;

// One private field for all of it. A few more fields on the socket itself and V8
// turns it into a dictionary, which makes every later read of a slot slower. And
// unlike the entry of a WeakMap, a field is gone with its socket and costs no lookup.
class Recorded extends Stamp {
	#record = new SocketRecord();
	/** @param {any} ws @returns {SocketRecord | undefined} */
	static of(ws) { return #record in ws ? ws.#record : undefined; }

	/**
	 * Add to the load of each of these sockets. False when it is more than `most` for
	 * one of them: the message then waits, and `hold` sets all of them.
	 * @param {any[]} sockets @param {number} turn @param {number} load @param {number} most
	 */
	static add(sockets, turn, load, most) {
		for (let i = 0; i < sockets.length; i++) {
			const record = sockets[i].#record, sum = record.loadTurn === turn ? record.load + load : load;
			if (sum > most) return false;
			record.loadTurn = turn;
			record.load = sum;
		}
		return true;
	}
	/** @param {any[]} sockets @param {number} turn */
	static hold(sockets, turn) {
		for (let i = 0; i < sockets.length; i++) {
			const record = sockets[i].#record;
			record.loadTurn = turn;
			record.load = HELD;
		}
	}
	/** @param {any} ws @param {number} turn */
	static held(ws, turn) { return ws.#record.loadTurn === turn && ws.#record.load >= HELD; }
}

/** The same for turn-publishes.js, for sockets that are open or were. */
export const turnLoad = /* @__PURE__ */ (() => ({ add: Recorded.add, hold: Recorded.hold, held: Recorded.held }))();

/**
 * The record of a socket, or undefined when it has none. A Proxy or a copy of a socket
 * has none either.
 *
 * @param {any} ws
 * @returns {SocketRecord | undefined}
 */
export function socketRecord(ws) {
	return (typeof ws === 'object' && ws !== null) || typeof ws === 'function' ? Recorded.of(ws) : undefined;
}

/** The record of a socket, made when it has none yet. @param {any} ws @returns {SocketRecord} */
export function ensureSocketRecord(ws) {
	return Recorded.of(ws) ?? /** @type {SocketRecord} */ (Recorded.of(new Recorded(ws)));
}
