// Static response headers are validated before a build writes output and
// merged into cached tuples once per file. Transfer and caching fields stay
// owned by the file handler.

const UPGRADE_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/i;
const UPGRADE_HEADER_VALUE_RE = /[^\t\x20-\x7e\x80-\xff]/;

export const RESERVED_STATIC_HEADER_KEYS = new Set([
	'content-type',
	'content-encoding',
	'content-range',
	'content-length',
	'date',
	'etag',
	'last-modified',
	'vary',
	'cache-control',
	'accept-ranges'
]);


/** @param {unknown} input @returns {{ headers: Record<string,string> | null, dropped: string[] }} */
export function normalizeStaticHeaders(input) {
	if (input == null) return { headers: null, dropped: [] };
	if (typeof input !== 'object' || Array.isArray(input)) {
		throw new Error(
			"adapter option `staticHeaders` must be an object of string header values, " +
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
		if (!UPGRADE_HEADER_NAME_RE.test(rawKey)) {
			throw new Error(
				`adapter option \`staticHeaders['${rawKey}']\` has a header name that is not a valid HTTP field name. ` +
				'Names are RFC 9110 tokens: letters, digits and !#$%&\'*+-.^_`|~ only.'
			);
		}
		if (UPGRADE_HEADER_VALUE_RE.test(value)) {
			throw new Error(
				`adapter option \`staticHeaders['${rawKey}']\` contains a byte a header value may not carry ` +
				'(a control character such as CR, LF, NUL, VT, FF or DEL). Those bytes end or truncate a header ' +
				'field on the wire, so a value carrying them could inject headers or a whole second response. ' +
				'Remove them, or fold the value onto one line.'
			);
		}
		const key = rawKey.toLowerCase();
		if (RESERVED_STATIC_HEADER_KEYS.has(key)) {
			dropped.push(key);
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
	* The header tuples a 304 for this representation writes, derived once from
	* the representation's 200 tuples so the revalidation path is one loop.
	*
	* @param {[string, string][]} tuples - the representation's 200 headers
	* @returns {[string, string][]}
	*/
export function revalidationHeaders(tuples) {
	return tuples.filter((tuple) => !BODY_METADATA.has(tuple[0]));
}
