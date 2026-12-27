/**
 * Yjs takes each merged struct out of the list of its client with a splice that
 * moves everything behind it. How many entries that moves is the same on every
 * machine, the time it takes is not.
 */

/** Report the entries that array splices move, until the returned function is called. @param {(moved: number) => void} report */
export function countMoves(report) {
	const splice = Array.prototype.splice;
	Array.prototype.splice = function (start) {
		// Short arrays are not the list of a long document.
		if (typeof start === 'number' && this.length > 64) report(Math.max(0, this.length - start));
		return splice.apply(this, arguments);
	};
	return () => { Array.prototype.splice = splice; };
}

/** How many entries array splices move while `run` runs. @param {() => void} run */
export function movesDuring(run) {
	let moves = 0;
	const stop = countMoves((moved) => { moves += moved; });
	try {
		run();
	} finally {
		stop();
	}
	return moves;
}
