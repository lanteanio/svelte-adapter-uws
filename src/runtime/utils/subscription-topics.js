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

// Ids the server has forgotten while the client may still hold them, because
// the frame retiring them was refused or dropped. They wait for the next drain
// or announcement. An announcement always carries them, so a client can only
// learn a new id together with the retirements it still owes.
/** @type {WeakMap<any, { ids: number[], refusedAt: number }>} */
const pendingRetirements = new WeakMap();

function bufferedAmount(ws) {
	try { return typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0; }
	catch { return 0; }
}

function rememberRetirements(ws, ids) {
	if (!ids?.length || isClosePending(ws)) return;
	const waiting = pendingRetirements.get(ws);
	if (!waiting) {
		pendingRetirements.set(ws, { ids: ids.slice(), refusedAt: bufferedAmount(ws) });
		return;
	}
	for (const id of ids) waiting.ids.push(id);
	waiting.refusedAt = bufferedAmount(ws);
}

/**
 * Whether this connection owes the client so many retirements that it gets no
 * further binary ids until they are delivered.
 * @param {any} ws
 */
export function retirementsFull(ws) {
	const waiting = pendingRetirements.get(ws);
	return waiting !== undefined && waiting.ids.length >= MAX_ANNOUNCED_WIRE_IDS;
}

/**
 * @param {any} ws
 * @param {number[] | null} ids
 * @param {(ws: any, payload: string, receipt?: { immediate?: boolean, onDrop?: () => void }) => 0 | 1 | 2} sendControl
 * @param {Array<[string, number]>} [pairs]
 */
export function sendWireRetirement(ws, ids, sendControl, pairs) {
	const waiting = pendingRetirements.get(ws);
	if (waiting !== undefined && waiting.refusedAt > 0 && bufferedAmount(ws) >= waiting.refusedAt) {
		// The socket holds at least what made it refuse, so it would refuse
		// again and charge the connection's control budget for the attempt.
		if (!pairs && ids?.length) for (const id of ids) waiting.ids.push(id);
		return 1;
	}
	const pending = waiting?.ids;
	const retiring = pending ? (ids?.length ? pending.concat(ids) : pending) : ids;
	if (!retiring?.length) {
		if (!pairs) return 0;
		return sendControl(ws, pairs.length === 1
			? wireIdAnnounce(pairs[0][0], pairs[0][1])
			: wireIdBatchFrame(pairs), { immediate: true });
	}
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

/**
 * Send what an earlier refusal left waiting, when the socket has room again.
 * @param {any} ws
 * @param {(ws: any, payload: string, receipt?: any) => 0 | 1 | 2} sendControl
 */
export function flushWireRetirements(ws, sendControl) {
	if (pendingRetirements.has(ws)) sendWireRetirement(ws, null, sendControl);
}

/** The transport alone subscribes to private cohort names. @param {any} ws @param {string} topic */
export function subscribeToCohort(ws, topic) {
	if (isClosePending(ws)) return false;
	const subscribe = rawSubscribeFor(ws) ?? ws.subscribe;
	return subscribe.call(ws, topic);
}
