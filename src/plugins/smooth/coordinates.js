/**
 * Capture both coordinates before writing a stamp or invoking another
 * encoder. Accessors can change their answers on the next read.
 * @param {any} value
 * @param {{x: number, y: number}} [out] Reusable storage for a planned row.
 * @returns {{x: number, y: number} | null}
 */
export function readXY(value, out) {
	if (value === null || typeof value !== 'object' || !('x' in value) || !('y' in value) || 'toJSON' in value) return null;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return null;
	let count = 0;
	for (const key in value) {
		if (key !== 'x' && key !== 'y') return null;
		count++;
	}
	if (count !== 2) return null;
	const x = value.x;
	const y = value.y;
	if (typeof x !== 'number' || !Number.isFinite(Math.fround(x))) return null;
	if (typeof y !== 'number' || !Number.isFinite(Math.fround(y))) return null;
	if (!out) return { x, y };
	out.x = x;
	out.y = y;
	return out;
}
