import type { SharedRandom } from './random.js';
import type { MetricsRegistry } from '../../index.js';

/** Queue class reported by smooth command evictions. */
export type SmoothEvictReason = 'client' | 'server';

/** Per-entity evicted-command counters split by queue. */
export interface SmoothEntityEvictionStats {
	/** Client-queued commands evicted at `queueCap` for this entity. */
	client: number;
	/** Server-injected commands evicted at `queueCap` for this entity. */
	server: number;
	/** Total commands evicted for this entity (`client + server`). */
	total: number;
}

/** Snapshot of smooth authority eviction accounting. */
export interface SmoothAuthorityStats {
	/** Current number of live entities. */
	entities: number;
	/** Cumulative commands evicted across the authority's lifetime (survives entity removal). */
	evicted: SmoothEntityEvictionStats;
	/** Number of `onEvict` invocations that threw (contained without breaking enqueue/inject/drain). */
	onEvictErrorsTotal: number;
	/** Per-entity eviction counts for currently live entities, keyed by entity key. */
	byEntity: Record<string, SmoothEntityEvictionStats>;
}

/** The apply context: stable across calls, fields swapped per application. */
export interface SmoothApplyContext {
	/**
	 * True only on a command's initial application (the client's first
	 * prediction and the server's one authoritative apply); false on every
	 * reconciliation replay. Guard one-shot side effects on it.
	 */
	firstTime: boolean;
	/**
	 * Deterministic generator reseeded from the command id before every
	 * application, so randomness drawn here is identical on prediction,
	 * replay, and authority. Never call `Math.random()` inside `apply`.
	 * The page knows these numbers before it sends a command, and a changed
	 * page can pick them. Draw what has value on the server: with svelte-realtime
	 * in `onTick`, `onHit` or a `live()` function.
	 */
	rng: SharedRandom;
	/**
	 * The key of the entity whose command is being applied - the handle an
	 * authoritative side effect attributes to (who fired the shot, whose
	 * action to log). The authority sets it for every application
	 * (client-commanded and server-injected alike); the predicting client
	 * reports its own entity key, null until the first sync reply announces
	 * it. Both sides see the same key for the same command, so an `apply`
	 * that reads it stays deterministic.
	 */
	key: string | null;
	/**
	 * Emit a discrete one-shot event (a shot, a hit) that is NOT part of the
	 * reconciled continuous state. It fires once - on a command's first
	 * application - and is automatically suppressed on the client's
	 * reconciliation replays, so the author sees it exactly once; the authority
	 * always emits. Returns the event's correlation key: the developer-supplied
	 * `opts.key`, else `<commandId>:<ordinal>` minted identically on both sides
	 * so the optimistic and authoritative copies of one event share a key.
	 * `toAuthor` / `global` / `topic` shape the broadcast fanout downstream.
	 */
	emitEvent(
		type: string,
		payload?: any,
		opts?: { key?: string | number; toAuthor?: boolean; global?: boolean; topic?: string }
	): string | undefined;
}

/**
 * The shared simulation step: runs verbatim on the client (prediction and
 * replay) and on the server (authority). Must be pure - treat `state` as
 * immutable and return the next state; returning the same reference means
 * "unchanged".
 */
export type SmoothApply<State = any, Command = any> = (
	state: State,
	command: Command,
	ctx: SmoothApplyContext
) => State;

// The SharedRandom contract and the createSharedRandom factory live in
// ./random.js (its own dependency-free subpath); the smooth server surface
// re-exports them so existing imports keep resolving.
export type { SharedRandom };
export { createSharedRandom } from './random.js';

export interface SmoothAuthorityOptions<State = any, Command = any> {
	/** The shared simulation step. */
	apply: SmoothApply<State, Command>;
	/**
	 * Per-tick continuation for an entity with no queued commands (a
	 * genuinely simulated entity keeps moving here). Runs only for an ACTIVE
	 * entity: activity starts with the entity's first command, an
	 * `ensure(..., { active: true })` spawn, or a server `set` - so a
	 * joined-but-idle client entity costs nothing here. Returning the same
	 * state reference (or undefined) signals rest; a resting entity stops
	 * costing ticks until it is next woken. Omitted = hold position.
	 */
	onMissing?: (state: State, lastCommand: Command | undefined) => State | undefined;
	/** Accept a client command payload before enqueue. Only literal true accepts;
	 * false or a thrown validation error skips this entry without evicting queued
	 * commands. Trusted inject() commands bypass this check.
	 */
	validateCommand?: (command: unknown) => boolean;
	/** Per-entity queue bound; oldest commands drop beyond it (default 1024). */
	queueCap?: number;
	/**
	 * Optional positive integer limit on client commands applied per entity per
	 * drain. The remaining tail stays queued in order; acknowledgements cover
	 * only applied commands. Omitted = drain all. The caller owns tick cadence;
	 * trusted server injections remain unpaced. queueCap still drops oldest.
	 */
	maxCommandsPerTick?: number;
	/**
	 * Optional Prometheus-style metrics registry (`platform.metrics` or any
	 * registry exposing `counter(name, help, labelNames)`). When set, evictions
	 * increment `smooth_commands_evicted_total{queue="client"|"server"}` in
	 * aggregate (never per-entity labels). Once the same registry is attached
	 * to the native runtime or test server, subsequent evictions also reach
	 * `platform.metricsSnapshot()`.
	 */
	metrics?: Pick<MetricsRegistry, 'counter'>;
	/**
	 * Optional callback invoked whenever queued commands are evicted at `queueCap`.
	 * `reason` is `'client'` for client-queue evictions (oversized `enqueue` batch,
	 * `enqueue` overflow, or bounded `drain` failure rollback) and `'server'` for
	 * server-injected `inject` queue evictions. An `onEvict` that throws or rejects is
	 * contained and counted in `stats().onEvictErrorsTotal`.
	 */
	onEvict?: (key: string, count: number, reason: SmoothEvictReason) => void;
}

/** Committed output from one authoritative tick, including entities after a failed callback. */
export interface SmoothDrainResult<State = any> {
	updates: Array<{ key: string; state: State; ws: any; commanded: boolean }>;
	acks: Array<{ key: string; ws: any; id: number; state: State }>;
	events: Array<{ type: string; key: string; data: any; id: number; opts: any; ws: any; commanded: boolean }>;
	idle: boolean;
}

/** Read-only tick view that expires at the next drain on this authority. */
export interface SmoothDrainView<State = any> {
	readonly updates: ReadonlyArray<Readonly<SmoothDrainResult<State>['updates'][number]>>;
	readonly acks: ReadonlyArray<Readonly<SmoothDrainResult<State>['acks'][number]>>;
	readonly events: ReadonlyArray<Readonly<SmoothDrainResult<State>['events'][number]>>;
	readonly idle: boolean;
}

/** The first failed callback for an entity during this drain. */
export interface SmoothDrainFailure {
	readonly key: string;
	/** Owner command id, negative server injection id, or null for onMissing. */
	readonly commandId: number | null;
	readonly cause: unknown;
}

/**
 * Synchronous drain failure. Publish `partial` through the same path as a
 * successful result, then handle `cause` according to the application's policy.
 * Failed batch output is excluded and retained commands can be retried. The
 * original thrown value is preserved as cause; it is never inspected or changed.
 */
export class SmoothDrainError<State = any> extends Error {
	constructor(cause: unknown, partial: SmoothDrainResult<State>, failures?: SmoothDrainFailure[]);
	readonly code: 'SMOOTH_DRAIN_FAILED';
	readonly cause: unknown;
	/** First failing entity, or null for a manually constructed error without details. */
	readonly key: string | null;
	readonly commandId: number | null;
	/** One non-enumerable list in entity processing order. */
	readonly failures: readonly SmoothDrainFailure[];
	/** Non-enumerable because results carry live sockets and application state. */
	readonly partial: SmoothDrainResult<State>;
}

export interface SmoothAuthority<State = any, Command = any> {
	/**
	 * Bind (or re-bind) an entity to its owning connection, creating it with
	 * `initialState` on first sight. A new socket for an existing key starts
	 * a fresh command stream (queue dropped, ack watermark reset).
	 * `opts.active` creates the entity ACTIVE so `onMissing` drives it from
	 * its first tick without ever seeing a command - the server-entity
	 * (simulated / NPC) spawn path. Default false: a joined-but-idle client
	 * entity costs no onMissing calls until its first command.
	 */
	ensure(key: string, ws: any, initialState: State, opts?: { active?: boolean }): { state: State; lastAckedId: number };
	/**
	 * Queue commands for the next tick; true when anything was queued.
	 * Command ids must increase per binding: a command whose id is not above
	 * the binding's last accepted id is dropped, and binding the key to a new
	 * socket (`ensure` with another `ws`) resets that counter. When `ws` is
	 * given, the commands are refused unless that socket owns the entity.
	 */
	enqueue(key: string, commands: Array<{ id: number; cmd: Command }>, ws?: any): boolean;
	/**
	 * Apply a server-initiated command to an entity (e.g. a lag-compensated hit
	 * applying damage). Runs through the same `apply` on the next `drain()` but
	 * produces NO acknowledgement and a non-commanded update, so a victim that is
	 * not commanding still receives the change. True when queued (unknown key =>
	 * false). The injected command never bumps the entity's ack watermark.
	 */
	inject(key: string, cmd: Command): boolean;
	/**
	 * REPLACE an entity's authoritative state from server logic (a teleport, a
	 * respawn) - the discontinuous counterpart of `inject`, which routes through
	 * `apply`. Wakes the entity so `onMissing` continues from the new state. The
	 * caller owns broadcasting the change for the current tick (it is meant to
	 * run post-drain; the next drain's change-detection baseline is then the
	 * already-broadcast state). Never touches the queue, the ack watermark, or
	 * `lastCommand`. False for an unknown key.
	 *
	 * The replacement travels as an ordinary update on the ordinary cadence, so
	 * nothing on the wire marks it as discontinuous: rendering it as a jump
	 * rather than a slide across the map is the client channel's
	 * `snapSpeedPerSec`, which detects it from the entity's own motion by
	 * default. If a placement ever renders as a streak, that is the knob.
	 */
	set(key: string, state: State): boolean;
	/**
	 * Run one authoritative tick, retaining commands beyond maxCommandsPerTick.
	 * The caller publishes `updates` (excluding
	 * each entity's owner for commanded updates) and sends each ack to its
	 * owner after this returns.
	 *
	 * By default the result, arrays and entries are fresh and safe to retain.
	 * With `reuse: true` the authority lends a read-only view until its next
	 * drain. Copy any arrays and entries you need to keep across that call.
	 * Re-entrant drains and `SmoothDrainError.partial` always stay detached.
	 *
	 * A failed callback throws SmoothDrainError: publish its committed `partial`
	 * result once before handling its original `cause`. Do not call drain again
	 * to recover that output. Failed batches stay queued; callback side effects
	 * are not rolled back, so apply must continue to return immutable state.
	 */
	drain(options?: { reuse?: false }): SmoothDrainResult<State>;
	/** Opt into the authority's read-only, reusable tick view. */
	drain(options: { reuse?: boolean }): SmoothDrainView<State>;
	/** Drop one entity. True when it existed. */
	remove(key: string): boolean;
	/** Drop every entity owned by a closing connection; returns their keys. */
	removeWs(ws: any): string[];
	/** Every entity's authoritative state, for a sync reply. */
	catalog(): Array<{ key: string; state: State }>;
	/** One entity's record, or undefined. */
	get(key: string): { state: State; ws: any; lastAckedId: number; clientEvicted: number; serverEvicted: number } | undefined;
	/**
	 * Snapshot of queue-eviction accounting across the authority (no argument)
	 * or for a single live entity (`key`, returning `undefined` when absent).
	 */
	stats(): SmoothAuthorityStats;
	stats(key: string): SmoothEntityEvictionStats | undefined;
	/** Number of live entities. */
	readonly size: number;
}

/**
 * Create the authoritative command processor for one smoothed topic: the
 * server-side half of the prediction/reconciliation contract. Pure with
 * respect to time and transport - the caller owns the tick cadence and
 * delivers the drain result.
 */
export function createSmoothAuthority<State = any, Command = any>(
	options: SmoothAuthorityOptions<State, Command>
): SmoothAuthority<State, Command>;

/** Options for {@link createSmoothWireCodec}. */
export interface SmoothWireCodecOptions {
	/** Set to `false` to disable binary frames (JSON for everyone). */
	binary?: boolean;
	/** Override the update-stamp clock (deterministic harnesses). */
	timeSource?: () => number;
	/**
	 * Optional raw binary state encoder (`state -> Uint8Array | null`).
	 * Returning a non-empty `Uint8Array` (<= 1 MiB) emits `OP_STATE_BINARY` /
	 * `ACK_SUB_BINARY` / `BATCH_SUB_BINARY` with zero JSON serialization;
	 * returning `null` or `undefined` falls back to `OP_XY` / `OP_STATE_DELTA` /
	 * `OP_STATE`.
	 */
	encodeBinary?: ((state: unknown) => Uint8Array | null) | null;
}

/**
 * Build the smooth binary wire codec (`smooth.protocol:1`). Hand it to
 * `platform.publishWire` /
 * `platform.sendWire`; connections that advertised the capability get the
 * dictionaried binary wire, everyone else gets the JSON envelope.
 * `binary: false` returns null (JSON for everyone); `timeSource` overrides
 * the update-stamp clock (deterministic harnesses).
 */
export function createSmoothWireCodec(options?: SmoothWireCodecOptions): {
	capability: string;
	schemaVersion: number;
	/**
	 * Pure O(1) pre-filter: returning `false` guarantees `encode(event, data, state)`
	 * returns `null` for every connection state (regardless of `schemaVersion` or
	 * dictionary state), letting `publishWire` / `publishWireBatch` skip the
	 * per-connection stateful walk and fan out via a single native JSON publish.
	 */
	canEncode: (event: string, data: unknown) => boolean;
	encode: (event: string, data: any, state?: any) => Uint8Array | null;
	state: { onAttach(ws: any): any; onDetach(ws: any, state: any): void };
} | null;

/** Alias for {@link createSmoothWireCodec}. */
export const smoothWireCodec: typeof createSmoothWireCodec;

/**
 * Pure O(1) predicate matching `encodeSmooth`: returns `false` only when
 * `encodeSmooth(event, data, state)` is guaranteed to return `null` for every
 * connection state (regardless of `schemaVersion` or dictionary state).
 */
export function canEncodeSmooth(event: string, data: unknown): boolean;

/** Negotiated capability token for the smooth binary wire (`'smooth.protocol:1'`). */
export const SMOOTH_CAPABILITY: string;

/** 1-byte in-frame schema version for the smooth wire (`1`). */
export const SMOOTH_SCHEMA_VERSION: number;

/** Maximum byte length for a raw binary state payload (`1_048_576`). */
export const MAX_BINARY_STATE_BYTES: number;

export const OP_STATE: 1;
export const OP_XY: 2;
export const OP_ACK: 3;
export const OP_REMOVE: 4;
export const OP_STATE_DELTA: 5;
export const OP_STATE_DELTA_SAME: 6;
export const OP_UPDATE_BATCH: 7;
export const OP_STATE_BINARY: 8;

export const BATCH_SUB_STATE: 1;
export const BATCH_SUB_XY: 2;
export const BATCH_SUB_REMOVE: 4;
export const BATCH_SUB_DELTA: 5;
export const BATCH_SUB_DELTA_SAME: 6;
export const BATCH_SUB_BINARY: 8;

export const ACK_SUB_XY: 0;
export const ACK_SUB_JSON: 1;
export const ACK_SUB_VALUE: 2;
export const ACK_SUB_DELTA: 3;
export const ACK_SUB_BINARY: 4;

export const ACK_FLAG_ID_DELTA: 1;
export const ACK_FLAG_T_DELTA: 2;

/** The internal topic-name prefix smoothed entity topics ride on (`__smooth:`). */
export const SMOOTH_TOPIC_PREFIX: string;

/**
 * Ingress kind for the client->server smooth COMMAND wire (the `0x03` ingress
 * frame). A consumer (svelte-realtime) registers a route for this kind and the
 * client binds its command channel under it. Independent of
 * `SMOOTH_CAPABILITY` (a different direction and codec).
 */
export const SMOOTH_COMMAND_CAPABILITY: string;

/** 1-byte in-frame schema version for the smooth command (ingress) wire. */
export const SMOOTH_COMMAND_SCHEMA_VERSION: number;

/**
 * Decode a smooth command ingress payload back into the `Array<{ id, cmd }>`
 * batch the JSON volatile-RPC path would deliver to `authority.enqueue`.
 * Returns `null` on an unknown schema version or a malformed / truncated frame.
 */
export function decodeSmoothCommandBatch(
	payload: Uint8Array,
	schemaVersion?: number
): Array<{ id: number; cmd: unknown }> | null;

/** Ingress kind / capability for smooth command wire v2 (`'smooth.command:2'`). */
export const SMOOTH_COMMAND_V2_CAP: 'smooth.command:2';

/** Alias for {@link SMOOTH_COMMAND_V2_CAP}. */
export const SMOOTH_COMMAND_V2_CAPABILITY: 'smooth.command:2';

/** 1-byte in-frame schema version for the smooth command v2 (ingress) wire (`2`). */
export const SMOOTH_COMMAND_V2_SCHEMA_VERSION: 2;

/** Defensive ceiling on decoded collection lengths in smooth command v2 (`65536`). */
export const SMOOTH_COLLECTION_MAX: number;

/** Smooth command v2 sub-op: bundled command batch (`0x01`). */
export const CMD_OP_BATCH: 1;

/** Smooth command v2 sub-op: interest center update (`0x02`). */
export const CMD_OP_CENTER: 2;

/** Smooth command v2 sub-op: interest center clear (`0x03`). */
export const CMD_OP_CENTER_CLEAR: 3;

/** Smooth command v2 sub-op: application-defined action (`0x04`). */
export const CMD_OP_ACTION: 4;

/** Batch flag bit 0: first entry `cmdId` is encoded as an absolute varint (`0x01`). */
export const CMD_FLAG_ABSOLUTE: 1;

/** Action flag bit 0: optional `id:varint` is present (`0x01`). */
export const CMD_ACTION_FLAG_ID: 1;

/** Action flag bit 1: optional `x:f32 BE, y:f32 BE` coordinates are present (`0x02`). */
export const CMD_ACTION_FLAG_XY: 2;

/** Action flag bit 2: optional `angle:f32 BE` is present (`0x04`). */
export const CMD_ACTION_FLAG_ANGLE: 4;

/** Action flag bit 3: optional `data:wire-value` payload is present (`0x08`). */
export const CMD_ACTION_FLAG_DATA: 8;

/** Per-binding stateful command-id delta tracking state for `smooth.command:2`. */
export interface SmoothCommandV2State {
	prevCmdId: number;
	initialized: boolean;
}

/** One entry in a `smooth.command:2` batch. */
export interface SmoothCommandV2BatchEntry<Input = any> {
	id: number;
	input: Input;
}

/** Input entry accepted when encoding a `smooth.command:2` batch (`input` or `cmd`). */
export type SmoothCommandV2BatchInputEntry<Input = any> =
	| { id: number; input: Input }
	| { id: number; cmd: Input };

/** Decoded `CMD_OP_BATCH` message. */
export interface SmoothCommandV2BatchMessage<Input = any> {
	op: 'batch';
	entries: Array<SmoothCommandV2BatchEntry<Input>>;
	absolute: boolean;
}

/** Decoded `CMD_OP_CENTER` message. */
export interface SmoothCommandV2CenterMessage {
	op: 'center';
	x: number;
	y: number;
}

/** Decoded `CMD_OP_CENTER_CLEAR` message. */
export interface SmoothCommandV2CenterClearMessage {
	op: 'center-clear';
}

/** Decoded `CMD_OP_ACTION` message. */
export interface SmoothCommandV2ActionMessage<Data = any> {
	op: 'action';
	id?: number;
	x?: number;
	y?: number;
	angle?: number;
	data?: Data;
}

/** Discriminated union of decoded `smooth.command:2` sub-op messages. */
export type SmoothCommandV2Message<Input = any, ActionData = any> =
	| SmoothCommandV2BatchMessage<Input>
	| SmoothCommandV2CenterMessage
	| SmoothCommandV2CenterClearMessage
	| SmoothCommandV2ActionMessage<ActionData>;

/** Input message shape accepted by `encodeSmoothCommandV2` and `prepareSmoothCommandV2`. */
export type SmoothCommandV2EncodeInput<Input = any, ActionData = any> =
	| { op: 'batch'; entries: Array<SmoothCommandV2BatchInputEntry<Input>>; absolute?: boolean }
	| SmoothCommandV2CenterMessage
	| SmoothCommandV2CenterClearMessage
	| SmoothCommandV2ActionMessage<ActionData>;

/** Create a per-binding encoder state for `smooth.command:2`. */
export function createCommandV2EncoderState(): SmoothCommandV2State;

/** Create a per-binding decoder state for `smooth.command:2`. */
export function createCommandV2DecoderState(): SmoothCommandV2State;

/** Advance a `smooth.command:2` encoder/decoder state after a batch succeeds. */
export function commitCommandV2EncoderState(state: SmoothCommandV2State, lastCmdId: number): void;

/** Reset a `smooth.command:2` encoder or decoder state back to `{ prevCmdId: 0, initialized: false }`. */
export function resetCommandV2State(state: SmoothCommandV2State | null | undefined): void;

/**
 * Encode a `smooth.command:2` `CMD_OP_BATCH` (`0x01`) payload. Low-level
 * encoders require `absolute: true` unless the peer has confirmed the
 * current base on this ordered binding. A successful send alone cannot
 * confirm delivery through admission control.
 */
export function encodeSmoothCommandBatchV2<Input = any>(
	entries: Array<SmoothCommandV2BatchInputEntry<Input>>,
	state?: SmoothCommandV2State | null,
	options?: { absolute?: boolean; commit?: boolean }
): Uint8Array;

/** Encode a `smooth.command:2` `CMD_OP_CENTER` (`0x02`) payload (exact 9 bytes). */
export function encodeSmoothCenterV2(x: number, y: number): Uint8Array;

/** Encode a `smooth.command:2` `CMD_OP_CENTER_CLEAR` (`0x03`) payload (exact 1 byte). */
export function encodeSmoothCenterClearV2(): Uint8Array;

/** Encode a `smooth.command:2` `CMD_OP_ACTION` (`0x04`) payload. */
export function encodeSmoothActionV2<Data = any>(opts?: {
	id?: number;
	x?: number;
	y?: number;
	angle?: number;
	data?: Data;
}): Uint8Array;

/** Encode a discriminated `smooth.command:2` message. */
export function encodeSmoothCommandV2<Input = any, ActionData = any>(
	msg: SmoothCommandV2EncodeInput<Input, ActionData>,
	state?: SmoothCommandV2State | null,
	options?: { absolute?: boolean; commit?: boolean }
): Uint8Array;

/** Prepare a `smooth.command:2` message without committing encoder state until `commit()` is called. */
export function prepareSmoothCommandV2<Input = any, ActionData = any>(
	msg: SmoothCommandV2EncodeInput<Input, ActionData>,
	state?: SmoothCommandV2State | null,
	options?: { absolute?: boolean }
): { bytes: Uint8Array; nextPrevCmdId: number; commit: () => void };

/** Decode a `smooth.command:2` payload transactionally; returns `null` on any error or trailing bytes. */
export function decodeSmoothCommandV2<Input = any, ActionData = any>(
	payload: Uint8Array,
	state?: SmoothCommandV2State | null,
	schemaVersion?: number
): SmoothCommandV2Message<Input, ActionData> | null;

/** Options for {@link smoothCommandV2IngressCodec}. */
export interface SmoothCommandV2IngressOptions<Input = any, ActionData = any> {
	/** Optional bind-time authorization policy forwarded to `registerIngress`. */
	bind?: (ws: unknown, target: unknown, platform: unknown) => boolean;
	/** Custom route handler for decoded `CMD_OP_BATCH` messages. */
	onBatch?: (
		ws: unknown,
		target: unknown,
		msg: SmoothCommandV2BatchMessage<Input>,
		platform: unknown,
		seq: number,
		sendControl: (ws: unknown, payload: string) => unknown
	) => unknown;
	/** Route handler for decoded `CMD_OP_CENTER` messages. */
	onCenter?: (
		ws: unknown,
		target: unknown,
		msg: SmoothCommandV2CenterMessage,
		platform: unknown,
		seq: number,
		sendControl: (ws: unknown, payload: string) => unknown
	) => unknown;
	/** Route handler for decoded `CMD_OP_CENTER_CLEAR` messages. */
	onCenterClear?: (
		ws: unknown,
		target: unknown,
		msg: SmoothCommandV2CenterClearMessage,
		platform: unknown,
		seq: number,
		sendControl: (ws: unknown, payload: string) => unknown
	) => unknown;
	/** Route handler for decoded `CMD_OP_ACTION` messages. */
	onAction?: (
		ws: unknown,
		target: unknown,
		msg: SmoothCommandV2ActionMessage<ActionData>,
		platform: unknown,
		seq: number,
		sendControl: (ws: unknown, payload: string) => unknown
	) => unknown;
	/**
	 * Optional authority to enqueue decoded batch commands into when `onBatch` is
	 * omitted. It is called as `enqueue(key, commands, ws)` with the sending
	 * socket and must refuse a key that socket does not own; the authority from
	 * `createSmoothAuthority` does.
	 */
	authority?: Pick<SmoothAuthority<any, any>, 'enqueue'>;
	/** Optional entity-key resolver used with `authority` (defaults to string `target` or `target.key`). */
	resolveKey?: (ws: unknown, target: unknown, platform: unknown) => string | null | undefined;
	/** Optional command unpacker applied before calling `authority.enqueue`. */
	unpackCommand?: (input: Input) => any;
}

/** Stateful `smooth.command:2` ingress codec/handler returned by {@link smoothCommandV2IngressCodec}. */
export interface SmoothCommandV2IngressHandler<Input = any, ActionData = any> {
	kind: 'smooth.command:2';
	capability: 'smooth.command:2';
	schemaVersion: 2;
	bind?: (ws: unknown, target: unknown, platform: unknown) => boolean;
	state: {
		onAttach: (ws?: unknown) => SmoothCommandV2State;
		create: () => SmoothCommandV2State;
	};
	decode: (
		payload: Uint8Array,
		schemaVersion?: number,
		seq?: number,
		state?: unknown
	) => SmoothCommandV2Message<Input, ActionData> | null;
	route: (
		ws: unknown,
		target: unknown,
		value: unknown,
		platform: unknown,
		seq: number,
		sendControl: (ws: unknown, payload: string) => unknown
	) => unknown;
}

/**
 * Build a stateful `smooth.command:2` ingress handler suitable for
 * {@link registerIngress}. Allocates a fresh {@link SmoothCommandV2State} per
 * binding via `state.onAttach` / `state.create` and dispatches decoded `batch`,
 * `center`, `center-clear`, and `action` sub-ops.
 */
export function smoothCommandV2IngressCodec<Input = any, ActionData = any>(
	options?: SmoothCommandV2IngressOptions<Input, ActionData>
): SmoothCommandV2IngressHandler<Input, ActionData>;

/** Detect bind-time ingress policy, eviction-stats and command-v2 support through a namespace import. */
export const features: Readonly<{
	ingressBind: true;
	evictionStats: true;
	commandV2: true;
}>;

/**
 * Register the server-side handler for a binary ingress `kind` (the core
 * client->server `0x03` transport seam, re-exported here for consumers that
 * already load this plugin). `decode` turns a frame payload into the routed
 * value (return `null`/`undefined` to drop the frame); `route` delivers it; the
 * optional `state` factory makes one per-binding decoder state.
 *
 * A route that answers the client - a denial, a protocol error - sends
 * through `sendControl`, the calling surface's budgeted control sender: the
 * frame is then charged to the connection's control-egress window like every
 * other answer, on the production runtime, `createTestServer` and `vite dev`
 * alike. A raw send on the socket is an uncharged frame on every surface.
 *
 * The payload is valid only during `decode`. Copy any bytes the route
 * needs to keep before returning from `decode`.
 */
export function registerIngress(
	kind: string,
	handler: {
		/** Accept the bounded destination synchronously before storing it. */
		bind?: (ws: unknown, target: unknown, platform: unknown) => boolean;
		decode: (payload: Uint8Array, schemaVersion: number, seq: number, state: unknown) => unknown;
		route: (
			ws: unknown,
			target: unknown,
			value: unknown,
			platform: unknown,
			seq: number,
			sendControl: (ws: unknown, payload: string) => unknown
		) => void;
		state?: { onAttach?: (ws: unknown) => unknown };
	}
): void;

/** Options for {@link createCellWireCodec}. */
export interface CellWireCodecOptions {
	/** Set to `false` to disable binary cell frames (JSON for everyone). */
	binary?: boolean;
	/** Optional raw binary state encoder (`state -> Uint8Array | null`). */
	encodeBinary?: ((state: unknown) => Uint8Array | null) | null;
	/** Optional shared-topic prefix override (defaults to `CELL_TOPIC_PREFIX`). */
	sharedPrefix?: string;
	/**
	 * Full timestamps by default. Set to `false` to send the low 16 bits only,
	 * when every receiver keeps a reference within 32768 ms of the stamp.
	 */
	fullTimestamp?: boolean;
	/**
	 * Set to `true` to send `entityId` instead of `key` for rows that have both.
	 * Announce each id to the receivers first. By default the key is sent.
	 */
	numericIds?: boolean;
}

/** Options for {@link decodeCell}. */
export interface CellDecodeOptions {
	/** Optional raw binary state decoder (`Uint8Array -> state`). */
	decodeBinary?: ((bytes: Uint8Array) => unknown) | null;
	/** Reference in the sender's clock domain. Required to unwrap short stamps. */
	refEpochMs?: number;
	/** Optional resolver mapping numeric `entityId` back to its string entity key. */
	resolveEntityKey?: ((entityId: number) => string | null | undefined) | null;
}

/** Room-wide bidirectional registry assigning monotonic numeric entity ids for `cellsnap.protocol:1`. */
export interface CellEntityIdRegistry {
	getOrAssign(key: string): number;
	getId(key: string): number | undefined;
	getKey(id: number): string | undefined;
	release(key: string): boolean;
	clear(): void;
	readonly size: number;
}

/** Create a stateless room-wide monotonic numeric entity id registry for `cellsnap.protocol:1`. */
export function createEntityIdRegistry(): CellEntityIdRegistry;

/**
 * Build the stateless cell-snapshot wire codec - the stateless twin of the smooth
 * codec used for spatial cell-topic interest. `shared: true` (no per-connection
 * state), so a cell topic fans out natively to its subscribers. Encodes
 * interpolated entity snapshots or batches so every subscriber's frame is
 * byte-identical. `binary: false` returns null.
 */
export function createCellWireCodec(options?: CellWireCodecOptions): {
	capability: string;
	schemaVersion: number;
	encode: (event: string, data: any) => Uint8Array | null;
	shared: true;
	sharedPrefix: string;
} | null;

/** Encode a standalone cell frame. Timestamps are absolute unless `fullTimestamp: false` requests short stamps. */
export function encodeCell(
	event: string,
	data: any,
	options?: { encodeBinary?: ((state: unknown) => Uint8Array | null) | null; fullTimestamp?: boolean; numericIds?: boolean }
): Uint8Array | null;

/**
 * Unwrap a 16-bit relative millisecond timestamp (`0..65535`) against
 * `refEpochMs`, exact within `[-32768, +32767]` ms across wraparound boundaries.
 */
export function unwrapT16(t16: number, refEpochMs: number): number;

/**
 * Decode a cell-snapshot codec payload back into `{ event, data, t? }` - the same
 * shape the smooth codec decodes to, so the client ingests cell frames through the
 * same path. Stateless (no per-connection dictionary). Returns null on an unknown
 * opcode / schema version, malformed frame or short stamp without a valid reference.
 */
export function decodeCell(
	payload: Uint8Array,
	schemaVersion?: number,
	options?: CellDecodeOptions
): { event: string; data: any; t?: number } | null;

/** Negotiated capability token for the stateless cell-snapshot wire (`'cellsnap.protocol:1'`). */
export const CELL_CAPABILITY: string;

/** 1-byte in-frame schema version for the cell-snapshot wire (`1`). */
export const CELL_SCHEMA_VERSION: number;

/** The internal topic-name prefix cell-snapshot topics ride on (`__smoothcell:`). */
export const CELL_TOPIC_PREFIX: string;

export const OP_CELL_STATE: 1;
export const OP_CELL_XY: 2;
export const OP_CELL_REMOVE: 3;
export const OP_CELL_BATCH: 4;
export const OP_CELL_BINARY: 5;
export const OP_CELL_VALUE: 6;

export const CELL_BATCH_MAX: number;
export const CELL_MAX_BINARY_BYTES: number;
export const CELL_FLAG_NUMERIC_ID: 1;
export const CELL_FLAG_FULL_T: 2;
export const CELL_ENTRY_XY: 0;
export const CELL_ENTRY_VALUE: 1;
export const CELL_ENTRY_BINARY: 2;
export const CELL_ENTRY_REMOVE: 3;
export const CELL_ENTRY_JSON: 4;
export const CELL_ENTRY_NUMERIC_ID: 128;
