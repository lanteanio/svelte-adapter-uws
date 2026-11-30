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
