/**
 * Count how often a Map with more than 1,000 entries is walked with for...of,
 * which is what the rate limiter's sweep does. An eviction steps through
 * entries() instead. Call `stop` when the test ends.
 */
export function countLargeMapWalks() {
	const iterate = Map.prototype[Symbol.iterator];
	const walks = { count: 0, stop: () => { Map.prototype[Symbol.iterator] = iterate; } };
	Map.prototype[Symbol.iterator] = function () {
		if (this.size > 1000) walks.count++;
		return iterate.call(this);
	};
	return walks;
}
