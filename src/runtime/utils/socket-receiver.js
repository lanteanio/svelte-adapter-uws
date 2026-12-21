/** Marks an opened socket. A Proxy or a copy of the socket does not carry the mark. */
class OpenSocket extends /** @type {any} */ (function (/** @type {any} */ ws) { return ws; }) {
	#open = true;
	/** @param {unknown} value */
	static is(value) { return typeof value === 'object' && value !== null && #open in value; }
}

/** The checked methods for each native prototype. @type {WeakMap<object, object>} */
const checkedMethods = new WeakMap();

/** @param {string} name */
export function withoutSocket(name) {
	return new TypeError(`ws.${name}() was called without its socket. Pass (...args) => ws.${name}(...args) instead of ws.${name}.`);
}

/**
 * uWS reads its native handle out of `this` without checking it, so a method
 * called without its socket (`const { send } = ws; send('x')`) aborts the
 * process. Make that a TypeError. The checked methods sit between the socket
 * and the transport's prototype, so a uWS server the application runs beside
 * the adapter keeps the transport's own behaviour.
 *
 * @param {any} ws
 */
export function guardSocketReceiver(ws) {
	const prototype = Object.getPrototypeOf(ws);
	let checked = checkedMethods.get(prototype);
	if (checked === undefined) {
		checked = Object.create(prototype);
		for (const name of Object.getOwnPropertyNames(prototype)) {
			const native = prototype[name];
			if (name === 'constructor' || typeof native !== 'function') continue;
			checked[name] = function () {
				if (!OpenSocket.is(this)) throw withoutSocket(name);
				return native.apply(this, arguments);
			};
		}
		checkedMethods.set(prototype, checked);
	}
	Object.setPrototypeOf(ws, checked);
	new OpenSocket(ws);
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
