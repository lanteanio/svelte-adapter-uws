// The topic decision for the standalone `resume` frame.
//
// The frame is CLIENT-NAMED: the client supplies every topic in
// `lastSeenSeqs`, and the app's resume hook typically answers each one with
// that topic's replay history, which is the most any client-named lane serves.
// It installs no membership, so the decision here is the whole gate:
//
// - every posture: the wire name rules (the topic alphabet and the `__`
//   system-topic guard), and a plugin-owned namespace only when the connection
//   already holds it;
// - whenever any authorization is in force - the app exports a subscribe
//   authorization hook, or wire-subscribe authorization is armed in either
//   mode - only a topic the connection already holds with confirmed membership,
//   that is one a completed authorization installed;
// - open access (no authorization hook, gate off): any topic that passes the
//   name rules, since a subscribe to it would be admitted as well.
//
// The app's subscribe hook is deliberately NOT consulted for a topic the
// connection does not hold. Nothing is subscribed on this path, so whatever the
// hook does besides deciding (a presence join, a counter) would stand with no
// membership and no unsubscribe to undo it, and every await before the resume
// hook opens a window in which a revocation goes unseen. A client recovers a
// topic it does not hold yet by subscribing with `recover`, which authorizes
// and subscribes in one step.
//
// Synchronous on purpose: the surfaces call it immediately before the resume
// hook, so the membership it reads is the membership the hook is called under.
// One function for all three surfaces, so the dev server and the test server
// cannot drift looser than production.

import { isValidWireTopic } from './topic.js';
import { deniesWireSystemTopicSubscribe } from './subscribe-policy.js';
import { WS_SUBSCRIPTIONS, isPluginOwnedTopic, membershipUnconfirmed } from './ws-symbols.js';

/**
 * @typedef {object} ResumeAuthorizationInput
 * @property {any} ud - the connection's userData
 * @property {Record<string, unknown>} seqs - the frame's `lastSeenSeqs`
 * @property {Record<string, unknown> | undefined} epochs - the frame's `lastSeenEpochs`
 * @property {boolean} allowNonAscii - the surface's `allowNonAsciiTopics`
 * @property {boolean} allowSystem - the surface's `allowSystemTopicSubscribe`
 * @property {boolean} authorizationInForce - the app exports a subscribe
 *   authorization hook, or wire-subscribe authorization is armed; a plugin's
 *   side-effect hook does not count
 */

/**
 * @typedef {object} ResumeAuthorization
 * @property {Record<string, unknown>} seqs - the authorized subset of `lastSeenSeqs`
 *   (the frame's own object when nothing was dropped)
 * @property {Record<string, unknown> | undefined} epochs - the authorized subset
 *   of `lastSeenEpochs`, keyed only by topics that survived in `seqs`
 * @property {Array<[string, string]>} refused - `[topic, reason]` for each
 *   refused `lastSeenSeqs` key, in frame order, so the surface can tell the client
 */

/**
 * Authorize the topics a standalone `resume` frame names.
 *
 * @param {ResumeAuthorizationInput} input
 * @returns {ResumeAuthorization}
 */
export function authorizeResumeTopics({ ud, seqs, epochs, allowNonAscii, allowSystem, authorizationInForce }) {
	const subs = ud[WS_SUBSCRIPTIONS];
	const keys = Object.keys(seqs);
	/** @type {Set<string>} */
	const kept = new Set();
	/** @type {Array<[string, string]>} */
	const refused = [];
	for (let i = 0; i < keys.length; i++) {
		const topic = keys[i];
		if (!isValidWireTopic(topic, allowNonAscii) || deniesWireSystemTopicSubscribe({ allowSystem, topic })) {
			refused.push([topic, 'INVALID_TOPIC']);
			continue;
		}
		// Membership an in-flight hook installed is not authority until that
		// attempt completes.
		if (subs instanceof Set && subs.has(topic) && !membershipUnconfirmed(ud, topic)) {
			kept.add(topic);
			continue;
		}
		if (authorizationInForce || isPluginOwnedTopic(topic)) {
			refused.push([topic, 'FORBIDDEN']);
			continue;
		}
		kept.add(topic);
	}
	return {
		seqs: keepOnly(seqs, keys, kept),
		epochs: epochs === undefined ? undefined : keepOnly(epochs, Object.keys(epochs), kept),
		refused
	};
}

/**
 * The entries of `map` whose key is in `kept`, in their original order. The
 * frame's own object when every key survives, so an unrefused resume hands the
 * hook exactly what the client sent; otherwise a null-prototype copy, because
 * the keys are client-supplied and `__proto__` must stay an ordinary key.
 *
 * @param {Record<string, unknown>} map
 * @param {string[]} mapKeys
 * @param {Set<string>} kept
 * @returns {Record<string, unknown>}
 */
function keepOnly(map, mapKeys, kept) {
	let whole = true;
	for (let i = 0; i < mapKeys.length; i++) {
		if (!kept.has(mapKeys[i])) { whole = false; break; }
	}
	if (whole) return map;
	/** @type {Record<string, unknown>} */
	const out = Object.create(null);
	for (let i = 0; i < mapKeys.length; i++) {
		if (kept.has(mapKeys[i])) out[mapKeys[i]] = map[mapKeys[i]];
	}
	return out;
}

/**
 * The `__replay:{topic}` `denied` event for a resume key the server refused.
 * The protocol's terminal answer for a recovery the server will not serve: the
 * client drops that topic's resume offset and re-snapshots it instead of
 * believing the `resumed` ack covered it. Rides the budgeted control lane on
 * every surface, like every other answer the client asked for.
 *
 * @param {string} topic
 * @param {string} code
 * @returns {string}
 */
export function replayDeniedFrame(topic, code) {
	return '{"topic":' + JSON.stringify('__replay:' + topic) + ',"event":"denied","data":{"code":' + JSON.stringify(code) + '}}';
}
