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
	 * server-injected `inject` queue evictions. Exceptions thrown by `onEvict` are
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
	/** Queue commands for the next tick; true when anything was queued. */
	enqueue(key: string, commands: Array<{ id: number; cmd: Command }>): boolean;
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
	 * The returned result object, its `updates`/`acks`/`events` arrays, and the
	 * `updates`/`acks` entry objects are reused across non-reentrant `drain()`
	 * calls; callers retaining them across ticks should copy them. Re-entrant
	 * calls and `SmoothDrainError.partial` return detached arrays and entries.
	 *
	 * A failed callback throws SmoothDrainError: publish its committed `partial`
	 * result once before handling its original `cause`. Do not call drain again
	 * to recover that output. Failed batches stay queued; callback side effects
	 * are not rolled back, so apply must continue to return immutable state.
	 */
	drain(): SmoothDrainResult<State>;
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

/**
 * Build the smooth binary wire codec (`smooth.protocol:1`). Hand it to
 * `platform.publishWire` / `platform.sendWire`; connections that advertised
 * the capability get the dictionaried binary wire, everyone else gets the
 * JSON envelope. `binary: false` returns null (JSON for everyone);
 * `timeSource` overrides the update-stamp clock (deterministic harnesses).
 */
export function createSmoothWireCodec(options?: {
	binary?: boolean;
	timeSource?: () => number;
}): {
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

/**
 * Pure O(1) predicate matching `encodeSmooth`: returns `false` only when
 * `encodeSmooth(event, data, state)` is guaranteed to return `null` for every
 * connection state (regardless of `schemaVersion` or dictionary state).
 */
export function canEncodeSmooth(event: string, data: unknown): boolean;

/** Negotiated capability token for the smooth binary wire. */
export const SMOOTH_CAPABILITY: string;

/** 1-byte in-frame schema version for the smooth wire. */
export const SMOOTH_SCHEMA_VERSION: number;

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

/** Detect bind-time ingress policy and eviction-stats support through a namespace import. */
export const features: Readonly<{ ingressBind: true; evictionStats: true }>;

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

/**
 * Build the stateless cell-snapshot wire codec - the stateless twin of the smooth
 * codec used for spatial cell-topic interest. `shared: true` (no per-connection
 * state), so a cell topic fans out natively to its subscribers. Encodes an
 * interpolated entity snapshot with a full key string + absolute stamp so every
 * subscriber's frame is byte-identical. `binary: false` returns null.
 */
export function createCellWireCodec(options?: {
	binary?: boolean;
}): {
	capability: string;
	schemaVersion: number;
	encode: (event: string, data: { key: string; data?: any; t?: number }) => Uint8Array | null;
	shared: true;
} | null;

/**
 * Decode a cell-snapshot codec payload back into `{ event, data, t? }` - the same
 * shape the smooth codec decodes to, so the client ingests cell frames through the
 * same path. Stateless (no per-connection dictionary). Returns null on an unknown
 * opcode / schema version or a malformed frame.
 */
export function decodeCell(
	payload: Uint8Array,
	schemaVersion?: number
): { event: string; data: any; t?: number } | null;

/** Negotiated capability token for the stateless cell-snapshot wire. */
export const CELL_CAPABILITY: string;

/** 1-byte in-frame schema version for the cell-snapshot wire. */
export const CELL_SCHEMA_VERSION: number;

/** The internal topic-name prefix cell-snapshot topics ride on (`__smoothcell:`). */
export const CELL_TOPIC_PREFIX: string;
