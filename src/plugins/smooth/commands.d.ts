/**
 * Client sender for the `smooth.command:2` ingress wire, also exported by
 * `svelte-adapter-uws/plugins/smooth/client`. Load it from here with `import()`
 * when the app decides at run time whether it sends binary commands.
 *
 * @module svelte-adapter-uws/plugins/smooth/commands
 */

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
