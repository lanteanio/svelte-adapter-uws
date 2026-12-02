/**
 * Client-side replay helper for svelte-adapter-uws.
 *
 * Wraps the existing client `on()` store to handle the SSR-to-WebSocket
 * handoff gap. Pass the sequence number from your load() function and
 * this module requests a replay of missed messages from the server.
 *
 * How it works:
 * 1. Subscribes to the real topic for live messages
 * 2. Sends a replay request to the server with the SSR sequence number
 * 3. Server sends missed messages on `__replay:{topic}`, then an end marker
 * 4. During replay, live messages on the real topic are dropped (the replay
 *    covers them - the replay function on the server is synchronous, so no
 *    messages can be published between the last replayed message and the end
 *    marker). An external-source gap notice is the exception: no replay
 *    buffer holds one, so the latest is held and delivered right after the
 *    replayed messages.
 * 5. After the end marker, the store switches to live mode
 *
 * @module svelte-adapter-uws/plugins/replay/client
 */

import { on, status } from '../../client.js';
import { clientConnection } from '../../client-connection.js';
import { microtask } from '../../client-runtime.js';
import { clientWritable as writable } from '../../client-store.js';

const TOPIC_PREFIX = '__replay:';

let _reqIdCounter = 0;

/**
 * @typedef {{ topic: string, event: 'truncated', data: null }} TruncatedEvent
 */

/**
 * @typedef {{ topic: string, event: 'denied', data: { code: string } }} DeniedEvent
 */

/**
 * Subscribe to a topic with replay support.
 * Unanswered replays resume after reconnection from the last delivered replay
 * sequence. After close(), only an explicit connect() starts a new connection.
 *
 * Works exactly like `on(topic)` but also requests a replay of messages
 * the client missed between SSR and WebSocket connect. Until the server
 * signals the replay is done, live messages are dropped, since the replay
 * carries them; an external-source gap notice (`sourceGap: true`) is held
 * instead, the latest one, and delivered right after the replayed messages.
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

	const since = options.since;
	// The generation `since` was read in. Sent with every request, including
	// the ones a reconnect reissues, so a server whose sequence restarted in
	// between answers with a truncated end instead of a foreign history.
	const epoch = options.epoch;

	// Unique ID for this request, used to correlate responses on the shared
	// __replay:{topic} channel when multiple onReplay() instances exist for the
	// same topic. The server embeds the reqId in every msg and end event it sends
	// back, so each instance can ignore responses that belong to another request.
	let reqId;

	// Output store - what the user subscribes to
	/** @type {import('svelte/store').Writable<import('../../client.js').WSEvent | null>} */
	const output = writable(null);

	let replayDone = false;
	let storeUnsub = /** @type {(() => void) | null} */ (null);
	let replayUnsub = /** @type {(() => void) | null} */ (null);
	let ackUnsub = /** @type {(() => void) | null} */ (null);
	let ackConnection = /** @type {any} */ (null);
	let refCount = 0;
	let statusUnsub = /** @type {(() => void) | null} */ (null);
	let generation = 0;

	function startListening() {
		const ownGeneration = ++generation;
		let replayPending = false;
		let replayScheduled = false;
		let requestGeneration = 0;
		let replaySince = since;
		let truncated = false;
		let topicSubscribed = false;
		let subscribeDenied = false;
		let awaitingSubscribeRetry = false;
		let retriedAfterSubscribe = false;
		let initialReplayScheduled = false;
		let subscribedWhilePending = false;
		const liveStore = on(topic);
		const replayStore = on(TOPIC_PREFIX + topic);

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
				replayPending = true;
				const frame = epoch === undefined
					? { type: 'replay', topic, since: replaySince, reqId }
					: { type: 'replay', topic, since: replaySince, reqId, epoch };
				if (!connection.send(frame)) replayPending = false;
			});
		}

		// Subscribe to the live topic. Messages are dropped until replay ends,
		// because the replay carries them. An external-source gap notice is in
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
				return;
			}
			output.set(event);
		});

		// Subscribe to the replay topic for missed messages + end marker
		replayUnsub = replayStore.subscribe((event) => {
			if (generation !== ownGeneration || event === null || !replayPending || replayDone) return;

			// If the server embedded a reqId, ignore responses for other requests.
			// Servers that don't embed reqId (old deployments) omit the field and
			// pass through unfiltered, preserving backwards compatibility.
			const d = /** @type {any} */ (event.data);
			if (d != null && 'reqId' in d && d.reqId !== reqId) return;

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

			if (event.event === 'end') {
				// If the server's buffer was overwritten before we connected, signal
				// truncation so the app can show a warning or reload all data.
				if (d != null && d.truncated && !truncated) {
					truncated = true;
					output.set({ topic, event: 'truncated', data: null });
				}
				if (generation !== ownGeneration) return;
				replayDone = true;
				awaitingSubscribeRetry = false;
				subscribedWhilePending = false;
				// Clean up the replay subscription - no longer needed
				// Only while it is still the live subscription: a stop in between
				// (a consumer unsubscribing from inside the delivery below) already
				// ended it.
				const cleanup = replayUnsub;
				if (cleanup) microtask(() => {
					if (replayUnsub !== cleanup) return;
					cleanup();
					replayUnsub = null;
				});
				if (ackUnsub) {
					ackUnsub();
					ackUnsub = null;
					ackConnection = null;
				}
				if (heldNotice !== null) {
					const notice = heldNotice;
					heldNotice = null;
					output.set(notice);
				}
				return;
			}

			if (event.event === 'msg' && d != null) {
				if (Number.isSafeInteger(d.seq) && d.seq > replaySince) replaySince = d.seq;
				output.set({
					topic,
					event: d.event,
					data: d.data
				});
			}
		});

		// A replacement connection must answer an outstanding replay too. Read
		// the implicit connection so plugin activity never reopens a closed one.
		statusUnsub = status.subscribe(value => {
			if (generation !== ownGeneration) return;
			if (value !== 'open' && value !== 'suspended') {
				requestGeneration++;
				replayPending = replayScheduled = false;
				topicSubscribed = subscribeDenied = awaitingSubscribeRetry = retriedAfterSubscribe = false;
				initialReplayScheduled = subscribedWhilePending = false;
				if (ackUnsub) {
					ackUnsub();
					ackUnsub = null;
					ackConnection = null;
				}
				return;
			}
			if (replayDone) return;
			const connection = clientConnection.get();
			if (connection !== ackConnection) {
				if (ackUnsub) ackUnsub();
				requestGeneration++;
				replayPending = replayScheduled = false;
				topicSubscribed = subscribeDenied = awaitingSubscribeRetry = retriedAfterSubscribe = false;
				initialReplayScheduled = subscribedWhilePending = false;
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
						} else if (ack.type === 'subscribe-denied' && ack.reason !== 'RATE_LIMITED') {
							subscribeDenied = true;
							awaitingSubscribeRetry = false;
							subscribedWhilePending = false;
						}
					})
					: null;
			}
			if (!initialReplayScheduled) {
				initialReplayScheduled = true;
				scheduleReplay(connection);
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
		replayDone = false;
		output.set(null);
	}

	/**
	 * Create a .scan() method bound to a source store.
	 * @param {{ subscribe: (fn: (value: any) => void) => () => void }} source
	 */
	function makeScan(source) {
		/**
		 * @template A
		 * @param {A} initial
		 * @param {(acc: A, value: any) => A} reducer
		 * @returns {import('svelte/store').Readable<A>}
		 */
		return function scan(initial, reducer) {
			let acc = initial;
			const accumulated = writable(initial);
			/** @type {(() => void) | null} */
			let sourceUnsub = null;
			let subCount = 0;

			return {
				subscribe(fn) {
					if (subCount === 0) {
						sourceUnsub = source.subscribe((value) => {
							if (value !== null) {
								acc = reducer(acc, value);
								accumulated.set(acc);
							}
						});
					}
					subCount++;
					const unsub = accumulated.subscribe(fn);
					return () => {
						unsub();
						subCount--;
						if (subCount === 0 && sourceUnsub) {
							sourceUnsub();
							sourceUnsub = null;
						}
					};
				}
			};
		};
	}

	const wrapped = {
		subscribe(fn) {
			if (refCount++ === 0) startListening();
			const unsub = output.subscribe(fn);
			return () => {
				unsub();
				if (--refCount === 0) stopListening();
			};
		}
	};

	return { subscribe: wrapped.subscribe, scan: makeScan(wrapped) };
}
