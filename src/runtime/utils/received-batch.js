import { isProxy } from 'node:util/types';
import { readPublishEpoch, resolvePublishEpoch } from '../replay-generation.js';
import { BATCH_HOIST_CAP } from '../wire.js';
import { collapseByCoalesceKey } from './backpressure.js';
import { isClosePending } from './close-frame.js';
import { completeSerializedEnvelope, envelopeData, resolveReceivedSeq, topicEpochValue, wrapBatchEnvelopes } from './epoch.js';
import { GAP_EVENT, isGapNotice, mistakesGapNotice } from './gap-notice.js';
import { esc } from './topic.js';
import { WS_CAPS } from './ws-symbols.js';

function prefix(topic, event) {
	return '{"topic":' + esc(topic) + ',"event":' + esc(event) + ',"data":';
}

// Capture destinations before running application code. A superseded entry's
// options and payload are never read. Validate all sequences before asking for
// data. Snapshot ordinary slots before toJSON can replace a later payload,
// but serialize each getter result before another getter can mutate it.
function prepare(receiver, messages, options, envelopePrefix) {
	const input = new Array(messages.length);
	for (let i = 0; i < input.length; i++) {
		const message = messages[i];
		const topic = message?.topic;
		const event = message?.event;
		if (typeof message !== 'object' || typeof topic !== 'string' || typeof event !== 'string') {
			throw new TypeError('Topic/event names must be strings.');
		}
		input[i] = { message, topic, event, coalesceKey: message.coalesceKey };
	}
	const defaultCompress = options?.compress === true;
	const entries = collapseByCoalesceKey(input);
	const events = new Array(entries.length);
	for (let i = 0; i < entries.length; i++) {
		const { message, topic, event } = entries[i];
		const o = message.options;
		const seq = resolveReceivedSeq(o?.seq);
		const epoch = resolvePublishEpoch(o?.epoch);
		const jitterMs = o?.jitterMs;
		const compress = o?.compress;
		events[i] = {
			topic, event, seq, epoch, jitterMs,
			compress: compress === undefined ? defaultCompress : compress === true,
			env: '', cache: null
		};
	}
	for (const entry of entries) {
		const slot = isProxy(entry.message) ? undefined : Object.getOwnPropertyDescriptor(entry.message, 'data');
		entry.slot = slot && Object.hasOwn(slot, 'value') ? slot : null;
	}
	for (let i = 0; i < events.length; i++) {
		const item = events[i];
		const { message, slot } = entries[i];
		item.env = envelopePrefix(item.topic, item.event) + envelopeData(slot ? slot.value : message.data);
	}
	for (const item of events) {
		item.epoch = item.seq === null ? null : item.epoch ?? readPublishEpoch(receiver, item.topic, topicEpochValue);
		item.env = completeSerializedEnvelope(item.env, item.seq, item.jitterMs, item.epoch);
	}
	return events;
}

// Set by `ask`, so an event nobody asked about has no such property.
function isObserved(events) { return events[0].settlement !== undefined; }

function markAccepted(events) {
	for (const item of events) item.accepted = true;
}

function framesFor(events, hoist, surface, ends, observed) {
	let topic = hoist ? events[0].topic : null;
	let event = hoist ? events[0].event : null;
	let compress = true;
	const envelopes = new Array(events.length);
	for (let i = 0; i < events.length; i++) {
		const item = events[i];
		if (item.topic !== topic) topic = event = null;
		else if (item.event !== event) event = null;
		if (!item.compress) compress = false;
		envelopes[i] = item.env;
	}
	const frames = wrapBatchEnvelopes(envelopes, topic, event, ends);
	if (surface.checkFrame) for (const frame of frames) surface.checkFrame(frame);
	const { armed } = surface.authorization;
	return {
		frames, compress,
		caches: armed ? frames.map(() => surface.authorization.cache()) : null,
		// The events of each frame, for a recipient that leaves one of their topics
		// and for an observer that is told which of them went out.
		parts: armed || (ends && observed) ? frames.map((_frame, i) => events.slice(i && ends[i - 1], ends[i])) : null
	};
}

// Only broadcast on the first topic if all subscribers share the whole
// batch and its encoding.
function sharedEncoding(peers, first, topics) {
	let hoist;
	for (const ws of peers) {
		try {
			if (topics) {
				let count = 0;
				for (const topic of topics) if (ws.isSubscribed(topic)) count++;
				if (!count) continue;
				if (count !== topics.size) return null;
			} else if (!ws.isSubscribed(first)) continue;
			const caps = ws.getUserData()[WS_CAPS];
			if (!caps?.has('batch')) return null;
			const wantsHoist = !topics && caps.has(BATCH_HOIST_CAP);
			if (hoist !== undefined && hoist !== wantsHoist) return null;
			hoist = wantsHoist;
		} catch { return null; }
	}
	return hoist ?? false;
}

function broadcast(events, hoist, surface, observed) {
	const { frames, compress } = framesFor(events, hoist, surface);
	let delivered = false;
	for (const frame of frames) {
		if (surface.publish(events[0].topic, frame, compress)) delivered = true;
	}
	if (delivered && observed) markAccepted(events);
	surface.outcome?.(delivered);
	return delivered;
}

// A native publish on the first topic reaches exactly the intended audience
// if every topic has the same size and every first-topic member holds the
// rest.
function publishedLayout(surface, first, topics) {
	const { connections, capCounts } = surface;
	const total = connections.size;
	if (!total) return 'empty';
	if (!topics && !surface.authorization.armed && capCounts.count('batch') === total) {
		const hoist = capCounts.count(BATCH_HOIST_CAP);
		if (!hoist || hoist === total) return hoist ? 'hoist' : 'regular';
	}
	const count = surface.subscribers(first);
	if (topics) {
		for (const topic of topics) {
			if (topic !== first && surface.subscribers(topic) !== count) return null;
		}
	}
	if (!count) return 'empty';
	return layoutForPeers(surface.members?.(first) ?? connections, first, topics, count) ?? null;
}

function layoutForPeers(peers, first, topics, count) {
	let layout;
	let matched = 0;
	for (const ws of peers) {
		try {
			if (!ws.isSubscribed(first)) continue;
			if (topics) {
				for (const topic of topics) if (topic !== first && !ws.isSubscribed(topic)) return null;
			}
			const caps = ws.getUserData()[WS_CAPS];
			if (!caps?.has('batch')) return null;
			const encoding = !topics && caps.has(BATCH_HOIST_CAP) ? 'hoist' : 'regular';
			layout = layout && layout !== encoding ? 'mixed' : encoding;
			matched++;
		} catch {
			// A closed socket can still be in the walk. Only the complete
			// native count below can authorize sharing the frame.
			continue;
		}
	}
	return matched === count ? layout : undefined;
}

function otherTopics(events, first) {
	let topics = null;
	for (const item of events) if (item.topic !== first) (topics ??= new Set([first])).add(item.topic);
	return topics;
}

// Another worker sends the frame without the name of its event.
const isNotice = ({ topic, event, env }) => (event === undefined || event === GAP_EVENT) && isGapNotice(topic, env);

function canShareBatch(messages, surface) {
	const first = messages[0].topic;
	return publishedLayout(surface, first, otherTopics(messages, first)) !== null;
}

// These entries have already been stamped, charged and recorded for replay.
// Check memberships here, after serializers and publication hooks have run.
function publishBatchFrames(events, surface, observed) {
	const first = events[0].topic;
	const topics = otherTopics(events, first);
	const layout = surface.publish && !events.some(isNotice) ? publishedLayout(surface, first, topics) : 'mixed';
	if (layout === 'empty') {
		surface.outcome?.(false);
		return false;
	}
	if (layout === null) {
		let delivered = false;
		for (const item of events) {
			const result = surface.publish(item.topic, item.env, item.compress);
			surface.outcome?.(result);
			if (result) {
				delivered = true;
				if (observed) item.accepted = true;
			}
		}
		return delivered;
	}
	if (layout !== 'mixed' && !surface.authorization.armed && !surface.individual?.()) {
		return broadcast(events, layout === 'hoist', surface, observed);
	}
	return sendToPeers(events, surface, surface.candidates(first, topics), first, topics, true, observed);
}

function fanout(events, surface, observed) {
	const first = events[0].topic;
	let topics = null;
	for (const item of events) {
		surface.capture(item);
		if (item.topic !== first) (topics ??= new Set([first])).add(item.topic);
	}

	// Keep the native single-topic broadcast independent of the room size.
	const native = surface.publish && !surface.authorization.armed && !events.some(isNotice);
	if (native) {
		const count = surface.connections.size;
		const capable = surface.capCounts.count('batch');
		if (count && capable === 0) {
			for (const item of events) {
				const result = surface.publish(item.topic, item.env, item.compress);
				surface.outcome?.(result);
				if (result && observed) item.accepted = true;
			}
			return;
		}
		if (!topics && capable === count) {
			const hoist = surface.capCounts.count(BATCH_HOIST_CAP);
			if (hoist === 0 || hoist === count) return broadcast(events, hoist > 0, surface, observed);
		}
	}

	const peers = surface.candidates(first, topics);
	if (native) {
		const hoist = sharedEncoding(peers, first, topics);
		if (hoist !== null) return broadcast(events, hoist, surface, observed);
	}

	return sendToPeers(events, surface, peers, first, topics, false, observed);
}

function sendToPeers(events, surface, peers, first, topics, published, observed) {
	// Reuse both encodings of the complete batch. A partial subscriber gets
	// only its own ordered slice. Never retain all possible topic subsets.
	let regular;
	let hoisted;
	let delivered = false;
	const notice = events.some(isNotice);
	for (const ws of peers) {
		if (isClosePending(ws)) continue;
		let userData;
		try { userData = ws.getUserData(); } catch { continue; }
		const caps = userData[WS_CAPS];
		// As with a single notice, the topic counts as told.
		const leaveOut = notice && mistakesGapNotice(userData);
		let partial = false;
		if (published && topics) {
			try {
				for (const topic of topics) {
					if (!ws.isSubscribed(topic)) { partial = true; break; }
				}
			} catch { continue; }
		}
		if (!caps?.has('batch') || partial) {
			// A policy deciding one individual frame can unsubscribe the
			// recipient before the next one.
			for (const item of events) {
				try { if (!ws.isSubscribed(item.topic)) continue; } catch { break; }
				if (leaveOut && isNotice(item)) { delivered = true; continue; }
				if (surface.authorization.armed) item.cache ??= surface.authorization.cache();
				const status = surface.send(ws, userData, item.env, item.compress, item.cache, !published, item.topic);
				if (status !== 2 || published) delivered = true;
				if (observed && status !== 2) item.accepted = true;
			}
			continue;
		}
		let visible = events;
		try {
			if (topics && !published) {
				const subset = events.filter(item => ws.isSubscribed(item.topic));
				if (!subset.length) continue;
				if (subset.length < events.length) visible = subset;
			} else if (!ws.isSubscribed(first)) continue;
		} catch { continue; }
		if (leaveOut) {
			delivered = true;
			visible = visible.filter(item => !isNotice(item));
			if (!visible.length) continue;
		}
		const hoist = caps.has(BATCH_HOIST_CAP);
		let view;
		if (visible !== events) view = framesFor(visible, hoist, surface, [], observed);
		else if (hoist) view = hoisted ??= framesFor(events, true, surface, [], observed);
		else view = regular ??= framesFor(events, false, surface, [], observed);
		for (let i = 0; i < view.frames.length; i++) {
			const status = surface.send(ws, userData, view.frames[i], view.compress, view.caches?.[i], !published, view.parts?.[i]);
			if (status !== 2 || published) delivered = true;
			if (observed && status !== 2) markAccepted(view.parts[i]);
		}
	}
	surface.outcome?.(delivered);
	return delivered;
}

/**
 * Receive already-admitted JSON events. Every surface supplies its own
 * transport and resume buffer. Even a nested call from a delivery policy
 * queues just the completed envelopes, never the caller's mutable messages.
 */
export function createBatchDelivery(receiver, authorization) {
	const surface = { ...receiver, authorization };
	const { envelopePrefix = prefix, observer } = surface;

	// Ask the delivery observer about each event, as serialized: a message
	// getter may have reused one object for all of them. `rest` closes an
	// envelope that is not stamped yet. `local` drops what was refused and
	// `settle` reports the rest, each once; both cost one read when nobody was
	// asked. A caller on a hot path asks only when an observer is there.
	function ask(events, rest = '') {
		if (!observer?.armed) return;
		for (const item of events) {
			item.settlement = null;
			item.settlement = observer.askEnvelope(item.topic, item.env + rest, surface.recipients(item.topic));
		}
	}
	function local(events) {
		return isObserved(events) ? events.filter(item => item.settlement !== false) : events;
	}
	function settle(events) {
		// A batch that failed to serialize has no events yet.
		if (events[0]?.settlement === undefined) return;
		for (const item of events) observer.settle(item.topic, item.settlement, item.accepted === true);
	}
	function receiveBatch(events) {
		try {
			ask(events);
			const own = local(events);
			if (own.length > 0) fanout(own, surface, isObserved(events));
		} finally {
			settle(events);
		}
	}
	function deliverReceivedBatch(messages, options) {
		if (!Array.isArray(messages) || messages.length === 0) return;
		const operation = authorization.begin();
		try {
			const events = prepare(this, messages, options, envelopePrefix);
			if (authorization.deciding) authorization.deferOperation(() => receiveBatch(events));
			else receiveBatch(events);
		} finally {
			authorization.finish(operation);
		}
	}
	return {
		receive: deliverReceivedBatch,
		ask,
		settle,
		canShare: messages => canShareBatch(messages, surface),
		publish(events) {
			if (!isObserved(events)) return publishBatchFrames(events, surface, false);
			const own = local(events);
			return own.length > 0 && publishBatchFrames(own, surface, true);
		}
	};
}
