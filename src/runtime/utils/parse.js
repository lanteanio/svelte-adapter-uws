// - Helpers -----------------------------------------------------------------

/**
 * @param {string} value
 * @returns {number}
 */
export function parse_as_bytes(value) {
	const str = value.trim();
	if (str.length === 0) return NaN;
	// A complete numeric literal takes precedence over a unit suffix. In
	// hexadecimal, B can be the last digit of the number.
	const literal = Number(str);
	if (Number.isFinite(literal) && literal >= 0) return literal;
	const last = str[str.length - 1]?.toUpperCase();
	// Strip trailing 'B' (e.g. "512KB" -> "512K")
	const normalized = last === 'B' ? str.slice(0, -1) : str;
	const suffix = normalized[normalized.length - 1]?.toUpperCase();
	const multiplier =
		{ K: 1024, M: 1024 * 1024, G: 1024 * 1024 * 1024 }[suffix] ?? 1;
	const digits = (multiplier !== 1 ? normalized.slice(0, -1) : normalized).trim();
	if (digits.length === 0) return NaN;
	const result = Number(digits) * multiplier;
	// NaN already throws via downstream callers; reject negative and
	// non-finite values too so a stray '-100' or 'Infinity' in env can
	// never silently disable a size cap or wrap to a giant positive
	// in arithmetic.
	if (!Number.isFinite(result) || result < 0) return NaN;
	return result;
}

/**
 * @param {string | undefined} value
 * @param {string} [setting] - the setting as the operator spells it
 * @returns {string | undefined}
 */
export function parse_origin(value, setting = 'ORIGIN') {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	let url;
	try {
		url = new URL(trimmed);
	} catch (error) {
		throw new Error(
			`Invalid ${setting}: '${trimmed}'. ${setting} must be a valid URL with http:// or https:// protocol.`,
			{ cause: error }
		);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(
			`Invalid ${setting}: '${trimmed}'. Only http:// and https:// protocols are supported.`
		);
	}
	return url.origin;
}
