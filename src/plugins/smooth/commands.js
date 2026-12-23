/**
 * Client sender for the `smooth.command:2` ingress wire. It touches neither the
 * connection nor the smooth channel, so an app that decides at run time whether
 * it sends binary commands can load it with `import()`.
 *
 * @module svelte-adapter-uws/plugins/smooth/commands
 */

import { setTimer, clearTimer } from '../../client-runtime.js';
import { readPluginOptions, assertTimerCeiling } from '../_shared/options.js';
import { SMOOTH_COMMAND_MAX, SMOOTH_COMMAND_V2_SCHEMA_VERSION } from './codec.js';
import {
	createCommandV2EncoderState,
	resetCommandV2State,
	prepareCommandBatchV2,
	encodeSmoothCenterV2,
	encodeSmoothCenterClearV2,
	encodeSmoothActionV2
} from './command-codec.js';

const BUNDLER_OPTION_KEYS = /* @__PURE__ */ new Set(['maxBatch', 'flushIntervalMs', 'redundantCommands', 'send', 'absolute']);
const BUNDLER_MAX_REDUNDANT = 16;

function smoothError(msg) {
	return new Error('smooth: ' + msg);
}

function checkIntRange(v, label, min, max) {
	if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
		throw smoothError(label + ' must be an integer between ' + min + ' and ' + max);
	}
	return v;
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
		types: 'SmoothCommandBundlerOptions in svelte-adapter-uws/plugins/smooth/commands',
		known: BUNDLER_OPTION_KEYS
	});
	const send = options.send;
	if (typeof send !== 'function') {
		throw smoothError('send must be a function (bytes, schemaVersion) => boolean');
	}
	const maxBatch = checkIntRange(options.maxBatch === undefined ? 16 : options.maxBatch, 'maxBatch', 1, SMOOTH_COMMAND_MAX);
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
					const maxPrefix = Math.min(history.length, SMOOTH_COMMAND_MAX - fresh.length);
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
