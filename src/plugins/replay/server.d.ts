import type { Platform } from '../../index.js';
import type { WebSocket } from 'uWebSockets.js';

export interface ReplayOptions {
	/**
	 * Max messages per topic in the ring buffer.
	 * When full, oldest messages are overwritten.
	 * @default 1000
	 */
	size?: number;

	/**
	 * Max number of topics to track.
	 * The least recently used topic is evicted when this limit is reached.
	 * Topics are touched (marked recently used) by publish(), seq(), since(), and replay().
	 * @default 100
	 */
	maxTopics?: number;
}

export interface BufferedMessage {
	/** Sequence number (monotonically increasing per topic). */
	seq: number;
	/** Topic name. */
	topic: string;
	/** Event name. */
	event: string;
	/** Event payload. */
	data: unknown;
}

export interface ReplayBuffer {
	/**
	 * Publish a message through the buffer. Stores it with a sequence number,
	 * then calls `platform.publish()` as normal.
	 *
	 * Use this instead of `platform.publish()` for any topic you want
	 * replay support on.
	 *
	 * @returns The result of `platform.publish()`.
	 */
	publish(platform: Platform, topic: string, event: string, data?: unknown): boolean;

	/**
	 * Get the current sequence number for a topic.
	 * Returns `0` if no messages have been published to this topic.
	 *
	 * Pass this to the client via your `load()` function.
	 *
	 * @example
	 * ```js
	 * export async function load({ platform }) {
	 *   return { items: await db.getItems(), seq: replay.seq('items') };
	 * }
	 * ```
	 */
	seq(topic: string): number;

	/**
	 * Get the generation of a topic's sequence space: an opaque integer,
	 * compared only for equality. It changes whenever the topic's sequence
	 * restarts - the topic was evicted (`maxTopics`), cleared (`clear()`,
	 * `clearTopic()`), or the process restarted - so a cursor that carries it
	 * next to its seq can tell a restarted sequence from the one it was read
	 * from. Read it together with `seq()` and hand both to the client.
	 *
	 * A restart also mints the topic a fresh `platform.topicEpoch(topic)`, so
	 * a `resume` hook that compares the client's `lastSeenEpochs` cold-
	 * rehydrates the topic instead of gap-filling from the new sequence.
	 *
	 * A topic that holds no messages reports the generation its first publish
	 * will inherit, so a cursor read at seq 0 stays valid across that publish.
	 *
	 * @example
	 * ```js
	 * export async function load() {
	 *   return {
	 *     items: await db.getItems(),
	 *     seq: replay.seq('items'),
	 *     epoch: replay.currentEpoch('items')
	 *   };
	 * }
	 * ```
	 */
	currentEpoch(topic: string): number;

	/**
	 * Synchronous read of the generation `currentEpoch()` returns. Identical
	 * to it for this in-memory buffer; a backend whose generation lives in a
	 * shared store answers it from what this process last observed, for
	 * callers that cannot wait.
	 */
	cachedEpoch(topic: string): number;

	/**
	 * Get all buffered messages for a topic after a given sequence number.
	 * Returns an empty array if the sequence is current or the topic has no buffer.
	 *
	 * Pass the cursor's `epoch` to validate it: when it is not the topic's
	 * current generation the sequence restarted since the cursor was read,
	 * and `since` returns `null` (a gap; reload from the source of truth)
	 * instead of a run from a different history that happens to share the
	 * sequence numbers.
	 */
	since(topic: string, since: number): BufferedMessage[];
	since(topic: string, since: number, epoch: number | undefined): BufferedMessage[] | null;

	/**
	 * Send buffered messages to a single connection to fill the SSR gap.
	 *
	 * Call this in your WebSocket `message` handler when the client sends
	 * a replay request. Messages are sent on `__replay:{topic}` with an
	 * end marker so the client knows when to switch to live mode.
	 *
	 * Pass `msg.reqId` as the fifth argument so that multiple concurrent
	 * `onReplay()` instances on the same page for the same topic each
	 * receive only their own responses and don't see each other's events.
	 *
	 * Pass `msg.epoch` as the sixth: when the client's cursor was read in a
	 * generation that is no longer current, nothing is replayed and the end
	 * marker carries `truncated: true`, which `onReplay()` surfaces as a
	 * `truncated` event. A request without an epoch is replayed as before.
	 *
	 * @example
	 * ```js
	 * export function message(ws, { data, platform }) {
	 *   const msg = JSON.parse(Buffer.from(data).toString());
	 *   if (msg.type === 'replay') {
	 *     replay.replay(ws, msg.topic, msg.since, platform, msg.reqId, msg.epoch);
	 *     return;
	 *   }
	 * }
	 * ```
	 */
	replay(ws: WebSocket<any>, topic: string, sinceSeq: number, platform: Platform, reqId?: number | string, epoch?: number): void;

	/** Clear all buffers and reset all sequence numbers. Every cleared topic gets a new generation. */
	clear(): void;

	/** Clear the buffer and reset the sequence number for a single topic. The topic gets a new generation. */
	clearTopic(topic: string): void;
}

/**
 * Create a replay buffer for bridging the SSR-to-WebSocket gap.
 *
 * @example
 * ```js
 * import { createReplay } from 'svelte-adapter-uws/plugins/replay';
 *
 * export const replay = createReplay({ size: 500 });
 * ```
 */
export function createReplay(options?: ReplayOptions): ReplayBuffer;
