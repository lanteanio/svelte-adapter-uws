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
		if (!caps?.has('batch')) {
			// A policy deciding one individual frame can unsubscribe the
			// recipient before the next one.
			for (const item of events) {
				try { if (!ws.isSubscribed(item.topic)) continue; } catch { break; }
				if (surface.authorization.armed) item.cache ??= surface.authorization.cache();
				if (surface.send(ws, userData, item.env, item.compress, item.cache) !== 2) delivered = true;
			}
			continue;
		}
		let visible = events;
		try {
			if (topics) {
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
			if (surface.send(ws, userData, frame, compress, cache) !== 2) delivered = true;
		}
	}
	surface.outcome?.(delivered);
}

/**
 * Receive already-admitted JSON events. Every surface supplies its own
 * transport and resume buffer. Even a nested call from a delivery policy
 * queues just the completed envelopes, never the caller's mutable messages.
 */
export function createReceivedBatchDelivery(receiver, authorization) {
	const surface = { ...receiver, authorization };
	const { envelopePrefix = prefix } = surface;
	return function deliverReceivedBatch(messages, options) {
		if (!Array.isArray(messages) || messages.length === 0) return;
		const operation = authorization.begin();
		try {
			const events = prepare(this, messages, options, envelopePrefix);
			if (authorization.deciding) authorization.deferOperation(() => fanout(events, surface));
			else fanout(events, surface);
		} finally {
			authorization.finish(operation);
		}
	};
}
