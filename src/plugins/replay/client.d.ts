import type { TopicStore, WSEvent } from '../../client.js';

export interface OnReplayOptions {
	/**
	 * The sequence number from your `load()` function.
	 * This tells the server where to start replaying from.
	 *
	 * Get this value from `replay.seq('topic')` on the server side.
	 */
	since: number;

	/**
	 * The generation `since` was read in, from `replay.currentEpoch('topic')`
	 * in the same `load()`. Sent with the replay request; when the server's
	 * sequence for the topic restarted in between, nothing is replayed and
	 * the store emits a `TruncatedEvent`. Omit it to replay without the check.
	 */
	epoch?: number;
}

/**
 * Emitted by `onReplay()` when messages were lost: the ring buffer was overwritten
 * while the client was not connected, the server cannot tell what the client
 * missed, or more than 1000 live messages arrived during one replay. Handle it to reload data from
 * the server or show a warning.
 */
export interface TruncatedEvent {
	/** The topic this store is subscribed to. */
	topic: string;
	/** Always `'truncated'`. */
	event: 'truncated';
	/** Always `null`. */
	data: null;
}

/**
 * Emitted by `onReplay()` when the server refuses the replay request with a
 * terminal `__replay:{topic}` `denied` event. The store stays fail-closed and
 * does not enter live mode unless a later `subscribed` ack on the same
 * connection succeeds in retrying the replay.
 */
export interface DeniedEvent {
	/** The topic this store is subscribed to. */
	topic: string;
	/** Always `'denied'`. */
	event: 'denied';
	/** Denial reason reported by the server (for example `'FORBIDDEN'`). */
	data: { code: string };
}

/**
 * Subscribe to a topic with replay support.
 * After close(), only an explicit connect() starts a new connection.
 *
 * Works exactly like `on(topic)` from `svelte-adapter-uws/client` but also
 * requests a replay of messages the client missed between SSR and WebSocket
 * connect, and again after every reconnect for what it missed since the last
 * message it delivered. A `.scan()` that is released and read again continues
 * from there too, every other new reader starts at `since`. Until the server
 * signals the replay is done, live messages wait, up to 1000 of them; those the
 * replay did not bring follow it. An external-source gap notice
 * (`sourceGap: true`) is held too, the latest one, and comes last.
 * Then the store switches to live mode with no gaps.
 *
 * **Buffer overflow:** If the ring buffer was overwritten while the client was
 * not connected, or the topic's sequence restarted since `since` was read (with
 * `epoch` passed), the store emits a `TruncatedEvent`
 * (`{ event: 'truncated', data: null }`) so your app can react (e.g. reload
 * all data from the server).
 *
 * @param topic - Topic to subscribe to
 * @param options - Must include `since` (the sequence number from your load function)
 *
 * @example
 * ```svelte
 * <script>
 *   import { onReplay } from 'svelte-adapter-uws/plugins/replay/client';
 *   let { data } = $props();
 *
 *   const chat = onReplay('chat', { since: data.seq });
 * </script>
 *
 * {#if $chat}
 *   <p>{$chat.event}: {JSON.stringify($chat.data)}</p>
 * {/if}
 * ```
 *
 * @example With .scan() for accumulating state:
 * ```svelte
 * <script>
 *   import { onReplay } from 'svelte-adapter-uws/plugins/replay/client';
 *   let { data } = $props();
 *
 *   const messages = onReplay('chat', { since: data.seq }).scan(
 *     data.messages,
 *     (list, { event, data }) => {
 *       if (event === 'truncated') return []; // buffer overflow - reload from server
 *       if (event === 'created') return [...list, data];
 *       return list;
 *     }
 *   );
 * </script>
 * ```
 */
export function onReplay<T = unknown>(
	topic: string,
	options: OnReplayOptions
): TopicStore<WSEvent<T> | TruncatedEvent | DeniedEvent>;
