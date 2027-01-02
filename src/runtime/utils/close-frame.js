import { isUtf8 } from 'node:buffer';
import { isOpenedSocket, isSocketClosed, TRANSPORT, transportOf, withoutSocket } from './socket-receiver.js';
import { ensureSocketRecord, socketRecord } from './socket-record.js';
import { types } from 'node:util';
import { noteRevocationReason } from './revocation-reason.js';
import { createFixedDelayQueue } from './timing-wheel.js';

// What `ws.end(code, reason)` may put in a close frame, on every surface.
//
// The transports disagree without it. uWS sends an EMPTY close payload for a
// code it will not send (the peer reads 1005, and the application's code is
// gone without a word), casts the code to 16 bits first (66536 goes out as
// 1000), and cuts a long reason at byte 123 even inside a character, which a
// conforming peer answers by failing the connection instead of reading it.
// The `ws` library behind `vite dev` throws on both instead. So the rule is
// applied here, once, and every surface sends what it says.
//
// Backpressure-safe close delivery (uWebSockets.js):
// uWS's `ws.end(code, reason)` emits its close frame through the same
// backpressure-checked send path as ordinary frames, so calling `end()` while
// the socket's outbound buffer is at or near `maxBackpressure` silently drops
// the close frame and sends only a TCP FIN. The client then observes 1006
// instead of the server's close code (4429, 4403, 1013, 1008, ...). When a
// socket is backed up near `maxBackpressure`, the guard marks it closing right
// away (blocking further sends, native topic fan-out, and inbound processing),
// waits for `drain` to bring buffered bytes below the threshold, and enforces
// a bounded deadline (`closeDrainTimeoutMs`) after which an unresponsive peer
// is forcefully terminated with `ws.close()`.

/** RFC 6455 5.5.1: a close payload is a two-byte code and at most 123 bytes of reason. */
export const MAX_CLOSE_REASON_BYTES = 123;

/** Default bounded wait (ms) for a backpressured socket to drain before forceful termination. */
export const DEFAULT_CLOSE_DRAIN_TIMEOUT_MS = 5000;

/** Extra headroom (bytes) reserved for TLS record framing + AEAD tag on SSLApp sockets. */
const TLS_CLOSE_FRAME_HEADROOM_BYTES = 64;

/**
 * Whether `code` may go on the wire in a close frame. 1004 is reserved; 1005,
 * 1006 and 1015 are only ever reported locally; 1016-2999 is registry and
 * extension space; 3000-4999 belongs to libraries and applications. uWS and
 * the `ws` library both send exactly this set.
 * @param {unknown} code
 * @returns {boolean}
 */
export function isSendableCloseCode(code) {
	if (!Number.isInteger(code)) return false;
	const n = /** @type {number} */ (code);
	return (n >= 1000 && n <= 1003) || (n >= 1007 && n <= 1014) || (n >= 3000 && n <= 4999);
}

/** @param {Uint8Array} bytes valid UTF-8 */
function clampAtCharacter(bytes) {
	if (bytes.length <= MAX_CLOSE_REASON_BYTES) return bytes;
	let cut = MAX_CLOSE_REASON_BYTES;
	// bytes[cut] is the first byte left out. A continuation byte there means a
	// character straddles the cut, so the cut moves back to that character's
	// lead byte and the whole character goes.
	while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--;
	return bytes.subarray(0, cut);
}

/**
 * Check a close request and return the reason to send.
 *
 * Throws a TypeError for a code that cannot go on the wire, for a reason with
 * no code (a close payload starts with its code, so there is nowhere to put
 * one), and for a reason that is neither text nor UTF-8 bytes. A reason
 * longer than 123 UTF-8 bytes is shortened at a character boundary; a lone
 * surrogate in a string is sent as U+FFFD. Bytes whose buffer was transferred
 * away are an empty reason, so the connection still closes with its code.
 *
 * @param {unknown} code
 * @param {unknown} reason
 * @returns {string | Uint8Array | undefined} undefined when there is no reason to send
 */
export function closeFrameReason(code, reason) {
	if (code !== undefined && typeof code !== 'number') {
		throw new TypeError(`a close code must be a number; got ${typeof code}`);
	}
	if (code !== undefined && !isSendableCloseCode(code)) {
		throw new TypeError(
			`close code ${code} cannot be sent: use 1000-1003, 1007-1014 or 3000-4999 ` +
			'(1005, 1006 and 1015 are reported locally and never sent)'
		);
	}
	if (reason === undefined || reason === null) return undefined;
	let bytes;
	if (typeof reason === 'string') {
		if (reason.length === 0) return undefined;
		// Every UTF-16 unit is at most 3 UTF-8 bytes, so a well-formed string of
		// 41 units or fewer always fits and goes through untouched.
		if (code !== undefined && reason.length * 3 <= MAX_CLOSE_REASON_BYTES && reason.isWellFormed()) return reason;
		bytes = Buffer.from(reason, 'utf8');
	} else if (ArrayBuffer.isView(reason)) {
		// A transferred buffer has no bytes left, and reading it throws.
		if (reason.buffer.detached) return undefined;
		bytes = new Uint8Array(reason.buffer, reason.byteOffset, reason.byteLength);
		if (bytes.length > 0 && !isUtf8(bytes)) throw new TypeError('a close reason must be UTF-8 text');
	} else if (types.isAnyArrayBuffer(reason)) {
		if (reason.detached) return undefined;
		bytes = new Uint8Array(reason);
		if (bytes.length > 0 && !isUtf8(bytes)) throw new TypeError('a close reason must be UTF-8 text');
	} else {
		throw new TypeError(`a close reason must be a string or UTF-8 bytes; got ${typeof reason}`);
	}
	if (bytes.length === 0) return undefined;
	if (code === undefined) throw new TypeError('a close reason needs a close code: the frame carries the reason after the code');
	return clampAtCharacter(bytes);
}

/**
 * @typedef {{
 *   maxBackpressure: number,
 *   closeDrainTimeoutMs?: number,
 *   isTls?: boolean,
 *   isRecoveryClose?: (ws: any) => boolean,
 *   onDeferClose?: (ws: any) => void
 * }} CloseGuardConfig
 */

/** Shared UTF-8 decoder used on the cold deferred-close path to snapshot mutable byte reasons into an immutable string. */
const closeReasonDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
const closeReasonEncoder = new TextEncoder();

/**
 * Sockets whose close frame is deferred waiting for backpressure to drain.
 * Shared through globalThis so duplicated runtime bundles see the same pending-close state.
 * @type {WeakMap<object, {
 *   code: number | undefined,
 *   sent: string | Uint8Array | undefined,
 *   neededBytes: number,
 *   maxBackpressure: number,
 *   recovery: boolean,
 *   proto: any,
 *   timeoutMs: number,
 *   queue: ReturnType<typeof createFixedDelayQueue> | null
 * }>}
 */
const PENDING_CLOSES_SLOT = Symbol.for('adapter-uws.ws.pending-closes');
const pendingCloses = /** @type {WeakMap<object, any>} */ (
	/** @type {any} */ (globalThis)[PENDING_CLOSES_SLOT] ??= new WeakMap()
);
const PENDING_CLOSES_STATE_SLOT = Symbol.for('adapter-uws.ws.pending-closes-state');
const pendingClosesState = /** @type {{ count: number }} */ (
	/** @type {any} */ (globalThis)[PENDING_CLOSES_STATE_SLOT] ??= { count: 0 }
);

/** Socket whose deferred recovery close is currently executing native `end()`. @type {object | null} */
let activeDeferredRecoveryWs = null;

/** Server close intent during the synchronous native close callback at a drain deadline. @type {{ws: object, code: number, sent: string | undefined} | null} */
let activeDeadlineClose = null;

/** Non-enumerable `send` installed while a socket is pending-close: refuses all further outbound frames immediately. */
function droppedClosingSend() {
	return 2;
}

/** Identifies the pending-close native refusal across duplicated runtime bundles. */
export const CLOSE_PENDING_SUBSCRIBE = Symbol.for('adapter-uws.ws.close-pending-subscribe');

/** Non-enumerable `subscribe` installed while a socket is pending-close: refuses new native topic joins. */
function blockedClosingSubscribe() {
	return false;
}
Object.defineProperty(blockedClosingSubscribe, CLOSE_PENDING_SUBSCRIBE, { value: true });

/**
 * Non-enumerable `close` installed while a socket is pending-close: cancels the
 * deadline timer and closes natively. A close that waits only for the end of a
 * cork is as good as sent, so its frame still goes out.
 */
function guardedClosingClose() {
	if (corked.includes(this) && pendingCloses.get(this)?.neededBytes === 0) return;
	clearPendingClose(this);
	const proto = Object.getPrototypeOf(this);
	if (proto !== null && typeof proto.close === 'function') return proto.close.call(this);
}

const DROPPED_SEND = Object.freeze({ value: droppedClosingSend, writable: true, configurable: true, enumerable: false });
const BLOCKED_SUBSCRIBE = Object.freeze({ value: blockedClosingSubscribe, writable: true, configurable: true, enumerable: false });
const GUARDED_CLOSE = Object.freeze({ value: guardedClosingClose, writable: true, configurable: true, enumerable: false });

/**
 * Invoke native `end` with normalized arguments.
 * @param {any} ws
 * @param {Function} nativeEnd
 * @param {number | undefined} code
 * @param {string | Uint8Array | undefined} sent
 */
function invokeNativeEnd(ws, nativeEnd, code, sent) {
	if (code === undefined) return nativeEnd.call(ws);
	if (sent === undefined) return nativeEnd.call(ws, code);
	return nativeEnd.call(ws, code, sent);
}

/**
 * Wire byte size of the RFC 6455 close frame (2-byte header + optional 2-byte code + UTF-8 reason).
 * @param {number | undefined} code
 * @param {string | Uint8Array | undefined} sent
 * @returns {number}
 */
function closeFrameWireBytes(code, sent) {
	if (code === undefined) return 2;
	if (sent === undefined) return 4;
	return 4 + (typeof sent === 'string' ? Buffer.byteLength(sent) : sent.byteLength);
}

/**
 * Not shared through globalThis: the callback below leaves the close code and
 * the recovery flag in this copy, and the close hook of the socket reads them
 * from the copy that deferred it.
 * @type {Map<number, ReturnType<typeof createFixedDelayQueue>>}
 */
const closeDeadlineQueues = new Map();

/**
 * Drop an empty per-timeout queue so distinct test timeouts do not accumulate.
 * @param {number} timeoutMs
 * @param {ReturnType<typeof createFixedDelayQueue>} queue
 */
function releaseCloseDeadlineQueue(timeoutMs, queue) {
	if (queue.size === 0 && closeDeadlineQueues.get(timeoutMs) === queue) {
		closeDeadlineQueues.delete(timeoutMs);
	}
}

/**
 * Shared fixed-delay queue for all backpressure-deferred closes sharing a timeout.
 * @param {number} timeoutMs
 */
function getCloseDeadlineQueue(timeoutMs) {
	let queue = closeDeadlineQueues.get(timeoutMs);
	if (queue !== undefined) return queue;
	queue = createFixedDelayQueue(timeoutMs, (ws, entry) => {
		if (pendingCloses.get(ws) !== entry) {
			releaseCloseDeadlineQueue(timeoutMs, queue);
			return;
		}
		pendingCloses.delete(ws);
		pendingClosesState.count--;
		entry.queue = null;
		releaseCloseDeadlineQueue(timeoutMs, queue);
		const proto = entry.proto;
		if (typeof proto.close === 'function') {
			const previousRecovery = activeDeferredRecoveryWs;
			const previousDeadlineClose = activeDeadlineClose;
			if (entry.recovery) activeDeferredRecoveryWs = ws;
			if (entry.code !== undefined) activeDeadlineClose = { ws, code: entry.code, sent: entry.sent };
			try { proto.close.call(ws); }
			catch { /* socket already closed */ }
			finally {
				activeDeferredRecoveryWs = previousRecovery;
				activeDeadlineClose = previousDeadlineClose;
			}
		}
	});
	closeDeadlineQueues.set(timeoutMs, queue);
	return queue;
}

/**
 * Mark a backpressured socket as closing and wait for `drain` (bounded by
 * `closeDrainTimeoutMs`) before issuing native `end(code, reason)`.
 *
 * @param {object} ws
 * @param {any} proto
 * @param {CloseGuardConfig} cfg
 * @param {number | undefined} code
 * @param {string | Uint8Array | undefined} sent
 * @param {number} neededBytes
 */
function deferClose(ws, proto, cfg, code, sent, neededBytes) {
	const recovery = typeof cfg.isRecoveryClose === 'function' ? Boolean(cfg.isRecoveryClose(ws)) : false;
	const timeoutMs = typeof cfg.closeDrainTimeoutMs === 'number' && cfg.closeDrainTimeoutMs > 0
		? cfg.closeDrainTimeoutMs
		: DEFAULT_CLOSE_DRAIN_TIMEOUT_MS;

	// Prevent further frames or topic joins from entering the outbound buffer while draining.
	// A socket the application froze takes no methods, and waits only for the end of its cork.
	if (Object.isExtensible(ws)) {
		Object.defineProperty(ws, 'send', DROPPED_SEND);
		Object.defineProperty(ws, 'subscribe', BLOCKED_SUBSCRIBE);
		if (typeof proto.close === 'function') Object.defineProperty(ws, 'close', GUARDED_CLOSE);
	}

	// Snapshot mutable binary reasons into an immutable UTF-8 string on this cold
	// path so caller buffer reuse after `ws.end(code, buf)` cannot mutate the
	// close frame delivered once the socket drains.
	const frozenSent = sent === undefined || typeof sent === 'string'
		? sent
		: closeReasonDecoder.decode(sent);

	const queue = getCloseDeadlineQueue(timeoutMs);
	const entry = {
		code,
		sent: frozenSent,
		neededBytes,
		maxBackpressure: cfg.maxBackpressure,
		recovery,
		proto,
		timeoutMs,
		queue
	};
	if (!pendingCloses.has(ws)) pendingClosesState.count++;
	pendingCloses.set(ws, entry);
	queue.schedule(ws, entry);

	// Unsubscribe from native uWS topics so C++ TopicTree fan-out (`app.publish`)
	// stops queueing frames onto this closing socket. Logical subscriptions in
	// `userData[WS_SUBSCRIPTIONS]` stay intact, because the close is pending by
	// now, so the close hook and accounting observe the exact memberships the
	// connection held.
	if (typeof proto.getTopics === 'function' && typeof proto.unsubscribe === 'function') {
		try {
			const topics = proto.getTopics.call(ws);
			if (Array.isArray(topics)) {
				for (let i = 0; i < topics.length; i++) {
					try { proto.unsubscribe.call(ws, topics[i]); } catch { /* already unsubscribed or gone */ }
				}
			}
		} catch { /* socket already gone */ }
	}

	if (typeof cfg.onDeferClose === 'function') {
		try { cfg.onDeferClose(ws); } catch { /* best-effort backlog cancel */ }
	}
}

/**
 * The sockets inside a `cork` callback, innermost last. uWS sends the close frame
 * of a socket that is ended in there, but ends its TCP connection only when the
 * cork is one of its own callbacks for incoming data. In any other, a timer's for
 * example, the client would see the close with the next timeout, so `end` waits
 * for the end of the cork.
 * @type {object[]}
 */
const corked = [];

/** The outermost cork of `ws` is over: send the close that waited for it. */
function uncorked() {
	const ws = corked.pop();
	if (pendingClosesState.count !== 0 && !corked.includes(ws)) flushPendingClose(/** @type {object} */ (ws));
}

/**
 * @param {object} ws
 * @param {Function} native - the `cork` of the transport
 * @param {unknown} callback
 */
export function corkSocket(ws, native, callback) {
	corked.push(ws);
	try { return native.call(ws, callback); }
	finally { uncorked(); }
}

let upgrading = false;

/** Called first in open, before anything there can end the socket. @param {object} ws */
export function beginOpen(ws) {
	if (upgrading) corked.push(ws);
}

/**
 * Run `upgrade`, which calls `res.upgrade`, inside `res.cork`. `late` says that
 * the request handler has returned: open then runs in a cork that uWS
 * does not follow up on, see `corked`.
 *
 * @param {{ cork(callback: () => void): unknown }} res
 * @param {boolean} late
 * @param {() => void} upgrade
 */
export function corkUpgrade(res, late, upgrade) {
	const depth = corked.length;
	upgrading = late;
	try { res.cork(upgrade); }
	finally {
		upgrading = false;
		if (corked.length > depth) uncorked();
	}
}

/**
 * The `end` a guarded socket answers with. The transport's own `end` is the
 * one on the socket's prototype, which the guard shadows and never changes.
 * @this {any}
 * @param {unknown} [code]
 * @param {unknown} [reason]
 */
function guardedEnd(code, reason) {
	if (this == null || !(isOpenedSocket(this) || Object.hasOwn(this, 'end'))) throw withoutSocket('end');
	const proto = transportOf(this);
	const nativeEnd = proto !== null ? proto.end : undefined;
	if (typeof nativeEnd !== 'function') {
		throw new TypeError('socket prototype has no end() method');
	}
	let sent;
	if (code !== undefined || reason !== undefined) {
		sent = closeFrameReason(code, reason);
	}
	// Idempotent: a closed socket is left alone, and a second `end()` while a
	// backpressure-deferred close is already armed keeps the original close
	// code/reason and deadline.
	if (isSocketClosed(this)) return;
	if (pendingClosesState.count !== 0 && pendingCloses.has(this)) return;
	if (code !== undefined || reason !== undefined) {
		noteRevocationReason(code, sent);
	}
	const normalizedCode = /** @type {number | undefined} */ (code);
	const cfg = socketRecord(this)?.closeConfig;
	if (cfg !== undefined && cfg.maxBackpressure > 0 && typeof proto.getBufferedAmount === 'function') {
		let buffered = 0;
		try { buffered = proto.getBufferedAmount.call(this); }
		catch { /* socket already gone; let nativeEnd surface the transport error */ }
		if (buffered > 0) {
			const neededBytes = closeFrameWireBytes(normalizedCode, sent) + (cfg.isTls ? TLS_CLOSE_FRAME_HEADROOM_BYTES : 0);
			// A frozen socket takes no methods that would hold it back.
			if (buffered + neededBytes >= cfg.maxBackpressure && Object.isExtensible(this)) {
				deferClose(this, proto, cfg, normalizedCode, sent, neededBytes);
				return;
			}
		}
	}
	if (corked.length !== 0 && corked.includes(this)) {
		deferClose(this, proto, cfg ?? {}, normalizedCode, sent, 0);
		return;
	}
	return invokeNativeEnd(this, nativeEnd, normalizedCode, sent);
}

export const GUARDED_END = Object.freeze({ value: guardedEnd, writable: true, configurable: true, enumerable: false });

/**
 * Dispatch a trusted adapter close through this socket's close guard without
 * reading an application-shadowable ws.end property.
 * guardCloseFrames() must have registered the socket first.
 * @param {object} ws
 * @param {unknown} [code]
 * @param {unknown} [reason]
 */
export function endWithCloseGuard(ws, code, reason) {
	return guardedEnd.call(ws, code, reason);
}

/**
 * Route every `end()` on one socket through the close rule,
 * the application's calls included. Installed on the socket itself, not on
 * the transport's shared prototype, so a uWS server the application runs
 * beside the adapter keeps the transport's own behaviour. Non-enumerable,
 * because uWS hands the application this same object as its user data. A
 * socket that already has an own `end` - one guarded before, or a test
 * double that defines its own - keeps that method. Its configuration is still
 * registered so trusted adapter closes can dispatch through the guard.
 *
 * When `config` specifies a positive `maxBackpressure`, an `end()` called while
 * the socket's outbound buffer is too close to `maxBackpressure` to fit the
 * close frame is deferred until `drain` clears enough headroom (bounded by
 * `closeDrainTimeoutMs`, default 5000 ms).
 *
 * @param {object} ws
 * @param {CloseGuardConfig} [config]
 */
export function guardCloseFrames(ws, config) {
	if (/** @type {any} */ (ws)[TRANSPORT] !== undefined) return;
	const hasOwnEnd = Object.hasOwn(ws, 'end');
	if (hasOwnEnd && socketRecord(ws)?.closeConfig !== undefined) return;
	const proto = Object.getPrototypeOf(ws);
	if (proto === null || typeof proto.end !== 'function') return;
	if (config != null) ensureSocketRecord(ws).closeConfig = config;
	if (hasOwnEnd) return;
	Object.defineProperty(ws, 'end', GUARDED_END);
}

/**
 * Whether `ws` has a backpressure-deferred close waiting for `drain`.
 * @param {object} ws
 * @returns {boolean}
 */
export function isClosePending(ws) {
	return pendingClosesState.count !== 0 && pendingCloses.has(ws);
}

/**
 * Whether `ws` is currently inside a deferred recovery close's native `end()`
 * dispatch (used by the `close` callback to preserve `ctx.recovery = true`).
 * @param {object} ws
 * @returns {boolean}
 */
export function isDeferredRecoveryClose(ws) {
	return activeDeferredRecoveryWs === ws;
}

/**
 * Read the server's intended code and reason during a close callback invoked
 * by the native drain deadline. The close hook can use the intent to tear
 * down application state even when the peer saw an abnormal disconnect.
 * @param {object} ws
 * @returns {{code: number, message: ArrayBuffer} | undefined}
 */
export function getCloseDeadlineIntent(ws) {
	const active = activeDeadlineClose;
	if (active?.ws !== ws) return undefined;
	return { code: active.code, message: closeReasonEncoder.encode(active.sent).buffer };
}

/**
 * Cancel any pending backpressure-deferred close and release its deadline timer.
 * Must be called from the socket `close` callback so peer disconnects and
 * forceful closes leave zero dangling timers.
 * @param {object} ws
 */
export function clearPendingClose(ws) {
	if (pendingClosesState.count === 0) return;
	const entry = pendingCloses.get(ws);
	if (entry === undefined) return;
	pendingCloses.delete(ws);
	pendingClosesState.count--;
	if (entry.queue !== null) {
		const queue = entry.queue;
		entry.queue = null;
		queue.cancel(ws);
		releaseCloseDeadlineQueue(entry.timeoutMs, queue);
	}
}

/**
 * Flush a pending backpressure-deferred close from the socket's `drain` callback.
 *
 * Returns `true` whenever the socket is in pending-close (either still waiting
 * for further drain, or just ended), telling the caller to skip all remaining
 * drain work (delivery-authorization flush, lease grants, coalesced flush, app
 * drain hook). Returns `false` for normal sockets with no pending close.
 *
 * @param {object} ws
 * @returns {boolean}
 */
export function flushPendingClose(ws) {
	if (pendingClosesState.count === 0) return false;
	const entry = pendingCloses.get(ws);
	if (entry === undefined) return false;
	const proto = transportOf(ws);
	if (proto !== null && typeof proto.getBufferedAmount === 'function') {
		let buffered = 0;
		try { buffered = proto.getBufferedAmount.call(ws); }
		catch {
			clearPendingClose(ws);
			return true;
		}
		if (buffered > 0 && buffered + entry.neededBytes >= entry.maxBackpressure) {
			return true;
		}
	}
	clearPendingClose(ws);
	if (proto === null || typeof proto.end !== 'function') return true;
	const previousRecovery = activeDeferredRecoveryWs;
	if (entry.recovery) activeDeferredRecoveryWs = ws;
	try {
		invokeNativeEnd(ws, proto.end, entry.code, entry.sent);
	} catch {
		/* socket already closed */
	} finally {
		activeDeferredRecoveryWs = previousRecovery;
	}
	return true;
}
