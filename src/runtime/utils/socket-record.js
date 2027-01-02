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
	at = 0;
	turn = 0;
}

// One private field for all of it. A few more fields on the socket itself and V8
// turns it into a dictionary, which makes every later read of a slot slower. And
// unlike the entry of a WeakMap, a field is gone with its socket and costs no lookup.
class Recorded extends Stamp {
	#record = new SocketRecord();
	/** @param {any} ws @returns {SocketRecord | undefined} */
	static of(ws) { return #record in ws ? ws.#record : undefined; }
}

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
