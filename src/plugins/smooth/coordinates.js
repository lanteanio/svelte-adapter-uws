/**
 * Capture both coordinates before writing a stamp or invoking another
 * encoder. Accessors can change their answers on the next read.
 * @param {any} value
 * @param {{x: number, y: number}} [out] Reusable storage for a planned row.
 * @param {string[]} [keys] The same keys used by the general object encoder.
 * @returns {{x: number, y: number} | {fallback: {x: any, y: any}} | null}
 */
export function readXY(value, out, keys) {
	if (value === null || typeof value !== 'object') return null;
	keys ??= Object.keys(value);
	if (keys.length !== 2) return null;
	const first = keys[0];
	if (!(first === 'x' && keys[1] === 'y' || first === 'y' && keys[1] === 'x')) return null;
	const proto = Object.getPrototypeOf(value);
	if ((proto !== Object.prototype && proto !== null) || 'toJSON' in value) return null;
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
