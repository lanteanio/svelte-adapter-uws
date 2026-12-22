// The topic decision for the standalone `resume` frame.
//
// The frame is CLIENT-NAMED: the client supplies every topic in
// `lastSeenSeqs`, and the app's resume hook typically answers each one with
// that topic's replay history, which is the most any client-named lane serves.
// The frame installs no membership. Each key is decided once, in frame order:
//
// - a topic the connection already holds with confirmed membership is served:
//   a completed authorization installed it, and the connection already
//   receives it live. Checked before the name rules, because server code may
//   subscribe a connection to a name the client alphabet refuses;
// - a malformed name, or a `__` one under the system-topic guard (which
//   leaves registered plugin channels to the rule below), is refused;
// - while any authorization is in force - wire-subscribe authorization armed,
//   or any truthy `subscribe` / `subscribeBatch` export, a plugin's own or a
//   non-function export included because subscribe lanes fail closed on it -
//   and always for a plugin-owned namespace, the key is KEPT: the next
//   subscribe frame naming the topic takes it, and recovers it through the lane
//   that authorizes the topic, holds live frames back and installs the
//   membership when that frame has a ref and no `recover` field. A refusal that
//   asks for the subscribe again (RATE_LIMITED, BATCH_OVERFLOW) hands it back
//   for the retry; any other outcome uses it up;
// - otherwise (open access) the key is served.
//
// Both served and kept keys must carry a valid non-negative safe integer
// offset; any other value is filtered out so the `resume` hook only sees
// valid numeric offsets, and surfaces skip invoking the hook when no keys
// survive (while still sending `resumed`).
//
// Deferring rather than asking the app's subscribe hook here: nothing is
// subscribed on this path, so a hook run here would leave whatever it does
// besides deciding (a presence join) standing with no membership behind it.
// And deferring rather than refusing: a client that sends this frame before
// its resubscribe - the order older bundled clients use - still gets its gap
// filled, authorized and in order, by that resubscribe, or by the retry of a
// resubscribe the server asked it to send again.
//
// Synchronous on purpose: the surfaces call it immediately before the resume
// hook, so the membership it reads is the membership the hook is called under.
// One function for all three surfaces, so the dev server and the test server
// cannot drift from production.

import { isValidWireTopic } from './topic.js';
import { deniesWireSystemTopicSubscribe } from './subscribe-policy.js';
import { WS_SUBSCRIPTIONS, WS_RESUME_OFFSETS, isPluginOwnedTopic, hasMatchingPrefixSubscribeGate, membershipUnconfirmed } from './ws-symbols.js';

/**
 * The map each kept entry was recorded in. A refusal hands an entry back to
 * that map, so one that lands after a later resume frame replaced it changes
 * nothing on the connection.
 *
 * @type {WeakMap<object, Map<string, { offset: number, epoch: number | undefined }>>}
 */
const KEPT_IN = new WeakMap();

/**
 * @typedef {object} ResumeAuthorizationInput
 * @property {any} ud - the connection's userData
 * @property {Record<string, unknown>} seqs - the frame's `lastSeenSeqs`
 * @property {Record<string, unknown> | undefined} epochs - the frame's `lastSeenEpochs`
 * @property {boolean} allowNonAscii - the surface's `allowNonAsciiTopics`
 * @property {boolean} allowSystem - the surface's `allowSystemTopicSubscribe`
 * @property {boolean} authorizationInForce - wire-subscribe authorization is
 *   armed, or the app exports any truthy `subscribe` / `subscribeBatch`
 */

/**
 * @typedef {object} ResumeAuthorization
 * @property {Record<string, number>} seqs - the served subset of `lastSeenSeqs`,
 *   a fresh plain object containing only non-negative safe integers
 * @property {Record<string, number> | undefined} epochs - integer
 *   `lastSeenEpochs` values for served topics
 * @property {Array<[string, string]>} refused - `[topic, reason]` for each
 *   refused key, in frame order, so the surface can tell the client
 */

/**
 * Whether a client-supplied `lastSeenSeqs` value is a valid resume offset: a
 * non-negative safe integer. Applied identically to keys served immediately to
 * the `resume` hook and keys kept on the connection for a later subscribe.
 *
 * @param {unknown} value
 * @returns {value is number}
 */
function isValidResumeOffset(value) {
	return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;
}

/**
 * Decide the keys of a standalone `resume` frame. Served keys are returned;
 * deferred keys are recorded on the connection for its next subscribes.
 *
 * @param {ResumeAuthorizationInput} input
 * @returns {ResumeAuthorization}
 */
export function authorizeResumeTopics({ ud, seqs, epochs, allowNonAscii, allowSystem, authorizationInForce }) {
	const subs = ud[WS_SUBSCRIPTIONS];
	const keys = Object.keys(seqs);
	/** @type {string[]} */
	const served = [];
	/** @type {Record<string, number>} */
	const servedSeqs = {};
	/** @type {Array<[string, string]>} */
	const refused = [];
	/** @type {Map<string, { offset: number, epoch: number | undefined }> | undefined} */
	let deferred;
	for (let i = 0; i < keys.length; i++) {
		const topic = keys[i];
		const offset = seqs[topic];
		// Membership an in-flight hook installed is not authority until that
		// attempt completes.
		if (subs instanceof Set && subs.has(topic) && !membershipUnconfirmed(ud, topic)) {
			if (isValidResumeOffset(offset)) {
				const normalized = offset === 0 ? 0 : offset;
				served.push(topic);
				Object.defineProperty(servedSeqs, topic, { value: normalized, enumerable: true, writable: true, configurable: true });
			}
			continue;
		}
		if (!isValidWireTopic(topic, allowNonAscii) || deniesWireSystemTopicSubscribe({ allowSystem, topic })) {
			refused.push([topic, 'INVALID_TOPIC']);
			continue;
		}
		if (authorizationInForce || isPluginOwnedTopic(topic) || hasMatchingPrefixSubscribeGate(topic)) {
			// Only a valid non-negative safe integer offset is kept, as numbers:
			// nothing else the client sent stays on the connection.
			if (isValidResumeOffset(offset)) {
				const normalized = offset === 0 ? 0 : offset;
				const epoch = readResumeEpoch(epochs, topic);
				if (deferred === undefined) deferred = new Map();
				const entry = { offset: normalized, epoch };
				KEPT_IN.set(entry, deferred);
				deferred.set(topic, entry);
			}
			continue;
		}
		if (isValidResumeOffset(offset)) {
			const normalized = offset === 0 ? 0 : offset;
			served.push(topic);
			Object.defineProperty(servedSeqs, topic, { value: normalized, enumerable: true, writable: true, configurable: true });
		}
	}
	// Each frame replaces what the previous one deferred: it is the client's
	// current statement of what it last saw. The 8 KiB control-frame ceiling
	// bounds how many keys one frame can name, and so the size of this map.
	ud[WS_RESUME_OFFSETS] = deferred;
	return {
		seqs: servedSeqs,
		epochs: epochs === undefined ? undefined : pickResumeEpochs(epochs, served),
		refused
	};
}

/**
 * Take the recovery a resume frame deferred to this topic. The next subscribe
 * frame naming the topic takes it, so a refused subscribe leaves nothing behind
 * for a later one to recover from, unless the refusal hands it back with
 * {@link returnDeferredRecover}. The map stays on the connection once it is
 * empty, so a hand-back still reaches it until a later resume frame replaces it.
 *
 * @param {any} ud - the connection's userData
 * @param {string} topic
 * @returns {{ offset: unknown, epoch: unknown } | undefined}
 */
export function takeDeferredRecover(ud, topic) {
	const deferred = ud?.[WS_RESUME_OFFSETS];
	if (deferred === undefined) return undefined;
	const recover = deferred.get(topic);
	if (recover === undefined) return undefined;
	deferred.delete(topic);
	return recover;
}

/**
 * Take the deferred recoveries for every topic a subscribe-batch frame names,
 * under the same rule as {@link takeDeferredRecover}.
 *
 * @param {any} ud - the connection's userData
 * @param {unknown[]} topics - the frame's topics, as sent
 * @returns {Map<string, { offset: unknown, epoch: unknown }> | null}
 */
export function takeDeferredRecovers(ud, topics) {
	const deferred = ud?.[WS_RESUME_OFFSETS];
	if (deferred === undefined || deferred.size === 0) return null;
	/** @type {Map<string, { offset: unknown, epoch: unknown }> | null} */
	let taken = null;
	for (let i = 0; i < topics.length; i++) {
		const topic = topics[i];
		if (typeof topic !== 'string') continue;
		const recover = takeDeferredRecover(ud, topic);
		if (recover === undefined) continue;
		if (taken === null) taken = new Map();
		taken.set(topic, recover);
	}
	return taken;
}

/**
 * Hand a taken recovery back when its subscribe was refused with a reason that
 * asks the client to send the subscribe again: `RATE_LIMITED` (a per-connection
 * bound, or an app hook throttling) or `BATCH_OVERFLOW`. The retry then
 * recovers from it. Any other reason leaves it taken. It goes back into the
 * map it was taken from, so when a resume frame arrived meanwhile, that newer
 * statement stands.
 *
 * @param {string} topic
 * @param {{ offset: unknown, epoch: unknown } | undefined} recover - what the frame took for the topic
 * @param {unknown} reason - the refusal reason sent for the topic
 */
export function returnDeferredRecover(topic, recover, reason) {
	if (recover === undefined || (reason !== 'RATE_LIMITED' && reason !== 'BATCH_OVERFLOW')) return;
	const kept = KEPT_IN.get(recover);
	if (kept === undefined || kept.has(topic)) return;
	kept.set(topic, /** @type {{ offset: number, epoch: number | undefined }} */ (recover));
}

/**
 * Read an own integer epoch under the same rule for served and kept topics.
 * @param {Record<string, unknown> | undefined} epochs
 * @param {string} topic
 * @returns {number | undefined}
 */
function readResumeEpoch(epochs, topic) {
	if (epochs === undefined || !Object.hasOwn(epochs, topic)) return undefined;
	const epoch = epochs[topic];
	return Number.isInteger(epoch) ? /** @type {number} */ (epoch) : undefined;
}

/**
 * Copy the integer epochs for served topics into a plain object. Define each
 * property so an existing subscription named `__proto__` stays an ordinary key.
 * @param {Record<string, unknown>} epochs
 * @param {string[]} topics
 * @returns {Record<string, number>}
 */
function pickResumeEpochs(epochs, topics) {
	/** @type {Record<string, number>} */
	const out = {};
	for (let i = 0; i < topics.length; i++) {
		const topic = topics[i];
		const epoch = readResumeEpoch(epochs, topic);
		if (epoch === undefined) continue;
		Object.defineProperty(out, topic, { value: epoch, enumerable: true, writable: true, configurable: true });
	}
	return out;
}

/**
 * The `__replay:{topic}` `denied` event for a resume key the server refused.
 * The protocol's terminal answer for a recovery the server will not serve: the
 * client drops that topic's resume offset and re-snapshots it instead of
 * believing the `resumed` ack covered it. Rides the budgeted control channel on
 * every surface, like every other answer the client asked for.
 *
 * @param {string} topic
 * @param {string} code
 * @returns {string}
 */
export function replayDeniedFrame(topic, code) {
	return '{"topic":' + JSON.stringify('__replay:' + topic) + ',"event":"denied","data":{"code":' + JSON.stringify(code) + '}}';
}

/**
 * The `__replay:{topic}` `truncated` event: the client did not get everything
 * it missed, so it drops the topic's resume offset and loads the topic again.
 *
 * @param {string} topic
 * @returns {string}
 */
export function replayTruncatedFrame(topic) {
	return '{"topic":' + JSON.stringify('__replay:' + topic) + ',"event":"truncated","data":null}';
}

/**
 * Build the `resumed` acknowledgement frame for a recognized `resume`.
 * Echoes `ref` when the client supplied a valid correlation id (a string or
 * finite safe integer); omits it otherwise so unkeyed resumes keep the exact
 * `{"type":"resumed"}` shape.
 *
 * @param {unknown} [ref]
 * @returns {string}
 */
export function resumedFrame(ref) {
	if (typeof ref === 'string') return '{"type":"resumed","ref":' + JSON.stringify(ref) + '}';
	if (typeof ref === 'number' && Number.isSafeInteger(ref)) return '{"type":"resumed","ref":' + ref + '}';
	return '{"type":"resumed"}';
}
