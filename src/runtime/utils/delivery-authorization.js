import { types } from 'node:util';
import { setTimer, clearTimer } from '../runtime.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { WS_PLATFORM } from './ws-symbols.js';
import { isClosePending } from './close-frame.js';
import { createBatchDelivery } from './received-batch.js';
import { createOversizedCheck } from './oversized-report.js';
import { MIN_COMPRESS_TEXT_BYTES, MIN_COMPRESS_BINARY_BYTES } from './ws-compress.js';
import { activeTraceContext, runWithTraceContext } from '../tracing.js';
import { compiledMembers } from './compiled-members.js';

// Recipient delivery authorization: an opt-in, worker-wide policy that every
// adapter-built application frame passes on its way to one socket.
//
// A frame the policy admits synchronously goes straight to the transport. A
// frame whose decision is still pending, or that meets bytes the transport has
// not flushed yet, waits in a per-socket FIFO, and every later frame for that
// socket - control frames included - queues behind it, so nothing overtakes a
// held frame. Held frames reach the transport only while its own buffer is
// empty: an application frame is decided as late as possible, and a frame
// handed to an empty buffer is never dropped by it.
//
// Without a policy every entry point is one branch in front of the native call.
//
// Binary frames are adapter-built and never mutated once handed to a sender,
// so a held frame is retained by reference, never copied.

/** A delivery the policy refused. A retry-class close: admission decides again. */
export const DELIVERY_REFUSED_CLOSE_CODE = 1013;

/** A policy that threw, answered with a non-boolean, or exceeded its time bound. */
export const DELIVERY_FAILED_CLOSE_CODE = 1011;

/** Policy time bound per pending decision, in milliseconds, unless configured. */
export const DEFAULT_DELIVERY_TIMEOUT_MS = 5000;

/** Pending-byte bound per socket when the surface supplies no transport bound. */
export const DEFAULT_DELIVERY_PENDING_BYTES = 1048576;

// The longest delay a timer honors; Node clamps a longer one to 1 ms.
const MAX_TIMEOUT_MS = 2147483647;
// Charged per held frame on top of its payload: the entry object and its queue
// slot, about 100 bytes on 64-bit Node, rounded up.
const ENTRY_OVERHEAD_BYTES = 128;
// A delivered prefix longer than this is cut from the queue array.
const COMPACT_AFTER = 1024;
const REPLAY_PREFIX = '__replay:';
const OPTION_KEYS = new Set(['maxPendingBytes', 'timeoutMs']);

const APPLICATION = 0;
const CONTROL = 1;

const CLOSE_REASONS = Object.freeze({
	denied: 'Delivery not authorized',
	'invalid-result': 'Delivery authorization failed',
	error: 'Delivery authorization failed',
	unattributed: 'Delivery authorization failed',
	reset: 'Delivery authorization failed',
	timeout: 'Delivery authorization timed out'
});

function refusal(reason, error) {
	return { reason, error };
}

// Raised when a caller invokes send/control on a socket whose close event
// already arrived, without invoking `ws.send()` on a closed recipient.
function closedSocketError() {
	return new Error('Invalid access of closed WebSocket');
}

// A decision abandoned because its connection closed: nothing to report.
const CLOSED = Object.freeze(refusal('closed'));

// The recipient left a topic of the frame before it was decided.
const LEFT = Object.freeze(refusal('left'));

// A fan-out names its audience: the topic of a single event, or the events of a
// grouped frame. Whether the recipient is still on every topic of the frame.
function holds(ws, audience) {
	if (audience === null) return true;
	if (typeof audience === 'string') return ws.isSubscribed(audience);
	let last = null;
	for (const { topic } of audience) {
		if (topic !== last && !ws.isSubscribed(last = topic)) return false;
	}
	return true;
}

function isThenable(value) {
	return value !== null && (typeof value === 'object' || typeof value === 'function') &&
		typeof value.then === 'function';
}

function requestIdOf(ws) {
	try { return ws.getUserData()?.[WS_PLATFORM]?.requestId ?? null; } catch { return null; }
}

function reportDenied(ws, closeCode) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.delivery-authorization',
		event: 'delivery-authorization.denied',
		severity: 'warn',
		dataClass: 'pseudonymous',
		message: 'The delivery policy refused a frame and its connection is closed; closeCode is 1013, or null when it was already closed.',
		attributes: { requestId: requestIdOf(ws), reason: 'denied', closeCode }
	});
}

// A frame that cannot be described failed to parse, and a parser error quotes
// the text it read: only the error class is reported for it.
function failureDetail(reason, error) {
	if (error === undefined) return null;
	if (reason !== 'error') return { name: typeof error?.name === 'string' ? error.name : 'Error' };
	return diagnosticError(error);
}

// Kept apart from reportDenied: each emission block is read on its own.
function reportFailed(ws, reason, error, closeCode) {
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.delivery-authorization',
		event: 'delivery-authorization.failed',
		severity: 'error',
		dataClass: reason === 'error' ? 'application' : 'pseudonymous',
		message: 'The delivery policy could not decide a frame and its connection is closed; closeCode is 1011, or null when it was already closed.',
		attributes: {
			requestId: requestIdOf(ws),
			reason,
			closeCode,
			error: failureDetail(reason, error)
		}
	});
}

const UNSNAPSHOTTABLE = Symbol('delivery-auth-unsnapshottable');
const MAX_SNAPSHOT_DEPTH = 8;
const MAX_SNAPSHOT_KEYS = 32;

class AuthSnapshot {
	/** @param {unknown} value */
	constructor(value) {
		this.value = value;
	}
}

/**
 * Snapshot a plain JSON-safe value into a detached copy before serialization so
 * authorized text fan-outs can skip `JSON.parse(payload)` without TOCTOU or
 * `toJSON`/getter/Proxy divergence. Anything outside the fast plain-value set
 * returns `UNSNAPSHOTTABLE` and falls back to `JSON.parse(payload)` once.
 * @param {unknown} value
 * @param {number} depth
 * @returns {unknown}
 */
function snapshotValue(value, depth) {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
	if (typeof value === 'number') return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
	if (typeof value !== 'object' || depth >= MAX_SNAPSHOT_DEPTH) return UNSNAPSHOTTABLE;
	if (Array.isArray(value) || types.isProxy(value)) return UNSNAPSHOTTABLE;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return UNSNAPSHOTTABLE;
	// What JSON.rawJSON() returns looks like an object with one string field.
	if (proto === null && /** @type {any} */ (JSON).isRawJSON?.(value)) return UNSNAPSHOTTABLE;
	if ('toJSON' in value) return UNSNAPSHOTTABLE;
	const keys = Object.keys(value);
	if (keys.length > MAX_SNAPSHOT_KEYS) return UNSNAPSHOTTABLE;
	/** @type {Record<string, unknown>} */
	const out = {};
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i];
		if (k === '__proto__') return UNSNAPSHOTTABLE;
		const desc = Object.getOwnPropertyDescriptor(value, k);
		if (!desc || !('value' in desc)) return UNSNAPSHOTTABLE;
		const raw = desc.value;
		if (raw === undefined || typeof raw === 'function' || typeof raw === 'symbol' || typeof raw === 'bigint') {
			return UNSNAPSHOTTABLE;
		}
		const snap = snapshotValue(raw, depth + 1);
		if (snap === UNSNAPSHOTTABLE) return UNSNAPSHOTTABLE;
		Object.defineProperty(out, k, { value: snap, writable: true, enumerable: true, configurable: true });
	}
	return out;
}

// One logical message as the policy sees it, frozen: the same object is shown
// to every recipient's check. A replay-channel frame is shown under the topic
// it replays.
function message(topic, event, data, binary) {
	if (topic.charCodeAt(0) === 95 && topic.startsWith(REPLAY_PREFIX)) {
		return Object.freeze({ topic: topic.substring(REPLAY_PREFIX.length), event, data, binary, kind: 'replay' });
	}
	return Object.freeze({ topic, event, data, binary, kind: 'message' });
}

// The logical messages one frame carries. A batch carries several and is
// admitted only when every one of them is.
function describe(payload, binary, topic) {
	if (binary) {
		if (typeof topic !== 'string') throw new TypeError('Unattributed binary delivery');
		return Object.freeze([message(topic, null, undefined, true)]);
	}
	const value = JSON.parse(payload);
	if (value === null || typeof value !== 'object') throw new TypeError('Unattributed delivery');
	if (value.type === 'batch') {
		const events = value.events;
		if (!Array.isArray(events) || events.length === 0) throw new TypeError('Invalid delivery batch');
		const defaultTopic = typeof value.topic === 'string' ? value.topic : null;
		const defaultEvent = typeof value.event === 'string' ? value.event : null;
		const messages = new Array(events.length);
		for (let i = 0; i < events.length; i++) {
			const item = events[i];
			if (item === null || typeof item !== 'object') {
				throw new TypeError('Unattributed batch delivery');
			}
			const itemTopic = typeof item.topic === 'string' ? item.topic : defaultTopic;
			if (itemTopic === null) {
				throw new TypeError('Unattributed batch delivery');
			}
			const itemEvent = item.event !== undefined ? item.event : defaultEvent;
			messages[i] = message(itemTopic, itemEvent ?? null, item.data, false);
		}
		return Object.freeze(messages);
	}
	if (value.type === 'request') {
		return Object.freeze([Object.freeze({ topic, event: value.event ?? null, data: value.data, binary: false, kind: 'request' })]);
	}
	if (typeof value.topic !== 'string') throw new TypeError('Unattributed delivery');
	return Object.freeze([message(value.topic, value.event ?? null, value.data, false)]);
}

/**
 * Create one delivery authorization boundary. Each surface (production worker,
 * test server, dev server) owns one and routes every adapter-built frame
 * through it.
 *
 * @param {{
 *   maxPendingBytes?: number,
 *   closeOnOverflow?: boolean,
 *   onIdle?: (ws: any) => void,
 *   onDrop?: (ws: any, bytes: number) => void
 * }} [surface] the surface's transport bound (its maxBackpressure), whether
 *   that bound closes a connection, a callback for a socket whose held frames
 *   drained or that has room again for a control frame it refused, and one for a frame dropped past the bound
 */
export function createDeliveryAuthorization(surface = {}) {
	const defaultMaxPendingBytes = Number.isSafeInteger(surface.maxPendingBytes) && surface.maxPendingBytes > 0
		? surface.maxPendingBytes
		: DEFAULT_DELIVERY_PENDING_BYTES;
	const closeOnOverflow = surface.closeOnOverflow === true;
	const onDrop = typeof surface.onDrop === 'function' ? surface.onDrop : null;
	const checkSize = createOversizedCheck();
	let onIdle = typeof surface.onIdle === 'function' ? surface.onIdle : null;
	let authorize = null;
	let maxPendingBytes = defaultMaxPendingBytes;
	let timeoutMs = DEFAULT_DELIVERY_TIMEOUT_MS;
	// Only sockets holding frames (or refused and awaiting their close) are here.
	/** @type {Map<object, any>} */
	const backlogs = new Map();
	// Sockets whose close event arrived: they answer like a closed native socket.
	const released = new WeakSet();
	// Gate operations in progress (a send, a publish walk, a drain, or an adapter
	// fan-out between begin and finish), and policy calls running inside them.
	// Every operation a policy issues while deciding is queued here and run, in
	// the order the policy issued them, once the outermost operation finished
	// and no decision is in progress.
	let depth = 0;
	let inPolicy = 0;
	let policySocket = null;
	let queued = null;
	let endings = 0;
	let recoverySocket = null;
	let endWaiters = [];

	function enter() {
		depth++;
	}

	// A decision resumed after an await runs outside any operation; a fan-out
	// the policy opens there must not run the queue while the policy still
	// decides. The operation waiting for that decision runs it afterwards.
	function leave() {
		if (depth > 1 || inPolicy > 0) { depth--; return; }
		try {
			while (queued !== null) {
				const jobs = queued;
				queued = null;
				for (const job of jobs) {
					// A deferred operation on a socket that closed meanwhile throws
					// as the native send would; nobody is left to tell.
					try { job(); } catch {}
				}
			}
		} finally {
			depth--;
		}
	}

	function defer(job) {
		(queued ??= []).push(job);
	}

	function alive(ws) {
		const backlog = backlogs.get(ws);
		return backlog !== undefined && !backlog.closed;
	}

	// true, a refusal, or a promise of one. Messages are checked in order and
	// the first refusal ends the walk. An event of a topic the recipient left is
	// not asked about.
	function decide(ws, messages, from, audience) {
		for (let i = from; i < messages.length; i++) {
			// A synchronous policy can close its socket on an earlier event.
			if (i && (released.has(ws) || isClosePending(ws))) return CLOSED;
			if (Array.isArray(audience) && !ws.isSubscribed(audience[i].topic)) return LEFT;
			let verdict;
			inPolicy++;
			const priorSocket = policySocket;
			policySocket = ws;
			try {
				verdict = authorize(ws, messages[i]);
				if (verdict === true) continue;
				if (verdict === false) return refusal('denied');
				if (isThenable(verdict)) return settle(ws, messages, i + 1, verdict, audience);
			} catch (error) {
				return refusal('error', error);
			} finally {
				inPolicy--;
				policySocket = priorSocket;
			}
			return refusal('invalid-result');
		}
		return true;
	}

	async function settle(ws, messages, from, pending, audience) {
		let verdict;
		try { verdict = await pending; }
		catch (error) { return refusal('error', error); }
		if (verdict === false) return refusal('denied');
		if (verdict !== true) return refusal('invalid-result');
		// A socket that closed meanwhile is not asked about again.
		if (from < messages.length && !alive(ws)) return CLOSED;
		return decide(ws, messages, from, audience);
	}

	// One parse per frame: a caller sending the same payload to many sockets
	// passes one cache, and a held frame keeps its cache for its decision.
	function messagesOf(payload, binary, topic, cache) {
		if (binary || cache == null) return describe(payload, binary, topic);
		if (cache.messages !== null && cache.payload === payload) return cache.messages;
		const messages = describe(payload, false, topic);
		cache.payload = payload;
		cache.messages = messages;
		return messages;
	}

	function decideFrame(ws, payload, binary, topic, cache, audience) {
		let messages;
		try {
			messages = messagesOf(payload, binary, topic, cache);
		} catch (error) {
			return refusal('unattributed', error);
		}
		return decide(ws, messages, 0, audience);
	}

	// `bytes` is what the bound counts, `held` the payload bytes the socket
	// holds: what bufferedAmount reports.
	function open(ws) {
		const backlog = {
			queue: [], head: 0, bytes: 0, held: 0, waiting: false, pumping: false, closed: false, failed: false, refused: false,
			timer: null, ending: null, endTimer: null
		};
		backlogs.set(ws, backlog);
		return backlog;
	}

	function settleEnding() {
		endings--;
		if (endings === 0 && endWaiters.length > 0) {
			const waiters = endWaiters;
			endWaiters = [];
			for (const resolve of waiters) resolve();
		}
	}

	function release(backlog) {
		backlog.closed = true;
		if (backlog.ending !== null) {
			backlog.ending = null;
			settleEnding();
		}
		if (backlog.timer !== null) { clearTimer(backlog.timer); backlog.timer = null; }
		if (backlog.endTimer !== null) { clearTimer(backlog.endTimer); backlog.endTimer = null; }
		backlog.queue.length = 0;
		backlog.head = 0;
		backlog.bytes = 0;
		backlog.held = 0;
	}

	// The one report rule: every refusal the policy returns is reported once. If
	// the connection was already closed when the decision landed - by the
	// policy, the application or the client - its closeCode is null.
	function report(ws, outcome, closeCode) {
		if (outcome === CLOSED || outcome === LEFT) return;
		try {
			if (outcome.reason === 'denied') reportDenied(ws, closeCode);
			else reportFailed(ws, outcome.reason, outcome.error, closeCode);
		} catch {}
	}

	function forget(ws, backlog) {
		if (backlogs.get(ws) === backlog) backlogs.delete(ws);
	}

	function fail(ws, backlog, outcome) {
		if (backlog.failed) return;
		backlog.failed = true;
		const gone = backlog.closed || released.has(ws) || isClosePending(ws);
		release(backlog);
		const code = gone ? null : outcome.reason === 'denied' ? DELIVERY_REFUSED_CLOSE_CODE : DELIVERY_FAILED_CLOSE_CODE;
		report(ws, outcome, code);
		if (code === null) { forget(ws, backlog); return; }
		// Inside an operation the connection is ended once that operation
		// finished, so whatever its close hook issues follows the fan-out
		// being decided. The released backlog refuses its frames meanwhile.
		if (depth > 0) defer(() => endRefused(ws, backlog, code, outcome.reason));
		else endRefused(ws, backlog, code, outcome.reason);
	}

	function endRefused(ws, backlog, code, reason) {
		if (isClosePending(ws)) { forget(ws, backlog); return; }
		try { ws.end(code, CLOSE_REASONS[reason]); }
		catch {
			forget(ws, backlog);
			released.add(ws);
		}
	}

	// A decision still pending when its connection closed: no timer, and a
	// report only if it later refuses.
	function settleClosed(ws, pending) {
		pending.then((verdict) => {
			enter();
			try { if (verdict !== true) report(ws, verdict, null); }
			finally { leave(); }
		});
	}

	function entryOf(kind, payload, binary, compress, topic, cache, receipt, audience) {
		// An application text frame retains its parse, so it is charged twice;
		// a control or binary frame once. Every held frame adds its entry.
		const parsed = !binary && kind === APPLICATION;
		const size = binary ? payload.byteLength : Buffer.byteLength(payload);
		// If a preceding held game frame is dropped, this one may need its
		// JSON representation and parse. Charge both before retaining them.
		const fallbackBytes = binary && receipt?.gameEnvelope !== undefined ? 2 * Buffer.byteLength(receipt.gameEnvelope) : 0;
		const bytes = (parsed ? 2 : 1) * size + ENTRY_OVERHEAD_BYTES + fallbackBytes;
		const kept = parsed ? cache ?? { payload: undefined, messages: null } : null;
		return { kind, payload, binary, compress, topic, size, bytes, verdict: undefined, cache: kept, receipt, audience };
	}

	function hold(backlog, entry) {
		backlog.queue.push(entry);
		backlog.bytes += entry.bytes;
		backlog.held += entry.size;
		if (entry.receipt !== null) entry.receipt.held = true;
	}

	function shift(backlog, entry) {
		backlog.queue[backlog.head++] = undefined;
		backlog.bytes -= entry.bytes;
		backlog.held -= entry.size;
		if (backlog.head > COMPACT_AFTER) {
			backlog.queue.splice(0, backlog.head);
			backlog.head = 0;
		}
	}

	// The recipient left a topic of the frame at the head of the queue. A single
	// event is dropped. A grouped frame makes way for its events, each decided
	// on its own and with its own compression.
	function takeApart(backlog, entry) {
		shift(backlog, entry);
		if (typeof entry.audience === 'string') {
			dropPendingReceipt(entry.receipt);
			return;
		}
		const later = backlog.queue.splice(backlog.head);
		for (const { env, compress, topic } of entry.audience) {
			hold(backlog, entryOf(APPLICATION, env, false, compress, null, null, null, topic));
		}
		for (const waiting of later) backlog.queue.push(waiting);
	}

	// A receipt is the caller's record of one frame: `held` while the gate keeps
	// the frame back, then the transport's status once it was handed over. A
	// frame refused or dropped while held is never handed over.
	function compressFrame(compress, payload, binary) {
		if (!compress) return false;
		if (binary || typeof payload !== 'string') {
			return payload != null && payload.byteLength >= MIN_COMPRESS_BINARY_BYTES;
		}
		// A UTF-16 unit is one to three bytes, so few strings need counting.
		const length = payload.length;
		if (length >= MIN_COMPRESS_TEXT_BYTES) return true;
		if (length * 3 < MIN_COMPRESS_TEXT_BYTES) return false;
		return Buffer.byteLength(payload) >= MIN_COMPRESS_TEXT_BYTES;
	}

	function transmit(ws, payload, binary, compress, receipt) {
		const status = ws.send(payload, binary, compressFrame(compress, payload, binary));
		if (receipt !== null) {
			receipt.held = false;
			receipt.status = status;
			if (status === 2) receipt.onDrop?.();
		}
		return status;
	}

	function wait(ws, backlog, entry, pending) {
		backlog.waiting = true;
		backlog.timer = setTimer(() => {
			backlog.timer = null;
			if (isClosePending(ws)) {
				backlog.failed = true;
				forget(ws, backlog);
				release(backlog);
				return;
			}
			fail(ws, backlog, refusal('timeout'));
		}, timeoutMs);
		pending.then((verdict) => {
			enter();
			try {
				// Closed or pending-close meanwhile: release already cleared the timer.
				if (backlog.closed || isClosePending(ws)) {
					if (!backlog.closed) {
						backlog.failed = true;
						forget(ws, backlog);
						release(backlog);
					}
					if (verdict !== true && !backlog.failed) report(ws, verdict, null);
					return;
				}
				clearTimer(backlog.timer);
				backlog.timer = null;
				backlog.waiting = false;
				if (verdict !== true && verdict !== LEFT) { fail(ws, backlog, verdict); return; }
				entry.verdict = verdict;
				pump(ws, backlog);
			} finally {
				leave();
			}
		});
	}

	function idle(ws) {
		if (onIdle === null || released.has(ws) || isClosePending(ws) || backlogs.has(ws)) return;
		try { onIdle(ws); } catch {}
	}

	function retire(ws, backlog) {
		backlogs.delete(ws);
		const ending = backlog.ending;
		release(backlog);
		if (isClosePending(ws)) return;
		if (ending !== null) {
			try { dispatchEnd(ws, ending.code, ending.reason, ending.recovery); } catch {}
		} else if (onIdle !== null) {
			// The surface's own flush reports its failures; none may escape into
			// the transport callback that drained this socket.
			try { onIdle(ws); } catch {}
		}
	}

	// true once every held frame reached the transport.
	function drainQueue(ws, backlog) {
		const queue = backlog.queue;
		while (backlog.head < queue.length) {
			if (isClosePending(ws)) {
				backlog.failed = true;
				forget(ws, backlog);
				release(backlog);
				return false;
			}
			const entry = queue[backlog.head];
			if (ws.getBufferedAmount() > 0) {
				// A decision taken before the transport filled is not reused:
				// the frame is decided again once the buffer drains.
				entry.verdict = undefined;
				return false;
			}
			if (entry.binary && entry.receipt?.useGameEnvelope?.()) {
				// A lower room sequence was dropped after this frame was queued.
				// Earlier frames retain their compact form. Decide the actual
				// replacement bytes before they reach the native socket.
				entry.payload = entry.receipt.gameEnvelope;
				entry.binary = false;
				entry.cache = { payload: undefined, messages: null };
				entry.verdict = undefined;
				const size = Buffer.byteLength(entry.payload);
				backlog.held += size - entry.size;
				entry.size = size;
			}
			if (entry.kind === APPLICATION) {
				let verdict = entry.verdict;
				entry.verdict = undefined;
				if (verdict === undefined) {
					verdict = typeof entry.audience === 'string' && !holds(ws, entry.audience)
						? LEFT
						: decideFrame(ws, entry.payload, entry.binary, entry.topic, entry.cache, entry.audience);
				}
				if (backlog.closed || isClosePending(ws)) {
					// The policy closed (or deferred-closed) the connection itself while deciding.
					if (!backlog.closed) {
						backlog.failed = true;
						forget(ws, backlog);
						release(backlog);
					}
					if (isThenable(verdict)) settleClosed(ws, verdict);
					else if (verdict !== true) fail(ws, backlog, verdict);
					return false;
				}
				if (verdict === LEFT || (verdict === true && !holds(ws, entry.audience))) {
					takeApart(backlog, entry);
					continue;
				}
				if (verdict !== true) {
					if (isThenable(verdict)) wait(ws, backlog, entry, verdict);
					else fail(ws, backlog, verdict);
					return false;
				}
				if (entry.binary && entry.receipt?.useGameEnvelope?.()) continue;
			}
			shift(backlog, entry);
			const status = transmit(ws, entry.payload, entry.binary, entry.compress, entry.receipt);
			if (backlog.closed || isClosePending(ws)) return false;
			// A refusal with unflushed transport bytes waits for the next drain;
			// with an empty buffer no drain follows (e.g. an oversized frame
			// dropped under closeOnBackpressureLimit: false), so draining
			// continues to later queued frames unless the socket closed.
			if (status === 2 && (typeof ws.getBufferedAmount !== 'function' || ws.getBufferedAmount() > 0)) {
				return backlog.head === queue.length;
			}
		}
		return true;
	}

	function pump(ws, backlog) {
		if (backlog.pumping || backlog.waiting || backlog.closed) return;
		if (isClosePending(ws)) {
			backlog.failed = true;
			forget(ws, backlog);
			release(backlog);
			return;
		}
		backlog.pumping = true;
		let drained = false;
		try {
			// Corked, so the frames handed on in one pass leave in one write.
			if (typeof ws.cork === 'function') ws.cork(() => { drained = drainQueue(ws, backlog); });
			else drained = drainQueue(ws, backlog);
		} catch {
			// The socket closed under the pump; nothing held can be delivered.
			backlog.failed = true;
			forget(ws, backlog);
			release(backlog);
		} finally {
			backlog.pumping = false;
		}
		if (drained) retire(ws, backlog);
		else if (backlog.refused && !backlog.closed && ws.getBufferedAmount() + backlog.bytes <= maxPendingBytes) {
			// Under a steady stream the queue may never run empty.
			backlog.refused = false;
			try { onIdle?.(ws); } catch {}
		}
	}

	function dropPendingReceipt(receipt) {
		if (receipt !== null) {
			receipt.held = false;
			receipt.status = 2;
			receipt.onDrop?.();
		}
		return 2;
	}

	function admit(ws, kind, payload, binary, compress, topic, cache, receipt, audience = null) {
		// A queued operation that runs after the policy was removed is the native
		// send; a socket whose close event arrived never receives a `ws.send()`.
		if (released.has(ws)) throw closedSocketError();
		if (isClosePending(ws)) return dropPendingReceipt(receipt);
		if (binary && receipt?.useGameEnvelope?.()) {
			payload = receipt.gameEnvelope;
			binary = false;
			cache = { payload: undefined, messages: null };
		}
		if (authorize === null) return transmit(ws, payload, binary, compress, receipt);
		let backlog = backlogs.get(ws);
		if (backlog === undefined) {
			if (kind === CONTROL) return transmit(ws, payload, binary, compress, receipt);
			if (ws.getBufferedAmount() === 0) {
				// A parse that may be held with the frame is kept for its re-decision.
				if (cache == null && !binary && kind === APPLICATION) cache = { payload: undefined, messages: null };
				const verdict = decideFrame(ws, payload, binary, topic, cache, audience);
				if (released.has(ws) || isClosePending(ws)) {
					// The policy closed (or deferred-closed) the connection itself while deciding:
					// report the decision under the one rule, then throw as a closed socket or
					// drop cleanly while pending-close without attempting `ws.send()`.
					if (isThenable(verdict)) settleClosed(ws, verdict);
					else if (verdict !== true) report(ws, verdict, null);
					if (released.has(ws)) throw closedSocketError();
					return dropPendingReceipt(receipt);
				}
				const left = verdict === LEFT || (verdict === true && !holds(ws, audience));
				if (left && typeof audience === 'string') return dropPendingReceipt(receipt);
				if (verdict === true && !left) {
					if (binary && receipt?.useGameEnvelope?.()) {
						return admit(ws, kind, receipt.gameEnvelope, false, compress, topic, null, receipt, audience);
					}
					return transmit(ws, payload, binary, compress, receipt);
				}
				backlog = open(ws);
				if (left || isThenable(verdict)) {
					const entry = entryOf(kind, payload, binary, compress, topic, cache, receipt, audience);
					hold(backlog, entry);
					if (left) {
						entry.verdict = LEFT;
						pump(ws, backlog);
					} else wait(ws, backlog, entry, verdict);
					return 0;
				}
				fail(ws, backlog, verdict);
				return 2;
			}
			backlog = open(ws);
		} else if (backlog.closed || backlog.ending !== null) {
			return dropPendingReceipt(receipt);
		}
		// Bounded like the transport's own buffer: a frame is refused once what
		// is already held, counted with the unflushed transport bytes, exceeds it.
		if (ws.getBufferedAmount() + backlog.bytes > maxPendingBytes) {
			if (backlog.head === backlog.queue.length) backlogs.delete(ws);
			else if (kind === CONTROL) backlog.refused = true;
			if (onDrop !== null) {
				try { onDrop(ws, binary ? payload.byteLength : Buffer.byteLength(payload)); } catch {}
			}
			// Closed once the operation in progress finished, as the transport
			// shuts the socket down after its own drop rather than inside it.
			if (closeOnOverflow) defer(() => { if (!isClosePending(ws)) { try { ws.close(); } catch {} } });
			return dropPendingReceipt(receipt);
		}
		hold(backlog, entryOf(kind, payload, binary, compress, topic, cache, receipt, audience));
		return 0;
	}

	// Each local subscriber admitted separately, corked, sharing one parse. Like
	// the native publish, the answer is whether the topic had a subscriber,
	// whatever each send returned.
	function walk(connections, topic, payload, binary, compress, logicalTopic, initCache) {
		const cache = initCache ?? { payload: undefined, messages: null };
		const deliver = (ws) => admit(ws, APPLICATION, payload, binary, compress, logicalTopic, cache, null, logicalTopic);
		let accepted = false;
		for (const socket of connections) {
			if (isClosePending(socket)) continue;
			try {
				// A closed socket throws here, as it would from the native publish walk.
				if (!socket.isSubscribed(topic)) continue;
				if (typeof socket.cork === 'function') socket.cork(() => { deliver(socket); });
				else deliver(socket);
				accepted = true;
			} catch {}
		}
		return accepted;
	}

	function dispatchEnd(ws, code, reason, recovery) {
		if (!recovery) return ws.end(code, reason);
		// uWS calls close synchronously inside end(). Scope this fact to the
		// actual native dispatch. A queued end can lose to a peer or policy.
		const previous = recoverySocket;
		recoverySocket = ws;
		try { return ws.end(code, reason); }
		finally { recoverySocket = previous; }
	}

	function endNow(ws, code, reason, recovery) {
		if (isClosePending(ws)) {
			const existing = backlogs.get(ws);
			if (existing !== undefined) {
				existing.failed = true;
				backlogs.delete(ws);
				release(existing);
			}
			return;
		}
		const backlog = backlogs.get(ws);
		if (backlog === undefined) return dispatchEnd(ws, code, reason, recovery);
		if (backlog.closed || backlog.ending !== null) return;
		backlog.ending = { code, reason, recovery };
		endings++;
		backlog.endTimer = setTimer(() => {
			backlog.endTimer = null;
			const ending = backlog.ending;
			forget(ws, backlog);
			release(backlog);
			try { dispatchEnd(ws, ending.code, ending.reason, ending.recovery); } catch {}
		}, timeoutMs);
	}

	function endConnection(ws, code, reason, recovery) {
		if (isClosePending(ws)) return;
		if (authorize === null || released.has(ws)) return dispatchEnd(ws, code, reason, recovery);
		if (inPolicy > 0) {
			defer(() => endNow(ws, code, reason, recovery));
			return;
		}
		enter();
		try { endNow(ws, code, reason, recovery); }
		finally { leave(); }
	}

	return Object.freeze(compiledMembers({
		/** Bind local and received batches to the same delivery policy. */
		batchDelivery(receiver) {
			return createBatchDelivery(receiver, this);
		},

		/** Whether an application policy is currently issuing nested operations. */
		get deciding() { return inPolicy > 0; },

		/** Run a policy-issued operation after the enclosing adapter operation. */
		deferOperation(operation) {
			const owner = policySocket;
			const context = activeTraceContext();
			defer(() => {
				try { runWithTraceContext(context, operation); }
				catch (error) {
					// An encode/serialization failure belongs to the policy that
					// issued the operation, just as a synchronous policy throw does.
					if (owner !== null) fail(owner, backlogs.get(owner) ?? open(owner), refusal('error', error));
				}
			});
		},

		/** Whether a policy is installed. */
		get armed() { return authorize !== null; },

		/** Sockets currently holding frames or awaiting their close. */
		get holding() { return backlogs.size; },

		/**
		 * Install the worker's policy. Deliveries admitted before installation
		 * were not checked; install it during initialization.
		 *
		 * @param {(ws: any, delivery: { topic: string | null, event: string | null, data: unknown, binary: boolean, kind: 'message' | 'replay' | 'request' }) => boolean | PromiseLike<boolean>} callback
		 * @param {{ maxPendingBytes?: number, timeoutMs?: number }} [options]
		 */
		configure(callback, options) {
			if (authorize !== null) throw new Error('Delivery authorization is already configured');
			if (typeof callback !== 'function') throw new TypeError('authorizeDelivery requires a function');
			if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
				throw new TypeError('authorizeDelivery options must be an object');
			}
			const values = options ?? {};
			for (const key of Object.keys(values)) {
				if (!OPTION_KEYS.has(key)) throw new TypeError('Unknown authorizeDelivery option ' + key);
			}
			const bytes = values.maxPendingBytes ?? defaultMaxPendingBytes;
			const timeout = values.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
			if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new TypeError('Invalid authorizeDelivery maxPendingBytes');
			if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_MS) {
				throw new TypeError('Invalid authorizeDelivery timeoutMs');
			}
			maxPendingBytes = bytes;
			timeoutMs = timeout;
			authorize = callback;
		},

		/**
		 * Remove an installed policy so a failed initialization can run again.
		 * A socket still holding frames is closed as a failed decision: without
		 * a policy its held frames could neither be decided nor kept in order.
		 */
		reset() {
			for (const [socket, backlog] of backlogs) fail(socket, backlog, refusal('reset'));
			authorize = null;
			maxPendingBytes = defaultMaxPendingBytes;
			timeoutMs = DEFAULT_DELIVERY_TIMEOUT_MS;
		},

		/** The size check every send makes, for a caller that writes to the socket itself. */
		checkSize,

		/** Called when a socket's held frames have all reached the transport. */
		setIdleHandler(handler) {
			onIdle = typeof handler === 'function' ? handler : null;
		},

		/**
		 * Capture a detached snapshot of `data` before serialization so a
		 * pre-populated `cache()` can skip `JSON.parse(payload)` on authorized
		 * text deliveries. Single-branch no-op when no policy is installed.
		 */
		snapshot(data) {
			if (authorize === null) return null;
			const root = data === undefined ? null : data;
			const snap = snapshotValue(root, 0);
			return snap === UNSNAPSHOTTABLE ? null : new AuthSnapshot(snap);
		},

		/**
		 * A parse cache for one payload sent to many sockets, or null without a
		 * policy. Pass the same cache with every send of that payload. When
		 * given `(payload, topic, event, snap)` from `snapshot()`, pre-populates
		 * the parsed delivery message so `JSON.parse(payload)` is skipped.
		 */
		cache(payload, topic, event, snap) {
			if (authorize === null) return null;
			if (payload !== undefined && typeof topic === 'string' && snap instanceof AuthSnapshot) {
				return {
					payload,
					messages: Object.freeze([message(topic, event ?? null, snap.value, false)])
				};
			}
			return { payload: undefined, messages: null };
		},

		/**
		 * Open an adapter fan-out: operations a policy issues while any send
		 * inside it is decided run after `finish`, in the order issued. Returns
		 * false, and costs one branch, without a policy.
		 */
		begin() {
			if (authorize === null) return false;
			enter();
			return true;
		},

		/** Close the fan-out `begin` opened. */
		finish(opened) {
			if (opened === true) leave();
		},

		/**
		 * Send one application frame. Returns the transport status, 0 when the
		 * frame is held (delivered in order unless refused), or 2 when it is
		 * dropped. A binary frame or topic-addressed request names its logical
		 * topic. A closed socket answers as the native one does. A `receipt`
		 * object is marked `held` while the frame is kept back and given the
		 * transport's `status` once
		 * the frame is handed over; without a policy the caller has the status.
		 * A fan-out passes the `audience` it reached the socket through: the
		 * topic, or the events of a grouped frame as `{ topic, env, compress }`.
		 * What the socket has left by the time the frame goes out is left out.
		 */
		send(ws, payload, binary = false, compress = false, topic = null, cache = null, receipt = null, audience = null) {
			checkSize(payload, topic);
			if (authorize === null) return ws.send(payload, binary, compressFrame(compress, payload, binary));
			if (released.has(ws)) throw closedSocketError();
			if (isClosePending(ws)) return dropPendingReceipt(receipt);
			if (inPolicy > 0) {
				if (receipt !== null) receipt.held = true;
				defer(() => {
					if (released.has(ws)) return;
					admit(ws, APPLICATION, payload, binary, compress, topic, cache, receipt, audience);
				});
				return 0;
			}
			enter();
			try { return admit(ws, APPLICATION, payload, binary, compress, topic, cache, receipt, audience); }
			finally { leave(); }
		},

		/**
		 * Send one latest-value frame: refused with 2 while the socket holds
		 * frames or a decision is in progress, so the caller keeps only the
		 * newest value until the idle handler runs.
		 */
		sendReplaceable(ws, payload, compress = false) {
			checkSize(payload, null);
			if (authorize === null) return ws.send(payload, false, compressFrame(compress, payload, false));
			if (released.has(ws)) throw closedSocketError();
			if (isClosePending(ws)) return 2;
			// Refused while a decision runs too, so the caller keeps only its
			// newest value; the idle handler hands it on once the operation
			// finished, unless frames are held by then (their drain does).
			if (inPolicy > 0) {
				defer(() => idle(ws));
				return 2;
			}
			if (backlogs.has(ws)) return 2;
			enter();
			try { return admit(ws, APPLICATION, payload, false, compress, null, null, null); }
			finally { leave(); }
		},

		/**
		 * Send one protocol control frame or payload-free adapter marker. It is
		 * never checked, only ordered behind held frames.
		 */
		control(ws, payload, compress = false, receipt = null, binary = false) {
			if (authorize === null) return ws.send(payload, binary, compressFrame(compress, payload, binary));
			if (released.has(ws)) throw closedSocketError();
			if (isClosePending(ws)) return dropPendingReceipt(receipt);
			// A shared reader can only join binary fan-out after the socket
			// accepts its id. A held announcement might later be refused,
			// leaving queued binary frames with no mapping. Use JSON for
			// this join instead. Retirements alone can still wait in order.
			if (receipt?.immediate && (inPolicy > 0 || backlogs.has(ws))) return dropPendingReceipt(receipt);
			if (inPolicy > 0) {
				if (receipt !== null) receipt.held = true;
				defer(() => {
					if (released.has(ws)) return;
					admit(ws, CONTROL, payload, binary, compress, null, null, receipt);
				});
				return 0;
			}
			enter();
			try { return admit(ws, CONTROL, payload, binary, compress, null, null, receipt); }
			finally { leave(); }
		},

		/**
		 * Publish one frame to a native topic. With a policy each local
		 * subscriber is admitted separately, corked, sharing one parse;
		 * `logicalTopic` names a binary frame's application topic when the
		 * native topic is internal. An optional pre-populated `cache` skips
		 * `JSON.parse(payload)`. A publish a policy issues runs after the
		 * operation being decided.
		 */
		publish(app, connections, topic, payload, binary = false, compress = false, logicalTopic = topic, cache = null) {
			checkSize(payload, logicalTopic);
			if (authorize === null) return app.publish(topic, payload, binary, compressFrame(compress, payload, binary), logicalTopic);
			if (app.numSubscribers(topic) === 0) return false;
			if (inPolicy > 0) {
				defer(() => {
					if (app.numSubscribers(topic) === 0) return;
					walk(connections, topic, payload, binary, compress, logicalTopic, cache);
				});
				return true;
			}
			enter();
			try { return walk(connections, topic, payload, binary, compress, logicalTopic, cache); }
			finally { leave(); }
		},

		/**
		 * End a connection after its held frames, bounded by the policy time
		 * bound. Without held frames this is `ws.end(code, reason)`.
		 */
		end(ws, code, reason) {
			return endConnection(ws, code, reason, false);
		},

		endForRecovery(ws, reason) {
			return endConnection(ws, 1013, reason, true);
		},

		isRecoveryClose(ws) {
			return recoverySocket === ws;
		},

		/**
		 * A promise that settles once every `end` still waiting for held frames
		 * has ended its connection (each within timeoutMs), or null when none is.
		 */
		ended() {
			if (endings === 0) return null;
			return new Promise((resolve) => { endWaiters.push(resolve); });
		},

		/**
		 * Payload bytes held for this socket and not yet handed to the
		 * transport. The pending-byte bound counts more: each held frame's
		 * entry overhead, and application text a second time for its parse.
		 */
		pendingBytes(ws) {
			if (authorize === null || isClosePending(ws)) return 0;
			const backlog = backlogs.get(ws);
			return backlog === undefined || backlog.closed ? 0 : backlog.held;
		},

		/**
		 * Discard any held frames and pending timers when a socket enters
		 * backpressure-deferred close, without emitting a policy refusal or
		 * closing the socket prematurely.
		 */
		cancelPending(ws) {
			if (ws === undefined || ws === null) return;
			const backlog = backlogs.get(ws);
			if (backlog === undefined) return;
			backlog.failed = true;
			backlogs.delete(ws);
			release(backlog);
		},

		/**
		 * The transport drained: hand held frames on. Returns false when the
		 * connection closed meanwhile, so the caller runs no drain work for it.
		 */
		drain(ws) {
			if (isClosePending(ws)) {
				const backlog = backlogs.get(ws);
				if (backlog !== undefined) {
					backlog.failed = true;
					backlogs.delete(ws);
					release(backlog);
				}
				return false;
			}
			if (authorize === null) return true;
			const backlog = backlogs.get(ws);
			if (backlog === undefined) return !released.has(ws);
			enter();
			try { pump(ws, backlog); }
			finally { leave(); }
			return !backlog.failed && !released.has(ws);
		},

		/** The connection closed: discard what it still held; it answers as closed. */
		closed(ws) {
			if (ws === undefined || ws === null) return;
			// Without a policy nothing is held, and a socket closed before one is
			// installed throws natively on every later send.
			if (authorize === null && backlogs.size === 0) return;
			released.add(ws);
			const backlog = backlogs.get(ws);
			if (backlog === undefined) return;
			backlogs.delete(ws);
			release(backlog);
		}
	}));
}
