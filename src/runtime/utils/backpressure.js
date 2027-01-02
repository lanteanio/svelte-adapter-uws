import { setTimer, clearTimer } from '../runtime.js';
import { MAX_COALESCED_SELF_REPLACEMENTS } from './caps.js';
import { WRITABLE_LIMIT_MS, onWritable, stopWaiting } from './writable-wait.js';

// uWS keeps what the socket does not take of a chunk in a buffer of its own. It
// closes the connection when that rests for 10 seconds after end() or while the
// source pauses, and it does not say when the buffer is empty. But a write
// succeeds only once everything before it is out. So the last bytes of a large
// chunk are held back: each writable event writes one of them until that
// succeeds, and the very last one goes alone, to tell about the others. An event
// stands for a third of the socket's buffer, so they last for a chunk of 40 MB
// on the smallest one.
const LARGE_CHUNK = 64 * 1024;
const HELD_BACK = 4096;

/**
 * Write a chunk to a uWS HttpResponse inside a cork and, if backpressure
 * builds, return a Promise that resolves when the socket drains or the
 * timeout elapses. Returns `true` synchronously when no drain is needed. The
 * chunk is not read again after the call.
 *
 * @param {{ cork: (fn: () => void) => void, write: (value: any) => boolean, onWritable: (fn: () => boolean) => void }} res
 * @param {any} value
 * @param {number} [timeoutMs] without a writable event
 * @param {{ aborted?: boolean, cancelResponse?: (() => void) | null }} [state]
 * @returns {true | Promise<boolean>} true if the write succeeded without drain; otherwise a promise that resolves true on drain or false on timeout or cancellation.
 */
export function writeChunkWithBackpressure(res, value, timeoutMs = WRITABLE_LIMIT_MS, state) {
	/** @type {Uint8Array | null} */
	let held = null;
	if (value.byteLength > LARGE_CHUNK) {
		held = value.subarray(-HELD_BACK);
		value = value.subarray(0, -HELD_BACK);
	}
	const write = (/** @type {any} */ bytes) => {
		let ok = false;
		if (!state?.aborted) res.cork(() => { ok = res.write(bytes); });
		return ok;
	};
	const writeHeld = () => {
		const bytes = /** @type {Uint8Array} */ (held);
		held = bytes.subarray(-1);
		if (!write(bytes.subarray(0, -1))) return false;
		held = null;
		return write(bytes.subarray(-1));
	};
	if (write(value) && (held === null || writeHeld())) return true;
	if (state?.aborted) return Promise.resolve(false);
	// The producer may reuse its buffer from here on.
	if (held !== null) held = new Uint8Array(held);
	return new Promise((resolve) => {
		const previousCancel = state?.cancelResponse;
		let settled = false;
		const finish = (drained) => {
			if (settled) return;
			settled = true;
			clearTimer(timer);
			stopWaiting(res);
			if (state?.cancelResponse === cancel) state.cancelResponse = previousCancel;
			resolve(drained);
		};
		const cancel = () => {
			try { previousCancel?.(); } finally { finish(false); }
		};
		const expire = () => finish(false);
		let timer = setTimer(expire, timeoutMs);
		if (state) state.cancelResponse = cancel;
		onWritable(res, () => {
			let drained = true;
			if (held !== null) {
				drained = write(held.subarray(0, 1));
				held = held.byteLength > 1 ? held.subarray(1) : null;
				if (drained && held !== null) drained = writeHeld();
			} else {
				// uWS does not send its own buffer once a callback is set. An
				// empty cork does.
				res.cork(() => {});
			}
			if (drained) finish(true);
			else if (!settled) {
				clearTimer(timer);
				timer = setTimer(expire, timeoutMs);
			}
			return drained;
		});
	});
}

/**
 * drainCoalesced for a queue that holds exactly `(key, value)`, the shape every
 * sendCoalesced on an idle socket leaves: one send with no Map iterator, under
 * the same reentrancy guard. When that send leaves anything behind - the
 * serializer replaced the value or queued other keys - the general drain takes
 * over with the one send this pass has left, so the replacement, growth and
 * yield rules are drainCoalesced's own.
 *
 * @template T
 * @param {Map<string, T>} pending  must hold only `key`, set to `value`
 * @param {string} key
 * @param {T} value
 * @param {(value: T, key: string) => number} send
 * @returns {boolean | undefined}
 */
export function drainCoalescedEntry(pending, key, value, send) {
	if (drainingCoalesced !== null) return drainCoalesced(pending, send);
	drainingCoalesced = pending;
	let result;
	try { result = send(value, key); }
	finally { drainingCoalesced = null; }
	if (result === 2) return;
	const current = pending.get(key);
	if (Object.is(current, value)) {
		pending.delete(key);
		if (result === 0 || pending.size === 0) return;
	} else if (result === 0) {
		return;
	}
	return drainCoalesced(pending, send, 1);
}

/**
 * One connection's sendCoalesced queue: the newest pending value per key, in
 * insertion order. `awaitingDrain` is set when a flush stopped because the
 * socket answered with pressure (status 0 or 2). Until the next flush - from the
 * socket's drain event or the delivery policy's idle handler - sendCoalesced
 * only records the newest value, so overwrites behind backpressure cost no
 * serialization and no send attempt.
 * @extends {Map<any, any>}
 */
export class CoalescedQueue extends Map {
	awaitingDrain = false;
	/** Stands before the oldest entry while evictions follow each other. @type {Iterator<any> | null} */
	#oldest = null;

	/**
	 * Drop the entry that was queued first. New entries go to the end, so one
	 * iterator finds every next one: a fresh iterator would walk again over each
	 * entry that was dropped before.
	 */
	dropOldest() {
		this.#oldest ??= this.keys();
		this.delete(this.#oldest.next().value);
	}

	/**
	 * A flush ends the wait. It also lets go of the iterator, which would keep
	 * the tables that the map leaves behind as it grows and shrinks.
	 */
	startFlush() {
		this.awaitingDrain = false;
		this.#oldest = null;
	}
}

// Only nested drains need a set; the ordinary synchronous call owns one slot.
let drainingCoalesced = null;
const parentDrains = new Set();

/**
 * Drain a coalesce-by-key buffer.
 *
 * Iterates entries in insertion order and calls `send` for each, using the
 * uWS send-status contract (see platform.js): 1 = sent clean, 0 = enqueued
 * behind backpressure (accepted and delivered in order, but the socket is
 * now under pressure), 2 = dropped past maxBackpressure. A sent (1) or
 * enqueued (0) entry is removed from the map; a dropped (2) entry is retained
 * for a later flush. The drain continues while sends land clean and STOPS the
 * moment the socket signals pressure - the first enqueued-behind-backpressure
 * (0) or dropped (2) result - so a backpressured socket is never pushed
 * harder and a healthy one drains all of its pending keys in one pass.
 *
 * Reentrant calls for the same map only enqueue. The active drain retains
 * replacements made by `send` and visits the new value before later keys.
 * Repeated replacement or growth yields after bounded work. A true return
 * asks the caller to schedule a continuation.
 *
 * Map insertion order is preserved across overwrites: setting an existing
 * key replaces the value but keeps the original slot. Latest value wins,
 * order is stable.
 *
 * @template T
 * @param {Map<string, T>} pending
 * @param {(value: T, key: string) => number} send  uWS send status: 1 sent clean, 0 enqueued-under-backpressure, 2 dropped
 * @param {number} [budget]  sends this pass may make; twice the queue size by default
 * @returns {boolean | undefined} true when reentrant work needs a continuation
 */
export function drainCoalesced(pending, send, budget) {
	const previous = drainingCoalesced;
	if (previous !== null) {
		if (previous === pending || parentDrains.has(pending)) return;
		parentDrains.add(previous);
	}
	drainingCoalesced = pending;
	let remaining = budget === undefined ? pending.size * 2 : budget;
	let yielded = false;
	try {
		for (const [key, first] of pending) {
			let value = first;
			let retried = false;
			for (;;) {
				if (remaining-- === 0) return true;
				const result = send(value, key);
				if (result === 2) return;
				if (Object.is(pending.get(key), value)) {
					pending.delete(key);
					if (result === 0) return;
					break;
				}
				if (result === 0) return;
				if (!pending.has(key)) break;
				if (retried) { yielded = true; break; }
				retried = true;
				value = pending.get(key);
			}
		}
		return yielded;
	} finally {
		drainingCoalesced = previous;
		if (previous !== null) parentDrains.delete(previous);
	}
}

/** Self-replacement depth per entry: how many consecutive values led to it. */
const selfReplacements = new WeakMap();

/**
 * Record that `current` replaced `previous` under `key` while `previous` was
 * being serialized. A chain of such replacements longer than
 * MAX_COALESCED_SELF_REPLACEMENTS means the value queues its own key on every
 * serialization: the key is dropped and the returned RangeError is reported (or
 * thrown to the caller that set `previous`). Otherwise returns null and the
 * drain sends `current` in the same slot.
 *
 * @param {Map<string, object>} pending
 * @param {string} key
 * @param {object} previous
 * @param {object} current
 * @returns {RangeError | null}
 */
export function supersededCoalesced(pending, key, previous, current) {
	const depth = (selfReplacements.get(previous) ?? 0) + 1;
	if (depth < MAX_COALESCED_SELF_REPLACEMENTS) {
		selfReplacements.set(current, depth);
		return null;
	}
	pending.delete(key);
	return new RangeError('a sendCoalesced value queued its own key from inside its serialization ' + depth + ' times in a row; the key was dropped');
}

/**
 * Collapse events that share a `coalesceKey` so only the latest value
 * survives in the batch. Events without a `coalesceKey` pass through
 * unchanged. The latest occurrence's position is preserved (so the
 * order of non-collapsed events is stable, and the surviving entry
 * appears at the position the latest value arrived in).
 *
 * Use case: high-frequency `publishBatched` calls carrying many
 * cursor / presence / price-tick events, where intermediate values are
 * noise. Tagging each with a `coalesceKey` (e.g. `'cursor:' + userId`)
 * lets a single batch deliver only the latest position per user even
 * if the caller submitted hundreds.
 *
 * Pure helper: returns the input array untouched (same reference) when
 * no event carries a `coalesceKey`, so the common no-coalesce path
 * pays only one linear scan.
 *
 * @template {{ coalesceKey?: string }} T
 * @param {T[]} messages
 * @returns {T[]}
 */
export function collapseByCoalesceKey(messages) {
	let hasCoalesce = false;
	for (let i = 0; i < messages.length; i++) {
		if (messages[i].coalesceKey !== undefined) { hasCoalesce = true; break; }
	}
	if (!hasCoalesce) return messages;
	/** @type {Map<string, number>} */
	const lastByKey = new Map();
	for (let i = 0; i < messages.length; i++) {
		const key = messages[i].coalesceKey;
		if (key !== undefined) lastByKey.set(key, i);
	}
	const out = [];
	for (let i = 0; i < messages.length; i++) {
		const key = messages[i].coalesceKey;
		if (key === undefined || lastByKey.get(key) === i) {
			out.push(messages[i]);
		}
	}
	return out;
}

/**
 * Cap on the number of connections the 1 Hz pressure sampler reads
 * `getBufferedAmount()` for in a single tick. Each read is one C++ call, but a
 * worker holding tens of thousands of sockets would still pay a measurable
 * per-tick cost if it walked every one, so the walk is bounded: at or below the
 * cap the aggregate is exact; above it the reported figures are a bounded
 * sample of the connection set (documented on `PressureSnapshot`). This walk
 * is off the publish fast path entirely - it runs only on the sampler tick.
 */
export const BACKPRESSURE_SAMPLE_CAP = 1024;

/**
 * A sampled connection counts toward `backpressuredConnections` when it holds
 * more than this many bytes of un-flushed outbound at sample time. Set above
 * the transient in-flight bytes of a healthy flush so a normal high-throughput
 * consumer does not register, while a wedged slow consumer - whose queue climbs
 * toward `maxBackpressure` (1 MB default), where uWS begins dropping frames -
 * does.
 */
export const BACKPRESSURE_SAMPLE_THRESHOLD_BYTES = 64 * 1024;

/**
 * Record one exact uWS `dropped` callback into the current pressure window.
 * The callback's ArrayBuffer is valid only for that synchronous callback, so
 * retain only its byte length and never the buffer itself.
 *
 * @param {{ droppedFramesWindow: number, droppedBytesWindow: number }} target
 * @param {{ byteLength: number, events?: number }} message `events` when the frame carried several
 */
export function recordBackpressureDrop(target, message) {
	target.droppedFramesWindow += message.events ?? 1;
	target.droppedBytesWindow += message.byteLength;
}

/**
 * Close and reset the exact drop window. Kept separate from the bounded queue
 * sampler: a drop that drains before the next tick, or occurs beyond the
 * sampler's 1,024-connection cap, must still be counted.
 *
 * @param {{ droppedFramesWindow: number, droppedBytesWindow: number }} target
 * @returns {{ droppedFrames: number, droppedBytes: number }}
 */
export function takeBackpressureDropWindow(target) {
	const droppedFrames = target.droppedFramesWindow;
	const droppedBytes = target.droppedBytesWindow;
	target.droppedFramesWindow = 0;
	target.droppedBytesWindow = 0;
	return { droppedFrames, droppedBytes };
}

/**
 * Walk up to `cap` connections, reading each one's outbound queue depth via
 * `getBufferedAmount()`, and fold the readings into two aggregate telemetry
 * figures: the worst queue depth seen, and the count of connections holding
 * more than `threshold` bytes at sample time. Zero-allocation apart from the
 * single result object - it folds inline over the connection iterable rather
 * than building an intermediate array, so the 1 Hz sampler pays a fixed,
 * bounded per-tick cost even on a worker holding tens of thousands of sockets.
 * A connection closing mid-walk throws from `getBufferedAmount()`; count it as
 * 0 (already gone). At or below the cap the figures are exact; above it they
 * are a bounded sample of the connection set.
 *
 * Pure with respect to everything but the supplied connections: the only
 * side-effecting boundary is `getBufferedAmount()`, so a unit test drives it
 * with mock connections and no real socket. Kept in this module (not inline in
 * the sampler) so the hot-path-sensitive bounded walk is unit-testable without
 * pulling the sampler's build-time-configured module graph.
 *
 * @param {Iterable<{ getBufferedAmount: () => number }>} connections
 * @param {number} cap  max connections to read this tick (bounds the cost)
 * @param {number} threshold  a reading strictly above this counts as backpressured
 * @param {((ws: any) => number) | null} [held]  bytes queued for a connection ahead
 *   of the transport (a delivery policy's held frames), added to its reading
 * @returns {{ maxBufferedBytes: number, backpressuredConnections: number, sampled: number }}
 */
export function foldConnectionBackpressure(connections, cap, threshold, held = null) {
	let maxBufferedBytes = 0;
	let backpressuredConnections = 0;
	let sampled = 0;
	for (const ws of connections) {
		if (sampled >= cap) break;
		let amt;
		try { amt = ws.getBufferedAmount() + (held === null ? 0 : held(ws)); } catch { amt = 0; }
		if (amt > maxBufferedBytes) maxBufferedBytes = amt;
		if (amt > threshold) backpressuredConnections++;
		sampled++;
	}
	return { maxBufferedBytes, backpressuredConnections, sampled };
}
