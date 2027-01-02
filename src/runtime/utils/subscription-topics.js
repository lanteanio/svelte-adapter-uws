import { isValidWireTopic } from './topic.js';
import { isClosePending } from './close-frame.js';
import { joinedDirectly } from './ws-symbols.js';
import { openUserData, withoutSocket } from './socket-receiver.js';
import { Stamp } from './socket-record.js';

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

/** Internal fast-add hook for callers that already validated `topic`. */
export const ADD_VALIDATED_TOPIC = /* @__PURE__ */ Symbol.for('adapter-uws.add-validated-topic');

/**
 * Whether a socket receives `topic`, by a subscription or by `ws.subscribe()`.
 * @param {any} subscriptions
 * @param {string} topic
 * @returns {boolean}
 */
export function receivesTopic(subscriptions, topic) {
	return !!subscriptions && (subscriptions.has(topic) || subscriptions.direct?.has(topic) === true);
}

/** Every topic a socket receives. @param {any} subscriptions @returns {Iterable<string>} */
export function receivedTopics(subscriptions) {
	return subscriptions.direct ? new Set([...subscriptions, ...subscriptions.direct.keys()]) : subscriptions;
}

/**
 * Call the socket's `subscribe` for a membership the caller records itself. The
 * mark names the topic and sits on the registry, so it survives an application's
 * own wrapper around the method.
 * @param {any} ws
 * @param {any} subscriptions
 * @param {string} topic
 */
export function subscribeRecorded(ws, subscriptions, topic) {
	if (!subscriptions) return ws.subscribe(topic);
	const outer = subscriptions.recording;
	subscriptions.recording = topic;
	try { return ws.subscribe(topic); } finally { subscriptions.recording = outer; }
}

/** The leave for {@link subscribeRecorded}. @param {any} ws @param {any} subscriptions @param {string} topic */
export function unsubscribeRecorded(ws, subscriptions, topic) {
	if (!subscriptions) return ws.unsubscribe(topic);
	const outer = subscriptions.recording;
	subscriptions.recording = topic;
	try { return ws.unsubscribe(topic); } finally { subscriptions.recording = outer; }
}

/** Logical memberships exposed to hooks and plugins retain ordinary Set behavior. */
export class LogicalSubscriptionSet extends Set {
	/** @type {Map<string, boolean> | undefined} */
	#direct;
	/** @type {string | undefined} */
	#recording;
	/** @type {Map<string, number> | undefined} */
	#asked;
	#settled = false;

	/** The connection is over and its memberships are released, see {@link accountClosedLogicalSubscriptions}. */
	get settled() { return #settled in this && this.#settled; }
	settle() { this.#settled = true; }

	/**
	 * Topics server code joined with `ws.subscribe()`, also while the socket has
	 * a subscription for them. They are delivered, but they grant nothing, count
	 * toward no cap and stay out of the close hook. A page can end only those of
	 * its own hook, see {@link joinedByServerCode}; the value says which are.
	 * Undefined while there are none, which keeps the other joins cheap.
	 * `Set` fills itself from an iterable before the field exists.
	 */
	get direct() { return #direct in this && this.#direct?.size ? this.#direct : undefined; }

	/** The topic whose change {@link subscribeRecorded} is making. */
	get recording() { return this.#recording; }
	set recording(topic) { this.#recording = topic; }

	/**
	 * @param {string} topic
	 * @param {boolean} [byHook] made while the subscribe hook decides the topic
	 * @returns {boolean} whether the socket did not receive the topic before
	 */
	addDirect(topic, byHook = false) {
		const received = receivesTopic(this, topic);
		(this.#direct ??= new Map()).set(topic, byHook);
		return !received;
	}

	/** @param {string} topic @returns {boolean} whether there was a direct join */
	deleteDirect(topic) { return this.#direct !== undefined && this.#direct.delete(topic); }

	/** A hook runs for the topic without a waiting subscribe. @param {string} topic */
	startHook(topic) { (this.#asked ??= new Map()).set(topic, (this.#asked.get(topic) ?? 0) + 1); }

	/** @param {string} topic */
	endHook(topic) {
		const runs = this.#asked?.get(topic) ?? 0;
		if (runs > 1) this.#asked.set(topic, runs - 1);
		// An empty Map would cost each connection about 190 bytes.
		else if (this.#asked?.delete(topic) && this.#asked.size === 0) this.#asked = undefined;
	}

	/** @param {string} topic @returns {boolean} whether {@link startHook} still holds for the topic */
	hookAsked(topic) { return this.#asked !== undefined && this.#asked.has(topic); }

	/**
	 * Whether server code joined the topic by itself. A join from the time the
	 * subscribe hook was deciding the topic is taken for one of that hook: it goes
	 * with the subscription.
	 * @param {string} topic
	 * @returns {boolean}
	 */
	joinedByServerCode(topic) { return this.#direct !== undefined && this.#direct.get(topic) === false; }

	add(topic) {
		assertSubscriptionTopic(topic);
		return super.add(topic);
	}

	[ADD_VALIDATED_TOPIC](topic) {
		const size = this.size;
		super.add(topic);
		return this.size !== size;
	}

	/** @returns {boolean} whether a logical membership went; a direct one goes as well */
	delete(topic) {
		this.deleteDirect(topic);
		return super.delete(topic);
	}

	/** Remove the logical membership and keep a direct one. @param {string} topic @returns {boolean} */
	deleteLogical(topic) { return super.delete(topic); }
}

// Capture each transport's raw subscribe method once (on the native prototype
// or on an own-method socket such as the in-memory simulator). Application
// instrumentation may replace the socket's public method without changing
// transport enrollment.
const transportSubscribe = new WeakMap();

/** On the prototype that the sockets of one endpoint share: the transport's own methods. */
export const RAW_SUBSCRIBE = Symbol.for('adapter-uws.raw-subscribe');
export const RAW_PUBLISH = Symbol.for('adapter-uws.raw-publish');

/** Carries the raw method on a socket that is guarded by itself. */
class GuardedSocket extends Stamp {
	#subscribe;
	/** @param {any} ws @param {Function} subscribe */
	constructor(ws, subscribe) { super(ws); this.#subscribe = subscribe; }
	/** @param {any} ws @returns {Function | undefined} */
	static raw(ws) { return ws == null ? undefined : ws[RAW_SUBSCRIBE] ?? (#subscribe in ws ? ws.#subscribe : undefined); }
}

function guardedSubscribe(topic) {
	if (isClosePending(this)) return false;
	assertSubscriptionTopic(topic);
	const subscribe = GuardedSocket.raw(this);
	if (!subscribe) throw withoutSocket('subscribe');
	const joined = subscribe.call(this, topic);
	if (joined) joinedDirectly(this, openUserData(this), topic);
	return joined;
}

export const GUARDED_SUBSCRIBE = Object.freeze({ value: guardedSubscribe, writable: true, configurable: true, enumerable: false });

/** Install the logical topic rule on a socket exposed to hooks. @param {any} ws */
export function guardSocketSubscribe(ws) {
	if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return;
	if (GuardedSocket.raw(ws)) return;
	if (Object.hasOwn(ws, 'subscribe')) {
		const own = ws.subscribe;
		if (own === guardedSubscribe || typeof own !== 'function') return;
		new GuardedSocket(ws, own);
	} else {
		const proto = Object.getPrototypeOf(ws);
		if (typeof proto?.subscribe !== 'function') return;
		if (!transportSubscribe.has(proto)) transportSubscribe.set(proto, proto.subscribe);
		new GuardedSocket(ws, transportSubscribe.get(proto));
	}
	Object.defineProperty(ws, 'subscribe', GUARDED_SUBSCRIBE);
}

const transportPublish = new WeakMap();

function guardedPublish(topic, message, isBinary, compress) {
	assertPublishTopic(topic);
	const publish = this?.[RAW_PUBLISH] ?? transportPublish.get(this);
	if (!publish) throw withoutSocket('publish');
	return publish.call(this, topic, message, isBinary, compress);
}

export const GUARDED_PUBLISH = Object.freeze({ value: guardedPublish, writable: true, configurable: true, enumerable: false });

/** Install the topic rules on raw APIs exposed to hooks. @param {any} ws */
export function guardSocketTopics(ws) {
	guardSocketSubscribe(ws);
	if (ws?.[RAW_PUBLISH] || transportPublish.has(ws)) return;
	const publish = ws?.publish;
	if (typeof publish !== 'function') return;
	// Resolve an inherited transport method once per socket, outside the
	// publish path. The captured function also marks this socket as guarded.
	transportPublish.set(ws, publish);
	Object.defineProperty(ws, 'publish', GUARDED_PUBLISH);
}

/** The transport alone subscribes to private cohort names. @param {any} ws @param {string} topic */
export function subscribeToCohort(ws, topic) {
	if (isClosePending(ws)) return false;
	const subscribe = GuardedSocket.raw(ws) ?? ws.subscribe;
	return subscribe.call(ws, topic);
}
