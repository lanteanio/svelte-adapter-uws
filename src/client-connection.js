// The browser connection: the singleton every client helper follows, the
// registries plugins write into, and the socket state machine itself.
// src/client.js is the public surface over it. Plugins reach the singleton
// through `clientConnection` instead of the public `connect()`, which would
// reopen a connection the application closed.
//
// Nothing here runs at module evaluation beyond declarations, so a bundler
// keeps only what the importing code reaches.
import { clientWritable as writable } from './client-store.js';
import { parseBinaryFrame, buildBinaryFrame } from './runtime/wire.js';
import { decodeValue } from './runtime/wire-value.js';
import { now, monotonicNow, randomFloat, setTimer, setIntervalTimer, clearTimer, clearIntervalTimer, nextReconnectDelay, dispersedReconnectDelay } from './client-runtime.js';
import { formatDiagnostic } from './client-diagnostic.js';
import { LEAVE_CLOSE_CODE, REVOCATION_CLOSE_CODE } from './runtime/utils/close-contract.js';

/** @type {ReturnType<typeof createConnection> | null} */
export let singleton = null;

/** @type {'explicit' | 'implicit' | ''} */
export let singletonCreatedBy = '';
export let singletonClosed = false;
/** @type {Set<(connection: ReturnType<typeof createConnection>) => void>} */
export const connectionFollowers = new Set();

/**
 * Client-side binary wire codecs, keyed by topic-name prefix. A plugin (e.g.
 * the cursor client) registers its decoder + capability here at import time;
 * the connection then advertises those capabilities in its `hello` frame and
 * routes inbound `0x03` frames whose resolved topic matches a prefix to the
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
 * @type {Map<string, { capability: string, capabilities?: string[], state?: { onAttach?: () => any, onDetach?: (state: any) => void }, decode: (payload: Uint8Array, state?: any, schemaVersion?: number, seq?: number, topic?: string) => ({ event: string, data: any } | null) }>}
 */
export const wireCodecs = new Map();

/**
 * UTF-8 byte length of a string, allocation-free (no TextEncoder buffer).
 * Runs only inside the inbound size guard's ambiguous band, where the UTF-16
 * code-unit count alone cannot decide the byte cap. A well-formed surrogate
 * pair counts as its four encoded bytes; a lone surrogate counts as the three
 * bytes its replacement character would encode to, matching what any encoder
 * would have produced for it.
 * @param {string} s
 * @returns {number}
 */
function utf8ByteLength(s) {
	let bytes = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x80) bytes += 1;
		else if (c < 0x800) bytes += 2;
		else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
}

/**
 * Build the `hello` caps array: `'batch'` plus every capability every
 * registered codec can decode. A client always advertises what it can decode;
 * the wire format is the server's decision (a plugin's codec, or `binary: false`
 * to force JSON). We deliberately do NOT read any URL query parameter to opt
 * out - the app owns its URL namespace, and a client-side force-JSON knob would
 * let a connection inflate its own egress.
 *
 * The list is the same whether or not the bundle links the topic plane, so the
 * hello never depends on what an application imports. Without the plane there
 * is no subscription for the frames these capabilities enable to arrive on.
 * @returns {string[]}
 */
function buildHelloCaps() {
	const caps = ['batch', 'lease', 'wire.ingress:1', 'game.fanout:1', 'relay.resync:1', 'liveness:1'];
	for (const codec of wireCodecs.values()) {
		const tokens = codec.capabilities || [codec.capability];
		for (let i = 0; i < tokens.length; i++) caps.push(tokens[i]);
	}
	return caps;
}

/**
 * Resolve a topic name to its registered wire codec (and its prefix, for
 * per-connection state keying) by longest matching prefix.
 * @param {string} topic
 * @returns {{ prefix: string, codec: { capability: string, capabilities?: string[], sink?: boolean, state?: { onAttach?: () => any, onDetach?: (state: any) => void }, decode: (payload: Uint8Array, state?: any, schemaVersion?: number, seq?: number, topic?: string) => ({ event: string, data: any } | null | void) } } | null}
 */
function wireCodecForTopic(topic) {
	let best = null;
	let bestLen = -1;
	for (const [prefix, codec] of wireCodecs) {
		if (topic.startsWith(prefix) && prefix.length > bestLen) {
			best = { prefix, codec };
			bestLen = prefix.length;
		}
	}
	return best;
}

/**
 * Ensure the singleton connection exists.
 * @param {import('./client.js').ConnectOptions} [options]
 * @param {boolean} [explicit]
 * @param {any} [urlResolver]
 * @returns {ReturnType<typeof createConnection>}
 */
export function ensureConnection(options, explicit = false, urlResolver = null) {
	if (!singleton || (explicit && singletonClosed)) {
		const followers = [...connectionFollowers];
		const connection = createConnection(options || {}, urlResolver);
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

/** @type {((connection: any, link: any) => any) | null} */
let topicPlaneFactory = null;
/** @type {((debug: boolean) => ReturnType<typeof createFrameState>) | null} */
let frameStateFactory = null;

/**
 * Build the provider client-topics.js registers its plane with. This runs when
 * this module loads, in every bundle that links a topic plane, and from then on
 * every connection keeps frame state (see createFrameState) - so one created
 * before client-topics.js loads still records what its plane will need.
 * Annotated pure so a bundle with no topic plane drops the provider, the frame
 * state and everything only they reach.
 */
function createTopicPlaneProvider() {
	frameStateFactory = createFrameState;
	/**
	 * Provide the topic plane factory. Every connection created from now on
	 * attaches it at creation, and the current singleton, if there is one,
	 * attaches it here, starting from the frame state it recorded. Returns the
	 * accessor that guarantees a connection carries the plane.
	 * @param {(connection: any, link: any) => any} factory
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
	if ('type' in msg || 'seq' in msg || 'id' in msg) return false;
	const { topic, data, j } = msg;
	return (j === undefined || (typeof j === 'number' && j >= 0 && j <= 60000)) &&
		typeof topic === 'string' && topic !== '' && !topic.startsWith('__') &&
		typeof data === 'object' && data !== null && typeof data.source === 'string' && /\S/.test(data.source) &&
		(data.reason === undefined || typeof data.reason === 'string');
}

/**
 * Read an inbound `0x03` frame: resolve its numeric topic-id to the topic
 * name, hand a frame for a topic with a registered codec to `codecFrame`, and
 * turn a game-lane frame into the event its JSON envelope would carry for
 * `deliver`. Shared by the topic plane and the frame state, so both read a
 * binary frame the same way.
 * @param {Map<number, string>} wireIds
 * @param {ArrayBuffer} data
 * @param {boolean} debug
 * @param {(event: any) => void} deliver
 * @param {(match: { prefix: string, codec: any }, parsed: { schemaVersion: number, topicId: number, seq: number, payload: Uint8Array }, topic: string) => void} codecFrame
 */
export function readBinaryFrame(wireIds, data, debug, deliver, codecFrame) {
	const parsed = parseBinaryFrame(new Uint8Array(data));
	if (!parsed) return;
	const topic = wireIds.get(parsed.topicId);
	if (topic === undefined) {
		if (debug) console.warn('[ws] 0x03 frame for unknown topicId', parsed.topicId);
		return;
	}
	const match = wireCodecForTopic(topic);
	if (match) {
		codecFrame(match, parsed, topic);
		return;
	}
	// Compact game fan-out (PROTOCOL.md 6.7): a 0x03 frame for a
	// known topic with NO prefix codec is the game lane's egress
	// twin - the client advertised game.fanout:1 and the server
	// sends binary only for negotiated caps, so by elimination
	// this is a value-codec [event, data, id?] relay. Decode it
	// and dispatch exactly as the JSON game envelope would (the
	// JSON path drops id at the store, so this one does too - the
	// two paths stay byte-identical).
	let value;
	try { value = decodeValue(parsed.payload); } catch { value = null; }
	if (Array.isArray(value) && typeof value[0] === 'string') {
		const out = { topic, event: value[0], data: value[1] };
		if (parsed.seq > 0) out.seq = parsed.seq;
		deliver(out);
	}
}

/**
 * Record a binary topic-id the server assigned. It arrives before the first
 * binary frame for the topic (same socket, ordered), so a later `0x03` frame's
 * numeric id resolves to this topic name.
 * @param {Map<number, string>} wireIds
 * @param {{ topic: string, id: number }} msg
 * @param {boolean} debug
 */
function recordWireId(wireIds, msg, debug) {
	wireIds.set(msg.id, msg.topic);
	if (debug) console.log(formatDiagnostic({
		source: 'svelte-adapter-uws',
		component: 'client.wire',
		event: 'client.wire-id.assigned',
		severity: 'debug',
		message: 'The server assigned a binary topic identifier.',
		attributes: { topic: msg.topic, id: msg.id }
	}));
}

/**
 * The frame state of one connection: what its frames establish for the topic
 * plane, kept from the first frame on - the binary topic-ids of the current
 * socket, the highest seq and the epoch per topic, the flow-control window and
 * the latest event. The plane reads and keeps it once attached. Until then
 * the core hands frames to `event`, `binary` and `control` here, so a plane
 * that attaches to an open connection starts where one attached at creation
 * would be. Subscription acknowledgements answer subscribe frames, which only
 * a plane sends, so none arrive before one attaches.
 * @param {boolean} debug
 */
function createFrameState(debug) {
	const frames = {
		/** @type {Map<number, string>} */
		wireIds: new Map(),
		/** @type {Map<string, number>} */
		seqs: new Map(),
		/** @type {Map<string, number>} */
		epochs: new Map(),
		leaseActive: false,
		/** @type {{ count: number, expiresAt: number } | null} */
		lease: null,
		/** @type {import('./client.js').WSEvent | null} */
		latest: null,
		/**
		 * Keep what one data event establishes: its topic's highest seq - or,
		 * for a lost replay window, the dropped offset and an announced epoch -
		 * and the event itself as the latest one. The rules are the topic
		 * plane's dispatchEvent (client-topics.js), which runs them inline on
		 * the hot path; no recovery is pending before a plane subscribes
		 * anything. test/client-late-plane.test.js runs both on every branch
		 * and compares the two copies' source.
		 * @param {any} msg
		 * @param {boolean} [json] - the frame arrived as JSON text, so it can be
		 *   an external-source gap notice; binary frames pass nothing
		 */
		event(msg, json) {
			/** @type {import('./client.js').WSEvent} */
			const wsEvent = { topic: msg.topic, event: msg.event, data: msg.data };
			if (typeof msg.t === 'number') wsEvent.t = msg.t;
			if (typeof msg.seq === 'number') wsEvent.seq = msg.seq;
			if (typeof msg.j === 'number') wsEvent.j = msg.j;
			if (json === true && msg.event === '__realtime.gap' && isSourceGapFrame(msg)) wsEvent.sourceGap = true;
			if (debug) console.log('[ws] <-', msg.topic, msg.event, msg.data);
			if (typeof msg.seq === 'number') {
				const prev = frames.seqs.get(msg.topic);
				if (prev === undefined || msg.seq > prev) frames.seqs.set(msg.topic, msg.seq);
			} else if ((msg.event === 'truncated' || msg.event === 'rehydrate' || msg.event === 'gap' ||
				msg.event === 'denied' || (msg.event === 'end' && msg.data?.truncated === true)) &&
				typeof msg.topic === 'string' && msg.topic.startsWith('__replay:')) {
				const baseTopic = msg.topic.slice('__replay:'.length);
				frames.seqs.delete(baseTopic);
				if (msg.event === 'rehydrate' && typeof msg.data?.epoch === 'number') {
					frames.epochs.set(baseTopic, msg.data.epoch);
				}
			}
			frames.latest = wsEvent;
		},
		/** @param {ArrayBuffer} data */
		binary(data) {
			// No codec is registered before a plane attaches: registering one
			// attaches it.
			readBinaryFrame(frames.wireIds, data, debug, frames.event, () => {});
		},
		/**
		 * Record a flow-control or topic-id frame; the plane hands these here
		 * too once attached. Absorbed: they never reach the app surface.
		 * @param {any} msg
		 * @returns {boolean} whether the frame was one of these
		 */
		control(msg) {
			if (msg.type === 'lease-ok') {
				// The server honours internal flow control: the window is on,
				// and the first window frame follows.
				frames.leaseActive = true;
				return true;
			}
			if (msg.type === 'lease' && typeof msg.count === 'number' && typeof msg.ttlMs === 'number') {
				// A fresh window from the server, with an absolute deadline.
				frames.leaseActive = true;
				frames.lease = { count: msg.count, expiresAt: now() + msg.ttlMs };
				return true;
			}
			if (msg.type === 'wire-id' && typeof msg.topic === 'string' && typeof msg.id === 'number') {
				recordWireId(frames.wireIds, msg, debug);
				return true;
			}
			return false;
		}
	};
	return frames;
}

/**
 * Package-internal access for plugins: the implicit accessor, which creates the
 * first connection but never reopens a permanently closed one.
 * @type {{ get: () => ReturnType<typeof createConnection> }}
 */
export const clientConnection = {
	get() { return ensureConnection(); }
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
 * Keep the compatibility alias byte-identical to the explicit diagnostic field.
 * This text can come from a browser, intermediary, or remote server and is not
 * a localized application message.
 * @param {string} diagnosticReason
 */
function failureDiagnosticText(diagnosticReason) {
	return { diagnosticReason, reason: diagnosticReason };
}

// Close codes that indicate the server has permanently rejected this client.
// Reconnecting would be pointless (credentials invalid, policy violation, etc.).
const UNAUTHORIZED_CLOSE_CODE = 4401;
const TERMINAL_CLOSE_CODES = new Set([
	1008, // Policy Violation
	UNAUTHORIZED_CLOSE_CODE, // Unauthorized (custom)
	REVOCATION_CLOSE_CODE, // 4403 Forbidden (custom); a revocation when its reason is a token
]);

/**
 * A `Retry-After` value as milliseconds: delta-seconds or an HTTP date, capped
 * at five minutes so one bad header cannot park a client; 0 when absent or
 * unreadable.
 * @param {string | null | undefined} value
 * @returns {number}
 */
function retryAfterMs(value) {
	if (typeof value !== 'string') return 0;
	const text = value.trim();
	if (text === '') return 0;
	const seconds = /^\d+$/.test(text) ? Number(text) : (Date.parse(text) - now()) / 1000;
	if (!Number.isFinite(seconds) || seconds <= 0) return 0;
	return Math.min(seconds, 300) * 1000;
}

/**
 * How long one connection attempt may take - the auth preflight, or the
 * WebSocket handshake - before it is abandoned and handed to the ordinary
 * retry path. A network that swallows the attempt sends no event at all, so
 * without this the client would sit in 'connecting' indefinitely.
 */
const ATTEMPT_TIMEOUT_MS = 15_000;

// close({ leave: true }) sends LEAVE_CLOSE_CODE: the user left on purpose,
// which the server's close hook reports as ctx.leave so presence can drop the
// member at once instead of holding it for a reconnect (PROTOCOL.md section
// 3.7). A revocation is a REVOCATION_CLOSE_CODE close whose reason is exactly
// one token from the registry in the same section. The registry is additive,
// so any token-shaped reason counts and an unknown one is surfaced as it came;
// a 4403 with other text, or none, is a plain refusal. Both codes come from the
// close contract the server reads too.
const REVOCATION_TOKEN = /^[a-z][a-z0-9_]{0,63}$/;

// Close codes indicating server-side throttling. Reconnect is still attempted
// but we jump ahead in the backoff curve to avoid hammering a rate-limited server.
const THROTTLE_CLOSE_CODES = new Set([
	4429, // Rate limited (custom)
]);

/**
 * Classify a WebSocket close code into one of three reconnect behaviors.
 *
 * - `'TERMINAL'`: the server has permanently rejected this client.
 *   Reconnecting would be pointless. The client store transitions to a
 *   permanently-closed state and stops trying. Codes: 1008 (policy
 *   violation), 4401 (unauthorized), 4403 (forbidden).
 * - `'THROTTLE'`: the server is rate-limiting. Reconnect is still
 *   attempted but the client jumps ahead in the backoff curve to avoid
 *   hammering a busy server. Code: 4429 (too many requests).
 * - `'RETRY'`: every other code, including normal closes (1000/1001) and
 *   abnormal ones (1006/1011/1012). The client reconnects with the
 *   standard backoff curve.
 *
 * Pure: no I/O, no globals. Suitable for unit tests.
 *
 * @param {number | undefined} code
 * @returns {'TERMINAL' | 'THROTTLE' | 'RETRY'}
 */
export function classifyCloseCode(code) {
	if (TERMINAL_CLOSE_CODES.has(code)) return 'TERMINAL';
	if (THROTTLE_CLOSE_CODES.has(code)) return 'THROTTLE';
	return 'RETRY';
}

/**
 * @param {import('./client.js').ConnectOptions} options
 * @param {any} [urlResolver]
 * @returns {import('./client.js').WSConnection & { _onEvent: (topic: string, event: string) => import('svelte/store').Readable<unknown> }}
 *   the topic members (`on`, `_onEvent`, `subscribe`, `events` and the rest)
 *   arrive with the topic plane
 */
function createConnection(options, urlResolver = null) {
	const {
		url,
		refreshOnUnauthorized = false,
		path = '/ws',
		reconnectInterval = 3000,
		maxReconnectInterval = 300000,
		maxReconnectAttempts = Infinity,
		debug = false,
		auth = false
	} = options;

	const hasExplicitTarget = Boolean(url || urlResolver);

	// Resolve the auth preflight path. `auth: true` -> default '/__ws/auth',
	// `auth: '/custom'` -> use the provided path, `auth: false` (default) -> disabled.
	/** @type {string | null} */
	const authPath = auth === true ? '/__ws/auth' : (typeof auth === 'string' && auth) ? auth : null;

	/** @type {WebSocket | null} */
	let ws = null;

	/** @type {ReturnType<typeof setTimer> | null} */
	let reconnectTimer = null;
	// A scheduled or in-flight retry is refundable until it has an outcome.
	let reconnectAttemptReserved = false;
	/** @type {ReturnType<typeof setTimer> | null} */
	let socketAttemptTimer = null;
	/** @type {ReturnType<typeof setIntervalTimer> | null} */
	let activityTimer = null;

	/** @type {Promise<any> | null} deduped in-flight auth preflight */
	let authInFlight = null;
	/** @type {AbortController | null} active abort controller for auth or url resolver */
	let authAbort = null;
	/** @type {ReturnType<typeof setTimer> | null} active attempt deadline for auth or url resolver */
	let authTimer = null;
	/** @type {object | null} active token while url resolver is pending */
	let resolveInFlight = null;
	let connectionGeneration = 0;
	let offlineSimulated = false;

	let attempt = 0;
	// Delay escalation is independent of the number of actual retries.
	let backoffAttempt = 0;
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
	// Set when the page is hidden  - signals that the next disconnect may be
	// browser-initiated and should reconnect immediately when the tab resumes.
	let hiddenDisconnect = false;
	// Timestamp of the last message received from the server. Used to detect
	// zombie connections  - cases where onclose was suppressed by browser throttling.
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
	let gapRefWall = now();
	let gapRefMono = monotonicNow();
	// Wall stamp of the last activity tick, to detect a throttled (late) timer.
	let lastActivityTickWall = now();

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
	/** @type {ReturnType<typeof setTimer> | null} */
	let livenessTimer = null;
	let livenessDueWall = 0;
	let probeOutstanding = false;
	// lastServerMessage when the outstanding probe went out: any frame after it
	// moves the stamp. Compared for equality, so a clock step cannot fake an answer.
	let messageStampAtProbe = 0;
	let bufferedAtProbe = 0;
	// The page went into the back/forward cache: the socket was closed on
	// pagehide and nothing reconnects until pageshow.
	let pageSuspended = false;
	// Wall deadline of the pending reconnect timer, so a wake can run an
	// overdue retry that a throttled timer would have deferred.
	let reconnectDueWall = 0;

	// Sleep-gap excess accumulated since the last reference stamp; re-stamps.
	function readSuspendGap() {
		const wall = now();
		const mono = monotonicNow();
		const excess = (wall - gapRefWall) - (mono - gapRefMono);
		gapRefWall = wall;
		gapRefMono = mono;
		return excess;
	}

	// - Binary ingress (client->server 0x03) --------------------------------
	//
	// The reverse of the egress wire-id machinery. A consumer (e.g. the smooth
	// command channel) binds a destination via `_bindIngress()`; the manager
	// allocates a client-side per-connection id, announces `id -> destination`
	// to the server (`{type:'ingress-bind'}`) once the server has confirmed it
	// speaks ingress (`{type:'ingress-ok'}`), and - after the server acks the
	// bind (`{type:'ingress-bound'}`) - lets the consumer send `0x03` frames on
	// that id. Until the bind is live (old server, an unknown kind, or a fresh
	// reconnect not yet re-announced) the consumer uses its JSON fallback, so a
	// command is never silently lost. Ids are stable for a binding's life; on
	// each (re)connect the manager resets `supported`/`bound` and re-announces
	// every binding from the same ids (the server reset its map with the fresh
	// connection), mirroring the egress `wireIdMap` reset.
	let ingressSupported = false;
	let ingressNextId = 1;
	/** @type {Map<number, { kind: string, target: any, bound: boolean, seq: number }>} */
	const ingressBindings = new Map();
	// Volatile drop threshold for ingress sends: above it a frame is dropped
	// (recovered by the consumer's own reconciliation) rather than growing the
	// socket buffer unbounded, matching the JSON volatile path.
	const INGRESS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

	function sendIngressAnnounce(id, binding) {
		if (ws?.readyState !== WebSocket.OPEN) return;
		ws.send(JSON.stringify({ type: 'ingress-bind', id, kind: binding.kind, target: binding.target }));
	}

	// Reset ingress negotiation for a fresh socket. Re-announcing happens once
	// the server's `ingress-ok` confirms support on the new connection.
	function resetIngress() {
		ingressSupported = false;
		for (const b of ingressBindings.values()) { b.bound = false; b.seq = 0; }
	}

	// Server confirmed it speaks ingress on this connection: announce every
	// binding now.
	function onIngressOk() {
		ingressSupported = true;
		for (const [id, b] of ingressBindings) sendIngressAnnounce(id, b);
	}

	// Server acked one binding: the consumer may now send 0x03 frames on it.
	function onIngressBound(id) {
		const b = ingressBindings.get(id);
		if (b) b.bound = true;
	}

	/**
	 * Bind an ingress destination for a consumer. Returns a handle whose
	 * `send(schemaVersion, payload)` emits a `0x03` frame when the binding is
	 * live (returns true; a volatile drop under backpressure also returns true),
	 * or returns false when the binding is not live so the caller uses its JSON
	 * fallback. `live()` reports the current state; `dispose()` drops it.
	 * @param {string} kind
	 * @param {any} target
	 */
	function bindIngressDest(kind, target) {
		const id = ingressNextId++;
		/** @type {{ kind: string, target: any, bound: boolean, seq: number }} */
		const binding = { kind, target, bound: false, seq: 0 };
		ingressBindings.set(id, binding);
		if (ingressSupported) sendIngressAnnounce(id, binding);
		return {
			live() {
				return binding.bound && ws?.readyState === WebSocket.OPEN;
			},
			// Re-send the announce if this binding is not yet live. The first
			// announce (on `ingress-ok`) can lose a race against the server's
			// lazy load of the destination's ingress handler; a consumer that
			// reaches a point where the server is known-ready (the smooth channel
			// after a sync reply) calls this to converge the binding to binary.
			// A no-op once bound, or before the server confirmed ingress support.
			reannounce() {
				if (!binding.bound && ingressSupported) sendIngressAnnounce(id, binding);
			},
			/** @param {number} schemaVersion @param {Uint8Array} payload */
			send(schemaVersion, payload) {
				if (!binding.bound || ws?.readyState !== WebSocket.OPEN) return false;
				if ((ws.bufferedAmount ?? 0) > INGRESS_BACKPRESSURE_BYTES) return true;
				binding.seq++;
				ws.send(buildBinaryFrame(schemaVersion, id, binding.seq, payload));
				return true;
			},
			dispose() {
				ingressBindings.delete(id);
			}
		};
	}

	// sessionStorage key for the previous connection's session id. Scoped
	// by ws path so two clients on different endpoints in the same tab do
	// not collide. Read in-place rather than cached so private-mode tabs
	// (where sessionStorage throws) silently fall back to no-resume.
	const sessionStorageKey = 'svelte-adapter-uws.session.' + path;

	function storedSessionId() {
		try {
			return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(sessionStorageKey) : null;
		} catch { return null; }
	}
	function storeSessionId(id) {
		try {
			if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(sessionStorageKey, id);
		} catch {}
	}

	/** @type {Array<string | ArrayBuffer | ArrayBufferView>} */
	const sendQueue = [];
	const MAX_QUEUE_SIZE = 1000;

	/** @type {import('svelte/store').Writable<'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'>} */
	const statusStore = writable('disconnected');

	// Set status to 'open' normally, or 'suspended' if the tab is in the
	// background. Centralised so onopen and the visibility handler stay
	// in sync without duplicating the document.hidden check.
	function setStatusOpen() {
		if (typeof document !== 'undefined' && document.hidden) {
			statusStore.set('suspended');
		} else {
			statusStore.set('open');
		}
	}

	// The latest subscribe-denied response, exposed via the `denials`
	// Readable for consumers that want to show a banner ("Access denied") or
	// a reason-coded retry. The topic plane sets it.
	/** @type {import('svelte/store').Writable<{ topic: string, reason: string, ref: number | string } | null>} */
	const denialsStore = writable(null);
	/** @type {import('svelte/store').Writable<import('./client.js').MessageOverload | null>} */
	const overloadsStore = writable(null);
	/** @type {import('svelte/store').Writable<import('./client.js').ConnectionRevocation | null>} */
	const revokedStore = writable(null);

	// The topic plane (client-topics.js), when this bundle links it: the
	// per-topic stores and subscriptions, recovery, flow control and binary
	// decoding. Without it the connection still opens, reconnects and reports
	// status; data frames simply have nowhere to go. `frames` is the frame
	// state the plane starts from (see createFrameState), and `receiver` is
	// whichever of the two takes inbound frames: the frame state until a plane
	// attaches, the plane from then on. `link` is the narrow view of this
	// connection the plane works through.
	/** @type {null | { attempt: () => void, reset: () => void, open: () => void, clear: () => void, event: (msg: any, json?: boolean) => void, binary: (data: ArrayBuffer) => void, control: (msg: any) => boolean }} */
	let plane = null;
	const frames = frameStateFactory === null ? null : frameStateFactory(debug);
	/** @type {null | { event: (msg: any, json?: boolean) => void, binary: (data: ArrayBuffer) => void, control: (msg: any) => boolean }} */
	let receiver = frames;
	const link = {
		debug,
		socket: () => ws,
		generation: () => connectionGeneration,
		denials: denialsStore,
		frames
	};

	// Cause of the most recent non-open status transition. Set on
	// TERMINAL/THROTTLE/RETRY close codes, on the reconnect cap being
	// hit (EXHAUSTED), and on auth-preflight failures (AUTH). Cleared
	// on the next successful 'open'. `status === 'failed'` plus
	// `failure === null` is the intentional-close state - the user
	// terminated the connection, not the network.
	/** @type {import('svelte/store').Writable<import('./client.js').Failure | null>} */
	const failureStore = writable(null);
	let lastCloseCode = 0;
	let lastCloseReason = '';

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

	/**
	 * Build the HTTP URL for the auth preflight. Mirrors getUrl() but emits
	 * http/https instead of ws/wss so same-origin cookies flow correctly.
	 * Returns null in SSR or when auth is disabled.
	 */
	function getAuthUrl() {
		if (!authPath) return null;
		if (url) {
			try {
				const wsUrl = new URL(url);
				const httpScheme = wsUrl.protocol === 'wss:' ? 'https:' : 'http:';
				return httpScheme + '//' + wsUrl.host + authPath;
			} catch {
				return null;
			}
		}
		if (typeof window === 'undefined') return null;
		return window.location.origin + authPath;
	}

	/**
	 * Run the auth preflight. Returns one of:
	 *  - `'ok'` - request accepted (2xx). Open the socket.
	 *  - `'unauthorized'` - server rejected with 4xx. Terminal: the user is
	 *    not authenticated and retrying won't help without new credentials.
	 *  - `'transient'` - 5xx or network error. Fall back to normal reconnect
	 *    backoff so the preflight retries alongside the socket.
	 *
	 * Deduped: concurrent doConnect() calls share a single in-flight fetch.
	 *
	 * Returns the outcome plus the HTTP status (0 on network error) and a
	 * human-readable reason label, so callers can populate the failure
	 * store without repeating the fetch logic.
	 *
	 * @returns {Promise<{ outcome: 'ok' | 'unauthorized' | 'transient', status: number, reason: string }>}
	 */
	function runAuth() {
		if (!authPath) return Promise.resolve({ outcome: 'ok', status: 0, reason: '' });
		if (authInFlight) return authInFlight;
		const target = getAuthUrl();
		if (!target) return Promise.resolve({ outcome: 'ok', status: 0, reason: '' });

		const abort = typeof AbortController === 'function' ? new AbortController() : null;
		const abortTimer = abort ? setTimer(() => abort.abort(), ATTEMPT_TIMEOUT_MS) : null;
		authAbort = abort;
		authTimer = abortTimer;
		const pending = (async () => {
			try {
				// Bounded like the handshake: an abandoned preflight rejects, and
				// the catch below treats it as a transient failure to retry.
				let resp;
				try {
					resp = await fetch(target, {
						method: 'POST',
						credentials: 'include',
						headers: { 'x-requested-with': 'XMLHttpRequest' },
						signal: abort?.signal
					});
				} finally {
					if (abortTimer !== null) clearTimer(abortTimer);
					if (authTimer === abortTimer) authTimer = null;
				}
				if (debug) console.log('[ws] auth preflight status=%d', resp.status);
				if (resp.ok) return { outcome: 'ok', status: resp.status, reason: '' };
				if (resp.status === 429) {
					// Rate-limited, not refused: many clients behind one address can
					// hit the per-IP budget together, and none of them is unauthorized.
					return {
						outcome: 'throttled',
						status: 429,
						reason: resp.statusText || 'too many requests',
						retryAfterMs: retryAfterMs(resp.headers?.get?.('retry-after'))
					};
				}
				if (resp.status >= 400 && resp.status < 500) {
					return { outcome: 'unauthorized', status: resp.status, reason: resp.statusText || 'unauthorized' };
				}
				return { outcome: 'transient', status: resp.status, reason: resp.statusText || 'service unavailable' };
			} catch (err) {
				if (debug) console.warn('[ws] auth preflight network error:', err);
				return { outcome: 'transient', status: 0, reason: 'network error' };
			}
		})();
		authInFlight = pending;
		const clearAuth = () => {
			if (authInFlight !== pending) return;
			authInFlight = null;
			if (authAbort === abort) authAbort = null;
		};
		pending.then(clearAuth, clearAuth);
		return pending;
	}

	function currentAttempt(generation) {
		return generation === connectionGeneration && !intentionallyClosed && !terminalClosed && !offlineSimulated && !pageSuspended;
	}

	function clearSubscriptionRetries() {
		plane?.clear();
	}

	function cancelAttempt() {
		connectionGeneration++;
		const abort = authAbort;
		authAbort = null;
		authInFlight = null;
		resolveInFlight = null;
		if (authTimer !== null) clearTimer(authTimer);
		authTimer = null;
		if (socketAttemptTimer !== null) clearTimer(socketAttemptTimer);
		socketAttemptTimer = null;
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
	 * Apply a URL resolver failure outcome while guarding against re-entrant close/cancel.
	 * @param {number} generation
	 * @param {any} payload
	 * @param {boolean} [terminal]
	 * @param {number} [floorMs]
	 * @param {number} [refetchDelayMs]
	 */
	function failUrlResolve(generation, payload, terminal, floorMs, refetchDelayMs) {
		reconnectAttemptReserved = false;
		if (terminal) {
			terminalClosed = true;
			permaClosedStore.set(true);
		}
		failureStore.set(payload);
		if (!terminal && !currentAttempt(generation)) return;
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
			(handle) => { authAbort = handle; },
			(urlOrFail, terminal, floorMs, refetchMs) => {
				if (resolveInFlight === token) resolveInFlight = authAbort = null;
				if (!currentAttempt(generation)) return;
				if (typeof urlOrFail === 'string') openSocket(urlOrFail, generation);
				else failUrlResolve(generation, urlOrFail, terminal, floorMs, refetchMs);
			}
		);
	}

	function clearReconnect(refundAttempt = false) {
		if (reconnectTimer !== null) clearTimer(reconnectTimer);
		reconnectTimer = null;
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
		sock.close();
		if (ws === sock && !intentionallyClosed && !terminalClosed && !offlineSimulated && !pageSuspended) {
			statusStore.set('disconnected');
		}
	}

	function doConnect() {
		if (intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended) return;
		if (!hasExplicitTarget && typeof window === 'undefined') return;
		if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
		if (authInFlight || resolveInFlight) return;
		const generation = ++connectionGeneration;
		plane?.attempt();
		if (ws) {
			ws = null;
			if (socketAttemptTimer !== null) clearTimer(socketAttemptTimer);
			socketAttemptTimer = null;
			clearSubscriptionRetries();
			statusStore.set('disconnected');
			if (!currentAttempt(generation)) return;
		}
		statusStore.set('connecting');
		if (!currentAttempt(generation)) return;

		if (authPath) {
			runAuth().then((result) => {
				if (!currentAttempt(generation)) return;
				if (result.outcome !== 'ok') reconnectAttemptReserved = false;
				if (result.outcome === 'unauthorized') {
					// Server rejected the request with a 4xx. The user is not
					// authenticated and retrying won't help until they log in.
					if (debug) console.warn('[ws] auth preflight rejected (4xx), not opening WebSocket');
					terminalClosed = true;
					permaClosedStore.set(true);
					failureStore.set({
						kind: 'auth-preflight',
						class: 'AUTH',
						status: result.status,
						...failureDiagnosticText(result.reason)
					});
					statusStore.set('failed');
					return;
				}
				if (result.outcome === 'throttled') {
					// Back off as for a throttling close, and no sooner than the
					// server asked.
					if (debug) console.warn('[ws] auth preflight rate-limited (429), backing off');
					failureStore.set({
						kind: 'auth-preflight',
						class: 'THROTTLE',
						status: result.status,
						...failureDiagnosticText(result.reason)
					});
					if (!currentAttempt(generation)) return;
					backoffAttempt = Math.max(backoffAttempt, 5);
					statusStore.set('disconnected');
					if (currentAttempt(generation)) scheduleReconnect(undefined, result.retryAfterMs);
					return;
				}
				if (result.outcome === 'transient') {
					// Network error or 5xx. Retry via the normal backoff loop so
					// the preflight automatically re-runs on the next attempt.
					if (debug) console.warn('[ws] auth preflight transient failure, scheduling reconnect');
					failureStore.set({
						kind: 'auth-preflight',
						class: 'AUTH',
						status: result.status,
						...failureDiagnosticText(result.reason)
					});
					if (!currentAttempt(generation)) return;
					statusStore.set('disconnected');
					if (currentAttempt(generation)) scheduleReconnect();
					return;
				}
				if (currentAttempt(generation)) resolveAndOpen(generation);
			});
			return;
		}
		resolveAndOpen(generation);
	}

	/**
	 * @param {string} targetUrl
	 * @param {number} generation
	 */
	function openSocket(targetUrl, generation) {
		try {
			ws = new WebSocket(targetUrl);
		} catch {
			reconnectAttemptReserved = false;
			if (urlResolver) failUrlResolve(generation, urlResolver.fail());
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
		// A handshake the network never answers leaves the socket CONNECTING with
		// no event to act on. Closing it fails the attempt, and its close event
		// takes the ordinary reconnect path.
		const attemptTimer = setTimer(() => {
			if (ws === sock && sock.readyState === WebSocket.CONNECTING) {
				try { disconnectSocket(); } catch { /* already failing */ }
			}
		}, ATTEMPT_TIMEOUT_MS);
		socketAttemptTimer = attemptTimer;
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
		frames?.wireIds.clear();
		plane?.reset();
		// Ingress ids are stable per binding, but the server reset its binding
		// map with this fresh connection - clear support/bound so every binding
		// re-announces once the new connection's `ingress-ok` arrives.
		resetIngress();
		// Liveness is per connection too: probing resumes once this socket's
		// server echoes the token.
		clearLiveness();
		livenessSupported = false;

		ws.onopen = () => {
			clearTimer(attemptTimer);
			if (socketAttemptTimer === attemptTimer) socketAttemptTimer = null;
			if (ws !== sock) return;
			reconnectAttemptReserved = false;
			resetBackoff();
			lastCloseCode = 0;
			lastCloseReason = '';
			// A fresh connection supersedes any pending drain advisory from the old
			// socket - clear it so a stale advisory cannot disperse a future reconnect.
			reconnectAdvisory = null;
			lastServerMessage = now();
			failureStore.set(null);
			if (ws !== sock) return;
			setStatusOpen();
			if (ws !== sock) return;
			if (debug) console.log('[ws] connected');

			// Advertise client capabilities. Server stores these on the
			// connection's userData and uses them to gate opt-in wire features:
			// 'batch' for publishBatched frames, plus any registered binary wire
			// codec capabilities (e.g. 'cursor.protocol:2'). A client always
			// advertises what it can decode; the wire format is the server's
			// call. Old servers ignore the unknown frame type.
			ws?.send(JSON.stringify({ type: 'hello', caps: buildHelloCaps() }));

			// Resubscribe every tracked topic, with recovery for the window
			// the disconnect missed, ahead of anything queued below.
			plane?.open();

			// Flush queued messages. Each entry was already serialized by
			// `serializeForSend` at enqueue time, so strings reach the wire
			// as text frames and ArrayBuffer / ArrayBufferView entries reach
			// the wire as binary frames - no per-flush type branching needed.
			while (sendQueue.length > 0) {
				const msg = sendQueue.shift();
				if (debug) console.log('[ws] flush ->', msg);
				if (msg !== undefined) ws?.send(msg);
			}
		};

		ws.onmessage = (rawEvent) => {
			if (ws !== sock) return;
			lastServerMessage = now();
			try {
				// Inbound binary demux, ahead of the JSON path. A 0x03 frame is
				// a binary topic PAYLOAD: the topic plane resolves its numeric
				// topic-id to a name, decodes it via the registered codec, and
				// feeds the SAME dispatch the JSON path uses so the reactive
				// surface is byte-for-byte identical (zero JSON.parse on this hot path).
				// Any other binary frame (the realtime layer's outbound-only
				// 0x01/0x02, or a malformed frame) is dropped. Binary frames
				// never fall through to JSON.parse.
				if (rawEvent.data instanceof ArrayBuffer) {
					if (rawEvent.data.byteLength > 1048576) {
						if (debug) console.warn('[ws] binary frame too large, dropped:', rawEvent.data.byteLength, 'bytes');
						return;
					}
					receiver?.binary(rawEvent.data);
					return;
				}
				// Reject oversized messages to prevent main-thread blocking. The cap
				// is BYTES in either encoding (PROTOCOL.md section 1.3), and a JS
				// string's length is UTF-16 code units, which understates UTF-8 by
				// up to 3x on non-ASCII text - a ~1M-code-unit CJK payload is ~3 MB.
				// Every code unit encodes to at least one and at most three UTF-8
				// bytes (a surrogate pair: four bytes for its two units), so the
				// unit count bounds the byte count on both sides: over the cap in
				// units is over in bytes (reject without measuring), at or under a
				// third of the cap in units cannot exceed it in bytes (accept
				// without measuring). Only the band between measures exactly, with
				// an allocation-free counting loop. The common small message pays
				// one extra integer compare; the reported figure is real bytes.
				if (typeof rawEvent.data === 'string') {
					const units = rawEvent.data.length;
					if (units > 1048576) {
						if (debug) console.warn('[ws] message too large, dropped:', utf8ByteLength(rawEvent.data), 'bytes');
						return;
					}
					if (units * 3 > 1048576) {
						const bytes = utf8ByteLength(rawEvent.data);
						if (bytes > 1048576) {
							if (debug) console.warn('[ws] message too large, dropped:', bytes, 'bytes');
							return;
						}
					}
				}
				const msg = JSON.parse(rawEvent.data);
				if (msg.topic && msg.event !== undefined) {
					receiver?.event(msg, true);
					return;
				}
				if (msg.type === 'batch' && Array.isArray(msg.events)) {
					// Wire-level batched frame from platform.publishBatched.
					// Demux: drive each contained event through the same
					// per-topic store ladder a single-event frame would
					// take. Order matches the server's submitted order.
					for (let i = 0; i < msg.events.length; i++) {
						const e = msg.events[i];
						if (receiver !== null && e && typeof e.topic === 'string' && e.event !== undefined) {
							receiver.event(e, true);
						}
					}
					return;
				}
				if (msg.type === 'welcome' && typeof msg.sessionId === 'string') {
					storeSessionId(msg.sessionId);
					if (debug) console.log('[ws] welcome sessionId=%s', msg.sessionId);
					return;
				}
				if (msg.type === 'resumed') {
					if (debug) console.log('[ws] resumed');
					return;
				}
				if (receiver?.control(msg)) return;
				if (msg.type === 'ingress-ok') {
					// Server speaks binary ingress. Announce every bound
					// destination now; each is confirmed by an `ingress-bound`.
					// Absorbed here; never reaches the app surface.
					onIngressOk();
					if (debug) console.log(formatDiagnostic({
						source: 'svelte-adapter-uws',
						component: 'client.ingress',
						event: 'client.ingress.available',
						severity: 'debug',
						message: 'The server supports binary ingress.',
						attributes: null
					}));
					return;
				}
				if (msg.type === 'ingress-refused' && typeof msg.id === 'number') {
					const binding = ingressBindings.get(msg.id);
					if (binding) binding.bound = false;
					return;
				}
				if (msg.type === 'ingress-bound' && typeof msg.id === 'number') {
					// Server armed one ingress binding: promote it to binary so
					// the consumer's next send goes as a 0x03 frame. Absorbed here.
					onIngressBound(msg.id);
					if (debug) console.log(formatDiagnostic({
						source: 'svelte-adapter-uws',
						component: 'client.ingress',
						event: 'client.ingress.bound',
						severity: 'debug',
						message: 'The server bound a binary ingress destination.',
						attributes: { id: msg.id }
					}));
					return;
				}
				if (msg.type === 'message-overloaded' && typeof msg.reason === 'string' &&
					(msg.scope === 'connection' || msg.scope === 'global')) {
					const overload = { reason: msg.reason, scope: msg.scope };
					if (Number.isSafeInteger(msg.retryAfterMs) && msg.retryAfterMs > 0) {
						overload.retryAfterMs = msg.retryAfterMs;
					}
					if (debug) console.warn(formatDiagnostic({
						source: 'svelte-adapter-uws',
						component: 'client.message',
						event: 'client.message.overloaded',
						severity: 'warn',
						message: 'The server shed an application message at its established-message admission boundary.',
						attributes: overload
					}));
					overloadsStore.set(overload);
					return;
				}
				if (msg.type === 'error' && typeof msg.code === 'string') {
					// A protocol-level error from the server (currently only
					// CONTROL_FRAME_TOO_LARGE: a control frame this client sent
					// exceeded the server's control-frame ceiling and was rejected
					// rather than acted on). Surface it; it never reaches the app.
					// `size` names the offending frame's byte length - the frame
					// was rejected without parsing, so the size is the only handle
					// a developer has on which frame overflowed.
					console.warn(formatDiagnostic({
						source: 'svelte-adapter-uws',
						component: 'client.protocol',
						event: 'client.protocol.error',
						severity: 'warn',
						message: 'The server rejected a protocol frame.',
						attributes: {
							code: msg.code,
							limit: typeof msg.limit === 'number' ? msg.limit : null,
							size: typeof msg.size === 'number' ? msg.size : null
						}
					}));
					return;
				}
				if (msg.type === 'request' && (typeof msg.ref === 'number' || typeof msg.ref === 'string') && typeof msg.event === 'string') {
					if (!requestHandler) {
						if (debug) console.warn('[ws] request received but no handler installed - dropping (server will time out)');
						return;
					}
					const ref = msg.ref;
					Promise.resolve()
						.then(() => requestHandler(msg.event, msg.data))
						.then((result) => {
							if (ws?.readyState === WebSocket.OPEN) {
								ws.send(JSON.stringify({ type: 'reply', ref, data: result ?? null }));
							}
						})
						.catch((err) => {
							const message = err && err.message ? String(err.message) : String(err);
							if (ws?.readyState === WebSocket.OPEN) {
								ws.send(JSON.stringify({ type: 'reply', ref, error: message }));
							}
						});
					return;
				}
				if (msg.type === 'reconnect') {
					// Server drain advisory: it is about to close this socket (it is
					// draining or restarting) and wants us to reconnect on a jittered
					// schedule so a whole fleet does not stampede the replacement in one
					// backoff window. Each client rolls its own delay in
					// [afterMs, afterMs + windowMs) - the frame advertises the WINDOW, not
					// a pre-rolled offset. We only STASH it here; the dispersed reconnect
					// is armed in onclose when the close actually arrives.
					const windowMs = typeof msg.windowMs === 'number' && msg.windowMs > 0 ? msg.windowMs : 0;
					if (windowMs > 0) {
						const afterMs = typeof msg.afterMs === 'number' && msg.afterMs > 0 ? msg.afterMs : 0;
						// Validity grace: honor the advisory only if the server's close lands
						// within the dispersal window plus this slack, so a stray advisory
						// whose close never comes goes stale instead of deferring a genuine
						// later reconnect.
						const graceMs = 5000;
						reconnectAdvisory = { afterMs, windowMs, deadline: now() + afterMs + windowMs + graceMs };
					}
					return;
				}
				if (msg.type === 'liveness') {
					// The server answers liveness probes. Its first echo (sent right
					// after hello) arms the idle check; later ones are probe answers,
					// already counted by lastServerMessage above.
					if (!livenessSupported) {
						livenessSupported = true;
						livenessIdleMs = LIVENESS_IDLE_MS + randomFloat() * LIVENESS_SPREAD_MS;
						armLiveness(livenessIdleMs);
					}
					return;
				}
			} catch {
				// Not a valid envelope - ignore
			}
		};

		ws.onclose = (event) => {
			clearTimer(attemptTimer);
			if (socketAttemptTimer === attemptTimer) socketAttemptTimer = null;
			// Replacing or pausing a socket already cleared its retry state. A
			// late close must not clear retries belonging to the new socket.
			if (ws !== sock) return;
			reconnectAttemptReserved = false;
			clearSubscriptionRetries();
			clearLiveness();
			ws = null;
			const generation = connectionGeneration;
			if (debug) console.log('[ws] disconnected');
			lastCloseCode = event?.code || 0;
			lastCloseReason = event?.reason || '';
			if (intentionallyClosed) {
				// User-initiated termination is not a failure cause; clear
				// any prior failure so the (status='failed', failure=null)
				// pair encodes "deliberately ended."
				failureStore.set(null);
				statusStore.set('failed');
				return;
			}

			const code = lastCloseCode;
			const reason = lastCloseReason;
			const cls = (refreshOnUnauthorized && code === UNAUTHORIZED_CLOSE_CODE) ? 'RETRY' : classifyCloseCode(event?.code);
			if (cls === 'TERMINAL') {
				// Server has permanently rejected this client  - do not retry.
				// Use ws.end(4401, reason) or ws.end(1008, reason) on the server when
				// credentials are invalid or the connection is forbidden, to stop the
				// retry loop; ws.close() sends no code and reads here as 1006.
				if (debug) console.warn('[ws] connection permanently closed by server (code ' + event?.code + ')');
				terminalClosed = true;
				if (code === REVOCATION_CLOSE_CODE && REVOCATION_TOKEN.test(reason)) {
					const revocation = { code, reason };
					if (debug) console.warn(formatDiagnostic({
						source: 'svelte-adapter-uws',
						component: 'client.connection',
						event: 'client.connection.revoked',
						severity: 'warn',
						message: 'The server revoked this connection; the client does not reconnect.',
						attributes: revocation
					}));
					revokedStore.set(revocation);
				}
				permaClosedStore.set(true);
				failureStore.set({ kind: 'ws-close', class: 'TERMINAL', code, ...failureDiagnosticText(reason) });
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
			if (advisory && now() < advisory.deadline) {
				failureStore.set({ kind: 'ws-close', class: 'DRAIN', code, ...failureDiagnosticText(reason) });
				if (!currentAttempt(generation)) return;
				resetBackoff();
				statusStore.set('disconnected');
				if (currentAttempt(generation)) scheduleReconnect(dispersedReconnectDelay(advisory.afterMs, advisory.windowMs));
				return;
			}

			if (cls === 'THROTTLE') {
				// Jump ahead in the backoff curve to avoid hammering a rate-limited server.
				backoffAttempt = Math.max(backoffAttempt, 5);
				failureStore.set({ kind: 'ws-close', class: 'THROTTLE', code, ...failureDiagnosticText(reason) });
			} else {
				failureStore.set({ kind: 'ws-close', class: 'RETRY', code, ...failureDiagnosticText(reason) });
			}

			if (!currentAttempt(generation)) return;
			statusStore.set('disconnected');
			if (currentAttempt(generation)) scheduleReconnect();
		};

		ws.onerror = () => {
			// onclose fires after this - reconnect is handled there
		};
	}

	/**
	 * @param {number} [overrideDelayMs] a pre-rolled delay that does not advance the backoff
	 * @param {number} [floorMs] the least delay the server asked for (Retry-After)
	 * @param {number} [refetchDelayMs] an explicit bounded delay for a refetch retry
	 */
	function scheduleReconnect(overrideDelayMs, floorMs, refetchDelayMs) {
		if (intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended || reconnectTimer !== null) return;
		if (attempt >= maxReconnectAttempts) {
			terminalClosed = true;
			permaClosedStore.set(true);
			failureStore.set({
				kind: 'ws-close',
				class: 'EXHAUSTED',
				code: lastCloseCode,
				...failureDiagnosticText(lastCloseReason || 'max reconnect attempts exhausted')
			});
			statusStore.set('failed');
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
				: Math.max(nextReconnectDelay(reconnectInterval, maxReconnectInterval, backoffAttempt), floorMs || 0);
			attempt++;
			backoffAttempt++;
			reconnectAttemptReserved = true;
		}
		reconnectDueWall = now() + delay;
		armReconnectTimer(delay);
	}

	/** @param {number} delay */
	function armReconnectTimer(delay) {
		const generation = connectionGeneration;
		reconnectTimer = setTimer(() => {
			if (generation !== connectionGeneration) return;
			reconnectTimer = null;
			doConnect();
		}, delay);
	}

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
		const sock = ws;
		if (sock && sock.readyState === WebSocket.OPEN) {
			if (debug) console.log('[ws] send ->', data);
			const serialized = serializeForSend(data);
			// A caller's toJSON can pause or close the connection while serializing.
			if (ws !== sock || sock.readyState !== WebSocket.OPEN) return false;
			sock.send(serialized);
			return true;
		} else if (debug) {
			console.warn('[ws] send dropped (not connected) - use sendQueued() to queue messages for reconnect:', data, '\n  See: https://svti.me/send-dropped');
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
		if (!ws || ws.readyState !== WebSocket.OPEN) return false;
		ws.send(text);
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
		const serialized = serializeForSend(data);
		if (ws?.readyState === WebSocket.OPEN) {
			if (debug) console.log('[ws] send ->', data);
			ws.send(serialized);
		} else {
			if (sendQueue.length >= MAX_QUEUE_SIZE) {
				console.warn('[ws] queue full (' + MAX_QUEUE_SIZE + '), dropping oldest message\n  See: https://svti.me/client-queue');
				sendQueue.shift();
			}
			if (debug) console.log('[ws] queued ->', data);
			sendQueue.push(serialized);
		}
	}

	/** @type {(() => void) | null} */
	let visibilityHandler = null;
	/** @type {(() => void) | null} */
	let offlineHandler = null;
	/** @type {(() => void) | null} */
	let onlineHandler = null;
	/** @type {(() => void) | null} */
	let pagehideHandler = null;
	/** @type {(() => void) | null} */
	let pageshowHandler = null;
	/** @type {(() => void) | null} */
	let lifecycleResumeHandler = null;

	// Drop the socket and every pending retry while the connection is held
	// (simulated offline, or a page entering the back/forward cache). The old
	// socket's late close finds itself replaced and is ignored.
	/** @param {number} [code] the close code the server sees */
	function holdConnection(code) {
		cancelAttempt();
		clearReconnect(true);
		clearSubscriptionRetries();
		clearLiveness();
		reconnectAdvisory = null;
		const sock = ws;
		ws = null;
		if (!intentionallyClosed && !terminalClosed) {
			statusStore.set('disconnected');
			if (!intentionallyClosed && !terminalClosed) failureStore.set(null);
		}
		try { sock?.close(code); } catch { /* already closing */ }
	}

	// The page left the back/forward cache: reconnect at once, with the resume
	// offsets the hold kept.
	function restorePage() {
		pageSuspended = false;
		if (intentionallyClosed || terminalClosed || offlineSimulated) return;
		if (debug) console.log('[ws] page restored, reconnecting');
		readSuspendGap();
		resetBackoff();
		doConnect();
		rearmAfterWake();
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
		readSuspendGap();
		lastActivityTickWall = now();
		doConnect();
	}

	// Give up on a socket we no longer trust without waiting for its closing
	// handshake: a half-open peer never answers it, and a browser can take a
	// minute to give up on its own. The ordinary close path runs now with the
	// abnormal-closure code a dead peer eventually produces, so the reconnect
	// is classified and scheduled exactly as for a real drop; the browser's
	// own close event later finds the socket replaced and is ignored.
	/** @param {string} reason */
	function abandonSocket(reason) {
		const sock = ws;
		if (!sock) return;
		try { sock.close(); } catch { /* already closing */ }
		if (ws === sock) sock.onclose?.(/** @type {any} */ ({ code: 1006, reason }));
	}

	function clearLiveness() {
		if (livenessTimer !== null) clearTimer(livenessTimer);
		livenessTimer = null;
		probeOutstanding = false;
	}

	/** @param {number} delay */
	function armLiveness(delay) {
		if (livenessTimer !== null) clearTimer(livenessTimer);
		const ms = delay > 0 ? delay : 0;
		livenessDueWall = now() + ms;
		livenessTimer = setTimer(livenessTick, ms);
	}

	function sendProbe() {
		const sock = ws;
		if (!sock || sock.readyState !== WebSocket.OPEN) return;
		probeOutstanding = true;
		messageStampAtProbe = lastServerMessage;
		bufferedAtProbe = sock.bufferedAmount ?? 0;
		probeExtensions = 0;
		sock.send('{"type":"liveness"}');
		armLiveness(LIVENESS_TIMEOUT_MS);
	}

	function livenessTick() {
		livenessTimer = null;
		const late = now() - livenessDueWall > LIVENESS_LATE_MS;
		if (!livenessSupported || ws?.readyState !== WebSocket.OPEN ||
			intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended) {
			probeOutstanding = false;
			return;
		}
		if (probeOutstanding) {
			if (lastServerMessage !== messageStampAtProbe) {
				probeOutstanding = false;
			} else {
				const buffered = ws.bufferedAmount ?? 0;
				if (late) {
					// Our own timers stalled, so the budget never really ran:
					// ask again rather than condemn a socket we did not watch.
					sendProbe();
					return;
				}
				if (buffered > 0 && (buffered < bufferedAtProbe || probeExtensions < LIVENESS_MAX_EXTENSIONS)) {
					// The probe may still sit behind outbound data. A buffer that
					// shrank is draining, which a dead path would not do, so keep
					// waiting; one that did not shrink (the application keeps
					// writing) is only given a bounded number of further budgets.
					if (buffered >= bufferedAtProbe) probeExtensions++;
					bufferedAtProbe = buffered;
					armLiveness(LIVENESS_TIMEOUT_MS);
					return;
				}
				if (debug) console.log('[ws] no answer to a liveness probe in', LIVENESS_TIMEOUT_MS, 'ms, reconnecting');
				probeOutstanding = false;
				abandonSocket('liveness timeout');
				return;
			}
		}
		const silence = now() - lastServerMessage;
		if (silence >= livenessIdleMs) sendProbe();
		else armLiveness(silence > 0 ? livenessIdleMs - silence : livenessIdleMs);
	}

	// The page is running again after time in the background (made visible,
	// restored, unfrozen, back online). Timers scheduled meanwhile may have
	// been throttled far past their due time, so re-arm each one against its
	// real deadline: an overdue reconnect runs now, the activity check restarts
	// on cadence, and an open socket that has been quiet is probed at once
	// instead of on whatever schedule the throttled timer kept.
	function rearmAfterWake() {
		if (intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended) return;
		lastActivityTickWall = now();
		if (activityTimer !== null) {
			clearIntervalTimer(activityTimer);
			activityTimer = setIntervalTimer(activityTick, ACTIVITY_INTERVAL_MS);
		}
		if (reconnectTimer !== null) {
			const remaining = reconnectDueWall - now();
			clearTimer(reconnectTimer);
			reconnectTimer = null;
			if (remaining <= 0) doConnect();
			else armReconnectTimer(remaining);
		}
		if (livenessSupported && ws?.readyState === WebSocket.OPEN) {
			if (probeOutstanding || now() - lastServerMessage >= WAKE_PROBE_SILENCE_MS) sendProbe();
			else armLiveness(livenessIdleMs - (now() - lastServerMessage));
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
		if (singleton === connection) singletonClosed = true;
		intentionallyClosed = true;
		cancelAttempt();
		clearReconnect();
		clearSubscriptionRetries();
		clearLiveness();
		permaClosedStore.set(true);
		if (activityTimer) {
			clearIntervalTimer(activityTimer);
			activityTimer = null;
		}
		if (typeof document !== 'undefined') {
			if (visibilityHandler) { document.removeEventListener('visibilitychange', visibilityHandler); visibilityHandler = null; }
			if (lifecycleResumeHandler) { document.removeEventListener('resume', lifecycleResumeHandler); lifecycleResumeHandler = null; }
		}
		if (typeof window !== 'undefined') {
			if (offlineHandler) { window.removeEventListener('offline', offlineHandler); offlineHandler = null; }
			if (onlineHandler) { window.removeEventListener('online', onlineHandler); onlineHandler = null; }
			if (pagehideHandler) { window.removeEventListener('pagehide', pagehideHandler); pagehideHandler = null; }
			if (pageshowHandler) { window.removeEventListener('pageshow', pageshowHandler); pageshowHandler = null; }
		}
		const sock = ws;
		ws = null;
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

	// Page visibility reconnect: when a tab resumes from background (or the user
	// unlocks their phone), reconnect immediately instead of waiting for the
	// exponential backoff timer. Browsers often close WS connections during hide.
	if (typeof document !== 'undefined') {
		visibilityHandler = () => {
			if (document.hidden) {
				hiddenDisconnect = true;
				// Restart the suspend measurement at hide so only the hidden
				// span - where a device sleep usually happens - counts at
				// resume. The read also surfaces a gap accrued while VISIBLE
				// (lid close on a visible tab, hidden again before the 30s
				// detector tick could read it): act on it here, or the
				// re-stamp would silently swallow it.
				const gapAtHide = readSuspendGap();
				if (intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended) return;
				if (ws?.readyState === WebSocket.OPEN) {
					if (gapAtHide > SUSPEND_GAP_MS && now() - lastServerMessage > 5000) {
						if (debug) console.log('[ws] suspend gap detected at hide, reconnecting');
						attempt = backoffAttempt = 0;
						abandonSocket('suspend gap');
						return;
					}
					// Tab moved to the background. Downgrade to 'suspended' as a
					// UI hint - browsers may close idle backgrounded sockets so
					// live data is best-effort.
					statusStore.set('suspended');
				}
				return;
			}
			// Tab is visible. A page shown again after pagehide is restored
			// here too, should its pageshow never arrive.
			if (pageSuspended) {
				restorePage();
				return;
			}
			if (intentionallyClosed || terminalClosed || offlineSimulated) return;
			if (ws?.readyState === WebSocket.OPEN) {
				if (readSuspendGap() > SUSPEND_GAP_MS && now() - lastServerMessage > 5000) {
					// The device slept through the hide. The socket still reads
					// OPEN, but the server has likely idle-dropped it with the
					// close suppressed - trusting it would freeze live data
					// until the silence detector caught up. Drop it; the close
					// path classifies RETRY and reconnects with a resume. A
					// frame received in the last few seconds proves the socket
					// survived the sleep, so that case is trusted as-is.
					if (debug) console.log('[ws] suspend gap detected on resume, reconnecting');
					hiddenDisconnect = false;
					attempt = backoffAttempt = 0;
					abandonSocket('suspend gap');
					return;
				}
				// Connection survived the hide - clear the 'suspended' overlay.
				statusStore.set('open');
				hiddenDisconnect = false;
				rearmAfterWake();
				return;
			}
			// Connection did not survive (or was never open) - force a reconnect.
			hiddenDisconnect = false;
			resetBackoff();
			clearReconnect();
			doConnect();
			rearmAfterWake();
		};
		document.addEventListener('visibilitychange', visibilityHandler);
		// Page Lifecycle: a frozen background page runs no timers at all, so
		// the moment it is unfrozen is a wake like any other.
		lifecycleResumeHandler = () => rearmAfterWake();
		document.addEventListener('resume', lifecycleResumeHandler);
	}

	// Network connectivity: the browser fires `offline` / `online` on the window
	// when the OS loses or regains a route. A plain `setOffline(true)` (and many
	// real network drops) does NOT close the socket, so without this the client
	// only learns it is offline via the ~150s silence detector - far too slow to
	// arm the offline queue or show an accurate status. Drive the status machine
	// off these events so a drop is reflected at once and recovery is immediate.
	if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
		offlineHandler = () => {
			if (intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended) return;
			if (debug) console.log('[ws] browser reported offline, dropping the socket');
			if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
				// Report the drop now; onclose classifies RETRY and schedules the
				// reconnect. The online handler skips the backoff on recovery.
				disconnectSocket();
			} else if (authInFlight || resolveInFlight) {
				cancelAttempt();
				clearReconnect(true);
				if (!intentionallyClosed && !terminalClosed && !offlineSimulated && !pageSuspended) {
					statusStore.set('disconnected');
					if (!intentionallyClosed && !terminalClosed && !offlineSimulated && !pageSuspended) {
						scheduleReconnect();
					}
				}
			} else {
				// No live socket to close - surface the drop directly.
				statusStore.set('disconnected');
			}
		};
		onlineHandler = () => {
			if (intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended) return;
			// The socket survived the drop (rare): it may still be a dead path
			// the browser has not noticed, so let the liveness probe decide.
			if (ws?.readyState === WebSocket.OPEN) {
				rearmAfterWake();
				return;
			}
			if (debug) console.log('[ws] browser reported online, reconnecting now');
			// Connectivity is back: skip the remaining backoff and reconnect now,
			// mirroring the tab-visible recovery branch.
			resetBackoff();
			clearReconnect();
			doConnect();
		};
		window.addEventListener('offline', offlineHandler);
		window.addEventListener('online', onlineHandler);

		// Back/forward cache: a page that keeps an open socket is not eligible
		// for it in every browser, and one that is cached keeps a socket the
		// server will idle-drop while nothing runs. Close it on pagehide and
		// reconnect - with the resume offsets intact, so the gap is replayed -
		// when the page is shown again. A page that is really unloading never
		// sees the pageshow, and closing it first costs nothing. The close is a
		// normal one (1000): pagehide fires on every navigation, and the server
		// must not count each of them as an abnormal drop.
		pagehideHandler = () => {
			if (intentionallyClosed || terminalClosed || pageSuspended) return;
			if (debug) console.log('[ws] page hidden into the back/forward cache, closing the socket');
			pageSuspended = true;
			holdConnection(1000);
		};
		pageshowHandler = () => {
			if (pageSuspended) restorePage();
		};
		window.addEventListener('pagehide', pagehideHandler);
		window.addEventListener('pageshow', pageshowHandler);
	}

	// Zombie connection detection: check every 30s whether the server has gone
	// completely silent. If so, the connection is likely a zombie (server dropped
	// us but the client's onclose was suppressed by browser throttling  - common
	// on mobile after wake from sleep). Drop it so the normal reconnect path
	// takes over. Against a server that answers liveness probes, the probe
	// traffic keeps a healthy quiet socket far below this threshold.
	function activityTick() {
		if (intentionallyClosed || terminalClosed || offlineSimulated || pageSuspended) return;
		// The suspend check catches sleeps the visibility handler never
		// sees (lid close on a visible tab, OS suspend without a hide):
		// the first tick after wake reads the whole gap in one delta,
		// where the silence check alone would ignore sleeps shorter than
		// the timeout. Read unconditionally so the reference stamps stay
		// fresh even while disconnected.
		const nowMs = now();
		const suspendGap = readSuspendGap();
		const silence = nowMs - lastServerMessage;
		// If THIS tick fired much later than its interval, the browser
		// throttled our timer (backgrounded tab): the "silence" is our own
		// frozen loop, not a dead server. Suppress ONLY the pure-silence
		// close in that case - a real OS sleep still reconnects via the
		// suspend-gap branch (re-measured on the next on-cadence tick).
		const timerThrottled = (nowMs - lastActivityTickWall) > ACTIVITY_INTERVAL_MS * 1.5;
		lastActivityTickWall = nowMs;
		if (ws?.readyState === WebSocket.OPEN
			&& ((silence > SERVER_TIMEOUT_MS && !timerThrottled) || (suspendGap > SUSPEND_GAP_MS && silence > 5000))) {
			if (debug) console.log('[ws] server silent for', silence, 'ms (suspend gap', suspendGap, 'ms), reconnecting');
			abandonSocket('server silent');
		}
	}
	if (typeof window !== 'undefined') {
		activityTimer = setIntervalTimer(activityTick, ACTIVITY_INTERVAL_MS);
	}

	function onRequest(handler) {
		requestHandler = typeof handler === 'function' ? handler : null;
		return () => { if (requestHandler === handler) requestHandler = null; };
	}

	// Re-advertise capabilities on an already-open socket. Called by
	// registerWireCodec when a binary plugin is imported after connect so its
	// capability still reaches the server (the common case - import before
	// connect - is covered by buildHelloCaps() reading the registry at open).
	function resendHello() {
		if (ws && ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify({ type: 'hello', caps: buildHelloCaps() }));
		}
	}

	/**
	 * Attach the topic plane built by `factory`, once. A plane provided while
	 * this connection already exists attaches here on its first use.
	 * @param {(connection: any, link: any) => any} factory
	 */
	function attachPlane(factory) {
		if (plane === null) receiver = plane = factory(connection, link);
		return connection;
	}

	const connection = {
		status: { subscribe: statusStore.subscribe },
		denials: { subscribe: denialsStore.subscribe },
		overloads: { subscribe: overloadsStore.subscribe },
		revoked: { subscribe: revokedStore.subscribe },
		failure: { subscribe: failureStore.subscribe },
		_permaClosed: { subscribe: permaClosedStore.subscribe },
		_hasUrl: hasExplicitTarget,
		_plane: attachPlane,
		_start: doConnect,
		send,
		sendSerialized,
		sendQueued,
		// Bytes the browser has accepted via `ws.send` but not yet flushed
		// to the OS socket buffer. Mirrors the native WebSocket property.
		// Returns 0 when the underlying socket does not exist (pre-connect
		// or post-close). Use this for client-side paced sending: after
		// each chunk, check `conn.bufferedAmount` against a high-water
		// mark and back off until it drops below a low-water mark.
		get bufferedAmount() { return ws?.bufferedAmount ?? 0; },
		onRequest,
		_resendHello: resendHello,
		// Internal: bind a client->server binary ingress destination. A plugin
		// consumer (e.g. the smooth command channel) calls this to negotiate an
		// id-addressed `0x03` ingress binding and gets back a handle that sends
		// binary when the binding is live and reports when it is not (so the
		// consumer can fall back to its JSON path). See `bindIngressDest`.
		_bindIngress: bindIngressDest,
		// Internal: the resolved WebSocket URL this connection dials. A plugin
		// that opens its own dedicated socket (the cursor render worker) must
		// reach the same endpoint the main connection negotiated - including a
		// custom `url` / `path` option - so the derivation is exposed here
		// rather than re-derived from window.location in the plugin.
		_url: getUrl,
		simulateOffline,
		resumeOnline,
		close
	};
	if (topicPlaneFactory !== null) attachPlane(topicPlaneFactory);
	return connection;
}
