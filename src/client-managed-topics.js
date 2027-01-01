// The part of the topic plane that every page with a topic needs: per-topic
// stores, the count of their readers, the release of a topic nobody reads any
// more, and the events themselves, JSON or binary. Topics that the server
// subscribes, as a framework does from its own messages, need nothing else.
// client-topics.js adds the topics that the client subscribes itself.
//
// It is its own module so a bundle that only reads connection state - the
// `status` store, `ready()`, `failure` - carries none of it. The
// `withPlane` declaration at the bottom is what links it in.
import { clientWritable as writable, subscribeWithCleanup } from './client-store.js';
import { microtask } from './client-runtime.js';
import { formatDiagnostic } from './client-diagnostic.js';
import { SOCKET_OPEN, singleton, codecs, provideTopicPlane, readBinaryFrame, recordFrameReceipt, withDenials } from './client-connection.js';
import { utf8ByteLength } from './runtime/utils/wire-revision.js';

/**
 * Topics a framework has marked SERVER-MANAGED: the server subscribes the
 * socket itself (via `platform.subscribe`, e.g. from svelte-realtime's stream
 * RPC), so the client must NOT emit its own `subscribe` wire frame for them and
 * must NOT include them in the reconnect resubscribe-batch. Dispatch still
 * flows through the topic store the same way - only the redundant outbound
 * subscribe frame is suppressed, exactly as the client already does for
 * `__`-prefixed framework taps. This keeps the connection quiet (no duplicate
 * subscribe) and avoids a reconnect resubscribe racing ahead of the
 * server's re-subscribe under wire-subscribe authorization (where the server
 * would reject a not-yet-authorized topic). Process-global: a topic is managed
 * for whichever connection subscribes it, which for the singleton client is the
 * only one.
 * @type {Set<string>}
 */
export const managedTopics = new Set();

/**
 * Prefixes of the `__` topics the client does subscribe on the wire: a plugin
 * client whose server hook runs on that frame adds its own.
 * @type {Set<string>}
 */
export const wirePrefixes = new Set();

const isReserved = topic => +topic.startsWith('__');
const isServerTap = topic => isReserved(topic) && ![...wirePrefixes].some(prefix => topic.startsWith(prefix));

// Wire-frame ceilings for subscribe-batch chunking. Match the server's
// control-message limits: 8192 byte parse ceiling and 256-topic batch
// cap. The envelope-bytes prelude leaves room for the {type, ref}
// scaffolding around the topics array.
const SUBSCRIBE_BATCH_ENVELOPE_BYTES = 50;
const SUBSCRIBE_BATCH_MAX_BYTES = 8000;
const SUBSCRIBE_BATCH_MAX_TOPICS = 200;

/**
 * Chunk subscribe and unsubscribe frames within the same byte and topic
 * limits. A resubscribe includes tracked offsets and epochs; the recovery
 * map and its topic keys count toward the same byte limit.
 * @param {string[]} topics
 * @param {(topic: string) => { offset: number, epoch?: number } | null} [entryOf]
 * @returns {{ topics: string[], recover: Record<string, { offset: number, epoch?: number }> | null }[]}
 */
export function chunkTopics(topics, entryOf) {
	const out = [];
	let chunk = [];
	/** @type {Record<string, { offset: number, epoch?: number }> | null} */
	let recover = null;
	let chunkBytes = SUBSCRIBE_BATCH_ENVELOPE_BYTES;
	// Plugin topics go last, in frames of their own: a hook that is asked about
	// one and joins it is then never asked about an ordinary topic as well.
	for (const t of topics.sort((a, b) => isReserved(a) - isReserved(b))) {
		const topicBytes = utf8ByteLength(JSON.stringify(t));
		let entryBytes = topicBytes + 1;
		const entry = entryOf?.(t) ?? null;
		if (entry !== null) {
			// The recover map's contribution to the frame: `"topic":{...},`.
			entryBytes += topicBytes + utf8ByteLength(JSON.stringify(entry)) + 2;
		}
		if (chunk.length > 0 && (isReserved(t) !== isReserved(chunk[0]) || chunk.length >= SUBSCRIBE_BATCH_MAX_TOPICS || chunkBytes + entryBytes > SUBSCRIBE_BATCH_MAX_BYTES)) {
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

/**
 * Build the topic plane for one connection: add its methods to the
 * connection object and return the hooks the core calls.
 *
 * @param {any} connection
 * @param {{ debug: boolean, retryInternalError: boolean, socket: () => WebSocket | null, generation: () => number, denials?: (denial: { topic: string, reason: string, ref: number | string }) => void, frames: any }} link
 * @param {any} plane The one that the connection has.
 */
export function createManagedTopics(connection, link, plane) {
	if (plane !== null) return plane;
	const { debug, socket, generation: connectionGeneration, frames } = link;

	/** The topics this client subscribes itself, once client-topics.js is there. @type {any} */
	let own = null;

	function openSocket() {
		const ws = socket();
		return ws?.readyState === SOCKET_OPEN ? ws : null;
	}

	/** @type {Map<string, number>} */
	const topicRefCounts = frames.topicRefCounts;

	// The binary topic-ids, per-topic seqs and epochs, the flow-control window
	// and the latest event live in the connection's frame state, which the core
	// keeps from its first frame: a plane attached to a connection that is
	// already open starts from everything that connection has seen.

	// The decoder states of this connection's codecs, cleared on each (re)connect
	// alongside the topic-ids.
	/** @type {Map<string, any>} */
	const decoderStates = new Map();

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

	// Whether subscribe frames wait for a window of the server, for the
	// realtime layer. Only client-topics.js sends such frames.
	let degraded = false;
	/** @type {((degraded: boolean) => void) | null} */
	let onDegraded = null;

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
		const ws = openSocket();
		if (!ws) return;
		const topics = [...new Set(batch)].filter(topic => !topicRefCounts.has(topic));
		for (const { topics: chunk } of chunkTopics(topics)) sendUnsubscribe(ws, chunk);
	}

	/** @param {WebSocket} ws @param {string[]} topics */
	function sendUnsubscribe(ws, topics) {
		ws.send(JSON.stringify(topics.length > 1 ? { type: 'unsubscribe-batch', topics } : { type: 'unsubscribe', topic: topics[0] }));
		own?.left(topics);
	}

	/**
	 * Count a reader of a topic (ref-counted). The first one of a topic the
	 * client subscribes itself sends the subscribe frame.
	 * @param {string} topic
	 */
	function subscribe(topic) {
		const count = topicRefCounts.get(topic) || 0;
		topicRefCounts.set(topic, count + 1);
		if (count > 0) return; // Already subscribed at WS level
		frames.inactiveTopics.delete(topic);
		// __-prefixed topics are framework broadcast taps, not wire subscriptions:
		// the plugin or extension that owns the topic manages server-side subscriber
		// membership directly (via ws.subscribe / platform.subscribe), and the client
		// only needs the local topicStores entry that onTopic already registered for
		// inbound dispatch. Skip the wire frame and the reconnect resubscribe. A
		// prefix in wirePrefixes is the exception: its plugin joins on the frame.
		//
		// Server-MANAGED topics take the identical path: the server already
		// subscribed the socket (its stream RPC ran platform.subscribe), so the
		// client subscribe frame is redundant, and under wire-subscribe
		// authorization a reconnect resubscribe would race ahead of the server's
		// re-subscribe and be denied. Same skip: dispatch via the topic store,
		// never a wire frame, never the resubscribe-batch.
		if (isServerTap(topic) || managedTopics.has(topic)) return;
		own?.subscribe(topic);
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
		frames.retainInactive(topic);
		own?.forget(topic);
		topicStores.delete(topic);
		if (debug) console.log('[ws] unsubscribe ->', topic);
		// The client never sent a wire subscribe for a framework tap, so there is
		// nothing for the server to release.
		if (isServerTap(topic)) return;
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
		const ws = openSocket();
		if (ws) {
			if (frames.unsubscribeBatch) {
				if (!pendingUnsubscribes) {
					pendingUnsubscribes = [];
					pendingUnsubscribeGen = connectionGeneration();
					microtask(flushPendingUnsubscribes);
				}
				pendingUnsubscribes.push(topic);
			} else {
				sendUnsubscribe(ws, [topic]);
			}
		}
	}

	/**
	 * @template T
	 * @param {string} topic
	 * @param {Map<string, import('svelte/store').Writable<T>>} stores
	 * @param {string} key
	 */
	function topicStore(topic, stores, key) {
		let subs = 0;
		// Register now to capture events before the first reader, but unpin
		// an unused store once any synchronous subscribers have had their turn.
		let store = stores.get(key);
		if (!store) {
			store = writable(null);
			stores.set(key, store);
			const ownStore = store;
			microtask(() => {
				if (subs === 0 && !topicRefCounts.has(topic) && stores.get(key) === ownStore) stores.delete(key);
			});
		}

		function wrappedSubscribe(fn) {
			if (subs++ === 0) {
				// The last release may have removed the entry. Adopt another
				// reader's current store if one has appeared in the meantime.
				store = stores.get(key);
				if (!store) {
					store = writable(null);
					stores.set(key, store);
				}
				subscribe(topic);
			}
			return subscribeWithCleanup(store, fn, () => {
				if (--subs === 0) release(topic);
			});
		}

		return { subscribe: wrappedSubscribe };
	}

	// Dispatch one inbound event through the per-topic store ladder. Every
	// event of a batched frame ({type:'batch', events:[...]}) takes the same
	// path - indistinguishable from N individual frames except for the latency
	// drop and the lower onmessage bill.
	/**
	 * @param {any} msg
	 * @param {boolean} [json]
	 */
	function dispatchEvent(msg, json) {
		recordFrameReceipt?.(msg);
		const wsEvent = frames.read(msg, json);
		latestEvent = wsEvent;
		if (eventsSubscribed) eventsStore.set(wsEvent);
		topicStores.get(msg.topic)?.set(wsEvent);
		own?.event(msg, wsEvent);
	}

	/** @param {boolean} now */
	function degrade(now) {
		if (now === degraded) return;
		degraded = now;
		onDegraded?.(now);
	}

	/** @param {string} topic @param {string} reason @param {number | string} ref */
	function reportDenial(topic, reason, ref) {
		console.warn(formatDiagnostic('warn', 'client.subscription', 'client.subscription.denied', 'The server denied a topic subscription.', { topic, reason, ref, help: 'https://svti.me/subscribe-denied' }));
		link.denials?.({ topic, reason, ref });
	}

	Object.assign(connection, {
		events: { subscribe: eventsStore.subscribe },
		/**
		 * The events of a topic that the server subscribes itself.
		 * @param {string} topic
		 */
		onManaged(topic) {
			const store = topicStore(topic, topicStores, topic);
			return {
				subscribe(/** @type {(event: any) => void} */ fn) {
					managedTopics.add(topic);
					return store.subscribe(fn);
				}
			};
		},
		// Internal-only subscription to the connection's flow-control health.
		// A boolean (degraded yes/no) is the only thing that crosses this
		// accessor - no window count, deadline, or any internal accounting
		// value. The realtime layer folds it into realtime.health. Emits the
		// current value on subscribe; returns an unsubscribe.
		_onLeaseDegraded(cb) {
			onDegraded = typeof cb === 'function' ? cb : null;
			onDegraded?.(degraded);
			return () => { onDegraded = null; };
		}
	});

	return {
		/**
		 * Add the topics that the client subscribes, once. It gets each function by
		 * itself, because no minifier shortens the names of an object.
		 * @param {(...parts: any[]) => any} create
		 */
		extend(create) { own ??= create(connection, link, openSocket, flushPendingUnsubscribes, subscribe, release, unsubscribe, topicStore, topicStores, reportDenial, degrade); },
		// Another frame is about to leave on this socket: unsubscribes held for
		// coalescing go first.
		flush: flushPendingUnsubscribes,
		// A new attempt starts: recoveries and retries of the old socket are void.
		attempt() {
			frames.recoveries.clear();
			own?.clear();
			pendingUnsubscribes = null;
		},
		// A new socket: the server resets its codec state and per-connection
		// flow-control lease state (the core drops the topic-ids it reassigns).
		reset() {
			codecs?.detach(decoderStates);
			pendingUnsubscribes = null;
			own?.reset();
		},
		open() { own?.open(); },
		clear() { own?.clear(); },
		event: dispatchEvent,
		/** @param {ArrayBuffer} data */
		binary(data) {
			readBinaryFrame(frames.wireIds, data, debug, dispatchEvent, (match, parsed, topic) => codecs?.decode(decoderStates, match, parsed, topic, dispatchEvent));
		},
		/** @param {any} msg */
		control(msg) {
			// Flow-control and topic-id frames go to the frame state, which
			// records them; a fresh window is then applied to what waits for it.
			const window = frames.lease;
			frames.control(msg);
			if (own !== null) own.control(msg, frames.lease !== window);
			else if (msg.type === 'subscribe-denied' && typeof msg.topic === 'string' && typeof msg.reason === 'string') reportDenial(msg.topic, msg.reason, msg.ref);
		}
	};
}

/**
 * The call below runs once, when this module loads, and from then on the core
 * attaches the plane to every connection it creates. A connection that already
 * exists attaches it here, and the plane starts from the frame state that
 * connection kept since its first frame - the same state a plane attached at
 * creation would have built. It is annotated pure on purpose: a bundler keeps
 * it only while something reads `withManagedTopics`, so a bundle that never
 * uses a topic drops this module whole.
 */
const withPlane = /* @__PURE__ */ provideTopicPlane(createManagedTopics);

/**
 * Add the topics that the server subscribes: `onManaged(topic)`, `events` and
 * `denials`. Returns the connection.
 * @param {any} connection
 */
export const withManagedTopics = (connection) => withPlane(withDenials(connection));
