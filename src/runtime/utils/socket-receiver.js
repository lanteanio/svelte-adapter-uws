import { leftDirectly } from './ws-symbols.js';
import { corkSocket } from './close-frame.js';
import { ensureSocketRecord, socketRecord } from './socket-record.js';

/**
 * Whether `ws` is a socket that was opened, and no Proxy or copy of one. It stays one
 * when it has closed.
 * @param {any} ws
 */
export function isOpenedSocket(ws) {
	return socketRecord(ws)?.userData !== undefined;
}

/** The user data of an opened socket, read without the native call. @param {any} ws */
export function openUserData(ws) {
	return socketRecord(ws)?.userData;
}

/** Mark an opened socket. Its record holds the user data until it closes. @param {any} ws */
export function openSocket(ws) {
	ensureSocketRecord(ws).userData = ws.getUserData();
}

/** Note that an opened socket has closed: first thing in the transport's close handler. @param {any} ws */
export function markSocketClosed(ws) {
	const record = socketRecord(ws);
	if (record !== undefined && record.userData !== undefined) record.userData = null;
}

/** @param {any} ws */
export function isSocketClosed(ws) {
	return socketRecord(ws)?.userData === null;
}

/**
 * On a prototype with guards in front of the transport's methods: the one behind it,
 * whose methods do not go through the guards.
 */
export const TRANSPORT = Symbol.for('adapter-uws.transport');

/** The prototype whose `end` and `subscribe` no guard of the adapter stands in front of. @param {any} ws */
export function transportOf(ws) {
	return ws[TRANSPORT] ?? Object.getPrototypeOf(ws);
}

/** The checked methods for each native prototype. @type {WeakMap<object, object>} */
const checkedMethods = new WeakMap();

/**
 * Give a prototype, or one socket, an `unsubscribe` that reports the membership it ended.
 * @param {any} target
 * @param {(topic: string) => boolean} native
 */
function reportLeaves(target, native) {
	target.unsubscribe = function (/** @type {string} */ topic) {
		if (!isOpenedSocket(this)) throw withoutSocket('unsubscribe');
		const left = native.call(this, topic);
		if (left) leftDirectly(this, openUserData(this), topic);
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
 * @param {any} prototype - the transport's
 * @returns {any}
 */
export function checkedPrototype(prototype) {
	let checked = checkedMethods.get(prototype);
	if (checked === undefined) {
		checked = Object.create(prototype);
		for (const name of Object.getOwnPropertyNames(prototype)) {
			const native = prototype[name];
			if (name === 'constructor' || typeof native !== 'function') continue;
			checked[name] = function () {
				if (!isOpenedSocket(this)) throw withoutSocket(name);
				if (name === 'close' && isSocketClosed(this)) return;
				return native.apply(this, arguments);
			};
		}
		for (const name of ['isSubscribed', 'getTopics']) {
			const native = checked[name];
			if (native) checked[name] = function () {
				try { return native.apply(this, arguments); }
				catch (error) { throw isSocketClosed(this) ? topicsAfterClose(name) : error; }
			};
		}
		if (prototype.cork) checked.cork = function (/** @type {unknown} */ callback) {
			if (!isOpenedSocket(this)) throw withoutSocket('cork');
			return corkSocket(this, prototype.cork, callback);
		};
		if (prototype.unsubscribe) reportLeaves(checked, prototype.unsubscribe);
		checkedMethods.set(prototype, checked);
	}
	return checked;
}

/** Put the checked methods in front of one socket, and mark it as open. @param {any} ws */
export function guardSocketReceiver(ws) {
	const checked = checkedPrototype(Object.getPrototypeOf(ws));
	openSocket(ws);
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
