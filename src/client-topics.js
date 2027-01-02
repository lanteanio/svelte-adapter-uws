// The topics of the browser connection that the client subscribes itself: the
// subscribe frames and their answers, the reconnect resubscribe with recovery
// and the flow-control window that paces them. client-managed-topics.js has the
// stores and the events of every topic, client-connection.js owns the socket.
//
// It is its own module so a bundle whose topics the server subscribes carries
// none of it. The `withTopics` declaration at the bottom is what links it in.
import { clientWritable as writable } from './client-store.js';
import { requestNFrame } from './runtime/wire.js';
import { monotonicNow, setTimer, clearTimer, microtask, dispersedReconnectDelay } from './client-runtime.js';
import { formatDiagnostic } from './client-diagnostic.js';
import { provideWholeTopicPlane } from './client-connection.js';
import { chunkTopics, createManagedTopics, managedTopics } from './client-managed-topics.js';

export { managedTopics, wirePrefixes } from './client-managed-topics.js';

/**
 * Create a .scan() method bound to a source store. A store that is read again
 * after its last reader left gets the topic's kept event once more; an event it
 * has already applied is passed over. So is the source-gap notice of a whole
 * topic, which is no event of the app; `on(topic, '__realtime.gap')` has no
 * topic on its values and keeps it.
 * @param {{ subscribe: (fn: (value: any) => void) => () => void }} source
 */
export function makeScan(source) {
	/**
	 * @template A
	 * @param {A} initial
	 * @param {(acc: A, value: any) => A} reducer
	 * @returns {import('svelte/store').Readable<A>}
	 */
	return function scan(initial, reducer) {
		let acc = initial, last;
		// The writable owns one source subscription until its last reader leaves.
		const accumulated = writable(initial, set => source.subscribe(value => {
			if (value !== null && value !== last && !(value.sourceGap && value.topic)) set(acc = reducer(acc, last = value));
		}));
		return { subscribe: accumulated.subscribe };
	};
}

/**
 * Add the topics a client subscribes to the topic plane of one connection, and
 * return the hooks the plane calls. The functions after `link` are those of the
 * plane, see `extend` in client-managed-topics.js.
 *
 * @param {any} connection
 * @param {any} link
 * @param {() => WebSocket | null} openSocket
 * @param {() => void} flushPendingUnsubscribes
 * @param {(topic: string) => void} subscribe
 * @param {(topic: string) => void} release
 * @param {(topic: string) => void} unsubscribe
 * @param {(topic: string, stores: Map<string, any>, key: string) => { subscribe: (fn: (value: any) => void) => () => void }} topicStore
 * @param {Map<string, any>} topicStores
 * @param {(topic: string, reason: string, ref: number | string) => void} reportDenial
 * @param {(now: boolean) => void} degrade
 */
function createSubscriptions(connection, link, openSocket, flushPendingUnsubscribes, subscribe, release, unsubscribe, topicStore, topicStores, reportDenial, degrade) {
	const { debug, generation: connectionGeneration, frames } = link;

	/** @type {Set<string>} */
	const subscribedTopics = new Set();

	/** @param {string} topic */
	function wantsSubscription(topic) {
		return subscribedTopics.has(topic) && !managedTopics.has(topic);
	}

	// Highest seq seen per topic. Sent back to the server on reconnect via
	// the resume frame so the user's resume hook can replay anything we
	// missed during the disconnect window. Only topics that the server is
	// stamping with seq end up here; opted-out topics ({ seq: false }) are
	// skipped.
	/** @type {Map<string, number>} */
	const lastSeenSeqs = frames.seqs;

	const pendingRecoveries = frames.recoveries;

	/** @type {Map<string, number>} */
	const lastSeenEpochs = frames.epochs;

	/** Where a resubscribe of this topic continues. @param {string} topic */
	function recoveryOf(topic) {
		const offset = lastSeenSeqs.get(topic), epoch = lastSeenEpochs.get(topic);
		return offset !== undefined && epoch !== undefined ? { offset, epoch } : null;
	}

	/** @type {Map<string, import('svelte/store').Writable<unknown>>} */
	const eventStores = new Map();

	// Subscribe ref counter and the subscribe-denied surface. Every
	// subscribe / subscribe-batch the client emits carries a numeric ref
	// so the server can reply with a per-topic { type: 'subscribed' } or
	// { type: 'subscribe-denied', reason } ack. The latest denial is
	// exposed via the `denials` Readable for consumers that want to show
	// a banner ("Access denied") or reason-coded retry.
	let nextSubscribeRef = 1;
	// A late reply for a released topic must neither start nor cancel a
	// retry on its replacement, including the default RATE_LIMITED policy.
	/** @type {Map<string, number>} */
	const subscribeRefs = new Map();
	// Subscribes the page released before their answer came, as `ref topic`.
	// That answer is no news to anybody: the page has left the topic, or has
	// asked again under another ref.
	/** @type {Set<string>} */
	const releasedRefs = new Set();
	/** @param {{ topic: string, ref?: number | string }} ack */
	function currentSubscribeAck(ack) {
		// Older peers may omit the ref. Preserve that default behavior.
		if (ack.ref === undefined) return !link.retryInternalError;
		return subscribeRefs.get(ack.topic) === ack.ref;
	}
	/** @type {Set<(ack: { type: 'subscribed' | 'subscribe-denied' | 'left', topic: string, reason?: string, retrying?: boolean }) => void>} */
	const subscribeAckListeners = new Set();

	/** @param {{ type: 'subscribed' | 'subscribe-denied' | 'left', topic: string, reason?: string, retrying?: boolean }} ack */
	function notifySubscribeAck(ack) {
		for (const listener of [...subscribeAckListeners]) {
			if (!subscribeAckListeners.has(listener)) continue;
			try { listener(ack); } catch { /* listener failure must not disrupt control dispatch */ }
		}
	}

	// - Internal flow-control window (client mirror) -----------------------
	// Off until the server echoes acceptance. While off, every send takes the
	// immediate path unchanged (zero-config byte-identical). Once on, a
	// flow-controlled send consumes one permit from the current window; with
	// no permit it queues up to a bound, and the connection reports degraded
	// to the realtime layer. The window is replenished by asking the server
	// for more at a low-water mark. The deadline is absolute (set when the
	// window arrives) and compared against the wall clock; never decremented.
	// A window granted before this plane attached carries over unspent.
	const _FLOW_LOW_WATER = 64;
	const _FLOW_REQUEST_N = 256;
	const _FLOW_MAX_QUEUE = 256;
	/** @type {Array<() => void>} */
	const _flowQueue = [];
	// Latched true once a replenish has been requested for the current window so
	// a low/queued window asks for more exactly once, not on every send. Cleared
	// when a fresh window is applied. Without this a sustained sub-low-water run
	// in a single window would emit one request-n per send, amplifying control
	// frames on the very connection the window exists to protect.
	let _flowReplenishSent = false;
	// Deepest backlog this window has already told the server about. The
	// replenish latch above deliberately silences repeat PREFETCH requests, and
	// on its own it silenced the backlog report too: the low-water request goes
	// out while the queue is still empty, so the one frame the window was
	// allowed to send carried a depth of zero and every send that piled up
	// afterwards was invisible. A starving connection reported calm. Reporting
	// again on each DOUBLING keeps the server's view honest while the number of
	// control frames stays logarithmic in the queue bound - at most nine for a
	// window that fills the whole 256-deep queue.
	let _flowReportedQueue = 0;

	function _flowFresh() {
		return frames.lease?.count > 0 && monotonicNow() < frames.lease.expiresAt;
	}
	// Ask for the next window. The frame carries the permit-starved backlog so
	// the server's pressure fold sees real client saturation; a low-water
	// request has none and stays the historical two-field frame.
	function _requestWindow() {
		_flowReportedQueue = _flowQueue.length;
		openSocket()?.send(requestNFrame(_FLOW_REQUEST_N, _flowQueue.length));
	}
	function _maybeReplenish() {
		// At most one request per window.
		if (!frames.leaseActive || _flowReplenishSent) return;
		if (_flowQueue.length > 0 || !_flowFresh() || frames.lease.count <= _FLOW_LOW_WATER) {
			_flowReplenishSent = true;
			_requestWindow();
		}
	}
	// Tell the server the backlog got materially deeper than what it was last
	// told, independently of the once-per-window prefetch latch. Called only
	// from the queued branch below, so a connection that never starves pays
	// nothing and emits exactly the frames it always did.
	//
	// No reset is needed when a window is applied: the latch clears with it, so
	// the first send that queues under the new window goes through the
	// replenish above, which reports the live depth and re-bases this mark.
	function _reportDeeperBacklog() {
		const depth = _flowQueue.length;
		if (depth > 0 && (_flowReportedQueue === 0 || depth >= _flowReportedQueue * 2)) _requestWindow();
	}
	// Gate one flow-controlled send. Return false only when the queue drops it.
	function _flowSend(doSend) {
		if (!frames.leaseActive) { doSend(); return true; }
		if (_flowFresh()) { frames.lease.count--; doSend(); _maybeReplenish(); return true; }
		if (_flowQueue.length < _FLOW_MAX_QUEUE) {
			_flowQueue.push(doSend);
			degrade(true);
			_maybeReplenish();
			_reportDeeperBacklog();
			return true;
		}
		// Bounded queue full: drop quietly, surface only as degraded.
		degrade(true);
		return false;
	}
	// A fresh window: drain the queue in FIFO order.
	function _applyFlowWindow() {
		// It clears the replenish latch so the next low-water crossing can ask
		// for more again.
		_flowReplenishSent = false;
		while (frames.lease?.count > 0 && _flowQueue.length > 0) {
			const doSend = _flowQueue.shift();
			frames.lease.count--;
			if (doSend) doSend();
		}
		if (_flowQueue.length === 0) degrade(false);
	}

	/** @param {{ type: string, topics: string[], ref: number, recover?: Record<string, { offset: number, epoch?: number }> }} frame */
	function sendRecoveryFrame(frame) {
		const ws = openSocket();
		if (!ws) return;
		flushPendingUnsubscribes();
		const text = JSON.stringify(frame);
		if (frame.recover) {
			for (const topic of Object.keys(frame.recover)) {
				pendingRecoveries.set(topic, { ref: frame.ref });
				lastSeenSeqs.set(topic, frame.recover[topic].offset);
			}
		}
		for (const topic of frame.topics) subscribeRefs.set(topic, frame.ref);
		ws.send(text);
	}

	/** @param {{ topic: string, ref?: number | string, epoch?: number }} ack @param {boolean} accepted */
	function finishRecovery(ack, accepted) {
		const pending = pendingRecoveries.get(ack.topic);
		if (!pending || ack.ref !== pending.ref) return;
		pendingRecoveries.delete(ack.topic);
		if (accepted && pending.highest !== undefined && (ack.epoch === undefined || pending.highestEpoch === ack.epoch)) {
			const previous = lastSeenSeqs.get(ack.topic);
			if (previous === undefined || pending.highest > previous) lastSeenSeqs.set(ack.topic, pending.highest);
		}
	}

	// Initial-mount subscribe coalescer. Multiple subscribe(topic) calls
	// landing in the same microtask collapse to a single subscribe-batch
	// frame, so a page mounting N streams triggers the server's
	// subscribeBatch hook once instead of the per-topic subscribe hook
	// N times. Single-topic case stays as plain subscribe for the
	// minimal-change wire shape. Topics are also added to subscribedTopics
	// upfront, so a disconnect before the microtask fires loses nothing -
	// the reopen's resubscribe-batch path picks them up.
	/** @type {string[] | null} */
	let pendingSubscribes = null;

	function flushPendingSubscribes() {
		const batch = pendingSubscribes;
		pendingSubscribes = null;
		if (!batch || batch.length === 0) return;
		// A release made before this flush goes out first, as it did when
		// unsubscribes were sent at once: at the subscription cap, the freed
		// slot has to reach the server before the subscribe that uses it.
		flushPendingUnsubscribes();
		if (!openSocket()) return;
		// Route the flow-controlled SUBSCRIBE through the window. Topics
		// already live in subscribedTopics, so a queued subscribe still
		// resubscribes on the next window or reconnect; nothing is lost and
		// nothing throws. When the window is inactive (zero-config) this is
		// an immediate send, byte-identical to before. A queued send runs when
		// the next window arrives, on whichever socket is current by then.
		if (batch.length === 1) {
			const topic = batch[0];
			if (debug) console.log('[ws] subscribe ->', topic);
			_flowSend(() => {
				if (!wantsSubscription(topic)) return;
				const current = openSocket();
				if (!current) return;
				const ref = nextSubscribeRef++;
				subscribeRefs.set(topic, ref);
				current.send(JSON.stringify({ type: 'subscribe', topic, ref }));
			});
			return;
		}
		for (const { topics: chunk } of chunkTopics(batch)) {
			if (debug) console.log('[ws] subscribe-batch ->', chunk);
			_flowSend(() => {
				const topics = chunk.filter(wantsSubscription);
				if (topics.length) sendRecoveryFrame({ type: 'subscribe-batch', topics, ref: nextSubscribeRef++ });
			});
		}
	}

	// Keep attempt counts separate from scheduled work. An outstanding
	// request must never be resent by a different topic's retry timer.
	/** @type {Map<string, number>} */
	const retrySteps = new Map();
	/** @type {Map<number, { topics: Map<string, string>, timer: ReturnType<typeof setTimer> }>} */
	const retryGroups = new Map();
	/** @type {Map<string, number>} */
	const pendingRetryRefs = new Map();

	/** @param {string} topic */
	function cancelRetry(topic) {
		pendingRetryRefs.delete(topic);
		const step = retrySteps.get(topic);
		if (step === undefined) return;
		retrySteps.delete(topic);
		const group = retryGroups.get(step);
		if (group?.topics.delete(topic) && group.topics.size === 0) {
			clearTimer(group.timer);
			retryGroups.delete(step);
		}
	}

	/** @param {Map<string, string>} group */
	function flushRetries(group) {
		const topics = [...group.keys()].filter(wantsSubscription);
		if (topics.length === 0) return;
		if (!openSocket()) return; // the reopen resubscribes everything
		// Include recovery: a topic refused during a
		// reconnect resubscribe was asking for its missed tail as well, and the
		// truncated frame served no replay for it. Re-asking without the offset
		// would restore the subscription and silently drop the gap. Outside a
		// reconnect no topic carries a tracked seq, so `recover` is null and the
		// frame is byte-identical to a plain resubscribe.
		for (const { topics: chunk, recover } of chunkTopics(topics, recoveryOf)) {
			const frame = { type: 'subscribe-batch', topics: chunk, ref: nextSubscribeRef++ };
			if (recover !== null) frame.recover = recover;
			if (debug) console.log('[ws] subscribe-batch retry ->', chunk, recover ? '(+recover)' : '');
			const generation = connectionGeneration();
			for (const topic of chunk) pendingRetryRefs.set(topic, frame.ref);
			const accepted = _flowSend(() => {
				if (generation !== connectionGeneration()) return;
				const wanted = chunk.filter(topic => {
					if (pendingRetryRefs.get(topic) !== frame.ref) return false;
					pendingRetryRefs.delete(topic);
					return wantsSubscription(topic);
				});
				if (wanted.length === 0) return;
				frame.topics = wanted;
				if (frame.recover) frame.recover = Object.fromEntries(Object.entries(frame.recover).filter(([topic]) => wanted.includes(topic)));
				sendRecoveryFrame(frame);
			});
			if (accepted) continue;
			// A full lease queue discarded the closure. Spend the next backoff
			// step, or tell replay the original denial is now final.
			for (const topic of chunk) {
				if (pendingRetryRefs.get(topic) !== frame.ref) continue;
				pendingRetryRefs.delete(topic);
				const reason = group.get(topic);
				if (!reason || retryDeniedSubscribe(topic, reason)) continue;
				subscribeRefs.delete(topic);
				notifySubscribeAck({ type: 'subscribe-denied', topic, reason, retrying: false });
			}
		}
	}

	/** @param {string} topic @param {string} reason */
	function retryDeniedSubscribe(topic, reason) {
		// Share the backoff across reasons so alternating failures cannot
		// restart either budget. A permission decision always ends the retry.
		const limit = reason === 'RATE_LIMITED' ? 6 : link.retryInternalError && reason === 'INTERNAL_ERROR' ? 3 : 0;
		if (!limit || !wantsSubscription(topic)) {
			cancelRetry(topic);
			return false;
		}
		const prior = retrySteps.get(topic) ?? 0;
		if (pendingRetryRefs.has(topic) || retryGroups.get(prior)?.topics.has(topic)) return true;
		if (prior >= limit) {
			cancelRetry(topic);
			return false;
		}
		const step = prior + 1;
		retrySteps.set(topic, step);
		// One jittered timer per backoff step, so a denied batch retries
		// together and a fresh topic cannot reset an older topic's delay.
		let group = retryGroups.get(step);
		if (!group) {
			const base = 250 * 2 ** prior;
			const generation = connectionGeneration();
			/** @type {Map<string, string>} */
			const topics = new Map();
			const timer = setTimer(() => {
				if (generation !== connectionGeneration()) return;
				retryGroups.delete(step);
				flushRetries(topics);
			}, dispersedReconnectDelay(base, base));
			group = { topics, timer };
			retryGroups.set(step, group);
		}
		group.topics.set(topic, reason);
		return true;
	}

	function clearSubscriptionRetries() {
		for (const group of retryGroups.values()) clearTimer(group.timer);
		retryGroups.clear();
		retrySteps.clear();
		pendingRetryRefs.clear();
		subscribeRefs.clear();
		releasedRefs.clear();
	}

	// Both views hold a reference for as long as they have readers.
	/** @param {string} topic @param {Map<string, any>} stores @param {string} key */
	function topicView(topic, stores, key) {
		const { subscribe } = topicStore(topic, stores, key);
		return { subscribe, scan: makeScan({ subscribe }) };
	}

	Object.assign(connection, {
		on: (/** @type {string} */ topic) => topicView(topic, topicStores, topic),
		_onEvent: (/** @type {string} */ topic, /** @type {string} */ event) => topicView(topic, eventStores, topic + '\0' + event),
		_release: release,
		subscribe,
		unsubscribe,
		_hasWireTopic: (topic) => subscribedTopics.has(topic),
		// Whether a subscribe that asks for missed messages is unanswered.
		_recovering: (topic) => pendingRecoveries.has(topic),
		// Internal-only subscription to per-topic subscribe acks (`subscribed`
		// and `subscribe-denied`) so plugins such as replay can react when a
		// delayed or retried subscribe lands on the active connection. `left`
		// follows an unsubscribe of the page.
		_onSubscribeAck(cb) {
			if (typeof cb !== 'function') return () => {};
			subscribeAckListeners.add(cb);
			return () => { subscribeAckListeners.delete(cb); };
		}
	});

	return {
		/**
		 * The first reader of a topic that the server does not subscribe.
		 *
		 * Outgoing frames are microtask-batched: N topics in the same microtask
		 * collapse to one subscribe-batch frame, so a page mounting many streams
		 * triggers the server's subscribeBatch hook once instead of N per-topic
		 * subscribe hook calls. Single-topic case stays as a plain subscribe frame.
		 * @param {string} topic
		 */
		subscribe(topic) {
			subscribedTopics.add(topic);
			if (!openSocket()) return;
			if (!pendingSubscribes) {
				pendingSubscribes = [];
				microtask(flushPendingSubscribes);
			}
			pendingSubscribes.push(topic);
		},
		/** The last reader of a topic has left. @param {string} topic */
		forget(topic) {
			subscribedTopics.delete(topic);
			pendingRecoveries.delete(topic);
			if (subscribeRefs.has(topic)) releasedRefs.add(subscribeRefs.get(topic) + ' ' + topic);
			subscribeRefs.delete(topic);
			cancelRetry(topic);
			// Clean up topic+event filtered stores for this topic
			for (const key of eventStores.keys()) {
				if (key.startsWith(topic + '\0')) eventStores.delete(key);
			}
		},
		/** An unsubscribe went out. @param {string[]} topics */
		left(topics) {
			for (const topic of topics) notifySubscribeAck({ type: 'left', topic });
		},
		/** @param {any} msg @param {any} wsEvent */
		event(msg, wsEvent) {
			if (eventStores.size > 0) eventStores.get(`${msg.topic}\0${msg.event}`)?.set(wsEvent.sourceGap ? { data: msg.data, sourceGap: true } : { data: msg.data });
		},
		reset() {
			pendingSubscribes = null;
			_flowQueue.length = 0;
			_flowReplenishSent = false;
			_flowReportedQueue = 0;
			degrade(false);
		},
		open() {
			// Resubscribe every tracked topic, attaching per-topic recovery
			// ({ offset, epoch }) for any topic we hold a seq for, so the server
			// gap-fills the disconnect window as part of the resubscribe. The
			// recovery rides the already-chunked subscribe-batch (each chunk
			// stays under the control-frame ceiling), which is what lets it
			// scale to high subscription counts where a single all-topics resume
			// frame would overflow the ceiling and be dropped wholesale. A topic
			// with no tracked seq (a fresh subscribe, or a sink codec) resubscribes
			// plain. The server replays the missed tail on __replay:{topic} ahead
			// of the first live frame - the recovery is merged INTO the resubscribe
			// rather than sent as a separate `resume` frame (which the server still
			// accepts from older / third-party clients).
			const topics = [...subscribedTopics].filter(topic => !managedTopics.has(topic));
			for (const { topics: chunk, recover } of chunkTopics(topics, recoveryOf)) {
				const frame = { type: 'subscribe-batch', topics: chunk, ref: nextSubscribeRef++ };
				if (recover !== null) frame.recover = recover;
				if (debug) console.log('[ws] resubscribe-batch ->', chunk, recover ? '(+recover)' : '');
				sendRecoveryFrame(frame);
			}
		},
		clear: clearSubscriptionRetries,
		/** @param {any} msg @param {boolean} freshWindow a window of the server came with it */
		control(msg, freshWindow) {
			if (freshWindow) _applyFlowWindow();
			const { type, topic, ref, reason, epoch } = msg;
			const accepted = type === 'subscribed';
			if ((!accepted && type !== 'subscribe-denied') || releasedRefs.delete(ref + ' ' + topic) || typeof topic !== 'string') return;
			const current = currentSubscribeAck(msg);
			if (accepted) {
				if (!current) return;
				subscribeRefs.delete(topic);
				finishRecovery(msg, true);
				if (typeof epoch === 'number') {
					const previous = lastSeenEpochs.get(topic);
					if (previous !== undefined && previous !== epoch) lastSeenSeqs.delete(topic);
					frames.recordEpoch(topic, epoch);
				}
				// The topic landed, so its backoff has served its purpose: a
				// later refusal is a new episode and starts from the first step.
				cancelRetry(topic);
				if (debug) console.log(formatDiagnostic('debug', 'client.subscription', 'client.subscription.accepted', 'The server accepted a topic subscription.', { topic, ref, epoch }));
				notifySubscribeAck({ type, topic });
			} else if (typeof reason === 'string') {
				const retrying = current && retryDeniedSubscribe(topic, reason);
				if (current && !retrying) subscribeRefs.delete(topic);
				finishRecovery(msg, false);
				reportDenial(topic, reason, ref);
				if (current) notifySubscribeAck({ type, topic, reason, retrying });
			}
		}
	};
}

/**
 * Every connection's topic surface: `on`, `subscribe`, `unsubscribe`,
 * `events` and the rest. Call it on a connection before using any of them; it
 * returns the connection. Annotated pure like `withManagedTopics`, which it
 * builds on.
 */
export const withTopics = /* @__PURE__ */ provideWholeTopicPlane((connection, link, plane) => {
	plane = createManagedTopics(connection, link, plane);
	plane.extend(createSubscriptions);
	return plane;
});
