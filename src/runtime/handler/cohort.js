// Cohort membership for shared binary fan-out. A topic published through a
// `shared: true` stateless codec splits its subscribers into two uWS cohort topics
// so one publish is two native app.publish calls instead of a per-connection walk:
// binary-capable clients receive the byte-identical 0x03 frame on `topic\0bin`,
// JSON-only clients receive the envelope on `topic\0json`. The logical `topic` stays
// the WS_SUBSCRIPTIONS anchor (and still carries any ordinary, non-shared publish);
// each client is on `topic` plus exactly one cohort. `\0` can never appear in a user
// topic (isValidWireTopic rejects control bytes), so a cohort name cannot collide
// with a real topic, and the cohort subscriptions are deliberately kept out of
// WS_SUBSCRIPTIONS - they are a transport detail, not logical membership.

import { subscribeToCohort } from '../utils/subscription-topics.js';
import { isClosePending } from '../utils/close-frame.js';
import { WS_CAPS, WS_SHARED_COHORTS, WS_SUBSCRIPTIONS, isSettledSubscriptionRegistry } from '../utils.js';
import { wireIdAnnounce } from '../wire.js';
import { REPLAY_GENERATION_CAP } from '../replay-generation.js';
import { counters, MAX_SHARED_TOPIC_PREFIXES, registerSharedTopicPrefix, registerSharedCodecPrefixes, matchSharedTopicPrefix } from './state.js';

export { MAX_SHARED_TOPIC_PREFIXES, registerSharedTopicPrefix, registerSharedCodecPrefixes, matchSharedTopicPrefix };
import { sendControl, CONTROL_DELIVERED, CONTROL_REFUSED } from './control-egress.js';
import { wireStatePoisoned } from './wire-state.js';
import { acquireSharedWireId, releaseSharedWireId, acquireSharedJsonCohort, releaseSharedJsonCohort } from './shared-wire-id.js';

/** Per-connection set of shared topics currently in a JSON cohort. @type {WeakMap<object, Set<string>>} */
const jsonCohortMembers = new WeakMap();

function joinJsonCohortRef(ud, topic) {
	let set = jsonCohortMembers.get(ud);
	if (!set) { set = new Set(); jsonCohortMembers.set(ud, set); }
	if (set.has(topic)) return;
	set.add(topic);
	acquireSharedJsonCohort(topic);
}

function leaveJsonCohortRef(ud, topic) {
	const set = jsonCohortMembers.get(ud);
	if (set && set.delete(topic)) releaseSharedJsonCohort(topic);
}

/**
 * Release every shared JSON-cohort reference held by a closing connection.
 * @param {any} ud - ws.getUserData()
 */
export function releaseSharedJsonCohorts(ud) {
	const set = jsonCohortMembers.get(ud);
	if (!set) return;
	for (const topic of set) releaseSharedJsonCohort(topic);
	set.clear();
	jsonCohortMembers.delete(ud);
}

/**
 * The cohort topic names for a shared logical topic: legacy and `seq.epoch:1`
 * variants for both binary and JSON fan-out.
 * @param {string} topic
 * @returns {{ bin: string, binEpoch: string, json: string, jsonEpoch: string }}
 */
export function cohortTopics(topic) {
	return {
		bin: topic + '\0bin',
		binEpoch: topic + '\0bin4',
		json: topic + '\0json',
		jsonEpoch: topic + '\0json4'
	};
}

/**
 * Build a cached shared-topic registry entry holding the codec capability and
 * all four precomputed cohort topic strings (legacy and `seq.epoch:1` for
 * binary and JSON). Stored once in `sharedTopics` at promotion so hot-path
 * publishes and cohort joins/leaves do zero per-call string allocations.
 * @param {string} topic
 * @param {string} capability
 * @returns {{ capability: string, bin: string, binEpoch: string, json: string, jsonEpoch: string }}
 */
export function createSharedTopicEntry(topic, capability) {
	return {
		capability,
		bin: topic + '\0bin',
		binEpoch: topic + '\0bin4',
		json: topic + '\0json',
		jsonEpoch: topic + '\0json4'
	};
}

/**
 * Subscribe a connection to the cohort matching its capabilities for a shared topic,
 * exactly once per (connection, topic). A binary-capable, un-poisoned connection is
 * announced the topic's server-wide wire-id and joins the binary cohort (`binEpoch`
 * when it advertised `seq.epoch:1`, else `bin`); everyone else joins the matching
 * JSON cohort (`jsonEpoch` or `json`). A dropped announce demotes the connection to
 * its JSON cohort and releases the id reference it would have held.
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 * @param {string} topic
 * @param {string | { capability: string, bin: string, binEpoch: string, json: string, jsonEpoch: string }} entryOrCap
 */
export function joinSharedCohort(ws, ud, topic, entryOrCap) {
	if (isClosePending(ws)) return;
	const subs = ud[WS_SUBSCRIPTIONS];
	if (subs && isSettledSubscriptionRegistry(subs)) return;
	const isEntry = typeof entryOrCap === 'object' && entryOrCap !== null;
	const capability = isEntry ? entryOrCap.capability : entryOrCap;
	const { bin, binEpoch, json, jsonEpoch } = isEntry ? entryOrCap : cohortTopics(topic);
	const caps = ud[WS_CAPS];
	const wantsEpoch = Boolean(caps && caps.has(REPLAY_GENERATION_CAP));
	const targetBin = wantsEpoch ? binEpoch : bin;
	const otherBin = wantsEpoch ? bin : binEpoch;
	const targetJson = wantsEpoch ? jsonEpoch : json;
	const otherJson = wantsEpoch ? json : jsonEpoch;
	if (caps && caps.has(capability) && !wireStatePoisoned(ud, capability)) {
		const held = ud[WS_SHARED_COHORTS];
		if (held && held.has(topic)) {
			// Already holds the shared wire-id ref; migrate between legacy and
			// epoch binary cohorts if a re-sent hello toggled `seq.epoch:1`.
			try { ws.unsubscribe(otherBin); } catch { counters.closedWsAborts++; }
			try { subscribeToCohort(ws, targetBin); } catch { counters.closedWsAborts++; }
			return;
		}
		const id = acquireSharedWireId(topic);
		const sent = sendControl(ws, wireIdAnnounce(topic, id));
		if (sent !== CONTROL_DELIVERED) {
			releaseSharedWireId(topic);
			if (sent === CONTROL_REFUSED && !isClosePending(ws) && !(subs && isSettledSubscriptionRegistry(subs))) {
				try { ws.unsubscribe(otherJson); } catch { counters.closedWsAborts++; }
				try { if (subscribeToCohort(ws, targetJson)) joinJsonCohortRef(ud, topic); } catch { counters.closedWsAborts++; }
			}
			return;
		}
		let cohorts = ud[WS_SHARED_COHORTS];
		if (!cohorts) { cohorts = new Set(); ud[WS_SHARED_COHORTS] = cohorts; }
		cohorts.add(topic);
		leaveJsonCohortRef(ud, topic);
		try { ws.unsubscribe(json); } catch { counters.closedWsAborts++; }
		try { ws.unsubscribe(jsonEpoch); } catch { counters.closedWsAborts++; }
		try { ws.unsubscribe(otherBin); } catch { counters.closedWsAborts++; }
		try { subscribeToCohort(ws, targetBin); } catch { counters.closedWsAborts++; }
	} else {
		const held = ud[WS_SHARED_COHORTS];
		if (held && held.delete(topic)) {
			releaseSharedWireId(topic);
			try { ws.unsubscribe(bin); } catch { counters.closedWsAborts++; }
			try { ws.unsubscribe(binEpoch); } catch { counters.closedWsAborts++; }
		}
		try { ws.unsubscribe(otherJson); } catch { counters.closedWsAborts++; }
		try { if (subscribeToCohort(ws, targetJson)) joinJsonCohortRef(ud, topic); } catch { counters.closedWsAborts++; }
	}
}

/**
 * Remove a connection from all cohorts of a shared topic and release its binary-
 * cohort wire-id reference if it held one.
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 * @param {string} topic
 * @param {{ bin: string, binEpoch: string, json: string, jsonEpoch: string }} [entry]
 */
export function leaveSharedCohort(ws, ud, topic, entry) {
	const { bin, binEpoch, json, jsonEpoch } = entry ?? cohortTopics(topic);
	try { ws.unsubscribe(bin); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(binEpoch); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(json); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(jsonEpoch); } catch { counters.closedWsAborts++; }
	const cohorts = ud[WS_SHARED_COHORTS];
	if (cohorts && cohorts.delete(topic)) releaseSharedWireId(topic);
	leaveJsonCohortRef(ud, topic);
}
