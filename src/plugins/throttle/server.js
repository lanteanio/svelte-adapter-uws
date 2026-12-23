/**
 * Throttle/debounce plugin for svelte-adapter-uws.
 *
 * Per-topic publish rate limiting for single-publisher streams. Wraps
 * platform.publish() to coalesce rapid-fire updates (e.g. server-aggregated
 * metrics, live counters, world-state snapshots, job-progress feeds). Sends
 * the latest value at most once per interval. Prevents flooding without the
 * user having to implement timers.
 *
 * Not suitable for multi-publisher streams that share a topic (many clients
 * emitting cursor moves, drawing strokes, or presence pings into one
 * topic) - the single shared pending slot lets fast publishers overwrite
 * slow publishers' updates. Aggregate server-side first, then throttle the
 * aggregate.
 *
 * Zero impact on the adapter core - this is a standalone module that
 * wraps platform.publish() with timer-based rate limiting.
 *
 * @module svelte-adapter-uws/plugins/throttle
 */

import { AsyncResource } from 'node:async_hooks';
import { detachName } from '../../runtime/utils/topic.js';
import { createDelayList } from '../../runtime/utils/timing-wheel.js';
import { setTimer, clearTimer } from '../../runtime/runtime.js';
import { esc } from '../../runtime/utils.js';
import { emitOperationalEvent, diagnosticError } from '../../runtime/diagnostic.js';
import { ADAPTER_ERROR_IDS, adapterErrorDefinition } from '../../runtime/error-registry.js';

import { readPluginOptions, assertTimerCeiling } from '../_shared/options.js';

const OPTION_KEYS = new Set(['maxTopics', 'maxTopicLength']);

/**
 * Only automatic sends need a report. A leading publish or an explicit
 * flush throws back to the caller.
 * @param {'throttle' | 'debounce' | 'eviction'} path
 * @param {[unknown?]} thrown what the publish threw, nothing when values were dropped
 */
function reportPublishFailure(path, ...thrown) {
	try {
		const failure = adapterErrorDefinition(ADAPTER_ERROR_IDS.THROTTLE_PUBLISH);
		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: failure.component,
			event: failure.event,
			severity: failure.severity,
			dataClass: 'application',
			message: failure.problemPrefix,
			attributes: { errorId: failure.id, path, ...(thrown.length > 0 && { error: diagnosticError(thrown[0]) }) }
		});
	} catch { /* Reporting cannot interrupt the remaining sends. */ }
}

/**
 * Send pending data for a topic and clean up its scheduled entry.
 * @param {Map<string, any>} topics
 * @param {ReturnType<typeof createDelayList>} queue
 * @param {ReturnType<typeof createEvictions>} evictions
 * @param {string} topic
 */
function flushOne(topics, queue, evictions, topic) {
	const state = topics.get(topic);
	if (!state) {
		for (const [, p] of evictions.take(topic)) p.platform.publish(topic, p.event, p.data, p.options);
		return;
	}
	if (state.timer !== null) {
		queue.cancel(state.timer);
		state.timer = null;
	}
	const p = state.pending;
	state.pending = null;
	topics.delete(topic);
	if (p) p.platform.publish(topic, p.event, p.data, p.options);
}

/**
 * Send all pending data and clean up all scheduled entries.
 * @param {Map<string, any>} topics
 * @param {ReturnType<typeof createDelayList>} queue
 * @param {ReturnType<typeof createEvictions>} evictions
 */
function flushAll(topics, queue, evictions) {
	const entries = evictions.take();
	for (const [topic, state] of topics) {
		state.timer = null;
		if (state.pending) entries.push([topic, state.pending]);
		state.pending = null;
	}
	topics.clear();
	queue.clear();
	let firstError;
	let hasError = false;
	for (let i = 0; i < entries.length; i++) {
		const [t, p] = entries[i];
		try {
			p.platform.publish(t, p.event, p.data, p.options);
		} catch (err) {
			if (!hasError) {
				firstError = err;
				hasError = true;
			}
		}
	}
	if (hasError) throw firstError;
}

/**
 * Discard pending data for a topic and clean up its scheduled entry.
 * @param {Map<string, any>} topics
 * @param {ReturnType<typeof createDelayList>} queue
 * @param {ReturnType<typeof createEvictions>} evictions
 * @param {string} topic
 */
function cancelOne(topics, queue, evictions, topic) {
	evictions.take(topic);
	const state = topics.get(topic);
	if (!state) return;
	if (state.timer !== null) {
		queue.cancel(state.timer);
		state.timer = null;
	}
	topics.delete(topic);
}

/**
 * Discard all pending data and clean up all scheduled entries.
 * @param {Map<string, any>} topics
 * @param {ReturnType<typeof createDelayList>} queue
 * @param {ReturnType<typeof createEvictions>} evictions
 */
function cancelAll(topics, queue, evictions) {
	evictions.take();
	for (const [, state] of topics) state.timer = null;
	topics.clear();
	queue.clear();
}

/**
 * Validate interval parameter.
 * @param {any} interval
 * @param {string} name
 */
function validateInterval(interval, name) {
	if (typeof interval !== 'number' || interval < 0 || !Number.isFinite(interval)) {
		throw new Error(`${name}: interval must be a non-negative finite number`);
	}
	assertTimerCeiling(`${name}: interval`, interval);
}

/**
 * Resolve `maxTopics` from a possibly-omitted options bag and validate.
 * Default cap is 1_000_000 - far above any realistic per-process active
 * topic count, but still bounded to catch unbounded-cardinality leaks
 * (e.g. throttling on a per-user topic for many distinct users).
 *
 * @param {{ maxTopics?: number } | undefined} options
 * @param {string} name
 * @returns {number}
 */
function resolveMaxTopics(options, name) {
	const value = options && options.maxTopics !== undefined ? options.maxTopics : 1_000_000;
	if (!Number.isInteger(value) || value < 1) {
		throw new Error(`${name}: maxTopics must be a positive integer`);
	}
	return value;
}

/**
 * Resolve `maxTopicLength` from a possibly-omitted options bag and validate.
 * Default cap is 256 characters - enough for any realistic topic name
 * shape (UUIDs are 36, ulids 26, common patterns like `chat:${userId}` or
 * `board:${boardId}:cursor` stay well under). Caps protect against an
 * unbounded-key cardinality leak where a single oversized topic anchors
 * a large internal string in the timer-state map.
 *
 * @param {{ maxTopicLength?: number } | undefined} options
 * @param {string} name
 * @returns {number}
 */
function resolveMaxTopicLength(options, name) {
	const value = options && options.maxTopicLength !== undefined ? options.maxTopicLength : 256;
	if (!Number.isInteger(value) || value < 1) {
		throw new Error(`${name}: maxTopicLength must be a positive integer`);
	}
	return value;
}

/**
 * Validate a user-supplied topic at publish time. Rejects non-strings,
 * empty strings, and strings longer than the configured cap.
 *
 * @param {unknown} topic
 * @param {number} maxTopicLength
 * @param {string} name
 */
function validateTopic(topic, maxTopicLength, name) {
	if (typeof topic !== 'string' || topic.length === 0) {
		throw new Error(`${name}: topic must be a non-empty string`);
	}
	if (topic.length > maxTopicLength) {
		throw new Error(
			`${name}: topic length ${topic.length} exceeds maxTopicLength ${maxTopicLength}`
		);
	}
	esc(topic);
}

/**
 * Validate a user-supplied event name at publish time using the same envelope
 * name check as `platform.publish`.
 *
 * @param {unknown} event
 * @param {string} name
 */
function validateEvent(event, name) {
	if (typeof event !== 'string') {
		throw new TypeError(`${name}: event must be a string`);
	}
	esc(event);
}

/** How many evicted values one publish sends itself. */
const MAX_EVICTION_SENDS = 64;

/** How many evicted values may wait, if `maxTopics` is not larger. */
const MIN_WAITING = 10_000;

/**
 * Keep a limiter within `maxTopics`. The oldest topics go, and their pending
 * values are sent early. Such a send runs application code, which can publish
 * to this limiter and evict again. Those values wait in line instead of being
 * sent from within, and what one publish does not get to goes out within an
 * interval. So a callback that publishes from every send neither blocks the
 * process nor costs a value.
 *
 * @param {Map<string, { timer: any, pending: { platform: any, event: string, data: any, options?: any } | null }>} topics
 * @param {ReturnType<typeof createDelayList>} queue
 * @param {number} maxTopics
 * @param {number} interval
 */
function createEvictions(topics, queue, maxTopics, interval) {
	/**
	 * Evicted and not sent yet, so never in `topics` as well. Each value is sent
	 * in the async context of the publish that evicted it.
	 * @type {Map<string, any>}
	 */
	const waiting = new Map();
	const maxWaiting = Math.max(maxTopics, MIN_WAITING);
	let sending = false;
	let dropped = false;
	/** @type {any} */
	let timer = null;

	/** @param {string} topic */
	function hasRoom(topic) {
		return topics.size < maxTopics || topics.has(topic);
	}

	/** @param {string} topic */
	function evict(topic) {
		const state = topics.get(topic);
		topics.delete(topic);
		if (state.timer !== null) {
			queue.cancel(state.timer);
			state.timer = null;
		}
		const p = state.pending;
		state.pending = null;
		return p;
	}

	function evictToLine() {
		const oldest = topics.keys().next().value;
		const p = evict(oldest);
		if (!p) return;
		p.context = new AsyncResource('adapter-uws.eviction');
		waiting.set(oldest, p);
		if (waiting.size > maxWaiting) {
			waiting.delete(waiting.keys().next().value);
			// Once until the line is empty: the report runs application code too.
			if (!dropped) {
				dropped = true;
				reportPublishFailure('eviction');
			}
		}
	}

	/** @param {string} topic @param {any} p */
	function send(topic, p) {
		try { p.platform.publish(topic, p.event, p.data, p.options); }
		catch (error) { reportPublishFailure('eviction', error); }
	}

	function sendNext() {
		if (waiting.size === 0) return;
		const topic = waiting.keys().next().value;
		const p = waiting.get(topic);
		waiting.delete(topic);
		p.context.runInAsyncScope(send, undefined, topic, p);
	}

	function settle() {
		if (waiting.size > 0) {
			timer ??= setTimer(sendWaiting, interval);
			return;
		}
		dropped = false;
		if (timer !== null) clearTimer(timer);
		timer = null;
	}

	function sendWaiting() {
		timer = null;
		sending = true;
		for (let n = waiting.size; n > 0; n--) sendNext();
		sending = false;
		settle();
	}

	return {
		/** @param {string} topic */
		makeRoom(topic) {
			if (topics.size < maxTopics) return;
			if (sending) {
				while (!hasRoom(topic)) evictToLine();
				return;
			}
			sending = true;
			const oldest = topics.keys().next().value;
			const p = evict(oldest);
			if (p) send(oldest, p);
			for (let sends = 1; sends < MAX_EVICTION_SENDS && (waiting.size > 0 || !hasRoom(topic)); sends++) {
				while (!hasRoom(topic)) evictToLine();
				sendNext();
			}
			while (!hasRoom(topic)) evictToLine();
			sending = false;
			settle();
		},

		/** A new value replaces the one that waits. @param {string} topic */
		forget(topic) {
			if (waiting.size > 0) waiting.delete(topic);
		},

		/**
		 * Take the waiting value of a topic, or of all.
		 * @param {string} [topic]
		 * @returns {Array<[string, any]>}
		 */
		take(topic) {
			const taken = topic === undefined ? [...waiting] : waiting.has(topic) ? [[topic, waiting.get(topic)]] : [];
			for (const [name] of taken) waiting.delete(name);
			if (!sending) settle();
			return /** @type {Array<[string, any]>} */ (taken);
		}
	};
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
 * Caveat: the pending slot is per-topic, so for multi-publisher streams
 * (many users emitting into one shared topic) fast publishers will
 * overwrite slow publishers' pending payloads - slow publishers' updates
 * almost never reach subscribers. The fix is to aggregate at the server
 * (e.g. world-state tick: maintain `Map<publisher, latest>` and publish
 * snapshots on a fixed cadence) rather than throttling per-move broadcasts
 * directly. See `bench/28-throttle-per-key-ab.mjs` in the repo for the
 * fairness measurement.
 *
 * @param {number} interval - Minimum time (ms) between publishes per topic
 * @param {{ maxTopics?: number }} [options] - `maxTopics` caps the active
 *   topic registry (default 1_000_000). When the cap is reached, the
 *   oldest insertion-order entry is flushed (its pending value publishes
 *   immediately) and dropped, then the new topic is inserted.
 * @returns {import('./server.js').Limiter}
 *
 * @example
 * ```js
 * import { throttle } from 'svelte-adapter-uws/plugins/throttle';
 *
 * const worldTick = throttle(16); // 60 Hz world-state cap per topic
 *
 * // Server maintains the latest cursor position per user and broadcasts
 * // a single world-state snapshot per tick. Per-topic throttle is safe
 * // here because only one source - this aggregator - publishes to the
 * // topic; the multi-publisher trap is sidestepped by aggregating first.
 * const positions = new Map(); // userId -> { x, y }
 * export function message(ws, { data, platform }) {
 *   const msg = JSON.parse(Buffer.from(data).toString());
 *   if (msg.type === 'cursor') {
 *     positions.set(ws.getUserData().id, msg.pos);
 *     worldTick.publish(platform, 'cursors:room42', 'world', Object.fromEntries(positions));
 *   }
 * }
 * ```
 */
export function throttle(interval, options) {
	options = readPluginOptions(options ?? {}, {
		factory: 'throttle', types: 'ThrottleOptions in svelte-adapter-uws/plugins/throttle', known: OPTION_KEYS
	});
	validateInterval(interval, 'throttle');
	const maxTopics = resolveMaxTopics(options, 'throttle');
	const maxTopicLength = resolveMaxTopicLength(options, 'throttle');

	/** @type {Map<string, { timer: any, pending: { platform: any, event: string, data: any, options?: any } | null, sending: boolean }>} */
	const topics = new Map();
	const queue = createDelayList(interval, (topic, state) => {
		if (topics.get(topic) !== state) return;
		state.timer = null;
		if (state.pending) {
			const p = state.pending;
			state.pending = null;
			state.sending = true;
			try {
				p.platform.publish(topic, p.event, p.data, p.options);
			} catch (error) {
				reportPublishFailure('throttle', error);
			} finally {
				state.sending = false;
				if (topics.get(topic) === state && state.timer === null) {
					state.timer = queue.start(topic, state);
				}
			}
		} else {
			topics.delete(topic);
		}
	});
	const evictions = createEvictions(topics, queue, maxTopics, interval);

	return {
		interval,

		publish(platform, topic, event, data, publishOptions) {
			validateTopic(topic, maxTopicLength, 'throttle');
			validateEvent(event, 'throttle');
			let state = topics.get(topic);
			let isNew = !state;
			if (isNew) {
				evictions.makeRoom(topic);
				evictions.forget(topic);
				state = topics.get(topic);
				if (state) {
					isNew = false;
				} else {
					state = { timer: null, pending: null, sending: false };
					detachName(topic);
					topics.set(topic, state);
				}
			}

			if (state.timer === null && !state.sending) {
				// Idle: send immediately (leading edge), start cooldown. Guard
				// re-entrancy so a nested publish on the same topic queues into
				// `state.pending` instead of double-firing or leaking a timer.
				state.sending = true;
				let threw = false;
				try {
					platform.publish(topic, event, data, publishOptions);
				} catch (err) {
					threw = true;
					if (isNew && topics.get(topic) === state && state.timer === null && !state.pending) {
						topics.delete(topic);
					}
					throw err;
				} finally {
					state.sending = false;
					if (topics.get(topic) === state && state.timer === null && (!threw || state.pending)) {
						state.timer = queue.start(topic, state);
					}
				}
			} else {
				// Cooling down: store latest value (overwrites previous)
				state.pending = { platform, event, data, options: publishOptions };
			}
		},

		flush(topic) {
			if (topic != null) return flushOne(topics, queue, evictions, topic);
			flushAll(topics, queue, evictions);
		},

		cancel(topic) {
			if (topic != null) return cancelOne(topics, queue, evictions, topic);
			cancelAll(topics, queue, evictions);
		}
	};
}

/**
 * Create a debounced publisher.
 *
 * Waits until no publishes have occurred for the full interval duration,
 * then sends the latest value. Each new publish resets the timer.
 *
 * Rate limiting is per-topic: different topics have independent timers.
 *
 * @param {number} interval - Quiet period (ms) before publishing
 * @param {{ maxTopics?: number }} [options] - `maxTopics` caps the active
 *   topic registry (default 1_000_000). When the cap is reached, the
 *   oldest insertion-order entry is flushed (its pending value publishes
 *   immediately) and dropped, then the new topic is inserted.
 * @returns {import('./server.js').Limiter}
 *
 * @example
 * ```js
 * import { debounce } from 'svelte-adapter-uws/plugins/throttle';
 *
 * const typing = debounce(300); // wait for 300ms of silence
 *
 * // In your WebSocket message handler:
 * export function message(ws, { data, platform }) {
 *   const msg = JSON.parse(Buffer.from(data).toString());
 *   if (msg.type === 'search') {
 *     // One topic per user, or one user's query replaces another's.
 *     typing.publish(platform, 'search:' + ws.getUserData().id, 'query', { q: msg.q });
 *   }
 * }
 * ```
 */
export function debounce(interval, options) {
	options = readPluginOptions(options ?? {}, {
		factory: 'debounce', types: 'ThrottleOptions in svelte-adapter-uws/plugins/throttle', known: OPTION_KEYS
	});
	validateInterval(interval, 'debounce');
	const maxTopics = resolveMaxTopics(options, 'debounce');
	const maxTopicLength = resolveMaxTopicLength(options, 'debounce');

	/** @type {Map<string, { topic: string, timer: any, pending: { platform: any, event: string, data: any, options?: any } | null }>} */
	const topics = new Map();
	const queue = createDelayList(interval, (topic, state) => {
		if (topics.get(topic) !== state) return;
		const p = state.pending;
		state.pending = null;
		state.timer = null;
		topics.delete(topic);
		if (p) {
			try {
				p.platform.publish(topic, p.event, p.data, p.options);
			} catch (error) {
				reportPublishFailure('debounce', error);
			}
		}
	});
	const evictions = createEvictions(topics, queue, maxTopics, interval);

	return {
		interval,

		publish(platform, topic, event, data, publishOptions) {
			validateTopic(topic, maxTopicLength, 'debounce');
			validateEvent(event, 'debounce');
			let state = topics.get(topic);
			if (!state) {
				evictions.makeRoom(topic);
				evictions.forget(topic);
				state = topics.get(topic);
				if (!state) {
					state = { topic, timer: null, pending: null };
					detachName(topic);
					topics.set(topic, state);
				}
			}

			// Always overwrite pending and refresh deadline in O(1)
			state.pending = { platform, event, data, options: publishOptions };
			// Not `topic`: the queue would keep the message that name was cut from.
			state.timer = queue.start(state.topic, state, state.timer);
		},

		flush(topic) {
			if (topic != null) return flushOne(topics, queue, evictions, topic);
			flushAll(topics, queue, evictions);
		},

		cancel(topic) {
			if (topic != null) return cancelOne(topics, queue, evictions, topic);
			cancelAll(topics, queue, evictions);
		}
	};
}
