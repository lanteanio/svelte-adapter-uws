/**
 * Client-side channel for one smoothed entity topic: prediction for the
 * local entity, render-in-the-past interpolation for remote entities, and
 * the wire glue between them.
 *
 * A channel composes the pure cores - the predictor (./predict.js), the
 * smoother/clock (./interpolate.js, ./clock.js), and the binary codec
 * (./codec.js) - over the singleton connection, with the TRANSPORT injected:
 * the caller supplies `sendCommand(batch)` (a lossy fire-and-forget send;
 * command loss is recovered by reconciliation, never retransmission) and
 * `sync()` (an awaited request returning the authoritative catalog, the
 * caller's own entity key, its ack watermark, and a server time stamp).
 * Injection keeps this module free of any framework above the adapter, and
 * makes the channel drivable by a deterministic harness with a scripted
 * transport.
 *
 * Lifecycle and recovery:
 *
 *   - On every connection 'open' (first connect and every reconnect) the
 *     channel resyncs: the sync round trip seeds the clock estimator with an
 *     upper bound, rebases the predictor on the server's state and ack
 *     watermark, and rebuilds the remote rings from the catalog at the
 *     reply's server time. Un-acked commands from the old connection are
 *     dropped, never blind-replayed onto a basis the server no longer
 *     shares.
 *   - Every acknowledgement is a clock sample: the predictor remembers when
 *     the acked command was sent, so `ack.t` plus that send time is a full
 *     round-trip bound - the steady-state source that keeps the estimate
 *     honest on the main connection.
 *   - When the un-acked window overflows (the server stopped
 *     acknowledging), prediction is killed and the channel resyncs once per
 *     episode; the overflow state is surfaced through `onOverflow` so the
 *     app's health surface can reflect it.
 *
 * The frame loop runs only while a frame consumer is attached and goes
 * near-free when idle: the gate stays closed unless something is dirty, a
 * ring still holds un-played motion, or a correction is still decaying.
 *
 * Frames sent to `onFrame` carry fresh objects (the reactive layer above
 * needs new identities to notice changes); the channel's own bookkeeping is
 * allocation-free per frame apart from that view.
 *
 * @module svelte-adapter-uws/plugins/smooth/client
 */

import { containSubscriber } from '../../client-store.js';
import { reportStoreFailure } from '../../client-diagnostic.js';
import { on, status, registerWireCodec, bindIngress } from '../../client.js';
import { followStore } from '../../client-connection.js';
import { withTopics } from '../../client-topics.js';
import { subscribeClockSync } from '../../client-clock-sync.js';
import { monotonicNow, now, setTimer, clearTimer, nextReconnectDelay } from '../../client-runtime.js';
import { createPredictor } from './predict.js';
import { nameFields, readGlide } from './glide.js';
import { createSmoother, SAMPLE_EMPTY } from './interpolate.js';
import { CompactValueLimitError } from '../../runtime/wire-value.js';
import {
	SMOOTH_CAPABILITY,
	SMOOTH_TOPIC_PREFIX,
	SmoothDecodeDict,
	decodeSmooth,
	SMOOTH_COMMAND_CAPABILITY,
	SMOOTH_COMMAND_SCHEMA_VERSION,
	encodeSmoothCommandBatch,
	SMOOTH_COMMAND_V2_CAP,
	SMOOTH_COMMAND_V2_SCHEMA_VERSION,
	CMD_OP_BATCH,
	CMD_OP_CENTER,
	CMD_OP_CENTER_CLEAR,
	CMD_OP_ACTION,
	CMD_FLAG_ABSOLUTE,
	createCommandV2EncoderState,
	resetCommandV2State,
	prepareCommandBatchV2,
	encodeSmoothCenterV2,
	encodeSmoothCenterClearV2,
	encodeSmoothActionV2
} from './codec.js';
import {
	CELL_CAPABILITY,
	CELL_TOPIC_PREFIX,
	decodeCell,
	unwrapT16
} from './cell-decode.js';

import { readPluginOptions, assertTimerCeiling } from '../_shared/options.js';

const OPTION_KEYS = /* @__PURE__ */ new Set([
	'apply', 'initial', 'transport', 'computeError', 'errorThreshold', 'smoothTimeMs', 'windowCap', 'windowMaxAgeMs', 'interpolationMs', 'extrapolateMs', 'snapGapMs', 'snapSpeedPerSec', 'glide', 'stallMs', 'resumeEaseMs', 'cmdRate', 'wire', 'mode', 'decodeBinary', 'resolveEntityKey'
]);
const NULL_STATE_KEYS = /* @__PURE__ */ new Set(['initial']);
const WIRE_OPTION_KEYS = /* @__PURE__ */ new Set(['state', 'command']);
const BUNDLER_OPTION_KEYS = /* @__PURE__ */ new Set(['maxBatch', 'flushIntervalMs', 'redundantCommands', 'send', 'absolute']);
const BUNDLER_MAX_BATCH = 4096;
const BUNDLER_MAX_REDUNDANT = 16;

// Re-export smooth command v2 constants for callers binding
// v2 channels without reaching into internal codec modules.
export {
	SMOOTH_COMMAND_V2_CAP,
	SMOOTH_COMMAND_V2_SCHEMA_VERSION,
	CMD_OP_BATCH,
	CMD_OP_CENTER,
	CMD_OP_CENTER_CLEAR,
	CMD_OP_ACTION,
	CMD_FLAG_ABSOLUTE
} from './codec.js';
export { unwrapT16 } from './cell-decode.js';

// The deterministic generator the predictor seeds per command, re-exported so
// an app can draw the same reproducible randomness outside `apply` (world
// generation, spawns, tests) without reaching into the plugin internals. Pure
// and side-effect-free; for the RNG alone, prefer the lighter
// `svelte-adapter-uws/plugins/smooth/random` subpath, which pulls in no client.
export { createSharedRandom } from './random.js';

// Per-entity freshness tag on each remote frame state: a Symbol key, so it never
// collides with an app field, is invisible to JSON/`for...in`, and survives an
// object spread. Read `state[SMOOTH_FRESHNESS]` to tell a live remote position
// (`'live'`, also for an entity at rest) from a dead-reckoned one (`'coasting'`)
// or one that went quiet while it was moving (`'stale'`, the render-visible half
// of a frame stall). `Symbol.for` so a duplicated module
// instance (a bundler resolving the dep twice) still agrees on the one key.
export const SMOOTH_FRESHNESS = /* @__PURE__ */ Symbol.for('svelte-adapter-uws.smooth.freshness');
// Indexed by the numeric FRESH_* the smoother writes into the sample scratch.
const FRESHNESS_LABEL = ['live', 'coasting', 'stale'];

// Refusals that a repetition on the same connection cannot change.
const FINAL_REFUSALS = ['FORBIDDEN', 'UNAUTHENTICATED', 'OUTDATED'];
// Codes of a sync that got no answer, which is no refusal.
const UNANSWERED = ['TIMEOUT', 'DISCONNECTED', 'CONNECTION_CLOSED'];

// Commit connection-wide dictionary changes before calling application code.
// A late frame for a detached channel or a failed application decoder must
// not corrupt the next topic's key or timestamp baseline.
class BinaryState {
	constructor(bytes) { this.bytes = bytes; }
}

const binaryOptions = { decodeBinary: (bytes) => new BinaryState(bytes) };

// Opt this connection into binary smooth frames: registered at
// module load so the first `hello` already carries the capabilities (a
// lazily-added capability would not reach a server whose codec state had
// already attached - the attach-once contract). Fully transparent: the decoder
// yields the identical { event, data } envelopes the JSON path produces.
registerWireCodec(SMOOTH_TOPIC_PREFIX, {
	capability: SMOOTH_CAPABILITY,
	state: { onAttach: () => new SmoothDecodeDict() },
	decode(payload, state, schemaVersion) {
		return decodeSmooth(payload, state, schemaVersion, binaryOptions);
	}
});

// Spatial cell-topic interest (cells mode). A cells-mode topic delivers remote
// entities on many dynamic `__smoothcell:<name>#<cx>,<cy>` topics the server
// subscribes this socket to; a SINK codec receives every such frame (with its
// resolved topic) through one registration, so a channel never taps a cell topic
// itself. The sink parses the topic's `<name>` and routes the decoded frame to the
// channel registered for it, tagged with the cell key so a stale cross-cell remove
// resolves correctly. Registered at module load so `hello` advertises both
// capabilities (the attach-once contract). Stateless (no per-connection dict).
/** @type {Map<string, { ingest: (decoded: { event: string, data: any, t?: number }, cellKey: string) => void, resolveEntityKey: ((id: number) => string | null | undefined) | null, getRefEpochMs: () => number }>} */
const _cellChannels = new Map();

/**
 * Parse a cell topic `<CELL_TOPIC_PREFIX><name>#<cellKey>`, splitting on the
 * last `'#'` so a topic name containing `'#'` still resolves. Returns `null`
 * for a malformed topic.
 * @param {string} topic
 * @returns {{ name: string, cellKey: string } | null}
 */
function parseCellTopic(topic) {
	if (typeof topic !== 'string' || !topic.startsWith(CELL_TOPIC_PREFIX)) return null;
	const rest = topic.slice(CELL_TOPIC_PREFIX.length);
	const hash = rest.lastIndexOf('#');
	if (hash < 0) return null;
	return { name: rest.slice(0, hash), cellKey: rest.slice(hash + 1) };
}

// Cell topics are server-managed. One tap covers the JSON-only path and
// individual codec declines for every active channel. Binary sinks already
// consume their frames before the event store, so they cannot double-deliver.
/** @type {(() => void) | null} */
let stopCellEvents = null;

/** @param {any} frame */
function receiveCellEvent(frame) {
	if (!frame || typeof frame.topic !== 'string' || !frame.topic.startsWith(CELL_TOPIC_PREFIX)) return;
	const cell = parseCellTopic(frame.topic);
	if (!cell || !cell.cellKey) return;
	const channel = _cellChannels.get(cell.name);
	if (!channel) return;
	const { event, data } = frame;
	if (data == null) return;
	/** @param {any} item @param {boolean} remove */
	function normalize(item, remove) {
		// JSON always carries the key when the producer knows one.
		let key = typeof item === 'object' ? item?.key : item;
		if (typeof key !== 'string') {
			const entityId = item?.entityId;
			const id = Number.isSafeInteger(entityId) && entityId >= 0 ? entityId : key;
			if (!Number.isSafeInteger(id) || id < 0) return null;
			let resolved;
			try { resolved = channel?.resolveEntityKey?.(id); }
			catch { return null; }
			key = typeof resolved === 'string' ? resolved : String(id);
		}
		if (remove || item?.remove === true || item?.event === 'remove') return { event: 'remove', key };
		if (item?.data === undefined) return null;
		return { event: 'update', key, data: item.data };
	}
	const t = data.t ?? frame.t;
	if (event === 'event') {
		channel.ingest({ event: 'event', data }, cell.cellKey);
		return;
	}
	if (event === 'update' || event === 'remove') {
		const item = normalize(data, event === 'remove');
		if (item) channel.ingest({ event: item.event, data: item, t }, cell.cellKey);
		return;
	}
	if (event !== 'cell-batch' && event !== 'update-batch' && event !== 'batch') return;
	const unified = Array.isArray(data.entries);
	const updates = unified ? data.entries : Array.isArray(data.updates) ? data.updates : [];
	const removes = !unified && Array.isArray(data.removes) ? data.removes : [];
	const count = updates.length + removes.length;
	// The compact count limit only applies to binary frames. Larger
	// groups reach this path as complete JSON arrays.
	if (!count) return;
	// Resolve every id before applying the first entry. A missing mapping
	// can request a resync and abort the frame through resolveEntityKey.
	const entries = new Array(count);
	for (let i = 0; i < count; i++) {
		const remove = i >= updates.length;
		const item = normalize(remove ? removes[i - updates.length] : updates[i], remove);
		if (!item) return;
		entries[i] = item;
	}
	channel.ingest({ event: 'cell-batch', data: { entries }, t }, cell.cellKey);
}

function listenForCellEvents() {
	return followStore(connection => ({
		subscribe(receive) {
			let live = false;
			const stop = withTopics(connection).events.subscribe(event => {
				// Skip the synchronous replay of the previous catalog's last event.
				if (live) receive(event);
			});
			live = true;
			return stop;
		}
	})).subscribe(receiveCellEvent);
}

registerWireCodec(CELL_TOPIC_PREFIX, {
	capability: CELL_CAPABILITY,
	sink: true,
	parseTopic: parseCellTopic,
	decode(payload, _state, schemaVersion, _seq, topic, parsedCell) {
		const cell = parsedCell !== undefined ? parsedCell : parseCellTopic(topic);
		if (!cell) return;
		const entry = _cellChannels.get(cell.name);
		if (!entry) return;
		const decodeOpts = { decodeBinary: binaryOptions.decodeBinary, resolveEntityKey: entry.resolveEntityKey, refEpochMs: entry.getRefEpochMs() };
		const decoded = decodeCell(payload, schemaVersion, decodeOpts);
		if (decoded) entry.ingest(decoded, cell.cellKey);
	}
});

// Resolve `requestAnimationFrame` at call time so a polyfill installed after
// this module imports (or a test harness substitution) is honored.
function scheduleFrame(cb) {
	if (typeof requestAnimationFrame !== 'undefined') return requestAnimationFrame(cb);
	return setTimer(cb, 16);
}

function cancelFrame(handle) {
	if (handle == null) return;
	if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(handle);
	else clearTimer(handle);
}

function smoothError(msg) {
	return new Error('smooth: ' + msg);
}

/**
 * Validate one numeric knob: undefined adopts the default, anything else
 * must be a finite number within the stated bound.
 * @param {any} v @param {string} label @param {number} min
 */
function checkKnob(v, label, min) {
	if (v === undefined) return;
	if (!(typeof v === 'number' && Number.isFinite(v) && v >= min)) {
		throw smoothError(label + ' must be a number >= ' + min);
	}
}

/**
 * Validate one wire codec pair: null or undefined means "off" (null), anything else
 * must carry pack and unpack functions.
 * @param {any} pair @param {string} label
 */
function checkWirePair(pair, label) {
	if (pair == null) return null;
	if (typeof pair !== 'object' || typeof pair.pack !== 'function' || typeof pair.unpack !== 'function') {
		throw smoothError(label + ' must be { pack(value), unpack(packed) }');
	}
	return pair;
}

function checkIntRange(v, label, min, max) {
	if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
		throw smoothError(label + ' must be an integer between ' + min + ' and ' + max);
	}
	return v;
}

/**
 * Create the channel for one smoothed topic.
 *
 * The wire topic is announced by the first sync reply (the topic resolves
 * server-side), so the inbound tap binds on the first successful sync;
 * commands are path-routed and flow regardless.
 *
 * @param {{
 *   apply: (state: any, command: any, ctx: { firstTime: boolean, rng: any, key: string | null }) => any,
 *   initial: any,
 *   transport: {
 *     sendCommand: (batch: Array<{ id: number, cmd: any }>) => void,
 *     sync: () => Promise<{ topic?: string, t?: number, you?: string, ack?: number, states?: Array<{ key: string, state: any }> } | null | undefined>
 *   },
 *   computeError?: (before: any, after: any) => number,
 *   errorThreshold?: number,
 *   smoothTimeMs?: number,
 *   windowCap?: number,
 *   windowMaxAgeMs?: number,
 *   interpolationMs?: 'auto' | number,
 *   extrapolateMs?: number,
 *   snapGapMs?: number,
 *   snapSpeedPerSec?: 'auto' | number,
 *   glide?: Record<string, 'linear' | 'radians' | 'degrees'>,
 *   stallMs?: number,
 *   resumeEaseMs?: number,
 *   cmdRate?: number,
 *   wire?: {
 *     state?: { pack: (state: any) => any, unpack: (packed: any) => any },
 *     command?: { pack: (cmd: any) => any, unpack: (packed: any) => any }
 *   },
 *   mode?: 'push' | 'pull'
 * }} options
 *
 * `wire` declares the topic's wire views - app-owned codec pairs applied at
 * the wire boundary and nowhere else. `wire.state` packs every state the
 * server sends (updates, acknowledgements, the sync roster) into a compact
 * JSON-serializable form and unpacks it back before the predictor and the
 * interpolation consume it; `wire.command` packs each outgoing command (and
 * shot) and the server unpacks it before applying. The prediction always
 * replays the ORIGINAL command objects - packing touches only the transmit
 * copy. Both pairs must be the same functions the server topic declares
 * (share the module, like `apply`); with neither, the wire is byte-identical
 * to before. A state frame whose unpack throws is dropped as malformed; a
 * command whose pack throws surfaces the error at the `command()` call.
 */
export function createSmoothChannel(options) {
	if (options === null || typeof options !== 'object') {
		throw smoothError('an options object with apply and initial is required');
	}

	options = readPluginOptions(options ?? {}, {
		factory: 'createSmoothChannel', types: 'SmoothChannelOptions in svelte-adapter-uws/plugins/smooth/client', known: OPTION_KEYS, nested: { wire: WIRE_OPTION_KEYS }, preserveNull: NULL_STATE_KEYS
	});
	if (typeof options.apply !== 'function') {
		throw smoothError('apply must be the shared (state, command, ctx) => state function');
	}
	if (options.initial === undefined) {
		throw smoothError('initial state is required');
	}
	const transport = options.transport;
	if (!transport || typeof transport.sendCommand !== 'function' || typeof transport.sync !== 'function') {
		throw smoothError('transport with sendCommand and sync is required');
	}
	if (options.computeError !== undefined && typeof options.computeError !== 'function') {
		throw smoothError('computeError must be a function (before, after) => number');
	}
	checkKnob(options.errorThreshold, 'errorThreshold', 0);
	checkKnob(options.smoothTimeMs, 'smoothTimeMs', 0);
	checkKnob(options.windowCap, 'windowCap', 1);
	checkKnob(options.windowMaxAgeMs, 'windowMaxAgeMs', 1);
	if (options.interpolationMs !== 'auto') checkKnob(options.interpolationMs, 'interpolationMs', 0);
	checkKnob(options.extrapolateMs, 'extrapolateMs', 0);
	checkKnob(options.snapGapMs, 'snapGapMs', 1);
	if (options.snapSpeedPerSec !== 'auto') checkKnob(options.snapSpeedPerSec, 'snapSpeedPerSec', 0);
	checkKnob(options.stallMs, 'stallMs', 1);
	checkKnob(options.resumeEaseMs, 'resumeEaseMs', 0);
	checkKnob(options.cmdRate, 'cmdRate', 0);
	const glide = readGlide(options.glide, smoothError);
	const names = glide === null ? null : glide.names;
	const cmdRate = options.cmdRate === undefined ? 60 : options.cmdRate;
	const minFlushMs = cmdRate > 0 ? 1000 / cmdRate : 0;
	assertTimerCeiling('smooth: command flush interval (1000 / cmdRate)', minFlushMs);
	let wireState = null;
	let wireCommand = null;
	if (options.wire !== undefined) {
		if (options.wire === null || typeof options.wire !== 'object') {
			throw smoothError('wire must be an object with optional state and command codec pairs');
		}
		wireState = checkWirePair(options.wire.state, 'wire.state');
		wireCommand = checkWirePair(options.wire.command, 'wire.command');
	}
	if (options.mode !== undefined && options.mode !== 'push' && options.mode !== 'pull') {
		throw smoothError("mode must be 'push' or 'pull'");
	}
	if (options.decodeBinary !== undefined && typeof options.decodeBinary !== 'function') {
		throw smoothError('decodeBinary must be a function');
	}
	if (options.resolveEntityKey !== undefined && typeof options.resolveEntityKey !== 'function') {
		throw smoothError('resolveEntityKey must be a function');
	}
	const decodeBinary = options.decodeBinary ?? null;
	const resolveEntityKey = options.resolveEntityKey ?? null;
	const pullMode = options.mode === 'pull';

	// Binary ingress: when the transport declares an ingress target (the RPC
	// command path + its room args), bind it so a flush can transmit the batch
	// as a `0x03` frame - removing the per-flush JSON.parse the volatile-RPC
	// envelope costs on the server - instead of the JSON `transport.sendCommand`.
	// The binding negotiates lazily; until it is live (old server, unknown kind,
	// or a fresh reconnect not yet re-announced) `flush` uses the JSON fallback,
	// so commands are always delivered and never silently lost.
	const ingressTarget = transport.ingress && typeof transport.ingress === 'object' ? transport.ingress : null;
	const ingressHandle = ingressTarget !== null ? bindIngress(SMOOTH_COMMAND_CAPABILITY, ingressTarget) : null;

	// Frame-arrival stall: a remote blackout (frames stopped while the socket
	// stayed up) is invisible today until the entities silently coast to rest.
	// Past `stallMs` with no inbound authority frame - when a remote entity was
	// still moving - the channel reports `stalled`, the health signal for that gap.
	const stallMs = options.stallMs === undefined ? 1000 : options.stallMs;
	// Resume ease: how long the remote entities take to slide from where they
	// were last drawn to the new basis after a short-gap reconnect / resync.
	// 0 = snap (the previous behavior). A resume after a blackout longer than
	// `snapGapMs` always snaps regardless (easing across a blackout would smear).
	const resumeEaseMs = options.resumeEaseMs === undefined ? 150 : options.resumeEaseMs;
	// Hoisted so the resync ease-vs-snap decision shares the one threshold the
	// smoother uses for a straddle discontinuity.
	const snapGapMs = options.snapGapMs === undefined ? 500 : options.snapGapMs;

	// The caller's own entity key, learned from the sync reply. Read live by
	// the predictor's `self` accessor, so `ctx.key` starts reporting it on the
	// first application after the reply lands.
	let selfKey = null;

	const predictor = createPredictor({
		apply: options.apply,
		initial: options.initial,
		self: () => selfKey,
		computeError: options.computeError,
		errorThreshold: options.errorThreshold,
		smoothTimeMs: options.smoothTimeMs,
		windowCap: options.windowCap,
		windowMaxAgeMs: options.windowMaxAgeMs,
		// Shared discontinuity threshold: a reconcile after an ack gap wider
		// than this snaps (blackout/background resume) instead of smearing,
		// the local mirror of the remote interpolation snap.
		snapGapMs: options.snapGapMs,
		snapSpeedPerSec: options.snapSpeedPerSec,
		glide
	});
	const smoother = createSmoother({
		delayMs: options.interpolationMs === undefined ? 'auto' : options.interpolationMs,
		extrapolateMs: options.extrapolateMs === undefined ? 250 : options.extrapolateMs,
		snapGapMs: options.snapGapMs === undefined ? 500 : options.snapGapMs,
		// Teleport handling. 'auto' reads a jump off the entity's own
		// neighbouring samples, which needs no knowledge of the topic's units
		// and is why it can be the default; a number adds an absolute world-
		// units-per-second ceiling; 0 turns both off.
		snapSpeedPerSec: options.snapSpeedPerSec === undefined ? 'auto' : options.snapSpeedPerSec,
		// A server that passes the changes of a room on one by one stamps each
		// frame when it is written, a millisecond or two apart.
		sameTickMs: 2,
		glide
	});
	const peekServerNow = (mono = monotonicNow()) => smoother.clock.estServerNow(mono, true);
	let lastNow = -Infinity; // the last estimate the public now() returned

	/** Latest merged remote states (positions interpolate, other fields are
	 * latest-value). The local entity never lives here. */
	const merged = new Map();
	// Cells mode (interest.cells): remote entities arrive on cell topics via the
	// module sink, not the base wire tap. `cellOf` tracks each remote entity's
	// current cell so a transition's stale remove-to-old-cell only drops an entity
	// still in that cell. `smoothName` is the sink registry key (the sync reply's
	// topic name), set when the topic runs cells mode.
	const cellOf = new Map();
	let smoothName = null;
	let destroyed = false;
	let revision = 0;
	let renderedRevision = -1;
	let observedRevision = -1;
	let localMoving = false;
	let wasOverflowed = false;
	/** The resolved wire topic, learned from the first sync reply. */
	let wireTopic = null;
	/** @type {(() => void) | null} */
	let tapUnsub = null;
	// The inbound tap's subscribe synchronously replays the topic store's
	// current value; a discrete event that landed before the tap bound would
	// otherwise fire stale on bind, so server-event delivery is gated until the
	// tap is live (continuous update/ack/remove frames tolerate the replay).
	let tapLive = false;

	/** @type {Array<{ id: number, cmd: any }>} */
	let outQueue = [];
	let lastFlushMono = -Infinity;

	/** @type {((local: any, remote: Map<string, any>) => void) | null} */
	let frameCb = null;
	/** @type {((overflowed: boolean) => void) | null} */
	let overflowCb = null;
	/** @type {((event: { type: string, key: string, data: any, id: number, origin: 'local' | 'server' }) => void) | null} */
	let eventCb = null;
	/** @type {((stalled: boolean) => void) | null} */
	let stallCb = null;
	/** @type {((refused: { code: string, message: string } | null) => void) | null} */
	let refusedCb = null;
	/** @type {{ code: string, message: string } | null} */
	let refused = null;
	// Frame-arrival stall: the monotonic time of the last inbound authority
	// position frame (update/remove/catalog), -1 before the first. The loop
	// compares against it to raise `stalled` when the remote world goes quiet
	// while an entity is still moving, judged once per quiet spell.
	let lastFrameAt = -1;
	let judgedFrameAt = -1;
	let quietMidMotion = false;
	let stalled = false;
	// The previous connection status, so an 'open' that followed 'suspended' (the
	// socket survived a background pause) takes the light resume path instead of a
	// full clear+refetch. Null before the first status delivery.
	let prevStatus = null;
	let raf = null;

	// `g` holds the drawn values of the fields that `glide` names.
	const localPoint = { x: 0, y: 0, g: names && new Float64Array(names.length) };
	const samplePoint = { x: 0, y: 0, fresh: 0, g: names && new Float64Array(names.length) };
	/** The same values by name, one object for the visitor and one for the local entity. */
	const remoteFields = names && nameFields(names, null, null, {});
	const frameLocal = { state: options.initial, x: NaN, y: NaN, positional: false, glide: names === null ? undefined : nameFields(names, null, null, {}) };
	const frameView = { local: frameLocal, changed: false, renderTime: 0, remoteCount: 0 };
	let activeRenderTime = 0;
	let hasSampled = false;
	let stepping = false;
	/** @type {((key: string, x: number, y: number, state: any, freshness: 'live' | 'coasting' | 'stale' | undefined) => void) | null} */
	let activeVisitor = null;
	/** The visitor of the caller while `visitWithFields` stands in for it. @type {any} */
	let fieldVisitor = null;

	function clearFrameView() {
		frameLocal.state = null;
		frameLocal.x = NaN;
		frameLocal.y = NaN;
		frameLocal.positional = false;
		if (names !== null) nameFields(names, null, null, frameLocal.glide);
		frameView.changed = false;
		frameView.renderTime = 0;
		frameView.remoteCount = 0;
		return frameView;
	}

	function visitRemoteEntry(state, key) {
		if (state !== null && typeof state === 'object' && typeof state.x === 'number') {
			const s = frameCb === null
				? smoother.sampleInto(key, activeRenderTime, samplePoint)
				: smoother.lastRenderedInto(key, samplePoint);
			if (s === SAMPLE_EMPTY) {
				activeVisitor(key, state.x, typeof state.y === 'number' ? state.y : NaN, state, undefined);
			} else {
				activeVisitor(key, samplePoint.x, samplePoint.y, state, FRESHNESS_LABEL[samplePoint.fresh]);
			}
		} else {
			activeVisitor(key, NaN, NaN, state, undefined);
		}
	}

	/** Put the drawn fields behind the arguments of the visitor. */
	function visitWithFields(key, x, y, state, freshness) {
		nameFields(names, freshness === undefined ? null : samplePoint.g, state, remoteFields);
		fieldVisitor(key, x, y, state, freshness, remoteFields);
	}

	function runRemoteVisitor(visitor) {
		const prev = activeVisitor;
		const prevWithFields = fieldVisitor;
		if (names !== null) {
			fieldVisitor = visitor;
			visitor = visitWithFields;
		}
		activeVisitor = visitor;
		try {
			merged.forEach(visitRemoteEntry);
		} finally {
			activeVisitor = prev;
			fieldVisitor = prevWithFields;
		}
	}

	/** Put the drawn values into a copy of a state. One that cannot glide stays. */
	function drawFields(copy, drawn) {
		for (let j = 0; j < names.length; j++) {
			if (drawn[j] === drawn[j]) copy[names[j]] = drawn[j];
		}
	}

	const UNPACK_FAILED = {};
	function unpackState(s) {
		if (!(s instanceof BinaryState) && wireState === null) return s;
		try {
			if (s instanceof BinaryState) {
				if (!decodeBinary) return UNPACK_FAILED;
				s = decodeBinary(s.bytes);
			}
			if (wireState !== null) s = wireState.unpack(s);
			return s;
		} catch {
			return UNPACK_FAILED; // malformed packed state: drop the frame
		}
	}

	// One authority update (a single frame, or one entry of a batched frame).
	// `ev` is the per-entity envelope the smoother ingests; `d` its data.
	function ingestUpdate(ev, d, recvMono) {
		if (d === null || typeof d !== 'object' || typeof d.key !== 'string') return;
		const s = unpackState(d.data);
		if (s === UNPACK_FAILED) return;
		// An own-key update never enters the remote set (no ghost twin).
		// While commands are in flight the acknowledgement is the
		// reconciliation carrier and the frame is dropped; with nothing
		// pending it is adopted as authoritative continuation - the
		// server moves command-less entities (onMissing) and those
		// updates are the owner's only feedback.
		if (selfKey !== null && d.key === selfKey) {
			if (predictor.rebase(s)) revision++;
			return;
		}
		// A remote authority frame arrived: the world is live. Stamp it for the
		// stall detector (own-key updates above are the local-avatar path and do
		// not count - a stall is about the REMOTE world going quiet).
		lastFrameAt = recvMono;
		merged.set(d.key, s);
		// The smoother reads the envelope's data.data; hand it the unpacked
		// state (a fresh envelope only when a codec is on - the raw path
		// stays allocation-identical).
		smoother.ingest(s === d.data ? ev : { event: 'update', data: { key: d.key, data: s }, t: ev.t }, recvMono);
		revision++;
	}

	function ingest(ev) {
		if (ev === null || typeof ev !== 'object') return;
		const recvMono = monotonicNow();
		if (ev.event === 'ack') {
			const d = ev.data;
			if (d === null || typeof d !== 'object' || typeof d.id !== 'number') return;
			const ackState = unpackState(d.state);
			if (ackState === UNPACK_FAILED) return;
			let res;
			try { res = predictor.ack(d.id, ackState, recvMono); }
			catch {
				reportStoreFailure();
				predictor.sync(ackState, d.id);
				revision++;
				resync();
				return;
			}
			if (res !== null) {
				if (typeof d.t === 'number' && Number.isFinite(d.t)) {
					if (typeof res.sentMono === 'number') smoother.clock.seed(d.t, res.sentMono, recvMono);
					else smoother.clock.sample(d.t, recvMono);
					smoother.noteServerStamp(d.t);
				}
				if (wasOverflowed && !predictor.overflowed) notifyOverflow(false);
				revision++;
			}
			return;
		}
		if (ev.event === 'update') {
			ingestUpdate(ev, ev.data, recvMono);
			return;
		}
		if (ev.event === 'update-batch') {
			// One tick's updates in one frame (the batched wire form): split into
			// the per-entity path, every entry sharing the frame's stamp and one
			// receive time - exactly what N single frames arriving back-to-back
			// would have produced.
			const d = ev.data;
			if (d === null || typeof d !== 'object' || !Array.isArray(d.updates)) return;
			for (let i = 0; i < d.updates.length; i++) {
				const u = d.updates[i];
				if (u === null || typeof u !== 'object') continue;
				if (u.remove === true && typeof u.key === 'string') {
					lastFrameAt = recvMono;
					merged.delete(u.key);
					smoother.ingest({ event: 'remove', data: { key: u.key } }, recvMono);
					revision++;
					continue;
				}
				ingestUpdate({ event: 'update', data: u, t: ev.t }, u, recvMono);
			}
			return;
		}
		if (ev.event === 'remove') {
			const d = ev.data;
			if (d === null || typeof d !== 'object' || typeof d.key !== 'string') return;
			lastFrameAt = recvMono;
			merged.delete(d.key);
			smoother.ingest(ev, recvMono);
			revision++;
			return;
		}
		if (ev.event === 'event') {
			// A discrete event the topic store replays at subscribe time (a
			// one-shot that landed before the tap bound) is stale: the tap is not
			// yet live, so it is dropped rather than fired out of its moment.
			if (!tapLive) return;
			// The authority's broadcast of a discrete one-shot event. The owner's
			// own events are author-excluded server-side (their optimistic copy
			// was delivered locally when the command was issued), so a frame
			// arriving here is another author's - or, for an opt-in `toAuthor`
			// event, the owner's authoritative confirmation, carrying the same
			// `<commandId>:<ordinal>` key the local copy did so the consumer can
			// correlate the two. Discrete events never enter the smoother or the
			// remote set; they are delivered once and not replayed.
			const d = ev.data;
			if (d === null || typeof d !== 'object' || typeof d.key !== 'string' || typeof d.type !== 'string' || typeof d.id !== 'number') return;
			if (eventCb) eventCb({ type: d.type, key: d.key, data: d.data, id: d.id, origin: 'server' });
			return;
		}
		// Any other event (the sync-time 'time' seed rides the sync reply
		// instead; additive future events) feeds the clock path only.
		smoother.ingest(ev, recvMono);
	}

	// Cells-mode inbound: a decoded cell frame (update / remove) tagged with the
	// cell it arrived on. Both feed the SAME merged/smoother path as the base tap's
	// `ingest`; a remove is cell-scoped so a transition's stale remove-to-old-cell
	// cannot drop an entity already re-placed in a new cell (its update re-pointed
	// cellOf first). A self-key update still routes through `ingest` (rebase, no
	// ghost twin), so the owner's own cell echo never double-renders.
	function ingestCell(decoded, cellKey) {
		if (destroyed) return;
		if (decoded.event === 'event') {
			ingest(decoded);
			return;
		}
		if (decoded.event === 'cell-batch') {
			const entries = decoded.data && Array.isArray(decoded.data.entries) ? decoded.data.entries : null;
			if (!entries) return;
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i];
				if (!entry || typeof entry.key !== 'string') continue;
				if (entry.event === 'remove') {
					ingestCell({ event: 'remove', data: { key: entry.key } }, cellKey);
				} else {
					ingestCell({ event: 'update', data: { key: entry.key, data: entry.data }, t: decoded.t }, cellKey);
				}
			}
			return;
		}
		if (decoded.event === 'update') {
			const d = decoded.data;
			if (d === null || typeof d !== 'object' || typeof d.key !== 'string') return;
			cellOf.set(d.key, cellKey);
			ingest(decoded);
			return;
		}
		if (decoded.event === 'remove') {
			const d = decoded.data;
			if (d === null || typeof d !== 'object' || typeof d.key !== 'string') return;
			// A synchronized roster has no placement until its first update.
			// Once placed, only the current cell can remove the entity.
			const current = cellOf.get(d.key);
			if (current === undefined ? !merged.has(d.key) : current !== cellKey) return;
			cellOf.delete(d.key);
			ingest(decoded);
		}
	}

	// Without a sync to replace, the next one is already due or was refused.
	function recoverOverflow() {
		if (synced || syncInFlight) resync();
	}

	function notifyOverflow(state) {
		wasOverflowed = state;
		if (overflowCb) overflowCb(state);
	}

	/** Keep what the server answered to the last sync, once per change. */
	function setRefused(code, message) {
		if (code === null ? refused === null : refused !== null && refused.code === code && refused.message === message) return;
		refused = code === null ? null : { code, message };
		if (refusedCb) refusedCb(refused);
	}

	function detachCells() {
		if (smoothName !== null && _cellChannels.get(smoothName)?.ingest === ingestCell) {
			_cellChannels.delete(smoothName);
			if (_cellChannels.size === 0) {
				stopCellEvents?.();
				stopCellEvents = null;
			}
		}
		smoothName = null;
	}

	// Parse a sync reply's roster into the merged set plus a bulk ingest batch,
	// pulling out the caller's own state (never a remote entity). Shared by the
	// fresh and soft resync paths; unpacks through the wire codec and skips a
	// malformed entry rather than aborting the whole roster.
	function applyCatalog(states) {
		let own;
		const bulk = [];
		for (let i = 0; i < states.length; i++) {
			const s = states[i];
			if (!s || typeof s.key !== 'string') continue;
			let st = s.state;
			if (wireState !== null) {
				try {
					st = wireState.unpack(st);
				} catch {
					continue; // malformed packed state: skip this entry
				}
			}
			if (selfKey !== null && s.key === selfKey) {
				own = st;
				continue;
			}
			merged.set(s.key, st);
			bulk.push({ key: s.key, data: st });
		}
		return { own, bulk };
	}

	// Commands belong to a socket whose sync established an entity. Neither
	// an ingress binding nor a reply from the previous socket establishes it.
	let binding = 0;
	let synced = false;
	let hasRoster = false;
	let syncInFlight = false;
	// When to ask again after a failed sync. A permanent refusal leaves it at
	// Infinity: only a new connection or an explicit resync() asks again.
	let syncRetryAt = Infinity;
	let syncFailures = 0;
	// Whether the topic advertised lag compensation on its sync reply. Gates the
	// renderTime stamp on `shoot` so a non-hit-testing topic sends a byte-identical,
	// stampless shot frame (and so a stale flag never survives a reconnect onto a
	// topic that has it off - it is re-read from every sync reply).
	let lcEnabled = false;
	/**
	 * Re-request the authoritative catalog. `mode` selects the resume shape:
	 *   - `'soft'` (a 'suspended' -> 'open' transition, socket survived a
	 *     background pause): the rings/clock stayed valid and frames kept
	 *     arriving, so reconcile the catalog IN PLACE - no clear, no reset, no
	 *     pop. Used only for a socket-survived refocus.
	 *   - `'fresh'` (default: first connect, a reconnect on a new socket,
	 *     overflow recovery): rebuild the basis, and ease the remote entities
	 *     from where they were last drawn into the new positions when the world
	 *     was only briefly absent (snap after a blackout).
	 * @param {'fresh' | 'soft'} [mode]
	 */
	function resync(mode) {
		if (destroyed) return;
		const soft = mode === 'soft';
		if (!soft) {
			if (syncInFlight && hasRoster) {
				binding++;
				syncInFlight = false;
			}
			hasRoster = false;
		}
		if (syncInFlight || prevStatus !== 'open') return;
		const current = binding;
		if (flushTimer !== null) {
			clearTimer(flushTimer);
			flushTimer = null;
		}
		synced = false;
		syncInFlight = true;
		syncRetryAt = Infinity;
		const sendMono = monotonicNow();
		/** @type {any} */
		let refusal = null;
		Promise.resolve()
			.then(() => !destroyed && current === binding ? transport.sync() : null)
			.then((reply) => {
				if (destroyed || current !== binding) return;
				if (reply === null || typeof reply !== 'object') throw smoothError('sync answered without a catalog');
				const recvMono = monotonicNow();
				if (tapUnsub === null && typeof reply.topic === 'string') {
					// First successful sync names the wire topic; the tap binds
					// once and survives reconnects (topic stores are name-keyed).
					// The subscribe replays the store's current value synchronously
					// while `tapLive` is still false, so any event buffered before
					// the bind is dropped; it goes live for every later frame.
					wireTopic = SMOOTH_TOPIC_PREFIX + reply.topic;
					tapUnsub = on(wireTopic).subscribe(ingest);
					tapLive = true;
				}
				if (typeof reply.you === 'string') selfKey = reply.you;
				lcEnabled = reply.lc === 1 || reply.lc === true;
				// Cells mode: register this channel's cell-frame sink under its topic
				// name so the module-level sink routes `__smoothcell:<name>#` frames
				// here. Idempotent across reconnects (name-keyed).
				const cells = (reply.cells === 1 || reply.cells === true) && typeof reply.topic === 'string';
				if (!cells || reply.topic !== smoothName) detachCells();
				if (cells) {
					stopCellEvents ??= listenForCellEvents();
					smoothName = reply.topic;
					_cellChannels.set(smoothName, {
						ingest: ingestCell,
						resolveEntityKey,
						getRefEpochMs: () => peekServerNow() ?? now()
					});
				}
				const stampT = typeof reply.t === 'number' && Number.isFinite(reply.t) ? reply.t : undefined;
				const states = Array.isArray(reply.states) ? reply.states : [];
				const ack = typeof reply.ack === 'number' ? reply.ack : 0;

				// Soft resume keeps the roster and interpolation rings on the live
				// socket. A fresh binding may use another machine's clock. Capture
				// a recent rendering for easing, then reset before seeding it.
				let easeFrom = null;
				if (!soft) {
					if (resumeEaseMs > 0 && merged.size > 0 && lastFrameAt >= 0 && recvMono - lastFrameAt <= snapGapMs) {
						easeFrom = smoother.renderedSnapshot();
					}
					merged.clear();
					cellOf.clear();
					smoother.reset();
					hasSampled = false;
					renderedRevision = -1;
				}
				if (stampT !== undefined) smoother.clock.seed(stampT, sendMono, recvMono);
				const { own, bulk } = applyCatalog(states);
				if (bulk.length > 0) {
					smoother.ingest({ event: 'bulk', data: bulk, t: stampT }, recvMono);
				}
				// Arm the ease AFTER the rings exist so each entity eases toward the
				// position the new basis renders, not a guess made before the rebuild.
				if (easeFrom !== null) smoother.armResumeEase(easeFrom, resumeEaseMs);
				predictor.sync(own === undefined ? options.initial : own, ack, outQueue[0]?.id);
				lastFrameAt = recvMono;
				if (wasOverflowed) notifyOverflow(false);
				revision++;
				// A sync reply proves the server loaded this topic's smooth runtime,
				// so its ingress command route is now registered. Converge the
				// ingress binding if the first announce (sent on connect) raced ahead
				// of that lazy load; a no-op once the binding is already live.
				if (ingressHandle !== null && !ingressHandle.live()) ingressHandle.reannounce();
				synced = current === binding;
				if (synced) hasRoster = true;
				syncFailures = 0;
				setRefused(null);
			})
			.catch((error) => {
				// A failed sync leaves the channel on its current basis.
				if (destroyed || current !== binding) return;
				const code = error?.code;
				if (!FINAL_REFUSALS.includes(code)) syncRetryAt = monotonicNow() + nextReconnectDelay(1000, 15000, syncFailures++);
				if (typeof code === 'string' && !UNANSWERED.includes(code)) refusal = error;
			})
			.finally(() => {
				if (destroyed || current !== binding) return;
				syncInFlight = false;
				if (outQueue.length > 0 || !synced) scheduleFlush();
				// Last, because the callback may call resync() at once.
				if (refusal !== null) setRefused(refusal.code, String(refusal.message ?? ''));
			});
	}

	// A channel without a frame consumer (headless commanding) still flushes:
	// the render loop is the flush pump only while it runs. Pull mode suppresses
	// the fallback timer so the caller's own frame loop owns flush cadence.
	let flushTimer = null;

	function flush(monoNow) {
		if (!synced) {
			if (monoNow >= syncRetryAt) resync();
			return;
		}
		if (outQueue.length === 0) return;
		if (monoNow - lastFlushMono < minFlushMs) return;
		lastFlushMono = monoNow;
		if (flushTimer !== null) {
			clearTimer(flushTimer);
			flushTimer = null;
		}
		const batch = outQueue;
		outQueue = [];
		// Binary ingress when the binding is live: encode only then (no wasted
		// work on the JSON path), and a race to not-live falls back cleanly.
		if (ingressHandle !== null && ingressHandle.live()) {
			let payload;
			try { payload = encodeSmoothCommandBatch(batch); }
			catch (error) {
				if (!(error instanceof CompactValueLimitError)) throw error;
			}
			if (payload && ingressHandle.send(SMOOTH_COMMAND_SCHEMA_VERSION, payload)) return;
		}
		transport.sendCommand(batch);
	}

	function scheduleFlush() {
		if (pullMode || raf !== null || flushTimer !== null || destroyed || prevStatus !== 'open') return;
		const wait = synced ? Math.max(minFlushMs, 16) : syncRetryAt - monotonicNow();
		if (wait === Infinity) return;
		flushTimer = setTimer(() => {
			flushTimer = null;
			const mono = monotonicNow();
			flush(mono);
			if (outQueue.length > 0 || !synced) scheduleFlush();
		}, wait);
	}

	/**
	 * Advance to `mono` and report whether the frame changed.
	 * @param {number} mono
	 */
	function stepFrame(mono) {
		stepping = true;
		try {
			flush(mono);
			if (destroyed) return false;
			// Frame-arrival stall: a gap past stallMs since the last inbound
			// authority frame, with a remote entity still moving at that frame,
			// means the remote world went quiet on a still-open socket (a blackout
			// prediction overflow never sees, because that watches the LOCAL command
			// window). Report the transition; the per-entity `SMOOTH_FRESHNESS` tag
			// shows which entities. With everybody at rest there is nothing to send.
			// States without a position cannot be known to rest, so they count.
			if (lastFrameAt >= 0) {
				const quiet = mono - lastFrameAt > stallMs;
				if (quiet && judgedFrameAt !== lastFrameAt) {
					judgedFrameAt = lastFrameAt;
					quietMidMotion = !smoother.allResting(merged.keys());
				}
				const nextStalled = quiet && quietMidMotion;
				if (nextStalled !== stalled) {
					stalled = nextStalled;
					if (stallCb) stallCb(nextStalled);
					if (destroyed) return false;
					revision++;
				}
			}
			if (predictor.checkOverflow(mono) && !wasOverflowed) {
				// The server went silent past the window bound: surface it and
				// run a recovery sync.
				notifyOverflow(true);
				if (destroyed) return false;
				recoverOverflow();
			}
			// Capture the last frame's motion verdict BEFORE beginFrame resets the
			// accumulator: the getter answers for the sampling the PREVIOUS frame
			// ran, and reading it after the reset left the gate blind to
			// interpolation playback - remote entities then advanced only on the
			// frames a packet happened to land in, quantizing motion to the wire
			// rate. The flag only bridges playback: once every ring settles it
			// stays false and the loop goes quiet again.
			const moving = smoother.motionPending;
			activeRenderTime = smoother.beginFrame(mono);
			hasSampled = true;
			// Retain the preceding local verdict so the settling frame is painted.
			const wasMoving = localMoving;
			localMoving = predictor.renderInto(localPoint, mono);
			const changed = moving || wasMoving || localMoving || renderedRevision !== revision;
			renderedRevision = revision;
			if (changed) observedRevision = -1;
			return changed;
		} finally {
			stepping = false;
		}
	}

	function loop() {
		if (destroyed) return;
		raf = scheduleFrame(loop);
		if (!stepFrame(monotonicNow()) || frameCb === null) return;

		const predicted = predictor.predicted;
		let local = predicted;
		if (predicted !== null && typeof predicted === 'object' && typeof predicted.x === 'number') {
			local = { ...predicted, x: localPoint.x, y: localPoint.y };
			if (names !== null) drawFields(local, localPoint.g);
		}
		const remote = new Map();
		for (const [key, state] of merged) {
			if (state !== null && typeof state === 'object' && typeof state.x === 'number') {
				const s = smoother.sampleInto(key, activeRenderTime, samplePoint);
				if (s === SAMPLE_EMPTY) {
					remote.set(key, state);
				} else {
					// Tag the freshness the smoother classified for this instant
					// (live / coasting / stale) onto the frame state via a Symbol
					// key, so a renderer can dim or flag a coasted entity without a
					// second per-frame structure.
					const drawn = { ...state, x: samplePoint.x, y: samplePoint.y, [SMOOTH_FRESHNESS]: FRESHNESS_LABEL[samplePoint.fresh] };
					if (names !== null) drawFields(drawn, samplePoint.g);
					remote.set(key, drawn);
				}
			} else {
				remote.set(key, state);
			}
		}
		frameCb(local, remote);
	}

	// A new socket opened in a hidden tab also reports 'suspended'. Keep
	// the roster through repeated hides only while no fresh rebuild is pending.
	const statusUnsub = status.subscribe((s) => {
		prevStatus = s;
		binding++;
		synced = false;
		syncInFlight = false;
		syncRetryAt = Infinity;
		syncFailures = 0;
		if (s === 'open') resync(hasRoster ? 'soft' : 'fresh');
		else if (s !== 'suspended') hasRoster = false;
	});
	const clockSyncUnsub = subscribeClockSync(smoother.clock);

	return {
		/**
		 * Submit one command: predicted locally this frame, transmitted on
		 * the next flush after sync, reconciled when its acknowledgement returns.
		 * @param {any} cmd
		 * @returns {number} the command id
		 */
		command(cmd) {
			const mono = monotonicNow();
			const id = predictor.command(cmd, mono);
			if (predictor.overflowed && !wasOverflowed) {
				notifyOverflow(true);
				recoverOverflow();
			}
			// Queue and schedule the transmit BEFORE delivering local events. A
			// command issued from inside an onEvent handler then enqueues strictly
			// after this one, so the transport batch stays in id order - the order
			// the predictor (and the authority) apply commands in; queuing after
			// the callback would reverse them and force a reconciliation snap.
			// The wire view packs only the transmit copy - the predictor replays
			// the original object.
			// A slow or unreachable authority cannot grow this volatile queue
			// forever. Keep the newest inputs, in order, even after prediction
			// has stopped tracking the acknowledgement window.
			const packed = wireCommand === null ? cmd : wireCommand.pack(cmd);
			if (outQueue.length >= 256) outQueue.shift();
			outQueue.push({ id, cmd: packed });
			scheduleFlush();
			revision++;
			// Deliver the discrete events `apply` emitted on this optimistic
			// application (`origin:'local'`) the same frame the command was
			// issued. The drain runs unconditionally so the predictor's event
			// sink starts the next command empty; a killed or overflowed command
			// runs no apply and drains nothing. The drained array is snapshotted
			// before any callback fires, and the transmit is already queued, so a
			// consumer that issues a command from its handler is fully safe.
			const events = predictor.drainEvents();
			if (eventCb !== null) {
				for (let i = 0; i < events.length; i++) {
					const e = events[i];
					eventCb({ type: e.type, key: e.key, data: e.data, id: e.id, origin: 'local' });
				}
			}
			return id;
		},

		/**
		 * Fire a shot: a fire-and-forget, non-predicted command the server resolves
		 * against the rewound world (lag compensation). Unlike `command`, it never
		 * enters the prediction ring - a shot owns no entity state to predict, and its
		 * outcome (a hit) arrives as an authoritative event, not a reconciliation. It
		 * stamps the render-time the shooter saw the world at - the synced server clock
		 * minus the interpolation delay, the same instant remote entities are rendered
		 * at - so the server rewinds directly to it. The stamp is appended only when
		 * the topic advertised lag compensation (its `hitTest`), so a topic without it
		 * sends a byte-identical, stampless frame. Inert if the transport predates the
		 * shoot path.
		 *
		 * An app may supply the render instant it ACTUALLY drew the world at as
		 * `options.rt`, on the synced server axis (e.g. `channel.now() - heldMs`
		 * for a send the app deliberately delayed), replacing the stamp this
		 * method would compute at call time. Without it, a send that the app
		 * held back is stamped at the moment it finally runs, so the hold never
		 * appears in the server's rewind age and a rewind ceiling can never be
		 * exercised from the app side. Supplying an older instant only asks for
		 * MORE rewind - the direction a server-side rewind ceiling exists to
		 * bound, and bounding it is the shot resolver's obligation, exactly as
		 * for the stamp computed here - and a newer one asks for less, so the
		 * anti-cheat posture is unchanged: a shooter still cannot fake a lower
		 * latency. Ignored when the topic did
		 * not advertise lag compensation and during cold start, exactly like
		 * the computed stamp; a non-finite value falls back to the computed
		 * stamp.
		 * @param {any} cmd
		 * @param {{ rt?: number }} [options]
		 */
		shoot(cmd, options) {
			if (typeof transport.sendShoot !== 'function') return;
			// A shot is a command on the wire: the same wire view packs it.
			const wcmd = wireCommand === null ? cmd : wireCommand.pack(cmd);
			if (!lcEnabled) {
				transport.sendShoot({ cmd: wcmd });
				return;
			}
			// Cold start: until the server clock has a sample, a render-time built from
			// the raw local wall clock would be arbitrarily skewed (an un-synced laptop
			// can be seconds off). Suppress the stamp and let the server resolve at
			// present - an honest miss on a moving target, never a wrong-position hit.
			// An app-supplied instant is suppressed with it: without a synced
			// clock the app has no server axis to have derived it from.
			const est = peekServerNow();
			if (est === null) {
				transport.sendShoot({ cmd: wcmd });
				return;
			}
			// Echo the latest absolute server stamp so the server measures the round
			// trip against its OWN send time (both ends server-authored) - the client
			// cannot fake a lower latency, only inflate it (bounded + detectable).
			const ackT = smoother.lastServerT;
			const supplied = options != null ? options.rt : undefined;
			const rt = typeof supplied === 'number' && Number.isFinite(supplied)
				? supplied
				: est - smoother.delay;
			if (ackT >= 0) transport.sendShoot({ cmd: wcmd, rt, ackT });
			else transport.sendShoot({ cmd: wcmd, rt });
		},

		/**
		 * Attach the per-frame consumer and start the render loop. One
		 * consumer per channel; the reactive wrapper above owns fan-out.
		 * Throws in `'pull'` mode.
		 * @param {(local: any, remote: Map<string, any>) => void} cb
		 */
		onFrame(cb) {
			if (pullMode) {
				throw new Error("smooth: onFrame cannot be used in 'pull' mode; call sample() from your own frame loop");
			}
			frameCb = cb;
			revision++;
			if (raf === null && !destroyed) raf = scheduleFrame(loop);
		},

		/**
		 * Read the channel-owned frame view. Without an onFrame consumer, this
		 * also advances the frame and flushes commands. Accepts `sample()`,
		 * `sample(visitor, monoNow?)`, or `sample(monoNow?, visitor?)`. Browser
		 * rAF callers should omit `monoNow` because the internal monotonic clock
		 * is epoch-anchored rather than `DOMHighResTimeStamp`.
		 * @param {any} [a]
		 * @param {any} [b]
		 * @returns {{ local: { state: any, x: number, y: number, positional: boolean }, changed: boolean, renderTime: number, remoteCount: number }}
		 */
		sample(a, b) {
			if (stepping || activeVisitor !== null) {
				throw new Error('smooth: sample() cannot be called re-entrantly');
			}
			if (destroyed) return clearFrameView();
			let visitor = null;
			let monoNow;
			if (typeof a === 'function') {
				visitor = a;
				monoNow = b;
			} else if (typeof b === 'function') {
				visitor = b;
				monoNow = a;
			} else {
				monoNow = typeof a === 'number' ? a : b;
			}
			const observing = frameCb !== null;
			const changed = observing
				? observedRevision !== revision
				: stepFrame(typeof monoNow === 'number' && Number.isFinite(monoNow) ? monoNow : monotonicNow());
			if (destroyed) return clearFrameView();
			observedRevision = revision;
			const predicted = predictor.predicted;
			frameLocal.state = predicted;
			frameLocal.positional = predicted !== null && typeof predicted === 'object' && typeof predicted.x === 'number';
			// A command can add or remove a position between paints.
			const point = renderedRevision < 0 || Number.isNaN(localPoint.x) ? predicted : localPoint;
			if (names !== null) nameFields(names, point === localPoint ? localPoint.g : null, predicted, frameLocal.glide);
			frameLocal.x = frameLocal.positional ? point.x : NaN;
			frameLocal.y = frameLocal.positional && typeof point.y === 'number' ? point.y : NaN;
			if (renderedRevision < 0) {
				const now = monotonicNow();
				frameView.renderTime = (peekServerNow(now) ?? now) - smoother.delay;
			} else {
				frameView.renderTime = activeRenderTime;
			}
			frameView.changed = changed;
			frameView.remoteCount = merged.size;
			if (visitor !== null) runRemoteVisitor(visitor);
			return frameView;
		},

		/**
		 * Visit every tracked remote entity at the most recent `sample()` render
		 * instant without allocating a `Map`, iterator, or per-entity clones.
		 * @param {(key: string, x: number, y: number, state: any, freshness: 'live' | 'coasting' | 'stale' | undefined, glide: Record<string, any> | undefined) => void} visitor
		 */
		forEachRemote(visitor) {
			if (destroyed || typeof visitor !== 'function') return;
			if (!hasSampled && frameCb === null) {
				activeRenderTime = smoother.beginFrame(monotonicNow());
				hasSampled = true;
			}
			runRemoteVisitor(visitor);
		},

		/**
		 * Observe prediction-killed transitions (window overflow and its
		 * recovery) - the app health surface's input.
		 * @param {(overflowed: boolean) => void} cb
		 */
		onOverflow(cb) {
			overflowCb = cb ? containSubscriber(cb) : null;
		},

		/**
		 * Observe frame-arrival stall transitions: `true` when the remote world
		 * has gone quiet for longer than `stallMs` while an entity was moving (a
		 * blackout on a still-open socket, which prediction overflow never sees -
		 * that watches the local command window), `false` when frames resume. The
		 * app health surface's second input, alongside `onOverflow`. One consumer
		 * per channel.
		 * @param {(stalled: boolean) => void} cb
		 */
		onStall(cb) {
			stallCb = cb;
		},

		/**
		 * Observe refusals: `{ code, message }` when the server refuses the sync,
		 * `null` after the next one that works. A repeated refusal is reported once.
		 * One consumer per channel.
		 * @param {(refused: { code: string, message: string } | null) => void} cb
		 */
		onRefused(cb) {
			refusedCb = cb ? containSubscriber(cb) : null;
		},

		/**
		 * Attach the discrete-event consumer for `ctx.emitEvent` fires. Each
		 * `command` delivers the events its `apply` emitted with `origin:'local'`
		 * (the optimistic copy, drawn the frame the command was issued); the
		 * authority's broadcast - other authors' events, and an opt-in
		 * `toAuthor` event's own authoritative confirmation - arrives with
		 * `origin:'server'`. The optimistic and authoritative copies of one
		 * event share a `<commandId>:<ordinal>` key, so a consumer that receives
		 * both can correlate them. One consumer per channel; the reactive
		 * wrapper above owns fan-out. Events are not buffered - fires before the
		 * consumer attaches (and server events before the first sync binds the
		 * tap) are dropped, so attach it before the first command, like onFrame.
		 * @param {(event: { type: string, key: string, data: any, id: number, origin: 'local' | 'server' }) => void} cb
		 */
		onEvent(cb) {
			eventCb = cb ? containSubscriber(cb) : null;
		},

		/** Re-request the authoritative catalog and rebuild on it (also runs on
		 * every 'open'). Always the fresh rebuild path; the light socket-survived
		 * resume is internal to the reconnect handling. */
		resync() {
			resync('fresh');
		},

		/**
		 * The estimated server wall-clock time, for stamping commands and
		 * compensated actions with the same clock the smoothing runs on.
		 * Falls back to the local wall clock before the first sample. Only
		 * reads the clock, so the painted motion is the same with or without
		 * calls to it. An estimate that falls a little is held at the last
		 * returned value; past a second the server's clock itself was moved,
		 * and holding would freeze the stamps.
		 * @returns {number}
		 */
		now() {
			const est = peekServerNow();
			if (est === null) return now();
			if (est >= lastNow || lastNow - est > 1000) lastNow = est;
			return lastNow;
		},

		/** The caller's own entity key, once the sync reply announced it. */
		get self() {
			return selfKey;
		},

		/** The current prediction (simulation truth, no easing offset). */
		get predicted() {
			return predictor.predicted;
		},

		/** Commands awaiting acknowledgement. */
		get windowSize() {
			return predictor.windowSize;
		},

		/** True while prediction is killed pending recovery. */
		get overflowed() {
			return predictor.overflowed;
		},

		/** True while the remote world is stalled: no inbound authority frame for
		 * longer than `stallMs` while a remote entity was moving. Clears when
		 * frames resume; also delivered as transitions through `onStall`. */
		get stalled() {
			return stalled;
		},

		/** Why the server refused the last sync, or `null`. */
		get refused() {
			return refused;
		},

		/** The applied interpolation delay (ms) - diagnostics. */
		get delay() {
			return smoother.delay;
		},

		/** The applied clock offset (ms), or null - diagnostics. */
		get clockOffset() {
			return smoother.clock.offset();
		},

		/**
		 * A one-shot telemetry snapshot of the channel's prediction + interpolation
		 * state, for a devtools / per-stream inspector. Pull-based, so it costs
		 * nothing when nothing reads it - read it on a panel's refresh tick.
		 * `unacked`/`windowCap` are the reconciliation window (unacked nearing the
		 * cap predicts an overflow kill); `lastDivergence` is the most recent
		 * reconciliation error magnitude and `correcting` whether a correction is
		 * still easing in; `interpDelayMs` is the applied remote render-behind;
		 * `clockSynced` is whether the server-clock estimate has a sample yet;
		 * `stalled` is whether the remote world has gone quiet past `stallMs`.
		 * @param {number} [monoNow]
		 * @returns {{ self: string | null, topic: string | null, overflowed: boolean, stalled: boolean, unacked: number, windowCap: number, lastDivergence: number, correcting: boolean, interpDelayMs: number, clockSynced: boolean, remoteCount: number }}
		 */
		stats(monoNow) {
			const mono = typeof monoNow === 'number' ? monoNow : monotonicNow();
			return {
				self: selfKey,
				topic: wireTopic,
				overflowed: predictor.overflowed,
				stalled,
				unacked: predictor.windowSize,
				windowCap: predictor.windowCap,
				lastDivergence: predictor.lastDivergence,
				correcting: predictor.correcting,
				interpDelayMs: smoother.delay,
				clockSynced: peekServerNow(mono) !== null,
				remoteCount: merged.size
			};
		},

		/** The resolved wire topic, or null before the first sync reply. */
		get topic() {
			return wireTopic;
		},

		/** Signals that this channel delivers discrete cell-topic events itself. */
		get cellEvents() {
			return true;
		},

		destroy() {
			if (destroyed) return;
			destroyed = true;
			detachCells();
			cellOf.clear();
			if (tapUnsub !== null) tapUnsub();
			clockSyncUnsub();
			statusUnsub();
			cancelFrame(raf);
			raf = null;
			if (flushTimer !== null) {
				clearTimer(flushTimer);
				flushTimer = null;
			}
			frameCb = null;
			overflowCb = null;
			eventCb = null;
			stallCb = refusedCb = null;
			hasSampled = false;
			clearFrameView();
			outQueue = [];
			if (ingressHandle !== null) ingressHandle.dispose();
			merged.clear();
			smoother.reset();
			predictor.reset();
		}
	};
}

/**
 * Create an opt-in `smooth.command:2` command bundler and binary sub-op sender.
 *
 * Packs up to `maxBatch` consecutive sim-tick commands into one `CMD_OP_BATCH`
 * payload (flushing when full, on `flushIntervalMs`, or on explicit `flush()`),
 * optionally prepends the last `redundantCommands` (`0..16`) sent commands with
 * `CMD_FLAG_ABSOLUTE` for loss resilience over unreliable transports, and
 * commits `encoderState.prevCmdId` ONLY after `send(bytes, schemaVersion)`
 * returns truthy. Before the peer confirms that exact id via `acknowledge`,
 * the next batch sends its first id in full. An accepted send can still be
 * shed before the receiver decodes it. A declined batch is dropped.
 * Also exposes `sendCenter`, `sendCenterClear`, and `sendAction`
 * for binary sub-ops on the same ingress binding.
 *
 * @param {{
 *   send: (bytes: Uint8Array, schemaVersion: 2) => boolean,
 *   maxBatch?: number,
 *   flushIntervalMs?: number,
 *   redundantCommands?: number,
 *   absolute?: boolean
 * }} options
 */
export function createCommandBundler(options) {
	if (options === null || typeof options !== 'object') {
		throw smoothError('createCommandBundler requires an options object with send');
	}
	options = readPluginOptions(options, {
		factory: 'createCommandBundler',
		types: 'SmoothCommandBundlerOptions in svelte-adapter-uws/plugins/smooth/client',
		known: BUNDLER_OPTION_KEYS
	});
	const send = options.send;
	if (typeof send !== 'function') {
		throw smoothError('send must be a function (bytes, schemaVersion) => boolean');
	}
	const maxBatch = checkIntRange(options.maxBatch === undefined ? 16 : options.maxBatch, 'maxBatch', 1, BUNDLER_MAX_BATCH);
	const flushIntervalMs = options.flushIntervalMs === undefined ? 0 : options.flushIntervalMs;
	if (typeof flushIntervalMs !== 'number' || !Number.isFinite(flushIntervalMs) || flushIntervalMs < 0) {
		throw smoothError('flushIntervalMs must be a finite number >= 0');
	}
	if (flushIntervalMs > 0) {
		assertTimerCeiling('smooth: command bundler flushIntervalMs', flushIntervalMs);
	}
	const redundantCommands = checkIntRange(options.redundantCommands === undefined ? 0 : options.redundantCommands, 'redundantCommands', 0, BUNDLER_MAX_REDUNDANT);
	if (options.absolute !== undefined && typeof options.absolute !== 'boolean') {
		throw smoothError('absolute must be a boolean');
	}
	const alwaysAbsolute = options.absolute === true || redundantCommands > 0;

	const encoderState = createCommandV2EncoderState();
	/** @type {Array<{ id: number, input: any }>} */
	let pending = [];
	/** @type {Array<{ id: number, input: any }>} */
	let history = [];
	let timer = null;
	let destroyed = false;
	// Only a delivery acknowledgement for this binding can establish a
	// shared base. Clear the candidate before send so re-entrant callbacks,
	// refusals and throws cannot revive a previous base.
	/** @type {number | null} */
	let awaitingAck = null;
	let confirmed = false;
	let flushing = false;
	let flushRequested = false;
	let resetEpoch = 0;

	/** @param {Array<{ id: number, input: any }>} batch */
	function recordHistory(batch) {
		if (redundantCommands === 0 || batch.length === 0) return;
		const firstId = batch[0].id;
		while (history.length > 0 && history[history.length - 1].id >= firstId) {
			history.pop();
		}
		for (let i = 0; i < batch.length; i++) history.push(batch[i]);
		if (history.length > redundantCommands) {
			history = history.slice(history.length - redundantCommands);
		}
	}

	function flush() {
		if (destroyed) return false;
		if (flushing) {
			flushRequested = true;
			return false;
		}
		if (pending.length === 0) return false;
		flushing = true;
		let result = false;
		try {
			do {
				flushRequested = false;
				if (destroyed || pending.length === 0) break;
				if (timer !== null) {
					clearTimer(timer);
					timer = null;
				}
				// A send callback can enqueue several full frames before control
				// returns. Leave the tail in pending so reset and destroy own it.
				let fresh;
				if (pending.length > maxBatch) {
					fresh = pending.splice(0, maxBatch);
					flushRequested = true;
				} else {
					fresh = pending;
					pending = [];
				}
				let entries = fresh;
				if (redundantCommands > 0 && history.length > 0) {
					const firstFreshId = fresh[0].id;
					const maxPrefix = Math.min(history.length, BUNDLER_MAX_BATCH - fresh.length);
					if (maxPrefix > 0) {
						const start = history.length - maxPrefix;
						/** @type {Array<{ id: number, input: any }>} */
						const combined = [];
						for (let i = start; i < history.length; i++) {
							if (history[i].id < firstFreshId) combined.push(history[i]);
						}
						if (combined.length > 0) {
							for (let i = 0; i < fresh.length; i++) combined.push(fresh[i]);
							entries = combined;
						}
					}
				}
				const useAbsolute = alwaysAbsolute || !confirmed;
				const prepared = prepareCommandBatchV2(entries, encoderState, { absolute: useAbsolute });
				const epoch = resetEpoch;
				awaitingAck = null;
				confirmed = false;
				const ok = Boolean(send(prepared.bytes, SMOOTH_COMMAND_V2_SCHEMA_VERSION));
				if (ok && !destroyed && epoch === resetEpoch) {
					prepared.commit();
					awaitingAck = prepared.nextPrevCmdId;
					recordHistory(fresh);
				}
				result = ok;
			} while (flushRequested && !destroyed && pending.length > 0);
		} finally {
			flushing = false;
			flushRequested = false;
		}
		return result;
	}

	function reset() {
		resetEpoch++;
		flushRequested = false;
		if (timer !== null) {
			clearTimer(timer);
			timer = null;
		}
		pending = [];
		history = [];
		awaitingAck = null;
		confirmed = false;
		resetCommandV2State(encoderState);
	}

	return {
		/**
		 * Queue one command (`push(id, input)` or `push({ id, input })` /
		 * `push({ id, cmd })`). Auto-flushes immediately once `pendingCount`
		 * reaches `maxBatch`, or schedules `flushIntervalMs` when configured.
		 *
		 * @param {number | { id: number, input?: any, cmd?: any }} idOrEntry
		 * @param {any} [maybeInput]
		 * @returns {boolean}
		 */
		push(idOrEntry, maybeInput) {
			if (destroyed) return false;
			let id;
			let input;
			if (typeof idOrEntry === 'object' && idOrEntry !== null) {
				id = idOrEntry.id;
				input = 'input' in idOrEntry ? idOrEntry.input : idOrEntry.cmd;
			} else {
				id = idOrEntry;
				input = maybeInput;
			}
			if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
				throw new RangeError('smooth: command id must be a non-negative safe integer');
			}
			if (pending.length > 0) {
				const last = pending[pending.length - 1];
				if (id < last.id) {
					throw new RangeError('smooth: pending command ids must be non-decreasing');
				}
				if (id === last.id) {
					last.input = input;
					return true;
				}
			}
			pending.push({ id, input });
			if (pending.length >= maxBatch) {
				flush();
			} else if (flushIntervalMs > 0 && timer === null) {
				timer = setTimer(() => {
					timer = null;
					flush();
				}, flushIntervalMs);
			}
			return true;
		},

		/**
		 * Flush queued commands in frames of at most `maxBatch` fresh inputs.
		 * Returns whether `send` accepted the last frame.
		 * @returns {boolean}
		 */
		flush,

		/**
		 * Confirm the latest sent command id for this ordered binding. Ignore
		 * stale acknowledgements and unrelated ids without changing the base.
		 * @param {number} id
		 * @returns {boolean}
		 */
		acknowledge(id) {
			if (awaitingAck === null || id !== awaitingAck) return false;
			awaitingAck = null;
			confirmed = true;
			return true;
		},

		/**
		 * Send a binary `CMD_OP_CENTER` (`0x02`, 9-byte payload) over the same binding.
		 * @param {number} x
		 * @param {number} y
		 * @returns {boolean}
		 */
		sendCenter(x, y) {
			if (destroyed) return false;
			const bytes = encodeSmoothCenterV2(x, y);
			return Boolean(send(bytes, SMOOTH_COMMAND_V2_SCHEMA_VERSION));
		},

		/**
		 * Send a binary `CMD_OP_CENTER_CLEAR` (`0x03`, 1-byte payload) over the same binding.
		 * @returns {boolean}
		 */
		sendCenterClear() {
			if (destroyed) return false;
			return Boolean(send(encodeSmoothCenterClearV2(), SMOOTH_COMMAND_V2_SCHEMA_VERSION));
		},

		/**
		 * Send a binary `CMD_OP_ACTION` (`0x04`) over the same binding.
		 * @param {{ id?: number, x?: number, y?: number, angle?: number, data?: any }} [opts]
		 * @returns {boolean}
		 */
		sendAction(opts) {
			if (destroyed) return false;
			const bytes = encodeSmoothActionV2(opts);
			return Boolean(send(bytes, SMOOTH_COMMAND_V2_SCHEMA_VERSION));
		},

		/** Reset encoder delta state, pending queue, and redundant history (call on reconnect). */
		reset,

		/** Stop timers, drop pending/history buffers, and mark the bundler destroyed. */
		destroy() {
			if (destroyed) return;
			destroyed = true;
			reset();
		},

		/** Number of commands currently buffered awaiting flush. */
		get pendingCount() {
			return pending.length;
		},

		/** Last committed `prevCmdId` on the underlying `smooth.command:2` encoder state. */
		get prevCmdId() {
			return encoderState.prevCmdId;
		},

		/** Whether the encoder delta chain has committed at least one batch since init/reset. */
		get initialized() {
			return encoderState.initialized;
		}
	};
}
