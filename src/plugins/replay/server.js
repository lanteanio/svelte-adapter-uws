/**
 * Replay plugin for svelte-adapter-uws.
 *
 * Bridges the gap between SSR data loading and WebSocket client connect.
 * Messages published through the replay buffer are stored with a sequence
 * number so clients connecting after SSR can request a replay of anything
 * they missed.
 *
 * Zero impact on the adapter core - this is a standalone module that
 * wraps the existing platform.publish() and platform.send() APIs.
 *
 * MULTI-TENANT NOTE
 * The replay buffer is keyed by the topic name verbatim. In a single-
 * process multi-tenant deployment, two tenants publishing to the same
 * topic name share the SAME replay buffer; tenant A's reconnects can
 * pick up tenant B's messages. Apps must namespace topic names with
 * tenant scope. Same recommendation for the `presence`, `groups`, and
 * `cursor` plugins.
 *
 * CLUSTER NOTE
 * The buffer is per-worker memory, so `createReplay` refuses to run in a
 * multi-worker runtime; the shared-backend replay in
 * svelte-adapter-uws-extensions is the clustered form.
 *
 * @module svelte-adapter-uws/plugins/replay
 */

import { workerData } from 'node:worker_threads';
import { randomU32 } from '../../runtime/runtime.js';
import { describeKind } from '../_shared/value-kind.js';
import { readPluginOptions } from '../_shared/options.js';

/** The keys createReplay reads; anything else draws one unknown-key warning. */
const REPLAY_OPTION_KEYS = new Set(['size', 'maxTopics']);

const TOPIC_PREFIX = '__replay:';

/**
 * @typedef {Object} ReplayOptions
 * @property {number} [size=1000] - Max messages per topic in the ring buffer
 * @property {number} [maxTopics=100] - Max number of topics to track (least recently used topic evicted on overflow)
 */

/**
 * @typedef {Object} BufferedMessage
 * @property {number} seq - Sequence number
 * @property {string} topic - Topic name
 * @property {string} event - Event name
 * @property {unknown} data - Event payload
 */

/**
 * @typedef {Object} ReplayRead
 * @property {BufferedMessage[]} events - Buffered messages after the cursor, oldest first
 * @property {number} seq - The topic's current sequence number
 * @property {number} epoch - The topic's current generation
 * @property {boolean} complete - True only when `events` is every message after the cursor
 */

/**
 * @typedef {Object} ReplayBuffer
 * @property {(platform: import('../../index.js').Platform, topic: string, event: string, data?: unknown) => boolean} publish -
 *   Publish a message through the buffer. Stores it with a sequence number, then
 *   calls platform.publish() as normal. Returns the result of platform.publish().
 * @property {(topic: string) => number} seq -
 *   Get the current sequence number for a topic. Returns 0 if no messages have
 *   been published to this topic. Use this in your load() function to pass the
 *   current position to the client.
 * @property {(topic: string) => number} currentEpoch -
 *   Get the generation of a topic's sequence space. It changes whenever the
 *   topic's sequence restarts (the topic is evicted, cleared, or the process
 *   restarts), so a cursor that carries it next to its seq can tell a
 *   restarted sequence from the one it was read from.
 * @property {(topic: string) => number} cachedEpoch -
 *   Synchronous read of the same generation. Identical to currentEpoch here;
 *   backends whose generation lives in a remote store answer it from cache.
 * @property {(topic: string, since: number, epoch?: number) => BufferedMessage[] | null} since -
 *   Get all buffered messages for a topic after a given sequence number.
 *   Returns an empty array if the sequence is current or the topic has no buffer.
 *   With `epoch`, returns null when it is not the topic's current generation.
 * @property {(topic: string, sinceSeq: number, epoch?: number) => ReplayRead} read -
 *   Read the run after a cursor together with the topic's current seq and
 *   generation, and whether that run is the complete recovery of the cursor.
 * @property {(ws: any, topic: string, sinceSeq: number, platform: import('../../index.js').Platform, reqId?: number | string, epoch?: number) => void} replay -
 *   Send buffered messages to a single connection. Call this when a client
 *   subscribes with a sequence number to fill the gap. Sends each missed
 *   message to `__replay:{topic}` with the sequence number embedded, then
 *   an end marker. The client uses these to reconstruct missed state. An
 *   `epoch` that is not the topic's current generation sends no messages
 *   and a truncated end marker.
 * @property {() => void} clear -
 *   Clear all buffers and reset all sequence numbers.
 * @property {(topic: string) => void} clearTopic -
 *   Clear the buffer and reset the sequence number for a single topic.
 */

/**
 * Create a replay buffer.
 *
 * @param {ReplayOptions} [options]
 * @returns {ReplayBuffer}
 *
 * @example
 * ```js
 * // src/lib/server/replay.js - shared instance
 * import { createReplay } from 'svelte-adapter-uws/plugins/replay';
 * export const replay = createReplay({ size: 500 });
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js
 * import { replay } from '$lib/server/replay';
 *
 * export function message(ws, { data, platform }) {
 *   const msg = JSON.parse(Buffer.from(data).toString());
 *
 *   // Client requests replay after SSR
 *   if (msg.type === 'replay') {
 *     // Authorize before replaying: the buffer is identity-blind and
 *     // hands any topic's history to whoever names it. Only replay
 *     // topics this connection passed the subscribe gate for - without
 *     // the check, a client can read every topic's buffered history.
 *     if (!ws.isSubscribed(msg.topic)) return;
 *     replay.replay(ws, msg.topic, msg.since, platform);
 *     return;
 *   }
 * }
 * ```
 *
 * @example
 * ```js
 * // +page.server.js
 * import { replay } from '$lib/server/replay';
 *
 * export async function load({ platform }) {
 *   const messages = await db.getRecentMessages();
 *   return { messages, seq: replay.seq('chat') };
 * }
 * ```
 *
 * @example
 * ```js
 * // +page.server.js (form action that publishes)
 * import { replay } from '$lib/server/replay';
 *
 * export const actions = {
 *   send: async ({ request, platform }) => {
 *     const data = Object.fromEntries(await request.formData());
 *     const msg = await db.createMessage(data);
 *     replay.publish(platform, 'chat', 'created', msg);
 *   }
 * };
 * ```
 */
export function createReplay(options = {}) {
	// null means "not set" for every option, as in the adapter's own config.
	options = readPluginOptions(options, {
		factory: 'createReplay',
		types: 'ReplayOptions in svelte-adapter-uws/plugins/replay',
		known: REPLAY_OPTION_KEYS
	});
	// The buffer and its sequence counter live in this worker's memory. In a
	// multi-worker runtime every worker would hold a divergent history and a
	// divergent counter for the same topic, so a resuming client gap-fills
	// against whichever worker answers - refusing at creation turns that
	// silent divergence into a startup error with the fix in hand.
	if (Number.isInteger(workerData?.totalWorkers) && workerData.totalWorkers > 1) {
		throw new Error(
			'replay: the in-memory replay buffer is per-worker, so a multi-worker ' +
			'runtime serves divergent histories for the same topic. Use the ' +
			'shared-backend replay from svelte-adapter-uws-extensions, or run a ' +
			'single worker.'
		);
	}
	if (options.size !== undefined) {
		if (typeof options.size !== 'number' || options.size < 1 || !Number.isInteger(options.size)) {
			throw new Error(`replay: size must be a positive integer, got ${describeKind(options.size)}`);
		}
	}
	if (options.maxTopics !== undefined) {
		if (typeof options.maxTopics !== 'number' || options.maxTopics < 1 || !Number.isInteger(options.maxTopics)) {
			throw new Error(`replay: maxTopics must be a positive integer, got ${describeKind(options.maxTopics)}`);
		}
	}

	const maxSize = options.size || 1000;
	const maxTopics = options.maxTopics || 100;

	/**
	 * Per-topic state: sequence counter + ring buffer + the generation of
	 * that sequence.
	 * @type {Map<string, { seq: number, epoch: number, buf: BufferedMessage[], start: number, len: number }>}
	 */
	const topics = new Map();

	// Generation tokens. A topic without state reports `vacantEpoch`, and the
	// state a publish creates inherits it, so a cursor read while the topic
	// was empty (seq 0) still matches once the first message lands. Every
	// time a topic's state is dropped its sequence restarts, so the vacant
	// token advances: the dropped topic, now vacant, no longer matches any
	// cursor taken from it. The advance also moves every other vacant topic,
	// which only turns their seq-0 cursors into a gap; a false gap costs a
	// reload, a missed one serves a foreign history. Tokens are a counter from
	// a counter passed through a permutation keyed per instance: the counter
	// never repeats within an instance (short of 2^32 restarts), the keyed
	// permutation keeps two tokens from revealing how many topics restarted
	// between them, and two instances, such as a process and its restart,
	// share a token only by a 2^-32 chance. Keys and start come from the
	// runtime RNG, so a seeded harness reproduces them.
	const roundKeys = [randomU32(), randomU32(), randomU32(), randomU32()];
	let restarts = randomU32();
	/**
	 * Four-round Feistel permutation of a 32-bit counter: a bijection, so
	 * distinct counters give distinct tokens.
	 * @param {number} n
	 * @returns {number}
	 */
	function token(n) {
		let l = n >>> 16, r = n & 0xffff;
		for (let i = 0; i < 4; i++) {
			const k = roundKeys[i];
			const f = (Math.imul(r ^ k, 0x45d9f3b) >>> 16) ^ (k >>> 16);
			const next = l ^ (f & 0xffff);
			l = r;
			r = next;
		}
		return ((l << 16) | r) >>> 0;
	}
	let vacantEpoch = token(restarts);

	// The platform the last publish went through, so a drop outside publish
	// (clear, clearTopic) can still repudiate the transport-level offsets
	// clients recorded for the topic. Unset until something was published,
	// and nothing can be dropped before that.
	/** @type {import('../../index.js').Platform | null} */
	let lastPlatform = null;

	/**
	 * Record that a topic's sequence restarted. Advances the vacant token past
	 * every token issued so far, and mints the topic a fresh transport epoch,
	 * so a resume hook comparing
	 * `platform.topicEpoch(topic)` cold-rehydrates instead of gap-filling
	 * against the new sequence.
	 * @param {string} topic
	 * @param {import('../../index.js').Platform | null} platform
	 */
	function restarted(topic, platform) {
		restarts = (restarts + 1) >>> 0;
		vacantEpoch = token(restarts);
		if (platform !== null && typeof platform.bumpTopicEpoch === 'function') {
			try { platform.bumpTopicEpoch(topic); } catch { /* best effort: the replay epoch still moved */ }
		}
	}

	/** @type {Map<string, null>} - LRU order (first key = least recently used, last = most recently used) */
	const topicOrder = new Map();

	/**
	 * Touch a topic in the LRU order without creating it. Call this from read
	 * operations (seq, since, replay) so topics under active use are not evicted
	 * while cold topics with earlier creation times are still around.
	 * @param {string} topic
	 */
	function touchTopic(topic) {
		if (!topics.has(topic)) return;
		topicOrder.delete(topic);
		topicOrder.set(topic, null);
	}

	/**
	 * Get or create topic state. Touches the LRU order so recently accessed topics
	 * are not evicted before cold ones.
	 * @param {string} topic
	 * @param {import('../../index.js').Platform | null} platform
	 */
	function getTopic(topic, platform) {
		let state = topics.get(topic);
		if (!state) {
			// The generation a cursor read while this topic was empty carries.
			// Captured before the eviction below advances the vacant token, so
			// making room for this topic does not invalidate its own cursors.
			const inherited = vacantEpoch;
			// Evict least-recently-used topic if at capacity
			if (topics.size >= maxTopics) {
				const lru = topicOrder.keys().next().value;
				if (lru !== undefined) {
					const evicted = topics.get(lru);
					topics.delete(lru);
					topicOrder.delete(lru);
					if (evicted) restarted(lru, platform);
				}
			}
			state = { seq: 0, epoch: inherited, buf: new Array(maxSize), start: 0, len: 0 };
			topics.set(topic, state);
			topicOrder.set(topic, null);
		} else {
			// Move to most-recently-used end so this topic is evicted last
			topicOrder.delete(topic);
			topicOrder.set(topic, null);
		}
		return state;
	}

	/**
	 * Push a message into the ring buffer.
	 * @param {{ seq: number, buf: BufferedMessage[], start: number, len: number }} state
	 * @param {BufferedMessage} msg
	 */
	function pushMessage(state, msg) {
		const idx = (state.start + state.len) % maxSize;
		state.buf[idx] = msg;
		if (state.len < maxSize) {
			state.len++;
		} else {
			// Buffer full - overwrite oldest, advance start
			state.start = (state.start + 1) % maxSize;
		}
	}

	/**
	 * Read messages from the buffer after a given sequence number.
	 * @param {{ seq: number, buf: BufferedMessage[], start: number, len: number }} state
	 * @param {number} since
	 * @returns {BufferedMessage[]}
	 */
	function readSince(state, since) {
		if (state.len === 0 || since >= state.seq) return [];

		const result = [];
		for (let i = 0; i < state.len; i++) {
			const entry = state.buf[(state.start + i) % maxSize];
			if (entry.seq > since) {
				result.push(entry);
			}
		}
		return result;
	}

	return {
		publish(platform, topic, event, data) {
			lastPlatform = platform;
			const state = getTopic(topic, platform);
			state.seq++;
			let snapshot = data;
			if (data != null && typeof data === 'object') {
				try { snapshot = structuredClone(data); } catch { snapshot = JSON.parse(JSON.stringify(data)); }
			}
			pushMessage(state, { seq: state.seq, topic, event, data: snapshot });
			// Stamp the buffer's own authoritative seq onto the broadcast frame
			// instead of letting platform.publish allocate an independent in-memory
			// counter. Without this the wire seq and the replay seq are two spaces
			// that diverge across a restart (or across cluster instances once a
			// shared backend is the authority), so a resuming client gap-fills its
			// live _lastSeq against the wrong offsets and duplicates or drops events.
			return platform.publish(topic, event, data, { seq: state.seq });
		},

		seq(topic) {
			touchTopic(topic);
			const state = topics.get(topic);
			return state ? state.seq : 0;
		},

		currentEpoch(topic) {
			touchTopic(topic);
			const state = topics.get(topic);
			return state ? state.epoch : vacantEpoch;
		},

		cachedEpoch(topic) {
			const state = topics.get(topic);
			return state ? state.epoch : vacantEpoch;
		},

		since(topic, since, epoch) {
			// Reject malformed since values defensively. The plugin is a
			// building block; the host app is supposed to authorize the
			// caller before invoking this (see plugin README). But a
			// negative / NaN / non-integer `since` would currently make
			// readSince return the entire buffer (`entry.seq > -1` is
			// always true for the in-memory backend), so an authorized
			// "resume from N" would degrade to "dump everything" when the
			// caller is buggy. Treat invalid as "no data."
			if (!Number.isInteger(since) || since < 0) return [];
			touchTopic(topic);
			const state = topics.get(topic);
			// A cursor from another generation points into a sequence that no
			// longer exists; any run returned against it would be a different
			// history with matching numbers. null is the gap answer.
			if (epoch !== undefined && epoch !== null && epoch !== (state ? state.epoch : vacantEpoch)) return null;
			if (!state) return [];
			return readSince(state, since);
		},

		read(topic, sinceSeq, epoch) {
			touchTopic(topic);
			const state = topics.get(topic);
			const seq = state ? state.seq : 0;
			const current = state ? state.epoch : vacantEpoch;
			// Every early answer is incomplete: a malformed cursor, one from
			// another generation, or one past the counter cannot be continued,
			// and the caller recovers from the source of truth instead.
			if (!Number.isInteger(sinceSeq) || sinceSeq < 0 || sinceSeq > seq) return { events: [], seq, epoch: current, complete: false };
			if (epoch !== undefined && epoch !== null && epoch !== current) return { events: [], seq, epoch: current, complete: false };
			const events = state ? readSince(state, sinceSeq) : [];
			// A cursor without a generation cannot prove which sequence it was
			// read in, so its run is never complete. With one, the run is
			// complete when the buffer still holds the message after it.
			let complete = epoch !== undefined && epoch !== null;
			if (complete && sinceSeq < seq) complete = state.len > 0 && state.buf[state.start].seq <= sinceSeq + 1;
			return { events, seq, epoch: current, complete };
		},

		replay(ws, topic, sinceSeq, platform, reqId, epoch) {
			// Same input gate as `since`: a malformed sinceSeq would dump
			// the entire ring buffer to the caller. Send an empty `end`
			// marker so the protocol response shape is preserved.
			if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
				platform.send(ws, TOPIC_PREFIX + topic, 'end', reqId != null ? { reqId } : null);
				return;
			}
			touchTopic(topic);
			const state = topics.get(topic);
			if (epoch !== undefined && epoch !== null && epoch !== (state ? state.epoch : vacantEpoch)) {
				// The client's cursor belongs to a sequence that restarted since
				// it was read. Replaying the new sequence from that offset would
				// splice a foreign history onto its view, so report the gap.
				platform.send(ws, TOPIC_PREFIX + topic, 'end', reqId != null ? { reqId, truncated: true } : { truncated: true });
				return;
			}
			if (!state) {
				// No buffer for this topic - just send end marker
				platform.send(ws, TOPIC_PREFIX + topic, 'end', reqId != null ? { reqId } : null);
				return;
			}
			const missed = readSince(state, sinceSeq);
			const replayTopic = TOPIC_PREFIX + topic;
			for (let i = 0; i < missed.length; i++) {
				const msg = missed[i];
				platform.send(ws, replayTopic, 'msg', reqId != null
					? { reqId, seq: msg.seq, event: msg.event, data: msg.data }
					: { seq: msg.seq, event: msg.event, data: msg.data }
				);
			}
			// Detect whether the buffer covers sinceSeq completely.
			// If the oldest retained message has seq > sinceSeq + 1, the buffer
			// was overwritten before the client connected and some messages are lost.
			// Signal this via the end payload so callers can show a "missed events"
			// warning or trigger a full data reload instead of silently continuing.
			const oldestSeq = state.len > 0 ? state.buf[state.start].seq : null;
			const truncated = oldestSeq !== null && oldestSeq > sinceSeq + 1;
			if (reqId != null) {
				platform.send(ws, replayTopic, 'end', truncated ? { reqId, truncated: true } : { reqId });
			} else {
				platform.send(ws, replayTopic, 'end', truncated ? { truncated: true } : null);
			}
		},

		clear() {
			const dropped = [...topics.keys()];
			topics.clear();
			topicOrder.clear();
			for (let i = 0; i < dropped.length; i++) restarted(dropped[i], lastPlatform);
		},

		clearTopic(topic) {
			const state = topics.get(topic);
			topics.delete(topic);
			topicOrder.delete(topic);
			if (state) restarted(topic, lastPlatform);
		}
	};
}
