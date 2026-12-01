/**
 * Pure cursor-store merge semantics for svelte-adapter-uws.
 *
 * The catalog / join / update / bulk / remove merge, the output build, and the
 * maxAge sweep that maintain the client-side cursor Map live here as pure
 * functions over an explicit `state = { positionMap, userMap, timestamps }`.
 * `plugins/cursor/client.js` owns the store, subscription, and viewport
 * reporting; it imports these functions so the merge is a single definition.
 *
 * The wire decode (frame bytes -> `{ event, data }`) is NOT here: a binary
 * `0x03` frame is decoded by `plugins/cursor/codec.js#decodeCursor` into the
 * same `{ event, data }` shape the JSON path dispatches, and that shape is the
 * input these functions consume. So a frame's transport (JSON or binary) makes
 * no difference here.
 *
 * `state` holds three Maps keyed by connection key:
 *   - `positionMap` key -> latest position `data` (from update / bulk).
 *   - `userMap`     key -> user metadata (from catalog / join).
 *   - `timestamps`  key -> ms timestamp of the last position, for the sweep.
 *
 * @module svelte-adapter-uws/plugins/cursor/decode
 */

// The BROWSER runtime seam: this module runs on the main thread and inside
// the render worker, and it must bundle for the browser (the node-side
// runtime module imports node builtins that break a production vite build).
// Under node (tests, SSR passes that never call the merge) the same seam
// binds to the identical primitives.
import { ROSTER_INTERVAL } from './roster.js';
import { monotonicNow as runtimeMonotonicNow } from '../../client-runtime.js';

/**
 * @typedef {object} CursorState
 * @property {Map<string, any>} positionMap key -> latest position data.
 * @property {Map<string, any>} userMap     key -> user metadata.
 * @property {Map<string, number>} timestamps key -> last-position timestamp (ms).
 * @property {Map<string, number>} [rosterSeen] key -> last membership confirmation.
 */

/**
 * Apply one decoded cursor `{ event, data }` to `state`, mutating its Maps in
 * place. Returns `true` when the merged output (the user/position join) may
 * have changed and the caller should re-emit; `false` when the event was a
 * no-op (an unsubscribed null frame, a malformed entry, or a remove that hit
 * nothing). The caller decides how to surface the change - this function never
 * builds the output Map itself.
 *
 * Mirrors the wire shape exactly: `catalog` replaces the user roster, `join`
 * adds one user, `update` / `bulk` set positions and stamp timestamps,
 * `remove` clears a key from all three Maps.
 *
 * @param {CursorState} state
 * @param {{ event: string, data: any } | null} event decoded frame
 * @param {number} [now] monotonic timestamp stamped onto positions and roster
 *   confirmations; defaults to the injectable runtime monotonic clock so wall-clock
 *   steps cannot prematurely expire leases while harnesses can still pin time.
 * @returns {boolean} whether the caller should re-emit the merged output
 */
export function applyEvent(state, event, now = runtimeMonotonicNow()) {
	if (event === null) return false;
	const { positionMap, userMap, timestamps } = state;

	if (event.event === 'catalog' && Array.isArray(event.data)) {
		userMap.clear();
		state.rosterSeen?.clear();
		for (const entry of event.data) {
			if (entry && typeof entry.key === 'string') {
				userMap.set(entry.key, entry.user);
				if (entry.renew === true) state.rosterSeen?.set(entry.key, now);
			}
		}
		return true;
	}

	if (event.event === 'join' && event.data != null) {
		const { key, user } = event.data;
		if (typeof key === 'string') {
			userMap.set(key, user);
			if (event.data.renew === true) state.rosterSeen?.set(key, now);
			return true;
		}
		return false;
	}

	if (event.event === 'update' && event.data != null) {
		const { key, data } = event.data;
		if (typeof key === 'string') {
			positionMap.set(key, data);
			timestamps.set(key, now);
			return true;
		}
		return false;
	}

	if (event.event === 'bulk' && Array.isArray(event.data)) {
		for (const entry of event.data) {
			if (entry && typeof entry.key === 'string') {
				positionMap.set(entry.key, entry.data);
				timestamps.set(entry.key, now);
			}
		}
		return true;
	}

	if (event.event === 'remove' && event.data != null) {
		const { key } = event.data;
		if (typeof key !== 'string') return false;
		timestamps.delete(key);
		state.rosterSeen?.delete(key);
		const hadPosition = positionMap.delete(key);
		const hadUser = userMap.delete(key);
		return hadPosition || hadUser;
	}

	// Each tracker confirms only its own members. A batch or a worker cannot
	// replace the whole room. Membership updates never refresh a position.
	if (event.event === 'roster' && Array.isArray(event.data)) {
		let changed = false;
		for (const entry of event.data) {
			if (!entry || typeof entry.key !== 'string') continue;
			state.rosterSeen?.set(entry.key, now);
			if (!userMap.has(entry.key)) {
				userMap.set(entry.key, entry.user);
				changed = true;
			}
		}
		return changed;
	}

	return false;
}

/** Release members whose tracker has missed three successive renewals. */
export function sweepRoster(state, now = runtimeMonotonicNow()) {
	if (!state.rosterSeen) return false;
	const cutoff = now - ROSTER_INTERVAL * 3;
	let changed = false;
	for (const [key, seen] of state.rosterSeen) {
		if (seen >= cutoff) continue;
		state.rosterSeen.delete(key);
		state.userMap.delete(key);
		state.timestamps.delete(key);
		state.positionMap.delete(key);
		changed = true;
	}
	// A join and its remove can both be lost before the first confirmation.
	// Position timestamps already exist, including when maxAge is disabled.
	for (const [key, seen] of state.timestamps) {
		if (seen < cutoff && !state.userMap.has(key)) {
			state.timestamps.delete(key);
			state.positionMap.delete(key);
			changed = true;
		}
	}
	return changed;
}

/**
 * Build the public output Map from `state`: a `Map<key, { user, data }>` that
 * skips any position whose user has not yet been seen via catalog / join, so a
 * position frame that races ahead of its roster entry stays hidden until the
 * user arrives.
 *
 * @param {CursorState} state
 * @returns {Map<string, { user: any, data: any }>}
 */
export function mergeOutput(state) {
	const merged = new Map();
	for (const [key, data] of state.positionMap) {
		const user = state.userMap.get(key);
		if (user === undefined) continue;
		merged.set(key, { user, data });
	}
	return merged;
}

/**
 * Drop positions older than `maxAge` ms, with their timestamps, mutating
 * `state`'s Maps in place. Returns `true` when a position was actually removed
 * (so the caller should re-emit).
 *
 * A user can stay connected without sending positions. Roster renewals and
 * position expiry run independently so a renewed user stays off screen until
 * their next position.
 *
 * A non-positive `maxAge` disables the sweep and is a no-op.
 *
 * @param {CursorState} state
 * @param {number} maxAge expiry window in ms
 * @param {number} [now] current monotonic time; defaults to the injectable runtime monotonic clock.
 * @returns {boolean} whether a position was removed
 */
export function sweepExpired(state, maxAge, now = runtimeMonotonicNow()) {
	if (!maxAge || maxAge <= 0) return false;
	const { positionMap, timestamps } = state;
	const cutoff = now - maxAge;
	let changed = false;
	for (const [key, ts] of timestamps) {
		if (ts < cutoff) {
			timestamps.delete(key);
			if (positionMap.delete(key)) changed = true;
		}
	}
	return changed;
}
