/**
 * A Map for what comes and goes with each request or message while the map
 * itself lives as long as the server.
 *
 * V8 gives a Map a new table every few entries that leave and keeps the old one
 * linked to it. Once an old table is in the old generation, every collection of
 * the young one copies what it leads to, tables and departed values alike,
 * instead of dropping it, until a full collection comes. A new Map starts with
 * a table that nothing leads to. It is made after at least as many departures
 * as it copies entries, so a departure pays for one copied entry at most.
 *
 * @template K
 * @template V
 */
export class TurnoverMap {
	/** @type {Map<K, V>} */
	#entries = new Map();
	#left = 0;

	get size() { return this.#entries.size; }

	/** @param {K} key @returns {V | undefined} */
	get(key) { return this.#entries.get(key); }

	/** @param {K} key @param {V} value */
	set(key, value) { this.#entries.set(key, value); }

	/** In the order they were set. */
	keys() { return this.#entries.keys(); }

	/** @param {K} key @returns {boolean} whether it was there */
	delete(key) {
		if (!this.#entries.delete(key)) return false;
		if (++this.#left >= 64 + this.#entries.size) {
			this.#left = 0;
			this.#entries = new Map(this.#entries);
		}
		return true;
	}
}
