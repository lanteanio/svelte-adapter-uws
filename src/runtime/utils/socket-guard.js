import { GUARDED_END, guardCloseFrames } from './close-frame.js';
import { checkedPrototype, guardSocketReceiver, openSocket, TRANSPORT } from './socket-receiver.js';
import { ensureSocketRecord } from './socket-record.js';
import { GUARDED_PUBLISH, GUARDED_SUBSCRIBE, guardSocketTopics, RAW_PUBLISH, RAW_SUBSCRIBE } from './subscription-topics.js';

/** The transport's prototype of the last socket, and the guards in front of it. @type {any} */
let transport = null;
/** @type {any} */
let guarded = null;
/** @type {import('./socket-receiver.js').TurnPublishes | undefined} */
let turns;
/** The guards for each checked prototype. @type {WeakMap<object, object>} */
const guardedPrototypes = new WeakMap();

/**
 * What a socket gets before the application sees it: the check for a method called
 * without its socket, the close rule on `end()` and the topic rules on `subscribe()`
 * and `publish()`.
 *
 * All of it sits on one prototype between the sockets and the transport's own, made
 * with the first socket. So a uWS server that the application runs beside the adapter
 * keeps the transport's behaviour, and a connection pays for one change of its
 * prototype and not for each method.
 *
 * @param {any} ws
 * @param {import('./close-frame.js').CloseGuardConfig} config
 * @param {import('./socket-receiver.js').TurnPublishes} [turn] the publishes of this server that wait for the end of the turn
 */
export function guardSocket(ws, config, turn) {
	const prototype = Object.getPrototypeOf(ws);
	if (prototype !== transport || turn !== turns) {
		guarded = guardedPrototype(prototype, turn);
		transport = prototype;
		turns = turn;
	}
	// A socket with methods of its own, such as a simulator's, gets guards of its own.
	if (guarded === null || ws.end !== prototype.end || ws.subscribe !== prototype.subscribe
		|| ws.publish !== prototype.publish || ws.unsubscribe !== prototype.unsubscribe) {
		guardSocketReceiver(ws, turn);
		guardCloseFrames(ws, config);
		guardSocketTopics(ws);
		return;
	}
	openSocket(ws);
	ensureSocketRecord(ws).closeConfig = config;
	Object.setPrototypeOf(ws, guarded);
}

/** @param {any} prototype - the transport's @param {import('./socket-receiver.js').TurnPublishes} [turn] */
function guardedPrototype(prototype, turn) {
	if (prototype === null || !['end', 'subscribe', 'publish', 'unsubscribe'].every((name) => typeof prototype[name] === 'function')) return null;
	const checked = checkedPrototype(prototype, turn);
	let guards = guardedPrototypes.get(checked);
	if (guards === undefined) {
		guards = Object.create(checked, {
			[TRANSPORT]: { value: checked },
			[RAW_SUBSCRIBE]: { value: checked.subscribe },
			[RAW_PUBLISH]: { value: checked.publish },
			end: GUARDED_END,
			subscribe: GUARDED_SUBSCRIBE,
			publish: GUARDED_PUBLISH
		});
		guardedPrototypes.set(checked, /** @type {object} */ (guards));
	}
	return guards;
}
