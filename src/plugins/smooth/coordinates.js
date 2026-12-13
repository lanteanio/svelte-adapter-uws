/**
 * Capture both coordinates before writing a stamp or invoking another
 * encoder. Accessors can change their answers on the next read.
 * @param {any} value
 * @param {{x: number, y: number}} [out] Reusable storage for a planned row.
 * @returns {{x: number, y: number} | {fallback: {x: any, y: any}} | null}
 */
export function readXY(value, out) {
	if (value === null || typeof value !== 'object' || !('x' in value) || !('y' in value) || 'toJSON' in value) return null;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return null;
	let count = 0;
	let first;
	for (const key in value) {
		if (key !== 'x' && key !== 'y') return null;
		if (!count) first = key;
		count++;
	}
	if (count !== 2) return null;
	// A two-field object can still be ordinary data. Read its properties
	// in enumeration order and pass the same pair to either encoder.
	const a = first === 'x' ? value.x : value.y;
	const b = first === 'x' ? value.y : value.x;
	const x = first === 'x' ? a : b;
	const y = first === 'x' ? b : a;
	if (typeof x !== 'number' || !Number.isFinite(Math.fround(x)) ||
		typeof y !== 'number' || !Number.isFinite(Math.fround(y))) {
		return { fallback: first === 'x' ? { x, y } : { y, x } };
	}
	if (!out) return { x, y };
	out.x = x;
	out.y = y;
	return out;
}
