/**
 * Describe an option's shape without rendering its contents or invoking conversion.
 * @param {unknown} value
 * @param {{ min?: number, max?: number }} [bounds]
 */
export function describeValue(value, { min, max } = {}) {
	if (value === null) return 'null';
	if (typeof value === 'string') return 'a string of ' + value.length + ' UTF-16 code units';
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return 'a non-finite number';
		if (min !== undefined && value < min) return 'a number below ' + min;
		if (max !== undefined && value > max) return 'a number above ' + max;
		if (!Number.isInteger(value)) return 'a fractional number';
		if (!Number.isSafeInteger(value)) return 'an integer outside the safe range';
		return 'an integer';
	}
	return 'a value of type ' + typeof value;
}
