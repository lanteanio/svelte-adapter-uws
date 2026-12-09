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
import { WS_ANNOUNCED_SHARED_IDS, WS_CAPS, WS_SHARED_COHORTS, WS_SUBSCRIPTIONS, isSettledSubscriptionRegistry } from '../utils.js';
import { MAX_ANNOUNCED_WIRE_IDS, WIRE_ID_BATCH_CAP, WIRE_ID_BATCH_CHUNK_SIZE, wireIdAnnounce, wireIdBatchFrame, wireIdRetireFrame } from '../wire.js';
import { REPLAY_GENERATION_CAP } from '../replay-generation.js';
import { counters, sharedTopics, topicSubscriberCounts, MAX_SHARED_TOPIC_PREFIXES, registerSharedTopicPrefix, registerSharedCodecPrefixes, matchSharedTopicPrefix } from './state.js';

export { MAX_SHARED_TOPIC_PREFIXES, registerSharedTopicPrefix, registerSharedCodecPrefixes, matchSharedTopicPrefix };
import { sendControl, CONTROL_DELIVERED, CONTROL_REFUSED, CONTROL_GONE } from './control-egress.js';
import { wireStatePoisoned } from './wire-state.js';
import { acquireSharedWireId, getSharedWireId, releaseSharedWireId, acquireSharedJsonCohort, releaseSharedJsonCohort, sharedCohortRefs } from './shared-wire-id.js';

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
 * Eagerly prune an emptied `sharedTopics` entry once both its cohort refcounts
 * and logical subscriber count have dropped to zero.
 * @param {string} topic
 */
export function pruneSharedTopic(topic) {
	if (sharedCohortRefs(topic) === 0 && (topicSubscriberCounts.get(topic) || 0) === 0) {
		sharedTopics.delete(topic);
	}
}

/**
 * Release every shared JSON-cohort reference held by a closing connection and
 * eagerly prune any emptied `sharedTopics` entries.
 * @param {any} ud - ws.getUserData()
 */
export function releaseSharedJsonCohorts(ud) {
	const set = jsonCohortMembers.get(ud);
	if (!set) return;
	for (const topic of set) {
		releaseSharedJsonCohort(topic);
		pruneSharedTopic(topic);
	}
	set.clear();
	jsonCohortMembers.delete(ud);
}

/**
 * Plan LRU evictions of unsubscribed entries from `announced` so adding
 * `newEntries` keeps `announced.size <= MAX_ANNOUNCED_WIRE_IDS`. Does not
 * mutate `announced` so callers can commit only after the control send succeeds.
 * @param {Map<string, number> | undefined} announced
 * @param {Set<string> | undefined} cohorts
 * @param {number} newEntries
 * @param {Set<string> | null} excludeTopics
 * @returns {{ topics: string[], ids: number[] }}
 */
function planAnnouncedEvictions(announced, cohorts, newEntries, excludeTopics) {
	/** @type {string[]} */
	const topics = [];
	/** @type {number[]} */
	const ids = [];
	if (!announced) return { topics, ids };
	let excess = announced.size + newEntries - MAX_ANNOUNCED_WIRE_IDS;
	if (excess <= 0) return { topics, ids };
	for (const [oldTopic, oldId] of announced) {
		if (excess <= 0) break;
		if (cohorts && cohorts.has(oldTopic)) continue;
		if (excludeTopics && excludeTopics.has(oldTopic)) continue;
		topics.push(oldTopic);
		ids.push(oldId);
		excess--;
	}
	return { topics, ids };
}

/**
 * Commit one binary-cohort subscription after its wire-id has been announced
 * (or skipped on re-entry because the client already holds the live id).
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud
 * @param {string} topic
 * @param {number} id
 * @param {{ bin: string, binEpoch: string, json: string, jsonEpoch: string }} names
 * @param {boolean} wantsEpoch
 */
function commitBinaryCohort(ws, ud, topic, id, names, wantsEpoch) {
	let announced = ud[WS_ANNOUNCED_SHARED_IDS];
	if (!announced) { announced = new Map(); ud[WS_ANNOUNCED_SHARED_IDS] = announced; }
	announced.delete(topic);
	announced.set(topic, id);
	let cohorts = ud[WS_SHARED_COHORTS];
	if (!cohorts) { cohorts = new Set(); ud[WS_SHARED_COHORTS] = cohorts; }
	cohorts.add(topic);
	leaveJsonCohortRef(ud, topic);
	const targetBin = wantsEpoch ? names.binEpoch : names.bin;
	const otherBin = wantsEpoch ? names.bin : names.binEpoch;
	try { ws.unsubscribe(names.json); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(names.jsonEpoch); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(otherBin); } catch { counters.closedWsAborts++; }
	try { subscribeToCohort(ws, targetBin); } catch { counters.closedWsAborts++; }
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
	const names = isEntry ? entryOrCap : cohortTopics(topic);
	const { bin, binEpoch, json, jsonEpoch } = names;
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
			const announced = ud[WS_ANNOUNCED_SHARED_IDS];
			if (announced && announced.has(topic)) {
				const curId = announced.get(topic);
				announced.delete(topic);
				announced.set(topic, curId);
			}
			try { ws.unsubscribe(otherBin); } catch { counters.closedWsAborts++; }
			try { subscribeToCohort(ws, targetBin); } catch { counters.closedWsAborts++; }
			return;
		}
		const id = acquireSharedWireId(topic);
		const announced = ud[WS_ANNOUNCED_SHARED_IDS];
		if (announced !== undefined && announced.get(topic) === id) {
			// Still-live shared ID already announced to this socket; skip re-announce.
			commitBinaryCohort(ws, ud, topic, id, names, wantsEpoch);
			return;
		}
		const staleId = announced !== undefined ? announced.get(topic) : undefined;
		const evict = planAnnouncedEvictions(announced, held, staleId === undefined ? 1 : 0, new Set([topic]));
		const wantsBatch = caps.has(WIRE_ID_BATCH_CAP);
		/** @type {number[] | null} */
		let retireIds = null;
		if (wantsBatch) {
			if (staleId !== undefined) (retireIds ??= []).push(staleId);
			if (evict.ids.length > 0) {
				if (retireIds === null) retireIds = evict.ids;
				else for (let i = 0; i < evict.ids.length; i++) retireIds.push(evict.ids[i]);
			}
		}
		const frame = wantsBatch && retireIds !== null && retireIds.length > 0
			? wireIdBatchFrame([[topic, id]], retireIds)
			: wireIdAnnounce(topic, id);
		const sent = sendControl(ws, frame);
		if (sent !== CONTROL_DELIVERED) {
			releaseSharedWireId(topic);
			if (sent === CONTROL_REFUSED && !isClosePending(ws) && !(subs && isSettledSubscriptionRegistry(subs))) {
				try { ws.unsubscribe(otherJson); } catch { counters.closedWsAborts++; }
				try { if (subscribeToCohort(ws, targetJson)) joinJsonCohortRef(ud, topic); } catch { counters.closedWsAborts++; }
			}
			pruneSharedTopic(topic);
			return;
		}
		if (announced !== undefined) {
			for (let i = 0; i < evict.topics.length; i++) announced.delete(evict.topics[i]);
		}
		commitBinaryCohort(ws, ud, topic, id, names, wantsEpoch);
	} else {
		const held = ud[WS_SHARED_COHORTS];
		if (held && held.delete(topic)) {
			const retiredId = releaseSharedWireId(topic);
			try { ws.unsubscribe(bin); } catch { counters.closedWsAborts++; }
			try { ws.unsubscribe(binEpoch); } catch { counters.closedWsAborts++; }
			if (retiredId !== undefined) {
				const announced = ud[WS_ANNOUNCED_SHARED_IDS];
				if (announced && announced.get(topic) === retiredId) announced.delete(topic);
				if (!isClosePending(ws) && caps && caps.has(WIRE_ID_BATCH_CAP)) {
					sendControl(ws, wireIdRetireFrame([retiredId]));
				}
			}
			if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
				pruneSharedTopic(topic);
				return;
			}
		}
		try { ws.unsubscribe(otherJson); } catch { counters.closedWsAborts++; }
		try { if (subscribeToCohort(ws, targetJson)) joinJsonCohortRef(ud, topic); } catch { counters.closedWsAborts++; }
	}
}

/**
 * Subscribe a connection to multiple shared cohorts at once, coalescing new
 * binary wire-id announcements (and any LRU retirements) into prefix-compressed
 * `wire-id-batch` control frames for `wire.id.batch:1` peers. Legacy peers
 * receive individual `wire-id` frames via {@link joinSharedCohort}. On a
 * backpressure drop (`CONTROL_REFUSED`), every entry in the dropped chunk rolls
 * back cleanly to its JSON cohort.
 *
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 * @param {Array<{ topic: string, entry: { capability: string, bin: string, binEpoch: string, json: string, jsonEpoch: string } }>} items
 */
export function joinSharedCohortsBatch(ws, ud, items) {
	if (items.length === 0 || isClosePending(ws)) return;
	const subs = ud[WS_SUBSCRIPTIONS];
	if (subs && isSettledSubscriptionRegistry(subs)) return;
	const caps = ud[WS_CAPS];
	if (!caps || !caps.has(WIRE_ID_BATCH_CAP)) {
		for (let i = 0; i < items.length; i++) {
			joinSharedCohort(ws, ud, items[i].topic, items[i].entry);
		}
		return;
	}
	const wantsEpoch = caps.has(REPLAY_GENERATION_CAP);
	/** @type {Set<string>} */
	const seen = new Set();
	/** @type {Array<{ topic: string, id: number, entry: { capability: string, bin: string, binEpoch: string, json: string, jsonEpoch: string }, staleId: number | undefined }>} */
	const pending = [];
	const announced = ud[WS_ANNOUNCED_SHARED_IDS];
	const held = ud[WS_SHARED_COHORTS];
	const releasePending = (fromIndex) => {
		for (let j = fromIndex; j < pending.length; j++) {
			releaseSharedWireId(pending[j].topic);
			pruneSharedTopic(pending[j].topic);
		}
	};
	for (let i = 0; i < items.length; i++) {
		if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
			releasePending(0);
			return;
		}
		const { topic, entry } = items[i];
		if (seen.has(topic)) continue;
		seen.add(topic);
		if (!caps.has(entry.capability) || wireStatePoisoned(ud, entry.capability) || (held && held.has(topic))) {
			joinSharedCohort(ws, ud, topic, entry);
			if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
				releasePending(0);
				return;
			}
			continue;
		}
		const liveId = getSharedWireId(topic);
		if (liveId !== undefined && announced !== undefined && announced.get(topic) === liveId) {
			const id = acquireSharedWireId(topic);
			commitBinaryCohort(ws, ud, topic, id, entry, wantsEpoch);
			continue;
		}
		const id = acquireSharedWireId(topic);
		const staleId = announced !== undefined ? announced.get(topic) : undefined;
		pending.push({ topic, id, entry, staleId });
	}
	if (pending.length === 0) return;

	const pendingTopics = new Set(pending.map((p) => p.topic));
	for (let start = 0; start < pending.length; start += WIRE_ID_BATCH_CHUNK_SIZE) {
		if (isClosePending(ws) || (subs && isSettledSubscriptionRegistry(subs))) {
			releasePending(start);
			return;
		}
		const end = Math.min(start + WIRE_ID_BATCH_CHUNK_SIZE, pending.length);
		const count = end - start;
		/** @type {Array<[string, number]>} */
		const pairs = new Array(count);
		/** @type {number[]} */
		const retireIds = [];
		let newTopics = 0;
		for (let i = 0; i < count; i++) {
			const item = pending[start + i];
			pairs[i] = [item.topic, item.id];
			if (item.staleId !== undefined) retireIds.push(item.staleId);
			else newTopics++;
		}
		const currentAnnounced = ud[WS_ANNOUNCED_SHARED_IDS];
		const evict = planAnnouncedEvictions(currentAnnounced, ud[WS_SHARED_COHORTS], newTopics, pendingTopics);
		for (let i = 0; i < evict.ids.length; i++) retireIds.push(evict.ids[i]);
		const frame = (pairs.length === 1 && retireIds.length === 0)
			? wireIdAnnounce(pairs[0][0], pairs[0][1])
			: wireIdBatchFrame(pairs, retireIds.length > 0 ? retireIds : null);
		const sent = sendControl(ws, frame);
		if (sent === CONTROL_DELIVERED) {
			if (currentAnnounced !== undefined) {
				for (let i = 0; i < evict.topics.length; i++) currentAnnounced.delete(evict.topics[i]);
			}
			for (let i = start; i < end; i++) {
				const item = pending[i];
				commitBinaryCohort(ws, ud, item.topic, item.id, item.entry, wantsEpoch);
			}
		} else {
			const fallbackJson = sent === CONTROL_REFUSED && !isClosePending(ws) && !(subs && isSettledSubscriptionRegistry(subs));
			for (let i = start; i < end; i++) {
				const item = pending[i];
				releaseSharedWireId(item.topic);
				if (fallbackJson) {
					const targetJson = wantsEpoch ? item.entry.jsonEpoch : item.entry.json;
					const otherJson = wantsEpoch ? item.entry.json : item.entry.jsonEpoch;
					try { ws.unsubscribe(otherJson); } catch { counters.closedWsAborts++; }
					try { if (subscribeToCohort(ws, targetJson)) joinJsonCohortRef(ud, item.topic); } catch { counters.closedWsAborts++; }
				}
				pruneSharedTopic(item.topic);
			}
			if (sent === CONTROL_GONE) {
				for (let i = end; i < pending.length; i++) {
					releaseSharedWireId(pending[i].topic);
					pruneSharedTopic(pending[i].topic);
				}
				return;
			}
		}
	}
}

/**
 * Remove a connection from all cohorts of a shared topic, release its binary-
 * cohort wire-id reference if it held one, eagerly prune emptied `sharedTopics`
 * entries, and retire any reclaimed dead ID for `wire.id.batch:1` peers.
 * @param {import('uWebSockets.js').WebSocket<any>} ws
 * @param {any} ud - ws.getUserData()
 * @param {string} topic
 * @param {{ bin: string, binEpoch: string, json: string, jsonEpoch: string }} [entry]
 * @param {boolean} [deferRetire] - when true, return the retired id instead of emitting `wire-id-retire` immediately
 * @returns {number | undefined} retired dead shared wire-id, if reclaiming the last ref
 */
export function leaveSharedCohort(ws, ud, topic, entry, deferRetire = false) {
	const { bin, binEpoch, json, jsonEpoch } = entry ?? cohortTopics(topic);
	try { ws.unsubscribe(bin); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(binEpoch); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(json); } catch { counters.closedWsAborts++; }
	try { ws.unsubscribe(jsonEpoch); } catch { counters.closedWsAborts++; }
	let retiredId;
	const cohorts = ud[WS_SHARED_COHORTS];
	if (cohorts && cohorts.delete(topic)) retiredId = releaseSharedWireId(topic);
	leaveJsonCohortRef(ud, topic);
	pruneSharedTopic(topic);
	if (retiredId !== undefined) {
		const announced = ud[WS_ANNOUNCED_SHARED_IDS];
		if (announced && announced.get(topic) === retiredId) announced.delete(topic);
		const subs = ud[WS_SUBSCRIPTIONS];
		if (!deferRetire && !isClosePending(ws) && !(subs && isSettledSubscriptionRegistry(subs)) && ud[WS_CAPS]?.has(WIRE_ID_BATCH_CAP)) {
			sendControl(ws, wireIdRetireFrame([retiredId]));
		}
	}
	return retiredId;
}
