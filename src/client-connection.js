// The browser connection: the singleton every client helper follows, the
// registries plugins write into, and the socket state machine itself.
// src/client.js is the public surface over it. Plugins reach the singleton
// through `clientConnection` instead of the public `connect()`, which would
// reopen a connection the application closed.
//
// Nothing here runs at module evaluation beyond declarations, so a bundler
// keeps only what the importing code reaches.
import { clientWritable as writable } from './client-store.js';
import { readFrame, readPayload } from './client-wire.js';
import { MESSAGE_LIMIT, oversizedBytes, parseWireWelcome, utf8ByteLength, WIRE_REVISION } from './runtime/utils/wire-revision.js';
import { now, monotonicNow, randomFloat, setTimer, setIntervalTimer, clearTimer, clearIntervalTimer, nextReconnectDelay, dispersedReconnectDelay, classifyCloseCode, UNAUTHORIZED_CLOSE_CODE, drainAdvisory, MAX_TIMER_MS } from './client-runtime.js';
import { formatDiagnostic } from './client-diagnostic.js';
import { LEAVE_CLOSE_CODE, REVOCATION_CLOSE_CODE } from './runtime/utils/close-contract.js';

const SOCKET_CONNECTING = 0;
export const SOCKET_OPEN = 1;
const WIRE_RELOAD_INTERVAL_MS = 60000;

// While a Smooth channel waits for a new roster, the receive order of its
// reply and live frames decides which state wins. Keep that bookkeeping
// private, including for unrelated events that happen to carry a states array.
const frameReceiptWatchers = new Map();
export let frameReceipt = 0;
const syncReplyReceipts = new WeakMap();
// The topic plane can ship without Smooth. Install its receiver only while
// a channel is waiting, so other clients can drop the roster bookkeeping.
export let recordFrameReceipt;

export function watchFrameReceipts(topic, pending = 1) {
	let watcher = frameReceiptWatchers.get(topic) ?? { count: 0, active: [] };
	frameReceiptWatchers.set(topic, watcher);
	// Each watch records [first excluded receipt, pending calls, peak overlap].
	const request = [frameReceipt, pending, 0];
	watcher.active.unshift(request);
	watcher.count += pending;
	for (const active of watcher.active) active[2] = Math.max(active[2], watcher.count);
	recordFrameReceipt = receiveFrame;
	return () => {
		if (!watcher) return;
		watcher.active.splice(watcher.active.indexOf(request), 1);
		watcher.count -= pending;
		if (!watcher.count) frameReceiptWatchers.delete(topic);
		watcher = null;
		if (!frameReceiptWatchers.size) recordFrameReceipt = undefined;
	};
}

export function syncReplyReceipt(reply) {
	const { states, topic } = reply;
	const receipt = syncReplyReceipts.get(reply) ?? syncReplyReceipts.get(states) ?? syncReplyReceipts.get(states?.[0]);
	if (!states?.length) {
		// 0 for an omitted roster, 1 for an empty array. Visit sources in
		// priority order, with actual RPCs before lookalike application events.
		for (const list of frameReceiptWatchers.get(topic)?.[+Array.isArray(states)] ?? []) {
			if (list) for (const header of list) {
				// [you, t, ack, receipt, settled]. A match can still be needed by
				// another channel whose transport shared the same reply.
				if (receipt ? header[3] === receipt : header[0] === reply.you && header[1] === reply.t && header[2] === reply.ack) {
					header[4] = true;
					return header[3];
				}
			}
		}
	}
	return receipt;
}

function markSyncReply(reply, frame) {
	const states = reply?.states;
	const array = Array.isArray(states);
	if (!array && typeof reply?.you !== 'string' && typeof reply?.topic !== 'string') return;
	syncReplyReceipts.set(reply, frameReceipt);
	// A wrapper can copy both the reply and its array. The first row is
	// still shared. Empty rosters have no row. A superseded sync may answer
	// last, before the active promise runs. Bound each list by the peak
	// number of overlapping syncs plus the latest candidate.
	if (array) syncReplyReceipts.set(states, frameReceipt);
	const first = states?.[0];
	if (first && typeof first === 'object') syncReplyReceipts.set(first, frameReceipt);
	else if (!states?.length) {
		const watcher = frameReceiptWatchers.get(reply.topic);
		if (!watcher) return;
		const headers = watcher[+array] ??= [];
		// Native RPC, custom envelope, flat sync, flat reply, other event.
		const { event } = frame;
		const slot = frame.topic === '__rpc' ? 0
			: event === 'sync' || event === 'reply'
				? frame.data !== reply ? 1 : event === 'sync' ? 2 : 3
				: 4;
		let list = headers[slot] ??= [];
		const oldest = watcher.active.at(-1);
		if (list.length > oldest[2]) {
			// Reserve candidates for the newest watches first. A reply
			// predating a watch cannot have answered its request. Prefer
			// unsettled replies, then an earlier shared reply.
			const candidates = list.sort((a, b) => a[4] - b[4] || a[3] - b[3]);
			list = headers[slot] = [];
			for (const request of watcher.active) {
				// Keep the full overlap for the longest wait: a late answer
				// to a timed-out request and a shared reply can both look
				// current after the other channels have finished.
				const [after, pending] = request;
				let left = request === oldest ? oldest[2] - list.length : pending;
				for (let i = 0; i < candidates.length && left; i++) {
					if (candidates[i][3] <= after) continue;
					list.push(candidates.splice(i--, 1)[0]);
					left--;
				}
			}
		}
		list.push([reply.you, reply.t, reply.ack, frameReceipt, 0]);
	}
}

function receiveFrame(frame) {
	frameReceipt++;
	const data = frame?.data;
	if (data === null || typeof data !== 'object') return;
	markSyncReply(data.reply, frame);
	markSyncReply(data.data, frame);
	markSyncReply(data, frame);
}

/**
 * Load the page again when the server speaks a newer wire. The tab records the
 * time first, and a reload that still brings back this client is not repeated
 * on its own. During a rolling deployment the reload can land on an old replica,
 * which works until that replica goes away. After a connection to a matching
 * server ('+') the tab may reload again, at most once a minute. The cursor
 * worker shares this guard. Without tab storage the client only retries.
 * @param {number | null} serverRevision
 */
export function followWireRevision(serverRevision) {
	if (serverRevision === null || serverRevision < WIRE_REVISION) return;
	try {
		const key = 'svelte-adapter-uws.reload.' + WIRE_REVISION;
		const last = sessionStorage.getItem(key);
		if (serverRevision === WIRE_REVISION) {
			if (last && !last.endsWith('+')) sessionStorage.setItem(key, last + '+');
			return;
		}
		if (last && !(last.endsWith('+') && Math.abs(now() - parseInt(last, 10)) >= WIRE_RELOAD_INTERVAL_MS)) return;
		const entry = String(now());
		sessionStorage.setItem(key, entry);
		if (sessionStorage.getItem(key) === entry) location.reload();
	} catch { /* Storage or navigation is unavailable. Reconnection is already scheduled. */ }
}

/** @typedef {ReturnType<typeof import('./client-webtransport-socket.js').openReliableStream>} StreamSocket */
/** @typedef {typeof connectionDiagnostics} ConnectionDiagnostics */

/** @type {ReturnType<typeof createConnection> | null} */
export let singleton = null;

/** @type {'explicit' | 'implicit' | ''} */
export let singletonCreatedBy = '';
export let singletonClosed = false;
let closedSessions = 0;

/**
 * How often the shared connection was closed with `close()`. Reading it opens
 * nothing and works before there is a connection.
 * @returns {number}
 */
export function sessionGeneration() {
	return closedSessions;
}
/** @type {Set<(connection: ReturnType<typeof createConnection>) => void>} */
export const connectionFollowers = new Set();

/**
 * Client-side binary wire codecs, keyed by topic-name prefix. A plugin (e.g.
 * the cursor client) registers its decoder + capability here at import time;
 * the connection then advertises those capabilities in its `hello` frame and
 * routes inbound binary frames whose resolved topic matches a prefix to the
 * matching decoder. The decoder returns the same `{ event, data }` the JSON
 * path would have dispatched, so the reactive surface is identical.
 *
 * A codec may advertise more than one capability (`capabilities`) - e.g. a
 * cursor client that can decode both the full-string and the short-id wire
 * advertises both tokens so it negotiates the best the server offers while an
 * older server still sends it the form it knows. A codec may also declare a
 * per-connection `state` factory (`state.onAttach` / `state.onDetach`) for a
 * stateful wire (the cursor short-id dictionary, or a future apply-in-place
 * CRDT codec); the decoder then receives that state plus the frame's
 * `schemaVersion` so it can dispatch between schema revisions.
 * @type {Map<string, { capability: string, capabilities?: string[], sink?: boolean, parseTopic?: (topic: string) => any, state?: { onAttach?: () => any, onDetach?: (state: any) => void }, decode: (payload: Uint8Array, state?: any, schemaVersion?: number, seq?: number, topic?: string, parsedTopic?: any) => ({ event: string, data: any } | null | void) }>}
 */
export const wireCodecs = new Map();

let wireCodecsVersion = 0;

/**
 * Register a client-side wire codec and bump the registry version so cached
 * per-`wireId` codec matches invalidate lazily on the next inbound frame.
 * @param {string} prefix
 * @param {{ capability: string, capabilities?: string[], sink?: boolean, parseTopic?: (topic: string) => any, state?: { onAttach?: () => any, onDetach?: (state: any) => void }, decode: (payload: Uint8Array, state?: any, schemaVersion?: number, seq?: number, topic?: string, parsedTopic?: any) => ({ event: string, data: any } | null | void) }} codec
 */
export function setWireCodec(prefix, codec) {
	codecs = { match: matchWireCodec, decode: decodeCodecFrame, detach: detachDecoders };
	wireCodecs.set(prefix, codec);
	wireCodecsVersion++;
}

/**
 * What reads the frames of registered codecs, null before the first one. It
 * comes in with setWireCodec(), so a page without a codec does not carry it.
 * @type {{ match: typeof matchWireCodec, decode: typeof decodeCodecFrame, detach: typeof detachDecoders } | null}
 */
export let codecs = null;

// The server writes both names first, so a message that is too large still names them.
const ENVELOPE_HEAD = /^\{"topic":"([^"\\]|\\.)*","event":"([^"\\]|\\.)*"/;

/**
 * Build the `hello` caps array: `'batch'` plus every capability every
 * registered codec can decode. A client always advertises what it can decode;
 * the wire format is the server's decision (a plugin's codec, or `binary: false`
 * to force JSON). We deliberately do NOT read any URL query parameter to opt
 * out - the app owns its URL namespace, and a client-side force-JSON knob would
 * let a connection inflate its own egress.
 *
 * `game.fanout:1` and `wire.id.batch:1` ask for binary topic frames. A bundle
 * that cannot read them, because nothing in it subscribes a topic or registers
 * a codec, leaves both out, and the server sends it the same events as JSON.
 * The WebTransport reliable lane derives its own list from this one.
 * @returns {string[]}
 */
export function buildHelloCaps() {
	const caps = ['batch', 'batch.hoist:1', 'lease', 'wire.ingress:1', 'relay.resync:1', 'liveness:1', 'hello.ok:1', 'wire.noseq:1', ...frameCaps];
	for (const codec of wireCodecs.values()) {
		const tokens = codec.capabilities || [codec.capability];
		for (let i = 0; i < tokens.length; i++) caps.push(tokens[i]);
	}
	return caps;
}

/**
 * Resolve a topic name to its registered wire codec (and its prefix, for
 * per-connection state keying) by longest matching prefix, with the metadata
 * the codec reads from the topic name. An explicit capability token announced
 * on a `wire-id` frame leaves only the codecs that registered it, and falls
 * back to the first of them when no prefix matches.
 * @param {string} topic
 * @param {string | undefined} cap
 * @returns {{ prefix: string, codec: any, parsedTopic?: any } | null}
 */
function matchWireCodec(topic, cap) {
	/** @type {any} */
	let best = null;
	let first = null;
	for (const [prefix, codec] of wireCodecs) {
		if (cap !== undefined && codec.capability !== cap && !codec.capabilities?.includes(cap)) continue;
		const match = { prefix, codec, parsedTopic: undefined };
		first ??= match;
		if (topic.startsWith(prefix) && !(prefix.length <= best?.prefix.length)) best = match;
	}
	if (cap !== undefined) best ??= first;
	try { if (best) best.parsedTopic = best.codec.parseTopic?.(topic); } catch { /* malformed topic */ }
	return best;
}

/**
 * Decode a binary frame on a topic with a registered codec. `states` holds the
 * per-connection decoder state of stateful codecs (e.g. the cursor short-id
 * dictionary), keyed by codec prefix. It is created on the first binary frame
 * for a prefix.
 * @param {Map<string, any>} states
 * @param {{ prefix: string, codec: any, parsedTopic?: any }} match
 * @param {{ schemaVersion: number, seq: number, payload: Uint8Array, epoch?: number }} parsed
 * @param {string} topic
 * @param {(event: any) => void} deliver
 */
function decodeCodecFrame(states, { prefix, codec, parsedTopic }, parsed, topic, deliver) {
	const { seq, epoch } = parsed;
	let state = null;
	if (typeof codec.state?.onAttach === 'function') {
		state = states.get(prefix);
		if (state === undefined) {
			try { state = codec.state.onAttach(); } catch { state = null; }
			states.set(prefix, state);
		}
	}
	// The resolved topic name rides as the fifth decode argument so a
	// sink codec that serves several documents on one prefix can route
	// the frame to the right replica; per-PREFIX decoder state cannot
	// carry that. Any codec-owned parsed topic metadata rides as the
	// sixth. Non-sink codecs ignore them.
	const decoded = codec.decode(parsed.payload, state, parsed.schemaVersion, seq, topic, parsedTopic);
	// A sink codec applies the frame in place inside decode (e.g.
	// into a local document replica) and drives its own reactive
	// surface, so there is no store event to dispatch even when
	// decode returns a value. A normal codec returns { event, data }
	// for the shared store ladder; a null return from a normal codec
	// is a decode miss (unknown opcode/version) and the frame drops.
	if (!decoded || codec.sink) return;
	/** @type {any} */
	const out = { topic, event: decoded.event, data: decoded.data };
	if (seq > 0) {
		out.seq = seq;
		if (typeof epoch === 'number') out.epoch = epoch;
	}
	// Additive codec metadata (e.g. the cursor wire's server
	// stamp): rides the dispatched event for consumers that
	// want it; the store merge ignores it.
	if (decoded.t !== undefined) out.t = decoded.t;
	deliver(out);
}

/**
 * Dispose every decoder state of a connection. Called on each (re)connect so
 * a reconnect starts from an empty dictionary in lock-step with the server's
 * reset encoder state.
 * @param {Map<string, any>} states
 */
function detachDecoders(states) {
	for (const [prefix, state] of states) {
		try { wireCodecs.get(prefix)?.state?.onDetach?.(state); } catch { /* the codec's own */ }
	}
	states.clear();
}

/**
 * Per-`wireId` cached routing entry: the announced topic name, optional
 * explicit capability token, matching wire codec, whether an unrecognized explicit capability must drop frames
 * instead of falling back to `game.fanout:1`, and the `wireCodecsVersion` stamp
 * at which they were computed.
 * @typedef {{ topic: string, cap: string | undefined, match: { prefix: string, codec: any } | null, dropUnknownCap: boolean, codecVersion: number }} WireIdEntry
 */

/**
 * Refresh a `wireId` entry's cached codec match against the current `wireCodecs` registry.
 * @param {WireIdEntry} entry
 */
function refreshWireEntry(entry) {
	const { topic, cap } = entry;
	const gameLane = cap === 'game.fanout:1';
	entry.match = gameLane || codecs === null ? null : codecs.match(topic, cap);
	entry.dropUnknownCap = entry.match === null && cap !== undefined && !gameLane;
	entry.codecVersion = wireCodecsVersion;
}

// Only explicit connections accept the debug option. Import these reporters
// from the connectors so implicit store connections can omit them.
export const connectionDiagnostics = {
	/** @param {import('./client.js').MessageOverload} overload */
	overload(overload) {
		console.warn(formatDiagnostic('warn', 'client.message', 'client.message.overloaded', 'The server shed an application message at its established-message admission boundary.', overload));
	},
	/** @param {import('./client.js').ConnectionRevocation} revocation */
	revoked(revocation) {
		console.warn(formatDiagnostic('warn', 'client.connection', 'client.connection.revoked', 'The server revoked this connection; the client does not reconnect.', revocation));
	},
	ingress() {
		console.log(formatDiagnostic('debug', 'client.ingress', 'client.ingress.available', 'The server supports binary ingress.'));
	},
	/** @param {number} code */
	closed(code) {
		console.warn('[ws] permanently closed (code ' + code + ')');
	},
	/** @param {unknown} data */
	dropped(data) {
		console.warn('[ws] send dropped (not connected):', data, 'https://svti.me/send-dropped');
	}
};

// In the browser the socket that the HTML has opened, on the server the
// function that wants to know which pages open one (early-connection.js).
const EARLY = /* @__PURE__ */ Symbol.for('svelte-adapter-uws.early');

/**
 * On the server: say that the page being rendered opens the connection when
 * it starts.
 * @param {import('./client.js').ConnectOptions} [options]
 */
function reportRender(options) {
	if (typeof window === 'undefined') /** @type {any} */ (globalThis)[EARLY]?.(options);
}

/**
 * Ensure the singleton connection exists.
 * @param {import('./client.js').ConnectOptions} [options]
 * @param {boolean} [explicit]
 * @param {any} [urlResolver]
 * @param {any} [authPreflight]
 * @param {boolean} [retryInternalError]
 * @param {ConnectionDiagnostics | null} [diagnostics]
 * @returns {ReturnType<typeof createConnection>}
 */
export function ensureConnection(options, explicit = false, urlResolver = null, authPreflight = null, retryInternalError = false, diagnostics = null) {
	reportRender(options);
	if (!singleton || (explicit && singletonClosed)) {
		const followers = [...connectionFollowers];
		const connection = createConnection(options || {}, urlResolver, authPreflight, retryInternalError, diagnostics);
		singletonCreatedBy = explicit ? 'explicit' : 'implicit';
		singletonClosed = false;
		singleton = connection;
		connection._start();
		for (const follow of followers) {
			if (singleton !== connection) break;
			if (connectionFollowers.has(follow)) follow(connection);
		}
	}
	return singleton;
}

/**
 * Ensure the explicit singleton with an alternate transport policy. The
 * ordinary connector tree-shakes this entry; `prepare` runs before startup so
 * synchronous followers see the fully adapted connection.
 * @param {import('./client.js').ConnectOptions} options
 * @param {any} urlResolver
 * @param {any} authPreflight
 * @param {boolean} retryInternalError
 * @param {(url: string) => WebSocket | StreamSocket} openSocket
 * @param {() => string[]} helloCaps
 * @param {(connection: any) => void} prepare
 * @returns {ReturnType<typeof createConnection>}
 */
export function ensureTransportConnection(options, urlResolver, authPreflight, retryInternalError, openSocket, helloCaps, prepare) {
	// Another transport, so the page does not open a WebSocket early.
	reportRender({ url: 'other' });
	if (!singleton || singletonClosed) {
		const followers = [...connectionFollowers];
		const connection = createConnection(options || {}, urlResolver, authPreflight, retryInternalError, connectionDiagnostics, openSocket, helloCaps);
		singletonCreatedBy = 'explicit';
		singletonClosed = false;
		singleton = connection;
		prepare(connection);
		connection._start();
		for (const follow of followers) {
			if (singleton !== connection) break;
			if (connectionFollowers.has(follow)) follow(connection);
		}
	}
	return singleton;
}

/** @type {((msg: any) => void) | null} */
let reservedDispatch = null;
/** @type {Map<string, any> | null} the topics it has listeners for */
let reservedTopics = null;

/** @type {typeof readEvents | null} */
let eventReader = null;

/**
 * Hand every event of a JSON data frame to the reserved listeners, then to
 * the topic plane. A `batch` frame from platform.publishBatched carries its
 * events in the order the server submitted them; under `batch.hoist:1` its own
 * topic and event fill in items that omit them. Set by whatever listens, so a
 * bundle that listens to nothing carries no reader.
 * @param {any} msg
 * @param {boolean} batch
 * @param {{ event: (msg: any, json?: boolean) => void } | null} receiver
 */
function readEvents(msg, batch, receiver) {
	if (!batch) {
		reservedDispatch?.(msg);
		receiver?.event(msg, true);
		return;
	}
	for (const item of msg.events) {
		if (!item || typeof item !== 'object') continue;
		const topic = typeof item.topic === 'string' ? item.topic : msg.topic;
		const event = item.event !== undefined ? item.event : typeof msg.event === 'string' ? msg.event : undefined;
		if (typeof topic === 'string' && event !== undefined) {
			const whole = topic === item.topic && event === item.event ? item : { ...item, topic, event };
			reservedDispatch?.(whole);
			receiver?.event(whole, true);
		}
	}
}

/**
 * Hand every JSON data event to `dispatch` ahead of the topic plane. Set by
 * client-core.js on its first listener, so other bundles carry no dispatcher.
 * @param {(msg: any) => void} dispatch
 * @param {Map<string, any>} topics
 */
export function setReservedDispatch(dispatch, topics) {
	reservedDispatch = dispatch;
	reservedTopics = topics;
	eventReader = readEvents;
}

/** @type {Array<(connection: any, link: any) => void>} */
const parts = [];

/**
 * A part of the connection that only some pages use, such as sending. `build`
 * runs for every connection as it is created and adds its members.
 * Every part is a constant of this module that is annotated pure: a bundler
 * drops it when nothing in the whole application reads the constant, and runs
 * it with this module otherwise, also when the reader sits in a chunk that
 * loads later. So whoever needs a part passes the connection through it.
 * @param {(connection: any, link: any) => void} build
 * @returns {(connection: any) => any}
 */
function providePart(build) {
	parts.push(build);
	return (connection) => connection;
}

/** @param {any} connection @param {string} name @param {() => any} get */
function addGetter(connection, name, get) {
	Object.defineProperty(connection, name, { get, enumerable: true, configurable: true });
}

/**
 * A store of the latest notice of one kind, `null` until the first.
 * @param {'denials' | 'overloads' | 'oversized' | 'revoked'} name
 */
function provideNotice(name) {
	return providePart((connection, link) => {
		const store = writable(null);
		link[name] = store.set;
		connection[name] = { subscribe: store.subscribe };
	});
}

// The latest subscribe-denied response, for consumers that want to show a
// banner ("Access denied") or a reason-coded retry. The topic plane sets it.
export const withDenials = /* @__PURE__ */ provideNotice('denials');
export const withOversized = /* @__PURE__ */ provideNotice('oversized');
export const withRevoked = /* @__PURE__ */ provideNotice('revoked');
export const withOverloads = /* @__PURE__ */ providePart((connection, link) => {
	const store = writable(null);
	link.heard.push((/** @type {any} */ msg) => {
		if (msg.type !== 'message-overloaded' || typeof msg.reason !== 'string' || (msg.scope !== 'connection' && msg.scope !== 'global')) return;
		/** @type {import('./client.js').MessageOverload} */
		const overload = { reason: msg.reason, scope: msg.scope };
		if (Number.isSafeInteger(msg.retryAfterMs) && msg.retryAfterMs > 0) overload.retryAfterMs = msg.retryAfterMs;
		link.diagnostics?.overload(overload);
		store.set(overload);
	});
	connection.overloads = { subscribe: store.subscribe };
});

export const withRequests = /* @__PURE__ */ providePart((connection, link) => {
	// Single onRequest handler. Server-initiated push-with-reply lands
	// here: server sends { type: 'request', ref, event, data }, this
	// callback returns the reply value (sync or async) and the framework
	// sends { type: 'reply', ref, data } back. A throwing / rejecting
	// handler turns into { type: 'reply', ref, error: <message> } so the
	// server's awaiting Promise rejects symmetrically. With no handler
	// installed, request frames are dropped silently and the server's
	// request times out.
	/** @type {((event: string, data: unknown) => unknown | Promise<unknown>) | null} */
	let requestHandler = null;
	link.heard.push((/** @type {any} */ msg, /** @type {any} */ sock) => {
		const { type, ref, event } = msg;
		if (type !== 'request' || (typeof ref !== 'number' && typeof ref !== 'string') || typeof event !== 'string') return;
		const handler = requestHandler;
		if (!handler) {
			if (link.debug) console.warn('[ws] no request handler');
			return;
		}
		// A ref belongs to one socket. Both toJSON and flushing a
		// pending unsubscribe can synchronously replace that socket.
		const generation = link.generation();
		const current = () => link.current(sock) && generation === link.generation();
		const reply = (/** @type {any} */ payload) => {
			if (!current()) return;
			let frame = JSON.stringify({ type: 'reply', ref, ...payload });
			// The server refuses a larger control frame unread, and the request
			// would wait for its timeout. A character takes up to six bytes.
			const bytes = utf8ByteLength(frame);
			if (bytes > 8191) {
				frame = JSON.stringify({ type: 'reply', ref, error: payload.error?.slice(0, 1300) ?? `The reply has ${bytes} bytes, the limit is 8191` });
			}
			if (current()) link.flush();
			if (current()) sock.send(frame);
		};
		Promise.resolve()
			.then(() => handler(event, msg.data))
			.then(data => reply({ data: data ?? null }))
			.catch(err => reply({ error: String(err?.message || err) }));
	});
	/** @param {any} handler */
	connection.onRequest = (handler) => {
		requestHandler = link.answering = typeof handler === 'function' ? handler : null;
		return () => { if (requestHandler === handler) requestHandler = link.answering = null; };
	};
});

export const withSend = /* @__PURE__ */ providePart((connection, link) => {
	/** @type {Array<string | ArrayBuffer | ArrayBufferView>} */
	const sendQueue = [];
	let flushingSendQueue = false;
	const MAX_QUEUE_SIZE = 1000;

	/**
	 * Decide how a payload reaches `ws.send`. Strings and JSON-serializable
	 * objects become text frames via JSON.stringify; `ArrayBuffer` and any
	 * `ArrayBufferView` (Uint8Array, DataView, etc) pass through unchanged
	 * so they reach the wire as binary frames. Used by `send`, `sendQueued`,
	 * and the queue flush so all three paths agree on the contract.
	 *
	 * @param {unknown} data
	 * @returns {string | ArrayBuffer | ArrayBufferView}
	 */
	function serializeForSend(data) {
		if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
			return /** @type {ArrayBuffer | ArrayBufferView} */ (data);
		}
		return JSON.stringify(data);
	}

	/**
	 * Send a custom message to the server. Dropped if not connected.
	 *
	 * Strings and JSON-serializable objects are sent as text frames after
	 * `JSON.stringify`. `ArrayBuffer` and any `ArrayBufferView` (Uint8Array,
	 * DataView, etc) are sent as binary frames unchanged.
	 *
	 * @param {unknown} data
	 * @returns {boolean} Whether the current open socket accepted the frame.
	 */
	function send(data) {
		const sock = link.socket();
		if (sock && sock.readyState === SOCKET_OPEN) {
			if (link.debug) link.log('send ->', data);
			const serialized = serializeForSend(data);
			// A caller's toJSON can pause or close the connection while serializing.
			if (!link.current(sock)) return false;
			link.flush();
			sock.send(serialized);
			return true;
		} else {
			link.diagnostics?.dropped(data);
		}
		return false;
	}

	/**
	 * Send a complete JSON message already encoded as text, without queuing.
	 * The caller validates and serializes the message; no JSON parsing or
	 * serialization happens here. A successful send is transport acceptance,
	 * not an acknowledgement from the server. Transport errors propagate.
	 *
	 * @param {string} text
	 * @returns {boolean} Whether an open socket accepted the text.
	 */
	function sendSerialized(text) {
		if (typeof text !== 'string') throw new TypeError('sendSerialized requires a string');
		const sock = link.socket();
		if (!sock || sock.readyState !== SOCKET_OPEN) return false;
		link.flush();
		sock.send(text);
		return true;
	}

	/**
	 * Send a message, queuing it if not currently connected.
	 * Queued messages flush automatically on reconnect (FIFO).
	 *
	 * Strings and JSON-serializable objects are sent as text frames after
	 * `JSON.stringify`. `ArrayBuffer` and any `ArrayBufferView` (Uint8Array,
	 * DataView, etc) are sent as binary frames unchanged. Queued binary
	 * payloads are kept as-is in the in-memory queue and flushed verbatim
	 * on reconnect.
	 *
	 * @param {unknown} data
	 */
	function sendQueued(data) {
		const msg = serializeForSend(data);
		const sock = link.socket();
		if (!flushingSendQueue && !sendQueue.length && sock?.readyState === SOCKET_OPEN) flushSendQueue(sock, msg, true);
		else {
			if (link.debug) link.log('queued ->', data);
			sendQueue.push(msg);
			trimQueue();
		}
	}

	function trimQueue() {
		if (sendQueue.length > MAX_QUEUE_SIZE) {
			console.warn('[ws] queue full (' + MAX_QUEUE_SIZE + '), dropping oldest message\n  See: https://svti.me/client-queue');
			sendQueue.shift();
		}
	}

	// The first send on an open socket avoids an array round trip. A nested
	// send during that write waits in the same FIFO as disconnected sends.
	/**
	 * @param {WebSocket | StreamSocket} sock
	 * @param {string | ArrayBuffer | ArrayBufferView} [msg]
	 */
	function flushSendQueue(sock, msg, immediate = false) {
		if (flushingSendQueue || !link.current(sock)) return;
		flushingSendQueue = true;
		try {
			try {
				link.flush();
				if (immediate) sendQueuedFrame(sock, msg, true);
			} finally {
				// A send can enqueue another message before throwing.
				while (sendQueue.length && link.socket()?.readyState === SOCKET_OPEN) {
					const next = sendQueue.shift();
					if (next !== undefined) sendQueuedFrame(link.socket(), next);
				}
			}
		} finally {
			flushingSendQueue = false;
		}
	}

	/**
	 * @param {WebSocket | StreamSocket} sock
	 * @param {string | ArrayBuffer | ArrayBufferView | undefined} msg
	 */
	function sendQueuedFrame(sock, msg, immediate = false) {
		if (link.debug) link.log('flush ->', msg);
		if (link.current(sock)) {
			try {
				if (sock.send(msg) !== false || ('recordRejected' in sock && sock.recordRejected)) return;
			} catch (error) {
				if (immediate && link.current(sock)) throw error;
			}
		}
		// A transport can refuse a frame as it disconnects. Retry only
		// that unsent frame, ahead of any sends from close callbacks.
		if (!link.current(sock)) {
			sendQueue.unshift(msg);
			trimQueue();
		}
	}

	link.opened = (/** @type {any} */ sock) => {
		if (!sendQueue.length) return;
		// A full-sized stream record fits once hello and resubscriptions
		// have left the bounded write buffer, never alongside them.
		if ('writesDone' in sock) sock.writesDone.then(() => flushSendQueue(sock));
		else flushSendQueue(sock);
	};
	Object.assign(connection, { send, sendSerialized, sendQueued });
	// Bytes the browser has accepted via `ws.send` but not yet flushed
	// to the OS socket buffer. Mirrors the native WebSocket property.
	// Returns 0 when the underlying socket does not exist (pre-connect
	// or post-close). Use this for client-side paced sending: after
	// each chunk, check `conn.bufferedAmount` against a high-water
	// mark and back off until it drops below a low-water mark.
	addGetter(connection, 'bufferedAmount', () => link.socket()?.bufferedAmount ?? 0);
});

export const withIngressState = /* @__PURE__ */ providePart((connection, link) => {
	/** @type {ReturnType<typeof import('./client-ingress.js').withIngress> | null} */
	let ingress = null;
	link.heard.push((/** @type {any} */ msg) => {
		const { type } = msg;
		// The server's hello-ok answered `wire.noseq:1`: it parses ingress frames
		// that omit their zero seq. A server that never says so gets the full header.
		if (type === 'hello-ok') link.facts.noSeq = msg.noSeq === true;
		if (type === 'ingress-ok' || (type === 'hello-ok' && msg.ingress === true)) {
			// Server speaks binary ingress. Announce every bound destination now;
			// each is confirmed by an `ingress-bound`.
			link.facts.ingress = true;
			ingress?.available();
		}
		if ((type === 'ingress-bound' || type === 'ingress-refused') && typeof msg.id === 'number') ingress?.settle(msg.id, type === 'ingress-bound');
	});
	// Ingress ids are stable per binding, but the server reset its binding
	// map with a fresh connection - clear support/bound so every binding
	// re-announces once the new connection's `ingress-ok` arrives.
	link.opening = () => ingress?.reset();
	// Attach binary ingress only when a consumer asks for its first binding.
	/** @param {any} factory */
	connection._ingress = (factory) => ingress ??= factory(link.socket, link.debug, link.facts.ingress === true, () => link.facts.noSeq === true, link.flush);
});

// What the server said about this connection, and its debug lines.
export const withFacts = /* @__PURE__ */ providePart((connection, link) => {
	link.heard.push((/** @type {any} */ msg) => {
		const { facts } = link;
		if (msg.type === 'welcome' && typeof msg.sessionId === 'string') {
			facts.limit = Number.isSafeInteger(msg.maxPayloadLength) && msg.maxPayloadLength >= 1 ? msg.maxPayloadLength : null;
			facts.caps = Array.isArray(msg.caps)
				? Object.freeze(msg.caps.filter((/** @type {unknown} */ token) => typeof token === 'string' && token.length > 0))
				: null;
		}
		if (msg.type === 'hello-ok' && Number.isFinite(msg.t)) facts.epoch = msg.t;
		if (msg.type === 'resumed') link.log('resumed');
		if (msg.type === 'ingress-ok' || (msg.type === 'hello-ok' && msg.ingress === true)) link.diagnostics?.ingress();
	});
	addGetter(connection, 'maxPayloadLength', () => link.facts.limit ?? null);
	addGetter(connection, 'serverCaps', () => link.facts.caps ?? null);
	addGetter(connection, 'baseEpochMs', () => link.facts.epoch ?? null);
});

// Demand-driven clock sync, attached when a consumer (e.g. smooth) subscribes.
export const withClockSync = /* @__PURE__ */ providePart((connection, link) => {
	/** @param {any} factory */
	connection._clockSync = (factory) => link.clock ??= factory(link.socket, link.answers);
});

/**
 * Everything `connectCore()` promises: the parts above on one connection.
 * @param {any} connection
 */
export function withCore(connection) {
	return withSend(withRequests(withFacts(withDenials(withOverloads(withOversized(withRevoked(connection)))))));
}

/** @type {((connection: any, link: any) => any) | null} */
let topicPlaneFactory = null;
/** @type {((debug: boolean) => ReturnType<typeof createFrameState>) | null} */
let frameStateFactory = null;
/** @type {typeof extendFrameState | null} */
let frameExtension = null;
/** What the hello asks for with it. @type {string[]} */
let frameCaps = [];

/**
 * Build the provider that client-managed-topics.js and client-topics.js register
 * their planes with. This runs when this module loads, in every bundle that
 * links a topic plane, and from then on every connection keeps frame state (see
 * createFrameState) - so one created before the plane's module loads still
 * records what its plane will need.
 * Annotated pure so a bundle with no topic plane drops the provider, the frame
 * state and everything only they reach.
 */
function createTopicPlaneProvider() {
	frameStateFactory = createFrameState;
	eventReader = readEvents;
	/**
	 * Provide the topic plane factory. Every connection created from now on
	 * attaches it at creation, and the current singleton, if there is one,
	 * attaches it here, starting from the frame state it recorded. Returns the
	 * accessor that guarantees a connection carries the plane. A factory gets the
	 * plane the connection already has, to extend it.
	 * @param {(connection: any, link: any, plane: any) => any} factory
	 * @returns {(connection: any) => any}
	 */
	return function provideTopicPlane(factory) {
		topicPlaneFactory = factory;
		singleton?._plane(factory);
		return (connection) => connection._plane(factory);
	};
}

export const provideTopicPlane = /* @__PURE__ */ createTopicPlaneProvider();

/**
 * `provideTopicPlane` for a plane that works with the whole frame state. It
 * runs when this module loads as well, so every connection of a bundle that
 * links such a plane has that state and says so in its hello.
 * @param {typeof provideTopicPlane} provide
 */
function extendFrames(provide) {
	frameExtension = extendFrameState;
	frameCaps = ['game.fanout:1', 'wire.id.batch:1'];
	return provide;
}

export const provideWholeTopicPlane = /* @__PURE__ */ extendFrames(provideTopicPlane);

/**
 * Whether a JSON data-event frame named `__realtime.gap` is a complete
 * external-source gap notice (PROTOCOL.md section 4.1), judged on the frame as
 * it arrived: the dispatched event keeps only numeric `seq` and `j` and drops
 * `type` and `id`, so their presence cannot be read back from it. Any `type`,
 * `seq` or `id`, even null, makes the frame application data, and so does a `j`
 * outside [0, 60000]. The receivers ask only for a frame the connection read as
 * JSON text; a binary frame is never a notice.
 * @param {any} msg
 * @returns {boolean}
 */
export function isSourceGapFrame(msg) {
	if ('type' in msg || 'seq' in msg || 'id' in msg || 'epoch' in msg) return false;
	const { topic, data, j } = msg;
	return (j === undefined || (typeof j === 'number' && j >= 0 && j <= 60000)) &&
		typeof topic === 'string' && topic !== '' && !topic.startsWith('__') &&
		typeof data === 'object' && data !== null && typeof data.source === 'string' && /\S/.test(data.source) &&
		(data.reason === undefined || typeof data.reason === 'string');
}

/**
 * Read an inbound `0x03` or `0x04` frame: resolve its numeric topic-id to the topic
 * name, hand a frame for a topic with a registered codec to `codecFrame`, and
 * turn a game-lane frame into the event its JSON envelope would carry for
 * `deliver`. Shared by the topic plane and the frame state, so both read a
 * binary frame the same way.
 * @param {Map<number, WireIdEntry>} wireIds
 * @param {ArrayBuffer} data
 * @param {boolean} debug
 * @param {(event: any) => void} deliver
 * @param {(match: { prefix: string, codec: any }, parsed: { schemaVersion: number, topicId: number, seq: number, payload: Uint8Array, epoch?: number }, topic: string) => void} codecFrame
 */
export function readBinaryFrame(wireIds, data, debug, deliver, codecFrame) {
	const parsed = readFrame(data);
	if (!parsed) return;
	const entry = wireIds.get(parsed.topicId);
	if (entry === undefined) {
		if (debug) console.warn('[ws] binary frame for unknown topicId', parsed.topicId);
		return;
	}
	if (entry.codecVersion !== wireCodecsVersion) refreshWireEntry(entry);
	if (entry.match) {
		codecFrame(entry.match, parsed, entry.topic);
		return;
	}
	if (entry.dropUnknownCap) return;
	// Compact game fan-out (PROTOCOL.md 6.7): schemaVersion must be 1, and
	// sequenced frames (seq > 0) must use 0x04 (epoch present); unsequenced
	// frames (seq === 0) may use 0x03. Payload must be an exact value-codec
	// [event, data] or [event, data, id] tuple.
	if (parsed.schemaVersion !== 1 || (parsed.epoch === undefined && parsed.seq !== 0)) return;
	const value = readPayload(parsed.payload);
	if (Array.isArray(value) && (value.length === 2 || value.length === 3) && typeof value[0] === 'string' && value[0].length > 0) {
		const out = { topic: entry.topic, event: value[0], data: value[1] };
		if (value.length === 3) {
			const id = value[2];
			if (typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) return;
			out.id = id;
		}
		if (parsed.seq > 0) {
			out.seq = parsed.seq;
			out.epoch = parsed.epoch;
		}
		deliver(out);
	}
}

function retireWireIds(wireIds, ids) {
	for (let i = 0; i < ids.length; i++) {
		const id = ids[i];
		if (Number.isSafeInteger(id) && id >= 1) wireIds.delete(id);
	}
}

/**
 * Record a binary topic-id the server assigned. It arrives before the first
 * binary frame for the topic (same socket, ordered), so a later binary frame's
 * numeric id resolves to this topic name and cached codec match.
 * @param {Map<number, WireIdEntry>} wireIds
 * @param {{ topic: string, id: number, cap?: unknown }} msg
 * @param {boolean} debug
 */
function recordWireId(wireIds, msg, debug) {
	const cap = typeof msg.cap === 'string' && msg.cap.length > 0 ? msg.cap : undefined;
	const entry = /** @type {WireIdEntry} */ ({ topic: msg.topic, cap });
	refreshWireEntry(entry);
	wireIds.set(msg.id, entry);
	if (debug) console.log(formatDiagnostic('debug', 'client.wire', 'client.wire-id.assigned', 'The server assigned a binary topic identifier.', { topic: msg.topic, id: msg.id }));
}

/**
 * The frame state of one connection: what its frames establish for the topic
 * plane, kept from the first frame on, so a plane that attaches to an open
 * connection starts where one attached at creation would be. The plane works on
 * this same state once attached. Until then the core hands frames to `event`
 * and `control` here. Subscription acknowledgements answer subscribe frames,
 * which only a plane sends, so none arrive before one attaches.
 *
 * What a page needs that subscribes topics itself or registers a codec is in
 * extendFrameState().
 * @param {boolean} debug
 */
function createFrameState(debug) {
	/** @type {any} */
	const frames = {
		/** @type {Map<string, number>} */
		topicRefCounts: new Map(),
		unsubscribeBatch: false,
		/** @type {import('./client.js').WSEvent | null} */
		latest: null,
		/**
		 * Turn one data frame into the event the page sees.
		 * @param {any} msg
		 * @param {boolean} [json] - the frame arrived as JSON text, so it can be
		 *   an external-source gap notice (PROTOCOL.md section 4.1); binary
		 *   frames pass nothing
		 * @returns {import('./client.js').WSEvent}
		 */
		read(msg, json) {
			const { topic, event, data, seq } = msg;
			/** @type {import('./client.js').WSEvent} */
			const wsEvent = { topic, event, data };
			// Additive frame metadata rides the dispatched envelope: `t` is a
			// codec-reconstructed server stamp (the time axis interpolation
			// ingests), `seq` the per-topic sequence. Consumers that never read
			// them are unaffected - the store merges ignore extra fields.
			if (typeof msg.id === 'string' || Number.isFinite(msg.id)) wsEvent.id = msg.id;
			if (typeof msg.t === 'number') wsEvent.t = msg.t;
			if (typeof seq === 'number') {
				wsEvent.seq = seq;
				if (typeof msg.epoch === 'number' && (msg.epoch >>> 0) === msg.epoch) wsEvent.epoch = msg.epoch;
			}
			if (typeof msg.j === 'number') wsEvent.j = msg.j;
			if (json === true && event === '__realtime.gap' && isSourceGapFrame(msg)) wsEvent.sourceGap = true;
			if (debug) console.log('[ws] <-', topic, event, data);
			if (typeof seq === 'number') frames.count?.(topic, seq, wsEvent.epoch);
			else if (frames.replayed !== undefined && typeof topic === 'string' && topic.startsWith('__replay:')) frames.replayed(topic.slice(9), event, data);
			return wsEvent;
		},
		/** @param {any} msg @param {boolean} [json] */
		event(msg, json) {
			frames.latest = frames.read(msg, json);
		},
		/**
		 * Record a flow-control or topic-id frame; the plane hands these here
		 * too once attached. They never reach the app surface.
		 * @param {any} msg
		 */
		control(msg) {
			if (msg.type === 'hello-ok' && msg.unsubscribeBatch === true) frames.unsubscribeBatch = true;
			frames.record?.(msg);
		},
		/** A new socket: the server starts over with what it grants and assigns. */
		reset() {
			frames.unsubscribeBatch = false;
			frames.forget?.();
		}
	};
	frameExtension?.(frames, debug);
	return frames;
}

/**
 * Add what only some pages need: the highest seq and the epoch per topic, to
 * recover from after a reconnect, the flow-control window for subscribe frames,
 * and the binary topic-ids of the current socket with the frames that use them.
 * A page whose topics the server subscribes asks for none of it. Its hello
 * leaves out the capabilities for binary topic frames, so it gets every event
 * as JSON.
 * @param {any} frames
 * @param {boolean} debug
 */
function extendFrameState(frames, debug) {
	/** @type {Map<number, WireIdEntry>} */
	const wireIds = new Map();
	// The decoder states of this connection's codecs, cleared on each (re)connect
	// alongside the topic-ids.
	/** @type {Map<string, any>} */
	const decoderStates = new Map();
	/** @type {Set<string>} */
	const inactiveTopics = new Set();
	Object.assign(frames, {
		/** @type {Map<string, number>} */
		seqs: new Map(),
		/** @type {Map<string, number>} */
		epochs: new Map(),
		/**
		 * Recoveries a plane asked for and has no answer to yet.
		 * @type {Map<string, { ref: number, highest?: number, highestEpoch?: number, lost?: boolean }>}
		 */
		recoveries: new Map(),
		leaseActive: false,
		/** @type {{ count: number, expiresAt: number } | null} */
		lease: null,
		// Frames can arrive before a topic plane attaches, after the last
		// release, or for a server-managed topic. Keep a bounded window for
		// quick re-entry without ever evicting an active subscriber's offset.
		/** @param {string} topic @param {number} epoch */
		recordEpoch(topic, epoch) {
			frames.epochs.set(topic, epoch);
			if (!frames.topicRefCounts.has(topic)) frames.retainInactive(topic);
		},
		/** @param {string} topic */
		retainInactive(topic) {
			if (!frames.epochs.has(topic)) return;
			inactiveTopics.add(topic);
			if (inactiveTopics.size > 512) {
				const oldest = inactiveTopics.values().next().value;
				inactiveTopics.delete(oldest);
				frames.seqs.delete(oldest);
				frames.epochs.delete(oldest);
			}
		},
		/** @param {string} topic */
		retainActive(topic) {
			inactiveTopics.delete(topic);
		},
		/**
		 * Keep what a numbered event establishes: its topic's highest seq. While a
		 * recovery of the topic is unanswered its seqs count towards that recovery
		 * instead.
		 * @param {string} topic @param {number} seq @param {number | undefined} epoch
		 */
		count(topic, seq, epoch) {
			if (epoch === undefined || !Number.isSafeInteger(seq) || seq <= 0) return;
			const known = frames.epochs.get(topic);
			if (known !== undefined && epoch !== known) return;
			const pending = frames.recoveries.size === 0 ? undefined : frames.recoveries.get(topic);
			if (pending) {
				if (pending.highest === undefined || seq > pending.highest) {
					pending.highest = seq;
					pending.highestEpoch = epoch;
				}
			} else {
				if (!(seq <= frames.seqs.get(topic))) frames.seqs.set(topic, seq);
				if (known === undefined) frames.recordEpoch(topic, epoch);
			}
		},
		/**
		 * The same for an answer on `__replay:<base>`: for a lost replay window, the
		 * dropped offset and an announced epoch.
		 * @param {string} base @param {string} event @param {any} data
		 */
		replayed(base, event, data) {
			const pending = frames.recoveries.get(base);
			if (event === 'truncated' || event === 'rehydrate' || event === 'gap' || event === 'denied' || (event === 'end' && data?.truncated === true)) {
				// A lost window invalidates the offset, not its sequence-space
				// identity. Truncation keeps that identity; a gap keeps the old
				// epoch so the server's new one forces a cold rehydrate. Only an
				// explicit rehydrate announces the replacement generation.
				frames.seqs.delete(base);
				if (pending) {
					pending.highest = undefined;
					pending.lost = true;
				}
				if (event === 'rehydrate' && typeof data?.epoch === 'number') frames.recordEpoch(base, data.epoch);
			} else if (pending && !pending.lost && event === 'msg' && data && data.reqId === undefined && Number.isSafeInteger(data.seq) && !(data.seq <= pending.highest)) {
				// A replayed message belongs to the epoch this recovery asked with. One
				// with a reqId answers a request that may start above the offset.
				pending.highest = data.seq;
				pending.highestEpoch = frames.epochs.get(base);
			}
		},
		/** @param {ArrayBuffer} data @returns {string | undefined} */
		topicOf(data) {
			return wireIds.get(readFrame(data)?.topicId)?.topic;
		},
		/** @param {ArrayBuffer} data @param {(event: any) => void} [deliver] */
		binary(data, deliver = frames.event) {
			readBinaryFrame(wireIds, data, debug, deliver, (match, parsed, topic) => codecs?.decode(decoderStates, match, parsed, topic, deliver));
		},
		/** @param {any} msg */
		record(msg) {
			const { type, topic, id, m, cap } = msg;
			// A fresh window from the server becomes an absolute deadline. An
			// answer without one, `lease-ok`, says that windows follow.
			const window = type === 'hello-ok' ? msg.lease : type === 'lease' ? msg : null;
			const granted = typeof window?.count === 'number' && typeof window.ttlMs === 'number';
			if (granted) frames.lease = { count: window.count, expiresAt: monotonicNow() + window.ttlMs };
			if (granted || type === 'lease-ok') frames.leaseActive = true;
			if (type === 'wire-id' && typeof topic === 'string' && typeof id === 'number') recordWireId(wireIds, msg, debug);
			if (type === 'wire-id-batch' && Array.isArray(m)) {
				if (Array.isArray(msg.r)) retireWireIds(wireIds, msg.r);
				const prefix = typeof msg.p === 'string' ? msg.p : '';
				for (const pair of m) {
					if (Array.isArray(pair) && typeof pair[0] === 'string' && Number.isSafeInteger(pair[1]) && pair[1] >= 1) {
						recordWireId(wireIds, { topic: prefix + pair[0], id: pair[1], cap }, debug);
					}
				}
			}
			if (type === 'wire-id-retire' && Array.isArray(msg.ids)) retireWireIds(wireIds, msg.ids);
		},
		// The server resets its codec state together with the topic-ids.
		forget() {
			wireIds.clear();
			frames.leaseActive = false;
			frames.lease = null;
			codecs?.detach(decoderStates);
		}
	});
}

/**
 * Package-internal access for plugins: the implicit accessor, which creates the
 * first connection but never reopens a permanently closed one. It brings
 * sending; a plugin that needs another part passes the connection through it.
 * @type {{ get: () => ReturnType<typeof createConnection> }}
 */
export const clientConnection = {
	get() { return withSend(ensureConnection()); }
};

/**
 * Follow explicit replacement without adding another writable store to dispatch.
 * @template T
 * @param {(connection: ReturnType<typeof createConnection>) => import('svelte/store').Readable<T>} select
 * @returns {import('svelte/store').Readable<T>}
 */
export function followStore(select) {
	let selectedConnection = ensureConnection();
	let selectedStore = select(selectedConnection);
	return {
		subscribe(fn) {
			let active = true;
			let generation = 0;
			/** @type {(() => void) | null} */
			let stop = null;
			function follow(connection) {
				if (!active) return;
				const ownGeneration = ++generation;
				const previous = stop;
				stop = null;
				previous?.();
				if (!active || ownGeneration !== generation || singleton !== connection) return;
				if (selectedConnection !== connection) {
					selectedConnection = connection;
					selectedStore = select(connection);
				}
				const cleanup = selectedStore.subscribe(value => {
					if (active && ownGeneration === generation && singleton === connection) fn(value);
				});
				if (active && ownGeneration === generation && singleton === connection) stop = cleanup;
				else cleanup();
			}
			connectionFollowers.add(follow);
			follow(ensureConnection());
			return () => {
				if (!active) return;
				active = false;
				generation++;
				connectionFollowers.delete(follow);
				const cleanup = stop;
				stop = null;
				cleanup?.();
			};
		}
	};
}

/**
 * How long one connection attempt may take - the auth preflight, or the
 * WebSocket handshake - before it is abandoned and handed to the ordinary
 * retry path. A network that swallows the attempt sends no event at all, so
 * without this the client would sit in 'connecting' indefinitely.
 */
export const ATTEMPT_TIMEOUT_MS = 15_000;
const WELCOME_GRACE_MS = 1000;

// close({ leave: true }) sends LEAVE_CLOSE_CODE: the user left on purpose,
// which the server's close hook reports as ctx.leave so presence can drop the
// member at once instead of holding it for a reconnect (PROTOCOL.md section
// 3.7). A revocation is a REVOCATION_CLOSE_CODE close whose reason is exactly
// one token from the registry in the same section. The registry is additive,
// so any token-shaped reason counts and an unknown one is surfaced as it came;
// a 4403 with other text, or none, is a plain refusal. Both codes come from the
// close contract the server reads too.
const REVOCATION_TOKEN = /^[a-z][a-z0-9_]{0,63}$/;

export { classifyCloseCode };

/**
 * @param {import('./client.js').ConnectOptions} options
 * @param {any} [urlResolver]
 * @param {any} [authPreflight]
 * @param {boolean} [retryInternalError]
 * @param {ConnectionDiagnostics | null} [diagnostics]
 * @param {(url: string) => WebSocket | StreamSocket} [openTransport]
 * @param {() => string[]} [helloCaps]
 * @returns {import('./client.js').WSConnection & { _onEvent: (topic: string, event: string) => import('svelte/store').Readable<unknown> }}
 *   the topic members (`on`, `_onEvent`, `subscribe`, `events` and the rest)
 *   arrive with the topic plane
 */
function createConnection(options, urlResolver, authPreflight, retryInternalError, diagnostics, openTransport, helloCaps = buildHelloCaps) {
	const {
		url,
		refreshOnUnauthorized = false,
		path = '/ws',
		reconnectInterval = 3000,
		maxReconnectInterval = 300000,
		maxReconnectAttempts = Infinity,
		wakeJitterMs = 0,
		debug = false
	} = options;
	if (!debug) diagnostics = null;

	const hasExplicitTarget = Boolean(url || urlResolver);

	/** @type {WebSocket | StreamSocket | null} */
	let ws = null;

	/** @type {ReturnType<typeof setTimer> | null} */
	let reconnectTimer = null;
	/** The socket whose close began here, not on the server.
	 * @type {any} */
	let droppedSocket = null;
	// Coalesce a burst of wake events into one deadline and one reservation.
	let wakePending = false;
	// A scheduled or in-flight retry is refundable until it has an outcome.
	let reconnectAttemptReserved = false;
	/** @type {ReturnType<typeof setTimer> | null} */
	let socketAttemptTimer = null;
	/** @type {ReturnType<typeof setIntervalTimer> | null} */
	let activityTimer = null;

	/** @type {{ abort: () => void } | null} */
	let resolveAbort = null;
	/** @type {object | null} active token while url resolver is pending */
	let resolveInFlight = null;
	let connectionGeneration = 0;
	let offlineSimulated = false;

	let attempt = 0;
	// Delay escalation is independent of the number of actual retries.
	let backoffAttempt = 0;
	let probeUntil = 0;
	let stalledProbe = false;
	let probeAllowed;
	try {
		if (openTransport || authPreflight || urlResolver || !navigator.userAgent.includes('Firefox/')) probeAllowed = false;
	} catch {
		// Non-browser clients use ordinary socket retries.
		probeAllowed = false;
	}
	let intentionallyClosed = false;
	// Set when the server permanently rejects us (terminal close code) or when
	// retries are exhausted. Distinct from intentionallyClosed (user-initiated).
	// Both prevent the visibility handler from triggering a reconnect.
	let terminalClosed = false;
	// Stashed server drain advisory ({ afterMs, windowMs, deadline }) received via a
	// `reconnect` control frame just before the server closes this socket. Honored in
	// onclose to disperse the reconnect across the advertised window; cleared on the
	// next successful open and ignored past its validity deadline (which guards an
	// advisory whose close never actually arrives).
	/** @type {{ afterMs: number, windowMs: number, deadline: number } | null} */
	let reconnectAdvisory = null;
	// Wall and monotonic time together. Elapsed is what the clock that ran further
	// says: the monotonic one stands still while the computer sleeps, and the wall
	// clock can be set back.
	const stamp = (at = [0, 0], ahead = 0) => {
		at[0] = now() + ahead;
		at[1] = monotonicNow() + ahead;
		return at;
	};
	const since = (at) => Math.max(now() - at[0], monotonicNow() - at[1]);
	// When the last message came from the server. Used to detect
	// zombie connections  - cases where onclose was suppressed by browser throttling.
	// Every message sets it, so it is the wall clock alone, read through silence().
	let lastServerMessage = now();
	// 2.5x the server's 120s idle timeout. If the server has been completely
	// silent for this long while the socket appears open, it is likely a zombie.
	const SERVER_TIMEOUT_MS = 150000;
	// Cadence of the zombie/activity check. Also the baseline the tick measures
	// itself against: a tick that fired much later than this was throttled by the
	// browser (backgrounded tab), so the observed silence is our own frozen loop.
	const ACTIVITY_INTERVAL_MS = 30000;
	// Paired wall/monotonic reference stamps for suspend detection. The
	// monotonic clock freezes during system sleep while the wall clock keeps
	// counting, so a wall delta far exceeding the monotonic delta over the
	// same span reveals a sleep gap the paused timers never saw - one long
	// enough that the server has likely idle-dropped this socket without a
	// close frame reaching us. Above the threshold the surviving socket is
	// not trusted: it is closed so the reconnect + resume path replays what
	// was missed. Where no monotonic source exists both clocks read the wall
	// and the gate is inert. The threshold sits below the server's idle
	// timeout so the cost of a wrong guess is one cheap resumed reconnect,
	// never a frozen board.
	const SUSPEND_GAP_MS = 60000;
	let gapRef = now() - monotonicNow();
	// The last activity tick, to detect a throttled (late) timer.
	const lastActivityTick = stamp();

	// Application-level liveness, active once the server echoed `liveness:1`.
	// The transport's own ping/pong never reaches script, so a half-open
	// socket - the peer gone without a close, the network path silently dead -
	// reads OPEN forever. A socket quiet for its idle window gets a probe;
	// no inbound frame of any kind within LIVENESS_TIMEOUT_MS of it means the
	// path is dead and the socket is dropped at once. The budget is generous
	// so a briefly stalled server is not mistaken for a dead one. Each
	// connection draws its window from LIVENESS_IDLE_MS plus up to
	// LIVENESS_SPREAD_MS, so the quiet subscribers of one broadcast do not
	// all probe in the same instant.
	const LIVENESS_IDLE_MS = 30000;
	const LIVENESS_SPREAD_MS = 5000;
	const LIVENESS_TIMEOUT_MS = 15000;
	// A probe still queued behind outbound data that is not visibly draining
	// (the application keeps adding to it) gets at most this many further
	// budgets before the socket is condemned.
	const LIVENESS_MAX_EXTENSIONS = 3;
	// A timer that fires this much past its delay did not run on time (a
	// throttled or frozen page), so the budget it measured proves nothing.
	const LIVENESS_LATE_MS = 5000;
	// A page coming back probes at once when the socket has been quiet this
	// long; anything more recent already proves it.
	const WAKE_PROBE_SILENCE_MS = 5000;
	let livenessSupported = false;
	let livenessIdleMs = LIVENESS_IDLE_MS;
	let probeExtensions = 0;
	// These two belong to the outstanding probe.
	let probeLateGraceUsed = false;
	let probeSentMono = 0;
	// The silence a throttled tick has seen: its message stamp, -1 for none, and when.
	let throttledSilenceStamp = -1;
	let throttledSilenceAtMono = 0;
	/** @type {ReturnType<typeof setTimer> | null} */
	let livenessTimer = null;
	const livenessDue = stamp();
	let probeOutstanding = false;
	// lastServerMessage when the outstanding probe went out: any frame after it
	// moves the stamp. Compared for equality, so a clock step cannot fake an answer.
	let messageStampAtProbe = 0;
	let bufferedAtProbe = 0;
	// Freeze and pagehide hold the same connection until the first restore.
	let pageSuspended = false;
	// Whether the connection was already disconnected/retrying at suspension.
	let pageSuspendedRetry = false;
	// Re-entrancy guard while doConnect() is synchronously emitting 'connecting'.
	let connectStartingGen = -1;
	// Deadline of the pending reconnect timer, so a wake can run an
	// overdue retry that a throttled timer would have deferred.
	const reconnectDue = stamp();

	// How long the server has said nothing. A stamp ahead of the clock means the
	// clock was set back since: the silence counts from here on then, instead of
	// hiding a dead socket until the clock has caught up.
	function silence() {
		const wall = now();
		if (lastServerMessage > wall) {
			if (messageStampAtProbe === lastServerMessage) messageStampAtProbe = wall;
			if (throttledSilenceStamp === lastServerMessage) throttledSilenceStamp = wall;
			lastServerMessage = wall;
		}
		return wall - lastServerMessage;
	}

	// Sleep-gap excess accumulated since the last reference stamp; re-stamps.
	function readSuspendGap() {
		const last = gapRef;
		gapRef = now() - monotonicNow();
		return gapRef - last;
	}

	// sessionStorage key for the previous connection's session id. Scoped
	// by ws path so two clients on different endpoints in the same tab do
	// not collide. Read in-place rather than cached so private-mode tabs
	// (where sessionStorage throws) silently fall back to no-resume.
	function storeSessionId(id) {
		try { sessionStorage.setItem('svelte-adapter-uws.session.' + path, id); } catch { /* no resume */ }
	}

	/** @type {import('svelte/store').Writable<'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'>} */
	const statusStore = writable('disconnected');

	// Set status to 'open' normally, or 'suspended' if the tab is in the
	// background. Centralised so onopen and the visibility handler stay
	// in sync without duplicating the document.hidden check.
	function setStatusOpen() {
		statusStore.set(typeof document !== 'undefined' && document.hidden ? 'suspended' : 'open');
	}

	// The topic plane (client-topics.js), when this bundle links it: the
	// per-topic stores and subscriptions, recovery, flow control and binary
	// decoding. Without it the connection still opens, reconnects and reports
	// status; data frames simply have nowhere to go. `frames` is the frame
	// state the plane starts from (see createFrameState), and `receiver` is
	// whichever of the two takes inbound frames: the frame state until a plane
	// attaches, the plane from then on. `link` is the narrow view of this
	// connection the plane works through.
	/** @type {null | { flush: () => void, attempt: () => void, reset: () => void, open: () => void, clear: () => void, event: (msg: any, json?: boolean) => void, binary: (data: ArrayBuffer) => void, control: (msg: any) => boolean }} */
	let plane = null;
	const frames = frameStateFactory === null ? null : frameStateFactory(debug);
	/** @type {null | { event: (msg: any, json?: boolean) => void, binary?: (data: ArrayBuffer) => void, control: (msg: any) => boolean }} */
	let receiver = frames;

	// With a socket from the HTML the server can speak before the page has
	// started. A client that dials hears nothing until the handshake is over, so
	// a frame that nobody listens to yet waits here for as long as that took.
	// Later frames of its topics line up behind it.
	/** @type {{ topics: Set<any>, frames: Array<[any, () => void]> } | null} */
	let held = null;
	/** @param {any} topic */
	function listensTo(topic) {
		// The plane itself reads what it asked to have replayed.
		return frames?.topicRefCounts.has(topic) || reservedTopics?.has(topic) || String(topic).startsWith('__replay:');
	}
	/** @param {any} topic @param {() => void} read */
	function readOrHold(topic, read) {
		if (!held || (!held.topics.has(topic) && listensTo(topic))) return read();
		held.topics.add(topic);
		held.frames.push([topic, read]);
	}
	/**
	 * A topic that the server subscribed for a framework got its first listener.
	 * The framework has a state that contains what came before. A client that
	 * dials would not have had a listener for it.
	 * @param {any} topic
	 */
	function dropHeld(topic) {
		if (held?.topics.delete(topic)) held.frames = held.frames.filter((frame) => frame[0] !== topic);
	}
	/** @param {number} ms */
	function holdFrames(ms) {
		const waiting = held = { topics: new Set(), frames: [] };
		setTimer(() => {
			held = null;
			if (intentionallyClosed) return;
			for (const [, read] of waiting.frames) {
				try { read(); } catch { /* not a valid envelope */ }
			}
		}, Math.max(0, ms) || 0);
	}
	/**
	 * Read a data frame.
	 * @param {any} msg
	 * @returns {boolean} whether it was one
	 */
	function readData(msg) {
		// An envelope that carries a `type` of its own is still a data
		// event (PROTOCOL.md section 4.1). The one exception is a
		// `batch` frame whose topic and event were hoisted beside its
		// `events` array (section 3.3).
		const batch = msg.type === 'batch' && Array.isArray(msg.events);
		if (!batch && !(msg.topic && msg.event !== undefined)) return false;
		if (!held) eventReader?.(msg, batch, receiver);
		else if (!batch) readOrHold(msg.topic, () => eventReader?.(msg, false, receiver));
		else {
			// Each event waits or goes by its own topic.
			for (const item of msg.events) {
				if (item && typeof item === 'object') readData({ ...item, topic: item.topic ?? msg.topic, event: item.event === undefined ? msg.event : item.event });
			}
		}
		return true;
	}
	const link = {
		debug,
		retryInternalError,
		diagnostics,
		log,
		socket: () => ws,
		current: isCurrentSocket,
		generation: () => connectionGeneration,
		flush: () => plane?.flush(),
		// Whether the server answers liveness probes on this socket.
		answers: () => livenessSupported,
		/** @type {{ onLiveness: (msg?: any) => void, onBinary: (data: ArrayBuffer) => boolean, onClose: () => void } | null} */
		clock: null,
		frames,
		// Called with every control frame.
		/** @type {Array<(msg: any, sock: any) => void>} */
		heard: [],
		// What the server said about the current socket; empty without one.
		/** @type {any} */
		facts: {},
		/** @type {null | (() => void)} a socket is being opened */
		opening: null,
		/** @type {any} the handler of the server's requests */
		answering: null,
		dropHeld,
		/** @type {null | ((sock: any) => void)} a socket is open and set up */
		opened: null
	};

	// Cause of the most recent non-open status transition. Set on
	// TERMINAL/THROTTLE/RETRY close codes, on the reconnect cap being
	// hit (EXHAUSTED), and on auth-preflight failures (AUTH). Cleared
	// on the next successful 'open'. `status === 'failed'` plus
	// `failure === null` is the intentional-close state - the user
	// terminated the connection, not the network.
	/** @type {import('svelte/store').Writable<import('./client.js').Failure | null>} */
	const failureStore = writable(null);
	/**
	 * Report a closed socket. `reason` stays as a compatibility alias of the
	 * explicit diagnostic field. This text can come from a browser, intermediary,
	 * or remote server and is not a localized application message.
	 * @param {'TERMINAL' | 'THROTTLE' | 'RETRY' | 'DRAIN' | 'EXHAUSTED'} cls
	 * @param {string} reason
	 * @param {{ clientRevision: number, serverRevision: number | null }} [wireMismatch]
	 */
	function reportClose(cls, reason, wireMismatch) {
		failureStore.set({ kind: 'ws-close', class: cls, code: lastCloseCode, diagnosticReason: reason, reason, ...(wireMismatch && { wireMismatch }) });
	}
	let lastCloseCode = 0;
	let lastCloseReason = '';
	/** @type {{ clientRevision: number, serverRevision: number | null } | undefined} */
	let lastWireMismatch;

	// Set to true when no more reconnects will ever be attempted.
	// Consumers (ready()) watch this to reject instead of waiting forever.
	/** @type {import('svelte/store').Writable<boolean>} */
	const permaClosedStore = writable(false);

	function getUrl() {
		if (url) return url;
		if (typeof window === 'undefined') return '';
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		return `${protocol}//${window.location.host}${path}`;
	}

	function currentAttempt(generation) {
		return generation === connectionGeneration && !paused();
	}

	function clearSocketAttemptTimer() {
		if (socketAttemptTimer !== null) clearTimer(socketAttemptTimer);
		socketAttemptTimer = null;
	}

	function cancelAttempt() {
		connectionGeneration++;
		const abort = resolveAbort;
		resolveAbort = null;
		resolveInFlight = null;
		clearSocketAttemptTimer();
		authPreflight?.cancel();
		abort?.abort();
	}

	/**
	 * Reset retry backoff and any URL resolver refetch streak.
	 */
	function resetBackoff() {
		attempt = backoffAttempt = 0;
		urlResolver?.reset();
	}

	/**
	 * Apply a failed auth preflight or URL resolution while guarding against re-entrant close/cancel.
	 * @param {number} generation
	 * @param {any} payload
	 * @param {boolean} [terminal]
	 * @param {number} [floorMs]
	 * @param {number} [refetchDelayMs]
	 * @param {boolean} [throttle]
	 */
	function failAttempt(generation, payload, terminal, floorMs, refetchDelayMs, throttle) {
		reconnectAttemptReserved = false;
		if (terminal) {
			terminalClosed = true;
			permaClosedStore.set(true);
		}
		failureStore.set(payload);
		if (!terminal && !currentAttempt(generation)) return;
		if (throttle) backoffAttempt = Math.max(backoffAttempt, 5);
		statusStore.set(terminal ? 'failed' : 'disconnected');
		if (terminal || !currentAttempt(generation)) return;
		scheduleReconnect(undefined, floorMs, refetchDelayMs);
	}

	/** @param {number} generation */
	function resolveAndOpen(generation) {
		if (!urlResolver) {
			openSocket(getUrl(), generation);
			return;
		}
		const token = {};
		resolveInFlight = token;
		urlResolver.run(
			attempt,
			lastCloseCode,
			lastCloseReason,
			debug,
			(handle) => { resolveAbort = handle; },
			(urlOrFail, terminal, floorMs, refetchMs) => {
				if (resolveInFlight === token) resolveInFlight = resolveAbort = null;
				if (!currentAttempt(generation)) return;
				if (typeof urlOrFail === 'string') openSocket(urlOrFail, generation);
				else failAttempt(generation, urlOrFail, terminal, floorMs, refetchMs);
			}
		);
	}

	function clearReconnect(refundAttempt = false) {
		if (reconnectTimer !== null) clearTimer(reconnectTimer);
		reconnectTimer = null;
		wakePending = false;
		if (refundAttempt && reconnectAttemptReserved && attempt > 0) {
			attempt--;
			if (backoffAttempt > 0) backoffAttempt--;
		}
		reconnectAttemptReserved = false;
	}

	// close() starts the browser closing handshake synchronously, but its close
	// event can arrive much later. Consumers must see the drop during that gap.
	function disconnectSocket() {
		const sock = ws;
		if (!sock) return;
		droppedSocket = sock;
		sock.close();
		if (ws === sock && !paused()) statusStore.set('disconnected');
	}

	function doConnect() {
		wakePending = false;
		if (paused()) return;
		if (!hasExplicitTarget && typeof window === 'undefined') return;
		if (connectStartingGen === connectionGeneration) return;
		if (ws && ws.readyState <= SOCKET_OPEN) return;
		if (authPreflight?.pending() || resolveInFlight) return;
		const generation = ++connectionGeneration;
		connectStartingGen = generation;
		try {
			plane?.attempt();
			if (ws) {
				ws = null;
				clearSocketAttemptTimer();
				plane?.clear();
				statusStore.set('disconnected');
				if (!currentAttempt(generation)) return;
			}
			statusStore.set('connecting');
			if (!currentAttempt(generation)) return;
			if (takeEarlySocket(generation)) return;

			if (authPreflight) {
				authPreflight.run(() => currentAttempt(generation), (payload, terminal, waitMs, throttle) => {
					if (payload) failAttempt(generation, payload, terminal, waitMs, undefined, throttle);
					else resolveAndOpen(generation);
				});
				return;
			}
			resolveAndOpen(generation);
		} finally {
			if (connectStartingGen === generation) connectStartingGen = -1;
		}
	}

	/**
	 * The page may have opened a socket while its HTML was read
	 * (early-connection.js). Use it when this attempt would open the same one,
	 * and close it otherwise.
	 * @param {number} generation
	 */
	function takeEarlySocket(generation) {
		const scope = /** @type {any} */ (globalThis);
		const early = scope[EARLY];
		if (!early?.s) return false;
		scope[EARLY] = null;
		const { url } = early.s;
		const token = { abort() { early.s.close(); } };
		if (openTransport || authPreflight || urlResolver || url !== getUrl()) {
			token.abort();
			try { sessionStorage.setItem('svelte-adapter-uws.early', 'no'); } catch { /* one for each page then */ }
			return false;
		}
		resolveInFlight = resolveAbort = token;
		// What has already arrived is delivered in a task of its own, as it would
		// be for a new socket: after everything that subscribes in this one.
		setTimer(() => {
			if (resolveInFlight !== token) return;
			resolveInFlight = resolveAbort = null;
			let opened = false;
			let code;
			for (const event of early.e) {
				code = event.code ?? code;
				opened ||= event.type === 'open' || wasOpen(code);
			}
			if (opened && early.s.readyState > SOCKET_OPEN) {
				// The server has closed it without hearing from this client, perhaps
				// because of that. Keep what it said, and give it a client that
				// answers, unless it asked for some time.
				for (const event of early.e) {
					if (event.type === 'open') holdFrames(event.timeStamp - early.t);
					if (typeof event.data !== 'string' || oversizedBytes(event.data)) continue;
					try {
						const msg = JSON.parse(event.data);
						if (!readData(msg) && msg.type === 'reconnect') reconnectAdvisory = drainAdvisory(msg) ?? reconnectAdvisory;
					} catch { /* not a valid envelope */ }
				}
				if (!asksToWait(code)) return openSocket(url, generation);
			}
			dial(url, generation, early);
		}, 0);
		return true;
	}

	/**
	 * Firefox can report only the close of a socket that was open for a moment.
	 * A handshake that failed always reads 1006.
	 * @param {number | undefined} code of a close
	 */
	function wasOpen(code) {
		return Boolean(code) && code !== 1006;
	}

	/** @param {number} code of a close */
	function asksToWait(code) {
		return reconnectAdvisory !== null || code === 1013 || classifyCloseCode(code) === 'THROTTLE';
	}

	/**
	 * @param {string} targetUrl
	 * @param {number} generation
	 */
	function openSocket(targetUrl, generation) {
		// Firefox queues increasingly long delays inside new WebSocket after
		// failed handshakes. Use HTTP to notice recovery between attempts.
		// Keep a direct attempt for the last retry and for WS-only policies.
		if (!probeUntil) return dial(targetUrl, generation);
		try {
			if (probeAllowed !== false && monotonicNow() < probeUntil && attempt < maxReconnectAttempts &&
				typeof AbortController === 'function' && typeof fetch === 'function' &&
				new URL(targetUrl).origin === window.location.origin.replace(/^http/, 'ws')) {
				// A refused connection and a blocked request both reject fetch.
				// Firefox can report the block after the promise has settled.
				if (probeAllowed === undefined) {
					listen(document, 'securitypolicyviolation', event => {
						const violation = /** @type {SecurityPolicyViolationEvent} */ (event);
						if (violation.disposition === 'enforce' && violation.effectiveDirective === 'connect-src' &&
							violation.blockedURI === location.origin + '/healthz') probeAllowed = false;
					});
					probeAllowed = true;
				}
				return probe(targetUrl, generation);
			}
		} catch {
			// Leave invalid URLs and non-browser callers to the regular dial path.
		}
		dial(targetUrl, generation);
	}

	/** @param {string} targetUrl @param {number} generation */
	async function probe(targetUrl, generation) {
		const controller = new AbortController();
		resolveInFlight = resolveAbort = controller;
		socketAttemptTimer = setTimer(() => {
			// A fetch wrapper can ignore the abort signal.
			finish(undefined, true);
			controller.abort();
		}, 1000);
		let reachable;
		try {
			// Any status proves reachability. Never send a socket URL, cookie
			// or referrer to the probe, even on a redirect.
			reachable = await fetch(location.origin + '/healthz', {
				method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'manual',
				referrerPolicy: 'no-referrer', signal: controller.signal
			});
		} catch {
			// A refused or aborted fetch has no HTTP response.
		}
		finish(reachable);

		/** @param {Response | undefined} answered @param {boolean} [stalled] */
		function finish(answered, stalled = false) {
			if (resolveInFlight !== controller || !currentAttempt(generation)) return;
			resolveInFlight = resolveAbort = null;
			clearSocketAttemptTimer();
			// Windows can take longer to report a refusal than the probe deadline.
			// Try the socket once on a stall, then give HTTP time to recover.
			if (answered || (stalled && !stalledProbe) || monotonicNow() >= probeUntil) {
				stalledProbe = stalled;
				dial(targetUrl, generation);
			} else {
				reconnectAttemptReserved = false;
				statusStore.set('disconnected');
				if (currentAttempt(generation)) scheduleReconnect(undefined, undefined, undefined, stalled ? 1000 : 0);
			}
		}
	}

	/** @param {string} targetUrl @param {number} generation @param {{ s: WebSocket, e: Event[], t: number }} [early] */
	function dial(targetUrl, generation, early) {
		try {
			ws = early ? early.s : openTransport ? openTransport(targetUrl) : new WebSocket(targetUrl);
		} catch {
			reconnectAttemptReserved = false;
			if (urlResolver) failAttempt(generation, urlResolver.fail());
			else if (currentAttempt(generation)) scheduleReconnect();
			return;
		}
		// Identity capture for the handlers below. A replaced socket's late
		// events must not touch connection state: a forced close (suspend
		// detection, zombie detection) can race the visibility handler's
		// doConnect, and the old socket's onclose would otherwise null out
		// the fresh socket - leaving it open on the wire but mute (no hello,
		// no resume, sends queued forever). Each handler acts only while its
		// socket is still the current one.
		const sock = ws;
		// Keep every sender (including plugins) on a connecting socket until the
		// first frame settles the wire. No revision branch on send or receive.
		// A closing or closed socket shows through, so a wake dials a new one.
		const opening = /** @type {any} */ ({
			get readyState() { return sock.readyState > SOCKET_OPEN ? sock.readyState : SOCKET_CONNECTING; },
			bufferedAmount: 0,
			close: (code) => sock.close(code)
		});
		if ('closeImmediate' in sock) opening.closeImmediate = () => sock.closeImmediate();
		/** @type {{ clientRevision: number, serverRevision: number | null } | undefined} */
		let wireMismatch;
		// An early socket without an answer of the server to this client yet.
		let unanswered = Boolean(early);
		let opened = false;
		const taken = monotonicNow();
		// A silent or rejected handshake can leave the socket in CONNECTING.
		// Settle the attempt ourselves if the transport has not done so.
		function failHandshake() {
			if (ws === opening) abandonSocket();
		}
		socketAttemptTimer = setTimer(failHandshake, ATTEMPT_TIMEOUT_MS);
		// Read inbound binary frames as ArrayBuffer (default is Blob, which is
		// async to read). Cannot regress the realtime upload layer: that layer
		// only EMITS binary (0x01/0x02) and receives upload results as JSON on
		// the '__upload' topic - it never reads an inbound binary frame.
		ws.binaryType = 'arraybuffer';
		// Topic-ids are per-connection; the server reassigns them on a fresh
		// connection, so drop any stale id -> name mappings from a prior socket.
		// The stateful codec dictionaries reset in lock-step: the server starts a
		// fresh encoder dictionary on the new connection, so a stale client
		// dictionary would resolve ids to the wrong keys.
		resetSocketState();
		if (ws !== sock) return;
		link.opening?.();

		function acceptWelcome(msg) {
			hear(msg);
			storeSessionId(msg.sessionId);
			log('welcome sessionId=%s', msg.sessionId);
		}

		function connected() {
			if (ws !== sock) return;
			clearSocketAttemptTimer();
			reconnectAttemptReserved = false;
			resetBackoff();
			probeUntil = 0;
			stalledProbe = false;
			lastCloseCode = 0;
			lastCloseReason = '';
			lastWireMismatch = undefined;
			// A fresh connection supersedes any pending drain advisory or navigation
			// beforeunload mark from the old socket.
			reconnectAdvisory = null;
			lastBeforeUnloadMono = -Infinity;
			lastServerMessage = now();
			// A sleep from before this socket says nothing about it.
			readSuspendGap();
			resetThrottledSilence();
			// Advertise client capabilities. Server stores these on the
			// connection's userData and uses them to gate opt-in wire features:
			// 'batch' for publishBatched frames, plus any registered binary wire
			// codec capabilities (e.g. 'cursor.protocol:2'). A client always
			// advertises what it can decode; the wire format is the server's
			// call. Old servers ignore the unknown frame type.
			resendHello();
			if (ws !== sock) return;

			// Resubscribe every tracked topic, with recovery for the window
			// the disconnect missed, ahead of status subscribers and queued sends.
			plane?.open();
			if (ws !== sock) return;

			failureStore.set(null);
			if (ws !== sock) return;
			setStatusOpen();
			if (ws !== sock) return;
			log('connected');

			link.opened?.(sock);
		}

		// Only the WebTransport socket sees a large message arrive piece by piece.
		sock.onprogress = () => { if (ws === sock) lastServerMessage = now(); };
		sock.onmessage = (rawEvent) => {
			if (ws !== sock) return;
			lastServerMessage = now();
			try {
				// Inbound binary demux, ahead of the JSON path. A 0x03 or 0x04 frame is
				// a binary topic PAYLOAD: the topic plane resolves its numeric
				// topic-id to a name, decodes it via the registered codec, and
				// feeds the SAME dispatch the JSON path uses so the reactive
				// surface is byte-for-byte identical (zero JSON.parse on this hot path).
				// Any other binary frame (the realtime layer's outbound-only
				// 0x01/0x02, or a malformed frame) is dropped. Binary frames
				// never fall through to JSON.parse.
				const { data } = rawEvent;
				if (data instanceof ArrayBuffer) {
					if (data.byteLength > MESSAGE_LIMIT) dropOversized(data.byteLength, frames?.topicOf?.(data));
					else if (!link.clock?.onBinary(data)) {
						recordFrameReceipt?.();
						const topic = held && frames?.topicOf?.(data);
						if (topic) readOrHold(topic, () => receiver?.binary?.(data));
						else receiver?.binary?.(data);
					}
					return;
				}
				// Reject oversized messages to prevent main-thread blocking.
				const bytes = oversizedBytes(data);
				if (bytes) {
					const { topic, event } = JSON.parse((ENVELOPE_HEAD.exec(data.slice(0, 4096))?.[0] ?? '{') + '}');
					dropOversized(bytes, topic, event);
					return;
				}
				const msg = JSON.parse(data);
				if (readData(msg)) return;
				if (msg.type === 'welcome' && typeof msg.sessionId === 'string') {
					acceptWelcome(msg);
					return;
				}
				receiver?.control(msg);
				if (held && msg.type === 'request' && !link.answering) {
					held.frames.push([null, () => { if (ws === sock) hear(msg); }]);
					return;
				}
				hear(msg);
				if (msg.type === 'hello-ok') unanswered = false;
				if ((msg.type === 'hello-ok' && msg.liveness === true) || msg.type === 'liveness') {
					// The server answers liveness probes. Its first echo (sent right
					// after hello) arms the idle check; later ones are probe answers,
					// already counted by lastServerMessage above.
					enableLiveness(msg);
				}
				if (msg.type === 'reconnect') reconnectAdvisory = drainAdvisory(msg) ?? reconnectAdvisory;
				if (msg.type === 'error' && typeof msg.code === 'string') {
					// A protocol-level error from the server (currently only
					// CONTROL_FRAME_TOO_LARGE: a control frame this client sent
					// exceeded the server's control-frame ceiling and was rejected
					// rather than acted on). Surface it; it never reaches the app.
					// `size` names the offending frame's byte length - the frame
					// was rejected without parsing, so the size is the only handle
					// a developer has on which frame overflowed.
					console.warn(formatDiagnostic('warn', 'client.protocol', 'client.protocol.error', 'The server rejected a protocol frame.', {
						code: msg.code,
						limit: typeof msg.limit === 'number' ? msg.limit : null,
						size: typeof msg.size === 'number' ? msg.size : null
					}));
					return;
				}
			} catch {
				// Not a valid envelope - ignore
			}
		};

		sock.onclose = (event) => {
			// Replacing or pausing a socket already cleared its retry state. A
			// late close must not clear retries belonging to the new socket.
			if (ws !== sock && ws !== opening) return;
			probeUntil = ws === opening && probeAllowed !== false ? monotonicNow() + 30000 : 0;
			clearSocketAttemptTimer();
			reconnectAttemptReserved = false;
			ws = null;
			resetSocketState();
			const generation = connectionGeneration;
			log('disconnected');
			const code = lastCloseCode = event?.code || 0;
			const reason = lastCloseReason = event?.reason || '';
			lastWireMismatch = wireMismatch;
			if (intentionallyClosed) {
				// User-initiated termination is not a failure cause; clear
				// any prior failure so the (status='failed', failure=null)
				// pair encodes "deliberately ended."
				failureStore.set(null);
				statusStore.set('failed');
				return;
			}
			if (terminalClosed) return;
			// The close can have crossed the first words of this client. Only what
			// the server does to one it has heard is final.
			const unheard = unanswered && (opened || wasOpen(code)) && !wireMismatch && !asksToWait(code);
			const cls = unheard || (refreshOnUnauthorized && code === UNAUTHORIZED_CLOSE_CODE) ? 'RETRY' : classifyCloseCode(code);
			if (cls === 'TERMINAL') {
				// Server has permanently rejected this client  - do not retry.
				// Use ws.end(4401, reason) or ws.end(1008, reason) on the server when
				// credentials are invalid or the connection is forbidden, to stop the
				// retry loop; ws.close() sends no code and reads here as 1006.
				diagnostics?.closed(code);
				terminalClosed = true;
				if (code === REVOCATION_CLOSE_CODE && REVOCATION_TOKEN.test(reason)) {
					const revocation = { code, reason };
					diagnostics?.revoked(revocation);
					link.revoked?.(revocation);
				}
				permaClosedStore.set(true);
				reportClose(cls, reason);
				statusStore.set('failed');
				return;
			}

			// Server drain advisory: it asked us to reconnect on a jittered schedule
			// before closing (it is draining / restarting), so a whole fleet does not
			// stampede the replacement node. Honor it OVER a normal THROTTLE / RETRY;
			// TERMINAL already returned above, so a permanent close still wins. Only
			// when the advisory is fresh (its close arrived within the validity
			// deadline). Reset the backoff attempt: the client is migrating to a fresh
			// node, not backing off a failure.
			const advisory = reconnectAdvisory;
			reconnectAdvisory = null;
			if (advisory && monotonicNow() < advisory.deadline) {
				reportClose('DRAIN', reason);
				if (!currentAttempt(generation)) return;
				resetBackoff();
				statusStore.set('disconnected');
				if (currentAttempt(generation)) scheduleReconnect(dispersedReconnectDelay(advisory.afterMs, advisory.windowMs));
				return;
			}

			// Rate limiting increases the delay without consuming extra attempts.
			if (cls === 'THROTTLE') backoffAttempt = Math.max(backoffAttempt, 5);
			reportClose(cls, reason, wireMismatch);

			if (!currentAttempt(generation)) return;
			statusStore.set('disconnected');
			if (currentAttempt(generation)) {
				const sinceBeforeUnload = monotonicNow() - lastBeforeUnloadMono;
				if (unheard) armReconnectTimer(0);
				else if (code === 1001 && reason === '' && sinceBeforeUnload >= 0 && sinceBeforeUnload <= 1000) {
					// Firefox drops open WebSockets with code 1001 right after beforeunload
					// when a navigation starts (even one that ends as a file download).
					// Reconnect quickly without advancing backoff so the app recovers if
					// the page stays alive; normal backoff takes over if this attempt fails.
					lastBeforeUnloadMono = -Infinity;
					scheduleReconnect(50 + randomFloat() * 200);
				} else {
					scheduleReconnect();
				}
			}
		};

		sock.onerror = failHandshake;
		opening.onclose = (event) => sock.onclose?.(event);
		ws = opening;
		const receive = sock.onmessage;
		// A silent peer can still send an incompatible first frame after admission.
		const priorAttempt = attempt;
		const priorBackoff = backoffAttempt;
		function admit() {
			if (ws !== opening || opening.readyState) return;
			ws = sock;
			connected();
		}
		// The adapter sends welcome first, so a server that stays silent or starts
		// with something else is a custom one speaking the base JSON protocol.
		sock.onopen = (event) => {
			if (ws !== opening || opening.readyState) return;
			if (early) {
				opened = true;
				holdFrames(event.timeStamp - early.t + taken - monotonicNow());
			}
			clearSocketAttemptTimer();
			socketAttemptTimer = setTimer(admit, WELCOME_GRACE_MS);
		};
		sock.onmessage = (event) => {
			if ((ws !== opening && ws !== sock) || opening.readyState) return;
			sock.onmessage = receive;
			const welcome = parseWireWelcome(event.data);
			if (!welcome) {
				admit();
				receive(event);
				return;
			}
			const revision = welcome.wireRevision;
			if (revision !== WIRE_REVISION) {
				if (ws === sock) {
					attempt = priorAttempt;
					backoffAttempt = priorBackoff;
				}
				const serverRevision = Number.isSafeInteger(revision) && revision > 0 ? revision : null;
				wireMismatch = { clientRevision: WIRE_REVISION, serverRevision };
				abandonSocket('Incompatible wire revision');
				if (generation === connectionGeneration && !intentionallyClosed) followWireRevision(serverRevision);
				return;
			}
			acceptWelcome(welcome);
			followWireRevision(revision);
			admit();
		};
		// The events from before, in their order. A handler ignores them once
		// this socket is no longer the current one.
		if (early) for (const event of early.e) /** @type {any} */ (sock)['on' + event.type]?.(event);
	}

	function exhaustReconnect() {
		terminalClosed = true;
		permaClosedStore.set(true);
		if (intentionallyClosed) return;
		reportClose('EXHAUSTED', lastCloseReason || 'max reconnect attempts exhausted', lastWireMismatch);
		if (intentionallyClosed) return;
		statusStore.set('failed');
	}

	function attemptInFlight() {
		return connectStartingGen === connectionGeneration || ws?.readyState === SOCKET_CONNECTING || Boolean(authPreflight?.pending() || resolveInFlight);
	}

	// Restore a healthy page without charging a retry. Other wakes use the
	// pending reservation or spend one attempt, even if the old close is late.
	function wakeReconnect(retry = true) {
		if (attemptInFlight()) return;
		if (wakePending) return rearmAfterWake();
		const charge = retry && !reconnectAttemptReserved;
		const exhausted = maxReconnectAttempts <= 0 || (charge && attempt >= maxReconnectAttempts);
		// The close event of a server that hung up is on its way with the reason.
		if (exhausted && ws && ws !== droppedSocket) return;
		clearReconnect();
		if (ws) {
			// Retire the closing socket before its late close can spend
			// the reservation belonging to this wake.
			ws = null;
			clearSocketAttemptTimer();
			resetSocketState();
			statusStore.set('disconnected');
			if (paused()) return;
		}
		if (exhausted) {
			exhaustReconnect();
			return;
		}
		if (charge) attempt++;
		backoffAttempt = 0;
		urlResolver?.reset();
		reconnectAttemptReserved = retry;
		rearmAfterWake();
		if (Number.isFinite(wakeJitterMs) && wakeJitterMs > 0) {
			wakePending = true;
			armReconnectTimer(dispersedReconnectDelay(0, Math.min(500, wakeJitterMs)));
		} else doConnect();
	}

	/**
	 * @param {number} [overrideDelayMs] a pre-rolled delay that does not advance the backoff
	 * @param {number} [floorMs] the least delay the server asked for (Retry-After)
	 * @param {number} [refetchDelayMs] an explicit bounded delay for a refetch retry
	 * @param {number} [probeMs] time already spent waiting for a stalled HTTP probe
	 */
	function scheduleReconnect(overrideDelayMs, floorMs, refetchDelayMs, probeMs = 0) {
		if (paused() || reconnectTimer !== null) return;
		if (attempt >= maxReconnectAttempts) {
			exhaustReconnect();
			return;
		}
		let delay;
		if (typeof overrideDelayMs === 'number') {
			// Dispersed reconnect (server drain advisory): the delay is pre-rolled from
			// the advisory window; do NOT advance the backoff attempt - the client is
			// migrating to a fresh node, not backing off a failure.
			delay = overrideDelayMs;
		} else {
			delay = typeof refetchDelayMs === 'number'
				? refetchDelayMs
				: Math.max(
					nextReconnectDelay(reconnectInterval, maxReconnectInterval, backoffAttempt),
					// Everybody is told the same time, so spread them out behind it.
					floorMs ? floorMs * (1 + randomFloat() * 0.25) : 0
				);
			attempt++;
			backoffAttempt++;
			reconnectAttemptReserved = true;
		}
		armReconnectTimer(probeMs ? Math.max(0, delay - probeMs) : delay);
	}

	/** @param {number} delay */
	function armReconnectTimer(delay) {
		stamp(reconnectDue, delay = Math.min(delay, MAX_TIMER_MS));
		const generation = connectionGeneration;
		reconnectTimer = setTimer(() => {
			if (generation !== connectionGeneration) return;
			reconnectTimer = null;
			doConnect();
		}, delay);
	}

	/** @param {WebSocket | StreamSocket} sock */
	function isCurrentSocket(sock) {
		return ws === sock && sock.readyState === SOCKET_OPEN;
	}

	/** @type {Array<() => void>} */
	const domCleanups = [];
	let lastBeforeUnloadMono = -Infinity;

	function log(m, ...a) { if (debug) console.log('[ws] ' + m, ...a); }
	/** @param {any} msg */
	function hear(msg) { for (const listen of link.heard) listen(msg, ws); }

	/** When the console may name a topic again. */
	const oversizedNamed = new Map();
	function dropOversized(bytes, topic = null, event = null) {
		const at = monotonicNow();
		if (!(at < oversizedNamed.get(topic))) {
			oversizedNamed.set(topic, at + 60000);
			console.warn(`[ws] dropped a message of ${bytes} bytes (limit ${MESSAGE_LIMIT}), topic:`, topic);
		}
		link.oversized?.({ topic, event, bytes, limit: MESSAGE_LIMIT });
	}

	function paused() {
		return intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended;
	}

	function resetSocketState() {
		plane?.clear();
		clearLiveness();
		resetThrottledSilence();
		frames?.reset();
		plane?.reset();
		link.facts = {};
	}

	function enableLiveness(msg) {
		if (!livenessSupported) {
			livenessSupported = true;
			livenessIdleMs = LIVENESS_IDLE_MS + randomFloat() * LIVENESS_SPREAD_MS;
			armLiveness(livenessIdleMs);
		}
		link.clock?.onLiveness(msg);
	}

	/** @param {EventTarget} target @param {string} type @param {EventListener} fn */
	function listen(target, type, fn) {
		target.addEventListener(type, fn);
		domCleanups.push(() => target.removeEventListener(type, fn));
	}

	// Drop the socket and every pending retry while the connection is held
	// (simulated offline, or a page entering the back/forward cache). The old
	// socket's late close finds itself replaced and is ignored.
	function holdConnection(suspendingPage = false) {
		cancelAttempt();
		clearReconnect(true);
		reconnectAdvisory = null;
		lastBeforeUnloadMono = -Infinity;
		const sock = ws;
		ws = null;
		resetSocketState();
		if (!intentionallyClosed && !terminalClosed) {
			statusStore.set('disconnected');
			if (!intentionallyClosed && !terminalClosed) failureStore.set(null);
		}
		try {
			// A suspended page cannot wait for the stream's closing handshake.
			if (suspendingPage && sock && 'closeImmediate' in sock) sock.closeImmediate();
			else sock?.close(suspendingPage ? 1000 : undefined);
		} catch { /* already closing */ }
	}

	function suspendPage() {
		if (intentionallyClosed || terminalClosed || pageSuspended) return;
		pageSuspendedRetry = reconnectAttemptReserved || (!wakePending && (
			reconnectTimer !== null || (!ws && !attemptInFlight()) || (ws !== null && ws.readyState > SOCKET_OPEN)
		));
		pageSuspended = true;
		holdConnection(true);
	}

	function restorePage() {
		if (!pageSuspended) return;
		pageSuspended = false;
		if (paused()) return;
		wakeReconnect(pageSuspendedRetry);
	}

	function simulateOffline() {
		if (intentionallyClosed || terminalClosed || offlineSimulated) return;
		if (!hasExplicitTarget && typeof window === 'undefined') return;
		offlineSimulated = true;
		holdConnection();
	}

	function resumeOnline() {
		if (intentionallyClosed || terminalClosed || !offlineSimulated) return;
		offlineSimulated = false;
		stamp(lastActivityTick);
		resetThrottledSilence();
		doConnect();
	}

	// Give up on a socket we no longer trust without waiting for its closing
	// handshake: a half-open peer never answers it, and a browser can take a
	// minute to give up on its own. The ordinary close path runs now with the
	// abnormal-closure code a dead peer eventually produces, so the reconnect
	// is classified and scheduled exactly as for a real drop; the browser's
	// own close event later finds the socket replaced and is ignored.
	/** @param {string} reason */
	function abandonSocket(reason = '') {
		const sock = ws;
		if (!sock) return;
		// Retire the socket before close(), which can synchronously re-enter onerror.
		try { sock.onclose?.(/** @type {any} */ ({ code: 1006, reason })); }
		finally {
			try { sock.close(); } catch { /* already closing */ }
		}
	}

	function resetThrottledSilence() {
		throttledSilenceStamp = -1;
	}

	function clearLiveness() {
		if (livenessTimer !== null) clearTimer(livenessTimer);
		livenessTimer = null;
		probeOutstanding = false;
		livenessSupported = false;
		link.clock?.onClose();
	}

	/** @param {number} delay */
	function armLiveness(delay) {
		if (livenessTimer !== null) clearTimer(livenessTimer);
		const ms = delay > 0 ? delay : 0;
		stamp(livenessDue, ms);
		livenessTimer = setTimer(livenessTick, ms);
	}

	function sendProbe(isLateGrace = false) {
		const sock = ws;
		if (!sock || sock.readyState !== SOCKET_OPEN) return;
		probeOutstanding = true;
		probeLateGraceUsed = isLateGrace;
		probeSentMono = monotonicNow();
		messageStampAtProbe = lastServerMessage;
		bufferedAtProbe = sock.bufferedAmount ?? 0;
		probeExtensions = 0;
		sock.send('{"type":"liveness"}');
		armLiveness(LIVENESS_TIMEOUT_MS);
	}

	function livenessTick() {
		livenessTimer = null;
		const late = since(livenessDue) > LIVENESS_LATE_MS;
		const waiting = probeOutstanding;
		probeOutstanding = false;
		if (!livenessSupported || ws?.readyState !== SOCKET_OPEN || paused()) return;
		if (waiting && lastServerMessage === messageStampAtProbe) {
			if (late && (!probeLateGraceUsed || (monotonicNow() - probeSentMono) < LIVENESS_TIMEOUT_MS)) {
				// Grant one grace probe when timers stalled (protects healthy
				// sockets after laptop sleep wake). If a subsequent throttled
				// tick still sees no inbound frame after LIVENESS_TIMEOUT_MS of
				// awake monotonic time, fall through to drain/abandon.
				sendProbe(true);
				return;
			}
			const buffered = ws.bufferedAmount ?? 0;
			if (buffered > 0 && (buffered < bufferedAtProbe || probeExtensions < LIVENESS_MAX_EXTENSIONS)) {
				// The probe may still sit behind outbound data. A buffer that
				// shrank is draining, which a dead path would not do, so keep
				// waiting; one that did not shrink (the application keeps
				// writing) is only given a bounded number of further budgets.
				if (buffered >= bufferedAtProbe) probeExtensions++;
				bufferedAtProbe = buffered;
				probeOutstanding = true;
				armLiveness(LIVENESS_TIMEOUT_MS);
				return;
			}
			log('liveness timeout', LIVENESS_TIMEOUT_MS);
			abandonSocket('liveness timeout');
			return;
		}
		const quiet = silence();
		if (quiet >= livenessIdleMs) sendProbe();
		else armLiveness(livenessIdleMs - quiet);
	}

	// The page is running again after time in the background (made visible,
	// restored, unfrozen, back online). Timers scheduled meanwhile may have
	// been throttled far past their due time, so re-arm each one against its
	// real deadline: an overdue reconnect runs now, the activity check restarts
	// on cadence, and an open socket that has been quiet is probed at once
	// instead of on whatever schedule the throttled timer kept.
	function rearmAfterWake() {
		if (paused()) return;
		stamp(lastActivityTick);
		resetThrottledSilence();
		if (activityTimer !== null) {
			clearIntervalTimer(activityTimer);
			activityTimer = setIntervalTimer(activityTick, ACTIVITY_INTERVAL_MS);
		}
		if (reconnectTimer !== null) {
			const remaining = -since(reconnectDue);
			clearTimer(reconnectTimer);
			reconnectTimer = null;
			if (remaining <= 0) doConnect();
			else armReconnectTimer(remaining);
		}
		if (livenessSupported && ws?.readyState === SOCKET_OPEN) {
			const quiet = silence();
			if (probeOutstanding || quiet >= WAKE_PROBE_SILENCE_MS) sendProbe();
			else armLiveness(livenessIdleMs - quiet);
		}
	}

	/**
	 * Close the connection permanently. With `{ leave: true }` the socket closes
	 * with code 4410, telling the server the user left on purpose; otherwise it
	 * closes with no code, which the server cannot tell from a dropped network.
	 * @param {{ leave?: boolean }} [options]
	 */
	function close(options) {
		const leave = options !== null && typeof options === 'object' && options.leave === true;
		if (singleton === connection && !singletonClosed) {
			singletonClosed = true;
			closedSessions++;
		}
		intentionallyClosed = true;
		connection._leaving = leave;
		cancelAttempt();
		clearReconnect();
		permaClosedStore.set(true);
		if (activityTimer !== null) {
			clearIntervalTimer(activityTimer);
			activityTimer = null;
		}
		for (const cleanup of domCleanups) cleanup();
		domCleanups.length = 0;
		lastBeforeUnloadMono = -Infinity;
		const sock = ws;
		ws = null;
		resetSocketState();
		if (leave) {
			try { sock?.close(LEAVE_CLOSE_CODE); } catch { /* already closing */ }
		} else {
			sock?.close();
		}
		// Intentional termination is not a failure cause. Clear any prior
		// value here too because if the user calls close() while we are
		// already disconnected (no live ws), onclose never re-enters and
		// the previous RETRY/EXHAUSTED entry would otherwise stick.
		failureStore.set(null);
		statusStore.set('failed');
	}

	// Both visibility edges measure sleep. A recent frame proves the socket
	// survived even when a long suspend gap would otherwise force recovery.
	if (typeof document !== 'undefined') {
		listen(document, 'visibilitychange', () => {
			const hidden = document.hidden;
			if (!hidden && pageSuspended) return restorePage();
			if (paused()) return;
			const gap = readSuspendGap();
			if (ws?.readyState !== SOCKET_OPEN) {
				if (!hidden) wakeReconnect();
				return;
			}
			if (gap > SUSPEND_GAP_MS && silence() > 5000) {
				attempt = backoffAttempt = 0;
				abandonSocket('suspend gap');
				return;
			}
			setStatusOpen();
			if (!hidden) rearmAfterWake();
		});
		listen(document, 'freeze', suspendPage);
		listen(document, 'resume', () => pageSuspended ? restorePage() : rearmAfterWake());
	}

	// Network connectivity: the browser fires `offline` / `online` on the window
	// when the OS loses or regains a route. A plain `setOffline(true)` (and many
	// real network drops) does NOT close the socket, so without this the client
	// only learns it is offline via the ~150s silence detector - far too slow to
	// arm the offline queue or show an accurate status. Drive the status machine
	// off these events so a drop is reflected at once and recovery skips backoff.
	if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		listen(window, 'offline', () => {
			if (paused()) return;
			log('offline');
			if (ws && ws.readyState <= SOCKET_OPEN) {
				// Report the drop now; onclose classifies RETRY and schedules the
				// reconnect. The online handler skips the backoff on recovery.
				disconnectSocket();
			} else if (wakePending || authPreflight?.pending() || resolveInFlight) {
				cancelAttempt();
				clearReconnect(true);
				if (!paused()) {
					statusStore.set('disconnected');
					scheduleReconnect();
				}
			} else {
				// No live socket to close - surface the drop directly.
				statusStore.set('disconnected');
			}
		});
		listen(window, 'online', () => {
			if (paused()) return;
			// The socket survived the drop (rare): it may still be a dead path
			// the browser has not noticed, so let the liveness probe decide.
			if (ws?.readyState === SOCKET_OPEN) {
				rearmAfterWake();
				return;
			}
			log('online');
			// Connectivity is back. Apply the wake delay and remaining retry budget.
			wakeReconnect();
		});

		// Back/forward cache: Chromium and WebKit keep the page in the
		// back/forward cache when the socket closes on pagehide, and reconnect
		// with resume offsets intact when the page is shown again. Firefox
		// closes the socket itself with code 1001 and reloads the page on Back,
		// so in-memory page state is lost there. The pagehide close is a normal
		// one (1000) so navigation does not count as an abnormal drop.
		listen(window, 'pagehide', suspendPage);
		listen(window, 'pageshow', restorePage);
		// Record navigation start without calling preventDefault() so Firefox's
		// download-link 1001 close can reconnect quickly if the page stays open.
		listen(window, 'beforeunload', () => {
			lastBeforeUnloadMono = monotonicNow();
		});
	}

	// Zombie connection detection: check every 30s whether the server has gone
	// completely silent. If so, the connection is likely a zombie (server dropped
	// us but the client's onclose was suppressed by browser throttling  - common
	// on mobile after wake from sleep). Drop it so the normal reconnect path
	// takes over. Against a server that answers liveness probes, the probe
	// traffic keeps a healthy quiet socket far below this threshold.
	function activityTick() {
		if (paused()) return;
		// The suspend check catches sleeps the visibility handler never
		// sees (lid close on a visible tab, OS suspend without a hide):
		// the first tick after wake reads the whole gap in one delta,
		// where the silence check alone would ignore sleeps shorter than
		// the timeout. Read unconditionally so the reference stamps stay
		// fresh even while disconnected.
		const monoMs = monotonicNow();
		const suspendGap = readSuspendGap();
		const quiet = silence();
		// If THIS tick fired much later than its interval, the browser
		// throttled our timer (backgrounded tab). Grant one grace window so a
		// healthy socket waking from sleep is not falsely dropped; if a
		// subsequent throttled tick still sees no inbound frame after
		// LIVENESS_TIMEOUT_MS of awake monotonic time, abandon the zombie socket.
		const timerThrottled = since(lastActivityTick) > ACTIVITY_INTERVAL_MS * 1.5;
		stamp(lastActivityTick);
		const again = throttledSilenceStamp === lastServerMessage;
		if (ws?.readyState !== SOCKET_OPEN) resetThrottledSilence();
		else if ((suspendGap > SUSPEND_GAP_MS && quiet > 5000) || (quiet > SERVER_TIMEOUT_MS &&
			(!timerThrottled || (again && monoMs - throttledSilenceAtMono >= LIVENESS_TIMEOUT_MS)))) {
			resetThrottledSilence();
			log('silent', quiet, suspendGap);
			abandonSocket('server silent');
		} else if (quiet <= SERVER_TIMEOUT_MS) resetThrottledSilence();
		else if (!again) {
			throttledSilenceStamp = lastServerMessage;
			throttledSilenceAtMono = monoMs;
		}
	}
	if (typeof window !== 'undefined') {
		activityTimer = setIntervalTimer(activityTick, ACTIVITY_INTERVAL_MS);
	}

	// Re-advertise capabilities on an already-open socket. Called by
	// registerWireCodec when a binary plugin is imported after connect so its
	// capability still reaches the server (the common case - import before
	// connect - is covered by buildHelloCaps() reading the registry at open).
	function resendHello() {
		if (ws && ws.readyState === SOCKET_OPEN) {
			ws.send(JSON.stringify({ type: 'hello', wireRevision: WIRE_REVISION, caps: helloCaps() }));
		}
	}

	/**
	 * Attach the topic plane of `factory`. A plane provided while this
	 * connection already exists attaches here on its first use.
	 * @param {(connection: any, link: any, plane: any) => any} factory
	 */
	function attachPlane(factory) {
		receiver = plane = factory(connection, link, plane);
		return connection;
	}

	const connection = {
		status: { subscribe: statusStore.subscribe },
		failure: { subscribe: failureStore.subscribe },
		_permaClosed: { subscribe: permaClosedStore.subscribe },
		_hasUrl: hasExplicitTarget,
		_plane: attachPlane,
		_start: doConnect,
		// Whether close({ leave: true }) ended this connection.
		_leaving: false,
		_resendHello: resendHello,
		// An auxiliary WebSocket can reuse only this connection's static URL.
		// Resolver grants belong to the main connection.
		_url() { return urlResolver ? null : getUrl(); },
		simulateOffline,
		resumeOnline,
		close
	};
	for (const build of parts) build(connection, link);
	if (topicPlaneFactory !== null) attachPlane(topicPlaneFactory);
	return connection;
}
