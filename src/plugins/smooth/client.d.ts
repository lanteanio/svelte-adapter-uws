import type { SmoothApply } from './server.js';

export { createSharedRandom, type SharedRandom } from './random.js';

/**
 * Per-entity freshness the smoother tags onto each remote frame state (see
 * {@link SMOOTH_FRESHNESS}): `'live'` (position covered by real samples, or
 * the entity rests there), `'coasting'` (extrapolated past the newest sample,
 * within the cap), `'stale'` (extrapolation exhausted - the entity went quiet
 * while it was moving, the per-entity half of a frame stall).
 */
export type SmoothFreshness = 'live' | 'coasting' | 'stale';

/**
 * How frames are driven on a smooth channel:
 * - `'push'` (default): the channel runs an internal `requestAnimationFrame`
 *   loop once `onFrame` is attached (and a fallback flush timer when headless),
 *   delivering fresh state snapshots to `onFrame`.
 * - `'pull'`: the channel never schedules `requestAnimationFrame` or a fallback
 *   command-flush timer; the caller drives flushing, stall/overflow checks,
 *   prediction rendering, and remote interpolation by calling `sample()` from
 *   its own frame loop (e.g. a canvas, WebGL, PixiJS, or Three.js render loop)
 *   without cloning remote state per frame. `onFrame` throws in `'pull'` mode.
 */
export type SmoothRenderMode = 'push' | 'pull';

/**
 * How a named field glides: `'linear'` as a plain number, `'radians'` and
 * `'degrees'` as an angle, which takes the short way round.
 */
export type SmoothGlideKind = 'linear' | 'radians' | 'degrees';

/**
 * The drawn values of the fields that `glide` names. The object is reused, so
 * read it before the next entity or frame. A field that is missing or no finite
 * number in the state does not glide and has the newest value of the state. An
 * angle can lie outside the range your states use, such as 365 degrees.
 */
export type SmoothGlideValues = Record<string, any>;

/** The fields that a `glide` option names, with the types they have in the
 * state. `undefined` is included where the option may be missing. */
export type SmoothGlideOf<State, Glide> = Glide extends undefined
	? undefined
	: string extends keyof Glide
		? SmoothGlideValues
		: { [Field in keyof Glide]: Field extends keyof State ? State[Field] : any };

/**
 * Per-entity remote visitor invoked by {@link SmoothChannel.sample} and
 * {@link SmoothChannel.forEachRemote}.
 *
 * Positional remote states receive their interpolated `x`/`y` coordinates and
 * {@link SmoothFreshness} (`'live' | 'coasting' | 'stale'`), or the raw
 * `state.x` and numeric `state.y` (`NaN` when `state.y` is not a number) with
 * `freshness === undefined` when the smoother has no samples yet for that key.
 * Non-positional remote states receive `NaN, NaN` and `freshness === undefined`.
 * `state` is the latest authoritative remote state without cloning or mutation;
 * do not mutate it in place. `glide` has the drawn values of the fields that the
 * `glide` option names. Without the option it is `undefined`.
 */
export type SmoothRemoteVisitor<State = any, Glide = SmoothGlideValues | undefined> = (
	key: string,
	x: number,
	y: number,
	state: State,
	freshness: SmoothFreshness | undefined,
	glide: Glide
) => void;

/**
 * Reused local-entity sample view exposed on {@link SmoothSample.local}.
 *
 * Owned by the channel and mutated in place on every {@link SmoothChannel.sample}
 * call. Read its fields before the
 * next `sample()` call and do not mutate `state` (it is the uncloned
 * `channel.predicted` reference, or `null` after `destroy()`).
 */
export interface SmoothLocalSample<State = any, Glide = SmoothGlideValues | undefined> {
	/** The uncloned predicted state (or `null` after `destroy()`). */
	readonly state: State;
	/** Rendered local `x` coordinate (prediction plus sweep and correction easing), or `NaN` when non-positional. */
	readonly x: number;
	/** Rendered local `y` coordinate (prediction plus sweep and correction easing), or `NaN` when non-positional. */
	readonly y: number;
	/** `true` when `state` carries a numeric `x` coordinate and `x`/`y` hold rendered coordinates. */
	readonly positional: boolean;
	/** Rendered values of the fields that the `glide` option names, or `undefined` without it. */
	readonly glide: Glide;
}

/**
 * Reused frame sample view returned by {@link SmoothChannel.sample}.
 *
 * Owned by the channel and mutated in place on every `sample()` call.
 * Read its fields within the current frame before the next `sample()` call.
 */
export interface SmoothSample<State = any, Glide = SmoothGlideValues | undefined> {
	/** The reused local-entity sample view. */
	readonly local: SmoothLocalSample<State, Glide>;
	/** `true` when local state, remote state, interpolation playback, or a stall transition changed this frame. */
	readonly changed: boolean;
	/** Render instant on the estimated server time axis computed for this frame (suitable for `shoot(cmd, { rt: frame.renderTime })`). */
	readonly renderTime: number;
	/** Number of remote entities currently tracked. */
	readonly remoteCount: number;
}

/**
 * Symbol key under which each remote frame state carries its {@link SmoothFreshness}.
 * A Symbol, so it never collides with an app field and stays invisible to JSON
 * and `for...in`; read `state[SMOOTH_FRESHNESS]` on a remote entity to dim or
 * flag a coasted / stalled one. Absent on non-positional states (nothing to
 * interpolate).
 */
export const SMOOTH_FRESHNESS: unique symbol;

export interface SmoothChannelTransport<Command = any> {
	/**
	 * Transmit a command batch. A lossy fire-and-forget send is the intended
	 * carrier: command loss is recovered by reconciliation, never by
	 * retransmission.
	 */
	sendCommand(batch: Array<{ id: number; cmd: Command }>): void;
	/**
	 * Transmit a shot: a fire-and-forget, non-predicted command resolved against
	 * the server's rewound world. Optional - a transport that predates the shoot
	 * path omits it, and `channel.shoot` is then inert. The `rt` stamp (the
	 * shooter's render-time on the synced server axis) is present only when the
	 * topic advertised lag compensation.
	 */
	sendShoot?(payload: { cmd: Command; rt?: number; ackT?: number }): void;
	/**
	 * Optional binary ingress descriptor. When present, the channel binds a
	 * client->server `0x03` ingress destination for this command channel and, once
	 * negotiated, transmits each flush batch as a binary frame (removing the
	 * per-flush server-side JSON.parse) instead of `sendCommand`; it falls back to
	 * `sendCommand` whenever the binding is not live. Opaque to the channel: the
	 * consumer that wires the transport (svelte-realtime) supplies the route
	 * target the server-side handler interprets (e.g. the RPC path + room args).
	 */
	ingress?: unknown;
	/**
	 * Request the authoritative catalog: the resolved topic name, the server
	 * time stamp (the clock seed), the caller's own entity key, its ack
	 * watermark, and every entity's state. Runs on every connection 'open'
	 * and once per overflow recovery. A failed request is repeated with growing
	 * pauses, except after a rejection whose `code` is `'FORBIDDEN'`,
	 * `'UNAUTHENTICATED'` or `'OUTDATED'`. A rejection with a `code` is the
	 * server's refusal and reaches {@link SmoothChannel.refused}, unless the code
	 * says that no answer came: `'TIMEOUT'`, `'DISCONNECTED'` or
	 * `'CONNECTION_CLOSED'`. `lc` advertises that the topic runs lag
	 * compensation (its `hitTest`), the cue for `shoot` to stamp its render-time.
	 */
	sync(): Promise<{
		topic?: string;
		t?: number;
		you?: string;
		ack?: number;
		states?: Array<{ key: string; state: any }>;
		lc?: 0 | 1;
	} | null | undefined>;
}

export interface SmoothChannelOptions<State = any, Command = any> {
	/** The shared simulation step (the same module the server applies). */
	apply: SmoothApply<State, Command>;
	/** The local entity's starting state; null is preserved as application state. */
	initial: State;
	/** The injected transport (generated send paths, or a harness script). */
	transport: SmoothChannelTransport<Command>;
	/** Divergence measure for reconciliation corrections; defaults to the
	 * Euclidean distance between the states' `x`/`y`. */
	computeError?: (before: State, after: State) => number;
	/** Divergence at or below this snaps silently; above it the correction
	 * eases over `smoothTimeMs` (default 1). */
	errorThreshold?: number;
	/** Correction easing window in ms; 0 = always snap (default 100). */
	smoothTimeMs?: number;
	/** Un-acked command count bound; beyond it prediction is killed pending
	 * recovery (default 256). */
	windowCap?: number;
	/** Un-acked command age bound in ms (default 3000). */
	windowMaxAgeMs?: number;
	/** How far in the past remote entities render; `'auto'` (default) tracks
	 * twice the measured interval between position updates, from 32 to 250 ms.
	 * Acknowledgements of the user's own commands do not count. */
	interpolationMs?: 'auto' | number;
	/** Hard cap on dead-reckoning when the remote buffer runs dry (default 250).
	 * Past it the entity eases back to its newest known position. */
	extrapolateMs?: number;
	/** Remote sample gap treated as a discontinuity and snapped (default 500). */
	snapGapMs?: number;
	/**
	 * How remote and local authoritative teleports are told apart from travel. This is
	 * the case `snapGapMs` cannot see: a server-side placement (`world.set`, a
	 * warp, a respawn) is delivered on the ordinary tick, so its two samples sit
	 * one interval apart like any other pair and a gap threshold never fires.
	 *
	 *   - `'auto'` (the default) measures each pair against the samples on
	 *     either side of it: a pair that outruns every neighbour it has by a
	 *     wide factor is a placement, and the render snaps to the new position
	 *     instead of sliding the entity across the map. It needs no knowledge
	 *     of the topic's units, and it has a baseline even for an entity the
	 *     app has never moved, so it works with no configuration at all.
	 *     Uniform motion, hard acceleration, hard braking and a dead stop all
	 *     keep interpolating - each keeps a neighbouring pair at a comparable
	 *     speed - and the same test stops a teleport's implied velocity from
	 *     being dead-reckoned onward, and stops a resync ease from smearing a
	 *     placement that happened while the frames were away.
	 *     Local corrections use the same eight-times-speed bound over the
	 *     correction's smoothTimeMs, measured against the peak of the last 32
	 *     tick-like command intervals. Before two such intervals, only an
	 *     explicit numeric ceiling applies. Full sync/reset clears that history.
	 *     A detected local placement clears both correction and motion sweep;
	 *     unacknowledged commands remain replayed on the authoritative state.
	 *   - A positive number adds an absolute ceiling in world units per second
	 *     on top, for a topic that knows its own scale. Set it above anything
	 *     the simulation can legitimately produce (top speed with headroom): a
	 *     ceiling below real motion snaps constantly, which looks worse than
	 *     the smear. It is a speed and not a distance because a distance tuned
	 *     for the steady cadence fires on every dropped frame, where an honest
	 *     pair spans several intervals and covers several times the ground.
	 *   - `0` turns both off and restores pure interpolation, for content whose
	 *     motion genuinely arrives in isolated one-interval bursts.
	 */
	snapSpeedPerSec?: 'auto' | number;
	/**
	 * Further fields of the state that glide between two updates like `x` and
	 * `y`, for example `{ z: 'linear', yaw: 'radians' }`. They share delay,
	 * coasting, gaps and jumps with the position, and the local entity is swept
	 * and corrected in them as well. A change in one of them counts as motion.
	 *
	 * `x` and `y` alone decide what is a jump, because the other fields have
	 * units of their own. A jump is one in every field, but a placement that
	 * changes only the height glides for one update interval. `computeError`
	 * stays on `x` and `y` by default, too: a correction in these fields always
	 * eases, whatever it returns, unless the position is placed or the server was
	 * silent for longer than `snapGapMs`. All other fields show their newest value.
	 */
	glide?: Record<string, SmoothGlideKind>;
	/**
	 * How long the remote world may go without an inbound authority frame - while
	 * an entity was moving - before the channel reports `stalled` (a blackout on a
	 * still-open socket, which prediction overflow does not observe). An entity
	 * whose state has no numeric `x` and `y` always counts as moving. Default 1000.
	 */
	stallMs?: number;
	/**
	 * How long remote entities take to ease from where they were last drawn into
	 * their rebuilt positions after a short-gap reconnect / resync, in ms. 0 snaps
	 * (the previous behavior). A resume after a blackout longer than `snapGapMs`
	 * always snaps regardless. Default 150.
	 */
	resumeEaseMs?: number;
	/** Maximum command flushes per second (default 60 - one per frame).
	 * Zero disables pacing; a positive rate must give a flush interval
	 * (1000 / cmdRate) no greater than 2147483647 ms. */
	cmdRate?: number;
	/**
	 * The topic's wire views: app-owned codec pairs applied at the wire
	 * boundary and nowhere else. `state` unpacks every state the server sends
	 * (updates, acknowledgements, the sync roster) back into the simulation
	 * shape; `command` packs each outgoing command and shot (the prediction
	 * always replays the ORIGINAL command objects). Must be the same pairs the
	 * server topic declares - share the module, like `apply`. A state frame
	 * whose unpack throws is dropped as malformed. Default: none (the wire
	 * carries the raw values, byte-identical to before).
	 */
	wire?: {
		state?: { pack: (state: State) => any; unpack: (packed: any) => State };
		command?: { pack: (cmd: Command) => any; unpack: (packed: any) => Command };
	};
	/**
	 * Frame delivery mode: `'push'` (default) runs an internal
	 * `requestAnimationFrame` loop once `onFrame` is attached; `'pull'` disables
	 * internal rAF and fallback flush timers so the caller drives the channel
	 * from its own frame loop via `sample()` and
	 * `forEachRemote()`.
	 */
	mode?: SmoothRenderMode;
	/**
	 * Calls `run` once in the next frame, in place of `requestAnimationFrame`,
	 * so that a page with a frame callback of its own draws everything in that
	 * one. Calling `run` again for that frame does nothing. Channels with the
	 * same function share one `run`. Not used in `'pull'` mode.
	 */
	requestFrame?: (run: () => void) => unknown;
	/**
	 * Optional raw binary state decoder for `smooth.protocol:1` (`OP_STATE_BINARY`,
	 * `ACK_SUB_BINARY`, `BATCH_SUB_BINARY`) and `cellsnap.protocol:1`
	 * (`OP_CELL_BINARY`, `CELL_ENTRY_BINARY`) frames. Receives an owned `Uint8Array`
	 * copy and returns the decoded state. When wire.state is set, return the
	 * packed value expected by wire.state.unpack.
	 */
	decodeBinary?: (bytes: Uint8Array) => unknown;
	/** Map numeric cell ids to the keys used by the sync roster. By default
	 * the decimal id is the key. */
	resolveEntityKey?: (entityId: number) => string | null | undefined;
}

/** Why the server refused a sync: the `code` and `message` of its answer. */
export interface SmoothRefusal {
	readonly code: string;
	readonly message: string;
}

export interface SmoothChannelEvent<Data = any> {
	/** The event type passed to `ctx.emitEvent(type, ...)`. */
	type: string;
	/** The correlation key: `<commandId>:<ordinal>` by default, or an explicit
	 * `opts.key`. The optimistic and authoritative copies of one event share
	 * it, so a consumer that receives both can match them. */
	key: string;
	/** The payload passed to `ctx.emitEvent(type, data)`. */
	data: Data;
	/** The id of the command whose `apply` emitted the event. */
	id: number;
	/** `'local'` for the optimistic copy delivered when the command was issued;
	 * `'server'` for the authority's broadcast. */
	origin: 'local' | 'server';
}

export interface SmoothChannel<State = any, Command = any, Glide = SmoothGlideValues | undefined> {
	/** Predict locally this frame. Transmission waits for a successful sync
	 * on initial open, reconnect and resync. The next flush sends the newest
	 * 256 queued commands in issue order. Older unsent inputs are discarded.
	 * The server acknowledgement reconciles the prediction. */
	command(cmd: Command): number;
	/** Fire a shot: a fire-and-forget, non-predicted command the server resolves
	 * against the rewound world (lag compensation). Stamps the shooter's
	 * render-time (synced clock minus interpolation delay) when the topic
	 * advertised its `hitTest`; the outcome arrives as an authoritative event, not
	 * a reconciliation. Inert if the transport predates the shoot path.
	 *
	 * `options.rt` (opt-in) supplies the render instant the app actually drew
	 * the world at, on the synced server axis - e.g. `channel.now() - heldMs`
	 * for a deliberately delayed send - replacing the stamp computed at call
	 * time, so a rewind ceiling can be exercised and regression-tested from the
	 * app side. An older instant only asks for more rewind - the direction a
	 * server-side rewind ceiling exists to bound, and bounding it is the shot
	 * resolver's obligation, exactly as for the computed stamp; a newer one
	 * asks for less, so a shooter still cannot fake a lower latency. Ignored
	 * without lag compensation and during cold start; a non-finite value falls
	 * back to the computed stamp. */
	shoot(cmd: Command, options?: { rt?: number }): void;
	/** Attach the per-frame consumer and start the render loop. `local` is
	 * the rendered local state (prediction plus any decaying correction);
	 * `remote` maps entity keys to interpolated states, each positional state
	 * carrying its {@link SmoothFreshness} under the {@link SMOOTH_FRESHNESS}
	 * Symbol key. Throws when the channel was created with `mode: 'pull'`. */
	onFrame(cb: (local: State, remote: Map<string, State>) => void): void;
	/**
	 * Advance the channel for one render frame (flushing queued commands per
	 * `cmdRate`, checking remote stall and prediction overflow, advancing
	 * interpolation delay slew, and rendering local prediction/easing) and
	 * return the channel-owned reused {@link SmoothSample} view without
	 * rebuilding a remote Map or cloning each entity.
	 *
	 * Pass a {@link SmoothRemoteVisitor} to visit every tracked remote entity
	 * inline, or omit it to check `frame.changed` first and call
	 * {@link SmoothChannel.forEachRemote} only on frames that need redrawing.
	 * With an `onFrame` consumer attached, only its loop advances the frame.
	 * In that case `sample()` ignores `monoNow` and reads the latest state with
	 * the last rendered coordinates (state coordinates before the first paint).
	 * `frame.changed` reports changes since the previous `sample()`.
	 *
	 * Browser `requestAnimationFrame` callers should omit `monoNow`: do not pass
	 * the rAF callback's `DOMHighResTimeStamp`, because the channel's internal
	 * monotonic clock (`monotonicNow()`) is epoch-anchored rather than
	 * timeOrigin-relative. Supply `monoNow` only from a deterministic harness or
	 * clock on the same epoch-anchored monotonic axis.
	 */
	sample(): SmoothSample<State, Glide>;
	sample(visitor: SmoothRemoteVisitor<State, Glide> | undefined, monoNow?: number): SmoothSample<State, Glide>;
	sample(monoNow: number | undefined, visitor?: SmoothRemoteVisitor<State, Glide>): SmoothSample<State, Glide>;
	/**
	 * Visit every tracked remote entity at the most recent {@link SmoothChannel.sample}
	 * render instant without allocating a `Map`, iterator, or per-entity state
	 * clones. If called before the first `sample()`, initializes the render time
	 * from the current monotonic clock. No-op after `destroy()`.
	 */
	forEachRemote(visitor: SmoothRemoteVisitor<State, Glide>): void;
	/** Observe prediction-killed transitions (overflow and recovery). */
	onOverflow(cb: (overflowed: boolean) => void): void;
	/**
	 * Observe frame-arrival stall transitions: `true` when the remote world has
	 * gone quiet for longer than `stallMs` while an entity was moving (a blackout
	 * on a still-open socket, which `onOverflow` never sees - that watches the
	 * local command window), `false` when frames resume. One consumer per channel.
	 */
	onStall(cb: (stalled: boolean) => void): void;
	/** Observe refusals: the reason when the server refuses the sync, `null` after
	 * the next one that works. A repeated refusal is reported once. One consumer
	 * per channel. */
	onRefused(cb: (refused: SmoothRefusal | null) => void): void;
	/** Attach the discrete-event consumer for `ctx.emitEvent` fires. `command`
	 * delivers the events its `apply` emitted with `origin:'local'` (the
	 * optimistic copy, drawn the frame it was issued); the authority's
	 * broadcast - other authors' events, and an opt-in `toAuthor` event's own
	 * confirmation - arrives `origin:'server'`, sharing the correlation key so
	 * both copies of one event can be matched. One consumer per channel. */
	onEvent(cb: (event: SmoothChannelEvent) => void): void;
	/** Re-request the authoritative catalog (also runs on every 'open'). */
	resync(): void;
	/** The estimated server wall-clock time - the stamp source for commands
	 * and compensated actions. Reading it does not change the painted motion.
	 * Once synced it does not run backwards, unless the server's clock was
	 * moved back by more than a second. */
	now(): number;
	/** The caller's own entity key, once the sync reply announced it. */
	readonly self: string | null;
	/** The current prediction (simulation truth, no easing offset). */
	readonly predicted: State;
	/** Commands awaiting acknowledgement. */
	readonly windowSize: number;
	/** True while prediction is killed pending recovery. */
	readonly overflowed: boolean;
	/** True while the remote world is stalled: no inbound authority frame for
	 * longer than `stallMs` while a remote entity was moving. Clears when frames
	 * resume; also delivered as transitions through `onStall`. */
	readonly stalled: boolean;
	/** Why the server refused the last sync, for example `FORBIDDEN`, `OUTDATED` or
	 * a code of the application. `null` before that and after the next sync that
	 * works. Also delivered through `onRefused`. */
	readonly refused: SmoothRefusal | null;
	/** The applied interpolation delay (ms) - diagnostics. */
	readonly delay: number;
	/** The applied clock offset (ms), or null until a painted frame applies
	 * one - diagnostics. */
	readonly clockOffset: number | null;
	/** The resolved wire topic, or null before the first sync reply. */
	readonly topic: string | null;
	/** Signals that this channel delivers discrete cell-topic events itself. */
	readonly cellEvents: true;
	/**
	 * A one-shot telemetry snapshot of the prediction + interpolation state, for
	 * a devtools / per-stream inspector. Pull-based (read on a panel refresh tick),
	 * so it costs nothing when nothing reads it. `monoNow` defaults to the current
	 * monotonic clock.
	 */
	stats(monoNow?: number): SmoothChannelStats;
	destroy(): void;
}

/** The shape returned by {@link SmoothChannel.stats}. */
export interface SmoothChannelStats {
	/** The caller's own entity key, or null before the sync reply announced it. */
	self: string | null;
	/** The resolved wire topic, or null before the first sync reply. */
	topic: string | null;
	/** True while prediction is killed pending recovery (window overflow). */
	overflowed: boolean;
	/** True while the remote world is stalled (no authority frame past `stallMs`). */
	stalled: boolean;
	/** Commands awaiting acknowledgement (the reconciliation window depth). */
	unacked: number;
	/** The window cap; `unacked` nearing it predicts an overflow kill. */
	windowCap: number;
	/** The most recent reconciliation error magnitude (0 until the first reconcile). */
	lastDivergence: number;
	/** True while a reconciliation correction is still easing in. */
	correcting: boolean;
	/** The applied remote render-behind interpolation delay (ms). */
	interpDelayMs: number;
	/** Whether the server-clock estimate has a sample yet. */
	clockSynced: boolean;
	/** Number of remote entities currently merged. */
	remoteCount: number;
}

/**
 * Create the client-side channel for one smoothed topic: prediction for the
 * local entity, render-in-the-past interpolation for remote entities, and
 * the wire glue between them. Importing this module opts the connection into
 * binary smooth frames (`smooth.protocol:1` rides the first hello). Options
 * are validated eagerly; the wire topic is announced by the first sync reply
 * (the topic resolves server-side), so the inbound tap binds on the first
 * successful sync while commands flow immediately.
 */
export function createSmoothChannel<
	State = any,
	Command = any,
	Glide extends Record<string, SmoothGlideKind> | undefined = Record<string, SmoothGlideKind> | undefined
>(
	options: SmoothChannelOptions<State, Command> & { glide?: Glide }
): SmoothChannel<State, Command, SmoothGlideOf<State, Glide>>;

/** Unwrap a 16-bit relative millisecond timestamp (`0..65535`) against `refEpochMs`. */
export function unwrapT16(t16: number, refEpochMs: number): number;

/** Ingress kind / capability for smooth command wire v2 (`'smooth.command:2'`). */
export const SMOOTH_COMMAND_V2_CAP: 'smooth.command:2';

/** 1-byte in-frame schema version for the smooth command v2 (ingress) wire (`2`). */
export const SMOOTH_COMMAND_V2_SCHEMA_VERSION: 2;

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

/** Options for {@link createCommandBundler}. */
export interface SmoothCommandBundlerOptions {
	/**
	 * Transport send callback receiving the encoded `smooth.command:2` payload
	 * bytes and schema version (`2`). Return `true` when the transport accepted
	 * the frame (committing `prevCmdId`), or `false` to drop it without requeue.
	 * The next batch is absolute until `acknowledge` confirms the latest send.
	 */
	send: (bytes: Uint8Array, schemaVersion: 2) => boolean;
	/** Maximum buffered commands before auto-flushing into one `CMD_OP_BATCH` frame (`1..4096`, default `16`). */
	maxBatch?: number;
	/** Optional timer-driven flush cadence in ms (`0` disables timer, default `0`). */
	flushIntervalMs?: number;
	/**
	 * Number of previously sent commands (`0..16`, default `0`) kept in a ring
	 * buffer. A positive value forces absolute frames. A batch includes as
	 * much history as fits beside its new commands within the 4096-entry cap.
	 */
	redundantCommands?: number;
	/** Always set `CMD_FLAG_ABSOLUTE` on every batch frame (e.g. for unreliable datagrams, default `false`). */
	absolute?: boolean;
}

/** Action sub-op payload accepted by {@link SmoothCommandBundler.sendAction}. */
export interface SmoothCommandV2ActionOptions<Data = any> {
	id?: number;
	x?: number;
	y?: number;
	angle?: number;
	data?: Data;
}

/** Bundled `smooth.command:2` client sender returned by {@link createCommandBundler}. */
export interface SmoothCommandBundler<Input = any> {
	/** Queue a command by `(id, input)` pair; auto-flushes at `maxBatch` or on `flushIntervalMs`. */
	push(id: number, input: Input): boolean;
	/** Queue a command entry (`{ id, input }` or `{ id, cmd }`); auto-flushes at `maxBatch` or on `flushIntervalMs`. */
	push(entry: { id: number; input: Input } | { id: number; cmd: Input }): boolean;
	/** Flush up to maxBatch fresh commands per frame. Returns whether send accepted the last frame. */
	flush(): boolean;
	/**
	 * Confirm delivery of the latest sent batch on this binding by its last
	 * command id. Only then may the next ordered batch use a relative id.
	 * Returns false for stale, duplicate or unknown ids. Reset on rebind and
	 * discard acknowledgements belonging to an earlier binding.
	 */
	acknowledge(id: number): boolean;
	/** Send a binary `CMD_OP_CENTER` (`0x02`, 9-byte payload) over the same binding. */
	sendCenter(x: number, y: number): boolean;
	/** Send a binary `CMD_OP_CENTER_CLEAR` (`0x03`, 1-byte payload) over the same binding. */
	sendCenterClear(): boolean;
	/** Send a binary `CMD_OP_ACTION` (`0x04`) over the same binding. */
	sendAction<Data = any>(opts?: SmoothCommandV2ActionOptions<Data>): boolean;
	/** Reset encoder delta state, pending buffer, and redundant history (call on reconnect). */
	reset(): void;
	/** Stop timers, clear buffers, and mark the bundler destroyed. */
	destroy(): void;
	/** Number of commands currently buffered awaiting flush. */
	readonly pendingCount: number;
	/** Last committed `prevCmdId` on the underlying `smooth.command:2` encoder state. */
	readonly prevCmdId: number;
	/** Whether the encoder delta chain has committed at least one batch since init/reset. */
	readonly initialized: boolean;
}

/**
 * Create an opt-in `smooth.command:2` command bundler and binary sub-op sender.
 * Packs consecutive sim-tick commands into one `CMD_OP_BATCH` frame, supports
 * optional last-K redundant command resends with `CMD_FLAG_ABSOLUTE`, commits
 * `prevCmdId` only on truthy `send`, and provides `sendCenter`,
 * `sendCenterClear`, and `sendAction` helpers on the same binding.
 */
export function createCommandBundler<Input = any>(
	options: SmoothCommandBundlerOptions
): SmoothCommandBundler<Input>;
