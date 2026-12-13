import { MAX_ANNOUNCED_WIRE_IDS, wireIdBatchFrame, wireIdRetireFrame, wireIdAnnounce } from '../wire.js';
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

// An accepted control can still be dropped behind an async delivery decision.
// Keep only ids the server has already forgotten. A refused inline announcement
// rolls back its own retirements, but any carried ids still need a retry.
const pendingRetirements = new WeakMap();

function rememberRetirements(ws, ids) {
	if (!ids?.length || isClosePending(ws)) return;
	const waiting = pendingRetirements.get(ws);
	if ((waiting?.length ?? 0) + ids.length > MAX_ANNOUNCED_WIRE_IDS) {
		pendingRetirements.delete(ws);
		try { ws.end(1013, 'Wire id retirement backlog full'); }
		catch { /* socket already closed */ }
		return;
	}
	pendingRetirements.set(ws, waiting ? waiting.concat(ids) : ids);
}

/**
 * @param {any} ws
 * @param {number[] | null} ids
 * @param {(ws: any, payload: string, receipt?: { immediate?: boolean, onDrop?: () => void }) => 0 | 1 | 2} sendControl
 * @param {Array<[string, number]>} [pairs]
 */
export function sendWireRetirement(ws, ids, sendControl, pairs) {
	const pending = pendingRetirements.get(ws);
	const retiring = pending ? (ids?.length ? pending.concat(ids) : pending) : ids;
	if (!retiring?.length && pairs) {
		return sendControl(ws, pairs.length === 1
			? wireIdAnnounce(pairs[0][0], pairs[0][1])
			: wireIdBatchFrame(pairs), { immediate: true });
	}
	if (!retiring?.length) return 0;
	const payload = pairs ? wireIdBatchFrame(pairs, retiring) : wireIdRetireFrame(retiring);
	if (pending) pendingRetirements.delete(ws);
	let accepted = false;
	let dropped = false;
	function onDrop() {
		if (dropped) return;
		dropped = true;
		if (accepted) rememberRetirements(ws, retiring);
	}
	const status = sendControl(ws, payload, { onDrop, immediate: !!pairs });
	accepted = status === 0;
	if (status === 1) rememberRetirements(ws, pairs ? pending : retiring);
	else if (accepted && dropped) rememberRetirements(ws, retiring);
	return status;
}

/** The transport alone subscribes to private cohort names. @param {any} ws @param {string} topic */
export function subscribeToCohort(ws, topic) {
	if (isClosePending(ws)) return false;
	const subscribe = rawSubscribeFor(ws) ?? ws.subscribe;
	return subscribe.call(ws, topic);
}
