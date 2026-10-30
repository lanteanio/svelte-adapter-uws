import { isUtf8 } from 'node:buffer';

/**
 * Text frames are UTF-8 on the wire, and RFC 6455 section 8.1 makes a peer
 * fail the connection on a text frame that is not, so such a frame never
 * delivers a message: it ends the connection. The adapter's own frames are
 * well-formed by construction (envelopes are JSON, names are validated), so
 * this rule is enforced where an application hands the raw socket a payload:
 *
 * - a string sent as text goes out well-formed: each unpaired surrogate is
 *   replaced by U+FFFD, as every WHATWG encoder does;
 * - bytes sent as text must be valid UTF-8, or the call throws a TypeError
 *   before anything reaches the socket;
 * - a topic name with an unpaired surrogate is refused (topic validation
 *   refuses it everywhere else), so the names a socket can use are the ones
 *   every runtime encodes alike.
 *
 * A binary frame carries any bytes and is never checked.
 */

/**
 * The text-frame form of an application payload.
 * @param {unknown} message
 * @returns {any}
 */
export function textPayload(message) {
	if (typeof message === 'string') return message.isWellFormed() ? message : message.toWellFormed();
	if (isUtf8(/** @type {any} */ (message))) return message;
	throw new TypeError('a text frame must be valid UTF-8: send these bytes as binary, or decode them to a string first');
}

/**
 * @param {unknown} topic
 */
function assertTopicName(topic) {
	if (typeof topic === 'string' && !topic.isWellFormed()) {
		throw new TypeError('a topic name must not contain an unpaired surrogate');
	}
}

/**
 * The `send` a guarded socket answers with; the transport's own is the one on
 * the socket's prototype.
 * @this {any}
 * @param {unknown} message @param {boolean} [isBinary] @param {boolean} [compress]
 */
function guardedSend(message, isBinary, compress) {
	return Object.getPrototypeOf(this).send.call(this, isBinary ? message : textPayload(message), isBinary, compress);
}

/**
 * @this {any}
 * @param {string} topic @param {unknown} message @param {boolean} [isBinary] @param {boolean} [compress]
 */
function guardedPublish(topic, message, isBinary, compress) {
	assertTopicName(topic);
	return Object.getPrototypeOf(this).publish.call(this, topic, isBinary ? message : textPayload(message), isBinary, compress);
}

const GUARDED_SEND = Object.freeze({ value: guardedSend, writable: true, configurable: true, enumerable: false });
const GUARDED_PUBLISH = Object.freeze({ value: guardedPublish, writable: true, configurable: true, enumerable: false });

/**
 * Route the application's `send` and `publish` on one of the adapter's
 * sockets through the text-frame rule. Installed on the socket itself, like
 * the close guard, so a uWS server running beside the adapter keeps the
 * transport's behaviour; a socket that already has an own `send` (a test
 * double, a wrapper that applies the rule itself) is left alone. The
 * adapter's own deliveries go through {@link sendFrame}, which skips the
 * check its frames do not need.
 * @param {object} ws
 */
export function guardTextFrames(ws) {
	if (Object.hasOwn(ws, 'send')) return;
	const proto = Object.getPrototypeOf(ws);
	if (proto === null || typeof proto.send !== 'function') return;
	Object.defineProperty(ws, 'send', GUARDED_SEND);
	if (typeof proto.publish === 'function') Object.defineProperty(ws, 'publish', GUARDED_PUBLISH);
}

/**
 * Hand an adapter-built frame to the socket's transport. Adapter frames are
 * well-formed by construction, so a guarded socket's check is skipped and the
 * transport's own send runs directly.
 * @param {any} ws @param {any} payload @param {boolean} [binary] @param {boolean} [compress]
 * @returns {number}
 */
export function sendFrame(ws, payload, binary, compress) {
	const send = ws.send;
	return send === guardedSend
		? Object.getPrototypeOf(ws).send.call(ws, payload, binary, compress)
		: send.call(ws, payload, binary, compress);
}
