import { isValidWireTopic } from './topic.js';
import { isClosePending } from './close-frame.js';

const DERIVED_PREFIXES_KEY = Symbol.for('adapter-uws.derived-topic-prefixes');
const OWNED_PREFIXES_KEY = Symbol.for('adapter-uws.plugin-owned-topic-prefixes');

/**
 * Whether `value` starts with any registered prefix in `prefixes`.
 * @param {string} value
 * @param {unknown} prefixes
 * @returns {boolean}
 */
function startsWithAnyPrefix(value, prefixes) {
	if (!(prefixes instanceof Set) || prefixes.size === 0) return false;
	for (const prefix of prefixes) {
		if (typeof prefix === 'string' && prefix.length > 0 && value.startsWith(prefix)) return true;
	}
	return false;
}

/**
 * Whether `topic` carries a single registered plugin prefix followed by a valid
 * non-prefixed base topic.
 * @param {string} topic
 * @param {unknown} prefixes
 * @param {unknown} derivedPrefixes
 * @param {unknown} ownedPrefixes
 * @param {boolean} allowNonAscii
 * @returns {boolean}
 */
function hasValidRegisteredPrefix(topic, prefixes, derivedPrefixes, ownedPrefixes, allowNonAscii) {
	if (!(prefixes instanceof Set) || prefixes.size === 0) return false;
	for (const prefix of prefixes) {
		if (typeof prefix !== 'string' || prefix.length === 0 || !topic.startsWith(prefix)) continue;
		const base = topic.slice(prefix.length);
		if (startsWithAnyPrefix(base, derivedPrefixes) || startsWithAnyPrefix(base, ownedPrefixes)) continue;
		if (isValidWireTopic(prefix, allowNonAscii) && isValidWireTopic(base, allowNonAscii)) return true;
	}
	return false;
}

/**
 * Validate a server-named subscription topic. Ordinary names follow the
 * 256-code-unit wire cap; names prefixed by a registered derived or
 * plugin-owned prefix apply that cap to the non-empty base topic after the
 * prefix while still validating the prefix itself.
 * @param {unknown} topic
 * @param {boolean} [allowNonAscii=true]
 * @returns {boolean}
 */
export function isValidSubscriptionTopic(topic, allowNonAscii = true) {
	if (isValidWireTopic(topic, allowNonAscii)) return true;
	if (typeof topic !== 'string' || topic.length === 0) return false;
	const globals = /** @type {any} */ (globalThis);
	const derivedPrefixes = globals[DERIVED_PREFIXES_KEY];
	const ownedPrefixes = globals[OWNED_PREFIXES_KEY];
	return hasValidRegisteredPrefix(topic, derivedPrefixes, derivedPrefixes, ownedPrefixes, allowNonAscii) ||
		hasValidRegisteredPrefix(topic, ownedPrefixes, derivedPrefixes, ownedPrefixes, allowNonAscii);
}

/** Trusted server code may use well-formed Unicode topic names. @param {unknown} topic */
export function assertSubscriptionTopic(topic) {
	if (!isValidSubscriptionTopic(topic, true)) throw new TypeError('Invalid WebSocket subscription topic');
}

/** @param {unknown} topic */
export function assertPublishTopic(topic) {
	if (!isValidSubscriptionTopic(topic, true)) throw new TypeError('Invalid WebSocket publish topic');
}

/** Logical memberships exposed to hooks and plugins retain ordinary Set behavior. */
export class LogicalSubscriptionSet extends Set {
	add(topic) {
		assertSubscriptionTopic(topic);
		return super.add(topic);
	}
}

// Capture each transport's raw subscribe method once (on the native prototype
// or on an own-method socket such as the in-memory simulator). Application
// instrumentation may replace the socket's public method without changing
// transport enrollment.
const transportSubscribe = new WeakMap();
const guardedSockets = new WeakSet();

/** @param {any} ws */
function rawSubscribeFor(ws) {
	const own = transportSubscribe.get(ws);
	if (own !== undefined) return own;
	const proto = Object.getPrototypeOf(ws);
	return proto !== null ? transportSubscribe.get(proto) : undefined;
}

function guardedSubscribe(topic) {
	if (isClosePending(this)) return false;
	assertSubscriptionTopic(topic);
	return rawSubscribeFor(this).call(this, topic);
}

const SUBSCRIBE = Object.freeze({ value: guardedSubscribe, writable: true, configurable: true, enumerable: false });

/** Install the logical topic rule on a socket exposed to hooks. @param {any} ws */
export function guardSocketSubscribe(ws) {
	if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return;
	if (guardedSockets.has(ws)) return;
	if (Object.hasOwn(ws, 'subscribe')) {
		const own = ws.subscribe;
		if (own === guardedSubscribe || typeof own !== 'function') return;
		if (!transportSubscribe.has(ws)) transportSubscribe.set(ws, own);
		Object.defineProperty(ws, 'subscribe', SUBSCRIBE);
		guardedSockets.add(ws);
		return;
	}
	const proto = Object.getPrototypeOf(ws);
	if (typeof proto?.subscribe !== 'function') return;
	if (!transportSubscribe.has(proto)) transportSubscribe.set(proto, proto.subscribe);
	Object.defineProperty(ws, 'subscribe', SUBSCRIBE);
	guardedSockets.add(ws);
}

const transportPublish = new WeakMap();

function guardedPublish(topic, message, isBinary, compress) {
	assertPublishTopic(topic);
	const publish = transportPublish.get(this);
	return publish.call(this, topic, message, isBinary, compress);
}

const PUBLISH = Object.freeze({ value: guardedPublish, writable: true, configurable: true, enumerable: false });

/** Install the topic rules on raw APIs exposed to hooks. @param {any} ws */
export function guardSocketTopics(ws) {
	guardSocketSubscribe(ws);
	if (transportPublish.has(ws)) return;
	const publish = ws?.publish;
	if (typeof publish !== 'function') return;
	// Resolve an inherited transport method once per socket, outside the
	// publish path. The captured function also marks this socket as guarded.
	transportPublish.set(ws, publish);
	Object.defineProperty(ws, 'publish', PUBLISH);
}

/**
 * An unannounced id can be rolled back, but once the server forgets an id
 * the peer must also retire it. A dropped retirement leaves the peer with
 * an entry that can never be reclaimed on this socket. Reconnect to clear
 * both tables. Account for controls held behind asynchronous delivery.
 *
 * @param {any} ws
 * @param {string} payload
 * @param {(ws: any, payload: string, receipt: { onDrop: () => void }) => 0 | 1 | 2} sendControl
 * @param {boolean} [canRollback] An inline retirement commits with its announcement.
 */
export function sendWireRetirement(ws, payload, sendControl, canRollback = false) {
	let committed = false;
	let dropped = false;
	function onDrop() {
		dropped = true;
		if (!committed || isClosePending(ws)) return;
		committed = false;
		try { ws.end(1013, 'Wire id retirement refused'); }
		catch { /* socket already closed */ }
	}
	const status = sendControl(ws, payload, { onDrop });
	// Control sender status: delivered (including queued), refused, gone.
	committed = status === 0 || (status === 1 && !canRollback);
	if (status === 1 || dropped) onDrop();
	return status;
}

/** The transport alone subscribes to private cohort names. @param {any} ws @param {string} topic */
export function subscribeToCohort(ws, topic) {
	if (isClosePending(ws)) return false;
	const subscribe = rawSubscribeFor(ws) ?? ws.subscribe;
	return subscribe.call(ws, topic);
}
