import { deadlineNow } from '../../runtime/runtime.js';
import { createDeadlineQueue } from '../../runtime/utils/timing-wheel.js';
import { onPendingSubscribeRevoked } from '../../runtime/utils/ws-symbols.js';
import { assertTimerCeiling } from './options.js';

export const SNAPSHOT_RATE_LIMIT_KEYS = new Set(['cooldownMs', 'burst', 'refillPerSec']);

/**
 * A remounted store needs a new snapshot even when its socket is still open.
 * Serve the first request immediately and keep one trailing request per topic.
 * The caller waits inside the normal subscription check, so revoking the room or
 * its tap cancels the wait.
 * @param {'cursor' | 'presence' | 'group'} label - also names the tap, `__{label}:{topic}`
 * @param {boolean | { cooldownMs?: number, burst?: number, refillPerSec?: number }} [option]
 * @param {string} [second] - the prefix that tells a second kind of request for a
 * room from the first. Revoking the room cancels both.
 * @param {number} [minBurst] - the burst is never smaller than this
 */
export function createSnapshotRateLimit(label, option, second, minBurst = 1) {
	if (option === false) return null;
	if (option !== undefined && option !== true && (!option || typeof option !== 'object' || Array.isArray(option))) {
		throw new Error(`${label}: snapshotRateLimit must be a boolean or an object`);
	}
	const settings = option === true ? undefined : option;
	const cooldownMs = settings?.cooldownMs ?? 250;
	let burst = settings?.burst ?? 240;
	const refillPerSec = settings?.refillPerSec ?? 40;
	assertTimerCeiling(`${label}: snapshotRateLimit.cooldownMs`, cooldownMs);
	if (!Number.isSafeInteger(burst) || burst < 1) throw new Error(`${label}: snapshotRateLimit.burst must be a positive integer`);
	burst = Math.max(burst, minBurst);
	if (!Number.isFinite(refillPerSec) || refillPerSec <= 0) throw new Error(`${label}: snapshotRateLimit.refillPerSec must be a positive number`);

	const capacity = Math.min(4096, Math.max(512, burst * 2));
	let sockets = new WeakMap();
	const scheduled = new Map();
	const queue = createDeadlineQueue(drain, { unref: true });
	const tapPrefix = `__${label}:`;

	function delay(bucket, topic, now) {
		// Fake timers came or went and brought another clock.
		if (now < bucket.at) {
			bucket.tokens = burst;
			bucket.at = now;
			bucket.topics.clear();
		}
		const elapsed = now - bucket.at;
		bucket.tokens = Math.min(burst, bucket.tokens + elapsed * refillPerSec / 1000);
		bucket.at = now;
		// Insertion order is expiry order. A full table can reuse the
		// oldest slot only once its cooldown has elapsed.
		const until = bucket.topics.get(topic) ?? (bucket.topics.size === capacity ? bucket.topics.values().next().value : 0);
		const wait = Math.max((1 - bucket.tokens) * 1000 / refillPerSec, until - now);
		if (wait > 0) return wait;
		bucket.tokens--;
		if (cooldownMs) {
			bucket.topics.delete(topic);
			if (bucket.topics.size === capacity) bucket.topics.delete(bucket.topics.keys().next().value);
			bucket.topics.set(topic, now + cooldownMs);
		}
		return 0;
	}

	function schedule(bucket, now, wait) {
		const ms = Math.min(0x7fffffff, Math.ceil(wait));
		if ((scheduled.get(bucket) ?? Infinity) <= now + ms) return;
		scheduled.set(bucket, now + ms);
		queue.schedule(bucket, ms, null);
	}

	// A request that comes before the timer passes on its own reading of the clock.
	// After a later one here it would look like a clock that was set back, and that
	// fills the budget.
	function drain(bucket, reading) {
		// The timers of a test do not always bring a clock.
		const now = Math.max(reading ?? deadlineNow(), scheduled.get(bucket));
		scheduled.delete(bucket);
		for (const [topic, { resolve }] of bucket.waiting) {
			const wait = delay(bucket, topic, now);
			if (wait > 0) schedule(bucket, now, wait);
			else {
				bucket.waiting.delete(topic);
				resolve(null);
			}
			// No other topic can run before the next token.
			if (bucket.tokens < 1 && bucket.waiting.size) {
				schedule(bucket, now, (1 - bucket.tokens) * 1000 / refillPerSec);
				break;
			}
		}
		if (!bucket.waiting.size) bucket.waiting = null;
	}

	function cancel(bucket) {
		if (!scheduled.delete(bucket)) return;
		queue.cancel(bucket);
		for (const { resolve } of bucket.waiting.values()) resolve('FORBIDDEN');
		bucket.waiting.clear();
	}

	function cancelTopic(bucket, topic) {
		const turn = bucket?.waiting?.get(topic);
		if (!turn) return;
		if (bucket.waiting.size === 1) return cancel(bucket);
		bucket.waiting.delete(topic);
		turn.resolve('FORBIDDEN');
	}

	return {
		/**
		 * Null when the snapshot may be served, otherwise why not: RATE_LIMITED
		 * when a newer request took over or the queue is full, FORBIDDEN when the
		 * wait was cancelled.
		 * @returns {string | null | Promise<string | null>}
		 */
		request(ws, topic) {
			const now = deadlineNow();
			let bucket = sockets.get(ws);
			if (!bucket) {
				bucket = { tokens: burst, at: now, topics: new Map(), waiting: null, watched: false };
				sockets.set(ws, bucket);
			}
			// Overdue, or on another clock: a test ended its timers while a request waited.
			const due = scheduled.get(bucket);
			if (due < now || (due !== undefined && now < bucket.at)) {
				queue.cancel(bucket);
				drain(bucket, now);
			}
			// A store can unsubscribe and subscribe again while waiting.
			// Keep the newest subscription check at the original deadline.
			const previous = bucket.waiting?.get(topic);
			if (previous) {
				previous.resolve('RATE_LIMITED');
				return new Promise(resolve => { previous.resolve = resolve; });
			}
			const wait = delay(bucket, topic, now);
			if (!wait) return null;
			const waiting = bucket.waiting ??= new Map();
			if (waiting.size === capacity) return 'RATE_LIMITED';
			// Most connections never wait, so they do not pay for a listener.
			if (!bucket.watched) {
				bucket.watched = true;
				onPendingSubscribeRevoked(ws, queue, name => {
					if (name.startsWith(tapPrefix)) return cancelTopic(bucket, name.slice(tapPrefix.length));
					cancelTopic(bucket, name);
					if (second !== undefined) cancelTopic(bucket, second + name);
				});
			}
			return new Promise(resolve => {
				waiting.set(topic, { resolve });
				schedule(bucket, now, wait);
			});
		},
		/**
		 * The turn that is waited for on one topic, or undefined. A newer request
		 * takes it over with whatever the caller has noted on it.
		 * @returns {Record<string, any> | undefined}
		 */
		waiting(ws, topic) {
			return sockets.get(ws)?.waiting?.get(topic);
		},
		/** Drop the waiting request for one topic; the others keep their turn. */
		cancel(ws, topic) {
			cancelTopic(sockets.get(ws), topic);
		},
		/**
		 * A request that was let through ended without a snapshot, so its topic
		 * has nothing to cool down from: a store asks before its room is granted
		 * and again after it. The token stays spent, which bounds refused requests.
		 */
		unserved(ws, topic) {
			const bucket = sockets.get(ws);
			if (bucket?.topics.delete(topic) && bucket.waiting?.has(topic)) schedule(bucket, deadlineNow(), 0);
		},
		/** A refused request is served after all: it counts once. */
		refund(ws) {
			const bucket = sockets.get(ws);
			if (bucket) bucket.tokens = Math.min(burst, bucket.tokens + 1);
		},
		close(ws) {
			cancel(sockets.get(ws));
			sockets.delete(ws);
		},
		clear() {
			for (const bucket of scheduled.keys()) cancel(bucket);
			sockets = new WeakMap();
		}
	};
}
