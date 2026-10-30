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

/** The answer of `ReplayBuffer.read()`. */
export interface ReplayRead {
	/** Buffered messages after the cursor, oldest first. */
	events: BufferedMessage[];
	/** The topic's current sequence number. */
	seq: number;
	/** The topic's current generation, as `currentEpoch()` reports it. */
	epoch: number;
	/** True only when `events` is every message after the cursor, in the cursor's generation. */
	complete: boolean;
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
	 * rehydrates the topic instead of gap-filling from the new sequence, no
	 * matter how many other topics restart afterwards.
	 *
	 * Generations never repeat within a process and do not reveal how many
	 * topics restarted between two reads; a restarted process matches an old
	 * cursor only by a 2^-32 chance. Size `maxTopics` above the working set:
	 * past 4096 restarts on a worker, each further one sends about 1/65536 of
	 * other topics' next resume to a cold rehydrate (it fails safe).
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
	 * Read the run after a cursor `(sinceSeq, epoch)` in one step, with the
	 * topic's current `seq` and `epoch` and whether `events` is the complete
	 * recovery of that cursor. Use it wherever a caller gap-fills its own
	 * protocol and must fall back to a full reload otherwise: apply `events`
	 * and hand the client `(seq, epoch)` only when `complete` is true.
	 *
	 * `complete` is false when:
	 * - `epoch` is absent: a cursor without its generation cannot prove which
	 *   sequence it was read in (`events` still holds the buffered run);
	 * - `epoch` is not the topic's current generation (`events` is empty);
	 * - `sinceSeq` is not a non-negative integer, or is past `seq` (`events`
	 *   is empty);
	 * - the buffer no longer holds the message after `sinceSeq` (`events`
	 *   holds what is left).
	 *
	 * A current cursor (`sinceSeq === seq`, matching epoch) is complete with
	 * no events. Backends that read a remote store answer asynchronously
	 * with the same shape, read atomically.
	 *
	 * @example
	 * ```js
	 * const { events, seq, epoch, complete } = replay.read(topic, cursor.seq, cursor.epoch);
	 * if (complete) return { events, seq, epoch };
	 * return { snapshot: await loadFromDb(), seq, epoch };
	 * ```
	 */
	read(topic: string, sinceSeq: number, epoch?: number): ReplayRead;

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
