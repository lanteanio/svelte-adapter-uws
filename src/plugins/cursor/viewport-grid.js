/**
 * Mover count past which a flush builds the transient spatial index instead of
 * scanning every entry per subscriber. Below it, a flat bounds test over every
 * mover is cheaper: a cell probe is a Map lookup (several times the cost of an
 * inline bounds compare) and a viewport always walks a fixed cell span, so the
 * index only repays its per-cell probes once the per-subscriber mover scan it
 * replaces is large. The bench/30 sweep puts the crossover near here for the
 * default cell/padding; the index then earns a multiple-x CPU win at the
 * thousands-of-simultaneous-movers tail. A tick carries at most `maxMovers`
 * cursors, so the index only engages where an app raised that bound past this.
 */
export const INDEX_CROSSOVER = 512;

/**
 * Pack a grid cell coordinate pair into one numeric key. Covers +-32k cells per
 * axis (at the default 256-unit cell, +-8.3M board units); a board beyond that
 * range sets a larger `cell`. A key collision can only over-deliver - every
 * pulled entry is re-tested against the exact bounds - never blank a region.
 * @param {number} cx
 * @param {number} cy
 */
export function packCell(cx, cy) {
	return ((cx & 0xffff) << 16) | (cy & 0xffff);
}

/**
 * Return the number of distinct packed cells on this axis, or zero when
 * the caller should fall back to delivering the whole flush.
 * @param {number} first
 * @param {number} last
 */
export function cellSpan(first, last) {
	if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return 0;
	const count = last - first + 1;
	return count > 0 && count <= 0x10000 ? count : 0;
}

/**
 * Create a reusable per-tracker viewport culler holding the per-flush scratch
 * arrays and transient spatial index. Shared between the cursor server and
 * bench/30 so benchmarks always measure the exact shipped culling logic.
 *
 * @param {number} [viewportCell=256]
 * @param {number} [viewportPadding=256]
 */
export function createViewportCuller(viewportCell = 256, viewportPadding = 256) {
	/** @type {Array<{ key: string, data: any }>} */
	const flushItems = [];
	/**
	 * Four numbers for each mover: x and y of the place it has now, x and y of the
	 * one it was last sent with. NaN: not known, so every viewer gets it. Flat,
	 * because the test below reads them for every mover and viewer.
	 * @type {number[]}
	 */
	const flushAt = [];
	/** @type {number[]} */
	const alwaysVisible = [];
	/** @type {Map<number, number[]>} */
	const flushCells = new Map();
	/** @type {number[][]} */
	const cellPool = [];
	/** @type {Array<{ key: string, data: any }>} */
	const cullOut = [];
	/** Reused padded-bounds object so the per-subscriber cull allocates nothing. */
	const bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };

	/** Return this flush's bucket arrays to the pool and empty the index. */
	function releaseFlushCells() {
		for (const bucket of flushCells.values()) cellPool.push(bucket);
		flushCells.clear();
	}

	/**
	 * Build the transient spatial index over this flush's positioned movers. A
	 * mover also goes into the cell it leaves, there as `~i`.
	 * Bucket arrays are drawn from `cellPool` and returned by
	 * {@link releaseFlushCells} after the walk, so a dense flush recycles them.
	 * @param {number} n - flushItems.length
	 */
	function buildFlushCells(n) {
		releaseFlushCells();
		for (let i = 0; i < n; i++) {
			const x = flushAt[4 * i], y = flushAt[4 * i + 1], wasX = flushAt[4 * i + 2], wasY = flushAt[4 * i + 3];
			if (x !== x || wasX !== wasX) continue; // delivered via alwaysVisible
			putInCell(x, y, i);
			if (x !== wasX || y !== wasY) putInCell(wasX, wasY, ~i);
		}
	}

	/** @param {number} x @param {number} y @param {number} i */
	function putInCell(x, y, i) {
		const ck = packCell(Math.floor(x / viewportCell), Math.floor(y / viewportCell));
		let bucket = flushCells.get(ck);
		if (!bucket) {
			bucket = cellPool.pop() || [];
			bucket.length = 0;
			flushCells.set(ck, bucket);
		}
		bucket.push(i);
	}

	/**
	 * Resolve a reported rect's padded board bounds. Width/height are board
	 * units already (the client reports the visible board region), so only the
	 * overscan is widened by 1/zoom when zoomed out, keeping it roughly constant
	 * on screen. Writes into the shared `bounds` object to avoid per-call alloc.
	 * @param {{ x: number, y: number, w: number, h: number, zoom: number }} rect
	 */
	function rectBounds(rect) {
		const pad = rect.zoom < 1 ? viewportPadding / rect.zoom : viewportPadding;
		bounds.minX = rect.x - pad;
		bounds.minY = rect.y - pad;
		bounds.maxX = rect.x + rect.w + pad;
		bounds.maxY = rect.y + rect.h + pad;
		return bounds;
	}

	/** @param {{ minX: number, minY: number, maxX: number, maxY: number }} b @param {number} x @param {number} y */
	function outside(b, x, y) {
		return x < b.minX || x > b.maxX || y < b.minY || y > b.maxY;
	}

	/**
	 * Flat bounds test over every mover this flush: it passes when it is inside
	 * now, or was, so that a viewer also gets the first position out of sight.
	 * Used below INDEX_CROSSOVER, where the dirty set is small enough that
	 * building an index does not pay.
	 * @param {{ x: number, y: number, w: number, h: number, zoom: number }} rect
	 * @returns {Array<{ key: string, data: any }>}
	 */
	function cullDirect(rect) {
		const b = rectBounds(rect);
		cullOut.length = 0;
		const { minX, minY, maxX, maxY } = b;
		for (let i = 0, at = 0; i < flushItems.length; i++, at += 4) {
			const x = flushAt[at], y = flushAt[at + 1], wasX = flushAt[at + 2], wasY = flushAt[at + 3];
			// Most are on the same side of the viewport before and after.
			if ((x < minX && wasX < minX) || (x > maxX && wasX > maxX)
				|| (y < minY && wasY < minY) || (y > maxY && wasY > maxY)) continue;
			if (outside(b, x, y) && outside(b, wasX, wasY)) continue;
			cullOut.push(flushItems[i]);
		}
		return cullOut;
	}

	/**
	 * Spatial-index cull: walk only the cells the viewport covers and bounds-test
	 * their movers. Per-subscriber cost is O(visible cells + movers in them), not
	 * O(all movers). A viewport outside the safe grid range or spanning more cells
	 * than the flush has movers delivers the whole flush (the deliver-all clamp),
	 * bounding worst-case cost at O(movers).
	 * @param {{ x: number, y: number, w: number, h: number, zoom: number }} rect
	 * @returns {Array<{ key: string, data: any }>}
	 */
	function cullIndexed(rect) {
		const b = rectBounds(rect);
		const cx0 = Math.floor(b.minX / viewportCell);
		const cy0 = Math.floor(b.minY / viewportCell);
		const cx1 = Math.floor(b.maxX / viewportCell);
		const cy1 = Math.floor(b.maxY / viewportCell);
		const columns = cellSpan(cx0, cx1);
		const rows = cellSpan(cy0, cy1);
		if (!columns || !rows || columns * rows > flushItems.length) return flushItems;
		cullOut.length = 0;
		for (let a = 0; a < alwaysVisible.length; a++) cullOut.push(flushItems[alwaysVisible[a]]);
		for (let row = 0; row < rows; row++) {
			for (let column = 0; column < columns; column++) {
				const bucket = flushCells.get(packCell(cx0 + column, cy0 + row));
				if (!bucket) continue;
				for (let bi = 0; bi < bucket.length; bi++) {
					const left = bucket[bi] < 0;
					const i = left ? ~bucket[bi] : bucket[bi];
					// Once at most: by its old cell only when the new place is outside.
					if (outside(b, flushAt[4 * i], flushAt[4 * i + 1]) !== left) continue;
					if (left && outside(b, flushAt[4 * i + 2], flushAt[4 * i + 3])) continue;
					cullOut.push(flushItems[i]);
				}
			}
		}
		return cullOut;
	}

	function clearScratch() {
		flushItems.length = 0;
		flushAt.length = 0;
		alwaysVisible.length = 0;
		cullOut.length = 0;
		cellPool.length = 0;
		flushCells.clear();
	}

	return {
		flushItems,
		flushAt,
		alwaysVisible,
		buildFlushCells,
		releaseFlushCells,
		cullDirect,
		cullIndexed,
		clearScratch
	};
}
