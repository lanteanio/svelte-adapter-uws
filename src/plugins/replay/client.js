/**
 * Client-side replay helper for svelte-adapter-uws.
 *
 * Wraps the existing client `on()` store to handle the gap between SSR and
 * the first connection, and every later gap between two connections. Pass the
 * sequence number from your load() function and this module requests a replay
 * of missed messages from the server.
 *
 * How it works, on every new connection:
 * 1. Subscribes to the real topic for live messages
 * 2. Sends a replay request to the server with the sequence number of the last
 *    message it delivered, at first the one from SSR
 * 3. Server sends missed messages on `__replay:{topic}`, then an end marker
 * 4. Live messages on the real topic that arrive before the request goes out are
 *    dropped, the replay covers them. Those that arrive while it runs are kept:
 *    a store that reads first and sends later does not know them. An
 *    external-source gap notice is in no replay buffer, so the latest is held
 *    and delivered right after the replayed messages.
 * 5. After the end marker, the store delivers the kept messages the replay did
 *    not bring and switches to live mode
 *
 * @module svelte-adapter-uws/plugins/replay/client
 */

import { on, status } from '../../client.js';
import { makeScan } from '../../client-topics.js';
import { clientConnection } from '../../client-connection.js';
import { microtask } from '../../client-runtime.js';
import { clientWritable as writable, subscribeWithCleanup } from '../../client-store.js';

const TOPIC_PREFIX = '__replay:';

// How many live messages a store keeps while its replay runs. Losing one beyond
// that is reported as truncated.
const MAX_KEPT = 1000;

let _reqIdCounter = 0;

/**
 * @typedef {{ topic: string, event: 'truncated', data: null }} TruncatedEvent
 */

/**
 * @typedef {{ topic: string, event: 'denied', data: { code: string } }} DeniedEvent
 */

/**
 * Subscribe to a topic with replay support.
 * After close(), only an explicit connect() starts a new connection.
 *
 * Works exactly like `on(topic)` but also requests a replay of messages
 * the client missed between SSR and WebSocket connect, and again after every
 * reconnect for what it missed since the last message it delivered. A
 * `.scan()` that is released and read again continues from there too; every
 * other new reader starts at `since`. Until the server
 * signals the replay is done, live messages wait, up to 1000 of them; those the
 * replay did not bring follow it. An external-source gap notice
 * (`sourceGap: true`) is held too, the latest one, and comes last.
 * Then the store switches to live mode with no gaps.
 *
 * If the server refuses the replay with `__replay:{topic}` `denied`, the store
 * emits a `DeniedEvent` (`{ topic, event: 'denied', data: { code } }`) and
 * stays fail-closed (does not switch to live mode). If a `subscribed`
 * acknowledgement for `topic` arrives later on the same connection (for
 * example after a rate-limited subscribe retry or flow-controlled delay), the
 * replay request is reissued once with a fresh `reqId`.
 *
 * @param {string} topic - Topic to subscribe to
 * @param {{ since: number, epoch?: number }} options - `since` is the sequence number from your
 *   load() function; `epoch` is the generation it was read in (`replay.currentEpoch(topic)`)
 * @returns {import('../../client.js').TopicStore<import('../../client.js').WSEvent | TruncatedEvent | DeniedEvent>}
 *
 * @example
 * ```svelte
 * <script>
 *   import { onReplay } from 'svelte-adapter-uws/plugins/replay/client';
 *   let { data } = $props();
 *
 *   // data.seq comes from replay.seq('chat') in your load() function
 *   const chat = onReplay('chat', { since: data.seq });
 * </script>
 *
 * {#if $chat}
 *   <p>{$chat.event}: {JSON.stringify($chat.data)}</p>
 * {/if}
 * ```
 *
 * @example With .scan() for accumulating state:
 * ```svelte
 * <script>
 *   import { onReplay } from 'svelte-adapter-uws/plugins/replay/client';
 *   import { crud } from 'svelte-adapter-uws/client';
 *   let { data } = $props();
 *
 *   const messages = onReplay('chat', { since: data.seq }).scan(
 *     data.messages,
 *     (list, { event, data }) => {
 *       if (event === 'created') return [...list, data];
 *       return list;
 *     }
 *   );
 * </script>
 * ```
 */
export function onReplay(topic, options) {
	if (!options || typeof options.since !== 'number') {
		throw new Error('onReplay: options.since must be a number (the sequence from your load function)');
	}
	if (options.epoch !== undefined && typeof options.epoch !== 'number') {
		throw new Error('onReplay: options.epoch must be a number (the generation from your load function)');
	}

	// Every accumulator has the position that belongs to its list. Readers of the
	// store itself share one, which starts over with the first of them.
	return {
		subscribe: replaySession(topic, options),
		scan: (initial, reducer) => makeScan({ subscribe: replaySession(topic, options, true) })(initial, reducer)
	};
}

/**
 * @param {string} topic
 * @param {{ since: number, epoch?: number }} options
 * @param {boolean} [keepsPosition] whether a released session continues where it was
 * @returns {(fn: (value: any) => void) => () => void} its subscribe function
 */
function replaySession(topic, options, keepsPosition) {
	// The last delivered sequence and the generation it was read in. The
	// generation goes with every request, so a server whose sequence restarted in
	// between answers with a rehydrate marker instead of a foreign history.
	let since, epoch;
	// Where the next request starts. It follows `since` when a replay ends: only
	// the end says whether the buffer covered the gap, so a replay that was cut
	// off is asked for as a whole, and what it delivered is passed over.
	let from;
	// The names of the messages at `since` and `from`, undefined for the position
	// from load(). platform.publish() numbers its messages on its own, so only the
	// name tells the server whether the number is one of its buffer's.
	let sinceEvent, fromEvent;
	// False until a live message says where the store is in its generation: before
	// the first one when no epoch was given, and after a rehydrate, which names a
	// new generation but no position. Until then a request keeps the old pair, so
	// another outage is answered with a rehydrate again.
	let anchored;
	/** @type {number | undefined} */
	let nextEpoch;
	function toStart() {
		from = since = options.since;
		sinceEvent = fromEvent = undefined;
		epoch = options.epoch;
		anchored = epoch !== undefined;
		nextEpoch = undefined;
	}
	toStart();
	// Whether this server puts the reqId on its answers.
	let echoed = false;

	// Unique ID for this request, used to correlate responses on the shared
	// __replay:{topic} channel when multiple onReplay() instances exist for the
	// same topic. The server embeds the reqId in every msg and end event it sends
	// back, so each instance can ignore responses that belong to another request.
	let reqId;

	// Output store - what the user subscribes to
	/** @type {import('svelte/store').Writable<import('../../client.js').WSEvent | null>} */
	const output = writable(null);

	let storeUnsub = /** @type {(() => void) | null} */ (null);
	let replayUnsub = /** @type {(() => void) | null} */ (null);
	let ackUnsub = /** @type {(() => void) | null} */ (null);
	let ackConnection = /** @type {any} */ (null);
	let refCount = 0;
	let statusUnsub = /** @type {(() => void) | null} */ (null);
	let generation = 0;

	function startListening() {
		const ownGeneration = ++generation;
		let replayDone, replayPending, replayScheduled, initialReplayScheduled;
		let topicSubscribed, subscribeDenied, awaitingSubscribeRetry, retriedAfterSubscribe, subscribedWhilePending;
		let awaitingRecovery;
		let requestGeneration = 0;
		let truncated = false;
		const liveStore = on(topic);
		const replayStore = on(TOPIC_PREFIX + topic);

		// Every connection starts over: its replay, then live.
		function reset() {
			requestGeneration++;
			replayDone = replayPending = replayScheduled = initialReplayScheduled = false;
			topicSubscribed = subscribeDenied = awaitingSubscribeRetry = retriedAfterSubscribe = subscribedWhilePending = false;
			awaitingRecovery = false;
			ackUnsub?.();
			ackUnsub = ackConnection = null;
		}

		/** @param {any} connection */
		function scheduleReplay(connection) {
			if (replayDone || replayPending || replayScheduled) return;
			const request = ++requestGeneration;
			replayScheduled = true;
			subscribedWhilePending = false;
			// Let hello and the topic subscription reach the wire first.
			microtask(() => {
				if (generation !== ownGeneration || requestGeneration !== request) return;
				replayScheduled = false;
				reqId = ++_reqIdCounter;
				truncated = false;
				kept = [];
				overflow = 0;
				replayPending = true;
				// JSON leaves out what is undefined.
				if (!connection.send({ type: 'replay', topic, since: from, reqId, epoch, event: fromEvent })) replayPending = false;
			});
		}

		// Live messages that arrived after the request was sent, and the highest
		// sequence that found no room among them.
		/** @type {import('../../client.js').WSEvent[]} */
		let kept = [];
		let overflow = 0;

		/** @param {import('../../client.js').WSEvent} event */
		function deliver(event) {
			if (event.seq !== undefined) {
				if (!anchored && event.epoch === (nextEpoch ?? event.epoch)) {
					anchored = true;
					epoch = event.epoch;
					since = event.seq;
					sinceEvent = event.event;
				} else if (event.epoch === epoch && event.seq > since) {
					since = event.seq;
					sinceEvent = event.event;
				}
				from = since;
				fromEvent = sinceEvent;
			}
			output.set(event);
		}

		// Subscribe to the live topic. An external-source gap notice is in
		// no replay buffer, so the latest one is held and delivered right after
		// the replayed messages: the reload it asks for then supersedes them,
		// instead of replayed history landing on top of the fresh state. That
		// includes a notice that is the store's value when this subscribes:
		// whether it came before or after this view's snapshot cannot be told,
		// and an extra reload is the safe side of that.
		/** @type {import('../../client.js').WSEvent | null} */
		let heldNotice = null;
		storeUnsub = liveStore.subscribe((event) => {
			if (event === null) return;
			if (!replayDone) {
				if (event.sourceGap === true) heldNotice = event;
				else if (replayPending && event.seq !== undefined) {
					if (kept.length < MAX_KEPT) kept.push(event);
					else overflow = Math.max(overflow, event.seq);
				}
				return;
			}
			deliver(event);
		});

		// Subscribe to the replay topic for missed messages + end marker
		replayUnsub = replayStore.subscribe((event) => {
			if (generation !== ownGeneration || event === null || !replayPending || replayDone) return;

			// If the server embedded a reqId, ignore responses for other requests.
			// Servers that don't embed reqId (old deployments) omit the field and
			// pass through unfiltered, preserving backwards compatibility. Once this
			// server has embedded one, an event without it comes from its resume
			// hook. Only a standalone truncation never has one.
			const d = /** @type {any} */ (event.data);
			if (d != null && 'reqId' in d) {
				if (d.reqId !== reqId) return;
				echoed = true;
			} else if (echoed && event.event !== 'truncated') return;

			if (event.event === 'denied') {
				replayPending = false;
				let retryNow = false;
				if (!subscribeDenied && !retriedAfterSubscribe) {
					if (subscribedWhilePending) {
						subscribedWhilePending = false;
						retriedAfterSubscribe = true;
						retryNow = true;
					} else if (!topicSubscribed) {
						awaitingSubscribeRetry = true;
					}
				}
				const code = typeof d?.code === 'string' ? d.code : 'FORBIDDEN';
				output.set({ topic, event: 'denied', data: { code } });
				if (retryNow && generation === ownGeneration && !replayDone && ackConnection) {
					scheduleReplay(ackConnection);
				}
				return;
			}

			if (event.event === 'truncated') {
				if (!truncated) {
					truncated = true;
					output.set({ topic, event: 'truncated', data: null });
				}
				return;
			}

			if (event.event === 'end' || event.event === 'rehydrate') {
				const waiting = kept;
				const end = since;
				let lost = (event.event === 'rehydrate' || d?.truncated) && !truncated;
				kept = [];
				replayDone = true;
				from = since;
				fromEvent = sinceEvent;
				if (event.event === 'rehydrate') {
					anchored = false;
					nextEpoch = d?.epoch;
				} else {
					// A replay that read its messages before these were published
					// did not bring them.
					if (overflow > end) lost = true;
					for (const live of waiting) {
						// The topic started over in between: how much is missing is unknown.
						if (epoch !== undefined && (live.epoch ?? epoch) !== epoch) lost = true;
						else if (live.seq > end) deliver(live);
						if (generation !== ownGeneration) return;
					}
				}
				// Both a trimmed history and a changed generation invalidate
				// the view. Preserve the store's existing reload signal.
				if (lost) output.set({ topic, event: 'truncated', data: null });
				if (generation !== ownGeneration) return;
				if (heldNotice !== null) {
					const notice = heldNotice;
					heldNotice = null;
					output.set(notice);
				}
				return;
			}

			if (event.event === 'msg' && d != null) {
				if (Number.isSafeInteger(d.seq)) {
					if (d.seq <= since) return;
					since = d.seq;
					sinceEvent = d.event;
				}
				output.set({
					topic,
					event: d.event,
					data: d.data
				});
			}
		});

		// Read the implicit connection so plugin activity never reopens a closed one.
		statusUnsub = status.subscribe(value => {
			if (generation !== ownGeneration) return;
			if (value !== 'open' && value !== 'suspended') return reset();
			const connection = clientConnection.get();
			if (connection !== ackConnection) {
				reset();
				ackConnection = connection;
				ackUnsub = typeof connection._onSubscribeAck === 'function'
					? connection._onSubscribeAck((ack) => {
						if (generation !== ownGeneration || ack.topic !== topic) return;
						if (ack.type === 'subscribed') {
							topicSubscribed = true;
							subscribeDenied = false;
							if (replayPending || replayScheduled) {
								subscribedWhilePending = true;
							} else if (awaitingSubscribeRetry && !replayDone && !retriedAfterSubscribe) {
								awaitingSubscribeRetry = false;
								retriedAfterSubscribe = true;
								scheduleReplay(connection);
							}
						} else if (ack.type === 'subscribe-denied' && !ack.retrying) {
							subscribeDenied = true;
							awaitingSubscribeRetry = false;
							subscribedWhilePending = false;
						}
						if (awaitingRecovery && !ack.retrying) {
							awaitingRecovery = false;
							scheduleReplay(connection);
						}
					})
					: null;
			}
			if (!initialReplayScheduled) {
				initialReplayScheduled = true;
				// The subscribe of a reconnect makes a resume hook answer on this
				// channel too, from the offset of the reader that is furthest and
				// without a reqId, ahead of the ack. Until the server has shown that
				// its replays carry one, ask after that ack.
				if (!echoed && connection._recovering?.(topic)) awaitingRecovery = true;
				else scheduleReplay(connection);
			}
		});
	}

	function stopListening() {
		generation++;
		if (statusUnsub) { statusUnsub(); statusUnsub = null; }
		if (ackUnsub) { ackUnsub(); ackUnsub = null; }
		ackConnection = null;
		if (storeUnsub) { storeUnsub(); storeUnsub = null; }
		if (replayUnsub) { replayUnsub(); replayUnsub = null; }
		output.set(null);
		if (!keepsPosition) toStart();
	}

	return fn => {
		if (refCount++ === 0) startListening();
		return subscribeWithCleanup(output, fn, () => {
			if (--refCount === 0) stopListening();
		});
	};
}
