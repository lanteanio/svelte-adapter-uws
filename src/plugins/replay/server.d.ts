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

/**
 * Capabilities a consumer may need to detect in the buffers `createReplay`
 * returns, one `true` flag each, frozen. A flag is added with the behaviour it
 * names and is never removed or set false within a major version. Read it
 * through a namespace import, so an older adapter without the export reads as
 * undefined instead of failing to link. A replay buffer from another package
 * declares its own capabilities.
 *
 * @example
 * ```js
 * import * as replayModule from 'svelte-adapter-uws/plugins/replay';
 * if (replayModule.features?.callerSeq !== true) {
 *   // publish(..., { seq }) would be ignored: number the topic another way
 * }
 * ```
 */
export const features: Readonly<{
	/**
	 * `publish(..., { seq })` stores and stamps the caller's seq. A buffer
	 * without the flag ignores the fifth argument and numbers the topic from
	 * its own counter.
	 */
	callerSeq: true;
	/**
	 * `publishOutcome(...)` reports storage commit, live fan-out and failure
	 * phase without changing `publish(...)` or its boolean truthiness.
	 */
	publishOutcome: true;
}>;

/**
 * Options for `ReplayBuffer.publish()`: a plain object whose only own key, if
 * any, is `seq`. Omitted options, `null`, `{}` and `{ seq: undefined }` number
 * the topic from the buffer's counter.
 */
export interface ReplayPublishOptions {
	/**
	 * The application's own sequence number for this message, stored and
	 * stamped instead of the buffer's counter, so the buffer and the
	 * application's source share one sequence space. A positive safe integer
	 * (a bigint in that range is accepted), strictly above the topic's current
	 * seq; holes are allowed. Omit it to number the topic from the buffer's
	 * counter. The first publish of a buffer generation decides how a topic is
	 * numbered.
	 *
	 * The numbering is the application's persistent order for the topic NAME:
	 * every seq is above every seq already issued for that name, across
	 * `clearTopic()`, `clear()`, eviction and process restarts, because the
	 * buffer cannot tell a restarted numbering from a continued one. To start
	 * a numbering over, publish under a new topic name, and keep each name on
	 * one numbering for good: the buffer forgets which one a topic used when
	 * its generation ends.
	 */
	seq?: number | bigint;
}

/**
 * Sends one `__replay:{topic}` frame of a replay {@link authorizeReplay}
 * admitted, as `platform.send(ws, '__replay:' + topic, event, data)` would.
 *
 * Each call first checks that the connection still holds confirmed membership
 * in the topic and that the membership admission saw has not ended since: an
 * unsubscribe, a revocation or a socket close while the store read was in
 * flight ends it, and a later re-subscribe does not restore it. When it has
 * ended, nothing is sent, the terminal `__replay:{topic}` `denied` event goes out
 * once (`{ code, reqId? }`, with the code admission gives a connection that
 * does not hold the topic), and this and every later call return `false`.
 * Returns `true` when the frame was sent.
 *
 * Valid until the store operation settles; a call after that throws.
 */
export type ReplaySend = (event: string, data?: unknown) => boolean;

/**
 * The store operation admitted by {@link authorizeReplay}. Receives the bounded
 * request id to echo on the operation's own `msg` and `end` responses, and the
 * {@link ReplaySend} to send them with. Send history only through `send`: a
 * direct `platform.send` after the store's own await can reach a connection
 * whose membership ended while the read was in flight.
 */
export type ReplayAdmittedHandler = (reqId: number | string | undefined, send: ReplaySend) => void | Promise<void>;

/**
 * Admit a client-initiated replay request, then invoke an external store's
 * replay operation. This is the same authorization check used by
 * `ReplayBuffer.handleReplay()`, exported for stores that keep history outside
 * the in-memory buffer.
 *
 * Waits for an existing in-flight subscribe for `(ws, topic)` to settle,
 * requires confirmed membership before and after authorization, and verifies
 * access through `platform.checkSubscribe(ws, topic, { requireGrant: true })`.
 * An unsubscribe or socket close while either wait is in progress cancels
 * admission. The store operation is never invoked on a refusal. One that lands
 * while the store operation runs makes its {@link ReplaySend} refuse, so no
 * history reaches a connection that no longer holds the topic.
 *
 * On refusal, sends the usual terminal `__replay:{topic}` `denied` event
 * (`{ code, reqId? }`) and resolves to the denial reason string. On admission,
 * awaits `replay` and resolves to `null`, or to the denial reason when `send`
 * refused a frame because the membership ended meanwhile; an error from the
 * store operation propagates. At most 64 replay operations per connection may
 * be in flight; further requests are denied with `RATE_LIMITED`.
 *
 * The callback receives the sanitized request id: a finite number, a string of
 * at most 256 UTF-16 code units, or `undefined`. Use it on the store's own
 * `__replay:{topic}` `msg` and `end` frames, sent through `send`. No new request
 * option or wire field is needed; the store keeps its cursor and generation in
 * the callback closure.
 *
 * @example
 * ```js
 * const denial = await authorizeReplay(ws, frame.topic, platform, frame.reqId, async (reqId, send) => {
 *   const { events } = await store.read(frame.topic, frame.since, frame.epoch);
 *   for (const event of events) {
 *     if (!send('msg', reqId === undefined ? event : { ...event, reqId })) return;
 *   }
 *   send('end', reqId === undefined ? null : { reqId });
 * });
 * ```
 */
export function authorizeReplay(
	ws: WebSocket<any>,
	topic: string,
	platform: Platform,
	reqId: number | string | undefined,
	replay: ReplayAdmittedHandler
): Promise<string | null>;
export function authorizeReplay(
	ws: WebSocket<any>,
	topic: string,
	platform: Platform,
	replay: ReplayAdmittedHandler
): Promise<string | null>;

/** The publish phase that produced an outcome. Retention is maintenance after storage commit, not a rolled-back write. */
export type ReplayPublishPhase = 'storage' | 'retention' | 'fanout' | 'complete';

/**
 * The observable result of one storage-and-publish attempt. `persisted` and
 * `broadcasted` are nullable only where the backend cannot know: a lost storage
 * acknowledgement leaves `persisted: null`, and a transport throw leaves
 * `broadcasted: null` because part of the fan-out may already have escaped.
 * A false `broadcasted` is the legacy platform answer (normally no local
 * recipients), not a storage failure and not a reason to publish again.
 *
 * - `committed`: storage committed and the publish attempt completed. The row is
 *   durable even when `broadcasted` is false.
 * - `storage-rejected`: the backend proved rejection before commit and attempted
 *   no fan-out. This is the only outcome on which an availability-first caller
 *   may perform its own single unsequenced local fallback.
 * - `degraded`: an availability-first backend already performed local-only
 *   fan-out after confirmed storage rejection. Do not perform another fallback.
 *   A fallback that itself throws is `indeterminate`, not `degraded`.
 * - `fanout-failed`: storage committed, then live transport threw. Delivery may
 *   be partial; recover clients from the stored row instead of republishing it.
 * - `retention-failed`: storage committed, but retention maintenance failed.
 *   Retry maintenance, not the event write or its live fan-out.
 * - `indeterminate`: commit and/or transport cannot be proved. Reconcile through
 *   an application id or an idempotent backend before any retry.
 *
 * Caller-input and sequence refusals still throw; they are not operational
 * outcomes. `error` preserves the original operational failure for diagnostics.
 */
export type ReplayPublishOutcome =
	| {
		outcome: 'committed';
		persisted: true;
		broadcasted: boolean;
		phase: 'complete';
		seq: number;
		error?: never;
	}
	| {
		outcome: 'storage-rejected';
		persisted: false;
		broadcasted: false;
		phase: 'storage';
		seq?: never;
		error: unknown;
	}
	| {
		outcome: 'degraded';
		persisted: false;
		broadcasted: boolean;
		phase: 'complete';
		seq?: never;
		error: unknown;
	}
	| {
		outcome: 'fanout-failed';
		persisted: true;
		broadcasted: null;
		phase: 'fanout';
		seq: number;
		error: unknown;
	}
	| {
		outcome: 'retention-failed';
		persisted: true;
		broadcasted: boolean | null;
		phase: 'retention';
		seq: number;
		error: unknown;
	}
	| {
		outcome: 'indeterminate';
		persisted: boolean | null;
		broadcasted: boolean | null;
		phase: 'storage' | 'retention' | 'fanout';
		seq?: number;
		error: unknown;
	};

/**
 * Structural contract for any in-memory or shared-backend replay publisher
 * that implements the typed outcome companion. Synchronous in-memory buffers
 * return `ReplayPublishOutcome`; asynchronous durable backends (such as Redis
 * or PostgreSQL stores) return `Promise<ReplayPublishOutcome>`.
 */
export interface ReplayOutcomePublisher<
	Outcome extends ReplayPublishOutcome | Promise<ReplayPublishOutcome> = ReplayPublishOutcome | Promise<ReplayPublishOutcome>
> {
	publishOutcome(platform: Platform, topic: string, event: string, data?: unknown, options?: ReplayPublishOptions): Outcome;
}

export interface ReplayBuffer extends ReplayOutcomePublisher<ReplayPublishOutcome> {
	/**
	 * Publish a message through the buffer. Stores it with a sequence number,
	 * then calls `platform.publish()` as normal, stamped with that seq.
	 *
	 * Use this instead of `platform.publish()` for any topic you want
	 * replay support on.
	 *
	 * With `{ seq }` the topic is numbered by the caller: the buffer stores and
	 * stamps that seq. The first publish after the topic's generation starts
	 * (first use, `clear()`, `clearTopic()`, eviction) decides the numbering,
	 * and a publish in the other numbering throws an `Error` with
	 * `code: 'REPLAY_SEQ_MODE'`. A caller seq at or below the topic's current
	 * seq throws a `RangeError` with `code: 'REPLAY_SEQ_NOT_INCREASING'`;
	 * options that are not a plain object with no own key but `seq`, and a
	 * `seq` that is not a positive safe integer, throw a `TypeError`. A
	 * `TypeError` comes first, then the mode, then the increase check, so a
	 * counter-numbered topic given any seq throws `REPLAY_SEQ_MODE`. When this
	 * method throws, for these refusals, for `data` that cannot be copied, or
	 * because `platform.publish()` threw, no seq is used up, nothing is stored
	 * or sent, and no other topic is evicted. The one exception: when code the
	 * platform ran while serializing `data` (a `toJSON`) published to the same
	 * topic before the throw, this message is not removed, though unsent, and
	 * the topic is kept as after a successful publish. The
	 * error classes and codes are the contract; messages name seqs, never the
	 * topic or a refused string.
	 *
	 * @returns The result of `platform.publish()`.
	 */
	publish(platform: Platform, topic: string, event: string, data?: unknown, options?: ReplayPublishOptions): boolean;

	/**
	 * Make the same single storage-and-fan-out attempt as `publish()`, returning
	 * its typed outcome instead of throwing an expected operational fan-out
	 * failure. The legacy method keeps its exact boolean and throw behavior.
	 * This method never retries and never performs an availability fallback.
	 * Caller-input, malformed option and sequence refusals still throw.
	 *
	 * Buffers supplied by another package can implement this method with a
	 * Promise of the same outcome. During a rolling upgrade, feature-detect the
	 * buffer itself (`typeof replay.publishOutcome === 'function'`): an older
	 * buffer has only `publish()`. Do not infer commit safety by catching that
	 * legacy method, and do not call both methods for one logical event.
	 */
	publishOutcome(platform: Platform, topic: string, event: string, data?: unknown, options?: ReplayPublishOptions): ReplayPublishOutcome;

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
	 * sequence numbers. A topic numbered by the caller honours the epoch here
	 * too, although `read()` ignores it there: a stale epoch costs a reload,
	 * never a wrong run.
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
	 * On a topic numbered by the caller (`publish(..., { seq })`) the numbering
	 * is the application's, so `epoch` is ignored and the answer rests on what
	 * the buffer has lost: `complete` is true for a well-formed cursor at or
	 * above the floor and not past `seq`. The floor is one below the seq of
	 * the current generation's first message, raised to each seq the ring
	 * overwrites after that. Holes in the numbering do not make a cursor
	 * incomplete. A topic with no messages has no numbering yet and answers as
	 * above: incomplete for a cursor without an epoch.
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
	 * Call this from trusted server code (such as a `resume` hook) once access
	 * to `topic` has already been established. For client-initiated `{ type:
	 * 'replay' }` frames in `hooks.ws`, use `hooks.message` or `handleReplay()`
	 * so authorization waits for any in-flight subscribe and fails closed.
	 *
	 * Messages are sent on `__replay:{topic}` with an end marker so the client
	 * knows when to switch to live mode.
	 *
	 * Pass `msg.reqId` as the fifth argument so that multiple concurrent
	 * `onReplay()` instances on the same page for the same topic each
	 * receive only their own responses and don't see each other's events.
	 *
	 * Pass `msg.epoch` as the sixth: when the client's cursor was read in a
	 * generation that is no longer current, nothing is replayed and the end
	 * marker carries `truncated: true`, which `onReplay()` surfaces as a
	 * `truncated` event. A request without an epoch is replayed as before.
	 * On a topic numbered by the caller a stale epoch is answered the same
	 * way. Otherwise, while the topic holds messages, the end marker is
	 * truncated when the cursor is below the floor `read()` uses or past
	 * `seq`, with or without a matching epoch, so holes in the numbering are
	 * never reported as lost messages. A malformed cursor, and a topic that
	 * holds none (unless the epoch is stale), get a plain end marker.
	 */
	replay(ws: WebSocket<any>, topic: string, sinceSeq: number, platform: Platform, reqId?: number | string, epoch?: number): void;

	/**
	 * Authorize a client-initiated replay request fail-closed and serve buffered
	 * messages to a single connection.
	 *
	 * Waits for any in-flight subscribe for `(ws, topic)` to settle, requires
	 * confirmed membership on `(ws, topic)` before and after authorization, and
	 * verifies access through `platform.checkSubscribe(ws, topic, { requireGrant: true })`.
	 * On refusal, sends a terminal
	 * `__replay:{topic}` `denied` event (`{ code, reqId? }`) with zero history
	 * frames and resolves to the denial reason string; on allow, serves the
	 * replay and resolves to `null`.
	 *
	 * @example
	 * ```js
	 * export async function message(ws, { data, msg, platform }) {
	 *   const frame = msg ?? JSON.parse(Buffer.from(data).toString());
	 *   if (frame.type === 'replay') {
	 *     await replay.handleReplay(ws, frame.topic, frame.since, platform, frame.reqId, frame.epoch);
	 *     return;
	 *   }
	 * }
	 * ```
	 */
	handleReplay(ws: WebSocket<any>, topic: string, sinceSeq: number, platform: Platform, reqId?: number | string, epoch?: number): Promise<string | null>;

	/**
	 * Ready-made WebSocket hooks for `src/hooks.ws.js`.
	 *
	 * `message` intercepts `{ type: 'replay' }` frames, authorizes them through
	 * `handleReplay()`, and returns `true` when it owns the frame so it can be
	 * chained alongside other plugin message hooks.
	 */
	hooks: {
		message(ws: WebSocket<any>, ctx: { data?: unknown; msg?: unknown; platform: Platform }): true | undefined;
	};

	/**
	 * Clear all buffers and reset all sequence numbers. Every cleared topic
	 * gets a new generation. A topic numbered by the caller does not restart
	 * its numbering: the next `{ seq }` for it must still be above every seq
	 * already issued for that topic name.
	 */
	clear(): void;

	/**
	 * Clear the buffer and reset the sequence number for a single topic. The
	 * topic gets a new generation. A topic numbered by the caller does not
	 * restart its numbering: the next `{ seq }` for it must still be above
	 * every seq already issued for that topic name.
	 */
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
