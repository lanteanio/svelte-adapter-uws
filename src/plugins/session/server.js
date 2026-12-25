/**
 * Session plugin for svelte-adapter-uws.
 *
 * In-process session store with sliding TTL: every read extends the
 * entry's lifetime by another full ttl window. Designed for the
 * "load on WS upgrade, refresh on activity" pattern - the upgrade
 * handler reads the session by token, and any subsequent read keeps
 * it alive while the user is active.
 *
 * Zero impact on the adapter core - this is a standalone module that
 * holds its own state.
 *
 * @module svelte-adapter-uws/plugins/session
 */

import { workerData } from 'node:worker_threads';
import { now } from '../../runtime/runtime.js';
import { detachName } from '../../runtime/utils/topic.js';

import { readPluginOptions } from '../_shared/options.js';

const OPTION_KEYS = new Set(['ttl', 'maxEntries', 'perWorker']);

/**
 * @typedef {Object} SessionOptions
 * @property {number} ttl - Time to live in milliseconds. Each get/touch
 *   extends an entry's expiry to the current time plus `ttl`. Must be positive.
 * @property {number} [maxEntries=10000] - Soft cap on retained entries.
 *   When the map grows past 110% of this cap, expired entries are
 *   pruned in a single pass; if the map is still over cap after
 *   pruning, the oldest entries are evicted regardless. Set higher if
 *   you genuinely have more than 10K concurrent sessions.
 * @property {boolean} [perWorker=false] - Keep one store in each worker of a
 *   multi-worker runtime instead of throwing there. A sign-in and a
 *   `delete` then reach only the worker that runs them, so use it only as a
 *   cache in front of a store that all workers share.
 */

/**
 * @template T
 * @typedef {Object} Session
 * @property {(token: string) => T | null} get - Look up by token. Returns
 *   the stored data if present and not yet expired, else `null`. On a
 *   hit, extends the entry's TTL (sliding window). Expired entries are
 *   removed lazily on access.
 * @property {(token: string, data: T) => void} set - Store or replace
 *   data for `token`. Resets the TTL.
 * @property {(token: string) => boolean} delete - Remove an entry.
 *   Returns `true` if the token was present (and not yet expired),
 *   `false` otherwise.
 * @property {(token: string) => boolean} touch - Extend TTL without
 *   reading data. Returns `true` if the entry was present and
 *   refreshed, `false` if the token was missing or already expired.
 * @property {() => number} size - Current number of retained entries
 *   (may include expired entries that have not yet been pruned).
 * @property {() => void} clear - Remove all entries.
 */

/**
 * Create an in-process session store with sliding TTL.
 *
 * @template T
 * @param {SessionOptions} options
 * @returns {Session<T>}
 *
 * @example
 * ```js
 * // src/lib/server/sessions.js
 * import { createSession } from 'svelte-adapter-uws/plugins/session';
 * export const sessions = createSession({ ttl: 30 * 60 * 1000 });
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js - load on upgrade, refresh on every message.
 * import { sessions } from '#lib/server/sessions.js';
 *
 * export function upgrade({ cookies }) {
 *   const token = cookies.session_id;
 *   if (!token) return false;
 *   const session = sessions.get(token);
 *   if (!session) return false;
 *   return { token, userId: session.userId };
 * }
 *
 * // Behind an upgrade hook, clients get only the topics that something allows.
 * export function subscribe(ws, topic) {
 *   return topic === `user:${ws.getUserData().userId}`;
 * }
 *
 * export function message(ws) {
 *   sessions.touch(ws.getUserData().token);
 * }
 * ```
 */
export function createSession(options) {
	if (!options || typeof options !== 'object') {
		throw new Error('session: options object is required');
	}

	options = readPluginOptions(options ?? {}, {
		factory: 'createSession', types: 'SessionOptions in svelte-adapter-uws/plugins/session', known: OPTION_KEYS
	});
	const { ttl, maxEntries = 10000, perWorker = false } = options;
	if (typeof perWorker !== 'boolean') {
		throw new Error('session: perWorker must be a boolean');
	}
	// The entries live in this worker's memory. When several workers serve
	// requests, a sign-in is unknown to the other ones, and delete() leaves the
	// session alive on every worker that has seen it, where each get() extends
	// it. Refusing at creation turns a sign-out that does not hold into an
	// error with the fix in hand. Compute workers serve no requests.
	if (!perWorker && Number.isInteger(workerData?.ioWorkers) && workerData.ioWorkers > 1) {
		throw new Error(
			'session: the in-memory session store is per-worker, so in a multi-worker ' +
			'runtime a sign-in is unknown to the other workers and delete() leaves the ' +
			'session alive on them. Use createDistributedSession from ' +
			'svelte-adapter-uws-extensions, or run a single worker. To keep one store in ' +
			'each worker as a cache in front of a store they share, pass perWorker: true.'
		);
	}
	if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
		throw new Error('session: ttl must be a positive finite number');
	}
	if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
		throw new Error('session: maxEntries must be a positive integer');
	}

	/**
	 * Map of token -> entry. `used` is the number of the last get, set or
	 * touch. It names the least recently used entries when the map exceeds
	 * `maxEntries`, and costs a touch per message less than moving the entry.
	 * @type {Map<string, { data: any, expiresAt: number, used: number }>}
	 */
	const entries = new Map();
	let uses = 0;

	function pruneIfFull() {
		if (entries.size <= maxEntries * 1.1) return;
		const t = now();
		for (const [token, entry] of entries) {
			if (entry.expiresAt <= t) entries.delete(token);
		}
		// Hard cap: if still over, evict the least recently used entries.
		const over = entries.size - maxEntries;
		if (over <= 0) return;
		const last = Float64Array.from(entries.values(), (entry) => entry.used).sort()[over - 1];
		for (const [token, entry] of entries) {
			if (entry.used <= last) entries.delete(token);
		}
	}

	return {
		get(token) {
			if (typeof token !== 'string' || token.length === 0) {
				throw new Error('session: token must be a non-empty string');
			}
			const entry = entries.get(token);
			if (!entry) return null;
			const t = now();
			if (entry.expiresAt <= t) {
				entries.delete(token);
				return null;
			}
			entry.expiresAt = t + ttl;
			entry.used = ++uses;
			return entry.data;
		},
		set(token, data) {
			if (typeof token !== 'string' || token.length === 0) {
				throw new Error('session: token must be a non-empty string');
			}
			const expiresAt = now() + ttl;
			detachName(token);
			entries.set(token, { data, expiresAt, used: ++uses });
			pruneIfFull();
		},
		delete(token) {
			if (typeof token !== 'string' || token.length === 0) {
				throw new Error('session: token must be a non-empty string');
			}
			const entry = entries.get(token);
			if (!entry) return false;
			const wasLive = entry.expiresAt > now();
			entries.delete(token);
			return wasLive;
		},
		touch(token) {
			if (typeof token !== 'string' || token.length === 0) {
				throw new Error('session: token must be a non-empty string');
			}
			const entry = entries.get(token);
			if (!entry) return false;
			const t = now();
			if (entry.expiresAt <= t) {
				entries.delete(token);
				return false;
			}
			entry.expiresAt = t + ttl;
			entry.used = ++uses;
			return true;
		},
		size() {
			return entries.size;
		},
		clear() {
			entries.clear();
		}
	};
}
