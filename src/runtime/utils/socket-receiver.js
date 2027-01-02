import { leftDirectly } from './ws-symbols.js';
import { corkSocket } from './close-frame.js';

/**
 * Marks an opened socket. A Proxy or a copy of the socket does not carry the mark.
 * It holds the user data until the socket closes.
 */
class OpenSocket extends /** @type {any} */ (function (/** @type {any} */ ws) { return ws; }) {
	#userData;
	/** How much was published to it in turn `#turn` of the event loop, see turn-publishes.js. */
	#load = 0;
	#turn = 0;
	/** @param {any} ws */
	constructor(ws) { super(ws); this.#userData = ws.getUserData(); }
	/** @param {unknown} value */
	static is(value) { return typeof value === 'object' && value !== null && #userData in value; }
	/** @param {any} ws */
	static userData(ws) { return ws.#userData; }
	/** @param {any} ws */
	static close(ws) { ws.#userData = null; }

	/**
	 * Add to the load of each of these sockets. False when it is more than `most` for
	 * one of them: the message then waits, and `hold` sets all of them.
	 * @param {any[]} sockets @param {number} turn @param {number} load @param {number} most
	 */
	static add(sockets, turn, load, most) {
		for (let i = 0; i < sockets.length; i++) {
			const ws = sockets[i], sum = ws.#turn === turn ? ws.#load + load : load;
			if (sum > most) return false;
			ws.#turn = turn;
			ws.#load = sum;
		}
		return true;
	}
	/** @param {any[]} sockets @param {number} turn */
	static hold(sockets, turn) {
		for (let i = 0; i < sockets.length; i++) { sockets[i].#turn = turn; sockets[i].#load = HELD; }
	}
	/** @param {any} ws @param {number} turn */
	static held(ws, turn) { return ws.#turn === turn && ws.#load >= HELD; }
}

/** The load of a socket for which messages wait. */
const HELD = 0x2000_0000;

/** The same for turn-publishes.js, for sockets that are open or were. */
export const turnLoad = /* @__PURE__ */ (() => ({ add: OpenSocket.add, hold: OpenSocket.hold, held: OpenSocket.held }))();

/** The user data of an opened socket, read without the native call. @param {any} ws */
export function openUserData(ws) {
	return OpenSocket.is(ws) ? OpenSocket.userData(ws) : undefined;
}

/** Note that an opened socket has closed: first thing in the transport's close handler. @param {any} ws */
export function markSocketClosed(ws) {
	if (OpenSocket.is(ws)) OpenSocket.close(ws);
}

/** @param {any} ws */
export function isSocketClosed(ws) {
	return OpenSocket.is(ws) && OpenSocket.userData(ws) === null;
}

/** What a client can tell from the publishes before it, so a socket first gets those that wait. */
const ORDERED = new Set([
	'send', 'end', 'close', 'subscribe', 'unsubscribe', 'publish', 'getBufferedAmount', 'ping',
	'sendFirstFragment', 'sendFragment', 'sendLastFragment'
]);

/** The checked methods for each native prototype. @type {WeakMap<object, object>} */
const checkedMethods = new WeakMap();

/**
 * Give a prototype, or one socket, an `unsubscribe` that reports the membership it ended.
 * @param {any} target
 * @param {(topic: string) => boolean} native
 */
function reportLeaves(target, native) {
	target.unsubscribe = function (/** @type {string} */ topic) {
		if (!OpenSocket.is(this)) throw withoutSocket('unsubscribe');
		const left = native.call(this, topic);
		if (left) leftDirectly(this, OpenSocket.userData(this), topic);
		return left;
	};
}

/** @param {string} name */
export function withoutSocket(name) {
	return new TypeError(`ws.${name}() was called without its socket. Pass (...args) => ws.${name}(...args) instead of ws.${name}.`);
}

/** @param {string} name */
export function topicsAfterClose(name) {
	return new Error(`ws.${name}() was called after the connection closed. In the close hook, read ctx.subscriptions instead.`);
}

/**
 * uWS reads its native handle out of `this` without checking it, so a method
 * called without its socket (`const { send } = ws; send('x')`) aborts the
 * process. Make that a TypeError. The checked methods sit between the socket
 * and the transport's prototype, so a uWS server the application runs beside
 * the adapter keeps the transport's own behaviour.
 *
 * On a socket that has closed, `close` has nothing left to do, so it returns
 * instead of throwing as the others do.
 *
 * @param {any} ws
 * @param {ReturnType<typeof import('./turn-publishes.js').createTurnPublishes>} [turn] the publishes of this server that wait for the end of the turn
 */
export function guardSocketReceiver(ws, turn) {
	const prototype = Object.getPrototypeOf(ws);
	const methods = turn?.methods ?? checkedMethods;
	let checked = methods.get(prototype);
	if (checked === undefined) {
		checked = Object.create(prototype);
		for (const name of Object.getOwnPropertyNames(prototype)) {
			const native = prototype[name];
			if (name === 'constructor' || typeof native !== 'function') continue;
			checked[name] = function () {
				if (!OpenSocket.is(this)) throw withoutSocket(name);
				if (name === 'close' && isSocketClosed(this)) return;
				return native.apply(this, arguments);
			};
			if (turn && ORDERED.has(name)) checked[name] = function () {
				if (!OpenSocket.is(this)) throw withoutSocket(name);
				if (name === 'close' && isSocketClosed(this)) return;
				if (turn.waiting !== 0) turn.before(this, name, arguments[0]);
				return native.apply(this, arguments);
			};
		}
		turn?.use(prototype);
		for (const name of ['isSubscribed', 'getTopics']) {
			const native = checked[name];
			if (native) checked[name] = function () {
				try { return native.apply(this, arguments); }
				catch (error) { throw isSocketClosed(this) ? topicsAfterClose(name) : error; }
			};
		}
		if (prototype.cork) checked.cork = function (/** @type {unknown} */ callback) {
			if (!OpenSocket.is(this)) throw withoutSocket('cork');
			return corkSocket(this, prototype.cork, callback);
		};
		if (prototype.unsubscribe) reportLeaves(checked, checked.unsubscribe);
		methods.set(prototype, checked);
	}
	new OpenSocket(ws);
	Object.setPrototypeOf(ws, checked);
	// The simulator's sockets carry their own methods.
	if (Object.hasOwn(ws, 'unsubscribe')) reportLeaves(ws, ws.unsubscribe);
}

/**
 * The same refusal for the dev server's socket, whose methods would work
 * without it and then fail in production.
 *
 * @template {Record<string, any>} T
 * @param {T} ws
 * @returns {T}
 */
export function guardDevSocketReceiver(ws) {
	for (const [name, method] of Object.entries(ws)) {
		/** @type {any} */ (ws)[name] = function () {
			if (this !== ws) throw withoutSocket(name);
			return method.apply(ws, arguments);
		};
	}
	return ws;
}
