import { isProxy } from 'node:util/types';
import { readPublishEpoch, resolvePublishEpoch } from '../replay-generation.js';
import { BATCH_HOIST_CAP } from '../wire.js';
import { collapseByCoalesceKey } from './backpressure.js';
import { isClosePending } from './close-frame.js';
import { completeSerializedEnvelope, envelopeData, resolveReceivedSeq, topicEpochValue, wrapBatchEnvelopes } from './epoch.js';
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

function framesFor(events, hoist, surface, ends) {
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
	const caches = surface.authorization.armed ? frames.map(() => surface.authorization.cache()) : null;
	return { frames, compress, caches, ends };
}

// Only broadcast on the first topic if all subscribers share the whole
// batch and its encoding. Check native memberships too, including sockets
// joined through ws.subscribe outside the logical subscription index.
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

function broadcast(events, hoist, surface) {
	const { frames, compress } = framesFor(events, hoist, surface);
	let delivered = false;
	for (const frame of frames) {
		if (surface.publish(events[0].topic, frame, compress)) delivered = true;
	}
	surface.outcome?.(delivered);
	return delivered;
}

// A native publish on the first topic reaches exactly the intended audience
// if every topic has the same size and every first-topic member holds the
// rest. A subscription made on the socket itself need not be in the index.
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
	const peers = surface.members?.(first) ?? connections;
	const layout = layoutForPeers(peers, first, topics, count);
	// A direct join can leave the index short, even with equal logical and
	// native counts. Check the actual sockets before sharing an encoding.
	if (layout !== undefined) return layout;
	if (peers === connections) return null;
	return layoutForPeers(connections, first, topics, count) ?? null;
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

function canShareBatch(messages, surface) {
	const first = messages[0].topic;
	return publishedLayout(surface, first, otherTopics(messages, first)) !== null;
}

// These entries have already been stamped, charged and recorded for replay.
// Check memberships here, after serializers and publication hooks have run.
function publishBatchFrames(events, surface) {
	const first = events[0].topic;
	const topics = otherTopics(events, first);
	const layout = surface.publish ? publishedLayout(surface, first, topics) : 'mixed';
	if (layout === 'empty') {
		surface.outcome?.(false);
		return false;
	}
	if (layout === null) {
		let delivered = false;
		for (const item of events) {
			const result = surface.publish(item.topic, item.env, item.compress);
			surface.outcome?.(result);
			if (result) delivered = true;
		}
		return delivered;
	}
	if (layout !== 'mixed' && !surface.authorization.armed && !surface.individual?.()) {
		return broadcast(events, layout === 'hoist', surface);
	}
	return sendToPeers(events, surface, surface.candidates(first, topics), first, topics, true);
}

function fanout(events, surface) {
	const first = events[0].topic;
	let topics = null;
	for (const item of events) {
		surface.capture(item);
		if (item.topic !== first) (topics ??= new Set([first])).add(item.topic);
	}

	// Keep the native single-topic broadcast independent of the room size.
	const native = surface.publish && !surface.authorization.armed;
	if (native) {
		const count = surface.connections.size;
		const capable = surface.capCounts.count('batch');
		if (count && capable === 0) {
			for (const item of events) {
				const result = surface.publish(item.topic, item.env, item.compress);
				surface.outcome?.(result);
			}
			return;
		}
		if (!topics && capable === count) {
			const hoist = surface.capCounts.count(BATCH_HOIST_CAP);
			if (hoist === 0 || hoist === count) return broadcast(events, hoist > 0, surface);
		}
	}

	const peers = surface.candidates(first, topics);
	if (native) {
		const hoist = sharedEncoding(peers, first, topics);
		if (hoist !== null) return broadcast(events, hoist, surface);
	}

	return sendToPeers(events, surface, peers, first, topics);
}

function sendToPeers(events, surface, peers, first, topics, published = false) {
	// Reuse both encodings of the complete batch. A partial subscriber gets
	// only its own ordered slice. Never retain all possible topic subsets.
	let regular;
	let hoisted;
	let delivered = false;
	for (const ws of peers) {
		if (isClosePending(ws)) continue;
		let userData;
		try { userData = ws.getUserData(); } catch { continue; }
		const caps = userData[WS_CAPS];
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
				if (surface.authorization.armed) item.cache ??= surface.authorization.cache();
				if (surface.send(ws, userData, item.env, item.compress, item.cache, !published) !== 2 || published) delivered = true;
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
		const hoist = caps.has(BATCH_HOIST_CAP);
		let view;
		if (visible !== events) view = framesFor(visible, hoist, surface, []);
		else if (hoist) view = hoisted ??= framesFor(events, true, surface, []);
		else view = regular ??= framesFor(events, false, surface, []);
		for (let i = 0; i < view.frames.length; i++) {
			let frame = view.frames[i];
			let compress = view.compress;
			let cache = view.caches?.[i];
			if (i > 0) {
				// An earlier frame's policy can withdraw a membership. Rebuild
				// just this frame from the original bytes, keeping other topics.
				const start = view.ends[i - 1];
				const end = view.ends[i];
				const remaining = [];
				try {
					for (let j = start; j < end; j++) {
						if (ws.isSubscribed(visible[j].topic)) remaining.push(visible[j]);
					}
				} catch { break; }
				if (!remaining.length) continue;
				if (remaining.length !== end - start) {
					// Removing events can only shrink the original frame.
					const filtered = framesFor(remaining, hoist, surface);
					frame = filtered.frames[0];
					compress = filtered.compress;
					cache = filtered.caches?.[0];
				}
			}
			if (surface.send(ws, userData, frame, compress, cache, !published) !== 2 || published) delivered = true;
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
	const { envelopePrefix = prefix } = surface;
	function deliverReceivedBatch(messages, options) {
		if (!Array.isArray(messages) || messages.length === 0) return;
		const operation = authorization.begin();
		try {
			const events = prepare(this, messages, options, envelopePrefix);
			if (authorization.deciding) authorization.deferOperation(() => fanout(events, surface));
			else fanout(events, surface);
		} finally {
			authorization.finish(operation);
		}
	}
	return {
		receive: deliverReceivedBatch,
		canShare: messages => canShareBatch(messages, surface),
		publish: events => publishBatchFrames(events, surface)
	};
}
