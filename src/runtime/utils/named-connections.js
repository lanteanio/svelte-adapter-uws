// The open HTTP connections that a certificate renewal has to end.
//
// uWS frees the router of a server name in removeServerName, while every
// connection that was opened under the name looks its next request up in it.
// So those connections have to be gone before the name is. A WebSocket is not
// concerned: it never looks at a router again, and it holds its TLS context.
//
// `app.filter` reports a connection that opens and one that closes, but with a
// new object each time and without its port at the close, so it does not say
// which one closed. The abort handler does: uWS calls it when the connection
// closes. It holds one handler per connection and drops it with each answer, so
// the handler here is set at the open, runs together with that of the route
// while a request is answered, and is set again when the answer ends. An object
// whose connection is gone would point to freed memory, so none is kept past
// that call, an upgrade, or a close inside the call that ended the answer.

const CONNECTION = Symbol('connection');

/**
 * @typedef {object} NamedConnection
 * @property {any} res the object `app.filter` got when the connection opened
 * @property {boolean} answering
 * @property {() => void} gone
 */

/** @param {any} res @returns {string | null} null when the client is gone already */
function peerOf(res) {
	const port = res.getRemotePort();
	if (!(port > 0 && port < 65536)) return null;
	return Buffer.from(res.getRemoteAddress()).toString('latin1') + port;
}

export function createNamedConnections() {
	/** @type {Map<string, NamedConnection>} */
	const open = new Map();
	let answering = 0;
	let closes = 0;
	/** The methods of the response object, which each request shadows. @type {any} */
	let native = null;

	/** @param {NamedConnection} connection */
	function answered(connection) {
		if (!connection.answering) return;
		connection.answering = false;
		answering--;
	}

	/** @this {any} */
	function onAborted(/** @type {() => void} */ handler) {
		const { gone } = this[CONNECTION];
		return native.onAborted.call(this, () => {
			gone();
			handler();
		});
	}

	/** @param {any} res @param {number} before `closes` ahead of the call that ended the answer */
	function finished(res, before) {
		/** @type {NamedConnection} */
		const connection = res[CONNECTION];
		if (closes !== before) connection.gone();
		if (connection.res === null) return;
		answered(connection);
		connection.res.onAborted(connection.gone);
	}

	/** @this {any} */
	function end() {
		const before = closes;
		const result = native.end.apply(this, arguments);
		finished(this, before);
		return result;
	}

	/** @this {any} */
	function endWithoutBody() {
		const before = closes;
		const result = native.endWithoutBody.apply(this, arguments);
		finished(this, before);
		return result;
	}

	/** @this {any} */
	function tryEnd() {
		const before = closes;
		const result = native.tryEnd.apply(this, arguments);
		if (result[1]) finished(this, before);
		return result;
	}

	/** @this {any} */
	function upgrade() {
		const result = native.upgrade.apply(this, arguments);
		this[CONNECTION].gone();
		return result;
	}

	return {
		/** Connections that `closeAll` would close. */
		get size() { return open.size; },

		/** Connections with a request that is not answered yet. */
		get answering() { return answering; },

		/** A connection opened. */
		opened(/** @type {any} */ res) {
			const peer = peerOf(res);
			// A client can use one port towards two addresses of the server. Its
			// requests could not be told apart, so it has to take another port.
			if (peer === null || open.has(peer)) {
				res.close();
				return;
			}
			/** @type {NamedConnection} */
			const connection = {
				res,
				answering: false,
				gone() {
					answered(connection);
					if (connection.res === null) return;
					connection.res = null;
					open.delete(peer);
				}
			};
			open.set(peer, connection);
			res.onAborted(connection.gone);
		},

		/** Some connection closed. Its abort handler, if there is one, runs after this. */
		closed() { closes++; },

		/**
		 * A request that came in through the router of a server name.
		 * @param {any} res
		 * @returns {boolean} false when the connection was closed instead
		 */
		named(res) {
			const peer = peerOf(res);
			const connection = peer === null ? undefined : open.get(peer);
			// Accepted before the connections were counted and given the name only
			// after that. No renewal could end it, so it ends here.
			if (connection === undefined) {
				res.close();
				return false;
			}
			native ??= { onAborted: res.onAborted, end: res.end, endWithoutBody: res.endWithoutBody, tryEnd: res.tryEnd, upgrade: res.upgrade };
			if (!connection.answering) {
				connection.answering = true;
				answering++;
			}
			res[CONNECTION] = connection;
			res.onAborted = onAborted;
			res.end = end;
			res.endWithoutBody = endWithoutBody;
			res.tryEnd = tryEnd;
			res.upgrade = upgrade;
			return true;
		},

		/**
		 * A request that came in through any router. On the app's own one its
		 * connection has the boot certificate, whose router is never freed.
		 * @param {any} res
		 */
		request(res) {
			if (res[CONNECTION] !== undefined) return;
			const peer = peerOf(res);
			if (peer !== null) open.get(peer)?.gone();
		},

		/** Close every one, also while it is being answered. */
		closeAll() {
			for (const { res } of open.values()) res.close();
		}
	};
}

/**
 * The handler or WebSocket behavior of a route, with `admit` ahead of each request.
 *
 * @template T
 * @param {T} handler
 * @param {(res: any) => boolean} admit false when the request must not reach the handler
 * @returns {T}
 */
export function guardRoute(handler, admit) {
	const target = /** @type {any} */ (handler);
	if (typeof target === 'function') {
		return /** @type {any} */ ((/** @type {any} */ res, /** @type {any} */ req, /** @type {any} */ context) => {
			if (admit(res)) target(res, req, context);
		});
	}
	return { ...target, upgrade: guardRoute(target.upgrade, admit) };
}
