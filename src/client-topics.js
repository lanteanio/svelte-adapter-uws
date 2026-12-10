// The topic plane of the browser connection: per-topic stores, ref-counted
// subscribe and release, the reconnect resubscribe with recovery, the
// flow-control window that paces subscribe frames, and binary frame
// decoding. The core in client-connection.js owns the socket and its
// lifecycle and calls in here through the hooks createTopicPlane returns.
//
// It is its own module so a bundle that only reads connection state - the
// `status` store, `ready()`, `failure` - carries none of it. The
// `withTopics` declaration at the bottom is what links it in.
import { clientWritable as writable } from './client-store.js';
import { requestNFrame } from './runtime/wire.js';
import { now, setTimer, clearTimer, microtask, dispersedReconnectDelay } from './client-runtime.js';
import { formatDiagnostic } from './client-diagnostic.js';
import { SOCKET_OPEN, singleton, wireCodecs, provideTopicPlane, readBinaryFrame, isSourceGapFrame, utf8ByteLength } from './client-connection.js';

/**
 * Topics a framework has marked SERVER-MANAGED: the server subscribes the
 * socket itself (via `platform.subscribe`, e.g. from svelte-realtime's stream
 * RPC), so the client must NOT emit its own `subscribe` wire frame for them and
 * must NOT include them in the reconnect resubscribe-batch. Dispatch still
 * flows through the topic store the same way - only the redundant outbound
 * subscribe frame is suppressed, exactly as the client already does for
 * `__`-prefixed framework taps. This keeps the connection quiet (no duplicate
 * subscribe) and, crucially, avoids a reconnect resubscribe racing ahead of the
 * server's re-subscribe under wire-subscribe authorization (where the server
 * would reject a not-yet-authorized topic). Process-global: a topic is managed
 * for whichever connection subscribes it, which for the singleton client is the
 * only one.
 * @type {Set<string>}
 */
export const managedTopics = new Set();

/**
 * Create a .scan() method bound to a source store.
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
		let acc = initial;
		const accumulated = writable(initial);
		/** @type {(() => void) | null} */
		let sourceUnsub = null;
		let subCount = 0;

		return {
			subscribe(fn) {
				// Start listening to source when first subscriber arrives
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
					// Stop listening when last subscriber leaves
					if (subCount === 0 && sourceUnsub) {
						sourceUnsub();
						sourceUnsub = null;
					}
				};
			}
		};
	};
}

/**
 * Build the topic plane for one connection: add its methods to the
 * connection object and return the hooks the core calls.
 *
 * @param {any} connection
 * @param {{ debug: boolean, socket: () => WebSocket | null, generation: () => number, denials: import('svelte/store').Writable<{ topic: string, reason: string, ref: number | string } | null>, frames: any }} link
 */
function createTopicPlane(connection, link) {
	const { debug, socket, generation: connectionGeneration, frames } = link;

	/** @type {Set<string>} */
	const subscribedTopics = new Set();

	/** @type {Map<string, number>} */
	const topicRefCounts = new Map();

	// The binary topic-ids, per-topic seqs and epochs, the flow-control window
	// and the latest event live in the connection's frame state, which the core
	// keeps from its first frame: a plane attached to a connection that is
	// already open starts from everything that connection has seen.

	// Per-connection decoder state for stateful wire codecs (e.g. the cursor
	// short-id dictionary), keyed by codec prefix. Created lazily on the first
	// `0x03` frame for a prefix via the codec's `state.onAttach()`, and cleared
	// (with `state.onDetach()`) on each (re)connect alongside the topic-ids since
	// the server resets its matching encoder state on a fresh connection.
	/** @type {Map<string, any>} */
	const wireDecoderStates = new Map();

	// Resolve (lazily creating) the per-connection decoder state for a codec.
	/** @param {string} prefix @param {{ state?: { onAttach?: () => any } }} codec @returns {any} */
	function ensureDecoderState(prefix, codec) {
		if (!codec.state || typeof codec.state.onAttach !== 'function') return null;
		let st = wireDecoderStates.get(prefix);
		if (st === undefined) {
			try { st = codec.state.onAttach(); } catch { st = null; }
			wireDecoderStates.set(prefix, st);
		}
		return st;
	}

	// Dispose every per-connection decoder state, then clear. Called on each
	// (re)connect so a reconnect starts from an empty dictionary in lock-step
	// with the server's reset encoder state.
	function resetWireDecoderStates() {
		for (const [prefix, st] of wireDecoderStates) {
			const codec = wireCodecs.get(prefix);
			if (codec && codec.state && typeof codec.state.onDetach === 'function') {
				try { codec.state.onDetach(st); } catch {}
			}
		}
		wireDecoderStates.clear();
	}

	// Highest seq seen per topic. Sent back to the server on reconnect via
	// the resume frame so the user's resume hook can replay anything we
	// missed during the disconnect window. Only topics that the server is
	// stamping with seq end up here; opted-out topics ({ seq: false }) are
	// skipped.
	/** @type {Map<string, number>} */
	const lastSeenSeqs = frames.seqs;

	/** @type {Map<string, { ref: number, epoch?: number, highest?: number, highestEpoch?: number }>} */
	const pendingRecoveries = new Map();

	/** @type {Map<string, number>} */
	const lastSeenEpochs = frames.epochs;
	/** @type {Set<string>} */
	const epochedTopics = frames.epoched;

	// Starts from the latest event the connection saw before this plane
	// attached, if any; kept in a plain variable while nobody subscribes to
	// `events` so the hot dispatch path skips store writes when unused.
	/** @type {import('./client.js').WSEvent | null} */
	let latestEvent = frames.latest;
	frames.latest = null;
	let eventsSubscribed = false;
	/** @type {import('svelte/store').Writable<import('./client.js').WSEvent | null>} */
	const eventsStore = writable(null, (set) => {
		eventsSubscribed = true;
		set(latestEvent);
		return () => {
			eventsSubscribed = false;
			set(null);
		};
	});

	/** @type {Map<string, import('svelte/store').Writable<import('./client.js').WSEvent | null>>} */
	const topicStores = new Map();

	/** @type {Map<string, import('svelte/store').Writable<unknown>>} */
	const eventStores = new Map();

	// Subscribe ref counter and the subscribe-denied surface. Every
	// subscribe / subscribe-batch the client emits carries a numeric ref
	// so the server can reply with a per-topic { type: 'subscribed' } or
	// { type: 'subscribe-denied', reason } ack. The latest denial is
	// exposed via the `denials` Readable for consumers that want to show
	// a banner ("Access denied") or reason-coded retry.
	let nextSubscribeRef = 1;
	/** @type {Set<(ack: { type: 'subscribed' | 'subscribe-denied', topic: string, reason?: string }) => void>} */
	const subscribeAckListeners = new Set();

	/** @param {{ type: 'subscribed' | 'subscribe-denied', topic: string, reason?: string }} ack */
	function notifySubscribeAck(ack) {
		if (subscribeAckListeners.size === 0) return;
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
	let _flowActive = frames.leaseActive;
	let _flowAvail = frames.lease?.count ?? 0;
	let _flowExpiresAt = frames.lease?.expiresAt ?? 0;
	const _FLOW_LOW_WATER = 64;
	const _FLOW_REQUEST_N = 256;
	const _FLOW_MAX_QUEUE = 256;
	/** @type {Array<() => void>} */
	const _flowQueue = [];
	let _flowDegraded = false;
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
	/** @type {((d: boolean) => void) | null} */
	let _onFlowDegraded = null;

	function _flowFresh() {
		return _flowAvail > 0 && now() < _flowExpiresAt;
	}
	function _setFlowDegraded(d) {
		if (d === _flowDegraded) return;
		_flowDegraded = d;
		if (_onFlowDegraded) _onFlowDegraded(d);
	}
	function _maybeReplenish() {
		if (!_flowActive) return;
		if (_flowReplenishSent) return; // at most one request per window
		if (_flowQueue.length > 0 || !_flowFresh() || _flowAvail <= _FLOW_LOW_WATER) {
			_flowReplenishSent = true;
			const ws = socket();
			if (ws && ws.readyState === SOCKET_OPEN) {
				// Carry the permit-starved backlog so the server's pressure fold
				// sees real client saturation. A low-water replenish has no
				// backlog and emits the historical two-field frame.
				_flowReportedQueue = _flowQueue.length;
				ws.send(requestNFrame(_FLOW_REQUEST_N, _flowQueue.length));
			}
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
		if (depth === 0) return;
		if (_flowReportedQueue !== 0 && depth < _flowReportedQueue * 2) return;
		_flowReportedQueue = depth;
		const ws = socket();
		if (ws && ws.readyState === SOCKET_OPEN) {
			ws.send(requestNFrame(_FLOW_REQUEST_N, depth));
		}
	}
	// Gate one flow-controlled send. Returns true if it went out immediately.
	function _flowSend(doSend) {
		if (!_flowActive) { doSend(); return true; }
		if (_flowFresh()) { _flowAvail--; doSend(); _maybeReplenish(); return true; }
		if (_flowQueue.length < _FLOW_MAX_QUEUE) {
			_flowQueue.push(doSend);
			_setFlowDegraded(true);
			_maybeReplenish();
			_reportDeeperBacklog();
			return false;
		}
		// Bounded queue full: drop quietly, surface only as degraded.
		_setFlowDegraded(true);
		return false;
	}
	// Apply a fresh window and drain the queue in FIFO order.
	/** @param {{ count: number, expiresAt: number }} window */
	function _applyFlowWindow(window) {
		_flowActive = true;
		_flowExpiresAt = window.expiresAt;
		_flowAvail = window.count;
		// A fresh window clears the replenish latch so the next low-water
		// crossing can ask for more again.
		_flowReplenishSent = false;
		while (_flowAvail > 0 && _flowQueue.length > 0) {
			const doSend = _flowQueue.shift();
			_flowAvail--;
			if (doSend) doSend();
		}
		if (_flowQueue.length === 0) _setFlowDegraded(false);
	}

	// Wire-frame ceilings for subscribe-batch chunking. Match the server's
	// control-message limits: 8192 byte parse ceiling and 256-topic batch
	// cap. The envelope-bytes prelude leaves room for the {type, ref}
	// scaffolding around the topics array.
	const SUBSCRIBE_BATCH_ENVELOPE_BYTES = 50;
	const SUBSCRIBE_BATCH_MAX_BYTES = 8000;
	const SUBSCRIBE_BATCH_MAX_TOPICS = 200;

	/**
	 * Chunk subscribe frames within the same byte and topic limits on mount
	 * and after reconnect. A resubscribe includes tracked offsets and epochs;
	 * the recovery map and its topic keys count toward the same byte limit.
	 * @param {string[]} topics
	 * @param {boolean} recovering
	 * @returns {{ topics: string[], recover: Record<string, { offset: number, epoch?: number }> | null }[]}
	 */
	function chunkSubscriptions(topics, recovering) {
		const out = [];
		let chunk = [];
		/** @type {Record<string, { offset: number, epoch?: number }> | null} */
		let recover = null;
		let chunkBytes = SUBSCRIBE_BATCH_ENVELOPE_BYTES;
		for (const t of topics) {
			if (recovering && managedTopics.has(t)) continue;
			const topicBytes = utf8ByteLength(JSON.stringify(t));
			let entryBytes = topicBytes + 1;
			let entry = null;
			const offset = recovering ? lastSeenSeqs.get(t) : undefined;
			if (offset !== undefined) {
				const epoch = lastSeenEpochs.get(t);
				entry = epoch !== undefined ? { offset, epoch } : { offset };
				// The recover map's contribution to the frame: `"topic":{...},`.
				entryBytes += topicBytes + utf8ByteLength(JSON.stringify(entry)) + 2;
			}
			if (chunk.length > 0 && (chunk.length >= SUBSCRIBE_BATCH_MAX_TOPICS || chunkBytes + entryBytes > SUBSCRIBE_BATCH_MAX_BYTES)) {
				out.push({ topics: chunk, recover });
				chunk = [];
				recover = null;
				chunkBytes = SUBSCRIBE_BATCH_ENVELOPE_BYTES;
			}
			chunk.push(t);
			if (entry !== null) {
				if (recover === null) recover = {};
				recover[t] = entry;
			}
			chunkBytes += entryBytes;
		}
		if (chunk.length > 0) out.push({ topics: chunk, recover });
		return out;
	}

	/** @param {{ ref: number, recover?: Record<string, { offset: number, epoch?: number }> }} frame */
	function sendRecoveryFrame(frame) {
		const ws = socket();
		if (!ws || ws.readyState !== SOCKET_OPEN) return;
		flushPendingUnsubscribes();
		const text = JSON.stringify(frame);
		if (frame.recover) {
			for (const topic of Object.keys(frame.recover)) {
				pendingRecoveries.set(topic, { ref: frame.ref, epoch: frame.recover[topic].epoch });
				lastSeenSeqs.set(topic, frame.recover[topic].offset);
			}
		}
		ws.send(text);
	}

	/** @param {{ topic: string, ref?: number | string, epoch?: number }} ack @param {boolean} accepted */
	function finishRecovery(ack, accepted) {
		const pending = pendingRecoveries.get(ack.topic);
		if (!pending || ack.ref !== pending.ref) return;
		pendingRecoveries.delete(ack.topic);
		if (accepted && pending.highest !== undefined) {
			const ackEpoch = typeof ack.epoch === 'number' ? ack.epoch : undefined;
			if ((pending.highestEpoch !== undefined || !epochedTopics.has(ack.topic)) &&
				(ackEpoch === undefined || (pending.highestEpoch ?? pending.epoch) === undefined || (pending.highestEpoch ?? pending.epoch) === ackEpoch)) {
				const previous = lastSeenSeqs.get(ack.topic);
				if (previous === undefined || pending.highest > previous) lastSeenSeqs.set(ack.topic, pending.highest);
				if (pending.highestEpoch !== undefined) {
					epochedTopics.add(ack.topic);
					lastSeenEpochs.set(ack.topic, pending.highestEpoch);
				}
			}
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
		const ws = socket();
		if (!ws || ws.readyState !== SOCKET_OPEN) return;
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
				if (subscribedTopics.has(topic) && !managedTopics.has(topic)) socket().send(JSON.stringify({ type: 'subscribe', topic, ref: nextSubscribeRef++ }));
			});
			return;
		}
		for (const { topics: chunk } of chunkSubscriptions(batch, false)) {
			if (debug) console.log('[ws] subscribe-batch ->', chunk);
			_flowSend(() => {
				const topics = chunk.filter(topic => subscribedTopics.has(topic) && !managedTopics.has(topic));
				if (topics.length) socket().send(JSON.stringify({ type: 'subscribe-batch', topics, ref: nextSubscribeRef++ }));
			});
		}
	}

	// Unsubscribe coalescer (active when the server confirmed `unsubscribeBatch`
	// via `hello-ok`). Multiple release()/unsubscribe() calls in the same microtask
	// collapse to a single `unsubscribe-batch` frame; a single topic stays a plain
	// `unsubscribe` frame. Legacy servers without `hello-ok` keep synchronous
	// per-topic `unsubscribe` frames unchanged. Coalescing never reorders the
	// wire: every later frame that names topics or reaches application code
	// flushes the held unsubscribes ahead of it, so a later message that makes
	// the server subscribe the socket again is not undone by an earlier
	// release. That is the coalesced subscribe and the recovery frame here, and
	// through `flush` below the connection's send, sendQueued, sendSerialized
	// and request replies, and the ingress bind announce and binary ingress
	// frame. Exempt are the frames that touch no topic membership: `hello`
	// (capabilities only; on a fresh socket nothing can be held, since batching
	// turns on with that socket's `hello-ok`), `request-n` (the flow-control
	// window) and `liveness` with its clock-sync ping (connection health).
	/** @type {string[] | null} */
	let pendingUnsubscribes = null;
	let pendingUnsubscribeGen = -1;

	function flushPendingUnsubscribes() {
		const batch = pendingUnsubscribes;
		const gen = pendingUnsubscribeGen;
		pendingUnsubscribes = null;
		if (!batch || batch.length === 0 || gen !== connectionGeneration()) return;
		const ws = socket();
		if (!ws || ws.readyState !== SOCKET_OPEN) return;
		/** @type {Set<string>} */
		const seen = new Set();
		/** @type {string[]} */
		const topics = [];
		for (let i = 0; i < batch.length; i++) {
			const t = batch[i];
			if (!topicRefCounts.has(t) && !seen.has(t)) {
				seen.add(t);
				topics.push(t);
			}
		}
		if (topics.length === 0) return;
		if (topics.length === 1) {
			ws.send(JSON.stringify({ type: 'unsubscribe', topic: topics[0] }));
			return;
		}
		for (const { topics: chunk } of chunkSubscriptions(topics, false)) {
			ws.send(JSON.stringify({ type: 'unsubscribe-batch', topics: chunk }));
		}
	}

	// Topics the server refused with RATE_LIMITED, waiting to be asked for
	// again. That reason means a per-connection bound was momentarily full,
	// not that the topic is forbidden - the server frees the budget as its
	// in-flight work settles, so the condition clears on its own and the
	// only wrong answer is to stop asking. Every other denial reason is a
	// decision about the topic and is surfaced, never retried.
	//
	// This matters most where the refusal is most likely: a reconnect
	// resubscribe sends every topic at once, so a large subscription set
	// against a slow authorization hook can exceed the server's in-flight
	// budget and have its tail refused. Without the retry those topics stay
	// in `subscribedTopics` - the application believes it is subscribed -
	// while the server never enrolled them, and nothing corrects it until
	// the next reconnect.
	// Topic -> attempts made so far, which is also the backoff step. The
	// reason is not exclusively the transient bound: the landed-subscription
	// cap answers RATE_LIMITED too, and an application hook may return it as
	// its own throttle - and a hook-issued one is re-run by every retry, so
	// an unbounded loop would amplify the very load the app was shedding.
	// Retrying therefore backs off and gives up, leaving the denial surfaced
	// on the `denials` store for the application to act on.
	/** @type {Map<string, number>} */
	const rateLimitedTopics = new Map();
	/** @type {Map<string, number>} */
	const pendingRetryRefs = new Map();
	/** @type {ReturnType<typeof setTimer> | null} */
	let rateLimitedTimer = null;
	const RATE_LIMITED_RETRY_MS = 250;
	const RATE_LIMITED_MAX_ATTEMPTS = 6;

	function flushRateLimitedRetries() {
		rateLimitedTimer = null;
		// Still-wanted topics only: one released between the refusal and here
		// must not be resurrected by its own retry.
		const topics = [...rateLimitedTopics.keys()].filter((t) => subscribedTopics.has(t) && !managedTopics.has(t));
		for (const topic of [...rateLimitedTopics.keys()]) {
			if (!subscribedTopics.has(topic) || managedTopics.has(topic)) rateLimitedTopics.delete(topic);
		}
		if (topics.length === 0) return;
		const ws = socket();
		if (!ws || ws.readyState !== SOCKET_OPEN) return; // the reopen resubscribes everything
		// Include recovery: a topic refused during a
		// reconnect resubscribe was asking for its missed tail as well, and the
		// truncated frame served no replay for it. Re-asking without the offset
		// would restore the subscription and silently drop the gap. Outside a
		// reconnect no topic carries a tracked seq, so `recover` is null and the
		// frame is byte-identical to a plain resubscribe.
		for (const { topics: chunk, recover } of chunkSubscriptions(topics, true)) {
			const frame = { type: 'subscribe-batch', topics: chunk, ref: nextSubscribeRef++ };
			if (recover !== null) frame.recover = recover;
			if (debug) console.log('[ws] subscribe-batch retry ->', chunk, recover ? '(+recover)' : '');
			const generation = connectionGeneration();
			for (const topic of chunk) pendingRetryRefs.set(topic, frame.ref);
			_flowSend(() => {
				if (generation !== connectionGeneration()) return;
				const wanted = chunk.filter(topic => subscribedTopics.has(topic) && !managedTopics.has(topic) && pendingRetryRefs.get(topic) === frame.ref);
				for (const topic of wanted) pendingRetryRefs.delete(topic);
				if (wanted.length === 0) return;
				if (wanted.length !== chunk.length) {
					frame.topics = wanted;
					if (frame.recover) {
						const recover = {};
						for (const topic of wanted) if (frame.recover[topic]) recover[topic] = frame.recover[topic];
						frame.recover = recover;
					}
				}
				sendRecoveryFrame(frame);
			});
		}
	}

	/** @param {string} topic */
	function retryRateLimitedSubscribe(topic) {
		if (!subscribedTopics.has(topic) || managedTopics.has(topic)) return;
		const attempts = (rateLimitedTopics.get(topic) ?? 0) + 1;
		if (attempts > RATE_LIMITED_MAX_ATTEMPTS) {
			// Out of attempts: this is not the transient bound clearing, so stop
			// asking and leave the denial standing on the store.
			rateLimitedTopics.delete(topic);
			return;
		}
		rateLimitedTopics.set(topic, attempts);
		// One timer for the whole refused set, so a refused batch costs one
		// retry frame per chunk rather than one per topic, and it runs at the
		// pace of the LEAST-retried topic in the set - a fresh refusal is never
		// made to wait out another topic's backoff. Jittered, because every
		// connection refused by the same full server would otherwise retry in
		// the same instant and refill it together.
		if (rateLimitedTimer) return;
		let step = attempts;
		for (const n of rateLimitedTopics.values()) if (n < step) step = n;
		const base = RATE_LIMITED_RETRY_MS * Math.pow(2, step - 1);
		const generation = connectionGeneration();
		rateLimitedTimer = setTimer(() => {
			if (generation === connectionGeneration()) flushRateLimitedRetries();
		}, base + dispersedReconnectDelay(0, base));
	}

	function clearSubscriptionRetries() {
		if (rateLimitedTimer !== null) clearTimer(rateLimitedTimer);
		rateLimitedTimer = null;
		rateLimitedTopics.clear();
	}

	/**
	 * Subscribe to a topic (ref-counted).
	 * Multiple callers can subscribe; the WS subscription is sent on the first ref.
	 *
	 * Outgoing frames are microtask-batched: N subscribe(topic) calls in
	 * the same microtask collapse to one subscribe-batch frame, so a page
	 * mounting many streams triggers the server's subscribeBatch hook
	 * once instead of N per-topic subscribe hook calls. Single-topic case
	 * stays as a plain subscribe frame.
	 * @param {string} topic
	 */
	function subscribe(topic) {
		const count = topicRefCounts.get(topic) || 0;
		topicRefCounts.set(topic, count + 1);
		if (count > 0) return; // Already subscribed at WS level
		// __-prefixed topics are framework broadcast taps, not wire subscriptions:
		// the plugin or extension that owns the topic manages server-side subscriber
		// membership directly (via ws.subscribe / platform.subscribe), and the client
		// only needs the local topicStores entry that onTopic already registered for
		// inbound dispatch. Skip the wire frame entirely - it would be rejected by
		// the default INVALID_TOPIC gate anyway, and the round-trip adds nothing.
		// Excluded from subscribedTopics for the same reason: the reconnect-resubscribe
		// path must not re-emit a frame the server will deny.
		//
		// Server-MANAGED topics take the identical path: the server already
		// subscribed the socket (its stream RPC ran platform.subscribe), so the
		// client subscribe frame is redundant, and under wire-subscribe
		// authorization a reconnect resubscribe would race ahead of the server's
		// re-subscribe and be denied. Same skip: dispatch via the topic store,
		// never a wire frame, never the resubscribe-batch.
		if ((topic.charCodeAt(0) === 95 && topic.charCodeAt(1) === 95) || managedTopics.has(topic)) return;
		subscribedTopics.add(topic);
		if (socket()?.readyState !== SOCKET_OPEN) return;
		if (!pendingSubscribes) {
			pendingSubscribes = [];
			microtask(flushPendingSubscribes);
		}
		pendingSubscribes.push(topic);
	}

	/**
	 * Release a ref-counted subscription. Unsubscribes at WS level when count hits 0.
	 * @param {string} topic
	 */
	function release(topic) {
		const count = topicRefCounts.get(topic) || 0;
		if (count <= 1) {
			topicRefCounts.delete(topic);
			doUnsubscribe(topic);
		} else {
			topicRefCounts.set(topic, count - 1);
		}
	}

	/**
	 * Force-unsubscribe from a topic (public API - ignores ref count).
	 * @param {string} topic
	 */
	function unsubscribe(topic) {
		topicRefCounts.delete(topic);
		doUnsubscribe(topic);
	}

	/**
	 * Internal: actually send unsubscribe and clean up stores.
	 * @param {string} topic
	 */
	function doUnsubscribe(topic) {
		// Drop the managed mark (re-added on the next server-driven attach) to keep
		// the set bounded across churn of dynamic topics.
		if (singleton === connection) managedTopics.delete(topic);
		subscribedTopics.delete(topic);
		pendingRecoveries.delete(topic);
		pendingRetryRefs.delete(topic);
		rateLimitedTopics.delete(topic);
		topicStores.delete(topic);
		// Clean up topic+event filtered stores for this topic
		for (const key of eventStores.keys()) {
			if (key.startsWith(topic + '\0')) eventStores.delete(key);
		}
		if (debug) console.log('[ws] unsubscribe ->', topic);
		// __-prefixed topics are framework broadcast taps: the client never sent a
		// wire subscribe (the server's INVALID_TOPIC gate would reject one) and holds
		// no wire-level subscription state, so there is nothing for the server to
		// release - skip the frame, exactly as subscribe() did.
		if (topic.charCodeAt(0) === 95 && topic.charCodeAt(1) === 95) return;
		// Server-managed topics are the opposite of __-prefixed here. subscribe() skips
		// their wire frame because the server established the subscription itself (its
		// stream RPC ran platform.subscribe: real ws.subscribe membership plus the
		// subscribe hook chain), so a client subscribe would be redundant and would
		// race the server's re-subscribe on reconnect. Release is not symmetric: the
		// client is the only party that knows when the last local ref dropped, so it
		// MUST send the unsubscribe frame. Suppressing it would leave the socket
		// subscribed to a topic nothing consumes (publishes keep flowing, the server's
		// subscription total drifts) and would never fire the app's unsubscribe hook -
		// and everything chained on it - until the socket closes. The frame is not an
		// authorization surface and the server release path is idempotent (an absent
		// subscription unsubscribes to a no-op, the membership delete reports false, and
		// the unsubscribe hook chain is required to be idempotent), so a framework that
		// also sends its own release frame stays correct.
		const ws = socket();
		if (ws?.readyState === SOCKET_OPEN) {
			if (frames.unsubscribeBatch) {
				if (!pendingUnsubscribes) {
					pendingUnsubscribes = [];
					pendingUnsubscribeGen = connectionGeneration();
					microtask(flushPendingUnsubscribes);
				}
				pendingUnsubscribes.push(topic);
			} else {
				ws.send(JSON.stringify({ type: 'unsubscribe', topic }));
			}
		}
	}


	/**
	 * Get a reactive store for a topic (all events).
	 * @param {string} topic
	 * @returns {import('./client.js').TopicStore<import('./client.js').WSEvent>}
	 */
	function onTopic(topic) {
		// Register the store immediately so messages dispatched before any
		// Svelte subscriber arrives are captured in the writable's current value.
		let store = topicStores.get(topic);
		if (!store) {
			store = writable(null);
			topicStores.set(topic, store);
			// If nothing subscribes before the next microtask, remove the entry.
			// Guards against accumulating entries for topics that are constructed
			// but never actually used (e.g. dead code paths, conditional renders
			// that never mount). Safe: if another wrapper for the same topic has
			// an active subscriber, topicRefCounts will be non-empty and we skip.
			const ownStore = store;
			microtask(() => {
				if (subs === 0 && !topicRefCounts.has(topic) && topicStores.get(topic) === ownStore) {
					topicStores.delete(topic);
				}
			});
		}

		// Ref-counted: subscribes to WS topic when first Svelte subscriber
		// arrives, releases when last leaves.
		let subs = 0;
		function wrappedSubscribe(fn) {
			if (subs++ === 0) {
				// After a full unsubscribe cycle, release() deletes the store from
				// the map. Re-register (or adopt a concurrent store) so that new
				// messages are dispatched to this wrapper.
				const current = topicStores.get(topic);
				if (!current) {
					store = writable(null);
					topicStores.set(topic, store);
				} else if (current !== store) {
					store = current;
				}
				subscribe(topic);
			}
			const unsub = store.subscribe(fn);
			return () => {
				unsub();
				if (--subs === 0) release(topic);
			};
		}

		const wrapped = { subscribe: wrappedSubscribe };
		return { subscribe: wrappedSubscribe, scan: makeScan(wrapped) };
	}

	/**
	 * Get a reactive store for a specific topic+event combo (data only).
	 * @param {string} topic
	 * @param {string} event
	 * @returns {import('./client.js').TopicStore<unknown>}
	 */
	function onEvent(topic, event) {
		const key = `${topic}\0${event}`;
		// Same register-at-call-time and refresh-on-resubscribe pattern as onTopic.
		let store = eventStores.get(key);
		if (!store) {
			store = writable(null);
			eventStores.set(key, store);
			const ownStore = store;
			microtask(() => {
				if (subs === 0 && !topicRefCounts.has(topic) && eventStores.get(key) === ownStore) {
					eventStores.delete(key);
				}
			});
		}

		let subs = 0;
		function wrappedSubscribe(fn) {
			if (subs++ === 0) {
				const current = eventStores.get(key);
				if (!current) {
					store = writable(null);
					eventStores.set(key, store);
				} else if (current !== store) {
					store = current;
				}
				subscribe(topic);
			}
			const unsub = store.subscribe(fn);
			return () => {
				unsub();
				if (--subs === 0) release(topic);
			};
		}

		const wrapped = { subscribe: wrappedSubscribe };
		return { subscribe: wrappedSubscribe, scan: makeScan(wrapped) };
	}

	// Dispatch a single inbound event envelope through the per-topic
	// store ladder. Extracted so that a batched frame ({type:'batch',
	// events:[...]}) can drive each contained event through the same
	// path - indistinguishable from N individual frames except for
	// the latency drop and the lower onmessage bill.
	//
	// The frame state in client-connection.js keeps the same sequence rules
	// for the frames before a plane attaches; test/client-late-plane.test.js
	// compares the two copies, so change both together.
	//
	// `json` says the frame arrived as JSON text, the only carriage of an
	// external-source gap notice (PROTOCOL.md section 4.1). Binary frames pass
	// nothing, so they are never marked.
	/**
	 * @param {any} msg
	 * @param {boolean} [json]
	 */
	function dispatchEvent(msg, json) {
		/** @type {import('./client.js').WSEvent} */
		const wsEvent = { topic: msg.topic, event: msg.event, data: msg.data };
		// Additive frame metadata rides the dispatched envelope: `t` is a
		// codec-reconstructed server stamp (the time axis interpolation
		// ingests), `seq` the per-topic sequence. Consumers that never read
		// them are unaffected - the store merges ignore extra fields.
		if (typeof msg.t === 'number') wsEvent.t = msg.t;
		if (typeof msg.seq === 'number') {
			wsEvent.seq = msg.seq;
			if (typeof msg.epoch === 'number' && (msg.epoch >>> 0) === msg.epoch) wsEvent.epoch = msg.epoch;
		}
		if (typeof msg.j === 'number') wsEvent.j = msg.j;
		if (json === true && msg.event === '__realtime.gap' && isSourceGapFrame(msg)) wsEvent.sourceGap = true;
		if (debug) console.log('[ws] <-', msg.topic, msg.event, msg.data);
		if (typeof msg.seq === 'number') {
			const frameEpoch = wsEvent.epoch;
			const ackedEpoch = lastSeenEpochs.get(msg.topic);
			if (frameEpoch !== undefined ? (ackedEpoch === undefined || frameEpoch === ackedEpoch) : !epochedTopics.has(msg.topic)) {
				const pending = pendingRecoveries.size === 0 ? undefined : pendingRecoveries.get(msg.topic);
				if (pending) {
					if (frameEpoch !== undefined) {
						if (pending.highestEpoch === undefined || (frameEpoch === pending.highestEpoch && msg.seq > pending.highest)) {
							pending.highest = msg.seq;
							pending.highestEpoch = frameEpoch;
						}
						epochedTopics.add(msg.topic);
					} else if (pending.highestEpoch === undefined && (pending.highest === undefined || msg.seq > pending.highest)) {
						pending.highest = msg.seq;
					}
				} else {
					const prev = lastSeenSeqs.get(msg.topic);
					if (prev === undefined || msg.seq > prev) lastSeenSeqs.set(msg.topic, msg.seq);
					if (frameEpoch !== undefined) {
						epochedTopics.add(msg.topic);
						if (ackedEpoch === undefined) lastSeenEpochs.set(msg.topic, frameEpoch);
					}
				}
			}
		} else if ((msg.event === 'truncated' || msg.event === 'rehydrate' || msg.event === 'gap' ||
			msg.event === 'denied' || (msg.event === 'end' && msg.data?.truncated === true)) &&
			typeof msg.topic === 'string' && msg.topic.charCodeAt(0) === 95 &&
			msg.topic.charCodeAt(1) === 95 && msg.topic.startsWith('__replay:')) {
			// A lost window invalidates the offset, not its sequence-space
			// identity. Truncation keeps that identity; a gap keeps the old
			// epoch so the server's new one forces a cold rehydrate. Only an
			// explicit rehydrate announces the replacement generation.
			const baseTopic = msg.topic.slice('__replay:'.length);
			lastSeenSeqs.delete(baseTopic);
			const pending = pendingRecoveries.get(baseTopic);
			if (pending) { pending.highest = undefined; pending.highestEpoch = undefined; }
			if (msg.event === 'rehydrate' && typeof msg.data?.epoch === 'number') {
				lastSeenEpochs.set(baseTopic, msg.data.epoch);
				if (pending) pending.epoch = -1;
			}
		}
		latestEvent = wsEvent;
		if (eventsSubscribed) eventsStore.set(wsEvent);
		const tStore = topicStores.get(msg.topic);
		if (tStore) tStore.set(wsEvent);
		if (eventStores.size > 0) {
			const eStore = eventStores.get(`${msg.topic}\0${msg.event}`);
			if (eStore) eStore.set(wsEvent.sourceGap === true ? { data: msg.data, sourceGap: true } : { data: msg.data });
		}
	}

	/**
	 * Decode a `0x03` frame on a topic with a registered codec.
	 * @param {{ prefix: string, codec: any }} match
	 * @param {{ schemaVersion: number, seq: number, payload: Uint8Array, epoch?: number }} parsed
	 * @param {string} topic
	 * @param {any} [parsedTopic]
	 */
	function codecFrame(match, parsed, topic, parsedTopic) {
		// The resolved topic name rides as the fifth decode argument so a
		// sink codec that serves several documents on one prefix can route
		// the frame to the right replica; per-PREFIX decoder state cannot
		// carry that. Any codec-owned parsed topic metadata cached on the
		// wire-id entry rides as the sixth. Non-sink codecs ignore them.
		const decoded = match.codec.decode(parsed.payload, ensureDecoderState(match.prefix, match.codec), parsed.schemaVersion, parsed.seq, topic, parsedTopic);
		// A sink codec applies the frame in place inside decode (e.g.
		// into a local document replica) and drives its own reactive
		// surface, so there is no store event to dispatch even when
		// decode returns a value. A normal codec returns { event, data }
		// for the shared store ladder; a null return from a normal codec
		// is a decode miss (unknown opcode/version) and the frame drops.
		if (decoded && !match.codec.sink) {
			const out = { topic, event: decoded.event, data: decoded.data };
			if (parsed.seq > 0) {
				out.seq = parsed.seq;
				if (typeof parsed.epoch === 'number') out.epoch = parsed.epoch;
			}
			// Additive codec metadata (e.g. the cursor wire's server
			// stamp): rides the dispatched event for consumers that
			// want it; the store merge ignores it.
			if (decoded.t !== undefined) out.t = decoded.t;
			dispatchEvent(out);
		}
	}

	Object.assign(connection, {
		events: { subscribe: eventsStore.subscribe },
		on: onTopic,
		_onEvent: onEvent,
		_release: release,
		subscribe,
		unsubscribe,
		_hasWireTopic: (topic) => subscribedTopics.has(topic),
		// Internal-only subscription to the connection's flow-control health.
		// A boolean (degraded yes/no) is the only thing that crosses this
		// accessor - no window count, deadline, or any internal accounting
		// value. The realtime layer folds it into realtime.health. Emits the
		// current value on subscribe; returns an unsubscribe.
		_onLeaseDegraded(cb) {
			_onFlowDegraded = typeof cb === 'function' ? cb : null;
			if (_onFlowDegraded) _onFlowDegraded(_flowDegraded);
			return () => { _onFlowDegraded = null; };
		},
		// Internal-only subscription to per-topic subscribe acks (`subscribed`
		// and `subscribe-denied`) so plugins such as replay can react when a
		// delayed or retried subscribe lands on the active connection.
		_onSubscribeAck(cb) {
			if (typeof cb !== 'function') return () => {};
			subscribeAckListeners.add(cb);
			return () => { subscribeAckListeners.delete(cb); };
		}
	});

	return {
		// A new attempt starts: recoveries and retries of the old socket are void.
		// Another frame is about to leave on this socket: unsubscribes held for
		// coalescing go first.
		flush: flushPendingUnsubscribes,
		attempt() {
			pendingRecoveries.clear();
			pendingRetryRefs.clear();
			pendingUnsubscribes = null;
		},
		// A new socket: the server resets its codec state (the core drops the
		// topic-ids it reassigns).
		reset() {
			resetWireDecoderStates();
			pendingUnsubscribes = null;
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
			if (subscribedTopics.size > 0) {
				for (const { topics, recover } of chunkSubscriptions([...subscribedTopics], true)) {
					const frame = { type: 'subscribe-batch', topics, ref: nextSubscribeRef++ };
					if (recover !== null) frame.recover = recover;
					if (debug) console.log('[ws] resubscribe-batch ->', topics, recover ? '(+recover)' : '');
					sendRecoveryFrame(frame);
				}
			}
		},
		clear: clearSubscriptionRetries,
		event: dispatchEvent,
		/** @param {ArrayBuffer} data */
		binary(data) {
			readBinaryFrame(frames.wireIds, data, debug, dispatchEvent, codecFrame);
		},
		/** @returns {boolean} whether the frame was one of the plane's own */
		control(msg) {
			// Flow-control and topic-id frames go to the frame state, which
			// records them; a fresh window is then applied here and drains any
			// queued flow-controlled sends.
			if (frames.control(msg)) {
				_flowActive = frames.leaseActive;
				if ((msg.type === 'lease' || (msg.type === 'hello-ok' && msg.lease != null && typeof msg.lease === 'object' && typeof msg.lease.count === 'number' && typeof msg.lease.ttlMs === 'number')) && frames.lease !== null) {
					_applyFlowWindow(frames.lease);
				}
				return true;
			}
			if (msg.type === 'subscribed' && typeof msg.topic === 'string') {
				finishRecovery(msg, true);
				if (typeof msg.epoch === 'number') {
					const prevEpoch = lastSeenEpochs.get(msg.topic);
					if (prevEpoch !== undefined && prevEpoch !== msg.epoch) lastSeenSeqs.delete(msg.topic);
					lastSeenEpochs.set(msg.topic, msg.epoch);
				}
				// The topic landed, so its backoff has served its purpose: a
				// later refusal is a new episode and starts from the first step.
				rateLimitedTopics.delete(msg.topic);
				if (debug) console.log(formatDiagnostic({
					source: 'svelte-adapter-uws',
					component: 'client.subscription',
					event: 'client.subscription.accepted',
					severity: 'debug',
					message: 'The server accepted a topic subscription.',
					attributes: { topic: msg.topic, ref: msg.ref, epoch: msg.epoch }
				}));
				notifySubscribeAck({ type: 'subscribed', topic: msg.topic });
				return true;
			}
			if (msg.type === 'subscribe-denied' && typeof msg.topic === 'string' && typeof msg.reason === 'string') {
				finishRecovery(msg, false);
				console.warn(formatDiagnostic({
					source: 'svelte-adapter-uws',
					component: 'client.subscription',
					event: 'client.subscription.denied',
					severity: 'warn',
					message: 'The server denied a topic subscription.',
					attributes: {
						topic: msg.topic,
						reason: msg.reason,
						ref: msg.ref,
						help: 'https://svti.me/subscribe-denied'
					}
				}));
				link.denials.set({ topic: msg.topic, reason: msg.reason, ref: msg.ref });
				notifySubscribeAck({ type: 'subscribe-denied', topic: msg.topic, reason: msg.reason });
				// RATE_LIMITED is a momentarily-full server bound, not a
				// verdict on the topic: ask again shortly rather than
				// leaving the application believing it is subscribed.
				if (msg.reason === 'RATE_LIMITED') retryRateLimitedSubscribe(msg.topic);
				return true;
			}
			return false;
		}
	};
}

/**
 * Every connection's topic surface: `on`, `subscribe`, `unsubscribe`,
 * `events` and the rest. Call it on a connection before using any of them; it
 * returns the connection.
 *
 * The call below runs once, when this module loads, and from then on the core
 * attaches the plane to every connection it creates. A connection that already
 * exists attaches it here, and the plane starts from the frame state that
 * connection kept since its first frame - the same state a plane attached at
 * creation would have built. It is annotated pure on purpose: a bundler keeps
 * it only while something reads `withTopics`, so a bundle that never uses a
 * topic drops this module whole.
 */
export const withTopics = /* @__PURE__ */ provideTopicPlane(createTopicPlane);
