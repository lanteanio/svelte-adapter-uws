import { responseChunkBytes } from './response-body.js';
import { noteEmptyBody, readReady, releaseReadAllowance } from './response-read.js';
import { monotonicNow } from '../runtime.js';
import { TurnoverMap } from '../utils/turnover-map.js';

// The list members the sharing decision reads, one bit each. Any other
// member reads as OTHER.
const PUBLIC = 1;
const S_MAXAGE = 2;
const PRIVATE = 4;
const NO_STORE = 8;
const NO_CACHE = 16;
const ACCEPT = 32;
const ACCEPT_ENCODING = 64;
const OTHER = 128;
const MALFORMED = 256;
const NO_TRANSFORM = 512;
const S_MAXAGE_DISALLOW = 1024;
const NOT_A_TOKEN = 2048;
// MALFORMED or NOT_A_TOKEN: the author may have meant something else than what was read.
const UNCLEAR = 256 | 2048;
const MEMBERS = ['public', 's-maxage', 'private', 'no-store', 'no-cache', 'accept', 'accept-encoding', 'no-transform'];
const MEMBER_FLAGS = [PUBLIC, S_MAXAGE, PRIVATE, NO_STORE, NO_CACHE, ACCEPT, ACCEPT_ENCODING, NO_TRANSFORM];

/**
 * Declarative contract marker for generated builds. Older generated builds
 * omit this export and treat any `s-maxage` token as shareable without reading
 * its value; current builds require an unquoted positive integer
 * `delta-seconds` value on every `s-maxage` directive and decline sharing when
 * any `s-maxage` occurrence is zero, missing, quoted, or invalid.
 */
export const SSR_SHARING_CONTRACT = /* @__PURE__ */ Object.freeze({
	version: 2,
	sMaxAgeZeroDeclines: true
});

// The characters of an RFC 9110 token. White space, control characters and
// anything from 0x7f up, a no-break space for one, are not among them.
const TOKEN = /* @__PURE__ */ Uint8Array.from({ length: 127 }, (_, code) =>
	/[!#$%&'*+.^_`|~0-9A-Za-z-]/.test(String.fromCharCode(code)) ? 1 : 0);

/**
 * NOT_A_TOKEN when `value[start, end)` holds a character no token may have.
 *
 * @param {string} value
 * @param {number} start
 * @param {number} end
 */
function tokenFlag(value, start, end) {
	for (let i = start; i < end; i++) if (!TOKEN[value.charCodeAt(i)]) return NOT_A_TOKEN;
	return 0;
}

/**
 * Whether `value[start, end)` is an RFC 9111 delta-seconds token (`1*DIGIT`)
 * with a strictly positive value (at least one non-zero ASCII digit).
 *
 * @param {string} value
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isPositiveDeltaSeconds(value, start, end) {
	if (start >= end) return false;
	let nonZero = false;
	for (let i = start; i < end; i++) {
		const c = value.charCodeAt(i);
		if (c < 48 || c > 57) return false;
		if (c !== 48) nonZero = true;
	}
	return nonZero;
}

/**
 * The flag of the list member `value[start, end)`, compared without regard
 * to the case of its letters.
 *
 * @param {string} value
 * @param {number} start
 * @param {number} end
 */
function memberFlag(value, start, end) {
	const length = end - start;
	for (let m = 0; m < MEMBERS.length; m++) {
		const name = MEMBERS[m];
		if (name.length !== length) continue;
		let i = 0;
		for (; i < length; i++) {
			const c = value.charCodeAt(start + i);
			const l = name.charCodeAt(i);
			if (c !== l && !(l >= 97 && l <= 122 && c === l - 32)) break;
		}
		if (i === length) return MEMBER_FLAGS[m];
	}
	return OTHER;
}

/**
 * The flags of the members of a comma-separated header list (Cache-Control,
 * Pragma, Vary), without allocating. A member's argument is skipped, a quoted
 * one whole, so a comma inside it (`private="set-cookie, x-user"`) never
 * starts a member of its own; malformed quote syntax (an unterminated quoted
 * argument, non-whitespace trailing a closed quote before the next comma, or
 * a quote inside a member name or unquoted argument) sets MALFORMED so
 * callers fail closed instead of swallowing later directives. A name or
 * unquoted argument that is not a token sets NOT_A_TOKEN: it can hide a
 * directive, as a no-break space does in `private`. For `s-maxage`,
 * an unquoted RFC 9111 `delta-seconds` token with no whitespace around `=` and
 * a strictly positive value sets S_MAXAGE; a zero, missing, quoted, or invalid
 * value sets S_MAXAGE_DISALLOW so callers fail closed even alongside `public`
 * or another positive `s-maxage`.
 *
 * @param {string} value
 * @returns {number}
 */
function listFlags(value) {
	let flags = 0;
	const n = value.length;
	let i = 0;
	while (i < n) {
		let c = value.charCodeAt(i);
		while (i < n && (c === 32 || c === 9)) c = value.charCodeAt(++i);
		const start = i;
		let stray = false;
		while (i < n && c !== 44 && c !== 61) {
			if (TOKEN[c] !== 1) {
				if (c === 34) return flags | MALFORMED;
				stray = true;
			}
			c = value.charCodeAt(++i);
		}
		let end = i;
		while (end > start) {
			const t = value.charCodeAt(end - 1);
			if (t !== 32 && t !== 9) break;
			end--;
		}
		const flag = end > start ? memberFlag(value, start, end) : 0;
		if (stray) flags |= tokenFlag(value, start, end);
		if (c === 61) {
			if (end === start) return flags | MALFORMED;
			const eq = i;
			c = value.charCodeAt(++i);
			while (i < n && (c === 32 || c === 9)) c = value.charCodeAt(++i);
			if (c === 34) {
				let closed = false;
				for (i++; i < n; i++) {
					c = value.charCodeAt(i);
					if (c === 34) { closed = true; break; }
					if (c === 92) i++;
				}
				if (!closed) return flags | MALFORMED;
				c = value.charCodeAt(++i);
				while (i < n && (c === 32 || c === 9)) c = value.charCodeAt(++i);
				if (i < n && c !== 44) return flags | MALFORMED;
				flags |= flag === S_MAXAGE ? S_MAXAGE_DISALLOW : flag;
			} else {
				const argStart = i;
				stray = false;
				while (i < n && c !== 44) {
					if (TOKEN[c] !== 1) {
						if (c === 34) return flags | MALFORMED;
						stray = true;
					}
					c = value.charCodeAt(++i);
				}
				let argEnd = i;
				while (argEnd > argStart) {
					const t = value.charCodeAt(argEnd - 1);
					if (t !== 32 && t !== 9) break;
					argEnd--;
				}
				if (flag === S_MAXAGE) {
					const validPositive =
						end === eq &&
						argStart === eq + 1 &&
						isPositiveDeltaSeconds(value, argStart, argEnd);
					flags |= validPositive ? S_MAXAGE : S_MAXAGE_DISALLOW;
				} else {
					flags |= flag;
					if (stray) flags |= tokenFlag(value, argStart, argEnd);
				}
			}
		} else {
			flags |= flag === S_MAXAGE ? S_MAXAGE_DISALLOW : flag;
		}
		i++;
	}
	return flags;
}

/**
 * Set-Cookie prevents sharing a render. Compression still follows the
 * request credentials and the response's no-transform directive.
 * @param {Headers} headers
 */
export function responseMayBeCompressed(headers) {
	const value = headers.get('cache-control');
	if (value === null) return true;
	const flags = listFlags(value);
	if ((flags & NO_TRANSFORM) !== 0) return false;
	// The members behind a quoting mistake are unread, so look for the word.
	return (flags & MALFORMED) === 0 || !/no-transform/i.test(value);
}

/**
 * Whether a request may take part in sharing one render with concurrent
 * requests for the same key, as the render's leader or as a waiter.
 *
 * Credentials (`Cookie`, `Authorization`) are checked by the caller, which
 * needs that answer for compression as well. Beyond them a request renders on
 * its own when it presents `Proxy-Authorization`; when it asks for an answer
 * no cache has held (`Cache-Control: no-cache` / `no-store`, `Pragma:
 * no-cache`); when its answer depends on what the client already holds (a
 * range or a precondition); when it is a SvelteKit remote-function call,
 * whose answer depends on the page named in `x-sveltekit-pathname` and
 * `x-sveltekit-search`; or when it carries `x-sveltekit-error`, which makes
 * SvelteKit answer an error with its static fallback page.
 *
 * @param {Record<string, string>} headers - request headers, lowercase names
 * @returns {boolean}
 */
export function requestMayShare(headers) {
	if (
		headers['proxy-authorization'] !== undefined ||
		headers.range !== undefined ||
		headers['if-none-match'] !== undefined ||
		headers['if-modified-since'] !== undefined ||
		headers['if-range'] !== undefined ||
		headers['if-match'] !== undefined ||
		headers['if-unmodified-since'] !== undefined ||
		headers['x-sveltekit-pathname'] !== undefined ||
		headers['x-sveltekit-search'] !== undefined ||
		headers['x-sveltekit-error'] !== undefined
	) return false;
	const cacheControl = headers['cache-control'];
	if (cacheControl !== undefined && (listFlags(cacheControl) & (NO_CACHE | NO_STORE | UNCLEAR)) !== 0) return false;
	const pragma = headers.pragma;
	return pragma === undefined || (listFlags(pragma) & (NO_CACHE | UNCLEAR)) === 0;
}

/**
 * Whether a response may be handed to the other requests that waited for its
 * render. Absence of credentials on a request says nothing about whether its
 * answer is public: authorization can ride on any header, on the client
 * address, or on server state. So sharing needs the response to say, in the
 * language shared caches already obey, that any client may have it:
 * `Cache-Control` carrying `public` or an unquoted positive integer
 * `s-maxage` (RFC 9111 `delta-seconds` with no whitespace around `=`), and
 * none of `private`, `no-store`, `no-cache`, malformed quote syntax, a name or
 * unquoted argument with a character no token may have, or any
 * zero, missing, quoted, or invalid `s-maxage` occurrence (even alongside
 * `public` or another positive `s-maxage`). A response is never shared when it
 * has no body, is a partial answer (206), sets a cookie, carries a
 * `Content-Encoding` the application chose for its own request, or varies on a
 * request header other than `Accept-Encoding` or `Accept` (the adapter encodes
 * each waiter's copy itself, and a waiter joins only a render for the Accept
 * it sent).
 *
 * @param {Response} response
 * @returns {boolean}
 */
export function responseMayBeShared(response) {
	if (response.status === 206 || !response.body) return false;
	const headers = response.headers;
	const cacheControl = headers.get('cache-control');
	if (cacheControl === null) return false;
	const directives = listFlags(cacheControl);
	if (
		(directives & (PUBLIC | S_MAXAGE)) === 0 ||
		(directives & (PRIVATE | NO_STORE | NO_CACHE | UNCLEAR | S_MAXAGE_DISALLOW)) !== 0
	) return false;
	if (headers.has('set-cookie') || headers.has('content-encoding')) return false;
	const vary = headers.get('vary');
	return vary === null || (listFlags(vary) & ~(ACCEPT | ACCEPT_ENCODING)) === 0;
}

/**
 * @typedef {{ accepts: (string | undefined)[], until: number[], used: number[] }} PublicEntry
 */

/**
 * The keys whose recent complete renders answered publicly, each with the
 * Accept values those renders were for, every one held for `ttl` ms after
 * its latest public answer. Only a request for one of them, with one of
 * those Accept values, leads a render others may wait for: a key no render
 * has answered publicly lately makes nobody wait, so a route that does not
 * answer publicly, or whose body streams or runs past the cap, holds no
 * request back for an answer it could not use.
 *
 * An Accept value leaves its key when a render for it answers otherwise or
 * its time runs out. A render for one Accept leaves the values of the others
 * alone, so browsers that send different Accept headers for one page each
 * keep sharing, and the next public answer puts a value back, so a request
 * keeps others from sharing for one render at most. Past `accepts` values a
 * key drops the one used least recently, and past `keys` keys the map drops
 * the key used least recently, where a public answer and a request that
 * leads on it both count as use: values and keys that requests keep leading
 * on outlast a stream of new ones. A key longer than `keyLength`, or an
 * Accept longer than `acceptLength`, is never held, which bounds the memory
 * the map holds whatever requests arrive.
 */
export class PublicKeys {
	/**
	 * @param {{ keys: number, accepts: number, ttl: number, keyLength: number, acceptLength: number, now?: () => number }} options
	 *   keys and accepts: held at most, per map and per key; ttl in ms; the
	 *   lengths in UTF-16 code units; now: a monotonic clock in ms
	 */
	constructor({ keys, accepts, ttl, keyLength, acceptLength, now = monotonicNow }) {
		this.keys = keys;
		this.accepts = accepts;
		this.ttl = ttl;
		this.keyLength = keyLength;
		this.acceptLength = acceptLength;
		this.now = now;
		/**
		 * Per key, its Accept values with their deadlines and last use; a
		 * key's place in the map is its last use, least recent first.
		 * @type {TurnoverMap<string, PublicEntry>}
		 */
		this.entries = new TurnoverMap();
	}

	/**
	 * Whether a request for `key` with `accept` may lead a render others
	 * wait for. A yes counts as use of the value and its key.
	 *
	 * @param {string} key
	 * @param {string | undefined} accept
	 */
	has(key, accept) {
		const entry = this.entries.get(key);
		if (entry === undefined) return false;
		const i = entry.accepts.indexOf(accept);
		if (i === -1) return false;
		const now = this.now();
		if (now >= entry.until[i]) {
			this.drop(key, entry, i);
			return false;
		}
		entry.used[i] = now;
		this.entries.delete(key);
		this.entries.set(key, entry);
		return true;
	}

	/**
	 * @param {string} key
	 * @param {string | undefined} accept
	 * @param {boolean} answeredPublicly - a complete body under a public response
	 */
	note(key, accept, answeredPublicly) {
		let entry = this.entries.get(key);
		const i = entry === undefined ? -1 : entry.accepts.indexOf(accept);
		if (!answeredPublicly) {
			if (entry !== undefined && i !== -1) this.drop(key, entry, i);
			return;
		}
		if (key.length > this.keyLength || (accept !== undefined && accept.length > this.acceptLength)) return;
		const now = this.now();
		if (entry === undefined) {
			if (this.entries.size >= this.keys) {
				this.entries.delete(/** @type {string} */ (this.entries.keys().next().value));
			}
			entry = { accepts: [accept], until: [now + this.ttl], used: [now] };
		} else {
			this.entries.delete(key);
			let at = i;
			if (at === -1 && entry.accepts.length < this.accepts) at = entry.accepts.length;
			else if (at === -1) {
				at = 0;
				for (let j = 1; j < entry.used.length; j++) if (entry.used[j] < entry.used[at]) at = j;
			}
			entry.accepts[at] = accept;
			entry.until[at] = now + this.ttl;
			entry.used[at] = now;
		}
		this.entries.set(key, entry);
	}

	/**
	 * @param {string} key
	 * @param {PublicEntry} entry
	 * @param {number} i
	 */
	drop(key, entry, i) {
		entry.accepts.splice(i, 1);
		entry.until.splice(i, 1);
		entry.used.splice(i, 1);
		if (entry.accepts.length === 0) this.entries.delete(key);
	}

	get size() { return this.entries.size; }
}

/**
 * Whether an SSR response may be buffered whole for cross-waiter dedup.
 *
 * The one response that must never be buffered is a Server-Sent-Events stream
 * (`text/event-stream`): it never ends, so `arrayBuffer()` on it would await
 * forever - parking the leader and every concurrent anonymous waiter on the
 * same in-flight promise until the connection drops. Those must stream.
 *
 * Other bodies may be shared if they finish without a pending I/O read and
 * remain within the byte cap. A deferred body falls back to streaming even
 * without a content-length; ready dynamic pages still share their render.
 *
 * Kept separate so it is unit-testable without pulling
 * in the build-time runtime init chain that `ssr.js` depends on.
 *
 * @param {Response} response
 * @returns {boolean}
 */
export function isDedupBufferable(response) {
	const contentType = (response.headers.get('content-type') || '').toLowerCase();
	return !contentType.startsWith('text/event-stream');
}

/**
 * Whether a response's declared length already rules sharing out, so the
 * leader can go straight to streaming without reading a byte. `null` means
 * the length is unknown or within the cap and the body has to be read to
 * decide.
 *
 * @param {Response} response
 * @param {number} cap
 * @returns {boolean}
 */
export function declaresBodyPastCap(response, cap) {
	const declared = response.headers.get('content-length');
	if (declared === null) return false;
	const length = Number(declared);
	return Number.isFinite(length) && length > cap;
}

/**
 * Open an independent reader over the completed bytes owned by readBodyUpTo.
 * Response copies a BufferSource. A default stream passes its chunk by
 * reference; a byte stream would transfer and detach the shared buffer.
 * Each writer only reads the chunk, including during compression and drain.
 * @param {Uint8Array} bytes
 * @returns {ReadableStream<Uint8Array>}
 */
export function streamOwnedBytes(bytes) {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		}
	});
}

/**
 * Read a body until it ends, passes `cap`, or a subsequent read needs I/O.
 *
 * The cap is a ceiling on what is HELD, not a check made after the whole
 * body has been materialised: a leader that reads a response to its end and
 * only then asks whether it was small enough has already spent the memory
 * the cap exists to bound - once per concurrent request, for as large a body
 * as the route serves. So the read stops the moment the bytes read pass the
 * cap, and what was read is handed back as a stream that replays those
 * chunks and then continues from the reader, so the leader streams the body
 * it decided not to share without re-rendering or losing a byte.
 *
 * @param {ReadableStream<unknown>} body
 * @param {number} cap
 * @param {{ cancelResponse?: (() => void) | null }} [state]
 * @returns {Promise<{ complete: true, bytes: Uint8Array } | { complete: false, stream: ReadableStream<Uint8Array> }>}
 */
export async function readBodyUpTo(body, cap, state) {
	const reader = body.getReader();
	const allowance = { spent: false };
	const cancel = () => { releaseReadAllowance(allowance); reader.cancel().catch(() => {}); };
	if (state) state.cancelResponse = cancel;
	/** @type {Uint8Array[]} */
	const chunks = [];
	let total = 0;
	let pending;
	try {
		for (;;) {
			const next = chunks.length ? await readReady(reader, allowance) : await reader.read();
			if (next.pending) { pending = next.pending; break; }
			const { done, value } = next;
			if (done) {
				reader.releaseLock();
				// Zero bytes after a disconnect say nothing about the body.
				if (total === 0 && !state?.aborted) noteEmptyBody(body);
				const bytes = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
				return { complete: true, bytes };
			}
			const bytes = responseChunkBytes(value);
			chunks.push(bytes);
			total += bytes.byteLength;
			if (total > cap) break;
		}
	} catch (error) {
		reader.cancel(error).catch(() => {});
		reader.releaseLock();
		throw error;
	} finally {
		releaseReadAllowance(allowance);
		if (state?.cancelResponse === cancel) state.cancelResponse = null;
	}
	// Replay the held prefix, then consume the exact read that was pending
	// when buffering stopped. The wrapper's owner now owns cancellation too.
	let replay = 0;
	let released = false;
	const release = () => { if (!released) { released = true; reader.releaseLock(); } };
	const stream = new ReadableStream({
		async pull(controller) {
			if (replay < chunks.length) {
				const chunk = chunks[replay];
				chunks[replay++] = /** @type {any} */ (null);
				controller.enqueue(chunk);
				return;
			}
			try {
				const next = pending || reader.read();
				pending = null;
				const { done, value } = await next;
				if (released) return;
				if (done) { release(); controller.close(); }
				else controller.enqueue(responseChunkBytes(value));
			} catch (error) {
				if (released) return;
				reader.cancel(error).catch(() => {});
				release();
				throw error;
			}
		},
		cancel(reason) {
			chunks.length = 0;
			const cancelled = reader.cancel(reason);
			release();
			return cancelled;
		}
	});
	return { complete: false, stream };
}
