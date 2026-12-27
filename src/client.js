import { derived } from 'svelte/store';
import { clientWritable as writable, subscribeContained } from './client-store.js';
import { reportStoreFailure, reportInvalidKey } from './client-diagnostic.js';
import { monotonicNow, setTimer, setIntervalTimer, clearTimer, clearIntervalTimer, microtask, nextReconnectDelay } from './client-runtime.js';
import { withIngress } from './client-ingress.js';
import { singleton, sessionGeneration, setWireCodec, followStore, classifyCloseCode } from './client-connection.js';
import { managedTopics, makeScan, withTopics } from './client-topics.js';

export { sessionGeneration };
export { connectCore } from './client-connect-options.js';
export { connect } from './client-connect.js';
export { denials, failure, onRequest, overloads, oversized, ready, revoked, status } from './client-state.js';

/**
 * Capabilities a consumer may need to detect in this client, one `true` flag
 * each. A flag is added with the behaviour it names and is never removed or
 * set false within a major version. Read it through a namespace import, so an
 * older client without the export reads as undefined instead of failing to
 * link: `adapterClient.features?.sourceGap === true`.
 *
 * - `sourceGap`: events carry `sourceGap: true` on a complete external-source
 *   gap notice (see `WSEvent.sourceGap`).
 * - `resolveUrl`: `connect()` accepts a per-attempt async `resolveUrl` provider
 *   and `refreshOnUnauthorized` for single-use URL credentials.
 * - `oversized`: the `oversized` store reports a message dropped for its size.
 */
export const features = /* @__PURE__ */ Object.freeze({ sourceGap: true, resolveUrl: true, oversized: true });

/**
 * Mark `topic` as server-managed (see {@link managedTopics}). A framework that
 * subscribes the socket server-side calls this before attaching the client-side
 * store, so the store attach does not also send a client subscribe frame. Safe
 * to call repeatedly (idempotent) and before the connection exists.
 *
 * Management applies to every local holder of the topic. Releasing one holder
 * does not transfer subscription authority to another: all holders depend on
 * the server to authorize membership and restore it after reconnect. A denied
 * managed attachment leaves remaining listeners waiting for a later authorized
 * attachment; they do not fall back to client wire subscriptions.
 *
 * The mark clears when the last local reference is released or `unsubscribe(topic)`
 * force-clears the topic. Release every holder before attaching a new ordinary
 * client subscription. This preserves framework authorization even when a plain
 * listener outlives the framework's own listener.
 * @param {string} topic
 */
export function setTopicManaged(topic) {
	managedTopics.add(topic);
}

/**
 * Register a binary wire codec for a topic-name prefix. Idempotent per prefix.
 * Plugins call this at module load (before connect) so the first `hello`
 * already advertises the capability; if a connection is already open, its
 * `hello` is re-sent so a lazily-imported plugin still negotiates binary.
 *
 * A codec marked `sink: true` applies each frame in place inside `decode`
 * (e.g. into a local document replica) and drives its own reactive surface;
 * its `decode` return value is ignored and no store event is dispatched. The
 * default (`sink` absent/false) codec returns `{ event, data }` for the shared
 * store ladder. Because a sink dispatches no store event, the framework does
 * NOT track `lastSeenSeqs` for a sink codec's topic, so a sink codec that needs
 * resume must recover its own state (e.g. a CRDT codec resyncs via a
 * state-vector diff, not seq replay). `decode` receives the frame's `seq` as a
 * fourth argument, the resolved topic name as a fifth, and any value returned
 * by `parseTopic(topic)` (cached once per announced `wire-id` and refreshed if
 * the codec registry changes) as a sixth, for codecs that want them (a
 * multi-document or cell sink routes frames by topic without re-parsing on
 * every frame).
 *
 * @param {string} prefix - topic-name prefix the codec owns (e.g. '__cursor:')
 * @param {{ capability: string, capabilities?: string[], sink?: boolean, parseTopic?: (topic: string) => unknown, state?: { onAttach?: () => any, onDetach?: (state: any) => void }, decode: (payload: Uint8Array, state?: any, schemaVersion?: number, seq?: number, topic?: string, parsedTopic?: any) => ({ event: string, data: any } | null | void) }} codec
 */
export function registerWireCodec(prefix, codec) {
	setWireCodec(prefix, codec);
	// The topic plane decodes the frames a codec is registered for, so going
	// through withTopics keeps the plane in every bundle that registers one -
	// a sink codec reached only through this call still gets its frames.
	if (singleton) withTopics(singleton)._resendHello();
}

/**
 * Bind a client->server binary ingress destination on the singleton
 * connection. A plugin consumer (e.g. the smooth command channel) calls this
 * to negotiate an id-addressed `0x03` ingress binding for a `kind` + opaque
 * `target`; it returns a handle:
 *
 *   - `send(schemaVersion, payload, options)` emits a `0x03` frame when the
 *     binding is live (returns true; a volatile drop under backpressure also
 *     returns true unless `options.volatile === false`), or returns false when
 *     the binding is not yet/never live so the caller uses its existing JSON
 *     fallback - a command is never silently lost.
 *   - `live()` reports whether binary sends are currently accepted.
 *   - `dispose()` releases the binding.
 *
 * The transport is generic (any consumer can encode any payload); the server
 * decodes and routes by the registered `kind`. Follows the singleton, with the
 * same auto-connect and permanent-close barrier as `on()`.
 *
 * @param {string} kind - the binding kind (e.g. `'smooth.command:1'`)
 * @param {any} target - opaque destination the server-side handler interprets
 * @returns {{ send: (schemaVersion: number, payload: Uint8Array, options?: { volatile?: boolean }) => boolean, live: () => boolean, reannounce: () => void, dispose: () => void }}
 */
export function bindIngress(kind, target) {
	let binding = null;
	const stop = followStore(connection => ({
		subscribe(fn) {
			const next = withIngress(connection).bind(kind, target);
			fn(next);
			return () => next.dispose();
		}
	})).subscribe(value => { binding = value; });
	return {
		send(schemaVersion, payload, options) { return binding?.send(schemaVersion, payload, options) ?? false; },
		live() { return binding?.live() ?? false; },
		reannounce() { binding?.reannounce(); },
		dispose() { stop(); binding = null; }
	};
}

/**
 * Get a reactive Svelte store for a topic (and optionally a specific event).
 * Auto-connects and auto-subscribes on first use. After close(), stays inert
 * until explicit connect(); existing stores then follow the new connection.
 *
 * @overload
 * @param {string} topic - Topic to subscribe to
 * @returns {import('svelte/store').Readable<import('./client.js').WSEvent | null>}
 * Full event envelope `{ topic, event, data }`.
 *
 * @overload
 * @param {string} topic - Topic to subscribe to
 * @param {string} event - Filter to a specific event name
 * @returns {import('svelte/store').Readable<unknown>}
 * Just the `data` payload - no envelope.
 *
 * @param {string} topic
 * @param {string} [event]
 */
export function on(topic, event) {
	const store = followStore(conn => event !== undefined ? withTopics(conn)._onEvent(topic, event) : withTopics(conn).on(topic));
	return { subscribe: store.subscribe, scan: makeScan(store) };
}

/**
 * Create a store that subscribes to a topic derived from a reactive value.
 * When the source store changes, the subscription automatically switches to
 * the new topic and the old one is released.
 *
 * Useful when the topic depends on runtime state like a user ID, selected item,
 * or route parameter  - no manual subscribe/unsubscribe lifecycle to manage.
 *
 * @template T
 * @param {(value: T) => string} topicFn - Maps the source store's value to a topic name
 * @param {import('svelte/store').Readable<T>} store - Reactive input value
 * @returns {import('svelte/store').Readable<import('./client.js').WSEvent | null>}
 *
 * @example
 * ```svelte
 * <script>
 *   import { page } from '$app/stores';
 *   import { onDerived } from 'svelte-adapter-uws/client';
 *   import { derived } from 'svelte/store';
 *
 *   // Subscribe to a topic based on the current page's item ID
 *   const roomId = derived(page, ($page) => $page.params.id);
 *   const messages = onDerived((id) => `room:${id}`, roomId);
 * </script>
 *
 * {#if $messages}
 *   <p>{$messages.event}: {JSON.stringify($messages.data)}</p>
 * {/if}
 * ```
 */
export function onDerived(topicFn, store) {
	const selected = derived(store, ($value, set) => {
		if ($value == null) {
			set(null);
			return;
		}
		// on() is ref-counted  - the returned unsubscribe function decrements
		// the ref count and releases the server subscription when it hits zero.
		// derived() calls this cleanup whenever the source store produces a new
		// value or when all subscribers of the derived store are gone.
		try { return on(topicFn($value)).subscribe(set); }
		catch { reportStoreFailure(); set(null); }
	}, null);
	return { subscribe: (run, invalidate) => subscribeContained(selected, run, invalidate) };
}

// Storage adapters for the live-CRUD reducer pattern shared by crud()
// and lookup() (with and without maxAge). Each adapter implements
// create / update / delete for a particular collection shape (Array or
// Record). The keyOf(item) extractor lets callers control whether keys
// are coerced to string (e.g. for the maxAge variants whose long-lived
// timestamp Map needs primitive-stable keys) or left as-is.

function withoutArrayId(list, id, keyOf) {
	return list.filter((item) => keyOf(item) !== id);
}

// A plain loop without a callback: every created row walks the whole list, and
// Array.some() costs several times as much until the page is warm.
function holdsKey(list, key, id) {
	for (let i = 0; i < list.length; i++) if (list[i][key] === id) return true;
	return false;
}

const arrayCrudStorage = {
	create(list, item, options) {
		const { keyOf, key, prepend, known } = options;
		const id = keyOf(item);
		if (id != null && (!known || known.has(id)) && (key ? holdsKey(list, key, id) : list.some((x) => keyOf(x) === id))) return arrayCrudStorage.update(list, item, options);
		return prepend ? [item, ...list] : [...list, item];
	},
	update(list, item, { keyOf }) {
		const id = keyOf(item);
		return list.map((x) => keyOf(x) === id ? item : x);
	},
	delete(list, item, { keyOf }) {
		return withoutArrayId(list, keyOf(item), keyOf);
	},
	expire(list, id, { keyOf }) {
		const next = withoutArrayId(list, id, keyOf);
		return next.length === list.length ? list : next;
	}
};

function collectionId(item, key) {
	const value = item?.[key];
	if (typeof value === 'string' || typeof value === 'number') return String(value);
	reportInvalidKey();
	return undefined;
}

const recordCrudStorage = {
	create(map, item, { keyOf }) {
		const id = keyOf(item);
		return id === undefined ? map : { ...map, [id]: item };
	},
	update(map, item, { keyOf }) {
		const id = keyOf(item);
		return id === undefined ? map : { ...map, [id]: item };
	},
	delete(map, item, { keyOf }) {
		const id = keyOf(item);
		return id === undefined ? map : recordCrudStorage.expire(map, id);
	},
	expire(map, id) {
		if (!Object.hasOwn(map, id)) return map;
		const { [id]: _, ...rest } = map;
		return rest;
	}
};

/** @param {number | null | undefined} maxAge */
function isTimed(maxAge) {
	return !(maxAge == null || maxAge <= 0);
}

/**
 * Apply a single created / updated / deleted event to a collection.
 * Returns the new collection, or the original reference if the event
 * was not a CRUD verb or the data was not an object.
 *
 * @template S
 * @param {S} state
 * @param {string} event
 * @param {unknown} data
 * @param {{ create: Function, update: Function, delete: Function }} storage
 * @param {{ keyOf: (item: any) => unknown, key?: string, prepend?: boolean }} options
 * @returns {S}
 */
function applyCrudReducer(state, event, data, storage, options) {
	if (data == null || typeof data !== 'object') return state;
	if (event === 'created') return storage.create(state, data, options);
	if (event === 'updated') return storage.update(state, data, options);
	if (event === 'deleted') return storage.delete(state, data, options);
	return state;
}

/**
 * `on(topic)` for a store that starts from data of its own. While anything else
 * reads the topic, the client keeps its last event and hands it to each new
 * reader. The starting data wins over that event: the store's first read skips
 * it when `outdated` says so, and later reads keep skipping the same one.
 * @param {string} topic
 * @param {(event: import('./client.js').WSEvent) => boolean} outdated
 */
function seededTopic(topic, outdated) {
	const store = on(topic);
	let first = true, skipped;
	const source = {
		subscribe: (/** @type {(value: any) => void} */ fn) => store.subscribe((/** @type {any} */ value) => {
			if (first && value !== null && outdated(value)) skipped = value;
			first = false;
			if (value !== skipped) fn(value);
		})
	};
	return { subscribe: source.subscribe, scan: makeScan(source) };
}

/**
 * The store behind crud() and lookup(). Without `maxAge` the events are folded
 * into the initial collection. With it, the store also keeps update times and
 * the subscription lifetime; `copy` recreates the initial collection, and the
 * times start again, when the last reader leaves.
 * @template S
 * @param {string} topic
 * @param {any[]} rows
 * @param {S} initial
 * @param {() => S} copy
 * @param {number | null | undefined} maxAge
 * @param {{ create: Function, update: Function, delete: Function, expire: (state: S, id: string, options: any) => S }} storage
 * @param {{ keyOf: (item: any) => any, key?: string, prepend?: boolean, gaps?: any }} options - `gaps`
 *   replaces them when the starting rows have an empty slot
 */
function liveCollection(topic, rows, initial, copy, maxAge, storage, options) {
	const source = seededTopic(topic, () => rows.length > 0);
	if (!isTimed(maxAge)) {
		return source.scan(initial, (state, { event, data }) => {
			if (options.gaps) options = state?.includes(undefined) || state?.includes(null) ? options.gaps : { ...options, gaps: undefined };
			return applyCrudReducer(state, event, data, storage, options);
		});
	}
	const timestamps = new Map();
	const { keyOf } = options;
	// Lets a `created` row skip the search for its key while the key is new.
	options = { ...options, known: timestamps };
	function seed() {
		const fresh = copy();
		const seededAt = monotonicNow();
		for (const item of Object.values(/** @type {any} */ (fresh))) timestamps.set(keyOf(item), seededAt);
		return fresh;
	}
	let state = seed();
	const output = writable(state, start);
	let sourceUnsub;
	let sweepTimer;

	function sweep() {
		const cutoff = monotonicNow() - maxAge;
		let next = state;
		for (const [id, ts] of timestamps) {
			if (ts < cutoff) {
				timestamps.delete(id);
				next = storage.expire(next, id, options);
			}
		}
		if (next !== state) output.set(state = next);
	}

	function start() {
		sourceUnsub = source.subscribe((event) => {
			if (event === null) return;
			const { event: evt, data } = event;
			if (evt !== 'created' && evt !== 'updated' && evt !== 'deleted') return;
			if (data == null || typeof data !== 'object') return;
			const id = keyOf(data);
			if (id === undefined) return;
			const next = applyCrudReducer(state, evt, data, storage, options);
			if (evt === 'deleted') timestamps.delete(id);
			else timestamps.set(id, monotonicNow());
			if (next !== state) output.set(state = next);
		});
		sweepTimer = setIntervalTimer(sweep, Math.max(maxAge / 2, 1000));
		return stop;
	}

	function stop() {
		sourceUnsub?.();
		clearIntervalTimer(sweepTimer);
		sourceUnsub = sweepTimer = undefined;
		timestamps.clear();
		output.set(state = seed());
	}

	return { subscribe: output.subscribe };
}

/**
 * Live CRUD list - one line for real-time collections.
 * Auto-connects, auto-subscribes, and auto-handles created/updated/deleted events.
 *
 * When `maxAge` is set, entries that haven't been created or updated
 * within that window are automatically removed from the list.
 *
 * @template T
 * @param {string} topic - Topic to subscribe to
 * @param {T[]} [initial] - Starting data (e.g. from a load function)
 * @param {{ key?: string, prepend?: boolean, maxAge?: number }} [options] - Options
 * @returns {import('svelte/store').Readable<T[]>}
 */
export function crud(topic, initial = [], options = {}) {
	const key = options.key || 'id';
	const { maxAge, prepend = false } = options;
	const keyOf = (/** @type {any} */ x) => collectionId(x, key);
	return liveCollection(topic, initial, initial, () => initial.filter(item => keyOf(item) !== undefined), maxAge,
		arrayCrudStorage, isTimed(maxAge) ? { keyOf, prepend } : {
			// Only the starting data can have an empty slot, so the first event looks for
			// one. Testing each row at each event costs a long list up to a fifth more time.
			keyOf: (/** @type {any} */ x) => x[key], key, prepend,
			// An empty slot must match no key, even a missing one.
			gaps: { keyOf: (/** @type {any} */ x) => x == null ? NaN : x[key], prepend }
		});
}

/**
 * Live keyed object - like `crud()` but returns a `Record` keyed by ID.
 * Better for dashboards and fast lookups.
 *
 * When `maxAge` is set, entries that haven't been created or updated
 * within that window are automatically removed. Useful for presence,
 * cursors, or any state backed by an external store with TTL expiry.
 *
 * @template T
 * @param {string} topic - Topic to subscribe to
 * @param {T[]} [initial] - Starting data (e.g. from a load function)
 * @param {{ key?: string, maxAge?: number }} [options] - Options
 * @returns {import('svelte/store').Readable<Record<string, T>>}
 */
export function lookup(topic, initial = [], options = {}) {
	const key = options.key || 'id';
	const keyOf = (/** @type {any} */ x) => collectionId(x, key);
	/** @type {Record<string, any>} */
	const initialMap = {};
	for (const item of initial) {
		const id = keyOf(item);
		if (id !== undefined) Object.defineProperty(initialMap, id, { value: item, enumerable: true, writable: true, configurable: true });
	}
	return liveCollection(topic, initial, initialMap, () => ({ ...initialMap }), options.maxAge, recordCrudStorage, { keyOf });
}

/**
 * Ring buffer of the last N events on a topic.
 * Perfect for chat, activity feeds, and notifications.
 *
 * @template T
 * @param {string} topic - Topic to subscribe to
 * @param {number} [max] - Maximum number of events to keep
 * @param {T[]} [initial] - Starting data
 * @returns {import('svelte/store').Readable<import('./client.js').WSEvent<T>[]>}
 */
export function latest(topic, max = 50, initial = []) {
	return seededTopic(topic, () => initial.length > 0).scan(/** @type {any[]} */ (initial), (buffer, event) => {
		const next = [...buffer, event];
		return next.length > max ? next.slice(next.length - max) : next;
	});
}

/**
 * Live counter store - handles set/increment/decrement events.
 *
 * @param {string} topic - Topic to subscribe to
 * @param {number} [initial] - Starting value
 * @returns {import('svelte/store').Readable<number>}
 */
export function count(topic, initial = 0) {
	return seededTopic(topic, ({ event }) => event !== 'set').scan(initial, (n, { event, data }) => {
		if (event === 'set') return typeof data === 'number' ? data : n;
		if (event === 'increment') return n + (typeof data === 'number' ? data : 1);
		if (event === 'decrement') return n - (typeof data === 'number' ? data : 1);
		return n;
	});
}

/**
 * Wait for a specific event on a topic. Resolves once and unsubscribes.
 * Follows an explicit connect() after close() until resolved or timed out.
 *
 * @param {string} topic - Topic to listen on
 * @param {string} [event] - Optional event name to filter on
 * @param {{ timeout?: number }} [options] - Options
 * @returns {Promise<unknown>}
 */
export function once(topic, event, options) {
	// Allow once(topic, { timeout }) shorthand (skip event)
	if (typeof event === 'object' && event !== null) {
		options = event;
		event = undefined;
	}
	const timeout = options?.timeout;

	return new Promise((resolve, reject) => {
		let settled = false;
		let first = true;
		let timer;

		/** @param {(value: any) => void} finish @param {any} value */
		function settle(finish, value) {
			if (settled) return;
			settled = true;
			clearTimer(timer);
			microtask(() => unsub());
			finish(value);
		}

		const unsub = on(topic, event).subscribe((data) => {
			// Skip the synchronous initial emission - stores fire immediately
			// with their current value, which may be stale from a previous event
			if (first) first = false;
			// Whoever names no event waits for one of the app, not for a gap notice.
			else if (data !== null && !(data.sourceGap && event === undefined)) settle(resolve, data);
		});
		if (timeout !== undefined) {
			timer = setTimer(() => settle(reject, new Error(`once('${topic}'${event ? `, '${event}'` : ''}) timed out after ${timeout}ms`)), timeout);
		}
	});
}

// Close-code classification lives with the connection that applies it.
export { classifyCloseCode };

// Reconnect backoff curve. Defined in client-runtime.js (the worker-safe
// module every socket owner can import); re-exported here so the public
// surface of this module is unchanged.
export { nextReconnectDelay };
