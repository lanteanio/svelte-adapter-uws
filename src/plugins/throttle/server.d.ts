import type { Platform } from '../../index.js';

export interface Limiter {
	/** The configured interval in milliseconds. */
	readonly interval: number;

	/**
	 * Publish an event, subject to rate limiting.
	 *
	 * For throttle: sends immediately on first call, then at most once
	 * per interval (latest value wins).
	 *
	 * For debounce: waits until no calls for the full interval, then
	 * sends the latest value.
	 *
	 * @param platform - The platform object from SvelteKit's event
	 * @param topic - Topic to publish to
	 * @param event - Event name
	 * @param data - Payload
	 * @param options - Forwarded unchanged to `platform.publish()`
	 */
	publish(
		platform: Platform,
		topic: string,
		event: string,
		data?: unknown,
		options?: Parameters<Platform['publish']>[3]
	): void;

	/**
	 * Send all pending data immediately and clear timers.
	 *
	 * Call with no arguments to flush all topics, or pass a topic
	 * string to flush just that one.
	 *
	 * @example
	 * ```js
	 * mouse.flush();          // flush everything
	 * mouse.flush('cursors'); // flush just 'cursors'
	 * ```
	 */
	flush(topic?: string): void;

	/**
	 * Discard all pending data and clear timers without sending.
	 *
	 * Call with no arguments to cancel all topics, or pass a topic
	 * string to cancel just that one.
	 *
	 * @example
	 * ```js
	 * mouse.cancel();          // cancel everything
	 * mouse.cancel('cursors'); // cancel just 'cursors'
	 * ```
	 */
	cancel(topic?: string): void;
}

/**
 * Create a throttled publisher.
 *
 * Sends the first publish immediately (leading edge), then at most once
 * per interval after that (trailing edge). Within each interval, only
 * the latest value is kept - earlier values are discarded.
 *
 * Rate limiting is per-topic: different topics have independent timers.
 *
 * @param interval - Minimum time (ms) between publishes per topic
 *
 * @example
 * ```js
 * import { throttle } from 'svelte-adapter-uws/plugins/throttle';
 *
 * const cursors = throttle(50);
 * const positions = new Map(); // userId -> { x, y }
 *
 * // One pending value per topic, so publish everybody's position at once.
 * // Remove the user again in `close`.
 * export function message(ws, { data, platform }) {
 *   const msg = JSON.parse(Buffer.from(data).toString());
 *   positions.set(ws.getUserData().id, msg.pos);
 *   cursors.publish(platform, 'cursors', 'all', Object.fromEntries(positions));
 * }
 * ```
 */
export function throttle(interval: number, options?: LimiterOptions): Limiter;

/**
 * Create a debounced publisher.
 *
 * Waits until no publishes have occurred for the full interval duration,
 * then sends the latest value. Each new publish resets the timer.
 *
 * Rate limiting is per-topic: different topics have independent timers.
 *
 * @param interval - Quiet period (ms) before publishing
 *
 * @example
 * ```js
 * import { debounce } from 'svelte-adapter-uws/plugins/throttle';
 *
 * const typing = debounce(300);
 *
 * export function message(ws, { data, platform }) {
 *   const msg = JSON.parse(Buffer.from(data).toString());
 *   // One topic per user, or one user's query replaces another's.
 *   typing.publish(platform, 'search:' + ws.getUserData().id, 'query', { q: msg.q });
 * }
 * ```
 */
export function debounce(interval: number, options?: LimiterOptions): Limiter;

export interface LimiterOptions {
	/**
	 * Hard cap on the active topic registry. When the cap is reached,
	 * the oldest insertion-order entry is flushed (its pending value
	 * publishes immediately) and dropped, then the new topic is
	 * inserted. Protects against unbounded topic cardinality on
	 * `chat-${userId}`-style usage.
	 *
	 * @default 1_000_000
	 */
	maxTopics?: number;

	/**
	 * Reject topics longer than this many characters at `publish()` entry.
	 * Generous for typical topic shapes (UUIDs are 36, ulids 26, composite
	 * patterns like `board:${id}:cursor` stay well under). The cap prevents
	 * an oversized topic from anchoring a large internal string in the
	 * per-topic timer-state map.
	 *
	 * @default 256
	 */
	maxTopicLength?: number;
}
