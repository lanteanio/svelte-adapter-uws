import { isValidWireTopic } from './topic.js';

/** Trusted server code may use well-formed Unicode topic names. @param {unknown} topic */
export function assertSubscriptionTopic(topic) {
	if (!isValidWireTopic(topic, true)) throw new TypeError('Invalid WebSocket subscription topic');
}

/** Logical memberships exposed to hooks and plugins retain ordinary Set behavior. */
export class LogicalSubscriptionSet extends Set {
	add(topic) {
		assertSubscriptionTopic(topic);
		return super.add(topic);
	}
}

// Capture each native prototype's method once. Application instrumentation may
// replace the socket's public method without changing transport enrollment.
const transportSubscribe = new WeakMap();

function guardedSubscribe(topic) {
	assertSubscriptionTopic(topic);
	return transportSubscribe.get(Object.getPrototypeOf(this)).call(this, topic);
}

const SUBSCRIBE = Object.freeze({ value: guardedSubscribe, writable: true, configurable: true, enumerable: false });

/** Install the logical topic rule on the native socket exposed to hooks. @param {any} ws */
export function guardSocketSubscribe(ws) {
	const proto = Object.getPrototypeOf(ws);
	if (typeof proto?.subscribe !== 'function') return;
	if (!transportSubscribe.has(proto)) transportSubscribe.set(proto, proto.subscribe);
	Object.defineProperty(ws, 'subscribe', SUBSCRIBE);
}

/** The transport alone subscribes to private cohort names. @param {any} ws @param {string} topic */
export function subscribeToCohort(ws, topic) {
	const subscribe = transportSubscribe.get(Object.getPrototypeOf(ws)) ?? ws.subscribe;
	return subscribe.call(ws, topic);
}
