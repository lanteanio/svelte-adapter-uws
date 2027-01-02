/**
 * Server-side pieces of the smoothing primitive: the authoritative command
 * processor and the smooth wire codec factory.
 *
 * The authority owns the invariant the whole primitive depends on: a client
 * can only ever send COMMANDS, never push state. Each entity (one per owning
 * connection per topic) holds the authoritative state, a bounded queue of
 * commands awaiting the next tick, and the id of the last command applied.
 * A tick drains queued commands in arrival order through the SAME
 * `apply(state, command, ctx)` the clients predict with, then reports which
 * entities changed (for the broadcast) and which owners need an
 * acknowledgement (always carrying the authoritative state - the ack IS the
 * owner's copy of truth, which is what lets the broadcast skip echoing the
 * owner's own entity back to it).
 *
 * Commands drain whole by default. `maxCommandsPerTick` optionally caps each
 * entity's client-command work per tick, retaining the tail in order and
 * acknowledging only the applied prefix. Trusted server injections are not
 * paced by this limit. The caller still owns the tick cadence. A tick
 * with an EMPTY queue holds the entity unchanged unless an `onMissing(state,
 * lastCommand)` hook is supplied (a genuinely simulated entity continues its
 * motion there); `onMissing` returning the same state reference (or
 * undefined) signals rest, and a resting entity stops costing ticks until
 * its next command.
 *
 * `ctx.rng` is reseeded from each command's id before it is applied - the
 * same id-seeded draw the client makes on prediction and replay, so
 * randomness inside `apply` cannot diverge (see ./random.js). `ctx.firstTime`
 * is always true here: the authority applies a command exactly once.
 * `ctx.key` names the entity whose command is being applied - the handle an
 * authoritative side effect attributes to (who fired the shot, whose action
 * to log). It is the same key the predicting client sees for its own entity,
 * so an `apply` that reads it stays deterministic across both sides.
 *
 * Re-binding an entity to a new connection (the same identity reconnecting)
 * resets its acknowledgement watermark: command ids belong to the CLIENT
 * stream, and a fresh socket means a fresh stream whose ids the authority
 * simply echoes. The queue is dropped with the old socket - un-acked
 * commands from a dead connection are gone by definition, and the client
 * rebases through its sync request rather than blind-replaying onto a basis
 * it no longer shares.
 *
 * The authority is pure with respect to time and transport: no clocks, no
 * timers, no publishes - the caller owns the tick cadence and delivers the
 * drain result. That is also the ordering contract the broadcast needs:
 * `apply` is pure state -> state, so nothing can publish mid-drain, and the
 * caller publishes updates, acknowledgements and events after the drain
 * returns. After all entities have been processed, callback failures throw
 * SmoothDrainError with the committed output in `partial`. The caller delivers
 * that result before handling the failed entities. Failed batch output is excluded; committed output is
 * not retained for later drains.
 *
 * @module svelte-adapter-uws/plugins/smooth/server
 */

import { containRejection } from '../../runtime/utils/callback-result.js';
import { FRAME_ENCODER } from '../../runtime/wire.js';
import { createSharedRandom } from './random.js';
import {
	SMOOTH_CAPABILITY,
	SMOOTH_SCHEMA_VERSION,


	SMOOTH_TOPIC_PREFIX,
	SMOOTH_COMMAND_V2_CAP,
	SMOOTH_COMMAND_V2_SCHEMA_VERSION,
	SmoothEncodeDict,
	encodeSmooth,
	encodeSmoothInto,
	canEncodeSmooth
} from './codec.js';
import { createCommandV2DecoderState, decodeSmoothCommandV2 } from './command-codec.js';
import { WS_CAPS } from '../../runtime/utils/ws-symbols.js';
import { detachName } from '../../runtime/utils/topic.js';
import { pluginMetricRegistry } from '../../runtime/utils/metrics.js';
import { wallEpoch } from '../../runtime/runtime.js';

import { readPluginOptions, assertBooleanOption } from '../_shared/options.js';
import {
	createCellWireCodec as _createCellWireCodec,
	createEntityIdRegistry,
	encodeCell,
	decodeCell,
	unwrapT16,
	CELL_CAPABILITY,

	CELL_SCHEMA_VERSION,

	CELL_TOPIC_PREFIX,
	OP_CELL_STATE,
	OP_CELL_XY,
	OP_CELL_REMOVE,
	OP_CELL_BATCH,
	OP_CELL_BINARY,
	OP_CELL_VALUE,
	CELL_BATCH_MAX,
	CELL_MAX_BINARY_BYTES,
	CELL_FLAG_NUMERIC_ID,
	CELL_FLAG_FULL_T,
	CELL_ENTRY_XY,
	CELL_ENTRY_VALUE,
	CELL_ENTRY_BINARY,
	CELL_ENTRY_REMOVE,
	CELL_ENTRY_JSON,
	CELL_ENTRY_NUMERIC_ID
} from './cell-codec.js';

const AUTHORITY_OPTION_KEYS = new Set(['apply', 'onMissing', 'queueCap', 'maxCommandsPerTick', 'validateCommand', 'metrics', 'onEvict']);
const WIRE_OPTION_KEYS = new Set(['binary', 'timeSource', 'encodeBinary']);
const COMMAND_V2_INGRESS_OPTION_KEYS = new Set(['bind', 'onBatch', 'onCenter', 'onCenterClear', 'onAction', 'authority', 'resolveKey', 'unpackCommand']);
// Re-exported so a server-side consumer reaches the whole smooth server
// surface through one subpath (the topic prefix names the wire topics, the
// generator serves command-id-seeded draws outside `apply`).
export { createSharedRandom } from './random.js';
export {
	SMOOTH_CAPABILITY,
	SMOOTH_SCHEMA_VERSION,


	SMOOTH_TOPIC_PREFIX,
	MAX_BINARY_STATE_BYTES,
	OP_STATE,
	OP_XY,
	OP_ACK,
	OP_REMOVE,
	OP_STATE_DELTA,
	OP_STATE_DELTA_SAME,
	OP_UPDATE_BATCH,
	OP_STATE_BINARY,
	BATCH_SUB_STATE,
	BATCH_SUB_XY,
	BATCH_SUB_REMOVE,
	BATCH_SUB_DELTA,
	BATCH_SUB_DELTA_SAME,
	BATCH_SUB_BINARY,
	ACK_SUB_XY,
	ACK_SUB_JSON,
	ACK_SUB_VALUE,
	ACK_SUB_DELTA,
	ACK_SUB_BINARY,
	ACK_FLAG_ID_DELTA,
	ACK_FLAG_T_DELTA,
	canEncodeSmooth
} from './codec.js';
// Binary ingress (client->server smooth commands): the decoder + kind/schema a
// consumer (svelte-realtime) registers a route for, plus the core
// `registerIngress` seam it registers through. Colocated here because realtime
// already loads this server plugin dynamically.
export {
	decodeSmoothCommandBatch,
	SMOOTH_COMMAND_CAPABILITY,
	SMOOTH_COMMAND_SCHEMA_VERSION,
	SMOOTH_COMMAND_V2_CAP,
	SMOOTH_COMMAND_V2_CAPABILITY,
	SMOOTH_COMMAND_V2_SCHEMA_VERSION,
	SMOOTH_COLLECTION_MAX,
	CMD_OP_BATCH,
	CMD_OP_CENTER,
	CMD_OP_CENTER_CLEAR,
	CMD_OP_ACTION,
	CMD_FLAG_ABSOLUTE,
	CMD_ACTION_FLAG_ID,
	CMD_ACTION_FLAG_XY,
	CMD_ACTION_FLAG_ANGLE,
	CMD_ACTION_FLAG_DATA
} from './codec.js';
export {
	createCommandV2EncoderState,
	createCommandV2DecoderState,
	commitCommandV2EncoderState,
	resetCommandV2State,
	encodeSmoothCommandBatchV2,
	encodeSmoothCenterV2,
	encodeSmoothCenterClearV2,
	encodeSmoothActionV2,
	encodeSmoothCommandV2,
	prepareSmoothCommandV2,
	decodeSmoothCommandV2
} from './command-codec.js';
export { registerIngress } from '../../runtime/handler/ingress.js';

/** Feature flags exposed through a namespace import. */
export const features = /* @__PURE__ */ Object.freeze({
	ingressBind: true,
	evictionStats: true,
	commandV2: true
});
// Stateless cell-snapshot wire (spatial cell-topic interest). The stateless twin
// of the smooth codec: `shared: true`, so a cell topic fans out natively to its
// subscribers. Consumed by the realtime smooth server (per-cell publish) and the
// smooth client (decode). See ./cell-codec.js.
export {
	createEntityIdRegistry,
	encodeCell,
	decodeCell,
	unwrapT16,
	CELL_CAPABILITY,

	CELL_SCHEMA_VERSION,

	CELL_TOPIC_PREFIX,
	OP_CELL_STATE,
	OP_CELL_XY,
	OP_CELL_REMOVE,
	OP_CELL_BATCH,
	OP_CELL_BINARY,
	OP_CELL_VALUE,
	CELL_BATCH_MAX,
	CELL_MAX_BINARY_BYTES,
	CELL_FLAG_NUMERIC_ID,
	CELL_FLAG_FULL_T,
	CELL_ENTRY_XY,
	CELL_ENTRY_VALUE,
	CELL_ENTRY_BINARY,
	CELL_ENTRY_REMOVE,
	CELL_ENTRY_JSON,
	CELL_ENTRY_NUMERIC_ID
};

/**
 * Build the stateless cell-snapshot wire codec with its canonical shared-topic
 * prefix (`CELL_TOPIC_PREFIX`) attached so `platform.registerWireCodec(codec)`
 * enrolls cell subscribers into binary cohorts immediately in O(1).
 * @param {{ binary?: boolean, encodeBinary?: ((state: any) => Uint8Array | null) | null, sharedPrefix?: string, fullTimestamp?: boolean }} [options]
 */
export function createCellWireCodec(options) {
	const codec = _createCellWireCodec(options);
	if (codec === null) return null;
	return { ...codec, sharedPrefix: codec.sharedPrefix ?? CELL_TOPIC_PREFIX };
}


/**
 * A failed drain's committed output. Publish `partial` exactly as a successful
 * drain result, then handle `cause` according to the application's error policy.
 * The original thrown value is retained without inspecting or mutating it.
 */
export class SmoothDrainError extends Error {
	/**
	 * @param {unknown} cause
	 * @param {ReturnType<ReturnType<typeof createSmoothAuthority>['drain']>} partial
	 * @param {Array<{ key: string, commandId: number | null, cause: unknown }>} [failures]
	 */
	constructor(cause, partial, failures = []) {
		super('An application callback failed during smooth drain.', { cause });
		this.name = 'SmoothDrainError';
		this.code = 'SMOOTH_DRAIN_FAILED';
		// Results carry live sockets and application state, so generic error
		// serialization must not copy them into a log or response.
		Object.defineProperties(this, {
			partial: { value: partial },
			key: { value: failures[0]?.key ?? null },
			commandId: { value: failures[0]?.commandId ?? null },
			failures: { value: failures }
		});
	}
}

/** Per-entity command queue bound: drop-oldest beyond it. A client that
 * floods faster than the tick drains loses its oldest samples and recovers
 * through ordinary reconciliation (the next ack rebases it). */
const DEFAULT_QUEUE_CAP = 1024;

/**
 * Create the authoritative command processor for one smoothed topic.
 *
 * @param {{
 *   apply: (state: any, command: any, ctx: { firstTime: boolean, rng: any, key: string | null }) => any,
 *   onMissing?: (state: any, lastCommand: any) => any,
 *   queueCap?: number,
 *   validateCommand?: (command: unknown) => boolean,
 *   maxCommandsPerTick?: number,
 *   metrics?: { counter: (name: string, help: string, labelNames?: string[]) => { inc: (labels?: Record<string, string>, value?: number) => void } },
 *   onEvict?: (key: string, count: number, reason: 'client' | 'server') => void
 * }} options caller-resolved hooks and queue bound; an explicit command
 *   budget must be a positive integer.
 */
export function createSmoothAuthority(options) {
	options = readPluginOptions(options ?? {}, {
		factory: 'createSmoothAuthority', types: 'SmoothAuthorityOptions in svelte-adapter-uws/plugins/smooth', known: AUTHORITY_OPTION_KEYS
	});
	if (typeof options.apply !== 'function') throw new Error('smooth: apply must be a function');
	if (options.onMissing !== undefined && typeof options.onMissing !== 'function') throw new Error('smooth: onMissing must be a function');
	if (options.queueCap !== undefined && (!Number.isInteger(options.queueCap) || options.queueCap < 1)) throw new Error('smooth: queueCap must be a positive integer');
	const validateCommand = options.validateCommand;
	if (validateCommand !== undefined && typeof validateCommand !== 'function') throw new Error('smooth: validateCommand must be a function');
	const onEvict = options.onEvict;
	if (onEvict !== undefined && typeof onEvict !== 'function') throw new Error('smooth: onEvict must be a function');
	const metrics = options.metrics;
	if (metrics !== undefined && (metrics === null || (typeof metrics !== 'object' && typeof metrics !== 'function') || typeof metrics.counter !== 'function')) {
		throw new Error('smooth: metrics must provide a counter(name, help, labelNames) function');
	}
	const configuredLimit = options.maxCommandsPerTick;
	if (configuredLimit !== undefined && (!Number.isInteger(configuredLimit) || configuredLimit < 1)) {
		throw new Error('maxCommandsPerTick must be an integer greater than or equal to 1');
	}
	const maxCommandsPerTick = configuredLimit === undefined ? Infinity : configuredLimit;
	const apply = options.apply;
	const onMissing = options.onMissing;
	const queueCap = options.queueCap ?? DEFAULT_QUEUE_CAP;

	const metricTarget = metrics === undefined ? undefined : pluginMetricRegistry(metrics);
	const mEvicted = metricTarget?.counter(
		'smooth_commands_evicted_total',
		'Smooth authority queued commands evicted at queueCap by queue',
		['queue']
	);

	let clientEvictedTotal = 0;
	let serverEvictedTotal = 0;
	let onEvictErrorsTotal = 0;

	/**
	 * @type {Map<string, {
	 *   key: string,
	 *   state: any,
	 *   ws: any,
	 *   queue: Array<{ id: number, cmd: any }>,
	 *   serverQueue?: Array<{ id: number, cmd: any }>,
	 *   lastAckedId: number,
	 *   lastAcceptedCmdId: number,
	 *   lastCommand: any,
	 *   active: boolean,
	 *   clientEvicted: number,
	 *   serverEvicted: number,
	 *   _update: { key: string, state: any, ws: any, commanded: boolean },
	 *   _ack: { key: string, ws: any, id: number, state: any }
	 * }>}
	 */
	const entities = new Map();

	/**
	 * Reverse index from socket (or sentinel owner value) to entity key(s) so
	 * `removeWs(ws)` removes only the entities owned by `ws` in O(k) instead of
	 * scanning all live entities. Stores a bare `string` key in the common
	 * 1-entity-per-socket case (zero `Set` allocation per player) and promotes
	 * to a `Set<string>` only when a second distinct key binds to the same owner.
	 * `NaN` owners are never indexed because `NaN === NaN` is false under strict
	 * equality.
	 * @type {Map<any, string | Set<string>>}
	 */
	const keysByWs = new Map();

	/**
	 * @param {any} ws
	 * @param {string} key
	 */
	function linkWsKey(ws, key) {
		if (ws !== ws) return;
		const existing = keysByWs.get(ws);
		if (existing === undefined) {
			keysByWs.set(ws, key);
		} else if (typeof existing === 'string' || !(existing instanceof Set)) {
			if (existing !== key) keysByWs.set(ws, new Set([existing, key]));
		} else {
			existing.add(key);
		}
	}

	/**
	 * @param {any} ws
	 * @param {string} key
	 */
	function unlinkWsKey(ws, key) {
		if (ws !== ws) return;
		const existing = keysByWs.get(ws);
		if (existing === undefined) return;
		if (existing === key) {
			keysByWs.delete(ws);
		} else if (existing instanceof Set) {
			existing.delete(key);
			if (existing.size === 0) {
				keysByWs.delete(ws);
			} else if (existing.size === 1) {
				for (const remaining of existing) {
					keysByWs.set(ws, remaining);
					break;
				}
			}
		}
	}

	/**
	 * Release cached references on an entity's reusable drain slots so stale
	 * state or socket objects are never retained past a tick where the entity
	 * did not emit.
	 * @param {{ _update: { state: any, ws: any }, _ack: { state: any, ws: any } }} e
	 */
	function clearEntitySlots(e) {
		e._update.state = undefined;
		e._update.ws = null;
		e._ack.state = undefined;
		e._ack.ws = null;
	}

	// Reusable tick work arrays. Only explicit reuse exposes these slots.
	// Overwrite by index and truncate once at the end so steady-state
	// ticks keep the arrays' backing stores.
	/** @type {Array<{ key: string, state: any, ws: any, commanded: boolean }>} */
	const scratchUpdates = [];
	/** @type {Array<{ key: string, ws: any, id: number, state: any }>} */
	const scratchAcks = [];
	/** @type {Array<{ type: string, key: string, data: any, id: number, opts: any, ws: any, commanded: boolean }>} */
	const scratchEvents = [];
	const scratchResult = { updates: scratchUpdates, acks: scratchAcks, events: scratchEvents, idle: true };
	let draining = false;
	let currentEntity = null;
	const suspendedEntities = new Set();

	/**
	 * Record an eviction after the queue mutation has settled. Only invoked on
	 * the cold eviction path so the steady-state hot path stays branch-cheap.
	 * @param {string} key
	 * @param {{ clientEvicted: number, serverEvicted: number }} e
	 * @param {'client' | 'server'} reason
	 * @param {number} count
	 */
	function recordEviction(key, e, reason, count) {
		if (reason === 'client') {
			e.clientEvicted += count;
			clientEvictedTotal += count;
			if (mEvicted !== undefined) mEvicted.inc({ queue: 'client' }, count);
		} else {
			e.serverEvicted += count;
			serverEvictedTotal += count;
			if (mEvicted !== undefined) mEvicted.inc({ queue: 'server' }, count);
		}
		if (onEvict !== undefined) {
			try {
				containRejection(onEvict(key, count, reason), () => { onEvictErrorsTotal++; });
			} catch {
				onEvictErrorsTotal++;
			}
		}
	}

	let rng = createSharedRandom();
	const ctx = { firstTime: true, rng, key: null };

	// Discrete-event channel. The developer's `apply` may call
	// `ctx.emitEvent(type, payload, opts?)` to fire a one-shot action (a shot, a
	// hit) that is NOT part of the reconciled continuous state. The authority
	// applies each command exactly once (firstTime is always true here), so it
	// emits unconditionally; the predicting client gates the same call on
	// `firstTime` so a reconciliation replay never re-fires it. Events accumulate
	// in this per-tick sink during `apply` and `drain()` moves them into the tick
	// result tagged with the owning `ws`, then clears it - nothing publishes
	// mid-drain. The default correlation key is `<commandId>:<ordinal>`, computed
	// from the SAME command id and per-command emit ordinal on both sides, so the
	// client's optimistic event and this authoritative copy share a key with zero
	// coordination (an explicit `opts.key` overrides it).
	let eventSink = [];
	let currentId = 0;
	let eventOrdinal = 0;
	// Server-initiated commands (ctx.applyTo, e.g. a lag-compensated hit applying
	// damage) use a descending id space so their rng reseed and default event keys
	// never collide with a client's ascending command ids.
	let serverId = 0;
	ctx.emitEvent = (type, data, opts) => {
		const key = opts && opts.key != null ? String(opts.key) : currentId + ':' + eventOrdinal;
		eventOrdinal++;
		// Complete attribution after apply returns, then move this same event
		// into the result instead of allocating a second event object.
		eventSink.push({ type: String(type), key, data, id: currentId, opts: opts || null, ws: null, commanded: false });
		return key;
	};

	return {
		/**
		 * Bind (or re-bind) an entity to its owning connection, creating it
		 * with `initialState` on first sight. A new socket for an existing
		 * key starts a fresh command stream: the queue drops and the ack
		 * watermark resets. `opts.active` creates the entity ACTIVE, so
		 * `onMissing` drives it from its first tick without ever seeing a
		 * command - the server-entity (simulated / NPC) spawn path; the
		 * default stays false so a joined-but-idle client entity costs no
		 * onMissing calls until its first command.
		 * @param {string} key @param {any} ws @param {any} initialState
		 * @param {{ active?: boolean }} [opts]
		 * @returns {{ state: any, lastAckedId: number }}
		 */
		ensure(key, ws, initialState, opts) {
			let e = entities.get(key);
			if (e === undefined) {
				e = {
					key,
					state: initialState,
					ws,
					queue: [],
					serverQueue: undefined,
					lastAckedId: 0,
					lastAcceptedCmdId: -1,
					lastCommand: undefined,
					active: opts !== undefined && opts.active === true,
					clientEvicted: 0,
					serverEvicted: 0,
					_update: { key, state: undefined, ws: null, commanded: false },
					_ack: { key, ws: null, id: 0, state: undefined }
				};
				detachName(key);
				entities.set(key, e);
				linkWsKey(ws, key);
			} else if (e.ws !== ws) {
				unlinkWsKey(e.ws, key);
				e.ws = ws;
				linkWsKey(ws, key);
				e.queue.length = 0;
				e.lastAckedId = 0;
				e.lastAcceptedCmdId = -1;
				// Detach fresh slots instead of mutating the previous ones in place, so
				// a rebind while the caller is still consuming the current tick's result
				// never blanks out live updates/acks while immediately dropping old refs on `e`.
				e._update = { key, state: undefined, ws: null, commanded: false };
				e._ack = { key, ws: null, id: 0, state: undefined };
			}
			return { state: e.state, lastAckedId: e.lastAckedId };
		},

		/**
		 * Queue commands for the next tick. Unknown keys are ignored (the
		 * sync request creates the entity before its first command). Returns
		 * true when anything was queued - the caller's cue to arm its tick.
		 * A command whose id is not above the binding's last accepted id is
		 * dropped; a rebind of the key to another socket resets that counter.
		 * When `ws` is given, the commands are refused unless that socket owns
		 * the entity, so a client cannot drive another client's entity.
		 * @param {string} key
		 * @param {Array<{ id: number, cmd: any }>} commands
		 * @param {any} [ws]
		 * @returns {boolean}
		 */
		enqueue(key, commands, ws) {
			const e = entities.get(key);
			if (e === undefined || !Array.isArray(commands)) return false;
			if (ws !== undefined && e.ws !== ws) return false;
			const len = commands.length;
			if (len === 0) return false;
			// Only the newest `queueCap` entries of an oversized batch can
			// survive, so older entries are never even examined, and eviction
			// of existing entries happens in ONE bulk drop - the per-call cost
			// is bounded by the cap, never by the (client-controlled) batch
			// length times the cap.
			const start = len > queueCap ? len - queueCap : 0;
			const accepted = validateCommand === undefined ? null : [];
			const ownerWs = e.ws;
			let watermark = e.lastAcceptedCmdId;
			let incoming = 0;
			for (let i = start; i < len; i++) {
				const c = commands[i];
				if (!c || typeof c.id !== 'number' || !Number.isSafeInteger(c.id) || c.id <= watermark) continue;
				if (accepted !== null) {
					try {
						const verdict = validateCommand(c.cmd);
						if (verdict !== true) {
							// Validation is synchronous. Observe a returned promise's
							// rejection even though its command cannot be admitted.
							containRejection(verdict, () => {});
							continue;
						}
					} catch { continue; }
					if (entities.get(key) !== e || e.ws !== ownerWs) return false;
					if (c.id <= e.lastAcceptedCmdId) continue;
					accepted.push(c);
				}
				watermark = c.id;
				incoming++;
			}
			// Guard against re-entrant removal, socket rebind, or watermark advance inside validateCommand.
			if (accepted !== null) {
				if (entities.get(key) !== e || e.ws !== ownerWs) return false;
				const floor = e.lastAcceptedCmdId;
				let kept = 0;
				for (let i = 0; i < accepted.length; i++) {
					if (accepted[i].id > floor) accepted[kept++] = accepted[i];
				}
				accepted.length = kept;
				incoming = kept;
			}
			if (incoming === 0) {
				if (start > 0) recordEviction(key, e, 'client', start);
				return false;
			}
			const overflow = e.queue.length + incoming - queueCap;
			const spliced = overflow > 0 ? e.queue.splice(0, overflow).length : 0;
			if (accepted !== null) {
				for (const c of accepted) e.queue.push(c);
				const lastId = accepted[accepted.length - 1].id;
				if (lastId > e.lastAcceptedCmdId) e.lastAcceptedCmdId = lastId;
			} else {
				let pushWatermark = e.lastAcceptedCmdId;
				for (let i = start; i < len; i++) {
					const c = commands[i];
					if (c && typeof c.id === 'number' && Number.isSafeInteger(c.id) && c.id > pushWatermark) {
						pushWatermark = c.id;
						e.queue.push(c);
					}
				}
				e.lastAcceptedCmdId = pushWatermark;
			}
			const evicted = start + spliced;
			if (evicted > 0) recordEviction(key, e, 'client', evicted);
			return true;
		},

		/**
		 * Apply a SERVER-INITIATED command to an entity (e.g. a lag-compensated
		 * hit applying damage to a victim the shooter never commanded). It runs
		 * through the same pure `apply` on the next `drain()` but - unlike a
		 * client command - produces NO acknowledgement and a NON-COMMANDED update,
		 * so the victim (who may not be commanding at all) still receives the
		 * change. This is the `onMissing` delivery polarity: a server-side mutation
		 * the owner did not initiate must reach the owner's broadcast. Unknown keys
		 * are ignored (the victim may have left). Returns true when queued - the
		 * caller's cue to arm the tick. The injected command gets a descending
		 * server id so its rng reseed and default event keys never collide with the
		 * victim's own ascending command ids, and it never bumps `lastAckedId`.
		 * @param {string} key @param {any} cmd
		 * @returns {boolean}
		 */
		inject(key, cmd) {
			const e = entities.get(key);
			if (e === undefined) return false;
			if (e.serverQueue === undefined) e.serverQueue = [];
			// Same drop-oldest flood bound as the command queue.
			let evicted = false;
			if (e.serverQueue.length >= queueCap) {
				e.serverQueue.shift();
				evicted = true;
			}
			serverId -= 1;
			e.serverQueue.push({ id: serverId, cmd });
			if (evicted) recordEviction(key, e, 'server', 1);
			return true;
		},

		/**
		 * REPLACE an entity's authoritative state from server logic (a teleport,
		 * a respawn, a scripted placement) - the discontinuous counterpart of
		 * `inject`, which routes through `apply`. The entity wakes (`active`), so
		 * `onMissing` continues from the new state (a resting entity that stays
		 * at rest re-rests in one tick). The caller owns broadcasting the change
		 * for THIS tick (it runs post-drain, so the next drain's change-detection
		 * baseline is the already-broadcast state - no duplicate update). Never
		 * touches the queue, the ack watermark, or `lastCommand`. Unknown keys
		 * are ignored (false).
		 *
		 * The replacement reaches subscribers as an ordinary update on the
		 * ordinary cadence, so nothing on the wire marks it as discontinuous.
		 * Rendering it as a jump rather than a slide across the map is the
		 * client channel's `snapSpeedPerSec`, which detects it from the entity's
		 * own motion by default - if a placement ever renders as a streak, that
		 * is the knob it belongs to.
		 * @param {string} key @param {any} state
		 * @returns {boolean}
		 */
		set(key, state) {
			const e = entities.get(key);
			if (e === undefined) return false;
			e.state = state;
			e.active = true;
			return true;
		},

		/**
		 * Run one authoritative tick: drain each entity's permitted prefix in order
		 * through `apply`, advance command-less active entities through
		 * `onMissing`, and report what changed.
		 *
		 * Each update carries `commanded`: true when the change came from the
		 * owner's own commands (the acknowledgement is the owner's copy, so a
		 * broadcast may exclude the owner), false when it came from
		 * `onMissing` (server-side motion the owner did NOT initiate - it
		 * produces no acknowledgement, so the owner must receive the
		 * broadcast or render a frozen entity everyone else sees gliding).
		 *
		 * Returns fresh results by default. With `reuse: true`, treat the result,
		 * its arrays and their entries as read-only until the next drain. Copy
		 * anything you need to keep past that call. Re-entrant calls and
		 * `SmoothDrainError.partial` always return detached copies.
		 *
		 * @param {{ reuse?: boolean }} [options]
		 *
		 * @returns {{
		 *   updates: Array<{ key: string, state: any, ws: any, commanded: boolean }>,
		 *   acks: Array<{ key: string, ws: any, id: number, state: any }>,
		 *   events: Array<{ type: string, key: string, data: any, id: number, opts: any, ws: any, commanded: boolean }>,
		 *   idle: boolean
		 * }} `idle` is true when no entity has queued commands or live
		 *   `onMissing` motion left - the caller's cue to stop ticking. `events`
		 *   are the discrete one-shot actions emitted via `ctx.emitEvent` this
		 *   tick, each tagged with its owning `ws` so the broadcast can exclude
		 *   the author's already-predicted copy.
		 * @throws {SmoothDrainError} Contains the original thrown value as `cause`
		 *   and only committed updates, acknowledgements and events as `partial`.
		 */
		drain(options) {
			const reuse = options?.reuse === true;
			const reentrant = draining;
			if (entities.size === 0) {
				if (reentrant) return { updates: [], acks: [], events: [], idle: true };
				if (scratchUpdates.length !== 0) scratchUpdates.length = 0;
				if (scratchAcks.length !== 0) scratchAcks.length = 0;
				if (scratchEvents.length !== 0) scratchEvents.length = 0;
				if (reuse) {
					scratchResult.idle = true;
					return scratchResult;
				}
				return { updates: [], acks: [], events: [], idle: true };
			}

			let prevEventSink;
			let prevCtxKey;
			let prevCurrentId;
			let prevEventOrdinal;
			let prevRng;
			let prevEntity;
			let updates;
			let acks;
			let events;
			if (reentrant) {
				prevEventSink = eventSink;
				eventSink = [];
				prevCtxKey = ctx.key;
				prevCurrentId = currentId;
				prevEventOrdinal = eventOrdinal;
				// A nested drain may process other entities, but the caller still
				// owns its queue and the partially consumed command random stream.
				prevEntity = currentEntity;
				suspendedEntities.add(prevEntity);
				prevRng = rng;
				ctx.rng = rng = createSharedRandom();
				updates = [];
				acks = [];
				events = [];
			} else {
				draining = true;
				updates = scratchUpdates;
				acks = scratchAcks;
				events = scratchEvents;
			}

			let updateCount = 0;
			let ackCount = 0;
			let eventCount = 0;
			let idle = true;
			let failures;
			let completed = false;

			try {
				// Iterating `entities.values()` reads `e.key` directly without
				// allocating a `[key, e]` entry tuple per entity on every tick.
				const hadSlots = updates.length !== 0 || acks.length !== 0;
				for (const e of entities.values()) {
					if (!e.active && e.queue.length === 0 && !e.serverQueue?.length) {
						if (hadSlots) clearEntitySlots(e);
						continue;
					}
					if (reentrant && suspendedEntities.has(e)) continue;
					currentEntity = e;
					const key = e.key;
					// Attribution for this entity's applications (client-commanded and
					// server-injected alike): `apply` reads it as `ctx.key`.
					ctx.key = key;
					const before = e.state;
					let commanded = false;
					if (e.queue.length > 0) {
						let s = e.state;
						/** @type {number | null} */
						let cmdId = null;
						let cmd;
						// The default keeps its dynamic full-drain behavior. A bounded
						// tick owns its prefix before apply can enqueue more work, so
						// queueCap eviction can only change the waiting tail. When the
						// entire queue fits within the budget, detach it directly instead
						// of splicing.
						let queue;
						if (maxCommandsPerTick === Infinity) {
							queue = e.queue;
						} else if (e.queue.length <= maxCommandsPerTick) {
							queue = e.queue;
							e.queue = [];
						} else {
							queue = e.queue.splice(0, maxCommandsPerTick);
						}
						try {
							for (let i = 0; i < queue.length; i++) {
								const c = queue[i];
								cmdId = c.id;
								cmd = c.cmd;
								rng.reseed(cmdId);
								currentId = cmdId;
								eventOrdinal = 0;
								s = apply(s, cmd, ctx);
							}
						} catch (error) {
							if (eventSink.length !== 0) eventSink.length = 0;
							if (queue !== e.queue) {
								// State is committed only after the whole prefix succeeds.
								// Restore it for retry, subject to the usual drop-oldest cap;
								// callback side effects remain the caller's responsibility.
								e.queue = queue.concat(e.queue);
								const overflow = e.queue.length - queueCap;
								if (overflow > 0) {
									const spliced = e.queue.splice(0, overflow).length;
									if (spliced > 0) recordEviction(key, e, 'client', spliced);
								}
							}
							if (!reentrant) clearEntitySlots(e);
							(failures ??= []).push({ key, commandId: cmdId, cause: error });
							continue;
						}
						if (queue === e.queue) e.queue.length = 0;
						e.state = s;
						e.lastAckedId = /** @type {number} */ (cmdId);
						e.lastCommand = cmd;
						e.active = true;
						commanded = true;
						// Events accumulate in `eventSink` until the whole prefix commits,
						// so a throwing command never pollutes `events` and no-event ticks
						// skip `eventSink.length = 0` inside the hot command loop.
						if (eventSink.length !== 0) {
							const ws = e.ws;
							for (let j = 0; j < eventSink.length; j++) {
								const ev = eventSink[j];
								ev.ws = ws;
								ev.commanded = true;
								events[eventCount++] = ev;
							}
							eventSink.length = 0;
						}
					} else if (onMissing !== undefined && e.active === true) {
						let s;
						try { s = onMissing(e.state, e.lastCommand); }
						catch (error) {
							if (eventSink.length !== 0) eventSink.length = 0;
							if (!reentrant) clearEntitySlots(e);
							(failures ??= []).push({ key, commandId: null, cause: error });
							continue;
						}
						if (s === undefined || s === e.state) {
							e.active = false;
						} else {
							e.state = s;
						}
					} else {
						e.active = false;
					}
					// Server-initiated commands (ctx.applyTo) apply after the owner's own
					// commands so the acknowledgement below carries the final state (no
					// reconciliation flicker when a victim moves and is hit on the same
					// tick). They emit events to the owner too (commanded:false) and never
					// acknowledge: a still victim has no ack, so its update must reach it.
					let injected = false;
					const sq = e.serverQueue;
					if (sq !== undefined && sq.length > 0) {
						let s = e.state;
						/** @type {number | null} */
						let cmdId = null;
						try {
							for (let i = 0; i < sq.length; i++) {
								const c = sq[i];
								cmdId = c.id;
								rng.reseed(cmdId);
								currentId = cmdId;
								eventOrdinal = 0;
								s = apply(s, c.cmd, ctx);
							}
						} catch (error) {
							if (eventSink.length !== 0) eventSink.length = 0;
							// The owner or onMissing phase already committed. Expose its
							// result before stopping, without replaying it on the retry.
							if (commanded) {
								if (reentrant) {
									acks[ackCount++] = { key, ws: e.ws, id: e.lastAckedId, state: e.state };
								} else {
									const ack = e._ack;
									ack.ws = e.ws;
									ack.id = e.lastAckedId;
									ack.state = e.state;
									acks[ackCount++] = ack;
								}
							} else if (!reentrant) {
								e._ack.ws = null;
								e._ack.state = undefined;
							}
							if (e.state !== before) {
								if (reentrant) {
									updates[updateCount++] = { key, state: e.state, ws: e.ws, commanded };
								} else {
									const upd = e._update;
									upd.state = e.state;
									upd.ws = e.ws;
									upd.commanded = commanded;
									updates[updateCount++] = upd;
								}
							} else if (!reentrant) {
								e._update.ws = null;
								e._update.state = undefined;
							}
							(failures ??= []).push({ key, commandId: cmdId, cause: error });
							continue;
						}
						sq.length = 0;
						e.state = s;
						injected = true;
						if (eventSink.length !== 0) {
							const ws = e.ws;
							for (let j = 0; j < eventSink.length; j++) {
								const ev = eventSink[j];
								ev.ws = ws;
								events[eventCount++] = ev;
							}
							eventSink.length = 0;
						}
					}
					// The ack carries the FINAL state (including any injection), so the
					// owner reconciles to the truth in one step. The update is commanded
					// (owner-excluded) only when the owner commanded AND was not injected
					// into - an injected, non-commanding victim is delivered its update.
					if (commanded) {
						if (reentrant) {
							acks[ackCount++] = { key, ws: e.ws, id: e.lastAckedId, state: e.state };
						} else {
							const ack = e._ack;
							ack.ws = e.ws;
							ack.id = e.lastAckedId;
							ack.state = e.state;
							acks[ackCount++] = ack;
						}
					} else if (!reentrant) {
						e._ack.ws = null;
						e._ack.state = undefined;
					}
					if (e.state !== before) {
						const updCommanded = commanded && !injected;
						if (reentrant) {
							updates[updateCount++] = { key, state: e.state, ws: e.ws, commanded: updCommanded };
						} else {
							const upd = e._update;
							upd.state = e.state;
							upd.ws = e.ws;
							upd.commanded = updCommanded;
							updates[updateCount++] = upd;
						}
					} else if (!reentrant) {
						e._update.ws = null;
						e._update.state = undefined;
					}
					if (commanded || injected || e.active === true || e.queue.length > 0) idle = false;
				}
				if (reentrant) {
					completed = true;
					if (failures !== undefined) {
						throw new SmoothDrainError(failures[0].cause, { updates, acks, events, idle: false }, failures);
					}
					return { updates, acks, events, idle };
				}
				// Truncate once at the end rather than setting `.length = 0` at the
				// top of `drain()`, so steady-state ticks keep V8's backing store.
				if (updates.length !== updateCount) updates.length = updateCount;
				if (acks.length !== ackCount) acks.length = ackCount;
				if (events.length !== eventCount) events.length = eventCount;
				if (!reuse || failures !== undefined) {
					// Size the detached arrays once. Growing them incrementally costs
					// extra backing stores on busy ticks. Error snapshots always use
					// this path, even if the caller requested a borrowed view.
					const outUpdates = new Array(updateCount);
					for (let i = 0; i < updateCount; i++) {
						const u = updates[i];
						outUpdates[i] = { key: u.key, state: u.state, ws: u.ws, commanded: u.commanded };
						u.state = undefined;
						u.ws = null;
					}
					const outAcks = new Array(ackCount);
					for (let i = 0; i < ackCount; i++) {
						const a = acks[i];
						outAcks[i] = { key: a.key, ws: a.ws, id: a.id, state: a.state };
						a.state = undefined;
						a.ws = null;
					}
					const outEvents = new Array(eventCount);
					for (let i = 0; i < eventCount; i++) outEvents[i] = events[i];
					if (events.length !== 0) events.length = 0;
					completed = true;
					const result = { updates: outUpdates, acks: outAcks, events: outEvents, idle };
					if (failures !== undefined) {
						result.idle = false;
						throw new SmoothDrainError(failures[0].cause, result, failures);
					}
					return result;
				}
				scratchResult.idle = idle;
				completed = true;
				return scratchResult;
			} finally {
				if (reentrant) {
					suspendedEntities.delete(prevEntity);
					currentEntity = prevEntity;
					ctx.rng = rng = /** @type {ReturnType<typeof createSharedRandom>} */ (prevRng);
					eventSink = /** @type {any[]} */ (prevEventSink);
					ctx.key = /** @type {string | null} */ (prevCtxKey);
					currentId = /** @type {number} */ (prevCurrentId);
					eventOrdinal = /** @type {number} */ (prevEventOrdinal);
				} else {
					if (!completed) {
						// An unexpected throw can leave both newly written slots and
						// last tick's slots for entities the loop never reached.
						for (const e of entities.values()) clearEntitySlots(e);
						if (scratchUpdates.length !== 0) scratchUpdates.length = 0;
						if (scratchAcks.length !== 0) scratchAcks.length = 0;
						if (scratchEvents.length !== 0) scratchEvents.length = 0;
						if (eventSink.length !== 0) eventSink.length = 0;
					}
					ctx.key = null;
					currentEntity = null;
					draining = false;
				}
			}
		},

		/**
		 * Drop one entity (its owner left). Returns true when it existed.
		 * @param {string} key
		 */
		remove(key) {
			const e = entities.get(key);
			if (e === undefined) return false;
			unlinkWsKey(e.ws, key);
			entities.delete(key);
			return true;
		},

		/**
		 * Drop every entity owned by a closing connection.
		 * @param {any} ws
		 * @returns {string[]} the removed keys, for departure broadcasts
		 */
		removeWs(ws) {
			if (ws !== ws) return [];
			const existing = keysByWs.get(ws);
			if (existing === undefined) return [];
			keysByWs.delete(ws);
			if (typeof existing === 'string' || !(existing instanceof Set)) {
				return entities.delete(existing) ? [existing] : [];
			}
			const removed = [];
			for (const key of existing) {
				if (entities.delete(key)) removed.push(key);
			}
			return removed;
		},

		/**
		 * The catalog for a sync reply: every entity's authoritative state.
		 * @returns {Array<{ key: string, state: any }>}
		 */
		catalog() {
			const out = [];
			for (const [key, e] of entities) out.push({ key, state: e.state });
			return out;
		},

		/** One entity's record, or undefined. */
		get(key) {
			return entities.get(key);
		},

		/**
		 * Snapshot of queue-eviction accounting. With no argument, returns
		 * live entity count, authority-wide cumulative eviction totals (split
		 * by `client` and `server`), `onEvictErrorsTotal`, and per-entity
		 * eviction counts for every live entity. With `key`, returns that
		 * entity's `{ client, server, total }` eviction counts in O(1), or
		 * `undefined` when the entity is not live.
		 * @param {string} [key]
		 */
		stats(key) {
			if (key !== undefined) {
				const e = entities.get(key);
				if (e === undefined) return undefined;
				return {
					client: e.clientEvicted,
					server: e.serverEvicted,
					total: e.clientEvicted + e.serverEvicted
				};
			}
			/** @type {Record<string, { client: number, server: number, total: number }>} */
			const byEntity = {};
			for (const [k, e] of entities) {
				Object.defineProperty(byEntity, k, {
					value: {
						client: e.clientEvicted,
						server: e.serverEvicted,
						total: e.clientEvicted + e.serverEvicted
					},
					enumerable: true,
					configurable: true,
					writable: true
				});
			}
			return {
				entities: entities.size,
				evicted: {
					client: clientEvictedTotal,
					server: serverEvictedTotal,
					total: clientEvictedTotal + serverEvictedTotal
				},
				onEvictErrorsTotal,
				byEntity
			};
		},

		/** Number of live entities. */
		get size() {
			return entities.size;
		}
	};
}

/**
 * Build the smooth binary wire codec. Exported as a factory (the cursor
 * codec precedent) so every server-side consumer - and a future
 * cluster-backed variant - builds the IDENTICAL codec from one definition.
 * The per-connection dictionary state lives in the framework: publishWire /
 * sendWire run the per-subscriber encode against it and dispose it at close.
 *
 * Connections that advertised the codec's capability (`smooth.protocol:1`) get the dictionaried
 * binary wire; everyone else gets the JSON envelope (`onAttach` returning
 * null means no binary form exists for that connection - the smooth wire is
 * dictionary-only by design, so there is no stateless shared-encode tier).
 *
 * @param {{ binary?: boolean, timeSource?: () => number, encodeBinary?: ((state: any) => Uint8Array | null) | null }} [options]
 *   `binary: false` -> null (JSON for everyone). `timeSource` overrides the
 *   update-stamp clock (the deterministic harness injects here); defaults to
 *   the runtime's exact wall clock - NOT the 1s-cached `now()`, which would
 *   quantize every client's reconstructed time axis. Optional `encodeBinary`
 *   supplies raw binary state payloads.
 */
export function createSmoothWireCodec(options = {}) {
	options = readPluginOptions(options ?? {}, {
		factory: 'createSmoothWireCodec', types: 'createSmoothWireCodec options in svelte-adapter-uws/plugins/smooth', known: WIRE_OPTION_KEYS
	});
	assertBooleanOption('smooth: binary', options.binary);
	if (options.timeSource !== undefined && typeof options.timeSource !== 'function') throw new Error('smooth: timeSource must be a function');
	if (options.encodeBinary !== undefined && options.encodeBinary !== null && typeof options.encodeBinary !== 'function') {
		throw new Error('smooth: encodeBinary must be a function');
	}
	if (options.binary === false) return null;
	const timeSource = options.timeSource === undefined ? wallEpoch : options.timeSource;
	const capability = SMOOTH_CAPABILITY;
	const encodeBinary = options.encodeBinary ?? null;
	// All smooth topics on a socket share one dictionary per capability.
	// Bind the application's state encoder to each codec, so a topic cannot
	// inherit the first publisher's callback through that shared dictionary.
	/** @type {typeof encodeSmooth} */
	const encode = encodeBinary === null ? encodeSmooth
		: (event, data, state) => encodeSmoothInto(event, data, state, undefined, encodeBinary);
	/** @type {typeof encodeSmoothInto} */
	const write = encodeBinary === null ? encodeSmoothInto
		: (event, data, state, scratch) => encodeSmoothInto(event, data, state, scratch, encodeBinary);
	return {
		capability,
		schemaVersion: SMOOTH_SCHEMA_VERSION,
		canEncode: canEncodeSmooth,
		[FRAME_ENCODER]: { encode, write },
		encode,
		state: {
			onAttach(ws) {
				let caps;
				try {
					caps = ws.getUserData()[WS_CAPS];
				} catch {
					return null;
				}
				if (!caps || !caps.has(capability)) return null;
				return new SmoothEncodeDict(timeSource);
			},
			onDetach(ws, state) {
				if (!state) return;
				if (state.byKey) state.byKey.clear();
				// Release the field-delta state too (the field-name dictionary, the
				// per-key baseline the delta encoded against, the per-field
				// temporal stream slots, and the repeat-set field lists).
				if (state.fields && state.fields.byKey) state.fields.byKey.clear();
				if (state.baseline) state.baseline.clear();
				if (state.slots) state.slots.clear();
				if (state.lastNum) state.lastNum.clear();
				if (typeof state.resetAck === 'function') state.resetAck();
			}
		}
	};
}

/** Alias for {@link createSmoothWireCodec}. */
export const smoothWireCodec = createSmoothWireCodec;

/**
 * Build a stateful `smooth.command:2` binary ingress handler suitable for
 * {@link registerIngress}. Each bound connection receives its own
 * `createCommandV2DecoderState()` via `state.onAttach` / `state.create` so
 * consecutive ordered batches decode 1-byte command-id deltas and reset
 * cleanly on re-bind or close.
 *
 * Sub-ops route to `onBatch` (or directly into `authority.enqueue` when
 * `authority` is supplied), `onCenter`, `onCenterClear`, and `onAction`.
 *
 * @param {{
 *   bind?: (ws: any, target: any, platform: any) => boolean,
 *   onBatch?: (ws: any, target: any, msg: { op: 'batch', entries: Array<{ id: number, input: any }>, absolute: boolean }, platform: any, seq: number, sendControl: (ws: any, payload: string) => unknown) => unknown,
 *   onCenter?: (ws: any, target: any, msg: { op: 'center', x: number, y: number }, platform: any, seq: number, sendControl: (ws: any, payload: string) => unknown) => unknown,
 *   onCenterClear?: (ws: any, target: any, msg: { op: 'center-clear' }, platform: any, seq: number, sendControl: (ws: any, payload: string) => unknown) => unknown,
 *   onAction?: (ws: any, target: any, msg: { op: 'action', id?: number, x?: number, y?: number, angle?: number, data?: any }, platform: any, seq: number, sendControl: (ws: any, payload: string) => unknown) => unknown,
 *   authority?: { enqueue: (key: string, commands: Array<{ id: number, cmd: any }>, ws?: any) => boolean },
 *   resolveKey?: (ws: any, target: any, platform: any) => string | null | undefined,
 *   unpackCommand?: (input: any) => any
 * }} [options]
 */
export function smoothCommandV2IngressCodec(options = {}) {
	options = readPluginOptions(options ?? {}, {
		factory: 'smoothCommandV2IngressCodec',
		types: 'SmoothCommandV2IngressOptions in svelte-adapter-uws/plugins/smooth',
		known: COMMAND_V2_INGRESS_OPTION_KEYS
	});
	const { bind, onBatch, onCenter, onCenterClear, onAction, authority, resolveKey, unpackCommand } = options;
	if (bind !== undefined && typeof bind !== 'function') throw new Error('smooth: bind must be a function');
	if (onBatch !== undefined && typeof onBatch !== 'function') throw new Error('smooth: onBatch must be a function');
	if (onCenter !== undefined && typeof onCenter !== 'function') throw new Error('smooth: onCenter must be a function');
	if (onCenterClear !== undefined && typeof onCenterClear !== 'function') throw new Error('smooth: onCenterClear must be a function');
	if (onAction !== undefined && typeof onAction !== 'function') throw new Error('smooth: onAction must be a function');
	if (authority !== undefined && (authority === null || typeof authority !== 'object' || typeof authority.enqueue !== 'function')) {
		throw new Error('smooth: authority must provide an enqueue(key, commands) function');
	}
	if (resolveKey !== undefined && typeof resolveKey !== 'function') throw new Error('smooth: resolveKey must be a function');
	if (unpackCommand !== undefined && typeof unpackCommand !== 'function') throw new Error('smooth: unpackCommand must be a function');

	/** @type {{ kind: string, capability: string, schemaVersion: number, bind?: (ws: any, target: any, platform: any) => boolean, state: { onAttach: (ws?: any) => { prevCmdId: number, initialized: boolean }, create: () => { prevCmdId: number, initialized: boolean } }, decode: (payload: Uint8Array, schemaVersion?: number, seq?: number, state?: { prevCmdId: number, initialized: boolean } | null) => any, route: (ws: any, target: any, value: any, platform: any, seq: number, sendControl: (ws: any, payload: string) => unknown) => any }} */
	const handler = {
		kind: SMOOTH_COMMAND_V2_CAP,
		capability: SMOOTH_COMMAND_V2_CAP,
		schemaVersion: SMOOTH_COMMAND_V2_SCHEMA_VERSION,
		state: {
			onAttach: () => createCommandV2DecoderState(),
			create: createCommandV2DecoderState
		},
		decode(payload, schemaVersion, _seq, state) {
			const version = schemaVersion === undefined ? SMOOTH_COMMAND_V2_SCHEMA_VERSION : schemaVersion;
			return decodeSmoothCommandV2(payload, state, version);
		},
		route(ws, target, value, platform, seq, sendControl) {
			if (value === null || typeof value !== 'object') return;
			switch (value.op) {
				case 'batch':
					if (onBatch !== undefined) {
						return onBatch(ws, target, value, platform, seq, sendControl);
					}
					if (authority !== undefined) {
						const key = resolveKey !== undefined
							? resolveKey(ws, target, platform)
							: (typeof target === 'string' ? target : (target && typeof target.key === 'string' ? target.key : null));
						if (typeof key !== 'string' || key.length === 0) return;
						const entries = value.entries;
						const batch = new Array(entries.length);
						for (let i = 0; i < entries.length; i++) {
							const entry = entries[i];
							batch[i] = {
								id: entry.id,
								cmd: unpackCommand !== undefined ? unpackCommand(entry.input) : entry.input
							};
						}
						// The key comes from the client's bind target, so pass the sending
						// socket and let the authority refuse an entity it does not own.
						return authority.enqueue(key, batch, ws);
					}
					return;
				case 'center':
					if (onCenter !== undefined) return onCenter(ws, target, value, platform, seq, sendControl);
					return;
				case 'center-clear':
					if (onCenterClear !== undefined) return onCenterClear(ws, target, value, platform, seq, sendControl);
					return;
				case 'action':
					if (onAction !== undefined) return onAction(ws, target, value, platform, seq, sendControl);
					return;
			}
		}
	};
	if (bind !== undefined) handler.bind = bind;
	return handler;
}
