// Static response headers are validated before a build writes output and
// merged into cached tuples once per file. Transfer and caching fields stay
// owned by the file handler.

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/i;
const HEADER_VALUE_RE = /[^\t\x20-\x7e\x80-\xff]/;

export const RESERVED_STATIC_HEADER_KEYS = new Set([
	'content-type',
	'content-encoding',
	'content-range',
	'content-length',
	'transfer-encoding',
	'date',
	'etag',
	'last-modified',
	'vary',
	'cache-control',
	'accept-ranges'
]);

/**
 * Whether `value` is a plain object of any realm. The entries of a `Map`,
 * `Headers` or class instance are not reliably own enumerable keys, so reading
 * one as a record could drop its headers silently.
 *
 * @param {unknown} value
 */
function isPlainObject(value) {
	if (typeof value !== 'object' || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === null || Object.getPrototypeOf(proto) === null;
}

/** @param {unknown} input @returns {{ headers: Record<string,string> | null, dropped: string[] }} */
export function normalizeStaticHeaders(input) {
	if (input == null) return { headers: null, dropped: [] };
	if (!isPlainObject(input)) {
		throw new Error(
			"adapter option `staticHeaders` must be a plain object of string header values " +
			"(Object.fromEntries() converts a Map or Headers), " +
			"e.g. { 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin' }."
		);
	}
	const headers = Object.create(null);
	const dropped = [];
	for (const rawKey of Object.keys(/** @type {Record<string, unknown>} */ (input))) {
		const value = /** @type {Record<string, unknown>} */ (input)[rawKey];
		if (typeof value !== 'string') {
			throw new Error(
				`adapter option \`staticHeaders['${rawKey}']\` must be a string, got ${typeof value}.`
			);
		}
		if (!HEADER_NAME_RE.test(rawKey)) {
			throw new Error(
				`adapter option \`staticHeaders['${rawKey}']\` has a header name that is not a valid HTTP field name. ` +
				'Names are RFC 9110 tokens: letters, digits and !#$%&\'*+-.^_`|~ only.'
			);
		}
		const refused = HEADER_VALUE_RE.exec(value);
		if (refused !== null && refused[0] > '\xff') {
			const character = String.fromCodePoint(/** @type {number} */ (value.codePointAt(refused.index)));
			throw new Error(
				`adapter option \`staticHeaders['${rawKey}']\` contains ${JSON.stringify(character)}. ` +
				'A header value only carries characters up to U+00FF, so remove this one or encode it.'
			);
		}
		if (refused !== null) {
			throw new Error(
				`adapter option \`staticHeaders['${rawKey}']\` contains a byte a header value may not carry ` +
				'(a control character such as CR, LF, NUL, VT, FF or DEL). Those bytes end or truncate a header ' +
				'field on the wire, so a value carrying them could inject headers or a whole second response. ' +
				'Remove them, or fold the value onto one line.'
			);
		}
		const key = rawKey.toLowerCase();
		if (RESERVED_STATIC_HEADER_KEYS.has(key)) {
			if (!dropped.includes(key)) dropped.push(key);
			continue;
		}
		headers[key] = value;
	}
	return { headers: Object.keys(headers).length ? headers : null, dropped };
}

/** @param {[string,string][]} baseHeaders @param {Record<string,string>|null|undefined} staticHeaders @returns {[string,string][]} */
export function mergeStaticHeaders(baseHeaders, staticHeaders) {
	if (!staticHeaders) return baseHeaders;
	/** @type {[string, string][]} */
	const merged = baseHeaders.map((t) => [t[0], t[1]]);
	for (const rawKey of Object.keys(staticHeaders)) {
		const key = rawKey.toLowerCase();
		if (RESERVED_STATIC_HEADER_KEYS.has(key)) continue;
		const value = String(staticHeaders[rawKey]);
		const idx = merged.findIndex((t) => t[0] === key);
		if (idx >= 0) merged[idx][1] = value;
		else merged.push([key, value]);
	}
	return merged;
}

const BODY_METADATA = new Set(['content-encoding', 'content-disposition']);

/**
 * @param {[string, string][]} tuples - the representation's 200 headers
 * @returns {[string, string][]}
 */
export function revalidationHeaders(tuples) {
	return tuples.filter((tuple) => !BODY_METADATA.has(tuple[0]));
}
